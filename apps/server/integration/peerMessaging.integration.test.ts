import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { makeOrchestrationIntegrationHarness } from "./OrchestrationEngineHarness.integration.ts";
import type { McpInvocationScope } from "../src/mcp/McpSessionRegistry.ts";
import { makeRoomRequestRegistry } from "../src/mcp/roomRequests.ts";
import { roomToolsFor } from "../src/mcp/roomToolAccess.ts";
import { makeThreadToolHandlers } from "../src/mcp/threadToolHandlers.ts";

const sender = ThreadId.make("peer-test-sender");
const recipient = ThreadId.make("peer-test-recipient");
const projectId = ProjectId.make("peer-test-project");
const at = "2026-07-01T12:00:00.000Z";

function scopeFor(threadId: ThreadId): McpInvocationScope {
  return {
    threadId,
    sessionKey: threadId,
    participantId: null,
    generation: 1,
    agentId: `fixture-runtime-${threadId}`,
    roomTools: new Set(roomToolsFor(undefined)),
    browser: false,
    pages: false,
    commands: false,
    device: false,
    computer: false,
  };
}

describe("peer messages between independent local threads", () => {
  it.live(
    "delivers a Codex sender's quiet note without starting Claude and wakes Claude exactly once after approval",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* Effect.acquireRelease(
            makeOrchestrationIntegrationHarness({
              provider: ProviderDriverKind.make("claudeAgent"),
            }),
            (h) => h.dispose,
          );
          const provider = harness.adapterHarness!;
          const senderModel = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-test",
          };
          const recipientModel = {
            instanceId: ProviderInstanceId.make(provider.provider),
            model: "claude-test",
          };
          const { dispatch } = harness.engine;
          yield* dispatch({
            type: "project.create",
            commandId: CommandId.make("create-project"),
            projectId,
            workspaceRoot: harness.workspaceDir,
            title: "Peer messaging test",
            defaultModelSelection: senderModel,
            createdAt: at,
          });
          for (const threadId of [sender, recipient]) {
            yield* dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create-${threadId}`),
              projectId,
              threadId,
              title: threadId,
              modelSelection: threadId === sender ? senderModel : recipientModel,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: harness.workspaceDir,
              createdAt: at,
            });
          }
          yield* dispatch({
            type: "project.lead.set",
            commandId: CommandId.make("make-sender-lead"),
            projectId,
            threadId: sender,
          });
          yield* dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("latch-sender"),
            threadId: sender,
            createdAt: at,
            session: {
              threadId: sender,
              providerName: "codex",
              providerInstanceId: senderModel.instanceId,
              providerSessionId: "peer-test-session",
              status: "running",
              runtimeMode: "approval-required",
              participantId: null,
              activeTurnId: TurnId.make("sender-turn"),
              lastError: null,
              updatedAt: at,
            },
          });
          const readThread = (threadId: ThreadId) =>
            harness.snapshotQuery
              .getThreadDetailById(threadId)
              .pipe(Effect.map(Option.getOrUndefined), Effect.orDie);
          const handlers = makeThreadToolHandlers({
            engine: harness.engine,
            readThread,
            readThreadState: readThread,
            readThreadShell: (id) =>
              harness.snapshotQuery
                .getThreadShellById(id)
                .pipe(Effect.map(Option.getOrUndefined), Effect.orDie),
            listProjectThreads: () => Effect.die("Unexpected thread listing"),
            listArchiveCandidates: () => Effect.die("Unexpected archive listing"),
            readProject: (id) =>
              harness.snapshotQuery
                .getProjectShellById(id)
                .pipe(Effect.map(Option.getOrUndefined), Effect.orDie),
            git: { execute: () => Effect.die("Unexpected git command") },
            requests: makeRoomRequestRegistry(yield* Effect.scope),
            threadsMode: Effect.succeed("ask"),
            shareWorktrees: Effect.succeed(false),
            userDefaultModel: Effect.succeed(null),
            providers: Effect.succeed([]),
          });
          const source = scopeFor(sender);
          const destination = scopeFor(recipient);
          const sendQuiet = {
            threadId: recipient,
            mode: "quiet" as const,
            message: "A quiet note.",
          };
          const quiet = yield* handlers.thread_peer_send(source, sendQuiet);
          expect(quiet.outcome).toBe("asked_user");
          const copiedAddress = { ...sendQuiet, targetProjectId: projectId };
          expect(yield* handlers.thread_peer_send(source, copiedAddress)).toMatchObject({
            outcome: "asked_user",
            requestId: quiet.requestId,
          });
          expect((yield* handlers.thread_peer_inbox(destination, {})).notes).toHaveLength(0);
          const answer = (requestId: string, decision: "allowOnce" | "allowSession" | "deny") =>
            dispatch({
              type: "thread.peer-message.respond",
              commandId: CommandId.make(`answer-${requestId}`),
              threadId: sender,
              requestId,
              decision,
              createdAt: at,
            });
          yield* answer(quiet.requestId!, "allowOnce");
          expect((yield* handlers.thread_peer_inbox(destination, {})).notes).toMatchObject([
            { senderThreadId: sender, message: sendQuiet.message },
          ]);
          expect((yield* handlers.thread_peer_send(source, sendQuiet)).outcome).toBe("delivered");
          expect((yield* handlers.thread_peer_send(source, copiedAddress)).outcome).toBe(
            "delivered",
          );
          expect((yield* readThread(recipient))?.peerMessages?.inbox).toHaveLength(1);
          expect((yield* readThread(recipient))?.queuedFollowUps).toHaveLength(0);
          expect((yield* readThread(recipient))?.messages).toHaveLength(0);
          expect(provider.getStartCount()).toBe(0);

          const decline = { threadId: recipient, message: "Do a different task." };
          const declined = yield* handlers.thread_send(source, decline);
          expect(declined.outcome).toBe("asked_user");
          yield* answer(declined.requestId!, "deny");
          expect((yield* handlers.thread_send(source, decline)).outcome).toBe("denied");
          expect(provider.getStartCount()).toBe(0);

          const sendWake = { threadId: recipient, message: "Please confirm receipt." };
          const wake = yield* handlers.thread_send(source, sendWake);
          expect(wake).toMatchObject({
            outcome: "asked_user",
            reportsBack: false,
            threadId: recipient,
          });
          expect(yield* handlers.thread_peer_send(source, sendWake)).toMatchObject({
            outcome: "asked_user",
            requestId: wake.requestId,
          });
          const pending = (yield* readThread(sender))?.peerMessages?.pending;
          expect(pending).toMatchObject([
            { targetThreadId: recipient, mode: "wake", message: sendWake.message },
          ]);
          yield* provider.queueTurnResponseForNextSession({
            events: ["turn.started", "message.delta", "turn.completed"].map((type) => ({
              type,
              provider: provider.provider,
              threadId: recipient,
              turnId: "fixture-turn",
              eventId: EventId.make(type),
              createdAt: at,
              delta: "Received your message.",
            })),
          });
          yield* answer(wake.requestId!, "allowSession");
          const received = yield* harness.waitForThread(recipient, (thread) =>
            thread.messages.some(
              (entry) => entry.role === "assistant" && entry.text === "Received your message.",
            ),
          );
          expect(received.messages.filter((entry) => entry.fromThread?.peer)).toMatchObject([
            { text: sendWake.message, fromThread: { threadId: sender } },
          ]);
          expect(received.session?.providerName).toBe("claudeAgent");
          expect(provider.getStartCount()).toBe(1);
          // It already ran there, so it isn't waiting in a queue.
          expect((yield* handlers.thread_send(source, sendWake)).outcome).toBe("sent");
          expect((yield* handlers.thread_peer_send(source, sendWake)).outcome).toBe("delivered");
          const later = yield* handlers.thread_peer_send(source, {
            ...sendQuiet,
            message: "One more FYI.",
          });
          expect(later.outcome).toBe("delivered");
          expect((yield* handlers.thread_peer_inbox(destination, {})).notes).toHaveLength(2);
          expect(
            (yield* readThread(recipient))?.messages.filter((entry) => entry.fromThread?.peer),
          ).toHaveLength(1);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
