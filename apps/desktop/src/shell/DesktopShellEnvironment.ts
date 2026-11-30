import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { ChildProcessSpawner } from "effect/process";
import { hideWindowsConsole, makeCommandWithShell } from "@threadlines/shared/childProcess";
import {
  buildWindowsEnvironmentCaptureCommand,
  expandWindowsEnvVars,
  isCommandAvailable,
  parseWindowsRegistryPathOutput,
  resolveCommandPath,
  resolveKnownWindowsCliDirs,
  resolveWindowsRegExecutable,
  WINDOWS_REGISTRY_PATH_KEYS,
} from "@threadlines/shared/shell";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

type EnvironmentPatch = Record<string, string>;

interface ShellEnvironmentConfig {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly userShell: Option.Option<string>;
}

interface WindowsProbeOptions {
  readonly loadProfile: boolean;
}

export interface DesktopShellEnvironmentShape {
  readonly installIntoProcess: Effect.Effect<void, never>;
  /** True once `installIntoProcess` got PATH from the user's shell. */
  readonly prepared: Effect.Effect<boolean>;
}

export class DesktopShellEnvironment extends Context.Service<
  DesktopShellEnvironment,
  DesktopShellEnvironmentShape
>()("threadlines/desktop/ShellEnvironment") {}

const LOGIN_SHELL_ENV_NAMES = [
  "PATH",
  "SSH_AUTH_SOCK",
  "HOMEBREW_PREFIX",
  "HOMEBREW_CELLAR",
  "HOMEBREW_REPOSITORY",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
] as const;
const WINDOWS_PROFILE_ENV_NAMES = ["PATH", "FNM_DIR", "FNM_MULTISHELL_PATH"] as const;
/**
 * PowerShell by full path, so a `pwsh.exe` in the folder the app was started
 * from never stands in for it: PowerShell 7 from PATH when installed, then
 * Windows PowerShell from System32.
 */
