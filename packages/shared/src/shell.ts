// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import { execFile as execFileAsync, execFileSync } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { join as joinHostPath, posix as PosixPath, win32 as WindowsPath } from "node:path";

import { appleDeveloperToolsInstalled, isAppleStandIn } from "./appleDeveloperTools.ts";
import { recordSyncOperation } from "./syncOperationTracker.ts";

const PATH_CAPTURE_START = "__THREADLINES_PATH_START__";
const PATH_CAPTURE_END = "__THREADLINES_PATH_END__";
const SHELL_ENV_NAME_PATTERN = /^[A-Z0-9_]+$/;
const WINDOWS_PATH_DELIMITER = ";";
const POSIX_PATH_DELIMITER = ":";
const WINDOWS_SHELL_CANDIDATES = ["pwsh.exe", "powershell.exe"] as const;
const WINDOWS_REG_QUERY_TIMEOUT_MS = 2_000;

export const WINDOWS_REGISTRY_PATH_KEYS = [
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  "HKCU\\Environment",
] as const;

export function resolveWindowsSystemExecutable(
  relativePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "C:\\Windows";
  return `${systemRoot}\\System32\\${relativePath}`;
}

export function resolveWindowsRegExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return resolveWindowsSystemExecutable("reg.exe", env);
}

/** Extracts the `Path` registry value from `reg.exe query <key> /v Path` output. */
export function parseWindowsRegistryPathOutput(output: string): string | undefined {
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const prefix = /^Path[ \t]+REG_(?:EXPAND_)?SZ[ \t]+/i.exec(trimmed);
    if (!prefix) continue;
    const value = trimmed.slice(prefix[0].length).trim();
    if (value.length > 0) return value;
  }
  return undefined;
}

/** Expands `%VAR%` references against `env` (case-insensitive), matching Windows environment expansion. */
export function expandWindowsEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  if (!value.includes("%")) return value;
  const lookup = new Map<string, string>();
  for (const [key, entry] of Object.entries(env)) {
    if (entry !== undefined) {
      lookup.set(key.toUpperCase(), entry);
    }
  }
  return value.replace(
    /%([^%]+)%/g,
    (match, name: string) => lookup.get(name.toUpperCase()) ?? match,
  );
}

/**
 * Reads the persisted Machine and User `Path` values directly via `reg.exe`
 * (~25 ms) instead of spawning PowerShell (~600 ms+).
 */
export async function readWindowsRegistryPathAsync(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const regExe = resolveWindowsRegExecutable(env);
  const readKey = (key: string) =>
    new Promise<string | undefined>((resolve) => {
      execFileAsync(
        regExe,
        ["query", key, "/v", "Path"],
        { encoding: "utf8", timeout: WINDOWS_REG_QUERY_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => {
          if (error) {
            resolve(undefined);
            return;
          }
          const raw = parseWindowsRegistryPathOutput(stdout);
          resolve(raw ? expandWindowsEnvVars(raw, env) : undefined);
        },
      );
    });

  const [machinePath, userPath] = await Promise.all(WINDOWS_REGISTRY_PATH_KEYS.map(readKey));
  return mergePathValues(machinePath, userPath, "win32");
}

/**
 * Synchronous counterpart of {@link readWindowsRegistryPathAsync}: queries
 * Machine and User `Path` directly via `reg.exe` (~25-40 ms) instead of
 * spawning PowerShell (~250-1500 ms).
 */
export function readWindowsRegistryPathSync(
  env: NodeJS.ProcessEnv = process.env,
  execFile: ExecFileSyncLike = execFileSync as ExecFileSyncLike,
): string | undefined {
  const regExe = resolveWindowsRegExecutable(env);
  const values: Array<string | undefined> = [];
  for (const key of WINDOWS_REGISTRY_PATH_KEYS) {
    try {
      const stdout = probeEnvironment(
        "process.registry",
        execFile,
        regExe,
        ["query", key, "/v", "Path"],
        {
          encoding: "utf8",
          timeout: WINDOWS_REG_QUERY_TIMEOUT_MS,
          windowsHide: true,
        },
      );
      const raw = parseWindowsRegistryPathOutput(stdout);
      values.push(raw ? expandWindowsEnvVars(raw, env) : undefined);
    } catch {
      values.push(undefined);
    }
  }
  return mergePathValues(values[0], values[1], "win32");
}

type ExecFileSyncLike = (
  file: string,
  args: ReadonlyArray<string>,
  options: { encoding: "utf8"; timeout: number; windowsHide?: boolean | undefined },
) => string;

function probeEnvironment(
  op: "process.registry" | "process.environment",
  execFile: ExecFileSyncLike,
  file: string,
  args: readonly string[],
  options: Parameters<ExecFileSyncLike>[2],
) {
  const start = performance.now();
  try {
    return execFile(file, args, options);
  } finally {
    recordSyncOperation(op, start);
  }
}

export interface CommandAvailabilityOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileSystem?: CommandFileSystem;
  /** Skip the in-memory PATH lookup cache (including the 3s negative cache). */
  readonly bypassCache?: boolean;
  /** Whether a Mac has Apple's developer tools; asked of the real Mac by default. */
  readonly appleDeveloperToolsInstalled?: () => boolean;
}

