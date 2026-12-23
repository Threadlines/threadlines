// The "Your turn" thread list: the experimental sidebar, behind its setting.
import type { MessageId, OrchestrationReadModel, ThreadId, TurnId } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { useCommandPaletteStore } from "../commandPaletteStore";
import { updateSettings } from "../hooks/useSettings";
import { useStore } from "../store";

import {
  addThreadToSnapshot,
  createSnapshotForTargetUser,
  DEFAULT_VIEWPORT,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  NOW_ISO,
  PHONE_VIEWPORT,
  registerChatViewSuiteHooks,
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

const heightOf = (threadId: ThreadId) =>
  document
    .querySelector<HTMLElement>(`[data-testid="thread-row-${threadId}"]`)!
    .getBoundingClientRect().height;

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
/** The user writes to these from another device. */
function writeElsewhere(threadIds: readonly ThreadId[]) {
  useStore.setState((state) => {
    const environment = state.environmentStateById[LOCAL_ENVIRONMENT_ID]!;
    const summaries = { ...environment.sidebarThreadSummaryById };
    for (const id of threadIds) {
      summaries[id] = { ...summaries[id]!, latestUserMessageAt: new Date().toISOString() };
    }
    return {
      environmentStateById: {
        ...state.environmentStateById,
        [LOCAL_ENVIRONMENT_ID]: { ...environment, sidebarThreadSummaryById: summaries },
      },
    };
  });
}

const drawnIdle = () => drawn().slice(drawn().indexOf("idle") + 1);

describe("the Your turn thread list", () => {
  registerChatViewSuiteHooks();

  it("keeps Idle to the pins and the latest three, with the rest one click away", async () => {
    const { pinned, quiet, threads } = idleThreads("fold");
    const [latest, second, third, fourth, oldest] = quiet;
    const mounted = await mountTurnList(DEFAULT_VIEWPORT, threads);
    const fold = page.getByTestId("inbox-idle-fold");
    try {
      // The thread open in the chat is one of the three.
      await vi.waitFor(() =>
        expect(drawnIdle().toSorted()).toEqual([pinned, THREAD_ID, latest, second].toSorted()),
      );
      await expect.element(page.getByTestId("inbox-turn-idle")).toHaveTextContent("Idle7");
      await expect.element(fold).toHaveTextContent("Show 3 more…");

      await fold.click();
      await vi.waitFor(() => expect(drawnIdle()).toHaveLength(7));
      await expect.element(fold).toHaveTextContent("Show fewer");

      // Opened from there, the oldest one stays when the list is short again.
      await page.getByTestId(`thread-row-${oldest}`).click();
      await vi.waitFor(() =>
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(oldest)),
      );
      const openedAt = Date.now();
      // What happens elsewhere while it is being read doesn't push it out.
      await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(openedAt));
      writeElsewhere([third, fourth]);
      await page.getByTestId(`thread-row-${latest}`).click();
      await vi.waitFor(() =>
        expect(mounted.router.state.location.pathname).toBe(serverThreadPath(latest)),
      );
      await fold.click();
      await userEvent.hover(document.documentElement, { position: { x: 900, y: 10 }, force: true });
      await vi.waitFor(() => expect(drawnIdle()).toHaveLength(4));
      expect(drawnIdle()).toEqual(expect.arrayContaining([pinned, latest, oldest]));

      await page.getByTestId("inbox-turn-idle").click();
      await expect.element(fold).not.toBeInTheDocument();
      await page.getByTestId("inbox-turn-idle").click();

      // What it shows is its own: the inbox comes back as it was.
      await fold.click();
      updateSettings({ enableYourTurnSidebar: false });
      await expect.element(page.getByTestId("inbox-thread-list")).toBeVisible();
      await expect.element(page.getByTestId("inbox-live-show-fewer")).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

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

      // A row that waits or works says so, and where; an idle one takes one line.
      await expect
        .element(page.getByTestId(`thread-reason-${FINISHED}`))
        .toHaveTextContent("Finished");
      await expect
        .element(page.getByTestId(`thread-detail-${FINISHED}`))
        .toHaveTextContent("FinishedProject");
      await expect
        .element(page.getByTestId(`thread-detail-${WORKING}`))
        .toHaveTextContent("WorkingProject");
      expect(heightOf(FINISHED)).toBeGreaterThan(40);
      expect(heightOf(WORKING)).toBeGreaterThan(40);
      expect(heightOf(IDLE)).toBeLessThan(32);

      // On one line the Wrap up button floats in beside the pull request's icon, not over it.
      // The icon is drawn a moment after its row.
      const pullRequest = await waitForElement(
        () => document.querySelector(`[data-testid="thread-row-${IDLE}"] [aria-label*="#7"]`),
        "Unable to find the pull request's icon on the idle row.",
      );
      await page.getByTestId(`thread-row-${IDLE}`).hover();
      const wrapUp = document
        .querySelector(`[data-testid="thread-done-${IDLE}"]`)!
        .getBoundingClientRect();
      expect(wrapUp.right).toBeLessThanOrEqual(pullRequest.getBoundingClientRect().left);
      await userEvent.hover(document.documentElement, { position: { x: 900, y: 10 }, force: true });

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

  it("folds a section under its count, keeps the search field, and leaves out Group with one computer", async () => {
    const mounted = await mountTurnList();
    try {
      await page.getByTestId("inbox-turn-yours").click();
      await vi.waitFor(() => expect(drawn().slice(0, 2)).toEqual(["yours", "working"]));
      await expect.element(page.getByTestId("inbox-turn-yours")).toHaveTextContent("Your turn2");

      await page.getByTestId("inbox-view-trigger").click();
      await expect.element(page.getByText("Sort", { exact: true })).toBeVisible();
      await expect.element(page.getByText("Group", { exact: true })).not.toBeInTheDocument();
      await userEvent.keyboard("{Escape}");

      const search = page.getByTestId("command-palette-trigger");
      await expect.element(search).toMatchTextContent("Search");
      await search.click();
      await vi.waitFor(() => expect(useCommandPaletteStore.getState().open).toBe(true));
    } finally {
      await mounted.cleanup();
    }
  });
});
