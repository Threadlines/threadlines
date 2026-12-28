import {
  type MessageId,
  type MessageTrigger,
  type OrchestrationMessage,
  type OrchestrationSession,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import {
  activeParticipants,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";

/**
 * Turns Threadlines starts by itself so an agent picks up work something
 * outside it stopped: a usage limit ("Continue at reset", decider.ts) or a
 * server restart (`thread.restart.continue`).
 */

/** What the agent reads when a restart cut its turn off, sent as a user message. */
export const RESTART_CONTINUE_MESSAGE =
  "Threadlines restarted while you were working, so your last turn stopped partway. Continue where you left off. Something you started may have finished or may still be running. Check before you repeat anything that changes files or state. If you can't tell, say so instead of repeating it.";

/**
 * The same, naming what the shutdown stopped (`workStoppedByShutdown`). With
 * nothing named (a crash, or an agent that doesn't say) it is the general text.
 */
export function restartContinueMessage(stoppedWork: ReadonlyArray<string> = []): string {
  if (stoppedWork.length === 0) return RESTART_CONTINUE_MESSAGE;
  return [
    "Threadlines restarted while you were working, so your last turn stopped partway. Continue where you left off.",
    `${stoppedWork.length === 1 ? "This" : "These"} hadn't finished before the restart:\n${stoppedWork.map((work) => `- ${work}`).join("\n")}`,
    "Anything else you started may have finished or may still be running. Check before you repeat anything that changes files or state. If you can't tell, say so instead of repeating it.",
  ].join("\n\n");
}

/**
 * The same for a scheduled task's run that may not have reached its agent yet:
 * the task again, since nobody is there to send it.
 */
export function restartedTaskMessage(task: string): string {
  return `Threadlines restarted while this scheduled task was starting, so it may not have reached you. Do it now. If you had already started, continue where you left off, and check before you repeat anything that changes files or state.\n\n${task}`;
}

const STOPPED_WORK_MAX_ITEMS = 8;
const STOPPED_WORK_MAX_CHARS = 200;

/**
 * The start of a tool call's id when a script Claude wrote made the call (Code
 * Mode). Those often never record an end, so one left open may have finished.
 */
const SCRIPTED_CALL_ID_PREFIX = "toolu_cc_";

/**
 * What a clean shutdown caught unfinished in the turn it cut off: background
 * tasks that ended `stopped` and tool calls that ended `failed` once it began
 * (`stoppingSince`), and calls of the turn with no recorded end at all, which
 * is what most agents leave. Each item is a Markdown code span of the command,
 * or of the tool's own words.
 */
export function workStoppedByShutdown(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  cut: {
    readonly stoppingSince: string;
    readonly turnId: TurnId;
    readonly participantId: ThreadParticipantId | null;
  },
): ReadonlyArray<string> {
  const since = Date.parse(cut.stoppingSince);
  if (Number.isNaN(since)) return [];
  const byCall = new Map<string, string>();
  const open = new Map<string, string>();
  for (const activity of activities) {
    if (activity.sideTurnId !== undefined) continue;
    // In a room, another agent's background work was not this one's.
    if ((activity.participantId ?? null) !== cut.participantId) continue;
    const payload =
      activity.payload !== null && typeof activity.payload === "object"
        ? (activity.payload as Readonly<Record<string, unknown>>)
        : {};
    const isTask = activity.kind === "task.completed";
    // A background command records both its task and its call.
    const callId = isTask ? payload.toolUseId : payload.toolCallId;
    if (activity.kind === "tool.started" || activity.kind === "tool.updated") {
      if (
        activity.turnId === cut.turnId &&
        typeof callId === "string" &&
        !callId.startsWith(SCRIPTED_CALL_ID_PREFIX) &&
        !isUnwrittenCall(payload)
      ) {
        const words = stoppedWorkWords(payload);
        if (words !== undefined) open.set(callId, words);
      }
      continue;
    }
    if (!isTask && activity.kind !== "tool.completed") continue;
    if (typeof callId === "string") open.delete(callId);
    if (Date.parse(activity.createdAt) < since) continue;
    if (payload.status !== (isTask ? "stopped" : "failed")) continue;
    const words = stoppedWorkWords(payload);
    if (words !== undefined) byCall.set(typeof callId === "string" ? callId : activity.id, words);
  }
  const named = [...new Set([...byCall.values(), ...open.values()])];
  return named.length <= STOPPED_WORK_MAX_ITEMS
    ? named
    : [
        ...named.slice(0, STOPPED_WORK_MAX_ITEMS),
        `and ${named.length - STOPPED_WORK_MAX_ITEMS} more`,
      ];
}

/** A call Claude was still writing when it was cut off: it has only the tool's name. */
function isUnwrittenCall(payload: Readonly<Record<string, unknown>>): boolean {
  const data = payload.data as Readonly<Record<string, unknown>> | null | undefined;
  return typeof data?.toolName === "string" && payload.detail === data.toolName;
}

function stoppedWorkWords(payload: Readonly<Record<string, unknown>>): string | undefined {
  const words = [payload.detail, payload.title].find(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  if (words === undefined) return undefined;
  const line = words.replace(/\s+/gu, " ").trim();
  return codeSpan(
    line.length > STOPPED_WORK_MAX_CHARS ? `${line.slice(0, STOPPED_WORK_MAX_CHARS)}...` : line,
  );
}

/** A Markdown code span of `text`, whatever backticks it has. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  if (longest === 0) return `\`${text}\``;
  const fence = "`".repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

/** A restart that cuts off this many restart continues in a row, each newer than the window, ends the chain. */
export const RESTART_CONTINUE_CHAIN_LIMIT = 3;
export const RESTART_CONTINUE_CHAIN_WINDOW_MS = 5 * 60 * 1000;

const RESTART_STOPPED_DETAIL =
  "Threadlines restarted while this turn was in progress, so its agent session is gone. Send a message to continue.";
const RESTART_LOOP_DETAIL =
  "Threadlines restarted again each time this turn picked back up, so it stopped trying. Send a message to continue.";

/**
 * The user message the session's latest turn started with: the newest one
 * addressed to the agent holding the slot. A request that agent sent another
 * agent meanwhile is addressed to that one.
 */
export function turnStartingMessage(
  thread: OrchestrationThread,
  session: OrchestrationSession,
): OrchestrationMessage | undefined {
  return latestTurnStartFor(thread, sessionSlotParticipantId(session));
}

/**
 * Stands for the turn `messageId` starts while the agent has not named it yet:
 * what a Stop, or a message the user sends meanwhile, is for.
 */
export const startingTurnId = (messageId: MessageId): TurnId =>
  TurnId.make(`starting:${messageId}`);

/** The message the newest turn for `participantId` was asked for with. */
export function latestTurnStartFor(
  thread: OrchestrationThread,
  participantId: ThreadParticipantId | null,
): OrchestrationMessage | undefined {
  return thread.messages.findLast(
    (message) =>
      message.role === "user" &&
      !isTurnAside(message) &&
      (message.participantId ?? null) === participantId,
  );
}

/** The message the newest turn was asked for with, for any agent. One still queued asked for none yet. */
export function newestTurnStart(thread: OrchestrationThread): OrchestrationMessage | undefined {
  const queued = new Set((thread.queuedFollowUps ?? []).map((entry) => entry.messageId));
  return thread.messages.findLast(
    (message) => message.role === "user" && !isTurnAside(message) && !queued.has(message.id),
  );
}

/**
 * Why Threadlines sent the message by itself, when it did so on this computer.
 * One a move brought (`imported`) says it for history only: the reset, account
 * switch, restart or failed check was the other computer's, and nothing here
 * goes on from it.
 */
export function triggerHere(
  message: Pick<OrchestrationMessage, "trigger" | "imported">,
): MessageTrigger | undefined {
  return message.imported === true ? undefined : message.trigger;
}

/**
 * The user asked for this turn: they typed it, moved it to another account,
 * or it is a continue Threadlines sent for a turn they asked for. A scheduled
 * run's, another thread's, an outside agent's or a room agent's message is none
 * of these.
 */
export function userAskedForTurn(message: OrchestrationMessage): boolean {
  const trigger = triggerHere(message);
  return (
    message.composer !== undefined ||
    // An answered question card and Implement carry only the device they came from.
    message.sentFrom !== undefined ||
    trigger === "usageLimitReset" ||
    trigger === "accountSwitch" ||
    trigger === "serverRestart"
  );
}

function isRoomReply(message: OrchestrationMessage): boolean {
  return (
    message.fromAgent !== undefined &&
    message.requestKind === "reply" &&
    message.notSent !== true &&
    message.requestOutcome !== "cancelled"
  );
}

function roomReplyOriginIndex(
  thread: OrchestrationThread,
  reply: OrchestrationMessage,
  fallbackIndex: number,
): number {
  if (reply.requestId !== undefined) {
    const requestIndex = thread.messages.findIndex(
      (entry) =>
        entry.requestId === reply.requestId &&
        entry.requestKind !== undefined &&
        entry.requestKind !== "reply",
    );
    if (requestIndex >= 0) {
      return Math.min(requestIndex, fallbackIndex);
    }
  }
  return fallbackIndex;
}

/**
 * A settled room reply (a hand-off, ask, or review returning control to the
 * agent that made it) has no open request waiting on it. It continues after a
 * restart when the receiving agent is not answering another agent's hand-off
 * and the originating request traces back to a turn the user asked for.
 */
function roomReplyContinuesUserTurn(
  thread: OrchestrationThread,
  reply: OrchestrationMessage,
  participantId: ThreadParticipantId | null,
): boolean {
  if (!isRoomReply(reply)) {
    return false;
  }
  const answeringHandOff = thread.agentRequests.open.some(
    (request) =>
      request.kind === "hand_off" &&
      request.status === "running" &&
      (request.to.participantId ?? null) === participantId,
  );
  if (answeringHandOff) {
    return false;
  }
  const queuedMessageIds = new Set((thread.queuedFollowUps ?? []).map((entry) => entry.messageId));
  const replyIndex = thread.messages.findIndex((entry) => entry.id === reply.id);
  let index =
    roomReplyOriginIndex(thread, reply, replyIndex >= 0 ? replyIndex : thread.messages.length) - 1;
  while (index >= 0) {
    const entry = thread.messages[index]!;
    if (
      entry.role !== "user" ||
      entry.notSent === true ||
      entry.requestOutcome === "cancelled" ||
      isTurnAside(entry) ||
      queuedMessageIds.has(entry.id) ||
      (entry.participantId ?? null) !== participantId
    ) {
      index -= 1;
      continue;
    }
    if (isAutomaticContinue(entry)) {
      index -= 1;
      continue;
    }
    if (isRoomReply(entry)) {
      index = roomReplyOriginIndex(thread, entry, index) - 1;
      continue;
    }
    return (
      entry.fromOutside === undefined &&
      entry.fromThread === undefined &&
      entry.fromAgent === undefined &&
      userAskedForTurn(entry)
    );
  }
  return false;
}

/**
 * A "continue where you left off" Threadlines sent by itself (a usage limit
 * reset, account switch or restart). The user's own message overtakes one still on its way
 * to the agent, which is then marked not sent.
 */
export function isAutomaticContinue(
  message: Pick<OrchestrationMessage, "trigger" | "imported" | "agentModels">,
): boolean {
  const trigger = triggerHere(message);
  return (
    trigger === "usageLimitReset" ||
    trigger === "serverRestart" ||
    (trigger === "accountSwitch" && message.agentModels?.primary?.automaticSwitchFrom !== undefined)
  );
}

/** Whether the message only picks an earlier turn back up, by itself or because the user switched accounts. */
export function continuesEarlierTurn(
  message: Pick<OrchestrationMessage, "trigger" | "imported">,
): boolean {
  const trigger = triggerHere(message);
  // A failed check's retry says what to fix.
  return trigger !== undefined && trigger !== "verificationRetry";
}

/**
 * The continues whose turn `start` begins: its own, and for a restart the one it cut off, with
 * any restarts in between. A message that overtook one of these goes ahead of `start`, or into
 * its turn.
 */
export function continuesTakenOver(
  thread: OrchestrationThread,
  start: OrchestrationMessage,
): ReadonlySet<MessageId> {
  const earlier = turnStartsBefore(thread, start);
  const takenOver = new Set<MessageId>();
  let continued: OrchestrationMessage | undefined = start;
  while (continued !== undefined && isAutomaticContinue(continued)) {
    takenOver.add(continued.id);
    // Only a restart picks up the turn before it. Any other continue stands for itself.
    continued = triggerHere(continued) === "serverRestart" ? earlier.pop() : undefined;
  }
  return takenOver;
}

export type RestartContinueVerdict =
  | { readonly kind: "continue"; readonly participantId: ThreadParticipantId | null }
  | { readonly kind: "note"; readonly detail: string }
  | { readonly kind: "movedOn" };

/**
 * What a restart continue picks back up: the newest message that started a
 * turn before it and is not a restart continue itself.
 */
export function restartedMessage(
  thread: OrchestrationThread,
  startedBy: OrchestrationMessage,
): OrchestrationMessage | undefined {
  if (triggerHere(startedBy) !== "serverRestart") return startedBy;
  return turnStartsBefore(thread, startedBy).findLast(
    (message) => triggerHere(message) !== "serverRestart",
  );
}

/**
 * The message that started a turn, then each one it picks back up after a
 * restart, newest first. A scheduled run is known by one of them.
 */
export function messagesPickedUp(
  thread: OrchestrationThread,
  startedBy: OrchestrationMessage,
): ReadonlyArray<MessageId> {
  const earlier = turnStartsBefore(thread, startedBy);
  const ids: MessageId[] = [];
  let message: OrchestrationMessage | undefined = startedBy;
  while (message !== undefined) {
    ids.push(message.id);
    message = triggerHere(message) === "serverRestart" ? earlier.pop() : undefined;
  }
  return ids;
}

/** The messages that started a turn of the same agent before `start`, oldest first. */
function turnStartsBefore(
  thread: OrchestrationThread,
  start: OrchestrationMessage,
): OrchestrationMessage[] {
  // Messages still in the queue started nothing.
  const queued = queuedMessageIds(thread);
  const before = thread.messages.findIndex((message) => message.id === start.id);
  return thread.messages.slice(0, before).filter(
    (message) =>
      message.role === "user" &&
      !isTurnAside(message) &&
      // Never sent, or taken back: it started nothing either.
      !queued.has(message.id) &&
      message.notSent !== true &&
      message.requestOutcome !== "cancelled" &&
      (message.participantId ?? null) === (start.participantId ?? null),
  );
}

const queuedMessageIds = (thread: OrchestrationThread): ReadonlySet<MessageId> =>
  new Set((thread.queuedFollowUps ?? []).map((entry) => entry.messageId));

/**
 * Whether a restart continues the turn `startedBy` started. The user asked
 * for it, a settled room reply continued one they asked for, or another thread
 * on this computer did: a parent's request it still waits on
 * (`answersOpenRequest`), or a report from one of its own threads. A lead
 * chat's pass, a linked computer's request and an outside agent's message are
 * none of these. A scheduled run's message says nothing of it, so the caller
 * does (`scheduledRun`).
 */
function continuesAfterRestart(
  thread: OrchestrationThread,
  startedBy: OrchestrationMessage,
  participantId: ThreadParticipantId | null,
  answersOpenRequest: boolean,
): boolean {
  const original = restartedMessage(thread, startedBy);
  const from = original?.fromThread;
  if (
    original !== undefined &&
    from !== undefined &&
    from.ceiling === undefined &&
    original.imported !== true &&
    triggerHere(original) === undefined
  ) {
    return from.kind === "request" ? answersOpenRequest : (thread.remoteOrigin ?? null) === null;
  }
  return (
    userAskedForTurn(startedBy) || roomReplyContinuesUserTurn(thread, startedBy, participantId)
  );
}

/**
 * What to do with a turn the previous server process was running when it
 * stopped. Continue it when the setting is on, the turn had reached its agent
 * (or was itself a restart continue still on its way, or a scheduled run's,
 * which is sent again), it is a scheduled run's or someone here waits on it
 * (`continuesAfterRestart`), nothing in it waits on the user, the user has
 * not stopped it, and restarts have not cut off its continues `RESTART_CONTINUE_CHAIN_LIMIT` times within the window. Otherwise
 * the thread gets the note that the restart stopped it.
 * `movedOn`: a turn started (or failed to) since the restart left the session
 * interrupted, which startup's reaper may since have marked stopped; the user
 * already sent something, so neither applies.
 */
export function restartContinueVerdict(
  thread: OrchestrationThread,
  input: {
    readonly turnStarted: boolean;
    /** The agent that was working: startup's reaper may since have cleared it from the session. */
    readonly participantId: ThreadParticipantId | null;
    /** The turn cut off, when its agent had taken it. */
    readonly turnId?: TurnId | null | undefined;
    /** Its parent still waits on the request the cut turn was answering. */
    readonly answersOpenRequest?: boolean | undefined;
    /** It is the turn of a scheduled task's run still waiting for its end. */
    readonly scheduledRun?: boolean | undefined;
    /** The thread's Stop count at the cut (`agentRequests.chainEpoch`), when known. */
    readonly chainEpoch?: number | undefined;
    /** An approval or a question was open when the server stopped. */
    readonly waitingOnUser: boolean;
    readonly settingOn: boolean;
    readonly now: string;
    /**
     * The message the cut turn was started with, when known: null for a turn
     * the provider started. A continue is judged by that turn, never by the
     * newest message.
     */
    readonly turnMessageId?: MessageId | null | undefined;
  },
): RestartContinueVerdict {
  const stopped = { kind: "note", detail: RESTART_STOPPED_DETAIL } as const;
  const session = thread.session;
  if (session === null || (session.status !== "interrupted" && session.status !== "stopped")) {
    return { kind: "movedOn" };
  }
  const startedBy =
    input.turnMessageId === undefined
      ? latestTurnStartFor(thread, input.participantId)
      : input.turnMessageId === null
        ? undefined
        : thread.messages.find((message) => message.id === input.turnMessageId);
  const stoppedByUser =
    (input.turnId != null && session.stopRequestedTurnId === input.turnId) ||
    // Stopped while a continue was still on its way to the agent.
    (startedBy !== undefined && session.stopRequestedTurnId === startingTurnId(startedBy.id)) ||
    (input.chainEpoch !== undefined && input.chainEpoch !== thread.agentRequests.chainEpoch);
  if (
    !input.settingOn ||
    stoppedByUser ||
    // A continue a second restart caught on its way never reached its agent.
    !(
      input.turnStarted ||
      input.scheduledRun === true ||
      (startedBy !== undefined && triggerHere(startedBy) === "serverRestart")
    ) ||
    thread.archivedAt !== null ||
    (thread.move ?? null) !== null ||
    // A goal runs its own turns; resuming its session can take it up again.
    thread.goal?.status === "active" ||
    input.waitingOnUser
  ) {
    return stopped;
  }
  const participantId = input.participantId;
  if (
    participantId !== null &&
    !activeParticipants(thread).some((entry) => entry.id === participantId)
  ) {
    return stopped;
  }
  if (
    startedBy === undefined ||
    (input.scheduledRun !== true &&
      !continuesAfterRestart(thread, startedBy, participantId, input.answersOpenRequest === true))
  ) {
    return stopped;
  }
  if (restartContinuesInARow(thread, participantId, input.now) >= RESTART_CONTINUE_CHAIN_LIMIT) {
    return { kind: "note", detail: RESTART_LOOP_DETAIL };
  }
  return { kind: "continue", participantId };
}

/** The newest turn starts for `participantId` that are restart continues sent within the window. */
function restartContinuesInARow(
  thread: OrchestrationThread,
  participantId: ThreadParticipantId | null,
  now: string,
): number {
  const since = Date.parse(now) - RESTART_CONTINUE_CHAIN_WINDOW_MS;
  const queued = queuedMessageIds(thread);
  let count = 0;
  for (let index = thread.messages.length - 1; index >= 0; index -= 1) {
    const message = thread.messages[index]!;
    if (
      message.role !== "user" ||
      isTurnAside(message) ||
      queued.has(message.id) ||
      (message.participantId ?? null) !== participantId
    ) {
      continue;
    }
    if (triggerHere(message) !== "serverRestart" || Date.parse(message.createdAt) < since) {
      break;
    }
    count += 1;
  }
  return count;
}
