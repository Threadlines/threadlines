import { usePullRequestRecords } from "../../environments/pullRequests/pullRequestRecordsStore";
import {
  ArchiveIcon,
  CheckIcon,
  ChevronRightIcon,
  Clock3Icon,
  CloudIcon,
  CloudOffIcon,
  CloudSyncIcon,
  CornerDownRightIcon,
  CrownIcon,
  LinkIcon,
  MonitorUpIcon,
  GitForkIcon,
  PinIcon,
  TerminalIcon,
  Undo2Icon,
  GitBranchIcon,
  MonitorIcon,
  UsersRoundIcon,
} from "lucide-react";
import React, { memo, useCallback, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type {
  ComputerLinkPendingRequest,
  EnvironmentId,
  ModelSelection,
  ScopedThreadRef,
  VcsStatusResult,
} from "@threadlines/contracts";
import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import { leftRunningCommands } from "@threadlines/shared/awaitedBackgroundTasks";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import type { SidebarThreadSummary } from "../../types";
import { cn } from "../../lib/utils";
import { useTouchHoldMenu } from "../../hooks/useTouchHoldMenu";
import type { ThreadRowSwipeHandler } from "../../hooks/useThreadRowSwipes";
import { SwipeableRow, threadRowSwipeAction } from "./SwipeableRow";
import { useGitStatus } from "../../lib/gitStatusState";
import { useScheduledRunLabel } from "../../lib/scheduledTasksState";
import { ScheduledRunIcon } from "../scheduled/ScheduledRunIcon";
import { outsideOriginDescription } from "../../environments/outsideAgents/outsideAgents.logic";
import { OutsideOriginMark } from "../outsideAgents/AssistantMark";
import { isThreadSessionStarting } from "../../lib/threadSort";
import { isSidebarThreadRunning, selectProjectByRef, useStore } from "../../store";
import { useWatchPullRequestsWhileShown } from "../../lib/pullRequestWatch";
import {
  savedComputerConnection,
  savedComputerStatusLabels,
} from "../fleet/savedComputerConnection";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { selectThreadTerminalState, useTerminalStateStore } from "../../terminalStateStore";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { useSharedAgeTick } from "../../hooks/useSharedTimeTick";
import { formatCheckBackCountdownShort, nextCheckBack } from "../chat/checkBacks";
import { formatWorkingDurationLabel } from "../../timestampFormat";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { getPickerModelName, resolveSessionProviderRef } from "../chat/providerIconUtils";
import { ProviderInstanceIconById } from "../chat/ProviderInstanceIcon";
import { isRoom, roomAgentDisplayName } from "../../rooms";
import { useServerProviders } from "../../rpc/serverState";
import { prStatusIndicator, resolveTerminalStatus } from "../ThreadStatusIndicators";
import {
  leadThreadPullRequest,
  projectProviderKind,
  projectRepositoryScope,
  pullRequestFromGitStatus,
  withPullRequestRecord,
  withListedLanding,
  type ThreadPullRequest,
} from "../pull-requests/pullRequests.logic";
import {
  formatChildThreadCount,
  formatChildThreadsHighlight,
  inboxStatusWord,
  isWaitingOnUserStatus,
  NEEDS_USER_STATUS_TONE,
  remoteChildStatusText,
  THREAD_STATUS_DOT_CLASSES,
  WAITING_STATUS_TONE,
  WORKING_PILL,
  type ChildThreadsSummary,
  type InboxFamilyLine,
  type InboxRemoteChild,
  type ThreadStatusPill,
} from "../Sidebar.logic";
import { Button } from "../ui/button";
import { type PendingMoveGroup, useLinkRequestAnswer, useMoveGroupAnswer } from "./linkedComputers";
import { runtimeModeConfig } from "../../runtimeModeOptions";
import {
  formatThreadMoveAccess,
  formatThreadMoveArrival,
  formatThreadMoveChanges,
  threadMoveStatusWord,
} from "../../threadMoveStatus";
import { ProjectFavicon } from "../ProjectFavicon";
import { inboxDragRowProps, useInboxRowDrag } from "./InboxLiveList";
import { type TurnNote, TurnRowLines, turnStatusNote } from "./YourTurnRows";
import type { InboxTurn } from "./yourTurn.logic";
import {
  ThreadHoverCard,
  useThreadHoverCardHandle,
  type ThreadHoverCardLineage,
} from "./ThreadHoverCard";
import { describedAwaitedTasks, formatBackgroundWaitWord } from "../../sessionShellLogic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export const ROW_ITEM_CLASS_NAME = "group/thread-row relative w-full";

/** The left edge of a title after its project's mark (see TurnRowLines). */
const ROW_INDENT_CLASS_NAME = "pl-[34px]";

/**
 * A thread row being dragged: still there, plainly on its way elsewhere. Its
 * buttons go (the press that began the drag focused it, which shows them), and
 * the line passing it by stays whole.
 */
const ROW_DRAGGED_CLASS_NAME =
  "[&>*:not([data-family-line])]:opacity-45 [&_[data-row-actions]]:invisible";

/** How a row under another thread hangs from it (`inboxFamilyRows`). */
export interface FamilyRowPlace {
  readonly line: InboxFamilyLine;
  readonly starterLine: InboxFamilyLine | null;
}

/** The one place of a thread its parent's agent started, with nothing after it. */
export const ONLY_CHILD_PLACE: FamilyRowPlace = {
  line: { elbow: true, passes: false },
  starterLine: null,
};

/** Where a child row's dot starts, clear of the line; a step further in for one that came along. */
const familyRowIndent = (place: FamilyRowPlace, indented: boolean) =>
  place.starterLine === null
    ? indented
      ? ROW_INDENT_CLASS_NAME
      : "pl-[30px]"
    : indented
      ? "pl-[52px]"
      : "pl-[48px]";

/**
 * The line from a thread to the ones its agent started, drawn a row at a time:
 * down past this row, in to it, or both. A thread the user put there has none
 * turning in to it.
 */
function FamilyLine({
  place,
  indented,
  elbowAt = "[--elbow:50%]",
}: {
  readonly place: FamilyRowPlace;
  /** See InboxChildRowProps.indented. */
  readonly indented: boolean;
  /** Sets how far down the row the line turns in: the middle of the title's line. */
  readonly elbowAt?: string | undefined;
}) {
  const piece = (line: InboxFamilyLine, left: string) => (
    <>
      {line.passes ? (
        <span
          className={cn(
            "absolute bottom-0 border-l border-foreground/30",
            // From where the elbow bends away: see-through lines darken where they overlap.
            line.elbow ? "top-[calc(var(--elbow)-6px)]" : "top-0",
            left,
          )}
        />
      ) : null}
      {line.elbow ? (
        <span
          className={cn(
            "absolute top-0 h-(--elbow) w-[9px] rounded-bl-md border-b border-l border-foreground/30",
            left,
          )}
        />
      ) : null}
    </>
  );
  return (
    <span
      aria-hidden="true"
      data-family-line
      className={cn("pointer-events-none absolute inset-y-0 left-0", elbowAt)}
    >
      {piece(place.line, indented ? "left-[19px]" : "left-4")}
      {place.starterLine === null
        ? null
        : piece(place.starterLine, indented ? "left-[37px]" : "left-[33px]")}
    </span>
  );
}

/** A row on a computer this app has lost: still there to read, plainly not live. */
const ROW_OUT_OF_REACH_CLASS_NAME = "opacity-60";

export const ROW_SURFACE_CLASS_NAME =
  "relative w-full cursor-pointer select-none text-left outline-hidden focus-ring focus-visible:ring-inset [-webkit-touch-callout:none]";

/** Hover and selection are colour shifts only — nothing moves under the cursor. */
export function resolveRowSurfaceTone(input: { isActive: boolean; isSelected: boolean }): string {
  if (input.isSelected) {
    return "bg-brand-navy/15 dark:bg-brand-navy/22 hover:bg-brand-navy/19 dark:hover:bg-brand-navy/28";
  }
  if (input.isActive) {
    return "bg-sidebar-accent";
  }
  return "hover:bg-sidebar-accent/60";
}

/**
 * The fill of a hovered row, as static classes: the floating actions only show
 * while their row is hovered (or holds focus), so their backdrop can restate
 * the row's hover tone and composite to the identical colour. Must stay in
 * lockstep with {@link resolveRowSurfaceTone}.
 */
function resolveRowHoverFillTone(input: { isActive: boolean; isSelected: boolean }): string {
  if (input.isSelected) {
    return "bg-brand-navy/19 dark:bg-brand-navy/28";
  }
  if (input.isActive) {
    return "bg-sidebar-accent";
  }
  return "bg-sidebar-accent/60";
}

/**
 * Actions float in beside the time rather than reserving space or covering it:
 * anchored just left of the meta text, painted over the row's flexible middle
 * content. Nothing shifts, the time and a live "working · 4m" stay put, and at
 * rest the row gives up no width. Touch has no hover, so there they simply sit
 * in flow beside the time.
 */
const ROW_ACTIONS_CLASS_NAME =
  "flex shrink-0 items-center gap-0.5 sm:pointer-events-none sm:absolute sm:top-1/2 sm:right-full sm:-translate-y-1/2 sm:pl-4 sm:pr-1 sm:opacity-0 sm:transition-opacity sm:duration-150 sm:[mask-image:linear-gradient(to_right,transparent,black_16px)] sm:group-hover/thread-row:pointer-events-auto sm:group-hover/thread-row:opacity-100 sm:group-focus-within/thread-row:pointer-events-auto sm:group-focus-within/thread-row:opacity-100";

/**
 * Every pull request a thread has, its own first, each once: a linked one can
 * be the thread's own after the thread moves onto its branch.
 */
export function threadPullRequestList(
  own: ThreadPullRequest | null,
  linked: readonly ThreadPullRequest[],
): readonly ThreadPullRequest[] {
  return own === null ? linked : [own, ...linked.filter((pr) => pr.number !== own.number)];
}

/**
 * The thread's pull requests as one badge: the glyph, colour and number of the
 * one that speaks for them all (see `leadThreadPullRequest`), then how many
 * more there are. The tooltip names every one. Live and wrapped rows share it,
 * so a merged branch reads the same violet wherever the thread ends up.
 * Renders nothing without a pull request.
 */
export function ThreadPullRequestBadge({
  pullRequests,
  provider,
  threadRef,
  openPrLink,
  iconOnly = false,
}: {
  readonly pullRequests: readonly ThreadPullRequest[];
  readonly provider: VcsStatusResult["sourceControlProvider"] | null | undefined;
  readonly threadRef: ScopedThreadRef;
  readonly openPrLink: (
    event: React.MouseEvent<HTMLElement>,
    pullRequest: Pick<ThreadPullRequest, "number" | "url">,
    threadRef: ScopedThreadRef,
  ) => void;
  /** Leaves the number and the count to the tooltip. */
  readonly iconOnly?: boolean;
}) {
  const lead = leadThreadPullRequest(pullRequests);
  const prStatus = prStatusIndicator(lead, provider);
  const cardHandle = useThreadHoverCardHandle();
  if (!prStatus) {
    return null;
  }
  const target = { number: prStatus.number, url: prStatus.url };
  const others = pullRequests.filter((pullRequest) => pullRequest !== lead);
  const tooltipLines = [
    prStatus.tooltip,
    ...others.flatMap((pullRequest) => prStatusIndicator(pullRequest, provider)?.tooltip ?? []),
  ];

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-thread-selection-safe
            data-testid="inbox-thread-pr-badge"
            aria-label={tooltipLines.join("; ")}
            className={cn(
              // 10px type is a small thing to hit with a thumb, so a coarse
              // pointer gets padding around it and the same glyph inside.
              // Underlined on hover like the number in the detail header: it
              // opens the pull request, and should read as the link it is.
              "inline-flex cursor-pointer items-center gap-0.5 rounded-sm font-mono text-[10px] leading-none tabular-nums underline-offset-2 outline-hidden hover:underline focus-ring pointer-coarse:p-1.5",
              prStatus.colorClass,
            )}
            // The badge has a tooltip of its own, so the row's hover card has
            // no business opening over it: it is closed on the way in, and the
            // pointer's movement is kept from the row so it cannot reopen
            // while the pointer stays here.
            onPointerEnter={() => cardHandle?.close()}
            onPointerMove={(event) => event.stopPropagation()}
            onMouseMove={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => openPrLink(event, target, threadRef)}
            // Middle click never reaches onClick, and it is the other half of
            // the browser's "open it over there" gesture openPrLink answers.
            onAuxClick={(event) => {
              if (event.button === 1) openPrLink(event, target, threadRef);
            }}
          >
            <prStatus.Icon className="size-3" />
            {/* The mono digits sit a hair high beside the glyph at this size. */}
            {iconOnly ? null : <span className="translate-y-px">#{prStatus.number}</span>}
            {others.length > 0 && !iconOnly ? (
              <span className="translate-y-px text-muted-foreground">+{others.length}</span>
            ) : null}
          </button>
        }
      />
      <TooltipPopup side="top">
        {tooltipLines.map((line) => (
          <div key={line}>{line}</div>
        ))}
      </TooltipPopup>
    </Tooltip>
  );
}

/** The slot a row's first line gives to the time, and to the actions. */
const ROW_META_SLOT_CLASS_NAME =
  "relative ml-auto flex flex-none items-center gap-1.5 whitespace-nowrap";

/**
 * Where the work lives (the project name, or the thread it came from) while a
 * room's status names its agent: it takes only the width the status leaves
 * (no basis of its own), so it gives way before the agent's name loses a
 * pixel. The padding stands in for the gap before it and the negative margin
 * takes that gap back, so a place squeezed to nothing leaves one gap, not two.
 */
const ROW_PLACE_YIELDS_CLASS_NAME = "-ml-1.5 flex-1 pl-1.5";

