import { hasLiveSideTurn } from "@threadlines/shared/sideTurns";
import { usageContinuation, waitsForUsage } from "@threadlines/shared/usageLimits";
import * as React from "react";
import type {
  AgentThreadStatusWord,
  ContextMenuItem,
  EnvironmentId,
  RemoteChildRequestStatus,
  FamilyRemoteChild,
  RemoteThreadFiling,
  ScopedThreadRef,
  ThreadId,
} from "@threadlines/contracts";
import type { InboxSort, SidebarProjectSortOrder } from "@threadlines/contracts/settings";
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import {
  getThreadInFlightStatus,
  getThreadSortTimestamp,
  sortThreads,
  compareFamilyChildren,
  toSortableTimestamp,
  type ThreadSortInput,
} from "../lib/threadSort";
import { keyedMemo } from "../lib/derivationMemo";
import { compareNames } from "../lib/nameSort";
import type { SidebarThreadSummary, Thread } from "../types";
import { isLatestTurnSettled, isWaitingOnBackgroundTasks } from "../sessionShellLogic";
import { startOfLocalDayMs } from "../timestampFormat";
import { nextCheckBack } from "./chat/checkBacks";
import { shortFamilyTitles } from "./familyTitles.logic";
import { isHandedBackCompletion, type StillGoingInput } from "@threadlines/shared/childThreads";
import { sortByChildOrder } from "@threadlines/shared/threadPlacement";
import {
  attentionFailureAt,
  hasUnseenCompletion as hasUnseenCompletionSince,
  hasUnseenSessionFailure as hasUnseenSessionFailureSince,
  threadLastActivityAt,
} from "@threadlines/shared/threadFiling";

export const THREAD_SELECTION_SAFE_SELECTOR = "[data-thread-item], [data-thread-selection-safe]";
export const THREAD_JUMP_HINT_SHOW_DELAY_MS = 100;
// The top sidebar rows are prewarmed into the thread-detail cache, one at a
// time while the page is idle, so opening one usually reuses a hot
// subscription. Other rows warm when the pointer rests on them.
export const SIDEBAR_THREAD_PREWARM_LIMIT = 3;
type SidebarProject = {
  id: string;
  name: string;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
};

export type ThreadTraversalDirection = "previous" | "next";

export interface ThreadStatusPill {
  label:
    | "Working"
    | "Starting"
    | "Verifying"
    | "Completed"
    | "Pending Approval"
    | "Awaiting Input"
    | "Plan Ready"
    | "Waiting"
    | "Answering"
    | "Checking back"
    | "Continues at reset"
    | "Switching accounts"
    | "Goal Blocked"
    | "Goal Budget"
    | "Goal Stopped"
    | "Checks Failed"
    | "Failed";
  colorClass: string;
  dotClass: string;
  pulse: boolean;
  /** The agent can keep working while this question is open. */
  hasPendingInput?: boolean;
  /**
   * "Waiting" on the threads its agent started rather than on its own
   * background work: how many still owe it an answer.
   */
  childThreadCount?: number;
  /** "Checking back": when the soonest check-back fires. "Continues at reset": when it continues. */
  checkBackAt?: string;
}

export const THREAD_STATUS_DOT_CLASSES = {
  amber: "bg-amber-500 dark:bg-amber-300/90",
  blue: "bg-primary-graph",
  cyan: "bg-cyan-500 dark:bg-cyan-300/90",
  emerald: "bg-emerald-500 dark:bg-emerald-300/90",
  violet: "bg-violet-500 dark:bg-violet-300/90",
  red: "bg-red-500 dark:bg-red-400/90",
} as const;

/** The text tone of statuses that start again by themselves (waiting, checking back), like their cyan dot. */
export const WAITING_STATUS_TONE = "text-cyan-600 dark:text-cyan-300/90";

export const NEEDS_USER_STATUS_TONE = "text-amber-600 dark:text-amber-300/90";

type ThreadStatusInput = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "hasBlockingUserInput"
  | "interactionMode"
  | "latestTurn"
  | "scheduledAttention"
  | "session"
  | "sideTurns"
  | "pendingChildApproval"
  | "pendingScheduleApproval"
  | "pendingSettingsChange"
  | "pendingPeerMessage"
  | "pendingSecretRequest"
  | "awaitedChildThreadCount"
  | "checkBacks"
  | "goalStatus"
  | "goalEndedByLimit"
  | "verificationStatus"
> & {
  lastVisitedAt?: string | undefined;
};

export interface ThreadJumpHintVisibilityController {
  sync: (shouldShow: boolean) => void;
  dispose: () => void;
}

export function createThreadJumpHintVisibilityController(input: {
  delayMs: number;
  onVisibilityChange: (visible: boolean) => void;
  setTimeoutFn?: typeof globalThis.setTimeout;
  clearTimeoutFn?: typeof globalThis.clearTimeout;
}): ThreadJumpHintVisibilityController {
  const setTimeoutFn = input.setTimeoutFn ?? globalThis.setTimeout;
  const clearTimeoutFn = input.clearTimeoutFn ?? globalThis.clearTimeout;
  let isVisible = false;
  let timeoutId: NodeJS.Timeout | null = null;

  const clearPendingShow = () => {
    if (timeoutId === null) {
      return;
    }
    clearTimeoutFn(timeoutId);
    timeoutId = null;
  };

  return {
    sync: (shouldShow) => {
      if (!shouldShow) {
        clearPendingShow();
        if (isVisible) {
          isVisible = false;
          input.onVisibilityChange(false);
        }
        return;
      }

      if (isVisible || timeoutId !== null) {
        return;
      }

      timeoutId = setTimeoutFn(() => {
        timeoutId = null;
        isVisible = true;
        input.onVisibilityChange(true);
      }, input.delayMs);
    },
    dispose: () => {
      clearPendingShow();
    },
  };
}

export function useThreadJumpHintVisibility(): {
  showThreadJumpHints: boolean;
  updateThreadJumpHintsVisibility: (shouldShow: boolean) => void;
} {
  const [showThreadJumpHints, setShowThreadJumpHints] = React.useState(false);
  const controllerRef = React.useRef<ThreadJumpHintVisibilityController | null>(null);

  React.useEffect(() => {
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        setShowThreadJumpHints(visible);
      },
      setTimeoutFn: window.setTimeout.bind(window),
      clearTimeoutFn: window.clearTimeout.bind(window),
    });
    controllerRef.current = controller;

    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const updateThreadJumpHintsVisibility = React.useCallback((shouldShow: boolean) => {
    controllerRef.current?.sync(shouldShow);
  }, []);

  return {
    showThreadJumpHints,
    updateThreadJumpHintsVisibility,
  };
}

export function hasUnseenCompletion(
  thread: Pick<SidebarThreadSummary, "latestTurn" | "scheduledAttention"> & {
    lastVisitedAt?: string | undefined;
  },
): boolean {
  return hasUnseenCompletionSince(thread, thread.lastVisitedAt);
}

export function shouldClearThreadSelectionOnMouseDown(target: HTMLElement | null): boolean {
  if (target === null) return true;
  return !target.closest(THREAD_SELECTION_SAFE_SELECTOR);
}

export function orderItemsByPreferredIds<TItem, TId>(input: {
  items: readonly TItem[];
  preferredIds: readonly TId[];
  getId: (item: TItem) => TId;
}): TItem[] {
  const { getId, items, preferredIds } = input;
  if (preferredIds.length === 0) {
    return [...items];
  }

  const itemsById = new Map(items.map((item) => [getId(item), item] as const));
  const preferredIdSet = new Set(preferredIds);
  const emittedPreferredIds = new Set<TId>();
  const ordered = preferredIds.flatMap((id) => {
    if (emittedPreferredIds.has(id)) {
      return [];
    }
    const item = itemsById.get(id);
    if (!item) {
      return [];
    }
    emittedPreferredIds.add(id);
    return [item];
  });
  const remaining = items.filter((item) => !preferredIdSet.has(getId(item)));
  return [...ordered, ...remaining];
}

export function getSidebarThreadIdsToPrewarm<TThreadId>(
  visibleThreadIds: readonly TThreadId[],
  limit = SIDEBAR_THREAD_PREWARM_LIMIT,
): TThreadId[] {
  return visibleThreadIds.slice(0, Math.max(0, limit));
}

/**
 * What the sidebar prewarms while the page is idle, in order: the open
 * thread's neighbours first (previous/next traversal lands there), then the
 * top rows. The open thread itself already loads as the foreground.
 */
export function getSidebarIdlePrewarmThreadIds<TThreadId>(input: {
  traversalThreadIds: readonly TThreadId[];
  activeThreadId: TThreadId | null;
  limit?: number;
}): TThreadId[] {
  const { activeThreadId, traversalThreadIds } = input;
  const neighbours =
    activeThreadId === null
      ? []
      : (["previous", "next"] as const).map((direction) =>
          resolveAdjacentThreadId({
            threadIds: traversalThreadIds,
            currentThreadId: activeThreadId,
            direction,
          }),
        );
  const ordered = [...neighbours, ...getSidebarThreadIdsToPrewarm(traversalThreadIds, input.limit)];
  return [
    ...new Set(ordered.filter((id): id is TThreadId => id !== null && id !== activeThreadId)),
  ];
}

export function resolveAdjacentThreadId<T>(input: {
  threadIds: readonly T[];
  currentThreadId: T | null;
  direction: ThreadTraversalDirection;
}): T | null {
  const { currentThreadId, direction, threadIds } = input;

  if (threadIds.length === 0) {
    return null;
  }

  if (currentThreadId === null) {
    return direction === "previous" ? (threadIds.at(-1) ?? null) : (threadIds[0] ?? null);
  }

  const currentIndex = threadIds.indexOf(currentThreadId);
  if (currentIndex === -1) {
    return null;
  }

  if (direction === "previous") {
    return currentIndex > 0 ? (threadIds[currentIndex - 1] ?? null) : null;
  }

  return currentIndex < threadIds.length - 1 ? (threadIds[currentIndex + 1] ?? null) : null;
}

export function isContextMenuPointerDown(input: {
  button: number;
  ctrlKey: boolean;
  isMac: boolean;
}): boolean {
  if (input.button === 2) return true;
  return input.isMac && input.button === 0 && input.ctrlKey;
}

const PENDING_APPROVAL_PILL: ThreadStatusPill = Object.freeze({
  label: "Pending Approval",
  colorClass: NEEDS_USER_STATUS_TONE,
  dotClass: THREAD_STATUS_DOT_CLASSES.amber,
  pulse: false,
});

const AWAITING_INPUT_PILL: ThreadStatusPill = Object.freeze({
  label: "Awaiting Input",
  colorClass: NEEDS_USER_STATUS_TONE,
  dotClass: THREAD_STATUS_DOT_CLASSES.amber,
  pulse: false,
});

export const WORKING_PILL: ThreadStatusPill = Object.freeze({
  label: "Working",
  colorClass: "text-primary-readable",
  dotClass: THREAD_STATUS_DOT_CLASSES.blue,
  pulse: true,
});

const STARTING_PILL: ThreadStatusPill = Object.freeze({
  label: "Starting",
  colorClass: "text-primary-readable",
  dotClass: THREAD_STATUS_DOT_CLASSES.blue,
  pulse: true,
});

const ANSWERING_PILL: ThreadStatusPill = Object.freeze({
  label: "Answering",
  colorClass: "text-primary-readable",
  dotClass: THREAD_STATUS_DOT_CLASSES.blue,
  pulse: true,
});

const VERIFYING_PILL: ThreadStatusPill = Object.freeze({
  label: "Verifying",
  colorClass: WAITING_STATUS_TONE,
  dotClass: THREAD_STATUS_DOT_CLASSES.cyan,
  pulse: true,
});

const FAILED_PILL: ThreadStatusPill = Object.freeze({
  label: "Failed",
  colorClass: "text-red-600 dark:text-red-400/90",
  dotClass: THREAD_STATUS_DOT_CLASSES.red,
  pulse: false,
});

const CHECKS_FAILED_PILL: ThreadStatusPill = Object.freeze({
  label: "Checks Failed",
  colorClass: FAILED_PILL.colorClass,
  dotClass: THREAD_STATUS_DOT_CLASSES.red,
  pulse: false,
});

const PLAN_READY_PILL: ThreadStatusPill = Object.freeze({
  label: "Plan Ready",
  colorClass: "text-violet-600 dark:text-violet-300/90",
  dotClass: THREAD_STATUS_DOT_CLASSES.violet,
  pulse: false,
});

const WAITING_PILL: ThreadStatusPill = Object.freeze({
  label: "Waiting",
  colorClass: WAITING_STATUS_TONE,
  dotClass: THREAD_STATUS_DOT_CLASSES.cyan,
  pulse: true,
});

export const COMPLETED_PILL: ThreadStatusPill = Object.freeze({
  label: "Completed",
  colorClass: "text-emerald-600 dark:text-emerald-300/90",
  dotClass: THREAD_STATUS_DOT_CLASSES.emerald,
  pulse: false,
});

export function resolveThreadStatusPill(input: {
  thread: ThreadStatusInput;
  lastVisitedAt?: string | undefined;
}): ThreadStatusPill | null {
  const { thread } = input;

  // Threads its agent asked to start, scheduled tasks it asked to create or
  // change, settings it asked to change and keys it asked for wait for the
  // user's yes like any other approval: blocking, and never wrapped away.
  if (
    thread.hasPendingApprovals ||
    thread.pendingChildApproval === true ||
    thread.pendingScheduleApproval === true ||
    thread.pendingSettingsChange === true ||
    thread.pendingPeerMessage === true ||
    thread.pendingSecretRequest === true
  ) {
    return PENDING_APPROVAL_PILL;
  }

  // A question that pauses the agent needs the user right away. One it asked
  // in passing (it keeps working) needs them once the work below stops.
  if (thread.hasBlockingUserInput ?? thread.hasPendingUserInput) {
    return AWAITING_INPUT_PILL;
  }

  const inFlightStatus = getThreadInFlightStatus(thread);

  if (inFlightStatus === "working") {
    return WORKING_PILL;
  }

  if (inFlightStatus === "starting") {
    return STARTING_PILL;
  }

  // In a room, an agent answering on the side while the others are idle.
  if (hasLiveSideTurn(thread)) {
    return ANSWERING_PILL;
  }

  // A project verification script is running in the background.
  if (thread.verificationStatus === "running") {
    return VERIFYING_PILL;
  }

  // Once work stops, the open question takes the status slot.
  if (thread.hasPendingUserInput) {
    return AWAITING_INPUT_PILL;
  }

  // An automatic switch runs on the next sweep. Only a reset wait has a countdown.
  const continuation = usageContinuation(thread.session);
  if (continuation !== null) {
    const switching = continuation.accountSwitch !== undefined;
    return {
      label: switching ? "Switching accounts" : "Continues at reset",
      colorClass: WAITING_STATUS_TONE,
      dotClass: THREAD_STATUS_DOT_CLASSES.cyan,
      pulse: false,
      ...(switching ? {} : { checkBackAt: continuation.at }),
    };
  }

  // An account switch waits for the work the thread's agent waits on, and then
  // carries the thread on. Work left running for good, like a dev server, may
  // never let it go, so that thread still reads as failed.
  if (
    thread.session?.lastErrorUsageLimit?.switchAfterWork === true &&
    isWaitingOnBackgroundTasks(thread.latestTurn, thread.session)
  ) {
    return WAITING_PILL;
  }

  // A late verification failure on the earlier turn outranks a saved session failure.
  const newCheckFailure =
    thread.verificationStatus === "failed" &&
    thread.scheduledAttention &&
    !thread.scheduledAttention.retainedFailedCheckId;
  if (
    attentionFailureAt(thread) !== null &&
    (!newCheckFailure || thread.session?.status === "error")
  ) {
    // Failed threads previously showed nothing -- indistinguishable from
    // healthy idle ones, which is the worst place for a failure to hide.
    return FAILED_PILL;
  }

  if (thread.verificationStatus === "failed") {
    return CHECKS_FAILED_PILL;
  }

  if (thread.goalStatus === "blocked") {
    return {
      label: "Goal Blocked",
      colorClass: "text-red-600 dark:text-red-400/90",
      dotClass: THREAD_STATUS_DOT_CLASSES.red,
      pulse: false,
    };
  }

  if (thread.goalStatus === "budgetLimited") {
    return {
      label: "Goal Budget",
      colorClass: "text-amber-600 dark:text-amber-300/90",
      dotClass: THREAD_STATUS_DOT_CLASSES.amber,
      pulse: false,
    };
  }

  // Its own limit ended the goal unmet, so its last turn isn't a completion.
  if (thread.goalEndedByLimit === true) {
    return {
      label: "Goal Stopped",
      colorClass: "text-amber-600 dark:text-amber-300/90",
      dotClass: THREAD_STATUS_DOT_CLASSES.amber,
      pulse: false,
    };
  }

  const hasPlanReadyPrompt =
    !thread.hasPendingUserInput &&
    thread.interactionMode === "plan" &&
    isLatestTurnSettled(thread.latestTurn, thread.session) &&
    thread.hasActionableProposedPlan;
  if (hasPlanReadyPrompt) {
    return PLAN_READY_PILL;
  }

  // Settled turn with provider tasks still running: the provider will start
  // the thread back up on its own when they finish.
  if (isWaitingOnBackgroundTasks(thread.latestTurn, thread.session)) {
    return WAITING_PILL;
  }

  // Its own turn is over and the threads its agent started still owe it
  // answers: each one that comes back starts it up again on its own.
  const awaitedChildThreads = thread.awaitedChildThreadCount ?? 0;
  if (awaitedChildThreads > 0 && isLatestTurnSettled(thread.latestTurn, thread.session)) {
    return {
      label: "Waiting",
      colorClass: WAITING_STATUS_TONE,
      dotClass: THREAD_STATUS_DOT_CLASSES.cyan,
      pulse: true,
      childThreadCount: awaitedChildThreads,
    };
  }

  if (hasUnseenCompletionSince(thread, input.lastVisitedAt ?? thread.lastVisitedAt)) {
    return COMPLETED_PILL;
  }

  // Settled, and an agent set itself to come back: the row says when, not
  // when it was last at work.
  const checkBack = nextCheckBack(thread.checkBacks);
  if (checkBack !== null && isLatestTurnSettled(thread.latestTurn, thread.session)) {
    return {
      label: "Checking back",
      colorClass: WAITING_STATUS_TONE,
      dotClass: THREAD_STATUS_DOT_CLASSES.cyan,
      pulse: false,
      checkBackAt: checkBack.scheduledFor,
    };
  }

  return null;
}

