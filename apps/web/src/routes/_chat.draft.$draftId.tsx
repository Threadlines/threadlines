import { scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import { projectScriptCwd } from "@threadlines/shared/projectScripts";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Suspense, lazy, useCallback, useEffect, useMemo } from "react";
import ChatView from "../components/ChatView";
import {
  ComputerDisconnectedState,
  useComputerDisconnected,
} from "../components/ConnectionStatusStates";
import { ChatRightPanelInlineSidebar } from "../components/ChatRightPanelInlineSidebar";
import { useComposerDraftStore, DraftId } from "../composerDraftStore";
import { parseDiffRouteSearch } from "../diffRouteSearch";
import {
  activeRightPanelTabFromSearch,
  availableRightPanelTabs,
  closeRightPanelTab,
  focusRightPanelTab,
  hideRightPanel,
  isRightPanelClosedInSearch,
  useReconciledRightPanelTabs,
  moveRightPanelTab,
  rightPanelDiffTargetFromSearch,
  rightPanelTabSearchParams,
  showRightPanel,
  type RightPanelDiffTarget,
  type RightPanelTab,
} from "../rightPanelTabs";
import { ChatRightPanel } from "../components/ChatRightPanel";
import { DraftEmptyState } from "../components/chat/DraftEmptyState";
import { useRightPanelLauncherStates } from "../components/chat/rightPanelLauncherState";
import { cn } from "../lib/utils";
import { preloadDiffPanel, schedulePreloadDiffPanel } from "../diffPanelPreload";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useSettings } from "../hooks/useSettings";
import {
  gitWorkingTreeDiffQueryOptions,
  invalidateGitWorkingTreeDiffQueries,
} from "../lib/gitQueryBasics";
import {
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  draftRightPanelStateKey,
  useAutoHideRightPanelSheet,
  useRightPanelDefaultVisible,
} from "../rightPanelLayout";
import { SidebarInset } from "../components/ui/sidebar";
import { RightPanelSheet } from "../components/RightPanelSheet";
import type { SourceControlProjectTarget } from "../components/source-control/SourceControlPanel";
import { createProjectSelectorByRef } from "../storeSelectors";
import { useDraftCanonicalThreadRef } from "../hooks/useDraftCanonicalThreadRef";
import { useStore } from "../store";
import { setActiveFileViewerContext, useFileViewerStore } from "../fileViewerStore";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import { usePanelTabCommands } from "../commands/panelTabCommands";

const FileViewerOverlay = lazy(() => import("../components/file-viewer/FileViewerOverlay"));
const SourceControlPanel = lazy(() =>
  import("../components/source-control/SourceControlPanel").then((module) => ({
    default: module.SourceControlPanel,
  })),
);

/** A draft has no turns at all, which is a real "none" rather than an unknown. */
const EMPTY_TURN_DIFF_SUMMARIES = [] as const;

/** Mount the heavy viewer chunk only after the first open request. */
function LazyFileViewerOverlay() {
  const isOpen = useFileViewerStore((state) => state.isOpen);
  const hasContext = useFileViewerStore((state) => state.context !== null);
  if (!isOpen && !hasContext) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <FileViewerOverlay />
    </Suspense>
  );
}