/**
 * A name on a row's first line (the project, the branch) shown whole, cut
 * with enough left to read (3rem, about seven letters), or not at all: cut
 * to "Thre…" it says less than the favicon beside it, and hidden it would
 * leave a gap where a readable start could have stood. A name with less room
 * than its minimum wraps onto a second line the fixed height hides, so it is
 * pure layout: nothing measures, and nothing re-renders as the sidebar
 * resizes. `leading` (the branch glyph) goes with the name; `trailing` (a
 * scheduled run's glyph) stays on the first line either way, after the name
 * or in its place once it has gone, so a caller with one gives the label a
 * minimum width that holds it.
 */
function ReadableNameLabel({
  children,
  leading,
  trailing,
  className,
}: {
  children: React.ReactNode;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  className?: string | undefined;
}) {
  return (
    <span
      className={cn(
        // Reversed, so the first child (the glyph, or an empty spacer) is the
        // one that keeps line one, the name wraps after it, and packed to the
        // left (`justify-end` in reverse) the line reads name, then glyph.
        "flex h-lh min-w-0 flex-row-reverse flex-wrap content-start items-center justify-end overflow-hidden",
        trailing !== undefined && "gap-x-1",
        className,
      )}
    >
      {/* Either first child stands the full line height: a shorter one would
          start line two inside the box, and a sliver of the name would show. */}
      {trailing !== undefined ? (
        <span className="flex h-lh shrink-0 items-center">{trailing}</span>
      ) : (
        <span aria-hidden="true" className="h-lh w-0" />
      )}
      {/* Wraps away below its 3rem basis (or below its whole width, when
          that is less); above it, grows up to its whole width and cuts the
          rest. */}
      <span className="flex h-lh max-w-max min-w-0 flex-1 basis-12 items-center gap-1">
        {leading}
        <span className="min-w-0 truncate">{children}</span>
      </span>
    </span>
  );
}

/** `relative` lifts the buttons above their own backdrop layers. */
export const ROW_ACTION_BUTTON_CLASS_NAME =
  "relative inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors pointer-coarse:size-7 hover:text-foreground focus-ring";

/**
 * The floating container for a row's hover actions. The two backdrop layers
 * rebuild the hovered row's exact colour (opaque sidebar base + the row's own
 * hover fill), and the container's mask melts their leading edge so covered
 * text fades out instead of clipping against a seam.
 */
function RowFloatingActions(props: {
  isActive: boolean;
  isSelected: boolean;
  /** For click-initiated states (archive confirm) that must not fade away. */
  alwaysVisible?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      data-row-actions
      className={cn(
        ROW_ACTIONS_CLASS_NAME,
        props.alwaysVisible === true && "sm:pointer-events-auto sm:opacity-100",
      )}
    >
      <span aria-hidden="true" className="absolute inset-0 hidden bg-sidebar sm:block" />
      <span
        aria-hidden="true"
        className={cn("absolute inset-0 hidden sm:block", resolveRowHoverFillTone(props))}
      />
      {props.children}
    </div>
  );
}

/**
 * The thread's own project. Grouped projects put threads from several checkouts
 * under one name, so the row asks for its own rather than the group's -- the
 * favicon, its monogram fallback, and the git status all depend on the right
 * one.
 */
function useThreadProject(thread: SidebarThreadSummary) {
  return useStore(
    useShallow(
      useMemo(
        () => (state: import("../../store").AppState) => {
          const project = selectProjectByRef(
            state,
            scopeProjectRef(thread.environmentId, thread.projectId),
          );
          if (!project) return null;
          const lookupProvider =
            project.kind !== "general-chat" && projectRepositoryScope(project) !== null
              ? projectProviderKind(project)
              : null;
          return { cwd: project.cwd, name: project.name, lookupProvider };
        },
        [thread.environmentId, thread.projectId],
      ),
    ),
  );
}

/**
 * Which machine a thread is running on, when that is a question worth asking.
 *
 * The cloud alone marks anything not on this device: the row's meta strip is
 * contested space, and the machine's name lives one hover away in the tooltip
 * and the hover card, which use the same cloud glyph for the same fact.
 */
export function ThreadEnvironmentBadge(props: { thread: SidebarThreadSummary }) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = props.thread.environmentId;
  const record = useSavedEnvironmentRegistryStore((state) => state.byId[environmentId]);
  const { runtimeLabel, connection } = useSavedEnvironmentRuntimeStore(
    useShallow((state) => ({
      runtimeLabel: state.byId[environmentId]?.descriptor?.label,
      connection: record
        ? savedComputerConnection(record, state.byId[environmentId])
        : ("connected" as const),
    })),
  );
  if (primaryEnvironmentId === null || props.thread.environmentId === primaryEnvironmentId) {
    return null;
  }

  const name = runtimeLabel ?? record?.label ?? "Remote";
  const status = savedComputerStatusLabels[connection];
  const label = status ? `${name} · ${status}` : name;
  const Icon = connection === "reconnecting" ? CloudSyncIcon : status ? CloudOffIcon : CloudIcon;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span aria-label={label} className="inline-flex items-center justify-center" />}
      >
        <Icon className="block size-3 text-muted-foreground/50" />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

function formatDiffCount(count: number): string {
  return count >= 1_000 ? `${Math.round(count / 100) / 10}k` : `${count}`;
}

/**
 * The elapsed half of "working · 4m". Its own component so the second-by-second
 * tick re-renders one label instead of every row in the list. Every label
 * ticks on one shared clock, so a list of working threads updates in one pass.
 */
export function ThreadElapsedLabel({ startedAt }: { startedAt: string }) {
  const nowMs = useSharedAgeTick(1_000);
  return <>{formatWorkingDurationLabel(startedAt, nowMs)}</>;
}

/**
 * The dot between parts of a row's status ("working · 4m"): thin spaces in
 * the UI font, under half the width of a mono " · ", so the status stays
 * tight.
 */
function MetaSeparator() {
  // `whitespace-pre` keeps the spaces where the status is a flex row (rooms).
  return <span className="font-sans whitespace-pre opacity-60">{"\u2009·\u2009"}</span>;
}

/**
 * In a room, the agent working or last at work: the name the user gave it,
 * otherwise its model named the way the composer's model picker names it
 * ("GPT-6 Astra · 4m"). The one part of the status that yields when the
 * row is narrow; the full name is in its tooltip.
 */
function RoomSlotAgentName({
  selection,
  role,
}: {
  selection: ModelSelection;
  /** The user's name for the agent. */
  role?: string | null | undefined;
}) {
  const providers = useServerProviders();
  const name = useMemo(() => {
    const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
    const model = provider?.models.find((entry) => entry.slug === selection.model);
    return provider && model ? getPickerModelName(model, provider.driver) : selection.model;
  }, [providers, selection.instanceId, selection.model]);
  return (
    <span title={roomAgentDisplayName(name, role)} className="min-w-0 truncate font-sans">
      {role || name}
    </span>
  );
}

/**
 * The terminal icon of a row, in every kind of row: the user's own busy
 * terminals and what the agent left running (see resolveTerminalStatus).
 */
function RowTerminalMark({ thread }: { thread: SidebarThreadSummary }) {
  const runningTerminalIds = useTerminalStateStore(
    (state) =>
      selectThreadTerminalState(
        state.terminalStateByThreadKey,
        scopeThreadRef(thread.environmentId, thread.id),
      ).runningTerminalIds,
  );
  const status = resolveTerminalStatus(
    runningTerminalIds,
    leftRunningCommands(thread.session).count,
  );
  if (status === null) return null;
  return (
    <span
      role="img"
      aria-label={status.label}
      className={cn("inline-flex shrink-0 items-center justify-center", status.colorClass)}
    >
      <TerminalIcon className={cn("size-3", status.pulse && "animate-status-pulse")} />
    </span>
  );
}

/** The tooltip has room for a few commands; past that, a count says the rest. */
const REMOTE_COMMAND_LINE_LIMIT = 4;

/**
 * The same icon for a thread on a computer this app can't see, from what that
 * computer says its agents left running. These rows have no hover card, so
 * the icon names the commands itself.
 */
function RemoteTerminalMark({ child }: { child: InboxRemoteChild }) {
  const commands = child.leftRunning ?? [];
  const status = resolveTerminalStatus([], commands.length);
  if (status === null) return null;
  const names = commands.flatMap(({ description }) => (description ? [description] : []));
  const hiddenCount = names.length - REMOTE_COMMAND_LINE_LIMIT;
  const lines = [
    ...names.slice(0, REMOTE_COMMAND_LINE_LIMIT),
    ...(hiddenCount > 0 ? [`+${hiddenCount} more`] : []),
  ];
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={status.label}
            className={cn("inline-flex shrink-0 items-center justify-center", status.colorClass)}
          />
        }
      >
        <TerminalIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top" className="max-w-72">
        {status.label}
        {lines.length > 0 ? (
          <span className="block whitespace-pre-line text-muted-foreground wrap-anywhere">
            {lines.join("\n")}
          </span>
        ) : null}
      </TooltipPopup>
    </Tooltip>
  );
}

export function ThreadProviderGlyph({ thread }: { thread: SidebarThreadSummary }) {
  const { instanceId, driverKind } = resolveSessionProviderRef(thread.session);
  if (!instanceId && !driverKind) {
    return null;
  }
  return (
    <ProviderInstanceIconById
      instanceId={instanceId}
      driverKind={driverKind}
      environmentId={thread.environmentId}
      className="size-3 shrink-0 text-muted-foreground/45"
    />
  );
}

/**
 * What a row's status slot says. A thread that stopped for the user spends
 * one word on it ("input"); one at work reads as its live word and a clock
 * ("working · 4m"); anything else rests with a time. Live rows and child
 * rows read it the same way, so a thread says the same thing wherever it sits.
 */
function resolveRowStatusParts(thread: SidebarThreadSummary, status: ThreadStatusPill | null) {
  const isInFlight = status?.label === "Working" || status?.label === "Starting";
  // In a room, an agent answering on the side while the others are idle: its
  // own name, and a clock from when it was asked.
  const isAnswering = status?.label === "Answering";
  const isVerifying = status?.label === "Verifying";
  const pillWord = inboxStatusWord(status);
  // Moving to a linked computer, or moved there: frozen here either way, so
  // the one quiet word wins the slot over whatever it last did. A move that
  // still waits is quieter: what the thread is doing, or needs, comes first,
  // and "move queued" shows once it is only waiting to go.
  const moveWord =
    thread.moveStatus === undefined ||
    (thread.moveStatus === "queued" &&
      (pillWord !== null ||
        isInFlight ||
        isAnswering ||
        isVerifying ||
        status?.label === "Waiting"))
      ? null
      : threadMoveStatusWord(thread.moveStatus);
  const statusWord = moveWord ?? pillWord;
  // A follow-up starts its session before the new turn's row lands in the
  // projection, so for a beat `latestTurn` is still the previous, finished
  // turn -- its clock must not run under the new label, which is "Working"
  // unless the agent's program is starting up. That is the only stale
  // window: once work is under way the pill and the timestamps describe the
  // same turn, and mid-turn session wobbles (tool waits, reconnects) must not
  // blank the timer, so a running turn is trusted as-is.
  const inFlightTurn =
    (status?.label === "Starting" || (isInFlight && isThreadSessionStarting(thread))) &&
    thread.latestTurn?.state !== "running"
      ? null
      : thread.latestTurn;
  const inFlightStartedAt = inFlightTurn
    ? (inFlightTurn.startedAt ?? inFlightTurn.requestedAt)
    : null;
  // "Waiting" is a wait, not work: the turn has settled and a provider task,
  // or an answer from a thread its agent started, will start the thread back
  // up on its own. Its clock anchors to the turn's settle time -- the moment
  // the waiting began. The pill only exists while the latest turn is
  // settled, so completedAt is always there.
  const isWaiting = status?.label === "Waiting";
  // Agents still at work say so ("2 agents"), and so do threads ("3
  // threads"); a command keeps "waiting".
  const waitWord = !isWaiting
    ? null
    : status.childThreadCount !== undefined
      ? formatChildThreadCount(status.childThreadCount)
      : formatBackgroundWaitWord(describedAwaitedTasks(thread.session));
  const liveClockStartedAt = isInFlight
    ? inFlightStartedAt
    : isWaiting || isVerifying
      ? (thread.latestTurn?.completedAt ?? null)
      : isAnswering
        ? (thread.sideTurns?.[0]?.startedAt ?? null)
        : null;
  const isLive = isInFlight || isWaiting || isAnswering || isVerifying;
  // An agent will come back: a countdown to when.
  const checkBackAt =
    status?.label === "Checking back" || status?.label === "Continues at reset"
      ? (status.checkBackAt ?? null)
      : null;
  return {
    moveWord,
    statusWord,
    /** The status slot's colour while it says something; null leaves the resting tone. */
    statusTone: moveWord !== null ? "text-muted-foreground" : (status?.colorClass ?? null),
    checkBackAt,
    isAnswering,
    isLive,
    liveWord: isAnswering
      ? "answering"
      : isVerifying
        ? "verifying"
        : (waitWord ?? (status?.label === "Starting" ? "starting" : "working")),
    liveClockStartedAt,
    hasStatusLabel: statusWord !== null || isLive || checkBackAt !== null,
  };
}

/**
 * When the thread's working clock started, if its status slot would read
 * "working · 4m" and nothing else: the slot a surface can shorten to the clock
 * alone. Null while it says anything more (a word of its own, a check-back,
 * starting, answering, waiting, or input it asks for).
 */
export function threadWorkingClockStartedAt(
  thread: SidebarThreadSummary,
  status: ThreadStatusPill | null,
): string | null {
  if (status?.label !== "Working" || status.hasPendingInput === true) {
    return null;
  }
  const parts = resolveRowStatusParts(thread, status);
  return parts.statusWord === null && parts.checkBackAt === null && parts.liveWord === "working"
    ? parts.liveClockStartedAt
    : null;
}

/**
 * What a row under "Working" says its thread is doing, in the words the status
 * slot uses elsewhere, written out: "Working", "Moving", "Waiting on 2 agents".
 */
