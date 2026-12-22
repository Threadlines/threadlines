import { scopedThreadKey } from "@threadlines/client-runtime";
import type { ProjectId, ScopedThreadRef } from "@threadlines/contracts";

import { selectThreadBrowserState, useBrowserPanelStore } from "../../browserPanelStore";
import { forgetEphemeralBrowserProfile } from "../../lib/browserProfiles";
import { useBrowserVisualDiffStore, visualDiffTabKey } from "./BrowserVisualDiff";
import { discardBrowserRecordingForThread } from "./browserRecorder";

/**
 * Closes a tab and drops what was kept for it: a recording under way, a
 * pinned Before capture, and a private profile no other tab still uses.
 *
 * Returns whether it was the last tab, for the caller to close the panel
 * rather than leave a blank one: closing a tab and being handed a fresh one
 * reads as nothing having happened. The tab is still closed in the store --
 * which replaces a last tab with a blank one -- because tab state persists per
 * thread, and a page that was closed must not come back the next time the
 * panel opens.
 */
export function closeBrowserTab(
  threadRef: ScopedThreadRef,
  projectId: ProjectId | null,
  tabId: string,
): boolean {
  const threadKey = scopedThreadKey(threadRef);
  const panel = useBrowserPanelStore.getState();
  const { tabs } = selectThreadBrowserState(panel.browserStateByThreadKey, threadRef);
  discardBrowserRecordingForThread(threadKey, tabId);
  const closing = tabs.find((tab) => tab.id === tabId);
  if (closing?.ephemeral === true) {
    const sessionId = closing.ephemeralSessionId ?? closing.id;
    const remainingInSession = tabs.some(
      (tab) =>
        tab.id !== tabId &&
        tab.ephemeral === true &&
        (tab.ephemeralSessionId ?? tab.id) === sessionId,
    );
    if (!remainingInSession) {
      forgetEphemeralBrowserProfile(threadRef.environmentId, projectId, sessionId);
    }
  }
  useBrowserVisualDiffStore.getState().clearBefore(visualDiffTabKey(threadKey, tabId));
  panel.closeTab(threadRef, tabId);
  return tabs.length <= 1;
}
