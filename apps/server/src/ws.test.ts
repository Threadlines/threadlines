import {
  AgentPageId,
  AgentPageVersionId,
  CommandId,
  EventId,
  MessageId,
  ProviderInstanceId,
  RoomAgentRequestId,
  SettingsChangeRequestId,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type OrchestrationEvent,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { isServerOnlyEvent, isThreadDetailEvent } from "./ws.ts";

function makeThreadEvent<T extends OrchestrationEvent["type"]>(
  type: T,
  payload: Extract<OrchestrationEvent, { type: T }>["payload"],
): Extract<OrchestrationEvent, { type: T }> {
  return {
    sequence: 1,
    eventId: EventId.make(`event-${type}`),
    aggregateKind: "thread",
    aggregateId: ThreadId.make("thread-1"),
    type,
    occurredAt: "2026-01-01T00:00:00.000Z",
    commandId: CommandId.make(`command-${type}`),
    causationEventId: null,
    correlationId: CommandId.make(`command-${type}`),
    metadata: {},
    payload,
  } as Extract<OrchestrationEvent, { type: T }>;
}

describe("isThreadDetailEvent", () => {
  it("streams a page an agent shows, so it appears without a reload", () => {
    const event = makeThreadEvent("thread.page-published", {
      threadId: ThreadId.make("thread-1"),
      page: {
        pageId: AgentPageId.make("page-1"),
        versionId: AgentPageVersionId.make("version-1"),
        version: 1,
        turnId: TurnId.make("turn-1"),
        participantId: null,
        title: "Funnel",
        kind: "html",
        height: 400,
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(isThreadDetailEvent(event)).toBe(true);
  });

  it("streams an agent's settings card and how it ends, so the card comes and goes live", () => {
    const threadId = ThreadId.make("thread-1");
    const requestId = SettingsChangeRequestId.make("settings-1");
    const at = "2026-01-01T00:00:00.000Z";
    const claim = { claimId: "claim-1", deviceLabel: "iPhone" };
    const events = [
      makeThreadEvent("thread.settings-change-requested", {
        threadId,
        request: {
          requestId,
          participantId: null,
          turnId: TurnId.make("turn-1"),
          changes: [{ place: "appearance.theme", value: "light" }],
          status: "waiting",
          createdAt: at,
          noted: false,
        },
      }),
      makeThreadEvent("thread.settings-change-claimed", {
        threadId,
        requestId,
        claim,
        claimedAt: at,
      }),
      makeThreadEvent("thread.settings-change-settled", {
        threadId,
        requestId,
        ending: "changed",
        settledAt: at,
      }),
      makeThreadEvent("thread.settings-change-device-reported", {
        threadId,
        requestId,
        device: { applied: ["appearance.theme"], failed: [] },
        reportedAt: at,
      }),
      makeThreadEvent("thread.settings-change-notes-delivered", {
        threadId,
        requestIds: [requestId],
        deliveredAt: at,
      }),
    ];

    expect(events.map(isThreadDetailEvent)).toEqual([true, true, true, true, true]);
  });

  it("streams accepted follow-ups to active thread subscribers", () => {
    const event = makeThreadEvent("thread.follow-up-accepted", {
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      messageId: MessageId.make("message-follow-up"),
      role: "user",
      text: "steer the active turn",
      attachments: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(isThreadDetailEvent(event)).toBe(true);
  });

  it("streams submitted follow-ups so active thread metadata stays current", () => {
    const event = makeThreadEvent("thread.follow-up-submitted", {
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      messageId: MessageId.make("message-follow-up"),
      role: "user",
      text: "steer the active turn",
      attachments: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    expect(isThreadDetailEvent(event)).toBe(true);
  });

  it("streams agents' requests, which only an open thread's detail carries", () => {
    const event = makeThreadEvent("thread.agent-request-updated", {
      threadId: ThreadId.make("thread-1"),
      requestId: RoomAgentRequestId.make("request-1"),
      status: "running",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(isThreadDetailEvent(event)).toBe(true);
  });

  it("never streams a dropped report, so a client built before it can replay a thread", () => {
    const threadId = ThreadId.make("thread-1");
    const at = "2026-01-01T00:00:00.000Z";
    const owed = { turnId: TurnId.make("turn-2") };
    const replay = [
      makeThreadEvent("thread.child-report-dropped", {
        threadId,
        owed,
        turnId: owed.turnId,
        createdAt: at,
      }),
      makeThreadEvent("thread.handed-back", {
        threadId,
        turnId: owed.turnId,
        handedBackAt: at,
        owedReport: owed,
      }),
    ];
    // Neither the thread stream nor orchestration.replayEvents sends it.
    const streamed = replay.filter(isThreadDetailEvent);
    expect(streamed.map((event) => event.type)).toEqual(["thread.handed-back"]);
    expect(replay.filter((event) => !isServerOnlyEvent(event)).map((event) => event.type)).toEqual([
      "thread.handed-back",
    ]);
    // What a client built before the owed list knew of a handed-back event:
    // the new field is extra, and extra fields are ignored when decoding.
    const OlderHandedBack = Schema.Struct({
      type: Schema.Literal("thread.handed-back"),
      payload: Schema.Struct({
        threadId: Schema.String,
        turnId: Schema.NullOr(Schema.String),
        handedBackAt: Schema.String,
      }),
    });
    expect(Schema.decodeUnknownSync(OlderHandedBack)(streamed[0]).payload).toEqual({
      threadId,
      turnId: owed.turnId,
      handedBackAt: at,
    });
  });

  it("streams room participant and side-turn lifecycle events so detail snapshots cannot undo them", () => {
    const threadId = ThreadId.make("thread-1");
    const participantId = ThreadParticipantId.make("participant-1");
    const sideTurnId = SideTurnId.make("side-1");
    const at = "2026-01-01T00:00:00.000Z";
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6-astra",
    };
    const roomEvents = [
      makeThreadEvent("thread.participant-added", {
        threadId,
        participant: {
          id: participantId,
          handle: "GPT-6 Astra",
          modelSelection,
          joinedAt: at,
          leftAt: null,
        },
        updatedAt: at,
      }),
      makeThreadEvent("thread.participant-updated", {
        threadId,
        participantId,
        role: "Reviewer",
        updatedAt: at,
      }),
      makeThreadEvent("thread.participant-removed", {
        threadId,
        participantId,
        updatedAt: at,
      }),
      makeThreadEvent("thread.side-turn-started", {
        threadId,
        sideTurn: {
          sideTurnId,
          participantId,
          messageId: MessageId.make("msg-q"),
          status: "starting",
          startedAt: at,
        },
        modelSelection,
      }),
      makeThreadEvent("thread.side-turn-running", {
        threadId,
        sideTurnId,
        updatedAt: at,
      }),
      makeThreadEvent("thread.side-turn-interrupt-requested", {
        threadId,
        sideTurnId,
        createdAt: at,
      }),
      makeThreadEvent("thread.side-turn-settled", {
        threadId,
        sideTurnId,
        participantId,
        messageId: MessageId.make("msg-q"),
        outcome: "completed",
        settledAt: at,
      }),
    ];

    expect(roomEvents.map(isThreadDetailEvent)).toEqual([true, true, true, true, true, true, true]);

    const serverBookkeeping = [
      makeThreadEvent("thread.room-context-recorded", {
        threadId,
        agentKey: "primary",
        cursor: { conversationId: "c1", throughSequence: 1, partialMessageIds: [] },
        createdAt: at,
      }),
      makeThreadEvent("thread.sent-model-recorded", {
        threadId,
        agentKey: "primary",
        modelSelection,
        createdAt: at,
      }),
    ];
    expect(serverBookkeeping.map(isThreadDetailEvent)).toEqual([false, false]);
  });
});
