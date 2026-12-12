import {
  NonNegativeInt,
  isProviderDriverKind,
  isProviderInstanceId,
  type OrchestrationSubagent,
} from "@threadlines/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { toPersistenceSqlError } from "../Errors.ts";
import {
  LiveSubagentRef,
  ProjectionThreadSubagent,
  ProjectionThreadSubagentRepository,
  ProjectionThreadSubagentThreadInput,
  type ProjectionThreadSubagentRepositoryShape,
} from "../Services/ProjectionThreadSubagents.ts";

/** SQLite keeps the optional flag as NULL/0/1, and each unknown provider fact
 *  as NULL. The provider columns are read as plain text and checked after: a
 *  value that is not a valid id is an unknown fact, not an unreadable row,
 *  which would fail the whole snapshot. */
export const ProjectionThreadSubagentDbRowSchema = ProjectionThreadSubagent.mapFields(
  Struct.assign({
    isBackgrounded: Schema.NullOr(Schema.Number),
    agentProvider: Schema.NullOr(Schema.String),
    sessionProvider: Schema.NullOr(Schema.String),
    sessionProviderInstanceId: Schema.NullOr(Schema.String),
    resultEventSequence: Schema.NullOr(NonNegativeInt),
    liveEventSequence: Schema.NullOr(NonNegativeInt),
  }),
);

export function toProjectionThreadSubagent(
  row: Schema.Schema.Type<typeof ProjectionThreadSubagentDbRowSchema>,
): ProjectionThreadSubagent {
  const {
    isBackgrounded,
    agentProvider,
    sessionProvider,
    sessionProviderInstanceId,
    resultEventSequence,
    liveEventSequence,
    ...rest
  } = row;
  return {
    ...rest,
    ...(isBackgrounded !== null ? { isBackgrounded: isBackgrounded === 1 } : {}),
    ...(isProviderDriverKind(agentProvider) ? { agentProvider } : {}),
    ...(isProviderDriverKind(sessionProvider) ? { sessionProvider } : {}),
    ...(isProviderInstanceId(sessionProviderInstanceId) ? { sessionProviderInstanceId } : {}),
    ...(resultEventSequence !== null ? { resultEventSequence } : {}),
    ...(liveEventSequence !== null ? { liveEventSequence } : {}),
  };
}

export function subagentBackgroundedColumn(row: OrchestrationSubagent): number | null {
  return row.isBackgrounded === undefined ? null : row.isBackgrounded ? 1 : 0;
}

const makeProjectionThreadSubagentRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Startup only needs live identifiers, including archived threads. Avoid
  // loading every thread's history and every completed agent's result.
  const liveRefs = SqlSchema.findAll({
    Request: Schema.Void,
    Result: LiveSubagentRef,
    execute: () => sql`
      SELECT agents.thread_id AS "threadId", agents.turn_id AS "turnId",
             agents.agent_thread_id AS "agentThreadId", agents.spawn_call_id AS "spawnCallId"
      FROM projection_thread_subagents agents
      INNER JOIN projection_threads threads ON threads.thread_id = agents.thread_id
      WHERE threads.deleted_at IS NULL
        AND agents.status IN ('starting', 'running', 'waiting')
        AND (agents.agent_thread_id IS NOT NULL OR agents.spawn_call_id IS NOT NULL)
      ORDER BY agents.thread_id, agents.subagent_id
    `,
  });
  const listLiveRefs: ProjectionThreadSubagentRepositoryShape["listLiveRefs"] = () =>
    liveRefs(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadSubagentRepository.listLiveRefs:query"),
      ),
    );

  const listRows = SqlSchema.findAll({
    Request: ProjectionThreadSubagentThreadInput,
    Result: ProjectionThreadSubagentDbRowSchema,
    execute: ({ threadId }) => sql`
      SELECT
        thread_id AS "threadId", subagent_id AS "id", agent_thread_id AS "agentThreadId",
        parent_agent_thread_id AS "parentAgentThreadId",
        spawn_call_id AS "spawnCallId", transcript_agent_id AS "transcriptAgentId",
        turn_id AS "turnId", agent_path AS "agentPath", parent_agent_path AS "parentAgentPath",
        tree_depth AS "treeDepth", is_backgrounded AS "isBackgrounded",
        agent_provider AS "agentProvider", session_provider AS "sessionProvider",
        session_provider_instance_id AS "sessionProviderInstanceId",
        nickname, role, objective, status,
        requested_model AS "requestedModel", resolved_model AS "resolvedModel",
        reasoning_effort AS "reasoningEffort", model_provenance AS "modelProvenance",
        reasoning_effort_provenance AS "reasoningEffortProvenance",
        result_body AS "resultBody", result_created_at AS "resultCreatedAt",
        result_event_sequence AS "resultEventSequence", live_event_sequence AS "liveEventSequence",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM projection_thread_subagents
      WHERE thread_id = ${threadId}
      ORDER BY created_at ASC, subagent_id ASC
    `,
  });

  const listByThreadId: ProjectionThreadSubagentRepositoryShape["listByThreadId"] = (input) =>
    listRows(input).pipe(
      Effect.map((rows) => rows.map(toProjectionThreadSubagent)),
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadSubagentRepository.listByThreadId:query"),
      ),
    );

  const replaceByThreadId: ProjectionThreadSubagentRepositoryShape["replaceByThreadId"] = (
    threadId,
    rows,
  ) =>
    Effect.gen(function* () {
      yield* sql`DELETE FROM projection_thread_subagents WHERE thread_id = ${threadId}`;
      if (!Arr.isReadonlyArrayNonEmpty(rows)) return;
      yield* sql`
        INSERT INTO projection_thread_subagents ${sql.insert(
          Arr.map(rows, (row: OrchestrationSubagent) => ({
            thread_id: threadId,
            subagent_id: row.id,
            agent_thread_id: row.agentThreadId,
            parent_agent_thread_id: row.parentAgentThreadId,
            spawn_call_id: row.spawnCallId,
            transcript_agent_id: row.transcriptAgentId,
            turn_id: row.turnId,
            agent_path: row.agentPath,
            parent_agent_path: row.parentAgentPath,
            tree_depth: row.treeDepth,
            is_backgrounded: subagentBackgroundedColumn(row),
            agent_provider: row.agentProvider ?? null,
            session_provider: row.sessionProvider ?? null,
            session_provider_instance_id: row.sessionProviderInstanceId ?? null,
            nickname: row.nickname,
            role: row.role,
            objective: row.objective,
            status: row.status,
            requested_model: row.requestedModel,
            resolved_model: row.resolvedModel,
            reasoning_effort: row.reasoningEffort,
            model_provenance: row.modelProvenance,
            reasoning_effort_provenance: row.reasoningEffortProvenance,
            result_body: row.resultBody,
            result_event_sequence: row.resultEventSequence ?? null,
            live_event_sequence: row.liveEventSequence ?? null,
            result_created_at: row.resultCreatedAt,
            created_at: row.createdAt,
            updated_at: row.updatedAt,
          })),
        )}
      `;
    }).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadSubagentRepository.replaceByThreadId:query"),
      ),
    );

  return {
    listLiveRefs,
    listByThreadId,
    replaceByThreadId,
  } satisfies ProjectionThreadSubagentRepositoryShape;
});

export const ProjectionThreadSubagentRepositoryLive = Layer.effect(
  ProjectionThreadSubagentRepository,
  makeProjectionThreadSubagentRepository,
);
