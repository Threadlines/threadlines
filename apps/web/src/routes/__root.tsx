import {
  type DesktopTaskbarStatusInput,
  type DesktopTaskbarThreadSummary,
  type ScheduledAttention,
  type ScopedThreadRef,
  type ServerLifecycleWelcomePayload,
} from "@threadlines/contracts";
import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import {
  Outlet,
  createRootRouteWithContext,
  type ErrorComponentProps,
  type MakeRouteMatchUnion,
  useMatches,
  useRouter,
} from "@tanstack/react-router";
import { Suspense, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { QueryClient, useQueryClient } from "@tanstack/react-query";

import { APP_DISPLAY_NAME } from "../branding";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { CommandPalette, preloadCommandPaletteDialog } from "../components/CommandPalette";
import { preloadDestinationLists } from "../components/sidebar/destinationLists";
import { PushAlertsRuntime } from "../pushAlerts/PushAlertsRuntime";
import { AlertSoundRuntime } from "../components/AlertSoundRuntime";
import { GettingStartedRuntime } from "../components/sidebar/GettingStartedList";
import { BrowserProfileReconciler } from "../components/desktop/BrowserProfileReconciler";
import { DesktopRootDialogsHost } from "../components/desktop/DesktopRootDialogsHost";
import { ThreadDeleteDialogHost } from "../components/ThreadDeleteDialog";
import {
  preloadProjectSetupDialog,
  ProjectSetupDialogHost,
} from "../components/ProjectSetupDialog";
import { preloadThreadMoveDialog, ThreadMoveDialogHost } from "../components/ThreadMoveDialog";
import { MoveThreadsDialogHost, preloadMoveThreadsDialog } from "../components/MoveThreadsDialog";
import {
  DeviceRenameDialogHost,
  preloadDeviceRenameDialog,
} from "../components/DeviceRenameDialog";
import {
  preloadThreadRenameDialog,
  ThreadRenameDialogHost,
} from "../components/ThreadRenameDialog";
import { preloadThreadPlaceDialog, ThreadPlaceDialogHost } from "../components/ThreadPlaceDialog";
import { PictureDialogsHost } from "../components/chat/PictureDialogs";
import {
  announceUpdateOnce,
  preloadWhatsNewDialog,
  WhatsNewDialogHost,
} from "../components/WhatsNewDialog";
import {
  ConnectComputerDialogHost,
  preloadConnectComputerDialog,
} from "../components/settings/connections/JoinComputerDialog";
import {
  preloadReportProblemDialog,
  ReportProblemDialog,
  ReportProblemDialogHost,
  useReportProblemMenuAction,
} from "../components/ReportProblemDialog";
import {
  ExpandedImageViewerHost,
  preloadExpandedImageDialog,
} from "../components/chat/ExpandedImageViewerHost";
import {
  preloadProviderSignInDialog,
  ProviderSignInDialogHost,
} from "../components/chat/ProviderSignInDialog";
import { OutsideAgentsHost } from "../components/outsideAgents/OutsideAgentsHost";
import { preloadOutsideAgentDialog } from "../components/outsideAgents/outsideAgentDialog";
import { ProviderUpdateProgress } from "../components/ProviderUpdateProgress";
import { AppReloadingState, AppReloadNeededState } from "../components/ConnectionStatusStates";
import { FirstRunCover } from "../components/setup/FirstRunCover";
import {
  WebSocketConnectionCoordinator,
  WebSocketConnectionSurface,
} from "../components/WebSocketConnectionSurface";
import { Button } from "../components/ui/button";
import {
  failureNotice,
  AnchoredToastProvider,
  stackedThreadToast,
  ToastProvider,
  toastManager,
} from "../components/ui/toast";
import { resolveAndPersistPreferredEditor } from "../editorPreferences";
import {
  countActiveScheduledTasks,
  countWorkingScheduledRuns,
  ScheduledTasksSync,
  useScheduledTasksStore,
} from "../lib/scheduledTasksState";
import { isElectron } from "../env";
import { preloadContextMenu, readLocalApi } from "../localApi";
import { refreshSourceControlDiscoveryAfterReconnect } from "../lib/sourceControlDiscoveryState";
import { useFirstPageLoaded } from "../hooks/useFirstPageLoaded";
import { InboxThreadsProvider, useInboxThreads } from "../hooks/useInboxThreads";
import { useUnreachableComputers } from "../lib/unreachableComputers";
import { useSettings } from "../hooks/useSettings";
import { isUnreadFinishedWork } from "../components/Sidebar.logic";
import { attentionCompletionAt } from "@threadlines/shared/threadFiling";
import { toSortableTimestamp } from "../lib/threadSort";
import { createTaskbarWork, taskbarThreadKey } from "../lib/taskbarStatus";
import type { SidebarThreadSummary } from "../types";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "../logicalProject";
import {
  clearServerConfig,
  getServerConfig,
  getServerConfigUpdatedNotification,
  ServerConfigUpdatedNotification,
  setServerConfigSnapshot,
  startServerStateSync,
  useServerConfig,
  useServerConfigUpdatedSubscription,
  useServerWelcomeSubscription,
} from "../rpc/serverState";
import {
  describedAwaitedTasks,
  formatAwaitedTasks,
  isWaitingOnBackgroundTasks,
} from "../sessionShellLogic";
import {
  type AppState,
  isThreadOnPrimaryEnvironment,
  selectBootstrapCompleteForActiveEnvironment,
  selectRunningSidebarThreadsAcrossEnvironments,
  useStore,
} from "../store";
import { selectBusyTerminals, useTerminalStateStore } from "../terminalStateStore";
import { useUiStateStore } from "../uiStateStore";
import { syncBrowserChromeColor } from "../theme/themeStore";
import { ThemeRuntime, useDesktopThemeEvents } from "../theme/ThemeRuntime";
import { lazyWithPreload } from "../lib/lazyWithPreload";
import { OptionalChunk } from "../lib/OptionalChunk";
import { ThemeTrialBar } from "../components/theme/ui/ThemeTrialBar";
import {
  ensureEnvironmentConnectionBootstrapped,
  getPrimaryEnvironmentConnection,
  getPreferredSavedEnvironmentRecord,
  waitForSavedEnvironmentRegistryHydration,
  startEnvironmentConnectionService,
  bindThreadRowIntentPrewarm,
  startRelayJoinWatchers,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { startChatReadsSync } from "../environments/chatReads/chatReads";
import { startComputerLinksSync } from "../environments/links/computerLinks";
import { startProjectSetupsSync } from "../environments/projectSetups/projectSetups";
import { startComputerStallsSync } from "../environments/stalls/computerStalls";
import { ComputerStallNotices } from "../components/ComputerStallNotices";
import { DeviceSync } from "../components/device/deviceState";
import { configureClientTracing } from "../observability/clientTracing";
import {
  ensurePrimaryEnvironmentReady,
  getPrimaryKnownEnvironment,
  resolveInitialServerAuthGateState,
  updatePrimaryEnvironmentDescriptor,
  usePrimaryEnvironmentId,
} from "../environments/primary";
import { hasHostedPairingRouteIntent, isHostedStaticApp } from "../hostedPairing";
import { readLaunchThreadRef } from "../launchThread";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { resolveThreadRouteRef } from "../threadRoutes";
import {
  isStaleBuildError,
  resolveStaleBuildRecovery,
  STALE_BUILD_RECHECK_MS,
  type StaleBuildRecovery,
} from "../staleBuild";

// Every thread's browser pages and this window's browser connection for
// agents: the desktop app only, since the web build has no `<webview>`. A
// chunk of its own, so a browser tab or a phone never downloads it; the
// desktop app fetches it as it starts, beside everything else.
const BrowserHostLayerLazy = lazyWithPreload(() =>
  import("../components/browser/BrowserHostLayer").then((module) => module.BrowserHostLayer),
);
if (isElectron) {
  void BrowserHostLayerLazy.preload();
}

// What covers the app while its computer can't be reached: the hosted app only,
// which fetches it as it starts, beside everything else.
const SavedEnvironmentConnectionOverlayLazy = lazyWithPreload(() =>
  import("../components/SavedEnvironmentConnectionOverlay").then(
    (module) => module.SavedEnvironmentConnectionOverlay,
  ),
);
if (isHostedStaticApp()) {
  void SavedEnvironmentConnectionOverlayLazy.preload();
}

// The theme library's sync across computers: after first paint, never at startup.
const ThemeLibrarySyncLazy = lazyWithPreload(() =>
  import("../themeLibrary/themeLibraryState").then((module) => module.ThemeLibrarySync),
);

// Shows once, days after the first use and only in a quiet moment.
const GitHubStarPromptRuntimeLazy = lazyWithPreload(() =>
  import("../components/GitHubStarPromptRuntime").then((module) => module.GitHubStarPromptRuntime),
);

// The launch notices about updates to agents and to git tools.
const ProviderUpdateLaunchNotificationLazy = lazyWithPreload(() =>
  import("../components/ProviderUpdateLaunchNotification").then(
    (module) => module.ProviderUpdateLaunchNotification,
  ),
);

const SourceControlToolUpdateLaunchNotificationLazy = lazyWithPreload(() =>
  import("../components/SourceControlToolUpdateLaunchNotification").then(
    (module) => module.SourceControlToolUpdateLaunchNotification,
  ),
);

const LowSpaceNoticesLazy = lazyWithPreload(() =>
  import("../components/fleet/storage/LowSpaceNotices").then((module) => module.LowSpaceNotices),
);

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
}>()({
  beforeLoad: async ({ location }) => {
    if (
      (location.pathname === "/pair" &&
        hasHostedPairingRouteIntent(new URL(window.location.href))) ||
      // The join page strips its secret from the address bar on arrival, so
      // the path alone keeps it in place; with no link it says to rescan.
      location.pathname === "/join"
    ) {
      return {
        authGateState: {
          status: "hosted-pairing",
        } as const,
      };
    }

    if (isHostedStaticApp(new URL(window.location.href))) {
      await waitForSavedEnvironmentRegistryHydration();
      return {
        authGateState: {
          status: "hosted-static",
        } as const,
      };
    }

    const [, authGateState] = await Promise.all([
      ensurePrimaryEnvironmentReady(),
      resolveInitialServerAuthGateState(),
    ]);
    return {
      authGateState,
    };
  },
  component: RootRouteView,
  // Never a loading view of its own: the router would keep it up until the page
  // is ready, over the frame. The splash screen covers this part (router.ts).
  pendingMs: Number.POSITIVE_INFINITY,
  errorComponent: RootRouteErrorView,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

function RootRouteView() {
  const router = useRouter();
  // The page the outlet is drawing: the root's child route, or none while it
  // draws the not-found page (an unmatched address keeps the nearest route as
  // a match). A navigation moves the location first and swaps the page only
  // once the next one has loaded, so the shell around the outlet follows
  // this: picked from the location, it would be taken away from under a page
  // that still needs it.
  const shownRouteId = useMatches({
    select: (matches) => (matches[0]?._notFound ? undefined : matches[1]?.routeId),
  });
  const { authGateState } = Route.useRouteContext();
  useDesktopThemeEvents();
  const primaryEnvironmentAuthenticated = authGateState.status === "authenticated";

  useEffect(() => {
    // Read the surface after the outlet switches, even when the next route loads late.
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        syncBrowserChromeColor({ onlyIfChanged: true });
      });
    };
    const unsubscribe = router.subscribe("onRendered", schedule);
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      attributeFilter: ["class", "data-theme", "data-theme-version", "data-glass"],
    });
    schedule();
    return () => {
      unsubscribe();
      observer.disconnect();
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [router]);

  if (shownRouteId === "/pair") {
    return <Outlet />;
  }

  if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
    return <Outlet />;
  }

  // Setup takes the whole window: no sidebar, but the same services, toasts
  // and command palette (its folder picker runs there).
  const appShell = (
    <CommandPalette>
      {shownRouteId === "/setup" ? (
        <Outlet />
      ) : (
        <>
          <AppSidebarLayout>
            <Outlet />
          </AppSidebarLayout>
          <FirstRunCover />
        </>
      )}
    </CommandPalette>
  );

  return (
    <ToastProvider>
      <AnchoredToastProvider>
        {/* A theme's live art behind the window, and the desktop's theme events. */}
        <ThemeRuntime />
        {/* Mounted before connection bootstraps and menu listeners so early
            Electron SSH password prompts and quit-after-moves resends buffer
            while the lazy dialog chunk loads. */}
        <DesktopRootDialogsHost />
        {primaryEnvironmentAuthenticated ? <AuthenticatedTracingBootstrap /> : null}
        {primaryEnvironmentAuthenticated ? <ServerStateBootstrap /> : null}
        <EnvironmentConnectionManagerBootstrap />
        <AppShellIdlePreloads />
        <PushAlertsRuntime />
        <InboxThreadsProvider>
          <AlertSoundRuntime />
          <DeviceSync />
          {isElectron ? <DesktopTaskbarStatusSync /> : null}
          {/* Hosted clients receive schedule approvals from their paired computers. */}
          <ScheduledTasksSync />
          {primaryEnvironmentAuthenticated ? (
            <OptionalChunk>
              <ThemeLibrarySyncLazy.Component />
            </OptionalChunk>
          ) : null}
          {/* The Keep bar every theme trial shows, the import dialog, theme file drops. */}
          <ThemeTrialBar />
          {isElectron ? <BrowserProfileReconciler /> : null}
          {/* Plain Suspense: the browser panel needs it, so a failure shows. */}
          {isElectron ? (
            <Suspense fallback={null}>
              <BrowserHostLayerLazy.Component />
            </Suspense>
          ) : null}
          <ThreadDeleteDialogHost />
          <ThreadMoveDialogHost />
          <MoveThreadsDialogHost />
          <ProjectSetupDialogHost />
          <ThreadRenameDialogHost />
          <ThreadPlaceDialogHost />
          <PictureDialogsHost />
          <DeviceRenameDialogHost />
          <ConnectComputerDialogHost />
          <WhatsNewDialogHost />
          <ReportProblemDialogHost />
          <ExpandedImageViewerHost />
          <ProviderSignInDialogHost />
          {primaryEnvironmentAuthenticated ? <OutsideAgentsHost /> : null}
          <HostedStaticEnvironmentBootstrap />
          {primaryEnvironmentAuthenticated ? <EventRouter /> : null}
          {/* Not over first-run setup: the one chance would go to a screen about something else. */}
          {shownRouteId !== "/setup" ? <WhatsNewNotice /> : null}
          {primaryEnvironmentAuthenticated && shownRouteId !== "/setup" ? (
            <OptionalChunk>
              <GitHubStarPromptRuntimeLazy.Component />
            </OptionalChunk>
          ) : null}
          <GettingStartedRuntime />
          {primaryEnvironmentAuthenticated ? (
            <OptionalChunk>
              <ProviderUpdateLaunchNotificationLazy.Component />
            </OptionalChunk>
          ) : null}
          <ProviderUpdateProgress />
          {primaryEnvironmentAuthenticated ? (
            <OptionalChunk>
              <SourceControlToolUpdateLaunchNotificationLazy.Component />
            </OptionalChunk>
          ) : null}
          {primaryEnvironmentAuthenticated ? <WebSocketConnectionCoordinator /> : null}
          <ComputerStallNotices />
          {shownRouteId !== "/setup" ? (
            <OptionalChunk>
              <LowSpaceNoticesLazy.Component />
            </OptionalChunk>
          ) : null}
          {primaryEnvironmentAuthenticated ? (
            <WebSocketConnectionSurface>{appShell}</WebSocketConnectionSurface>
          ) : (
            appShell
          )}
        </InboxThreadsProvider>
        {authGateState.status === "hosted-static" ? <HostedStaticServerStateBridge /> : null}
        {/* Plain Suspense: without it the app wouldn't say why nothing loads, so a failure shows. */}
        {authGateState.status === "hosted-static" ? (
          <Suspense fallback={null}>
            <SavedEnvironmentConnectionOverlayLazy.Component />
          </Suspense>
        ) : null}
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

function describeWorking(count: number): string {
  return count === 1 ? "1 thread is working" : `${count} threads are working`;
}

function describeCompleted(count: number): string {
  return count === 1 ? "1 thread completed" : `${count} threads completed`;
}

// Bounds the taskbar status IPC payload; the desktop menu shows fewer and
// summarizes the rest.
const TASKBAR_MENU_THREAD_LIMIT = 20;

// How long nothing must run before the taskbar says the work is done. Work
// hands over with a gap of a few hundred milliseconds (a queued message, or a
// child thread's answer, starts the next turn just after one ends), and a
// "completed" flash in that gap would be a false alarm.
const TASKBAR_COMPLETION_SETTLE_MS = 1_500;

/** The threads at work, leaving out what a computer out of reach was last doing. */
function selectRunningTaskbarThreads(
  state: AppState,
  unreachableComputers: ReadonlySet<string>,
): DesktopTaskbarThreadSummary[] {
  const running = selectRunningSidebarThreadsAcrossEnvironments(state).filter(
    (thread) => !unreachableComputers.has(thread.environmentId),
  );
  return running.map((thread) => {
    const summary = {
      threadId: thread.id,
      environmentId: thread.environmentId,
      title: thread.title,
    };
    if (!isWaitingOnBackgroundTasks(thread.latestTurn, thread.session)) {
      return { ...summary, state: "running" as const };
    }
    const awaitedTasks = describedAwaitedTasks(thread.session);
    const waitingOn = awaitedTasks ? formatAwaitedTasks(awaitedTasks) : null;
    return { ...summary, state: "waiting" as const, ...(waitingOn ? { waitingOn } : {}) };
  });
}

/** Most recently finished first, so the menu leads with what just landed. */
function compareByCompletion(left: SidebarThreadSummary, right: SidebarThreadSummary): number {
  return (
    (toSortableTimestamp(attentionCompletionAt(right) ?? undefined) ?? 0) -
    (toSortableTimestamp(attentionCompletionAt(left) ?? undefined) ?? 0)
  );
}

/**
 * Keeps the desktop app's Dock, taskbar and menu bar item in step with the
 * threads: how many are running, and how many finished without the user
 * opening them yet. That second count is the inbox's own unread finished work,
 * so it holds while the user is in the app looking elsewhere, and drops as
 * each thread is opened, here or on another device.
 */
function DesktopTaskbarStatusSync() {
  // Subscribe to a compact signature so re-renders happen only when the
  // running set or what a running thread shows changes: its title, whether it
  // works or waits, and what it waits on.
  const unreachableComputers = useUnreachableComputers();
  const runningThreadsSignature = useStore((state) =>
    selectRunningTaskbarThreads(state, unreachableComputers)
      .map(
        (thread) =>
          `${taskbarThreadKey(thread)}:${thread.state}:${thread.waitingOn ?? ""}:${thread.title}`,
      )
      .join("|"),
  );
  const { entries, generalChatEntries, sidebarThreads } = useInboxThreads();
  // Capture can change the result without changing a single title or badge count.
  const checks = new Map<string, ScheduledAttention>();
  for (const thread of sidebarThreads) {
    if (thread.scheduledAttention) checks.set(taskbarThreadKey(thread), thread.scheduledAttention);
  }
  const checksSignature = [...checks]
    .map(([key, check]) => `${key}:${check.previousCompletedAt}:${check.quiet}`)
    .join("|");
  const unreadThreads = [...entries, ...generalChatEntries]
    .filter((entry) => isUnreadFinishedWork({ isDone: false, ...entry }))
    .map((entry) => entry.thread)
    .toSorted(compareByCompletion)
    .map((thread): DesktopTaskbarThreadSummary => ({
      threadId: thread.id,
      environmentId: thread.environmentId,
      title: thread.title,
      state: "completed",
    }));
  const unreadThreadsSignature = unreadThreads
    .map((thread) => `${taskbarThreadKey(thread)}:${thread.title}`)
    .join("|");
  // Quitting stops only this computer's threads, so the desktop app is told
  // how many of the running ones are local.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // And this computer's active schedules: they keep it awake when the user
  // asked for that, and quitting stops them.
  const activeScheduledTaskCount = useScheduledTasksStore((state) =>
    primaryEnvironmentId === null
      ? 0
      : countActiveScheduledTasks(state.byEnvironment[primaryEnvironmentId]),
  );
  // Its scheduled runs at work keep it awake too, a one-time task's included.
  const workingScheduledRunCount = useScheduledTasksStore((state) =>
    primaryEnvironmentId === null
      ? 0
      : countWorkingScheduledRuns(state.byEnvironment[primaryEnvironmentId]),
  );
  // Quitting stops this computer's terminals too: a busy one makes it ask.
  const localBusyTerminalCount = useTerminalStateStore(
    (state) => selectBusyTerminals(state, primaryEnvironmentId).length,
  );
  const hadRunningThreadRef = useRef(false);
  const [work] = useState(createTaskbarWork);
  const lastStatusInputRef = useRef<DesktopTaskbarStatusInput | null>(null);
  const completionSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastStatusKeyRef = useRef<string | null>(null);

  const setTaskbarStatus = useEffectEvent((status: DesktopTaskbarStatusInput) => {
    const bridge = window.desktopBridge;
    if (!bridge?.setTaskbarStatus) {
      return;
    }
    const input: DesktopTaskbarStatusInput = {
      ...status,
      activeScheduledTaskCount,
      workingScheduledRunCount,
    };

    const threadsKey = (input.threads ?? [])
      .map(
        (thread) =>
          `${taskbarThreadKey(thread)}:${thread.state}:${thread.waitingOn ?? ""}:${thread.title}`,
      )
      .join("|");
    const statusKey = `${input.status}:${input.notifyCompletion ?? ""}:${input.checkingOnly ?? ""}:${input.description ?? ""}:${input.runningThreadCount ?? ""}:${input.localRunningThreadCount ?? ""}:${input.localBusyTerminalCount ?? ""}:${input.completedThreadCount ?? ""}:${input.activeScheduledTaskCount ?? ""}:${input.workingScheduledRunCount ?? ""}:${threadsKey}`;
    lastStatusInputRef.current = input;
    if (lastStatusKeyRef.current === statusKey) {
      return;
    }
    lastStatusKeyRef.current = statusKey;
    void bridge.setTaskbarStatus(input).catch(() => {
      lastStatusKeyRef.current = null;
    });
  });

  const syncTaskbarStatus = useEffectEvent(() => {
    const runningThreads = selectRunningTaskbarThreads(useStore.getState(), unreachableComputers);

    if (runningThreads.length > 0) {
      if (completionSettleTimerRef.current !== null) {
        clearTimeout(completionSettleTimerRef.current);
        completionSettleTimerRef.current = null;
      }
      hadRunningThreadRef.current = true;
      const menu = work.working(unreadThreads, runningThreads, checks);
      setTaskbarStatus({
        status: "working",
        checkingOnly: menu.checkingOnly,
        runningThreadCount: runningThreads.length,
        localRunningThreadCount: runningThreads.filter((thread) =>
          isThreadOnPrimaryEnvironment(thread, primaryEnvironmentId),
        ).length,
        localBusyTerminalCount,
        completedThreadCount: menu.completedThreadCount,
        description: describeWorking(runningThreads.length),
        threads: menu.threads.slice(0, TASKBAR_MENU_THREAD_LIMIT),
      });
      return;
    }

    if (hadRunningThreadRef.current) {
      // Keep showing the work until nothing has run for a moment; the next
      // turn of a handover cancels this.
      if (completionSettleTimerRef.current === null) {
        completionSettleTimerRef.current = setTimeout(() => {
          completionSettleTimerRef.current = null;
          settleTaskbarStatus();
        }, TASKBAR_COMPLETION_SETTLE_MS);
      }
      // The status waits out the settle, but what quitting would stop and
      // what keeps the computer awake can't.
      const last = lastStatusInputRef.current;
      if (
        last !== null &&
        (last.localBusyTerminalCount !== localBusyTerminalCount ||
          last.activeScheduledTaskCount !== activeScheduledTaskCount ||
          last.workingScheduledRunCount !== workingScheduledRunCount)
      ) {
        setTaskbarStatus({ ...last, localBusyTerminalCount });
      }
      return;
    }

    const completion = work.settled(checks);
    if (unreadThreads.length === 0) {
      setTaskbarStatus({
        status: "idle",
        description: "No threads are working",
        localBusyTerminalCount,
        threads: [],
      });
      return;
    }
    setTaskbarStatus({
      status: "completed",
      ...completion,
      localBusyTerminalCount,
      completedThreadCount: unreadThreads.length,
      description: describeCompleted(unreadThreads.length),
      threads: unreadThreads.slice(0, TASKBAR_MENU_THREAD_LIMIT),
    });
  });

  /** Nothing has run for the settle time: say the work is done. */
  const settleTaskbarStatus = useEffectEvent(() => {
    if (selectRunningTaskbarThreads(useStore.getState(), unreachableComputers).length === 0) {
      hadRunningThreadRef.current = false;
    }
    syncTaskbarStatus();
  });

  useEffect(() => {
    syncTaskbarStatus();
  }, [
    activeScheduledTaskCount,
    checksSignature,
    localBusyTerminalCount,
    primaryEnvironmentId,
    runningThreadsSignature,
    unreadThreadsSignature,
    workingScheduledRunCount,
  ]);

  useEffect(
    () => () => {
      if (completionSettleTimerRef.current !== null) {
        clearTimeout(completionSettleTimerRef.current);
        completionSettleTimerRef.current = null;
      }
      setTaskbarStatus({ status: "idle", description: "No threads are working" });
    },
    [],
  );

  return null;
}

/**
 * The hosted app's active computer: the first saved one, and another when the
 * user disconnects the one it is on.
 */
function HostedStaticEnvironmentBootstrap() {
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const activeDisconnected = useSavedEnvironmentRegistryStore(
    (state) =>
      activeEnvironmentId !== null && state.byId[activeEnvironmentId]?.disconnectedByUser === true,
  );
  const preferredEnvironmentId = useSavedEnvironmentRegistryStore(
    () => getPreferredSavedEnvironmentRecord()?.environmentId ?? null,
  );

  useEffect(() => {
    if (getPrimaryKnownEnvironment() || preferredEnvironmentId === null) {
      return;
    }
    if (activeEnvironmentId !== null && !activeDisconnected) {
      return;
    }
    useStore.getState().setActiveEnvironmentId(preferredEnvironmentId);
  }, [activeDisconnected, activeEnvironmentId, preferredEnvironmentId]);

  return null;
}

/**
 * The hosted app has no backend of its own, so app-level server state (used by
 * settings, provider status, and extensions) mirrors the paired computer the
 * user is currently looking at. Without this those surfaces wait forever on a
 * config snapshot that can never arrive.
 */
function HostedStaticServerStateBridge() {
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const serverConfig = useSavedEnvironmentRuntimeStore((state) =>
    activeEnvironmentId ? (state.byId[activeEnvironmentId]?.serverConfig ?? null) : null,
  );

  useEffect(() => {
    if (!serverConfig) {
      clearServerConfig();
      return;
    }
    setServerConfigSnapshot(serverConfig);
  }, [serverConfig]);

  return null;
}

function RootRouteErrorView(props: ErrorComponentProps) {
  return isStaleBuildError(props.error) ? <StaleBuildErrorView /> : <RouteErrorView {...props} />;
}

/**
 * A part of the app failed to load because the page outlived its build (see
 * staleBuild.ts). Trying again can't fetch it, so this reloads on its own
 * once the app can be reached, checking again while it can't.
 */
function StaleBuildErrorView() {
  const [recovery, setRecovery] = useState<StaleBuildRecovery | "checking">("checking");

  useEffect(() => {
    let disposed = false;
    let checking = false;
    const stopWatching = () => {
      window.clearInterval(intervalId);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", checkWhenShown);
    };
    async function check() {
      if (checking) {
        return;
      }
      checking = true;
      const next = await resolveStaleBuildRecovery();
      checking = false;
      if (disposed) {
        return;
      }
      if (next !== "unreachable") {
        stopWatching();
      }
      if (next === "reload") {
        window.location.reload();
      }
      setRecovery(next);
    }
    function checkWhenShown() {
      if (document.visibilityState === "visible") {
        void check();
      }
    }
    // While the app can't be reached: again on a timer, when the device says
    // it is back online, and when the page is shown again.
    const intervalId = window.setInterval(() => void check(), STALE_BUILD_RECHECK_MS);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", checkWhenShown);
    void check();
    return () => {
      disposed = true;
      stopWatching();
    };
  }, []);

  return recovery === "checking" || recovery === "reload" ? (
    <AppReloadingState />
  ) : (
    <AppReloadNeededState unreachable={recovery === "unreachable"} />
  );
}

function RouteErrorView({ error, reset }: ErrorComponentProps) {
  const message = errorMessage(error);
  const details = errorDetails(error);
  // This screen replaces the root and its dialog host, so it keeps its own.
  const [reporting, setReporting] = useState(false);
  const startReport = useCallback(() => setReporting(true), []);
  useReportProblemMenuAction(startReport);

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-4 py-10 text-foreground sm:px-6">
      <div className="pointer-events-none absolute inset-0 opacity-80">
        <div className="absolute inset-x-0 top-0 h-44 bg-[radial-gradient(44rem_16rem_at_top,color-mix(in_srgb,var(--color-red-500)_16%,transparent),transparent)]" />
        <div className="absolute inset-0 bg-[linear-gradient(145deg,color-mix(in_srgb,var(--background)_90%,var(--color-black))_0%,var(--background)_55%)]" />
      </div>

      <section className="relative w-full max-w-xl rounded-2xl border border-border/80 bg-card/90 p-6 shadow-2xl shadow-black/20 backdrop-blur-md sm:p-8">
        <p className="text-[11px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          {APP_DISPLAY_NAME}
        </p>
        <h1 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">
          Something went wrong.
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{message}</p>

        <div className="mt-5 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => reset()}>
            Try again
          </Button>
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            Reload app
          </Button>
          <Button size="sm" variant="outline" onClick={startReport}>
            Report this
          </Button>
        </div>

        <details className="group mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55">
          <summary className="cursor-pointer list-none px-3 py-2 text-xs font-medium text-muted-foreground">
            <span className="group-open:hidden">Show error details</span>
            <span className="hidden group-open:inline">Hide error details</span>
          </summary>
          <pre className="max-h-56 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs text-foreground/85">
            {details}
          </pre>
        </details>
      </section>
      <ReportProblemDialog open={reporting} onOpenChange={setReporting} errorText={message} />
    </div>
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return "An unexpected router error occurred.";
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    return "No additional error details are available.";
  }
}

