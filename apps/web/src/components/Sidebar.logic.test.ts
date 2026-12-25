import { createDestinationAttentionSelector } from "./sidebar/NavigationRail.attention";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ProviderDriverKind } from "@threadlines/contracts";

import {
  createThreadJumpHintVisibilityController,
  canMarkThreadDone,
  getSidebarIdlePrewarmThreadIds,
  getSidebarThreadIdsToPrewarm,
  resolveAdjacentThreadId,
  resolveDoneTimestamp,
  getProjectSortTimestamp,
  hasUnseenCompletion,
  inboxStatusWord,
  isContextMenuPointerDown,
  orderItemsByPreferredIds,
  THREAD_STATUS_DOT_CLASSES,
  resolveInboxThreadStatus,
  resolveSeenThreadStatus,
  resolveThreadStatusPill,
  threadHasNewsForUser,
  shouldClearThreadSelectionOnMouseDown,
  sortProjectsForSidebar,
  sortScopedProjectsByActivity,
  THREAD_JUMP_HINT_SHOW_DELAY_MS,
} from "./Sidebar.logic";
import {
  buildInboxSections,
  createInboxRowCache,
  inboxThreadKey,
  buildProjectScopeOptions,
  childThreadsSummaryText,
  describeInboxGroupMenu,
  countInboxRowAttention,
  countThreadAttention,
  familyParentKeyOf,
  groupInboxLiveRows,
  fileInboxThreads,
  INBOX_AUTO_DONE_AFTER_DAYS,
  resolveThreadAttention,
  inboxLiveRowHasAttention,
  inboxLiveRowHoldsOpenChild,
  inboxFamilyRows,
  inboxLiveRowThreadKeys,
  isThreadDone,
  isUnreadFinishedWork,
  mergeThreadDoneOverride,
  mergeWrappedShelfRows,
  mergeThreadLastSeenAt,
  remoteChildStatusText,
  resolveRemoteFamilyChildren,
  resolveScopedComposeTarget,
  resolveScopedProjectKeys,
  sortInboxThreads,
  sortInboxThreadsBy,
  seedInboxCustomOrder,
  moveInInboxCustomOrder,
  trimInboxCustomOrder,
  orderInboxLiveRowsByGroup,
  appendInboxGroupKeys,
  inboxDrawnGroupOrder,
  countInboxPinDividers,
  moveInInboxGroupOrder,
  inboxCustomOrderPeers,
  summarizeChildThreads,
  windowInboxDoneRows,
  labelWrappedRowsByDay,
  resolveInboxLiveFoldLimit,
  windowInboxThreads,
  wasOpenThreadInLiveFamily,
  type InboxDoneRemoteRow,
  type InboxDoneRow,
  type InboxFamilyEntry,
  type InboxRemoteChild,
  type ThreadStatusPill,
} from "./Sidebar.logic";
import {
  ChildRequestId,
  EnvironmentId,
  OrchestrationLatestTurn,
  ProjectId,
  ProviderInstanceId,
  type RemoteThreadFiling,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_COMPOSER_RUNTIME_MODE,
  type Project,
  type SidebarThreadSummary,
  type Thread,
} from "../types";

const localEnvironmentId = EnvironmentId.make("environment-local");

function makeLatestTurn(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): OrchestrationLatestTurn {
  return {
    turnId: "turn-1" as never,
    state: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt: overrides?.startedAt ?? "2026-03-09T10:00:00.000Z",
    completedAt: overrides?.completedAt ?? "2026-03-09T10:05:00.000Z",
  };
}

describe("hasUnseenCompletion", () => {
  it("returns true when a thread completed after its last visit", () => {
    expect(
      hasUnseenCompletion({
        latestTurn: makeLatestTurn(),
        lastVisitedAt: "2026-03-09T10:04:00.000Z",
      }),
    ).toBe(true);
  });
});

describe("createThreadJumpHintVisibilityController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delays showing jump hints until the configured delay elapses", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS - 1);

    expect(visibilityChanges).toEqual([]);

    vi.advanceTimersByTime(1);

    expect(visibilityChanges).toEqual([true]);
  });

  it("hides immediately when the modifiers are released", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS);
    controller.sync(false);

    expect(visibilityChanges).toEqual([true, false]);
  });

  it("cancels a pending reveal when the modifier is released early", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(Math.floor(THREAD_JUMP_HINT_SHOW_DELAY_MS / 2));
    controller.sync(false);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS);

    expect(visibilityChanges).toEqual([]);
  });
});

describe("getSidebarThreadIdsToPrewarm", () => {
  it("returns only the first visible thread ids up to the prewarm limit", () => {
    expect(getSidebarThreadIdsToPrewarm(["t1", "t2", "t3"], 2)).toEqual(["t1", "t2"]);
  });

  it("returns all visible thread ids when they fit within the limit", () => {
    expect(getSidebarThreadIdsToPrewarm(["t1", "t2"], 10)).toEqual(["t1", "t2"]);
  });

  it("returns no thread ids when the limit is zero", () => {
    expect(getSidebarThreadIdsToPrewarm(["t1", "t2"], 0)).toEqual([]);
  });
});

describe("getSidebarIdlePrewarmThreadIds", () => {
  it("puts the open thread's neighbours first, then the top rows, without repeats", () => {
    expect(
      getSidebarIdlePrewarmThreadIds({
        traversalThreadIds: ["t1", "t2", "t3", "t4", "t5", "t6"],
        activeThreadId: "t5",
        limit: 3,
      }),
    ).toEqual(["t4", "t6", "t1", "t2", "t3"]);
    expect(
      getSidebarIdlePrewarmThreadIds({
        traversalThreadIds: ["t1", "t2", "t3", "t4"],
        activeThreadId: "t1",
        limit: 3,
      }),
    ).toEqual(["t2", "t3"]);
  });
});

describe("shouldClearThreadSelectionOnMouseDown", () => {
  it("preserves selection for thread items", () => {
    const child = {
      closest: (selector: string) =>
        selector.includes("[data-thread-item]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(child)).toBe(false);
  });

  it("preserves selection for thread list toggle controls", () => {
    const selectionSafe = {
      closest: (selector: string) =>
        selector.includes("[data-thread-selection-safe]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(selectionSafe)).toBe(false);
  });

  it("clears selection for unrelated sidebar clicks", () => {
    const unrelated = {
      closest: () => null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(unrelated)).toBe(true);
  });
});

describe("orderItemsByPreferredIds", () => {
  it("keeps preferred ids first, skips stale ids, and preserves the relative order of remaining items", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: ProjectId.make("project-1"), name: "One" },
        { id: ProjectId.make("project-2"), name: "Two" },
        { id: ProjectId.make("project-3"), name: "Three" },
      ],
      preferredIds: [
        ProjectId.make("project-3"),
        ProjectId.make("project-missing"),
        ProjectId.make("project-1"),
      ],
      getId: (project) => project.id,
    });

    expect(ordered.map((project) => project.id)).toEqual([
      ProjectId.make("project-3"),
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("does not duplicate items when preferred ids repeat", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: ProjectId.make("project-1"), name: "One" },
        { id: ProjectId.make("project-2"), name: "Two" },
      ],
      preferredIds: [
        ProjectId.make("project-2"),
        ProjectId.make("project-1"),
        ProjectId.make("project-2"),
      ],
      getId: (project) => project.id,
    });

    expect(ordered.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("honors projectOrder physical keys via getProjectOrderKey", async () => {
    // Regression guard for #1904 / the regression introduced by #2055:
    // `projectOrder` is populated with physical keys (envId + cwd-derived)
    // by the store and by drag-end handlers. Readers must identify projects
    // with the same key format, or manual sort silently snaps back.
    const { getProjectOrderKey } = await import("../logicalProject");
    const projects = [
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-alpha"),
        cwd: "/work/alpha",
      },
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-beta"),
        cwd: "/work/beta",
      },
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-gamma"),
        cwd: "/work/gamma",
      },
    ];
    const ordered = orderItemsByPreferredIds({
      items: projects,
      preferredIds: [getProjectOrderKey(projects[2]!), getProjectOrderKey(projects[0]!)],
      getId: getProjectOrderKey,
    });

    expect(ordered.map((project) => project.cwd)).toEqual([
      "/work/gamma",
      "/work/alpha",
      "/work/beta",
    ]);
  });
});

describe("resolveAdjacentThreadId", () => {
  it("resolves adjacent thread ids in ordered sidebar traversal", () => {
    const threads = [
      ThreadId.make("thread-1"),
      ThreadId.make("thread-2"),
      ThreadId.make("thread-3"),
    ];

    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[1] ?? null,
        direction: "previous",
      }),
    ).toBe(threads[0]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[1] ?? null,
        direction: "next",
      }),
    ).toBe(threads[2]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: null,
        direction: "next",
      }),
    ).toBe(threads[0]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: null,
        direction: "previous",
      }),
    ).toBe(threads[2]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[0] ?? null,
        direction: "previous",
      }),
    ).toBeNull();
  });
});

describe("isContextMenuPointerDown", () => {
  it("treats secondary-button presses as context menu gestures on all platforms", () => {
    expect(
      isContextMenuPointerDown({
        button: 2,
        ctrlKey: false,
        isMac: false,
      }),
    ).toBe(true);
  });

  it("treats ctrl+primary-click as a context menu gesture on macOS", () => {
    expect(
      isContextMenuPointerDown({
        button: 0,
        ctrlKey: true,
        isMac: true,
      }),
    ).toBe(true);
  });

  it("does not treat ctrl+primary-click as a context menu gesture off macOS", () => {
    expect(
      isContextMenuPointerDown({
        button: 0,
        ctrlKey: true,
        isMac: false,
      }),
    ).toBe(false);
  });
});

