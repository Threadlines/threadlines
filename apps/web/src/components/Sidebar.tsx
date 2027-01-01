import {
  ChevronDownIcon,
  ChevronsUpIcon,
  CloudIcon,
  EllipsisIcon,
  MessageCirclePlusIcon,
  MonitorIcon,
  SearchIcon,
  SquarePenIcon,
} from "lucide-react";
import React, {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  memo,
  useMemo,
  useRef,
  useState,
} from "react";
import { shallow } from "zustand/vanilla/shallow";
import { useKept, useStableHandlers } from "../hooks/useStableIdentity";
import type { ScopedThreadRef } from "@threadlines/contracts";
import {
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import { useNavigate, useParams } from "@tanstack/react-router";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { EnvironmentId, type ComputerLinkPendingRequest } from "@threadlines/contracts";
import { isTerminalFocused } from "../lib/terminalFocus";
import { cn, isMacPlatform, newCommandId } from "../lib/utils";
import { SIDEBAR_LIST_FIELD_CLASS } from "./sidebar/sidebarListField";
import {
  markThreadDoneByKey,
  reopenThreadByKey,
  setRemoteChildDoneOverride,
} from "../lib/threadInboxSync";
import { selectBootstrapCompleteForActiveEnvironment, useStore } from "../store";
import { selectThreadTerminalState, useTerminalStateStore } from "../terminalStateStore";
import { useUiStateStore } from "../uiStateStore";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  shouldShowThreadJumpHintsForModifiers,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { useModelPickerOpen } from "../modelPickerOpenState";
import { useShortcutModifierState } from "../shortcutModifierState";
import { readLocalApi } from "../localApi";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { preserveRightPanelSearchParamsForDraftNavigation } from "../diffRouteSearch";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { type InboxEntry, useInboxThreads } from "../hooks/useInboxThreads";
import { useOpenThreadPullRequest } from "../hooks/useOpenThreadPullRequest";
import { useThreadMenu } from "../hooks/useThreadMenu";
import { useTouchHoldMenu } from "../hooks/useTouchHoldMenu";

import {
  prewarmThreadJumpTargets,
  requestIdleThreadDetailPrewarm,
} from "../environments/runtime/service";
import { useThreadActions } from "../hooks/useThreadActions";
import { useThreadRowSwipes } from "../hooks/useThreadRowSwipes";
import { useInboxColumnLayout } from "../hooks/useInboxColumnLayout";
import { useLocalDayStartMs } from "../hooks/useLocalDayStartMs";
import {
  buildThreadRouteParams,
  resolveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { failureNotice, toastManager } from "./ui/toast";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";
import { ScrollArea } from "./ui/scroll-area";
import { Skeleton } from "./ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarSeparator,
  SidebarTrigger,
  useCloseSidebarSheet,
  useSidebar,
} from "./ui/sidebar";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useCommandHandlers } from "../commands/commandHandlers";
import { isKeyboardOwnedByDialog, isPaletteLaunchedDialogOpen } from "../commands/shortcutBlock";
import { openAddProject } from "./addProject/addProjectStore";
import {
  buildInboxSections,
  buildProjectScopeOptions,
  childThreadsHoverLine,
  countInboxRowAttention,
  familyParentKeyOf,
  getSidebarIdlePrewarmThreadIds,
  groupInboxLiveRows,
  inboxLiveRowHasAttention,
  inboxLiveRowHolds,
  inboxLiveRowHoldsOpenChild,
  inboxFamilyRows,
  inboxLiveRowThreadKeys,
  isNeedsUserStatus,
  placedParentKeyOf,
  labelWrappedRowsByDay,
  inboxThreadKey,
  createInboxRowCache,
  mergeWrappedShelfRows,
  resolveAdjacentThreadId,
  resolveInboxLiveFoldLimit,
  resolveScopedComposeTarget,
  resolveScopedProjectKeys,
  shouldClearThreadSelectionOnMouseDown,
  sortInboxThreadsBy,
  staysOnTop,
  describeInboxGroupMenu,
  countInboxPinDividers,
  moveInInboxGroupOrder,
  orderInboxLiveRowsByGroup,
  appendInboxGroupKeys,
  inboxDrawnGroupOrder,
  inboxCustomOrderPeers,
  moveInInboxCustomOrder,
  trimInboxCustomOrder,
  seedInboxCustomOrder,
  summarizeChildThreads,
  toggleProjectScopeKey,
  windowInboxDoneRows,
  windowInboxThreads,
  wrappedDayGroupOf,
  wrappedShelfRowDoneAt,
  useThreadJumpHintVisibility,
  WRAPPED_DAY_GROUP_LABELS,
  drawnParentKey,
  type InboxLiveRow,
  type InboxRemoteChild,
  type WrappedDayGroup,
} from "./Sidebar.logic";
import type { InboxSort, SidebarGrouping } from "@threadlines/contracts/settings";
import {
  InboxChildRow,
  InboxDoneRow,
  InboxLinkRequestRow,
  InboxMoveGroupRow,
  InboxRemoteChildRow,
  InboxRemoteDoneRow,
  InboxThreadRow,
  ONLY_CHILD_PLACE,
  type FamilyRowPlace,
  type InboxThreadFamily,
  type RemoteChildOpen,
  type RemoteChildSetDone,
  type RemoteParentLine,
} from "./sidebar/InboxRows";
import { linkedRefOf } from "./chat/familyTabs.logic";
import { useUnlistedChatReads } from "../environments/chatReads/chatReads";
import { useConnectedComputerCapabilityCheck } from "../environments/computerCapabilities";
import {
  linkedThreadRouteParams,
  resolveLinkedThreadRouteRef,
} from "../environments/links/linkedThreads";
import {
  groupPendingLinkRequests,
  type PendingLinkRequestItem,
  useComputerLabel,
  usePendingLinkRequests,
} from "./sidebar/linkedComputers";
import { useThreadMoveStagedApprovalCheck } from "../environments/links/threadMoves";
import type { ThreadHoverCardLineage } from "./sidebar/ThreadHoverCard";

import {
  countVisibleDraftSessions,
  SidebarDraftBlock,
  useFrozenOpenDraftRow,
  type SidebarDraftProjectInfo,
} from "./sidebar/SidebarDrafts";
import { connectComputer, disconnectComputer } from "./disconnectComputer";
import {
  savedComputerConnection,
  savedComputerStatusLabels,
} from "./fleet/savedComputerConnection";
import type { EnvironmentScopeOption } from "./sidebar/InboxViewButton";
import {
  InboxLiveList,
  InboxReorderGroup,
  type InboxGroupReorder,
  type InboxThreadDrag,
} from "./sidebar/InboxLiveList";
import { PLACEMENT_REFUSALS } from "@threadlines/shared/threadPlacement";
import { environmentSupportsThreadPlacement, placementCheck } from "../threadPlacement";
import { GettingStartedList } from "./sidebar/GettingStartedList";
import { ProjectScopeBar } from "./sidebar/ProjectScopeBar";
import {
  useHeldRequests,
  useHeldValue,
  useInboxTurns,
  useOpenTurn,
  useTurnSlide,
} from "./sidebar/useInboxTurns";
import {
  dropLostIdleRows,
  foldIdleRows,
  INBOX_TURNS,
  type InboxTurn,
  keepOpenTurnListed,
  lostComputersToHide,
  partTurnsByGroup,
  startedWorkSince,
} from "./sidebar/yourTurn.logic";
import {
  IdleFoldLine,
  NothingWaitingLine,
  TurnComputerLabel,
  TurnSectionHeader,
} from "./sidebar/YourTurnRows";
import { provideInboxCustomOrderMenu } from "./sidebar/inboxCustomOrderMenu";
import { SwipeUndoBar } from "./sidebar/SwipeUndoBar";
import { resolveEnvironmentOptionLabel } from "./BranchToolbar.logic";
import { SidebarHoverCardGroup } from "./sidebar/hoverCard";
import { ThreadHoverCardProvider } from "./sidebar/ThreadHoverCard";
import { resolveThreadActionProjectRef, startNewGeneralChatThread } from "../lib/chatThreadActions";
import { SidebarDestinationRow, useSelectedDestination } from "./sidebar/NavigationRail";
import { AppWordmark } from "./sidebar/AppWordmark";
import { InboxShelfHeader } from "./sidebar/InboxShelfHeader";
import { resolveShownDestinationList } from "./sidebar/destinationLists";
import { useListNewThreadStore } from "./sidebar/listNewThreadStore";
import { useGeneralChats } from "./chats/useGeneralChats";
import { useGeneralChatsInThreads } from "./chats/generalChatsPlacement";
import { lazyWithPreload } from "../lib/lazyWithPreload";
import { useUnreachableComputers } from "../lib/unreachableComputers";
import { AttentionCounts } from "./sidebar/AttentionCounts";
import { ProjectFavicon } from "./ProjectFavicon";
import { isRoom } from "../rooms";
import { type ThreadPullRequest } from "./pull-requests/pullRequests.logic";
import { SidebarUpdatePill } from "./sidebar/SidebarUpdatePill";
import { readEnvironmentApi } from "../environmentApi";
import { useRoomsEnabled } from "~/hooks/useRoomsEnabled";
import { NO_REMOTE_CHILDREN, useRemoteFamilyChildren } from "../hooks/useRemoteFamilyChildren";
import { useClientSettingsHydrated, useSettings, useUpdateSettings } from "~/hooks/useSettings";
import { useServerKeybindings } from "../rpc/serverState";

import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import type { SidebarThreadSummary } from "../types";

const EMPTY_THREAD_JUMP_LABELS = new Map<string, string>();
/** One empty list for every row with no linked pull requests, so it never reads as a change. */
const NO_PULL_REQUESTS: readonly ThreadPullRequest[] = [];
const NO_PROJECT_KEYS: readonly string[] = [];
/**
 * The fewest quiet live rows that rest unfolded; a column with room for more
 * shows as many as fit. Pinned rows and rows needing you are never folded.
 */
const LIVE_PREVIEW_COUNT = 10;
/**
 * A live row's height until one is measured: a list that opens with every
 * row in a folded group draws none to measure, and must still fill.
 */
const ESTIMATED_LIVE_ROW_PX = 48;
/** Each click on the reveal row uncovers this many more. */
const LIVE_REVEAL_STEP = 5;
/** The Done tail opens short and reveals in bigger steps: it is history. */
const DONE_PREVIEW_COUNT = 10;
const DONE_REVEAL_STEP = 20;
const SIDEBAR_LOADING_LIVE_ROW_WIDTHS = ["w-36", "w-28", "w-40"] as const;
const SIDEBAR_LOADING_WRAPPED_ROW_WIDTHS = ["w-32", "w-24"] as const;

