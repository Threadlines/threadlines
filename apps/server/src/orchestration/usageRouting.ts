/** Apply opt-in usage limits while deciding turns and recheck a continuation before dispatch. */
import { createHmac, randomBytes } from "node:crypto";

import type {
  ModelSelection,
  OrchestrationSession,
  OrchestrationThread,
  ProviderInstanceId,
  ServerProvider,
  OrchestrationCommand,
  UsageSwitchAccount,
} from "@threadlines/contracts";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { awaitingInvite } from "@threadlines/shared/roomAgentRequests";
import { selectUsageAccount } from "@threadlines/shared/usageAccountSelection";
import { usageWorkspace } from "@threadlines/shared/usageLimits";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import { isRoomThread, roomAgentKey } from "@threadlines/shared/threadParticipants";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import { hasPendingChildApproval } from "@threadlines/shared/childThreads";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { sentAgentModel } from "./messageAgentModels.ts";
import { hasBackgroundWork } from "./sessionBackgroundTasks.ts";
import { messageQuestionClosures } from "./userInput.ts";

export interface UsageRoutingSnapshot {
  readonly accounts: readonly UsageSwitchAccount[];
  readonly providers: readonly ServerProvider[];
  readonly nowMs: number;
}

export type UsageRoutingState =
  | UsageRoutingSnapshot
  | { readonly blocked: readonly ProviderInstanceId[] | null }
  | null;

/** Give startup probes three sweep intervals, without delaying unenrolled accounts. */
export const STARTUP_PROBE_GRACE_NS = Duration.toNanosUnsafe(Duration.seconds(90));

export function awaitingUsageProbe(
  instanceId: ProviderInstanceId | null,
  accounts: readonly UsageSwitchAccount[] | null,
  providers: readonly ServerProvider[],
): boolean {
  if (!accounts?.some((account) => account.instanceId === instanceId)) return false;
  const source = providers.find((provider) => provider.instanceId === instanceId);
  if (!source?.enabled) return false;
  if (source.statusReason === "provider_probe_pending") return true;
  const group = source.continuation?.groupKey;
  if (!group) return false;
  return providers.some(
    (peer) =>
      peer.instanceId !== source.instanceId &&
      peer.enabled &&
      peer.driver === source.driver &&
      peer.continuation?.groupKey === group &&
      peer.statusReason === "provider_probe_pending" &&
      accounts.some((account) => account.instanceId === peer.instanceId),
  );
}

/** Read only while deciding a send or a limit. Replaying the resulting events never reads usage. */
export const UsageRouting = Context.Reference<Effect.Effect<UsageRoutingState>>(
  "threadlines/UsageRouting",
  { defaultValue: () => Effect.succeed(null) },
);

// An instance can change logins or history folders while a turn starts.
// Compare both ends without writing identities or paths to the event log.
// A decision from a previous server process must be checked afresh.
const bindingKey = randomBytes(32);

export function usageBinding(
  providers: readonly ServerProvider[],
  sourceInstanceId: ProviderInstanceId,
  targetInstanceId: ProviderInstanceId,
) {
  const identities = [sourceInstanceId, targetInstanceId].map((id) => {
    const provider = providers.find((entry) => entry.instanceId === id);
    return [
      id,
      provider?.driver,
      provider?.continuation?.groupKey,
      provider?.auth.type,
      provider?.auth.accountId,
      provider && usageWorkspace(provider.auth),
      provider?.auth.email?.trim().toLowerCase(),
    ];
  });
  return {
    sourceInstanceId,
    fingerprint: createHmac("sha256", bindingKey)
      .update(JSON.stringify(identities))
      .digest("base64url"),
  };
}

function ownsSlot(thread: OrchestrationThread, session: OrchestrationSession | null): boolean {
  return (
    !isRoomThread(thread) &&
    session?.participantId == null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.pendingMove == null &&
    thread.move == null &&
    thread.remoteOrigin == null &&
    thread.goal?.status !== "active" &&
    thread.goal?.status !== "usageLimited"
  );
}

type TurnStart = Extract<OrchestrationCommand, { readonly type: "thread.turn.start" }>;

function hasUnansweredInput(thread: OrchestrationThread, start?: TurnStart): boolean {
  const open = collectOpenPendingRequests(thread.activities, USER_INPUT_ACTIVITY_KINDS);
  if (!open.length) return false;
  if (!start) return true;
  const typedNow =
    start.composer !== undefined &&
    !(thread.queuedFollowUps ?? []).some((queued) => queued.messageId === start.message.messageId);
  if (!typedNow && !start.answering) return true;
  // Match the decider's close events. An answer card resolves just its own
  // message question after dispatch. Provider prompts remain blocking.
  const answered = messageQuestionClosures({
    thread,
    agentId: null,
    messageId: start.message.messageId,
    createdAt: start.createdAt,
  });
  return open.some(
    ({ requestId }) =>
      (!typedNow && requestId !== start.answering) ||
      !answered.some((item) => item.requestId === requestId),
  );
}