function DraftChatThreadRouteView() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { draftId: rawDraftId } = Route.useParams();
  const search = Route.useSearch();
  const shouldUseSourceControlSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const draftId = DraftId.make(rawDraftId);
  const draftSession = useComposerDraftStore((store) => store.getDraftSession(draftId));
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const serverThreadRef = useMemo(
    () => (draftSession ? scopeThreadRef(draftSession.environmentId, draftSession.threadId) : null),
    [draftSession],
  );
  const canonicalThreadRef = useDraftCanonicalThreadRef(draftSession);
  const panelStateKey = draftRightPanelStateKey(draftId);
  const draftProjectRef = draftSession
    ? scopeProjectRef(draftSession.environmentId, draftSession.projectId)
    : null;
  const draftProject = useStore(
    useMemo(() => createProjectSelectorByRef(draftProjectRef), [draftProjectRef]),
  );
  const computerDisconnected = useComputerDisconnected(
    draftSession?.environmentId ?? null,
    draftProject !== undefined,
  );
  const draftThreadRef = serverThreadRef;
  // General Chat drafts never expose source control, even via deep links.
  const isGeneralChatDraft = draftProject?.kind === "general-chat";
  const sourceControlTarget = useMemo<SourceControlProjectTarget | null>(() => {
    if (!draftSession || !draftProject || isGeneralChatDraft) {
      return null;
    }

    return {
      environmentId: draftSession.environmentId,
      projectId: draftProject.id,
      projectCwd: draftProject.cwd,
      cwd: projectScriptCwd({
        project: { cwd: draftProject.cwd },
        worktreePath: draftSession.worktreePath,
      }),
      name: draftProject.name,
      environmentLabel: null,
      worktreePath: draftSession.worktreePath,
      // Drafts have no provider session, so no observed cwd divergence.
      effectiveCwd: null,
    };
  }, [draftProject, draftSession, isGeneralChatDraft]);
  const availableTabs = useMemo(
    // A draft has no turn yet, so no agents: its sidebar is the two git
    // surfaces. General Chat drafts have neither, and get the empty launcher.
    () => availableRightPanelTabs({ isGeneralChat: isGeneralChatDraft, isDraft: true }),
    [isGeneralChatDraft],
  );
  const defaultVisible = useRightPanelDefaultVisible();
  const urlActiveTab = activeRightPanelTabFromSearch(search);
  const urlDiffTarget = useMemo(() => rightPanelDiffTargetFromSearch(search), [search]);
  const rightPanel = useReconciledRightPanelTabs(panelStateKey, {
    urlActiveTab,
    urlClosed: isRightPanelClosedInSearch(search),
    urlDiffTarget,
    availableTabs,
    defaultVisible,
  });
  const navigateToTab = useCallback(
    (tab: RightPanelTab | null) => {
      void navigate({
        replace: true,
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(draftId),
        search: (previous) => rightPanelTabSearchParams(previous, tab),
      });
    },
    [draftId, navigate],
  );
  const hideSidebar = useCallback(() => {
    hideRightPanel(panelStateKey);
    navigateToTab(null);
  }, [navigateToTab, panelStateKey]);
  const sidebarAutoHidden = useAutoHideRightPanelSheet({
    enabled: shouldUseSourceControlSheet,
    resetKey: draftId,
    panelState: urlActiveTab !== null ? "1" : undefined,
    onAutoHide: hideSidebar,
  });
  const sidebarVisible = rightPanel.visible && !sidebarAutoHidden;
  const activeTab = sidebarVisible ? rightPanel.activeTab : null;
  const sourceControlOpen = activeTab === "sourceControl";
  // A draft has no turn, so no agents surface to report on and no turn diffs
  // behind its Diff tab: its launcher speaks for the working tree alone.
  const launcherSurfaceStates = useRightPanelLauncherStates({
    enabled: sidebarVisible && activeTab === null,
    environmentId: draftSession?.environmentId ?? null,
    cwd: sourceControlTarget?.cwd ?? null,
    diffTarget: rightPanel.diffTarget,
    turnDiffSummaries: EMPTY_TURN_DIFF_SUMMARIES,
    agents: null,
  });
  const fileViewerCwd = isGeneralChatDraft
    ? draftProject && draftThreadRef
      ? resolveThreadWorkingCwd({
          projectCwd: draftProject.cwd,
          projectKind: draftProject.kind,
          threadId: draftThreadRef.threadId,
        })
      : null
    : (sourceControlTarget?.cwd ?? null);
  const fileViewerProjectRoot = isGeneralChatDraft
    ? null
    : (sourceControlTarget?.projectCwd ?? null);
  useEffect(() => {
    if (!draftThreadRef || !fileViewerCwd) {
      setActiveFileViewerContext(null);
      return;
    }
    setActiveFileViewerContext({
      environmentId: draftThreadRef.environmentId,
      cwd: fileViewerCwd,
      projectRoot: fileViewerProjectRoot,
      threadRef: draftThreadRef,
    });
    return () => {
      setActiveFileViewerContext(null);
    };
  }, [draftThreadRef, fileViewerCwd, fileViewerProjectRoot]);
  /**
   * The draft route has no diff panel of its own: the diff reads the thread's
   * checkpoints and working tree through the thread route's params, so opening
   * the Diff tab hands over to that route with the tab already active. Which is
   * what a file row here has always done.
   */
  const openDiffOnThreadRoute = useCallback(
    (target: RightPanelDiffTarget) => {
      if (!serverThreadRef) {
        return;
      }
      if (sourceControlTarget) {
        void invalidateGitWorkingTreeDiffQueries(queryClient, sourceControlTarget);
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(serverThreadRef),
        search: () => rightPanelTabSearchParams({}, "diff", target),
      });
    },
    [navigate, queryClient, serverThreadRef, sourceControlTarget],
  );
  const selectTab = useCallback(
    (tab: RightPanelTab) => {
      if (tab === "diff") {
        openDiffOnThreadRoute({ diffMode: "workingTree" });
        return;
      }
      focusRightPanelTab(panelStateKey, tab);
      navigateToTab(tab);
    },
    [navigateToTab, openDiffOnThreadRoute, panelStateKey],
  );
  // The panel's tabs in the palette, through this route's own selector.
  usePanelTabCommands(availableTabs, selectTab);
  const closeTab = useCallback(
    (tab: RightPanelTab) => {
      navigateToTab(closeRightPanelTab(panelStateKey, tab));
    },
    [navigateToTab, panelStateKey],
  );
  const reorderTab = useCallback(
    (tab: RightPanelTab, toIndex: number) => {
      moveRightPanelTab(panelStateKey, tab, toIndex);
    },
    [panelStateKey],
  );
  const showSidebar = useCallback(() => {
    const { activeTab: nextTab } = showRightPanel(panelStateKey, availableTabs);
    if (nextTab !== null) {
      navigateToTab(nextTab);
    }
  }, [availableTabs, navigateToTab, panelStateKey]);
  // A `diff=1` deep link (or a strip restored with Diff active) would otherwise
  // leave an empty tab here, since the diff itself lives on the thread route.
  useEffect(() => {
    if (activeTab !== "diff") {
      return;
    }
    openDiffOnThreadRoute(rightPanel.diffTarget ?? { diffMode: "workingTree" });
  }, [activeTab, openDiffOnThreadRoute, rightPanel.diffTarget]);
  const handleSourceControlBranchChange = useCallback(
    (
      branch: string | null,
      worktreePath: string | null,
      guest?: { readonly existingWorktree: true },
    ) => {
      setDraftThreadContext(draftId, { branch, worktreePath, ...guest });
    },
    [draftId, setDraftThreadContext],
  );
  const diffIgnoreWhitespace = useSettings((settings) => settings.diffIgnoreWhitespace);
  useEffect(() => {
    if (!sourceControlOpen) {
      return;
    }
    return schedulePreloadDiffPanel();
  }, [sourceControlOpen]);
  const prefetchWorkingTreeDiff = useCallback(() => {
    preloadDiffPanel();
    if (!sourceControlTarget) {
      return;
    }
    void queryClient.prefetchQuery(
      gitWorkingTreeDiffQueryOptions({
        environmentId: sourceControlTarget.environmentId,
        cwd: sourceControlTarget.cwd,
        filePaths: null,
        ignoreWhitespace: diffIgnoreWhitespace,
      }),
    );
  }, [diffIgnoreWhitespace, queryClient, sourceControlTarget]);

  useEffect(() => {
    if (!canonicalThreadRef) {
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(canonicalThreadRef),
      search: () => (search.sourceControl ? { sourceControl: search.sourceControl } : {}),
      replace: true,
    });
  }, [canonicalThreadRef, navigate, search.sourceControl]);

  useEffect(() => {
    if (draftSession || canonicalThreadRef) {
      return;
    }
    void navigate({ to: "/", replace: true });
  }, [canonicalThreadRef, draftSession, navigate]);

  if (draftSession && computerDisconnected) {
    return <ComputerDisconnectedState environmentId={draftSession.environmentId} />;
  }

  if (canonicalThreadRef) {
    return (
      <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
        <ChatView
          environmentId={canonicalThreadRef.environmentId}
          threadId={canonicalThreadRef.threadId}
          routeKind="server"
        />
      </SidebarInset>
    );
  }

  if (!draftSession) {
    return null;
  }

  // Hidden means gone, not merely off-canvas: a mounted Source tab keeps
  // polling git, and neither layout unmounts its children on its own.
  const rightPanelChrome = !sidebarVisible ? null : (
    <ChatRightPanel
      openTabs={rightPanel.openTabs}
      availableTabs={availableTabs}
      activeTab={activeTab}
      launcherSurfaceStates={launcherSurfaceStates}
      onSelectTab={selectTab}
      onCloseTab={closeTab}
      onReorderTab={reorderTab}
      {...(shouldUseSourceControlSheet ? { onDismiss: hideSidebar } : {})}
    >
      {rightPanel.openTabs.includes("sourceControl") ? (
        <div
          className={cn("h-full w-full min-w-0 flex-col", sourceControlOpen ? "flex" : "hidden")}
        >
          <Suspense
            fallback={<p className="px-3 py-3 text-xs text-muted-foreground">Loading source…</p>}
          >
            <SourceControlPanel
              target={sourceControlTarget}
              activeThreadRef={draftThreadRef}
              embedded
              onActiveBranchChange={handleSourceControlBranchChange}
              onOpenDiff={(filePath?: string) => {
                openDiffOnThreadRoute({
                  diffMode: "workingTree",
                  ...(filePath ? { diffFilePath: filePath } : {}),
                });
              }}
              onPrefetchDiff={prefetchWorkingTreeDiff}
            />
          </Suspense>
        </div>
      ) : null}
    </ChatRightPanel>
  );

  if (!shouldUseSourceControlSheet) {
    return (
      <>
        <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
          <ChatView
            draftId={draftId}
            environmentId={draftSession.environmentId}
            threadId={draftSession.threadId}
            routeKind="draft"
            newThreadScreen={DraftEmptyState}
          />
        </SidebarInset>
        <ChatRightPanelInlineSidebar
          open={sidebarVisible}
          onClose={hideSidebar}
          onRequestOpen={showSidebar}
        >
          {rightPanelChrome}
        </ChatRightPanelInlineSidebar>
        <LazyFileViewerOverlay />
      </>
    );
  }

  return (
    <>
      <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
        <ChatView
          draftId={draftId}
          environmentId={draftSession.environmentId}
          threadId={draftSession.threadId}
          routeKind="draft"
          newThreadScreen={DraftEmptyState}
        />
      </SidebarInset>
      <RightPanelSheet open={sidebarVisible} onClose={hideSidebar} size="rail">
        {rightPanelChrome}
      </RightPanelSheet>
      <LazyFileViewerOverlay />
    </>
  );
}

export const Route = createFileRoute("/_chat/draft/$draftId")({
  validateSearch: (search) => parseDiffRouteSearch(search),
  component: DraftChatThreadRouteView,
});
