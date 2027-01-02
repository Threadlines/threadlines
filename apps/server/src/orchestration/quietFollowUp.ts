/** Decide visibility once, in the same transaction as the terminal event. */
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import type { ThreadId, TurnId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ROOM_MCP_SERVER_NAME } from "../mcp/roomToolAccess.ts";
import type { ProjectionSnapshotQueryShape } from "./Services/ProjectionSnapshotQuery.ts";
import type * as SqlClient from "effect/sql/SqlClient";

/** Long enough for "Nothing new, and the result is recorded", too short for a report. */
export const QUIET_CLOSING_LINE_MAX_CHARS = 300;

/** These agents finish and timestamp their text before the next tool call runs. */
const TIMED_REPLY_PROVIDERS = new Set(["claudeAgent", "codex"]);

/**
 * Agents often sign off after recording a quiet check, even when asked not to.
 * One short line that asks nothing is a sign-off. Anything else may be an answer.
 */
export function isQuietClosingLine(text: string): boolean {
  const line = text.trim();
  return line.length <= QUIET_CLOSING_LINE_MAX_CHARS && !/[\r\n?？؟՞፧⁇⁈⁉\u037e]/u.test(line);
}

interface ToolCallRow {
  readonly kind: string;
  readonly id: string | null;
  readonly name: string | null;
  readonly server: string | null;
  readonly tool: string | null;
  readonly nested: string | null;
}

/** Recognizes the room's own tools by structured identity, never by display text. */
function isRoomCall(call: ToolCallRow, allowed: ReadonlyArray<string>): boolean {
  if (call.server !== null || call.tool !== null) {
    const tool = call.tool === "tool_call" ? call.nested : call.tool;
    return call.server === ROOM_MCP_SERVER_NAME && allowed.includes(tool ?? "");
  }
  return allowed.some((tool) => call.name === `mcp__${ROOM_MCP_SERVER_NAME}__${tool}`);
}

/** True when the turn said nothing, or only signed off right after its finish call. */
const saidNothingNew = (sql: SqlClient.SqlClient, threadId: ThreadId, turnId: TurnId) =>
  Effect.gen(function* () {
    const replies = yield* sql<{
      text: string;
      streaming: number;
      attachments: number;
      createdAt: string;
    }>`
      SELECT text, is_streaming AS streaming, created_at AS "createdAt",
        coalesce(json_array_length(attachments_json), 0) AS attachments
      FROM projection_thread_messages
      WHERE thread_id = ${threadId} AND turn_id = ${turnId} AND role = 'assistant'
      LIMIT 2
    `;
    const [reply] = replies;
    if (!reply) return true;
    if (
      replies.length > 1 ||
      reply.streaming !== 0 ||
      reply.attachments > 0 ||
      !isQuietClosingLine(reply.text)
    )
      return false;
    const finishes = yield* sql<{ recordedAt: string | null; provider: string | null }>`
      SELECT json_extract(r.finish_json, '$.recordedAt') AS "recordedAt",
        s.provider_name AS provider
      FROM scheduled_runs r JOIN projection_thread_sessions s ON s.thread_id = r.thread_id
      WHERE r.thread_id = ${threadId} AND r.status IN ('launching','queued','started')
        AND json_extract(r.finish_json, '$.turnId') = ${turnId}
    `;
    const [finish] = finishes;
    if (
      finishes.length !== 1 ||
      !finish?.recordedAt ||
      !TIMED_REPLY_PROVIDERS.has(finish.provider ?? "") ||
      reply.createdAt <= finish.recordedAt
    )
      return false;
    const activities = yield* sql<ToolCallRow & { tone: string; createdAt: string }>`
      SELECT tone, kind, created_at AS "createdAt",
        json_extract(payload_json, '$.toolCallId') AS id,
        json_extract(payload_json, '$.data.toolName') AS name,
        coalesce(json_extract(payload_json, '$.data.item.server'),
                 json_extract(payload_json, '$.data.server')) AS server,
        coalesce(json_extract(payload_json, '$.data.item.tool'),
                 json_extract(payload_json, '$.data.tool')) AS tool,
        coalesce(json_extract(payload_json, '$.data.item.arguments.tool'),
                 json_extract(payload_json, '$.data.arguments.tool')) AS nested
      FROM projection_thread_activities
      WHERE thread_id = ${threadId} AND turn_id = ${turnId} AND side_turn_id IS NULL
    `;
    // Someone who answered during the check may be waiting for this reply.
    if (activities.some(({ kind }) => /^(approval|user-input)\./u.test(kind))) return false;
    // A tool still running after the finish call, even one started before it,
    // could have found what the line reports. The finish call's own end is fine.
    const finishCalls = activities.filter((call) => isRoomCall(call, ["scheduled_run_finish"]));
    const finishIds = new Set(finishCalls.flatMap(({ id }) => (id ? [id] : [])));
    return activities.every(
      (call) =>
        call.tone !== "tool" ||
        call.createdAt <= finish.recordedAt! ||
        finishCalls.includes(call) ||
        (call.id !== null && finishIds.has(call.id)),
    );
  });