function busy(
  thread: OrchestrationThread,
  session: OrchestrationSession | null,
  start?: TurnStart,
): boolean {
  const implementingPlanId =
    start?.sourceProposedPlan?.threadId === thread.id ? start.sourceProposedPlan.planId : undefined;
  return (
    hasBackgroundWork(session, "any") ||
    hasLiveSideTurn(thread) ||
    hasPendingChildApproval(thread.childRequests) ||
    thread.proposedPlans.some(
      (plan) =>
        plan.id !== implementingPlanId &&
        plan.turnId === thread.latestTurn?.turnId &&
        plan.implementedAt === null &&
        plan.dismissedAt === null,
    ) ||
    collectOpenPendingRequests(thread.activities, APPROVAL_ACTIVITY_KINDS).length > 0 ||
    hasUnansweredInput(thread, start) ||
    hasPendingSecretRequest(thread.secretRequests ?? []) ||
    hasPendingSettingsChange(thread.settingsRequests ?? []) ||
    awaitingInvite(thread.agentRequests) !== undefined
  );
}

/** Respect the source of server-created turns. Implement can send without a composer stamp. */
export const routeUsageSend = Effect.fn("routeUsageSend")(function* (
  thread: OrchestrationThread,
  command: TurnStart,
  draining: boolean,
) {
  if (
    command.participantId != null ||
    command.fromOutside ||
    command.scheduledTaskId ||
    (command.fromThread && command.fromThread.kind !== "request")
  )
    return undefined;
  // The sweeper already chose a target. Keep its exclusion list intact and
  // carry the opt-in through to the final usage check before dispatch.
  if (command.trigger === "usageLimitReset") {
    if (!command.modelSelection) return undefined;
    // An unsent switch can have prepared another runtime. Returning to
    // the original account must also prove that runtime shares its history.
    const previous = sentAgentModel(thread, null).instanceId;
    const switched = command.modelSelection.instanceId !== previous;
    const source =
      !switched && thread.session?.lastErrorUsageLimit?.retryInstanceId
        ? (thread.session?.providerInstanceId ?? previous)
        : previous;
    const snapshot = yield* yield* UsageRouting;
    // A manual account outside the pool can also resume at reset. It needs
    // its last sent model, without a binding to an enrolled account.
    if (
      source === command.modelSelection.instanceId &&
      (!snapshot ||
        ("blocked" in snapshot
          ? snapshot.blocked && !snapshot.blocked.includes(source)
          : !snapshot.accounts.some(({ instanceId }) => instanceId === source)))
    )
      return undefined;
    return {
      modelSelection: command.modelSelection,
      switched,
      binding: usageBinding(
        snapshot && "providers" in snapshot ? snapshot.providers : [],
        source,
        command.modelSelection.instanceId,
      ),
    };
  }
  const route = yield* routeUsageSelection(
    thread,
    command.modelSelection ?? sentAgentModel(thread, null),
    command.type,
    command,
  );
  // A queued message may have just superseded a starting continuation.
  // Direct starts must never replace an active account under a running turn.
  const state = thread.session?.status;
  if (route?.binding && (state === "running" || (state === "starting" && !draining))) {
    return yield* new OrchestrationCommandInvariantError({
      commandType: command.type,
      detail: "The agent is still working. Queue a follow-up or wait for it to finish.",
    });
  }
  return route;
});