export interface CommandFileSystem {
  readonly isFile: (filePath: string) => boolean;
  readonly canAccess: (filePath: string, mode: number) => boolean;
  /**
   * Entry names in a directory; throws when it cannot be read. Lets Windows
   * lookups skip PATHEXT candidates a directory does not hold. Without it,
   * every candidate is probed.
   */
  readonly listDirectory?: (directoryPath: string) => ReadonlyArray<string>;
}

function statCommandPath(path: string) {
  const start = performance.now();
  try {
    return statSync(path);
  } finally {
    recordSyncOperation("fs.stat", start);
  }
}

/** The real filesystem, for callers that look up commands the same way. */
export const defaultCommandFileSystem: CommandFileSystem = {
  isFile: (filePath) => statCommandPath(filePath).isFile(),
  canAccess: (filePath, mode) => {
    const start = performance.now();
    try {
      accessSync(filePath, mode);
      return true;
    } finally {
      recordSyncOperation("fs.access", start);
    }
  },
  listDirectory: (directoryPath) => {
    const start = performance.now();
    try {
      return readdirSync(directoryPath);
    } finally {
      recordSyncOperation("fs.readdir", start);
    }
  },
};

export interface WindowsEnvironmentProbeOptions {
  readonly loadProfile?: boolean;
}

function trimNonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function readUserLoginShell(): string | undefined {
  try {
    return trimNonEmpty(NodeOS.userInfo().shell);
  } catch {
    return undefined;
  }
}

export function listLoginShellCandidates(
  platform: NodeJS.Platform,
  shell: string | undefined,
  userShell = readUserLoginShell(),
): ReadonlyArray<string> {
  const fallbackShell =
    platform === "darwin" ? "/bin/zsh" : platform === "linux" ? "/bin/bash" : undefined;
  const seen = new Set<string>();
  const candidates: string[] = [];

  for (const candidate of [trimNonEmpty(shell), trimNonEmpty(userShell), fallbackShell]) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    candidates.push(candidate);
  }

  return candidates;
}

export function extractPathFromShellOutput(output: string): string | null {
  const startIndex = output.indexOf(PATH_CAPTURE_START);
  if (startIndex === -1) return null;

  const valueStartIndex = startIndex + PATH_CAPTURE_START.length;
  const endIndex = output.indexOf(PATH_CAPTURE_END, valueStartIndex);
  if (endIndex === -1) return null;

  const pathValue = output.slice(valueStartIndex, endIndex).trim();
  return pathValue.length > 0 ? pathValue : null;
}

export function readPathFromLoginShell(
  shell: string,
  execFile: ExecFileSyncLike = execFileSync,
): string | undefined {
  return readEnvironmentFromLoginShell(shell, ["PATH"], execFile).PATH;
}

export function readPathFromLaunchctl(
  execFile: ExecFileSyncLike = execFileSync,
): string | undefined {
  try {
    return trimNonEmpty(
      probeEnvironment("process.environment", execFile, "/bin/launchctl", ["getenv", "PATH"], {
        encoding: "utf8",
        timeout: 2000,
      }),
    );
  } catch {
    return undefined;
  }
}

export function mergePathEntries(
  preferredPath: string | undefined,
  inheritedPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const delimiter = platform === "win32" ? ";" : ":";
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const pathValue of [preferredPath, inheritedPath]) {
    if (!pathValue) continue;
    for (const entry of pathValue.split(delimiter)) {
      const trimmedEntry = entry.trim();
      if (!trimmedEntry) {
        continue;
      }
      const dedupeKey = platform === "win32" ? trimmedEntry.toLowerCase() : trimmedEntry;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      merged.push(trimmedEntry);
    }
  }

  return merged.length > 0 ? merged.join(delimiter) : undefined;
}

function envCaptureStart(name: string): string {
  return `__THREADLINES_ENV_${name}_START__`;
}

function envCaptureEnd(name: string): string {
  return `__THREADLINES_ENV_${name}_END__`;
}

