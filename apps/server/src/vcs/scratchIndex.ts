import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import {
  captureGitConfigFingerprint,
  gitConfigFingerprintStillHolds,
  type GitConfigFingerprint,
} from "./gitConfigFingerprint.ts";
import { removeWithWindowsRetry, renameWithWindowsRetry } from "../atomicWrite.ts";

/**
 * Private index files Threadlines stages into, by way of `GIT_INDEX_FILE`.
 *
 * Checkpoints, commit previews and working-tree diffs build their trees in a
 * scratch index inside the git common dir so they never touch the user's
 * staging area. The files are our own bookkeeping rather than repository
 * activity, so the status watcher has to recognize and ignore them; both sides
 * go through this module so the names cannot drift apart.
 */
const SCRATCH_INDEX_PURPOSES = [
  "checkpoint",
  "preview",
  "working-tree-diff",
  "commit",
  "worktree-snapshot",
  "handoff",
] as const;

export type ScratchIndexPurpose = (typeof SCRATCH_INDEX_PURPOSES)[number];

/**
 * Prefix of the last scratch index a checkout built, kept in the checkout's
 * own git dir (each linked worktree has one) so the next one starts warm. The
 * rest of the name fingerprints the rules it was built under.
 */
export const SCRATCH_INDEX_CACHE_PREFIX = "t3-scratch-index-cache-";

/** A fresh, unique file name for one scratch index. */
export const scratchIndexFileName = (purpose: ScratchIndexPurpose): string =>
  `t3-${purpose}-index-${randomUUID()}`;

/** True for a scratch index file name, a checkout's cached one, or its `.lock`. */
export const isScratchIndexFileName = (fileName: string): boolean =>
  fileName.startsWith(SCRATCH_INDEX_CACHE_PREFIX) ||
  SCRATCH_INDEX_PURPOSES.some((purpose) => fileName.startsWith(`t3-${purpose}-index-`));

/** Runs git in the checkout with `env`, failing on a non-zero exit unless allowed. */
export type ScratchIndexGit<GitError> = (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  options?: {
    readonly maxOutputBytes?: number;
    readonly stdin?: string;
    readonly allowNonZeroExit?: boolean;
  },
) => Effect.Effect<
  { readonly stdout: string; readonly stdoutTruncated?: boolean; readonly exitCode?: number },
  GitError
>;

const TRUNCATED_GIT_OUTPUT = Symbol("truncated-git-output");

/** Output that must be complete to be used; a cut-off listing could leave out a rule. */
const completeOutput = (result: { readonly stdout: string; readonly stdoutTruncated?: boolean }) =>
  result.stdoutTruncated === true
    ? Effect.fail(TRUNCATED_GIT_OUTPUT)
    : Effect.succeed(result.stdout);

// On Windows, probing hundreds of missing files costs less than starting Git.
export const attributeProbeMode = (folderCount: number, platform = process.platform) =>
  folderCount <= (platform === "win32" ? 1_024 : 2_000) ? "direct" : "check_ignore";

const normalizeCacheDirKey = (dir: string): string => {
  const slashes = dir.replaceAll("\\", "/");
  const trimmed =
    slashes.length > 1 && !/^[A-Za-z]:\/$/u.test(slashes) ? slashes.replace(/\/+$/u, "") : slashes;
  return /^[A-Za-z]:\//u.test(trimmed)
    ? `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`
    : trimmed;
};

export const checkoutPathKey = (dir: string) =>
  dir.startsWith("/") && !dir.startsWith("//")
    ? dir.replace(/\/+$/u, "") || "/"
    : normalizeFilesystemPathForComparison(
        dir
          .replaceAll("\\", "/")
          .replace(/^\/\/\?\/UNC\//iu, "//")
          .replace(/^\/\/\?\//u, ""),
      );

// Worktree creation and checkpoints use different driver instances.
interface CheckoutProvenance {
  readonly head: string;
  readonly treeId: string;
  readonly indexPath: string;
  readonly indexDigest: string;
  cacheReady?: boolean;
  indexRefreshed?: boolean;
  readonly fingerprint: string;
  readonly createdAt: number;
}
const freshCheckouts = new Map<string, CheckoutProvenance>();
const MAX_FRESH_CHECKOUTS = 64;
const FRESH_CHECKOUT_MS = 10 * 60_000;

type SeedRejectReason =
  | "index_unavailable"
  | "checkout_mismatch"
  | "config_or_attributes"
  | "copy_failed"
  | "preflight_failed"
  | "tree_mismatch"
  | "gitlink"
  | "index_flags"
  | "status_failed"
  | "dirty_checkout"
  | "rules_mismatch";

const errorDetailText = (error: unknown): string => {
  if (typeof error !== "object" || error === null) {
    return "";
  }
  if ("detail" in error && typeof error.detail === "string") {
    return error.detail.toLowerCase();
  }
  if ("message" in error && typeof error.message === "string") {
    return error.message.toLowerCase();
  }
  return "";
};

const isGitTimeoutError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  if (
    "_tag" in error &&
    (error._tag === "VcsProcessTimeoutError" || error._tag === "ProcessTimeoutError")
  ) {
    return true;
  }
  return /\btimed out\b/u.test(errorDetailText(error));
};

const isWorkspaceStagingError = (error: unknown): boolean => {
  const detail = errorDetailText(error);
  return detail.includes("unable to index file") || detail.includes("adding files failed");
};

/**
 * Falls back to `fallback` on local filesystem, truncated output, or non-timeout
 * git failures, while propagating git timeouts so slow checkouts fail once
 * instead of stacking multiple 30 s timeouts.
 */
const recoverNonTimeout = <A, GitError, R, Fallback>(
  effect: Effect.Effect<A, GitError | PlatformError.PlatformError | typeof TRUNCATED_GIT_OUTPUT, R>,
  fallback: Fallback,
): Effect.Effect<A | Fallback, GitError, R> =>
  effect.pipe(
    Effect.catch((error) => {
      if (error === TRUNCATED_GIT_OUTPUT || PlatformError.isPlatformError(error)) {
        return Effect.succeed(fallback);
      }
      return isGitTimeoutError(error) ? Effect.fail(error) : Effect.succeed(fallback);
    }),
  );

/** One line of git output, without its line ending; paths keep their own spaces. */
const withoutLineEnding = (line: string) => line.replace(/\r?\n$/, "");

interface CheckoutDirs {
  readonly toplevel: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly showPrefix: string;
  readonly treeId: string | null;
}

export interface ScratchIndexInput<A, E, R, GitError> {
  readonly cwd: string;
  readonly purpose: ScratchIndexPurpose;
  /** What the index starts as: a tree-ish such as `HEAD` or a commit, or null for empty. */
  readonly tree: string | null;
  /** Environment for every git command; `GIT_INDEX_FILE` is added to it. */
  readonly env?: NodeJS.ProcessEnv;
  readonly git: ScratchIndexGit<GitError>;
  /**
   * Stage the checkout's changes (`git add -A -- .` from `cwd`) before `use`.
   * Run from the checkout's top, the index may then start from the last one
   * as it is, files never committed included, so git re-reads only the files
   * that changed since.
   */
  readonly stageCheckout?: boolean;
  /** Pre-resolved checkout directories and tree OID to avoid a duplicate `git rev-parse`. */
  readonly precomputedDirs?: CheckoutDirs;
  /**
   * True when `tree` is guaranteed to be current `HEAD` (so `git status`
   * against a verified HEAD-parity scratch index can check clean/dirty and list
   * untracked files in one call).
   */
  readonly treeIsHead?: boolean;
  /**
   * Optional clean-tree fast path invoked instead of `git add -A` + `use` when
   * a verified warm scratch index proves the working tree matches `treeId`
   * cleanly (or matches a previously verified staged tree cleanly). Must be
   * side-effect-free on the worktree so it can be retried cold if conversion
   * rules changed mid-flight.
   */
  readonly onCleanTree?: (treeOid: string, env: NodeJS.ProcessEnv) => Effect.Effect<A, E, R>;
  /**
   * Optional extractor returning the staged tree OID written by `use` (for
   * example `git write-tree`). When provided alongside `onCleanTree` on a
   * whole-checkout capture, the verified scratch-index digest remembers that
   * tree OID so unchanged dirty working trees can reuse it via `onCleanTree`.
   */
  readonly extractStagedTreeOid?: (value: A) => string | undefined;
  /** Works in the scratch index, through the environment that selects it. */
  readonly use: (env: NodeJS.ProcessEnv) => Effect.Effect<A, E, R>;
}

export interface WarmScratchIndexInput<GitError> {
  readonly cwd: string;
  readonly tree: string | null;
  readonly treeIsHead?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly git: ScratchIndexGit<GitError>;
  readonly precomputedDirs?: ScratchIndexInput<void, never, never, GitError>["precomputedDirs"];
}

/** File listings of very large checkouts; past this the cache is not used. */
const LISTING_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Settings that change the blob git makes from a file's bytes, or the path it files it under. */
const CONVERSION_SETTING =
  /^(filter\..+|core\.(autocrlf|eol|safecrlf|attributesfile|checkroundtripencoding|symlinks|filemode|ignorecase|precomposeunicode))$/;

type ConfigEntry = readonly [key: string, value: string | undefined];

/** `git config -z --list` output as ordered pairs; a bare key has no value. */
const parseConfigList = (stdout: string): ReadonlyArray<ConfigEntry> =>
  stdout
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return newline === -1
        ? ([entry, undefined] as const)
        : ([entry.slice(0, newline), entry.slice(newline + 1)] as const);
    });

/** A git boolean as git reads it, or undefined for a value git would reject. */
const parseGitBool = (value: string | undefined): boolean | undefined => {
  if (value === undefined) {
    return true;
  }
  const normalized = value.trim().toLowerCase();
  if (["true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "no", "off", ""].includes(normalized)) {
    return false;
  }
  const integer = /^[-+]?(\d+)[kmg]?$/.exec(normalized);
  return integer ? Number(integer[1]) !== 0 : undefined;
};

const lastValue = (settings: ReadonlyArray<ConfigEntry>, key: string) =>
  settings.findLast(([entryKey]) => entryKey === key);

/**
 * Settings under which a cached index is not equivalent to a fresh one.
 * `ignoreStat` marks entries assume-unchanged and `trustctime`/`checkStat`
 * compare less of the stat data, so git would not re-read an edited file a
 * fresh index re-reads. `attr.tree` (or `GIT_ATTR_SOURCE`) takes attributes
 * from a tree that moves without any file changing.
 */
const cacheUnsafe = (settings: ReadonlyArray<ConfigEntry>, env: NodeJS.ProcessEnv) => {
  const ignoreStat = lastValue(settings, "core.ignorestat");
  const trustCtime = lastValue(settings, "core.trustctime");
  const checkStat = lastValue(settings, "core.checkstat");
  return (
    (ignoreStat !== undefined && parseGitBool(ignoreStat[1]) !== false) ||
    (trustCtime !== undefined && parseGitBool(trustCtime[1]) !== true) ||
    (checkStat !== undefined && checkStat[1]?.trim().toLowerCase() !== "default") ||
    lastValue(settings, "attr.tree") !== undefined ||
    Boolean(env.GIT_ATTR_SOURCE ?? process.env.GIT_ATTR_SOURCE)
  );
};

/** Every folder holding one of `files` (repository-relative), and the folders above it. */
const foldersOf = (files: Iterable<string>): ReadonlyArray<string> => {
  const parentOf = (entry: string) => {
    const trimmed = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    return trimmed.includes("/") ? trimmed.slice(0, trimmed.lastIndexOf("/")) : "";
  };
  const folders = new Set<string>([""]);
  for (const file of files) {
    let folder = parentOf(file);
    while (folder.length > 0 && !folders.has(folder)) {
      folders.add(folder);
      folder = parentOf(folder);
    }
  }
  return [...folders].toSorted();
};

const splitNul = (stdout: string) => stdout.split("\0").filter((entry) => entry.length > 0);

/**
 * Extracts repository-relative untracked paths from
 * `git status --porcelain=v1 -z --untracked-files=all --ignored=no`.
 */
const parseStatusPorcelainUntracked = (stdout: string): ReadonlyArray<string> => {
  const entries = stdout.split("\0");
  const untracked: Array<string> = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || entry.length < 4) {
      continue;
    }
    const xy = entry.slice(0, 2);
    if (xy === "??") {
      untracked.push(entry.slice(3).replace(/\/$/, ""));
    } else if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      index += 1;
    }
  }
  return untracked;
};

const MAX_FAST_CHECK_IGNORE_PATHS = 256;

/**
 * Parses `git status --porcelain=v2 -z` output against a seeded scratch index
 * to confirm that every entry in the scratch index is already unchanged in the
 * working tree (`Y === "."`), contains no untracked, unmerged, deleted, renamed,
 * copied, typechanged, or gitlink (`160000` / submodule) entries, and collects
 * all staged additions (`A.`) so ignore/attribute rules can still be verified.
 *
 * Rejecting gitlinks (`sub !== "N..."` or mode `160000`) guarantees that if a
 * nested repository's `.git` directory was deleted while keeping its files, the
 * cached gitlink tree is never reused and a cold `git add -A` stages the files.
 */
const parseStatusV2ForUnchangedStagedIndex = (
  stdout: string,
):
  | { readonly reusable: true; readonly addedPaths: ReadonlyArray<string> }
  | { readonly reusable: false } => {
  const entries = stdout.split("\0");
  const addedPaths: Array<string> = [];
  for (const entry of entries) {
    if (!entry) {
      continue;
    }
    if (!entry.startsWith("1 ")) {
      return { reusable: false };
    }
    let spaceIndex = 1;
    const fields: Array<string> = [];
    for (let field = 0; field < 7; field += 1) {
      const nextSpace = entry.indexOf(" ", spaceIndex + 1);
      if (nextSpace === -1) {
        return { reusable: false };
      }
      fields.push(entry.slice(spaceIndex + 1, nextSpace));
      spaceIndex = nextSpace;
    }
    const [xy, sub, mH, mI, mW] = fields;
    if (
      xy === undefined ||
      xy.length !== 2 ||
      xy[1] !== "." ||
      sub !== "N..." ||
      mH === "160000" ||
      mI === "160000" ||
      mW === "160000"
    ) {
      return { reusable: false };
    }
    const filePath = entry.slice(spaceIndex + 1).replace(/\/$/, "");
    if (filePath.length === 0) {
      return { reusable: false };
    }
    if (xy[0] === "A") {
      addedPaths.push(filePath);
      continue;
    }
    if (xy[0] !== "M") {
      return { reusable: false };
    }
  }
  if (hasUndecodablePath(addedPaths)) {
    return { reusable: false };
  }
  return { reusable: true, addedPaths };
};

