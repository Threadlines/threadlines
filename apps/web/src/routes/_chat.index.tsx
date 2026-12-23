import { scopedProjectKey, scopeThreadRef } from "@threadlines/client-runtime";
import type { ThreadId } from "@threadlines/contracts";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import {
  ComputersDisconnectedState,
  HostedStaticConnectionErrorState,
  HostedStaticLoadingState,
  HostedStaticOnboardingState,
  WorkspaceLoadingState,
} from "../components/ConnectionStatusStates";
import { usePickUps } from "../components/chat/PickUp";
import { HomeDraftView } from "../components/HomeDraftView";
import { NoActiveThreadState } from "../components/NoActiveThreadState";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import {
  readLastVisitedThreadRoute,
  resolveRestorableThreadRoute,
} from "../lastVisitedThreadRoute";
import { isLaunchVisitConsumed, markLaunchVisitConsumed } from "../launchVisit";
import {
  selectBootstrapCompleteForActiveEnvironment,
  selectProjectsAcrossEnvironments,
  selectThreadExistsByRef,
  useStore,
} from "../store";
import { isFolderLaunch } from "../rpc/serverState";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import { isFirstLaunchOfLaterDay, noteOpenedOn, today } from "../gettingStarted";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { getClientSettings, useClientSettingsHydrated } from "../hooks/useSettings";
import { useFirstRunSetupGate, useSetupEnvironmentId } from "../components/setup/firstRunGateState";
import { deriveChatIndexState, resolveChatIndexLanding } from "./-chatIndexState";

const SETTINGS_WAIT_MS = 1_000;

function ChatIndexRouteView() {
  const { authGateState } = Route.useRouteContext();
  const savedEnvironments = useSavedEnvironmentRegistryStore(
    useShallow((state) => Object.values(state.byId)),
  );
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const environmentStateById = useStore((state) => state.environmentStateById);
  const projectCount = useStore((state) => selectProjectsAcrossEnvironments(state).length);
  const bootstrapComplete = useStore(selectBootstrapCompleteForActiveEnvironment);
  const setupGate = useFirstRunSetupGate(useSetupEnvironmentId());

  const indexState = deriveChatIndexState({
    hostedStatic: authGateState.status === "hosted-static",
    bootstrapComplete,
    savedEnvironments,
    savedEnvironmentRuntimeById,
    environmentStateById,
    projectCount,
  });

  switch (indexState.kind) {
    case "unpaired":
      return <HostedStaticOnboardingState />;
    case "disconnected":
      return <ComputersDisconnectedState environmentIds={indexState.environmentIds} />;
    case "loading":
      return <HostedStaticLoadingState label={indexState.label} />;
    case "workspace-loading":
      return <WorkspaceLoadingState />;
    case "connection-error":
      return (
        <HostedStaticConnectionErrorState label={indexState.label} message={indexState.message} />
      );
    case "ready":
      // A first run goes to setup (the chat layout's redirect) instead of
      // opening a draft it would only leave again.
      return setupGate === "pending" ? <WorkspaceLoadingState /> : <DefaultProjectDraftRedirect />;
  }
}

/**
 * What `/` resolves to once the workspace has loaded.
 *
 * The launch visit redirects into work: the last thread or draft this
 * environment had open when it still exists, else a fresh draft in the default
 * project (the long-standing cold-start behaviour). Every visit after that is
 * a navigation the user chose, and renders Home instead (the first run when
 * there is no project yet). A new install's first launch on a later day is
 * Home too: it lists what was left (chat/PickUp.tsx). The
 * restore record is checked against live state rather than trusted, so a
 * thread deleted elsewhere never strands the shell on a dead route.
 */
function DefaultProjectDraftRedirect() {
  const navigate = useNavigate();
  const { defaultProjectRef, handleNewThread } = useHandleNewThread();
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const defaultProjectKey = defaultProjectRef ? scopedProjectKey(defaultProjectRef) : null;
  // Captured at mount: a mount that begins after the launch moment passed --
  // it is marked the instant any thread or draft route renders, including via
  // the bootstrap welcome payload, which never touches this route -- is a
  // deliberate trip home and must never redirect.
  const [isLaunchVisit] = useState(() => !isLaunchVisitConsumed());
  // Set when the launch visit ended without redirecting anywhere: from then on
  // this mount is Home, even though it began as the launch.
  const [launchSettled, setLaunchSettled] = useState(false);
  const settingsHydrated = useClientSettingsHydrated();
  // Slow storage must not hold a launch up: it opens the last thread, then.
  const [stoppedWaiting, setStoppedWaiting] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setStoppedWaiting(true), SETTINGS_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const canLaunch = settingsHydrated || stoppedWaiting;
  const pickUps = usePickUps();

  const openLastVisitedOrDefaultDraft = useEffectEvent(() => {
    if (!isLaunchVisit || isLaunchVisitConsumed()) {
      return;
    }
    if (!activeEnvironmentId) {
      // Nothing to restore or redirect into yet; the effect re-runs once the
      // environment arrives, still counting as the launch visit.
      return;
    }
    if (!canLaunch) return;
    markLaunchVisitConsumed();
    const day = today();
    const isLaterDay = isFirstLaunchOfLaterDay(getClientSettings().gettingStarted, day);
    noteOpenedOn(day);
    if (isLaterDay && defaultProjectRef && pickUps.length > 0 && !isFolderLaunch()) {
      setLaunchSettled(true);
      return;
    }
    const entry = readLastVisitedThreadRoute(activeEnvironmentId);
    const restored = resolveRestorableThreadRoute({
      entry,
      environmentId: activeEnvironmentId,
      serverThreadExists:
        entry?.kind === "server" && activeEnvironmentId
          ? selectThreadExistsByRef(
              useStore.getState(),
              scopeThreadRef(activeEnvironmentId, entry.threadId as ThreadId),
            )
          : false,
      draftThreadExists:
        entry?.kind === "draft"
          ? useComposerDraftStore.getState().getDraftSession(entry.draftId as DraftId) !== null
          : false,
    });

    if (restored?.kind === "server") {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(restored.threadRef),
        replace: true,
      });
      return;
    }
    if (restored?.kind === "draft") {
      void navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(restored.draftId),
        replace: true,
      });
      return;
    }
    if (defaultProjectRef) {
      // The app opened this draft, not the user: it leaves the keyboard alone.
      void handleNewThread(defaultProjectRef, { replace: true, focusComposer: false });
      return;
    }
    setLaunchSettled(true);
  });

  useEffect(() => {
    openLastVisitedOrDefaultDraft();
  }, [activeEnvironmentId, canLaunch, defaultProjectKey]);

  // The launch visit renders nothing while its redirect resolves; a deliberate
  // visit, or a launch that had nowhere to go, is Home.
  switch (
    resolveChatIndexLanding({
      isLaunchVisit,
      launchSettled,
      hasProjects: defaultProjectRef !== null,
    })
  ) {
    case "redirecting":
      return null;
    case "first-run":
      return <NoActiveThreadState />;
    case "home":
      return <HomeDraftView />;
  }
}

export const Route = createFileRoute("/_chat/")({
  component: ChatIndexRouteView,
});
