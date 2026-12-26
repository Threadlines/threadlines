// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import * as NodeFs from "node:fs/promises";
import { homedir } from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import {
  validateWorktreesDirectory,
  type WorktreesDirectoryPlatform,
} from "@threadlines/shared/git";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";

/**
 * Per-worktree ownership file written inside Git's own per-worktree admin
 * directory (`<git-common-dir>/worktrees/<name>/threadlines-origin.json`).
 *
 * Lives completely outside the working tree so it never dirties `git status`,
 * never alters `.gitignore` or `extensions.worktreeConfig`, survives custom
 * directory changes, and stays readable even if the checkout folder itself is
 * deleted out of band.
 */
export const WORKTREE_ORIGIN_FILENAME = "threadlines-origin.json";

export interface WorktreeOriginMarker {
  readonly managedBy: "threadlines";
  readonly version: 1;
  readonly createdAt: string;
  /** Whether `.worktreeinclude` gitignored files were allowed for this worktree. */
  readonly copyWorktreeInclude: boolean;
  /**
   * Filesystem identity (`dev:ino:birthtimeMs`) of the worktree folder when
   * Threadlines created it, used to distinguish a half-deleted checkout from
   * an unrelated replacement folder placed at the same path later.
   */
  readonly folderIdentity?: string;
}

/**
 * Computes a stable filesystem identity (`dev:ino:birthtimeMs`) for a folder
 * so half-deleted leftovers can be distinguished from replacement folders.
 */
export async function readWorktreeFolderIdentity(folderPath: string): Promise<string | null> {
  try {
    // Use `{ bigint: true }` so birthtime matches Effect's NodeFileSystem.stat
    // (which truncates nanoseconds via bigint division rather than float rounding).
    const info = await NodeFs.stat(folderPath, { bigint: true });
    const birthMs =
      info.birthtime instanceof Date && Number.isFinite(info.birthtime.getTime())
        ? String(info.birthtime.getTime())
        : "";
    return `${info.dev}:${info.ino}:${birthMs}`;
  } catch {
    return null;
  }
}

/**
 * Whether two recorded identities (`dev:ino:birthtimeMs`) are the same folder.
 * macOS numbers its volumes again at every restart, so the device can differ
 * for a folder that never moved. The inode and birth time settle it. Without a
 * birth time only an exact match counts, because inodes get reused.
 */
export function isSameFolderIdentity(
  recorded: string | null | undefined,
  current: string | null | undefined,
): boolean {
  if (!recorded || !current) return false;
  if (recorded === current) return true;
  const [, recordedInode, recordedBirth] = recorded.split(":");
  const [, currentInode, currentBirth] = current.split(":");
  return (
    recordedInode === currentInode && recordedBirth === currentBirth && Number(recordedBirth) > 0
  );
}

export interface ManagedWorktreeAdminEntry {
  readonly worktreePath: string;
  readonly realWorktreePath: string;
  readonly adminDir: string;
  readonly origin: WorktreeOriginMarker | null;
}

export function serverWorktreesDirectoryPlatform(): WorktreesDirectoryPlatform {
  return process.platform === "win32" ? "windows" : "posix";
}

function expandTildePath(raw: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const rest = trimmed.slice(2).replaceAll("\\", NodePath.sep).replaceAll("/", NodePath.sep);
    return NodePath.resolve(homeDir, rest);
  }
  return NodePath.resolve(trimmed);
}

/**
 * Validate a configured `worktreesDirectory` against this server's OS path
 * rules and return a user-facing error message when invalid, or `null` when
 * blank or valid.
 */