/** Explicit forks name the account with the fork context. Check its cap in place. */
export const routeUsageSelection = Effect.fn("routeUsageSelection")(function* (
  subject: OrchestrationThread | Extract<OrchestrationCommand, { readonly type: "thread.fork" }>,
  selection: ModelSelection,
  commandType: OrchestrationCommand["type"],
  start?: TurnStart,
) {
  const manualChoice = start?.trigger === "accountSwitch";
  const thread = "session" in subject ? subject : undefined;
  if (thread && !ownsSlot(thread, thread.session)) return undefined;
  const snapshot = yield* yield* UsageRouting;
  const refuse = (detail: string) =>
    new OrchestrationCommandInvariantError({
      commandType,
      detail,
    });
  const restoring =
    commandType === "thread.continue-at-reset.fire" &&
    thread?.session?.lastErrorUsageLimit?.retryInstanceId !== undefined;
  const prepared = thread?.session?.providerInstanceId;
  if (
    restoring &&
    prepared &&
    prepared !== selection.instanceId &&
    (!snapshot ||
      "blocked" in snapshot ||
      !snapshot.accounts.some(({ instanceId }) => instanceId === prepared) ||
      !snapshot.accounts.some(({ instanceId }) => instanceId === selection.instanceId))
  ) {
    return yield* refuse(
      "Check the selected accounts before returning to the previous conversation.",
    );
  }
  // A manual switch changes sentModels while the saved selection can
  // still point at a capped account. Never fall back to that draft.
  const manual = (draftInPool: boolean) =>
    restoring ||
    (thread &&
      !start?.modelSelection &&
      selection.instanceId !== thread.modelSelection.instanceId &&
      draftInPool)
      ? { modelSelection: selection, switched: false, binding: undefined }
      : undefined;
  if (snapshot === null) return manual(false);
  if ("blocked" in snapshot) {
    if (snapshot.blocked && !snapshot.blocked.includes(selection.instanceId))
      return manual(!!thread && snapshot.blocked.includes(thread.modelSelection.instanceId));
    return yield* refuse("Couldn't check account limits. Check your settings and retry.");
  }
  // A restart resumes the interrupted attempt. A provider refusal still
  // wins over a probe that has not caught up with it yet.
  const prior =
    thread && start?.trigger === "serverRestart"
      ? attempted(thread, selection.instanceId)
      : undefined;
  const selected = selectUsageAccount({
    ...snapshot,
    selection,
    runtimeMode: subject.runtimeMode,
    onlyCurrent: manualChoice || !thread || prior === null,
    ...(prior ? { excluded: prior.filter((id) => id !== selection.instanceId) } : {}),
  });
  if (selected.kind === "manual") {
    return manual(
      !!thread &&
        snapshot.accounts.some(({ instanceId }) => instanceId === thread.modelSelection.instanceId),
    );
  }
  if (selected.kind === "unavailable") {
    return yield* refuse(
      "No compatible account has a complete, recent usage report below its limits. Check Usage or choose another account.",
    );
  }
  const unchanged = () => ({
    modelSelection: selection,
    switched: false,
    binding: usageBinding(snapshot.providers, selection.instanceId, selection.instanceId),
  });
  if (!thread || manualChoice) return unchanged();
  const session = thread.session;
  // A draft can still name A after this conversation moved to B. Returning
  // to A must also prove the conversation can resume natively.
  const bound = session?.providerInstanceId ?? thread.modelSelection.instanceId;
  const boundEnrolled = snapshot.accounts.some((account) => account.instanceId === bound);
  const changedBinding = thread.messages.length > 0 && bound !== selection.instanceId;
  if (selected.instanceId === selection.instanceId && (!changedBinding || !boundEnrolled))
    return unchanged();
  // A manual choice of a different provider or history must go through its
  // own handoff. Never turn that consent into a handoff to a third account.
  if (changedBinding) {
    const current = snapshot.providers.find((p) => p.instanceId === bound);
    const source = snapshot.providers.find((p) => p.instanceId === selection.instanceId);
    if (
      !current?.continuation?.groupKey ||
      current.driver !== source?.driver ||
      current.continuation.groupKey !== source.continuation?.groupKey ||
      !boundEnrolled
    ) {
      return yield* refuse(
        "Choose an account with the same history or finish the handoff manually outside automatic switching.",
      );
    }
  }
  if (busy(thread, session, start)) {
    return yield* refuse(
      "That account is unavailable or the thread cannot change accounts yet. Check Usage and finish any pending work.",
    );
  }
  return {
    modelSelection: { ...selection, instanceId: selected.instanceId },
    switched: true,
    binding: usageBinding(
      snapshot.providers,
      changedBinding ? bound : selection.instanceId,
      selected.instanceId,
    ),
  };
});

/** The original turn and each automatic continuation can use an account only once. */
function attempted(thread: OrchestrationThread, current: ProviderInstanceId) {
  const used = new Set([current]);
  let switched = false;
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const message = thread.messages[i]!;
    if (message.role !== "user" || isTurnAside(message) || message.turnId !== null) continue;
    const stamp = message.agentModels?.[roomAgentKey(null)];
    const instanceId = stamp?.modelSelection.instanceId;
    if (!instanceId && switched) return null;
    if (instanceId) used.add(instanceId);
    if (message.trigger === "serverRestart") continue;
    if (!stamp?.automaticSwitchFrom) return [...used];
    // Retry and Resend keep the original message's stamp. A continuation
    // records which account actually reached the limit on that attempt.
    used.add(stamp.automaticSwitchFrom);
    switched = true;
  }
  return switched ? null : [...used];
}

/** Called at the failure and again at dispatch, so a stale decision never starts a turn. */
export const nextUsageAccount = Effect.fn("nextUsageAccount")(function* (
  thread: OrchestrationThread,
  session: OrchestrationSession,
): Effect.fn.Return<ModelSelection | null> {
  if (
    !ownsSlot(thread, session) ||
    session.stopRequestedTurnId != null ||
    session.status === "starting" ||
    session.status === "running" ||
    session.activeTurnId !== null ||
    (thread.queuedFollowUps ?? []).length > 0 ||
    busy(thread, session)
  )
    return null;
  const snapshot = yield* yield* UsageRouting;
  if (snapshot === null || "blocked" in snapshot) return null;
  const selection = sentAgentModel(thread, null);
  if (session.providerInstanceId !== selection.instanceId) return null;
  const excluded = attempted(thread, selection.instanceId);
  if (!excluded) return null;
  const selected = selectUsageAccount({
    ...snapshot,
    selection,
    excluded,
    runtimeMode: thread.runtimeMode,
  });
  return selected.kind === "selected" ? { ...selection, instanceId: selected.instanceId } : null;
});
