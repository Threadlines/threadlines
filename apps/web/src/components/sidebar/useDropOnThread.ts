/** What letting files or a picture go over a thread's row does, in any list of threads. */
import type { ScopedThreadRef } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import type { DroppedFiles } from "../../lib/pictureDrag";
import { selectSidebarThreadSummaryByRef, useStore } from "../../store";
import { buildThreadRouteParams } from "../../threadRoutes";
import { addDropToThreadDraft, announceAddedToDraft } from "../chat/threadDraftFiles";

/** Adds the drop to the thread's draft and says so. The open thread's message box shows it itself. */
export function useDropOnThread() {
  const navigate = useNavigate();
  return useCallback(
    async (threadRef: ScopedThreadRef, dropped: DroppedFiles, isOpen: boolean) => {
      const title = selectSidebarThreadSummaryByRef(useStore.getState(), threadRef)?.title;
      if (!(await addDropToThreadDraft(threadRef, dropped)) || isOpen) return;
      announceAddedToDraft(title ?? "the thread", () => {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        });
      });
    },
    [navigate],
  );
}