describe("threadHasNewsForUser", () => {
  const failed = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestTurn: null,
    session: {
      provider: ProviderDriverKind.make("codex"),
      status: "error" as const,
      createdAt: "2026-03-09T10:00:00.000Z",
      updatedAt: "2026-03-09T11:00:00.000Z",
      orchestrationStatus: "error" as const,
      pendingBackgroundTaskCount: 0,
    },
  };

  it("counts a failure until it is seen, and a question while it waits", () => {
    expect(threadHasNewsForUser(failed, "2026-03-09T10:30:00.000Z")).toBe(true);
    // Seen since it failed: the chat may open where it was left.
    expect(threadHasNewsForUser(failed, "2026-03-09T11:30:00.000Z")).toBe(false);
    expect(
      threadHasNewsForUser(
        {
          ...failed,
          hasPendingUserInput: true,
          session: { ...failed.session, status: "running", orchestrationStatus: "running" },
        },
        "2026-03-09T11:30:00.000Z",
      ),
    ).toBe(true);
  });
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestTurn: null,
    lastVisitedAt: undefined,
    session: {
      provider: ProviderDriverKind.make("codex"),
      status: "running" as const,
      createdAt: "2026-03-09T10:00:00.000Z",
      updatedAt: "2026-03-09T10:00:00.000Z",
      orchestrationStatus: "running" as const,
      pendingBackgroundTaskCount: 0,
    },
  };

  it("shows pending approval before all other statuses", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasPendingApprovals: true,
          hasPendingUserInput: true,
        },
      }),
    ).toMatchObject({ label: "Pending Approval", pulse: false });
  });

  it("shows awaiting input when plan mode is blocked on user answers", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasPendingUserInput: true,
        },
      }),
    ).toMatchObject({
      label: "Awaiting Input",
      dotClass: THREAD_STATUS_DOT_CLASSES.amber,
      pulse: false,
    });
  });

  it("falls back to working when the thread is actively running without blockers", () => {
    expect(
      resolveThreadStatusPill({
        thread: baseThread,
      }),
    ).toMatchObject({
      label: "Working",
      dotClass: THREAD_STATUS_DOT_CLASSES.blue,
      pulse: true,
    });
  });

  it("flags an open question in the list while the agent keeps working", () => {
    const thread = {
      ...baseThread,
      latestUserMessageAt: null,
      hasPendingUserInput: true,
      hasBlockingUserInput: false,
    };
    const sources = { seenThreadOverlays: {}, threadSeedVisitedAtById: {} };
    const listStatus = (input: typeof thread) =>
      resolveInboxThreadStatus(input, "key", sources).status;
    expect(resolveThreadStatusPill({ thread })).toMatchObject({ label: "Working", pulse: true });
    // Fleet uses activity to warn about running threads before unlinking.
    const activity = resolveSeenThreadStatus(thread, "key", sources).status;
    expect(resolveThreadAttention(thread, activity)).toBe("working");
    const status = listStatus(thread);
    expect(status).toMatchObject({
      label: "Working",
      hasPendingInput: true,
      dotClass: THREAD_STATUS_DOT_CLASSES.amber,
      pulse: true,
    });
    expect(threadHasNewsForUser(thread, null)).toBe(true);
    expect(resolveThreadAttention(thread, status)).toBe("needs-you");
    expect(listStatus({ ...thread, hasBlockingUserInput: true })?.label).toBe("Awaiting Input");
    expect(listStatus({ ...thread, hasPendingApprovals: true })?.label).toBe("Pending Approval");
    expect(listStatus({ ...thread, hasPendingUserInput: false })).toMatchObject({
      label: "Working",
      dotClass: THREAD_STATUS_DOT_CLASSES.blue,
      pulse: true,
    });
  });

  it("asks for a non-blocking question's answer once the agent stops, opened or not", () => {
    const stopped = (lastVisitedAt?: string) => ({
      hasActionableProposedPlan: false,
      hasPendingApprovals: false,
      hasPendingUserInput: true,
      hasBlockingUserInput: false,
      interactionMode: "default" as const,
      latestTurn: makeLatestTurn(),
      latestUserMessageAt: null,
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
      },
      ...(lastVisitedAt ? { lastVisitedAt } : {}),
    });
    for (const thread of [stopped(), stopped("2026-03-09T10:10:00.000Z")]) {
      const pill = resolveThreadStatusPill({ thread });
      expect(pill).toMatchObject({ label: "Awaiting Input", pulse: false });
      expect(resolveThreadAttention(thread, pill)).toBe("needs-you");
      expect(canMarkThreadDone(thread, { now: "2026-03-09T10:20:00.000Z" })).toBe(false);
    }
  });

  it("shows working from the orchestration running status even if the legacy status lags", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "running",
          },
        },
      }),
    ).toMatchObject({ label: "Working", pulse: true });
  });

  it("says starting only while the agent's program starts up, even if the legacy status lags", () => {
    const starting = (launchingInstanceId?: ProviderInstanceId) =>
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "starting",
            ...(launchingInstanceId !== undefined ? { launchingInstanceId } : {}),
          },
        },
      });
    expect(starting(ProviderInstanceId.make("codex"))).toMatchObject({
      label: "Starting",
      pulse: true,
    });
    // A message to an agent that is already up is work like any other.
    expect(starting()).toMatchObject({ label: "Working", pulse: true });
  });

  it("does not infer working from a recent user message when the provider is ready", () => {
    const threadWithRecentMessage = {
      ...baseThread,
      latestUserMessageAt: "2026-03-09T10:00:10.000Z",
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
        updatedAt: "2026-03-09T10:00:12.000Z",
      },
    };

    expect(
      resolveThreadStatusPill({
        thread: threadWithRecentMessage,
      }),
    ).toBeNull();
  });

  it("does not infer working when the latest user message is newer than the last projected turn", () => {
    const threadWithRecentMessage = {
      ...baseThread,
      latestTurn: makeLatestTurn(),
      latestUserMessageAt: "2026-03-09T10:06:00.000Z",
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
        updatedAt: "2026-03-09T10:06:01.000Z",
      },
    };

    expect(
      resolveThreadStatusPill({
        thread: threadWithRecentMessage,
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("shows Verifying while checks run and Checks Failed when checks fail, allowing wrap-up after visit", () => {
    const verifyingThread = {
      ...baseThread,
      latestUserMessageAt: null,
      latestTurn: makeLatestTurn(),
      verificationStatus: "running" as const,
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
      },
    };
    expect(resolveThreadStatusPill({ thread: verifyingThread })).toMatchObject({
      label: "Verifying",
      pulse: true,
    });
    expect(canMarkThreadDone(verifyingThread, { now: "2026-03-09T11:00:00.000Z" })).toBe(false);

    const unseenChecksFailed = {
      ...baseThread,
      latestUserMessageAt: null,
      latestTurn: makeLatestTurn(),
      verificationStatus: "failed" as const,
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
      },
    };
    const failedPill = resolveThreadStatusPill({ thread: unseenChecksFailed });
    expect(failedPill).toMatchObject({ label: "Checks Failed", pulse: false });
    expect(canMarkThreadDone(unseenChecksFailed, { now: "2026-03-09T11:00:00.000Z" })).toBe(false);

    const seenChecksFailed = {
      ...unseenChecksFailed,
      lastVisitedAt: "2026-03-09T11:00:00.000Z",
    };
    expect(canMarkThreadDone(seenChecksFailed, { now: "2026-03-09T11:05:00.000Z" })).toBe(true);
  });

  it("says when an agent will come back once a seen turn has settled", () => {
    const settled = {
      ...baseThread,
      interactionMode: "default" as const,
      latestTurn: makeLatestTurn(),
      lastVisitedAt: "2026-03-09T11:00:00.000Z",
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
      },
      checkBacks: [
        {
          id: "wake-2",
          participantId: null,
          scheduledFor: "2026-03-09T12:30:00.000Z",
          exact: true,
          recurring: false,
          durable: false,
        },
        {
          id: "wake-1",
          participantId: null,
          scheduledFor: "2026-03-09T12:00:00.000Z",
          exact: true,
          recurring: false,
          durable: false,
        },
      ],
    };
    expect(resolveThreadStatusPill({ thread: settled })).toMatchObject({
      label: "Checking back",
      checkBackAt: "2026-03-09T12:00:00.000Z",
    });
    // A dormant one can't fire until its agent runs again: the pill names the
    // next one that can, and none once every one is dormant.
    const [later, sooner] = settled.checkBacks;
    expect(
      resolveThreadStatusPill({
        thread: { ...settled, checkBacks: [later!, { ...sooner!, dormant: true as const }] },
      }),
    ).toMatchObject({ label: "Checking back", checkBackAt: "2026-03-09T12:30:00.000Z" });
    expect(
      resolveThreadStatusPill({
        thread: {
          ...settled,
          checkBacks: settled.checkBacks.map((checkBack) => ({
            ...checkBack,
            dormant: true as const,
          })),
        },
      }),
    ).toBeNull();
    // A result nobody has read comes first.
    expect(
      resolveThreadStatusPill({ thread: { ...settled, lastVisitedAt: undefined } }),
    ).toMatchObject({ label: "Completed" });
  });

  it("shows a thread waiting out a usage limit as coming back, not failed", () => {
    const limited = {
      ...baseThread,
      latestTurn: makeLatestTurn(),
      session: {
        ...baseThread.session,
        status: "error" as const,
        orchestrationStatus: "error" as const,
        lastError: "You've hit your session limit · resets 2:20pm (America/New_York)",
      },
    };
    expect(resolveThreadStatusPill({ thread: limited })).toMatchObject({ label: "Failed" });
    expect(
      resolveThreadStatusPill({
        thread: {
          ...limited,
          session: {
            ...limited.session,
            continueAtReset: {
              resetsAt: "2026-03-09T19:20:00.000Z",
              at: "2026-03-09T19:21:00.000Z",
            },
          },
        },
      }),
    ).toMatchObject({ label: "Continues at reset", checkBackAt: "2026-03-09T19:21:00.000Z" });
    const switchingThread = {
      ...limited,
      latestUserMessageAt: "2026-03-09T10:00:00.000Z",
      session: {
        ...limited.session,
        lastErrorAt: "2026-03-09T11:00:00.000Z",
        lastErrorUsageLimit: {
          window: "session",
          resetsAt: "2026-03-09T19:20:00.000Z",
          pendingSwitch: "only",
        },
      },
    } as const;
    const switching = resolveThreadStatusPill({ thread: switchingThread });
    expect(switching?.label).toBe("Switching accounts");
    expect(inboxStatusWord(switching)).toBe("switching");
    expect(switching?.checkBackAt).toBeUndefined();
    expect(resolveThreadAttention(switchingThread, switching)).toBe("working");
    expect(canMarkThreadDone(switchingThread, { now: "2026-03-09T11:00:01.000Z" })).toBe(false);
  });

  it("does not keep working after the matching latest turn has completed", () => {
    const threadWithMatchingMessage = {
      ...baseThread,
      latestTurn: makeLatestTurn(),
      latestUserMessageAt: "2026-03-09T10:00:00.000Z",
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
      },
    };

    expect(
      resolveThreadStatusPill({
        thread: threadWithMatchingMessage,
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("does not infer working for stale historical user messages", () => {
    const threadWithHistoricalMessage = {
      ...baseThread,
      latestTurn: null,
      latestUserMessageAt: "2026-03-09T09:00:00.000Z",
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
        updatedAt: "2026-03-09T09:00:01.000Z",
      },
    };

    expect(
      resolveThreadStatusPill({
        thread: threadWithHistoricalMessage,
      }),
    ).toBeNull();
  });

  it("does not infer working when a completed turn covered the latest user message", () => {
    const threadWithCoveredMessage = {
      ...baseThread,
      latestTurn: {
        ...makeLatestTurn(),
        requestedAt: "2026-03-09T09:59:59.000Z",
        completedAt: "2026-03-09T10:00:11.000Z",
      },
      latestUserMessageAt: "2026-03-09T10:00:10.000Z",
      session: {
        ...baseThread.session,
        status: "ready" as const,
        orchestrationStatus: "ready" as const,
      },
    };

    expect(
      resolveThreadStatusPill({
        thread: threadWithCoveredMessage,
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestTurn: makeLatestTurn(),
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({ label: "Plan Ready", pulse: false });
  });

  it("does not show plan ready after the proposed plan was implemented elsewhere", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestTurn: makeLatestTurn(),
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("shows background when a settled turn still has provider tasks running", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestTurn: makeLatestTurn(),
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
            pendingBackgroundTaskCount: 1,
            awaitedBackgroundTaskCount: 1,
          },
        },
      }),
    ).toMatchObject({
      label: "Waiting",
      dotClass: THREAD_STATUS_DOT_CLASSES.cyan,
      pulse: true,
    });
  });

  it("shows completed while a command the agent is not waiting on keeps running", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestTurn: makeLatestTurn(),
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
            pendingBackgroundTaskCount: 1,
            awaitedBackgroundTaskCount: 0,
          },
        },
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });

  it("keeps active background-tracked turns in the working state", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestTurn: makeLatestTurn({ completedAt: null }),
          session: {
            ...baseThread.session,
            status: "running",
            orchestrationStatus: "running",
            activeTurnId: "turn-1" as never,
            pendingBackgroundTaskCount: 1,
          },
        },
      }),
    ).toMatchObject({ label: "Working", pulse: true });
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestTurn: makeLatestTurn(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({
      label: "Completed",
      dotClass: THREAD_STATUS_DOT_CLASSES.emerald,
      pulse: false,
    });
  });

  it("shows a goal its own limit stopped as stopped, not as completed", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          goalStatus: "complete",
          goalEndedByLimit: true,
          latestTurn: makeLatestTurn(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          session: { ...baseThread.session, status: "ready", orchestrationStatus: "ready" },
        },
      }),
    ).toMatchObject({ label: "Goal Stopped", pulse: false });
  });

  it("surfaces blocked and budget-limited goals in the sidebar status pill", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          goalStatus: "blocked",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({
      label: "Goal Blocked",
      pulse: false,
    });

    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          goalStatus: "budgetLimited",
          session: {
            ...baseThread.session,
            status: "ready",
            orchestrationStatus: "ready",
          },
        },
      }),
    ).toMatchObject({
      label: "Goal Budget",
      pulse: false,
    });
  });
});

function makeProject(overrides: Partial<Project> = {}): Project {
  const { defaultModelSelection, ...rest } = overrides;
  return {
    id: ProjectId.make("project-1"),
    environmentId: localEnvironmentId,
    kind: "workspace",
    name: "Project",
    cwd: "/tmp/project",
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...defaultModelSelection,
    },
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    scripts: [],
    ...rest,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    codexThreadId: null,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...overrides?.modelSelection,
    },
    runtimeMode: DEFAULT_COMPOSER_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    session: null,
    messages: [],
    proposedPlans: [],
    error: null,
    createdAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
    latestTurn: null,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    turnDiffSummaries: [],
    activities: [],
    ...overrides,
  };
}

describe("sortScopedProjectsByActivity", () => {
  it("shares the thread scan across pickers and refreshes it for new activity or sort order", () => {
    const local = makeProject();
    const remote = makeProject({ environmentId: EnvironmentId.make("remote") });
    const projects = [local, remote];
    const updatedAt = vi.fn(() => "2026-03-10T10:00:00.000Z");
    const threads = [
      {
        ...makeThread(),
        get updatedAt() {
          return updatedAt();
        },
      },
      makeThread({ environmentId: remote.environmentId, createdAt: "2026-03-09T11:00:00.000Z" }),
      makeThread({
        environmentId: remote.environmentId,
        updatedAt: "2026-03-12T10:00:00.000Z",
        archivedAt: "2026-03-12T11:00:00.000Z",
      }),
    ];
    expect(sortScopedProjectsByActivity(projects, threads, "updated_at")).toEqual([local, remote]);
    expect(sortScopedProjectsByActivity([...projects], threads, "updated_at")[0]).toBe(local);
    expect(updatedAt).toHaveBeenCalledTimes(1);
    expect(sortScopedProjectsByActivity(projects, threads, "created_at")).toEqual([remote, local]);
    expect(sortScopedProjectsByActivity(projects, threads, "updated_at")).toEqual([local, remote]);
    const newer = makeThread({
      environmentId: remote.environmentId,
      updatedAt: "2026-03-11T10:00:00.000Z",
    });
    expect(sortScopedProjectsByActivity(projects, [...threads, newer], "updated_at")[0]).toBe(
      remote,
    );
  });
});

