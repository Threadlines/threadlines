import { afterEach, beforeEach, describe, it, assert } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@threadlines/contracts";
import { ServerProviderUpdateError } from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import {
  ProviderRegistry,
  type ProviderMaintenanceActionKind,
  type ProviderRegistryShape,
} from "./Services/ProviderRegistry.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import {
  clearLatestProviderVersionCacheForTests,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "./providerMaintenance.ts";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CURSOR_INSTANCE_ID = ProviderInstanceId.make("cursor");
const CLAUDE_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const OPENCODE_INSTANCE_ID = ProviderInstanceId.make("opencode");
const encoder = new TextEncoder();
const OVERSIZED_WINDOWS_UPDATE_PAYLOAD = "A".repeat(10_000);

function lifecycleFor(provider: ProviderDriverKind): ProviderMaintenanceCapabilities {
  if (provider === CURSOR_DRIVER) {
    return makeProviderMaintenanceCapabilities({
      provider,
      packageName: null,
      updateExecutable: "agent",
      updateArgs: ["update"],
      updateLockKey: "cursor-agent",
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider,
    packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
    updateExecutable: "npm",
    updateArgs:
      provider === OPENCODE_DRIVER
        ? ["install", "-g", "opencode-ai@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseProvider: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseCursorProvider: ServerProvider = {
  ...baseProvider,
  instanceId: CURSOR_INSTANCE_ID,
  driver: CURSOR_DRIVER,
};

const baseClaudeProvider: ServerProvider = {
  ...baseProvider,
  instanceId: CLAUDE_INSTANCE_ID,
  driver: CLAUDE_DRIVER,
  displayName: "Claude",
};

const baseOpenCodeProvider: ServerProvider = {
  ...baseProvider,
  instanceId: OPENCODE_INSTANCE_ID,
  driver: OPENCODE_DRIVER,
};

const latestVersionHttpClient = (version: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version }, { headers: { "content-type": "application/json" } }),
        ),
      ),
    ),
  );

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function mockSpawnerLayer(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options: ChildProcess.CommandOptions,
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: ChildProcess.CommandOptions;
      };
      return Effect.succeed(
        mockHandle(handler(childProcess.command, childProcess.args, childProcess.options)),
      );
    }),
  );
}

/**
 * Runs `effect` as if on `platform`, with an empty PATH so a command lookup
 * misses on every machine. A real Windows PATH would turn `powershell.exe`
 * into its full System32 path.
 */
function withProcessPlatform<A, E, R>(
  platform: NodeJS.Platform,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: platform });
      vi.stubEnv("PATH", "");
      return descriptor;
    }),
    () => effect,
    (descriptor) =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        if (descriptor) {
          Object.defineProperty(process, "platform", descriptor);
        }
      }),
  );
}

function makeRegistry(
  initialProviders: ServerProvider | ReadonlyArray<ServerProvider> = baseProvider,
  options?: {
    /**
     * Stands in for a real re-probe: the runner refreshes the instance after
     * its command finishes, and what that probe now reports is what decides
     * whether the run succeeded.
     */
    readonly onRefreshInstance?: (
      providers: ReadonlyArray<ServerProvider>,
    ) => ReadonlyArray<ServerProvider>;
  },
) {
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      Array.isArray(initialProviders) ? initialProviders : [initialProviders],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);

    const setProviderMaintenanceActionState = Effect.fn(
      "providerMaintenanceRunner.test.setProviderMaintenanceActionState",
    )(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly action: ProviderMaintenanceActionKind;
      readonly state: ServerProviderUpdateState | null;
    }) {
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(providersRef, (providers) =>
        providers.map((candidate) => {
          if (candidate.instanceId !== input.instanceId) {
            return candidate;
          }
          if (!updateState) {
            const { updateState: _updateState, ...providerWithoutUpdateState } = candidate;
            return providerWithoutUpdateState;
          }
          return {
            ...candidate,
            updateState,
          };
        }),
      );
    });

    const registry: ProviderRegistryShape = {
      getProviders: Ref.get(providersRef),
      refresh: () => Ref.get(providersRef),
      refreshInstance: () =>
        options?.onRefreshInstance
          ? Ref.updateAndGet(providersRef, options.onRefreshInstance)
          : Ref.get(providersRef),
      consumeRateLimitResetCredit: () =>
        Ref.get(providersRef).pipe(
          Effect.map((providers) => ({ outcome: "nothingToReset" as const, providers })),
        ),
      setDataSharing: () => Ref.get(providersRef).pipe(Effect.map((providers) => ({ providers }))),
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(lifecycleFor(provider)),
      setProviderMaintenanceActionState,
      streamChanges: Stream.empty,
    };

    return {
      registry,
      updateStatesRef,
    };
  });
}