/** True when the thread's status calls for the user's attention. */
export function isNeedsUserStatus(status: ThreadStatusPill | null): boolean {
  return (
    status?.label === "Failed" || status?.label === "Checks Failed" || isWaitingOnUserStatus(status)
  );
}

/**
 * Whether opening the thread now shows the user something new: an answer or a
 * failure they haven't seen since `seenAt`, or an approval or question waiting
 * on them (a failure already seen is not news). The
 * chat then opens at the end, not where it was left (threadScrollMemory),
 * since opening it marks it seen.
 */
export function threadHasNewsForUser(
  thread: ThreadStatusInput,
  seenAt: string | null | undefined,
): boolean {
  return (
    thread.hasPendingUserInput ||
    hasUnseenCompletionSince(thread, seenAt) ||
    hasUnseenSessionFailureSince(thread, seenAt) ||
    isWaitingOnUserStatus(
      resolveThreadStatusPill({ thread: { ...thread, lastVisitedAt: undefined } }),
    )
  );
}

/** Short status labels for the inbox. */
const INBOX_STATUS_WORDS: Partial<Record<ThreadStatusPill["label"], string>> = {
  "Pending Approval": "approval",
  "Awaiting Input": "input",
  "Goal Blocked": "blocked",
  "Goal Budget": "budget",
  "Goal Stopped": "goal stopped",
  "Switching accounts": "switching",
  "Checks Failed": "checks failed",
  Failed: "failed",
};

export function inboxStatusWord(status: ThreadStatusPill | null): string | null {
  return status === null ? null : (INBOX_STATUS_WORDS[status.label] ?? null);
}

/** Where a list learns when each thread was last seen: the ui state store's two maps. */
export interface ThreadSeenSources {
  readonly seenThreadOverlays: Readonly<Record<string, { readonly at: string }>>;
  readonly threadSeedVisitedAtById: Readonly<Record<string, string>>;
  /** Computers this app has lost (`useUnreachableComputers`). */
  readonly unreachableComputers?: ReadonlySet<string> | undefined;
  /** Chats whose agent waits for the user to let it read other chats (chatReads.ts). */
  readonly chatReadAskers?: ReadonlySet<string> | undefined;
}

type SeenThreadInput = ThreadStatusInput & {
  readonly environmentId?: string | undefined;
  readonly lastSeenAt?: string | null | undefined;
};

/** Whether what this app last heard from the thread is old: its computer is out of reach. */
function isOutOfReach(thread: SeenThreadInput, sources: ThreadSeenSources): boolean {
  return (
    thread.environmentId !== undefined &&
    sources.unreachableComputers?.has(thread.environmentId) === true
  );
}

/**
 * A thread's activity and when the user last saw it. A finished turn reads
 * as new until it has been seen on this device or another. On a computer this
 * app has lost, work it last saw going is not known to be: it reads as
 * nothing, or as the question it had open.
 */
export function resolveSeenThreadStatus(
  thread: SeenThreadInput,
  threadKey: string,
  sources: ThreadSeenSources,
): { readonly lastVisitedAt: string | undefined; readonly status: ThreadStatusPill | null } {
  const lastVisitedAt = mergeThreadLastSeenAt({
    overlayAt: sources.seenThreadOverlays[threadKey]?.at,
    serverLastSeenAt: thread.lastSeenAt,
    seedAt: sources.threadSeedVisitedAtById[threadKey],
  });
  const status = resolveThreadStatusPill({ thread, lastVisitedAt });
  // Kept by the computers that hold the chats, so the thread itself doesn't say it.
  if (sources.chatReadAskers?.has(threadKey) === true && !isWaitingOnUserStatus(status)) {
    return { lastVisitedAt, status: PENDING_APPROVAL_PILL };
  }
  if (status !== null && IN_FLIGHT.has(status.label) && isOutOfReach(thread, sources)) {
    return { lastVisitedAt, status: thread.hasPendingUserInput ? AWAITING_INPUT_PILL : null };
  }
  return { lastVisitedAt, status };
}

/** Flag an open question without replacing the activity, its clock or the room agent. */
export function resolveInboxThreadStatus(
  thread: SeenThreadInput,
  threadKey: string,
  sources: ThreadSeenSources,
) {
  const seen = resolveSeenThreadStatus(thread, threadKey, sources);
  if (!thread.hasPendingUserInput || !seen.status || !IN_FLIGHT.has(seen.status.label)) return seen;
  return {
    ...seen,
    status: { ...seen.status, hasPendingInput: true, dotClass: AWAITING_INPUT_PILL.dotClass },
  };
}

interface SeenInboxThread {
  readonly thread: SidebarThreadSummary;
  readonly threadKey: string;
  readonly status: ThreadStatusPill | null;
  readonly lastVisitedAt: string | undefined;
  /** See `InboxFamilyStatus.outOfReach`. */
  readonly outOfReach: boolean;
}

const seenThreads = new WeakMap<
  SidebarThreadSummary,
  {
    visit: string | undefined;
    seed: string | undefined;
    asksToRead: boolean;
    entry: SeenInboxThread;
  }
>();

// Visiting a thread replaces the overlay map for the entire sidebar.
// The rail, general chats and inbox can still share every other status.
export function seenInboxThread(
  thread: SidebarThreadSummary,
  sources: ThreadSeenSources,
): SeenInboxThread {
  const threadKey = inboxThreadKey(thread);
  const visit = sources.seenThreadOverlays[threadKey]?.at;
  const seed = sources.threadSeedVisitedAtById[threadKey];
  const outOfReach = isOutOfReach(thread, sources);
  const asksToRead = sources.chatReadAskers?.has(threadKey) === true;
  const cached = seenThreads.get(thread);
  if (
    cached &&
    cached.visit === visit &&
    cached.seed === seed &&
    cached.asksToRead === asksToRead &&
    cached.entry.outOfReach === outOfReach
  )
    return cached.entry;
  const { lastVisitedAt, status } = resolveInboxThreadStatus(thread, threadKey, sources);
  const entry = { thread, threadKey, lastVisitedAt, status, outOfReach };
  seenThreads.set(thread, { visit, seed, asksToRead, entry });
  return entry;
}

