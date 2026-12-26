// @effect-diagnostics nodeBuiltinImport:off
import { recordSyncOperation } from "@threadlines/shared/syncOperationTracker";
import { readFileSync, statSync } from "node:fs";
import { win32 as WindowsPath } from "node:path";
import {
  defaultCommandFileSystem,
  makeCommandPathResolver,
  resolveCommandPath,
  resolveWindowsSystemExecutable,
  type CommandFileSystem,
} from "@threadlines/shared/shell";

/**
 * Extensions that name a Windows batch shim rather than a real executable.
 * These can only run through `cmd.exe`, so they force `shell: true`.
 */
const WINDOWS_BATCH_EXTENSIONS = new Set([".cmd", ".bat"]);

/** Extensions Windows starts without a shell. */
const WINDOWS_NATIVE_EXTENSIONS = new Set([".exe", ".com"]);

/** npm's launchers are a few hundred bytes; a bigger batch file is something else. */
const MAX_SHIM_BYTES = 4096;

export interface CliSpawnFileSystem extends CommandFileSystem {
  /** The file's text, or null when it is too big to be a launcher. Throws when unreadable. */
  readonly readSmallTextFile: (filePath: string) => string | null;
}

interface ResolveOptions {
  readonly platform?: NodeJS.Platform;
  /** Injection point for tests; defaults to the real filesystem. */
  readonly fileSystem?: CliSpawnFileSystem;
}

const defaultCliSpawnFileSystem: CliSpawnFileSystem = {
  ...defaultCommandFileSystem,
  readSmallTextFile: (filePath) => {
    const start = performance.now();
    try {
      return statSync(filePath).size <= MAX_SHIM_BYTES ? readFileSync(filePath, "utf8") : null;
    } finally {
      recordSyncOperation("fs.readShim", start);
    }
  },
};

/**
 * The launcher npm writes for a Node CLI (`%AppData%\npm\codex.cmd`, made by
 * cmd-shim 5 through 9). It runs `node.exe` from its own folder when there is
 * one, else `node` found the way cmd.exe finds it: in the working folder
 * first. Only this exact text counts, apart from the script path and plain
 * node flags, so a launcher that sets variables or does anything else runs as
 * it is.
 */
const NPM_NODE_SHIM = new RegExp(
  [
    "^@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0\\n?",
    'IF EXIST "%dp0%\\\\node\\.exe" \\(',
    '  SET "_prog=%dp0%\\\\node\\.exe"',
    "\\) ELSE \\(",
    '  SET "_prog=node"',
    "(?:  SET PATHEXT=%PATHEXT:;\\.JS;=;%\\n)?\\)\\n?",
    "endLocal & goto #_undefined_# 2>NUL \\|\\| title %COMSPEC% & " +
      '(?:set PATHEXT=%PATHEXT:;\\.JS;=;% & )?"%_prog%" (?<flags>[^"%]*?) ?"%dp0%\\\\(?<script>[^"%]+)" %\\*$',
  ].join("\\n"),
  "u",
);

/**
 * The launcher pnpm (`@pnpm/cmd-shim`) writes for a Node CLI: identical in
 * behavior to `NPM_NODE_SHIM` except `:find_dp0` is placed at the bottom
 * without `GOTO start` / `:start`.
 */
const PNPM_NODE_SHIM = new RegExp(
  [
    "^@ECHO off",
    "SETLOCAL",
    "CALL :find_dp0\\n?",
    'IF EXIST "%dp0%\\\\node\\.exe" \\(',
    '  SET "_prog=%dp0%\\\\node\\.exe"',
    "\\) ELSE \\(",
    '  SET "_prog=node"',
    "(?:  SET PATHEXT=%PATHEXT:;\\.JS;=;%\\n)?\\)\\n?",
    "endLocal & goto #_undefined_# 2>NUL \\|\\| title %COMSPEC% & " +
      '(?:set PATHEXT=%PATHEXT:;\\.JS;=;% & )?"%_prog%" (?<flags>[^"%]*?) ?"%dp0%\\\\(?<script>[^"%]+)" %\\*\\n?',
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b$",
  ].join("\\n"),
  "u",
);

/**
 * The launcher npm/pnpm writes for a native executable (`.exe` / `.com`)
 * shipped inside `node_modules`, such as `bun.cmd` or `esbuild.cmd`.
 */
const NATIVE_EXE_SHIM = new RegExp(
  [
    "^@ECHO off",
    "(?:GOTO start\\n:find_dp0\\nSET dp0=%~dp0\\nEXIT /b\\n:start\\n)?SETLOCAL",
    "CALL :find_dp0",
    '"%dp0%\\\\(?<exe>[^"%]+\\.(?:exe|com))" +%\\*(?:\\n:find_dp0\\nSET dp0=%~dp0\\nEXIT /b)?$',
  ].join("\\n"),
  "iu",
);

