import { threadUserMessageAt } from "../../lib/threadSort";
import type { SidebarThreadSummary } from "../../types";
import type { ThreadStatusPill } from "../Sidebar.logic";
import { THREAD_STATUS_PRESENTATION } from "./threadStatusGroups";

/** At most this many: a short way back in, not another thread list. */
const PICK_UP_LIMIT = 3;

export interface PickUpCandidate {
  readonly threadKey: string;
  readonly thread: SidebarThreadSummary;
  readonly statusLabel: ThreadStatusPill["label"] | null;
  readonly projectLabel: string | null;
  /** Wrapped, or its computer can't be reached. */
  readonly isOut: boolean;
}

const needsUser = (candidate: PickUpCandidate) =>
  candidate.statusLabel !== null &&
  THREAD_STATUS_PRESENTATION[candidate.statusLabel].group === "needsYou";

/**
 * The user's own threads they last wrote in before today, the ones waiting
 * for them first, then the most recent.
 */
export function selectPickUps(
  candidates: ReadonlyArray<PickUpCandidate>,
  dayStartMs: number,
): ReadonlyArray<PickUpCandidate> {
  return candidates
    .filter(({ thread, isOut }) => {
      const messageAt = threadUserMessageAt(thread);
      return (
        !isOut &&
        thread.archivedAt === null &&
        messageAt !== null &&
        Date.parse(messageAt) < dayStartMs &&
        (thread.parentThreadId ?? null) === null &&
        (thread.remoteOrigin ?? null) === null &&
        (thread.scheduledRun ?? null) === null
      );
    })
    .toSorted(
      (left, right) =>
        Number(needsUser(right)) - Number(needsUser(left)) ||
        (threadUserMessageAt(right.thread) ?? "").localeCompare(
          threadUserMessageAt(left.thread) ?? "",
        ),
    )
    .slice(0, PICK_UP_LIMIT);
}

/** Counted as at work, but nothing runs right now. */
const PAUSED_CAPTION: Partial<Record<ThreadStatusPill["label"], string>> = {
  "Continues at reset": "Paused until usage resets",
  "Checking back": "Will check back later",
};

export interface PickUpAction {
  readonly action: "reply" | "review" | "continue" | "open";
  readonly label: string;
  readonly caption: string;
}

/** What a thread is waiting for, in the user's words. */
const NEEDS_USER_CAPTION: Partial<Record<ThreadStatusPill["label"], string>> = {
  "Pending Approval": "Waiting for your approval",
  "Plan Ready": "Plan ready to review",
  "Checks Failed": "Checks failed",
  Failed: "Stopped with an error",
};

/** The one thing to do next in a thread: what waits for the user first, then what they left behind. */
export function pickUpAction(input: {
  readonly candidate: PickUpCandidate;
  readonly hasDraft: boolean;
  /** Files changed in its folder and not committed; null when unknown or shown on another row. */
  readonly changedFiles: number | null;
  readonly dayStartMs: number;
}): PickUpAction {
  const { candidate, hasDraft, changedFiles, dayStartMs } = input;
  if (candidate.statusLabel === "Awaiting Input") {
    return { action: "reply", label: "Reply", caption: "Waiting for your answer" };
  }
  if (candidate.statusLabel !== null && needsUser(candidate)) {
    return {
      action: "open",
      label: "Open",
      caption: NEEDS_USER_CAPTION[candidate.statusLabel] ?? "Stopped before its goal was met",
    };
  }
  if (hasDraft) {
    return { action: "continue", label: "Continue", caption: "You have an unsent message" };
  }
  if (changedFiles !== null && changedFiles > 0) {
    return {
      action: "review",
      label: "Review",
      caption: `${changedFiles} ${changedFiles === 1 ? "file" : "files"} changed, not committed`,
    };
  }
  if (
    candidate.statusLabel !== null &&
    THREAD_STATUS_PRESENTATION[candidate.statusLabel].group === "working"
  ) {
    return {
      action: "open",
      label: "Open",
      caption: PAUSED_CAPTION[candidate.statusLabel] ?? "Still working",
    };
  }
  return {
    action: "open",
    label: "Open",
    caption: `Last message ${dayInWords(threadUserMessageAt(candidate.thread), dayStartMs)}`,
  };
}

const MONTH_AND_DAY = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric" });

/** "yesterday", or the date. For a moment before today. */
export function dayInWords(isoDate: string | null, dayStartMs: number): string {
  const at = isoDate === null ? Number.NaN : Date.parse(isoDate);
  if (Number.isNaN(at)) return "a while ago";
  const yesterday = new Date(dayStartMs);
  yesterday.setDate(yesterday.getDate() - 1);
  return at >= yesterday.getTime() ? "yesterday" : MONTH_AND_DAY.format(at);
}
