import {
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import { type KeybindingCommand, TERMINALS_PAGE_THREAD_ID } from "@threadlines/contracts";
import { formatTokensCompact } from "@threadlines/shared/usageFormat";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams, useRouter } from "@tanstack/react-router";
import { type LucideIcon, SquarePenIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useGeneralChatsInThreads } from "../chats/generalChatsPlacement";
import { startNewThreadFromContext } from "../../lib/chatThreadActions";
import { useIssueEnvironments, useWorkspaceIssuesUnread } from "../../lib/issuesReactQuery";
import {
  PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
  usePullRequestLists,
} from "../../lib/pullRequestsReactQuery";
import { useThreadSeenSources } from "../../lib/threadInboxSync";
import { usageTodayQueryOptions, useUsageEnvironmentTargets } from "../../lib/usageReactQuery";
import {
  describeActiveScheduledTasks,
  useScheduledTaskEnvironments,
  useScheduledTasksStore,
} from "../../lib/scheduledTasksState";
import { isElectron } from "../../env";
import { cn, isMacPlatform } from "../../lib/utils";
import { shortcutLabelForCommand } from "../../keybindings";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { useServerKeybindings } from "../../rpc/serverState";
import {
  type AppState,
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  useStore,
} from "../../store";
import { selectThreadTerminalState, useTerminalStateStore } from "../../terminalStateStore";
import { resolveThreadRouteRef, resolveThreadRouteTarget } from "../../threadRoutes";
import { countNeedsYou } from "../pull-requests/pullRequests.logic";
import {
  countThreadAttention,
  isUnreadResultStatus,
  resolveInboxThreadStatus,
  resolveThreadAttention,
  THREAD_STATUS_DOT_CLASSES,
  type ThreadAttention,
  type ThreadAttentionCounts,
} from "../Sidebar.logic";
import { ChromeIconButton, ChromeTooltip } from "./ChromeIconButton";
import {
  DESTINATION_LISTS,
  destinationHasList,
  resolveShownDestinationList,
} from "./destinationLists";
import { usePendingLinkRequests } from "./linkedComputers";
import { useListNewThreadStore } from "./listNewThreadStore";
import { RailUpdateButton } from "./RailUpdateButton";
import { useSidebar } from "../ui/sidebar";
import {
  NAVIGATION_DESTINATION_ICONS,
  NAVIGATION_DESTINATION_LABELS,
  NAVIGATION_DESTINATION_SHORT_LABELS,
  NAVIGATION_DESTINATION_ORDER,
  type NavigationDestinationId,
  resolveSelectedDestination,
} from "./navigationRail.logic";

/** The rail's width: a 34px button and its margins. */
export const NAVIGATION_RAIL_WIDTH_PX = 48;

const DESTINATION_SHORTCUTS: Partial<Record<NavigationDestinationId, KeybindingCommand>> = {
  terminals: "navigate.terminals",
  fleet: "navigate.fleet",
  scheduled: "navigate.scheduled",
};

/** One place the rail (or the phone's row of icons) can take the user. */
export interface NavigationDestination {
  readonly id: NavigationDestinationId;
  readonly label: string;
  /** Its name under the icon on a phone. */
  readonly shortLabel: string;
  readonly icon: LucideIcon;
  readonly selected: boolean;
  /**
   * The selected destination's list beside the rail, which its button shows
   * and hides: whether it is showing. Undefined for the others, and on a phone.
   */
  readonly listOpen: boolean | undefined;
  /** Threads waiting on the user: an amber count on the icon. */
  readonly needsYou: number;
  /**
   * General chats only (on Threads while they are a section of it): a result
   * nobody has looked at yet (a finished turn, a ready plan). A blue dot
   * beside the count, unless `ownListShowing`.
   */
  readonly unread: boolean;
  /** Threads at work: a blue dot and count under the icon, unless `ownListShowing`. */
  readonly working: number;
  /**
   * Its own list is beside the rail (or in a phone's sheet), saying what is
   * working and unread, so the icon leaves those to it. What waits on the
   * user stays on the icon.
   */
  readonly ownListShowing: boolean;
  readonly shortcutLabel: string | null;
  /** A short mono line in the tooltip ("3 working", "1.2M today"). */
  readonly detail: string | null;
}

