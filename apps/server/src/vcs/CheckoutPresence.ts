/**
 * The single answer to "is this checkout still on disk?".
 *
 * A thread's checkout can vanish underneath it: the agent removes the worktree
 * after merging its own PR, or the user deletes the folder in a terminal. Three
 * separate places have to react to that — the turn pre-flight that refuses to
 * start a session in a directory that is gone, the VCS status path that must
 * say "the folder is missing" instead of "this is not a git repository", and
 * the status watcher that surfaces an out-of-band deletion before the next turn
 * crashes on it. They all ask here so they cannot disagree.
 *
 * The third state matters as much as the other two. A stat that fails for any
 * reason other than "not found" (a permission problem, an unresponsive network
 * mount, an fs flake) is reported as `unknown`, never as `missing`: callers
 * treat `unknown` exactly like `present` and let normal operation proceed. Only
 * a confirmed absence opens the recovery paths.
 *
 * @module CheckoutPresence
 */
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/**
 * - `present`: the path exists and is a directory.
 * - `missing`: the path is confirmed absent, or exists but is not a directory.
 * - `unknown`: the check itself failed; the caller must assume the checkout is fine.
 */
export type CheckoutPresence = "present" | "missing" | "unknown";

/**
 * Stat `cwd` and classify it. Never fails: a check error is `unknown`, which
 * every caller treats as "carry on".
 */
export const checkoutPresence = (
  cwd: string,
): Effect.Effect<CheckoutPresence, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const trimmed = cwd.trim();
    if (trimmed.length === 0) {
      return "unknown" as const;
    }
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.stat(trimmed).pipe(
      Effect.map((info): CheckoutPresence => (info.type === "Directory" ? "present" : "missing")),
      Effect.catch((error): Effect.Effect<CheckoutPresence> => {
        // Effect's platform errors carry the underlying errno in `describe`
        // rather than as a discriminated reason on every implementation, so
        // classify off the raw code and default to `unknown`.
        const code = systemErrorCode(error);
        return Effect.succeed(code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown");
      }),
    );
  });

/** True only for a checkout confirmed to be gone. */
export const isCheckoutMissing = (
  cwd: string,
): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  checkoutPresence(cwd).pipe(Effect.map((presence) => presence === "missing"));

/**
 * Dig the OS errno out of whatever the platform layer wrapped it in. Effect's
 * `SystemError` exposes it on `.cause`/`.description` depending on the backing
 * call, and a raw Node error carries it directly.
 */
export function systemErrorCode(error: unknown): string | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "object") {
      const code = (current as { readonly code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) {
        return code;
      }
      const reason = (current as { readonly reason?: unknown }).reason;
      if (reason === "NotFound") {
        return "ENOENT";
      }
      const description = (current as { readonly description?: unknown }).description;
      if (typeof description === "string") {
        const matched = /\b(E[A-Z]{2,})\b/u.exec(description);
        if (matched?.[1]) {
          return matched[1];
        }
      }
      current = (current as { readonly cause?: unknown }).cause;
      continue;
    }
    if (typeof current === "string") {
      const matched = /\b(E[A-Z]{2,})\b/u.exec(current);
      return matched?.[1] ?? null;
    }
    return null;
  }
  return null;
}

/**
 * Classify a failed process spawn.
 *
 * A spawn whose `cwd` does not exist fails with the same `ENOENT` a missing
 * executable produces. The provider SDKs see that errno, check whether their
 * own binary is where they expect, and report "Claude Code native binary not
 * found at claude" — sending the user to reinstall a CLI that was never the
 * problem. That is how a deleted worktree presented itself during the incident
 * this guards against.
 *
 * A confirmed-missing working directory is decisive on its own, without
 * requiring the errno to have survived: no process can be spawned in a
 * directory that is not there, so it is always the better explanation than
 * whatever the SDK guessed. The errno is only consulted to avoid a stat on
 * failures that plainly have nothing to do with paths.
 */
