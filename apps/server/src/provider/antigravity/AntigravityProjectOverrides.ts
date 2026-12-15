// @effect-diagnostics nodeBuiltinImport:off - reads/writes profile-local Antigravity project overrides and ephemeral overlays
/**
 * AntigravityProjectOverrides — per-project plugin, skill, and MCP server
 * enablement overrides for Antigravity instances inside Threadlines.
 *
 * Antigravity CLI reads plugin enablement from `<GEMINI_HOME>/config/config.json`,
 * user MCP servers from `<GEMINI_HOME>/config/mcp_config.json`, and personal
 * skills from `<GEMINI_HOME>/config/skills` and
 * `<GEMINI_HOME>/antigravity-cli/skills`. Because one Antigravity profile is
 * shared across all projects, disabling a heavy plugin or MCP server globally
 * would also turn it off in projects that need it.
 *
 * Overrides are stored beside the profile (`<profileDir>.project-overrides.json`,
 * keyed by the canonical main repository root so linked git worktrees share the
 * same overrides as their project checkout). When a session starts in a project
 * with active overrides, `materializeAntigravityProjectOverlay` builds a tiny
 * ephemeral `GEMINI_HOME` inside the process's `tempDir`: `antigravity-acp`
 * links straight back to the real profile (keeping sign-in, conversations,
 * brain, swarms, and MCP caches intact), `config/config.json` merges the
 * project's plugin overrides, `config/mcp_config.json` merges the project's
 * MCP server overrides, and overridden skill folders are materialized as
 * per-skill links. Projects with no overrides launch directly against
 * `profileDir` with zero overhead.
 *
 * @module provider/antigravity/AntigravityProjectOverrides
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { readRegularFile } from "./AntigravityFileReads.ts";
import { ANTIGRAVITY_APP_DATA_DIR } from "./AntigravityRelease.ts";
import {
  ANTIGRAVITY_SKILL_DIRS,
  type AntigravitySkillDir,
  antigravityUserGeminiDir,
} from "./AntigravityUserConfig.ts";

const MAX_OVERRIDES_BYTES = 1024 * 1024;
const SAFE_PLUGIN_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SKILL_DIR_SET = new Set<string>(ANTIGRAVITY_SKILL_DIRS);
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface AntigravityProjectOverrideEntry {
  readonly plugins: Readonly<Record<string, boolean>>;
  readonly skills: Readonly<Record<AntigravitySkillDir, Readonly<Record<string, boolean>>>>;
  readonly mcpServers: Readonly<Record<string, boolean>>;
}

interface StoredProjectOverrideEntry {
  plugins?: Record<string, boolean>;
  skills?: Record<string, Record<string, boolean>>;
  mcpServers?: Record<string, boolean>;
}

interface StoredProjectOverridesFile {
  projects: Record<string, StoredProjectOverrideEntry>;
  /** Profile-wide MCP servers opted into synchronous Turn-1 preloading over ACP. */
  preloadMcpServers?: Record<string, boolean>;
}

const EMPTY_OVERRIDES: AntigravityProjectOverrideEntry = {
  plugins: {},
  skills: {
    "config/skills": {},
    "antigravity-cli/skills": {},
  },
  mcpServers: {},
};

/** Beside the profile, outside `GEMINI_HOME`, matching `.shared-config.json`. */
export const antigravityProjectOverridesPath = (profileDir: string) =>
  `${profileDir}.project-overrides.json`;

/** Per-profile mutation lock so concurrent project override updates never race. */
const overrideWriteQueue = new Map<string, Promise<unknown>>();

function enqueueOverrideWrite<T>(profileDir: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(profileDir);
  const previous = overrideWriteQueue.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const settled = next.catch(() => undefined);
  overrideWriteQueue.set(key, settled);
  void settled.then(() => {
    if (overrideWriteQueue.get(key) === settled) overrideWriteQueue.delete(key);
  });
  return next;
}

function normalizedPathKey(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSafeEntryName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

function isSafeMcpServerName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 128 &&
    name === name.trim() &&
    !FORBIDDEN_OBJECT_KEYS.has(name) &&
    !name.includes("\0")
  );
}