/** Only the matching provider completion and a clean final capture can confirm an empty follow-up. */
export function confirmQuietFollowUp(
  sql: SqlClient.SqlClient,
  snapshots: ProjectionSnapshotQueryShape,
  threadId: ThreadId,
  turnId: TurnId,
  verifiedEmptyDiff: boolean,
) {
  return Effect.gen(function* () {
    // Recheck the current projection. A newer send, held approval, real answer
    // or missing fact leaves ordinary completion and all of its cues intact.
    const shell = yield* snapshots.getThreadShellById(threadId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (
      !shell ||
      hasLiveSideTurn(shell) ||
      shell.outsideWork?.length ||
      shell.awaitedChildThreadCount > 0 ||
      shell.hasPendingApprovals ||
      shell.hasPendingUserInput ||
      shell.hasActionableProposedPlan ||
      shell.queuedFollowUps?.some((entry) => entry.scheduledTaskId === undefined)
    )
      return false;
    if (!(yield* saidNothingNew(sql, threadId, turnId))) return false;
    if (!verifiedEmptyDiff) {
      // An MCP tool can write files without producing a file_change. Admit
      // only the room's own discovery and finish calls, using structured tool
      // identities from Claude, Codex and compact clients, never display text.
      const calls = yield* sql<ToolCallRow>`
        SELECT kind, json_extract(payload_json, '$.toolCallId') AS id,
          json_extract(payload_json, '$.data.toolName') AS name,
          coalesce(json_extract(payload_json, '$.data.item.server'),
                   json_extract(payload_json, '$.data.server')) AS server,
          coalesce(json_extract(payload_json, '$.data.item.tool'),
                   json_extract(payload_json, '$.data.tool')) AS tool,
          coalesce(json_extract(payload_json, '$.data.item.arguments.tool'),
                   json_extract(payload_json, '$.data.arguments.tool')) AS nested
        FROM projection_thread_activities
        WHERE thread_id = ${threadId} AND turn_id = ${turnId} AND side_turn_id IS NULL
          AND json_extract(payload_json, '$.itemType') = 'mcp_tool_call'
      `;
      const allowed = ["tool_help", "app_guide", "scheduled_run_finish"];
      const identified = new Set<string>();
      for (const call of calls) {
        if (call.kind === "tool.progress") continue;
        if (!isRoomCall(call, allowed)) return false;
        if (call.id) identified.add(call.id);
      }
      // Progress rows omit the tool data. Only a matching call can account for one.
      if (
        calls.some(
          (call) => call.kind === "tool.progress" && (!call.id || !identified.has(call.id)),
        )
      )
        return false;
    }
    const rows = yield* sql`
      UPDATE scheduled_runs AS r
      SET finish_json = json_set(finish_json, '$.quietConfirmed', json('true'))
      WHERE r.thread_id = ${threadId} AND r.status IN ('launching','queued','started')
        AND json_extract(r.finish_json, '$.turnId') = ${turnId}
        AND json_extract(r.finish_json, '$.followUpMessageId') = r.message_id
        AND json_type(r.finish_json, '$.nothingToReport') = 'true'
        AND json_type(r.finish_json, '$.providerCompleted') = 'true'
        AND coalesce(json_array_length(r.finish_json, '$.problems'), 0) = 0
        AND json_extract(r.launch_json, '$.target.kind') = 'thread'
        AND EXISTS (
          SELECT 1 FROM projection_threads h
          JOIN projection_turns t ON t.thread_id = h.thread_id AND t.turn_id = h.latest_turn_id
          JOIN projection_thread_sessions s ON s.thread_id = h.thread_id
          WHERE h.thread_id = r.thread_id AND h.deleted_at IS NULL
            AND t.turn_id = ${turnId} AND t.pending_message_id = r.message_id AND t.state = 'running'
            AND json_extract(h.scheduled_attention_json, '$.messageId') = r.message_id
            AND json_extract(h.scheduled_attention_json, '$.turnId') = t.turn_id
            AND json_type(h.scheduled_attention_json, '$.quiet') = 'false'
            AND h.blocking_user_input_count = 0
            AND h.interaction_mode = 'default'
            AND s.awaited_background_tasks = '[]' AND s.left_running_tasks = '[]'
            AND s.other_agents_left_running_tasks = '[]'
            AND s.status NOT IN ('error', 'interrupted', 'stopped')
            AND s.stop_requested_turn_id IS NULL AND s.last_error IS NULL
            AND s.pending_background_task_count = 0 AND s.awaited_background_task_count = 0
            AND s.participant_id IS json_extract(r.launch_json, '$.target.participantId')
            AND h.archived_at IS NULL
            AND (SELECT count(*) FROM scheduled_runs other
              WHERE other.thread_id = r.thread_id AND other.message_id = r.message_id) = 1
            AND (s.active_turn_id IS NULL OR s.active_turn_id = t.turn_id)
            AND NOT EXISTS (SELECT 1 FROM projection_thread_pages p
              WHERE p.thread_id = h.thread_id AND p.turn_id = t.turn_id)
            -- A command can edit files. A subagent's commands may only surface as its launch.
            AND NOT EXISTS (SELECT 1 FROM projection_thread_activities a
              WHERE a.thread_id = h.thread_id AND a.turn_id = t.turn_id
                AND a.side_turn_id IS NULL
                AND (json_extract(a.payload_json, '$.itemType') = 'file_change'
                  OR (${verifiedEmptyDiff ? 1 : 0} = 0
                    AND (json_extract(a.payload_json, '$.itemType') IN
                      ('command_execution', 'collab_agent_tool_call')
                      -- Some adapters use image_view for generation as well as reads.
                      OR (json_extract(a.payload_json, '$.itemType') = 'image_view'
                        AND coalesce(json_extract(a.payload_json, '$.data.item.type'), '') <> 'imageView'
                        AND coalesce(json_extract(a.payload_json, '$.data.toolName'), '') <> 'Read')
                      -- ACP provides a kind. A bare tool name is meaningful only
                      -- to its adapter. Pi's tool_search can be an unknown MCP
                      -- call in OpenCode when the server list is unavailable.
                      OR (json_extract(a.payload_json, '$.itemType') = 'dynamic_tool_call'
                        AND CASE
                          WHEN json_type(a.payload_json, '$.data.toolCallId') IS NOT NULL
                            OR json_type(a.payload_json, '$.data.kind') IS NOT NULL
                          THEN coalesce(json_extract(a.payload_json, '$.data.kind'), '')
                            NOT IN ('read', 'think')
                          WHEN s.provider_name = 'muse'
                          THEN coalesce(json_extract(a.payload_json, '$.data.toolName'), '')
                            NOT IN ('read_file', 'web_fetch', 'read_skill', 'grep', 'glob')
                          WHEN s.provider_name = 'claudeAgent'
                          THEN coalesce(json_extract(a.payload_json, '$.data.toolName'), '')
                            NOT IN ('Read', 'Grep', 'Glob', 'WebFetch', 'ToolSearch')
                          WHEN s.provider_name = 'opencode'
                          THEN coalesce(json_extract(a.payload_json, '$.data.toolName'), '')
                            NOT IN ('read', 'grep', 'glob', 'webfetch')
                          WHEN s.provider_name = 'pi'
                          THEN coalesce(json_extract(a.payload_json, '$.data.toolName'), '')
                            NOT IN ('read', 'grep', 'find', 'ls', 'tool_search')
                          ELSE 1
                        END)))))
            AND NOT EXISTS (SELECT 1 FROM scheduled_task_requests q
              WHERE q.thread_id = h.thread_id AND q.status = 'waiting')
        )
      RETURNING task_id
    `;
    return rows.length === 1;
  }).pipe(
    // Failure of this optional write must not prevent ordinary turn settlement.
    Effect.orElseSucceed(() => false),
  );
}
