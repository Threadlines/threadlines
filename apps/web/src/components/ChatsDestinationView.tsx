import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { useNavigate } from "@tanstack/react-router";
import { MessageCirclePlusIcon, MessagesSquareIcon } from "lucide-react";
import { useCallback } from "react";

import { useEnvironmentProviders } from "../hooks/useEnvironmentProviders";
import { useIsMobile } from "../hooks/useMediaQuery";
import { useThreadMenu } from "../hooks/useThreadMenu";
import { type ThreadRowSwipeHandler, useThreadRowSwipes } from "../hooks/useThreadRowSwipes";
import { useTouchHoldMenu } from "../hooks/useTouchHoldMenu";
import { useThreadSeenSources } from "../lib/threadInboxSync";
import { buildThreadRouteParams } from "../threadRoutes";
import { RelativeTimeLabel } from "./RelativeTimeLabel";
import { cn } from "../lib/utils";
import { PageTitlebar } from "./PageTitlebar";
import { ProviderInstanceIconById } from "./chat/ProviderInstanceIcon";
import { resolveSessionProviderDetails } from "./chat/providerIconUtils";
import {
  CHAT_GROUP_LABELS,
  chatActivityAt,
  useGeneralChatGroups,
  useGeneralChats,
} from "./chats/useGeneralChats";
import { resolveInboxThreadStatus, type ThreadStatusPill } from "./Sidebar.logic";
import { ThreadEnvironmentBadge, ThreadStatusText } from "./sidebar/InboxRows";
import { SwipeableRow, threadRowSwipeAction } from "./sidebar/SwipeableRow";
import { SwipeUndoBar } from "./sidebar/SwipeUndoBar";
import { isThreadTurnRunning } from "./threadMenu.logic";
import { ThreadHoverCard, ThreadHoverCardProvider } from "./sidebar/ThreadHoverCard";
import { SidebarHoverCardGroup } from "./sidebar/hoverCard";
import { Button } from "./ui/button";
import type { SidebarThreadSummary } from "../types";
import { glassPage } from "../theme/glassPage";

/**
 * The General Chats page. On a wide screen the chats are listed beside the
 * rail (GeneralChatsList) and this is where one starts; a chat that is open
 * shows in its place. On a phone, which has no list beside the page, this is
 * the list.
 */
export function ChatsDestinationView() {
  const isMobile = useIsMobile();
  return isMobile ? <GeneralChatsPage /> : <StartGeneralChat />;
}

/** What the main view shows on General Chats while no chat is open. */
function StartGeneralChat() {
  const { chats, startChat } = useGeneralChats();
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col" data-testid="chats-view">
      <PageTitlebar label="General chats" />
      <div
        className="page-gutters flex min-h-0 flex-1 flex-col items-center justify-center gap-4 pb-16 text-center [--side-gutter:--spacing(6)]"
        {...glassPage.content}
      >
        <MessagesSquareIcon aria-hidden="true" className="size-6 text-muted-foreground" />
        <div className="flex max-w-sm flex-col gap-1" {...glassPage.column}>
          <h1 className="text-[15px] leading-5 font-semibold text-foreground">
            {chats.length === 0 ? "No general chats yet" : "Pick a chat, or start one"}
          </h1>
          <p className="text-[13px] leading-[18px] text-muted-foreground">
            General chats are conversations that aren&apos;t tied to a project.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          data-testid="chats-view-new-chat"
          disabled={startChat === null}
          onClick={() => startChat?.()}
        >
          <MessageCirclePlusIcon aria-hidden="true" />
          New chat
        </Button>
      </div>
    </div>
  );
}

