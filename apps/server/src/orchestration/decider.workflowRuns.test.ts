import {
  CommandId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type OrchestrationWorkflowRun,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";

const now = "2026-01-01T00:00:00.000Z";
const THREAD = ThreadId.make("thread-workflow");

const run = (
  taskId: string,
  status: OrchestrationWorkflowRun["status"],
): OrchestrationWorkflowRun => ({
  taskId,
  runId: null,
  turnId: TurnId.make("turn-1"),
  toolCallId: null,
  owner: { participantId: null, providerInstanceId: ProviderInstanceId.make("claudeAgent") },
  name: "audit",
  description: null,
  status,
  statusReason: null,
  hiddenScript: false,
  startedAt: now,
  endedAt: status === "running" ? null : now,
  totalTokens: 0,
  totalToolCalls: 0,
  transcriptDir: null,
  scriptPath: null,
  summary: null,
  phases: [],
  agents: [],
  updatedAt: now,
});

// Only what the workflow rules read; the rest of a thread plays no part in them.
const readModelWith = (thread: Partial<OrchestrationThread>): OrchestrationReadModel =>
  ({
    snapshotSequence: 1,
    updatedAt: now,
    projects: [],
    threads: [{ id: THREAD, deletedAt: null, workflowRuns: [], ...thread }],
  }) as unknown as OrchestrationReadModel;

const decide = (command: OrchestrationCommand, readModel: OrchestrationReadModel) =>
  Effect.runPromise(decideOrchestrationCommand({ command, readModel }));

describe("decider workflow runs", () => {
  it("refuses a revert while a workflow is still running, and allows it once it ended", async () => {
    const revert: OrchestrationCommand = {
      type: "thread.checkpoint.revert",
      commandId: CommandId.make("cmd-revert"),
      threadId: THREAD,
      turnCount: 0,
      createdAt: now,
    };
    const thread = (status: OrchestrationWorkflowRun["status"]) =>
      readModelWith({
        participants: [],
        agentRequests: {
          open: [],
          hold: false,
          chainEpoch: 0,
          requestsSinceUser: 0,
          invitesPaused: false,
          batchesSinceUser: [],
        },
        childRequests: { open: [] },
        parentThreadId: null,
        queuedFollowUps: [],
        workflowRuns: [run("task-a", status)],
      } as unknown as Partial<OrchestrationThread>);
    await expect(decide(revert, thread("running"))).rejects.toThrow(
      "A workflow is still running. Stop it first.",
    );
    await expect(decide(revert, thread("stopped"))).resolves.toMatchObject({
      type: "thread.checkpoint-revert-requested",
    });
  });
});