function workingNote(
  status: ThreadStatusPill | null,
  { moveWord, liveWord }: { moveWord: string | null; liveWord: string },
): TurnNote | null {
  const sentenceCase = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
  if (moveWord !== null) {
    return {
      word: sentenceCase(moveWord),
      dotClass: "bg-muted-foreground/45",
      toneClass: "text-muted-foreground",
    };
  }
  if (status === null) return null;
  const note = turnStatusNote(status);
  if (status.label !== "Waiting" || status.hasPendingInput === true) return note;
  // A wait that counts what it is for ("2 agents"), or doesn't ("waiting").
  return {
    ...note,
    word: /^\d/u.test(liveWord) ? `Waiting on ${liveWord}` : sentenceCase(liveWord),
  };
}

/** The jump shortcut a row shows in its status slot while the modifier is held. */
function ThreadJumpLabel({ label }: { label: string }) {
  return (
    <span className="inline-flex h-4 items-center rounded-full border border-border/80 bg-background/90 px-1.5 text-[10px] font-medium tracking-tight text-foreground">
      {label}
    </span>
  );
}

/** "◷ 14m": how long until an agent comes back by itself. */
function RowCheckBackStatus({ at }: { at: string }) {
  const nowMs = useRelativeTimeTick(30_000);
  return (
    <span className="inline-flex shrink-0 items-center gap-1" data-row-check-back="true">
      <Clock3Icon aria-hidden className="size-3" />
      {formatCheckBackCountdownShort(at, nowMs)}
    </span>
  );
}

/**
 * The live half of a status slot: its word, then the clock. A room that names
 * its agent drops "working" once the clock runs ("Opus 5.5 · 4m"): the slot's
 * colour already says it, and the project name gets the width. "starting" and
 * "answering" share that colour, so they keep their word.
 */
function RowLiveStatus({
  word,
  clockStartedAt,
  namesAgent = false,
  hasPendingInput = false,
}: {
  word: string;
  clockStartedAt: string | null;
  namesAgent?: boolean;
  hasPendingInput?: boolean | undefined;
}) {
  const showsWord = !(namesAgent && word === "working" && clockStartedAt !== null);
  return (
    <>
      {showsWord ? <span className="shrink-0">{word}</span> : null}
      {clockStartedAt ? (
        <>
          {showsWord ? <MetaSeparator /> : null}
          <span className="shrink-0">
            <ThreadElapsedLabel startedAt={clockStartedAt} />
          </span>
        </>
      ) : null}
      {hasPendingInput ? (
        <>
          <MetaSeparator />
          <span className={cn("shrink-0", NEEDS_USER_STATUS_TONE)}>input</span>
        </>
      ) : null}
    </>
  );
}

/**
 * A thread's status words the way the inbox writes them ("input", "working ·
 * 4m"), in its status colour, for a thread shown outside its own row. At rest
 * it shows `resting`, or else when it was last at work, in `restingClassName`
 * (the inbox's faded meta unless a surface asks for the opaque muted tone).
 */
export function ThreadStatusText({
  thread,
  status,
  resting,
  restingClassName = "text-muted-foreground/50",
  timeOnly = false,
  testId,
}: {
  thread: SidebarThreadSummary;
  status: ThreadStatusPill | null;
  resting?: React.ReactNode;
  restingClassName?: string;
  /** A turn at work shows its minutes alone: the row's dot says it works. */
  timeOnly?: boolean;
  testId?: string | undefined;
}) {
  const {
    statusWord,
    statusTone,
    checkBackAt,
    isLive,
    liveWord,
    liveClockStartedAt,
    hasStatusLabel,
  } = resolveRowStatusParts(thread, status);
  return (
    <span
      data-testid={testId}
      className={cn(
        "shrink-0 font-mono text-[11px] leading-none tabular-nums",
        hasStatusLabel ? (statusTone ?? restingClassName) : restingClassName,
      )}
    >
      {statusWord !== null ? (
        statusWord
      ) : checkBackAt !== null ? (
        <RowCheckBackStatus at={checkBackAt} />
      ) : isLive && timeOnly && liveClockStartedAt !== null && !status?.hasPendingInput ? (
        <RelativeTimeLabel at={liveClockStartedAt} compact />
      ) : isLive ? (
        <RowLiveStatus
          word={liveWord}
          clockStartedAt={liveClockStartedAt}
          hasPendingInput={status?.hasPendingInput}
        />
      ) : (
        (resting ?? (
          <RelativeTimeLabel
            at={thread.latestUserMessageAt ?? thread.updatedAt ?? thread.createdAt}
            compact
          />
        ))
      )}
    </span>
  );
}

const CHILD_SUMMARY_HIGHLIGHT_TONES: Record<
  NonNullable<ChildThreadsSummary["highlight"]>["kind"],
  string | undefined
> = {
  "needs-you": NEEDS_USER_STATUS_TONE,
  failed: "text-red-600 dark:text-red-400/90",
  working: undefined,
};

/** A family the parent row heads, as the row needs it. */
export interface InboxThreadFamily {
  readonly summary: ChildThreadsSummary;
  readonly open: boolean;
}

/**
 * A family's summary line under its parent: a dot per child in its status
 * colour (grey once finished or wrapped), then what matters most, then the
 * chevron. The line is the family's own button, outside the row's hover-card
 * trigger, and opens the children in place under it.
 */
function ChildFamilySummaryLine({
  threadId,
  family,
  onToggle,
  indented,
}: {
  threadId: string;
  family: InboxThreadFamily;
  onToggle: () => void;
  /** Lines it up with the parent's title, and with the children it opens. */
  indented: boolean;
}) {
  const { summary, open } = family;
  return (
    <button
      type="button"
      data-thread-selection-safe
      data-testid={`thread-family-${threadId}`}
      aria-expanded={open}
      className={cn(
        "group/family flex w-full min-w-0 cursor-pointer items-center gap-1.5 px-3 pt-[3px] pb-2 text-left text-[11px] text-muted-foreground/60 outline-hidden transition-colors hover:text-foreground focus-ring focus-visible:ring-inset pointer-coarse:pt-1.5 pointer-coarse:pb-3",
        indented && ROW_INDENT_CLASS_NAME,
      )}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <span aria-hidden="true" className="flex shrink-0 items-center gap-0.5">
        {summary.dots.map((dot, index) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- children keep creation order, so a dot's place is its identity
            key={index}
            className={cn("block size-[5px] rounded-full", dot ?? "bg-muted-foreground/45")}
          />
        ))}
        {summary.hiddenDotCount > 0 ? (
          <span className="ps-0.5 font-mono text-[10px] leading-none">
            +{summary.hiddenDotCount}
          </span>
        ) : null}
      </span>
      <span className="min-w-0 truncate" data-testid={`thread-family-text-${threadId}`}>
        {formatChildThreadCount(summary.count)}
        {summary.highlight === null ? (
          summary.finished ? (
            " finished"
          ) : null
        ) : (
          <>
            <MetaSeparator />
            <span className={CHILD_SUMMARY_HIGHLIGHT_TONES[summary.highlight.kind]}>
              {formatChildThreadsHighlight(summary.highlight)}
            </span>
          </>
        )}
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className={cn(
          "ms-auto size-3 shrink-0 text-muted-foreground/45 group-hover/family:text-foreground",
          open && "rotate-90",
        )}
      />
    </button>
  );
}

/**
 * A family on an idle, one-line row, in the time's place: how many threads it
 * holds, or how many failed. Opens the children in place, as
 * {@link ChildFamilySummaryLine} does. A child that needs the user or works
 * moves the row out of "Idle"; held there, one at work only turns it cyan.
 */
function FamilyCountButton({
  threadId,
  family,
  onToggle,
}: {
  threadId: string;
  family: InboxThreadFamily;
  onToggle: () => void;
}) {
  const { summary, open } = family;
  return (
    <button
      type="button"
      data-thread-selection-safe
      data-testid={`thread-family-${threadId}`}
      aria-expanded={open}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-sm font-mono text-[11px] leading-none tabular-nums underline-offset-2 hover:underline focus-ring pointer-coarse:py-2",
        summary.highlight?.kind === "failed"
          ? CHILD_SUMMARY_HIGHLIGHT_TONES.failed
          : summary.highlight?.kind === "working"
            ? WAITING_STATUS_TONE
            : "text-muted-foreground",
      )}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      // Enter and Space are the button's, not the row's.
      onKeyDown={(event) => event.stopPropagation()}
    >
      {summary.highlight?.kind === "failed"
        ? formatChildThreadsHighlight(summary.highlight)
        : formatChildThreadCount(summary.count)}
      <ChevronRightIcon
        aria-hidden="true"
        className={cn("size-3 opacity-60", open && "rotate-90")}
      />
    </button>
  );
}

export interface InboxThreadRowProps {
  thread: SidebarThreadSummary;
  status: ThreadStatusPill | null;
  /** This app has lost its computer, so the row dims. */
  outOfReach?: boolean | undefined;
  /** Null only when the thread's project is unknown here. The name shows even
   *  while the list is scoped: the scope menu is out of sight, and a row
   *  should say where its work lives on its own. */
  projectLabel: string | null;
  /**
   * Whether the row draws its project's mark. Off under a project group's
   * header, which already names the project. Default on.
   */
  showProjectMark?: boolean | undefined;
  /** Its project's lead chat: a mark before the title. */
  isLead?: boolean | undefined;
  isActive: boolean;
  jumpLabel: string | null;
  /** False while the thread is moving, blocked, or pinned: live work can't be
   *  waved away, and a pin means keep it here. */
  canMarkDone: boolean;
  orderedThreadKeys: readonly string[];
  renamingThreadKey: string | null;
  renamingTitle: string;
  setRenamingTitle: (title: string) => void;
  renamingInputRef: React.RefObject<HTMLInputElement | null>;
  renamingCommittedRef: React.RefObject<boolean>;
  handleThreadClick: (
    event: React.MouseEvent,
    threadRef: ScopedThreadRef,
    orderedThreadKeys: readonly string[],
  ) => void;
  navigateToThread: (threadRef: ScopedThreadRef) => void;
  handleMultiSelectContextMenu: (position: { x: number; y: number }) => Promise<void>;
  handleThreadContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
  ) => Promise<void>;
  clearSelection: () => void;
  commitRename: (
    threadRef: ScopedThreadRef,
    newTitle: string,
    originalTitle: string,
  ) => Promise<void>;
  cancelRename: () => void;
  markThreadDone: (threadKey: string) => void;
  /**
   * The inbox resolves this branch from shared listings, lookups and observations.
   */
  listPullRequest: ThreadPullRequest | null;
  /** The pull requests the thread's agent opened on other branches, as the listings see them. */
  linkedPullRequests: readonly ThreadPullRequest[];
  openPrLink: (
    event: React.MouseEvent<HTMLElement>,
    pullRequest: Pick<ThreadPullRequest, "number" | "url">,
    threadRef: ScopedThreadRef,
  ) => void;
  /** The family of child threads this thread heads, while it is live. */
  family?: InboxThreadFamily | null | undefined;
  /** Opens or closes this thread's family, by its thread key. */
  onToggleFamily?: ((threadKey: string) => void) | undefined;
  /**
   * A live child whose parent is wrapped: the parent's title, shown where the
   * project name usually sits ("↳ Ship the 0.6 release").
   */
  wrappedParentTitle?: string | null | undefined;
  /** The user put it under that one; its agent didn't start it. */
  wrappedParentPlacedIt?: boolean | undefined;
  /**
   * A thread an agent on another computer started, standing on its own (the
   * machine filter hides its parent, or the app can't see that computer):
   * the parent and its computer, shown where the project name usually sits
   * ("from Ship the 0.6 release on Mac mini").
   */
  remoteParent?: RemoteParentLine | null | undefined;
  /** See ThreadHoverCardPayload.lineage. */
  lineage?: ThreadHoverCardLineage | undefined;
  /**
   * Runs what a sideways swipe on the row asks for (touch only). Absent, the
   * row doesn't swipe.
   */
  onSwipeAction?: ThreadRowSwipeHandler | undefined;
  /**
   * Its section while the list is sorted by whose turn it is (the experimental
   * sidebar), which decides the lines it draws. Absent in the inbox.
   */
  turn?: InboxTurn | undefined;
  /** Why it is in "Your turn", and since when (`TurnReason`). */
  turnReason?: ThreadStatusPill | null | undefined;
  turnSince?: string | null | undefined;
  /**
   * Set while its own agent rests and it is under "Working" for a thread it
   * started, which it then speaks for: when that one began (`startedWorkSince`).
   */
  startedWorkSince?: string | null | undefined;
  /**
   * Whether a row from another computer carries the cloud. Off under a label
   * that already names the computer. Default on; only read with `turn`.
   */
  showComputerMark?: boolean | undefined;
}

/** See InboxThreadRowProps.remoteParent. */
export interface RemoteParentLine {
  readonly title: string;
  readonly computerLabel: string;
}

/** What letting go over a row does, in place of the words it covers. */
export function RowDropHint({ files }: { readonly files: boolean }) {
  return (
    <span className="flex min-w-0 items-center gap-1 text-[11px] font-medium text-info-foreground">
      <CornerDownRightIcon aria-hidden className="size-2.5 shrink-0" />
      <span className="min-w-0 truncate">
        {files ? "Drop to add it to the draft" : "Drop to put it under this thread"}
      </span>
    </span>
  );
}

/**
 * One live thread in the inbox: two lines, ~46px, no card.
 *
 * Line one carries identity and state (dot, title, status); line two carries
 * where the work lives (project, branch) and what it has produced (diffstat,
 * provider). The row's actions float in beside the status on hover, covering
 * only the line's truncatable middle — never the status, and never blank
 * reserved width.
 */
