/**
 * Pure live turn-completion, timing, and attention-cooldown rules for the
 * GitHub star prompt.
 *
 * Unlike alert sounds (which react to UI status transitions like Waiting ->
 * Completed), star progress counts distinct completed turn IDs once each, and
 * excludes bootstrap/snapshot replays, failed or interrupted turns, and
 * filed/child threads.
 */
import type { EnvironmentId, ThreadId } from "@threadlines/contracts";

import type { AlertSoundPhase } from "./alertSound";
import { alertSoundPhaseOf } from "./alertSound";
import type { SidebarThreadSummary } from "../types";

/** How long a click, scroll or return to the window says someone is there to see the prompt. */
export const STAR_PROMPT_PRESENCE_MS = 20_000;
/** A pause this long before asking, so it never lands in the middle of something. */
export const STAR_PROMPT_PAUSE_MS = 2_000;
/** Minimum calm window after an error or approval/input request. */
export const STAR_PROMPT_COOLDOWN_MS = 3 * 60_000;

export interface StarPromptThreadState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Settled turn id when `latestTurn.state === "completed"`, else null. */
  readonly completedTurnId: string | null;
  /** What the thread's row would show: a finished reply, or one that needs the user. */
  readonly alertPhase: AlertSoundPhase;
  /** Filed (wrapped) or child threads do not count toward user turn progress. */
  readonly excludedFromCount: boolean;
  /** Filed (wrapped) or archived threads are put away and should not start a cooldown. */
  readonly archivedOrFiled: boolean;
  /** Shell snapshot count for this computer so reconnect replays never count. */
  readonly snapshot: number;
}

export type StarPromptThreadSnapshot = ReadonlyMap<string, StarPromptThreadState>;

/** Local YYYY-MM-DD calendar date. */
export function formatLocalCalendarDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function starPromptThreadStateOf(input: {
  readonly thread: SidebarThreadSummary;
  readonly filed: boolean;
  readonly snapshot: number;
}): StarPromptThreadState {
  const { thread, filed, snapshot } = input;
  const latestTurn = thread.latestTurn;
  const isSettledSuccess =
    latestTurn !== null && latestTurn.state === "completed" && latestTurn.completedAt !== null;
  const isChildThread = (thread.parentThreadId ?? null) !== null;
  const isAutomatedThread =
    (thread.scheduledRun ?? null) !== null || (thread.outsideOrigin ?? null) !== null;

  const isArchivedOrFiled = filed || thread.archivedAt !== null;

  return {
    environmentId: thread.environmentId,
    threadId: thread.id,
    completedTurnId: isSettledSuccess ? latestTurn.turnId : null,
    alertPhase: alertSoundPhaseOf(thread),
    excludedFromCount: isArchivedOrFiled || isChildThread || isAutomatedThread,
    archivedOrFiled: isArchivedOrFiled,
    snapshot,
  };
}

/**
 * Compares two thread snapshots and returns newly completed user turns plus
 * whether any thread entered an error or needs-you state.
 */
export function detectStarPromptThreadChanges(
  prev: StarPromptThreadSnapshot | null,
  next: StarPromptThreadSnapshot,
): {
  readonly completedTurnKeys: ReadonlyArray<string>;
  readonly hadNegativeTransition: boolean;
} {
  if (prev === null) {
    return { completedTurnKeys: [], hadNegativeTransition: false };
  }

  const completedTurnKeys: string[] = [];
  let hadNegativeTransition = false;

  for (const [threadKey, thread] of next) {
    const before = prev.get(threadKey);
    if (before === undefined || before.snapshot !== thread.snapshot) continue;

    if (
      !thread.archivedOrFiled &&
      ((thread.alertPhase === "failed" && before.alertPhase !== "failed") ||
        (thread.alertPhase === "needs-you" && before.alertPhase !== "needs-you"))
    ) {
      hadNegativeTransition = true;
    }

    if (
      !thread.excludedFromCount &&
      thread.completedTurnId !== null &&
      thread.completedTurnId !== before.completedTurnId
    ) {
      completedTurnKeys.push(
        `${thread.environmentId}:${thread.threadId}:${thread.completedTurnId}`,
      );
    }
  }

  return { completedTurnKeys, hadNegativeTransition };
}

/**
 * Names the finished reply the open chat shows, or null when it is working,
 * failed or needs the user. Only the open chat counts: another thread that
 * failed or waits can stay that way for weeks.
 */
export function finishedReplyKeyOf(
  snapshot: StarPromptThreadSnapshot,
  openThreadKey: string | null,
): string | null {
  const thread = openThreadKey === null ? undefined : snapshot.get(openThreadKey);
  if (thread === undefined || thread.alertPhase !== "finished" || thread.completedTurnId === null) {
    return null;
  }
  return `${openThreadKey}:${thread.completedTurnId}`;
}

/**
 * Milliseconds until the prompt may ask someone reading a finished reply, 0
 * for now, or null when only their next touch can tell: nobody has touched the
 * app lately, or they would be gone by the time the wait is over.
 */
export function starPromptWaitMs(input: {
  readonly nowMs: number;
  /** Their last click, scroll or return to the window. Null once they type. */
  readonly lastTouchAtMs: number | null;
  /** When the open chat started showing its finished reply, or null without one. */
  readonly replyShownAtMs: number | null;
  readonly cooldownRemainingMs: number;
  readonly pauseMs: number;
}): number | null {
  const { nowMs, lastTouchAtMs, replyShownAtMs, cooldownRemainingMs, pauseMs } = input;
  if (lastTouchAtMs === null || replyShownAtMs === null) return null;
  const pausedAtMs = Math.max(lastTouchAtMs, replyShownAtMs) + pauseMs;
  const waitMs = Math.max(0, pausedAtMs - nowMs, cooldownRemainingMs);
  return nowMs + waitMs - lastTouchAtMs > STAR_PROMPT_PRESENCE_MS ? null : waitMs;
}

/** Remaining cooldown milliseconds after an error or approval prompt, or 0. */
export function remainingStarPromptCooldownMs(
  lastNegativeAtMs: number | null,
  nowMs: number,
): number {
  if (lastNegativeAtMs === null) return 0;
  const elapsed = nowMs - lastNegativeAtMs;
  if (elapsed < 0 || elapsed >= STAR_PROMPT_COOLDOWN_MS) return 0;
  return STAR_PROMPT_COOLDOWN_MS - elapsed;
}