const gitIndexSeedConfigEligible = (settings: ReadonlyArray<ConfigEntry>): boolean => {
  const enabled = (key: string) => {
    const entry = lastValue(settings, key);
    return entry !== undefined && parseGitBool(entry[1]) !== false;
  };
  return (
    !enabled("core.sparsecheckout") &&
    !enabled("core.splitindex") &&
    !enabled("feature.manyfiles") &&
    !enabled("index.skiphash") &&
    !enabled("core.fsmonitor") &&
    !enabled("core.untrackedcache")
  );
};

/** Only ordinary stage-zero entries qualify. With -v Git marks hidden paths with a non-H flag. */
const parseStageZeroIndexEntries = (
  stdout: string,
  verbose = false,
): ReadonlyArray<IndexEntry> | null => {
  const raw = splitNul(stdout);
  const parsed: Array<IndexEntry> = [];
  for (const entry of raw) {
    const tab = entry.indexOf("\t");
    if (tab < 0) {
      return null;
    }
    if (verbose && !entry.startsWith("H ")) return null;
    const fields = entry.slice(verbose ? 2 : 0, tab).split(" ");
    if (fields[2] !== "0") {
      return null;
    }
    parsed.push({ mode: fields[0] ?? "", oid: fields[1] ?? "", path: entry.slice(tab + 1) });
  }
  return parsed;
};

/** The mode git records a symbolic link under. */
const SYMLINK_MODE = "120000";

/** Paths for git's `-z --stdin`. */
const joinNul = (paths: ReadonlyArray<string>) => paths.map((entry) => `${entry}\0`).join("");

/** How git compares paths under `core.ignorecase`: ASCII letters only. */
const foldAsciiCase = (file: string) => file.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * The attribute sources git consults for the files a scratch index can stage,
 * gathered once per operation. Their contents are read by `fingerprintRules`.
 */
interface RuleSources {
  readonly version: string;
  /** Candidate attributes files, present or not. */
  readonly attributeFiles: ReadonlyArray<string>;
  /**
   * The tree's own `.gitattributes` blobs by path. Git reads these when the
   * checkout's copy is missing.
   */
  readonly indexedAttributes: ReadonlyMap<string, string>;
  /** Every entry the tree holds, repository-relative. */
  readonly treeEntries: ReadonlyArray<IndexEntry>;
  /**
   * Every file in the checkout that is neither ignored nor in the tree,
   * repository-relative, a nested repository by its folder.
   */
  readonly untrackedFiles: ReadonlyArray<string>;
}

/** A file as git's index or a tree records it: its mode, its object and its path. */
interface IndexEntry {
  readonly mode: string;
  readonly oid: string;
  readonly path: string;
}

/** `<mode> <type-or-oid> <oid-or-stage>\t<path>`, as `ls-tree -z` and `ls-files -s -z` print. */
const parseEntries = (stdout: string, oidField: 1 | 2): ReadonlyArray<IndexEntry> =>
  splitNul(stdout).map((entry) => {
    const tab = entry.indexOf("\t");
    const fields = entry.slice(0, tab).split(" ");
    return { mode: fields[0] ?? "", oid: fields[oidField] ?? "", path: entry.slice(tab + 1) };
  });

/** A path git printed in bytes that are not UTF-8: decoded, it may equal another one. */
const hasUndecodablePath = (paths: Iterable<string>) => {
  for (const file of paths) {
    if (file.includes("\uFFFD")) {
      return true;
    }
  }
  return false;
};

/** The rules a cache is built under, and how git compares paths under them. */
interface Rules {
  readonly fingerprint: string;
  readonly ignoreCase: boolean;
  /** Sparse checkout: `add -A` leaves files outside the cone alone. */
  readonly sparse: boolean;
}

/**
 * Builds scratch indexes that start warm.
 *
 * A scratch index loaded with a plain `git read-tree` has no stat data, so a
 * following `git add -A` reads and hashes every file in the checkout (most
 * of a second in a mid-size repository, on every checkpoint). Instead, each
 * scratch index starts as a hard link to the checkout's cached one, and
 * `read-tree -m -i` loads the tree over it: entries the tree still matches
 * keep their stat data, so git re-reads only files that changed. (`-i` skips
 * the merge's check that dropped entries still match the checkout, which
 * refuses as soon as a file that differed from the tree was edited again.)
 * Git replaces an index by renaming a new file over it, so the link never
 * changes the cache, and it carries the cache's exact modification time,
 * which git compares file times against to catch edits made in the instant
 * the index was written.
 *
 * A checkpoint stages the whole checkout (`stageCheckout` from its top), so
 * its index need not start as the tree: it starts as the cache as it is, and
 * `add -A` re-reads only what changed, files never committed included
 * (`read-tree` drops those, so every checkpoint read them all again). The
 * cache is first brought in line with the tree and the ignore rules, so the
 * result is the tree a cold build stages; see `stageOverCache`. A path git
 * prints in bytes that are not UTF-8 takes the cold path, and a sparse
 * checkout loads the tree over the cache as other purposes do.
 *
 * Stat data says nothing about how git turns bytes into a blob, so a cache
 * only serves the rules it was built under. Its name fingerprints the git
 * version, the conversion settings, and every attributes file git reads for
 * the files it can stage (the tree's files and every file not ignored):
 * `.gitattributes` in each of their folders, ignored or not, or the tree's
 * copy where the checkout has none; `info/attributes`; and the global and
 * system files. The rules are read again after the work; if they changed
 * meanwhile, the work is redone cold and nothing is cached. Like git's own
 * index, the cache assumes a clean filter's output depends only on the file
 * and the settings, not on edits to the filter program itself. Anything
 * unexpected falls back to the cold path, so the index always ends up
 * identical to a cold one.
 */
