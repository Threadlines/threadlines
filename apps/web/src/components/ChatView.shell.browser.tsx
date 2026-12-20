import {
  type DeviceServiceState,
  EventId,
  GENERAL_CHATS_PROJECT_ID,
  ORCHESTRATION_WS_METHODS,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type ScheduledTaskId,
  TERMINALS_PAGE_THREAD_ID,
  type ThreadId,
  TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { scopeThreadRef } from "@threadlines/client-runtime";
import * as Effect from "effect/Effect";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_CLIENT_SETTINGS } from "@threadlines/contracts/settings";

import { CLIENT_SETTINGS_STORAGE_KEY } from "../clientPersistenceStorage";
import { useComposerDraftStore } from "../composerDraftStore";
import { isMacPlatform } from "../lib/utils";
import { useOptimisticThreadMessagesStore } from "../optimisticThreadMessages";
import { useTerminalStateStore } from "../terminalStateStore";
import { useUiStateStore } from "../uiStateStore";
import { nextFrames, readAfterEachPaint } from "../lib/frameProbe.browser-harness";
import { readMainAreaBounds } from "../mainAreaLayout";
import { useTitleBarLayoutStore } from "./sidebar/titleBarSlot";

import {
  THREAD_ID,
  THREAD_TITLE,
  PROJECT_ID,
  SECOND_PROJECT_ID,
  LOCAL_ENVIRONMENT_ID,
  THREAD_REF,
  PROJECT_LOGICAL_KEY,
  NOW_ISO,
  BASE_TIME_MS,
  fixture,
  rpcHarness,
  wsRequests,
  sendShellThreadUpsert,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  COMPACT_FOOTER_VIEWPORT,
  PHONE_VIEWPORT,
  touchSwipe,
  createUserMessage,
  createAssistantMessage,
  createSnapshotForTargetUser,
  createSnapshotWithSecondaryProject,
  addThreadToSnapshot,
  serverThreadPath,
  setSidebarThreadWork,
  PULL_REQUEST_NUMBER,
  PULL_REQUEST_REPOSITORY,
  PULL_REQUEST_HEAD_BRANCH,
  PULL_REQUEST_URL,
  withPullRequestFixture,
  resolvePullRequestRpc,
  toShellSnapshot,
  waitForLayout,
  waitForElement,
  waitForURL,
  waitForComposerEditor,
  pressComposerKey,
  waitForComposerText,
  findButtonByText,
  findButtonContainingText,
  waitForServerConfigToApply,
  mountChatView,
  registerChatViewSuiteHooks,
  setPrimaryDeviceState,
  setSuppressInitialShellSnapshot,
  withPrimaryCapabilities,
} from "./ChatView.browser-harness";
import { dockDeviceFloat, floatDevice } from "./device/deviceViewStore";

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

const SIDEBAR_TOGGLE_KEYBINDING = {
  command: "sidebar.toggle",
  shortcut: {
    key: "b",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: true,
  },
  whenAst: { type: "not", node: { type: "identifier", name: "terminalFocus" } },
} as const;

