import {
  ORCHESTRATION_WS_METHODS,
  GENERAL_CHATS_PROJECT_ID,
  MessageId,
  OrchestrationDispatchCommandError,
  ProviderInstanceId,
  type SideTurnId,
  type ThreadId,
  type ThreadParticipantId,
  type TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import * as Effect from "effect/Effect";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { CLIENT_SETTINGS_STORAGE_KEY } from "../clientPersistenceStorage";
import { useChatFindStore } from "../chatFindStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { getClientSettings, updateSettings } from "../hooks/useSettings";
import { nextFrames, readAfterEachPaint } from "../lib/frameProbe.browser-harness";
import { isMacPlatform } from "../lib/utils";
import { useStore } from "../store";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";

import { DEFAULT_CLIENT_SETTINGS } from "@threadlines/contracts/settings";
import {
  THREAD_ID,
  THREAD_TITLE,
  PROJECT_ID,
  SECOND_PROJECT_ID,
  LOCAL_ENVIRONMENT_ID,
  REMOTE_ENVIRONMENT_ID,
  injectRemoteEnvironmentProjects,
  projectRepositoryIdentity,
  withProjectRepository,
  THREAD_REF,
  THREAD_KEY,
  markThreadDoneInTest,
  UUID_ROUTE_RE,
  PROJECT_LOGICAL_KEY,
  NOW_ISO,
  wsRequests,
  DEFAULT_VIEWPORT,
  isoAt,
  createSnapshotForTargetUser,
  addThreadToSnapshot,
  setSidebarThreadWork,
  waitForThreadDetailLoaded,
  draftIdFromPath,
  draftThreadIdFor,
  serverThreadPath,
  materializePromotedDraftThreadViaDomainEvent,
  setPromotedServerThreadRunningViaDomainEvent,
  addPromotedServerUserMessageViaDomainEvent,
  startPromotedServerTurnViaDomainEvent,
  waitForLayout,
  waitForElement,
  waitForURL,
  waitForComposerEditor,
  waitForServerConfigToApply,
  withCodexModels,
  sendShellThreadUpsert,
  withPrimaryCapabilities,
  mountChatView,
  fixture,
  rpcHarness,
  toShellSnapshot,
  registerChatViewSuiteHooks,
  openCommandPaletteCommands,
} from "./ChatView.browser-harness";
import { preloadInboxListDrags } from "./sidebar/InboxLiveList";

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

function withQuietProjects(
  snapshot: ReturnType<typeof createSnapshotForTargetUser>,
  titles: readonly string[],
): ReturnType<typeof createSnapshotForTargetUser> {
  const template = snapshot.projects[0]!;
  return {
    ...snapshot,
    projects: [
      ...snapshot.projects,
      ...titles.map((title, index) => ({
        ...template,
        id: `project-quiet-${index + 1}` as typeof template.id,
        title,
        workspaceRoot: `/repo/quiet/${title}`,
      })),
    ],
  };
}

describe("ChatView (full app): sidebar", () => {
  registerChatViewSuiteHooks();

  function withThreadBranch(
    snapshot: ReturnType<typeof createSnapshotForTargetUser>,
    branch: string,
  ): ReturnType<typeof createSnapshotForTargetUser> {
    return {
      ...snapshot,
      threads: snapshot.threads.map((thread) =>
        thread.id === THREAD_ID ? { ...thread, branch } : thread,
      ),
    };
  }

  it("lists projects A to Z in the sidebar and project pickers while keeping Home's map and default target on recent activity", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withProjectRepository(
        withQuietProjects(
          createSnapshotForTargetUser({
            targetMessageId: "msg-project-order" as MessageId,
            targetText: "project order",
          }),
          ["Studio 10", "studio 2", "Alpha"],
        ),
      ),
    });

    try {
      await page.getByTestId("inbox-scope-trigger").click();
      const names = ["Alpha", "Project", "studio 2", "Studio 10"];
      const options = page.getByRole("menuitemcheckbox");
      for (const [index, name] of names.entries()) {
        await expect.element(options.nth(index)).toMatchTextContent(name);
      }
      await userEvent.keyboard("{Escape}");

      const target = page.getByRole("heading", { name: /What's next in/ }).getByRole("button");
      const folders = () =>
        Array.from(document.querySelectorAll("[data-project-picker-row]"), (row) =>
          row.getAttribute("title"),
        );
      const alpha = "/repo/quiet/Alpha";
      const project = "/repo/project";
      const two = "/repo/quiet/studio 2";
      const ten = "/repo/quiet/Studio 10";

      // The draft still starts in Project, even though Alpha sorts first.
      await page.getByTestId("new-thread-button").click();
      await expect.element(target).toHaveAccessibleName("Project");
      await target.click();
      await expect.element(page.getByText("Switch project", { exact: true })).toBeVisible();
      await expect.poll(folders).toEqual([alpha, project, two, ten]);
      await page.getByRole("menuitem", { name: "studio 2", exact: true }).click();
      await expect.element(target).toHaveAccessibleName("studio 2");

      // Home keeps Project on top of the workspace map and as the default target,
      // while its Aim at a project menu also lists projects A to Z.
      await mounted.router.navigate({ to: "/" });
      await expect.element(target).toHaveAccessibleName("Project");
      await expect
        .element(page.getByTestId("workspace-map-project").first())
        .toHaveAccessibleName("Open Project");
      await target.click();
      await expect.element(page.getByText("Aim at a project", { exact: true })).toBeVisible();
      await expect.poll(folders).toEqual([alpha, project, two, ten]);

      // Dragging inside the picker customizes the picker without reordering Home
      // or changing the default new-thread project.
      await userEvent.dragAndDrop(
        page.getByRole("menuitem", { name: "Studio 10" }),
        page.getByRole("menuitem", { name: "Alpha" }),
      );
      await expect.poll(folders).toEqual([ten, alpha, project, two]);
      await expect
        .element(page.getByTestId("workspace-map-project").first())
        .toHaveAccessibleName("Open Project");
      await userEvent.keyboard("{Escape}");

      await page.getByTestId("new-thread-button").click();
      await expect.element(target).toHaveAccessibleName("Project");
      await target.click();
      await expect.poll(folders).toEqual([ten, alpha, project, two]);

      // A pin on a second checkout brings the single grouped row to the top.
      injectRemoteEnvironmentProjects(REMOTE_ENVIRONMENT_ID, [
        {
          id: PROJECT_ID,
          name: "Other checkout",
          cwd: "/remote/project",
          repositoryIdentity: projectRepositoryIdentity({ rootPath: "/remote/project" }),
        },
      ]);
      useUiStateStore.getState().setProjectPinned(["/remote/project"], true);
      await expect.poll(folders).toEqual([project, ten, alpha, two]);
      await page.getByTestId("project-picker-reset-order").click();
      await expect.poll(folders).toEqual([project, alpha, two, ten]);
    } finally {
      useUiStateStore.getState().setProjectPinned(["/remote/project"], false);
      await mounted.cleanup();
    }
  });

  it("narrows the live list from the scope menu and keeps the project name on its rows", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withThreadBranch(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-scope-target" as MessageId,
          targetText: "scope target",
        }),
        "feature/scope-test",
      ),
    });

    try {
      const threadRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${THREAD_ID}"]`),
        "Unable to find thread row.",
      );
      // Unscoped: the row names its project and the branch the thread pinned.
      expect(threadRow.textContent).toContain("Project");
      expect(threadRow.textContent).toContain("feature/scope-test");

      await page.getByTestId("inbox-scope-trigger").click();
      await page.getByTestId(`inbox-scope-${PROJECT_LOGICAL_KEY}`).click();

      await vi.waitFor(
        () => {
          expect(useUiStateStore.getState().inboxProjectScopeKeys).toEqual([PROJECT_LOGICAL_KEY]);
          expect(
            document.querySelector("[data-testid='inbox-scope-trigger']")?.textContent,
          ).toContain("Project");
          const scopedRow = document.querySelector<HTMLElement>(
            `[data-testid="thread-row-${THREAD_ID}"]`,
          );
          expect(scopedRow).not.toBeNull();
          // Scoped: the row still names its project; the menu that says what
          // the list is narrowed to is out of sight while you read the rows.
          expect(
            scopedRow?.querySelector(`[data-testid="thread-detail-${THREAD_ID}"]`)?.textContent,
          ).toContain("Project");
        },
        { timeout: 4_000, interval: 16 },
      );

      // Clicking it again takes it back out: the list is unscoped.
      await page.getByTestId(`inbox-scope-${PROJECT_LOGICAL_KEY}`).click();
      await vi.waitFor(
        () => {
          expect(useUiStateStore.getState().inboxProjectScopeKeys).toEqual([]);
        },
        { timeout: 4_000, interval: 16 },
      );
    } finally {
      useUiStateStore.getState().setInboxProjectScope([]);
      await mounted.cleanup();
    }
  });

  it("mutes a project's phone alerts from its menu and shows the way back", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-mute-target" as MessageId,
      targetText: "mute target",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        projects: snapshot.projects.map((project) => ({ ...project, phoneAlertsMuted: true })),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: {
            ...nextFixture.serverConfig.environment,
            capabilities: { repositoryIdentity: true, phoneAlertControls: true },
          },
        };
        nextFixture.welcome = {
          ...nextFixture.welcome,
          environment: {
            ...nextFixture.welcome.environment,
            capabilities: { repositoryIdentity: true, phoneAlertControls: true },
          },
        };
      },
    });
    try {
      await page.getByTestId("inbox-scope-trigger").click();
      await expect
        .element(page.getByTestId(`inbox-scope-muted-${PROJECT_LOGICAL_KEY}`))
        .toHaveAccessibleName("Phone alerts muted");

      await userEvent.hover(page.getByTestId(`inbox-scope-${PROJECT_LOGICAL_KEY}`));
      await page.getByTestId(`inbox-scope-actions-${PROJECT_LOGICAL_KEY}`).click();
      await expect
        .element(page.getByRole("button", { name: "Mute phone alerts", exact: true }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: "Unmute phone alerts" }).click();
      await vi.waitFor(() => {
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "project.meta.update" &&
              request.phoneAlertsMuted === false,
          ),
        ).toBe(true);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  // Scroll memory (threadScrollMemory): a chat left above the end opens there
  // again, from its first drawn frame; left at the end, or with news, it
  // opens at the end; a find target wins.
  const SCROLL_OTHER_THREAD = "thread-scroll-memory-other" as ThreadId;
  const mountTwoThreads = () =>
    mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-scroll-memory-target" as MessageId,
          targetText: "scroll memory target",
        }),
        SCROLL_OTHER_THREAD,
      ),
    });
  const chatList = () => document.querySelector<HTMLElement>('[data-chat-messages-list="true"]');
  const listAtEnd = (list: HTMLElement) =>
    list.scrollTop + list.clientHeight >= list.scrollHeight - 2;
  const rowTop = (list: HTMLElement, rowId: string) => {
    const row = list.querySelector(`[data-timeline-row-id="${rowId}"]`);
    return row === null ? null : row.getBoundingClientRect().top - list.getBoundingClientRect().top;
  };
  const firstRowInView = (list: HTMLElement) => {
    const listTop = list.getBoundingClientRect().top;
    return [...list.querySelectorAll<HTMLElement>("[data-timeline-row-id]")].find(
      (row) => row.getBoundingClientRect().bottom > listTop + 24,
    )?.dataset.timelineRowId;
  };
  const openThread = (
    mounted: Awaited<ReturnType<typeof mountTwoThreads>>,
    threadId: ThreadId,
    search?: Record<string, string>,
  ) =>
    mounted.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId },
      ...(search ? { search } : {}),
    });
  /** Opens the long chat at the end, then leaves it scrolled to its middle or its end. */
  const leaveLongChat = async (
    mounted: Awaited<ReturnType<typeof mountTwoThreads>>,
    where: "middle" | "end",
  ) => {
    const list = await waitForElement(chatList, "The chat should show its messages.");
    await vi.waitFor(() => expect(listAtEnd(list)).toBe(true), { timeout: 5_000 });
    if (where === "middle") {
      // Scrolled up by the wheel, as a reader leaves the end.
      for (let step = 0; step < 6; step += 1) {
        list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -300 }));
        list.scrollTop -= 300;
        await nextFrames(2);
      }
      await vi.waitFor(() => expect(listAtEnd(list)).toBe(false));
      await nextFrames(4);
    }
    const rowId = firstRowInView(list)!;
    const top = rowTop(list, rowId)!;
    await openThread(mounted, SCROLL_OTHER_THREAD);
    await vi.waitFor(() => expect(document.querySelector("[data-timeline-row-id]")).toBeNull());
    return { rowId, top };
  };

  it("remembers the live row and clears find and selection between two long chats", async () => {
    const snapshot = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-switch" as MessageId,
        targetText: "switch target",
      }),
      SCROLL_OTHER_THREAD,
    );
    const messages = snapshot.threads[0]!.messages.map((message) => ({
      ...message,
      id: MessageId.make(`other-${message.id}`),
    }));
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === SCROLL_OTHER_THREAD ? { ...thread, messages } : thread,
        ),
      },
    });
    try {
      const list = await waitForElement(chatList, "The chat should show its messages.");
      await vi.waitFor(() => expect(listAtEnd(list)).toBe(true), { timeout: 5_000 });
      useChatFindStore.getState().requestOpen();
      await expect.element(page.getByTestId("chat-find-input")).toBeVisible();
      const touch = new Touch({ identifier: 1, target: list, clientY: 300 });
      list.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch] }));
      list.scrollTop -= 450;
      await nextFrames(2);
      const rowId = firstRowInView(list)!;
      const top = rowTop(list, rowId)!;
      expect(listAtEnd(list)).toBe(false);
      await openThread(mounted, SCROLL_OTHER_THREAD);
      await vi.waitFor(
        () => {
          expect(rowTop(chatList()!, "other-msg-assistant-21")).not.toBeNull();
          expect(listAtEnd(chatList()!)).toBe(true);
          expect(useChatFindStore.getState().open).toBe(false);
        },
        { timeout: 5_000 },
      );
      await waitForLayout();
      const body = await waitForElement(
        () =>
          chatList()?.querySelector<HTMLElement>(
            '[data-transcript-message-id="other-msg-assistant-21"]',
          ) ?? null,
        "The other chat should show its last reply.",
      );
      body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      const text = document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode()!;
      window.getSelection()!.setBaseAndExtent(text, 0, text, text.textContent!.length);
      body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      const selectionActions = () => document.querySelector("[data-transcript-selection-popover]");
      await vi.waitFor(() => expect(selectionActions()).not.toBeNull(), { timeout: 5_000 });

      await openThread(mounted, THREAD_ID);
      await vi.waitFor(
        () => {
          expect(selectionActions()).toBeNull();
          const restored = rowTop(chatList()!, rowId);
          expect(restored).not.toBeNull();
          expect(Math.abs(restored! - top)).toBeLessThanOrEqual(2);
        },
        { timeout: 5_000 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a chat left at its end at the end, and one with news at the end too", async () => {
    const mounted = await mountTwoThreads();
    try {
      await leaveLongChat(mounted, "end");
      await openThread(mounted, THREAD_ID);
      await vi.waitFor(() => expect(listAtEnd(chatList()!)).toBe(true), { timeout: 5_000 });

      // Left mid-history, then it came to need the user while away.
      await leaveLongChat(mounted, "middle");
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, THREAD_ID, "needs-you");
      await openThread(mounted, THREAD_ID);
      await vi.waitFor(() => expect(listAtEnd(chatList()!)).toBe(true), { timeout: 5_000 });
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens at a find target rather than where the chat was left", async () => {
    const mounted = await mountTwoThreads();
    try {
      await leaveLongChat(mounted, "middle");
      await openThread(mounted, THREAD_ID, { focusMessageId: "msg-user-1", focusQuery: "" });
      await vi.waitFor(
        () => {
          const list = chatList()!;
          const top = rowTop(list, "msg-user-1");
          expect(top).not.toBeNull();
          // The target sits about a third of the way down, as find puts it.
          expect(top! / list.clientHeight).toBeGreaterThan(0.1);
          expect(top! / list.clientHeight).toBeLessThan(0.6);
        },
        { timeout: 5_000 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows the project's lead chat, and its menu stops it or names another thread instead", async () => {
    const otherThreadId = "thread-lead-other" as ThreadId;
    const withThreads = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-lead-target" as MessageId,
        targetText: "lead target",
      }),
      otherThreadId,
    );
    const capabilities = { repositoryIdentity: true, projectLead: true };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...withThreads,
        projects: withThreads.projects.map((project) => ({ ...project, leadThreadId: THREAD_ID })),
      },
      configureFixture: (nextFixture) => {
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
    const openRowMenu = async (threadId: ThreadId) => {
      const row = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${threadId}"]`),
        "The thread's sidebar row should be on screen.",
      );
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + 20,
          clientY: rect.top + 8,
        }),
      );
    };
    const leadSets = () =>
      wsRequests.flatMap((request) =>
        request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
        request.type === "project.lead.set"
          ? [request.threadId]
          : [],
      );

    try {
      // The lead's row carries its mark and comes first; the chat says what it is.
      await expect.element(page.getByTestId(`thread-lead-mark-${THREAD_ID}`)).toBeVisible();
      await expect.element(page.getByTestId("lead-chat-chip")).toBeVisible();
      const rowIds = [
        ...document.querySelectorAll<HTMLElement>('[data-testid^="thread-row-"]'),
      ].map((row) => row.dataset.testid);
      expect(rowIds[0]).toBe(`thread-row-${THREAD_ID}`);

      await openRowMenu(otherThreadId);
      await page
        .getByRole("button", {
          name: `Make this the lead chat instead of ${THREAD_TITLE}`,
          exact: true,
        })
        .click();
      await vi.waitFor(() => expect(leadSets()).toEqual([otherThreadId]));

      await openRowMenu(THREAD_ID);
      await page.getByRole("button", { name: "Stop using as lead chat", exact: true }).click();
      await vi.waitFor(() => expect(leadSets()).toEqual([otherThreadId, null]));

      // Another client makes the other thread the lead while this menu is
      // open: its "Stop using" must not turn into making this one the lead.
      await openRowMenu(THREAD_ID);
      const stop = page.getByRole("button", { name: "Stop using as lead chat", exact: true });
      await expect.element(stop).toBeVisible();
      const [project] = toShellSnapshot(fixture.snapshot).projects;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
        kind: "project-upserted",
        sequence: fixture.snapshot.snapshotSequence + 1,
        project: { ...project!, leadThreadId: otherThreadId },
      });
      await vi.waitFor(() =>
        expect(
          useStore.getState().environmentStateById[LOCAL_ENVIRONMENT_ID]?.projectById[PROJECT_ID]
            ?.leadThreadId,
        ).toBe(otherThreadId),
      );
      await stop.click();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(leadSets()).toEqual([otherThreadId, null]);
    } finally {
      await mounted.cleanup();
    }
  });

  /**
   * The open thread with one thread it started, on a computer that keeps a
   * lead chat, and no lead yet (or `lead` as the lead).
   */
  const mountFamily = async (lead: ThreadId | null) => {
    window.localStorage.removeItem(
      `threadlines:lead-chat-suggestion-dismissed:v1:${LOCAL_ENVIRONMENT_ID}:${PROJECT_ID}`,
    );
    const childId = "thread-lead-child" as ThreadId;
    const withChild = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-lead-family" as MessageId,
        targetText: "lead family",
      }),
      childId,
    );
    const capabilities = { repositoryIdentity: true, projectLead: true };
    return mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...withChild,
        projects: withChild.projects.map((project) => ({ ...project, leadThreadId: lead })),
        threads: withChild.threads.map((thread) =>
          thread.id === childId
            ? { ...thread, title: "Fix tests", parentThreadId: THREAD_ID, attachedToParent: true }
            : thread,
        ),
      },
      configureFixture: (nextFixture) => {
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
  };
  const leadSetsSent = () =>
    wsRequests.flatMap((request) =>
      request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
      request.type === "project.lead.set"
        ? [request.threadId]
        : [],
    );

  it("offers a thread running other threads as the lead, once, and says what a lead is", async () => {
    const mounted = await mountFamily(null);
    try {
      const suggestion = page.getByTestId("lead-chat-suggestion");
      await expect
        .element(suggestion)
        .toMatchTextContent(/This thread is running other threads\. Make it the lead chat/u);
      await page.getByTestId("lead-chat-suggestion-make").click();
      await vi.waitFor(() => expect(leadSetsSent()).toEqual([THREAD_ID]));
      await expect.element(suggestion).not.toBeInTheDocument();

      // Once it leads, its tab is the crown, and a press on it says what that means.
      const [project] = toShellSnapshot(fixture.snapshot).projects;
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeShell, {
        kind: "project-upserted",
        sequence: fixture.snapshot.snapshotSequence + 1,
        project: { ...project!, leadThreadId: THREAD_ID },
      });
      const leadTab = page.getByRole("tab", { name: `Lead: ${THREAD_TITLE}` });
      await expect.element(leadTab).toBeVisible();
      await leadTab.click();
      const card = page.getByTestId("lead-chat-card");
      await expect.element(card).toMatchTextContent(/Drop work here\./u);
      await card.getByTestId("lead-chat-card-stop").click();
      await vi.waitFor(() => expect(leadSetsSent()).toEqual([THREAD_ID, null]));
    } finally {
      await mounted.cleanup();
    }
  });

  it("deleting a thread with its threads leaves a child's terminal and draft to the server's answer", async () => {
    const childId = "thread-lead-child" as ThreadId;
    const childRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, childId);
    const mounted = await mountFamily(null);
    try {
      useComposerDraftStore.getState().setPrompt(childRef, "half-written reply");
      // The child is open while its parent is deleted from the sidebar.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: childId },
      });
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${childId}`),
        "The child should be open.",
      );
      const row = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${THREAD_ID}"]`),
        "The parent's sidebar row should be on screen.",
      );
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + 20,
          clientY: rect.top + 8,
        }),
      );
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByTestId("thread-delete-with-children").click();
      await page.getByTestId("thread-delete-confirm").click();
      // It names the threads the dialog counted, so the server deletes those
      // and keeps one started since; withChildren stays for an older server.
      await vi.waitFor(() => {
        expect(
          wsRequests.filter(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.delete",
          ),
        ).toEqual([
          expect.objectContaining({
            threadId: THREAD_ID,
            withChildren: true,
            alsoDelete: [childId],
          }),
        ]);
      });

      // The server decides which children go. This one is still here (it was
      // separated in the meantime), so nothing of it may be wiped locally.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(
        wsRequests.filter(
          (request) =>
            request.threadId === childId &&
            (request._tag === WS_METHODS.terminalClose ||
              (request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.session.stop")),
        ),
      ).toEqual([]);
      expect(useComposerDraftStore.getState().getComposerDraft(childRef)?.prompt).toBe(
        "half-written reply",
      );
      // Nor is its chat left: only the thread's real removal does that.
      expect(mounted.router.state.location.pathname.endsWith(`/${childId}`)).toBe(true);
      // The thread the user named is wound down here as before.
      expect(
        wsRequests.some(
          (request) =>
            request._tag === WS_METHODS.terminalClose &&
            request.threadId === THREAD_ID &&
            request.deleteHistory === true,
        ),
      ).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });

  // The server says it made the thread a moment before this app hears of it,
  // as a real one does: "New lead chat" must open it once it is here, and
  // stay there (the thread page goes home for a thread it does not know).
  const startsALeadChatFromTheProjectMenu = async (defaultAgent: "chosen" | "none") => {
    const capabilities = { repositoryIdentity: true, projectLead: true };
    const created: { threadId: ThreadId; model: string }[] = [];
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-lead-target" as MessageId,
        targetText: "new lead target",
      }),
      configureFixture: (nextFixture) => {
        withCodexModels(nextFixture);
        // An old pin from when the project was made: new threads ignore it.
        nextFixture.snapshot = {
          ...nextFixture.snapshot,
          projects: nextFixture.snapshot.projects.map((project) => ({
            ...project,
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-4.1",
            },
          })),
        };
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: { ...nextFixture.serverConfig.environment, capabilities },
          settings: {
            ...nextFixture.serverConfig.settings,
            newThreadModelSelection:
              defaultAgent === "chosen"
                ? { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" }
                : null,
          },
        };
        nextFixture.welcome = {
          ...nextFixture.welcome,
          environment: { ...nextFixture.welcome.environment, capabilities },
        };
      },
      resolveRpc: (body) => {
        if (
          body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand ||
          body.type !== "thread.create"
        ) {
          return undefined;
        }
        const threadId = body.threadId as ThreadId;
        created.push({ threadId, model: (body.modelSelection as { model: string }).model });
        setTimeout(() => {
          fixture.snapshot = addThreadToSnapshot(fixture.snapshot, threadId);
          sendShellThreadUpsert(threadId);
        }, 400);
        return { sequence: fixture.snapshot.snapshotSequence + 1 };
      },
    });
    const paths: string[] = [];
    const stop = readAfterEachPaint(() => paths.push(mounted.router.state.location.pathname));
    try {
      await page.getByTestId("inbox-scope-label").click();
      const projectItem = await waitForElement(
        () => document.querySelector<HTMLElement>('[role="menuitemcheckbox"]:not(:first-child)'),
        "The project list should name the project.",
      );
      const rect = projectItem.getBoundingClientRect();
      projectItem.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + 20,
          clientY: rect.top + 8,
        }),
      );
      await page.getByRole("button", { name: "New lead chat", exact: true }).click();
      await vi.waitFor(() => expect(created).toHaveLength(1), { timeout: 5_000 });
      const leadPath = `/${LOCAL_ENVIRONMENT_ID}/${created[0]!.threadId}`;
      await waitForURL(
        mounted.router,
        (pathname) => pathname === leadPath,
        "New lead chat should open the new lead.",
      );
      // Still there a while later, never sent home on the way.
      await new Promise((resolve) => setTimeout(resolve, 600));
      stop();
      expect(mounted.router.state.location.pathname).toBe(leadPath);
      expect(paths.indexOf(leadPath)).toBeGreaterThanOrEqual(0);
      expect(paths.slice(paths.indexOf(leadPath))).not.toContain("/");
      // The project list closed behind it.
      expect(document.querySelector('[role="menuitemcheckbox"]')).toBeNull();
      return created[0]!;
    } finally {
      stop();
      await mounted.cleanup();
    }
  };

  it("opens a new lead chat from the project menu once it has arrived, and stays there", async () => {
    expect((await startsALeadChatFromTheProjectMenu("chosen")).model).toBe("gpt-6-astra");
  });

  it("narrows the live list to rooms from the View button and marks it while it does", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-rooms-filter-target" as MessageId,
        targetText: "rooms filter target",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: { ...nextFixture.serverConfig.settings, enableRooms: true },
        };
      },
    });
    const threadRow = () => document.querySelector(`[data-testid="thread-row-${THREAD_ID}"]`);

    try {
      await waitForElement(threadRow, "Unable to find thread row.");

      const viewTrigger = () => document.querySelector('[data-testid="inbox-view-trigger"]');
      await page.getByTestId("inbox-view-trigger").click();
      await page.getByTestId("inbox-rooms-filter-only").click();
      await vi.waitFor(
        () => {
          // The fixture thread has no added agent, so it is not a room.
          expect(threadRow()).toBeNull();
          expect(viewTrigger()?.getAttribute("data-filtered")).toBe("true");
        },
        { timeout: 4_000, interval: 16 },
      );
      await expect.element(page.getByText("No active rooms")).toBeInTheDocument();

      await page.getByTestId("inbox-view-trigger").click();
      await page.getByTestId("inbox-rooms-filter-all").click();
      await vi.waitFor(
        () => {
          expect(threadRow()).not.toBeNull();
          expect(viewTrigger()?.hasAttribute("data-filtered")).toBe(false);
        },
        { timeout: 4_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("lists every open thread once, floats pins to the top, and refuses Done on active statuses", async () => {
    const pinnedThreadId = "thread-pinned-inbox" as ThreadId;
    const backgroundThreadId = "thread-background-inbox" as ThreadId;
    const completedThreadId = "thread-completed-inbox" as ThreadId;
    const settledThreadId = "thread-settled-inbox" as ThreadId;
    const runningSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-running-pin-test" as MessageId,
      targetText: "running pin target",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-running-pin-test" as TurnId,
    });
    const withPinnedThread = addThreadToSnapshot(
      addThreadToSnapshot(
        addThreadToSnapshot(
          addThreadToSnapshot(runningSnapshot, pinnedThreadId),
          backgroundThreadId,
        ),
        completedThreadId,
      ),
      settledThreadId,
    );
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...withPinnedThread,
        threads: withPinnedThread.threads.map((thread) =>
          thread.id === pinnedThreadId
            ? { ...thread, pinnedAt: NOW_ISO }
            : thread.id === backgroundThreadId
              ? {
                  ...thread,
                  latestTurn: {
                    turnId: "turn-background-inbox" as TurnId,
                    state: "completed",
                    requestedAt: NOW_ISO,
                    startedAt: NOW_ISO,
                    completedAt: NOW_ISO,
                    assistantMessageId: null,
                  },
                  session: thread.session
                    ? { ...thread.session, pendingBackgroundTaskCount: 1 }
                    : thread.session,
                }
              : thread.id === completedThreadId
                ? {
                    ...thread,
                    latestTurn: {
                      turnId: "turn-completed-inbox" as TurnId,
                      state: "completed",
                      requestedAt: NOW_ISO,
                      startedAt: NOW_ISO,
                      completedAt: NOW_ISO,
                      assistantMessageId: null,
                    },
                    lastSeenAt: "2026-01-01T00:00:00.000Z",
                  }
                : thread,
        ),
      },
    });

    try {
      const runningRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${THREAD_ID}"]`),
        "Unable to find the running thread's row.",
      );
      const pinnedRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${pinnedThreadId}"]`),
        "Unable to find the pinned thread's row.",
      );
      await waitForElement(
        () =>
          document.querySelector<HTMLElement>(`[data-testid="thread-row-${backgroundThreadId}"]`),
        "Unable to find the background thread's row.",
      );
      await waitForElement(
        () =>
          document.querySelector<HTMLElement>(`[data-testid="thread-row-${completedThreadId}"]`),
        "Unable to find the completed thread's row.",
      );
      await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${settledThreadId}"]`),
        "Unable to find the settled thread's row.",
      );

      expect(
        pinnedRow.compareDocumentPosition(runningRow) & Node.DOCUMENT_POSITION_FOLLOWING,
        "A pinned thread sorts above the rest of the live list.",
      ).toBeTruthy();
      expect(
        document.querySelectorAll(`[data-testid="thread-row-${THREAD_ID}"]`).length,
        "Each thread is drawn exactly once.",
      ).toBe(1);
      expect(
        document.querySelector(`[data-testid="thread-done-${THREAD_ID}"]`),
        "A running thread cannot be wrapped up.",
      ).toBeNull();
      expect(
        document.querySelector(`[data-testid="thread-done-${backgroundThreadId}"]`),
        "A background thread cannot be wrapped up before inspection.",
      ).toBeNull();
      expect(
        document.querySelector(`[data-testid="thread-done-${completedThreadId}"]`),
        "A completed-unseen thread cannot be wrapped up before inspection.",
      ).toBeNull();
      expect(
        document.querySelector(`[data-testid="thread-done-${settledThreadId}"]`),
        "A settled inspected thread offers Wrap up.",
      ).not.toBeNull();
      expect(
        document.querySelector(`[data-testid="thread-done-${pinnedThreadId}"]`),
        "A pinned thread never offers Wrap up; the pin means keep it here.",
      ).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["reply", "failed start"] as const)(
    "records the earlier %s as read while a scheduled check is still running",
    async (previous) => {
      const turnId = "turn-running-check" as TurnId;
      const messageId = MessageId.make("msg-running-check");
      const previousCompletedAt = previous === "reply" ? isoAt(-60) : null;
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: messageId,
        targetText: "check again",
        sessionStatus: "running",
        sessionActiveTurnId: turnId,
      });
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({
            ...thread,
            lastSeenAt: isoAt(-120),
            latestTurn: {
              turnId,
              state: "running",
              requestedAt: NOW_ISO,
              startedAt: NOW_ISO,
              completedAt: null,
              assistantMessageId: null,
            },
            scheduledAttention: {
              messageId,
              turnId,
              previousTurnId: "turn-earlier" as TurnId,
              previousStartedAt: isoAt(-90),
              previousUserMessageAt: isoAt(-90),
              previousCompletedAt,
              previousActivityAt: isoAt(-60),
              previousFailedAt: previous === "failed start" ? isoAt(-60) : null,
              quiet: false,
            },
          })),
        },
      });

      try {
        await vi.waitFor(
          () => {
            expect(wsRequests).toContainEqual(
              expect.objectContaining({
                _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
                type: "thread.seen.set",
                threadId: THREAD_ID,
                at: isoAt(-60),
              }),
            );
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("does not keep sending a visit the server will not take", async () => {
    // A computer that went to sleep fails every command at once. The failed
    // visit used to un-mark the thread, which sent the visit again: about 85
    // commands a second until the window stopped answering.
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-unseen-visit" as MessageId,
      targetText: "unseen visit target",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          latestTurn: {
            turnId: "turn-unseen-visit" as TurnId,
            state: "completed",
            requestedAt: NOW_ISO,
            startedAt: NOW_ISO,
            completedAt: NOW_ISO,
            assistantMessageId: null,
          },
          lastSeenAt: "2026-01-01T00:00:00.000Z",
        })),
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand && body.type === "thread.seen.set"
          ? Effect.fail(
              new OrchestrationDispatchCommandError({ message: "The computer is not answering." }),
            )
          : undefined,
    });

    try {
      const visits = () =>
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.seen.set",
        );
      await vi.waitFor(
        () => {
          expect(visits().length).toBeGreaterThan(0);
        },
        { timeout: 8_000, interval: 16 },
      );
      // Long enough for a loop to show itself many times over. A thread list
      // arriving in that time may offer the visit again, a few times at most.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(visits().length).toBeLessThanOrEqual(4);
    } finally {
      await mounted.cleanup();
    }
  });

  it("groups the thread menu, renames from the palette through a dialog, and wraps up a selection by the inbox's rules", async () => {
    const pinnedThreadId = "thread-menu-pinned" as ThreadId;
    const settledThreadId = "thread-menu-settled" as ThreadId;
    const withThreads = addThreadToSnapshot(
      addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-thread-menu" as MessageId,
          targetText: "thread menu",
        }),
        pinnedThreadId,
      ),
      settledThreadId,
    );
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...withThreads,
        threads: withThreads.threads.map((thread) =>
          thread.id === pinnedThreadId ? { ...thread, pinnedAt: NOW_ISO } : thread,
        ),
      },
    });

    try {
      // The row's menu: the thread's own actions, then groups ending in
      // Archive and Delete.
      const row = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${THREAD_ID}"]`),
        "The thread's sidebar row should be on screen.",
      );
      const rect = row.getBoundingClientRect();
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + 20,
          clientY: rect.top + 8,
        }),
      );
      for (const label of ["Rename", "Pin", "Mark unread", "Copy path", "Archive", "Delete"]) {
        await expect.element(page.getByRole("button", { name: label, exact: true })).toBeVisible();
      }
      expect(document.querySelectorAll('[role="separator"]').length).toBeGreaterThanOrEqual(2);
      await userEvent.keyboard("{Escape}");

      // The palette's Rename asks in a dialog, and saving sends the new name.
      await openCommandPaletteCommands();
      await page.getByTestId("command-palette").getByText("Rename thread", { exact: true }).click();
      const input = page.getByTestId("thread-rename-input");
      await expect.element(input).toHaveValue(THREAD_TITLE);
      await input.fill("Renamed from the palette");
      await page.getByTestId("thread-rename-save").click();
      await vi.waitFor(() => {
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.meta.update" &&
              request.title === "Renamed from the palette",
          ),
        ).toBe(true);
      });
      await expect.element(page.getByTestId("thread-rename-dialog")).not.toBeInTheDocument();

      // Wrap up over a selection skips what its own menu wouldn't wrap up:
      // the pinned thread stays where it is.
      const keyOf = (threadId: ThreadId) =>
        scopedThreadKey(scopeThreadRef(LOCAL_ENVIRONMENT_ID, threadId));
      useThreadSelectionStore.getState().toggleThread(keyOf(pinnedThreadId));
      useThreadSelectionStore.getState().toggleThread(keyOf(settledThreadId));
      const settledRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${settledThreadId}"]`),
        "The settled thread's row should be on screen.",
      );
      const settledRect = settledRow.getBoundingClientRect();
      settledRow.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: settledRect.left + 20,
          clientY: settledRect.top + 8,
        }),
      );
      await page.getByRole("button", { name: "Wrap up (2)", exact: true }).click();
      const wrapped = () =>
        wsRequests.flatMap((request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.done-override.set"
            ? [request.threadId]
            : [],
        );
      await vi.waitFor(() => {
        expect(wrapped()).toEqual([settledThreadId]);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("counts general chats on the rail, keeps them out of the inbox, and selects General Chats while one is open", async () => {
    const workingChatId = "thread-general-chat-working" as ThreadId;
    const askingChatId = "thread-general-chat-asking" as ThreadId;
    const withChats = addThreadToSnapshot(
      addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-general-chat-rail" as MessageId,
          targetText: "general chat rail target",
        }),
        workingChatId,
      ),
      askingChatId,
    );
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...withChats,
        projects: [
          ...withChats.projects,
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
        threads: withChats.threads.map((thread) =>
          thread.id === workingChatId
            ? {
                ...thread,
                projectId: GENERAL_CHATS_PROJECT_ID,
                title: "Best way to store passkeys",
              }
            : thread.id === askingChatId
              ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Draft reply" }
              : thread,
        ),
      },
    });

    try {
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingChatId, "working");
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, askingChatId, "needs-you");
      const chatsButton = page.getByTestId("rail-chats");
      // Beside the threads list, the chats' work shows on the rail.
      await expect.element(chatsButton.getByTestId("rail-needs-you-badge")).toMatchTextContent("1");
      await expect.element(page.getByTestId("rail-chats-working")).toMatchTextContent("1");
      // The inbox's own counts leave them out.
      expect(
        document.querySelector('[data-testid="rail-threads"] [data-testid="rail-needs-you-badge"]'),
      ).toBeNull();
      expect(document.querySelector(`[data-testid="thread-row-${workingChatId}"]`)).toBeNull();

      // The count is part of the button: clicking it goes where the icon does.
      // Settings stays on screen on a small laptop with large text.
      await mounted.setViewport({ ...DEFAULT_VIEWPORT, width: 854, height: 480 });
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="rail-settings"]')!.getBoundingClientRect().bottom,
        ).toBeLessThanOrEqual(480),
      );
      await mounted.setViewport(DEFAULT_VIEWPORT);
      await page.getByTestId("rail-chats-working").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === "/chats",
        "General Chats should open the chats page.",
      );
      // The chats are the list beside the rail; the page offers to start one.
      await expect.element(page.getByTestId("chats-view-new-chat")).toBeVisible();
      await expect
        .element(
          page
            .getByTestId("chats-list-row")
            .filter({ hasText: "Best way to store passkeys" })
            .getByTestId("chats-list-row-status"),
        )
        .toMatchTextContent(/^working/);
      // The working count stays on the rail even while the chats list is open.
      await expect.element(page.getByTestId("rail-chats-working")).toMatchTextContent("1");

      await page.getByTestId("chats-list-row").filter({ hasText: "Draft reply" }).click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${askingChatId}`),
        "A chat row should open its chat.",
      );
      await expect.element(chatsButton).toHaveAttribute("aria-current", "page");
      expect(
        document.querySelector('[data-testid="rail-threads"]')?.getAttribute("aria-current"),
      ).toBeNull();
      // The open chat stays listed beside it, marked as the one on screen.
      await expect
        .element(page.getByTestId("chats-list-row").filter({ hasText: "Draft reply" }))
        .toHaveAttribute("aria-current", "page");
    } finally {
      await mounted.cleanup();
    }
  });

  it("lists general chats in a section of Threads when set to, opens it from the old page's address, and switching back restores the page", async () => {
    const workingChatId = "thread-general-chat-section-working" as ThreadId;
    const askingChatId = "thread-general-chat-section-asking" as ThreadId;
    const withChats = addThreadToSnapshot(
      addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-general-chat-section" as MessageId,
          targetText: "general chat section target",
        }),
        workingChatId,
      ),
      askingChatId,
    );
    localStorage.setItem(
      CLIENT_SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_CLIENT_SETTINGS, generalChatsPlacement: "threads" }),
    );
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...withChats,
        projects: [
          ...withChats.projects,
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
        threads: withChats.threads.map((thread) =>
          thread.id === workingChatId
            ? {
                ...thread,
                projectId: GENERAL_CHATS_PROJECT_ID,
                title: "Best way to store passkeys",
              }
            : thread.id === askingChatId
              ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID, title: "Draft reply" }
              : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "thread.next",
              shortcut: {
                key: "]",
                metaKey: false,
                ctrlKey: false,
                shiftKey: true,
                altKey: false,
                modKey: true,
              },
              whenAst: { type: "not", node: { type: "identifier", name: "terminalFocus" } },
            },
          ],
        };
      },
    });
    const useMetaForMod = isMacPlatform(navigator.platform);
    const pressNext = () =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "}",
          code: "BracketRight",
          shiftKey: true,
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );

    try {
      const projectThreadPath = mounted.router.state.location.pathname;
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingChatId, "working");
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, askingChatId, "needs-you");
      // No General Chats button: Threads carries what the chats need.
      const threadsButton = page.getByTestId("rail-threads");
      await expect
        .element(threadsButton.getByTestId("rail-needs-you-badge"))
        .toMatchTextContent("1");
      expect(document.querySelector('[data-testid="rail-chats"]')).toBeNull();

      // The chats sit open at the foot of the thread list, beside the project's threads.
      const toggle = page.getByTestId("inbox-chats-toggle");
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      await expect.element(page.getByTestId(`thread-row-${THREAD_ID}`)).toBeVisible();
      const liveStatus = page
        .getByTestId("chats-list-row")
        .filter({ hasText: "Best way to store passkeys" })
        .getByTestId("chats-list-row-status");
      await expect.element(liveStatus).toMatchTextContent(/^working/);
      await expect.element(page.getByTestId("inbox-chats-new-chat")).toBeVisible();

      // A chat takes a dropped picture into its draft, as a project's thread does.
      const askingRow = page.getByTestId("chats-list-row").filter({ hasText: "Draft reply" });
      const askingElement = askingRow.element();
      const files = new DataTransfer();
      files.items.add(new File(["shot"], "shot.png", { type: "image/png" }));
      const holdOver = { bubbles: true, cancelable: true, dataTransfer: files };
      askingElement.dispatchEvent(new DragEvent("dragover", holdOver));
      await expect
        .element(page.getByTestId("chats-list"))
        .toMatchTextContent(/Drop to add it to the draft/);
      askingElement.dispatchEvent(new DragEvent("drop", holdOver));
      await expect.element(askingRow).toBeVisible();
      await vi.waitFor(() =>
        expect(
          useComposerDraftStore
            .getState()
            .getComposerDraft(scopeThreadRef(LOCAL_ENVIRONMENT_ID, askingChatId))
            ?.attachments.map(({ name }) => name),
        ).toEqual(["shot.png"]),
      );

      // The row shows both states. Count the chat once under needs you.
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingChatId, "working", {
        hasPendingUserInput: true,
        hasBlockingUserInput: false,
      });
      await expect.element(liveStatus).toMatchTextContent(/^working.*input$/);
      await expect
        .element(threadsButton.getByTestId("rail-needs-you-badge"))
        .toMatchTextContent("2");

      // Folded, the header says what the hidden chats are doing.
      await toggle.click();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      expect(document.querySelector('[data-testid="chats-list-row"]')).toBeNull();
      await expect
        .element(page.getByTestId("inbox-chats-folded"))
        .toMatchTextContent(/^2 need you$/);
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, workingChatId, "working", {
        hasPendingUserInput: false,
      });
      await expect
        .element(page.getByTestId("inbox-chats-folded"))
        .toMatchTextContent(/1 needs you.*1 working/);
      // Starting a chat needs no unfolding.
      await expect.element(page.getByTestId("inbox-chats-new-chat")).toBeVisible();

      // The palette opens the section where the user is, adding no step to Back.
      const historyLength = window.history.length;
      await openCommandPaletteCommands();
      await page
        .getByTestId("command-palette")
        .getByText("Open general chats", { exact: true })
        .click();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      expect(mounted.router.state.location.pathname).toBe(projectThreadPath);
      expect(window.history.length).toBe(historyLength);
      await toggle.click();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");

      // The old page's address opens Threads with the section open.
      await mounted.router.navigate({ to: "/chats" });
      await waitForURL(
        mounted.router,
        (pathname) => pathname !== "/chats",
        "The old General Chats address should open Threads.",
      );
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      await expect.element(threadsButton).toHaveAttribute("aria-current", "page");

      // Next walks the list as it reads: from the last project thread into the chats.
      pressNext();
      await waitForURL(
        mounted.router,
        (pathname) =>
          pathname.endsWith(`/${workingChatId}`) || pathname.endsWith(`/${askingChatId}`),
        "Next should step from the project's thread into the open section.",
      );

      await page.getByTestId("chats-list-row").filter({ hasText: "Draft reply" }).click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${askingChatId}`),
        "A chat row should open its chat.",
      );
      // A chat is part of Threads here.
      await expect.element(threadsButton).toHaveAttribute("aria-current", "page");
      await expect
        .element(page.getByTestId("chats-list-row").filter({ hasText: "Draft reply" }))
        .toHaveAttribute("aria-current", "page");

      // Back to its own page: the button returns, selected for the open chat,
      // and the section leaves the thread list.
      updateSettings({ generalChatsPlacement: "page" });
      await expect.element(page.getByTestId("rail-chats")).toHaveAttribute("aria-current", "page");
      await expect.element(page.getByTestId("inbox-chats-shelf")).not.toBeInTheDocument();
      await expect
        .element(page.getByTestId("chats-list-row").filter({ hasText: "Draft reply" }))
        .toHaveAttribute("aria-current", "page");
      // Threads goes back to project work, not to the chat opened from it.
      await threadsButton.click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname === projectThreadPath,
        "Threads should return to the last project thread once the chats have their page.",
      );
    } finally {
      localStorage.removeItem(CLIENT_SETTINGS_STORAGE_KEY);
      await mounted.cleanup();
    }
  });

  it("steps between general chats with the next and previous shortcuts, and dots an unread one on the rail", async () => {
    // Same timestamps, so the chats page and the shortcuts order them c, b, a.
    const chatA = "thread-chat-traverse-a" as ThreadId;
    const chatB = "thread-chat-traverse-b" as ThreadId;
    const chatC = "thread-chat-traverse-c" as ThreadId;
    const base = [chatA, chatB, chatC].reduce(
      addThreadToSnapshot,
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-chat-traversal" as MessageId,
        targetText: "chat traversal",
      }),
    );
    const traversalKeybinding = (command: "thread.next" | "thread.previous", key: string) =>
      ({
        command,
        shortcut: {
          key,
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: false,
          modKey: true,
        },
        whenAst: { type: "not", node: { type: "identifier", name: "terminalFocus" } },
      }) as const;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      initialPath: `/${LOCAL_ENVIRONMENT_ID}/${chatB}`,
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
          thread.id === chatA || thread.id === chatB || thread.id === chatC
            ? { ...thread, projectId: GENERAL_CHATS_PROJECT_ID }
            : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            traversalKeybinding("thread.next", "]"),
            traversalKeybinding("thread.previous", "["),
          ],
        };
      },
    });
    const useMetaForMod = isMacPlatform(navigator.platform);
    const press = (direction: "next" | "previous") =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: direction === "next" ? "}" : "{",
          code: direction === "next" ? "BracketRight" : "BracketLeft",
          shiftKey: true,
          metaKey: useMetaForMod,
          ctrlKey: !useMetaForMod,
          bubbles: true,
          cancelable: true,
        }),
      );

    try {
      await waitForServerConfigToApply();
      // An answer finishes on a chat that is not open, after the app loaded.
      const answer = {
        turnId: "turn-chat-traverse-c" as TurnId,
        state: "completed",
        requestedAt: NOW_ISO,
        startedAt: NOW_ISO,
        completedAt: new Date(Date.now() + 60_000).toISOString(),
        assistantMessageId: null,
      } as const;
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, chatC, "working", {
        session: null,
        latestTurn: answer,
      });
      // Opening the chat loads the same answer, so only reading it clears the dot.
      fixture.snapshot = {
        ...fixture.snapshot,
        threads: fixture.snapshot.threads.map((thread) =>
          thread.id === chatC ? { ...thread, latestTurn: answer } : thread,
        ),
      };
      const chatsButton = page.getByTestId("rail-chats");
      // An unread answer shows as a blue dot on the rail even while the chats
      // list is open, with no needs-you count: nothing waits on the user.
      await vi.waitFor(() => {
        expect(
          document.querySelectorAll('[data-testid="chats-list-row"][data-unread]'),
        ).toHaveLength(1);
      });
      await expect.element(chatsButton.getByTestId("rail-unread-dot")).toBeVisible();
      expect(
        document.querySelector('[data-testid="rail-chats"] [data-testid="rail-needs-you-badge"]'),
      ).toBeNull();
      expect(
        document.querySelector('[data-testid="rail-threads"] [data-testid="rail-unread-dot"]'),
      ).toBeNull();
      // Hiding the list keeps the dot visible until the chat is opened.
      await page.getByTestId("titlebar-sidebar-toggle").click();
      await vi.waitFor(() => {
        expect(useUiStateStore.getState().sidebarListOpen).toBe(false);
      });
      await expect.element(chatsButton.getByTestId("rail-unread-dot")).toBeVisible();

      // From a chat, the shortcuts walk the chats, never into the inbox.
      press("next");
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${chatA}`),
        "Next should open the older chat.",
      );
      await waitForLayout();
      press("next");
      press("previous");
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${chatB}`),
        "Next past the last chat stays put; previous steps back.",
      );
      await waitForLayout();
      press("previous");
      await waitForURL(
        mounted.router,
        (pathname) => pathname.endsWith(`/${chatC}`),
        "Previous should open the newer chat.",
      );
      // Opening it reads the answer: the dot goes.
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-testid="rail-chats"] [data-testid="rail-unread-dot"]'),
        ).toBeNull();
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("groups the inbox by project with families under their parent, and folds a group", async () => {
    const otherProjectThreadId = "thread-group-other-project" as ThreadId;
    const childThreadId = "thread-group-child" as ThreadId;
    const base = addThreadToSnapshot(
      addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-inbox-groups" as MessageId,
          targetText: "inbox groups",
        }),
        otherProjectThreadId,
      ),
      childThreadId,
    );
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            ...base.projects[0]!,
            id: SECOND_PROJECT_ID,
            title: "Second project",
            workspaceRoot: "/repo/second-project",
          },
        ],
        threads: base.threads.map((thread) =>
          thread.id === otherProjectThreadId
            ? { ...thread, projectId: SECOND_PROJECT_ID, title: "Second project thread" }
            : thread,
        ),
      },
    });

    try {
      // A thread the other project's thread started, filed under the first
      // project: it travels with its parent.
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, childThreadId, "working", {
        parentThreadId: otherProjectThreadId,
        attachedToParent: true,
        title: "Child thread",
      });
      updateSettings({ sidebarGrouping: "project" });
      const headers = () =>
        Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="inbox-group-project:"]'));
      await vi.waitFor(() => expect(headers()).toHaveLength(2));
      const secondHeader = headers().find((header) =>
        header.textContent?.includes("Second project"),
      )!;
      // The family's work counts on its parent's group.
      expect(secondHeader.textContent).toContain("1 working");
      const listed = Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-testid="inbox-thread-list"] [data-testid^="inbox-group-"], [data-testid="inbox-thread-list"] [data-testid^="thread-row-"]',
        ),
      ).map((element) => element.dataset.testid);
      const parentIndex = listed.indexOf(`thread-row-${otherProjectThreadId}`);
      expect(listed[parentIndex - 1]).toBe(secondHeader.dataset.testid);
      // The child folds into its parent's family line rather than standing
      // in its own project's group.
      await expect.element(page.getByTestId(`thread-family-${otherProjectThreadId}`)).toBeVisible();
      expect(listed).not.toContain(`thread-row-${childThreadId}`);

      secondHeader.click();
      await expect
        .element(page.getByTestId(`thread-row-${otherProjectThreadId}`))
        .not.toBeInTheDocument();
      expect(useUiStateStore.getState().collapsedInboxGroups).toEqual({
        [secondHeader.dataset.testid!.slice("inbox-group-".length)]: true,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("puts a thread under another one when it is dropped there, with its own project's mark, and Undo takes it out", async () => {
    const releaseId = "thread-drag-release" as ThreadId;
    const designId = "thread-drag-design" as ThreadId;
    const base = addThreadToSnapshot(
      addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-thread-drag" as MessageId,
          targetText: "thread drag",
        }),
        releaseId,
      ),
      designId,
    );
    const moves: Array<Record<string, unknown>> = [];
    // The list fetches these once it has drawn; here the drag comes straight after.
    await preloadInboxListDrags();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        projects: [
          ...base.projects,
          {
            ...base.projects[0]!,
            id: SECOND_PROJECT_ID,
            title: "Second project",
            workspaceRoot: "/repo/second-project",
          },
        ],
        threads: base.threads.map((thread) =>
          thread.id === designId
            ? { ...thread, projectId: SECOND_PROJECT_ID, title: "Design the page" }
            : thread.id === releaseId
              ? { ...thread, title: "Ship the release" }
              : thread,
        ),
      },
      configureFixture: (nextFixture) =>
        withPrimaryCapabilities(nextFixture, { threadPlacement: true }),
      // The server's answer: the thread's new place, on the shell stream.
      resolveRpc: (body) => {
        if (
          body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand ||
          body.type !== "thread.place"
        ) {
          return undefined;
        }
        moves.push(body);
        const underThreadId = body.underThreadId as ThreadId | null;
        fixture.snapshot = {
          ...fixture.snapshot,
          snapshotSequence: fixture.snapshot.snapshotSequence + 1,
          threads: fixture.snapshot.threads.map((thread) =>
            thread.id === designId ? { ...thread, placedUnderThreadId: underThreadId } : thread,
          ),
        };
        sendShellThreadUpsert(designId);
        return { sequence: fixture.snapshot.snapshotSequence };
      },
    });
    const pointer = (type: string, target: Element) => {
      const box = target.getBoundingClientRect();
      return new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: "mouse",
        clientX: box.left + box.width / 2,
        clientY: box.top + box.height / 2,
      });
    };

    try {
      await waitForServerConfigToApply();
      const release = page.getByTestId(`thread-row-${releaseId}`);
      const design = page.getByTestId(`thread-row-${designId}`);
      await expect.element(design).toBeVisible();
      design.element().dispatchEvent(pointer("pointerdown", design.element()));
      window.dispatchEvent(pointer("pointermove", release.element()));
      await expect.element(release).toMatchTextContent("Drop to put it under this thread");
      window.dispatchEvent(pointer("pointerup", release.element()));

      // Under it, open to show it, and marked with the project it is from.
      await expect.element(page.getByTestId(`child-row-${designId}`)).toBeVisible();
      await expect
        .element(page.getByTestId(`child-project-${designId}`))
        .toHaveAccessibleName("Second project");
      await expect.element(design).not.toBeInTheDocument();
      expect(moves).toEqual([
        expect.objectContaining({
          threadId: designId,
          underThreadId: releaseId,
          childOrder: [designId],
        }),
      ]);

      const undo = page.getByTestId("swipe-undo-bar");
      await expect.element(undo).toMatchTextContent(/Put under Ship the release/);
      await undo.getByRole("button", { name: "Undo" }).click();
      await expect.element(design).toBeVisible();
      expect(moves[1]).toMatchObject({ threadId: designId, underThreadId: null });
    } finally {
      await mounted.cleanup();
    }
  });

  it("adds a picture dropped on a thread's row to its draft, beside what is there, and sends nothing", async () => {
    const releaseId = "thread-picture-release" as ThreadId;
    const releaseRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, releaseId);
    const base = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-picture-drag" as MessageId,
        targetText: "picture drag",
      }),
      releaseId,
    );
    await preloadInboxListDrags();
    const draft = (ref: typeof releaseRef) =>
      useComposerDraftStore.getState().getComposerDraft(ref);
    const picture = (id: string) => {
      const data = new File([id], `${id}.png`, { type: "image/png" });
      return {
        type: "image" as const,
        id,
        name: data.name,
        mimeType: data.type,
        sizeBytes: data.size,
        previewUrl: URL.createObjectURL(data),
        file: data,
      };
    };
    useComposerDraftStore.getState().setPrompt(releaseRef, "Use these for the post");
    useComposerDraftStore.getState().addAttachments(releaseRef, [picture("logo")]);
    useComposerDraftStore.getState().addAttachments(THREAD_REF, [picture("shot")]);
    const mounted = await mountChatView({ viewport: DEFAULT_VIEWPORT, snapshot: base });

    try {
      await waitForServerConfigToApply();
      const release = page.getByTestId(`thread-row-${releaseId}`);
      const own = page.getByTestId(`thread-row-${THREAD_ID}`);
      await expect.element(release).toBeVisible();
      const drag = (type: string, target: Element, dataTransfer: DataTransfer) => {
        const box = target.getBoundingClientRect();
        target.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer,
            clientX: box.left + box.width / 2,
            clientY: box.top + box.height / 2,
          }),
        );
      };
      const shot = page.getByRole("img", { name: "shot.png" });
      await expect.element(shot).toBeVisible();
      const carried = new DataTransfer();
      drag("dragstart", shot.element(), carried);

      // Back on the thread it is from, it isn't added a second time.
      drag("dragover", own.element(), carried);
      drag("drop", own.element(), carried);
      drag("dragover", release.element(), carried);
      await expect.element(release).toMatchTextContent("Drop to add it to the draft");
      drag("drop", release.element(), carried);
      await expect.element(page.getByText("Added to the draft in", { exact: false })).toBeVisible();
      expect(draft(releaseRef)?.prompt).toBe("Use these for the post");
      expect(draft(releaseRef)?.attachments.map(({ name }) => name)).toEqual([
        "logo.png",
        "shot.png",
      ]);
      expect(draft(THREAD_REF)?.attachments.map(({ name }) => name)).toEqual(["shot.png"]);

      // A file from outside the app goes the same way.
      const outside = new DataTransfer();
      outside.items.add(new File(["desk"], "desk.png", { type: "image/png" }));
      drag("dragover", release.element(), outside);
      drag("drop", release.element(), outside);
      await vi.waitFor(() =>
        expect(draft(releaseRef)?.attachments.map(({ name }) => name)).toEqual([
          "logo.png",
          "shot.png",
          "desk.png",
        ]),
      );
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.start",
        ),
      ).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("files a finished child under Wrapped once its parent was seen since, naming the parent", async () => {
    const parentThreadId = "thread-family-parent" as ThreadId;
    const childThreadId = "thread-family-finished" as ThreadId;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        addThreadToSnapshot(
          createSnapshotForTargetUser({
            targetMessageId: "msg-user-family-exit" as MessageId,
            targetText: "family exit",
          }),
          parentThreadId,
        ),
        childThreadId,
      ),
    });

    try {
      await waitForServerConfigToApply();
      // The sidebar loads both threads' details in the background once the
      // page idles, and each load rewrites its row from the server's copy:
      // the edits below go in after them, or a busy machine undoes them.
      await waitForThreadDetailLoaded(parentThreadId);
      await waitForThreadDetailLoaded(childThreadId);
      // The child's answer went back to its parent an hour ago, so it
      // wrapped itself.
      const finishedAt = isoAt(-3_600);
      const handedBackTurnId = `turn-${childThreadId}` as TurnId;
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, childThreadId, "working", {
        title: "Check the changelog",
        parentThreadId,
        attachedToParent: true,
        handedBackAt: finishedAt,
        handedBackTurnId,
        latestTurn: {
          turnId: handedBackTurnId,
          state: "completed",
          requestedAt: finishedAt,
          startedAt: finishedAt,
          completedAt: finishedAt,
          assistantMessageId: null,
        },
        session: null,
        // Last opened while it worked, so the answer is still unread.
        lastSeenAt: isoAt(-7_200),
      });
      // The user last saw the parent before that: the child waits under it.
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, parentThreadId, "working", {
        title: "Review the release",
        lastSeenAt: isoAt(-7_200),
      });
      await expect
        .element(page.getByTestId(`thread-family-text-${parentThreadId}`))
        .toHaveTextContent("1 thread finished");

      // The answer started a parent turn, and the user saw it end: the
      // family line goes, and the child stands in Wrapped.
      const parentTurnEndedAt = isoAt(-1_800);
      setSidebarThreadWork(LOCAL_ENVIRONMENT_ID, parentThreadId, "working", {
        latestTurn: {
          turnId: `turn-${parentThreadId}` as TurnId,
          state: "completed",
          requestedAt: finishedAt,
          startedAt: finishedAt,
          completedAt: parentTurnEndedAt,
          assistantMessageId: null,
        },
        session: null,
        lastSeenAt: parentTurnEndedAt,
      });
      await expect
        .element(page.getByTestId(`thread-family-${parentThreadId}`))
        .not.toBeInTheDocument();
      await page.getByTestId("inbox-done-toggle").click();
      await expect.element(page.getByTestId(`done-row-${childThreadId}`)).toBeInTheDocument();
      await expect
        .element(page.getByTestId(`done-started-by-${childThreadId}`))
        .toHaveAccessibleName("Started by Review the release");

      // Opening it from Wrapped leaves it there: it had left the family
      // before it was opened, so it is not pulled back under the parent.
      await page.getByTestId(`done-row-${childThreadId}`).click();
      await vi.waitFor(
        () =>
          expect(mounted.router.state.location.pathname.endsWith(`/${childThreadId}`)).toBe(true),
        { timeout: 4_000, interval: 16 },
      );
      await expect.element(page.getByTestId(`done-row-${childThreadId}`)).toBeInTheDocument();
      await expect.element(page.getByTestId(`child-row-${childThreadId}`)).not.toBeInTheDocument();
      await expect
        .element(page.getByTestId(`thread-family-${parentThreadId}`))
        .not.toBeInTheDocument();

      // Reopened while open, it rejoins the family, and wrapping it again
      // while still reading it leaves it there.
      await page.getByTestId(`done-row-${childThreadId}`).hover();
      await page.getByTestId(`done-reopen-${childThreadId}`).click();
      await expect.element(page.getByTestId(`child-row-${childThreadId}`)).toBeInTheDocument();
      markThreadDoneInTest(
        scopedThreadKey(scopeThreadRef(LOCAL_ENVIRONMENT_ID, childThreadId)),
        new Date().toISOString(),
      );
      await expect.element(page.getByTestId(`child-reopen-${childThreadId}`)).toBeInTheDocument();
      await expect.element(page.getByTestId(`child-row-${childThreadId}`)).toBeInTheDocument();
      await expect.element(page.getByTestId(`done-row-${childThreadId}`)).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps idle threads in the list once Wrap up idle threads is off", async () => {
    const idleThreadId = "thread-idle-for-days" as ThreadId;
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    const base = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-wrap-idle" as MessageId,
        targetText: "wrap idle",
      }),
      idleThreadId,
    );
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === idleThreadId
            ? {
                ...thread,
                title: "Quiet for days",
                createdAt: threeDaysAgo,
                updatedAt: threeDaysAgo,
                lastSeenAt: threeDaysAgo,
              }
            : thread,
        ),
      },
    });

    try {
      await page.getByTestId("inbox-done-toggle").click();
      await expect.element(page.getByTestId(`done-row-${idleThreadId}`)).toBeInTheDocument();

      await page.getByTestId("rail-settings").click();
      await waitForURL(
        mounted.router,
        (pathname) => pathname.startsWith("/settings"),
        "Settings should open from the rail.",
      );
      await mounted.router.navigate({ to: "/settings/threads" });
      await page.getByRole("switch", { name: "Wrap up idle threads" }).click();
      expect(getClientSettings().wrapUpIdleThreads).toBe(false);

      await page.getByTestId("rail-threads").click();
      await expect.element(page.getByTestId(`thread-row-${idleThreadId}`)).toBeInTheDocument();
      expect(document.querySelector(`[data-testid="done-row-${idleThreadId}"]`)).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("follows a side question's link down to the row its answer landed on", async () => {
    const agentId = "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" as ThreadParticipantId;
    const sideTurnId = "side-reveal" as SideTurnId;
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-side-reveal" as MessageId,
      targetText: "side reveal target",
    });
    // Asked early, answered after the rest of the thread went on: the answer
    // is posted far below its question.
    const question = {
      id: "side-question-reveal" as MessageId,
      role: "user" as const,
      text: "Is the lock released on every path?",
      participantId: agentId,
      sideTurnId,
      turnId: null,
      streaming: false,
      createdAt: isoAt(10),
      updatedAt: isoAt(10),
    };
    const answer = {
      id: "side-answer-reveal" as MessageId,
      role: "assistant" as const,
      text: "Yes, except when the write fails.",
      participantId: agentId,
      sideTurnId,
      turnId: null,
      streaming: false,
      createdAt: isoAt(118),
      updatedAt: isoAt(120),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                participants: [
                  {
                    id: agentId,
                    handle: "agent-2",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
                messages: [...thread.messages, question, answer].toSorted((a, b) =>
                  a.createdAt.localeCompare(b.createdAt),
                ),
              }
            : thread,
        ),
      },
    });

    try {
      const list = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-messages-list="true"]'),
        "Unable to find the message list.",
      );
      // Where a followed link puts its row: a fifth of the way down the list,
      // or as far as the list goes when the row is near its end.
      const expectRevealed = async (selector: string) => {
        await vi.waitFor(
          () => {
            const row = document.querySelector<HTMLElement>(selector);
            expect(row).not.toBeNull();
            const listRect = list.getBoundingClientRect();
            const top = row!.getBoundingClientRect().top;
            const atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 2;
            if (atEnd) {
              expect(top).toBeGreaterThanOrEqual(listRect.top);
              expect(top).toBeLessThan(listRect.bottom - 40);
            } else {
              expect(Math.abs(top - (listRect.top + listRect.height * 0.2))).toBeLessThan(12);
            }
          },
          { timeout: 8_000, interval: 50 },
        );
      };

      // The list opens at the end, on the answer's row, open. Fold it, then go
      // up to the question.
      const toggle = () =>
        document.querySelector<HTMLButtonElement>(
          '[data-timeline-row-id="review-arrival:side-reveal"] [data-side-summary] button',
        );
      await vi.waitFor(() => expect(toggle()?.getAttribute("aria-expanded")).toBe("true"));
      toggle()!.click();
      await vi.waitFor(() => expect(toggle()?.getAttribute("aria-expanded")).toBe("false"));
      const link = () =>
        document.querySelector<HTMLButtonElement>(
          '[data-side-answer-status="answered-below"] button',
        );
      // Scrolled up by the wheel, as a reader goes back to the question.
      for (let step = 0; step < 40 && !link(); step += 1) {
        list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -300 }));
        list.scrollTop -= 300;
        await nextFrames(2);
      }
      const below = await waitForElement(link, "Unable to find the link leading to the answer.");
      expect(below.textContent).toBe("Answered below");
      await userEvent.click(below);
      await expectRevealed('[data-timeline-row-id="review-arrival:side-reveal"]');
      await vi.waitFor(() => expect(toggle()?.getAttribute("aria-expanded")).toBe("true"));
      const branch = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-message-id="side-answer-reveal"] button[aria-label="Branch from here"]',
          ),
        "Unable to branch from the revealed side answer.",
      );
      await userEvent.hover(branch.closest<HTMLElement>("[data-assistant-message-section]")!);
      await userEvent.click(branch);
      await vi.waitFor(() =>
        expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(answer.text),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the thread you are reading on the shelf while Wrapped is closed", async () => {
    const otherDoneThreadId = "thread-done-collapse" as ThreadId;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-done-collapse" as MessageId,
          targetText: "done collapse target",
        }),
        otherDoneThreadId,
      ),
    });

    try {
      await expect.element(page.getByTestId(`thread-row-${THREAD_ID}`)).toBeInTheDocument();
      const otherThreadKey = scopedThreadKey(
        scopeThreadRef(LOCAL_ENVIRONMENT_ID, otherDoneThreadId),
      );
      const doneAt = new Date().toISOString();
      markThreadDoneInTest(THREAD_KEY, doneAt);
      markThreadDoneInTest(otherThreadKey, doneAt);

      const expectShown = async (other: boolean) => {
        await vi.waitFor(
          () => {
            // A closed shelf must not hide the thread open in the chat.
            expect(document.querySelector(`[data-testid="done-row-${THREAD_ID}"]`)).not.toBeNull();
            expect(
              document.querySelector(`[data-testid="done-row-${otherDoneThreadId}"]`) !== null,
            ).toBe(other);
          },
          { timeout: 8_000, interval: 16 },
        );
      };

      await expectShown(false);
      await page.getByTestId("inbox-done-toggle").click();
      await expectShown(true);
      await page.getByTestId("inbox-done-toggle").click();
      await expectShown(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("moves a thread into the Done tail and back with Reopen", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-done-lifecycle" as MessageId,
        targetText: "done lifecycle target",
      }),
    });

    try {
      const threadRow = page.getByTestId(`thread-row-${THREAD_ID}`);
      await expect.element(threadRow).toBeInTheDocument();
      await threadRow.hover();
      await page.getByTestId(`thread-done-${THREAD_ID}`).click();

      await vi.waitFor(
        () => {
          expect(document.querySelector(`[data-testid="thread-row-${THREAD_ID}"]`)).toBeNull();
          expect(document.querySelector(`[data-testid="done-row-${THREAD_ID}"]`)).not.toBeNull();
        },
        { timeout: 4_000, interval: 16 },
      );

      const doneRow = page.getByTestId(`done-row-${THREAD_ID}`);
      await doneRow.hover();
      await page.getByTestId(`done-reopen-${THREAD_ID}`).click();

      await vi.waitFor(
        () => {
          expect(document.querySelector(`[data-testid="done-row-${THREAD_ID}"]`)).toBeNull();
          expect(document.querySelector(`[data-testid="thread-row-${THREAD_ID}"]`)).not.toBeNull();
        },
        { timeout: 4_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("docks a new thread's composer at the bottom, under its map, and keeps it still through the first turn", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-draft-map-test" as MessageId,
        targetText: "draft map test",
      }),
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();
      await newThreadButton.click();

      const newThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID.",
      );
      const newThreadId = draftThreadIdFor(draftIdFromPath(newThreadPath));
      const editor = await waitForComposerEditor();

      // The map and the question sit above the composer, which is docked at
      // the bottom of the pane where a thread's composer sits.
      const column = await waitForElement(
        () => document.querySelector<HTMLElement>("[data-chat-column]:has([data-draft-stacked])"),
        "Unable to find the chat column showing the new-thread map.",
      );
      let dockedBottom = 0;
      await vi.waitFor(
        () => {
          const map = column.querySelector<HTMLElement>('[data-testid="project-thread-map"]');
          const question = column.querySelector<HTMLElement>("[data-draft-stacked] h2");
          expect(map).not.toBeNull();
          expect(question).not.toBeNull();
          const composer = editor.getBoundingClientRect();
          expect(map!.getBoundingClientRect().bottom).toBeLessThanOrEqual(composer.top);
          expect(question!.getBoundingClientRect().bottom).toBeLessThanOrEqual(composer.top);
          expect(column.getBoundingClientRect().bottom - composer.bottom).toBeLessThan(200);
          dockedBottom = composer.bottom;
        },
        { timeout: 8_000, interval: 16 },
      );

      // The first turn starting ends the map. The composer stays where it was,
      // and it is the same editor: nothing around it remounted it, so what was
      // typed and focused stays.
      await materializePromotedDraftThreadViaDomainEvent(newThreadId);
      await setPromotedServerThreadRunningViaDomainEvent(newThreadId);
      await vi.waitFor(
        () => {
          expect(document.querySelector("[data-draft-stacked]")).toBeNull();
          expect(document.querySelector('[contenteditable="true"]')).toBe(editor);
          expect(Math.abs(editor.getBoundingClientRect().bottom - dockedBottom)).toBeLessThan(2);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Real turn activity promotes the draft: the route swaps to the server
      // thread's own chat view. Its composer is a new one, and it has to land
      // at the bottom of the pane too, with no map left behind.
      await addPromotedServerUserMessageViaDomainEvent(newThreadId);
      await startPromotedServerTurnViaDomainEvent(newThreadId);
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(newThreadId),
        "Promoted drafts should canonicalize to the server thread route.",
      );
      await vi.waitFor(
        () => {
          const promotedColumn = document.querySelector<HTMLElement>("[data-chat-column]");
          const promotedEditor = document.querySelector<HTMLElement>('[contenteditable="true"]');
          expect(promotedColumn).not.toBeNull();
          expect(promotedEditor).not.toBeNull();
          expect(document.querySelector("[data-draft-stacked]")).toBeNull();
          expect(
            promotedColumn!.getBoundingClientRect().bottom -
              promotedEditor!.getBoundingClientRect().bottom,
          ).toBeLessThan(200);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });
  it("carries what was typed on Home into the project it zooms into", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-home-zoom-test" as MessageId,
        targetText: "home zoom test",
      }),
    });

    try {
      await mounted.router.navigate({ to: "/" });
      const row = await waitForElement(
        () =>
          document.querySelector<HTMLElement>('[data-testid="workspace-map-project"][data-target]'),
        "Home should list the project its composer is aimed at.",
      );
      const editor = await waitForComposerEditor();
      editor.focus();
      await userEvent.keyboard("half a thought");
      await vi.waitFor(() => expect(editor.textContent).toContain("half a thought"));

      row.click();
      const draftPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Clicking a project on Home should open its draft.",
      );
      // The project's own draft opens, the one Home was writing into, so the
      // text comes along instead of being left behind in a second draft.
      await vi.waitFor(() => {
        expect(document.querySelector('[data-draft-surface="project"]')).not.toBeNull();
        const zoomed = document.querySelector<HTMLElement>('[contenteditable="true"]');
        expect(zoomed?.textContent).toContain("half a thought");
      });
      expect(draftPath.startsWith("/draft/")).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });
  it("folds Home's quiet projects under one toggle that opens a grid, and a quiet project opens its own map", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withQuietProjects(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-quiet-fold-test" as MessageId,
          targetText: "quiet fold test",
        }),
        ["Ops Tools", "Old Site", "Scratch"],
      ),
    });

    try {
      await mounted.router.navigate({ to: "/" });
      const toggle = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>('[data-testid="workspace-map-quiet-toggle"]'),
        "Home should fold its quiet projects under one toggle.",
      );
      // The project with this week's thread keeps its line, and so does the one
      // the composer is aimed at; every other project is in the fold, closed.
      const lineCount = document.querySelectorAll('[data-testid="workspace-map-project"]').length;
      const quietCount = 4 - lineCount;
      expect(lineCount).toBeGreaterThanOrEqual(1);
      expect(
        document.querySelector('[data-testid="workspace-map-project"][data-target]'),
      ).not.toBeNull();
      expect(toggle.textContent).toContain(`${quietCount} quiet project`);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(document.querySelector('[data-testid="workspace-map-quiet-grid"]')).toBeNull();

      toggle.click();
      const quietButtons = await vi.waitFor(() => {
        const buttons = [
          ...document.querySelectorAll<HTMLButtonElement>(
            '[data-testid="workspace-map-quiet-grid"] [data-testid="workspace-map-quiet-project"]',
          ),
        ];
        expect(buttons).toHaveLength(quietCount);
        return buttons;
      });
      expect(toggle.getAttribute("aria-expanded")).toBe("true");

      const opened = quietButtons[0]!;
      const openedName = opened.textContent?.trim() ?? "";
      opened.click();
      const draftPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "A quiet project should open its own new-thread map.",
      );
      await vi.waitFor(() => {
        expect(document.querySelector('[data-draft-surface="project"]')).not.toBeNull();
        expect(document.querySelector("[data-draft-stacked] h2")?.textContent).toContain(
          openedName,
        );
      });
      expect(draftPath.startsWith("/draft/")).toBe(true);
    } finally {
      await mounted.cleanup();
    }
  });
});
