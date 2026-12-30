/** Apply opt-in usage limits while deciding turns and recheck a continuation before dispatch. */
import { createHmac, randomBytes } from "node:crypto";

import type {
  ModelSelection,
  OrchestrationMessage,
  OrchestrationQueuedFollowUp,
  OrchestrationSession,
  OrchestrationThread,
  ProviderInstanceId,
  RefusedMove,
  RetryAccountPick,
  ServerProvider,
  SourceProposedPlanReference,
  OrchestrationCommand,
  TurnId,
  UsageSwitchAccount,
} from "@threadlines/contracts";
import { sameProviderOptionSelections } from "@threadlines/shared/model";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { awaitingInvite, isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import {
  availableModel,
  compatibleUsageModel,
  blockedBySharedCap,
  isClaudeFable,
  isRetryPickCurrent,
  selectUsageAccount,
  sharesUsageHistory,
  usageExhausted,
  usesPaidFastMode,
} from "@threadlines/shared/usageAccountSelection";
import {
  listedBackup,
  mayBill,
  mayShareCap,
  needsDirectHandoff,
  selectUsageBackup,
  turnSinceSwitch,
  usageBackupReady,
  usagePool,
  usedLogins,
} from "@threadlines/shared/usageBackupSelection";
import { usageWorkspace } from "@threadlines/shared/usageLimits";
import { reachedAgent } from "@threadlines/shared/messageAuthor";
import { hasPendingSecretRequest } from "@threadlines/shared/secretRequestState";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import {
  activeParticipants,
  isRoomThread,
  roomAgentKey,
} from "@threadlines/shared/threadParticipants";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import { hasPendingChildApproval } from "@threadlines/shared/childThreads";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { continuesEarlierTurn } from "./continueTurns.ts";
import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { sentAgentModel } from "./messageAgentModels.ts";
import { hasBackgroundWork } from "./sessionBackgroundTasks.ts";
import { turnMessageOrigin } from "./turnOrigin.ts";
import { isMessageQuestionFor, messageQuestionClosures } from "./userInput.ts";

export interface UsageRoutingSnapshot {
  readonly accounts: readonly UsageSwitchAccount[];
  /** Where a chat may go, in order, once its own provider has no account with room. */
  readonly backups: readonly ModelSelection[];
  readonly providers: readonly ServerProvider[];
  readonly nowMs: number;
  /** Non-blocking background refresh triggered when a capped account has stale usage. */
  readonly onStaleUsage?: Effect.Effect<void>;
}

export type UsageRoutingState =
  | UsageRoutingSnapshot
  | { readonly blocked: readonly ProviderInstanceId[] | null }
  | null;

/** Where a turn goes, and the logins to compare again just before it is sent. */
export interface UsageRoute {
  readonly modelSelection: ModelSelection;
  readonly switched: boolean;
  readonly binding:
    | (ReturnType<typeof usageBinding> & {
        readonly handoff?: true;
        readonly manualHandoffFrom?: ProviderInstanceId;
        readonly accountPick?: "send" | "retry" | "return";
        readonly pickedInstanceId?: ProviderInstanceId;
      })
    | undefined;
  /** The pick a handoff to a backup leaves. */
  readonly leaves?: ModelSelection;
  /** The chat's session is an unused backup's, so this account starts from a recap. */
  readonly fromRecap?: true;
  /** Messages waiting for what a handoff leaves, now for the backup. */
  readonly redirected?: readonly OrchestrationQueuedFollowUp[];
  /** A Retry that changes the chat's saved account, so the message box shows it. */
  readonly savesPick?: true;
}

/** Give startup probes three sweep intervals, without delaying unenrolled accounts. */
export const STARTUP_PROBE_GRACE_NS = Duration.toNanosUnsafe(Duration.seconds(90));

export function awaitingUsageProbe(
  instanceId: ProviderInstanceId | null,
  accounts: readonly UsageSwitchAccount[] | null,
  providers: readonly ServerProvider[],
  /** Given while a switch is due: a backup still starting could be the only one with room. */
  backups: readonly ModelSelection[] = [],
): boolean {
  if (instanceId === null) return false;
  const pool = usagePool({ accounts: accounts ?? [], backups }, instanceId);
  if (!pool.some((account) => account.instanceId === instanceId)) return false;
  const source = providers.find((provider) => provider.instanceId === instanceId);
  if (!source?.enabled) return false;
  // The chat can go to one of these, or to an included login that shares its history.
  const candidates = providers.filter(
    (provider) =>
      provider === source || backups.some((backup) => backup.instanceId === provider.instanceId),
  );
  return providers.some(
    (provider) =>
      provider.enabled &&
      provider.statusReason === "provider_probe_pending" &&
      (candidates.includes(provider) ||
        (pool.some((account) => account.instanceId === provider.instanceId) &&
          candidates.some((candidate) => sharesUsageHistory(candidate, provider)))),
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

type PickedFollowUp = OrchestrationQueuedFollowUp & { readonly modelSelection: ModelSelection };

/** The user's waiting messages that go out on a pick of their own. */
function pickedWaiting(thread: OrchestrationThread): readonly PickedFollowUp[] {
  // Agents' messages run on the chat's model, and scheduled runs on their task's.
  return (thread.queuedFollowUps ?? []).filter(
    (queued): queued is PickedFollowUp =>
      queued.modelSelection !== undefined &&
      queued.participantId == null &&
      queued.scheduledTaskId === undefined &&
      !isAgentOrigin(queued),
  );
}

/** The messages an unfinished move has wait for `backup`, back on the user's own picks. */
export function returnWaiting(
  thread: OrchestrationThread,
  backup: ProviderInstanceId | undefined,
): readonly OrchestrationQueuedFollowUp[] {
  return pickedWaiting(thread).flatMap(({ automaticSwitchFromModel: own, ...queued }) =>
    own && own.instanceId !== backup && queued.modelSelection.instanceId === backup
      ? [{ ...queued, modelSelection: own }]
      : [],
  );
}

/** Whether a waiting message goes along when the chat leaves `login`, since it would take the chat straight back. */
function goesAlong(
  { accounts, providers }: UsageRoutingSnapshot,
  login: ProviderInstanceId,
  { modelSelection, automaticSwitchFromModel: own = modelSelection }: PickedFollowUp,
): boolean {
  return [modelSelection, own].some(
    ({ instanceId }) =>
      instanceId === login ||
      (accounts.some((account) => account.instanceId === instanceId) &&
        sharedHistoryBetween(providers, login, instanceId)),
  );
}

/** A listed backup keeps no history of the chat, so it starts from a recap of it. */
function handoffRoute(
  snapshot: UsageRoutingSnapshot,
  thread: OrchestrationThread,
  leaves: ModelSelection,
  modelSelection: ModelSelection,
): UsageRoute {
  return {
    modelSelection,
    switched: true,
    binding: {
      ...usageBinding(snapshot.providers, leaves.instanceId, modelSelection.instanceId),
      handoff: true,
    },
    leaves,
    redirected: pickedWaiting(thread).flatMap((queued) => {
      const waitsFor = queued.modelSelection;
      const own = queued.automaticSwitchFromModel ?? waitsFor;
      if (goesAlong(snapshot, leaves.instanceId, queued))
        return { ...queued, modelSelection, automaticSwitchFromModel: own };
      // One the user picked this backup for is marked too, so that calling the move off leaves it.
      return waitsFor.instanceId === modelSelection.instanceId
        ? { ...queued, automaticSwitchFromModel: own }
        : [];
    }),
  };
}

/** A move to a backup on another provider that its message has not completed. */
export interface UnsentHandoff {
  readonly message: OrchestrationMessage;
  /** The pick the chat leaves. */
  readonly leaves: ModelSelection;
  readonly backup: ModelSelection;
  /** The chat's latest turn, when it came after the move and the session is off the backup. */
  readonly since: TurnId | undefined;
  /** The chat has since run a turn on a third account, as a goal does without a message. */
  readonly wentElsewhere: boolean;
}

/** The sent messages that decide where the chat goes, without waiting or cancelled ones. */
function steeringMessages(thread: OrchestrationThread): readonly OrchestrationMessage[] {
  const queued = new Set((thread.queuedFollowUps ?? []).map(({ messageId }) => messageId));
  return thread.messages.filter(
    (message) =>
      message.role === "user" &&
      message.participantId == null &&
      message.requestOutcome !== "cancelled" &&
      // Another agent's message goes wherever the chat is going, unless it made the move itself.
      // A thread's request is routed like the user's own message.
      ((!isAgentOrigin(message) && !message.pullRequestWatch) ||
        message.fromThread?.kind === "request" ||
        movedFrom(message) !== undefined) &&
      !isTurnAside(message) &&
      !queued.has(message.id),
  );
}

/** The pick that `message` left for a backup, if it made the chat move to one. */
function movedFrom(message: OrchestrationMessage): ModelSelection | undefined {
  return message.agentModels?.[roomAgentKey(null)]?.automaticSwitchFromModel;
}

/** The move to a backup that `message` made, until the backup takes it. */
function handoffOf(
  thread: OrchestrationThread,
  message: OrchestrationMessage | undefined,
): UnsentHandoff | undefined {
  const stamp = message?.agentModels?.[roomAgentKey(null)];
  // One a move brought names logins of the computer it left.
  if (!message || message.imported === true || !stamp?.automaticSwitchFromModel) return undefined;
  // Adding an agent ends an unfinished move, so in a room the backup has the chat. The latest
  // turn and session there may be an added agent's.
  if (isRoomThread(thread)) return undefined;
  const backup = stamp.modelSelection;
  const leaves = stamp.automaticSwitchFromModel;
  // A turn since the move means the backup has the message, or the chat went on elsewhere.
  // Only the account being left can still be finishing work of its own. Times can't tell: the
  // message carries its device's clock, and the turn this computer's.
  const since = turnSinceSwitch(stamp, thread.latestTurn) ? thread.latestTurn?.turnId : undefined;
  const bound = thread.session?.providerInstanceId ?? leaves.instanceId;
  if (since && bound === backup.instanceId) return undefined;
  const wentElsewhere = since !== undefined && bound !== leaves.instanceId;
  return { message, leaves, backup, since, wentElsewhere };
}

/** The chat's move to a backup, when its latest message made one the backup hasn't taken. */
export function unsentHandoff(thread: OrchestrationThread): UnsentHandoff | undefined {
  return handoffOf(thread, steeringMessages(thread).at(-1));
}

/** The chat's last move to a backup, when the backup hasn't taken it, whatever was sent since. */
function lastUnsentHandoff(thread: OrchestrationThread): UnsentHandoff | undefined {
  const move = steeringMessages(thread).findLast((message) => movedFrom(message) !== undefined);
  return handoffOf(thread, move);
}

/** The turn to keep as another account's when the session goes to `login`, a move's backup. */
export function turnBeforeBackup(
  thread: OrchestrationThread,
  login: ProviderInstanceId | null | undefined,
): RefusedMove | undefined {
  const move = unsentHandoff(thread);
  // With the session on the backup, that turn would read as the backup taking the message.
  return move?.since && move.backup.instanceId === login
    ? { messageId: move.message.id, turnId: move.since }
    : undefined;
}

/** The move whose backup is up and never got its message, so that its session holds nothing. */
export function unusedBackup(thread: OrchestrationThread): UnsentHandoff | undefined {
  // A later message for another account may have failed too, and left this session in place.
  const unsent = lastUnsentHandoff(thread);
  const bound = thread.session?.providerInstanceId ?? sentAgentModel(thread, null).instanceId;
  return bound === unsent?.backup.instanceId ? unsent : undefined;
}

/** Whether a turn on `login` takes the chat back from a backup that is up and never got its message. */
function leavesUnusedBackup(
  providers: readonly ServerProvider[],
  thread: OrchestrationThread,
  login: ProviderInstanceId,
): boolean {
  const unused = unusedBackup(thread);
  return (
    unused !== undefined &&
    (login === unused.leaves.instanceId ||
      sharedHistoryBetween(providers, unused.leaves.instanceId, login))
  );
}

/** The move the chat is still on, whose message the backup has yet to take. */
export function standingHandoff(thread: OrchestrationThread): UnsentHandoff | undefined {
  const handoff = unsentHandoff(thread);
  // A move already called off gave the chat its account back.
  return sentAgentModel(thread, null).instanceId === handoff?.backup.instanceId
    ? handoff
    : undefined;
}

/** Whether `pick` is the backup of `move`, on the model the move chose. */
function picksBackupOf(move: UnsentHandoff | undefined, pick: ModelSelection): boolean {
  return pick.instanceId === move?.backup.instanceId && pick.model === move.backup.model;
}

/** The pick the chat left, for a message set to the backup that the message box shows by itself. */
export function pickBehindBackup(
  thread: OrchestrationThread,
  {
    modelSelection,
    scheduledTaskId,
  }: Pick<OrchestrationQueuedFollowUp, "modelSelection" | "scheduledTaskId">,
): ModelSelection | undefined {
  // A scheduled run goes out on its task's own account.
  if (!modelSelection || scheduledTaskId !== undefined) return undefined;
  const move = standingHandoff(thread);
  return move && !move.wentElsewhere && picksBackupOf(move, modelSelection)
    ? move.leaves
    : undefined;
}

/** What a waiting message goes out on: the backup a move took it to, or the user's own pick. */
export const waitingPick = Effect.fn("waitingPick")(function* (
  thread: OrchestrationThread,
  { modelSelection, automaticSwitchFromModel: own }: OrchestrationQueuedFollowUp,
): Effect.fn.Return<ModelSelection | undefined> {
  if (!modelSelection || !own) return modelSelection;
  const move = standingHandoff(thread);
  if (move && !move.wentElsewhere) {
    // It goes on with an unfinished move only where the send checks the backup again.
    return ownsSlot(thread, thread.session) && move.backup.instanceId === modelSelection.instanceId
      ? modelSelection
      : own;
  }
  const sent = sentAgentModel(thread, null).instanceId;
  // The session can be an added agent's, or that of a backup which never got its message.
  const ownSession = thread.session?.participantId == null && !unusedBackup(thread);
  const current = (ownSession ? thread.session?.providerInstanceId : undefined) ?? sent;
  const snapshot = yield* yield* UsageRouting;
  const providers = snapshot !== null && "providers" in snapshot ? snapshot.providers : [];
  // The chat may have changed accounts since, and still be with the same provider.
  const withChat = ({ instanceId }: ModelSelection) =>
    instanceId === current || sharedHistoryBetween(providers, current, instanceId);
  if (withChat(own) || !withChat(modelSelection)) return own;
  if (modelSelection.instanceId === current) return modelSelection;
  // Fast Mode was set for the backup, and would spend the other account's usage credits.
  const listed = providers.find(({ instanceId }) => instanceId === modelSelection.instanceId);
  const options =
    listed && usesPaidFastMode(listed, modelSelection)
      ? modelSelection.options?.filter(({ id }) => id !== "fastMode")
      : modelSelection.options;
  return { ...modelSelection, instanceId: current, ...(options ? { options } : {}) };
});

/** A move to a backup that is still being prepared, so Stop can call it off. */
export function preparingHandoff(thread: OrchestrationThread): UnsentHandoff | undefined {
  const session = thread.session;
  if (
    !session ||
    (session.status !== "starting" && session.status !== "ready") ||
    session.activeTurnId !== null
  )
    return undefined;
  const move = standingHandoff(thread);
  return move?.wentElsewhere ? undefined : move;
}

/** Goes on with an unfinished move to the same backup, once its list, billing and usage pass again. */
export const routeHandoffRetry = Effect.fn("routeHandoffRetry")(function* (
  thread: OrchestrationThread,
  { leaves, backup }: UnsentHandoff,
  commandType: OrchestrationCommand["type"],
  start?: TurnStart,
): Effect.fn.Return<UsageRoute, OrchestrationCommandInvariantError> {
  const snapshot = yield* yield* UsageRouting;
  const refuse = (detail: string) =>
    new OrchestrationCommandInvariantError({ commandType, detail, refusal: "usage_routing" });
  if (snapshot && "blocked" in snapshot) {
    return yield* refuse("Couldn't check the backup. Check your settings and retry.");
  }
  if (!snapshot || !listedBackup(snapshot, backup)) {
    return yield* refuse(
      "This backup can no longer take the message. Check your settings or choose another account.",
    );
  }
  if (
    !usageBackupReady(
      {
        ...snapshot,
        current: leaves.instanceId,
        runtimeMode: thread.runtimeMode,
        withPicture: movesPicture(thread, start, returnWaiting(thread, backup.instanceId)),
      },
      backup,
    )
  ) {
    // Its last reading may be too old, or its first check still running.
    if (snapshot.onStaleUsage) yield* snapshot.onStaleUsage;
    return yield* refuse(
      "This backup can't take the message now. Check Usage, then retry in a moment or choose another account.",
    );
  }
  return {
    modelSelection: backup,
    switched: false,
    binding: {
      ...usageBinding(snapshot.providers, leaves.instanceId, backup.instanceId),
      handoff: true,
    },
  };
});

function sharedHistoryBetween(
  providers: readonly ServerProvider[],
  left: ProviderInstanceId | null | undefined,
  right: ProviderInstanceId,
): boolean {
  return sharesUsageHistory(
    providers.find((provider) => provider.instanceId === left),
    providers.find((provider) => provider.instanceId === right),
  );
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

/** A goal lives with its provider, so a handoff would drop one that isn't finished. */
function hasOpenGoal(thread: OrchestrationThread): boolean {
  return thread.goal !== null && thread.goal.status !== "complete";
}

/** Checks the backup a goal would start or resume on while the chat's move there is unfinished. */
export const checkGoalStart = Effect.fn("checkGoalStart")(function* (
  thread: OrchestrationThread,
  {
    type,
    status,
  }: Pick<Extract<OrchestrationCommand, { readonly type: "thread.goal.set" }>, "status"> & {
    readonly type: OrchestrationCommand["type"];
  },
): Effect.fn.Return<void, OrchestrationCommandInvariantError> {
  const move = standingHandoff(thread);
  // Once the chat went on elsewhere, the backup is the user's own pick.
  if (!move || move.wentElsewhere) return;
  // Pausing or editing an open goal sends nothing.
  if (hasOpenGoal(thread) && status !== "active") return;
  // An open goal goes on with the agent that holds it, whatever was picked since.
  const holdsGoal =
    hasOpenGoal(thread) && thread.session?.providerInstanceId === move.backup.instanceId;
  if (holdsGoal || picksBackupOf(move, thread.modelSelection))
    yield* routeHandoffRetry(thread, move, type);
});

type TurnStart = Extract<OrchestrationCommand, { readonly type: "thread.turn.start" }>;

/** The limit notice addresses the agent that stopped, even if the composer moved on. */
export function isRoomAccountSwitch(command: OrchestrationCommand | undefined): boolean {
  return (
    command?.type === "thread.turn.start" &&
    command.trigger === "accountSwitch" &&
    command.participantId != null
  );
}

function hasPicture({ attachments = [] }: Pick<OrchestrationMessage, "attachments">): boolean {
  return attachments.some(({ type }) => type === "image");
}

/** A turn about to start, from its command or from the message it is for. */
type AskedTurn = Pick<TurnStart, "trigger"> & {
  readonly message: Pick<OrchestrationMessage, "attachments">;
};

/** Whether the turn to answer came with a picture: the one `start` asks for, or else the chat's latest. */
function answersPicture(thread: OrchestrationThread, start?: AskedTurn): boolean {
  if (start && !continuesEarlierTurn(start)) return hasPicture(start.message);
  const sent = thread.messages.filter(
    (message) =>
      message.role === "user" &&
      message.participantId == null &&
      message.sideTurnId === undefined &&
      message.requestOutcome !== "cancelled" &&
      reachedAgent(message, thread),
  );
  // What was sent into the turn while it ran needs an answer too.
  const opening = sent.findLastIndex(
    (message) => !isTurnAside(message) && !continuesEarlierTurn(message),
  );
  return sent.slice(Math.max(opening, 0)).some(hasPicture);
}

/** Whether a move takes a picture to the backup: in its message, or in a waiting one that goes `along`. */
export function movesPicture(
  thread: OrchestrationThread,
  start: AskedTurn | undefined,
  along: readonly OrchestrationQueuedFollowUp[],
): boolean {
  // An agent's message goes out on the chat's model, and so does a steer that missed its turn.
  const onChatsModel = (thread.queuedFollowUps ?? []).filter(
    (queued) =>
      queued.participantId == null &&
      queued.scheduledTaskId === undefined &&
      (queued.modelSelection === undefined || isAgentOrigin(queued)),
  );
  return answersPicture(thread, start) || [...along, ...onChatsModel].some(hasPicture);
}

function hasUnansweredInput(thread: OrchestrationThread, start?: TurnStart): boolean {
  const open = collectOpenPendingRequests(thread.activities, USER_INPUT_ACTIVITY_KINDS);
  if (!open.length) return false;
  if (!start) return true;
  // The reactor closes the answered card after dispatch. It stays open on ordinary messages.
  if (start.answering !== undefined) {
    return open.some(
      ({ requestId, activity }) =>
        requestId !== start.answering || !isMessageQuestionFor(activity, null),
    );
  }
  const typedNow =
    start.composer !== undefined &&
    !(thread.queuedFollowUps ?? []).some((queued) => queued.messageId === start.message.messageId);
  if (!typedNow) return true;
  // A typed message can only clear the questions the decider closes with it.
  const answered = messageQuestionClosures({
    thread,
    agentId: null,
    messageId: start.message.messageId,
    createdAt: start.createdAt,
  });
  return open.some(({ requestId }) => !answered.some((item) => item.requestId === requestId));
}

function busy(
  thread: OrchestrationThread,
  session: OrchestrationSession | null,
  start?: TurnStart,
  sourceProposedPlan?: SourceProposedPlanReference,
  planFeedback = false,
): boolean {
  const planReference = start?.sourceProposedPlan ?? sourceProposedPlan;
  const implementingPlanId =
    planReference?.threadId === thread.id ? planReference.planId : undefined;
  return (
    hasBackgroundWork(session, "any") ||
    hasLiveSideTurn(thread) ||
    hasPendingChildApproval(thread.childRequests) ||
    // A user's plan-mode message can itself be feedback on the open plan.
    (!planFeedback &&
      thread.proposedPlans.some(
        (plan) =>
          plan.id !== implementingPlanId &&
          plan.turnId === thread.latestTurn?.turnId &&
          plan.implementedAt === null &&
          plan.dismissedAt === null,
      )) ||
    collectOpenPendingRequests(thread.activities, APPROVAL_ACTIVITY_KINDS).length > 0 ||
    hasUnansweredInput(thread, start) ||
    hasPendingSecretRequest(thread.secretRequests ?? []) ||
    hasPendingSettingsChange(thread.settingsRequests ?? []) ||
    awaitingInvite(thread.agentRequests) !== undefined
  );
}

/** How the last attempt at a message chose its account, from the event that asked for it. */
export interface LastAttempt {
  readonly instanceId: ProviderInstanceId;
  readonly sourceInstanceId: ProviderInstanceId;
  readonly accountPick: "send" | "retry" | "return" | null;
  readonly manualHandoffFrom?: ProviderInstanceId | null;
  /** The account the user picked for the message, wherever it went. */
  readonly pickedInstanceId: ProviderInstanceId | null;
  /** Retry requested a change of session, even if it was going back to the original account. */
  readonly retrySwitch: boolean;
  /** A turn started after it. */
  readonly ran: boolean;
}

/** Whether the user picked the account this message was last sent to, so a repeat stays on it. */
export const keepsPickedAccount = Effect.fn("keepsPickedAccount")(function* (
  thread: OrchestrationThread,
  last: LastAttempt | undefined,
) {
  if (
    !last ||
    last.instanceId !== sentAgentModel(thread, null).instanceId ||
    thread.latestTurn?.providerInitiated
  ) {
    return false;
  }
  const owned = ownsSlot(thread, thread.session);
  const elsewhere = thread.session?.providerInstanceId !== last.instanceId;
  // A room or goal keeps the account its session is on.
  if (last.accountPick === "retry") return owned || elsewhere;
  // A Fable pick can fail to start and then leave the switching list. A repeat that didn't name
  // it would run on whichever account is up.
  if (!owned || !elsewhere || last.ran || last.pickedInstanceId !== last.instanceId) return false;
  const snapshot = yield* yield* UsageRouting;
  return (
    snapshot !== null &&
    !("blocked" in snapshot) &&
    !snapshot.accounts.some(({ instanceId }) => instanceId === last.instanceId)
  );
});

/** Where to decide a change of account from again, when no turn has started since. */
function unfinishedMove(
  thread: OrchestrationThread,
  last: LastAttempt | undefined,
  {
    accounts,
    backups,
    providers,
  }: Pick<UsageRoutingSnapshot, "accounts" | "backups" | "providers">,
) {
  if (!last || last.ran || last.instanceId !== sentAgentModel(thread, null).instanceId) {
    return undefined;
  }
  const { pickedInstanceId: picked, sourceInstanceId: left } = last;
  const up = thread.session?.providerInstanceId;
  if (picked !== null && accounts.some(({ instanceId }) => instanceId === picked)) {
    // Once the user's pick has its session up, it is the account the chat is on.
    const listed = [...accounts, ...backups].some(({ instanceId }) => instanceId === left);
    const source = up === picked || !listed ? picked : left;
    // The pick comes first while it can still open the chat's history.
    if ([source, up ?? source].every((id) => sharedHistoryBetween(providers, id, picked))) {
      return { from: picked, source, picked };
    }
  }
  // A failed return names the original account at both ends. The session it failed
  // to leave is still an automatic destination and must prove its Fable allowance.
  const failedReturn = last.retrySwitch && up != null && up !== left;
  return last.accountPick === null && (left !== last.instanceId || failedReturn)
    ? { from: left, source: left, picked: null }
    : undefined;
}

/** Check the exact retry target twice, at selection and just before sending. */
export function checkRetryAccount(
  snapshot: Pick<UsageRoutingSnapshot, "accounts" | "providers" | "nowMs">,
  source: ProviderInstanceId,
  selection: ModelSelection,
  runtimeMode: OrchestrationThread["runtimeMode"],
): ReturnType<typeof selectUsageAccount> | { kind: "unavailable"; reason: "billing" } {
  const target = snapshot.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (target && mayBill(target, selection.model)) return { kind: "unavailable", reason: "billing" };
  if (
    !target ||
    !sharedHistoryBetween(snapshot.providers, source, selection.instanceId) ||
    !availableModel(target, selection, runtimeMode, { requireUsageVerified: false })
  )
    return { kind: "unavailable", reason: "unavailable" };
  // An included account keeps its caps. A manual one needs no opt-in.
  const checked = selectUsageAccount({ ...snapshot, selection, runtimeMode, onlyCurrent: true });
  if (checked.kind === "manual" && mayShareCap(target, snapshot.accounts, snapshot.providers)) {
    return { kind: "unavailable", reason: "duplicate_login" };
  }
  return checked;
}

/**
 * A different account picked after a failure or Stop may run the same message, never a recap.
 * Without a `pick`, the message goes again to the account last picked for it, on
 * the model of `sent`.
 */
export const routePickedRetry = Effect.fn("routePickedRetry")(function* (
  thread: OrchestrationThread,
  commandType: "thread.turn.retry" | "thread.turn.resend",
  message: OrchestrationMessage,
  pick?: RetryAccountPick,
  plan?: SourceProposedPlanReference,
  sent: ModelSelection = sentAgentModel(thread, null),
): Effect.fn.Return<UsageRoute, OrchestrationCommandInvariantError> {
  const session = thread.session;
  // A failed launch can record the attempted pick before the new session ever binds.
  // Resume the actual session, including when the user picks that same destination again.
  const source = session?.providerInstanceId ?? sent.instanceId;
  const move = unsentHandoff(thread);
  const selection = pick ? { ...sent, instanceId: pick.instanceId } : sent;
  const snapshot = yield* yield* UsageRouting;
  if (
    (pick && (!isRetryPickCurrent(pick, session, message.id) || sent.model !== pick.model)) ||
    !ownsSlot(thread, session) ||
    isAgentOrigin(message) ||
    message.trigger !== undefined ||
    (thread.scheduledRun != null &&
      thread.messages.find((entry) => entry.role === "user")?.id === message.id) ||
    thread.latestTurn?.providerInitiated ||
    (move && !move.wentElsewhere) ||
    // Only a change of account has to wait for work the session still holds.
    ((pick || source !== selection.instanceId) && busy(thread, session, undefined, plan)) ||
    !snapshot ||
    "blocked" in snapshot ||
    (source !== sent.instanceId &&
      !sharedHistoryBetween(snapshot.providers, source, sent.instanceId))
  ) {
    return yield* new OrchestrationCommandInvariantError({
      commandType,
      detail:
        "Can't retry on that account. Check the last turn, account limits and any pending work.",
    });
  }
  // The user turned it on for the account the message was sent to, which may never have started.
  const target = snapshot.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (target && selection.instanceId !== sent.instanceId && usesPaidFastMode(target, selection)) {
    return yield* new OrchestrationCommandInvariantError({
      commandType,
      detail:
        "This message used Fast Mode, which spends usage credits. Send it as a new message to use another account.",
    });
  }
  const checked = checkRetryAccount(snapshot, source, selection, thread.runtimeMode);
  if (checked.kind === "unavailable") {
    if (checked.reason === "billing") {
      return yield* new OrchestrationCommandInvariantError({
        commandType,
        detail: "This account may bill per use. Choose a subscription account to retry.",
      });
    }
    const stale = checked.reason === "usage_stale" || checked.hasStaleUsage;
    if (stale && snapshot.onStaleUsage) yield* snapshot.onStaleUsage;
    return yield* new OrchestrationCommandInvariantError({
      commandType,
      detail: stale
        ? "Waiting for a fresh usage reading to check your configured caps. Retry in a moment or choose another account."
        : "Can't retry on that account. Check the account and its limits.",
    });
  }
  return {
    modelSelection: selection,
    // The pick never allowed a recap, so a repeat of it doesn't either.
    switched: !pick || source !== selection.instanceId,
    binding: {
      ...usageBinding(snapshot.providers, source, selection.instanceId),
      accountPick: "retry",
    },
    savesPick: true,
  };
});

/** Respect the source of server-created turns. Implement can send without a composer stamp. */
export const routeUsageSend = Effect.fn("routeUsageSend")(function* (
  thread: OrchestrationThread,
  command: TurnStart,
  draining: boolean,
): Effect.fn.Return<UsageRoute | undefined, OrchestrationCommandInvariantError> {
  const fromAgent = isAgentOrigin(command);
  const from = command.handoffFrom;
  if (from) {
    // Like settledSession in the picker, ignore a stopped backup that never took the turn.
    const move = unsentHandoff(thread);
    const stopped =
      move &&
      move.backup.instanceId === thread.session?.providerInstanceId &&
      move.backup.instanceId !== thread.modelSelection.instanceId;
    const session = stopped ? null : thread.session;
    const bound = session?.providerInstanceId ?? thread.modelSelection.instanceId;
    if (
      isRoomThread(thread) ||
      thread.session?.participantId != null ||
      draining ||
      fromAgent ||
      command.participantId != null ||
      command.scheduledTaskId ||
      command.pullRequestWatchId ||
      command.composer === undefined ||
      command.trigger !== undefined ||
      !command.modelSelection ||
      command.modelSelection.instanceId === bound ||
      from.instanceId !== bound
    ) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "This chat changed. Pick the provider again before sending.",
      });
    }
  }
  // A watch belongs to the account that armed it. Don't move it to a backup.
  if (command.pullRequestWatchId !== undefined) return undefined;
  if (isRoomAccountSwitch(command)) {
    // The normal send fallback would reuse a previous account without a choice.
    if (
      !command.modelSelection ||
      command.fromThread ||
      command.fromOutside ||
      command.scheduledTaskId
    ) {
      return yield* new OrchestrationCommandInvariantError({
        commandType: command.type,
        detail: "Choose a backup account for this agent in the usage limit notice.",
      });
    }
  } else if (command.participantId != null || command.scheduledTaskId) return undefined;
  // Another agent's message runs on the account the chat is set to.
  const pick =
    command.modelSelection ?? (fromAgent ? thread.modelSelection : sentAgentModel(thread, null));
  const move = standingHandoff(thread);
  // The message box shows the backup before it has a message, so one sent to it goes on with the move.
  // Another model there is the user's own pick. So is the backup itself once the chat went on
  // elsewhere. A message without a pick of the user's never reaches the backup unchecked.
  const ownPick = command.modelSelection !== undefined && !fromAgent;
  const continuesMove =
    !from &&
    command.trigger !== "accountSwitch" &&
    (!ownPick || (!move?.wentElsewhere && ownsSlot(thread, thread.session))) &&
    picksBackupOf(move, pick);
  // Other agents' messages otherwise stay on the chat's account. A child's first request is routed.
  if (
    !continuesMove &&
    (command.fromOutside || (command.fromThread && command.fromThread.kind !== "request"))
  )
    return undefined;
  // The sweeper already chose a target. Keep its exclusion list intact and
  // carry the opt-in through to the final usage check before dispatch.
  if (command.trigger === "usageLimitReset") {
    if (!command.modelSelection) return undefined;
    // An unsent switch can have prepared another runtime. Returning to
    // the original account must also prove that runtime shares its history.
    const sent = sentAgentModel(thread, null);
    const previous = sent.instanceId;
    const switched = command.modelSelection.instanceId !== previous;
    const snapshot = yield* yield* UsageRouting;
    const providers = snapshot && "providers" in snapshot ? snapshot.providers : [];
    // An unused backup's session holds none of this chat's history to prove.
    const fromRecap = leavesUnusedBackup(providers, thread, command.modelSelection.instanceId);
    const source =
      !switched && !fromRecap && thread.session?.lastErrorUsageLimit?.retryInstanceId
        ? (thread.session?.providerInstanceId ?? previous)
        : previous;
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
    // Only the user's own list lets a continuation leave the chat's history.
    if (
      switched &&
      snapshot &&
      "providers" in snapshot &&
      listedBackup(snapshot, command.modelSelection) &&
      !sharedHistoryBetween(snapshot.providers, previous, command.modelSelection.instanceId)
    ) {
      return handoffRoute(snapshot, thread, sent, command.modelSelection);
    }
    return {
      modelSelection: command.modelSelection,
      switched,
      binding: {
        ...usageBinding(providers, source, command.modelSelection.instanceId),
        ...(!switched && source !== previous ? { accountPick: "return" as const } : {}),
      },
      ...(fromRecap ? { fromRecap } : {}),
    };
  }
  const route =
    move && continuesMove
      ? {
          ...(yield* routeHandoffRetry(thread, { ...move, backup: pick }, command.type, command)),
          switched: true,
          leaves: move.leaves,
        }
      : yield* routeUsageSelection(thread, pick, command.type, command);
  // A queued message may have just superseded a starting continuation.
  // Direct starts must never replace an active account under a running turn.
  const state = thread.session?.status;
  if ((route?.binding || from) && (state === "running" || (state === "starting" && !draining))) {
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
  sourceProposedPlan?: SourceProposedPlanReference,
  /** A retry or resend keeps the original sender and the last routing decision. */
  repeat?: {
    readonly message: OrchestrationMessage;
    readonly lastAttempt: LastAttempt | undefined;
    readonly pickedModel: ModelSelection | undefined;
  },
): Effect.fn.Return<UsageRoute | undefined, OrchestrationCommandInvariantError> {
  const thread = "session" in subject ? subject : undefined;
  const last = repeat?.lastAttempt;
  // A direct handoff binds both ends to the user's pick. Only the same
  // undelivered message can repeat it, and only until a turn starts.
  const repeatPick =
    thread &&
    (commandType === "thread.turn.retry" || commandType === "thread.turn.resend") &&
    last?.manualHandoffFrom != null &&
    !last.ran &&
    last.sourceInstanceId === selection.instanceId &&
    last.instanceId === selection.instanceId &&
    sentAgentModel(thread, null).instanceId === selection.instanceId;
  const handoffFrom =
    start?.handoffFrom?.instanceId ?? (repeatPick ? last.manualHandoffFrom : null);
  const directPick = handoffFrom != null;
  const manualChoice = start?.trigger === "accountSwitch" || directPick;
  // Direct choices still need a cap check when a goal precludes automatic switching.
  const roomChoice = isRoomAccountSwitch(start);
  if (thread && !roomChoice && !directPick && isRoomThread(thread)) return undefined;
  const snapshot = yield* yield* UsageRouting;
  const refuse = (detail: string, isUsageRefusal = true) =>
    new OrchestrationCommandInvariantError({
      commandType,
      detail,
      ...(isUsageRefusal ? { refusal: "usage_routing" as const } : {}),
    });
  // A send without an explicit model can use the saved account rather than the last
  // one sent. Check the account this decision will actually request.
  const checkedManual = Effect.fnUntraced(function* (route?: UsageRoute) {
    const message = "session" in subject ? (start ?? repeat?.message) : subject;
    const target =
      route?.modelSelection ??
      start?.modelSelection ??
      repeat?.pickedModel ??
      thread?.modelSelection ??
      selection;
    if (
      !message ||
      turnMessageOrigin({ message }) !== "person" ||
      !snapshot ||
      !("providers" in snapshot)
    ) {
      return route;
    }
    const block = blockedBySharedCap(target, snapshot);
    if (block === "usage_stale") {
      if (snapshot.onStaleUsage) yield* snapshot.onStaleUsage;
      return yield* refuse(
        "Waiting for a fresh usage reading to check your configured caps. Retry in a moment or choose another account.",
      );
    }
    if (block) {
      return yield* refuse(
        "Another entry for the same login has a usage cap. Check Usage or choose another login.",
      );
    }
    return route;
  });
  if (thread && !roomChoice && !directPick && !ownsSlot(thread, thread.session)) {
    return yield* checkedManual();
  }
  if (
    repeatPick &&
    thread?.session?.providerInstanceId != null &&
    thread.session.providerInstanceId !== handoffFrom &&
    thread.session.providerInstanceId !== selection.instanceId
  ) {
    return yield* refuse(
      "Check the selected account and pick the provider again before sending.",
      false,
    );
  }
  if (roomChoice && thread && start) {
    const session = thread.session;
    const saved = activeParticipants(thread).find(
      (agent) => agent.id === start.participantId,
    )?.modelSelection;
    // Another client can resume work or change this agent while the notice is open.
    if (
      !session ||
      session.participantId !== start.participantId ||
      !session.lastErrorUsageLimit ||
      session.lastErrorDismissedAt ||
      session.status === "starting" ||
      session.status === "running" ||
      hasBackgroundWork(session, "any") ||
      thread.messages.some((message) => message.id === start.message.messageId) ||
      !saved ||
      saved.instanceId === selection.instanceId ||
      (session.providerInstanceId && session.providerInstanceId !== saved.instanceId) ||
      saved.model !== selection.model ||
      !sameProviderOptionSelections(saved.options, selection.options)
    ) {
      return yield* refuse(
        "This agent or its usage limit has changed. Check the current account and try again.",
        false,
      );
    }
    // Never save a stale shortcut as a handoff to a separate conversation.
    if (!snapshot || "blocked" in snapshot) {
      return yield* refuse("Couldn't check the accounts. Check your settings and retry.");
    }
    const source = snapshot.providers.find((p) => p.instanceId === saved.instanceId);
    const target = snapshot.providers.find((p) => p.instanceId === selection.instanceId);
    if (!target || !sharesUsageHistory(source, target)) {
      return yield* refuse(
        "The accounts no longer share this conversation. Choose an account before continuing.",
        false,
      );
    }
    if (!compatibleUsageModel(target, selection, thread.runtimeMode)) {
      return yield* refuse("This account cannot run the selected model and settings.", false);
    }
  }
  const restoring =
    commandType === "thread.continue-at-reset.fire" &&
    thread?.session?.lastErrorUsageLimit?.retryInstanceId !== undefined;
  const prepared = thread?.session?.providerInstanceId;
  const returning = restoring && !!prepared && prepared !== selection.instanceId;
  const lists =
    snapshot && !("blocked" in snapshot) ? snapshot : { accounts: [], backups: [], providers: [] };
  // A backup can be up before the message that moves the chat there. A new message replaces that one.
  const stillLeaving =
    !!thread && leavesUnusedBackup(lists.providers, thread, selection.instanceId);
  // A resend repeats a message the provider already had, so its move is over.
  const unfinished =
    thread && commandType === "thread.turn.retry" ? unfinishedMove(thread, last, lists) : undefined;
  // A chat that left a login which is only a backup can also go back to it.
  // A refused Fable move still owes proof of its plan, so it is decided again from where it began.
  const reached = lists.providers.find((entry) => entry.instanceId === selection.instanceId);
  const fable = reached !== undefined && isClaudeFable(reached, selection);
  // Fast Mode spends usage credits. Switching never moves it, so its account is the user's pick.
  const fast = reached !== undefined && usesPaidFastMode(reached, selection);
  const move =
    fable && (!fast || unfinished?.from === selection.instanceId) ? unfinished : undefined;
  // From the user's pick, switching never chooses a login that is only a backup.
  const pool =
    returning || (move && !move.picked)
      ? usagePool(lists, selection.instanceId, ...(move ? [move.from] : []))
      : lists.accounts;
  // Once the user takes that account out of the pool, the one the chat moved to is their choice.
  const again = pool.some(({ instanceId }) => instanceId === move?.from) ? move : undefined;
  // An unused backup holds no conversation to come back from, so it needn't be on a list.
  if (
    returning &&
    !stillLeaving &&
    ![prepared, selection.instanceId].every((login) =>
      pool.some(({ instanceId }) => instanceId === login),
    )
  ) {
    return yield* refuse(
      "Check the selected accounts before returning to the previous conversation.",
    );
  }
  // A manual switch changes sentModels while the saved selection can
  // still point at a capped account. Never fall back to that draft.
  const session = thread?.session ?? null;
  // A Retry names the account the user sent the message to. The chat can still be on another one,
  // or be saved with it. An account that switching chose isn't theirs to go back to.
  const namesPick =
    commandType === "thread.turn.retry" &&
    thread?.sentModels?.[roomAgentKey(null)] !== undefined &&
    (last === undefined || last.accountPick === "send") &&
    session?.providerInstanceId != null &&
    [session.providerInstanceId, thread.modelSelection.instanceId].some(
      (id) => id !== selection.instanceId,
    );
  const manual = (draftInPool: boolean) =>
    repeatPick ||
    restoring ||
    namesPick ||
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
      ? attemptedLogins(snapshot, thread, selection.instanceId)
      : undefined;
  const excluded = prior?.filter((id) => id !== selection.instanceId);
  const selected = selectUsageAccount({
    ...snapshot,
    accounts: pool,
    selection: again ? { ...selection, instanceId: again.from } : selection,
    runtimeMode: subject.runtimeMode,
    onlyCurrent: manualChoice || !thread || prior === null,
    ...(excluded ? { excluded } : {}),
  });
  if (selected.kind === "manual") {
    const route = manual(
      !!thread &&
        snapshot.accounts.some(({ instanceId }) => instanceId === thread.modelSelection.instanceId),
    );
    return yield* checkedManual(route);
  }
  // A draft can still name A after this conversation moved to B. Staying on
  // the currently bound account is not a switch and must not hit the busy gate.
  const bound =
    session?.providerInstanceId ??
    (thread ? sentAgentModel(thread, null).instanceId : selection.instanceId);
  const changedBinding = !!thread?.messages.length && bound !== selection.instanceId;
  const boundEnrolled = snapshot.accounts.some((account) => account.instanceId === bound);
  const canStay = () =>
    boundEnrolled &&
    (!fast || bound === selection.instanceId) &&
    selectUsageAccount({
      ...snapshot,
      selection: { ...selection, instanceId: bound },
      runtimeMode: subject.runtimeMode,
      onlyCurrent: true,
      ...(prior ? { excluded: prior.filter((id) => id !== bound) } : {}),
    }).kind === "selected";
  const unused = thread && unusedBackup(thread);
  // While that move is under way, the message goes wherever the move would, without asking for a retry.
  // One that failed leaves the session "ready", and its message is checked like any other.
  const underWay =
    stillLeaving && session?.status === "starting" && preparingHandoff(thread) !== undefined;
  const cannotSwitchYet =
    "That account is unavailable or the thread cannot change accounts yet. Check Usage and finish any pending work.";
  if (selected.kind === "unavailable") {
    // Leave the provider only for a send or a wait that is due, and only once
    // no account here has room. A pick of another provider stays the user's own.
    const waitDue = commandType === "thread.continue-at-reset.fire";
    // A wait belongs to the chain that hit the limit, which uses each login once.
    const used =
      thread && waitDue ? attemptedLogins(snapshot, thread, selection.instanceId) : prior;
    const backup =
      thread &&
      !manualChoice &&
      !restoring &&
      !hasOpenGoal(thread) &&
      used !== null &&
      (start !== undefined || waitDue) &&
      // A session on another account than the pick has to be on a listed one, which counts below.
      (!changedBinding ||
        stillLeaving ||
        (boundEnrolled && sharedHistoryBetween(snapshot.providers, bound, selection.instanceId))) &&
      (underWay ||
        usageExhausted({
          ...snapshot,
          selection,
          runtimeMode: subject.runtimeMode,
          ...(excluded ? { excluded } : {}),
        }))
        ? selectUsageBackup({
            ...snapshot,
            current: selection.instanceId,
            runtimeMode: subject.runtimeMode,
            withPicture: movesPicture(
              thread,
              start,
              pickedWaiting(thread).filter((queued) =>
                goesAlong(snapshot, selection.instanceId, queued),
              ),
            ),
            ...(used ? { excluded: used } : {}),
          })
        : null;
    if (thread && backup) {
      if (busy(thread, session, start, sourceProposedPlan)) return yield* refuse(cannotSwitchYet);
      // An account here that is still starting may have room. Waits and restarts gave it time already.
      if (
        start &&
        start.trigger === undefined &&
        !underWay &&
        awaitingUsageProbe(selection.instanceId, snapshot.accounts, snapshot.providers)
      ) {
        return yield* refuse(
          "An account that could take this message is still starting. Retry in a moment or choose another account.",
        );
      }
      return handoffRoute(snapshot, thread, selection, backup);
    }
    if ((selected.reason === "usage_stale" || selected.hasStaleUsage) && snapshot.onStaleUsage) {
      yield* snapshot.onStaleUsage;
    }
    if (selected.hasUnconfirmedFable) {
      return yield* refuse(
        "Couldn't confirm a weekly Fable allowance on another account. Check Usage or choose an account or model.",
      );
    }
    if (selected.reason === "usage_stale") {
      return yield* refuse(
        "Waiting for a fresh usage reading to check your configured caps. Retry in a moment or choose another account.",
      );
    }
    if (selected.reason === "duplicate_login") {
      return yield* refuse(
        "Two selected accounts use the same login. Remove one in Settings -> Threads -> Switch accounts automatically.",
        false,
      );
    }
    if (selected.reason === "cap_reached") {
      const capLabel = selected.capPercent !== undefined ? ` (${selected.capPercent}%)` : "";
      return yield* refuse(
        `Your selected accounts reached their configured usage cap${capLabel}. Choose another account or adjust caps in Settings.`,
      );
    }
    return yield* refuse(
      "No compatible account is available below its limits. Check Usage or choose another account.",
    );
  }
  if (thread && again) {
    const { picked, source } = again;
    // Naming the account the chat was on has the check before sending ask for that proof again,
    // even when the move's own session is up. Going back needs none, and nor does the user's pick.
    let instanceId = selected.instanceId;
    if (instanceId !== bound && busy(thread, session, start, sourceProposedPlan)) {
      // A busy chat can only stay, and never on an account that still owes that proof.
      if (!picked || bound !== source || !canStay()) {
        return yield* refuse(cannotSwitchYet);
      }
      instanceId = bound;
    }
    return {
      modelSelection: { ...selection, instanceId },
      switched: instanceId !== bound || instanceId !== source,
      binding: {
        ...usageBinding(snapshot.providers, source, instanceId),
        ...(picked === instanceId ? { accountPick: "send" as const } : {}),
        ...(picked ? { pickedInstanceId: picked } : {}),
      },
      // The user's pick stays saved. An account that switching chose doesn't, once it failed.
      ...(thread.modelSelection.instanceId !== picked ? { savesPick: true as const } : {}),
    };
  }
  // Going on with another provider is the user's pick too. Retry repeats it until a turn starts.
  const leftFrom =
    handoffFrom ??
    (thread &&
    manualChoice &&
    changedBinding &&
    !sharedHistoryBetween(snapshot.providers, bound, selection.instanceId)
      ? bound
      : null);
  const unchangedFor = (instanceId: ProviderInstanceId, pickedInstanceId?: ProviderInstanceId) => ({
    modelSelection: { ...selection, instanceId },
    switched: false,
    binding: {
      ...usageBinding(snapshot.providers, instanceId, instanceId),
      ...(leftFrom ? { manualHandoffFrom: leftFrom } : {}),
      ...(pickedInstanceId ? { pickedInstanceId } : {}),
    },
  });
  // Only the newly permitted move needs this gate. Leave existing manual
  // sends (including plan feedback with switching off or a backup) alone.
  if (
    thread &&
    directPick &&
    changedBinding &&
    !unused &&
    ownsSlot(thread, session) &&
    needsDirectHandoff({ ...snapshot, current: bound, selection, runtimeMode: subject.runtimeMode })
  ) {
    if (start?.handoffFrom && start.handoffFrom.turnId !== (thread.latestTurn?.turnId ?? null)) {
      return yield* refuse("This chat changed. Pick the provider again before sending.", false);
    }
    const planFeedback = (start?.interactionMode ?? thread.interactionMode) === "plan";
    if (busy(thread, session, start, sourceProposedPlan, planFeedback))
      return yield* refuse(cannotSwitchYet, false);
  }
  if (!thread || manualChoice) return unchangedFor(selection.instanceId);
  // The backup's session holds nothing yet, so any account here starts from a recap.
  // So does one that shares the backup's own history.
  if (
    stillLeaving ||
    (unused && sharedHistoryBetween(snapshot.providers, bound, selection.instanceId))
  ) {
    return unchangedFor(selected.instanceId);
  }
  // Implement sends the user's pick too, but its words aren't the user's own.
  const pickedOnSend =
    (start?.composer !== undefined || start?.sourceProposedPlan !== undefined) &&
    !start.trigger &&
    start.modelSelection?.instanceId === selection.instanceId;
  // Retry still needs the Fable pick if the message stays here and never starts a turn.
  const heldPick =
    fable && pickedOnSend && bound !== selection.instanceId ? selection.instanceId : undefined;
  if (selected.instanceId === bound && (bound === selection.instanceId || boundEnrolled)) {
    return unchangedFor(bound, heldPick);
  }
  if (selected.instanceId === selection.instanceId && (!changedBinding || !boundEnrolled)) {
    return unchangedFor(selection.instanceId);
  }
  // A manual choice of a different provider or history must go through its
  // own handoff. Never turn that consent into a handoff to a third account.
  if (changedBinding) {
    const sameHistory = sharedHistoryBetween(snapshot.providers, bound, selection.instanceId);
    if (!sameHistory || !boundEnrolled) {
      // With backups listed, the user's own pick goes to exactly that account.
      // So does a Retry of a move that failed before the new provider started.
      // The pool can route the next message.
      const asPicked = start
        ? start.trigger === undefined
        : commandType === "thread.turn.retry" || commandType === "thread.turn.resend";
      const goesAsPicked =
        !sameHistory && (snapshot.backups.length > 0 || unused !== undefined) && asPicked;
      if (
        goesAsPicked &&
        selectUsageAccount({
          ...snapshot,
          selection,
          runtimeMode: subject.runtimeMode,
          onlyCurrent: true,
        }).kind === "selected"
      ) {
        return unchangedFor(selection.instanceId);
      }
      return yield* refuse(
        pickedOnSend && start?.composer !== undefined && !sameHistory && !goesAsPicked
          ? "Choose an account with the same history, or pick the new provider again in the message box before sending."
          : "Choose an account with the same history or finish the handoff manually outside automatic switching.",
        // That pick only lacks room, so a waiting message is tried again later.
        goesAsPicked,
      );
    }
  }
  if (busy(thread, session, start, sourceProposedPlan)) {
    // If the thread is too busy to switch accounts (for example, background work
    // or an open approval), stay on the bound account when it is still eligible
    // rather than blocking the user's send.
    if (
      thread.messages.length > 0 &&
      commandType !== "thread.continue-at-reset.fire" &&
      canStay()
    ) {
      return unchangedFor(bound, heldPick);
    }
    return yield* refuse(cannotSwitchYet);
  }
  // A retry can repeat a direct pick or an automatic move that never finished starting.
  // Only a direct pick may use a login without proof of included Fable usage.
  const repeating = commandType === "thread.turn.retry" || commandType === "thread.turn.resend";
  const stamp = repeating ? steeringMessages(thread).at(-1)?.agentModels?.primary : undefined;
  const direct =
    fast ||
    (repeating
      ? thread.modelSelection.instanceId === selection.instanceId &&
        !(stamp?.automaticSwitchFrom && stamp.modelSelection.instanceId === selection.instanceId)
      : pickedOnSend);
  return {
    modelSelection: { ...selection, instanceId: selected.instanceId },
    switched: true,
    binding: {
      ...usageBinding(
        snapshot.providers,
        changedBinding ? bound : selection.instanceId,
        selected.instanceId,
      ),
      ...(direct && selected.instanceId === selection.instanceId
        ? { accountPick: "send" as const }
        : {}),
      // A repeat can only guess whose choice the account was, so it names no pick.
      ...(fable && direct && !repeating ? { pickedInstanceId: selection.instanceId } : {}),
    },
  };
});

/** The original turn and each automatic continuation can use an account only once, by any entry for it. */
export function attemptedLogins(
  { providers }: Pick<UsageRoutingSnapshot, "providers">,
  thread: OrchestrationThread,
  current: ProviderInstanceId,
) {
  const used = new Set([current]);
  const everyEntry = () => usedLogins({ providers, current, excluded: [...used] });
  /** The login that ran the message being read. */
  let ran = current;
  let switched = false;
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const message = thread.messages[i]!;
    if (
      message.role !== "user" ||
      message.notSent === true ||
      isTurnAside(message) ||
      message.turnId !== null
    ) {
      continue;
    }
    // One a move brought names accounts of the computer it left.
    if (message.imported === true) return everyEntry();
    const stamp = message.agentModels?.[roomAgentKey(null)];
    // A move that was called off names a backup the message never ran on.
    const calledOff = stamp?.automaticSwitchFromModel?.instanceId === ran;
    const instanceId = calledOff ? ran : stamp?.modelSelection.instanceId;
    if (!instanceId && switched) return null;
    if (instanceId) used.add(instanceId);
    if (message.trigger === "serverRestart") continue;
    // Proactive pre-send switches have trigger === undefined; they do not belong to a limit chain.
    if (!stamp?.automaticSwitchFrom || message.trigger === undefined) return everyEntry();
    // Retry and Resend keep the original message's stamp. A continuation
    // records which account actually reached the limit on that attempt.
    used.add(stamp.automaticSwitchFrom);
    ran = stamp.automaticSwitchFrom;
    switched = true;
  }
  return switched ? null : everyEntry();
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
  const prepared = session.providerInstanceId;
  let poolHasHistory = true;
  if (prepared !== selection.instanceId) {
    // Allow retrying after an unsent switch bound another runtime and rolled back.
    if (session.lastErrorUsageLimit?.retryInstanceId !== selection.instanceId) return null;
    // An unsent handoff already closed the old conversation. Only a backup can go on.
    poolHasHistory =
      sharedHistoryBetween(snapshot.providers, prepared, selection.instanceId) &&
      snapshot.accounts.some(({ instanceId }) => instanceId === prepared);
  }
  const excluded = attemptedLogins(snapshot, thread, selection.instanceId);
  if (!excluded) return null;
  if (poolHasHistory) {
    const selected = selectUsageAccount({
      ...snapshot,
      accounts: usagePool(snapshot, selection.instanceId),
      selection,
      excluded,
      runtimeMode: thread.runtimeMode,
    });
    if (selected.kind === "unavailable" && selected.hasStaleUsage && snapshot.onStaleUsage) {
      yield* snapshot.onStaleUsage;
    }
    if (selected.kind === "selected") {
      return { ...selection, instanceId: selected.instanceId };
    }
  }
  if (hasOpenGoal(thread)) return null;
  // Nobody is there to retry, so an old reading does not hold up a listed backup.
  return selectUsageBackup({
    ...snapshot,
    current: selection.instanceId,
    excluded,
    runtimeMode: thread.runtimeMode,
    withPicture: answersPicture(thread),
  });
});
