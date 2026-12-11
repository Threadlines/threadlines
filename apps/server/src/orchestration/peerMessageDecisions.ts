import {
  ChildRequestId,
  MessageId,
  PEER_MESSAGE_ALREADY_DECIDED,
  peerMessageCharLimit,
  type LeadPassCeiling,
  type OrchestrationCommand,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type PeerMessageIncoming,
  type PeerMessageProposal,
  type PeerMessageReceipt,
  type ThreadId,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import {
  isAttachedChild,
  narrowerModeCeiling,
  withinModeCeiling,
} from "@threadlines/shared/childThreads";
import { exceedsRuntimeMode, saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import { isRoomThread, participantSessionKey } from "@threadlines/shared/threadParticipants";
import { derivedUuid } from "./childRequestIds.ts";
import type { ChildEventBase, ChildThreadDecision } from "./childThreadDecisions.ts";
import { isLinkFenced } from "./linkFence.ts";
import { isOutsideMarked } from "./outsideTurns.ts";

type Request = Extract<OrchestrationCommand, { type: "thread.peer-message.request" }>;
type Response = Extract<OrchestrationCommand, { type: "thread.peer-message.respond" }>;

export function peerMessageStanding(thread: OrchestrationThread, requestId: string) {
  const receipt = thread.peerMessages?.receipts.find(
    (item) => item.proposal.requestId === requestId,
  );
  if (receipt) return receipt.decision === "deny" ? "denied" : "delivered";
  if (thread.peerMessages?.pending.some((item) => item.requestId === requestId))
    return "asked_user";
  return undefined;
}

export function quietPeerMessages(thread: OrchestrationThread) {
  return thread.peerMessages?.inbox ?? [];
}

/** What a quiet note's reader is told in place of a note sent with less access than it runs with. */
export const QUIET_NOTE_WITHHELD =
  "Withheld: this thread now runs with more access than the sender had. The user can read it in Quiet messages.";

/** A note with no recorded ceiling holds its reader to the least access there is. */
const QUIET_NOTE_SAFEST_CEILING: LeadPassCeiling = {
  runtimeMode: "approval-required",
  interactionMode: "plan",
};

/**
 * Whether an agent running at `runtime` may read a quiet note. The note keeps
 * the ceiling the user approved, so widening the recipient's access later does
 * not let a lower-access sender's words into a higher-access turn.
 */
export function quietNoteWithinCeiling(
  note: PeerMessageIncoming,
  runtime: {
    readonly runtimeMode: LeadPassCeiling["runtimeMode"];
    readonly interactionMode: LeadPassCeiling["interactionMode"];
    readonly sessionRuntimeMode?: LeadPassCeiling["runtimeMode"] | undefined;
  },
) {
  const ceiling = note.ceiling ?? QUIET_NOTE_SAFEST_CEILING;
  return (
    withinModeCeiling(runtime, ceiling) &&
    (runtime.sessionRuntimeMode === undefined ||
      !exceedsRuntimeMode(runtime.sessionRuntimeMode, ceiling.runtimeMode))
  );
}

/** Quiet mail is addressed to an independent thread's own agent. */
export function canReadQuietPeerMessages(
  thread: OrchestrationThread,
  participantId: ThreadParticipantId | null,
) {
  return (
    participantId === null &&
    thread.deletedAt == null &&
    thread.archivedAt == null &&
    !isRoomThread(thread) &&
    !isAttachedChild(thread) &&
    !thread.outsideOrigin &&
    !isOutsideMarked(thread, participantId) &&
    !isLinkFenced(thread) &&
    thread.move == null &&
    thread.pendingMove == null
  );
}

export function peerSenderSession(sender: OrchestrationThread, runtimeAgentId: string) {
  const session = sender.session;
  // The local routing key stays the same across fresh provider sessions.
  const localKey = participantSessionKey(sender.id, session?.participantId);
  const nativeId = (id: string | null | undefined) =>
    id && id !== sender.id && id !== localKey ? id : null;
  const nativeSession = nativeId(session?.providerSessionId);
  const nativeThread = nativeId(session?.providerThreadId);
  const hasNativeId = Boolean(nativeSession || nativeThread);
  const key = derivedUuid(
    "peer-session",
    JSON.stringify([
      sender.id,
      session?.participantId ?? null,
      session?.providerName ?? null,
      session?.providerInstanceId ?? null,
      nativeSession,
      nativeThread,
      hasNativeId ? null : runtimeAgentId,
    ]),
  );
  return { key, hasNativeId };
}

function senderCeiling(sender: OrchestrationThread) {
  return {
    runtimeMode: saferRuntimeMode(
      sender.runtimeMode,
      sender.session?.runtimeMode ?? sender.runtimeMode,
    ),
    interactionMode: sender.interactionMode,
  };
}

function unavailable(thread: OrchestrationThread) {
  return (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    isAttachedChild(thread) ||
    thread.agentRequests.hold ||
    isLinkFenced(thread) ||
    thread.move != null ||
    thread.pendingMove != null ||
    thread.outsideOrigin != null ||
    isOutsideMarked(thread, thread.session?.participantId ?? null) ||
    thread.latestTurn?.state === "interrupted" ||
    thread.latestTurn?.state === "error"
  );
}

function eligibility(
  model: OrchestrationReadModel,
  sender: OrchestrationThread,
  targetId: ThreadId,
) {
  const project = model.projects.find((entry) => entry.id === sender.projectId);
  if (!project || project.kind === "general-chat" || project.deletedAt !== null) {
    return { refusal: "Peer messages require an active workspace project." };
  }
  const target = model.threads.find(
    (entry) => entry.id === targetId && entry.projectId === sender.projectId,
  );
  if (!target || target.deletedAt !== null)
    return { refusal: "No eligible destination in this project." };
  if (sender.id === target.id) return { refusal: "Choose another thread." };
  if (unavailable(sender) || sender.childRequests.passCeiling !== undefined) {
    return { refusal: "This sender cannot message independent threads in its current state." };
  }
  if (unavailable(target) || isRoomThread(target)) {
    return { refusal: "That thread cannot accept peer messages in its current state." };
  }
  if (!withinModeCeiling(target, senderCeiling(sender))) {
    return { refusal: "The destination has more access than the sender." };
  }
  return { target };
}

function sameRequest(command: Request, proposal: PeerMessageProposal, sessionKey: string) {
  return (
    command.threadId === proposal.senderThreadId &&
    command.targetThreadId === proposal.targetThreadId &&
    command.message === proposal.message &&
    command.mode === proposal.mode &&
    command.turnId === proposal.turnId &&
    command.participantId === proposal.participantId &&
    sessionKey === proposal.sessionKey
  );
}

/**
 * A peer request waits behind the current turn. When its turn comes up, only
 * the destination is checked again: the user already approved it, and the
 * sender stopping or erroring since doesn't take that back. The access ceiling
 * is checked separately where the queue drains.
 */
export function queuedPeerEligible(
  model: OrchestrationReadModel,
  targetId: ThreadId,
  senderId: ThreadId,
) {
  const target = model.threads.find((entry) => entry.id === targetId);
  if (!target || target.deletedAt !== null) return false;
  const project = model.projects.find((entry) => entry.id === target.projectId);
  if (!project || project.kind === "general-chat" || project.deletedAt !== null) return false;
  const sender = model.threads.find((entry) => entry.id === senderId);
  if (sender !== undefined && sender.projectId !== target.projectId) return false;
  return !unavailable(target) && !isRoomThread(target);
}
export function decidePeerMessageCommand(
  model: OrchestrationReadModel,
  command: Request | Response,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const sender = model.threads.find((thread) => thread.id === command.threadId);
  if (!sender) return { refusal: "The sending thread is unavailable." };

  const { requestId, createdAt } = command;
  const settled = sender.peerMessages?.receipts.find(
    (item) => item.proposal.requestId === requestId,
  );
  const pending = sender.peerMessages?.pending.find((item) => item.requestId === requestId);
  let proposal: PeerMessageProposal;
  let decision: PeerMessageReceipt["decision"];
  if (command.type === "thread.peer-message.request") {
    const session = peerSenderSession(sender, command.runtimeAgentId);
    const original = settled?.proposal ?? pending;
    if (original) {
      return sameRequest(command, original, session.key)
        ? []
        : { refusal: "This request ID already belongs to a different message." };
    }
    if (
      sender.session?.activeTurnId !== command.turnId ||
      (sender.session.participantId ?? null) !== command.participantId
    ) {
      return { refusal: "Only the active sending agent can propose a message." };
    }
    if (session.key !== command.expectedSessionKey) {
      return { refusal: "The sending session changed before its request was recorded." };
    }
    const { refusal, target } = eligibility(model, sender, command.targetThreadId);
    if (!target) return { refusal };
    if (!command.message.trim() || command.message.length > peerMessageCharLimit(command.mode)) {
      return { refusal: "Message is empty or too long." };
    }
    proposal = {
      requestId,
      senderThreadId: sender.id,
      targetThreadId: target.id,
      targetTitle: target.title,
      message: command.message,
      mode: command.mode,
      turnId: command.turnId,
      participantId: command.participantId,
      sessionKey: session.key,
      runtimeAgentId: command.runtimeAgentId,
      canRemember: true,
      ceiling: senderCeiling(sender),
      createdAt,
    };
    // A session approval covers only the access the sender had when the user gave it.
    const allowed = sender.peerMessages?.receipts.some(
      (item) =>
        item.decision === "allowSession" &&
        item.proposal.sessionKey === session.key &&
        item.proposal.senderThreadId === sender.id &&
        withinModeCeiling(proposal.ceiling, item.proposal.ceiling),
    );
    if (!allowed) {
      return [
        {
          ...baseFor(sender.id),
          type: "thread.peer-message-proposed",
          payload: { threadId: sender.id, proposal },
        },
      ];
    }
    decision = "remembered";
  } else {
    // Refused rather than an empty no-op, which the engine rejects with a vaguer error.
    if (settled) return { refusal: PEER_MESSAGE_ALREADY_DECIDED };
    if (!pending || pending.senderThreadId !== sender.id)
      return { refusal: "This message request is unavailable." };
    proposal = pending;
    decision = command.decision;
  }

  const receipt = {
    ...baseFor(sender.id),
    type: "thread.peer-message-resolved" as const,
    payload: { threadId: sender.id, receipt: { proposal, decision, createdAt } },
  };
  if (decision === "deny") return [receipt];

  const session = peerSenderSession(sender, proposal.runtimeAgentId);
  if (
    !sender.session ||
    session.key !== proposal.sessionKey ||
    (!session.hasNativeId &&
      (sender.session.activeTurnId ?? sender.latestTurn?.turnId) !== proposal.turnId)
  ) {
    return { refusal: "The sending session changed. Request approval again." };
  }
  const { refusal, target } = eligibility(model, sender, proposal.targetThreadId);
  if (!target) return { refusal };
  const ceiling = narrowerModeCeiling(proposal.ceiling, senderCeiling(sender));
  if (!withinModeCeiling(target, ceiling)) {
    return {
      refusal: "The destination has more access than the sender had when it requested approval.",
    };
  }
  if (proposal.mode === "quiet") {
    return [
      {
        ...baseFor(target.id),
        type: "thread.peer-message-received",
        payload: {
          threadId: target.id,
          incoming: {
            requestId,
            senderThreadId: sender.id,
            senderTitle: sender.title,
            targetThreadId: target.id,
            mode: "quiet",
            message: proposal.message,
            ceiling,
            createdAt,
          },
        },
      },
      receipt,
    ];
  }
  const messageId = MessageId.make(derivedUuid("peer-wake", sender.id, requestId));
  const fromThread = {
    threadId: sender.id,
    requestId: ChildRequestId.make(requestId),
    kind: "request" as const,
    peer: true as const,
    ceiling,
    ...(proposal.participantId !== null ? { passedBy: proposal.participantId } : {}),
  };
  return [
    {
      ...baseFor(target.id),
      type: "thread.message-sent",
      payload: {
        threadId: target.id,
        messageId,
        role: "user",
        text: proposal.message,
        attachments: [],
        fromThread,
        turnId: null,
        streaming: false,
        createdAt,
        updatedAt: createdAt,
      },
    },
    {
      ...baseFor(target.id),
      type: "thread.follow-up-queued",
      payload: {
        threadId: target.id,
        followUp: {
          messageId,
          text: proposal.message,
          attachments: [],
          fromThread,
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          createdAt,
        },
      },
    },
    receipt,
  ];
}