export function validateServerWorktreesDirectory(
  raw: string | null | undefined,
  options?: {
    readonly platform?: WorktreesDirectoryPlatform;
    readonly homeDir?: string;
  },
): string | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  const platform = options?.platform ?? serverWorktreesDirectoryPlatform();
  const baseError = validateWorktreesDirectory(trimmed, platform);
  if (baseError !== null) {
    return baseError;
  }
  const homeDir = options?.homeDir ?? homedir();
  const expanded = expandTildePath(trimmed, homeDir);
  if (!NodePath.isAbsolute(expanded)) {
    return "Worktrees directory must resolve to an absolute path on this server.";
  }
  if (NodePath.dirname(expanded) === expanded) {
    return "Choose a subfolder rather than a filesystem root.";
  }
  if (areFilesystemPathsEqual(expanded, homeDir)) {
    return "Choose a subfolder inside your home directory, such as ~/worktrees.";
  }
  return null;
}

/**
 * Resolve the active base directory where new Threadlines-managed worktrees
 * are created. Falls back to `defaultWorktreesDir` when blank or invalid.
 */
export function resolveActiveWorktreesDir(
  defaultWorktreesDir: string,
  configuredWorktreesDirectory: string | null | undefined,
  options?: {
    readonly platform?: WorktreesDirectoryPlatform;
    readonly homeDir?: string;
  },
): string {
  const trimmed = configuredWorktreesDirectory?.trim() ?? "";
  if (trimmed.length === 0) {
    return defaultWorktreesDir;
  }
  if (validateServerWorktreesDirectory(trimmed, options) !== null) {
    return defaultWorktreesDir;
  }
  const homeDir = options?.homeDir ?? homedir();
  return expandTildePath(trimmed, homeDir);
}

