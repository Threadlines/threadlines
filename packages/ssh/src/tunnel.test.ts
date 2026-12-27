import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@threadlines/shared/Net";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  MIGRATION_RUNNING_LOG_PREFIX,
  MIGRATIONS_COMPLETE_LOG_PREFIX,
} from "@threadlines/contracts";

import { SshPasswordPrompt } from "./auth.ts";
import { SshCommandError } from "./errors.ts";
import {
  buildRemoteFindScript,
  buildRemoteLaunchScript,
  buildRemotePairingScript,
  buildRemoteStopScript,
  buildRemoteThreadlinesRunnerScript,
  classifySshResumeFailure,
  describeReadinessCause,
  fetchLoopbackSshJson,
  issueRemotePairingToken,
  launchOrReuseRemoteServer,
  REMOTE_PICK_PORT_SCRIPT,
  SshEnvironmentManager,
  waitForHttpReady,
} from "./tunnel.ts";

const TEST_NODE_ENGINE_RANGE = "^22.16 || ^23.11 || >=24.10";

const makeSuccessfulProcess = (stdout: string) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeFailedProcess = (exitCode: number, stderr: string) => {
  const stream = Stream.make(new TextEncoder().encode(stderr));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(124),
    stdout: Stream.empty,
    stderr: stream,
    all: stream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeRunningProcess = (onKill: () => void) => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
      finish = (exitCode) => resume(Effect.succeed(exitCode));
      return Effect.sync(() => {
        finish = null;
      });
    }),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const testHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
);

const hangingHttpClient = HttpClient.make(() => Effect.never);

const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  hasActiveListener: () => Effect.succeed(false),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function commandArgs(command: ChildProcess.Command): ReadonlyArray<string> {
  return command._tag === "StandardCommand" ? command.args.map(String) : [];
}