/** Node flags that npm copies from a script's `#!` line, such as `--no-warnings`. */
const PLAIN_NODE_FLAG = /^-[A-Za-z0-9_\-=.,:]+$/u;

interface DirectShimLaunch {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly scriptPath: string | null;
}

/**
 * What an npm/pnpm launcher would run, so the server can start it directly: the
 * launcher's own `node` lookup would otherwise search the project folder, and
 * spawning `cmd.exe` adds 50-300 ms plus quoting/length limits. Null for
 * anything that isn't an exact pure launcher of an existing target.
 */
function readDirectShimLaunch(
  shimPath: string,
  resolveCommand: (command: string) => string | null,
  fileSystem: CliSpawnFileSystem,
): DirectShimLaunch | null {
  let text: string | null;
  try {
    text = fileSystem.readSmallTextFile(shimPath);
  } catch {
    return null;
  }
  const normalized = text?.replace(/\r\n/gu, "\n").replace(/\n$/u, "");
  if (!normalized) return null;

  const shimDir = WindowsPath.dirname(shimPath);

  const nativeMatch = normalized.match(NATIVE_EXE_SHIM);
  const nativeExeRel = nativeMatch?.groups?.exe;
  if (nativeExeRel) {
    const exePath = WindowsPath.join(shimDir, nativeExeRel);
    if (!isFile(fileSystem, exePath)) return null;
    return { executable: exePath, args: [], scriptPath: null };
  }

  const match = normalized.match(NPM_NODE_SHIM) ?? normalized.match(PNPM_NODE_SHIM);
  const script = match?.groups?.script;
  if (!match || !script) return null;
  const flags = (match.groups?.flags ?? "").split(" ").filter((flag) => flag.length > 0);
  if (!flags.every((flag) => PLAIN_NODE_FLAG.test(flag))) return null;

  const scriptPath = WindowsPath.join(shimDir, script);
  const besideShim = WindowsPath.join(shimDir, "node.exe");
  const node = isFile(fileSystem, besideShim) ? besideShim : resolveCommand("node");
  if (!isFile(fileSystem, scriptPath) || node === null) return null;
  // A `node.cmd` from a version manager needs cmd.exe again; leave those to the launcher.
  if (!WINDOWS_NATIVE_EXTENSIONS.has(WindowsPath.extname(node).toLowerCase())) return null;
  return { executable: node, args: [...flags, scriptPath], scriptPath };
}

function isFile(fileSystem: CommandFileSystem, filePath: string): boolean {
  try {
    return fileSystem.isFile(filePath);
  } catch {
    return false;
  }
}

/**
 * Arguments that need no quoting. `,` and `=` do: cmd.exe ends a command's name at either,
 * and splits a batch file's `%1` there.
 */
const WINDOWS_SHELL_SAFE_ARG = /^[A-Za-z0-9_\-+.:\\/@]+$/;

/**
 * Quotes one argument for a cmd.exe command line, so the program that a batch file starts
 * with `%*` gets it as given and cmd.exe runs and fills in none of it. These are the rules
 * Rust's standard library uses for batch files:
 * - A quote is doubled. cmd.exe doesn't know `\"`: it ends the quoted part there, and a
 *   `&` after it starts a command of its own.
 * - Each `%` becomes `%%cd:~,%`, which cmd.exe reads as a plain `%` and then an empty piece
 *   of `%cd%`. A bare `%NAME%` would turn into that variable's value, even inside quotes.
 * - Backslashes are doubled before a quote, the closing one included.
 *
 * cmd.exe stops reading at a line break, which would drop every argument after it, so a
 * line break becomes a space. Text that needs its lines must go in through a file or stdin.
 *
 * A `!` stays as it is: see {@link keepExclamationMarks}. One limit: Go programs read `""`
 * their own way, which matters only for one behind a batch file that {@link planCliSpawn}
 * can't look through.
 */
export function quoteForCmd(arg: string): string {
  let result = '"';
  let backslashes = 0;
  for (const ch of arg.replace(/\r\n|\r|\n/gu, " ")) {
    if (ch === "\\") {
      backslashes += 1;
      result += ch;
      continue;
    }
    if (ch === '"') {
      result += `${"\\".repeat(backslashes)}""`;
    } else {
      result += ch === "%" ? "%%cd:~,%" : ch;
    }
    backslashes = 0;
  }
  return `${result}${"\\".repeat(backslashes)}"`;
}

function quoteWindowsShellArg(arg: string): string {
  return WINDOWS_SHELL_SAFE_ARG.test(arg) ? arg : quoteForCmd(arg);
}

