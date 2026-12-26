import {
  GENERAL_CHATS_PROJECT_ID,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  ProviderDriverKind,
  ProviderInstanceId,
  WS_METHODS,
  type ProjectId,
  type ThreadId,
} from "@threadlines/contracts";
import { scopeThreadRef } from "@threadlines/client-runtime";
import { createModelCapabilities, createModelSelection } from "@threadlines/shared/model";
import { page, userEvent } from "vite-plus/test/browser";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resetLaunchVisitForTests } from "../launchVisit";
import { recordLastVisitedThreadRoute } from "../lastVisitedThreadRoute";
import { useStore } from "../store";
import { emitWelcome, getServerConfig, setServerConfigSnapshot } from "../rpc/serverState";
import { useComposerDraftStore, DraftId } from "../composerDraftStore";
import { recordFirstChatStep, resetFirstChatStepsForTests } from "./chat/firstChat";
import {
  readPrimaryEnvironmentDescriptor,
  updatePrimaryEnvironmentDescriptor,
} from "../environments/primary";

import {
  THREAD_ID,
  PROJECT_ID,
  LOCAL_ENVIRONMENT_ID,
  UUID_ROUTE_RE,
  PROJECT_DRAFT_KEY,
  NOW_ISO,
  DEFAULT_VIEWPORT,
  createDraftOnlySnapshot,
  createSnapshotForTargetUser,
  findComposerProviderModelPicker,
  waitForThreadDetailSubscription,
  composerDraftFor,
  draftIdFromPath,
  draftThreadIdFor,
  serverThreadPath,
  materializePromotedDraftThreadViaDomainEvent,
  setPromotedServerThreadRunningViaDomainEvent,
  addPromotedServerUserMessageViaDomainEvent,
  emitPromotedServerUserMessageDetailEvent,
  startPromotedServerTurnViaDomainEvent,
  promoteDraftThreadViaDomainEvent,
  createProjectlessSnapshot,
  createSnapshotWithLongProposedPlan,
  waitForLayout,
  waitForElement,
  waitForURL,
  waitForComposerEditor,
  waitForServerConfigToApply,
  CHAT_FIND_KEYBINDING,
  pressChatFindShortcut,
  dispatchChatNewShortcut,
  triggerChatNewShortcutUntilPath,
  openCommandPaletteFromTrigger,
  waitForNewThreadShortcutLabel,
  waitForCommandPaletteShortcutLabel,
  fixture,
  mountChatView,
  registerChatViewSuiteHooks,
  withPrimaryCapabilities,
  wsRequests,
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

describe("ChatView (full app): new threads and drafts", () => {
  registerChatViewSuiteHooks();

  async function mountFirstDraft(
    general: boolean,
    configureFixture?: Parameters<typeof mountChatView>[0]["configureFixture"],
  ) {
    const projectId = general ? GENERAL_CHATS_PROJECT_ID : PROJECT_ID;
    const draftId = DraftId.make("draft-starter");
    const snapshot = createDraftOnlySnapshot();
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [draftId]: {
          threadId: "thread-starter" as ThreadId,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      initialPath: `/draft/${draftId}`,
      ...(configureFixture ? { configureFixture } : {}),
      snapshot: {
        ...snapshot,
        projects: general
          ? [
              {
                ...snapshot.projects[0]!,
                id: projectId,
                kind: "general-chat",
                title: "General Chats",
              },
            ]
          : snapshot.projects,
      },
    });
    return { mounted, draftId, projectId };
  }

  /** Gives the computer one other thread, with or without a message from the user. */
  function setOtherThread(latestUserMessageAt: string | null) {
    useStore.setState((state) => {
      const environment = state.environmentStateById[LOCAL_ENVIRONMENT_ID]!;
      const id = "thread-opened-at-startup" as ThreadId;
      return {
        environmentStateById: {
          ...state.environmentStateById,
          [LOCAL_ENVIRONMENT_ID]: {
            ...environment,
            threadIds: [id],
            sidebarThreadSummaryById: { [id]: { id, latestUserMessageAt } as never },
          },
        },
      };
    });
  }

  it("hides starter prompts until the target computer has loaded threads and a ready agent", async () => {
    const { mounted } = await mountFirstDraft(false);
    try {
      const prompts = page.getByTestId("starter-prompts");
      await expect.element(prompts).toBeVisible();
      const setBootstrap = (bootstrapComplete: boolean) =>
        useStore.setState((state) => ({
          environmentStateById: {
            ...state.environmentStateById,
            [LOCAL_ENVIRONMENT_ID]: {
              ...state.environmentStateById[LOCAL_ENVIRONMENT_ID]!,
              bootstrapComplete,
            },
          },
        }));
      setBootstrap(false);
      await expect.element(prompts).not.toBeInTheDocument();
      setBootstrap(true);
      await expect.element(prompts).toBeVisible();
      const config = getServerConfig()!;
      setServerConfigSnapshot({ ...config, providers: [] });
      await expect.element(prompts).not.toBeInTheDocument();
      setServerConfigSnapshot(config);
      await expect.element(prompts).toBeVisible();
      // Starting Threadlines from a folder used to make an empty thread there.
      // It is still a first chat until someone sends a message.
      setOtherThread(null);
      await expect.element(prompts).toBeVisible();
      setOtherThread(NOW_ISO);
      await expect.element(prompts).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends a first message with the ready agent when Codex is signed out", async () => {
    resetFirstChatStepsForTests();
    const { mounted, draftId } = await mountFirstDraft(true, (fixture) => {
      useComposerDraftStore.getState().setPrompt(DraftId.make("draft-starter"), "An issue's text");
      withPrimaryCapabilities(fixture, { firstChatTelemetry: true });
      const codex = fixture.serverConfig.providers[0]!;
      fixture.serverConfig = {
        ...fixture.serverConfig,
        providers: [
          { ...codex, auth: { status: "unauthenticated" } },
          {
            ...codex,
            driver: ProviderDriverKind.make("claudeAgent"),
            instanceId: ProviderInstanceId.make("claudeAgent"),
          },
        ],
      };
    });
    const steps = () =>
      wsRequests
        .filter((request) => request._tag === WS_METHODS.serverRecordSetupEvent)
        .map(({ _tag, ...step }) => step);
    try {
      await waitForComposerEditor();
      const shown = { kind: "first_chat_shown", destination: "general_chat", agents: "ready" };
      // Words the draft opened with are not typing.
      await vi.waitFor(() => expect(steps()).toEqual([shown]));
      const button = page.getByRole("button", { name: "What can you help me with?" });
      useComposerDraftStore.getState().setPrompt(draftId, "Private words");
      await expect.element(button).not.toBeInTheDocument();
      // Codex turning up ready now doesn't change who the open chat goes to.
      const config = getServerConfig()!;
      setServerConfigSnapshot({
        ...config,
        providers: config.providers.map((provider) => ({
          ...provider,
          auth: { status: "authenticated" },
        })),
      });
      await waitForLayout();
      useComposerDraftStore.getState().setPrompt(draftId, "");
      await button.click();
      await vi.waitFor(() =>
        expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toMatchObject([
          { modelSelection: { instanceId: "claudeAgent" } },
        ]),
      );
      const sent = [
        shown,
        { kind: "first_chat_typing_started" },
        { kind: "first_chat_suggestion_clicked", suggestion: "what_can_you_help_with" },
      ];
      expect(steps()).toEqual(sent);
      // One message ends the first chat for good, even once its thread is archived.
      setOtherThread(NOW_ISO);
      await waitForLayout();
      setOtherThread(null);
      recordFirstChatStep(LOCAL_ENVIRONMENT_ID, { kind: "first_chat_message_failed" });
      expect(steps()).toEqual(sent);
    } finally {
      await mounted.cleanup();
    }
  });

  describe("started from a folder", () => {
    const NEW_FOLDER = "project-new-folder" as ProjectId;

    /** Opens the app from a folder added `addedAt`, on a computer with one thread. */
    const launchFrom = (addedAt: string, threadProjectId = PROJECT_ID) => {
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-last" as MessageId,
        targetText: "last",
      });
      return mountChatView({
        viewport: DEFAULT_VIEWPORT,
        initialPath: "/",
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({ ...thread, projectId: threadProjectId })),
          projects: [
            ...snapshot.projects,
            {
              ...snapshot.projects[0]!,
              id: NEW_FOLDER,
              title: "New folder",
              workspaceRoot: "/repo/new-folder",
              createdAt: addedAt,
            },
          ],
        },
        configureFixture: (next) => {
          next.welcome = { ...next.welcome, bootstrapProjectId: NEW_FOLDER };
        },
      });
    };

    beforeEach(() => {
      resetLaunchVisitForTests();
      recordLastVisitedThreadRoute(LOCAL_ENVIRONMENT_ID, {
        kind: "server",
        threadRef: scopeThreadRef(LOCAL_ENVIRONMENT_ID, THREAD_ID),
      });
    });

    it("opens a new chat there the first time, then that chat while it has words", async () => {
      let path: string;
      {
        await using mounted = await launchFrom("2099-01-01T00:00:00.000Z");
        path = await waitForURL(
          mounted.router,
          (pathname) => pathname.startsWith("/draft/"),
          "The folder should open in a new chat.",
        );
        const draftId = draftIdFromPath(path);
        const store = useComposerDraftStore.getState();
        expect(store.getDraftSession(draftId)?.projectId).toBe(NEW_FOLDER);
        store.setPrompt(draftId, "Half a message");
      }
      resetLaunchVisitForTests();
      await using again = await launchFrom("2099-01-01T00:00:00.000Z");
      await waitForURL(
        again.router,
        (pathname) => pathname === path,
        "The chat with words should open.",
      );
    });

    it.each([
      ["once the folder isn't new", "2000-01-01T00:00:00.000Z", PROJECT_ID],
      ["when it is in the new folder", "2099-01-01T00:00:00.000Z", NEW_FOLDER],
    ])("opens the last thread %s", async (_when, addedAt, threadProjectId) => {
      await using mounted = await launchFrom(addedAt, threadProjectId);
      await waitForURL(
        mounted.router,
        (pathname) => pathname === serverThreadPath(THREAD_ID),
        "The last thread should open.",
      );
    });

    it("stays on Home when the server restarts", async () => {
      await using mounted = await launchFrom("2000-01-01T00:00:00.000Z");
      const { router } = mounted;
      await waitForURL(router, (pathname) => pathname !== "/", "The launch should open a thread.");
      await router.navigate({ to: "/" });
      // The server is back, and welcomes the app again.
      emitWelcome({ ...fixture.welcome });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(router.state.location.pathname).toBe("/");
    });
  });

  it.each([false, true])("sends the first prompt once (General chat %s)", async (general) => {
    const { mounted, draftId, projectId } = await mountFirstDraft(general);
    const prompt = general ? "What can you help me with?" : "Explain this project";
    try {
      await waitForComposerEditor();
      const button = page.getByRole("button", { name: prompt });
      await expect.element(button).toBeVisible();
      useComposerDraftStore.getState().setPrompt(draftId, "Keep this");
      await expect.element(button).not.toBeInTheDocument();
      useComposerDraftStore.getState().setPrompt(draftId, "");
      await button.click();
      await vi.waitFor(() =>
        expect(wsRequests.filter((request) => request.type === "thread.turn.start")).toMatchObject([
          { message: { text: prompt }, bootstrap: { createThread: { projectId } } },
        ]),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends the start screen's first message once, to the agent picked there", async () => {
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      initialPath: "/setup",
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (fixture) => {
        const codex = fixture.serverConfig.providers[0]!;
        fixture.serverConfig = {
          ...fixture.serverConfig,
          providers: [
            codex,
            {
              ...codex,
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: ProviderInstanceId.make("claudeAgent"),
              models: [
                {
                  slug: "claude-test-model",
                  name: "Test model",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
            },
          ],
        };
      },
    });
    await vi.waitFor(() => {
      const picker = findComposerProviderModelPicker();
      expect(picker).not.toBeNull();
      picker!.click();
    });
    await vi.waitFor(() => {
      const tab = document.querySelector<HTMLElement>('[data-model-picker-tab="claudeAgent"]');
      expect(tab).not.toBeNull();
      tab!.click();
    });
    await page.getByRole("option", { name: "Test model" }).click();
    await page.getByRole("textbox", { name: "Your first message" }).fill("Fix the login page");
    await userEvent.keyboard("{Enter}");

    await waitForComposerEditor();
    const turns = () => wsRequests.filter((request) => request.type === "thread.turn.start");
    await vi.waitFor(() =>
      expect(turns()).toMatchObject([
        {
          message: { text: "Fix the login page" },
          modelSelection: { instanceId: "claudeAgent", model: "claude-test-model" },
          bootstrap: { createThread: { projectId: PROJECT_ID } },
        },
      ]),
    );
    expect(mounted.router.state.location.pathname).not.toBe("/setup");
    await waitForLayout();
    expect(turns()).toHaveLength(1);
  });

  it("canonicalizes promoted draft threads to the server thread route", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-thread-test" as MessageId,
        targetText: "new thread selection test",
      }),
    });

    try {
      // Wait for the sidebar to render with the project.
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await newThreadButton.click();

      // The route should change to a new draft thread ID.
      const newThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID.",
      );
      const newDraftId = draftIdFromPath(newThreadPath);
      const newThreadId = draftThreadIdFor(newDraftId);

      // The composer editor should be present for the new draft thread.
      await waitForComposerEditor();
      await expect.element(page.getByTestId("starter-prompts")).not.toBeInTheDocument();

      // `thread.created` should only mark the draft as promoting; it should
      // not navigate away until the server projection has real turn activity.
      await materializePromotedDraftThreadViaDomainEvent(newThreadId);
      expect(mounted.router.state.location.pathname).toBe(newThreadPath);
      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();

      // Runtime/session state can arrive before the server message detail.
      // Keep the draft view mounted so the optimistic user message is not lost.
      await setPromotedServerThreadRunningViaDomainEvent(newThreadId);
      expect(mounted.router.state.location.pathname).toBe(newThreadPath);
      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();

      // The server user message can arrive before the provider turn record.
      // Keep the draft view mounted so the optimistic working timer stays visible.
      await addPromotedServerUserMessageViaDomainEvent(newThreadId);
      expect(mounted.router.state.location.pathname).toBe(newThreadPath);
      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();

      // Once the shell confirms real turn activity, the route should canonicalize.
      await startPromotedServerTurnViaDomainEvent(newThreadId);
      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().draftThreadsByThreadKey[newDraftId]).toBe(
            undefined,
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      // The route should switch to the canonical server thread path.
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(newThreadId),
        "Promoted drafts should canonicalize to the server thread route.",
      );

      // The composer should remain usable after canonicalization, regardless of
      // whether the promoted thread is still visibly empty or has already
      // entered the running state.
      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps promoted draft messages visible after switching away before turn activity arrives", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-draft-switch-test" as MessageId,
        targetText: "draft switch test",
      }),
    });

    try {
      const newDraftId = DraftId.make("draft-promoted-switch");
      const newThreadId = "thread-promoted-switch" as ThreadId;
      const newThreadPath = `/draft/${newDraftId}`;
      useComposerDraftStore.setState({
        draftThreadsByThreadKey: {
          [newDraftId]: {
            threadId: newThreadId,
            environmentId: LOCAL_ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            logicalProjectKey: PROJECT_DRAFT_KEY,
            createdAt: NOW_ISO,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            envMode: "local",
          },
        },
        logicalProjectDraftThreadKeyByLogicalProjectKey: {
          [PROJECT_DRAFT_KEY]: newDraftId,
        },
      });
      await mounted.router.navigate({
        to: "/draft/$draftId",
        params: { draftId: newDraftId },
      });
      await waitForURL(
        mounted.router,
        (path) => path === newThreadPath,
        "Route should have changed to the promoted draft.",
      );

      await materializePromotedDraftThreadViaDomainEvent(newThreadId);
      await setPromotedServerThreadRunningViaDomainEvent(newThreadId);
      await waitForThreadDetailSubscription(newThreadId);

      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: THREAD_ID,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(THREAD_ID),
        "Route should have changed to the existing thread.",
      );

      await addPromotedServerUserMessageViaDomainEvent(newThreadId);
      emitPromotedServerUserMessageDetailEvent(newThreadId);

      await mounted.router.navigate({
        to: "/draft/$draftId",
        params: { draftId: newDraftId },
      });
      expect(mounted.router.state.location.pathname).toBe(newThreadPath);
      await expect.element(page.getByText("promoted draft user message")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("canonicalizes stale promoted draft routes to the server thread route", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-draft-hydration-race-test" as MessageId,
        targetText: "draft hydration race test",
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
      const newDraftId = draftIdFromPath(newThreadPath);
      const newThreadId = draftThreadIdFor(newDraftId);

      await promoteDraftThreadViaDomainEvent(newThreadId);

      await mounted.router.navigate({
        to: "/draft/$draftId",
        params: { draftId: newDraftId },
      });

      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(newThreadId),
        "Stale promoted draft routes should canonicalize to the server thread path.",
      );

      await expect.element(page.getByTestId("composer-editor")).toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("creates a fresh worktree draft from an existing worktree thread when the default mode is worktree", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...createSnapshotForTargetUser({
          targetMessageId: "msg-user-new-thread-worktree-default-test" as MessageId,
          targetText: "new thread worktree default test",
        }),
        threads: createSnapshotForTargetUser({
          targetMessageId: "msg-user-new-thread-worktree-default-test" as MessageId,
          targetText: "new thread worktree default test",
        }).threads.map((thread) =>
          thread.id === THREAD_ID
            ? Object.assign({}, thread, {
                branch: "feature/existing",
                worktreePath: "/repo/.threadlines/worktrees/existing",
              })
            : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            defaultThreadEnvMode: "worktree",
          },
        };
      },
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await newThreadButton.click();

      const newThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should change to a new draft thread.",
      );
      const newDraftId = draftIdFromPath(newThreadPath);

      expect(useComposerDraftStore.getState().getDraftSession(newDraftId)).toMatchObject({
        envMode: "worktree",
        worktreePath: null,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["the open thread", "a thread from the sidebar"])(
    "leaves the new-thread box out of a worktree deleted with %s",
    async (deleted) => {
      const worktreePath = "/repo/.threadlines/worktrees/existing";
      const snapshot = createSnapshotForTargetUser({
        targetMessageId: "msg-user-deleted-worktree-test" as MessageId,
        targetText: "deleted worktree test",
      });
      const openDraft = () => {
        const { pathname } = mounted.router.state.location;
        return useComposerDraftStore.getState().getDraftSession(draftIdFromPath(pathname));
      };
      let startsInWhileRemoving: string | null | undefined;
      vi.spyOn(window, "confirm").mockReturnValue(true);
      await using mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.map((thread) =>
            thread.id === THREAD_ID
              ? Object.assign({}, thread, { branch: "feature/existing", worktreePath })
              : thread,
          ),
        },
        resolveRpc: (body) => {
          if (body._tag !== WS_METHODS.vcsRemoveWorktree) return undefined;
          startsInWhileRemoving = openDraft()?.worktreePath;
          return null;
        },
      });
      const onDraft = () =>
        waitForURL(mounted.router, (path) => UUID_ROUTE_RE.test(path), "A new thread should open.");
      if (deleted !== "the open thread") {
        // Started from the thread, so it continues in its worktree.
        await page.getByTestId("new-thread-button").click();
        await onDraft();
        expect(openDraft()).toMatchObject({ worktreePath });
      }
      const row = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-testid="thread-row-${THREAD_ID}"]`),
        "The thread's sidebar row should be on screen.",
      );
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await page.getByRole("button", { name: "Delete", exact: true }).click();

      await vi.waitFor(() =>
        expect(wsRequests).toContainEqual(
          expect.objectContaining({ _tag: WS_METHODS.vcsRemoveWorktree, path: worktreePath }),
        ),
      );
      await onDraft();
      await vi.waitFor(() =>
        expect(openDraft()).toMatchObject({ worktreePath: null, branch: null, envMode: "local" }),
      );
      // Removing can take minutes (a cleanup script). A box opened for the
      // deleted thread is ready to type in meanwhile, so it never starts there.
      if (deleted === "the open thread") expect(startsInWhileRemoving).toBeNull();
    },
  );

  it("fetches a new thread's upstream once a server that just started says it can", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-new-thread-upstream-test" as MessageId,
        targetText: "new thread upstream test",
      }),
    });
    const asked = () =>
      wsRequests.filter((request) => request._tag === WS_METHODS.vcsRefreshRemoteStatus).length;

    try {
      await page.getByTestId("new-thread-button").click();
      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should change to a new draft thread.",
      );
      // The server has not said it takes the request yet, as right after it starts.
      expect(asked()).toBe(0);

      const descriptor = readPrimaryEnvironmentDescriptor();
      expect(descriptor).not.toBeNull();
      updatePrimaryEnvironmentDescriptor({
        ...descriptor!,
        capabilities: { ...descriptor!.capabilities, remoteStatusRefresh: true },
      });

      await vi.waitFor(() => expect(asked()).toBe(1), { timeout: 8_000, interval: 16 });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers the project's worktrees made elsewhere, for the draft to work in or to add as threads", async () => {
    const worktree = (name: string, refName: string, facts: Record<string, unknown>) => ({
      path: `/repo/code/${name}`,
      refName,
      isRoot: false,
      dirty: false,
      dirtyUnknown: false,
      unmergedCommitCount: 0,
      unrelatedHistory: false,
      mergedByContent: false,
      missing: false,
      lockReason: null,
      managed: false,
      changedFileCount: 0,
      lastCommitAt: null,
      ...facts,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-worktree-pickup-test" as MessageId,
        targetText: "worktree pickup test",
      }),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.vcsListWorktrees && body.scope === "elsewhere"
          ? {
              worktrees: [
                worktree("shop-checkout-retry", "fix/checkout-retry", {
                  dirty: true,
                  changedFileCount: 3,
                  unmergedCommitCount: 2,
                }),
                // Nothing left to ship in it: the list starts it unticked.
                worktree("shop-old-banner", "chore/old-banner", {}),
              ],
            }
          : undefined,
    });

    try {
      await page.getByTestId("new-thread-button").click();
      const draftPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should change to a new draft thread.",
      );
      const draftId = draftIdFromPath(draftPath);
      // A server from before worktree pickup is never asked.
      expect(document.querySelector('[data-testid="worktree-pickup-fold"]')).toBeNull();
      const descriptor = readPrimaryEnvironmentDescriptor();
      updatePrimaryEnvironmentDescriptor({
        ...descriptor!,
        capabilities: { ...descriptor!.capabilities, worktreePickup: true },
      });

      // A project added earlier only gets the count, folded in the top row.
      const fold = page.getByTestId("worktree-pickup-fold");
      await expect.element(fold).toHaveTextContent("2 worktrees");
      await fold.click();
      await expect.element(page.getByText("3 changed · 2 ahead")).toBeVisible();

      await page.getByRole("button", { name: "Work in fix/checkout-retry" }).click();
      await vi.waitFor(() => {
        expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
          branch: "fix/checkout-retry",
          worktreePath: "/repo/code/shop-checkout-retry",
          existingWorktree: true,
          envMode: "worktree",
        });
      });
      await expect.element(page.getByText("This thread")).toBeVisible();

      // Laid out for picking, the one with work in it is the one ticked.
      await page.getByRole("button", { name: "Add as threads…" }).click();
      await page.getByRole("button", { name: "Add 1 thread", exact: true }).click();
      await vi.waitFor(() => {
        const created = wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.create",
        );
        expect(created).toHaveLength(1);
        expect(created[0]).toMatchObject({
          title: "Checkout retry",
          branch: "fix/checkout-retry",
          worktreePath: "/repo/code/shop-checkout-retry",
          worktreeOrigin: { kind: "existing" },
        });
      });
      // Answered: the list folds back to its count.
      await expect.element(page.getByTestId("worktree-pickup-fold")).toBeInTheDocument();
      expect(document.querySelector('[data-testid="worktree-pickup-offer"]')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("creates a new draft instead of reusing a promoting draft thread", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-promoting-draft-new-thread-test" as MessageId,
        targetText: "promoting draft new thread test",
      }),
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await newThreadButton.click();

      const firstDraftPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should change to the first draft thread.",
      );
      const firstDraftId = draftIdFromPath(firstDraftPath);
      const firstThreadId = draftThreadIdFor(firstDraftId);

      await materializePromotedDraftThreadViaDomainEvent(firstThreadId);
      expect(mounted.router.state.location.pathname).toBe(firstDraftPath);

      await newThreadButton.click();

      const secondDraftPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path) && path !== firstDraftPath,
        "Route should change to a second draft thread instead of reusing the promoting draft.",
      );
      expect(draftIdFromPath(secondDraftPath)).not.toBe(firstDraftId);
    } finally {
      await mounted.cleanup();
    }
  });

  it("hydrates the provider alongside a sticky claude model", async () => {
    useComposerDraftStore.setState({
      stickyModelSelectionByProvider: {
        [ProviderInstanceId.make("claudeAgent")]: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [
            { id: "effort", value: "max" },
            { id: "fastMode", value: true },
          ],
        ),
      },
      stickyActiveProvider: ProviderInstanceId.make("claudeAgent"),
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-sticky-claude-model-test" as MessageId,
        targetText: "sticky claude model test",
      }),
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await newThreadButton.click();

      const newThreadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new sticky claude draft thread UUID.",
      );
      const newDraftId = draftIdFromPath(newThreadPath);

      expect(composerDraftFor(newDraftId)).toMatchObject({
        modelSelectionByProvider: {
          claudeAgent: createModelSelection(
            ProviderInstanceId.make("claudeAgent"),
            "claude-opus-4-6",
            [
              { id: "effort", value: "max" },
              { id: "fastMode", value: true },
            ],
          ),
        },
        activeProvider: "claudeAgent",
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("falls back to defaults when no sticky composer settings exist", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-default-codex-traits-test" as MessageId,
        targetText: "default codex traits test",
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
      const newDraftId = draftIdFromPath(newThreadPath);

      expect(useComposerDraftStore.getState().getDraftSession(newDraftId)?.runtimeMode).toBe(
        "auto",
      );
      expect(composerDraftFor(newDraftId)).toBe(undefined);
    } finally {
      await mounted.cleanup();
    }
  });

  it("resets a reused empty draft to the sticky last-used selection", async () => {
    useComposerDraftStore.setState({
      stickyModelSelectionByProvider: {
        [ProviderInstanceId.make("codex")]: createModelSelection(
          ProviderInstanceId.make("codex"),
          "gpt-5.3-codex",
          [
            { id: "reasoningEffort", value: "medium" },
            { id: "fastMode", value: true },
          ],
        ),
      },
      stickyActiveProvider: ProviderInstanceId.make("codex"),
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-draft-codex-traits-precedence-test" as MessageId,
        targetText: "draft codex traits precedence test",
      }),
    });

    try {
      const newThreadButton = page.getByTestId("new-thread-button");
      await expect.element(newThreadButton).toBeInTheDocument();

      await newThreadButton.click();

      const threadPath = await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a sticky draft thread UUID.",
      );
      const draftId = draftIdFromPath(threadPath);

      // See the note on the sibling sticky-codex test: arrays match strictly
      // under `toMatchObject`, so use `arrayContaining` to keep the assertion
      // scoped to the sticky trait (`fastMode`) that must carry over.
      expect(composerDraftFor(draftId)).toMatchObject({
        modelSelectionByProvider: {
          codex: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.3-codex",
            options: expect.arrayContaining([{ id: "fastMode", value: true }]),
          },
        },
        activeProvider: "codex",
      });

      useComposerDraftStore.getState().setModelSelection(
        draftId,
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
          { id: "reasoningEffort", value: "low" },
          { id: "fastMode", value: true },
        ]),
      );

      await newThreadButton.click();

      await waitForURL(
        mounted.router,
        (path) => path === threadPath,
        "New-thread should reuse the existing project draft thread.",
      );
      // Reusing the empty draft is still a request for a NEW thread, so it
      // comes back on the sticky last-used selection rather than whatever
      // model the abandoned draft happened to be left on. (Any real model
      // pick writes sticky too, so nothing the user chose is lost.)
      expect(composerDraftFor(draftId)).toMatchObject({
        modelSelectionByProvider: {
          codex: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.3-codex",
            options: expect.arrayContaining([{ id: "fastMode", value: true }]),
          },
        },
        activeProvider: "codex",
      });
    } finally {
      await mounted.cleanup();
    }
  });

  // The open thread is on the project's own checkout; Start in still decides.
  it("creates a new thread from the global chat.new shortcut, where Start in says", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-chat-shortcut-test" as MessageId,
        targetText: "chat shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            defaultThreadEnvMode: "worktree",
          },
          keybindings: [
            {
              command: "chat.new",
              shortcut: {
                key: "o",
                metaKey: false,
                ctrlKey: false,
                shiftKey: true,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            },
            {
              command: "thread.jump.1",
              shortcut: {
                key: "1",
                metaKey: true,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
            },
            {
              command: "modelPicker.jump.1",
              shortcut: {
                key: "1",
                metaKey: true,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
              whenAst: { type: "identifier", name: "modelPickerOpen" },
            },
          ],
        };
      },
    });

    try {
      await waitForNewThreadShortcutLabel();
      await waitForServerConfigToApply();
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      await waitForLayout();
      const newThreadPath = await triggerChatNewShortcutUntilPath(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID from the shortcut.",
      );
      expect(
        useComposerDraftStore.getState().getDraftSession(draftIdFromPath(newThreadPath)),
      ).toMatchObject({ envMode: "worktree", worktreePath: null });

      // Whoever asks for a new thread is about to type: its composer has the
      // keyboard, though an empty draft that just opens leaves it alone.
      const expectNewThreadComposerFocused = () =>
        vi.waitFor(() => {
          const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]');
          expect(editor).not.toBeNull();
          expect(document.activeElement).toBe(editor);
        });
      await expectNewThreadComposerFocused();

      // Asking again on the same empty draft navigates nowhere and still
      // brings the keyboard back.
      (document.activeElement as HTMLElement).blur();
      expect(document.activeElement).toBe(document.body);
      dispatchChatNewShortcut();
      await expectNewThreadComposerFocused();
      expect(mounted.router.state.location.pathname).toBe(newThreadPath);
    } finally {
      await mounted.cleanup();
    }
  });

  it("pulses the first run's live node at both widths, as an HTML layer on the node", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createProjectlessSnapshot(),
    });
    try {
      await mounted.router.navigate({ to: "/" });
      for (const viewport of [
        DEFAULT_VIEWPORT,
        { ...DEFAULT_VIEWPORT, name: "phone", width: 390, height: 844 },
      ]) {
        await mounted.setViewport(viewport);
        await vi.waitFor(() => {
          // One per layout; the other one isn't laid out.
          const halos = [...document.querySelectorAll("[data-empty-home] .no-thread-halo")];
          expect(halos).toHaveLength(2);
          const shown = halos.filter((halo) => halo.getClientRects().length > 0);
          expect(shown).toHaveLength(1);
          const halo = shown[0]!;
          expect(halo).toBeInstanceOf(HTMLElement);
          for (const animation of halo.getAnimations()) {
            animation.pause();
            animation.currentTime = Number(animation.effect!.getTiming().delay);
          }
          const node = halo.previousElementSibling!.querySelector('circle[r="3.2"]')!;
          const [ring, dot] = [halo, node].map((element) => element.getBoundingClientRect());
          expect(ring!.width).toBeCloseTo(10, 1);
          expect(ring!.left + ring!.width / 2).toBeCloseTo(dot!.left + dot!.width / 2, 1);
          expect(ring!.top + ring!.height / 2).toBeCloseTo(dot!.top + dot!.height / 2, 1);
        });
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not consume chat.new when there is no project context", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createProjectlessSnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "chat.new",
              shortcut: {
                key: "o",
                metaKey: false,
                ctrlKey: false,
                shiftKey: true,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            },
          ],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      dispatchChatNewShortcut();
      await waitForLayout();

      expect(mounted.router.state.location.pathname).toBe(serverThreadPath(THREAD_ID));
      expect(Object.keys(useComposerDraftStore.getState().draftThreadsByThreadKey)).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("renders the configurable shortcut and runs a command from the sidebar trigger", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-command-palette-shortcut-test" as MessageId,
        targetText: "command palette shortcut test",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "commandPalette.toggle",
              shortcut: {
                key: "k",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
              whenAst: {
                type: "not",
                node: { type: "identifier", name: "terminalFocus" },
              },
            },
          ],
        };
      },
    });

    try {
      await Promise.all([waitForServerConfigToApply(), waitForCommandPaletteShortcutLabel()]);
      const palette = page.getByTestId("command-palette");
      await openCommandPaletteFromTrigger();

      await expect.element(palette).toBeInTheDocument();
      await expect
        .element(palette.getByText("New thread in Project", { exact: true }))
        .toBeInTheDocument();
      await palette.getByText("New thread in Project", { exact: true }).click();

      await waitForURL(
        mounted.router,
        (path) => UUID_ROUTE_RE.test(path),
        "Route should have changed to a new draft thread UUID from the command palette.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens find in chat from the composer with its shortcut, and gives focus back", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-find-in-chat-test" as MessageId,
        targetText: "the zeppelin question",
      }),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [CHAT_FIND_KEYBINDING],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      await waitForLayout();
      const input = await vi.waitFor(
        () => {
          pressChatFindShortcut(composerEditor);
          const field = document.querySelector<HTMLInputElement>('[data-testid="chat-find-input"]');
          expect(field).not.toBeNull();
          return field!;
        },
        { timeout: 8_000, interval: 16 },
      );
      await vi.waitFor(() => expect(document.activeElement).toBe(input), {
        timeout: 8_000,
        interval: 16,
      });

      await userEvent.fill(page.getByTestId("chat-find-input"), "zeppelin");
      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-testid="chat-find-tally"]')?.textContent).toBe(
            "1 of 1",
          );
          expect(
            document.querySelector('[data-message-id="msg-user-find-in-chat-test"]'),
          ).not.toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-testid="chat-find-bar"]')).toBeNull();
          expect(document.activeElement).toBe(composerEditor);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps long proposed plans lightweight until the user expands them", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithLongProposedPlan(),
    });

    try {
      await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Expand plan",
          ) as HTMLButtonElement | null,
        "Unable to find Expand plan button.",
      );

      expect(document.body.textContent).not.toContain("deep hidden detail only after expand");

      const expandButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll("button")).find(
            (button) => button.textContent?.trim() === "Expand plan",
          ) as HTMLButtonElement | null,
        "Unable to find Expand plan button.",
      );
      expandButton.click();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain("deep hidden detail only after expand");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });
});
