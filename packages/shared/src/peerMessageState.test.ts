import {
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type LeadPassCeiling,
  type PeerMessageProposal,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPeerMessageEvent,
  PEER_MESSAGE_RECEIPTS_KEPT,
  type PeerMessageEvent,
} from "./peerMessageState.ts";

const AT = "2026-12-11T00:00:00.000Z";
const SENDER = ThreadId.make("sender");
const envelope = {
  sequence: 1,
  aggregateKind: "thread" as const,
  aggregateId: SENDER,
  eventId: EventId.make("test-event"),
  commandId: null,
  occurredAt: AT,
  causationEventId: null,
  correlationId: null,
  metadata: {},
};

const proposal = (requestId: string, sessionKey = "session-a"): PeerMessageProposal => ({
  runtimeAgentId: "agent",
  requestId,
  senderThreadId: SENDER,
  targetThreadId: ThreadId.make("target"),
  targetTitle: "Target",
  message: `Message ${requestId}`,
  mode: "wake",
  turnId: TurnId.make("turn"),
  participantId: null,
  sessionKey,
  canRemember: true,
  ceiling: { runtimeMode: "approval-required", interactionMode: "default" },
  createdAt: AT,
});

const resolved = (
  item: PeerMessageProposal,
  decision: "allowOnce" | "allowSession" | "remembered",
  approvedCeiling?: LeadPassCeiling,
  activeTurnId: TurnId = item.turnId,
): Extract<PeerMessageEvent, { type: "thread.peer-message-resolved" }> => ({
  ...envelope,
  type: "thread.peer-message-resolved",
  payload: {
    threadId: SENDER,
    activeTurnId,
    receipt: {
      proposal: item,
      decision,
      createdAt: AT,
      ...(approvedCeiling ? { approvedCeiling } : {}),
    },
  },
});

