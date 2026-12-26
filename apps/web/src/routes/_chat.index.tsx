import { scopedProjectKey, scopeThreadRef } from "@threadlines/client-runtime";
import type { ThreadId } from "@threadlines/contracts";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";

import { ChatIndexLoading, useChatIndexState } from "../components/ChatLoading";
import { usePickUps } from "../components/chat/PickUp";
import { HomeDraftView } from "../components/HomeDraftView";
import { NoActiveThreadState } from "../components/NoActiveThreadState";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import {
  readLastVisitedThreadRoute,
  resolveRestorableThreadRoute,
} from "../lastVisitedThreadRoute";
import { isLaunchVisitConsumed, markLaunchVisitConsumed, readLaunchFolder } from "../launchVisit";
import { selectThreadShellByRef, useStore } from "../store";
import { isElectron } from "../env";
import { getPrimaryKnownEnvironment } from "../environments/primary";
import { useServerWelcome } from "../rpc/serverState";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import { isFirstLaunchOfLaterDay, noteOpenedOn, today } from "../gettingStarted";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { getClientSettings, useClientSettingsHydrated } from "../hooks/useSettings";
import { useFirstRunSetupGate, useSetupEnvironmentId } from "../components/setup/firstRunGateState";
import { resolveChatIndexLanding } from "./-chatIndexState";

const LAUNCH_WAIT_MS = 1_000;

function ChatIndexRouteView() {
  const indexState = useChatIndexState();
  const setupGate = useFirstRunSetupGate(useSetupEnvironmentId());

  // A first run goes to setup (the chat layout's redirect) instead of opening
  // a draft it would only leave again.
  return indexState.kind === "ready" && setupGate !== "pending" ? (
    <DefaultProjectDraftRedirect />
  ) : (
    <ChatIndexLoading />
  );
}

/**
 * What `/` resolves to once the workspace has loaded.
 *
 * The launch visit redirects into work: the last thread or draft this
 * environment had open when it still exists, else a fresh draft in the folder
 * Threadlines was started from or the default project. A folder it was started
 * from for the first time comes before the last thread. Every visit after that is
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
  // The server's welcome names the folder it was started from. The desktop app
  // is never started from one, and the hosted app has no server of its own.
  const hasWelcome = useServerWelcome() !== null;
  const isWelcomed = hasWelcome || isElectron || getPrimaryKnownEnvironment() === null;
  // Neither may hold a launch up for long: it opens the last thread, then.
  const [stoppedWaiting, setStoppedWaiting] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setStoppedWaiting(true), LAUNCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const canLaunch = (settingsHydrated && isWelcomed) || stoppedWaiting;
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
    const launchFolder = readLaunchFolder();
    if (isLaterDay && defaultProjectRef && pickUps.length > 0 && !launchFolder) {
      setLaunchSettled(true);
      return;
    }
    const entry = readLastVisitedThreadRoute(activeEnvironmentId);
    const lastDraft =
      entry?.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(entry.draftId as DraftId)
        : null;
    const lastThread =
      entry?.kind === "server"
        ? selectThreadShellByRef(
            useStore.getState(),
            scopeThreadRef(activeEnvironmentId, entry.threadId as ThreadId),
          )
        : undefined;
    const lastProjectId = (lastThread ?? lastDraft)?.projectId;
    // A chat already open in the new folder can have words in it: keep that one.
    if (launchFolder?.isNew && lastProjectId !== launchFolder.projectRef.projectId) {
      void handleNewThread(launchFolder.projectRef, { replace: true, focusComposer: false });
      return;
    }
    const restored = resolveRestorableThreadRoute({
      entry,
      environmentId: activeEnvironmentId,
      serverThreadExists: lastThread !== undefined,
      draftThreadExists: lastDraft !== null,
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
    const projectRef = launchFolder?.projectRef ?? defaultProjectRef;
    if (projectRef) {
      // The app opened this draft, not the user: it leaves the keyboard alone.
      void handleNewThread(projectRef, { replace: true, focusComposer: false });
      return;
    }
    setLaunchSettled(true);
  });

  useEffect(() => {
    openLastVisitedOrDefaultDraft();
  }, [activeEnvironmentId, canLaunch, defaultProjectKey]);

  // The launch visit keeps the loading view up while its redirect resolves; a
  // deliberate visit, or a launch that had nowhere to go, is Home.
  switch (
    resolveChatIndexLanding({
      isLaunchVisit,
      launchSettled,
      hasProjects: defaultProjectRef !== null,
    })
  ) {
    case "redirecting":
      return <ChatIndexLoading />;
    case "first-run":
      return <NoActiveThreadState />;
    case "home":
      return <HomeDraftView />;
  }
}

export const Route = createFileRoute("/_chat/")({
  component: ChatIndexRouteView,
});
