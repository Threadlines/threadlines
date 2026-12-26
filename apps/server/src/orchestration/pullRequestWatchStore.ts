import type {
  OrchestrationCommand,
  OrchestrationEvent,
  ThreadId,
  TurnId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { stillOwnsWatch } from "./pullRequestWatchGuard.ts";
import type { ProjectionThreadState } from "./Services/ProjectionSnapshotQuery.ts";
import { PullRequestWatch, watchMessage } from "./pullRequestWatch.ts";

const record = Schema.fromJsonString(PullRequestWatch);
const encode = Schema.encodeSync(record);
const decode = Schema.decodeUnknownEffect(record);

export function pullRequestWatchStore(sql: SqlClient.SqlClient) {
  const list = (threadId?: ThreadId) =>
    sql<{ record_json: string }>`
      SELECT record_json FROM pull_request_watches
      ${threadId === undefined ? sql`` : sql`WHERE thread_id = ${threadId}`}
      ORDER BY rowid
    `.pipe(Effect.flatMap((rows) => Effect.forEach(rows, (row) => decode(row.record_json))));
  const cancel = (threadId: ThreadId, participantId: ThreadParticipantId | null, number: number) =>
    sql`DELETE FROM pull_request_watches
      WHERE thread_id = ${threadId} AND participant = ${participantId ?? ""} AND number = ${number}`;
  return {
    list,
    cancel,
    hasReview: (threadId: ThreadId, turnId: TurnId) =>
      sql`
      SELECT 1 FROM projection_thread_action_reviews WHERE thread_id = ${threadId} AND turn_id = ${turnId} LIMIT 1
    `.pipe(Effect.map((rows) => rows.length > 0)),
    put: (watch: PullRequestWatch) => sql`
      INSERT INTO pull_request_watches (thread_id, participant, number, watch_id, record_json)
      VALUES (${watch.threadId}, ${watch.participantId ?? ""}, ${watch.number}, ${watch.id}, ${encode(watch)})
      ON CONFLICT (thread_id, participant, number) DO UPDATE SET
        watch_id = excluded.watch_id, record_json = excluded.record_json
    `,
    // An old read that finishes after Stop, a cancellation or a replacement can't revive it.
    update: (watch: PullRequestWatch) => sql`
      UPDATE pull_request_watches SET record_json = ${encode(watch)} WHERE watch_id = ${watch.id}
    `,
    remove: (id: string) => sql`DELETE FROM pull_request_watches WHERE watch_id = ${id}`,
  };
}

/** In the engine's transaction. A stopped watch can't dispatch, and a crash can't replay a result. */
export function claimPullRequestWatch(
  sql: SqlClient.SqlClient,
  command: Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
  thread: ProjectionThreadState | undefined,
) {
  return Effect.gen(function* () {
    if (command.pullRequestWatchId !== undefined) {
      const [claimed] = yield* sql<{ record_json: string }>`
        DELETE FROM pull_request_watches
        WHERE watch_id = ${command.pullRequestWatchId} AND thread_id = ${command.threadId}
          AND participant = ${command.participantId ?? ""}
          AND json_extract(record_json, '$.result') IS NOT NULL
        RETURNING record_json
      `;
      const watch = claimed ? yield* decode(claimed.record_json).pipe(Effect.orDie) : null;
      if (
        !thread ||
        !watch?.result ||
        !stillOwnsWatch(thread, watch) ||
        command.message.messageId !== watch.id ||
        command.message.text !== watchMessage(watch, watch.result)
      ) {
        return yield* new OrchestrationCommandInvariantError({
          commandType: command.type,
          detail: "This pull request watch has ended.",
        });
      }
    }
    // A fix turn already reports this failure to the thread's own agent.
    const fix = command.pullRequestFailure;
    if (fix) {
      yield* sql`DELETE FROM pull_request_watches
        WHERE thread_id = ${command.threadId} AND participant = '' AND number = ${fix.number}
          AND json_extract(record_json, '$.headSha') = ${fix.headSha}
          AND (
            (${fix.checks ? 1 : 0} AND (json_extract(record_json, '$.until') = 'checks' OR ${fix.required ? 1 : 0}))
            OR (${fix.queueExitId} IS NOT NULL AND json_extract(record_json, '$.until') = 'merge'
                AND json_extract(record_json, '$.previousExitId') IS NOT ${fix.queueExitId})
          )`;
    }
  });
}

export function cancelWatchesForEvent(
  sql: SqlClient.SqlClient,
  event: OrchestrationEvent,
  command: OrchestrationCommand,
) {
  switch (event.type) {
    case "thread.participant-removed":
      return sql`DELETE FROM pull_request_watches WHERE thread_id = ${event.payload.threadId}
        AND participant = ${event.payload.participantId}`;
    case "thread.session-stop-requested":
      if (command.type === "thread.session.stop" && command.cause === "cleanup") return;
      return sql`DELETE FROM pull_request_watches WHERE thread_id = ${event.payload.threadId}`;
    case "thread.turn-interrupt-requested":
    case "thread.archived":
    case "thread.deleted":
    case "thread.move-queued":
    case "thread.move-started":
    case "thread.checkpoint-revert-requested":
      return sql`DELETE FROM pull_request_watches WHERE thread_id = ${event.payload.threadId}`;
  }
}
