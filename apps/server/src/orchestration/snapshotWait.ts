/**
 * How long a message waits for the snapshot taken before its turn.
 *
 * Undo and the diff view want that snapshot, but the agent doesn't need it, so
 * a checkout git can't read in time must not hold the message back. One budget
 * covers every snapshot step of a message. When it runs out the turn starts
 * without the snapshot, and the reactor takes one as the turn starts instead.
 *
 * In memory: a restart gives a slow checkout the full wait once more.
 */
import type { ProjectId } from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** All in milliseconds. Tests set shorter ones. */
export const SnapshotWaitLimits = Context.Reference<{
  readonly usual: number;
  /** Used for `slowFor` after a snapshot in the same project ran out of time. */
  readonly slowProject: number;
  readonly slowFor: number;
  /** On top, once a step has finished: saving a snapshot just taken isn't cut short. */
  readonly grace: number;
}>("threadlines/SnapshotWaitLimits", {
  defaultValue: () => ({
    usual: 10_000,
    slowProject: 3_000,
    slowFor: 30 * 60_000,
    grace: 1_000,
  }),
});

export class SnapshotWaitError extends Schema.TaggedError<SnapshotWaitError>()(
  "SnapshotWaitError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** When a snapshot in each project last used up the usual wait. */
const lastTimeoutAt = new Map<ProjectId, number>();

export interface SnapshotWaitBudget {
  /** Runs one step within what is left, failing with SnapshotWaitError when that runs out. */
  readonly limit: <A, E, R>(
    step: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | SnapshotWaitError, R>;
}

/**
 * Runs `step` for at most `ms`; None when it took longer. A step that is cut
 * off cleans up in the background: git on a disk that stopped answering can
 * take a long time to quit, and the message must not wait for that either.
 */
const cutOffAfter = <A, E, R>(step: Effect.Effect<A, E, R>, ms: number) =>
  Effect.acquireUseRelease(
    Effect.forkDetach(step),
    (fiber) => Fiber.join(fiber).pipe(Effect.timeoutOption(ms)),
    (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
  );

/**
 * A message's budget. Only the steps run through it count: preparing the
 * agent's session takes its own time.
 */
export const makeSnapshotWaitBudget = (projectId: ProjectId | undefined) =>
  Effect.gen(function* () {
    const limits = yield* SnapshotWaitLimits;
    const timedOutAt = projectId === undefined ? undefined : lastTimeoutAt.get(projectId);
    const slow =
      timedOutAt !== undefined && (yield* Clock.currentTimeMillis) - timedOutAt < limits.slowFor;
    const total = slow ? limits.slowProject : limits.usual;
    let spent = 0;
    let ranOut = false;

    const limit: SnapshotWaitBudget["limit"] = (step) =>
      Effect.gen(function* () {
        // The extra `grace` is shared by the steps too, so they can't add it up.
        const left = Math.min(
          Math.max(total - spent, limits.grace),
          total + (spent > 0 ? limits.grace : 0) - spent,
        );
        if (!ranOut && left > 0) {
          const startedAt = yield* Clock.currentTimeMillis;
          const result = yield* cutOffAfter(step, left);
          spent += Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
          if (Option.isSome(result)) return result.value;
        }
        // The short wait running out says nothing new: after `slowFor` the
        // project gets the usual one again.
        if (!ranOut && !slow && projectId !== undefined) {
          lastTimeoutAt.set(projectId, yield* Clock.currentTimeMillis);
        }
        ranOut = true;
        return yield* new SnapshotWaitError({
          detail: `The snapshot before the turn timed out after ${total}ms.`,
        });
      });

    return { limit } satisfies SnapshotWaitBudget;
  });
