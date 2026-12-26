import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  EventId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationMessage,
  type OrchestrationReadModel,
  type OrchestrationSession,
  type OrchestrationThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { LEGACY_IMAGE_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";
import { UsageRouting } from "./usageRouting.ts";

const now = "2026-01-01T00:00:00.000Z";
const threadId = ThreadId.make("thread-pictures");
const messageId = MessageId.make("message-pictures");

const picture = (id: string) => ({
  type: "image" as const,
  id: `thread-pictures-${id}`,
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 3,
});

const message = (overrides: Partial<OrchestrationMessage> = {}): OrchestrationMessage => ({
  id: messageId,
  role: "user",
  text: "Look at these",
  attachments: [picture("one"), picture("two")],
  turnId: null,
  streaming: false,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const session = (overrides: Partial<OrchestrationSession> = {}): OrchestrationSession => ({
  threadId,
  status: "ready",
  providerName: "claudeAgent",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  runtimeMode: "full-access",
  activeTurnId: null,
  lastError: null,
  updatedAt: now,
  ...overrides,
});

const readModel = (thread: Partial<OrchestrationThread> = {}): OrchestrationReadModel => ({
  snapshotSequence: 1,
  updatedAt: now,
  projects: [],
  threads: [
    {
      id: threadId,
      projectId: ProjectId.make("project-pictures"),
      title: "Pictures",
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      latestTurn: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      pinnedAt: null,
      pullRequestAutoFix: false,
      pullRequestAutoMerge: null,
      linkedPullRequests: [],
      agentRequests: EMPTY_AGENT_REQUEST_STATE,
      parentThreadId: null,
      parentTurnId: null,
      attachedToParent: false,
      parentAttachmentEpoch: 0,
      handedBackAt: null,
      handedBackTurnId: null,
      archivedWithParentAt: null,
      childRequests: EMPTY_CHILD_REQUEST_STATE,
      participants: [],
      doneOverride: null,
      lastSeenAt: null,
      deletedAt: null,
      messages: [message()],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      diffStatBaselineTurnCount: 0,
      session: session(),
      ...thread,
    },
  ],
});

const decide = (command: OrchestrationCommand, model: OrchestrationReadModel) =>
  Effect.runPromise(
    decideOrchestrationCommand({ command, readModel: model }).pipe(
      Effect.provideService(UsageRouting, Effect.die("a removal reads no usage")),
    ),
  );

const remove = (id: string): OrchestrationCommand => ({
  type: "thread.message.picture.remove",
  commandId: CommandId.make(`cmd-remove-${id}`),
  threadId,
  messageId,
  attachmentId: `thread-pictures-${id}`,
  createdAt: now,
});

/** The model once each picture is removed in turn. */
async function removing(model: OrchestrationReadModel, ...ids: string[]) {
  let current = model;
  for (const id of ids) {
    const decided = await decide(remove(id), current);
    for (const event of [decided].flat()) {
      current = await Effect.runPromise(
        projectEvent(current, {
          ...event,
          sequence: current.snapshotSequence + 1,
          eventId: EventId.make(`evt-${current.snapshotSequence}`),
        } as Parameters<typeof projectEvent>[1]),
      );
    }
  }
  return current;
}

describe("removing a picture from a sent message", () => {
  it("takes out that picture alone, and once when two windows ask", async () => {
    const [thread] = (await removing(readModel(), "one", "one")).threads;
    expect(thread?.messages[0]).toMatchObject({
      text: "Look at these",
      attachments: [picture("two")],
      removedPictures: 1,
    });
    // Not work on the thread: it keeps its place in the sidebar.
    expect(thread?.updatedAt).toBe(now);
  });

  it("leaves nothing to retry in a message that was only its picture", async () => {
    const emptied = await removing(
      readModel({
        messages: [
          message({ text: LEGACY_IMAGE_ONLY_PROVIDER_PROMPT, attachments: [picture("one")] }),
        ],
        session: session({ status: "error", lastError: "The connection dropped" }),
      }),
      "one",
    );
    expect(emptied.threads[0]?.messages[0]).toMatchObject({ text: "", attachments: [] });
    await expect(
      decide(
        {
          type: "thread.turn.retry",
          commandId: CommandId.make("cmd-retry"),
          threadId,
          createdAt: now,
        },
        emptied,
      ),
    ).rejects.toThrow("Nothing is left in this message");
  });

  it.each<[string, Partial<OrchestrationThread>, string]>([
    [
      "while the agent works",
      { session: session({ status: "running", activeTurnId: TurnId.make("turn-1") }) },
      "An agent is working",
    ],
    [
      "from a message another agent wrote",
      { messages: [message({ fromAgent: { participantId: ThreadParticipantId.make("other") } })] },
      "You can only remove pictures you sent",
    ],
    [
      "the agent sent",
      { messages: [message({ role: "assistant" })] },
      "You can only remove pictures you sent",
    ],
    [
      "that was never there",
      { messages: [message({ attachments: [picture("two")] })] },
      "isn't in this message",
    ],
  ])("refuses one %s", async (_case, thread, reason) => {
    await expect(decide(remove("one"), readModel(thread))).rejects.toThrow(reason);
  });
});