describe("ChatView (full app): app shell", () => {
  registerChatViewSuiteHooks();

  it("keeps an optimistic follow-up after acknowledged history despite an earlier timestamp", async () => {
    const initial = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("original"),
      targetText: "Original request",
    });
    const snapshot = {
      ...initial,
      threads: initial.threads.map((thread) => ({
        ...thread,
        messages: [
          {
            ...createUserMessage({
              id: MessageId.make("original"),
              text: "Original request",
              offsetSeconds: 0,
            }),
            eventSequence: 10,
          },
          {
            ...createAssistantMessage({
              id: MessageId.make("answer"),
              text: "Original answer",
              offsetSeconds: 1,
            }),
            eventSequence: 11,
          },
        ],
      })),
    };
    const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot });
    try {
      useOptimisticThreadMessagesStore.getState().addMessage(THREAD_REF, {
        id: MessageId.make("pending-clock-follow-up"),
        role: "user",
        text: "Follow-up while clock is behind",
        createdAt: new Date(BASE_TIME_MS - 60_000).toISOString(),
        streaming: false,
      });
      await expect
        .element(page.getByText("Follow-up while clock is behind", { exact: true }))
        .toBeVisible();
      const answer = page.getByText("Original answer", { exact: true }).element();
      const followUp = page.getByText("Follow-up while clock is behind", { exact: true }).element();
      expect(
        answer.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: 12,
          eventId: EventId.make("clock-follow-up-accepted"),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: NOW_ISO,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent",
          payload: {
            threadId: THREAD_ID,
            messageId: MessageId.make("pending-clock-follow-up"),
            role: "user",
            text: "Acknowledged follow-up",
            turnId: null,
            streaming: false,
            createdAt: new Date(BASE_TIME_MS - 60_000).toISOString(),
            updatedAt: NOW_ISO,
          },
        } satisfies OrchestrationEvent,
      });
      await expect.element(page.getByText("Acknowledged follow-up", { exact: true })).toBeVisible();
      const acknowledged = page.getByText("Acknowledged follow-up", { exact: true }).element();
      expect(
        answer.compareDocumentPosition(acknowledged) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      await expect
        .element(page.getByText("Follow-up while clock is behind", { exact: true }))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows neutral sidebar row shapes until the first workspace snapshot arrives", async () => {
    setSuppressInitialShellSnapshot(true);
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-sidebar-loading" as MessageId,
      targetText: "sidebar loading skeleton",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      initialPath: "/",
      waitForBootstrap: false,
    });

    try {
      const loadingState = page.getByRole("status", { name: "Loading projects and threads" });
      await expect.element(loadingState).toBeVisible();

      const loadingElement = document.querySelector<HTMLElement>(
        '[data-testid="sidebar-loading-skeleton"]',
      );
      expect(loadingElement).not.toBeNull();
      expect(loadingElement?.querySelector("button, a, [role='button']")).toBeNull();
      expect(loadingElement?.textContent?.trim()).toBe("");
      expect(
        loadingElement?.querySelector('[data-testid="sidebar-loading-live-rows"]')?.children.length,
      ).toBeGreaterThan(0);
      expect(
        loadingElement?.querySelector('[data-testid="sidebar-loading-wrapped-rows"]')?.children
          .length,
      ).toBeGreaterThan(0);

      setSuppressInitialShellSnapshot(false);
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
        kind: "snapshot",
        snapshot: toShellSnapshot(snapshot),
      });

      await expect.element(loadingState).not.toBeInTheDocument();
      await expect.element(page.getByTestId("inbox-thread-list")).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens setup from a thread without the error screen showing in between", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-open-setup" as MessageId,
        targetText: "open setup",
      }),
    });

    try {
      // The error screen lasted a frame at most, so look for it ever being
      // added to the page rather than for it being there at some later moment.
      let errorScreenShown = false;
      const noteErrorScreen = (records: MutationRecord[]) => {
        errorScreenShown ||= records.some((record) =>
          Array.from(record.addedNodes).some((node) =>
            node.textContent?.includes("Something went wrong."),
          ),
        );
      };
      const observer = new MutationObserver(noteErrorScreen);
      observer.observe(document.body, { childList: true, subtree: true });

      await mounted.router.navigate({ to: "/setup" });
      await waitForElement(
        () =>
          Array.from(document.querySelectorAll("h1")).find(
            (heading) => heading.textContent === "Which agents do you use?",
          ) ?? null,
        "Unable to find the setup screen.",
      );
      noteErrorScreen(observer.takeRecords());
      observer.disconnect();

      expect(errorScreenShown).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the sidebar around the not-found page for an unknown address under setup", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-setup-not-found" as MessageId,
        targetText: "setup not found",
      }),
      initialPath: "/setup/unknown/address",
    });

    try {
      await waitForElement(
        () =>
          Array.from(document.querySelectorAll("p")).find(
            (paragraph) => paragraph.textContent === "Not Found",
          ) ?? null,
        "Unable to find the not-found page.",
      );
      expect(document.querySelector('[data-slot="sidebar-wrapper"]')).not.toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("goes to Usage from the rail, sliding the selection there, and Threads brings back the thread it left", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-rail-usage" as MessageId,
        targetText: "rail usage",
      }),
    });

    try {
      // The rail's one selection fill slides to whichever button is chosen.
      const selectionSitsOn = (testId: string) =>
        expect
          .poll(() => {
            const fill = document
              .querySelector('[data-testid="rail-selection"]')
              ?.getBoundingClientRect();
            const target = document
              .querySelector(`[data-testid="${testId}"]`)
              ?.getBoundingClientRect();
            return fill && target ? Math.round(Math.abs(fill.top - target.top)) : null;
          })
          .toBe(0);
      const initialPathname = mounted.router.state.location.pathname;
      await expect
        .element(page.getByTestId("rail-threads"))
        .toHaveAttribute("aria-current", "page");
      await selectionSitsOn("rail-threads");
      await page.getByTestId("rail-usage").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/usage",
        "Expected the Usage route.",
      );
      await expect.element(page.getByTestId("rail-usage")).toHaveAttribute("aria-current", "page");
      await selectionSitsOn("rail-usage");

      await page.getByTestId("rail-threads").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === initialPathname,
        "Threads should return to the thread that was open.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  /** A reply linking from the first project to the second project's release checklist. */
  function mountThreadLink(href: string, viewport = DEFAULT_VIEWPORT) {
    const base = createSnapshotWithSecondaryProject();
    const message = createAssistantMessage({
      id: MessageId.make("msg-thread-link"),
      text: `See [the checklist](${href}).`,
      offsetSeconds: 1,
    });
    return mountChatView({
      viewport,
      snapshot: {
        ...base,
        threads: [{ ...base.threads[0]!, messages: [message] }, ...base.threads.slice(1)],
      },
    });
  }

  const checklistPath = `/${LOCAL_ENVIRONMENT_ID}/thread-secondary-project`;
  it.each([
    { viewport: DEFAULT_VIEWPORT, origin: "https://nightly.app.threadlines.dev" },
    { viewport: PHONE_VIEWPORT, origin: "https://app.threadlines.dev" },
  ])(
    "opens a chat link to another project's thread in place on $viewport.name",
    async ({ viewport, origin }) => {
      const href = origin + checklistPath;
      const mounted = await mountThreadLink(href, viewport);
      // Catch an unhandled click after React so the test never opens the hosted app.
      const preventExternal = (event: Event) => event.preventDefault();
      window.addEventListener("click", preventExternal);
      try {
        const link = page.getByRole("link", { name: "the checklist" });
        await expect.element(link).toHaveAttribute("href", href);
        await link.click();
        await expect
          .element(page.getByRole("heading", { name: "Release checklist" }))
          .toBeVisible();
        expect(mounted.router.state.location.pathname).toBe(checklistPath);
      } finally {
        window.removeEventListener("click", preventExternal);
        await mounted.cleanup();
      }
    },
  );

  it.each([
    { name: "a modified click", path: checklistPath, ctrlKey: true },
    { name: "an unknown computer", path: "/other/thread-secondary-project", ctrlKey: false },
    { name: "a missing thread", path: `/${LOCAL_ENVIRONMENT_ID}/missing`, ctrlKey: false },
    { name: "an archived thread", path: `${checklistPath}-archived`, ctrlKey: false },
    { name: "the current thread", path: serverThreadPath(THREAD_ID), ctrlKey: false },
  ])("leaves a chat link to the browser for $name", async ({ path, ctrlKey }) => {
    const mounted = await mountThreadLink(`https://app.threadlines.dev${path}`);
    const navigate = vi.spyOn(mounted.router, "navigate");
    const follow = vi.fn((event: Event) => {
      const unclaimed = !event.defaultPrevented;
      event.preventDefault();
      return unclaimed;
    });
    window.addEventListener("click", follow);
    try {
      const link = page.getByRole("link", { name: "the checklist" });
      await expect.element(link).toBeVisible();
      link
        .element()
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey }));
      expect(follow).toHaveReturnedWith(true);
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      navigate.mockRestore();
      window.removeEventListener("click", follow);
      await mounted.cleanup();
    }
  });

  it("brings Threads back to the last thread in a project, never to a general chat opened since", async () => {
    const chatId = "thread-general-chat-visited" as ThreadId;
    const base = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-visited-chat" as MessageId,
        targetText: "visited chat",
      }),
      chatId,
    );
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            id: GENERAL_CHATS_PROJECT_ID,
            kind: "general-chat" as const,
            title: "General Chats",
            workspaceRoot: "/repo/general-chats",
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        threads: base.threads.map((thread) =>
          thread.id === chatId
            ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Test hello" }
            : thread,
        ),
      },
    });

    try {
      const projectThreadPath = mounted.router.state.location.pathname;
      // While the page changes, the address is the chat's a moment before
      // the open thread is: that moment must not count as a Threads view.
      await mounted.router.navigate({ href: `/${LOCAL_ENVIRONMENT_ID}/${chatId}` });
      await expect.element(page.getByTestId("rail-chats")).toHaveAttribute("aria-current", "page");

      await page.getByTestId("rail-usage").click();
      await waitForURL(mounted.router, (pathname) => pathname === "/usage", "Usage should open.");
      await page.getByTestId("rail-threads").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === projectThreadPath,
        "Threads should return to the last thread in a project, not the chat.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("hides the thread list inside the panel, moving no button, and keeps what needs you on the rail", async () => {
    const askingThreadId = "thread-rail-asking" as ThreadId;
    const workingThreadId = "thread-rail-working" as ThreadId;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        addThreadToSnapshot(
          createSnapshotForTargetUser({
            targetMessageId: "msg-user-rail-hide" as MessageId,
            targetText: "rail hide",
          }),
          askingThreadId,
        ),
        workingThreadId,
      ),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [SIDEBAR_TOGGLE_KEYBINDING],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, askingThreadId, "needs-you");
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingThreadId, "working");
      const threadsButton = page.getByTestId("rail-threads");
      await expect
        .element(threadsButton.getByTestId("rail-needs-you-badge"))
        .toMatchTextContent("1");
      // The working count stays on the rail even while the list is open.
      await expect.element(page.getByTestId("rail-threads-working")).toMatchTextContent("1");
      // The selection covers both the icon and its working count.
      await vi.waitFor(() => {
        const button = document
          .querySelector('[data-testid="rail-threads"]')!
          .getBoundingClientRect();
        const fill = document.querySelector('[data-testid="rail-selection"]')!;
        expect(button.height).toBeGreaterThan(34);
        expect(fill.getBoundingClientRect().height).toBe(button.height);
      });
      const panel = document.querySelector('[data-testid="app-panel"]')!;
      const list = document.querySelector('[data-slot="sidebar-container"]')!;
      // The list opens the work panel, just inside its hairline edge.
      expect(
        Math.abs(list.getBoundingClientRect().left - panel.getBoundingClientRect().left),
      ).toBeLessThanOrEqual(1);
      const frameButtons = [
        "titlebar-sidebar-toggle",
        "new-thread-button",
        "rail-threads",
        "rail-chats",
      ];
      const placeOf = (testId: string) => {
        const rect = document.querySelector(`[data-testid="${testId}"]`)!.getBoundingClientRect();
        return { left: rect.left, top: rect.top };
      };
      const placesBefore = frameButtons.map(placeOf);

      await page.getByTestId("titlebar-sidebar-toggle").click();
      await vi.waitFor(() => {
        expect(useUiStateStore.getState().sidebarListOpen).toBe(false);
        expect(
          document
            .querySelector('[data-slot="sidebar-wrapper"]')
            ?.getAttribute("data-sidebar-state"),
        ).toBe("collapsed");
      });
      await expect.element(page.getByTestId("rail-threads-working")).toMatchTextContent("1");
      // Hiding the list moves no button in the frame; only the page's edge moves.
      expect(frameButtons.map(placeOf)).toEqual(placesBefore);
      await vi.waitFor(() => {
        const thread = document.querySelector('[data-slot="sidebar-inset"]')!;
        expect(
          Math.abs(thread.getBoundingClientRect().left - panel.getBoundingClientRect().left),
        ).toBeLessThanOrEqual(1);
      });

      // Mod+B brings the list back without hiding the working count or shifting the rail.
      const useMetaForMod = isMacPlatform(navigator.platform);
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "b",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );
      await vi.waitFor(() => {
        expect(useUiStateStore.getState().sidebarListOpen).toBe(true);
      });
      await expect.element(page.getByTestId("rail-threads-working")).toMatchTextContent("1");
      expect(frameButtons.map(placeOf)).toEqual(placesBefore);

      // Another page's list says nothing of the threads, so the rail does.
      await mounted.router.navigate({ to: "/chats" });
      await expect.element(page.getByTestId("chats-view-new-chat")).toBeVisible();
      expect(useUiStateStore.getState().sidebarListOpen).toBe(true);
      await expect.element(page.getByTestId("rail-threads-working")).toMatchTextContent("1");

      // Usage has no list: it takes the panel, and the toggle stays, disabled,
      // with the user's choice kept for the pages that have one.
      await mounted.router.navigate({ to: "/usage" });
      await vi.waitFor(() => {
        expect(
          document
            .querySelector('[data-slot="sidebar-wrapper"]')
            ?.getAttribute("data-sidebar-state"),
        ).toBe("collapsed");
      });
      await expect
        .element(page.getByTestId("titlebar-sidebar-toggle"))
        .toHaveAttribute("aria-disabled", "true");
      document.querySelector<HTMLElement>('[data-testid="titlebar-sidebar-toggle"]')!.click();
      expect(useUiStateStore.getState().sidebarListOpen).toBe(true);
      await mounted.router.navigate({ href: serverThreadPath(THREAD_ID) });
      await vi.waitFor(() => {
        expect(
          document
            .querySelector('[data-slot="sidebar-wrapper"]')
            ?.getAttribute("data-sidebar-state"),
        ).toBe("expanded");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("hides and shows the list from the rail button of the page on screen, and a double-click that opens a page leaves it showing", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-rail-reclick" as MessageId,
        targetText: "rail reclick",
      }),
    });
    const listOpen = (open: boolean) =>
      vi.waitFor(() => {
        expect(useUiStateStore.getState().sidebarListOpen).toBe(open);
        expect(
          document
            .querySelector('[data-slot="sidebar-wrapper"]')
            ?.getAttribute("data-sidebar-state"),
        ).toBe(open ? "expanded" : "collapsed");
      });
    // A click as the n-th of a run of quick clicks, the way a double-click lands.
    const clickRail = (testId: string, detail: number) =>
      document
        .querySelector(`[data-testid="${testId}"]`)!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));

    try {
      await expect
        .element(page.getByTestId("rail-threads"))
        .toHaveAttribute("aria-expanded", "true");
      await page.getByTestId("rail-threads").click();
      await listOpen(false);
      await expect
        .element(page.getByTestId("rail-threads"))
        .toHaveAttribute("aria-expanded", "false");
      await page.getByTestId("rail-threads").click();
      await listOpen(true);

      clickRail("rail-chats", 1);
      await waitForURL(mounted.router, (pathname) => pathname === "/chats", "Chats should open.");
      await expect.element(page.getByTestId("rail-chats")).toHaveAttribute("aria-current", "page");
      clickRail("rail-chats", 2);
      expect(useUiStateStore.getState().sidebarListOpen).toBe(true);

      // A click of its own, on the page now open, hides the list.
      clickRail("rail-chats", 1);
      await listOpen(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens terminals in two projects side by side and leaves them running while browsing", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("terminals-page"),
      targetText: "Start the web and API servers.",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            ...base.projects[0]!,
            id: SECOND_PROJECT_ID,
            title: "Backend",
            workspaceRoot: "/repo/backend",
          },
        ],
      },
    });
    const opened = () =>
      wsRequests.filter(
        (request) =>
          request._tag === WS_METHODS.terminalOpen && request.threadId === TERMINALS_PAGE_THREAD_ID,
      );
    const panes = () => document.querySelectorAll(".thread-terminal-drawer .xterm").length;

    try {
      await page.getByTestId("rail-terminals").click();
      await waitForURL(mounted.router, (pathname) => pathname === "/terminals", "Terminals.");
      // Visiting starts no shell; the first tab is asked for.
      expect(opened()).toEqual([]);
      await page.getByRole("button", { name: "New terminal", exact: true }).click();
      // A tab opens once its stream is ready, which takes a moment under load.
      await vi.waitFor(
        () => expect(opened()).toEqual([expect.objectContaining({ cwd: "/repo/project" })]),
        { timeout: 5000 },
      );
      await page.getByRole("button", { name: /^Project for new terminals/ }).click();
      await page.getByRole("menuitem", { name: /Backend/ }).click();
      await page.getByRole("button", { name: /^Split terminal/ }).click();
      await vi.waitFor(
        () => {
          expect(opened()).toContainEqual(expect.objectContaining({ cwd: "/repo/backend" }));
          expect(panes()).toBe(2);
        },
        { timeout: 5000 },
      );
      // Each tab names its folder.
      await expect
        .element(page.getByRole("tab", { name: /^Backend\s+Terminal 2/ }))
        .toBeInTheDocument();

      await page.getByTestId("rail-threads").click();
      await waitForURL(mounted.router, (pathname) => pathname !== "/terminals", "Threads.");
      await page.getByTestId("rail-terminals").click();
      await vi.waitFor(() => expect(panes()).toBe(2), { timeout: 5000 });
      expect(wsRequests.some((request) => request._tag === WS_METHODS.terminalClose)).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("killing the Terminals page's last tab leaves it empty, without a new shell", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("terminals-page-kill"),
        targetText: "One terminal.",
      }),
    });
    const pageRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, TERMINALS_PAGE_THREAD_ID as ThreadId);
    const opened = () =>
      wsRequests.filter(
        (request) =>
          request._tag === WS_METHODS.terminalOpen && request.threadId === TERMINALS_PAGE_THREAD_ID,
      );

    try {
      await page.getByTestId("rail-terminals").click();
      await page.getByRole("button", { name: "New terminal", exact: true }).click();
      await vi.waitFor(() => expect(opened()).toHaveLength(1), { timeout: 5000 });
      const terminalId = String(opened()[0]!.terminalId);
      // The server lists the tab, and still does for a moment after the kill.
      useTerminalStateStore.getState().applyTerminalTabs(pageRef, [
        {
          terminalId,
          number: 1,
          cwd: "/repo/project",
          status: "running",
          exitCode: null,
          exitSignal: null,
          createdAt: NOW_ISO,
        },
      ]);
      await page.getByRole("button", { name: /^Kill .*Terminal 1/ }).click();
      await expect
        .element(page.getByRole("button", { name: "New terminal", exact: true }))
        .toBeInTheDocument();
      await vi.waitFor(() =>
        expect(wsRequests.some((request) => request._tag === WS_METHODS.terminalClose)).toBe(true),
      );
      expect(opened()).toHaveLength(1);
    } finally {
      await mounted.cleanup();
    }
  });

  /** Opens the Terminals page's first tab and has the server list it; its id. */
  async function openListedTerminalsPageTab(): Promise<string> {
    const opened = () =>
      wsRequests.filter(
        (request) =>
          request._tag === WS_METHODS.terminalOpen && request.threadId === TERMINALS_PAGE_THREAD_ID,
      );
    await page.getByTestId("rail-terminals").click();
    await page.getByRole("button", { name: "New terminal", exact: true }).click();
    await vi.waitFor(() => expect(opened().length).toBeGreaterThan(0), { timeout: 5000 });
    const terminalId = String(opened()[0]!.terminalId);
    useTerminalStateStore
      .getState()
      .applyTerminalTabs(
        scopeThreadRef(LOCAL_ENVIRONMENT_ID, TERMINALS_PAGE_THREAD_ID as ThreadId),
        [
          {
            terminalId,
            number: 1,
            cwd: "/repo/project",
            status: "running",
            exitCode: null,
            exitSignal: null,
            createdAt: NOW_ISO,
          },
        ],
      );
    return terminalId;
  }

  it("keeps a tab whose kill failed, and says so: its shell still runs", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("terminals-page-kill-fails"),
        targetText: "A kill that fails.",
      }),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.terminalClose || body._tag === WS_METHODS.terminalWrite
          ? // The harness answers a failed RPC with a plain Error, as the socket does.
            // @effect-diagnostics-next-line globalErrorInEffectFailure:off
            Effect.fail(new Error("The server refused."))
          : undefined,
    });

    try {
      await openListedTerminalsPageTab();
      await page.getByRole("button", { name: /^Kill .*Terminal 1/ }).click();
      await expect.element(page.getByText("Couldn't kill the terminal")).toBeInTheDocument();
      await expect.element(page.getByRole("tab", { name: /Terminal 1/ })).toBeInTheDocument();
      // Nothing typed "exit" into whatever runs in the shell.
      expect(wsRequests.some((request) => request._tag === WS_METHODS.terminalWrite)).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("drops a Restart question once its tab is killed on another device", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("terminals-page-restart-gone"),
        targetText: "A restart for a tab that's gone.",
      }),
    });
    const pageRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, TERMINALS_PAGE_THREAD_ID as ThreadId);

    try {
      const terminalId = await openListedTerminalsPageTab();
      // Busy, so Restart asks first.
      useTerminalStateStore.getState().setTerminalActivity(pageRef, terminalId, true);
      await page.getByRole("button", { name: "More terminal actions" }).click();
      await page.getByRole("menuitem", { name: "Restart terminal" }).click();
      await expect.element(page.getByText("Restart terminal?")).toBeInTheDocument();
      // Another device killed it: the server's list no longer has it.
      useTerminalStateStore.getState().applyTerminalTabs(pageRef, []);
      await expect.element(page.getByText("Restart terminal?")).not.toBeInTheDocument();
      expect(wsRequests.some((request) => request._tag === WS_METHODS.terminalRestart)).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("counts the pull requests waiting on the user on the rail", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-rail-pull-requests" as MessageId,
        targetText: "rail pull requests",
      }),
      configureFixture: withPullRequestFixture,
      resolveRpc: (body) => {
        const response = resolvePullRequestRpc(body);
        if (body._tag !== WS_METHODS.pullRequestsList || response === undefined) return response;
        const listing = response as { readonly entries: ReadonlyArray<object> };
        return {
          ...listing,
          entries: listing.entries.flatMap((entry) => [
            // A review asked of the user waits on them; their own quiet pull request does not.
            {
              ...entry,
              number: PULL_REQUEST_NUMBER + 1,
              headBranch: "feature/review-me",
              author: { login: "teammate", isBot: false, avatarUrl: null },
              viewerIsAuthor: false,
              viewerReviewRequested: true,
            },
            entry,
          ]),
        };
      },
    });

    try {
      await expect
        .element(page.getByTestId("rail-pull-requests").getByTestId("rail-needs-you-badge"))
        .toMatchTextContent("1");
      await expect
        .element(page.getByTestId("rail-pull-requests"))
        .toHaveAccessibleName(/1 needs you/);
    } finally {
      await mounted.cleanup();
    }
  });

  it("goes back and forward through the app's pages from the title row and the shortcuts", async () => {
    const historyKeybinding = (command: "navigate.back" | "navigate.forward", key: string) =>
      ({
        command,
        shortcut: {
          key,
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
        whenAst: { type: "not", node: { type: "identifier", name: "terminalFocus" } },
      }) as const;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-app-history" as MessageId,
        targetText: "app history",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            historyKeybinding("navigate.back", "["),
            historyKeybinding("navigate.forward", "]"),
          ],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      const back = page.getByTestId("titlebar-back");
      const forward = page.getByTestId("titlebar-forward");
      // The page the window opened on has nowhere to go back or forward to.
      await expect.element(back).toHaveAttribute("aria-disabled", "true");
      await expect.element(forward).toHaveAttribute("aria-disabled", "true");

      await page.getByTestId("rail-usage").click();
      await waitForURL(mounted.router, (pathname) => pathname === "/usage", "Usage should open.");
      await expect.element(back).not.toHaveAttribute("aria-disabled");
      await back.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === serverThreadPath(THREAD_ID),
        "Back should return to the thread.",
      );
      await expect.element(forward).not.toHaveAttribute("aria-disabled");

      // Mod+] goes forward again, and then there is nothing ahead.
      const useMetaForMod = isMacPlatform(navigator.platform);
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "]",
          code: "BracketRight",
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/usage",
        "Forward should return to Usage.",
      );
      await expect.element(forward).toHaveAttribute("aria-disabled", "true");
    } finally {
      await mounted.cleanup();
    }
  });

  it("puts the thread's header in the title row over the content column, moving with the list", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-titlebar-slot" as MessageId,
        targetText: "titlebar slot",
      }),
    });

    try {
      const titleRow = document.querySelector<HTMLElement>('[data-testid="app-titlebar"]')!;
      const slot = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="titlebar-slot"]'),
        "Unable to find the title row's page slot.",
      );
      const cluster = document.querySelector('[data-testid="titlebar-name"]')!.parentElement!;
      const thread = () => document.querySelector('[data-slot="sidebar-inset"]')!;
      // The whole header went up: its title and its panel toggles are in the
      // row, and no header row is left in the panel.
      await expect
        .element(page.getByTestId("titlebar-slot").getByRole("button", { name: "Toggle panel" }))
        .toBeVisible();
      expect(titleRow.querySelector("h2")?.textContent).toBe("Browser test thread");
      expect(document.querySelector('header[data-find-region="chat"]')).toBeNull();
      // The app's name leads the row and the frame's buttons stand between
      // it and the header, so it never reads as the first step of the
      // header's project / title path.
      const right = (testId: string) =>
        document.querySelector(`[data-testid="${testId}"]`)!.getBoundingClientRect().right;
      expect(right("app-wordmark")).toBeLessThan(right("titlebar-sidebar-toggle"));
      expect(right("titlebar-forward")).toBeLessThan(slot.getBoundingClientRect().left);
      // Its controls are buttons in a window drag region, never dragging it.
      const panelToggle = slot.querySelector<HTMLElement>('button[aria-label="Toggle panel"]')!;
      expect(getComputedStyle(slot).getPropertyValue("-webkit-app-region")).toBe("drag");
      expect(getComputedStyle(panelToggle).getPropertyValue("-webkit-app-region")).toBe("no-drag");

      // List open: the slot starts where the thread's own content would,
      // past the list and a header's 20px padding.
      await vi.waitFor(() => {
        expect(
          Math.abs(
            slot.getBoundingClientRect().left - (thread().getBoundingClientRect().left + 20),
          ),
        ).toBeLessThanOrEqual(1);
      });

      // Mid-slide the slot keeps pace with the content column: the clamp
      // applies to every frame of the list's slide, not just its two ends.
      // The frame is early in the slide, while the content column still
      // clears the title row's buttons; later the slot rests against them.
      useUiStateStore.getState().setSidebarListShown(false);
      const slide = await vi.waitFor(() => {
        expect(titleRow.getAnimations()).not.toHaveLength(0);
        return document.getAnimations().filter((animation) => animation instanceof CSSTransition);
      });
      for (const animation of slide) {
        animation.pause();
        animation.currentTime = 5;
      }
      expect(thread().getBoundingClientRect().left + 20).toBeGreaterThan(
        cluster.getBoundingClientRect().right + 12,
      );
      expect(
        Math.abs(slot.getBoundingClientRect().left - (thread().getBoundingClientRect().left + 20)),
      ).toBeLessThanOrEqual(1);
      for (const animation of slide) animation.finish();

      // List hidden: the content column starts under the title row's own
      // buttons, so the slot starts just past them instead.
      await vi.waitFor(() => {
        expect(
          Math.abs(
            slot.getBoundingClientRect().left - (cluster.getBoundingClientRect().right + 12),
          ),
        ).toBeLessThanOrEqual(1);
      });
      expect(thread().getBoundingClientRect().left + 20).toBeLessThan(
        cluster.getBoundingClientRect().right + 12,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the title row's page controls clear of the Windows window controls", async () => {
    const root = document.documentElement;
    root.classList.add("electron", "wco");
    // What env(titlebar-area-*) reports with 138px of window controls.
    root.style.setProperty("--workspace-controls-right", "150px");
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-titlebar-wco" as MessageId,
        targetText: "titlebar wco",
      }),
    });

    try {
      const controlsStart = window.innerWidth - 150;
      const slotControlsEnd = () =>
        Math.max(
          ...Array.from(
            document.querySelectorAll('[data-testid="titlebar-slot"] button'),
            (button) => button.getBoundingClientRect().right,
          ),
        );
      await expect
        .element(page.getByTestId("titlebar-slot").getByRole("button", { name: "Toggle panel" }))
        .toBeVisible();
      expect(
        document.querySelector('[data-testid="titlebar-slot"]')!.getBoundingClientRect().right,
      ).toBeLessThanOrEqual(controlsStart + 0.5);
      expect(slotControlsEnd()).toBeLessThanOrEqual(controlsStart);

      // A list dragged wide before the window narrowed would leave the page
      // too little room beside it, so it floats over the page instead, and
      // the header keeps its room clear of the controls.
      const wrapper = document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;
      const list = document.querySelector<HTMLElement>(
        '[data-testid="app-panel"] > [data-slot="sidebar"]',
      )!;
      const listWidth = wrapper.style.getPropertyValue("--sidebar-width");
      wrapper.style.setProperty("--sidebar-width", `${window.innerWidth - 300}px`);
      await vi.waitFor(() => {
        expect(list.hasAttribute("data-overlay")).toBe(true);
      });
      expect(slotControlsEnd()).toBeLessThanOrEqual(controlsStart);
      // The saved choice to show it beside the page is still there for a
      // list that fits again.
      expect(useUiStateStore.getState().sidebarListOpen).toBe(true);
      wrapper.style.setProperty("--sidebar-width", listWidth);
      await vi.waitFor(() => {
        expect(list.hasAttribute("data-overlay")).toBe(false);
        expect(list.dataset.state).toBe("expanded");
      });
      expect(slotControlsEnd()).toBeLessThanOrEqual(controlsStart);

      // A full page's controls go up there too, as clear of them.
      await mounted.router.navigate({ to: "/settings/general" });
      await expect
        .element(
          page.getByTestId("titlebar-slot").getByRole("button", { name: /Restore defaults/ }),
        )
        .toBeInTheDocument();
      expect(slotControlsEnd()).toBeLessThanOrEqual(controlsStart);
    } finally {
      await mounted.cleanup();
      root.style.removeProperty("--workspace-controls-right");
      root.classList.remove("electron", "wco");
    }
  });

  it("floats the list over the page in a window too narrow for both, never docking it first", async () => {
    const listStates: string[] = [];
    const pageLefts: number[] = [];
    const stopReading = readAfterEachPaint(() => {
      const list = document.querySelector<HTMLElement>(
        '[data-testid="app-panel"] > [data-slot="sidebar"]',
      );
      if (list) listStates.push(`${list.dataset.state}:${list.hasAttribute("data-overlay")}`);
      const thread = document.querySelector('[data-slot="sidebar-inset"]');
      if (thread) pageLefts.push(Math.round(thread.getBoundingClientRect().left));
    });
    // 800px is the desktop layout, with too little room for a 560px page
    // beside the list; the saved choice is to show the list.
    const mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "list-floats", width: 800 },
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-list-floats" as MessageId,
        targetText: "list floats",
      }),
    });

    try {
      const list = await waitForElement(
        () =>
          document.querySelector<HTMLElement>('[data-testid="app-panel"] > [data-slot="sidebar"]'),
        "Unable to find the list beside the rail.",
      );
      await waitForLayout();
      await nextFrames(20);
      stopReading();
      // It starts closed, floating, from its first frame, and the page never
      // slides over from beside where a docked list would have been.
      expect(listStates.length).toBeGreaterThan(0);
      expect(new Set(listStates)).toEqual(new Set(["collapsed:true"]));
      expect(new Set(pageLefts).size).toBe(1);
      // The page starts at the panel's own edge, inside its hairline.
      const panel = document.querySelector<HTMLElement>('[data-testid="app-panel"]')!;
      const pageStart = Math.round(panel.getBoundingClientRect().left + panel.clientLeft);
      expect(readMainAreaBounds().start).toBe(pageStart);

      // Opened, it covers the page instead of moving it.
      const toggle = page.getByTestId("titlebar-sidebar-toggle");
      await toggle.click();
      await vi.waitFor(() => expect(list.dataset.state).toBe("expanded"));
      expect(readMainAreaBounds().start).toBe(pageStart);
      expect(useUiStateStore.getState().sidebarListOpen).toBe(true);

      // A press on the page closes it, and so does Escape.
      const composer = await waitForComposerEditor();
      await userEvent.click(composer);
      await vi.waitFor(() => expect(list.dataset.state).toBe("collapsed"));
      await toggle.click();
      await vi.waitFor(() => expect(list.dataset.state).toBe("expanded"));
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(list.dataset.state).toBe("collapsed"));

      // Wide again, it sits beside the page as the user left it there.
      await mounted.setViewport(WIDE_FOOTER_VIEWPORT);
      await vi.waitFor(() => {
        expect(list.hasAttribute("data-overlay")).toBe(false);
        expect(list.dataset.state).toBe("expanded");
      });
    } finally {
      stopReading();
      await mounted.cleanup();
    }
  });

  it("shows a floating list with the chats' section open when the old General Chats address leads to Threads", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_CLIENT_SETTINGS, generalChatsPlacement: "threads" }),
    );
    useUiStateStore.setState({ inboxGeneralChatsOpen: false });
    const mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "list-floats-chats", width: 800 },
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-list-floats-chats" as MessageId,
        targetText: "list floats chats",
      }),
    });

    try {
      const list = await waitForElement(
        () =>
          document.querySelector<HTMLElement>('[data-testid="app-panel"] > [data-slot="sidebar"]'),
        "Unable to find the list beside the rail.",
      );
      await vi.waitFor(() => expect(list.dataset.state).toBe("collapsed"));
      const threadPath = mounted.router.state.location.pathname;
      // From another page, as the command palette or the desktop menu would go.
      await mounted.router.navigate({ to: "/fleet" });
      await waitForURL(mounted.router, (pathname) => pathname === "/fleet", "Fleet should open.");
      await mounted.router.navigate({ to: "/chats" });
      await waitForURL(
        mounted.router,
        (pathname) => pathname === threadPath,
        "The old General Chats address should go where the Threads button does.",
      );
      // Both page changes (to the old address, then on to Threads) leave it showing.
      await nextFrames(5);
      expect(list.dataset.state).toBe("expanded");
      await expect
        .element(page.getByTestId("inbox-chats-toggle"))
        .toHaveAttribute("aria-expanded", "true");
      // The next page change puts the floating list away as usual.
      await mounted.router.navigate({ to: "/fleet" });
      await vi.waitFor(() => expect(list.dataset.state).toBe("collapsed"));
    } finally {
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
      await mounted.cleanup();
    }
  });

  it("keeps a floating list showing when the app opens on the old General Chats address", async () => {
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_CLIENT_SETTINGS, generalChatsPlacement: "threads" }),
    );
    useUiStateStore.setState({ inboxGeneralChatsOpen: false });
    const mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, name: "list-floats-chats-launch", width: 800 },
      initialPath: "/chats",
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-list-floats-chats-launch" as MessageId,
        targetText: "list floats chats launch",
      }),
    });

    try {
      // Home, then on to where the launch lands: the list stays out through both.
      await waitForURL(
        mounted.router,
        (pathname) => pathname !== "/chats" && pathname !== "/",
        "The launch should land in work.",
      );
      const list = await waitForElement(
        () =>
          document.querySelector<HTMLElement>('[data-testid="app-panel"] > [data-slot="sidebar"]'),
        "Unable to find the list beside the rail.",
      );
      await nextFrames(5);
      expect(list.dataset.state).toBe("expanded");
      await expect
        .element(page.getByTestId("inbox-chats-toggle"))
        .toHaveAttribute("aria-expanded", "true");
    } finally {
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
      await mounted.cleanup();
    }
  });

  it("folds the app's name away, then gives the thread's header its own row, as the title row runs out of room", async () => {
    const root = document.documentElement;
    root.classList.add("electron", "wco");
    root.style.setProperty("--workspace-controls-right", "150px");
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-titlebar-room" as MessageId,
        targetText: "titlebar room",
      }),
    });

    try {
      useUiStateStore.getState().setSidebarListShown(false);
      const name = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="titlebar-name"]'),
        "Unable to find the app's name in the title row.",
      );
      const slot = document.querySelector<HTMLElement>('[data-testid="titlebar-slot"]')!;
      const headerInRow = () => slot.querySelector("[data-active-thread-title]") !== null;
      await vi.waitFor(() => {
        expect(headerInRow()).toBe(true);
        expect(useTitleBarLayoutStore.getState().headerNeed).not.toBeNull();
      });
      const nameWidth = name.firstElementChild!.getBoundingClientRect().width + 12;
      // This thread's header fits beside the name's room once the name is
      // gone (its controls only fold away as it narrows, so it never needs
      // more than it does here).
      expect(useTitleBarLayoutStore.getState().headerNeed!).toBeLessThan(390 + nameWidth);
      // The window controls' reserve sets the row's room: the page's part of
      // the row is the width less the 9px start, the name, the buttons and
      // the slot's 12px start.
      const squeezeTo = (room: number) => {
        const buttons = document
          .querySelector('[data-testid="titlebar-forward"]')!
          .getBoundingClientRect().right;
        const reserve = window.innerWidth - (buttons + (name.inert ? nameWidth : 0)) - 12 - room;
        root.style.setProperty("--workspace-controls-right", `${reserve}px`);
      };

      // Too little room with the name, enough without it: the name goes.
      squeezeTo(390);
      await vi.waitFor(() => {
        expect(name.inert).toBe(true);
        expect(name.getBoundingClientRect().width).toBe(0);
      });
      expect(headerInRow()).toBe(true);
      expect(slot.scrollWidth).toBeLessThanOrEqual(slot.clientWidth);

      // Not enough even without it: the header gets a row of its own, title and all.
      squeezeTo(150 - nameWidth);
      await vi.waitFor(() => expect(headerInRow()).toBe(false));
      const ownRow = document.querySelector<HTMLElement>('header[data-find-region="chat"]')!;
      expect(ownRow.querySelector("h2")?.textContent).toBe("Browser test thread");
      expect(ownRow.querySelector('[data-sidebar="trigger"]')?.checkVisibility()).toBeFalsy();
      expect(ownRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        document.querySelector('[data-testid="app-titlebar"]')!.getBoundingClientRect().bottom,
      );

      // Room again: the header goes back up, and the name comes back.
      root.style.setProperty("--workspace-controls-right", "150px");
      await vi.waitFor(() => {
        expect(headerInRow()).toBe(true);
        expect(name.inert).toBe(false);
      });
    } finally {
      await mounted.cleanup();
      root.style.removeProperty("--workspace-controls-right");
      root.classList.remove("electron", "wco");
    }
  });

  it("keeps the thread's own header in a window too narrow for the title row", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-titlebar-narrow" as MessageId,
        targetText: "titlebar narrow",
      }),
    });

    try {
      // Up in the title row while the browser is wide, then back in the page
      // once it narrows into the phone layout: never left in a row that's gone.
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-testid="titlebar-slot"] [data-active-thread-title]'),
        ).not.toBeNull();
      });
      await mounted.setViewport({ ...DEFAULT_VIEWPORT, name: "narrow", width: 720 });
      const header = await waitForElement(
        () => document.querySelector<HTMLElement>('header[data-find-region="chat"]'),
        "The thread should keep its own header without a title row.",
      );
      expect(document.querySelector('[data-testid="app-titlebar"]')).toBeNull();
      expect(header.querySelector('[data-sidebar="trigger"]')).not.toBeNull();
      expect(header.querySelector("h2")?.textContent).toBe("Browser test thread");
    } finally {
      await mounted.cleanup();
    }
  });

  it("puts the title row's buttons past the macOS window controls, and the rail under them", async () => {
    const root = document.documentElement;
    root.classList.add("electron", "mac");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-rail-mac" as MessageId,
        targetText: "rail mac",
      }),
    });

    try {
      const toggle = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="titlebar-sidebar-toggle"]'),
        "Unable to find the title row's sidebar toggle.",
      );
      const titleRow = document
        .querySelector('[data-testid="app-titlebar"]')!
        .getBoundingClientRect();
      // The traffic lights sit at x 16-68, centered in the 38px title row:
      // the row's buttons start past them, in the same row.
      expect(titleRow.top).toBe(0);
      expect(titleRow.height).toBe(38);
      expect(toggle.getBoundingClientRect().left).toBeGreaterThanOrEqual(76);
      expect(toggle.getBoundingClientRect().bottom).toBeLessThanOrEqual(titleRow.bottom);
      // The rail and the work panel start under the row.
      const newThread = document.querySelector('[data-testid="new-thread-button"]')!;
      expect(newThread.getBoundingClientRect().top).toBeGreaterThanOrEqual(titleRow.bottom);
      expect(
        document.querySelector('[data-slot="app-panel-shape"]')!.getBoundingClientRect().top,
      ).toBe(titleRow.bottom);
    } finally {
      await mounted.cleanup();
      root.classList.remove("electron", "mac");
    }
  });

  it("lists All tasks first on the Scheduled page, selected on its overview", async () => {
    const taskId = "task-all-tasks-row" as ScheduledTaskId;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-scheduled" as MessageId,
        targetText: "scheduled",
      }),
      initialPath: "/scheduled",
      configureFixture: (nextFixture) => {
        const capabilities = { repositoryIdentity: true, scheduledTasks: true } as const;
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: { ...nextFixture.serverConfig.environment, capabilities },
        };
        nextFixture.welcome = {
          ...nextFixture.welcome,
          environment: { ...nextFixture.welcome.environment, capabilities },
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      await vi.waitFor(
        () =>
          expect(
            wsRequests.some((request) => request._tag === WS_METHODS.scheduledTasksSubscribe),
          ).toBe(true),
        { timeout: 8_000, interval: 16 },
      );
      rpcHarness.emitStreamValue(WS_METHODS.scheduledTasksSubscribe, {
        tasks: [
          {
            id: taskId,
            name: "Morning review",
            prompt: "Review yesterday's commits.",
            projectId: PROJECT_ID,
            checkout: "local",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            runtimeMode: "auto",
            interactionMode: "default",
            cadence: { kind: "daily", time: { hour: 9, minute: 0 } },
            timeZone: "UTC",
            target: { kind: "new_thread" },
            status: "error",
            error: "Its agent left the thread. Pick another agent or remove the task.",
            nextRunAt: null,
            lastRun: null,
            workingRuns: 0,
            originThreadId: null,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
          },
        ],
        requests: [],
        timeZone: "UTC",
      });

      const allTasks = page.getByTestId("scheduled-list-all");
      await expect.element(allTasks).toMatchTextContent("All tasks");
      await expect.element(allTasks).toHaveAttribute("aria-pressed", "true");
      // The stopped task needs the user, counted on the row.
      await expect.element(allTasks).toMatchTextContent("1 needs you");

      // Inside a task, the row is the way back to the overview.
      await page.getByTestId(`scheduled-list-task-${taskId}`).click();
      await vi.waitFor(
        () => expect(mounted.router.state.location.search).toMatchObject({ task: taskId }),
        { timeout: 8_000, interval: 16 },
      );
      await expect.element(allTasks).toHaveAttribute("aria-pressed", "false");
      await allTasks.click();
      await vi.waitFor(
        () => expect(mounted.router.state.location.search).not.toHaveProperty("task"),
        { timeout: 8_000, interval: 16 },
      );
      expect(mounted.router.state.location.pathname).toBe("/scheduled");
      await expect.element(allTasks).toHaveAttribute("aria-pressed", "true");
    } finally {
      await mounted.cleanup();
    }
  });

  it("lists a thread an agent will come back to on the Scheduled page, and opens it", async () => {
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-check-back" as MessageId,
      targetText: "check back",
    });
    const snapshot = {
      ...base,
      threads: base.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              checkBacks: [
                {
                  id: "wake-1",
                  participantId: null,
                  scheduledFor: new Date(Date.now() + 3 * 60 * 60_000).toISOString(),
                  exact: false,
                  recurring: false,
                  description: "Confirm the docs index picked up the new manual.",
                  durable: false,
                },
              ],
            }
          : thread,
      ),
    };
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      initialPath: "/scheduled",
      configureFixture: (nextFixture) => {
        const capabilities = { repositoryIdentity: true, scheduledTasks: true } as const;
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: { ...nextFixture.serverConfig.environment, capabilities },
        };
        nextFixture.welcome = {
          ...nextFixture.welcome,
          environment: { ...nextFixture.welcome.environment, capabilities },
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      await vi.waitFor(
        () =>
          expect(
            wsRequests.some((request) => request._tag === WS_METHODS.scheduledTasksSubscribe),
          ).toBe(true),
        { timeout: 8_000, interval: 16 },
      );
      rpcHarness.emitStreamValue(WS_METHODS.scheduledTasksSubscribe, {
        tasks: [],
        requests: [],
        timeZone: "UTC",
      });

      // No tasks yet, but a check-back: the page lists it, not the empty state.
      const row = page.getByTestId(`scheduled-check-back-${THREAD_ID}`);
      await expect.element(row).toMatchTextContent(THREAD_TITLE);
      await expect.element(row).toMatchTextContent(/Checks back (around|tomorrow)/);
      await expect.element(row).toMatchTextContent("Confirm the docs index");
      await expect.element(row).toMatchTextContent(/in [23]h/);
      expect(document.querySelector('[data-testid="scheduled-empty"]')).toBeNull();
      await expect
        .element(page.getByTestId(`scheduled-check-back-cancel-${THREAD_ID}`))
        .toBeVisible();

      // The list beside the rail has it too, and it opens the thread.
      await page.getByTestId(`scheduled-list-check-back-${THREAD_ID}`).click();
      await vi.waitFor(() => expect(mounted.router.state.location.pathname).toContain(THREAD_ID), {
        timeout: 8_000,
        interval: 16,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders locked single-environment mobile run context as a static workspace label", async () => {
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-mobile-locked-workspace" as MessageId,
        targetText: "locked mobile workspace",
      }),
    });

    try {
      await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>("span")).find(
            (element) => element.textContent?.trim() === "Local checkout",
          ) ?? null,
        "Unable to find static mobile workspace label.",
      );

      expect(findButtonByText("Local checkout")).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the full composer editor mounted on phone viewports", async () => {
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-composer-editor" as MessageId,
        targetText: "phone composer editor",
      }),
    });

    try {
      const composerSurface = await waitForElement(
        () => document.querySelector<HTMLElement>("[data-chat-composer-mobile-collapsed]"),
        "Unable to find composer surface.",
      );
      const composerEditor = await waitForComposerEditor();

      expect(composerSurface.getAttribute("data-chat-composer-mobile-collapsed")).toBe("false");
      expect(findButtonContainingText("Ask anything...")).toBeNull();

      composerEditor.click();
      await waitForLayout();
      expect(
        document.activeElement === composerEditor || composerEditor.matches(":focus-within"),
      ).toBe(true);

      await pressComposerKey("m");
      await waitForComposerText("m");
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts the thread's agent once while a message is typed", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-warm-up" as MessageId,
        targetText: "warm up",
      }),
    });
    const warmUps = () =>
      wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.warmUpTurn);

    try {
      for (const key of ["h", "e", "y"]) {
        await pressComposerKey(key);
      }
      await vi.waitFor(() => expect(warmUps()).toHaveLength(1), {
        timeout: 4_000,
        interval: 50,
      });
      expect(warmUps()[0]).toMatchObject({ threadId: THREAD_ID, participantId: null });

      // Still typing the same message to the same agent: nothing new.
      await pressComposerKey("!");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(warmUps()).toHaveLength(1);

      // The message went out; the agent may stop before the next one, which
      // gets its own warm-up even while typing continuously without pausing.
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
      const composerEditor = await waitForComposerEditor();
      await vi.waitFor(() => expect(composerEditor.textContent ?? "").toBe(""), {
        timeout: 4_000,
        interval: 16,
      });
      await waitForLayout();
      for (const key of ["a", "b", "c", "d", "e", "f"]) {
        await pressComposerKey(key);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      // Leading-edge warm-up fired during the 360ms continuous typing stream.
      expect(warmUps()).toHaveLength(2);
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends standby warm-up on empty composer focus without suppressing first typed full warm-up", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-standby-warm-up" as MessageId,
        targetText: "standby warm up",
      }),
    });
    const standbyWarmUps = () =>
      wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.warmUpStandby);
    const fullWarmUps = () =>
      wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.warmUpTurn);

    try {
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      await vi.waitFor(() => expect(standbyWarmUps()).toHaveLength(1), {
        timeout: 4_000,
        interval: 50,
      });
      expect(standbyWarmUps()[0]).toMatchObject({ threadId: THREAD_ID, participantId: null });
      expect(fullWarmUps()).toHaveLength(0);

      // First keystroke immediately schedules and sends the full typing warm-up.
      await pressComposerKey("h");
      await vi.waitFor(() => expect(fullWarmUps()).toHaveLength(1), {
        timeout: 4_000,
        interval: 50,
      });
      expect(fullWarmUps()[0]).toMatchObject({ threadId: THREAD_ID, participantId: null });
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows mobile thread timestamps beside the touch actions", async () => {
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-thread-actions" as MessageId,
        targetText: "phone thread actions",
      }),
    });

    try {
      const sidebarTrigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );

      sidebarTrigger.click();
      await waitForLayout();

      const threadRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${THREAD_ID}"]`),
        "Unable to find phone thread row.",
      );
      const doneButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>(`[data-testid="thread-done-${THREAD_ID}"]`),
        "Unable to find done button.",
      );
      // Archive belongs to the Done tail and pin to the context menu; a live
      // row's only inline action is done.
      expect(document.querySelector(`[data-testid="thread-archive-${THREAD_ID}"]`)).toBeNull();
      expect(document.querySelector(`[data-testid="thread-pin-${THREAD_ID}"]`)).toBeNull();
      const compactActions = doneButton.parentElement;
      const timestampWrapper = await waitForElement(
        () => threadRow.querySelector<HTMLElement>(`[data-testid="thread-meta-${THREAD_ID}"]`),
        "Unable to find thread timestamp.",
      );

      expect(compactActions).not.toBeNull();
      expect(getComputedStyle(compactActions!).opacity).toBe("1");
      expect(getComputedStyle(compactActions!).pointerEvents).toBe("auto");
      const timestampStyle = getComputedStyle(timestampWrapper);
      expect(timestampStyle.display).not.toBe("none");
      expect(timestampStyle.opacity).toBe("1");
      // The timestamp sits fully left of the always-visible touch actions:
      // both stay readable, neither covers the other.
      const timestampRect = timestampWrapper.getBoundingClientRect();
      const actionsRect = compactActions!.getBoundingClientRect();
      expect(timestampRect.right).toBeLessThanOrEqual(actionsRect.left);
    } finally {
      await mounted.cleanup();
    }
  });

  it("on a phone, a swipe on a thread row wraps it with an undo, and a swipe on the rest of the sheet closes it", async () => {
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-swipes" as MessageId,
        targetText: "phone swipes",
      }),
    });
    /** A pointer drawn `dx` across an element in ten steps, then lifted. */
    const swipe = (element: Element, dx: number, pointerType = "touch") => {
      const rect = element.getBoundingClientRect();
      const x0 = rect.left + rect.width * 0.75;
      const y = rect.top + rect.height / 2;
      const at = (x: number) => ({
        bubbles: true,
        clientX: x,
        clientY: y,
        pointerId: 11,
        pointerType,
        isPrimary: true,
        button: 0,
        buttons: 1,
      });
      element.dispatchEvent(new PointerEvent("pointerdown", at(x0)));
      for (let step = 1; step <= 10; step += 1) {
        element.dispatchEvent(new PointerEvent("pointermove", at(x0 + (dx * step) / 10)));
      }
      element.dispatchEvent(new PointerEvent("pointerup", { ...at(x0 + dx), buttons: 0 }));
    };
    const sheet = () => document.querySelector('[data-slot="sidebar"][data-mobile="true"]');

    try {
      const sidebarTrigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      sidebarTrigger.click();
      const threadRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${THREAD_ID}"]`),
        "Unable to find phone thread row.",
      );

      // The row owns its swipe: the thread is wrapped up, the sheet stays open.
      swipe(threadRow, -220);
      await vi.waitFor(
        () => {
          expect(document.querySelector(`[data-testid="done-row-${THREAD_ID}"]`)).not.toBeNull();
        },
        { timeout: 4_000, interval: 16 },
      );
      expect(sheet()).not.toBeNull();

      // Wrapping up never asks first, so it offers to take it back, inside
      // the sheet where a finger can reach it.
      await expect.element(page.getByTestId("swipe-undo-bar")).toMatchTextContent(/Wrapped up/);
      await page.getByTestId("swipe-undo-bar").getByRole("button", { name: "Undo" }).click();
      await vi.waitFor(
        () => {
          expect(document.querySelector(`[data-testid="thread-row-${THREAD_ID}"]`)).not.toBeNull();
        },
        { timeout: 4_000, interval: 16 },
      );

      // A mouse never drags the panel (a narrow desktop window shows the same
      // drawer, and a drag there selects text)...
      const destinations = page.getByTestId("sidebar-destination-row").element();
      swipe(destinations, -220, "mouse");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(sheet()).not.toBeNull();
      // ...but a finger anywhere else on the sheet pushes it closed.
      touchSwipe(destinations, -220);
      await vi.waitFor(() => expect(sheet()).toBeNull(), { timeout: 4_000, interval: 16 });
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the list with a swipe in from the left edge in the iPhone home-screen app, and not in a browser tab", async () => {
    const sheet = () => document.querySelector('[data-slot="sidebar"][data-mobile="true"]');
    const edge = () => document.querySelector('[data-slot="drawer-swipe-area"]');

    // In a browser tab Safari's back swipe owns the edge: no strip there.
    const inTab = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-edge-tab" as MessageId,
        targetText: "phone edge tab",
      }),
    });
    try {
      await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      expect(edge()).toBeNull();
    } finally {
      await inTab.cleanup();
    }

    // Opened from the home screen, iOS says so on the navigator, on a touch screen.
    Object.defineProperty(navigator, "standalone", { value: true, configurable: true });
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
    const installed = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-edge-app" as MessageId,
        targetText: "phone edge app",
      }),
    });
    try {
      const strip = await waitForElement(
        () => edge() as HTMLElement | null,
        "The home-screen app has no edge strip.",
      );
      expect(sheet()).toBeNull();
      touchSwipe(strip, 240);
      await vi.waitFor(() => expect(sheet()).not.toBeNull(), { timeout: 4_000, interval: 16 });

      // The terminal's text runs to 4px from the edge: while it is open, the
      // edge is the terminal's, and the strip comes back once it closes.
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(sheet()).toBeNull(), { timeout: 4_000, interval: 16 });
      const threadRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, THREAD_ID);
      useTerminalStateStore.getState().setTerminalOpen(threadRef, true);
      await vi.waitFor(() => expect(edge()).toBeNull(), { timeout: 4_000, interval: 16 });
      useTerminalStateStore.getState().setTerminalOpen(threadRef, false);
      await vi.waitFor(() => expect(edge()).not.toBeNull(), { timeout: 4_000, interval: 16 });
    } finally {
      Reflect.deleteProperty(navigator, "standalone");
      Reflect.deleteProperty(navigator, "maxTouchPoints");
      await installed.cleanup();
    }
  });

  it("finds the list's sheet closed when a phone folds again after unfolding with it open", async () => {
    // A folding phone: the folded screen has the phone layout, the open one
    // the desktop layout. The sheet used to stay open behind the scenes while
    // unfolded and cover the chat on the way back.
    const sheet = () => document.querySelector('[data-slot="sidebar"][data-mobile="true"]');
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-fold" as MessageId,
        targetText: "phone fold",
      }),
    });

    try {
      const trigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      trigger.click();
      await vi.waitFor(() => expect(sheet()).not.toBeNull(), { timeout: 4_000, interval: 16 });

      await mounted.setViewport(DEFAULT_VIEWPORT);
      await vi.waitFor(() => expect(sheet()).toBeNull(), { timeout: 4_000, interval: 16 });

      await mounted.setViewport(PHONE_VIEWPORT);
      await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "The phone layout never came back.",
      );
      await nextFrames(10);
      expect(sheet()).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("on a phone, lists the open page's own items in the sheet, names its icons, and closes on a pick", async () => {
    const readingChatId = "thread-phone-chat-reading" as ThreadId;
    const otherChatId = "thread-phone-chat-other" as ThreadId;
    const base = addThreadToSnapshot(
      addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-phone-sheet-chats" as MessageId,
          targetText: "phone sheet chats",
        }),
        readingChatId,
      ),
      otherChatId,
    );
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      initialPath: `/${LOCAL_ENVIRONMENT_ID}/${readingChatId}`,
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            id: GENERAL_CHATS_PROJECT_ID,
            kind: "general-chat" as const,
            title: "General Chats",
            workspaceRoot: "/repo/general-chats",
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        threads: base.threads.map((thread) =>
          thread.id === readingChatId
            ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Reading this one" }
            : thread.id === otherChatId
              ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Draft reply" }
              : thread,
        ),
      },
    });

    try {
      const sidebarTrigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      sidebarTrigger.click();

      // A finger can't hover for the tooltip: each icon says its name.
      await expect
        .element(page.getByTestId("sidebar-destination-row"))
        .toMatchTextContent(/Threads.*Chats.*Shells.*Settings/);
      // Every destination fits the phone's width, Settings last.
      const row = document.querySelector<HTMLElement>('[data-testid="sidebar-destination-row"]')!;
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
      const settingsButton = row.querySelector<HTMLElement>('[data-testid="rail-settings"]')!;
      expect(settingsButton.getBoundingClientRect().right).toBeLessThanOrEqual(
        row.getBoundingClientRect().right,
      );
      // The page shows a thumb's width beside the sheet: a strip to tap it shut.
      const sheet = document.querySelector<HTMLElement>(
        '[data-slot="sidebar"][data-mobile="true"]',
      );
      expect(
        window.innerWidth - (sheet?.getBoundingClientRect().width ?? 0),
      ).toBeGreaterThanOrEqual(44);
      // Reading a chat, the sheet lists the chats, not the project threads,
      // and pins New chat in the bottom footer beside the version tag instead
      // of New thread or a duplicate header icon.
      await expect
        .element(page.getByTestId("chats-list-row").filter({ hasText: "Reading this one" }))
        .toHaveAttribute("aria-current", "page");
      expect(document.querySelector(`[data-testid="thread-row-${THREAD_ID}"]`)).toBeNull();
      expect(
        document.querySelector('[data-slot="sidebar-footer"] [data-testid="chats-list-new-chat"]'),
      ).not.toBeNull();
      expect(
        document.querySelector('[data-slot="sidebar-footer"] [data-testid="new-thread-button"]'),
      ).toBeNull();
      expect(document.querySelectorAll('[data-testid="chats-list-new-chat"]')).toHaveLength(1);

      await page.getByTestId("chats-list-row").filter({ hasText: "Draft reply" }).click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${otherChatId}`),
        "A chat in the sheet should open that chat.",
      );
      await expect.element(page.getByTestId("sidebar-destination-row")).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("on a phone, pins New thread in the footer beside the version tag and sizes the filter row icons to match the picker", async () => {
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-footer-new-thread" as MessageId,
        targetText: "phone footer new thread",
      }),
    });

    try {
      const trigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      trigger.click();
      await waitForLayout();

      const footer = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="sidebar-footer"]'),
        "Unable to find mobile sidebar footer.",
      );
      const newThreadButton = await waitForElement(
        () => footer.querySelector<HTMLButtonElement>('[data-testid="new-thread-button"]'),
        "Expected New thread button in the mobile sidebar footer.",
      );
      const versionChip = await waitForElement(
        () => footer.querySelector<HTMLElement>('[data-testid="sidebar-version-chip"]'),
        "Expected version chip beside New thread in the mobile sidebar footer.",
      );

      // Only one New thread button renders on a phone, pinned in the footer.
      expect(document.querySelectorAll('[data-testid="new-thread-button"]')).toHaveLength(1);
      const buttonRect = newThreadButton.getBoundingClientRect();
      const versionRect = versionChip.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      expect(buttonRect.height).toBeGreaterThanOrEqual(38);
      expect(buttonRect.right).toBeLessThanOrEqual(versionRect.left);
      expect(versionRect.right).toBeLessThanOrEqual(footerRect.right);

      // Moving New thread out frees the remaining filter row icons to match the
      // 32px project picker height on phones.
      const viewTrigger = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="inbox-view-trigger"]'),
        "Unable to find View options trigger.",
      );
      const addProjectTrigger = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="sidebar-add-project-trigger"]'),
        "Unable to find Add project trigger.",
      );
      expect(Math.round(viewTrigger.getBoundingClientRect().height)).toBe(32);
      expect(Math.round(addProjectTrigger.getBoundingClientRect().height)).toBe(32);

      // Tapping New thread closes the mobile sheet and opens a fresh draft.
      newThreadButton.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.startsWith("/draft/"),
        "Footer New thread button should navigate to a new draft.",
      );
      await vi.waitFor(
        () =>
          expect(document.querySelector('[data-slot="sidebar"][data-mobile="true"]')).toBeNull(),
        { timeout: 4_000, interval: 16 },
      );

      // On desktop, New thread lives in the rail and never duplicates in the footer.
      await mounted.setViewport(DEFAULT_VIEWPORT);
      await waitForLayout();
      expect(document.querySelectorAll('[data-testid="new-thread-button"]')).toHaveLength(1);
      expect(
        document.querySelector('[data-slot="sidebar-footer"] [data-testid="new-thread-button"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="navigation-rail"] [data-testid="new-thread-button"]'),
      ).not.toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("on a phone, pins New chat in the General Chats sidebar footer and page footer", async () => {
    const readingChatId = "thread-phone-footer-chat-reading" as ThreadId;
    const base = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-footer-new-chat" as MessageId,
        targetText: "phone footer new chat",
      }),
      readingChatId,
    );
    const safeAreaBottom = 34;
    document.documentElement.style.setProperty("--safe-area-bottom", `${safeAreaBottom}px`);
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      initialPath: `/${LOCAL_ENVIRONMENT_ID}/${readingChatId}`,
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            id: GENERAL_CHATS_PROJECT_ID,
            kind: "general-chat" as const,
            title: "General Chats",
            workspaceRoot: "/repo/general-chats",
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        threads: base.threads.map((thread) =>
          thread.id === readingChatId
            ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Reading chat" }
            : thread,
        ),
      },
    });

    try {
      // Opening the sheet while reading a general chat pins New chat in the footer beside the version chip.
      const trigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      trigger.click();
      await waitForLayout();

      const footer = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="sidebar-footer"]'),
        "Unable to find mobile sidebar footer.",
      );
      const sheetNewChatButton = await waitForElement(
        () => footer.querySelector<HTMLButtonElement>('[data-testid="chats-list-new-chat"]'),
        "Expected New chat button in the mobile General Chats sidebar footer.",
      );
      const versionChip = await waitForElement(
        () => footer.querySelector<HTMLElement>('[data-testid="sidebar-version-chip"]'),
        "Expected version chip beside New chat in the mobile sidebar footer.",
      );

      expect(document.querySelectorAll('[data-testid="chats-list-new-chat"]')).toHaveLength(1);
      expect(footer.querySelector('[data-testid="new-thread-button"]')).toBeNull();
      const sheetButtonRect = sheetNewChatButton.getBoundingClientRect();
      const versionRect = versionChip.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      expect(sheetButtonRect.height).toBeGreaterThanOrEqual(38);
      expect(sheetButtonRect.right).toBeLessThanOrEqual(versionRect.left);
      expect(versionRect.right).toBeLessThanOrEqual(footerRect.right);
      expect(Math.round(window.innerHeight - sheetButtonRect.bottom)).toBe(safeAreaBottom);

      // Tapping New chat in the sheet footer closes the sheet and starts a general chat draft.
      sheetNewChatButton.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.startsWith("/draft/"),
        "Footer New chat button should navigate to a new general chat draft.",
      );
      const sheetDraftId = mounted.router.state.location.pathname.split("/").at(-1)!;
      expect(
        useComposerDraftStore.getState().draftThreadsByThreadKey[sheetDraftId]?.projectId,
      ).toBe(GENERAL_CHATS_PROJECT_ID);
      await vi.waitFor(
        () =>
          expect(document.querySelector('[data-slot="sidebar"][data-mobile="true"]')).toBeNull(),
        { timeout: 4_000, interval: 16 },
      );

      // On the mobile /chats page, New chat is pinned in the bottom footer (not the titlebar)
      // and absorbs normal padding into the bottom safe area.
      await mounted.router.navigate({ to: "/chats" });
      await waitForLayout();
      const pageFooter = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="chats-view-footer"]'),
        "Expected bottom footer on the mobile General Chats page.",
      );
      const pageNewChatButton = await waitForElement(
        () => pageFooter.querySelector<HTMLButtonElement>('[data-testid="chats-view-new-chat"]'),
        "Expected New chat button inside the mobile General Chats page footer.",
      );
      expect(document.querySelectorAll('[data-testid="chats-view-new-chat"]')).toHaveLength(1);
      expect(document.querySelector('header [data-testid="chats-view-new-chat"]')).toBeNull();
      expect(pageNewChatButton.getBoundingClientRect().height).toBeGreaterThanOrEqual(38);
      expect(
        Math.round(window.innerHeight - pageNewChatButton.getBoundingClientRect().bottom),
      ).toBe(safeAreaBottom);

      document.documentElement.style.setProperty("--safe-area-bottom", "0px");
      await waitForLayout();
      expect(
        Math.round(window.innerHeight - pageNewChatButton.getBoundingClientRect().bottom),
      ).toBe(10);

      pageNewChatButton.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.startsWith("/draft/"),
        "Mobile /chats footer New chat button should open a new general chat draft.",
      );
      const pageDraftId = mounted.router.state.location.pathname.split("/").at(-1)!;
      expect(useComposerDraftStore.getState().draftThreadsByThreadKey[pageDraftId]?.projectId).toBe(
        GENERAL_CHATS_PROJECT_ID,
      );

      // On desktop, New chat moves back to the General chats list header and out of the footer.
      await mounted.router.navigate({ to: "/chats" });
      await mounted.setViewport(DEFAULT_VIEWPORT);
      await waitForLayout();
      expect(document.querySelectorAll('[data-testid="chats-list-new-chat"]')).toHaveLength(1);
      expect(
        document.querySelector('[data-slot="sidebar-footer"] [data-testid="chats-list-new-chat"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="navigation-rail"] [data-testid="new-thread-button"]'),
      ).not.toBeNull();
    } finally {
      document.documentElement.style.removeProperty("--safe-area-bottom");
      await mounted.cleanup();
    }
  });

  it("absorbs normal bottom padding into the bottom safe area in the chat bar and mobile sidebar footer", async () => {
    const safeAreaBottom = 34;
    document.documentElement.style.setProperty("--safe-area-bottom", `${safeAreaBottom}px`);
    const mounted = await mountChatView({
      viewport: { ...PHONE_VIEWPORT, width: 466, height: 678 },
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-safe-area-bottom" as MessageId,
        targetText: "safe area bottom",
      }),
    });

    try {
      const workspaceLabel = await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>("span")).find(
            (element) => element.textContent?.trim() === "Local checkout",
          ) ?? null,
        "Unable to find branch toolbar row below the composer.",
      );
      const branchRow = workspaceLabel.parentElement as HTMLElement;
      expect(Math.round(window.innerHeight - branchRow.getBoundingClientRect().bottom)).toBe(
        safeAreaBottom,
      );

      // Opening the mobile sidebar keeps 34px below New thread instead of stacking 10px on top.
      const trigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      trigger.click();
      await waitForLayout();

      const newThreadButton = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-slot="sidebar-footer"] [data-testid="new-thread-button"]',
          ),
        "Unable to find New thread button in mobile sidebar footer.",
      );
      expect(Math.round(window.innerHeight - newThreadButton.getBoundingClientRect().bottom)).toBe(
        safeAreaBottom,
      );

      // Dropping --safe-area-bottom to 0 (as when the keyboard opens) falls back to normal padding.
      document.documentElement.style.setProperty("--safe-area-bottom", "0px");
      await waitForLayout();
      expect(Math.round(window.innerHeight - newThreadButton.getBoundingClientRect().bottom)).toBe(
        10,
      );
      expect(Math.round(window.innerHeight - branchRow.getBoundingClientRect().bottom)).toBe(12);
    } finally {
      document.documentElement.style.removeProperty("--safe-area-bottom");
      await mounted.cleanup();
    }
  });

  it("on a phone with the chats in Threads, opens the sheet on them from the old page's address", async () => {
    const chatId = "thread-phone-chat-section" as ThreadId;
    const base = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-chat-section" as MessageId,
        targetText: "phone chat section",
      }),
      chatId,
    );
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_CLIENT_SETTINGS, generalChatsPlacement: "threads" }),
    );
    useUiStateStore.setState({ inboxGeneralChatsOpen: false });
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            id: GENERAL_CHATS_PROJECT_ID,
            kind: "general-chat" as const,
            title: "General Chats",
            workspaceRoot: "/repo/general-chats",
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            deletedAt: null,
          },
        ],
        threads: base.threads.map((thread) =>
          thread.id === chatId
            ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Pocket question" }
            : thread,
        ),
      },
    });

    try {
      await mounted.router.navigate({ to: "/chats" });
      await waitForURL(
        mounted.router,
        (pathname) => pathname !== "/chats",
        "The old General Chats address should open Threads.",
      );
      // The sheet opens on the thread list, with no Chats icon and the section open.
      await expect
        .element(page.getByTestId("sidebar-destination-row"))
        .toMatchTextContent(/Threads.*Settings/);
      expect(document.querySelector('[data-testid="rail-chats"]')).toBeNull();
      await expect
        .element(page.getByTestId("inbox-chats-toggle"))
        .toHaveAttribute("aria-expanded", "true");
      await expect.element(page.getByTestId(`thread-row-${THREAD_ID}`)).toBeVisible();

      await page.getByTestId("chats-list-row").filter({ hasText: "Pocket question" }).click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${chatId}`),
        "A chat in the sheet should open that chat.",
      );
      await expect.element(page.getByTestId("sidebar-destination-row")).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
      await mounted.cleanup();
    }
  });

  it("navigates phone settings through the full-page section index", async () => {
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-phone-settings-index" as MessageId,
        targetText: "phone settings index",
      }),
    });

    try {
      const sidebarTrigger = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[data-sidebar="trigger"]'),
        "Unable to find mobile sidebar trigger.",
      );
      sidebarTrigger.click();
      await waitForLayout();

      // The phone has no rail: its destinations are a row in the sheet.
      const settingsButton = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-testid="sidebar-destination-row"] [data-testid="rail-settings"]',
          ),
        "Unable to find the sheet's Settings button.",
      );
      settingsButton.click();

      // Phone viewports keep /settings as a full-page section index instead
      // of redirecting to a section.
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/settings",
        "Expected the settings section index route.",
      );
      const generalLink = await waitForElement(
        () => document.querySelector<HTMLAnchorElement>('a[href="/settings/general"]'),
        "Unable to find the General section link.",
      );
      expect(document.querySelector('a[href="/settings/providers"]')).not.toBeNull();

      generalLink.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/settings/general",
        "Expected the General section route.",
      );

      // Section pages offer a back control that returns to the index.
      const backButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="All settings"]'),
        "Unable to find the settings back button.",
      );
      backButton.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/settings",
        "Expected to return to the settings section index.",
      );

      const closeButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]'),
        "Unable to find the settings close button.",
      );
      closeButton.click();
      await waitForURL(
        mounted.router,
        (pathname) => !pathname.startsWith("/settings"),
        "Expected closing settings to leave the settings routes.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("docks the version mismatch notice to the composer and dismisses it on mobile", async () => {
    const mounted = await mountChatView({
      viewport: COMPACT_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-mobile-version-banner" as MessageId,
        targetText: "mobile version banner",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: {
            ...nextFixture.serverConfig.environment,
            serverVersion: "9.9.9",
          },
        };
      },
    });

    try {
      const dock = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-composer-notice-dock="true"]'),
        "Unable to find the composer notice dock.",
      );
      expect(dock.textContent).toContain("Client and server versions differ.");
      // Version skew is informational, so it never claims a louder colour.
      expect(
        dock
          .querySelector("[data-composer-notice-severity]")
          ?.getAttribute("data-composer-notice-severity"),
      ).toBe("info");

      const composerSurface = document.querySelector<HTMLElement>(
        "[data-chat-composer-mobile-collapsed]",
      );
      expect(composerSurface).toBeTruthy();
      // Docked means attached: the notice sits directly on the composer's top
      // edge, sharing its width.
      expect(
        Math.abs(dock.getBoundingClientRect().left - composerSurface!.getBoundingClientRect().left),
      ).toBeLessThan(2);
      expect(
        Math.abs(
          dock.getBoundingClientRect().bottom - composerSurface!.getBoundingClientRect().top,
        ),
      ).toBeLessThan(2);

      const dismissButton = dock.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss version mismatch warning"]',
      );
      expect(dismissButton).toBeTruthy();
      dismissButton!.click();

      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-composer-notice-dock="true"]')).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("docks the thread's pull request above the notices in one frame", async () => {
    const built = createSnapshotForTargetUser({
      targetMessageId: "msg-user-pull-request-dock" as MessageId,
      targetText: "pull request dock",
    });
    // The transcript opens at its end, so the address that becomes a chip goes
    // in the last message, where it is on screen.
    const snapshot: OrchestrationReadModel = {
      ...built,
      threads: built.threads.map((thread, threadIndex) =>
        threadIndex === 0
          ? {
              ...thread,
              messages: thread.messages.map((message, index, all) =>
                index === all.length - 1
                  ? { ...message, text: `Opened ${PULL_REQUEST_URL} for review.` }
                  : message,
              ),
            }
          : thread,
      ),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: withPullRequestFixture,
      resolveRpc: resolvePullRequestRpc,
    });

    try {
      // The branch, the project and the size only exist on the detail, so
      // waiting for the branch is waiting for the shared read to reach the row.
      const row = await waitForElement(() => {
        const candidate = document.querySelector<HTMLElement>(
          '[data-composer-pull-request-row="true"]',
        );
        return candidate?.textContent?.includes(PULL_REQUEST_HEAD_BRANCH) ? candidate : null;
      }, "Unable to find the composer pull request row with its branch.");
      expect(row.textContent).toContain(`#${PULL_REQUEST_NUMBER}`);
      expect(row.textContent).toContain("+26");
      // Two checks are still running, which is what the chip's word covers and
      // its dot colours.
      expect(row.textContent).toContain("CI");

      // The state glyph is the open one the sidebar badge and the pull
      // requests page use, in the same tone.
      const stateIcon = row.querySelector("svg");
      expect(stateIcon?.getAttribute("class")).toContain("text-emerald-600");

      // One frame, not two: the notice the version skew raises sits inside the
      // same dock, under the pull request row, and the dock's bottom edge is
      // the composer's top edge.
      const dock = document.querySelector<HTMLElement>('[data-composer-notice-dock="true"]');
      expect(dock).toBeTruthy();
      expect(dock!.contains(row)).toBe(true);
      const notice = dock!.querySelector("[data-composer-notice-severity]");
      expect(notice).toBeTruthy();
      expect(row.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        notice!.getBoundingClientRect().top + 1,
      );

      const composerSurface = document.querySelector<HTMLElement>(
        "[data-chat-composer-mobile-collapsed]",
      );
      expect(composerSurface).toBeTruthy();
      expect(
        Math.abs(
          dock!.getBoundingClientRect().bottom - composerSurface!.getBoundingClientRect().top,
        ),
      ).toBeLessThan(2);

      // The address in the message is a chip, and the chip shares the row's
      // hover card: the trigger has to reach the anchor through the link
      // component, which is the part that silently broke once.
      const chip = await waitForElement(
        () => document.querySelector<HTMLAnchorElement>("a.chat-markdown-pull-request-chip"),
        "Unable to find the pull request chip in the transcript.",
      );
      expect(chip.textContent).toBe(`#${PULL_REQUEST_NUMBER}`);
      await page.elementLocator(chip).hover();
      const card = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="pull-request-hover-card"]'),
        "Hovering the transcript chip did not open the pull request card.",
      );
      expect(card.textContent).toContain(`${PULL_REQUEST_REPOSITORY} #${PULL_REQUEST_NUMBER}`);
      // Move off so the card does not sit over the row's close control.
      await page.elementLocator(composerSurface!).hover();

      // Closing the row takes it off the composer; the notice stays docked.
      row.querySelector<HTMLButtonElement>('button[aria-label^="Hide pull request"]')!.click();
      await waitForElement(
        () =>
          document.querySelector('[data-composer-pull-request-row="true"]') === null
            ? document.querySelector<HTMLElement>('[data-composer-notice-dock="true"]')
            : null,
        "The pull request row did not leave the composer.",
      );
      expect(document.querySelector("[data-composer-notice-severity]")).toBeTruthy();
      // The thread keeps the word, so the row stays closed after a restart.
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request as { type?: string }).type === "thread.pull-request.dismiss" &&
            (request as { number?: number }).number === PULL_REQUEST_NUMBER &&
            (request as { dismissed?: boolean }).dismissed === true,
        ),
      ).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a row the thread closed off the composer, and the Pull request tab brings it back", async () => {
    const built = createSnapshotForTargetUser({
      targetMessageId: "msg-user-pull-request-closed-row" as MessageId,
      targetText: "pull request closed row",
    });
    // As a restarted app finds it: the row was closed in an earlier session.
    const snapshot: OrchestrationReadModel = {
      ...built,
      threads: built.threads.map((thread, threadIndex) =>
        threadIndex === 0 ? { ...thread, dismissedPullRequests: [PULL_REQUEST_NUMBER] } : thread,
      ),
    };
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      initialPath: `/${LOCAL_ENVIRONMENT_ID}/${THREAD_ID}?pullRequest=1`,
      configureFixture: withPullRequestFixture,
      resolveRpc: resolvePullRequestRpc,
    });

    try {
      const showButton = page.getByRole("button", { name: "Show above message box" });
      await expect.element(showButton).toBeVisible();
      expect(document.querySelector('[data-composer-pull-request-row="true"]')).toBeNull();

      await showButton.click();
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-composer-pull-request-row="true"]'),
        "The pull request row did not come back above the composer.",
      );
      await expect.element(showButton).not.toBeInTheDocument();
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request as { type?: string }).type === "thread.pull-request.dismiss" &&
            (request as { number?: number }).number === PULL_REQUEST_NUMBER &&
            (request as { dismissed?: boolean }).dismissed === false,
        ),
      ).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the Pull request tab on the pull request its link names", async () => {
    const linkedNumber = 294;
    const linkedUrl = `https://github.com/${PULL_REQUEST_REPOSITORY}/pull/${linkedNumber}`;
    const built = createSnapshotForTargetUser({
      targetMessageId: "msg-user-pull-request-tab" as MessageId,
      targetText: "pull request tab",
    });
    // Besides its own #234, the thread's agent opened #294 from another branch.
    const snapshot: OrchestrationReadModel = {
      ...built,
      threads: built.threads.map((thread, threadIndex) =>
        threadIndex === 0
          ? {
              ...thread,
              linkedPullRequests: [
                { number: linkedNumber, url: linkedUrl, autoFix: false, autoMerge: null },
              ],
              participants: [],
            }
          : thread,
      ),
    };
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      // What the sidebar's tag links to when #294 is the one it shows.
      initialPath: `/${LOCAL_ENVIRONMENT_ID}/${THREAD_ID}?pullRequest=1&pullRequestNumber=${linkedNumber}`,
      configureFixture: withPullRequestFixture,
      resolveRpc: (body) => {
        const response = resolvePullRequestRpc(body);
        return body._tag === WS_METHODS.pullRequestsDetail &&
          (body as { number?: number }).number === linkedNumber
          ? { ...(response as object), number: linkedNumber, url: linkedUrl }
          : response;
      },
    });

    try {
      const tabs = () => [
        ...document.querySelectorAll<HTMLButtonElement>(
          '[aria-label="Pull requests in this thread"] [role="tab"]',
        ),
      ];
      const selectedTab = (number: number) =>
        tabs().find(
          (tab) => tab.textContent === `#${number}` && tab.getAttribute("aria-selected") === "true",
        ) ?? null;
      // The thread's own pull request would lead, but the link named #294.
      await waitForElement(
        () => selectedTab(linkedNumber),
        "The Pull request tab did not open on the pull request its link named.",
      );

      // Picking the other one carries the choice in the link too.
      tabs()
        .find((tab) => tab.textContent === `#${PULL_REQUEST_NUMBER}`)!
        .click();
      await waitForElement(
        () => selectedTab(PULL_REQUEST_NUMBER),
        "Picking the thread's own pull request did not switch the tab.",
      );
      expect(mounted.router.state.location.search).toMatchObject({
        pullRequest: "1",
        pullRequestNumber: PULL_REQUEST_NUMBER,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers fixing on every pull request row, each switch set on its own pull request", async () => {
    const linkedNumber = 294;
    const linkedUrl = `https://github.com/${PULL_REQUEST_REPOSITORY}/pull/${linkedNumber}`;
    const built = createSnapshotForTargetUser({
      targetMessageId: "msg-user-pull-request-fix-switches" as MessageId,
      targetText: "pull request fix switches",
    });
    // Besides its own #234, the thread's agent opened #294 from another checkout.
    const snapshot: OrchestrationReadModel = {
      ...built,
      threads: built.threads.map((thread, threadIndex) =>
        threadIndex === 0
          ? {
              ...thread,
              linkedPullRequests: [
                { number: linkedNumber, url: linkedUrl, autoFix: false, autoMerge: null },
              ],
              participants: [],
            }
          : thread,
      ),
    };
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      configureFixture: withPullRequestFixture,
      resolveRpc: (body) => {
        const response = resolvePullRequestRpc(body);
        return body._tag === WS_METHODS.pullRequestsDetail &&
          (body as { number?: number }).number === linkedNumber
          ? {
              ...(response as object),
              number: linkedNumber,
              url: linkedUrl,
              headBranch: "fix/lint",
            }
          : response;
      },
    });

    try {
      const rowFor = (number: number) =>
        [...document.querySelectorAll<HTMLElement>('[data-composer-pull-request-row="true"]')].find(
          (row) => row.textContent?.includes(`#${number}`),
        ) ?? null;
      // The thread does not hold its own by number yet, so its switch takes it
      // on with its address.
      for (const [number, url] of [
        [linkedNumber, linkedUrl],
        [PULL_REQUEST_NUMBER, PULL_REQUEST_URL],
      ] as const) {
        const row = await waitForElement(
          () => rowFor(number),
          `The composer had no row for #${number}.`,
        );
        row.querySelector<HTMLButtonElement>('button[aria-label="Checks"]')!.click();
        const fix = page.getByRole("checkbox", { name: "Fix failing checks and review comments" });
        const sent = (autoFix: boolean) =>
          wsRequests.filter(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              (request as { type?: string }).type === "thread.pull-request-automation.set" &&
              (request as { pullRequestNumber?: number }).pullRequestNumber === number &&
              (request as { pullRequestUrl?: string }).pullRequestUrl === url &&
              (request as { autoFix?: boolean }).autoFix === autoFix,
          ).length;
        await fix.click();
        await vi.waitFor(() => expect(sent(true)).toBe(1));
        // Taken back before the thread has heard of the first click (it never
        // does here): the second still reaches the server.
        await fix.click();
        await vi.waitFor(() => expect(sent(false)).toBe(1));
        await userEvent.keyboard("{Escape}");
        await expect.element(fix).not.toBeInTheDocument();
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends the thread's own switch to a computer still on an older version", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-pull-request-older-server" as MessageId,
        targetText: "pull request on an older server",
      }),
      configureFixture: (fixture) => withPullRequestFixture(fixture, { olderServer: true }),
      resolveRpc: resolvePullRequestRpc,
    });

    try {
      const row = await waitForElement(
        () =>
          [
            ...document.querySelectorAll<HTMLElement>('[data-composer-pull-request-row="true"]'),
          ].find((entry) => entry.textContent?.includes(`#${PULL_REQUEST_NUMBER}`)) ?? null,
        `The composer had no row for #${PULL_REQUEST_NUMBER}.`,
      );
      row.querySelector<HTMLButtonElement>('button[aria-label="Checks"]')!.click();
      await page.getByRole("checkbox", { name: "Fix failing checks and review comments" }).click();
      // That version takes a fix switch only as the thread's own, with no number.
      await vi.waitFor(() => {
        const switches = wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request as { type?: string }).type === "thread.pull-request-automation.set",
        );
        expect(switches).toHaveLength(1);
        expect(switches[0]).toMatchObject({ autoFix: true });
        expect(switches[0]).not.toHaveProperty("pullRequestNumber");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("re-expands the bootstrap project using its logical key", async () => {
    useUiStateStore.setState({
      projectExpandedById: {
        [PROJECT_LOGICAL_KEY]: false,
      },
      projectOrder: [PROJECT_LOGICAL_KEY],
      seenThreadOverlays: {},
      threadSeedVisitedAtById: {},
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-bootstrap-project-expand" as MessageId,
        targetText: "bootstrap project expand",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(useUiStateStore.getState().projectExpandedById[PROJECT_LOGICAL_KEY]).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the Device tab on agent boot, respects same-turn tab switches, remembers away opens, and skips hijacking a floating device", async () => {
    const secondThreadId = "thread-2" as ThreadId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-device-reveal" as MessageId,
      targetText: "test on simulator",
    });
    const turn1Id = TurnId.make("turn-device-1");
    const turn2Id = TurnId.make("turn-device-2");
    const turn3Id = TurnId.make("turn-device-3");
    const snapshot: OrchestrationReadModel = addThreadToSnapshot(
      {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                session: {
                  threadId: THREAD_ID,
                  status: "running",
                  providerName: "codex",
                  runtimeMode: "full-access",
                  activeTurnId: turn1Id,
                  lastError: null,
                  updatedAt: NOW_ISO,
                },
              }
            : thread,
        ),
      },
      secondThreadId,
    );
    const setThreadTurn = (activeTurnId: TurnId) => {
      const nextSession = {
        threadId: THREAD_ID,
        status: "running" as const,
        providerName: "codex",
        runtimeMode: "full-access" as const,
        activeTurnId,
        lastError: null,
        updatedAt: NOW_ISO,
      };
      fixture.snapshot = {
        ...fixture.snapshot,
        snapshotSequence: fixture.snapshot.snapshotSequence + 1,
        threads: fixture.snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? { ...thread, session: nextSession } : thread,
        ),
      };
      sendShellThreadUpsert(THREAD_ID, { session: nextSession });
    };
    const iphone = {
      id: "SIM-ROUTE-1",
      platform: "ios" as const,
      name: "iPhone 17 Pro",
      version: "iOS 27.2",
      booted: false,
      physical: false,
    };
    const makeDeviceState = (patch: Partial<DeviceServiceState> = {}): DeviceServiceState => ({
      enabled: true,
      agentAccessEnabled: true,
      hostStatus: "ready",
      platforms: [{ platform: "ios", available: true }],
      incompletePlatforms: [],
      hubInstalled: true,
      agentDeviceInstalled: true,
      devices: [iphone],
      sessions: [],
      bootingDevices: [],
      agentActivity: [],
      revision: 1,
      ...patch,
    });
    setPrimaryDeviceState(makeDeviceState({ revision: 1 }));
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => withPrimaryCapabilities(nextFixture, { devices: true }),
    });

    try {
      // Wait for DeviceSync / route subscription to connect.
      await vi.waitFor(() =>
        expect(wsRequests.some((r) => r._tag === WS_METHODS.subscribeDeviceState)).toBe(true),
      );

      // 1. Agent starts booting a cold simulator -> Device tab opens right away on loading view with LiveNode.
      rpcHarness.emitStreamValue(
        WS_METHODS.subscribeDeviceState,
        makeDeviceState({
          bootingDevices: [{ ...iphone, threadId: THREAD_ID, openedBy: "agent" }],
          revision: 2,
        }),
      );
      await expect.element(page.getByTestId("device-panel")).toBeVisible();
      await expect.element(page.getByText("Starting… This can take a minute.")).toBeVisible();
      const deviceTab = page.getByRole("tab", { name: "Device", exact: true });
      await expect.element(deviceTab).toHaveAttribute("aria-selected", "true");
      expect(deviceTab.element().querySelector(".thread-halo")).not.toBeNull();

      // 2. User switches to Source during the same turn -> agent finishes boot and runs commands;
      // focus stays on Source while the Device tab keeps its live dot.
      await page.getByRole("button", { name: "Open panel" }).click();
      await page.getByRole("menuitem", { name: "Source" }).click();
      await expect
        .element(page.getByRole("tab", { name: "Source", exact: true }))
        .toHaveAttribute("aria-selected", "true");
      rpcHarness.emitStreamValue(
        WS_METHODS.subscribeDeviceState,
        makeDeviceState({
          devices: [{ ...iphone, booted: true }],
          sessions: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              platform: "ios",
              openedAt: NOW_ISO,
              bootedByThreadlines: true,
              openedBy: "agent",
            },
          ],
          agentActivity: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              label: "tapping",
              phase: "running",
              updatedAt: NOW_ISO,
              sequence: 1,
            },
          ],
          revision: 3,
        }),
      );
      await waitForLayout();
      await expect
        .element(page.getByRole("tab", { name: "Source", exact: true }))
        .toHaveAttribute("aria-selected", "true");
      expect(
        page
          .getByRole("tab", { name: "Device", exact: true })
          .element()
          .querySelector(".thread-halo"),
      ).not.toBeNull();

      // 3. User switches away to thread-2, a new turn starts on thread-1 and drives the device ->
      // DeviceSync remembers the reveal and opens the Device tab when the user returns to thread-1.
      await mounted.router.navigate({ href: serverThreadPath(secondThreadId) });
      await waitForURL(
        mounted.router,
        (path) => path.includes(secondThreadId),
        "Expected router to navigate to second thread.",
      );
      setThreadTurn(turn2Id);
      rpcHarness.emitStreamValue(
        WS_METHODS.subscribeDeviceState,
        makeDeviceState({
          devices: [{ ...iphone, booted: true }],
          sessions: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              platform: "ios",
              openedAt: NOW_ISO,
              bootedByThreadlines: true,
              openedBy: "agent",
            },
          ],
          agentActivity: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              label: "taking screenshot",
              phase: "running",
              updatedAt: NOW_ISO,
              sequence: 2,
            },
          ],
          revision: 4,
        }),
      );
      await mounted.router.navigate({ href: serverThreadPath(THREAD_ID) });
      await waitForURL(
        mounted.router,
        (path) => path.includes(THREAD_ID),
        "Expected router to navigate back to first thread.",
      );
      await expect
        .element(page.getByRole("tab", { name: "Device", exact: true }))
        .toHaveAttribute("aria-selected", "true");
      await expect
        .element(page.getByTestId("device-agent-activity-line"))
        .toHaveTextContent("Agent taking screenshot");

      // 4. Floating the device and switching to Source keeps Source focused when a new turn drives the float.
      const threadKey = `${LOCAL_ENVIRONMENT_ID}:${THREAD_ID}`;
      floatDevice(threadKey, iphone.id);
      await page.getByRole("tab", { name: "Source", exact: true }).click();
      await expect
        .element(page.getByRole("tab", { name: "Source", exact: true }))
        .toHaveAttribute("aria-selected", "true");
      setThreadTurn(turn3Id);
      rpcHarness.emitStreamValue(
        WS_METHODS.subscribeDeviceState,
        makeDeviceState({
          devices: [{ ...iphone, booted: true }],
          sessions: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              platform: "ios",
              openedAt: NOW_ISO,
              bootedByThreadlines: true,
              openedBy: "agent",
            },
          ],
          agentActivity: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              label: "tapping",
              phase: "running",
              updatedAt: NOW_ISO,
              sequence: 3,
            },
          ],
          revision: 5,
        }),
      );
      await waitForLayout();
      await expect
        .element(page.getByRole("tab", { name: "Source", exact: true }))
        .toHaveAttribute("aria-selected", "true");
      await expect.element(page.getByTestId("device-float-agent-indicator")).toBeVisible();

      // 5. On a narrow viewport (sheet mode), an agent reveal does not open a sheet over the chat
      // and does not spend the turn's reveal, so widening the window opens the inline Device tab.
      await mounted.setViewport(DEFAULT_VIEWPORT);
      await waitForLayout();
      dockDeviceFloat(threadKey);
      setThreadTurn(TurnId.make("turn-device-4"));
      rpcHarness.emitStreamValue(
        WS_METHODS.subscribeDeviceState,
        makeDeviceState({
          devices: [{ ...iphone, booted: true }],
          sessions: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              platform: "ios",
              openedAt: NOW_ISO,
              bootedByThreadlines: true,
              openedBy: "agent",
            },
          ],
          agentActivity: [
            {
              threadId: THREAD_ID,
              deviceId: iphone.id,
              label: "typing",
              phase: "running",
              updatedAt: NOW_ISO,
              sequence: 4,
            },
          ],
          revision: 6,
        }),
      );
      await waitForLayout();
      await expect.element(page.getByTestId("device-panel")).not.toBeInTheDocument();
      await mounted.setViewport(WIDE_FOOTER_VIEWPORT);
      await expect
        .element(page.getByRole("tab", { name: "Device", exact: true }))
        .toHaveAttribute("aria-selected", "true");
      await expect
        .element(page.getByTestId("device-agent-activity-line"))
        .toHaveTextContent("Agent typing");
    } finally {
      await mounted.cleanup();
    }
  });
});