/**
 * The last thread views (a thread, a draft or home) the user was on, so the
 * Threads button brings them back from Fleet or Usage: the last of any kind,
 * a general chat included while the chats are a section of Threads, and the
 * last outside a general chat, for when they have their own page (switching
 * back must not leave Threads pointing at a chat). Kept for the life of the
 * window: on a fresh launch Threads opens home, which restores the last
 * thread itself.
 */
let lastThreadsViewHref: { readonly any: string | null; readonly project: string | null } = {
  any: null,
  project: null,
};

/** Where the Threads button goes: the last thread view it covers, else home. */
export function threadsViewHref(generalChatsInThreads: boolean): string {
  return (generalChatsInThreads ? lastThreadsViewHref.any : lastThreadsViewHref.project) ?? "/";
}

/**
 * What the main view has open: no thread (home, a page), a thread or draft
 * in a project, a general chat, or a thread whose project this app hasn't
 * loaded yet (a chat just created, before its shell arrives).
 */
type OpenThreadKind = "none" | "project" | "general-chat" | "unknown";

function useOpenThreadKind(): OpenThreadKind {
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const draftId: DraftId | null = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  // Primitives only: a selector that builds an object reads as a new answer
  // on every store change, and React re-renders forever.
  const draftEnvironmentId = useComposerDraftStore((store) =>
    draftId === null ? null : (store.getDraftSession(draftId)?.environmentId ?? null),
  );
  const draftProjectId = useComposerDraftStore((store) =>
    draftId === null ? null : (store.getDraftSession(draftId)?.projectId ?? null),
  );
  const threadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  return useStore((state): OpenThreadKind => {
    if (routeTarget === null || routeTarget === undefined) return "none";
    const environmentId = threadRef?.environmentId ?? draftEnvironmentId;
    if (environmentId === null) return "unknown";
    const environment = state.environmentStateById[environmentId];
    if (!environment) return "unknown";
    const projectId =
      threadRef !== null
        ? environment.threadShellById[threadRef.threadId]?.projectId
        : draftProjectId;
    const project =
      projectId === undefined || projectId === null
        ? undefined
        : environment.projectById[projectId];
    if (!project) return "unknown";
    return project.kind === "general-chat" ? "general-chat" : "project";
  });
}

/** The destination on screen: what the rail shows selected, and whose list is beside it. */
export function useSelectedDestination(): NavigationDestinationId {
  const pathname = useLocation({ select: (location) => location.pathname });
  const openThreadIsGeneralChat = useOpenThreadKind() === "general-chat";
  const generalChatsInThreads = useGeneralChatsInThreads();
  return resolveSelectedDestination({ pathname, openThreadIsGeneralChat, generalChatsInThreads });
}

/**
 * The shortcut context the main view is in, for the labels the rail shows:
 * whether the open thread's terminal is showing, as the shortcut handlers
 * read it. Focus is never in a terminal while the pointer is on the rail.
 */
export function useRouteShortcutContext(): {
  readonly terminalFocus: boolean;
  readonly terminalOpen: boolean;
} {
  const routeThreadRef = useParams({
    strict: false,
    select: (params) => resolveThreadRouteRef(params),
  });
  const terminalOpen = useTerminalStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalState(state.terminalStateByThreadKey, routeThreadRef).terminalOpen
      : false,
  );
  return useMemo(() => ({ terminalFocus: false, terminalOpen }), [terminalOpen]);
}

/** Where a thread view lives: the thread's or draft's own path, or home. */
function threadViewPathOf(target: ReturnType<typeof resolveThreadRouteTarget>): string {
  if (target?.kind === "server") {
    return `/${target.threadRef.environmentId}/${target.threadRef.threadId}`;
  }
  if (target?.kind === "draft") return `/draft/${target.draftId}`;
  return "/";
}

/**
 * Remembers the thread view the user is on, for the Threads button. Mounted
 * once, with the app shell.
 */