function ServerStateBootstrap() {
  useEffect(() => {
    if (!getPrimaryKnownEnvironment()) {
      return;
    }

    return startServerStateSync(getPrimaryEnvironmentConnection().client.server);
  }, []);

  return null;
}

function AuthenticatedTracingBootstrap() {
  useEffect(() => {
    void configureClientTracing();
  }, []);

  return null;
}

/**
 * The chat this page load opens into, so its detail is requested before any
 * other thread's: the routed thread, or on `/` the thread the launch visit
 * restores (see the index route). Null for drafts, home, settings and setup.
 * A restore target that no longer exists costs one request the shell
 * snapshot then cancels.
 */
function resolveLaunchForegroundThreadRef(
  matches: ReadonlyArray<MakeRouteMatchUnion>,
): ScopedThreadRef | null {
  const leaf = matches.at(-1);
  if (leaf?.routeId === "/_chat/$environmentId/$threadId") {
    return resolveThreadRouteRef(leaf.params);
  }
  return leaf?.routeId === "/_chat/" ? readLaunchThreadRef() : null;
}

function EnvironmentConnectionManagerBootstrap() {
  const queryClient = useQueryClient();
  const router = useRouter();

  useEffect(() => {
    const stopConnections = startEnvironmentConnectionService(queryClient, {
      foregroundThreadRef: resolveLaunchForegroundThreadRef(router.state.matches),
      getForegroundEnvironmentId: () => {
        const leaf = router.state.matches.at(-1);
        if (leaf?.routeId === "/_chat/$environmentId/$threadId") {
          return resolveThreadRouteRef(leaf.params)?.environmentId ?? null;
        }
        if (leaf?.routeId === "/_chat/draft/$draftId") {
          const draft = useComposerDraftStore
            .getState()
            .getDraftSession(DraftId.make(leaf.params.draftId));
          return draft?.environmentId ?? null;
        }
        return getPrimaryKnownEnvironment() ? null : useStore.getState().activeEnvironmentId;
      },
    });
    // Joins waiting for a host's Allow survive restarts; pick them back up.
    const stopRelayJoins = startRelayJoinWatchers();
    // Each connected computer's links, for Fleet, the inbox's link requests
    // and Settings' linked computers.
    const stopComputerLinks = startComputerLinksSync();
    // What agents ask to read of each connected computer's chats, for the
    // card in the chat that asks, the inbox and Settings.
    const stopChatReads = startChatReadsSync();
    // Each connected computer's project setups, for the setup dialog, its
    // toasts and Fleet.
    const stopProjectSetups = startProjectSetupsSync();
    // Each connected computer's latest freeze or sleep, for its notice and Fleet.
    const stopComputerStalls = startComputerStallsSync();
    // Pull request records, the return-to-window refresh and the sidebar's
    // watch (pullRequestBackground.ts), and failed CI runs (ciAlerts.ts),
    // loaded after first paint.
    let stopPullRequestBackground: (() => void) | null = null;
    let stopCiAlerts: (() => void) | null = null;
    let disposed = false;
    const cancelPullRequestBackground = whenIdleAfterFirstPaint(() => {
      void import("../lib/pullRequestBackground")
        .then((module) => {
          if (!disposed) stopPullRequestBackground = module.startPullRequestBackground(queryClient);
        })
        .catch(() => undefined);
      void import("../lib/ciAlerts")
        .then((module) => {
          if (disposed) return;
          stopCiAlerts = module.startCiAlerts({
            pathname: () => router.state.location.pathname,
            open: (href) => void router.navigate({ href }),
          });
        })
        .catch(() => undefined);
    });
    // Thread rows anywhere in the shell carry `data-thread-key`. Bound here
    // rather than by the sidebar, which on a phone unmounts the moment a tap
    // closes it, mid-prewarm.
    const unbindRowIntent = bindThreadRowIntentPrewarm(document);
    return () => {
      unbindRowIntent();
      disposed = true;
      cancelPullRequestBackground();
      stopPullRequestBackground?.();
      stopCiAlerts?.();
      stopComputerStalls();
      stopProjectSetups();
      stopChatReads();
      stopComputerLinks();
      stopRelayJoins();
      stopConnections();
    };
  }, [queryClient, router]);

  return null;
}