export const classifySpawnFailure = (input: {
  readonly cwd: string | undefined;
  readonly error: unknown;
  /**
   * Skip the errno pre-filter and decide purely on whether the directory is
   * there. Used for provider SDK failures, which wrap the original error and
   * drop its `code`.
   */
  readonly errorHidesErrno?: boolean;
}): Effect.Effect<"missing-working-directory" | "other", never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    if (input.cwd === undefined) {
      return "other" as const;
    }
    if (input.errorHidesErrno !== true && systemErrorCode(input.error) !== "ENOENT") {
      return "other" as const;
    }
    const presence = yield* checkoutPresence(input.cwd);
    return presence === "missing" ? ("missing-working-directory" as const) : ("other" as const);
  });

/**
 * True when `cwd` is a linked git worktree rather than a primary checkout.
 *
 * Git marks a linked worktree by making `.git` a *file* holding a `gitdir:`
 * pointer, where a normal clone has a `.git` directory. Threads only ever get a
 * worktree checkout from Threadlines' own creation flow, so a linked worktree
 * here is by definition one the app manages.
 *
 * Answers false on any error: telling an agent its directory is managed when we
 * are not sure is worse than staying quiet.
 */
export const isLinkedWorktreeCheckout = (
  cwd: string,
): Effect.Effect<boolean, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const trimmed = cwd.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const fs = yield* FileSystem.FileSystem;
    const separator = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
    const dotGit = `${trimmed.replace(/[/\\]+$/u, "")}${separator}.git`;
    const isGitLinked = yield* fs.stat(dotGit).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
    if (isGitLinked) {
      return true;
    }
    const jjRepoPointer = `${trimmed.replace(/[/\\]+$/u, "")}${separator}.jj${separator}repo`;
    return yield* fs.stat(jjRepoPointer).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  });

/**
 * The main checkout a linked worktree belongs to, or undefined when `cwd` is
 * not a linked worktree in git's standard layout.
 *
 * Read from git's own files rather than asked of git: the worktree's `.git`
 * file names its admin folder (`<main>/.git/worktrees/<name>`), whose
 * `commondir` names the repository's `.git`. Only that layout is trusted, and
 * only when each link points back: the repository `.git` is the main
 * checkout's own `.git` folder, and the admin folder is one of its worktrees.
 * A bare repository, a separate git dir, or anything that does not line up
 * answers undefined.
 */
export const resolveLinkedWorktreeMainCheckout = (
  cwd: string,
): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkout = path.resolve(cwd.trim());
    const dotGitStat = yield* fs
      .stat(path.join(checkout, ".git"))
      .pipe(Effect.orElseSucceed(() => null));
    if (dotGitStat?.type === "File") {
      const pointer = yield* fs.readFileString(path.join(checkout, ".git"));
      const gitdirLine = pointer
        .split(/\r?\n/u)
        .find((line) => line.startsWith("gitdir:"))
        ?.slice("gitdir:".length)
        .trim();
      if (!gitdirLine) return undefined;
      const adminDir = yield* fs.realPath(path.resolve(checkout, gitdirLine));
      const commonDirLine = (yield* fs.readFileString(path.join(adminDir, "commondir"))).trim();
      const commonDir = yield* fs.realPath(path.resolve(adminDir, commonDirLine));
      if (path.basename(commonDir) !== ".git") return undefined;
      const mainCheckout = path.dirname(commonDir);
      const mainDotGit = path.join(mainCheckout, ".git");
      if ((yield* fs.stat(mainDotGit)).type !== "Directory") return undefined;
      if ((yield* fs.realPath(mainDotGit)) !== commonDir) return undefined;
      // The admin folder must be one of this repository's own worktrees.
      if (path.dirname(adminDir) !== path.join(commonDir, "worktrees")) return undefined;
      return mainCheckout;
    }

    // Secondary Jujutsu workspace: `.jj/repo` is a file pointing to `<main>/.jj/repo`.
    const dotJjDir = path.join(checkout, ".jj");
    const jjRepoPointerPath = path.join(dotJjDir, "repo");
    const jjRepoStat = yield* fs.stat(jjRepoPointerPath).pipe(Effect.orElseSucceed(() => null));
    if (jjRepoStat?.type !== "File") return undefined;
    const rawPointer = (yield* fs.readFileString(jjRepoPointerPath)).trim();
    if (rawPointer.length === 0) return undefined;
    const jjRepoDir = yield* fs.realPath(path.resolve(dotJjDir, rawPointer));
    if (path.basename(jjRepoDir) !== "repo") return undefined;
    const mainDotJj = path.dirname(jjRepoDir);
    if (path.basename(mainDotJj) !== ".jj") return undefined;
    const mainCheckout = path.dirname(mainDotJj);
    const mainJjRepo = path.join(mainCheckout, ".jj", "repo");
    if ((yield* fs.stat(mainJjRepo)).type !== "Directory") return undefined;
    if ((yield* fs.realPath(mainJjRepo)) !== jjRepoDir) return undefined;
    return mainCheckout;
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Where a thread's workspace should follow a provider session that reports a
 * working directory other than the one it was started in.
 *
 * Only a move into a git worktree counts: the observed directory resolves to
 * the nearest checkout containing it, and that checkout is followed when it is
 * a linked worktree. A shell `cd` into a subfolder, a dependency folder, or
 * some other primary clone leaves the workspace on the configured checkout.
 * Without a configured checkout there is nothing to fall back to, so the
 * observed directory is kept.
 */
