/**
 * A snapshot of a checkout as it was at an earlier moment.
 *
 * A turn a restart cut off is only captured once the server is back, and the
 * user can have edited its files in between. Credited to the turn, such an
 * edit would be taken back by its Undo. So a file changed since that moment
 * goes into the snapshot as an earlier one has it, and shows as changed after
 * the turn, like any edit made between two turns. So does a file that differs
 * though the turn cannot have changed it, such as one that a new ignore rule
 * hides or shows.
 */
import { randomUUID } from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { VcsProcessExitError, type VcsError } from "@threadlines/contracts";
import * as Effect from "effect/Effect";

import { PlainFs } from "./plainFs.ts";
import type { VcsCheckpointAsOf, VcsStagedCheckpoint } from "./VcsDriver.ts";

const OPERATION = "checkpoints.stageCheckpointAsOf";
const ZERO_OID = /^0+$/;
const MAX_LISTING_BYTES = 64 * 1024 * 1024;

interface CheckpointChange {
  /** Repository-root-relative. */
  readonly path: string;
  /** What the earlier snapshot has there, or null when it has no such file. */
  readonly before: { readonly mode: string; readonly oid: string } | null;
  /** The checkout's content there, or null when it has no such file. */
  readonly after: string | null;
}

/** Runs git where the checkout's objects are, with `env` added to its environment. */
type RunGit = (
  args: ReadonlyArray<string>,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly stdin?: string;
    readonly maxOutputBytes?: number;
  },
) => Effect.Effect<{ readonly stdout: string; readonly stdoutTruncated: boolean }, VcsError>;

function parseChanges(stdout: string): ReadonlyArray<CheckpointChange> {
  const tokens = stdout.split("\0");
  const changes: CheckpointChange[] = [];
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const [mode = "", , oid = "", after = ""] = (tokens[index] ?? "").slice(1).split(" ");
    changes.push({
      path: tokens[index + 1]!,
      before: ZERO_OID.test(oid) ? null : { mode, oid },
      after: ZERO_OID.test(after) ? null : after,
    });
  }
  return changes;
}

/**
 * The changes not made between `sinceMs` and `timeMs`, as far as the times on
 * disk tell. A file renamed or copied into place can keep an old modification
 * time, so the time its record last changed counts too. Moving a folder leaves
 * the files in it alone, so then the folder's time counts:
 *
 * - For a new file, that of every new folder it is in. One older than `sinceMs`
 *   must have been moved from a file that is gone. Otherwise it was there all
 *   along, and an ignore rule hid it.
 * - For a file that differs though it is older than `sinceMs`, that of the
 *   closest folder that is not. (A folder swapped later for another of the same
 *   name goes unnoticed when the files in it changed between the two.)
 *
 * Nothing says when a file was removed, so that counts as made between the two.
 * At worst Undo brings back a file the user removed. The other way around, it
 * would delete what the turn renamed without bringing back the original.
 */
async function changesMadeOutside(
  toplevel: string,
  changes: ReadonlyArray<CheckpointChange>,
  foldersBefore: ReadonlySet<string>,
  { sinceMs, timeMs }: VcsCheckpointAsOf,
): Promise<ReadonlyArray<CheckpointChange>> {
  const seen = new Map<string, Promise<{ at: number; isFolder: boolean } | null>>();
  /** When it last changed, or null when nothing is there. */
  const look = (path: string) => {
    const known = seen.get(path);
    if (known !== undefined) return known;
    const read = PlainFs.lstat(NodePath.join(toplevel, path)).then(
      (info) => ({
        at: Math.floor(Math.max(info.ctimeMs, info.mtimeMs)),
        isFolder: info.isDirectory(),
      }),
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
      },
    );
    seen.set(path, read);
    return read;
  };
  const spelling = (path: string) => path.normalize("NFC").toLowerCase();
  const added = new Map(
    changes.flatMap((change) =>
      change.before === null ? [[spelling(change.path), change] as const] : [],
    ),
  );
  const goneContents = new Set(
    changes.flatMap(({ before, after }) => (before !== null && after === null ? [before.oid] : [])),
  );
  /**
   * What stands where a file was: something in place of a folder it was in, or
   * the file itself, still there (some disks find it under another case too).
   */
  const inPlaceOf = async (path: string) => {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const name = parts.slice(0, depth).join("/");
      const found = await look(name);
      if (found === null) return null;
      if (!found.isFolder || added.has(spelling(name))) return name;
    }
    return null;
  };
  const isOutside = async ({ path, before, after }: CheckpointChange): Promise<boolean> => {
    if (after === null) {
      const inPlace = await inPlaceOf(path);
      if (inPlace !== null) {
        // The two belong together. One that isn't new is ignored now.
        const change = added.get(spelling(inPlace));
        return change === undefined || isOutside(change);
      }
    }
    const found = await look(path);
    if (found === null) return after !== null;
    if (before === null && found.at < sinceMs && !goneContents.has(after ?? "")) return true;
    let at = found.at;
    const asksFolder = (folder: string) =>
      before === null ? !foldersBefore.has(folder) : at < sinceMs;
    let folder = NodePath.posix.dirname(path);
    while (folder !== "." && asksFolder(folder)) {
      at = Math.max(at, (await look(folder))?.at ?? Infinity);
      folder = NodePath.posix.dirname(folder);
    }
    return at < sinceMs || at > timeMs;
  };

  const outside: CheckpointChange[] = [];
  const batchSize = 64;
  for (let start = 0; start < changes.length; start += batchSize) {
    const batch = changes.slice(start, start + batchSize);
    const flags = await Promise.all(batch.map(isOutside));
    outside.push(...batch.filter((_, index) => flags[index]));
  }
  return outside;
}

