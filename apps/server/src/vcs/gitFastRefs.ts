/**
 * Fast read-only filesystem reader for standard Git files-backend refs
 * (`HEAD`, `refs/threadlines/checkpoints/*`, `packed-refs`, and legacy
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
      lastEntry = undefined;
      continue;
    }
    const oid = line.slice(0, space);
    const refName = line.slice(space + 1).trim();
    if (!HEX_OID_PATTERN.test(oid) || refName.length === 0) {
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
  return { entries, hasLegacyT3Refs, hasReplaceRefs };
};

export const makeGitFastRefs = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const knownCommits = new Set<string>();
  const commitTreeCache = new Map<string, string>();
  const packedRefsCache = new Map<string, CachedPackedRefs>();

  const commitKey = (gitCommonDir: string, oid: string) => `${gitCommonDir}\0${oid}`;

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
      const commonDirText = yield* fileSystem
        .readFileString(path.join(gitDir, "commondir"))
        .pipe(Effect.orElseSucceed(() => null));
      if (commonDirText !== null && commonDirText.trim().length > 0) {
        const resolvedCommon = yield* fileSystem
          .realPath(path.resolve(gitDir, commonDirText.trim()))
          .pipe(Effect.orElseSucceed(() => null));
        if (resolvedCommon === null) {
          return null;
        }
        gitCommonDir = resolvedCommon;
      } else {
        gitCommonDir = gitDir;
      }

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

      const place = path.relative(gitCommonDir, gitDir).replaceAll("\\", "/");
      return {
        toplevel,
        gitDir,
        gitCommonDir,
        checkoutId: place.length === 0 ? "." : place,
        hasLooseReplaceRefs,
      };
    });

  const readPackedRefs = (gitCommonDir: string): Effect.Effect<ParsedPackedRefs | null> =>
    Effect.gen(function* () {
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
        packedRefsCache.delete(gitCommonDir);
        return { entries: new Map(), hasLegacyT3Refs: false, hasReplaceRefs: false };
      }
      if (info.kind === "error") {
        return null;
      }
      const mtimeMs = Option.map(info.stat.mtime, (date) => date.getTime()).pipe(
        Option.getOrElse(() => 0),
      );
      const size = BigInt(info.stat.size);
      const ino = Option.getOrUndefined(info.stat.ino);
      const cached = packedRefsCache.get(gitCommonDir);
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
      if (packedRefsCache.size >= MAX_PACKED_REFS_CACHE && !packedRefsCache.has(gitCommonDir)) {
        const oldest = packedRefsCache.keys().next().value;
        if (oldest !== undefined) packedRefsCache.delete(oldest);
      }
      packedRefsCache.set(gitCommonDir, { mtimeMs, size, ino, parsed });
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

  return {
    resolveGitDirsFast,
    resolveHeadCommitFast,
    hasCheckpointRefsFast,
    hasNoLegacyT3CheckpointsFast,
    rememberKnownCommit,
    rememberCommitTree,
    getKnownCommitTree,
    resolveKnownCommitTreeFast,
  } as const;
});