describe("ssh tunnel scripts", () => {
  it("builds the remote Threadlines runner with npx and npm fallbacks", () => {
    const script = buildRemoteThreadlinesRunnerScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE });

    assert.include(script, "THREADLINES_NODE_SCRIPT_PATH=''");
    assert.include(script, 'exec threadlines "$@"');
    assert.include(script, "exec npx --yes '@threadlines/server@latest' \"$@\"");
    assert.include(script, "exec npm exec --yes '@threadlines/server@latest' -- \"$@\"");
    assert.include(script, "could not install '@threadlines/server@latest'");
    assert.include(script, 'prepend_path_if_dir "$HOME/.local/bin"');
    assert.include(script, `THREADLINES_NODE_ENGINE_RANGE='${TEST_NODE_ENGINE_RANGE}'`);
    assert.include(script, "remote_node_satisfies_engine()");
    assert.include(script, "function satisfiesSemverRange");
    assert.include(script, "satisfiesSemverRange(rawVersion, range)");
    assert.include(script, 'prepend_path_if_dir "$VOLTA_HOME/bin"');
    assert.include(script, 'prepend_path_if_dir "$HOME/.asdf/shims"');
    assert.include(script, 'prepend_path_if_dir "$HOME/.local/share/mise/shims"');
    assert.include(script, 'eval "$(fnm env --use-on-cd --shell sh)"');
    assert.include(script, 'prepend_path_if_dir "$HOME/.nodenv/shims"');
    assert.include(script, 'NVM_DIR="$HOME/.nvm"');
    assert.include(script, "nvm use --silent default");
    assert.include(script, 'for THREADLINES_NODE_BIN in "$NVM_DIR"/versions/node/*/bin');
    assert.notInclude(script, "ensure $NVM_DIR/nvm.sh is available");
  });

  it("does not hard-code a remote node engine range", () => {
    const script = buildRemoteThreadlinesRunnerScript();

    assert.include(script, "THREADLINES_NODE_ENGINE_RANGE=''");
    assert.notInclude(script, TEST_NODE_ENGINE_RANGE);
  });

  it("shell-quotes package specs in the remote Threadlines runner", () => {
    const script = buildRemoteThreadlinesRunnerScript({
      packageSpec: "@threadlines/server@nightly; touch /tmp/threadlines-owned",
    });

    assert.include(
      script,
      "exec npx --yes '@threadlines/server@nightly; touch /tmp/threadlines-owned' \"$@\"",
    );
    assert.include(
      script,
      "exec npm exec --yes '@threadlines/server@nightly; touch /tmp/threadlines-owned' -- \"$@\"",
    );
    assert.notInclude(
      script,
      "exec npx --yes @threadlines/server@nightly; touch /tmp/threadlines-owned",
    );
  });

  it("builds the remote Threadlines runner with a node script override", () => {
    const script = buildRemoteThreadlinesRunnerScript({
      nodeScriptPath: "/Users/julius/Development/Work/codething-mvp/apps/server/dist/bin.mjs",
    });

    assert.include(
      script,
      "THREADLINES_NODE_SCRIPT_PATH='/Users/julius/Development/Work/codething-mvp/apps/server/dist/bin.mjs'",
    );
    assert.include(script, 'exec node "$THREADLINES_NODE_SCRIPT_PATH" "$@"');
  });

  it("uses the remote Threadlines runner for launch and pairing scripts", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;

    assert.include(
      buildRemoteLaunchScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE }),
      '[ -n "$REMOTE_PID" ] && [ -n "$REMOTE_PORT" ] && kill -0 "$REMOTE_PID" 2>/dev/null',
    );
    assert.include(buildRemoteLaunchScript(), "RUNNER_CHANGED=1");
    assert.include(buildRemoteLaunchScript(), "ensure_remote_node_path()");
    assert.include(buildRemoteLaunchScript(), "if ! ensure_remote_node_path; then");
    assert.include(
      buildRemoteLaunchScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE }),
      `THREADLINES_NODE_ENGINE_RANGE='${TEST_NODE_ENGINE_RANGE}'`,
    );
    assert.include(
      buildRemoteLaunchScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE }),
      "does not satisfy required range ",
    );
    assert.include(buildRemoteLaunchScript(), 'kill "$REMOTE_PID" 2>/dev/null || true');
    assert.include(buildRemoteLaunchScript(), "wait_ready");
    assert.include(buildRemoteLaunchScript(), '"$RUNNER_FILE" serve --host 127.0.0.1');
    assert.include(buildRemoteLaunchScript(), '--base-dir "$DEFAULT_SERVER_HOME"');
    assert.notInclude(buildRemoteLaunchScript(), "server-home");
    assert.include(buildRemoteLaunchScript(), "Remote Threadlines server did not become ready");
    assert.include(
      buildRemoteLaunchScript({ packageSpec: "@threadlines/server@nightly" }),
      "@threadlines/server@nightly",
    );
    assert.include(
      buildRemotePairingScript(target),
      '"$RUNNER_FILE" auth pairing create --base-dir "$PAIRING_BASE_DIR" --json',
    );
    assert.include(buildRemotePairingScript(target), 'PAIRING_BASE_DIR="$DEFAULT_SERVER_HOME"');
    assert.notInclude(buildRemotePairingScript(target), "server-home");
    assert.include(
      buildRemotePairingScript(target, { packageSpec: "@threadlines/server@nightly" }),
      "@threadlines/server@nightly",
    );
    assert.include(
      buildRemoteStopScript(target),
      'if [ "$REMOTE_MANAGED" != "external" ] && [ -n "$REMOTE_PID" ]',
    );
    assert.include(buildRemoteStopScript(target), 'kill "$REMOTE_PID" 2>/dev/null || true');
    assert.include(buildRemoteStopScript(target), 'rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"');
    assert.include(
      buildRemoteLaunchScript(),
      'DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"',
    );
    assert.include(buildRemoteLaunchScript(), "resolve_default_runtime_port()");
    assert.include(
      buildRemoteLaunchScript(),
      'DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port',
    );
    assert.include(
      buildRemoteLaunchScript(),
      "if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port))",
    );
    assert.include(buildRemoteLaunchScript(), 'PID_TO_STOP="${REMOTE_PID:-$DEFAULT_RUNTIME_PID}"');
    assert.include(buildRemoteLaunchScript(), 'REMOTE_PORT="$DEFAULT_REMOTE_PORT"');
    assert.include(buildRemoteLaunchScript(), 'rm -f "$PID_FILE"');
    assert.include(buildRemoteLaunchScript(), "printf 'external\\n' >\"$MANAGED_FILE\"");
    assert.include(buildRemoteLaunchScript(), 'if [ -z "$REMOTE_PORT" ]; then');
    assert.isBelow(
      buildRemoteLaunchScript().indexOf('if [ "$REMOTE_MANAGED" = "managed" ]'),
      buildRemoteLaunchScript().indexOf("printf 'external\\n' >\"$MANAGED_FILE\""),
    );
    assert.isBelow(
      buildRemoteLaunchScript().indexOf('DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port'),
      buildRemoteLaunchScript().indexOf('elif [ -n "$REMOTE_PID" ]'),
    );
  });

  it.effect("accepts launch JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeSuccessfulProcess('loaded nvm default\n{"remotePort":3774}\n')),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.merge(NodeServices.layer, spawnerLayer);

    return Effect.gen(function* () {
      const result = yield* launchOrReuseRemoteServer(target);
      assert.equal(result.remotePort, 3774);
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("says that a server is still upgrading its database", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeSuccessfulProcess('{"upgrading":true}\n')),
    );
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        launchOrReuseRemoteServer({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        }),
      );
      assert.equal(error._tag, "SshReadinessError");
      assert.include(error.message, "Threadlines on devbox is still upgrading its database.");
    }).pipe(
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it("allows the remote port picker to run without a state file path", () => {
    assert.include(REMOTE_PICK_PORT_SCRIPT, 'const filePath = process.argv[2] ?? "";');
  });

  it.effect("bounds each HTTP readiness probe so retries cannot hang on one request", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          waitForHttpReady({
            baseUrl: "http://127.0.0.1:41773/",
            timeoutMs: 1_000,
            intervalMs: 100,
            probeTimeoutMs: 250,
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1_000));

      const result = yield* Fiber.join(fiber);

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.include(result.failure.message, "Timed out waiting 1000ms");
      }
    }).pipe(
      Effect.provide(
        Layer.merge(TestClock.layer(), Layer.succeed(HttpClient.HttpClient, hangingHttpClient)),
      ),
    ),
  );

  it("preserves primitive readiness reason values in diagnostic output", () => {
    assert.deepEqual(
      describeReadinessCause({
        _tag: "HttpClientError",
        message: "Backend readiness probe failed.",
        reason: "authentication failed",
        cause: "upstream closed",
      }),
      {
        _tag: "HttpClientError",
        message: "Backend readiness probe failed.",
        reason: "authentication failed",
        cause: "upstream closed",
      },
    );
  });

  it.effect("accepts pretty-printed pairing JSON from the remote CLI", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "role": "client",
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.merge(NodeServices.layer, spawnerLayer);
    return Effect.gen(function* () {
      const result = yield* issueRemotePairingToken(target);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("accepts pretty-printed pairing JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`loaded nvm default
{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "role": "client",
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const spawnerLayer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const processLayer = Layer.merge(NodeServices.layer, spawnerLayer);
    return Effect.gen(function* () {
      const result = yield* issueRemotePairingToken(target);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(processLayer));
  });

  it.effect("closes the tunnel scope and starts fresh after disconnect", () => {
    const spawnedCommands: Array<ReadonlyArray<string>> = [];
    let tunnelKillCount = 0;
    let stopCommandCount = 0;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = commandArgs(command);
        spawnedCommands.push(args);
        if (args.includes("-N")) {
          return makeRunningProcess(() => {
            tunnelKillCount += 1;
          });
        }
        if (args.includes("sh") && args.includes("--")) {
          return makeSuccessfulProcess('{"remotePort":3773}\n');
        }
        if (args.includes("sh")) {
          stopCommandCount += 1;
          return makeSuccessfulProcess('{"stopped":true}\n');
        }
        return makeSuccessfulProcess("\n");
      }),
    );
    const layer = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, testHttpClient),
      Layer.succeed(NetService.NetService, testNetService),
      SshPasswordPrompt.disabledLayer,
      SshEnvironmentManager.layer(),
    );
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;

    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;

      const first = yield* manager.ensureEnvironment(target);
      assert.equal(first.httpBaseUrl, "http://127.0.0.1:41773/");

      yield* manager.disconnectEnvironment(target);
      assert.equal(tunnelKillCount, 1);
      assert.equal(stopCommandCount, 1);

      yield* manager.ensureEnvironment(target);

      const tunnelArgs = spawnedCommands.filter((args) => args.includes("-N"));
      assert.equal(tunnelArgs.length, 2);
      assert.equal(tunnelKillCount, 1);
      assert.include(tunnelArgs[0]!, "ControlMaster=no");
      assert.include(tunnelArgs[0]!, "ControlPath=none");
      assert.include(tunnelArgs[0]!, "127.0.0.1:41773:127.0.0.1:3773");
      assert.include(tunnelArgs[0]!, "--");
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("replaces a dead local tunnel without stopping the remote server", () => {
    let tunnelSpawnCount = 0;
    let stopCommandCount = 0;
    let finishFirstTunnel: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = commandArgs(command);
        if (args.includes("-N")) {
          tunnelSpawnCount += 1;
          if (tunnelSpawnCount === 1) {
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
                finishFirstTunnel = (exitCode) => resume(Effect.succeed(exitCode));
                return Effect.sync(() => {
                  finishFirstTunnel = null;
                });
              }),
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            });
          }
          return makeRunningProcess(() => undefined);
        }
        if (args.includes("sh") && args.includes("--")) {
          return makeSuccessfulProcess('{"remotePort":3773}\n');
        }
        if (args.includes("sh")) {
          stopCommandCount += 1;
          return makeSuccessfulProcess('{"stopped":true}\n');
        }
        return makeSuccessfulProcess("\n");
      }),
    );
    const layer = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, testHttpClient),
      Layer.succeed(NetService.NetService, testNetService),
      SshPasswordPrompt.disabledLayer,
      SshEnvironmentManager.layer(),
    );
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;

    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      yield* manager.ensureEnvironment(target);
      assert.equal(tunnelSpawnCount, 1);

      // Local ssh process dies unexpectedly: cached entry is evicted without stopping the remote server.
      finishFirstTunnel?.(ChildProcessSpawner.ExitCode(255));
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      yield* manager.ensureEnvironment(target);
      assert.equal(tunnelSpawnCount, 2);
      assert.equal(stopCommandCount, 0);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it("guards own managed server against self-kill in remote launch script", () => {
    const launch = buildRemoteLaunchScript({ nodeEngineRange: TEST_NODE_ENGINE_RANGE });
    assert.include(launch, "IS_OWN_MANAGED=0");
    assert.include(launch, 'if [ -n "$DEFAULT_REMOTE_PORT" ] && [ "$IS_OWN_MANAGED" -eq 0 ]; then');
    assert.include(
      launch,
      'if [ -n "$PID_TO_STOP" ] && [ "$PID_TO_STOP" != "$DEFAULT_RUNTIME_PID" ] && kill -0 "$PID_TO_STOP" 2>/dev/null; then',
    );
    assert.include(launch, "has_compatible_node()");
    assert.include(launch, "if ! has_compatible_node && command -v mise");
  });

  it.effect("evicts a cached SSH tunnel when the ssh process dies by signal", () => {
    let tunnelSpawnCount = 0;
    let failFirstTunnel: (() => void) | null = null;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = commandArgs(command);
        if (args.includes("-N")) {
          tunnelSpawnCount += 1;
          if (tunnelSpawnCount === 1) {
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.empty,
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.callback<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>(
                (resume) => {
                  failFirstTunnel = () =>
                    resume(
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "ChildProcess",
                          method: "exitCode",
                          description: "Process terminated by signal SIGKILL",
                        }),
                      ),
                    );
                  return Effect.sync(() => {
                    failFirstTunnel = null;
                  });
                },
              ),
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            });
          }
          return makeRunningProcess(() => undefined);
        }
        if (args.includes("sh") && args.includes("--")) {
          return makeSuccessfulProcess('{"remotePort":3773}\n');
        }
        return makeSuccessfulProcess("\n");
      }),
    );
    const layer = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, testHttpClient),
      Layer.succeed(NetService.NetService, testNetService),
      SshPasswordPrompt.disabledLayer,
      SshEnvironmentManager.layer(),
    );
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;

    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      yield* manager.ensureEnvironment(target);
      assert.equal(tunnelSpawnCount, 1);

      failFirstTunnel?.();
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      yield* manager.ensureEnvironment(target);
      assert.equal(tunnelSpawnCount, 2);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("rejects non-HTTP(S) URLs and times out stalled loopback SSH JSON requests", () =>
    Effect.gen(function* () {
      const badProtocol = yield* Effect.result(
        fetchLoopbackSshJson({
          httpBaseUrl: "file://127.0.0.1/etc/passwd",
          pathname: "/api/test",
        }),
      );
      assert.isTrue(Result.isFailure(badProtocol));

      const fiber = yield* Effect.forkChild(
        Effect.result(
          fetchLoopbackSshJson({
            httpBaseUrl: "http://127.0.0.1:41773/",
            pathname: "/api/test",
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(15));
      const timedOut = yield* Fiber.join(fiber);
      assert.isTrue(Result.isFailure(timedOut));
      if (Result.isFailure(timedOut)) {
        assert.include(timedOut.failure.message, "timed out");
      }
    }).pipe(
      Effect.provide(
        Layer.merge(TestClock.layer(), Layer.succeed(HttpClient.HttpClient, hangingHttpClient)),
      ),
    ),
  );
});

describe.skipIf(process.platform === "win32")("starting a server over SSH", () => {
  /**
   * Stands in for the server: it logs like the real one, and its upgrade blocks
   * the process the way SQLite does.
   */
  const FAKE_SERVER = `
    const { existsSync } = require("node:fs");
    const { join } = require("node:path");
    const folder = __dirname;
    const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
    if (existsSync(join(folder, "exits"))) process.exit(1);
    if (existsSync(join(folder, "hangs"))) setInterval(() => {}, 1000);
    else {
      console.log("${MIGRATION_RUNNING_LOG_PREFIX}7_Slow (7 of 7) [step 1 of 1]");
      const nap = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(join(folder, "upgraded"))) Atomics.wait(nap, 0, 0, 50);
      console.log("${MIGRATIONS_COMPLETE_LOG_PREFIX} in 1s");
      // The rest of the start takes a while too.
      if (existsSync(join(folder, "boots-slowly"))) Atomics.wait(nap, 0, 0, 3000);
      require("node:http").createServer((_, response) => response.end("ok")).listen(port, "127.0.0.1");
    }
  `;

  const freePort = () =>
    new Promise<number>((resolve) => {
      const server = NodeHttp.createServer().listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
      });
    });

  /** Gives each test a home folder of its own, and stops the server it left running. */
  const withRemote = async (
    use: (remote: {
      readonly connect: (waits: {
        readonly readyTimeoutMs: number;
        readonly upgradeWaitMs: number;
      }) => Promise<{
        readonly exitCode: number;
        readonly stdout: string;
        readonly stderr: string;
      }>;
      readonly mark: (name: "boots-slowly" | "exits" | "hangs" | "upgraded") => void;
      readonly state: (name: "pid" | "port") => string | null;
      readonly writeLog: (text: string) => void;
    }) => Promise<void>,
  ) => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "threadlines-ssh-launch-"));
    const serverPath = NodePath.join(home, "server.cjs");
    const stateDir = NodePath.join(home, ".threadlines", "ssh-launch", "key");
    const state = (name: string) => {
      const path = NodePath.join(stateDir, name);
      return NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8").trim() : null;
    };
    NodeFS.writeFileSync(serverPath, FAKE_SERVER);
    NodeFS.mkdirSync(stateDir, { recursive: true });
    // The default port may be taken by a real server on this computer.
    NodeFS.writeFileSync(NodePath.join(stateDir, "port"), `${await freePort()}\n`);
    try {
      await use({
        connect: (waits) =>
          new Promise((resolve) => {
            const child = NodeChildProcess.execFile(
              process.platform === "darwin" ? "/bin/dash" : "sh",
              ["-s", "--", "key"],
              { env: { HOME: home, PATH: `${NodePath.dirname(process.execPath)}:/usr/bin:/bin` } },
              (error, stdout, stderr) =>
                resolve({ exitCode: error ? Number(error.code) : 0, stdout, stderr }),
            );
            child.stdin?.end(buildRemoteLaunchScript({ nodeScriptPath: serverPath }, waits));
          }),
        mark: (name) => NodeFS.writeFileSync(NodePath.join(home, name), ""),
        state,
        writeLog: (text) => NodeFS.writeFileSync(NodePath.join(stateDir, "server.log"), text),
      });
    } finally {
      const pid = Number(state("pid"));
      if (pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It already ended.
        }
      }
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  };

  it(
    "waits for a database upgrade that takes longer than a start may",
    () =>
      withRemote(async ({ connect, mark, state }) => {
        const connecting = connect({ readyTimeoutMs: 3_000, upgradeWaitMs: 60_000 });
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        mark("upgraded");

        const result = await connecting;
        assert.equal(result.exitCode, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), {
          remotePort: Number(state("port")),
          serverKind: "managed",
        });
      }),
    30_000,
  );

  it(
    "leaves a longer upgrade running for the next connect",
    () =>
      withRemote(async ({ connect, mark, state }) => {
        const first = await connect({ readyTimeoutMs: 20_000, upgradeWaitMs: 100 });
        assert.equal(first.exitCode, 0, first.stderr);
        assert.deepEqual(JSON.parse(first.stdout), { upgrading: true });
        const pid = state("pid");
        assert.isNotNull(pid);

        mark("boots-slowly");
        mark("upgraded");
        const second = await connect({ readyTimeoutMs: 20_000, upgradeWaitMs: 60_000 });
        assert.equal(second.exitCode, 0, second.stderr);
        assert.equal(JSON.parse(second.stdout).remotePort, Number(state("port")));
        assert.equal(state("pid"), pid);
      }),
    30_000,
  );

  it(
    "reports a server that ends without waiting for it",
    () =>
      withRemote(async ({ connect, mark, state }) => {
        mark("exits");
        const result = await connect({ readyTimeoutMs: 60_000, upgradeWaitMs: 60_000 });
        assert.equal(result.exitCode, 1);
        assert.include(result.stderr, "did not become ready");
        assert.isNull(state("pid"));
      }),
    30_000,
  );

  it(
    "stops a server that hangs, whatever an earlier start wrote in the log",
    () =>
      withRemote(async ({ connect, mark, state, writeLog }) => {
        mark("hangs");
        writeLog(`${MIGRATION_RUNNING_LOG_PREFIX}7_Slow (7 of 7) [step 1 of 1]\n`);
        const result = await connect({ readyTimeoutMs: 500, upgradeWaitMs: 60_000 });
        assert.equal(result.exitCode, 1);
        assert.isNull(state("pid"));
      }),
    30_000,
  );
});

