import type { ScopedThreadRef } from "@threadlines/contracts";
import { useRouteContext, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";

import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { readLaunchThreadRef } from "../launchThread";
import { useLoadingReveal } from "../lib/loadingReveal";
import { cn } from "../lib/utils";
import {
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  useRightPanelDefaultVisible,
} from "../rightPanelLayout";
import { activeRightPanelTabFromSearch, isRightPanelClosedInSearch } from "../rightPanelTabs";
import {
  type ChatIndexState,
  deriveChatIndexState,
  deriveHostedStaticThreadRouteState,
} from "../routes/-chatIndexState";
import {
  selectBootstrapCompleteForActiveEnvironment,
  selectEnvironmentState,
  selectProjectsAcrossEnvironments,
  selectThreadShellByRef,
  useStore,
} from "../store";
import {
  ComputersDisconnectedState,
  HostedStaticConnectionErrorState,
  HostedStaticLinkNotPairedState,
  HostedStaticLoadingState,
  HostedStaticOnboardingState,
} from "./ConnectionStatusStates";
import { ChatRightPanelInlineSidebar } from "./ChatRightPanelInlineSidebar";
import { COMPOSER_SURFACE_CLASS_NAME } from "./chat/composerSurface";
import { ConversationSkeleton } from "./chat/ConversationSkeleton";
import { useTitleBarRowPresent } from "./sidebar/titleBarSlot";
import { SidebarInset, SidebarOpenTrigger } from "./ui/sidebar";

const NOTHING = () => {};

/** Whether a chat opens with its right panel out, on a window with room for one beside it. */
function useOpensWithRightPanel(): boolean {
  const sheetLayout = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const defaultVisible = useRightPanelDefaultVisible();
  const search = useSearch({ strict: false });
  return (
    !sheetLayout &&
    (activeRightPanelTabFromSearch(search) !== null ||
      (defaultVisible && !isRightPanelClosedInSearch(search)))
  );
}

/**
 * A chat before there is one to show: its code is still downloading, or its
 * computer's threads are. The outline of a conversation over an empty message
 * box, both where the chat puts them, so nothing moves when it arrives: an
 * open right panel's room is kept too. A phone also gets the header: the button
 * to the thread list, and the thread's name once it is known.
 *
 * Part of the startup code, so it can only use what startup already has.
 */
export function ChatLoading({
  threadRef,
  isHome = false,
}: {
  /** The thread that is opening, or null for a new one. */
  readonly threadRef: ScopedThreadRef | null;
  /** Home is opening: a new thread's message box, with no right panel beside it. */
  readonly isHome?: boolean;
}) {
  const { authGateState } = useRouteContext({ from: "__root__" });
  const title = useStore((state) => selectThreadShellByRef(state, threadRef)?.title);
  const workspaceLoaded = useStore(
    (state) => selectEnvironmentState(state, threadRef?.environmentId ?? null).bootstrapComplete,
  );
  const hostedState = useSavedEnvironmentRegistryStore(
    useShallow((state) =>
      threadRef
        ? deriveHostedStaticThreadRouteState({
            environmentId: threadRef.environmentId,
            savedEnvironments: Object.values(state.byId),
          })
        : null,
    ),
  );
  const titleRowPresent = useTitleBarRowPresent();
  const rightPanelOpen = useOpensWithRightPanel() && !isHome;
  const reveal = useLoadingReveal();

  // On hosted (phone) sessions the workspace comes over the relay, which can
  // take a while or never come: they say what they are waiting for.
  if (authGateState.status === "hosted-static" && hostedState !== null && !workspaceLoaded) {
    return hostedState.kind === "link-not-paired" ? (
      <HostedStaticLinkNotPairedState
        pairedElsewhere={hostedState.pairedElsewhere}
        threadRef={threadRef}
      />
    ) : (
      <HostedStaticLoadingState label={hostedState.label} />
    );
  }

  return (
    <>
      <SidebarInset
        className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto"
        data-testid="chat-loading"
      >
        {titleRowPresent ? null : (
          <header className="page-gutters flex items-center gap-1.5 py-2 [--side-gutter:--spacing(3)] sm:gap-2 sm:py-3 sm:[--side-gutter:--spacing(5)]">
            <SidebarOpenTrigger className="size-7 shrink-0" />
            {title ? (
              <h2 className="min-w-0 truncate text-sm font-medium text-foreground">{title}</h2>
            ) : null}
          </header>
        )}
        <div className="loading-reveal flex min-h-0 flex-1 flex-col" style={reveal}>
          <div className="min-h-0 flex-1">
            {threadRef ? <ConversationSkeleton /> : <div role="status" aria-label="Loading chat" />}
          </div>
          {/* The message box's place, with the row of the checkout under it. */}
          <div className="page-gutters pb-[max(var(--safe-area-bottom),0.75rem)] [--side-gutter:--spacing(3)] sm:pb-[max(var(--safe-area-bottom),1rem)] sm:[--side-gutter:--spacing(5)]">
            <div className="mx-auto w-full max-w-4xl p-px">
              <div
                data-testid="chat-loading-message-box"
                className={cn(
                  COMPOSER_SURFACE_CLASS_NAME,
                  "mb-8 h-28 border-border sm:mb-7 sm:h-35",
                )}
              />
            </div>
          </div>
        </div>
      </SidebarInset>
      {rightPanelOpen ? (
        <ChatRightPanelInlineSidebar open onClose={NOTHING} onRequestOpen={NOTHING}>
          {null}
        </ChatRightPanelInlineSidebar>
      ) : null}
    </>
  );
}

/** Where `/` stands: what it waits for, or ready to open something. */
export function useChatIndexState(): ChatIndexState {
  const { authGateState } = useRouteContext({ from: "__root__" });
  const savedEnvironments = useSavedEnvironmentRegistryStore(
    useShallow((state) => Object.values(state.byId)),
  );
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const environmentStateById = useStore((state) => state.environmentStateById);
  const projectCount = useStore((state) => selectProjectsAcrossEnvironments(state).length);
  const bootstrapComplete = useStore(selectBootstrapCompleteForActiveEnvironment);

  return deriveChatIndexState({
    hostedStatic: authGateState.status === "hosted-static",
    bootstrapComplete,
    savedEnvironments,
    savedEnvironmentRuntimeById,
    environmentStateById,
    projectCount,
  });
}

/** What `/` shows until it opens something: the chat it is about to open, or why it can't yet. */
export function ChatIndexLoading() {
  const indexState = useChatIndexState();
  const [launchThreadRef] = useState(readLaunchThreadRef);

  switch (indexState.kind) {
    case "unpaired":
      return <HostedStaticOnboardingState />;
    case "disconnected":
      return <ComputersDisconnectedState environmentIds={indexState.environmentIds} />;
    case "loading":
      return <HostedStaticLoadingState label={indexState.label} />;
    case "connection-error":
      return (
        <HostedStaticConnectionErrorState label={indexState.label} message={indexState.message} />
      );
    case "workspace-loading":
    case "ready":
      return <ChatLoading threadRef={launchThreadRef} isHome={launchThreadRef === null} />;
  }
}
