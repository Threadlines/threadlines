import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { toPersistenceSqlError } from "../Errors.ts";
import {
  RestartContinueRecord,
  RestartContinueRepository,
  type RestartContinueRepositoryShape,
} from "../Services/RestartContinues.ts";

const RecordJson = Schema.fromJsonString(RestartContinueRecord);
const encodeRecord = Schema.encodeEffect(RecordJson);
const decodeRecord = Schema.decodeUnknownOption(RecordJson);

const makeRestartContinueRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const put: RestartContinueRepositoryShape["put"] = (record) =>
    encodeRecord(record).pipe(
      Effect.flatMap(
        (json) => sql`
          INSERT INTO restart_continues (thread_id, record_json, created_at)
          VALUES (${record.threadId}, ${json}, ${record.cutAt})
          ON CONFLICT (thread_id) DO UPDATE SET
            record_json = excluded.record_json,
            created_at = excluded.created_at
        `,
      ),
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("RestartContinueRepository.put")),
    );

  const list: RestartContinueRepositoryShape["list"] = () =>
    sql<{ readonly json: string }>`
      SELECT record_json AS "json" FROM restart_continues ORDER BY created_at, thread_id
    `.pipe(
      Effect.map((rows) => rows.flatMap((row) => Option.toArray(decodeRecord(row.json)))),
      Effect.mapError(toPersistenceSqlError("RestartContinueRepository.list")),
    );

  const remove: RestartContinueRepositoryShape["remove"] = ({ threadId, commandId }) =>
    sql`
      DELETE FROM restart_continues
      WHERE thread_id = ${threadId}
        AND json_extract(record_json, '$.commandId') = ${commandId}
    `.pipe(
      Effect.asVoid,
      Effect.mapError(toPersistenceSqlError("RestartContinueRepository.remove")),
    );

  return { put, list, remove } satisfies RestartContinueRepositoryShape;
});

export const RestartContinueRepositoryLive = Layer.effect(
  RestartContinueRepository,
  makeRestartContinueRepository,
);