const windowsShellCandidates = (env: NodeJS.ProcessEnv = process.env): ReadonlyArray<string> => {
  const pwsh = resolveCommandPath("pwsh.exe", {
    platform: "win32",
    env: { ...env, PATHEXT: ".EXE" },
  });
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "C:\\Windows";
  return [
    ...(pwsh === null ? [] : [pwsh]),
    `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
  ];
};

const LOGIN_SHELL_TIMEOUT = Duration.seconds(5);
const REG_QUERY_TIMEOUT = Duration.seconds(2);
const LAUNCHCTL_TIMEOUT = Duration.seconds(2);
const PROCESS_TERMINATE_GRACE = Duration.seconds(1);

const trimNonEmpty = (value: string | null | undefined): Option.Option<string> =>
  Option.fromNullishOr(value).pipe(
    Option.map((entry) => entry.trim()),
    Option.filter((entry) => entry.length > 0),
  );

const pathDelimiter = (platform: NodeJS.Platform) => (platform === "win32" ? ";" : ":");

const readEnvPath = (env: NodeJS.ProcessEnv): Option.Option<string> =>
  trimNonEmpty(env.PATH ?? env.Path ?? env.path);

const pathComparisonKey = (entry: string, platform: NodeJS.Platform) => {
  const normalized = entry.trim().replace(/^"+|"+$/g, "");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
};

const mergePaths = (
  platform: NodeJS.Platform,
  values: ReadonlyArray<Option.Option<string>>,
): Option.Option<string> => {
  const delimiter = pathDelimiter(platform);
  const entries: string[] = [];
  const seen = new Set<string>();

  for (const value of values) {
    if (Option.isNone(value)) continue;

    for (const entry of value.value.split(delimiter)) {
      const trimmed = entry.trim();
      if (trimmed.length === 0) continue;

      const key = pathComparisonKey(trimmed, platform);
      if (key.length === 0 || seen.has(key)) continue;

      seen.add(key);
      entries.push(trimmed);
    }
  }

  return entries.length > 0 ? Option.some(entries.join(delimiter)) : Option.none();
};

const listLoginShellCandidates = (config: ShellEnvironmentConfig): ReadonlyArray<string> => {
  const fallback =
    config.platform === "darwin" ? "/bin/zsh" : config.platform === "linux" ? "/bin/bash" : "";
  const seen = new Set<string>();
  const candidates: string[] = [];

  for (const candidate of [
    trimNonEmpty(config.env.SHELL),
    config.userShell,
    trimNonEmpty(fallback),
  ]) {
    if (Option.isNone(candidate) || seen.has(candidate.value)) continue;
    seen.add(candidate.value);
    candidates.push(candidate.value);
  }

  return candidates;
};

const startMarker = (name: string) => `__THREADLINES_ENV_${name}_START__`;
const endMarker = (name: string) => `__THREADLINES_ENV_${name}_END__`;

const capturePosixEnvironmentCommand = (names: ReadonlyArray<string>) =>
  names
    .map((name) => {
      return [
        `printf '%s\\n' '${startMarker(name)}'`,
        `printenv ${name} || true`,
        `printf '%s\\n' '${endMarker(name)}'`,
      ].join("; ");
    })
    .join("; ");

const extractEnvironment = (output: string, names: ReadonlyArray<string>): EnvironmentPatch => {
  const environment: EnvironmentPatch = {};

  for (const name of names) {
    const start = output.indexOf(startMarker(name));
    if (start === -1) continue;

    const valueStart = start + startMarker(name).length;
    const end = output.indexOf(endMarker(name), valueStart);
    if (end === -1) continue;

    const value = output
      .slice(valueStart, end)
      .replace(/^\r?\n/, "")
      .replace(/\r?\n$/, "");
    if (value.length > 0) {
      environment[name] = value;
    }
  }

  return environment;
};

const runCommandOutput = Effect.fn("desktop.shellEnvironment.runCommandOutput")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly timeout: Duration.Duration;
  readonly shell?: boolean;
}): Effect.fn.Return<string, never, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(
      makeCommandWithShell(
        input.command,
        input.args,
        hideWindowsConsole({
          shell: input.shell ?? false,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: PROCESS_TERMINATE_GRACE,
        }),
      ),
    )
    .pipe(
      Effect.timeoutOption(input.timeout),
      Effect.map(Option.getOrElse(() => "")),
      Effect.catch(() => Effect.succeed("")),
    );
});

const readLoginShellEnvironment = (
  shell: string,
  names: ReadonlyArray<string>,
): Effect.Effect<EnvironmentPatch, never, ChildProcessSpawner.ChildProcessSpawner> =>
  names.length === 0
    ? Effect.succeed({})
    : runCommandOutput({
        command: shell,
        args: ["-ilc", capturePosixEnvironmentCommand(names)],
        timeout: LOGIN_SHELL_TIMEOUT,
      }).pipe(Effect.map((output) => extractEnvironment(output, names)));

const readLaunchctlPath: Effect.Effect<
  Option.Option<string>,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> = runCommandOutput({
  command: "/bin/launchctl",
  args: ["getenv", "PATH"],
  timeout: LAUNCHCTL_TIMEOUT,
}).pipe(Effect.map(trimNonEmpty));

const readWindowsRegistryPath = Effect.fn("desktop.shellEnvironment.readWindowsRegistryPath")(
  function* (
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<Option.Option<string>, never, ChildProcessSpawner.ChildProcessSpawner> {
    const regExe = resolveWindowsRegExecutable(env);
    const [machineOutput, userOutput] = yield* Effect.all(
      WINDOWS_REGISTRY_PATH_KEYS.map((key) =>
        runCommandOutput({
          command: regExe,
          args: ["query", key, "/v", "Path"],
          timeout: REG_QUERY_TIMEOUT,
        }),
      ),
      { concurrency: "unbounded" },
    );
    const expand = (output: string | undefined) => {
      const raw = output ? parseWindowsRegistryPathOutput(output) : undefined;
      return raw ? Option.some(expandWindowsEnvVars(raw, env)) : Option.none<string>();
    };
    return mergePaths("win32", [expand(machineOutput), expand(userOutput)]);
  },
);

const readWindowsEnvironment = Effect.fn("desktop.shellEnvironment.readWindowsEnvironment")(
  function* (
    names: ReadonlyArray<string>,
    options: WindowsProbeOptions,
    candidates: ReadonlyArray<string>,
  ): Effect.fn.Return<EnvironmentPatch, never, ChildProcessSpawner.ChildProcessSpawner> {
    if (names.length === 0) return {};

    const args = [
      "-NoLogo",
      ...(options.loadProfile ? ([] as const) : (["-NoProfile"] as const)),
      "-NonInteractive",
      "-Command",
      buildWindowsEnvironmentCaptureCommand(names),
    ];

    for (const command of candidates) {
      const output = yield* runCommandOutput({
        command,
        args,
        timeout: LOGIN_SHELL_TIMEOUT,
      });
      const environment = extractEnvironment(output, names);
      if (Object.keys(environment).length > 0) {
        return environment;
      }
    }

    return {};
  },
);

const installWindowsEnvironment = Effect.fn("desktop.shellEnvironment.installWindowsEnvironment")(
  function* (
    config: ShellEnvironmentConfig,
    commandAvailable: typeof isCommandAvailable,
  ): Effect.fn.Return<boolean, never, ChildProcessSpawner.ChildProcessSpawner> {
    // Querying Machine + User PATH directly via reg.exe takes ~25 ms instead of
    // ~600 ms+ for PowerShell. Fall back to PowerShell -NoProfile only when the
    // registry probe yields nothing.
    const registryPath = yield* readWindowsRegistryPath(config.env);
    let shellCandidates: ReadonlyArray<string> | undefined;
    const getShellCandidates = () => (shellCandidates ??= windowsShellCandidates(config.env));
    const noProfilePath = Option.isSome(registryPath)
      ? registryPath
      : trimNonEmpty(
          (yield* readWindowsEnvironment(["PATH"], { loadProfile: false }, getShellCandidates()))
            .PATH,
        );

    const knownCliPath = trimNonEmpty(resolveKnownWindowsCliDirs(config.env).join(";"));
    const baselinePath = mergePaths("win32", [
      knownCliPath,
      noProfilePath,
      readEnvPath(config.env),
    ]);
    const baselineEnv: NodeJS.ProcessEnv = Option.isSome(baselinePath)
      ? { ...config.env, PATH: baselinePath.value }
      : config.env;

    // Skip the expensive full-$PROFILE PowerShell launch whenever Node is
    // already resolvable and fnm isn't installed to manage it via profile.
    const needsProfileProbe =
      !commandAvailable("node", { platform: "win32", env: baselineEnv }) ||
      commandAvailable("fnm", { platform: "win32", env: baselineEnv });

    const profile: EnvironmentPatch = needsProfileProbe
      ? yield* readWindowsEnvironment(
          WINDOWS_PROFILE_ENV_NAMES,
          { loadProfile: true },
          getShellCandidates(),
        )
      : {};

    const mergedPath = mergePaths("win32", [
      trimNonEmpty(profile.PATH),
      knownCliPath,
      noProfilePath,
      readEnvPath(config.env),
    ]);

    if (Option.isSome(mergedPath)) {
      config.env.PATH = mergedPath.value;
    }
    if (!config.env.FNM_DIR && profile.FNM_DIR) {
      config.env.FNM_DIR = profile.FNM_DIR;
    }
    if (!config.env.FNM_MULTISHELL_PATH && profile.FNM_MULTISHELL_PATH) {
      config.env.FNM_MULTISHELL_PATH = profile.FNM_MULTISHELL_PATH;
    }
    return Option.isSome(trimNonEmpty(profile.PATH)) || Option.isSome(noProfilePath);
  },
);

const installPosixEnvironment = Effect.fn("desktop.shellEnvironment.installPosixEnvironment")(
  function* (
    config: ShellEnvironmentConfig,
  ): Effect.fn.Return<boolean, never, ChildProcessSpawner.ChildProcessSpawner> {
    const shellEnvironment: EnvironmentPatch = {};

    for (const shell of listLoginShellCandidates(config)) {
      Object.assign(
        shellEnvironment,
        yield* readLoginShellEnvironment(shell, LOGIN_SHELL_ENV_NAMES),
      );
      if (shellEnvironment.PATH) break;
    }

    const launchctlPath =
      config.platform === "darwin" && !shellEnvironment.PATH
        ? yield* readLaunchctlPath
        : Option.none<string>();
    const mergedPath = mergePaths(config.platform, [
      trimNonEmpty(shellEnvironment.PATH).pipe(Option.orElse(() => launchctlPath)),
      readEnvPath(config.env),
    ]);

    if (Option.isSome(mergedPath)) {
      config.env.PATH = mergedPath.value;
    }
    if (!config.env.SSH_AUTH_SOCK && shellEnvironment.SSH_AUTH_SOCK) {
      config.env.SSH_AUTH_SOCK = shellEnvironment.SSH_AUTH_SOCK;
    }

    for (const name of [
      "HOMEBREW_PREFIX",
      "HOMEBREW_CELLAR",
      "HOMEBREW_REPOSITORY",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
    ] as const) {
      if (!config.env[name] && shellEnvironment[name]) {
        config.env[name] = shellEnvironment[name];
      }
    }
    return Option.isSome(trimNonEmpty(shellEnvironment.PATH)) || Option.isSome(launchctlPath);
  },
);

/** Installs the shell's environment into `config.env`; true when a probe answered with PATH. */
const installShellEnvironment = (
  config: ShellEnvironmentConfig,
  commandAvailable: typeof isCommandAvailable,
): Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner> => {
  if (config.platform === "win32") {
    return installWindowsEnvironment(config, commandAvailable);
  }
  if (config.platform === "darwin" || config.platform === "linux") {
    return installPosixEnvironment(config);
  }
  return Effect.succeed(false);
};

export const makeLayer = (options?: { readonly commandAvailable?: typeof isCommandAvailable }) =>
  Layer.effect(
    DesktopShellEnvironment,
    Effect.gen(function* () {
      const environment = yield* DesktopEnvironment.DesktopEnvironment;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const preparedRef = yield* Ref.make(false);
      const commandAvailable = options?.commandAvailable ?? isCommandAvailable;
      return DesktopShellEnvironment.of({
        installIntoProcess: installShellEnvironment(
          {
            env: process.env,
            platform: environment.platform,
            // The backend skips its own probe once this one answers, so both try
            // the same shells: SHELL, then the account's login shell.
            userShell: trimNonEmpty(environment.accountLoginShell),
          },
          commandAvailable,
        ).pipe(
          Effect.flatMap((prepared) => Ref.set(preparedRef, prepared)),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.withSpan("desktop.shellEnvironment.installIntoProcess"),
        ),
        prepared: Ref.get(preparedRef),
      });
    }),
  );

export const layer = makeLayer();