function normalizePluginDirName(rawId: string): string {
  const trimmed = rawId.trim();
  const atIndex = trimmed.indexOf("@");
  return atIndex > 0 ? trimmed.slice(0, atIndex).trim() : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves a git worktree checkout back to its main repository checkout without
 * spawning `git`, matching `resolveLinkedWorktreeMainCheckout` in `CheckoutPresence.ts`.
 */
async function resolveMainCheckoutIfWorktree(repoTop: string): Promise<string | undefined> {
  const dotGit = join(repoTop, ".git");
  const stat = await fs.lstat(dotGit).catch(() => null);
  if (!stat?.isFile()) return undefined;
  const raw = await readRegularFile(dotGit, { maxBytes: 16_384, followLink: false });
  if (!raw) return undefined;
  const match = raw.toString("utf8").match(/^gitdir:\s*(.+)$/im);
  const gitdirRaw = match?.[1]?.trim();
  if (!gitdirRaw) return undefined;
  const gitdir = isAbsolute(gitdirRaw) ? gitdirRaw : resolve(repoTop, gitdirRaw);
  const commondirRaw = await readRegularFile(join(gitdir, "commondir"), {
    maxBytes: 16_384,
    followLink: false,
  });
  if (!commondirRaw) return undefined;
  const commondirRel = commondirRaw.toString("utf8").trim();
  if (!commondirRel) return undefined;
  const commonGitDir = isAbsolute(commondirRel) ? commondirRel : resolve(gitdir, commondirRel);
  const realCommonGitDir = await fs.realpath(commonGitDir).catch(() => commonGitDir);
  return dirname(realCommonGitDir);
}

async function isValidJjRepoDir(candidate: string): Promise<boolean> {
  const stat = await fs.stat(candidate).catch(() => null);
  if (!stat?.isDirectory()) return false;
  const [storeStat, opHeadsStat] = await Promise.all([
    fs.stat(join(candidate, "store")).catch(() => null),
    fs.stat(join(candidate, "op_heads")).catch(() => null),
  ]);
  return storeStat?.isDirectory() === true || opHeadsStat?.isDirectory() === true;
}

/**
 * Resolves a Jujutsu workspace root (`.jj/repo` directory or secondary workspace
 * pointer file) back to its main workspace checkout without spawning `jj`,
 * matching `resolveJjWorkspaceLayoutSync` in `jjLayout.ts`.
 */
async function resolveMainCheckoutIfJjWorkspace(repoTop: string): Promise<string | undefined> {
  const dotJj = join(repoTop, ".jj");
  const dotJjStat = await fs.stat(dotJj).catch(() => null);
  if (!dotJjStat?.isDirectory()) return undefined;
  const jjRepoPath = join(dotJj, "repo");
  const jjRepoStat = await fs.stat(jjRepoPath).catch(() => null);
  if (!jjRepoStat) return undefined;
  if (jjRepoStat.isDirectory()) return repoTop;
  if (!jjRepoStat.isFile()) return undefined;
  const raw = await readRegularFile(jjRepoPath, { maxBytes: 16_384, followLink: false });
  const pointer = raw?.toString("utf8").trim();
  if (pointer) {
    const jjRepoDir = isAbsolute(pointer) ? pointer : resolve(dotJj, pointer);
    if (await isValidJjRepoDir(jjRepoDir)) {
      const realJjRepoDir = await fs.realpath(jjRepoDir).catch(() => jjRepoDir);
      if (basename(realJjRepoDir) === "repo" && basename(dirname(realJjRepoDir)) === ".jj") {
        return dirname(dirname(realJjRepoDir));
      }
    }
  }
  return repoTop;
}

/**
 * Canonical project key for `cwd`: resolves through symlinks, walks up to the
 * git or Jujutsu repository root, and maps linked git worktrees and secondary
 * `jj` workspaces to their main checkout so every workspace thread shares the
 * project's plugin and skill overrides.
 */
export async function resolveAntigravityProjectKey(cwd: string): Promise<string> {
  const resolved = resolve(cwd);
  const realCwd = await fs.realpath(resolved).catch(() => resolved);
  let cursor: string | undefined = realCwd;
  while (cursor !== undefined) {
    const dotGit = join(cursor, ".git");
    const exists = await fs
      .lstat(dotGit)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      const mainCheckout = await resolveMainCheckoutIfWorktree(cursor);
      const target = mainCheckout
        ? await fs.realpath(mainCheckout).catch(() => mainCheckout)
        : cursor;
      return normalizedPathKey(target);
    }
    const jjTarget = await resolveMainCheckoutIfJjWorkspace(cursor);
    if (jjTarget !== undefined) {
      const target = await fs.realpath(jjTarget).catch(() => jjTarget);
      return normalizedPathKey(target);
    }
    const parent = dirname(cursor);
    cursor = parent === cursor ? undefined : parent;
  }
  return normalizedPathKey(realCwd);
}