describe("sortProjectsForSidebar", () => {
  it("sorts projects by the most recent user message across their threads", () => {
    const projects = [
      makeProject({ id: ProjectId.make("project-1"), name: "Older project" }),
      makeProject({ id: ProjectId.make("project-2"), name: "Newer project" }),
    ];
    const threads = [
      makeThread({
        projectId: ProjectId.make("project-1"),
        updatedAt: "2026-03-09T10:20:00.000Z",
        messages: [
          {
            id: "message-1" as never,
            role: "user",
            text: "older project user message",
            createdAt: "2026-03-09T10:01:00.000Z",
            streaming: false,
            completedAt: "2026-03-09T10:01:00.000Z",
          },
        ],
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        projectId: ProjectId.make("project-2"),
        updatedAt: "2026-03-09T10:05:00.000Z",
        messages: [
          {
            id: "message-2" as never,
            role: "user",
            text: "newer project user message",
            createdAt: "2026-03-09T10:05:00.000Z",
            streaming: false,
            completedAt: "2026-03-09T10:05:00.000Z",
          },
        ],
      }),
    ];

    const sorted = sortProjectsForSidebar(projects, threads, "updated_at");

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("falls back to project timestamps when a project has no threads", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-1"),
          name: "Older project",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeProject({
          id: ProjectId.make("project-2"),
          name: "Newer project",
          updatedAt: "2026-03-09T10:05:00.000Z",
        }),
      ],
      [],
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("falls back to name and id ordering when projects have no sortable timestamps", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-2"),
          name: "Beta",
          createdAt: undefined,
          updatedAt: undefined,
        }),
        makeProject({
          id: ProjectId.make("project-1"),
          name: "Alpha",
          createdAt: undefined,
          updatedAt: undefined,
        }),
      ],
      [],
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("preserves manual project ordering", () => {
    const projects = [
      makeProject({ id: ProjectId.make("project-2"), name: "Second" }),
      makeProject({ id: ProjectId.make("project-1"), name: "First" }),
    ];

    const sorted = sortProjectsForSidebar(projects, [], "manual");

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("ignores archived threads when sorting projects", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-1"),
          name: "Visible project",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeProject({
          id: ProjectId.make("project-2"),
          name: "Archived-only project",
          updatedAt: "2026-03-09T10:00:00.000Z",
        }),
      ],
      [
        makeThread({
          id: ThreadId.make("thread-visible"),
          projectId: ProjectId.make("project-1"),
          updatedAt: "2026-03-09T10:02:00.000Z",
          archivedAt: null,
        }),
        makeThread({
          id: ThreadId.make("thread-archived"),
          projectId: ProjectId.make("project-2"),
          updatedAt: "2026-03-09T10:10:00.000Z",
          archivedAt: "2026-03-09T10:11:00.000Z",
        }),
      ].filter((thread) => thread.archivedAt === null),
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("returns the project timestamp when no threads are present", () => {
    const timestamp = getProjectSortTimestamp(
      makeProject({ updatedAt: "2026-03-09T10:10:00.000Z" }),
      [],
      "updated_at",
    );

    expect(timestamp).toBe(Date.parse("2026-03-09T10:10:00.000Z"));
  });
});

describe("inbox done lifecycle", () => {
  const NOW = "2026-07-28T12:00:00.000Z";
  const base = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    session: null,
    latestUserMessageAt: null,
    latestTurn: null,
    createdAt: "2026-07-27T12:00:00.000Z",
    updatedAt: undefined,
    pinnedAt: null,
  };
  const doneMark = { state: "done", at: NOW } as const;

  it("refuses to hide work that is blocked on the user", () => {
    // Hiding a pending approval defeats the approval: the agent waits forever
    // on an answer the user can no longer see the question for.
    expect(isThreadDone({ ...base, hasPendingApprovals: true }, doneMark, { now: NOW })).toBe(
      false,
    );
    expect(isThreadDone({ ...base, hasPendingUserInput: true }, doneMark, { now: NOW })).toBe(
      false,
    );
  });

  it("refuses to hide a running thread, even explicitly marked", () => {
    const running = {
      ...base,
      session: { status: "running" } as never,
    };
    expect(isThreadDone(running, doneMark, { now: NOW })).toBe(false);
  });

  it("refuses to hide attention states until they are inspected", () => {
    const settledTurn = {
      turnId: "turn-settled" as TurnId,
      state: "completed",
      requestedAt: "2026-07-28T11:00:00.000Z",
      startedAt: "2026-07-28T11:00:00.000Z",
      completedAt: "2026-07-28T11:05:00.000Z",
      assistantMessageId: null,
    } as const;
    const settledSession = {
      status: "ready",
      orchestrationStatus: "ready",
      pendingBackgroundTaskCount: 0,
    } as const;

    expect(
      canMarkThreadDone(
        {
          ...base,
          interactionMode: "plan",
          hasActionableProposedPlan: true,
          latestTurn: settledTurn,
          session: settledSession as never,
          lastVisitedAt: "2026-07-28T11:06:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(false);
    expect(
      canMarkThreadDone(
        {
          ...base,
          latestTurn: settledTurn,
          session: {
            ...settledSession,
            pendingBackgroundTaskCount: 1,
            awaitedBackgroundTaskCount: 1,
          } as never,
          lastVisitedAt: "2026-07-28T11:06:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(false);
    expect(
      canMarkThreadDone(
        {
          ...base,
          latestTurn: settledTurn,
          session: settledSession as never,
          lastVisitedAt: "2026-07-28T11:04:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(false);
    expect(
      canMarkThreadDone(
        {
          ...base,
          latestTurn: settledTurn,
          session: settledSession as never,
          lastVisitedAt: "2026-07-28T11:06:00.000Z",
        },
        { now: NOW },
      ),
    ).toBe(true);
  });

  it("treats a just-sent message as pending work until a turn adopts it", () => {
    // Between send and adoption there is no turn and no running session --
    // the gap where marking Done would hide a message about to run.
    const queued = {
      ...base,
      latestUserMessageAt: "2026-07-28T11:59:30.000Z",
    };
    expect(isThreadDone(queued, doneMark, { now: NOW })).toBe(false);
    // Past the grace window the same shape is a failed start, not pending
    // work; holding it undoneable forever would strand the thread.
    expect(
      isThreadDone({ ...base, latestUserMessageAt: "2026-07-28T11:00:00.000Z" }, doneMark, {
        now: NOW,
      }),
    ).toBe(true);
  });

  it("lets a failed thread be marked done only after the failure was inspected", () => {
    // "I saw it, I'm done with it" must remain expressible for failures, but
    // the first hover after a failure must not be able to dismiss it unseen.
    const failed = {
      ...base,
      session: {
        status: "error",
        orchestrationStatus: "error",
        updatedAt: "2026-07-28T11:55:00.000Z",
      } as never,
    };
    expect(isThreadDone(failed, doneMark, { now: NOW })).toBe(false);
    expect(
      isThreadDone({ ...failed, lastVisitedAt: "2026-07-28T11:56:00.000Z" }, doneMark, {
        now: NOW,
      }),
    ).toBe(true);
  });

  it("keeps a thread live without an explicit done mark", () => {
    expect(isThreadDone(base, null, { now: NOW })).toBe(false);
    expect(isThreadDone(base, { state: "active", at: NOW }, { now: NOW })).toBe(false);
  });

  it("ignores an override older than the thread's last activity", () => {
    // New work outranks an old word, in both directions: the done thread that
    // starts again returns by itself, the reopened one may re-file itself.
    const activeAgain = {
      ...base,
      latestUserMessageAt: "2026-07-28T11:00:00.000Z",
    };
    expect(
      isThreadDone(activeAgain, { state: "done", at: "2026-07-28T10:00:00.000Z" }, { now: NOW }),
    ).toBe(false);
  });

  it("files an idle thread under Done on its own", () => {
    const staleThread = {
      ...base,
      latestUserMessageAt: "2026-07-24T12:00:00.000Z",
    };
    expect(isThreadDone(staleThread, null, { now: NOW, autoDoneAfterDays: 2 })).toBe(true);
    // Fresh activity holds it live under the same rule.
    expect(
      isThreadDone({ ...base, latestUserMessageAt: "2026-07-28T09:00:00.000Z" }, null, {
        now: NOW,
        autoDoneAfterDays: 2,
      }),
    ).toBe(false);
  });

  it("never auto-files a pinned thread, however stale", () => {
    // A pin is "keep this at hand"; the idle timer must not overrule it. The
    // user's explicit word still does -- pinning guards the automatic filing
    // only.
    const pinnedStale = {
      ...base,
      pinnedAt: "2026-07-20T12:00:00.000Z",
      latestUserMessageAt: "2026-07-24T12:00:00.000Z",
    };
    expect(isThreadDone(pinnedStale, null, { now: NOW, autoDoneAfterDays: 2 })).toBe(false);
    expect(
      isThreadDone(pinnedStale, { state: "done", at: NOW }, { now: NOW, autoDoneAfterDays: 2 }),
    ).toBe(true);
  });

  it("keeps a project's lead chat like a pinned thread: no idle or landing filing", () => {
    const stale = { ...base, latestUserMessageAt: "2026-07-24T12:00:00.000Z" };
    const options = {
      now: NOW,
      autoDoneAfterDays: 2,
      pullRequestSettledAt: "2026-07-28T11:30:00.000Z",
      lead: true,
    };
    expect(isThreadDone(stale, null, options)).toBe(false);
    // The user's own word still files it.
    expect(isThreadDone(stale, { state: "done", at: NOW }, options)).toBe(true);
  });

  it("files a thread at once when its pull request lands, unless it is pinned", () => {
    // A merged branch is finished work: it does not wait out the idle timer.
    const fresh = { ...base, latestUserMessageAt: "2026-07-28T11:00:00.000Z" };
    const options = {
      now: NOW,
      autoDoneAfterDays: 2,
      pullRequestSettledAt: "2026-07-28T11:30:00.000Z",
    };
    expect(isThreadDone(fresh, null, options)).toBe(true);
    // A thread that is still moving was never eligible in the first place.
    expect(isThreadDone({ ...fresh, session: { status: "running" } as never }, null, options)).toBe(
      false,
    );
    // A pin keeps it at hand through the landing; only the user files it.
    const pinned = { ...fresh, pinnedAt: "2026-07-27T12:00:00.000Z" };
    expect(isThreadDone(pinned, null, options)).toBe(false);
    expect(isThreadDone(pinned, { state: "done", at: NOW }, options)).toBe(true);
  });

  it("files a landing once: a later message or a later keep-active brings the thread back", () => {
    // The merge is the thread's last word only while nothing has happened
    // since. A message sent after it is new work; so is an explicit "keep
    // active" given after it, even once later agent activity has aged that
    // override out of the override rule.
    const landedAt = "2026-07-28T11:30:00.000Z";
    const options = { now: NOW, autoDoneAfterDays: 2, pullRequestSettledAt: landedAt };
    const spokeAfter = { ...base, latestUserMessageAt: "2026-07-28T11:45:00.000Z" };
    expect(isThreadDone(spokeAfter, null, options)).toBe(false);

    const quietSince = {
      ...base,
      latestUserMessageAt: "2026-07-28T11:00:00.000Z",
      latestTurn: {
        requestedAt: "2026-07-28T11:00:00.000Z",
        completedAt: "2026-07-28T11:50:00.000Z",
      } as never,
      lastVisitedAt: "2026-07-28T11:55:00.000Z",
    };
    expect(isThreadDone(quietSince, null, options)).toBe(true);
    expect(
      isThreadDone(quietSince, { state: "active", at: "2026-07-28T11:40:00.000Z" }, options),
    ).toBe(false);
    // A keep-active from before the landing is not a word on the landing.
    expect(
      isThreadDone(quietSince, { state: "active", at: "2026-07-28T11:20:00.000Z" }, options),
    ).toBe(true);
  });

  it("dates a thread that wrapped again by its new work, not an old Wrap up", () => {
    // Wrapped by hand days ago, used again today, then filed by its pull
    // request landing: the row says today, not the day of the old mark.
    const oldMark = { state: "done", at: "2026-07-24T12:00:00.000Z" } as const;
    const usedAgain = {
      ...base,
      latestUserMessageAt: "2026-07-28T11:00:00.000Z",
      lastVisitedAt: "2026-07-28T11:10:00.000Z",
    };
    expect(
      isThreadDone(usedAgain, oldMark, {
        now: NOW,
        pullRequestSettledAt: "2026-07-28T11:30:00.000Z",
      }),
    ).toBe(true);
    expect(resolveDoneTimestamp(usedAgain, oldMark)).toBe("2026-07-28T11:00:00.000Z");
    // A Wrap up given after the last work still dates the row.
    expect(resolveDoneTimestamp(usedAgain, doneMark)).toBe(NOW);
  });

  it("lets a thread an agent will come back to wrap up, and brings it back when the agent does", () => {
    // Like a snoozed email: the check-back doesn't hold the thread in the
    // list, and its turn returns the thread there by itself.
    const settledTurn = {
      turnId: "turn-settled" as TurnId,
      state: "completed",
      requestedAt: "2026-07-28T11:00:00.000Z",
      startedAt: "2026-07-28T11:00:00.000Z",
      completedAt: "2026-07-28T11:05:00.000Z",
      assistantMessageId: null,
    } as const;
    const checkingBack = {
      ...base,
      latestUserMessageAt: "2026-07-28T11:00:00.000Z",
      latestTurn: settledTurn,
      session: { status: "ready", orchestrationStatus: "ready" } as never,
      lastVisitedAt: "2026-07-28T11:06:00.000Z",
      checkBacks: [
        {
          id: "wake-1",
          participantId: null,
          scheduledFor: "2026-07-28T15:00:00.000Z",
          exact: false,
          recurring: false,
          durable: false,
        },
      ],
    };
    expect(resolveThreadStatusPill({ thread: checkingBack })?.label).toBe("Checking back");
    expect(canMarkThreadDone(checkingBack, { now: NOW })).toBe(true);
    expect(isThreadDone(checkingBack, doneMark, { now: NOW })).toBe(true);
    // Its pull request landing files it too, as it would without one.
    expect(
      isThreadDone(checkingBack, null, {
        now: NOW,
        pullRequestSettledAt: "2026-07-28T11:30:00.000Z",
      }),
    ).toBe(true);

    // It fires: the agent's turn is new work, and the thread is back.
    const backAt = "2026-07-28T15:00:30.000Z";
    const firing = {
      ...checkingBack,
      latestTurn: { ...settledTurn, state: "running", requestedAt: backAt, completedAt: null },
      session: { status: "running", orchestrationStatus: "running" } as never,
    } as const;
    expect(isThreadDone(firing, doneMark, { now: backAt })).toBe(false);
    // Finished and unread, it stays until the user has seen it.
    const answered = {
      ...firing,
      latestTurn: {
        ...settledTurn,
        requestedAt: backAt,
        startedAt: backAt,
        completedAt: "2026-07-28T15:02:00.000Z",
      },
      session: { status: "ready", orchestrationStatus: "ready" } as never,
    };
    expect(isThreadDone(answered, doneMark, { now: "2026-07-28T15:03:00.000Z" })).toBe(false);

    // Waiting out a usage limit still holds: that work was cut off, not finished.
    const limited = {
      ...checkingBack,
      checkBacks: [],
      session: {
        status: "error",
        orchestrationStatus: "error",
        continueAtReset: { resetsAt: "2026-07-28T13:00:00.000Z", at: "2026-07-28T13:01:00.000Z" },
      } as never,
    };
    expect(canMarkThreadDone(limited, { now: NOW })).toBe(false);
  });

  it("never files a completion the user has not seen", () => {
    // Filing unread work is the sidebar reading your mail for you. The row
    // should offer Wrap up only after the completed thread has been inspected.
    const unseen = {
      ...base,
      latestTurn: { completedAt: "2026-07-24T12:00:00.000Z" } as never,
      lastVisitedAt: undefined,
    };
    expect(isThreadDone(unseen, null, { now: NOW, autoDoneAfterDays: 2 })).toBe(false);
    expect(
      isThreadDone(unseen, { state: "done", at: NOW }, { now: NOW, autoDoneAfterDays: 2 }),
    ).toBe(false);
  });
});

describe("merging device-local and server-held inbox state", () => {
  const serverMark = { state: "done", at: "2026-07-28T10:00:00.000Z" } as const;

  it("lets the freshest word win, whichever device gave it", () => {
    const newerLocal = { state: "active", at: "2026-07-28T11:00:00.000Z" } as const;
    const olderLocal = { state: "active", at: "2026-07-28T09:00:00.000Z" } as const;

    expect(mergeThreadDoneOverride(newerLocal, serverMark)).toBe(newerLocal);
    expect(mergeThreadDoneOverride(olderLocal, serverMark)).toBe(serverMark);
  });

  it("falls back to whichever side has a word at all", () => {
    expect(mergeThreadDoneOverride(undefined, serverMark)).toBe(serverMark);
    expect(mergeThreadDoneOverride(serverMark, null)).toBe(serverMark);
    expect(mergeThreadDoneOverride(null, null)).toBeNull();
  });

  it("prefers the server on a tie, because a landed write is the same word twice", () => {
    const sameStamp = { state: "done", at: serverMark.at } as const;
    expect(mergeThreadDoneOverride(sameStamp, serverMark)).toBe(serverMark);
  });

  it("reads seen state as pending write, then server, then this device's seed", () => {
    expect(
      mergeThreadLastSeenAt({
        overlayAt: "2026-07-28T12:00:00.000Z",
        serverLastSeenAt: "2026-07-28T10:00:00.000Z",
        seedAt: "2026-07-27T12:00:00.000Z",
      }),
    ).toBe("2026-07-28T12:00:00.000Z");
    expect(
      mergeThreadLastSeenAt({
        serverLastSeenAt: "2026-07-28T10:00:00.000Z",
        seedAt: "2026-07-27T12:00:00.000Z",
      }),
    ).toBe("2026-07-28T10:00:00.000Z");
    // A thread the server has never recorded a visit for is treated as seen
    // as of the moment this device first saw it, so a backlog does not arrive
    // all-unread.
    expect(
      mergeThreadLastSeenAt({ serverLastSeenAt: null, seedAt: "2026-07-27T12:00:00.000Z" }),
    ).toBe("2026-07-27T12:00:00.000Z");
    expect(mergeThreadLastSeenAt({ serverLastSeenAt: null })).toBeUndefined();
  });
});

describe("sortInboxThreads", () => {
  it("keeps pins first and otherwise follows the thread sort preference", () => {
    const rows = [
      {
        id: ThreadId.make("old-recently-used"),
        createdAt: "2026-07-20T00:00:00.000Z",
        updatedAt: "2026-07-29T00:00:00.000Z",
        latestUserMessageAt: "2026-07-29T00:00:00.000Z",
        pinnedAt: null,
      },
      {
        id: ThreadId.make("pinned"),
        createdAt: "2026-07-18T00:00:00.000Z",
        updatedAt: "2026-07-18T00:00:00.000Z",
        latestUserMessageAt: "2026-07-18T00:00:00.000Z",
        pinnedAt: "2026-07-27T00:00:00.000Z",
      },
      {
        id: ThreadId.make("newer-less-recent"),
        createdAt: "2026-07-27T00:00:00.000Z",
        updatedAt: "2026-07-28T00:00:00.000Z",
        latestUserMessageAt: "2026-07-28T00:00:00.000Z",
        pinnedAt: null,
      },
    ];

    expect(sortInboxThreads(rows).map((row) => row.id)).toEqual([
      "pinned",
      "old-recently-used",
      "newer-less-recent",
    ]);
  });
});

describe("buildProjectScopeOptions", () => {
  it("orders by display name like Title A to Z and keeps needs-you counts with each project", () => {
    const options = buildProjectScopeOptions({
      projects: [
        { key: "a", label: "Studio 10" },
        { key: "b", label: "studio 2" },
        { key: "c", label: "gamma" },
        { key: "d", label: "Alpha" },
      ],
      needsYouCountByKey: new Map([["b", 2]]),
    });

    expect(options.map((option) => option.key)).toEqual(["d", "c", "b", "a"]);
    expect(options[2]?.needsYouCount).toBe(2);
    expect(options[0]?.needsYouCount).toBe(0);
  });
});

describe("resolveScopedProjectKeys", () => {
  const projectByKey = new Map([
    ["mac-only", { memberProjects: [{ environmentId: "mac" }] }],
    ["both", { memberProjects: [{ environmentId: "mac" }, { environmentId: "pc" }] }],
    ["pc-only", { memberProjects: [{ environmentId: "pc" }] }],
  ]);

  it("keeps the picks in the order they were made and lets the dead ones lapse", () => {
    // A project removed since it was picked drops out instead of narrowing the
    // list to nothing.
    expect(
      resolveScopedProjectKeys({
        pickedKeys: ["pc-only", "removed", "mac-only"],
        projectByKey,
        scopedEnvironmentId: null,
      }),
    ).toEqual(["pc-only", "mac-only"]);

    // The machine scope intersects: a pick with no checkout there lapses, and
    // with none left the list is unscoped.
    expect(
      resolveScopedProjectKeys({
        pickedKeys: ["pc-only", "both", "mac-only"],
        projectByKey,
        scopedEnvironmentId: "mac",
      }),
    ).toEqual(["both", "mac-only"]);
    expect(
      resolveScopedProjectKeys({
        pickedKeys: ["pc-only"],
        projectByKey,
        scopedEnvironmentId: "mac",
      }),
    ).toEqual([]);
  });
});

describe("resolveScopedComposeTarget", () => {
  const projectByKey = new Map([
    ["solo", { memberProjects: [{ environmentId: "pc", id: "solo-pc" }] }],
    [
      "grouped",
      {
        memberProjects: [
          { environmentId: "pc", id: "grouped-pc" },
          { environmentId: "mac", id: "grouped-mac" },
        ],
      },
    ],
  ]);
  const target = (input: {
    scopedProjectKeys: readonly string[];
    openProjectKey: string | null;
    scopedEnvironmentId?: string | null;
  }) =>
    resolveScopedComposeTarget({
      projectByKey,
      scopedEnvironmentId: null,
      primaryEnvironmentId: "mac",
      ...input,
    });

  it("follows an open thread inside the scope and otherwise starts in the first pick", () => {
    expect(target({ scopedProjectKeys: [], openProjectKey: "elsewhere" })).toEqual({
      kind: "follow",
    });
    expect(target({ scopedProjectKeys: ["grouped", "solo"], openProjectKey: "solo" })).toEqual({
      kind: "follow",
    });
    // Open outside the scope, or nothing open (the default project is not
    // somewhere you are): the first pick wins, never a project left out.
    for (const openProjectKey of ["elsewhere", null]) {
      expect(target({ scopedProjectKeys: ["solo", "grouped"], openProjectKey })).toEqual({
        kind: "member",
        member: { environmentId: "pc", id: "solo-pc" },
      });
    }
  });

  it("starts a grouped first pick on the scoped machine, else on this device", () => {
    expect(target({ scopedProjectKeys: ["grouped"], openProjectKey: null })).toEqual({
      kind: "member",
      member: { environmentId: "mac", id: "grouped-mac" },
    });
    expect(
      target({ scopedProjectKeys: ["grouped"], openProjectKey: null, scopedEnvironmentId: "pc" }),
    ).toEqual({ kind: "member", member: { environmentId: "pc", id: "grouped-pc" } });
  });
});

describe("the inbox's sorts", () => {
  const environmentId = EnvironmentId.make("environment-local");
  const thread = (
    id: string,
    day: number,
    overrides: { title?: string; pinned?: boolean; lastMessageDay?: number } = {},
  ) => {
    const createdAt = `2026-07-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    return {
      environmentId,
      id: ThreadId.make(id),
      title: overrides.title ?? id,
      createdAt,
      updatedAt: createdAt,
      latestUserMessageAt:
        overrides.lastMessageDay === undefined
          ? createdAt
          : `2026-07-${String(overrides.lastMessageDay).padStart(2, "0")}T00:00:00.000Z`,
      pinnedAt: overrides.pinned ? "2026-07-30T00:00:00.000Z" : null,
    };
  };
  const key = (id: string) => scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id)));
  const ids = (threads: readonly { readonly id: string }[]) => threads.map(({ id }) => id);

  it("orders by date or title, and pins lead in every sort", () => {
    const threads = [
      thread("banana", 2),
      thread("Apple 10", 1),
      thread("Apple 9", 4),
      thread("pinned-zebra", 3, { pinned: true }),
    ];
    expect(ids(sortInboxThreadsBy(threads, "created_desc", []))).toEqual([
      "pinned-zebra",
      "Apple 9",
      "banana",
      "Apple 10",
    ]);
    expect(ids(sortInboxThreadsBy(threads, "created_asc", []))).toEqual([
      "pinned-zebra",
      "Apple 10",
      "banana",
      "Apple 9",
    ]);
    // Numbers in a title read as numbers, and case doesn't split the list.
    expect(ids(sortInboxThreadsBy(threads, "title_asc", []))).toEqual([
      "pinned-zebra",
      "Apple 9",
      "Apple 10",
      "banana",
    ]);
  });

  it("puts a project's lead chat first in every sort, ahead of the pins", () => {
    const threads = [
      thread("quiet-lead", 1),
      thread("busy", 2, { lastMessageDay: 29 }),
      thread("pinned", 3, { pinned: true }),
    ];
    const isLead = (entry: { readonly id: string }) => entry.id === "quiet-lead";
    expect(ids(sortInboxThreadsBy(threads, "recent", [], isLead))).toEqual([
      "quiet-lead",
      "pinned",
      "busy",
    ]);
    expect(
      ids(sortInboxThreadsBy(threads, "custom", [key("busy"), key("quiet-lead")], isLead)),
    ).toEqual(["quiet-lead", "pinned", "busy"]);
  });

  it("keeps a custom order through activity, with threads it hasn't placed at the bottom", () => {
    const threads = [
      thread("second", 1, { lastMessageDay: 29 }),
      thread("first", 2),
      thread("newer-unplaced", 6),
      thread("older-unplaced", 5),
      thread("pinned", 3, { pinned: true }),
    ];
    expect(
      ids(sortInboxThreadsBy(threads, "custom", [key("first"), key("second"), key("pinned")])),
    ).toEqual(["pinned", "first", "second", "older-unplaced", "newer-unplaced"]);
  });

  it("starts a custom order from what's on screen, so nothing jumps", () => {
    const threads = [
      thread("old-but-busy", 1, { lastMessageDay: 29 }),
      thread("pinned", 2, { pinned: true }),
      thread("quiet", 3),
    ];
    const onScreen = ids(sortInboxThreadsBy(threads, "recent", []));
    expect(onScreen).toEqual(["pinned", "old-but-busy", "quiet"]);
    const seeded = seedInboxCustomOrder(threads, "recent");
    expect(ids(sortInboxThreadsBy(threads, "custom", seeded))).toEqual(onScreen);
  });

  it("moves a row among its peers and leaves every other thread's place alone", () => {
    const threads = ["a1", "hidden", "b1", "a2", "a3"].map((id, index) => thread(id, index + 1));
    const customOrder = threads.map((row) => key(row.id));
    // a3 to the top of group A: B stays second, and the filtered-out thread stays put.
    expect(
      moveInInboxCustomOrder({
        customOrder,
        threads,
        peers: [key("a1"), key("a2"), key("a3")],
        threadKey: key("a3"),
        toIndex: 0,
      }),
    ).toEqual([key("a3"), key("hidden"), key("b1"), key("a1"), key("a2")]);
  });

  it("places threads the order hadn't named when a move saves it, as they were drawn", () => {
    const threads = [thread("listed", 1), thread("older", 2), thread("newer", 3)];
    expect(
      moveInInboxCustomOrder({
        customOrder: [key("listed")],
        threads,
        peers: [key("listed"), key("older"), key("newer")],
        threadKey: key("newer"),
        toIndex: 1,
      }),
    ).toEqual([key("listed"), key("newer"), key("older")]);
  });

  it("only gives up the place of a thread it can't see once the list is long", () => {
    const seen = thread("seen", 1);
    const unseen = (index: number) => key(`unseen-${index}`);
    const short = [key("seen"), unseen(0)];
    // Archived, or on a computer that's offline: it comes back to its place.
    expect(trimInboxCustomOrder(short, [seen])).toEqual(short);

    const long = [unseen(0), key("seen"), ...Array.from({ length: 1000 }, (_, i) => unseen(i + 1))];
    const trimmed = trimInboxCustomOrder(long, [seen]);
    expect(trimmed).toHaveLength(1000);
    expect(trimmed).toContain(key("seen"));
    expect(trimmed).not.toContain(unseen(0));
    expect(trimmed.at(-1)).toBe(unseen(1000));
  });

  it("puts groups in the dragged order, with new ones after and nothing saved leaving rows alone", () => {
    const rows = [
      { key: "a1", group: "project:a" },
      { key: "b1", group: "project:b" },
      { key: "a2", group: "project:a" },
      { key: "c1", group: "project:c" },
    ];
    const groupOf = (row: (typeof rows)[number]) => row.group;
    expect(orderInboxLiveRowsByGroup(rows, groupOf, [])).toBe(rows);
    // The other grouping's saved order says nothing about these.
    expect(orderInboxLiveRowsByGroup(rows, groupOf, ["computer:x"])).toBe(rows);
    expect(orderInboxLiveRowsByGroup(rows, groupOf, ["project:b"]).map((row) => row.key)).toEqual([
      "b1",
      "a1",
      "a2",
      "c1",
    ]);
  });

  it("keeps a custom-sorted group in place when its top row goes, and puts a new group last", () => {
    const groupOf = (row: { key: string; group: string }) => row.group;
    const groupsOn = (rows: readonly { key: string; group: string }[]) =>
      groupInboxLiveRows(rows, groupOf).map((group) => group.key);
    const draw = (
      rows: readonly { key: string; group: string }[],
      sort: "custom" | "recent",
      draggedOrder: readonly string[],
      seen: readonly string[],
    ) =>
      orderInboxLiveRowsByGroup(
        rows,
        groupOf,
        inboxDrawnGroupOrder({ sort, draggedOrder, customSeenOrder: seen }),
      ).map((row) => row.key);

    const first = [
      { key: "a1", group: "project:a" },
      { key: "b1", group: "project:b" },
      { key: "a2", group: "project:a" },
    ];
    const seen = appendInboxGroupKeys([], groupsOn(first));
    expect(seen).toEqual(["project:a", "project:b"]);
    // a1 is wrapped, and a thread in a new project shows up.
    const later = [
      { key: "b1", group: "project:b" },
      { key: "a2", group: "project:a" },
      { key: "c1", group: "project:c" },
    ];
    const seenLater = appendInboxGroupKeys(seen, groupsOn(later));
    expect(appendInboxGroupKeys(seenLater, groupsOn(later))).toBe(seenLater);
    // A saved list with a repeat still takes a new group.
    expect(appendInboxGroupKeys(["project:a", "project:a"], ["project:b"])).toEqual([
      "project:a",
      "project:b",
    ]);
    expect(draw(later, "custom", [], seenLater)).toEqual(["a2", "b1", "c1"]);
    // A dragged order still wins, and the other sorts follow each group's first row.
    expect(draw(later, "custom", ["project:b"], seenLater)).toEqual(["b1", "a2", "c1"]);
    expect(draw(later, "recent", [], seenLater)).toEqual(["b1", "a2", "c1"]);
  });

  it("counts one line for each group that has pinned and unpinned rows", () => {
    const row = (group: string, pinned: boolean) => ({
      group,
      entry: { thread: { pinnedAt: pinned ? "2026-07-30T00:00:00.000Z" : null } },
    });
    const rows = [row("a", true), row("a", false), row("b", true), row("c", false)];
    expect(countInboxPinDividers(rows, (entry) => entry.group)).toBe(1);
    expect(countInboxPinDividers(rows, () => null)).toBe(1);
    expect(countInboxPinDividers([row("a", false)], () => null)).toBe(0);
  });

  it("moves a group among those on screen, placing them all and leaving hidden ones alone", () => {
    // Nothing saved yet: every group on screen gets a place, so none jumps.
    expect(
      moveInInboxGroupOrder({
        groupOrder: [],
        shownGroups: ["project:a", "project:b", "project:c"],
        groupKey: "project:c",
        toIndex: 0,
      }),
    ).toEqual(["project:c", "project:a", "project:b"]);
    // A filtered-out project and the other grouping's order keep their places.
    expect(
      moveInInboxGroupOrder({
        groupOrder: ["computer:x", "project:a", "project:hidden", "project:b"],
        shownGroups: ["project:a", "project:b"],
        groupKey: "project:b",
        toIndex: 0,
      }),
    ).toEqual(["computer:x", "project:b", "project:hidden", "project:a"]);
  });

  it("lets a row swap only under its own header and on its own side of the pins", () => {
    const rows = [
      {
        group: "a",
        entry: { threadKey: key("pinned-a"), thread: thread("pinned-a", 1, { pinned: true }) },
      },
      { group: "a", entry: { threadKey: key("a1"), thread: thread("a1", 2) } },
      { group: "b", entry: { threadKey: key("b1"), thread: thread("b1", 3) } },
      { group: "a", entry: { threadKey: key("a2"), thread: thread("a2", 4) } },
    ];
    expect(inboxCustomOrderPeers(rows, key("a2"), (row) => row.group)).toEqual([
      key("a1"),
      key("a2"),
    ]);
    // A child thread under its parent isn't a row of the list.
    expect(inboxCustomOrderPeers(rows, key("a-child"), (row) => row.group)).toEqual([]);
  });
});

describe("windowInboxThreads", () => {
  const rows = [
    { id: "p", attention: false, pinned: true },
    { id: "a", attention: false, pinned: false },
    { id: "b", attention: false, pinned: false },
    { id: "c", attention: false, pinned: false },
    { id: "d", attention: true, pinned: false },
    { id: "e", attention: false, pinned: false },
  ];
  const hasAttention = (row: { attention: boolean }) => row.attention;
  const isPinned = (row: { pinned: boolean }) => row.pinned;

  it("folds quiet rows past the limit but never a pin or one that needs you", () => {
    // Hiding a pending approval behind "show more" defeats the approval, and a
    // pin takes no seat from the quiet rows beneath it.
    const { visible, hiddenCount } = windowInboxThreads({
      rows,
      hasAttention,
      isPinned,
      limit: 2,
      expanded: false,
    });

    expect(visible.map((row) => row.id)).toEqual(["p", "a", "b", "d"]);
    expect(hiddenCount).toBe(2);
  });

  it("shows everything when expanded or when the list fits", () => {
    expect(
      windowInboxThreads({ rows, hasAttention, isPinned, limit: 2, expanded: true }).hiddenCount,
    ).toBe(0);
    expect(
      windowInboxThreads({
        rows: rows.slice(0, 3),
        hasAttention,
        isPinned,
        limit: 2,
        expanded: false,
      }).visible.length,
    ).toBe(3);
  });
});

describe("child thread families", () => {
  const status = (label: ThreadStatusPill["label"]): ThreadStatusPill => ({
    label,
    colorClass: `text-${label}`,
    dotClass: `dot-${label}`,
    pulse: false,
  });
  type Entry = InboxFamilyEntry & {
    readonly parent: string | null;
    readonly placedUnder: string | null;
  };
  const entry = (
    id: string,
    options: {
      parent?: string;
      /** The thread the user put it under. */
      under?: string;
      /** The user's order for the threads under it. */
      order?: readonly string[];
      status?: ThreadStatusPill | null;
      done?: boolean;
      createdAt?: string;
      settledAt?: string;
      deliveredAt?: string;
      seenAt?: string;
      wrappedByUser?: boolean;
      title?: string;
    } = {},
  ): Entry => ({
    threadKey: id,
    thread: {
      id: ThreadId.make(id),
      createdAt: options.createdAt ?? "2026-10-01T00:00:00.000Z",
      title: options.title ?? id,
      ...(options.order ? { childOrder: options.order.map((key) => ThreadId.make(key)) } : {}),
    },
    status: options.status ?? null,
    isDone: options.done ?? false,
    settledAt: options.settledAt ?? options.createdAt ?? "2026-10-01T00:00:00.000Z",
    seenAt: options.seenAt,
    deliveredAt: options.deliveredAt ?? null,
    wrappedByUser: options.wrappedByUser ?? false,
    parent: options.parent ?? null,
    placedUnder: options.under ?? null,
  });
  const rowCache = createInboxRowCache<Entry>();
  const sections = (
    entries: readonly Entry[],
    options: {
      open?: readonly string[];
      active?: string;
      /** The open thread its family held when opened; by default the active one. */
      held?: string | null;
      inScope?: (entry: Entry) => boolean;
      now?: string;
    } = {},
  ) =>
    buildInboxSections({
      entries,
      rowCache,
      parentKeyOf: (candidate) => candidate.parent,
      placedParentKeyOf: (candidate) => candidate.placedUnder,
      inScope: options.inScope ?? (() => true),
      isFamilyOpen: (key) => options.open?.includes(key) ?? false,
      activeThreadKey: options.active ?? null,
      heldOpenKey: options.held === undefined ? (options.active ?? null) : options.held,
      now: options.now ?? "2026-10-01T12:00:00.000Z",
      sortLive: (heads) => [...heads],
      sortDone: (heads) => [...heads],
    });

  it("keeps unchanged rows through a stream and refreshes a parent when a child arrives", () => {
    const parent = entry("parent");
    const wrapped = entry("wrapped", { done: true });
    const before = sections([parent, wrapped, entry("stream")]);
    const after = sections([parent, wrapped, entry("stream", { status: status("Working") })]);
    expect(after.live[0]).toBe(before.live[0]);
    expect(after.done[0]).toBe(before.done[0]);
    expect(after.live[1]).not.toBe(before.live[1]);
    const child = entry("child", { parent: "parent" });
    expect(sections([parent, child]).live[0]?.children).toEqual([child]);
    expect(sections([parent]).live[0]?.children).toEqual([]);
  });

  it("shortens a family's titles over every child, drawn or folded, as the tabs do", () => {
    const entries = [
      entry("lead"),
      entry("android", { parent: "lead", title: "Pull Station: Android toolchain" }),
      entry("polish", { parent: "lead", title: "Pull Station: UI polish pass" }),
      entry("notes", { parent: "lead", title: "Write release notes" }),
    ];
    // Folded, no child is drawn, but the labels stay what they are when open.
    const [folded] = sections(entries).live;
    expect(folded!.shownChildren).toEqual([]);
    expect(Object.fromEntries(folded!.childShortTitles)).toEqual({
      android: "Android toolchain",
      polish: "UI polish pass",
    });

    // Wrapped with its family: the child open in the chat, drawn under it, reads the same.
    const wrapped = entries.map((candidate) => ({ ...candidate, isDone: true }));
    const [done] = sections(wrapped, { active: "android" }).done;
    expect(done!.openChild?.threadKey).toBe("android");
    expect(done!.childShortTitles.get("android")).toBe("Android toolchain");
  });

  it("takes one seat per family and lists exactly the rows it draws", () => {
    // Children never stand as live rows of their own while their parent is
    // live; a family folds as one row, and the keyboard walks what is drawn.
    const entries = [
      entry("release"),
      entry("changelog", { parent: "release", createdAt: "2026-10-01T00:02:00.000Z" }),
      entry("flake", { parent: "release", createdAt: "2026-10-01T00:01:00.000Z" }),
      entry("paste"),
      entry("hero"),
    ];
    const open = sections(entries, { open: ["release"] });
    expect(open.live.map((row) => row.entry.threadKey)).toEqual(["release", "paste", "hero"]);

    const { visible, hiddenCount } = windowInboxThreads({
      rows: open.live,
      hasAttention: inboxLiveRowHasAttention,
      isPinned: () => false,
      limit: 2,
      expanded: false,
    });
    expect(hiddenCount).toBe(1);
    // Children keep creation order under their parent.
    expect(visible.flatMap(inboxLiveRowThreadKeys)).toEqual([
      "release",
      "flake",
      "changelog",
      "paste",
    ]);

    // Closed (the default), the children take no rows at all.
    expect(sections(entries).live.flatMap(inboxLiveRowThreadKeys)).toEqual([
      "release",
      "paste",
      "hero",
    ]);
  });

  it("keeps the family of the thread open in the chat past both folds", () => {
    // A quiet, wrapped child is open: its live parent sits past the live
    // fold, and in Wrapped a wrapped family past the shelf's limit holds it.
    const live = sections(
      [
        entry("a"),
        entry("b"),
        entry("parent"),
        entry("open-child", { parent: "parent", done: true }),
      ],
      { active: "open-child" },
    ).live;
    const { visible } = windowInboxThreads({
      rows: live,
      hasAttention: (row) =>
        inboxLiveRowHasAttention(row) || inboxLiveRowHoldsOpenChild(row, "open-child"),
      isPinned: () => false,
      limit: 2,
      expanded: false,
    });
    expect(visible.flatMap(inboxLiveRowThreadKeys)).toEqual(["a", "b", "parent", "open-child"]);

    const done = sections(
      [
        entry("x", { done: true }),
        entry("y", { done: true }),
        entry("wrapped-parent", { done: true }),
        entry("wrapped-open-child", { parent: "wrapped-parent", done: true }),
        entry("z", { done: true }),
      ],
      { active: "wrapped-open-child" },
    ).done;
    expect(
      windowInboxDoneRows(
        mergeWrappedShelfRows(done, [], () => null),
        2,
        "wrapped-open-child",
      ).map((row) => row.key),
    ).toEqual(["x", "y", "wrapped-parent"]);

    // A wrapped thread open in the chat past the shelf's limit stays too.
    const doneWithOpenRow = sections(
      [entry("x", { done: true }), entry("y", { done: true }), entry("z", { done: true })],
      { active: "z" },
    ).done;
    expect(
      windowInboxDoneRows(
        mergeWrappedShelfRows(doneWithOpenRow, [], () => null),
        2,
        "z",
      ).map((row) => row.key),
    ).toEqual(["x", "y", "z"]);
  });

  it("gives a quiet parent a seat past the fold when one of its threads has a status", () => {
    const entries = [
      entry("a"),
      entry("b"),
      entry("parent"),
      entry("child", { parent: "parent", status: status("Working") }),
    ];
    const { visible } = windowInboxThreads({
      rows: sections(entries).live,
      hasAttention: inboxLiveRowHasAttention,
      isPinned: () => false,
      limit: 2,
      expanded: false,
    });
    expect(visible.map((row) => row.entry.threadKey)).toEqual(["a", "b", "parent"]);
  });

  it("keeps a closed family's thread in view while it needs you or is open in the chat", () => {
    const entries = [
      entry("release"),
      entry("working", { parent: "release", status: status("Working") }),
      entry("needs-input", { parent: "release", status: status("Awaiting Input") }),
      entry("open-in-chat", { parent: "release", done: true }),
      entry("finished", { parent: "release", done: true }),
    ];
    const [family] = sections(entries, { active: "open-in-chat" }).live;
    expect(family?.shownChildren.map((child) => child.threadKey)).toEqual([
      "needs-input",
      "open-in-chat",
    ]);
  });

  it("lets a live child of a wrapped parent stand on its own until it is done", () => {
    const entries = [
      entry("release", { done: true }),
      entry("still-working", { parent: "release", status: status("Working") }),
      entry("finished", { parent: "release", done: true }),
    ];
    const { live, done } = sections(entries);
    expect(live.map((row) => [row.entry.threadKey, row.wrappedParent?.threadKey])).toEqual([
      ["still-working", "release"],
    ]);
    // The wrapped parent counts its whole family, and its wrapped threads
    // live inside it rather than as rows of their own.
    expect(done.map((row) => [row.entry.threadKey, row.children.length])).toEqual([["release", 2]]);

    // Once it is done too, it joins its family in Wrapped.
    const settled = sections([
      entry("release", { done: true }),
      entry("still-working", { parent: "release", done: true }),
    ]);
    expect(settled.live).toEqual([]);
    expect(settled.done.map((row) => row.entry.threadKey)).toEqual(["release"]);
  });

  it("moves a finished child from its live parent's family to Wrapped once its work was seen", () => {
    const finishedAt = "2026-10-01T11:00:00.000Z";
    const family = (
      parent: Parameters<typeof entry>[1],
      child: Parameters<typeof entry>[1],
      options: { active?: string; held?: string | null; now?: string } = {},
    ) =>
      sections(
        [
          entry("review", parent),
          entry("helper", { parent: "review", done: true, settledAt: finishedAt, ...child }),
        ],
        options,
      );
    const layout = (result: ReturnType<typeof family>) => ({
      family: result.live.map((row) => [
        row.entry.threadKey,
        ...row.children.map((child) => child.threadKey),
      ]),
      wrapped: result.done.map((row) => [row.entry.threadKey, row.startedBy?.threadKey ?? null]),
    });
    const stays = { family: [["review", "helper"]], wrapped: [] };
    const leaves = { family: [["review"]], wrapped: [["helper", "review"]] };

    // It wrapped itself while the user was away: it waits under the parent.
    expect(layout(family({ seenAt: "2026-10-01T10:00:00.000Z" }, {}))).toEqual(stays);
    expect(childThreadsSummaryText(summarizeChildThreads(family({}, {}).live[0]!.children))).toBe(
      "1 thread finished",
    );
    // Seen since, through the parent or in the child itself, it stands in
    // Wrapped naming its parent, and the parent's family line goes with it.
    expect(layout(family({ seenAt: "2026-10-01T12:00:00.000Z" }, {}))).toEqual(leaves);
    expect(layout(family({}, { seenAt: finishedAt }))).toEqual(leaves);
    // An answer its background work handed back later: a parent seen before
    // the delivery has not shown it yet.
    const deliveredLate = { deliveredAt: "2026-10-01T11:30:00.000Z" };
    expect(layout(family({ seenAt: "2026-10-01T11:15:00.000Z" }, deliveredLate))).toEqual(stays);
    expect(layout(family({ seenAt: "2026-10-01T11:45:00.000Z" }, deliveredLate))).toEqual(leaves);
    // Wrapped by the user's own hand, it goes at once.
    expect(layout(family({}, { wrappedByUser: true }))).toEqual(leaves);
    // Never seen, it still waits no longer than a quiet thread would.
    expect(layout(family({}, {}, { now: "2026-10-03T10:59:00.000Z" }))).toEqual(stays);
    expect(layout(family({}, {}, { now: "2026-10-03T11:01:00.000Z" }))).toEqual(leaves);
    // Open in the chat, it stays where it is until the user moves on.
    expect(
      layout(family({ seenAt: "2026-10-01T12:00:00.000Z" }, {}, { active: "helper" })),
    ).toEqual(stays);
    // Opened from Wrapped after it left, it stays in Wrapped.
    expect(layout(family({}, { wrappedByUser: true }, { active: "helper", held: null }))).toEqual(
      leaves,
    );
    expect(
      layout(family({ seenAt: "2026-10-01T12:00:00.000Z" }, {}, { active: "helper", held: null })),
    ).toEqual(leaves);
    // Reopened, it is a live child again.
    expect(layout(family({ seenAt: "2026-10-01T12:00:00.000Z" }, { done: false }))).toEqual(stays);
    // Once the parent wraps, the child folds back inside it.
    const parentWrapped = family({ done: true, seenAt: "2026-10-01T12:00:00.000Z" }, {});
    expect(parentWrapped.done.map((row) => [row.entry.threadKey, row.children.length])).toEqual([
      ["review", 1],
    ]);
    // Standing apart because the scope hides its parent, it names it too.
    const scopedOut = buildInboxSections({
      entries: [
        entry("review"),
        entry("helper", { parent: "review", done: true, settledAt: finishedAt }),
      ],
      parentKeyOf: (candidate) => candidate.parent,
      inScope: (candidate) => candidate.threadKey !== "review",
      standsAlone: () => true,
      isFamilyOpen: () => false,
      activeThreadKey: null,
      heldOpenKey: null,
      now: "2026-10-01T12:00:00.000Z",
      sortLive: (heads) => [...heads],
      sortDone: (heads) => [...heads],
    });
    expect(scopedOut.done.map((row) => [row.entry.threadKey, row.startedBy?.threadKey])).toEqual([
      ["helper", "review"],
    ]);
  });

  it("holds an opened child in its family only if it was there when opened", () => {
    const finishedAt = "2026-10-01T11:00:00.000Z";
    const now = "2026-10-01T12:00:00.000Z";
    const held = (
      child: Parameters<typeof entry>[1],
      openKey = "helper",
      remote: readonly InboxRemoteChild[] = [],
    ) =>
      wasOpenThreadInLiveFamily({
        openKey,
        entries: [
          entry("review"),
          entry("helper", { parent: "review", done: true, settledAt: finishedAt, ...child }),
        ],
        parentKeyOf: (candidate) => candidate.parent,
        remoteChildrenOf: (parent) => (parent.threadKey === "review" ? remote : []),
        now,
      });
    // Still under its parent (wrapped itself, not yet seen): held.
    expect(held({})).toBe(true);
    // Already in Wrapped (the user wrapped it, or it was seen): not held.
    expect(held({ wrappedByUser: true })).toBe(false);
    expect(held({ seenAt: finishedAt })).toBe(false);
    // A thread with no parent has no family to hold it in.
    expect(held({}, "review")).toBe(true);
    // Nothing known about it yet: undecided.
    expect(held({}, "unknown")).toBeNull();
    // A child on a computer this app can't see, by the parent's record.
    const remote = {
      threadKey: "remote-helper",
      isDone: true,
      status: null,
      settledAt: finishedAt,
      wrappedByUser: true,
    } as unknown as InboxRemoteChild;
    expect(held({}, "remote-helper", [remote])).toBe(false);
    expect(held({}, "remote-helper", [{ ...remote, wrappedByUser: false }])).toBe(true);

    // Its parent not loaded yet: undecided, unless it left on its own.
    const orphan = (child: Parameters<typeof entry>[1], seenAtWhenOpened?: string) =>
      wasOpenThreadInLiveFamily({
        openKey: "helper",
        entries: [
          entry("helper", { parent: "review", done: true, settledAt: finishedAt, ...child }),
        ],
        parentKeyOf: (candidate) => candidate.parent,
        remoteChildrenOf: () => [],
        seenAtWhenOpened: seenAtWhenOpened === undefined ? undefined : { value: seenAtWhenOpened },
        now,
      });
    expect(orphan({})).toBeNull();
    expect(orphan({ wrappedByUser: true })).toBe(false);
    // Judged by its seen stamp from before the visit, not the visit's own.
    expect(orphan({ seenAt: now }, "2026-10-01T10:00:00.000Z")).toBeNull();
    expect(held({ seenAt: now })).toBe(false);
    expect(
      wasOpenThreadInLiveFamily({
        openKey: "helper",
        entries: [
          entry("review"),
          entry("helper", { parent: "review", done: true, settledAt: finishedAt, seenAt: now }),
        ],
        parentKeyOf: (candidate) => candidate.parent,
        remoteChildrenOf: () => [],
        seenAtWhenOpened: { value: undefined },
        now,
      }),
    ).toBe(true);
  });

  it("treats a separated child as a thread of its own, and scopes a family by its parent", () => {
    // `parentKeyOf` names only attached parents: a separated child has none.
    const entries = [
      entry("release"),
      entry("separated"),
      entry("attached", { parent: "release" }),
    ];
    expect(sections(entries).live.map((row) => row.entry.threadKey)).toEqual([
      "release",
      "separated",
    ]);
    // A scope that would drop the child keeps it with its parent, and one
    // that drops the parent takes the child with it.
    expect(
      sections(entries, {
        open: ["release"],
        inScope: (candidate) => candidate.threadKey !== "attached",
      }).live.flatMap(inboxLiveRowThreadKeys),
    ).toEqual(["release", "attached", "separated"]);
    expect(
      sections(entries, {
        inScope: (candidate) => candidate.threadKey !== "release",
      }).live.map((row) => row.entry.threadKey),
    ).toEqual(["separated"]);
  });

  it("draws threads the user put under one in their order, off the line, with the ones those started", () => {
    const entries = [
      entry("release", { order: ["design", "changelog", "flake"] }),
      entry("flake", { parent: "release", createdAt: "2026-10-01T00:01:00.000Z" }),
      entry("changelog", { parent: "release", createdAt: "2026-10-01T00:02:00.000Z" }),
      entry("design", { under: "release", done: true }),
      entry("icons", { parent: "design" }),
      // Not in the order yet: after the ones that are.
      entry("newest", { under: "release", createdAt: "2026-10-01T00:03:00.000Z" }),
      entry("paste"),
    ];
    const { live, done } = sections(entries, { open: ["release"] });
    expect(live.map((row) => row.entry.threadKey)).toEqual(["release", "paste"]);
    // Wrapped, it still sits where the user put it.
    expect(done).toEqual([]);
    const lines = (row: (typeof live)[number]) =>
      inboxFamilyRows(row).map(({ child, line, starterLine, placed }) => [
        child.threadKey,
        `${line.passes ? "|" : ""}${line.elbow ? "L" : ""}`,
        starterLine === null ? null : `${starterLine.passes ? "|" : ""}L`,
        placed,
      ]);
    expect(lines(live[0]!)).toEqual([
      ["design", "|", null, true],
      ["icons", "|", "L", false],
      ["changelog", "|L", null, false],
      ["flake", "L", null, false],
      ["newest", "", null, true],
    ]);

    // Wrapped there, it holds the threads it started, wrapped or not: Wrapped has no row for them.
    const wrappedToo = entries.map((candidate) =>
      candidate.threadKey === "icons" ? { ...candidate, isDone: true } : candidate,
    );
    const { live: held, done: shelf } = sections(wrappedToo, { open: ["release"] });
    expect(held[0]!.shownChildren.map((child) => child.threadKey)).toContain("icons");
    expect(shelf).toEqual([]);

    // Folded, one that needs the user brings the thread that started it along.
    const [folded] = sections(
      entries.map((candidate) =>
        candidate.threadKey === "icons"
          ? { ...candidate, status: status("Awaiting Input") }
          : candidate,
      ),
    ).live;
    expect(folded!.shownChildren.map((child) => child.threadKey)).toEqual(["design", "icons"]);
  });

  it("gives a thread back its own row while the one the user put it under is wrapped or gone", () => {
    const wrapped = sections([
      entry("release", { done: true }),
      entry("design", { under: "release" }),
      entry("notes", { under: "release", done: true }),
      entry("orphan", { under: "archived" }),
    ]);
    expect(
      wrapped.live.map((row) => [row.entry.threadKey, row.wrappedParent?.threadKey ?? null]),
    ).toEqual([
      ["design", "release"],
      ["orphan", null],
    ]);
    expect(
      wrapped.done.map((row) => [row.entry.threadKey, row.placedUnder?.threadKey ?? null]),
    ).toEqual([
      ["release", null],
      ["notes", "release"],
    ]);
    // It goes with the thread it is under, not with its own project's scope.
    const scoped = sections([entry("release"), entry("design", { under: "release" })], {
      inScope: (candidate) => candidate.threadKey === "release",
    });
    expect(scoped.live.map((row) => row.children.map((child) => child.threadKey))).toEqual([
      ["design"],
    ]);
  });

  it("says what matters most on the summary line", () => {
    const summary = (children: readonly Entry[]) =>
      childThreadsSummaryText(summarizeChildThreads(children));
    const working = entry("w", { status: status("Working") });
    const failed = entry("f", { status: status("Failed") });
    const needsYou = entry("n", { status: status("Pending Approval") });
    const finished = entry("d", { done: true });

    expect(summary([working, failed, needsYou, finished])).toBe("4 threads · 1 needs you");
    expect(summary([working, failed, finished])).toBe("3 threads · 1 failed");
    expect(summary([working, finished])).toBe("2 threads · 1 working");
    expect(summary([finished])).toBe("1 thread finished");
    // A wrapped thread's old status no longer counts, and its dot goes grey.
    const wrappedFailure = entry("x", { status: status("Failed"), done: true });
    expect(summary([wrappedFailure])).toBe("1 thread finished");
    expect(summarizeChildThreads([working, wrappedFailure]).dots).toEqual(["dot-Working", null]);
    // Past eight dots, the rest are counted instead.
    const many = Array.from({ length: 11 }, (_, index) => entry(`c${index}`));
    expect(summarizeChildThreads(many).dots).toHaveLength(8);
    expect(summarizeChildThreads(many).hiddenDotCount).toBe(3);
  });

  it("groups families where their parent goes, keeping list order and counting children", () => {
    const groupOf: Record<string, string> = {
      pinned: "mac",
      release: "mac",
      paste: "windows",
      hero: "mac",
    };
    const live = sections([
      entry("pinned"),
      entry("paste", { status: status("Awaiting Input") }),
      entry("release"),
      // Children follow their parent into its group, wherever they would go.
      entry("flake", { parent: "release", status: status("Working") }),
      entry("notes", { parent: "release", status: status("Pending Approval") }),
      entry("old", { parent: "release", status: status("Working"), done: true }),
      entry("hero", { status: status("Working") }),
    ]).live;

    const groups = groupInboxLiveRows(live, (row) => groupOf[row.entry.threadKey]!);
    // Each group sits where its first row stood, and keeps the rows' order,
    // so a pin that led the list still leads its group.
    expect(groups.map((group) => group.key)).toEqual(["mac", "windows"]);
    expect(groups[0]!.rows.map((row) => row.entry.threadKey)).toEqual([
      "pinned",
      "release",
      "hero",
    ]);
    // A wrapped child no longer counts; a live one does, under its parent.
    expect(countInboxRowAttention(groups[0]!.rows)).toEqual({ needsYou: 1, working: 2 });
    expect(countInboxRowAttention(groups[1]!.rows)).toEqual({ needsYou: 1, working: 0 });
  });
});

describe("families across computers", () => {
  const mac = EnvironmentId.make("environment-mac");
  const windows = EnvironmentId.make("environment-windows");
  const working: ThreadStatusPill = {
    label: "Working",
    colorClass: "text-working",
    dotClass: "dot-working",
    pulse: true,
  };
  type FamilyThread = Pick<
    SidebarThreadSummary,
    | "id"
    | "createdAt"
    | "environmentId"
    | "parentThreadId"
    | "attachedToParent"
    | "remoteOrigin"
    | "remoteChildren"
    | "remoteChildStarts"
    | "localChildStarts"
  >;
  type Entry = InboxFamilyEntry & { readonly thread: FamilyThread };
  const keyOf = (environmentId: EnvironmentId, id: string) =>
    scopedThreadKey(scopeThreadRef(environmentId, ThreadId.make(id)));
  const entry = (
    environmentId: EnvironmentId,
    id: string,
    options: {
      startedOnMacBy?: string;
      status?: ThreadStatusPill | null;
      remoteChildren?: FamilyThread["remoteChildren"];
      remoteChildStarts?: FamilyThread["remoteChildStarts"];
      localChildStarts?: FamilyThread["localChildStarts"];
      childOf?: string;
    } = {},
  ): Entry => ({
    threadKey: keyOf(environmentId, id),
    thread: {
      id: ThreadId.make(id),
      createdAt: "2026-10-21T09:00:00.000Z",
      title: id,
      environmentId,
      parentThreadId: options.childOf === undefined ? null : ThreadId.make(options.childOf),
      attachedToParent: options.childOf !== undefined,
      remoteOrigin:
        options.startedOnMacBy === undefined
          ? null
          : {
              linkDeviceId: "device-mac",
              environmentId: mac,
              environmentLabel: "Mac mini",
              threadId: ThreadId.make(options.startedOnMacBy),
              threadTitle: "Ship the 0.6 release",
            },
      ...(options.remoteChildren ? { remoteChildren: options.remoteChildren } : {}),
      ...(options.remoteChildStarts ? { remoteChildStarts: options.remoteChildStarts } : {}),
      ...(options.localChildStarts ? { localChildStarts: options.localChildStarts } : {}),
    },
    status: options.status ?? null,
    isDone: false,
    settledAt: "2026-10-21T09:00:00.000Z",
    seenAt: undefined,
    wrappedByUser: false,
  });
  // The sidebar's rules: families by environment-scoped keys, the machine
  // filter, and a parent's record of the children this app can't see.
  const sections = (
    entries: readonly Entry[],
    options: {
      machine?: EnvironmentId;
      hidden?: readonly string[];
      open?: boolean;
      computersWithThreads?: readonly EnvironmentId[];
      wrapUpOnFinish?: boolean;
      /** The Mac's link to Windows is gone. */
      unlinked?: boolean;
      now?: string;
    } = {},
  ) => {
    const now = options.now ?? "2026-10-21T10:00:00.000Z";
    const inScope = (candidate: Entry) =>
      (options.machine === undefined || candidate.thread.environmentId === options.machine) &&
      !(options.hidden ?? []).includes(candidate.threadKey);
    return buildInboxSections({
      entries,
      parentKeyOf: (candidate) => familyParentKeyOf(candidate.thread),
      inScope,
      standsAlone: (child, parent) =>
        options.machine !== undefined &&
        parent.thread.environmentId !== options.machine &&
        inScope(child),
      remoteChildrenOf: (parent) =>
        resolveRemoteFamilyChildren({
          parent: parent.thread,
          canSeeComputer: (environmentId) =>
            (options.computersWithThreads ?? [mac, windows]).includes(environmentId),
          computerLabel: (_environmentId, lastKnown) => lastKnown,
          hasThread: (threadId) =>
            entries.some(
              (candidate) => candidate.threadKey === keyOf(parent.thread.environmentId, threadId),
            ),
          filing: {
            now,
            wrapUpOnFinish: options.wrapUpOnFinish ?? true,
            autoDoneAfterDays: 2,
            linked: () => options.unlinked !== true,
          },
        }),
      isFamilyOpen: () => options.open ?? false,
      activeThreadKey: null,
      heldOpenKey: null,
      now,
      sortLive: (heads) => [...heads],
      sortDone: (heads) => [...heads],
    });
  };

  const release = entry(mac, "release");
  const flakyTest = entry(windows, "flaky-test", { startedOnMacBy: "release", status: working });
  const paste = entry(windows, "paste");

  it("nests a thread another computer's agent started under its parent, in the parent's group", () => {
    const live = sections([release, flakyTest, paste], { open: true }).live;
    expect(live.flatMap(inboxLiveRowThreadKeys)).toEqual([
      release.threadKey,
      flakyTest.threadKey,
      paste.threadKey,
    ]);
    expect(childThreadsSummaryText(summarizeChildThreads(live[0]!.children))).toBe(
      "1 thread · 1 working",
    );
    // Grouped by computer, the family stays in its parent's group, and that
    // group counts the child working on the other computer.
    const groups = groupInboxLiveRows(live, (row) => row.entry.thread.environmentId);
    expect(groups.map((group) => [group.key, group.rows.length])).toEqual([
      [mac, 1],
      [windows, 1],
    ]);
    expect(countInboxRowAttention(groups[0]!.rows)).toEqual({ needsYou: 0, working: 1 });
    expect(countInboxRowAttention(groups[1]!.rows)).toEqual({ needsYou: 0, working: 0 });
  });

  it("lets a child stand on its own when the machine filter hides only its parent's computer", () => {
    // Showing Windows: the child is its own row, naming the parent it left.
    const windowsOnly = sections([release, flakyTest, paste], { machine: windows }).live;
    expect(
      windowsOnly.map((row) => [row.entry.threadKey, row.scopedOutParent?.threadKey ?? null]),
    ).toEqual([
      [flakyTest.threadKey, release.threadKey],
      [paste.threadKey, null],
    ]);
    // Showing the Mac: the child travels with its parent.
    const macOnly = sections([release, flakyTest, paste], { machine: mac, open: true }).live;
    expect(macOnly.flatMap(inboxLiveRowThreadKeys)).toEqual([
      release.threadKey,
      flakyTest.threadKey,
    ]);
    // A scope that hides the parent for any other reason (a project) takes
    // the child with it.
    expect(
      sections([release, flakyTest, paste], { hidden: [release.threadKey] }).live.map(
        (row) => row.entry.threadKey,
      ),
    ).toEqual([paste.threadKey]);
  });

  it("shows children on a computer the app can't see from the parent's record, never beside the thread", () => {
    const recorded = (
      threadId: string,
      title: string,
      cachedStatus: string,
      followed?: boolean,
    ) => ({
      environmentId: windows,
      label: "Windows PC",
      threadId: ThreadId.make(threadId),
      handle: "Codex",
      title,
      attachmentEpoch: 0,
      cachedStatus,
      updatedAt: "2026-10-21T09:05:00.000Z",
      ...(followed !== undefined ? { followed } : {}),
    });
    const start = (requestId: string, title: string, status: "accepted" | "awaiting_approval") => ({
      requestId: ChildRequestId.make(requestId),
      environmentId: windows,
      label: "Windows PC",
      title,
      status,
      createdAt: "2026-10-21T09:06:00.000Z",
    });
    const parent = entry(mac, "release", {
      remoteChildren: [
        recorded("flaky-test", "Fix the flaky test", "needs the user"),
        recorded("docs", "Update the docs", "wrapped"),
        // Its answer came in: nothing is open to it, so nothing more is heard.
        recorded("checks", "Run the Windows checks", "idle", false),
        // Answered too, but a sibling keeps Windows watched and it works again.
        recorded("rerun", "Rerun the benchmark", "working", false),
      ],
      remoteChildStarts: [
        start("request-changelog", "Write the changelog", "awaiting_approval"),
        start("request-notes", "Draft the notes", "accepted"),
      ],
    });

    // The app can't see Windows: every child comes from the parent's record.
    const [unseen] = sections([parent], { computersWithThreads: [mac] }).live;
    expect(
      unseen!.remoteChildren.map((child) => [child.title, remoteChildStatusText(child)]),
    ).toEqual([
      ["Fix the flaky test", "needs you"],
      ["Update the docs", "wrapped"],
      ["Run the Windows checks", "idle"],
      ["Rerun the benchmark", "working"],
      ["Write the changelog", "Waiting for Windows PC to allow it"],
      ["Draft the notes", "Starting on Windows PC"],
    ]);
    // Closed, the family still shows what waits on the user.
    expect(unseen!.shownRemoteChildren.map((child) => child.title)).toEqual([
      "Fix the flaky test",
      "Write the changelog",
    ]);
    expect(
      childThreadsSummaryText(
        summarizeChildThreads([...unseen!.children, ...unseen!.remoteChildren]),
      ),
    ).toBe("6 threads · 2 needs you");
    expect(countInboxRowAttention([unseen!])).toEqual({ needsYou: 2, working: 2 });

    // From a computer that says nothing of filing (an older one): wrapped
    // there, or answered and no longer followed, and seen through the parent
    // since, each leaves the family for a row of its own in Wrapped.
    const visitedParent = { ...parent, seenAt: "2026-10-21T09:10:00.000Z" };
    const visitedSections = sections([visitedParent], { computersWithThreads: [mac] });
    const [visited] = visitedSections.live;
    expect(visited!.remoteChildren.map((child) => child.title)).toEqual([
      "Fix the flaky test",
      "Rerun the benchmark",
      "Write the changelog",
      "Draft the notes",
    ]);
    expect(
      visitedSections.doneRemote.map((row) => [row.child.title, row.startedBy.threadKey]),
    ).toEqual([
      ["Update the docs", visitedParent.threadKey],
      ["Run the Windows checks", visitedParent.threadKey],
    ]);
    // With "wrap up finished child threads" off, the answered one stays.
    const [kept] = sections([visitedParent], {
      computersWithThreads: [mac],
      wrapUpOnFinish: false,
    }).live;
    expect(kept!.remoteChildren.map((child) => child.title)).toContain("Run the Windows checks");

    // The child's thread is in the list after all: it is the row, once.
    const withThread = sections([parent, flakyTest], { computersWithThreads: [mac] }).live[0]!;
    expect(withThread.children.map((child) => child.threadKey)).toEqual([flakyTest.threadKey]);
    expect(withThread.remoteChildren.map((child) => child.threadKey)).not.toContain(
      flakyTest.threadKey,
    );

    // The app sees Windows: its threads speak for themselves, and a start it
    // took shows up there as its thread. A start still waiting for its Allow
    // has no thread anywhere, so it stays.
    const [seen] = sections([parent], { computersWithThreads: [mac, windows] }).live;
    expect(seen!.remoteChildren.map((child) => child.title)).toEqual(["Write the changelog"]);
  });

  it("files a child on another computer the way that computer does, and wraps it into Wrapped", () => {
    const filing = (overrides: Partial<RemoteThreadFiling> = {}): RemoteThreadFiling => ({
      handedBackAt: "2026-10-21T09:06:00.000Z",
      pinned: false,
      override: null,
      lastActivityAt: "2026-10-21T09:05:00.000Z",
      seenAt: null,
      unseen: true,
      waiting: false,
      archived: false,
      ...overrides,
    });
    const record = (
      cachedStatus: string,
      childFiling: RemoteThreadFiling,
      override?: { readonly state: "done" | "active"; readonly at: string },
    ) => ({
      environmentId: windows,
      label: "Windows PC",
      threadId: ThreadId.make("checks"),
      handle: "Codex",
      title: "Run the Windows checks",
      attachmentEpoch: 0,
      cachedStatus,
      updatedAt: "2026-10-21T09:05:00.000Z",
      followed: false,
      filing: childFiling,
      ...(override !== undefined ? { override } : {}),
    });
    // The parent was seen after the answer came back.
    const place = (child: ReturnType<typeof record>, options: { unlinked?: boolean } = {}) => {
      const parent = {
        ...entry(mac, "release", { remoteChildren: [child] }),
        seenAt: "2026-10-21T09:10:00.000Z",
      };
      const result = sections([parent], { computersWithThreads: [mac], ...options });
      return {
        family: result.live[0]?.remoteChildren ?? [],
        wrapped: result.doneRemote.map((row) => row.child.title),
      };
    };
    const inFamily = { family: [expect.objectContaining({ title: "Run the Windows checks" })] };
    const inWrapped = { family: [], wrapped: ["Run the Windows checks"] };

    // Its answer reached the parent: it wraps there and here alike, and once
    // the parent was seen it has a row in Wrapped instead of vanishing.
    expect(place(record("idle", filing()))).toEqual(inWrapped);
    // Picked up again there: back under its parent, working.
    const typedThere = filing({ handedBackAt: null, lastActivityAt: "2026-10-21T09:30:00.000Z" });
    expect(place(record("working", typedThere))).toMatchObject({ ...inFamily, wrapped: [] });
    // That turn ended without going back to the parent and nobody saw it
    // there: it stays, until it is wrapped up from here.
    expect(place(record("idle", typedThere))).toMatchObject({ ...inFamily, wrapped: [] });
    const wrappedHere = { state: "done" as const, at: "2026-10-21T09:40:00.000Z" };
    expect(place(record("idle", typedThere, wrappedHere))).toEqual(inWrapped);
    // Reopened there after that: the freshest word stands.
    expect(
      place(
        record(
          "idle",
          { ...typedThere, override: { state: "active", at: "2026-10-21T09:45:00.000Z" } },
          wrappedHere,
        ),
      ),
    ).toMatchObject({ ...inFamily, wrapped: [] });
    // Pinned there, kept here; archived there, gone from the family at once.
    expect(place(record("idle", filing({ pinned: true })))).toMatchObject(inFamily);
    expect(place(record("idle", filing({ archived: true, handedBackAt: null })))).toEqual(
      inWrapped,
    );
    // A failure holds it until someone opens it there, even with its answer back.
    expect(place(record("failed", filing()))).toMatchObject(inFamily);
    expect(place(record("failed", filing({ unseen: false })))).toEqual(inWrapped);
    // Once that computer has the Wrap up given here, a failure after it holds
    // it again, as it does there.
    expect(
      place(record("failed", filing({ handedBackAt: null, override: wrappedHere }), wrappedHere)),
    ).toMatchObject(inFamily);
    // Bound to start again there (a usage reset): kept, whatever was said.
    expect(
      place(record("idle", filing({ waiting: true }), wrappedHere)).family.map(
        (child) => child.canWrap,
      ),
    ).toEqual([false]);
    // Archived there: nothing here brings it back, so it offers no Reopen.
    const archived = sections(
      [
        {
          ...entry(mac, "release", {
            remoteChildren: [record("idle", filing({ archived: true }))],
          }),
          seenAt: "2026-10-21T09:10:00.000Z",
        },
      ],
      { computersWithThreads: [mac] },
    ).doneRemote;
    expect(archived.map((row) => row.child.canWrap)).toEqual([false]);

    // The link to Windows is gone: its last word is history (no status), and
    // it can be wrapped up from here whatever that word was.
    const unlinked = place(record("working", typedThere), { unlinked: true });
    expect(unlinked.family.map((child) => [child.status, child.canWrap])).toEqual([[null, true]]);
    expect(place(record("working", typedThere, wrappedHere), { unlinked: true })).toEqual(
      inWrapped,
    );
  });

  it("places children from other computers among the wrapped threads by when each wrapped", () => {
    const thread = (key: string) => ({ entry: { threadKey: key } }) as InboxDoneRow<Entry>;
    const remote = (key: string, settledAt: string) =>
      ({ child: { threadKey: key, settledAt } }) as InboxDoneRemoteRow<Entry>;
    const doneAt: Record<string, string> = {
      newest: "2026-10-21T09:50:00.000Z",
      older: "2026-10-21T09:10:00.000Z",
    };
    const rows = mergeWrappedShelfRows(
      [thread("newest"), thread("older")],
      [remote("between", "2026-10-21T09:30:00.000Z"), remote("oldest", "2026-10-20T09:00:00.000Z")],
      (row) => doneAt[row.entry.threadKey] ?? null,
    );
    expect(rows.map((row) => [row.kind, row.key])).toEqual([
      ["thread", "newest"],
      ["remote", "between"],
      ["thread", "older"],
      ["remote", "oldest"],
    ]);
  });

  it("keeps a wrapped parent live while a child the app can't see still works or needs the user", () => {
    const recorded = (cachedStatus: string) => ({
      environmentId: windows,
      label: "Windows PC",
      threadId: ThreadId.make("flaky-test"),
      handle: "Codex",
      title: "Fix the flaky test",
      attachmentEpoch: 0,
      cachedStatus,
      updatedAt: "2026-10-21T09:05:00.000Z",
    });
    const wrappedParent = (cachedStatus: string): Entry => ({
      ...entry(mac, "release", { remoteChildren: [recorded(cachedStatus)] }),
      isDone: true,
    });
    const busy = sections([wrappedParent("needs the user")], { computersWithThreads: [mac] });
    expect(busy.done).toEqual([]);
    expect(busy.live.map((row) => row.shownRemoteChildren.map((child) => child.title))).toEqual([
      ["Fix the flaky test"],
    ]);
    // Once that child is quiet, the parent wraps as usual.
    const quiet = sections([wrappedParent("idle")], { computersWithThreads: [mac] });
    expect(quiet.live).toEqual([]);
    expect(quiet.done).toHaveLength(1);
  });

  it("shows a child started here while it is set up, then its own thread in its place", () => {
    const release = entry(mac, "release", {
      localChildStarts: [
        {
          requestId: ChildRequestId.make("request-changelog"),
          childThreadId: ThreadId.make("changelog"),
          title: "Write the changelog",
          createdAt: "2026-10-21T09:01:00.000Z",
        },
      ],
    });
    // Its worktree is being made: no thread yet, but the family shows it.
    const settingUp = sections([release], { open: true }).live;
    expect(
      settingUp[0]!.shownRemoteChildren.map((child) => [
        child.title,
        child.status?.label,
        child.threadId,
        remoteChildStatusText(child),
      ]),
    ).toEqual([["Write the changelog", "Starting", null, "Setting up"]]);
    // Its thread arrives with its first turn: the row gives way to it, even
    // while the parent still lists the start (the two come separately).
    const changelog = entry(mac, "changelog", { childOf: "release", status: working });
    const started = sections([release, changelog], { open: true }).live;
    expect(started.flatMap(inboxLiveRowThreadKeys)).toEqual([
      release.threadKey,
      changelog.threadKey,
    ]);
    expect(started[0]!.remoteChildren).toEqual([]);
  });
});

describe("thread attention", () => {
  const failedThread = (lastVisitedAt?: string) => ({
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestTurn: makeLatestTurn(),
    latestUserMessageAt: null,
    session: {
      provider: ProviderDriverKind.make("codex"),
      status: "error" as const,
      orchestrationStatus: "error" as const,
      createdAt: "2026-03-09T10:00:00.000Z",
      updatedAt: "2026-03-09T10:06:00.000Z",
    },
    ...(lastVisitedAt ? { lastVisitedAt } : {}),
  });

  it("counts what needs the user and what is working, and lets a seen failure go", () => {
    const unseen = failedThread();
    const seen = failedThread("2026-03-09T10:07:00.000Z");
    const pill = (thread: ReturnType<typeof failedThread>) => resolveThreadStatusPill({ thread });

    expect(pill(unseen)?.label).toBe("Failed");
    expect(resolveThreadAttention(unseen, pill(unseen))).toBe("needs-you");
    // Still red in its row, but the user has looked: no badge nags about it.
    expect(resolveThreadAttention(seen, pill(seen))).toBeNull();
    expect(countThreadAttention(["needs-you", "working", null, "working"])).toEqual({
      needsYou: 1,
      working: 2,
    });
  });
});

describe("child thread status and wrap-up", () => {
  const NOW = "2026-10-04T12:00:00.000Z";
  const settledTurn = {
    turnId: TurnId.make("turn-answer"),
    state: "completed",
    requestedAt: "2026-10-04T11:00:00.000Z",
    startedAt: "2026-10-04T11:00:00.000Z",
    completedAt: "2026-10-04T11:05:00.000Z",
    assistantMessageId: null,
  } as const;
  const base = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    session: {
      provider: ProviderDriverKind.make("claudeAgent"),
      status: "ready",
      orchestrationStatus: "ready",
      pendingBackgroundTaskCount: 0,
      createdAt: "2026-10-04T11:00:00.000Z",
      updatedAt: "2026-10-04T11:05:00.000Z",
    } as const,
    latestUserMessageAt: null,
    latestTurn: settledTurn,
    createdAt: "2026-10-04T10:00:00.000Z",
    updatedAt: undefined,
    pinnedAt: null,
  };

  it("files a child once the answer it handed back is its latest work, and only that one", () => {
    // Nobody opened the child, but its parent's agent read the answer.
    const handedBack = { ...base, handedBackTurnId: settledTurn.turnId };
    expect(isThreadDone(handedBack, null, { now: NOW, childWrapUp: { parentDone: false } })).toBe(
      true,
    );
    // With the setting off, the unread completion keeps it live as usual.
    expect(isThreadDone(handedBack, null, { now: NOW })).toBe(false);
    // Work done after the answer went back gets no pass.
    const laterWork = {
      ...handedBack,
      latestTurn: {
        ...settledTurn,
        turnId: TurnId.make("turn-later"),
        requestedAt: "2026-10-04T11:10:00.000Z",
        startedAt: "2026-10-04T11:10:00.000Z",
        completedAt: "2026-10-04T11:20:00.000Z",
      },
    };
    expect(isThreadDone(laterWork, null, { now: NOW, childWrapUp: { parentDone: false } })).toBe(
      false,
    );
    // Something still queued for it means it is not finished.
    expect(
      isThreadDone({ ...handedBack, queuedFollowUpCount: 1 }, null, {
        now: NOW,
        childWrapUp: { parentDone: false },
      }),
    ).toBe(false);
    // An explicit reopen after the answer still wins.
    expect(
      isThreadDone(
        handedBack,
        { state: "active", at: "2026-10-04T11:30:00.000Z" },
        { now: NOW, childWrapUp: { parentDone: false } },
      ),
    ).toBe(false);
  });

  it("files a seen child once its parent is wrapped, but never hides unread work for it", () => {
    const seen = { ...base, lastVisitedAt: "2026-10-04T11:06:00.000Z" };
    expect(isThreadDone(seen, null, { now: NOW, childWrapUp: { parentDone: true } })).toBe(true);
    expect(isThreadDone(seen, null, { now: NOW, childWrapUp: { parentDone: false } })).toBe(false);
    expect(isThreadDone(base, null, { now: NOW, childWrapUp: { parentDone: true } })).toBe(false);
    // A pinned child stays at hand when its parent wraps.
    expect(
      isThreadDone({ ...seen, pinnedAt: "2026-10-04T11:07:00.000Z" }, null, {
        now: NOW,
        childWrapUp: { parentDone: true },
      }),
    ).toBe(false);
    const working = {
      ...seen,
      session: { ...base.session, status: "running", orchestrationStatus: "running" } as const,
    };
    expect(isThreadDone(working, null, { now: NOW, childWrapUp: { parentDone: true } })).toBe(
      false,
    );
  });

  it("never files a thread with a message queued behind its last turn", () => {
    // An idle child with its parent's next request waiting: the request did
    // not move the user's activity, so neither a fresh done mark nor any
    // automatic rule may hide it.
    const queued = { ...base, lastVisitedAt: "2026-10-04T11:06:00.000Z", queuedFollowUpCount: 1 };
    expect(canMarkThreadDone(queued, { now: NOW })).toBe(false);
    expect(
      isThreadDone(
        queued,
        { state: "done", at: "2026-10-04T11:59:00.000Z" },
        { now: NOW, childWrapUp: { parentDone: true } },
      ),
    ).toBe(false);
    expect(
      isThreadDone(queued, null, {
        now: "2026-10-09T12:00:00.000Z",
        autoDoneAfterDays: INBOX_AUTO_DONE_AFTER_DAYS,
      }),
    ).toBe(false);
    // Once it is taken off the queue, the same mark files it.
    expect(
      isThreadDone(
        { ...queued, queuedFollowUpCount: 0 },
        { state: "done", at: "2026-10-04T11:59:00.000Z" },
        { now: NOW },
      ),
    ).toBe(true);
  });

  it("holds a parent waiting on its threads out of wrap-up", () => {
    const seenParent = {
      ...base,
      awaitedChildThreadCount: 3,
      lastVisitedAt: "2026-10-04T11:06:00.000Z",
    };
    expect(resolveThreadStatusPill({ thread: seenParent })).toMatchObject({
      label: "Waiting",
      childThreadCount: 3,
    });
    // Their answers start it up again, so it isn't finished: no Wrap up,
    // and an earlier wrap doesn't hide it while it waits.
    expect(canMarkThreadDone(seenParent, { now: NOW })).toBe(false);
    expect(
      isThreadDone(
        { ...seenParent, pinnedAt: null },
        { state: "done", at: "2026-10-04T12:00:00.000Z" },
        { now: NOW },
      ),
    ).toBe(false);
    // Once they have all answered, it can be wrapped as before.
    expect(canMarkThreadDone({ ...seenParent, awaitedChildThreadCount: 0 }, { now: NOW })).toBe(
      true,
    );
    // Threads waiting for the user's yes block like any approval.
    const asking = { ...seenParent, pendingChildApproval: true };
    expect(resolveThreadStatusPill({ thread: asking })?.label).toBe("Pending Approval");
    expect(canMarkThreadDone(asking, { now: NOW })).toBe(false);
    const sending = { ...seenParent, pendingPeerMessage: true };
    expect(resolveThreadStatusPill({ thread: sending })?.label).toBe("Pending Approval");
    expect(canMarkThreadDone(sending, { now: NOW })).toBe(false);
    // So does a scheduled task its agent asked to create or change, even
    // through a done its quiet scheduled run set.
    const scheduling = { ...seenParent, pendingScheduleApproval: true };
    expect(resolveThreadStatusPill({ thread: scheduling })?.label).toBe("Pending Approval");
    expect(
      isThreadDone(
        { ...scheduling, pinnedAt: null },
        { state: "done", at: "2026-10-04T12:00:00.000Z" },
        { now: NOW },
      ),
    ).toBe(false);
  });
});

describe("seen-aware status", () => {
  it("reads a finished chat as new only until it has been seen", () => {
    const thread = {
      hasActionableProposedPlan: false,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      interactionMode: "default" as const,
      latestTurn: makeLatestTurn({ completedAt: "2026-10-08T10:00:00.000Z" }),
      session: null,
      lastSeenAt: null,
    };
    const noVisits = { seenThreadOverlays: {}, threadSeedVisitedAtById: {} };

    expect(resolveSeenThreadStatus(thread, "key", noVisits).status?.label).toBe("Completed");
    // Seen on another device: the server's word is enough.
    expect(
      resolveSeenThreadStatus(
        { ...thread, lastSeenAt: "2026-10-08T10:01:00.000Z" },
        "key",
        noVisits,
      ).status,
    ).toBeNull();
    // Opened here a moment ago, before the server has heard.
    expect(
      resolveSeenThreadStatus(thread, "key", {
        seenThreadOverlays: { key: { at: "2026-10-08T10:02:00.000Z" } },
        threadSeedVisitedAtById: {},
      }).status,
    ).toBeNull();
  });

  it("doesn't call a thread working once its computer is out of reach", () => {
    const working = {
      environmentId: "windows",
      hasActionableProposedPlan: false,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      interactionMode: "default" as const,
      latestTurn: makeLatestTurn({ completedAt: null }),
      session: {
        provider: ProviderDriverKind.make("codex"),
        status: "running" as const,
        createdAt: "2026-10-08T10:00:00.000Z",
        updatedAt: "2026-10-08T10:00:00.000Z",
        orchestrationStatus: "running" as const,
      },
    };
    const label = (thread: typeof working, unreachable: readonly string[]) =>
      resolveSeenThreadStatus(thread, "key", {
        seenThreadOverlays: {},
        threadSeedVisitedAtById: {},
        unreachableComputers: new Set(unreachable),
      }).status?.label ?? null;

    expect(label(working, [])).toBe("Working");
    expect(label(working, ["mac"])).toBe("Working");
    expect(label(working, ["windows"])).toBeNull();
    // What it was waiting on the user for still stands.
    expect(label({ ...working, hasPendingApprovals: true }, ["windows"])).toBe("Pending Approval");
    expect(label({ ...working, hasPendingUserInput: true }, ["windows"])).toBe("Awaiting Input");
  });

  it("names a family on a lost computer without saying it finished", () => {
    const child = { status: null, isDone: false, outOfReach: true };
    expect(childThreadsSummaryText(summarizeChildThreads([child, child, child]))).toBe("3 threads");
    // Wrapped children did finish, wherever they ran.
    expect(childThreadsSummaryText(summarizeChildThreads([{ ...child, isDone: true }]))).toBe(
      "1 thread finished",
    );
  });
});

describe("inbox group menu", () => {
  const labels = (input: Partial<Parameters<typeof describeInboxGroupMenu>[0]>) =>
    describeInboxGroupMenu({
      canMoveUp: true,
      canMoveDown: false,
      hasSavedOrder: false,
      isLinkedComputer: false,
      ...input,
    }).map((item) => `${item.separatorBefore ? "| " : ""}${item.label}`);

  it("offers a linked computer's Fleet page and Disconnect after the moves", () => {
    expect(labels({})).toEqual(["Move up", "Move down"]);
    expect(labels({ hasSavedOrder: true, isLinkedComputer: true })).toEqual([
      "Move up",
      "Move down",
      "| Use automatic order",
      "| Open in Fleet",
      "Disconnect",
    ]);
  });
});

describe("unread finished work", () => {
  const NOW = "2026-07-28T12:00:00.000Z";
  const finishedTurn = {
    turnId: TurnId.make("turn-finished"),
    state: "completed",
    assistantMessageId: null,
    requestedAt: "2026-07-28T11:00:00.000Z",
    startedAt: "2026-07-28T11:00:00.000Z",
    completedAt: "2026-07-28T11:30:00.000Z",
  } satisfies OrchestrationLatestTurn;

  function summary(
    id: string,
    overrides: Partial<SidebarThreadSummary> = {},
  ): SidebarThreadSummary {
    return {
      id: ThreadId.make(id),
      environmentId: localEnvironmentId,
      projectId: ProjectId.make("project-1"),
      title: id,
      interactionMode: DEFAULT_INTERACTION_MODE,
      session: null,
      createdAt: "2026-07-28T10:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      latestTurn: finishedTurn,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      cumulativeDiffStat: null,
      ...overrides,
    };
  }

  it("updates destination counts across streaming, visits, approvals, links and project changes", () => {
    const chat = summary("chat");
    const project = {
      id: chat.projectId,
      environmentId: chat.environmentId,
      kind: "general-chat" as const,
    };
    const seen = { seenThreadOverlays: {}, threadSeedVisitedAtById: {} };
    const select = createDestinationAttentionSelector([project]);
    const working = summary("stream", {
      projectId: ProjectId.make("other"),
      session: { status: "running" } as never,
    });
    const counts = {
      threadsWorking: 1,
      threadsNeedYou: 0,
      chatsWorking: 0,
      chatsNeedYou: 0,
      chatsUnread: true,
    };
    expect(select([working, chat], 0, seen)).toEqual(counts);
    const chunk = { ...working, updatedAt: NOW };
    const threads = [chunk, chat];
    expect(select(threads, 0, seen)).toEqual(counts);
    expect(select(threads, 2, seen)).toEqual({ ...counts, threadsNeedYou: 2 });
    const blocked = { ...chunk, hasPendingApprovals: true };
    expect(select([chat, blocked], 0, seen)).toEqual({
      ...counts,
      threadsWorking: 0,
      threadsNeedYou: 1,
    });
    expect(select([{ ...chat, archivedAt: NOW }], 0, seen)).toEqual({
      ...counts,
      threadsWorking: 0,
      chatsUnread: false,
    });
    expect(select([working, { ...chat, hasPendingUserInput: true }], 0, seen)).toEqual({
      ...counts,
      chatsNeedYou: 1,
      chatsUnread: false,
    });
    expect(select([working, { ...chat, session: working.session }], 0, seen)).toEqual({
      ...counts,
      chatsWorking: 1,
      chatsUnread: false,
    });
    const visit = {
      ...seen,
      seenThreadOverlays: { [inboxThreadKey(chat)]: { at: NOW } },
    };
    expect(select(threads, 0, visit)).toEqual({ ...counts, chatsUnread: false });
    expect(createDestinationAttentionSelector([])(threads, 0, seen)).toEqual({
      ...counts,
      chatsUnread: false,
    });
    expect(select(threads, 0, seen)).toEqual(counts);
  });

  it("refiles changed threads and children of a newly wrapped parent", () => {
    const parent = summary("parent", { lastSeenAt: NOW });
    const child = summary("child", {
      lastSeenAt: NOW,
      parentThreadId: parent.id,
      attachedToParent: true,
    });
    const other = summary("other");
    const key = inboxThreadKey(parent);
    const input = {
      threads: [child, parent, other],
      seenSources: { seenThreadOverlays: {}, threadSeedVisitedAtById: {} },
      doneOverlays: {},
      now: NOW,
      wrapUpChildThreadsOnFinish: true,
      wrapUpIdleThreads: true,
      pullRequestSettledAt: () => null,
    };
    const before = fileInboxThreads(input);
    const changed = fileInboxThreads({
      ...input,
      threads: [child, parent, { ...other, updatedAt: NOW }],
    });
    expect(changed[0]).toBe(before[0]);
    expect(changed[1]).toBe(before[1]);
    expect(changed[2]).not.toBe(before[2]);
    expect(before.map((e) => e.isDone)).toEqual([false, false, false]);
    const wrapped = fileInboxThreads({
      ...input,
      doneOverlays: { [key]: { state: "done", at: NOW } },
    });
    expect(wrapped.map((e) => e.isDone)).toEqual([true, true, false]);
    expect(wrapped[2]).toBe(before[2]);
    const landed = {
      ...input,
      pullRequestSettledAt: (thread: SidebarThreadSummary) => (thread === parent ? NOW : null),
    };
    expect(fileInboxThreads(landed).map((e) => e.isDone)).toEqual([true, true, false]);
    expect(
      fileInboxThreads({ ...landed, leadThreadKeys: new Set([key]) }).map((e) => e.isDone),
    ).toEqual([false, false, false]);
    const later = { ...input, now: "2026-08-08T12:00:00Z" };
    expect(fileInboxThreads(later).map((e) => e.isDone)).toEqual([true, true, false]);
    const seen = {
      ...input.seenSources,
      threadSeedVisitedAtById: { [inboxThreadKey(other)]: NOW },
    };
    expect(fileInboxThreads({ ...later, seenSources: seen })[2]).toMatchObject({
      status: null,
      isDone: true,
      seenAt: undefined,
    });
    expect(
      fileInboxThreads({
        ...later,
        seenSources: { ...seen, seenThreadOverlays: { [inboxThreadKey(other)]: { at: NOW } } },
      })[2]?.seenAt,
    ).toBe(NOW);
  });

  it("counts what the inbox still shows as finished and unopened", () => {
    const threads = [
      summary("unread"),
      summary("opened", { lastSeenAt: "2026-07-28T11:45:00.000Z" }),
      // Its answer went back to the parent, whose agent read it: the inbox
      // wraps it up, so the Dock must not ask for a visit either.
      summary("handed-back-child", {
        parentThreadId: ThreadId.make("opened"),
        attachedToParent: true,
        handedBackTurnId: finishedTurn.turnId,
      }),
      // Its own turn ended, but it starts again as its threads answer.
      summary("waiting-on-children", { awaitedChildThreadCount: 1 }),
      summary("plan-ready", { interactionMode: "plan", hasActionableProposedPlan: true }),
    ];

    const filed = fileInboxThreads({
      threads,
      seenSources: { seenThreadOverlays: {}, threadSeedVisitedAtById: {} },
      doneOverlays: {},
      now: NOW,
      wrapUpChildThreadsOnFinish: true,
      wrapUpIdleThreads: true,
      pullRequestSettledAt: () => null,
    });

    expect(filed.filter(isUnreadFinishedWork).map((entry) => entry.thread.title)).toEqual([
      "unread",
      "plan-ready",
    ]);
  });

  it("tells a visit the user made from this device's first-load guess", () => {
    // The guess is made again on every load, so it can't say a thread was seen.
    const guessedKey = scopedThreadKey(
      scopeThreadRef(localEnvironmentId, ThreadId.make("guessed")),
    );
    const filed = fileInboxThreads({
      threads: [summary("guessed"), summary("visited", { lastSeenAt: "2026-07-28T11:45:00.000Z" })],
      seenSources: {
        seenThreadOverlays: {},
        threadSeedVisitedAtById: { [guessedKey]: "2026-07-28T11:50:00.000Z" },
      },
      doneOverlays: {},
      now: NOW,
      wrapUpChildThreadsOnFinish: true,
      wrapUpIdleThreads: true,
      pullRequestSettledAt: () => null,
    });
    expect(filed.map((entry) => [entry.lastVisitedAt, entry.seenAt])).toEqual([
      ["2026-07-28T11:50:00.000Z", undefined],
      ["2026-07-28T11:45:00.000Z", "2026-07-28T11:45:00.000Z"],
    ]);
  });
});

describe("labelWrappedRowsByDay", () => {
  it("labels the first row of each day group by the viewer's calendar", () => {
    const todayStartMs = new Date(2026, 9, 23).getTime();
    const at = (month: number, day: number, hour: number) =>
      new Date(2026, month, day, hour).toISOString();
    const rows = [
      at(9, 23, 9),
      at(9, 23, 0),
      at(9, 22, 23),
      at(9, 21, 12),
      // Six days back still counts as the last seven, today included.
      at(9, 17, 0),
      at(9, 16, 23),
      // 29 days back is the last of the thirty; the day before is older.
      at(8, 24, 0),
      at(8, 23, 23),
      null,
    ];
    expect(labelWrappedRowsByDay(rows, (row) => row, todayStartMs)).toEqual([
      "today",
      null,
      "yesterday",
      "week",
      null,
      "month",
      null,
      "older",
      null,
    ]);
  });
});

describe("resolveInboxLiveFoldLimit", () => {
  const quiet = (costPx: number, groupKey: string | null = null) => ({
    pinned: false,
    alwaysShown: false,
    costPx,
    childrenPx: 0,
    groupKey,
  });

  it("fills the room row by row, charging what is drawn anyway first", () => {
    const rows = [
      { ...quiet(48), pinned: true },
      quiet(48),
      quiet(70), // a family's row with its summary line
      { ...quiet(48), alwaysShown: true }, // working: drawn past the fold too
      ...Array.from({ length: 20 }, () => quiet(48)),
    ];
    const resolve = (roomPx: number | null) =>
      resolveInboxLiveFoldLimit({ rows, roomPx, groupHeaderPx: 0, reservedPx: 0, minimum: 2 });
    // The pin and the working row take 96px; 48 + 70 fit in 220, the next
    // quiet row does not. The working row's seat comes free.
    expect(resolve(220)).toBe(3);
    // Room for everything folds nothing.
    expect(resolve(5_000)).toBe(23);
    // A short column, or one not measured yet, keeps the minimum.
    expect(resolve(100)).toBe(2);
    expect(resolve(null)).toBe(2);
  });

  it("charges a group's header only once one of its rows shows", () => {
    const rows = [quiet(48, "a"), quiet(48, "a"), quiet(48, "b"), quiet(0, "c"), quiet(48, "d")];
    const resolve = (roomPx: number) =>
      resolveInboxLiveFoldLimit({ rows, roomPx, groupHeaderPx: 20, reservedPx: 30, minimum: 0 });
    // 30 kept + header a + two rows = 146; group b's header and row need 68 more.
    expect(resolve(146)).toBe(2);
    expect(resolve(214)).toBe(3);
    // A folded group's rows cost nothing but its header still shows.
    expect(resolve(234)).toBe(4);
  });

  it("never folds away a family for the children it opened", () => {
    // The family's row fits at 200; its open children run past the room,
    // so the quiet row after it folds, not the family.
    const rows = [quiet(48), quiet(48), { ...quiet(70), childrenPx: 104 }, quiet(48)];
    expect(
      resolveInboxLiveFoldLimit({ rows, roomPx: 200, groupHeaderPx: 0, reservedPx: 0, minimum: 0 }),
    ).toBe(3);
  });
});
