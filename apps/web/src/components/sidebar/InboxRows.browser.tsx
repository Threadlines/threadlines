import "../../index.css";

import {
  ChildRequestId,
  type ComputerLinkPendingRequest,
  EnvironmentId,
  EventId,
  MessageId,
  OutsideAgentConnectionId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  type ServerConfig,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));

import { render } from "vitest-browser-react";

import { useGeneralChatGroups } from "../chats/useGeneralChats";
import type { ThreadPullRequest } from "../pull-requests/pullRequests.logic";
import type { SidebarThreadSummary } from "../../types";
import {
  __resetComputerLinksForTests,
  __setComputerLinksClientForTests,
  useComputerLinksStore,
  type ComputerLinksClient,
} from "../../environments/links/computerLinks";
import {
  buildInboxSections,
  remoteChildEntry,
  resolveRemoteFamilyChildren,
  resolveInboxThreadStatus,
  resolveThreadStatusPill,
  summarizeChildThreads,
} from "../Sidebar.logic";
import {
  InboxChildRow,
  InboxDoneRow,
  InboxLinkRequestRow,
  InboxRemoteChildRow,
  InboxRemoteDoneRow,
  InboxThreadRow,
  type InboxThreadRowProps,
  ONLY_CHILD_PLACE,
} from "./InboxRows";
import {
  inboxDragRowProps,
  InboxLiveList,
  InboxReorderGroup,
  type InboxThreadDrag,
  preloadInboxListDrags,
  useInboxRowDrag,
} from "./InboxLiveList";
import { usePendingLinkRequests } from "./linkedComputers";
import { ThreadHoverCardProvider } from "./ThreadHoverCard";
import { writePrimaryEnvironmentDescriptor } from "../../environments/primary/context";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { clearServerConfig, setServerConfigSnapshot } from "../../rpc/serverState";
import {
  applyOrchestrationEvents,
  selectSidebarThreadsForProjectRef,
  type AppState,
} from "../../store";
import { scopeProjectRef } from "@threadlines/client-runtime";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const THREAD_ID = ThreadId.make("thread-pull-request");

const THREAD: SidebarThreadSummary = {
  id: THREAD_ID,
  environmentId: ENVIRONMENT_ID,
  projectId: ProjectId.make("project-threadlines"),
  title: "Add the pull requests page",
  interactionMode: "default",
  session: null,
  effectiveCwd: null,
  createdAt: "2026-09-01T09:00:00.000Z",
  archivedAt: null,
  pinnedAt: null,
  doneOverride: null,
  lastSeenAt: null,
  latestTurn: null,
  branch: "feature/pull-requests",
  worktreePath: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  cumulativeDiffStat: null,
};

const OPEN_PULL_REQUEST: ThreadPullRequest = {
  number: 123,
  state: "open",
  settledAt: null,
  headBranch: null,
  diffStat: null,
  observedAt: null,
  isDraft: false,
  autoMergeEnabled: false,
  title: "Add the pull requests page",
  url: "https://github.com/threadlines/threadlines/pull/123",
  repository: "threadlines/threadlines",
};

function renderRow(
  listPullRequest: ThreadPullRequest | null,
  linkedPullRequests: readonly ThreadPullRequest[] = [],
  thread: SidebarThreadSummary = THREAD,
  isActive = false,
  rowProps: Partial<InboxThreadRowProps> = {},
) {
  const openPrLink = vi.fn();
  render(
    <AppAtomRegistryProvider>
      <ThreadHoverCardProvider>
        <ul>
          <InboxThreadRow
            thread={thread}
            status={
              resolveInboxThreadStatus(thread, thread.id, {
                seenThreadOverlays: {},
                threadSeedVisitedAtById: {},
              }).status
            }
            projectLabel={null}
            isActive={isActive}
            jumpLabel={null}
            canMarkDone={false}
            orderedThreadKeys={[]}
            renamingThreadKey={null}
            renamingTitle=""
            setRenamingTitle={() => undefined}
            renamingInputRef={{ current: null }}
            renamingCommittedRef={{ current: false }}
            handleThreadClick={() => undefined}
            navigateToThread={() => undefined}
            handleMultiSelectContextMenu={async () => undefined}
            handleThreadContextMenu={async () => undefined}
            clearSelection={() => undefined}
            commitRename={async () => undefined}
            cancelRename={() => undefined}
            markThreadDone={() => undefined}
            listPullRequest={listPullRequest}
            linkedPullRequests={linkedPullRequests}
            openPrLink={openPrLink}
            {...rowProps}
          />
        </ul>
      </ThreadHoverCardProvider>
    </AppAtomRegistryProvider>,
  );
  return { openPrLink };
}

const REMOTE_FILING = {
  now: "2026-10-21T10:00:00.000Z",
  wrapUpOnFinish: true,
  autoDoneAfterDays: 2,
  linked: () => true,
};

