import * as NodeOS from "node:os";

import type { ClaudeSettings } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { resolveCommandOutsideWorkingFolder, resolveCommandPath } from "@threadlines/shared/shell";

import { expandHomePath } from "../../pathExpansion.ts";
import { resolveLinkedWorktreeMainCheckout } from "../../vcs/CheckoutPresence.ts";
import { normalizeOverlayPath } from "../accountOverlay.ts";
import { deleteEnvVars, readEnvVar, setEnvVar } from "../ProviderInstanceEnvironment.ts";

/**
 * The Claude binary to hand the SDK. The SDK starts it outside the server's
 * spawner, so it is taken from PATH the way the spawner would: never from a
 * relative entry such as `.`, which would mean the project folder. Throws
 * when only such an entry could hold it.
 */
export function claudeSdkExecutable(binaryPath: string, environment: NodeJS.ProcessEnv): string {
  const executable =
    resolveCommandOutsideWorkingFolder(binaryPath, environment) ??
    (process.platform === "win32"
      ? resolveCommandPath(binaryPath, { platform: "win32", env: environment })
      : null);
  if (executable === null) {
    throw new Error(
      `${binaryPath} was found only through a relative PATH entry, which means the project folder.`,
    );
  }
  return executable;
}

/** The `HOME` Claude runs with: the instance's `homePath`, else the server's. */
export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const homePath = config.homePath.trim();
  return path.resolve(homePath.length > 0 ? expandHomePath(homePath) : NodeOS.homedir());
});

export type ClaudeFolderConfig = Pick<ClaudeSettings, "homePath" | "accountFolder">;

/**
 * The folder Claude would use without an account folder: `CLAUDE_CONFIG_DIR`
 * from the instance's environment (or the server's), else `<HOME>/.claude`.
 * An account folder shares its config and history with this one.
 */
export const resolveClaudeMainConfigDir = Effect.fn("resolveClaudeMainConfigDir")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  // Environment values are not shell-expanded, so a literal `~` stays literal.
  const configured = readEnvVar(environment, "CLAUDE_CONFIG_DIR")?.trim() ?? "";
  if (configured.length > 0) return path.resolve(configured);
  return path.join(yield* resolveClaudeHomePath(config), ".claude");
});

/** The folder this instance's Claude reads and writes: its account folder, else the main one. */
export const resolveClaudeConfigDir = Effect.fn("resolveClaudeConfigDir")(function* (
  config: ClaudeFolderConfig,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const accountFolder = config.accountFolder.trim();
  if (accountFolder.length > 0) return path.resolve(expandHomePath(accountFolder));
  return yield* resolveClaudeMainConfigDir(config, environment);
});

/**
 * The `settings.local.json` files Claude reads for a session in `cwd`, the
 * shared one first. Claude Code keeps a repository's local settings (where a
 * chat's "always allow" choices are saved) in the top folder of its main
 * checkout, so every worktree and subfolder shares one file, and still reads
 * a file in `cwd` itself on top of it. It shares only on systems with user
 * ids, when the user owns that folder, its `.git` and its `.claude`, and not
 * when the top folder is the home folder; otherwise only `cwd`'s file counts.
 */
export const claudeLocalSettingsFiles = Effect.fn("claudeLocalSettingsFiles")(function* (input: {
  readonly cwd: string;
  /** The `HOME` Claude runs with. */
  readonly home: string;
}): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = path.resolve(input.cwd);
  const own = path.join(cwd, ".claude", "settings.local.json");
  const userId = process.geteuid?.() ?? process.getuid?.();
  if (userId === undefined) return [own];
  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  let top: string | undefined = cwd;
  while (top !== undefined && !(yield* exists(path.join(top, ".git")))) {
    const parent = path.dirname(top);
    top = parent === top ? undefined : parent;
  }
  if (top === undefined) return [own];
  const shared = (yield* resolveLinkedWorktreeMainCheckout(top)) ?? top;
  if (shared === cwd || shared === path.resolve(input.home)) return [own];
  const ownerOf = (target: string) =>
    fileSystem.stat(target).pipe(
      Effect.map((info) => Option.getOrUndefined(info.uid)),
      Effect.orElseSucceed(() => undefined),
    );
  const sharedClaudeFolder = path.join(shared, ".claude");
  const owned =
    (yield* ownerOf(shared)) === userId &&
    (yield* ownerOf(path.join(shared, ".git"))) === userId &&
    (!(yield* exists(sharedClaudeFolder)) || (yield* ownerOf(sharedClaudeFolder)) === userId);
  return owned ? [path.join(sharedClaudeFolder, "settings.local.json"), own] : [own];
});

/**
 * Credentials Claude reads before its own sign-in. An account's sign-in must
 * be the one it uses, so account instances never inherit these from the
 * server; set on the instance itself they still apply.
 */
