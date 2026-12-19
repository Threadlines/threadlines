import { usePullRequestRecords } from "../environments/pullRequests/pullRequestRecordsStore";
import { useDraftScreenNoticeStore } from "../components/chat/draftSurface";
import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import {
  activeAgentDeviceStatus,
  hasLiveAgentDeviceWork,
  threadDeviceSessions,
} from "@threadlines/client-runtime/deviceState";
import type { PullRequestRef, ScopedThreadRef } from "@threadlines/contracts";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, retainSearchParams, useNavigate } from "@tanstack/react-router";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import ChatView from "../components/ChatView";
import { ChatRightPanelInlineSidebar } from "../components/ChatRightPanelInlineSidebar";
import {
  HostedStaticLinkNotPairedState,
  HostedStaticLoadingState,
} from "../components/ConnectionStatusStates";
import {
  DiffPanelLoadingState,
  DiffPanelShell,
  type DiffPanelMode,
} from "../components/DiffPanelShell";
import { finalizePromotedDraftThreadByRef, useComposerDraftStore } from "../composerDraftStore";
import {
  readEnvironmentDescriptor,
  useSavedEnvironmentRegistryStore,
} from "../environments/runtime";
import { deriveHostedStaticThreadRouteState } from "./-chatIndexState";
import { type DiffRouteSearch, parseDiffRouteSearch } from "../diffRouteSearch";
import {
  ThreadPullRequestLinkContext,
  type ThreadPullRequestLinks,
} from "../components/chat/ThreadPullRequestLinkContext";
import { ChatRightPanel } from "../components/ChatRightPanel";
import {
  type AgentDeviceReveal,
  consumePendingAgentDeviceReveal,
  hasHandledDeviceRevealForTurn,
  isAgentDeviceRevealStillActive,
  markDeviceRevealHandledForTurn,
  onAgentDeviceReveal,
  peekPendingAgentDeviceReveal,
  readDeviceState,
  selectThreadDevice,
  useDevicesSupported,
  useDeviceState,
} from "../components/device/deviceState";
import {
  dockDeviceFloat,
  readDeviceFloat,
  useDeviceFloat,
} from "../components/device/deviceViewStore";
import { useAgentsPanelSource } from "../agentsPanelStore";
import { preloadDiffPanel, schedulePreloadDiffPanel } from "../diffPanelPreload";
import { useIsMobile, useMediaQuery } from "../hooks/useMediaQuery";
import { useSettings } from "../hooks/useSettings";
import { useUiStateStore } from "../uiStateStore";
import {
  gitWorkingTreeDiffQueryOptions,
  invalidateGitWorkingTreeDiffQueries,
} from "../lib/gitReactQuery";
import { useGitStatus } from "../lib/gitStatusState";
import {
  setThreadPullRequestAutoFix,
  setThreadPullRequestAutoMerge,
} from "../lib/threadPullRequestCommands";
import {
  PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
  PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
  usePullRequestLists,
} from "../lib/pullRequestsReactQuery";
import { usePullRequestLookups } from "../lib/pullRequestLookups";
import { LazyPullRequestDetailPanel } from "../components/pull-requests/LazyPullRequestDetailPanel";
import { PullRequestHoverCardProvider } from "../components/pull-requests/PullRequestHoverCard";
import {
  NO_COMPOSER_PULL_REQUESTS,
  type ComposerPullRequest,
} from "../components/chat/ComposerPullRequestRow";
import {
  isComposerPullRequestDismissed,
  setComposerPullRequestDismissed,
  useComposerPullRequestDismissalHolds,
} from "../lib/composerPullRequestDismissals";
import {
  leadThreadPullRequest,
  resolveLinkedThreadPullRequests,
  resolveThreadPullRequest,
  threadPullRequestLookupRequests,
  threadViewBranch,
  withListedLanding,
  type ThreadPullRequest,
} from "../components/pull-requests/pullRequests.logic";
import { ThreadPullRequestSwitcher } from "../components/pull-requests/ThreadPullRequestSwitcher";
import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "~/components/ui/empty";
import {
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  useAutoHideRightPanelSheet,
  useRightPanelDefaultVisible,
} from "../rightPanelLayout";
import {
  activeRightPanelTabFromSearch,
  advanceAgentsAutoOpenEdge,
  autoOpenAgentsTab,
  availableRightPanelTabs,
  type AgentsAutoOpenEdge,
  closeRightPanelTab,
  focusRightPanelTab,
  hideRightPanel,
  isRightPanelClosedInSearch,
  useReconciledRightPanelTabs,
  moveRightPanelTab,
  pullRequestTabSearchParams,
  retargetRightPanelDiff,
  rightPanelDiffTargetFromSearch,
  rightPanelTabSearchParams,
  showRightPanel,
  type RightPanelDiffTarget,
  type RightPanelTab,
} from "../rightPanelTabs";
import { hasRunningAgentActivity } from "../components/chat/agentsPanel.logic";
import { composerPullRequestThreadHold } from "../components/chat/composerPullRequest.logic";
import { useRightPanelLauncherStates } from "../components/chat/rightPanelLauncherState";
import {
  selectEnvironmentState,
  selectSidebarThreadSummaryByRef,
  selectThreadExistsByRef,
  useStore,
} from "../store";
import { createProjectSelectorByRef, createThreadRouteSelectorByRef } from "../storeSelectors";
import { setActiveFileViewerContext, useFileViewerStore } from "../fileViewerStore";
import { resolveThreadRouteRef, buildThreadRouteParams } from "../threadRoutes";
import { RightPanelSheet } from "../components/RightPanelSheet";
import { SidebarInset } from "~/components/ui/sidebar";
import { cn, newCommandId } from "~/lib/utils";
import { projectMediaQueryOptions } from "../lib/mediaReactQuery";
import {
  countMediaByKind,
  type MediaChatTarget,
  turnSummariesRevision,
} from "../components/media/mediaPanel.logic";
import type { SourceControlProjectTarget } from "../components/source-control/SourceControlPanel";
import { useCommandHandlers } from "../commands/commandHandlers";
import { usePanelTabCommands } from "../commands/panelTabCommands";

// The rail can be opened before the chat column has published its turn state
// (or on a thread with nothing running at all), so the agents tab renders from
// these until a source for this thread arrives.
const EMPTY_SUBAGENTS = [] as const;
const EMPTY_SUBAGENT_HISTORY = [] as const;
const noopStopRun = () => {};

/**
 * One pull request the thread can show: where it lives, and whether it is the
 * one on the thread's own branch rather than one its agent opened elsewhere.
 */
interface ThreadPullRequestTarget {
  readonly pullRequest: ThreadPullRequest;
  readonly reference: PullRequestRef;
  readonly own: boolean;
}

const DiffPanelWithWorkers = lazy(async () => {
  const [{ DiffWorkerPoolProvider }, { default: DiffPanelComponent }] = await Promise.all([
    import("../components/DiffWorkerPoolProvider"),
    import("../components/DiffPanel"),
  ]);
  return {
    default: function LazyDiffPanelWithWorkers(props: { mode: DiffPanelMode }) {
      return (
        <DiffWorkerPoolProvider>
          <DiffPanelComponent mode={props.mode} embedded />
        </DiffWorkerPoolProvider>
      );
    },
  };
});
const MediaPanel = lazy(() =>
  import("../components/media/MediaPanel").then((module) => ({ default: module.MediaPanel })),
);
const DevicePanel = lazy(() =>
  import("../components/device/DevicePanel").then((module) => ({ default: module.DevicePanel })),
);
const DeviceFloatingWindow = lazy(() =>
  import("../components/device/DeviceFloatingWindow").then((module) => ({
    default: module.DeviceFloatingWindow,
  })),
);
const AgentsPanel = lazy(() =>
  import("../components/chat/AgentsPanel").then((module) => ({
    default: module.AgentsPanel,
  })),
);
const ProjectBoardPanel = lazy(() =>
  import("../components/chat/ProjectBoardPanel").then((module) => ({
    default: module.ProjectBoardPanel,
  })),
);
const SourceControlPanel = lazy(() =>
  import("../components/source-control/SourceControlPanel").then((module) => ({
    default: module.SourceControlPanel,
  })),
);
const FileViewerOverlay = lazy(() => import("../components/file-viewer/FileViewerOverlay"));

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