export function useRememberThreadsView(): void {
  const href = useLocation({ select: (location) => location.href });
  const pathname = useLocation({ select: (location) => location.pathname });
  // The path the open thread or draft lives at; "/" for home.
  const threadViewPath = useParams({
    strict: false,
    select: (params) => threadViewPathOf(resolveThreadRouteTarget(params)),
  });
  const onThreadsView = useSelectedDestination() === "threads";
  const openThread = useOpenThreadKind();
  useEffect(() => {
    // While a navigation settles, the address can already be the next page's
    // while the open thread is still the last one's, and a thread whose
    // project hasn't loaded reads as Threads for a moment. Either way a
    // general chat could become the Threads button's target, so only an
    // address that matches a known thread view is remembered.
    if (onThreadsView && openThread !== "unknown" && pathname === threadViewPath) {
      lastThreadsViewHref = {
        any: href,
        project: openThread === "general-chat" ? lastThreadsViewHref.project : href,
      };
    }
  }, [href, onThreadsView, openThread, pathname, threadViewPath]);
}

/**
 * What the rail counts: threads needing the user and threads at work, for the
 * inbox and for general chats separately. Read off every connected computer,
 * above the inbox's project and machine filters. A thread another computer
 * asked to start, waiting for the user's Allow, needs the user too: the inbox
 * lists it above its threads.
 */
function useDestinationAttention(): {
  readonly threads: ThreadAttentionCounts;
  readonly chats: ThreadAttentionCounts;
  /** Whether any general chat holds a result nobody has seen. */
  readonly chatsUnread: boolean;
} {
  const seenSources = useThreadSeenSources();
  const pendingLinkRequestCount = usePendingLinkRequests().length;
  // Counted inside the store read, so only a changed count redraws the rail:
  // a streaming thread changes its sidebar row many times a second.
  const counts = useStore(
    useShallow(
      useCallback(
        (state: AppState) => {
          const generalChatProjectKeys = new Set(
            selectProjectsAcrossEnvironments(state)
              .filter((project) => project.kind === "general-chat")
              .map((project) =>
                scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
              ),
          );
          const threadAttention: Array<ThreadAttention | null> = [];
          const chatAttention: Array<ThreadAttention | null> = [];
          let chatsUnread = false;
          for (const thread of selectSidebarThreadsAcrossEnvironments(state)) {
            if (thread.archivedAt !== null) continue;
            const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
            const { lastVisitedAt, status } = resolveInboxThreadStatus(
              thread,
              threadKey,
              seenSources,
            );
            const attention = resolveThreadAttention(
              { ...thread, ...(lastVisitedAt !== undefined ? { lastVisitedAt } : {}) },
              status,
            );
            const isGeneralChat = generalChatProjectKeys.has(
              scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
            );
            (isGeneralChat ? chatAttention : threadAttention).push(attention);
            if (isGeneralChat && isUnreadResultStatus(status)) chatsUnread = true;
          }
          const threadCounts = countThreadAttention(threadAttention);
          const chatCounts = countThreadAttention(chatAttention);
          return {
            threadsNeedYou: threadCounts.needsYou + pendingLinkRequestCount,
            threadsWorking: threadCounts.working,
            chatsNeedYou: chatCounts.needsYou,
            chatsWorking: chatCounts.working,
            chatsUnread,
          };
        },
        [pendingLinkRequestCount, seenSources],
      ),
    ),
  );
  return useMemo(
    () => ({
      threads: { needsYou: counts.threadsNeedYou, working: counts.threadsWorking },
      chats: { needsYou: counts.chatsNeedYou, working: counts.chatsWorking },
      chatsUnread: counts.chatsUnread,
    }),
    [counts],
  );
}

function describeWorking(count: number): string | null {
  return count > 0 ? `${count} working` : null;
}

function describeNeedsYou(count: number): string | null {
  return count === 0 ? null : count === 1 ? "1 needs you" : `${count} need you`;
}

function joinDetails(...parts: Array<string | null>): string | null {
  const present = parts.filter((part): part is string => part !== null);
  return present.length > 0 ? present.join(" · ") : null;
}

/**
 * Every destination with what the rail says about it, and what choosing one
 * does. `listOpen` is whether the list beside the rail is showing: the Threads
 * and General Chats icons carry their work unless that list is their own,
 * which says it otherwise. While the chats are a section of Threads, General
 * Chats has no button and Threads carries the chats' work too.
 *
 * `select` takes the click's place in a run of quick clicks (its `detail`: 1
 * for a single click, 2 for a double-click's second, 0 from a key). Choosing
 * the destination already on screen shows or hides its list beside the rail.
 */
