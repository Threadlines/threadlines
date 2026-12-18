// @effect-diagnostics nodeBuiltinImport:off
import { execFile } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { resolveCommandPath } from "@threadlines/shared/shell";
import * as Effect from "effect/Effect";

const GIT_CONFIG_RACY_WINDOW_MS = 2_000;
const GIT_INCLUDE_DIRECTIVE_PATTERN = /\[include(?:If)?\b/iu;
const SYSTEM_CONFIG_PROBE_TIMEOUT_MS = 2_000;
const MAX_SYSTEM_CONFIG_CACHE_ENTRIES = 16;

const systemGitConfigCache = new Map<string, Promise<ReadonlyArray<string> | null>>();

interface FingerprintTarget {
  readonly filePath: string;
  readonly required: boolean;
}

interface CaptureTarget extends FingerprintTarget {
  readonly checkIncludes: boolean;
  readonly mustBeMissing?: boolean;
}

export interface GitConfigFingerprint {
  readonly envKey: string;
  readonly targets: ReadonlyArray<FingerprintTarget>;
  readonly fingerprint: string;
}

function hasInlineGitConfigEnv(env: NodeJS.ProcessEnv): boolean {
  const params = env.GIT_CONFIG_PARAMETERS?.trim();
  if (params && params.length > 0) return true;
  const count = env.GIT_CONFIG_COUNT?.trim();
  if (count && count.length > 0 && count !== "0") return true;
  if (env.GIT_CONFIG && env.GIT_CONFIG.trim().length > 0) return true;
  if (env.GIT_DIR && env.GIT_DIR.trim().length > 0) return true;
  if (env.GIT_COMMON_DIR && env.GIT_COMMON_DIR.trim().length > 0) return true;
  return false;
}

function isTruthyGitEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function resolveGitBinaryPath(env: NodeJS.ProcessEnv): string | null {
  return resolveCommandPath("git", { env });
}

function currentGitConfigEnvKey(
  env: NodeJS.ProcessEnv,
  gitBinaryPath: string | null,
): string | null {
  if (hasInlineGitConfigEnv(env)) return null;
  return JSON.stringify([
    env.GIT_CONFIG_GLOBAL ?? null,
    env.GIT_CONFIG_SYSTEM ?? null,
    env.GIT_CONFIG_NOSYSTEM ?? null,
    env.XDG_CONFIG_HOME ?? null,
    env.HOME ?? null,
    env.USERPROFILE ?? null,
    env.ProgramData ?? null,
    env.GIT_EXEC_PATH ?? null,
    env.HOMEDRIVE ?? null,
    env.HOMEPATH ?? null,
    gitBinaryPath,
  ]);
}

function isNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { readonly code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function parseSystemConfigPathsFromStdout(stdout: string): ReadonlyArray<string> | null {
  const parts = stdout.split("\0");
  const discovered = new Set<string>();
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const origin = parts[index]!;
    if (!origin.startsWith("file:")) {
      return null;
    }
    const rawPath = origin.slice("file:".length);
    if (rawPath.length === 0 || !NodePath.isAbsolute(rawPath)) {
      return null;
    }
    discovered.add(NodePath.normalize(rawPath));
  }
  return discovered.size > 0 ? [...discovered] : null;
}

function parseMissingSystemConfigPathFromStderr(stderr: string): string | null {
  const match = stderr.match(/unable to read config file '([^']+)'/u);
  const rawPath = match?.[1];
  if (!rawPath || !NodePath.isAbsolute(rawPath)) {
    return null;
  }
  return NodePath.normalize(rawPath);
}

function probeSystemGitConfigPaths(
  gitBinaryPath: string,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyArray<string> | null> {
  return new Promise((resolve) => {
    const probeEnv: NodeJS.ProcessEnv = {
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    };
    delete probeEnv.GIT_CONFIG_SYSTEM;
    delete probeEnv.GIT_CONFIG_NOSYSTEM;
    execFile(
      gitBinaryPath,
      ["config", "--system", "--show-origin", "--null", "--list"],
      {
        env: probeEnv,
        timeout: SYSTEM_CONFIG_PROBE_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(parseSystemConfigPathsFromStdout(stdout));
          return;
        }
        const missingPath = parseMissingSystemConfigPathFromStderr(stderr);
        resolve(missingPath !== null ? [missingPath] : null);
      },
    );
  });
}

