import {
  CHILD_REQUEST_NOTE_LIMIT,
  EMPTY_PEER_MESSAGE_STATE,
  type OrchestrationEvent,
  type PeerMessageFeedback,
  type PeerMessageReceipt,
  type PeerMessageState,
  type TurnId,
} from "@threadlines/contracts";
import { withinModeCeiling } from "./childThreads.ts";

export type PeerMessageEvent = Extract<
  OrchestrationEvent,
  { type: `thread.peer-message-${string}` | "thread.lead-pass-recorded" }
>;

/** Full receipts shown in the sender's history. Grants and active-turn retries keep no message bodies. */
export const PEER_MESSAGE_RECEIPTS_KEPT = 10;

function appendFeedback(state: PeerMessageState, note: PeerMessageFeedback): PeerMessageState {
  if (
    state.feedback?.some(
      (item) => item.requestId === note.requestId && item.sessionKey === note.sessionKey,
    )
  )
    return state;
  return { ...state, feedback: [...(state.feedback ?? []), note].slice(-CHILD_REQUEST_NOTE_LIMIT) };
}

export function peerReceiptOutcome(receipt: PeerMessageReceipt) {
  if (receipt.expired) return "expired";
  return receipt.decision === "deny" ? "denied" : "delivered";
}

export function compactPeerOutcome(state: PeerMessageState | null | undefined, requestId: string) {
  const outcomes = state?.turnDecisions?.outcomes;
  return outcomes && Object.hasOwn(outcomes, requestId) ? outcomes[requestId] : undefined;
}

function rememberGrant(grants: PeerMessageState["grants"], receipt: PeerMessageReceipt) {
  const ceiling = receipt.approvedCeiling;
  if (receipt.decision !== "allowSession" || ceiling === undefined || receipt.proposal.crossProject)
    return grants;
  const { sessionKey } = receipt.proposal;
  // Preserve incomparable grants (e.g. full access in Plan and supervised access in Build).
  if (grants?.some((g) => g.sessionKey === sessionKey && withinModeCeiling(ceiling, g.ceiling)))
    return grants;
  return [
    ...(grants ?? []).filter(
      (g) => g.sessionKey !== sessionKey || !withinModeCeiling(g.ceiling, ceiling),
    ),
    { sessionKey, ceiling },
  ];
}

function rememberDestinationGrant(
  grants: PeerMessageState["destinationGrants"],
  receipt: PeerMessageReceipt,
) {
  const { crossProject, targetThreadId, sessionKey } = receipt.proposal;
  const ceiling = receipt.destinationGrantCeiling;
  if (
    !crossProject ||
    !ceiling ||
    receipt.decision !== "allowOnce" ||
    crossProject.senderProjectId === crossProject.targetProjectId
  )
    return grants;
  const { senderProjectId, targetProjectId } = crossProject;
  const matches = (grant: NonNullable<typeof grants>[number]) =>
    grant.sessionKey === sessionKey &&
    grant.targetThreadId === targetThreadId &&
    grant.senderProjectId === senderProjectId &&
    grant.targetProjectId === targetProjectId;
  if (grants?.some((grant) => matches(grant) && withinModeCeiling(ceiling, grant.ceiling)))
    return grants;
  return [
    ...(grants ?? []).filter(
      (grant) => !matches(grant) || !withinModeCeiling(grant.ceiling, ceiling),
    ),
    { sessionKey, targetThreadId, senderProjectId, targetProjectId, ceiling },
  ];
}

function retainTurnDecisions(
  previous: PeerMessageState["turnDecisions"],
  activeTurnId: TurnId | null,
  evicted: ReadonlyArray<PeerMessageReceipt>,
) {
  if (activeTurnId === null) return undefined;
  const sameTurn = previous?.turnId === activeTurnId ? previous : undefined;
  const additions = evicted.filter((item) => item.proposal.turnId === activeTurnId);
  if (additions.length === 0) return sameTurn;
  const outcomes = {
    ...sameTurn?.outcomes,
    ...Object.fromEntries(
      additions.map((item) => [item.proposal.requestId, peerReceiptOutcome(item)] as const),
    ),
  };
  return { turnId: activeTurnId, outcomes };
}

/** Fold trusted events for engine replay, SQLite snapshots and live clients. */
export function applyPeerMessageEvent(
  current: PeerMessageState | null | undefined,
  event: PeerMessageEvent,
): PeerMessageState {
  const state = current ?? EMPTY_PEER_MESSAGE_STATE;
  switch (event.type) {
    case "thread.lead-pass-recorded":
      return event.payload.peerFeedback ? appendFeedback(state, event.payload.peerFeedback) : state;
    case "thread.peer-message-proposed": {
      const { proposal } = event.payload;
      if (
        state.pending.some((item) => item.requestId === proposal.requestId) ||
        state.receipts.some((item) => item.proposal.requestId === proposal.requestId) ||
        compactPeerOutcome(state, proposal.requestId) !== undefined
      )
        return state;
      return { ...state, pending: [...state.pending, proposal] };
    }
    case "thread.peer-message-resolved": {
      const { receipt } = event.payload;
      const { requestId, sessionKey, runtimeAgentId, participantId, targetThreadId } =
        receipt.proposal;
      if (
        state.receipts.some((item) => item.proposal.requestId === requestId) ||
        compactPeerOutcome(state, requestId) !== undefined
      )
        return state;
      const receipts = [...state.receipts, receipt];
      const firstKept = Math.max(0, receipts.length - PEER_MESSAGE_RECEIPTS_KEPT);
      const { turnDecisions: previousDecisions, ...rest } = state;
      const activeTurnId =
        event.payload.activeTurnId === undefined
          ? receipt.proposal.turnId
          : event.payload.activeTurnId;
      const turnDecisions = retainTurnDecisions(
        previousDecisions,
        activeTurnId,
        receipts.slice(0, firstKept),
      );
      const grants = rememberGrant(state.grants, receipt);
      const destinationGrants = rememberDestinationGrant(state.destinationGrants, receipt);
      const next = {
        ...rest,
        ...(turnDecisions ? { turnDecisions } : {}),
        ...(grants ? { grants } : {}),
        ...(destinationGrants ? { destinationGrants } : {}),
        pending: state.pending.filter((item) => item.requestId !== requestId),
        receipts: receipts.slice(firstKept),
      };
      return receipt.decision === "deny"
        ? appendFeedback(next, {
            requestId,
            sessionKey,
            runtimeAgentId,
            participantId,
            targetThreadId,
            outcome: receipt.expired ? "expired" : "denied",
          })
        : next;
    }
    case "thread.peer-message-notes-delivered": {
      const through = Math.min(event.payload.through, state.inbox.length);
      const next =
        through > (state.deliveredCount ?? 0) ? { ...state, deliveredCount: through } : state;
      const acknowledged = event.payload.feedback;
      return acknowledged && next.feedback
        ? {
            ...next,
            feedback: next.feedback.filter(
              (note) =>
                note.sessionKey !== acknowledged.sessionKey ||
                !acknowledged.requestIds.includes(note.requestId),
            ),
          }
        : next;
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
