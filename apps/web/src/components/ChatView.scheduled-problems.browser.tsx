import {
  type MessageId,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduledTaskId,
  WS_METHODS,
} from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useScheduledTasksStore } from "../lib/scheduledTasksState";
import {
  PROJECT_ID,
  NOW_ISO,
  rpcHarness,
  wsRequests,
  WIDE_FOOTER_VIEWPORT,
  createSnapshotForTargetUser,
  waitForServerConfigToApply,
  mountChatView,
  registerChatViewSuiteHooks,
  type TestFixture,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

const TASK_ID = "task-deps" as ScheduledTaskId;
const CLEAN_TASK_ID = "task-digest" as ScheduledTaskId;
const EARLIER_ISO = "2026-03-03T12:00:00.000Z";

const TOKEN_DETAIL =
  "gh auth status says the GitHub token expired, so I couldn't open the pull request.";
const INSTALL_DETAIL = "pnpm install failed: the registry returned 503.";

function problemRun(): ScheduledRun {
  return {
    taskId: TASK_ID,
    slotUtc: NOW_ISO,
    trigger: "schedule",
    status: "finished",
    reason: null,
    threadId: null,
    summary: "Checked dependencies; two updates are waiting.",
    problems: [
      { kind: "credentials", detail: TOKEN_DETAIL },
      { kind: "environment", detail: INSTALL_DETAIL },
    ],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  } as ScheduledRun;
}

function cleanRun(): ScheduledRun {
  return {
    taskId: TASK_ID,
    slotUtc: EARLIER_ISO,
    trigger: "schedule",
    status: "finished",
    reason: null,
    threadId: null,
    summary: "No dependency updates this week.",
    createdAt: EARLIER_ISO,
    updatedAt: EARLIER_ISO,
  } as ScheduledRun;
}

function task(patch: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: TASK_ID,
    name: "Weekly dependency check",
    prompt: "Check for outdated dependencies and open a pull request.",
    projectId: PROJECT_ID,
    checkout: "worktree",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    cadence: { kind: "weekly", weekday: 1, time: { hour: 9, minute: 0 } },
    timeZone: "UTC",
    target: { kind: "new_thread" },
    status: "active",
    error: null,
    nextRunAt: "2026-03-16T09:00:00.000Z",
    lastRun: problemRun(),
    recentProblems: {
      consecutiveRuns: 3,
      byKind: [
        { kind: "credentials", runs: 3, latestDetail: TOKEN_DETAIL },
        { kind: "environment", runs: 1, latestDetail: INSTALL_DETAIL },
      ],
      latestAt: NOW_ISO,
    },
    workingRuns: 0,
    originThreadId: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...patch,
  } as ScheduledTask;
}

function cleanTask(): ScheduledTask {
  const { recentProblems: _omit, ...rest } = task({
    id: CLEAN_TASK_ID,
    name: "Morning digest",
    cadence: { kind: "daily", time: { hour: 8, minute: 0 } },
    lastRun: { ...cleanRun(), taskId: CLEAN_TASK_ID },
  });
  return rest as ScheduledTask;
}

function withScheduledCapabilities(nextFixture: TestFixture) {
  const capabilities = { repositoryIdentity: true, scheduledTasks: true } as const;
  nextFixture.serverConfig = {
    ...nextFixture.serverConfig,
    environment: { ...nextFixture.serverConfig.environment, capabilities },
  };
  nextFixture.welcome = {
    ...nextFixture.welcome,
    environment: { ...nextFixture.welcome.environment, capabilities },
  };
}

const snapshot = () =>
  createSnapshotForTargetUser({
    targetMessageId: "msg-user-scheduled-problems" as MessageId,
    targetText: "scheduled problems",
  });

async function sendTasks(tasks: ReadonlyArray<ScheduledTask>) {
  await waitForServerConfigToApply();
  await vi.waitFor(
    () =>
      expect(
        wsRequests.some((request) => request._tag === WS_METHODS.scheduledTasksSubscribe),
      ).toBe(true),
    { timeout: 8_000, interval: 16 },
  );
  rpcHarness.emitStreamValue(WS_METHODS.scheduledTasksSubscribe, {
    tasks,
    requests: [],
    timeZone: "UTC",
  });
}

const resolveRpc = (body: { readonly _tag: string }) =>
  body._tag === WS_METHODS.scheduledTasksListRuns
    ? { runs: [problemRun(), cleanRun()], hasMore: false }
    : undefined;

describe("ChatView (full app): scheduled run problems", () => {
  registerChatViewSuiteHooks();
  beforeEach(() => {
    useScheduledTasksStore.setState({ byEnvironment: {} });
  });

  it("shows a task's recurring problems on the list, the overview and its runs", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: snapshot(),
      initialPath: "/scheduled",
      configureFixture: withScheduledCapabilities,
      resolveRpc,
    });
    try {
      await sendTasks([task(), cleanTask()]);
      // The overview row says how long the streak is, where the last run's status would be.
      await expect
        .element(page.getByTestId(`scheduled-row-${TASK_ID}`))
        .toMatchTextContent("Problems in last 3 runs");
      await expect
        .element(page.getByTestId(`scheduled-row-${CLEAN_TASK_ID}`))
        .toMatchTextContent("Finished");
      // The list's dot names the streak, and All tasks counts the task as needing you.
      await expect
        .element(
          page.getByTestId(`scheduled-list-task-${TASK_ID}`).getByRole("img", {
            name: "Problems in last 3 runs",
          }),
        )
        .toBeVisible();
      await expect
        .element(
          page.getByTestId(`scheduled-list-task-${CLEAN_TASK_ID}`).getByRole("img", {
            name: "Last run: Finished",
          }),
        )
        .toBeVisible();
      await expect.element(page.getByTestId("scheduled-list-all")).toMatchTextContent("1");

      await page.getByTestId(`scheduled-list-task-${TASK_ID}`).click();
      const notice = page.getByTestId("scheduled-task-problems");
      await expect.element(notice).toMatchTextContent("Its last 3 runs reported problems.");
      await expect.element(notice).toMatchTextContent(`Credentials · 3 runs: ${TOKEN_DETAIL}`);
      await expect.element(notice).toMatchTextContent(`Environment · 1 run: ${INSTALL_DETAIL}`);
      // Each run lists what it reported; a clean run lists nothing.
      await expect
        .element(page.getByTestId(`scheduled-run-${NOW_ISO}`))
        .toMatchTextContent("Finished with problems");
      await expect
        .element(page.getByTestId(`scheduled-run-problems-${NOW_ISO}`))
        .toMatchTextContent(`Credentials: ${TOKEN_DETAIL}Environment: ${INSTALL_DETAIL}`);
      expect(
        document.querySelector(`[data-testid="scheduled-run-problems-${EARLIER_ISO}"]`),
      ).toBeNull();

      // Once a run comes back clean the streak and its notice go away.
      const { recentProblems: _cleared, ...cleared } = task({ lastRun: cleanRun() });
      rpcHarness.emitStreamValue(WS_METHODS.scheduledTasksSubscribe, {
        tasks: [cleared as ScheduledTask, cleanTask()],
        requests: [],
        timeZone: "UTC",
      });
      await expect.element(page.getByTestId("scheduled-task-problems")).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });
});
