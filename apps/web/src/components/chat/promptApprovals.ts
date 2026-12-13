/** Approval cards whose state lives outside the thread record. */
import type { ScopedThreadRef } from "@threadlines/contracts";
import { useSyncExternalStore } from "react";

import { useComputerLinksStore } from "../../environments/links/computerLinks";
import { sharedClock } from "../../hooks/useSharedTimeTick";
import { useScheduledTasksStore } from "../../lib/scheduledTasksState";
import {
  hasPendingComputerApproval,
  subscribeComputerControlState,
} from "../computer/computerState";
import { listPendingLinkRequests } from "../sidebar/linkedComputers";

/** Read the latest requests even if a click arrives before React updates the buttons. */
export function hasPendingPromptApproval({ environmentId, threadId }: ScopedThreadRef): boolean {
  const schedule = useScheduledTasksStore.getState().byEnvironment[environmentId];
  if (schedule?.requests.some((request) => request.threadId === threadId)) return true;
  if (hasPendingComputerApproval(environmentId, threadId)) return true;

  // The destination holds the request, but its card belongs to the thread that asked.
  const links = useComputerLinksStore.getState().byEnvironmentId;
  return listPendingLinkRequests(links, Date.now()).some(
    ({ request }) =>
      request.parentEnvironmentId === environmentId && request.parentThreadId === threadId,
  );
}

function subscribePromptApprovals(onChange: () => void) {
  const stopSchedules = useScheduledTasksStore.subscribe(onChange);
  const stopControl = subscribeComputerControlState(onChange);
  const stopLinks = useComputerLinksStore.subscribe(onChange);
  // A remote request can expire without a new snapshot. Match the composer's minute tick.
  const stopClock = sharedClock(60_000).subscribe(onChange);
  return () => {
    stopSchedules();
    stopControl();
    stopLinks();
    stopClock();
  };
}

/** Redraw the chat only when its own approval status changes. */
export function usePendingPromptApproval(thread: ScopedThreadRef): boolean {
  return useSyncExternalStore(subscribePromptApprovals, () => hasPendingPromptApproval(thread));
}
