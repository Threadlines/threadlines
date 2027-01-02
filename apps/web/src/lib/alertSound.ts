/**
 * When the open app plays its alert sound (Settings › Alerts › On this device ›
 * Play a sound). Pure: two readings of every thread in, the sound they call for
 * out. The runtime (components/AlertSoundRuntime.tsx) reads the threads, holds a sound
 * for a moment and asks {@link dueAlertSound} again before it plays, and the
 * player (alertSoundPlayer.ts) makes the sound and keeps other tabs quiet.
 *
 * A sound marks a change seen happen: nothing plays for the threads an app
 * finds when it opens, when a computer connects, or when one reconnects with
 * a fresh snapshot, since that work moved out of sight.
 */
import { hasUnseenCompletion, hasUnseenSessionFailure } from "@threadlines/shared/threadFiling";
import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import { resolveThreadStatusPill, type ThreadStatusPill } from "../components/Sidebar.logic";
import type { SidebarThreadSummary } from "../types";

/** "done" when a turn finishes or fails, "attention" when a thread starts needing the user. */
export type AlertSound = "done" | "attention";

/** What a thread is doing, as far as the sound cares. */
export type AlertSoundPhase = "working" | "needs-you" | "finished" | "failed" | "quiet";

/** The same sidebar label covers questions that do and do not stop the agent. */
type SoundRequest = ThreadStatusPill["label"] | "blocking-input";

export interface AlertSoundThread {
  readonly phase: AlertSoundPhase;
  /** Its newest turn, so a second finished turn reads as new. */
  readonly turnId: string | null;
  /** Capture can be pending even after the session or the final message settles. */
  readonly checking?: boolean;
  /** A finding or error can arrive without changing the request shown on the row. */
  readonly hasResult?: boolean;
  /** The request that needs attention now. */
  readonly request?: SoundRequest | undefined;
  /** A request can remain open underneath another one or a working status. */
  readonly openRequests?: readonly SoundRequest[];
  readonly check?: CheckRequests | undefined;
  /** The earlier unread turn, only while an existing cue for it still applies. */
  readonly retainedTurnId?: string | null | undefined;
  /** A verification can fail after its reply was read, just before the first check. */
  readonly verificationCue?: { turnId: string; seenAt: string | undefined } | undefined;
  /**
   * Filed under Wrapped (a child whose answer went back to its parent, say).
   * The inbox and the Dock let it go, so the sound does too.
   */
  readonly filed: boolean;
  /** Its computer's count of applied shell snapshots when this was read. */
  readonly snapshot: number;
}

/** Every thread the app shows, by scoped thread key. */
export type AlertSoundSnapshot = ReadonlyMap<string, AlertSoundThread>;

const PHASE_BY_STATUS: Record<ThreadStatusPill["label"], AlertSoundPhase> = {
  Working: "working",
  Starting: "working",
  Verifying: "working",
  Answering: "working",
  Waiting: "working",
  "Pending Approval": "needs-you",
  "Awaiting Input": "needs-you",
  "Plan Ready": "needs-you",
  "Goal Blocked": "needs-you",
  "Goal Budget": "needs-you",
  "Goal Stopped": "needs-you",
  "Checks Failed": "failed",
  Failed: "failed",
  Completed: "finished",
  "Checking back": "quiet",
  "Continues at reset": "quiet",
  "Switching accounts": "quiet",
};

/**
 * A thread's phase from the status its row would show, read as if never
 * seen: the sound follows the work, and a thread open in a window nobody is
 * looking at still deserves one. A turn the user stopped is quiet.
 */
export function alertSoundPhaseOf(
  thread: SidebarThreadSummary,
  status = resolveThreadStatusPill({ thread }),
): AlertSoundPhase {
  if (status === null) return "quiet";
  // The row can still show an earlier result. Restoring it makes no new sound.
  if (
    thread.scheduledAttention &&
    (status.label === "Completed" ||
      (status.label === "Checks Failed" && !!thread.scheduledAttention.retainedFailedCheckId) ||
      (status.label === "Failed" && thread.session?.status !== "error"))
  ) {
    return "quiet";
  }
  if (status.label === "Completed") {
    switch (thread.latestTurn?.state) {
      case "interrupted":
        return "quiet";
      case "error":
        return "failed";
      default:
        return "finished";
    }
  }
  return PHASE_BY_STATUS[status.label];
}