export const InboxThreadRow = memo(function InboxThreadRow(props: InboxThreadRowProps) {
  const {
    thread,
    status,
    outOfReach = false,
    projectLabel,
    showProjectMark = true,
    isLead = false,
    isActive,
    jumpLabel,
    canMarkDone,
    orderedThreadKeys,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    renamingInputRef,
    renamingCommittedRef,
    handleThreadClick,
    navigateToThread,
    handleMultiSelectContextMenu,
    handleThreadContextMenu,
    clearSelection,
    commitRename,
    cancelRename,
    markThreadDone,
    listPullRequest,
    linkedPullRequests,
    openPrLink,
    family = null,
    onToggleFamily,
    wrappedParentTitle = null,
    wrappedParentPlacedIt = false,
    remoteParent = null,
    lineage,
    onSwipeAction,
    turn,
    turnReason = null,
    turnSince = null,
    startedWorkSince,
    showComputerMark = true,
  } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const dragState = useInboxRowDrag(threadKey);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const threadProject = useThreadProject(thread);
  const scheduledRunLabel = useScheduledRunLabel(thread.environmentId, thread.scheduledRun);
  const gitCwd = resolveThreadWorkingCwd({
    projectCwd: threadProject?.cwd ?? null,
    worktreePath: thread.worktreePath,
    effectiveCwd: thread.effectiveCwd,
  });
  // A missing badge can mean a pending lookup. Only ask the checkout when
  // the inbox cannot identify the branch or the user selected this chat.
  const lookupProvider = threadProject?.lookupProvider;
  const needsCheckout =
    isActive ||
    isSelected ||
    !lookupProvider ||
    (gitCwd !== threadProject?.cwd && gitCwd !== thread.worktreePath) ||
    !thread.branch?.trim() ||
    thread.branch === "HEAD" ||
    thread.branch.startsWith("refs/") ||
    // GitManager gives fork checkouts a local name that the host cannot resolve.
    /^threadlines\/pr-\d+\//u.test(thread.branch);
  const local = useGitStatus({
    environmentId: thread.environmentId,
    cwd: thread.branch !== null && !needsCheckout ? gitCwd : null,
    localOnly: true,
  });
  const mappedBranch = local.data?.refName === thread.branch && local.data.requiresCheckoutPrLookup;
  const gitStatus = useGitStatus({
    environmentId: thread.environmentId,
    cwd: thread.branch !== null && (needsCheckout || mappedBranch) ? gitCwd : null,
  });
  const pullRequestRecords = usePullRequestRecords(thread.environmentId);
  // The +/- is the thread's own running total, summed by the server across the
  // turns it has taken -- not the checkout's working tree, which several
  // threads can share and which would print the same numbers on each of them.
  // Nothing to report reads as nothing shown, so a thread that has not touched
  // a file yet stays quiet rather than claiming a clean tree.
  const diffStat = thread.cumulativeDiffStat;
  const showDiffStat = diffStat !== null && (diffStat.additions > 0 || diffStat.deletions > 0);
  // Both the branch name and the change request badge key off the branch the
  // thread pinned, never the checkout's current ref: a checkout is shared by
  // every thread in it, so its ref (and that ref's change request) says
  // nothing about this thread. The hover card is where the current ref gets
  // its say.
  // Prefer live status when it covers this branch. The listing dates a landing.
  const statusPullRequest = pullRequestFromGitStatus(thread.branch, gitStatus.data);
  // Weighed against what the computer last heard from any read, so the badge
  // says what the composer's row and the chat's links say.
  const recordedStatusPullRequest =
    statusPullRequest &&
    withPullRequestRecord(statusPullRequest, pullRequestRecords(statusPullRequest));
  const pullRequests = threadPullRequestList(
    recordedStatusPullRequest
      ? withListedLanding(recordedStatusPullRequest, listPullRequest)
      : listPullRequest,
    linkedPullRequests,
  );
  // On screen, the badge's pull requests are kept current at their own pace
  // (pullRequestWatch.ts). The open thread's are read by its composer row,
  // and a merged one never changes again.
  const [rowSurface, setRowSurface] = useState<HTMLDivElement | null>(null);
  const busy = isSidebarThreadRunning(thread);
  useWatchPullRequestsWhileShown(
    rowSurface,
    isActive
      ? []
      : pullRequests.flatMap((pullRequest) =>
          pullRequest.repository === null || pullRequest.state === "merged"
            ? []
            : [
                {
                  environmentId: thread.environmentId,
                  projectId: thread.projectId,
                  ...(pullRequest.host ? { host: pullRequest.host } : {}),
                  repository: pullRequest.repository,
                  number: pullRequest.number,
                  url: pullRequest.url,
                  busy,
                },
              ],
        ),
  );
  const isPinned = thread.pinnedAt !== null;
  const isRenaming = renamingThreadKey === threadKey;
  const {
    moveWord,
    statusWord,
    statusTone,
    checkBackAt,
    isAnswering,
    isLive,
    liveWord,
    liveClockStartedAt,
    hasStatusLabel,
  } = resolveRowStatusParts(thread, status);
  // A completion nobody has looked at yet keeps the title bright until the
  // thread is opened.
  const isUnseen = status?.label === "Completed";
  // Line one has one hard rule: the status slot on the right always fits
  // whole, and the left cluster yields to it in a fixed order. The branch goes
  // first: at rest it gets only what the project name and the time leave, and
  // a row that is *doing* something drops it, having more to say than which
  // ref it is on. The project name goes next, and never to a stub (see
  // ReadableNameLabel); its favicon stays to say which project.
  // Who the status names in a room: the agent answering, or the one at work.
  const roomAgentSelection = isAnswering
    ? thread.roomSideModelSelection
    : thread.roomSlotModelSelection;
  const roomAgentRole = isAnswering ? thread.roomSideRole : thread.roomSlotRole;
  const showBranch = thread.branch !== null && !hasStatusLabel;
  // A room's live status also names the agent, which needs the width: what
  // stands in the project name's place yields first, then the agent's name,
  // never the state or the clock.
  const namesRoomAgent = roomAgentSelection != null && !jumpLabel && statusWord === null && isLive;
  // A scheduled task's run: its glyph after the project name. The task's name
  // is the run's own title on the line below, and the hover card's.
  const scheduledRunGlyph =
    scheduledRunLabel === null ? null : (
      <span
        role="img"
        aria-label={scheduledRunLabel}
        data-testid={`thread-scheduled-run-${thread.id}`}
        // A line's height, as the name it may stand in for would be.
        className="inline-flex h-lh shrink-0 items-center text-muted-foreground/60"
      >
        <ScheduledRunIcon event={thread.scheduledRun?.event === true} className="size-2.5" />
      </span>
    );
  const projectPlace = projectLabel ? (
    <ReadableNameLabel
      className={cn(
        "text-muted-foreground/60",
        namesRoomAgent && ROW_PLACE_YIELDS_CLASS_NAME,
        // The least a run's place shrinks to: its 10px glyph, and the 6px the
        // yielding place pads in, so the run keeps its mark beside any agent.
        scheduledRunGlyph !== null && "min-w-4",
      )}
      trailing={scheduledRunGlyph ?? undefined}
    >
      {projectLabel}
    </ReadableNameLabel>
  ) : (
    scheduledRunGlyph
  );
  const handleToggleFamily = useCallback(() => {
    onToggleFamily?.(threadKey);
  }, [onToggleFamily, threadKey]);

  const handleRowClick = useCallback(
    (event: React.MouseEvent) => {
      handleThreadClick(event, threadRef, orderedThreadKeys);
    },
    [handleThreadClick, orderedThreadKeys, threadRef],
  );
  const handleRowKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      navigateToThread(threadRef);
    },
    [navigateToThread, threadRef],
  );
  const handleRowContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      const hasSelection = useThreadSelectionStore.getState().hasSelection();
      if (hasSelection && isSelected) {
        void handleMultiSelectContextMenu({ x: event.clientX, y: event.clientY });
        return;
      }

      if (hasSelection) {
        clearSelection();
      }
      void handleThreadContextMenu(threadRef, { x: event.clientX, y: event.clientY });
    },
    [clearSelection, handleMultiSelectContextMenu, handleThreadContextMenu, isSelected, threadRef],
  );
  // On a touch screen, holding the row opens the same menu.
  const openTouchMenu = useCallback(
    (position: { readonly x: number; readonly y: number }) => {
      clearSelection();
      void handleThreadContextMenu(threadRef, position);
    },
    [clearSelection, handleThreadContextMenu, threadRef],
  );
  const touchHold = useTouchHoldMenu<HTMLDivElement>({
    open: openTouchMenu,
    onContextMenu: handleRowContextMenu,
  });
  const handleRenameInputRef = useCallback(
    (element: HTMLInputElement | null) => {
      if (element && renamingInputRef.current !== element) {
        renamingInputRef.current = element;
        element.focus();
        element.select();
      }
    },
    [renamingInputRef],
  );
  const handleRenameInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      setRenamingTitle(event.target.value);
    },
    [setRenamingTitle],
  );
  const handleRenameInputKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        renamingCommittedRef.current = true;
        void commitRename(threadRef, renamingTitle, thread.title);
      } else if (event.key === "Escape") {
        event.preventDefault();
        renamingCommittedRef.current = true;
        cancelRename();
      }
    },
    [cancelRename, commitRename, renamingCommittedRef, renamingTitle, thread.title, threadRef],
  );
  const handleRenameInputBlur = useCallback(() => {
    if (!renamingCommittedRef.current) {
      void commitRename(threadRef, renamingTitle, thread.title);
    }
  }, [commitRename, renamingCommittedRef, renamingTitle, thread.title, threadRef]);
  const handleRenameInputClick = useCallback((event: React.MouseEvent<HTMLInputElement>) => {
    event.stopPropagation();
  }, []);
  const stopPropagationOnPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      event.stopPropagation();
    },
    [],
  );
  const handleMarkDoneClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      markThreadDone(threadKey);
    },
    [markThreadDone, threadKey],
  );

  // The parts both sidebars draw, each in its own lines.
  const renameField = (
    <input
      ref={handleRenameInputRef}
      className="min-w-0 flex-1 truncate rounded border border-ring bg-transparent px-0.5 text-base outline-none sm:text-xs"
      value={renamingTitle}
      onChange={handleRenameInputChange}
      onKeyDown={handleRenameInputKeyDown}
      onBlur={handleRenameInputBlur}
      onClick={handleRenameInputClick}
    />
  );
  const outsideOriginMark = thread.outsideOrigin ? (
    <span
      role="img"
      aria-label={outsideOriginDescription(thread.outsideOrigin)}
      data-testid={`thread-outside-origin-${thread.id}`}
      className="inline-flex shrink-0 items-center"
    >
      <OutsideOriginMark
        origin={thread.outsideOrigin}
        className="size-3 text-muted-foreground/70"
      />
    </span>
  ) : null;
  const pullRequestBadge = (
    <ThreadPullRequestBadge
      pullRequests={pullRequests}
      provider={
        gitStatus.data?.sourceControlProvider ??
        (lookupProvider ? { kind: lookupProvider, name: "", baseUrl: "" } : undefined)
      }
      threadRef={threadRef}
      openPrLink={openPrLink}
      iconOnly={turn === "idle"}
    />
  );
  const diffLabel =
    showDiffStat && diffStat ? (
      <span className="font-mono text-[10px] leading-none">
        <span className="text-success">+{formatDiffCount(diffStat.additions)}</span>
        <span className="ps-1 text-destructive">−{formatDiffCount(diffStat.deletions)}</span>
      </span>
    ) : null;
  // Wrap up is the only hover action; pin lives in the row's context menu so
  // a cursor sweeping the row can't hit it. The wrapper only mounts alongside
  // the button -- empty, it would still paint its backdrop smear over the
  // timestamp.
  const wrapUpAction = canMarkDone ? (
    <RowFloatingActions isActive={isActive} isSelected={isSelected}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-thread-selection-safe
              data-testid={`thread-done-${thread.id}`}
              aria-label={`Wrap up ${thread.title}`}
              className={ROW_ACTION_BUTTON_CLASS_NAME}
              onPointerDown={stopPropagationOnPointerDown}
              onClick={handleMarkDoneClick}
            >
              <CheckIcon className="size-3.5" />
            </button>
          }
        />
        <TooltipPopup side="top">Wrap up</TooltipPopup>
      </Tooltip>
    </RowFloatingActions>
  ) : null;
  const isDropTarget = dragState === "target" || dragState === "files";
  const dropHint = <RowDropHint files={dragState === "files"} />;
  const inboxLines = (
    <>
      {/* Line one: where the work lives, and what it is doing. A thread held
          over the row covers it with what dropping there does. */}
      {isDropTarget ? dropHint : null}
      <div
        data-testid={`thread-detail-${thread.id}`}
        className={cn(
          "flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground/45",
          isDropTarget && "hidden",
        )}
      >
        {status ? (
          <span
            aria-label={status.label}
            className={cn("size-[7px] shrink-0 rounded-full", status.dotClass)}
          />
        ) : null}
        {/* Pinned is persistent state, not activity: it stays visible even
                while the status dot occupies the leading slot. */}
        {isPinned ? (
          <span
            aria-label="Pinned thread"
            className="inline-flex shrink-0 items-center justify-center text-muted-foreground/50"
          >
            <PinIcon className="size-2.5" />
          </span>
        ) : null}
        {isLead ? (
          <span
            aria-label="Lead chat"
            data-testid={`thread-lead-mark-${thread.id}`}
            className="inline-flex shrink-0 items-center justify-center text-muted-foreground/50"
          >
            <CrownIcon className="size-2.5" />
          </span>
        ) : null}
        {threadProject && showProjectMark ? (
          <ProjectFavicon
            cwd={threadProject.cwd}
            environmentId={thread.environmentId}
            name={threadProject.name}
            className="size-3 shrink-0"
          />
        ) : null}
        {scheduledRunGlyph !== null ? (
          projectPlace
        ) : remoteParent !== null ? (
          // Started from another computer and standing on its own: the
          // thread that started it, and where that thread runs.
          <span
            className={cn(
              "flex min-w-0 items-center gap-1 text-muted-foreground/60",
              namesRoomAgent && ROW_PLACE_YIELDS_CLASS_NAME,
            )}
            data-testid={`thread-remote-parent-${thread.id}`}
          >
            <CornerDownRightIcon aria-hidden className="size-2.5 shrink-0" />
            <span className="min-w-0 truncate">
              from {remoteParent.title} on {remoteParent.computerLabel}
            </span>
          </span>
        ) : wrappedParentTitle !== null ? (
          // A child whose parent is wrapped says where it came from, in
          // the project name's place.
          <span
            className={cn(
              "flex min-w-0 items-center gap-1 text-muted-foreground/60",
              namesRoomAgent && ROW_PLACE_YIELDS_CLASS_NAME,
            )}
            data-testid={`thread-wrapped-parent-${thread.id}`}
          >
            <CornerDownRightIcon aria-hidden className="size-2.5 shrink-0" />
            <span className="min-w-0 truncate">{wrappedParentTitle}</span>
          </span>
        ) : (
          projectPlace
        )}
        {showBranch ? (
          // Only what the project name and the time leave (no basis of
          // its own); its own type size sets the line, as the branch
          // text did.
          <ReadableNameLabel
            className="flex-1 font-mono text-[10px]"
            leading={<GitBranchIcon aria-hidden className="size-2.5 shrink-0 opacity-60" />}
          >
            {thread.branch}
          </ReadableNameLabel>
        ) : null}
        <span className={cn(ROW_META_SLOT_CLASS_NAME, namesRoomAgent && "min-w-0 flex-initial")}>
          <span
            data-testid={`thread-meta-${thread.id}`}
            className={cn(
              "shrink-0 font-mono text-[11px] leading-none tabular-nums",
              namesRoomAgent && "flex min-w-0 shrink items-baseline",
              hasStatusLabel
                ? (statusTone ?? "text-muted-foreground/50")
                : "text-muted-foreground/50",
            )}
          >
            {jumpLabel ? (
              <ThreadJumpLabel label={jumpLabel} />
            ) : statusWord !== null ? (
              statusWord
            ) : checkBackAt !== null ? (
              <RowCheckBackStatus at={checkBackAt} />
            ) : isLive ? (
              <>
                {namesRoomAgent && roomAgentSelection ? (
                  <>
                    <RoomSlotAgentName selection={roomAgentSelection} role={roomAgentRole} />
                    <MetaSeparator />
                  </>
                ) : null}
                <RowLiveStatus
                  word={liveWord}
                  clockStartedAt={liveClockStartedAt}
                  namesAgent={namesRoomAgent}
                  hasPendingInput={status?.hasPendingInput}
                />
              </>
            ) : (
              <RelativeTimeLabel
                at={thread.latestUserMessageAt ?? thread.updatedAt ?? thread.createdAt}
                compact
              />
            )}
          </span>
          {wrapUpAction}
        </span>
      </div>
      {/* Line two: which thread, and what it has produced. */}
      <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
        {isRenaming ? (
          renameField
        ) : (
          // No tooltip on the title: the hover card already carries the
          // full one, and two popups racing the same hover is the bug.
          <>
            {/* Started from outside Threadlines: its mark leads the
                    title, like the room icon, and the hover card names it. */}
            {outsideOriginMark}
            {isRoom(thread) ? (
              <UsersRoundIcon
                aria-label="Room"
                className="size-3 shrink-0 text-muted-foreground/70"
              />
            ) : null}
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs font-medium",
                isUnseen ? "text-foreground" : "text-foreground/90",
              )}
              data-testid={`thread-title-${thread.id}`}
            >
              {thread.title}
            </span>
          </>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <RowTerminalMark thread={thread} />
          <ThreadEnvironmentBadge thread={thread} />
          {pullRequestBadge}
          {diffLabel}
          <ThreadProviderGlyph thread={thread} />
        </span>
      </div>
    </>
  );
  const startedByTitle =
    remoteParent !== null
      ? `${remoteParent.title} on ${remoteParent.computerLabel}`
      : wrappedParentTitle;
  const oneLine = turn === "idle";
  const oneLineDropHint = oneLine && isDropTarget;
  const countsFamily = family !== null && oneLine && !jumpLabel;
  const turnNote =
    turn !== "working"
      ? turnReason && turnStatusNote(turnReason)
      : startedWorkSince !== undefined
        ? turnStatusNote(WORKING_PILL)
        : workingNote(status, { moveWord, liveWord });
  const workingSince = startedWorkSince !== undefined ? startedWorkSince : liveClockStartedAt;
  const turnLines = turn !== undefined && (
    <TurnRowLines
      turn={turn}
      threadId={thread.id}
      note={turnNote}
      favicon={
        threadProject ? (
          <ProjectFavicon
            cwd={threadProject.cwd}
            environmentId={thread.environmentId}
            name={threadProject.name}
            className="size-3.5 shrink-0"
          />
        ) : null
      }
      title={
        oneLineDropHint ? (
          <span className="flex min-w-0 flex-1">{dropHint}</span>
        ) : isRenaming ? (
          renameField
        ) : (
          <>
            {outsideOriginMark}
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs",
                turn === "yours"
                  ? "font-medium text-foreground"
                  : turn === "working" || isActive
                    ? "text-foreground/85"
                    : "text-muted-foreground",
              )}
              data-testid={`thread-title-${thread.id}`}
            >
              {thread.title}
            </span>
          </>
        )
      }
      meta={
        // The marks are part of the slot, so the action floats in before them
        // and never over the pull request's button.
        <span className={ROW_META_SLOT_CLASS_NAME}>
          <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground/60 empty:hidden">
            <RowTerminalMark thread={thread} />
            {showComputerMark ? <ThreadEnvironmentBadge thread={thread} /> : null}
            {scheduledRunLabel === null ? null : (
              <span role="img" aria-label={scheduledRunLabel} className="inline-flex">
                <ScheduledRunIcon event={thread.scheduledRun?.event === true} className="size-3" />
              </span>
            )}
            {/* On two lines, the second names it in the project's place. */}
            {startedByTitle !== null && oneLine ? (
              <span
                role="img"
                aria-label={
                  wrappedParentPlacedIt && remoteParent === null
                    ? `Under ${startedByTitle}`
                    : `Started by ${startedByTitle}`
                }
                className="inline-flex"
              >
                <CornerDownRightIcon className="size-3" />
              </span>
            ) : null}
            {isPinned ? (
              <span role="img" aria-label="Pinned thread" className="inline-flex">
                <PinIcon className="size-2.5" />
              </span>
            ) : null}
            {isLead ? (
              <span role="img" aria-label="Lead chat" className="inline-flex">
                <CrownIcon className="size-3" />
              </span>
            ) : null}
            {oneLine ? pullRequestBadge : null}
          </span>
          {/* A family's count takes the time's place, never a status word's. */}
          {countsFamily && !hasStatusLabel ? null : (
            <span
              data-testid={`thread-meta-${thread.id}`}
              className={cn(
                "shrink-0 font-mono text-[11px] leading-none text-muted-foreground tabular-nums",
                // On two lines, the second carries the status and its colour.
                (oneLine ? hasStatusLabel : turn === "working" && checkBackAt !== null) &&
                  statusTone,
              )}
            >
              {jumpLabel ? (
                <ThreadJumpLabel label={jumpLabel} />
              ) : turn === "yours" ? (
                turnSince !== null ? (
                  <RelativeTimeLabel at={turnSince} compact />
                ) : isLive ? (
                  liveWord
                ) : null
              ) : turn === "working" ? (
                // A countdown or a running clock, never the age of a message.
                checkBackAt !== null ? (
                  <RowCheckBackStatus at={checkBackAt} />
                ) : workingSince !== null ? (
                  <ThreadElapsedLabel startedAt={workingSince} />
                ) : null
              ) : statusWord !== null ? (
                statusWord
              ) : checkBackAt !== null ? (
                <RowCheckBackStatus at={checkBackAt} />
              ) : isLive ? (
                liveWord
              ) : (
                <RelativeTimeLabel
                  at={thread.latestUserMessageAt ?? thread.updatedAt ?? thread.createdAt}
                  compact
                />
              )}
            </span>
          )}
          {countsFamily ? (
            <FamilyCountButton threadId={thread.id} family={family} onToggle={handleToggleFamily} />
          ) : null}
          {wrapUpAction}
        </span>
      }
      place={
        isDropTarget ? (
          dropHint
        ) : startedByTitle !== null ? (
          <span className="flex min-w-0 items-center gap-1">
            <CornerDownRightIcon aria-hidden className="size-2.5 shrink-0" />
            <span className="min-w-0 truncate">{startedByTitle}</span>
          </span>
        ) : (
          <span className="min-w-0 truncate">{projectLabel}</span>
        )
      }
      result={
        <>
          {pullRequests.length > 0 ? pullRequestBadge : diffLabel}
          <ThreadProviderGlyph thread={thread} />
        </>
      }
    />
  );

  return (
    // The column measures the inbox's kinds of row to fill its height.
    <li
      className={cn(
        ROW_ITEM_CLASS_NAME,
        outOfReach && ROW_OUT_OF_REACH_CLASS_NAME,
        dragState === "dragged" && ROW_DRAGGED_CLASS_NAME,
      )}
      data-thread-item
      data-out-of-reach={outOfReach ? "true" : undefined}
      data-inbox-live-row={oneLine ? "compact" : family ? "family" : "plain"}
      {...inboxDragRowProps(threadKey, dragState)}
    >
      {/* Swiped right it pins (or unpins); swiped left it wraps up, when the
          Wrap up button would. */}
      <SwipeableRow
        leading={threadRowSwipeAction(
          onSwipeAction,
          { threadKey, title: thread.title },
          isPinned ? "unpin" : "pin",
        )}
        trailing={
          canMarkDone
            ? threadRowSwipeAction(onSwipeAction, { threadKey, title: thread.title }, "wrap-up")
            : null
        }
        disabled={isRenaming}
      >
        {/* The surface holds the row and its family's summary line, so the two
          read, hover and highlight as one row. */}
        <div
          ref={setRowSurface}
          className={
            isDropTarget ? "bg-info-foreground/13" : resolveRowSurfaceTone({ isActive, isSelected })
          }
        >
          <ThreadHoverCard thread={thread} status={status} lineage={lineage}>
            <div
              role="button"
              tabIndex={0}
              data-testid={`thread-row-${thread.id}`}
              data-thread-key={threadKey}
              data-active={isActive ? "true" : undefined}
              className={cn(
                ROW_SURFACE_CLASS_NAME,
                "px-3",
                turn === undefined
                  ? ["pt-1.5", family ? "pb-0" : "pb-2"]
                  : !oneLine && ["pt-[5px]", family ? "pb-0" : "pb-1.5"],
              )}
              onClick={handleRowClick}
              onKeyDown={handleRowKeyDown}
              {...touchHold}
            >
              {turn === undefined ? inboxLines : turnLines}
            </div>
          </ThreadHoverCard>
          {family && !oneLine ? (
            <ChildFamilySummaryLine
              threadId={thread.id}
              family={family}
              onToggle={handleToggleFamily}
              indented={turn !== undefined}
            />
          ) : null}
        </div>
      </SwipeableRow>
    </li>
  );
});

