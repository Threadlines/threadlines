import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import { NonNegativeInt, SideTurnId, ThreadParticipantId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { toPersistenceDecodeError, toPersistenceSqlError } from "../Errors.ts";
import {
  deleteThreadMediaForThread,
  replaceThreadMedia,
  threadMediaForActivity,
} from "../threadMedia.ts";

import {
  DeleteProjectionThreadActivitiesInput,
  ListProjectionThreadActivitiesInput,
  ProjectionThreadActivity,
  ProjectionThreadActivityRepository,
  type ProjectionThreadActivityRepositoryShape,
} from "../Services/ProjectionThreadActivities.ts";

const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    payload: Schema.fromJsonString(Schema.Unknown),
    sequence: Schema.NullOr(NonNegativeInt),
    eventSequence: Schema.NullOr(NonNegativeInt),
    sideTurnId: Schema.NullOr(SideTurnId),
    participantId: Schema.NullOr(ThreadParticipantId),
  }),
);

function toProjectionThreadActivity(
  row: typeof ProjectionThreadActivityDbRowSchema.Type,
): ProjectionThreadActivity {
  return {
    activityId: row.activityId,
    ...(row.eventSequence !== null ? { eventSequence: row.eventSequence } : {}),
    threadId: row.threadId,
    turnId: row.turnId,
    ...(row.sideTurnId !== null ? { sideTurnId: row.sideTurnId } : {}),
    ...(row.participantId !== null ? { participantId: row.participantId } : {}),
    tone: row.tone,
    kind: row.kind,
    summary: row.summary,
    payload: row.payload,
    ...(row.sequence !== null ? { sequence: row.sequence } : {}),
    createdAt: row.createdAt,
  };
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown) =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

const makeProjectionThreadActivityRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsertProjectionThreadActivityRow = SqlSchema.void({
    Request: ProjectionThreadActivity,
    execute: (row) =>
      sql`
            INSERT INTO projection_thread_activities (
              activity_id,
              event_sequence,
              thread_id,
              turn_id,
              side_turn_id,
              participant_id,
              tone,
              kind,
              summary,
              payload_json,
              sequence,
              created_at
            )
            VALUES (
              ${row.activityId},
          ${row.eventSequence ?? null},
              ${row.threadId},
              ${row.turnId},
              ${row.sideTurnId ?? null},
              ${row.participantId ?? null},
              ${row.tone},
              ${row.kind},
              ${row.summary},
              ${JSON.stringify(row.payload)},
              ${row.sequence ?? null},
              ${row.createdAt}
            )
            ON CONFLICT (activity_id)
            DO UPDATE SET
              thread_id = excluded.thread_id,
              turn_id = excluded.turn_id,
              side_turn_id = excluded.side_turn_id,
              participant_id = excluded.participant_id,
              tone = excluded.tone,
              kind = excluded.kind,
              summary = excluded.summary,
              payload_json = excluded.payload_json,
              sequence = excluded.sequence,
              created_at = excluded.created_at
          `,
  });

  const listProjectionThreadActivityRows = SqlSchema.findAll({
    Request: ListProjectionThreadActivitiesInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          side_turn_id AS "sideTurnId",
          participant_id AS "participantId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
        ORDER BY
          event_sequence ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  // The kind list is literal SQL, in the exact order of the partial index
  // idx_projection_thread_activities_prompt_kinds (migration 070): SQLite only
  // uses a partial index whose WHERE matches the query's term exactly.
  const listProjectionThreadPromptActivityRows = SqlSchema.findAll({
    Request: ListProjectionThreadActivitiesInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          side_turn_id AS "sideTurnId",
          participant_id AS "participantId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND kind IN (
            'approval.requested', 'approval.resolved', 'provider.approval.respond.failed',
            'user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed'
          )
        ORDER BY
          event_sequence ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const deleteProjectionThreadActivityRows = SqlSchema.void({
    Request: DeleteProjectionThreadActivitiesInput,
    execute: ({ threadId }) =>
      sql`
        DELETE FROM projection_thread_activities
        WHERE thread_id = ${threadId}
      `,
  });

  // Only tool steps show pictures; their media is rewritten with them.
  const upsert: ProjectionThreadActivityRepositoryShape["upsert"] = (row) =>
    upsertProjectionThreadActivityRow(row).pipe(
      Effect.andThen(
        row.kind.startsWith("tool.")
          ? replaceThreadMedia(
              sql,
              row.activityId,
              threadMediaForActivity({ ...row, eventSequence: row.eventSequence ?? null }),
            )
          : Effect.void,
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionThreadActivityRepository.upsert:query",
          "ProjectionThreadActivityRepository.upsert:encodeRequest",
        ),
      ),
    );

  const listByThreadId: ProjectionThreadActivityRepositoryShape["listByThreadId"] = (input) =>
    listProjectionThreadActivityRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionThreadActivityRepository.listByThreadId:query",
          "ProjectionThreadActivityRepository.listByThreadId:decodeRows",
        ),
      ),
      Effect.map((rows) => rows.map(toProjectionThreadActivity)),
    );

  const listPromptsByThreadId: ProjectionThreadActivityRepositoryShape["listPromptsByThreadId"] = (
    input,
  ) =>
    listProjectionThreadPromptActivityRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionThreadActivityRepository.listPromptsByThreadId:query",
          "ProjectionThreadActivityRepository.listPromptsByThreadId:decodeRows",
        ),
      ),
      Effect.map((rows) => rows.map(toProjectionThreadActivity)),
    );

  const deleteByThreadId: ProjectionThreadActivityRepositoryShape["deleteByThreadId"] = (input) =>
    deleteProjectionThreadActivityRows(input).pipe(
      Effect.andThen(
        sql`DELETE FROM projection_thread_action_reviews WHERE thread_id = ${input.threadId}`,
      ),
      Effect.andThen(deleteThreadMediaForThread(sql, input.threadId, "activity")),
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadActivityRepository.deleteByThreadId:query"),
      ),
    );

  return {
    upsert,
    listByThreadId,
    listPromptsByThreadId,
    deleteByThreadId,
  } satisfies ProjectionThreadActivityRepositoryShape;
});

export const ProjectionThreadActivityRepositoryLive = Layer.effect(
  ProjectionThreadActivityRepository,
  makeProjectionThreadActivityRepository,
);
