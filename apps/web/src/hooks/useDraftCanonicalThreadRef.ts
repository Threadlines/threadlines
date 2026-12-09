import { scopeThreadRef } from "@threadlines/client-runtime";
import type { ScopedThreadRef } from "@threadlines/contracts";
import { useMemo } from "react";

import { threadHasPromotableServerActivity } from "../components/ChatView.logic";
import type { DraftSessionState } from "../composerDraftStore";
import { useStore } from "../store";
import { createThreadSelectorAcrossEnvironments } from "../storeSelectors";
import { resolveDraftCanonicalThreadRef } from "../threadRoutes";

/**
 * The server thread a draft has become, once it has: the draft was sent
 * (promoted) or its warm thread already holds a turn. Null while the draft is
 * still only a draft. Whoever shows the draft moves to this thread's route.
 */
export function useDraftCanonicalThreadRef(
  draftSession: DraftSessionState | null,
): ScopedThreadRef | null {
  const serverThread = useStore(
    useMemo(
      () => createThreadSelectorAcrossEnvironments(draftSession?.threadId ?? null),
      [draftSession?.threadId],
    ),
  );
  const serverThreadRef = useMemo(
    () => (draftSession ? scopeThreadRef(draftSession.environmentId, draftSession.threadId) : null),
    [draftSession],
  );
  const serverThreadHasTurnActivity = threadHasPromotableServerActivity(serverThread);
  return useMemo(
    () =>
      resolveDraftCanonicalThreadRef({
        draftPromotedTo: draftSession?.promotedTo,
        serverThreadRef: serverThreadRef && serverThread ? serverThreadRef : null,
        serverThreadHasTurnActivity,
      }),
    [draftSession?.promotedTo, serverThread, serverThreadHasTurnActivity, serverThreadRef],
  );
}