describe("resuming an SSH connection", () => {
  const target = {
    alias: "devbox",
    hostname: "devbox.example.com",
    username: "julius",
    port: 2222,
  } as const;

  /** `find` answers the look for a running server; `launch` answers a full start. */
  const makeLayer = (input: {
    readonly find: () => ChildProcessSpawner.ChildProcessHandle;
    readonly launch?: () => ChildProcessSpawner.ChildProcessHandle;
    readonly prompt?: () => string | null;
    readonly http?: HttpClient.HttpClient;
  }) => {
    const counts = { find: 0, launch: 0, tunnel: 0, tunnelKills: 0, prompt: 0 };
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const args = commandArgs(command);
        if (args.includes("-N")) {
          counts.tunnel += 1;
          return makeRunningProcess(() => {
            counts.tunnelKills += 1;
          });
        }
        if (args.includes("sh") && command._tag === "StandardCommand") {
          const { stdin } = command.options;
          const stream =
            typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)
              ? stdin.stream
              : Stream.empty;
          const script = yield* stream.pipe(Stream.decodeText(), Stream.mkString);
          if (script.includes("nohup")) {
            counts.launch += 1;
            return (input.launch ?? (() => makeSuccessfulProcess('{"remotePort":3773}\n')))();
          }
          counts.find += 1;
          return input.find();
        }
        return makeSuccessfulProcess("\n");
      }),
    );
    const layer = Layer.mergeAll(
      NodeServices.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, input.http ?? testHttpClient),
      Layer.succeed(NetService.NetService, testNetService),
      Layer.succeed(
        SshPasswordPrompt,
        SshPasswordPrompt.of({
          isAvailable: true,
          request: () =>
            Effect.sync(() => {
              counts.prompt += 1;
              return input.prompt?.() ?? null;
            }),
        }),
      ),
      SshEnvironmentManager.layer(),
    );
    return { counts, layer };
  };

  it.effect("opens a tunnel to the server already running there, without a launch", () => {
    const { counts, layer } = makeLayer({
      find: () => makeSuccessfulProcess('welcome\n{"server":"running","remotePort":3801}\n'),
    });
    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      const result = yield* manager.resumeEnvironment(target);
      assert.equal(result.status, "ready");
      assert.equal(result.status === "ready" && result.environment.remotePort, 3801);
      assert.deepEqual(counts, { find: 1, launch: 0, tunnel: 1, tunnelKills: 0, prompt: 0 });
      // The open tunnel is used as it is.
      yield* manager.resumeEnvironment(target);
      assert.deepEqual(counts, { find: 1, launch: 0, tunnel: 1, tunnelKills: 0, prompt: 0 });
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("starts nothing when no server is running", () => {
    const { counts, layer } = makeLayer({
      find: () => makeSuccessfulProcess('{"server":"stopped"}\n'),
    });
    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      const result = yield* manager.resumeEnvironment(target);
      assert.equal(result.status, "server-stopped");
      assert.deepEqual(counts, { find: 1, launch: 0, tunnel: 0, tunnelKills: 0, prompt: 0 });
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("never asks for a password", () => {
    const { counts, layer } = makeLayer({
      find: () => makeFailedProcess(255, "julius@devbox: Permission denied (publickey,password)."),
    });
    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      const result = yield* manager.resumeEnvironment(target);
      assert.equal(result.status, "sign-in-needed");
      assert.equal(counts.prompt, 0);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("doesn't fail a connect the user asked for while a resume was out", () => {
    let release!: () => void;
    const { counts, layer } = makeLayer({
      find: () =>
        ChildProcessSpawner.makeHandle({
          ...makeSuccessfulProcess('{"server":"stopped"}\n'),
          exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
            release = () => resume(Effect.succeed(ChildProcessSpawner.ExitCode(0)));
          }),
        }),
    });
    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      const resuming = yield* Effect.forkChild(manager.resumeEnvironment(target));
      while (release === undefined) yield* Effect.yieldNow;
      const connecting = yield* Effect.forkChild(manager.ensureEnvironment(target));
      for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
      release();
      assert.equal((yield* Fiber.join(resuming)).status, "server-stopped");
      assert.equal((yield* Fiber.join(connecting)).remotePort, 3773);
      assert.deepEqual(counts, { find: 1, launch: 1, tunnel: 1, tunnelKills: 0, prompt: 0 });
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("opens no tunnel again when a disconnect lands while it checks the old one", () => {
    let answering = true;
    const { counts, layer } = makeLayer({
      find: () => makeSuccessfulProcess('{"server":"running","remotePort":3773}\n'),
      http: HttpClient.make((request) =>
        answering
          ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 })))
          : Effect.never,
      ),
    });
    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      yield* manager.ensureEnvironment(target);
      assert.equal(counts.tunnel, 1);

      answering = false;
      const resuming = yield* Effect.forkChild(manager.resumeEnvironment(target));
      for (let turn = 0; turn < 200; turn += 1) yield* Effect.yieldNow;
      yield* manager.disconnectEnvironment(target);
      yield* TestClock.adjust(Duration.seconds(5));
      answering = true;

      assert.notEqual((yield* Fiber.join(resuming)).status, "ready");
      assert.equal(counts.tunnel, 1);
      // Only that one gives up: the next goes ahead.
      assert.equal((yield* manager.resumeEnvironment(target)).status, "ready");
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("leaves a tunnel open that a Reconnect found working during a slower check", () => {
    let answering = true;
    const { counts, layer } = makeLayer({
      find: () => makeSuccessfulProcess('{"server":"running","remotePort":3773}\n'),
      http: HttpClient.make((request) =>
        answering
          ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 })))
          : Effect.never,
      ),
    });
    return Effect.gen(function* () {
      const manager = yield* SshEnvironmentManager;
      const first = yield* manager.ensureEnvironment(target);

      answering = false;
      const resuming = yield* Effect.forkChild(manager.resumeEnvironment(target));
      for (let turn = 0; turn < 200; turn += 1) yield* Effect.yieldNow;
      answering = true;
      const reconnected = yield* manager.ensureEnvironment(target);
      assert.equal(reconnected.httpBaseUrl, first.httpBaseUrl);
      answering = false;
      yield* TestClock.adjust(Duration.seconds(5));

      assert.equal((yield* Fiber.join(resuming)).status, "ready");
      assert.equal(counts.tunnel, 1);
      assert.equal(counts.tunnelKills, 0);
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it("tells a computer that is away from one that needs the user", () => {
    const failure = (exitCode: number | null, message: string) =>
      classifySshResumeFailure(
        new SshCommandError({ command: ["ssh"], exitCode, stderr: message, message }),
      ).status;
    assert.equal(
      failure(255, "ssh: connect to host devbox port 22: Operation timed out"),
      "unreachable",
    );
    assert.equal(failure(null, "SSH command timed out after 60000ms."), "unreachable");
    assert.equal(failure(255, "Host key verification failed."), "failed");
    assert.equal(failure(1, "Remote host is missing node on PATH."), "failed");
    assert.equal(failure(255, "Permission denied (publickey)."), "sign-in-needed");
  });

  describe.skipIf(process.platform === "win32")("the script that looks for a server", () => {
    /** Runs it in a home folder of its own, never the real one. */
    const run = async (
      prepare: (home: string) => void | Promise<void>,
    ): Promise<{ readonly output: unknown; readonly files: ReadonlyArray<string> }> => {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "threadlines-ssh-find-"));
      try {
        await prepare(home);
        const stdout = await new Promise<string>((resolve, reject) => {
          // Cached Vite+ runs on macOS substitute osh even for /bin/sh.
          // Use the system dash so the test can pass the remote script on stdin with -s.
          const child = NodeChildProcess.execFile(
            process.platform === "darwin" ? "/bin/dash" : "sh",
            ["-s", "--", "key"],
            {
              env: {
                HOME: home,
                PATH: `${NodePath.dirname(process.execPath)}:/usr/bin:/bin`,
              },
            },
            (error, out, stderr) =>
              error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(out),
          );
          child.stdin?.end(buildRemoteFindScript());
        });
        return {
          output: JSON.parse(stdout),
          files: NodeFS.readdirSync(home, { recursive: true }).map(String).toSorted(),
        };
      } finally {
        NodeFS.rmSync(home, { recursive: true, force: true });
      }
    };
    const writeRuntime = (home: string, pid: number, port: number) => {
      const folder = NodePath.join(home, ".threadlines", "userdata");
      NodeFS.mkdirSync(folder, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(folder, "server-runtime.json"),
        JSON.stringify({ version: 1, pid, port, origin: `http://127.0.0.1:${port}` }),
      );
    };
    const withServer = async (use: (port: number) => Promise<void>) => {
      const server = NodeHttp.createServer((_request, response) => response.end("ok"));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      try {
        await use(typeof address === "object" && address ? address.port : 0);
      } finally {
        server.close();
      }
    };

    it("finds a running server", () =>
      withServer(async (port) => {
        const { output } = await run((home) => writeRuntime(home, process.pid, port));
        assert.deepEqual(output, { server: "running", remotePort: port });
      }));

    it("finds one this app started before the server wrote its own file", () =>
      withServer(async (port) => {
        const { output } = await run((home) => {
          const folder = NodePath.join(home, ".threadlines", "ssh-launch", "key");
          NodeFS.mkdirSync(folder, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(folder, "pid"), `${process.pid}\n`);
          NodeFS.writeFileSync(NodePath.join(folder, "port"), `${port}\n`);
        });
        assert.deepEqual(output, { server: "running", remotePort: port });
      }));

    it("reports a server that has gone, and leaves the computer as it was", async () => {
      const { output, files } = await run((home) => writeRuntime(home, 2_147_483_646, 3773));
      assert.deepEqual(output, { server: "stopped" });
      assert.deepEqual(files, [
        ".threadlines",
        ".threadlines/userdata",
        ".threadlines/userdata/server-runtime.json",
      ]);
    });

    it("doesn't call a server that is slow to answer stopped", async () => {
      // Port 1 on this computer refuses connections.
      const { output } = await run((home) => writeRuntime(home, process.pid, 1));
      assert.deepEqual(output, { server: "busy" });
    }, 15_000);
  });
});
