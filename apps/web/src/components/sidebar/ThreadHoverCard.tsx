import { scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import type { AwaitedWorkflowProgress } from "@threadlines/contracts";
import { leftRunningCommands } from "@threadlines/shared/awaitedBackgroundTasks";
import { formatWorkflowProgress } from "@threadlines/shared/workflowRuns";
import { humanizeWorkflowName } from "@threadlines/shared/workflowScript";
import type {
  OrchestrationAwaitedBackgroundTask,
  OrchestrationBackgroundTaskKind,
} from "@threadlines/contracts";
import {
  BotIcon,
  CircleDashedIcon,
  CloudIcon,
  CornerDownRightIcon,
  CrownIcon,
  GitBranchIcon,
  GitForkIcon,
  ListTreeIcon,
  MonitorIcon,
  TerminalIcon,
  UsersRoundIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

import { activeParticipants } from "@threadlines/shared/threadParticipants";

import { ProviderInstanceIconById } from "../chat/ProviderInstanceIcon";
import { getPickerModelName, resolveSessionProviderDetails } from "../chat/providerIconUtils";
import {
  describedAwaitedTasks,
  formatAwaitedTasks,
  formatLeftRunningCommands,
} from "../../sessionShellLogic";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { useEnvironmentProviders } from "../../hooks/useEnvironmentProviders";
import { useSettings } from "../../hooks/useSettings";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { buildRoomAgentLabels, roomAgentKey } from "../../rooms";
import { selectProjectByRef, useStore } from "../../store";
import { LEAD_MENU_SUBLABEL, projectLeadRef } from "../../leadChat";
import { useThreadTitle } from "../../hooks/useThreadTitle";
import { lendingThreadId } from "../../worktreeOrigin";
import { useGitStatus } from "../../lib/gitStatusState";
import { threadRowActivityAt } from "../../lib/threadSort";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { createThreadSelectorByRef } from "../../storeSelectors";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import type { SidebarThreadSummary } from "../../types";
import { formatChildThreadCount, type ThreadStatusPill } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { OutsideOriginMark } from "../outsideAgents/AssistantMark";
import { ScheduledRunIcon } from "../scheduled/ScheduledRunIcon";
import { useScheduledRunLabel } from "../../lib/scheduledTasksState";
import {
  PreviewCard,
  PreviewCardPopup,
  HOVER_CARD_DELAY_MS,
  PreviewCardTrigger,
  createPreviewCardHandle,
} from "../ui/previewCard";

export interface ThreadHoverCardPayload {
  thread: SidebarThreadSummary;
  status: ThreadStatusPill | null;
  /** Child threads: who started this thread, and the threads it started. */
  lineage?: ThreadHoverCardLineage | undefined;
}

export interface ThreadHoverCardLineage {
  /** The title of the thread whose agent started this one; it stays after separating. */
  readonly startedBy: string | null;
  /** The title of the thread the user put this one under. */
  readonly placedUnder?: string | null | undefined;
  /** "Threads: 3 · 1 needs you" for a parent; null for anything else. */
  readonly threads: string | null;
}

/**
 * One handle per surface, not per app. The sidebar and the chats page can be
 * mounted at once, and two roots sharing one handle is undefined behaviour --
 * so each surface creates its own through context, and every trigger inside
 * points at its surface's card. Within a surface the card never closes between
 * rows: the initial delay is paid once, then payload swaps are instant.
 */
type ThreadCardHandle = ReturnType<typeof createPreviewCardHandle<ThreadHoverCardPayload>>;
const ThreadCardHandleContext = createContext<ThreadCardHandle | null>(null);

/**
 * The surface's card, for a control inside a row that wants it out of the
 * way: a badge with a tooltip of its own has no use for a second popup over
 * it. Null outside a provider.
 */
export function useThreadHoverCardHandle(): ThreadCardHandle | null {
  return useContext(ThreadCardHandleContext);
}
import {
  HOVER_CARD_POPUP_CLASS_NAME,
  HoverCardDetailRow,
  HoverCardDetails,
  HoverCardStatusLine,
  HoverCardTitle,
} from "./hoverCard";

/**
 * The details a truncated row had to drop.
 *
 * Deck rows shorten the title and the rail keeps only a status dot, so the
 * thread's identity — which project, which branch, which machine — is exactly
 * what a hover has to restore. Everything here is derived from data the
 * sidebar already holds, except the model, which is only known once the
 * thread's shell has loaded and is otherwise reported as the provider.
 */
/**
 * A row's half of the card: a trigger carrying its thread as payload.
 *
 * One shared root lives in ThreadHoverCardProvider; while the card is open,
 * moving between rows swaps the payload without closing, so the initial delay
 * is paid once and neighbours change instantly -- the group warmth the old
 * tooltip provider gave, restored architecturally.
 */
export function ThreadHoverCard({
  thread,
  status,
  lineage,
  children,
}: ThreadHoverCardPayload & { children: ReactNode }) {
  const handle = useContext(ThreadCardHandleContext);
  // Outside a provider there is no card to point at; the row renders bare
  // rather than crashing a surface that only wanted rows.
  if (handle === null) {
    return <>{children}</>;
  }
  return (
    <PreviewCardTrigger
      handle={handle}
      delay={HOVER_CARD_DELAY_MS}
      closeDelay={120}
      payload={{ thread, status, lineage } satisfies ThreadHoverCardPayload}
      render={children as never}
    />
  );
}

const AWAITED_TASK_ICONS: Readonly<Record<OrchestrationBackgroundTaskKind, LucideIcon>> = {
  agent: BotIcon,
  workflow: WorkflowIcon,
  command: TerminalIcon,
  other: CircleDashedIcon,
};

const AWAITED_TASK_FALLBACK_NAMES: Readonly<Record<OrchestrationBackgroundTaskKind, string>> = {
  agent: "Agent",
  workflow: "Workflow",
  command: "Command",
  other: "Background task",
};

function describeAwaitedWorkflow(
  progress: AwaitedWorkflowProgress,
  description: string | undefined,
): string {
  const name = progress.name
    ? humanizeWorkflowName(progress.name)
    : (description ?? AWAITED_TASK_FALLBACK_NAMES.workflow);
  return `${name}: ${formatWorkflowProgress(progress)}`;
}

/** The card has room for a few tasks; past that, a count says the rest. */
const AWAITED_TASK_LINE_LIMIT = 4;

/** One line per background task, in the agent's own words. */
function BackgroundTaskLines({
  tasks,
}: {
  tasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask>;
}) {
  const shown = tasks.slice(0, AWAITED_TASK_LINE_LIMIT);
  const hiddenCount = tasks.length - shown.length;
  // Descriptions repeat (two runs of the same suite), so a line's key counts
  // the lines like it before it.
  const seen = new Map<string, number>();
  const lines = shown.map((task) => {
    // A workflow says how far it got: "Grok research: Verify, 6 of 8 agents".
    const name =
      task.kind === "workflow" && task.workflow !== undefined
        ? describeAwaitedWorkflow(task.workflow, task.description)
        : (task.description ?? AWAITED_TASK_FALLBACK_NAMES[task.kind]);
    const identity = `${task.kind}:${name}`;
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    return { key: `${identity}:${occurrence}`, kind: task.kind, name };
  });
  return (
    <>
      {lines.map((line) => {
        const Icon = AWAITED_TASK_ICONS[line.kind];
        return (
          <HoverCardDetailRow key={line.key} icon={<Icon className="size-3.5" aria-hidden />}>
            {line.name}
          </HoverCardDetailRow>
        );
      })}
      {hiddenCount > 0 ? (
        <HoverCardDetailRow icon={null}>{`+${hiddenCount} more`}</HoverCardDetailRow>
      ) : null}
    </>
  );
}

/**
 * The other agents in a room, by the names the chat gives them. The "Your
 * turn" list draws no room mark, so its card says it here.
 */
function RoomAgentsLine({ thread }: { thread: SidebarThreadSummary }) {
  const providersOn = useEnvironmentProviders();
  const providers = providersOn(thread.environmentId);
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const modelSelection = useStore(
    useMemo(() => createThreadSelectorByRef(threadRef), [threadRef]),
  )?.modelSelection;
  const names = useMemo(() => {
    if (modelSelection === undefined) return [];
    const labels = buildRoomAgentLabels(
      { participants: thread.participants ?? [], modelSelection },
      deriveProviderInstanceEntries(providers),
      (model, entry) => getPickerModelName(model, entry.driverKind),
    );
    return activeParticipants({ participants: thread.participants ?? [] }).flatMap(
      ({ id }) => labels?.get(roomAgentKey(id))?.name ?? [],
    );
  }, [modelSelection, providers, thread.participants]);
  if (names.length === 0) return null;
  return (
    <HoverCardDetailRow icon={<UsersRoundIcon className="size-3.5" />}>
      Room with {names.join(", ")}
    </HoverCardDetailRow>
  );
}

function ThreadHoverCardContent({ thread, status, lineage }: ThreadHoverCardPayload) {
  const nowMs = useRelativeTimeTick(60_000);
  const sortsByTurn = useSettings((s) => s.enableYourTurnSidebar);
  const projectRef = useMemo(
    () => scopeProjectRef(thread.environmentId, thread.projectId),
    [thread.environmentId, thread.projectId],
  );
  const backingProject = useStore((state) => selectProjectByRef(state, projectRef));
  // General chats are backed by a hidden project. Surfacing it here would put
  // "General Chats" in front of the user as though they had chosen it.
  const project = backingProject?.kind === "general-chat" ? undefined : backingProject;
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const loadedThread = useStore(useMemo(() => createThreadSelectorByRef(threadRef), [threadRef]));
  // Its project's lead chat: the card says what that means, as the crown can't.
  const isLead = useStore(
    (state) =>
      backingProject !== undefined && projectLeadRef(state, backingProject)?.threadId === thread.id,
  );

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isRemote = primaryEnvironmentId !== null && thread.environmentId !== primaryEnvironmentId;
  const runtimeLabel = useSavedEnvironmentRuntimeStore(
    (state) => state.byId[thread.environmentId]?.descriptor?.label ?? null,
  );
  const savedLabel = useSavedEnvironmentRegistryStore(
    (state) => state.byId[thread.environmentId]?.label ?? null,
  );
  // The machine the work runs on, named whenever we know its name -- local
  // included. "Which box is this on" is the question a hover card exists for.
  const environmentLabel = runtimeLabel ?? savedLabel ?? (isRemote ? "Remote" : null);

  const providersOn = useEnvironmentProviders();
  // The driver kind is an internal identifier ("claudeAgent"); show what the
  // model picker shows. The model itself is only known once the thread's shell
  // has loaded, so the provider is the fallback rather than the default.
  const {
    instanceId,
    driverKind: provider,
    instance: resolvedInstance,
    providerLabel,
  } = resolveSessionProviderDetails({
    session: thread.session,
    fallbackInstanceId: loadedThread?.modelSelection?.instanceId ?? null,
    providers: providersOn(thread.environmentId),
  });
  const modelLabel = loadedThread?.modelSelection?.model ?? null;
  // An extra account names itself ("Opus 5.5 · Work"): two accounts on the
  // same model are otherwise indistinguishable here.
  const primaryLabel = modelLabel ?? providerLabel;
  const accountName =
    instanceId !== null &&
    provider !== null &&
    String(instanceId) !== String(provider) &&
    resolvedInstance?.displayName &&
    resolvedInstance.displayName !== primaryLabel
      ? resolvedInstance.displayName
      : null;
  // The run's task, which the row's top line marks with a glyph alone.
  const scheduledRunLabel = useScheduledRunLabel(thread.environmentId, thread.scheduledRun);
  const activityAt = threadRowActivityAt(thread);
  // A worktree is the more specific fact when present: it implies the branch
  // and tells you the checkout is isolated.
  const worktreeName = thread.worktreePath ? thread.worktreePath.split("/").pop() : null;
  // Another thread's worktree it was put in (ThreadWorktreeOrigin): say whose.
  const worktreeLenderId = lendingThreadId(thread.worktreeOrigin);
  const worktreeLenderTitle = useThreadTitle(thread.environmentId, worktreeLenderId);
  // The row prints only a pinned branch; here there is room to answer the
  // question a branchless thread leaves open -- which ref its checkout is on.
  const gitStatus = useGitStatus({
    environmentId: thread.environmentId,
    cwd: resolveThreadWorkingCwd({
      projectCwd: backingProject?.cwd ?? null,
      worktreePath: thread.worktreePath,
      effectiveCwd: thread.effectiveCwd,
    }),
  });
  const checkoutRef = gitStatus.data?.refName ?? null;
  const branch = thread.branch ?? checkoutRef;
  // Two different facts share one row, so the row says which one it is: a
  // pinned branch belongs to the thread, a checkout ref just happens to be
  // where its working copy sits right now.
  const isCheckoutRef = thread.branch === null && checkoutRef !== null;
  // A waiting thread says what it waits on: the kinds in the status line, each
  // task under it. A wait the server did not describe stays general.
  const isWaiting = status?.label === "Waiting";
  const waitingOnThreads = status?.childThreadCount;
  const awaitedTasks =
    isWaiting && waitingOnThreads === undefined ? describedAwaitedTasks(thread.session) : null;
  const waitLabel = isWaiting
    ? `Waiting on ${
        waitingOnThreads !== undefined
          ? formatChildThreadCount(waitingOnThreads)
          : ((awaitedTasks && formatAwaitedTasks(awaitedTasks)) ?? "background tasks")
      }`
    : undefined;
  // Commands left running join the status ("Idle, 1 command still running").
  // A wait already fills that line, so there they get their own under it.
  const leftRunning = leftRunningCommands(thread.session);
  const leftRunningLabel =
    leftRunning.count > 0 ? formatLeftRunningCommands(leftRunning.count) : undefined;
  const statusLabel =
    waitLabel ?? (leftRunningLabel ? `${status?.label ?? "Idle"}, ${leftRunningLabel}` : undefined);

  return (
    <>
      <HoverCardTitle>{thread.title}</HoverCardTitle>
      <HoverCardStatusLine
        status={status}
        // A wrapped label breaks between the counts, never inside one ("1 command").
        label={statusLabel?.replace(/(\d) /g, "$1\u00a0")}
        timestamp={formatRelativeTimeLabel(activityAt, nowMs)}
      >
        {awaitedTasks ? <BackgroundTaskLines tasks={awaitedTasks} /> : null}
        {waitLabel && leftRunningLabel ? (
          <span className="text-foreground/80">{leftRunningLabel}</span>
        ) : null}
        {leftRunning.tasks.length > 0 ? <BackgroundTaskLines tasks={leftRunning.tasks} /> : null}
      </HoverCardStatusLine>
      <HoverCardDetails>
        {isLead ? (
          <HoverCardDetailRow icon={<CrownIcon className="size-3.5" />}>
            Lead chat. {LEAD_MENU_SUBLABEL}.
          </HoverCardDetailRow>
        ) : null}
        {lineage?.startedBy ? (
          <HoverCardDetailRow icon={<CornerDownRightIcon className="size-3.5" />}>
            Started by {lineage.startedBy}
          </HoverCardDetailRow>
        ) : null}
        {lineage?.placedUnder ? (
          <HoverCardDetailRow icon={<ListTreeIcon className="size-3.5" />}>
            You put it under {lineage.placedUnder}
          </HoverCardDetailRow>
        ) : null}
        {scheduledRunLabel !== null ? (
          <HoverCardDetailRow
            icon={
              <ScheduledRunIcon event={thread.scheduledRun?.event === true} className="size-3.5" />
            }
          >
            {scheduledRunLabel}
          </HoverCardDetailRow>
        ) : null}
        {thread.outsideOrigin ? (
          <HoverCardDetailRow
            icon={<OutsideOriginMark origin={thread.outsideOrigin} className="size-3.5" />}
          >
            Started by {thread.outsideOrigin.name}
          </HoverCardDetailRow>
        ) : null}
        {lineage?.threads ? (
          <HoverCardDetailRow icon={<GitForkIcon className="size-3.5" />}>
            {lineage.threads}
          </HoverCardDetailRow>
        ) : null}
        {project ? (
          <HoverCardDetailRow
            icon={
              <ProjectFavicon
                cwd={project.cwd}
                environmentId={project.environmentId}
                name={project.name}
              />
            }
          >
            {project.name}
          </HoverCardDetailRow>
        ) : null}
        {environmentLabel ? (
          <HoverCardDetailRow
            // The same pair every machine surface uses: a monitor for this
            // device, a cloud for any other machine — the row's cloud badge
            // and this line must read as the same fact.
            icon={
              isRemote ? <CloudIcon className="size-3.5" /> : <MonitorIcon className="size-3.5" />
            }
          >
            {environmentLabel}
          </HoverCardDetailRow>
        ) : null}
        {branch || worktreeName ? (
          <HoverCardDetailRow
            className="font-mono text-[11px]"
            icon={<GitBranchIcon className="size-3.5" />}
          >
            {branch ?? worktreeName}
            {/* A real space, not a margin: the annotation has to read as
                  part of the sentence to a screen reader too. */}
            {isCheckoutRef ? (
              <span className="font-sans text-muted-foreground/50">{" · checkout"}</span>
            ) : null}
            {worktreeName && branch ? (
              <span className="font-sans text-muted-foreground/50">
                {worktreeLenderId === null
                  ? " · worktree"
                  : ` · ${worktreeLenderTitle ?? "another thread"}'s worktree`}
              </span>
            ) : null}
          </HoverCardDetailRow>
        ) : null}
        {modelLabel || providerLabel ? (
          <HoverCardDetailRow
            icon={
              provider || instanceId ? (
                <ProviderInstanceIconById
                  instanceId={instanceId}
                  driverKind={provider}
                  environmentId={thread.environmentId}
                  className="size-3.5"
                />
              ) : null
            }
          >
            {modelLabel ?? providerLabel}
            {accountName ? (
              <span className="text-muted-foreground/70">{` · ${accountName}`}</span>
            ) : null}
          </HoverCardDetailRow>
        ) : null}
        {sortsByTurn ? <RoomAgentsLine thread={thread} /> : null}
      </HoverCardDetails>
    </>
  );
}

/** A surface's card: wraps its rows, owns their one shared popup. */
export function ThreadHoverCardProvider({
  side = "right",
  children,
}: {
  side?: "right" | "bottom";
  children: ReactNode;
}) {
  const [handle] = useState(() => createPreviewCardHandle<ThreadHoverCardPayload>());
  return (
    <ThreadCardHandleContext.Provider value={handle}>
      {children}
      <PreviewCard handle={handle}>
        {({ payload }: { payload: ThreadHoverCardPayload | undefined }) => (
          <PreviewCardPopup
            side={side}
            sideOffset={8}
            align="start"
            className={HOVER_CARD_POPUP_CLASS_NAME}
            data-testid="thread-hover-card"
          >
            {payload ? <ThreadHoverCardContent {...payload} /> : null}
          </PreviewCardPopup>
        )}
      </PreviewCard>
    </ThreadCardHandleContext.Provider>
  );
}