/** In sidebar order, including needs hidden by a higher priority status. */
function openSoundRequests(
  thread: SidebarThreadSummary,
  status: ThreadStatusPill | null,
): SoundRequest[] {
  const open: SoundRequest[] = [];
  if (status?.label === "Pending Approval") open.push("Pending Approval");
  if (thread.hasBlockingUserInput) open.push("blocking-input");
  if (thread.hasPendingUserInput) open.push("Awaiting Input");
  if (thread.goalStatus === "blocked") open.push("Goal Blocked");
  if (thread.goalStatus === "budgetLimited") open.push("Goal Budget");
  if (thread.goalEndedByLimit) open.push("Goal Stopped");
  if (thread.interactionMode === "plan" && thread.hasActionableProposedPlan)
    open.push("Plan Ready");
  return open;
}

interface CheckRequests {
  readonly messageId: string;
  /** Still open from dispatch or reconnect, including any behind the top one. */
  readonly earlier: readonly SoundRequest[];
  /** Earlier requests plus any that have already surfaced during this check. */
  readonly known: readonly SoundRequest[];
}

/** A new question can be covered and restored. It stays known without becoming an earlier request. */
function checkRequests(
  messageId: string,
  open: readonly SoundRequest[],
  visible: SoundRequest | undefined,
  previous: AlertSoundThread | undefined,
): CheckRequests {
  if (!previous) return { messageId, earlier: open, known: open };
  const same = previous.check?.messageId === messageId ? previous.check : undefined;
  // Starting a check must not surface a goal hidden by verification or a failure.
  const baseline =
    same?.earlier ?? (previous.phase === "needs-you" ? previous.openRequests : undefined);
  const earlier = open.filter((label) => baseline?.includes(label));
  const known = open.filter(
    (label) => label === visible || (same?.known ?? earlier).includes(label),
  );
  return { messageId, earlier, known };
}

/** Carry forward a held sound only while its original result remains unread. */
export function alertSoundThreadOf(
  thread: SidebarThreadSummary,
  filed: boolean,
  snapshot: number,
  lastVisitedAt: string | undefined,
  previous?: AlertSoundThread,
): AlertSoundThread {
  const attention = thread.scheduledAttention;
  const status = resolveThreadStatusPill({ thread });
  const visible = alertSoundPhaseOf(thread, status);
  const openRequests = openSoundRequests(thread, status);
  const request =
    status?.label === "Awaiting Input" && thread.hasBlockingUserInput
      ? "blocking-input"
      : status?.label;
  const visibleRequest = visible === "needs-you" ? request : undefined;
  const check = attention
    ? checkRequests(
        attention.messageId,
        openRequests,
        visibleRequest,
        previous?.snapshot === snapshot ? previous : undefined,
      )
    : undefined;
  const covered = visible === "working" || visible === "quiet" ? check?.known[0] : undefined;
  const phase = covered ? "needs-you" : visible;
  // A read of the reply predates the newly queued failure. Carry that cue only
  // until a new visit, without changing the reply's read or filing timestamp.
  const priorCue = previous?.snapshot === snapshot ? previous.verificationCue : undefined;
  const failedTurn = attention?.retainedFailedCheckId
    ? attention.previousTurnId
    : !attention && status?.label === "Checks Failed"
      ? thread.latestTurn?.turnId
      : null;
  const verificationCue =
    failedTurn && !attention && previous?.phase !== "failed"
      ? { turnId: failedTurn, seenAt: lastVisitedAt }
      : priorCue && priorCue.turnId === failedTurn && priorCue.seenAt === lastVisitedAt
        ? priorCue
        : undefined;
  const retainDone =
    (phase === "working" ||
      phase === "quiet" ||
      (phase === "failed" && status?.label === "Checks Failed")) &&
    !thread.hasQueuedUserFollowUp &&
    thread.verificationStatus !== "running" &&
    !hasLiveSideTurn(thread) &&
    !thread.hasPendingUserInput &&
    !thread.awaitedChildThreadCount &&
    !thread.session?.awaitedBackgroundTaskCount;
  const retain =
    attention &&
    (phase === "needs-you" || retainDone) &&
    (verificationCue ||
      hasUnseenCompletion(thread, lastVisitedAt) ||
      hasUnseenSessionFailure(thread, lastVisitedAt));
  return {
    phase,
    verificationCue,
    openRequests,
    check,
    request: covered ?? visibleRequest,
    hasResult:
      !attention &&
      (thread.latestTurn?.state === "completed" ||
        thread.latestTurn?.state === "error" ||
        thread.session?.status === "error"),
    checking: attention?.quiet === false && attention.turnId === thread.latestTurn?.turnId,
    // During dispatch the latest turn can still be the old one. It must pass the read check too.
    turnId: attention ? attention.turnId : (thread.latestTurn?.turnId ?? null),
    retainedTurnId: retain ? attention.previousTurnId : undefined,
    filed,
    snapshot,
  };
}

/** The louder of two sounds: needing the user wins over finishing. */
export function strongerAlertSound(left: AlertSound | undefined, right: AlertSound): AlertSound {
  return left === "attention" || right === "attention" ? "attention" : "done";
}