function buildEnvironmentCaptureCommand(names: ReadonlyArray<string>): string {
  return names
    .map((name) => {
      if (!SHELL_ENV_NAME_PATTERN.test(name)) {
        throw new Error(`Unsupported environment variable name: ${name}`);
      }

      return [
        `printf '%s\\n' '${envCaptureStart(name)}'`,
        `printenv ${name} || true`,
        `printf '%s\\n' '${envCaptureEnd(name)}'`,
      ].join("; ");
    })
    .join("; ");
}

export function buildWindowsEnvironmentCaptureCommand(names: ReadonlyArray<string>): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    ...names.flatMap((name) => {
      if (!SHELL_ENV_NAME_PATTERN.test(name)) {
        throw new Error(`Unsupported environment variable name: ${name}`);
      }

      return [
        `Write-Output '${envCaptureStart(name)}'`,
        name === "PATH"
          ? "$value = @([Environment]::GetEnvironmentVariable('PATH'), [Environment]::GetEnvironmentVariable('PATH', 'Machine'), [Environment]::GetEnvironmentVariable('PATH', 'User')) -join ';'; $value = [Environment]::ExpandEnvironmentVariables($value)"
          : `$value = [Environment]::GetEnvironmentVariable('${name}')`,
        "if ($null -ne $value -and $value.Length -gt 0) { Write-Output $value }",
        `Write-Output '${envCaptureEnd(name)}'`,
      ];
    }),
  ].join("; ");
}

function extractEnvironmentValue(output: string, name: string): string | undefined {
  const startMarker = envCaptureStart(name);
  const endMarker = envCaptureEnd(name);
  const startIndex = output.indexOf(startMarker);
  if (startIndex === -1) return undefined;

  const valueStartIndex = startIndex + startMarker.length;
  const endIndex = output.indexOf(endMarker, valueStartIndex);
  if (endIndex === -1) return undefined;

  const value = output
    .slice(valueStartIndex, endIndex)
    .replace(/^\r?\n/, "")
    .replace(/\r?\n$/, "");

  return value.length > 0 ? value : undefined;
}

export type ShellEnvironmentReader = (
  shell: string,
  names: ReadonlyArray<string>,
  execFile?: ExecFileSyncLike,
) => Partial<Record<string, string>>;

export const readEnvironmentFromLoginShell: ShellEnvironmentReader = (
  shell,
  names,
  execFile = execFileSync,
) => {
  if (names.length === 0) {
    return {};
  }

  const output = probeEnvironment(
    "process.environment",
    execFile,
    shell,
    ["-ilc", buildEnvironmentCaptureCommand(names)],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );

  const environment: Partial<Record<string, string>> = {};
  for (const name of names) {
    const value = extractEnvironmentValue(output, name);
    if (value !== undefined) {
      environment[name] = value;
    }
  }

  return environment;
};

export type WindowsShellEnvironmentReader = (
  names: ReadonlyArray<string>,
  options?: WindowsEnvironmentProbeOptions,
) => Partial<Record<string, string>>;

export function readEnvironmentFromWindowsShell(
  names: ReadonlyArray<string>,
  execFile?: ExecFileSyncLike,
): Partial<Record<string, string>>;
export function readEnvironmentFromWindowsShell(
  names: ReadonlyArray<string>,
  options?: WindowsEnvironmentProbeOptions,
  execFile?: ExecFileSyncLike,
): Partial<Record<string, string>>;
export function readEnvironmentFromWindowsShell(
  names: ReadonlyArray<string>,
  optionsOrExecFile?: WindowsEnvironmentProbeOptions | ExecFileSyncLike,
  maybeExecFile?: ExecFileSyncLike,
): Partial<Record<string, string>> {
  if (names.length === 0) {
    return {};
  }

  const options =
    typeof optionsOrExecFile === "function"
      ? ({} satisfies WindowsEnvironmentProbeOptions)
      : (optionsOrExecFile ?? {});
  const hasCustomExecFile = typeof optionsOrExecFile === "function" || maybeExecFile !== undefined;
  const execFile: ExecFileSyncLike =
    typeof optionsOrExecFile === "function"
      ? optionsOrExecFile
      : (maybeExecFile ?? (execFileSync as ExecFileSyncLike));
  if (!hasCustomExecFile && !options.loadProfile && names.length === 1 && names[0] === "PATH") {
    const regPath = readWindowsRegistryPathSync(process.env, execFile);
    if (regPath) {
      const merged = mergePathValues(readEnvPath(process.env), regPath, "win32");
      return merged ? { PATH: merged } : {};
    }
  }
  const args = windowsEnvironmentProbeArgs(names, options);
  for (const candidate of WINDOWS_SHELL_CANDIDATES) {
    const shell = resolveCommandOutsideWorkingFolder(candidate);
    if (shell === null) continue;
    try {
      return extractWindowsEnvironment(
        probeEnvironment("process.environment", execFile, shell, args, WINDOWS_PROBE_EXEC_OPTIONS),
        names,
      );
    } catch {
      continue;
    }
  }

  return {};
}