export interface InboxChildRowProps {
  thread: SidebarThreadSummary;
  /** Its title without the topic its siblings share (`childShortTitles`); absent: the title. */
  shortTitle?: string | undefined;
  status: ThreadStatusPill | null;
  /** See InboxThreadRowProps.outOfReach. */
  outOfReach?: boolean | undefined;
  /** Filed under Wrapped: a grey check, the time it was wrapped, and reopen on hover. */
  isDone: boolean;
  doneAt: string | null;
  isActive: boolean;
  /** See InboxThreadRowProps.jumpLabel. */
  jumpLabel: string | null;
  /** See InboxThreadRowProps.canMarkDone. */
  canMarkDone: boolean;
  orderedThreadKeys: readonly string[];
  renamingThreadKey: string | null;
  renamingTitle: string;
  setRenamingTitle: (title: string) => void;
  renamingInputRef: React.RefObject<HTMLInputElement | null>;
  renamingCommittedRef: React.RefObject<boolean>;
  handleThreadClick: InboxThreadRowProps["handleThreadClick"];
  navigateToThread: (threadRef: ScopedThreadRef) => void;
  handleMultiSelectContextMenu: InboxThreadRowProps["handleMultiSelectContextMenu"];
  handleThreadContextMenu: InboxThreadRowProps["handleThreadContextMenu"];
  clearSelection: () => void;
  commitRename: InboxThreadRowProps["commitRename"];
  cancelRename: () => void;
  markThreadDone: (threadKey: string) => void;
  reopenThread: (threadKey: string) => void;
  lineage?: ThreadHoverCardLineage | undefined;
  /**
   * The computer it runs on, when that isn't its parent's: the cloud (not on
   * this device) or a computer glyph (here) marks the row; the hover card
   * names the computer.
   */
  computerLabel?: string | null | undefined;
  /** See InboxThreadRowProps.onSwipeAction. */
  onSwipeAction?: ThreadRowSwipeHandler | undefined;
  /** Lines it up under its parent's title, in the "Your turn" list. */
  indented?: boolean | undefined;
  /** How it hangs from the thread it is under. */
  place: FamilyRowPlace;
  /** Its project isn't its parent's: the row carries that project's mark. */
  showProjectMark?: boolean | undefined;
}

/**
 * One thread in a family, under its parent: one line, ~26px. The status dot
 * (a grey check once wrapped), the title, the same status words and colours a
 * live row uses, and the agent. Where the work lives is the parent's to say,
 * and the branch is in the hover card. A child on another computer than its
 * parent says so: with the cloud when it isn't on this device, as every
 * thread from another computer shows, or with a computer glyph when it runs
 * here and its parent is the one elsewhere.
 */
