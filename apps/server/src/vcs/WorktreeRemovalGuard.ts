/**
 * Refuses to delete a worktree that something is still working in.
 *
 * Removing the folder out from under a live session is precisely what bricks a
 * thread: its next turn fails inside the provider SDK with an error that blames
 * the CLI, and the thread has no way back. The app therefore declines its own
 * removal requests rather than performing them, and names the threads that are
 * in the way so the user can stop or move them first.
 *
 * There is deliberately no force override. Every blocking condition already has
 * a resolution in the existing UI (stop the session, switch the thread's
 * checkout, delete the thread), so an override would only exist to let someone
 * skip the step that keeps the thread usable.
 *
 * The classification itself lives in `@threadlines/shared/worktreeUsage` so the
 * client's cleanup list greys out the folders this guard would refuse. The
 * guard goes one step further than the list can: it compares folders as the
 * disk resolves them. git names a worktree by its real path, and a thread may
 * have recorded the same folder through a symlink (a data folder under
 * macOS's `/var`, which is `/private/var`); by spelling alone that thread
 * would not be in the way.
 *
 * @module WorktreeRemovalGuard
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { VcsWorktreeInUseError } from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import {
  findWorktreeBlockingThreads,
  type WorktreeUsageThread,
} from "@threadlines/shared/worktreeUsage";

const ACTIVE_TURN_SESSION_STATUSES = new Set(["running", "starting"]);

function isSameOrSubpath(parent: string, candidate: string): boolean {
  if (areFilesystemPathsEqual(parent, candidate)) {
    return true;
  }
  const relative = NodePath.relative(parent, candidate);
  return relative.length > 0 && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
}

/**
 * Refuses a checkout handoff when an active agent turn is currently running in
 * a checkout that the handoff would mutate (source on `move`, or local
 * destination on `worktree-to-local`).
 */
export const ensureCheckoutHandoffSafe = <E>(input: {
  readonly protectedPaths: ReadonlyArray<string>;
  readonly readThreads: Effect.Effect<ReadonlyArray<WorktreeUsageThread>, E>;
}): Effect.Effect<void, VcsWorktreeInUseError> =>
  Effect.gen(function* () {
    const uniqueTargets = [...new Set(input.protectedPaths.filter((p) => p.trim().length > 0))];
    if (uniqueTargets.length === 0) {
      return;
    }
    const threadsResult = yield* input.readThreads.pipe(
      Effect.map((threads) => ({ ok: true as const, threads })),
      Effect.catchCause((cause) =>
        Effect.logWarning("checkout handoff guard could not read threads; failing closed", {
          protectedPaths: uniqueTargets,
          detail: cause.toString(),
        }).pipe(Effect.as({ ok: false as const })),
      ),
    );
    if (!threadsResult.ok) {
      return yield* new VcsWorktreeInUseError({
        worktreePath: uniqueTargets[0]!,
        blockingThreads: [
          {
            threadId: "unknown",
            title: "Unable to verify active agent turns",
            hasLiveSession: true,
          },
        ],
      });
    }
    const threads = threadsResult.threads;
    const resolved = new Map<string, string>();
    const realPath = (targetPath: string) =>
      Effect.promise(async () => {
        const known = resolved.get(targetPath);
        if (known !== undefined) return known;
        const real = await NodeFs.realpath(targetPath).catch(() => targetPath);
        resolved.set(targetPath, real);
        return real;
      });
    const realPathOrNull = (targetPath: string | null | undefined) =>
      typeof targetPath === "string" && targetPath.length > 0
        ? realPath(targetPath)
        : Effect.succeed(null);

    const realTargets = yield* Effect.forEach(uniqueTargets, (targetPath) =>
      realPath(targetPath).pipe(Effect.map((real) => ({ raw: targetPath, real }))),
    );

    for (const target of realTargets) {
      const blockingThreads: Array<{
        readonly threadId: string;
        readonly title: string | null;
        readonly hasLiveSession: boolean;
      }> = [];
      for (const thread of threads) {
        const sessionStatus = thread.session?.status;
        if (!sessionStatus || !ACTIVE_TURN_SESSION_STATUSES.has(sessionStatus)) {
          continue;
        }
        const realWorktree = yield* realPathOrNull(thread.worktreePath);
        const realEffective = yield* realPathOrNull(thread.effectiveCwd);
        const realSessionCwd = yield* realPathOrNull(thread.session?.checkoutCwd);
        const candidates = [realWorktree, realEffective, realSessionCwd].filter(
          (candidate): candidate is string => candidate !== null,
        );
        // A thread explicitly pinned to a different linked worktree (even if
        // nested inside a subfolder of the repository) does not share this checkout.
        const pinnedElsewhere =
          realWorktree !== null && !areFilesystemPathsEqual(realWorktree, target.real);
        const matches = candidates.some((candidate) =>
          pinnedElsewhere
            ? areFilesystemPathsEqual(candidate, target.real)
            : isSameOrSubpath(target.real, candidate),
        );
        if (matches) {
          blockingThreads.push({
            threadId: thread.id,
            title: thread.title ?? null,
            hasLiveSession: true,
          });
        }
      }
      if (blockingThreads.length > 0) {
        return yield* new VcsWorktreeInUseError({
          worktreePath: target.raw,
          blockingThreads,
        });
      }
    }
  });

