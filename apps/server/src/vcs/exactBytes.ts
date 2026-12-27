/**
 * Snapshots of a Jujutsu checkout hold its files byte for byte, as Jujutsu's own
 * commits do. Git would convert them on the way in and out where attributes such
 * as `* text=auto` say so, and Undo would then put back other line endings than
 * a file had. So Git takes and restores these snapshots without attributes.
 *
 * Git before 2.41 can't, and goes on converting. An `info/attributes` in the
 * repository's Git folder still counts too.
 */
import * as Effect from "effect/Effect";

/** What to add to a git command that reads files from the checkout or writes them to it. */
export interface ExactBytes {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}

/** `git` runs in the repository that holds the snapshots. */
export const makeExactBytes = <E>(
  git: (
    args: ReadonlyArray<string>,
    options: { readonly stdin: string },
  ) => Effect.Effect<{ readonly stdout: string }, E>,
): Effect.Effect<ExactBytes, E> =>
  // The empty tree has another ID in a SHA-256 repository, and Git fails on a wrong one.
  git(["hash-object", "-t", "tree", "--stdin"], { stdin: "" }).pipe(
    Effect.map(({ stdout }) => ({
      args: ["-c", "core.autocrlf=false", "-c", "core.attributesFile=/dev/null"],
      env: { GIT_ATTR_SOURCE: stdout.trim(), GIT_ATTR_NOSYSTEM: "1" },
    })),
  );