/**
 * Makes a line of {@link quoteForCmd} words safe for a computer where someone turned on
 * cmd.exe's delayed expansion. There, cmd.exe replaces `!NAME!` with that variable's value
 * and drops a lone `!`, first in this line and again in the batch file it starts. Only
 * `/v:off` stops that, and Node's `shell` option can't pass it, so a line with a `!` runs in a
 * second cmd.exe that gets the flag.
 *
 * The first cmd.exe must do the same thing whether the setting is on or off, so it never
 * sees a `!` in the line. It stores `^!` in a variable, which comes out as `!` or `^!`, and
 * the second one fills in the last character of that. Each `%` is hidden from the first
 * cmd.exe as in {@link quoteForCmd}. The quotes around the line are escaped, so both read
 * the quotes inside it alike.
 */
function keepExclamationMarks(commandLine: string): string {
  if (!commandLine.includes("!")) return commandLine;
  const line = commandLine.replace(/[!%]/gu, (ch) =>
    ch === "!" ? "%%cd:~,%TL_BANG:~-1%%cd:~,%" : "%%cd:~,%",
  );
  const cmd = resolveWindowsSystemExecutable("cmd.exe");
  return `set "TL_BANG=^!"&"${cmd}" /d /v:off /s /c ^"${line}^"`;
}

export interface CliSpawnPlan {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: { readonly shell?: true };
}

/**
 * Plan how to spawn a CLI so argv arrives intact on every platform, and so
 * Windows starts the program found on PATH rather than one in the working
 * folder (often a project) with the same name.
 *
 * Off Windows the command and argv pass through unchanged. On Windows the
 * command is resolved on PATH × PATHEXT and started by its full path:
 * - native executables spawn shell-less with argv passed verbatim;
 * - npm's launcher of a Node CLI starts node and the script directly, since
 *   the launcher would look `node` up in the working folder first;
 * - other batch shims (`.cmd`/`.bat`) can only run through cmd.exe, so the
 *   command line is composed here with explicit quoting and handed over as a
 *   single string, because Node's own `shell: true` argv handling
 *   concatenates arguments unescaped (deprecated as DEP0190).
 * A command that resolves to nothing is spawned as given: through cmd.exe when
 * it names a batch file, else without a shell.
 */
interface CachedCliTarget {
  readonly resolved: string | null;
  readonly resolvedStatKey: string | null;
  readonly directShim: DirectShimLaunch | null;
  readonly executableStatKey: string | null;
  readonly scriptStatKey: string | null;
  readonly cachedAtMs: number;
  validatedAtMs: number;
}

const CLI_SPAWN_CACHE_MAX_ENTRIES = 128;
const CLI_SPAWN_NEGATIVE_CACHE_TTL_MS = 3_000;
const CLI_SPAWN_STAT_REVALIDATE_INTERVAL_MS = 1_500;
const cliSpawnCache = new Map<string, CachedCliTarget>();

export function clearCliSpawnCache(): void {
  cliSpawnCache.clear();
}

function readFileStatKey(filePath: string): string | null {
  const start = performance.now();
  try {
    const stat = statSync(filePath);
    return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : null;
  } catch {
    return null;
  } finally {
    recordSyncOperation("fs.stat", start);
  }
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined) return value;
  }
  return "";
}

function isKnownWindowsExecutableExtension(extension: string, env: NodeJS.ProcessEnv): boolean {
  if (extension.length === 0) return false;
  const lower = extension.toLowerCase();
  if (WINDOWS_NATIVE_EXTENSIONS.has(lower) || WINDOWS_BATCH_EXTENSIONS.has(lower)) {
    return true;
  }
  const pathExt = readEnvCaseInsensitive(env, "PATHEXT");
  if (pathExt.length === 0) return false;
  const upper = extension.toUpperCase();
  return pathExt.split(";").some((entry) => entry.trim().toUpperCase() === upper);
}

function planFromResolvedTarget(
  target: string,
  directShim: DirectShimLaunch | null,
  args: ReadonlyArray<string>,
): CliSpawnPlan {
  if (!WINDOWS_BATCH_EXTENSIONS.has(WindowsPath.extname(target).toLowerCase())) {
    return { command: target, args, options: {} };
  }
  if (directShim !== null) {
    return { command: directShim.executable, args: [...directShim.args, ...args], options: {} };
  }
  const commandLine = [target, ...args].map(quoteWindowsShellArg).join(" ");
  return { command: keepExclamationMarks(commandLine), args: [], options: { shell: true } };
}

