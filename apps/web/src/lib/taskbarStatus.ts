/** The desktop badge can keep an unread reply while its thread checks for news. */
import type {
  DesktopTaskbarStatusInput,
  DesktopTaskbarThreadSummary,
  ScheduledAttention,
} from "@threadlines/contracts";
import type { SidebarThreadSummary } from "../types";

/** A thread on another computer can have the same id. */
export function taskbarThreadKey(
  thread:
    | Pick<DesktopTaskbarThreadSummary, "environmentId" | "threadId">
    | Pick<SidebarThreadSummary, "environmentId" | "id">,
): string {
  return `${thread.environmentId}:${"threadId" in thread ? thread.threadId : thread.id}`;
}

/** A check can still be waiting on capture after its session stops. */
type Checks = ReadonlyMap<string, Pick<ScheduledAttention, "previousCompletedAt" | "quiet">>;

/** Remember every thread seen working until the last one settles, including handovers. */
export function createTaskbarWork() {
  // Undefined means ordinary work, null a check with no earlier reply.
  const earlierReplies = new Map<string, string | null | undefined>();
  let awaitingCapture = false;

  return {
    working(
      unread: readonly DesktopTaskbarThreadSummary[],
      running: readonly DesktopTaskbarThreadSummary[],
      checks: Checks,
    ) {
      awaitingCapture = false;
      const runningKeys = new Set(running.map(taskbarThreadKey));
      let checkingOnly = runningKeys.size > 0;
      for (const key of runningKeys) {
        const check = checks.get(key);
        if (!check) checkingOnly = false;
        if (!earlierReplies.has(key)) earlierReplies.set(key, check?.previousCompletedAt);
      }
      // Show the thread once in the menu, but still count its earlier unread reply.
      const finished = unread.filter((thread) => !runningKeys.has(taskbarThreadKey(thread)));
      return {
        checkingOnly,
        completedThreadCount: unread.length,
        threads: [...finished, ...running],
      };
    },

    settled(checks: Checks): Pick<DesktopTaskbarStatusInput, "notifyCompletion"> {
      if (earlierReplies.size === 0) return {};
      let hasNewResult = false;
      for (const [key, earlier] of earlierReplies) {
        const check = checks.get(key);
        // Ordinary work, a visible finding or a new failure keeps its usual alert.
        if (!check || check.previousCompletedAt !== earlier) {
          hasNewResult = true;
        } else if (!check.quiet) {
          // Another thread can settle while this one still awaits capture.
          continue;
        }
        earlierReplies.delete(key);
      }
      const late = awaitingCapture;
      awaitingCapture = earlierReplies.size > 0;
      if (!hasNewResult) return { notifyCompletion: false };
      // After a slow capture the desktop already stopped showing work.
      return late ? { notifyCompletion: true } : {};
    },
  };
}
