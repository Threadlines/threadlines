/**
 * Fast read-only filesystem reader for standard Git files-backend refs
 * (`HEAD`, `refs/remotes/*`, `refs/threadlines/checkpoints/*`, `packed-refs`, and legacy
 * `refs/t3/checkpoints` presence).
 *
 * Every helper is strictly conservative and returns `undefined` / `false`
 * whenever anything looks non-standard (custom `GIT_*` environment overrides,
 * subdirectory `cwd`, reftable storage, unknown/unverified OIDs, peeled tags,
 * or I/O errors) so `GitVcsDriver` falls back to spawning `git`.
 *
 * @module gitFastRefs
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { CHECKPOINT_REFS_PREFIX, LEGACY_CHECKPOINT_REFS_PREFIX } from "./checkpointRefs.ts";

const HEX_OID_PATTERN = /^[0-9a-f]{40,64}$/i;
const SAFE_CHECKPOINT_REF_PATTERN = new RegExp(
  `^${CHECKPOINT_REFS_PREFIX.replaceAll("/", "\\/")}\\/[A-Za-z0-9._/-]+$`,
);
const SAFE_BRANCH_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const stripLineEnding = (value: string): string => value.replace(/\r?\n$/u, "");

export const isSafeBranchName = (branchName: string): boolean => {
  if (branchName.length === 0 || branchName.startsWith("/") || branchName.endsWith("/")) {
    return false;
  }
  const segments = branchName.split("/");
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      !segment.includes("..") &&
      SAFE_BRANCH_SEGMENT_PATTERN.test(segment),
  );
};
const MAX_KNOWN_COMMITS = 1_024;
const MAX_COMMIT_TREES = 512;
const MAX_PACKED_REFS_CACHE = 32;
const PACKED_REFS_RACY_WINDOW_MS = 2_000;

export interface FastGitDirs {
  readonly toplevel: string;
  readonly gitDir: string;
  readonly gitCommonDir: string;
  readonly checkoutId: string;
  readonly hasLooseReplaceRefs: boolean;
}

interface PackedRefEntry {
  readonly oid: string;
  peeled: boolean;
}

interface ParsedPackedRefs {
  readonly entries: ReadonlyMap<string, PackedRefEntry>;
  readonly hasMalformedEntries: boolean;
  readonly hasLegacyT3Refs: boolean;
  readonly hasReplaceRefs: boolean;
}

interface CachedPackedRefs {
  readonly mtimeMs: number;
  readonly size: bigint;
  readonly ino: bigint | undefined;
  readonly parsed: ParsedPackedRefs;
}

const hasGitEnvOverrides = (): boolean =>
  Boolean(
    process.env.GIT_DIR ||
    process.env.GIT_WORK_TREE ||
    process.env.GIT_COMMON_DIR ||
    process.env.GIT_OBJECT_DIRECTORY ||
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
  );

const parsePackedRefsText = (content: string): ParsedPackedRefs => {
  const entries = new Map<string, PackedRefEntry>();
  let hasMalformedEntries = false;
  let hasLegacyT3Refs = false;
  let hasReplaceRefs = false;
  let lastEntry: PackedRefEntry | undefined;
  const legacyPrefix = `${LEGACY_CHECKPOINT_REFS_PREFIX}/`;
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("^")) {
      if (lastEntry !== undefined) {
        lastEntry.peeled = true;
      }
      continue;
    }
    const space = line.indexOf(" ");
    if (space <= 0) {
      hasMalformedEntries = true;
      lastEntry = undefined;
      continue;
    }
    const oid = line.slice(0, space);
    const refName = line.slice(space + 1).trim();
    if (!HEX_OID_PATTERN.test(oid) || refName.length === 0) {
      hasMalformedEntries = true;
      lastEntry = undefined;
      continue;
    }
    const entry: PackedRefEntry = { oid, peeled: false };
    entries.set(refName, entry);
    lastEntry = entry;
    if (refName.startsWith(legacyPrefix)) {
      hasLegacyT3Refs = true;
    }
    if (refName.startsWith("refs/replace/")) {
      hasReplaceRefs = true;
    }
  }
  return { entries, hasMalformedEntries, hasLegacyT3Refs, hasReplaceRefs };
};

const normalizeCacheDirKey = (dir: string): string => {
  const slashes = dir.replaceAll("\\", "/");
  const trimmed =
    slashes.length > 1 && !/^[A-Za-z]:\/$/u.test(slashes) ? slashes.replace(/\/+$/u, "") : slashes;
  return /^[A-Za-z]:\//u.test(trimmed)
    ? `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`
    : trimmed;
};

/**
 * Each read waits for a turn of the event loop, so on a busy server 340
 * worktrees at 32 a time took 12 seconds. Still limited, because each one
 * holds a file open while it is read.
 */
