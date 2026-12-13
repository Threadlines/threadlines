import {
  type AuthSessionId,
  type OrchestrationEvent,
  type ThreadInputDeviceChange,
  type ThreadInputEdit,
  type ThreadInputEditResult,
  ThreadInputError,
  type ThreadInputKey,
  type ThreadInputSnapshot,
} from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import { changeDevice, editDraft, readDraft, selectedDevices, snapshotOf } from "./store.ts";

function affectsInput(event: OrchestrationEvent, key: ThreadInputKey) {
  if (event.aggregateId !== key.threadId) return false;
  switch (event.type) {
    case "thread.user-input-response-requested":
      return event.payload.requestId === key.requestId;
    case "thread.activity-appended":
      return (
        event.payload.activity.kind === "user-input.resolved" ||
        event.payload.activity.kind === "provider.user-input.respond.failed"
      );
    case "thread.archived":
    case "thread.unarchived":
    case "thread.page-published":
    case "thread.reverted":
    case "thread.deleted":
    case "thread.moved-away":
    case "thread.move-started":
    case "thread.move-queued":
    case "thread.move-queue-ended":
    case "thread.move-aborted":
      return true;
    default:
      return false;
  }
}

const isInputError = Schema.is(ThreadInputError);

function asInputError(error: unknown) {
  return isInputError(error)
    ? error
    : new ThreadInputError({
        detail: "Live answers are unavailable. Reopen the thread to try again.",
      });
}

/** Reread at the persisted deadline because sign-ins can renew without an event. */
function watchAccess<A>(
  read: Effect.Effect<{ value: A; expiresAt: number | null }, ThreadInputError>,
) {
  return Stream.paginate(0, (deadline) =>
    Effect.gen(function* () {
      if (deadline > 0) yield* Effect.sleep(deadline - (yield* Clock.currentTimeMillis));
      const { value, expiresAt } = yield* read;
      return [[value], Option.fromNullishOr(expiresAt)] as const;
    }),
  );
}

interface ThreadInputsShape {
  readonly subscribe: (
    id: AuthSessionId,
    key: ThreadInputKey,
    engine: Pick<OrchestrationEngineShape, "subscribeDomainEvents">,
  ) => Stream.Stream<ThreadInputSnapshot, ThreadInputError>;
  readonly edit: (
    id: AuthSessionId,
    input: ThreadInputEdit,
  ) => Effect.Effect<ThreadInputEditResult, ThreadInputError>;
  readonly devices: (
    id: AuthSessionId,
  ) => Stream.Stream<readonly AuthSessionId[], ThreadInputError>;
  readonly setDevice: (
    id: AuthSessionId,
    input: ThreadInputDeviceChange,
  ) => Effect.Effect<void, ThreadInputError>;
}

const makeThreadInputs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Broadcast keys, never values. Each reader rechecks access after every
  // notification. A null key invalidates grants for all subscriptions.
  const changes = yield* SubscriptionRef.make<ThreadInputKey | null>(null);
  const notifications = SubscriptionRef.changes(changes).pipe(Stream.zipWithIndex);
  return {
    subscribe: (
      id: AuthSessionId,
      key: ThreadInputKey,
      engine: Pick<OrchestrationEngineShape, "subscribeDomainEvents">,
    ) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Install both listeners before the first read so a commit between
          // opening the view and receiving the first snapshot is never missed.
          const events = yield* engine.subscribeDomainEvents;
          return Stream.merge(
            notifications.pipe(
              Stream.filter(
                ([change, index]) =>
                  index === 0 ||
                  !change ||
                  (change.threadId === key.threadId && change.requestId === key.requestId),
              ),
            ),
            events.pipe(Stream.filter((event) => affectsInput(event, key))),
          ).pipe(
            // A new notification or unsubscribe cancels the previous deadline.
            Stream.switchMap(() =>
              watchAccess(
                sql.withTransaction(readDraft(sql, id, key)).pipe(
                  Effect.map((result) => ({
                    value: snapshotOf(result),
                    expiresAt: result.state === "open" ? result.expiresAt : null,
                  })),
                  Effect.mapError(asInputError),
                ),
              ),
            ),
            Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
          );
        }),
      ),
    edit: (id: AuthSessionId, input: ThreadInputEdit) =>
      sql.withTransaction(editDraft(sql, id, input)).pipe(
        Effect.mapError(asInputError),
        Effect.tap((result) =>
          result.saved
            ? SubscriptionRef.set(changes, { threadId: input.threadId, requestId: input.requestId })
            : Effect.void,
        ),
        Effect.uninterruptible,
      ),
    devices: (id: AuthSessionId) =>
      notifications.pipe(
        Stream.filter(([change, index]) => index === 0 || !change),
        Stream.switchMap(() =>
          watchAccess(
            sql.withTransaction(selectedDevices(sql, id)).pipe(Effect.mapError(asInputError)),
          ),
        ),
      ),
    setDevice: (id: AuthSessionId, input: ThreadInputDeviceChange) =>
      sql
        .withTransaction(changeDevice(sql, id, input))
        .pipe(
          Effect.mapError(asInputError),
          Effect.andThen(SubscriptionRef.set(changes, null)),
          Effect.uninterruptible,
        ),
  } satisfies ThreadInputsShape;
});

export class ThreadInputs extends Context.Service<ThreadInputs, ThreadInputsShape>()(
  "threadlines/threadInput/ThreadInputs",
) {}

export const ThreadInputsLive = Layer.effect(ThreadInputs, makeThreadInputs);