/**
 * A started thread's title under its parent: the short one on screen when
 * its siblings share a topic (`childShortTitles`), the full one for screen
 * readers.
 */
function FamilyChildTitle({
  title,
  shortTitle,
}: {
  title: string;
  shortTitle: string | undefined;
}) {
  if (shortTitle === undefined) return title;
  return (
    <>
      <span aria-hidden="true">{shortTitle}</span>
      <span className="sr-only">{title}</span>
    </>
  );
}

export const InboxChildRow = memo(function InboxChildRow(props: InboxChildRowProps) {
  const {
    thread,
    shortTitle,
    status,
    outOfReach = false,
    isDone,
    doneAt,
    isActive,
    jumpLabel,
    canMarkDone,
    orderedThreadKeys,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    renamingInputRef,
    renamingCommittedRef,
    handleThreadClick,
    navigateToThread,
    handleMultiSelectContextMenu,
    handleThreadContextMenu,
    clearSelection,
    commitRename,
    cancelRename,
    markThreadDone,
    reopenThread,
    lineage,
    computerLabel = null,
    onSwipeAction,
    indented = false,
    place,
    showProjectMark = false,
  } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const dragState = useInboxRowDrag(threadKey);
  const threadProject = useThreadProject(thread);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const isRenaming = renamingThreadKey === threadKey;
  const shownStatus = isDone ? null : status;
  // Wrapped while an agent is still coming back: the row says when, as a
  // wrapped row in the shelf does, whatever status it would show live.
  const wrappedCheckBackAt = isDone
    ? (nextCheckBack(thread.checkBacks)?.scheduledFor ?? null)
    : null;
  const needsYou = isWaitingOnUserStatus(shownStatus);

  const handleRowClick = useCallback(
    (event: React.MouseEvent) => {
      handleThreadClick(event, threadRef, orderedThreadKeys);
    },
    [handleThreadClick, orderedThreadKeys, threadRef],
  );
  const handleRowKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      navigateToThread(threadRef);
    },
    [navigateToThread, threadRef],
  );
  const handleRowContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      const hasSelection = useThreadSelectionStore.getState().hasSelection();
      if (hasSelection && isSelected) {
        void handleMultiSelectContextMenu({ x: event.clientX, y: event.clientY });
        return;
      }
      if (hasSelection) {
        clearSelection();
      }
      void handleThreadContextMenu(threadRef, { x: event.clientX, y: event.clientY });
    },
    [clearSelection, handleMultiSelectContextMenu, handleThreadContextMenu, isSelected, threadRef],
  );
  // On a touch screen, holding the row opens the same menu.
  const openTouchMenu = useCallback(
    (position: { readonly x: number; readonly y: number }) => {
      clearSelection();
      void handleThreadContextMenu(threadRef, position);
    },
    [clearSelection, handleThreadContextMenu, threadRef],
  );
  const touchHold = useTouchHoldMenu<HTMLDivElement>({
    open: openTouchMenu,
    onContextMenu: handleRowContextMenu,
  });
  const handleRenameInputRef = useCallback(
    (element: HTMLInputElement | null) => {
      if (element && renamingInputRef.current !== element) {
        renamingInputRef.current = element;
        element.focus();
        element.select();
      }
    },
    [renamingInputRef],
  );
  const handleRenameInputKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        renamingCommittedRef.current = true;
        void commitRename(threadRef, renamingTitle, thread.title);
      } else if (event.key === "Escape") {
        event.preventDefault();
        renamingCommittedRef.current = true;
        cancelRename();
      }
    },
    [cancelRename, commitRename, renamingCommittedRef, renamingTitle, thread.title, threadRef],
  );
  const handleRenameInputBlur = useCallback(() => {
    if (!renamingCommittedRef.current) {
      void commitRename(threadRef, renamingTitle, thread.title);
    }
  }, [commitRename, renamingCommittedRef, renamingTitle, thread.title, threadRef]);
  const stopPropagationOnPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      event.stopPropagation();
    },
    [],
  );
  const handleWrapClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (isDone) {
        reopenThread(threadKey);
      } else {
        markThreadDone(threadKey);
      }
    },
    [isDone, markThreadDone, reopenThread, threadKey],
  );
  const showAction = isDone || canMarkDone;

  return (
    <li
      className={cn(
        ROW_ITEM_CLASS_NAME,
        outOfReach && ROW_OUT_OF_REACH_CLASS_NAME,
        dragState === "dragged" && ROW_DRAGGED_CLASS_NAME,
      )}
      data-thread-item
      data-inbox-child-row="local"
      {...inboxDragRowProps(threadKey, dragState)}
    >
      {/* The same action as its button: Reopen once wrapped (swiped right),
          Wrap up while it can be (swiped left). */}
      <SwipeableRow
        leading={
          isDone
            ? threadRowSwipeAction(onSwipeAction, { threadKey, title: thread.title }, "reopen")
            : null
        }
        trailing={
          !isDone && canMarkDone
            ? threadRowSwipeAction(onSwipeAction, { threadKey, title: thread.title }, "wrap-up")
            : null
        }
        disabled={isRenaming}
      >
        <ThreadHoverCard thread={thread} status={shownStatus} lineage={lineage}>
          <div
            role="button"
            tabIndex={0}
            data-testid={`child-row-${thread.id}`}
            data-thread-key={threadKey}
            data-active={isActive ? "true" : undefined}
            data-wrapped={isDone ? "true" : undefined}
            className={cn(
              ROW_SURFACE_CLASS_NAME,
              "flex min-w-0 items-center gap-1.5 px-3 py-[5px] pointer-coarse:py-2",
              familyRowIndent(place, indented),
              dragState === "files"
                ? "bg-info-foreground/13"
                : resolveRowSurfaceTone({ isActive, isSelected }),
            )}
            onClick={handleRowClick}
            onKeyDown={handleRowKeyDown}
            {...touchHold}
          >
            {isDone ? (
              <CheckIcon
                aria-label="Wrapped"
                className="size-2.5 shrink-0 text-muted-foreground/50"
              />
            ) : (
              <span
                aria-label={shownStatus?.label ?? "Idle"}
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  shownStatus?.dotClass ?? "bg-muted-foreground/45",
                )}
              />
            )}
            {showProjectMark && threadProject ? (
              <span
                role="img"
                aria-label={threadProject.name}
                data-testid={`child-project-${thread.id}`}
                className="inline-flex shrink-0 items-center"
              >
                <ProjectFavicon
                  cwd={threadProject.cwd}
                  environmentId={thread.environmentId}
                  name={threadProject.name}
                  className="size-3 shrink-0"
                />
              </span>
            ) : null}
            {isRenaming ? (
              <input
                ref={handleRenameInputRef}
                className="min-w-0 flex-1 truncate rounded border border-ring bg-transparent px-0.5 text-base outline-none sm:text-xs"
                value={renamingTitle}
                onChange={(event) => setRenamingTitle(event.target.value)}
                onKeyDown={handleRenameInputKeyDown}
                onBlur={handleRenameInputBlur}
                onClick={(event) => event.stopPropagation()}
              />
            ) : (
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-xs leading-4",
                  isDone
                    ? "text-muted-foreground/80"
                    : needsYou
                      ? "text-foreground"
                      : "text-foreground/85",
                )}
                data-testid={`child-title-${thread.id}`}
              >
                {dragState === "files" ? (
                  <RowDropHint files />
                ) : (
                  <FamilyChildTitle title={thread.title} shortTitle={shortTitle} />
                )}
              </span>
            )}
            <span className={ROW_META_SLOT_CLASS_NAME}>
              {jumpLabel ? (
                <span
                  data-testid={`child-meta-${thread.id}`}
                  className="shrink-0 font-mono text-[11px] leading-none tabular-nums"
                >
                  <ThreadJumpLabel label={jumpLabel} />
                </span>
              ) : (
                <ThreadStatusText
                  thread={thread}
                  status={shownStatus}
                  testId={`child-meta-${thread.id}`}
                  timeOnly={indented}
                  {...(wrappedCheckBackAt !== null
                    ? {
                        resting: <RowCheckBackStatus at={wrappedCheckBackAt} />,
                        restingClassName: WAITING_STATUS_TONE,
                      }
                    : isDone
                      ? { resting: doneAt ? <RelativeTimeLabel at={doneAt} compact /> : null }
                      : {})}
                />
              )}
              {showAction ? (
                <RowFloatingActions isActive={isActive} isSelected={isSelected}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          data-thread-selection-safe
                          data-testid={
                            isDone ? `child-reopen-${thread.id}` : `child-done-${thread.id}`
                          }
                          aria-label={`${isDone ? "Reopen" : "Wrap up"} ${thread.title}`}
                          className={ROW_ACTION_BUTTON_CLASS_NAME}
                          onPointerDown={stopPropagationOnPointerDown}
                          onClick={handleWrapClick}
                        >
                          {isDone ? (
                            <Undo2Icon className="size-3.5" />
                          ) : (
                            <CheckIcon className="size-3.5" />
                          )}
                        </button>
                      }
                    />
                    <TooltipPopup side="top">{isDone ? "Reopen" : "Wrap up"}</TooltipPopup>
                  </Tooltip>
                </RowFloatingActions>
              ) : null}
            </span>
            <RowTerminalMark thread={thread} />
            {computerLabel !== null ? (
              <span
                role="img"
                aria-label={`On ${computerLabel}`}
                data-testid={`child-computer-${thread.id}`}
                className="inline-flex shrink-0 items-center"
              >
                {/* Until this device is known, nothing is called remote (as ThreadEnvironmentBadge). */}
                {primaryEnvironmentId !== null && thread.environmentId !== primaryEnvironmentId ? (
                  <CloudIcon aria-hidden className="size-3 text-muted-foreground/50" />
                ) : (
                  <MonitorIcon aria-hidden className="size-3 text-muted-foreground/45" />
                )}
              </span>
            ) : null}
            <ThreadProviderGlyph thread={thread} />
          </div>
        </ThreadHoverCard>
      </SwipeableRow>
      <FamilyLine place={place} indented={indented} />
    </li>
  );
});

/**
 * A thread in a family that runs on a computer this app can't see, or a start
 * that has no thread there yet, from the parent's own record. The status dot
 * and title as a child row has them, then under the title the cloud (it
 * isn't on this device) with where it stands ("Mac mini · working", "Waiting for Mac mini to allow
 * it"): a second line, so a narrow list keeps both the title and the
 * computer. The app has no thread there: where the parent's computer reads
 * it through the link, a click opens it that way (`onOpen`, LinkedThreadView),
 * else the status line explains itself on hover. One that nothing holds in
 * front of the user can be wrapped up (or reopened) from here, like a child here.
 */
export const InboxRemoteChildRow = memo(function InboxRemoteChildRow({
  child,
  shortTitle,
  onSetDone,
  onOpen,
  isActive = false,
  indented = false,
  place,
}: {
  child: InboxRemoteChild;
  /** See InboxChildRowProps.place. */
  place: FamilyRowPlace;
  /** See InboxChildRowProps.indented. */
  indented?: boolean | undefined;
  /** See InboxChildRowProps.shortTitle. */
  shortTitle?: string | undefined;
  /** Wraps it up or reopens it; absent: the row has no button. */
  onSetDone?: RemoteChildSetDone | undefined;
  /** Opens it read through the link; absent: it can't be opened from here. */
  onOpen?: RemoteChildOpen | undefined;
  /** It is open in the chat. */
  isActive?: boolean | undefined;
}) {
  const statusText = remoteChildStatusText(child);
  const isStart = child.threadId === null;
  const tone = child.isDone ? undefined : child.status?.colorClass;
  const showAction = onSetDone !== undefined && child.canWrap === true;
  const open = useRemoteChildOpen(child, onOpen);
  return (
    <li
      className={ROW_ITEM_CLASS_NAME}
      data-inbox-child-row="remote"
      {...inboxDragRowProps(child.threadKey, null)}
    >
      <div
        data-testid={`remote-child-row-${child.threadKey}`}
        data-wrapped={child.isDone ? "true" : undefined}
        data-active={isActive ? "true" : undefined}
        {...open}
        className={cn(
          "px-3 py-[5px] select-none pointer-coarse:py-2",
          familyRowIndent(place, indented),
          open.role === undefined
            ? "cursor-default"
            : cn(ROW_SURFACE_CLASS_NAME, resolveRowSurfaceTone({ isActive, isSelected: false })),
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {child.isDone ? (
            <CheckIcon
              aria-label="Wrapped"
              className="size-2.5 shrink-0 text-muted-foreground/50"
            />
          ) : (
            <span
              aria-label={child.status?.label ?? "Idle"}
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                child.status?.dotClass ?? "bg-muted-foreground/45",
              )}
            />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-xs leading-4",
              child.isDone ? "text-muted-foreground/80" : "text-foreground/85",
            )}
            // No hover card here: the full title shows on hover this way.
            title={child.title}
          >
            <FamilyChildTitle title={child.title} shortTitle={shortTitle} />
          </span>
          {showAction ? (
            <span className={ROW_META_SLOT_CLASS_NAME}>
              <RemoteChildWrapButton child={child} onSetDone={onSetDone} />
            </span>
          ) : null}
          <RemoteTerminalMark child={child} />
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-testid={`remote-child-meta-${child.threadKey}`}
                // Under the title: the dot's width plus the gap.
                className="mt-0.5 flex min-w-0 items-center gap-1 ps-3 text-[11px] leading-4 text-muted-foreground/60"
              />
            }
          >
            {/* Being set up here: no other computer to point at. */}
            {child.phase === "setting_up" ? null : (
              <CloudIcon aria-hidden className="size-3 shrink-0" />
            )}
            {isStart ? (
              <span className={cn("min-w-0 truncate", tone)}>{statusText}</span>
            ) : (
              <>
                <span className="min-w-0 truncate">{child.computerLabel}</span>
                <MetaSeparator />
                <span className={cn("shrink-0 font-mono", tone)}>{statusText}</span>
              </>
            )}
          </TooltipTrigger>
          <TooltipPopup side="top">
            {child.phase === "setting_up"
              ? "Its worktree is being made. It opens here once it starts."
              : isStart
                ? statusText
                : open.role !== undefined
                  ? `How it stands on ${child.computerLabel}. Click to read it through the link.`
                  : `How it stands on ${child.computerLabel}. Connect to ${child.computerLabel} to open it.`}
          </TooltipPopup>
        </Tooltip>
      </div>
      <FamilyLine
        place={place}
        indented={indented}
        // Two lines here, and a finger's button makes the first one taller.
        elbowAt={cn(
          "[--elbow:13px]",
          showAction ? "pointer-coarse:[--elbow:22px]" : "pointer-coarse:[--elbow:16px]",
        )}
      />
    </li>
  );
});

