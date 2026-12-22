/**
 * Keeps clearing and storing a worktree apart from anything starting in it.
 *
 * Whatever starts an agent, a terminal or a check holds the folder until the
 * thing it started is listed as using it. Clearing and storing need the folder
 * to themselves, and give up when someone holds it instead of waiting. So a
 * start only ever waits for a clear that is already under way, and holding the
 * same folder twice can't deadlock.
 *
 * Take them in this order: `worktreeCleanupLock`, the gate, the Git permit.
 *
 * One per process, because one server owns these folders and every start path
 * has to meet the same gate.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/** Held by a sweep, a cleanup or a clear, so only one of them runs. */
export const worktreeCleanupLock = Semaphore.makeUnsafe(1);

interface ClosedWorktree {
  readonly key: string;
  readonly opened: Deferred.Deferred<void>;
}

const holders = new Map<string, number>();
const closed = new Set<ClosedWorktree>();

/**
 * The real path, also for a folder that is gone: a stored worktree comes back
 * at the same place. Not async, so nothing can close in between asking and
 * holding.
 */
export function worktreeGateKey(folder: string): string {
  const rest: string[] = [];
  let current = NodePath.resolve(folder);
  for (;;) {
    try {
      return normalizeFilesystemPathForComparison(
        NodePath.join(NodeFs.realpathSync.native(current), ...rest),
      );
    } catch {
      const parent = NodePath.dirname(current);
      if (parent === current) return normalizeFilesystemPathForComparison(folder);
      rest.unshift(NodePath.basename(current));
      current = parent;
    }
  }
}

/** Runs `effect` while nothing can clear or store the worktree around `folder`. */
export const holdWorktree = <A, E, R>(
  folder: string | null | undefined,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  !folder
    ? effect
    : Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const key = worktreeGateKey(folder);
          for (;;) {
            const closing = [...closed].find((entry) => isWorkspacePathAtOrInside(key, entry.key));
            if (closing === undefined) break;
            yield* restore(Deferred.await(closing.opened));
          }
          holders.set(key, (holders.get(key) ?? 0) + 1);
          return yield* restore(effect).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                const left = (holders.get(key) ?? 1) - 1;
                if (left > 0) holders.set(key, left);
                else holders.delete(key);
              }),
            ),
          );
        }),
      );

/**
 * Runs `effect` with the worktree closed to everything that goes through
 * `holdWorktree`, or `busy` when something holds it already.
 */
export const closeWorktree = <A, E, R, B, E2, R2>(
  worktreePath: string,
  effect: Effect.Effect<A, E, R>,
  busy: Effect.Effect<B, E2, R2>,
): Effect.Effect<A | B, E | E2, R | R2> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const key = worktreeGateKey(worktreePath);
      const entry: ClosedWorktree = { key, opened: yield* Deferred.make<void>() };
      const taken =
        [...holders.keys()].some((holder) => isWorkspacePathAtOrInside(holder, key)) ||
        [...closed].some(
          (other) =>
            isWorkspacePathAtOrInside(other.key, key) || isWorkspacePathAtOrInside(key, other.key),
        );
      if (taken) return yield* restore(busy);
      closed.add(entry);
      return yield* restore(effect).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            closed.delete(entry);
            return Deferred.succeed(entry.opened, undefined);
          }),
        ),
      );
    }),
  );