/** The phone's General Chats page: every chat, newest first, by recency. */
function GeneralChatsPage() {
  const navigate = useNavigate();
  const threadMenu = useThreadMenu();
  const seenSources = useThreadSeenSources();
  const { chats, startChat } = useGeneralChats();
  const groups = useGeneralChatGroups(chats);
  const { handleRowSwipe, swipeUndo, dismissSwipeUndo } = useThreadRowSwipes();

  return (
    <ThreadHoverCardProvider side="bottom">
      <div className="flex h-full min-h-0 w-full min-w-0 flex-col" data-testid="chats-view">
        <PageTitlebar label="General chats" />
        {/* Positioned for the Undo bar a swipe leaves, which floats over the
            bottom of the list above the pinned footer. */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {/* The pane-wide element scrolls so the scrollbar hugs the pane's edge
              (like Settings); the reading column centers inside it. */}
          <div className="page-gutters min-h-0 flex-1 overflow-y-auto" {...glassPage.content}>
            <div
              className="mx-auto flex min-h-full w-full max-w-2xl flex-col px-6 py-6"
              {...glassPage.column}
            >
              <p className="text-sm text-muted-foreground/70">
                Conversations that aren&apos;t tied to a project.
              </p>

              {chats.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-1 text-center">
                  <p className="text-sm text-muted-foreground/70">No general chats yet</p>
                  <p className="text-xs text-muted-foreground/50">
                    Start one for anything that doesn&apos;t belong to a project.
                  </p>
                </div>
              ) : (
                <SidebarHoverCardGroup>
                  {groups.map((group) => (
                    <section key={group.id} className="mt-8 first:mt-10">
                      <h2 className="mb-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground/55 select-none">
                        {CHAT_GROUP_LABELS[group.id]}
                      </h2>
                      <div className="flex flex-col divide-y divide-border/50">
                        {group.chats.map((thread) => (
                          <ChatRow
                            key={`${thread.environmentId}:${thread.id}`}
                            thread={thread}
                            onSwipe={handleRowSwipe}
                            onMenu={(position) =>
                              void threadMenu.open(
                                { threadRef: scopeThreadRef(thread.environmentId, thread.id) },
                                position,
                              )
                            }
                            status={
                              resolveInboxThreadStatus(
                                thread,
                                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                                seenSources,
                              ).status
                            }
                            onOpen={() => {
                              void navigate({
                                to: "/$environmentId/$threadId",
                                params: buildThreadRouteParams(
                                  scopeThreadRef(thread.environmentId, thread.id),
                                ),
                              });
                            }}
                          />
                        ))}
                      </div>
                    </section>
                  ))}
                </SidebarHoverCardGroup>
              )}
            </div>
          </div>
          {swipeUndo ? (
            <SwipeUndoBar key={swipeUndo.id} undo={swipeUndo} onDismiss={dismissSwipeUndo} />
          ) : null}
        </div>
        <div
          data-testid="chats-view-footer"
          className="page-gutters shrink-0 border-t border-border pt-2.5 pb-[max(var(--safe-area-bottom),0.625rem)] [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)]"
          {...glassPage.header}
        >
          <div className="mx-auto w-full max-w-2xl">
            <Button
              className="w-full select-none"
              data-testid="chats-view-new-chat"
              disabled={startChat === null}
              onClick={() => startChat?.()}
              size="lg"
              variant="outline"
            >
              <MessageCirclePlusIcon aria-hidden="true" />
              New chat
            </Button>
          </div>
        </div>
      </div>
    </ThreadHoverCardProvider>
  );
}

/**
 * One chat: its title and what it is doing now, in the words and colours the
 * sidebar uses ("input", "working · 4m"), or when it was last active.
 */
function ChatRow({
  thread,
  status,
  onOpen,
  onMenu,
  onSwipe,
}: {
  thread: SidebarThreadSummary;
  status: ThreadStatusPill | null;
  onOpen: () => void;
  /** The thread menu (right-click, or a held finger). */
  onMenu: (position: { readonly x: number; readonly y: number }) => void;
  /** Runs a touch swipe's action: right pins or unpins, left archives. */
  onSwipe: ThreadRowSwipeHandler;
}) {
  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      onMenu({ x: event.clientX, y: event.clientY });
    },
    [onMenu],
  );
  const touchHold = useTouchHoldMenu<HTMLButtonElement>({
    open: onMenu,
    onContextMenu: handleContextMenu,
  });
  const providersOn = useEnvironmentProviders();
  // The listing carries no message text and this page adds no fetching of its
  // own, so the provider is what the second line can honestly say.
  const {
    instanceId,
    driverKind: provider,
    providerLabel,
  } = resolveSessionProviderDetails({
    session: thread.session,
    providers: providersOn(thread.environmentId),
  });

  const swipeTarget = {
    threadKey: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    title: thread.title,
  };
  return (
    // Its menu's Pin and Archive as swipes; Archive waits, as in the menu,
    // while its agent is mid-turn. The row reaches past the column by its own
    // padding, so the swipe's edge does too.
    <SwipeableRow
      className="-mx-2 rounded-md"
      leading={threadRowSwipeAction(
        onSwipe,
        swipeTarget,
        thread.pinnedAt !== null ? "unpin" : "pin",
      )}
      trailing={
        isThreadTurnRunning(thread.session)
          ? null
          : threadRowSwipeAction(onSwipe, swipeTarget, "archive")
      }
    >
      <ThreadHoverCard thread={thread} status={status}>
        <button
          type="button"
          className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-2.5 text-left transition-colors select-none hover:bg-muted focus-ring [-webkit-touch-callout:none]"
          data-testid="chats-view-row"
          onClick={onOpen}
          {...touchHold}
        >
          <span className="flex w-full min-w-0 items-baseline gap-3">
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/90">
              {thread.title}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 self-center">
              {status ? (
                <span
                  aria-label={status.label}
                  className={cn("size-[7px] shrink-0 rounded-full", status.dotClass)}
                />
              ) : null}
              <ThreadStatusText
                thread={thread}
                status={status}
                testId="chats-view-row-status"
                resting={<RelativeTimeLabel at={chatActivityAt(thread)} compact />}
                restingClassName="text-muted-foreground"
              />
            </span>
          </span>
          <span className="flex w-full min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground/55">
              {providerLabel}
            </span>
            <ThreadEnvironmentBadge thread={thread} />
            {provider || instanceId ? (
              <ProviderInstanceIconById
                instanceId={instanceId}
                driverKind={provider}
                environmentId={thread.environmentId}
                className="size-3 shrink-0 text-muted-foreground/45"
              />
            ) : null}
          </span>
        </button>
      </ThreadHoverCard>
    </SwipeableRow>
  );
}