export const CLAUDE_AMBIENT_CREDENTIAL_ENV_NAMES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

/**
 * Overrides where Claude keeps its login, independent of `CLAUDE_CONFIG_DIR`;
 * an inherited empty value would point every account at the terminal's
 * keychain item.
 */
const CLAUDE_SECURE_STORAGE_ENV = "CLAUDE_SECURESTORAGE_CONFIG_DIR";

/**
 * The server environment an instance starts from, before its own variables
 * are layered on. Account instances drop inherited credentials and the
 * secure-storage override; other instances inherit everything, as before.
 */
export function claudeInstanceBaseEnvironment(
  config: Pick<ClaudeSettings, "accountFolder">,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (config.accountFolder.trim().length === 0) return baseEnv;
  const environment: NodeJS.ProcessEnv = { ...baseEnv };
  deleteEnvVars(
    environment,
    [...CLAUDE_AMBIENT_CREDENTIAL_ENV_NAMES, CLAUDE_SECURE_STORAGE_ENV],
    platform,
  );
  return environment;
}

/** Subagent limits configured in provider settings, forwarded to the Claude
 *  CLI as environment variables. Blank settings leave the CLI defaults. */
const CLAUDE_SUBAGENT_LIMIT_ENVS = [
  ["maxConcurrentSubagents", "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS"],
  ["maxSubagentsPerSession", "CLAUDE_CODE_MAX_SUBAGENTS_PER_SESSION"],
  ["maxSubagentSpawnDepth", "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH"],
] as const;

const CLAUDE_RESUME_INTERRUPTED_TURN_ENV = "CLAUDE_CODE_RESUME_INTERRUPTED_TURN";

/**
 * Claude Code fires an extra background model call on the session's active
 * model (and on throwaway `-p` text-generation runs) to name the terminal
 * window title. Threadlines runs Claude headlessly and names threads itself,
 * so this turns off the terminal-title call unless the user sets it.
 */
const CLAUDE_DISABLE_TERMINAL_TITLE_ENV = "CLAUDE_CODE_DISABLE_TERMINAL_TITLE";

/**
 * Claude stops a background command at its `timeout` in sessions it counts as
 * unattended, and every Agent SDK session counts (the terminal, its desktop
 * app and VS Code are exempt). The default stays at 30 minutes; this raises
 * only the ceiling, to the largest timer Node allows (about 24 days), so a dev
 * server Claude starts can ask to outlive it. Foreground commands are bounded
 * separately in `ClaudeAdapter` (`CLAUDE_FOREGROUND_BASH_MAX_TIMEOUT_MS`).
 */
const CLAUDE_BASH_MAX_TIMEOUT_ENV = "BASH_MAX_TIMEOUT_MS";
const CLAUDE_BASH_MAX_TIMEOUT_MS = String(2 ** 31 - 1);

/**
 * Claude Code's native foreground Bash timeout ceiling (10 minutes). Because
 * `makeClaudeEnvironment` raises `BASH_MAX_TIMEOUT_MS` to 24 days so
 * background dev servers stay alive, `ClaudeAdapter` shortens a longer
 * foreground wait to this, after which the command goes on in the background,
 * unless the user explicitly configured `BASH_MAX_TIMEOUT_MS`.
 */
export const CLAUDE_FOREGROUND_BASH_MAX_TIMEOUT_MS = 10 * 60 * 1_000;

/**
 * How long a foreground command may keep running once it moved to the
 * background. Claude Code moves one there when its timeout runs out, and "steer
 * now" does it early; either way the agent is told the command still runs. Long
 * enough for a slow test run or a CI wait, and still an end for a hung command,
 * which would otherwise get the 24-day ceiling.
 */
export const CLAUDE_MOVED_BASH_MAX_RUNTIME_MS = 60 * 60 * 1_000;

/**
 * Resolves the effective foreground Bash timeout cap in milliseconds from the
 * environment *before* `makeClaudeEnvironment` injects the 24-day ceiling.
 * Respects a user-configured positive integer `BASH_MAX_TIMEOUT_MS`; otherwise
 * returns `CLAUDE_FOREGROUND_BASH_MAX_TIMEOUT_MS` (10 minutes).
 */