/**
 * Fails with {@link VcsWorktreeInUseError} when the path is still in use.
 *
 * Reading the thread list is best-effort by design: if the projection cannot be
 * queried we let the removal through rather than blocking a legitimate cleanup
 * on an unrelated failure. The guard exists to catch the common case, not to be
 * an availability dependency of deleting a folder.
 */
export const ensureWorktreeRemovable = <E>(input: {
  readonly worktreePath: string;
  readonly readThreads: Effect.Effect<ReadonlyArray<WorktreeUsageThread>, E>;
  /**
   * When true, a failure reading threads refuses removal instead of falling
   * through, used for automated bulk cleanup where an unread owner could
   * still depend on the folder.
   */
  readonly failClosed?: boolean;
}): Effect.Effect<void, VcsWorktreeInUseError> =>
  Effect.gen(function* () {
    const threadsResult = yield* input.readThreads.pipe(
      Effect.map((threads) => ({ ok: true as const, threads })),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          input.failClosed
            ? "worktree removal guard could not read threads; failing closed"
            : "worktree removal guard could not read threads; allowing removal",
          {
            worktreePath: input.worktreePath,
            detail: cause.toString(),
          },
        ).pipe(
          Effect.as({ ok: false as const, threads: [] as ReadonlyArray<WorktreeUsageThread> }),
        ),
      ),
    );
    if (!threadsResult.ok && input.failClosed) {
      return yield* new VcsWorktreeInUseError({
        worktreePath: input.worktreePath,
        blockingThreads: [
          {
            threadId: "unknown",
            title: "Unable to verify thread ownership",
            hasLiveSession: false,
          },
        ],
      });
    }
    const threads = threadsResult.threads;
    // Each distinct folder is resolved once; one that is gone keeps its spelling.
    const resolved = new Map<string, string>();
    const realPath = (path: string) =>
      Effect.promise(async () => {
        const known = resolved.get(path);
        if (known !== undefined) return known;
        const real = await NodeFs.realpath(path).catch(() => path);
        resolved.set(path, real);
        return real;
      });
    const realPathOrNull = (path: string | null | undefined) =>
      typeof path === "string" && path.length > 0 ? realPath(path) : Effect.succeed(path);
    const blockingThreads = findWorktreeBlockingThreads({
      worktreePath: yield* realPath(input.worktreePath),
      threads: yield* Effect.forEach(threads, (thread) =>
        Effect.gen(function* () {
          const session = thread.session;
          return {
            ...thread,
            worktreePath: (yield* realPathOrNull(thread.worktreePath)) ?? null,
            effectiveCwd: yield* realPathOrNull(thread.effectiveCwd),
            session:
              session === null || session === undefined
                ? session
                : { ...session, checkoutCwd: yield* realPathOrNull(session.checkoutCwd) },
          } satisfies WorktreeUsageThread;
        }),
      ),
    });
    if (blockingThreads.length === 0) {
      return;
    }
    return yield* new VcsWorktreeInUseError({
      worktreePath: input.worktreePath,
      blockingThreads,
    });
  });
