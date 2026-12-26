import { EventId, MessageId, ThreadId } from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { OrchestrationEventStore } from "../Services/OrchestrationEventStore.ts";
import { OrchestrationEventStoreLive } from "./OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";

const layer = it.layer(
  OrchestrationEventStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
);

layer("OrchestrationEventStore", (it) => {
  it.effect("streams bounded pages in sequence order and stops at the requested limit", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-paged");
      yield* Effect.addFinalizer(() =>
        sql`DELETE FROM orchestration_events WHERE stream_id = ${threadId}`.pipe(Effect.orDie),
      );
      const sequences: number[] = [];
      for (let i = 0; i < 70; i++) {
        const event = yield* store.append({
          type: "thread.message-sent",
          eventId: EventId.make(`evt-page-${i}`),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId,
            messageId: MessageId.make(`msg-page-${i}`),
            role: "assistant",
            text: String(i),
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        sequences.push(event.sequence);
      }
      const read = (limit = 67) => store.readFromSequence(sequences[0]!, limit);
      assert.deepEqual(
        (yield* Stream.runCollect(read(64))).map((event) => event.sequence),
        sequences.slice(1, 65),
      );
      const events = yield* Stream.runCollect(read());
      assert.deepEqual(
        events.map((event) => event.sequence),
        sequences.slice(1, 68),
      );

      // A consumer that stops after one event must not decode a later page.
      yield* sql`UPDATE orchestration_events SET payload_json = '{' WHERE sequence = ${sequences[33]!}`;
      const first = yield* Stream.runCollect(read().pipe(Stream.take(1)));
      assert.deepEqual(first, events.slice(0, 1));
      assert.equal((yield* Effect.result(Stream.runDrain(read())))._tag, "Failure");
    }).pipe(Effect.scoped),
  );

  it.effect("reads one thread's events within a sequence range, up to a limit", () =>
    Effect.gen(function* () {
      const eventStore = yield* OrchestrationEventStore;
      const now = "2026-01-01T00:00:00.000Z";
      const appendMessage = (threadId: string, index: number) =>
        eventStore.append({
          type: "thread.message-sent",
          eventId: EventId.make(`evt-range-${threadId}-${index}`),
          aggregateKind: "thread",
          aggregateId: ThreadId.make(threadId),
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId: ThreadId.make(threadId),
            messageId: MessageId.make(`message-range-${threadId}-${index}`),
            role: "assistant",
            text: `${threadId} ${index}`,
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });

      // Interleaved with another thread's events, as when chats work at once.
      const ownSequences: number[] = [];
      for (let index = 0; index < 5; index += 1) {
        ownSequences.push((yield* appendMessage("thread-range", index)).sequence);
        yield* appendMessage("thread-range-other", index);
      }

      const read = (from: number, to: number, limit: number) =>
        eventStore
          .readThreadEvents({
            threadId: ThreadId.make("thread-range"),
            fromSequenceExclusive: from,
            toSequenceInclusive: to,
            limit,
          })
          .pipe(Effect.map((events) => events.map((event) => event.sequence)));

      assert.deepEqual(
        yield* read(ownSequences[0]!, ownSequences[3]!, 10),
        ownSequences.slice(1, 4),
      );
      assert.deepEqual(yield* read(0, Number.MAX_SAFE_INTEGER, 2), ownSequences.slice(0, 2));
    }),
  );
});