export const resolveFollowedSessionCwd = (input: {
  readonly observedCwd: string;
  readonly configuredCwd: string | undefined;
}): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (input.configuredCwd === undefined) {
      return input.observedCwd;
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let candidate = path.resolve(input.observedCwd);
    while (true) {
      const dotGit = yield* fs
        .stat(path.join(candidate, ".git"))
        .pipe(Effect.orElseSucceed(() => null));
      const jjRepo = yield* fs
        .stat(path.join(candidate, ".jj", "repo"))
        .pipe(Effect.orElseSucceed(() => null));
      if (dotGit !== null || jjRepo !== null) {
        const isLinked = dotGit?.type === "File" || jjRepo?.type === "File";
        return isLinked ? candidate : input.configuredCwd;
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) {
        return input.configuredCwd;
      }
      candidate = parent;
    }
  });

/** The nearest checkout containing `start`, and its VCS marker kinds. */
const nearestCheckout = (
  start: string,
): Effect.Effect<
  | {
      readonly root: string;
      readonly gitKind: "dir" | "file" | null;
      readonly jjRepoKind: "dir" | "file" | null;
    }
  | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let candidate = path.resolve(start);
    while (true) {
      const dotGit = yield* fs
        .stat(path.join(candidate, ".git"))
        .pipe(Effect.orElseSucceed(() => null));
      const jjRepo = yield* fs
        .stat(path.join(candidate, ".jj", "repo"))
        .pipe(Effect.orElseSucceed(() => null));
      const gitKind =
        dotGit?.type === "Directory" ? "dir" : dotGit?.type === "File" ? "file" : null;
      const jjRepoKind =
        jjRepo?.type === "Directory" ? "dir" : jjRepo?.type === "File" ? "file" : null;
      if (gitKind !== null || jjRepoKind !== null) {
        return { root: candidate, gitKind, jjRepoKind };
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) {
        return undefined;
      }
      candidate = parent;
    }
  });

/**
 * Canonical repository identity paths a checkout belongs to (shared `.git`
 * common dir, shared `.jj/repo` dir, and backing Git store from `git_target`).
 * Comparing sets lets colocated main checkouts, Git linked worktrees, and
 * secondary Jujutsu workspaces all recognize the same underlying repository.
 */
