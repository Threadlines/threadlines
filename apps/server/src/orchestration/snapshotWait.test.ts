import { ProjectId } from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

import { classifyCheckpointFailureCause } from "./checkpointHandover.ts";
import { makeSnapshotWaitBudget } from "./snapshotWait.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())) as Effect.Effect<A, E>);

/** How long a step that never ends is waited for, and what it ends with. */
const waitedFor = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const budget = yield* makeSnapshotWaitBudget(projectId);
    const fiber = yield* Effect.forkChild(Effect.exit(budget.limit(Effect.never)));
    let seconds = 0;
    while (fiber.pollUnsafe() === undefined && seconds < 60) {
      yield* TestClock.adjust(1_000);
      seconds += 1;
    }
    const exit = yield* Fiber.join(fiber);
    return {
      seconds,
      kind: Exit.isFailure(exit) ? classifyCheckpointFailureCause(exit.cause, "stage") : "none",
    };
  });

describe("snapshotWait", () => {
  it("waits 10 seconds, then 3 in that project for half an hour", async () => {
    const slow = ProjectId.make("snapshot-wait-slow");
    const other = ProjectId.make("snapshot-wait-other");
    const waits = await run(
      Effect.gen(function* () {
        const first = yield* waitedFor(slow);
        const second = yield* waitedFor(slow);
        const elsewhere = yield* waitedFor(other);
        // The short timeout above doesn't stretch the half hour.
        yield* TestClock.adjust(30 * 60_000);
        const later = yield* waitedFor(slow);
        return { first, second, elsewhere, later };
      }),
    );
    expect(waits).toEqual({
      first: { seconds: 10, kind: "timeout" },
      second: { seconds: 3, kind: "timeout" },
      elsewhere: { seconds: 10, kind: "timeout" },
      later: { seconds: 10, kind: "timeout" },
    });
  });

  it("shares one budget between a message's steps, and starts none after it ran out", async () => {
    const result = await run(
      Effect.gen(function* () {
        const budget = yield* makeSnapshotWaitBudget(ProjectId.make("snapshot-wait-shared"));
        const steps = yield* Effect.forkChild(
          Effect.gen(function* () {
            yield* budget.limit(Effect.sleep(5_000));
            yield* budget.limit(Effect.sleep(4_500));
            // Half a second is left, and one more to finish in, for all steps.
            yield* budget.limit(Effect.sleep(900));
            return yield* budget.limit(Effect.never);
          }).pipe(Effect.exit),
        );
        yield* TestClock.adjust(10_999);
        const before = steps.pollUnsafe() === undefined;
        yield* TestClock.adjust(1);
        const after = steps.pollUnsafe() === undefined;
        let started = false;
        const next = yield* Effect.exit(budget.limit(Effect.sync(() => (started = true))));
        return { before, after, started, failed: Exit.isFailure(next) };
      }),
    );
    expect(result).toEqual({ before: true, after: false, started: false, failed: true });
  });

  it("doesn't wait for a cut-off step to clean up", async () => {
    const result = await run(
      Effect.gen(function* () {
        const budget = yield* makeSnapshotWaitBudget(undefined);
        const step = yield* Effect.forkChild(
          Effect.exit(budget.limit(Effect.never.pipe(Effect.ensuring(Effect.never)))),
        );
        yield* TestClock.adjust(10_000);
        return step.pollUnsafe() !== undefined;
      }),
    );
    expect(result).toBe(true);
  });

  it("passes a step's own result and failure through", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const budget = yield* makeSnapshotWaitBudget(undefined);
        const value = yield* budget.limit(Effect.succeed("taken"));
        const exit = yield* Effect.exit(budget.limit(Effect.fail("git failed")));
        return { value, error: Exit.isFailure(exit) ? Cause.squash(exit.cause) : null };
      }),
    );
    expect(outcome).toEqual({ value: "taken", error: "git failed" });
  });
});