/** `staged` again, with only what changed in the checkout from `asOf.sinceMs` to `asOf.timeMs`. */
export const withoutChangesOutside = Effect.fn("withoutChangesOutside")(function* (input: {
  readonly cwd: string;
  readonly toplevel: string;
  readonly staged: VcsStagedCheckpoint;
  readonly asOf: VcsCheckpointAsOf;
  readonly git: RunGit;
}): Effect.fn.Return<VcsStagedCheckpoint, VcsError> {
  const { staged, asOf, git } = input;
  const failed = (command: string, detail: string) =>
    new VcsProcessExitError({
      operation: OPERATION,
      command,
      cwd: input.cwd,
      exitCode: 0,
      detail,
    });

  const listing = yield* git(
    ["diff-tree", "-r", "-z", "--no-renames", asOf.earlierCommit, staged.commitOid],
    { maxOutputBytes: MAX_LISTING_BYTES },
  );
  if (listing.stdoutTruncated) {
    return yield* failed("git diff-tree", "Checkpoint entry listing exceeded the output limit.");
  }
  const folders = yield* git(
    ["ls-tree", "-r", "-d", "-z", "--name-only", "--full-tree", asOf.earlierCommit],
    { maxOutputBytes: MAX_LISTING_BYTES },
  );
  const outside = yield* Effect.tryPromise({
    try: () =>
      changesMadeOutside(
        input.toplevel,
        parseChanges(listing.stdout),
        // One cut off the end only counts as new, which is the careful way.
        new Set(folders.stdout.split("\0")),
        asOf,
      ),
    catch: (cause) => failed("lstat", `Could not read when files changed: ${String(cause)}`),
  });
  if (outside.length === 0) {
    return staged;
  }

  const indexFile = NodePath.join(NodeOS.tmpdir(), `threadlines-as-of-${randomUUID()}`);
  return yield* Effect.gen(function* () {
    const env = { GIT_INDEX_FILE: indexFile };
    yield* git(["read-tree", staged.commitOid], { env });
    // Removals first: a file can only come back once nothing is under its name.
    const lines = outside
      .toSorted((left, right) => Number(left.before !== null) - Number(right.before !== null))
      .map(({ path, before }) =>
        before === null
          ? `0 ${"0".repeat(staged.commitOid.length)}\t${path}\0`
          : `${before.mode} ${before.oid}\t${path}\0`,
      );
    yield* git(["update-index", "-z", "--index-info"], { env, stdin: lines.join("") });
    const treeOid = (yield* git(["write-tree"], { env })).stdout.trim();
    // Where it was taken, and on which commit, is written in its message.
    const message = (yield* git(["show", "--no-patch", "--format=%B", staged.commitOid])).stdout;
    const commitOid = (yield* git(["commit-tree", treeOid, "-m", message.trim()])).stdout.trim();
    if (commitOid.length === 0) {
      return yield* failed("git commit-tree", "git commit-tree returned an empty commit oid.");
    }
    return { ...staged, commitOid };
  }).pipe(
    Effect.ensuring(
      Effect.promise(() => PlainFs.rm(indexFile, { force: true }).catch(() => undefined)),
    ),
  );
});