/** Deferred past the first paint: on the way to it, these competed with it. */
function whenIdleAfterFirstPaint(task: () => void): () => void {
  let cancelIdle: (() => void) | null = null;
  const frame = window.requestAnimationFrame(() => {
    if (typeof window.requestIdleCallback === "function") {
      const handle = window.requestIdleCallback(task, { timeout: 3_000 });
      cancelIdle = () => window.cancelIdleCallback(handle);
    } else {
      const handle = window.setTimeout(task, 500);
      cancelIdle = () => window.clearTimeout(handle);
    }
  });
  return () => {
    window.cancelAnimationFrame(frame);
    cancelIdle?.();
  };
}

/**
 * Whether the workspace is on screen: its threads have loaded, and so has the
 * page the app opened on. The threads can come first, and what waits for this
 * would share the connection with that page's code.
 */
function useWorkspaceShown(): boolean {
  const workspaceLoaded = useStore(selectBootstrapCompleteForActiveEnvironment);
  const pageLoaded = useFirstPageLoaded();
  return workspaceLoaded && pageLoaded;
}

/**
 * The thread page, which a launch into a draft or home would otherwise wait for
 * on its first switch to a thread, then the new-thread page, then the parts a
 * chat opens without (chatLazyParts): in the order they are likely wanted.
 */