export function getProjectSortTimestamp(
  project: SidebarProject,
  projectThreads: readonly ThreadSortInput[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (projectThreads.length > 0) {
    return projectThreads.reduce(
      (latest, thread) => Math.max(latest, getThreadSortTimestamp(thread, sortOrder)),
      Number.NEGATIVE_INFINITY,
    );
  }

  if (sortOrder === "created_at") {
    return toSortableTimestamp(project.createdAt) ?? Number.NEGATIVE_INFINITY;
  }
  return toSortableTimestamp(project.updatedAt ?? project.createdAt) ?? Number.NEGATIVE_INFINITY;
}

export function sortProjectsForSidebar<
  TProject extends SidebarProject,
  TThread extends Pick<Thread, "projectId" | "createdAt" | "updatedAt"> & ThreadSortInput,
>(
  projects: readonly TProject[],
  threads: readonly TThread[],
  sortOrder: SidebarProjectSortOrder,
): TProject[] {
  if (sortOrder === "manual") {
    return [...projects];
  }

  const timestamps = latestThreadTimestamps(threads, sortOrder, (thread) => thread.projectId);
  return sortByActivity(projects, timestamps, sortOrder, (project) => project.id);
}

function latestThreadTimestamps<T extends ThreadSortInput>(
  threads: readonly T[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
  projectKey: (thread: T) => string | null,
) {
  const timestamps = new Map<string, number>();
  for (const thread of threads) {
    const key = projectKey(thread);
    if (key === null) continue;
    const timestamp = getThreadSortTimestamp(thread, sortOrder);
    timestamps.set(key, Math.max(timestamps.get(key) ?? Number.NEGATIVE_INFINITY, timestamp));
  }
  return timestamps;
}

function sortByActivity<T extends SidebarProject>(
  projects: readonly T[],
  timestamps: ReadonlyMap<string, number>,
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
  projectKey: (project: T) => string,
): T[] {
  return projects
    .map((project) => {
      const key = projectKey(project);
      const timestamp = timestamps.get(key) ?? getProjectSortTimestamp(project, [], sortOrder);
      return { project, key, timestamp };
    })
    .sort((left, right) => {
      if (right.timestamp !== left.timestamp) return right.timestamp > left.timestamp ? 1 : -1;
      return (
        left.project.name.localeCompare(right.project.name) || left.key.localeCompare(right.key)
      );
    })
    .map(({ project }) => project);
}

type ScopedSortThread = ThreadSortInput & {
  environmentId: string;
  projectId: string;
  archivedAt: string | null;
};

// The project pickers read the same immutable list several times per store
// update. Share the scan without copying thread summaries into scoped rows.
const scopedThreadTimestamps = keyedMemo(
  (threads: readonly ScopedSortThread[], sortOrder: Exclude<SidebarProjectSortOrder, "manual">) =>
    latestThreadTimestamps(threads, sortOrder, (thread) =>
      thread.archivedAt === null ? `${thread.environmentId}:${thread.projectId}` : null,
    ),
);

export function sortScopedProjectsByActivity<
  TProject extends SidebarProject & { environmentId: string },
>(
  projects: readonly TProject[],
  threads: readonly ScopedSortThread[],
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): TProject[] {
  if (projects.length < 2) return [...projects];
  return sortByActivity(
    projects,
    scopedThreadTimestamps(threads, sortOrder),
    sortOrder,
    (project) => `${project.environmentId}:${project.id}`,
  );
}

// ── Inbox lifecycle ──────────────────────────────────────────────────
//
// The sidebar is an inbox: one live list, a Done tail. "Done" is a client-side
// overlay in v1 -- an override the user sets, resolved against the thread's
// actual state. The rules below owe their shape to studying how the settle
// lifecycle goes wrong: the invariant that matters is that no override may
// hide work that is moving or blocked on the user.

/**
 * A queued turn start counts as pending work for at most this long.
 *
 * Between sending a message and a session adopting it, the work is invisible
 * to every status check: no turn, no running session. Without a bound, a
 * thread whose start failed would be permanently un-doneable; without the
 * guard, marking Done in that gap would hide a message that is about to run.
 */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;

type InboxLifecycleInput = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "interactionMode"
  | "session"
  | "latestUserMessageAt"
  | "latestTurn"
  | "scheduledAttention"
  | "pendingChildApproval"
  | "pendingScheduleApproval"
  | "pendingSettingsChange"
  | "pendingPeerMessage"
  | "pendingSecretRequest"
  | "awaitedChildThreadCount"
  | "handedBackTurnId"
  | "queuedFollowUpCount"
  | "checkBacks"
  | "verificationStatus"
> & {
  lastVisitedAt?: string | undefined;
};

/**
 * A user message no turn has picked up yet: strictly newer than every
 * timestamp on the latest turn, and within the adoption grace window. Bounded
 * on both sides because message timestamps originate on whichever device sent
 * them -- a clock ahead of this one would otherwise hold the queued state for
 * the whole skew.
 */
export function hasQueuedTurnStart(
  thread: InboxLifecycleInput,
  options: { readonly now: string },
): boolean {
  if (thread.latestUserMessageAt == null) return false;
  // A failed start is already visible as the Failed pill; holding the queued
  // state too would make the thread un-doneable while it screams red.
  if (thread.session?.status === "error") return false;
  const messageAt = Date.parse(thread.latestUserMessageAt);
  if (Number.isNaN(messageAt)) return false;
  const nowMs = Date.parse(options.now);
  if (Number.isNaN(nowMs)) return false;
  if (Math.abs(nowMs - messageAt) > QUEUED_TURN_START_GRACE_MS) return false;
  const turn = thread.latestTurn;
  if (turn === null) return true;
  return [turn.requestedAt, turn.startedAt, turn.completedAt].every(
    (candidate) => candidate == null || Date.parse(candidate) < messageAt,
  );
}

/**
 * Whether Done is allowed right now. Work that is moving, blocked on the
 * user, waiting in the background, unread, or queued cannot be waved away:
 * hiding a pending approval defeats the approval, and hiding an unread
 * completion or background wakeup hides where its result will land.
 * A failed thread CAN be marked done after it has been inspected -- that is
 * "I saw it, I'm done with it" rather than an accidental dismissal.
 *
 * Waiting on the threads its agent started holds it like any other wait:
 * their answers start it up again, so it isn't finished until they report
 * back. A check-back does not: the agent's turn is over, and wrapping never
 * cancels it. When it fires, that new work outranks the old
 * word and brings the thread back by itself, like a snoozed email. (A usage
 * reset still holds: that work was cut off, not finished.)
 */
export function canMarkThreadDone(
  thread: InboxLifecycleInput,
  options: {
    readonly now: string;
    /**
     * A child thread whose latest finished work went back to its parent: the
     * parent's agent read that completion, so it needs no visit.
     */
    readonly handedBackCompletionSeen?: boolean;
    readonly lastVisitedAt?: string | undefined;
  },
): boolean {
  // The same status resolution the row uses, so "can't be marked done" and
  // "shows a status that deserves attention" can never drift apart.
  const lastVisitedAt = options.lastVisitedAt ?? thread.lastVisitedAt;
  const status = resolveThreadStatusPill({ thread, lastVisitedAt });
  if (status !== null && status.label !== "Checking back") {
    const handedBack = status.label === "Completed" && options.handedBackCompletionSeen === true;
    if (!handedBack) {
      if (status.label !== "Failed" && status.label !== "Checks Failed") return false;
      // Failed persists as a diagnostic status after a visit, unlike Completed,
      // so compare its session timestamp explicitly before allowing dismissal.
      if (status.label === "Failed" && hasUnseenSessionFailureSince(thread, lastVisitedAt))
        return false;
      if (status.label === "Checks Failed" && hasUnseenCompletionSince(thread, lastVisitedAt))
        return false;
    }
  }
  if (hasQueuedTurnStart(thread, options)) return false;
  // A message waiting behind the last turn (the user's, or one another
  // thread's agent sent) is work about to run, whoever wrote it.
  if ((thread.queuedFollowUpCount ?? 0) > 0) return false;
  return true;
}

/**
 * The user's explicit word on a thread's lifecycle, stamped when given.
 * "active" exists so a reopened thread stays reopened once auto-done rules
 * arrive; today it simply reads as not-done.
 */
export interface ThreadDoneOverride {
  readonly state: "done" | "active";
  readonly at: string;
}

/**
 * One answer from two sources: the thread's server-held word (shared by every
 * device) and this device's unconfirmed local write. Freshest stamp wins, and
 * the server wins ties -- a landed write carries the same stamp it was sent
 * with, so a tie is the same word twice, not a conflict.
 */
export function mergeThreadDoneOverride(
  overlay: ThreadDoneOverride | null | undefined,
  server: ThreadDoneOverride | null | undefined,
): ThreadDoneOverride | null {
  const overlayAt = overlay ? toSortableTimestamp(overlay.at) : null;
  const serverAt = server ? toSortableTimestamp(server.at) : null;
  if (overlay == null || overlayAt === null)
    return server != null && serverAt !== null ? server : null;
  if (server == null || serverAt === null) return overlay;
  return overlayAt > serverAt ? overlay : server;
}

/**
 * When the user last saw a thread. A pending local write speaks first, then
 * the server's value, then this device's seed for threads the server has
 * never recorded a visit for.
 */
export function mergeThreadLastSeenAt(input: {
  readonly overlayAt?: string | undefined;
  readonly serverLastSeenAt?: string | null | undefined;
  readonly seedAt?: string | undefined;
}): string | undefined {
  return resolveThreadSeenAt(input.overlayAt, input.serverLastSeenAt) ?? input.seedAt ?? undefined;
}

/**
 * When the user surely saw a thread: a visit this device has sent, else the
 * server's stamp. Without the seed, which is this device's guess for threads
 * the server never recorded a visit for, made again on every load: it keeps
 * a fresh load from calling everything unread, but is no proof of a visit.
 */
export function resolveThreadSeenAt(
  overlayAt: string | undefined,
  serverLastSeenAt: string | null | undefined,
): string | undefined {
  return overlayAt ?? serverLastSeenAt ?? undefined;
}

/**
 * The user's word on a thread while it still stands: one older than the
 * thread's last activity is stale, since new work outranks an old word.
 */
export function freshThreadDoneOverride(
  thread: DoneSortInput,
  override: ThreadDoneOverride | null | undefined,
): ThreadDoneOverride | null {
  if (override == null) return null;
  return Date.parse(threadLastActivityAt(thread)) > Date.parse(override.at) ? null : override;
}

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * How long a thread sits idle before it files itself under Done.
 *
 * Without this the live list is every thread ever opened: one-off questions
 * from three weeks ago standing shoulder to shoulder with this morning's
 * work, which is the sidebar this design exists to replace. Two days keeps
 * yesterday's threads at hand and lets the weekend clear the desk.
 */
export const INBOX_AUTO_DONE_AFTER_DAYS = 2;

/**
 * Where a thread lives. Resolution order, each layer outranking the next:
 *
 * 1. Blockers. Moving, queued or blocked-on-you work is live, whatever anyone
 *    said.
 * 2. The user's override -- but only while it is FRESHER than the thread's
 *    last activity. New work outranks an old word in both directions: a done
 *    thread that starts again pulls itself back without being un-marked, and
 *    a reopened thread that goes quiet again is allowed to re-file itself.
 * 3. A pin. It is "keep this at hand", the one placement the user made by
 *    hand, so none of the automatic rules below may file it; only the user's
 *    own word above can. Unpinning hands it back to them.
 * 4. A finished child thread (the "wrap up finished child threads" setting):
 *    one still part of its parent's family files itself
 *    once its latest work went back to the parent -- the parent's agent read
 *    that answer, so it needs no visit -- or once the parent itself is
 *    wrapped, since the user is finished with that work. Only the exact
 *    completion handed back skips the unread rule; later work does not.
 * 5. A merged or closed pull request. The branch landing is a stronger signal
 *    than idleness, so it files the thread at once rather than waiting out the
 *    timer. Unread work still stays out, and a moving thread was already
 *    excluded above.
 * 6. Auto-done on idle, unless the thread holds a completion the user has not
 *    seen. Unread work is the inbox's reason to exist; filing it unread would
 *    be the sidebar reading your mail for you.
 */
export function isThreadDone(
  thread: InboxLifecycleInput &
    DoneSortInput &
    Pick<SidebarThreadSummary, "pinnedAt"> & { readonly lastVisitedAt?: string | undefined },
  override: ThreadDoneOverride | null | undefined,
  options: {
    readonly now: string;
    readonly autoDoneAfterDays?: number | null;
    /**
     * When the thread's pull request merged or closed. The landing files the
     * thread once: a message sent after it, or a "keep active" given after it,
     * is the user's word that the thread is still in use.
     */
    readonly pullRequestSettledAt?: string | null;
    /**
     * Set for a thread in its parent's family while "wrap up finished child
     * threads" is on: whether that parent is wrapped. Absent: rule 4 is off.
     */
    readonly childWrapUp?: { readonly parentDone: boolean } | null;
    /**
     * Its project's lead chat: kept like a pinned
     * thread, so no idle or pull request rule files it away.
     */
    readonly lead?: boolean;
    readonly lastVisitedAt?: string | undefined;
  },
): boolean {
  const childWrapUp = options.childWrapUp ?? null;
  const handedBackCompletionSeen =
    childWrapUp !== null &&
    isHandedBackCompletion({
      handedBackTurnId: thread.handedBackTurnId ?? null,
      latestTurn: thread.latestTurn,
      scheduledAttention: thread.scheduledAttention,
    });
  return fileByFacts(
    {
      held: () =>
        !canMarkThreadDone(thread, {
          now: options.now,
          handedBackCompletionSeen,
          lastVisitedAt: options.lastVisitedAt,
        }),
      freshOverride: () => freshThreadDoneOverride(thread, override),
      pinned: thread.pinnedAt !== null || options.lead === true,
      childFinished: childWrapUp !== null && (handedBackCompletionSeen || childWrapUp.parentDone),
      filedByPullRequest: () =>
        isFiledByPullRequest(thread, override, options.pullRequestSettledAt),
      unseenCompletion: () =>
        hasUnseenCompletionSince(thread, options.lastVisitedAt ?? thread.lastVisitedAt),
      lastActivityAt: () => resolveDoneTimestamp(thread, null),
    },
    options,
  );
}

/**
 * What the wrap-up rules weigh ({@link isThreadDone}), however a thread's
 * facts were found: from its summary for a thread this app has, or from what
 * its computer says for a child this app can't see ({@link isRemoteChildDone}).
 * Costlier facts are read only when their rule is reached.
 */
interface FilingFacts {
  /** Rule 1: moving, blocked on the user, queued, or unread work it can't be filed with. */
  readonly held: () => boolean;
  /** Rule 2: the user's word, while it is fresher than the thread's last activity. */
  readonly freshOverride: () => ThreadDoneOverride | null;
  /** Rule 3. */
  readonly pinned: boolean;
  /** Rule 4: a child whose work for its parent is over (its answer went back, or the parent wrapped). */
  readonly childFinished: boolean;
  /** Rule 5: its pull request landed, and the user hasn't spoken since. */
  readonly filedByPullRequest: () => boolean;
  readonly unseenCompletion: () => boolean;
  /** Rule 6's clock. */
  readonly lastActivityAt: () => string | null;
}

function fileByFacts(
  facts: FilingFacts,
  options: { readonly now: string; readonly autoDoneAfterDays?: number | null },
): boolean {
  if (facts.held()) return false;
  const freshOverride = facts.freshOverride();
  if (freshOverride !== null) {
    return freshOverride.state === "done";
  }
  if (facts.pinned) return false;
  if (facts.childFinished) return true;
  if (facts.filedByPullRequest() && !facts.unseenCompletion()) return true;
  if (options.autoDoneAfterDays == null) return false;
  if (facts.unseenCompletion()) return false;
  const lastActivityAt = facts.lastActivityAt();
  if (lastActivityAt === null) return false;
  return Date.parse(lastActivityAt) < Date.parse(options.now) - options.autoDoneAfterDays * DAY_MS;
}

/**
 * The same rules for a child on a computer this app can't see, read from
 * what that computer says (`RemoteThreadFiling`), so it files here as it
 * does there: moving, blocked on the user or waiting holds it, and so does a
 * failure the user hasn't opened, or a finished turn that didn't go back to
 * the parent; then the user's word (given there, or here and sent on), a pin
 * there, its answer having reached the parent, and sitting idle. Waiting to
 * start again (a usage reset, a queued message) holds it too; a check-back
 * doesn't, as it doesn't here (`canMarkThreadDone`).
 * A Wrap up given here also marks it seen there (`peer.thread.wrap`), the
 * visit a child here gets before it can be wrapped, so until that computer
 * has it (`unsentWordHere`) it outranks what is unread there. Archived or
 * deleted there, it is done. A link this computer no
 * longer has to that one (`linked` false) means nothing more will come of
 * it, so only the user's word decides.
 */
export function isRemoteChildDone(input: {
  readonly phase: AgentThreadStatusWord;
  readonly filing: RemoteThreadFiling;
  /** The freshest of the word given here and the one given there. */
  readonly override: ThreadDoneOverride | null;
  /** That word was given here and that computer doesn't have it yet. */
  readonly unsentWordHere: boolean;
  readonly linked: boolean;
  readonly now: string;
  readonly wrapUpOnFinish: boolean;
  readonly autoDoneAfterDays: number | null;
}): boolean {
  const { filing } = input;
  if (filing.archived) return true;
  if (!input.linked) return input.override?.state === "done";
  const handedBackSeen = input.wrapUpOnFinish && filing.handedBackAt !== null;
  const freshOverride = () => {
    const override = input.override;
    if (override === null) return null;
    return Date.parse(filing.lastActivityAt) > Date.parse(override.at) ? null : override;
  };
  // A failure holds it until seen, handed back or not; a finished turn only
  // when its answer didn't go back.
  const unseenHolds = filing.unseen && (input.phase === "failed" || !handedBackSeen);
  return fileByFacts(
    {
      held: () =>
        isRemoteChildHeld(input.phase, filing) ||
        (unseenHolds && !(input.unsentWordHere && freshOverride()?.state === "done")),
      freshOverride,
      pinned: filing.pinned,
      childFinished: handedBackSeen,
      filedByPullRequest: () => false,
      unseenCompletion: () => filing.unseen,
      lastActivityAt: () => filing.lastActivityAt,
    },
    { now: input.now, autoDoneAfterDays: input.autoDoneAfterDays },
  );
}

/** A child's status words that keep it in front of the user, whatever was said. */
const REMOTE_HELD_PHASES: ReadonlySet<string> = new Set(["working", "needs the user", "waiting"]);

/** Moving, blocked on the user, or bound to start again: no word files it away. */
function isRemoteChildHeld(phase: string, filing: RemoteThreadFiling | undefined): boolean {
  return REMOTE_HELD_PHASES.has(phase) || filing?.waiting === true;
}

/**
 * Whether a landed pull request is the last word on the thread. The user's own
 * later moves outrank it: a message sent after the landing, or an explicit
 * "keep active" given after it, even one that later activity has made stale
 * for the override rule above.
 */
function isFiledByPullRequest(
  thread: DoneSortInput,
  override: ThreadDoneOverride | null | undefined,
  settledAt: string | null | undefined,
): boolean {
  if (settledAt == null) return false;
  const settledMs = Date.parse(settledAt);
  if (Number.isNaN(settledMs)) return false;
  if (override?.state === "active" && Date.parse(override.at) >= settledMs) return false;
  const userSpokeAt = thread.scheduledAttention
    ? (thread.scheduledAttention.previousUserMessageAt ??
      thread.scheduledAttention.previousStartedAt)
    : (thread.latestUserMessageAt ?? thread.latestTurn?.requestedAt ?? null);
  if (userSpokeAt === null) return true;
  const userSpokeMs = Date.parse(userSpokeAt);
  return Number.isNaN(userSpokeMs) || userSpokeMs <= settledMs;
}

/** One inbox thread as every list reads it: seen-aware status, and Active or Wrapped. */
export interface FiledInboxThread {
  readonly thread: SidebarThreadSummary;
  readonly threadKey: string;
  readonly lastVisitedAt: string | undefined;
  /**
   * When the user surely saw it: a visit this device sent, or the server's
   * stamp. Never this device's first-load guess, which `lastVisitedAt` falls
   * back on and every load makes again.
   */
  readonly seenAt: string | undefined;
  readonly status: ThreadStatusPill | null;
  /** See {@link InboxFamilyStatus.outOfReach}. */
  readonly outOfReach: boolean;
  readonly override: ThreadDoneOverride | null;
  readonly isDone: boolean;
}

const filedThreads = new WeakMap<
  SidebarThreadSummary,
  {
    filed: FiledInboxThread;
    now: string;
    idle: boolean;
    lead: boolean;
    parentDone: boolean | null;
    settled: string | null;
    overlay: ThreadDoneOverride | undefined;
    seen: SeenInboxThread;
  }
>();

/**
 * Files each inbox thread under Active or Wrapped by {@link isThreadDone}. A
 * child's wrap-up reads its parent's, so each answer is worked out once and
 * parents are asked first. Families are one level deep; `visiting` only
 * guards against a loop the server should never let happen.
 */
export function fileInboxThreads(input: {
  readonly threads: readonly SidebarThreadSummary[];
  readonly seenSources: ThreadSeenSources;
  /** This device's filings not yet confirmed, by scoped thread key. */
  readonly doneOverlays: Readonly<Record<string, ThreadDoneOverride>>;
  readonly now: string;
  /** The "wrap up finished child threads" setting. */
  readonly wrapUpChildThreadsOnFinish: boolean;
  /** The "wrap up idle threads" setting: off, nothing files itself for sitting still. */
  readonly wrapUpIdleThreads: boolean;
  /** When the thread's pull requests landed, if a landing should file it; null otherwise. */
  readonly pullRequestSettledAt: (thread: SidebarThreadSummary, threadKey: string) => string | null;
  /** Scoped keys of the projects' lead chats; see `staysOnTop`. */
  readonly leadThreadKeys?: ReadonlySet<string>;
}): FiledInboxThread[] {
  // Build a parent index only if a thread belongs to a family.
  let byKey: Map<string, SidebarThreadSummary> | undefined;
  const visiting = new Set<string>();
  const resolve = (thread: SidebarThreadSummary): FiledInboxThread => {
    const threadKey = inboxThreadKey(thread);
    const parentKey = input.wrapUpChildThreadsOnFinish ? familyParentKeyOf(thread) : null;
    let parentDone: boolean | null = null;
    if (parentKey !== null) {
      if (!byKey) {
        byKey = new Map();
        for (const item of input.threads) byKey.set(inboxThreadKey(item), item);
      }
      const parent = byKey.get(parentKey);
      visiting.add(threadKey);
      parentDone = parent !== undefined && !visiting.has(parentKey) && resolve(parent).isDone;
      visiting.delete(threadKey);
    }
    const seen = seenInboxThread(thread, input.seenSources);
    const overlay = input.doneOverlays[threadKey];
    const settled = input.pullRequestSettledAt(thread, threadKey);
    const lead = input.leadThreadKeys?.has(threadKey) === true;
    const idle = input.wrapUpIdleThreads;
    const now = input.now;
    const cached = filedThreads.get(thread);
    if (
      cached &&
      cached.seen === seen &&
      cached.overlay === overlay &&
      cached.settled === settled &&
      cached.lead === lead &&
      cached.idle === idle &&
      cached.now === now &&
      cached.parentDone === parentDone
    )
      return cached.filed;

    const { lastVisitedAt, status, outOfReach } = seen;
    const seenAt = resolveThreadSeenAt(
      input.seenSources.seenThreadOverlays[threadKey]?.at,
      thread.lastSeenAt,
    );
    const override = mergeThreadDoneOverride(overlay, thread.doneOverride);
    const isDone =
      // A request to read chats is on the computers that hold them, not on the thread.
      input.seenSources.chatReadAskers?.has(threadKey) !== true &&
      isThreadDone(thread, override, {
        now,
        lastVisitedAt,
        lead,
        autoDoneAfterDays: idle ? INBOX_AUTO_DONE_AFTER_DAYS : null,
        pullRequestSettledAt: settled,
        childWrapUp: parentDone === null ? null : { parentDone },
      });
    const filed = {
      thread,
      threadKey,
      lastVisitedAt,
      seenAt,
      status,
      outOfReach,
      override,
      isDone,
    };
    filedThreads.set(thread, { filed, seen, overlay, settled, lead, idle, now, parentDone });
    return filed;
  };
  return input.threads.map(resolve);
}

/** Statuses a finished turn can leave behind: a result, a plan to review, or a failure. */
const FINISHED_WORK_LABELS: ReadonlySet<ThreadStatusPill["label"]> = new Set([
  "Completed",
  "Plan Ready",
  "Checks Failed",
  "Failed",
]);

/**
 * Finished work the user has not opened yet, still in front of them: the
 * count the Dock and taskbar show. Work still moving or waiting on its own
 * threads is not finished, and a child thread wrapped up with its family (its
 * answer went back to the parent, or the parent was wrapped) needs no visit.
 */
export function isUnreadFinishedWork(entry: {
  readonly thread: Pick<SidebarThreadSummary, "latestTurn" | "scheduledAttention">;
  readonly status: ThreadStatusPill | null;
  readonly lastVisitedAt: string | undefined;
  readonly isDone: boolean;
}): boolean {
  if (entry.isDone || entry.status === null) return false;
  // A check in progress must not clear the badge for an earlier reply.
  const checking =
    entry.thread.scheduledAttention !== undefined &&
    (entry.status.label === "Working" || entry.status.label === "Starting");
  if (!checking && !FINISHED_WORK_LABELS.has(entry.status.label)) return false;
  return hasUnseenCompletionSince(entry.thread, entry.lastVisitedAt);
}

/**
 * Whether an inbox row stays at the top of its list: pinned, or its project's
 * lead chat. The sort, the fold, the custom order
 * and the line under the pins all read this one rule.
 */
export function staysOnTop(entry: {
  readonly thread: { readonly pinnedAt: string | null };
  readonly isLead?: boolean | undefined;
}): boolean {
  return entry.thread.pinnedAt !== null || entry.isLead === true;
}

/**
 * Pins are a deliberate, stable group at the top. Everything else tracks the
 * user's latest message rather than background agent activity.
 */
export function sortInboxThreads<
  T extends Pick<Thread, "id"> & ThreadSortInput & { readonly pinnedAt: string | null },
>(threads: readonly T[]): T[] {
  const pinned = threads
    .filter((thread) => thread.pinnedAt !== null)
    .toSorted((left, right) => {
      const byPin =
        (toSortableTimestamp(right.pinnedAt ?? undefined) ?? 0) -
        (toSortableTimestamp(left.pinnedAt ?? undefined) ?? 0);
      if (byPin !== 0) return byPin;

      const byCreated =
        (toSortableTimestamp(right.createdAt) ?? 0) - (toSortableTimestamp(left.createdAt) ?? 0);
      return byCreated !== 0 ? byCreated : left.id.localeCompare(right.id);
    });
  const unpinned = sortThreads(threads.filter((thread) => thread.pinnedAt === null));

  return [...pinned, ...unpinned];
}

type InboxSortInput = Pick<
  SidebarThreadSummary,
  "environmentId" | "id" | "title" | "createdAt" | "updatedAt" | "latestUserMessageAt" | "pinnedAt"
>;

const createdMs = (thread: Pick<SidebarThreadSummary, "createdAt">) =>
  toSortableTimestamp(thread.createdAt) ?? 0;
const threadKeys = new WeakMap<object, string>();
export function inboxThreadKey(thread: Pick<SidebarThreadSummary, "environmentId" | "id">) {
  let key = threadKeys.get(thread);
  if (key === undefined) {
    key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    threadKeys.set(thread, key);
  }
  return key;
}

/** Threads the custom order hasn't placed: below the rest, oldest first. */
function compareUnplacedThreads(left: InboxSortInput, right: InboxSortInput): number {
  return createdMs(left) - createdMs(right) || left.id.localeCompare(right.id);
}

/**
 * The inbox's live order for the user's sort. Pins lead in every sort; `recent`
 * is {@link sortInboxThreads}. In `custom`, a thread the saved order doesn't
 * name (a new one, or one that just became a row of its own) goes to the
 * bottom, so nothing but the user ever moves a row.
 */
export function sortInboxThreadsBy<T extends InboxSortInput>(
  threads: readonly T[],
  sort: InboxSort,
  customOrder: readonly string[],
  /** A project's lead chat goes first, ahead of the pins, in every sort. */
  isLead: (thread: T) => boolean = () => false,
): T[] {
  const sorted = sortInboxThreadsWithoutLeads(threads, sort, customOrder);
  return [...sorted.filter(isLead), ...sorted.filter((thread) => !isLead(thread))];
}

function sortInboxThreadsWithoutLeads<T extends InboxSortInput>(
  threads: readonly T[],
  sort: InboxSort,
  customOrder: readonly string[],
): T[] {
  if (sort === "recent") {
    return sortInboxThreads(threads);
  }
  let compare: (left: T, right: T) => number;
  switch (sort) {
    case "created_desc":
      compare = (left, right) =>
        createdMs(right) - createdMs(left) || left.id.localeCompare(right.id);
      break;
    case "created_asc":
      compare = compareUnplacedThreads;
      break;
    case "title_asc":
      compare = (left, right) =>
        compareNames(left.title, right.title) || compareUnplacedThreads(left, right);
      break;
    case "custom": {
      const rankByKey = new Map(customOrder.map((key, index) => [key, index] as const));
      const rankOf = (thread: T) =>
        rankByKey.get(inboxThreadKey(thread)) ?? Number.POSITIVE_INFINITY;
      compare = (left, right) => {
        const leftRank = rankOf(left);
        const rightRank = rankOf(right);
        return leftRank === rightRank ? compareUnplacedThreads(left, right) : leftRank - rightRank;
      };
      break;
    }
  }
  const sorted = threads.toSorted(compare);
  return [
    ...sorted.filter((thread) => thread.pinnedAt !== null),
    ...sorted.filter((thread) => thread.pinnedAt === null),
  ];
}

/**
 * The custom order to start from the first time the user picks it: every open
 * thread as the current sort has them, so nothing on screen moves. Child threads
 * count too: a filter can stand one on its own, and it needs a place then.
 */
export function seedInboxCustomOrder(
  threads: readonly InboxSortInput[],
  sort: InboxSort,
): string[] {
  return sortInboxThreadsBy(threads, sort, []).map(inboxThreadKey);
}

/**
 * The saved order with one row moved among its peers: the rows it can swap with,
 * in the order they're drawn. The peers trade the places they already hold in
 * the list, so nothing else moves: not a thread a filter hides, one that's
 * wrapped up or on an offline computer, nor another group, whose place in the
 * inbox comes from where its first row stands.
 */
export function moveInInboxCustomOrder(input: {
  readonly customOrder: readonly string[];
  /** Every thread the app knows, including ones its sort would put below the saved list. */
  readonly threads: readonly InboxSortInput[];
  readonly peers: readonly string[];
  readonly threadKey: string;
  readonly toIndex: number;
}): string[] {
  const placed = new Set(input.customOrder);
  const order = [
    ...placed,
    ...input.threads
      .filter((thread) => !placed.has(inboxThreadKey(thread)))
      .toSorted(compareUnplacedThreads)
      .map(inboxThreadKey),
  ];
  return tradeSavedPlaces(order, input.peers, input.threadKey, input.toIndex);
}

/** One key moved among its peers, who swap the places they hold in `order`; the rest stay put. */
function tradeSavedPlaces(
  order: readonly string[],
  peers: readonly string[],
  key: string,
  toIndex: number,
): string[] {
  const fromIndex = peers.indexOf(key);
  if (fromIndex === -1) {
    return [...order];
  }
  const moved = peers.toSpliced(fromIndex, 1).toSpliced(toIndex, 0, key);
  const peerSet = new Set(peers);
  let nextPeer = 0;
  return order.map((entry) => (peerSet.has(entry) ? (moved[nextPeer++] ?? entry) : entry));
}

const MAX_INBOX_CUSTOM_ORDER_LENGTH = 1000;

/**
 * Keeps the saved order from growing without end. A thread this app can't see
 * isn't gone: it may be archived, or on a computer that's offline or still
 * loading, and it gets its place back when it returns. So those places only go
 * once the list is long, the ones nearest the top first, and never a thread the
 * app can see.
 */
export function trimInboxCustomOrder(
  customOrder: readonly string[],
  threads: readonly Pick<SidebarThreadSummary, "environmentId" | "id">[],
): string[] {
  let excess = customOrder.length - MAX_INBOX_CUSTOM_ORDER_LENGTH;
  if (excess <= 0) return [...customOrder];
  const known = new Set(threads.map(inboxThreadKey));
  return customOrder.filter((key) => {
    if (excess <= 0 || known.has(key)) return true;
    excess -= 1;
    return false;
  });
}

/** The rows a live row can swap with: under the same group header, on the same side of the pins. */
export function inboxCustomOrderPeers<
  R extends {
    readonly entry: {
      readonly threadKey: string;
      readonly thread: InboxSortInput;
      readonly isLead?: boolean | undefined;
    };
  },
>(rows: readonly R[], threadKey: string, groupKeyOf: (row: R) => string | null): string[] {
  const row = rows.find((candidate) => candidate.entry.threadKey === threadKey);
  if (row === undefined) return [];
  // The lead chat has no peers: it stays first.
  if (row.entry.isLead === true) return [];
  const group = groupKeyOf(row);
  const pinned = staysOnTop(row.entry);
  return rows
    .filter(
      (candidate) =>
        candidate.entry.isLead !== true &&
        staysOnTop(candidate.entry) === pinned &&
        groupKeyOf(candidate) === group,
    )
    .map((candidate) => candidate.entry.threadKey);
}

type DoneSortInput = Pick<
  SidebarThreadSummary,
  "latestUserMessageAt" | "latestTurn" | "scheduledAttention" | "updatedAt" | "createdAt"
>;

/**
 * Done rows are history, so they order by when the work ended: the user's
 * Wrap up while it still stands, else the thread's last activity. A mark that
 * newer work outran no longer dates anything: the thread that comes back and
 * wraps again (its pull request landing, or sitting idle) wrapped after that
 * work, not on the old day. Label and order both come from here so they can
 * never disagree.
 */
export function resolveDoneTimestamp(
  thread: DoneSortInput,
  override: ThreadDoneOverride | null | undefined,
): string | null {
  const standing = freshThreadDoneOverride(thread, override);
  if (standing?.state === "done" && !Number.isNaN(Date.parse(standing.at))) {
    return standing.at;
  }
  return threadLastActivityAt(thread);
}

export function sortDoneThreads<T extends DoneSortInput & { readonly id: string }>(
  threads: readonly T[],
  overrideFor: (thread: T) => ThreadDoneOverride | null | undefined,
): T[] {
  const timestampMs = (thread: T) => {
    const timestamp = resolveDoneTimestamp(thread, overrideFor(thread));
    return timestamp === null ? 0 : (toSortableTimestamp(timestamp) ?? 0);
  };
  return [...threads].toSorted(
    (left, right) => timestampMs(right) - timestampMs(left) || left.id.localeCompare(right.id),
  );
}

// ── Project scope ────────────────────────────────────────────────────

export interface ProjectScopeOption {
  readonly key: string;
  readonly label: string;
  /** Threads in this project blocked on the user, shown beside its name. */
  readonly needsYouCount: number;
}

/** Keep the menu in name order even as threads in another project become active. */
export function buildProjectScopeOptions(input: {
  readonly projects: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  readonly needsYouCountByKey: ReadonlyMap<string, number>;
}): ProjectScopeOption[] {
  return input.projects
    .toSorted((left, right) => compareNames(left.label, right.label))
    .map((project) => ({
      key: project.key,
      label: project.label,
      needsYouCount: input.needsYouCountByKey.get(project.key) ?? 0,
    }));
}

/**
 * The projects the list is actually narrowed to, in the order they were
 * picked; empty is All projects.
 *
 * A picked project lapses rather than pinning the list to nothing: one removed
 * since, or one with no checkout on the scoped machine (the two scopes compose
 * as an intersection), drops out, and with none left the list is unscoped.
 */
export function resolveScopedProjectKeys(input: {
  readonly pickedKeys: readonly string[];
  readonly projectByKey: ReadonlyMap<
    string,
    { readonly memberProjects: ReadonlyArray<{ readonly environmentId: string }> }
  >;
  readonly scopedEnvironmentId: string | null;
}): string[] {
  return input.pickedKeys.filter((key) => {
    const project = input.projectByKey.get(key);
    return (
      project !== undefined &&
      (input.scopedEnvironmentId === null ||
        project.memberProjects.some((member) => member.environmentId === input.scopedEnvironmentId))
    );
  });
}

/**
 * Where the new-thread button starts while the list is scoped to projects.
 *
 * It stays inside the scope: a thread or draft open in a picked project keeps
 * its project ("follow"), and otherwise the first project picked wins --
 * filtering and then getting a thread somewhere else reads as the button
 * ignoring you. The default project is not somewhere you are, so it never
 * outranks the pick order. A project grouped across checkouts starts on the
 * scoped machine, else this device, else its first checkout. Unscoped, the
 * button follows as it always has.
 */
export function resolveScopedComposeTarget<
  Member extends { readonly environmentId: string },
>(input: {
  readonly scopedProjectKeys: readonly string[];
  /** The logical key of the project whose thread or draft is open, if any. */
  readonly openProjectKey: string | null;
  readonly projectByKey: ReadonlyMap<string, { readonly memberProjects: readonly Member[] }>;
  readonly scopedEnvironmentId: string | null;
  readonly primaryEnvironmentId: string | null;
}): { readonly kind: "follow" } | { readonly kind: "member"; readonly member: Member } {
  const firstScopedKey = input.scopedProjectKeys[0];
  if (
    firstScopedKey === undefined ||
    (input.openProjectKey !== null && input.scopedProjectKeys.includes(input.openProjectKey))
  ) {
    return { kind: "follow" };
  }
  const members = input.projectByKey.get(firstScopedKey)?.memberProjects ?? [];
  const member =
    members.find((candidate) => candidate.environmentId === input.scopedEnvironmentId) ??
    members.find((candidate) => candidate.environmentId === input.primaryEnvironmentId) ??
    members[0];
  return member === undefined ? { kind: "follow" } : { kind: "member", member };
}

/** Adds a project to the scope, or takes it out when it is already in. */
export function toggleProjectScopeKey(keys: readonly string[], key: string): string[] {
  return keys.includes(key) ? keys.filter((picked) => picked !== key) : [...keys, key];
}

/**
 * Which live rows show while the list is folded.
 *
 * The live list keeps every thread, but only the first few quiet ones are
 * worth screen space at rest -- a dev session mints a dozen threads a day and
 * a wall of two-line rows buries the ones that matter. Rows with a status are
 * exempt from the fold entirely: hiding a pending approval behind "show more"
 * defeats the approval, and hiding running work hides where its result will
 * land. Pinned rows always show and take no seat from the limit: a pin says
 * "keep this in view", not "hide something else". Order is never changed,
 * only membership.
 */
export function windowInboxThreads<T>(input: {
  readonly rows: readonly T[];
  readonly hasAttention: (row: T) => boolean;
  readonly isPinned: (row: T) => boolean;
  readonly limit: number;
  readonly expanded: boolean;
}): { readonly visible: T[]; readonly hiddenCount: number } {
  if (input.expanded) {
    return { visible: [...input.rows], hiddenCount: 0 };
  }
  let seatsTaken = 0;
  const visible = input.rows.filter((row) => {
    if (input.isPinned(row)) return true;
    seatsTaken += 1;
    return seatsTaken <= input.limit || input.hasAttention(row);
  });
  return { visible, hiddenCount: input.rows.length - visible.length };
}

// ── Child thread families ────────────────────────────────────────────
//
// A thread whose agent started threads of its own heads a family: the parent
// plus the children still attached to it. The
// inbox shows a family as one row with a summary line that opens in place,
// so an agent that starts five threads costs the list one seat, not six.

/**
 * The key of the thread this one is still attached to (child threads), in
 * the same environment; null for a thread no other thread started, or one
 * made its own. What the server's own family commands (separate, stop its
 * threads, delete with its threads) act on.
 */
export function attachedParentKeyOf(
  thread: Pick<SidebarThreadSummary, "environmentId" | "parentThreadId" | "attachedToParent">,
): string | null {
  return thread.attachedToParent === true && thread.parentThreadId != null
    ? scopedThreadKey(scopeThreadRef(thread.environmentId, thread.parentThreadId))
    : null;
}

/**
 * The key of the family a thread sits in: its attached parent on its own
 * computer, or the thread on another computer whose agent started it there
 * (`remoteOrigin`). Keys are environment-scoped, so a family can span two
 * computers.
 */
export function familyParentKeyOf(
  thread: Pick<
    SidebarThreadSummary,
    "environmentId" | "parentThreadId" | "attachedToParent" | "remoteOrigin"
  >,
): string | null {
  const remoteOrigin = thread.remoteOrigin ?? null;
  return remoteOrigin === null
    ? attachedParentKeyOf(thread)
    : scopedThreadKey(scopeThreadRef(remoteOrigin.environmentId, remoteOrigin.threadId));
}

/**
 * The key of the thread the user put this one under, on the same computer;
 * null for none. One another thread's agent started, and that still answers to
 * it, sits with that thread whatever this says.
 */
export function placedParentKeyOf(
  thread: Pick<
    SidebarThreadSummary,
    | "environmentId"
    | "id"
    | "parentThreadId"
    | "attachedToParent"
    | "remoteOrigin"
    | "placedUnderThreadId"
  >,
): string | null {
  const under = thread.placedUnderThreadId ?? null;
  return under === null || under === thread.id || familyParentKeyOf(thread) !== null
    ? null
    : scopedThreadKey(scopeThreadRef(thread.environmentId, under));
}

/** What a family's summary and counts read about each of its threads. */
export interface InboxFamilyStatus {
  readonly status: ThreadStatusPill | null;
  readonly isDone: boolean;
  /** Its computer is one this app has lost, so no status doesn't mean finished. */
  readonly outOfReach?: boolean | undefined;
}

/** What decides when a wrapped child leaves its live parent's family ({@link hasLeftLiveFamily}). */
export interface InboxFamilyExit extends InboxFamilyStatus {
  /** When its work last moved: what the user must have seen for it to go. */
  readonly settledAt: string | null;
  /** When the user surely saw it (`FiledInboxThread.seenAt`); absent for a child this app can't open. */
  readonly seenAt?: string | undefined;
  /**
   * When its answer last reached the parent (handed back). Background work
   * can deliver a turn well after it ended, and a parent seen before the
   * delivery has not shown that answer.
   */
  readonly deliveredAt?: string | null | undefined;
  /** The user wrapped it themselves, not a wrap-up rule. */
  readonly wrappedByUser?: boolean | undefined;
}

/** What the family rules read about each inbox thread. */
export interface InboxFamilyEntry extends InboxFamilyExit {
  readonly threadKey: string;
  readonly thread: Pick<SidebarThreadSummary, "id" | "createdAt" | "title" | "childOrder">;
  readonly seenAt: string | undefined;
  readonly wrappedByUser: boolean;
}

/**
 * Whether a wrapped child has left its live parent's family for Wrapped,
 * where it stands on its own and names the parent. Finished children
 * otherwise pile up under a parent still in use, for as long as it lives.
 * The user wrapping it is their word, so it goes at once. One that wrapped
 * itself (its answer went back, its pull request landed, it sat idle) stays
 * until the user has seen what it finished, so coming back still shows
 * "1 thread finished" under the parent: in the child, or in a parent turn
 * that ended after its answer reached the parent (seen stamps are turn
 * completions, and a handed-back answer starts one). It waits no longer than
 * a quiet thread waits in the live list, so a parent that never ran again
 * cannot hold it there.
 */
export function hasLeftLiveFamily(
  child: InboxFamilyExit,
  parent: { readonly seenAt: string | undefined },
  now: string,
): boolean {
  if (!child.isDone) return false;
  if (child.wrappedByUser === true) return true;
  const settledMs = child.settledAt === null ? Number.NaN : Date.parse(child.settledAt);
  if (Number.isNaN(settledMs)) return true;
  if (settledMs < Date.parse(now) - INBOX_AUTO_DONE_AFTER_DAYS * DAY_MS) return true;
  const seenSince = (seenAt: string | undefined, sinceMs: number) =>
    seenAt !== undefined && Date.parse(seenAt) >= sinceMs;
  const deliveredMs = child.deliveredAt == null ? Number.NaN : Date.parse(child.deliveredAt);
  return (
    seenSince(child.seenAt, settledMs) ||
    seenSince(
      parent.seenAt,
      Number.isNaN(deliveredMs) ? settledMs : Math.max(settledMs, deliveredMs),
    )
  );
}

/**
 * Where a child on another computer stands, as its parent last heard: one of
 * that computer's status words for a thread it runs, or how far a start has
 * got before there is a thread (`RemoteChildRequestStatus`). `setting_up`:
 * a child started here whose thread isn't made yet (its worktree is cut
 * first).
 */
export type InboxRemoteChildPhase = AgentThreadStatusWord | RemoteChildRequestStatus | "setting_up";

/**
 * A child in a parent's family the app has no thread for, shown from the
 * parent's own record of it: one on a computer this app can't see (its last
 * known status, or a start that has no thread there yet), or one started here
 * that is still being set up. This app has no thread to open: one on another
 * computer opens read through the link where the parent's computer can do
 * that (`linkedRefOf`, LinkedThreadView), and stays in the family while open.
 */
export interface InboxRemoteChild extends InboxFamilyExit {
  /**
   * The key its thread would have in this app (environment-scoped), or
   * `start:<environmentId>:<requestId>` for a start with no thread yet.
   */
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  /** Null for a start with no thread there yet. */
  readonly threadId: ThreadId | null;
  /**
   * The computer it runs on, by the name this app knows it by (this
   * computer's, for one being set up here).
   */
  readonly computerLabel: string;
  readonly title: string;
  readonly phase: InboxRemoteChildPhase;
  /** The parent's computer no longer links to that one: nothing can be read from there. */
  readonly unlinked?: true | undefined;
  /** The commands its agents left running there, like a dev server; absent: none known. */
  readonly leftRunning?: RemoteThreadFiling["leftRunning"];
  /**
   * The user can wrap it up (or reopen it, once done) from here: a thread
   * there that nothing holds in front of them. Absent: a start, or one being
   * set up, which can't.
   */
  readonly canWrap?: boolean | undefined;
  /** The parent whose record of it a Wrap up or Reopen lands on. */
  readonly parentRef?: ScopedThreadRef | undefined;
}

/** Which threads under a row its own agent did not start, and whose they are. */
export interface InboxRowPlacement {
  /** The ones the user put there, by key. */
  readonly placedKeys: ReadonlySet<string>;
  /**
   * The ones started by a thread the user put there, which come along with it:
   * that thread's key, by theirs. Children on computers this app can't see
   * included.
   */
  readonly starterKeyByKey: ReadonlyMap<string, string>;
}

/** One live row: a thread, the family it heads, and what shows under it. */
export interface InboxLiveRow<E extends InboxFamilyEntry> {
  readonly entry: E;
  /**
   * The threads under it, in the user's order, else oldest first: the ones its
   * agent started and the ones the user put there, each of those followed by
   * the ones it started. Empty unless it has any.
   */
  readonly children: readonly E[];
  /** Absent while its agent started every one of them. */
  readonly placement?: InboxRowPlacement | undefined;
  /** The children drawn under it: all of them while open, else only those
   *  that need the user and the one open in the chat. */
  readonly shownChildren: readonly E[];
  /** Its family's children on computers this app can't see, after `children`. */
  readonly remoteChildren: readonly InboxRemoteChild[];
  /** The ones drawn: all while open, else only those that need the user. */
  readonly shownRemoteChildren: readonly InboxRemoteChild[];
  /**
   * What a child's row shows where its title shares a topic with its
   * siblings' (`shortFamilyTitles`, as the family tabs do), by thread key.
   * A child missing here shows its title.
   */
  readonly childShortTitles: ReadonlyMap<string, string>;
  /**
   * A live child whose parent is wrapped stands on its own, naming the parent.
   * So does a thread the user put under one that wrapped.
   */
  readonly wrappedParent: E | null;
  /**
   * A child on another computer whose parent the machine filter hides: it
   * stands on its own, naming the parent and its computer.
   */
  readonly scopedOutParent: E | null;
}

/**
 * A child on a computer this app can't see that left its live parent's
 * family ({@link hasLeftLiveFamily}): a row of its own in Wrapped, naming
 * the parent, as a child here does.
 */
export interface InboxDoneRemoteRow<E extends InboxFamilyEntry> {
  readonly child: InboxRemoteChild;
  readonly startedBy: E;
}

/** One wrapped row: a thread, and the threads its family had. */
export interface InboxDoneRow<E extends InboxFamilyEntry> {
  readonly entry: E;
  /** Its attached children, oldest first: the wrapped ones live inside it. */
  readonly children: readonly E[];
  /** Its children on computers this app can't see; they wrap inside it too. */
  readonly remoteChildren: readonly InboxRemoteChild[];
  /** A wrapped child of this wrapped parent that is open in the chat. */
  readonly openChild: E | null;
  /** What its children's rows show, as on a live row (InboxLiveRow.childShortTitles). */
  readonly childShortTitles: ReadonlyMap<string, string>;
  /**
   * The thread that started it, when it stands here apart from that thread's
   * family: it left a live parent's family, or the machine filter hides the
   * parent.
   */
  readonly startedBy: E | null;
  /** The wrapped thread the user put it under. Each keeps a row of its own here. */
  readonly placedUnder?: E | undefined;
}

const NO_SHORT_TITLES: ReadonlyMap<string, string> = new Map();

/** A family's shortened child titles by thread key, over every member, drawn or folded. */
function childShortTitlesOf(
  children: readonly InboxFamilyEntry[],
  remoteChildren: readonly InboxRemoteChild[],
): ReadonlyMap<string, string> {
  const members = [
    ...children.map((child) => ({ key: child.threadKey, title: child.thread.title })),
    ...remoteChildren.map((child) => ({ key: child.threadKey, title: child.title })),
  ];
  if (members.length < 2) return NO_SHORT_TITLES;
  const short = shortFamilyTitles(members.map((member) => member.title));
  const changed = members.flatMap((member, index) =>
    short[index] === member.title ? [] : [[member.key, short[index]!] as const],
  );
  return changed.length === 0 ? NO_SHORT_TITLES : new Map(changed);
}

const NEEDS_YOU_NOW: ReadonlySet<ThreadStatusPill["label"]> = new Set([
  "Pending Approval",
  "Awaiting Input",
]);

/** An approval or a question waits on the user (a failure, seen or not, is not one). */
export function isWaitingOnUserStatus(status: ThreadStatusPill | null): boolean {
  return status !== null && (status.hasPendingInput === true || NEEDS_YOU_NOW.has(status.label));
}

/** A child that is waiting on the user's answer: never folded out of sight. */
export function isChildThreadNeedingYou(entry: InboxFamilyStatus): boolean {
  return !entry.isDone && isWaitingOnUserStatus(entry.status);
}

const IN_FLIGHT: ReadonlySet<ThreadStatusPill["label"]> = new Set([
  "Working",
  "Starting",
  "Verifying",
  "Answering",
  "Waiting",
  "Switching accounts",
]);

/**
 * A child whose row shows work in flight, including an account switch:
 * what a family's summary line counts as working. What a Stop
 * reaches is wider (threadMenu.logic.ts, `countThreadsToStop`).
 */
export function isChildThreadWorking<T extends InboxFamilyStatus>(entry: T): boolean {
  return !entry.isDone && entry.status !== null && IN_FLIGHT.has(entry.status.label);
}

/**
 * The "still going" facts (`isStillGoing`) from a sidebar summary. A summary
 * says `connecting` for a session the server calls `starting`, keeps only how
 * many messages are queued, keeps some approvals apart, and is the one place
 * that sees a message no turn has picked up yet ({@link hasQueuedTurnStart}),
 * which counts as a turn about to start.
 */
export function stillGoingInputOfSummary(
  thread: SidebarThreadSummary,
  now: string,
): StillGoingInput {
  const session = thread.session;
  return {
    turnInFlight:
      thread.latestTurn?.state === "running" ||
      session?.status === "running" ||
      session?.status === "connecting" ||
      hasQueuedTurnStart(thread, { now }),
    queuedCount: thread.queuedFollowUpCount ?? 0,
    // Every wait the "Pending Approval" pill reads: a summary rebuilt from the
    // thread's detail keeps a settings change, a key or a schedule apart from
    // hasPendingApprovals, where the server's shell folds the first two in.
    waitsOnUser:
      thread.hasPendingApprovals ||
      thread.pendingSettingsChange === true ||
      thread.pendingPeerMessage === true ||
      thread.pendingSecretRequest === true ||
      thread.pendingScheduleApproval === true ||
      thread.hasPendingUserInput ||
      thread.hasActionableProposedPlan,
    backgroundWork:
      (session?.pendingBackgroundTaskCount ?? 0) > 0 ||
      (session?.awaitedBackgroundTaskCount ?? 0) > 0 ||
      (session?.otherAgentsLeftRunningTasks ?? []).length > 0,
    openRequestCount: (thread.awaitedChildThreadCount ?? 0) + (thread.pendingChildApproval ? 1 : 0),
    waitsForReset: waitsForUsage(session),
    sideAnswerRunning: hasLiveSideTurn(thread),
    verificationRunning: thread.verificationStatus === "running",
    checkBacks: thread.checkBacks,
  };
}

/** What a thread asks of the user right now, as the rail and Fleet count it. */
export type ThreadAttention = "needs-you" | "working";

/**
 * Whether a thread needs the user (an approval, a question, a failure they
 * have not seen) or has work in flight. Both hold the thread in the live list
 * whatever the wrap-up rules say, so counting them needs no Wrapped check: a
 * failure the user has seen is the one exception, and it stops counting here.
 */
export function resolveThreadAttention(
  thread: InboxLifecycleInput,
  status: ThreadStatusPill | null,
  lastVisitedAt = thread.lastVisitedAt,
): ThreadAttention | null {
  if (status === null) return null;
  if (isWaitingOnUserStatus(status)) return "needs-you";
  if (status.label === "Failed")
    return hasUnseenSessionFailureSince(thread, lastVisitedAt) ? "needs-you" : null;
  if (status.label === "Checks Failed")
    return hasUnseenCompletionSince(thread, lastVisitedAt) ? "needs-you" : null;
  return IN_FLIGHT.has(status.label) ? "working" : null;
}

const UNREAD_RESULTS: ReadonlySet<ThreadStatusPill["label"]> = new Set(["Completed", "Plan Ready"]);

/**
 * A result the user has not looked at yet: a finished turn they have not
 * seen, or a plan waiting to be read. Neither needs the user the way an
 * approval does, so it is said apart from the needs-you count.
 */
export function isUnreadResultStatus(status: ThreadStatusPill | null): boolean {
  return status !== null && UNREAD_RESULTS.has(status.label);
}

/** How many threads need the user and how many are working. */
export interface ThreadAttentionCounts {
  readonly needsYou: number;
  readonly working: number;
}

export const NO_THREAD_ATTENTION: ThreadAttentionCounts = { needsYou: 0, working: 0 };

export function countThreadAttention(
  attentions: Iterable<ThreadAttention | null>,
): ThreadAttentionCounts {
  let needsYou = 0;
  let working = 0;
  for (const attention of attentions) {
    if (attention === "needs-you") needsYou += 1;
    else if (attention === "working") working += 1;
  }
  return needsYou === 0 && working === 0 ? NO_THREAD_ATTENTION : { needsYou, working };
}

/**
 * Lays the inbox out in families. `parentKeyOf` names the parent a thread is
 * attached to, whether or not it is in the list, and on whichever computer
 * (keys are environment-scoped); a thread whose parent is not in the list
 * (archived, deleted, on a computer this app can't see) stands on its own.
 * Scope is decided by the family's parent, so children always travel with
 * it, except where `standsAlone` lets a child the scope keeps stand apart
 * from a parent it hides (the machine filter showing a child's computer but
 * not its parent's). `remoteChildrenOf` adds a parent's children on
 * computers this app can't see; one whose thread is in the list is the
 * thread, never both. A wrapped child leaves a live parent's family once
 * {@link hasLeftLiveFamily} says so, unless the family held it open in the chat
 * ({@link isLiveFamilyMember}). The live
 * and wrapped orders come from the caller's sorts, applied to the rows that
 * stand on their own; children keep the user's order, or creation order, and
 * are never re-sorted.
 *
 * `placedParentKeyOf` names the thread the user put one under. While that one
 * has a live row, the thread is drawn there with the ones it started, wrapped
 * or not, and shares its scope. Otherwise it stands on its own.
 */
/** A parent's children in the order the user gave them, the rest oldest first. */
export function sortFamilyChildren<
  E extends { readonly thread: { readonly createdAt: string; readonly id: string } },
>(children: readonly E[], order?: readonly ThreadId[] | undefined): E[] {
  return sortByChildOrder(
    children,
    order,
    (child) => child.thread.id as ThreadId,
    (left, right) => compareFamilyChildren(left.thread, right.thread),
  );
}

/**
 * Whether a parent heads a live family: it is not wrapped, or a child on a
 * computer this app can't see still works or needs the user (that child has
 * no row of its own to stand on).
 */
export function headsLiveFamily(
  parent: Pick<InboxFamilyEntry, "isDone">,
  remoteChildren: readonly InboxRemoteChild[],
): boolean {
  return (
    !parent.isDone ||
    remoteChildren.some((child) => isChildThreadNeedingYou(child) || isChildThreadWorking(child))
  );
}

/**
 * Whether a child of a live parent is still in its family. The open thread
 * the family held when the user opened it (`heldOpenKey`) stays while it is
 * open, so wrapping it or reading it never moves it out from under them.
 */
export function isLiveFamilyMember(
  child: InboxFamilyExit & { readonly threadKey: string },
  parent: { readonly seenAt: string | undefined },
  input: { readonly heldOpenKey: string | null; readonly now: string },
): boolean {
  return child.threadKey === input.heldOpenKey || !hasLeftLiveFamily(child, parent, input.now);
}

/**
 * Whether the thread just opened in the chat was in its parent's live family
 * at that moment, which decides {@link isLiveFamilyMember}'s `heldOpenKey`
 * for as long as it stays open. A child opened from the Wrapped shelf had
 * already left: opening it must not pull it back under its parent. True for
 * a thread with no parent (nothing to hold it in). Null while its parent
 * can't be read yet (not loaded, archived, or deleted).
 */
export function wasOpenThreadInLiveFamily<E extends InboxFamilyEntry>(input: {
  readonly openKey: string;
  readonly entries: readonly E[];
  readonly parentKeyOf: (entry: E) => string | null;
  /** A parent's children on computers this app can't see. */
  readonly remoteChildrenOf: (parent: E) => readonly InboxRemoteChild[];
  /**
   * Its own seen stamp from before this visit, in place of its row's: the
   * visit stamps it seen, and a parent that loads after that (one on another
   * computer, at startup) must not count the visit.
   */
  readonly seenAtWhenOpened?: { readonly value: string | undefined } | undefined;
  readonly now: string;
}): boolean | null {
  const found = input.entries.find((entry) => entry.threadKey === input.openKey);
  if (found !== undefined) {
    const open =
      input.seenAtWhenOpened === undefined
        ? found
        : { ...found, seenAt: input.seenAtWhenOpened.value };
    const parentKey = input.parentKeyOf(found);
    if (parentKey === null || parentKey === found.threadKey) return true;
    const parent = input.entries.find((entry) => entry.threadKey === parentKey);
    if (parent !== undefined) return !hasLeftLiveFamily(open, parent, input.now);
    // Left on its own word or its own reading, whatever the parent's: decided.
    return hasLeftLiveFamily(open, { seenAt: undefined }, input.now) ? false : null;
  }
  // A child on a computer this app can't see, read through the link.
  for (const parent of input.entries) {
    const child = input
      .remoteChildrenOf(parent)
      .find((remote) => remote.threadKey === input.openKey);
    if (child !== undefined) return !hasLeftLiveFamily(child, parent, input.now);
  }
  return null;
}

/**
 * A parent's open family: the members the sidebar draws under its row and
 * the family tabs show. One rule
 * for both, so they never disagree. Null when the parent heads no live
 * family (wrapped, or no members left).
 */
export function liveFamilyOf<E extends InboxFamilyEntry>(input: {
  readonly parent: E;
  /** Its attached children, in any order. */
  readonly children: readonly E[];
  /** Its children on computers this app can't see. */
  readonly remoteChildren: readonly InboxRemoteChild[];
  /** See {@link isLiveFamilyMember}. */
  readonly heldOpenKey: string | null;
  readonly now: string;
}): { readonly children: E[]; readonly remoteChildren: InboxRemoteChild[] } | null {
  if (!headsLiveFamily(input.parent, input.remoteChildren)) return null;
  const children = sortFamilyChildren(input.children, input.parent.thread.childOrder).filter(
    (child) => isLiveFamilyMember(child, input.parent, input),
  );
  // One held open in the chat (read through the link) stays, as a child here does.
  const remoteChildren = input.remoteChildren.filter((child) =>
    isLiveFamilyMember(child, input.parent, input),
  );
  return children.length === 0 && remoteChildren.length === 0 ? null : { children, remoteChildren };
}

export function createInboxRowCache<E extends InboxFamilyEntry>() {
  return {
    live: new WeakMap<E, InboxLiveRow<E>>(),
    done: new WeakMap<E, InboxDoneRow<E>>(),
  };
}

export function buildInboxSections<E extends InboxFamilyEntry>(input: {
  readonly rowCache?: ReturnType<typeof createInboxRowCache<E>>;
  readonly index?: Pick<ReadonlyMap<string, E>, "get" | "has">;
  readonly entries: readonly E[];
  readonly parentKeyOf: (entry: E) => string | null;
  readonly placedParentKeyOf?: ((entry: E) => string | null) | undefined;
  readonly inScope: (entry: E) => boolean;
  readonly standsAlone?: ((child: E, parent: E) => boolean) | undefined;
  readonly remoteChildrenOf?: ((parent: E) => readonly InboxRemoteChild[]) | undefined;
  readonly isFamilyOpen: (parentKey: string) => boolean;
  readonly activeThreadKey: string | null;
  /** The open thread its family held when the user opened it; see {@link isLiveFamilyMember}. */
  readonly heldOpenKey: string | null;
  /** The inbox clock, for {@link hasLeftLiveFamily}. */
  readonly now: string;
  readonly sortLive: (entries: readonly E[]) => E[];
  readonly sortDone: (entries: readonly E[]) => E[];
}): {
  readonly live: InboxLiveRow<E>[];
  readonly done: InboxDoneRow<E>[];
  /** Children on computers this app can't see that left a live family, newest wrap first. */
  readonly doneRemote: InboxDoneRemoteRow<E>[];
} {
  const entryByKey =
    input.index ?? new Map(input.entries.map((entry) => [entry.threadKey, entry] as const));
  const parentOf = (entry: E): E | null => {
    const parentKey = input.parentKeyOf(entry);
    if (parentKey === null || parentKey === entry.threadKey) return null;
    return entryByKey.get(parentKey) ?? null;
  };
  const remoteChildrenOf = (parent: E): readonly InboxRemoteChild[] => {
    const remote = input.remoteChildrenOf?.(parent) ?? [];
    return remote.length === 0
      ? remote
      : remote.filter((child) => !entryByKey.has(child.threadKey));
  };
  // A wrapped parent whose children on a computer this app can't see still
  // work or need the user stays live: those children have no row of their
  // own to stand on, unlike its children here.
  const wrapped = (entry: E): boolean =>
    entry.isDone && !headsLiveFamily(entry, remoteChildrenOf(entry));
  const childrenByParentKey = new Map<string, E[]>();
  for (const entry of input.entries) {
    const parent = parentOf(entry);
    if (parent === null) continue;
    const siblings = childrenByParentKey.get(parent.threadKey) ?? [];
    siblings.push(entry);
    childrenByParentKey.set(parent.threadKey, siblings);
  }
  for (const [parentKey, siblings] of childrenByParentKey) {
    childrenByParentKey.set(
      parentKey,
      sortFamilyChildren(siblings, entryByKey.get(parentKey)?.thread.childOrder),
    );
  }

  // Threads the user put under another: one level, so a thread that sits under
  // one itself takes none.
  const placedParentOf = (entry: E): E | null => {
    const key = input.placedParentKeyOf?.(entry) ?? null;
    if (key === null || key === entry.threadKey || parentOf(entry) !== null) return null;
    return entryByKey.get(key) ?? null;
  };
  const placedByParentKey = new Map<string, E[]>();
  const placedKeys = new Set<string>();
  const wrappedPlaceByKey = new Map<string, E>();
  for (const entry of input.entries) {
    const under = placedParentOf(entry);
    if (under === null || parentOf(under) !== null || placedParentOf(under) !== null) continue;
    if (!input.inScope(under)) continue;
    if (wrapped(under)) {
      wrappedPlaceByKey.set(entry.threadKey, under);
      continue;
    }
    placedKeys.add(entry.threadKey);
    const siblings = placedByParentKey.get(under.threadKey) ?? [];
    siblings.push(entry);
    placedByParentKey.set(under.threadKey, siblings);
  }

  const liveHeads: E[] = [];
  const doneHeads: E[] = [];
  const wrappedParentByKey = new Map<string, E>();
  const scopedOutParentByKey = new Map<string, E>();
  const liveParentByKey = new Map<string, E>();
  for (const entry of input.entries) {
    const parent = parentOf(entry);
    if (parent === null) {
      // Drawn under the thread the user put it under.
      if (placedKeys.has(entry.threadKey) || !input.inScope(entry)) continue;
      (wrapped(entry) ? doneHeads : liveHeads).push(entry);
      continue;
    }
    if (placedKeys.has(parent.threadKey)) {
      // It comes along with its parent. Finished with, it moves to Wrapped,
      // unless its parent is wrapped too: then they stay together.
      if (!wrapped(parent) && !isLiveFamilyMember(entry, parent, input)) {
        doneHeads.push(entry);
        liveParentByKey.set(entry.threadKey, parent);
      }
      continue;
    }
    if (!input.inScope(parent)) {
      // The scope hides its parent but keeps it: a row of its own.
      if (input.standsAlone?.(entry, parent) === true) {
        (entry.isDone ? doneHeads : liveHeads).push(entry);
        scopedOutParentByKey.set(entry.threadKey, parent);
      }
      continue;
    }
    if (!wrapped(parent)) {
      // Finished with, it moves to Wrapped; otherwise it is in the family.
      if (!isLiveFamilyMember(entry, parent, input)) {
        doneHeads.push(entry);
        liveParentByKey.set(entry.threadKey, parent);
      }
      continue;
    }
    // Inside its wrapped parent: not a row of its own.
    if (entry.isDone) continue;
    liveHeads.push(entry);
    wrappedParentByKey.set(entry.threadKey, parent);
  }

  const doneRemote: InboxDoneRemoteRow<E>[] = [];
  const staysInSight = (child: InboxFamilyStatus & { readonly threadKey: string }) =>
    isChildThreadNeedingYou(child) || child.threadKey === input.activeThreadKey;
  /** The threads one the user put somewhere started, which are drawn under it there. */
  const comesAlong = (starter: E) => {
    const own = childrenByParentKey.get(starter.threadKey) ?? [];
    const remote = remoteChildrenOf(starter);
    // Wrapped, it has no row in Wrapped to hold them, so all of them stay here.
    if (wrapped(starter)) return { children: own, remoteChildren: remote };
    const remoteChildren: InboxRemoteChild[] = [];
    for (const child of remote) {
      if (isLiveFamilyMember(child, starter, input)) remoteChildren.push(child);
      else doneRemote.push({ child, startedBy: starter });
    }
    return {
      children: own.filter((child) => !liveParentByKey.has(child.threadKey)),
      remoteChildren,
    };
  };
  const live = input.sortLive(liveHeads).map((entry): InboxLiveRow<E> => {
    const startedFrom = wrappedParentByKey.get(entry.threadKey) ?? null;
    const wrappedParent = startedFrom ?? wrappedPlaceByKey.get(entry.threadKey) ?? null;
    const scopedOutParent = scopedOutParentByKey.get(entry.threadKey) ?? null;
    const heads = startedFrom === null && scopedOutParent === null;
    const remote = heads ? remoteChildrenOf(entry) : [];
    const placed = heads ? (placedByParentKey.get(entry.threadKey) ?? []) : [];
    if (
      heads &&
      wrappedParent === null &&
      remote.length === 0 &&
      placed.length === 0 &&
      !childrenByParentKey.has(entry.threadKey)
    ) {
      const cached = input.rowCache?.live.get(entry);
      if (cached) return cached;
      const row = {
        entry,
        children: [],
        shownChildren: [],
        remoteChildren: [],
        shownRemoteChildren: [],
        childShortTitles: NO_SHORT_TITLES,
        wrappedParent,
        scopedOutParent,
      };
      input.rowCache?.live.set(entry, row);
      return row;
    }
    const started = heads
      ? (childrenByParentKey.get(entry.threadKey) ?? []).filter(
          (child) => !liveParentByKey.has(child.threadKey),
        )
      : [];
    const startedRemote: InboxRemoteChild[] = [];
    for (const child of remote) {
      // One held open in the chat (read through the link) stays, as a child here does.
      if (isLiveFamilyMember(child, entry, input)) startedRemote.push(child);
      else doneRemote.push({ child, startedBy: entry });
    }
    const open = input.isFamilyOpen(entry.threadKey);
    let children: readonly E[] = started;
    let remoteChildren: readonly InboxRemoteChild[] = startedRemote;
    let childShortTitles = childShortTitlesOf(started, startedRemote);
    let placement: InboxRowPlacement | undefined;
    if (placed.length > 0) {
      const starterKeyByKey = new Map<string, string>();
      const placedHere = new Set(placed.map((child) => child.threadKey));
      const nestedRemote: InboxRemoteChild[] = [];
      const shortTitles = new Map(childShortTitles);
      children = sortFamilyChildren([...started, ...placed], entry.thread.childOrder).flatMap(
        (child) => {
          if (!placedHere.has(child.threadKey)) return [child];
          const along = comesAlong(child);
          for (const { threadKey } of [...along.children, ...along.remoteChildren]) {
            starterKeyByKey.set(threadKey, child.threadKey);
          }
          for (const [key, title] of childShortTitlesOf(along.children, along.remoteChildren)) {
            shortTitles.set(key, title);
          }
          nestedRemote.push(...along.remoteChildren);
          return [child, ...along.children];
        },
      );
      remoteChildren = [...startedRemote, ...nestedRemote];
      childShortTitles = shortTitles;
      placement = { placedKeys: placedHere, starterKeyByKey };
    }
    const shownRemoteChildren = open ? remoteChildren : remoteChildren.filter(staysInSight);
    let shownChildren = open ? children : children.filter(staysInSight);
    if (!open && placement !== undefined) {
      // One shown under the thread that started it shows that thread too.
      const { starterKeyByKey } = placement;
      const starters = new Set(
        [...shownChildren, ...shownRemoteChildren].map((child) =>
          starterKeyByKey.get(child.threadKey),
        ),
      );
      shownChildren = children.filter(
        (child) => staysInSight(child) || starters.has(child.threadKey),
      );
    }
    return {
      entry,
      children,
      ...(placement !== undefined ? { placement } : {}),
      shownChildren,
      remoteChildren,
      shownRemoteChildren,
      childShortTitles,
      wrappedParent,
      scopedOutParent,
    };
  });
  const done = input.sortDone(doneHeads).map((entry): InboxDoneRow<E> => {
    const startedBy =
      liveParentByKey.get(entry.threadKey) ?? scopedOutParentByKey.get(entry.threadKey) ?? null;
    const standsApart = startedBy !== null;
    const placedUnder = wrappedPlaceByKey.get(entry.threadKey);
    const remoteChildren = standsApart ? [] : remoteChildrenOf(entry);
    if (
      !standsApart &&
      placedUnder === undefined &&
      !remoteChildren.length &&
      !childrenByParentKey.has(entry.threadKey)
    ) {
      const cached = input.rowCache?.done.get(entry);
      if (cached) return cached;
      const row = {
        entry,
        children: [],
        remoteChildren,
        childShortTitles: NO_SHORT_TITLES,
        openChild: null,
        startedBy,
      };
      input.rowCache?.done.set(entry, row);
      return row;
    }
    const children = standsApart ? [] : (childrenByParentKey.get(entry.threadKey) ?? []);
    return {
      entry,
      children,
      remoteChildren,
      childShortTitles: childShortTitlesOf(children, remoteChildren),
      openChild:
        children.find((child) => child.isDone && child.threadKey === input.activeThreadKey) ?? null,
      startedBy,
      ...(placedUnder !== undefined ? { placedUnder } : {}),
    };
  });
  doneRemote.sort(
    (left, right) =>
      (toSortableTimestamp(right.child.settledAt ?? undefined) ?? 0) -
      (toSortableTimestamp(left.child.settledAt ?? undefined) ?? 0),
  );
  return { live, done, doneRemote };
}

/**
 * The line that hangs from a thread past the ones its agent started: `elbow`
 * turns in to this row, `passes` goes on down to a later one.
 */
export interface InboxFamilyLine {
  readonly elbow: boolean;
  readonly passes: boolean;
}

/** One row drawn under a live row: a thread, or a child on a computer this app can't see. */
export type InboxFamilyRow<E extends InboxFamilyEntry> = (
  | { readonly kind: "thread"; readonly child: E }
  | { readonly kind: "remote"; readonly child: InboxRemoteChild }
) & {
  /** The line from the thread at the top. */
  readonly line: InboxFamilyLine;
  /** For one a thread the user put here started: that thread's line. It sits one step further in. */
  readonly starterLine: InboxFamilyLine | null;
  /** The user put it here; the thread above didn't start it, so no line turns in to it. */
  readonly placed: boolean;
};

/** The thread a drawn row sits under, or null for a top-level one (or one that isn't drawn). */
export function drawnParentKey(
  rows: readonly InboxLiveRow<InboxFamilyEntry>[],
  threadKey: string,
): string | null {
  const row = rows.find((candidate) =>
    candidate.children.some((child) => child.threadKey === threadKey),
  );
  return row === undefined
    ? null
    : (row.placement?.starterKeyByKey.get(threadKey) ?? row.entry.threadKey);
}

/**
 * The rows drawn under a live row, top to bottom, with the line that tells the
 * threads an agent started from the ones the user put there: it turns in to
 * each it started, passes the others by, and ends at the last one.
 */
export function inboxFamilyRows<E extends InboxFamilyEntry>(
  row: Pick<InboxLiveRow<E>, "shownChildren" | "shownRemoteChildren" | "placement">,
): InboxFamilyRow<E>[] {
  const starterKeyOf = (key: string) => row.placement?.starterKeyByKey.get(key) ?? null;
  const isPlaced = (key: string) => row.placement?.placedKeys.has(key) === true;
  const drawn: (
    | { readonly kind: "thread"; readonly child: E }
    | { readonly kind: "remote"; readonly child: InboxRemoteChild }
  )[] = row.shownChildren.map((child) => ({ kind: "thread", child }) as const);
  for (const child of row.shownRemoteChildren) {
    const starterKey = starterKeyOf(child.threadKey);
    // After the last of the threads its starter started here, or at the end.
    const after =
      starterKey === null
        ? -1
        : drawn.findLastIndex(
            (other) =>
              other.child.threadKey === starterKey ||
              starterKeyOf(other.child.threadKey) === starterKey,
          );
    drawn.splice(after === -1 ? drawn.length : after + 1, 0, { kind: "remote", child });
  }
  const isStarted = (key: string) => !isPlaced(key) && starterKeyOf(key) === null;
  const lastStarted = drawn.findLastIndex(({ child }) => isStarted(child.threadKey));
  return drawn.map((item, index) => {
    const key = item.child.threadKey;
    const starterKey = starterKeyOf(key);
    return {
      ...item,
      line: { elbow: isStarted(key), passes: index < lastStarted },
      starterLine:
        starterKey === null
          ? null
          : {
              elbow: true,
              passes: drawn
                .slice(index + 1)
                .some((other) => starterKeyOf(other.child.threadKey) === starterKey),
            },
      placed: isPlaced(key),
    };
  });
}

/** One row of the Wrapped shelf: a thread this app has, or a child on a computer it can't see. */
export type WrappedShelfRow<E extends InboxFamilyEntry> =
  | { readonly kind: "thread"; readonly key: string; readonly row: InboxDoneRow<E> }
  | { readonly kind: "remote"; readonly key: string; readonly row: InboxDoneRemoteRow<E> };

/**
 * The Wrapped shelf's rows, newest wrap first: the wrapped threads in their
 * order, with the remote children that left a live family placed among them
 * by when each wrapped. Both lists come sorted that way.
 */
export function mergeWrappedShelfRows<E extends InboxFamilyEntry>(
  done: readonly InboxDoneRow<E>[],
  doneRemote: readonly InboxDoneRemoteRow<E>[],
  doneAtOf: (row: InboxDoneRow<E>) => string | null,
): WrappedShelfRow<E>[] {
  const rows: WrappedShelfRow<E>[] = [];
  let remoteIndex = 0;
  const wrappedMs = (at: string | null) => toSortableTimestamp(at ?? undefined) ?? 0;
  for (const row of done) {
    const at = wrappedMs(doneAtOf(row));
    while (true) {
      const remote = doneRemote[remoteIndex];
      if (remote === undefined || wrappedMs(remote.child.settledAt) <= at) break;
      rows.push({ kind: "remote", key: remote.child.threadKey, row: remote });
      remoteIndex += 1;
    }
    rows.push({ kind: "thread", key: row.entry.threadKey, row });
  }
  for (const remote of doneRemote.slice(remoteIndex)) {
    rows.push({ kind: "remote", key: remote.child.threadKey, row: remote });
  }
  return rows;
}

/** When a Wrapped shelf row wrapped: its day label and its "today" count read this. */
export function wrappedShelfRowDoneAt<E extends InboxFamilyEntry>(
  row: WrappedShelfRow<E>,
  doneAtOf: (row: InboxDoneRow<E>) => string | null,
): string | null {
  return row.kind === "thread" ? doneAtOf(row.row) : row.row.child.settledAt;
}

/** Whether a live row earns a seat past the fold: it or a live child shows a status. */
export function inboxLiveRowHasAttention(row: InboxLiveRow<InboxFamilyEntry>): boolean {
  const hasStatus = (child: InboxFamilyStatus) => !child.isDone && child.status !== null;
  return (
    row.entry.status !== null || row.children.some(hasStatus) || row.remoteChildren.some(hasStatus)
  );
}

/**
 * Whether a live row's family holds the thread open in the chat. Such a row
 * never folds away: opening a quiet or wrapped child must not hide the whole
 * family it sits in.
 */
export function inboxLiveRowHoldsOpenChild(
  row: InboxLiveRow<InboxFamilyEntry>,
  activeThreadKey: string | null,
): boolean {
  return (
    activeThreadKey !== null &&
    (row.children.some((child) => child.threadKey === activeThreadKey) ||
      row.remoteChildren.some((child) => child.threadKey === activeThreadKey))
  );
}

/**
 * Whether a live row is a thread, or holds it in its family: the thread open
 * in the chat, or the one being renamed. False for a null key.
 */
export function inboxLiveRowHolds(
  row: InboxLiveRow<InboxFamilyEntry>,
  threadKey: string | null,
): boolean {
  return (
    threadKey !== null &&
    (row.entry.threadKey === threadKey || inboxLiveRowHoldsOpenChild(row, threadKey))
  );
}

/**
 * The Wrapped rows shown at rest: the first `limit`, plus any past them that
 * is the thread open in the chat or holds it. Order never changes.
 */
export function windowInboxDoneRows<E extends InboxFamilyEntry>(
  rows: readonly WrappedShelfRow<E>[],
  limit: number,
  activeThreadKey: string | null,
): WrappedShelfRow<E>[] {
  return rows.filter(
    (row, index) =>
      index < limit ||
      (row.kind === "thread" &&
        (row.row.openChild !== null || row.row.entry.threadKey === activeThreadKey)) ||
      (row.kind === "remote" && row.row.child.threadKey === activeThreadKey),
  );
}

/** One live row as the fold's room budget sees it. */
export interface InboxFoldRowCost {
  /** Pinned: always drawn, and takes no seat. */
  readonly pinned: boolean;
  /** Drawn past the fold anyway (a status, the thread open in the chat), though it takes a seat. */
  readonly alwaysShown: boolean;
  /** Its own row's height as drawn; 0 when a folded group hides it. */
  readonly costPx: number;
  /** Its shown children's height; 0 when it has none or a folded group hides it. */
  readonly childrenPx: number;
  /** Its group while the list is grouped, else null. A group's header is drawn with its first shown row. */
  readonly groupKey: string | null;
}

/**
 * How many quiet live rows rest unfolded: as many as fit the column, and
 * never fewer than `minimum`. Walks the rows in list order the way the fold
 * does (`windowInboxThreads`): rows always drawn are charged first, then
 * each quiet row in turn, with its group's header when it is the group's
 * first shown row, until the next one would overflow `roomPx`. A row that
 * fits brings its shown children even past the room: opening a family must
 * never fold the family away. `roomPx` is
 * the column's height for live rows with the Wrapped shelf closed;
 * `reservedPx` is what else will stand in it (the wrapped rows a closed shelf
 * keeps). Costs must not depend on how many rows the fold shows, or the fold
 * would chase its own result.
 */
export function resolveInboxLiveFoldLimit(input: {
  readonly rows: readonly InboxFoldRowCost[];
  readonly roomPx: number | null;
  readonly groupHeaderPx: number;
  readonly reservedPx: number;
  readonly minimum: number;
}): number {
  if (input.roomPx === null) return input.minimum;
  let usedPx = input.reservedPx;
  const shownGroups = new Set<string>();
  const show = (row: InboxFoldRowCost) => {
    usedPx += row.costPx;
    if (row.groupKey !== null && !shownGroups.has(row.groupKey)) {
      shownGroups.add(row.groupKey);
      usedPx += input.groupHeaderPx;
    }
  };
  for (const row of input.rows) {
    if (row.pinned || row.alwaysShown) {
      show(row);
      usedPx += row.childrenPx;
    }
  }
  let limit = 0;
  for (const row of input.rows) {
    if (row.pinned) continue;
    if (!row.alwaysShown) {
      show(row);
      if (usedPx > input.roomPx) break;
      usedPx += row.childrenPx;
    }
    limit += 1;
  }
  return Math.max(input.minimum, limit);
}

/** The day groups the open Wrapped shelf sorts its rows under, newest first. */
export type WrappedDayGroup = "today" | "yesterday" | "week" | "month" | "older";

export const WRAPPED_DAY_GROUP_LABELS: Readonly<Record<WrappedDayGroup, string>> = {
  today: "Today",
  yesterday: "Yesterday",
  week: "Last 7 days",
  month: "Last 30 days",
  older: "Older",
};

/**
 * Which day group a wrap-up time falls in, by the viewer's calendar. "Last 7
 * days" and "Last 30 days" count today, so they hold the five and the 23 days
 * before yesterday. A missing or unreadable time is Older.
 */
export function wrappedDayGroupOf(doneAt: string | null, todayStartMs: number): WrappedDayGroup {
  const doneMs = doneAt === null ? Number.NaN : Date.parse(doneAt);
  if (Number.isNaN(doneMs)) return "older";
  if (doneMs >= todayStartMs) return "today";
  if (doneMs >= startOfLocalDayMs(todayStartMs, 1)) return "yesterday";
  if (doneMs >= startOfLocalDayMs(todayStartMs, 6)) return "week";
  if (doneMs >= startOfLocalDayMs(todayStartMs, 29)) return "month";
  return "older";
}

/**
 * The open shelf's day labels, one slot per row: the group on the first row
 * of each run, null on the rest. Rows come newest first; a row in a different
 * group from the row above starts a run, so a row out of order repeats a
 * label rather than hiding one.
 */
export function labelWrappedRowsByDay<R>(
  rows: readonly R[],
  doneAtOf: (row: R) => string | null,
  todayStartMs: number,
): (WrappedDayGroup | null)[] {
  let previous: WrappedDayGroup | null = null;
  return rows.map((row) => {
    const group = wrappedDayGroupOf(doneAtOf(row), todayStartMs);
    if (group === previous) return null;
    previous = group;
    return group;
  });
}

/** The thread keys of the rows a live row draws, in order: it, then its shown children. */
export function inboxLiveRowThreadKeys(row: InboxLiveRow<InboxFamilyEntry>): string[] {
  return [row.entry.threadKey, ...row.shownChildren.map((child) => child.threadKey)];
}

/** Dots past this fold into "+N". */
export const CHILD_THREAD_SUMMARY_DOT_LIMIT = 8;

/** A family's summary line: a dot per child, then what matters most. */
export interface ChildThreadsSummary {
  readonly count: number;
  /** Each shown child's status dot class; null draws it grey (finished or wrapped). */
  readonly dots: ReadonlyArray<string | null>;
  readonly hiddenDotCount: number;
  /** Without a highlight: every child finished, rather than being out of reach. */
  readonly finished: boolean;
  /** The one count the line names after "N threads"; null when there is none. */
  readonly highlight: {
    readonly kind: "needs-you" | "failed" | "working";
    readonly count: number;
  } | null;
}

export function summarizeChildThreads<T extends InboxFamilyStatus>(
  children: ReadonlyArray<T>,
): ChildThreadsSummary {
  const dotOf = (child: InboxFamilyStatus) =>
    child.isDone || child.status === null ? null : child.status.dotClass;
  const needsYou = children.filter(isChildThreadNeedingYou).length;
  const failed = children.filter(
    (child) => !child.isDone && child.status?.label === "Failed",
  ).length;
  const working = children.filter(isChildThreadWorking).length;
  return {
    count: children.length,
    dots: children.slice(0, CHILD_THREAD_SUMMARY_DOT_LIMIT).map(dotOf),
    hiddenDotCount: Math.max(0, children.length - CHILD_THREAD_SUMMARY_DOT_LIMIT),
    finished: !children.some((child) => !child.isDone && child.outOfReach === true),
    highlight:
      needsYou > 0
        ? { kind: "needs-you", count: needsYou }
        : failed > 0
          ? { kind: "failed", count: failed }
          : working > 0
            ? { kind: "working", count: working }
            : null,
  };
}

/** "3 threads", "1 thread". */
export function formatChildThreadCount(count: number): string {
  return `${count} ${count === 1 ? "thread" : "threads"}`;
}

/** The highlight's words: "1 needs you", "2 failed", "3 working". */
export function formatChildThreadsHighlight(
  highlight: NonNullable<ChildThreadsSummary["highlight"]>,
): string {
  switch (highlight.kind) {
    case "needs-you":
      return `${highlight.count} needs you`;
    case "failed":
      return `${highlight.count} failed`;
    case "working":
      return `${highlight.count} working`;
  }
}

/**
 * The summary line as text: "3 threads · 1 needs you", "3 threads finished", or
 * "3 threads" when their computer is out of reach.
 */
export function childThreadsSummaryText(summary: ChildThreadsSummary): string {
  const count = formatChildThreadCount(summary.count);
  if (summary.highlight === null) return summary.finished ? `${count} finished` : count;
  return `${count} · ${formatChildThreadsHighlight(summary.highlight)}`;
}

/** A parent's hover card line: "Threads: 3 · 1 needs you", or "Threads: 3". */
export function childThreadsHoverLine(summary: ChildThreadsSummary): string {
  return summary.highlight === null
    ? `Threads: ${summary.count}`
    : `Threads: ${summary.count} · ${formatChildThreadsHighlight(summary.highlight)}`;
}

// ── Families across computers ────────────────────────────────────────
//
// A thread an agent on one computer started on another belongs to its
// parent's family. Where the app has the
// child's computer, the child row is the real thread. Where it doesn't, the
// parent's own record of the child stands in for it, with its last known
// status, and so does a start that has no thread there yet.

const REMOTE_THREAD_PHASES: readonly AgentThreadStatusWord[] = [
  "working",
  "needs the user",
  "waiting",
  "failed",
  "idle",
  "wrapped",
];

const REMOTE_PHASE_PILLS: Record<InboxRemoteChildPhase, ThreadStatusPill | null> = {
  working: {
    label: "Working",
    colorClass: "text-primary-readable",
    dotClass: THREAD_STATUS_DOT_CLASSES.blue,
    pulse: true,
  },
  "needs the user": {
    label: "Awaiting Input",
    colorClass: "text-amber-600 dark:text-amber-300/90",
    dotClass: THREAD_STATUS_DOT_CLASSES.amber,
    pulse: false,
  },
  waiting: {
    label: "Waiting",
    colorClass: WAITING_STATUS_TONE,
    dotClass: THREAD_STATUS_DOT_CLASSES.cyan,
    pulse: true,
  },
  failed: {
    label: "Failed",
    colorClass: "text-red-600 dark:text-red-400/90",
    dotClass: THREAD_STATUS_DOT_CLASSES.red,
    pulse: false,
  },
  idle: null,
  wrapped: null,
  sending: {
    label: "Starting",
    colorClass: "text-primary-readable",
    dotClass: THREAD_STATUS_DOT_CLASSES.blue,
    pulse: true,
  },
  accepted: {
    label: "Starting",
    colorClass: "text-primary-readable",
    dotClass: THREAD_STATUS_DOT_CLASSES.blue,
    pulse: true,
  },
  // Its computer waits for the user's Allow: the user is who it waits on.
  awaiting_approval: {
    label: "Pending Approval",
    colorClass: "text-amber-600 dark:text-amber-300/90",
    dotClass: THREAD_STATUS_DOT_CLASSES.amber,
    pulse: false,
  },
  setting_up: {
    label: "Starting",
    colorClass: "text-primary-readable",
    dotClass: THREAD_STATUS_DOT_CLASSES.blue,
    pulse: true,
  },
};

/**
 * A parent's children the app has no thread for, from the parent's record:
 * its children on computers this app can't see (`remoteChildren`, then
 * `remoteChildStarts`), then the ones it started here whose thread isn't in
 * the list (`localChildStarts`, shown as setting up). A child on a computer
 * whose threads the app has is left out: its thread speaks for it, or it is
 * gone there. So is a start that computer already took, since its thread
 * shows up there; a start it hasn't taken yet has no thread anywhere, so it
 * stays. A child started here stands in until its own thread is in the list
 * (`hasThread`), whichever of the two arrives first. `computerLabel` names a
 * computer the way this app knows it, falling back to the name the parent
 * last heard.
 */
export function resolveRemoteFamilyChildren(input: {
  readonly parent: Pick<
    SidebarThreadSummary,
    "id" | "environmentId" | "remoteChildren" | "remoteChildStarts" | "localChildStarts"
  >;
  readonly canSeeComputer: (environmentId: EnvironmentId) => boolean;
  readonly computerLabel: (environmentId: EnvironmentId, lastKnown: string) => string;
  readonly hasThread: (threadId: ThreadId) => boolean;
  /** How a child there files (see remoteChildEntry). */
  readonly filing: RemoteChildFilingOptions;
}): InboxRemoteChild[] {
  const children = (input.parent.remoteChildren ?? []).flatMap((child): InboxRemoteChild[] =>
    input.canSeeComputer(child.environmentId)
      ? []
      : [
          {
            ...remoteChildEntry(
              child,
              input.computerLabel(child.environmentId, child.label),
              input.filing,
            ),
            parentRef: scopeThreadRef(input.parent.environmentId, input.parent.id),
          },
        ],
  );
  const starts = (input.parent.remoteChildStarts ?? [])
    .filter((start) => !(start.status === "accepted" && input.canSeeComputer(start.environmentId)))
    .toSorted(
      (left, right) =>
        (toSortableTimestamp(left.createdAt) ?? 0) - (toSortableTimestamp(right.createdAt) ?? 0),
    )
    .map((start): InboxRemoteChild => ({
      threadKey: `start:${start.environmentId}:${start.requestId}`,
      environmentId: start.environmentId,
      threadId: null,
      computerLabel: input.computerLabel(start.environmentId, start.label),
      title: start.title,
      phase: start.status,
      status: REMOTE_PHASE_PILLS[start.status],
      isDone: false,
      settledAt: null,
    }));
  const settingUp = (input.parent.localChildStarts ?? [])
    .filter((child) => !input.hasThread(child.childThreadId))
    .map((child): InboxRemoteChild => ({
      threadKey: `setup:${child.requestId}`,
      environmentId: input.parent.environmentId,
      threadId: null,
      computerLabel: input.computerLabel(input.parent.environmentId, "This computer"),
      title: child.title,
      phase: "setting_up",
      status: REMOTE_PHASE_PILLS.setting_up,
      isDone: false,
      settledAt: null,
    }));
  return [...children, ...starts, ...settingUp];
}

/**
 * How a child on another computer is doing, as its parent last heard: its
 * status word (an unknown one reads as idle, the way the parent's own tools
 * read it) and the pill for it.
 */
export function remoteChildStanding(child: Pick<FamilyRemoteChild, "cachedStatus">): {
  readonly phase: AgentThreadStatusWord;
  readonly status: ThreadStatusPill | null;
} {
  const phase = REMOTE_THREAD_PHASES.find((word) => word === child.cachedStatus) ?? "idle";
  return { phase, status: REMOTE_PHASE_PILLS[phase] };
}

/** What decides how a child on a computer this app can't see files. */
export interface RemoteChildFilingOptions {
  /** The inbox clock. */
  readonly now: string;
  /** "Wrap up finished child threads": one whose answer went back counts as done. */
  readonly wrapUpOnFinish: boolean;
  /** "Wrap up idle threads": how long one sits quiet before it files itself; null: never. */
  readonly autoDoneAfterDays: number | null;
  /**
   * The parent's computer still links to that one (false only once this app
   * knows the link is gone): nothing more will be heard of a child there
   * otherwise.
   */
  readonly linked: (environmentId: EnvironmentId) => boolean;
}

/**
 * A child on a computer this app can't see, from its parent's record: its
 * last known status, under `computerLabel`, filed by what that computer says
 * ({@link isRemoteChildDone}). From an older computer, which says nothing of
 * filing and only how a child is doing while a request to it is open, a
 * quiet child no request is open to counts as finished.
 */
export function remoteChildEntry(
  child: FamilyRemoteChild,
  computerLabel: string,
  options: RemoteChildFilingOptions,
): InboxRemoteChild {
  const { phase, status } = remoteChildStanding(child);
  const linked = options.linked(child.environmentId);
  const base = {
    threadKey: scopedThreadKey(scopeThreadRef(child.environmentId, child.threadId)),
    environmentId: child.environmentId,
    threadId: child.threadId,
    computerLabel,
    title: child.title,
    phase,
    // With its link gone, its last word is history, not news.
    status: linked ? status : null,
    ...(linked ? {} : { unlinked: true as const }),
    ...(linked && child.filing?.leftRunning?.length
      ? { leftRunning: child.filing.leftRunning }
      : {}),
  };
  const filing = child.filing;
  if (filing === undefined) {
    const own = child.override ?? null;
    const ownStands = own !== null && Date.parse(own.at) >= Date.parse(child.updatedAt);
    const isDone = ownStands
      ? own.state === "done"
      : phase === "wrapped" ||
        !linked ||
        (options.wrapUpOnFinish &&
          child.followed === false &&
          (phase === "idle" || phase === "failed"));
    return {
      ...base,
      isDone,
      settledAt: ownStands && own.state === "done" ? own.at : child.updatedAt,
      wrappedByUser: ownStands && own.state === "done",
      canWrap: isDone || !linked || !isRemoteChildHeld(phase, undefined),
    };
  }
  const override = mergeThreadDoneOverride(child.override, filing.override);
  const own = child.override;
  const isDone = isRemoteChildDone({
    phase,
    filing,
    override,
    unsentWordHere: own !== undefined && override === own && filing.override?.at !== own.at,
    linked,
    now: options.now,
    wrapUpOnFinish: options.wrapUpOnFinish,
    autoDoneAfterDays: options.autoDoneAfterDays,
  });
  const wrappedByUser =
    filing.archived ||
    (override?.state === "done" &&
      (!linked || Date.parse(override.at) >= Date.parse(filing.lastActivityAt)));
  return {
    ...base,
    isDone,
    // When its work there ended, or the user's word on it: what the parent
    // must have been seen after for it to leave the family.
    settledAt: wrappedByUser && override !== null ? override.at : filing.lastActivityAt,
    seenAt: filing.seenAt ?? undefined,
    deliveredAt: filing.handedBackAt,
    wrappedByUser,
    // Archived there, nothing here can bring it back.
    canWrap: !filing.archived && (isDone || !linked || !isRemoteChildHeld(phase, filing)),
  };
}

/**
 * What a remote child's row says about where it stands: a thread's status
 * word ("working", "needs you"), or, before there is a thread, how far its
 * start got ("Waiting for Mac mini to allow it").
 */
export function remoteChildStatusText(
  child: Pick<InboxRemoteChild, "phase" | "computerLabel">,
): string {
  switch (child.phase) {
    case "sending":
      return `Sending to ${child.computerLabel}`;
    case "accepted":
      return `Starting on ${child.computerLabel}`;
    case "awaiting_approval":
      return `Waiting for ${child.computerLabel} to allow it`;
    case "setting_up":
      return "Setting up";
    case "needs the user":
      return "needs you";
    default:
      return child.phase;
  }
}

// ── Grouping ─────────────────────────────────────────────────────────
//
// The live list can be shown under a header per project or per computer
// (the "Group" choice in the scope menu). Grouping runs over the rows the
// family rules built, so a family goes where its parent goes, and it never
// reorders rows inside a group: pins keep leading. Wrapped stays one flat
// section below.

/** One group of live rows, keyed by what the rows share. */
export interface InboxRowGroup<R> {
  readonly key: string;
  readonly rows: readonly R[];
}

/**
 * The rows split into groups by `groupKeyOf`, each group placed where its
 * first row stood in the list and keeping the rows' order.
 */
export function groupInboxLiveRows<R>(
  rows: readonly R[],
  groupKeyOf: (row: R) => string,
): InboxRowGroup<R>[] {
  const rowsByKey = new Map<string, R[]>();
  for (const row of rows) {
    const key = groupKeyOf(row);
    const groupRows = rowsByKey.get(key);
    if (groupRows) {
      groupRows.push(row);
    } else {
      rowsByKey.set(key, [row]);
    }
  }
  return [...rowsByKey].map(([key, groupRows]) => ({ key, rows: groupRows }));
}

/** How many lines between pinned and unpinned rows the list draws: one per group with both. */
export function countInboxPinDividers<
  R extends {
    readonly entry: {
      readonly thread: { readonly pinnedAt: string | null };
      readonly isLead?: boolean | undefined;
    };
  },
>(rows: readonly R[], groupKeyOf: (row: R) => string | null): number {
  const pinned = new Set<string | null>();
  const unpinned = new Set<string | null>();
  for (const row of rows) {
    (staysOnTop(row.entry) ? pinned : unpinned).add(groupKeyOf(row));
  }
  return [...pinned].filter((group) => unpinned.has(group)).length;
}

/**
 * The rows with their groups in the order the user dragged them into. A group
 * that has no saved place goes after the ones that do, where its first row
 * stood. With nothing saved the rows come back untouched.
 */
export function orderInboxLiveRowsByGroup<R>(
  rows: readonly R[],
  groupKeyOf: (row: R) => string,
  groupOrder: readonly string[],
): readonly R[] {
  const rankByKey = new Map(groupOrder.map((key, index) => [key, index] as const));
  const groups = groupInboxLiveRows(rows, groupKeyOf);
  if (!groups.some((group) => rankByKey.has(group.key))) {
    return rows;
  }
  const rankOf = (key: string) => rankByKey.get(key) ?? Number.POSITIVE_INFINITY;
  return groups
    .toSorted((left, right) => {
      const leftRank = rankOf(left.key);
      const rightRank = rankOf(right.key);
      return leftRank === rightRank ? 0 : leftRank - rightRank;
    })
    .flatMap((group) => group.rows);
}

/**
 * `order` with the keys it lacks added at the end, in the order given. The same
 * array when nothing is new, so a caller can tell a change by identity.
 */
export function appendInboxGroupKeys(
  order: readonly string[],
  keys: readonly string[],
): readonly string[] {
  const placed = new Set(order);
  let grew = false;
  for (const key of keys) {
    if (placed.has(key)) continue;
    placed.add(key);
    grew = true;
  }
  return grew ? [...placed] : order;
}

/**
 * The group order the inbox draws. In the custom sort, a group the user never
 * dragged keeps the place it held when the sort first showed it, so it stays
 * put when its top row is wrapped, archived or moved. In the other sorts it
 * follows its first row, as {@link orderInboxLiveRowsByGroup} does.
 */
export function inboxDrawnGroupOrder(input: {
  readonly sort: InboxSort;
  /** The order the user dragged the headers into. */
  readonly draggedOrder: readonly string[];
  /** Where the custom sort first showed each group. */
  readonly customSeenOrder: readonly string[];
}): readonly string[] {
  return input.sort === "custom"
    ? appendInboxGroupKeys(input.draggedOrder, input.customSeenOrder)
    : input.draggedOrder;
}

/**
 * The saved group order with one header moved among the ones on screen. Every
 * group on screen gets a place, so moving one never makes another jump, and a
 * group a filter hides, or one of the other grouping's, keeps its own.
 */
export function moveInInboxGroupOrder(input: {
  readonly groupOrder: readonly string[];
  /** The groups on screen, in the order they're drawn. */
  readonly shownGroups: readonly string[];
  readonly groupKey: string;
  readonly toIndex: number;
}): string[] {
  return tradeSavedPlaces(
    appendInboxGroupKeys(input.groupOrder, input.shownGroups),
    input.shownGroups,
    input.groupKey,
    input.toIndex,
  );
}

/**
 * What a group header's menu offers: moving it, giving the current grouping
 * its automatic order back once it has a saved one, and for a linked computer
 * its Fleet page and Disconnect.
 */
export function describeInboxGroupMenu(input: {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly hasSavedOrder: boolean;
  readonly isLinkedComputer: boolean;
}): ContextMenuItem<InboxGroupMenuAction>[] {
  return [
    { id: "move-up", label: "Move up", disabled: !input.canMoveUp },
    { id: "move-down", label: "Move down", disabled: !input.canMoveDown },
    ...(input.hasSavedOrder
      ? [{ id: "reset" as const, label: "Use automatic order", separatorBefore: true }]
      : []),
    ...(input.isLinkedComputer
      ? [
          { id: "open-in-fleet" as const, label: "Open in Fleet", separatorBefore: true },
          { id: "disconnect" as const, label: "Disconnect" },
        ]
      : []),
  ];
}

export type InboxGroupMenuAction =
  | "move-up"
  | "move-down"
  | "reset"
  | "open-in-fleet"
  | "disconnect";

/**
 * What a group's header counts: live threads blocked on the user, and live
 * threads with work in flight, children of its families included (on other
 * computers too).
 */
export function countInboxRowAttention(
  rows: readonly InboxLiveRow<InboxFamilyEntry>[],
): ThreadAttentionCounts {
  let needsYou = 0;
  let working = 0;
  for (const row of rows) {
    for (const entry of [row.entry, ...row.children, ...row.remoteChildren]) {
      if (entry.isDone) continue;
      if (isNeedsUserStatus(entry.status)) needsYou += 1;
      else if (entry.status !== null && IN_FLIGHT.has(entry.status.label)) working += 1;
    }
  }
  return needsYou === 0 && working === 0 ? NO_THREAD_ATTENTION : { needsYou, working };
}