function parseOverridesFile(raw: unknown): StoredProjectOverridesFile {
  const out: StoredProjectOverridesFile = { projects: {} };
  if (!isRecord(raw)) return out;
  if (isRecord(raw.projects)) {
    for (const [projectKey, entry] of Object.entries(raw.projects)) {
      if (!isRecord(entry) || projectKey.trim().length === 0) continue;
      const parsed: StoredProjectOverrideEntry = {};
      if (isRecord(entry.plugins)) {
        const plugins: Record<string, boolean> = {};
        for (const [name, value] of Object.entries(entry.plugins)) {
          if (SAFE_PLUGIN_NAME_PATTERN.test(name) && typeof value === "boolean") {
            plugins[name] = value;
          }
        }
        if (Object.keys(plugins).length > 0) parsed.plugins = plugins;
      }
      if (isRecord(entry.skills)) {
        const skills: Record<string, Record<string, boolean>> = {};
        for (const [skillDir, map] of Object.entries(entry.skills)) {
          if (!SKILL_DIR_SET.has(skillDir) || !isRecord(map)) continue;
          const inner: Record<string, boolean> = {};
          for (const [folder, value] of Object.entries(map)) {
            if (isSafeEntryName(folder) && typeof value === "boolean") {
              inner[folder] = value;
            }
          }
          if (Object.keys(inner).length > 0) skills[skillDir] = inner;
        }
        if (Object.keys(skills).length > 0) parsed.skills = skills;
      }
      if (isRecord(entry.mcpServers)) {
        const mcpServers: Record<string, boolean> = {};
        for (const [name, value] of Object.entries(entry.mcpServers)) {
          if (isSafeMcpServerName(name) && typeof value === "boolean") {
            mcpServers[name] = value;
          }
        }
        if (Object.keys(mcpServers).length > 0) parsed.mcpServers = mcpServers;
      }
      if (parsed.plugins || parsed.skills || parsed.mcpServers) {
        out.projects[projectKey] = parsed;
      }
    }
  }
  if (isRecord(raw.preloadMcpServers)) {
    const preload: Record<string, boolean> = {};
    for (const [name, value] of Object.entries(raw.preloadMcpServers)) {
      if (isSafeMcpServerName(name) && value === true) {
        preload[name] = true;
      }
    }
    if (Object.keys(preload).length > 0) {
      out.preloadMcpServers = preload;
    }
  }
  return out;
}

async function readOverridesFile(profileDir: string): Promise<StoredProjectOverridesFile> {
  const raw = await readRegularFile(antigravityProjectOverridesPath(profileDir), {
    maxBytes: MAX_OVERRIDES_BYTES,
    followLink: false,
  });
  if (!raw) return { projects: {} };
  try {
    return parseOverridesFile(JSON.parse(raw.toString("utf8")));
  } catch {
    return { projects: {} };
  }
}