export function resolveClaudeForegroundBashMaxTimeoutMs(
  baseEnv: NodeJS.ProcessEnv = process.env,
): number {
  const raw = readEnvVar(baseEnv, CLAUDE_BASH_MAX_TIMEOUT_ENV)?.trim() ?? "";
  if (/^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return CLAUDE_FOREGROUND_BASH_MAX_TIMEOUT_MS;
}

/**
 * The default for a background command that names no timeout (Claude Code
 * 2.1.336 and later; older versions ignore it). Set to the ceiling, so a dev
 * server or watcher Claude starts in the background runs until it stops or
 * the session ends, instead of being cut off at 30 minutes. Foreground
 * commands keep Claude's own default.
 */
const CLAUDE_BASH_DEFAULT_BACKGROUND_TIMEOUT_ENV = "BASH_DEFAULT_BACKGROUND_TIMEOUT_MS";

export type ClaudeEnvironmentConfig = ClaudeFolderConfig &
  Partial<Pick<ClaudeSettings, (typeof CLAUDE_SUBAGENT_LIMIT_ENVS)[number][0]>>;

/** Settings hold limits as free-form text; only a positive integer becomes
 *  an environment variable, anything else falls back to the CLI default. */
function normalizeClaudeSubagentLimit(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : undefined;
}

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: ClaudeEnvironmentConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const environment: NodeJS.ProcessEnv = { ...baseEnv };
  // Adapters retain this environment across turns. Read the driver's refreshed
  // PATH at spawn time so a newly installed CLI works without rebuilding it.
  if (process.platform === "win32") {
    for (const key of Object.keys(environment)) {
      if (key.toUpperCase() === "PATH") delete environment[key];
    }
  }
  Object.defineProperty(environment, "PATH", {
    enumerable: true,
    configurable: true,
    get: () =>
      process.platform === "win32" ? (baseEnv.PATH ?? baseEnv.Path ?? baseEnv.path) : baseEnv.PATH,
  });
  // The CLI re-runs a turn it considers interrupted when the session is
  // resumed. The orchestration core already records that turn as
  // interrupted, and a silent re-run would land its output (and repeat its
  // tool calls) under the next turn, so resumes must never start a turn on
  // their own. An explicit value in the base environment wins.
  if (environment[CLAUDE_RESUME_INTERRUPTED_TURN_ENV] === undefined) {
    environment[CLAUDE_RESUME_INTERRUPTED_TURN_ENV] = "0";
  }
  if (readEnvVar(environment, CLAUDE_DISABLE_TERMINAL_TITLE_ENV) === undefined) {
    environment[CLAUDE_DISABLE_TERMINAL_TITLE_ENV] = "1";
  }
  if (environment[CLAUDE_BASH_MAX_TIMEOUT_ENV] === undefined) {
    environment[CLAUDE_BASH_MAX_TIMEOUT_ENV] = CLAUDE_BASH_MAX_TIMEOUT_MS;
  }
  // Never past the ceiling: a ceiling the user set lower holds the default too.
  if (environment[CLAUDE_BASH_DEFAULT_BACKGROUND_TIMEOUT_ENV] === undefined) {
    environment[CLAUDE_BASH_DEFAULT_BACKGROUND_TIMEOUT_ENV] =
      environment[CLAUDE_BASH_MAX_TIMEOUT_ENV];
  }
  for (const [settingKey, envName] of CLAUDE_SUBAGENT_LIMIT_ENVS) {
    const limit = normalizeClaudeSubagentLimit(config[settingKey]);
    if (limit !== undefined) {
      environment[envName] = limit;
    }
  }
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    environment.HOME = yield* resolveClaudeHomePath(config);
  }
  if (config.accountFolder.trim().length > 0) {
    // `HOME` stays the user's: the agent's own commands keep their git, SSH
    // and GitHub settings, and only Claude's folder (and login) moves.
    setEnvVar(environment, "CLAUDE_CONFIG_DIR", yield* resolveClaudeConfigDir(config, environment));
    deleteEnvVars(environment, [CLAUDE_SECURE_STORAGE_ENV]);
  }
  return environment;
});

/**
 * Instances with the same key read the same conversation history, so a thread
 * can move between them with native resume. An account folder whose
 * `projects` links to the main folder shares the main folder's key. The
 * default `<HOME>/.claude` keeps its historical `claude:home:` form so
 * existing threads stay switchable.
 */
export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: ClaudeFolderConfig,
    environment: NodeJS.ProcessEnv = process.env,
    options: { readonly sharesMainHistory: boolean } = { sharesMainHistory: true },
  ): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    const resolvedHomePath = yield* resolveClaudeHomePath(config);
    const historyDir = options.sharesMainHistory
      ? yield* resolveClaudeMainConfigDir(config, environment)
      : yield* resolveClaudeConfigDir(config, environment);
    return normalizeOverlayPath(historyDir, process.platform) ===
      normalizeOverlayPath(path.join(resolvedHomePath, ".claude"), process.platform)
      ? `claude:home:${resolvedHomePath}`
      : `claude:config:${historyDir}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath"> & ClaudeFolderConfig,
    environment: NodeJS.ProcessEnv = process.env,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config);
    const configDir = yield* resolveClaudeConfigDir(config, environment);
    return `${config.binaryPath}\0${resolvedHomePath}\0${configDir}`;
  },
);
