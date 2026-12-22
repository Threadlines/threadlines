/**
 * CodeSnapshots - says exactly which files a check ran on. A snapshot is the
 * git tree of the whole repository, tracked files and new ones git doesn't
 * ignore, so it can be held against a later moment or against a commit.
 *
 * Every read answers null where it can't be sure (no git, a missing commit, a
 * git error): a receipt that can't name its files says so, it never guesses.
 *
 * @module CodeSnapshots
 */
import { realpath } from "node:fs/promises";
import path from "node:path";

import { CheckpointRef, type VerificationCode } from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CHECKPOINT_REFS_PREFIX } from "../vcs/checkpointRefs.ts";
import { VcsDriverRegistry, type VcsDriverHandle } from "../vcs/VcsDriverRegistry.ts";

/** Names the snapshot's commit message. Nothing is stored under it. */
const SNAPSHOT_REF = CheckpointRef.make(`${CHECKPOINT_REFS_PREFIX}/receipt`);

export type CodeSnapshot = Pick<VerificationCode, "tree" | "headCommit">;

/** How a commit's files compare with a snapshot's. `paths` are from the repository's root. */
export type CodeComparison =
  | { readonly kind: "same" }
  | { readonly kind: "different"; readonly paths: ReadonlyArray<string> };

export interface CodeSnapshotsShape {
  /**
   * The project's folder in the checkout the thread's agent works in: another
   * worktree of the same repository once the agent moved there, otherwise the
   * thread's own.
   */
  readonly resolveFolder: (input: {
    readonly projectCwd: string;
    readonly worktreePath: string | null;
    readonly effectiveCwd: string | null;
  }) => Effect.Effect<{ readonly cwd: string; readonly worktreePath: string | null }>;
  readonly capture: (cwd: string) => Effect.Effect<CodeSnapshot | null>;
  readonly compareCommit: (input: {
    readonly cwd: string;
    readonly commit: string;
    readonly tree: string;
  }) => Effect.Effect<CodeComparison | null>;
  /** Which of these paths, from the repository's root, a commit has. */
  readonly pathsInCommit: (input: {
    readonly cwd: string;
    readonly commit: string;
    readonly paths: ReadonlyArray<string>;
  }) => Effect.Effect<ReadonlyArray<string> | null>;
  /** The commit at HEAD, if a branch of a remote is known to be on it too. */
  readonly pushedHead: (cwd: string) => Effect.Effect<string | null>;
  /** Whether two folders are in the same checkout. */
  readonly sameCheckout: (left: string, right: string) => Effect.Effect<boolean>;
}

export class CodeSnapshots extends Context.Service<CodeSnapshots, CodeSnapshotsShape>()(
  "threadlines/verification/CodeSnapshots",
) {}

const realPathOf = (value: string) =>
  Effect.promise(() => realpath(value).catch(() => path.resolve(value)));

