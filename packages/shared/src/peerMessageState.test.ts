import { ThreadId, TurnId, type PeerMessageProposal } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPeerMessageEvent,
  PEER_MESSAGE_RECEIPTS_KEPT,
  type PeerMessageEvent,
} from "./peerMessageState.ts";

const AT = "2026-12-11T00:00:00.000Z";
const SENDER = ThreadId.make("sender");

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
): PeerMessageEvent =>
  ({
    type: "thread.peer-message-resolved",
    payload: { threadId: SENDER, receipt: { proposal: item, decision, createdAt: AT } },
  }) as PeerMessageEvent;

describe("applyPeerMessageEvent", () => {
  it("keeps the latest receipts and each session's newest approval", () => {
    let state = applyPeerMessageEvent(null, resolved(proposal("grant-a"), "allowSession"));
    state = applyPeerMessageEvent(
      state,
      resolved(proposal("grant-b", "session-b"), "allowSession"),
    );
    for (let index = 0; index < 40; index++) {
      state = applyPeerMessageEvent(state, resolved(proposal(`sent-${index}`), "remembered"));
    }
    const ids = state.receipts.map((item) => item.proposal.requestId);
    expect(ids).toHaveLength(PEER_MESSAGE_RECEIPTS_KEPT + 2);
    expect(ids.slice(0, 2)).toEqual(["grant-a", "grant-b"]);
    expect(ids.at(-1)).toBe("sent-39");
  });
});