describe("applyPeerMessageEvent", () => {
  it("bounds failure notes and acknowledges only the originating session's batch", () => {
    const failed = (requestId: string, sessionKey: string): PeerMessageEvent => ({
      ...envelope,
      type: "thread.lead-pass-recorded",
      payload: {
        kind: "refused",
        threadId: SENDER,
        targetThreadId: ThreadId.make("target"),
        messageId: MessageId.make(requestId),
        createdAt: AT,
        peerFeedback: {
          requestId,
          sessionKey,
          targetThreadId: proposal("one").targetThreadId,
          participantId: null,
          runtimeAgentId: "original",
          outcome: "failed",
        },
      },
    });
    let state = applyPeerMessageEvent(null, failed("first", "a"));
    for (let i = 0; i < 30; i++) state = applyPeerMessageEvent(state, failed(String(i), "a"));
    state = applyPeerMessageEvent(state, failed("29", "b"));
    expect(state.feedback).toHaveLength(20);
    const ack: PeerMessageEvent = {
      ...envelope,
      type: "thread.peer-message-notes-delivered",
      payload: { threadId: SENDER, through: 0, feedback: { sessionKey: "a", requestIds: ["29"] } },
    };
    expect(
      applyPeerMessageEvent(state, ack).feedback?.filter((note) => note.requestId === "29"),
    ).toMatchObject([{ sessionKey: "b" }]);
  });
  it("keeps full messages only in recent receipts and remembers the granted access per session", () => {
    const ceiling = proposal("grant-a").ceiling;
    let state = applyPeerMessageEvent(null, resolved(proposal("grant-a"), "allowSession", ceiling));
    state = applyPeerMessageEvent(
      state,
      resolved(proposal("grant-b", "session-b"), "allowSession", ceiling),
    );
    for (let index = 0; index < 40; index++) {
      state = applyPeerMessageEvent(state, resolved(proposal(`sent-${index}`), "remembered"));
    }
    const ids = state.receipts.map((item) => item.proposal.requestId);
    expect(ids).toHaveLength(PEER_MESSAGE_RECEIPTS_KEPT);
    expect(state.grants).toEqual([
      { sessionKey: "session-a", ceiling },
      { sessionKey: "session-b", ceiling },
    ]);
    expect(ids.at(-1)).toBe("sent-39");
    expect(state.turnDecisions?.outcomes["grant-a"]).toBe("delivered");
    const nextTurn = TurnId.make("next-turn");
    const late = resolved(proposal("late-answer"), "allowOnce", undefined, nextTurn);
    expect(applyPeerMessageEvent(state, late).turnDecisions).toBeUndefined();
  });

  it("keeps incomparable grants without combining their permissions", () => {
    const lowBuild = proposal("grant-a").ceiling;
    const highPlan = { runtimeMode: "full-access", interactionMode: "plan" } as const;
    const highBuild = { runtimeMode: "full-access", interactionMode: "default" } as const;
    let state = applyPeerMessageEvent(
      null,
      resolved(proposal("high-plan"), "allowSession", highPlan),
    );
    state = applyPeerMessageEvent(state, resolved(proposal("low-build"), "allowSession", lowBuild));
    expect(state.grants?.map((grant) => grant.ceiling)).toEqual([highPlan, lowBuild]);
    state = applyPeerMessageEvent(
      state,
      resolved(proposal("high-build"), "allowSession", highBuild),
    );
    expect(state.grants).toEqual([{ sessionKey: "session-a", ceiling: highBuild }]);
  });

  it("replays destination grants separately from legacy grants, without merging incomparable access", () => {
    const crossProject = {
      senderProjectId: ProjectId.make("source"),
      targetProjectId: ProjectId.make("destination"),
      senderProjectTitle: "Source",
      targetProjectTitle: "Destination",
    };
    const lowBuild = proposal("grant").ceiling;
    const highPlan = { runtimeMode: "full-access", interactionMode: "plan" } as const;
    const highBuild = { runtimeMode: "full-access", interactionMode: "default" } as const;
    const receive = (
      id: string,
      ceiling: LeadPassCeiling,
      targetThreadId = ThreadId.make("target"),
    ) => {
      const item = { ...proposal(id), targetThreadId, crossProject, ceiling };
      const event = resolved(item, "allowOnce");
      return {
        ...event,
        payload: {
          ...event.payload,
          receipt: { ...event.payload.receipt, destinationGrantCeiling: ceiling },
        },
      };
    };
    const another = ThreadId.make("another");
    let state = applyPeerMessageEvent(null, receive("1", lowBuild));
    state = applyPeerMessageEvent(state, receive("2", highPlan));
    state = applyPeerMessageEvent(state, receive("3", lowBuild, another));
    expect(state.destinationGrants?.map((grant) => grant.ceiling)).toEqual([
      lowBuild,
      highPlan,
      lowBuild,
    ]);
    state = applyPeerMessageEvent(state, receive("4", highBuild));
    expect(
      state.destinationGrants?.map(({ targetThreadId, ceiling }) => [targetThreadId, ceiling]),
    ).toEqual([
      [another, lowBuild],
      [ThreadId.make("target"), highBuild],
    ]);
    const malformed = resolved({ ...proposal("broad"), crossProject }, "allowSession", highBuild);
    state = applyPeerMessageEvent(state, malformed);
    expect(state.grants).toBeUndefined();
    const saved = state.destinationGrants;
    for (let index = 0; index <= PEER_MESSAGE_RECEIPTS_KEPT; index++) {
      state = applyPeerMessageEvent(state, resolved(proposal(`later-${index}`), "allowOnce"));
    }
    expect(state.receipts.every((receipt) => !receipt.proposal.crossProject)).toBe(true);
    expect(state.destinationGrants).toEqual(saved);
    // Reading an older receipt with no project pair cannot manufacture an external grant.
    const local = applyPeerMessageEvent(
      null,
      resolved(proposal("local"), "allowSession", highBuild),
    );
    expect(local.destinationGrants).toBeUndefined();
  });
});