const WINDOWS_PROBE_EXEC_OPTIONS = { encoding: "utf8", timeout: 5000, windowsHide: true } as const;

function windowsEnvironmentProbeArgs(
  names: ReadonlyArray<string>,
  options: WindowsEnvironmentProbeOptions,
): ReadonlyArray<string> {
  return [
    "-NoLogo",
    ...(options.loadProfile ? ([] as const) : (["-NoProfile"] as const)),
    "-NonInteractive",
    "-Command",
    buildWindowsEnvironmentCaptureCommand(names),
  ];
}

function extractWindowsEnvironment(
  output: string,
  names: ReadonlyArray<string>,
): Partial<Record<string, string>> {
  const environment: Partial<Record<string, string>> = {};
  for (const name of names) {
    const value = extractEnvironmentValue(output, name);
    if (value !== undefined) {
      environment[name] = value;
    }
  }
  return environment;
}

/** As `readEnvironmentFromWindowsShell`, without blocking the event loop while PowerShell runs. */
export async function readEnvironmentFromWindowsShellAsync(
  names: ReadonlyArray<string>,
  options: WindowsEnvironmentProbeOptions = {},
): Promise<Partial<Record<string, string>>> {
  if (names.length === 0) {
    return {};
  }
  if (!options.loadProfile && names.length === 1 && names[0] === "PATH") {
    const regPath = await readWindowsRegistryPathAsync();
    if (regPath) {
      const merged = mergePathValues(readEnvPath(process.env), regPath, "win32");
      return merged ? { PATH: merged } : {};
    }
  }
  const args = windowsEnvironmentProbeArgs(names, options);
  for (const candidate of WINDOWS_SHELL_CANDIDATES) {
    const shell = resolveCommandOutsideWorkingFolder(candidate);
    if (shell === null) continue;
    try {
      const output = await new Promise<string>((resolve, reject) => {
        execFileAsync(shell, args, WINDOWS_PROBE_EXEC_OPTIONS, (error, stdout) =>
          error ? reject(error) : resolve(stdout),
        );
      });
      return extractWindowsEnvironment(output, names);
    } catch {
      continue;
    }
  }
  return {};
}

function stripWrappingQuotes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '"') start += 1;
  while (end > start && value[end - 1] === '"') end -= 1;
  return value.slice(start, end);
}

function pathDelimiterForPlatform(platform: NodeJS.Platform): string {
  return platform === "win32" ? WINDOWS_PATH_DELIMITER : POSIX_PATH_DELIMITER;
}

function normalizePathEntryForComparison(entry: string, platform: NodeJS.Platform): string {
  const normalized = stripWrappingQuotes(entry.trim());
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function mergePathValues(
  preferredPath: string | undefined,
  inheritedPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const delimiter = pathDelimiterForPlatform(platform);
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const rawValue of [preferredPath, inheritedPath]) {
    if (!rawValue) continue;

    for (const entry of rawValue.split(delimiter)) {
      const trimmed = entry.trim();
      if (trimmed.length === 0) continue;

      const normalized = normalizePathEntryForComparison(trimmed, platform);
      if (normalized.length === 0 || seen.has(normalized)) continue;

      seen.add(normalized);
      merged.push(trimmed);
    }
  }

  return merged.length > 0 ? merged.join(delimiter) : undefined;
}

function readEnvPath(env: NodeJS.ProcessEnv): string | undefined {
  return env.PATH ?? env.Path ?? env.path;
}

function resolvePathEnvironmentVariable(env: NodeJS.ProcessEnv): string {
  return readEnvPath(env) ?? "";
}

function resolveWindowsPathExtensions(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  // A spread of `process.env` keeps the user's casing, which may not be `PATHEXT`.
  const rawValue =
    env.PATHEXT ?? Object.entries(env).find(([name]) => name.toUpperCase() === "PATHEXT")?.[1];
  const fallback = [".COM", ".EXE", ".BAT", ".CMD"];
  if (!rawValue) return fallback;

  const parsed = rawValue
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => (entry.startsWith(".") ? entry.toUpperCase() : `.${entry.toUpperCase()}`));
  return parsed.length > 0 ? Array.from(new Set(parsed)) : fallback;
}

function pathForPlatform(platform: NodeJS.Platform) {
  return platform === "win32" ? WindowsPath : PosixPath;
}