async function preloadChatCode(router: ReturnType<typeof useRouter>): Promise<void> {
  try {
    await router.loadRouteChunk(router.routesById["/_chat/$environmentId/$threadId"]);
    await router.loadRouteChunk(router.routesById["/_chat/draft/$draftId"]);
    const { preloadChatParts } = await import("../components/chat/chatLazyParts");
    await preloadChatParts();
  } catch {
    // Each is fetched again when something needs it.
  }
}

/**
 * Fetches code the first interactions need once the workspace has painted:
 * the chat pages and their parts (preloadChatCode), the command palette's body,
 * so the first shortcut press opens it at once, the pages' sidebar lists, so the
 * first switch from the rail shows its list at once, a browser's right-click
 * menu, and the bodies of the dialogs the menus open (rename, move, set up,
 * connect, sign in) and the one an outside agent's sign-in opens, so they open
 * at once and a web deploy that replaced their files can't fail a later open.
 */
function AppShellIdlePreloads() {
  const router = useRouter();
  const workspaceShown = useWorkspaceShown();

  useEffect(() => {
    if (!workspaceShown) {
      return;
    }
    return whenIdleAfterFirstPaint(() => {
      void preloadChatCode(router);
      preloadCommandPaletteDialog();
      preloadDestinationLists();
      void preloadContextMenu();
      void preloadThreadRenameDialog();
      void preloadThreadPlaceDialog();
      void preloadDeviceRenameDialog();
      void preloadThreadMoveDialog();
      void preloadMoveThreadsDialog();
      void preloadProjectSetupDialog();
      void preloadConnectComputerDialog();
      void preloadProviderSignInDialog();
      void preloadOutsideAgentDialog();
      void preloadWhatsNewDialog();
      void preloadReportProblemDialog();
      void preloadExpandedImageDialog();
    });
  }, [router, workspaceShown]);

  return null;
}

