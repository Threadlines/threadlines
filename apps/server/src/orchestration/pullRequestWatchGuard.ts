import type { OrchestrationThread, ThreadParticipantId } from "@threadlines/contracts";
import { awaitingInvite } from "@threadlines/shared/roomAgentRequests";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import {
  hasPendingChildApproval,
  isAttachedChild,
  withinModeCeiling,
} from "@threadlines/shared/childThreads";
import { liveSideTurns } from "@threadlines/shared/sideTurns";
import { unansweredThreadActionRequest } from "@threadlines/shared/threadActionRequest";
import { activeParticipants } from "@threadlines/shared/threadParticipants";
import { isVerificationLive } from "@threadlines/shared/threadVerification";
import { waitsForUsage } from "@threadlines/shared/usageLimits";

import type { PullRequestWatch } from "./pullRequestWatch.ts";
import { currentAgentModel } from "./messageAgentModels.ts";
import { isLinkFenced } from "./linkFence.ts";
import { isOutsideMarked, outsideTurnBusy, outsideTurnWorking } from "./outsideTurns.ts";
import type { ProjectionThreadState } from "./Services/ProjectionSnapshotQuery.ts";

/** Only local, independent chats can ask for a later turn of their own. */
export function canWatchPullRequest(
  thread: ProjectionThreadState,
  participantId: ThreadParticipantId | null,
) {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.move == null &&
    thread.pendingMove == null &&
    !isLinkFenced(thread) &&
    !isAttachedChild(thread) &&
    thread.outsideOrigin == null &&
    !isOutsideMarked(thread, participantId) &&
    !thread.agentRequests.hold &&
    thread.childRequests.passCeiling === undefined &&
    (participantId === null ||
      activeParticipants(thread).some((agent) => agent.id === participantId))
  );
}

export function stillOwnsWatch(thread: ProjectionThreadState, watch: PullRequestWatch) {
  if (
    !canWatchPullRequest(thread, watch.participantId) ||
    thread.projectId !== watch.projectId ||
    thread.agentRequests.chainEpoch !== watch.epoch ||
    currentAgentModel(thread, watch.participantId).instanceId !== watch.instanceId ||
    !withinModeCeiling(thread, watch.ceiling)
  )
    return false;
  // Another room agent can borrow the slot. Compare native ids only for the owner.
  const session = thread.session;
  if (!session || (session.participantId ?? null) !== watch.participantId) return true;
  return (
    (session.providerInstanceId === undefined || session.providerInstanceId === watch.instanceId) &&
    (!watch.providerThreadId ||
      !session.providerThreadId ||
      session.providerThreadId === watch.providerThreadId) &&
    (!watch.providerSessionId ||
      !session.providerSessionId ||
      session.providerSessionId === watch.providerSessionId)
  );
}

/** A result that would interrupt other work stays in SQLite until a later sweep. */
export function pullRequestWatchBusy(thread: ProjectionThreadState) {
  const session = thread.session;
  return (
    outsideTurnWorking(thread) ||
    (thread.peerMessages?.pending.length ?? 0) > 0 ||
    thread.voiceActive === true ||
    hasPendingChildApproval(thread.childRequests) ||
    awaitingInvite(thread.agentRequests) !== undefined ||
    hasPendingSecretRequest(thread.secretRequests ?? []) ||
    hasPendingSettingsChange(thread.settingsRequests ?? []) ||
    waitsForUsage(session) ||
    (session?.awaitedBackgroundTaskCount ?? session?.pendingBackgroundTaskCount ?? 0) > 0 ||
    (thread.queuedFollowUps?.length ?? 0) > 0 ||
    liveSideTurns(thread).length > 0 ||
    thread.agentRequests.open.length > 0 ||
    isVerificationLive(thread.verification)
  );
}

/** Repeat the guard inside the decider, in order with Stop, new messages and permission changes. */
export function canStartWatchTurn(
  thread: OrchestrationThread,
  participantId: ThreadParticipantId | null,
) {
  const turnId = thread.latestTurn?.turnId;
  return (
    canWatchPullRequest(thread, participantId) &&
    !pullRequestWatchBusy(thread) &&
    outsideTurnBusy(thread) === null &&
    (!turnId || !unansweredThreadActionRequest(thread.activities, turnId))
  );
}
