import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scheduler from "effect/Scheduler";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  InvalidJjBinaryPathError,
  isWindowsCommandNotFound,
  ProcessOutputLimitError,
  ProcessRunner,
  ProcessSpawnError,
  ProcessTimeoutError,
  layer as ProcessRunnerLive,
  type ProcessRunInput,
} from "./processRunner.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import {
  GIT_NOT_SET_UP_ON_MAC,
  GitInstallProbe,
  type GitInstallProbeShape,
} from "./vcs/gitLaunch.ts";

type ChildProcessCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: ChildProcess.CommandOptions & { readonly windowsHide?: boolean | undefined };
};

// Accesses private properties of ChildProcessCommand for testing purposes
function asChildProcessCommand(command: unknown): ChildProcessCommand {
  return command as ChildProcessCommand;
}

function makeHandle(input: {
  readonly stdout?: string | Stream.Stream<Uint8Array>;
  readonly stderr?: string | Stream.Stream<Uint8Array>;
  readonly code?: number;
  readonly stdin?: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: input.stdin ?? Sink.drain,
    stdout:
      typeof input.stdout === "string"
        ? Stream.encodeText(Stream.make(input.stdout))
        : (input.stdout ?? Stream.empty),
    stderr:
      typeof input.stderr === "string"
        ? Stream.encodeText(Stream.make(input.stderr))
        : (input.stderr ?? Stream.empty),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeSpawner(
  f: (command: ChildProcessCommand) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle>,
) {
  return ChildProcessSpawner.make((command) => f(asChildProcessCommand(command)));
}

function withProcessPlatform<A, E, R>(
  platform: NodeJS.Platform,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: platform });
      return descriptor;
    }),
    () => effect,
    (descriptor) =>
      Effect.sync(() => {
        if (descriptor) {
          Object.defineProperty(process, "platform", descriptor);
        }
      }),
  );
}

