import {
  ORCHESTRATION_WS_METHODS,
  CommandId,
  EventId,
  SideTurnId,
  OrchestrationDispatchCommandError,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  type ServerSettings,
  ThreadParticipantId,
  TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { createModelCapabilities, createModelSelection } from "@threadlines/shared/model";
import * as Effect from "effect/Effect";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore, DraftId } from "../composerDraftStore";
import {
  composerContentsKey,
  recordFailedSend,
  retryFailedSend,
  type FailedSend,
} from "./chat/sendRetry";
import { applySettingsUpdated } from "../rpc/serverState";
import { useRoomRecipientStore } from "../rooms";
import { isTerminalFocused } from "../lib/terminalFocus";
import { useTerminalStateStore } from "../terminalStateStore";
import { requestSetupTerminalReveal } from "./ChatView.logic";
import { nextFrames } from "../lib/frameProbe.browser-harness";

import {
  THREAD_ID,
  PROJECT_ID,
  LOCAL_ENVIRONMENT_ID,
  THREAD_REF,
  THREAD_KEY,
  PROJECT_DRAFT_KEY,
  NOW_ISO,
  fixture,
  rpcHarness,
  wsRequests,
  encodeServerConfig,
  DEFAULT_VIEWPORT,
  PHONE_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  createSnapshotForTargetUser,
  createTerminalContext,
  addThreadToSnapshot,
  waitForThreadDetailSubscription,
  draftIdFromPath,
  serverThreadPath,
  createDraftOnlySnapshot,
  withProjectScripts,
  withCodexModels,
  withPrimaryCapabilities,
  setDraftThreadWithoutWorktree,
  createSnapshotWithPendingUserInput,
  createSnapshotWithPlanFollowUpPrompt,
  waitForLayout,
  waitForElement,
  waitForURL,
  waitForComposerEditor,
  waitForComposerMenuItem,
  pressComposerKey,
  waitForComposerText,
  setComposerSelectionByTextOffsets,
  waitForSendButton,
  findComposerProviderModelPicker,
  findButtonByText,
  waitForButtonByText,
  waitForDraftBranchPicker,
  clickSelectItemContainingText,
  clickComboboxItemContainingText,
  waitForComposerInteractionMode,
  mountChatView,
  registerChatViewSuiteHooks,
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

describe("ChatView (full app): first sends and worktree setup", () => {
  registerChatViewSuiteHooks();

  it("sends bootstrap turn-starts and waits for server setup on first-send worktree drafts", async () => {
    useTerminalStateStore.setState({
      terminalStateByThreadKey: {},
    });
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [THREAD_KEY]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "worktree",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: THREAD_KEY,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: withProjectScripts(createDraftOnlySnapshot(), [
        {
          id: "setup",
          name: "Setup",
          command: "bun install",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
      ]),
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand,
          ) as
            | {
                _tag: string;
                type?: string;
                bootstrap?: {
                  createThread?: { projectId?: string };
                  prepareWorktree?: { projectCwd?: string; baseBranch?: string; branch?: string };
                  runSetupScript?: boolean;
                };
              }
            | undefined;
          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "thread.turn.start",
            bootstrap: {
              createThread: {
                projectId: PROJECT_ID,
              },
              prepareWorktree: {
                projectCwd: "/repo/project",
                baseBranch: "main",
                branch: expect.stringMatching(/^threadlines\/[0-9a-f]{8}$/),
              },
              runSetupScript: true,
            },
          });
        },
        { timeout: 8_000, interval: 16 },
      );

      expect(wsRequests.some((request) => request._tag === WS_METHODS.vcsCreateWorktree)).toBe(
        false,
      );
      expect(
        wsRequests.some(
          (request) =>
            request._tag === WS_METHODS.terminalWrite &&
            request.threadId === THREAD_ID &&
            request.data === "bun install\r",
        ),
      ).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a new worktree's setup terminal only when the script fails, without taking the keyboard", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("setup-terminal"),
        targetText: "Ship it",
      }),
    });
    const appendSetupActivity = (sequence: number, kind: string, payload: object) =>
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: fixture.snapshot.snapshotSequence + sequence,
          eventId: EventId.make(`evt-setup-${sequence}`),
          aggregateKind: "thread",
          aggregateId: THREAD_ID,
          occurredAt: NOW_ISO,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.activity-appended",
          payload: {
            threadId: THREAD_ID,
            activity: {
              id: EventId.make(`activity-setup-${sequence}`),
              kind,
              tone: "info",
              summary: `Setup step ${sequence}`,
              payload: { terminalId: "default", ...payload },
              turnId: null,
              createdAt: new Date().toISOString(),
            },
          },
        },
      });
    const drawer = () => document.querySelector(".thread-terminal-drawer .xterm");

    try {
      const editor = await waitForComposerEditor();
      await waitForThreadDetailSubscription(THREAD_ID);
      requestSetupTerminalReveal(THREAD_KEY, NOW_ISO);
      await page.getByTestId("composer-editor").click();

      appendSetupActivity(1, "setup-script.started", { tracked: true });
      await expect.element(page.getByText("Setup step 1")).toBeInTheDocument();
      expect(drawer()).toBeNull();

      appendSetupActivity(2, "setup-script.failed", { tracked: true, exitCode: 1 });
      await vi.waitFor(() => expect(drawer()).not.toBeNull(), { timeout: 8_000, interval: 16 });
      await vi.waitFor(() =>
        expect(wsRequests.some((request) => request._tag === WS_METHODS.terminalOpen)).toBe(true),
      );
      await nextFrames(5);
      expect(editor.contains(document.activeElement)).toBe(true);

      // Going to its tab puts the keyboard in it, as with any other.
      await page.getByRole("tab", { name: /Terminal 1/ }).click();
      await vi.waitFor(() => expect(isTerminalFocused()).toBe(true));
    } finally {
      await mounted.cleanup();
    }
  });

  /** Sets a goal on a New worktree draft and hands back what the app sent. */
  const setGoalOnWorktreeDraft = async (olderServer: boolean) => {
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [THREAD_KEY]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "worktree",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: THREAD_KEY,
      },
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        if (olderServer) return;
        const capabilities = {
          ...nextFixture.serverConfig.environment.capabilities,
          draftGoalSetup: true,
        };
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          environment: { ...nextFixture.serverConfig.environment, capabilities },
        };
        nextFixture.welcome = {
          ...nextFixture.welcome,
          environment: { ...nextFixture.welcome.environment, capabilities },
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? { sequence: fixture.snapshot.snapshotSequence + 1 }
          : undefined,
    });
    await waitForComposerEditor();
    await page.getByTestId("composer-editor").fill("/goa");
    await (await waitForComposerMenuItem("slash:goal")).click();
    await page.getByPlaceholder(/Objective for the agent/).fill("Get the flaky test green");
    await page.getByRole("button", { name: "Set goal" }).click();
    const dispatched = () =>
      wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand);
    return { mounted, dispatched };
  };

  it("makes a New worktree draft's thread with its goal only after the worktree is cut", async () => {
    // The agent starts on an active goal at once, so the goal can't go to a
    // thread made beforehand in the project folder.
    const { mounted, dispatched } = await setGoalOnWorktreeDraft(false);
    try {
      await vi.waitFor(
        () => {
          expect(dispatched().map((request) => request.type)).toEqual(["thread.goal.set"]);
          expect(dispatched()[0]).toMatchObject({
            threadId: THREAD_ID,
            objective: "Get the flaky test green",
            bootstrap: {
              createThread: { projectId: PROJECT_ID, branch: "main", worktreePath: null },
              prepareWorktree: { projectCwd: "/repo/project", baseBranch: "main" },
              runSetupScript: true,
            },
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("makes a draft's thread first for its goal on a computer still on an older version", async () => {
    // That version can't take the thread and the goal together.
    const { mounted, dispatched } = await setGoalOnWorktreeDraft(true);
    try {
      await vi.waitFor(
        () => {
          expect(dispatched().map((request) => request.type)).toEqual([
            "thread.create",
            "thread.goal.set",
          ]);
          expect(dispatched()[1]).not.toHaveProperty("bootstrap");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { picked: "another model", instanceId: "codex", saved: true },
    // Taking it would hand the thread over and end the goal.
    { picked: "a model on another account", instanceId: "codex_work", saved: false },
  ])("resumes a paused goal with $picked picked", async ({ instanceId, saved }) => {
    const codex = ProviderInstanceId.make("codex");
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("paused-goal"),
      targetText: "Earlier message",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (nextFixture) => {
        withCodexModels(nextFixture);
        const [provider] = nextFixture.serverConfig.providers;
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            provider!,
            { ...provider!, instanceId: ProviderInstanceId.make("codex_work") },
          ],
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          modelSelection: createModelSelection(codex, "gpt-5.6-sol"),
          session: { ...thread.session!, providerInstanceId: codex },
          goal: {
            threadId: THREAD_ID,
            objective: "Get the flaky test green",
            status: "paused" as const,
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            createdAt: NOW_ISO,
            updatedAt: NOW_ISO,
            participantId: null,
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codex,
          },
        })),
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? { sequence: fixture.snapshot.snapshotSequence + 1 }
          : undefined,
    });
    try {
      await waitForComposerEditor();
      const pick = createModelSelection(ProviderInstanceId.make(instanceId), "gpt-6-astra");
      useComposerDraftStore.getState().setModelSelection(THREAD_REF, pick);
      await nextFrames(2);
      await page.getByRole("button", { name: "Resume goal" }).click();

      const sent = () =>
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request.type === "thread.meta.update" || request.type === "thread.goal.set"),
        );
      await vi.waitFor(
        () => expect(sent().at(-1)).toMatchObject({ type: "thread.goal.set", status: "active" }),
        { timeout: 8_000, interval: 16 },
      );
      // Saved first, so the resume runs on it.
      expect(sent().slice(0, -1)).toMatchObject(
        saved ? [{ type: "thread.meta.update", modelSelection: pick }] : [],
      );
      expect(sent()).toHaveLength(saved ? 2 : 1);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    {
      name: "a typed message",
      prompt: "Ship it",
      snapshot: () =>
        createSnapshotForTargetUser({
          targetMessageId: MessageId.make("earlier-message"),
          targetText: "Earlier message",
        }),
      sendButton: waitForSendButton,
    },
    {
      name: "a plan's Implement",
      prompt: "",
      snapshot: () => createSnapshotWithPlanFollowUpPrompt(),
      sendButton: () => waitForButtonByText("Implement"),
    },
  ])(
    "names the message a changed model went out with when it saves the pick after $name",
    async ({ prompt, snapshot, sendButton }) => {
      const codex = ProviderInstanceId.make("codex");
      const base = snapshot();
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        configureFixture: withCodexModels,
        snapshot: {
          ...base,
          threads: base.threads.map((thread) => ({
            ...thread,
            modelSelection: createModelSelection(codex, "gpt-5.6-sol"),
          })),
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: fixture.snapshot.snapshotSequence + 1 }
            : undefined,
      });
      const sent = (type: string) =>
        wsRequests.find(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand && request.type === type,
        );
      try {
        const pick = createModelSelection(codex, "gpt-6-astra");
        useComposerDraftStore.getState().setModelSelection(THREAD_REF, pick);
        useComposerDraftStore.getState().setPrompt(THREAD_REF, prompt);

        (await sendButton()).click();
        await vi.waitFor(() => expect(sent("thread.meta.update")).toBeDefined(), {
          timeout: 8_000,
          interval: 16,
        });

        const { message } = sent("thread.turn.start") as unknown as {
          message: { messageId: string };
        };
        expect(sent("thread.meta.update")).toMatchObject({
          modelSelection: pick,
          sentWith: message.messageId,
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("starts a new thread as a room from the model picker when the computer has Rooms on", async () => {
    setDraftThreadWithoutWorktree();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      // This device never turned Rooms on (a phone through phone link); the
      // computer it talks to did.
      configureFixture: (nextFixture) => {
        withCodexModels(nextFixture);
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: { ...nextFixture.serverConfig.settings, enableRooms: true },
        };
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? { sequence: fixture.snapshot.snapshotSequence + 1 }
          : undefined,
    });

    try {
      const picker = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find the composer's model picker.",
      );
      picker.click();
      const addAgent = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-room-add-agent="true"]'),
        "The model picker should offer Add agent before the first message.",
      );
      addAgent.click();
      const model = await waitForElement(
        () => document.querySelector<HTMLElement>('.model-picker-list [role="option"]'),
        "Unable to find a model to add.",
      );
      model.click();
      const agents = () =>
        useComposerDraftStore.getState().draftThreadsByThreadKey[THREAD_KEY]?.room?.agents ?? [];
      await vi.waitFor(() => expect(agents()).toHaveLength(1), { timeout: 8_000, interval: 16 });
      const agentId = agents()[0]!.id;

      // The first message creates the thread with its agent, and goes to it.
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Review the plan");
      await waitForLayout();
      const sendButton = await waitForSendButton();
      sendButton.click();
      await vi.waitFor(
        () => {
          const turnStart = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          );
          expect(turnStart).toMatchObject({
            participantId: agentId,
            bootstrap: {
              createThread: { participants: [expect.objectContaining({ id: agentId })] },
            },
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  const reviewerId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
  const reviewRoom = (
    scenario:
      | "idle"
      | "saved"
      | "departed"
      | "running"
      | "waiting"
      | "mixed"
      | "older"
      | "default" = "idle",
    viewport = WIDE_FOOTER_VIEWPORT,
  ) => {
    const reviewerLeft = scenario === "departed";
    const withResults = scenario === "saved" || scenario === "running" || reviewerLeft;
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("room-start"),
      targetText: "Check the change",
    });
    const sol = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };
    const astra = { ...sol, model: "gpt-6-astra" };
    const mixed = scenario === "mixed";
    const extraReviewers = [
      { id: reviewerId, driver: "antigravity", model: "Gemini", access: "checkout" },
      {
        id: ThreadParticipantId.make("2b0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
        driver: "cursor",
        model: "Composer",
        access: "snapshot",
      },
    ] as const;
    const reviewInput = {
      batchId: CommandId.make("review"),
      basis: { kind: "uncommitted" as const, files: 1, capturedAt: NOW_ISO, truncated: false },
      diff: "+new",
    };
    const results = [null, reviewerId].flatMap((participantId, i) => {
      const metadata = {
        participantId,
        sideTurnId: SideTurnId.make(`side-${i}`),
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        turnId: null,
        streaming: false,
      };
      return [
        {
          ...metadata,
          id: MessageId.make(`ask-${i}`),
          role: "user" as const,
          requestKind: "review" as const,
          reviewInput,
          text: "Check the retry logic.",
        },
        {
          ...metadata,
          id: MessageId.make(`reply-${i}`),
          role: "assistant" as const,
          text:
            i === 0
              ? "The retry count resets after a timeout."
              : "The timer can fire after cancellation.",
        },
      ];
    });
    return mountChatView({
      viewport,
      configureFixture: (f) => {
        withCodexModels(f);
        if (scenario !== "older") {
          withPrimaryCapabilities(f, { roomReviews: true, roomQueueOnRemoval: true });
        }
        if (scenario === "default") {
          f.serverConfig = {
            ...f.serverConfig,
            settings: { ...f.serverConfig.settings, sourceControlReviewModelSelection: sol },
          };
        }
        if (!mixed) return;
        const codex = f.serverConfig.providers[0]!;
        f.serverConfig = {
          ...f.serverConfig,
          providers: [
            {
              ...codex,
              installed: false,
              status: "warning",
              statusReason: "provider_probe_pending",
              auth: { status: "unknown" },
            },
            ...extraReviewers.map(({ driver, model, access }) => ({
              ...codex,
              instanceId: ProviderInstanceId.make(driver),
              driver: ProviderDriverKind.make(driver),
              roomReviewAccess: access,
              models: [{ ...codex.models[0]!, slug: model, name: model }],
            })),
          ],
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                modelSelection: sol,
                ...(scenario === "waiting"
                  ? {
                      session: {
                        ...thread.session!,
                        awaitedBackgroundTaskCount: 1,
                        pendingBackgroundTaskCount: 1,
                      },
                    }
                  : {}),
                ...(scenario === "running"
                  ? {
                      sideTurns: [
                        {
                          participantId: null,
                          sideTurnId: SideTurnId.make("side-0"),
                          messageId: MessageId.make("ask-0"),
                          kind: "review" as const,
                          status: "running" as const,
                          startedAt: NOW_ISO,
                        },
                      ],
                    }
                  : {}),
                messages: withResults ? [...thread.messages, ...results] : thread.messages,
                participants: mixed
                  ? extraReviewers.map(({ id, driver, model }) => ({
                      id,
                      handle: model,
                      modelSelection: { instanceId: ProviderInstanceId.make(driver), model },
                      joinedAt: NOW_ISO,
                      leftAt: null,
                    }))
                  : [
                      {
                        id: reviewerId,
                        modelSelection: astra,
                        handle: astra.model,
                        role: "Reviewer",
                        joinedAt: NOW_ISO,
                        leftAt: reviewerLeft ? NOW_ISO : null,
                      },
                    ],
                queuedFollowUps:
                  reviewerLeft || mixed
                    ? []
                    : [
                        {
                          participantId: reviewerId,
                          modelSelection: sol,
                          messageId: MessageId.make("queued-review"),
                          text: "Check the retry logic",
                          attachments: [],
                          runtimeMode: "full-access" as const,
                          interactionMode: "default" as const,
                          createdAt: NOW_ISO,
                        },
                      ],
              },
        ),
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? { sequence: fixture.snapshot.snapshotSequence + 1 }
          : undefined,
    });
  };

  const openSourceActions = async () => {
    await page.getByRole("button", { name: "Toggle panel", exact: true }).click();
    const source = await waitForElement(
      () =>
        document.querySelector<HTMLButtonElement>(
          '[data-right-panel-launcher-row="sourceControl"]',
        ),
      "Source tab",
    );
    source.click();
    await page.getByRole("button", { name: "Source control actions" }).click();
  };

  const openReviewMenu = async () => {
    expect(page.getByRole("button", { name: "Review changes" }).elements()).toHaveLength(0);
    await openSourceActions();
    await page.getByRole("menuitem", { name: "Review changes", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "New review thread…" })).toBeVisible();
  };

  const openReview = async () => {
    await openReviewMenu();
    await page.getByRole("menuitem", { name: "Review with room agents…" }).click();
  };

  it("keeps the default reviewer shortcut alongside both review options in rooms", async () => {
    const mounted = await reviewRoom("default");
    try {
      await openReviewMenu();
      await expect
        .element(page.getByRole("menuitem", { name: "Use default reviewer" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Review with room agents…" }))
        .toBeEnabled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens independent review from Source on a phone", async () => {
    const mounted = await reviewRoom("idle", PHONE_VIEWPORT);
    try {
      await openReview();
      await expect.element(page.getByRole("dialog", { name: "Review changes" })).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts an independent review with checkout and diff-only providers together", async () => {
    const mounted = await reviewRoom("mixed");
    try {
      await openReview();
      const dialog = page.getByRole("dialog");
      await vi.waitFor(() =>
        expect(dialog.getByText("Can read checkout", { exact: true }).elements()).toHaveLength(2),
      );
      await expect.element(dialog.getByText("Diff only", { exact: true })).toBeInTheDocument();
      for (const name of ["gpt-5.6-sol", "Gemini", "Composer"]) {
        await dialog.getByRole("checkbox", { name, exact: true }).click();
      }
      await dialog.getByRole("button", { name: "Start 3 reviews" }).click();
      await vi.waitFor(() =>
        expect(wsRequests.find((r) => r.type === "thread.review.start")).toMatchObject({
          reviewers: ["codex", "antigravity", "cursor"].map((instanceId) => ({
            modelSelection: { instanceId },
          })),
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("submits one independent review to two agents without sending the draft", async () => {
    const mounted = await reviewRoom();
    try {
      await page.getByTestId("composer-editor").fill("Keep this draft");
      await openReview();
      await page.getByRole("checkbox", { name: "gpt-5.6-sol" }).click();
      await page.getByRole("checkbox", { name: "gpt-6-astra (Reviewer)" }).click();
      await page.getByText("Compare to HEAD", { exact: true }).click();
      await page.getByLabelText("Base branch, tag or commit").fill("main");
      await page.getByLabelText("Review request").fill("Check the retry logic.");
      await page.getByRole("button", { name: "Start 2 reviews" }).click();
      await vi.waitFor(() =>
        expect(wsRequests.filter((r) => r.type === "thread.review.start")).toMatchObject([
          {
            threadId: THREAD_ID,
            base: "main",
            request: "Check the retry logic.",
            reviewers: [
              { participantId: null, modelSelection: { model: "gpt-5.6-sol" } },
              { participantId: reviewerId, modelSelection: { model: "gpt-6-astra" } },
            ],
          },
        ]),
      );
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await expect
        .element(page.getByTestId("composer-editor"))
        .toHaveTextContent("Keep this draft");
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([false, true])(
    "reopens results from a saved review together (reviewer left: %s)",
    async (left) => {
      const mounted = await reviewRoom(left ? "departed" : "saved");
      try {
        await openReview();
        await page.getByRole("button", { name: "Past reviews" }).click();
        const dialog = page.getByRole("dialog", { name: "Compare reviews" });
        await vi.waitFor(() => {
          expect(dialog.element().textContent).toContain("The retry count resets after a timeout.");
          expect(dialog.element().textContent).toContain("The timer can fire after cancellation.");
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("stops a live reviewer from the box attached to the composer", async () => {
    const mounted = await reviewRoom("running");
    try {
      const button = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-chat-composer-form] [data-side-box] button[aria-label="Stop review by gpt-5.6-sol"]',
          ),
        "Missing live review",
      );
      button.click();
      await vi.waitFor(() =>
        expect(wsRequests.filter((r) => r.type === "thread.side-turn.interrupt")).toMatchObject([
          { sideTurnId: "side-0" },
        ]),
      );
      expect(wsRequests.some((r) => r.type === "thread.turn.interrupt")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("can stop one independent review without stopping the thread", async () => {
    const mounted = await reviewRoom("running");
    try {
      await openReview();
      await page.getByRole("button", { name: "Past reviews" }).click();
      await page.getByRole("button", { name: "Stop review by gpt-5.6-sol" }).click();
      await vi.waitFor(() =>
        expect(wsRequests.find((r) => r.type === "thread.side-turn.interrupt")).toMatchObject({
          sideTurnId: "side-0",
        }),
      );
      expect(wsRequests.some((r) => r.type === "thread.turn.interrupt")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("disables independent review for the agent waiting on background work", async () => {
    const mounted = await reviewRoom("waiting");
    try {
      await openReview();
      await expect.element(page.getByRole("checkbox", { name: "gpt-5.6-sol" })).toBeDisabled();
      await expect
        .element(page.getByRole("checkbox", { name: "gpt-6-astra (Reviewer)" }))
        .toBeEnabled();
    } finally {
      await mounted.cleanup();
    }
  });

  async function pressDeleteOnReviewer() {
    const picker = await waitForElement(findComposerProviderModelPicker, "Missing model picker.");
    picker.click();
    const pill = await waitForElement(
      () => document.querySelector<HTMLElement>(`[data-room-agent-row="${reviewerId}"]`),
      "Missing reviewer in the model picker.",
    );
    // The picker focuses search again on the opening frame, after the pill appears.
    await waitForLayout();
    pill.focus();
    expect(document.activeElement).toBe(pill);
    await userEvent.keyboard("{Delete}");
  }

  it("keeps queued messages safe on a computer without room reviews or queue decisions", async () => {
    const mounted = await reviewRoom("older");
    try {
      await waitForElement(() => document.querySelector("[data-chat-follow-up-queue]"), "queue");
      await openSourceActions();
      await expect
        .element(page.getByRole("menuitem", { name: "Review changes with Codex..." }))
        .toBeVisible();
      expect(
        page.getByRole("menuitem", { name: "Review changes", exact: true }).elements(),
      ).toHaveLength(0);
      await userEvent.keyboard("{Escape}");
      await pressDeleteOnReviewer();
      await vi.waitFor(() => expect(document.body.textContent).toContain("queued messages first"));
      expect(wsRequests.some((request) => request.type === "thread.participant.remove")).toBe(
        false,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["cancel", "redirect"])(
    "asks before removing a queued recipient and lets the user %s",
    async (choice) => {
      const mounted = await reviewRoom("idle", DEFAULT_VIEWPORT);
      try {
        const queue = await waitForElement(
          () => document.querySelector("[data-chat-follow-up-queue]"),
          "queue",
        );
        expect(queue.textContent).toContain("Reviewer · gpt-6-astra");
        await pressDeleteOnReviewer();
        const remove = () => wsRequests.find((r) => r.type === "thread.participant.remove");
        await vi.waitFor(() =>
          expect(page.getByRole("dialog").element().textContent).toContain("Check the retry logic"),
        );
        expect(remove()).toBeUndefined();
        await page
          .getByText(choice === "cancel" ? "Cancel queued message" : "Redirect to gpt-5.6-sol", {
            exact: true,
          })
          .click();
        await page
          .getByRole("button", {
            name: choice === "cancel" ? "Remove and cancel message" : "Remove and redirect",
          })
          .click();
        await vi.waitFor(() =>
          expect(remove()).toMatchObject({
            participantId: reviewerId,
            queue: {
              messageIds: ["queued-review"],
              action:
                choice === "cancel"
                  ? { type: "cancel" }
                  : { type: "redirect", participantId: null },
            },
          }),
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  // Each row: what the message box had picked before the chat moved to its backup.
  it.each([
    { box: "no pick", drafted: null },
    { box: "the first account picked", drafted: "codex" },
  ])(
    "sends to the first account once a move is called off, with $box",
    async ({ box, drafted }) => {
      const first = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6-sol");
      const claude = ProviderDriverKind.make("claudeAgent");
      const backup = createModelSelection(ProviderInstanceId.make("backup"), "claude-fable-5");
      const base = createSnapshotForTargetUser({
        targetMessageId: MessageId.make("moved"),
        targetText: "Earlier message",
      });
      const thread = base.threads[0]!;
      const moved = {
        ...thread.messages.find(({ role }) => role === "user")!,
        id: MessageId.make(`moved-with-${box}`),
        agentModels: {
          primary: {
            modelSelection: backup,
            nameIndex: 1,
            automaticSwitchFrom: first.instanceId,
            automaticSwitchFromModel: first,
            ...(thread.latestTurn ? { automaticSwitchAfterTurn: thread.latestTurn.turnId } : {}),
          },
        },
      };
      useComposerDraftStore.getState().setModelSelection(THREAD_REF, drafted ? first : null);
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        configureFixture: (next) => {
          withCodexModels(next);
          const [codex] = next.serverConfig.providers;
          next.serverConfig = {
            ...next.serverConfig,
            providers: [
              codex!,
              {
                ...codex!,
                instanceId: backup.instanceId,
                driver: claude,
                displayName: "Backup",
                models: [{ ...codex!.models[0]!, slug: backup.model, name: backup.model }],
              },
            ],
          };
        },
        snapshot: {
          ...base,
          threads: [
            {
              ...thread,
              messages: [moved],
              modelSelection: backup,
              session: {
                ...thread.session!,
                providerName: claude,
                providerInstanceId: backup.instanceId,
              },
            },
          ],
        },
        resolveRpc: (body) =>
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
            ? { sequence: fixture.snapshot.snapshotSequence + 2 }
            : undefined,
      });
      try {
        const picker = await waitForElement(
          findComposerProviderModelPicker,
          "Unable to find the composer's model picker.",
        );
        await vi.waitFor(() => expect(picker.textContent).toContain(backup.model));

        // What Stop does on the server while the backup is starting.
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: fixture.snapshot.snapshotSequence + 1,
            eventId: EventId.make("evt-move-called-off"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: NOW_ISO,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.meta-updated",
            payload: { threadId: THREAD_ID, modelSelection: first, updatedAt: NOW_ISO },
          },
        });
        await page.getByTestId("composer-editor").fill("Go on");
        await userEvent.keyboard("{Enter}");

        await vi.waitFor(() => {
          expect(wsRequests.find((request) => request.type === "thread.turn.start")).toMatchObject({
            modelSelection: first,
          });
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("asks the room's own agent on the model picked while another agent works", async () => {
    const worker = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const saved = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("room-side"),
      targetText: "Earlier message",
      sessionStatus: "running",
      sessionActiveTurnId: TurnId.make("work"),
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          modelSelection: saved,
          session: { ...thread.session!, participantId: worker },
          participants: [
            {
              id: worker,
              handle: "gpt-5.6-sol 2",
              modelSelection: saved,
              joinedAt: NOW_ISO,
              leftAt: null,
            },
          ],
        })),
      },
    });
    try {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      const picker = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find the model picker.",
      );
      picker.click();
      const astra = await waitForElement(
        () =>
          [...document.querySelectorAll<HTMLElement>('.model-picker-list [role="option"]')].find(
            (option) => option.textContent?.includes("gpt-6-astra"),
          ) ?? null,
        "Unable to find gpt-6-astra.",
      );
      astra.click();
      await vi.waitFor(() => expect(picker.textContent).toContain("gpt-6-astra"));
      await page.getByTestId("composer-editor").fill("Check the diff");
      await expect.element(page.getByLabelText("Ask gpt-6-astra now")).toBeVisible();
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(
          wsRequests.find((request) => request.type === "thread.side-turn.start"),
        ).toMatchObject({
          participantId: null,
          modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
        });
      });
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  it.each([
    { scenario: "a guest review", handle: "gpt-6-astra", guest: true, expected: "gpt-6-astra 2" },
    // The first Astra switched models. The other still owns its numbered handle.
    {
      scenario: "a model switch",
      handle: "gpt-6-astra 2",
      guest: false,
      expected: "gpt-6-astra 3",
    },
  ])("avoids reserved agent names after $scenario", async ({ handle, guest, expected }) => {
    const base = createSnapshotForTargetUser({
      targetMessageId: "msg-user-guest-name" as MessageId,
      targetText: "guest name",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: withCodexModels,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.6-sol",
                },
                participants: [
                  {
                    id: "7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" as ThreadParticipantId,
                    handle,
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-6-astra",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: guest ? NOW_ISO : null,
                    guest,
                  },
                ],
              }
            : thread,
        ),
      },
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand
          ? { sequence: fixture.snapshot.snapshotSequence + 1 }
          : undefined,
    });

    try {
      const picker = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find the composer's model picker.",
      );
      picker.click();
      const addAgent = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('[data-room-add-agent="true"]'),
        "Unable to find Add agent.",
      );
      if (!guest) {
        expect(document.querySelector("[data-room-agents-bar]")?.textContent).toContain(handle);
      }
      addAgent.click();
      const astra = await waitForElement(
        () =>
          [...document.querySelectorAll<HTMLElement>('.model-picker-list [role="option"]')].find(
            (option) => option.textContent?.includes("gpt-6-astra"),
          ) ?? null,
        "Unable to find gpt-6-astra to add.",
      );
      astra.click();
      await vi.waitFor(
        () => {
          const added = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.participant.add",
          ) as { participant?: { handle?: string } } | undefined;
          expect(added?.participant?.handle).toBe(expected);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  it("uses the live Codex default when bootstrapping an unpinned local draft", async () => {
    setDraftThreadWithoutWorktree();
    const snapshot = createDraftOnlySnapshot();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        projects: snapshot.projects.map((project) => ({
          ...project,
          defaultModelSelection: null,
        })),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            {
              ...nextFixture.serverConfig.providers[0]!,
              models: [
                {
                  slug: "gpt-5.5",
                  name: "GPT-5.5",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
                {
                  slug: "gpt-5.6-sol",
                  name: "GPT-5.6 Sol",
                  isCustom: false,
                  isDefault: true,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
            },
          ],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Use the provider default");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as
            | {
                modelSelection?: { instanceId?: string; model?: string };
                bootstrap?: {
                  createThread?: {
                    modelSelection?: { instanceId?: string; model?: string };
                  };
                };
              }
            | undefined;

          expect(turnStartRequest?.modelSelection).toMatchObject({
            instanceId: "codex",
            model: "gpt-5.6-sol",
          });
          expect(turnStartRequest?.bootstrap?.createThread?.modelSelection).toMatchObject({
            instanceId: "codex",
            model: "gpt-5.6-sol",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  /**
   * Push one provider-auth event down the same subscription the composer
   * notice attaches to when it starts a sign-in.
   */
  function emitProviderAuthEvent(
    event:
      | { type: "command"; flow: string; command: string }
      | { type: "output"; data: string }
      | { type: "status"; status: string; exitCode: number | null; detail: string | null },
  ) {
    rpcHarness.emitStreamValue(WS_METHODS.providerAuthSubscribe, {
      instanceId: "codex",
      createdAt: new Date().toISOString(),
      ...event,
    });
  }

  async function mountSignedOutProviderSend(options: {
    /** Providers the recheck behind "I've signed in" resolves with. */
    refreshedProviders: (signedOut: ServerProvider) => ReadonlyArray<ServerProvider>;
  }) {
    setDraftThreadWithoutWorktree();
    let signedOutProvider: ServerProvider | null = null;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        signedOutProvider = {
          ...nextFixture.serverConfig.providers[0]!,
          status: "warning",
          auth: { status: "unauthenticated" },
        };
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [signedOutProvider],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        // `providerAuth.start` succeeds with void; the harness's default `{}`
        // would fail the response decode and surface as a start error.
        if (body._tag === WS_METHODS.providerAuthStart) {
          return null;
        }
        if (body._tag === WS_METHODS.serverRefreshProviders) {
          return {
            providers: encodeServerConfig({
              ...fixture.serverConfig,
              providers: options.refreshedProviders(signedOutProvider!),
            }).providers,
          };
        }
        return undefined;
      },
    });

    const turnStartRequests = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.start",
      );

    useComposerDraftStore.getState().setPrompt(THREAD_REF, "Explain this repo");
    await waitForLayout();

    (await waitForSendButton()).click();

    const confirmSignedIn = await waitForButtonByText("I've signed in");
    // The turn never left the client, and the draft survived the interruption.
    expect(turnStartRequests()).toHaveLength(0);
    expect(document.body.textContent).toContain("Codex needs sign-in.");
    expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
      "Explain this repo",
    );

    const providerAuthStartRequests = () =>
      wsRequests.filter((request) => request._tag === WS_METHODS.providerAuthStart);

    return { confirmSignedIn, mounted, providerAuthStartRequests, turnStartRequests };
  }

  it("signs in from the held-send notice and releases the message without a second click", async () => {
    const { mounted, providerAuthStartRequests, turnStartRequests } =
      await mountSignedOutProviderSend({
        refreshedProviders: (signedOut) => [
          { ...signedOut, status: "ready", auth: { status: "authenticated" } },
        ],
      });

    try {
      (await waitForButtonByText("Sign in")).click();

      // The login runs in the server's own PTY, never in the thread's terminal.
      await vi.waitFor(
        () => {
          expect(providerAuthStartRequests()).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(providerAuthStartRequests()[0]).toMatchObject({ instanceId: "codex", flow: "login" });

      emitProviderAuthEvent({ type: "command", flow: "login", command: "codex login" });
      emitProviderAuthEvent({ type: "status", status: "running", exitCode: null, detail: null });
      emitProviderAuthEvent({ type: "output", data: "Opening browser to complete sign-in\r\n" });

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(
            "Signing in… Opening browser to complete sign-in",
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      emitProviderAuthEvent({ type: "status", status: "succeeded", exitCode: 0, detail: null });

      await vi.waitFor(
        () => {
          expect(turnStartRequests()).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      // The success recheck is not a bypass, and it fires exactly once.
      await waitForLayout();
      expect(turnStartRequests()).toHaveLength(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["Sign in", "I've signed in"])(
    "keeps a held message the user went on writing instead of sending it after %j",
    async (button) => {
      const { mounted, providerAuthStartRequests, turnStartRequests } =
        await mountSignedOutProviderSend({
          refreshedProviders: (signedOut) => [
            { ...signedOut, status: "ready", auth: { status: "authenticated" } },
          ],
        });

      try {
        const goOnWriting = async () => {
          useComposerDraftStore.getState().setPrompt(THREAD_REF, "Explain this repo, but don't");
          await waitForLayout();
        };
        if (button === "Sign in") {
          (await waitForButtonByText(button)).click();
          await vi.waitFor(() => expect(providerAuthStartRequests()).toHaveLength(1), {
            timeout: 8_000,
            interval: 16,
          });
          emitProviderAuthEvent({ type: "command", flow: "login", command: "codex login" });
          emitProviderAuthEvent({
            type: "status",
            status: "running",
            exitCode: null,
            detail: null,
          });
          await expect.element(page.getByText("Signing in…").first()).toBeVisible();
          await goOnWriting();
          emitProviderAuthEvent({ type: "status", status: "succeeded", exitCode: 0, detail: null });
        } else {
          await goOnWriting();
          (await waitForButtonByText(button)).click();
        }

        await expect
          .element(page.getByText("You changed your message, so it wasn't sent."))
          .toBeVisible();
        expect(turnStartRequests()).toHaveLength(0);
        expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
          "Explain this repo, but don't",
        );
        // Signed in now, so sending it is one ordinary click.
        (await waitForSendButton()).click();
        await vi.waitFor(() => expect(turnStartRequests()).toHaveLength(1), {
          timeout: 8_000,
          interval: 16,
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("keeps the held message and shows the last line when the sign-in fails", async () => {
    const { mounted, providerAuthStartRequests, turnStartRequests } =
      await mountSignedOutProviderSend({
        refreshedProviders: (signedOut) => [signedOut],
      });

    try {
      (await waitForButtonByText("Sign in")).click();

      await vi.waitFor(
        () => {
          expect(providerAuthStartRequests()).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      emitProviderAuthEvent({ type: "command", flow: "login", command: "codex login" });
      emitProviderAuthEvent({ type: "status", status: "running", exitCode: null, detail: null });
      emitProviderAuthEvent({ type: "output", data: "error: could not reach auth.openai.com\r\n" });
      emitProviderAuthEvent({
        type: "status",
        status: "failed",
        exitCode: 1,
        detail: "codex login exited with code 1.",
      });

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(
            "Sign-in failed. codex login exited with code 1.",
          );
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(turnStartRequests()).toHaveLength(0);
      // The action comes back so the user can try again, and the draft is intact.
      await expect.element(page.getByRole("button", { name: "Sign in" })).toBeVisible();
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
        "Explain this repo",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends the held message once the recheck behind I've signed in comes back clean", async () => {
    const { confirmSignedIn, mounted, turnStartRequests } = await mountSignedOutProviderSend({
      refreshedProviders: (signedOut) => [
        { ...signedOut, status: "ready", auth: { status: "authenticated" } },
      ],
    });

    try {
      confirmSignedIn.click();

      await vi.waitFor(
        () => {
          expect(turnStartRequests()).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      // The recheck is not a bypass: exactly one turn, through the normal gate.
      await waitForLayout();
      expect(turnStartRequests()).toHaveLength(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps holding the message when the recheck still reports a signed-out provider", async () => {
    const { confirmSignedIn, mounted, turnStartRequests } = await mountSignedOutProviderSend({
      refreshedProviders: (signedOut) => [signedOut],
    });

    try {
      confirmSignedIn.click();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain("Still signed out.");
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(turnStartRequests()).toHaveLength(0);
      expect(document.body.textContent).toContain("The last sign-in did not complete.");
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
        "Explain this repo",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not send thread B's draft to thread A when switching threads during I've signed in recheck", async () => {
    const secondThreadId = "thread-signin-recheck-b" as ThreadId;
    const secondThreadRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, secondThreadId);
    const secondThreadKey = scopedThreadKey(secondThreadRef);
    const snapshot = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-signin-recheck-a" as MessageId,
        targetText: "Thread A prompt",
      }),
      secondThreadId,
    );

    let signedOutProvider: ServerProvider | null = null;
    let resolveRefresh!: (value: unknown) => void;
    const refreshPromise = new Promise<unknown>((resolve) => {
      resolveRefresh = resolve;
    });
    let refreshRequests = 0;

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (nextFixture) => {
        signedOutProvider = {
          ...nextFixture.serverConfig.providers[0]!,
          status: "warning",
          auth: { status: "unauthenticated" },
        };
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [signedOutProvider],
        };
      },
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        if (body._tag === WS_METHODS.serverRefreshProviders) {
          refreshRequests += 1;
          return refreshPromise;
        }
        return undefined;
      },
    });

    const turnStartRequests = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.start",
      );

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Held message for A");
      useComposerDraftStore.getState().setPrompt(secondThreadRef, "Unsent draft in B");
      await waitForComposerText("Held message for A");

      (await waitForSendButton()).click();
      const confirmSignedIn = await waitForButtonByText("I've signed in");
      expect(turnStartRequests()).toHaveLength(0);

      // Start the recheck in thread A, then switch to thread B before it returns.
      confirmSignedIn.click();
      await vi.waitFor(
        () => {
          expect(refreshRequests).toBe(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Switch A -> B, trigger a fresh preflight notice on B, then return to A while
      // A's original refresh is still pending.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: secondThreadId,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(secondThreadId),
        "Route should switch to thread B.",
      );
      await vi.waitFor(
        async () => {
          const editor = await waitForComposerEditor();
          expect(editor.textContent).toContain("Unsent draft in B");
        },
        { timeout: 8_000, interval: 16 },
      );

      // Returning to thread A before its stale refresh resolves must still invalidate
      // that earlier recheck so it neither dispatches on A nor touches B.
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
        "Route should return to thread A.",
      );
      await waitForComposerText("Held message for A");

      // Now thread A's stale refresh comes back authenticated: it must NOT dispatch.
      resolveRefresh({
        providers: encodeServerConfig({
          ...fixture.serverConfig,
          providers: [
            {
              ...signedOutProvider!,
              status: "ready",
              auth: { status: "authenticated" },
            },
          ],
        }).providers,
      });
      await waitForLayout();

      expect(turnStartRequests()).toHaveLength(0);
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
        "Held message for A",
      );
      expect(useComposerDraftStore.getState().draftsByThreadKey[secondThreadKey]?.prompt).toBe(
        "Unsent draft in B",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps per-thread send guards and isolates failed-send recovery when switching threads", async () => {
    const secondThreadId = "thread-send-isolation-b" as ThreadId;
    const secondThreadRef = scopeThreadRef(LOCAL_ENVIRONMENT_ID, secondThreadId);
    const secondThreadKey = scopedThreadKey(secondThreadRef);
    const snapshot = addThreadToSnapshot(
      createSnapshotForTargetUser({
        targetMessageId: "msg-user-send-iso-a" as MessageId,
        targetText: "Existing A",
      }),
      secondThreadId,
    );

    let releaseThreadAFailure!: () => void;
    const threadAFailureGate = new Promise<void>((resolve) => {
      releaseThreadAFailure = resolve;
    });
    let threadADispatches = 0;

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      resolveRpc: (body) => {
        if (
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.turn.start"
        ) {
          if (body.threadId === THREAD_ID) {
            threadADispatches += 1;
            return Effect.promise(() => threadAFailureGate).pipe(
              Effect.flatMap(() =>
                Effect.fail(new OrchestrationDispatchCommandError({ message: "Thread A failed." })),
              ),
            );
          }
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });

    const turnStartRequestsFor = (targetId: ThreadId) =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.start" &&
          request.threadId === targetId,
      );

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Prompt for A");
      await waitForComposerText("Prompt for A");
      (await waitForSendButton()).click();

      await vi.waitFor(
        () => {
          expect(threadADispatches).toBe(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Switch to thread B while thread A's dispatch is still in flight.
      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: secondThreadId,
        },
      });
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(secondThreadId),
        "Route should switch to thread B.",
      );

      // Sending in thread B must not be blocked by thread A's in-flight send.
      useComposerDraftStore.getState().setPrompt(secondThreadRef, "Prompt for B");
      await vi.waitFor(
        async () => {
          const editor = await waitForComposerEditor();
          expect(editor.textContent).toContain("Prompt for B");
        },
        { timeout: 8_000, interval: 16 },
      );
      (await waitForSendButton()).click();
      await vi.waitFor(
        () => {
          expect(turnStartRequestsFor(secondThreadId)).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Start typing a new draft in B, then let thread A's send fail.
      useComposerDraftStore.getState().setPrompt(secondThreadRef, "Keep typing in B");
      await vi.waitFor(
        async () => {
          const editor = await waitForComposerEditor();
          expect(editor.textContent).toContain("Keep typing in B");
        },
        { timeout: 8_000, interval: 16 },
      );

      releaseThreadAFailure();

      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
            "Prompt for A",
          );
        },
        { timeout: 8_000, interval: 16 },
      );
      await waitForLayout();

      // Thread A's restored draft must not include thread B's text, and thread B's
      // composer and stored draft must stay untouched.
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
        "Prompt for A",
      );
      expect(useComposerDraftStore.getState().draftsByThreadKey[secondThreadKey]?.prompt).toBe(
        "Keep typing in B",
      );
      expect((await waitForComposerEditor()).textContent).toContain("Keep typing in B");
    } finally {
      await mounted.cleanup();
    }
  });

  /** A first send the server refuses, with the message back in the composer. */
  async function mountRefusedFirstSend(refusedTurnStarts = 1, pastes: string[] = []) {
    setDraftThreadWithoutWorktree();
    let turnStartsAnswered = 0;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      resolveRpc: (body) => {
        if (
          body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand ||
          body.type !== "thread.turn.start"
        ) {
          return undefined;
        }
        turnStartsAnswered += 1;
        return turnStartsAnswered <= refusedTurnStarts
          ? Effect.fail(new OrchestrationDispatchCommandError({ message: "Not allowed." }))
          : { sequence: fixture.snapshot.snapshotSequence + 1 };
      },
    });
    const turnStarts = () =>
      wsRequests.flatMap((request) =>
        request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
        request.type === "thread.turn.start"
          ? [request as unknown as Record<string, unknown>]
          : [],
      );

    useComposerDraftStore.getState().setPrompt(THREAD_REF, "Explain this repo", pastes);
    await waitForLayout();
    (await waitForSendButton()).click();
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Couldn't send the message"),
    );
    expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
      "Explain this repo",
    );
    return { mounted, turnStarts };
  }

  /**
   * The failed send a Retry would hold, as the failure path records it.
   * `chat` logs what the chat is asked to show while the retry goes.
   */
  function failedSendFor(first: Record<string, unknown>, chat: string[] = []): FailedSend {
    const { _tag: _ignored, ...command } = first;
    return {
      failureId: recordFailedSend(THREAD_KEY),
      threadKey: THREAD_KEY,
      environmentId: LOCAL_ENVIRONMENT_ID,
      command: command as unknown as FailedSend["command"],
      draftTarget: THREAD_REF,
      contents: composerContentsKey(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)),
      showSending: async () => {
        chat.push("going out");
        return () => chat.push("taken back");
      },
      onAccepted: vi.fn(),
    };
  }

  it("offers no Retry for a message the server refused", async () => {
    const { mounted } = await mountRefusedFirstSend();

    try {
      // A refusal is an answer: the message waits in the box, to change or send.
      await waitForLayout();
      expect(findButtonByText("Retry")).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("retries the very command that failed, taking the message out of the box", async () => {
    const { mounted, turnStarts } = await mountRefusedFirstSend();
    const prompt = () =>
      useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt ?? "";

    try {
      const [first] = turnStarts();
      const chat: string[] = [];
      const failed = failedSendFor(first!, chat);
      const retrying = retryFailedSend(failed);
      // Out of the box while it goes, so Send can't send it a second time,
      // and the chat shows it going out, as a send does.
      expect(prompt()).toBe("");
      await expect(retrying).resolves.toEqual({ outcome: "sent" });
      expect(chat).toEqual(["going out"]);
      const [, second] = turnStarts();
      // Unchanged, id included: the server's receipt knows a repeat.
      expect(second).toEqual(first);
      expect(failed.onAccepted).toHaveBeenCalledOnce();
      // One retry per failure.
      await expect(retryFailedSend(failed)).resolves.toEqual({ outcome: "skipped" });
      expect(turnStarts()).toHaveLength(2);
      expect(chat).toEqual(["going out"]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("puts the message back when the retry fails too", async () => {
    const { mounted, turnStarts } = await mountRefusedFirstSend(2, ["this repo"]);
    const pastedTexts = () =>
      useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.pastedTexts;

    try {
      // Still known as words from elsewhere, after the send and after the retry.
      expect(pastedTexts()).toEqual(["this repo"]);
      const [first] = turnStarts();
      const chat: string[] = [];
      const result = await retryFailedSend(failedSendFor(first!, chat));
      expect(result).toMatchObject({ outcome: "failed", latest: true });
      expect(pastedTexts()).toEqual(["this repo"]);
      expect(chat).toEqual(["going out", "taken back"]);
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
        "Explain this repo",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("skips a retry once the message was edited, or a newer failure replaced it", async () => {
    const { mounted, turnStarts } = await mountRefusedFirstSend();

    try {
      const [first] = turnStarts();
      const chat: string[] = [];
      const older = failedSendFor(first!, chat);
      const latest = failedSendFor(first!, chat);
      await expect(retryFailedSend(older)).resolves.toEqual({ outcome: "skipped" });

      // An edit is the user's own next message: it stays, and nothing is sent.
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Explain this repo, briefly");
      await expect(retryFailedSend(latest)).resolves.toEqual({ outcome: "skipped" });
      expect(turnStarts()).toHaveLength(1);
      // A retry that doesn't go shows nothing going out.
      expect(chat).toEqual([]);
      expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt).toBe(
        "Explain this repo, briefly",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps custom provider instance ids when bootstrapping a local draft thread", async () => {
    setDraftThreadWithoutWorktree();
    const openRouterInstanceId = ProviderInstanceId.make("claude_openrouter");
    const openRouterSelection = createModelSelection(openRouterInstanceId, "openai/gpt-5.5");
    useComposerDraftStore.getState().setModelSelection(THREAD_REF, openRouterSelection);

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            ...nextFixture.serverConfig.providers,
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: ProviderInstanceId.make("claudeAgent"),
              enabled: true,
              installed: true,
              version: "2.1.117",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: NOW_ISO,
              models: [
                {
                  slug: "claude-opus-4-7",
                  name: "Claude Opus 4.7",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              slashCommands: [],
              skills: [],
            },
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: openRouterInstanceId,
              displayName: "Claude OpenRouter",
              enabled: true,
              installed: true,
              version: "2.1.117",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: NOW_ISO,
              models: [
                {
                  slug: "claude-opus-4-7",
                  name: "Claude Opus 4.7",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
          settings: {
            ...nextFixture.serverConfig.settings,
            providerInstances: {
              ...nextFixture.serverConfig.settings.providerInstances,
              [openRouterInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                displayName: "Claude OpenRouter",
                config: { customModels: ["openai/gpt-5.5"] },
              },
            },
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Hello there");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as
            | {
                modelSelection?: { instanceId?: string; model?: string };
                bootstrap?: {
                  createThread?: {
                    modelSelection?: { instanceId?: string; model?: string };
                  };
                };
              }
            | undefined;

          expect(turnStartRequest?.modelSelection).toMatchObject({
            instanceId: openRouterInstanceId,
            model: "openai/gpt-5.5",
          });
          expect(turnStartRequest?.bootstrap?.createThread?.modelSelection).toMatchObject({
            instanceId: openRouterInstanceId,
            model: "openai/gpt-5.5",
          });
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps new-worktree mode on empty server threads and bootstraps the first send", async () => {
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
        ),
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 1,
            refs: [
              {
                name: "main",
                current: true,
                isDefault: true,
                worktreePath: null,
              },
            ],
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");

      await vi.waitFor(
        () => {
          expect(findButtonByText("New worktree")).toBeTruthy();
        },
        { timeout: 8_000, interval: 16 },
      );

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as
            | {
                _tag: string;
                type?: string;
                bootstrap?: {
                  createThread?: { projectId?: string };
                  prepareWorktree?: { projectCwd?: string; baseBranch?: string; branch?: string };
                  runSetupScript?: boolean;
                };
              }
            | undefined;

          expect(turnStartRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "thread.turn.start",
            bootstrap: {
              prepareWorktree: {
                projectCwd: "/repo/project",
                baseBranch: "main",
                branch: expect.stringMatching(/^threadlines\/[0-9a-f]{8}$/),
              },
              runSetupScript: true,
            },
          });
          expect(turnStartRequest?.bootstrap?.createThread).toBeUndefined();
          expect(
            wsRequests.some(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.meta.update" &&
                "title" in request,
            ),
          ).toBe(false);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("updates the selected worktree base branch on empty server threads", async () => {
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
        ),
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 2,
            refs: [
              {
                name: "main",
                current: true,
                isDefault: true,
                worktreePath: null,
              },
              {
                name: "release/next",
                current: false,
                isDefault: false,
                worktreePath: null,
              },
            ],
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");
      (await waitForButtonByText("From main")).click();
      await clickComboboxItemContainingText("release/next");

      await vi.waitFor(
        () => {
          expect(findButtonByText("From release/next")).toBeTruthy();
        },
        { timeout: 8_000, interval: 16 },
      );

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as
            | {
                _tag: string;
                type?: string;
                bootstrap?: {
                  prepareWorktree?: { baseBranch?: string };
                };
              }
            | undefined;

          expect(turnStartRequest?.bootstrap?.prepareWorktree?.baseBranch).toBe("release/next");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a draft's base on the setting until the user picks one", async () => {
    // A local draft carrying its checkout's branch, as one opened from a
    // local thread does.
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [THREAD_KEY]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "local",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: THREAD_KEY,
      },
    });
    const settingsNaming = (base: ServerSettings["newWorktreeBase"]): ServerSettings => ({
      ...fixture.serverConfig.settings,
      newWorktreeBase: base,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            newWorktreeBase: { from: "named", branch: "develop" },
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          const refs =
            body.query === "develop"
              ? [{ name: "develop", current: false, isDefault: false, worktreePath: null }]
              : [
                  { name: "main", current: true, isDefault: true, worktreePath: null },
                  { name: "release/next", current: false, isDefault: false, worktreePath: null },
                ];
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: refs.length,
            refs,
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });
    const draftBase = () => useComposerDraftStore.getState().draftThreadsByThreadKey[THREAD_KEY];

    try {
      const workspace = await waitForElement(
        () =>
          document.querySelector<HTMLElement>(
            '[data-testid="branch-toolbar-sentence"] [aria-label="Workspace"]',
          ),
        "Unable to find the workspace picker.",
      );
      workspace.click();
      await clickSelectItemContainingText("New worktree");
      await waitForDraftBranchPicker({ preposition: "from", branch: "develop" });

      // A changed setting moves a base nobody picked.
      applySettingsUpdated(settingsNaming({ from: "default", branch: "develop" }));
      const picker = await waitForDraftBranchPicker({ preposition: "from", branch: "main" });

      // A base the user picks stays when the setting changes again.
      picker.click();
      await clickComboboxItemContainingText("release/next");
      await waitForDraftBranchPicker({ preposition: "from", branch: "release/next" });
      applySettingsUpdated(settingsNaming({ from: "named", branch: "develop" }));
      await waitForLayout();
      await waitForDraftBranchPicker({ preposition: "from", branch: "release/next" });
      expect(draftBase()).toMatchObject({ branch: "release/next" });
      expect(draftBase()?.branchFromSetting).toBeUndefined();

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();
      (await waitForSendButton()).click();
      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as { bootstrap?: { prepareWorktree?: { baseBranch?: string } } } | undefined;
          expect(turnStartRequest?.bootstrap?.prepareWorktree?.baseBranch).toBe("release/next");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts a new worktree from the branch the computer's setting names", async () => {
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            newWorktreeBase: { from: "named", branch: "develop" },
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          // The unfiltered first page doesn't reach `develop`; only a search does.
          const refs =
            body.query === "develop"
              ? [{ name: "develop", current: false, isDefault: false, worktreePath: null }]
              : [{ name: "main", current: true, isDefault: true, worktreePath: null }];
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: refs.length,
            refs,
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");

      await vi.waitFor(
        () => {
          expect(findButtonByText("From develop")).toBeTruthy();
        },
        { timeout: 8_000, interval: 16 },
      );

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();
      (await waitForSendButton()).click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as { bootstrap?: { prepareWorktree?: { baseBranch?: string } } } | undefined;

          expect(turnStartRequest?.bootstrap?.prepareWorktree?.baseBranch).toBe("develop");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("starts a new worktree from a per-project newWorktreeBase override over the computer setting", async () => {
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            newWorktreeBase: { from: "default", branch: "" },
            sourceControlProjectOverrides: {
              [PROJECT_ID]: {
                newWorktreeBase: { from: "named", branch: "release/v2" },
              },
            },
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          const refs =
            body.query === "release/v2"
              ? [{ name: "release/v2", current: false, isDefault: false, worktreePath: null }]
              : [{ name: "main", current: true, isDefault: true, worktreePath: null }];
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: refs.length,
            refs,
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");

      await vi.waitFor(
        () => {
          expect(findButtonByText("From release/v2")).toBeTruthy();
        },
        { timeout: 8_000, interval: 16 },
      );

      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship project override");
      await waitForLayout();
      (await waitForSendButton()).click();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as { bootstrap?: { prepareWorktree?: { baseBranch?: string } } } | undefined;

          expect(turnStartRequest?.bootstrap?.prepareWorktree?.baseBranch).toBe("release/v2");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("waits for a slow branch list instead of failing a New worktree send", async () => {
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    // The branch list on a busy repository can take seconds. It answers only
    // once the message has been sent.
    let releaseRefs: () => void = () => {};
    const refsReleased = new Promise<void>((resolve) => {
      releaseRefs = resolve;
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
        ),
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          return refsReleased.then(() => ({
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 2,
            refs: [
              { name: "feature/current", current: true, isDefault: false, worktreePath: null },
              { name: "main", current: false, isDefault: true, worktreePath: null },
            ],
          }));
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });

    const turnStart = () =>
      wsRequests.find(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.start",
      ) as { bootstrap?: { prepareWorktree?: { baseBranch?: string } } } | undefined;

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");
      // Until the list says which branch is the default, the row says that
      // much, not the branch the checkout happens to be on.
      await waitForButtonByText("From default branch");
      expect(findButtonByText("From feature/current")).toBeFalsy();
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();
      (await waitForSendButton()).click();
      await waitForLayout();

      expect(document.body.textContent).not.toContain("Select a base branch");
      expect(turnStart()).toBeUndefined();

      releaseRefs();
      // The "New worktrees from" setting's default: the default branch, not
      // the branch the project's checkout is on.
      await vi.waitFor(
        () => expect(turnStart()?.bootstrap?.prepareWorktree?.baseBranch).toBe("main"),
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      releaseRefs();
      await mounted.cleanup();
    }
  });

  it("takes back a New worktree send whose branch isn't found, keeping what was typed since", async () => {
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    let releaseRefs: () => void = () => {};
    const refsReleased = new Promise<void>((resolve) => {
      releaseRefs = resolve;
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
        ),
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          // No branches at all: nothing for a new worktree to start from.
          return refsReleased.then(() => ({
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 0,
            refs: [],
          }));
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });
    const userMessages = () =>
      [...document.querySelectorAll('[data-message-role="user"]')].map(
        (row) => row.textContent ?? "",
      );

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();
      (await waitForSendButton()).click();
      await vi.waitFor(
        () => expect(userMessages().some((text) => text.includes("Ship it"))).toBe(true),
        {
          timeout: 8_000,
          interval: 16,
        },
      );
      // The user starts the next message while the first one waits.
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Next idea");
      releaseRefs();

      await vi.waitFor(
        () =>
          expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt).toBe(
            "Ship it\n\nNext idea",
          ),
        { timeout: 8_000, interval: 16 },
      );
      expect(userMessages().some((text) => text.includes("Ship it"))).toBe(false);
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.start",
        ),
      ).toBe(false);
    } finally {
      releaseRefs();
      await mounted.cleanup();
    }
  });

  it("keeps a waiting New worktree send's branch picker off until it goes", async () => {
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    // The setting names `develop`, whose search is slow; the plain list is not.
    let releaseSearch: () => void = () => {};
    const searchReleased = new Promise<void>((resolve) => {
      releaseSearch = resolve;
    });
    const refsPage = (refs: ReadonlyArray<Record<string, unknown>>) => ({
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: refs.length,
      refs,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? Object.assign({}, thread, { session: null }) : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            newWorktreeBase: { from: "named", branch: "develop" },
          },
        };
      },
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          return body.query === "develop"
            ? searchReleased.then(() =>
                refsPage([
                  { name: "develop", current: false, isDefault: false, worktreePath: null },
                ]),
              )
            : refsPage([
                { name: "main", current: true, isDefault: true, worktreePath: null },
                { name: "release/next", current: false, isDefault: false, worktreePath: null },
              ]);
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();
      (await waitForSendButton()).click();
      await waitForLayout();

      // The send has its place while it waits for the setting's branch, which
      // the row already names (not the checkout's branch, main).
      expect((await waitForButtonByText("From develop")).disabled).toBe(true);
      releaseSearch();

      await vi.waitFor(
        () => {
          const turnStartRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as { bootstrap?: { prepareWorktree?: { baseBranch?: string } } } | undefined;
          expect(turnStartRequest?.bootstrap?.prepareWorktree?.baseBranch).toBe("develop");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      releaseSearch();
      await mounted.cleanup();
    }
  });

  it("clears pending worktree overrides when switching empty server threads", async () => {
    const secondThreadId = "thread-browser-test-second" as ThreadId;
    const snapshot = addThreadToSnapshot(createDraftOnlySnapshot(), THREAD_ID);
    const snapshotWithSecondThread = addThreadToSnapshot(snapshot, secondThreadId);
    const snapshotWithTwoThreads = {
      ...snapshotWithSecondThread,
      threads: snapshotWithSecondThread.threads.map((thread) => {
        if (thread.id === THREAD_ID) {
          return Object.assign({}, thread, { session: null, title: "Thread alpha" });
        }
        if (thread.id === secondThreadId) {
          return Object.assign({}, thread, { session: null, title: "Thread beta" });
        }
        return thread;
      }),
    };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: snapshotWithTwoThreads,
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 2,
            refs: [
              {
                name: "main",
                current: true,
                isDefault: true,
                worktreePath: null,
              },
              {
                name: "release/next",
                current: false,
                isDefault: false,
                worktreePath: null,
              },
            ],
          };
        }
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return {
            sequence: fixture.snapshot.snapshotSequence + 1,
          };
        }
        return undefined;
      },
    });

    try {
      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");
      (await waitForButtonByText("From main")).click();
      await clickComboboxItemContainingText("release/next");

      await vi.waitFor(
        () => {
          expect(findButtonByText("From release/next")).toBeTruthy();
        },
        { timeout: 8_000, interval: 16 },
      );

      await mounted.router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: LOCAL_ENVIRONMENT_ID,
          threadId: secondThreadId,
        },
      });

      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(secondThreadId),
        "Route should switch to the second empty server thread.",
      );

      await vi.waitFor(
        () => {
          expect(findButtonByText("Current checkout")).toBeTruthy();
          expect(findButtonByText("From release/next")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );

      (await waitForButtonByText("Current checkout")).click();
      await clickSelectItemContainingText("New worktree");

      await vi.waitFor(
        () => {
          expect(findButtonByText("From main")).toBeTruthy();
          expect(findButtonByText("From release/next")).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  // The server cuts the worktree inside the bootstrap request, so that is the
  // window in which the user should read "Preparing worktree", not "Sending",
  // and the thread does not exist on the server yet: the chat still names the
  // agent the message went to, as it was sent.
  it.each([
    { to: "the thread's own agent", roomAgent: false, working: "Opus 4.7" },
    { to: "another agent in the room", roomAgent: true, working: "gpt-6-astra" },
  ])("shows the worktree preparation state for a first message to $to", async (testCase) => {
    const roomAgentId = ThreadParticipantId.make("5f1e2d3c-4b5a-4c6d-8e7f-9a0b1c2d3e4f");
    useTerminalStateStore.setState({
      terminalStateByThreadKey: {},
    });
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [THREAD_KEY]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "worktree",
          ...(testCase.roomAgent
            ? {
                room: {
                  agents: [
                    {
                      id: roomAgentId,
                      handle: "GPT-6 Astra",
                      modelSelection: createModelSelection(
                        ProviderInstanceId.make("codex"),
                        "gpt-6-astra",
                      ),
                    },
                  ],
                },
              }
            : {}),
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: THREAD_KEY,
      },
    });
    if (testCase.roomAgent) {
      useRoomRecipientStore.getState().choose(THREAD_REF, roomAgentId);
    }
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    useComposerDraftStore
      .getState()
      .setModelSelection(THREAD_REF, createModelSelection(claudeInstanceId, "claude-opus-4-7"));

    let resolveDispatch!: (value: { sequence: number }) => void;
    const dispatchPromise = new Promise<{ sequence: number }>((resolve) => {
      resolveDispatch = resolve;
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      // As main.tsx mounts it: React runs mount effects twice in development.
      strictMode: true,
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            ...nextFixture.serverConfig.providers,
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: claudeInstanceId,
              enabled: true,
              installed: true,
              version: "2.1.117",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: NOW_ISO,
              models: [
                {
                  slug: "claude-opus-4-7",
                  name: "Claude Opus 4.7",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        };
      },
      snapshot: withProjectScripts(createDraftOnlySnapshot(), [
        {
          id: "setup",
          name: "Setup",
          command: "bun install",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
      ]),
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return dispatchPromise;
        }
        return undefined;
      },
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Ship it");
      await waitForLayout();

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          expect(
            wsRequests.some((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand),
          ).toBe(true);
          expect(document.querySelector('button[aria-label="Preparing worktree"]')).toBeTruthy();
          expect(document.querySelector('button[aria-label="Sending"]')).toBeNull();
          const workingLine = document.querySelector('[data-turn-working-anchor="true"]');
          expect(workingLine?.textContent).toContain(testCase.working);
          expect(workingLine?.textContent).not.toContain("gpt-5.6");
          // The pickers under the composer give way to what is being done.
          expect(document.querySelector('[data-testid="branch-toolbar-sentence"]')).toBeNull();
          expect(
            document.querySelector('[data-testid="branch-toolbar-preparing"]')?.textContent,
          ).toBe("Preparing a new worktree from main");
        },
        { timeout: 8_000, interval: 16 },
      );

      // A model picked while it waits is for the next message, not this one.
      useComposerDraftStore
        .getState()
        .setModelSelection(
          THREAD_REF,
          createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.6-sol"),
        );
      await vi.waitFor(
        () => {
          expect(
            document.querySelector('[data-chat-provider-model-picker="true"]')?.textContent,
          ).not.toContain("Opus 4.7");
        },
        { timeout: 8_000, interval: 16 },
      );
      expect(document.querySelector('[data-turn-working-anchor="true"]')?.textContent).toContain(
        testCase.working,
      );

      // The chat view is rebuilt while it waits (another page and back, the
      // server taking the message meanwhile): the send still shows on its
      // thread, as it went out, until the thread's own state answers it.
      const threadPath = mounted.router.state.location.pathname;
      await mounted.router.navigate({ to: "/usage" });
      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-turn-working-anchor="true"]')).toBeNull();
        },
        { timeout: 8_000, interval: 16 },
      );
      resolveDispatch({ sequence: fixture.snapshot.snapshotSequence + 1 });
      await waitForLayout();
      await mounted.router.navigate({ to: threadPath });
      await vi.waitFor(
        () => {
          expect(document.querySelector('button[aria-label="Preparing worktree"]')).toBeTruthy();
          expect(
            document.querySelector('[data-testid="branch-toolbar-preparing"]')?.textContent,
          ).toBe("Preparing a new worktree from main");
          expect(
            document.querySelector('[data-turn-working-anchor="true"]')?.textContent,
          ).toContain(testCase.working);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      resolveDispatch({ sequence: fixture.snapshot.snapshotSequence + 1 });
      await mounted.cleanup();
    }
  });

  it.each([false, true])(
    "refreshes stale thread detail after an accepted send with async question %s",
    async (hasAsyncQuestion) => {
      const mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: hasAsyncQuestion
          ? createSnapshotWithPendingUserInput({ isBlocking: false })
          : createSnapshotForTargetUser({
              targetMessageId: "msg-user-stale-send" as MessageId,
              targetText: "stale send",
            }),
        resolveRpc: (body) => {
          if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
            return {
              sequence: fixture.snapshot.snapshotSequence + 1,
            };
          }
          return undefined;
        },
      });

      try {
        await waitForThreadDetailSubscription(THREAD_ID);
        const initialSubscriptionCount = wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.subscribeThread &&
            request.threadId === THREAD_ID,
        ).length;

        useComposerDraftStore.getState().setPrompt(THREAD_REF, "reconcile this send");
        const sendButton = await waitForSendButton();
        sendButton.click();

        await vi.waitFor(
          () => {
            expect(
              wsRequests.some(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.turn.start",
              ),
            ).toBe(true);
            expect(document.querySelector('button[aria-label="Sending"]')).toBeTruthy();
          },
          { timeout: 8_000, interval: 16 },
        );

        await vi.waitFor(
          () => {
            expect(
              wsRequests.filter(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.subscribeThread &&
                  request.threadId === THREAD_ID,
              ).length,
            ).toBeGreaterThan(initialSubscriptionCount);
          },
          { timeout: 8_000, interval: 16 },
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("toggles plan mode with Shift+Tab only while the composer is focused", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-target-hotkey" as MessageId,
        targetText: "hotkey target",
      }),
    });

    try {
      await waitForComposerInteractionMode("Build");

      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();

      await waitForComposerInteractionMode("Build");

      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      await waitForComposerInteractionMode("Plan");

      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      await waitForComposerInteractionMode("Build");
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses the active draft route session when changing the base branch", async () => {
    const staleDraftId = draftIdFromPath("/draft/draft-stale-branch-session");
    const activeDraftId = draftIdFromPath("/draft/draft-active-branch-session");

    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [staleDraftId]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: `${PROJECT_DRAFT_KEY}:stale`,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "worktree",
        },
        [activeDraftId]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "main",
          worktreePath: null,
          envMode: "worktree",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [`${PROJECT_DRAFT_KEY}:stale`]: staleDraftId,
        [PROJECT_DRAFT_KEY]: activeDraftId,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      initialPath: `/draft/${activeDraftId}`,
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 2,
            refs: [
              {
                name: "main",
                current: true,
                isDefault: true,
                worktreePath: null,
              },
              {
                name: "release/next",
                current: false,
                isDefault: false,
                worktreePath: null,
              },
            ],
          };
        }
        return undefined;
      },
    });

    try {
      const branchButton = await waitForDraftBranchPicker({ preposition: "from", branch: "main" });
      branchButton.click();

      await clickComboboxItemContainingText("release/next");

      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().getDraftSession(activeDraftId)?.branch).toBe(
            "release/next",
          );
          expect(useComposerDraftStore.getState().getDraftSession(staleDraftId)?.branch).toBe(
            "main",
          );
        },
        { timeout: 8_000, interval: 16 },
      );

      await waitForDraftBranchPicker({ preposition: "from", branch: "release/next" });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the new worktree branch picker anchored at the top when opening with a preselected branch", async () => {
    const draftId = DraftId.make("draft-branch-picker-scroll-regression");
    const branches = [
      {
        name: "feature/current",
        current: true,
        isDefault: false,
        worktreePath: null,
      },
      {
        name: "main",
        current: false,
        isDefault: true,
        worktreePath: null,
      },
      ...Array.from({ length: 48 }, (_, index) => ({
        name: `feature/${String(index).padStart(2, "0")}`,
        current: false,
        isDefault: false,
        worktreePath: null,
      })),
      {
        name: "feature/selected",
        current: false,
        isDefault: false,
        worktreePath: null,
      },
    ];

    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        [draftId]: {
          threadId: THREAD_ID,
          environmentId: LOCAL_ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: PROJECT_DRAFT_KEY,
          createdAt: NOW_ISO,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature/selected",
          worktreePath: null,
          envMode: "worktree",
        },
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {
        [PROJECT_DRAFT_KEY]: draftId,
      },
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createDraftOnlySnapshot(),
      initialPath: `/draft/${draftId}`,
      resolveRpc: (body) => {
        if (body._tag === WS_METHODS.vcsListRefs) {
          return {
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: branches.length,
            refs: branches,
          };
        }
        return undefined;
      },
    });

    try {
      const branchButton = await waitForDraftBranchPicker({
        preposition: "from",
        branch: "feature/selected",
      });
      branchButton.click();

      await waitForElement(
        () => document.querySelector<HTMLInputElement>('input[placeholder="Search refs..."]'),
        "Unable to find ref search input.",
      );

      const popup = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="combobox-popup"]'),
        "Unable to find the branch picker popup.",
      );

      await vi.waitFor(
        () => {
          const popupSpans = Array.from(popup.querySelectorAll("span"));
          expect(
            popupSpans.some((element) => element.textContent?.trim() === "feature/current"),
          ).toBe(true);
          expect(popupSpans.some((element) => element.textContent?.trim() === "main")).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("surrounds selected plain text and preserves the inner selection for repeated wrapping", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-basic" as MessageId,
        targetText: "surround basic",
      }),
    });

    try {
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "selected");
      await waitForComposerText("selected");
      await setComposerSelectionByTextOffsets({ start: 0, end: "selected".length });
      await pressComposerKey("(");
      await waitForComposerText("(selected)");

      await pressComposerKey("[");
      await waitForComposerText("([selected])");
    } finally {
      await mounted.cleanup();
    }
  });

  it("follows a sent message while the message box empties and the phone keyboard closes", async () => {
    const keyboardHeight = 300;
    const withKeyboard = (open: number) => ({
      ...PHONE_VIEWPORT,
      height: PHONE_VIEWPORT.height - keyboardHeight * open,
    });
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-send-follows" as MessageId,
        targetText: "initial",
      }),
    });

    try {
      const list = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-chat-messages-list="true"]'),
        "Unable to find messages list.",
      );
      const distanceFromEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight;
      await mounted.setContainerSize(withKeyboard(1));
      const emptyBoxListHeight = list.clientHeight;
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, Array.from({ length: 10 }, (_, i) => `draft line ${i}`).join("\n"));
      await vi.waitFor(() => {
        expect(list.clientHeight).toBeLessThan(emptyBoxListHeight - 100);
        expect(distanceFromEnd()).toBeLessThanOrEqual(1);
      });

      // The keyboard closes over the same frames that empty the box and add
      // the message, so the list gets taller while its content grows.
      (await waitForSendButton()).click();
      const steps = 12;
      for (let step = 1; step <= steps; step += 1) {
        void mounted.setContainerSize(withKeyboard(1 - step / steps));
        await nextFrames(1);
      }
      await vi.waitFor(() => expect(list.textContent).toContain("draft line 0"));
      // The button waits 150ms before it shows.
      await new Promise((resolve) => window.setTimeout(resolve, 250));

      expect(distanceFromEnd()).toBeLessThanOrEqual(1);
      expect(document.querySelector('button[aria-label="Scroll to bottom"]')).toBeNull();
    } finally {
      await mounted.cleanup();
    }
  });

  it("marks what the user attached or was handed, and leaves their own words and notes", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-marks" as MessageId,
        targetText: "initial",
      }),
    });

    try {
      const drafts = useComposerDraftStore.getState();
      const comment = "> The owner said to delete the old table.";
      drafts.setPrompt(THREAD_REF, `Is this comment right?\n${comment}`, [comment]);
      drafts.addTranscriptHighlightContext(THREAD_REF, {
        id: "highlight-marks",
        threadId: THREAD_ID,
        createdAt: NOW_ISO,
        sourceMessageId: "msg-assistant-marks" as MessageId,
        sourceRole: "assistant",
        selectedText: "You approved the push.",
        note: "I did not approve that.",
      });
      drafts.addTerminalContext(
        THREAD_REF,
        createTerminalContext({
          id: "ctx-marks",
          terminalLabel: "Terminal 1",
          lineStart: 1,
          lineEnd: 1,
          text: "Proceed with the deploy? yes",
        }),
      );

      const sendButton = await waitForSendButton();
      sendButton.click();

      const turnStart = await vi.waitFor(() => {
        const request = wsRequests.find(
          (candidate) =>
            candidate._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            candidate.type === "thread.turn.start",
        ) as unknown as
          | { message: { text: string }; pastedRanges?: Array<{ start: number; end: number }> }
          | undefined;
        expect(request).toBeDefined();
        return request!;
      });
      const { text } = turnStart.message;
      const marked = (turnStart.pastedRanges ?? [])
        .map(({ start, end }) => text.slice(start, end))
        .join("\n---\n");
      for (const brought of [comment, "You approved the push.", "Proceed with the deploy? yes"]) {
        expect(marked).toContain(brought);
      }
      for (const own of ["Is this comment right?", "I did not approve that."]) {
        expect(text).toContain(own);
        expect(marked).not.toContain(own);
      }
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends an app card's /goal as a message instead of setting it", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-card-goal" as MessageId,
        targetText: "initial",
      }),
    });

    try {
      const command = "/goal Push this branch";
      useComposerDraftStore.getState().setPrompt(THREAD_REF, command, [command]);
      (await waitForSendButton()).click();
      const sent = await vi.waitFor(() => {
        const request = wsRequests.find(
          (candidate) =>
            candidate._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (candidate.type === "thread.turn.start" || candidate.type === "thread.goal.set"),
        );
        expect(request).toBeDefined();
        return request;
      });
      expect(sent).toMatchObject({
        type: "thread.turn.start",
        message: { text: command },
        composer: "plain",
        pastedRanges: [{ start: 0, end: command.length }],
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends attachment-only messages with empty text", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-att-only" as MessageId,
        targetText: "initial",
      }),
    });

    try {
      const file = new File(["png"], "policy.png", { type: "image/png" });
      useComposerDraftStore.getState().addAttachments(THREAD_REF, [
        {
          type: "image",
          id: "img-att-only",
          name: "policy.png",
          mimeType: "image/png",
          sizeBytes: file.size,
          previewUrl: "data:image/png;base64,iVBORw0KGgo=",
          file,
        },
      ]);

      const sendButton = await waitForSendButton();
      sendButton.click();

      await vi.waitFor(
        () => {
          const turnStart = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ) as { message?: { text?: string; attachments?: unknown[] } } | undefined;
          expect(turnStart?.message?.text).toBe("");
          expect(turnStart?.message?.attachments).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );

      expect(document.body.textContent ?? "").not.toContain("User attached one or more");
    } finally {
      await mounted.cleanup();
    }
  });
});