const WORKTREE_HEAD_READ_CONCURRENCY = 256;

export const makeGitFastRefs = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const knownCommits = new Set<string>();
  const commitTreeCache = new Map<string, string>();
  const packedRefsCache = new Map<string, CachedPackedRefs>();

  const commitKey = (gitCommonDir: string, oid: string) =>
    `${normalizeCacheDirKey(gitCommonDir)}\0${oid}`;

  const rememberKnownCommit = (gitCommonDir: string, oid: string): void => {
    if (!HEX_OID_PATTERN.test(oid)) return;
    const key = commitKey(gitCommonDir, oid);
    if (knownCommits.has(key)) {
      knownCommits.delete(key);
    } else if (knownCommits.size >= MAX_KNOWN_COMMITS) {
      const oldest = knownCommits.values().next().value;
      if (oldest !== undefined) knownCommits.delete(oldest);
    }
    knownCommits.add(key);
  };

  const isKnownCommit = (gitCommonDir: string, oid: string): boolean =>
    knownCommits.has(commitKey(gitCommonDir, oid));

  const rememberCommitTree = (gitCommonDir: string, commitOid: string, treeOid: string): void => {
    if (!HEX_OID_PATTERN.test(commitOid) || !HEX_OID_PATTERN.test(treeOid)) return;
    rememberKnownCommit(gitCommonDir, commitOid);
    const key = commitKey(gitCommonDir, commitOid);
    if (commitTreeCache.has(key)) {
      commitTreeCache.delete(key);
    } else if (commitTreeCache.size >= MAX_COMMIT_TREES) {
      const oldest = commitTreeCache.keys().next().value;
      if (oldest !== undefined) commitTreeCache.delete(oldest);
    }
    commitTreeCache.set(key, treeOid);
  };

  const getKnownCommitTree = (gitCommonDir: string, commitOid: string): string | undefined => {
    const key = commitKey(gitCommonDir, commitOid);
    const tree = commitTreeCache.get(key);
    if (tree !== undefined) {
      commitTreeCache.delete(key);
      commitTreeCache.set(key, tree);
    }
    return tree;
  };

  const checkFilesBackend = (gitDir: string, gitCommonDir: string) =>
    Effect.gen(function* () {
      // Confirm standard files-backend layout (HEAD + refs dir, no reftable,
      // and no shared-clone alternates store that could prune remembered OIDs).
      const [headExists, refsExists, reftableExists, alternatesExists, hasLooseReplaceRefs] =
        yield* Effect.all(
          [
            fileSystem.exists(path.join(gitDir, "HEAD")).pipe(Effect.orElseSucceed(() => false)),
            fileSystem
              .exists(path.join(gitCommonDir, "refs"))
              .pipe(Effect.orElseSucceed(() => false)),
            fileSystem
              .exists(path.join(gitCommonDir, "reftable"))
              .pipe(Effect.orElseSucceed(() => true)),
            fileSystem
              .exists(path.join(gitCommonDir, "objects", "info", "alternates"))
              .pipe(Effect.orElseSucceed(() => true)),
            fileSystem
              .exists(path.join(gitCommonDir, "refs", "replace"))
              .pipe(Effect.orElseSucceed(() => true)),
          ],
          { concurrency: "unbounded" },
        );
      if (!headExists || !refsExists || reftableExists || alternatesExists) {
        return null;
      }

      return { hasLooseReplaceRefs };
    });

  const resolveGitDirsFast = (cwd: string): Effect.Effect<FastGitDirs | null> =>
    Effect.gen(function* () {
      if (hasGitEnvOverrides()) {
        return null;
      }
      const toplevel = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => null));
      if (toplevel === null) {
        return null;
      }
      const dotGitPath = path.join(toplevel, ".git");
      const dotGitStat = yield* fileSystem.stat(dotGitPath).pipe(Effect.orElseSucceed(() => null));
      if (dotGitStat === null) {
        return null;
      }

      let gitDir: string;
      if (dotGitStat.type === "Directory") {
        // Resolve realPath so a symlinked `.git` directory still resolves its
        // own `commondir` (e.g. a symlink to a linked worktree admin dir).
        const resolvedGitDir = yield* fileSystem
          .realPath(dotGitPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (resolvedGitDir === null) {
          return null;
        }
        gitDir = resolvedGitDir;
      } else if (dotGitStat.type === "File") {
        const dotGitText = yield* fileSystem
          .readFileString(dotGitPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (dotGitText === null) {
          return null;
        }
        const match = /^gitdir:\s*(.+)$/mu.exec(dotGitText);
        const rawGitDir = match?.[1]?.trim();
        if (!rawGitDir) {
          return null;
        }
        const resolvedGitDir = yield* fileSystem
          .realPath(path.resolve(toplevel, rawGitDir))
          .pipe(Effect.orElseSucceed(() => null));
        if (resolvedGitDir === null) {
          return null;
        }
        gitDir = resolvedGitDir;
      } else {
        return null;
      }

      let gitCommonDir: string;
      const commonDirResult = yield* fileSystem.readFileString(path.join(gitDir, "commondir")).pipe(
        Effect.map((text) => ({ kind: "present" as const, text: text.trim() })),
        Effect.catch((error) =>
          Effect.succeed(
            error.reason._tag === "NotFound"
              ? ({ kind: "missing" } as const)
              : ({ kind: "error" } as const),
          ),
        ),
      );
      if (commonDirResult.kind === "error") {
        return null;
      }
      if (commonDirResult.kind === "present") {
        if (commonDirResult.text.length === 0) {
          return null;
        }
        const resolvedCommon = yield* fileSystem
          .realPath(path.resolve(gitDir, commonDirResult.text))
          .pipe(Effect.orElseSucceed(() => null));
        if (resolvedCommon === null) {
          return null;
        }
        gitCommonDir = resolvedCommon;
      } else {
        gitCommonDir = gitDir;
      }

      const backend = yield* checkFilesBackend(gitDir, gitCommonDir);
      if (!backend) return null;

      const place = path.relative(gitCommonDir, gitDir).replaceAll("\\", "/");
      return {
        toplevel,
        gitDir,
        gitCommonDir,
        checkoutId: place.length === 0 ? "." : place,
        hasLooseReplaceRefs: backend.hasLooseReplaceRefs,
      };
    });

  const readPackedRefs = (gitCommonDir: string): Effect.Effect<ParsedPackedRefs | null> =>
    Effect.gen(function* () {
      const cacheKey = normalizeCacheDirKey(gitCommonDir);
      const packedPath = path.join(gitCommonDir, "packed-refs");
      const info = yield* fileSystem.stat(packedPath).pipe(
        Effect.map((stat) => ({ kind: "present" as const, stat })),
        Effect.catch((error) =>
          Effect.succeed(
            error.reason._tag === "NotFound"
              ? ({ kind: "missing" } as const)
              : ({ kind: "error" } as const),
          ),
        ),
      );
      if (info.kind === "missing") {
        packedRefsCache.delete(cacheKey);
        return {
          entries: new Map(),
          hasMalformedEntries: false,
          hasLegacyT3Refs: false,
          hasReplaceRefs: false,
        };
      }
      if (info.kind === "error") {
        return null;
      }
      const mtimeMs = Option.map(info.stat.mtime, (date) => date.getTime()).pipe(
        Option.getOrElse(() => 0),
      );
      const size = BigInt(info.stat.size);
      const ino = Option.getOrUndefined(info.stat.ino);
      const cached = packedRefsCache.get(cacheKey);
      if (
        cached !== undefined &&
        cached.mtimeMs === mtimeMs &&
        cached.size === size &&
        cached.ino === ino &&
        Date.now() - mtimeMs > PACKED_REFS_RACY_WINDOW_MS
      ) {
        return cached.parsed;
      }
      const text = yield* fileSystem
        .readFileString(packedPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (text === null) {
        return null;
      }
      const parsed = parsePackedRefsText(text);
      if (packedRefsCache.size >= MAX_PACKED_REFS_CACHE && !packedRefsCache.has(cacheKey)) {
        const oldest = packedRefsCache.keys().next().value;
        if (oldest !== undefined) packedRefsCache.delete(oldest);
      }
      packedRefsCache.set(cacheKey, { mtimeMs, size, ino, parsed });
      return parsed;
    });

  const resolveHeadCommitFast = (
    cwd: string,
  ): Effect.Effect<{ readonly dirs: FastGitDirs; readonly headCommit: string } | undefined> =>
    Effect.gen(function* () {
      const dirs = yield* resolveGitDirsFast(cwd);
      if (dirs === null) {
        return undefined;
      }
      const headRaw = yield* fileSystem
        .readFileString(path.join(dirs.gitDir, "HEAD"))
        .pipe(Effect.orElseSucceed(() => null));
      if (headRaw === null) {
        return undefined;
      }
      const trimmed = headRaw.trim();
      let candidateOid: string | undefined;
      if (HEX_OID_PATTERN.test(trimmed)) {
        candidateOid = trimmed;
      } else if (trimmed.startsWith("ref:")) {
        const refName = trimmed.slice(4).trim();
        if (
          !refName.startsWith("refs/heads/") ||
          refName.includes("..") ||
          refName.includes("\\") ||
          refName.endsWith(".invalid")
        ) {
          return undefined;
        }
        const loose = yield* fileSystem.readFileString(path.join(dirs.gitCommonDir, refName)).pipe(
          Effect.map((text) => ({ kind: "present" as const, text: text.trim() })),
          Effect.catch((error) =>
            Effect.succeed(
              error.reason._tag === "NotFound"
                ? ({ kind: "missing" } as const)
                : ({ kind: "error" } as const),
            ),
          ),
        );
        if (loose.kind === "present") {
          if (HEX_OID_PATTERN.test(loose.text)) {
            candidateOid = loose.text;
          } else {
            return undefined;
          }
        } else if (loose.kind === "missing") {
          const packed = yield* readPackedRefs(dirs.gitCommonDir);
          const entry = packed?.entries.get(refName);
          if (entry !== undefined && !entry.peeled && HEX_OID_PATTERN.test(entry.oid)) {
            candidateOid = entry.oid;
          } else {
            return undefined;
          }
        } else {
          return undefined;
        }
      }
      if (candidateOid === undefined || !isKnownCommit(dirs.gitCommonDir, candidateOid)) {
        return undefined;
      }
      return { dirs, headCommit: candidateOid };
    });

  const hasCheckpointRefsFast = <Ref extends string>(
    cwd: string,
    checkpointRefs: ReadonlyArray<Ref>,
  ): Effect.Effect<Map<Ref, boolean> | undefined> =>
    Effect.gen(function* () {
      if (checkpointRefs.length === 0) {
        return new Map<Ref, boolean>();
      }
      for (const ref of checkpointRefs) {
        if (!SAFE_CHECKPOINT_REF_PATTERN.test(ref) || ref.includes("..")) {
          return undefined;
        }
      }
      const dirs = yield* resolveGitDirsFast(cwd);
      if (dirs === null) {
        return undefined;
      }
      const looseResults = yield* Effect.forEach(
        checkpointRefs,
        (ref) =>
          fileSystem.readFileString(path.join(dirs.gitCommonDir, ref)).pipe(
            Effect.map((text) => ({ ref, kind: "present" as const, text: text.trim() })),
            Effect.catch((error) =>
              Effect.succeed(
                error.reason._tag === "NotFound"
                  ? ({ ref, kind: "missing" } as const)
                  : ({ ref, kind: "error" } as const),
              ),
            ),
          ),
        { concurrency: "unbounded" },
      );
      const missingRefs: Array<Ref> = [];
      const result = new Map<Ref, boolean>();
      for (const entry of looseResults) {
        if (entry.kind === "error") {
          return undefined;
        }
        if (entry.kind === "present") {
          if (!HEX_OID_PATTERN.test(entry.text) || !isKnownCommit(dirs.gitCommonDir, entry.text)) {
            return undefined;
          }
          result.set(entry.ref, true);
        } else {
          missingRefs.push(entry.ref);
        }
      }
      if (missingRefs.length > 0) {
        const packed = yield* readPackedRefs(dirs.gitCommonDir);
        if (packed === null) {
          return undefined;
        }
        for (const ref of missingRefs) {
          const packedEntry = packed.entries.get(ref);
          if (packedEntry === undefined) {
            result.set(ref, false);
          } else if (packedEntry.peeled || !isKnownCommit(dirs.gitCommonDir, packedEntry.oid)) {
            return undefined;
          } else {
            result.set(ref, true);
          }
        }
      }
      return result;
    });

  const hasNoLegacyT3CheckpointsFast = (cwd: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const dirs = yield* resolveGitDirsFast(cwd);
      if (dirs === null) {
        return false;
      }
      const [looseExists, packed] = yield* Effect.all(
        [
          fileSystem
            .exists(path.join(dirs.gitCommonDir, LEGACY_CHECKPOINT_REFS_PREFIX))
            .pipe(Effect.orElseSucceed(() => true)),
          readPackedRefs(dirs.gitCommonDir),
        ],
        { concurrency: 2 },
      );
      return !looseExists && packed !== null && !packed.hasLegacyT3Refs;
    });

  const resolveKnownCommitTreeFast = (
    dirs: FastGitDirs,
    commitOid: string,
  ): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      const tree = getKnownCommitTree(dirs.gitCommonDir, commitOid);
      if (tree === undefined || dirs.hasLooseReplaceRefs) {
        return undefined;
      }
      const packed = yield* readPackedRefs(dirs.gitCommonDir);
      if (packed === null || packed.hasReplaceRefs) {
        return undefined;
      }
      return tree;
    });

  /**
   * Returns `true` only when `refs/heads/<branchName>` is proven absent from
   * both loose refs and `packed-refs` on a standard files-backend repository.
   * Returns `false` on any positive match (including symbolic refs or
   * differently-cased loose files on case-insensitive filesystems) or any
   * non-standard setup so the caller falls back to Git.
   */
  const branchNotPresentFast = (cwd: string, branchName: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (!isSafeBranchName(branchName)) {
        return false;
      }
      const dirs = yield* resolveGitDirsFast(cwd);
      if (dirs === null) {
        return false;
      }
      const loosePath = path.join(dirs.gitCommonDir, "refs", "heads", ...branchName.split("/"));
      // Check loose ref BEFORE reading `packed-refs`: `git pack-refs` writes the
      // new `packed-refs` file before unlinking loose refs, so checking loose
      // first prevents missing a branch that moved from loose to packed mid-call.
      const looseResult = yield* fileSystem.lstat(loosePath).pipe(
        Effect.as("present" as const),
        Effect.catch((error) =>
          Effect.succeed(
            error.reason._tag === "NotFound" ? ("missing" as const) : ("error" as const),
          ),
        ),
      );
      if (looseResult !== "missing") {
        return false;
      }
      const packed = yield* readPackedRefs(dirs.gitCommonDir);
      if (packed === null) {
        return false;
      }
      return !packed.entries.has(`refs/heads/${branchName}`);
    });

  /**
   * Returns `true` only when every worktree `HEAD` in a standard files-backend
   * repository is a regular file that is either detached or points directly to
   * a different non-symbolic local branch. Returns `false` on any match,
   * symlink `HEAD`, symbolic branch alias, or unreadable entry so the caller
   * falls back to `git worktree list --porcelain`.
   */
  const noWorktreeOnBranchFast = (cwd: string, branchName: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (!isSafeBranchName(branchName)) {
        return false;
      }
      const dirs = yield* resolveGitDirsFast(cwd);
      if (dirs === null) {
        return false;
      }
      const worktreesDir = path.join(dirs.gitCommonDir, "worktrees");
      const worktreeDirResult = yield* fileSystem.readDirectory(worktreesDir).pipe(
        Effect.map((entries) => ({ kind: "ok" as const, entries })),
        Effect.catch((error) =>
          Effect.succeed(
            error.reason._tag === "NotFound"
              ? ({ kind: "ok" as const, entries: [] as ReadonlyArray<string> } as const)
              : ({ kind: "error" as const } as const),
          ),
        ),
      );
      if (worktreeDirResult.kind !== "ok") {
        return false;
      }
      const headPaths = [
        path.join(dirs.gitCommonDir, "HEAD"),
        ...worktreeDirResult.entries.map((entry) => path.join(worktreesDir, entry, "HEAD")),
      ];
      const checks = yield* Effect.forEach(
        headPaths,
        (headPath) =>
          Effect.gen(function* () {
            const headStat = yield* fileSystem
              .lstat(headPath)
              .pipe(Effect.orElseSucceed(() => null));
            if (headStat === null || headStat.type !== "File") {
              return false;
            }
            const headText = yield* fileSystem
              .readFileString(headPath)
              .pipe(Effect.orElseSucceed(() => null));
            if (headText === null) {
              return false;
            }
            const line = stripLineEnding(headText);
            if (HEX_OID_PATTERN.test(line)) {
              return true;
            }
            if (!line.startsWith("ref: refs/heads/")) {
              return false;
            }
            const otherBranch = line.slice("ref: refs/heads/".length);
            if (!isSafeBranchName(otherBranch) || otherBranch === branchName) {
              return false;
            }
            // Confirm `refs/heads/<otherBranch>` is not a symbolic alias (which
            // could resolve to `refs/heads/<branchName>`). Packed refs never
            // store symbolic refs, so a missing loose file is safe.
            const otherRefPath = path.join(
              dirs.gitCommonDir,
              "refs",
              "heads",
              ...otherBranch.split("/"),
            );
            const refStat = yield* fileSystem.lstat(otherRefPath).pipe(
              Effect.map((stat) => ({ kind: "present" as const, stat })),
              Effect.catch((error) =>
                Effect.succeed(
                  error.reason._tag === "NotFound"
                    ? ({ kind: "missing" } as const)
                    : ({ kind: "error" } as const),
                ),
              ),
            );
            if (refStat.kind === "missing") {
              return true;
            }
            if (refStat.kind !== "present" || refStat.stat.type !== "File") {
              return false;
            }
            const refText = yield* fileSystem
              .readFileString(otherRefPath)
              .pipe(Effect.orElseSucceed(() => null));
            return refText !== null && HEX_OID_PATTERN.test(stripLineEnding(refText));
          }),
        { concurrency: WORKTREE_HEAD_READ_CONCURRENCY },
      );
      return checks.every(Boolean);
    });

  /**
   * Returns `true` only when `worktreePath`'s `HEAD` is a regular file pointing
   * directly to `refs/heads/<targetBranch>` and that loose branch ref is a
   * regular, exact-cased, non-symbolic commit OID file. Returns `false`
   * otherwise so the caller falls back to `git symbolic-ref --quiet HEAD`.
   */
  const verifyWorktreeHeadBranchFast = (
    worktreePath: string,
    targetBranch: string,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (!isSafeBranchName(targetBranch)) {
        return false;
      }
      const dirs = yield* resolveGitDirsFast(worktreePath);
      if (dirs === null) {
        return false;
      }
      const headPath = path.join(dirs.gitDir, "HEAD");
      const refPath = path.join(dirs.gitCommonDir, "refs", "heads", ...targetBranch.split("/"));
      const [headStat, headText, refStat, refText, refRealPath] = yield* Effect.all(
        [
          fileSystem.lstat(headPath).pipe(Effect.orElseSucceed(() => null)),
          fileSystem.readFileString(headPath).pipe(Effect.orElseSucceed(() => null)),
          fileSystem.lstat(refPath).pipe(Effect.orElseSucceed(() => null)),
          fileSystem.readFileString(refPath).pipe(Effect.orElseSucceed(() => null)),
          fileSystem.realPath(refPath).pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: "unbounded" },
      );
      if (
        headStat?.type !== "File" ||
        headText === null ||
        stripLineEnding(headText) !== `ref: refs/heads/${targetBranch}` ||
        refStat?.type !== "File" ||
        refText === null ||
        !HEX_OID_PATTERN.test(stripLineEnding(refText)) ||
        refRealPath === null
      ) {
        return false;
      }
      const normalizedRefReal = refRealPath.replaceAll("\\", "/");
      const normalizedCommon = dirs.gitCommonDir.replaceAll("\\", "/").replace(/\/+$/u, "");
      return normalizedRefReal === `${normalizedCommon}/refs/heads/${targetBranch}`;
    });

  const readRefOids = (
    dirs: Pick<FastGitDirs, "gitDir" | "gitCommonDir" | "hasLooseReplaceRefs">,
    revisions: ReadonlyArray<string>,
    kind: "revision" | "tracking",
  ): Effect.Effect<ReadonlyArray<string | null | undefined>> =>
    Effect.gen(function* () {
      if (revisions.length === 0) {
        return [];
      }
      if (dirs.hasLooseReplaceRefs) {
        return revisions.map(() => undefined);
      }

      const oidPattern =
        kind === "tracking" ? /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu : HEX_OID_PATTERN;
      type LooseOutcome =
        | { readonly kind: "oid"; readonly oid: string }
        | { readonly kind: "need-packed"; readonly refName: string }
        | { readonly kind: "unknown" };

      const readLoose = (refName: string): Effect.Effect<LooseOutcome> =>
        Effect.gen(function* () {
          const loose = yield* fileSystem
            .readFileString(path.join(dirs.gitCommonDir, refName))
            .pipe(
              Effect.map((text) => ({ kind: "present" as const, text: text.trim() })),
              Effect.catch((error) =>
                Effect.succeed(
                  error.reason._tag === "NotFound"
                    ? ({ kind: "missing" } as const)
                    : ({ kind: "error" } as const),
                ),
              ),
            );
          if (loose.kind === "present") {
            return oidPattern.test(loose.text)
              ? { kind: "oid", oid: loose.text }
              : { kind: "unknown" };
          }
          return loose.kind === "missing" ? { kind: "need-packed", refName } : { kind: "unknown" };
        });

      // Read loose refs BEFORE reading `packed-refs` so a concurrent
      // `git pack-refs` (which writes packed-refs before unlinking loose refs)
      // cannot cause a false miss.
      const looseOutcomes = yield* Effect.forEach(
        revisions,
        (revision): Effect.Effect<LooseOutcome> =>
          Effect.gen(function* () {
            if (kind === "tracking") {
              if (!revision.startsWith("refs/remotes/") || !isSafeBranchName(revision)) {
                return { kind: "unknown" };
              }
              return yield* readLoose(revision);
            }
            if (HEX_OID_PATTERN.test(revision)) {
              return { kind: "oid", oid: revision };
            }
            if (revision === "HEAD") {
              const headRaw = yield* fileSystem
                .readFileString(path.join(dirs.gitDir, "HEAD"))
                .pipe(Effect.orElseSucceed(() => null));
              if (headRaw === null) {
                return { kind: "unknown" };
              }
              const trimmed = headRaw.trim();
              if (HEX_OID_PATTERN.test(trimmed)) {
                return { kind: "oid", oid: trimmed };
              }
              if (!trimmed.startsWith("ref:")) {
                return { kind: "unknown" };
              }
              const refName = trimmed.slice(4).trim();
              if (
                !refName.startsWith("refs/heads/") ||
                refName.includes("..") ||
                refName.includes("\\") ||
                refName.endsWith(".invalid")
              ) {
                return { kind: "unknown" };
              }
              return yield* readLoose(refName);
            }
            if (SAFE_CHECKPOINT_REF_PATTERN.test(revision) && !revision.includes("..")) {
              return yield* readLoose(revision);
            }
            return { kind: "unknown" };
          }),
        { concurrency: kind === "tracking" ? 16 : "unbounded" },
      );

      const packed = yield* readPackedRefs(dirs.gitCommonDir);
      if (packed === null || packed.hasReplaceRefs) {
        return revisions.map(() => undefined);
      }

      return looseOutcomes.map((outcome): string | null | undefined => {
        if (outcome.kind === "oid") {
          return outcome.oid;
        }
        if (outcome.kind === "unknown") {
          return undefined;
        }
        const entry = packed.entries.get(outcome.refName);
        if (entry === undefined) {
          return kind === "tracking" && packed.hasMalformedEntries ? undefined : null;
        }
        if (entry.peeled || !oidPattern.test(entry.oid)) {
          return undefined;
        }
        return entry.oid;
      });
    });

  const resolveRefOidsFast = (dirs: FastGitDirs, revisions: readonly string[]) =>
    readRefOids(dirs, revisions, "revision");

  // Status already knows Git's common directory, including for linked worktrees.
  // Remote-tracking refs always live there, independent of the current checkout.
  const resolveRemoteTrackingOidsFast = (
    gitCommonDir: string,
    refs: readonly string[],
  ): Effect.Effect<readonly (string | null | undefined)[]> =>
    Effect.gen(function* () {
      if (hasGitEnvOverrides()) return refs.map(() => undefined);
      const backend = yield* checkFilesBackend(gitCommonDir, gitCommonDir);
      if (!backend) return refs.map(() => undefined);
      return yield* readRefOids(
        { gitDir: gitCommonDir, gitCommonDir, ...backend },
        refs,
        "tracking",
      );
    });

  const resolveRefOidFast = (
    dirs: FastGitDirs,
    revision: string,
  ): Effect.Effect<string | null | undefined> =>
    resolveRefOidsFast(dirs, [revision]).pipe(Effect.map((results) => results[0]));

  return {
    resolveGitDirsFast,
    resolveHeadCommitFast,
    resolveRefOidFast,
    resolveRefOidsFast,
    resolveRemoteTrackingOidsFast,
    hasCheckpointRefsFast,
    hasNoLegacyT3CheckpointsFast,
    rememberKnownCommit,
    rememberCommitTree,
    getKnownCommitTree,
    resolveKnownCommitTreeFast,
    branchNotPresentFast,
    noWorktreeOnBranchFast,
    verifyWorktreeHeadBranchFast,
  } as const;
});