function SidebarInboxLoadingSkeleton() {
  return (
    <div
      className="px-2 py-1"
      role="status"
      aria-label="Loading projects and threads"
      data-testid="sidebar-loading-skeleton"
    >
      {/* These are representative row shapes, not a prediction of the user's
          counts or activity. No status dot is drawn because that would make
          neutral loading rows look like work is already running. */}
      <div className="flex flex-col" data-testid="sidebar-loading-live-rows">
        {SIDEBAR_LOADING_LIVE_ROW_WIDTHS.map((width) => (
          <div key={width} className="relative w-full px-3 pt-1.5 pb-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <Skeleton className="size-3 shrink-0 rounded-sm" />
              <Skeleton className="h-2.5 w-16 rounded-full" />
              <Skeleton className="ml-auto h-2.5 w-10 rounded-full" />
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
              <Skeleton className={cn("h-3.5 rounded-full", width)} />
            </div>
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex items-center gap-2 px-3 pb-1.5">
        <Skeleton className="h-2.5 w-16 rounded-full" />
        <Skeleton className="h-px flex-1 rounded-none" />
        <Skeleton className="size-3.5 shrink-0 rounded-sm" />
      </div>
      <div className="flex flex-col" data-testid="sidebar-loading-wrapped-rows">
        {SIDEBAR_LOADING_WRAPPED_ROW_WIDTHS.map((width) => (
          <div key={width} className="flex items-center gap-2 px-3 py-1.5">
            <Skeleton className="size-3.5 shrink-0 rounded-sm" />
            <Skeleton className={cn("h-3.5 rounded-full", width)} />
            <Skeleton className="ml-auto h-2.5 w-8 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Thread refs from scoped thread keys joined by newlines. Prewarm effects
 * depend on the joined string, so a list that re-renders with the same rows
 * does not restart them.
 */
function threadRefsFromKeyList(keyList: string): ScopedThreadRef[] {
  return keyList.split("\n").flatMap((threadKey) => {
    const ref = threadKey ? parseScopedThreadKey(threadKey) : null;
    return ref ? [ref] : [];
  });
}

/** One object per shape, so a row that keeps its place keeps its props. */
const FAMILY_ROW_PLACES = new Map<string, FamilyRowPlace>();
function familyRowPlaceOf({ line, starterLine }: FamilyRowPlace): FamilyRowPlace {
  const key = JSON.stringify([line, starterLine]);
  let place = FAMILY_ROW_PLACES.get(key);
  if (place === undefined) {
    place = { line, starterLine };
    FAMILY_ROW_PLACES.set(key, place);
  }
  return place;
}

/** A run of live rows, under a group header while the inbox is grouped. */
interface InboxLiveSection {
  readonly group: {
    readonly key: string;
    readonly label: string;
    readonly status: string | null;
    readonly icon: React.ReactNode;
    readonly needsYou: number;
    readonly working: number;
    readonly collapsed: boolean;
  } | null;
  /** Its header while the list is sorted by whose turn it is, instead of `group`. */
  readonly turn: {
    readonly key: InboxTurn;
    /** Every row in it, folded ones too. */
    readonly count: number;
    readonly collapsed: boolean;
  } | null;
  readonly rows: readonly InboxLiveRow<InboxEntry>[];
}

/** Wraps up or reopens a child on a computer this app can't see, through its parent's computer. */
const setRemoteChildDone: RemoteChildSetDone = (child, state) => {
  if (child.parentRef === undefined || child.threadId === null) return;
  setRemoteChildDoneOverride(
    child.parentRef,
    { environmentId: child.environmentId, threadId: child.threadId },
    state,
  ).catch((error: unknown) => {
    toastManager.add(
      failureNotice({
        title: state === "done" ? "Couldn't wrap up the thread" : "Couldn't reopen the thread",
        error,
      }),
    );
  });
};

function buildThreadJumpLabelMap(input: {
  keybindings: ReturnType<typeof useServerKeybindings>;
  platform: string;
  terminalOpen: boolean;
  threadJumpCommandByKey: ReadonlyMap<
    string,
    NonNullable<ReturnType<typeof threadJumpCommandForIndex>>
  >;
}): ReadonlyMap<string, string> {
  if (input.threadJumpCommandByKey.size === 0) {
    return EMPTY_THREAD_JUMP_LABELS;
  }

  const shortcutLabelOptions = {
    platform: input.platform,
    context: {
      terminalFocus: false,
      terminalOpen: input.terminalOpen,
    },
  } as const;
  const mapping = new Map<string, string>();
  for (const [threadKey, command] of input.threadJumpCommandByKey) {
    const label = shortcutLabelForCommand(input.keybindings, command, shortcutLabelOptions);
    if (label) {
      mapping.set(threadKey, label);
    }
  }
  return mapping.size > 0 ? mapping : EMPTY_THREAD_JUMP_LABELS;
}

const inboxComputerGroupKey = (environmentId: string) => `computer:${environmentId}`;

/** The group a live row sits in while the inbox is grouped by project or computer. */
function inboxLiveGroupKey(
  grouping: Exclude<SidebarGrouping, "none">,
  row: { readonly entry: InboxEntry },
): string {
  return grouping === "project"
    ? `project:${row.entry.projectKey}`
    : inboxComputerGroupKey(row.entry.thread.environmentId);
}

/** A request row's key: a computer's moves share one row. */
const linkRequestRowKey = (item: PendingLinkRequestItem) =>
  item.kind === "single"
    ? `${item.environmentId}:${item.request.deviceId}:${item.request.requestId}`
    : `${item.environmentId}:${item.deviceId}:moves`;

/** A turn section's key among the folded groups. */
const inboxTurnGroupKey = (turn: InboxTurn) => `turn:${turn}`;

/**
 * The Wrapped shelf, parked at the foot of the inbox column: finished work
 * kept out of the way of the threads still going.
 *
 * Closed, it is one line (plus the row of a wrapped thread open in the
 * chat): a section's name, its count, how many wrapped today, then a hairline
 * running out to the chevron. The whole line is the control. Open, it rises
 * with its own scroll: as tall as its rows, and no taller than leaves the
 * live list room for all of its rows or half the column, whichever is more
 * (the column less the General chats section under it, when that is there).
 * The live list above keeps its place and scrolls in what is left.
 */
function InboxWrappedShelf({
  open,
  count,
  todayCount,
  liveContentHeight,
  chatsShelfPx,
  shelfRef,
  onToggle,
  foldLine,
  children,
}: {
  open: boolean;
  count: number;
  todayCount: number;
  /** See InboxColumnLayout.liveContentHeight. */
  liveContentHeight: number | null;
  /** See InboxColumnLayout.chatsShelfPx: the room under the shelf it doesn't share. */
  chatsShelfPx: number;
  shelfRef: (element: HTMLElement | null) => void;
  onToggle: () => void;
  /** The "Show N more…" line under the rows; open only. */
  foldLine: React.ReactNode;
  /** The rows: every shown one open, only the thread open in the chat closed. */
  children: React.ReactNode;
}) {
  return (
    <div
      ref={shelfRef}
      data-testid="inbox-wrapped-shelf"
      className="flex min-h-0 shrink-0 flex-col"
      style={
        open
          ? {
              maxHeight:
                liveContentHeight === null
                  ? `calc((100% - ${chatsShelfPx}px) / 2)`
                  : `max(calc((100% - ${chatsShelfPx}px) / 2), calc(100% - ${chatsShelfPx + liveContentHeight}px))`,
            }
          : undefined
      }
    >
      <InboxShelfHeader
        label={`Wrapped (${count})`}
        open={open}
        onToggle={onToggle}
        testId="inbox-done-toggle"
        measured
        detail={
          // Closed, the shelf still says what is fresh in it, by the same
          // time its rows show: some threads wrap up on their own.
          !open && todayCount > 0 ? (
            <span
              data-testid="inbox-done-today"
              className="shrink-0 text-[11px] text-muted-foreground tabular-nums"
            >
              · {todayCount} today
            </span>
          ) : null
        }
      />
      {open ? (
        <ScrollArea hideScrollbars className="h-auto min-h-0 flex-initial">
          {children}
          {foldLine}
        </ScrollArea>
      ) : (
        children
      )}
    </div>
  );
}

const LazyChatReadInboxRow = lazy(() => import("./chatReads/ChatReadInboxRow"));

// Keep the phone drawer's update controls out of the startup inbox bundle.
const LazySidebarVersionTag = lazy(() =>
  import("./sidebar/SidebarVersionTag").then(({ SidebarVersionTag }) => ({
    default: SidebarVersionTag,
  })),
);

/**
 * The General chats section, a chunk of its own: only a device that lists
 * the chats in Threads fetches it.
 */
const GeneralChatsShelf = lazyWithPreload(() =>
  import("./chats/GeneralChatsShelf").then((module) => module.GeneralChatsShelf),
);

/**
 * The open General chats section's cap: about a third of the column, so the
 * live list keeps most of it even with Wrapped open too.
 */
const GENERAL_CHATS_SHELF_MAX_HEIGHT = "35%";

/** A day's label over the first of its rows in the open Wrapped shelf. */
function InboxWrappedDayLabel({ group }: { group: WrappedDayGroup }) {
  return (
    // The rows say their own times; the label only groups them for the eye.
    <li
      aria-hidden="true"
      data-testid="inbox-done-day"
      className="px-3 pt-2 pb-0.5 text-[10.5px] text-muted-foreground select-none"
    >
      {WRAPPED_DAY_GROUP_LABELS[group]}
    </li>
  );
}

/**
 * Where a row says its work lives: a project's lead chat says "Lead" there,
 * with the project's name when the row names one ("Lead · threadlines").
 */
function leadRowPlace(isLead: boolean, projectLabel: string | null): string | null {
  if (!isLead) return projectLabel;
  return projectLabel === null ? "Lead" : `Lead · ${projectLabel}`;
}

/** What the line between pinned and unpinned rows takes up; see {@link InboxPinDivider}. */
const INBOX_PIN_DIVIDER_PX = 5;

/**
 * Where a list's pinned rows end. Pins stay above the rest in every sort, and a
 * dragged row stops at this line.
 */
function InboxPinDivider() {
  return (
    <li
      role="separator"
      data-testid="inbox-pin-divider"
      className="mx-3 my-0.5 h-px list-none bg-border"
    />
  );
}

/**
 * A group's header while the inbox is grouped by project or computer: what
 * the group is, what in it needs the user or is working, and the fold
 * chevron. The whole row folds the group, and dragging it moves the group.
 * A linked computer's header also carries its menu on a ⋯ button.
 * Not sticky: a group's rows scroll away with it.
 */
function InboxGroupHeader({
  groupKey,
  label,
  icon,
  status,
  needsYou,
  working,
  collapsed,
  showsMenuButton,
  onToggleCollapsed,
  onOpenMenu,
}: {
  groupKey: string;
  label: string;
  icon: React.ReactNode;
  status: string | null;
  needsYou: number;
  working: number;
  collapsed: boolean;
  /** The ⋯ that opens the menu: on hover, and always on a touch screen. */
  showsMenuButton: boolean;
  onToggleCollapsed: (groupKey: string) => void;
  onOpenMenu: (groupKey: string, position: { readonly x: number; readonly y: number }) => void;
}) {
  // Right-click, or press and hold on a touch screen: moving the group, for
  // whoever can't drag it, and disconnecting a computer.
  const openMenuAtPointer = (event: React.MouseEvent) => {
    event.preventDefault();
    onOpenMenu(groupKey, { x: event.clientX, y: event.clientY });
  };
  const touchHold = useTouchHoldMenu<HTMLButtonElement>({
    open: (position) => onOpenMenu(groupKey, position),
    onContextMenu: openMenuAtPointer,
  });
  return (
    // Padding, not the button's margin, spaces it: the column measures the
    // item's height as a header's whole footprint.
    <li className="group/inbox-group relative list-none pt-1.5" data-inbox-group-header>
      <button
        type="button"
        data-thread-selection-safe
        data-testid={`inbox-group-${groupKey}`}
        aria-expanded={!collapsed}
        className="flex w-full cursor-pointer items-center gap-1.5 px-3 pt-1 pb-1 text-left select-none focus-ring"
        onClick={() => onToggleCollapsed(groupKey)}
        {...touchHold}
      >
        <span aria-hidden="true" className="flex size-3.5 shrink-0 items-center justify-center">
          {icon}
        </span>
        <span className="min-w-0 truncate text-[11px] font-medium text-muted-foreground transition-colors group-hover/inbox-group:text-foreground">
          {label}
        </span>
        {/* The ⋯ takes this place on hover; on touch it has its own beside it. */}
        <span
          className={cn(
            "ms-auto flex shrink-0 items-center gap-1.5",
            showsMenuButton &&
              "pointer-coarse:me-7 pointer-fine:group-has-focus-visible/inbox-group:invisible pointer-fine:group-hover/inbox-group:invisible",
          )}
        >
          {status && <span className="text-[11px] text-muted-foreground">{status}</span>}
          <AttentionCounts needsYou={needsYou} working={working} />
        </span>
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground/50 transition-transform duration-150 group-hover/inbox-group:text-foreground",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {showsMenuButton ? (
        <button
          type="button"
          data-thread-selection-safe
          data-testid={`inbox-menu-${groupKey}`}
          aria-label={`More for ${label}`}
          className="absolute right-7 bottom-0 flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-[color,opacity] hover:text-foreground focus-ring pointer-fine:opacity-0 pointer-fine:group-has-focus-visible/inbox-group:opacity-100 pointer-fine:group-hover/inbox-group:opacity-100 pointer-coarse:h-full pointer-coarse:w-8 pointer-coarse:pt-1.5"
          // A press here is for the menu, not the start of a drag.
          onPointerDown={(event) => event.stopPropagation()}
          onContextMenu={openMenuAtPointer}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            onOpenMenu(groupKey, { x: box.left, y: box.bottom + 4 });
          }}
        >
          <EllipsisIcon aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
    </li>
  );
}

/**
 * The phone sheet's top row: close the sheet, then the app's name. A wide
 * screen carries the name in the title row instead, and the list starts with
 * its search.
 */
const SidebarChromeHeader = memo(function SidebarChromeHeader() {
  return (
    <SidebarHeader className="gap-3 px-3 py-2 sm:gap-2.5 sm:px-5 sm:py-3">
      <div className="flex min-w-0 items-center gap-2">
        <SidebarTrigger
          className="size-7 shrink-0 text-muted-foreground/60 hover:text-foreground"
          tooltip="Collapse sidebar"
        />
        <AppWordmark />
      </div>
    </SidebarHeader>
  );
});

/**
 * The list's footer: the Intel-build warning, only while it has something to
 * say, so the footer is usually gone on wide screens. On a phone (no rail),
 * New thread (or New chat on General chats) sits here beside the version tag
 * where a thumb can reach it on every tab. Agent updates report in a notice.
 */
const SidebarChromeFooter = memo(function SidebarChromeFooter({
  kind,
  disabled = false,
  onAction,
}: {
  readonly kind: "thread" | "chat";
  readonly disabled?: boolean;
  readonly onAction: () => void;
}) {
  const { isMobile } = useSidebar();
  const isChat = kind === "chat";
  return (
    <SidebarFooter
      className={cn(
        "empty:hidden",
        isMobile && "px-3 pt-2.5 pb-[max(var(--safe-area-bottom),0.625rem)]",
      )}
    >
      <SidebarUpdatePill />
      {isMobile ? (
        <div className="flex items-center gap-2">
          <Button
            className="min-w-0 flex-1 select-none"
            data-testid={isChat ? "chats-list-new-chat" : "new-thread-button"}
            disabled={disabled}
            onClick={onAction}
            size="lg"
            variant="outline"
          >
            {isChat ? (
              <MessageCirclePlusIcon aria-hidden="true" />
            ) : (
              <SquarePenIcon aria-hidden="true" />
            )}
            {isChat ? "New chat" : "New thread"}
          </Button>
          <Suspense fallback={<span className="w-18" aria-hidden="true" />}>
            <LazySidebarVersionTag />
          </Suspense>
        </div>
      ) : null}
    </SidebarFooter>
  );
});

/** The linked computer a group stands for; null for this one's, and for a project's. */
function linkedComputerOfGroup(
  groupKey: string,
  primaryEnvironmentId: EnvironmentId | null,
  savedById: Readonly<Record<EnvironmentId, unknown>>,
): EnvironmentId | null {
  if (!groupKey.startsWith("computer:")) return null;
  const environmentId = EnvironmentId.make(groupKey.slice("computer:".length));
  return environmentId !== primaryEnvironmentId && savedById[environmentId] !== undefined
    ? environmentId
    : null;
}

function sameItems<T>(a: readonly T[], b: readonly T[]) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

const entryKey = (entry: InboxEntry) => entry.threadKey;

// The order of the store's summaries usually survives a stream update.
// Keep the positions and read the values from this render's snapshot.
function useThreadIndex<T>(items: readonly T[], key: (item: T) => string) {
  const order = useKept(
    items,
    (previous, next) =>
      previous.length === next.length &&
      previous.every((item, i) => item === next[i] || key(item) === key(next[i]!)),
  );
  const positions = useMemo(() => {
    const map = new Map<string, number>();
    order.forEach((item, i) => map.set(key(item), i));
    return map;
  }, [order, key]);
  return useMemo(
    () => ({
      get(threadKey: string) {
        const i = positions.get(threadKey);
        return i === undefined ? undefined : items[i];
      },
      has: (threadKey: string) => positions.has(threadKey),
    }),
    [positions, items],
  );
}

/**
 * The sidebar is an inbox.
 *
 * One live list holding every thread that is still open, with deliberate pins
 * first and the rest following the user's thread sort preference. Below it,
 * the Done tail, ordered by when the work ended. Projects are a scope filter
 * across the top rather than a tree: every row names its own project, so
 * nothing has to be traced back to a group header.
 */
export default function Sidebar() {
  const {
    projects,
    sidebarThreads,
    inboxThreads,
    sidebarProjects,
    sidebarProjectByKey,
    resolveProjectKeyForRef,
    generalChatProjectKeys,
    pullRequestByThreadKey,
    linkedPullRequestsByThreadKey,
    entries: filedEntries,
    nowIso,
    heldOpenKey,
  } = useInboxThreads();
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const childThreadFamilyOpenById = useUiStateStore((store) => store.childThreadFamilyOpenById);
  const setChildThreadFamilyOpen = useUiStateStore((store) => store.setChildThreadFamilyOpen);
  const inboxProjectScopeKeys = useUiStateStore((store) => store.inboxProjectScopeKeys);
  const setInboxProjectScope = useUiStateStore((store) => store.setInboxProjectScope);
  const inboxEnvironmentScopeId = useUiStateStore((store) => store.inboxEnvironmentScopeId);
  const setInboxEnvironmentScope = useUiStateStore((store) => store.setInboxEnvironmentScope);
  const collapsedInboxGroups = useUiStateStore((store) => store.collapsedInboxGroups);
  const setInboxGroupCollapsed = useUiStateStore((store) => store.setInboxGroupCollapsed);
  const wrappedOpen = useUiStateStore((store) => store.inboxWrappedOpen);
  const setInboxWrappedOpen = useUiStateStore((store) => store.setInboxWrappedOpen);
  const navigate = useNavigate();
  const selectedDestination = useSelectedDestination();
  // The list sorted by whose turn it is, in place of the inbox.
  const sortsByTurn = useSettings((s) => s.enableYourTurnSidebar);
  const sidebarGroupingSetting = useSettings((s) => s.sidebarGrouping);
  const inboxSort = useSettings((s) => s.inboxSort);
  const inboxCustomOrder = useSettings((s) => s.inboxCustomOrder);
  const inboxGroupOrder = useSettings((s) => s.inboxGroupOrder);
  const savedCustomSeenGroups = useSettings((s) => s.inboxCustomGroupOrder);
  const settingsHydrated = useClientSettingsHydrated();
  const { updateSettings } = useUpdateSettings();
  const roomsEnabled = useRoomsEnabled();
  // The Rooms filter (in the scope menu) narrows what the inbox shows, never
  // what the wrap-up rules read, so it can not change which threads get filed
  // away.
  const [roomsOnly, setRoomsOnly] = useState(false);
  const roomsFilterActive = roomsEnabled && roomsOnly;
  const appSettingsConfirmThreadArchive = useSettings<boolean>(
    (settings) => settings.confirmThreadArchive,
  );
  // The full hook (rather than `useNewThreadHandler`) because compose has to
  // resolve the same default project and draft context the app menu's "New
  // thread" action uses.
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const { archiveThread } = useThreadActions();
  const { isMobile } = useSidebar();
  // A pick gets the list out of the way where it covers the page: the phone's
  // sheet, or the list floating over a narrow window.
  const closeSheet = useCloseSidebarSheet();
  const openCommandPalette = useCallback(() => {
    if (isPaletteLaunchedDialogOpen()) return;
    closeSheet();
    useCommandPaletteStore.getState().setOpen(true);
  }, [closeSheet]);
  const routeThreadRef = useParams({
    strict: false,
    select: (params) => resolveThreadRouteRef(params),
  });
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;
  // A child on a computer this app can't see, open read through the link.
  const linkedRouteKey = useParams({
    strict: false,
    select: (params) => {
      const ref = resolveLinkedThreadRouteRef(params);
      return ref === null ? null : scopedThreadKey(ref);
    },
  });
  // The thread open in the chat, as the list keeps it on screen: one here, or
  // one read through the link.
  const openInboxKey = routeThreadKey ?? linkedRouteKey;
  const keybindings = useServerKeybindings();
  const { showThreadJumpHints, updateThreadJumpHintsVisibility } = useThreadJumpHintVisibility();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const platform = navigator.platform;
  const shortcutModifiers = useShortcutModifierState();
  const modelPickerOpen = useModelPickerOpen();
  const savedEnvironmentRegistry = useSavedEnvironmentRegistryStore((s) => s.byId);
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((s) => s.byId);
  const computerLabel = useComputerLabel();
  const pendingLinkRequests = usePendingLinkRequests();
  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [confirmingArchiveThreadKey, setConfirmingArchiveThreadKey] = useState<string | null>(null);
  const [revealedLiveCount, setRevealedLiveCount] = useState(0);
  const [idleExpanded, setIdleExpanded] = useState(false);
  const [revealedDoneCount, setRevealedDoneCount] = useState(0);
  const {
    liveContentHeight,
    liveRoomPx,
    plainRowPx,
    familyRowPx,
    localChildRowPx,
    remoteChildRowPx,
    groupHeaderPx,
    doneRowPx,
    chatsShelfPx,
    columnRef: inboxColumnRef,
    liveContentRef: inboxLiveContentRef,
    shelfRef: wrappedShelfRef,
    chatsShelfRef,
  } = useInboxColumnLayout();
  const generalChatsInThreads = useGeneralChatsInThreads();
  const todayStartMs = useLocalDayStartMs();
  const renamingCommittedRef = useRef(false);
  const renamingInputRef = useRef<HTMLInputElement | null>(null);
  const confirmArchiveButtonRefs = useRef(new Map<string, HTMLButtonElement>());

  const sidebarThreadByKey = useThreadIndex(sidebarThreads, inboxThreadKey);
  const openTurn = useOpenTurn({
    enabled: sortsByTurn,
    openThreadKey: routeThreadKey,
    entry: useMemo(
      () =>
        sortsByTurn ? filedEntries.find((entry) => entry.threadKey === routeThreadKey) : undefined,
      [filedEntries, routeThreadKey, sortsByTurn],
    ),
  });
  const entries = useMemo(
    () => keepOpenTurnListed(filedEntries, openTurn),
    [filedEntries, openTurn],
  );
  const inboxEntryByKey = useThreadIndex(entries, entryKey);
  const rowCache = useMemo(() => createInboxRowCache<InboxEntry>(), []);
  // Callbacks read the latest map through a ref so they stay stable across
  // thread-list changes and never invalidate every row's memo.
  const sidebarThreadByKeyRef = useRef(sidebarThreadByKey);
  sidebarThreadByKeyRef.current = sidebarThreadByKey;

  const hasWorkspaceProjects = sidebarProjects.some((project) => project.kind !== "general-chat");
  // Until the first workspace snapshot arrives an empty list means "not loaded",
  // not "nothing here" — a paired phone would otherwise be told it has no
  // projects for the second before its projects appear.
  const bootstrapComplete = useStore(selectBootstrapCompleteForActiveEnvironment);

  // Every machine the inbox knows about: this device, plus whatever has been
  // added under Settings › Connections. Ordered with this device first, the rest by
  // name, so the list does not reshuffle as machines connect and drop. The ones
  // the user disconnected have nothing in the list, so they are kept apart.
  const { environmentScopeOptions, disconnectedComputers } = useMemo((): {
    readonly environmentScopeOptions: EnvironmentScopeOption[];
    readonly disconnectedComputers: EnvironmentScopeOption[];
  } => {
    const resolveLabel = (environmentId: EnvironmentId, isPrimary: boolean) =>
      resolveEnvironmentOptionLabel({
        isPrimary,
        environmentId,
        runtimeLabel: savedEnvironmentRuntimeById[environmentId]?.descriptor?.label ?? null,
        savedLabel: savedEnvironmentRegistry[environmentId]?.label ?? null,
      });
    const savedOptions = Object.values(savedEnvironmentRegistry)
      .filter((record) => record.environmentId !== primaryEnvironmentId)
      .map((record) => ({
        environmentId: record.environmentId,
        label: resolveLabel(record.environmentId, false),
        isPrimary: false,
      }))
      .toSorted((left, right) => left.label.localeCompare(right.label));
    const isDisconnected = (option: EnvironmentScopeOption) =>
      savedEnvironmentRegistry[option.environmentId]?.disconnectedByUser === true;
    return {
      environmentScopeOptions: [
        ...(primaryEnvironmentId === null
          ? []
          : [
              {
                environmentId: primaryEnvironmentId,
                label: resolveLabel(primaryEnvironmentId, true),
                isPrimary: true,
              },
            ]),
        ...savedOptions.filter((option) => !isDisconnected(option)),
      ],
      disconnectedComputers: savedOptions.filter(isDisconnected),
    };
  }, [primaryEnvironmentId, savedEnvironmentRegistry, savedEnvironmentRuntimeById]);
  const disconnectedEnvironmentIds = useKept(
    disconnectedComputers.map((computer) => computer.environmentId),
    sameItems,
  );
  // A family's children on computers this app can't see, as the family tabs
  // read them too. A thread here doesn't bring back those on a computer the
  // user disconnected.
  const remoteFamilyChildren = useRemoteFamilyChildren(nowIso, disconnectedEnvironmentIds);
  // A machine that has been removed or disconnected since the filter was set
  // stops filtering, rather than hiding the whole inbox behind a scope nothing can match.
  const scopedEnvironmentIdValue =
    inboxEnvironmentScopeId !== null &&
    environmentScopeOptions.length > 1 &&
    environmentScopeOptions.some((option) => option.environmentId === inboxEnvironmentScopeId)
      ? inboxEnvironmentScopeId
      : null;

  // Keyed by its joined text so the list keeps its identity while project
  // snapshots churn: every inbox memo below reads it.
  const scopedProjectKeyList = resolveScopedProjectKeys({
    pickedKeys: inboxProjectScopeKeys,
    projectByKey: sidebarProjectByKey,
    scopedEnvironmentId: scopedEnvironmentIdValue,
  }).join("\n");
  const scopedProjectKeys = useMemo(
    () => (scopedProjectKeyList === "" ? NO_PROJECT_KEYS : scopedProjectKeyList.split("\n")),
    [scopedProjectKeyList],
  );

  const machineScopedEntries = useMemo(
    () =>
      entries.filter(
        (entry) =>
          (scopedEnvironmentIdValue === null ||
            entry.thread.environmentId === scopedEnvironmentIdValue) &&
          (!roomsFilterActive || isRoom(entry.thread)),
      ),
    [entries, roomsFilterActive, scopedEnvironmentIdValue],
  );

  // Everything a draft row needs about its project, resolved once here: a
  // draft carries a scoped project ref, and the rows want the grouped display
  // name, the checkout the favicon comes from, and the logical key the inbox
  // scope filters on.
  const draftProjectInfoByScopedRef = useMemo(() => {
    const infoByScopedRef = new Map<string, SidebarDraftProjectInfo>();
    for (const project of projects) {
      const projectRef = scopeProjectRef(project.environmentId, project.id);
      const projectKey = resolveProjectKeyForRef(projectRef);
      infoByScopedRef.set(scopedProjectKey(projectRef), {
        projectKey,
        displayName: sidebarProjectByKey.get(projectKey)?.displayName ?? project.name,
        cwd: project.cwd,
        isGeneralChat: project.kind === "general-chat",
      });
    }
    return infoByScopedRef;
  }, [projects, resolveProjectKeyForRef, sidebarProjectByKey]);
  const routeDraftId = useParams({
    strict: false,
    select: (params) => {
      const target = resolveThreadRouteTarget(params);
      return target?.kind === "draft" ? target.draftId : null;
    },
  });
  // Only recaptured on route change, so it costs nothing per keystroke.
  const frozenOpenDraftRow = useFrozenOpenDraftRow(routeDraftId);
  // Count-only subscription: the sidebar needs "are there draft rows" for its
  // empty state, while SidebarDraftBlock owns the per-keystroke content
  // subscription. Selecting a number keeps typing in a draft composer from
  // re-rendering the whole sidebar; the count matches the block's rendered
  // rows exactly, so "No threads yet" stays up while a never-left draft is
  // being typed (it has no row to replace the text with).
  const visibleDraftSessionCount = useComposerDraftStore((store) =>
    countVisibleDraftSessions({
      store,
      projectInfoByScopedRef: draftProjectInfoByScopedRef,
      scopedProjectKeys,
      scopedEnvironmentId: scopedEnvironmentIdValue,
      disconnectedEnvironmentIds,
      routeDraftId,
      frozenOpenDraftRow,
    }),
  );

  const scopeOptionsNow = useMemo(() => {
    const needsYouCountByKey = new Map<string, number>();
    for (const entry of machineScopedEntries) {
      if (!entry.isDone && isNeedsUserStatus(entry.status)) {
        needsYouCountByKey.set(
          entry.projectKey,
          (needsYouCountByKey.get(entry.projectKey) ?? 0) + 1,
        );
      }
    }
    // A machine filter narrows the project list with it: offering a project
    // that has no checkout on the scoped machine could only produce an empty
    // intersection.
    return buildProjectScopeOptions({
      projects: sidebarProjects
        .filter((project) => project.kind !== "general-chat")
        .filter(
          (project) =>
            scopedEnvironmentIdValue === null ||
            project.memberProjects.some(
              (member) => member.environmentId === scopedEnvironmentIdValue,
            ),
        )
        .map((project) => ({ key: project.projectKey, label: project.displayName })),
      needsYouCountByKey,
    });
  }, [machineScopedEntries, scopedEnvironmentIdValue, sidebarProjects]);
  // Streaming changes the entries much more often than the menu's counts.
  const scopeOptions = useKept(
    scopeOptionsNow,
    (kept, next) =>
      kept.length === next.length && kept.every((option, index) => shallow(option, next[index])),
  );

  // Families first: a parent's attached children travel with it through
  // every scope, and a family takes one row in the live list. A family can
  // span computers: a child on a computer the machine filter shows, under a
  // parent on one it hides, stands on its own instead.
  const {
    liveEntries: liveEntriesBySort,
    doneEntries: nextDone,
    doneRemoteEntries: nextRemote,
  } = useMemo(() => {
    const lookup = (thread: SidebarThreadSummary) => inboxEntryByKey.get(inboxThreadKey(thread))!;
    const scopedProjectKeySet = new Set(scopedProjectKeys);
    const inScope = (entry: InboxEntry) =>
      (scopedEnvironmentIdValue === null ||
        entry.thread.environmentId === scopedEnvironmentIdValue) &&
      (!roomsFilterActive || isRoom(entry.thread)) &&
      (scopedProjectKeySet.size === 0 || scopedProjectKeySet.has(entry.projectKey));
    const { live, done, doneRemote } = buildInboxSections({
      entries,
      index: inboxEntryByKey,
      rowCache,
      parentKeyOf: (entry) => familyParentKeyOf(entry.thread),
      placedParentKeyOf: (entry) => placedParentKeyOf(entry.thread),
      inScope,
      standsAlone: (child, parent) =>
        scopedEnvironmentIdValue !== null &&
        parent.thread.environmentId !== scopedEnvironmentIdValue &&
        inScope(child),
      remoteChildrenOf: (parent) =>
        remoteFamilyChildren(parent.thread, (threadId) =>
          inboxEntryByKey.has(
            scopedThreadKey(scopeThreadRef(parent.thread.environmentId, threadId)),
          ),
        ),
      isFamilyOpen: (parentKey) => childThreadFamilyOpenById[parentKey] === true,
      activeThreadKey: openInboxKey,
      heldOpenKey,
      now: nowIso,
      sortLive: (heads) =>
        sortInboxThreadsBy(
          heads.map((entry) => entry.thread),
          inboxSort,
          inboxCustomOrder,
          (thread) => lookup(thread).isLead,
        ).map(lookup),
      sortDone: (heads) =>
        heads.toSorted(
          (left, right) =>
            (Date.parse(right.doneAt ?? "") || 0) - (Date.parse(left.doneAt ?? "") || 0) ||
            left.thread.id.localeCompare(right.thread.id),
        ),
    });
    return { liveEntries: live, doneEntries: done, doneRemoteEntries: doneRemote };
  }, [
    childThreadFamilyOpenById,
    inboxEntryByKey,
    rowCache,
    entries,
    heldOpenKey,
    inboxCustomOrder,
    inboxSort,
    openInboxKey,
    nowIso,
    roomsFilterActive,
    scopedEnvironmentIdValue,
    scopedProjectKeys,
    remoteFamilyChildren,
  ]);
  const doneEntries = useKept(nextDone, sameItems);
  const doneRemoteEntries = useKept(nextRemote, sameItems);
  // The Wrapped shelf: wrapped threads, and children on computers this app
  // can't see that left a live family, by when each wrapped.
  const wrappedRows = useMemo(
    () => mergeWrappedShelfRows(doneEntries, doneRemoteEntries, (row) => row.entry.doneAt),
    [doneEntries, doneRemoteEntries],
  );

  // Grouping by computer needs a second computer to mean anything. One the user
  // disconnected counts, so disconnecting it doesn't also regroup the list.
  const hasSeveralComputers = environmentScopeOptions.length + disconnectedComputers.length > 1;
  const groupsByComputer = sidebarGroupingSetting === "computer" && hasSeveralComputers;
  // Sorted by turn, the list has sections of its own, and computers part the
  // rows inside them.
  const sidebarGrouping: SidebarGrouping =
    sortsByTurn || (sidebarGroupingSetting === "computer" && !groupsByComputer)
      ? "none"
      : sidebarGroupingSetting;
  const turnsByComputer = sortsByTurn && groupsByComputer;
  // Narrowed to one computer, the list needs no name over its rows.
  const labelsTurnComputers = turnsByComputer && scopedEnvironmentIdValue === null;
  // The custom sort remembers where it first showed each group, so a group
  // keeps its place when its top row goes; a group new to it goes last.
  const customSeenGroups = useMemo(
    () =>
      inboxSort !== "custom" || sidebarGrouping === "none"
        ? savedCustomSeenGroups
        : appendInboxGroupKeys(
            savedCustomSeenGroups,
            groupInboxLiveRows(liveEntriesBySort, (row) =>
              inboxLiveGroupKey(sidebarGrouping, row),
            ).map((group) => group.key),
          ),
    [inboxSort, liveEntriesBySort, savedCustomSeenGroups, sidebarGrouping],
  );
  // Saved once the computer's threads have loaded, so a half-loaded list doesn't
  // fix the first places. The last attempt is kept so a failed save isn't
  // retried on every render.
  const customSeenGroupsSaveAttempt = useRef<readonly string[] | null>(null);
  useEffect(() => {
    if (
      !settingsHydrated ||
      !bootstrapComplete ||
      customSeenGroups === savedCustomSeenGroups ||
      customSeenGroups === customSeenGroupsSaveAttempt.current
    ) {
      return;
    }
    customSeenGroupsSaveAttempt.current = customSeenGroups;
    updateSettings({ inboxCustomGroupOrder: customSeenGroups });
  }, [
    bootstrapComplete,
    customSeenGroups,
    savedCustomSeenGroups,
    settingsHydrated,
    updateSettings,
  ]);
  // Groups the user dragged keep that order; the fold and the jump labels read
  // the rows in it.
  const drawnGroupOrder = useMemo(
    () =>
      inboxDrawnGroupOrder({
        sort: inboxSort,
        draggedOrder: inboxGroupOrder,
        customSeenOrder: customSeenGroups,
      }),
    [customSeenGroups, inboxGroupOrder, inboxSort],
  );
  const {
    rows: arrangedTurnRows,
    holdProps: turnHoldProps,
    release: releaseTurnHold,
    hold: turnHold,
  } = useInboxTurns({
    enabled: sortsByTurn,
    rows: liveEntriesBySort,
    open: openTurn,
    openKey: openInboxKey,
    scopeKey: JSON.stringify([
      scopedProjectKeyList,
      scopedEnvironmentIdValue,
      roomsFilterActive,
      inboxSort,
      turnsByComputer,
    ]),
  });
  // Computers the user dragged in the inbox keep that order here, then this
  // device and the rest by name. One renamed while the rows are held waits.
  const computerOrderNow = useMemo(
    () =>
      turnsByComputer
        ? appendInboxGroupKeys(
            inboxGroupOrder,
            environmentScopeOptions.map((option) => inboxComputerGroupKey(option.environmentId)),
          )
        : null,
    [environmentScopeOptions, inboxGroupOrder, turnsByComputer],
  );
  const computerOrder = useHeldValue(computerOrderNow, turnHold);
  // A computer that went offline takes its idle threads out of the list until
  // it is back, though not while the rows are held under the pointer.
  const unreachableComputers = useUnreachableComputers();
  const lostComputersNow = useMemo(
    () =>
      lostComputersToHide(environmentScopeOptions, unreachableComputers, scopedEnvironmentIdValue),
    [environmentScopeOptions, scopedEnvironmentIdValue, unreachableComputers],
  );
  const lostComputers = useHeldValue(lostComputersNow, turnHold);
  const turnRows = useMemo(() => {
    if (arrangedTurnRows === null) return null;
    const rows = dropLostIdleRows(arrangedTurnRows, {
      lostComputers,
      staysShown: (row) =>
        inboxLiveRowHolds(row, openInboxKey) || inboxLiveRowHolds(row, renamingThreadKey),
    });
    return computerOrder === null
      ? rows
      : partTurnsByGroup(rows, (row) => inboxLiveGroupKey("computer", row), computerOrder);
  }, [arrangedTurnRows, computerOrder, lostComputers, openInboxKey, renamingThreadKey]);
  const hidesEveryRow = turnRows?.length === 0 && arrangedTurnRows?.length !== 0;
  const turnRowByKey = useMemo(
    () =>
      turnRows === null
        ? null
        : new Map(turnRows.map((item) => [item.row.entry.threadKey, item] as const)),
    [turnRows],
  );
  const turnOf = useCallback(
    (row: InboxLiveRow<InboxEntry>) => turnRowByKey?.get(row.entry.threadKey)?.turn,
    [turnRowByKey],
  );
  const liveEntries = useMemo(
    () =>
      turnRows !== null
        ? turnRows.map((item) => item.row)
        : sidebarGrouping === "none"
          ? liveEntriesBySort
          : orderInboxLiveRowsByGroup(
              liveEntriesBySort,
              (row) => inboxLiveGroupKey(sidebarGrouping, row),
              drawnGroupOrder,
            ),
    [drawnGroupOrder, liveEntriesBySort, sidebarGrouping, turnRows],
  );
  // What a closed Wrapped shelf keeps under its header: the thread open in
  // the chat, and the wrapped thread it sits under. The live list's fill
  // leaves room for it.
  const keptDoneRowCount = useMemo(
    () =>
      doneEntries.reduce(
        (count, row) =>
          count + (row.openChild !== null ? 2 : row.entry.threadKey === routeThreadKey ? 1 : 0),
        0,
      ),
    [doneEntries, routeThreadKey],
  );
  // Volume is managed by folding, not by flattening rows: quiet threads past
  // the limit fold away, and pins and anything with a status stay put. A
  // family takes one seat, and has a status when its parent or any live child
  // does. The limit fills the column, so it moves as the window resizes: the
  // row holding the thread open in the chat, or the one being renamed, never
  // folds away with it. The fill charges every row what it draws, priced by
  // its kind (heights the column remembers), never by what the fold shows.
  const liveFoldLimit = useMemo(() => {
    const plainPx = plainRowPx ?? familyRowPx ?? ESTIMATED_LIVE_ROW_PX;
    const familyPx = familyRowPx ?? plainPx;
    const localChildPx = localChildRowPx ?? remoteChildRowPx ?? plainPx;
    const remoteChildPx = remoteChildRowPx ?? localChildPx;
    return resolveInboxLiveFoldLimit({
      rows: liveEntries.map((row) => {
        const groupKey =
          sidebarGrouping === "none" ? null : inboxLiveGroupKey(sidebarGrouping, row);
        // A folded group draws its header and only the row holding the
        // thread open in the chat.
        const hiddenByGroup =
          groupKey !== null &&
          collapsedInboxGroups[groupKey] === true &&
          !row.entry.isLead &&
          !inboxLiveRowHolds(row, openInboxKey);
        const isFamily = row.children.length > 0 || row.remoteChildren.length > 0;
        return {
          pinned: staysOnTop(row.entry),
          alwaysShown:
            inboxLiveRowHasAttention(row) ||
            inboxLiveRowHolds(row, openInboxKey) ||
            inboxLiveRowHolds(row, renamingThreadKey),
          costPx: hiddenByGroup ? 0 : isFamily ? familyPx : plainPx,
          childrenPx: hiddenByGroup
            ? 0
            : row.shownChildren.length * localChildPx +
              row.shownRemoteChildren.length * remoteChildPx,
          groupKey,
        };
      }),
      roomPx: liveRoomPx,
      groupHeaderPx: groupHeaderPx ?? 0,
      reservedPx:
        keptDoneRowCount * (doneRowPx ?? 0) +
        // A folded group draws no line.
        countInboxPinDividers(
          sidebarGrouping === "none"
            ? liveEntries
            : liveEntries.filter(
                (row) => collapsedInboxGroups[inboxLiveGroupKey(sidebarGrouping, row)] !== true,
              ),
          (row) => (sidebarGrouping === "none" ? null : inboxLiveGroupKey(sidebarGrouping, row)),
        ) *
          INBOX_PIN_DIVIDER_PX,
      minimum: LIVE_PREVIEW_COUNT,
    });
  }, [
    collapsedInboxGroups,
    doneRowPx,
    familyRowPx,
    groupHeaderPx,
    keptDoneRowCount,
    liveEntries,
    liveRoomPx,
    localChildRowPx,
    plainRowPx,
    openInboxKey,
    remoteChildRowPx,
    renamingThreadKey,
    sidebarGrouping,
  ]);
  const { visible: windowedLiveEntries, hiddenCount: hiddenLiveCount } = useMemo(
    () =>
      windowInboxThreads({
        rows: liveEntries,
        hasAttention: (row) =>
          inboxLiveRowHasAttention(row) ||
          inboxLiveRowHolds(row, openInboxKey) ||
          inboxLiveRowHolds(row, renamingThreadKey),
        isPinned: (row) => staysOnTop(row.entry),
        limit: liveFoldLimit + revealedLiveCount,
        // New threads go to the bottom of a custom order, so a fold would hide
        // the newest ones. Every row there is where the user put it.
        expanded: inboxSort === "custom",
      }),
    [inboxSort, liveEntries, liveFoldLimit, openInboxKey, renamingThreadKey, revealedLiveCount],
  );
  const nextLiveRevealCount = Math.min(LIVE_REVEAL_STEP, hiddenLiveCount);
  // Sorted by turn, only quiet idle rows fold away, however tall the column is.
  const idleFold = useMemo(
    () =>
      turnRows === null
        ? null
        : foldIdleRows(turnRows, {
            expanded: idleExpanded,
            staysShown: (row) => inboxLiveRowHolds(row, renamingThreadKey),
          }),
    [idleExpanded, renamingThreadKey, turnRows],
  );
  const visibleLiveEntries = idleFold?.visible ?? windowedLiveEntries;
  const visibleDoneEntries = useMemo(
    () => windowInboxDoneRows(wrappedRows, DONE_PREVIEW_COUNT + revealedDoneCount, openInboxKey),
    [wrappedRows, revealedDoneCount, openInboxKey],
  );
  const nextDoneRevealCount = Math.min(
    DONE_REVEAL_STEP,
    wrappedRows.length - visibleDoneEntries.length,
  );
  // Closed, the shelf still holds the thread you are reading: closing a
  // section should not close the thing you have open in it.
  const renderedDoneEntries = useMemo(
    () =>
      wrappedOpen
        ? visibleDoneEntries
        : wrappedRows.filter(
            (row) =>
              (row.kind === "thread" &&
                (row.row.entry.threadKey === routeThreadKey || row.row.openChild !== null)) ||
              (row.kind === "remote" && row.row.child.threadKey === linkedRouteKey),
          ),
    [linkedRouteKey, wrappedRows, routeThreadKey, visibleDoneEntries, wrappedOpen],
  );
  // Open, the shelf sorts its rows under days; closed, its header says how
  // many wrapped today, so a thread filed away on its own is not lost.
  const doneDayLabels = useMemo(
    () =>
      wrappedOpen
        ? labelWrappedRowsByDay(
            renderedDoneEntries,
            (row) => wrappedShelfRowDoneAt(row, (done) => done.entry.doneAt),
            todayStartMs,
          )
        : null,
    [renderedDoneEntries, todayStartMs, wrappedOpen],
  );
  const wrappedTodayCount = useMemo(
    () =>
      wrappedRows.filter(
        (row) =>
          wrappedDayGroupOf(
            wrappedShelfRowDoneAt(row, (done) => done.entry.doneAt),
            todayStartMs,
          ) === "today",
      ).length,
    [wrappedRows, todayStartMs],
  );
  // What a family's rows show: the parent's summary line, and the hover
  // cards' "Started by" and "Threads" lines.
  const familyByThreadKey = useMemo(() => {
    const byKey = new Map<string, InboxThreadFamily>();
    for (const row of liveEntries) {
      if (row.children.length === 0 && row.remoteChildren.length === 0) continue;
      byKey.set(row.entry.threadKey, {
        summary: summarizeChildThreads([...row.children, ...row.remoteChildren]),
        open: childThreadFamilyOpenById[row.entry.threadKey] === true,
      });
    }
    return byKey;
  }, [childThreadFamilyOpenById, liveEntries]);
  // Where a thread another computer's agent started came from: the parent's
  // title as this app has it (else as the thread was told), and its computer.
  const remoteParentOf = useCallback(
    (thread: SidebarThreadSummary): RemoteParentLine | null => {
      const remoteOrigin = thread.remoteOrigin ?? null;
      if (remoteOrigin === null) return null;
      return {
        title:
          sidebarThreadByKey.get(
            scopedThreadKey(scopeThreadRef(remoteOrigin.environmentId, remoteOrigin.threadId)),
          )?.title ?? remoteOrigin.threadTitle,
        computerLabel: computerLabel(remoteOrigin.environmentId, remoteOrigin.environmentLabel),
      };
    },
    [computerLabel, sidebarThreadByKey],
  );
  // A live row standing on its own that another computer's agent started
  // says so where its project name sits; nested, its parent row says it.
  const remoteParentByThreadKey = useMemo(() => {
    const byKey = new Map<string, RemoteParentLine>();
    for (const row of liveEntries) {
      const line = remoteParentOf(row.entry.thread);
      if (line !== null) byKey.set(row.entry.threadKey, line);
    }
    return byKey;
  }, [liveEntries, remoteParentOf]);
  const lineageByThreadKey = useMemo(() => {
    const byKey = new Map<string, ThreadHoverCardLineage>();
    const add = (
      entry: InboxEntry,
      children: readonly InboxEntry[],
      remoteChildren: readonly InboxRemoteChild[],
    ) => {
      const parentThreadId = entry.thread.parentThreadId ?? null;
      const remoteParent = remoteParentOf(entry.thread);
      const startedBy =
        remoteParent !== null
          ? `${remoteParent.title} on ${remoteParent.computerLabel}`
          : parentThreadId === null
            ? null
            : (sidebarThreadByKey.get(
                scopedThreadKey(scopeThreadRef(entry.thread.environmentId, parentThreadId)),
              )?.title ?? null);
      const placedUnderKey = placedParentKeyOf(entry.thread);
      const placedUnder =
        placedUnderKey === null ? null : (sidebarThreadByKey.get(placedUnderKey)?.title ?? null);
      const threads =
        children.length === 0 && remoteChildren.length === 0
          ? null
          : childThreadsHoverLine(summarizeChildThreads([...children, ...remoteChildren]));
      if (startedBy !== null || threads !== null || placedUnder !== null) {
        byKey.set(entry.threadKey, { startedBy, placedUnder, threads });
      }
    };
    for (const row of liveEntries) {
      add(row.entry, row.children, row.remoteChildren);
      for (const child of row.children) add(child, [], NO_REMOTE_CHILDREN);
    }
    for (const row of doneEntries) {
      add(row.entry, row.children, row.remoteChildren);
      if (row.openChild) add(row.openChild, [], NO_REMOTE_CHILDREN);
    }
    return byKey;
  }, [doneEntries, liveEntries, remoteParentOf, sidebarThreadByKey]);
  // The requests waiting for the user's Allow, on the computers the machine
  // filter shows: a request belongs to the computer it would run on.
  // Moves one computer asked of another show as one row (Part 3c).
  const moveGroupable = useThreadMoveStagedApprovalCheck();
  const scopedLinkRequests = useMemo(
    () =>
      groupPendingLinkRequests(
        scopedEnvironmentIdValue === null
          ? pendingLinkRequests
          : pendingLinkRequests.filter(
              (pending) => pending.environmentId === scopedEnvironmentIdValue,
            ),
        moveGroupable,
      ),
    [moveGroupable, pendingLinkRequests, scopedEnvironmentIdValue],
  );
  // An asking chat this app lists says so on its own row; these have none.
  const allUnlistedChatReads = useUnlistedChatReads();
  const unlistedChatReads =
    scopedEnvironmentIdValue === null
      ? allUnlistedChatReads
      : allUnlistedChatReads.filter(({ requests }) =>
          requests.some((request) => request.environmentId === scopedEnvironmentIdValue),
        );
  const shownLinkRequests = useHeldRequests(scopedLinkRequests, linkRequestRowKey, turnHold);
  const toggleChildThreadFamily = useCallback(
    (parentThreadKey: string) => {
      setChildThreadFamilyOpen(
        parentThreadKey,
        useUiStateStore.getState().childThreadFamilyOpenById[parentThreadKey] !== true,
      );
    },
    [setChildThreadFamilyOpen],
  );
  const toggleWrappedOpen = useCallback(() => {
    setInboxWrappedOpen(!useUiStateStore.getState().inboxWrappedOpen);
  }, [setInboxWrappedOpen]);

  // A new scope is a new list; the reveals from the old one mean nothing here.
  useEffect(() => {
    setRevealedLiveCount(0);
    setIdleExpanded(false);
    setRevealedDoneCount(0);
  }, [scopedEnvironmentIdValue, scopedProjectKeyList]);

  // A computer as the headers name it, with its connection when that isn't fine.
  const describeComputer = useCallback(
    (environmentId: EnvironmentId) => {
      const machine = environmentScopeOptions.find(
        (option) => option.environmentId === environmentId,
      );
      const record = savedEnvironmentRegistry[environmentId];
      const MachineIcon = machine?.isPrimary ? MonitorIcon : CloudIcon;
      return {
        label: machine?.label ?? "Computer",
        icon: <MachineIcon className="size-3.5 text-muted-foreground" />,
        status:
          record && !machine?.isPrimary
            ? savedComputerStatusLabels[
                savedComputerConnection(record, savedEnvironmentRuntimeById[environmentId])
              ]
            : null,
      };
    },
    [environmentScopeOptions, savedEnvironmentRegistry, savedEnvironmentRuntimeById],
  );

  // The live list as drawn: one section, or a section per project or
  // computer. Groups take the families as built (a family goes where its
  // parent goes) and the rows the fold left showing, in list order, so pins
  // still lead inside each group. A folded group keeps only the row holding
  // the thread open in the chat; its header still counts everything in it.
  const liveSections = useMemo((): readonly InboxLiveSection[] => {
    // A folded section still shows a project's lead chat, which never folds,
    // and the row holding the thread open in the chat.
    const shownWhileFolded = (rows: readonly InboxLiveRow<InboxEntry>[]) =>
      rows.filter(
        (row) =>
          row.entry.isLead ||
          row.entry.threadKey === routeThreadKey ||
          inboxLiveRowHoldsOpenChild(row, openInboxKey),
      );
    if (turnRows !== null) {
      return INBOX_TURNS.map((turn) => {
        const collapsed = collapsedInboxGroups[inboxTurnGroupKey(turn)] === true;
        const rows = visibleLiveEntries.filter((row) => turnOf(row) === turn);
        return {
          group: null,
          turn: {
            key: turn,
            count: turnRows.filter((item) => item.turn === turn).length,
            collapsed,
          },
          rows: collapsed ? shownWhileFolded(rows) : rows,
        };
      });
    }
    if (sidebarGrouping === "none") {
      return [{ group: null, turn: null, rows: visibleLiveEntries }];
    }
    const groupKeyOf = (row: (typeof liveEntries)[number]) =>
      inboxLiveGroupKey(sidebarGrouping, row);
    const countsByKey = new Map(
      groupInboxLiveRows(liveEntries, groupKeyOf).map(
        (group) => [group.key, countInboxRowAttention(group.rows)] as const,
      ),
    );
    return groupInboxLiveRows(visibleLiveEntries, groupKeyOf).map((group) => {
      const first = group.rows[0]!.entry;
      const collapsed = collapsedInboxGroups[group.key] === true;
      const counts = countsByKey.get(group.key) ?? countInboxRowAttention(group.rows);
      let label: string;
      let icon: React.ReactNode;
      let status: string | null = null;
      if (sidebarGrouping === "project") {
        const project = sidebarProjectByKey.get(first.projectKey);
        label = project?.displayName ?? first.projectLabel ?? "Project";
        icon = project ? (
          <ProjectFavicon
            cwd={project.cwd}
            environmentId={project.environmentId}
            name={project.displayName}
            className="size-3.5 shrink-0"
          />
        ) : null;
      } else {
        ({ label, icon, status } = describeComputer(first.thread.environmentId));
      }
      return {
        group: {
          key: group.key,
          label,
          icon,
          status,
          needsYou: counts.needsYou,
          working: counts.working,
          collapsed,
        },
        turn: null,
        rows: collapsed ? shownWhileFolded(group.rows) : group.rows,
      };
    });
  }, [
    collapsedInboxGroups,
    describeComputer,
    liveEntries,
    openInboxKey,
    routeThreadKey,
    sidebarGrouping,
    sidebarProjectByKey,
    turnOf,
    turnRows,
    visibleLiveEntries,
  ]);
  const toggleInboxGroup = useCallback(
    (groupKey: string) => {
      setInboxGroupCollapsed(
        groupKey,
        useUiStateStore.getState().collapsedInboxGroups[groupKey] !== true,
      );
    },
    [setInboxGroupCollapsed],
  );
  const toggleTurnSection = useCallback(
    (turn: InboxTurn) => toggleInboxGroup(inboxTurnGroupKey(turn)),
    [toggleInboxGroup],
  );
  const handleGroupingChange = useCallback(
    (grouping: SidebarGrouping) => {
      updateSettings({ sidebarGrouping: grouping });
    },
    [updateSettings],
  );
  const handleSortChange = useCallback(
    (sort: InboxSort) => {
      setRevealedLiveCount(0);
      // The first custom order is the one on screen, so nothing jumps. One
      // already saved stays saved through other sorts.
      updateSettings(
        sort === "custom" && inboxCustomOrder.length === 0
          ? {
              inboxSort: sort,
              inboxCustomOrder: seedInboxCustomOrder(inboxThreads, inboxSort),
            }
          : { inboxSort: sort },
      );
    },
    [inboxCustomOrder.length, inboxSort, inboxThreads, updateSettings],
  );
  const handleResetCustomOrder = useCallback(async () => {
    const api = readLocalApi();
    if (!api) return;
    const confirmed = await api.dialogs.confirm(
      "Reset your custom order?\n\nThreads go back to most recent first. You can't undo this.",
    );
    if (confirmed) {
      // Groups take their places afresh from the reset rows.
      updateSettings({
        inboxCustomOrder: seedInboxCustomOrder(inboxThreads, "recent"),
        inboxCustomGroupOrder: [],
      });
    }
  }, [inboxThreads, updateSettings]);
  // The scope menu is memoized; these change with the inbox's threads, which
  // a streaming reply changes many times a second.
  const scopeMenuHandlers = useStableHandlers({
    onSortChange: handleSortChange,
    onResetCustomOrder: handleResetCustomOrder,
    onAddProject: (opener?: HTMLElement) =>
      openAddProject(opener ? { returnFocus: opener } : undefined),
  });
  // What a move reads when it happens; the menu and the drag outlive a render.
  const inboxSortRef = useRef(inboxSort);
  inboxSortRef.current = inboxSort;
  const inboxMoveSource = {
    // Sorted by turn, a row trades places only with rows the user can see.
    liveEntries: turnRows === null ? liveEntries : liveSections.flatMap((section) => section.rows),
    inboxCustomOrder,
    inboxGroupOrder,
    customSeenGroups,
    inboxThreads,
    sidebarThreads,
    sidebarGrouping,
    turnOf,
    turnsByComputer,
    shownGroups: liveSections.flatMap((section) => (section.group ? [section.group.key] : [])),
  };
  const inboxMoveSourceRef = useRef(inboxMoveSource);
  inboxMoveSourceRef.current = inboxMoveSource;
  const inboxPeersOf = useCallback((threadKey: string) => {
    const {
      liveEntries: rows,
      sidebarGrouping: grouping,
      turnOf: sectionOf,
      turnsByComputer: partsTurns,
    } = inboxMoveSourceRef.current;
    const peers = inboxCustomOrderPeers(rows, threadKey, (row) => {
      const turn = sectionOf(row);
      if (turn !== undefined) {
        return partsTurns ? `${turn}:${inboxLiveGroupKey("computer", row)}` : turn;
      }
      return grouping === "none" ? null : inboxLiveGroupKey(grouping, row);
    });
    // "Your turn" goes by the wait, so no row there can be moved.
    const own = rows.find((row) => row.entry.threadKey === threadKey);
    return own !== undefined && sectionOf(own) === "yours" ? [threadKey] : peers;
  }, []);
  const moveInboxRow = useCallback(
    (threadKey: string, toIndex: number) => {
      const source = inboxMoveSourceRef.current;
      updateSettings({
        inboxCustomOrder: trimInboxCustomOrder(
          moveInInboxCustomOrder({
            customOrder: source.inboxCustomOrder,
            threads: source.inboxThreads,
            peers: inboxPeersOf(threadKey),
            threadKey,
            toIndex,
          }),
          source.sidebarThreads,
        ),
      });
      releaseTurnHold();
    },
    [inboxPeersOf, releaseTurnHold, updateSettings],
  );
  const moveInboxGroup = useCallback(
    (groupKey: string, toIndex: number) => {
      const source = inboxMoveSourceRef.current;
      updateSettings({
        inboxGroupOrder: moveInInboxGroupOrder({
          groupOrder: source.inboxGroupOrder,
          shownGroups: source.shownGroups,
          groupKey,
          toIndex,
        }),
      });
    },
    [updateSettings],
  );
  const openFleetComputer = useCallback(
    (environmentId: EnvironmentId) => {
      closeSheet();
      void navigate({ to: "/fleet/$environmentId", params: { environmentId } });
    },
    [closeSheet, navigate],
  );
  const openInboxGroupMenu = useCallback(
    async (groupKey: string, position: { readonly x: number; readonly y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const before = inboxMoveSourceRef.current;
      const index = before.shownGroups.indexOf(groupKey);
      // "project:" or "computer:": the two groupings keep separate orders.
      const kind = groupKey.slice(0, groupKey.indexOf(":") + 1);
      const computerId = linkedComputerOfGroup(
        groupKey,
        primaryEnvironmentId,
        useSavedEnvironmentRegistryStore.getState().byId,
      );
      const clicked = await api.contextMenu.show(
        describeInboxGroupMenu({
          canMoveUp: index > 0,
          canMoveDown: index < before.shownGroups.length - 1,
          // In the custom sort, remembered places count too: resetting takes
          // them afresh from where each group's first row stands now.
          hasSavedOrder: [
            ...before.inboxGroupOrder,
            ...(inboxSortRef.current === "custom" ? before.customSeenGroups : []),
          ].some((key) => key.startsWith(kind)),
          isLinkedComputer: computerId !== null,
        }),
        position,
      );
      if (computerId !== null && clicked === "open-in-fleet") {
        openFleetComputer(computerId);
        return;
      }
      if (computerId !== null && clicked === "disconnect") {
        void disconnectComputer(computerId);
        return;
      }
      // From wherever it is by the time the item is picked.
      const source = inboxMoveSourceRef.current;
      const current = source.shownGroups.indexOf(groupKey);
      if (clicked === "reset") {
        // The custom sort's remembered places go too, so it takes them afresh
        // from where each group's first row stands now.
        updateSettings({
          inboxGroupOrder: source.inboxGroupOrder.filter((key) => !key.startsWith(kind)),
          inboxCustomGroupOrder: source.customSeenGroups.filter((key) => !key.startsWith(kind)),
        });
      } else if (clicked === "move-up" || clicked === "move-down") {
        const toIndex = current + (clicked === "move-up" ? -1 : 1);
        if (current !== -1 && toIndex >= 0 && toIndex < source.shownGroups.length) {
          moveInboxGroup(groupKey, toIndex);
        }
      }
    },
    [moveInboxGroup, openFleetComputer, primaryEnvironmentId, updateSettings],
  );
  const inboxListLayoutKey = useMemo(
    () =>
      inboxSort === "custom" || sidebarGrouping !== "none" || sortsByTurn
        ? `${labelsTurnComputers}|${liveSections
            .map(
              (section) =>
                `${section.turn?.key ?? section.group?.key ?? ""}:${(section.turn ?? section.group)?.collapsed === true}:${section.rows
                  .map(
                    (row) =>
                      // A family's summary line and its open children both add height.
                      `${row.entry.threadKey}:${row.children.length + row.remoteChildren.length > 0}:${row.shownChildren.length + row.shownRemoteChildren.length}`,
                  )
                  .join(",")}`,
            )
            .join(";")}`
        : "",
    [inboxSort, labelsTurnComputers, liveSections, sidebarGrouping, sortsByTurn],
  );
  const turnListRef = useTurnSlide(turnRows, inboxListLayoutKey);
  // A swipe on a row runs the menu's action of the same name; the two that
  // file a thread away without asking offer Undo (see useThreadRowSwipes), as
  // a drag that changes what a thread is under does.
  const { handleRowSwipe, swipeUndo, dismissSwipeUndo, offerUndo } = useThreadRowSwipes();
  const inboxThreadDrag = useMemo<InboxThreadDrag>(() => {
    const rowsNow = () => inboxMoveSourceRef.current.liveEntries;
    const peersNow = (threadKey: string) =>
      inboxSortRef.current === "custom" ? inboxPeersOf(threadKey) : [];
    const threadNow = (threadKey: string) => sidebarThreadByKeyRef.current.get(threadKey);
    return {
      canDrag: (threadKey) => {
        const thread = threadNow(threadKey);
        if (thread === undefined) return false;
        const parent = parseScopedThreadKey(drawnParentKey(rowsNow(), threadKey) ?? "");
        return (
          environmentSupportsThreadPlacement(thread.environmentId) ||
          (parent !== null && environmentSupportsThreadPlacement(parent.environmentId)) ||
          peersNow(threadKey).length > 1
        );
      },
      titleOf: (threadKey) => threadNow(threadKey)?.title ?? "",
      // One another computer's agent started stays that thread's.
      isUnderAnother: (threadKey) =>
        drawnParentKey(rowsNow(), threadKey) !== null && !threadNow(threadKey)?.remoteOrigin,
      rulesOf: (threadKey) => {
        const thread = threadNow(threadKey);
        if (thread === undefined) return null;
        return {
          rows: rowsNow(),
          peers: peersNow(threadKey),
          refusalOf: (underKey) => {
            const under = threadNow(underKey);
            return under === undefined
              ? PLACEMENT_REFUSALS.gone
              : placementCheck(useStore.getState(), thread)(under);
          },
        };
      },
      onDrop: async (threadKey, drop) => {
        if (drop.kind === "refused") return;
        if (drop.kind === "reorder") {
          moveInboxRow(threadKey, drop.toIndex);
          return;
        }
        const thread = threadNow(threadKey);
        const under = drop.kind === "under" ? threadNow(drop.underKey) : null;
        if (thread === undefined || under === undefined) return;
        const before = drop.kind === "under" && drop.beforeKey ? threadNow(drop.beforeKey) : null;
        const joins =
          drop.kind === "under" && drawnParentKey(rowsNow(), threadKey) !== drop.underKey;
        try {
          const { moveThreadUnder } = await import("../threadPlacementMoves");
          const undo = await moveThreadUnder({
            threadRef: scopeThreadRef(thread.environmentId, thread.id),
            under: under === null ? null : scopeThreadRef(under.environmentId, under.id),
            beforeId: before?.id ?? null,
          });
          // Under a folded thread it would vanish into the count.
          if (joins) setChildThreadFamilyOpen(drop.underKey, true);
          releaseTurnHold();
          if (undo !== null) {
            offerUndo(
              under === null
                ? { verb: "Now its own thread:", title: thread.title, undo }
                : { verb: "Put under", title: under.title, movedTitle: thread.title, undo },
            );
          }
        } catch (error) {
          toastManager.add(failureNotice({ title: "Couldn't move the thread", error }));
        }
      },
    };
  }, [inboxPeersOf, moveInboxRow, offerUndo, releaseTurnHold, setChildThreadFamilyOpen]);
  const inboxGroupReorder = useMemo<InboxGroupReorder | null>(
    () => (sidebarGrouping === "none" ? null : { onMove: moveInboxGroup }),
    [moveInboxGroup, sidebarGrouping],
  );

  // Exactly the inbox rows drawn, in order: jump labels, shift-range
  // selection, previous/next and prewarming walk this list.
  const orderedThreadKeysNow = useMemo(
    () => [
      ...liveSections.flatMap((section) => section.rows.flatMap(inboxLiveRowThreadKeys)),
      ...renderedDoneEntries.flatMap(({ kind, row }) =>
        kind === "remote"
          ? []
          : row.openChild
            ? [row.entry.threadKey, row.openChild.threadKey]
            : [row.entry.threadKey],
      ),
    ],
    [liveSections, renderedDoneEntries],
  );
  // Kept while the rows are the same: every row is handed this list, and a
  // streaming thread rebuilds the sections many times a second.
  const orderedThreadKeys = useKept(orderedThreadKeysNow, shallow);
  // The general chats in the General Chats list's order. They never join the
  // inbox, so while one is open previous/next walk these instead: chat to
  // chat, the way the list shows them. Where the chats are an open section
  // at the foot of this list, previous/next walk the whole list top to
  // bottom, chats last, as it reads.
  const { chats: generalChats, startChat: startGeneralChat } = useGeneralChats(
    generalChatsInThreads ? { environmentId: scopedEnvironmentIdValue } : undefined,
  );
  const generalChatsSectionOpen = useUiStateStore((store) => store.inboxGeneralChatsOpen);
  const generalChatThreadKeys = useMemo(
    () =>
      generalChats.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [generalChats],
  );
  const listedTraversalKeys = useMemo(
    () => [...orderedThreadKeys, ...generalChatThreadKeys],
    [generalChatThreadKeys, orderedThreadKeys],
  );
  const traversalThreadKeys =
    generalChatsInThreads && generalChatsSectionOpen
      ? listedTraversalKeys
      : routeThreadKey !== null && generalChatThreadKeys.includes(routeThreadKey)
        ? generalChatThreadKeys
        : orderedThreadKeys;

  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef) => {
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(scopedThreadKey(threadRef));
      closeSheet();
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    },
    [clearSelection, closeSheet, navigate, setSelectionAnchor],
  );

  // What the list shows (see destinationLists). This component stays mounted
  // either way, so the thread shortcuts work on every page.
  const destinationList = resolveShownDestinationList(selectedDestination, isMobile);
  const PageListBody =
    destinationList !== null && destinationList.body !== "inbox" ? destinationList.body : null;

  // The sidebar's commands in the palette: the same traversal its shortcuts
  // use, offered only when there is a thread that way, and the wrapped shelf
  // while it is on screen.
  const adjacentThreadRef = (direction: "previous" | "next") => {
    const targetKey = resolveAdjacentThreadId({
      threadIds: traversalThreadKeys,
      currentThreadId: routeThreadKey,
      direction,
    });
    const target = targetKey ? sidebarThreadByKey.get(targetKey) : undefined;
    return target ? scopeThreadRef(target.environmentId, target.id) : null;
  };
  const previousThreadRef = adjacentThreadRef("previous");
  const nextThreadRef = adjacentThreadRef("next");
  useCommandHandlers({
    "thread.previous": previousThreadRef !== null && {
      run: () => navigateToThread(previousThreadRef),
    },
    "thread.next": nextThreadRef !== null && { run: () => navigateToThread(nextThreadRef) },
    // Only where the inbox and its wrapped shelf are on screen, not under a
    // page's own list (Settings, Computers).
    "inbox.showWrapped": PageListBody === null &&
      wrappedRows.length > 0 && {
        ...(wrappedOpen ? { title: "Hide wrapped threads" } : {}),
        run: toggleWrappedOpen,
      },
  });

  // A request opens where it can be read in full: the thread that asked, when
  // this app has it, else the Fleet page of the computer it would run on.
  const openLinkRequest = useCallback(
    (environmentId: EnvironmentId, request: ComputerLinkPendingRequest) => {
      const asking =
        useStore.getState().environmentStateById[request.parentEnvironmentId]?.threadShellById[
          request.parentThreadId
        ];
      if (asking !== undefined) {
        navigateToThread(scopeThreadRef(request.parentEnvironmentId, request.parentThreadId));
        return;
      }
      closeSheet();
      void navigate({ to: "/fleet/$environmentId", params: { environmentId } });
    },
    [closeSheet, navigate, navigateToThread],
  );

  // A child on a computer this app can't see opens read through the link,
  // where its parent's computer does that (LinkedThreadView).
  const readsLinked = useConnectedComputerCapabilityCheck("linkedThreadRead");
  const openLinkedChild = useCallback<RemoteChildOpen>(
    (child) => {
      const ref = linkedRefOf(child);
      if (ref === null) return;
      closeSheet();
      void navigate({
        to: "/linked/$computerId/$linkedThreadId",
        params: linkedThreadRouteParams(ref),
      });
    },
    [closeSheet, navigate],
  );
  const linkedChildOpener = (child: InboxRemoteChild): RemoteChildOpen | undefined =>
    child.parentRef !== undefined &&
    linkedRefOf(child) !== null &&
    readsLinked(child.parentRef.environmentId)
      ? openLinkedChild
      : undefined;

  const navigateToDraft = useCallback(
    (draftId: DraftId) => {
      // Unconditional: also drops a stale selection anchor left by plain-click
      // navigation, so a later shift-click starts fresh instead of ranging from
      // a row that is no longer the context. (clearSelection no-ops when there
      // is nothing to clear.)
      clearSelection();
      closeSheet();
      void navigate({
        to: "/draft/$draftId",
        params: { draftId },
        search: preserveRightPanelSearchParamsForDraftNavigation,
      });
    },
    [clearSelection, closeSheet, navigate],
  );

  const handleThreadClick = useCallback(
    (event: React.MouseEvent, threadRef: ScopedThreadRef, rowKeys: readonly string[]) => {
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const threadKey = scopedThreadKey(threadRef);
      const currentSelectionCount = useThreadSelectionStore.getState().selectedThreadKeys.size;

      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }

      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(threadKey, rowKeys);
        return;
      }

      if (currentSelectionCount > 0) {
        clearSelection();
      }
      setSelectionAnchor(threadKey);
      closeSheet();
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    },
    [
      clearSelection,
      closeSheet,
      navigate,
      rangeSelectTo,
      setSelectionAnchor,
      toggleThreadSelection,
    ],
  );

  const openPrLink = useOpenThreadPullRequest(closeSheet);

  const attemptArchiveThread = useCallback(
    async (threadRef: ScopedThreadRef) => {
      try {
        await archiveThread(threadRef);
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: "Couldn't archive the thread",
            error,
          }),
        );
      }
    },
    [archiveThread],
  );

  const markThreadDone = useCallback((threadKey: string) => {
    markThreadDoneByKey(threadKey);
  }, []);
  const reopenThread = useCallback((threadKey: string) => {
    reopenThreadByKey(threadKey);
  }, []);

  const cancelRename = useCallback(() => {
    setRenamingThreadKey(null);
    renamingInputRef.current = null;
  }, []);

  const commitRename = useCallback(
    async (threadRef: ScopedThreadRef, newTitle: string, originalTitle: string) => {
      const threadKey = scopedThreadKey(threadRef);
      const finishRename = () => {
        setRenamingThreadKey((current) => {
          if (current !== threadKey) return current;
          renamingInputRef.current = null;
          return null;
        });
      };

      const trimmed = newTitle.trim();
      if (trimmed.length === 0) {
        toastManager.add({ type: "warning", title: "Thread title can't be empty" });
        finishRename();
        return;
      }
      if (trimmed === originalTitle) {
        finishRename();
        return;
      }
      const api = readEnvironmentApi(threadRef.environmentId);
      if (!api) {
        finishRename();
        return;
      }
      try {
        await api.orchestration.dispatchCommand({
          type: "thread.meta.update",
          commandId: newCommandId(),
          threadId: threadRef.threadId,
          title: trimmed,
        });
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: "Couldn't rename the thread",
            error,
          }),
        );
      }
      finishRename();
    },
    [],
  );

  // The thread menu (useThreadMenu), the same one General chats and the
  // command palette offer. A row here renames in place, and the inbox says
  // whether it offers Wrap up or Reopen.
  const threadMenu = useThreadMenu();
  const inboxEntryByKeyRef = useRef(inboxEntryByKey);
  inboxEntryByKeyRef.current = inboxEntryByKey;
  const handleMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const threadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      await threadMenu.openSelection(
        threadKeys,
        position,
        (threadKey) => {
          const entry = inboxEntryByKeyRef.current.get(threadKey);
          return entry ? { isDone: entry.isDone, canMarkDone: entry.canMarkDone } : null;
        },
        () => {
          removeFromSelection(threadKeys);
          clearSelection();
        },
      );
    },
    [clearSelection, removeFromSelection, threadMenu],
  );

  // The menu's Move up and Move down: for a thread under another one among
  // the ones beside it, and for a top-level row in the custom order.
  const inboxCustomOrderMenu = useCallback(
    (threadKey: string) => {
      const siblingsNow = () => {
        const { liveEntries: rows } = inboxMoveSourceRef.current;
        const parentKey = drawnParentKey(rows, threadKey);
        return parentKey === null
          ? null
          : {
              parentKey,
              keys: rows.flatMap((row) =>
                row.children.flatMap((child) =>
                  drawnParentKey([row], child.threadKey) === parentKey ? [child.threadKey] : [],
                ),
              ),
            };
      };
      const siblings = siblingsNow();
      if (siblings !== null) {
        const ref = parseScopedThreadKey(threadKey);
        const parentRef = parseScopedThreadKey(siblings.parentKey);
        if (
          ref === null ||
          parentRef === null ||
          !environmentSupportsThreadPlacement(parentRef.environmentId)
        ) {
          return null;
        }
        const at = siblings.keys.indexOf(threadKey);
        return {
          canMoveUp: at > 0,
          canMoveDown: at < siblings.keys.length - 1,
          move: async (delta: -1 | 1) => {
            const current = siblingsNow();
            if (current === null || current.parentKey !== siblings.parentKey) return;
            const from = current.keys.indexOf(threadKey);
            if (current.keys[from + delta] === undefined) return;
            const beforeKey = current.keys[delta === -1 ? from - 1 : from + 2];
            try {
              const { moveThreadUnder } = await import("../threadPlacementMoves");
              await moveThreadUnder({
                threadRef: ref,
                under: parentRef,
                beforeId: beforeKey ? (parseScopedThreadKey(beforeKey)?.threadId ?? null) : null,
              });
            } catch (error) {
              toastManager.add(failureNotice({ title: "Couldn't move the thread", error }));
            }
          },
        };
      }
      if (inboxSortRef.current !== "custom") return null;
      const peers = inboxPeersOf(threadKey);
      const index = peers.indexOf(threadKey);
      if (index === -1) return null;
      return {
        canMoveUp: index > 0,
        canMoveDown: index < peers.length - 1,
        // One row from wherever it is by the time the item is picked: another
        // window may have moved it while the menu was open.
        move: (delta: -1 | 1) => {
          const current = inboxPeersOf(threadKey);
          const toIndex = current.indexOf(threadKey) + delta;
          if (toIndex >= 0 && toIndex < current.length) moveInboxRow(threadKey, toIndex);
        },
      };
    },
    [inboxPeersOf, moveInboxRow],
  );
  // The thread's title in the chat header offers the same items.
  useEffect(() => provideInboxCustomOrderMenu(inboxCustomOrderMenu), [inboxCustomOrderMenu]);
  const handleThreadContextMenu = useCallback(
    async (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      const threadKey = scopedThreadKey(threadRef);
      const entry = inboxEntryByKeyRef.current.get(threadKey);
      await threadMenu.open(
        {
          threadRef,
          inbox: entry ? { isDone: entry.isDone, canMarkDone: entry.canMarkDone } : null,
          customOrder: inboxCustomOrderMenu(threadKey),
          renameInPlace: () => {
            const thread = sidebarThreadByKeyRef.current.get(threadKey);
            if (!thread) return;
            setRenamingThreadKey(threadKey);
            setRenamingTitle(thread.title);
            renamingCommittedRef.current = false;
          },
        },
        position,
      );
    },
    [inboxCustomOrderMenu, threadMenu],
  );

  // Compose follows the thread you are in, kept inside the scope while the
  // list is narrowed to projects (see resolveScopedComposeTarget).
  const handleComposeClick = useCallback(() => {
    closeSheet();
    const openProjectRef = resolveThreadActionProjectRef({
      activeDraftThread,
      activeThread,
      defaultProjectRef: null,
      handleNewThread,
    });
    const scopedTarget = resolveScopedComposeTarget({
      scopedProjectKeys,
      openProjectKey: openProjectRef === null ? null : resolveProjectKeyForRef(openProjectRef),
      projectByKey: sidebarProjectByKey,
      scopedEnvironmentId: scopedEnvironmentIdValue,
      primaryEnvironmentId,
    });
    const projectRef =
      scopedTarget.kind === "member"
        ? scopeProjectRef(scopedTarget.member.environmentId, scopedTarget.member.id)
        : (openProjectRef ?? defaultProjectRef);
    if (!projectRef) {
      return;
    }
    // General chats run in per-thread scratch directories; branch and worktree
    // seeding does not apply to them.
    if (generalChatProjectKeys.has(resolveProjectKeyForRef(projectRef))) {
      void startNewGeneralChatThread(handleNewThread, projectRef);
      return;
    }
    void handleNewThread(projectRef);
  }, [
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    generalChatProjectKeys,
    handleNewThread,
    closeSheet,
    primaryEnvironmentId,
    resolveProjectKeyForRef,
    scopedEnvironmentIdValue,
    scopedProjectKeys,
    sidebarProjectByKey,
  ]);

  const handleNewGeneralChatClick = useCallback(() => {
    if (startGeneralChat === null) return;
    closeSheet();
    startGeneralChat();
  }, [closeSheet, startGeneralChat]);

  // The rail's New thread is this button on a wide screen, where the list
  // header no longer draws its own.
  const setListNewThread = useListNewThreadStore((store) => store.setStart);
  useEffect(() => {
    setListNewThread(handleComposeClick);
    return () => setListNewThread(null);
  }, [handleComposeClick, setListNewThread]);

  const handleScopeChange = useCallback(
    (projectKeys: readonly string[]) => {
      setInboxProjectScope(projectKeys);
      setRoomsOnly(false);
    },
    [setInboxProjectScope],
  );
  // Toggles against the scope in force, so a pick that has lapsed (a project
  // removed, or off the scoped machine) is not quietly revived by the next one.
  const handleToggleScopeProject = useCallback(
    (projectKey: string) => {
      handleScopeChange(toggleProjectScopeKey(scopedProjectKeys, projectKey));
    },
    [handleScopeChange, scopedProjectKeys],
  );

  const handleEnvironmentScopeChange = useCallback(
    (environmentId: string | null) => {
      setInboxEnvironmentScope(environmentId);
      setRoomsOnly(false);
    },
    [setInboxEnvironmentScope],
  );

  const getCurrentSidebarShortcutContext = useCallback(
    () => ({
      terminalFocus: isTerminalFocused(),
      terminalOpen: routeThreadRef
        ? selectThreadTerminalState(
            useTerminalStateStore.getState().terminalStateByThreadKey,
            routeThreadRef,
          ).terminalOpen
        : false,
      modelPickerOpen,
    }),
    [modelPickerOpen, routeThreadRef],
  );
  const shortcutLabelOptions = useMemo(
    () => ({
      platform,
      context: { terminalFocus: false, terminalOpen: false },
    }),
    [platform],
  );
  const commandPaletteShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "commandPalette.toggle",
    shortcutLabelOptions,
  );

  const threadJumpCommandByKey = useMemo(() => {
    const mapping = new Map<string, NonNullable<ReturnType<typeof threadJumpCommandForIndex>>>();
    for (const [visibleThreadIndex, threadKey] of orderedThreadKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(visibleThreadIndex);
      if (!jumpCommand) {
        return mapping;
      }
      mapping.set(threadKey, jumpCommand);
    }

    return mapping;
  }, [orderedThreadKeys]);
  const threadJumpThreadKeys = useMemo(
    () => [...threadJumpCommandByKey.keys()],
    [threadJumpCommandByKey],
  );
  const sidebarShortcutContext = useMemo(
    () => ({
      terminalFocus: false,
      terminalOpen: routeThreadRef
        ? selectThreadTerminalState(
            useTerminalStateStore.getState().terminalStateByThreadKey,
            routeThreadRef,
          ).terminalOpen
        : false,
      modelPickerOpen,
    }),
    [modelPickerOpen, routeThreadRef],
  );
  const threadJumpLabelByKey = useMemo(
    () =>
      buildThreadJumpLabelMap({
        keybindings,
        platform,
        terminalOpen: sidebarShortcutContext.terminalOpen,
        threadJumpCommandByKey,
      }),
    [keybindings, platform, sidebarShortcutContext.terminalOpen, threadJumpCommandByKey],
  );
  const shouldShowThreadJumpHintsNow = shouldShowThreadJumpHintsForModifiers(
    shortcutModifiers,
    keybindings,
    { platform, context: sidebarShortcutContext },
  );
  const visibleThreadJumpLabelByKey = showThreadJumpHints
    ? threadJumpLabelByKey
    : EMPTY_THREAD_JUMP_LABELS;

  // On a phone the sidebar is a sheet that mounts each time it opens, so it
  // prewarms nothing on its own there; rows still load on a touch.
  const idlePrewarmThreadKeyList = isMobile
    ? ""
    : getSidebarIdlePrewarmThreadIds({
        traversalThreadIds: orderedThreadKeys,
        activeThreadId: routeThreadKey,
      }).join("\n");
  useEffect(
    () => requestIdleThreadDetailPrewarm(threadRefsFromKeyList(idlePrewarmThreadKeyList)),
    [idlePrewarmThreadKeyList],
  );

  // While the jump numbers are on screen the user is about to press one.
  const threadJumpThreadKeyList = threadJumpThreadKeys.join("\n");
  useEffect(() => {
    if (!showThreadJumpHints) {
      return;
    }
    return prewarmThreadJumpTargets(threadRefsFromKeyList(threadJumpThreadKeyList));
  }, [showThreadJumpHints, threadJumpThreadKeyList]);

  useEffect(() => {
    updateThreadJumpHintsVisibility(shouldShowThreadJumpHintsNow);
  }, [shouldShowThreadJumpHintsNow, updateThreadJumpHintsVisibility]);

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      const shortcutContext = getCurrentSidebarShortcutContext();

      if (event.defaultPrevented || event.repeat || isKeyboardOwnedByDialog()) {
        return;
      }

      const command = resolveShortcutCommand(event, keybindings, {
        platform,
        context: shortcutContext,
      });
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        const targetThreadKey = resolveAdjacentThreadId({
          threadIds: traversalThreadKeys,
          currentThreadId: routeThreadKey,
          direction: traversalDirection,
        });
        if (!targetThreadKey) {
          return;
        }
        const targetThread = sidebarThreadByKey.get(targetThreadKey);
        if (!targetThread) {
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return;
      }

      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) {
        return;
      }

      const targetThreadKey = threadJumpThreadKeys[jumpIndex];
      if (!targetThreadKey) {
        return;
      }
      const targetThread = sidebarThreadByKey.get(targetThreadKey);
      if (!targetThread) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
    };

    window.addEventListener("keydown", onWindowKeyDown);

    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [
    getCurrentSidebarShortcutContext,
    keybindings,
    navigateToThread,
    platform,
    routeThreadKey,
    sidebarThreadByKey,
    threadJumpThreadKeys,
    traversalThreadKeys,
  ]);

  useEffect(() => {
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (!useThreadSelectionStore.getState().hasSelection()) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!shouldClearThreadSelectionOnMouseDown(target)) return;
      clearSelection();
    };

    window.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
    };
  }, [clearSelection]);

  const chatReadRows = unlistedChatReads.map(({ key, requests }) => (
    <Suspense key={key} fallback={null}>
      <LazyChatReadInboxRow requests={requests} />
    </Suspense>
  ));
  const linkRequestRows = shownLinkRequests.map((item) =>
    item.kind === "single" ? (
      <InboxLinkRequestRow
        key={linkRequestRowKey(item)}
        environmentId={item.environmentId}
        computerLabel={computerLabel(item.environmentId, item.environmentId)}
        askerLabel={computerLabel(item.request.parentEnvironmentId, item.request.fromLabel)}
        request={item.request}
        onOpen={() => openLinkRequest(item.environmentId, item.request)}
      />
    ) : (
      <InboxMoveGroupRow
        key={linkRequestRowKey(item)}
        computerLabel={computerLabel(item.environmentId, item.environmentId)}
        askerLabel={computerLabel(
          item.requests[0]!.parentEnvironmentId,
          item.requests[0]!.fromLabel,
        )}
        group={item}
        onOpen={() => openFleetComputer(item.environmentId)}
      />
    ),
  );

  const requestCount = shownLinkRequests.length + chatReadRows.length;
  const waitingCount =
    requestCount +
    (liveSections.find((section) => section.turn?.key === "yours")?.turn?.count ?? 0);
  const yourTurnFolded = collapsedInboxGroups[inboxTurnGroupKey("yours")] === true;

  // One live row and the children shown under it. The two lists place it.
  const renderLiveRow = (row: InboxLiveRow<InboxEntry>, underComputerLabel = false) => {
    const { entry, childShortTitles, wrappedParent } = row;
    const turnRow = turnRowByKey?.get(entry.threadKey);
    const indentsChildren = turnRow !== undefined;
    return (
      <>
        <InboxThreadRow
          thread={entry.thread}
          status={entry.status}
          outOfReach={entry.outOfReach}
          // A row names its project unless a project group's
          // header right above it already does. Scoped
          // to projects, it still names it: the menu that
          // says so is out of sight.
          projectLabel={leadRowPlace(
            entry.isLead,
            sidebarGrouping !== "project" ? entry.projectLabel : null,
          )}
          isLead={entry.isLead}
          // Under a project group's header the project's
          // mark is said once, there.
          showProjectMark={sidebarGrouping !== "project"}
          isActive={routeThreadKey === entry.threadKey}
          jumpLabel={visibleThreadJumpLabelByKey.get(entry.threadKey) ?? null}
          canMarkDone={entry.canMarkDone}
          orderedThreadKeys={orderedThreadKeys}
          renamingThreadKey={renamingThreadKey}
          renamingTitle={renamingTitle}
          setRenamingTitle={setRenamingTitle}
          renamingInputRef={renamingInputRef}
          renamingCommittedRef={renamingCommittedRef}
          handleThreadClick={handleThreadClick}
          navigateToThread={navigateToThread}
          handleMultiSelectContextMenu={handleMultiSelectContextMenu}
          handleThreadContextMenu={handleThreadContextMenu}
          clearSelection={clearSelection}
          commitRename={commitRename}
          cancelRename={cancelRename}
          markThreadDone={markThreadDone}
          listPullRequest={pullRequestByThreadKey.get(entry.threadKey) ?? null}
          linkedPullRequests={
            linkedPullRequestsByThreadKey.get(entry.threadKey) ?? NO_PULL_REQUESTS
          }
          openPrLink={openPrLink}
          family={familyByThreadKey.get(entry.threadKey) ?? null}
          onToggleFamily={toggleChildThreadFamily}
          wrappedParentTitle={wrappedParent?.thread.title ?? null}
          wrappedParentPlacedIt={placedParentKeyOf(entry.thread) !== null}
          remoteParent={remoteParentByThreadKey.get(entry.threadKey) ?? null}
          lineage={lineageByThreadKey.get(entry.threadKey)}
          onSwipeAction={handleRowSwipe}
          turn={turnRow?.turn}
          turnReason={turnRow?.reason?.status}
          turnSince={turnRow?.reason?.since}
          startedWorkSince={turnRow?.turn === "working" ? startedWorkSince(row) : undefined}
          showComputerMark={!underComputerLabel}
        />
        {inboxFamilyRows(row).map((item) => {
          if (item.kind === "remote") {
            return (
              <InboxRemoteChildRow
                key={item.child.threadKey}
                child={item.child}
                shortTitle={childShortTitles.get(item.child.threadKey)}
                onSetDone={setRemoteChildDone}
                onOpen={linkedChildOpener(item.child)}
                isActive={item.child.threadKey === linkedRouteKey}
                indented={indentsChildren}
                place={familyRowPlaceOf(item)}
              />
            );
          }
          const { child } = item;
          return (
            <InboxChildRow
              key={child.threadKey}
              thread={child.thread}
              shortTitle={childShortTitles.get(child.threadKey)}
              status={child.status}
              outOfReach={child.outOfReach}
              isDone={child.isDone}
              doneAt={child.doneAt}
              isActive={routeThreadKey === child.threadKey}
              jumpLabel={visibleThreadJumpLabelByKey.get(child.threadKey) ?? null}
              canMarkDone={child.canMarkDone}
              orderedThreadKeys={orderedThreadKeys}
              renamingThreadKey={renamingThreadKey}
              renamingTitle={renamingTitle}
              setRenamingTitle={setRenamingTitle}
              renamingInputRef={renamingInputRef}
              renamingCommittedRef={renamingCommittedRef}
              handleThreadClick={handleThreadClick}
              navigateToThread={navigateToThread}
              handleMultiSelectContextMenu={handleMultiSelectContextMenu}
              handleThreadContextMenu={handleThreadContextMenu}
              clearSelection={clearSelection}
              commitRename={commitRename}
              cancelRename={cancelRename}
              markThreadDone={markThreadDone}
              reopenThread={reopenThread}
              lineage={lineageByThreadKey.get(child.threadKey)}
              onSwipeAction={handleRowSwipe}
              indented={indentsChildren}
              place={familyRowPlaceOf(item)}
              showProjectMark={
                // Beside the thread it is drawn under, which may itself be a child.
                child.projectKey !==
                (row.children.find(
                  (other) =>
                    other.threadKey === row.placement?.starterKeyByKey.get(child.threadKey),
                )?.projectKey ?? entry.projectKey)
              }
              computerLabel={
                child.thread.environmentId === entry.thread.environmentId
                  ? null
                  : computerLabel(child.thread.environmentId, "another computer")
              }
            />
          );
        })}
      </>
    );
  };

  return (
    <>
      {/* A phone has no title row and no rail: the sheet carries the name,
          and its destinations are a row under it. */}
      {isMobile ? <SidebarChromeHeader /> : null}
      {isMobile ? <SidebarDestinationRow /> : null}

      {PageListBody !== null ? (
        // A page with a list of its own (General chats unless they are a
        // section of Threads, Computers, Settings)
        // on a wide screen; on a phone, only one whose list is in the sheet.
        <>
          {/* Holds the list's place while its code loads, so the footer stays put. */}
          <Suspense fallback={<div className="min-h-0 flex-1" />}>
            <PageListBody />
          </Suspense>
          {destinationList?.ownFooter ? null : (
            <>
              <SidebarSeparator />
              <SidebarChromeFooter
                kind={selectedDestination === "chats" ? "chat" : "thread"}
                disabled={selectedDestination === "chats" && startGeneralChat === null}
                onAction={
                  selectedDestination === "chats" ? handleNewGeneralChatClick : handleComposeClick
                }
              />
            </>
          )}
        </>
      ) : destinationList === null ? null : (
        <>
          <SidebarHoverCardGroup>
            <ThreadHoverCardProvider>
              {/* Outside the scroll container: search and compose are chrome, and
                chrome does not scroll away. The list clips beneath the rule. */}
              <SidebarGroup data-sidebar-chrome className="shrink-0 bg-sidebar px-3 pt-3 pb-1">
                <button
                  type="button"
                  aria-haspopup="dialog"
                  data-testid="command-palette-trigger"
                  className={SIDEBAR_LIST_FIELD_CLASS}
                  onClick={openCommandPalette}
                >
                  <SearchIcon className="size-3.5" />
                  <span className="min-w-0 flex-1 truncate text-left text-xs">Search</span>
                  {commandPaletteShortcutLabel ? (
                    // Keyboard chrome means nothing to a touch pointer.
                    <Kbd className="h-4 min-w-0 rounded-sm px-1.5 text-[10px] pointer-coarse:hidden">
                      {commandPaletteShortcutLabel}
                    </Kbd>
                  ) : null}
                </button>
              </SidebarGroup>
              {/* No rule under the search: the boundary is the opaque chrome
                above and a short fade the rows pass into. The Wrapped shelf
                parks at the column's foot behind the same kind of fade; its
                header keeps its own hairline -- that one is a section rule. */}
              <div ref={inboxColumnRef} className="relative flex min-h-0 flex-1 flex-col">
                <span
                  aria-hidden="true"
                  className="glass-fade pointer-events-none absolute inset-x-0 top-0 z-20 h-3 bg-linear-to-b from-sidebar to-transparent"
                />
                {/* The live list takes what the shelf leaves. The undo bar
                  floats over its foot, so it never covers the shelf. */}
                <div data-inbox-list-frame className="relative flex min-h-0 flex-1 flex-col">
                  <SidebarContent ref={inboxLiveContentRef} className="gap-0 pb-3">
                    <ProjectScopeBar
                      options={scopeOptions}
                      projectByKey={sidebarProjectByKey}
                      scopedProjectKeys={scopedProjectKeys}
                      onScopeChange={handleScopeChange}
                      onToggleScopeProject={handleToggleScopeProject}
                      environmentOptions={environmentScopeOptions}
                      disconnectedComputers={disconnectedComputers}
                      onConnectComputer={connectComputer}
                      scopedEnvironmentId={scopedEnvironmentIdValue}
                      onEnvironmentScopeChange={handleEnvironmentScopeChange}
                      roomsOnly={roomsEnabled ? roomsOnly : null}
                      onRoomsOnlyChange={setRoomsOnly}
                      grouping={
                        !sortsByTurn
                          ? sidebarGrouping
                          : hasSeveralComputers
                            ? turnsByComputer
                              ? "computer"
                              : "none"
                            : null
                      }
                      offersProjectGrouping={!sortsByTurn}
                      onGroupingChange={handleGroupingChange}
                      sort={inboxSort}
                      onSortChange={scopeMenuHandlers.onSortChange}
                      onResetCustomOrder={scopeMenuHandlers.onResetCustomOrder}
                      onAddProject={scopeMenuHandlers.onAddProject}
                    />

                    {/* Threads another computer asked to start lead the list:
                      each waits for the user's Allow, and expires unanswered.
                      Sorted by turn, they lead "Your turn" instead. */}
                    {requestCount > 0 && !sortsByTurn ? (
                      <ul data-testid="inbox-link-requests">
                        {linkRequestRows}
                        {chatReadRows}
                      </ul>
                    ) : null}

                    {/* Unsent drafts sit above the inbox: an interrupted "new
                      thread" is the one row you want back in one click. */}
                    <SidebarDraftBlock
                      projectInfoByScopedRef={draftProjectInfoByScopedRef}
                      scopedProjectKeys={scopedProjectKeys}
                      scopedEnvironmentId={scopedEnvironmentIdValue}
                      disconnectedEnvironmentIds={disconnectedEnvironmentIds}
                      routeDraftId={routeDraftId}
                      frozenOpenDraftRow={frozenOpenDraftRow}
                      onNavigateToDraft={navigateToDraft}
                    />

                    {liveEntries.length === 0 &&
                    visibleDraftSessionCount === 0 &&
                    !(sortsByTurn && requestCount > 0) ? (
                      !bootstrapComplete ? (
                        <SidebarInboxLoadingSkeleton />
                      ) : (
                        <div className="flex flex-col items-start gap-1.5 px-3 py-2">
                          <span className="text-[11px] text-muted-foreground/60">
                            {!hasWorkspaceProjects
                              ? "No projects yet"
                              : hidesEveryRow
                                ? "Threads on offline computers are hidden"
                                : roomsFilterActive
                                  ? // Wrapped rooms may still list below, so
                                    // this speaks only for the active ones.
                                    "No active rooms"
                                  : "No threads yet"}
                          </span>
                          {hasWorkspaceProjects ? null : (
                            <button
                              type="button"
                              data-testid="inbox-empty-add-project"
                              className="cursor-pointer text-[11px] text-muted-foreground/80 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-ring"
                              onClick={(event) =>
                                openAddProject({ returnFocus: event.currentTarget })
                              }
                            >
                              Add a project
                            </button>
                          )}
                        </div>
                      )
                    ) : sortsByTurn ? (
                      <div ref={turnListRef} data-testid="inbox-turn-list" {...turnHoldProps}>
                        {/* Above the list the column measures, so requests, whose
                          rows are taller, come off its room by themselves. */}
                        <ul data-testid="inbox-link-requests">
                          {waitingCount > 0 ? (
                            <TurnSectionHeader
                              turn="yours"
                              count={waitingCount}
                              collapsed={yourTurnFolded}
                              onToggleCollapsed={toggleTurnSection}
                            />
                          ) : liveEntries.length > 0 ? (
                            <NothingWaitingLine />
                          ) : null}
                          {yourTurnFolded ? null : linkRequestRows}
                          {yourTurnFolded ? null : chatReadRows}
                        </ul>
                        <InboxLiveList
                          threadDrag={inboxThreadDrag}
                          groupReorder={null}
                          layoutKey={inboxListLayoutKey}
                        >
                          {/* One flat run of rows, so a row keeps its place in the
                            page's tree as it changes section. */}
                          {liveSections.flatMap(({ turn, rows }) => [
                            turn !== null && turn.key !== "yours" && turn.count > 0 ? (
                              <TurnSectionHeader
                                key={inboxTurnGroupKey(turn.key)}
                                turn={turn.key}
                                count={turn.count}
                                collapsed={turn.collapsed}
                                onToggleCollapsed={toggleTurnSection}
                              />
                            ) : null,
                            ...rows.flatMap((row, rowIndex) => {
                              const { environmentId } = row.entry.thread;
                              // A folded section shows a row or two, unlabelled.
                              const isLabelled = labelsTurnComputers && turn?.collapsed === false;
                              const startsComputer =
                                isLabelled &&
                                rows[rowIndex - 1]?.entry.thread.environmentId !== environmentId;
                              return [
                                startsComputer ? (
                                  <TurnComputerLabel
                                    key={`${inboxTurnGroupKey(turn.key)}:${environmentId}`}
                                    {...describeComputer(environmentId)}
                                  />
                                ) : null,
                                <React.Fragment key={row.entry.threadKey}>
                                  {renderLiveRow(row, isLabelled)}
                                </React.Fragment>,
                              ];
                            }),
                          ])}
                        </InboxLiveList>
                        {idleFold !== null &&
                        idleFold.foldedCount > 0 &&
                        collapsedInboxGroups[inboxTurnGroupKey("idle")] !== true ? (
                          <IdleFoldLine
                            foldedCount={idleFold.foldedCount}
                            expanded={idleExpanded}
                            onToggle={() => setIdleExpanded((expanded) => !expanded)}
                          />
                        ) : null}
                      </div>
                    ) : (
                      <InboxLiveList
                        threadDrag={inboxThreadDrag}
                        groupReorder={inboxGroupReorder}
                        layoutKey={inboxListLayoutKey}
                      >
                        {liveSections.map((section) => (
                          <InboxReorderGroup
                            key={section.group?.key ?? "inbox"}
                            groupKey={section.group?.key ?? "inbox"}
                          >
                            {section.group ? (
                              <InboxGroupHeader
                                groupKey={section.group.key}
                                label={section.group.label}
                                icon={section.group.icon}
                                status={section.group.status}
                                needsYou={section.group.needsYou}
                                working={section.group.working}
                                collapsed={section.group.collapsed}
                                showsMenuButton={
                                  linkedComputerOfGroup(
                                    section.group.key,
                                    primaryEnvironmentId,
                                    savedEnvironmentRegistry,
                                  ) !== null
                                }
                                onToggleCollapsed={toggleInboxGroup}
                                onOpenMenu={openInboxGroupMenu}
                              />
                            ) : null}
                            {section.rows.map((row, rowIndex) => (
                              <React.Fragment key={row.entry.threadKey}>
                                {!staysOnTop(row.entry) &&
                                section.rows[rowIndex - 1] !== undefined &&
                                staysOnTop(section.rows[rowIndex - 1]!.entry) ? (
                                  <InboxPinDivider />
                                ) : null}
                                {renderLiveRow(row)}
                              </React.Fragment>
                            ))}
                          </InboxReorderGroup>
                        ))}
                      </InboxLiveList>
                    )}

                    {!sortsByTurn && (hiddenLiveCount > 0 || revealedLiveCount > 0) ? (
                      <div className="flex items-center gap-1 px-3 pt-1 pb-1.5">
                        {nextLiveRevealCount > 0 ? (
                          <button
                            type="button"
                            data-thread-selection-safe
                            data-testid="inbox-live-show-more"
                            className="min-w-0 flex-1 cursor-pointer text-left text-[11px] text-muted-foreground/45 transition-colors hover:text-muted-foreground focus-ring"
                            onClick={() => {
                              setRevealedLiveCount((count) => count + nextLiveRevealCount);
                            }}
                          >
                            Show {nextLiveRevealCount} more…
                          </button>
                        ) : (
                          <span className="min-w-0 flex-1" aria-hidden="true" />
                        )}
                        <Tooltip>
                          <TooltipTrigger
                            delay={0}
                            render={
                              <button
                                type="button"
                                aria-haspopup="dialog"
                                data-testid="inbox-live-search"
                                aria-label="Search threads"
                                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/50 transition-colors hover:text-foreground focus-ring"
                                onClick={openCommandPalette}
                              />
                            }
                          >
                            <SearchIcon className="size-3.5" />
                          </TooltipTrigger>
                          <TooltipPopup side="top">Search threads</TooltipPopup>
                        </Tooltip>
                        {revealedLiveCount > 0 ? (
                          <Tooltip>
                            <TooltipTrigger
                              delay={0}
                              render={
                                <button
                                  type="button"
                                  data-thread-selection-safe
                                  data-testid="inbox-live-show-fewer"
                                  aria-label="Show fewer threads"
                                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/50 transition-colors hover:text-foreground focus-ring"
                                  onClick={() => {
                                    setRevealedLiveCount(0);
                                  }}
                                />
                              }
                            >
                              <ChevronsUpIcon className="size-3.5" />
                            </TooltipTrigger>
                            <TooltipPopup side="top">Show fewer</TooltipPopup>
                          </Tooltip>
                        ) : null}
                      </div>
                    ) : null}
                    <GettingStartedList onNewThread={handleComposeClick} onNavigate={closeSheet} />
                  </SidebarContent>
                  {wrappedRows.length > 0 || generalChatsInThreads ? (
                    <span
                      aria-hidden="true"
                      className="glass-fade pointer-events-none absolute inset-x-0 bottom-0 z-20 h-3 bg-linear-to-t from-sidebar to-transparent"
                    />
                  ) : null}
                  {swipeUndo ? (
                    <SwipeUndoBar
                      key={swipeUndo.id}
                      undo={swipeUndo}
                      onDismiss={dismissSwipeUndo}
                    />
                  ) : null}
                </div>
                {wrappedRows.length > 0 ? (
                  <InboxWrappedShelf
                    open={wrappedOpen}
                    count={wrappedRows.length}
                    todayCount={wrappedTodayCount}
                    liveContentHeight={liveContentHeight}
                    chatsShelfPx={chatsShelfPx}
                    shelfRef={wrappedShelfRef}
                    onToggle={toggleWrappedOpen}
                    foldLine={
                      wrappedOpen && (nextDoneRevealCount > 0 || revealedDoneCount > 0) ? (
                        <div className="flex items-center gap-1 px-3 pt-2 pb-3">
                          {nextDoneRevealCount > 0 ? (
                            <button
                              type="button"
                              data-thread-selection-safe
                              data-testid="inbox-done-show-more"
                              className="min-w-0 flex-1 cursor-pointer text-left text-[11px] text-muted-foreground/45 transition-colors hover:text-muted-foreground focus-ring"
                              onClick={() => {
                                setRevealedDoneCount((current) => current + DONE_REVEAL_STEP);
                              }}
                            >
                              Show {nextDoneRevealCount} more…
                            </button>
                          ) : (
                            <span className="min-w-0 flex-1" aria-hidden="true" />
                          )}
                          {revealedDoneCount > 0 ? (
                            <Tooltip>
                              <TooltipTrigger
                                delay={0}
                                render={
                                  <button
                                    type="button"
                                    data-thread-selection-safe
                                    data-testid="inbox-done-show-fewer"
                                    aria-label="Show fewer wrapped threads"
                                    className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/50 transition-colors hover:text-foreground focus-ring"
                                    onClick={() => {
                                      setRevealedDoneCount(0);
                                    }}
                                  />
                                }
                              >
                                <ChevronsUpIcon className="size-3.5" />
                              </TooltipTrigger>
                              <TooltipPopup side="top">Show fewer</TooltipPopup>
                            </Tooltip>
                          ) : null}
                        </div>
                      ) : null
                    }
                  >
                    <ul data-testid="inbox-done-list">
                      {renderedDoneEntries.map((shelfRow, index) => {
                        const dayGroup = doneDayLabels?.[index] ?? null;
                        if (shelfRow.kind === "remote") {
                          const { child, startedBy } = shelfRow.row;
                          return (
                            <React.Fragment key={shelfRow.key}>
                              {dayGroup !== null ? <InboxWrappedDayLabel group={dayGroup} /> : null}
                              <InboxRemoteDoneRow
                                child={child}
                                startedByTitle={startedBy.thread.title}
                                onSetDone={setRemoteChildDone}
                                onOpen={linkedChildOpener(child)}
                                isActive={child.threadKey === linkedRouteKey}
                              />
                            </React.Fragment>
                          );
                        }
                        const {
                          entry,
                          children,
                          remoteChildren,
                          openChild,
                          childShortTitles,
                          startedBy,
                          placedUnder,
                        } = shelfRow.row;
                        return (
                          <React.Fragment key={entry.threadKey}>
                            {dayGroup !== null ? <InboxWrappedDayLabel group={dayGroup} /> : null}
                            <InboxDoneRow
                              thread={entry.thread}
                              projectLabel={entry.projectLabel}
                              doneAt={entry.doneAt}
                              isActive={routeThreadKey === entry.threadKey}
                              appSettingsConfirmThreadArchive={appSettingsConfirmThreadArchive}
                              confirmingArchiveThreadKey={confirmingArchiveThreadKey}
                              setConfirmingArchiveThreadKey={setConfirmingArchiveThreadKey}
                              confirmArchiveButtonRefs={confirmArchiveButtonRefs}
                              navigateToThread={navigateToThread}
                              handleThreadContextMenu={handleThreadContextMenu}
                              reopenThread={reopenThread}
                              attemptArchiveThread={attemptArchiveThread}
                              listPullRequest={pullRequestByThreadKey.get(entry.threadKey) ?? null}
                              linkedPullRequests={
                                linkedPullRequestsByThreadKey.get(entry.threadKey) ??
                                NO_PULL_REQUESTS
                              }
                              openPrLink={openPrLink}
                              childCount={children.length + remoteChildren.length}
                              startedByTitle={startedBy?.thread.title ?? null}
                              placedUnderTitle={placedUnder?.thread.title ?? null}
                              lineage={lineageByThreadKey.get(entry.threadKey)}
                              onSwipeAction={handleRowSwipe}
                            />
                            {/* Its wrapped threads live inside it; the one open
                                in the chat still shows where it is. */}
                            {openChild ? (
                              <InboxChildRow
                                thread={openChild.thread}
                                shortTitle={childShortTitles.get(openChild.threadKey)}
                                status={openChild.status}
                                isDone
                                doneAt={openChild.doneAt}
                                isActive
                                jumpLabel={
                                  visibleThreadJumpLabelByKey.get(openChild.threadKey) ?? null
                                }
                                canMarkDone={false}
                                orderedThreadKeys={orderedThreadKeys}
                                renamingThreadKey={renamingThreadKey}
                                renamingTitle={renamingTitle}
                                setRenamingTitle={setRenamingTitle}
                                renamingInputRef={renamingInputRef}
                                renamingCommittedRef={renamingCommittedRef}
                                handleThreadClick={handleThreadClick}
                                navigateToThread={navigateToThread}
                                handleMultiSelectContextMenu={handleMultiSelectContextMenu}
                                handleThreadContextMenu={handleThreadContextMenu}
                                clearSelection={clearSelection}
                                commitRename={commitRename}
                                cancelRename={cancelRename}
                                markThreadDone={markThreadDone}
                                reopenThread={reopenThread}
                                lineage={lineageByThreadKey.get(openChild.threadKey)}
                                place={ONLY_CHILD_PLACE}
                                onSwipeAction={handleRowSwipe}
                                computerLabel={
                                  openChild.thread.environmentId === entry.thread.environmentId
                                    ? null
                                    : computerLabel(
                                        openChild.thread.environmentId,
                                        "another computer",
                                      )
                                }
                              />
                            ) : null}
                          </React.Fragment>
                        );
                      })}
                    </ul>
                  </InboxWrappedShelf>
                ) : null}
                {/* General chats park under Wrapped on a device that lists
                  them here instead of on their own page. */}
                {generalChatsInThreads ? (
                  <Suspense fallback={null}>
                    <GeneralChatsShelf.Component
                      environmentId={scopedEnvironmentIdValue}
                      maxHeight={GENERAL_CHATS_SHELF_MAX_HEIGHT}
                      shelfRef={chatsShelfRef}
                      onSwipe={handleRowSwipe}
                      closeSheet={closeSheet}
                    />
                  </Suspense>
                ) : null}
              </div>
            </ThreadHoverCardProvider>
          </SidebarHoverCardGroup>

          <SidebarSeparator />
          <SidebarChromeFooter kind="thread" onAction={handleComposeClick} />
        </>
      )}
    </>
  );
}