function resolveCommandCandidates(
  command: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  caseInsensitiveFs = false,
): ReadonlyArray<string> {
  if (platform !== "win32") return [command];
  const extension = pathForPlatform(platform).extname(command);
  const normalizedExtension = extension.toUpperCase();

  if (extension.length > 0 && windowsPathExtensions.includes(normalizedExtension)) {
    if (caseInsensitiveFs) return [command];
    const commandWithoutExtension = command.slice(0, -extension.length);
    return Array.from(
      new Set([
        command,
        `${commandWithoutExtension}${normalizedExtension}`,
        `${commandWithoutExtension}${normalizedExtension.toLowerCase()}`,
      ]),
    );
  }

  const candidates: string[] = [];
  for (const candidateExtension of windowsPathExtensions) {
    candidates.push(`${command}${candidateExtension.toLowerCase()}`);
    if (!caseInsensitiveFs) {
      candidates.push(`${command}${candidateExtension}`);
    }
  }
  return Array.from(new Set(candidates));
}

function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  fileSystem: CommandFileSystem,
): boolean {
  try {
    if (!fileSystem.isFile(filePath)) return false;
    if (platform === "win32") {
      const extension = pathForPlatform(platform).extname(filePath);
      if (extension.length === 0) return false;
      return windowsPathExtensions.includes(extension.toUpperCase());
    }
    return fileSystem.canAccess(filePath, constants.X_OK);
  } catch (error) {
    if (platform !== "win32") return false;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Missing files are the common case while scanning PATH x PATHEXT on Windows;
    // skip the fallback accessSync syscall so each miss costs 1 syscall instead of 2.
    if (code === "ENOENT" || code === "ENOTDIR") return false;

    // Windows App Execution Aliases (including winget.exe) are launchable reparse points,
    // but Node's stat call can fail with EACCES. F_OK still reflects whether Windows can
    // resolve the alias, so accept that narrower fallback for executable extensions.
    const extension = pathForPlatform(platform).extname(filePath);
    if (extension.length === 0 || !windowsPathExtensions.includes(extension.toUpperCase())) {
      return false;
    }
    try {
      return fileSystem.canAccess(filePath, constants.F_OK);
    } catch {
      return false;
    }
  }
}

/** Lowercased entry names, or null when the directory could not be listed. */
function readDirectoryNames(
  listDirectory: NonNullable<CommandFileSystem["listDirectory"]>,
  directoryPath: string,
): ReadonlySet<string> | null {
  try {
    return new Set(listDirectory(directoryPath).map((name) => name.toLowerCase()));
  } catch (error) {
    // A missing directory holds nothing. Any other failure (access denied)
    // falls back to probing each candidate, as if there were no listing.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? new Set() : null;
  }
}

/** Resolves a command name or path to its executable, or null. */
export type CommandPathResolver = (command: string) => string | null;

/**
 * Makes a resolver for several lookups against one PATH, read when it is made.
 *
 * On Windows each PATH directory is listed once, and only the PATHEXT
 * candidates it actually holds are probed. Probing every candidate in every
 * directory costs tens of thousands of stat calls for a list of editors, over
 * a second of blocked event loop.
 */
function dedupePathEntries(rawPath: string, platform: NodeJS.Platform): ReadonlyArray<string> {
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const rawEntry of rawPath.split(pathDelimiterForPlatform(platform))) {
    const entry = stripWrappingQuotes(rawEntry.trim());
    if (entry.length === 0) continue;
    if (platform === "win32" && !WindowsPath.isAbsolute(entry)) continue;
    const key = platform === "win32" ? entry.toLowerCase() : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  return entries;
}