export function useNavigationDestinations(options: { readonly listOpen: boolean }): {
  readonly destinations: readonly NavigationDestination[];
  readonly select: (id: NavigationDestinationId, clickCount?: number) => void;
} {
  const navigate = useNavigate();
  const router = useRouter();
  const selected = useSelectedDestination();
  const attention = useDestinationAttention();
  const keybindings = useServerKeybindings();
  // The same listing the inbox reads for its row badges: one poll for both.
  const openPullRequests = usePullRequestLists({
    state: "open",
    refetchIntervalMs: PULL_REQUEST_COUNT_REFETCH_INTERVAL_MS,
  });
  const usageTargets = useUsageEnvironmentTargets();
  const usageToday = useQuery(usageTodayQueryOptions({ targets: usageTargets }));
  const usageTokens = usageToday.data?.merged.totalTokens ?? null;
  const pullRequestsNeedingYou = countNeedsYou(openPullRequests.entries);
  const hasPullRequests = openPullRequests.environments.length > 0;
  const hasIssues = useIssueEnvironments().length > 0;
  const issuesUnread = useWorkspaceIssuesUnread({ viewingIssues: selected === "issues" });
  const scheduledEnvironments = useScheduledTaskEnvironments();
  const hasScheduledTasks = scheduledEnvironments.length > 0;
  const scheduledSummary = useScheduledTasksStore((state) =>
    describeActiveScheduledTasks(state.byEnvironment),
  );
  const shortcutContext = useRouteShortcutContext();
  const { isMobile, toggleSidebar } = useSidebar();
  // Commands running in the Terminals page's tabs, on every computer.
  const terminalsRunning = useTerminalStateStore((state) => {
    let count = 0;
    for (const [threadKey, terminal] of Object.entries(state.terminalStateByThreadKey)) {
      if (parseScopedThreadKey(threadKey)?.threadId === TERMINALS_PAGE_THREAD_ID) {
        count += terminal.runningTerminalIds.length;
      }
    }
    return count;
  });
  const generalChatsInThreads = useGeneralChatsInThreads();

  const destinations = useMemo(() => {
    const platform = typeof navigator === "undefined" ? "" : navigator.platform;
    const shortcutOptions = { platform, context: shortcutContext };
    const workingEverywhere = attention.threads.working + attention.chats.working;
    // The Threads button's counts, and whose unread results it marks.
    const threadsCounts = generalChatsInThreads
      ? {
          needsYou: attention.threads.needsYou + attention.chats.needsYou,
          working: workingEverywhere,
        }
      : attention.threads;
    const unreadOn = generalChatsInThreads ? "threads" : "chats";
    const shownList = options.listOpen ? resolveShownDestinationList(selected, isMobile) : null;
    return NAVIGATION_DESTINATION_ORDER.flatMap((id): NavigationDestination[] => {
      // A destination that would only ever say "unsupported" is not offered.
      if (id === "pull-requests" && !hasPullRequests) return [];
      if (id === "issues" && !hasIssues) return [];
      // Hidden until a connected computer's server runs scheduled tasks.
      if (id === "scheduled" && !hasScheduledTasks) return [];
      // The chats are a section of Threads on this device.
      if (id === "chats" && generalChatsInThreads) return [];
      const command = DESTINATION_SHORTCUTS[id];
      const counts = id === "threads" ? threadsCounts : id === "chats" ? attention.chats : null;
      return [
        {
          id,
          label: NAVIGATION_DESTINATION_LABELS[id],
          shortLabel: NAVIGATION_DESTINATION_SHORT_LABELS[id],
          icon: NAVIGATION_DESTINATION_ICONS[id],
          selected: selected === id,
          listOpen:
            selected === id && !isMobile && destinationHasList(id) ? options.listOpen : undefined,
          needsYou: id === "pull-requests" ? pullRequestsNeedingYou : (counts?.needsYou ?? 0),
          unread: id === unreadOn ? attention.chatsUnread : id === "issues" ? issuesUnread : false,
          working: counts?.working ?? 0,
          ownListShowing: shownList !== null && shownList === DESTINATION_LISTS[id],
          shortcutLabel: command
            ? shortcutLabelForCommand(keybindings, command, shortcutOptions)
            : // Settings opens from the desktop app's own menu shortcut.
              id === "settings" && isElectron
              ? isMacPlatform(platform)
                ? "⌘,"
                : "Ctrl+,"
              : null,
          detail:
            id === "threads" || id === "chats"
              ? joinDetails(
                  describeNeedsYou(counts?.needsYou ?? 0),
                  describeWorking(counts?.working ?? 0),
                  id === unreadOn && attention.chatsUnread ? "unread" : null,
                )
              : id === "terminals"
                ? terminalsRunning > 0
                  ? `${terminalsRunning} running`
                  : null
                : id === "fleet"
                  ? describeWorking(workingEverywhere)
                  : id === "scheduled"
                    ? scheduledSummary
                    : id === "pull-requests"
                      ? describeNeedsYou(pullRequestsNeedingYou)
                      : id === "issues"
                        ? issuesUnread
                          ? "new activity"
                          : null
                        : id === "usage" && usageTokens !== null
                          ? `${formatTokensCompact(usageTokens)} today`
                          : null,
        },
      ];
    });
  }, [
    attention,
    generalChatsInThreads,
    hasIssues,
    hasPullRequests,
    hasScheduledTasks,
    isMobile,
    issuesUnread,
    keybindings,
    options.listOpen,
    pullRequestsNeedingYou,
    scheduledSummary,
    selected,
    shortcutContext,
    terminalsRunning,
    usageTokens,
  ]);

  // Whether a click in the current run of quick clicks went somewhere.
  const runNavigatedRef = useRef(false);
  const select = useCallback(
    (id: NavigationDestinationId, clickCount = 1) => {
      if (clickCount <= 1) runNavigatedRef.current = false;
      if (id === selected && !isMobile && destinationHasList(id)) {
        // Already there: the button shows or hides the list, as the title
        // row's toggle does. A double-click that came here is one choice, so
        // its second click leaves the list as the first left it.
        if (!runNavigatedRef.current) toggleSidebar();
        return;
      }
      // On a phone the threads are the sheet itself, which choosing closed.
      if (id === "threads" && selected === "threads") return;
      runNavigatedRef.current = true;
      switch (id) {
        case "threads":
          void router.navigate({ href: threadsViewHref(generalChatsInThreads) });
          return;
        case "chats":
          void navigate({ to: "/chats" });
          return;
        case "terminals":
          void navigate({ to: "/terminals" });
          return;
        case "pull-requests":
          void navigate({ to: "/pull-requests", search: { state: "open" } });
          return;
        case "issues":
          void navigate({ to: "/issues", search: { scope: "maintained", state: "open" } });
          return;
        case "fleet":
          void navigate({ to: "/fleet" });
          return;
        case "scheduled":
          void navigate({ to: "/scheduled" });
          return;
        case "usage":
          void navigate({ to: "/usage" });
          return;
        case "settings":
          void navigate({ to: "/settings" });
          return;
      }
    },
    [generalChatsInThreads, isMobile, navigate, router, selected, toggleSidebar],
  );

  return { destinations, select };
}