function parseWorktreeOriginMarker(raw: string): WorktreeOriginMarker | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const candidate = parsed as Record<string, unknown>;
    if (candidate.managedBy !== "threadlines" || candidate.version !== 1) {
      return null;
    }
    return {
      managedBy: "threadlines",
      version: 1,
      createdAt:
        typeof candidate.createdAt === "string" && candidate.createdAt.length > 0
          ? candidate.createdAt
          : "",
      copyWorktreeInclude: candidate.copyWorktreeInclude === true,
      ...(typeof candidate.folderIdentity === "string" && candidate.folderIdentity.length > 0
        ? { folderIdentity: candidate.folderIdentity }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Read `<worktreePath>/.git` (`gitdir: <path>`) to locate a linked worktree's
 * per-worktree admin directory without spawning `git`. Returns `null` for the
 * main checkout (where `.git` is a directory) or when the folder is missing.
 */
export async function resolveLinkedWorktreeAdminDir(worktreePath: string): Promise<string | null> {
  try {
    const dotGitPath = NodePath.join(worktreePath, ".git");
    const stat = await NodeFs.lstat(dotGitPath);
    if (!stat.isFile()) {
      return null;
    }
    const content = await NodeFs.readFile(dotGitPath, "utf8");
    const match = /^gitdir:\s*(.+)$/mu.exec(content.trim());
    const rawGitDir = match?.[1]?.trim();
    if (!rawGitDir) {
      return null;
    }
    const resolved = NodePath.isAbsolute(rawGitDir)
      ? rawGitDir
      : NodePath.resolve(worktreePath, rawGitDir);
    return NodePath.normalize(resolved);
  } catch {
    return null;
  }
}

/**
 * Write `threadlines-origin.json` inside a linked worktree's per-worktree admin
 * directory. Refuses to write into `gitCommonDir` so the main repository `.git`
 * directory is never stamped.
 */
export const writeWorktreeOriginMarker = (input: {
  readonly worktreePath: string;
  readonly copyWorktreeInclude: boolean;
  readonly gitDir?: string | null;
  readonly gitCommonDir?: string | null;
  /** When the folder was made, for one that already existed. Defaults to now. */
  readonly createdAt?: string;
}): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const adminDir = input.gitDir ?? (await resolveLinkedWorktreeAdminDir(input.worktreePath));
    if (!adminDir) {
      return false;
    }
    const realAdminDir = await NodeFs.realpath(adminDir).catch(() => adminDir);
    if (input.gitCommonDir) {
      const realCommonDir = await NodeFs.realpath(input.gitCommonDir).catch(
        () => input.gitCommonDir!,
      );
      if (areFilesystemPathsEqual(realAdminDir, realCommonDir)) {
        return false;
      }
    }
    const folderIdentity = await readWorktreeFolderIdentity(input.worktreePath);
    const marker: WorktreeOriginMarker = {
      managedBy: "threadlines",
      version: 1,
      createdAt: input.createdAt ?? new Date().toISOString(),
      copyWorktreeInclude: input.copyWorktreeInclude,
      ...(folderIdentity !== null ? { folderIdentity } : {}),
    };
    const markerPath = NodePath.join(realAdminDir, WORKTREE_ORIGIN_FILENAME);
    try {
      await NodeFs.writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  });

export const readWorktreeOriginMarker = (
  worktreePath: string,
): Effect.Effect<WorktreeOriginMarker | null> =>
  Effect.promise(async () => {
    const adminDir = await resolveLinkedWorktreeAdminDir(worktreePath);
    if (!adminDir) {
      return null;
    }
    try {
      const raw = await NodeFs.readFile(NodePath.join(adminDir, WORKTREE_ORIGIN_FILENAME), "utf8");
      return parseWorktreeOriginMarker(raw);
    } catch {
      return null;
    }
  });

/** Admin directories read at once; each is a few small files. */
const WORKTREE_ADMIN_READ_CONCURRENCY = 32;

async function readWorktreeAdminEntry(adminDir: string): Promise<ManagedWorktreeAdminEntry | null> {
  let gitdirContent: string;
  try {
    gitdirContent = (await NodeFs.readFile(NodePath.join(adminDir, "gitdir"), "utf8")).trim();
  } catch {
    return null;
  }
  if (!gitdirContent) {
    return null;
  }
  const dotGitPath = NodePath.isAbsolute(gitdirContent)
    ? gitdirContent
    : NodePath.resolve(adminDir, gitdirContent);
  const worktreePath = NodePath.dirname(dotGitPath);
  const [realWorktreePath, origin] = await Promise.all([
    NodeFs.realpath(worktreePath).catch(() => worktreePath),
    NodeFs.readFile(NodePath.join(adminDir, WORKTREE_ORIGIN_FILENAME), "utf8").then(
      parseWorktreeOriginMarker,
      () => null,
    ),
  ]);
  return { worktreePath, realWorktreePath, adminDir, origin };
}

/**
 * Scan `<gitCommonDir>/worktrees/<name>` once to map every registered linked
 * worktree (including folders deleted out of band) to its per-worktree admin
 * directory and optional `threadlines-origin.json` marker.
 *
 * Reads many at once: every file read waits for a turn of the event loop, so on
 * a busy server a few hundred worktrees one after another took 20 seconds.
 */
export const loadWorktreeAdminEntries = (
  gitCommonDir: string,
): Effect.Effect<ReadonlyArray<ManagedWorktreeAdminEntry>> => {
  const worktreesAdminRoot = NodePath.join(gitCommonDir, "worktrees");
  return Effect.promise(() =>
    NodeFs.readdir(worktreesAdminRoot).catch((): Array<string> => []),
  ).pipe(
    Effect.flatMap(
      Effect.forEach(
        (name) =>
          Effect.promise(() => readWorktreeAdminEntry(NodePath.join(worktreesAdminRoot, name))),
        { concurrency: WORKTREE_ADMIN_READ_CONCURRENCY },
      ),
    ),
    Effect.map((entries) => entries.filter((entry) => entry !== null)),
  );
};

export function findWorktreeAdminEntry(
  entries: ReadonlyArray<ManagedWorktreeAdminEntry>,
  worktreePath: string,
  realWorktreePath?: string,
): ManagedWorktreeAdminEntry | undefined {
  return entries.find(
    (entry) =>
      areFilesystemPathsEqual(entry.worktreePath, worktreePath) ||
      areFilesystemPathsEqual(entry.realWorktreePath, worktreePath) ||
      (realWorktreePath !== undefined &&
        (areFilesystemPathsEqual(entry.worktreePath, realWorktreePath) ||
          areFilesystemPathsEqual(entry.realWorktreePath, realWorktreePath))),
  );
}

/**
 * Local-only provenance file stored in `<gitCommonDir>/threadlines-snapshots-meta.json`.
 * Because `git fetch`/`git pull` only transfer Git objects and refs, never files
 * inside `.git/`, only snapshots created locally on this machine appear here.
 * Restore refuses to trust commit-trailer paths or `.worktreeinclude` flags for
 * any commit absent from this file.
 */
const LOCAL_SNAPSHOT_META_FILENAME = "threadlines-snapshots-meta.json";

export interface LocalWorktreeSnapshotMeta {
  readonly worktreePath: string;
  readonly copyWorktreeInclude: boolean;
}

export type LocalWorktreeSnapshotMetaMap = Readonly<Record<string, LocalWorktreeSnapshotMeta>>;

function parseLocalSnapshotMetaMap(raw: string): Record<string, LocalWorktreeSnapshotMeta> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, LocalWorktreeSnapshotMeta> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        continue;
      }
      const record = value as Record<string, unknown>;
      if (typeof record.worktreePath !== "string" || record.worktreePath.length === 0) {
        continue;
      }
      result[key.toLowerCase()] = {
        worktreePath: record.worktreePath,
        copyWorktreeInclude: record.copyWorktreeInclude === true,
      };
    }
    return result;
  } catch {
    return {};
  }
}