const DiffLoadingFallback = (props: { mode: DiffPanelMode }) => {
  // Embedded, like the panel it stands in for: the tab strip is the header, so
  // waiting for the chunk is one muted line and nothing else.
  return (
    <DiffPanelShell mode={props.mode} embedded>
      <DiffPanelLoadingState label="Loading diff viewer…" />
    </DiffPanelShell>
  );
};

const LazyDiffPanel = (props: { mode: DiffPanelMode }) => {
  return (
    <Suspense fallback={<DiffLoadingFallback mode={props.mode} />}>
      <DiffPanelWithWorkers mode={props.mode} />
    </Suspense>
  );
};

function ChatThreadRouteView() {
  const navigate = useNavigate();
  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  const { authGateState } = Route.useRouteContext();
  const threadRef = Route.useParams({
    select: (params) => resolveThreadRouteRef(params),
  });
  const hostedRouteState = useSavedEnvironmentRegistryStore(
    useShallow((state) =>
      threadRef
        ? deriveHostedStaticThreadRouteState({
            environmentId: threadRef.environmentId,
            savedEnvironments: Object.values(state.byId),
          })
        : null,
    ),
  );
  const search = Route.useSearch();
  const shouldUseDiffSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const bootstrapComplete = useStore(
    (store) => selectEnvironmentState(store, threadRef?.environmentId ?? null).bootstrapComplete,
  );
  const serverThread = useStore(
    useMemo(() => createThreadRouteSelectorByRef(threadRef), [threadRef]),
  );
  const threadExists = useStore((store) => selectThreadExistsByRef(store, threadRef));
  const environmentHasServerThreads = useStore(
    (store) => selectEnvironmentState(store, threadRef?.environmentId ?? null).threadIds.length > 0,
  );
  const draftThreadExists = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) !== null : false,
  );
  const draftThread = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) : null,
  );
  const environmentHasDraftThreads = useComposerDraftStore((store) => {
    if (!threadRef) {
      return false;
    }
    return store.hasDraftThreadsInEnvironment(threadRef.environmentId);
  });
  const routeThreadExists = threadExists || draftThreadExists;
  const serverThreadHasPromotableActivity = serverThread?.hasPromotableActivity ?? false;
  const environmentHasAnyThreads = environmentHasServerThreads || environmentHasDraftThreads;
  const currentThreadKey = threadRef ? `${threadRef.environmentId}:${threadRef.threadId}` : null;
  const agentsPanelSource = useAgentsPanelSource();
  const sourceControlThread = serverThread ?? draftThread;
  const sourceControlProjectRef = sourceControlThread
    ? scopeProjectRef(sourceControlThread.environmentId, sourceControlThread.projectId)
    : null;
  const activeProject = useStore(
    useMemo(() => createProjectSelectorByRef(sourceControlProjectRef), [sourceControlProjectRef]),
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  // General Chat threads never expose source control, even via deep links.
  const isGeneralChatThread = activeProject?.kind === "general-chat";
  // Drafts never have a provider session, so only server threads carry an
  // observed cwd divergence (agent entered a worktree mid-session).
  const threadEffectiveCwd = serverThread?.effectiveCwd ?? null;
  const sourceControlTarget = useMemo<SourceControlProjectTarget | null>(() => {
    if (!threadRef || !sourceControlThread || !activeProject || isGeneralChatThread) {
      return null;
    }

    return {
      environmentId: threadRef.environmentId,
      projectId: activeProject.id,
      projectCwd: activeProject.cwd,
      cwd: resolveThreadWorkingCwd({
        projectCwd: activeProject.cwd,
        worktreePath: sourceControlThread.worktreePath ?? null,
        effectiveCwd: threadEffectiveCwd,
      }),
      name: activeProject.name,
      environmentLabel: null,
      worktreePath: sourceControlThread.worktreePath ?? null,
      effectiveCwd: threadEffectiveCwd,
    };
  }, [activeProject, isGeneralChatThread, sourceControlThread, threadEffectiveCwd, threadRef]);
  const handleDraftSourceControlBranchChange = useCallback(
    (
      branch: string | null,
      worktreePath: string | null,
      guest?: { readonly existingWorktree: true },
    ) => {
      if (!threadRef) {
        return;
      }
      setDraftThreadContext(threadRef, { branch, worktreePath, ...guest });
    },
    [setDraftThreadContext, threadRef],
  );
  const diffIgnoreWhitespace = useSettings((settings) => settings.diffIgnoreWhitespace);
  const queryClient = useQueryClient();

  // Register the workspace context so chat file chips, diff rows, and the
  // terminal affordance can open the internal file viewer from anywhere in
  // this route without prop drilling. General Chat threads browse their
  // per-thread scratch directory (mirrors the server's provider cwd layout).
  const fileViewerCwd = isGeneralChatThread
    ? activeProject && threadRef
      ? resolveThreadWorkingCwd({
          projectCwd: activeProject.cwd,
          projectKind: activeProject.kind,
          threadId: threadRef.threadId,
          effectiveCwd: threadEffectiveCwd,
        })
      : null
    : (sourceControlTarget?.cwd ?? null);
  // A worktree thread's chat also finds cited files in the project folder:
  // agents sometimes work there instead of in the thread's checkout.
  const fileViewerProjectRoot = isGeneralChatThread
    ? null
    : (sourceControlTarget?.projectCwd ?? null);
  useEffect(() => {
    if (!threadRef || !fileViewerCwd) {
      setActiveFileViewerContext(null);
      return;
    }
    setActiveFileViewerContext({
      environmentId: threadRef.environmentId,
      cwd: fileViewerCwd,
      projectRoot: fileViewerProjectRoot,
      threadRef,
    });
    return () => {
      setActiveFileViewerContext(null);
    };
  }, [fileViewerCwd, fileViewerProjectRoot, threadRef]);

  const diffLinkedInUrl = search.diff === "1";
  const [diffPanelMountState, setDiffPanelMountState] = useState(() => ({
    threadKey: currentThreadKey,
    hasOpenedDiff: diffLinkedInUrl,
    warm: false,
  }));
  const hasOpenedDiff =
    diffPanelMountState.threadKey === currentThreadKey
      ? diffPanelMountState.hasOpenedDiff
      : diffLinkedInUrl;
  const diffPanelWarm =
    diffPanelMountState.threadKey === currentThreadKey ? diffPanelMountState.warm : false;
  const markDiffOpened = useCallback(() => {
    setDiffPanelMountState((previous) => {
      if (previous.threadKey === currentThreadKey && previous.hasOpenedDiff) {
        return previous;
      }
      return {
        threadKey: currentThreadKey,
        hasOpenedDiff: true,
        warm: previous.threadKey === currentThreadKey ? previous.warm : false,
      };
    });
  }, [currentThreadKey]);
  // Hover intent on a source control file row: mount the diff panel hidden so
  // the chunk, query, and highlighting are warm before the click lands.
  const markDiffWarm = useCallback(() => {
    setDiffPanelMountState((previous) => {
      if (previous.threadKey === currentThreadKey && previous.warm) {
        return previous;
      }
      return {
        threadKey: currentThreadKey,
        hasOpenedDiff: previous.threadKey === currentThreadKey ? previous.hasOpenedDiff : false,
        warm: true,
      };
    });
  }, [currentThreadKey]);
  // Navigating the sidebar is navigating its active tab: one place writes the
  // panel search params, for every entry point into the sidebar.
  const navigateToTab = useCallback(
    (tab: RightPanelTab | null, diffTarget?: RightPanelDiffTarget | null) => {
      if (!threadRef) {
        return;
      }
      void navigate({
        replace: true,
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
        search: (previous) => rightPanelTabSearchParams(previous, tab, diffTarget),
      });
    },
    [navigate, threadRef],
  );

  const devicesSupported = useDevicesSupported(threadRef?.environmentId ?? null);
  const hasServerThread = serverThread !== undefined;
  const availableTabs = useMemo(
    () =>
      availableRightPanelTabs({
        isGeneralChat: isGeneralChatThread,
        // A thread the server has not accepted yet has no turn, so no agents.
        isDraft: !hasServerThread,
        devicesSupported,
      }),
    [devicesSupported, hasServerThread, isGeneralChatThread],
  );

  // The thread's pull request, for the Pull request tab and the launcher row
  // that names it. Both reads are shared: the git status is the same refcounted
  // subscription the Source surface and the sidebar row already hold, and the
  // open listing is the key the sidebar's Pull Requests row keeps warm.
  const threadBranch = serverThread?.branch ?? null;
  const pullRequestTabAvailable = availableTabs.includes("pullRequest");
  const pullRequestGitStatus = useGitStatus({
    environmentId:
      pullRequestTabAvailable && threadBranch ? (threadRef?.environmentId ?? null) : null,
    cwd: pullRequestTabAvailable && threadBranch ? (sourceControlTarget?.cwd ?? null) : null,
  });
  const threadHasLinkedPullRequests = (serverThread?.linkedPullRequests?.length ?? 0) > 0;
  const openPullRequests = usePullRequestLists({
    state: "open",
    refetchIntervalMs: PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
    enabled: pullRequestTabAvailable && (threadBranch !== null || threadHasLinkedPullRequests),
  });
  // Where a linked pull request has landed. These are the sidebar's own keys,
  // so the reads are shared with it rather than made twice.
  const mergedPullRequests = usePullRequestLists({
    state: "merged",
    refetchIntervalMs: PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
    enabled: pullRequestTabAvailable && threadHasLinkedPullRequests,
  });
  const closedPullRequests = usePullRequestLists({
    state: "closed",
    refetchIntervalMs: PULL_REQUEST_SETTLED_REFETCH_INTERVAL_MS,
    enabled: pullRequestTabAvailable && threadHasLinkedPullRequests,
  });
  const settledPullRequestEntries = useMemo(
    () => [...mergedPullRequests.entries, ...closedPullRequests.entries],
    [closedPullRequests.entries, mergedPullRequests.entries],
  );
  const pullRequestProjects = useMemo(
    () => (activeProject ? [activeProject] : []),
    [activeProject],
  );
  // The branch this view means, and the thread as the pull request reads see it.
  const pullRequestThread = useMemo(
    () =>
      serverThread
        ? { ...serverThread, branch: threadViewBranch(serverThread, pullRequestGitStatus.data) }
        : null,
    [pullRequestGitStatus.data, serverThread],
  );
  // What the open listing does not carry, read on its own: the settled
  // listings keep only the newest few, and a pull request that fell off them
  // would read as open forever. The same queries the sidebar keeps.
  const pullRequestLookups = usePullRequestLookups(
    useMemo(
      () =>
        pullRequestTabAvailable && pullRequestThread
          ? threadPullRequestLookupRequests({
              threads: [pullRequestThread],
              projects: pullRequestProjects,
              openEntries: openPullRequests.entries,
            })
          : [],
      [openPullRequests.entries, pullRequestProjects, pullRequestTabAvailable, pullRequestThread],
    ),
    { mode: "active", settledEntries: settledPullRequestEntries },
  );
  // What the thread's computer last heard about each pull request, whoever
  // asked; every pull request below is weighed against it.
  const pullRequestRecords = usePullRequestRecords(pullRequestThread?.environmentId);
  const threadPullRequest = useMemo(() => {
    if (!pullRequestThread) {
      return null;
    }
    // The checkout's status first, then the open listing, then the lookup,
    // which still knows a merge after the worktree is gone and the listings
    // have moved on. Not the settled listings, which match by branch name
    // alone: on a default branch that is history, which the status and the
    // lookup both leave out.
    const resolved = resolveThreadPullRequest({
      thread: pullRequestThread,
      gitStatus: pullRequestGitStatus.data,
      openEntries: openPullRequests.entries,
      lookups: pullRequestLookups,
      projects: pullRequestProjects,
      records: pullRequestRecords,
    });
    // Dated from the settled listings and lookups, which also say when a
    // status still calling it open is older than its merge.
    return resolved === null
      ? null
      : withListedLanding(
          resolved,
          resolveThreadPullRequest({
            thread: pullRequestThread,
            gitStatus: null,
            openEntries: [],
            settledEntries: settledPullRequestEntries,
            lookups: pullRequestLookups,
            projects: pullRequestProjects,
          }),
        );
  }, [
    openPullRequests.entries,
    pullRequestGitStatus.data,
    pullRequestLookups,
    pullRequestProjects,
    pullRequestRecords,
    pullRequestThread,
    settledPullRequestEntries,
  ]);
  // The panel addresses one pull request by project and repository, so a
  // thread whose project has no resolved GitHub remote has nothing to open.
  const threadPullRequestReference = useMemo(() => {
    if (!serverThread || !threadPullRequest || threadPullRequest.repository === null) {
      return null;
    }
    return {
      projectId: serverThread.projectId,
      ...(threadPullRequest.host ? { host: threadPullRequest.host } : {}),
      repository: threadPullRequest.repository,
      number: threadPullRequest.number,
    };
  }, [serverThread, threadPullRequest]);
  // Every pull request the thread can show: the one on its own branch, then
  // the ones its agent opened elsewhere. The composer rows, the Pull request
  // tab and transcript links all read this one list.
  const threadEnvironmentId = serverThread?.environmentId ?? null;
  const threadProjectId = serverThread?.projectId ?? null;
  const threadLinkedPullRequests = serverThread?.linkedPullRequests;
  const threadPullRequests = useMemo<ReadonlyArray<ThreadPullRequestTarget>>(() => {
    if (threadEnvironmentId === null || threadProjectId === null) {
      return [];
    }
    const own: ThreadPullRequestTarget[] =
      threadPullRequest && threadPullRequestReference
        ? [{ pullRequest: threadPullRequest, reference: threadPullRequestReference, own: true }]
        : [];
    const linked = resolveLinkedThreadPullRequests({
      thread: {
        environmentId: threadEnvironmentId,
        projectId: threadProjectId,
        ...(threadLinkedPullRequests ? { linkedPullRequests: threadLinkedPullRequests } : {}),
      },
      ownNumber: threadPullRequest?.number ?? null,
      projects: pullRequestProjects,
      openEntries: openPullRequests.entries,
      settledEntries: settledPullRequestEntries,
      lookups: pullRequestLookups,
      records: pullRequestRecords,
    }).flatMap((pullRequest): ThreadPullRequestTarget[] =>
      // The panel addresses a pull request by repository, so one on a
      // project with no remote it can read has nothing to open.
      pullRequest.repository === null
        ? []
        : [
            {
              pullRequest,
              reference: {
                projectId: threadProjectId,
                ...(pullRequest.host ? { host: pullRequest.host } : {}),
                repository: pullRequest.repository,
                number: pullRequest.number,
              },
              own: false,
            },
          ],
    );
    return [...own, ...linked];
  }, [
    openPullRequests.entries,
    pullRequestLookups,
    pullRequestProjects,
    pullRequestRecords,
    settledPullRequestEntries,
    threadEnvironmentId,
    threadLinkedPullRequests,
    threadProjectId,
    threadPullRequest,
    threadPullRequestReference,
  ]);
  // What transcript chips and their cards read, beside the listings.
  const hoverCardPullRequests = useMemo(
    () => threadPullRequests.map((target) => target.pullRequest),
    [threadPullRequests],
  );
  // The one the sidebar's tag names, so the tag, the launcher and the tab
  // (until another is chosen) all start on the same pull request.
  const leadPullRequestTarget = useMemo(() => {
    const lead = leadThreadPullRequest(threadPullRequests.map((target) => target.pullRequest));
    return threadPullRequests.find((target) => target.pullRequest === lead) ?? null;
  }, [threadPullRequests]);
  const defaultVisible = useRightPanelDefaultVisible();
  const urlActiveTab = activeRightPanelTabFromSearch(search);
  const urlClosed = isRightPanelClosedInSearch(search);
  const urlDiffTarget = useMemo(() => rightPanelDiffTargetFromSearch(search), [search]);
  // The one caller that folds the URL into the thread's remembered strip. The
  // chat header renders inside this route and reads the same store, so it sees
  // the result in the same pass.
  const rightPanel = useReconciledRightPanelTabs(currentThreadKey, {
    urlActiveTab,
    urlClosed,
    urlDiffTarget,
    availableTabs,
    defaultVisible,
  });
  const hideSidebar = useCallback(() => {
    hideRightPanel(currentThreadKey);
    navigateToTab(null);
  }, [currentThreadKey, navigateToTab]);
  const messageSubagentThroughParent = useCallback(
    (agentName: string) => {
      if (!threadRef) {
        return;
      }
      const composerDrafts = useComposerDraftStore.getState();
      const currentPrompt = composerDrafts.getComposerDraft(threadRef)?.prompt ?? "";
      const relayPrompt = `Please send this message to ${agentName}: `;
      composerDrafts.setPrompt(
        threadRef,
        currentPrompt.trim().length > 0 ? `${currentPrompt}\n\n${relayPrompt}` : relayPrompt,
      );
      setComposerFocusRequest((request) => request + 1);
      if (shouldUseDiffSheet) {
        hideSidebar();
      }
    },
    [hideSidebar, shouldUseDiffSheet, threadRef],
  );
  // The resize handle's own reopen. Lands on the tab this thread was left on,
  // or on the launcher when nothing is open — never on a bare panel.
  const showSidebar = useCallback(() => {
    const { activeTab: nextTab, diffTarget: nextDiffTarget } = showRightPanel(
      currentThreadKey,
      availableTabs,
    );
    if (nextTab !== null) {
      navigateToTab(nextTab, nextTab === "diff" ? nextDiffTarget : null);
    }
  }, [availableTabs, currentThreadKey, navigateToTab]);
  const sidebarAutoHidden = useAutoHideRightPanelSheet({
    enabled: shouldUseDiffSheet,
    resetKey: currentThreadKey,
    panelState: urlActiveTab !== null ? "1" : undefined,
    // A diff deep link is worth landing on even where it covers the
    // conversation; the two list surfaces are not.
    blocked: urlActiveTab === "diff",
    onAutoHide: hideSidebar,
  });
  const sidebarVisible = rightPanel.visible && !sidebarAutoHidden;
  const openTabs = rightPanel.openTabs;
  const activeTab = sidebarVisible ? rightPanel.activeTab : null;
  const diffTarget = rightPanel.diffTarget;
  const diffOpen = activeTab === "diff";
  const sourceControlOpen = activeTab === "sourceControl";
  const pullRequestOpen = activeTab === "pullRequest";
  const agentsOpen = activeTab === "agents";
  const mediaOpen = activeTab === "media";
  const threadsOpen = activeTab === "threads";
  const deviceOpen = activeTab === "device";
  const deviceOpenRef = useRef(deviceOpen);
  useEffect(() => {
    deviceOpenRef.current = deviceOpen;
  }, [deviceOpen]);
  const isPhoneLayout = useIsMobile();
  // An agent booting, opening, or driving a device brings the Device tab up for
  // whoever is watching the thread (or when they switch back to it). Device state
  // is followed globally by DeviceSync and here while the thread is on screen.
  const deviceTabAvailable = availableTabs.includes("device");
  const deviceState = useDeviceState(threadRef?.environmentId ?? null, deviceTabAvailable);
  // Shared once-per-turn reveal key across boot, session, and activity: stays stable
  // while the turn runs and after it settles, and advances when a new turn starts.
  const deviceRevealTurnKey = serverThread?.activeTurnId ?? serverThread?.latestTurnId ?? "idle";
  const applyAgentDeviceReveal = useCallback(
    (reveal: AgentDeviceReveal) => {
      if (!threadRef || !deviceTabAvailable || currentThreadKey === null) return;
      if (
        reveal.environmentId !== threadRef.environmentId ||
        reveal.threadId !== threadRef.threadId
      ) {
        return;
      }
      const latestState = readDeviceState(threadRef.environmentId);
      if (!latestState || !isAgentDeviceRevealStillActive(latestState, reveal)) {
        consumePendingAgentDeviceReveal(currentThreadKey);
        return;
      }
      // On phone/narrow viewports the right panel is a sheet covering the chat, so don't cover it.
      // Preselect the device without consuming the pending reveal or spending the turn's auto-open,
      // so widening the window while the device is still active opens the inline Device tab.
      if (shouldUseDiffSheet) {
        selectThreadDevice(currentThreadKey, reveal.deviceId, {
          recordOrder: reveal.kind !== "booting",
        });
        return;
      }
      consumePendingAgentDeviceReveal(currentThreadKey);
      // Match DeviceFloatingWindow's effective visibility (floats are hidden on phone layouts).
      const currentFloat = isPhoneLayout ? null : readDeviceFloat(currentThreadKey);
      const floatingThisDevice =
        currentFloat !== null &&
        currentFloat.deviceId === reveal.deviceId &&
        threadDeviceSessions(latestState, threadRef.threadId).some(
          (session) => session.deviceId === currentFloat.deviceId,
        );
      if (floatingThisDevice) {
        markDeviceRevealHandledForTurn(currentThreadKey, deviceRevealTurnKey);
        return;
      }
      if (hasHandledDeviceRevealForTurn(currentThreadKey, deviceRevealTurnKey)) {
        // Respect closing or switching tabs during the same turn; only follow another device
        // when the user is already watching the Device tab.
        if (deviceOpenRef.current) {
          selectThreadDevice(currentThreadKey, reveal.deviceId, {
            recordOrder: reveal.kind !== "booting",
          });
        }
        return;
      }
      markDeviceRevealHandledForTurn(currentThreadKey, deviceRevealTurnKey);
      selectThreadDevice(currentThreadKey, reveal.deviceId, {
        recordOrder: reveal.kind !== "booting",
      });
      focusRightPanelTab(currentThreadKey, "device");
      navigateToTab("device");
    },
    [
      currentThreadKey,
      deviceRevealTurnKey,
      deviceTabAvailable,
      isPhoneLayout,
      navigateToTab,
      shouldUseDiffSheet,
      threadRef,
    ],
  );
  useEffect(() => {
    if (!threadRef || !deviceTabAvailable || currentThreadKey === null) return;
    return onAgentDeviceReveal(applyAgentDeviceReveal);
  }, [applyAgentDeviceReveal, currentThreadKey, deviceTabAvailable, threadRef]);
  const deviceStateLoaded = deviceState !== null;
  useEffect(() => {
    if (!threadRef || !deviceTabAvailable || currentThreadKey === null || !deviceStateLoaded) {
      return;
    }
    const pending = peekPendingAgentDeviceReveal(currentThreadKey);
    if (pending !== null) applyAgentDeviceReveal(pending);
  }, [applyAgentDeviceReveal, currentThreadKey, deviceStateLoaded, deviceTabAvailable, threadRef]);
  // A device floating over the chat (docs/design/devices.md). "Open in right
  // panel" docks it on its chip in the Device tab, the way an agent opens one.
  const deviceFloat = useDeviceFloat(currentThreadKey);
  const openFloatingDeviceInPanel = useCallback(
    (deviceId: string) => {
      if (currentThreadKey === null) return;
      dockDeviceFloat(currentThreadKey);
      selectThreadDevice(currentThreadKey, deviceId);
      focusRightPanelTab(currentThreadKey, "device");
      navigateToTab("device");
    },
    [currentThreadKey, navigateToTab],
  );
  // A published source outlives the navigation for a frame or two, so the rail
  // only trusts one that names the thread it is rendering.
  const agentsSource =
    agentsPanelSource && agentsPanelSource.threadId === threadRef?.threadId
      ? agentsPanelSource
      : null;
  const deviceLive =
    deviceTabAvailable &&
    deviceState !== null &&
    threadRef !== null &&
    hasLiveAgentDeviceWork(deviceState, threadRef.threadId);
  const liveTabs = useMemo<ReadonlyArray<RightPanelTab>>(() => {
    const live: RightPanelTab[] = [];
    if (agentsSource && hasRunningAgentActivity(agentsSource)) live.push("agents");
    if (deviceLive) live.push("device");
    return live;
  }, [agentsSource, deviceLive]);
  // A fresh delegation surfaces the Agents tab: in the background (live node
  // only) when the user is mid-something on another tab, and focused when the
  // sidebar had nothing better to show and the "Agents panel" setting lets the
  // sidebar open itself. The edge detector owns what counts as a fresh spawn
  // and runs whatever the setting says, so turning the setting on mid-batch
  // opens nothing late; closing the tab or hiding the sidebar while those
  // agents still run is a choice this effect does not override, and sheet
  // layouts opt out entirely — there the panel would cover the conversation.
  const agentsRunning = liveTabs.includes("agents");
  const agentsKnown = agentsSource !== null && agentsSource.hydrated;
  const autoOpenAgentsPanel = useSettings((settings) => settings.autoOpenAgentsPanel);
  const agentsAutoOpenRef = useRef<AgentsAutoOpenEdge>({ threadKey: null, sawIdle: false });
  useEffect(() => {
    const spawned = advanceAgentsAutoOpenEdge(agentsAutoOpenRef.current, {
      threadKey: currentThreadKey,
      agentsKnown,
      agentsRunning,
    });
    if (!spawned || shouldUseDiffSheet || !availableTabs.includes("agents")) {
      return;
    }
    if (autoOpenAgentsTab(currentThreadKey, autoOpenAgentsPanel) === "agents") {
      navigateToTab("agents");
    }
  }, [
    agentsKnown,
    agentsRunning,
    autoOpenAgentsPanel,
    availableTabs,
    currentThreadKey,
    navigateToTab,
    shouldUseDiffSheet,
  ]);
  // The thread's media, for the launcher's Media row: the same listing the
  // Media tab opens on, so the row and the tab agree. Read only while the
  // launcher is on screen; a turn landing changes the revision and so the key.
  // A message (a reply, your attachment) can share a picture between turns.
  const mediaTurnsRevision = `${turnSummariesRevision(serverThread?.turnDiffSummaries ?? null)}:${serverThread?.messageCount ?? 0}`;
  const launcherMediaListing = useQuery(
    projectMediaQueryOptions({
      environmentId: threadRef?.environmentId ?? null,
      projectId: serverThread?.projectId ?? null,
      threadId: threadRef?.threadId ?? null,
      revision: mediaTurnsRevision,
      enabled: sidebarVisible && activeTab === null && availableTabs.includes("media"),
    }),
  );
  const launcherMediaEntries = launcherMediaListing.data?.entries;
  const launcherChatMedia = launcherMediaListing.data?.chat;
  const launcherMediaCounts = useMemo(
    () =>
      launcherMediaEntries
        ? countMediaByKind([...launcherMediaEntries, ...(launcherChatMedia ?? [])])
        : null,
    [launcherChatMedia, launcherMediaEntries],
  );
  const launcherDeviceState = useMemo(() => {
    if (!deviceTabAvailable || !deviceState || !deviceState.enabled || !threadRef) return null;
    const openCount = deviceState.sessions.filter(
      (session) => session.threadId === threadRef.threadId,
    ).length;
    const bootedCount = deviceState.devices.filter((device) => device.booted).length;
    const runningCount =
      deviceState.hostStatus === "ready"
        ? bootedCount > 0
          ? bootedCount
          : deviceState.incompletePlatforms.length === 0
            ? 0
            : null
        : null;
    const agentStatus = activeAgentDeviceStatus(deviceState, threadRef.threadId);
    const activeLabel = agentStatus?.phase === "running" ? agentStatus.label : null;
    return { openCount, runningCount, activeLabel };
  }, [deviceState, deviceTabAvailable, threadRef]);
  // What the launcher's rows say. Only assembled while the launcher is the
  // thing on screen, since that is the only place it is read.
  const launcherSurfaceStates = useRightPanelLauncherStates({
    enabled: sidebarVisible && activeTab === null,
    environmentId: threadRef?.environmentId ?? null,
    cwd: sourceControlTarget?.cwd ?? null,
    diffTarget,
    // The same per-turn diffs the diff panel's mode picker lists, so a clean
    // tree with committed turn diffs behind it never reads as nothing to review.
    turnDiffSummaries: serverThread?.turnDiffSummaries ?? null,
    agents: agentsSource,
    pullRequest: leadPullRequestTarget?.pullRequest ?? null,
    media: launcherMediaCounts,
    device: launcherDeviceState,
  });
  // Opening the Diff tab with nothing remembered means this thread's working
  // tree, which is also the freshest thing to look at, so it gets re-read.
  const activateDiffTab = useCallback(
    (target: RightPanelDiffTarget | null) => {
      const resolved: RightPanelDiffTarget = target ?? { diffMode: "workingTree" };
      if (resolved.diffMode === "workingTree" && sourceControlTarget) {
        void invalidateGitWorkingTreeDiffQueries(queryClient, sourceControlTarget);
      }
      markDiffOpened();
      retargetRightPanelDiff(currentThreadKey, resolved);
      navigateToTab("diff", resolved);
    },
    [currentThreadKey, markDiffOpened, navigateToTab, queryClient, sourceControlTarget],
  );
  const selectTab = useCallback(
    (tab: RightPanelTab) => {
      if (tab === "diff") {
        activateDiffTab(diffTarget);
        return;
      }
      focusRightPanelTab(currentThreadKey, tab);
      navigateToTab(tab);
    },
    [activateDiffTab, currentThreadKey, diffTarget, navigateToTab],
  );
  // Which one the Pull request tab shows: the one the URL names while the
  // thread still has it (the sidebar's tag, the palette, a composer row, a
  // transcript link or the tab's own switcher put it there), else the lead.
  const urlPullRequestNumber = search.pullRequestNumber ?? null;
  const pullRequestTabTarget =
    threadPullRequests.find((target) => target.reference.number === urlPullRequestNumber) ??
    leadPullRequestTarget ??
    null;
  const openPullRequestTab = useCallback(
    (number: number) => {
      if (!threadRef) {
        return;
      }
      focusRightPanelTab(currentThreadKey, "pullRequest");
      void navigate({
        replace: true,
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
        search: (previous) => pullRequestTabSearchParams(previous, number),
      });
    },
    [currentThreadKey, navigate, threadRef],
  );
  // What a transcript link to one of these opens. Only the ones the tab can
  // show are offered, so a link never lands on the tab's fallback.
  // The panel's tabs in the palette, through the same selector the tab row
  // uses so the URL follows, and the thread's pull request.
  const leadPullRequestNumber = leadPullRequestTarget?.reference.number ?? null;
  usePanelTabCommands(availableTabs, selectTab);
  useCommandHandlers({
    // Only where there is one to open: a command that lands on "this thread
    // has no pull request" is a dead end the palette should not offer.
    "thread.pullRequest": leadPullRequestNumber !== null && {
      title: `Open pull request #${leadPullRequestNumber}`,
      keywords: [`#${leadPullRequestNumber}`],
      run: () => openPullRequestTab(leadPullRequestNumber),
    },
  });
  const threadPullRequestLinks = useMemo<ThreadPullRequestLinks | null>(
    () =>
      threadPullRequests.length === 0
        ? null
        : {
            pullRequests: threadPullRequests.map(({ pullRequest }) => ({
              number: pullRequest.number,
              url: pullRequest.url,
            })),
            open: openPullRequestTab,
          },
    [openPullRequestTab, threadPullRequests],
  );
  // Closing a row is per pull request: a thread that moves on to another one
  // gets a row back for it. The thread keeps the closed ones, and the Pull
  // request tab brings one back.
  const composerPullRequestDismissalHolds = useComposerPullRequestDismissalHolds();
  const threadDismissedPullRequests = serverThread?.dismissedPullRequests;
  const pullRequestTabTargetNumber = pullRequestTabTarget?.reference.number ?? null;
  const showPullRequestTabRowAboveComposer =
    threadRef &&
    pullRequestTabTargetNumber !== null &&
    isComposerPullRequestDismissed({
      holds: composerPullRequestDismissalHolds,
      threadRef,
      pullRequestNumber: pullRequestTabTargetNumber,
      serverDismissed: threadDismissedPullRequests,
    })
      ? () => setComposerPullRequestDismissed(threadRef, pullRequestTabTargetNumber, false)
      : undefined;
  const activeProjectTitle = activeProject?.name ?? null;
  // The app setting is the default; a thread that has said otherwise wins.
  const wrapUpOnSettledDefault = useSettings(
    (settings) => settings.wrapUpThreadsOnPullRequestSettled,
  );
  const threadWrapUpOnSettled = useUiStateStore((store) =>
    currentThreadKey === null
      ? undefined
      : store.threadWrapUpOnPullRequestSettledById[currentThreadKey],
  );
  // What the server weighs before it merges, besides the pull request: it
  // passes over a thread whose agent is mid-turn, since the agent may be about
  // to push, or waiting on the user, and waits for local commits to reach the
  // host. The thread's summary carries the open questions and plans.
  const threadPullRequestHold = useStore((store) => {
    const summary = selectSidebarThreadSummaryByRef(store, threadRef);
    return summary === undefined ? null : composerPullRequestThreadHold(summary);
  });
  const threadUnpushedCommits = pullRequestGitStatus.data?.aheadCount ?? 0;
  // Where the checkout last saw its branch pushed, so the row can tell a read
  // of its pull request from before the push. Only for the pull request on
  // the branch the checkout is standing on: any other has another upstream.
  const threadCheckoutBranch = pullRequestGitStatus.data?.refName ?? null;
  const threadPushedHead = pullRequestGitStatus.data?.upstreamHeadSha ?? null;
  const threadPullRequestAutoFix = serverThread?.pullRequestAutoFix ?? false;
  const threadPullRequestAutoMerge = serverThread?.pullRequestAutoMerge ?? null;
  const composerPullRequests = useMemo<ReadonlyArray<ComposerPullRequest>>(() => {
    if (!threadRef || currentThreadKey === null) {
      return NO_COMPOSER_PULL_REQUESTS;
    }
    const rows = threadPullRequests.flatMap(({ pullRequest, reference, own }) => {
      if (
        isComposerPullRequestDismissed({
          holds: composerPullRequestDismissalHolds,
          threadRef,
          pullRequestNumber: reference.number,
          serverDismissed: threadDismissedPullRequests,
        })
      ) {
        return [];
      }
      // Every switch a row sets belongs to its pull request, so it stays with
      // that one when the checkout moves to another branch; the thread takes
      // on one it does not hold yet by number. The thread's own switches, for
      // whatever pull request its checkout's branch has, are what a thread set
      // before that. The row on that branch reads both, and a change moves
      // the thread's own over to the pull request.
      const linked = threadLinkedPullRequests?.find((entry) => entry.number === reference.number);
      const linkedAutoFix = linked?.autoFix ?? false;
      const linkedAutoMerge = linked?.autoMerge ?? null;
      const ownAutoFix = own && threadPullRequestAutoFix;
      const ownAutoMerge = own ? threadPullRequestAutoMerge : null;
      const target = { number: reference.number, url: pullRequest.url };
      const row: ComposerPullRequest = {
        environmentId: threadRef.environmentId,
        reference,
        pullRequest,
        pushedHead:
          own && pullRequest.headBranch !== null && pullRequest.headBranch === threadCheckoutBranch
            ? threadPushedHead
            : null,
        projectTitle: activeProjectTitle,
        onOpen: () => openPullRequestTab(reference.number),
        onDismiss: () => setComposerPullRequestDismissed(threadRef, reference.number, true),
        // Each change is sent whatever the switch read before it: a click can
        // come before the read model has caught up with the one before. A
        // computer still on an older version takes the row on the thread's
        // own branch only as the thread's own switches, so they stay there.
        autoFix: {
          checked: ownAutoFix || linkedAutoFix,
          onChange: (next: boolean) => {
            if (own && !switchesByNumber(threadRef)) {
              void setThreadPullRequestAutoFix(threadRef, next, null);
              return;
            }
            void setThreadPullRequestAutoFix(threadRef, next, target);
            if (ownAutoFix) {
              void setThreadPullRequestAutoFix(threadRef, false, null);
            }
          },
        },
        autoMerge: ownAutoMerge ?? linkedAutoMerge,
        onAutoMergeChange: (next) => {
          if (own && !switchesByNumber(threadRef)) {
            void setThreadPullRequestAutoMerge(threadRef, next, null);
            // Turned off, it also clears the one set while this pull request
            // was linked from another branch, as that version's app did.
            if (next === null && linkedAutoMerge !== null) {
              void setThreadPullRequestAutoMerge(threadRef, null, target);
            }
            return;
          }
          void setThreadPullRequestAutoMerge(threadRef, next, target);
          if (ownAutoMerge !== null) {
            void setThreadPullRequestAutoMerge(threadRef, null, null);
          }
        },
        threadHold: threadPullRequestHold,
        // The thread's checkout is on its own branch, so only that pull
        // request can have commits there waiting to be pushed.
        unpushedCommits: own ? threadUnpushedCommits : 0,
        wrapUpOnSettled: threadWrapUpOnSettled ?? wrapUpOnSettledDefault,
        onWrapUpOnSettledChange: (next: boolean) => {
          useUiStateStore.getState().setThreadWrapUpOnPullRequestSettled(currentThreadKey, next);
        },
      };
      return [row];
    });
    return rows.length === 0 ? NO_COMPOSER_PULL_REQUESTS : rows;
  }, [
    activeProjectTitle,
    composerPullRequestDismissalHolds,
    currentThreadKey,
    openPullRequestTab,
    threadPullRequestHold,
    threadCheckoutBranch,
    threadDismissedPullRequests,
    threadLinkedPullRequests,
    threadPullRequestAutoFix,
    threadPullRequestAutoMerge,
    threadPullRequests,
    threadPushedHead,
    threadRef,
    threadUnpushedCommits,
    threadWrapUpOnSettled,
    wrapUpOnSettledDefault,
  ]);
  const closeTab = useCallback(
    (tab: RightPanelTab) => {
      const nextTab = closeRightPanelTab(currentThreadKey, tab);
      navigateToTab(nextTab, nextTab === "diff" ? diffTarget : null);
    },
    [currentThreadKey, diffTarget, navigateToTab],
  );
  // "Go to turn N" and "Go to message" from the Media tab: the chat at the
  // reply of the turn that last changed a file, or the message that shared a
  // picture, in whichever thread it was. Another thread opens with its own
  // Media tab beside it; on a phone the sheet steps aside so the message is
  // what shows.
  const goToMediaChat = useCallback(
    (entry: MediaChatTarget) => {
      if (!threadRef) {
        return;
      }
      const target = scopeThreadRef(threadRef.environmentId, entry.threadId);
      const sameThread = entry.threadId === threadRef.threadId;
      const focus = entry.messageId
        ? { focusMessageId: entry.messageId, focusRequest: newCommandId() }
        : {};
      if (!sameThread && !shouldUseDiffSheet) {
        focusRightPanelTab(`${target.environmentId}:${target.threadId}`, "media");
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target),
        search: (previous) => ({
          ...(shouldUseDiffSheet
            ? rightPanelTabSearchParams(previous, null)
            : sameThread
              ? previous
              : rightPanelTabSearchParams(previous, "media")),
          ...focus,
        }),
      });
    },
    [navigate, shouldUseDiffSheet, threadRef],
  );
  // A row of the Threads tab: that thread, with its own Threads tab beside it
  // so the board stays in view while the user works down it. On a phone the
  // sheet steps aside so the thread is what shows.
  const openThreadFromBoard = useCallback(
    (target: ScopedThreadRef) => {
      if (!threadRef) {
        return;
      }
      const sameThread =
        target.environmentId === threadRef.environmentId && target.threadId === threadRef.threadId;
      if (sameThread) {
        if (shouldUseDiffSheet) {
          hideSidebar();
        }
        return;
      }
      if (!shouldUseDiffSheet) {
        focusRightPanelTab(scopedThreadKey(target), "threads");
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(target),
        search: (previous) =>
          rightPanelTabSearchParams(previous, shouldUseDiffSheet ? null : "threads"),
      });
    },
    [hideSidebar, navigate, shouldUseDiffSheet, threadRef],
  );
  // Reorder touches only the strip's remembered order; the URL owns the
  // active tab, and that does not change here.
  const reorderTab = useCallback(
    (tab: RightPanelTab, toIndex: number) => {
      moveRightPanelTab(currentThreadKey, tab, toIndex);
    },
    [currentThreadKey],
  );
  // Warm the lazy diff chunk while source control is open: a file click is
  // the most likely next action, and the Suspense skeleton reads as jank.
  useEffect(() => {
    if (!sourceControlOpen) {
      return;
    }
    return schedulePreloadDiffPanel();
  }, [sourceControlOpen]);
  const prefetchWorkingTreeDiff = useCallback(() => {
    preloadDiffPanel();
    markDiffWarm();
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
  }, [diffIgnoreWhitespace, markDiffWarm, queryClient, sourceControlTarget]);

  useEffect(() => {
    if (!threadRef || !bootstrapComplete) {
      return;
    }

    if (!routeThreadExists && environmentHasAnyThreads) {
      // Home says why it opened instead of the thread the link named.
      useDraftScreenNoticeStore.getState().show({
        text: "That thread is no longer available.",
        target: { kind: "home" },
      });
      void navigate({ to: "/", replace: true });
    }
  }, [bootstrapComplete, environmentHasAnyThreads, navigate, routeThreadExists, threadRef]);

  useEffect(() => {
    if (!threadRef || !serverThreadHasPromotableActivity || !draftThread?.promotedTo) {
      return;
    }
    finalizePromotedDraftThreadByRef(threadRef);
  }, [draftThread?.promotedTo, serverThreadHasPromotableActivity, threadRef]);

  if (!threadRef || !bootstrapComplete || !routeThreadExists) {
    // On hosted (phone) sessions the only content source is the relay
    // bootstrap, so a refreshed deep link lands here with nothing loaded yet.
    // Rendering nothing reads as a broken empty page; show the same loading
    // surface the index route uses until the bootstrap resolves the thread.
    if (authGateState.status === "hosted-static" && !bootstrapComplete) {
      return hostedRouteState?.kind === "link-not-paired" ? (
        <HostedStaticLinkNotPairedState
          pairedElsewhere={hostedRouteState.pairedElsewhere}
          threadRef={threadRef}
        />
      ) : (
        <HostedStaticLoadingState label={hostedRouteState?.label ?? null} />
      );
    }
    return null;
  }

  // Every tab in the strip stays mounted, hidden rather than unmounted, so
  // tabbing away and back never drops a list's scroll position, a worker pool
  // or a highlight cache. The diff also mounts on hover intent over a file row,
  // before its tab exists, so the chunk is warm by the time the click lands.
  const shouldRenderDiffContent = openTabs.includes("diff") || hasOpenedDiff || diffPanelWarm;
  const rightPanelContent = (
    <>
      {openTabs.includes("agents") ? (
        <div className={cn("h-full w-full min-w-0 flex-col", agentsOpen ? "flex" : "hidden")}>
          <Suspense
            fallback={<p className="px-3 py-3 text-xs text-muted-foreground">Loading agents…</p>}
          >
            <AgentsPanel
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              subagents={agentsSource?.subagents ?? EMPTY_SUBAGENTS}
              subagentRuns={agentsSource?.subagentRuns}
              history={agentsSource?.history ?? EMPTY_SUBAGENT_HISTORY}
              providerInstanceId={agentsSource?.providerInstanceId}
              providerLabel={agentsSource?.providerLabel}
              turnInFlight={agentsSource?.turnInFlight ?? false}
              activeTurnId={agentsSource?.activeTurnId ?? null}
              turnStartedAt={agentsSource?.turnStartedAt ?? null}
              hydrated={agentsSource?.hydrated ?? false}
              threadCwd={agentsSource?.threadCwd}
              embedded
              visible={agentsOpen}
              workflowRuns={agentsSource?.workflowRuns}
              onStopWorkflowRun={agentsSource?.onStopWorkflowRun}
              onStopBackgroundRun={agentsSource?.onStopBackgroundRun ?? noopStopRun}
              onMessageThroughParent={messageSubagentThroughParent}
            />
          </Suspense>
        </div>
      ) : null}
      {openTabs.includes("media") && serverThread ? (
        <div className={cn("h-full w-full min-w-0 flex-col", mediaOpen ? "flex" : "hidden")}>
          <Suspense
            fallback={<p className="px-3 py-3 text-xs text-muted-foreground">Loading media…</p>}
          >
            <MediaPanel
              environmentId={threadRef.environmentId}
              projectId={serverThread.projectId}
              threadId={threadRef.threadId}
              isGeneralChat={isGeneralChatThread}
              turnsRevision={mediaTurnsRevision}
              visible={mediaOpen}
              onGoToChat={goToMediaChat}
            />
          </Suspense>
        </div>
      ) : null}
      {openTabs.includes("threads") && serverThread ? (
        <div className={cn("h-full w-full min-w-0 flex-col", threadsOpen ? "flex" : "hidden")}>
          <Suspense
            fallback={<p className="px-3 py-3 text-xs text-muted-foreground">Loading threads…</p>}
          >
            <ProjectBoardPanel
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              projectId={serverThread.projectId}
              onOpenThread={openThreadFromBoard}
            />
          </Suspense>
        </div>
      ) : null}
      {openTabs.includes("device") && serverThread && currentThreadKey !== null ? (
        <div className={cn("h-full w-full min-w-0 flex-col", deviceOpen ? "flex" : "hidden")}>
          <Suspense
            fallback={<p className="px-3 py-3 text-xs text-muted-foreground">Loading devices…</p>}
          >
            <DevicePanel
              key={currentThreadKey}
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              threadKey={currentThreadKey}
              visible={deviceOpen}
              onComposerHandoff={() => setComposerFocusRequest((request) => request + 1)}
            />
          </Suspense>
        </div>
      ) : null}
      {openTabs.includes("sourceControl") ? (
        <div
          className={cn("h-full w-full min-w-0 flex-col", sourceControlOpen ? "flex" : "hidden")}
        >
          <Suspense
            fallback={<p className="px-3 py-3 text-xs text-muted-foreground">Loading source…</p>}
          >
            <SourceControlPanel
              target={sourceControlTarget}
              activeThreadRef={threadRef}
              embedded
              onPrefetchDiff={prefetchWorkingTreeDiff}
              onOpenDiff={(filePath?: string) => {
                activateDiffTab({
                  diffMode: "workingTree",
                  ...(filePath ? { diffFilePath: filePath } : {}),
                });
              }}
              {...(availableTabs.includes("pullRequest")
                ? { onOpenPullRequest: () => selectTab("pullRequest") }
                : {})}
              {...(!serverThread && draftThread
                ? { onActiveBranchChange: handleDraftSourceControlBranchChange }
                : {})}
            />
          </Suspense>
        </div>
      ) : null}
      {openTabs.includes("pullRequest") ? (
        <div className={cn("h-full w-full min-w-0 flex-col", pullRequestOpen ? "flex" : "hidden")}>
          {pullRequestTabTarget ? (
            <>
              <ThreadPullRequestSwitcher
                numbers={threadPullRequests.map(({ reference }) => reference.number)}
                selected={pullRequestTabTarget.reference.number}
                onSelect={openPullRequestTab}
                onShowAboveComposer={showPullRequestTabRowAboveComposer}
              />
              <div className="flex min-h-0 flex-1 flex-col">
                <LazyPullRequestDetailPanel
                  // One panel per pull request, so nothing it holds carries across.
                  key={`${pullRequestTabTarget.reference.repository}#${pullRequestTabTarget.reference.number}`}
                  environmentId={threadRef.environmentId}
                  reference={pullRequestTabTarget.reference}
                  context="thread"
                  composerTarget={threadRef}
                  onComposerHandoff={() => setComposerFocusRequest((request) => request + 1)}
                />
              </div>
            </>
          ) : (
            <Empty>
              <EmptyHeader>
                <EmptyDescription>No pull request on this branch yet.</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                {/* The New PR action lives in Source; sending the user there
                    beats repeating it on a surface that has nothing to show. */}
                <Button variant="outline" size="sm" onClick={() => selectTab("sourceControl")}>
                  Open the Source tab
                </Button>
              </EmptyContent>
            </Empty>
          )}
        </div>
      ) : null}
      {shouldRenderDiffContent ? (
        <div className={cn("h-full w-full min-w-0 flex-col", diffOpen ? "flex" : "hidden")}>
          <LazyDiffPanel mode={shouldUseDiffSheet ? "sheet" : "sidebar"} />
        </div>
      ) : null}
    </>
  );
  // Hidden means gone, not merely off-canvas: a mounted Source tab keeps
  // polling git, and neither layout unmounts its children on its own.
  const rightPanelChrome = !sidebarVisible ? null : (
    <ChatRightPanel
      openTabs={openTabs}
      availableTabs={availableTabs}
      activeTab={activeTab}
      liveTabs={liveTabs}
      launcherSurfaceStates={launcherSurfaceStates}
      onSelectTab={selectTab}
      onCloseTab={closeTab}
      onReorderTab={reorderTab}
      {...(shouldUseDiffSheet ? { onDismiss: hideSidebar } : {})}
    >
      {rightPanelContent}
    </ChatRightPanel>
  );

  const deviceFloatingWindow =
    deviceFloat && deviceTabAvailable && serverThread && currentThreadKey !== null ? (
      <Suspense fallback={null}>
        <DeviceFloatingWindow
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          threadKey={currentThreadKey}
          onOpenInPanel={openFloatingDeviceInPanel}
          onComposerHandoff={() => setComposerFocusRequest((request) => request + 1)}
        />
      </Suspense>
    ) : null;

  if (!shouldUseDiffSheet) {
    return (
      <>
        <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
          <ThreadPullRequestLinkContext.Provider value={threadPullRequestLinks}>
            <PullRequestHoverCardProvider
              environmentId={threadRef.environmentId}
              threadPullRequests={hoverCardPullRequests}
            >
              <ChatView
                environmentId={threadRef.environmentId}
                threadId={threadRef.threadId}
                onDiffPanelOpen={markDiffOpened}
                composerFocusRequest={composerFocusRequest}
                composerPullRequests={composerPullRequests}
                routeKind="server"
              />
            </PullRequestHoverCardProvider>
          </ThreadPullRequestLinkContext.Provider>
          {deviceFloatingWindow}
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
        <ThreadPullRequestLinkContext.Provider value={threadPullRequestLinks}>
          <PullRequestHoverCardProvider
            environmentId={threadRef.environmentId}
            threadPullRequests={hoverCardPullRequests}
          >
            <ChatView
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              onDiffPanelOpen={markDiffOpened}
              composerFocusRequest={composerFocusRequest}
              composerPullRequests={composerPullRequests}
              routeKind="server"
            />
          </PullRequestHoverCardProvider>
        </ThreadPullRequestLinkContext.Provider>
        {deviceFloatingWindow}
      </SidebarInset>
      <RightPanelSheet
        open={sidebarVisible}
        onClose={hideSidebar}
        size={diffOpen ? "default" : "rail"}
      >
        {rightPanelChrome}
      </RightPanelSheet>
      <LazyFileViewerOverlay />
    </>
  );
}

/**
 * Whether the thread's computer takes pull request switches by number on
 * every row (`pullRequestSwitchesByNumber`), read when a switch is clicked.
 */
function switchesByNumber(threadRef: ScopedThreadRef): boolean {
  return (
    readEnvironmentDescriptor(threadRef.environmentId)?.capabilities.pullRequestSwitchesByNumber ===
    true
  );
}

export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  validateSearch: (search) => parseDiffRouteSearch(search),
  search: {
    middlewares: [
      retainSearchParams<DiffRouteSearch>(["diff", "diffMode", "diffTurnId", "diffFilePath"]),
    ],
  },
  component: ChatThreadRouteView,
});