/**
 * An icon's corner: the amber count of what waits on the user, and beside it
 * a blue dot for a result nobody has seen. Dark text on the amber, which
 * white could not read against.
 */
function CornerMarks({
  needsYou,
  unread,
}: {
  readonly needsYou: number;
  readonly unread: boolean;
}) {
  if (needsYou === 0 && !unread) return null;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute -top-1 -right-1 flex items-center gap-0.5"
    >
      {unread ? (
        <span
          data-testid="rail-unread-dot"
          className={cn("size-2 rounded-full", THREAD_STATUS_DOT_CLASSES.blue)}
        />
      ) : null}
      {needsYou > 0 ? (
        <span
          data-testid="rail-needs-you-badge"
          className="flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 font-mono text-[10px] leading-none font-semibold text-amber-950 tabular-nums"
        >
          {needsYou > 99 ? "99+" : needsYou}
        </span>
      ) : null}
    </span>
  );
}

function DestinationTooltip({ destination }: { readonly destination: NavigationDestination }) {
  return (
    <span className="flex items-center gap-2 whitespace-nowrap">
      <span>{destination.label}</span>
      {destination.detail ? (
        <span
          className={cn(
            "font-mono text-[10.5px]",
            destination.needsYou > 0
              ? "text-amber-600 dark:text-amber-300/90"
              : "text-primary-readable",
          )}
        >
          {destination.detail}
        </span>
      ) : null}
      {destination.shortcutLabel ? (
        <span className="font-mono text-[10.5px] text-muted-foreground">
          {destination.shortcutLabel}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A destination's button, with its counts. Every count is part of the button,
 * so a click on one goes where the icon does: in the rail the working count
 * sits inside it, under the icon, and the button grows to hold it; on a phone
 * the button reaches down over its name and count.
 */
function DestinationButton({
  destination,
  side,
  glide = false,
  named = false,
  onSelect,
}: {
  readonly destination: NavigationDestination;
  readonly side: "right" | "bottom";
  /** In the rail: the rail's sliding highlight marks the selection. */
  readonly glide?: boolean;
  /** On a phone: its short name under the icon, since a finger can't hover for the tooltip. */
  readonly named?: boolean;
  /** With the click's place in a run of quick clicks, as `select` takes it. */
  readonly onSelect: (id: NavigationDestinationId, clickCount: number) => void;
}) {
  const Icon = destination.icon;
  const working = destination.ownListShowing ? 0 : destination.working;
  const unread = destination.unread && !destination.ownListShowing;
  // The marks and counts are drawn for the eye; the name says them for a reader.
  const label = [
    destination.label,
    destination.needsYou > 0 ? describeNeedsYou(destination.needsYou) : null,
    describeWorking(working),
    unread ? "unread" : null,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
  const workingCount =
    working > 0 ? (
      <span
        aria-hidden="true"
        data-testid={`rail-${destination.id}-working`}
        className="mt-0.5 flex h-3 items-center gap-1 font-mono text-[10px] leading-none text-muted-foreground tabular-nums"
      >
        <span className="size-1.5 rounded-full bg-primary-graph" />
        {working}
      </span>
    ) : null;
  // The icon keeps the place it has in an empty 34px button, the count sits
  // under it, and the bottom gap matches the top one to the eye.
  const holdsCount = !named && workingCount !== null;
  return (
    <div className="flex flex-col items-center">
      <ChromeIconButton
        size="rail"
        label={label}
        tooltip={<DestinationTooltip destination={destination} />}
        selected={destination.selected}
        expanded={destination.listOpen}
        glide={glide}
        side={side}
        testId={`rail-${destination.id}`}
        className={cn(
          holdsCount && "h-auto flex-col justify-start pt-[9px] pb-[7px]",
          // A finger lands on the name or count as often as on the icon.
          named &&
            cn(
              "after:absolute after:-inset-x-1.5 after:top-0",
              workingCount !== null ? "after:-bottom-7" : "after:-bottom-3.5",
            ),
        )}
        onClick={(event) => onSelect(destination.id, event.detail)}
      >
        <Icon aria-hidden="true" />
        {holdsCount ? workingCount : null}
        <CornerMarks needsYou={destination.needsYou} unread={unread} />
      </ChromeIconButton>
      {named ? (
        <>
          <span
            aria-hidden="true"
            className={cn(
              "mt-1 text-[10px] leading-none whitespace-nowrap select-none",
              destination.selected ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {destination.shortLabel}
          </span>
          {workingCount}
        </>
      ) : null}
    </div>
  );
}

/**
 * The column at the window's left edge on wide screens, on the frame's own
 * color: New thread first, then Threads, General Chats, Pull Requests, Fleet
 * and Usage, Settings at the bottom. Nothing in it moves when the list
 * beside it hides or shows, so what needs the user is always one glance
 * away. A phone has no rail: its sheet carries a row of the same buttons.
 */
/**
 * The rail's selection: one soft fill that slides to the selected button (a
 * transform, so the rail never repaints for it) and takes its height, taller
 * while the button holds a working count. The first placement, and any after
 * nothing was selected, snaps into place instead of sweeping in from the top.
 * It re-measures when the rail resizes or its buttons change (a working count
 * appearing, the update button showing), so it never sits on a stale spot.
 */
function RailSelectionHighlight({
  rail,
  selectedKey,
}: {
  // The element itself, not a ref: a child's layout effect runs before its
  // parent's ref is attached, so a ref would still be empty on the first pass.
  readonly rail: HTMLElement | null;
  readonly selectedKey: string | null;
}) {
  const [place, setPlace] = useState<{
    readonly y: number;
    readonly height: number;
    readonly animate: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    if (!rail) return;
    const measure = () => {
      const target = rail.querySelector<HTMLElement>("[data-glide][data-selected]");
      if (!target) {
        setPlace(null);
        return;
      }
      const box = target.getBoundingClientRect();
      const y = Math.round(box.top - rail.getBoundingClientRect().top);
      const height = Math.round(box.height);
      setPlace((current) =>
        current !== null && current.y === y && current.height === height
          ? current
          : { y, height, animate: current !== null },
      );
    };
    measure();
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(rail);
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(rail, { childList: true, subtree: true });
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
    };
  }, [rail, selectedKey]);
  if (place === null) return null;
  return (
    <span
      aria-hidden="true"
      data-testid="rail-selection"
      className={cn(
        "pointer-events-none absolute top-0 left-[7px] w-[34px] rounded-lg bg-sidebar-accent",
        place.animate &&
          "transition-[transform,height] duration-[220ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none",
      )}
      style={{ transform: `translateY(${place.y}px)`, height: place.height }}
    />
  );
}

export function NavigationRail() {
  const { open, isMobile } = useSidebar();
  const { destinations, select } = useNavigationDestinations({ listOpen: open });
  const [railElement, setRailElement] = useState<HTMLElement | null>(null);
  const keybindings = useServerKeybindings();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  // The thread list's own New thread, which starts in the project the list
  // is narrowed to; the open thread's project while the list is not there.
  const listNewThread = useListNewThreadStore((store) => store.start);
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  const shortcutOptions = { platform, context: useRouteShortcutContext() };
  const newThreadShortcut =
    shortcutLabelForCommand(keybindings, "chat.newLocal", shortcutOptions) ??
    shortcutLabelForCommand(keybindings, "chat.new", shortcutOptions);
  if (isMobile) return null;
  const main = destinations.filter((destination) => destination.id !== "settings");
  const settings = destinations.find((destination) => destination.id === "settings") ?? null;
  const selectedKey = destinations.find((destination) => destination.selected)?.id ?? null;

  return (
    <nav
      ref={setRailElement}
      aria-label="Main"
      data-slot="navigation-rail"
      data-testid="navigation-rail"
      className="relative z-20 flex w-(--app-rail-width) shrink-0 flex-col items-center gap-1 bg-frame pt-3 pb-2"
    >
      <RailSelectionHighlight rail={railElement} selectedKey={selectedKey} />
      <ChromeIconButton
        size="rail"
        label="New thread"
        testId="new-thread-button"
        side="right"
        tooltip={<ChromeTooltip label="New thread" shortcut={newThreadShortcut} />}
        onClick={() => {
          if (listNewThread) {
            listNewThread();
            return;
          }
          void startNewThreadFromContext({
            activeDraftThread,
            activeThread,
            defaultProjectRef,
            handleNewThread,
          });
        }}
      >
        <SquarePenIcon aria-hidden="true" />
      </ChromeIconButton>
      <span aria-hidden="true" className="my-1 h-px w-5 shrink-0 bg-border" />
      {main.map((destination) => (
        <DestinationButton
          key={destination.id}
          destination={destination}
          side="right"
          glide
          onSelect={select}
        />
      ))}
      <div className="min-h-2 flex-1" />
      <RailUpdateButton />
      {settings ? (
        <DestinationButton destination={settings} side="right" glide onSelect={select} />
      ) : null}
    </nav>
  );
}

/**
 * The rail's destinations on a phone: one row of the same icons under the
 * sheet's header. Choosing one closes the sheet.
 */
export function SidebarDestinationRow() {
  const { setOpenMobile } = useSidebar();
  // The row is in the sheet, so its list is showing.
  const { destinations, select } = useNavigationDestinations({ listOpen: true });
  const onSelect = useCallback(
    (id: NavigationDestinationId) => {
      setOpenMobile(false);
      select(id);
    },
    [select, setOpenMobile],
  );
  const main = destinations.filter((destination) => destination.id !== "settings");
  const settings = destinations.find((destination) => destination.id === "settings") ?? null;
  const ordered = settings ? [...main, settings] : main;
  return (
    <nav
      aria-label="Main"
      data-testid="sidebar-destination-row"
      className={cn(
        "shrink-0 self-start pb-2.5",
        ordered.length > 5
          ? "grid w-full grid-cols-5 content-start items-start gap-x-0.5 gap-y-2.5 px-1.5"
          : "flex w-full items-start justify-between px-2",
      )}
    >
      {ordered.map((destination) => (
        <DestinationButton
          key={destination.id}
          destination={destination}
          side="bottom"
          named
          onSelect={onSelect}
        />
      ))}
    </nav>
  );
}