/**
 * A sound one thread's change calls for, with what it was about: the turn it
 * saw and its computer's snapshot count. A cue whose thread moved on to
 * another turn, or whose computer sent a new snapshot, by the time it is due
 * says nothing.
 */
export interface AlertSoundCue {
  readonly sound: AlertSound;
  readonly turnId: string | null;
  readonly snapshot: number;
  /** An approval can close before the scheduled turn's cue is due. */
  readonly request?: SoundRequest | undefined;
  /** A cue from before a check can return only for the request that prompted it. */
  readonly originalRequest?: SoundRequest;
  /** Other requests still waiting in this same burst, in case the top one closes. */
  readonly alsoHeld?: readonly SoundRequest[];
}

/**
 * The sounds the change from `prev` to `next` calls for, by thread key. The
 * first reading (`prev` null), a thread not in `prev`, and a thread whose
 * computer applied a new snapshot in between are only remembered.
 *
 * - attention: the thread now needs the user and didn't before.
 * - done: it failed, or finished a turn it was seen working on (or a newer
 *   turn than the one it last showed). A plan or approval clearing on the same
 *   turn is no news.
 */
export function alertSoundChanges(
  prev: AlertSoundSnapshot | null,
  next: AlertSoundSnapshot,
): Map<string, AlertSoundCue> {
  const cues = new Map<string, AlertSoundCue>();
  if (prev === null) return cues;
  const cue = (threadKey: string, thread: AlertSoundThread, sound: AlertSound) =>
    cues.set(threadKey, {
      sound,
      // Late verification belongs to the unread turn. Another check can
      // replace the current one while the failure's sound is still on hold.
      turnId: sound === "done" ? (thread.retainedTurnId ?? thread.turnId) : thread.turnId,
      snapshot: thread.snapshot,
      ...(sound === "attention" && thread.check ? { request: thread.request } : {}),
      ...(sound === "attention" && !thread.check && thread.request
        ? { originalRequest: thread.request }
        : {}),
    });
  for (const [threadKey, thread] of next) {
    const before = prev.get(threadKey);
    if (before === undefined || before.snapshot !== thread.snapshot) continue;
    if (thread.phase === "needs-you") {
      // A new request can arrive in the first check update. Restoring an older one is silent.
      const newRequest =
        (thread.check !== undefined || before.checking) &&
        before.request !== undefined &&
        before.request !== thread.request;
      if (thread.request && before.check?.known.includes(thread.request)) {
        // News behind the same request deserves a cue. Restoring the request alone does not.
        if (
          before.checking &&
          before.check.earlier.includes(thread.request) &&
          thread.hasResult &&
          thread.turnId === before.turnId &&
          !thread.filed
        ) {
          cue(threadKey, thread, "attention");
        }
        continue;
      }
      if (before.phase !== "needs-you" || newRequest) cue(threadKey, thread, "attention");
      continue;
    }
    if (thread.filed) continue;
    // The check itself can fail while an earlier verification failure is on hold.
    // Give the new error its own turn id even when the phase has not changed.
    if (
      thread.phase === "failed" &&
      (before.phase !== "failed" || (before.check && !thread.check && thread.hasResult))
    ) {
      cue(threadKey, thread, "done");
    } else if (
      thread.phase === "finished" &&
      // A provisional check can show an old result or a late verification error.
      (before.phase === "working" || before.checking || before.turnId !== thread.turnId)
    ) {
      cue(threadKey, thread, "done");
    }
  }
  return cues;
}

/** A thread that starts needing the user waits only for its neighbors in the same burst. */
export const ATTENTION_HOLD_MS = 250;
/**
 * A finished turn waits this long first: work often hands straight on (a
 * queued message, a child's answer going back), and a sound for the gap
 * would be a false alarm. The Dock waits the same.
 */
export const DONE_HOLD_MS = 1_500;

/** A cue waiting until `dueAt` (ms since the epoch). */
export interface QueuedAlertSoundCue extends AlertSoundCue {
  readonly dueAt: number;
  /** A scheduled request can close before it sounds. Keep the earlier turn's cue and deadline. */
  readonly earlierCue?: QueuedAlertSoundCue;
}

/**
 * Adds new cues to the waiting ones. A thread cued again keeps the louder
 * sound and the sooner time, and takes the newer cue's turn and snapshot.
 */