const repositoriesOf = (checkout: {
  readonly root: string;
  readonly gitKind: "dir" | "file" | null;
  readonly jjRepoKind: "dir" | "file" | null;
}): Effect.Effect<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const realPath = (value: string) => fs.realPath(value).pipe(Effect.orElseSucceed(() => value));
    const identities: string[] = [];

    if (checkout.gitKind === "dir") {
      identities.push(yield* realPath(path.join(checkout.root, ".git")));
    } else if (checkout.gitKind === "file") {
      const pointer = yield* fs
        .readFileString(path.join(checkout.root, ".git"))
        .pipe(Effect.orElseSucceed(() => ""));
      const gitDirLine = /^gitdir:\s*(.+)$/mu.exec(pointer)?.[1]?.trim();
      if (gitDirLine && gitDirLine.length > 0) {
        const gitDir = path.resolve(checkout.root, gitDirLine);
        const commonDir = yield* fs
          .readFileString(path.join(gitDir, "commondir"))
          .pipe(Effect.orElseSucceed(() => ""));
        identities.push(
          yield* realPath(
            commonDir.trim().length > 0 ? path.resolve(gitDir, commonDir.trim()) : gitDir,
          ),
        );
      }
    }

    if (checkout.jjRepoKind !== null) {
      const dotJjDir = path.join(checkout.root, ".jj");
      let jjRepoDir: string | null = null;
      if (checkout.jjRepoKind === "dir") {
        jjRepoDir = yield* realPath(path.join(dotJjDir, "repo"));
      } else {
        const rawPointer = (yield* fs
          .readFileString(path.join(dotJjDir, "repo"))
          .pipe(Effect.orElseSucceed(() => ""))).trim();
        if (rawPointer.length > 0) {
          jjRepoDir = yield* realPath(path.resolve(dotJjDir, rawPointer));
        }
      }
      if (jjRepoDir !== null) {
        identities.push(jjRepoDir);
        const storeDir = path.join(jjRepoDir, "store");
        const gitTarget = (yield* fs
          .readFileString(path.join(storeDir, "git_target"))
          .pipe(Effect.orElseSucceed(() => ""))).trim();
        if (gitTarget.length > 0) {
          identities.push(yield* realPath(path.resolve(storeDir, gitTarget)));
        }
      }
    }

    return identities;
  });

/**
 * `value`'s real path, resolving the deepest part of it that exists, so a
 * path reached through a link (macOS `/tmp` is `/private/tmp`, a symlinked
 * folder) compares as the place it really is.
 */
const resolveExistingRealPath = (
  value: string,
): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const missing: Array<string> = [];
    let existing = path.resolve(value);
    while (true) {
      const real = yield* fs.realPath(existing).pipe(Effect.option);
      if (Option.isSome(real)) {
        return path.join(real.value, ...missing);
      }
      const parent = path.dirname(existing);
      if (parent === existing) {
        return path.resolve(value);
      }
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  });

/**
 * Where an edit to `filePath` shows a session working, judged against the
 * checkout the session was started in.
 *
 * An agent can move into another checkout by hand (`cd` and absolute paths),
 * which neither session init nor the worktree tools report; the files it
 * edits are the evidence. A file in the configured checkout answers
 * `configuredCwd` (working at home); a file in another checkout of the same
 * repository answers that checkout's root. Anything else, such as a file
 * outside every checkout or in another repository, answers undefined: it says
 * nothing about where the session works.
 */
export const resolveEditedCheckout = (input: {
  readonly filePath: string;
  readonly configuredCwd: string;
}): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    // Both sides by real path: an edit made through a link belongs to the
    // checkout the file really is in.
    const home = yield* nearestCheckout(yield* resolveExistingRealPath(input.configuredCwd));
    const edited = yield* nearestCheckout(
      path.dirname(yield* resolveExistingRealPath(input.filePath)),
    );
    if (home === undefined || edited === undefined) {
      return undefined;
    }
    if (areFilesystemPathsEqual(home.root, edited.root)) {
      return input.configuredCwd;
    }
    const homeRepositories = yield* repositoriesOf(home);
    const editedRepositories = yield* repositoriesOf(edited);
    return homeRepositories.some((homeRepo) =>
      editedRepositories.some((editedRepo) => areFilesystemPathsEqual(homeRepo, editedRepo)),
    )
      ? edited.root
      : undefined;
  });

/** User-facing explanation for a spawn that failed because its folder is gone. */
export function missingWorkingDirectoryDetail(cwd: string): string {
  return `This thread's folder no longer exists: ${cwd}`;
}
