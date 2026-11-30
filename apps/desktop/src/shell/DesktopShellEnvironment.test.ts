import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopShellEnvironment from "./DesktopShellEnvironment.ts";

const textEncoder = new TextEncoder();

function envOutput(values: Readonly<Record<string, string>>): string {
  return Object.entries(values)
    .flatMap(([name, value]) => [
      `__THREADLINES_ENV_${name}_START__`,
      value,
      `__THREADLINES_ENV_${name}_END__`,
    ])
    .join("\n");
}

function makeProcess(output: string): ChildProcessSpawner.ChildProcessHandle {
  const stdout = output.length === 0 ? Stream.empty : Stream.make(textEncoder.encode(output));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout,
    stderr: Stream.empty,
    all: stdout,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
}

function withProcessEnv<A, E, R>(
  env: NodeJS.ProcessEnv,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env;
      process.env = env;
      return previous;
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        process.env = previous;
      }),
  );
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

function commandWindowsHide(command: ChildProcess.Command): boolean | undefined {
  if (command._tag !== "StandardCommand") return undefined;
  return (
    command.options as ChildProcess.CommandOptions & {
      readonly windowsHide?: boolean | undefined;
    }
  ).windowsHide;
}

function runShellEnvironment(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly accountLoginShell?: string;
  readonly commandAvailable?: (command: string) => boolean;
  readonly handler: (command: ChildProcess.Command) => string;
}) {
  const environmentLayer = Layer.succeed(
    DesktopEnvironment.DesktopEnvironment,
    DesktopEnvironment.DesktopEnvironment.of({
      platform: input.platform,
      accountLoginShell: input.accountLoginShell,
    } as DesktopEnvironment.DesktopEnvironmentShape),
  );
  const spawnerLayer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => Effect.succeed(makeProcess(input.handler(command)))),
  );

  const shellLayer = input.commandAvailable
    ? DesktopShellEnvironment.makeLayer({ commandAvailable: input.commandAvailable })
    : DesktopShellEnvironment.layer;

  const program = Effect.gen(function* () {
    const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
    yield* shellEnvironment.installIntoProcess;
    return yield* shellEnvironment.prepared;
  }).pipe(
    Effect.provide(shellLayer.pipe(Layer.provide(Layer.mergeAll(environmentLayer, spawnerLayer)))),
  );

  return withProcessEnv(input.env, program);
}