describe("inbox relative times", () => {
  // A scheduled message arrives just after local midnight, a week after the user wrote.
  const now = new Date(2026, 8, 10, 0, 5);
  const messageAt = new Date(2026, 8, 10, 0, 1).toISOString();
  const wroteAt = new Date(2026, 8, 2, 12).toISOString();
  const finishedAt = new Date(2026, 8, 9, 23, 55).toISOString();
  const attention = {
    messageId: MessageId.make("scheduled-message"),
    turnId: TurnId.make("scheduled-turn"),
    previousTurnId: TurnId.make("prior-turn"),
    previousUserMessageAt: wroteAt,
    previousStartedAt: wroteAt,
    previousCompletedAt: finishedAt,
    previousActivityAt: finishedAt,
    previousFailedAt: null,
    quiet: true,
  };
  const ordinary = { ...THREAD, lastSeenAt: finishedAt, latestUserMessageAt: messageAt };
  const checked = { ...ordinary, scheduledAttention: attention };

  it("keeps a chat checked after midnight in Earlier while a new message goes in Today", async () => {
    const threads = [checked, { ...ordinary, id: ThreadId.make("new-chat"), title: "New chat" }];
    function ChatGroups() {
      return useGeneralChatGroups(threads).map(({ id, chats }) => (
        <section key={id} data-testid={id}>
          {chats.map((chat) => chat.title)}
        </section>
      ));
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      render(<ChatGroups />);

      await expect.element(page.getByTestId("earlier")).toHaveTextContent(THREAD.title);
      await expect.element(page.getByTestId("today")).toMatchTextContent(/^New chat$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { scenario: "a quiet check", thread: checked, age: "7d" },
    {
      scenario: "a quiet check with no prior user message",
      thread: { ...checked, scheduledAttention: { ...attention, previousUserMessageAt: null } },
      age: "10m",
    },
    { scenario: "an ordinary message", thread: ordinary, age: "4m" },
  ])("shows the right inbox age after $scenario", async ({ thread, age }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      renderRow(null, [], thread);

      await expect.element(page.getByTestId(`thread-meta-${THREAD_ID}`)).toHaveTextContent(age);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unchanged row's age current as minutes and hours pass", async () => {
    // The row's age runs on the shared clock (useSharedTimeTick.ts), a timeout a tick.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(new Date("2026-09-01T09:33:00.000Z"));
      renderRow(null);
      const meta = page.getByTestId(`thread-meta-${THREAD_ID}`);
      await expect.element(meta).toMatchTextContent(/^33m$/);

      await vi.advanceTimersByTimeAsync(60_000);
      await expect.element(meta).toMatchTextContent(/^34m$/);

      // A computer that slept wakes hours later, and the thread never changed.
      vi.setSystemTime(new Date("2026-09-01T14:33:00.000Z"));
      await vi.advanceTimersByTimeAsync(60_000);
      await expect.element(meta).toMatchTextContent(/^5h$/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("InboxThreadRow on a touch screen", () => {
  it("opens the thread's menu on a held finger, and the lift doesn't also open the thread", async () => {
    const handleThreadContextMenu = vi.fn(async () => undefined);
    const handleThreadClick = vi.fn();
    render(
      <ThreadHoverCardProvider>
        <ul>
          <InboxThreadRow
            thread={THREAD}
            status={resolveThreadStatusPill({ thread: THREAD })}
            projectLabel={null}
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            orderedThreadKeys={[]}
            renamingThreadKey={null}
            renamingTitle=""
            setRenamingTitle={() => undefined}
            renamingInputRef={{ current: null }}
            renamingCommittedRef={{ current: false }}
            handleThreadClick={handleThreadClick}
            navigateToThread={() => undefined}
            handleMultiSelectContextMenu={async () => undefined}
            handleThreadContextMenu={handleThreadContextMenu}
            clearSelection={() => undefined}
            commitRename={async () => undefined}
            cancelRename={() => undefined}
            markThreadDone={() => undefined}
            listPullRequest={null}
            linkedPullRequests={[]}
            openPrLink={() => undefined}
          />
        </ul>
      </ThreadHoverCardProvider>,
    );
    const row = page.getByTestId(`thread-row-${THREAD_ID}`);
    await expect.element(row).toBeVisible();
    const element = row.element();
    const rect = element.getBoundingClientRect();
    const finger = {
      bubbles: true,
      clientX: rect.left + 24,
      clientY: rect.top + 12,
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
    };
    const tap = () => element.dispatchEvent(new MouseEvent("click", finger));

    // Held: the menu opens where the finger is, and lifting it opens nothing.
    element.dispatchEvent(new PointerEvent("pointerdown", finger));
    await vi.waitFor(() => expect(handleThreadContextMenu).toHaveBeenCalledTimes(1));
    expect(handleThreadContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: THREAD_ID }),
      { x: finger.clientX, y: finger.clientY },
    );
    element.dispatchEvent(new PointerEvent("pointerup", finger));
    tap();
    expect(handleThreadClick).not.toHaveBeenCalled();

    // A quick tap still opens the thread, and no menu.
    element.dispatchEvent(new PointerEvent("pointerdown", finger));
    element.dispatchEvent(new PointerEvent("pointerup", finger));
    tap();
    expect(handleThreadClick).toHaveBeenCalledTimes(1);
    expect(handleThreadContextMenu).toHaveBeenCalledTimes(1);

    // A hold whose lift lands on the menu, not the row, leaves nothing behind:
    // the next press, even a mouse's, opens the thread.
    element.dispatchEvent(new PointerEvent("pointerdown", finger));
    await vi.waitFor(() => expect(handleThreadContextMenu).toHaveBeenCalledTimes(2));
    element.dispatchEvent(new PointerEvent("pointercancel", finger));
    const mouse = { ...finger, pointerType: "mouse", pointerId: 1 };
    element.dispatchEvent(new PointerEvent("pointerdown", mouse));
    element.dispatchEvent(new PointerEvent("pointerup", mouse));
    element.dispatchEvent(new MouseEvent("click", mouse));
    expect(handleThreadClick).toHaveBeenCalledTimes(2);
  });
});

describe("InboxThreadRow swipes", () => {
  it("wraps up on a swipe left and pins on a swipe right, and leaves scrolls, short swipes and mouse drags alone", async () => {
    const onSwipeAction = vi.fn();
    const handleThreadClick = vi.fn();
    const handleThreadContextMenu = vi.fn(async () => undefined);
    render(
      <ThreadHoverCardProvider>
        <ul style={{ width: "360px" }}>
          <InboxThreadRow
            thread={THREAD}
            status={resolveThreadStatusPill({ thread: THREAD })}
            projectLabel={null}
            isActive={false}
            jumpLabel={null}
            canMarkDone
            orderedThreadKeys={[]}
            renamingThreadKey={null}
            renamingTitle=""
            setRenamingTitle={() => undefined}
            renamingInputRef={{ current: null }}
            renamingCommittedRef={{ current: false }}
            handleThreadClick={handleThreadClick}
            navigateToThread={() => undefined}
            handleMultiSelectContextMenu={async () => undefined}
            handleThreadContextMenu={handleThreadContextMenu}
            clearSelection={() => undefined}
            commitRename={async () => undefined}
            cancelRename={() => undefined}
            markThreadDone={() => undefined}
            listPullRequest={null}
            linkedPullRequests={[]}
            openPrLink={() => undefined}
            onSwipeAction={onSwipeAction}
          />
        </ul>
      </ThreadHoverCardProvider>,
    );
    const row = page.getByTestId(`thread-row-${THREAD_ID}`);
    await expect.element(row).toBeVisible();
    const element = row.element();
    const rect = element.getBoundingClientRect();
    const x0 = rect.left + rect.width / 2;
    const y0 = rect.top + 12;
    const at = (x: number, y: number, pointerType: string) => ({
      bubbles: true,
      clientX: x,
      clientY: y,
      pointerId: 9,
      pointerType,
      isPrimary: true,
      button: 0,
    });
    /** A finger (or mouse) drawn (dx, dy) across the row in ten steps, not yet lifted. */
    const drag = (dx: number, dy: number, pointerType = "touch") => {
      element.dispatchEvent(new PointerEvent("pointerdown", at(x0, y0, pointerType)));
      for (let step = 1; step <= 10; step += 1) {
        element.dispatchEvent(
          new PointerEvent(
            "pointermove",
            at(x0 + (dx * step) / 10, y0 + (dy * step) / 10, pointerType),
          ),
        );
      }
      return () => {
        element.dispatchEvent(new PointerEvent("pointerup", at(x0 + dx, y0 + dy, pointerType)));
      };
    };
    const swipeAction = () => document.querySelector("[data-testid='row-swipe-action']");

    // Left, far enough: Wrap up shows under the row and is armed; letting go runs it.
    let lift = drag(-220, 0);
    await vi.waitFor(() => {
      expect(swipeAction()?.textContent).toBe("Wrap up");
      expect(swipeAction()?.getAttribute("data-armed")).toBe("true");
    });
    lift();
    // The click a lift can end in is the swipe's, not a tap.
    element.dispatchEvent(new MouseEvent("click", at(x0 - 220, y0, "touch")));
    await vi.waitFor(() => {
      expect(onSwipeAction).toHaveBeenCalledWith(
        "wrap-up",
        expect.stringContaining(THREAD_ID),
        THREAD.title,
      );
    });
    await vi.waitFor(() => expect(swipeAction()).toBeNull());

    // A press during the slide-out still gets the swipe it follows: the owed
    // action runs at once instead of being dropped.
    drag(-220, 0)();
    element.dispatchEvent(new PointerEvent("pointerdown", at(x0, y0, "touch")));
    expect(onSwipeAction).toHaveBeenCalledTimes(2);
    element.dispatchEvent(new PointerEvent("pointerup", at(x0, y0, "touch")));
    await vi.waitFor(() => expect(swipeAction()).toBeNull());

    // Right: Pin.
    drag(220, 0)();
    await vi.waitFor(() => {
      expect(onSwipeAction).toHaveBeenLastCalledWith(
        "pin",
        expect.stringContaining(THREAD_ID),
        THREAD.title,
      );
    });
    await vi.waitFor(() => expect(swipeAction()).toBeNull());

    // Mostly down is a scroll; a short swipe springs back; a mouse never swipes.
    drag(40, 160)();
    drag(-60, 0)();
    drag(-220, 0, "mouse")();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(onSwipeAction).toHaveBeenCalledTimes(3);
    expect(handleThreadClick).not.toHaveBeenCalled();
    expect(handleThreadContextMenu).not.toHaveBeenCalled();

    // A tap right after a swipe is a tap of its own: it opens the thread.
    drag(-60, 0)();
    element.dispatchEvent(new PointerEvent("pointerdown", at(x0, y0, "touch")));
    element.dispatchEvent(new PointerEvent("pointerup", at(x0, y0, "touch")));
    element.dispatchEvent(new MouseEvent("click", at(x0, y0, "touch")));
    expect(handleThreadClick).toHaveBeenCalledTimes(1);
  });
});

describe("InboxThreadRow scheduled runs", () => {
  const runThread = (event: boolean): SidebarThreadSummary => ({
    ...THREAD,
    scheduledRun: {
      taskId: ScheduledTaskId.make("task-triage"),
      taskName: "Triage labeled issues",
      slotUtc: "2026-09-01T09:00:00.000Z",
      ...(event ? { event: true } : {}),
    },
  });

  it("names an event task's run as an event", async () => {
    renderRow(null, [], runThread(true));
    await expect
      .element(page.getByTestId(`thread-scheduled-run-${THREAD_ID}`))
      .toHaveAttribute("aria-label", "Event · Triage labeled issues");
  });

  it("names a clock task's run as scheduled", async () => {
    renderRow(null, [], runThread(false));
    await expect
      .element(page.getByTestId(`thread-scheduled-run-${THREAD_ID}`))
      .toHaveAttribute("aria-label", "Scheduled · Triage labeled issues");
  });
});

describe("InboxThreadRow outside agents", () => {
  const startedBy = (name: string, assistant?: "grok-bot") => ({
    ...THREAD,
    outsideOrigin: {
      connectionId: OutsideAgentConnectionId.make(`connection-${name}`),
      name,
      ...(assistant !== undefined ? { assistant } : {}),
    },
  });

  it("leads the title with the mark of the assistant that started it", async () => {
    renderRow(null, [], startedBy("Grok Bot", "grok-bot"));
    const mark = page.getByTestId(`thread-outside-origin-${THREAD_ID}`);
    await expect
      .element(mark)
      .toHaveAccessibleName("Started by Grok Bot, an assistant outside Threadlines");
    await expect.element(mark.getByTestId("assistant-mark-grok-bot")).toBeInTheDocument();
    expect(page.getByTestId(`thread-title-${THREAD_ID}`).element().previousElementSibling).toBe(
      mark.element(),
    );
  });

  it("marks an agent Threadlines has no mark for with a plug", async () => {
    renderRow(null, [], startedBy("Claude Code"));
    const mark = page.getByTestId(`thread-outside-origin-${THREAD_ID}`);
    await expect
      .element(mark)
      .toHaveAccessibleName("Started by Claude Code, an agent outside Threadlines");
    await expect.element(mark.getByTestId("outside-origin-plug")).toBeInTheDocument();
  });
});

describe("InboxThreadRow pull request badge", () => {
  it("names the pull request the open listing found for this branch", async () => {
    const { openPrLink } = renderRow(OPEN_PULL_REQUEST);

    const badge = page.getByTestId("inbox-thread-pr-badge");
    await expect.element(badge).toMatchTextContent("#123");
    await expect
      .element(badge)
      .toHaveAttribute("aria-label", "#123 PR open: Add the pull requests page");

    await userEvent.click(badge);
    expect(openPrLink).toHaveBeenCalledTimes(1);
  });

  it("names the one still open when the thread has more, and counts the rest", async () => {
    const { openPrLink } = renderRow(
      { ...OPEN_PULL_REQUEST, state: "merged", settledAt: "2026-09-24T09:00:00.000Z" },
      [
        {
          ...OPEN_PULL_REQUEST,
          number: 294,
          title: "Lighter PR rules",
          url: "https://github.com/threadlines/threadlines/pull/294",
        },
      ],
    );

    const badge = page.getByTestId("inbox-thread-pr-badge");
    await expect.element(badge).toMatchTextContent("#294+1");
    await expect
      .element(badge)
      .toHaveAttribute(
        "aria-label",
        "#294 PR open: Lighter PR rules; #123 PR merged: Add the pull requests page",
      );

    await userEvent.click(badge);
    expect(openPrLink).toHaveBeenCalledWith(
      expect.anything(),
      { number: 294, url: "https://github.com/threadlines/threadlines/pull/294" },
      expect.anything(),
    );
  });

  it("keeps the thread hover card away while the pointer is on the badge", async () => {
    renderRow(OPEN_PULL_REQUEST);

    // The row's own card opens as usual.
    await page.getByTestId(`thread-title-${THREAD_ID}`).hover();
    await expect.element(page.getByTestId("thread-hover-card")).toBeVisible();

    // The badge has a tooltip of its own, so moving onto it closes the card,
    // and further movement over the badge does not bring it back.
    const badge = page.getByTestId("inbox-thread-pr-badge");
    await badge.hover();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="thread-hover-card"]')).toHaveLength(0);
    });
    await badge.hover({ position: { x: 4, y: 4 } });
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(document.querySelectorAll('[data-testid="thread-hover-card"]')).toHaveLength(0);
  });

  it("shows nothing for a branch with no pull request", async () => {
    renderRow(null);

    await expect.element(page.getByTestId(`thread-title-${THREAD_ID}`)).toBeVisible();
    expect(page.getByTestId("inbox-thread-pr-badge").elements()).toHaveLength(0);
  });
});

describe("child thread families in the inbox", () => {
  afterEach(() => {
    writePrimaryEnvironmentDescriptor(null);
  });
  const rowCallbacks = {
    orderedThreadKeys: [],
    renamingThreadKey: null,
    renamingTitle: "",
    setRenamingTitle: () => undefined,
    renamingInputRef: { current: null },
    renamingCommittedRef: { current: false },
    handleThreadClick: () => undefined,
    navigateToThread: () => undefined,
    handleMultiSelectContextMenu: async () => undefined,
    handleThreadContextMenu: async () => undefined,
    clearSelection: () => undefined,
    commitRename: async () => undefined,
    cancelRename: () => undefined,
    markThreadDone: () => undefined,
  } as const;
  const status = (label: "Awaiting Input" | "Working") =>
    resolveThreadStatusPill({
      thread:
        label === "Awaiting Input"
          ? { ...THREAD, hasPendingUserInput: true }
          : {
              ...THREAD,
              session: {
                provider: ProviderDriverKind.make("codex"),
                status: "running",
                orchestrationStatus: "running",
                createdAt: "2026-09-01T09:00:00.000Z",
                updatedAt: "2026-09-01T09:00:00.000Z",
              },
            },
    });

  it("opens a family from the parent's summary line and says who needs you", async () => {
    const onToggleFamily = vi.fn();
    const needsYou = status("Awaiting Input")!;
    render(
      <ThreadHoverCardProvider>
        <ul>
          <InboxThreadRow
            {...rowCallbacks}
            thread={THREAD}
            status={null}
            projectLabel={null}
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            listPullRequest={null}
            linkedPullRequests={[]}
            openPrLink={() => undefined}
            family={{
              open: false,
              summary: summarizeChildThreads([
                { threadKey: "a", thread: THREAD, status: needsYou, isDone: false },
                { threadKey: "b", thread: THREAD, status: status("Working"), isDone: false },
                { threadKey: "c", thread: THREAD, status: null, isDone: true },
              ]),
            }}
            onToggleFamily={onToggleFamily}
          />
        </ul>
      </ThreadHoverCardProvider>,
    );

    const line = page.getByTestId(`thread-family-${THREAD_ID}`);
    await expect.element(line).toMatchTextContent("3 threads · 1 needs you");
    await expect.element(line).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(line);
    expect(onToggleFamily).toHaveBeenCalledWith(`${ENVIRONMENT_ID}:${THREAD_ID}`);
  });

  it("marks a command a child's agent left running in the child's own row", async () => {
    render(
      <ThreadHoverCardProvider>
        <ul>
          <InboxChildRow
            {...rowCallbacks}
            place={ONLY_CHILD_PLACE}
            thread={{
              ...THREAD,
              session: {
                provider: ProviderDriverKind.make("claudeAgent"),
                status: "ready",
                orchestrationStatus: "ready",
                pendingBackgroundTaskCount: 1,
                awaitedBackgroundTaskCount: 0,
                createdAt: "2026-09-01T09:00:00.000Z",
                updatedAt: "2026-09-01T09:05:00.000Z",
              },
            }}
            status={null}
            isDone={false}
            doneAt={null}
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            reopenThread={() => undefined}
          />
        </ul>
      </ThreadHoverCardProvider>,
    );
    await expect.element(page.getByRole("img", { name: "1 command still running" })).toBeVisible();
  });

  it("names a wrapped parent in a live child's row, and gives child rows jump labels and reopen", async () => {
    const reopenThread = vi.fn();
    const child: SidebarThreadSummary = {
      ...THREAD,
      id: ThreadId.make("thread-child"),
      title: "Write the changelog",
      branch: null,
    };
    render(
      <ThreadHoverCardProvider>
        <ul>
          <InboxThreadRow
            {...rowCallbacks}
            thread={child}
            status={status("Working")}
            projectLabel="threadlines"
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            listPullRequest={null}
            linkedPullRequests={[]}
            openPrLink={() => undefined}
            wrappedParentTitle="Ship the 0.6 release"
          />
          <InboxChildRow
            {...rowCallbacks}
            place={ONLY_CHILD_PLACE}
            thread={{ ...child, id: ThreadId.make("thread-wrapped-child") }}
            status={null}
            isDone
            doneAt="2026-09-01T09:00:00.000Z"
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            reopenThread={reopenThread}
          />
          <InboxChildRow
            {...rowCallbacks}
            place={ONLY_CHILD_PLACE}
            thread={{ ...child, id: ThreadId.make("thread-jump-child") }}
            status={status("Working")}
            isDone={false}
            doneAt={null}
            isActive={false}
            jumpLabel="⌘4"
            canMarkDone={false}
            reopenThread={reopenThread}
          />
        </ul>
      </ThreadHoverCardProvider>,
    );

    // Where the project name usually sits, the row says where it came from.
    const detail = page.getByTestId(`thread-detail-${child.id}`);
    await expect.element(detail).toMatchTextContent("Ship the 0.6 release");
    await expect.element(detail).not.toMatchTextContent("threadlines");

    // A child row is a row the keyboard jumps to, so it shows its shortcut too.
    await expect.element(page.getByTestId("child-meta-thread-jump-child")).toMatchTextContent("⌘4");

    await page.getByTestId("child-row-thread-wrapped-child").hover();
    await userEvent.click(page.getByTestId("child-reopen-thread-wrapped-child"));
    expect(reopenThread).toHaveBeenCalledWith(`${ENVIRONMENT_ID}:thread-wrapped-child`);
  });

  it("says when an agent comes back to a wrapped thread, in Wrapped and in a family", async () => {
    // A child whose answer went back to its parent wraps unread, so its
    // status would say Completed: the clock reads the check-back itself.
    const checkBacks = [
      {
        id: "wake-1",
        participantId: null,
        scheduledFor: new Date(Date.now() + 3.5 * 60 * 60_000).toISOString(),
        exact: false,
        recurring: false,
        durable: false,
      },
    ];
    const wrapped: SidebarThreadSummary = {
      ...THREAD,
      id: ThreadId.make("thread-wrapped-checking-back"),
      checkBacks,
    };
    const child: SidebarThreadSummary = {
      ...THREAD,
      id: ThreadId.make("thread-child-checking-back"),
      checkBacks,
    };
    render(
      <ThreadHoverCardProvider>
        <ul>
          <InboxDoneRow
            thread={wrapped}
            projectLabel={null}
            doneAt="2026-09-01T09:00:00.000Z"
            isActive={false}
            appSettingsConfirmThreadArchive={false}
            confirmingArchiveThreadKey={null}
            setConfirmingArchiveThreadKey={() => undefined}
            confirmArchiveButtonRefs={{ current: new Map() }}
            navigateToThread={() => undefined}
            handleThreadContextMenu={async () => undefined}
            reopenThread={() => undefined}
            attemptArchiveThread={async () => undefined}
            listPullRequest={null}
            linkedPullRequests={[]}
            openPrLink={() => undefined}
          />
          <InboxChildRow
            {...rowCallbacks}
            place={ONLY_CHILD_PLACE}
            thread={child}
            status={{ label: "Completed", colorClass: "", dotClass: "", pulse: false }}
            isDone
            doneAt="2026-09-01T09:00:00.000Z"
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            reopenThread={() => undefined}
          />
        </ul>
      </ThreadHoverCardProvider>,
    );

    await expect.element(page.getByTestId(`done-time-${wrapped.id}`)).toHaveTextContent("3h");
    await expect.element(page.getByTestId(`child-meta-${child.id}`)).toHaveTextContent("3h");
  });

  it("says which computer a family's thread runs on, and where a thread on its own came from", async () => {
    // This device is the Mac: a child on the Windows PC gets the cloud, one
    // here under a parent elsewhere the computer glyph.
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "Mac mini",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    const remoteChild: SidebarThreadSummary = {
      ...THREAD,
      id: ThreadId.make("thread-on-windows"),
      environmentId: EnvironmentId.make("environment-windows"),
      title: "Fix the flaky test",
      branch: null,
    };
    const localChild: SidebarThreadSummary = {
      ...THREAD,
      id: ThreadId.make("thread-here"),
      title: "Check the Mac build",
      branch: null,
    };
    // A start Windows PC hasn't allowed yet: there is no thread there.
    const [waitingStart] = resolveRemoteFamilyChildren({
      parent: {
        id: ThreadId.make("thread-release"),
        environmentId: EnvironmentId.make("environment-mac"),
        remoteChildStarts: [
          {
            requestId: ChildRequestId.make("request-notes"),
            environmentId: EnvironmentId.make("environment-windows"),
            label: "Windows PC",
            title: "Draft the notes",
            status: "awaiting_approval",
            createdAt: "2026-10-21T09:00:00.000Z",
          },
        ],
      },
      canSeeComputer: () => false,
      computerLabel: (_environmentId, lastKnown) => lastKnown,
      hasThread: () => false,
      filing: REMOTE_FILING,
    });
    // A child started here whose worktree is still being made: nowhere else to name.
    const [settingUp] = resolveRemoteFamilyChildren({
      parent: {
        id: ThreadId.make("thread-release"),
        environmentId: ENVIRONMENT_ID,
        localChildStarts: [
          {
            requestId: ChildRequestId.make("request-changelog"),
            childThreadId: ThreadId.make("thread-changelog"),
            title: "Write the changelog",
            createdAt: "2026-10-21T09:00:00.000Z",
          },
        ],
      },
      canSeeComputer: () => true,
      computerLabel: (_environmentId, lastKnown) => lastKnown,
      hasThread: () => false,
      filing: REMOTE_FILING,
    });
    render(
      <ThreadHoverCardProvider>
        <ul>
          <InboxThreadRow
            {...rowCallbacks}
            thread={remoteChild}
            status={status("Working")}
            projectLabel="threadlines"
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            listPullRequest={null}
            linkedPullRequests={[]}
            openPrLink={() => undefined}
            remoteParent={{ title: "Ship the 0.6 release", computerLabel: "Mac mini" }}
          />
          <InboxChildRow
            {...rowCallbacks}
            place={ONLY_CHILD_PLACE}
            thread={remoteChild}
            status={status("Working")}
            isDone={false}
            doneAt={null}
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            reopenThread={() => undefined}
            computerLabel="Windows PC"
          />
          <InboxChildRow
            {...rowCallbacks}
            place={ONLY_CHILD_PLACE}
            thread={localChild}
            status={status("Working")}
            isDone={false}
            doneAt={null}
            isActive={false}
            jumpLabel={null}
            canMarkDone={false}
            reopenThread={() => undefined}
            computerLabel="Mac mini"
          />
          <InboxRemoteChildRow place={ONLY_CHILD_PLACE} child={waitingStart!} />
          <InboxRemoteChildRow place={ONLY_CHILD_PLACE} child={settingUp!} />
        </ul>
      </ThreadHoverCardProvider>,
    );

    await expect
      .element(page.getByTestId(`thread-detail-${remoteChild.id}`))
      .toMatchTextContent("from Ship the 0.6 release on Mac mini");
    await expect
      .element(page.getByTestId(`child-computer-${remoteChild.id}`))
      .toHaveAttribute("aria-label", "On Windows PC");
    // Not on this device: the cloud every thread from another computer shows.
    expect(
      page.getByTestId(`child-computer-${remoteChild.id}`).element().querySelector(".lucide-cloud"),
    ).not.toBeNull();
    const here = page.getByTestId(`child-computer-${localChild.id}`).element();
    expect(here.querySelector(".lucide-cloud")).toBeNull();
    expect(here.querySelector(".lucide-monitor")).not.toBeNull();
    const waitingMeta = page.getByTestId(
      "remote-child-meta-start:environment-windows:request-notes",
    );
    await expect.element(waitingMeta).toMatchTextContent("Waiting for Windows PC to allow it");
    expect(waitingMeta.element().querySelector(".lucide-cloud")).not.toBeNull();
    const settingUpMeta = page.getByTestId("remote-child-meta-setup:request-changelog");
    await expect.element(settingUpMeta).toMatchTextContent("Setting up");
    expect(settingUpMeta.element().querySelector("svg")).toBeNull();
  });

  it("marks what a thread on another computer left running, and names it on hover", async () => {
    const childOf = (id: string, linked = true) =>
      remoteChildEntry(
        {
          environmentId: EnvironmentId.make("environment-windows"),
          label: "Windows PC",
          threadId: ThreadId.make(id),
          handle: "Codex",
          title: "Check the preview",
          attachmentEpoch: 0,
          cachedStatus: "idle",
          updatedAt: "2026-10-21T09:05:00.000Z",
          followed: false,
          filing: {
            handedBackAt: null,
            pinned: false,
            override: null,
            lastActivityAt: "2026-10-21T09:30:00.000Z",
            seenAt: null,
            unseen: true,
            waiting: false,
            archived: false,
            running: true,
            leftRunning: [{ description: "Start the dev server" }, {}],
          },
        },
        "Windows PC",
        { ...REMOTE_FILING, linked: () => linked },
      );
    render(
      <ul>
        <InboxRemoteChildRow place={ONLY_CHILD_PLACE} child={childOf("live")} />
        {/* Its link is gone: what it last said is no longer news. */}
        <InboxRemoteChildRow place={ONLY_CHILD_PLACE} child={childOf("unlinked", false)} />
        <InboxRemoteDoneRow child={childOf("wrapped")} startedByTitle="Ship the 0.6 release" />
      </ul>,
    );
    const marks = page.getByRole("img", { name: "2 commands still running" });
    await expect.element(marks.first()).toBeVisible();
    expect(
      marks
        .elements()
        .map((element) => element.closest("[data-testid]")?.getAttribute("data-testid")),
    ).toEqual([
      "remote-child-row-environment-windows:live",
      "remote-done-row-environment-windows:wrapped",
    ]);
    await marks.first().hover();
    await expect.element(page.getByText("Start the dev server")).toBeVisible();
  });

  it("wraps up a finished child on another computer from its row, and reopens it from Wrapped", async () => {
    const windows = EnvironmentId.make("environment-windows");
    const recorded = (cachedStatus: string) => ({
      environmentId: windows,
      label: "Windows PC",
      threadId: ThreadId.make("thread-checks"),
      handle: "Codex",
      title: "Run the Windows checks",
      attachmentEpoch: 0,
      cachedStatus,
      updatedAt: "2026-10-21T09:05:00.000Z",
      followed: false,
      filing: {
        handedBackAt: null,
        pinned: false,
        override: null,
        lastActivityAt: "2026-10-21T09:30:00.000Z",
        seenAt: null,
        unseen: true,
        waiting: false,
        archived: false,
      },
    });
    const childOf = (cachedStatus: string) =>
      resolveRemoteFamilyChildren({
        parent: {
          id: ThreadId.make("thread-release"),
          environmentId: ENVIRONMENT_ID,
          remoteChildren: [recorded(cachedStatus)],
        },
        canSeeComputer: () => false,
        computerLabel: (_environmentId, lastKnown) => lastKnown,
        hasThread: () => false,
        filing: REMOTE_FILING,
      })[0]!;
    const quiet = childOf("idle");
    const busy = { ...childOf("working"), threadKey: "busy" };
    const wrapped = { ...quiet, isDone: true, settledAt: "2026-10-21T09:40:00.000Z" };
    const setDone = vi.fn();
    render(
      <ul>
        <InboxRemoteChildRow place={ONLY_CHILD_PLACE} child={quiet} onSetDone={setDone} />
        <InboxRemoteChildRow place={ONLY_CHILD_PLACE} child={busy} onSetDone={setDone} />
        <InboxRemoteDoneRow
          child={wrapped}
          startedByTitle="Ship the 0.6 release"
          onSetDone={setDone}
        />
      </ul>,
    );

    // Its turn there didn't go back to the parent, so it waits under it,
    // and the user can wrap it up from here.
    expect(quiet.isDone).toBe(false);
    await page.getByTestId(`remote-child-row-${quiet.threadKey}`).hover();
    await userEvent.click(page.getByTestId(`remote-child-done-${quiet.threadKey}`));
    expect(setDone).toHaveBeenLastCalledWith(quiet, "done");
    // One still working there can't be waved away.
    expect(page.getByTestId("remote-child-done-busy").query()).toBeNull();

    // In Wrapped it names the thread that started it, and Reopen puts it back.
    await expect
      .element(page.getByTestId(`remote-done-row-${wrapped.threadKey}`))
      .toMatchTextContent("Run the Windows checks");
    await page.getByTestId(`remote-done-row-${wrapped.threadKey}`).hover();
    await userEvent.click(page.getByTestId(`remote-done-reopen-${wrapped.threadKey}`));
    expect(setDone).toHaveBeenLastCalledWith(wrapped, "active");
  });
});

describe("a thread another computer asked to start", () => {
  const MAC_MINI = EnvironmentId.make("environment-mac-mini");
  const REQUEST: ComputerLinkPendingRequest = {
    deviceId: "device-windows-pc",
    requestId: ChildRequestId.make("request-changelog"),
    fromLabel: "Windows PC",
    parentEnvironmentId: EnvironmentId.make("environment-windows"),
    parentThreadId: ThreadId.make("thread-release"),
    parentThreadTitle: "Ship the 0.6 release",
    askedBy: "Codex",
    title: "Write the changelog",
    prompt: "Read the pull requests merged since 0.5,\n\n   then write the changelog.",
    projectName: "threadlines",
    agent: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "auto",
    createdAt: "2026-10-21T09:00:00.000Z",
    expiresAt: "2099-10-22T09:00:00.000Z",
  };

  // Requests whose row was clicked, in order.
  let opened: string[] = [];

  // What the sidebar draws from the links store: each request waiting on a
  // computer this app hears from, as a row.
  function PendingRequestRows() {
    const pending = usePendingLinkRequests();
    return (
      <ul>
        {pending.map(({ environmentId, request }) => (
          <InboxLinkRequestRow
            key={request.requestId}
            environmentId={environmentId}
            computerLabel="Mac mini"
            askerLabel="Windows PC"
            request={request}
            onOpen={() => opened.push(request.requestId)}
          />
        ))}
      </ul>
    );
  }

  function stubMacMini(
    respondRequest: ComputerLinksClient["respondRequest"],
    pending: ReadonlyArray<ComputerLinkPendingRequest> = [REQUEST],
  ) {
    const unused = () => {
      throw new Error("Not part of this test.");
    };
    __setComputerLinksClientForTests(MAC_MINI, {
      subscribe: () => () => undefined,
      createInvite: unused,
      accept: unused,
      setAccess: unused,
      remove: unused,
      respondRequest,
      readThread: unused,
      noteFleetViewed: unused,
    });
    useComputerLinksStore.getState().put(MAC_MINI, { outbound: [], inbound: [], pending });
  }

  afterEach(() => {
    __resetComputerLinksForTests();
    opened = [];
  });

  it("reads as a request from another computer and sends Allow to the one it would run on", async () => {
    const respondRequest = vi.fn<ComputerLinksClient["respondRequest"]>(async () => undefined);
    stubMacMini(respondRequest);
    render(<PendingRequestRows />);

    await expect
      .element(page.getByTestId(`link-request-title-${REQUEST.requestId}`))
      .toMatchTextContent("Write the changelog");
    await expect
      .element(page.getByTestId(`link-request-where-${REQUEST.requestId}`))
      .toMatchTextContent("Asked by “Ship the 0.6 release” on Windows PC");

    // Allow answers the request; it doesn't open it.
    await userEvent.click(page.getByTestId(`link-request-allow-${REQUEST.requestId}`));
    expect(respondRequest).toHaveBeenCalledWith({
      deviceId: REQUEST.deviceId,
      requestId: REQUEST.requestId,
      allow: true,
    });
    expect(opened).toEqual([]);
    // Answered: nothing more to press while Mac mini drops the request.
    await expect.element(page.getByTestId(`link-request-deny-${REQUEST.requestId}`)).toBeDisabled();
  });

  it("reads a move as a move: which computers, what goes, and where it lands", async () => {
    const move: ComputerLinkPendingRequest = {
      ...REQUEST,
      requestId: ChildRequestId.make("transfer-login"),
      kind: "move",
      title: "Fix the login bug",
      parentThreadTitle: "Fix the login bug",
      prompt: "",
      move: {
        messageCount: 12,
        branch: "fix/login",
        trackedFiles: 3,
        untrackedFiles: 1,
        unpushedCommits: 2,
      },
    };
    const respondRequest = vi.fn<ComputerLinksClient["respondRequest"]>(async () => undefined);
    stubMacMini(respondRequest, [move]);
    render(<PendingRequestRows />);

    await expect
      .element(page.getByTestId(`link-request-title-${move.requestId}`))
      .toMatchTextContent("Fix the login bug");
    await expect
      .element(page.getByTestId(`link-request-where-${move.requestId}`))
      .toMatchTextContent("Windows PC wants to move a thread to Mac mini");
    await expect
      .element(page.getByTestId(`link-request-move-${move.requestId}`))
      .toMatchTextContent(
        "12 messages · branch fix/login · 3 changed files · 1 new file · 2 commits not pushed" +
          "Lands in threadlines with up to Auto access",
      );

    await userEvent.click(page.getByTestId(`link-request-allow-${move.requestId}`));
    expect(respondRequest).toHaveBeenCalledWith({
      deviceId: move.deviceId,
      requestId: move.requestId,
      allow: true,
    });
    expect(opened).toEqual([]);
  });

  it("sends Deny, and offers both again when Mac mini can't take the answer", async () => {
    const respondRequest = vi.fn<ComputerLinksClient["respondRequest"]>(async () => {
      throw new Error("Mac mini can't be reached right now.");
    });
    stubMacMini(respondRequest);
    render(<PendingRequestRows />);

    await userEvent.click(page.getByTestId(`link-request-deny-${REQUEST.requestId}`));
    expect(respondRequest).toHaveBeenCalledWith({
      deviceId: REQUEST.deviceId,
      requestId: REQUEST.requestId,
      allow: false,
    });
    await expect.element(page.getByTestId(`link-request-allow-${REQUEST.requestId}`)).toBeEnabled();
    await expect.element(page.getByTestId(`link-request-deny-${REQUEST.requestId}`)).toBeEnabled();
  });

  it("leaves out a computer the app no longer hears from", async () => {
    stubMacMini(vi.fn<ComputerLinksClient["respondRequest"]>(async () => undefined));
    useComputerLinksStore.getState().markStale(MAC_MINI);
    render(<PendingRequestRows />);

    await expect.element(page.getByRole("list")).toBeInTheDocument();
    expect(page.getByTestId(`link-request-${REQUEST.requestId}`).elements()).toHaveLength(0);
  });
});

describe("InboxThreadRow background wait", () => {
  /** A message getting going, before its turn's row lands: the latest turn
   *  is still the previous one. */
  const startingThread = (launching: boolean): SidebarThreadSummary => ({
    ...THREAD,
    latestTurn: {
      turnId: TurnId.make("turn-1"),
      state: "completed",
      requestedAt: "2026-09-01T09:00:00.000Z",
      startedAt: "2026-09-01T09:00:01.000Z",
      completedAt: "2026-09-01T09:05:00.000Z",
      assistantMessageId: null,
    },
    session: {
      provider: ProviderDriverKind.make("codex"),
      status: "connecting",
      orchestrationStatus: "starting",
      ...(launching ? { launchingInstanceId: ProviderInstanceId.make("codex") } : {}),
      createdAt: "2026-09-01T09:00:00.000Z",
      updatedAt: "2026-09-01T10:00:00.000Z",
    },
  });
  const rowMetaText = () =>
    document.querySelector(`[data-testid="thread-meta-${THREAD_ID}"]`)?.textContent ?? "";

  it("keeps the working timer beside input for an open non-blocking question", async () => {
    const startedAt = new Date(Date.now() - 87_000).toISOString();
    renderRow(null, [], {
      ...THREAD,
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: "running",
        requestedAt: startedAt,
        startedAt,
        completedAt: null,
        assistantMessageId: null,
      },
      hasPendingUserInput: true,
      hasBlockingUserInput: false,
      session: {
        provider: ProviderDriverKind.make("codex"),
        status: "running",
        orchestrationStatus: "running",
        createdAt: THREAD.createdAt,
        updatedAt: THREAD.createdAt,
      },
    });
    await expect
      .element(page.getByTestId(`thread-meta-${THREAD_ID}`))
      .toMatchTextContent(/^working.*1m.*input$/);
    await expect.element(page.getByLabelText("Working")).toBeVisible();
  });

  it("says working for a message to an agent already up, without the previous turn's clock", async () => {
    renderRow(null, [], startingThread(false));
    await expect
      .element(page.getByTestId(`thread-meta-${THREAD_ID}`))
      .toMatchTextContent(/working/);
    expect(rowMetaText()).not.toMatch(/starting|·/);
  });

  it("says starting while the agent's program starts up", async () => {
    renderRow(null, [], startingThread(true));
    await expect
      .element(page.getByTestId(`thread-meta-${THREAD_ID}`))
      .toMatchTextContent(/starting/);
    expect(rowMetaText()).not.toMatch(/·/);
  });

  const waitingThread: SidebarThreadSummary = {
    ...THREAD,
    latestTurn: {
      turnId: TurnId.make("turn-1"),
      state: "completed",
      requestedAt: "2026-09-01T09:00:00.000Z",
      startedAt: "2026-09-01T09:00:01.000Z",
      completedAt: "2026-09-01T09:05:00.000Z",
      assistantMessageId: null,
    },
    session: {
      provider: ProviderDriverKind.make("claudeAgent"),
      status: "ready",
      orchestrationStatus: "ready",
      pendingBackgroundTaskCount: 3,
      awaitedBackgroundTaskCount: 3,
      awaitedBackgroundTasks: [
        { kind: "command", description: "Watch CI run until completion" },
        { kind: "agent", description: "Review the diff" },
        { kind: "agent", description: "Research the flaky test" },
      ],
      createdAt: "2026-09-01T09:00:00.000Z",
      updatedAt: "2026-09-01T09:05:00.000Z",
    },
  };

  it("names the agents a settled thread waits on, and lists every task on hover", async () => {
    renderRow(null, [], waitingThread);

    await expect
      .element(page.getByTestId(`thread-meta-${THREAD_ID}`))
      .toMatchTextContent(/2 agents/);

    await page.getByTestId(`thread-title-${THREAD_ID}`).hover();
    const card = page.getByTestId("thread-hover-card");
    await expect.element(card).toMatchTextContent(/Waiting on 2\sagents and 1\scommand/);
    await expect.element(card).toMatchTextContent(/Watch CI run until completion/);
  });

  it.each([
    {
      agentIs: "idle",
      awaited: [],
      says: /Idle, 1\scommand still running.*Start the dev server/,
    },
    {
      agentIs: "idle and another agent has the room",
      awaited: [],
      leftBy: "otherAgentsLeftRunningTasks" as const,
      says: /Idle, 1\scommand still running.*Start the dev server/,
    },
    {
      agentIs: "waiting on another one",
      awaited: [{ kind: "command" as const, description: "Run the tests" }],
      says: /Waiting on 1\scommand.*Run the tests1 command still runningStart the dev server/,
    },
  ])(
    "marks a command the agent left running while it is $agentIs, and names it on hover",
    async ({ awaited, leftBy = "leftRunningTasks" as const, says }) => {
      renderRow(null, [], {
        ...waitingThread,
        lastSeenAt: "2026-09-01T09:06:00.000Z",
        session: {
          ...waitingThread.session!,
          // The counts are the slot holder's alone.
          pendingBackgroundTaskCount: awaited.length + (leftBy === "leftRunningTasks" ? 1 : 0),
          awaitedBackgroundTaskCount: awaited.length,
          awaitedBackgroundTasks: awaited,
          [leftBy]: [{ kind: "command", description: "Start the dev server" }],
        },
      });

      // A pulse would say the user's own terminal is busy.
      const mark = page.getByRole("img", { name: "1 command still running" });
      await expect.element(mark).toBeVisible();
      expect(mark.element().querySelector(".animate-status-pulse")).toBeNull();

      await page.getByTestId(`thread-title-${THREAD_ID}`).hover();
      await expect.element(page.getByTestId("thread-hover-card")).toMatchTextContent(says);
    },
  );

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const wroteLongAgo = { ...THREAD, latestUserMessageAt: minutesAgo(3_000) };

  it.each<{
    says: string;
    thread: SidebarThreadSummary;
    startedWorkSince?: string;
    clock: RegExp;
  }>([
    {
      says: "Waiting on 2 agents",
      thread: {
        ...waitingThread,
        latestTurn: { ...waitingThread.latestTurn!, completedAt: minutesAgo(5) },
      },
      clock: /^5m/,
    },
    // No age of its last message: it would read as how long the move takes.
    { says: "Moving", thread: { ...wroteLongAgo, moveStatus: "moving" }, clock: /^$/ },
    // Only a thread it started works, so the row speaks for that one.
    {
      says: "Working",
      thread: wroteLongAgo,
      startedWorkSince: minutesAgo(2),
      clock: /^2m/,
    },
  ])(
    "says $says under Working in the Your turn list",
    async ({ says, thread, startedWorkSince, clock }) => {
      renderRow(null, [], thread, false, {
        turn: "working",
        projectLabel: "shop",
        startedWorkSince,
      });
      await expect
        .element(page.getByTestId(`thread-detail-${THREAD_ID}`))
        .toHaveTextContent(`${says}shop`);
      expect(rowMetaText()).toMatch(clock);
    },
  );
});

describe("InboxThreadRow starting provider glyph", () => {
  afterEach(() => {
    writePrimaryEnvironmentDescriptor(null);
    clearServerConfig();
  });

  const makeStartingSummary = (instanceId: ProviderInstanceId): SidebarThreadSummary => {
    const projectId = ProjectId.make("project-threadlines");
    const baseState: AppState = {
      activeEnvironmentId: ENVIRONMENT_ID,
      environmentStateById: {
        [ENVIRONMENT_ID]: {
          projectIds: [projectId],
          projectById: {
            [projectId]: {
              id: projectId,
              environmentId: ENVIRONMENT_ID,
              kind: "workspace",
              name: "threadlines",
              cwd: "/repo",
              defaultModelSelection: null,
              scripts: [],
            },
          },
          threadIds: [],
          threadIdsByProjectId: {},
          threadShellById: {},
          threadSessionById: {},
          threadTurnStateById: {},
          messagesByThreadId: {},
          activitiesByThreadId: {},
          proposedPlanIdsByThreadId: {},
          proposedPlanByThreadId: {},
          turnDiffIdsByThreadId: {},
          turnDiffSummaryByThreadId: {},
          agentRequestsByThreadId: {},
          childRequestsByThreadId: {},
          sidebarThreadSummaryById: {},
          bootstrapComplete: true,
        },
      },
    };
    const next = applyOrchestrationEvents(
      baseState,
      [
        {
          sequence: 1,
          eventId: EventId.make("evt-created"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: "2026-09-01T09:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.created",
          payload: {
            threadId: THREAD_ID,
            projectId,
            title: "Start a new chat",
            modelSelection: { instanceId, model: "model-1" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: "2026-09-01T09:00:00.000Z",
            updatedAt: "2026-09-01T09:00:00.000Z",
          },
        },
        {
          sequence: 2,
          eventId: EventId.make("evt-session-starting"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: "2026-09-01T09:00:01.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.session-set",
          payload: {
            threadId: THREAD_ID,
            session: {
              threadId: THREAD_ID,
              status: "starting",
              providerName: null,
              providerInstanceId: instanceId,
              providerSessionId: null,
              providerThreadId: null,
              runtimeMode: "full-access",
              activeTurnId: null,
              startup: { phase: "launching", providerInstanceId: instanceId },
              lastError: null,
              updatedAt: "2026-09-01T09:00:01.000Z",
            },
          },
        },
      ],
      ENVIRONMENT_ID,
    );
    return selectSidebarThreadsForProjectRef(next, scopeProjectRef(ENVIRONMENT_ID, projectId))[0]!;
  };

  it("shows the Claude mark rather than OpenAI while a new Claude thread is starting", async () => {
    renderRow(null, [], makeStartingSummary(ProviderInstanceId.make("claudeAgent")));

    await expect.element(page.getByTestId(`thread-title-${THREAD_ID}`)).toBeInTheDocument();
    expect(document.querySelector('svg[viewBox="0 0 256 257"]')).not.toBeNull();
    expect(document.querySelector('svg[viewBox="0 0 256 260"]')).toBeNull();
  });

  it("resolves a starting extra account from its computer's provider snapshot", async () => {
    writePrimaryEnvironmentDescriptor({
      environmentId: ENVIRONMENT_ID,
      label: "MacBook Pro",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.8.0",
      capabilities: { repositoryIdentity: true },
    });
    setServerConfigSnapshot({
      providers: [
        {
          instanceId: ProviderInstanceId.make("claudeAgent_work"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude · Work",
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-09-01T09:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
    } as unknown as ServerConfig);

    renderRow(null, [], makeStartingSummary(ProviderInstanceId.make("claudeAgent_work")));

    await expect.element(page.getByTestId(`thread-title-${THREAD_ID}`)).toBeInTheDocument();
    expect(document.querySelector('svg[viewBox="0 0 256 257"]')).not.toBeNull();
    expect(document.querySelector('svg[viewBox="0 0 256 260"]')).toBeNull();
  });

  it("switches to the launching provider mark during a cross-provider hand-over", async () => {
    const handoffThread: SidebarThreadSummary = {
      ...THREAD,
      session: {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        launchingInstanceId: ProviderInstanceId.make("antigravity"),
        status: "connecting",
        orchestrationStatus: "starting",
        createdAt: "2026-09-01T09:00:00.000Z",
        updatedAt: "2026-09-01T09:00:01.000Z",
      },
    };
    renderRow(null, [], handoffThread);

    await expect.element(page.getByTestId(`thread-title-${THREAD_ID}`)).toBeInTheDocument();
    expect(document.querySelector('svg[viewBox="11.8 13 88 88"]')).not.toBeNull();
    expect(document.querySelector('svg[viewBox="0 0 256 260"]')).toBeNull();
  });
});

describe("dragging threads in the inbox", () => {
  type Overrides = Partial<InboxThreadDrag> & {
    readonly refusalOf?: (underKey: string) => string | null;
  };
  const pointer = (type: string, at: { x: number; y: number }, init: PointerEventInit = {}) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerType: "mouse",
      clientX: at.x,
      clientY: at.y,
      ...init,
    });
  const rowOf = (key: string) =>
    document.querySelector<HTMLElement>(`[data-inbox-row-key="${key}"]`)!;
  const middleOf = (element: Element, down = 0.5) => {
    const box = element.getBoundingClientRect();
    return { x: box.left + 20, y: box.top + box.height * down };
  };
  const drag = (key: string, to: { x: number; y: number }, init: PointerEventInit = {}) => {
    rowOf(key).dispatchEvent(pointer("pointerdown", middleOf(rowOf(key)), init));
    window.dispatchEvent(pointer("pointermove", to));
  };

  function Row({
    id,
    child,
    onOpen,
  }: {
    id: string;
    child?: boolean;
    onOpen: (id: string) => void;
  }) {
    const state = useInboxRowDrag(id);
    return (
      <li
        {...(child ? { "data-inbox-child-row": "local" } : { "data-inbox-live-row": "plain" })}
        {...inboxDragRowProps(id, state)}
        className={child ? "h-6" : "h-10"}
        onClick={() => onOpen(id)}
      >
        <button type="button" data-button={id}>
          {id}
        </button>
      </li>
    );
  }

  const rowsWith = (child: boolean) =>
    buildInboxSections({
      entries: (child ? ["first", "child", "second"] : ["first", "second"]).map((id) => ({
        threadKey: id,
        thread: { id: ThreadId.make(id), createdAt: "2026-12-01T00:00:00.000Z", title: id },
        status: null,
        isDone: false,
        settledAt: "2026-12-01T00:00:00.000Z",
        seenAt: undefined,
        deliveredAt: null,
        wrappedByUser: false,
      })),
      parentKeyOf: () => null,
      placedParentKeyOf: (entry) => (entry.threadKey === "child" ? "first" : null),
      inScope: () => true,
      isFamilyOpen: () => true,
      activeThreadKey: null,
      heldOpenKey: null,
      now: "2026-12-01T12:00:00.000Z",
      sortLive: (heads) => [...heads],
      sortDone: (heads) => [...heads],
    }).live;

  /** "first" with "child" under it, then "second", in the custom order. */
  const ui = (
    { refusalOf = () => null, ...overrides }: Overrides,
    onOpen: (id: string) => void,
    shown: { readonly layoutKey: string; readonly child: boolean } = {
      layoutKey: "stable",
      child: true,
    },
  ) => (
    <div data-inbox-list-frame className="relative h-80 w-64">
      <InboxLiveList
        threadDrag={{
          canDrag: () => true,
          titleOf: (key) => `Thread ${key}`,
          isUnderAnother: (key) => key === "child",
          rulesOf: () => ({ rows: rowsWith(shown.child), peers: ["first", "second"], refusalOf }),
          onDrop: () => undefined,
          ...overrides,
        }}
        groupReorder={null}
        layoutKey={shown.layoutKey}
      >
        <Row id="first" onOpen={onOpen} />
        {shown.child ? <Row id="child" child onOpen={onOpen} /> : null}
        <Row id="second" onOpen={onOpen} />
      </InboxLiveList>
    </div>
  );
  async function renderList(overrides: Overrides = {}) {
    await preloadInboxListDrags();
    const onDrop = vi.fn();
    const onOpen = vi.fn();
    const mounted = await render(ui({ onDrop, ...overrides }, onOpen));
    return { mounted, onDrop, onOpen };
  }

  it("drops a thread on another one or between its threads, and swallows the click it ends on", async () => {
    const { mounted, onDrop, onOpen } = await renderList();
    try {
      drag("second", middleOf(rowOf("first")));
      await expect.element(page.getByTestId("inbox-drag-label")).toHaveTextContent("Thread second");
      expect(rowOf("second").dataset.dragging).toBe("true");
      expect(rowOf("first").dataset.dropTarget).toBe("true");
      // Nothing under it to take out.
      expect(page.getByTestId("inbox-drop-out").query()).toBeNull();

      // On to the upper half of the thread under it: a line there, no target.
      window.dispatchEvent(pointer("pointermove", middleOf(rowOf("child"), 0.2)));
      await expect.poll(() => rowOf("first").dataset.dropTarget).toBeUndefined();
      const line = page.getByTestId("inbox-drop-line").element().getBoundingClientRect();
      expect(line.top + line.height / 2).toBeCloseTo(rowOf("child").getBoundingClientRect().top, 0);

      window.dispatchEvent(pointer("pointerup", middleOf(rowOf("child"), 0.2)));
      rowOf("second").click();
      expect(onOpen).not.toHaveBeenCalled();
      expect(onDrop.mock.calls).toEqual([
        [
          "second",
          {
            kind: "under",
            underKey: "first",
            beforeKey: "child",
            line: { rowKey: "child", edge: "top" },
          },
        ],
      ]);
      await expect.poll(() => document.querySelector('[data-dragging="true"]')).toBeNull();
    } finally {
      await mounted.unmount();
    }
  });

  it("offers a thread under another one a way out, and a parent takes its threads along", async () => {
    const { mounted, onDrop } = await renderList();
    try {
      drag("child", middleOf(rowOf("second")));
      const out = page.getByTestId("inbox-drop-out");
      await expect.element(out).toHaveTextContent("Drop here to make it its own thread");
      window.dispatchEvent(pointer("pointermove", middleOf(out.element())));
      window.dispatchEvent(pointer("pointerup", middleOf(out.element())));
      expect(onDrop.mock.calls).toEqual([["child", { kind: "out" }]]);
      await expect.element(out).not.toBeInTheDocument();

      drag("first", middleOf(rowOf("second")));
      await expect.poll(() => rowOf("child").dataset.dragging).toBe("true");
      window.dispatchEvent(pointer("pointercancel", middleOf(rowOf("second"))));
    } finally {
      await mounted.unmount();
    }
  });

  it("drops below the last row, and follows the rows when they change under a still pointer", async () => {
    const { mounted, onDrop, onOpen } = await renderList();
    try {
      const last = rowOf("second").getBoundingClientRect();
      drag("first", { x: last.left + 20, y: last.bottom + 30 });
      const line = page.getByTestId("inbox-drop-line");
      await expect.element(line).toBeInTheDocument();
      const box = line.element().getBoundingClientRect();
      expect(box.top + box.height / 2).toBeCloseTo(last.bottom, 0);
      window.dispatchEvent(pointer("pointerup", { x: last.left + 20, y: last.bottom + 30 }));
      expect(onDrop.mock.calls).toEqual([
        ["first", expect.objectContaining({ kind: "reorder", toIndex: 1 })],
      ]);
      await expect.poll(() => document.querySelector('[data-dragging="true"]')).toBeNull();

      // Held still over "second" while a row above it goes: it is past "second" now.
      const over = middleOf(rowOf("second"));
      drag("first", over);
      await expect.poll(() => rowOf("second").dataset.dropTarget).toBe("true");
      await mounted.rerender(ui({ onDrop }, onOpen, { layoutKey: "changed", child: false }));
      await expect.poll(() => rowOf("second").dataset.dropTarget).toBeUndefined();
      window.dispatchEvent(pointer("pointercancel", over));
    } finally {
      await mounted.unmount();
    }
  });

  it("says why a thread can't go there, and letting go does nothing", async () => {
    const { mounted, onDrop } = await renderList({
      refusalOf: () => "That thread is already under another one.",
    });
    try {
      drag("second", middleOf(rowOf("first")));
      await expect
        .element(page.getByTestId("inbox-drag-label"))
        .toMatchTextContent("That thread is already under another one.");
      window.dispatchEvent(pointer("pointerup", middleOf(rowOf("first"))));
      await expect.element(page.getByTestId("inbox-drag-label")).not.toBeInTheDocument();
      expect(onDrop).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });

  it("leaves a press on a control, a finger, a selecting click or a thread that can't move alone", async () => {
    const { mounted, onDrop } = await renderList({ canDrag: (key) => key !== "second" });
    try {
      const to = middleOf(rowOf("child"));
      const presses: [Element, PointerEventInit][] = [
        [document.querySelector('[data-button="first"]')!, {}],
        [rowOf("first"), { pointerType: "touch" }],
        [rowOf("first"), { metaKey: true }],
        [rowOf("first"), { shiftKey: true }],
        [rowOf("second"), {}],
      ];
      for (const [target, init] of presses) {
        target.dispatchEvent(pointer("pointerdown", middleOf(target), init));
        window.dispatchEvent(pointer("pointermove", to));
        expect(document.querySelector('[data-dragging="true"]')).toBeNull();
        window.dispatchEvent(pointer("pointerup", to));
      }
      expect(onDrop).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });

  it("lets go of the thread on Escape, and the next click works", async () => {
    const { mounted, onDrop, onOpen } = await renderList();
    try {
      const to = middleOf(rowOf("first"));
      drag("second", to);
      await expect.poll(() => rowOf("second").dataset.dragging).toBe("true");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await expect.poll(() => rowOf("second").dataset.dragging).toBeUndefined();
      window.dispatchEvent(pointer("pointerup", to));
      rowOf("second").click();
      expect(onOpen).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 0));
      rowOf("second").click();
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onDrop).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });
});

describe("dragging a group's header", () => {
  const GROUPS = ["project:a", "project:b"];
  const pointer = (type: string, clientY: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerType: "mouse",
      clientY,
    });

  async function renderGroups() {
    await preloadInboxListDrags();
    const onMove = vi.fn();
    const onToggle = vi.fn();
    const mounted = await render(
      <div className="w-64">
        <InboxLiveList threadDrag={null} groupReorder={{ onMove }} layoutKey="stable">
          {GROUPS.map((key) => (
            <InboxReorderGroup key={key} groupKey={key}>
              <li data-inbox-group-header>
                <button
                  type="button"
                  data-header={key}
                  className="block h-8 w-full"
                  onClick={() => onToggle(key)}
                />
              </li>
              <li data-inbox-live-row="plain" data-row={key} className="h-10" />
            </InboxReorderGroup>
          ))}
        </InboxLiveList>
      </div>,
    );
    const header = (key: string) => document.querySelector<HTMLElement>(`[data-header="${key}"]`)!;
    const row = (key: string) => document.querySelector<HTMLElement>(`[data-row="${key}"]`)!;
    return { mounted, onMove, onToggle, header, row };
  }

  it("moves the group, and swallows the click the drag ends on", async () => {
    const { mounted, onMove, onToggle, header, row } = await renderGroups();
    try {
      const list = () => document.querySelector<HTMLElement>('[data-testid="inbox-thread-list"]')!;
      const listHeight = list().offsetHeight;
      const top = header("project:a").getBoundingClientRect().top + 5;
      header("project:a").dispatchEvent(pointer("pointerdown", top));
      window.dispatchEvent(pointer("pointermove", top + 200));
      await expect.poll(() => document.querySelector('[data-dragging="true"]')).not.toBeNull();
      // It rides as just its header, and its rows come back when it lands. The
      // list keeps its height, so nothing scrolls out from under the pointer.
      expect(row("project:a").offsetHeight).toBe(0);
      expect(list().offsetHeight).toBe(listHeight);
      window.dispatchEvent(pointer("pointerup", top + 200));
      header("project:a").click();
      expect(onToggle).not.toHaveBeenCalled();
      await expect.poll(() => onMove.mock.calls).toEqual([["project:a", 1]]);
      await expect.poll(() => row("project:a").offsetHeight).toBeGreaterThan(0);
    } finally {
      await mounted.unmount();
    }
  });

  it("still folds on a click, and a press on a row under it doesn't move the group", async () => {
    const { mounted, onMove, onToggle, header, row } = await renderGroups();
    try {
      const top = header("project:a").getBoundingClientRect().top + 5;
      header("project:a").dispatchEvent(pointer("pointerdown", top));
      window.dispatchEvent(pointer("pointermove", top + 1));
      window.dispatchEvent(pointer("pointerup", top + 1));
      header("project:a").click();
      expect(onToggle).toHaveBeenCalledTimes(1);

      row("project:a").dispatchEvent(pointer("pointerdown", top + 40));
      window.dispatchEvent(pointer("pointermove", top + 200));
      expect(document.querySelector('[data-dragging="true"]')).toBeNull();
      window.dispatchEvent(pointer("pointerup", top + 200));
      expect(onMove).not.toHaveBeenCalled();
    } finally {
      await mounted.unmount();
    }
  });
});