export function queueAlertSoundCues(
  queued: ReadonlyMap<string, QueuedAlertSoundCue>,
  cues: ReadonlyMap<string, AlertSoundCue>,
  now: number,
): Map<string, QueuedAlertSoundCue> {
  const next = new Map(queued);
  for (const [threadKey, cue] of cues) {
    const previous = queued.get(threadKey);
    // A scheduled approval that has closed cannot outrank its replacement result.
    const held = previous?.request && cue.sound === "done" ? undefined : previous;
    // A short-lived approval can cover an unsounded question until just before the deadline.
    const alsoHeld =
      cue.request && held?.request && held.snapshot === cue.snapshot && held.turnId === cue.turnId
        ? [...new Set([held.request, ...(held.alsoHeld ?? [])])]
        : undefined;
    const earlierCue = held?.request ? held.earlierCue : held;
    const dueAt = now + (cue.sound === "attention" ? ATTENTION_HOLD_MS : DONE_HOLD_MS);
    next.set(threadKey, {
      ...cue,
      ...(alsoHeld ? { alsoHeld } : {}),
      ...(cue.request && earlierCue?.snapshot === cue.snapshot ? { earlierCue } : {}),
      sound: strongerAlertSound(held?.sound, cue.sound),
      dueAt: Math.min(held?.dueAt ?? dueAt, dueAt),
    });
  }
  return next;
}

/**
 * Splits the waiting cues into those due at `now` and the rest, and says when
 * to look again (null: nothing waits). A "done" cue also waits for every
 * attention cue still held, so a thread that needs the user a moment after
 * another finished plays the attention sound instead of losing it to the gap
 * after "done". Pass the latest snapshot when draining the queue so a
 * withdrawn request can give way to an earlier cue. Scheduling alone
 * needs only the deadlines.
 */
export function takeDueAlertSoundCues(
  queued: ReadonlyMap<string, QueuedAlertSoundCue>,
  now: number,
  latest?: AlertSoundSnapshot,
): {
  readonly due: Map<string, AlertSoundCue>;
  readonly waiting: Map<string, QueuedAlertSoundCue>;
  readonly nextAt: number | null;
} {
  let lastAttentionAt = Number.NEGATIVE_INFINITY;
  for (const cue of queued.values()) {
    if (cue.sound === "attention") lastAttentionAt = Math.max(lastAttentionAt, cue.dueAt);
  }
  const due = new Map<string, AlertSoundCue>();
  const waiting = new Map<string, QueuedAlertSoundCue>();
  let nextAt: number | null = null;
  for (const [threadKey, pending] of queued) {
    // Once the request sounds it wins the burst. Only a withdrawn request gives way.
    const thread = latest?.get(threadKey);
    const earlier = pending.earlierCue;
    const cue =
      earlier &&
      pending.dueAt <= now &&
      thread?.snapshot === earlier.snapshot &&
      thread.retainedTurnId === earlier.turnId &&
      (earlier.sound === "done"
        ? thread.phase !== "needs-you"
        : thread.request && thread.request === earlier.originalRequest)
        ? earlier
        : pending;
    const at = cue.sound === "done" ? Math.max(cue.dueAt, lastAttentionAt) : cue.dueAt;
    if (at <= now) {
      const { dueAt: _, earlierCue: _earlierCue, ...ready } = cue;
      due.set(threadKey, ready);
    } else {
      waiting.set(threadKey, cue);
      nextAt = nextAt === null ? at : Math.min(nextAt, at);
    }
  }
  return { due, waiting, nextAt };
}

/**
 * Of the cues due, the sound to play now, from the threads as they are now:
 * a thread that went back to work, moved on to another turn, got filed away,
 * no longer needs the user, or is being watched (open on an attended screen),
 * or whose computer sent a new snapshot since, has nothing left to say.
 * Needing the user wins.
 */
export function dueAlertSound(
  due: ReadonlyMap<string, AlertSoundCue>,
  latest: AlertSoundSnapshot,
  isWatched: (threadKey: string) => boolean,
): AlertSound | null {
  let sound: AlertSound | null = null;
  for (const [threadKey, cue] of due) {
    const thread = latest.get(threadKey);
    if (thread === undefined || isWatched(threadKey)) continue;
    if (thread.snapshot !== cue.snapshot) continue;
    const retained = thread.retainedTurnId === cue.turnId;
    if (cue.sound === "attention") {
      if (
        cue.request &&
        cue.request !== thread.request &&
        !(thread.request && cue.alsoHeld?.includes(thread.request))
      )
        continue;
      // Only an already queued request can cross the check, and only while it still needs the user.
      if (thread.phase === "needs-you" && (thread.turnId === cue.turnId || retained)) {
        return "attention";
      }
      continue;
    }
    if (thread.filed || thread.phase === "needs-you") continue;
    if (
      retained ||
      (thread.turnId === cue.turnId && (thread.phase === "finished" || thread.phase === "failed"))
    ) {
      sound = "done";
    }
  }
  return sound;
}