function makeCommandPathResolverInternal(
  options: CommandAvailabilityOptions,
  singleLookup: boolean,
): CommandPathResolver {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fileSystem = options.fileSystem ?? defaultCommandFileSystem;
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const realWindowsHost =
    options.fileSystem === undefined && platform === "win32" && process.platform === "win32";
  // Without Apple's developer tools, a Mac's own git and xcrun only offer to
  // install them. They are no command, and a later PATH folder may hold one.
  const hasAppleTools =
    options.appleDeveloperToolsInstalled ??
    (options.fileSystem === undefined && platform === "darwin" && process.platform === "darwin"
      ? appleDeveloperToolsInstalled
      : () => true);
  const isUsable = (candidatePath: string): boolean =>
    isExecutableFile(candidatePath, platform, windowsPathExtensions, fileSystem) &&
    (platform !== "darwin" || !isAppleStandIn(candidatePath) || hasAppleTools());
  // The default filesystem always uses the host's path syntax. Platform overrides are
  // also used by cross-platform callers and tests against real host temp directories.
  // An injected filesystem models the target platform instead (for example, Windows
  // App Execution Alias probing), so its candidate paths use the target path syntax.
  const joinPath = options.fileSystem ? pathForPlatform(platform).join : joinHostPath;
  // On Windows a relative entry such as `.` resolves against the working folder of
  // whatever is started, which is often a project; skip those, as Windows does
  // not look in the working folder for the server's commands either
  // (@threadlines/shared/windowsCommandLookup).
  const pathEntries = dedupePathEntries(resolvePathEnvironmentVariable(env), platform);
  // Directory listing pays off when resolving a batch of commands (e.g. editor
  // discovery) against one PATH. For a single lookup on real Windows NTFS,
  // probing a handful of case-insensitive stat paths directly avoids reading
  // thousands of entries in System32 on every call.
  const listDirectory =
    platform === "win32" && !(singleLookup && realWindowsHost)
      ? fileSystem.listDirectory
      : undefined;
  const directoryNames = new Map<string, ReadonlySet<string> | null>();
  const mayHold = (directoryPath: string, name: string): boolean => {
    if (!listDirectory) return true;
    const key = platform === "win32" ? directoryPath.toLowerCase() : directoryPath;
    let names = directoryNames.get(key);
    if (names === undefined) {
      names = readDirectoryNames(listDirectory, directoryPath);
      directoryNames.set(key, names);
    }
    return names === null || names.has(name.toLowerCase());
  };

  return (command) => {
    const commandCandidates = resolveCommandCandidates(
      command,
      platform,
      windowsPathExtensions,
      realWindowsHost,
    );

    if (command.includes("/") || command.includes("\\")) {
      for (const candidate of commandCandidates) {
        if (isUsable(candidate)) return candidate;
      }
      return null;
    }

    for (const pathEntry of pathEntries) {
      for (const candidate of commandCandidates) {
        if (!mayHold(pathEntry, candidate)) continue;
        const candidatePath = joinPath(pathEntry, candidate);
        if (isUsable(candidatePath)) return candidatePath;
      }
    }
    return null;
  };
}

export function makeCommandPathResolver(
  options: CommandAvailabilityOptions = {},
): CommandPathResolver {
  return makeCommandPathResolverInternal(options, false);
}

const COMMAND_PATH_CACHE_TTL_MS = 10_000;
const COMMAND_PATH_NEGATIVE_CACHE_TTL_MS = 3_000;
// On Windows, re-statting 30-60 earlier PATH directories on every cache hit
// adds noticeable NTFS overhead; trust a validated hit briefly before re-statting.
const WINDOWS_CACHE_REVALIDATE_INTERVAL_MS = 1_500;
const COMMAND_PATH_CACHE_MAX_ENTRIES = 128;
const commandPathCache = new Map<
  string,
  {
    readonly resolved: string | null;
    readonly cachedAtMs: number;
    validatedAtMs: number;
    readonly earlierDirs: ReadonlyArray<{ readonly dir: string; readonly mtimeMs: number | null }>;
  }
>();

export function clearCommandPathCache(): void {
  commandPathCache.clear();
}

function readDirMtimeMs(dirPath: string): number | null {
  try {
    return statCommandPath(dirPath).mtimeMs;
  } catch {
    return null;
  }
}

export function resolveCommandPath(
  command: string,
  options: CommandAvailabilityOptions = {},
): string | null {
  if (
    options.bypassCache !== true &&
    options.fileSystem === undefined &&
    !command.includes("/") &&
    !command.includes("\\")
  ) {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const pathEnv = resolvePathEnvironmentVariable(env) ?? "";
    const pathExt = platform === "win32" ? resolveWindowsPathExtensions(env).join(";") : "";
    const cacheKey = `${platform}\u0000${pathEnv}\u0000${pathExt}\u0000${platform === "win32" ? command.toLowerCase() : command}`;
    const nowMs = Date.now();
    const cached = commandPathCache.get(cacheKey);
    if (cached !== undefined) {
      if (cached.resolved === null) {
        if (nowMs - cached.cachedAtMs < COMMAND_PATH_NEGATIVE_CACHE_TTL_MS) {
          return null;
        }
        commandPathCache.delete(cacheKey);
      } else if (nowMs - cached.cachedAtMs < COMMAND_PATH_CACHE_TTL_MS) {
        if (
          platform === "win32" &&
          process.platform === "win32" &&
          nowMs - cached.validatedAtMs < WINDOWS_CACHE_REVALIDATE_INTERVAL_MS
        ) {
          return cached.resolved;
        }
        const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
        const earlierUnchanged = cached.earlierDirs.every(
          (entry) => readDirMtimeMs(entry.dir) === entry.mtimeMs,
        );
        if (
          earlierUnchanged &&
          isExecutableFile(
            cached.resolved,
            platform,
            windowsPathExtensions,
            defaultCommandFileSystem,
          )
        ) {
          cached.validatedAtMs = nowMs;
          return cached.resolved;
        }
        commandPathCache.delete(cacheKey);
      } else {
        commandPathCache.delete(cacheKey);
      }
    }
    const resolved = makeCommandPathResolverInternal(options, true)(command);
    if (commandPathCache.size >= COMMAND_PATH_CACHE_MAX_ENTRIES) {
      const oldestKey = commandPathCache.keys().next().value;
      if (oldestKey !== undefined) {
        commandPathCache.delete(oldestKey);
      }
    }
    if (resolved !== null) {
      const resolvedDir = pathForPlatform(platform).dirname(resolved);
      const normalizedResolvedDir = platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;
      const pathEntries = dedupePathEntries(pathEnv, platform);
      const matchIndex = pathEntries.findIndex(
        (entry) => (platform === "win32" ? entry.toLowerCase() : entry) === normalizedResolvedDir,
      );
      const earlierDirs = (matchIndex > 0 ? pathEntries.slice(0, matchIndex) : []).map((dir) => ({
        dir,
        mtimeMs: readDirMtimeMs(dir),
      }));
      commandPathCache.set(cacheKey, {
        resolved,
        cachedAtMs: nowMs,
        validatedAtMs: nowMs,
        earlierDirs,
      });
    } else {
      commandPathCache.set(cacheKey, {
        resolved: null,
        cachedAtMs: nowMs,
        validatedAtMs: nowMs,
        earlierDirs: [],
      });
    }
    return resolved;
  }
  return makeCommandPathResolverInternal(options, true)(command);
}

