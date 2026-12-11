import {
  EMPTY_PEER_MESSAGE_STATE,
  type OrchestrationEvent,
  type PeerMessageState,
} from "@threadlines/contracts";

export type PeerMessageEvent = Extract<
  OrchestrationEvent,
  { type: `thread.peer-message-${string}` }
>;

/** Settled decisions kept besides session approvals: enough to answer a retry in the same turn. */
export const PEER_MESSAGE_RECEIPTS_KEPT = 10;

/**
 * Settled receipts carry the whole message, so only the latest few are kept,
 * plus the newest session approval for each sending session (what later sends
 * are checked against). Without a cap a busy sender's state grows without end
 * and is rewritten on every thread update.
 */
function trimReceipts(receipts: PeerMessageState["receipts"]): PeerMessageState["receipts"] {
  if (receipts.length <= PEER_MESSAGE_RECEIPTS_KEPT) return receipts;
  const recentFrom = receipts.length - PEER_MESSAGE_RECEIPTS_KEPT;
  const newestGrant = new Map<string, number>();
  receipts.forEach((item, index) => {
    if (item.decision === "allowSession") newestGrant.set(item.proposal.sessionKey, index);
  });
  const grants = new Set(newestGrant.values());
  return receipts.filter((_, index) => index >= recentFrom || grants.has(index));
}

/** Fold trusted events for engine replay, SQLite snapshots and live clients. */
export function applyPeerMessageEvent(
  current: PeerMessageState | null | undefined,
  event: PeerMessageEvent,
): PeerMessageState {
  const state = current ?? EMPTY_PEER_MESSAGE_STATE;
  switch (event.type) {
    case "thread.peer-message-proposed": {
      const { proposal } = event.payload;
      if (
        state.pending.some((item) => item.requestId === proposal.requestId) ||
        state.receipts.some((item) => item.proposal.requestId === proposal.requestId)
      )
        return state;
      return { ...state, pending: [...state.pending, proposal] };
    }
    case "thread.peer-message-resolved": {
      const { receipt } = event.payload;
      const { requestId } = receipt.proposal;
      if (state.receipts.some((item) => item.proposal.requestId === requestId)) return state;
      return {
        ...state,
        pending: state.pending.filter((item) => item.requestId !== requestId),
        receipts: trimReceipts([...state.receipts, receipt]),
      };
    }
    case "thread.peer-message-notes-delivered": {
      const through = Math.min(event.payload.through, state.inbox.length);
      return through > (state.deliveredCount ?? 0) ? { ...state, deliveredCount: through } : state;
    }
    case "thread.peer-message-received": {
      const { incoming } = event.payload;
      if (incoming.targetThreadId !== event.payload.threadId) return state;
      if (
        state.inbox.some(
          (item) =>
            item.requestId === incoming.requestId &&
            item.senderThreadId === incoming.senderThreadId,
        )
      )
        return state;
      return { ...state, inbox: [...state.inbox, incoming] };
    }
  }
}
