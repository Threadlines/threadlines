import { ThreadId } from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { threadMoveRefusals } from "../orchestration/threadMoveDecisions.ts";
import { makeThreadMoveContextReader } from "./threadMoveView.ts";

const layer = it.layer(
  OrchestrationProjectionSnapshotQueryLive.pipe(
    Layer.provideMerge(RepositoryIdentityResolverLive),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  ),
);

layer("threadMoveView", (it) => {
  it.effect(
    "reads the thread, its attached children and the threads in its checkout, and nothing else",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, deleted_at)
        VALUES ('project-1', 'Project', '/repo', '{"provider":"codex","model":"gpt-5-codex"}', '[]', '2026-02-24T00:00:00.000Z', '2026-02-24T00:00:00.000Z', NULL)`;
        const thread = (
          id: string,
          worktree: string | null,
          parent: string | null = null,
          deletedAt: string | null = null,
        ) =>
          sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count, pending_user_input_count, has_actionable_proposed_plan, parent_thread_id, attached_to_parent, created_at, updated_at, deleted_at)
          VALUES (${id}, 'project-1', ${id}, '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default', NULL, ${worktree}, NULL, NULL, 0, 0, 0, ${parent}, ${parent === null ? 0 : 1}, '2026-02-24T00:00:00.000Z', '2026-02-24T00:00:00.000Z', ${deletedAt})`;
        yield* thread("moving", "/worktrees/a");
        yield* thread("child", "/worktrees/child", "moving");
        yield* thread("same-folder", "/worktrees/a");
        yield* thread("gone-same-folder", "/worktrees/a", null, "2026-02-25T00:00:00.000Z");
        yield* thread("project-folder", null);
        yield* thread("elsewhere", "/worktrees/b");

        const read = yield* makeThreadMoveContextReader;
        const context = yield* read(ThreadId.make("moving"));
        assert.isNotNull(context);
        assert.deepEqual(context!.view.threads.map((entry) => entry.id).toSorted(), [
          "child",
          "moving",
          "same-folder",
        ]);
        assert.deepEqual(
          context!.view.projects.map((project) => project.id),
          ["project-1"],
        );
        assert.include(
          threadMoveRefusals(context!.view, context!.thread).map((entry) => entry.code),
          "has_children",
        );
        // A thread in the project folder is matched by that folder, and no other thread works there.
        const inProject = yield* read(ThreadId.make("project-folder"));
        assert.deepEqual(
          inProject!.view.threads.map((entry) => entry.id),
          ["project-folder"],
        );
        assert.isNull(yield* read(ThreadId.make("never-was")));
      }),
  );

  it.effect(
    "loads same-checkout neighbors without reading neighbor messages while still detecting busy plans, live command runs, and open prompts",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-02-24T00:00:00.000Z";
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, deleted_at)
        VALUES ('project-light', 'Project Light', '/repo-light', '{"provider":"codex","model":"gpt-5-codex"}', '[]', ${at}, ${at}, NULL)`;
        const insertThread = (id: string, worktree: string) =>
          sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count, pending_user_input_count, has_actionable_proposed_plan, parent_thread_id, attached_to_parent, created_at, updated_at, deleted_at)
          VALUES (${id}, 'project-light', ${id}, '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default', NULL, ${worktree}, NULL, NULL, 0, 0, 0, NULL, 0, ${at}, ${at}, NULL)`;

        yield* insertThread("moving-light", "/worktrees/shared-light");
        yield* insertThread("neighbor-chatty", "/worktrees/shared-light");
        yield* insertThread("neighbor-settled-cmd", "/worktrees/shared-light");
        yield* insertThread("neighbor-plan", "/worktrees/shared-light");

        // Heavy messages on neighbor threads must never be loaded by threadMoveView.
        yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, event_sequence)
        VALUES ('msg-neighbor-1', 'neighbor-chatty', NULL, 'assistant', 'huge historical transcript', 0, ${at}, ${at}, 1)`;
        // Settled command run should be ignored in SQL.
        const makeCommandRunJson = (
          runId: string,
          command: string,
          status: "finished" | "running",
        ) =>
          JSON.stringify({
            runId,
            terminalId: "term-1",
            mode: "run",
            dialect: "posix",
            command,
            source: { kind: "message", messageId: "msg-src-1" },
            turnId: "turn-1",
            participantId: null,
            cwd: "/worktrees/shared-light",
            autoSend: false,
            status,
            startedAt: at,
            finishedAt: status === "finished" ? at : null,
            exitCode: status === "finished" ? 0 : null,
            error: null,
            hasOutput: false,
            heldReason: null,
            outputSentAt: null,
            outputMessageId: null,
            createdAt: at,
            updatedAt: at,
          });
        const settledRunJson = makeCommandRunJson("run-settled", "echo done", "finished");
        yield* sql`INSERT INTO projection_thread_command_runs (run_id, thread_id, run_json, event_sequence)
        VALUES ('run-settled', 'neighbor-settled-cmd', ${settledRunJson}, 1)`;
        // Unimplemented proposed plan on neighbor-plan must block the move with shared_checkout.
        yield* sql`INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, dismissed_at, created_at, updated_at)
        VALUES ('plan-open', 'neighbor-plan', NULL, '# Plan', NULL, NULL, NULL, ${at}, ${at})`;

        const read = yield* makeThreadMoveContextReader;
        const messageReads: Array<{
          readonly sql: string;
          readonly params: ReadonlyArray<unknown>;
        }> = [];
        const context = yield* read(ThreadId.make("moving-light")).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [compiled, params] = statement.compile();
            if (compiled.includes("projection_thread_messages")) {
              messageReads.push({ sql: compiled, params });
            }
            return Effect.succeed(statement);
          }),
        );

        assert.isNotNull(context);
        // Only the moving thread's own detail reads projection_thread_messages.
        assert.equal(messageReads.length, 1);
        assert.deepEqual(messageReads[0]!.params, ["moving-light"]);
        const chattyNeighbor = context!.view.threads.find((t) => t.id === "neighbor-chatty");
        assert.isDefined(chattyNeighbor);
        assert.deepEqual(chattyNeighbor!.messages, []);
        const settledNeighbor = context!.view.threads.find((t) => t.id === "neighbor-settled-cmd");
        assert.deepEqual(settledNeighbor!.commandRuns, []);
        assert.include(
          threadMoveRefusals(context!.view, context!.thread).map((entry) => entry.code),
          "shared_checkout",
        );

        // Dismiss the plan and verify the checkout becomes free; then add an open approval
        // (even with pending_approval_count = 0) and a live command run to prove both are caught.
        yield* sql`UPDATE projection_thread_proposed_plans SET dismissed_at = ${at} WHERE plan_id = 'plan-open'`;
        const clearContext = yield* read(ThreadId.make("moving-light"));
        assert.notInclude(
          threadMoveRefusals(clearContext!.view, clearContext!.thread).map((entry) => entry.code),
          "shared_checkout",
        );

        yield* sql`INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, event_sequence, created_at)
        VALUES ('act-approval', 'neighbor-chatty', NULL, 'approval', 'approval.requested', 'Approve command', '{"requestId":"req-1"}', 1, 2, ${at})`;
        const approvalContext = yield* read(ThreadId.make("moving-light"));
        assert.include(
          threadMoveRefusals(approvalContext!.view, approvalContext!.thread).map(
            (entry) => entry.code,
          ),
          "shared_checkout",
        );

        yield* sql`DELETE FROM projection_thread_activities WHERE activity_id = 'act-approval'`;
        const liveRunJson = makeCommandRunJson("run-live", "npm test", "running");
        yield* sql`INSERT INTO projection_thread_command_runs (run_id, thread_id, run_json, event_sequence)
        VALUES ('run-live', 'neighbor-settled-cmd', ${liveRunJson}, 2)`;
        const liveCmdContext = yield* read(ThreadId.make("moving-light"));
        assert.include(
          threadMoveRefusals(liveCmdContext!.view, liveCmdContext!.thread).map(
            (entry) => entry.code,
          ),
          "shared_checkout",
        );

        // Verify the batched prompt activity query uses migration 070's partial index.
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT activity_id
          FROM projection_thread_activities
          WHERE thread_id IN ('neighbor-chatty', 'neighbor-plan')
            AND kind IN (
              'approval.requested', 'approval.resolved', 'provider.approval.respond.failed',
              'user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed'
            )
        `;
        assert.isTrue(
          plan.some((row) => row.detail.includes("idx_projection_thread_activities_prompt_kinds")),
          `Expected migration 070 partial index in plan: ${JSON.stringify(plan)}`,
        );
      }),
  );

  it.effect(
    "does not treat a turnless neighbor as busy when a newer dismissed plan supersedes an older unanswered plan",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const t1 = "2026-02-24T00:00:00.000Z";
        const t2 = "2026-02-24T00:01:00.000Z";
        yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, deleted_at)
        VALUES ('project-turnless-plan', 'Project Plans', '/repo-plans', '{"provider":"codex","model":"gpt-5-codex"}', '[]', ${t1}, ${t1}, NULL)`;
        const insertThread = (id: string) =>
          sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count, pending_user_input_count, has_actionable_proposed_plan, parent_thread_id, attached_to_parent, created_at, updated_at, deleted_at)
          VALUES (${id}, 'project-turnless-plan', ${id}, '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default', NULL, '/worktrees/turnless-plan', NULL, NULL, 0, 0, 0, NULL, 0, ${t1}, ${t1}, NULL)`;

        yield* insertThread("moving-turnless");
        yield* insertThread("neighbor-superseded-plan");

        // Older unanswered plan followed by a newer dismissed plan on a turnless thread.
        yield* sql`INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, dismissed_at, created_at, updated_at, event_sequence)
        VALUES ('plan-old-open', 'neighbor-superseded-plan', NULL, '# Old Plan', NULL, NULL, NULL, ${t1}, ${t1}, 1)`;
        yield* sql`INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, dismissed_at, created_at, updated_at, event_sequence)
        VALUES ('plan-new-dismissed', 'neighbor-superseded-plan', NULL, '# New Plan', NULL, NULL, ${t2}, ${t2}, ${t2}, 2)`;

        const read = yield* makeThreadMoveContextReader;
        const context = yield* read(ThreadId.make("moving-turnless"));
        assert.isNotNull(context);
        assert.notInclude(
          threadMoveRefusals(context!.view, context!.thread).map((entry) => entry.code),
          "shared_checkout",
        );
      }),
  );
});