const NPM_PREFIX = "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm";
const missingCodexProvider: ServerProvider = {
  ...baseProvider,
  installed: false,
  version: null,
  status: "error",
};

/**
 * What the resolver hands back for a provider whose CLI is missing: the same
 * npm command for both actions, differing only in why it runs.
 */
function codexInstallCapabilities(): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: CODEX_DRIVER,
    packageName: "@openai/codex",
    updateExecutable: "npm",
    updateArgs: ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
    install: {
      command: `npm --prefix "${NPM_PREFIX}" install -g @openai/codex@latest`,
      executable: "npm",
      args: ["install", "-g", "@openai/codex@latest"],
      lockKey: "npm-global",
      environmentPatch: { NPM_CONFIG_PREFIX: NPM_PREFIX },
    },
  });
}

/** An npm-installed Codex: the update command also reinstalls it in place. */
function codexRepairCapabilities(): ProviderMaintenanceCapabilities {
  const reinstall = {
    command: "npm install -g @openai/codex@latest",
    executable: "npm",
    args: ["install", "-g", "@openai/codex@latest"],
    lockKey: "npm-global",
  };
  return { ...lifecycleFor(CODEX_DRIVER), repair: reinstall };
}

function claudeWindowsUpdateCapabilities(): ProviderMaintenanceCapabilities {
  return makeProviderMaintenanceCapabilities({
    provider: CLAUDE_DRIVER,
    packageName: "@anthropic-ai/claude-code",
    updateExecutable: "powershell.exe",
    updateArgs: ["-NoProfile", "-EncodedCommand", OVERSIZED_WINDOWS_UPDATE_PAYLOAD],
    updateLockKey: "claude-native-verified-win32",
  });
}

const makeTestRunner = (registry: ProviderRegistryShape) =>
  ProviderMaintenanceRunner.make().pipe(Effect.provideService(ProviderRegistry, registry));