async function resolveDefaultSystemGitConfigPaths(
  gitBinaryPath: string,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyArray<string> | null> {
  let pending = systemGitConfigCache.get(gitBinaryPath);
  if (pending === undefined) {
    pending = probeSystemGitConfigPaths(gitBinaryPath, env);
    if (systemGitConfigCache.size >= MAX_SYSTEM_CONFIG_CACHE_ENTRIES) {
      const oldestKey = systemGitConfigCache.keys().next().value;
      if (oldestKey !== undefined) {
        systemGitConfigCache.delete(oldestKey);
      }
    }
    systemGitConfigCache.set(gitBinaryPath, pending);
  }
  const probed = await pending;
  if (probed === null) {
    return null;
  }
  const paths = new Set<string>(probed);
  if (process.platform === "win32" && env.ProgramData && env.ProgramData.trim().length > 0) {
    paths.add(NodePath.join(env.ProgramData, "Git", "config"));
  }
  return [...paths];
}

async function resolveGitDirsFromRoot(repoRootPath: string): Promise<{
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly pointerFilePath: string | null;
  readonly commonDirFilePath: string | null;
} | null> {
  const dotGit = NodePath.join(repoRootPath, ".git");
  let info;
  try {
    info = await NodeFs.stat(dotGit);
  } catch {
    return null;
  }
  if (info.isDirectory()) {
    return {
      gitDir: dotGit,
      gitCommonDir: dotGit,
      pointerFilePath: null,
      commonDirFilePath: null,
    };
  }
  if (!info.isFile()) {
    return null;
  }
  let contents: string;
  try {
    contents = await NodeFs.readFile(dotGit, "utf8");
  } catch {
    return null;
  }
  const match = contents.match(/^gitdir:\s*(.+?)\s*$/m);
  const pointer = match?.[1];
  if (!pointer) {
    return null;
  }
  const gitDir = NodePath.isAbsolute(pointer)
    ? NodePath.normalize(pointer)
    : NodePath.resolve(repoRootPath, pointer);

  const commonDirFilePath = NodePath.join(gitDir, "commondir");
  try {
    const rawCommon = (await NodeFs.readFile(commonDirFilePath, "utf8")).trim();
    const gitCommonDir =
      rawCommon.length > 0
        ? NodePath.isAbsolute(rawCommon)
          ? NodePath.normalize(rawCommon)
          : NodePath.resolve(gitDir, rawCommon)
        : gitDir;
    return {
      gitDir,
      gitCommonDir,
      pointerFilePath: dotGit,
      commonDirFilePath,
    };
  } catch (error) {
    if (isNotFoundError(error)) {
      return {
        gitDir,
        gitCommonDir: gitDir,
        pointerFilePath: dotGit,
        commonDirFilePath,
      };
    }
    return null;
  }
}

async function statTarget(
  target: FingerprintTarget,
  nowMs: number | null,
): Promise<{ readonly token: string; readonly present: boolean; readonly racy: boolean } | null> {
  try {
    const info = await NodeFs.stat(target.filePath);
    const mtimeMs = info.mtimeMs;
    const racy = nowMs !== null && nowMs - mtimeMs <= GIT_CONFIG_RACY_WINDOW_MS;
    return {
      token: `p:${mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}:${info.dev}:${info.mode}`,
      present: true,
      racy,
    };
  } catch (error) {
    if (!target.required && isNotFoundError(error)) {
      return { token: "m", present: false, racy: false };
    }
    return null;
  }
}

async function buildCaptureTargets(
  dirs: {
    readonly gitDir: string;
    readonly gitCommonDir: string;
    readonly pointerFilePath: string | null;
    readonly commonDirFilePath: string | null;
  },
  env: NodeJS.ProcessEnv,
  gitBinaryPath: string | null,
): Promise<ReadonlyArray<CaptureTarget> | null> {
  const targets: CaptureTarget[] = [
    {
      filePath: NodePath.join(dirs.gitCommonDir, "config"),
      required: true,
      checkIncludes: true,
    },
    {
      filePath: NodePath.join(dirs.gitDir, "config.worktree"),
      required: false,
      checkIncludes: true,
    },
    {
      filePath: NodePath.join(dirs.gitCommonDir, "remotes"),
      required: false,
      checkIncludes: false,
      mustBeMissing: true,
    },
    {
      filePath: NodePath.join(dirs.gitCommonDir, "branches"),
      required: false,
      checkIncludes: false,
      mustBeMissing: true,
    },
  ];

  if (dirs.pointerFilePath !== null) {
    targets.push({
      filePath: dirs.pointerFilePath,
      required: true,
      checkIncludes: false,
    });
  }
  if (dirs.commonDirFilePath !== null) {
    targets.push({
      filePath: dirs.commonDirFilePath,
      required: false,
      checkIncludes: false,
    });
  }

  if (env.GIT_CONFIG_GLOBAL !== undefined) {
    const trimmed = env.GIT_CONFIG_GLOBAL.trim();
    if (trimmed.length > 0) {
      if (!NodePath.isAbsolute(trimmed)) {
        return null;
      }
      targets.push({ filePath: trimmed, required: false, checkIncludes: true });
    }
  } else {
    const homeDir = env.HOME || env.USERPROFILE || NodeOs.homedir();
    if (
      !NodePath.isAbsolute(homeDir) ||
      (env.XDG_CONFIG_HOME && !NodePath.isAbsolute(env.XDG_CONFIG_HOME))
    )
      return null;
    const xdgConfigHome =
      env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim().length > 0
        ? env.XDG_CONFIG_HOME
        : NodePath.join(homeDir, ".config");
    targets.push(
      { filePath: NodePath.join(homeDir, ".gitconfig"), required: false, checkIncludes: true },
      {
        filePath: NodePath.join(xdgConfigHome, "git", "config"),
        required: false,
        checkIncludes: true,
      },
    );
  }

  if (!isTruthyGitEnv(env.GIT_CONFIG_NOSYSTEM)) {
    if (env.GIT_CONFIG_SYSTEM !== undefined) {
      const trimmed = env.GIT_CONFIG_SYSTEM.trim();
      if (trimmed.length > 0) {
        if (!NodePath.isAbsolute(trimmed)) {
          return null;
        }
        targets.push({ filePath: trimmed, required: false, checkIncludes: true });
      }
    } else {
      if (gitBinaryPath === null) {
        return null;
      }
      const systemPaths = await resolveDefaultSystemGitConfigPaths(gitBinaryPath, env);
      if (systemPaths === null) {
        return null;
      }
      for (const systemPath of systemPaths) {
        targets.push({ filePath: systemPath, required: false, checkIncludes: true });
      }
    }
  }

  return targets;
}

/**
 * Captures a stat fingerprint of every Git configuration file that can affect
 * effective remotes for a repository root. Returns `null` (fail-closed) if any
 * config uses `[include]`/`[includeIf]`, if legacy `.git/remotes` or
 * `.git/branches` directories exist, if inline or relative `GIT_CONFIG_*` env
 * overrides are active, if the effective system config path cannot be
 * determined, or if any watched file was modified within the racy-mtime window.
 */
export const captureGitConfigFingerprint = (
  repoRootPath: string,
  env: NodeJS.ProcessEnv = process.env,
  purpose: "remotes" | "scratch" = "remotes",
): Effect.Effect<GitConfigFingerprint | null> =>
  Effect.promise(async () => {
    const needsSystemProbe =
      !isTruthyGitEnv(env.GIT_CONFIG_NOSYSTEM) && env.GIT_CONFIG_SYSTEM === undefined;
    const gitBinaryPath = needsSystemProbe ? resolveGitBinaryPath(env) : null;
    const envKey = currentGitConfigEnvKey(env, gitBinaryPath);
    if (envKey === null) return null;

    const dirs = await resolveGitDirsFromRoot(repoRootPath);
    if (dirs === null) return null;

    const allTargets = await buildCaptureTargets(dirs, env, gitBinaryPath);
    if (allTargets === null) return null;
    // Legacy remote directories never affect staging.
    const targets =
      purpose === "scratch" ? allTargets.filter((target) => !target.mustBeMissing) : allTargets;

    const nowMs = Date.now();
    const stats = await Promise.all(targets.map((target) => statTarget(target, nowMs)));

    const tokens: string[] = [];
    const filesToScanForIncludes: string[] = [];
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index]!;
      const stat = stats[index];
      if (stat === null || stat === undefined || stat.racy) {
        return null;
      }
      if (target.mustBeMissing && stat.present) {
        return null;
      }
      tokens.push(stat.token);
      if (target.checkIncludes && stat.present) {
        filesToScanForIncludes.push(target.filePath);
      }
    }

    const includeFlags = await Promise.all(
      filesToScanForIncludes.map(async (filePath) => {
        try {
          const text = await NodeFs.readFile(filePath, "utf8");
          return GIT_INCLUDE_DIRECTIVE_PATTERN.test(text);
        } catch {
          return true;
        }
      }),
    );
    if (includeFlags.some(Boolean)) {
      return null;
    }

    return {
      envKey,
      targets: targets.map(({ filePath, required }) => ({ filePath, required })),
      fingerprint: tokens.join("|"),
    } satisfies GitConfigFingerprint;
  });

/**
 * Checks via `stat` calls only whether every configuration file captured in
 * `recorded` is still unchanged and no env overrides changed.
 */
export const gitConfigFingerprintStillHolds = (
  recorded: GitConfigFingerprint,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const needsSystemProbe =
      !isTruthyGitEnv(env.GIT_CONFIG_NOSYSTEM) && env.GIT_CONFIG_SYSTEM === undefined;
    const gitBinaryPath = needsSystemProbe ? resolveGitBinaryPath(env) : null;
    const envKey = currentGitConfigEnvKey(env, gitBinaryPath);
    if (envKey === null || envKey !== recorded.envKey) {
      return false;
    }
    const stats = await Promise.all(recorded.targets.map((target) => statTarget(target, null)));
    if (stats.some((entry) => entry === null)) {
      return false;
    }
    const tokens = stats.map((entry) => entry!.token);
    return tokens.join("|") === recorded.fingerprint;
  });