describe("DesktopShellEnvironment", () => {
  it.effect("hydrates PATH and missing SSH_AUTH_SOCK from the login shell on macOS", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/Users/test/.local/bin:/usr/bin",
      };
      const commands: ChildProcess.Command[] = [];

      const prepared = yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: (command) => {
          commands.push(command);
          return envOutput({
            PATH: "/opt/homebrew/bin:/usr/bin",
            SSH_AUTH_SOCK: "/tmp/secretive.sock",
            HOMEBREW_PREFIX: "/opt/homebrew",
          });
        },
      });

      // The backend this starts can skip its own probe.
      assert.equal(prepared, true);
      assert.equal(commands.length, 1);
      assert.equal(commands[0]?._tag === "StandardCommand" ? commands[0].command : "", "/bin/zsh");
      assert.equal(env.PATH, "/opt/homebrew/bin:/usr/bin:/Users/test/.local/bin");
      assert.equal(env.SSH_AUTH_SOCK, "/tmp/secretive.sock");
      assert.equal(env.HOMEBREW_PREFIX, "/opt/homebrew");
    }),
  );

  // The backend skips its own probe once this one answers, and its probe
  // tries the account's login shell, so this one must too.
  it.effect("tries the account's login shell when SHELL is unset", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      const shells: string[] = [];
      const prepared = yield* runShellEnvironment({
        env,
        platform: "darwin",
        accountLoginShell: "/opt/homebrew/bin/fish",
        handler: (command) => {
          if (command._tag === "StandardCommand") shells.push(command.command);
          return envOutput({ PATH: "/opt/homebrew/bin:/usr/bin" });
        },
      });
      assert.deepEqual(shells, ["/opt/homebrew/bin/fish"]);
      assert.equal(prepared, true);
    }),
  );

  it.effect("reports nothing prepared when no shell answers", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };
      const prepared = yield* runShellEnvironment({ env, platform: "darwin", handler: () => "" });
      assert.equal(prepared, false);
      assert.equal(env.PATH, "/usr/bin");
    }),
  );

  it.effect("preserves inherited POSIX values when present", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
        SSH_AUTH_SOCK: "/tmp/inherited.sock",
      };

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: () =>
          envOutput({
            PATH: "/opt/homebrew/bin:/usr/bin",
            SSH_AUTH_SOCK: "/tmp/login-shell.sock",
          }),
      });

      assert.equal(env.PATH, "/opt/homebrew/bin:/usr/bin");
      assert.equal(env.SSH_AUTH_SOCK, "/tmp/inherited.sock");
    }),
  );

  it.effect("hydrates PATH and missing SSH_AUTH_SOCK from the login shell on linux", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/bin/zsh",
        PATH: "/usr/bin",
      };

      yield* runShellEnvironment({
        env,
        platform: "linux",
        handler: () =>
          envOutput({
            PATH: "/home/linuxbrew/.linuxbrew/bin:/usr/bin",
            SSH_AUTH_SOCK: "/tmp/secretive.sock",
          }),
      });

      assert.equal(env.PATH, "/home/linuxbrew/.linuxbrew/bin:/usr/bin");
      assert.equal(env.SSH_AUTH_SOCK, "/tmp/secretive.sock");
    }),
  );

  it.effect("falls back to launchctl PATH on macOS when shell probing does not return one", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = {
        SHELL: "/opt/homebrew/bin/nu",
        PATH: "/usr/bin",
      };
      const commands: string[] = [];

      yield* runShellEnvironment({
        env,
        platform: "darwin",
        handler: (command) => {
          if (command._tag !== "StandardCommand") return "";
          commands.push(command.command);
          return command.command === "/bin/launchctl" ? "/opt/homebrew/bin:/usr/bin" : "";
        },
      });

      assert.deepEqual(commands, ["/opt/homebrew/bin/nu", "/bin/zsh", "/bin/launchctl"]);
      assert.equal(env.PATH, "/opt/homebrew/bin:/usr/bin");
    }),
  );

  it.effect(
    "reads Windows PATH from the registry without spawning PowerShell when node is available",
    () =>
      withProcessPlatform(
        "win32",
        Effect.gen(function* () {
          const env: NodeJS.ProcessEnv = {
            PATH: "C:\\Windows\\System32",
            SystemRoot: "C:\\Windows",
            USERPROFILE: "C:\\Users\\testuser",
          };
          const commands: Array<string> = [];

          const prepared = yield* runShellEnvironment({
            env,
            platform: "win32",
            commandAvailable: (command) => command === "node",
            handler: (command) => {
              if (command._tag !== "StandardCommand") return "";
              commands.push(command.command);
              if (command.args.includes("HKCU\\Environment")) {
                return "\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\Tools\r\n";
              }
              return "\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\r\n    Path    REG_SZ    C:\\Program Files\\nodejs\r\n";
            },
          });

          assert.equal(prepared, true);
          assert.deepEqual(commands, [
            "C:\\Windows\\System32\\reg.exe",
            "C:\\Windows\\System32\\reg.exe",
          ]);
          assert.include(env.PATH ?? "", "C:\\Program Files\\nodejs");
          assert.include(env.PATH ?? "", "C:\\Users\\testuser\\Tools");
        }),
      ),
  );

  it.effect(
    "falls back to PowerShell profile environment on Windows when node is unavailable",
    () =>
      withProcessPlatform(
        "win32",
        Effect.gen(function* () {
          const env: NodeJS.ProcessEnv = {
            PATH: "C:\\Windows\\System32",
            APPDATA: "C:\\Users\\testuser\\AppData\\Roaming",
            LOCALAPPDATA: "C:\\Users\\testuser\\AppData\\Local",
            ProgramFiles: "C:\\Program Files",
            USERPROFILE: "C:\\Users\\testuser",
          };
          const commands: ChildProcess.Command[] = [];

          yield* runShellEnvironment({
            env,
            platform: "win32",
            commandAvailable: () => false,
            handler: (command) => {
              commands.push(command);
              if (command._tag !== "StandardCommand") return "";
              if (command.command.toLowerCase().endsWith("\\reg.exe")) return "";
              const loadProfile = !command.args.includes("-NoProfile");
              return loadProfile
                ? envOutput({
                    PATH: "C:\\Profile\\Node;C:\\Windows\\System32",
                    FNM_DIR: "C:\\Users\\testuser\\AppData\\Roaming\\fnm",
                    FNM_MULTISHELL_PATH:
                      "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
                  })
                : envOutput({ PATH: "C:\\Custom\\Bin;C:\\Windows\\System32" });
            },
          });

          assert.equal(
            env.PATH,
            [
              "C:\\Profile\\Node",
              "C:\\Windows\\System32",
              "C:\\Program Files\\Git\\cmd",
              "C:\\Program Files\\GitHub CLI",
              "C:\\Program Files\\nodejs",
              "C:\\Users\\testuser\\AppData\\Roaming\\npm",
              "C:\\Users\\testuser\\AppData\\Local\\Microsoft\\WindowsApps",
              "C:\\Users\\testuser\\AppData\\Local\\Programs\\Git\\cmd",
              "C:\\Users\\testuser\\AppData\\Local\\Programs\\GitHub CLI",
              "C:\\Users\\testuser\\AppData\\Local\\Programs\\nodejs",
              "C:\\Users\\testuser\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin",
              "C:\\Users\\testuser\\AppData\\Local\\Volta\\bin",
              "C:\\Users\\testuser\\AppData\\Local\\cursor-agent",
              "C:\\Users\\testuser\\AppData\\Local\\pnpm",
              "C:\\Users\\testuser\\.local\\bin",
              "C:\\Users\\testuser\\.bun\\bin",
              "C:\\Users\\testuser\\scoop\\shims",
              "C:\\Custom\\Bin",
            ].join(";"),
          );
          assert.equal(env.FNM_DIR, "C:\\Users\\testuser\\AppData\\Roaming\\fnm");
          assert.equal(
            env.FNM_MULTISHELL_PATH,
            "C:\\Users\\testuser\\AppData\\Local\\fnm_multishells\\123",
          );
          assert.isTrue(commands.every((command) => commandWindowsHide(command) === true));
        }),
      ),
  );
});
