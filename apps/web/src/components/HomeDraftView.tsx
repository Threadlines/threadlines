import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import type { ScopedProjectRef } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";

import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { useDraftCanonicalThreadRef } from "../hooks/useDraftCanonicalThreadRef";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useSettings } from "../hooks/useSettings";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "../logicalProject";
import { buildThreadRouteParams } from "../threadRoutes";
import ChatView from "./ChatView";
import { DraftEmptyState } from "./chat/DraftEmptyState";
import { DraftSurfaceContext, type HomeDraftSurface } from "./chat/draftSurface";
import { SidebarInset } from "./ui/sidebar";

/**
 * Home with projects: every project on one map, over the same composer a
 * thread has. The composer writes into one project's draft (the default
 * project's, until the question's picker aims it elsewhere): the draft that
 * project's New thread opens too, so Home never leaves a pile of empty drafts
 * behind. Sending moves to the thread, exactly as it does from the draft's own
 * route.
 */
export function HomeDraftView() {
  const navigate = useNavigate();
  const { defaultProjectRef, handleNewThread, orderedProjects } = useHandleNewThread();
  const groupingSettings = useSettings(selectProjectGroupingSettings);
  const [pickedProjectRef, setPickedProjectRef] = useState<ScopedProjectRef | null>(null);
  // The default project is read once, when Home opens: with projects sorted by
  // activity it changes whenever another project's thread moves, and Home must
  // not swap the composer out from under someone typing.
  const [openedOnRef, setOpenedOnRef] = useState<ScopedProjectRef | null>(defaultProjectRef);
  if (openedOnRef === null && defaultProjectRef !== null) {
    setOpenedOnRef(defaultProjectRef);
  }

  const targetProject = useMemo(() => {
    const wanted = pickedProjectRef ?? openedOnRef;
    if (wanted === null) return null;
    return (
      orderedProjects.find(
        (project) =>
          project.id === wanted.projectId && project.environmentId === wanted.environmentId,
      ) ??
      // A picked project that went away falls back to the default.
      orderedProjects[0] ??
      null
    );
  }, [openedOnRef, orderedProjects, pickedProjectRef]);
  const targetRef = useMemo(
    () => (targetProject ? scopeProjectRef(targetProject.environmentId, targetProject.id) : null),
    [targetProject],
  );
  const targetKey = targetRef ? scopedProjectKey(targetRef) : null;
  const logicalKey = targetProject
    ? deriveLogicalProjectKeyFromSettings(targetProject, groupingSettings)
    : null;

  // The draft on show is held by id: once sent it stops being "the project's
  // draft" (the store hides promoting drafts), but it must stay on screen until
  // the thread's route takes over.
  const [shown, setShown] = useState<{ projectKey: string; draftId: DraftId } | null>(null);
  const shownSession = useComposerDraftStore((store) =>
    shown ? store.getDraftSession(shown.draftId) : null,
  );
  const resolving = useRef<string | null>(null);
  useEffect(() => {
    if (targetRef === null || targetKey === null || logicalKey === null) return;
    const holdsTarget = shown !== null && shown.projectKey === targetKey && shownSession !== null;
    if (holdsTarget) return;
    // The project's draft, typed-in or not: Home picks up where it was left.
    const store = useComposerDraftStore.getState();
    const existing =
      store.getDraftSessionByLogicalProjectKey(logicalKey) ??
      store.adoptDraftSessionForLogicalProjectKey(targetRef, logicalKey);
    if (existing) {
      setShown({ projectKey: targetKey, draftId: existing.draftId });
      return;
    }
    if (resolving.current === targetKey) return;
    resolving.current = targetKey;
    // The app sets this draft up, not the user: the keyboard stays put. The
    // draft is in the store as soon as the call returns; only its computer's
    // defaults are still on the way, and they never hold the composer up.
    void handleNewThread(targetRef, { navigate: false, focusComposer: false });
    resolving.current = null;
    const created = useComposerDraftStore.getState().getDraftSessionByLogicalProjectKey(logicalKey);
    if (created) setShown({ projectKey: targetKey, draftId: created.draftId });
  }, [handleNewThread, logicalKey, shown, shownSession, targetKey, targetRef]);

  const canonicalThreadRef = useDraftCanonicalThreadRef(shownSession);
  useEffect(() => {
    if (!canonicalThreadRef) return;
    // A push, not a replace: Back from the new thread returns to Home.
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(canonicalThreadRef),
    });
  }, [canonicalThreadRef, navigate]);

  const surface = useMemo<HomeDraftSurface>(
    () => ({ kind: "home", onPickProject: setPickedProjectRef }),
    [],
  );

  return (
    <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
      {/* Only the aimed-at project's draft: while a newly picked project's
          draft is set up, the last one's composer cannot take a send. */}
      {shown && shownSession && shown.projectKey === targetKey ? (
        <DraftSurfaceContext value={surface}>
          <ChatView
            key={shown.draftId}
            draftId={shown.draftId}
            environmentId={shownSession.environmentId}
            threadId={shownSession.threadId}
            routeKind="draft"
            newThreadScreen={DraftEmptyState}
          />
        </DraftSurfaceContext>
      ) : null}
    </SidebarInset>
  );
}