/** Wraps up (`done`) or reopens (`active`) a child on a computer this app can't see. */
export type RemoteChildSetDone = (child: InboxRemoteChild, state: "done" | "active") => void;

/** Opens a child on a computer this app can't see, read through the link. */
export type RemoteChildOpen = (child: InboxRemoteChild) => void;

/** A remote row's props as a button that opens it; none when `onOpen` is absent. */
function useRemoteChildOpen(
  child: InboxRemoteChild,
  onOpen: RemoteChildOpen | undefined,
): {
  role?: "button";
  tabIndex?: number;
  onClick?: () => void;
  onKeyDown?: (event: React.KeyboardEvent) => void;
} {
  return useMemo(
    () =>
      onOpen === undefined
        ? {}
        : {
            role: "button",
            tabIndex: 0,
            onClick: () => onOpen(child),
            onKeyDown: (event: React.KeyboardEvent) => {
              if (event.target !== event.currentTarget) return;
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              onOpen(child);
            },
          },
    [child, onOpen],
  );
}

/** The Wrap up or Reopen button of a child on a computer this app can't see. */
function RemoteChildWrapButton({
  child,
  onSetDone,
  testIdPrefix = "remote-child",
}: {
  child: InboxRemoteChild;
  onSetDone: RemoteChildSetDone;
  testIdPrefix?: string;
}) {
  const label = child.isDone ? "Reopen" : "Wrap up";
  return (
    <RowFloatingActions isActive={false} isSelected={false}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-thread-selection-safe
              data-testid={`${testIdPrefix}-${child.isDone ? "reopen" : "done"}-${child.threadKey}`}
              aria-label={`${label} ${child.title}`}
              className={ROW_ACTION_BUTTON_CLASS_NAME}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onSetDone(child, child.isDone ? "active" : "done");
              }}
            >
              {child.isDone ? (
                <Undo2Icon className="size-3.5" />
              ) : (
                <CheckIcon className="size-3.5" />
              )}
            </button>
          }
        />
        <TooltipPopup side="top">{label}</TooltipPopup>
      </Tooltip>
    </RowFloatingActions>
  );
}

/**
 * A child on a computer this app can't see that left its parent's family for
 * Wrapped (`InboxDoneRemoteRow`): one line like a wrapped thread, the arrow
 * naming the thread that started it, the cloud naming its computer, then
 * when it wrapped. There is no thread here: a click opens it read through
 * the link where the parent's computer can (`onOpen`). Reopen puts it back
 * under its parent, on both computers.
 */
export const InboxRemoteDoneRow = memo(function InboxRemoteDoneRow({
  child,
  startedByTitle,
  onSetDone,
  onOpen,
  isActive = false,
}: {
  child: InboxRemoteChild;
  startedByTitle: string;
  onSetDone?: RemoteChildSetDone | undefined;
  /** Opens it read through the link; absent: it can't be opened from here. */
  onOpen?: RemoteChildOpen | undefined;
  /** It is open in the chat. */
  isActive?: boolean | undefined;
}) {
  const open = useRemoteChildOpen(child, onOpen);
  return (
    <li className={ROW_ITEM_CLASS_NAME} data-inbox-done-row="remote">
      <div
        data-testid={`remote-done-row-${child.threadKey}`}
        data-active={isActive ? "true" : undefined}
        {...open}
        className={cn(
          ROW_SURFACE_CLASS_NAME,
          "flex items-center gap-2 px-3 py-1.5",
          open.role === undefined && "cursor-default",
          resolveRowSurfaceTone({ isActive, isSelected: false }),
        )}
      >
        <Tooltip>
          <TooltipTrigger render={<span className="flex min-w-0 flex-1 items-center gap-2" />}>
            <span
              role="img"
              aria-label={`Started by ${startedByTitle}`}
              className="-mr-1 inline-flex shrink-0 items-center text-muted-foreground/60"
            >
              <CornerDownRightIcon className="size-3" />
            </span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {child.title}
            </span>
          </TooltipTrigger>
          <TooltipPopup side="top">
            {open.role !== undefined
              ? `Started by ${startedByTitle}, on ${child.computerLabel}. Click to read it through the link.`
              : `Started by ${startedByTitle}, on ${child.computerLabel}. Connect to ${child.computerLabel} to open it.`}
          </TooltipPopup>
        </Tooltip>
        <span className={ROW_META_SLOT_CLASS_NAME}>
          <RemoteTerminalMark child={child} />
          <span
            role="img"
            aria-label={`On ${child.computerLabel}`}
            className="inline-flex shrink-0 items-center"
          >
            <CloudIcon aria-hidden className="size-3 text-muted-foreground/50" />
          </span>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/45">
            {child.settledAt ? <RelativeTimeLabel at={child.settledAt} compact /> : null}
          </span>
          {onSetDone !== undefined && child.canWrap === true ? (
            <RemoteChildWrapButton child={child} onSetDone={onSetDone} testIdPrefix="remote-done" />
          ) : null}
        </span>
      </div>
    </li>
  );
});

export interface InboxLinkRequestRowProps {
  /** The computer the thread would run on, whose Allow it waits for. */
  readonly environmentId: EnvironmentId;
  /** That computer's name. */
  readonly computerLabel: string;
  /** The asking computer's name. */
  readonly askerLabel: string;
  readonly request: ComputerLinkPendingRequest;
  /** Opens where the request can be read in full: the thread that asked, else Fleet. */
  readonly onOpen: () => void;
}

/**
 * A thread another computer's agent asked to start, waiting for the user.
 * Marked as a request, not a
 * thread: it leads with what would start, then which thread on which
 * computer asked, with Deny and Allow. A move (Part 3) leads with the thread,
 * then which computer wants to move it where, what goes with it and where it
 * lands. Clicking it opens the thread that
 * asked, where a card above the message box shows everything (the full
 * instructions, the agent, the access it would get). The answer goes to the
 * computer it would run on; the row leaves when that computer drops the
 * request. Its buttons are plain like every list control but always showing,
 * so a touch screen reaches them too.
 */
export const InboxLinkRequestRow = memo(function InboxLinkRequestRow({
  environmentId,
  computerLabel,
  askerLabel,
  request,
  onOpen,
}: InboxLinkRequestRowProps) {
  // Shared with the card in the thread that asked: an answer sent from either
  // holds both, and stays until the computer's next snapshot drops the request.
  const pending = useMemo(() => ({ environmentId, request }), [environmentId, request]);
  const { answering, respond } = useLinkRequestAnswer(pending, computerLabel);
  const answer = (allow: boolean) => (event: React.MouseEvent) => {
    event.stopPropagation();
    void respond(allow);
  };
  const isMove = request.kind === "move";
  const moveArrival = request.move ? formatThreadMoveArrival(request.move) : null;
  return (
    <li
      role="button"
      tabIndex={0}
      className={cn(
        ROW_ITEM_CLASS_NAME,
        "cursor-pointer px-3 pt-1.5 pb-1 hover:bg-sidebar-accent/60 focus-ring",
      )}
      data-testid={`link-request-${request.requestId}`}
      aria-label={
        isMove
          ? `${askerLabel} wants to move ${request.title} to ${computerLabel}. Open it.`
          : `Request from ${askerLabel}: ${request.title}. Open it.`
      }
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <span
          aria-label="Needs you"
          className={cn(
            "mt-[5px] size-[7px] shrink-0 rounded-full",
            THREAD_STATUS_DOT_CLASSES.amber,
          )}
        />
        <span
          className="line-clamp-2 min-w-0 flex-1 text-xs leading-4 font-medium text-foreground"
          data-testid={`link-request-title-${request.requestId}`}
        >
          {request.title}
        </span>
        {/* The same word-and-color a thread waiting on an approval shows. */}
        <span className="mt-0.5 shrink-0 font-mono text-[11px] leading-none text-amber-600 dark:text-amber-300/90">
          request
        </span>
      </div>
      <div
        className={cn(
          "mt-0.5 flex min-w-0 items-center gap-1 ps-[13px] text-[11px]",
          // A move's lines below are opaque: this one reads with them.
          isMove ? "text-muted-foreground" : "text-muted-foreground/60",
        )}
        data-testid={`link-request-where-${request.requestId}`}
      >
        {isMove ? (
          <MonitorUpIcon aria-hidden className="size-2.5 shrink-0" />
        ) : (
          <LinkIcon aria-hidden className="size-2.5 shrink-0" />
        )}
        <span className="min-w-0 truncate">
          {isMove
            ? `${askerLabel} wants to move a thread to ${computerLabel}`
            : `Asked by “${request.parentThreadTitle}” on ${askerLabel}`}
        </span>
      </div>
      {isMove ? (
        <div
          className="ps-[13px] text-[11px] text-muted-foreground"
          data-testid={`link-request-move-${request.requestId}`}
        >
          {request.move ? (
            <p className="truncate">
              {formatThreadMoveChanges(request.move)}
              {moveArrival !== null ? ` · ${moveArrival}` : null}
            </p>
          ) : null}
          <p className="truncate">
            Lands in {request.projectName} with up to{" "}
            {formatThreadMoveAccess(runtimeModeConfig[request.runtimeMode].label)}
          </p>
        </div>
      ) : null}
      <div className="flex min-w-0 items-center gap-1 ps-[13px]">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/50 tabular-nums">
          <RelativeTimeLabel at={request.createdAt} compact />
        </span>
        <Button
          variant="ghost"
          size="xs"
          data-thread-selection-safe
          data-testid={`link-request-deny-${request.requestId}`}
          aria-label={`Deny ${request.title}`}
          className="text-muted-foreground"
          disabled={answering !== null}
          onClick={answer(false)}
        >
          Deny
        </Button>
        <Button
          variant="ghost"
          size="xs"
          data-thread-selection-safe
          data-testid={`link-request-allow-${request.requestId}`}
          aria-label={`Allow ${request.title}`}
          className="text-primary-readable"
          disabled={answering !== null}
          onClick={answer(true)}
        >
          Allow
        </Button>
      </div>
    </li>
  );
});

/** Titles a grouped row names before "and N more". */
const MOVE_GROUP_TITLES_SHOWN = 3;

export interface InboxMoveGroupRowProps {
  /** The computer the threads would land on, whose Allow they wait for. */
  readonly computerLabel: string;
  /** The asking computer's name. */
  readonly askerLabel: string;
  readonly group: PendingMoveGroup;
  /** Opens the Fleet page of the computer they'd land on, where each can be answered alone. */
  readonly onOpen: () => void;
}

/**
 * Several moves from one computer waiting for the user:
 * one row, "Mac wants to move 3 threads to Windows PC", the
 * threads' titles with how much of each is here already, and Don't allow and
 * Allow all. Clicking it opens Fleet, where each move has its own Allow.
 */
export const InboxMoveGroupRow = memo(function InboxMoveGroupRow({
  computerLabel,
  askerLabel,
  group,
  onOpen,
}: InboxMoveGroupRowProps) {
  const { answering, respond } = useMoveGroupAnswer(group, computerLabel);
  const answer = (allow: boolean) => (event: React.MouseEvent) => {
    event.stopPropagation();
    void respond(allow);
  };
  const count = group.requests.length;
  const shown = group.requests.slice(0, MOVE_GROUP_TITLES_SHOWN);
  const heading = `${askerLabel} wants to move ${count} threads to ${computerLabel}`;
  const testId = `link-request-group-${group.deviceId}`;
  return (
    <li
      role="button"
      tabIndex={0}
      className={cn(
        ROW_ITEM_CLASS_NAME,
        "cursor-pointer px-3 pt-1.5 pb-1 hover:bg-sidebar-accent/60 focus-ring",
      )}
      data-testid={testId}
      aria-label={`${heading}. Open it.`}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <span
          aria-label="Needs you"
          className={cn(
            "mt-[5px] size-[7px] shrink-0 rounded-full",
            THREAD_STATUS_DOT_CLASSES.amber,
          )}
        />
        <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-4 font-medium text-foreground">
          {heading}
        </span>
        <span className="mt-0.5 shrink-0 font-mono text-[11px] leading-none text-amber-600 dark:text-amber-300/90">
          request
        </span>
      </div>
      <ul
        className="mt-0.5 ps-[13px] text-[11px] text-muted-foreground"
        data-testid={`${testId}-threads`}
      >
        {shown.map((request) => {
          const arrival = request.move ? formatThreadMoveArrival(request.move) : null;
          return (
            <li key={request.requestId} className="flex min-w-0 items-center gap-1">
              <MonitorUpIcon aria-hidden className="size-2.5 shrink-0" />
              <span className="min-w-0 truncate">
                {request.title}
                {arrival !== null ? ` · ${arrival}` : null}
              </span>
            </li>
          );
        })}
        {count > shown.length ? <li>and {count - shown.length} more</li> : null}
      </ul>
      <div className="flex min-w-0 items-center justify-end gap-1 ps-[13px]">
        <Button
          variant="ghost"
          size="xs"
          data-thread-selection-safe
          data-testid={`${testId}-deny`}
          className="text-muted-foreground"
          disabled={answering !== null}
          onClick={answer(false)}
        >
          Don't allow
        </Button>
        <Button
          variant="ghost"
          size="xs"
          data-thread-selection-safe
          data-testid={`${testId}-allow`}
          className="text-primary-readable"
          disabled={answering !== null}
          onClick={answer(true)}
        >
          Allow all
        </Button>
      </div>
    </li>
  );
});