export function isCommandAvailable(
  command: string,
  options: CommandAvailabilityOptions = {},
): boolean {
  return resolveCommandPath(command, options) !== null;
}

/**
 * A bare command as the server should start it on Windows. Windows already
 * skips the working folder for the server's lookups
 * (@threadlines/shared/windowsCommandLookup), but still searches PATH entries
 * that resolve against it: relative ones such as `.`, and an empty `""`. When
 * PATH has one, the command is taken from the other entries, trying `.com`
 * then `.exe` as Windows does, and null means only such an entry could hold
 * it. Anything else comes back as given.
 */
export function resolveCommandOutsideWorkingFolder(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32" || command.includes("\\") || command.includes("/")) return command;
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
  const followsWorkingFolder = path.split(WINDOWS_PATH_DELIMITER).some((entry) => {
    const trimmed = entry.trim();
    const unquoted = stripWrappingQuotes(trimmed);
    return unquoted.length > 0 ? !WindowsPath.isAbsolute(unquoted) : trimmed.length > 0;
  });
  if (!followsWorkingFolder) return command;
  return resolveCommandPath(command, { platform, env: { ...env, PATHEXT: ".COM;.EXE" } });
}

/** Where Claude's, Codex's and other vendors' macOS and Linux installers put their command. */
export function resolveKnownPosixCliDirs(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const home = env.HOME?.trim();
  return home ? [`${home}/.local/bin`] : [];
}

export function resolveKnownWindowsCliDirs(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const appData = env.APPDATA?.trim();
  const localAppData = env.LOCALAPPDATA?.trim();
  const programFiles = env.ProgramFiles?.trim();
  const programFilesX86 = env["ProgramFiles(x86)"]?.trim();
  const userProfile = env.USERPROFILE?.trim();

  return [
    ...(programFiles
      ? [`${programFiles}\\Git\\cmd`, `${programFiles}\\GitHub CLI`, `${programFiles}\\nodejs`]
      : []),
    ...(programFilesX86
      ? [
          `${programFilesX86}\\Git\\cmd`,
          `${programFilesX86}\\GitHub CLI`,
          `${programFilesX86}\\nodejs`,
        ]
      : []),
    ...(appData ? [`${appData}\\npm`] : []),
    ...(localAppData
      ? [
          `${localAppData}\\Microsoft\\WindowsApps`,
          `${localAppData}\\Programs\\Git\\cmd`,
          `${localAppData}\\Programs\\GitHub CLI`,
          `${localAppData}\\Programs\\nodejs`,
          `${localAppData}\\Programs\\OpenAI\\Codex\\bin`,
          `${localAppData}\\Volta\\bin`,
          // Cursor Agent CLI installer (`irm https://cursor.com/install?win32=true | iex`).
          `${localAppData}\\cursor-agent`,
        ]
      : []),
    ...(localAppData ? [`${localAppData}\\pnpm`] : []),
    ...(userProfile
      ? [`${userProfile}\\.local\\bin`, `${userProfile}\\.bun\\bin`, `${userProfile}\\scoop\\shims`]
      : []),
  ];
}

export interface WindowsEnvironmentResolverOptions {
  readonly readEnvironment?: WindowsShellEnvironmentReader;
  readonly commandAvailable?: typeof isCommandAvailable;
}