export function planCliSpawn(
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveOptions = {},
): CliSpawnPlan {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { command, args, options: {} };

  const useHostCache = options.fileSystem === undefined && process.platform === "win32";
  const cacheKey = useHostCache
    ? `${command.toLowerCase()}\0${readEnvCaseInsensitive(env, "PATH")}\0${readEnvCaseInsensitive(env, "PATHEXT")}`
    : null;
  const nowMs = useHostCache ? Date.now() : 0;
  if (cacheKey !== null) {
    const cached = cliSpawnCache.get(cacheKey);
    if (cached !== undefined) {
      if (cached.resolved === null) {
        if (nowMs - cached.cachedAtMs < CLI_SPAWN_NEGATIVE_CACHE_TTL_MS) {
          return planFromResolvedTarget(command, null, args);
        }
        cliSpawnCache.delete(cacheKey);
      } else if (nowMs - cached.validatedAtMs < CLI_SPAWN_STAT_REVALIDATE_INTERVAL_MS) {
        return planFromResolvedTarget(cached.resolved, cached.directShim, args);
      } else {
        const currentTargetKey = readFileStatKey(cached.resolved);
        const directOk =
          cached.directShim === null ||
          (cached.executableStatKey !== null &&
            readFileStatKey(cached.directShim.executable) === cached.executableStatKey &&
            (cached.directShim.scriptPath === null ||
              (cached.scriptStatKey !== null &&
                readFileStatKey(cached.directShim.scriptPath) === cached.scriptStatKey)));
        if (currentTargetKey !== null && currentTargetKey === cached.resolvedStatKey && directOk) {
          cached.validatedAtMs = nowMs;
          return planFromResolvedTarget(cached.resolved, cached.directShim, args);
        }
        cliSpawnCache.delete(cacheKey);
      }
    }
  }

  const fileSystem = options.fileSystem ?? defaultCliSpawnFileSystem;
  const resolveSingle = (targetCommand: string, pathEnv: NodeJS.ProcessEnv) =>
    options.fileSystem
      ? makeCommandPathResolver({ platform, env: pathEnv, fileSystem: options.fileSystem })(
          targetCommand,
        )
      : resolveCommandPath(targetCommand, { platform, env: pathEnv });
  // A command named with an executable extension means exactly that file,
  // whatever PATHEXT lists; leave dots in extensionless binary names (e.g.
  // `claude-2.1`) alone so PATHEXT probing still applies.
  const extension = WindowsPath.extname(command);
  const resolved = isKnownWindowsExecutableExtension(extension, env)
    ? resolveSingle(command, { ...env, PATHEXT: extension })
    : resolveSingle(command, env);
  const target = resolved ?? command;
  if (resolved === null) {
    if (cacheKey !== null) {
      if (cliSpawnCache.size >= CLI_SPAWN_CACHE_MAX_ENTRIES) cliSpawnCache.clear();
      cliSpawnCache.set(cacheKey, {
        resolved: null,
        resolvedStatKey: null,
        directShim: null,
        executableStatKey: null,
        scriptStatKey: null,
        cachedAtMs: nowMs,
        validatedAtMs: nowMs,
      });
    }
    return planFromResolvedTarget(target, null, args);
  }
  if (!WINDOWS_BATCH_EXTENSIONS.has(WindowsPath.extname(target).toLowerCase())) {
    if (cacheKey !== null) {
      const resolvedStatKey = readFileStatKey(resolved);
      if (resolvedStatKey !== null) {
        if (cliSpawnCache.size >= CLI_SPAWN_CACHE_MAX_ENTRIES) cliSpawnCache.clear();
        cliSpawnCache.set(cacheKey, {
          resolved,
          resolvedStatKey,
          directShim: null,
          executableStatKey: null,
          scriptStatKey: null,
          cachedAtMs: nowMs,
          validatedAtMs: nowMs,
        });
      }
    }
    return { command: target, args, options: {} };
  }
  const directShim = readDirectShimLaunch(resolved, (cmd) => resolveSingle(cmd, env), fileSystem);
  if (cacheKey !== null) {
    const resolvedStatKey = readFileStatKey(resolved);
    if (resolvedStatKey !== null) {
      if (cliSpawnCache.size >= CLI_SPAWN_CACHE_MAX_ENTRIES) cliSpawnCache.clear();
      cliSpawnCache.set(cacheKey, {
        resolved,
        resolvedStatKey,
        directShim,
        executableStatKey: directShim ? readFileStatKey(directShim.executable) : null,
        scriptStatKey: directShim?.scriptPath ? readFileStatKey(directShim.scriptPath) : null,
        cachedAtMs: nowMs,
        validatedAtMs: nowMs,
      });
    }
  }
  return planFromResolvedTarget(target, directShim, args);
}