const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry;

  const gitCheckout = (cwd: string) =>
    registry.resolve({ cwd }).pipe(
      Effect.map((handle) => (handle.kind === "git" ? handle : null)),
      Effect.orElseSucceed(() => null),
    );

  const git = (
    handle: VcsDriverHandle,
    operation: string,
    args: ReadonlyArray<string>,
    maxOutputBytes?: number,
  ) =>
    handle.driver
      .execute({
        operation: `CodeSnapshots.${operation}`,
        cwd: handle.repository.rootPath,
        args,
        ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
      })
      .pipe(
        Effect.filterOrFail(
          (output) => !output.stdoutTruncated,
          () => "Git had more to say than fits." as const,
        ),
      );

  /** Runs a read whose every failure means "can't say". */
  const orNull = <A, E>(operation: string, read: Effect.Effect<A, E>) =>
    read.pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("CodeSnapshots could not read git", { operation, cause }).pipe(
          Effect.as(null),
        ),
      ),
    );

  const locate = (cwd: string) =>
    Effect.gen(function* () {
      const handle = yield* gitCheckout(cwd);
      if (handle === null || handle.repository.metadataPath === null) return null;
      const root = yield* realPathOf(handle.repository.rootPath);
      return {
        root,
        repository: yield* realPathOf(path.resolve(cwd, handle.repository.metadataPath)),
        inside: path.relative(root, yield* realPathOf(cwd)),
      };
    });

  const resolveFolder: CodeSnapshotsShape["resolveFolder"] = (input) =>
    Effect.gen(function* () {
      const { projectCwd, worktreePath, effectiveCwd } = input;
      const own = { cwd: worktreePath ?? projectCwd, worktreePath };
      if (effectiveCwd === null) return own;
      const [home, moved] = yield* Effect.all([locate(own.cwd), locate(effectiveCwd)]);
      if (
        home === null ||
        moved === null ||
        !areFilesystemPathsEqual(home.repository, moved.repository) ||
        areFilesystemPathsEqual(home.root, moved.root)
      ) {
        return own;
      }
      const cwd = path.join(moved.root, home.inside);
      const exists = yield* Effect.promise(() =>
        realpath(cwd).then(
          () => true,
          () => false,
        ),
      );
      return exists ? { cwd, worktreePath: moved.root } : own;
    });

  const lines = (output: string) => output.split("\0").filter((entry) => entry.length > 0);

  /**
   * Whether a file git ignores was added by force and not committed yet. A
   * snapshot has no way to include it.
   */
  const missesForcedFile = (handle: VcsDriverHandle) =>
    Effect.gen(function* () {
      const added = yield* git(
        handle,
        "capture",
        ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=A", "-z"],
        4 * 1024 * 1024,
      );
      if (added.stdout.length === 0) return false;
      const ignored = yield* git(
        handle,
        "capture",
        ["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"],
        4 * 1024 * 1024,
      );
      const names = new Set(lines(added.stdout));
      return lines(ignored.stdout).some((file) => names.has(file));
    });

  const capture: CodeSnapshotsShape["capture"] = (cwd) =>
    orNull(
      "capture",
      Effect.gen(function* () {
        const handle = yield* gitCheckout(cwd);
        const stage = handle?.driver.checkpoints?.stageCheckpoint;
        if (handle === null || stage === undefined) return null;
        if (yield* missesForcedFile(handle)) return null;
        // From the root: a snapshot holds only what is below the folder it is taken in.
        const staged = yield* stage({
          cwd: handle.repository.rootPath,
          checkpointRef: SNAPSHOT_REF,
        });
        const { stdout } = yield* git(handle, "capture", [
          "rev-parse",
          "--verify",
          `${staged.commitOid}^{tree}`,
        ]);
        const tree = stdout.trim();
        return tree.length > 0 ? { tree, headCommit: staged.headCommit } : null;
      }),
    );

  const compareCommit: CodeSnapshotsShape["compareCommit"] = ({ cwd, commit, tree }) =>
    orNull(
      "compareCommit",
      Effect.gen(function* () {
        const handle = yield* gitCheckout(cwd);
        if (handle === null) return null;
        const { stdout } = yield* git(handle, "compareCommit", [
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${commit}^{tree}`,
        ]);
        if (stdout.trim() === tree) return { kind: "same" as const };
        const diff = yield* git(
          handle,
          "compareCommit",
          ["diff-tree", "-r", "-z", "--name-only", "--no-renames", stdout.trim(), tree],
          4 * 1024 * 1024,
        );
        return {
          kind: "different" as const,
          paths: lines(diff.stdout),
        };
      }),
    );

  const pathsInCommit: CodeSnapshotsShape["pathsInCommit"] = ({ cwd, commit, paths }) =>
    paths.length === 0
      ? Effect.succeed([])
      : orNull(
          "pathsInCommit",
          Effect.gen(function* () {
            const handle = yield* gitCheckout(cwd);
            if (handle === null) return null;
            const { stdout } = yield* git(
              handle,
              "pathsInCommit",
              ["ls-tree", "-r", "-z", "--name-only", commit, "--", ...paths],
              256 * 1024,
            );
            return lines(stdout);
          }),
        );

  const pushedHead: CodeSnapshotsShape["pushedHead"] = (cwd) =>
    orNull(
      "pushedHead",
      Effect.gen(function* () {
        const handle = yield* gitCheckout(cwd);
        if (handle === null) return null;
        const head = yield* git(handle, "pushedHead", ["rev-parse", "--verify", "HEAD"]);
        const commit = head.stdout.trim();
        const refs = yield* git(handle, "pushedHead", [
          "for-each-ref",
          "--count=1",
          "--format=%(refname)",
          `--points-at=${commit}`,
          "refs/remotes",
        ]);
        return refs.stdout.trim().length > 0 ? commit : null;
      }),
    );

  const sameCheckout: CodeSnapshotsShape["sameCheckout"] = (left, right) =>
    Effect.all([locate(left), locate(right)]).pipe(
      Effect.map(
        ([one, other]) =>
          one !== null && other !== null && areFilesystemPathsEqual(one.root, other.root),
      ),
    );

  return {
    resolveFolder,
    capture,
    compareCommit,
    pathsInCommit,
    pushedHead,
    sameCheckout,
  } satisfies CodeSnapshotsShape;
});

export const CodeSnapshotsLive = Layer.effect(CodeSnapshots, make);
