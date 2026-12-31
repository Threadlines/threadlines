// The "Your turn" thread list, behind its setting.
import type { MessageId, OrchestrationReadModel, ThreadId, TurnId } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { useSavedEnvironmentRuntimeStore } from "../environments/runtime/catalog";
import { updateSettings } from "../hooks/useSettings";

import {
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  DEFAULT_VIEWPORT,
  FLEET_REMOTE_ENVIRONMENT_ID,
  injectRemoteEnvironmentThreads,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  NOW_ISO,
  PHONE_VIEWPORT,
  registerChatViewSuiteHooks,
  saveFleetComputers,
  serverThreadPath,
  setSidebarThreadWork,
  THREAD_ID,
  waitForElement,
  waitForThreadDetailLoaded,
} from "./ChatView.browser-harness";

vi.mock("../lib/gitStatusState", () => ({
  // Read synchronously by the draft seeder to skip a checkout already known
  // to be missing; these suites never exercise a deleted checkout.
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

type SnapshotThread = OrchestrationReadModel["threads"][number];

const FINISHED = "thread-turn-finished" as ThreadId;
const PINNED = "thread-turn-pinned" as ThreadId;
const WORKING = "thread-turn-working" as ThreadId;
const IDLE = "thread-turn-idle" as ThreadId;

const turn = (
  threadId: ThreadId,
  state: "completed" | "running",
): SnapshotThread["latestTurn"] => ({
  turnId: `turn-${threadId}` as TurnId,
  state,
  requestedAt: NOW_ISO,
  startedAt: NOW_ISO,
  completedAt: state === "completed" ? NOW_ISO : null,
  assistantMessageId: null,
});

const UNREAD = "2026-01-01T00:00:00.000Z";
const THREADS: Readonly<Record<string, Partial<SnapshotThread>>> = {
  [FINISHED]: {
    title: "Fix the upload",
    latestTurn: turn(FINISHED, "completed"),
    lastSeenAt: UNREAD,
  },
  [PINNED]: {
    title: "Release notes",
    latestTurn: turn(PINNED, "completed"),
    lastSeenAt: UNREAD,
    pinnedAt: NOW_ISO,
  },
  [WORKING]: { title: "Speed up search", latestTurn: turn(WORKING, "running") },
  [IDLE]: {
    title: "Rename the package",
    linkedPullRequests: [
      { number: 7, url: "https://github.com/acme/shop/pull/7", autoFix: false, autoMerge: null },
    ],
  },
};

/** On a phone the list is in a drawer, closed at first. */
async function openPhoneList() {
  const trigger = await waitForElement(
    () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
    "Unable to find the button that opens the list.",
  );
  trigger.click();
  await expect.element(page.getByTestId("inbox-turn-list")).toBeVisible();
}

async function mountTurnList(viewport = DEFAULT_VIEWPORT, listed = THREADS) {
  const snapshot = Object.keys(listed).reduce(
    (current, id) => addThreadToSnapshot(current, id as ThreadId),
    createSnapshotForTargetUser({
      targetMessageId: "msg-user-your-turn" as MessageId,
      targetText: "your turn",
    }),
  );
  const mounted = await mountChatView({
    viewport,
    snapshot: {
      ...snapshot,
      threads: snapshot.threads.map((thread) => ({
        ...thread,
        ...listed[thread.id],
        session:
          thread.id === WORKING && thread.session
            ? {
                ...thread.session,
                status: "running" as const,
                activeTurnId: `turn-${WORKING}` as TurnId,
              }
            : thread.session,
      })),
    },
  });
  updateSettings({ enableYourTurnSidebar: true });
  if (viewport === PHONE_VIEWPORT) await openPhoneList();
  await expect.element(page.getByTestId("inbox-turn-list")).toBeVisible();
  return mounted;
}

/** The headers and rows in drawn order: "yours", "thread-turn-pinned". */
const drawn = () =>
  Array.from(
    document.querySelectorAll<HTMLElement>(
      '[data-testid="inbox-turn-list"] :is([data-testid="inbox-turn-yours"], [data-testid="inbox-turn-working"], [data-testid="inbox-turn-idle"], [data-testid^="thread-row-"])',
    ),
  ).map((element) => element.dataset.testid!.replace(/^(inbox-turn-|thread-row-)/, ""));

const minutesAgo = (minutes: number) =>
  new Date(Date.parse(NOW_ISO) - minutes * 60_000).toISOString();

/**
 * Idle threads besides the open one: a pin, then five from the latest to the
 * oldest. Each test names its own, since the list remembers which threads were
 * opened for as long as the page lives.
 */
function idleThreads(name: string) {
  const pinned = `thread-${name}-pinned` as ThreadId;
  const quiet = [1, 2, 3, 4, 5].map((index) => `thread-${name}-${index}` as ThreadId);
  const threads: typeof THREADS = {
    [pinned]: { title: "Pinned", createdAt: minutesAgo(90), pinnedAt: NOW_ISO },
    ...Object.fromEntries(
      quiet.map((id, index) => [id, { title: id, createdAt: minutesAgo(index + 1) }]),
    ),
  };
  return { pinned, quiet: quiet as [ThreadId, ThreadId, ThreadId, ThreadId, ThreadId], threads };
}

const drawnIdle = () => drawn().slice(drawn().indexOf("idle") + 1);

describe("the Your turn thread list", () => {
  registerChatViewSuiteHooks();

  it("moves a row in a custom order past the next one drawn, not past a folded one", async () => {
    const { pinned, quiet, threads } = idleThreads("order");
    const [first, second, third, fourth, fifth] = quiet;
    const mounted = await mountTurnList(DEFAULT_VIEWPORT, threads);
    const keyOf = (threadId: ThreadId) => `${LOCAL_ENVIRONMENT_ID}:${threadId}`;
    try {
      const saved = [second, third, fourth, first, fifth, THREAD_ID, pinned];
      updateSettings({ inboxSort: "custom", inboxCustomOrder: saved.map(keyOf) });
      await vi.waitFor(() => expect(drawnIdle()).toEqual([pinned, second, first, THREAD_ID]));

      await page.getByTestId(`thread-row-${second}`).click({ button: "right" });
      await page.getByRole("button", { name: "Move down" }).click();
      await vi.waitFor(() => expect(drawnIdle()).toEqual([pinned, first, second, THREAD_ID]));

      // Folded, the section draws the open thread alone, with nowhere to go.
      await page.getByTestId("inbox-turn-idle").click();
      await vi.waitFor(() => expect(drawnIdle()).toEqual([THREAD_ID]));
      await page.getByTestId(`thread-row-${THREAD_ID}`).click({ button: "right" });
      await expect.element(page.getByRole("button", { name: "Move up" })).toBeDisabled();
      await userEvent.keyboard("{Escape}");
    } finally {
      await mounted.cleanup();
    }
  });

  it("sorts threads into Your turn, Working and Idle, and moves one that starts to wait", async () => {
    const mounted = await mountTurnList();
    try {
      await vi.waitFor(() =>
        expect(drawn()).toEqual([
          "yours",
          PINNED,
          FINISHED,
          "working",
          WORKING,
          "idle",
          expect.any(String),
          expect.any(String),
        ]),
      );
      expect(drawn().slice(-2).toSorted()).toEqual([THREAD_ID, IDLE].toSorted());
      await expect.element(page.getByTestId("inbox-turn-yours")).toHaveTextContent("Your turn2");

      // A row that waits or works says so, and where.
      await expect
        .element(page.getByTestId(`thread-reason-${FINISHED}`))
        .toHaveTextContent("Finished");
      await expect
        .element(page.getByTestId(`thread-detail-${FINISHED}`))
        .toHaveTextContent("FinishedProject");
      await expect
        .element(page.getByTestId(`thread-detail-${WORKING}`))
        .toHaveTextContent("WorkingProject");

      // The working thread's details load in the background and rewrite its
      // row from the server's copy, so the change goes in after them.
      await waitForThreadDetailLoaded(WORKING);
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, WORKING, "needs-you");
      await vi.waitFor(() =>
        expect(drawn().slice(0, 4)).toEqual(["yours", PINNED, WORKING, FINISHED]),
      );
      await expect
        .element(page.getByTestId(`thread-reason-${WORKING}`))
        .toHaveTextContent("Approval");
      expect(drawn()).not.toContain("working");
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a finished thread in Your turn while it is open, then moves it to Idle", async () => {
    const mounted = await mountTurnList();
    try {
      await page.getByTestId(`thread-row-${FINISHED}`).click();
      await vi.waitFor(() =>
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(FINISHED)),
      );
      await userEvent.hover(document.documentElement, { position: { x: 900, y: 10 }, force: true });
      await waitForThreadDetailLoaded(FINISHED);
      expect(drawn().slice(0, 3)).toEqual(["yours", PINNED, FINISHED]);

      await page.getByTestId(`thread-row-${IDLE}`).click();
      await userEvent.hover(document.documentElement, { position: { x: 900, y: 10 }, force: true });
      await vi.waitFor(() => {
        expect(drawn().indexOf(FINISHED)).toBeGreaterThan(drawn().indexOf("idle"));
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("takes a computer's idle threads out of the list while it is offline", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const quiet = "thread-lost-idle" as ThreadId;
    const asks = "thread-lost-asks" as ThreadId;
    const mounted = await mountTurnList(DEFAULT_VIEWPORT, {});
    try {
      await saveFleetComputers([
        { environmentId, label: "Windows PC", os: "windows", state: "connected" },
      ]);
      injectRemoteEnvironmentThreads(environmentId, [
        { id: quiet, title: "Tidy the notes" },
        { id: asks, title: "Sign the installer" },
      ]);
      setSidebarThreadWork(environmentId, asks, "needs-you");
      const everything = ["yours", asks, "idle", THREAD_ID, quiet].toSorted();
      await vi.waitFor(() => expect(drawn().toSorted()).toEqual(everything));

      const runtime = useSavedEnvironmentRuntimeStore.getState();
      runtime.patch(environmentId, { connectionState: "disconnected" });
      // After the moment's grace a dropped connection gets.
      await vi.waitFor(() => expect(drawn()).toEqual(["yours", asks, "idle", THREAD_ID]), {
        timeout: 9_000,
        interval: 50,
      });
      await expect.element(page.getByTestId("inbox-turn-idle")).toHaveTextContent("Idle1");

      // Picking the computer still lists them.
      await page.getByTestId("inbox-view-trigger").click();
      await page.getByTestId(`inbox-machine-scope-${environmentId}`).click();
      await vi.waitFor(() => expect(drawn()).toEqual(["yours", asks, "idle", quiet]));
      await page.getByTestId("inbox-view-trigger").click();
      await page.getByTestId("inbox-machine-scope-all").click();
      await vi.waitFor(() => expect(drawn()).toEqual(["yours", asks, "idle", THREAD_ID]));

      runtime.patch(environmentId, { connectionState: "connected" });
      await vi.waitFor(() => expect(drawn().toSorted()).toEqual(everything));
    } finally {
      await mounted.cleanup();
    }
  });

  it("remembers it on a phone, where opening a thread closes the list", async () => {
    const mounted = await mountTurnList(PHONE_VIEWPORT);
    try {
      await page.getByTestId(`thread-row-${FINISHED}`).click();
      await vi.waitFor(() =>
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(FINISHED)),
      );
      await expect.element(page.getByTestId("inbox-turn-list")).not.toBeInTheDocument();
      await waitForThreadDetailLoaded(FINISHED);
      await openPhoneList();
      expect(drawn().slice(0, 3)).toEqual(["yours", PINNED, FINISHED]);
    } finally {
      await mounted.cleanup();
    }
  });
});
