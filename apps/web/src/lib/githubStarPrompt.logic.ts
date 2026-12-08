/**
 * Pure eligibility, live turn-completion, and attention-cooldown rules for the
 * one-time GitHub star prompt.
 *
 * Unlike alert sounds (which react to UI status transitions like Waiting ->
 * Completed), star progress counts distinct completed turn IDs once each, using
 * each turn's `completedAt` local calendar day, and excludes bootstrap/snapshot
 * replays, failed or interrupted turns, and filed/child threads.
 */
import type { EnvironmentId, ThreadId } from "@threadlines/contracts";

import type { AlertSoundPhase } from "./alertSound";
import { alertSoundPhaseOf } from "./alertSound";
import type { SidebarThreadSummary } from "../types";

/** Quiet time without user input while the app is attended before asking. */
export const STAR_PROMPT_IDLE_MS = 30_000;
/** Minimum calm window after an error or approval/input request. */
export const STAR_PROMPT_COOLDOWN_MS = 3 * 60_000;

export interface StarPromptThreadState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Settled turn id when `latestTurn.state === "completed"`, else null. */
  readonly completedTurnId: string | null;
  readonly completedAt: string | null;
  /** Separate alert phase used only for attention/error suppression. */
  readonly alertPhase: AlertSoundPhase;
  /** Filed (wrapped) or child threads do not count toward user turn progress. */
  readonly excludedFromCount: boolean;
  /** Filed (wrapped) or archived threads are put away and should not block prompts. */
  readonly archivedOrFiled: boolean;
  /** Shell snapshot count for this computer so reconnect replays never count. */
  readonly snapshot: number;
}

export type StarPromptThreadSnapshot = ReadonlyMap<string, StarPromptThreadState>;

export interface ObservedCompletedTurn {
  readonly turnKey: string;
  readonly day: string;
}

/** Local YYYY-MM-DD calendar date for a timestamp or ISO string. */
export function formatLocalCalendarDay(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    const fallback = new Date();
    return `${fallback.getFullYear()}-${String(fallback.getMonth() + 1).padStart(2, "0")}-${String(fallback.getDate()).padStart(2, "0")}`;
  }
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
    completedAt: isSettledSuccess ? latestTurn.completedAt : null,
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
  nowMs: number,
): {
  readonly completedTurns: ReadonlyArray<ObservedCompletedTurn>;
  readonly hadNegativeTransition: boolean;
} {
  if (prev === null) {
    return { completedTurns: [], hadNegativeTransition: false };
  }

  const completedTurns: ObservedCompletedTurn[] = [];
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
      completedTurns.push({
        turnKey: `${thread.environmentId}:${thread.threadId}:${thread.completedTurnId}`,
        day: formatLocalCalendarDay(thread.completedAt ?? nowMs),
      });
    }
  }

  return { completedTurns, hadNegativeTransition };
}

/** True when any open (unfiled, unarchived) thread needs the user or failed. */
export function hasBlockingStarPromptAttention(snapshot: StarPromptThreadSnapshot | null): boolean {
  if (snapshot === null) return false;
  for (const thread of snapshot.values()) {
    if (thread.archivedOrFiled) continue;
    if (thread.alertPhase === "needs-you" || thread.alertPhase === "failed") {
      return true;
    }
  }
  return false;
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
