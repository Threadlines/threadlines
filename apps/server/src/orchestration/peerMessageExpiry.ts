import type {
  OrchestrationReadModel,
  OrchestrationSession,
  OrchestrationThread,
  PeerMessageProposal,
  ProjectId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import type { ChildEventBase } from "./childThreadDecisions.ts";
import { peerSenderSession } from "./peerMessageDecisions.ts";

/** Resolve only unanswered cards. An accepted queue item or a session grant survives Stop. */
export function expirePeerMessages(
  sender: OrchestrationThread,
  baseFor: ChildEventBase,
  at: string,
  expired: (proposal: PeerMessageProposal) => boolean = () => true,
) {
  return (sender.peerMessages?.pending ?? []).filter(expired).map((proposal) => ({
    ...baseFor(sender.id),
    type: "thread.peer-message-resolved" as const,
    payload: {
      threadId: sender.id,
      activeTurnId: sender.session?.activeTurnId ?? null,
      receipt: { proposal, decision: "deny" as const, expired: true as const, createdAt: at },
    },
  }));
}

export function expirePeerMessagesOnSessionChange(
  thread: OrchestrationThread,
  next: OrchestrationSession,
  baseFor: ChildEventBase,
  at: string,
) {
  if (!thread.peerMessages?.pending.length) return [];
  const sender = { ...thread, session: next };
  const prior = thread.session;
  const failed = next.lastError !== null && next.lastErrorAt !== prior?.lastErrorAt;
  const lostRunningTurn =
    next.status === "stopped" &&
    prior?.status === "running" &&
    prior.activeTurnId !== null &&
    !(thread.latestTurn?.turnId === prior.activeTurnId && thread.latestTurn.state === "completed");
  if (next.status === "error" || next.status === "interrupted" || failed || lostRunningTurn) {
    return expirePeerMessages(sender, baseFor, at);
  }
  // An idle provider may exit after a successful turn. A partial startup or exit
  // report doesn't establish the identity of its replacement.
  if (next.status === "starting" || next.status === "stopped" || next.providerName === null) {
    return [];
  }
  const changed = (
    [
      "participantId",
      "providerName",
      "providerInstanceId",
      "providerSessionId",
      "providerThreadId",
    ] as const
  ).some((key) => next[key] != null && next[key] !== prior?.[key]);
  return expirePeerMessages(sender, baseFor, at, (proposal) => {
    const session = peerSenderSession(sender, proposal.runtimeAgentId);
    if (
      !session.hasNativeId &&
      next.activeTurnId !== null &&
      next.activeTurnId !== proposal.turnId
    ) {
      return true;
    }
    // Providers sometimes omit an identifier on an idle update. Only expire the
    // card when this report supplies a new identity, not when it drops information.
    return changed && session.key !== proposal.sessionKey;
  });
}

/** Only the current turn's failure can invalidate an otherwise approvable card. */
export function expirePeerMessagesOnFailedTurn(
  thread: OrchestrationThread,
  turnId: TurnId,
  baseFor: ChildEventBase,
  at: string,
) {
  const active = thread.session?.activeTurnId ?? null;
  if (active !== null && active !== turnId) return [];
  const latest = thread.latestTurn;
  if (latest?.turnId === turnId ? latest.state === "completed" : active !== turnId) return [];
  return expirePeerMessages(thread, baseFor, at);
}

/** A card lives on its sender, including when its destination goes away. */
export function expirePeerMessagesForRemovedThreads(
  model: OrchestrationReadModel,
  projectId: ProjectId,
  removed: ReadonlySet<ThreadId>,
  baseFor: ChildEventBase,
  at: string,
  alreadyRemoved?: ReadonlySet<ThreadId>,
) {
  return model.threads.flatMap((sender) =>
    !sender.peerMessages?.pending.length ||
    sender.deletedAt !== null ||
    alreadyRemoved?.has(sender.id)
      ? []
      : expirePeerMessages(
          sender,
          baseFor,
          at,
          (proposal) =>
            !alreadyRemoved?.has(proposal.targetThreadId) &&
            ((sender.projectId === projectId && removed.has(sender.id)) ||
              ((proposal.crossProject?.targetProjectId ?? sender.projectId) === projectId &&
                removed.has(proposal.targetThreadId))),
        ),
  );
}
