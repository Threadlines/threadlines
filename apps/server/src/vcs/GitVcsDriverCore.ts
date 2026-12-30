import { createHash, randomUUID } from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";

import {
  DEFAULT_SERVER_SETTINGS,
  GitCommandError,
  type GitInspectForcePushResult,
  type GitPushNonFastForwardFailure,
  type ServerSettings,
  type VcsCommitDetailsResult,
  type VcsCommitGraphResult,
  type VcsRef,
  type VcsStashEntry,
  type VcsWorkingTreeFileChangeKind,
  type VcsWorktreeStatus,
} from "@threadlines/contracts";
import {
  classifyGitRemoteAuthFailure,
  dedupeRemoteBranchesWithLocalMatches,
  isGitPushNonFastForwardErrorMessage,
  isRefNamed,
  parseCommitWebUrlFromRemoteUrl,
  resolveAutoFeatureBranchName,
  stripGitRemoteCredentials,
  worktreeFolderNameForBranch,
} from "@threadlines/shared/git";
import {
  areFilesystemPathsEqual,
  isFilesystemPathWithin,
  normalizeFilesystemPathForComparison,
} from "@threadlines/shared/path";
import { removeWithWindowsRetry } from "../atomicWrite.ts";
import { compactTraceAttributes } from "@threadlines/shared/observability";
import { decodeJsonResult } from "@threadlines/shared/schemaJson";
import { resolveEffectiveSourceControlSettings } from "@threadlines/shared/serverSettings";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import { checkoutPresence } from "./CheckoutPresence.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeGitFastRefs } from "./gitFastRefs.ts";
import { makeCheckoutProjectResolver } from "./resolveProjectForCheckout.ts";
import {
  canRebuildIgnoredPaths,
  includesPackages,
  removeIgnoredPaths,
} from "./rebuildableIgnoredPaths.ts";
import { findUnselectedInTheWay } from "./revertedFiles.ts";
import { makeScratchIndexes } from "./scratchIndex.ts";
import { resolveGitLaunch, spawnGitWithFallback } from "./gitLaunch.ts";
import { parseGitConfigList, type GitConfigSnapshot } from "./gitConfigSnapshot.ts";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../git/remoteRefs.ts";
import { PlainFs } from "./plainFs.ts";
import { findPackageRoots, type PackageRoot } from "./clearableFolders.ts";
import { holdsMount } from "./removeFolderTree.ts";
import { makeStoredWorktrees } from "./storedWorktrees.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { copyWorktreeIncludeFiles } from "./worktreeInclude.ts";
import {
  deleteLocalWorktreeSnapshotMeta,
  findWorktreeAdminEntry,
  loadWorktreeAdminEntries,
  readLocalWorktreeSnapshotMeta,
  isSameFolderIdentity,
  readWorktreeFolderIdentity,
  readWorktreeOriginMarker,
  recordLocalWorktreeSnapshotMeta,
  resolveActiveWorktreesDir,
  writeWorktreeOriginMarker,
  type LocalWorktreeSnapshotMetaMap,
} from "./worktreeRoots.ts";
import {
  buildWorktreeSnapshotCommitMessage,
  buildWorktreeSnapshotRefName,
  isWorktreeSnapshotRefName,
  parseWorktreeSnapshotCommit,
  toPublicWorktreeSnapshot,
  WORKTREE_SNAPSHOT_REF_PREFIX,
  type ParsedWorktreeSnapshot,
} from "./worktreeSnapshots.ts";
const isGitCommandError = Schema.is(GitCommandError);

const DEFAULT_TIMEOUT_MS = 30_000;
const WINDOWS_NO_LAZY_FETCH: ReadonlyArray<string> =
  process.platform === "win32" ? ["--no-lazy-fetch"] : [];
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES = 12_000;
const RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES = 59_000;
const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.minutes(2);
/** A status read that waited longer than this on a failed fetch reads git again afterwards. */
const STATUS_READS_FETCH_WAIT_LIMIT = Duration.seconds(1);
/**
 * Git refuses to touch the index while another process holds
 * `.git/index.lock`. Our own mutations are serialized per checkout, but a
 * terminal, an editor, or a coding agent working in the same directory is
 * outside that mutex, and even a plain `git status` takes the lock to refresh
 * the index. The lock is normally held for milliseconds, so the failure is a
 * race rather than a real conflict — and surfacing it strands multi-step
 * flows partway through (a pull that already stashed leaves the user's work
 * in the stash). Retry for ~2s before giving up.
 */
const INDEX_LOCK_RETRY_DELAYS = [
  Duration.millis(100),
  Duration.millis(200),
  Duration.millis(400),
  Duration.millis(600),
  Duration.millis(800),
] as const;
// Healthy single-branch fetches have been observed taking up to ~6s on
// Windows (credential helper + network jitter), while large rewritten remotes
// can exceed 15s. Background pollers do not block interactive reads once the
// cache is warm; explicit refreshes surface a bounded failure to the caller.
const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(60);
const STATUS_UPSTREAM_REFRESH_FAILURE_COOLDOWN = Duration.minutes(10);
const STATUS_UPSTREAM_MISSING_OWNER_TTL_MS = 30 * 60 * 1_000;
const STATUS_UPSTREAM_MISSING_SIBLING_TTL_MS = 4 * 60 * 60 * 1_000;
const STATUS_UPSTREAM_RECENT_BRANCH_TTL_MS = 15 * 60 * 1_000;
const STATUS_UPSTREAM_MAX_BATCH_BRANCHES = 24;
const STATUS_UPSTREAM_MAX_BATCH_REFSPEC_CHARS = 8_192;
const STATUS_UPSTREAM_MAX_TRACKED_SCOPES = 128;
const STATUS_UPSTREAM_MAX_TRACKED_BRANCHES_PER_SCOPE = 1_024;
const REMOTE_REFS_REFRESH_INTERVAL = Duration.minutes(2);
const REMOTE_REFS_REFRESH_TIMEOUT = Duration.seconds(60);
const REMOTE_REFS_REFRESH_FAILURE_COOLDOWN = Duration.minutes(10);
const REMOTE_REFS_REFRESH_CACHE_CAPACITY = 2_048;
const LIST_REFS_SNAPSHOT_CACHE_CAPACITY = 64;
const LIST_REFS_SNAPSHOT_CACHE_TTL = Duration.minutes(2);
const LIST_REFS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const LIST_REFS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const GIT_FETCH_NO_WRITE_FETCH_HEAD = "--no-write-fetch-head";
/** Upper bound on the pre-worktree fetch; past it the local branch is used as-is. */
const WORKTREE_BASE_FETCH_TIMEOUT = Duration.seconds(15);
/**
 * How long removeWorktree keeps trying to delete a folder git already
 * unregistered but could not delete because a process still sat in it.
 * Terminal shells exit within a second or two of thread cleanup; five seconds
 * leaves headroom without hanging the caller.
 */
const LEFTOVER_WORKTREE_REMOVE_ATTEMPTS = 20;
const LEFTOVER_WORKTREE_REMOVE_DELAY = Duration.millis(250);
/**
 * How long one `git worktree remove` may run. Deleting installed dependencies
 * on a slow disk or under antivirus scanning takes far longer than an ordinary
 * git command, and a removal killed halfway leaves a half-deleted checkout.
 */
const WORKTREE_REMOVE_TIMEOUT_MS = 5 * 60_000;
/**
 * How long one `git worktree add` may run. Checking out a large repository on
 * Windows NTFS under Defender scanning can easily exceed the 30s default.
 */
const WORKTREE_CREATE_TIMEOUT_MS = 5 * 60_000;
/** Checkouts inspected at once while listing worktree statuses. */
const WORKTREE_STATUS_CONCURRENCY = 4;
/** Folder checks for `git worktree list` entries; each is one cheap stat. */
const WORKTREE_EXISTS_CONCURRENCY = 64;
/**
 * Shipping verdicts kept per (base commit, branch commit) pair. Commit ids pin
 * both histories, so a verdict never goes stale; the cap only bounds memory.
 */
const BRANCH_SHIPPING_CACHE_CAPACITY = 4_096;
/** Diffs larger than this are not fingerprinted; the branch just reads as unshipped. */
const BRANCH_SHIPPING_DIFF_MAX_BYTES = 16 * 1024 * 1024;
/**
 * Above this many characters of file names the base branch's log runs without
 * a path filter, which stays under command-line limits (32K on Windows).
 */
const BRANCH_SHIPPING_MAX_PATHSPEC_CHARS = 8_000;
/**
 * Porcelain `git diff` against the working tree saves a refreshed index when
 * it meets files whose timestamps changed but whose content did not, and
 * GIT_OPTIONAL_LOCKS does not stop it. Status reads diff through this prefix
 * instead; the output is unchanged.
 */
const DIFF_WITHOUT_INDEX_REFRESH = ["-c", "diff.autoRefreshIndex=false", "diff"] as const;
const BACKGROUND_GIT_FETCH_ENV = Object.freeze({
  GCM_INTERACTIVE: "Never",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);
const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;
const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;
const GIT_COMMIT_GRAPH_DEFAULT_LIMIT = 24;
const GIT_COMMIT_GRAPH_MAX_OUTPUT_BYTES = 512 * 1024;
const GIT_COMMIT_DETAILS_MAX_OUTPUT_BYTES = 96 * 1024;
const UNTRACKED_TEXT_STAT_MAX_BYTES = 512 * 1024;
const GIT_GRAPH_RECORD_SEPARATOR = "\x1e";
const GIT_GRAPH_FIELD_SEPARATOR = "\x1f";
const GIT_STASH_RECORD_SEPARATOR = "\x1e";
const GIT_STASH_FIELD_SEPARATOR = "\x1f";
const THREADLINES_STASH_RECOVERY_REF_PREFIX = "refs/threadlines/recovery/stash/";
interface CurrentUpstream {
  readonly upstreamRef: string;
  readonly remoteName: string;
  readonly branchName: string;
}

/**
 * Git reads one status computation shares. Each runs at most once, for the
 * computation that made the set and no other; status code that fetches makes
 * a new set afterwards.
 */
interface StatusReads {
  /** When the set was made; nothing in it was read earlier. */
  readonly createdAtMs: number;
  /** Status fetches that had finished when the set was made. */
  readonly fetchesFinishedBefore: number;
  readonly config: Effect.Effect<GitConfigSnapshot, GitCommandError>;
  /** In `git remote` order. */
  readonly remoteNames: Effect.Effect<ReadonlyArray<string>>;
  readonly hasOriginRemote: Effect.Effect<boolean>;
  /** origin, else the first remote; null without any. */
  readonly primaryRemoteName: Effect.Effect<string | null>;
  readonly upstream: Effect.Effect<CurrentUpstream | null, GitCommandError>;
  readonly gitCommonDir: Effect.Effect<string, GitCommandError>;
  /** The branch `refs/remotes/<remote>/HEAD` points at. */
  readonly defaultBranch: (remoteName: string) => Effect.Effect<string | null, GitCommandError>;
}

// A full refresh runs local and remote status concurrently. Give just those
// two reads a common set of lazy git queries, scoped to this run and checkout.
const pairedStatusReads = Context.Reference<Map<string, StatusReads> | undefined>(
  "threadlines/PairedStatusReads",
  { defaultValue: () => undefined },
);

export const withPairedStatusReads = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => Effect.provideService(effect, pairedStatusReads, new Map()));

const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  headSha: null,
  upstreamRef: null,
  pushRef: null,
  pushRemoteName: null,
  pushHeadSha: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});
const NON_REPOSITORY_REMOTE_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
  isRepo: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasUpstream: false,
  upstreamHeadSha: null,
  pushRef: null,
  pushRemoteName: null,
  pushHeadSha: null,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});

type TraceTailState = {
  processedChars: number;
  remainder: string;
};

/**
 * One key per repository, however its folder was opened. Git names the real
 * folder in a linked worktree, but the main checkout keeps the path it was
 * opened with, which can go through a link or a Windows short name. Only for
 * comparing: Git still runs with the path it was given.
 */
const normalizeGitCommonDirKey = (gitCommonDir: string, platform = process.platform): string => {
  let directory = gitCommonDir;
  try {
    // Only the native call knows short names. On a Mac it would also change
    // letter case, and Git's own paths are compared by their exact spelling.
    directory = (platform === "win32" ? NodeFS.realpathSync.native : NodeFS.realpathSync)(
      gitCommonDir,
    );
  } catch {
    // Gone or unreadable: the path itself has to do.
  }
  return platform === "win32" ? normalizeFilesystemPathForComparison(directory) : directory;
};

type RemoteRefKind = "branches" | "tags";

/** A cache entry about one repository. `part` says which one of its entries. */
class GitCommonDirCacheKey<Part extends string | number> extends Data.Class<{
  directory: string;
  part: string | number;
}> {
  declare readonly part: Part;
  // Effect also compares prototype getters. Keep the original spelling in a
  // private field behind a method so it never participates in cache equality.
  readonly #gitCommonDir: string;

  constructor(gitCommonDir: string, part: Part, directory: string) {
    super({ directory, part });
    this.#gitCommonDir = gitCommonDir;
  }

  executionDirectory() {
    return this.#gitCommonDir;
  }
}

export const makeRemoteRefsRefresh = Effect.fn("makeRemoteRefsRefresh")(function* (
  fetch: (gitCommonDir: string, kind: RemoteRefKind) => Effect.Effect<void, GitCommandError>,
  platform = process.platform,
) {
  let completed = 0;
  const cache = yield* Cache.makeWith(
    (key: GitCommonDirCacheKey<RemoteRefKind>) =>
      fetch(key.executionDirectory(), key.part).pipe(
        Effect.result,
        Effect.map((result) => ({ result, sequence: ++completed })),
      ),
    {
      capacity: REMOTE_REFS_REFRESH_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && Result.isSuccess(exit.value.result)
          ? REMOTE_REFS_REFRESH_INTERVAL
          : REMOTE_REFS_REFRESH_FAILURE_COOLDOWN,
    },
  );

  return {
    refresh: Effect.fn("refreshRemoteRefs")(function* (
      resolveDirectory: Effect.Effect<string, GitCommandError>,
      options?: { readonly includeTags?: boolean; readonly force?: boolean },
    ) {
      const beforeRequest = completed;
      const gitCommonDir = yield* resolveDirectory;
      const directory = normalizeGitCommonDirKey(gitCommonDir, platform);
      const branches = new GitCommonDirCacheKey(gitCommonDir, "branches", directory);
      if (options?.force) {
        // invalidateWhen waits for pending lookups and only removes the same entry.
        // Keep any fetch that finished while this caller was resolving its checkout.
        yield* Cache.invalidateWhen(cache, branches, (entry) => entry.sequence <= beforeRequest);
      }
      const { result } = yield* Cache.get(cache, branches);
      if (options?.includeTags) {
        // The lookup logs tag failures once. Branches remain usable during the cooldown.
        yield* Cache.get(cache, new GitCommonDirCacheKey(gitCommonDir, "tags", directory));
      }
      if (Result.isFailure(result)) return yield* result.failure;
    }),
    // Detach even pending lookups after a mutation. The next callers share one
    // replacement behind the repository's existing mutation permit.
    invalidate: Effect.fnUntraced(function* (gitCommonDir: string, changed: "branches" | "all") {
      const directory = normalizeGitCommonDirKey(gitCommonDir, platform);
      yield* Cache.invalidate(cache, new GitCommonDirCacheKey(gitCommonDir, "branches", directory));
      if (changed === "all") {
        yield* Cache.invalidate(cache, new GitCommonDirCacheKey(gitCommonDir, "tags", directory));
      }
    }),
  };
});

export function* missingTagBatches(remote: string, local: string) {
  const known = new Set(local.split(/\r?\n/u));
  let batch: string[] = [];
  let bytes = 0;
  for (const line of remote.split(/\r?\n/u)) {
    const ref = /^[\da-f]+\t(refs\/tags\/[^\s:*^]+)$/u.exec(line)?.[1];
    if (!ref || known.has(ref)) continue;
    known.add(ref);
    const spec = `${ref}:${ref}`;
    const size = Buffer.byteLength(spec) + 1;
    if (batch.length && (batch.length >= 128 || bytes + size > 8192)) {
      yield batch;
      bytes = 0;
      batch = [];
    }
    batch.push(spec);
    bytes += size;
  }
  if (batch.length) yield batch;
}

function tagRefreshDiagnostic(stderr: string) {
  // Git can echo credentials, server output and arbitrary ref names. Log only known error phrases.
  return (
    stderr.match(
      /authentication failed|permission denied|could not resolve host|couldn't find remote ref|some local refs could not be updated|cannot lock ref|would clobber existing tag|repository not found|connection (?:refused|reset|timed out)|unable to access|could not read from remote repository|invalid refspec|unable to update local ref|timed out/iu,
    )?.[0] ?? (stderr.trim() ? "unrecognized Git error" : "empty stderr")
  );
}

interface ListRefsRepositoryContext {
  readonly gitCommonDir: string;
  readonly resolvedCwd: string;
}

interface ListRefsSnapshot {
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
}

interface ExecuteGitOptions {
  stdin?: string | undefined;
  timeoutMs?: number | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorMessage?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
}

/**
 * Whether a git failure message is only the index lock being held elsewhere.
 * Matched on the message rather than the exit code, which git reports as a
 * generic failure. See `INDEX_LOCK_RETRY_DELAYS`.
 */
export function isIndexLockContentionMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.includes("index.lock") && normalized.includes("file exists");
}

function isIndexLockContentionExit(
  outcome: Exit.Exit<GitVcsDriver.ExecuteGitResult, GitCommandError>,
): boolean {
  return Exit.match(outcome, {
    onFailure: (cause) =>
      Option.match(Cause.findErrorOption(cause), {
        onNone: () => false,
        onSome: (error) => isIndexLockContentionMessage(error.detail),
      }),
    onSuccess: (result) => result.exitCode !== 0 && isIndexLockContentionMessage(result.stderr),
  });
}

function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

function decodeGitQuotedPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) {
    return value;
  }

  let decoded = "";
  const octalBytes: number[] = [];
  for (let index = 1; index < value.length - 1; index += 1) {
    const char = value[index];
    if (char !== "\\") {
      decoded += char;
      continue;
    }

    const escaped = value[index + 1];
    if (escaped === undefined || index + 1 >= value.length - 1) {
      decoded += "\\";
      continue;
    }
    index += 1;

    switch (escaped) {
      case "a":
        decoded += "\x07";
        break;
      case "b":
        decoded += "\b";
        break;
      case "f":
        decoded += "\f";
        break;
      case "n":
        decoded += "\n";
        break;
      case "r":
        decoded += "\r";
        break;
      case "t":
        decoded += "\t";
        break;
      case "v":
        decoded += "\v";
        break;
      case "\\":
      case '"':
        decoded += escaped;
        break;
      default: {
        if (escaped < "0" || escaped > "7") {
          decoded += escaped;
          break;
        }

        let octal = escaped;
        for (let offset = 0; offset < 2; offset += 1) {
          const next = value[index + 1];
          if (next === undefined || next < "0" || next > "7" || index + 1 >= value.length - 1) {
            break;
          }
          octal += next;
          index += 1;
        }
        // Git quotes each byte of a UTF-8 character separately.
        octalBytes.push(Number.parseInt(octal, 8));
        if (value[index + 1] !== "\\" || !/[0-7]/u.test(value[index + 2] ?? "")) {
          decoded += Buffer.from(octalBytes).toString("utf8");
          octalBytes.length = 0;
        }
      }
    }
  }

  return decoded;
}

interface NumstatEntry {
  readonly path: string;
  readonly insertions: number;
  readonly deletions: number;
  /** Git printed "-" for both counts: it treats the file as binary. */
  readonly binary: boolean;
}

function parseNumstatEntries(stdout: string): Array<NumstatEntry> {
  const entries: Array<NumstatEntry> = [];
  for (const line of stdout.split(/\r?\n/g)) {
    if (line.trim().length === 0) continue;
    const [addedRaw, deletedRaw, ...pathParts] = line.split("\t");
    const rawPath =
      pathParts.length > 1 ? (pathParts.at(-1) ?? "").trim() : pathParts.join("\t").trim();
    if (rawPath.length === 0) continue;
    const added = Number.parseInt(addedRaw ?? "0", 10);
    const deleted = Number.parseInt(deletedRaw ?? "0", 10);
    const renameArrowIndex = rawPath.indexOf(" => ");
    const normalizedPath =
      renameArrowIndex >= 0 ? rawPath.slice(renameArrowIndex + " => ".length).trim() : rawPath;
    entries.push({
      path: decodeGitQuotedPath(normalizedPath.length > 0 ? normalizedPath : rawPath),
      insertions: Number.isFinite(added) ? added : 0,
      deletions: Number.isFinite(deleted) ? deleted : 0,
      binary: addedRaw === "-" && deletedRaw === "-",
    });
  }
  return entries;
}

function countTextFileLines(contents: string): number {
  if (contents.includes("\0") || contents.length === 0) {
    return 0;
  }
  const normalized = contents.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutFinalNewline = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return withoutFinalNewline.split("\n").length;
}

interface ParsedPorcelainChange {
  readonly path: string;
  readonly originalPath: string | null;
  readonly indexStatus: VcsWorkingTreeFileChangeKind | null;
  readonly worktreeStatus: VcsWorkingTreeFileChangeKind | null;
}

function parsePorcelainStatusCode(value: string): VcsWorkingTreeFileChangeKind | null {
  switch (value) {
    case ".":
      return null;
    case "M":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "unmerged";
    case "?":
      return "untracked";
    default:
      return null;
  }
}

function sliceAfterNthSpace(line: string, spaceCount: number): string | null {
  let index = -1;
  for (let count = 0; count < spaceCount; count += 1) {
    index = line.indexOf(" ", index + 1);
    if (index < 0) {
      return null;
    }
  }
  const value = line.slice(index + 1).trim();
  return value.length > 0 ? value : null;
}

function parsePorcelainChange(line: string): ParsedPorcelainChange | null {
  if (line.startsWith("? ")) {
    const path = decodeGitQuotedPath(line.slice(2).trim());
    return path.length > 0
      ? { path, originalPath: null, indexStatus: null, worktreeStatus: "untracked" }
      : null;
  }

  if (line.startsWith("1 ")) {
    const statusToken = line.slice(2, 4);
    const path = sliceAfterNthSpace(line, 8);
    if (!path) {
      return null;
    }
    return {
      path: decodeGitQuotedPath(path),
      originalPath: null,
      indexStatus: parsePorcelainStatusCode(statusToken[0] ?? "."),
      worktreeStatus: parsePorcelainStatusCode(statusToken[1] ?? "."),
    };
  }

  if (line.startsWith("2 ")) {
    const statusToken = line.slice(2, 4);
    const payload = sliceAfterNthSpace(line, 9);
    if (!payload) {
      return null;
    }
    const [filePath = "", originalPath = ""] = payload.split("\t");
    const path = decodeGitQuotedPath(filePath.trim());
    if (path.length === 0) {
      return null;
    }
    return {
      path,
      originalPath:
        originalPath.trim().length > 0 ? decodeGitQuotedPath(originalPath.trim()) : null,
      indexStatus: parsePorcelainStatusCode(statusToken[0] ?? "."),
      worktreeStatus: parsePorcelainStatusCode(statusToken[1] ?? "."),
    };
  }

  if (line.startsWith("u ")) {
    const rawPath = sliceAfterNthSpace(line, 10);
    const path = rawPath ? decodeGitQuotedPath(rawPath) : null;
    return path
      ? {
          path,
          originalPath: null,
          indexStatus: "unmerged",
          worktreeStatus: "unmerged",
        }
      : null;
  }

  return null;
}

function filterBranchesForListQuery(
  refs: ReadonlyArray<VcsRef>,
  query?: string,
): ReadonlyArray<VcsRef> {
  if (!query) {
    return refs;
  }

  const normalizedQuery = query.toLowerCase();
  const matches = refs.filter((refName) => refName.name.toLowerCase().includes(normalizedQuery));
  // The branch with exactly that name leads, so looking a branch up by name
  // finds it on the first page however many others contain the name.
  return [
    ...matches.filter((refName) => isRefNamed(refName, query)),
    ...matches.filter((refName) => !isRefNamed(refName, query)),
  ];
}

function paginateBranches(input: {
  refs: ReadonlyArray<VcsRef>;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT;
  const totalCount = input.refs.length;
  const refs = input.refs.slice(cursor, cursor + limit);
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;

  return {
    refs,
    nextCursor,
    totalCount,
  };
}

function isThreadlinesCheckpointRef(value: string): boolean {
  return (
    value === "threadlines/checkpoints" ||
    value.startsWith("threadlines/checkpoints/") ||
    value === "refs/threadlines/checkpoints" ||
    value.startsWith("refs/threadlines/checkpoints/") ||
    value === "refs/threadlines" ||
    value.startsWith("refs/threadlines/") ||
    value === "t3/checkpoints" ||
    value.startsWith("t3/checkpoints/") ||
    value === "refs/t3/checkpoints" ||
    value.startsWith("refs/t3/checkpoints/") ||
    value === "refs/t3" ||
    value.startsWith("refs/t3/")
  );
}

function isThreadlinesCheckpointSubject(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized.startsWith("threadlines checkpoint ref=refs/threadlines/") ||
    normalized.startsWith("t3 checkpoint ref=refs/t3/")
  );
}

function isSymbolicRemoteHeadRef(value: string): boolean {
  const normalized = value.trim().replace(/^refs\/remotes\//, "");
  return /^[^/]+\/HEAD$/i.test(normalized);
}

function parseCommitGraphRefs(value: string): string[] {
  return value
    .split(",")
    .flatMap((ref) => {
      const trimmed = ref.trim();
      if (trimmed.length === 0 || trimmed === "HEAD") {
        return [];
      }
      if (trimmed.startsWith("HEAD -> ")) {
        return [trimmed.slice("HEAD -> ".length).trim()];
      }
      if (trimmed.includes(" -> ")) {
        return [];
      }
      if (trimmed.startsWith("tag: ")) {
        return [trimmed.slice("tag: ".length).trim()];
      }
      return [trimmed];
    })
    .filter(
      (ref) => ref.length > 0 && !isThreadlinesCheckpointRef(ref) && !isSymbolicRemoteHeadRef(ref),
    );
}

function parseCommitGraphOutput(stdout: string, limit: number): VcsCommitGraphResult {
  const records = stdout
    .split(GIT_GRAPH_RECORD_SEPARATOR)
    .map((record) => record.trim())
    .filter((record) => record.length > 0);
  const commits = records.flatMap((record) => {
    const [
      sha = "",
      parentsRaw = "",
      refsRaw = "",
      authorName = "",
      committedAt = "",
      subject = "",
    ] = record.split(GIT_GRAPH_FIELD_SEPARATOR);
    const trimmedSha = sha.trim();
    if (trimmedSha.length === 0) {
      return [];
    }

    const hasThreadlinesCheckpointRef = refsRaw
      .split(",")
      .map((ref) =>
        ref
          .trim()
          .replace(/^HEAD -> /, "")
          .replace(/^tag: /, ""),
      )
      .some(isThreadlinesCheckpointRef);
    const refs = parseCommitGraphRefs(refsRaw);
    const normalizedSubject = subject.trim();
    if (isThreadlinesCheckpointSubject(normalizedSubject) || hasThreadlinesCheckpointRef) {
      return [];
    }

    return [
      {
        sha: trimmedSha,
        shortSha: trimmedSha.slice(0, 7),
        parents: parentsRaw
          .split(" ")
          .map((parent) => parent.trim())
          .filter((parent) => parent.length > 0),
        refs,
        subject: normalizedSubject,
        authorName: authorName.trim(),
        committedAt: committedAt.trim(),
      },
    ];
  });

  return {
    commits: commits.slice(0, limit),
    truncated: commits.length > limit,
  };
}

function sanitizeRemoteName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "fork";
}

function normalizeRemoteUrl(value: string): string {
  return value
    .trim()
    .replace(/\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

function parseRemoteFetchUrls(stdout: string): Map<string, string> {
  const remotes = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!match) continue;
    const [, remoteName = "", remoteUrl = "", direction = ""] = match;
    if (direction !== "fetch" || remoteName.length === 0 || remoteUrl.length === 0) {
      continue;
    }
    remotes.set(remoteName, remoteUrl);
  }
  return remotes;
}

function parseCommitWebUrlFromRemoteList(
  stdout: string,
  sha: string,
  preferredRemoteName?: string | null,
): string | null {
  const remotes = parseRemoteFetchUrls(stdout);
  const remoteUrls = [
    preferredRemoteName ? remotes.get(preferredRemoteName) : undefined,
    remotes.get("origin"),
    ...remotes.values(),
  ].filter(
    (remoteUrl): remoteUrl is string => typeof remoteUrl === "string" && remoteUrl.length > 0,
  );
  for (const remoteUrl of remoteUrls) {
    const commitUrl = parseCommitWebUrlFromRemoteUrl(remoteUrl, sha);
    if (commitUrl) {
      return commitUrl;
    }
  }
  return null;
}

function normalizeCommitMessageOutput(stdout: string): string {
  return stdout.replace(/\r\n?/gu, "\n").trim();
}

function splitCommitMessage(message: string): { subject: string; body: string } {
  const firstNewline = message.indexOf("\n");
  if (firstNewline === -1) {
    return { subject: message, body: "" };
  }

  return {
    subject: message.slice(0, firstNewline),
    body: message.slice(firstNewline + 1).replace(/^\n+/u, ""),
  };
}

function parseUpstreamRefWithRemoteNames(
  upstreamRef: string,
  remoteNames: ReadonlyArray<string>,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const parsed = parseRemoteRefWithRemoteNames(upstreamRef, remoteNames);
  if (!parsed) {
    return null;
  }

  return {
    upstreamRef,
    remoteName: parsed.remoteName,
    branchName: parsed.branchName,
  };
}

function parseUpstreamRefByFirstSeparator(
  upstreamRef: string,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const separatorIndex = upstreamRef.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === upstreamRef.length - 1) {
    return null;
  }

  const remoteName = upstreamRef.slice(0, separatorIndex).trim();
  const branchName = upstreamRef.slice(separatorIndex + 1).trim();
  if (remoteName.length === 0 || branchName.length === 0) {
    return null;
  }

  return {
    upstreamRef,
    remoteName,
    branchName,
  };
}

function parseTrackingBranchByUpstreamRef(stdout: string, upstreamRef: string): string | null {
  for (const line of stdout.split("\n")) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      continue;
    }
    const [branchNameRaw, upstreamBranchRaw = ""] = trimmedLine.split("\t");
    const branchName = branchNameRaw?.trim() ?? "";
    const candidateUpstreamRef = upstreamBranchRaw.trim();
    if (branchName.length === 0 || candidateUpstreamRef.length === 0) {
      continue;
    }
    if (candidateUpstreamRef === upstreamRef) {
      return branchName;
    }
  }

  return null;
}

function deriveLocalBranchNameFromRemoteRef(branchName: string): string | null {
  const separatorIndex = branchName.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === branchName.length - 1) {
    return null;
  }
  const localBranch = branchName.slice(separatorIndex + 1).trim();
  return localBranch.length > 0 ? localBranch : null;
}

function parseDefaultBranchFromRemoteHeadRef(value: string, remoteName: string): string | null {
  const trimmed = value.trim();
  const prefix = `refs/remotes/${remoteName}/`;
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const refName = trimmed.slice(prefix.length).trim();
  return refName.length > 0 ? refName : null;
}

function createGitCommandError(
  operation: string,
  cwd: string,
  args: readonly string[],
  detail: string,
  cause?: unknown,
): GitCommandError {
  const remoteAuth = classifyGitRemoteAuthFailure(detail);
  return new GitCommandError({
    operation,
    command: quoteGitCommand(args),
    cwd,
    detail,
    ...(remoteAuth !== null ? { remoteAuth } : {}),
    ...(cause !== undefined ? { cause } : {}),
  });
}

function quoteGitCommand(args: ReadonlyArray<string>): string {
  return `git ${args.join(" ")}`;
}

function remoteTrackingRef(remoteName: string, branchName: string): string {
  return `refs/remotes/${remoteName}/${branchName}`;
}

function remoteBranchFetchRefspec(remoteName: string, branchName: string): string {
  return `+refs/heads/${branchName}:${remoteTrackingRef(remoteName, branchName)}`;
}

/** One registration in `git worktree list --porcelain`, kept even when its folder is gone. */
interface WorktreeRegistration {
  readonly path: string;
  readonly branch: string | null;
  /** Empty when locked without a reason; null when not locked. */
  readonly lockReason: string | null;
  /** Git would prune it: the folder or its `.git` link is gone. */
  readonly prunable: boolean;
  /** The repository's bare root entry. */
  readonly bare: boolean;
}

/**
 * Every registration `git worktree list --porcelain` reports, including the
 * ones whose folder was deleted by hand. The cleanup list needs those too:
 * they are exactly the leftovers nothing else in the app can reach.
 */
function parseWorktreeRegistrations(
  stdout: string,
  normalizePath: (value: string) => string,
): ReadonlyArray<WorktreeRegistration> {
  const registrations: WorktreeRegistration[] = [];
  // Entries are separated by a blank line; CRLF output would hide that.
  for (const block of stdout.replaceAll("\r\n", "\n").split("\n\n")) {
    const lines = block.split("\n");
    const header = lines.find((line) => line.startsWith("worktree "));
    if (header === undefined) {
      continue;
    }
    const branchLine = lines.find((line) => line.startsWith("branch refs/heads/"));
    const lockLine = lines.find((line) => line === "locked" || line.startsWith("locked "));
    registrations.push({
      path: normalizePath(header.slice("worktree ".length)),
      branch: branchLine?.slice("branch refs/heads/".length) ?? null,
      lockReason: lockLine === undefined ? null : lockLine.slice("locked".length).trim(),
      prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
      bare: lines.includes("bare"),
    });
  }
  return registrations;
}

/** How much of a branch the default branch is missing; see `VcsWorktreeStatus`. */
interface BranchShipping {
  readonly count: number | null;
  readonly unrelatedHistory: boolean;
  readonly mergedByContent: boolean;
}

interface BranchShippingResult extends BranchShipping {
  readonly baseBranchName: string | null;
  readonly isDefaultBranch: boolean;
  readonly repoDefaultKnown: boolean;
  readonly tipSha: string | null;
}

const UNKNOWN_BRANCH_SHIPPING: BranchShipping = {
  count: null,
  unrelatedHistory: false,
  mergedByContent: false,
};

const UNKNOWN_BRANCH_SHIPPING_RESULT: BranchShippingResult = {
  ...UNKNOWN_BRANCH_SHIPPING,
  baseBranchName: null,
  isDefaultBranch: false,
  repoDefaultKnown: false,
  tipSha: null,
};

/** The commit id `git patch-id` reports for a patch that had no `commit` header. */
const isNullObjectId = (value: string): boolean => /^0+$/u.test(value);

function isMissingGitCwdError(error: GitCommandError): boolean {
  const normalized = `${error.detail}\n${error.message}`.toLowerCase();
  return (
    normalized.includes("no such file or directory") ||
    normalized.includes("notfound: filesystem.access") ||
    normalized.includes("enoent") ||
    normalized.includes("not a directory")
  );
}

function toGitCommandError(
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  detail: string,
) {
  return (cause: unknown) =>
    isGitCommandError(cause)
      ? cause
      : new GitCommandError({
          operation: input.operation,
          command: quoteGitCommand(input.args),
          cwd: input.cwd,
          detail: `${cause instanceof Error && cause.message.length > 0 ? cause.message : "Unknown error"} - ${detail}`,
          ...(cause !== undefined ? { cause } : {}),
        });
}

interface Trace2Monitor {
  readonly env: NodeJS.ProcessEnv;
  readonly flush: Effect.Effect<void, never>;
}

const nowUnixNano = DateTime.now.pipe(
  Effect.map((now) => BigInt(DateTime.toEpochMillis(now)) * 1_000_000n),
);

const addCurrentSpanEvent = (name: string, attributes: Record<string, unknown>) =>
  Effect.gen(function* () {
    const span = yield* Effect.currentSpan;
    const timestamp = yield* nowUnixNano;
    yield* Effect.sync(() => {
      span.event(name, timestamp, compactTraceAttributes(attributes));
    });
  }).pipe(Effect.catch(() => Effect.void));

function trace2ChildKey(record: Record<string, unknown>): string | null {
  const sid = typeof record.sid === "string" && record.sid.trim().length > 0 ? record.sid : null;
  const childId = record.child_id;
  if (typeof childId === "number" || typeof childId === "string") {
    return sid !== null ? `${sid}:${String(childId)}` : String(childId);
  }
  const hookName = record.hook_name;
  if (typeof hookName === "string" && hookName.trim().length > 0) {
    return sid !== null ? `${sid}:${hookName.trim()}` : hookName.trim();
  }
  return null;
}

const Trace2Record = Schema.Record(Schema.String, Schema.Unknown);

const createTrace2Monitor = Effect.fn("createTrace2Monitor")(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  progress: GitVcsDriver.ExecuteGitProgress | undefined,
): Effect.fn.Return<
  Trace2Monitor,
  PlatformError.PlatformError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
> {
  if (!progress?.onHookStarted && !progress?.onHookFinished) {
    return {
      env: {},
      flush: Effect.void,
    };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Avoid `makeTempFileScoped`, whose finalizer uses `Effect.orDie(rm)` with no
  // Windows retry — a transient Defender or lingering git-hook handle on the
  // trace file after `git commit` succeeded would otherwise crash the fiber.
  const traceFilePath = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const filePath = path.join(
        NodeOS.tmpdir(),
        `threadlines-git-trace2-${process.pid}-${randomUUID()}.json`,
      );
      yield* fs.writeFileString(filePath, "");
      return filePath;
    }),
    (filePath) => removeWithWindowsRetry(fs, filePath, { force: true }).pipe(Effect.ignore),
  );
  const hookStartByChildKey = new Map<string, { hookName: string; startedAtMs: number }>();
  const traceTailState = yield* Ref.make<TraceTailState>({
    processedChars: 0,
    remainder: "",
  });

  const handleTraceLine = Effect.fn("handleTraceLine")(function* (line: string) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      return;
    }

    const traceRecord = decodeJsonResult(Trace2Record)(trimmedLine);
    if (Result.isFailure(traceRecord)) {
      yield* Effect.logDebug(
        `GitVcsDriver.trace2: failed to parse trace line for ${quoteGitCommand(input.args)} in ${input.cwd}`,
        traceRecord.failure,
      );
      return;
    }

    const event = traceRecord.success.event;
    if (event !== "child_start" && event !== "child_exit") {
      return;
    }
    const childKey = trace2ChildKey(traceRecord.success);
    if (childKey === null) {
      return;
    }
    const started = hookStartByChildKey.get(childKey);
    const isHookClass = traceRecord.success.child_class === "hook";
    const hookNameFromEvent =
      typeof traceRecord.success.hook_name === "string" ? traceRecord.success.hook_name.trim() : "";

    if (event === "child_start") {
      if (!isHookClass || hookNameFromEvent.length === 0) {
        return;
      }
      const now = yield* DateTime.now;
      hookStartByChildKey.set(childKey, {
        hookName: hookNameFromEvent,
        startedAtMs: DateTime.toEpochMillis(now),
      });
      yield* addCurrentSpanEvent("git.hook.started", {
        hookName: hookNameFromEvent,
      });
      if (progress.onHookStarted) {
        yield* progress.onHookStarted(hookNameFromEvent);
      }
      return;
    }

    // Real Git `child_exit` records omit `child_class` and `hook_name`, so
    // match them back to the `child_start` record by Trace2 session + child ID.
    if (started === undefined && !isHookClass) {
      return;
    }
    const hookName = started?.hookName ?? hookNameFromEvent;
    if (hookName.length === 0) {
      return;
    }
    hookStartByChildKey.delete(childKey);
    // Real Git Trace2 uses `code` on `child_exit`; keep `exitCode` fallback for synthetic traces.
    const rawCode = traceRecord.success.code ?? traceRecord.success.exitCode;
    const exitCode = typeof rawCode === "number" && Number.isInteger(rawCode) ? rawCode : null;
    const now = yield* DateTime.now;
    const durationMs = started
      ? Math.max(0, DateTime.toEpochMillis(now) - started.startedAtMs)
      : null;
    yield* addCurrentSpanEvent("git.hook.finished", {
      hookName,
      exitCode,
      durationMs,
    });
    if (progress.onHookFinished) {
      yield* progress.onHookFinished({
        hookName,
        exitCode,
        durationMs,
      });
    }
  });

  const deltaMutex = yield* Semaphore.make(1);
  const readTraceDelta = deltaMutex.withPermit(
    fs.readFileString(traceFilePath).pipe(
      Effect.flatMap((contents) =>
        Effect.uninterruptible(
          Ref.modify(traceTailState, ({ processedChars, remainder }) => {
            if (contents.length <= processedChars) {
              return [[], { processedChars, remainder }];
            }

            const appended = contents.slice(processedChars);
            const combined = remainder + appended;
            const lines = combined.split("\n");
            const nextRemainder = lines.pop() ?? "";

            return [
              lines.map((line) => line.replace(/\r$/, "")),
              {
                processedChars: contents.length,
                remainder: nextRemainder,
              },
            ];
          }).pipe(
            Effect.flatMap((lines) => Effect.forEach(lines, handleTraceLine, { discard: true })),
          ),
        ),
      ),
      Effect.ignore({ log: true }),
    ),
  );
  const traceFileName = path.basename(traceFilePath);
  yield* Stream.runForEach(fs.watch(traceFilePath), (event) => {
    const eventPath = event.path;
    const isTargetTraceEvent =
      eventPath === traceFilePath ||
      eventPath === traceFileName ||
      path.basename(eventPath) === traceFileName;
    if (!isTargetTraceEvent) return Effect.void;
    return readTraceDelta;
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  const finalizeTrace2Monitor = Effect.fn("finalizeTrace2Monitor")(function* () {
    yield* readTraceDelta;
    const finalLine = yield* Ref.modify(traceTailState, ({ processedChars, remainder }) => [
      remainder.trim(),
      {
        processedChars,
        remainder: "",
      },
    ]);
    if (finalLine.length > 0) {
      yield* handleTraceLine(finalLine);
    }
  });

  yield* Effect.addFinalizer(finalizeTrace2Monitor);

  return {
    env: {
      GIT_TRACE2_EVENT: traceFilePath,
    },
    flush: readTraceDelta,
  };
});

const collectOutput = Effect.fnUntraced(function* <E>(
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, E>,
  maxOutputBytes: number,
  appendTruncationMarker: boolean,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
): Effect.fn.Return<{ readonly text: string; readonly truncated: boolean }, GitCommandError> {
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let lineBuffer = "";
  let truncated = false;

  const emitCompleteLines = Effect.fnUntraced(function* (flush: boolean) {
    let newlineIndex = lineBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = lineBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (line.length > 0 && onLine) {
        yield* onLine(line);
      }
      newlineIndex = lineBuffer.indexOf("\n");
    }

    if (flush) {
      const trailing = lineBuffer.replace(/\r$/, "");
      lineBuffer = "";
      if (trailing.length > 0 && onLine) {
        yield* onLine(trailing);
      }
    }
  });

  const processChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
    if (appendTruncationMarker && truncated) {
      return;
    }
    const nextBytes = bytes + chunk.byteLength;
    if (!appendTruncationMarker && nextBytes > maxOutputBytes) {
      return yield* new GitCommandError({
        operation: input.operation,
        command: quoteGitCommand(input.args),
        cwd: input.cwd,
        detail: `${quoteGitCommand(input.args)} output exceeded ${maxOutputBytes} bytes and was truncated.`,
      });
    }

    const chunkToDecode =
      appendTruncationMarker && nextBytes > maxOutputBytes
        ? chunk.subarray(0, Math.max(0, maxOutputBytes - bytes))
        : chunk;
    bytes += chunkToDecode.byteLength;
    truncated = appendTruncationMarker && nextBytes > maxOutputBytes;

    const decoded = decoder.decode(chunkToDecode, { stream: !truncated });
    text += decoded;
    lineBuffer += decoded;
    yield* emitCompleteLines(false);
  });

  yield* Stream.runForEach(stream, processChunk).pipe(
    Effect.mapError(toGitCommandError(input, "output stream failed.")),
  );

  const remainder = truncated ? "" : decoder.decode();
  text += remainder;
  lineBuffer += remainder;
  yield* emitCompleteLines(true);
  return {
    text,
    truncated,
  };
});

export interface WorktreeCheckoutHost {
  readonly platform: NodeJS.Platform;
  readonly parallelism: number;
  readonly removeFolder?: (folder: string) => Promise<void>;
}

const removeFolderWhole = (folder: string) => PlainFs.rm(folder, { recursive: true, force: true });

export function worktreeCheckoutWorkerArgs(host?: WorktreeCheckoutHost): string[] {
  if ((host?.platform ?? process.platform) !== "win32") return [];
  const workers = Math.min(4, Math.max(1, host?.parallelism ?? NodeOS.availableParallelism()));
  return workers >= 2 ? ["-c", `checkout.workers=${workers}`] : [];
}

/** What a worktree holds that its commits don't. */
interface WorktreeLeftovers {
  readonly left: "none" | "rebuildable" | "other";
  readonly packages: boolean;
  /** Ignored paths as git prints them. Empty for `other`. */
  readonly ignored: ReadonlyArray<string>;
}

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* (
  checkoutHost?: WorktreeCheckoutHost,
) {
  const removeFolder = checkoutHost?.removeFolder ?? removeFolderWhole;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fastRefs = yield* makeGitFastRefs;
  const scratchIndexes = yield* makeScratchIndexes;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { worktreesDir, stateDir } = yield* ServerConfig;
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const projectResolver = yield* makeCheckoutProjectResolver();
  const readServerSettings = (): Effect.Effect<ServerSettings> =>
    Option.match(serverSettings, {
      onNone: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
      onSome: (service) =>
        service.readStored.pipe(Effect.catch(() => Effect.succeed(DEFAULT_SERVER_SETTINGS))),
    });
  const backgroundScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  // Assigned once the ref snapshot cache is constructed below. Remote refresh
  // fibers can then invalidate snapshots without coupling their fetch cache to
  // the snapshot implementation's ordering in this service constructor.
  let invalidateListRefsSnapshotByCommonDir = (_gitCommonDir: string): Effect.Effect<void> =>
    Effect.void;
  let markRemoteRefsFetchedByCommonDir = (_gitCommonDir: string): Effect.Effect<void> =>
    Effect.void;

  const executeRaw: GitVcsDriver.GitVcsDriverShape["execute"] = Effect.fnUntraced(
    function* (input) {
      const commandInput = {
        ...input,
        args: [...input.args],
      } as const;
      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const appendTruncationMarker = input.appendTruncationMarker ?? false;

      const runGitCommand = Effect.fn("runGitCommand")(function* () {
        const trace2Monitor = yield* createTrace2Monitor(commandInput, input.progress).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(toGitCommandError(commandInput, "failed to create trace2 monitor.")),
        );
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          // Git must never block waiting for credentials on a terminal
          // the server does not have; fail fast so auth errors surface
          // deterministically on every platform.
          GIT_TERMINAL_PROMPT: "0",
          // Skip optional index writes such as `git status` saving the
          // index it refreshed. Background status reads would otherwise
          // take `.git/index.lock` out from under an agent's own git
          // commands, and wake the git-dir watcher with our own echo.
          GIT_OPTIONAL_LOCKS: "0",
          ...input.env,
          ...trace2Monitor.env,
        };
        const configuredGitBinary = (yield* readServerSettings()).gitBinaryPath;
        const gitLaunch = yield* resolveGitLaunch(commandInput.args, env, configuredGitBinary);
        if (gitLaunch.notSetUp !== undefined) {
          if (!input.allowNonZeroExit) {
            return yield* createGitCommandError(
              commandInput.operation,
              commandInput.cwd,
              commandInput.args,
              gitLaunch.notSetUp,
            );
          }
          return {
            exitCode: ChildProcessSpawner.ExitCode(1),
            stdout: "",
            stderr: gitLaunch.notSetUp,
            stdoutTruncated: false,
            stderrTruncated: false,
          } satisfies GitVcsDriver.ExecuteGitResult;
        }
        const child = yield* spawnGitWithFallback(gitLaunch, env, (launch) =>
          commandSpawner.spawn(
            ChildProcess.make(
              launch.command,
              commandInput.args,
              hideWindowsConsole({
                cwd: commandInput.cwd,
                env: { ...env, ...launch.env },
                ...(launch.detached ? { detached: true, windowsHide: launch.windowsHide } : {}),
              }),
            ),
          ),
        ).pipe(Effect.mapError(toGitCommandError(commandInput, "failed to spawn.")));

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectOutput(
              commandInput,
              child.stdout,
              maxOutputBytes,
              appendTruncationMarker,
              input.progress?.onStdoutLine,
            ),
            collectOutput(
              commandInput,
              child.stderr,
              maxOutputBytes,
              appendTruncationMarker,
              input.progress?.onStderrLine,
            ),
            child.exitCode.pipe(
              Effect.mapError(toGitCommandError(commandInput, "failed to report exit code.")),
            ),
            input.stdin === undefined
              ? Effect.void
              : Stream.run(Stream.encodeText(Stream.make(input.stdin)), child.stdin).pipe(
                  Effect.mapError(toGitCommandError(commandInput, "failed to write stdin.")),
                ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.map(([stdout, stderr, exitCode]) => [stdout, stderr, exitCode] as const));
        yield* trace2Monitor.flush;

        if (!input.allowNonZeroExit && exitCode !== 0) {
          const trimmedStderr = stderr.text.trim();
          return yield* createGitCommandError(
            commandInput.operation,
            commandInput.cwd,
            commandInput.args,
            trimmedStderr.length > 0
              ? `${quoteGitCommand(commandInput.args)} failed: ${trimmedStderr}`
              : `${quoteGitCommand(commandInput.args)} failed with code ${exitCode}.`,
          );
        }

        return {
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies GitVcsDriver.ExecuteGitResult;
      });

      return yield* runGitCommand().pipe(
        Effect.scoped,
        Effect.timeoutOption(timeoutMs),
        Effect.flatMap((result) =>
          Option.match(result, {
            onNone: () =>
              Effect.fail(
                new GitCommandError({
                  operation: commandInput.operation,
                  command: quoteGitCommand(commandInput.args),
                  cwd: commandInput.cwd,
                  detail: `${quoteGitCommand(commandInput.args)} timed out.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
    },
  );

  const executeWithIndexLockRetry: GitVcsDriver.GitVcsDriverShape["execute"] = Effect.fnUntraced(
    function* (input) {
      // Both outcomes have to be inspected: callers that opted into
      // `allowNonZeroExit` get the lock message back as a result, everyone
      // else gets it as a `GitCommandError`.
      let outcome = yield* Effect.exit(executeRaw(input));
      for (const delay of INDEX_LOCK_RETRY_DELAYS) {
        if (!isIndexLockContentionExit(outcome)) break;
        yield* Effect.sleep(delay);
        outcome = yield* Effect.exit(executeRaw(input));
      }
      return yield* outcome;
    },
  );

  const execute: GitVcsDriver.GitVcsDriverShape["execute"] = (input) =>
    executeWithIndexLockRetry(input).pipe(
      withMetrics({
        counter: gitCommandsTotal,
        timer: gitCommandDuration,
        attributes: {
          operation: input.operation,
        },
      }),
      Effect.withSpan(input.operation, {
        kind: "client",
        attributes: {
          "git.operation": input.operation,
          "git.cwd": input.cwd,
          "git.args_count": input.args.length,
        },
      }),
    );

  const executeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    execute({
      operation,
      cwd,
      args,
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      allowNonZeroExit: true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options.progress ? { progress: options.progress } : {}),
    }).pipe(
      Effect.flatMap((result) => {
        if (options.allowNonZeroExit || result.exitCode === 0) {
          return Effect.succeed(result);
        }
        const stderr = result.stderr.trim();
        if (stderr.length > 0) {
          return Effect.fail(createGitCommandError(operation, cwd, args, stderr));
        }
        if (options.fallbackErrorMessage) {
          return Effect.fail(
            createGitCommandError(operation, cwd, args, options.fallbackErrorMessage),
          );
        }
        return Effect.fail(
          createGitCommandError(
            operation,
            cwd,
            args,
            `${quoteGitCommand(args)} failed: code=${result.exitCode ?? "null"}`,
          ),
        );
      }),
    );

  const runGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<void, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(Effect.asVoid);

  const runGitStdout = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
      Effect.map((result) => result.stdout),
    );

  const storedWorktrees = makeStoredWorktrees(stateDir, runGitStdout);

  const gitMutationSemaphores = new Map<string, Semaphore.Semaphore>();
  const gitMutationSemaphoreForCommonDir = (
    gitCommonDir: string,
  ): Effect.Effect<Semaphore.Semaphore> =>
    Effect.sync(() => {
      const key = normalizeGitCommonDirKey(gitCommonDir);
      const existing = gitMutationSemaphores.get(key);
      if (existing) return existing;
      const semaphore = Semaphore.makeUnsafe(1);
      gitMutationSemaphores.set(key, semaphore);
      return semaphore;
    });

  const withGitMutationPermitForCommonDir = <A, E, R>(
    gitCommonDir: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    gitMutationSemaphoreForCommonDir(gitCommonDir).pipe(
      Effect.flatMap((semaphore) => semaphore.withPermit(effect)),
    );

  const hasHeadCommit = (cwd: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit("GitVcsDriver.hasHeadCommit", cwd, ["rev-parse", "--verify", "HEAD"], {
      allowNonZeroExit: true,
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const runGitStdoutWithOptions = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(
      Effect.map((result) =>
        result.stdoutTruncated ? `${result.stdout}${OUTPUT_TRUNCATED_MARKER}` : result.stdout,
      ),
    );

  const resolveCommitUrl = (
    cwd: string,
    sha: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    Effect.gen(function* () {
      const [remoteStdout, branchHead] = yield* Effect.all([
        runGitStdout("GitVcsDriver.commitDetails.remoteUrls", cwd, ["remote", "-v"], true),
        runGitStdout(
          "GitVcsDriver.commitDetails.currentBranch",
          cwd,
          ["symbolic-ref", "--quiet", "--short", "HEAD"],
          true,
        ),
      ]);
      const currentBranch = branchHead.trim();
      const preferredRemote =
        currentBranch.length > 0
          ? (yield* runGitStdout(
              "GitVcsDriver.commitDetails.branchRemote",
              cwd,
              ["config", "--get", `branch.${currentBranch}.remote`],
              true,
            )).trim() || null
          : null;
      return parseCommitWebUrlFromRemoteList(remoteStdout, sha, preferredRemote);
    }).pipe(Effect.catch(() => Effect.succeed(null)));

  const branchExists = (cwd: string, refName: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.branchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  /** The commit `refName` names now, or null when that can't be read. */
  const resolveCommit = (cwd: string, refName: string) =>
    executeGit(
      "GitVcsDriver.resolveCommit",
      cwd,
      ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`],
      { allowNonZeroExit: true, timeoutMs: 5_000 },
    ).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
      Effect.catch(() => Effect.succeed(null)),
    );

  // A name is taken when a local branch or any remote's branch already uses
  // it (or nests under it). Generated names share namespaces like `fix/` with
  // everyone else's branches, and pushing over a teammate's would fail.
  const isBranchNameTaken = (
    cwd: string,
    refName: string,
    namespaces: ReadonlyArray<string>,
  ): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.isBranchNameTaken",
      cwd,
      [
        ...WINDOWS_NO_LAZY_FETCH,
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
        ...namespaces.map((namespace) => `${namespace}/${refName}`),
      ],
      { timeoutMs: 5_000 },
    ).pipe(Effect.map((result) => result.stdout.trim().length > 0));

  // Whether a branch is named exactly like one of `refName`'s parent folders
  // (`docs` for `docs/setup-guide`). Git can't hold both, so such a branch
  // blocks every name under it. Checked exactly: a `for-each-ref` pattern would
  // also list every sibling branch under the parent.
  const isParentBranchNameTaken = (
    cwd: string,
    refName: string,
    namespaces: ReadonlyArray<string>,
  ): Effect.Effect<boolean, GitCommandError> => {
    const segments = refName.split("/");
    const parents = segments.slice(1).map((_, index) => segments.slice(0, index + 1).join("/"));
    if (parents.length === 0) return Effect.succeed(false);
    const parentRefs = namespaces.flatMap((namespace) =>
      parents.map((parent) => `${namespace}/${parent}`),
    );
    return executeGit(
      "GitVcsDriver.isParentBranchNameTaken",
      cwd,
      [...WINDOWS_NO_LAZY_FETCH, "cat-file", "--batch-check"],
      {
        stdin: `${parentRefs.join("\n")}\n`,
        timeoutMs: 5_000,
      },
    ).pipe(
      Effect.map((result) =>
        result.stdout
          .split("\n")
          .some((line) => line.trim().length > 0 && !line.trimEnd().endsWith(" missing")),
      ),
    );
  };

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    desiredBranch: string,
  ) {
    const remoteNames = yield* runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNames),
      Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])),
    );
    const namespaces = [
      "refs/heads",
      ...remoteNames.map((remoteName) => `refs/remotes/${remoteName}`),
    ];
    // Suffixes can't get out from under a blocking parent, so flatten instead:
    // `docs/setup-guide` becomes `docs-setup-guide`.
    const baseBranch = (yield* isParentBranchNameTaken(cwd, desiredBranch, namespaces))
      ? desiredBranch.replace(/\//g, "-")
      : desiredBranch;
    if (!(yield* isBranchNameTaken(cwd, baseBranch, namespaces))) {
      return baseBranch;
    }

    for (let suffix = 1; suffix <= 100; suffix += 1) {
      const candidate = `${baseBranch}-${suffix}`;
      const isCandidateTaken = yield* isBranchNameTaken(cwd, candidate, namespaces);
      if (!isCandidateTaken) {
        return candidate;
      }
    }

    return yield* createGitCommandError(
      "GitVcsDriver.renameBranch",
      cwd,
      ["branch", "-m", "--", desiredBranch],
      `Could not find an available branch name for '${desiredBranch}'.`,
    );
  });

  // `@{upstream}`, split into its remote and branch. Remote names can hold
  // slashes, so the longest name that prefixes the ref wins.
  const readCurrentUpstream = Effect.fn("resolveCurrentUpstream")(function* (
    cwd: string,
    remoteNames: Effect.Effect<ReadonlyArray<string>>,
  ) {
    const upstreamRef = yield* runGitStdout(
      "GitVcsDriver.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    if (upstreamRef.length === 0 || upstreamRef === "@{upstream}") {
      return null;
    }

    const longestFirst = (yield* remoteNames).toSorted((left, right) => right.length - left.length);
    return (
      parseUpstreamRefWithRemoteNames(upstreamRef, longestFirst) ??
      parseUpstreamRefByFirstSeparator(upstreamRef)
    );
  });

  const resolveCurrentUpstream = (cwd: string) =>
    makeStatusReads(cwd).pipe(Effect.flatMap((reads) => reads.upstream));

  const fetchRemoteForStatus = (
    gitCommonDir: string,
    remoteName: string,
    branches: ReadonlyArray<string>,
  ): Effect.Effect<void, GitCommandError> => {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const fetchArgs = [
      "--git-dir",
      gitCommonDir,
      "-c",
      "gc.auto=0",
      "fetch",
      GIT_FETCH_NO_WRITE_FETCH_HEAD,
      "--quiet",
      "--no-tags",
      remoteName,
      ...branches.map((branch) => remoteBranchFetchRefspec(remoteName, branch)),
    ];
    return withGitMutationPermitForCommonDir(
      gitCommonDir,
      executeGit("GitVcsDriver.fetchRemoteForStatus", fetchCwd, fetchArgs, {
        allowNonZeroExit: true,
        env: { ...BACKGROUND_GIT_FETCH_ENV, LC_ALL: "C" },
        timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
      }).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.void
            : createGitCommandError(
                "GitVcsDriver.fetchRemoteForStatus",
                fetchCwd,
                fetchArgs,
                result.stderr.trim() || "git fetch upstream status failed",
              ),
        ),
      ),
    );
  };

  // From a subfolder Git answers with `../.git`, counted from the real folder.
  // Opened through a link, the same steps can lead somewhere else.
  const absoluteGitCommonDir = Effect.fnUntraced(function* (cwd: string, reported: string) {
    if (path.isAbsolute(reported)) return reported;
    const fromCwd = path.resolve(cwd, reported);
    if (!reported.startsWith("..")) return fromCwd;
    const fromRealCwd = path.resolve(yield* realPathOrSelf(cwd), reported);
    return (yield* realPathOrSelf(fromCwd)) === fromRealCwd ? fromCwd : fromRealCwd;
  });

  const resolveGitCommonDir = Effect.fn("resolveGitCommonDir")(function* (cwd: string) {
    const gitCommonDir = yield* runGitStdout("GitVcsDriver.resolveGitCommonDir", cwd, [
      "rev-parse",
      "--git-common-dir",
    ]).pipe(Effect.map((stdout) => stdout.trim()));
    return yield* absoluteGitCommonDir(cwd, gitCommonDir);
  });

  const withGitMutationPermitForCwd = <A, E, R>(
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | GitCommandError, R> =>
    resolveGitCommonDir(cwd).pipe(
      Effect.flatMap((gitCommonDir) => withGitMutationPermitForCommonDir(gitCommonDir, effect)),
    );

  const gitCommonDirMetadataCwd = (gitCommonDir: string): string =>
    path.basename(gitCommonDir) === ".git"
      ? path.dirname(path.dirname(gitCommonDir))
      : path.dirname(gitCommonDir);

  // Counts finished status fetches, so a status read can tell whether one
  // finished after it took its reads.
  let finishedStatusFetches = 0;

  interface StatusRemoteBranchState {
    readonly fetchedAtMs: number;
    readonly fetchNumber: number;
  }

  interface StatusRemoteFailureCooldown {
    readonly error: GitCommandError;
    readonly expiresAtMs: number;
  }

  const statusRemoteScopeSemaphores = new Map<string, Semaphore.Semaphore>();
  const statusRemoteBranchStates = new Map<string, Map<string, StatusRemoteBranchState>>();
  const statusRemoteFailureCooldowns = new Map<string, StatusRemoteFailureCooldown>();
  interface MissingRemoteBranch {
    readonly markedAtMs: number;
    readonly trackingSha: string | null;
  }
  const missingStatusRemoteBranches = new Map<string, Map<string, MissingRemoteBranch>>();
  const statusRemoteBranchPushGens = new Map<string, Map<string, number>>();
  const recentStatusRemoteBranches = new Map<string, Map<string, number>>();
  let statusRemotePushGenSeq = 0;

  const statusRemoteScopeKey = (gitCommonDir: string, remoteName: string) =>
    `${normalizeGitCommonDirKey(gitCommonDir)}\0${remoteName}`;

  const getStatusRemoteScopeSemaphore = (scopeKey: string): Semaphore.Semaphore => {
    let semaphore = statusRemoteScopeSemaphores.get(scopeKey);
    if (!semaphore) {
      semaphore = Semaphore.makeUnsafe(1);
      statusRemoteScopeSemaphores.set(scopeKey, semaphore);
    }
    return semaphore;
  };

  const isSafeLsRemotePattern = (branch: string): boolean =>
    branch.length > 0 && !branch.startsWith("-") && !/[\s*?[\]\\]/u.test(branch);

  const hasControlChar = (value: string): boolean => {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
  };

  // Broader than ASCII-only isSafeBranchName so valid Unicode and apostrophe
  // branch names (e.g. `feature/日本語`, `topic's`) batch as siblings too.
  const isSafeStatusBatchBranchName = (branch: string): boolean =>
    isSafeLsRemotePattern(branch) &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.includes("..") &&
    !branch.includes("@{") &&
    !branch.includes(":") &&
    !hasControlChar(branch);

  const getStatusRemoteBranchPushGen = (scopeKey: string, branch: string): number =>
    statusRemoteBranchPushGens.get(scopeKey)?.get(branch) ?? 0;

  const snapshotBranchPushGens = (
    scopeKey: string,
    branches: Iterable<string>,
  ): ReadonlyMap<string, number> => {
    const snapshot = new Map<string, number>();
    for (const branch of branches) {
      snapshot.set(branch, getStatusRemoteBranchPushGen(scopeKey, branch));
    }
    return snapshot;
  };

  const recordPushedRemoteBranch = (scopeKey: string, branch: string): void => {
    let scope = statusRemoteBranchPushGens.get(scopeKey);
    if (!scope) {
      if (statusRemoteBranchPushGens.size >= STATUS_UPSTREAM_MAX_TRACKED_SCOPES) {
        const oldestScope = statusRemoteBranchPushGens.keys().next().value;
        if (oldestScope !== undefined) statusRemoteBranchPushGens.delete(oldestScope);
      }
      scope = new Map();
      statusRemoteBranchPushGens.set(scopeKey, scope);
    }
    scope.delete(branch);
    scope.set(branch, ++statusRemotePushGenSeq);
    if (scope.size > STATUS_UPSTREAM_MAX_TRACKED_BRANCHES_PER_SCOPE) {
      const oldestBranch = scope.keys().next().value;
      if (oldestBranch !== undefined) scope.delete(oldestBranch);
    }
    clearMissingRemoteBranches(scopeKey, [branch]);
    statusRemoteFailureCooldowns.delete(scopeKey);
  };

  const extractMissingRemoteRef = (
    detail: string,
    candidates: ReadonlySet<string>,
  ): string | null => {
    const raw = /couldn't find remote ref refs\/heads\/([^\r\n]+)/u.exec(detail)?.[1]?.trim();
    if (!raw) return null;
    if (candidates.has(raw)) return raw;
    const unquoted =
      raw.length >= 2 &&
      ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"')))
        ? raw.slice(1, -1)
        : raw;
    return candidates.has(unquoted) ? unquoted : null;
  };

  const getStatusRemoteBranchState = (
    scopeKey: string,
    branch: string,
  ): StatusRemoteBranchState | null => statusRemoteBranchStates.get(scopeKey)?.get(branch) ?? null;

  const isStatusRemoteBranchFresh = (
    scopeKey: string,
    branch: string,
    nowMs: number,
    maxAgeMs: number,
  ): boolean => {
    const state = getStatusRemoteBranchState(scopeKey, branch);
    return state !== null && nowMs - state.fetchedAtMs <= maxAgeMs;
  };

  const recordStatusRemoteBranchStates = (
    scopeKey: string,
    branches: Iterable<string>,
    fetchedAtMs: number,
    fetchNumber: number,
  ): void => {
    let scope = statusRemoteBranchStates.get(scopeKey);
    if (!scope) {
      if (statusRemoteBranchStates.size >= STATUS_UPSTREAM_MAX_TRACKED_SCOPES) {
        const oldestScope = statusRemoteBranchStates.keys().next().value;
        if (oldestScope !== undefined) statusRemoteBranchStates.delete(oldestScope);
      }
      scope = new Map();
      statusRemoteBranchStates.set(scopeKey, scope);
    }
    const state: StatusRemoteBranchState = { fetchedAtMs, fetchNumber };
    for (const branch of branches) {
      scope.delete(branch);
      scope.set(branch, state);
      if (scope.size > STATUS_UPSTREAM_MAX_TRACKED_BRANCHES_PER_SCOPE) {
        const oldestBranch = scope.keys().next().value;
        if (oldestBranch !== undefined) scope.delete(oldestBranch);
      }
    }
  };

  const getStatusRemoteFailureCooldown = (
    scopeKey: string,
    nowMs: number,
  ): StatusRemoteFailureCooldown | null => {
    const entry = statusRemoteFailureCooldowns.get(scopeKey);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) {
      statusRemoteFailureCooldowns.delete(scopeKey);
      return null;
    }
    return entry;
  };

  const recordStatusRemoteFailureCooldown = (
    scopeKey: string,
    error: GitCommandError,
    nowMs: number,
  ): void => {
    if (
      !statusRemoteFailureCooldowns.has(scopeKey) &&
      statusRemoteFailureCooldowns.size >= STATUS_UPSTREAM_MAX_TRACKED_SCOPES
    ) {
      const oldestScope = statusRemoteFailureCooldowns.keys().next().value;
      if (oldestScope !== undefined) statusRemoteFailureCooldowns.delete(oldestScope);
    }
    statusRemoteFailureCooldowns.delete(scopeKey);
    statusRemoteFailureCooldowns.set(scopeKey, {
      error,
      expiresAtMs: nowMs + Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_COOLDOWN),
    });
  };

  const readTrackingShas = Effect.fnUntraced(function* (
    gitCommonDir: string,
    remoteName: string,
    branches: readonly string[],
  ) {
    const refs = branches.map((branch) => remoteTrackingRef(remoteName, branch));
    const resolved = yield* fastRefs.resolveRemoteTrackingOidsFast(gitCommonDir, refs);
    const shas = new Map<string, string | null>();
    const unresolved: string[] = [];
    for (const [index, branch] of branches.entries()) {
      const sha = resolved[index];
      if (sha === undefined) unresolved.push(branch);
      else shas.set(branch, sha);
    }
    if (unresolved.length === 0) return shas;

    // Send only unresolved refs on stdin to stay within the Windows command-line limit.
    const pending = unresolved.map((branch) => remoteTrackingRef(remoteName, branch));
    const result = yield* executeGit(
      "GitVcsDriver.readMissingTrackingRefs",
      gitCommonDirMetadataCwd(gitCommonDir),
      ["--git-dir", gitCommonDir, "cat-file", "--batch-check=%(objectname)"],
      { stdin: pending.join("\n") + "\n", env: { GIT_NO_LAZY_FETCH: "1" }, timeoutMs: 5_000 },
    ).pipe(Effect.orElseSucceed(() => null));
    const lines = result?.stdout.trimEnd().split(/\r?\n/u);
    if (lines?.length !== pending.length) return shas;
    for (const [index, branch] of unresolved.entries()) {
      const line = lines[index]!;
      if (line === `${pending[index]} missing`) shas.set(branch, null);
      else if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(line)) shas.set(branch, line);
    }
    return shas;
  });

  const markMissingRemoteBranches = Effect.fnUntraced(function* (
    gitCommonDir: string,
    remoteName: string,
    branches: readonly string[],
    nowMs: number,
    pushGenSnapshot: ReadonlyMap<string, number>,
  ) {
    const scopeKey = statusRemoteScopeKey(gitCommonDir, remoteName);
    const trackingShas = yield* readTrackingShas(gitCommonDir, remoteName, branches);
    let scope = missingStatusRemoteBranches.get(scopeKey);
    for (const branch of branches) {
      const trackingSha = trackingShas.get(branch);
      if (trackingSha === undefined) continue;
      if (getStatusRemoteBranchPushGen(scopeKey, branch) !== pushGenSnapshot.get(branch)) {
        // A push published this branch while the fetch/probe was in flight.
        continue;
      }
      if (!scope) {
        if (missingStatusRemoteBranches.size >= STATUS_UPSTREAM_MAX_TRACKED_SCOPES) {
          const oldestScope = missingStatusRemoteBranches.keys().next().value;
          if (oldestScope !== undefined) missingStatusRemoteBranches.delete(oldestScope);
        }
        scope = new Map();
        missingStatusRemoteBranches.set(scopeKey, scope);
      }
      scope.delete(branch);
      scope.set(branch, { markedAtMs: nowMs, trackingSha });
      statusRemoteBranchStates.get(scopeKey)?.delete(branch);
      if (scope.size > STATUS_UPSTREAM_MAX_TRACKED_BRANCHES_PER_SCOPE) {
        const oldestBranch = scope.keys().next().value;
        if (oldestBranch !== undefined) scope.delete(oldestBranch);
      }
    }
  });

  const clearMissingRemoteBranches = (scopeKey: string, branches: Iterable<string>): void => {
    const scope = missingStatusRemoteBranches.get(scopeKey);
    if (!scope) return;
    for (const branch of branches) {
      scope.delete(branch);
    }
    if (scope.size === 0) missingStatusRemoteBranches.delete(scopeKey);
  };

  const recordRecentStatusBranch = (scopeKey: string, branch: string, nowMs: number): void => {
    let scope = recentStatusRemoteBranches.get(scopeKey);
    if (!scope) {
      if (recentStatusRemoteBranches.size >= STATUS_UPSTREAM_MAX_TRACKED_SCOPES) {
        const oldestScope = recentStatusRemoteBranches.keys().next().value;
        if (oldestScope !== undefined) recentStatusRemoteBranches.delete(oldestScope);
      }
      scope = new Map();
      recentStatusRemoteBranches.set(scopeKey, scope);
    }
    scope.delete(branch);
    scope.set(branch, nowMs);
    if (scope.size > STATUS_UPSTREAM_MAX_TRACKED_BRANCHES_PER_SCOPE) {
      const oldestBranch = scope.keys().next().value;
      if (oldestBranch !== undefined) scope.delete(oldestBranch);
    }
  };

  const getRecentStatusBranches = (scopeKey: string, nowMs: number): readonly string[] => {
    const scope = recentStatusRemoteBranches.get(scopeKey);
    if (!scope) return [];
    const cutoffMs = nowMs - STATUS_UPSTREAM_RECENT_BRANCH_TTL_MS;
    const active: string[] = [];
    for (const [branch, lastRequestedAtMs] of scope) {
      if (lastRequestedAtMs < cutoffMs) {
        scope.delete(branch);
        continue;
      }
      active.push(branch);
    }
    if (scope.size === 0) recentStatusRemoteBranches.delete(scopeKey);
    // Insertion order is oldest -> newest because recordRecentStatusBranch re-inserts.
    return active.toReversed();
  };

  const listExistingRemoteHeadBranches = (
    gitCommonDir: string,
    remoteName: string,
    branches: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlySet<string>, GitCommandError> => {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const lsRemoteArgs = [
      "--git-dir",
      gitCommonDir,
      "ls-remote",
      "--heads",
      "--",
      remoteName,
      ...branches.map((branch) => `refs/heads/${branch}`),
    ];
    return executeGit("GitVcsDriver.lsRemoteStatusBranches", fetchCwd, lsRemoteArgs, {
      allowNonZeroExit: true,
      env: { ...BACKGROUND_GIT_FETCH_ENV, LC_ALL: "C" },
      timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
    }).pipe(
      Effect.flatMap((result) => {
        if (result.exitCode !== 0) {
          return createGitCommandError(
            "GitVcsDriver.lsRemoteStatusBranches",
            fetchCwd,
            lsRemoteArgs,
            result.stderr.trim() || "git ls-remote upstream status failed",
          );
        }
        const existing = new Set<string>();
        for (const line of result.stdout.split(/\r?\n/u)) {
          const tabIndex = line.indexOf("\t");
          if (tabIndex < 0) continue;
          const ref = line.slice(tabIndex + 1).trim();
          if (ref.startsWith("refs/heads/")) {
            existing.add(ref.slice("refs/heads/".length));
          }
        }
        return Effect.succeed<ReadonlySet<string>>(existing);
      }),
    );
  };

  // Read only worktree HEAD files and keep a bounded window (root checkout
  // first, then newest worktree HEAD mtimes). A brief snapshot keeps concurrent
  // callers from walking the directory together and avoids dragging hundreds of
  // dormant worktrees into status fetches.
  const checkedOutBranches = yield* Cache.make<string, readonly string[]>({
    capacity: 64,
    timeToLive: Duration.seconds(5),
    lookup: (commonDir) =>
      Effect.gen(function* () {
        const dir = path.join(commonDir, "worktrees");
        const names = yield* fileSystem.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
        if (names.length === 0) return [];
        const roots = [
          { root: commonDir, isMain: true },
          ...names.map((name) => ({ root: path.join(dir, name), isMain: false })),
        ];
        const entries = yield* Effect.forEach(
          roots,
          ({ root, isMain }) =>
            Effect.gen(function* () {
              const headPath = path.join(root, "HEAD");
              const head = yield* fileSystem
                .readFileString(headPath)
                .pipe(Effect.orElseSucceed(() => ""));
              const branch = /^ref: refs\/heads\/(.+)/u.exec(head)?.[1]?.trim();
              if (!branch || !isSafeStatusBatchBranchName(branch)) return null;
              if (isMain) {
                return { branch, isMain: true, mtimeMs: Number.POSITIVE_INFINITY };
              }
              const mtimeMs = yield* fileSystem.stat(headPath).pipe(
                Effect.map((info) =>
                  Option.map(info.mtime, (date) => date.getTime()).pipe(Option.getOrElse(() => 0)),
                ),
                Effect.orElseSucceed(() => 0),
              );
              return { branch, isMain: false, mtimeMs };
            }),
          { concurrency: 16 },
        );
        const valid = entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
        valid.sort((left, right) => {
          if (left.isMain !== right.isMain) return left.isMain ? -1 : 1;
          if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
          return left.branch.localeCompare(right.branch);
        });
        const unique: string[] = [];
        const seen = new Set<string>();
        for (const entry of valid) {
          if (seen.has(entry.branch)) continue;
          seen.add(entry.branch);
          unique.push(entry.branch);
          if (unique.length >= STATUS_UPSTREAM_MAX_BATCH_BRANCHES) break;
        }
        return unique;
      }),
  });

  const refreshStatusUpstreamIfStale = Effect.fn("refreshStatusUpstreamIfStale")(function* (
    reads: StatusReads,
    maxAgeMs?: number,
  ) {
    const upstream = yield* reads.upstream;
    if (!upstream) return false;
    const gitCommonDir = yield* reads.gitCommonDir;
    const { remoteName, branchName } = upstream;
    const scopeKey = statusRemoteScopeKey(gitCommonDir, remoteName);
    const effectiveMaxAgeMs = maxAgeMs ?? Duration.toMillis(STATUS_UPSTREAM_REFRESH_INTERVAL);
    const slowWaitLimitMs = Duration.toMillis(STATUS_READS_FETCH_WAIT_LIMIT);

    const didSlowWait = () =>
      Clock.currentTimeMillis.pipe(
        Effect.map((nowMs) => nowMs - reads.createdAtMs > slowWaitLimitMs),
      );

    return yield* getStatusRemoteScopeSemaphore(scopeKey).withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const existingState = getStatusRemoteBranchState(scopeKey, branchName);
        if (existingState !== null && nowMs - existingState.fetchedAtMs <= effectiveMaxAgeMs) {
          recordRecentStatusBranch(scopeKey, branchName, nowMs);
          return (
            existingState.fetchNumber > reads.fetchesFinishedBefore ||
            nowMs - reads.createdAtMs > slowWaitLimitMs
          );
        }

        const failureCooldown = getStatusRemoteFailureCooldown(scopeKey, nowMs);
        if (failureCooldown !== null) {
          return yield* failureCooldown.error;
        }

        // Re-probe an active branch sooner than we let it join a sibling's fetch.
        // A shell push can restore either one before its timer runs out.
        const missing = missingStatusRemoteBranches.get(scopeKey);
        if (missing) {
          const shas = yield* readTrackingShas(gitCommonDir, remoteName, [...missing.keys()]);
          for (const [branch, entry] of missing) {
            const current = shas.get(branch);
            if (
              nowMs - entry.markedAtMs >= STATUS_UPSTREAM_MISSING_SIBLING_TTL_MS ||
              (current !== undefined && current !== entry.trackingSha)
            ) {
              missing.delete(branch);
            }
          }
          if (missing.size === 0) missingStatusRemoteBranches.delete(scopeKey);
          const owner = missing.get(branchName);
          if (owner && nowMs - owner.markedAtMs < STATUS_UPSTREAM_MISSING_OWNER_TTL_MS) {
            return nowMs - reads.createdAtMs > slowWaitLimitMs;
          }
        }
        recordRecentStatusBranch(scopeKey, branchName, nowMs);

        const branches = new Set<string>([branchName]);
        let batchRefspecChars = remoteBranchFetchRefspec(remoteName, branchName).length;
        const tryAddBatchBranch = (target: string): boolean => {
          if (branches.has(target)) return true;
          if (branches.size >= STATUS_UPSTREAM_MAX_BATCH_BRANCHES) return false;
          const addedChars = remoteBranchFetchRefspec(remoteName, target).length + 1;
          if (batchRefspecChars + addedChars > STATUS_UPSTREAM_MAX_BATCH_REFSPEC_CHARS) {
            return false;
          }
          branches.add(target);
          batchRefspecChars += addedChars;
          return true;
        };

        const config = yield* reads.config.pipe(Effect.orElseSucceed(() => null));
        if (
          config?.get(`remote.${remoteName}.fetch`) === remoteBranchFetchRefspec(remoteName, "*")
        ) {
          for (const recent of getRecentStatusBranches(scopeKey, nowMs)) {
            if (branches.size >= STATUS_UPSTREAM_MAX_BATCH_BRANCHES) break;
            if (recent === branchName || !isSafeStatusBatchBranchName(recent)) continue;
            if (missing?.has(recent)) continue;
            if (isStatusRemoteBranchFresh(scopeKey, recent, nowMs, effectiveMaxAgeMs)) continue;
            tryAddBatchBranch(recent);
          }
          // Inspect only the fixed top-N checked-out window and count both fresh
          // and missing entries against the slot budget so older dormant worktrees
          // never backfill on later refreshes.
          let windowSlotsUsed = branches.size;
          for (const branch of yield* Cache.get(checkedOutBranches, gitCommonDir)) {
            if (
              branches.size >= STATUS_UPSTREAM_MAX_BATCH_BRANCHES ||
              windowSlotsUsed >= STATUS_UPSTREAM_MAX_BATCH_BRANCHES
            ) {
              break;
            }
            if (config.get(`branch.${branch}.remote`) !== remoteName) continue;
            const merge = config.get(`branch.${branch}.merge`);
            if (!merge?.startsWith("refs/heads/")) continue;
            const target = merge.slice("refs/heads/".length);
            if (!isSafeStatusBatchBranchName(target) || branches.has(target)) continue;
            windowSlotsUsed += 1;
            if (isStatusRemoteBranchFresh(scopeKey, target, nowMs, effectiveMaxAgeMs)) continue;
            if (missing?.has(target)) continue;
            tryAddBatchBranch(target);
          }
        }

        const runBatchFetch = (list: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            yield* fetchRemoteForStatus(gitCommonDir, remoteName, list);
            const fetchNowMs = yield* Clock.currentTimeMillis;
            const fetchNumber = ++finishedStatusFetches;
            clearMissingRemoteBranches(scopeKey, list);
            statusRemoteFailureCooldowns.delete(scopeKey);
            recordStatusRemoteBranchStates(scopeKey, list, fetchNowMs, fetchNumber);
            return fetchNumber > reads.fetchesFinishedBefore;
          });

        const initialList = [...branches].sort();
        const initialPushGens = snapshotBranchPushGens(scopeKey, initialList);
        const firstResult = yield* Effect.result(runBatchFetch(initialList));
        if (Result.isSuccess(firstResult)) {
          return firstResult.success;
        }

        const firstMissing = extractMissingRemoteRef(firstResult.failure.detail, branches);
        if (!firstMissing) {
          recordStatusRemoteFailureCooldown(
            scopeKey,
            firstResult.failure,
            yield* Clock.currentTimeMillis,
          );
          return yield* firstResult.failure;
        }

        yield* markMissingRemoteBranches(
          gitCommonDir,
          remoteName,
          [firstMissing],
          yield* Clock.currentTimeMillis,
          initialPushGens,
        );
        branches.delete(firstMissing);

        // Probe remaining candidates in one ls-remote round-trip whenever multiple
        // branches remain (or when the caller itself failed out of a multi-branch
        // batch) so deleted siblings are suppressed together instead of one by one.
        const remainingSorted = [...branches].sort();
        const probeCandidates = remainingSorted.filter((branch) => isSafeLsRemotePattern(branch));
        const shouldProbe =
          probeCandidates.length >= 1 &&
          (firstMissing === branchName || remainingSorted.length >= 2);
        if (shouldProbe) {
          const probePushGens = snapshotBranchPushGens(scopeKey, probeCandidates);
          const existingResult = yield* Effect.result(
            listExistingRemoteHeadBranches(gitCommonDir, remoteName, probeCandidates),
          );
          if (Result.isFailure(existingResult)) {
            branches.clear();
            if (firstMissing !== branchName) branches.add(branchName);
          } else {
            const existing = existingResult.success;
            const probeNowMs = yield* Clock.currentTimeMillis;
            const missingFromProbe = probeCandidates.filter((branch) => !existing.has(branch));
            if (missingFromProbe.length > 0) {
              yield* markMissingRemoteBranches(
                gitCommonDir,
                remoteName,
                missingFromProbe,
                probeNowMs,
                probePushGens,
              );
              for (const missingBranch of missingFromProbe) {
                branches.delete(missingBranch);
              }
            }
            const confirmedFromProbe = probeCandidates.filter((branch) => existing.has(branch));
            if (confirmedFromProbe.length > 0) {
              clearMissingRemoteBranches(scopeKey, confirmedFromProbe);
            }
          }
        }

        if (firstMissing === branchName || !branches.has(branchName)) {
          return yield* didSlowWait();
        }

        const retryList = [...branches].sort();
        const retryPushGens = snapshotBranchPushGens(scopeKey, retryList);
        const secondResult = yield* Effect.result(runBatchFetch(retryList));
        if (Result.isSuccess(secondResult)) {
          return secondResult.success;
        }

        const secondMissing = extractMissingRemoteRef(secondResult.failure.detail, branches);
        if (!secondMissing) {
          recordStatusRemoteFailureCooldown(
            scopeKey,
            secondResult.failure,
            yield* Clock.currentTimeMillis,
          );
          return yield* secondResult.failure;
        }

        yield* markMissingRemoteBranches(
          gitCommonDir,
          remoteName,
          [secondMissing],
          yield* Clock.currentTimeMillis,
          retryPushGens,
        );
        if (secondMissing === branchName || retryList.length <= 1) {
          return yield* didSlowWait();
        }

        // Final bounded single-branch fallback in case another branch disappeared
        // between ls-remote and the retry fetch.
        const finalPushGens = snapshotBranchPushGens(scopeKey, [branchName]);
        const finalResult = yield* Effect.result(runBatchFetch([branchName]));
        if (Result.isSuccess(finalResult)) {
          return finalResult.success;
        }

        const finalMissing = extractMissingRemoteRef(
          finalResult.failure.detail,
          new Set([branchName]),
        );
        if (finalMissing) {
          yield* markMissingRemoteBranches(
            gitCommonDir,
            remoteName,
            [finalMissing],
            yield* Clock.currentTimeMillis,
            finalPushGens,
          );
          return yield* didSlowWait();
        }
        recordStatusRemoteFailureCooldown(
          scopeKey,
          finalResult.failure,
          yield* Clock.currentTimeMillis,
        );
        return yield* finalResult.failure;
      }),
    );
  });

  const refreshStatusUpstreamInBackgroundBestEffort = Effect.fn(
    "refreshStatusUpstreamInBackgroundBestEffort",
  )(function* (cwd: string) {
    yield* makeStatusReads(cwd).pipe(
      Effect.flatMap((reads) => refreshStatusUpstreamIfStale(reads)),
      Effect.catchIf(isMissingGitCwdError, () => Effect.void),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(backgroundScope),
      Effect.asVoid,
    );
  });

  const fetchRemoteRefsForRemote = Effect.fn("fetchRemoteRefsForRemote")(function* (
    gitCommonDir: string,
    remoteName: string,
  ) {
    const prune = (yield* readServerSettings()).gitFetchPrune;
    yield* withGitMutationPermitForCommonDir(
      gitCommonDir,
      Effect.gen(function* () {
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        const branchArgs = [
          "--git-dir",
          gitCommonDir,
          "-c",
          "gc.auto=0",
          "fetch",
          GIT_FETCH_NO_WRITE_FETCH_HEAD,
          "--quiet",
          "--no-tags",
          "--no-prune-tags",
          // Ignore configured tracking destinations, which can include local tags.
          "--refmap=",
          prune ? "--prune" : "--no-prune",
          "--",
          remoteName,
          `+refs/heads/*:refs/remotes/${remoteName}/*`,
        ];
        const result = yield* executeGit(
          "GitVcsDriver.fetchRemoteRefsForRemote",
          fetchCwd,
          branchArgs,
          {
            allowNonZeroExit: true,
            env: BACKGROUND_GIT_FETCH_ENV,
            timeoutMs: Duration.toMillis(REMOTE_REFS_REFRESH_TIMEOUT),
          },
        );
        if (result.exitCode !== 0) {
          return yield* createGitCommandError(
            "GitVcsDriver.fetchRemoteRefsForRemote",
            fetchCwd,
            branchArgs,
            result.stderr.trim() || "git fetch remote refs failed",
          );
        }
      }),
    );
  });

  const fetchRemoteTagsForRemote = Effect.fn("fetchRemoteTagsForRemote")(function* (
    gitCommonDir: string,
    remoteName: string,
  ) {
    const cwd = path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const run = Effect.fnUntraced(function* (operation: string, args: string[], stdin?: string) {
      const result = yield* executeGit(operation, cwd, ["--git-dir", gitCommonDir, ...args], {
        allowNonZeroExit: true,
        env: { ...BACKGROUND_GIT_FETCH_ENV, LC_ALL: "C" },
        timeoutMs: Duration.toMillis(REMOTE_REFS_REFRESH_TIMEOUT),
        maxOutputBytes: LIST_REFS_MAX_OUTPUT_BYTES,
        ...(stdin === undefined ? {} : { stdin }),
      });
      if (result.exitCode !== 0 || result.stdoutTruncated) {
        const reason = result.stdoutTruncated
          ? "truncated tag listing"
          : tagRefreshDiagnostic(result.stderr);
        return yield* createGitCommandError(
          operation,
          cwd,
          [],
          `exit ${result.exitCode}: ${reason}`,
        );
      }
      return result.stdout;
    });
    yield* Effect.gen(function* () {
      const remote = yield* run("GitVcsDriver.listRemoteTags", [
        "ls-remote",
        "--tags",
        "--refs",
        "--",
        remoteName,
      ]);
      if (!remote) return;
      const local = yield* run("GitVcsDriver.listLocalTags", [
        "for-each-ref",
        "--format=%(refname)",
        "refs/tags/",
      ]);
      for (const batch of missingTagBatches(remote, local)) {
        // Keep ref names off the Windows command line, even for a single very long tag.
        // Let status and other mutations run between batches on a cold repository.
        yield* withGitMutationPermitForCommonDir(
          gitCommonDir,
          run(
            "GitVcsDriver.fetchRemoteTagsForRemote",
            [
              "fetch",
              GIT_FETCH_NO_WRITE_FETCH_HEAD,
              "--no-progress",
              "--no-tags",
              "--no-prune",
              "--no-prune-tags",
              "--refmap=",
              "--stdin",
              "--",
              remoteName,
            ],
            batch.join("\n") + "\n",
          ),
        );
      }
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Git tag refresh failed", {
          remote: sanitizeRemoteName(remoteName).slice(0, 100),
          operation: error.operation,
          detail: error.detail.startsWith("exit ")
            ? error.detail
            : tagRefreshDiagnostic(error.detail),
        }),
      ),
    );
  });

  const refreshRemoteRefsCacheEntry = Effect.fn("refreshRemoteRefsCacheEntry")(function* (
    gitCommonDir: string,
    kind: RemoteRefKind,
  ) {
    const metadataCwd = gitCommonDirMetadataCwd(gitCommonDir);
    const remoteNamesResult = yield* executeGit(
      "GitVcsDriver.refreshRemoteRefs.remoteNames",
      metadataCwd,
      ["--git-dir", gitCommonDir, "remote"],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    );
    if (remoteNamesResult.exitCode !== 0) {
      return yield* createGitCommandError(
        "GitVcsDriver.refreshRemoteRefs.remoteNames",
        metadataCwd,
        ["--git-dir", gitCommonDir, "remote"],
        remoteNamesResult.stderr.trim() || "git remote failed",
      );
    }

    const remoteNames = parseRemoteNames(remoteNamesResult.stdout);
    if (remoteNames.length === 0) return;
    if (kind === "tags") {
      // A broken remote must not cancel discovery on the others.
      const results = yield* Effect.forEach(remoteNames, (name) =>
        Effect.result(fetchRemoteTagsForRemote(gitCommonDir, name)),
      );
      const failed = results.find(Result.isFailure);
      if (failed) return yield* failed.failure;
      return;
    }
    yield* Effect.forEach(
      remoteNames,
      (remoteName) => fetchRemoteRefsForRemote(gitCommonDir, remoteName),
      { discard: true, concurrency: "unbounded" },
    ).pipe(Effect.ensuring(markRemoteRefsFetchedByCommonDir(gitCommonDir)));
  });

  const remoteRefs = yield* makeRemoteRefsRefresh(refreshRemoteRefsCacheEntry);
  const refreshRemoteRefs = (
    cwd: string,
    options?: { readonly includeTags?: boolean; readonly force?: boolean },
  ) =>
    remoteRefs.refresh(
      resolveGitCommonDir(cwd).pipe(
        Effect.tap((gitCommonDir) =>
          Effect.sync(() => {
            if (!options?.force) return;
            const prefix = statusRemoteScopeKey(gitCommonDir, "");
            for (const key of missingStatusRemoteBranches.keys()) {
              if (key.startsWith(prefix)) missingStatusRemoteBranches.delete(key);
            }
          }),
        ),
      ),
      options,
    );

  const refreshRemoteRefsIfStale = (cwd: string, options?: { readonly includeTags?: boolean }) =>
    refreshRemoteRefs(cwd, options);

  const refreshRemoteRefsBestEffort = (
    operation: string,
    cwd: string,
    options?: { readonly includeTags?: boolean },
  ) =>
    refreshRemoteRefsIfStale(cwd, options).pipe(
      Effect.catchIf(isMissingGitCwdError, () => Effect.void),
      Effect.catch((error) =>
        Effect.logWarning(`${operation}: remote ref refresh failed for ${cwd}: ${error.message}`),
      ),
    );

  const refreshRemoteRefsInBackgroundBestEffort = (
    operation: string,
    cwd: string,
    options?: { readonly includeTags?: boolean },
  ) =>
    refreshRemoteRefsBestEffort(operation, cwd, options).pipe(
      Effect.forkIn(backgroundScope),
      Effect.asVoid,
    );

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    executeGit(
      "GitVcsDriver.resolveDefaultBranchName",
      cwd,
      ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
      }),
    );

  const remoteBranchExists = (
    cwd: string,
    remoteName: string,
    refName: string,
  ): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.remoteBranchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${remoteName}/${refName}`],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const listRemoteNames = (cwd: string): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNamesInGitOrder),
    );

  // A config git cannot read leaves every setting unset, as `git config --get`
  // would report it.
  const readConfigSnapshot = Effect.fn("readConfigSnapshot")(function* (cwd: string) {
    const result = yield* executeGit(
      "GitVcsDriver.readConfigSnapshot",
      cwd,
      ["config", "-z", "--list"],
      { allowNonZeroExit: true },
    );
    return parseGitConfigList(result.exitCode === 0 ? result.stdout : "");
  });

  const makeStatusReads = Effect.fn("makeStatusReads")(function* (
    cwd: string,
    options?: { readonly gitCommonDir?: string | null },
  ) {
    const createdAtMs = yield* Clock.currentTimeMillis;
    const fetchesFinishedBefore = finishedStatusFetches;
    const config = yield* Effect.cached(readConfigSnapshot(cwd));
    // Config answers when it gives origin a URL, which is the common case.
    // Otherwise ask git as before: it still counts an origin that has
    // settings but no URL, and one kept in the older `.git/remotes` files.
    const originUrlConfigured = config.pipe(
      Effect.map((snapshot) => snapshot.get("remote.origin.url") !== null),
      Effect.orElseSucceed(() => false),
    );
    const remoteNames = yield* Effect.cached(
      Effect.gen(function* () {
        return (yield* originUrlConfigured)
          ? (yield* config).remoteNames
          : yield* listRemoteNames(cwd);
      }).pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([]))),
    );
    const hasOriginRemote = yield* Effect.cached(
      Effect.gen(function* () {
        if (yield* originUrlConfigured) {
          return true;
        }
        const result = yield* executeGit(
          "GitVcsDriver.originRemoteExists",
          cwd,
          ["remote", "get-url", "origin"],
          { allowNonZeroExit: true },
        );
        return result.exitCode === 0;
      }).pipe(Effect.orElseSucceed(() => false)),
    );
    const originDefaultBranch = yield* Effect.cached(resolveDefaultBranchName(cwd, "origin"));
    const knownGitCommonDir = options?.gitCommonDir;
    return {
      createdAtMs,
      fetchesFinishedBefore,
      config,
      remoteNames,
      hasOriginRemote,
      primaryRemoteName: Effect.gen(function* () {
        return (yield* hasOriginRemote) ? "origin" : ((yield* remoteNames)[0] ?? null);
      }),
      upstream: yield* Effect.cached(readCurrentUpstream(cwd, remoteNames)),
      gitCommonDir:
        knownGitCommonDir !== undefined && knownGitCommonDir !== null
          ? Effect.succeed(knownGitCommonDir)
          : yield* Effect.cached(resolveGitCommonDir(cwd)),
      defaultBranch: (remoteName) =>
        remoteName === "origin" ? originDefaultBranch : resolveDefaultBranchName(cwd, remoteName),
    } satisfies StatusReads;
  });

  /**
   * Reads raw `<gitDir>/HEAD` from disk (following linked worktree `gitdir:`
   * pointers) without spawning git. Used to verify that the checked-out branch
   * did not change across a background fetch before reusing branch-sensitive
   * git config (`[includeIf "onbranch:..."]`).
   */
  const readCheckoutHeadContents = (cwd: string): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      let directory = path.resolve(cwd);
      while (true) {
        const dotGit = path.join(directory, ".git");
        const info = yield* fileSystem.stat(dotGit).pipe(Effect.orElseSucceed(() => null));
        if (info !== null) {
          let gitDir: string | null = null;
          if (info.type === "Directory") {
            gitDir = dotGit;
          } else if (info.type === "File") {
            const contents = yield* fileSystem
              .readFileString(dotGit)
              .pipe(Effect.orElseSucceed(() => null));
            const pointer = contents?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
            if (pointer) {
              gitDir = path.isAbsolute(pointer) ? pointer : path.resolve(directory, pointer);
            }
          }
          if (gitDir === null) return null;
          return yield* fileSystem
            .readFileString(path.join(gitDir, "HEAD"))
            .pipe(Effect.orElseSucceed(() => null));
        }
        const parent = path.dirname(directory);
        if (parent === directory) return null;
        directory = parent;
      }
    });

  /**
   * Reuses static repo-level reads across a background status fetch. Only
   * reuses `config` and remote lists when `HEAD` stayed identical across the
   * fetch so `[includeIf "onbranch:..."]` config changes on a concurrent branch
   * switch are never missed. Always re-reads `upstream` and `defaultBranch`.
   */
  const postFetchStatusReads = Effect.fn("postFetchStatusReads")(function* (
    cwd: string,
    previous: StatusReads,
    headUnchanged: boolean,
  ) {
    if (!headUnchanged) {
      const knownCommonDir = yield* previous.gitCommonDir.pipe(Effect.orElseSucceed(() => null));
      return yield* makeStatusReads(
        cwd,
        knownCommonDir !== null ? { gitCommonDir: knownCommonDir } : undefined,
      );
    }
    const createdAtMs = yield* Clock.currentTimeMillis;
    const fetchesFinishedBefore = finishedStatusFetches;
    const originDefaultBranch = yield* Effect.cached(resolveDefaultBranchName(cwd, "origin"));
    return {
      createdAtMs,
      fetchesFinishedBefore,
      config: previous.config,
      remoteNames: previous.remoteNames,
      hasOriginRemote: previous.hasOriginRemote,
      primaryRemoteName: previous.primaryRemoteName,
      upstream: yield* Effect.cached(readCurrentUpstream(cwd, previous.remoteNames)),
      gitCommonDir: previous.gitCommonDir,
      defaultBranch: (remoteName) =>
        remoteName === "origin" ? originDefaultBranch : resolveDefaultBranchName(cwd, remoteName),
    } satisfies StatusReads;
  });

  const initialStatusReads = (cwd: string) =>
    Effect.gen(function* () {
      const pair = yield* pairedStatusReads;
      if (!pair) return yield* makeStatusReads(cwd);

      // Constructing the lazy queries does no I/O. Check the map after the
      // last yield so both fibers always pick the same set.
      const fresh = yield* makeStatusReads(cwd);
      const existing = pair.get(cwd);
      if (
        existing &&
        existing.fetchesFinishedBefore === fresh.fetchesFinishedBefore &&
        fresh.createdAtMs - existing.createdAtMs <= Duration.toMillis(STATUS_READS_FETCH_WAIT_LIMIT)
      ) {
        return existing;
      }
      pair.set(cwd, fresh);
      return fresh;
    });

  const resolvePublishBranchName = Effect.fn("resolvePublishBranchName")(function* (
    cwd: string,
    branchName: string,
  ) {
    const remoteNames = yield* listRemoteNames(cwd).pipe(Effect.catch(() => Effect.succeed([])));
    const parsedRemoteRef = parseRemoteRefWithRemoteNames(branchName, remoteNames);
    return parsedRemoteRef?.branchName ?? branchName;
  });

  const resolvePrimaryRemoteName = Effect.fn("resolvePrimaryRemoteName")(function* (cwd: string) {
    const primaryRemoteName = yield* (yield* makeStatusReads(cwd)).primaryRemoteName;
    if (primaryRemoteName !== null) {
      return primaryRemoteName;
    }
    return yield* createGitCommandError(
      "GitVcsDriver.resolvePrimaryRemoteName",
      cwd,
      ["remote"],
      "No git remote is configured for this repository.",
    );
  });

  const resolveExplicitPushRemoteName = (
    config: GitConfigSnapshot | undefined,
    refName: string | null,
  ): string | null => {
    if (!config || !refName) {
      return null;
    }
    const branchPushRemote = config.get(`branch.${refName}.pushRemote`)?.trim() ?? "";
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }
    const pushDefaultRemote = config.get("remote.pushDefault")?.trim() ?? "";
    return pushDefaultRemote.length > 0 ? pushDefaultRemote : null;
  };

  /**
   * Resolves where pushes for `branch` land without mutating upstream config.
   * In a triangular workflow (`branch.<name>.pushRemote` or `remote.pushDefault`
   * targeting a different remote than `@{upstream}`), reads the tracking ref on
   * that push remote rather than conflating it with the pull upstream.
   */
  const resolveBranchPushDestination = Effect.fn("resolveBranchPushDestination")(function* (input: {
    readonly cwd: string;
    readonly branch: string | null;
    readonly reads: StatusReads;
    readonly upstream: {
      readonly upstreamRef: string;
      readonly remoteName: string;
      readonly branchName: string;
    } | null;
    readonly upstreamHeadSha?: string | null;
  }) {
    if (!input.branch) {
      return {
        remoteName: null as string | null,
        branchName: null as string | null,
        pushRef: null as string | null,
        pushHeadSha: null as string | null,
        isTriangular: false,
        hasDistinctPushRemote: false,
      };
    }

    const config = yield* input.reads.config.pipe(Effect.orElseSucceed(() => undefined));
    const explicitPushRemote = resolveExplicitPushRemoteName(config, input.branch);
    const upstreamRemoteName =
      input.upstream?.remoteName ?? config?.get(`branch.${input.branch}.remote`)?.trim() ?? null;
    const baselineRemoteName =
      upstreamRemoteName ??
      (yield* input.reads.primaryRemoteName.pipe(Effect.catch(() => Effect.succeed(null))));

    if (explicitPushRemote === null || explicitPushRemote === baselineRemoteName) {
      return {
        remoteName: input.upstream?.remoteName ?? explicitPushRemote,
        branchName: input.upstream?.branchName ?? null,
        pushRef: input.upstream?.upstreamRef ?? null,
        pushHeadSha: input.upstreamHeadSha ?? null,
        isTriangular: false,
        hasDistinctPushRemote: false,
      };
    }

    const remoteNames = yield* input.reads.remoteNames;
    const longestFirst = remoteNames.toSorted((left, right) => right.length - left.length);
    const atPush = yield* executeGit(
      "GitVcsDriver.resolveBranchPushDestination.atPush",
      input.cwd,
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{push}"],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
      Effect.catch(() => Effect.succeed("")),
    );
    const parsedAtPush =
      atPush.length > 0 && atPush !== "@{push}"
        ? (parseUpstreamRefWithRemoteNames(atPush, longestFirst) ??
          parseUpstreamRefByFirstSeparator(atPush))
        : null;
    const fallbackPushBranch = input.branch;
    const pushBranch =
      parsedAtPush && parsedAtPush.remoteName === explicitPushRemote
        ? parsedAtPush.branchName
        : fallbackPushBranch;
    const candidatePushRef = `${explicitPushRemote}/${pushBranch}`;
    const pushHead = yield* executeGit(
      "GitVcsDriver.resolveBranchPushDestination.head",
      input.cwd,
      ["rev-parse", "--verify", "--quiet", `refs/remotes/${candidatePushRef}^{commit}`],
      { allowNonZeroExit: true },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    const pushHeadValue = pushHead?.exitCode === 0 ? pushHead.stdout.trim() : "";
    const pushHeadSha = pushHeadValue.length > 0 ? pushHeadValue : null;

    return {
      remoteName: explicitPushRemote,
      branchName: pushBranch,
      pushRef: pushHeadSha !== null ? candidatePushRef : null,
      pushHeadSha,
      isTriangular: input.upstream !== null,
      hasDistinctPushRemote: true,
    };
  });

  const readRefDivergence = (cwd: string, ref: string) =>
    executeGit(
      "GitVcsDriver.readRefDivergence",
      cwd,
      ["rev-list", "--left-right", "--count", `HEAD...${ref}`],
      {
        allowNonZeroExit: true,
      },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return { ahead: 0, behind: 0 };
        }
        const [aheadRaw, behindRaw] = result.stdout.trim().split(/\s+/);
        const parsedAhead = Number.parseInt(aheadRaw ?? "0", 10);
        const parsedBehind = Number.parseInt(behindRaw ?? "0", 10);
        return {
          ahead: Number.isFinite(parsedAhead) ? Math.max(0, parsedAhead) : 0,
          behind: Number.isFinite(parsedBehind) ? Math.max(0, parsedBehind) : 0,
        };
      }),
      Effect.catch(() => Effect.succeed({ ahead: 0, behind: 0 })),
    );

  /**
   * A checkout Git leaves alone because another account owns its folder, with
   * the command Git gives for trusting it. Null for every other folder.
   */
  const readUntrustedRepository: NonNullable<
    GitVcsDriver.GitVcsDriverShape["readUntrustedRepository"]
  > = (cwd) =>
    Effect.gen(function* () {
      if ((yield* readCheckoutHeadContents(cwd)) === null) return null;
      const result = yield* executeGit(
        "GitVcsDriver.readUntrustedRepository",
        cwd,
        ["rev-parse", "--git-dir"],
        { allowNonZeroExit: true, timeoutMs: 5_000 },
      );
      if (result.exitCode === 0) return null;
      const trustCommand = /^\s*(git config --global --add safe\.directory \S.*?)\s*$/mu.exec(
        result.stderr,
      )?.[1];
      return trustCommand === undefined ? null : { trustCommand };
    }).pipe(Effect.orElseSucceed(() => null));

  const resolvePushRemoteName = Effect.fn("resolvePushRemoteName")(function* (
    cwd: string,
    refName: string,
  ) {
    const branchPushRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.branchPushRemote",
      cwd,
      ["config", "--get", `branch.${refName}.pushRemote`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }

    const pushDefaultRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.remotePushDefault",
      cwd,
      ["config", "--get", "remote.pushDefault"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (pushDefaultRemote.length > 0) {
      return pushDefaultRemote;
    }

    // Set for a branch whose copy on the remote isn't there: a clone of an
    // empty repository, or a branch deleted on the remote.
    const branchRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.branchRemote",
      cwd,
      ["config", "--get", `branch.${refName}.remote`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    // An address can stand here in place of a remote's name.
    const isNamedRemote =
      branchRemote.length > 0 &&
      (yield* runGitStdout(
        "GitVcsDriver.resolvePushRemoteName.branchRemoteUrl",
        cwd,
        ["config", "--get", `remote.${branchRemote}.url`],
        true,
      ).pipe(Effect.map((stdout) => stdout.trim().length > 0)));
    if (isNamedRemote) {
      return branchRemote;
    }

    return yield* resolvePrimaryRemoteName(cwd).pipe(Effect.catch(() => Effect.succeed(null)));
  });

  const ensureRemote: GitVcsDriver.GitVcsDriverShape["ensureRemote"] = Effect.fn("ensureRemote")(
    function* (input) {
      const preferredName = sanitizeRemoteName(input.preferredName);
      const normalizedTargetUrl = normalizeRemoteUrl(input.url);
      const remoteFetchUrls = yield* runGitStdout(
        "GitVcsDriver.ensureRemote.listRemoteUrls",
        input.cwd,
        ["remote", "-v"],
      ).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));

      for (const [remoteName, remoteUrl] of remoteFetchUrls.entries()) {
        if (normalizeRemoteUrl(remoteUrl) === normalizedTargetUrl) {
          return remoteName;
        }
      }

      let remoteName = preferredName;
      let suffix = 1;
      while (remoteFetchUrls.has(remoteName)) {
        remoteName = `${preferredName}-${suffix}`;
        suffix += 1;
      }

      yield* runGit("GitVcsDriver.ensureRemote.add", input.cwd, [
        "remote",
        "add",
        remoteName,
        input.url,
      ]);
      return remoteName;
    },
  );

  /**
   * The branch a branch is compared against when it has no upstream, by git
   * alone: its recorded merge base, else the remote's default, else main or
   * master. `ref` is what git reads (the remote-tracking copy when only the
   * remote has it); `branch` is its name.
   */
  const resolveBaseBranchCandidate = Effect.fn("resolveBaseBranchCandidate")(function* (
    cwd: string,
    refName: string,
    reads?: StatusReads,
  ) {
    const statusReads = reads ?? (yield* makeStatusReads(cwd));
    const configuredBaseBranch = (yield* statusReads.config).get(`branch.${refName}.gh-merge-base`);
    const primaryRemoteName = yield* statusReads.primaryRemoteName;
    const defaultBranch =
      primaryRemoteName === null ? null : yield* statusReads.defaultBranch(primaryRemoteName);
    const candidates = [configuredBaseBranch, defaultBranch, ...DEFAULT_BASE_BRANCH_CANDIDATES];

    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }

      const remotePrefix =
        primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
      const normalizedCandidate = candidate.startsWith("origin/")
        ? candidate.slice("origin/".length)
        : remotePrefix && candidate.startsWith(remotePrefix)
          ? candidate.slice(remotePrefix.length)
          : candidate;
      if (normalizedCandidate.length === 0 || normalizedCandidate === refName) {
        continue;
      }

      if (yield* branchExists(cwd, normalizedCandidate)) {
        return { branch: normalizedCandidate, ref: normalizedCandidate };
      }

      if (
        primaryRemoteName &&
        (yield* remoteBranchExists(cwd, primaryRemoteName, normalizedCandidate))
      ) {
        return {
          branch: normalizedCandidate,
          ref: `${primaryRemoteName}/${normalizedCandidate}`,
        };
      }
    }

    return null;
  });

  const resolveBaseBranchForNoUpstream = (cwd: string, refName: string, reads?: StatusReads) =>
    resolveBaseBranchCandidate(cwd, refName, reads).pipe(
      Effect.map((candidate) => candidate?.ref ?? null),
    );

  const resolveBaseBranchName: GitVcsDriver.GitVcsDriverShape["resolveBaseBranchName"] = (
    cwd,
    branch,
  ) =>
    resolveBaseBranchCandidate(cwd, branch).pipe(
      Effect.map((candidate) => candidate?.branch ?? null),
    );

  const computeAheadCountAgainstBase = Effect.fn("computeAheadCountAgainstBase")(function* (
    cwd: string,
    refName: string,
    reads: StatusReads,
  ) {
    const baseRef = yield* resolveBaseBranchForNoUpstream(cwd, refName, reads);
    if (!baseRef) {
      return 0;
    }

    const result = yield* executeGit(
      "GitVcsDriver.computeAheadCountAgainstBase",
      cwd,
      ["rev-list", "--count", `${baseRef}..HEAD`],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      return 0;
    }

    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  });

  /**
   * How far a branch is ahead when it isn't on the remote. The default branch,
   * and a branch with nothing to compare against, count the commits the remote
   * doesn't have: after a clone of an empty repository or a failed first push,
   * that is all of them.
   */
  const readDivergenceWithoutUpstream = Effect.fn("readDivergenceWithoutUpstream")(
    function* (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly isDefaultBranch: boolean;
      readonly reads: StatusReads;
    }) {
      const { cwd, branch, isDefaultBranch, reads } = input;
      if (!isDefaultBranch && (yield* resolveBaseBranchForNoUpstream(cwd, branch, reads))) {
        const aheadCount = yield* computeAheadCountAgainstBase(cwd, branch, reads);
        return { aheadCount, aheadOfDefaultCount: aheadCount, awaitsFirstPush: false };
      }
      const remoteName = yield* reads.primaryRemoteName;
      if (remoteName === null) {
        return { aheadCount: 0, aheadOfDefaultCount: 0, awaitsFirstPush: false };
      }
      const [unpushed, remoteRef] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.readDivergenceWithoutUpstream.count",
            cwd,
            ["rev-list", "--count", "HEAD", "--not", `--remotes=${remoteName}`],
            { allowNonZeroExit: true },
          ),
          executeGit(
            "GitVcsDriver.readDivergenceWithoutUpstream.remoteRefs",
            cwd,
            [
              ...WINDOWS_NO_LAZY_FETCH,
              "for-each-ref",
              "--count=1",
              "--format=%(refname)",
              `refs/remotes/${remoteName}/`,
            ],
            { allowNonZeroExit: true },
          ),
        ],
        { concurrency: "unbounded" },
      );
      const parsed = unpushed.exitCode === 0 ? Number.parseInt(unpushed.stdout.trim(), 10) : 0;
      return {
        aheadCount: Number.isFinite(parsed) ? Math.max(0, parsed) : 0,
        aheadOfDefaultCount: 0,
        awaitsFirstPush: remoteRef.exitCode === 0 && remoteRef.stdout.trim().length === 0,
      };
    },
    Effect.orElseSucceed(() => ({
      aheadCount: 0,
      aheadOfDefaultCount: 0,
      awaitsFirstPush: false,
    })),
  );

  // Remote-only status for background pollers: branch identity and upstream /
  // default-branch divergence via rev-parse + rev-list, never `git status` or
  // numstat working-tree scans.
  const readStatusDetailsRemote = Effect.fn("readStatusDetailsRemote")(function* (
    cwd: string,
    reads: StatusReads,
  ) {
    const branchResult = yield* executeGit(
      "GitVcsDriver.statusDetailsRemote.branch",
      cwd,
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { allowNonZeroExit: true },
    ).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));

    if (branchResult === null) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    // Before the first commit HEAD names a branch that doesn't exist yet, and
    // rev-parse refuses it. A failure here would hold back the whole status, so
    // the panel would go on offering "Initialize Git" right after it ran.
    const unbornBranch =
      branchResult.exitCode === 0
        ? null
        : yield* executeGit(
            "GitVcsDriver.statusDetailsRemote.unbornBranch",
            cwd,
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
            { allowNonZeroExit: true },
          ).pipe(
            Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          );
    if (branchResult.exitCode !== 0 && unbornBranch === null) {
      const stderr = branchResult.stderr.trim();
      return yield* createGitCommandError(
        "GitVcsDriver.statusDetailsRemote.branch",
        cwd,
        ["rev-parse", "--abbrev-ref", "HEAD"],
        stderr || "git branch lookup failed",
      );
    }

    const branchValue = unbornBranch ?? branchResult.stdout.trim();
    const branch = branchValue.length > 0 && branchValue !== "HEAD" ? branchValue : null;
    const upstream = yield* reads.upstream;
    const upstreamRef = upstream?.upstreamRef ?? null;
    let aheadCount = 0;
    let behindCount = 0;
    let upstreamHeadSha: string | null = null;

    if (upstreamRef) {
      const upstreamHead = yield* executeGit(
        "GitVcsDriver.statusDetailsRemote.upstreamHead",
        cwd,
        ["rev-parse", "--verify", "--quiet", `${upstreamRef}^{commit}`],
        { allowNonZeroExit: true },
      );
      const upstreamHeadValue = upstreamHead.stdout.trim();
      upstreamHeadSha =
        upstreamHead.exitCode === 0 && upstreamHeadValue.length > 0 ? upstreamHeadValue : null;
      const divergence = yield* executeGit(
        "GitVcsDriver.statusDetailsRemote.divergence",
        cwd,
        ["rev-list", "--left-right", "--count", `HEAD...${upstreamRef}`],
        { allowNonZeroExit: true },
      );
      if (divergence.exitCode === 0) {
        const [aheadRaw, behindRaw] = divergence.stdout.trim().split(/\s+/);
        const parsedAhead = Number.parseInt(aheadRaw ?? "0", 10);
        const parsedBehind = Number.parseInt(behindRaw ?? "0", 10);
        aheadCount = Number.isFinite(parsedAhead) ? Math.max(0, parsedAhead) : 0;
        behindCount = Number.isFinite(parsedBehind) ? Math.max(0, parsedBehind) : 0;
      }
    }

    const defaultBranch = yield* reads
      .defaultBranch("origin")
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const isDefaultBranch =
      branch !== null &&
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master")));
    const withoutUpstream =
      branch !== null && upstreamRef === null
        ? yield* readDivergenceWithoutUpstream({ cwd, branch, isDefaultBranch, reads })
        : null;
    if (withoutUpstream !== null) {
      aheadCount = withoutUpstream.aheadCount;
    }

    const pushDestination = yield* resolveBranchPushDestination({
      cwd,
      branch,
      reads,
      upstream,
      upstreamHeadSha,
    });
    let pushAheadCount: number | undefined;
    let pushBehindCount: number | undefined;
    if (pushDestination.hasDistinctPushRemote) {
      if (pushDestination.pushRef !== null) {
        const pushDivergence = yield* readRefDivergence(
          cwd,
          `refs/remotes/${pushDestination.pushRef}`,
        );
        pushAheadCount = pushDivergence.ahead;
        pushBehindCount = pushDivergence.behind;
      } else {
        pushAheadCount = aheadCount;
        pushBehindCount = 0;
      }
    }

    const aheadOfDefaultCount =
      branch && !isDefaultBranch
        ? withoutUpstream !== null
          ? withoutUpstream.aheadOfDefaultCount
          : yield* computeAheadCountAgainstBase(cwd, branch, reads).pipe(
              Effect.catch(() => Effect.succeed(0)),
            )
        : 0;

    const configSnapshot = yield* reads.config.pipe(Effect.orElseSucceed(() => undefined));

    return {
      isRepo: true,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream: upstreamRef !== null,
      upstreamHeadSha,
      pushRef: pushDestination.pushRef,
      pushRemoteName: pushDestination.remoteName,
      pushHeadSha: pushDestination.pushHeadSha,
      ...(pushAheadCount !== undefined ? { pushAheadCount } : {}),
      ...(pushBehindCount !== undefined ? { pushBehindCount } : {}),
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
      ...(withoutUpstream?.awaitsFirstPush ? { awaitsFirstPush: true } : {}),
      ...(configSnapshot ? { configSnapshot } : {}),
    } satisfies GitVcsDriver.GitRemoteStatusDetails;
  });

  const readLocalStatusDetailsWith = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    options: { readonly divergence: boolean },
  ) {
    if (
      (yield* checkoutPresence(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      )) === "missing"
    ) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }
    const statusResult = yield* executeGit(
      "GitVcsDriver.statusDetails.status",
      cwd,
      ["status", "--porcelain=2", "--branch", "--untracked-files=all"],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));

    if (statusResult === null) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }

    if (statusResult.exitCode !== 0) {
      const stderr = statusResult.stderr.trim();
      return yield* createGitCommandError(
        "GitVcsDriver.statusDetails.status",
        cwd,
        ["status", "--porcelain=2", "--branch", "--untracked-files=all"],
        stderr || "git status failed",
      );
    }

    const statusStdout = statusResult.stdout;

    let refName: string | null = null;
    let headSha: string | null = null;
    let upstreamRef: string | null = null;
    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;
    let sawUpstreamDivergence = false;
    let hasWorkingTreeChanges = false;
    let sawStatusEntry = false;
    const changedFilesByPath = new Map<string, ParsedPorcelainChange>();

    for (const line of statusStdout.split(/\r?\n/g)) {
      if (line.startsWith("# branch.oid ")) {
        const value = line.slice("# branch.oid ".length).trim();
        headSha = value.length > 0 && !value.startsWith("(") ? value : null;
        continue;
      }
      if (line.startsWith("# branch.head ")) {
        const value = line.slice("# branch.head ".length).trim();
        refName = value.startsWith("(") ? null : value;
        continue;
      }
      if (line.startsWith("# branch.upstream ")) {
        const value = line.slice("# branch.upstream ".length).trim();
        upstreamRef = value.length > 0 ? value : null;
        continue;
      }
      if (line.startsWith("# branch.ab ")) {
        const value = line.slice("# branch.ab ".length).trim();
        const parsed = parseBranchAb(value);
        aheadCount = parsed.ahead;
        behindCount = parsed.behind;
        sawUpstreamDivergence = true;
        continue;
      }
      if (line.trim().length > 0 && !line.startsWith("#")) {
        sawStatusEntry = true;
        const change = parsePorcelainChange(line);
        if (change) {
          hasWorkingTreeChanges = true;
          changedFilesByPath.set(change.path, change);
        }
      }
    }

    // Git names an upstream the remote doesn't have ("[gone]"), but can't
    // compare with it. The branch isn't on the remote: it still needs a push.
    if (headSha !== null && !sawUpstreamDivergence) {
      upstreamRef = null;
    }

    // A single diff against HEAD produces accurate totals and can be
    // attributed to index or worktree whenever no individual path has both
    // kinds of changes. Mixed paths still need both comparisons to preserve
    // the staged/unstaged split. Unborn branches have no HEAD, so they use the
    // same exact fallback.
    const hasMixedIndexAndWorktreeChanges = Array.from(changedFilesByPath.values()).some(
      (change) => change.indexStatus !== null && change.worktreeStatus !== null,
    );
    // Without the index refresh, a binary file whose timestamp moved but whose
    // bytes did not still gets a "-" numstat row. Status compared its content
    // and left it out, so it is not a change.
    const readNumstatEntries = (stdout: string) =>
      parseNumstatEntries(stdout).filter(
        (entry) => !entry.binary || changedFilesByPath.has(entry.path),
      );
    const numstatDetails = !sawStatusEntry
      ? Effect.succeed({ mode: "combined", entries: [] as ReadonlyArray<NumstatEntry> } as const)
      : headSha !== null && !hasMixedIndexAndWorktreeChanges
        ? runGitStdout("GitVcsDriver.statusDetails.combinedNumstat", cwd, [
            ...DIFF_WITHOUT_INDEX_REFRESH,
            "HEAD",
            "--numstat",
          ]).pipe(
            Effect.map(
              (stdout) =>
                ({
                  mode: "combined",
                  entries: readNumstatEntries(stdout),
                }) as const,
            ),
          )
        : Effect.all(
            [
              runGitStdout("GitVcsDriver.statusDetails.unstagedNumstat", cwd, [
                ...DIFF_WITHOUT_INDEX_REFRESH,
                "--numstat",
              ]),
              runGitStdout("GitVcsDriver.statusDetails.stagedNumstat", cwd, [
                ...DIFF_WITHOUT_INDEX_REFRESH,
                "--cached",
                "--numstat",
              ]),
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.map(
              ([unstagedStdout, stagedStdout]) =>
                ({
                  mode: "split",
                  stagedEntries: readNumstatEntries(stagedStdout),
                  unstagedEntries: readNumstatEntries(unstagedStdout),
                }) as const,
            ),
          );
    const reads = yield* options.divergence ? makeStatusReads(cwd) : initialStatusReads(cwd);
    const [workingTreeNumstat, defaultBranch, hasPrimaryRemote, configSnapshot] = yield* Effect.all(
      [
        numstatDetails,
        reads.defaultBranch("origin").pipe(Effect.catch(() => Effect.succeed(null))),
        reads.hasOriginRemote,
        reads.config.pipe(Effect.orElseSucceed(() => undefined)),
      ],
      { concurrency: "unbounded" },
    );

    const isDefaultBranch =
      refName !== null &&
      (refName === defaultBranch ||
        (defaultBranch === null && (refName === "main" || refName === "master")));
    let pushRef: string | null = upstreamRef;
    let pushRemoteName: string | null = null;
    let pushHeadSha: string | null = null;
    let pushAheadCount: number | undefined;
    let pushBehindCount: number | undefined;
    // A branch with no upstream is measured against its base instead, and so
    // is any branch's distance from the default branch. Each costs several
    // git reads, so callers that only show the working tree skip both.
    if (options.divergence && refName) {
      const parsedUpstream = upstreamRef
        ? yield* reads.upstream.pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
      const pushDestination = yield* resolveBranchPushDestination({
        cwd,
        branch: refName,
        reads,
        upstream: parsedUpstream,
      });
      pushRef = pushDestination.pushRef;
      pushRemoteName = pushDestination.remoteName;
      pushHeadSha = pushDestination.pushHeadSha;

      const withoutUpstream = !upstreamRef
        ? yield* readDivergenceWithoutUpstream({ cwd, branch: refName, isDefaultBranch, reads })
        : null;
      if (withoutUpstream !== null) {
        aheadCount = withoutUpstream.aheadCount;
        behindCount = 0;
      }
      if (pushDestination.hasDistinctPushRemote) {
        if (pushDestination.pushRef !== null) {
          const pushDivergence = yield* readRefDivergence(
            cwd,
            `refs/remotes/${pushDestination.pushRef}`,
          );
          pushAheadCount = pushDivergence.ahead;
          pushBehindCount = pushDivergence.behind;
        } else {
          pushAheadCount = aheadCount;
          pushBehindCount = 0;
        }
      }
      if (!isDefaultBranch) {
        aheadOfDefaultCount =
          withoutUpstream?.aheadOfDefaultCount ??
          (yield* computeAheadCountAgainstBase(cwd, refName, reads).pipe(
            Effect.catch(() => Effect.succeed(0)),
          ));
      }
    }

    const fileStatMap = new Map<
      string,
      {
        insertions: number;
        deletions: number;
        stagedInsertions: number;
        stagedDeletions: number;
        unstagedInsertions: number;
        unstagedDeletions: number;
      }
    >();
    const ensureFileStat = (filePath: string) => {
      const existing = fileStatMap.get(filePath);
      if (existing) {
        return existing;
      }
      const stat = {
        insertions: 0,
        deletions: 0,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 0,
        unstagedDeletions: 0,
      };
      fileStatMap.set(filePath, stat);
      return stat;
    };
    const readUntrackedTextInsertions = Effect.fn("readUntrackedTextInsertions")(function* (
      filePath: string,
    ) {
      const absolutePath = path.resolve(cwd, filePath);
      const stat = yield* fileSystem
        .stat(absolutePath)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (!stat || stat.type !== "File" || Number(stat.size) > UNTRACKED_TEXT_STAT_MAX_BYTES) {
        return 0;
      }

      const contents = yield* fileSystem
        .readFileString(absolutePath)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return contents ? countTextFileLines(contents) : 0;
    });

    if (workingTreeNumstat.mode === "combined") {
      for (const entry of workingTreeNumstat.entries) {
        const existing = ensureFileStat(entry.path);
        existing.insertions += entry.insertions;
        existing.deletions += entry.deletions;
        const change = changedFilesByPath.get(entry.path);
        if (change?.indexStatus !== null && change?.indexStatus !== undefined) {
          existing.stagedInsertions += entry.insertions;
          existing.stagedDeletions += entry.deletions;
        } else {
          existing.unstagedInsertions += entry.insertions;
          existing.unstagedDeletions += entry.deletions;
        }
      }
    } else {
      for (const entry of workingTreeNumstat.stagedEntries) {
        const existing = ensureFileStat(entry.path);
        existing.insertions += entry.insertions;
        existing.deletions += entry.deletions;
        existing.stagedInsertions += entry.insertions;
        existing.stagedDeletions += entry.deletions;
      }
      for (const entry of workingTreeNumstat.unstagedEntries) {
        const existing = ensureFileStat(entry.path);
        existing.insertions += entry.insertions;
        existing.deletions += entry.deletions;
        existing.unstagedInsertions += entry.insertions;
        existing.unstagedDeletions += entry.deletions;
        fileStatMap.set(entry.path, existing);
      }
    }
    const untrackedPaths: string[] = [];
    for (const [filePath, change] of changedFilesByPath) {
      if (
        !fileStatMap.has(filePath) &&
        change.indexStatus === null &&
        change.worktreeStatus === "untracked"
      ) {
        untrackedPaths.push(filePath);
      }
    }
    if (untrackedPaths.length > 0) {
      const untrackedInsertions = yield* Effect.forEach(
        untrackedPaths,
        (filePath) =>
          readUntrackedTextInsertions(filePath).pipe(
            Effect.map((count) => [filePath, count] as const),
          ),
        { concurrency: 16 },
      );
      for (const [filePath, insertionsForUntrackedFile] of untrackedInsertions) {
        if (insertionsForUntrackedFile <= 0) {
          continue;
        }
        const existing = ensureFileStat(filePath);
        existing.insertions += insertionsForUntrackedFile;
        existing.unstagedInsertions += insertionsForUntrackedFile;
      }
    }

    let insertions = 0;
    let deletions = 0;
    const files = Array.from(fileStatMap.entries())
      .map(([filePath, stat]) => {
        const change = changedFilesByPath.get(filePath);
        insertions += stat.insertions;
        deletions += stat.deletions;
        const file: {
          path: string;
          originalPath?: string | null;
          indexStatus?: VcsWorkingTreeFileChangeKind | null;
          worktreeStatus?: VcsWorkingTreeFileChangeKind | null;
          insertions: number;
          deletions: number;
          stagedInsertions: number;
          stagedDeletions: number;
          unstagedInsertions: number;
          unstagedDeletions: number;
        } = {
          path: filePath,
          insertions: stat.insertions,
          deletions: stat.deletions,
          stagedInsertions: stat.stagedInsertions,
          stagedDeletions: stat.stagedDeletions,
          unstagedInsertions: stat.unstagedInsertions,
          unstagedDeletions: stat.unstagedDeletions,
        };
        if (change?.originalPath) {
          file.originalPath = change.originalPath;
        }
        if (change) {
          file.indexStatus = change.indexStatus;
          file.worktreeStatus = change.worktreeStatus;
        }
        return file;
      })
      .toSorted((a, b) => a.path.localeCompare(b.path));

    for (const [filePath, change] of changedFilesByPath) {
      if (fileStatMap.has(filePath)) continue;
      files.push({
        path: filePath,
        ...(change.originalPath ? { originalPath: change.originalPath } : {}),
        indexStatus: change.indexStatus,
        worktreeStatus: change.worktreeStatus,
        insertions: 0,
        deletions: 0,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 0,
        unstagedDeletions: 0,
      });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    return {
      isRepo: true,
      hasOriginRemote: hasPrimaryRemote,
      isDefaultBranch,
      branch: refName,
      headSha,
      upstreamRef,
      pushRef,
      pushRemoteName,
      pushHeadSha,
      ...(pushAheadCount !== undefined ? { pushAheadCount } : {}),
      ...(pushBehindCount !== undefined ? { pushBehindCount } : {}),
      hasWorkingTreeChanges,
      workingTree: {
        files,
        insertions,
        deletions,
      },
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
      ...(configSnapshot ? { configSnapshot } : {}),
    };
  });

  /** Branch identity, upstream and divergence from it and from the default branch. */
  const readStatusDetailsLocal = (
    cwd: string,
  ): Effect.Effect<GitVcsDriver.GitStatusDetails, GitCommandError> =>
    readLocalStatusDetailsWith(cwd, { divergence: true });

  /** The working tree and branch identity, without the divergence reads. */
  const readWorkingTreeStatusDetails = (
    cwd: string,
  ): Effect.Effect<GitVcsDriver.GitLocalStatusDetails, GitCommandError> =>
    readLocalStatusDetailsWith(cwd, { divergence: false });

  const statusDetailsLocal: GitVcsDriver.GitVcsDriverShape["statusDetailsLocal"] = Effect.fn(
    "statusDetailsLocal",
  )(function* (cwd) {
    return yield* readWorkingTreeStatusDetails(cwd);
  });

  const statusDetails: GitVcsDriver.GitVcsDriverShape["statusDetails"] = Effect.fn("statusDetails")(
    function* (cwd) {
      if (
        (yield* checkoutPresence(cwd).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        )) === "missing"
      ) {
        return NON_REPOSITORY_STATUS_DETAILS;
      }
      yield* refreshStatusUpstreamInBackgroundBestEffort(cwd);
      return yield* readStatusDetailsLocal(cwd);
    },
  );

  const statusDetailsRemote: GitVcsDriver.GitVcsDriverShape["statusDetailsRemote"] = Effect.fn(
    "statusDetailsRemote",
  )(function* (cwd, options) {
    if (
      (yield* checkoutPresence(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      )) === "missing"
    ) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    if (options?.forceRefresh === true) {
      yield* refreshRemoteRefs(cwd, { force: true }).pipe(
        Effect.catchIf(isMissingGitCwdError, () => Effect.void),
      );
      return yield* readStatusDetailsRemote(cwd, yield* makeStatusReads(cwd));
    }
    // Reads taken before a fetch are not reused after it: refs moved, and the
    // checkout may have switched branches while it ran.
    const reads = yield* initialStatusReads(cwd);
    if (options?.skipUpstreamFetch === true) {
      return yield* readStatusDetailsRemote(cwd, reads);
    }
    const headBefore = yield* readCheckoutHeadContents(cwd);
    const fetched = yield* refreshStatusUpstreamIfStale(reads, options?.upstreamMaxAgeMs).pipe(
      Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(false)),
      Effect.tapCause((cause) => Effect.logError(cause)),
      // A failed fetch moved no refs, but one that ran long may have outlasted
      // a branch switch. A failure remembered from earlier answers at once.
      Effect.catchCause(() =>
        Clock.currentTimeMillis.pipe(
          Effect.map(
            (nowMs) => nowMs - reads.createdAtMs > Duration.toMillis(STATUS_READS_FETCH_WAIT_LIMIT),
          ),
        ),
      ),
    );
    if (!fetched) {
      return yield* readStatusDetailsRemote(cwd, reads);
    }
    const headAfter = headBefore !== null ? yield* readCheckoutHeadContents(cwd) : null;
    const headUnchanged = headBefore !== null && headAfter === headBefore;
    return yield* readStatusDetailsRemote(
      cwd,
      yield* postFetchStatusReads(cwd, reads, headUnchanged),
    );
  });

  const status: GitVcsDriver.GitVcsDriverShape["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        isRepo: details.isRepo,
        hasPrimaryRemote: details.hasOriginRemote,
        isDefaultRef: details.isDefaultBranch,
        refName: details.branch,
        headSha: details.headSha,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        hasUpstream: details.hasUpstream,
        ...(details.pushRef !== undefined ? { pushRef: details.pushRef } : {}),
        ...(details.pushAheadCount !== undefined ? { pushAheadCount: details.pushAheadCount } : {}),
        ...(details.pushBehindCount !== undefined
          ? { pushBehindCount: details.pushBehindCount }
          : {}),
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr: null,
      })),
    );

  const readStagedCommitContext = Effect.fn("readStagedCommitContext")(function* (
    operation: string,
    cwd: string,
    env?: NodeJS.ProcessEnv,
  ) {
    const stagedSummary = yield* runGitStdoutWithOptions(
      `${operation}.stagedSummary`,
      cwd,
      ["diff", "--no-color", "--cached", "--name-status"],
      env ? { env } : {},
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (stagedSummary.length === 0) {
      return null;
    }

    const stagedPatch = yield* runGitStdoutWithOptions(
      `${operation}.stagedPatch`,
      cwd,
      ["diff", "--no-color", "--no-ext-diff", "--cached", "--patch"],
      {
        ...(env ? { env } : {}),
        maxOutputBytes: PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    );

    return {
      stagedSummary,
      stagedPatch,
    };
  });

  const stageCommitContext = Effect.fn("stageCommitContext")(function* (
    operation: string,
    cwd: string,
    filePaths: readonly string[] | undefined,
    options?: {
      readonly env?: NodeJS.ProcessEnv;
      readonly skipReset?: boolean;
    },
  ) {
    const execOptions = options?.env ? { env: options.env } : undefined;
    if (filePaths && filePaths.length > 0) {
      // A scratch index is already initialized from HEAD (or empty). Calling a
      // pathless `git reset` against it would still remove repository state like
      // MERGE_HEAD / CHERRY_PICK_HEAD because GIT_INDEX_FILE only redirects the index.
      if (!options?.skipReset) {
        yield* executeGit(`${operation}.reset`, cwd, ["reset"], execOptions).pipe(
          Effect.asVoid,
          Effect.catch(() => Effect.void),
        );
      }
      yield* executeGit(
        `${operation}.addSelected`,
        cwd,
        ["--literal-pathspecs", "add", "-A", "--", ...filePaths],
        execOptions,
      ).pipe(Effect.asVoid);
    } else {
      yield* executeGit(`${operation}.addAll`, cwd, ["add", "-A"], execOptions).pipe(Effect.asVoid);
    }
  });

  const prepareCommitContext: GitVcsDriver.GitVcsDriverShape["prepareCommitContext"] = Effect.fn(
    "prepareCommitContext",
  )(function* (cwd, filePaths) {
    const operation = "GitVcsDriver.prepareCommitContext";
    if (!filePaths || filePaths.length === 0) {
      const existingStagedContext = yield* readStagedCommitContext(operation, cwd);
      if (existingStagedContext) {
        return existingStagedContext;
      }
    }
    yield* stageCommitContext(operation, cwd, filePaths);
    return yield* readStagedCommitContext(operation, cwd);
  });

  const previewCommitContext: GitVcsDriver.GitVcsDriverShape["previewCommitContext"] = Effect.fn(
    "previewCommitContext",
  )(function* (cwd, filePaths) {
    const operation = "GitVcsDriver.previewCommitContext";
    if (!filePaths || filePaths.length === 0) {
      const existingStagedContext = yield* readStagedCommitContext(operation, cwd);
      if (existingStagedContext) {
        return existingStagedContext;
      }
    }
    const hasHead = yield* executeGit(operation, cwd, ["rev-parse", "--verify", "HEAD"], {
      allowNonZeroExit: true,
    }).pipe(Effect.map((result) => result.exitCode === 0));

    return yield* scratchIndexes.withScratchIndex({
      cwd,
      purpose: "preview",
      tree: hasHead ? "HEAD" : null,
      git: (args, env, options) => executeGit(operation, cwd, args, { env, ...options }),
      use: (env) =>
        Effect.gen(function* () {
          yield* stageCommitContext(operation, cwd, filePaths, { env, skipReset: true });
          return yield* readStagedCommitContext(operation, cwd, env);
        }),
    });
  });

  const workingTreeDiff: GitVcsDriver.GitVcsDriverShape["workingTreeDiff"] = Effect.fn(
    "workingTreeDiff",
  )(function* (input) {
    const operation = "GitVcsDriver.workingTreeDiff";
    // An agent's diff: paths are literal, and no fsmonitor program runs.
    const env: NodeJS.ProcessEnv = input.readOnlyProfile
      ? {
          GIT_LITERAL_PATHSPECS: "1",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.fsmonitor",
          GIT_CONFIG_VALUE_0: "false",
        }
      : {};
    const hasHead = yield* executeGit(operation, input.cwd, ["rev-parse", "--verify", "HEAD"], {
      allowNonZeroExit: true,
      env,
    }).pipe(Effect.map((result) => result.exitCode === 0));

    return yield* scratchIndexes.withScratchIndex({
      cwd: input.cwd,
      purpose: "working-tree-diff",
      tree: hasHead ? "HEAD" : null,
      env,
      git: (args, gitEnv, options) =>
        executeGit(operation, input.cwd, args, { env: gitEnv, ...options }),
      use: (scratchEnv) =>
        Effect.gen(function* () {
          yield* stageCommitContext(operation, input.cwd, input.filePaths, {
            env: scratchEnv,
            skipReset: true,
          });
          const diffArgs = [
            "diff",
            "--no-color",
            "--no-ext-diff",
            ...(input.readOnlyProfile ? ["--no-textconv"] : []),
            "--cached",
            "--patch",
            "--minimal",
            ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
          ];
          const diff = yield* runGitStdoutWithOptions(operation, input.cwd, diffArgs, {
            env: scratchEnv,
            maxOutputBytes: RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          });
          return { diff };
        }),
    });
  });

  /** Stops a discard that would delete a file outside the selection to put another one back. */
  const protectUnselectedFiles = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    paths: ReadonlyArray<string>,
    selected: ReadonlySet<string>,
    source: "index" | "HEAD",
  ) {
    const inTheWay = yield* findUnselectedInTheWay(cwd, paths, selected);
    if (inTheWay.length === 0) return;
    // Git leaves what is in a submodule's folder alone, but not a file that took the name of a
    // folder above it. For a file `HEAD` doesn't have it puts nothing back.
    const listed = yield* runGitStdoutWithOptions(
      operation,
      cwd,
      [
        "--literal-pathspecs",
        ...(source === "HEAD" ? ["ls-tree", "-z", "HEAD"] : ["ls-files", "--stage", "-z"]),
        "--",
        ...inTheWay.map(({ path }) => path),
      ],
      { maxOutputBytes: 16 * 1024 * 1024 },
    );
    const isSubmodule = new Map(
      listed
        .split("\0")
        .map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry.startsWith("160000 ")]),
    );
    const first = inTheWay.find(({ path, unselected }) => {
      const submodule = isSubmodule.get(path);
      if (submodule === undefined) return source === "index";
      return !submodule || !`${unselected}/`.startsWith(`${path}/`);
    });
    if (first === undefined) return;
    const { path, unselected } = first;
    const toMove = unselected.startsWith(`${path}/`) ? `the folder ${path}` : unselected;
    return yield* createGitCommandError(
      operation,
      cwd,
      ["restore"],
      `Discarding would put the old ${path} back and delete ${unselected}, which isn't selected. Move ${toMove} somewhere else, then try again.`,
    );
  });

  const discardChanges: GitVcsDriver.GitVcsDriverShape["discardChanges"] = Effect.fn(
    "discardChanges",
  )(function* (input) {
    const operation = "GitVcsDriver.discardChanges";
    const discardScope = input.scope ?? "all";
    const requestedPaths = [...new Set(input.filePaths.map((filePath) => filePath.trim()))].filter(
      (filePath) => filePath.length > 0,
    );

    if (requestedPaths.length === 0) {
      return yield* createGitCommandError(
        operation,
        input.cwd,
        ["restore"],
        "No changed files were selected.",
      );
    }

    const details = yield* readWorkingTreeStatusDetails(input.cwd);
    if (!details.isRepo) {
      return yield* createGitCommandError(
        operation,
        input.cwd,
        ["status", "--porcelain=2"],
        "No Git repository found.",
      );
    }

    const changedFilesByPath = new Map(
      details.workingTree.files.map((file) => [file.path, file] as const),
    );
    const missingPaths = requestedPaths.filter((filePath) => {
      const file = changedFilesByPath.get(filePath);
      return !file || (discardScope === "unstaged" && !file.worktreeStatus);
    });
    if (missingPaths.length > 0) {
      return yield* createGitCommandError(
        operation,
        input.cwd,
        ["status", "--porcelain=2"],
        discardScope === "unstaged"
          ? `Cannot discard files without unstaged changes: ${missingPaths.join(", ")}`
          : `Cannot discard unchanged or unknown files: ${missingPaths.join(", ")}`,
      );
    }

    const trackedPathspecs: string[] = [];
    const untrackedPathspecs: string[] = [];
    const discardedPaths: string[] = [];

    for (const filePath of requestedPaths) {
      const file = changedFilesByPath.get(filePath);
      if (!file) {
        continue;
      }
      discardedPaths.push(file.path);
      if (file.worktreeStatus === "untracked" && file.indexStatus === null) {
        untrackedPathspecs.push(file.path);
        continue;
      }
      trackedPathspecs.push(file.path);
      // An edit after a staged rename only belongs to the new path.
      if (
        file.originalPath &&
        (file.worktreeStatus === "renamed" ||
          (discardScope === "all" && file.indexStatus === "renamed"))
      ) {
        trackedPathspecs.push(file.originalPath);
      }
    }

    const headExists = yield* hasHeadCommit(input.cwd);
    const uniqueTrackedPathspecs = [...new Set(trackedPathspecs)];
    yield* protectUnselectedFiles(
      operation,
      input.cwd,
      uniqueTrackedPathspecs,
      new Set(requestedPaths),
      discardScope === "all" && headExists ? "HEAD" : "index",
    );
    const pathspecsToClean = [...new Set(untrackedPathspecs)];

    if (discardScope === "unstaged") {
      if (uniqueTrackedPathspecs.length > 0) {
        yield* runGit(operation, input.cwd, [
          "--literal-pathspecs",
          "restore",
          "--worktree",
          "--",
          ...uniqueTrackedPathspecs,
        ]);
      }

      if (pathspecsToClean.length > 0) {
        yield* runGit(`${operation}.cleanUntracked`, input.cwd, [
          "--literal-pathspecs",
          "clean",
          "-fd",
          "--",
          ...pathspecsToClean,
        ]);
      }

      return { discardedPaths };
    }

    if (uniqueTrackedPathspecs.length > 0) {
      if (headExists) {
        yield* runGit(operation, input.cwd, [
          "--literal-pathspecs",
          "restore",
          "--source=HEAD",
          "--staged",
          "--worktree",
          "--",
          ...uniqueTrackedPathspecs,
        ]);
      } else {
        yield* runGit(
          `${operation}.removeFromInitialIndex`,
          input.cwd,
          ["--literal-pathspecs", "rm", "--cached", "-f", "--", ...uniqueTrackedPathspecs],
          true,
        );
        pathspecsToClean.push(...uniqueTrackedPathspecs);
      }
    }

    const cleanPathspecs = [...new Set(pathspecsToClean)];
    if (cleanPathspecs.length > 0) {
      yield* runGit(`${operation}.cleanUntracked`, input.cwd, [
        "--literal-pathspecs",
        "clean",
        "-fd",
        "--",
        ...cleanPathspecs,
      ]);
    }

    return { discardedPaths };
  });

  const stageChanges: GitVcsDriver.GitVcsDriverShape["stageChanges"] = Effect.fn("stageChanges")(
    function* (input) {
      const operation = "GitVcsDriver.stageChanges";
      const requestedPaths = [
        ...new Set(input.filePaths.map((filePath) => filePath.trim())),
      ].filter((filePath) => filePath.length > 0);

      if (requestedPaths.length === 0) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["add"],
          "No changed files were selected.",
        );
      }

      const details = yield* readWorkingTreeStatusDetails(input.cwd);
      if (!details.isRepo) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["status", "--porcelain=2"],
          "No Git repository found.",
        );
      }

      const changedFilesByPath = new Map(
        details.workingTree.files.map((file) => [file.path, file] as const),
      );
      const missingPaths = requestedPaths.filter((filePath) => !changedFilesByPath.has(filePath));
      if (missingPaths.length > 0) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["status", "--porcelain=2"],
          `Cannot stage unchanged or unknown files: ${missingPaths.join(", ")}`,
        );
      }

      const pathspecs = new Set<string>();
      for (const filePath of requestedPaths) {
        const file = changedFilesByPath.get(filePath);
        if (!file) continue;
        pathspecs.add(file.path);
        if (file.worktreeStatus === "renamed" && file.originalPath) {
          pathspecs.add(file.originalPath);
        }
      }

      // A folder can have the name of a deleted file, and Git would stage all of it with that name.
      const selectedPaths = new Set(requestedPaths);
      const unselectedInside = new Map<string, string[]>();
      for (const { path: filePath, worktreeStatus } of changedFilesByPath.values()) {
        if (selectedPaths.has(filePath) || worktreeStatus === "deleted") continue;
        for (let end = filePath.indexOf("/"); end > 0; end = filePath.indexOf("/", end + 1)) {
          const folder = filePath.slice(0, end);
          if (!pathspecs.has(folder)) continue;
          const files = unselectedInside.get(folder);
          if (files) files.push(filePath);
          else unselectedInside.set(folder, [filePath]);
        }
      }
      const excluded: string[] = [];
      for (const [folder, files] of unselectedInside) {
        if (!requestedPaths.some((filePath) => filePath.startsWith(`${folder}/`))) {
          excluded.push(`${folder}/`);
        } else if (changedFilesByPath.get(folder)?.worktreeStatus === "unmerged") {
          for (const filePath of files) excluded.push(filePath);
        } else {
          // Staging a file inside already replaces the deleted one.
          pathspecs.delete(folder);
        }
      }
      yield* runGit(
        operation,
        input.cwd,
        excluded.length === 0
          ? ["--literal-pathspecs", "add", "-A", "--", ...pathspecs]
          : ["add", "-A", "--"].concat(
              Array.from(pathspecs, (filePath) => `:(literal)${filePath}`),
              excluded.map((filePath) => `:(exclude,literal)${filePath}`),
            ),
      );

      return { stagedPaths: requestedPaths };
    },
  );

  const unstageChanges: GitVcsDriver.GitVcsDriverShape["unstageChanges"] = Effect.fn(
    "unstageChanges",
  )(function* (input) {
    const operation = "GitVcsDriver.unstageChanges";
    const requestedPaths = [...new Set(input.filePaths.map((filePath) => filePath.trim()))].filter(
      (filePath) => filePath.length > 0,
    );

    if (requestedPaths.length === 0) {
      return yield* createGitCommandError(
        operation,
        input.cwd,
        ["restore", "--staged"],
        "No staged files were selected.",
      );
    }

    const details = yield* readWorkingTreeStatusDetails(input.cwd);
    if (!details.isRepo) {
      return yield* createGitCommandError(
        operation,
        input.cwd,
        ["status", "--porcelain=2"],
        "No Git repository found.",
      );
    }

    const changedFilesByPath = new Map(
      details.workingTree.files.map((file) => [file.path, file] as const),
    );
    const missingPaths = requestedPaths.filter((filePath) => {
      const file = changedFilesByPath.get(filePath);
      return !file || !file.indexStatus;
    });
    if (missingPaths.length > 0) {
      return yield* createGitCommandError(
        operation,
        input.cwd,
        ["status", "--porcelain=2"],
        `Cannot unstage files without staged changes: ${missingPaths.join(", ")}`,
      );
    }

    const pathspecs = new Set<string>();
    for (const filePath of requestedPaths) {
      const file = changedFilesByPath.get(filePath);
      if (!file) continue;
      pathspecs.add(file.path);
      if (file.indexStatus === "renamed" && file.originalPath) {
        pathspecs.add(file.originalPath);
      }
    }

    const headExists = yield* hasHeadCommit(input.cwd);
    if (headExists) {
      yield* runGit(operation, input.cwd, [
        "--literal-pathspecs",
        "restore",
        "--staged",
        "--",
        ...pathspecs,
      ]);
    } else {
      yield* runGit(
        `${operation}.removeFromInitialIndex`,
        input.cwd,
        ["--literal-pathspecs", "rm", "--cached", "-f", "--", ...pathspecs],
        true,
      );
    }

    return { unstagedPaths: requestedPaths };
  });

  const commit: GitVcsDriver.GitVcsDriverShape["commit"] = Effect.fn("commit")(function* (
    cwd,
    subject,
    body,
    options?: GitVcsDriver.GitCommitOptions,
  ) {
    return yield* withGitMutationPermitForCwd(
      cwd,
      Effect.gen(function* () {
        const verifyExpectedCommitCheckout = (indexEnv?: NodeJS.ProcessEnv) =>
          Effect.gen(function* () {
            const expected = options?.expectedCheckout;
            if (expected?.branch !== undefined) {
              const branchRes = yield* executeGit(
                "GitVcsDriver.commit.verifyBranch",
                cwd,
                ["symbolic-ref", "--quiet", "--short", "HEAD"],
                { allowNonZeroExit: true, timeoutMs: 5_000 },
              );
              const liveBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() || null : null;
              if (liveBranch !== expected.branch) {
                return yield* createGitCommandError(
                  "GitVcsDriver.commit.verifyCheckout",
                  cwd,
                  ["commit"],
                  `Checkout switched from '${expected.branch ?? "detached HEAD"}' to '${liveBranch ?? "detached HEAD"}' before committing. Review the updated branch before continuing.`,
                );
              }
            }
            if (expected?.headSha !== undefined) {
              const headRes = yield* executeGit(
                "GitVcsDriver.commit.verifyHead",
                cwd,
                ["rev-parse", "--verify", "--quiet", "HEAD"],
                { allowNonZeroExit: true, timeoutMs: 5_000 },
              );
              const liveHeadSha = headRes.exitCode === 0 ? headRes.stdout.trim() || null : null;
              if (liveHeadSha !== expected.headSha) {
                return yield* createGitCommandError(
                  "GitVcsDriver.commit.verifyCheckout",
                  cwd,
                  ["commit"],
                  "HEAD changed before committing. Review the updated commits before continuing.",
                );
              }
            }
            if (options?.onPreparedTree !== undefined || expected?.treeSha !== undefined) {
              const treeRes = yield* executeGit(
                "GitVcsDriver.commit.writeTree",
                cwd,
                ["write-tree"],
                {
                  allowNonZeroExit: true,
                  timeoutMs: 10_000,
                  ...(indexEnv !== undefined ? { env: indexEnv } : {}),
                },
              );
              const preparedTreeSha = treeRes.exitCode === 0 ? treeRes.stdout.trim() : "";
              if (FULL_COMMIT_SHA_REGEX.test(preparedTreeSha)) {
                options?.onPreparedTree?.(preparedTreeSha);
              }
              if (expected?.treeSha !== undefined && preparedTreeSha !== expected.treeSha) {
                return yield* createGitCommandError(
                  "GitVcsDriver.commit.verifyTree",
                  cwd,
                  ["commit"],
                  "Staged or working tree changes changed since the commit hook failed. Run a regular commit so Git hooks can verify the updated changes.",
                );
              }
            }
          });

        const args = ["commit"];
        if (options?.noVerify === true) {
          args.push("--no-verify");
        }
        args.push("-m", subject);
        const trimmedBody = body.trim();
        if (trimmedBody.length > 0) {
          args.push("-m", trimmedBody);
        }
        const progress =
          options?.progress?.onOutputLine === undefined
            ? options?.progress
            : {
                ...options.progress,
                onStdoutLine: (line: string) =>
                  options.progress?.onOutputLine?.({ stream: "stdout", text: line }) ?? Effect.void,
                onStderrLine: (line: string) =>
                  options.progress?.onOutputLine?.({ stream: "stderr", text: line }) ?? Effect.void,
              };
        const selectedPaths = options?.filePaths?.filter((filePath) => filePath.length > 0);
        if (selectedPaths && selectedPaths.length > 0) {
          const operation = "GitVcsDriver.commit.selected";
          const hasHead = yield* executeGit(operation, cwd, ["rev-parse", "--verify", "HEAD"], {
            allowNonZeroExit: true,
          }).pipe(Effect.map((result) => result.exitCode === 0));

          const { commitSha, committedPaths } = yield* scratchIndexes.withScratchIndex({
            cwd,
            purpose: "commit",
            tree: hasHead ? "HEAD" : null,
            git: (gitArgs, env, gitOptions) =>
              executeGit(operation, cwd, gitArgs, { env, ...gitOptions }),
            use: (scratchEnv) =>
              Effect.gen(function* () {
                yield* executeGit(
                  `${operation}.addSelected`,
                  cwd,
                  ["--literal-pathspecs", "add", "-A", "--", ...selectedPaths],
                  { env: scratchEnv },
                ).pipe(Effect.asVoid);
                yield* verifyExpectedCommitCheckout(scratchEnv);
                yield* executeGit("GitVcsDriver.commit.commit", cwd, args, {
                  env: scratchEnv,
                  ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
                  ...(progress ? { progress } : {}),
                }).pipe(Effect.asVoid);
                const sha = yield* runGitStdout("GitVcsDriver.commit.revParseHead", cwd, [
                  "rev-parse",
                  "HEAD",
                ]).pipe(Effect.map((stdout) => stdout.trim()));
                const diffTreeStdout = yield* runGitStdout(
                  `${operation}.committedPaths`,
                  cwd,
                  [
                    "diff-tree",
                    "--no-commit-id",
                    "--name-only",
                    "-r",
                    "-z",
                    "--root",
                    "--first-parent",
                    "-m",
                    sha,
                  ],
                  true,
                );
                const paths = diffTreeStdout.split("\0").filter((entry) => entry.length > 0);
                return { commitSha: sha, committedPaths: paths };
              }),
          });

          // Bring only the paths included in the new commit up to HEAD in the real
          // index, leaving unrelated staged files and partial hunks untouched.
          if (committedPaths.length > 0) {
            const repoTopLevel = yield* runGitStdout(
              `${operation}.topLevel`,
              cwd,
              ["rev-parse", "--show-toplevel"],
              true,
            ).pipe(Effect.map((stdout) => stdout.trim()));
            yield* executeGit(
              `${operation}.syncIndex`,
              repoTopLevel.length > 0 ? repoTopLevel : cwd,
              ["--literal-pathspecs", "reset", "--quiet", "HEAD", "--", ...committedPaths],
              { allowNonZeroExit: false },
            ).pipe(Effect.asVoid);
          }

          return { commitSha };
        }

        yield* verifyExpectedCommitCheckout();
        yield* executeGit("GitVcsDriver.commit.commit", cwd, args, {
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(progress ? { progress } : {}),
        }).pipe(Effect.asVoid);
        const commitSha = yield* runGitStdout("GitVcsDriver.commit.revParseHead", cwd, [
          "rev-parse",
          "HEAD",
        ]).pipe(Effect.map((stdout) => stdout.trim()));

        return { commitSha };
      }),
    );
  });

  interface ResolvedPushTarget {
    readonly remoteName: string;
    readonly remoteBranch: string;
    readonly remoteRef: string;
    readonly remoteDisplayRef: string;
    readonly setUpstream: boolean;
    readonly mode: "requestedRemote" | "triangular" | "noUpstream" | "upstream";
    readonly pushRef?: string | null;
    readonly pushHeadSha?: string | null;
  }

  const FULL_COMMIT_SHA_REGEX = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u;

  const parseLsRemoteSymrefOutput = (
    stdout: string,
    remoteRef: string,
  ): {
    readonly advertisedDefaultBranch: string | null;
    readonly remoteHeadSha: string | null;
  } => {
    let advertisedDefaultBranch: string | null = null;
    let remoteHeadSha: string | null = null;
    for (const rawLine of stdout.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line.length === 0) {
        continue;
      }
      const symrefMatch = /^ref:\s+refs\/heads\/(.+)\tHEAD$/u.exec(line);
      if (symrefMatch?.[1]) {
        advertisedDefaultBranch = symrefMatch[1].trim() || null;
        continue;
      }
      const tabIndex = line.indexOf("\t");
      if (tabIndex <= 0) {
        continue;
      }
      const sha = line.slice(0, tabIndex).trim();
      const ref = line.slice(tabIndex + 1).trim();
      if (ref === remoteRef && FULL_COMMIT_SHA_REGEX.test(sha)) {
        remoteHeadSha = sha;
      }
    }
    return { advertisedDefaultBranch, remoteHeadSha };
  };

  const hashPushEndpoint = (pushUrl: string): string =>
    createHash("sha256").update(pushUrl).digest("hex");

  const scrubPushEndpointFromText = (text: string, pushUrl: string): string => {
    const safeUrl = stripGitRemoteCredentials(pushUrl);
    return safeUrl === pushUrl ? text : text.replaceAll(pushUrl, safeUrl);
  };

  /**
   * Resolves the single push URL for `remoteName` (honoring `remote.<name>.pushurl`)
   * and returns a SHA-256 fingerprint so confirmations pin the exact target
   * repository without exposing embedded credentials.
   */
  const resolveSinglePushEndpoint = Effect.fn("resolveSinglePushEndpoint")(function* (
    cwd: string,
    remoteName: string,
  ) {
    const pushUrlResult = yield* executeGit(
      "GitVcsDriver.resolveSinglePushEndpoint",
      cwd,
      ["remote", "get-url", "--push", "--all", "--", remoteName],
      { allowNonZeroExit: true, timeoutMs: 5_000 },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    if (pushUrlResult === null || pushUrlResult.exitCode !== 0) {
      return {
        ok: false as const,
        reason: `Could not resolve push URL for remote '${remoteName}'.`,
      };
    }
    const pushUrls = pushUrlResult.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (pushUrls.length === 0) {
      return {
        ok: false as const,
        reason: `Remote '${remoteName}' has no push URL configured.`,
      };
    }
    if (pushUrls.length > 1) {
      return {
        ok: false as const,
        reason: `Remote '${remoteName}' has multiple push URLs configured; force-with-lease recovery requires a single push endpoint.`,
      };
    }
    const pushUrl = pushUrls[0]!;
    return {
      ok: true as const,
      pushUrl,
      pushEndpointHash: hashPushEndpoint(pushUrl),
    };
  });

  /**
   * Probes an exact resolved `pushUrl` for both its advertised default branch
   * (`HEAD` symref) and the live tip SHA of `remoteRef` in a single read-only
   * `git ls-remote --symref` roundtrip. Never leaks `pushUrl` credentials on
   * timeout or command failure.
   */
  const probeRemotePushEndpoint = Effect.fn("probeRemotePushEndpoint")(function* (
    cwd: string,
    remoteName: string,
    pushUrl: string,
    remoteRef: string,
  ) {
    const lsRemoteResult = yield* executeGit(
      "GitVcsDriver.probeRemotePushEndpoint.lsRemote",
      cwd,
      ["ls-remote", "--symref", "--", pushUrl, "HEAD", remoteRef],
      { allowNonZeroExit: true, timeoutMs: 10_000 },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    if (lsRemoteResult === null || lsRemoteResult.exitCode !== 0) {
      return {
        ok: false as const,
        reason: `Could not inspect push destination '${remoteName}'.`,
      };
    }
    const parsed = parseLsRemoteSymrefOutput(lsRemoteResult.stdout, remoteRef);
    return {
      ok: true as const,
      advertisedDefaultBranch: parsed.advertisedDefaultBranch,
      remoteHeadSha: parsed.remoteHeadSha,
    };
  });

  const resolveEffectivePushTarget = Effect.fn("resolveEffectivePushTarget")(function* (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly details: GitVcsDriver.GitStatusDetails;
    readonly reads: StatusReads;
    readonly currentUpstream: {
      readonly upstreamRef: string;
      readonly remoteName: string;
      readonly branchName: string;
    } | null;
    readonly requestedRemoteName: string | null;
  }): Effect.fn.Return<ResolvedPushTarget | null, GitCommandError> {
    if (input.requestedRemoteName) {
      const publishBranch = yield* resolvePublishBranchName(input.cwd, input.branch);
      // Do not overwrite an existing pull upstream on a different remote.
      const shouldSetUpstream =
        input.currentUpstream === null ||
        input.currentUpstream.remoteName === input.requestedRemoteName;
      return {
        remoteName: input.requestedRemoteName,
        remoteBranch: publishBranch,
        remoteRef: `refs/heads/${publishBranch}`,
        remoteDisplayRef: `${input.requestedRemoteName}/${publishBranch}`,
        setUpstream: shouldSetUpstream,
        mode: "requestedRemote",
      };
    }

    const pushDestination = yield* resolveBranchPushDestination({
      cwd: input.cwd,
      branch: input.branch,
      reads: input.reads,
      upstream: input.currentUpstream,
    });
    if (pushDestination.hasDistinctPushRemote && pushDestination.remoteName) {
      const targetBranch = pushDestination.branchName ?? input.branch;
      return {
        remoteName: pushDestination.remoteName,
        remoteBranch: targetBranch,
        remoteRef: `refs/heads/${targetBranch}`,
        remoteDisplayRef: `${pushDestination.remoteName}/${targetBranch}`,
        setUpstream: false,
        mode: "triangular",
        pushRef: pushDestination.pushRef,
        pushHeadSha: pushDestination.pushHeadSha,
      };
    }

    if (!input.details.hasUpstream) {
      const publishRemoteName = yield* resolvePushRemoteName(input.cwd, input.branch);
      if (!publishRemoteName) {
        return null;
      }
      const publishBranch = yield* resolvePublishBranchName(input.cwd, input.branch);
      return {
        remoteName: publishRemoteName,
        remoteBranch: publishBranch,
        remoteRef: `refs/heads/${publishBranch}`,
        remoteDisplayRef: `${publishRemoteName}/${publishBranch}`,
        setUpstream: true,
        mode: "noUpstream",
      };
    }

    if (input.currentUpstream) {
      return {
        remoteName: input.currentUpstream.remoteName,
        remoteBranch: input.currentUpstream.branchName,
        remoteRef: `refs/heads/${input.currentUpstream.branchName}`,
        remoteDisplayRef: input.currentUpstream.upstreamRef,
        setUpstream: false,
        mode: "upstream",
      };
    }

    return null;
  });

  const evaluateForcePushTarget = Effect.fn("evaluateForcePushTarget")(function* (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly details: GitVcsDriver.GitStatusDetails;
    readonly reads: StatusReads;
    readonly target: ResolvedPushTarget;
    readonly requireRemoteDivergence?: boolean;
  }): Effect.fn.Return<
    | { readonly eligible: true; readonly target: GitPushNonFastForwardFailure }
    | { readonly eligible: false; readonly reason: string },
    GitCommandError
  > {
    if (input.details.isDefaultBranch) {
      return {
        eligible: false,
        reason: `Force-with-lease push is disabled on the default branch '${input.branch}'.`,
      };
    }
    if (input.details.headSha === null || !FULL_COMMIT_SHA_REGEX.test(input.details.headSha)) {
      return {
        eligible: false,
        reason: "Cannot force-push before the first commit.",
      };
    }
    const localRemoteDefault = yield* input.reads
      .defaultBranch(input.target.remoteName)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (localRemoteDefault !== null && input.target.remoteBranch === localRemoteDefault) {
      return {
        eligible: false,
        reason: `Force-with-lease push is disabled when pushing to default branch '${input.target.remoteDisplayRef}'.`,
      };
    }

    const endpoint = yield* resolveSinglePushEndpoint(input.cwd, input.target.remoteName);
    if (!endpoint.ok) {
      return { eligible: false, reason: endpoint.reason };
    }

    const probe = yield* probeRemotePushEndpoint(
      input.cwd,
      input.target.remoteName,
      endpoint.pushUrl,
      input.target.remoteRef,
    );
    if (!probe.ok) {
      return { eligible: false, reason: probe.reason };
    }
    if (probe.advertisedDefaultBranch === null) {
      return {
        eligible: false,
        reason: `Could not verify the default branch on remote '${input.target.remoteName}'. Force-with-lease push is disabled when the remote default branch cannot be established.`,
      };
    }
    if (probe.advertisedDefaultBranch === input.target.remoteBranch) {
      return {
        eligible: false,
        reason: `Force-with-lease push is disabled when pushing to remote default branch '${input.target.remoteDisplayRef}'.`,
      };
    }
    if (probe.remoteHeadSha === null) {
      return {
        eligible: false,
        reason: `Remote branch '${input.target.remoteDisplayRef}' does not exist yet; use a regular push instead.`,
      };
    }
    if (probe.remoteHeadSha === input.details.headSha) {
      return {
        eligible: false,
        reason: `Remote branch '${input.target.remoteDisplayRef}' already matches HEAD.`,
      };
    }

    // Check ancestry in both directions so behind-only branches (which should
    // fast-forward pull instead of rewinding teammates' commits) and ahead-only
    // branches (which can regular-push) are never offered force-with-lease.
    const [localAncestorOfRemote, remoteAncestorOfLocal] = yield* Effect.all([
      executeGit(
        "GitVcsDriver.evaluateForcePushTarget.isLocalAncestorOfRemote",
        input.cwd,
        [
          ...WINDOWS_NO_LAZY_FETCH,
          "merge-base",
          "--is-ancestor",
          input.details.headSha,
          probe.remoteHeadSha,
        ],
        { allowNonZeroExit: true, timeoutMs: 5_000 },
      ).pipe(Effect.catch(() => Effect.succeed({ exitCode: 128, stdout: "", stderr: "" }))),
      executeGit(
        "GitVcsDriver.evaluateForcePushTarget.isRemoteAncestorOfLocal",
        input.cwd,
        [
          ...WINDOWS_NO_LAZY_FETCH,
          "merge-base",
          "--is-ancestor",
          probe.remoteHeadSha,
          input.details.headSha,
        ],
        { allowNonZeroExit: true, timeoutMs: 5_000 },
      ).pipe(Effect.catch(() => Effect.succeed({ exitCode: 128, stdout: "", stderr: "" }))),
    ]);
    if (localAncestorOfRemote.exitCode === 0) {
      return {
        eligible: false,
        reason: `Local branch '${input.branch}' is behind '${input.target.remoteDisplayRef}' with no new local commits. Pull to fast-forward instead of force-pushing.`,
      };
    }
    if (remoteAncestorOfLocal.exitCode === 0) {
      return {
        eligible: false,
        reason: `Remote branch '${input.target.remoteDisplayRef}' can be updated with a regular fast-forward push.`,
      };
    }
    const localHasAheadCommits = (input.details.pushAheadCount ?? input.details.aheadCount) > 0;
    if (
      input.requireRemoteDivergence === true &&
      (localAncestorOfRemote.exitCode !== 1 || remoteAncestorOfLocal.exitCode !== 1)
    ) {
      return {
        eligible: false,
        reason: `Could not verify branch divergence against '${input.target.remoteDisplayRef}'. Fetch the remote branch and try again.`,
      };
    }
    if (localAncestorOfRemote.exitCode !== 1 && !localHasAheadCommits) {
      return {
        eligible: false,
        reason: `Local branch '${input.branch}' has no unpushed local commits ahead of '${input.target.remoteDisplayRef}'. Pull instead of force-pushing.`,
      };
    }

    return {
      eligible: true,
      target: {
        branch: input.branch,
        remoteName: input.target.remoteName,
        remoteBranch: input.target.remoteBranch,
        remoteRef: input.target.remoteRef,
        remoteDisplayRef: input.target.remoteDisplayRef,
        pushEndpointHash: endpoint.pushEndpointHash,
        remoteHeadSha: probe.remoteHeadSha,
        localHeadSha: input.details.headSha,
      },
    };
  });

  const inspectForcePush: GitVcsDriver.GitVcsDriverShape["inspectForcePush"] = Effect.fn(
    "inspectForcePush",
  )(function* (cwd): Effect.fn.Return<GitInspectForcePushResult, GitCommandError> {
    const details = yield* statusDetails(cwd);
    if (!details.branch) {
      return {
        status: "ineligible",
        reason: "Cannot force-push from detached HEAD.",
      };
    }
    if (details.hasWorkingTreeChanges) {
      return {
        status: "ineligible",
        reason: "Commit or stash local changes before force-pushing.",
      };
    }
    const reads = yield* makeStatusReads(cwd);
    const currentUpstream = yield* reads.upstream.pipe(Effect.catch(() => Effect.succeed(null)));
    const target = yield* resolveEffectivePushTarget({
      cwd,
      branch: details.branch,
      details,
      reads,
      currentUpstream,
      requestedRemoteName: null,
    });
    if (!target) {
      return {
        status: "ineligible",
        reason: "No push remote is configured for this branch.",
      };
    }
    const evaluation = yield* evaluateForcePushTarget({
      cwd,
      branch: details.branch,
      details,
      reads,
      target,
      requireRemoteDivergence: true,
    });
    if (!evaluation.eligible) {
      return {
        status: "ineligible",
        reason: evaluation.reason,
      };
    }
    return {
      status: "eligible",
      target: evaluation.target,
    };
  });

  const enrichPushNonFastForwardError = (input: {
    readonly error: GitCommandError;
    readonly cwd: string;
    readonly branch: string;
    readonly details: GitVcsDriver.GitStatusDetails;
    readonly reads: StatusReads;
    readonly target: ResolvedPushTarget | null;
  }): Effect.Effect<never, GitCommandError> =>
    Effect.gen(function* () {
      if (
        input.target === null ||
        input.details.isDefaultBranch ||
        !isGitPushNonFastForwardErrorMessage(input.error.detail)
      ) {
        return yield* input.error;
      }
      const evaluation = yield* evaluateForcePushTarget({
        cwd: input.cwd,
        branch: input.branch,
        details: input.details,
        reads: input.reads,
        target: input.target,
      }).pipe(Effect.catch(() => Effect.succeed({ eligible: false as const, reason: "" })));
      if (!evaluation.eligible) {
        return yield* input.error;
      }
      return yield* new GitCommandError({
        operation: input.error.operation,
        command: input.error.command,
        cwd: input.error.cwd,
        detail: input.error.detail,
        ...(input.error.remoteAuth !== undefined ? { remoteAuth: input.error.remoteAuth } : {}),
        pushRejected: evaluation.target,
        ...(input.error.cause !== undefined ? { cause: input.error.cause } : {}),
      });
    });

  const evaluatePushTargetDefaultBranch = Effect.fn("evaluatePushTargetDefaultBranch")(
    function* (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly details: GitVcsDriver.GitStatusDetails;
      readonly reads: StatusReads;
      readonly target: ResolvedPushTarget | null;
      readonly probeRemoteIfUnknown: boolean;
    }): Effect.fn.Return<
      { readonly isDefault: false } | { readonly isDefault: true; readonly displayRef: string },
      GitCommandError
    > {
      if (input.details.isDefaultBranch) {
        return { isDefault: true, displayRef: input.branch };
      }
      if (!input.target) {
        return { isDefault: false };
      }
      const localRemoteDefault = yield* input.reads
        .defaultBranch(input.target.remoteName)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (localRemoteDefault !== null) {
        if (input.target.remoteBranch === localRemoteDefault) {
          return { isDefault: true, displayRef: input.target.remoteDisplayRef };
        }
        return { isDefault: false };
      }
      if (input.target.remoteBranch === "main" || input.target.remoteBranch === "master") {
        return { isDefault: true, displayRef: input.target.remoteDisplayRef };
      }
      if (input.probeRemoteIfUnknown) {
        const endpoint = yield* resolveSinglePushEndpoint(input.cwd, input.target.remoteName).pipe(
          Effect.catch(() => Effect.succeed({ ok: false as const, reason: "" })),
        );
        if (endpoint.ok) {
          const probe = yield* probeRemotePushEndpoint(
            input.cwd,
            input.target.remoteName,
            endpoint.pushUrl,
            input.target.remoteRef,
          ).pipe(Effect.catch(() => Effect.succeed({ ok: false as const, reason: "" })));
          if (
            probe.ok &&
            probe.advertisedDefaultBranch !== null &&
            probe.advertisedDefaultBranch === input.target.remoteBranch
          ) {
            return { isDefault: true, displayRef: input.target.remoteDisplayRef };
          }
        }
      }
      return { isDefault: false };
    },
  );

  const isPushTargetingDefaultBranch: GitVcsDriver.GitVcsDriverShape["isPushTargetingDefaultBranch"] =
    Effect.fn("isPushTargetingDefaultBranch")(function* (cwd, options) {
      const details = yield* statusDetails(cwd);
      const branch = details.branch;
      if (!branch) {
        return false;
      }
      const reads = yield* makeStatusReads(cwd);
      const currentUpstream = yield* reads.upstream.pipe(Effect.catch(() => Effect.succeed(null)));
      const requestedRemoteName = options?.remoteName?.trim() || null;
      const resolvedTarget = yield* resolveEffectivePushTarget({
        cwd,
        branch,
        details,
        reads,
        currentUpstream,
        requestedRemoteName,
      });
      const check = yield* evaluatePushTargetDefaultBranch({
        cwd,
        branch,
        details,
        reads,
        target: resolvedTarget,
        probeRemoteIfUnknown: true,
      });
      return check.isDefault;
    });

  const pushCurrentBranch: GitVcsDriver.GitVcsDriverShape["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    const details = yield* statusDetails(cwd);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* createGitCommandError(
        "GitVcsDriver.pushCurrentBranch",
        cwd,
        ["push"],
        "Cannot push from detached HEAD.",
      );
    }

    if (
      options?.disallowDefaultBranchPush === true &&
      fallbackBranch !== null &&
      details.branch !== null &&
      details.branch !== fallbackBranch
    ) {
      return yield* createGitCommandError(
        "GitVcsDriver.pushCurrentBranch.branchChanged",
        cwd,
        ["push"],
        `The checked-out branch changed before pushing (expected '${fallbackBranch}', found '${details.branch}').`,
      );
    }

    const reads = yield* makeStatusReads(cwd);
    const currentUpstream = yield* reads.upstream.pipe(Effect.catch(() => Effect.succeed(null)));
    const requestedRemoteName = options?.remoteName?.trim() || null;
    const resolvedTarget = yield* resolveEffectivePushTarget({
      cwd,
      branch,
      details,
      reads,
      currentUpstream,
      requestedRemoteName,
    });

    if (options?.disallowDefaultBranchPush === true) {
      const defaultCheck = yield* evaluatePushTargetDefaultBranch({
        cwd,
        branch,
        details,
        reads,
        target: resolvedTarget,
        probeRemoteIfUnknown: true,
      });
      if (defaultCheck.isDefault) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.defaultBranchPolicy",
          cwd,
          ["push"],
          `This project is configured to push to a feature branch instead of default branch '${defaultCheck.displayRef}'.`,
        );
      }
    }

    if (options?.forceWithLease !== undefined) {
      const lease = options.forceWithLease;
      if (!resolvedTarget) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          "Cannot force-push because no remote push destination is configured for this branch.",
        );
      }
      if (
        resolvedTarget.remoteName !== lease.remoteName ||
        resolvedTarget.remoteRef !== lease.remoteRef
      ) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          `Push destination changed since confirmation (expected '${lease.remoteName}' -> '${lease.remoteRef}', resolved '${resolvedTarget.remoteDisplayRef}'). Confirm the updated target before force-pushing.`,
        );
      }
      if (details.headSha === null || details.headSha !== lease.expectedLocalSha) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          "Local HEAD changed since force-push confirmation. Confirm the updated commits before force-pushing.",
        );
      }
      if (details.isDefaultBranch) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          `Force-with-lease push is disabled on the default branch '${branch}'.`,
        );
      }
      const localRemoteDefault = yield* reads
        .defaultBranch(resolvedTarget.remoteName)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (localRemoteDefault !== null && resolvedTarget.remoteBranch === localRemoteDefault) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          `Force-with-lease push is disabled when pushing to default branch '${resolvedTarget.remoteDisplayRef}'.`,
        );
      }
      const endpoint = yield* resolveSinglePushEndpoint(cwd, resolvedTarget.remoteName);
      if (!endpoint.ok) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          endpoint.reason,
        );
      }
      if (endpoint.pushEndpointHash !== lease.expectedPushEndpointHash) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          `Push endpoint URL for remote '${resolvedTarget.remoteName}' changed since confirmation. Confirm the updated target before force-pushing.`,
        );
      }
      const probe = yield* probeRemotePushEndpoint(
        cwd,
        resolvedTarget.remoteName,
        endpoint.pushUrl,
        resolvedTarget.remoteRef,
      );
      if (!probe.ok) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          probe.reason,
        );
      }
      if (probe.advertisedDefaultBranch === null) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          `Could not verify the default branch on remote '${resolvedTarget.remoteName}'. Force-with-lease push is disabled when the remote default branch cannot be established.`,
        );
      }
      if (probe.advertisedDefaultBranch === resolvedTarget.remoteBranch) {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
          cwd,
          ["push"],
          `Force-with-lease push is disabled when pushing to remote default branch '${resolvedTarget.remoteDisplayRef}'.`,
        );
      }
      if (details.headSha === lease.expectedRemoteSha) {
        return {
          status: "skipped_up_to_date" as const,
          branch,
          upstreamBranch: resolvedTarget.remoteDisplayRef,
        };
      }
      // Push the exact confirmed commit SHA (never mutable `HEAD`) directly to
      // the verified push endpoint URL (never re-resolving mutable remote
      // config), scrubbing any embedded URL credentials if the push fails.
      yield* executeGit(
        "GitVcsDriver.pushCurrentBranch.pushForceWithLease",
        cwd,
        [
          "push",
          `--force-with-lease=${lease.remoteRef}:${lease.expectedRemoteSha}`,
          "--",
          endpoint.pushUrl,
          `${lease.expectedLocalSha}:${lease.remoteRef}`,
        ],
        { timeoutMs: GitVcsDriver.PUSH_TIMEOUT_MS },
      ).pipe(
        Effect.mapError(
          (error) =>
            new GitCommandError({
              operation: error.operation,
              command: scrubPushEndpointFromText(error.command, endpoint.pushUrl),
              cwd: error.cwd,
              detail: scrubPushEndpointFromText(error.detail, endpoint.pushUrl),
              ...(error.remoteAuth !== undefined ? { remoteAuth: error.remoteAuth } : {}),
              ...(error.cause !== undefined ? { cause: error.cause } : {}),
            }),
        ),
      );
      // Update the local remote-tracking ref so status reflects the force-pushed
      // tip immediately, and configure upstream explicitly when needed because
      // `git push -u <url> <rawSha>:<ref>` cannot bind a local branch.
      yield* executeGit(
        "GitVcsDriver.pushCurrentBranch.pushForceWithLease.updateTrackingRef",
        cwd,
        [
          "update-ref",
          remoteTrackingRef(resolvedTarget.remoteName, resolvedTarget.remoteBranch),
          lease.expectedLocalSha,
        ],
        { allowNonZeroExit: true, timeoutMs: 5_000 },
      ).pipe(Effect.catch(() => Effect.void));
      let configuredUpstream = false;
      if (resolvedTarget.setUpstream) {
        yield* setBranchUpstream({
          cwd,
          branch,
          remoteName: resolvedTarget.remoteName,
          remoteBranch: resolvedTarget.remoteBranch,
        });
        configuredUpstream = true;
      }
      yield* reads.gitCommonDir.pipe(
        Effect.tap((gitCommonDir) =>
          Effect.sync(() => {
            const scopeKey = statusRemoteScopeKey(gitCommonDir, resolvedTarget.remoteName);
            recordPushedRemoteBranch(scopeKey, resolvedTarget.remoteBranch);
          }),
        ),
        Effect.ignore,
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: resolvedTarget.remoteDisplayRef,
        setUpstream: configuredUpstream,
      };
    }

    const runPushWithEnrichment = (operation: string, args: ReadonlyArray<string>) =>
      executeGit(operation, cwd, args, { timeoutMs: GitVcsDriver.PUSH_TIMEOUT_MS }).pipe(
        Effect.asVoid,
        Effect.tap(() =>
          resolvedTarget
            ? reads.gitCommonDir.pipe(
                Effect.tap((gitCommonDir) =>
                  Effect.sync(() => {
                    const scopeKey = statusRemoteScopeKey(gitCommonDir, resolvedTarget.remoteName);
                    recordPushedRemoteBranch(scopeKey, resolvedTarget.remoteBranch);
                  }),
                ),
                Effect.ignore,
              )
            : Effect.void,
        ),
        Effect.catch((error) =>
          enrichPushNonFastForwardError({
            error,
            cwd,
            branch,
            details,
            reads,
            target: resolvedTarget,
          }),
        ),
      );

    if (resolvedTarget?.mode === "requestedRemote") {
      yield* runPushWithEnrichment("GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote", [
        "push",
        ...(resolvedTarget.setUpstream ? ["-u"] : []),
        resolvedTarget.remoteName,
        `HEAD:${resolvedTarget.remoteRef}`,
      ]);
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: resolvedTarget.remoteDisplayRef,
        setUpstream: resolvedTarget.setUpstream,
      };
    }

    if (resolvedTarget?.mode === "triangular") {
      if (
        resolvedTarget.pushRef !== undefined &&
        resolvedTarget.pushRef !== null &&
        resolvedTarget.pushHeadSha !== undefined &&
        resolvedTarget.pushHeadSha !== null &&
        details.headSha !== null &&
        resolvedTarget.pushHeadSha === details.headSha
      ) {
        return {
          status: "skipped_up_to_date" as const,
          branch,
          upstreamBranch: resolvedTarget.pushRef,
        };
      }
      // Triangular push (branch.<name>.pushRemote or remote.pushDefault): push
      // to the configured push remote without `-u` so the pull upstream stays intact.
      yield* runPushWithEnrichment("GitVcsDriver.pushCurrentBranch.pushTriangular", [
        "push",
        resolvedTarget.remoteName,
        `HEAD:${resolvedTarget.remoteRef}`,
      ]);
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: resolvedTarget.remoteDisplayRef,
        setUpstream: false,
      };
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    if (hasNoLocalDelta) {
      if (details.hasUpstream) {
        return {
          status: "skipped_up_to_date" as const,
          branch,
          ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
        };
      }

      const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (comparableBaseBranch) {
        const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (!publishRemoteName) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        const hasRemoteBranch = yield* remoteBranchExists(cwd, publishRemoteName, branch).pipe(
          Effect.catch(() => Effect.succeed(false)),
        );
        if (hasRemoteBranch) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (!details.hasUpstream) {
      if (resolvedTarget?.mode !== "noUpstream") {
        return yield* createGitCommandError(
          "GitVcsDriver.pushCurrentBranch",
          cwd,
          ["push"],
          "Cannot push because no git remote is configured for this repository.",
        );
      }
      yield* runPushWithEnrichment("GitVcsDriver.pushCurrentBranch.pushWithUpstream", [
        "push",
        "-u",
        resolvedTarget.remoteName,
        `HEAD:${resolvedTarget.remoteRef}`,
      ]);
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: resolvedTarget.remoteDisplayRef,
        setUpstream: true,
      };
    }

    if (resolvedTarget?.mode === "upstream") {
      yield* runPushWithEnrichment("GitVcsDriver.pushCurrentBranch.pushUpstream", [
        "push",
        resolvedTarget.remoteName,
        `HEAD:${resolvedTarget.remoteRef}`,
      ]);
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: resolvedTarget.remoteDisplayRef,
        setUpstream: false,
      };
    }

    yield* runPushWithEnrichment("GitVcsDriver.pushCurrentBranch.push", ["push"]);
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  const parseStashRecoveryBranches = (stdout: string): ReadonlyMap<string, string> => {
    const recoveryBranches = new Map<string, string>();
    for (const record of stdout.split(/\r?\n/gu).filter((value) => value.length > 0)) {
      const [id = "", refName = ""] = record.split("\t");
      if (
        !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u.test(id) ||
        !refName.startsWith(THREADLINES_STASH_RECOVERY_REF_PREFIX)
      ) {
        continue;
      }
      const branchAndOperation = refName.slice(THREADLINES_STASH_RECOVERY_REF_PREFIX.length);
      const operationSeparatorIndex = branchAndOperation.lastIndexOf("/");
      if (operationSeparatorIndex <= 0) {
        continue;
      }
      recoveryBranches.set(id, branchAndOperation.slice(0, operationSeparatorIndex));
    }
    return recoveryBranches;
  };

  const parseStashEntries = (
    stdout: string,
    recoveryBranches: ReadonlyMap<string, string>,
  ): ReadonlyArray<VcsStashEntry> =>
    stdout
      .split(GIT_STASH_RECORD_SEPARATOR)
      .map((record) => record.replace(/^[\r\n]+|[\r\n]+$/gu, ""))
      .filter((record) => record.length > 0)
      .flatMap((record) => {
        const [id = "", selector = "", createdAtSeconds = "", message = ""] =
          record.split(GIT_STASH_FIELD_SEPARATOR);
        const createdAtMs = Number(createdAtSeconds) * 1_000;
        if (
          !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/u.test(id) ||
          selector.trim().length === 0 ||
          !Number.isFinite(createdAtMs)
        ) {
          return [];
        }
        return [
          {
            id,
            selector: selector.trim(),
            message: message.trim() || selector.trim(),
            createdAt: new Date(createdAtMs).toISOString(),
            recoveryBranch: recoveryBranches.get(id) ?? null,
          },
        ];
      });

  const listStashesUnlocked = Effect.fn("listStashesUnlocked")(function* (cwd: string) {
    const [stashOutput, recoveryRefOutput] = yield* Effect.all([
      runGitStdoutWithOptions(
        "GitVcsDriver.listStashes",
        cwd,
        ["stash", "list", "--format=%H%x1f%gd%x1f%ct%x1f%gs%x1e"],
        { maxOutputBytes: 512 * 1024 },
      ),
      runGitStdoutWithOptions(
        "GitVcsDriver.listStashRecoveryRefs",
        cwd,
        [
          ...WINDOWS_NO_LAZY_FETCH,
          "for-each-ref",
          "--format=%(objectname)%09%(refname)",
          THREADLINES_STASH_RECOVERY_REF_PREFIX,
        ],
        { maxOutputBytes: 512 * 1024 },
      ),
    ]);
    return parseStashEntries(stashOutput, parseStashRecoveryBranches(recoveryRefOutput));
  });

  const conflictedPaths = Effect.fn("conflictedPaths")(function* (cwd: string) {
    const stdout = yield* runGitStdout(
      "GitVcsDriver.stash.conflictedPaths",
      cwd,
      ["diff", "--name-only", "--diff-filter=U", "-z"],
      true,
    );
    return stdout.split("\0").filter((filePath) => filePath.length > 0);
  });

  const ensureStashableWorkingTree = Effect.fn("ensureStashableWorkingTree")(function* (
    cwd: string,
  ) {
    const details = yield* statusDetails(cwd);
    if (!details.hasWorkingTreeChanges) {
      return yield* createGitCommandError(
        "GitVcsDriver.createStash",
        cwd,
        ["stash", "push"],
        "There are no local changes to stash.",
      );
    }
    if (
      details.workingTree.files.some(
        (file) => file.indexStatus === "unmerged" || file.worktreeStatus === "unmerged",
      )
    ) {
      return yield* createGitCommandError(
        "GitVcsDriver.createStash",
        cwd,
        ["stash", "push"],
        "Resolve the current merge conflicts before stashing changes.",
      );
    }

    const porcelain = yield* runGitStdout(
      "GitVcsDriver.createStash.submoduleStatus",
      cwd,
      ["status", "--porcelain=2", "--untracked-files=all", "--ignore-submodules=none"],
      true,
    );
    const hasDirtySubmodule = porcelain.split(/\r?\n/gu).some((line) => {
      if (!line.startsWith("1 ") && !line.startsWith("2 ")) {
        return false;
      }
      const submoduleState = line.split(" ", 4)[2] ?? "";
      return submoduleState.startsWith("S") && submoduleState !== "S...";
    });
    if (hasDirtySubmodule) {
      return yield* createGitCommandError(
        "GitVcsDriver.createStash",
        cwd,
        ["stash", "push"],
        "A submodule contains local changes. Stash or commit the submodule changes before continuing.",
      );
    }
    return details;
  });

  const createStashUnlocked = Effect.fn("createStashUnlocked")(function* (input: {
    readonly cwd: string;
    readonly includeUntracked: boolean;
    readonly message?: string | undefined;
  }) {
    yield* ensureStashableWorkingTree(input.cwd);
    const previousStashes = yield* listStashesUnlocked(input.cwd);
    const args = [
      "stash",
      "push",
      ...(input.includeUntracked ? ["--include-untracked"] : []),
      ...(input.message ? ["--message", input.message] : []),
    ];
    yield* executeGit("GitVcsDriver.createStash", input.cwd, args, {
      timeoutMs: 30_000,
      fallbackErrorMessage: "git stash push failed",
    });
    const stashes = yield* listStashesUnlocked(input.cwd);
    const stash = stashes[0];
    if (!stash || stashes.length <= previousStashes.length) {
      return yield* createGitCommandError(
        "GitVcsDriver.createStash",
        input.cwd,
        args,
        "Git did not create a new stash. Review the working tree and try again.",
      );
    }
    return stash;
  });

  const verifyStashTarget = Effect.fn("verifyStashTarget")(function* (input: {
    readonly cwd: string;
    readonly selector: string;
    readonly expectedStashId: string;
    readonly operation: string;
  }) {
    const result = yield* executeGit(
      input.operation,
      input.cwd,
      ["rev-parse", "--verify", `${input.selector}^{commit}`],
      { allowNonZeroExit: true, timeoutMs: 10_000 },
    );
    const actualId = result.stdout.trim();
    if (result.exitCode !== 0 || actualId.toLowerCase() !== input.expectedStashId.toLowerCase()) {
      return yield* createGitCommandError(
        input.operation,
        input.cwd,
        ["rev-parse", "--verify", `${input.selector}^{commit}`],
        "The selected stash changed after it was loaded. Refresh the stash list and try again.",
      );
    }
  });

  const dropVerifiedStashUnlocked = Effect.fn("dropVerifiedStashUnlocked")(function* (input: {
    readonly cwd: string;
    readonly selector: string;
    readonly expectedStashId: string;
    readonly strict: boolean;
  }) {
    const verification = yield* verifyStashTarget({
      cwd: input.cwd,
      selector: input.selector,
      expectedStashId: input.expectedStashId,
      operation: "GitVcsDriver.dropStash.verify",
    }).pipe(Effect.exit);
    if (Exit.isFailure(verification)) {
      if (input.strict) {
        return yield* Effect.failCause(verification.cause);
      }
      return false;
    }
    yield* executeGit("GitVcsDriver.dropStash", input.cwd, [
      "stash",
      "drop",
      "--quiet",
      input.selector,
    ]);
    return true;
  });

  const applyStashUnlocked = Effect.fn("applyStashUnlocked")(function* (input: {
    readonly cwd: string;
    readonly selector: string;
    readonly expectedStashId: string;
    readonly dropAfterApply: boolean;
  }) {
    yield* verifyStashTarget({
      cwd: input.cwd,
      selector: input.selector,
      expectedStashId: input.expectedStashId,
      operation: "GitVcsDriver.applyStash.verify",
    });
    const applyResult = yield* executeGit(
      "GitVcsDriver.applyStash",
      input.cwd,
      ["stash", "apply", "--index", input.expectedStashId],
      { allowNonZeroExit: true, timeoutMs: 30_000 },
    );
    const conflicts = yield* conflictedPaths(input.cwd);
    if (applyResult.exitCode !== 0) {
      if (conflicts.length > 0) {
        return {
          status: "conflicted" as const,
          stashId: input.expectedStashId,
          dropped: false,
          conflictedPaths: conflicts,
        };
      }
      return yield* createGitCommandError(
        "GitVcsDriver.applyStash",
        input.cwd,
        ["stash", "apply", "--index", input.expectedStashId],
        applyResult.stderr.trim() ||
          applyResult.stdout.trim() ||
          "Git could not restore the selected stash.",
      );
    }

    const dropped = input.dropAfterApply
      ? yield* dropVerifiedStashUnlocked({
          cwd: input.cwd,
          selector: input.selector,
          expectedStashId: input.expectedStashId,
          strict: false,
        })
      : false;
    return {
      status: "applied" as const,
      stashId: input.expectedStashId,
      dropped,
      conflictedPaths: [],
    };
  });

  const restoreProtectedStashUnlocked = Effect.fn("restoreProtectedStashUnlocked")(
    function* (input: {
      readonly cwd: string;
      readonly selector: string;
      readonly stashId: string;
      readonly recoveryRef: string;
    }) {
      const applyArgs = ["stash", "apply", "--index", input.recoveryRef] as const;
      const applyResult = yield* executeGit(
        "GitVcsDriver.pullCurrentBranch.restore",
        input.cwd,
        applyArgs,
        { allowNonZeroExit: true, timeoutMs: 30_000 },
      );
      const conflicts = yield* conflictedPaths(input.cwd);
      if (applyResult.exitCode !== 0) {
        return {
          status: conflicts.length > 0 ? ("conflicted" as const) : ("failed" as const),
          stashDropped: false,
          conflictedPaths: conflicts,
          detail:
            applyResult.stderr.trim() ||
            applyResult.stdout.trim() ||
            "Git could not restore the protected local changes.",
        };
      }

      const stashDropped = yield* dropVerifiedStashUnlocked({
        cwd: input.cwd,
        selector: input.selector,
        expectedStashId: input.stashId,
        strict: false,
      });
      yield* runGit(
        "GitVcsDriver.pullCurrentBranch.deleteStashRecoveryRef",
        input.cwd,
        ["update-ref", "-d", input.recoveryRef, input.stashId],
        true,
      );
      return {
        status: "applied" as const,
        stashDropped,
        conflictedPaths: [],
        detail: "",
      };
    },
  );

  const listStashes: GitVcsDriver.GitVcsDriverShape["listStashes"] = (input) =>
    withGitMutationPermitForCwd(
      input.cwd,
      listStashesUnlocked(input.cwd).pipe(Effect.map((stashes) => ({ stashes }))),
    );

  const createStash: GitVcsDriver.GitVcsDriverShape["createStash"] = (input) =>
    withGitMutationPermitForCwd(
      input.cwd,
      createStashUnlocked(input).pipe(Effect.map((stash) => ({ stash }))),
    );

  const applyStash: GitVcsDriver.GitVcsDriverShape["applyStash"] = (input) =>
    withGitMutationPermitForCwd(input.cwd, applyStashUnlocked(input));

  const dropStash: GitVcsDriver.GitVcsDriverShape["dropStash"] = (input) =>
    withGitMutationPermitForCwd(
      input.cwd,
      dropVerifiedStashUnlocked({
        cwd: input.cwd,
        selector: input.selector,
        expectedStashId: input.expectedStashId,
        strict: true,
      }).pipe(Effect.as({ stashId: input.expectedStashId })),
    );

  const pullRefsHaveCommonAncestor = Effect.fn("pullRefsHaveCommonAncestor")(function* (
    cwd: string,
    localSha: string,
    upstreamSha: string,
  ) {
    const args = [...WINDOWS_NO_LAZY_FETCH, "merge-base", localSha, upstreamSha] as const;
    const result = yield* executeGit("GitVcsDriver.pullCurrentBranch.mergeBase", cwd, args, {
      allowNonZeroExit: true,
      timeoutMs: 10_000,
    });
    if (result.exitCode === 0) {
      return true;
    }
    if (result.exitCode === 1) {
      return false;
    }
    return yield* createGitCommandError(
      "GitVcsDriver.pullCurrentBranch.mergeBase",
      cwd,
      args,
      result.stderr.trim() || "git merge-base failed",
    );
  });

  const pullCanFastForward = Effect.fn("pullCanFastForward")(function* (
    cwd: string,
    localSha: string,
    upstreamSha: string,
  ) {
    const args = [
      ...WINDOWS_NO_LAZY_FETCH,
      "merge-base",
      "--is-ancestor",
      localSha,
      upstreamSha,
    ] as const;
    const result = yield* executeGit("GitVcsDriver.pullCurrentBranch.fastForwardCheck", cwd, args, {
      allowNonZeroExit: true,
      timeoutMs: 10_000,
    });
    if (result.exitCode === 0) {
      return true;
    }
    if (result.exitCode === 1) {
      return false;
    }
    return yield* createGitCommandError(
      "GitVcsDriver.pullCurrentBranch.fastForwardCheck",
      cwd,
      args,
      result.stderr.trim() || "git merge-base --is-ancestor failed",
    );
  });

  const findEquivalentUpstreamCommit = Effect.fn("findEquivalentUpstreamCommit")(function* (
    cwd: string,
    localSha: string,
    upstreamSha: string,
  ) {
    const localTree = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.localTree",
      cwd,
      ["rev-parse", `${localSha}^{tree}`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    const upstreamCommits = yield* runGitStdoutWithOptions(
      "GitVcsDriver.pullCurrentBranch.upstreamTrees",
      cwd,
      ["log", "--format=%H%x09%T", "--max-count=5000", upstreamSha],
      { maxOutputBytes: 1024 * 1024 },
    );
    for (const line of upstreamCommits.split(/\r?\n/u)) {
      const [commitSha, treeSha] = line.trim().split("\t");
      if (commitSha && treeSha === localTree) {
        return commitSha;
      }
    }
    return null;
  });

  const findReconciliationPreviousHead = Effect.fn("findReconciliationPreviousHead")(function* (
    cwd: string,
    reflogAction: string,
  ) {
    const reflog = yield* runGitStdoutWithOptions(
      "GitVcsDriver.pullCurrentBranch.reconciliationReflog",
      cwd,
      ["reflog", "show", "--format=%H%x09%gs", "--max-count=100", "HEAD"],
      { maxOutputBytes: 128 * 1024 },
    );
    const entries = reflog
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const resetSubject = `${reflogAction}: updating HEAD`;
    const resetIndex = entries.findIndex((entry) => entry.split("\t", 2)[1] === resetSubject);
    const previousEntry = resetIndex >= 0 ? entries[resetIndex + 1] : undefined;
    const previousSha = previousEntry?.split("\t", 1)[0]?.trim();
    if (previousSha) {
      return previousSha;
    }

    return yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.reconciliationOrigHead",
      cwd,
      ["rev-parse", "ORIG_HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
  });

  const pullCurrentBranch: GitVcsDriver.GitVcsDriverShape["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (input) {
    const { cwd, historyReconciliation, stashLocalChanges = false } = input;
    if (historyReconciliation && stashLocalChanges) {
      return yield* createGitCommandError(
        "GitVcsDriver.pullCurrentBranch",
        cwd,
        ["pull", "--ff-only"],
        "Stashing local changes cannot be combined with rewritten-history reconciliation.",
      );
    }
    return yield* withGitMutationPermitForCwd(
      cwd,
      Effect.gen(function* () {
        const details = yield* statusDetails(cwd);
        const refName = details.branch;
        if (!refName) {
          return yield* createGitCommandError(
            "GitVcsDriver.pullCurrentBranch",
            cwd,
            ["pull", "--ff-only"],
            "Cannot pull from detached HEAD.",
          );
        }
        if (!details.hasUpstream) {
          return yield* createGitCommandError(
            "GitVcsDriver.pullCurrentBranch",
            cwd,
            ["pull", "--ff-only"],
            "Current branch has no upstream configured. Push with upstream first.",
          );
        }
        const currentUpstream = yield* resolveCurrentUpstream(cwd);
        if (!currentUpstream) {
          return yield* createGitCommandError(
            "GitVcsDriver.pullCurrentBranch",
            cwd,
            ["pull", "--ff-only"],
            "Current branch upstream could not be resolved.",
          );
        }
        const upstreamTrackingRef = remoteTrackingRef(
          currentUpstream.remoteName,
          currentUpstream.branchName,
        );
        yield* executeGit(
          "GitVcsDriver.pullCurrentBranch.fetch",
          cwd,
          [
            "fetch",
            GIT_FETCH_NO_WRITE_FETCH_HEAD,
            currentUpstream.remoteName,
            remoteBranchFetchRefspec(currentUpstream.remoteName, currentUpstream.branchName),
          ],
          {
            timeoutMs: 30_000,
            fallbackErrorMessage: "git fetch upstream failed",
          },
        );

        const refreshedBeforePull = yield* statusDetails(cwd);
        const refreshedUpstream = yield* resolveCurrentUpstream(cwd);
        if (
          refreshedBeforePull.branch !== refName ||
          refreshedUpstream?.upstreamRef !== currentUpstream.upstreamRef
        ) {
          return yield* createGitCommandError(
            "GitVcsDriver.pullCurrentBranch.revalidate",
            cwd,
            ["pull", "--ff-only"],
            "The current branch or its upstream changed while the pull was fetching. Review the updated repository state and pull again.",
          );
        }
        const localSha = yield* runGitStdout(
          "GitVcsDriver.pullCurrentBranch.localSha",
          cwd,
          ["rev-parse", "HEAD"],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        const upstreamSha = yield* runGitStdout(
          "GitVcsDriver.pullCurrentBranch.upstreamSha",
          cwd,
          ["rev-parse", upstreamTrackingRef],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        if (historyReconciliation) {
          const mismatch =
            refName !== historyReconciliation.refName
              ? `Current branch changed from '${historyReconciliation.refName}' to '${refName}'.`
              : currentUpstream.upstreamRef !== historyReconciliation.upstreamRef
                ? `Upstream changed from '${historyReconciliation.upstreamRef}' to '${currentUpstream.upstreamRef}'.`
                : localSha !== historyReconciliation.expectedLocalSha
                  ? `Local HEAD changed from '${historyReconciliation.expectedLocalSha}' to '${localSha}'.`
                  : upstreamSha !== historyReconciliation.expectedUpstreamSha
                    ? `Upstream HEAD changed from '${historyReconciliation.expectedUpstreamSha}' to '${upstreamSha}'.`
                    : refreshedBeforePull.hasWorkingTreeChanges
                      ? "The working tree has uncommitted changes. Commit or stash them before reconciling rewritten history."
                      : null;
          if (mismatch) {
            return yield* createGitCommandError(
              "GitVcsDriver.pullCurrentBranch.reconcile",
              cwd,
              ["pull", "--ff-only"],
              `${mismatch} Review the updated repository state and confirm again.`,
            );
          }
        }
        const hasCommonAncestor = yield* pullRefsHaveCommonAncestor(cwd, localSha, upstreamSha);

        if (!hasCommonAncestor) {
          if (!historyReconciliation) {
            const equivalentUpstreamCommitSha = yield* findEquivalentUpstreamCommit(
              cwd,
              localSha,
              upstreamSha,
            ).pipe(Effect.catch(() => Effect.succeed(null)));
            return {
              status: "requires_history_reconciliation" as const,
              refName,
              upstreamRef: currentUpstream.upstreamRef,
              localSha,
              upstreamSha,
              equivalentUpstreamCommitSha,
            };
          }

          const preResetDetails = yield* statusDetails(cwd);
          const preResetUpstream = yield* resolveCurrentUpstream(cwd);
          const preResetLocalSha = yield* runGitStdout(
            "GitVcsDriver.pullCurrentBranch.preResetLocalSha",
            cwd,
            ["rev-parse", "HEAD"],
            true,
          ).pipe(Effect.map((stdout) => stdout.trim()));
          const preResetUpstreamSha = yield* runGitStdout(
            "GitVcsDriver.pullCurrentBranch.preResetUpstreamSha",
            cwd,
            ["rev-parse", upstreamTrackingRef],
            true,
          ).pipe(Effect.map((stdout) => stdout.trim()));
          const preResetMismatch =
            preResetDetails.branch !== historyReconciliation.refName
              ? `Current branch changed from '${historyReconciliation.refName}' to '${preResetDetails.branch ?? "detached HEAD"}'.`
              : preResetUpstream?.upstreamRef !== historyReconciliation.upstreamRef
                ? `Upstream changed from '${historyReconciliation.upstreamRef}' to '${preResetUpstream?.upstreamRef ?? "none"}'.`
                : preResetLocalSha !== historyReconciliation.expectedLocalSha
                  ? `Local HEAD changed from '${historyReconciliation.expectedLocalSha}' to '${preResetLocalSha}'.`
                  : preResetUpstreamSha !== historyReconciliation.expectedUpstreamSha
                    ? `Upstream HEAD changed from '${historyReconciliation.expectedUpstreamSha}' to '${preResetUpstreamSha}'.`
                    : preResetDetails.hasWorkingTreeChanges
                      ? "The working tree has uncommitted changes. Commit or stash them before reconciling rewritten history."
                      : null;
          if (preResetMismatch) {
            return yield* createGitCommandError(
              "GitVcsDriver.pullCurrentBranch.revalidateBeforeReset",
              cwd,
              ["pull", "--ff-only"],
              `${preResetMismatch} Review the updated repository state and confirm again.`,
            );
          }
          if (yield* pullRefsHaveCommonAncestor(cwd, preResetLocalSha, preResetUpstreamSha)) {
            return yield* createGitCommandError(
              "GitVcsDriver.pullCurrentBranch.revalidateBeforeReset",
              cwd,
              ["pull", "--ff-only"],
              "The local and upstream branches no longer have unrelated histories. Review the updated repository state and pull again.",
            );
          }

          const recoveryRef = `refs/threadlines/recovery/${refName}/${localSha.slice(0, 12)}-${randomUUID()}`;
          yield* runGit("GitVcsDriver.pullCurrentBranch.createRecoveryRef", cwd, [
            "update-ref",
            recoveryRef,
            localSha,
            "",
          ]);

          const reconciliationId = randomUUID();
          const reflogAction = `threadlines-history-reconciliation-${reconciliationId}`;
          yield* executeGit(
            "GitVcsDriver.pullCurrentBranch.reset",
            cwd,
            ["reset", "--keep", upstreamSha],
            {
              env: { GIT_REFLOG_ACTION: reflogAction },
              timeoutMs: 30_000,
              fallbackErrorMessage: "git history reconciliation reset failed",
            },
          );
          const actualPreviousHead = yield* findReconciliationPreviousHead(cwd, reflogAction);
          yield* runGit("GitVcsDriver.pullCurrentBranch.updateRecoveryRef", cwd, [
            "update-ref",
            recoveryRef,
            actualPreviousHead,
            localSha,
          ]);
          const [reconciledHeadSha, recoveredHeadSha, reconciledDetails, reconciledUpstream] =
            yield* Effect.all([
              runGitStdout("GitVcsDriver.pullCurrentBranch.reconciledHeadSha", cwd, [
                "rev-parse",
                "HEAD",
              ]).pipe(Effect.map((stdout) => stdout.trim())),
              runGitStdout("GitVcsDriver.pullCurrentBranch.recoveredHeadSha", cwd, [
                "rev-parse",
                recoveryRef,
              ]).pipe(Effect.map((stdout) => stdout.trim())),
              statusDetails(cwd),
              resolveCurrentUpstream(cwd),
            ]);
          if (
            reconciledHeadSha !== upstreamSha ||
            recoveredHeadSha !== actualPreviousHead ||
            reconciledDetails.branch !== refName ||
            reconciledUpstream?.upstreamRef !== currentUpstream.upstreamRef
          ) {
            return yield* createGitCommandError(
              "GitVcsDriver.pullCurrentBranch.verifyReconciliation",
              cwd,
              ["rev-parse", "HEAD"],
              `History reconciliation post-verification failed. The recovery ref '${recoveryRef}' preserves commit '${recoveredHeadSha}'. Review the repository state before continuing.`,
            );
          }
          return {
            status: "reconciled" as const,
            refName,
            upstreamRef: currentUpstream.upstreamRef,
            recoveryRef,
          };
        }

        if (historyReconciliation) {
          return yield* createGitCommandError(
            "GitVcsDriver.pullCurrentBranch.reconcile",
            cwd,
            ["pull", "--ff-only"],
            "The local and upstream branches no longer have unrelated histories. Review the updated repository state and pull again.",
          );
        }

        if (stashLocalChanges && refreshedBeforePull.hasWorkingTreeChanges) {
          if (localSha === upstreamSha) {
            return {
              status: "skipped_up_to_date" as const,
              refName,
              upstreamRef: currentUpstream.upstreamRef,
            };
          }
          if (!(yield* pullCanFastForward(cwd, localSha, upstreamSha))) {
            return yield* createGitCommandError(
              "GitVcsDriver.pullCurrentBranch.protectChanges",
              cwd,
              ["merge", "--ff-only", upstreamSha],
              "The local and upstream branches have diverged. Resolve the divergence before stashing and pulling.",
            );
          }

          const operationId = randomUUID();
          const stash = yield* createStashUnlocked({
            cwd,
            includeUntracked: true,
            message: `Threadlines pull ${refName} ${operationId}`,
          });
          const recoveryRef = `refs/threadlines/recovery/stash/${refName}/${operationId}`;
          const createRecoveryRefResult = yield* executeGit(
            "GitVcsDriver.pullCurrentBranch.createStashRecoveryRef",
            cwd,
            ["update-ref", recoveryRef, stash.id, ""],
            { allowNonZeroExit: true },
          );
          if (createRecoveryRefResult.exitCode !== 0) {
            return {
              status: "update_failed_with_protected_changes" as const,
              refName,
              upstreamRef: currentUpstream.upstreamRef,
              stashId: stash.id,
              recoveryRef: null,
              detail:
                "The branch was not updated because Threadlines could not create the extra recovery reference. Your local changes remain protected in the listed stash.",
              conflictedPaths: [],
            };
          }

          const restoreAfterStoppedUpdate = Effect.fn("restoreAfterStoppedUpdate")(function* (
            detail: string,
          ) {
            const restore = yield* restoreProtectedStashUnlocked({
              cwd,
              selector: stash.selector,
              stashId: stash.id,
              recoveryRef,
            });
            if (restore.status === "applied") {
              return yield* createGitCommandError(
                "GitVcsDriver.pullCurrentBranch.protectChanges",
                cwd,
                ["merge", "--ff-only", upstreamSha],
                detail,
              );
            }
            return {
              status: "update_failed_with_protected_changes" as const,
              refName,
              upstreamRef: currentUpstream.upstreamRef,
              stashId: stash.id,
              recoveryRef,
              detail: `${detail} ${restore.detail}`.trim(),
              conflictedPaths: restore.conflictedPaths,
            };
          });

          const [postStashDetails, postStashUpstream, postStashLocalSha, postStashUpstreamSha] =
            yield* Effect.all([
              statusDetails(cwd),
              resolveCurrentUpstream(cwd),
              runGitStdout("GitVcsDriver.pullCurrentBranch.postStashLocalSha", cwd, [
                "rev-parse",
                "HEAD",
              ]).pipe(Effect.map((stdout) => stdout.trim())),
              runGitStdout("GitVcsDriver.pullCurrentBranch.postStashUpstreamSha", cwd, [
                "rev-parse",
                upstreamTrackingRef,
              ]).pipe(Effect.map((stdout) => stdout.trim())),
            ]);
          const postStashMismatch =
            postStashDetails.branch !== refName
              ? "The current branch changed while local changes were being protected."
              : postStashUpstream?.upstreamRef !== currentUpstream.upstreamRef
                ? "The upstream changed while local changes were being protected."
                : postStashLocalSha !== localSha
                  ? "Local HEAD changed while local changes were being protected."
                  : postStashUpstreamSha !== upstreamSha
                    ? "Upstream HEAD changed while local changes were being protected."
                    : postStashDetails.hasWorkingTreeChanges
                      ? "The working tree changed while local changes were being protected."
                      : null;
          if (postStashMismatch) {
            return yield* restoreAfterStoppedUpdate(
              `${postStashMismatch} The protected update was stopped.`,
            );
          }

          const mergeResult = yield* executeGit(
            "GitVcsDriver.pullCurrentBranch.mergeProtected",
            cwd,
            ["merge", "--ff-only", upstreamSha],
            { allowNonZeroExit: true, timeoutMs: 30_000 },
          );
          if (mergeResult.exitCode !== 0) {
            return yield* restoreAfterStoppedUpdate(
              mergeResult.stderr.trim() ||
                mergeResult.stdout.trim() ||
                "The fast-forward update failed.",
            );
          }

          const afterProtectedMergeSha = yield* runGitStdout(
            "GitVcsDriver.pullCurrentBranch.afterProtectedMergeSha",
            cwd,
            ["rev-parse", "HEAD"],
          ).pipe(Effect.map((stdout) => stdout.trim()));
          if (afterProtectedMergeSha !== upstreamSha) {
            return yield* restoreAfterStoppedUpdate(
              "The branch did not reach the expected upstream commit.",
            );
          }

          const restore = yield* restoreProtectedStashUnlocked({
            cwd,
            selector: stash.selector,
            stashId: stash.id,
            recoveryRef,
          });
          if (restore.status === "conflicted") {
            return {
              status: "pulled_with_restore_conflicts" as const,
              refName,
              upstreamRef: currentUpstream.upstreamRef,
              stashId: stash.id,
              recoveryRef,
              conflictedPaths: restore.conflictedPaths,
            };
          }
          if (restore.status === "failed") {
            return {
              status: "pulled_with_restore_failure" as const,
              refName,
              upstreamRef: currentUpstream.upstreamRef,
              stashId: stash.id,
              recoveryRef,
              detail: restore.detail,
            };
          }
          return {
            status: "pulled_with_restored_changes" as const,
            refName,
            upstreamRef: currentUpstream.upstreamRef,
            stashId: stash.id,
            stashDropped: restore.stashDropped,
          };
        }

        yield* executeGit(
          "GitVcsDriver.pullCurrentBranch.merge",
          cwd,
          ["merge", "--ff-only", upstreamTrackingRef],
          {
            timeoutMs: 30_000,
            fallbackErrorMessage: "git fast-forward merge failed",
          },
        );

        const afterSha = yield* runGitStdout(
          "GitVcsDriver.pullCurrentBranch.afterSha",
          cwd,
          ["rev-parse", "HEAD"],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        const refreshed = yield* statusDetails(cwd);
        return {
          status:
            localSha.length > 0 && localSha === afterSha
              ? ("skipped_up_to_date" as const)
              : ("pulled" as const),
          refName,
          upstreamRef: refreshed.upstreamRef,
        };
      }),
    );
  });

  const readRangeContext: GitVcsDriver.GitVcsDriverShape["readRangeContext"] = Effect.fn(
    "readRangeContext",
  )(function* (cwd, baseRef) {
    const range = `${baseRef}..HEAD`;
    const [commitSummary, diffSummary, diffPatch] = yield* Effect.all(
      [
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.log",
          cwd,
          ["log", "--oneline", range],
          {
            maxOutputBytes: RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffStat",
          cwd,
          ["diff", "--no-color", "--stat", range],
          {
            maxOutputBytes: RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffPatch",
          cwd,
          ["diff", "--no-color", "--no-ext-diff", "--patch", "--minimal", range],
          {
            maxOutputBytes: RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
      ],
      { concurrency: "unbounded" },
    );

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    };
  });

  const readConfigValue: GitVcsDriver.GitVcsDriverShape["readConfigValue"] = (cwd, key) =>
    runGitStdout("GitVcsDriver.readConfigValue", cwd, ["config", "--get", key], true).pipe(
      Effect.map((stdout) => stdout.trim()),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  /**
   * Turn `git worktree list --porcelain` output into checkouts that actually
   * exist on disk. Git keeps listing worktrees whose directory was deleted by
   * hand, so callers that resolve a path (branch pickers, cwd inference) would
   * otherwise point at nothing.
   */
  /**
   * The checkouts `git worktree list --porcelain` reports whose folder still
   * exists. The folders are checked side by side: a repository with ~90
   * worktrees took seconds checking them one after another on a busy server,
   * and every branch list waits on this.
   */
  const parseWorktreeList = Effect.fn("parseWorktreeList")(function* (
    result: GitVcsDriver.ExecuteGitResult,
  ) {
    if (result.exitCode !== 0) {
      return [] as ReadonlyArray<GitVcsDriver.GitWorktreeEntry>;
    }
    const registrations = parseWorktreeRegistrations(result.stdout, path.normalize);
    const present = yield* Effect.forEach(
      registrations,
      (registration) =>
        fileSystem.stat(registration.path).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        ),
      { concurrency: WORKTREE_EXISTS_CONCURRENCY },
    );
    return registrations.flatMap((registration, index): Array<GitVcsDriver.GitWorktreeEntry> =>
      present[index]
        ? [
            {
              path: registration.path,
              branch: registration.branch,
              isMain: index === 0 || registration.bare,
              prunable: registration.prunable,
              ...(registration.lockReason === null ? {} : { lockReason: registration.lockReason }),
            },
          ]
        : [],
    );
  });

  const listWorktrees: GitVcsDriver.GitVcsDriverShape["listWorktrees"] = Effect.fn("listWorktrees")(
    function* (input) {
      const worktreeList = yield* executeGit(
        "GitVcsDriver.listWorktrees",
        input.cwd,
        ["worktree", "list", "--porcelain"],
        {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        },
      ).pipe(
        Effect.catchIf(isMissingGitCwdError, () =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(128),
            stdout: "",
            stderr: "fatal: not a git repository",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
        ),
      );
      return yield* parseWorktreeList(worktreeList);
    },
  );

  const findWorktreeByBranch: GitVcsDriver.GitVcsDriverShape["findWorktreeByBranch"] = Effect.fn(
    "findWorktreeByBranch",
  )(function* (input) {
    if (yield* fastRefs.noWorktreeOnBranchFast(input.cwd, input.branchName)) {
      return null;
    }
    const entries = yield* listWorktrees({ cwd: input.cwd });
    return entries.find((entry) => entry.branch === input.branchName) ?? null;
  });

  const hasLocalBranch: GitVcsDriver.GitVcsDriverShape["branchExists"] = Effect.fn("branchExists")(
    function* (input) {
      if (yield* fastRefs.branchNotPresentFast(input.cwd, input.branchName)) {
        return false;
      }
      const expectedRef = `refs/heads/${input.branchName}`;
      const result = yield* executeGit(
        "GitVcsDriver.branchExists",
        input.cwd,
        [...WINDOWS_NO_LAZY_FETCH, "for-each-ref", "--format=%(refname)%09%(symref)", expectedRef],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      );
      if (result.exitCode !== 0) {
        return false;
      }
      return result.stdout.split("\n").some((line) => {
        if (line.length === 0) return false;
        const [fullRefName, symbolicTarget] = line.split("\t");
        return fullRefName === expectedRef && !symbolicTarget;
      });
    },
  );

  /**
   * Normalized absolute path of the repository's shared git directory, or null
   * when it cannot be determined.
   */
  const resolveWorktreeCommonDir = Effect.fn("resolveWorktreeCommonDir")(function* (cwd: string) {
    const result = yield* executeGit(
      "GitVcsDriver.listWorktreeStatuses.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    ).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));
    if (result === null || result.exitCode !== 0) {
      return null;
    }
    const rawGitCommonDir = result.stdout.trim();
    if (rawGitCommonDir.length === 0) {
      return null;
    }
    return path.normalize(yield* absoluteGitCommonDir(cwd, rawGitCommonDir));
  });

  /**
   * Absolute path of the repository's main checkout, derived from the shared
   * git directory. Null when it cannot be determined (bare repositories), in
   * which case no listed checkout is reported as the root.
   */
  const resolveMainWorktreePath = Effect.fn("resolveMainWorktreePath")(function* (cwd: string) {
    const gitCommonDir = yield* resolveWorktreeCommonDir(cwd);
    if (gitCommonDir === null || path.basename(gitCommonDir) !== ".git") {
      return null;
    }
    return path.dirname(gitCommonDir);
  });

  const realPathOrSelf = (candidate: string): Effect.Effect<string> =>
    fileSystem
      .realPath(candidate)
      .pipe(Effect.catch(() => Effect.succeed(path.resolve(candidate))));

  // A worktree can put a folder past MAX_PATH even when it fits in the original
  // checkout. Git for Windows can then skip it in both status and add with only
  // a warning. Check, save and restore with the same path support as worktree add/remove.
  const windowsCheckout = (checkoutHost?.platform ?? process.platform) === "win32";
  const longPathArgs = windowsCheckout ? ["-c", "core.longpaths=true"] : [];

  /**
   * How many paths have uncommitted changes in one checkout, or null when git
   * could not read it (a timeout, a broken checkout). Unknown stays unknown:
   * the cleanup dialog force-deletes whatever this reports as clean.
   */
  const readWorktreeChangedFileCount = (cwd: string): Effect.Effect<number | null> =>
    executeGit(
      "GitVcsDriver.listWorktreeStatuses.status",
      cwd,
      [...longPathArgs, "status", "--porcelain", "--ignore-submodules=none"],
      {
        timeoutMs: 10_000,
        allowNonZeroExit: true,
      },
    ).pipe(
      Effect.map((result) =>
        result.exitCode === 0
          ? result.stdout.split("\n").filter((line) => line.trim().length > 0).length
          : null,
      ),
      Effect.catch(() => Effect.succeed(null)),
    );

  /** The default `~/.threadlines/worktrees` folder, where every checkout is one Threadlines made. */
  const isInDefaultWorktreesDir = (realPath: string): Effect.Effect<boolean> =>
    realPathOrSelf(worktreesDir).pipe(
      Effect.map((root) => {
        const relative = path.relative(root, realPath);
        return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
      }),
    );

  /** When the commit a checkout is on was made, or null (no commit yet, unreadable). */
  const readWorktreeLastCommitAt = (cwd: string): Effect.Effect<string | null> =>
    executeGit(
      "GitVcsDriver.listWorktreeStatuses.lastCommit",
      cwd,
      ["log", "-1", "--format=%cI", "HEAD"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        const at = result.exitCode === 0 ? result.stdout.trim() : "";
        return at.length > 0 ? at : null;
      }),
      Effect.catch(() => Effect.succeed(null)),
    );

  /**
   * Strict cleanliness verification proving zero modified, staged, untracked,
   * submodule, or gitignored files and zero `--assume-unchanged` /
   * `--skip-worktree` flags. `rebuildable` means the only leftovers are ignored
   * packages, build output and tool caches, and `packages` that packages are
   * among them. Fails closed (`other`) on any inspection error.
   */
  const inspectWorktreeLeftovers = (worktreePath: string): Effect.Effect<WorktreeLeftovers> =>
    listIgnoredWhenClean(worktreePath).pipe(
      Effect.flatMap((ignored): Effect.Effect<WorktreeLeftovers> => {
        const other: WorktreeLeftovers = { left: "other", packages: false, ignored: [] };
        if (ignored === null) return Effect.succeed(other);
        if (ignored.length === 0) return Effect.succeed({ ...other, left: "none" });
        return Effect.promise(() => canRebuildIgnoredPaths(worktreePath, ignored)).pipe(
          Effect.map((rebuildable) =>
            rebuildable
              ? { left: "rebuildable", packages: includesPackages(ignored), ignored }
              : other,
          ),
        );
      }),
    );

  /** Everything `git status` lists in a checkout, ignored files included, or null. */
  const readStatusWithIgnored = (
    worktreePath: string,
  ): Effect.Effect<ReadonlyArray<string> | null> =>
    executeGit(
      "GitVcsDriver.isWorktreeCleanIncludingIgnored.status",
      worktreePath,
      [
        ...longPathArgs,
        "--no-optional-locks",
        "-c",
        "diff.ignoreSubmodules=none",
        "status",
        "--porcelain=v1",
        "-z",
        "-uall",
        "--ignored=matching",
      ],
      { timeoutMs: 10_000, allowNonZeroExit: true, env: { LC_ALL: "C" } },
    ).pipe(
      Effect.map((result) =>
        result.exitCode !== 0 || result.stdoutTruncated
          ? null
          : result.stdout.split("\0").filter((entry) => entry.length > 0),
      ),
      Effect.catch(() => Effect.succeed(null)),
    );

  const ignoredEntries = (entries: ReadonlyArray<string>): ReadonlyArray<string> =>
    entries.flatMap((entry) => (entry.startsWith("!! ") ? [entry.slice(3)] : []));

  const readIgnoredPaths: NonNullable<GitVcsDriver.GitVcsDriverShape["readIgnoredPaths"]> = (
    checkoutPath,
  ) =>
    readStatusWithIgnored(checkoutPath).pipe(
      Effect.map((entries) => (entries === null ? null : ignoredEntries(entries))),
    );

  /**
   * What git ignores in a worktree with nothing uncommitted, untracked or
   * hidden in the index. Null for any other worktree, or one git can't read.
   */
  const listIgnoredWhenClean = (
    worktreePath: string,
  ): Effect.Effect<ReadonlyArray<string> | null> =>
    Effect.all(
      [
        readStatusWithIgnored(worktreePath),
        executeGit(
          "GitVcsDriver.isWorktreeCleanIncludingIgnored.lsFiles",
          worktreePath,
          ["--no-optional-locks", "ls-files", "-v", "-z"],
          { timeoutMs: 10_000, allowNonZeroExit: true, env: { LC_ALL: "C" } },
        ).pipe(Effect.catch(() => Effect.succeed(null))),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([leftovers, lsFilesRes]) => {
        if (leftovers === null) return null;
        const ignored = ignoredEntries(leftovers);
        if (ignored.length < leftovers.length) {
          return null;
        }
        if (lsFilesRes === null || lsFilesRes.exitCode !== 0 || lsFilesRes.stdoutTruncated) {
          return null;
        }
        for (const item of lsFilesRes.stdout.split("\0")) {
          if (item.length === 0) continue;
          // Only plain tracked entries (`H `) are untouched. Lowercase `h` is
          // `--assume-unchanged` and `S`/`s` is `--skip-worktree`.
          if (!item.startsWith("H ")) {
            return null;
          }
        }
        return ignored;
      }),
    );

  const readCleanWorktree: NonNullable<GitVcsDriver.GitVcsDriverShape["readCleanWorktree"]> = (
    worktreePath,
  ) =>
    Effect.all([listIgnoredWhenClean(worktreePath), readWorktreeLastCommitAt(worktreePath)], {
      concurrency: "unbounded",
    }).pipe(
      Effect.map(([ignored, lastCommitAt]) =>
        ignored === null ? null : { ignored, lastCommitAt },
      ),
    );

  const isWorktreeCleanIncludingIgnored: NonNullable<
    GitVcsDriver.GitVcsDriverShape["isWorktreeCleanIncludingIgnored"]
  > = (input) =>
    inspectWorktreeLeftovers(input.path).pipe(
      Effect.map(
        ({ left }) => left === "none" || (left === "rebuildable" && !!input.allowRebuildable),
      ),
    );

  const branchShippingCache = new Map<string, BranchShipping>();
  const rememberBranchShipping = (key: string, shipping: BranchShipping): BranchShipping => {
    if (branchShippingCache.size >= BRANCH_SHIPPING_CACHE_CAPACITY) {
      const oldest = branchShippingCache.keys().next();
      if (!oldest.done) {
        branchShippingCache.delete(oldest.value);
      }
    }
    branchShippingCache.set(key, shipping);
    return shipping;
  };

  const normalizeBaseCandidateName = (
    candidate: string,
    primaryRemoteName: string | null,
  ): string => {
    const remotePrefix =
      primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
    if (candidate.startsWith("origin/")) {
      return candidate.slice("origin/".length);
    }
    if (remotePrefix && candidate.startsWith(remotePrefix)) {
      return candidate.slice(remotePrefix.length);
    }
    return candidate;
  };

  /**
   * Resolves the repository's own default branch independently of any
   * per-branch `gh-merge-base` override, returning fully qualified refs
   * (`refs/heads/...` or `refs/remotes/...`) so tags of the same name cannot
   * hijack resolution. Falls back to the shared repository's own `HEAD`
   * symbolic ref (e.g. a bare repo pointing at `trunk`).
   */
  const resolveRepoDefaultBranchCandidate = (cwd: string, reads?: StatusReads) =>
    Effect.gen(function* () {
      const statusReads = reads ?? (yield* makeStatusReads(cwd));
      const primaryRemoteName = yield* statusReads.primaryRemoteName;
      const defaultBranch =
        primaryRemoteName === null ? null : yield* statusReads.defaultBranch(primaryRemoteName);
      for (const candidate of [defaultBranch, ...DEFAULT_BASE_BRANCH_CANDIDATES]) {
        if (!candidate) {
          continue;
        }
        const normalizedCandidate = normalizeBaseCandidateName(candidate, primaryRemoteName);
        if (normalizedCandidate.length === 0) {
          continue;
        }
        if (yield* branchExists(cwd, normalizedCandidate)) {
          return { branch: normalizedCandidate, ref: `refs/heads/${normalizedCandidate}` };
        }
        if (
          primaryRemoteName &&
          (yield* remoteBranchExists(cwd, primaryRemoteName, normalizedCandidate))
        ) {
          return {
            branch: normalizedCandidate,
            ref: remoteTrackingRef(primaryRemoteName, normalizedCandidate),
          };
        }
      }
      // Fallback for custom-default repos (such as a bare repo whose HEAD
      // points at `trunk` with no remote, `main`, or `master`).
      const gitCommonDir = yield* statusReads.gitCommonDir.pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (gitCommonDir !== null) {
        const commonHead = yield* executeGit(
          "GitVcsDriver.resolveRepoDefaultBranch.commonHead",
          cwd,
          ["--git-dir", gitCommonDir, "symbolic-ref", "--quiet", "--short", "HEAD"],
          { timeoutMs: 5_000, allowNonZeroExit: true },
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        const headBranch = commonHead?.exitCode === 0 ? commonHead.stdout.trim() : "";
        if (headBranch.length > 0 && (yield* branchExists(cwd, headBranch))) {
          return { branch: headBranch, ref: `refs/heads/${headBranch}` };
        }
      }
      return null;
    });

  /**
   * The ref a branch's shipping is judged against: the default branch (or a
   * non-default branch's configured merge base), freshened to its
   * remote-tracking copy when the local one is merely behind it. All returned
   * refs are fully qualified (`refs/heads/...` or `refs/remotes/...`).
   * Memoized per listing.
   */
  interface ShippingBaseCache {
    readonly freshenedBaseRefs: Map<string, string>;
    repoDefaultResolved: boolean;
    repoDefault: { readonly branch: string; readonly ref: string } | null;
  }

  const createShippingBaseCache = (): ShippingBaseCache => ({
    freshenedBaseRefs: new Map(),
    repoDefaultResolved: false,
    repoDefault: null,
  });

  const resolveShippingBase = (
    cwd: string,
    branch: string,
    cache: ShippingBaseCache,
    reads?: StatusReads,
  ) =>
    Effect.gen(function* () {
      const statusReads = reads ?? (yield* makeStatusReads(cwd));
      const primaryRemoteName = yield* statusReads.primaryRemoteName;
      if (!cache.repoDefaultResolved) {
        cache.repoDefault = yield* resolveRepoDefaultBranchCandidate(cwd, statusReads);
        cache.repoDefaultResolved = true;
      }
      const repoDefault = cache.repoDefault;
      const repoDefaultKnown = repoDefault !== null;
      const isDefaultBranch = repoDefault !== null && repoDefault.branch === branch;

      // A linked worktree checked out on the repository's default branch itself
      // always reports 0 unmerged commits against itself, even if a stale
      // `gh-merge-base` config or another candidate like `master` exists.
      if (isDefaultBranch) {
        return {
          kind: "is-default" as const,
          baseBranchName: branch,
          isDefaultBranch: true,
          repoDefaultKnown: true,
        };
      }

      let chosenCandidate: { readonly branch: string; readonly ref: string } | null = null;
      const configuredBaseBranch = (yield* statusReads.config).get(
        `branch.${branch}.gh-merge-base`,
      );
      if (configuredBaseBranch) {
        const normalizedConfigured = normalizeBaseCandidateName(
          configuredBaseBranch,
          primaryRemoteName,
        );
        if (normalizedConfigured.length > 0 && normalizedConfigured !== branch) {
          if (yield* branchExists(cwd, normalizedConfigured)) {
            chosenCandidate = {
              branch: normalizedConfigured,
              ref: `refs/heads/${normalizedConfigured}`,
            };
          } else if (
            primaryRemoteName &&
            (yield* remoteBranchExists(cwd, primaryRemoteName, normalizedConfigured))
          ) {
            chosenCandidate = {
              branch: normalizedConfigured,
              ref: remoteTrackingRef(primaryRemoteName, normalizedConfigured),
            };
          }
        }
      }

      if (chosenCandidate === null) {
        chosenCandidate = repoDefault;
      }

      if (chosenCandidate === null) {
        return null;
      }

      const baseRef = chosenCandidate.ref;
      const known = cache.freshenedBaseRefs.get(baseRef);
      if (known !== undefined) {
        return {
          kind: "compare" as const,
          baseRef: known,
          baseBranchName: chosenCandidate.branch,
          isDefaultBranch,
          repoDefaultKnown,
        };
      }
      let freshest = baseRef;
      if (primaryRemoteName !== null && !baseRef.startsWith("refs/remotes/")) {
        const remoteRef = remoteTrackingRef(primaryRemoteName, chosenCandidate.branch);
        const behind = yield* executeGit(
          "GitVcsDriver.listWorktreeStatuses.baseFreshness",
          cwd,
          [...WINDOWS_NO_LAZY_FETCH, "merge-base", "--is-ancestor", baseRef, remoteRef],
          { timeoutMs: 5_000, allowNonZeroExit: true },
        );
        if (behind.exitCode === 0) {
          freshest = remoteRef;
        }
      }
      cache.freshenedBaseRefs.set(baseRef, freshest);
      return {
        kind: "compare" as const,
        baseRef: freshest,
        baseBranchName: chosenCandidate.branch,
        isDefaultBranch,
        repoDefaultKnown,
      };
    });

  /**
   * Whether every change `tip` made since `mergeBase` is already on `base`,
   * even though its commits are not. Cheapest check first:
   *
   * - Merging the branch into the base would change nothing. Catches fresh
   *   squash and rebase merges.
   * - Patch ids point at the base commits that look like the branch: one
   *   commit matching its whole diff (a squash merge), or one per branch
   *   commit (a rebase merge or cherry-picks). Patch ids ignore line numbers
   *   and whitespace, so they survive later edits around the change; they are
   *   only leads. A lead counts once merging the branch onto the base just
   *   before those commits reproduces the files they produced. That rules out
   *   look-alike edits elsewhere in a file or with different whitespace.
   *
   * Null when git could not answer (a timeout, a diff too large to read); the
   * row then shows its commit count and the user decides.
   */
  const isBranchContentOnBase = (
    cwd: string,
    shas: {
      readonly base: string;
      readonly baseTree: string;
      readonly tip: string;
      readonly mergeBase: string;
    },
  ): Effect.Effect<boolean | null> =>
    Effect.gen(function* () {
      const mergeOntoTree = (onto: string) =>
        executeGit(
          "GitVcsDriver.listWorktreeStatuses.trialMerge",
          cwd,
          ["merge-tree", "--write-tree", "--no-messages", onto, shas.tip],
          { timeoutMs: 10_000, allowNonZeroExit: true },
        ).pipe(
          Effect.map((result) =>
            result.exitCode === 0 ? (result.stdout.split("\n", 1)[0] ?? null) : null,
          ),
        );
      if ((yield* mergeOntoTree(shas.base)) === shas.baseTree) {
        return true;
      }

      // Rename detection off everywhere: the base's log is filtered to these
      // paths, which would turn a rename there into an add here and break
      // the match.
      const diffFlags = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
      const outputLimits = {
        timeoutMs: 15_000,
        allowNonZeroExit: true,
        maxOutputBytes: BRANCH_SHIPPING_DIFF_MAX_BYTES,
      };
      const changedFiles = yield* executeGit(
        "GitVcsDriver.listWorktreeStatuses.changedFiles",
        cwd,
        ["diff", "--name-only", "-z", "--no-renames", shas.mergeBase, shas.tip],
        outputLimits,
      );
      if (changedFiles.exitCode !== 0 || changedFiles.stdoutTruncated) {
        return null;
      }
      const files = changedFiles.stdout.split("\0").filter((file) => file.length > 0);
      if (files.length === 0) {
        return false;
      }
      const pathspec =
        files.reduce((total, file) => total + file.length + 1, 0) <=
        BRANCH_SHIPPING_MAX_PATHSPEC_CHARS
          ? ["--", ...files]
          : [];
      const readPatches = (operation: string, args: ReadonlyArray<string>) =>
        executeGit(operation, cwd, args, outputLimits).pipe(
          Effect.map((result) =>
            result.exitCode === 0 && !result.stdoutTruncated ? result.stdout : null,
          ),
        );
      const branchDiff = yield* readPatches("GitVcsDriver.listWorktreeStatuses.branchDiff", [
        "diff",
        ...diffFlags,
        shas.mergeBase,
        shas.tip,
      ]);
      const branchLog = yield* readPatches("GitVcsDriver.listWorktreeStatuses.branchLog", [
        "log",
        "-p",
        "--no-merges",
        ...diffFlags,
        "--format=commit %H",
        `${shas.mergeBase}..${shas.tip}`,
      ]);
      const baseLog = yield* readPatches("GitVcsDriver.listWorktreeStatuses.baseLog", [
        "--literal-pathspecs",
        "log",
        "-p",
        "--no-merges",
        ...diffFlags,
        "--format=commit %H",
        `${shas.mergeBase}..${shas.base}`,
        ...pathspec,
      ]);
      if (branchDiff === null || branchLog === null || baseLog === null) {
        return null;
      }
      if (baseLog.trim().length === 0) {
        return false;
      }
      // The branch diff goes first without a commit header, so patch-id
      // reports it under the null object id. Output keeps input order, so
      // base commits come newest first.
      const patchIds = yield* executeGit(
        "GitVcsDriver.listWorktreeStatuses.patchId",
        cwd,
        ["patch-id", "--stable"],
        { ...outputLimits, stdin: `${branchDiff}\n${branchLog}\n${baseLog}` },
      );
      if (patchIds.exitCode !== 0 || patchIds.stdoutTruncated) {
        return null;
      }
      const branchCommitIds = new Set(
        Array.from(branchLog.matchAll(/^commit ([0-9a-f]+)$/gmu), (match) => match[1]),
      );
      let branchPatchId: string | null = null;
      const branchCommitPatchIds: string[] = [];
      const baseCommits: Array<{ readonly patchId: string; readonly commitId: string }> = [];
      for (const line of patchIds.stdout.split("\n")) {
        const [patchId, commitId] = line.trim().split(/\s+/u);
        if (!patchId || !commitId) {
          continue;
        }
        if (isNullObjectId(commitId)) {
          branchPatchId = patchId;
        } else if (branchCommitIds.has(commitId)) {
          branchCommitPatchIds.push(patchId);
        } else {
          baseCommits.push({ patchId, commitId });
        }
      }

      // Merging the branch onto `before` gives the files `after` has, for
      // every file the branch touched.
      const reproduces = (before: string, after: string) =>
        Effect.gen(function* () {
          const tree = yield* mergeOntoTree(before);
          if (tree === null) {
            return false;
          }
          const comparison = yield* executeGit(
            "GitVcsDriver.listWorktreeStatuses.confirmShipped",
            cwd,
            ["--literal-pathspecs", "diff", "--quiet", ...diffFlags, tree, after, ...pathspec],
            { timeoutMs: 10_000, allowNonZeroExit: true },
          );
          return comparison.exitCode === 0;
        });

      // A squash merge: one base commit carries the branch's whole diff.
      const squashLeads = baseCommits
        .filter((commit) => commit.patchId === branchPatchId)
        .slice(0, 3);
      for (const lead of squashLeads) {
        if (yield* reproduces(`${lead.commitId}^`, lead.commitId)) {
          return true;
        }
      }

      // A rebase merge: every branch commit has a counterpart on the base.
      // The span from the oldest to the newest counterpart has to reproduce
      // the branch as a whole.
      if (branchCommitPatchIds.length < 2) {
        return false;
      }
      const counterpartIndexes = branchCommitPatchIds.map((patchId) =>
        baseCommits.findIndex((commit) => commit.patchId === patchId),
      );
      if (counterpartIndexes.some((index) => index === -1)) {
        return false;
      }
      const oldest = baseCommits[Math.max(...counterpartIndexes)];
      const newest = baseCommits[Math.min(...counterpartIndexes)];
      if (!oldest || !newest) {
        return false;
      }
      return yield* reproduces(`${oldest.commitId}^`, newest.commitId);
    }).pipe(Effect.catch(() => Effect.succeed(null)));

  /**
   * How much of `branch` the default branch is missing, counted in commits and
   * then judged by content.
   *
   * A branch with no merge base against the default branch reports
   * `unrelatedHistory` and no count: `rev-list` would answer with the whole of
   * its history, which reads as a mountain of unshipped work when the truth is
   * that the two histories were never joined (checkouts predating a history
   * rewrite are the usual source).
   *
   * Verdicts are cached by commit ids, which pin both histories, so reopening
   * the cleanup list does not repeat the content checks.
   */
  const readBranchShipping = (
    cwd: string,
    branch: string | null,
    cache: ShippingBaseCache,
    reads?: StatusReads,
  ): Effect.Effect<BranchShippingResult> =>
    Effect.gen(function* () {
      if (branch === null) {
        return UNKNOWN_BRANCH_SHIPPING_RESULT;
      }
      const shippingBase = yield* resolveShippingBase(cwd, branch, cache, reads);
      if (!shippingBase) {
        return UNKNOWN_BRANCH_SHIPPING_RESULT;
      }
      if (shippingBase.kind === "is-default") {
        const tipSha = yield* resolveCommit(cwd, `refs/heads/${branch}`).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        return {
          count: 0,
          unrelatedHistory: false,
          mergedByContent: false,
          baseBranchName: shippingBase.baseBranchName,
          isDefaultBranch: true,
          repoDefaultKnown: true,
          tipSha,
        };
      }
      const { baseRef, baseBranchName, isDefaultBranch, repoDefaultKnown } = shippingBase;
      const revParse = yield* executeGit(
        "GitVcsDriver.listWorktreeStatuses.revParse",
        cwd,
        ["rev-parse", `${baseRef}^{commit}`, `${baseRef}^{tree}`, `refs/heads/${branch}^{commit}`],
        { timeoutMs: 5_000, allowNonZeroExit: true },
      );
      const [base, baseTree, tip] = revParse.stdout.split("\n").map((line) => line.trim());
      if (revParse.exitCode !== 0 || !base || !baseTree || !tip) {
        return {
          ...UNKNOWN_BRANCH_SHIPPING,
          baseBranchName,
          isDefaultBranch,
          repoDefaultKnown,
          tipSha: null,
        };
      }
      const withMeta = (verdict: BranchShipping): BranchShippingResult => ({
        ...verdict,
        baseBranchName,
        isDefaultBranch,
        repoDefaultKnown,
        tipSha: tip,
      });
      const cacheKey = `${base}:${tip}`;
      const cached = branchShippingCache.get(cacheKey);
      if (cached) {
        return withMeta(cached);
      }

      const mergeBase = yield* executeGit(
        "GitVcsDriver.listWorktreeStatuses.mergeBase",
        cwd,
        [...WINDOWS_NO_LAZY_FETCH, "merge-base", base, tip],
        { timeoutMs: 10_000, allowNonZeroExit: true },
      );
      // Exit 1 is git's specific "no merge base"; anything higher is a broken
      // ref or a failed call, which says nothing about the histories.
      if (mergeBase.exitCode === 1) {
        return withMeta(
          rememberBranchShipping(cacheKey, {
            count: null,
            unrelatedHistory: true,
            mergedByContent: false,
          }),
        );
      }
      const mergeBaseSha = mergeBase.stdout.trim();
      if (mergeBase.exitCode !== 0 || mergeBaseSha.length === 0) {
        return withMeta(UNKNOWN_BRANCH_SHIPPING);
      }
      const revList = yield* executeGit(
        "GitVcsDriver.listWorktreeStatuses.revList",
        cwd,
        ["rev-list", "--count", `${base}..${tip}`],
        { timeoutMs: 10_000, allowNonZeroExit: true },
      );
      const parsed = Number.parseInt(revList.stdout.trim(), 10);
      if (revList.exitCode !== 0 || !Number.isFinite(parsed)) {
        return withMeta(UNKNOWN_BRANCH_SHIPPING);
      }
      const count = Math.max(0, parsed);
      if (count === 0) {
        return withMeta(
          rememberBranchShipping(cacheKey, {
            count,
            unrelatedHistory: false,
            mergedByContent: false,
          }),
        );
      }
      const mergedByContent = yield* isBranchContentOnBase(cwd, {
        base,
        baseTree,
        tip,
        mergeBase: mergeBaseSha,
      });
      const shipping: BranchShipping = {
        count,
        unrelatedHistory: false,
        mergedByContent: mergedByContent === true,
      };
      // An unreadable content check is retried on the next listing.
      return withMeta(
        mergedByContent === null ? shipping : rememberBranchShipping(cacheKey, shipping),
      );
    }).pipe(Effect.catch(() => Effect.succeed(UNKNOWN_BRANCH_SHIPPING_RESULT)));

  const listWorktreeStatuses: GitVcsDriver.GitVcsDriverShape["listWorktreeStatuses"] = Effect.fn(
    "listWorktreeStatuses",
  )(function* (input) {
    const listing = yield* executeGit(
      "GitVcsDriver.listWorktreeStatuses.list",
      input.cwd,
      ["worktree", "list", "--porcelain"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    ).pipe(Effect.catchIf(isMissingGitCwdError, () => Effect.succeed(null)));
    if (listing === null || listing.exitCode !== 0) {
      return { worktrees: [] };
    }
    const registrations = parseWorktreeRegistrations(listing.stdout, path.normalize);
    if (registrations.length === 0) {
      return { worktrees: [] };
    }
    const gitCommonDir = yield* resolveWorktreeCommonDir(input.cwd);
    const mainWorktreePath =
      gitCommonDir !== null && path.basename(gitCommonDir) === ".git"
        ? path.dirname(gitCommonDir)
        : null;
    const mainRealPath = mainWorktreePath === null ? null : yield* realPathOrSelf(mainWorktreePath);
    const adminEntries = gitCommonDir !== null ? yield* loadWorktreeAdminEntries(gitCommonDir) : [];
    const shippingBaseCache = createShippingBaseCache();
    // Share repo-level config/remote/ref reads across all worktrees in this
    // listing instead of re-spawning git config/symbolic-ref per worktree.
    const sharedStatusReads =
      input.statuses === false ? undefined : yield* makeStatusReads(input.cwd, { gitCommonDir });

    const worktrees = yield* Effect.forEach(
      registrations,
      (registration) =>
        Effect.gen(function* () {
          if (input.includePaths && !input.includePaths.has(registration.path)) return null;
          const realPath = yield* realPathOrSelf(registration.path);
          const isRoot = registration.bare || (mainRealPath !== null && realPath === mainRealPath);
          // Custom worktree directories use per-worktree admin provenance so
          // a user's pre-existing worktrees under a shared root are never
          // misclassified as Threadlines-managed. The default ~/.threadlines/worktrees
          // containment rule stays as a legacy fallback for older unmarked worktrees.
          const adminEntry = findWorktreeAdminEntry(adminEntries, registration.path, realPath);
          const hasOriginMarker = adminEntry?.origin !== null && adminEntry?.origin !== undefined;
          const createdAt =
            adminEntry?.origin?.createdAt && adminEntry.origin.createdAt.length > 0
              ? adminEntry.origin.createdAt
              : null;
          const managed =
            !isRoot && (hasOriginMarker || (yield* isInDefaultWorktreesDir(realPath)));
          // Active standby checkouts owned by this server stay hidden from Cleanup.
          if (input.excludeRealPaths !== undefined && input.excludeRealPaths.has(realPath)) {
            return null;
          }
          // Only what a user could pick up: its statuses are the costly part,
          // and a repository can hold hundreds Threadlines made itself. Also skip
          // standby checkouts locked by another server instance sharing the repo.
          if (
            input.scope === "elsewhere" &&
            (isRoot ||
              managed ||
              registration.lockReason?.startsWith(GitVcsDriver.STANDBY_WORKTREE_LOCK_PREFIX) ===
                true)
          ) {
            return null;
          }
          const exists = yield* fileSystem
            .exists(registration.path)
            .pipe(Effect.catch(() => Effect.succeed(true)));
          if (!exists) {
            return {
              path: registration.path,
              refName: registration.branch,
              isRoot,
              dirty: false,
              dirtyUnknown: false,
              unmergedCommitCount: null,
              unrelatedHistory: false,
              mergedByContent: false,
              missing: true,
              lockReason: registration.lockReason,
              managed,
              changedFileCount: null,
              lastCommitAt: null,
              baseBranchName: null,
              prunable: registration.prunable,
              createdAt,
            } satisfies VcsWorktreeStatus;
          }
          if (input.statuses === false) {
            // Named, not read: what is in it is for whoever asks next.
            return {
              path: registration.path,
              refName: registration.branch,
              isRoot,
              dirty: true,
              dirtyUnknown: true,
              unmergedCommitCount: null,
              unrelatedHistory: false,
              mergedByContent: false,
              missing: false,
              lockReason: registration.lockReason,
              managed,
              changedFileCount: null,
              lastCommitAt: null,
              baseBranchName: null,
              prunable: registration.prunable,
              createdAt,
            } satisfies VcsWorktreeStatus;
          }
          // A registration git would prune has lost its `.git` link, so
          // `git status` there would read whatever repository encloses it.
          const [changedFileCount, lastCommitAt, shipping] = yield* Effect.all(
            [
              registration.prunable
                ? Effect.succeed(null)
                : readWorktreeChangedFileCount(registration.path),
              registration.prunable
                ? Effect.succeed(null)
                : readWorktreeLastCommitAt(registration.path),
              // Branches are shared by every checkout, so the repository answers
              // for all of them, including a half-deleted one.
              readBranchShipping(
                input.cwd,
                registration.branch,
                shippingBaseCache,
                sharedStatusReads,
              ),
            ],
            { concurrency: "unbounded" },
          );
          return {
            path: registration.path,
            refName: registration.branch,
            isRoot,
            dirty: changedFileCount !== 0,
            dirtyUnknown: changedFileCount === null,
            unmergedCommitCount: shipping.count,
            unrelatedHistory: shipping.unrelatedHistory,
            mergedByContent: shipping.mergedByContent,
            missing: false,
            lockReason: registration.lockReason,
            managed,
            changedFileCount,
            lastCommitAt,
            baseBranchName: shipping.baseBranchName,
            prunable: registration.prunable,
            createdAt,
          } satisfies VcsWorktreeStatus;
        }),
      {
        // Without statuses no git runs, only small file checks.
        concurrency:
          input.statuses === false ? WORKTREE_EXISTS_CONCURRENCY : WORKTREE_STATUS_CONCURRENCY,
      },
    );
    return { worktrees: worktrees.filter((worktree) => worktree !== null) };
  });

  const readListRefsRepositoryContext = Effect.fn("readListRefsRepositoryContext")(function* (
    cwd: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.listRefs.repositoryContext",
      cwd,
      ["rev-parse", "--git-common-dir"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    ).pipe(
      Effect.catchIf(isMissingGitCwdError, () =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(128),
          stdout: "",
          stderr: "fatal: not a git repository",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      ),
    );
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim();
      if (stderr.toLowerCase().includes("not a git repository")) {
        return null;
      }
      return yield* createGitCommandError(
        "GitVcsDriver.listRefs.repositoryContext",
        cwd,
        ["rev-parse", "--git-common-dir"],
        stderr || "git rev-parse failed",
      );
    }

    const rawGitCommonDir = result.stdout.trim();
    const gitCommonDir = path.normalize(yield* absoluteGitCommonDir(cwd, rawGitCommonDir));
    const resolvedCwd = yield* fileSystem
      .realPath(cwd)
      .pipe(Effect.catch(() => Effect.succeed(path.resolve(cwd))));
    return { gitCommonDir, resolvedCwd } satisfies ListRefsRepositoryContext;
  });

  const readListRefsSnapshot = Effect.fn("readListRefsSnapshot")(function* (gitCommonDir: string) {
    const metadataCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    const [refsResult, defaultRefResult, worktreeListResult, remoteNamesResult] = yield* Effect.all(
      [
        executeGit(
          "GitVcsDriver.listRefs.snapshotRefs",
          metadataCwd,
          [
            ...gitDirArgs,
            ...WINDOWS_NO_LAZY_FETCH,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: LIST_REFS_MAX_OUTPUT_BYTES,
          },
        ),
        executeGit(
          "GitVcsDriver.listRefs.defaultRef",
          metadataCwd,
          [...gitDirArgs, "symbolic-ref", "refs/remotes/origin/HEAD"],
          { timeoutMs: 5_000, allowNonZeroExit: true },
        ),
        executeGit(
          "GitVcsDriver.listRefs.worktreeList",
          metadataCwd,
          [...gitDirArgs, "worktree", "list", "--porcelain"],
          {
            timeoutMs: 30_000,
            allowNonZeroExit: true,
            maxOutputBytes: LIST_REFS_MAX_OUTPUT_BYTES,
          },
        ),
        executeGit("GitVcsDriver.listRefs.remoteNames", metadataCwd, [...gitDirArgs, "remote"], {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        }),
      ],
      { concurrency: 2 },
    );

    const remoteNames =
      remoteNamesResult.exitCode === 0 ? parseRemoteNames(remoteNamesResult.stdout) : [];
    if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
      yield* Effect.logWarning(
        `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
      );
    }
    const defaultBranch =
      defaultRefResult.exitCode === 0
        ? defaultRefResult.stdout.trim().replace(/^refs\/remotes\/origin\//, "")
        : null;
    const worktreeList = yield* parseWorktreeList(worktreeListResult);
    const worktreeMap = new Map<string, string>();
    for (const worktree of worktreeList) {
      if (worktree.branch !== null) {
        worktreeMap.set(worktree.branch, path.normalize(path.resolve(worktree.path)));
      }
    }

    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const remoteBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    for (const line of refsResult.stdout.split("\n")) {
      if (line.length === 0) continue;
      const [fullRefName, lastCommitRaw, symbolicTarget] = line.split("\t");
      if (!fullRefName || symbolicTarget) continue;
      const parsedLastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
      const lastCommit = Number.isFinite(parsedLastCommit) ? parsedLastCommit : 0;

      if (fullRefName.startsWith("refs/heads/")) {
        const name = fullRefName.slice("refs/heads/".length);
        localBranches.push({
          ref: {
            name,
            current: false,
            isRemote: false,
            isDefault: name === defaultBranch,
            worktreePath: worktreeMap.get(name) ?? null,
          },
          lastCommit,
        });
        continue;
      }
      if (!fullRefName.startsWith("refs/remotes/")) continue;

      const name = fullRefName.slice("refs/remotes/".length);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(name, remoteNames);
      remoteBranches.push({
        ref: {
          name,
          current: false,
          isRemote: true,
          isDefault: false,
          worktreePath: null,
          ...(parsedRemoteRef ? { remoteName: parsedRemoteRef.remoteName } : {}),
        },
        lastCommit,
      });
    }

    const byRecencyThenName = (
      left: { readonly ref: VcsRef; readonly lastCommit: number },
      right: { readonly ref: VcsRef; readonly lastCommit: number },
    ) =>
      left.lastCommit !== right.lastCommit
        ? right.lastCommit - left.lastCommit
        : left.ref.name.localeCompare(right.ref.name);

    return {
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: remoteBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      hasPrimaryRemote: remoteNames.includes("origin"),
    } satisfies ListRefsSnapshot;
  });

  const listRefsEpochByCommonDir = new Map<string, number>();
  const listRefsGenerationByCommonDir = new Map<string, number>();
  let listRefsEpochSequence = 0;
  let listRefsGenerationSequence = 0;
  const setBoundedListRefsState = (
    state: Map<string, number>,
    key: string,
    value: number,
  ): number => {
    state.delete(key);
    state.set(key, value);
    if (state.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = state.keys().next().value;
      if (oldestKey !== undefined) state.delete(oldestKey);
    }
    return value;
  };
  const bumpListRefsEpoch = (key: string): number =>
    setBoundedListRefsState(listRefsEpochByCommonDir, key, ++listRefsEpochSequence);
  const currentListRefsGeneration = (key: string): number =>
    setBoundedListRefsState(
      listRefsGenerationByCommonDir,
      key,
      listRefsGenerationByCommonDir.get(key) ?? ++listRefsGenerationSequence,
    );
  const bumpListRefsGeneration = (key: string): number =>
    setBoundedListRefsState(listRefsGenerationByCommonDir, key, ++listRefsGenerationSequence);

  const listRefsSnapshotCache = yield* Cache.makeWith(
    /** By epoch. */
    (cacheKey: GitCommonDirCacheKey<number>) => readListRefsSnapshot(cacheKey.executionDirectory()),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_SNAPSHOT_CACHE_TTL : Duration.zero),
    },
  );
  const listRefsRefreshCache = yield* Cache.makeWith(
    /** By generation. */
    (cacheKey: GitCommonDirCacheKey<number>) =>
      Effect.suspend(() =>
        Cache.get(
          listRefsSnapshotCache,
          new GitCommonDirCacheKey(
            cacheKey.executionDirectory(),
            bumpListRefsEpoch(cacheKey.directory),
            cacheKey.directory,
          ),
        ),
      ),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_REFRESH_COALESCE_TTL : Duration.zero),
    },
  );
  const resolveListRefsSnapshot = Effect.fn("resolveListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
  ) {
    const key = normalizeGitCommonDirKey(gitCommonDir);
    while (true) {
      const generation = currentListRefsGeneration(key);
      const currentEpoch = listRefsEpochByCommonDir.get(key);
      const snapshot =
        refresh || currentEpoch === undefined
          ? yield* Cache.get(
              listRefsRefreshCache,
              new GitCommonDirCacheKey(gitCommonDir, generation, key),
            )
          : yield* Cache.get(
              listRefsSnapshotCache,
              new GitCommonDirCacheKey(gitCommonDir, currentEpoch, key),
            );
      if (currentListRefsGeneration(key) === generation) {
        return snapshot;
      }
    }
  });

  // A change made here (a branch made, switched or deleted): a listing read
  // while it landed may predate it, so it reads again (resolveListRefsSnapshot).
  invalidateListRefsSnapshotByCommonDir = (gitCommonDir) =>
    Effect.sync(() => {
      const key = normalizeGitCommonDirKey(gitCommonDir);
      bumpListRefsGeneration(key);
      bumpListRefsEpoch(key);
    });
  // The background fetch of remote branches finished. The next listing reads
  // them, but one already reading keeps its answer, as if it had come a
  // moment sooner: reading again doubled the wait (seconds on a busy repository)
  // for every listing a fetch landed during, roughly every two minutes.
  markRemoteRefsFetchedByCommonDir = (gitCommonDir) =>
    Effect.suspend(() => {
      const key = normalizeGitCommonDirKey(gitCommonDir);
      bumpListRefsEpoch(key);
      // Fresh reads are shared for a few seconds per generation; the one from
      // before the fetch mustn't be handed out again.
      return Cache.invalidate(
        listRefsRefreshCache,
        new GitCommonDirCacheKey(gitCommonDir, currentListRefsGeneration(key), key),
      );
    });
  const invalidateRefCaches = (
    cwd: string,
    remoteChanged?: "branches" | "all",
  ): Effect.Effect<void> =>
    resolveGitCommonDir(cwd).pipe(
      Effect.tap((dir) =>
        remoteChanged ? remoteRefs.invalidate(dir, remoteChanged) : Effect.void,
      ),
      Effect.flatMap((dir) => invalidateListRefsSnapshotByCommonDir(dir)),
      Effect.catch(() => Effect.void),
    );

  const listRefs: GitVcsDriver.GitVcsDriverShape["listRefs"] = Effect.fn("listRefs")(
    function* (input) {
      const repositoryContext = yield* readListRefsRepositoryContext(input.cwd);
      if (repositoryContext === null) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }

      yield* refreshRemoteRefsInBackgroundBestEffort("GitVcsDriver.listRefs", input.cwd);
      const snapshot = yield* resolveListRefsSnapshot(
        repositoryContext.gitCommonDir,
        input.refresh === true,
      );
      const normalizedCwd = path.normalize(repositoryContext.resolvedCwd);
      const currentWorktreePath = snapshot.localBranches
        .flatMap((ref) => (ref.worktreePath === null ? [] : [ref.worktreePath]))
        .filter((worktreePath) => isFilesystemPathWithin(normalizedCwd, worktreePath))
        .toSorted((left, right) => right.length - left.length)[0];
      const localBranches = snapshot.localBranches
        .map((ref) => ({
          ...ref,
          current:
            currentWorktreePath !== undefined &&
            ref.worktreePath !== null &&
            areFilesystemPathsEqual(ref.worktreePath, currentWorktreePath),
        }))
        .toSorted((left, right) => {
          const leftPriority = left.current ? 0 : left.isDefault ? 1 : 2;
          const rightPriority = right.current ? 0 : right.isDefault ? 1 : 2;
          return leftPriority - rightPriority;
        });
      const refs = paginateBranches({
        refs: filterBranchesForListQuery(
          dedupeRemoteBranchesWithLocalMatches([...localBranches, ...snapshot.remoteBranches]),
          input.query,
        ),
        cursor: input.cursor,
        limit: input.limit,
      });

      return {
        refs: [...refs.refs],
        isRepo: true,
        hasPrimaryRemote: snapshot.hasPrimaryRemote,
        nextCursor: refs.nextCursor,
        totalCount: refs.totalCount,
      };
    },
  );

  const commitGraph: GitVcsDriver.GitVcsDriverShape["commitGraph"] = Effect.fn("commitGraph")(
    function* (input) {
      const limit = input.limit ?? GIT_COMMIT_GRAPH_DEFAULT_LIMIT;
      yield* refreshRemoteRefsInBackgroundBestEffort("GitVcsDriver.commitGraph", input.cwd, {
        includeTags: true,
      });
      const result = yield* executeGit(
        "GitVcsDriver.commitGraph",
        input.cwd,
        [
          "log",
          "--exclude=refs/threadlines/*",
          "--exclude=refs/threadlines/checkpoints/*",
          "--exclude=refs/t3/*",
          "--exclude=refs/t3/checkpoints/*",
          "--exclude=refs/stash",
          "--all",
          "--topo-order",
          "--decorate=short",
          `--max-count=${limit + 1}`,
          `--pretty=format:%H%x1f%P%x1f%D%x1f%an%x1f%aI%x1f%s%x1e`,
        ],
        {
          timeoutMs: 10_000,
          allowNonZeroExit: true,
          maxOutputBytes: GIT_COMMIT_GRAPH_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );

      if (result.exitCode === 0) {
        return parseCommitGraphOutput(result.stdout, limit);
      }

      const stderr = result.stderr.trim().toLowerCase();
      if (
        stderr.includes("does not have any commits yet") ||
        stderr.includes("your current branch") ||
        stderr.includes("not a git repository")
      ) {
        return { commits: [], truncated: false };
      }

      return yield* createGitCommandError(
        "GitVcsDriver.commitGraph",
        input.cwd,
        ["log", "--exclude=refs/stash", "--all", "--topo-order"],
        result.stderr.trim() || "git log failed",
      );
    },
  );

  const commitDetails: GitVcsDriver.GitVcsDriverShape["commitDetails"] = Effect.fn("commitDetails")(
    function* (input) {
      const resolvedSha = (yield* runGitStdout("GitVcsDriver.commitDetails.revParse", input.cwd, [
        "rev-parse",
        "--verify",
        `${input.sha}^{commit}`,
      ])).trim();
      const messageOutput = yield* runGitStdoutWithOptions(
        "GitVcsDriver.commitDetails.message",
        input.cwd,
        ["log", "-1", "--format=%B", resolvedSha],
        {
          maxOutputBytes: GIT_COMMIT_DETAILS_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );
      const message = normalizeCommitMessageOutput(messageOutput) || resolvedSha;
      const { subject, body } = splitCommitMessage(message);
      const commitUrl = yield* resolveCommitUrl(input.cwd, resolvedSha);

      return {
        sha: resolvedSha,
        shortSha: resolvedSha.slice(0, 7),
        subject,
        body,
        message,
        commitUrl,
      } satisfies VcsCommitDetailsResult;
    },
  );

  /**
   * Takes back what a failed `git worktree add` made, and only that.
   *
   * Git cleans up after a plain failure and on the SIGTERM a timeout sends,
   * except the branch of `-b`, which it makes first. Killed outright (a timeout's
   * taskkill on Windows, or anything else's kill) it can't: the folder stays, with
   * the registration locked `initializing`. That goes only when the add was cut
   * off, so it really was this add working there (a quick refusal may have met
   * someone else's add), and never from a folder that was there before the add.
   *
   * The branch goes only if the add made it, nothing is on it, and it still sits
   * where it was cut from, so it holds no work. A failure here is only logged: the
   * caller gets the add's own.
   */
  const undoFailedWorktreeAdd = Effect.fn("GitVcsDriver.createWorktree.undoFailedAdd")(
    function* (input: {
      readonly cwd: string;
      readonly worktreePath: string;
      readonly branch: string;
      readonly folderExisted: boolean;
      readonly madeBranchFrom: string | null;
      readonly failure: GitCommandError;
    }) {
      const { cwd, branch } = input;
      const listing = yield* executeGit(
        "GitVcsDriver.createWorktree.undoFailedAdd.list",
        cwd,
        ["worktree", "list", "--porcelain"],
        { timeoutMs: 5_000 },
      );
      const onBranch = parseWorktreeRegistrations(listing.stdout, path.normalize).find(
        (entry) => entry.branch === branch,
      );
      if (onBranch !== undefined) {
        const cutOff = /(?:timed out|failed to report exit code)\.$/u.test(input.failure.detail);
        if (
          !cutOff ||
          input.folderExisted ||
          onBranch.lockReason !== GitVcsDriver.GIT_ADDING_LOCK_REASON
        ) {
          return;
        }
        // The very folder this add was making, not another with the same name.
        // Compared as the filesystem resolves them (git reports /private/var for
        // /var); either one unreadable means leave it.
        const sameFolder = yield* Effect.all([
          fileSystem.realPath(onBranch.path),
          fileSystem.realPath(input.worktreePath),
        ]).pipe(
          Effect.map(([registered, target]) => registered === target),
          Effect.orElseSucceed(() => false),
        );
        if (!sameFolder) return;
        yield* removeWorktreeUnlocked({
          cwd,
          path: onBranch.path,
          force: true,
          unlock: true,
        });
      }
      if (
        input.madeBranchFrom === null ||
        /a branch named .* already exists/iu.test(input.failure.detail)
      ) {
        return;
      }
      // Still where it was cut from, so it holds no work. `branch -D` and not
      // `update-ref -d`: git itself refuses it if another add has checked it out
      // since the listing above.
      const tip = yield* resolveCommit(cwd, `refs/heads/${branch}`).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (tip !== input.madeBranchFrom) return;
      yield* executeGit(
        "GitVcsDriver.createWorktree.undoFailedAdd.branch",
        cwd,
        ["branch", "-D", branch],
        { timeoutMs: 5_000, allowNonZeroExit: true },
      );
    },
    (effect) =>
      Effect.catch(effect, (error) =>
        Effect.logWarning("could not clean up after a failed git worktree add", {
          detail: error.detail,
        }),
      ),
  );

  const createWorktree: GitVcsDriver.GitVcsDriverShape["createWorktree"] = Effect.fn(
    "createWorktree",
  )(function* (input) {
    const settings = yield* readServerSettings();
    const projectId = yield* projectResolver.resolveProjectId({
      explicitProjectId: input.projectId,
      cwd: input.cwd,
      resolveMainCheckoutPath: (cwd) =>
        resolveMainWorktreePath(cwd).pipe(Effect.catch(() => Effect.succeed(null))),
    });
    const effectiveWorktreeSubmodules = resolveEffectiveSourceControlSettings(
      settings,
      projectId,
    ).worktreeSubmodules;
    const activeWorktreesDir = resolveActiveWorktreesDir(worktreesDir, settings.worktreesDirectory);
    const targetBranch = input.newRefName ?? input.refName;
    const repoName = path.basename(input.cwd);
    // Against the repository, where git resolves a relative path.
    const worktreePath = path.resolve(
      input.cwd,
      input.path ??
        path.join(activeWorktreesDir, repoName, worktreeFolderNameForBranch(targetBranch)),
    );
    yield* fileSystem
      .makeDirectory(path.dirname(worktreePath), { recursive: true })
      .pipe(Effect.catch(() => Effect.void));
    // Untranslated messages: the errors matched here and in
    // undoFailedWorktreeAdd, and the `initializing` lock reason git leaves on an
    // add a crash cut short, which ThreadBootstrap reads back to know the checkout
    // is unfinished.
    const addOptions = {
      fallbackErrorMessage: "git worktree add failed",
      env: { LC_ALL: "C" },
      timeoutMs: WORKTREE_CREATE_TIMEOUT_MS,
    };
    // What's here already, so a failed add takes back only what it made. Anything
    // that can't be read counts as already here.
    const branchFreeCheck =
      input.newRefName === undefined
        ? Effect.succeed(false)
        : fastRefs.branchNotPresentFast(input.cwd, input.newRefName).pipe(
            Effect.flatMap((notPresent) =>
              notPresent
                ? Effect.succeed(true)
                : branchExists(input.cwd, input.newRefName!).pipe(
                    Effect.map((exists) => !exists),
                    Effect.catch(() => Effect.succeed(false)),
                  ),
            ),
          );
    const defaultWorkerArgs = worktreeCheckoutWorkerArgs(checkoutHost);
    const [folderExisted, branchWasFree, resolvedStartCommit, workerArgs] = yield* Effect.all(
      [
        fileSystem.exists(worktreePath).pipe(Effect.catch(() => Effect.succeed(true))),
        branchFreeCheck,
        input.newRefName !== undefined
          ? resolveCommit(input.cwd, input.refName)
          : Effect.succeed<string | null>(null),
        defaultWorkerArgs.length === 0
          ? Effect.succeed([])
          : executeGit(
              "GitVcsDriver.createWorktree.checkoutWorkers",
              input.cwd,
              ["config", "--get", "checkout.workers"],
              {
                allowNonZeroExit: true,
                timeoutMs: 5_000,
              },
            ).pipe(
              // Only exit 1 means unset. Leave Git's choice alone on read errors.
              Effect.map((result) => (result.exitCode === 1 ? defaultWorkerArgs : [])),
              Effect.orElseSucceed(() => []),
            ),
      ],
      { concurrency: "unbounded" },
    );
    // `--no-track`: a thread's branch may start from a remote-tracking ref
    // (see resolveFreshWorktreeBase) and must not inherit it as upstream, or a
    // later push would target the base branch itself.
    const checkoutArgs = [...longPathArgs, ...workerArgs];
    const args = input.newRefName
      ? [
          ...checkoutArgs,
          "worktree",
          "add",
          "--no-track",
          "-b",
          input.newRefName,
          worktreePath,
          input.refName,
        ]
      : [...checkoutArgs, "worktree", "add", "--no-guess", worktreePath, input.refName];

    const madeBranchFrom = branchWasFree ? resolvedStartCommit : null;
    yield* executeGit("GitVcsDriver.createWorktree", input.cwd, args, addOptions).pipe(
      Effect.catchIf(
        // A worktree whose folder was deleted out-of-band leaves its
        // registration behind, and git refuses to reuse the path ("missing but
        // already registered worktree"). Recreating at the same path is exactly
        // the recovery this serves, so clear the dead registrations — prune
        // only ever removes entries whose directories are gone — and retry.
        (error) => /missing but already registered/iu.test(error.detail ?? ""),
        () =>
          executeGit("GitVcsDriver.createWorktree.prune", input.cwd, ["worktree", "prune"], {
            fallbackErrorMessage: "git worktree prune failed",
          }).pipe(
            Effect.andThen(executeGit("GitVcsDriver.createWorktree", input.cwd, args, addOptions)),
          ),
      ),
      Effect.tapError((failure) =>
        undoFailedWorktreeAdd({
          cwd: input.cwd,
          worktreePath,
          branch: targetBranch,
          folderExisted,
          madeBranchFrom,
          failure,
        }),
      ),
      // Git's own words ("invalid reference: master") for the branch a
      // repository without commits is on don't say what to do about it.
      Effect.catchIf(
        (error) => resolvedStartCommit === null && /invalid reference/iu.test(error.detail),
        (error) =>
          runGitStdout(
            "GitVcsDriver.createWorktree.startBranch",
            input.cwd,
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
            true,
          ).pipe(
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((stdout) =>
              Effect.fail(
                stdout.trim() === input.refName
                  ? createGitCommandError(
                      "GitVcsDriver.createWorktree",
                      input.cwd,
                      args,
                      `${input.refName} has no commits yet, so a new worktree has nothing to start from. Make a first commit, or work in the project's folder.`,
                      error,
                    )
                  : error,
              ),
            ),
          ),
      ),
    );

    const expectedRef = `refs/heads/${targetBranch}`;
    const readCreatedWorktreeHead = Effect.fn("GitVcsDriver.createWorktree.readHead")(function* () {
      const result = yield* executeGit(
        "GitVcsDriver.createWorktree.readHead",
        worktreePath,
        ["symbolic-ref", "--quiet", "HEAD"],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      );
      return result.exitCode === 0 ? result.stdout.trim() : null;
    });

    const verifyCreatedWorktreeBranch = Effect.fn("GitVcsDriver.createWorktree.verifyBranch")(
      function* () {
        if (yield* fastRefs.verifyWorktreeHeadBranchFast(worktreePath, targetBranch)) {
          return;
        }
        let actualRef = yield* readCreatedWorktreeHead();
        if (actualRef === expectedRef) {
          return;
        }

        yield* runGit("GitVcsDriver.createWorktree.checkoutTargetBranch", worktreePath, [
          "checkout",
          "--quiet",
          targetBranch,
        ]);

        actualRef = yield* readCreatedWorktreeHead();
        if (actualRef !== expectedRef) {
          return yield* createGitCommandError(
            "GitVcsDriver.createWorktree.verifyBranch",
            worktreePath,
            ["symbolic-ref", "--quiet", "HEAD"],
            `git worktree add checked out ${actualRef ?? "detached HEAD"} instead of ${expectedRef}.`,
          );
        }
      },
    );

    yield* verifyCreatedWorktreeBranch().pipe(
      Effect.tapError(() =>
        runGit("GitVcsDriver.createWorktree.cleanupAfterVerifyFailure", input.cwd, [
          "worktree",
          "remove",
          "--force",
          worktreePath,
        ]).pipe(Effect.catch(() => Effect.void)),
      ),
    );

    // Capture Git's checkout before submodules or .worktreeinclude can change it.
    const checkoutCommonDir = yield* scratchIndexes.recordCheckout(
      worktreePath,
      (args, env, options) =>
        executeWithIndexLockRetry({
          operation: "GitVcsDriver.createWorktree.recordCheckout",
          cwd: worktreePath,
          args,
          ...options,
          env,
          timeoutMs: 5_000,
        }),
    );

    const warnings: string[] = [];
    const copyIncludeAllowed = input.copyWorktreeInclude !== false;
    const createdCommonDir =
      checkoutCommonDir ??
      (yield* resolveGitCommonDir(worktreePath).pipe(Effect.catch(() => Effect.succeed(null))));
    yield* writeWorktreeOriginMarker({
      worktreePath,
      copyWorktreeInclude: copyIncludeAllowed,
      gitCommonDir: createdCommonDir,
    });
    if (effectiveWorktreeSubmodules !== "none") {
      const hasGitmodules = yield* fileSystem
        .exists(path.join(worktreePath, ".gitmodules"))
        .pipe(Effect.catch(() => Effect.succeed(false)));
      if (hasGitmodules) {
        const submoduleArgs = [
          "submodule",
          "update",
          "--init",
          ...(effectiveWorktreeSubmodules === "recursive" ? ["--recursive"] : []),
        ];
        yield* executeGit("GitVcsDriver.createWorktree.submodules", worktreePath, submoduleArgs, {
          env: BACKGROUND_GIT_FETCH_ENV,
          timeoutMs: WORKTREE_CREATE_TIMEOUT_MS,
          fallbackErrorMessage: "git submodule update --init failed",
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("worktree.submodule-init.failed", {
              worktreePath,
              mode: effectiveWorktreeSubmodules,
              detail: error.detail,
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  warnings.push(`Submodule initialization failed: ${error.detail}`);
                }),
              ),
            ),
          ),
        );
      }
    }

    if (input.copyWorktreeInclude !== false) {
      const sourceRoot = yield* runGitStdout(
        "GitVcsDriver.createWorktree.sourceTopLevel",
        input.cwd,
        ["rev-parse", "--show-toplevel"],
        true,
      ).pipe(
        Effect.map((stdout) => stdout.trim() || input.cwd),
        Effect.catch(() => Effect.succeed(input.cwd)),
      );
      const includeResult = yield* copyWorktreeIncludeFiles({
        sourceRoot,
        worktreePath,
        runGit: (operation, cwd, gitArgs, options) =>
          executeGit(operation, cwd, gitArgs, {
            allowNonZeroExit: options?.allowNonZeroExit ?? true,
            ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
            timeoutMs: 15_000,
          }).pipe(
            Effect.map((result) => ({
              exitCode: Number(result.exitCode),
              stdout: result.stdout,
              stderr: result.stderr,
            })),
            Effect.catch(() => Effect.succeed({ exitCode: 128, stdout: "", stderr: "" })),
          ),
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("worktree.include.copy-failed", {
            sourceRoot,
            worktreePath,
            cause: Cause.pretty(cause),
          }).pipe(
            Effect.as({
              copied: [] as ReadonlyArray<string>,
              warnings: [] as ReadonlyArray<string>,
            }),
          ),
        ),
      );
      for (const warning of includeResult.warnings) {
        yield* Effect.logWarning("worktree.include.warning", {
          sourceRoot,
          worktreePath,
          warning,
        });
        warnings.push(warning);
      }
    }

    return {
      worktree: {
        path: worktreePath,
        refName: targetBranch,
      },
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  });

  // Measured from fetch start and kept strictly below `AGENT_WARM_UP_RENEW_MS`
  // (60 s) so a slow fetch never suppresses the 60 s typing renewal while still
  // covering normal 15-55 s prompt entry.
  const WORKTREE_BASE_PREFETCH_TTL_MS = 55_000;
  const prefetchedBaseFetches = new Map<
    string,
    | { readonly kind: "in_flight"; readonly done: Deferred.Deferred<void> }
    | { readonly kind: "ready"; readonly startedAtMs: number }
  >();

  const resolveWorktreeBaseUpstream = (cwd: string, branch: string) =>
    Effect.gen(function* () {
      const [upstreamRaw, remoteNames] = yield* Effect.all(
        [
          runGitStdout(
            "GitVcsDriver.resolveFreshWorktreeBase.upstream",
            cwd,
            ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`],
            true,
          ),
          runGitStdout("GitVcsDriver.resolveFreshWorktreeBase.remotes", cwd, ["remote"]).pipe(
            Effect.map(parseRemoteNames),
            Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])),
          ),
        ],
        { concurrency: 2 },
      );
      const upstreamRef = upstreamRaw.trim();
      if (upstreamRef.length === 0 || upstreamRef.includes("@{upstream}")) {
        return null;
      }
      const remoteName = remoteNames.find((name) => upstreamRef.startsWith(`${name}/`));
      if (!remoteName) {
        return null;
      }
      const remoteBranch = upstreamRef.slice(remoteName.length + 1);
      return {
        upstreamRef,
        remoteName,
        remoteBranch,
        fetchKey: `${cwd}\u0000${remoteName}\u0000${remoteBranch}`,
      };
    });

  const fetchWorktreeBaseTrackingRef = (input: {
    readonly cwd: string;
    readonly remoteName: string;
    readonly remoteBranch: string;
  }) =>
    withGitMutationPermitForCwd(
      input.cwd,
      executeGit(
        "GitVcsDriver.resolveFreshWorktreeBase.fetch",
        input.cwd,
        [
          "fetch",
          GIT_FETCH_NO_WRITE_FETCH_HEAD,
          "--quiet",
          "--no-tags",
          input.remoteName,
          remoteBranchFetchRefspec(input.remoteName, input.remoteBranch),
        ],
        {
          env: BACKGROUND_GIT_FETCH_ENV,
          timeoutMs: Duration.toMillis(WORKTREE_BASE_FETCH_TIMEOUT),
        },
      ),
    );

  const prefetchWorktreeBase: NonNullable<GitVcsDriver.GitVcsDriverShape["prefetchWorktreeBase"]> =
    Effect.fn("prefetchWorktreeBase")(function* (input) {
      const upstream = yield* resolveWorktreeBaseUpstream(input.cwd, input.branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (upstream === null) {
        return;
      }
      const startedAtMs = yield* Clock.currentTimeMillis;
      const existing = prefetchedBaseFetches.get(upstream.fetchKey);
      if (
        existing !== undefined &&
        (existing.kind === "in_flight" ||
          startedAtMs - existing.startedAtMs < WORKTREE_BASE_PREFETCH_TTL_MS)
      ) {
        return;
      }
      const done = yield* Deferred.make<void>();
      prefetchedBaseFetches.set(upstream.fetchKey, { kind: "in_flight", done });
      yield* fetchWorktreeBaseTrackingRef({
        cwd: input.cwd,
        remoteName: upstream.remoteName,
        remoteBranch: upstream.remoteBranch,
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const current = prefetchedBaseFetches.get(upstream.fetchKey);
            if (current?.kind === "in_flight" && current.done === done) {
              prefetchedBaseFetches.set(upstream.fetchKey, { kind: "ready", startedAtMs });
            }
          }),
        ),
        Effect.catch(() =>
          Effect.sync(() => {
            const current = prefetchedBaseFetches.get(upstream.fetchKey);
            if (current?.kind === "in_flight" && current.done === done) {
              prefetchedBaseFetches.delete(upstream.fetchKey);
            }
          }),
        ),
        Effect.ensuring(Deferred.succeed(done, undefined).pipe(Effect.ignore)),
      );
    });

  const resolveFreshWorktreeBaseInternal = Effect.fn("resolveFreshWorktreeBase")(function* (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly consumePrefetch?: boolean;
    readonly resolveSha: boolean;
  }) {
    const consumePrefetch = input.consumePrefetch !== false;
    const local = { refName: input.branch, isRemote: false } as const;
    const resolveLocalCommit = () =>
      input.resolveSha
        ? resolveCommit(input.cwd, `refs/heads/${input.branch}`).pipe(
            Effect.flatMap((sha) =>
              sha !== null ? Effect.succeed(sha) : resolveCommit(input.cwd, input.branch),
            ),
          )
        : Effect.succeed<string | null>(null);
    const upstream = yield* resolveWorktreeBaseUpstream(input.cwd, input.branch);
    if (upstream === null) {
      return { ...local, commitSha: yield* resolveLocalCommit() };
    }
    const { upstreamRef, remoteName, remoteBranch, fetchKey } = upstream;

    // Best effort: an offline machine or a slow remote must not hold up the
    // thread, and a failed fetch simply leaves the tracking ref as it was.
    // If a draft prefetch already fetched (or is fetching) this upstream,
    // reuse it to avoid repeating the network round-trip; ancestry is
    // always checked live below so local commits are never missed.
    const nowMs = yield* Clock.currentTimeMillis;
    const prefetched = prefetchedBaseFetches.get(fetchKey);
    let usedPrefetch = false;
    if (prefetched?.kind === "in_flight") {
      yield* Deferred.await(prefetched.done);
      const settled = prefetchedBaseFetches.get(fetchKey);
      if (settled?.kind === "ready") {
        if (consumePrefetch) {
          prefetchedBaseFetches.delete(fetchKey);
        }
        usedPrefetch = true;
      }
    } else if (
      prefetched?.kind === "ready" &&
      nowMs - prefetched.startedAtMs <= WORKTREE_BASE_PREFETCH_TTL_MS
    ) {
      if (consumePrefetch) {
        prefetchedBaseFetches.delete(fetchKey);
      }
      usedPrefetch = true;
    } else if (prefetched?.kind === "ready") {
      prefetchedBaseFetches.delete(fetchKey);
    }

    if (!usedPrefetch) {
      yield* fetchWorktreeBaseTrackingRef({
        cwd: input.cwd,
        remoteName,
        remoteBranch,
      }).pipe(Effect.ignore);
    }

    const [localShaRaw, upstreamShaRaw] = yield* Effect.all([
      runGitStdout(
        "GitVcsDriver.resolveFreshWorktreeBase.localSha",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", `refs/heads/${input.branch}`],
        true,
      ),
      runGitStdout(
        "GitVcsDriver.resolveFreshWorktreeBase.upstreamSha",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", `refs/remotes/${upstreamRef}`],
        true,
      ),
    ]);
    const localSha = localShaRaw.trim() || null;
    const upstreamSha = upstreamShaRaw.trim() || null;
    if (upstreamSha === null || localSha === upstreamSha) {
      return {
        ...local,
        commitSha: localSha ?? (yield* resolveLocalCommit()),
      };
    }
    const localIsBehind = yield* executeGit(
      "GitVcsDriver.resolveFreshWorktreeBase.isAncestor",
      input.cwd,
      [...WINDOWS_NO_LAZY_FETCH, "merge-base", "--is-ancestor", input.branch, upstreamRef],
      { allowNonZeroExit: true },
    ).pipe(Effect.map((result) => result.exitCode === 0));
    return localIsBehind
      ? { refName: upstreamRef, isRemote: true, commitSha: upstreamSha }
      : { ...local, commitSha: localSha ?? (yield* resolveLocalCommit()) };
  });

  const resolveFreshWorktreeBase: GitVcsDriver.GitVcsDriverShape["resolveFreshWorktreeBase"] = (
    input,
  ) =>
    resolveFreshWorktreeBaseInternal({ ...input, resolveSha: false }).pipe(
      Effect.map(({ refName, isRemote }) => ({ refName, isRemote })),
    );

  const resolveFreshWorktreeBaseCommit: NonNullable<
    GitVcsDriver.GitVcsDriverShape["resolveFreshWorktreeBaseCommit"]
  > = (input) => resolveFreshWorktreeBaseInternal({ ...input, resolveSha: true });

  const resolveCommitSha: NonNullable<GitVcsDriver.GitVcsDriverShape["resolveCommitSha"]> = (
    input,
  ) => resolveCommit(input.cwd, input.ref);

  const fetchPullRequestBranch: GitVcsDriver.GitVcsDriverShape["fetchPullRequestBranch"] =
    Effect.fn("fetchPullRequestBranch")(function* (input) {
      const remoteName = input.remoteName ?? (yield* resolvePrimaryRemoteName(input.cwd));
      yield* withGitMutationPermitForCwd(
        input.cwd,
        executeGit(
          "GitVcsDriver.fetchPullRequestBranch",
          input.cwd,
          [
            "fetch",
            GIT_FETCH_NO_WRITE_FETCH_HEAD,
            "--quiet",
            "--no-tags",
            remoteName,
            `+refs/pull/${input.prNumber}/head:refs/heads/${input.branch}`,
          ],
          {
            fallbackErrorMessage: "git fetch pull request branch failed",
          },
        ),
      );
    });

  const fetchRemoteBranch: GitVcsDriver.GitVcsDriverShape["fetchRemoteBranch"] = Effect.fn(
    "fetchRemoteBranch",
  )(function* (input) {
    yield* withGitMutationPermitForCwd(
      input.cwd,
      runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
        "fetch",
        GIT_FETCH_NO_WRITE_FETCH_HEAD,
        "--quiet",
        "--no-tags",
        input.remoteName,
        remoteBranchFetchRefspec(input.remoteName, input.remoteBranch),
      ]),
    );

    const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
    const targetRef = `${input.remoteName}/${input.remoteBranch}`;
    yield* runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      localBranchAlreadyExists
        ? ["branch", "--force", input.localBranch, targetRef]
        : ["branch", input.localBranch, targetRef],
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriverShape["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      yield* withGitMutationPermitForCwd(
        input.cwd,
        runGit("GitVcsDriver.fetchRemoteTrackingBranch", input.cwd, [
          "fetch",
          GIT_FETCH_NO_WRITE_FETCH_HEAD,
          "--quiet",
          "--no-tags",
          input.remoteName,
          remoteBranchFetchRefspec(input.remoteName, input.remoteBranch),
        ]),
      );
    });

  const setBranchUpstream: GitVcsDriver.GitVcsDriverShape["setBranchUpstream"] = (input) =>
    runGit("GitVcsDriver.setBranchUpstream", input.cwd, [
      "branch",
      "--set-upstream-to",
      `${input.remoteName}/${input.remoteBranch}`,
      input.branch,
    ]);

  const SYNTHETIC_SNAPSHOT_ENV: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: "Threadlines Recovery",
    GIT_AUTHOR_EMAIL: "recovery@threadlines.local",
    GIT_COMMITTER_NAME: "Threadlines Recovery",
    GIT_COMMITTER_EMAIL: "recovery@threadlines.local",
  };
  const PATHSPEC_ARG_MAX_BYTES = 16 * 1024;

  const chunkPathspecsByByteBudget = (
    relativePaths: ReadonlyArray<string>,
    maxBytes = PATHSPEC_ARG_MAX_BYTES,
  ): ReadonlyArray<ReadonlyArray<string>> => {
    const chunks: string[][] = [];
    let current: string[] = [];
    let currentBytes = 0;
    for (const relPath of relativePaths) {
      const size = Buffer.byteLength(relPath) + 1;
      if (current.length > 0 && currentBytes + size > maxBytes) {
        chunks.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(relPath);
      currentBytes += size;
    }
    if (current.length > 0) {
      chunks.push(current);
    }
    return chunks;
  };

  const resolveCheckoutTopLevel = Effect.fn("resolveCheckoutTopLevel")(function* (
    operation: string,
    cwd: string,
  ) {
    const top = (yield* runGitStdout(operation, cwd, ["rev-parse", "--show-toplevel"])).trim();
    if (top.length === 0) {
      return yield* createGitCommandError(
        operation,
        cwd,
        ["rev-parse", "--show-toplevel"],
        "Could not resolve the Git repository root for this checkout.",
      );
    }
    return path.resolve(cwd, top);
  });

  const resolveEmptyTreeSha = Effect.fn("resolveEmptyTreeSha")(function* (
    operation: string,
    cwd: string,
  ) {
    const result = yield* executeGit(operation, cwd, ["mktree"], {
      stdin: "",
      timeoutMs: 10_000,
    });
    const sha = result.stdout.trim();
    if (sha.length === 0) {
      return yield* createGitCommandError(
        operation,
        cwd,
        ["mktree"],
        "Could not determine empty Git tree object ID.",
      );
    }
    return sha;
  });

  const assertNoDirtySubmodules = Effect.fn("assertNoDirtySubmodules")(function* (
    operation: string,
    root: string,
    reason: string,
    checkoutArgs: ReadonlyArray<string> = longPathArgs,
  ) {
    const result = yield* executeGit(
      operation,
      root,
      [
        ...checkoutArgs,
        "-c",
        "core.quotePath=false",
        "status",
        "--porcelain=v2",
        "--ignore-submodules=none",
        "--untracked-files=normal",
      ],
      {
        timeoutMs: 15_000,
        maxOutputBytes: 16 * 1024 * 1024,
        fallbackErrorMessage: "git status failed while checking checkout state",
      },
    );
    const lines = result.stdout.split(/\r?\n/gu);
    const hasDirtySubmodule = lines.some((line) => {
      if (!line.startsWith("1 ") && !line.startsWith("2 ")) {
        return false;
      }
      const submoduleState = line.split(" ", 4)[2] ?? "";
      return submoduleState.startsWith("S") && submoduleState !== "S...";
    });
    if (hasDirtySubmodule) {
      return yield* createGitCommandError(operation, root, ["status"], reason);
    }
    for (const line of lines) {
      if (!line.startsWith("? ")) {
        continue;
      }
      const relPath = line.slice(2);
      if (!relPath.endsWith("/")) {
        continue;
      }
      const hasEmbeddedGit = yield* fileSystem
        .exists(path.join(root, relPath, ".git"))
        .pipe(Effect.catch(() => Effect.succeed(false)));
      if (hasEmbeddedGit) {
        return yield* createGitCommandError(
          operation,
          root,
          ["status"],
          `Embedded Git repository '${relPath.replace(/\/+$/u, "")}' cannot be saved in a recovery snapshot or handed off safely. Move or remove it first.`,
        );
      }
    }
    return result.stdout;
  });

  const assertNoChangedGitlinks = Effect.fn("assertNoChangedGitlinks")(function* (
    operation: string,
    root: string,
    fromTree: string,
    toTree: string,
  ) {
    if (fromTree === toTree) {
      return;
    }
    const result = yield* executeGit(
      operation,
      root,
      ["diff-tree", "-r", "-z", "--no-renames", fromTree, toTree],
      {
        timeoutMs: 15_000,
        maxOutputBytes: 16 * 1024 * 1024,
      },
    );
    const tokens = result.stdout.split("\0");
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index] ?? "";
      if (!token.startsWith(":")) {
        continue;
      }
      const fields = token.slice(1).split(" ");
      const newMode = fields[1];
      if (newMode === "160000") {
        const relPath = tokens[index + 1] ?? "";
        return yield* createGitCommandError(
          operation,
          root,
          ["diff-tree", fromTree, toTree],
          `Nested Git repository or submodule changes at '${relPath}' cannot be preserved safely. Commit, move, or remove the nested repository first.`,
        );
      }
      index += 1;
    }
  });

  const diffTreePaths = Effect.fn("diffTreePaths")(function* (
    operation: string,
    cwd: string,
    fromTree: string,
    toTree: string,
    extraArgs: ReadonlyArray<string> = [],
  ) {
    if (fromTree === toTree) {
      return [] as ReadonlyArray<string>;
    }
    const result = yield* executeGit(
      operation,
      cwd,
      ["diff-tree", "-r", "-z", "--no-renames", "--name-only", ...extraArgs, fromTree, toTree],
      {
        timeoutMs: 15_000,
        maxOutputBytes: 16 * 1024 * 1024,
      },
    );
    return result.stdout.split("\0").filter((entry) => entry.length > 0);
  });

  interface CapturedCheckoutState {
    readonly root: string;
    readonly headSha: string | null;
    readonly headTreeSha: string;
    readonly emptyTreeSha: string;
    readonly branch: string | null;
    readonly indexTreeSha: string;
    readonly workingTreeSha: string;
    readonly hasStagedChanges: boolean;
    readonly hasWorkingTreeChanges: boolean;
    readonly hasAnyChanges: boolean;
    readonly changedFileCount: number;
    readonly indexChangedPaths: ReadonlyArray<string>;
    readonly workingChangedPaths: ReadonlyArray<string>;
  }

  const captureCheckoutState = Effect.fn("captureCheckoutState")(function* (
    operation: string,
    root: string,
    purpose: "worktree-snapshot" | "handoff",
  ) {
    const [headResult, branchResult, emptyTreeSha] = yield* Effect.all([
      executeGit(`${operation}.head`, root, ["rev-parse", "--verify", "--quiet", "HEAD"], {
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      }),
      executeGit(`${operation}.branch`, root, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      }),
      resolveEmptyTreeSha(`${operation}.emptyTree`, root),
    ]);
    const headSha = headResult.exitCode === 0 ? headResult.stdout.trim() || null : null;
    const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null;
    const headTreeSha =
      headSha === null
        ? emptyTreeSha
        : (yield* runGitStdout(`${operation}.headTree`, root, [
            "rev-parse",
            "--verify",
            `${headSha}^{tree}`,
          ])).trim();

    const indexWriteResult = yield* executeGit(`${operation}.indexTree`, root, ["write-tree"], {
      allowNonZeroExit: true,
      timeoutMs: 15_000,
    });
    const indexWriteStderr = indexWriteResult.stderr.trim();
    const indexTreeSha =
      indexWriteResult.exitCode === 0 && indexWriteResult.stdout.trim().length > 0
        ? indexWriteResult.stdout.trim()
        : headSha === null
          ? emptyTreeSha
          : yield* createGitCommandError(
              `${operation}.indexTree`,
              root,
              ["write-tree"],
              /: unmerged \(|error building trees|index file is unmerged/iu.test(
                indexWriteStderr,
              ) || indexWriteStderr.length === 0
                ? "Could not capture the checkout index (resolve unmerged conflicts first)."
                : indexWriteStderr,
            );

    // Seed from the current index tree rather than HEAD so force-added ignored
    // files retain disk updates and `git rm --cached` ignored files are not
    // re-added by `git add -A`.
    const workingTreeSha = yield* scratchIndexes.withScratchIndex({
      cwd: root,
      purpose,
      tree: indexTreeSha,
      stageCheckout: true,
      git: (gitArgs, env, options) =>
        executeGit(
          `${operation}.scratch`,
          root,
          [...(purpose === "worktree-snapshot" ? longPathArgs : []), ...gitArgs],
          {
            env,
            ...options,
          },
        ),
      use: (env) =>
        executeGit(`${operation}.workingTree`, root, ["write-tree"], {
          env,
          timeoutMs: 30_000,
        }).pipe(Effect.map((result) => result.stdout.trim())),
    });

    yield* assertNoChangedGitlinks(`${operation}.indexGitlinks`, root, headTreeSha, indexTreeSha);
    yield* assertNoChangedGitlinks(
      `${operation}.workingGitlinks`,
      root,
      headTreeSha,
      workingTreeSha,
    );

    const [indexChangedPaths, workingChangedPaths] = yield* Effect.all([
      diffTreePaths(`${operation}.indexPaths`, root, headTreeSha, indexTreeSha),
      diffTreePaths(`${operation}.workingPaths`, root, headTreeSha, workingTreeSha),
    ]);
    const allChanged = new Set([...indexChangedPaths, ...workingChangedPaths]);
    const hasStagedChanges = indexTreeSha !== headTreeSha;
    const hasWorkingTreeChanges = workingTreeSha !== headTreeSha || workingTreeSha !== indexTreeSha;

    return {
      root,
      headSha,
      headTreeSha,
      emptyTreeSha,
      branch,
      indexTreeSha,
      workingTreeSha,
      hasStagedChanges,
      hasWorkingTreeChanges,
      hasAnyChanges: hasStagedChanges || hasWorkingTreeChanges,
      changedFileCount: allChanged.size,
      indexChangedPaths,
      workingChangedPaths,
    };
  });

  const applyLocalSnapshotProvenance = (
    snapshot: ParsedWorktreeSnapshot,
    localMetaMap: LocalWorktreeSnapshotMetaMap,
  ): ParsedWorktreeSnapshot => {
    const localMeta = localMetaMap[snapshot.commitSha.toLowerCase()];
    if (localMeta === undefined) {
      return {
        ...snapshot,
        copyWorktreeInclude: false,
        trustedLocalProvenance: false,
      };
    }
    return {
      ...snapshot,
      worktreePath: localMeta.worktreePath,
      copyWorktreeInclude: localMeta.copyWorktreeInclude,
      trustedLocalProvenance: true,
    };
  };

  const listWorktreeSnapshotsParsed = Effect.fn("listWorktreeSnapshotsParsed")(function* (
    cwd: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.listWorktreeSnapshots",
      cwd,
      [
        ...WINDOWS_NO_LAZY_FETCH,
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)%00%(objectname)%00%(tree)%00%(committerdate:iso-strict)%00%(contents)%1e",
        WORKTREE_SNAPSHOT_REF_PREFIX.slice(0, -1),
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: 15_000,
        maxOutputBytes: 16 * 1024 * 1024,
      },
    );
    if (result.exitCode !== 0 || result.stdout.length === 0) {
      return [];
    }
    const gitCommonDir = yield* resolveGitCommonDir(cwd).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    const localMetaMap =
      gitCommonDir !== null ? yield* readLocalWorktreeSnapshotMeta(gitCommonDir) : {};
    const snapshots: ParsedWorktreeSnapshot[] = [];
    for (const rawRecord of result.stdout.split("\x1e")) {
      const record = rawRecord.replace(/^\r?\n/u, "");
      if (record.length === 0) {
        continue;
      }
      const parts = record.split("\0");
      const [refName = "", commitSha = "", treeSha = "", committerIsoDate = "", ...rest] = parts;
      const contents = rest.join("\0");
      const parsed = parseWorktreeSnapshotCommit({
        refName: refName.trim(),
        commitSha: commitSha.trim(),
        treeSha: treeSha.trim(),
        committerIsoDate: committerIsoDate.trim(),
        contents,
      });
      if (parsed !== null) {
        snapshots.push(applyLocalSnapshotProvenance(parsed, localMetaMap));
      }
    }
    return snapshots;
  });

  const readVerifiedWorktreeSnapshot = Effect.fn("readVerifiedWorktreeSnapshot")(function* (
    operation: string,
    cwd: string,
    refName: string,
  ) {
    const trimmedRef = refName.trim();
    if (!isWorktreeSnapshotRefName(trimmedRef)) {
      return yield* createGitCommandError(
        operation,
        cwd,
        ["for-each-ref", trimmedRef],
        "Invalid worktree recovery snapshot ref.",
      );
    }
    const result = yield* executeGit(
      operation,
      cwd,
      [
        ...WINDOWS_NO_LAZY_FETCH,
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(tree)%00%(committerdate:iso-strict)%00%(contents)%1e",
        trimmedRef,
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      },
    );
    if (result.exitCode === 0 && result.stdout.length > 0) {
      const gitCommonDir = yield* resolveGitCommonDir(cwd).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      const localMetaMap =
        gitCommonDir !== null ? yield* readLocalWorktreeSnapshotMeta(gitCommonDir) : {};
      for (const rawRecord of result.stdout.split("\x1e")) {
        const record = rawRecord.replace(/^\r?\n/u, "");
        if (record.length === 0) continue;
        const parts = record.split("\0");
        const [foundRef = "", commitSha = "", treeSha = "", committerIsoDate = "", ...rest] = parts;
        if (foundRef.trim() !== trimmedRef) {
          continue;
        }
        const parsed = parseWorktreeSnapshotCommit({
          refName: foundRef.trim(),
          commitSha: commitSha.trim(),
          treeSha: treeSha.trim(),
          committerIsoDate: committerIsoDate.trim(),
          contents: rest.join("\0"),
        });
        if (parsed !== null) {
          return applyLocalSnapshotProvenance(parsed, localMetaMap);
        }
      }
    }
    return yield* createGitCommandError(
      operation,
      cwd,
      ["for-each-ref", trimmedRef],
      "Recovery snapshot was not found or is no longer valid.",
    );
  });

  const createWorktreeSnapshotRefUnlocked = Effect.fn("createWorktreeSnapshotRefUnlocked")(
    function* (
      operation: string,
      repoCwd: string,
      captured: CapturedCheckoutState,
      options: {
        readonly worktreePath: string;
        readonly copyWorktreeInclude: boolean;
      },
    ) {
      const expectedIndexTree = captured.hasStagedChanges ? captured.indexTreeSha : null;
      const existing = yield* listWorktreeSnapshotsParsed(repoCwd).pipe(
        Effect.catch(() => Effect.succeed<ReadonlyArray<ParsedWorktreeSnapshot>>([])),
      );
      const duplicate = existing.find(
        (entry) =>
          entry.trustedLocalProvenance &&
          areFilesystemPathsEqual(entry.worktreePath, options.worktreePath) &&
          entry.headSha === captured.headSha &&
          entry.branch === captured.branch &&
          entry.workingTreeSha === captured.workingTreeSha &&
          entry.indexTreeSha === expectedIndexTree &&
          entry.copyWorktreeInclude === options.copyWorktreeInclude,
      );
      if (duplicate !== undefined) {
        return {
          refName: duplicate.refName,
          commitSha: duplicate.commitSha,
          created: false,
        };
      }

      let indexCommitSha: string | null = null;
      if (captured.hasStagedChanges) {
        const indexCommitArgs = [
          "commit-tree",
          captured.indexTreeSha,
          ...(captured.headSha !== null ? ["-p", captured.headSha] : []),
        ];
        const indexCommitResult = yield* executeGit(
          `${operation}.indexCommit`,
          repoCwd,
          indexCommitArgs,
          {
            env: SYNTHETIC_SNAPSHOT_ENV,
            stdin: "Threadlines worktree snapshot index\n",
            timeoutMs: 15_000,
          },
        );
        indexCommitSha = indexCommitResult.stdout.trim() || null;
      }

      const id = randomUUID();
      const capturedAt = new Date().toISOString();
      const message = buildWorktreeSnapshotCommitMessage({
        id,
        worktreePath: options.worktreePath,
        branch: captured.branch,
        headSha: captured.headSha,
        workingTreeSha: captured.workingTreeSha,
        indexTreeSha: expectedIndexTree,
        indexCommitSha,
        hasWorkingTreeChanges: captured.hasWorkingTreeChanges,
        hasStagedChanges: captured.hasStagedChanges,
        changedFileCount: captured.changedFileCount,
        capturedAt,
        copyWorktreeInclude: options.copyWorktreeInclude,
      });

      const snapshotCommitArgs = [
        "commit-tree",
        captured.workingTreeSha,
        ...(captured.headSha !== null ? ["-p", captured.headSha] : []),
        ...(indexCommitSha !== null ? ["-p", indexCommitSha] : []),
      ];
      const snapshotCommitResult = yield* executeGit(
        `${operation}.commit`,
        repoCwd,
        snapshotCommitArgs,
        {
          env: SYNTHETIC_SNAPSHOT_ENV,
          stdin: message,
          timeoutMs: 15_000,
        },
      );
      const snapshotCommitSha = snapshotCommitResult.stdout.trim();
      const refName = buildWorktreeSnapshotRefName({
        branch: captured.branch,
        capturedAt,
        id,
      });
      yield* executeGit(
        `${operation}.updateRef`,
        repoCwd,
        ["update-ref", refName, snapshotCommitSha, ""],
        { timeoutMs: 10_000 },
      );
      const gitCommonDir = yield* resolveGitCommonDir(repoCwd).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (gitCommonDir !== null) {
        yield* recordLocalWorktreeSnapshotMeta(gitCommonDir, snapshotCommitSha, {
          worktreePath: options.worktreePath,
          copyWorktreeInclude: options.copyWorktreeInclude,
        });
      }
      return {
        refName,
        commitSha: snapshotCommitSha,
        created: true,
      };
    },
  );

  const applyTreeAndIndexToCleanCheckout = Effect.fn("applyTreeAndIndexToCleanCheckout")(
    function* (input: {
      readonly operation: string;
      readonly targetRoot: string;
      readonly hasHead: boolean;
      readonly workingTreeSha: string;
      readonly indexTreeSha: string | null;
      readonly checkoutArgs?: ReadonlyArray<string>;
    }) {
      const checkoutArgs = input.checkoutArgs ?? [];
      if (input.hasHead) {
        yield* executeGit(
          `${input.operation}.applyWorkingTree`,
          input.targetRoot,
          [...checkoutArgs, "read-tree", "-m", "-u", "HEAD", input.workingTreeSha],
          { timeoutMs: 30_000 },
        );
        yield* executeGit(
          `${input.operation}.restoreIndex`,
          input.targetRoot,
          ["read-tree", input.indexTreeSha ?? "HEAD"],
          { timeoutMs: 15_000 },
        );
      } else {
        yield* executeGit(
          `${input.operation}.applyUnbornWorkingTree`,
          input.targetRoot,
          [...checkoutArgs, "read-tree", "--reset", "-u", input.workingTreeSha],
          { timeoutMs: 30_000 },
        );
        yield* executeGit(
          `${input.operation}.restoreUnbornIndex`,
          input.targetRoot,
          input.indexTreeSha !== null
            ? ["read-tree", input.indexTreeSha]
            : ["read-tree", "--empty"],
          { timeoutMs: 15_000 },
        );
      }
    },
  );

  const cleanTransferredSourceChanges = Effect.fn("cleanTransferredSourceChanges")(function* (
    operation: string,
    sourceRoot: string,
    captured: CapturedCheckoutState,
  ) {
    const latest = yield* captureCheckoutState(`${operation}.revalidate`, sourceRoot, "handoff");
    if (
      latest.headSha !== captured.headSha ||
      latest.indexTreeSha !== captured.indexTreeSha ||
      latest.workingTreeSha !== captured.workingTreeSha
    ) {
      return {
        cleaned: false,
        warning:
          "Source files changed during the move, so the original checkout was left untouched to avoid losing newer edits.",
      };
    }

    const [stagedAddedPaths, workingAddedPaths] = yield* Effect.all([
      diffTreePaths(
        `${operation}.stagedAdded`,
        sourceRoot,
        captured.headTreeSha,
        captured.indexTreeSha,
        ["--diff-filter=A"],
      ),
      diffTreePaths(
        `${operation}.workingAdded`,
        sourceRoot,
        captured.headTreeSha,
        captured.workingTreeSha,
        ["--diff-filter=A"],
      ),
    ]);
    const addedNotInHeadSet = new Set([...stagedAddedPaths, ...workingAddedPaths]);
    const addedNotInHead = [...addedNotInHeadSet];
    const trackedInHeadChanged = [
      ...new Set([...captured.indexChangedPaths, ...captured.workingChangedPaths]),
    ].filter((relPath) => !addedNotInHeadSet.has(relPath));

    for (const chunk of chunkPathspecsByByteBudget(stagedAddedPaths)) {
      yield* executeGit(
        `${operation}.rmStagedAdded`,
        sourceRoot,
        ["--literal-pathspecs", "rm", "--cached", "-f", "--ignore-unmatch", "--", ...chunk],
        { allowNonZeroExit: true, timeoutMs: 15_000 },
      );
    }
    for (const chunk of chunkPathspecsByByteBudget(addedNotInHead)) {
      yield* executeGit(
        `${operation}.cleanAdded`,
        sourceRoot,
        ["--literal-pathspecs", "clean", "-fd", "--", ...chunk],
        { timeoutMs: 15_000 },
      );
    }
    if (captured.headSha !== null) {
      for (const chunk of chunkPathspecsByByteBudget(trackedInHeadChanged)) {
        yield* executeGit(
          `${operation}.restoreTracked`,
          sourceRoot,
          [
            "--literal-pathspecs",
            "restore",
            "--source=HEAD",
            "--staged",
            "--worktree",
            "--",
            ...chunk,
          ],
          { timeoutMs: 15_000 },
        );
      }
    }
    return { cleaned: true, warning: null };
  });

  const copyWorktreeIncludeIntoWorktree = Effect.fn("copyWorktreeIncludeIntoWorktree")(function* (
    sourceRoot: string,
    worktreePath: string,
  ) {
    return yield* copyWorktreeIncludeFiles({
      sourceRoot,
      worktreePath,
      runGit: (operation, cwd, gitArgs, options) =>
        executeGit(operation, cwd, gitArgs, {
          allowNonZeroExit: options?.allowNonZeroExit ?? true,
          ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
          timeoutMs: 15_000,
        }).pipe(
          Effect.map((result) => ({
            exitCode: Number(result.exitCode),
            stdout: result.stdout,
            stderr: result.stderr,
          })),
          Effect.catch(() => Effect.succeed({ exitCode: 128, stdout: "", stderr: "" })),
        ),
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("worktree.include.copy-failed", {
          sourceRoot,
          worktreePath,
          cause: Cause.pretty(cause),
        }).pipe(
          Effect.as({
            copied: [] as ReadonlyArray<string>,
            warnings: [] as ReadonlyArray<string>,
          }),
        ),
      ),
    );
  });

  /**
   * Folders whose worktree registration git dropped during one of this
   * server's removals while files inside would not delete yet, keyed by path
   * with the folder's identity (device, inode and creation time, since inode
   * numbers get reused) at the time. A retry may
   * finish deleting the same folder; anything else at that path, or any other
   * unregistered folder, is not ours to touch.
   */
  const unfinishedWorktreeRemovals = new Map<string, string>();
  const readFolderIdentity = (folder: string) =>
    Effect.promise(() => readWorktreeFolderIdentity(folder));

  const resolveWorktreePathForRemoval = Effect.fn("resolveWorktreePathForRemoval")(function* (
    cwd: string,
    requestedPath: string,
  ) {
    const listing = yield* executeGit(
      "GitVcsDriver.resolveWorktreePathForRemoval",
      cwd,
      ["worktree", "list", "--porcelain"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    const resolvedFromCwd = path.resolve(cwd, requestedPath);
    const realFromCwd = yield* realPathOrSelf(resolvedFromCwd);
    const resolvedParentTarget = path.join(
      yield* realPathOrSelf(path.dirname(resolvedFromCwd)),
      path.basename(resolvedFromCwd),
    );
    if (listing === null || listing.exitCode !== 0) {
      return {
        resolvedPath: resolvedFromCwd,
        listed: false,
        registration: "registered" as const,
        isMainCheckout: false,
        branch: null as string | null,
        lockReason: null as string | null,
      };
    }
    const registrations = parseWorktreeRegistrations(listing.stdout, path.normalize);
    const mainPath = registrations[0]?.path ?? null;

    let matched = registrations.find(
      (entry) =>
        areFilesystemPathsEqual(entry.path, resolvedFromCwd) ||
        areFilesystemPathsEqual(entry.path, realFromCwd) ||
        areFilesystemPathsEqual(entry.path, resolvedParentTarget),
    );

    if (matched === undefined && !path.isAbsolute(requestedPath)) {
      const normalizedReq = requestedPath.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
      if (normalizedReq.length > 0 && !normalizedReq.startsWith(".")) {
        const suffixMatches = registrations.filter((entry) => {
          const normalizedEntry = entry.path.replaceAll("\\", "/").replace(/\/+$/gu, "");
          return (
            normalizedEntry === normalizedReq ||
            normalizedEntry.endsWith(`/${normalizedReq}`) ||
            (globalThis.process.platform === "win32" &&
              (normalizedEntry.toLowerCase() === normalizedReq.toLowerCase() ||
                normalizedEntry.toLowerCase().endsWith(`/${normalizedReq.toLowerCase()}`)))
          );
        });
        if (suffixMatches.length === 1) {
          matched = suffixMatches[0];
        }
      }
    }

    if (matched === undefined) {
      return {
        resolvedPath: resolvedFromCwd,
        listed: false,
        registration: "absent" as const,
        isMainCheckout: false,
        branch: null as string | null,
        lockReason: null as string | null,
      };
    }
    const isMainCheckout =
      matched.bare || (mainPath !== null && areFilesystemPathsEqual(matched.path, mainPath));
    return {
      resolvedPath: matched.path,
      /** Git itself named this path. Without that, only git may judge what it is. */
      listed: true,
      registration: matched.prunable ? ("prunable" as const) : ("registered" as const),
      isMainCheckout,
      branch: matched.branch,
      lockReason: matched.lockReason,
    };
  });

  /**
   * Removes only a single prunable worktree's Git admin directory under
   * `<gitCommonDir>/worktrees/<name>` rather than running repo-wide
   * `git worktree prune`, so unrelated prunable entries stay untouched.
   */
  const pruneSingleWorktreeRegistration = Effect.fn("pruneSingleWorktreeRegistration")(function* (
    cwd: string,
    worktreePath: string,
  ) {
    const gitCommonDir = yield* resolveGitCommonDir(cwd).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (gitCommonDir === null) {
      return { pruned: false, folderIdentityMatches: false };
    }
    const adminEntries = yield* loadWorktreeAdminEntries(gitCommonDir);
    const realTarget = yield* realPathOrSelf(worktreePath);
    const resolvedParentTarget = path.join(
      yield* realPathOrSelf(path.dirname(worktreePath)),
      path.basename(worktreePath),
    );
    const matched =
      findWorktreeAdminEntry(adminEntries, worktreePath, realTarget) ??
      findWorktreeAdminEntry(adminEntries, resolvedParentTarget);
    if (matched === undefined) {
      return { pruned: false, folderIdentityMatches: false };
    }
    const adminRoot = path.join(gitCommonDir, "worktrees");
    if (!areFilesystemPathsEqual(path.dirname(matched.adminDir), adminRoot)) {
      return { pruned: false, folderIdentityMatches: false };
    }
    // Only authorize recursive folder deletion when the current directory on
    // disk is the one recorded when Threadlines created that worktree, so a
    // replacement folder placed at the old path is never erased.
    const folderIdentityMatches = isSameFolderIdentity(
      matched.origin?.folderIdentity,
      yield* readFolderIdentity(worktreePath),
    );
    yield* fileSystem
      .remove(matched.adminDir, { recursive: true, force: true })
      .pipe(Effect.catch(() => Effect.void));
    const after = yield* readWorktreeRegistration(cwd, worktreePath);
    return { pruned: after === "absent", folderIdentityMatches };
  });

  /**
   * Verifies that no tracked entry in the index carries `--assume-unchanged`
   * (lowercase tag) or `--skip-worktree` (`S`/`s`), which can hide locally
   * modified tracked files from `git status --porcelain`.
   */
  const hasCleanIndexFlags = (worktreeRoot: string): Effect.Effect<boolean> =>
    executeGit("GitVcsDriver.removeWorktree.lsFiles", worktreeRoot, ["ls-files", "-v", "-z"], {
      timeoutMs: 15_000,
      allowNonZeroExit: true,
      maxOutputBytes: 32 * 1024 * 1024,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0 || result.stdoutTruncated) {
          return false;
        }
        for (const item of result.stdout.split("\0")) {
          if (item.length === 0) continue;
          if (!item.startsWith("H ")) {
            return false;
          }
        }
        return true;
      }),
      Effect.catch(() => Effect.succeed(false)),
    );

  /**
   * Recursively verifies that every initialized submodule inside `root` has
   * clean index flags (no `--assume-unchanged` / `--skip-worktree`), preventing
   * hidden local edits inside submodules from being discarded without notice.
   */
  const hasCleanSubmoduleIndexFlags = (root: string, depth = 0): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (depth > 8) {
        return false;
      }
      const hasGitmodules = yield* fileSystem
        .exists(path.join(root, ".gitmodules"))
        .pipe(Effect.catch(() => Effect.succeed(false)));
      if (!hasGitmodules) {
        return true;
      }
      const stageResult = yield* executeGit(
        "GitVcsDriver.removeWorktree.submoduleGitlinks",
        root,
        ["ls-files", "-s", "-z"],
        {
          timeoutMs: 15_000,
          allowNonZeroExit: true,
          maxOutputBytes: 32 * 1024 * 1024,
        },
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (stageResult === null || stageResult.exitCode !== 0 || stageResult.stdoutTruncated) {
        return false;
      }
      for (const entry of stageResult.stdout.split("\0")) {
        if (!entry.startsWith("160000 ")) {
          continue;
        }
        const tabIndex = entry.indexOf("\t");
        if (tabIndex === -1) {
          continue;
        }
        const relPath = entry.slice(tabIndex + 1);
        if (relPath.length === 0) {
          continue;
        }
        const subRoot = path.join(root, relPath);
        const subInitialized = yield* fileSystem
          .exists(path.join(subRoot, ".git"))
          .pipe(Effect.catch(() => Effect.succeed(false)));
        if (!subInitialized) {
          continue;
        }
        const subClean = yield* hasCleanIndexFlags(subRoot);
        if (!subClean) {
          return false;
        }
        const nestedClean = yield* hasCleanSubmoduleIndexFlags(subRoot, depth + 1);
        if (!nestedClean) {
          return false;
        }
      }
      return true;
    });

  /** Git removes a worktree that has or had submodules checked out only when forced. */
  const hasCheckedOutSubmodules = Effect.fn("hasCheckedOutSubmodules")(function* (root: string) {
    const modules = yield* runGitStdout("GitVcsDriver.removeWorktree.modules", root, [
      "rev-parse",
      "--git-path",
      "modules",
    ]);
    const isThere = (relativePath: string) =>
      fileSystem.exists(path.resolve(root, relativePath)).pipe(Effect.orElseSucceed(() => false));
    if (yield* isThere(modules.trim())) return true;
    const index = yield* executeGit(
      "GitVcsDriver.removeWorktree.listSubmodules",
      root,
      ["ls-files", "--stage", "-z"],
      { timeoutMs: 15_000, maxOutputBytes: 32 * 1024 * 1024 },
    );
    for (const line of index.stdout.split("\0")) {
      if (!line.startsWith("160000 ")) continue;
      if (yield* isThere(path.join(line.slice(line.indexOf("\t") + 1), ".git"))) return true;
    }
    return false;
  });

  const rollbackWorktreeSnapshotRef = Effect.fn("rollbackWorktreeSnapshotRef")(function* (
    repoCwd: string,
    snapshot: { readonly refName: string; readonly commitSha: string },
  ) {
    const deleted = yield* executeGit(
      "GitVcsDriver.removeWorktree.rollbackSnapshot",
      repoCwd,
      ["update-ref", "-d", snapshot.refName, snapshot.commitSha],
      { allowNonZeroExit: true, timeoutMs: 10_000 },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    if (deleted !== null && deleted.exitCode === 0) {
      const gitCommonDir = yield* resolveGitCommonDir(repoCwd).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      if (gitCommonDir !== null) {
        yield* deleteLocalWorktreeSnapshotMeta(gitCommonDir, snapshot.commitSha);
      }
    }
  });

  /**
   * What git doesn't track in a checkout, its submodules included, as paths
   * inside it. Null when git can't say.
   */
  const listUntracked = (
    checkout: string,
    untracked: boolean,
  ): Effect.Effect<ReadonlyArray<string> | null> =>
    Effect.gen(function* () {
      const options = {
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        maxOutputBytes: 16 * 1024 * 1024,
        env: { LC_ALL: "C" },
      };
      const [status, index] = yield* Effect.all([
        executeGit(
          "GitVcsDriver.removeWorktree.listUntracked",
          checkout,
          [
            ...longPathArgs,
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=normal",
            "--ignored=matching",
          ],
          options,
        ),
        executeGit(
          "GitVcsDriver.removeWorktree.listSubmodules",
          checkout,
          ["ls-files", "--stage", "-z"],
          options,
        ),
      ]);
      if (status.stdoutTruncated || index.stdoutTruncated) return null;
      const entries = status.stdout
        .split("\0")
        .flatMap((entry) =>
          entry.startsWith("!! ") || (untracked && entry.startsWith("?? ")) ? [entry.slice(3)] : [],
        );
      for (const line of index.stdout.split("\0")) {
        if (!line.startsWith("160000 ")) continue;
        const submodule = line.slice(line.indexOf("\t") + 1);
        // One that was never fetched is an empty folder.
        if (!(yield* fileSystem.exists(path.join(checkout, submodule, ".git")))) continue;
        const inside = yield* listUntracked(path.join(checkout, submodule), untracked);
        if (inside === null) return null;
        entries.push(...inside.map((entry) => `${submodule}/${entry}`));
      }
      return entries;
    }).pipe(Effect.catch(() => Effect.succeed(null)));

  /**
   * What to delete ahead of a forced removal on Windows. Installed packages
   * are full of junctions, and git handles those badly there: before 2.54 it
   * follows one and empties the folder it points to, and since then it leaves
   * the junction behind and still exits 0. Node removes the junction itself.
   *
   * Git refuses to remove a main checkout, a locked worktree or a folder that
   * took a worktree's place, but only after this would have emptied it. So
   * those come back null, for git to judge, and so does a checkout git can't
   * read. `untracked: false` leaves out files git has never seen, for a
   * removal that counts on git refusing when one turns up.
   */
  const listToDeleteBeforeGit = Effect.fn("GitVcsDriver.removeWorktree.listToDelete")(
    function* (input: {
      readonly cwd: string;
      readonly path: string;
      readonly unlock: boolean | undefined;
      readonly untracked: boolean;
    }) {
      const target = yield* resolveWorktreePathForRemoval(input.cwd, input.path);
      if (!target.listed && target.registration === "registered") {
        return yield* worktreesUnreadable(input.cwd);
      }
      if (
        target.registration !== "registered" ||
        target.isMainCheckout ||
        (target.lockReason !== null && !input.unlock) ||
        // Without its own link, git would read whatever repository is around it.
        !(yield* fileSystem
          .exists(path.join(input.path, ".git"))
          .pipe(Effect.catch(() => Effect.succeed(false))))
      ) {
        return null;
      }
      return yield* listUntracked(input.path, input.untracked);
    },
  );

  const worktreesUnreadable = (cwd: string) =>
    createGitCommandError(
      "GitVcsDriver.removeWorktree",
      cwd,
      ["worktree", "list", "--porcelain"],
      "Could not read this repository's worktrees. Nothing was deleted. Try again.",
    );

  const deleteBeforeGit = (cwd: string, worktreePath: string, entries: ReadonlyArray<string>) =>
    Effect.tryPromise(() => removeIgnoredPaths(worktreePath, entries)).pipe(
      // As long as deleting a leftover folder waits, for the same holders.
      Effect.retry({
        times: LEFTOVER_WORKTREE_REMOVE_ATTEMPTS - 1,
        schedule: Schedule.spaced(LEFTOVER_WORKTREE_REMOVE_DELAY),
      }),
      Effect.mapError(() =>
        createGitCommandError(
          "GitVcsDriver.removeWorktree",
          cwd,
          ["worktree", "remove", worktreePath],
          `failed to delete '${worktreePath}': some files could not be removed`,
        ),
      ),
    );

  const removeWorktreeUnlocked = Effect.fn("removeWorktreeUnlocked")(function* (input: {
    readonly cwd: string;
    readonly path: string;
    readonly force?: boolean | undefined;
    readonly unlock?: boolean | undefined;
  }) {
    // A worktree that has had its dependencies installed holds paths longer
    // than the Windows MAX_PATH limit. Without core.longpaths git deletes what
    // it can, drops the registration, and exits with "Filename too long",
    // leaving a dead folder that the app can no longer remove. The flag is a
    // no-op on other platforms.
    const args = ["-c", "core.longpaths=true", "worktree", "remove"];
    // A locked checkout takes the flag twice: once for its changes, once for
    // the lock.
    const forceFlags = input.unlock ? 2 : input.force ? 1 : 0;
    for (let flag = 0; flag < forceFlags; flag += 1) {
      args.push("--force");
    }
    args.push(input.path);

    // git deletes the checkout's files first and drops its registration
    // afterwards, even when some files would not go. A folder that something
    // still holds open therefore comes back as "failed to delete ...
    // Permission denied" with the registration already gone. Thread deletion
    // hits exactly that on Windows: the worktree's terminal shell is killed a
    // beat after removal starts, and until it exits its working directory
    // pins the folder. Finish the deletion ourselves once the holder lets go,
    // but only when git really did unregister the worktree.
    //
    // A removal that died halfway (a long-path failure before core.longpaths,
    // a kill mid-delete) leaves the folder without its `.git` file. Git then
    // lists the registration as prunable and refuses to remove it
    // ("validation failed ... '.git' does not exist"). Drop only that single
    // registration, and remove leftovers on disk only when the folder is known
    // to be Threadlines-managed or remembered from our own interrupted delete
    // (never erasing an unrelated replacement directory).
    const deleteLeftoverFolder = Effect.fn("GitVcsDriver.removeWorktree.deleteLeftover")(function* (
      identity: string | null,
    ) {
      for (let attempt = 0; attempt < LEFTOVER_WORKTREE_REMOVE_ATTEMPTS; attempt += 1) {
        if (attempt > 0) {
          yield* Effect.sleep(LEFTOVER_WORKTREE_REMOVE_DELAY);
        }
        // Something else can move in at the path between two attempts.
        const current = yield* readFolderIdentity(input.path);
        if (current !== null) {
          if (current !== identity) return true;
          yield* Effect.tryPromise(() => removeFolder(input.path)).pipe(Effect.ignore);
        }
        // A folder that can't be looked at is still there: Windows answers
        // that way while the last program lets go of it.
        const stillThere = yield* fileSystem
          .exists(input.path)
          .pipe(Effect.catch(() => Effect.succeed(true)));
        if (!stillThere) {
          return true;
        }
      }
      return false;
    });

    // The first attempt gets the path Git lists. A retry gets the one it was
    // asked for, which can go through a link.
    const removalKey = path.join(
      yield* realPathOrSelf(path.dirname(path.resolve(input.path))),
      path.basename(input.path),
    );
    const failedToDelete = () =>
      createGitCommandError(
        "GitVcsDriver.removeWorktree",
        input.cwd,
        args,
        `failed to delete '${input.path}': some files could not be removed`,
      );
    // Git for Windows skips junctions, leaves the folders around them, and
    // still exits 0. Its word is not enough: look, and finish the same folder.
    const folderBefore = yield* readFolderIdentity(input.path);
    const finishRemoval = Effect.gen(function* () {
      if (folderBefore !== null && !(yield* deleteLeftoverFolder(folderBefore))) {
        unfinishedWorktreeRemovals.set(removalKey, folderBefore);
        return yield* failedToDelete();
      }
      unfinishedWorktreeRemovals.delete(removalKey);
    });
    const recoverFailedRemoval = (cause: GitCommandError) =>
      Effect.gen(function* () {
        const registration = yield* readWorktreeRegistration(input.cwd, input.path);
        if (registration === "registered") {
          return yield* Effect.fail(cause);
        }
        if (registration === "prunable") {
          const pruneResult = yield* pruneSingleWorktreeRegistration(input.cwd, input.path);
          if (!pruneResult.pruned) {
            return yield* Effect.fail(cause);
          }
          const folderSurvived = yield* fileSystem
            .exists(input.path)
            .pipe(Effect.catch(() => Effect.succeed(true)));
          if (!folderSurvived) {
            unfinishedWorktreeRemovals.delete(removalKey);
            return;
          }
          const remembered = unfinishedWorktreeRemovals.get(removalKey);
          const sameUnfinishedFolder =
            remembered !== undefined && remembered === (yield* readFolderIdentity(input.path));
          if (!pruneResult.folderIdentityMatches && !sameUnfinishedFolder) {
            // Dropped the dead registration, but leave a directory whose
            // identity does not match the created worktree or our own
            // interrupted deletion untouched so replacement folders are safe.
            return;
          }
        } else if (/is not a working tree/iu.test(cause.detail)) {
          // Already unregistered: an earlier attempt finished, someone else
          // removed it, or an earlier attempt of ours stopped partway. Only
          // the last leaves a folder this server may delete.
          const folderSurvived = yield* fileSystem
            .exists(input.path)
            .pipe(Effect.catch(() => Effect.succeed(true)));
          if (!folderSurvived) {
            unfinishedWorktreeRemovals.delete(removalKey);
            return;
          }
          const remembered = unfinishedWorktreeRemovals.get(removalKey);
          if (remembered === undefined || remembered !== (yield* readFolderIdentity(input.path))) {
            return yield* Effect.fail(cause);
          }
        } else if (!/failed to delete/iu.test(cause.detail)) {
          return yield* Effect.fail(cause);
        }
        // Read before deleting: what is left afterwards is the same folder.
        const identity = folderBefore ?? (yield* readFolderIdentity(input.path));
        if (yield* deleteLeftoverFolder(identity)) {
          unfinishedWorktreeRemovals.delete(removalKey);
          return;
        }
        // The registration is gone now, so the folder no longer lists as a
        // worktree. Remember it, so a retry once the holder lets go can
        // finish the job instead of finding an unknown folder.
        if (identity !== null) {
          unfinishedWorktreeRemovals.set(removalKey, identity);
        }
        return yield* Effect.fail(
          /failed to delete/iu.test(cause.detail) ? cause : failedToDelete(),
        );
      });

    yield* executeGit("GitVcsDriver.removeWorktree", input.cwd, args, {
      timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
      fallbackErrorMessage: "git worktree remove failed",
    }).pipe(
      Effect.matchEffect({
        onSuccess: () => finishRemoval,
        onFailure: recoverFailedRemoval,
      }),
      // Keep git's own words as the detail: clients turn it into a sentence,
      // and wrapping it again only buries it under command lines and paths.
      Effect.mapError((error) =>
        createGitCommandError("GitVcsDriver.removeWorktree", input.cwd, args, error.detail, error),
      ),
    );
  });

  const removeWorktree: GitVcsDriver.GitVcsDriverShape["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    yield* withGitMutationPermitForCwd(
      input.cwd,
      Effect.gen(function* () {
        const target = yield* resolveWorktreePathForRemoval(input.cwd, input.path);

        // Fail fast on a locked checkout before capturing any recovery snapshot
        // so a refused removal never leaves a phantom snapshot ref behind.
        if (
          target.registration === "registered" &&
          !target.isMainCheckout &&
          target.lockReason !== null &&
          !input.unlock
        ) {
          return yield* createGitCommandError(
            "GitVcsDriver.removeWorktree",
            input.cwd,
            ["worktree", "remove", target.resolvedPath],
            `fatal: cannot remove a locked working tree '${target.resolvedPath}'`,
          );
        }

        const deletesFirst =
          windowsCheckout &&
          input.force === true &&
          target.registration === "registered" &&
          !target.isMainCheckout;
        if (deletesFirst && !target.listed) {
          return yield* worktreesUnreadable(input.cwd);
        }
        const listFirst = (untracked: boolean) =>
          listToDeleteBeforeGit({
            cwd: input.cwd,
            path: target.resolvedPath,
            unlock: input.unlock,
            untracked,
          });

        const mustKeep = ({ left }: WorktreeLeftovers) =>
          left === "other" || (left === "rebuildable" && !input.allowRebuildable);
        const removeIgnoredBeforeGit = ({ ignored }: WorktreeLeftovers) =>
          windowsCheckout && ignored.length > 0
            ? Effect.tryPromise({
                try: () => removeIgnoredPaths(target.resolvedPath, ignored),
                catch: (cause) =>
                  createGitCommandError(
                    "GitVcsDriver.removeWorktree.ignored",
                    input.cwd,
                    ["worktree", "remove", target.resolvedPath],
                    "Worktree is still in use by another program.",
                    cause,
                  ),
              })
            : Effect.void;
        /** What a recovery snapshot can't hold must not go. Answers with Git's status. */
        const refuseUnsavableSubmodules = (worktreeRoot: string) =>
          Effect.gen(function* () {
            const status = yield* assertNoDirtySubmodules(
              "GitVcsDriver.removeWorktree.submodules",
              worktreeRoot,
              "A submodule in this worktree contains local changes that cannot be saved in a recovery snapshot. Commit, stash, or discard the submodule changes first.",
            );
            if (!(yield* hasCleanSubmoduleIndexFlags(worktreeRoot))) {
              return yield* createGitCommandError(
                "GitVcsDriver.removeWorktree.submodules",
                worktreeRoot,
                ["ls-files", "-v"],
                "A submodule in this worktree contains local changes or index flags that cannot be saved in a recovery snapshot. Commit, stash, or discard the submodule changes first.",
              );
            }
            return status;
          });
        /** Makes the checks below ahead of time, then says the worktree is about to go. */
        const announceDelete = Effect.gen(function* () {
          if (
            input.beforeDelete === undefined ||
            target.registration !== "registered" ||
            target.isMainCheckout ||
            !(yield* fileSystem
              .exists(path.join(target.resolvedPath, ".git"))
              .pipe(Effect.orElseSucceed(() => false)))
          ) {
            return;
          }
          const worktreeRoot = yield* resolveCheckoutTopLevel(
            "GitVcsDriver.removeWorktree.topLevel",
            target.resolvedPath,
          );
          if (input.saveSnapshot !== false) {
            const changes = yield* refuseUnsavableSubmodules(worktreeRoot);
            // Such as an unresolved merge, which no snapshot can hold.
            if (changes.trim().length > 0) {
              yield* captureCheckoutState(
                "GitVcsDriver.removeWorktree.canSave",
                worktreeRoot,
                "worktree-snapshot",
              );
            }
          }
          if (!input.force) {
            const status = yield* executeGit(
              "GitVcsDriver.removeWorktree.status",
              worktreeRoot,
              [...longPathArgs, "status", "--porcelain", "--ignore-submodules=none"],
              { timeoutMs: 15_000, maxOutputBytes: 16 * 1024 * 1024 },
            );
            if (status.stdout.trim().length > 0) {
              return yield* createGitCommandError(
                "GitVcsDriver.removeWorktree",
                input.cwd,
                ["worktree", "remove", target.resolvedPath],
                `fatal: '${target.resolvedPath}' contains modified or untracked files, use --force to delete it`,
              );
            }
            if (yield* hasCheckedOutSubmodules(worktreeRoot)) {
              return yield* createGitCommandError(
                "GitVcsDriver.removeWorktree",
                input.cwd,
                ["worktree", "remove", target.resolvedPath],
                "fatal: working trees containing submodules cannot be moved or removed",
              );
            }
          }
          yield* input.beforeDelete();
        });
        let packages: { present: boolean; roots: ReadonlyArray<PackageRoot> } = {
          present: false,
          roots: [],
        };
        if (input.requireCleanIncludingIgnored === true) {
          if (
            target.registration !== "registered" ||
            target.isMainCheckout ||
            target.lockReason !== null ||
            target.branch === null
          ) {
            return yield* createGitCommandError(
              "GitVcsDriver.removeWorktree.requireClean",
              input.cwd,
              ["worktree", "remove", target.resolvedPath],
              "Worktree is not an unlocked registered named-branch checkout.",
            );
          }
          const [leftovers, shipping] = yield* Effect.all(
            [
              inspectWorktreeLeftovers(target.resolvedPath),
              readBranchShipping(input.cwd, target.branch, createShippingBaseCache()),
            ],
            { concurrency: "unbounded" },
          );
          packages = {
            present: leftovers.packages,
            roots:
              leftovers.packages && input.storeForThread
                ? yield* Effect.promise(() =>
                    findPackageRoots(target.resolvedPath, leftovers.ignored),
                  )
                : [],
          };
          if (mustKeep(leftovers)) {
            return yield* createGitCommandError(
              "GitVcsDriver.removeWorktree.requireClean",
              input.cwd,
              ["worktree", "remove", target.resolvedPath],
              "Worktree has uncommitted, untracked, submodule, or ignored files.",
            );
          }
          if (yield* Effect.promise(() => holdsMount(target.resolvedPath))) {
            return yield* createGitCommandError(
              "GitVcsDriver.removeWorktree.requireClean",
              input.cwd,
              ["worktree", "remove", target.resolvedPath],
              "Another drive is mounted in the worktree.",
            );
          }
          const shipped =
            !shipping.unrelatedHistory &&
            shipping.count !== null &&
            (shipping.count === 0 || shipping.mergedByContent);
          if (!shipped) {
            return yield* createGitCommandError(
              "GitVcsDriver.removeWorktree.requireClean",
              input.cwd,
              ["worktree", "remove", target.resolvedPath],
              "Worktree branch has commits that are not merged into the default branch.",
            );
          }
        }

        if (input.beforeRemove !== undefined) {
          yield* input.beforeRemove();
        }

        // A stored worktree is checked again below, once its commit is pinned.
        // Git's own check before deleting does not look at ignored files, so
        // one saved during the checks above would be lost.
        if (input.requireCleanIncludingIgnored === true && !input.storeForThread) {
          const leftovers = yield* inspectWorktreeLeftovers(target.resolvedPath);
          if (mustKeep(leftovers)) {
            return yield* createGitCommandError(
              "GitVcsDriver.removeWorktree.requireClean",
              input.cwd,
              ["worktree", "remove", target.resolvedPath],
              "Worktree changed during verification.",
            );
          }
          yield* announceDelete;
          yield* removeIgnoredBeforeGit(leftovers);
        } else {
          yield* announceDelete;
        }

        if (input.storeForThread) {
          const owner = input.storeForThread;
          if (!input.requireCleanIncludingIgnored || target.branch !== owner.branch) {
            return yield* createGitCommandError(
              "GitVcsDriver.storeWorktree",
              input.cwd,
              [],
              "Worktree changed during verification.",
            );
          }
          // Worktrees from before Threadlines marked its own, or before marks named
          // the folder, have nothing to check the folder against. The default
          // folder holds only ours, and the thread names this path as its own,
          // so mark it now.
          const marker = yield* readWorktreeOriginMarker(target.resolvedPath);
          if (
            !marker?.folderIdentity &&
            (yield* isInDefaultWorktreesDir(yield* realPathOrSelf(target.resolvedPath)))
          ) {
            const madeAt = Number((yield* readFolderIdentity(target.resolvedPath))?.split(":")[2]);
            yield* writeWorktreeOriginMarker({
              worktreePath: target.resolvedPath,
              copyWorktreeInclude: marker?.copyWorktreeInclude ?? false,
              ...(marker
                ? { createdAt: marker.createdAt }
                : madeAt > 0
                  ? { createdAt: new Date(madeAt).toISOString() }
                  : {}),
            });
          }
          return yield* storedWorktrees.store(
            input.cwd,
            target.resolvedPath,
            owner,
            packages,
            Effect.fnUntraced(function* (deleting) {
              const now = yield* inspectWorktreeLeftovers(target.resolvedPath);
              // The record already says whether packages went.
              if (mustKeep(now) || now.packages !== packages.present) {
                return yield* createGitCommandError(
                  "GitVcsDriver.storeWorktree",
                  input.cwd,
                  [],
                  "Worktree changed during verification.",
                );
              }
              yield* deleting;
              yield* removeIgnoredBeforeGit(now);
              yield* removeWorktreeUnlocked({
                cwd: input.cwd,
                path: target.resolvedPath,
                force: false,
                unlock: false,
              });
            }),
          );
        }

        // Pre-authorize optional local branch deletion against the exact branch
        // name the caller requested and its verified shipped tip SHA.
        let verifiedBranchToDelete: {
          readonly branchName: string;
          readonly tipSha: string;
        } | null = null;
        if (
          input.deleteBranchName !== undefined &&
          !target.isMainCheckout &&
          target.branch !== null &&
          target.branch === input.deleteBranchName
        ) {
          const shipping = yield* readBranchShipping(
            input.cwd,
            target.branch,
            createShippingBaseCache(),
          );
          const gitCommonDir = yield* resolveGitCommonDir(input.cwd).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          const commonHeadBranch =
            gitCommonDir === null
              ? null
              : yield* executeGit(
                  "GitVcsDriver.removeWorktree.commonHead",
                  input.cwd,
                  ["--git-dir", gitCommonDir, "symbolic-ref", "--quiet", "--short", "HEAD"],
                  { timeoutMs: 5_000, allowNonZeroExit: true },
                ).pipe(
                  Effect.map((res) => (res.exitCode === 0 ? res.stdout.trim() || null : null)),
                  Effect.catch(() => Effect.succeed(null)),
                );
          const isCommonHead = commonHeadBranch !== null && commonHeadBranch === target.branch;
          const shipped =
            shipping.repoDefaultKnown &&
            !shipping.isDefaultBranch &&
            !isCommonHead &&
            !shipping.unrelatedHistory &&
            shipping.count !== null &&
            (shipping.count === 0 || shipping.mergedByContent);
          if (shipped && shipping.tipSha !== null) {
            verifiedBranchToDelete = {
              branchName: target.branch,
              tipSha: shipping.tipSha,
            };
          }
        }

        let removed = false;
        if (
          input.saveSnapshot !== false &&
          target.registration === "registered" &&
          !target.isMainCheckout
        ) {
          const dotGitExists = yield* fileSystem
            .exists(path.join(target.resolvedPath, ".git"))
            .pipe(Effect.catch(() => Effect.succeed(false)));
          if (dotGitExists) {
            const worktreeRoot = yield* resolveCheckoutTopLevel(
              "GitVcsDriver.removeWorktree.topLevel",
              target.resolvedPath,
            );
            const statusPorcelain = yield* refuseUnsavableSubmodules(worktreeRoot);

            // Fast path for clean, unlocked, named-branch worktrees with no
            // `--assume-unchanged` / `--skip-worktree` flags: avoid two full
            // scratch-index `git add -A` passes by removing without `--force`
            // first (Git refuses if an external write races in).
            if (target.lockReason === null && statusPorcelain.trim().length === 0) {
              const [branchResult, headResult, cleanIndexFlags] = yield* Effect.all([
                executeGit(
                  "GitVcsDriver.removeWorktree.fastPathBranch",
                  worktreeRoot,
                  ["symbolic-ref", "--quiet", "--short", "HEAD"],
                  { allowNonZeroExit: true, timeoutMs: 5_000 },
                ),
                executeGit(
                  "GitVcsDriver.removeWorktree.fastPathHead",
                  worktreeRoot,
                  ["rev-parse", "--verify", "--quiet", "HEAD"],
                  { allowNonZeroExit: true, timeoutMs: 5_000 },
                ),
                hasCleanIndexFlags(worktreeRoot),
              ]);
              const namedBranch =
                branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null;
              const hasHead = headResult.exitCode === 0 && headResult.stdout.trim().length > 0;
              const ignored = deletesFirst ? yield* listFirst(false) : [];
              if (namedBranch !== null && hasHead && cleanIndexFlags && ignored !== null) {
                yield* deleteBeforeGit(input.cwd, target.resolvedPath, ignored);
                const fastResult = yield* removeWorktreeUnlocked({
                  cwd: input.cwd,
                  path: target.resolvedPath,
                  force: false,
                  unlock: false,
                }).pipe(Effect.result);
                if (fastResult._tag === "Success") {
                  removed = true;
                } else {
                  const err = fastResult.failure;
                  if (!input.force) {
                    return yield* Effect.fail(err);
                  }
                  if (/submodules/iu.test(err.detail)) {
                    // Clean worktree with initialized submodules requiring `--force`:
                    // reverify cleanliness, submodule index flags, and named branch
                    // before applying explicit force.
                    const [recheckPorcelain, recheckFlags, recheckSubFlags, recheckBranch] =
                      yield* Effect.all([
                        assertNoDirtySubmodules(
                          "GitVcsDriver.removeWorktree.submodulesRecheck",
                          worktreeRoot,
                          "A submodule in this worktree contains local changes that cannot be saved in a recovery snapshot. Commit, stash, or discard the submodule changes first.",
                        ),
                        hasCleanIndexFlags(worktreeRoot),
                        hasCleanSubmoduleIndexFlags(worktreeRoot),
                        executeGit(
                          "GitVcsDriver.removeWorktree.submodulesRecheckBranch",
                          worktreeRoot,
                          ["symbolic-ref", "--quiet", "--short", "HEAD"],
                          { allowNonZeroExit: true, timeoutMs: 5_000 },
                        ),
                      ]);
                    if (!recheckSubFlags) {
                      return yield* createGitCommandError(
                        "GitVcsDriver.removeWorktree.submodules",
                        worktreeRoot,
                        ["ls-files", "-v"],
                        "A submodule in this worktree contains local changes or index flags that cannot be saved in a recovery snapshot. Commit, stash, or discard the submodule changes first.",
                      );
                    }
                    const stillNamedBranch =
                      recheckBranch.exitCode === 0 && recheckBranch.stdout.trim().length > 0;
                    if (recheckPorcelain.trim().length === 0 && recheckFlags && stillNamedBranch) {
                      yield* removeWorktreeUnlocked({
                        cwd: input.cwd,
                        path: target.resolvedPath,
                        force: true,
                        unlock: false,
                      });
                      removed = true;
                    }
                  } else if (
                    !/modified or untracked files|contains modified|use --force/iu.test(err.detail)
                  ) {
                    return yield* Effect.fail(err);
                  }
                  // Otherwise an external write raced in and dirtied the checkout:
                  // fall through to capture a recovery snapshot before force-removing.
                }
              }
            }

            if (!removed && input.requireCleanIncludingIgnored === true) {
              return yield* createGitCommandError(
                "GitVcsDriver.removeWorktree.requireClean",
                input.cwd,
                ["worktree", "remove", target.resolvedPath],
                "Worktree changed during verification and was skipped.",
              );
            }

            if (!removed) {
              // Listed before the snapshot, so it names nothing the snapshot hasn't seen.
              const deleteFirst = deletesFirst ? yield* listFirst(true) : null;
              const captured = yield* captureCheckoutState(
                "GitVcsDriver.removeWorktree.snapshot",
                worktreeRoot,
                "worktree-snapshot",
              );
              const needsSnapshot =
                captured.hasAnyChanges || (captured.branch === null && captured.headSha !== null);
              let createdSnapshot: { readonly refName: string; readonly commitSha: string } | null =
                null;
              if (needsSnapshot) {
                const origin = yield* readWorktreeOriginMarker(worktreeRoot);
                const saved = yield* createWorktreeSnapshotRefUnlocked(
                  "GitVcsDriver.removeWorktree.saveSnapshot",
                  input.cwd,
                  captured,
                  {
                    worktreePath: target.resolvedPath,
                    // Fail closed: only allow `.worktreeinclude` copy on restore if
                    // the original worktree explicitly allowed it.
                    copyWorktreeInclude: origin?.copyWorktreeInclude === true,
                  },
                );
                if (saved.created) {
                  createdSnapshot = { refName: saved.refName, commitSha: saved.commitSha };
                }
              }
              // Revalidate right before deletion so external writes racing with
              // snapshot capture are never lost on force-remove.
              const latest = yield* captureCheckoutState(
                "GitVcsDriver.removeWorktree.revalidate",
                worktreeRoot,
                "worktree-snapshot",
              );
              if (
                latest.headSha !== captured.headSha ||
                latest.indexTreeSha !== captured.indexTreeSha ||
                latest.workingTreeSha !== captured.workingTreeSha
              ) {
                if (createdSnapshot !== null) {
                  yield* rollbackWorktreeSnapshotRef(input.cwd, createdSnapshot);
                }
                return yield* createGitCommandError(
                  "GitVcsDriver.removeWorktree.changedDuringRemoval",
                  input.cwd,
                  ["worktree", "remove", target.resolvedPath],
                  "Worktree files changed while saving a recovery snapshot. Retry removal once edits finish.",
                );
              }
              const removalResult = yield* Effect.gen(function* () {
                if (deleteFirst !== null) {
                  yield* deleteBeforeGit(input.cwd, target.resolvedPath, deleteFirst);
                }
                yield* removeWorktreeUnlocked({
                  cwd: input.cwd,
                  path: target.resolvedPath,
                  force: input.force,
                  unlock: input.unlock,
                });
              }).pipe(Effect.result);
              if (removalResult._tag === "Failure") {
                if (createdSnapshot !== null) {
                  // Only roll back the newly created snapshot if we can prove the
                  // captured contents survived untouched on disk.
                  const stillRegistered =
                    (yield* readWorktreeRegistration(input.cwd, target.resolvedPath)) ===
                    "registered";
                  const stillHasDotGit = stillRegistered
                    ? yield* fileSystem
                        .exists(path.join(target.resolvedPath, ".git"))
                        .pipe(Effect.catch(() => Effect.succeed(false)))
                    : false;
                  if (stillRegistered && stillHasDotGit) {
                    const intact = yield* captureCheckoutState(
                      "GitVcsDriver.removeWorktree.verifyIntactAfterFailure",
                      worktreeRoot,
                      "worktree-snapshot",
                    ).pipe(
                      Effect.map(
                        (after) =>
                          after.headSha === captured.headSha &&
                          after.indexTreeSha === captured.indexTreeSha &&
                          after.workingTreeSha === captured.workingTreeSha,
                      ),
                      Effect.catch(() => Effect.succeed(false)),
                    );
                    if (intact) {
                      yield* rollbackWorktreeSnapshotRef(input.cwd, createdSnapshot);
                    }
                  }
                }
                return yield* Effect.fail(removalResult.failure);
              }
              removed = true;
            }
          }
        }

        if (!removed) {
          const deleteFirst = deletesFirst ? yield* listFirst(true) : null;
          if (deleteFirst !== null) {
            yield* deleteBeforeGit(input.cwd, target.resolvedPath, deleteFirst);
          }
          yield* removeWorktreeUnlocked({
            cwd: input.cwd,
            path: target.resolvedPath,
            force: input.force,
            unlock: input.unlock,
          });
        }

        if (verifiedBranchToDelete !== null) {
          const { branchName, tipSha } = verifiedBranchToDelete;
          const remainingListing = yield* executeGit(
            "GitVcsDriver.removeWorktree.verifyBranchUnused",
            input.cwd,
            ["worktree", "list", "--porcelain"],
            { timeoutMs: 5_000, allowNonZeroExit: true },
          ).pipe(Effect.catch(() => Effect.succeed(null)));
          const stillCheckedOut =
            remainingListing === null ||
            remainingListing.exitCode !== 0 ||
            parseWorktreeRegistrations(remainingListing.stdout, path.normalize).some(
              (entry) => entry.branch === branchName,
            );
          if (!stillCheckedOut) {
            const deletedRef = yield* executeGit(
              "GitVcsDriver.removeWorktree.deleteBranch",
              input.cwd,
              ["update-ref", "-d", `refs/heads/${branchName}`, tipSha],
              { timeoutMs: 10_000, allowNonZeroExit: true },
            ).pipe(Effect.catch(() => Effect.succeed(null)));
            if (deletedRef === null || deletedRef.exitCode !== 0) {
              yield* Effect.logWarning("could not delete shipped branch after worktree removal", {
                cwd: input.cwd,
                branchName,
                detail: deletedRef?.stderr.trim() ?? "git update-ref failed",
              });
            }
          }
        }
      }),
    );
  });

  /**
   * How `git worktree list` sees the checkout at `worktreePath`: a live
   * registration, a dead one git would prune (its `.git` link is gone), or
   * none at all. A listing that fails reads as "registered" so no caller
   * treats a checkout as gone on a hunch.
   */
  const readWorktreeRegistration = Effect.fn("readWorktreeRegistration")(function* (
    cwd: string,
    worktreePath: string,
  ) {
    const normalize = (value: string) => {
      const forwardSlashes = value.replace(/\\/g, "/").replace(/\/+$/, "");
      return globalThis.process.platform === "win32"
        ? forwardSlashes.toLowerCase()
        : forwardSlashes;
    };
    const result = yield* executeGit(
      "GitVcsDriver.readWorktreeRegistration",
      cwd,
      ["worktree", "list", "--porcelain"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    if (result === null || result.exitCode !== 0) {
      return "registered" as const;
    }
    // Git records the resolved path (macOS reports /var/... as
    // /private/var/...), so match the caller's spelling or its resolved form.
    // The folder itself may be gone; its parent still resolves.
    const resolvedTarget = path.join(
      yield* realPathOrSelf(path.dirname(worktreePath)),
      path.basename(worktreePath),
    );
    const targets = new Set([normalize(worktreePath), normalize(resolvedTarget)]);
    for (const registration of parseWorktreeRegistrations(result.stdout, path.normalize)) {
      if (!targets.has(normalize(registration.path))) {
        continue;
      }
      return registration.prunable ? ("prunable" as const) : ("registered" as const);
    }
    return "absent" as const;
  });

  const renameBranch: GitVcsDriver.GitVcsDriverShape["renameBranch"] = Effect.fn("renameBranch")(
    function* (input) {
      if (input.oldBranch === input.newBranch) {
        return { branch: input.newBranch };
      }
      const targetBranch = yield* resolveAvailableBranchName(input.cwd, input.newBranch);

      yield* executeGit(
        "GitVcsDriver.renameBranch",
        input.cwd,
        ["branch", "-m", "--", input.oldBranch, targetBranch],
        {
          timeoutMs: 10_000,
          fallbackErrorMessage: "git branch rename failed",
        },
      );

      return { branch: targetBranch };
    },
  );

  const switchRef: GitVcsDriver.GitVcsDriverShape["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.switchRef.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
          executeGit(
            "GitVcsDriver.switchRef.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackingBranch = remoteExists
        ? yield* executeGit(
            "GitVcsDriver.switchRef.localTrackingBranch",
            input.cwd,
            [
              ...WINDOWS_NO_LAZY_FETCH,
              "for-each-ref",
              "--format=%(refname:short)\t%(upstream:short)",
              "refs/heads",
            ],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(
            Effect.map((result) =>
              result.exitCode === 0
                ? parseTrackingBranchByUpstreamRef(result.stdout, input.refName)
                : null,
            ),
          )
        : null;

      const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(input.refName);
      const localTrackedBranchTargetExists =
        remoteExists && localTrackedBranchCandidate
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.exitCode === 0))
          : false;

      const checkoutArgs = localInputExists
        ? ["checkout", input.refName]
        : remoteExists && !localTrackingBranch && localTrackedBranchTargetExists
          ? ["checkout", input.refName]
          : remoteExists && !localTrackingBranch
            ? ["checkout", "--track", input.refName]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.refName];

      yield* executeGit("GitVcsDriver.switchRef.checkout", input.cwd, checkoutArgs, {
        timeoutMs: 10_000,
        fallbackErrorMessage: "git checkout failed",
      });

      const refName = yield* runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
        "branch",
        "--show-current",
      ]).pipe(Effect.map((stdout) => stdout.trim() || null));

      return { refName };
    },
  );

  const createRef: GitVcsDriver.GitVcsDriverShape["createRef"] = Effect.fn("createRef")(
    function* (input) {
      if (!(yield* hasHeadCommit(input.cwd))) {
        // Before the first commit there is nothing for a branch to point at.
        // The checkout can still move to the new name, and the first commit
        // then starts that branch.
        yield* executeGit(
          "GitVcsDriver.createRef.unborn",
          input.cwd,
          ["checkout", "-b", input.refName, "--"],
          { timeoutMs: 10_000, fallbackErrorMessage: "git branch create failed" },
        );
        return { refName: input.refName };
      }
      yield* executeGit("GitVcsDriver.createRef", input.cwd, ["branch", input.refName], {
        timeoutMs: 10_000,
        fallbackErrorMessage: "git branch create failed",
      });
      if (input.switchRef) {
        yield* switchRef({ cwd: input.cwd, refName: input.refName });
      }

      return { refName: input.refName };
    },
  );

  const createTag: GitVcsDriver.GitVcsDriverShape["createTag"] = Effect.fn("createTag")(
    function* (input) {
      const operation = "GitVcsDriver.createTag";
      const tagName = input.tagName.trim();
      const targetSha = input.targetSha.trim();
      const tagRefName = `refs/tags/${tagName}`;

      if (tagName.length === 0) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["tag", "--", tagName, targetSha],
          "Tag name is required.",
        );
      }

      const validRefName = yield* executeGit(
        `${operation}.validateName`,
        input.cwd,
        ["check-ref-format", tagRefName],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      if (!validRefName) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["check-ref-format", tagRefName],
          `Invalid tag name: ${tagName}`,
        );
      }

      const tagExists = yield* executeGit(
        `${operation}.tagExists`,
        input.cwd,
        ["show-ref", "--verify", "--quiet", tagRefName],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      if (tagExists) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["show-ref", "--verify", "--quiet", tagRefName],
          `Tag already exists: ${tagName}`,
        );
      }

      const targetExists = yield* executeGit(
        `${operation}.verifyTarget`,
        input.cwd,
        [...WINDOWS_NO_LAZY_FETCH, "cat-file", "-e", `${targetSha}^{commit}`],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      if (!targetExists) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["cat-file", "-e", `${targetSha}^{commit}`],
          `Target commit was not found: ${targetSha}`,
        );
      }

      yield* executeGit(operation, input.cwd, ["tag", "--", tagName, targetSha], {
        timeoutMs: 10_000,
        fallbackErrorMessage: "git tag create failed",
      });

      const resolvedTargetSha = yield* runGitStdout(`${operation}.resolveTarget`, input.cwd, [
        "rev-parse",
        `${tagRefName}^{commit}`,
      ]).pipe(Effect.map((stdout) => stdout.trim()));

      return { tagName, targetSha: resolvedTargetSha };
    },
  );

  const deleteBranch: GitVcsDriver.GitVcsDriverShape["deleteBranch"] = Effect.fn("deleteBranch")(
    function* (input) {
      const operation = "GitVcsDriver.deleteBranch";
      const branchName = input.branchName.trim();
      const branchRefName = `refs/heads/${branchName}`;

      if (branchName.length === 0) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["branch", "--delete", "--", branchName],
          "Branch name is required.",
        );
      }

      const validRefName = yield* executeGit(
        `${operation}.validateName`,
        input.cwd,
        ["check-ref-format", branchRefName],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      if (!validRefName) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["check-ref-format", branchRefName],
          `Invalid branch name: ${branchName}`,
        );
      }

      const details = yield* statusDetails(input.cwd);
      if (!details.isRepo) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["branch", "--delete", "--", branchName],
          "Not a git repository.",
        );
      }
      if (details.branch === branchName) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["branch", "--delete", "--", branchName],
          `Cannot delete the checked out branch: ${branchName}`,
        );
      }

      const exists = yield* branchExists(input.cwd, branchName);
      if (!exists) {
        return yield* createGitCommandError(
          operation,
          input.cwd,
          ["show-ref", "--verify", "--quiet", branchRefName],
          `Branch was not found: ${branchName}`,
        );
      }

      yield* executeGit(operation, input.cwd, ["branch", "--delete", "--", branchName], {
        timeoutMs: 10_000,
        fallbackErrorMessage: "git branch delete failed",
      });

      return { branchName };
    },
  );

  const mergeRef: GitVcsDriver.GitVcsDriverShape["mergeRef"] = Effect.fn("mergeRef")(
    function* (input) {
      const details = yield* statusDetails(input.cwd);
      if (!details.isRepo) {
        return yield* createGitCommandError(
          "GitVcsDriver.mergeRef",
          input.cwd,
          ["merge", "--no-edit", input.refName],
          "Not a git repository.",
        );
      }
      if (!details.branch) {
        return yield* createGitCommandError(
          "GitVcsDriver.mergeRef",
          input.cwd,
          ["merge", "--no-edit", input.refName],
          "Cannot merge into a detached HEAD.",
        );
      }
      if (details.hasWorkingTreeChanges) {
        return yield* createGitCommandError(
          "GitVcsDriver.mergeRef",
          input.cwd,
          ["merge", "--no-edit", input.refName],
          "Commit or stash changes before merging.",
        );
      }

      yield* executeGit("GitVcsDriver.mergeRef", input.cwd, ["merge", "--no-edit", input.refName], {
        timeoutMs: 60_000,
        fallbackErrorMessage: "git merge failed",
      });

      return { refName: details.branch };
    },
  );

  const initRepo: GitVcsDriver.GitVcsDriverShape["initRepo"] = (input) =>
    executeGit("GitVcsDriver.initRepo", input.cwd, ["init"], {
      timeoutMs: 10_000,
      fallbackErrorMessage: "git init failed",
    }).pipe(Effect.asVoid);

  const listLocalBranchNames: GitVcsDriver.GitVcsDriverShape["listLocalBranchNames"] = (cwd) =>
    runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--no-column",
      "--format=%(refname:short)",
    ]).pipe(
      Effect.map((stdout) =>
        stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      ),
    );

  const listWorktreeSnapshots: GitVcsDriver.GitVcsDriverShape["listWorktreeSnapshots"] = Effect.fn(
    "listWorktreeSnapshots",
  )(function* (input) {
    const snapshots = yield* listWorktreeSnapshotsParsed(input.cwd);
    return { snapshots: snapshots.map(toPublicWorktreeSnapshot) };
  });

  const deleteWorktreeSnapshot: GitVcsDriver.GitVcsDriverShape["deleteWorktreeSnapshot"] =
    Effect.fn("deleteWorktreeSnapshot")(function* (input) {
      yield* withGitMutationPermitForCwd(
        input.cwd,
        Effect.gen(function* () {
          const verified = yield* readVerifiedWorktreeSnapshot(
            "GitVcsDriver.deleteWorktreeSnapshot",
            input.cwd,
            input.refName,
          );
          yield* executeGit(
            "GitVcsDriver.deleteWorktreeSnapshot.deleteRef",
            input.cwd,
            ["update-ref", "-d", verified.refName, verified.commitSha],
            { timeoutMs: 10_000 },
          );
          const gitCommonDir = yield* resolveGitCommonDir(input.cwd).pipe(
            Effect.catch(() => Effect.succeed(null)),
          );
          if (gitCommonDir !== null) {
            yield* deleteLocalWorktreeSnapshotMeta(gitCommonDir, verified.commitSha);
          }
        }),
      );
    });

  const restoreWorktreeSnapshot: GitVcsDriver.GitVcsDriverShape["restoreWorktreeSnapshot"] =
    Effect.fn("restoreWorktreeSnapshot")(function* (input) {
      const repoRoot = yield* resolveCheckoutTopLevel(
        "GitVcsDriver.restoreWorktreeSnapshot.root",
        input.cwd,
      );
      return yield* withGitMutationPermitForCwd(
        repoRoot,
        Effect.gen(function* () {
          const verified = yield* readVerifiedWorktreeSnapshot(
            "GitVcsDriver.restoreWorktreeSnapshot",
            repoRoot,
            input.refName,
          );
          const settings = yield* readServerSettings();
          const resolvedProjectId = yield* projectResolver.resolveProjectId({
            explicitProjectId: input.projectId,
            cwd: input.cwd,
            resolveMainCheckoutPath: (cwd) =>
              resolveMainWorktreePath(cwd).pipe(Effect.catch(() => Effect.succeed(null))),
          });
          const effectiveBranchPrefix = resolveEffectiveSourceControlSettings(
            settings,
            resolvedProjectId,
          ).branchPrefix;
          const activeWorktreesDir = resolveActiveWorktreesDir(
            worktreesDir,
            settings.worktreesDirectory,
          );
          const hasChangesToRestore = verified.hasWorkingTreeChanges || verified.hasStagedChanges;
          if (hasChangesToRestore && verified.workingTreeSha === null) {
            return yield* createGitCommandError(
              "GitVcsDriver.restoreWorktreeSnapshot",
              repoRoot,
              ["rev-parse", verified.refName],
              "Recovery snapshot is missing its saved tree object.",
            );
          }

          // Only prune dead registrations if one actually blocks the target
          // branch or target path of this restore, so unrelated unmounted
          // worktrees are left untouched.
          const rawListing = yield* executeGit(
            "GitVcsDriver.restoreWorktreeSnapshot.listWorktrees",
            repoRoot,
            ["worktree", "list", "--porcelain"],
            { timeoutMs: 10_000 },
          );
          const registrations = parseWorktreeRegistrations(rawListing.stdout, path.normalize);
          const explicitPath = input.path?.trim() || null;
          const desiredPathForPruneCheck =
            explicitPath !== null
              ? path.resolve(repoRoot, explicitPath)
              : verified.trustedLocalProvenance
                ? verified.worktreePath
                : null;
          const desiredRealPathForPruneCheck =
            desiredPathForPruneCheck === null
              ? null
              : path.join(
                  yield* realPathOrSelf(path.dirname(desiredPathForPruneCheck)),
                  path.basename(desiredPathForPruneCheck),
                );
          const desiredBranchForPruneCheck = input.branch?.trim() || verified.branch;
          const hasBlockingPrunableRegistration = registrations.some(
            (entry) =>
              entry.prunable &&
              ((desiredBranchForPruneCheck !== null &&
                entry.branch === desiredBranchForPruneCheck) ||
                (desiredPathForPruneCheck !== null &&
                  (areFilesystemPathsEqual(entry.path, desiredPathForPruneCheck) ||
                    (desiredRealPathForPruneCheck !== null &&
                      areFilesystemPathsEqual(entry.path, desiredRealPathForPruneCheck))))),
          );
          let liveRegistrations = registrations.filter((entry) => !entry.prunable);
          if (hasBlockingPrunableRegistration) {
            yield* executeGit(
              "GitVcsDriver.restoreWorktreeSnapshot.prune",
              repoRoot,
              ["worktree", "prune"],
              { timeoutMs: 10_000, allowNonZeroExit: true },
            );
            const liveListing = yield* executeGit(
              "GitVcsDriver.restoreWorktreeSnapshot.liveWorktrees",
              repoRoot,
              ["worktree", "list", "--porcelain"],
              { timeoutMs: 10_000 },
            );
            liveRegistrations = parseWorktreeRegistrations(
              liveListing.stdout,
              path.normalize,
            ).filter((entry) => !entry.prunable);
          }
          const existingBranches = yield* listLocalBranchNames(repoRoot);
          const checkedOutBranches = new Set(
            liveRegistrations
              .map((entry) => entry.branch)
              .filter((branch): branch is string => branch !== null),
          );

          let targetBranch: string;
          let createNewBranch = false;
          let isUnbornRestore = false;

          if (verified.headSha === null) {
            isUnbornRestore = true;
            const desired = input.branch?.trim() || verified.branch || "restored-worktree";
            const branchTaken = existingBranches.some(
              (name) => name.toLowerCase() === desired.toLowerCase(),
            );
            targetBranch = branchTaken
              ? resolveAutoFeatureBranchName(
                  existingBranches,
                  `${desired}-restored`,
                  effectiveBranchPrefix,
                )
              : desired;
            createNewBranch = true;
          } else {
            const baseCommit = yield* resolveCommit(repoRoot, verified.headSha);
            if (baseCommit === null) {
              return yield* createGitCommandError(
                "GitVcsDriver.restoreWorktreeSnapshot.baseCommit",
                repoRoot,
                ["rev-parse", verified.headSha],
                "The base commit for this recovery snapshot is no longer in the repository.",
              );
            }
            const explicitBranch = input.branch?.trim() || null;
            if (explicitBranch !== null) {
              const exists = existingBranches.includes(explicitBranch);
              if (exists) {
                const branchTip = yield* resolveCommit(repoRoot, `refs/heads/${explicitBranch}`);
                if (
                  branchTip?.toLowerCase() !== verified.headSha.toLowerCase() ||
                  checkedOutBranches.has(explicitBranch)
                ) {
                  return yield* createGitCommandError(
                    "GitVcsDriver.restoreWorktreeSnapshot.branch",
                    repoRoot,
                    ["worktree", "add"],
                    `Branch '${explicitBranch}' already exists on another commit or checkout.`,
                  );
                }
                targetBranch = explicitBranch;
                createNewBranch = false;
              } else {
                targetBranch = explicitBranch;
                createNewBranch = true;
              }
            } else if (verified.branch !== null) {
              const exists = existingBranches.includes(verified.branch);
              if (!exists) {
                targetBranch = verified.branch;
                createNewBranch = true;
              } else {
                const branchTip = yield* resolveCommit(repoRoot, `refs/heads/${verified.branch}`);
                if (
                  branchTip?.toLowerCase() === verified.headSha.toLowerCase() &&
                  !checkedOutBranches.has(verified.branch)
                ) {
                  targetBranch = verified.branch;
                  createNewBranch = false;
                } else {
                  targetBranch = resolveAutoFeatureBranchName(
                    existingBranches,
                    `${verified.branch}-restored`,
                    effectiveBranchPrefix,
                  );
                  createNewBranch = true;
                }
              }
            } else {
              targetBranch = resolveAutoFeatureBranchName(
                existingBranches,
                `restored-${verified.headSha.slice(0, 7)}`,
                effectiveBranchPrefix,
              );
              createNewBranch = true;
            }
          }

          const isPathOccupied = (candidate: string) =>
            Effect.gen(function* () {
              const existsOnDisk = yield* fileSystem
                .exists(candidate)
                .pipe(Effect.catch(() => Effect.succeed(true)));
              if (existsOnDisk) {
                return true;
              }
              return liveRegistrations.some((entry) =>
                areFilesystemPathsEqual(entry.path, candidate),
              );
            });

          let targetPath: string;
          if (explicitPath !== null) {
            const resolvedExplicit = path.resolve(repoRoot, explicitPath);
            if (yield* isPathOccupied(resolvedExplicit)) {
              return yield* createGitCommandError(
                "GitVcsDriver.restoreWorktreeSnapshot.path",
                repoRoot,
                ["worktree", "add"],
                `Target path '${resolvedExplicit}' already exists.`,
              );
            }
            targetPath = resolvedExplicit;
          } else if (
            verified.trustedLocalProvenance &&
            !(yield* isPathOccupied(verified.worktreePath))
          ) {
            targetPath = verified.worktreePath;
          } else {
            const repoName = path.basename(repoRoot);
            targetPath = path.join(
              activeWorktreesDir,
              repoName,
              `${worktreeFolderNameForBranch(targetBranch)}-${randomUUID().slice(0, 6)}`,
            );
          }

          const rollbackCreatedRestore = () =>
            Effect.gen(function* () {
              yield* executeGit(
                "GitVcsDriver.restoreWorktreeSnapshot.rollbackWorktree",
                repoRoot,
                [...longPathArgs, "worktree", "remove", "--force", targetPath],
                { allowNonZeroExit: true, timeoutMs: 15_000 },
              ).pipe(Effect.catch(() => Effect.void));
              if (createNewBranch) {
                yield* executeGit(
                  "GitVcsDriver.restoreWorktreeSnapshot.rollbackBranch",
                  repoRoot,
                  ["branch", "-D", targetBranch],
                  { allowNonZeroExit: true, timeoutMs: 10_000 },
                ).pipe(Effect.catch(() => Effect.void));
              }
            });

          const warnings: string[] = [];
          if (isUnbornRestore) {
            yield* fileSystem
              .makeDirectory(path.dirname(targetPath), { recursive: true })
              .pipe(Effect.catch(() => Effect.void));
            yield* executeGit(
              "GitVcsDriver.restoreWorktreeSnapshot.addOrphan",
              repoRoot,
              ["worktree", "add", "--orphan", "-b", targetBranch, targetPath],
              {
                env: { LC_ALL: "C" },
                timeoutMs: WORKTREE_CREATE_TIMEOUT_MS,
                fallbackErrorMessage: "git worktree add --orphan failed",
              },
            );
          } else {
            const created = yield* createWorktree({
              cwd: repoRoot,
              ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
              refName: createNewBranch ? verified.headSha! : targetBranch,
              ...(createNewBranch ? { newRefName: targetBranch } : {}),
              path: targetPath,
              copyWorktreeInclude: false,
            });
            if (created.warnings) {
              warnings.push(...created.warnings);
            }
          }

          const restoreBody = Effect.gen(function* () {
            const createdCommonDir = yield* resolveGitCommonDir(targetPath).pipe(
              Effect.catch(() => Effect.succeed(null)),
            );
            yield* writeWorktreeOriginMarker({
              worktreePath: targetPath,
              copyWorktreeInclude: verified.copyWorktreeInclude,
              gitCommonDir: createdCommonDir,
            });

            if (hasChangesToRestore && verified.workingTreeSha !== null) {
              yield* applyTreeAndIndexToCleanCheckout({
                operation: "GitVcsDriver.restoreWorktreeSnapshot",
                checkoutArgs: longPathArgs,
                targetRoot: targetPath,
                hasHead: !isUnbornRestore,
                workingTreeSha: verified.workingTreeSha,
                indexTreeSha: verified.indexTreeSha,
              });
            }

            if (verified.copyWorktreeInclude) {
              const includeResult = yield* copyWorktreeIncludeIntoWorktree(repoRoot, targetPath);
              warnings.push(...includeResult.warnings);
            }
          });

          yield* restoreBody.pipe(Effect.tapError(() => rollbackCreatedRestore()));

          let snapshotDeleted = false;
          if (input.deleteSnapshot !== false) {
            const deleted = yield* executeGit(
              "GitVcsDriver.restoreWorktreeSnapshot.deleteRef",
              repoRoot,
              ["update-ref", "-d", verified.refName, verified.commitSha],
              { allowNonZeroExit: true, timeoutMs: 10_000 },
            );
            snapshotDeleted = deleted.exitCode === 0;
            if (snapshotDeleted) {
              const gitCommonDir = yield* resolveGitCommonDir(repoRoot).pipe(
                Effect.catch(() => Effect.succeed(null)),
              );
              if (gitCommonDir !== null) {
                yield* deleteLocalWorktreeSnapshotMeta(gitCommonDir, verified.commitSha);
              }
            }
          }

          return {
            worktree: {
              path: targetPath,
              refName: targetBranch,
            },
            restoredChanges: hasChangesToRestore,
            snapshotDeleted,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }),
      );
    });

  const handoffCheckout: GitVcsDriver.GitVcsDriverShape["handoffCheckout"] = Effect.fn(
    "handoffCheckout",
  )(function* (input) {
    const [sourceRoot, projectRoot] = yield* Effect.all([
      resolveCheckoutTopLevel("GitVcsDriver.handoffCheckout.sourceRoot", input.cwd),
      resolveCheckoutTopLevel("GitVcsDriver.handoffCheckout.projectRoot", input.projectCwd),
    ]);
    const [sourceCommonDir, projectCommonDir, mainWorktreePath] = yield* Effect.all([
      resolveGitCommonDir(sourceRoot),
      resolveGitCommonDir(projectRoot),
      resolveMainWorktreePath(projectRoot),
    ]);
    const [realSourceRoot, realProjectRoot, realSourceCommon, realProjectCommon, realMainPath] =
      yield* Effect.all([
        realPathOrSelf(sourceRoot),
        realPathOrSelf(projectRoot),
        realPathOrSelf(sourceCommonDir),
        realPathOrSelf(projectCommonDir),
        mainWorktreePath === null ? Effect.succeed(null) : realPathOrSelf(mainWorktreePath),
      ]);

    if (!areFilesystemPathsEqual(realSourceCommon, realProjectCommon)) {
      return yield* createGitCommandError(
        "GitVcsDriver.handoffCheckout.repo",
        sourceRoot,
        ["rev-parse", "--git-common-dir"],
        "Source and target checkouts do not belong to the same Git repository.",
      );
    }
    if (realMainPath !== null && !areFilesystemPathsEqual(realProjectRoot, realMainPath)) {
      return yield* createGitCommandError(
        "GitVcsDriver.handoffCheckout.projectRoot",
        projectRoot,
        ["worktree", "list"],
        "Project path does not point to the repository's main local checkout.",
      );
    }
    const sourceIsMain = areFilesystemPathsEqual(realSourceRoot, realProjectRoot);
    if (input.direction === "local-to-worktree" && !sourceIsMain) {
      return yield* createGitCommandError(
        "GitVcsDriver.handoffCheckout.direction",
        sourceRoot,
        ["worktree", "list"],
        "Source checkout must be the local checkout when moving changes to a new worktree.",
      );
    }
    if (input.direction === "worktree-to-local" && sourceIsMain) {
      return yield* createGitCommandError(
        "GitVcsDriver.handoffCheckout.direction",
        sourceRoot,
        ["worktree", "list"],
        "Source checkout must be a linked worktree when applying changes to local.",
      );
    }

    // Both checkouts share one common dir: acquire its canonical permit once.
    return yield* withGitMutationPermitForCommonDir(
      projectCommonDir,
      Effect.gen(function* () {
        yield* assertNoDirtySubmodules(
          "GitVcsDriver.handoffCheckout.submodules",
          sourceRoot,
          "A submodule contains local changes. Commit, stash, or discard submodule changes before handing off.",
          [],
        );
        const captured = yield* captureCheckoutState(
          "GitVcsDriver.handoffCheckout.capture",
          sourceRoot,
          "handoff",
        );
        const settings = yield* readServerSettings();
        const resolvedProjectId = yield* projectResolver.resolveProjectId({
          explicitProjectId: input.projectId,
          cwd: input.cwd,
          projectCwd: input.projectCwd,
          resolveMainCheckoutPath: (cwd) =>
            resolveMainWorktreePath(cwd).pipe(Effect.catch(() => Effect.succeed(null))),
        });
        const effectiveBranchPrefix = resolveEffectiveSourceControlSettings(
          settings,
          resolvedProjectId,
        ).branchPrefix;
        const warnings: string[] = [];

        if (input.direction === "local-to-worktree") {
          if (captured.headSha === null) {
            return yield* createGitCommandError(
              "GitVcsDriver.handoffCheckout.unborn",
              sourceRoot,
              ["rev-parse", "HEAD"],
              "Create an initial commit before moving local changes to a worktree.",
            );
          }

          const existingBranches = yield* listLocalBranchNames(projectRoot);
          let targetBranch: string;
          const requestedBranch = input.branchName?.trim() || null;
          if (requestedBranch !== null) {
            const validCheck = yield* executeGit(
              "GitVcsDriver.handoffCheckout.checkBranch",
              projectRoot,
              ["check-ref-format", "--branch", requestedBranch],
              { allowNonZeroExit: true, timeoutMs: 5_000 },
            );
            if (validCheck.exitCode !== 0) {
              return yield* createGitCommandError(
                "GitVcsDriver.handoffCheckout.checkBranch",
                projectRoot,
                ["check-ref-format", "--branch", requestedBranch],
                `Branch name '${requestedBranch}' is not a valid Git branch name.`,
              );
            }
            if (existingBranches.includes(requestedBranch)) {
              return yield* createGitCommandError(
                "GitVcsDriver.handoffCheckout.branchExists",
                projectRoot,
                ["branch"],
                `Branch '${requestedBranch}' already exists.`,
              );
            }
            targetBranch = requestedBranch;
          } else {
            targetBranch = resolveAutoFeatureBranchName(
              existingBranches,
              "worktree",
              effectiveBranchPrefix,
            );
          }

          const created = yield* createWorktree({
            cwd: projectRoot,
            ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
            refName: captured.headSha,
            newRefName: targetBranch,
            path: null,
            copyWorktreeInclude: false,
          });
          if (created.warnings) {
            warnings.push(...created.warnings);
          }
          const newWorktreePath = created.worktree.path;

          const rollbackNewWorktree = () =>
            Effect.gen(function* () {
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.rollbackWorktree",
                projectRoot,
                ["worktree", "remove", "--force", newWorktreePath],
                { allowNonZeroExit: true, timeoutMs: 15_000 },
              ).pipe(Effect.catch(() => Effect.void));
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.rollbackBranch",
                projectRoot,
                ["branch", "-D", targetBranch],
                { allowNonZeroExit: true, timeoutMs: 10_000 },
              ).pipe(Effect.catch(() => Effect.void));
            });

          yield* Effect.gen(function* () {
            if (captured.hasAnyChanges) {
              yield* applyTreeAndIndexToCleanCheckout({
                operation: "GitVcsDriver.handoffCheckout.localToWorktree",
                targetRoot: newWorktreePath,
                hasHead: true,
                workingTreeSha: captured.workingTreeSha,
                indexTreeSha: captured.hasStagedChanges ? captured.indexTreeSha : null,
              });
              const destVerify = yield* captureCheckoutState(
                "GitVcsDriver.handoffCheckout.verifyDestination",
                newWorktreePath,
                "handoff",
              );
              if (
                destVerify.workingTreeSha !== captured.workingTreeSha ||
                destVerify.indexTreeSha !== captured.indexTreeSha
              ) {
                return yield* createGitCommandError(
                  "GitVcsDriver.handoffCheckout.verifyDestination",
                  newWorktreePath,
                  ["write-tree"],
                  "Transferred changes in the new worktree did not match the source checkout.",
                );
              }
            }
            yield* writeWorktreeOriginMarker({
              worktreePath: newWorktreePath,
              copyWorktreeInclude: true,
              gitCommonDir: projectCommonDir,
            });
            const includeResult = yield* copyWorktreeIncludeIntoWorktree(
              projectRoot,
              newWorktreePath,
            );
            warnings.push(...includeResult.warnings);
          }).pipe(Effect.tapError(() => rollbackNewWorktree()));

          let snapshotRef: string | null = null;
          if (input.mode === "move" && captured.hasAnyChanges) {
            snapshotRef = (yield* createWorktreeSnapshotRefUnlocked(
              "GitVcsDriver.handoffCheckout.safetySnapshot",
              projectRoot,
              captured,
              {
                worktreePath: sourceRoot,
                copyWorktreeInclude: true,
              },
            )).refName;
            const cleanResult = yield* cleanTransferredSourceChanges(
              "GitVcsDriver.handoffCheckout.cleanLocal",
              sourceRoot,
              captured,
            );
            if (cleanResult.warning !== null) {
              warnings.push(cleanResult.warning);
            }
          }

          return {
            targetPath: newWorktreePath,
            targetBranch,
            transferredFileCount: captured.changedFileCount,
            snapshotRef,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }

        // Direction: worktree-to-local
        if (!captured.hasAnyChanges) {
          return yield* createGitCommandError(
            "GitVcsDriver.handoffCheckout.noChanges",
            sourceRoot,
            ["status"],
            "This worktree has no uncommitted changes to apply to local.",
          );
        }

        const localPorcelain = yield* assertNoDirtySubmodules(
          "GitVcsDriver.handoffCheckout.localStatus",
          projectRoot,
          "A submodule in the local checkout contains local changes. Commit, stash, or discard those changes first.",
          [],
        );
        const localHasChanges = localPorcelain
          .split(/\r?\n/gu)
          .some((line) => line.trim().length > 0 && !line.startsWith("#"));
        if (localHasChanges) {
          return yield* createGitCommandError(
            "GitVcsDriver.handoffCheckout.dirtyLocal",
            projectRoot,
            ["status"],
            "Local checkout has uncommitted changes. Commit, stash, or discard changes in local before applying worktree changes.",
          );
        }

        const [localHeadResult, localBranchResult] = yield* Effect.all([
          executeGit(
            "GitVcsDriver.handoffCheckout.localHead",
            projectRoot,
            ["rev-parse", "--verify", "--quiet", "HEAD"],
            { allowNonZeroExit: true, timeoutMs: 10_000 },
          ),
          executeGit(
            "GitVcsDriver.handoffCheckout.localBranch",
            projectRoot,
            ["symbolic-ref", "--quiet", "--short", "HEAD"],
            { allowNonZeroExit: true, timeoutMs: 10_000 },
          ),
        ]);
        const localHeadSha =
          localHeadResult.exitCode === 0 ? localHeadResult.stdout.trim() || null : null;
        const localBranch =
          localBranchResult.exitCode === 0 ? localBranchResult.stdout.trim() || null : null;

        if (localHeadSha !== null && captured.headSha === localHeadSha) {
          yield* applyTreeAndIndexToCleanCheckout({
            operation: "GitVcsDriver.handoffCheckout.worktreeToLocalSameHead",
            targetRoot: projectRoot,
            hasHead: true,
            workingTreeSha: captured.workingTreeSha,
            indexTreeSha: captured.hasStagedChanges ? captured.indexTreeSha : null,
          });
        } else {
          const unstagedPaths = yield* diffTreePaths(
            "GitVcsDriver.handoffCheckout.unstagedPaths",
            sourceRoot,
            captured.indexTreeSha,
            captured.workingTreeSha,
          );
          const stagedSet = new Set(captured.indexChangedPaths);
          const hasMixedPaths = unstagedPaths.some((relPath) => stagedSet.has(relPath));
          if (hasMixedPaths) {
            return yield* createGitCommandError(
              "GitVcsDriver.handoffCheckout.mixedStaging",
              sourceRoot,
              ["diff"],
              "This worktree has partially staged files that differ from the working tree while local is on a different commit. Stage or unstage those changes first, then apply to local.",
            );
          }

          const tempPatchDir = yield* fileSystem
            .makeTempDirectory({ prefix: "threadlines-handoff-" })
            .pipe(
              Effect.mapError((cause) =>
                createGitCommandError(
                  "GitVcsDriver.handoffCheckout.tempDir",
                  projectRoot,
                  ["diff"],
                  "Could not create a temporary directory for patch transfer.",
                  cause,
                ),
              ),
            );
          const indexPatchPath =
            captured.indexChangedPaths.length > 0 ? path.join(tempPatchDir, "index.patch") : null;
          const worktreePatchPath =
            unstagedPaths.length > 0 ? path.join(tempPatchDir, "worktree.patch") : null;

          const cleanupPatchFiles = fileSystem
            .remove(tempPatchDir, { recursive: true, force: true })
            .pipe(Effect.ignore);

          yield* Effect.gen(function* () {
            if (indexPatchPath !== null) {
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.diffIndex",
                sourceRoot,
                [
                  "diff",
                  "--binary",
                  "--full-index",
                  "--no-ext-diff",
                  "--no-color",
                  `--output=${indexPatchPath}`,
                  captured.headTreeSha,
                  captured.indexTreeSha,
                ],
                { timeoutMs: 30_000 },
              );
            }
            if (worktreePatchPath !== null) {
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.diffWorktree",
                sourceRoot,
                [
                  "diff",
                  "--binary",
                  "--full-index",
                  "--no-ext-diff",
                  "--no-color",
                  `--output=${worktreePatchPath}`,
                  captured.indexTreeSha,
                  captured.workingTreeSha,
                ],
                { timeoutMs: 30_000 },
              );
            }

            // Dry-run check BOTH disjoint patches before mutating Local.
            if (indexPatchPath !== null) {
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.checkIndexPatch",
                projectRoot,
                ["apply", "--check", "--index", "--binary", indexPatchPath],
                {
                  timeoutMs: 30_000,
                  fallbackErrorMessage:
                    "Staged worktree changes do not apply cleanly to the local checkout's current branch.",
                },
              );
            }
            if (worktreePatchPath !== null) {
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.checkWorktreePatch",
                projectRoot,
                ["apply", "--check", "--binary", worktreePatchPath],
                {
                  timeoutMs: 30_000,
                  fallbackErrorMessage:
                    "Worktree changes do not apply cleanly to the local checkout's current branch.",
                },
              );
            }

            if (indexPatchPath !== null) {
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.applyIndexPatch",
                projectRoot,
                ["apply", "--index", "--binary", indexPatchPath],
                { timeoutMs: 30_000 },
              );
            }
            if (worktreePatchPath !== null) {
              yield* executeGit(
                "GitVcsDriver.handoffCheckout.applyWorktreePatch",
                projectRoot,
                ["apply", "--binary", worktreePatchPath],
                { timeoutMs: 30_000 },
              );
            }
          }).pipe(Effect.ensuring(cleanupPatchFiles));
        }

        let snapshotRef: string | null = null;
        if (input.mode === "move") {
          const origin = yield* readWorktreeOriginMarker(sourceRoot);
          snapshotRef = (yield* createWorktreeSnapshotRefUnlocked(
            "GitVcsDriver.handoffCheckout.safetySnapshot",
            projectRoot,
            captured,
            {
              worktreePath: sourceRoot,
              copyWorktreeInclude: origin?.copyWorktreeInclude === true,
            },
          )).refName;
          const cleanResult = yield* cleanTransferredSourceChanges(
            "GitVcsDriver.handoffCheckout.cleanWorktree",
            sourceRoot,
            captured,
          );
          if (cleanResult.warning !== null) {
            warnings.push(cleanResult.warning);
          }
        }

        return {
          targetPath: projectRoot,
          targetBranch: localBranch,
          transferredFileCount: captured.changedFileCount,
          snapshotRef,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }),
    );
  });

  const withListRefsInvalidation = <A, E, R>(
    cwd: string,
    effect: Effect.Effect<A, E, R>,
    remoteChanged?: "branches" | "all",
  ): Effect.Effect<A, E, R> =>
    effect.pipe(Effect.ensuring(invalidateRefCaches(cwd, remoteChanged)));

  return GitVcsDriver.GitVcsDriver.of({
    execute: (input) =>
      input.args[0] === "push" || input.args[0] === "pull"
        ? withListRefsInvalidation(
            input.cwd,
            execute(input),
            input.args[0] === "push" ? "all" : "branches",
          )
        : execute(input),
    status,
    statusDetails,
    statusDetailsLocal,
    resolveBaseBranchName,
    statusDetailsRemote,
    prepareCommitContext,
    previewCommitContext,
    commit: (cwd, subject, body, options) =>
      withListRefsInvalidation(cwd, commit(cwd, subject, body, options)),
    pushCurrentBranch: (cwd, fallbackBranch, options) =>
      withListRefsInvalidation(cwd, pushCurrentBranch(cwd, fallbackBranch, options), "branches"),
    isPushTargetingDefaultBranch,
    inspectForcePush,
    pullCurrentBranch: (input) =>
      withListRefsInvalidation(input.cwd, pullCurrentBranch(input), "branches"),
    listStashes,
    createStash,
    applyStash,
    dropStash,
    readRangeContext,
    readConfigValue,
    readConfigSnapshot,
    listRefs,
    branchExists: hasLocalBranch,
    listWorktrees,
    findWorktreeByBranch,
    listWorktreeStatuses,
    commitGraph,
    commitDetails,
    workingTreeDiff,
    discardChanges,
    stageChanges,
    unstageChanges,
    createWorktree: (input) => withListRefsInvalidation(input.cwd, createWorktree(input)),
    resolveFreshWorktreeBase,
    resolveFreshWorktreeBaseCommit,
    resolveCommitSha,
    invalidateListRefsCache: invalidateRefCaches,
    prefetchWorktreeBase,
    fetchPullRequestBranch: (input) =>
      withListRefsInvalidation(input.cwd, fetchPullRequestBranch(input)),
    ensureRemote: (input) => withListRefsInvalidation(input.cwd, ensureRemote(input)),
    resolvePrimaryRemoteName,
    fetchRemoteBranch: (input) => withListRefsInvalidation(input.cwd, fetchRemoteBranch(input)),
    fetchRemoteTrackingBranch: (input) =>
      withListRefsInvalidation(input.cwd, fetchRemoteTrackingBranch(input)),
    setBranchUpstream: (input) => withListRefsInvalidation(input.cwd, setBranchUpstream(input)),
    removeWorktree: (input) => withListRefsInvalidation(input.cwd, removeWorktree(input)),
    isWorktreeCleanIncludingIgnored,
    readCleanWorktree,
    readIgnoredPaths,
    withWorktreeMutationPermit: withGitMutationPermitForCwd,
    releaseUnusedStoredWorktrees: storedWorktrees.releaseUnused,
    storedWorktreeOwner: storedWorktrees.owner,
    readUntrustedRepository,
    restoreStoredWorktree: (input) =>
      withListRefsInvalidation(
        input.cwd,
        withGitMutationPermitForCwd(
          input.cwd,
          storedWorktrees.restore(input, (record, recreateBranch) =>
            createWorktree({
              cwd: input.cwd,
              path: input.path,
              copyWorktreeInclude: record.copyWorktreeInclude,
              refName: recreateBranch ? record.sha : record.branch,
              ...(recreateBranch ? { newRefName: record.branch } : {}),
            }),
          ),
        ),
      ),

    listWorktreeSnapshots,
    restoreWorktreeSnapshot: (input) =>
      withListRefsInvalidation(input.cwd, restoreWorktreeSnapshot(input)),
    deleteWorktreeSnapshot,
    handoffCheckout: (input) => withListRefsInvalidation(input.projectCwd, handoffCheckout(input)),
    renameBranch: (input) => withListRefsInvalidation(input.cwd, renameBranch(input)),
    createRef: (input) => withListRefsInvalidation(input.cwd, createRef(input)),
    createTag,
    deleteBranch: (input) => withListRefsInvalidation(input.cwd, deleteBranch(input)),
    switchRef: (input) => withListRefsInvalidation(input.cwd, switchRef(input)),
    mergeRef: (input) => withListRefsInvalidation(input.cwd, mergeRef(input)),
    initRepo: (input) => withListRefsInvalidation(input.cwd, initRepo(input)),
    listLocalBranchNames,
  });
});