// Refreshes of one environment that overlap share a single PowerShell run.
const windowsPathRefreshesInFlight = new WeakMap<NodeJS.ProcessEnv, Promise<void>>();

/**
 * Adds PATH entries installed since the server started (read from the
 * persisted Windows environment) and the known CLI folders to `env.PATH`,
 * keeping the existing order first. Runs at an explicit rescan or after an
 * installation, never on the process spawn path. PowerShell runs without
 * blocking the event loop.
 */
export function refreshWindowsPath(
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly readEnvironment?: (
      names: ReadonlyArray<string>,
      options?: WindowsEnvironmentProbeOptions,
    ) => Partial<Record<string, string>> | Promise<Partial<Record<string, string>>>;
    /**
     * Read anew even if a refresh is running: after an installer finishes, a
     * read that began before it may miss the PATH entry it added.
     */
    readonly afterInstall?: boolean;
  } = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") return Promise.resolve();
  const env = options.env ?? process.env;
  const inFlight = windowsPathRefreshesInFlight.get(env);
  if (inFlight !== undefined && options.afterInstall !== true) return inFlight;
  const readEnvironment = options.readEnvironment ?? readEnvironmentFromWindowsShellAsync;
  const refresh = (async () => {
    let persistedPath: string | undefined;
    try {
      persistedPath = (await readEnvironment(["PATH"], { loadProfile: false })).PATH;
    } catch {
      persistedPath = undefined;
    }
    const refreshedPath = mergePathValues(readEnvPath(env), persistedPath, "win32");
    const mergedPath = mergePathValues(
      refreshedPath,
      resolveKnownWindowsCliDirs(env).join(WINDOWS_PATH_DELIMITER),
      "win32",
    );
    if (mergedPath) env.PATH = mergedPath;
    clearCommandPathCache();
  })().finally(() => {
    if (windowsPathRefreshesInFlight.get(env) === refresh) {
      windowsPathRefreshesInFlight.delete(env);
    }
  });
  windowsPathRefreshesInFlight.set(env, refresh);
  return refresh;
}

function readWindowsEnvironmentSafely(
  readEnvironment: WindowsShellEnvironmentReader,
  names: ReadonlyArray<string>,
  options?: WindowsEnvironmentProbeOptions,
): Partial<Record<string, string>> {
  try {
    return readEnvironment(names, options);
  } catch {
    return {};
  }
}

function mergeWindowsEnv(
  currentEnv: NodeJS.ProcessEnv,
  patch: Partial<Record<string, string>>,
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...currentEnv };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      nextEnv[key] = value;
    }
  }
  return nextEnv;
}

export function resolveWindowsEnvironment(
  env: NodeJS.ProcessEnv,
  options: WindowsEnvironmentResolverOptions = {},
): Partial<NodeJS.ProcessEnv> {
  const readEnvironment = options.readEnvironment ?? readEnvironmentFromWindowsShell;
  const commandAvailable = options.commandAvailable ?? isCommandAvailable;
  const inheritedPath = readEnvPath(env);
  const shellPath = readWindowsEnvironmentSafely(readEnvironment, ["PATH"], {
    loadProfile: false,
  }).PATH;
  const mergedPath = mergePathValues(shellPath, inheritedPath, "win32");
  const knownCliPath = resolveKnownWindowsCliDirs(env).join(WINDOWS_PATH_DELIMITER);
  const baselinePath = mergePathValues(knownCliPath, mergedPath, "win32");
  const baselinePatch: Partial<NodeJS.ProcessEnv> = baselinePath ? { PATH: baselinePath } : {};
  const baselineEnv = mergeWindowsEnv(env, baselinePatch);

  if (commandAvailable("node", { platform: "win32", env: baselineEnv })) {
    return baselinePatch;
  }

  const profiledEnvironment = readWindowsEnvironmentSafely(
    readEnvironment,
    ["PATH", "FNM_DIR", "FNM_MULTISHELL_PATH"],
    { loadProfile: true },
  );
  const profiledPath = mergePathValues(profiledEnvironment.PATH, baselinePath, "win32");
  const profiledPatch: Partial<NodeJS.ProcessEnv> = {
    ...(profiledPath ? { PATH: profiledPath } : {}),
    ...(profiledEnvironment.FNM_DIR ? { FNM_DIR: profiledEnvironment.FNM_DIR } : {}),
    ...(profiledEnvironment.FNM_MULTISHELL_PATH
      ? { FNM_MULTISHELL_PATH: profiledEnvironment.FNM_MULTISHELL_PATH }
      : {}),
  };
  return Object.keys(profiledPatch).length > 0
    ? { ...baselinePatch, ...profiledPatch }
    : baselinePatch;
}