const runWith =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) => (input: ProcessRunInput) =>
    Effect.service(ProcessRunner).pipe(
      Effect.flatMap((runner) =>
        runner.run({
          ...input,
          shell: input.shell ?? false,
        }),
      ),
      Effect.provide(
        ProcessRunnerLive.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
    );

describe("runProcess", () => {
  it.effect("collects stdout through an injected ChildProcessSpawner", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner((command) =>
        Effect.sync(() => {
          expect(command.command).toBe("fake");
          expect(command.args).toEqual(["stdout-bytes", "32"]);
          return makeHandle({ stdout: "x".repeat(32) });
        }),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "32"],
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("x".repeat(32));
      expect(result.timedOut).toBe(false);
    }),
  );

  it.effect("hides transient child process consoles on Windows", () =>
    withProcessPlatform(
      "win32",
      Effect.gen(function* () {
        const spawner = makeSpawner((command) =>
          Effect.sync(() => {
            expect(command.options.windowsHide).toBe(true);
            return makeHandle({ stdout: "hidden" });
          }),
        );

        const result = yield* runWith(spawner)({
          command: "fake",
          args: ["--hidden"],
        });

        expect(result.stdout).toBe("hidden");
      }),
    ),
  );

  // The probe skips the real git.exe for a server started from Git Bash
  // (MSYSTEM) or with its own GIT_EXEC_PATH. These tests clear both, so the
  // shell that runs them does not decide the outcome.
  const outsideGitBash: NodeJS.ProcessEnv = { MSYSTEM: undefined, GIT_EXEC_PATH: undefined };

  // Git for Windows' real git.exe, as the probe would find it behind the
  // launcher. Reads start on it without a console; anything that can run a
  // hook keeps one.
  it.effect("starts Windows git reads on the real git.exe without a console", () => {
    const realGit = "C:\\Program Files\\Git\\mingw64\\bin\\git.exe";
    const windowsProbe: GitInstallProbeShape = {
      platform: "win32",
      findOnPath: () => "C:\\Program Files\\Git\\cmd\\git.exe",
      isFile: () => true,
      readExecPath: async () => "C:/Program Files/Git/mingw64/libexec/git-core",
    };
    const spawned: ChildProcessCommand[] = [];
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        spawned.push(command);
        return makeHandle({ stdout: "ok" });
      }),
    );
    return Effect.gen(function* () {
      yield* runWith(spawner)({ command: "git", args: ["rev-parse", "HEAD"], env: outsideGitBash });
      yield* runWith(spawner)({
        command: "git",
        args: ["status", "--porcelain=2"],
        env: outsideGitBash,
      });

      const [read, status] = spawned;
      expect(read?.command).toBe(realGit);
      expect(read?.options.detached).toBe(true);
      expect(read?.options.windowsHide).toBe(true);
      expect(read?.options.env).toMatchObject({ LC_ALL: "C" });
      expect(status?.command).toBe("git");
      expect(status?.options.detached).toBeUndefined();
      expect(status?.options.env?.LC_ALL).toBeUndefined();
    }).pipe(Effect.provideService(GitInstallProbe, windowsProbe));
  });

  // Starting Apple's stand-in for git would open its installer over the app.
  it.effect("ends a git command without starting it on a Mac that has no git", () =>
    Effect.gen(function* () {
      const spawned: ChildProcessCommand[] = [];
      const spawner = makeSpawner((command) =>
        Effect.sync(() => {
          spawned.push(command);
          return makeHandle({ stdout: "" });
        }),
      );
      const result = yield* runWith(spawner)({ command: "git", args: ["--version"] });
      expect(result).toMatchObject({ code: 1, stdout: "", stderr: GIT_NOT_SET_UP_ON_MAC });
      expect(spawned).toEqual([]);
    }).pipe(
      Effect.provideService(GitInstallProbe, {
        platform: "darwin",
        findOnPath: () => null,
        isFile: () => false,
        readExecPath: async () => null,
        appleDeveloperToolsInstalled: () => false,
      }),
    ),
  );

  // Git upgraded since the probe: the remembered git.exe is gone.
  it.effect("falls back to plain git when the real git.exe cannot start", () => {
    const windowsProbe: GitInstallProbeShape = {
      platform: "win32",
      findOnPath: () => "C:\\Git\\cmd\\git.exe",
      isFile: () => true,
      readExecPath: async () => "C:/Git/mingw64/libexec/git-core",
    };
    const spawned: string[] = [];
    const spawner = ChildProcessSpawner.make((command) => {
      const { command: executable } = asChildProcessCommand(command);
      spawned.push(executable);
      return executable === "git"
        ? Effect.succeed(makeHandle({ stdout: "abc" }))
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
            }),
          );
    });
    return Effect.gen(function* () {
      const result = yield* runWith(spawner)({
        command: "git",
        args: ["rev-parse", "HEAD"],
        env: outsideGitBash,
      });
      expect(result.stdout).toBe("abc");
      expect(spawned).toEqual(["C:\\Git\\mingw64\\bin\\git.exe", "git"]);
    }).pipe(Effect.provideService(GitInstallProbe, windowsProbe));
  });

  it.effect("fails when output exceeds max buffer in default mode", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ProcessOutputLimitError);
    }),
  );

  it.effect("fails fast on output limit before timeout for long-running output", () =>
    Effect.gen(function* () {
      const textChunk = "x".repeat(64);
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: Stream.fromIterable(Array.from({ length: 10 }, () => textChunk)).pipe(
              Stream.encodeText,
            ),
            exitCode: Effect.never,
          }),
        ),
      );

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["spam-stdout"],
        maxOutputBytes: 128,
        timeout: "2 seconds",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ProcessOutputLimitError);
    }),
  );

  it.effect("truncates output when outputMode is truncate", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
        outputMode: "truncate",
      });

      expect(result.code).toBe(0);
      expect(result.stdout.length).toBeLessThanOrEqual(128);
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stderrTruncated).toBe(false);
    }),
  );

  it.effect("writes stdin before waiting for exit", () =>
    Effect.gen(function* () {
      const stdinWritten = yield* Deferred.make<void>();
      const decoder = new TextDecoder();
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: "stdin payload",
            stdin: Sink.forEach((chunk: Uint8Array) => {
              const text = decoder.decode(chunk, { stream: true });
              return text.includes("stdin payload")
                ? Deferred.succeed(stdinWritten, undefined)
                : Effect.void;
            }),
            exitCode: Deferred.await(stdinWritten).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdin-echo"],
        stdin: "stdin payload",
      });

      expect(result.stdout).toBe("stdin payload");
      expect(result.code).toBe(0);
    }),
  );

  it.effect("returns output for non-zero exit codes", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stderr: "boom", code: 2 })));

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stderr-exit", "boom", "2"],
      });

      expect(result.code).toBe(2);
      expect(result.stderr).toBe("boom");
    }),
  );

  it.effect("fails on timeout", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.never,
          }),
        ),
      );
      const errorFiber = yield* runWith(spawner)({
        command: "fake",
        args: ["sleep"],
        timeout: "50 millis",
      }).pipe(Effect.flip, Effect.forkScoped);

      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(50));
      const error = yield* Fiber.join(errorFiber);

      expect(error).toBeInstanceOf(ProcessTimeoutError);
    }),
  );

  it.effect("returns a synthetic timed out result when timeoutBehavior is timedOutResult", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            exitCode: Effect.never,
          }),
        ),
      );
      const resultFiber = yield* runWith(spawner)({
        command: "fake",
        args: ["sleep"],
        timeout: "50 millis",
        timeoutBehavior: "timedOutResult",
      }).pipe(Effect.forkScoped);

      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(50));
      const result = yield* Fiber.join(resultFiber);

      expect(result).toMatchObject({
        stdout: "",
        stderr: "",
        code: null,
        timedOut: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      });
    }),
  );

  it.effect(
    "uses configured jjBinaryPath directly and rejects invalid relative or wrong-OS paths",
    () => {
      const validCustomJj =
        process.platform === "win32" ? "C:\\tools\\jj.exe" : "/opt/custom/bin/jj";
      const invalidCustomJj =
        process.platform === "win32" ? "/opt/custom/bin/jj" : "C:/tools/jj.exe";
      const spawned: string[] = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const { command: executable } = asChildProcessCommand(command);
        spawned.push(executable);
        return Effect.succeed(makeHandle({ stdout: "jj 0.28.0\n" }));
      });
      const runWithJjPath = (jjBinaryPath: string) =>
        Effect.gen(function* () {
          const runner = yield* ProcessRunner;
          return yield* runner.run({ command: "jj", args: ["--version"] });
        }).pipe(
          Effect.provide(
            ProcessRunnerLive.pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
              Layer.provide(ServerSettingsService.layerTest({ jjBinaryPath })),
            ),
          ),
        );

      return Effect.gen(function* () {
        const ok = yield* runWithJjPath(validCustomJj);
        expect(ok.stdout).toBe("jj 0.28.0\n");
        expect(spawned).toEqual([validCustomJj]);

        const wrongOsErr = yield* runWithJjPath(invalidCustomJj).pipe(Effect.flip);
        expect(wrongOsErr).toBeInstanceOf(ProcessSpawnError);
        if (wrongOsErr instanceof ProcessSpawnError) {
          expect(wrongOsErr.cause).toBeInstanceOf(InvalidJjBinaryPathError);
        }
        expect(spawned).toEqual([validCustomJj]);

        const relativeErr = yield* runWithJjPath("./tools/jj").pipe(Effect.flip);
        expect(relativeErr).toBeInstanceOf(ProcessSpawnError);
        if (relativeErr instanceof ProcessSpawnError) {
          expect(relativeErr.cause).toBeInstanceOf(InvalidJjBinaryPathError);
        }
        expect(spawned).toEqual([validCustomJj]);
      });
    },
  );

  it.live(
    "does not drop fast child stdout when cooperative yielding pauses the event loop during spawn",
    () => {
      // Delay scheduled fiber resumptions by 30ms without spinning the CPU:
      // if Effect yields between NodeChildProcess.spawn and stdout piping, a
      // fast `git --version` exits first and Node discards its unread stdout.
      const delayedScheduler = new Scheduler.MixedScheduler("async", (task) => {
        const timer = setTimeout(task, 30);
        return () => clearTimeout(timer);
      });

      return Effect.gen(function* () {
        const runner = yield* ProcessRunner;
        const result = yield* runner
          .run({
            command: "git",
            args: ["--version"],
          })
          .pipe(
            Effect.provideService(Scheduler.Scheduler, delayedScheduler),
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 3),
          );
        expect(result.code).toBe(0);
        expect(result.stdout).toMatch(/^git version /);
      }).pipe(Effect.provide(ProcessRunnerLive.pipe(Layer.provide(NodeServices.layer))));
    },
  );
});

describe("isWindowsCommandNotFound", () => {
  it("matches the localized German cmd.exe error text", () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });

    try {
      expect(
        isWindowsCommandNotFound(
          1,
          "wird nicht als interner oder externer Befehl, betriebsfahiges Programm oder Batch-Datei erkannt",
        ),
      ).toBe(true);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    }
  });
});
