import {
  ChildRequestId,
  MessageId,
  PEER_MESSAGE_ALREADY_DECIDED,
  peerMessageCharLimit,
  type LeadPassCeiling,
  type OrchestrationCommand,
  type OrchestrationProject,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type PeerMessageFeedback,
  type PeerMessageIncoming,
  type PeerMessageProposal,
  type PeerMessageReceipt,
  type ProjectId,
  type ThreadId,
  type ThreadMessageOrigin,
  type ThreadParticipantId,
  type ProviderSession,
} from "@threadlines/contracts";
import {
  isAttachedChild,
  narrowerModeCeiling,
  withinModeCeiling,
} from "@threadlines/shared/childThreads";
import { exceedsRuntimeMode, saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import { compactPeerOutcome, peerReceiptOutcome } from "@threadlines/shared/peerMessageState";
import { isRoomThread, participantSessionKey } from "@threadlines/shared/threadParticipants";
import { derivedUuid } from "./childRequestIds.ts";
import type { ChildEventBase, ChildThreadDecision } from "./childThreadDecisions.ts";
import { isLinkFenced } from "./linkFence.ts";
import { isOutsideMarked } from "./outsideTurns.ts";
import type { ProjectionThreadState } from "./Services/ProjectionSnapshotQuery.ts";

type Request = Extract<OrchestrationCommand, { type: "thread.peer-message.request" }>;
type Response = Extract<OrchestrationCommand, { type: "thread.peer-message.respond" }>;

/** Limit outstanding user decisions, without limiting settled sends. */
const MAX_PENDING_PEER_MESSAGES = 5;

export function peerMessageStanding(thread: OrchestrationThread, requestId: string) {
  const receipt = thread.peerMessages?.receipts.find(
    (item) => item.proposal.requestId === requestId,
  );
  if (receipt) return peerReceiptOutcome(receipt);
  const saved = compactPeerOutcome(thread.peerMessages, requestId);
  if (saved !== undefined) return saved;
  if (thread.peerMessages?.pending.some((item) => item.requestId === requestId))
    return "asked_user";
  return undefined;
}

export function quietPeerMessages(thread: Pick<OrchestrationThread, "peerMessages">) {
  return thread.peerMessages?.inbox ?? [];
}

export function quietPeerMessageAddressMatches(
  note: PeerMessageIncoming,
  thread: Pick<OrchestrationThread, "id" | "projectId">,
) {
  return (
    note.targetThreadId === thread.id &&
    (!note.crossProject || note.crossProject.targetProjectId === thread.projectId)
  );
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
  thread: ProjectionThreadState,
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

export function peerSenderSession(
  sender: Pick<OrchestrationThread, "id" | "session">,
  runtimeAgentId: string,
) {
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

/** A provider account can host many conversations. Match this turn's live runtime or native conversation. */
export function peerFeedbackForTurn(
  thread: ProjectionThreadState,
  participantId: ThreadParticipantId | null,
  runtime: ProviderSession | undefined,
  liveAgentId: string | undefined,
) {
  const session = thread.session;
  const key = participantSessionKey(thread.id, participantId);
  if (
    !runtime ||
    !session ||
    runtime.threadId !== key ||
    (session.participantId ?? null) !== participantId ||
    session.providerName !== runtime.provider ||
    session.providerInstanceId !== runtime.providerInstanceId ||
    thread.outsideOrigin ||
    isOutsideMarked(thread, participantId) ||
    isLinkFenced(thread) ||
    thread.move ||
    thread.pendingMove ||
    thread.deletedAt ||
    thread.archivedAt ||
    (runtime.providerThreadId &&
      session.providerThreadId &&
      runtime.providerThreadId !== session.providerThreadId)
  )
    return [];
  const sameConversation =
    !runtime.resumeFailed &&
    runtime.providerThreadId !== undefined &&
    runtime.providerThreadId !== key &&
    runtime.providerThreadId !== thread.id &&
    runtime.providerThreadId === session.providerThreadId;
  const currentSessionKey = peerSenderSession(thread, liveAgentId ?? "").key;
  return (thread.peerMessages?.feedback ?? []).filter(
    (note) =>
      note.participantId === participantId &&
      (sameConversation || (runtime.roomTools === true && note.runtimeAgentId === liveAgentId)) &&
      note.sessionKey === currentSessionKey,
  );
}

/** Update the sender alongside the provider turn binding, even if that turn already ended. */
export function peerTurnDeliveryEvents(
  model: OrchestrationReadModel,
  target: OrchestrationThread,
  command: Extract<OrchestrationCommand, { type: "thread.session.set" }>,
  baseFor: ChildEventBase,
) {
  const { peerDelivery, turnStartedBy, createdAt } = command;
  if (!peerDelivery || !turnStartedBy || !("messageId" in turnStartedBy)) return [];
  const origin = target.messages.find((item) => item.id === turnStartedBy.messageId)?.fromThread;
  if (!origin?.peer || origin.environmentId !== undefined) return [];
  if (peerDelivery === "failed") {
    return peerDeliveryFailure(
      model,
      target,
      { messageId: turnStartedBy.messageId, fromThread: origin },
      "failed",
      baseFor,
      createdAt,
    );
  }
  const sender = model.threads.find(
    (entry) => entry.id === origin.threadId && entry.deletedAt === null,
  );
  const failed = sender?.peerMessages?.feedback?.find(
    (note) =>
      note.outcome === "failed" &&
      note.requestId === origin.requestId &&
      note.targetThreadId === target.id &&
      (!origin.peerSender || note.sessionKey === origin.peerSender.sessionKey),
  );
  if (!failed) return [];
  return [
    {
      ...baseFor(origin.threadId),
      type: "thread.peer-message-notes-delivered" as const,
      payload: {
        threadId: origin.threadId,
        through: 0,
        feedback: { sessionKey: failed.sessionKey, requestIds: [failed.requestId] },
      },
    },
  ];
}

/** Refused peer wakes use the pass failure event; only newer senders can consume its private feedback. */
export function peerDeliveryFailure(
  model: OrchestrationReadModel,
  target: OrchestrationThread,
  message: { readonly messageId: MessageId; readonly fromThread?: ThreadMessageOrigin | undefined },
  outcome: PeerMessageFeedback["outcome"],
  baseFor: ChildEventBase,
  createdAt: string,
) {
  const origin = message.fromThread;
  if (!origin?.peer || origin.environmentId !== undefined) return [];
  const sender = model.threads.find(
    (entry) =>
      entry.id === origin.threadId &&
      (origin.crossProject
        ? // A recipient moved while queued still owes the original sender a failure status.
          // The feedback contains only its original thread ID and never its new project.
          entry.projectId === origin.crossProject.senderProjectId
        : entry.projectId === target.projectId) &&
      entry.deletedAt === null,
  );
  if (!sender) return [];
  // Older queue entries can recover their address only while the original receipt is still present.
  const address =
    origin.peerSender ??
    sender.peerMessages?.receipts.find(
      ({ proposal }) =>
        proposal.requestId === origin.requestId && proposal.targetThreadId === target.id,
    )?.proposal;
  if (!address) return [];
  return [
    {
      ...baseFor(sender.id),
      type: "thread.lead-pass-recorded" as const,
      payload: {
        threadId: sender.id,
        kind: "refused" as const,
        messageId: message.messageId,
        targetThreadId: target.id,
        createdAt,
        peerFeedback: {
          requestId: origin.requestId,
          targetThreadId: target.id,
          participantId: origin.passedBy ?? null,
          sessionKey: address.sessionKey,
          runtimeAgentId: address.runtimeAgentId,
          outcome,
        },
      },
    },
  ];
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

/** A fresh wake waits for a healthy destination. A retry replays its accepted message after error. */
type WakePurpose = "queued" | "retry";

function unavailable(
  thread: ProjectionThreadState,
  mode: PeerMessageProposal["mode"] = "wake",
  purpose: WakePurpose = "queued",
) {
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
    (mode === "wake" &&
      (thread.latestTurn?.state === "interrupted" ||
        (thread.latestTurn?.state === "error" && purpose !== "retry")))
  );
}

// A projection shell is returned for active projects only. Full event-sourced rows include deletion.
type WorkspaceIdentity = Pick<OrchestrationProject, "id" | "kind"> &
  Partial<Pick<OrchestrationProject, "deletedAt">>;

function matchesActiveWorkspace(project: WorkspaceIdentity | undefined, projectId: ProjectId) {
  return project?.id === projectId && project.kind === "workspace" && project.deletedAt == null;
}

function activeWorkspace(model: OrchestrationReadModel, projectId: ProjectId) {
  return model.projects.find((project) => matchesActiveWorkspace(project, projectId));
}

export function crossProjectWakeEligible(
  scope: NonNullable<PeerMessageProposal["crossProject"]>,
  sender:
    | (Pick<OrchestrationThread, "projectId" | "move" | "pendingMove"> &
        Partial<Pick<OrchestrationThread, "deletedAt">>)
    | undefined,
  target: ProjectionThreadState | undefined,
  senderProject: WorkspaceIdentity | undefined,
  targetProject: WorkspaceIdentity | undefined,
  purpose: WakePurpose = "queued",
) {
  return (
    scope.senderProjectId !== scope.targetProjectId &&
    sender?.projectId === scope.senderProjectId &&
    sender.deletedAt == null &&
    sender.move == null &&
    sender.pendingMove == null &&
    target?.projectId === scope.targetProjectId &&
    matchesActiveWorkspace(senderProject, scope.senderProjectId) &&
    matchesActiveWorkspace(targetProject, scope.targetProjectId) &&
    !unavailable(target, "wake", purpose) &&
    !isRoomThread(target)
  );
}

const NO_EXTERNAL_DESTINATION = "No eligible destination in the specified project.";

function eligibility(
  model: OrchestrationReadModel,
  sender: OrchestrationThread,
  targetId: ThreadId,
  mode: PeerMessageProposal["mode"],
  targetProjectId = sender.projectId,
) {
  const project = activeWorkspace(model, sender.projectId);
  if (!project) {
    return { refusal: "Peer messages require an active workspace project." };
  }
  const external = targetProjectId !== sender.projectId;
  const destination = external ? activeWorkspace(model, targetProjectId) : project;
  const target = model.threads.find(
    (entry) => entry.id === targetId && entry.projectId === targetProjectId,
  );
  if (unavailable(sender) || sender.childRequests.passCeiling !== undefined) {
    return { refusal: "This sender cannot message independent threads in its current state." };
  }
  if (!destination || !target || target.deletedAt !== null)
    return {
      refusal: external ? NO_EXTERNAL_DESTINATION : "No eligible destination in this project.",
    };
  if (sender.id === target.id) return { refusal: "Choose another thread." };
  if (unavailable(target, mode) || isRoomThread(target)) {
    return {
      refusal: external
        ? NO_EXTERNAL_DESTINATION
        : "That thread cannot accept peer messages in its current state.",
    };
  }
  if (!withinModeCeiling(target, senderCeiling(sender))) {
    return {
      refusal: external
        ? NO_EXTERNAL_DESTINATION
        : "The destination has more access than the sender.",
    };
  }
  const crossProject = external
    ? {
        senderProjectId: project.id,
        senderProjectTitle: project.title,
        targetProjectId: destination.id,
        targetProjectTitle: destination.title,
      }
    : undefined;
  return { target, crossProject };
}

function sameRequest(
  command: Request,
  proposal: PeerMessageProposal,
  sessionKey: string,
  senderProjectId: ProjectId,
) {
  return (
    command.threadId === proposal.senderThreadId &&
    command.targetThreadId === proposal.targetThreadId &&
    (proposal.crossProject
      ? command.targetProjectId === proposal.crossProject.targetProjectId &&
        senderProjectId === proposal.crossProject.senderProjectId
      : command.targetProjectId === undefined || command.targetProjectId === senderProjectId) &&
    command.message === proposal.message &&
    command.mode === proposal.mode &&
    command.turnId === proposal.turnId &&
    command.participantId === proposal.participantId &&
    sessionKey === proposal.sessionKey
  );
}

/**
 * A peer request waits behind the current turn. When its turn comes up, only
 * the destination and its approved project route are checked again. The
 * sender stopping or erroring since doesn't take that back. The access ceiling
 * is checked separately where the queue drains.
 */
export function queuedPeerEligible(
  model: OrchestrationReadModel,
  targetId: ThreadId,
  senderId: ThreadId,
  crossProject?: PeerMessageProposal["crossProject"],
  purpose: WakePurpose = "queued",
) {
  const target = model.threads.find((entry) => entry.id === targetId);
  const sender = model.threads.find((entry) => entry.id === senderId);
  if (crossProject) {
    return crossProjectWakeEligible(
      crossProject,
      sender,
      target,
      activeWorkspace(model, crossProject.senderProjectId),
      activeWorkspace(model, crossProject.targetProjectId),
      purpose,
    );
  }
  return (
    target !== undefined &&
    activeWorkspace(model, target.projectId) !== undefined &&
    (sender === undefined || sender.projectId === target.projectId) &&
    !unavailable(target) &&
    !isRoomThread(target)
  );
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
  const previouslySettled = compactPeerOutcome(sender.peerMessages, requestId) !== undefined;
  let proposal: PeerMessageProposal;
  let decision: PeerMessageReceipt["decision"];
  if (command.type === "thread.peer-message.request") {
    const session = peerSenderSession(sender, command.runtimeAgentId);
    const original = settled?.proposal ?? pending;
    if (original) {
      return sameRequest(command, original, session.key, sender.projectId)
        ? []
        : { refusal: "This request ID already belongs to a different message." };
    }
    if (previouslySettled) return [];
    if (
      sender.session?.activeTurnId !== command.turnId ||
      (sender.session.participantId ?? null) !== command.participantId ||
      sender.session.stopRequestedTurnId === command.turnId ||
      sender.session.status === "interrupted" ||
      sender.session.status === "stopped" ||
      sender.session.status === "error"
    ) {
      return { refusal: "Only the active sending agent can propose a message." };
    }
    if (session.key !== command.expectedSessionKey) {
      return { refusal: "The sending session changed before its request was recorded." };
    }
    // Admission depends only on the sender's recorded grants and the address it supplied.
    const targetProjectId = command.targetProjectId ?? sender.projectId;
    const external = targetProjectId !== sender.projectId;
    const ceiling = senderCeiling(sender);
    const grants = external
      ? sender.peerMessages?.destinationGrants?.filter(
          (grant) =>
            grant.senderProjectId === sender.projectId &&
            grant.targetProjectId === targetProjectId &&
            grant.targetThreadId === command.targetThreadId,
        )
      : sender.peerMessages?.grants;
    const allowed = grants?.some(
      (grant) => grant.sessionKey === session.key && withinModeCeiling(ceiling, grant.ceiling),
    );
    const limitRefusal =
      !allowed && (sender.peerMessages?.pending.length ?? 0) >= MAX_PENDING_PEER_MESSAGES
        ? {
            refusal: `${MAX_PENDING_PEER_MESSAGES} message requests are already waiting on this thread. Wait for a decision before asking again.`,
          }
        : undefined;
    if (external && limitRefusal) return limitRefusal;
    const { refusal, target, crossProject } = eligibility(
      model,
      sender,
      command.targetThreadId,
      command.mode,
      targetProjectId,
    );
    if (!target) return { refusal };
    if (!command.message.trim() || command.message.length > peerMessageCharLimit(command.mode)) {
      return { refusal: "Message is empty or too long." };
    }
    if (limitRefusal) return limitRefusal;
    proposal = {
      requestId,
      senderThreadId: sender.id,
      targetThreadId: target.id,
      targetTitle: target.title,
      ...(crossProject ? { crossProject } : {}),
      message: command.message,
      mode: command.mode,
      turnId: command.turnId,
      participantId: command.participantId,
      sessionKey: session.key,
      runtimeAgentId: command.runtimeAgentId,
      canRemember: true,
      ceiling,
      createdAt,
    };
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
    if (settled || previouslySettled) return { refusal: PEER_MESSAGE_ALREADY_DECIDED };
    if (!pending || pending.senderThreadId !== sender.id)
      return { refusal: "This message request is unavailable." };
    proposal = pending;
    decision = command.decision;
    if (
      decision !== "deny" &&
      command.confirmedTargetProjectId !== proposal.crossProject?.targetProjectId
    )
      return { refusal: "Open the current approval card and confirm the destination project." };
  }

  const ceiling = narrowerModeCeiling(proposal.ceiling, senderCeiling(sender));
  const destinationGrant = decision === "allowSession" && proposal.crossProject !== undefined;
  const receipt = {
    ...baseFor(sender.id),
    type: "thread.peer-message-resolved" as const,
    payload: {
      threadId: sender.id,
      activeTurnId: sender.session?.activeTurnId ?? null,
      receipt: {
        // Before grants were stored separately, readers used the receipt's proposal ceiling.
        proposal: decision === "allowSession" ? { ...proposal, ceiling } : proposal,
        decision: destinationGrant ? ("allowOnce" as const) : decision,
        createdAt,
        ...(destinationGrant
          ? { destinationGrantCeiling: ceiling }
          : decision === "allowSession"
            ? { approvedCeiling: ceiling }
            : {}),
      },
    },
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
  if (proposal.crossProject && proposal.crossProject.senderProjectId !== sender.projectId)
    return { refusal: NO_EXTERNAL_DESTINATION };
  const { refusal, target } = eligibility(
    model,
    sender,
    proposal.targetThreadId,
    proposal.mode,
    proposal.crossProject?.targetProjectId,
  );
  if (!target) return { refusal };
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
            ...(proposal.crossProject ? { crossProject: proposal.crossProject } : {}),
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
    ...(proposal.crossProject ? { crossProject: proposal.crossProject } : {}),
    peerSender: { sessionKey: proposal.sessionKey, runtimeAgentId: proposal.runtimeAgentId },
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