export interface InboxDoneRowProps {
  thread: SidebarThreadSummary;
  projectLabel: string | null;
  doneAt: string | null;
  isActive: boolean;
  appSettingsConfirmThreadArchive: boolean;
  confirmingArchiveThreadKey: string | null;
  setConfirmingArchiveThreadKey: React.Dispatch<React.SetStateAction<string | null>>;
  confirmArchiveButtonRefs: React.RefObject<Map<string, HTMLButtonElement>>;
  navigateToThread: (threadRef: ScopedThreadRef) => void;
  handleThreadContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
  ) => Promise<void>;
  reopenThread: (threadKey: string) => void;
  attemptArchiveThread: (threadRef: ScopedThreadRef) => Promise<void>;
  /**
   * The pull request the listings found for this thread. A merged or closed
   * one is often why the thread is down here at all, so the badge stays with
   * it and keeps the reason visible.
   */
  listPullRequest: ThreadPullRequest | null;
  /** See InboxThreadRowProps.linkedPullRequests. */
  linkedPullRequests: readonly ThreadPullRequest[];
  openPrLink: (
    event: React.MouseEvent<HTMLElement>,
    pullRequest: Pick<ThreadPullRequest, "number" | "url">,
    threadRef: ScopedThreadRef,
  ) => void;
  /** How many threads its agent started that are still in its family; they wrap inside it. */
  childCount?: number | undefined;
  /** A child standing apart from its parent's family (InboxDoneRow.startedBy): the parent's title. */
  startedByTitle?: string | null | undefined;
  /** The wrapped thread the user put it under (InboxDoneRow.placedUnder): that one's title. */
  placedUnderTitle?: string | null | undefined;
  /** See ThreadHoverCardPayload.lineage. */
  lineage?: ThreadHoverCardLineage | undefined;
  /** See InboxThreadRowProps.onSwipeAction. */
  onSwipeAction?: ThreadRowSwipeHandler | undefined;
}

/**
 * A settled thread in the Done tail: one line, still readable. Flattening the
 * whole tail to one grey turns it into texture — the section header already
 * says done, so each row keeps its name and its project.
 */
export const InboxDoneRow = memo(function InboxDoneRow(props: InboxDoneRowProps) {
  const {
    thread,
    projectLabel,
    doneAt,
    isActive,
    appSettingsConfirmThreadArchive,
    confirmingArchiveThreadKey,
    setConfirmingArchiveThreadKey,
    confirmArchiveButtonRefs,
    navigateToThread,
    handleThreadContextMenu,
    reopenThread,
    attemptArchiveThread,
    listPullRequest,
    linkedPullRequests,
    openPrLink,
    childCount = 0,
    startedByTitle = null,
    placedUnderTitle = null,
    lineage,
    onSwipeAction,
  } = props;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  const threadProject = useThreadProject(thread);
  const scheduledRunLabel = useScheduledRunLabel(thread.environmentId, thread.scheduledRun);
  // Wrapped while an agent is still coming back: the row says when, since
  // that is when the thread returns to the list by itself.
  const checkBackAt = nextCheckBack(thread.checkBacks)?.scheduledFor ?? null;

  const handleClick = useCallback(() => {
    navigateToThread(threadRef);
  }, [navigateToThread, threadRef]);
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      navigateToThread(threadRef);
    },
    [navigateToThread, threadRef],
  );
  const handleContextMenu = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      void handleThreadContextMenu(threadRef, { x: event.clientX, y: event.clientY });
    },
    [handleThreadContextMenu, threadRef],
  );
  // On a touch screen, holding the row opens the same menu.
  const openTouchMenu = useCallback(
    (position: { readonly x: number; readonly y: number }) =>
      void handleThreadContextMenu(threadRef, position),
    [handleThreadContextMenu, threadRef],
  );
  const touchHold = useTouchHoldMenu<HTMLDivElement>({
    open: openTouchMenu,
    onContextMenu: handleContextMenu,
  });
  const handleReopenClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      reopenThread(threadKey);
    },
    [reopenThread, threadKey],
  );
  const stopPropagationOnPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      event.stopPropagation();
    },
    [],
  );
  const clearConfirmingArchive = useCallback(() => {
    setConfirmingArchiveThreadKey((current) => (current === threadKey ? null : current));
  }, [setConfirmingArchiveThreadKey, threadKey]);
  const handleMouseLeave = useCallback(() => {
    clearConfirmingArchive();
  }, [clearConfirmingArchive]);
  const handleBlurCapture = useCallback(
    (event: React.FocusEvent<HTMLLIElement>) => {
      const currentTarget = event.currentTarget;
      requestAnimationFrame(() => {
        if (currentTarget.contains(document.activeElement)) {
          return;
        }
        clearConfirmingArchive();
      });
    },
    [clearConfirmingArchive],
  );
  const handleConfirmArchiveRef = useCallback(
    (element: HTMLButtonElement | null) => {
      if (element) {
        confirmArchiveButtonRefs.current.set(threadKey, element);
      } else {
        confirmArchiveButtonRefs.current.delete(threadKey);
      }
    },
    [confirmArchiveButtonRefs, threadKey],
  );
  const handleConfirmArchiveClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      clearConfirmingArchive();
      void attemptArchiveThread(threadRef);
    },
    [attemptArchiveThread, clearConfirmingArchive, threadRef],
  );
  const handleStartArchiveConfirmation = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setConfirmingArchiveThreadKey(threadKey);
      requestAnimationFrame(() => {
        confirmArchiveButtonRefs.current.get(threadKey)?.focus();
      });
    },
    [confirmArchiveButtonRefs, setConfirmingArchiveThreadKey, threadKey],
  );
  const handleArchiveImmediateClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      void attemptArchiveThread(threadRef);
    },
    [attemptArchiveThread, threadRef],
  );
  const isConfirmingArchive = confirmingArchiveThreadKey === threadKey;
  const fromLabel =
    startedByTitle !== null
      ? `Started by ${startedByTitle}`
      : placedUnderTitle !== null
        ? `Under ${placedUnderTitle}`
        : null;

  return (
    <li
      className={ROW_ITEM_CLASS_NAME}
      data-thread-item
      data-inbox-done-row
      onMouseLeave={handleMouseLeave}
      onBlurCapture={handleBlurCapture}
    >
      {/* Its two buttons as swipes: right reopens it, left archives it (asking
          first when Settings says to, as the menu does). */}
      <SwipeableRow
        leading={threadRowSwipeAction(onSwipeAction, { threadKey, title: thread.title }, "reopen")}
        trailing={threadRowSwipeAction(
          onSwipeAction,
          { threadKey, title: thread.title },
          "archive",
        )}
      >
        {/* Same card the live rows carry: a wrapped thread's detail is no less
          worth a hover, and status={null} reads as its idle state. */}
        <ThreadHoverCard thread={thread} status={null} lineage={lineage}>
          <div
            role="button"
            tabIndex={0}
            data-testid={`done-row-${thread.id}`}
            data-thread-key={threadKey}
            className={cn(
              ROW_SURFACE_CLASS_NAME,
              "flex items-center gap-2 px-3 py-1.5",
              resolveRowSurfaceTone({ isActive, isSelected: false }),
            )}
            onClick={handleClick}
            onKeyDown={handleKeyDown}
            {...touchHold}
          >
            {/* The project leads the row as an icon, not a name: a one-line row
              has one thing worth reading whole, and spelling out the project
              on every row cost the title half its width to repeat what a glyph
              says at a glance. The name still lives in the hover card, and in
              the accessible label here. */}
            {projectLabel && threadProject ? (
              <span
                role="img"
                aria-label={projectLabel}
                className="inline-flex shrink-0 items-center opacity-70"
              >
                <ProjectFavicon
                  cwd={threadProject.cwd}
                  environmentId={thread.environmentId}
                  name={threadProject.name}
                  className="size-3.5 shrink-0"
                />
              </span>
            ) : null}
            {scheduledRunLabel !== null ? (
              <span
                role="img"
                aria-label={scheduledRunLabel}
                data-testid={`done-scheduled-run-${thread.id}`}
                className="inline-flex shrink-0 items-center text-muted-foreground/60"
              >
                <ScheduledRunIcon event={thread.scheduledRun?.event === true} className="size-3" />
              </span>
            ) : thread.outsideOrigin ? (
              <span
                role="img"
                aria-label={outsideOriginDescription(thread.outsideOrigin)}
                title={outsideOriginDescription(thread.outsideOrigin)}
                data-testid={`done-outside-origin-${thread.id}`}
                className="inline-flex shrink-0 items-center text-muted-foreground/60"
              >
                <OutsideOriginMark origin={thread.outsideOrigin} className="size-3" />
              </span>
            ) : null}
            {/* A child standing here apart from its parent's family: the
              arrow marks it as started by another thread, which the hover card
              names. */}
            {fromLabel !== null ? (
              <span
                role="img"
                aria-label={fromLabel}
                title={fromLabel}
                data-testid={`done-started-by-${thread.id}`}
                className="-mr-1 inline-flex shrink-0 items-center text-muted-foreground/60"
              >
                <CornerDownRightIcon className="size-3" />
              </span>
            ) : null}
            <span
              className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
              data-testid={`done-title-${thread.id}`}
            >
              {thread.title}
            </span>
            <span className={ROW_META_SLOT_CLASS_NAME}>
              {/* It had threads of its own: they wrapped inside it, and the
                fork says how many. */}
              {childCount > 0 ? (
                <span
                  role="img"
                  aria-label={`${formatChildThreadCount(childCount)} started here`}
                  data-testid={`done-children-${thread.id}`}
                  className="inline-flex shrink-0 items-center gap-[3px] font-mono text-[10px] leading-none text-muted-foreground/55"
                >
                  <GitForkIcon aria-hidden className="size-2.5" />
                  {childCount}
                </span>
              ) : null}
              <ThreadEnvironmentBadge thread={thread} />
              {/* A wrapped thread's checkout has usually moved on, so the badge
                answers from the listings rather than from a git status this
                row never subscribes to. */}
              <ThreadPullRequestBadge
                pullRequests={threadPullRequestList(listPullRequest, linkedPullRequests)}
                provider={null}
                threadRef={threadRef}
                openPrLink={openPrLink}
              />
              {/* Wrapping a thread settles the conversation, not its terminals: a
                dev server started there keeps running, and this finds it. */}
              <RowTerminalMark thread={thread} />
              {/* A thread that moved away says so instead of when it wrapped,
                and one an agent comes back to says when. */}
              <span
                data-testid={`done-time-${thread.id}`}
                className={cn(
                  "shrink-0 font-mono text-[11px] tabular-nums",
                  thread.moveStatus
                    ? "text-muted-foreground"
                    : checkBackAt !== null
                      ? WAITING_STATUS_TONE
                      : "text-muted-foreground/45",
                )}
              >
                {(thread.moveStatus && threadMoveStatusWord(thread.moveStatus)) ??
                  (checkBackAt !== null ? (
                    <RowCheckBackStatus at={checkBackAt} />
                  ) : doneAt ? (
                    <RelativeTimeLabel at={doneAt} compact />
                  ) : null)}
              </span>
              {isConfirmingArchive ? (
                <RowFloatingActions isActive={isActive} isSelected={false} alwaysVisible>
                  <button
                    ref={handleConfirmArchiveRef}
                    type="button"
                    data-thread-selection-safe
                    data-testid={`thread-archive-confirm-${thread.id}`}
                    aria-label={`Confirm archive ${thread.title}`}
                    className="relative inline-flex h-5 cursor-pointer items-center rounded-full bg-destructive/12 px-2 text-[10px] font-medium text-destructive transition-colors hover:bg-destructive/18 focus-ring"
                    onPointerDown={stopPropagationOnPointerDown}
                    onClick={handleConfirmArchiveClick}
                  >
                    Confirm
                  </button>
                </RowFloatingActions>
              ) : (
                // A done thread is settled by definition, so archive is always
                // available here -- the "running" guard the live rows needed is
                // exactly the state that keeps a thread out of this list.
                <RowFloatingActions isActive={isActive} isSelected={false}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          data-thread-selection-safe
                          data-testid={`done-reopen-${thread.id}`}
                          aria-label={`Reopen ${thread.title}`}
                          className={ROW_ACTION_BUTTON_CLASS_NAME}
                          onPointerDown={stopPropagationOnPointerDown}
                          onClick={handleReopenClick}
                        >
                          <Undo2Icon className="size-3.5" />
                        </button>
                      }
                    />
                    <TooltipPopup side="top">Reopen</TooltipPopup>
                  </Tooltip>
                  {appSettingsConfirmThreadArchive ? (
                    <button
                      type="button"
                      data-thread-selection-safe
                      data-testid={`thread-archive-${thread.id}`}
                      aria-label={`Archive ${thread.title}`}
                      className={ROW_ACTION_BUTTON_CLASS_NAME}
                      onPointerDown={stopPropagationOnPointerDown}
                      onClick={handleStartArchiveConfirmation}
                    >
                      <ArchiveIcon className="size-3.5" />
                    </button>
                  ) : (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            data-thread-selection-safe
                            data-testid={`thread-archive-${thread.id}`}
                            aria-label={`Archive ${thread.title}`}
                            className={ROW_ACTION_BUTTON_CLASS_NAME}
                            onPointerDown={stopPropagationOnPointerDown}
                            onClick={handleArchiveImmediateClick}
                          >
                            <ArchiveIcon className="size-3.5" />
                          </button>
                        }
                      />
                      <TooltipPopup side="top">Archive</TooltipPopup>
                    </Tooltip>
                  )}
                </RowFloatingActions>
              )}
            </span>
          </div>
        </ThreadHoverCard>
      </SwipeableRow>
    </li>
  );
});