async function writeOverridesFile(
  profileDir: string,
  doc: StoredProjectOverridesFile,
): Promise<void> {
  const target = antigravityProjectOverridesPath(profileDir);
  const existingLstat = await fs.lstat(target).catch(() => null);
  if (existingLstat?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symbolic link: ${target}`);
  }
  await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  if (Buffer.byteLength(payload, "utf8") > MAX_OVERRIDES_BYTES) {
    throw new Error("Antigravity project overrides file exceeded the maximum safe size.");
  }
  const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temp, payload, { mode: 0o600, flag: "wx" });
  try {
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function hasAnyAntigravityProjectOverrides(
  overrides: AntigravityProjectOverrideEntry,
): boolean {
  if (Object.keys(overrides.plugins).length > 0) return true;
  if (Object.keys(overrides.mcpServers).length > 0) return true;
  return ANTIGRAVITY_SKILL_DIRS.some((dir) => Object.keys(overrides.skills[dir]).length > 0);
}

/** Reads per-project plugin, skill, and MCP server overrides for `cwd` (shared across linked git worktrees). */
export async function readAntigravityProjectOverrides(
  profileDir: string,
  cwd: string | undefined,
): Promise<AntigravityProjectOverrideEntry> {
  if (!cwd?.trim()) return EMPTY_OVERRIDES;
  const [file, key] = await Promise.all([
    readOverridesFile(profileDir),
    resolveAntigravityProjectKey(cwd),
  ]);
  const entry = file.projects[key];
  if (!entry) return EMPTY_OVERRIDES;
  return {
    plugins: entry.plugins ?? {},
    skills: {
      "config/skills": entry.skills?.["config/skills"] ?? {},
      "antigravity-cli/skills": entry.skills?.["antigravity-cli/skills"] ?? {},
    },
    mcpServers: entry.mcpServers ?? {},
  };
}

/**
 * Sets or clears a per-project plugin override for `cwd`. Passing `enabled: null`
 * or an `enabled` value matching `defaultEnabled` clears the override so the
 * project inherits the profile's machine-wide default again.
 */
export async function setAntigravityProjectPluginOverride(input: {
  readonly profileDir: string;
  readonly cwd: string;
  readonly pluginId: string;
  readonly enabled: boolean | null;
  readonly defaultEnabled: boolean;
}): Promise<{ readonly effectiveEnabled: boolean }> {
  const dirName = normalizePluginDirName(input.pluginId);
  if (!SAFE_PLUGIN_NAME_PATTERN.test(dirName)) {
    throw new Error(`Invalid Antigravity plugin name: ${input.pluginId}`);
  }
  const projectKey = await resolveAntigravityProjectKey(input.cwd);
  return enqueueOverrideWrite(input.profileDir, async () => {
    const doc = await readOverridesFile(input.profileDir);
    const current: StoredProjectOverrideEntry = doc.projects[projectKey]
      ? {
          ...(doc.projects[projectKey]!.plugins
            ? { plugins: { ...doc.projects[projectKey]!.plugins } }
            : {}),
          ...(doc.projects[projectKey]!.skills
            ? { skills: { ...doc.projects[projectKey]!.skills } }
            : {}),
          ...(doc.projects[projectKey]!.mcpServers
            ? { mcpServers: { ...doc.projects[projectKey]!.mcpServers } }
            : {}),
        }
      : {};
    const nextPlugins: Record<string, boolean> = { ...current.plugins };
    const effectiveEnabled = input.enabled === null ? input.defaultEnabled : input.enabled;
    if (input.enabled === null || input.enabled === input.defaultEnabled) {
      delete nextPlugins[dirName];
    } else {
      nextPlugins[dirName] = input.enabled;
    }
    if (Object.keys(nextPlugins).length > 0) {
      current.plugins = nextPlugins;
    } else {
      delete current.plugins;
    }
    if (current.plugins || current.skills || current.mcpServers) {
      doc.projects[projectKey] = current;
    } else {
      delete doc.projects[projectKey];
    }
    await writeOverridesFile(input.profileDir, doc);
    return { effectiveEnabled };
  });
}

/**
 * Sets or clears a per-project personal skill override for `cwd`. Passing
 * `enabled: null` or an `enabled` value matching `defaultEnabled` clears the
 * override so the project inherits the profile's machine-wide default.
 */
export async function setAntigravityProjectSkillOverride(input: {
  readonly profileDir: string;
  readonly cwd: string;
  readonly skillDir: AntigravitySkillDir;
  readonly skillFolder: string;
  readonly enabled: boolean | null;
  readonly defaultEnabled: boolean;
}): Promise<{ readonly effectiveEnabled: boolean }> {
  if (!SKILL_DIR_SET.has(input.skillDir) || !isSafeEntryName(input.skillFolder)) {
    throw new Error(`Invalid Antigravity skill override target: ${input.skillFolder}`);
  }
  const projectKey = await resolveAntigravityProjectKey(input.cwd);
  return enqueueOverrideWrite(input.profileDir, async () => {
    const doc = await readOverridesFile(input.profileDir);
    const existing = doc.projects[projectKey];
    const nextSkills: Record<string, Record<string, boolean>> = {};
    if (existing?.skills) {
      for (const [dir, map] of Object.entries(existing.skills)) {
        nextSkills[dir] = { ...map };
      }
    }
    const dirMap: Record<string, boolean> = { ...nextSkills[input.skillDir] };
    const effectiveEnabled = input.enabled === null ? input.defaultEnabled : input.enabled;
    if (input.enabled === null || input.enabled === input.defaultEnabled) {
      delete dirMap[input.skillFolder];
    } else {
      dirMap[input.skillFolder] = input.enabled;
    }
    if (Object.keys(dirMap).length > 0) {
      nextSkills[input.skillDir] = dirMap;
    } else {
      delete nextSkills[input.skillDir];
    }
    const nextEntry: StoredProjectOverrideEntry = {
      ...(existing?.plugins ? { plugins: { ...existing.plugins } } : {}),
      ...(Object.keys(nextSkills).length > 0 ? { skills: nextSkills } : {}),
      ...(existing?.mcpServers ? { mcpServers: { ...existing.mcpServers } } : {}),
    };
    if (nextEntry.plugins || nextEntry.skills || nextEntry.mcpServers) {
      doc.projects[projectKey] = nextEntry;
    } else {
      delete doc.projects[projectKey];
    }
    await writeOverridesFile(input.profileDir, doc);
    return { effectiveEnabled };
  });
}

/**
 * Sets or clears a per-project MCP server override for `cwd`. Passing
 * `enabled: null` or an `enabled` value matching `defaultEnabled` clears the
 * override so the project inherits the profile's machine-wide default.
 */
export async function setAntigravityProjectMcpServerOverride(input: {
  readonly profileDir: string;
  readonly cwd: string;
  readonly serverName: string;
  readonly enabled: boolean | null;
  readonly defaultEnabled: boolean;
}): Promise<{ readonly effectiveEnabled: boolean }> {
  const serverName = input.serverName.trim();
  if (!isSafeMcpServerName(serverName)) {
    throw new Error(`Invalid Antigravity MCP server name: ${input.serverName}`);
  }
  const projectKey = await resolveAntigravityProjectKey(input.cwd);
  return enqueueOverrideWrite(input.profileDir, async () => {
    const doc = await readOverridesFile(input.profileDir);
    const existing = doc.projects[projectKey];
    const nextMcpServers: Record<string, boolean> = { ...existing?.mcpServers };
    const effectiveEnabled = input.enabled === null ? input.defaultEnabled : input.enabled;
    if (input.enabled === null || input.enabled === input.defaultEnabled) {
      delete nextMcpServers[serverName];
    } else {
      nextMcpServers[serverName] = input.enabled;
    }
    const nextEntry: StoredProjectOverrideEntry = {
      ...(existing?.plugins ? { plugins: { ...existing.plugins } } : {}),
      ...(existing?.skills ? { skills: { ...existing.skills } } : {}),
      ...(Object.keys(nextMcpServers).length > 0 ? { mcpServers: nextMcpServers } : {}),
    };
    if (nextEntry.plugins || nextEntry.skills || nextEntry.mcpServers) {
      doc.projects[projectKey] = nextEntry;
    } else {
      delete doc.projects[projectKey];
    }
    await writeOverridesFile(input.profileDir, doc);
    return { effectiveEnabled };
  });
}

/** Reads the set of user-managed MCP server names opted into Turn-1 ACP preloading. */
export async function readAntigravityPreloadMcpServers(
  profileDir: string,
): Promise<ReadonlySet<string>> {
  const doc = await readOverridesFile(profileDir);
  if (!doc.preloadMcpServers) return new Set();
  const names = new Set<string>();
  for (const [name, enabled] of Object.entries(doc.preloadMcpServers)) {
    if (enabled === true) names.add(name);
  }
  return names;
}

/** Sets or clears profile-wide Turn-1 ACP preloading for a user-managed MCP server. */
export async function setAntigravityPreloadMcpServer(input: {
  readonly profileDir: string;
  readonly serverName: string;
  readonly loadBeforeFirstTurn: boolean;
}): Promise<{ readonly serverName: string; readonly loadBeforeFirstTurn: boolean }> {
  const serverName = input.serverName.trim();
  if (!isSafeMcpServerName(serverName)) {
    throw new Error(`Invalid Antigravity MCP server name: ${input.serverName}`);
  }
  return enqueueOverrideWrite(input.profileDir, async () => {
    const doc = await readOverridesFile(input.profileDir);
    const nextPreload: Record<string, boolean> = { ...doc.preloadMcpServers };
    const hadKey = Object.prototype.hasOwnProperty.call(nextPreload, serverName);
    if (input.loadBeforeFirstTurn) {
      nextPreload[serverName] = true;
    } else {
      delete nextPreload[serverName];
    }
    if (Object.keys(nextPreload).length > 0) {
      doc.preloadMcpServers = nextPreload;
    } else {
      delete doc.preloadMcpServers;
    }
    if (input.loadBeforeFirstTurn || hadKey) {
      await writeOverridesFile(input.profileDir, doc);
    }
    return { serverName, loadBeforeFirstTurn: input.loadBeforeFirstTurn };
  });
}

/**
 * Removes or renames per-project MCP server override keys and Turn-1 preload
 * flags across the profile after a server is removed, renamed, or retargeted.
 */
export async function cleanupAntigravityProjectMcpServerOverrides(input: {
  readonly profileDir: string;
  readonly serverName: string;
  readonly renameTo?: string | undefined;
  readonly clearPreload?: boolean | undefined;
}): Promise<void> {
  const serverName = input.serverName.trim();
  const renameTo = input.renameTo?.trim();
  if (!isSafeMcpServerName(serverName)) return;
  if (renameTo !== undefined && !isSafeMcpServerName(renameTo)) return;
  await enqueueOverrideWrite(input.profileDir, async () => {
    const doc = await readOverridesFile(input.profileDir);
    let changed = false;
    for (const [projectKey, entry] of Object.entries(doc.projects)) {
      if (!entry.mcpServers) continue;
      if (!Object.prototype.hasOwnProperty.call(entry.mcpServers, serverName)) continue;
      const value = entry.mcpServers[serverName]!;
      const nextMcpServers: Record<string, boolean> = { ...entry.mcpServers };
      delete nextMcpServers[serverName];
      if (renameTo && renameTo !== serverName) {
        nextMcpServers[renameTo] = value;
      }
      changed = true;
      const nextEntry: StoredProjectOverrideEntry = {
        ...(entry.plugins ? { plugins: { ...entry.plugins } } : {}),
        ...(entry.skills ? { skills: { ...entry.skills } } : {}),
        ...(Object.keys(nextMcpServers).length > 0 ? { mcpServers: nextMcpServers } : {}),
      };
      if (nextEntry.plugins || nextEntry.skills || nextEntry.mcpServers) {
        doc.projects[projectKey] = nextEntry;
      } else {
        delete doc.projects[projectKey];
      }
    }
    if (
      doc.preloadMcpServers &&
      Object.prototype.hasOwnProperty.call(doc.preloadMcpServers, serverName)
    ) {
      const nextPreload: Record<string, boolean> = { ...doc.preloadMcpServers };
      delete nextPreload[serverName];
      if (renameTo && renameTo !== serverName && input.clearPreload !== true) {
        nextPreload[renameTo] = true;
      }
      if (Object.keys(nextPreload).length > 0) {
        doc.preloadMcpServers = nextPreload;
      } else {
        delete doc.preloadMcpServers;
      }
      changed = true;
    }
    if (changed) {
      await writeOverridesFile(input.profileDir, doc);
    }
  });
}

async function linkOrCopyEntry(input: {
  readonly source: string;
  readonly destination: string;
  readonly platform: NodeJS.Platform;
}): Promise<void> {
  const stat = await fs.stat(input.source).catch(() => null);
  if (!stat) return;
  if (stat.isDirectory()) {
    const target = await fs.realpath(input.source).catch(() => input.source);
    await fs.symlink(target, input.destination, input.platform === "win32" ? "junction" : "dir");
    return;
  }
  if (stat.isFile()) {
    if (input.platform === "win32") {
      await fs.copyFile(input.source, input.destination);
    } else {
      const target = await fs.realpath(input.source).catch(() => input.source);
      await fs.symlink(target, input.destination, "file");
    }
  }
}

async function materializeFilteredSkillDir(input: {
  readonly profileSkillDir: string;
  readonly userSkillDir: string | undefined;
  readonly destinationDir: string;
  readonly overrides: Readonly<Record<string, boolean>>;
  readonly platform: NodeJS.Platform;
}): Promise<void> {
  await fs.mkdir(input.destinationDir, { recursive: true, mode: 0o700 });
  const candidates = new Map<string, string>();
  const profileEntries = await fs.readdir(input.profileSkillDir).catch(() => []);
  for (const name of profileEntries) {
    if (!isSafeEntryName(name) || name.startsWith(".")) continue;
    if (input.overrides[name] === false) continue;
    candidates.set(name, join(input.profileSkillDir, name));
  }
  // If a skill was disabled globally in the profile but explicitly enabled for
  // this project, link it back from the user's source folder.
  if (input.userSkillDir) {
    for (const [name, enabled] of Object.entries(input.overrides)) {
      if (enabled !== true || candidates.has(name) || !isSafeEntryName(name)) continue;
      const sourcePath = join(input.userSkillDir, name);
      const stat = await fs.stat(sourcePath).catch(() => null);
      if (stat?.isDirectory()) {
        candidates.set(name, sourcePath);
      }
    }
  }
  for (const [name, source] of candidates) {
    await linkOrCopyEntry({
      source,
      destination: join(input.destinationDir, name),
      platform: input.platform,
    });
  }
}

/**
 * Strips a UTF-8 BOM, JSONC comments (`//` and `/* ... *\/`), and trailing commas
 * outside JSON string literals so configs written by Antigravity or users parse cleanly.
 */
export function stripJsoncAndBom(raw: string): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let withoutComments = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    withoutComments += ch;
    i += 1;
  }

  // Strip trailing commas before `}` or `]` outside strings.
  let out = "";
  inString = false;
  escaped = false;
  for (let idx = 0; idx < withoutComments.length; idx += 1) {
    const ch = withoutComments[idx]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let lookahead = idx + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead]!)) {
        lookahead += 1;
      }
      if (withoutComments[lookahead] === "}" || withoutComments[lookahead] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function parseJsoncObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripJsoncAndBom(raw).trim();
  if (cleaned.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(cleaned);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readProfileConfigDoc(profileDir: string): Promise<Record<string, unknown>> {
  const configPath = join(profileDir, "config", "config.json");
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(configPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    throw error;
  }
  if (!stat.isFile()) {
    throw new Error(`${configPath} is not a regular file.`);
  }
  const raw = await readRegularFile(configPath, {
    maxBytes: 2 * 1024 * 1024,
    followLink: true,
  });
  if (raw === undefined) {
    throw new Error(`Could not read ${configPath}.`);
  }
  const parsed = parseJsoncObject(raw.toString("utf8"));
  if (!parsed) {
    throw new Error(`${configPath} contains invalid JSON.`);
  }
  return parsed;
}

async function readProfileMcpConfigDoc(
  profileDir: string,
): Promise<Record<string, unknown> | null> {
  const configPath = join(profileDir, "config", "mcp_config.json");
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(configPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  if (!stat.isFile()) {
    throw new Error(`${configPath} is not a regular file.`);
  }
  const raw = await readRegularFile(configPath, {
    maxBytes: 2 * 1024 * 1024,
    followLink: true,
  });
  if (raw === undefined) {
    throw new Error(`Could not read ${configPath}.`);
  }
  const parsed = parseJsoncObject(raw.toString("utf8"));
  if (!parsed) {
    throw new Error(`${configPath} contains invalid JSON.`);
  }
  return parsed;
}

/**
 * Materializes an ephemeral `GEMINI_HOME` overlay inside `targetDir` when `cwd`
 * has per-project Antigravity overrides, or returns `profileDir` unchanged when
 * there are none. `antigravity-acp` is linked directly to the real profile so
 * sign-in, conversations, brain, swarms, and MCP caches never diverge.
 */
export async function materializeAntigravityProjectOverlay(input: {
  readonly profileDir: string;
  readonly cwd: string;
  readonly targetDir: string;
  readonly userHome?: string | undefined;
  readonly platform: NodeJS.Platform;
  /**
   * User MCP server names disabled inside the overlay's `config/mcp_config.json`
   * for this session (e.g. servers preloaded synchronously over ACP session setup
   * so Antigravity does not spawn duplicate background copies, or unauthenticated
   * `mcp-remote` servers so session startup never pops unsolicited OAuth tabs).
   */
  readonly disableMcpServers?: ReadonlySet<string> | undefined;
  /**
   * Per-server `env` key overrides applied inside the overlay's `config/mcp_config.json`
   * (e.g. ensuring `MCP_REMOTE_CONFIG_DIR` points at this profile's OAuth auth dir).
   */
  readonly mcpServerEnvOverrides?:
    | Readonly<Record<string, Readonly<Record<string, string>>>>
    | undefined;
  /**
   * Pre-validated snapshot of `<profileDir>/config/mcp_config.json` to materialize into the
   * overlay instead of re-reading disk, eliminating races with concurrent URL edits.
   */
  readonly baseMcpConfigSnapshot?: Record<string, unknown> | null | undefined;
  /**
   * Materializes the overlay even when no overrides differ from base, pinning `config/mcp_config.json`
   * to `baseMcpConfigSnapshot` for this session.
   */
  readonly forceMcpConfigOverlay?: boolean | undefined;
  /**
   * Disables all account-configured MCP servers in the overlay by writing an
   * empty `{ "mcpServers": {} }` `config/mcp_config.json`, while keeping
   * `config/plugins` intact so Antigravity does not prune `plugin_data/`.
   */
  readonly disableAllMcpServers?: boolean | undefined;
  /**
   * Optional per-server transform applied to each entry in the overlay's `config/mcp_config.json`
   * after overrides, env patches, and disable flags have been merged (e.g. wrapping stdio entries
   * with the MCP elicitation proxy).
   */
  readonly transformMcpServerEntry?: (
    serverName: string,
    entry: Record<string, unknown>,
  ) => Record<string, unknown>;
}): Promise<string> {
  const overrides = await readAntigravityProjectOverrides(input.profileDir, input.cwd);
  const hasDisableAllMcpServers = input.disableAllMcpServers === true;
  const hasDisableMcpServers =
    input.disableMcpServers !== undefined && input.disableMcpServers.size > 0;
  const hasMcpEnvOverrides =
    input.mcpServerEnvOverrides !== undefined &&
    Object.keys(input.mcpServerEnvOverrides).length > 0;
  const hasForcedMcpOverlay =
    input.forceMcpConfigOverlay === true && input.baseMcpConfigSnapshot != null;
  if (
    !hasAnyAntigravityProjectOverrides(overrides) &&
    !hasDisableAllMcpServers &&
    !hasDisableMcpServers &&
    !hasMcpEnvOverrides &&
    !hasForcedMcpOverlay
  ) {
    return input.profileDir;
  }

  const userGeminiDir = input.userHome ? antigravityUserGeminiDir(input.userHome) : undefined;
  await fs.mkdir(input.targetDir, { recursive: true, mode: 0o700 });

  // 1. Always link `antigravity-acp` straight to the real profile (create it
  //    first if missing so sign-in/brain/swarms write directly into profileDir).
  //    Overlay sessions also pass a relative `--app-data-dir` to `realAppDataDir`
  //    so `agy acp` records permanent profile paths instead of ephemeral
  //    `agy-tmp` paths. Keeping this link preserves cross-drive Windows
  //    fallbacks and tools that read `$GEMINI_HOME/antigravity-acp` directly.
  const realAppDataDir = join(input.profileDir, ANTIGRAVITY_APP_DATA_DIR);
  await fs.mkdir(realAppDataDir, { recursive: true, mode: 0o700 });
  await linkOrCopyEntry({
    source: realAppDataDir,
    destination: join(input.targetDir, ANTIGRAVITY_APP_DATA_DIR),
    platform: input.platform,
  });

  // 2. Link top-level entries from `profileDir` other than `config`,
  //    `antigravity-acp`, and (when overridden) `antigravity-cli`.
  const hasCliSkillOverrides = Object.keys(overrides.skills["antigravity-cli/skills"]).length > 0;
  const topEntries = await fs.readdir(input.profileDir).catch(() => []);
  for (const name of topEntries) {
    if (name === "config" || name === ANTIGRAVITY_APP_DATA_DIR) continue;
    if (name === "antigravity-cli" && hasCliSkillOverrides) continue;
    await linkOrCopyEntry({
      source: join(input.profileDir, name),
      destination: join(input.targetDir, name),
      platform: input.platform,
    });
  }

  // 3. Materialize `config/` with merged `config.json`, optional merged
  //    `mcp_config.json`, and optional filtered `skills/`.
  const overlayConfigDir = join(input.targetDir, "config");
  await fs.mkdir(overlayConfigDir, { recursive: true, mode: 0o700 });
  const hasConfigSkillOverrides = Object.keys(overrides.skills["config/skills"]).length > 0;
  const hasMcpServerOverrides =
    hasDisableAllMcpServers ||
    Object.keys(overrides.mcpServers).length > 0 ||
    hasDisableMcpServers ||
    hasMcpEnvOverrides ||
    hasForcedMcpOverlay;
  const profileConfigDir = join(input.profileDir, "config");
  const configEntries = await fs.readdir(profileConfigDir).catch(() => []);
  for (const name of configEntries) {
    if (name === "config.json") continue;
    if (name === "mcp_config.json" && hasMcpServerOverrides) continue;
    if (name === "skills" && hasConfigSkillOverrides) continue;
    await linkOrCopyEntry({
      source: join(profileConfigDir, name),
      destination: join(overlayConfigDir, name),
      platform: input.platform,
    });
  }

  const baseConfig = await readProfileConfigDoc(input.profileDir);
  const mergedPlugins: Record<string, unknown> = isRecord(baseConfig.plugins)
    ? { ...baseConfig.plugins }
    : {};
  for (const [pluginName, enabled] of Object.entries(overrides.plugins)) {
    const existing = isRecord(mergedPlugins[pluginName]) ? { ...mergedPlugins[pluginName] } : {};
    mergedPlugins[pluginName] = { ...existing, enabled };
  }
  const mergedConfig: Record<string, unknown> = {
    ...baseConfig,
    ...(Object.keys(mergedPlugins).length > 0 ? { plugins: mergedPlugins } : {}),
  };
  await fs.writeFile(
    join(overlayConfigDir, "config.json"),
    `${JSON.stringify(mergedConfig, null, 2)}\n`,
    { mode: 0o600 },
  );

  if (hasDisableAllMcpServers) {
    await fs.writeFile(
      join(overlayConfigDir, "mcp_config.json"),
      `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`,
      { mode: 0o600 },
    );
  } else if (hasMcpServerOverrides) {
    const baseMcpConfig =
      input.baseMcpConfigSnapshot !== undefined
        ? input.baseMcpConfigSnapshot
        : await readProfileMcpConfigDoc(input.profileDir);
    if (baseMcpConfig !== null) {
      const mergedMcpServers: Record<string, unknown> = isRecord(baseMcpConfig.mcpServers)
        ? { ...baseMcpConfig.mcpServers }
        : {};
      for (const [serverName, enabled] of Object.entries(overrides.mcpServers)) {
        if (!Object.prototype.hasOwnProperty.call(mergedMcpServers, serverName)) continue;
        const existing = mergedMcpServers[serverName];
        if (!isRecord(existing)) continue;
        mergedMcpServers[serverName] = { ...existing, disabled: !enabled };
      }
      if (input.mcpServerEnvOverrides) {
        for (const key of Object.keys(mergedMcpServers)) {
          const envPatch =
            (Object.prototype.hasOwnProperty.call(input.mcpServerEnvOverrides, key)
              ? input.mcpServerEnvOverrides[key]
              : undefined) ??
            (Object.prototype.hasOwnProperty.call(input.mcpServerEnvOverrides, key.trim())
              ? input.mcpServerEnvOverrides[key.trim()]
              : undefined);
          if (!envPatch) continue;
          const existing = mergedMcpServers[key];
          if (!isRecord(existing)) continue;
          const existingEnv = isRecord(existing.env) ? existing.env : {};
          mergedMcpServers[key] = { ...existing, env: { ...existingEnv, ...envPatch } };
        }
      }
      if (input.disableMcpServers) {
        for (const key of Object.keys(mergedMcpServers)) {
          if (!input.disableMcpServers.has(key) && !input.disableMcpServers.has(key.trim())) {
            continue;
          }
          const existing = mergedMcpServers[key];
          if (!isRecord(existing)) continue;
          mergedMcpServers[key] = { ...existing, disabled: true };
        }
      }
      if (input.transformMcpServerEntry) {
        for (const key of Object.keys(mergedMcpServers)) {
          const existing = mergedMcpServers[key];
          if (!isRecord(existing)) continue;
          mergedMcpServers[key] = input.transformMcpServerEntry(key, existing);
        }
      }
      const mergedMcpConfig: Record<string, unknown> = {
        ...baseMcpConfig,
        ...(isRecord(baseMcpConfig.mcpServers) ? { mcpServers: mergedMcpServers } : {}),
      };
      await fs.writeFile(
        join(overlayConfigDir, "mcp_config.json"),
        `${JSON.stringify(mergedMcpConfig, null, 2)}\n`,
        { mode: 0o600 },
      );
    }
  }

  if (hasConfigSkillOverrides) {
    await materializeFilteredSkillDir({
      profileSkillDir: join(profileConfigDir, "skills"),
      userSkillDir: userGeminiDir ? join(userGeminiDir, "config", "skills") : undefined,
      destinationDir: join(overlayConfigDir, "skills"),
      overrides: overrides.skills["config/skills"],
      platform: input.platform,
    });
  }

  if (hasCliSkillOverrides) {
    const profileCliDir = join(input.profileDir, "antigravity-cli");
    const overlayCliDir = join(input.targetDir, "antigravity-cli");
    await fs.mkdir(overlayCliDir, { recursive: true, mode: 0o700 });
    const cliEntries = await fs.readdir(profileCliDir).catch(() => []);
    for (const name of cliEntries) {
      if (name === "skills") continue;
      await linkOrCopyEntry({
        source: join(profileCliDir, name),
        destination: join(overlayCliDir, name),
        platform: input.platform,
      });
    }
    await materializeFilteredSkillDir({
      profileSkillDir: join(profileCliDir, "skills"),
      userSkillDir: userGeminiDir ? join(userGeminiDir, "antigravity-cli", "skills") : undefined,
      destinationDir: join(overlayCliDir, "skills"),
      overrides: overrides.skills["antigravity-cli/skills"],
      platform: input.platform,
    });
  }

  return input.targetDir;
}
