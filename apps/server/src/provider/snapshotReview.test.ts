import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import { SideTurnId, ThreadId, ProviderInstanceId } from "@threadlines/contracts";
import { sideSessionKey } from "@threadlines/shared/threadParticipants";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { withSnapshotReviews } from "./snapshotReview.ts";

const threadId = sideSessionKey(
  ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a01"),
  SideTurnId.make("6f1c9a3e-2b7d-4a55-8e0f-9c3d2b1a0e44"),
  null,
);
const instanceId = ProviderInstanceId.make("cursor");
const modelSelection = { instanceId, model: "composer-2" };
const session = {
  threadId,
  modelSelection,
  lockdown: "side-review",
  runtimeMode: "approval-required",
  cwd: "/project",
} as const;
const adapter = { provider: "cursor", streamEvents: Stream.never } as unknown as Parameters<
  typeof withSnapshotReviews
>[0];

it.live(
  "sends the review to the selected generator in isolation and routes the answer as a side turn",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const generated = yield* Deferred.make<string>();
      const review = yield* withSnapshotReviews(adapter, instanceId, (request) =>
        Effect.gen(function* () {
          expect(request).toMatchObject({
            operation: "review",
            modelSelection,
            prompt: "the captured diff",
          });
          expect(request.cwd).not.toBe(session.cwd);
          yield* Deferred.succeed(ready, undefined);
          return yield* Deferred.await(generated);
        }),
      );
      const reader = yield* review.streamEvents.pipe(
        Stream.take(3),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      expect((yield* review.startSession(session)).snapshotReviewOnly).toBe(true);
      const { turnId } = yield* review.sendTurn({ threadId, input: "the captured diff" });
      yield* Deferred.await(ready);
      yield* Deferred.succeed(generated, "finding");
      const events = yield* Fiber.join(reader);
      expect(events).toMatchObject([
        { threadId, turnId, type: "turn.started" },
        { type: "content.delta", payload: { delta: "finding" } },
        { type: "turn.completed", payload: { state: "completed" } },
      ]);
      yield* review.stopSession(threadId);
      expect(yield* review.hasSession(threadId)).toBe(false);
      expect(yield* Effect.isFailure(review.sendTurn({ threadId, input: "late" }))).toBe(true);
    }).pipe(Effect.scoped, Effect.timeout("3 seconds")),
);

it.live("refuses conversation history and interrupts in-flight generation on Stop", () =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const review = yield* withSnapshotReviews(adapter, instanceId, () =>
      Deferred.succeed(ready, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      ),
    );
    expect(yield* Effect.isFailure(review.startSession({ ...session, resumeCursor: {} }))).toBe(
      true,
    );
    expect(
      yield* Effect.isFailure(review.startSession({ ...session, lockdown: "side-answer" })),
    ).toBe(true);
    yield* review.startSession(session);
    yield* review.sendTurn({ threadId, input: "review" });
    yield* Deferred.await(ready);
    yield* review.interruptTurn(threadId, undefined);
    expect(yield* Deferred.isDone(stopped)).toBe(true);
    expect(yield* review.hasSession(threadId)).toBe(false);
  }).pipe(Effect.scoped, Effect.timeout("3 seconds")),
);