describe("providerMaintenanceRunner", () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  beforeEach(() => {
    // Generic command assertions use POSIX argv. Windows cases below opt in explicitly.
    Object.defineProperty(process, "platform", { value: "linux" });
  });
  afterEach(() => {
    if (platformDescriptor) {
      Object.defineProperty(process, "platform", platformDescriptor);
    }
    clearLatestProviderVersionCacheForTests();
  });

  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseCursorProvider);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CURSOR_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "agent",
          args: ["update"],
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => state.status),
        ["queued", "running", "succeeded"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("uses the resolved provider capabilities when choosing the update executable", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry({
        ...baseProvider,
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.0.14",
          latestVersion: "2.1.123",
          updateCommand: "bun i -g @anthropic-ai/claude-code@latest",
          canUpdate: true,
          installCommand: null,
          canInstall: false,
          checkedAt: "2026-04-30T12:00:00.000Z",
          message: "Update available.",
        },
      });
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: "bun",
              updateArgs: ["i", "-g", "@openai/codex@latest"],
              updateLockKey: "bun-global",
            }),
          ),
      });

      yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "bun",
          args: ["i", "-g", "@openai/codex@latest"],
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "runs update commands through Effect ChildProcess when no test runner is injected",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        const runner = yield* makeTestRunner(registry);

        const result = yield* runner.updateProvider(CODEX_DRIVER);

        assert.deepStrictEqual(calls, [
          {
            command: "npm",
            args: ["install", "-g", "@openai/codex@latest"],
          },
        ]);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer((command, args) => {
              calls.push({ command, args });
              return { stdout: "updated" };
            }),
          ),
        ),
      );
    },
  );

  it.effect("runs Windows batch-shim provider updates through a shell", () => {
    const calls: Array<{
      command: string;
      args: ReadonlyArray<string>;
      shell: ChildProcess.CommandOptions["shell"];
      windowsHide: boolean | undefined;
    }> = [];
    return withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        const runner = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(
              makeProviderMaintenanceCapabilities({
                provider: CODEX_DRIVER,
                packageName: "@openai/codex",
                updateExecutable: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\npm.cmd",
                updateArgs: ["install", "-g", "@openai/codex@latest"],
                updateLockKey: "npm-global",
              }),
            ),
        });

        const result = yield* runner.updateProvider(CODEX_DRIVER);

        assert.deepStrictEqual(calls, [
          {
            command:
              "C:\\Users\\Alice\\AppData\\Roaming\\npm\\npm.cmd install -g @openai/codex@latest",
            args: [],
            shell: true,
            windowsHide: true,
          },
        ]);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args, options) => {
            calls.push({
              command,
              args,
              shell: options.shell,
              windowsHide: (options as ChildProcess.CommandOptions & { windowsHide?: boolean })
                .windowsHide,
            });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("updates a single provider instance without touching sibling instances", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const personalInstanceId = ProviderInstanceId.make("codex_personal");
      const workInstanceId = ProviderInstanceId.make("codex_work");
      const refreshedInstanceIds: Array<ProviderInstanceId> = [];
      const { registry } = yield* makeRegistry([
        {
          ...baseProvider,
          instanceId: personalInstanceId,
          version: "0.124.0-alpha.3",
        },
        {
          ...baseProvider,
          instanceId: workInstanceId,
          version: "0.124.0-alpha.3",
        },
      ]);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex-instance-test",
              updateExecutable: "vp",
              updateArgs: ["i", "-g", "@openai/codex"],
              updateLockKey: "vite-plus-global",
            }),
          ).pipe(
            Effect.tap(() => Effect.sync(() => assert.strictEqual(instanceId, personalInstanceId))),
          ),
        refreshInstance: (instanceId) =>
          registry.refreshInstance(instanceId).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                refreshedInstanceIds.push(instanceId);
              }),
            ),
          ),
      });

      const result = yield* updater.updateProvider({
        provider: CODEX_DRIVER,
        instanceId: personalInstanceId,
      });

      assert.deepStrictEqual(calls, [
        {
          command: "vp",
          args: ["i", "-g", "@openai/codex"],
        },
      ]);
      assert.deepStrictEqual(refreshedInstanceIds, [personalInstanceId]);
      assert.strictEqual(result.providers[0]?.instanceId, personalInstanceId);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(result.providers[1]?.instanceId, workInstanceId);
      assert.strictEqual(result.providers[1]?.updateState, undefined);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.124.0-alpha.3"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("records command failure output in provider update state and the server log", () => {
    // The update state is memory-only and a retry replaces it; the log keeps it.
    const warnings: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(JSON.stringify(message));
    });

    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      const updateState = result.providers[0]?.updateState;

      assert.strictEqual(updateState?.status, "failed");
      assert.strictEqual(updateState?.message, "Update command exited with code 1.");
      assert.include(updateState?.output ?? "", "permission denied");
      assert.isTrue(
        warnings.some(
          (warning) =>
            warning.includes("Update command exited with code 1.") &&
            warning.includes("permission denied"),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({ stderr: "permission denied", code: 1 })),
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  for (const { name, output, folderError } of [
    {
      name: "explains npm failing to rename an agent in a protected folder",
      output: {
        stderr:
          "npm error code EACCES\nnpm error syscall rename\nnpm error path /private/tools/codex",
      },
      folderError: true,
    },
    {
      name: "recognizes a file permission error on stdout",
      output: { stdout: "npm ERR! EPERM: operation not permitted, unlink 'C:\\tools\\codex.exe'" },
      folderError: true,
    },
    {
      name: "explains a read-only installation folder",
      output: { stderr: "EROFS: read-only file system, mkdir '/opt/tools'" },
      folderError: true,
    },
    {
      name: "does not infer folder permissions from the exit code alone",
      output: { stderr: "Registry request failed" },
      folderError: false,
    },
    {
      name: "does not mistake a refused connection for a folder error",
      output: { stderr: "npm error code EACCES\nnpm error syscall connect" },
      folderError: false,
    },
  ]) {
    it.effect(name, () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry();
        const updater = yield* makeTestRunner(registry);
        const result = yield* updater.updateProvider(CODEX_DRIVER);
        const state = result.providers[0]?.updateState;

        assert.strictEqual(state?.status, "failed");
        assert.strictEqual(
          state?.message,
          folderError
            ? "Permission denied. Check that Threadlines can write to the agent's install folder, then try again."
            : "Update command exited with code 243.",
        );
        assert.strictEqual(state?.output, output.stderr ?? output.stdout);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer(() => ({ ...output, code: 243 })),
            Logger.layer([]),
          ),
        ),
      ),
    );
  }

  it.effect("explains a command that WSL refused to start", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);

      assert.strictEqual(
        result.providers[0]?.updateState?.message,
        "WSL isn't ready: Windows Subsystem for Linux has no installed distributions. Run `wsl --install` in an administrator terminal, restart Windows, then try again.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          // wsl.exe writes its own errors as UTF-16, read here as UTF-8.
          mockSpawnerLayer(() => ({
            stdout: [
              ..."Windows Subsystem for Linux has no installed distributions.\r\nError code: Wsl/Service/WSL_E_DEFAULT_DISTRO_NOT_FOUND\r\n",
            ]
              .map((char) => `${char}\0`)
              .join(""),
            code: -1,
          })),
        ),
      ),
    ),
  );

  it.effect("runs the Windows Claude update directly when no Claude process is active", () => {
    const calls: Array<{
      kind: "preflight" | "update";
      command: string;
      args: ReadonlyArray<string>;
      shell: ChildProcess.CommandOptions["shell"];
      windowsHide: boolean | undefined;
    }> = [];
    return withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(claudeWindowsUpdateCapabilities()),
        });

        const result = yield* updater.updateProvider(CLAUDE_DRIVER);

        assert.deepStrictEqual(
          calls.map(({ args, ...call }) => {
            const encodedCommandIndex = args.indexOf("-EncodedCommand");
            const encodedCommand = args[encodedCommandIndex + 1];
            return {
              ...call,
              args: args.slice(0, encodedCommandIndex + 1),
              encodedCommand:
                call.kind === "update"
                  ? (encodedCommand?.length ?? 0)
                  : encodedCommand
                    ? "present"
                    : "missing",
            };
          }),
          [
            {
              kind: "preflight",
              command: "powershell.exe",
              args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand"],
              encodedCommand: "present",
              shell: undefined,
              windowsHide: true,
            },
            {
              kind: "update",
              command: "powershell.exe",
              args: ["-NoProfile", "-EncodedCommand"],
              encodedCommand: 10_000,
              shell: undefined,
              windowsHide: true,
            },
          ],
        );
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args, options) => {
            const kind = args.includes(OVERSIZED_WINDOWS_UPDATE_PAYLOAD) ? "update" : "preflight";
            calls.push({
              kind,
              command,
              args,
              shell: options.shell,
              windowsHide: (options as ChildProcess.CommandOptions & { windowsHide?: boolean })
                .windowsHide,
            });
            return kind === "preflight" ? {} : { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("blocks the Windows Claude update when claude.exe is active", () => {
    const calls: string[] = [];
    return withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(claudeWindowsUpdateCapabilities()),
        });

        const result = yield* updater.updateProvider(CLAUDE_DRIVER);
        const updateState = result.providers[0]?.updateState;

        assert.deepStrictEqual(calls, ["command:powershell.exe preflight"]);
        assert.strictEqual(updateState?.status, "failed");
        assert.include(updateState?.message ?? "", "Claude is still running");
        assert.include(updateState?.output ?? "", "claude.exe");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args) => {
            const kind = args.includes(OVERSIZED_WINDOWS_UPDATE_PAYLOAD) ? "update" : "preflight";
            calls.push(`command:${command} ${kind}`);
            if (kind === "preflight") {
              return {
                stdout: JSON.stringify({
                  ProcessId: 1234,
                  ParentProcessId: 5678,
                  ExecutablePath: "C:\\Users\\Will\\.local\\bin\\claude.exe",
                  CommandLine: "claude --output-format stream-json",
                }),
              };
            }
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("stops Windows Claude processes that block the native updater", () => {
    const calls: string[] = [];
    return withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const failedClaudeProvider: ServerProvider = {
          ...baseClaudeProvider,
          updateState: {
            status: "failed",
            startedAt: "2026-04-06T10:00:00.000Z",
            finishedAt: "2026-04-06T10:00:01.000Z",
            message:
              "Claude is still running (2 processes found), so Windows cannot replace its executable.",
            output: null,
          },
        };
        const { registry, updateStatesRef } = yield* makeRegistry(failedClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(claudeWindowsUpdateCapabilities()),
        });

        const result = yield* updater.resolveUpdateBlockers(CLAUDE_DRIVER);
        const updateState = result.providers[0]?.updateState;
        const publishedStates = yield* Ref.get(updateStatesRef);

        assert.deepStrictEqual(calls, ["command:powershell.exe stop"]);
        assert.strictEqual(result.stoppedProcessCount, 2);
        assert.strictEqual(result.remainingProcessCount, 0);
        assert.strictEqual(updateState, undefined);
        assert.include(result.message, "Stopped 2 processes");
        assert.isFalse(
          publishedStates.some((state) => state.status === "running" || state.status === "queued"),
        );
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command) => {
            calls.push(`command:${command} stop`);
            return {
              stdout: JSON.stringify({
                StoppedProcessCount: 2,
                RemainingProcessCount: 0,
                Remaining: [],
              }),
            };
          }),
        ),
      ),
    );
  });

  it.effect("records a failure without publishing running when Claude processes remain", () =>
    withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const { registry, updateStatesRef } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(claudeWindowsUpdateCapabilities()),
        });

        const result = yield* updater.resolveUpdateBlockers(CLAUDE_DRIVER);
        const updateState = result.providers[0]?.updateState;
        const publishedStates = yield* Ref.get(updateStatesRef);

        assert.strictEqual(result.stoppedProcessCount, 1);
        assert.strictEqual(result.remainingProcessCount, 1);
        assert.strictEqual(updateState?.status, "failed");
        assert.include(updateState?.message ?? "", "Claude still has 1 process running");
        assert.isFalse(
          publishedStates.some((state) => state.status === "running" || state.status === "queued"),
        );
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({
            stdout: JSON.stringify({
              StoppedProcessCount: 1,
              RemainingProcessCount: 1,
              Remaining: [{ ProcessId: 9999 }],
            }),
          })),
        ),
      ),
    ),
  );

  it.effect("keeps the stop command's output when Claude processes cannot be stopped", () =>
    withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(claudeWindowsUpdateCapabilities()),
        });

        const exit = yield* Effect.exit(updater.resolveUpdateBlockers(CLAUDE_DRIVER));
        const updateState = (yield* registry.getProviders)[0]?.updateState;

        assert.isTrue(Exit.isFailure(exit));
        assert.strictEqual(updateState?.status, "failed");
        assert.include(updateState?.message ?? "", "could not stop Claude processes");
        assert.include(updateState?.output ?? "", "Access is denied");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({ stderr: "Access is denied", code: 1 })),
        ),
      ),
    ),
  );

  it.effect("does not emit the native auto-stop lock message for npm-managed Windows Claude", () =>
    withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseClaudeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(
              makeProviderMaintenanceCapabilities({
                provider: CLAUDE_DRIVER,
                packageName: "@anthropic-ai/claude-code",
                updateExecutable: "npm",
                updateArgs: ["install", "-g", "@anthropic-ai/claude-code@latest"],
                updateLockKey: "npm-global",
              }),
            ),
        });

        const result = yield* updater.updateProvider(CLAUDE_DRIVER);
        const updateState = result.providers[0]?.updateState;

        assert.strictEqual(updateState?.status, "failed");
        assert.notInclude((updateState?.message ?? "").toLowerCase(), "replace its executable");
        assert.include(updateState?.message ?? "", "Close running sessions and try again.");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({
            stderr:
              "The process cannot access the file because it is being used by another process.",
            code: 1,
          })),
        ),
      ),
    ),
  );

  it.effect("applies provider-owned environment to update commands", () => {
    const calls: Array<{
      environment: ChildProcess.CommandOptions["env"];
      extendEnv: ChildProcess.CommandOptions["extendEnv"];
    }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: "npm",
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
              updateEnvironmentPatch: {
                NPM_CONFIG_PREFIX: "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm",
              },
            }),
          ),
      });

      const result = yield* runner.updateProvider(CODEX_DRIVER);

      assert.deepStrictEqual(calls, [
        {
          environment: {
            NPM_CONFIG_PREFIX: "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm",
          },
          extendEnv: true,
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((_command, _args, options) => {
            calls.push({
              environment: options.env,
              extendEnv: options.extendEnv,
            });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "marks successful commands as unchanged when the refreshed provider is still outdated",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry({
          ...baseProvider,
          installed: true,
          version: "0.1.0",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);

        assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
        assert.include(result.providers[0]?.updateState?.message ?? "", "still detects");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("9.9.9"),
            mockSpawnerLayer(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  it.effect("installs a missing provider in the npm prefix and records success", () => {
    const calls: Array<{
      environment: ChildProcess.CommandOptions["env"];
      extendEnv: ChildProcess.CommandOptions["extendEnv"];
    }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(missingCodexProvider, {
        onRefreshInstance: (providers) =>
          providers.map((provider) =>
            provider.instanceId === CODEX_INSTANCE_ID
              ? { ...provider, installed: true, version: "1.0.0", status: "ready" as const }
              : provider,
          ),
      });
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(codexInstallCapabilities()),
      });

      const result = yield* runner.updateProvider({
        provider: CODEX_DRIVER,
        action: "install",
      });

      assert.deepStrictEqual(calls, [
        {
          environment: { NPM_CONFIG_PREFIX: NPM_PREFIX },
          extendEnv: true,
        },
      ]);
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => state.status),
        ["queued", "running", "succeeded"],
      );
      assert.strictEqual(result.providers[0]?.installed, true);
      assert.strictEqual(result.providers[0]?.updateState?.message, "Provider installed.");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("1.0.0"),
          mockSpawnerLayer((_command, _args, options) => {
            calls.push({ environment: options.env, extendEnv: options.extendEnv });
            return { stdout: "added 1 package" };
          }),
        ),
      ),
    );
  });

  it.effect("reports an install that left the provider CLI missing as unchanged", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry(missingCodexProvider);
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(codexInstallCapabilities()),
      });

      const result = yield* runner.updateProvider({
        provider: CODEX_DRIVER,
        action: "install",
      });

      assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
      assert.include(result.providers[0]?.updateState?.message ?? "", "still cannot find");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("1.0.0"),
          mockSpawnerLayer(() => ({ stdout: "added 1 package" })),
        ),
      ),
    ),
  );

  it.effect(
    "reinstalls once when an update exits cleanly and leaves a CLI that cannot start",
    () => {
      const calls: Array<ReadonlyArray<string>> = [];
      return Effect.gen(function* () {
        // npm skipped the platform package on the first run; the second fetches it.
        const { registry, updateStatesRef } = yield* makeRegistry(
          { ...baseProvider, version: "1.0.0" },
          {
            onRefreshInstance: (providers) =>
              providers.map((provider) =>
                calls.length < 2
                  ? { ...provider, version: null, status: "error" as const, runnable: false }
                  : { ...baseProvider, version: "1.1.0" },
              ),
          },
        );
        const runner = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () =>
            Effect.succeed(codexRepairCapabilities()),
        });

        const result = yield* runner.updateProvider(CODEX_DRIVER);

        assert.deepStrictEqual(calls, [
          ["install", "-g", "@openai/codex@latest"],
          ["install", "-g", "@openai/codex@latest"],
        ]);
        assert.deepStrictEqual(
          (yield* Ref.get(updateStatesRef)).map((state) => state.status),
          ["queued", "running", "succeeded"],
        );
        assert.strictEqual(result.providers[0]?.version, "1.1.0");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("1.1.0"),
            mockSpawnerLayer((_command, args) => {
              calls.push(args);
              return { stdout: "changed 1 package" };
            }),
          ),
        ),
      );
    },
  );

  it.effect("pins an idle update and its repair and never runs a canceled or changed offer", () => {
    const calls: ReadonlyArray<string>[] = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(
        { ...baseProvider, version: "1.0.0" },
        {
          onRefreshInstance: (providers) =>
            providers.map((p) =>
              calls.length < 2
                ? { ...p, runnable: false, version: null, status: "error" as const }
                : { ...baseProvider, version: "1.1.0" },
            ),
        },
      );
      const capabilities = codexRepairCapabilities();
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
      });
      const whenIdle = {
        version: "1.1.0",
        command: capabilities.update!.command,
        claim: Effect.succeed(true),
      };
      const run = (input: typeof whenIdle) =>
        runner.updateProvider({ provider: CODEX_DRIVER, whenIdle: input });
      yield* run({ ...whenIdle, claim: Effect.succeed(false) });
      yield* Effect.flip(run({ ...whenIdle, command: "another installer" }));
      yield* Effect.flip(run({ ...whenIdle, version: "latest" }));
      assert.deepStrictEqual(calls, []);
      const result = yield* run(whenIdle);
      assert.deepStrictEqual(calls, [
        ["install", "-g", "@openai/codex@1.1.0"],
        ["install", "-g", "@openai/codex@1.1.0"],
      ]);
      assert.equal(result.providers[0]?.version, "1.1.0");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("1.1.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args);
            return { stdout: "changed 1 package" };
          }),
        ),
      ),
    );
  });

  it.effect("reports the reinstall's own failure when the retry after an update fails", () => {
    const brokenMessage = "Codex is installed but cannot start. Missing optional dependency.";
    let commandRuns = 0;
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(
        { ...baseProvider, version: "1.0.0" },
        {
          onRefreshInstance: (providers) =>
            providers.map((provider) => ({
              ...provider,
              version: null,
              status: "error" as const,
              runnable: false,
              message: brokenMessage,
            })),
        },
      );
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(codexRepairCapabilities()),
      });

      const result = yield* runner.updateProvider(CODEX_DRIVER);
      const state = result.providers[0]?.updateState;

      assert.strictEqual(commandRuns, 2);
      assert.strictEqual(state?.status, "failed");
      assert.include(state?.message ?? "", "cannot start");
      // The retry's error, not the first run's clean output, and the reason last.
      assert.include(state?.output ?? "", "EACCES");
      assert.isTrue(state?.output?.endsWith(brokenMessage));
      assert.isAtMost(state?.output?.length ?? 0, 10_000);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("1.1.0"),
          mockSpawnerLayer(() => {
            commandRuns += 1;
            return commandRuns === 1
              ? { stdout: "changed 1 package" }
              : {
                  stderr: "npm error code EACCES",
                  // More than the wire allows once the reason is added.
                  stdout: "npm warn deprecated ".repeat(1_000),
                  code: 243,
                };
          }),
          Logger.layer([]),
        ),
      ),
    );
  });

  it.effect("fails a reinstall that still leaves the CLI unable to start", () => {
    const brokenMessage = "Codex is installed but cannot start. Missing optional dependency.";
    let commandRuns = 0;
    return Effect.gen(function* () {
      const brokenProvider: ServerProvider = {
        ...baseProvider,
        status: "error",
        runnable: false,
        message: brokenMessage,
      };
      const { registry } = yield* makeRegistry(brokenProvider);
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(codexRepairCapabilities()),
      });

      const result = yield* runner.updateProvider({ provider: CODEX_DRIVER, action: "repair" });

      assert.strictEqual(commandRuns, 1);
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
      assert.include(result.providers[0]?.updateState?.message ?? "", "still cannot start");
      assert.include(result.providers[0]?.updateState?.output ?? "", brokenMessage);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("1.0.0"),
          mockSpawnerLayer(() => {
            commandRuns += 1;
            return { stdout: "changed 1 package" };
          }),
          Logger.layer([]),
        ),
      ),
    );
  });

  it.effect("queues an install behind an update holding the same package-manager lock", () => {
    const firstStartedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseFirstLatch: { resolve: () => void } = { resolve: () => {} };
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedLatch.resolve = resolve;
    });
    const releaseFirst = new Promise<void>((resolve) => {
      releaseFirstLatch.resolve = resolve;
    });
    let commandCount = 0;
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry([missingCodexProvider, baseOpenCodeProvider]);
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            provider === OPENCODE_DRIVER ? lifecycleFor(provider) : codexInstallCapabilities(),
          ),
      });

      const update = yield* runner.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => firstStarted);

      const install = yield* runner
        .updateProvider({ provider: CODEX_DRIVER, action: "install" })
        .pipe(Effect.forkScoped);
      let codexUpdateStatus: string | undefined;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        codexUpdateStatus = (yield* registry.getProviders).find(
          (provider) => provider.instanceId === CODEX_INSTANCE_ID,
        )?.updateState?.status;
        if (codexUpdateStatus === "queued") {
          break;
        }
        yield* Effect.yieldNow;
      }

      // The install waits on the update's `npm-global` lock instead of racing
      // it: one package-manager command runs at a time.
      assert.strictEqual(codexUpdateStatus, "queued");
      assert.strictEqual(commandCount, 1);

      releaseFirstLatch.resolve();
      yield* Fiber.join(update);
      yield* Fiber.join(install);
      assert.strictEqual(commandCount, 2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => {
            commandCount += 1;
            if (commandCount === 1) {
              firstStartedLatch.resolve();
              return {
                stdout: "updated",
                exitCode: Effect.promise(() => releaseFirst).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              };
            }
            return { stdout: "added 1 package" };
          }),
        ),
      ),
    );
  });

  it.effect("keeps an update running and locked after its requesting client disconnects", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);
      yield* Fiber.interrupt(first);

      const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(second), true);
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause);
        assert.strictEqual(isServerProviderUpdateError(error), true);
        if (isServerProviderUpdateError(error)) {
          assert.include(error.reason, "already running");
        }
      }

      releaseLatch.resolve();
      while ((yield* registry.getProviders)[0]?.updateState?.status !== "succeeded") {
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => {
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("serializes different providers that share the same update lock key", () => {
    const firstStartedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseFirstLatch: { resolve: () => void } = { resolve: () => {} };
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedLatch.resolve = resolve;
    });
    const releaseFirst = new Promise<void>((resolve) => {
      releaseFirstLatch.resolve = resolve;
    });
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry([baseProvider, baseOpenCodeProvider]);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
              updateExecutable: "npm",
              updateArgs:
                provider === OPENCODE_DRIVER
                  ? ["install", "-g", "opencode-ai@latest"]
                  : ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
            }),
          ),
      });

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => firstStarted);

      const second = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
      let providersWhileQueued: ReadonlyArray<ServerProvider> = [];
      for (let attempt = 0; attempt < 20; attempt += 1) {
        providersWhileQueued = yield* registry.getProviders;
        const queuedStatus = providersWhileQueued.find(
          (provider) => provider.instanceId === OPENCODE_INSTANCE_ID,
        )?.updateState?.status;
        if (queuedStatus === "queued") {
          break;
        }
        yield* Effect.yieldNow;
      }
      assert.deepStrictEqual(calls, ["install -g @openai/codex@latest"]);
      assert.strictEqual(
        providersWhileQueued.find((provider) => provider.instanceId === OPENCODE_INSTANCE_ID)
          ?.updateState?.status,
        "queued",
      );

      releaseFirstLatch.resolve();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual(calls, [
        "install -g @openai/codex@latest",
        "install -g opencode-ai@latest",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args.join(" "));
            if (calls.length === 1) {
              firstStartedLatch.resolve();
              return {
                stdout: "updated",
                exitCode: Effect.promise(() => releaseFirst).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              };
            }
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("accepts arbitrary driver-provided update lock keys", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex",
              updateExecutable: "npm",
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "unknown-lock-key",
            }),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(calls, ["install -g @openai/codex@latest"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "releases the running-provider marker when interrupted after queuing but before the lock run starts",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        let blockQueuedState = true;
        const queuedStateWrittenLatch: { resolve: () => void } = { resolve: () => {} };
        const releaseQueuedStateLatch: { resolve: () => void } = { resolve: () => {} };
        const queuedStateWritten = new Promise<void>((resolve) => {
          queuedStateWrittenLatch.resolve = resolve;
        });
        const releaseQueuedState = new Promise<void>((resolve) => {
          releaseQueuedStateLatch.resolve = resolve;
        });

        const updater = yield* makeTestRunner({
          ...registry,
          setProviderMaintenanceActionState: Effect.fn(
            "providerMaintenanceRunner.test.blockQueuedState",
          )(function* (input) {
            const providers = yield* registry.setProviderMaintenanceActionState(input);
            if (input.state?.status === "queued" && blockQueuedState) {
              queuedStateWrittenLatch.resolve();
              yield* Effect.promise(() => releaseQueuedState);
            }
            return providers;
          }),
        });

        const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
        yield* Effect.promise(() => queuedStateWritten);
        blockQueuedState = false;

        yield* Fiber.interrupt(first);
        releaseQueuedStateLatch.resolve();

        const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
        assert.strictEqual(Exit.isSuccess(second), true);
        if (Exit.isSuccess(second)) {
          assert.strictEqual(second.value.providers[0]?.updateState?.status, "succeeded");
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );
});