/**
 * The first launch of a newer version says so, once on each device, once the
 * workspace has painted (components/WhatsNewDialog.tsx).
 */
function WhatsNewNotice() {
  const workspaceShown = useWorkspaceShown();

  useEffect(() => {
    if (!workspaceShown) {
      return;
    }
    return whenIdleAfterFirstPaint(() => {
      void announceUpdateOnce().catch((error: unknown) => {
        console.warn("[threadlines] the update notice failed", error);
      });
    });
  }, [workspaceShown]);

  return null;
}

function EventRouter() {
  const setActiveEnvironmentId = useStore((store) => store.setActiveEnvironmentId);
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const seenServerConfigUpdateIdRef = useRef(getServerConfigUpdatedNotification()?.id ?? 0);
  const disposedRef = useRef(false);
  const serverConfig = useServerConfig();

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    // Once the config stream has spoken it names the computer, in order; a
    // welcome may predate a rename since.
    const configured = getServerConfig()?.environment;
    updatePrimaryEnvironmentDescriptor(
      configured?.environmentId === payload.environment.environmentId
        ? configured
        : payload.environment,
    );
    setActiveEnvironmentId(payload.environment.environmentId);
    void refreshSourceControlDiscoveryAfterReconnect({
      environmentId: payload.environment.environmentId,
    });
    void (async () => {
      await ensureEnvironmentConnectionBootstrapped(payload.environment.environmentId);
      if (disposedRef.current) {
        return;
      }

      if (!payload.bootstrapProjectId) {
        return;
      }
      const bootstrapEnvironmentState =
        useStore.getState().environmentStateById[payload.environment.environmentId];
      const bootstrapProject =
        bootstrapEnvironmentState?.projectById[payload.bootstrapProjectId] ?? null;
      const bootstrapProjectKey =
        (bootstrapProject
          ? deriveLogicalProjectKeyFromSettings(bootstrapProject, projectGroupingSettings)
          : null) ??
        (serverConfig?.cwd
          ? derivePhysicalProjectKeyFromPath(payload.environment.environmentId, serverConfig.cwd)
          : null) ??
        scopedProjectKey(
          scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
        );
      useUiStateStore.getState().setProjectExpanded(bootstrapProjectKey, true);
    })().catch(() => undefined);
  });

  const handleServerConfigUpdated = useEffectEvent(
    (notification: ServerConfigUpdatedNotification | null) => {
      if (!notification) return;

      const { id, payload, source } = notification;
      if (id <= seenServerConfigUpdateIdRef.current) {
        return;
      }
      seenServerConfigUpdateIdRef.current = id;
      if (source !== "keybindingsUpdated") {
        return;
      }

      const issue = payload.issues.find((entry) => entry.kind.startsWith("keybindings."));
      if (!issue) {
        return;
      }

      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "keybindings.json has a mistake",
          description: issue.message,
          actionVariant: "outline",
          actionProps: {
            children: "Open keybindings.json",
            onClick: () => {
              const api = readLocalApi();
              if (!api) {
                return;
              }

              void Promise.resolve(serverConfig ?? api.server.getConfig())
                .then((config) => {
                  const editor = resolveAndPersistPreferredEditor(config.availableEditors);
                  if (!editor) {
                    throw new Error("No available editors found.");
                  }
                  return api.shell.openInEditor(config.keybindingsConfigPath, editor);
                })
                .catch((error) => {
                  toastManager.add(
                    failureNotice({
                      title: "Couldn't open keybindings.json",
                      error,
                    }),
                  );
                });
            },
          },
        }),
      );
    },
  );

  useEffect(() => {
    if (!serverConfig) {
      return;
    }

    updatePrimaryEnvironmentDescriptor(serverConfig.environment);
    setActiveEnvironmentId(serverConfig.environment.environmentId);
  }, [serverConfig, setActiveEnvironmentId]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
    };
  }, []);

  useServerWelcomeSubscription(handleWelcome);
  useServerConfigUpdatedSubscription(handleServerConfigUpdated);

  return null;
}
