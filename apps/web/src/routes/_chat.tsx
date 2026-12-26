import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { Outlet, createFileRoute, redirect, useParams } from "@tanstack/react-router";
import { useEffect } from "react";

import { isKeyboardOwnedByDialog } from "../commands/shortcutBlock";
import { FirstRunSetupRedirect } from "../components/setup/firstRunGateState";
import { useComposerDraftStore } from "../composerDraftStore";
import { wakeSavedEnvironment } from "../environments/runtime";
import { useFirstPageLoaded } from "../hooks/useFirstPageLoaded";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { recordLastVisitedThreadRoute, recordRecentThreadVisit } from "../lastVisitedThreadRoute";
import { markLaunchVisitConsumed } from "../launchVisit";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useStore } from "../store";
import {
  startNewLocalThreadFromContext,
  startNewThreadFromContext,
} from "../lib/chatThreadActions";
import { isTerminalFocused } from "../lib/terminalFocus";
import { resolveShortcutCommand } from "../keybindings";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useServerKeybindings } from "~/rpc/serverState";

function ChatRouteGlobalShortcuts() {
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const selectedThreadKeysSize = useThreadSelectionStore((state) => state.selectedThreadKeys.size);
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread, routeThreadRef } =
    useHandleNewThread();
  const keybindings = useServerKeybindings();
  const terminalOpen = useTerminalStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalState(state.terminalStateByThreadKey, routeThreadRef).terminalOpen
      : false,
  );

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen,
        },
      });

      if (isKeyboardOwnedByDialog()) {
        return;
      }

      if (event.key === "Escape" && selectedThreadKeysSize > 0) {
        event.preventDefault();
        clearSelection();
        return;
      }

      if (command === "chat.newLocal") {
        event.preventDefault();
        event.stopPropagation();
        void startNewLocalThreadFromContext({
          activeDraftThread,
          activeThread,
          defaultProjectRef,
          handleNewThread,
        });
        return;
      }

      if (command === "chat.new") {
        event.preventDefault();
        event.stopPropagation();
        void startNewThreadFromContext({
          activeDraftThread,
          activeThread,
          defaultProjectRef,
          handleNewThread,
        });
      }
    };

    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [
    activeDraftThread,
    activeThread,
    clearSelection,
    handleNewThread,
    keybindings,
    defaultProjectRef,
    selectedThreadKeysSize,
    terminalOpen,
  ]);

  return null;
}

/**
 * Remembers the thread or draft on screen so the next launch can reopen it.
 *
 * Sits on the chat layout rather than in each route because both chat routes
 * count and the record has to look the same either way; a draft carries its
 * environment on the draft session instead of in the URL.
 */
function LastVisitedThreadRouteRecorder() {
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  // Kept as primitives: this component sits above the composer, so anything
  // that changes identity per render would rewrite storage on every keystroke.
  const routeThreadEnvironmentId =
    routeTarget?.kind === "server" ? routeTarget.threadRef.environmentId : null;
  const routeThreadId = routeTarget?.kind === "server" ? routeTarget.threadRef.threadId : null;
  const routeDraftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const draftEnvironmentId = useComposerDraftStore((store) =>
    routeDraftId ? (store.getDraftSession(routeDraftId)?.environmentId ?? null) : null,
  );
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const pageLoaded = useFirstPageLoaded();

  useEffect(() => {
    const id = routeThreadId ? routeThreadEnvironmentId : routeDraftId ? draftEnvironmentId : null;
    if (id) wakeSavedEnvironment(id);
  }, [routeThreadEnvironmentId, routeThreadId, draftEnvironmentId, routeDraftId]);

  useEffect(() => {
    if (routeThreadEnvironmentId && routeThreadId) {
      // Being on any thread means the launch already landed somewhere; a later
      // trip to `/` is deliberate and must render the home surface.
      markLaunchVisitConsumed();
      // Still loading as the app opens: it can be left without ever being seen.
      if (!pageLoaded) return;
      const threadRef = scopeThreadRef(routeThreadEnvironmentId, routeThreadId);
      recordLastVisitedThreadRoute(routeThreadEnvironmentId, { kind: "server", threadRef });
      recordRecentThreadVisit(scopedThreadKey(threadRef));
      return;
    }
    if (routeDraftId) {
      markLaunchVisitConsumed();
      if (!pageLoaded) return;
      recordLastVisitedThreadRoute(draftEnvironmentId ?? activeEnvironmentId, {
        kind: "draft",
        draftId: routeDraftId,
      });
    }
  }, [
    activeEnvironmentId,
    draftEnvironmentId,
    pageLoaded,
    routeDraftId,
    routeThreadEnvironmentId,
    routeThreadId,
  ]);

  return null;
}

function ChatRouteLayout() {
  return (
    <>
      <ChatRouteGlobalShortcuts />
      <LastVisitedThreadRouteRecorder />
      <FirstRunSetupRedirect />
      <Outlet />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: ChatRouteLayout,
  // Part of the app's first files, and never the level that shows as loading, so
  // a loading view belongs to one thread: picking another replaces it at once.
  codeSplitGroupings: [],
  pendingMs: Number.POSITIVE_INFINITY,
});