export const makeScratchIndexes = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitVersionCache = new Map<string, string>();
  const gitGlobalAttrCache = new Map<string, string>();
  const gitSystemAttrCache = new Map<string, string>();
  const gitExecPathCache = new Map<string, ReadonlyArray<string>>();
  // Git tree OIDs are immutable content hashes, so caching parsed `ls-tree -r`
  // entries and their relative folder set per tree OID avoids re-running
  // `ls-tree` and recomputing folder paths on every turn while HEAD stays put.
  interface CachedTreeEntries {
    readonly entries: ReadonlyArray<IndexEntry>;
    readonly folders: ReadonlyArray<string>;
  }
  const MAX_TREE_ENTRIES_CACHE = 16;
  const treeEntriesCache = new Map<string, CachedTreeEntries>();
  const getCachedTreeEntries = (cacheKey: string): CachedTreeEntries | undefined => {
    const cached = treeEntriesCache.get(cacheKey);
    if (cached !== undefined) {
      treeEntriesCache.delete(cacheKey);
      treeEntriesCache.set(cacheKey, cached);
    }
    return cached;
  };
  const setCachedTreeEntries = (
    cacheKey: string,
    entries: ReadonlyArray<IndexEntry>,
  ): CachedTreeEntries => {
    const value: CachedTreeEntries = {
      entries,
      folders: foldersOf(entries.map((entry) => entry.path)),
    };
    if (treeEntriesCache.has(cacheKey)) {
      treeEntriesCache.delete(cacheKey);
    } else if (treeEntriesCache.size >= MAX_TREE_ENTRIES_CACHE) {
      const oldestKey = treeEntriesCache.keys().next().value;
      if (oldestKey !== undefined) {
        treeEntriesCache.delete(oldestKey);
      }
    }
    treeEntriesCache.set(cacheKey, value);
    return value;
  };
  // Verified clean HEAD-parity scratch index digests keyed by
  // `(gitDir, treeId, fileSize, trailing 32 bytes)` read from our private
  // hardlinked index file after `fileSystem.link`. Every Git index ends with a
  // cryptographic checksum (20-byte SHA-1 or 32-byte SHA-256) of its entire
  // contents, so neither concurrent renames nor OS inode reuse / coarse mtimes
  // can match an unverified or dirty index. Skips redundant `git ls-files -s -z`
  // on repeated clean turns in the same checkout.
  const MAX_VERIFIED_HEAD_PARITY_DIGESTS = 32;
  const verifiedHeadParityDigests = new Set<string>();
  interface VerifiedStagedIndexEntry {
    addedPaths?: ReadonlyArray<string>;
    readonly stagedTreeOid: string;
    readonly rulesFingerprint: string;
  }
  const MAX_VERIFIED_STAGED_INDEX_ENTRIES = 32;
  const verifiedStagedIndexEntries = new Map<string, VerifiedStagedIndexEntry>();
  const readIndexDigest = (gitDir: string, indexPath: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(indexPath, { flag: "r" });
        const info = yield* file.stat;
        const size = BigInt(info.size);
        if (size < 32n) {
          return null;
        }
        const tailOption = yield* file.readAlloc(32, { position: size - 32n });
        if (Option.isNone(tailOption) || tailOption.value.byteLength !== 32) {
          return null;
        }
        // Git writes an all-zero trailing checksum under `index.skipHash=true`
        // (including via `feature.manyFiles=true`). Reject zero checksums so
        // equal-sized indexes with different contents can never collide.
        if (tailOption.value.subarray(12).every((byte) => byte === 0)) {
          return null;
        }
        const tailHex = Buffer.from(tailOption.value).toString("hex");
        return `${checkoutPathKey(gitDir)}\0${size}:${tailHex}`;
      }),
    ).pipe(Effect.orElseSucceed(() => null));
  const getVerifiedStagedIndexEntry = (
    digest: string | null,
    treeId: string,
  ): VerifiedStagedIndexEntry | undefined => {
    if (digest === null) {
      return undefined;
    }
    const key = `${digest}\0${treeId}`;
    const entry = verifiedStagedIndexEntries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    verifiedStagedIndexEntries.delete(key);
    verifiedStagedIndexEntries.set(key, entry);
    return entry;
  };
  const rememberVerifiedStagedIndexEntry = (
    digest: string | null,
    treeId: string,
    entry: VerifiedStagedIndexEntry,
  ): void => {
    if (digest === null) {
      return;
    }
    // A verified HEAD index can stage later edits directly after status.
    if (entry.stagedTreeOid === treeId) {
      rememberVerifiedHeadParityDigest(digest, treeId);
      return;
    }
    const key = `${digest}\0${treeId}`;
    if (verifiedStagedIndexEntries.has(key)) {
      verifiedStagedIndexEntries.delete(key);
    } else if (verifiedStagedIndexEntries.size >= MAX_VERIFIED_STAGED_INDEX_ENTRIES) {
      const oldestKey = verifiedStagedIndexEntries.keys().next().value;
      if (oldestKey !== undefined) {
        verifiedStagedIndexEntries.delete(oldestKey);
      }
    }
    verifiedStagedIndexEntries.set(key, entry);
  };
  const isVerifiedHeadParityDigest = (digest: string | null, treeId: string): boolean => {
    if (digest === null) {
      return false;
    }
    const key = `${digest}\0${treeId}`;
    if (!verifiedHeadParityDigests.has(key)) {
      return false;
    }
    verifiedHeadParityDigests.delete(key);
    verifiedHeadParityDigests.add(key);
    return true;
  };
  const rememberVerifiedHeadParityDigest = (digest: string | null, treeId: string): void => {
    if (digest === null) {
      return;
    }
    const key = `${digest}\0${treeId}`;
    if (verifiedHeadParityDigests.has(key)) {
      verifiedHeadParityDigests.delete(key);
    } else if (verifiedHeadParityDigests.size >= MAX_VERIFIED_HEAD_PARITY_DIGESTS) {
      const oldestKey = verifiedHeadParityDigests.values().next().value;
      if (oldestKey !== undefined) {
        verifiedHeadParityDigests.delete(oldestKey);
      }
    }
    verifiedHeadParityDigests.add(key);
  };
  interface WarmBuild {
    readonly treeId: string;
    readonly done: Deferred.Deferred<void>;
    readonly cancel: Deferred.Deferred<void>;
  }
  const inFlightWarmByGitDir = new Map<string, WarmBuild>();
  // If a cold capture discovered new folders, include untracked paths before
  // the next build so their attributes are covered from the start.
  const needsUntrackedListing = new Set<string>();
  const foregroundStages = new Map<string, number>();
  // Cold Windows builds can take over five seconds after a checkout.
  const WARM_JOIN_TIMEOUT = Duration.seconds(15);

  const binaryCacheKey = (env: NodeJS.ProcessEnv): string =>
    `${env.PATH ?? process.env.PATH ?? ""}\0${env.GIT_EXEC_PATH ?? process.env.GIT_EXEC_PATH ?? ""}`;

  const configCache = new Map<string, { fingerprint: GitConfigFingerprint; stdout: string }>();
  // Watch absent default files too. --show-origin only lists files that
  // contributed a value, so its output alone cannot prove a cache hit.
  const readCheckpointConfig = <E>(git: ScratchIndexGit<E>, env: NodeJS.ProcessEnv, root: string) =>
    Effect.gen(function* () {
      const live = () => git(["config", "-z", "--list"], env);
      const effective = { ...process.env, ...env };
      const hit = configCache.get(root);
      if (hit && (yield* gitConfigFingerprintStillHolds(hit.fingerprint, effective))) {
        return { stdout: hit.stdout };
      }
      configCache.delete(root);
      const fingerprint = yield* captureGitConfigFingerprint(root, effective, "scratch");
      if (!fingerprint) return yield* live();
      const result = yield* recoverNonTimeout(
        git(["config", "--show-origin", "--includes", "-z", "--list"], env).pipe(
          Effect.flatMap(completeOutput),
        ),
        null,
      );
      if (!result || !result.endsWith("\0") || result.includes("\ufffd")) return yield* live();
      const fields = result.slice(0, -1).split("\0");
      const files = new Set(fingerprint.targets.map((target) => path.resolve(target.filePath)));
      const entries: string[] = [];
      for (let i = 0; i < fields.length; i += 2) {
        const origin = fields[i]!;
        const entry = fields[i + 1];
        if (
          !origin.startsWith("file:") ||
          !files.has(path.resolve(root, origin.slice(5))) ||
          !entry ||
          /^include(if)?\./i.test(entry)
        )
          return yield* live();
        // Do not keep unrelated config (including remote credentials).
        if (/^(core|filter|index|attr|feature)\./.test(entry)) entries.push(entry);
      }
      if (!(yield* gitConfigFingerprintStillHolds(fingerprint, { ...process.env, ...env })))
        return yield* live();
      const stdout = entries.join("\0") + "\0";
      if (configCache.size >= 16) configCache.delete(configCache.keys().next().value!);
      configCache.set(root, { fingerprint, stdout });
      return { stdout };
    });

  const globalAttrCacheKey = (
    env: NodeJS.ProcessEnv,
    configuredAttributesFile: string | undefined,
  ): string =>
    `${binaryCacheKey(env)}\0${env.HOME ?? process.env.HOME ?? ""}\0${env.USERPROFILE ?? process.env.USERPROFILE ?? ""}\0${env.XDG_CONFIG_HOME ?? process.env.XDG_CONFIG_HOME ?? ""}\0${env.GIT_CONFIG_GLOBAL ?? process.env.GIT_CONFIG_GLOBAL ?? ""}\0${configuredAttributesFile ?? ""}`;

  const systemAttrCacheKey = (env: NodeJS.ProcessEnv): string =>
    `${binaryCacheKey(env)}\0${env.GIT_ATTR_NOSYSTEM ?? process.env.GIT_ATTR_NOSYSTEM ?? ""}\0${env.GIT_CONFIG_NOSYSTEM ?? process.env.GIT_CONFIG_NOSYSTEM ?? ""}\0${env.GIT_CONFIG_SYSTEM ?? process.env.GIT_CONFIG_SYSTEM ?? ""}`;

  const readAttributeFile = (file: string) =>
    fileSystem
      .readFile(file)
      .pipe(
        Effect.catch((error) =>
          error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
        ),
      );
  const attributeHash = (bytes: Uint8Array | null) =>
    bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
  const hashFile = (file: string) => readAttributeFile(file).pipe(Effect.map(attributeHash));

  // Paths this process allocated whose removal still failed after retries (for
  // example, a Windows antivirus scanner holding the file past 180 ms). Retried
  // opportunistically on subsequent scratch-index cleanups.
  const MAX_PENDING_CLEANUP_PATHS = 64;
  const pendingCleanupPaths = new Set<string>();
  const trackPendingCleanup = (targetPath: string) => {
    if (pendingCleanupPaths.has(targetPath)) {
      return;
    }
    if (pendingCleanupPaths.size >= MAX_PENDING_CLEANUP_PATHS) {
      const oldest = pendingCleanupPaths.values().next().value;
      if (oldest !== undefined) {
        pendingCleanupPaths.delete(oldest);
      }
    }
    pendingCleanupPaths.add(targetPath);
  };
  const removePathWithTracking = (targetPath: string) =>
    removeWithWindowsRetry(fileSystem, targetPath, { force: true }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          pendingCleanupPaths.delete(targetPath);
        }),
      ),
      Effect.catch(() =>
        Effect.sync(() => {
          trackPendingCleanup(targetPath);
        }),
      ),
    );
  const removeIndexFiles = (targetPath: string) =>
    Effect.all([removePathWithTracking(targetPath), removePathWithTracking(`${targetPath}.lock`)], {
      concurrency: 2,
      discard: true,
    });

  const seedIndexFromFile = (
    sourcePath: string,
    targetPath: string,
    mode: "link" | "copy",
  ): Effect.Effect<boolean> =>
    mode === "link"
      ? fileSystem.link(sourcePath, targetPath).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      : Effect.gen(function* () {
          const statBefore = yield* fileSystem.stat(sourcePath);
          const mtime = Option.getOrUndefined(statBefore.mtime);
          if (mtime === undefined) {
            return false;
          }
          const atime = Option.getOrElse(statBefore.atime, () => mtime);
          yield* fileSystem.copyFile(sourcePath, targetPath);
          const statAfter = yield* fileSystem.stat(sourcePath);
          const mtimeAfter = Option.getOrUndefined(statAfter.mtime);
          if (
            mtimeAfter === undefined ||
            mtimeAfter.getTime() !== mtime.getTime() ||
            statAfter.size !== statBefore.size ||
            Option.getOrUndefined(statAfter.ino) !== Option.getOrUndefined(statBefore.ino)
          ) {
            yield* removeIndexFiles(targetPath);
            return false;
          }
          // Preserve source mtime so Git's racy-git check still re-hashes
          // same-size edits made in the same tick as the index.
          yield* fileSystem.utimes(targetPath, atime, mtime);
          return true;
        }).pipe(Effect.catch(() => removeIndexFiles(targetPath).pipe(Effect.as(false))));

  // A standby can warm before Git refreshes its same-second stat entries.
  // Copy the refreshed index only when both files still have the original
  // digest. Never advance a timestamp on an index Git did not refresh.
  const syncRefreshedCheckout = (checkout: CheckoutProvenance) =>
    Effect.gen(function* () {
      if (!checkout.cacheReady || !checkout.indexRefreshed) return;
      const dir = path.dirname(checkout.indexPath);
      const cache = path.join(
        dir,
        `${SCRATCH_INDEX_CACHE_PREFIX}${checkout.fingerprint}-${checkout.treeId}`,
      );
      const copy = path.join(dir, scratchIndexFileName("checkpoint"));
      yield* Effect.gen(function* () {
        if (!(yield* seedIndexFromFile(checkout.indexPath, copy, "copy"))) return;
        if (
          (yield* readIndexDigest(dir, copy)) !== checkout.indexDigest ||
          (yield* readIndexDigest(dir, cache)) !== checkout.indexDigest
        )
          return;
        yield* fileSystem.rename(copy, cache);
      }).pipe(Effect.ignore, Effect.ensuring(removeIndexFiles(copy)));
    });
  const standbyIndexRefreshed = (toplevel: string) =>
    Effect.gen(function* () {
      const checkout = freshCheckouts.get(checkoutPathKey(toplevel));
      if (!checkout) return;
      checkout.indexRefreshed = true;
      yield* syncRefreshedCheckout(checkout);
    });

  /**
   * Every file neither ignored nor in `tree`. Listed against an index loaded
   * from the tree: against no index at all git checks every committed file
   * against the ignore rules too, over twice as slow in a large checkout.
   */
  const listUntracked = <GitError>(
    input: {
      readonly git: ScratchIndexGit<GitError>;
      readonly env: NodeJS.ProcessEnv;
      readonly gitCommonDir: string;
      readonly tree: string | null;
      readonly reuseTreeIndexPath?: string;
      readonly onReuseTreeIndexReady?: () => void;
    },
    listingEnv: NodeJS.ProcessEnv,
  ) => {
    const ownsIndex = input.reuseTreeIndexPath === undefined;
    const listingIndex =
      input.reuseTreeIndexPath ?? path.join(input.gitCommonDir, scratchIndexFileName("preview"));
    const list = input.git(
      ["ls-files", "-z", "--full-name", "--others", "--exclude-standard", "--", ":/"],
      { ...listingEnv, GIT_INDEX_FILE: listingIndex },
      { maxOutputBytes: LISTING_MAX_OUTPUT_BYTES },
    );
    if (input.tree === null) {
      return list;
    }
    const readTree = input
      .git(["read-tree", input.tree], { ...input.env, GIT_INDEX_FILE: listingIndex })
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            input.onReuseTreeIndexReady?.();
          }),
        ),
      );
    return ownsIndex
      ? readTree.pipe(Effect.andThen(list), Effect.ensuring(removeIndexFiles(listingIndex)))
      : readTree.pipe(Effect.andThen(list));
  };

  const readRuleSources = <GitError>(input: {
    readonly git: ScratchIndexGit<GitError>;
    readonly env: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly toplevel: string;
    readonly gitCommonDir: string;
    readonly tree: string | null;
    readonly treeId: string | null;
    readonly reuseTreeIndexPath?: string;
    readonly onReuseTreeIndexReady?: () => void;
    readonly readConfig: () => ReturnType<ScratchIndexGit<GitError>>;
    readonly preloadedConfigListing?: {
      readonly stdout: string;
      readonly stdoutTruncated?: boolean;
    };
    readonly preloadedTreeEntries?: ReadonlyArray<IndexEntry>;
    readonly preloadedTreeFolders?: ReadonlyArray<string>;
    readonly trackedFoldersOnly?: boolean;
    readonly preloadedUntrackedFiles?: ReadonlyArray<string>;
  }) =>
    Effect.gen(function* () {
      let preloadedSettings: ReadonlyArray<ConfigEntry> | undefined;
      if (input.preloadedConfigListing !== undefined) {
        const preloadedConfig = yield* completeOutput(input.preloadedConfigListing);
        preloadedSettings = parseConfigList(preloadedConfig);
        if (cacheUnsafe(preloadedSettings, input.env)) {
          return null;
        }
      }
      // Pathspecs here are patterns, even under an agent's literal profile.
      const listingEnv: NodeJS.ProcessEnv = { ...input.env, GIT_LITERAL_PATHSPECS: "0" };
      const binKey = binaryCacheKey(input.env);
      const sysKey = systemAttrCacheKey(input.env);
      // Attribute file paths as git itself resolves them, on git 2.42 and later.
      const gitVar = (variable: "GIT_ATTR_GLOBAL" | "GIT_ATTR_SYSTEM") =>
        recoverNonTimeout(
          input
            .git(["var", variable], input.env)
            .pipe(Effect.flatMap(completeOutput), Effect.map(withoutLineEnding)),
          "",
        );
      const cachedVersion = gitVersionCache.get(binKey);
      const cachedSystemVar = gitSystemAttrCache.get(sysKey);
      // Probe the usual global path alongside config and read-tree. An explicit
      // core.attributesFile gets its own lookup once we know the setting.
      const predictedAttr =
        preloadedSettings && lastValue(preloadedSettings, "core.attributesfile")?.[1];
      const predictedKey = globalAttrCacheKey(input.env, predictedAttr);
      const cachedPrediction = gitGlobalAttrCache.get(predictedKey);
      const treeCacheKey =
        input.treeId !== null
          ? `${normalizeCacheDirKey(input.gitCommonDir)}\0${input.treeId}`
          : undefined;
      const cachedTree =
        treeCacheKey !== undefined ? getCachedTreeEntries(treeCacheKey) : undefined;
      const cachedTreeEntries = input.preloadedTreeEntries ?? cachedTree?.entries;
      const [versionText, systemVar, preloadedGlobalVar, configListing, treeEntries, fileListing] =
        yield* Effect.all(
          [
            cachedVersion !== undefined
              ? Effect.succeed(cachedVersion)
              : input.git(["version"], input.env).pipe(
                  Effect.flatMap(completeOutput),
                  Effect.map((stdout) => stdout.trim()),
                  Effect.tap((value) =>
                    Effect.sync(() => {
                      gitVersionCache.set(binKey, value);
                    }),
                  ),
                ),
            cachedSystemVar !== undefined
              ? Effect.succeed(cachedSystemVar)
              : gitVar("GIT_ATTR_SYSTEM").pipe(
                  Effect.tap((value) =>
                    Effect.sync(() => {
                      gitSystemAttrCache.set(sysKey, value);
                    }),
                  ),
                ),
            cachedPrediction !== undefined
              ? Effect.succeed(cachedPrediction)
              : gitVar("GIT_ATTR_GLOBAL"),
            input.preloadedConfigListing !== undefined
              ? Effect.succeed(input.preloadedConfigListing)
              : input.readConfig(),
            input.tree === null
              ? Effect.succeed<ReadonlyArray<IndexEntry>>([])
              : cachedTreeEntries !== undefined
                ? Effect.succeed(cachedTreeEntries)
                : input
                    .git(
                      [
                        ...(process.platform === "win32" ? ["--no-lazy-fetch"] : []),
                        "ls-tree",
                        "-r",
                        "-z",
                        "--full-tree",
                        input.tree,
                      ],
                      input.env,
                      {
                        maxOutputBytes: LISTING_MAX_OUTPUT_BYTES,
                      },
                    )
                    .pipe(
                      Effect.flatMap(completeOutput),
                      Effect.map((stdout) => parseEntries(stdout, 2)),
                      Effect.tap((entries) =>
                        treeCacheKey !== undefined
                          ? Effect.sync(() => {
                              setCachedTreeEntries(treeCacheKey, entries);
                            })
                          : Effect.void,
                      ),
                    ),
            input.trackedFoldersOnly && input.tree && input.reuseTreeIndexPath
              ? input
                  .git(["read-tree", input.tree], {
                    ...input.env,
                    GIT_INDEX_FILE: input.reuseTreeIndexPath,
                  })
                  .pipe(
                    Effect.tap(() => Effect.sync(() => input.onReuseTreeIndexReady?.())),
                    Effect.as(null),
                  )
              : input.preloadedUntrackedFiles !== undefined
                ? Effect.succeed(null)
                : listUntracked(input, listingEnv),
          ],
          { concurrency: "unbounded" },
        );

      const initialSettings =
        preloadedSettings ?? parseConfigList(yield* completeOutput(configListing));
      const configuredGlobalAttr = lastValue(initialSettings, "core.attributesfile")?.[1];
      const globalKey = globalAttrCacheKey(input.env, configuredGlobalAttr);
      const cachedGlobalVar = gitGlobalAttrCache.get(globalKey);
      // When the probe raced a config change, never save a custom path under
      // the default key. Ask Git again with the observed settings.
      const matchesPrediction =
        preloadedSettings !== undefined ||
        (configuredGlobalAttr === undefined &&
          (preloadedGlobalVar === "" ||
            path.resolve(input.cwd, preloadedGlobalVar) ===
              olderGitGlobalAttributes(input, initialSettings)?.[0]));
      const globalVar =
        cachedGlobalVar ??
        (matchesPrediction && globalKey === predictedKey
          ? preloadedGlobalVar
          : yield* gitVar("GIT_ATTR_GLOBAL"));
      if (cachedGlobalVar === undefined) gitGlobalAttrCache.set(globalKey, globalVar);
      // `ls-files --others` names a nested repository by its folder, `sub/`.
      const untrackedFiles = input.trackedFoldersOnly
        ? []
        : input.preloadedUntrackedFiles !== undefined
          ? input.preloadedUntrackedFiles
          : splitNul(yield* completeOutput(fileListing!)).map((file) => file.replace(/\/$/, ""));
      const indexedAttributes = new Map<string, string>();
      for (const entry of treeEntries) {
        if (entry.path === ".gitattributes" || entry.path.endsWith("/.gitattributes")) {
          indexedAttributes.set(path.join(input.toplevel, entry.path), entry.oid);
        }
      }
      const knownTreeFolders =
        input.preloadedTreeFolders ??
        (treeCacheKey !== undefined ? getCachedTreeEntries(treeCacheKey)?.folders : undefined);
      let allFolders: ReadonlyArray<string>;
      if (knownTreeFolders !== undefined) {
        if (untrackedFiles.length === 0) {
          allFolders = knownTreeFolders;
        } else {
          const merged = new Set(knownTreeFolders);
          for (const folder of foldersOf(untrackedFiles)) {
            merged.add(folder);
          }
          allFolders = [...merged].toSorted();
        }
      } else {
        allFolders = foldersOf([...treeEntries.map((entry) => entry.path), ...untrackedFiles]);
      }
      let inTreeAttributes: ReadonlyArray<string>;
      // Without a listing even a non-ignored .gitattributes can be absent from HEAD.
      const probe = input.trackedFoldersOnly ? "direct" : attributeProbeMode(allFolders.length);
      yield* Effect.annotateCurrentSpan({
        "scratchIndex.attribute_probe": probe,
        "scratchIndex.folder_count": allFolders.length,
      });
      if (probe === "direct") {
        inTreeAttributes = allFolders.map((folder) =>
          path.join(input.toplevel, folder, ".gitattributes"),
        );
      } else {
        // Tracked .gitattributes are already in `indexedAttributes`, and
        // untracked non-ignored ones are already in `untrackedFiles`. Only a
        // gitignored .gitattributes in another folder could exist on disk
        // without appearing in either list.
        const knownAttrRelPaths = new Set<string>([".gitattributes"]);
        for (const entry of treeEntries) {
          if (entry.path === ".gitattributes" || entry.path.endsWith("/.gitattributes")) {
            knownAttrRelPaths.add(entry.path);
          }
        }
        for (const file of untrackedFiles) {
          if (file === ".gitattributes" || file.endsWith("/.gitattributes")) {
            knownAttrRelPaths.add(file);
          }
        }
        const remainingRelPaths = allFolders
          .map((folder) => (folder.length === 0 ? ".gitattributes" : `${folder}/.gitattributes`))
          .filter((relPath) => !knownAttrRelPaths.has(relPath));
        let ignoredAttrRelPaths: ReadonlyArray<string> | null = [];
        if (remainingRelPaths.length > 0) {
          const checkResult = yield* recoverNonTimeout(
            input.git(["check-ignore", "--no-index", "-z", "--stdin"], input.env, {
              stdin: joinNul(remainingRelPaths),
              allowNonZeroExit: true,
              maxOutputBytes: LISTING_MAX_OUTPUT_BYTES,
            }),
            null,
          );
          if (
            checkResult === null ||
            checkResult.stdoutTruncated === true ||
            (checkResult.exitCode !== undefined &&
              checkResult.exitCode !== 0 &&
              checkResult.exitCode !== 1)
          ) {
            // Fall back to checking every folder if check-ignore fails or truncates.
            ignoredAttrRelPaths = null;
          } else {
            ignoredAttrRelPaths = splitNul(checkResult.stdout);
          }
        }
        inTreeAttributes =
          ignoredAttrRelPaths === null
            ? allFolders.map((folder) => path.join(input.toplevel, folder, ".gitattributes"))
            : Array.from(new Set([...knownAttrRelPaths, ...ignoredAttrRelPaths])).map((relPath) =>
                path.join(input.toplevel, relPath),
              );
      }

      // Git reads relative paths from its own working directory.
      const globalFiles =
        globalVar.length > 0
          ? [path.resolve(input.cwd, globalVar)]
          : olderGitGlobalAttributes(input, initialSettings);
      const systemFiles =
        systemVar.length > 0
          ? [path.resolve(input.cwd, systemVar)]
          : yield* olderGitSystemAttributes(input, binKey);
      if (globalFiles === null) {
        return null;
      }
      return {
        sources: {
          version: versionText,
          attributeFiles: [
            ...inTreeAttributes,
            path.join(input.gitCommonDir, "info", "attributes"),
            ...globalFiles,
            ...systemFiles,
          ],
          indexedAttributes,
          treeEntries,
          untrackedFiles,
        } satisfies RuleSources,
        initialSettings,
      };
    }).pipe((effect) => recoverNonTimeout(effect, null));

  /**
   * Where a git older than 2.42 reads the global attributes file, or null
   * when only git can expand the configured path (`~user/`, `%(prefix)/`).
   */
  const olderGitGlobalAttributes = (
    input: {
      readonly env: NodeJS.ProcessEnv;
      readonly cwd: string;
    },
    settings: ReadonlyArray<ConfigEntry>,
  ): ReadonlyArray<string> | null => {
    const configured = lastValue(settings, "core.attributesfile")?.[1];
    if (configured === undefined || configured.trim().length === 0) {
      const configHome =
        input.env.XDG_CONFIG_HOME || process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config");
      return [path.join(configHome, "git", "attributes")];
    }
    if (/^~[^/\\]/.test(configured) || configured.includes("%(")) {
      return null;
    }
    return [path.resolve(input.cwd, configured.replace(/^~(?=$|[/\\])/, homedir()))];
  };

  /**
   * Where a git older than 2.42 may keep its system attributes file. It
   * cannot say, so every place a standard build looks is read.
   */
  const olderGitSystemAttributes = <GitError>(
    input: {
      readonly git: ScratchIndexGit<GitError>;
      readonly env: NodeJS.ProcessEnv;
    },
    binKey: string,
  ) => {
    const cached = gitExecPathCache.get(binKey);
    if (cached !== undefined) {
      return Effect.succeed(cached);
    }
    return input.git(["--exec-path"], input.env).pipe(
      Effect.flatMap(completeOutput),
      Effect.map((execPath) => {
        // `<prefix>/libexec/git-core`
        const prefix = path.dirname(path.dirname(withoutLineEnding(execPath)));
        const files = [
          "/etc/gitattributes",
          path.join(prefix, "etc", "gitattributes"),
          path.join(prefix, "share", "git-core", "gitattributes"),
        ];
        gitExecPathCache.set(binKey, files);
        return files;
      }),
    );
  };

  /**
   * A fingerprint of the rules git converts the checkout's files under, or
   * null when a cache must not be used. Reads the settings and the files
   * named by `sources` as they are now.
   */
  const fingerprintRules = <GitError>(
    input: {
      readonly git: ScratchIndexGit<GitError>;
      readonly env: NodeJS.ProcessEnv;
      readonly readConfig: () => ReturnType<ScratchIndexGit<GitError>>;
    },
    sources: RuleSources,
    preloadedSettings?: ReadonlyArray<ConfigEntry>,
    preloadedAttributeHashes?: ReadonlyMap<string, string | null>,
  ) =>
    Effect.gen(function* () {
      const [settings, hashes] = yield* Effect.all(
        [
          preloadedSettings !== undefined
            ? Effect.succeed(preloadedSettings)
            : input.readConfig().pipe(Effect.flatMap(completeOutput), Effect.map(parseConfigList)),
          Effect.forEach(
            sources.attributeFiles,
            (file) =>
              preloadedAttributeHashes !== undefined && preloadedAttributeHashes.has(file)
                ? Effect.succeed(preloadedAttributeHashes.get(file) ?? null)
                : hashFile(file),
            { concurrency: 32 },
          ),
        ],
        { concurrency: "unbounded" },
      );
      if (cacheUnsafe(settings, input.env)) {
        return null;
      }
      const ignoreCase = lastValue(settings, "core.ignorecase");
      const sparse = lastValue(settings, "core.sparsecheckout");
      const attributes = sources.attributeFiles.flatMap<[string, string]>((file, index) => {
        const hash = hashes[index] ?? null;
        if (hash !== null) {
          return [[checkoutPathKey(file), hash]];
        }
        const indexed = sources.indexedAttributes.get(file);
        return indexed === undefined ? [] : [[checkoutPathKey(file), `tree:${indexed}`]];
      });
      // Direct probes and Git listings visit the same paths in different orders.
      attributes.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return {
        fingerprint: createHash("sha256")
          .update(
            JSON.stringify([
              sources.version,
              settings.filter(([key]) => CONVERSION_SETTING.test(key)),
              attributes,
            ]),
          )
          .digest("hex")
          .slice(0, 16),
        ignoreCase: ignoreCase !== undefined && parseGitBool(ignoreCase[1]) === true,
        sparse: sparse !== undefined && parseGitBool(sparse[1]) !== false,
      } satisfies Rules;
    }).pipe((effect) => recoverNonTimeout(effect, null as Rules | null));

  // Forced text normalization can change a committed CRLF blob even when
  // status reports a pristine checkout. Only allow automatic line endings
  // and disabled text conversion. Reject filter bindings, including macros.
  const checkoutAttributesSafe = (bytes: Uint8Array): boolean => {
    for (const line of Buffer.from(bytes).toString("utf8").split("\n")) {
      if (/^[ \t]*#/u.test(line)) continue;
      // A quoted pattern can contain apparent attributes. Leave those to Git.
      if (line.includes('"') || line.includes("\0")) return false;
      const fields = line
        .replace(/^[ \t]+/u, "")
        .split(/[ \t\r]+/u)
        .slice(1);
      for (const field of fields) {
        if (/^[!-]?(?:filter|ident|working-tree-encoding|crlf)(?:=|$)/u.test(field)) return false;
        if (/^!?text(?:=|$)/u.test(field) && field !== "text=auto") return false;
        if (field.startsWith("eol=") && !fields.includes("text=auto")) return false;
      }
    }
    return true;
  };

  // Best effort. A failed probe leaves the ordinary cold path available.
  // Return the common directory so creation can reuse this rev-parse.
  const recordCheckout = <E>(cwd: string, git: ScratchIndexGit<E>, env: NodeJS.ProcessEnv = {}) =>
    Effect.gen(function* () {
      const createdAt = yield* Clock.currentTimeMillis;
      const toplevel = yield* fileSystem.realPath(cwd);
      const key = checkoutPathKey(toplevel);
      freshCheckouts.delete(key);
      const readConfig = () => git(["config", "-z", "--list"], env);
      const [refs, config] = yield* Effect.all(
        [
          git(
            [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
              "--git-path",
              "index",
              "--git-path",
              "hooks/post-checkout",
              "HEAD^{commit}",
              "HEAD^{tree}",
              "--shared-index-path",
            ],
            env,
          ).pipe(Effect.flatMap(completeOutput)),
          readConfig(),
        ],
        { concurrency: 2 },
      );
      const [common, index, hook, head, treeId, shared] = withoutLineEnding(refs).split(/\r?\n/);
      // A hook could have changed the conversion rules before we sampled them.
      if (
        !common ||
        !index ||
        !hook ||
        !head ||
        !treeId ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head) ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(treeId) ||
        shared ||
        !path.isAbsolute(common) ||
        !path.isAbsolute(index) ||
        (yield* fileSystem.exists(hook)) ||
        config.stdoutTruncated ||
        !gitIndexSeedConfigEligible(parseConfigList(config.stdout))
      )
        return;
      const [gitDir, gitCommonDir] = yield* Effect.all(
        [fileSystem.realPath(path.dirname(index)), fileSystem.realPath(common)],
        { concurrency: 2 },
      );
      const indexPath = path.join(gitDir, path.basename(index));
      const indexDigest = yield* readIndexDigest(gitDir, indexPath);
      if (!indexDigest) return;
      const input = { git, env, readConfig };
      const result = yield* readRuleSources({
        ...input,
        cwd,
        toplevel,
        gitCommonDir,
        tree: head,
        treeId,
        preloadedConfigListing: config,
        preloadedUntrackedFiles: [],
      });
      if (!result || result.sources.treeEntries.some((entry) => entry.mode === "160000")) return;
      const hashes = new Map<string, string | null>();
      yield* Effect.forEach(
        result.sources.attributeFiles,
        (file) =>
          Effect.gen(function* () {
            const bytes = yield* readAttributeFile(file);
            if (
              bytes === null
                ? result.sources.indexedAttributes.has(file)
                : !checkoutAttributesSafe(bytes)
            ) {
              return yield* Effect.fail("unsafe_attributes" as const);
            }
            hashes.set(file, attributeHash(bytes));
          }),
        { concurrency: 32, discard: true },
      );
      const rules = yield* fingerprintRules(input, result.sources, result.initialSettings, hashes);
      if (!rules) return;
      if (freshCheckouts.size >= MAX_FRESH_CHECKOUTS)
        freshCheckouts.delete(freshCheckouts.keys().next().value!);
      freshCheckouts.set(key, {
        head,
        treeId,
        indexPath,
        indexDigest,
        fingerprint: rules.fingerprint,
        createdAt,
      });
      return path.normalize(common);
    }).pipe(Effect.orElseSucceed(() => undefined));

  /**
   * Post-`use` rule check: never lets a git timeout abort an already-succeeded
   * `use`/`onCleanTree` callback (for example, a selected-file commit that
   * already advanced `HEAD` and still needs to sync `.git/index`), and returns
   * `"timeout"` so callers skip caching without triggering a cold retry.
   */
  const fingerprintRulesAfterUse = <GitError>(
    input: {
      readonly git: ScratchIndexGit<GitError>;
      readonly env: NodeJS.ProcessEnv;
      readonly readConfig: () => ReturnType<ScratchIndexGit<GitError>>;
    },
    sources: RuleSources,
  ): Effect.Effect<Rules | null | "timeout"> =>
    fingerprintRules(input, sources).pipe(
      Effect.catch((error) =>
        isGitTimeoutError(error) ? Effect.succeed("timeout" as const) : Effect.succeed(null),
      ),
    );

  /** Removes the checkout's other caches: built under other rules, or over another tree. */
  const removeOtherCaches = (gitDir: string, keep: string) =>
    fileSystem.readDirectory(gitDir).pipe(
      Effect.flatMap((names) =>
        // Never prune other caches if `keep` is already gone (for example, replaced
        // by a concurrent capture), or we could delete the only remaining cache.
        names.includes(keep)
          ? Effect.forEach(
              names.filter((name) => name.startsWith(SCRATCH_INDEX_CACHE_PREFIX) && name !== keep),
              (name) =>
                removeWithWindowsRetry(fileSystem, path.join(gitDir, name), { force: true }).pipe(
                  Effect.ignore,
                ),
              { discard: true },
            )
          : Effect.void,
      ),
      Effect.ignore,
    );

  // Git and the caller may use different symlinks or junctions for the same
  // directories. Use one spelling for rule probes, index digests and warm joins.
  const canonicalScratchDirs = (dirs: CheckoutDirs) => {
    // Only linked worktrees have checkout provenance.
    if (dirs.gitDir === dirs.gitCommonDir) return Effect.succeed(dirs);
    return Effect.all(
      {
        toplevel: fileSystem.realPath(dirs.toplevel),
        gitDir: fileSystem.realPath(dirs.gitDir),
        gitCommonDir: fileSystem.realPath(dirs.gitCommonDir),
      },
      { concurrency: 3 },
    ).pipe(
      Effect.map((resolved) => ({ ...dirs, ...resolved })),
      Effect.orElseSucceed(() => dirs),
    );
  };

  const resolveCheckoutDirsForScratch = <GitError>(input: {
    readonly cwd: string;
    readonly tree: string | null;
    readonly env: NodeJS.ProcessEnv;
    readonly git: ScratchIndexGit<GitError>;
    readonly precomputedDirs?: CheckoutDirs;
  }) =>
    Effect.gen(function* () {
      if (input.precomputedDirs !== undefined) {
        return yield* canonicalScratchDirs(input.precomputedDirs);
      }
      // The tree's own id last: a cache names the tree it was staged over.
      const revParse = yield* input.git(
        [
          "rev-parse",
          "--show-toplevel",
          "--git-dir",
          "--git-common-dir",
          "--show-prefix",
          ...(input.tree !== null ? [`${input.tree}^{tree}`] : []),
        ],
        input.env,
      );
      const lines = revParse.stdout.split("\n").map((line) => line.replace(/\r$/, ""));
      const [resolvedToplevel, resolvedGitDir, resolvedGitCommonDir] = lines
        .slice(0, 3)
        .filter((line) => line.length > 0)
        .map((dir) => path.resolve(input.cwd, dir));
      if (
        resolvedToplevel === undefined ||
        resolvedGitDir === undefined ||
        resolvedGitCommonDir === undefined
      ) {
        return yield* Effect.die(new Error("git rev-parse did not print the checkout's dirs."));
      }
      return yield* canonicalScratchDirs({
        toplevel: resolvedToplevel,
        gitDir: resolvedGitDir,
        gitCommonDir: resolvedGitCommonDir,
        showPrefix: lines[3] ?? "",
        treeId: input.tree === null ? null : lines[4] || null,
      });
    });

  const entriesMatchTreeExactly = (
    cached: ReadonlyArray<IndexEntry>,
    treeEntries: ReadonlyArray<IndexEntry>,
  ): boolean => {
    if (cached.length !== treeEntries.length) {
      return false;
    }
    const cachedByPath = new Map(cached.map((entry) => [entry.path, entry]));
    if (cachedByPath.size !== treeEntries.length) {
      return false;
    }
    for (const entry of treeEntries) {
      const inCache = cachedByPath.get(entry.path);
      if (inCache === undefined || inCache.mode !== entry.mode || inCache.oid !== entry.oid) {
        return false;
      }
    }
    return true;
  };

  const withScratchIndexInternal = <A, E, R, GitError>(
    input: ScratchIndexInput<A, E, R, GitError>,
    warm?: {
      readonly uncacheableResult: A;
      readonly dirs: CheckoutDirs;
      readonly build: WarmBuild;
    },
  ): Effect.Effect<A, E | GitError, R> =>
    Effect.gen(function* () {
      const baseEnv = input.env ?? {};
      const { toplevel, gitDir, gitCommonDir, showPrefix, treeId } =
        warm?.dirs ??
        (yield* resolveCheckoutDirsForScratch({
          cwd: input.cwd,
          tree: input.tree,
          env: baseEnv,
          git: input.git,
          ...(input.precomputedDirs !== undefined
            ? { precomputedDirs: input.precomputedDirs }
            : {}),
        }));
      const gitDirKey = checkoutPathKey(gitDir);
      // Empty at the checkout's top: there `add -A -- .` stages all of it.
      const stagesWholeCheckout = input.stageCheckout === true && showPrefix === "";
      // On Windows NTFS, hard-linked files share one memory-mapped section across
      // concurrent Git readers; copy + mtime preservation avoids EACCES/EBUSY
      // when Git renames `.lock` over `GIT_INDEX_FILE` and also works on exFAT/FAT32.
      const cacheSeedMode: "link" | "copy" = process.platform === "win32" ? "copy" : "link";
      const allocatedIndexPaths: Array<string> = [];
      const allocateIndex = () => {
        const nextIndexPath = path.join(gitCommonDir, scratchIndexFileName(input.purpose));
        allocatedIndexPaths.push(nextIndexPath);
        const nextEnv: NodeJS.ProcessEnv = { ...baseEnv, GIT_INDEX_FILE: nextIndexPath };
        return { indexPath: nextIndexPath, env: nextEnv } as const;
      };
      const cleanupAllAllocated = Effect.suspend(() => {
        const toRemove = new Set<string>(pendingCleanupPaths);
        for (const indexPath of allocatedIndexPaths) {
          toRemove.add(indexPath);
          toRemove.add(`${indexPath}.lock`);
        }
        return Effect.forEach(toRemove, removePathWithTracking, {
          concurrency: 4,
          discard: true,
        });
      });
      const readConfig = (): ReturnType<ScratchIndexGit<GitError>> =>
        stagesWholeCheckout && input.purpose === "checkpoint"
          ? readCheckpointConfig(input.git, baseEnv, toplevel)
          : input.git(["config", "-z", "--list"], baseEnv);
      const rulesInput = { git: input.git, env: baseEnv, readConfig };
      const stageWith = (targetEnv: NodeJS.ProcessEnv) =>
        input.git(["add", "-A", "--", "."], { ...targetEnv, LC_ALL: "C", LANGUAGE: "C" });
      const listingWith = (targetEnv: NodeJS.ProcessEnv, args: ReadonlyArray<string>) =>
        input
          .git(args, targetEnv, { maxOutputBytes: LISTING_MAX_OUTPUT_BYTES })
          .pipe(Effect.flatMap(completeOutput));

      const run = Effect.gen(function* () {
        yield* Effect.annotateCurrentSpan({
          "scratchIndex.seed": "cold",
          "scratchIndex.warm_join": "none",
        });
        const pending = !warm && inFlightWarmByGitDir.get(gitDirKey);
        if (pending && pending.treeId !== treeId) {
          inFlightWarmByGitDir.delete(gitDirKey);
          yield* Deferred.succeed(pending.cancel, undefined);
          yield* Effect.annotateCurrentSpan("scratchIndex.warm_join", "tree_changed");
        } else if (pending) {
          const [duration, result] = yield* Deferred.await(pending.done).pipe(
            Effect.timeoutOption(WARM_JOIN_TIMEOUT),
            Effect.timed,
          );
          if (Option.isNone(result)) {
            // Later captures must not join a cancelled build while Git is still exiting.
            if (inFlightWarmByGitDir.get(gitDirKey) === pending) {
              inFlightWarmByGitDir.delete(gitDirKey);
              yield* Deferred.succeed(pending.cancel, undefined);
            }
          }
          yield* Effect.annotateCurrentSpan({
            "scratchIndex.warm_join": Option.isSome(result) ? "joined" : "timed_out",
            "scratchIndex.warm_join_ms": Duration.toMillis(duration),
          });
        }
        let preloadedConfigListing:
          | { readonly stdout: string; readonly stdoutTruncated?: boolean }
          | undefined;
        let preloadedTreeEntries: ReadonlyArray<IndexEntry> | undefined;
        let preloadedTreeFolders: ReadonlyArray<string> | undefined;
        type PreloadedLinkedCache = {
          readonly cacheName: string;
          readonly indexPath: string;
          readonly env: NodeJS.ProcessEnv;
          readonly cachedEntries: ReadonlyArray<IndexEntry>;
        };
        let preloadedLinkedCache: PreloadedLinkedCache | undefined;

        // Only indexes staged under a known conversion fingerprint are safe.
        // A clean user index can still describe a past autocrlf or filter setting.
        let freshCheckpoint = false;
        if (
          stagesWholeCheckout &&
          input.tree !== null &&
          treeId !== null &&
          input.treeIsHead === true
        ) {
          const initialDirNames = yield* fileSystem
            .readDirectory(gitDir)
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
          const candidateName = initialDirNames.find(
            (entry) => entry.startsWith(SCRATCH_INDEX_CACHE_PREFIX) && entry.endsWith(`-${treeId}`),
          );
          const canTryGitIndexSeed =
            candidateName === undefined &&
            initialDirNames.includes("index") &&
            !initialDirNames.some((entry) => entry.startsWith("sharedindex."));
          const checkoutKey = checkoutPathKey(toplevel);
          let checkout = canTryGitIndexSeed ? freshCheckouts.get(checkoutKey) : undefined;
          let staleCheckout = false;
          const forgetCheckout = () => {
            if (freshCheckouts.get(checkoutKey) === checkout) freshCheckouts.delete(checkoutKey);
            checkout = undefined;
            staleCheckout = true;
          };
          let rejectReason: SeedRejectReason = "index_unavailable";
          if (checkout) {
            // Start from live config even if an earlier checkout used the same path.
            configCache.delete(toplevel);
            const elapsed = (yield* Clock.currentTimeMillis) - checkout.createdAt;
            yield* Effect.annotateCurrentSpan(
              "scratchIndex.checkout_elapsed_ms",
              Math.max(0, elapsed),
            );
            if (
              elapsed < 0 ||
              elapsed > FRESH_CHECKOUT_MS ||
              checkout.treeId !== treeId ||
              checkoutPathKey(checkout.indexPath) !== checkoutPathKey(path.join(gitDir, "index"))
            ) {
              forgetCheckout();
            }
          }
          // A warm-up needs a reusable cache even for new untracked folders.
          freshCheckpoint =
            !warm &&
            input.purpose === "checkpoint" &&
            input.extractStagedTreeOid !== undefined &&
            !initialDirNames.some((entry) => entry.startsWith(SCRATCH_INDEX_CACHE_PREFIX)) &&
            !needsUntrackedListing.has(gitDirKey);
          const seededFromGitIndex = checkout !== undefined;
          if (candidateName !== undefined || seededFromGitIndex) {
            rejectReason = "copy_failed";
            const fast = allocateIndex();
            const preparedSeed =
              candidateName !== undefined
                ? yield* seedIndexFromFile(
                    path.join(gitDir, candidateName),
                    fast.indexPath,
                    cacheSeedMode,
                  )
                : yield* seedIndexFromFile(
                    checkout?.indexPath ?? path.join(gitDir, "index"),
                    fast.indexPath,
                    "copy",
                  );
            if (preparedSeed) {
              // Read the private index's trailing 32-byte Git index checksum
              // AFTER seeding so neither concurrent renames nor OS inode reuse
              // can fool a verified HEAD-parity hit.
              const privateIndexDigest = yield* readIndexDigest(gitDir, fast.indexPath);
              const verifiedParityDigestHit =
                !seededFromGitIndex &&
                candidateName !== undefined &&
                isVerifiedHeadParityDigest(privateIndexDigest, treeId);
              const verifiedStagedHit =
                !seededFromGitIndex && !verifiedParityDigestHit && input.onCleanTree !== undefined
                  ? getVerifiedStagedIndexEntry(privateIndexDigest, treeId)
                  : undefined;
              const treeCacheKey = `${normalizeCacheDirKey(gitCommonDir)}\0${treeId}`;
              const cachedTree = getCachedTreeEntries(treeCacheKey);
              const cachedSystemVar = gitSystemAttrCache.get(systemAttrCacheKey(baseEnv));
              const prehashAttrPaths =
                cachedTree !== undefined &&
                attributeProbeMode(cachedTree.folders.length) === "direct"
                  ? [
                      ...cachedTree.folders.map((folder) =>
                        path.join(toplevel, folder, ".gitattributes"),
                      ),
                      path.join(gitCommonDir, "info", "attributes"),
                      ...(cachedSystemVar ? [path.resolve(input.cwd, cachedSystemVar)] : []),
                    ]
                  : undefined;
              const checkAddedPaths = (paths: ReadonlyArray<string>) =>
                recoverNonTimeout(
                  input
                    .git(["check-ignore", "--no-index", "-z", "--stdin"], baseEnv, {
                      stdin: joinNul(paths),
                      allowNonZeroExit: true,
                      maxOutputBytes: LISTING_MAX_OUTPUT_BYTES,
                    })
                    .pipe(
                      Effect.map(
                        (result) =>
                          result.stdoutTruncated !== true &&
                          result.exitCode === 1 &&
                          result.stdout.length === 0,
                      ),
                    ),
                  false,
                );
              // The digest and tree identify a previous status listing. Only trust
              // this new ignore check if status confirms exactly the same paths.
              const predictedPaths = verifiedStagedHit?.addedPaths;
              const predictedCheck = predictedPaths?.length
                ? yield* checkAddedPaths(predictedPaths).pipe(Effect.forkScoped)
                : undefined;
              const runStatus = () =>
                input.git(
                  [
                    // The new checkout and its index can share an mtime tick.
                    // Let Git refresh only our private copy after rechecking it.
                    ...(seededFromGitIndex ? [] : ["--no-optional-locks"]),
                    "status",
                    verifiedStagedHit !== undefined ? "--porcelain=v2" : "--porcelain=v1",
                    "-z",
                    "--untracked-files=all",
                    "--ignored=no",
                    ...(seededFromGitIndex ? ["--no-renames"] : []),
                    "--ignore-submodules=dirty",
                  ],
                  {
                    ...fast.env,
                    GIT_LITERAL_PATHSPECS: "0",
                    ...(seededFromGitIndex ? { GIT_OPTIONAL_LOCKS: "1" } : {}),
                  },
                  { maxOutputBytes: LISTING_MAX_OUTPUT_BYTES },
                );
              const runPrehashedAttributes = () =>
                prehashAttrPaths !== undefined
                  ? Effect.forEach(
                      prehashAttrPaths,
                      (file) => hashFile(file).pipe(Effect.map((hash) => [file, hash] as const)),
                      { concurrency: 32 },
                    ).pipe(Effect.map((entries) => new Map(entries)))
                  : Effect.succeed<ReadonlyMap<string, string | null> | undefined>(undefined);
              const loadTreeData = () =>
                cachedTree !== undefined
                  ? Effect.succeed(cachedTree)
                  : input
                      .git(
                        [
                          ...(process.platform === "win32" ? ["--no-lazy-fetch"] : []),
                          "ls-tree",
                          "-r",
                          "-z",
                          "--full-tree",
                          input.tree!,
                        ],
                        baseEnv,
                        {
                          maxOutputBytes: LISTING_MAX_OUTPUT_BYTES,
                        },
                      )
                      .pipe(
                        Effect.flatMap(completeOutput),
                        Effect.map((stdout) => parseEntries(stdout, 2)),
                        Effect.map((entries) => setCachedTreeEntries(treeCacheKey, entries)),
                      );
              // On a cold `.git/index` seed or an unverified cached scratch
              // index (for example, a dirty cache from an earlier turn), run
              // cheap config, tree, and index checks before spawning
              // `git status`: skipping `status` when the index does not match
              // HEAD avoids scanning the whole working tree only to discard
              // the result and fall through to `stageOverCache`.
              const wave1 = seededFromGitIndex
                ? yield* recoverNonTimeout(
                    Effect.gen(function* () {
                      if (!checkout || privateIndexDigest !== checkout.indexDigest) {
                        forgetCheckout();
                        return null;
                      }
                      rejectReason = "preflight_failed";
                      const preflight = yield* Effect.all(
                        {
                          configListing: readConfig(),
                          treeData: loadTreeData(),
                          cachedEntries: listingWith(fast.env, ["ls-files", "-s", "-v", "-z"]).pipe(
                            Effect.map((stdout) => parseStageZeroIndexEntries(stdout, true)),
                          ),
                          // A link extension survives disabling core.splitIndex.
                          refs: listingWith(fast.env, ["rev-parse", "HEAD", "--shared-index-path"]),
                        },
                        { concurrency: "unbounded" },
                      );
                      preloadedConfigListing = preflight.configListing;
                      preloadedTreeEntries = preflight.treeData.entries;
                      preloadedTreeFolders = preflight.treeData.folders;
                      if (preflight.cachedEntries === null) {
                        rejectReason = "index_flags";
                        return null;
                      }
                      if (
                        preflight.configListing.stdoutTruncated === true ||
                        hasUndecodablePath(preflight.treeData.entries.map((entry) => entry.path)) ||
                        hasUndecodablePath(preflight.cachedEntries.map((entry) => entry.path)) ||
                        !entriesMatchTreeExactly(
                          preflight.cachedEntries,
                          preflight.treeData.entries,
                        )
                      ) {
                        rejectReason = "tree_mismatch";
                        return null;
                      }
                      if (preflight.cachedEntries.some((entry) => entry.mode === "160000")) {
                        rejectReason = "gitlink";
                        return null;
                      }
                      const [head, shared] = withoutLineEnding(preflight.refs).split(/\r?\n/);
                      // An empty commit changes HEAD without changing the tree.
                      if (head !== checkout.head) {
                        forgetCheckout();
                        rejectReason = "checkout_mismatch";
                        return null;
                      }
                      const initialSettings = parseConfigList(preflight.configListing.stdout);
                      if (
                        shared ||
                        cacheUnsafe(initialSettings, baseEnv) ||
                        !gitIndexSeedConfigEligible(initialSettings)
                      ) {
                        rejectReason = "config_or_attributes";
                        return null;
                      }
                      rejectReason = "status_failed";
                      const [prehashedAttributes, statusResult] = yield* Effect.all(
                        [runPrehashedAttributes(), runStatus()],
                        { concurrency: 2 },
                      );
                      return {
                        ...preflight,
                        prehashedAttributes,
                        statusResult,
                      };
                    }),
                    null,
                  )
                : verifiedParityDigestHit || verifiedStagedHit !== undefined
                  ? yield* recoverNonTimeout(
                      Effect.all(
                        {
                          configListing: readConfig(),
                          treeData: loadTreeData(),
                          cachedEntries: Effect.succeed<ReadonlyArray<IndexEntry> | null>(null),
                          prehashedAttributes: runPrehashedAttributes(),
                          statusResult: runStatus(),
                        },
                        { concurrency: "unbounded" },
                      ),
                      null,
                    )
                  : yield* recoverNonTimeout(
                      Effect.gen(function* () {
                        const preflight = yield* Effect.all(
                          {
                            configListing: readConfig(),
                            treeData: loadTreeData(),
                            cachedEntries: listingWith(fast.env, ["ls-files", "-s", "-z"]).pipe(
                              Effect.map(parseStageZeroIndexEntries),
                            ),
                          },
                          { concurrency: "unbounded" },
                        );
                        preloadedConfigListing = preflight.configListing;
                        preloadedTreeEntries = preflight.treeData.entries;
                        preloadedTreeFolders = preflight.treeData.folders;
                        if (
                          preflight.configListing.stdoutTruncated === true ||
                          preflight.cachedEntries === null ||
                          hasUndecodablePath(
                            preflight.treeData.entries.map((entry) => entry.path),
                          ) ||
                          hasUndecodablePath(preflight.cachedEntries.map((entry) => entry.path))
                        ) {
                          return null;
                        }
                        const initialSettings = parseConfigList(preflight.configListing.stdout);
                        if (cacheUnsafe(initialSettings, baseEnv)) {
                          return null;
                        }
                        if (
                          !entriesMatchTreeExactly(
                            preflight.cachedEntries,
                            preflight.treeData.entries,
                          )
                        ) {
                          // Keep the private seeded index and parsed entries so
                          // `stageOverCache` can reuse them directly when this
                          // cache file matches the active rules.
                          preloadedLinkedCache = {
                            cacheName: candidateName!,
                            indexPath: fast.indexPath,
                            env: fast.env,
                            cachedEntries: preflight.cachedEntries,
                          };
                          return null;
                        }
                        const [prehashedAttributes, statusResult] = yield* Effect.all(
                          [runPrehashedAttributes(), runStatus()],
                          { concurrency: 2 },
                        );
                        return {
                          ...preflight,
                          prehashedAttributes,
                          statusResult,
                        };
                      }),
                      null,
                    );

              if (wave1 !== null) {
                preloadedConfigListing = wave1.configListing;
                preloadedTreeEntries = wave1.treeData.entries;
                preloadedTreeFolders = wave1.treeData.folders;
                const statusOk =
                  (wave1.statusResult.exitCode === undefined ||
                    wave1.statusResult.exitCode === 0) &&
                  wave1.statusResult.stdoutTruncated !== true;
                if (verifiedStagedHit !== undefined) {
                  const parsedStatus =
                    statusOk &&
                    wave1.configListing.stdoutTruncated !== true &&
                    !hasUndecodablePath(wave1.treeData.entries.map((entry) => entry.path))
                      ? parseStatusV2ForUnchangedStagedIndex(wave1.statusResult.stdout)
                      : ({ reusable: false } as const);
                  if (
                    parsedStatus.reusable &&
                    parsedStatus.addedPaths.length <= MAX_FAST_CHECK_IGNORE_PATHS &&
                    !cacheUnsafe(parseConfigList(wave1.configListing.stdout), baseEnv)
                  ) {
                    const fastRuleSources = yield* readRuleSources({
                      ...rulesInput,
                      cwd: input.cwd,
                      toplevel,
                      gitCommonDir,
                      tree: input.tree,
                      treeId,
                      preloadedConfigListing: wave1.configListing,
                      preloadedTreeEntries: wave1.treeData.entries,
                      preloadedTreeFolders: wave1.treeData.folders,
                      preloadedUntrackedFiles: parsedStatus.addedPaths,
                    });
                    const fastRules =
                      fastRuleSources === null
                        ? null
                        : yield* fingerprintRules(
                            rulesInput,
                            fastRuleSources.sources,
                            fastRuleSources.initialSettings,
                            wave1.prehashedAttributes,
                          );
                    const expectedCacheName =
                      fastRules === null
                        ? null
                        : `${SCRATCH_INDEX_CACHE_PREFIX}${fastRules.fingerprint}-${treeId}`;
                    const rulesMatch =
                      fastRuleSources !== null &&
                      fastRules !== null &&
                      !fastRules.sparse &&
                      expectedCacheName === candidateName &&
                      fastRules.fingerprint === verifiedStagedHit.rulesFingerprint;
                    const verifyAddedPathsExactCasing = Effect.gen(function* () {
                      if (!fastRules?.ignoreCase || parsedStatus.addedPaths.length === 0) {
                        return true;
                      }
                      // Reject folder spelling conflicts with HEAD or among added paths.
                      const spellings = new Map<string, Set<string>>();
                      for (const folder of wave1.treeData.folders) {
                        const folded = foldAsciiCase(folder);
                        spellings.set(folded, (spellings.get(folded) ?? new Set()).add(folder));
                      }
                      const addedFolders = foldersOf(parsedStatus.addedPaths);
                      for (const folder of addedFolders) {
                        const folded = foldAsciiCase(folder);
                        const set = (spellings.get(folded) ?? new Set()).add(folder);
                        spellings.set(folded, set);
                        if (set.size > 1) {
                          return false;
                        }
                      }
                      // Verify every added file and parent folder still has the exact
                      // case-sensitive spelling on disk (catches case-only renames).
                      const dirEntries = new Map<string, ReadonlySet<string>>();
                      for (const relPath of parsedStatus.addedPaths) {
                        const segments = relPath.split("/");
                        let currentDir = toplevel;
                        for (const segment of segments) {
                          let entries = dirEntries.get(currentDir);
                          if (entries === undefined) {
                            const listed = yield* fileSystem
                              .readDirectory(currentDir)
                              .pipe(Effect.orElseSucceed(() => null));
                            if (listed === null) {
                              return false;
                            }
                            entries = new Set(listed);
                            dirEntries.set(currentDir, entries);
                          }
                          if (!entries.has(segment)) {
                            return false;
                          }
                          currentDir = path.join(currentDir, segment);
                        }
                      }
                      return true;
                    });
                    // The conversion fingerprint omits .gitignore, info/exclude
                    // and core.excludesFile. Git status treats staged additions
                    // as tracked, so only --no-index catches new exclusions.
                    const addedPathsStillValid =
                      rulesMatch && parsedStatus.addedPaths.length > 0
                        ? yield* Effect.all(
                            [
                              predictedCheck &&
                              predictedPaths?.length === parsedStatus.addedPaths.length &&
                              predictedPaths.every((path, i) => path === parsedStatus.addedPaths[i])
                                ? Fiber.join(predictedCheck)
                                : checkAddedPaths(parsedStatus.addedPaths),
                              verifyAddedPathsExactCasing,
                            ],
                            { concurrency: 2 },
                          ).pipe(
                            Effect.map(([notIgnored, exactCasing]) => notIgnored && exactCasing),
                          )
                        : rulesMatch;
                    if (addedPathsStillValid && fastRuleSources !== null && fastRules !== null) {
                      verifiedStagedHit.addedPaths = parsedStatus.addedPaths;
                      const hasOtherFastCaches = initialDirNames.some(
                        (entry) =>
                          entry.startsWith(SCRATCH_INDEX_CACHE_PREFIX) &&
                          entry !== expectedCacheName,
                      );
                      const isMissingObjectError = (error: unknown): boolean => {
                        const message =
                          typeof error === "object" && error !== null
                            ? "detail" in error && typeof error.detail === "string"
                              ? error.detail
                              : "message" in error && typeof error.message === "string"
                                ? error.message
                                : ""
                            : "";
                        return /\b(not a valid object|not a tree|missing tree|bad object|invalid object)\b/iu.test(
                          message,
                        );
                      };
                      const stagedReuseOutcome = yield* input.onCleanTree!(
                        verifiedStagedHit.stagedTreeOid,
                        baseEnv,
                      ).pipe(
                        Effect.map((value) => ({ ok: true as const, value })),
                        Effect.catch((error) =>
                          isMissingObjectError(error)
                            ? Effect.succeed({ ok: false as const })
                            : Effect.fail(error),
                        ),
                      );
                      const postRules = stagedReuseOutcome.ok
                        ? yield* fingerprintRulesAfterUse(rulesInput, fastRuleSources.sources)
                        : null;
                      if (
                        stagedReuseOutcome.ok &&
                        (postRules === "timeout" ||
                          postRules?.fingerprint === fastRules.fingerprint)
                      ) {
                        if (!warm && hasOtherFastCaches) {
                          yield* removeOtherCaches(gitDir, expectedCacheName!);
                        }
                        yield* Effect.annotateCurrentSpan("scratchIndex.seed", "cached_index");
                        return stagedReuseOutcome.value;
                      }
                      // If the reused tree could not be committed (for example,
                      // GC pruned an unreachable tree) or conversion rules
                      // drifted mid-flight, rebuild cold into a fresh index.
                      yield* removeIndexFiles(fast.indexPath);
                      const cold = allocateIndex();
                      yield* input.git(["read-tree", input.tree!], cold.env);
                      yield* stageWith(cold.env);
                      return yield* input.use(cold.env);
                    }
                  }
                } else {
                  const exactTreeParity =
                    statusOk &&
                    !hasUndecodablePath(wave1.treeData.entries.map((entry) => entry.path)) &&
                    (verifiedParityDigestHit ||
                      (wave1.cachedEntries !== null &&
                        !hasUndecodablePath(wave1.cachedEntries.map((entry) => entry.path)) &&
                        entriesMatchTreeExactly(wave1.cachedEntries, wave1.treeData.entries)));
                  if (exactTreeParity) {
                    const untrackedFiles = parseStatusPorcelainUntracked(wave1.statusResult.stdout);
                    if (!hasUndecodablePath(untrackedFiles)) {
                      const fastRuleSources = yield* readRuleSources({
                        ...rulesInput,
                        cwd: input.cwd,
                        toplevel,
                        gitCommonDir,
                        tree: input.tree,
                        treeId,
                        preloadedConfigListing: wave1.configListing,
                        preloadedTreeEntries: wave1.treeData.entries,
                        preloadedTreeFolders: wave1.treeData.folders,
                        preloadedUntrackedFiles: untrackedFiles,
                      });
                      const fastRules =
                        fastRuleSources === null
                          ? null
                          : yield* fingerprintRules(
                              rulesInput,
                              fastRuleSources.sources,
                              fastRuleSources.initialSettings,
                              wave1.prehashedAttributes,
                            );
                      const expectedCacheName =
                        fastRules === null
                          ? null
                          : `${SCRATCH_INDEX_CACHE_PREFIX}${fastRules.fingerprint}-${treeId}`;
                      const seedMatches =
                        fastRuleSources !== null &&
                        fastRules !== null &&
                        !fastRules.sparse &&
                        expectedCacheName !== null &&
                        (seededFromGitIndex
                          ? checkout !== undefined &&
                            fastRules.fingerprint === checkout.fingerprint &&
                            wave1.statusResult.stdout === "" &&
                            input.onCleanTree !== undefined
                          : expectedCacheName === candidateName);
                      rejectReason =
                        checkout && fastRules?.fingerprint === checkout.fingerprint
                          ? "dirty_checkout"
                          : "rules_mismatch";
                      if (seedMatches) {
                        yield* Effect.annotateCurrentSpan(
                          "scratchIndex.seed",
                          checkout
                            ? "fresh_checkout"
                            : verifiedParityDigestHit
                              ? "cached_index"
                              : "warm",
                        );
                        const hasOtherFastCaches = initialDirNames.some(
                          (entry) =>
                            entry.startsWith(SCRATCH_INDEX_CACHE_PREFIX) &&
                            entry !== expectedCacheName,
                        );
                        // Allocate a fresh scratch index path for cold rebuilds so
                        // a surviving `.lock` or Windows sharing lock on `fast.indexPath`
                        // cannot break recovery.
                        const rebuildColdAndUse = Effect.gen(function* () {
                          yield* Effect.annotateCurrentSpan("scratchIndex.seed", "cold");
                          yield* removeIndexFiles(fast.indexPath);
                          const cold = allocateIndex();
                          yield* input.git(["read-tree", input.tree!], cold.env);
                          yield* stageWith(cold.env);
                          const value = yield* input.use(cold.env);
                          return { value, indexPath: cold.indexPath } as const;
                        });

                        if (
                          wave1.statusResult.stdout.length === 0 &&
                          input.onCleanTree !== undefined
                        ) {
                          // Recheck after the callback so an edit during reuse forces a rebuild.
                          const cleanResult = yield* input.onCleanTree(treeId, baseEnv);
                          const postRules = yield* fingerprintRulesAfterUse(
                            rulesInput,
                            fastRuleSources.sources,
                          );
                          if (postRules === "timeout") {
                            return cleanResult;
                          }
                          if (postRules?.fingerprint === fastRules.fingerprint) {
                            let cacheReady = true;
                            if (seededFromGitIndex) {
                              const refreshedDigest = yield* readIndexDigest(
                                gitDir,
                                fast.indexPath,
                              );
                              const renamed = yield* renameWithWindowsRetry(
                                fileSystem,
                                fast.indexPath,
                                path.join(gitDir, expectedCacheName),
                              ).pipe(
                                Effect.as(true),
                                Effect.orElseSucceed(() => false),
                              );
                              cacheReady = renamed;
                              if (renamed) {
                                rememberVerifiedHeadParityDigest(refreshedDigest, treeId);
                                if (checkout && refreshedDigest === checkout.indexDigest) {
                                  checkout.cacheReady = true;
                                  yield* syncRefreshedCheckout(checkout);
                                }
                              }
                            } else {
                              rememberVerifiedHeadParityDigest(privateIndexDigest, treeId);
                            }
                            if (!warm && cacheReady && hasOtherFastCaches) {
                              yield* removeOtherCaches(gitDir, expectedCacheName);
                            }
                            return cleanResult;
                          }
                          return (yield* rebuildColdAndUse).value;
                        }

                        // Dirty repo with verified HEAD-parity warm index: stage directly.
                        // If warm staging fails for a non-timeout, non-workspace reason
                        // (for example, a corrupt or locked seeded index), rebuild cold
                        // into a fresh index path instead of aborting the checkpoint.
                        const fastStageSucceeded = yield* stageWith(fast.env).pipe(
                          Effect.as(true),
                          Effect.catch((error) =>
                            isGitTimeoutError(error) || isWorkspaceStagingError(error)
                              ? Effect.fail(error)
                              : Effect.succeed(false),
                          ),
                        );
                        if (!fastStageSucceeded) {
                          return (yield* rebuildColdAndUse).value;
                        }
                        const [useOutcome, initialPostRules] = yield* Effect.all(
                          [
                            input.use(fast.env).pipe(
                              Effect.map((value) => ({
                                value,
                                rebuiltCold: false as const,
                                indexPath: fast.indexPath,
                              })),
                              Effect.catch((error) =>
                                isGitTimeoutError(error)
                                  ? Effect.fail(error)
                                  : rebuildColdAndUse.pipe(
                                      Effect.map((rebuilt) => ({
                                        value: rebuilt.value,
                                        rebuiltCold: true as const,
                                        indexPath: rebuilt.indexPath,
                                      })),
                                    ),
                              ),
                            ),
                            fingerprintRulesAfterUse(rulesInput, fastRuleSources.sources),
                          ],
                          { concurrency: 2 },
                        );
                        const postRules = useOutcome.rebuiltCold
                          ? yield* fingerprintRulesAfterUse(rulesInput, fastRuleSources.sources)
                          : initialPostRules;
                        if (postRules === "timeout") {
                          return useOutcome.value;
                        }
                        if (postRules?.fingerprint !== fastRules.fingerprint) {
                          if (useOutcome.rebuiltCold) {
                            return useOutcome.value;
                          }
                          return (yield* rebuildColdAndUse).value;
                        }
                        const stagedTreeOid = input.extractStagedTreeOid?.(useOutcome.value);
                        const savedDigest =
                          typeof stagedTreeOid === "string" && stagedTreeOid.length > 0
                            ? yield* readIndexDigest(gitDir, useOutcome.indexPath)
                            : null;
                        const renamed = yield* renameWithWindowsRetry(
                          fileSystem,
                          useOutcome.indexPath,
                          path.join(gitDir, expectedCacheName),
                        ).pipe(
                          Effect.as(true),
                          Effect.orElseSucceed(() => false),
                        );
                        if (renamed) {
                          if (
                            savedDigest !== null &&
                            typeof stagedTreeOid === "string" &&
                            stagedTreeOid.length > 0
                          ) {
                            rememberVerifiedStagedIndexEntry(savedDigest, treeId, {
                              stagedTreeOid,
                              rulesFingerprint: fastRules.fingerprint,
                            });
                          }
                          if (!warm && hasOtherFastCaches) {
                            yield* removeOtherCaches(gitDir, expectedCacheName);
                          }
                        }
                        return useOutcome.value;
                      }
                    }
                  }
                }
              }
              if (preloadedLinkedCache === undefined) {
                yield* removeIndexFiles(fast.indexPath);
              }
            }
          }
          if (candidateName === undefined) {
            yield* Effect.annotateCurrentSpan(
              "scratchIndex.seed_reject_reason",
              staleCheckout ? "checkout_mismatch" : rejectReason,
            );
          }
        }

        const allocateListingTreeIndex = () => {
          const nextIndexPath = path.join(gitCommonDir, scratchIndexFileName("preview"));
          allocatedIndexPaths.push(nextIndexPath);
          const nextEnv: NodeJS.ProcessEnv = { ...baseEnv, GIT_INDEX_FILE: nextIndexPath };
          return { indexPath: nextIndexPath, env: nextEnv } as const;
        };
        const prebuiltTreeIndex = input.tree !== null ? allocateListingTreeIndex() : undefined;
        let prebuiltTreeIndexReady = false;
        let prebuiltTreeIndexConsumed = false;
        const ruleSourcesResult = yield* readRuleSources({
          trackedFoldersOnly: freshCheckpoint,
          ...rulesInput,
          cwd: input.cwd,
          toplevel,
          gitCommonDir,
          tree: input.tree,
          treeId,
          ...(prebuiltTreeIndex !== undefined
            ? {
                reuseTreeIndexPath: prebuiltTreeIndex.indexPath,
                onReuseTreeIndexReady: () => {
                  prebuiltTreeIndexReady = true;
                },
              }
            : {}),
          ...(preloadedConfigListing !== undefined ? { preloadedConfigListing } : {}),
          ...(preloadedTreeEntries !== undefined ? { preloadedTreeEntries } : {}),
          ...(preloadedTreeFolders !== undefined ? { preloadedTreeFolders } : {}),
        });
        const sources = ruleSourcesResult?.sources ?? null;
        const rules =
          ruleSourcesResult === null
            ? null
            : yield* fingerprintRules(
                rulesInput,
                ruleSourcesResult.sources,
                ruleSourcesResult.initialSettings,
              );
        const cachePrefix =
          rules === null ? null : `${SCRATCH_INDEX_CACHE_PREFIX}${rules.fingerprint}`;
        // A checkpoint's cache names the tree it was staged over: a file it
        // holds that is not in that tree went in as a new file.
        const cacheName =
          cachePrefix === null
            ? null
            : stagesWholeCheckout && treeId !== null
              ? `${cachePrefix}-${treeId}`
              : cachePrefix;

        let hasOtherCaches = true;
        /** The checkout's cache under these rules, and the tree it was staged over when known. */
        const findCache = Effect.gen(function* () {
          if (cachePrefix === null) {
            return null;
          }
          const names = yield* fileSystem
            .readDirectory(gitDir)
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
          hasOtherCaches = names.some(
            (entry) => entry.startsWith(SCRATCH_INDEX_CACHE_PREFIX) && entry !== cacheName,
          );
          const name =
            names.find((entry) => entry === cacheName) ??
            names.find((entry) => entry === cachePrefix || entry.startsWith(`${cachePrefix}-`));
          if (name === undefined) {
            return null;
          }
          const stagedOver = name.slice(cachePrefix.length + 1);
          return {
            name,
            path: path.join(gitDir, name),
            stagedOver: stagedOver.length > 0 ? stagedOver : null,
          };
        });

        const consumePreloadedLinkedCache = (
          expectedCacheName?: string,
        ): Effect.Effect<PreloadedLinkedCache | undefined> => {
          const current = preloadedLinkedCache;
          preloadedLinkedCache = undefined;
          if (current === undefined) {
            return Effect.succeed(undefined);
          }
          if (expectedCacheName !== undefined && current.cacheName === expectedCacheName) {
            return Effect.succeed(current);
          }
          return removeIndexFiles(current.indexPath).pipe(Effect.as(undefined));
        };

        /**
         * Stages the whole checkout over the cache, keeping only what a cold
         * build would stage the same way, so files never committed keep their
         * stat data too. Null when it could not be done and the index must be
         * built cold into a fresh scratch path.
         */
        const stageOverCache = (
          cache: {
            readonly name: string;
            readonly path: string;
            readonly stagedOver: string | null;
          },
          tree: string,
          ruleSources: RuleSources,
          ruleSet: Rules,
          preloaded?: {
            readonly indexPath: string;
            readonly env: NodeJS.ProcessEnv;
            readonly cachedEntries: ReadonlyArray<IndexEntry>;
          },
        ) =>
          Effect.gen(function* () {
            const warm =
              preloaded !== undefined
                ? { indexPath: preloaded.indexPath, env: preloaded.env }
                : allocateIndex();
            const prepared = yield* recoverNonTimeout(
              Effect.gen(function* () {
                let cached: ReadonlyArray<IndexEntry>;
                if (preloaded !== undefined) {
                  cached = preloaded.cachedEntries;
                } else {
                  const seeded = yield* seedIndexFromFile(
                    cache.path,
                    warm.indexPath,
                    cacheSeedMode,
                  );
                  if (!seeded) {
                    return null;
                  }
                  cached = parseEntries(yield* listingWith(warm.env, ["ls-files", "-s", "-z"]), 1);
                }
                if (
                  hasUndecodablePath(cached.map((entry) => entry.path)) ||
                  hasUndecodablePath(ruleSources.treeEntries.map((entry) => entry.path)) ||
                  hasUndecodablePath(ruleSources.untrackedFiles)
                ) {
                  return null;
                }
                const inTree = new Map(ruleSources.treeEntries.map((entry) => [entry.path, entry]));
                const untracked = new Set(ruleSources.untrackedFiles);
                const extras = cached.filter((entry) => !inTree.has(entry.path));
                // Unknown, or staged over another tree: what that tree held went in as tracked.
                const leftTree =
                  extras.length === 0 || cache.stagedOver === tree
                    ? new Set<string>()
                    : cache.stagedOver === null
                      ? null
                      : new Set(
                          splitNul(
                            yield* listingWith(warm.env, [
                              "diff-tree",
                              "-r",
                              "-z",
                              "--name-only",
                              "--diff-filter=D",
                              cache.stagedOver,
                              tree,
                            ]),
                          ),
                        );
                // Under `core.ignorecase` git files a new file under the spelling
                // of its folder the index already has, which in a cold build is
                // the tree's or the first one staged: keep a cached file only
                // where its folders are spelled one way.
                const spellings = new Map<string, Set<string>>();
                if (ruleSet.ignoreCase) {
                  for (const folder of foldersOf([...inTree.keys(), ...untracked])) {
                    const folded = foldAsciiCase(folder);
                    spellings.set(folded, (spellings.get(folded) ?? new Set()).add(folder));
                  }
                }
                const respelledFolder = (file: string) =>
                  ruleSet.ignoreCase &&
                  foldersOf([file]).some((folder) => {
                    const spelled = spellings.get(foldAsciiCase(folder));
                    return spelled !== undefined && (spelled.size > 1 || !spelled.has(folder));
                  });
                const drop = extras
                  .filter(
                    (entry) =>
                      leftTree === null ||
                      leftTree.has(entry.path) ||
                      !untracked.has(entry.path) ||
                      // Under `core.symlinks=false` git keeps a link's type for
                      // the file that replaces it.
                      entry.mode === SYMLINK_MODE ||
                      respelledFolder(entry.path),
                  )
                  .map((entry) => entry.path);
                const cachedByPath = new Map(cached.map((entry) => [entry.path, entry]));
                const fromTree = ruleSources.treeEntries.filter((entry) => {
                  const inCache = cachedByPath.get(entry.path);
                  return (
                    inCache === undefined ||
                    inCache.mode !== entry.mode ||
                    inCache.oid !== entry.oid
                  );
                });
                if (drop.length > 0) {
                  yield* input.git(["update-index", "--force-remove", "-z", "--stdin"], warm.env, {
                    stdin: joinNul(drop),
                  });
                }
                if (fromTree.length > 0) {
                  yield* input.git(["update-index", "-z", "--index-info"], warm.env, {
                    stdin: fromTree
                      .map((entry) => `${entry.mode} ${entry.oid}\t${entry.path}\0`)
                      .join(""),
                  });
                }
                const dropped = new Set(drop);
                return extras.map((entry) => entry.path).filter((file) => !dropped.has(file));
              }),
              null,
            );
            if (prepared === null) {
              yield* removeIndexFiles(warm.indexPath);
              return null;
            }
            const staged = yield* stageWith(warm.env).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                isGitTimeoutError(error) || isWorkspaceStagingError(error)
                  ? Effect.fail(error)
                  : Effect.succeed(false),
              ),
            );
            if (!staged) {
              yield* removeIndexFiles(warm.indexPath);
              return null;
            }
            if (prepared.length === 0) {
              return warm;
            }
            // An ignore rule added since the listing: a cold build would not stage the file now.
            const ignoreCheckOk = yield* recoverNonTimeout(
              Effect.gen(function* () {
                const result = yield* input.git(
                  ["check-ignore", "--no-index", "-z", "--stdin"],
                  warm.env,
                  {
                    stdin: joinNul(prepared),
                    allowNonZeroExit: true,
                    maxOutputBytes: LISTING_MAX_OUTPUT_BYTES,
                  },
                );
                // 1: none of them is ignored. Truncation or other exits fall back cold.
                if (
                  result.stdoutTruncated === true ||
                  (result.exitCode !== undefined && result.exitCode !== 0 && result.exitCode !== 1)
                ) {
                  return false;
                }
                const ignored = splitNul(result.stdout);
                if (ignored.length > 0) {
                  yield* input.git(["update-index", "--force-remove", "-z", "--stdin"], warm.env, {
                    stdin: joinNul(ignored),
                  });
                }
                return true;
              }),
              false,
            );
            if (!ignoreCheckOk) {
              yield* removeIndexFiles(warm.indexPath);
              return null;
            }
            return warm;
          });

        /** Builds the index, from the cache when there is a usable one. */
        const build = (
          warmFrom: {
            readonly name: string;
            readonly path: string;
            readonly stagedOver: string | null;
          } | null,
        ) =>
          Effect.gen(function* () {
            if (warmFrom !== null && input.tree !== null) {
              if (stagesWholeCheckout && sources !== null && rules !== null && !rules.sparse) {
                const preloaded = yield* consumePreloadedLinkedCache(warmFrom.name);
                if (treeId !== null) {
                  const staged = yield* stageOverCache(warmFrom, treeId, sources, rules, preloaded);
                  if (staged !== null) {
                    return { warm: true as const, indexPath: staged.indexPath, env: staged.env };
                  }
                } else if (preloaded !== undefined) {
                  yield* removeIndexFiles(preloaded.indexPath);
                }
              } else {
                yield* consumePreloadedLinkedCache();
                const warm = allocateIndex();
                const seeded = yield* seedIndexFromFile(
                  warmFrom.path,
                  warm.indexPath,
                  cacheSeedMode,
                );
                const loaded = seeded
                  ? yield* recoverNonTimeout(
                      input
                        .git(["read-tree", "-m", "-i", input.tree], warm.env)
                        .pipe(Effect.as(true)),
                      false,
                    )
                  : false;
                if (loaded) {
                  if (input.stageCheckout === true) {
                    const staged = yield* stageWith(warm.env).pipe(
                      Effect.as(true),
                      Effect.catch((error) =>
                        isGitTimeoutError(error) || isWorkspaceStagingError(error)
                          ? Effect.fail(error)
                          : Effect.succeed(false),
                      ),
                    );
                    if (!staged) {
                      yield* removeIndexFiles(warm.indexPath);
                    } else {
                      return { warm: true as const, indexPath: warm.indexPath, env: warm.env };
                    }
                  } else {
                    return { warm: true as const, indexPath: warm.indexPath, env: warm.env };
                  }
                } else {
                  yield* removeIndexFiles(warm.indexPath);
                }
              }
            } else {
              yield* consumePreloadedLinkedCache();
            }
            // Reuse the read-tree index built during `listUntracked` on the
            // first cold build (skipping a duplicate `git read-tree`); allocate
            // a fresh scratch path on any retry so a surviving `.lock` or
            // Windows sharing lock from an earlier attempt cannot interfere.
            let cold: { readonly indexPath: string; readonly env: NodeJS.ProcessEnv };
            if (
              input.tree !== null &&
              prebuiltTreeIndex !== undefined &&
              prebuiltTreeIndexReady &&
              !prebuiltTreeIndexConsumed
            ) {
              prebuiltTreeIndexConsumed = true;
              cold = prebuiltTreeIndex;
            } else {
              cold = allocateIndex();
              if (input.tree !== null) {
                yield* input.git(["read-tree", input.tree], cold.env);
              }
            }
            if (input.stageCheckout === true) {
              yield* stageWith(cold.env);
            }
            return { warm: false as const, indexPath: cold.indexPath, env: cold.env };
          });

        if (warm !== undefined && (sources === null || rules === null || cacheName === null)) {
          yield* consumePreloadedLinkedCache();
          return warm.uncacheableResult;
        }

        // Never apply a tracked-only fingerprint to an existing index.
        const built = yield* build(freshCheckpoint ? null : yield* findCache);
        if (built.warm) yield* Effect.annotateCurrentSpan("scratchIndex.seed", "warm");
        if (sources === null || rules === null || cacheName === null) {
          return yield* built.warm && stagesWholeCheckout
            ? input.use(built.env).pipe(
                Effect.catch((error) =>
                  isGitTimeoutError(error)
                    ? Effect.fail(error)
                    : Effect.gen(function* () {
                        yield* removeIndexFiles(built.indexPath);
                        const cold = yield* build(null);
                        return yield* input.use(cold.env);
                      }),
                ),
              )
            : input.use(built.env);
        }
        // A cached entry may name an object git has since pruned (a snapshot
        // of a deleted thread, a diff never committed): only a cold build
        // writes every object again. When `stagesWholeCheckout` is true,
        // `stage` already finished before `use`, so post-stage rule
        // verification can overlap `use` (re-verifying afterwards if a cold
        // retry ran). When `use` itself stages files (e.g. commit previews),
        // verify rules strictly after `use` finishes.
        const { useOutcome, postRules } = stagesWholeCheckout
          ? yield* Effect.gen(function* () {
              const [outcome, initialPost] = yield* Effect.all(
                [
                  built.warm
                    ? input.use(built.env).pipe(
                        Effect.map((value) => ({
                          value,
                          rebuiltCold: false as const,
                          indexPath: built.indexPath,
                        })),
                        Effect.catch((error) =>
                          isGitTimeoutError(error)
                            ? Effect.fail(error)
                            : Effect.gen(function* () {
                                yield* removeIndexFiles(built.indexPath);
                                const cold = yield* build(null);
                                const value = yield* input.use(cold.env);
                                return {
                                  value,
                                  rebuiltCold: true as const,
                                  indexPath: cold.indexPath,
                                };
                              }),
                        ),
                      )
                    : input.use(built.env).pipe(
                        Effect.map((value) => ({
                          value,
                          rebuiltCold: false as const,
                          indexPath: built.indexPath,
                        })),
                      ),
                  fingerprintRulesAfterUse(rulesInput, sources),
                ],
                { concurrency: 2 },
              );
              const verifiedPost = outcome.rebuiltCold
                ? yield* fingerprintRulesAfterUse(rulesInput, sources)
                : initialPost;
              return { useOutcome: outcome, postRules: verifiedPost };
            })
          : yield* Effect.gen(function* () {
              const value = yield* input.use(built.env);
              const verifiedPost = yield* fingerprintRulesAfterUse(rulesInput, sources);
              return {
                useOutcome: { value, rebuiltCold: false as const, indexPath: built.indexPath },
                postRules: verifiedPost,
              };
            });
        if (postRules === "timeout") {
          return useOutcome.value;
        }
        if (postRules?.fingerprint !== rules.fingerprint) {
          // The rules moved while git staged under them: a warm index may
          // hold blobs from the old ones. Only a cold index is trusted.
          if (!built.warm || useOutcome.rebuiltCold) {
            return useOutcome.value;
          }
          yield* removeIndexFiles(built.indexPath);
          const cold = yield* build(null);
          return yield* input.use(cold.env);
        }
        const stagedTreeOid =
          stagesWholeCheckout && treeId !== null
            ? input.extractStagedTreeOid?.(useOutcome.value)
            : undefined;
        // A clean tree proves that every staged folder was fingerprinted.
        // For a dirty tree check the actual staged directories. Never reuse
        // blobs from a folder whose attributes we missed before staging.
        if (freshCheckpoint && stagedTreeOid !== treeId) {
          const folders =
            stagedTreeOid && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(stagedTreeOid)
              ? yield* listingWith(baseEnv, [
                  "ls-tree",
                  "-d",
                  "-r",
                  "-z",
                  "--full-tree",
                  stagedTreeOid,
                ]).pipe(
                  // ls-tree -d also lists gitlinks. They have no child paths in our index.
                  Effect.map((stdout) =>
                    parseEntries(stdout, 2)
                      .filter((entry) => entry.mode !== "160000")
                      .map((entry) => entry.path),
                  ),
                  Effect.orElseSucceed(() => null),
                )
              : null;
          const covered = new Set(foldersOf(sources.treeEntries.map((entry) => entry.path)));
          if (
            !folders ||
            hasUndecodablePath(folders) ||
            folders.some((folder) => !covered.has(folder))
          ) {
            if (needsUntrackedListing.size >= 32)
              needsUntrackedListing.delete(needsUntrackedListing.keys().next().value!);
            needsUntrackedListing.add(gitDirKey);
            return useOutcome.value;
          }
        }
        const savedDigest =
          typeof stagedTreeOid === "string" && stagedTreeOid.length > 0
            ? yield* readIndexDigest(gitDir, useOutcome.indexPath)
            : null;
        if (warm && inFlightWarmByGitDir.get(gitDirKey) !== warm.build) return useOutcome.value;
        // Only a foreground capture removes older caches once the replacement lands.
        const renamed = yield* renameWithWindowsRetry(
          fileSystem,
          useOutcome.indexPath,
          path.join(gitDir, cacheName),
        ).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (renamed) {
          needsUntrackedListing.delete(gitDirKey);
          if (
            treeId !== null &&
            savedDigest !== null &&
            typeof stagedTreeOid === "string" &&
            stagedTreeOid.length > 0
          ) {
            rememberVerifiedStagedIndexEntry(savedDigest, treeId, {
              stagedTreeOid,
              rulesFingerprint: rules.fingerprint,
            });
          }
          if (!warm && hasOtherCaches) {
            yield* removeOtherCaches(gitDir, cacheName);
          }
        }
        return useOutcome.value;
      }).pipe(Effect.scoped, Effect.ensuring(cleanupAllAllocated));
      if (warm || !input.stageCheckout) return yield* run;
      // Foreground captures may overlap. Only the last one releases the checkout for warming.
      return yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          foregroundStages.set(gitDirKey, (foregroundStages.get(gitDirKey) ?? 0) + 1),
        ),
        () => run,
        () =>
          Effect.sync(() => {
            const remaining = foregroundStages.get(gitDirKey)! - 1;
            if (remaining === 0) foregroundStages.delete(gitDirKey);
            else foregroundStages.set(gitDirKey, remaining);
          }),
      );
    });

  const withScratchIndex = <A, E, R, GitError>(
    input: ScratchIndexInput<A, E, R, GitError>,
  ): Effect.Effect<A, E | GitError, R> =>
    withScratchIndexInternal(input).pipe(Effect.withSpan("scratchIndex.stage"));

  /**
   * Single-flight background cache pre-warmer for a checkout. Skips immediately
   * when a cache for the current tree already exists; otherwise builds the
   * scratch-index cache without writing any commits or refs.
   */
  const warmScratchIndex = <GitError>(
    input: WarmScratchIndexInput<GitError>,
  ): Effect.Effect<void, GitError> =>
    Effect.gen(function* () {
      const baseEnv = input.env ?? {};
      const dirs = yield* resolveCheckoutDirsForScratch({
        cwd: input.cwd,
        tree: input.tree,
        env: baseEnv,
        git: input.git,
        ...(input.precomputedDirs !== undefined ? { precomputedDirs: input.precomputedDirs } : {}),
      });
      if (dirs.showPrefix !== "" || dirs.treeId === null || input.tree === null) {
        return;
      }
      const tree = input.tree;
      const treeId = dirs.treeId;
      const gitDirKey = checkoutPathKey(dirs.gitDir);
      // Reserve `dirs.gitDir` atomically before reading the directory so
      // concurrent warm-ups never race past `readDirectory` and build twice.
      yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          if (foregroundStages.has(gitDirKey)) return undefined;
          const existing = inFlightWarmByGitDir.get(gitDirKey);
          if (existing !== undefined) {
            return { owner: false as const, existing };
          }
          const build = {
            treeId,
            done: Deferred.makeUnsafe<void>(),
            cancel: Deferred.makeUnsafe<void>(),
          };
          inFlightWarmByGitDir.set(gitDirKey, build);
          return { owner: true as const, build };
        }),
        (reservation) => {
          if (!reservation)
            return Effect.annotateCurrentSpan("scratchIndex.warm_join", "warm_skipped");
          if (!reservation.owner) {
            return Deferred.await(reservation.existing.done);
          }
          return Effect.gen(function* () {
            const names = yield* fileSystem
              .readDirectory(dirs.gitDir)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
            if (
              names.some(
                (entry) =>
                  entry.startsWith(SCRATCH_INDEX_CACHE_PREFIX) && entry.endsWith(`-${treeId}`),
              )
            ) {
              return;
            }
            yield* withScratchIndexInternal<string | undefined, GitError, never, GitError>(
              {
                cwd: input.cwd,
                purpose: "checkpoint",
                tree,
                ...(input.treeIsHead === true
                  ? {
                      treeIsHead: true,
                      onCleanTree: (oid) => Effect.succeed(oid),
                    }
                  : {}),
                env: baseEnv,
                git: input.git,
                stageCheckout: true,
                use: (env) =>
                  input.git(["write-tree"], env).pipe(Effect.map((r) => r.stdout.trim())),
                extractStagedTreeOid: (oid) => oid,
              },
              { uncacheableResult: undefined, dirs, build: reservation.build },
            );
          }).pipe(Effect.raceFirst(Deferred.await(reservation.build.cancel)));
        },
        (reservation) =>
          reservation?.owner
            ? Effect.suspend(() => {
                if (inFlightWarmByGitDir.get(gitDirKey) === reservation.build) {
                  inFlightWarmByGitDir.delete(gitDirKey);
                }
                return Deferred.succeed(reservation.build.done, undefined).pipe(Effect.asVoid);
              })
            : Effect.void,
      );
    }).pipe(Effect.withSpan("scratchIndex.warm"));

  return { withScratchIndex, warmScratchIndex, recordCheckout, standbyIndexRefreshed } as const;
});