export const readLocalWorktreeSnapshotMeta = (
  gitCommonDir: string,
): Effect.Effect<LocalWorktreeSnapshotMetaMap> =>
  Effect.promise(async () => {
    try {
      const raw = await NodeFs.readFile(
        NodePath.join(gitCommonDir, LOCAL_SNAPSHOT_META_FILENAME),
        "utf8",
      );
      return parseLocalSnapshotMetaMap(raw);
    } catch {
      return {};
    }
  });

async function writeLocalSnapshotMetaAtomically(
  gitCommonDir: string,
  map: Record<string, LocalWorktreeSnapshotMeta>,
): Promise<void> {
  const targetPath = NodePath.join(gitCommonDir, LOCAL_SNAPSHOT_META_FILENAME);
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await NodeFs.writeFile(tempPath, `${JSON.stringify(map, null, 2)}\n`, "utf8");
    const maxAttempts = process.platform === "win32" ? 10 : 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await NodeFs.rename(tempPath, targetPath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        const retryable = code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (!retryable || attempt >= maxAttempts) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } catch {
    await NodeFs.rm(tempPath, { force: true, maxRetries: 6, retryDelay: 30 }).catch(
      () => undefined,
    );
  }
}

export const recordLocalWorktreeSnapshotMeta = (
  gitCommonDir: string,
  commitSha: string,
  meta: LocalWorktreeSnapshotMeta,
): Effect.Effect<void> =>
  Effect.promise(async () => {
    const targetPath = NodePath.join(gitCommonDir, LOCAL_SNAPSHOT_META_FILENAME);
    const existing = await NodeFs.readFile(targetPath, "utf8")
      .then(parseLocalSnapshotMetaMap)
      .catch(() => ({}) as Record<string, LocalWorktreeSnapshotMeta>);
    existing[commitSha.toLowerCase()] = {
      worktreePath: meta.worktreePath,
      copyWorktreeInclude: meta.copyWorktreeInclude,
    };
    await writeLocalSnapshotMetaAtomically(gitCommonDir, existing);
  });

export const deleteLocalWorktreeSnapshotMeta = (
  gitCommonDir: string,
  commitSha: string,
): Effect.Effect<void> =>
  Effect.promise(async () => {
    const targetPath = NodePath.join(gitCommonDir, LOCAL_SNAPSHOT_META_FILENAME);
    const existing = await NodeFs.readFile(targetPath, "utf8")
      .then(parseLocalSnapshotMetaMap)
      .catch(() => null);
    if (!existing || !(commitSha.toLowerCase() in existing)) {
      return;
    }
    delete existing[commitSha.toLowerCase()];
    await writeLocalSnapshotMetaAtomically(gitCommonDir, existing);
  });
