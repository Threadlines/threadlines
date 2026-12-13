/** Check exactly what the composer sends for a shortcut on an existing conversation. */
import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import {
  EventId,
  type ClientOrchestrationCommand,
  ProviderDriverKind,
  ProviderInstanceId,
  MessageId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  type OrchestrationThread,
  type ScheduledTaskRequest,
  SecretRequestId,
  SettingsChangeRequestId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { __resetLocalApiForTests } from "../localApi";
import { TransportRequestLostError } from "../rpc/transportError";
import { applySettingsUpdated } from "../rpc/serverState";
import { page, userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "../composerDraftStore";
import { __setEnvironmentApiOverrideForTests, readEnvironmentApi } from "../environmentApi";
import {
  __setComputerLinksClientForTests,
  useComputerLinksStore,
} from "../environments/links/computerLinks";
import { useScheduledTasksStore } from "../lib/scheduledTasksState";
import { useSavedEnvironmentRuntimeStore } from "../environments/runtime";
import { roomAgentModelSelection, useRoomRecipientStore } from "../rooms";
import { selectThreadByRef, useStore } from "../store";
import { useLocalDispatchStore } from "./chat/localDispatch";
import { canOfferReplyPrompts } from "./chat/replyPrompts";
import { forgetFailedSend } from "./chat/sendRetry";
import {
  CLAUDE_TEST_PROVIDER,
  clickComboboxItemContainingText,
  composerDraftFor,
  createAssistantMessage,
  createSnapshotWithPendingUserInput,
  createSnapshotWithPlanFollowUpPrompt,
  createTerminalContext,
  createUserMessage,
  DEFAULT_VIEWPORT,
  fakeComputerLinksClient,
  findComposerProviderModelPicker,
  fixture,
  FLEET_REMOTE_ENVIRONMENT_ID,
  fleetLinksSnapshot,
  fleetPendingRequest,
  isoAt,
  injectRemoteEnvironmentThreads,
  mountChatView,
  PHONE_VIEWPORT,
  LOCAL_ENVIRONMENT_ID,
  registerChatViewSuiteHooks,
  saveFleetComputers,
  THREAD_ID,
  THREAD_KEY,
  THREAD_REF,
  waitForComposerText,
  waitForElement,
  waitForLayout,
  waitForServerConfigToApply,
  waitForThreadDetailLoaded,
  withCodexModels,
  withComputerLinksFixture,
  withPrimaryCapabilities,
  wsRequests,
} from "./ChatView.browser-harness";

vi.mock("./chat/sendRetry", { spy: true });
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

const plan = createSnapshotWithPlanFollowUpPrompt();
const thread = plan.threads[0]!;
const turn = thread.latestTurn!;
const question = createUserMessage({
  id: MessageId.make("question"),
  text: "Did the check pass?",
  offsetSeconds: 1_000,
});
const reply = {
  ...createAssistantMessage({
    id: MessageId.make("reply"),
    text: "The check passed.",
    offsetSeconds: 1_009,
  }),
  turnId: turn.turnId,
};
const settled: OrchestrationThread = {
  ...thread,
  interactionMode: "default",
  proposedPlans: [],
  messages: [question, reply],
  latestTurn: { ...turn, assistantMessageId: reply.id },
};

const showPlan = () => page.getByRole("button", { name: "Show my plan", exact: true });
const roomAgent = {
  id: ThreadParticipantId.make("cccccccc-dddd-4eee-8fff-111111111111"),
  handle: "Opus",
  modelSelection: { instanceId: CLAUDE_TEST_PROVIDER.instanceId, model: "claude-opus-4-7" },
  joinedAt: isoAt(1),
  leftAt: null,
};
const suggestion = "Compare the last two test runs";
const suggestedReply = {
  ...reply,
  agentModels: { primary: { modelSelection: thread.modelSelection, nameIndex: 1 } },
  text: reply.text + "\n\n```threadlines-prompts\nWhat's left?\n" + suggestion + "\n```",
};
const draftSuggestion = () =>
  page.getByRole("button", { name: "Draft “" + suggestion + "”", exact: true });
const settingsAndTurn = (setting: string) =>
  wsRequests.filter(
    (request) =>
      (request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ||
        request._tag === ORCHESTRATION_WS_METHODS.sendReplyPrompt) &&
      request.threadId === THREAD_ID &&
      (request.type === setting || request.type === "thread.turn.start"),
  );
const sends = () =>
  wsRequests.filter(
    (request) =>
      (request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand ||
        request._tag === ORCHESTRATION_WS_METHODS.sendReplyPrompt) &&
      (request.type === "thread.turn.start" ||
        request.type === "thread.message.user.record" ||
        request.type === "thread.follow-up.submit" ||
        request.type === "thread.approval.respond" ||
        request.type === "thread.user-input.respond"),
  );

function chat(changes: Partial<OrchestrationThread> = {}) {
  return {
    viewport: DEFAULT_VIEWPORT,
    snapshot: { ...plan, threads: [{ ...settled, ...changes }] },
  };
}

async function expectBlocked() {
  await waitForThreadDetailLoaded(THREAD_ID);
  await expect.element(page.getByText(reply.text, { exact: true })).toBeVisible();
  await waitForServerConfigToApply();
  expect(showPlan().query()).toBeNull();
  expect(sends()).toHaveLength(0);
}

describe("Follow-up prompt buttons", () => {
  registerChatViewSuiteHooks();
  // Close the client before the next mount replaces the simulated RPC server.
  afterEach(() => __resetLocalApiForTests());

  it("respects waits in the open chat even when the sidebar reports none", async () => {
    await using _mounted = await mountChatView(chat());
    await expect.element(showPlan()).toBeEnabled();
    const current = selectThreadByRef(useStore.getState(), THREAD_REF)!;
    const answer = current.messages.at(-1)!;
    expect(canOfferReplyPrompts(current, answer)).toBe(true);
    const waiting = {
      status: "waiting",
      participantId: null,
      turnId: turn.turnId,
      createdAt: isoAt(301),
      noted: false,
    } as const;
    expect(
      canOfferReplyPrompts(
        {
          ...current,
          pendingSettingsChange: false,
          settingsRequests: [
            {
              ...waiting,
              requestId: SettingsChangeRequestId.make("settings"),
              changes: [{ place: "appearance.theme", value: "light" }],
            },
          ],
        },
        answer,
      ),
    ).toBe(false);
    expect(
      canOfferReplyPrompts(
        {
          ...current,
          pendingSecretRequest: false,
          secretRequests: [
            {
              ...waiting,
              requestId: SecretRequestId.make("secret"),
              name: "TEST_KEY",
              reason: "Run the test.",
              use: { kind: "env_file", path: ".env.local" },
              replaces: false,
            },
          ],
        },
        answer,
      ),
    ).toBe(false);
    expect(
      canOfferReplyPrompts(
        {
          ...current,
          pendingPeerMessage: false,
          peerMessages: {
            pending: [
              {
                runtimeAgentId: "fixture-agent",
                requestId: "peer-approval",
                senderThreadId: THREAD_ID,
                targetThreadId: ThreadId.make("peer"),
                targetTitle: "Follow-up",
                message: "The test passed.",
                mode: "wake",
                turnId: turn.turnId,
                participantId: null,
                sessionKey: "fixture-session",
                canRemember: true,
                ceiling: { runtimeMode: "approval-required", interactionMode: "default" },
                createdAt: isoAt(301),
              },
            ],
            receipts: [],
            inbox: [],
          },
        },
        answer,
      ),
    ).toBe(false);
  });

  it.each([
    ["codex", "codex", "gpt-5"],
    ["claudeAgent", "claudeAgent", "claude-opus-4-7"],
    ["antigravity", "antigravity", "gemini"],
    ["acpRegistry", "cline", "cline-model"],
  ])(
    "uses the existing %s thread and sends exactly one user turn",
    async (driver, instance, model) => {
      const instanceId = ProviderInstanceId.make(instance);
      const options = chat({
        modelSelection: { instanceId, model },
        session: { ...thread.session!, providerName: driver },
        interactionMode: "plan",
      });
      await using mounted = await mountChatView({
        ...options,
        viewport: instance === "codex" ? DEFAULT_VIEWPORT : PHONE_VIEWPORT,
        configureFixture(fixture) {
          const provider = {
            ...fixture.serverConfig.providers[0]!,
            driver: ProviderDriverKind.make(driver),
            instanceId,
          };
          fixture.serverConfig = { ...fixture.serverConfig, providers: [provider] };
        },
      });
      const original = mounted.router.state.location.pathname;
      await expect.element(showPlan()).toBeVisible();
      await document.fonts.ready;
      const section = page
        .getByText(reply.text, { exact: true })
        .element()
        .closest("[data-assistant-message-section]")!;
      expect(section.contains(showPlan().element())).toBe(true);
      expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth);
      expect(sends()).toHaveLength(0);
      if (instance === "codex") {
        (showPlan().element() as HTMLButtonElement).focus();
        await userEvent.keyboard("{Enter}");
      } else {
        const button = showPlan().element() as HTMLButtonElement;
        button.click();
        button.click();
      }
      await vi.waitFor(() => expect(sends()).toHaveLength(1));
      await waitForLayout();
      expect(sends()).toHaveLength(1);
      expect(sends()[0]).toMatchObject({
        type: "thread.turn.start",
        threadId: THREAD_ID,
        promptReply: { messageId: reply.id },
        message: { role: "user", text: "Show my plan", attachments: [] },
        modelSelection: { instanceId },
        interactionMode: "plan",
        runtimeMode: settled.runtimeMode,
      });
      expect(sends()[0]).not.toHaveProperty("sourceProposedPlan");
      expect(sends()[0]).not.toHaveProperty("bootstrap");
      expect(mounted.router.state.location.pathname).toBe(original);
      expect(showPlan().query()).toBeNull();
    },
  );

  it.each([
    [false, "Summarize this chat"],
    [true, "Check PR status"],
  ] as const)(
    "matches the second shortcut to the thread's linked PRs (%s)",
    async (linked, text) => {
      await using _mounted = await mountChatView(
        chat({
          linkedPullRequests: linked
            ? [
                {
                  number: 42,
                  url: "https://github.com/example/project/pull/42",
                  autoFix: false,
                  autoMerge: null,
                },
              ]
            : [],
        }),
      );
      const shortcut = page.getByRole("button", { name: text, exact: true });
      await expect.element(shortcut).toBeVisible();
      await shortcut.click();
      await vi.waitFor(() => expect(sends()).toHaveLength(1));
      expect(sends()[0]).toMatchObject({
        type: "thread.turn.start",
        threadId: THREAD_ID,
        message: { text },
      });
    },
  );

  it.each(["unchanged", "before dispatch", "rooms disabled", "after dispatch"])(
    "follows room options %s and keeps the main agent's model",
    async (change) => {
      const { id, modelSelection } = roomAgent;
      const { choose, chosen, agentOptions } = useRoomRecipientStore.getState();
      onTestFinished(() => useRoomRecipientStore.setState({ chosen, agentOptions }));
      choose(THREAD_REF, id);
      // An unsaved main-model selection must not follow a send to the other agent.
      useComposerDraftStore.getState().setModelSelection(THREAD_REF, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6-astra",
      });
      await using _mounted = await mountChatView({
        ...chat({
          participants: [roomAgent],
          messages: [question, { ...reply, participantId: id }],
          session: { ...thread.session!, participantId: id, providerName: "claudeAgent" },
        }),
        configureFixture(fixture) {
          withCodexModels(fixture);
          fixture.serverConfig = {
            ...fixture.serverConfig,
            providers: [...fixture.serverConfig.providers, CLAUDE_TEST_PROVIDER],
          };
        },
      });
      await expect.element(showPlan()).toBeEnabled();
      const stale = showPlan().element() as HTMLButtonElement;
      choose(THREAD_REF, null);
      stale.click();
      await expectBlocked();
      choose(THREAD_REF, id);
      const options = [{ id: "effort", value: "high" }];
      if (change === "after dispatch") {
        useComposerDraftStore.getState().setRuntimeMode(THREAD_REF, "approval-required");
        const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
        __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, {
          ...api,
          orchestration: {
            ...api.orchestration,
            dispatchCommand: async (command) => {
              const result = await api.orchestration.dispatchCommand(command);
              if (command.type === "thread.turn.start") {
                useRoomRecipientStore.getState().setAgentOptions(THREAD_REF, id, options);
                choose(THREAD_REF, null);
              }
              return result;
            },
          },
        });
        await waitForLayout();
      }
      if (change === "before dispatch" || change === "rooms disabled") {
        await expect.element(showPlan()).toBeEnabled();
        (showPlan().element() as HTMLButtonElement).click();
        if (change === "rooms disabled") {
          applySettingsUpdated({ ...fixture.serverConfig.settings, enableRooms: false });
        } else {
          useRoomRecipientStore.getState().setAgentOptions(THREAD_REF, id, options);
        }
        await vi.waitFor(() =>
          expect(document.body.innerText).toContain("The chat or composer changed"),
        );
        expect(sends()).toHaveLength(0);
        if (change === "before dispatch")
          expect(roomAgentModelSelection(THREAD_REF, roomAgent).options).toEqual(options);
        return;
      }
      await showPlan().click();
      await vi.waitFor(() =>
        expect(useLocalDispatchStore.getState().byThreadKey[THREAD_KEY]?.acceptedAt).toBeTypeOf(
          "number",
        ),
      );
      await waitForLayout();
      if (change === "after dispatch") {
        expect(roomAgentModelSelection(THREAD_REF, roomAgent).options).toEqual(options);
        expect(useRoomRecipientStore.getState().chosen[THREAD_KEY]).toBeNull();
      }
      expect(settingsAndTurn("thread.meta.update")).toMatchObject([
        {
          type: "thread.turn.start",
          participantId: id,
          modelSelection,
          message: { text: "Show my plan" },
        },
      ]);
    },
  );

  it("offers a generated lookup and puts other suggestions into an editable draft", async () => {
    await using _mounted = await mountChatView(chat({ messages: [question, suggestedReply] }));
    const lookup = page.getByRole("button", { name: "What's left?", exact: true });
    await expect.element(lookup).toBeVisible();
    await expect.element(page.getByText(reply.text, { exact: true })).toBeVisible();
    expect(document.body.innerText).not.toContain("threadlines-prompts");
    expect(showPlan().query()).toBeNull();
    expect(sends()).toHaveLength(0);
    await draftSuggestion().click();
    await waitForComposerText(suggestion);
    expect(sends()).toHaveLength(0);
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
    await lookup.click();
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      type: "thread.turn.start",
      message: { text: "What's left?" },
    });
  });

  it("never submits a draft suggestion on a held Enter key", async () => {
    await using _mounted = await mountChatView(chat({ messages: [question, suggestedReply] }));
    await expect.element(draftSuggestion()).toBeEnabled();
    (draftSuggestion().element() as HTMLButtonElement).focus();
    await userEvent.keyboard("{Enter>}");
    await waitForLayout();
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        repeat: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await userEvent.keyboard("{/Enter}");
    await waitForLayout();
    expect(sends()).toHaveLength(0);
    await waitForComposerText(suggestion);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
      message: { text: suggestion },
    });
  });

  it("leaves an older computer's replies alone", async () => {
    await using _mounted = await mountChatView({
      ...chat(),
      configureFixture(next) {
        next.serverConfig = {
          ...next.serverConfig,
          environment: {
            ...next.serverConfig.environment,
            capabilities: { repositoryIdentity: true },
          },
        };
      },
    });
    await expectBlocked();
  });

  it("requires fresh support from the computer that owns the reply, including at click time", async () => {
    const environmentId = FLEET_REMOTE_ENVIRONMENT_ID;
    const label = "Other computer";
    await using mounted = await mountChatView(chat());
    await expect.element(showPlan()).toBeEnabled();
    await saveFleetComputers([{ environmentId, label, os: "windows", state: "connected" }]);
    const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
    let attempts = 0;
    __setEnvironmentApiOverrideForTests(environmentId, {
      ...api,
      orchestration: {
        ...api.orchestration,
        dispatchCommand: async (command) => {
          if (command.type === "thread.turn.start") {
            attempts++;
            throw new TransportRequestLostError();
          }
          return api.orchestration.dispatchCommand(command);
        },
      },
    });
    const patch = useSavedEnvironmentRuntimeStore.getState().patch;
    const remoteConfig = {
      ...fixture.serverConfig,
      environment: { ...fixture.serverConfig.environment, environmentId, label },
    };
    patch(environmentId, { serverConfig: remoteConfig, serverConfigStale: false });
    injectRemoteEnvironmentThreads(environmentId, [{ id: THREAD_ID, title: settled.title }]);
    await mounted.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: THREAD_ID },
    });
    await showPlan().click();
    await vi.waitFor(() =>
      expect(document.body.innerText).toContain("Couldn't confirm the prompt was sent"),
    );
    await expect.element(showPlan()).toBeEnabled();
    const stale = showPlan().element() as HTMLButtonElement;
    patch(environmentId, { serverConfigStale: true });
    stale.click();
    await expect.element(showPlan()).not.toBeInTheDocument();
    patch(environmentId, {
      serverConfigStale: false,
      serverConfig: {
        ...remoteConfig,
        environment: { ...remoteConfig.environment, capabilities: { repositoryIdentity: true } },
      },
    });
    await waitForLayout();
    expect(showPlan().query()).toBeNull();
    expect(attempts).toBe(1);
    expect(sends()).toHaveLength(0);
    patch(environmentId, { serverConfig: remoteConfig });
    await expect.element(showPlan()).toBeEnabled();
  });

  it("keeps suggestions as ordinary reply text when the provider's suggestions are off", async () => {
    await using _mounted = await mountChatView({
      ...chat({ messages: [question, suggestedReply] }),
      configureFixture(fixture) {
        fixture.serverConfig = {
          ...fixture.serverConfig,
          settings: { ...fixture.serverConfig.settings, codexSuggestions: false },
        };
      },
    });
    await expectBlocked();
    expect(draftSuggestion().query()).toBeNull();
    expect(document.body.innerText).toContain(suggestion);
  });

  it("does not borrow another provider's preference after switching the primary agent", async () => {
    await using _mounted = await mountChatView({
      ...chat({
        messages: [
          question,
          {
            ...suggestedReply,
            agentModels: { primary: { modelSelection: roomAgent.modelSelection, nameIndex: 1 } },
          },
        ],
      }),
      configureFixture(next) {
        next.serverConfig = {
          ...next.serverConfig,
          providers: [...next.serverConfig.providers, CLAUDE_TEST_PROVIDER],
          settings: {
            ...next.serverConfig.settings,
            claudeSuggestions: false,
            codexSuggestions: true,
          },
        };
      },
    });
    await expectBlocked();
    expect(draftSuggestion().query()).toBeNull();
    expect(page.getByRole("button", { name: "What's left?", exact: true }).query()).toBeNull();
    expect(document.body.innerText).toContain(suggestion);
  });

  it("sends unsaved modes and the selected model only as part of the guarded turn", async () => {
    await using _mounted = await mountChatView({ ...chat(), configureFixture: withCodexModels });
    await expect.element(showPlan()).toBeEnabled();
    const draft = useComposerDraftStore.getState();
    draft.setInteractionMode(THREAD_REF, "plan");
    draft.setRuntimeMode(THREAD_REF, "approval-required");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
    draft.setModelSelection(THREAD_REF, modelSelection);
    await waitForLayout();
    await showPlan().click();
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    await waitForLayout();
    for (const setting of [
      "thread.runtime-mode.set",
      "thread.interaction-mode.set",
      "thread.meta.update",
    ]) {
      expect(settingsAndTurn(setting)).toHaveLength(1);
    }
    expect(sends()[0]).toMatchObject({
      _tag: ORCHESTRATION_WS_METHODS.sendReplyPrompt,
      type: "thread.turn.start",
      promptReply: {
        messageId: reply.id,
        runtimeMode: settled.runtimeMode,
        interactionMode: settled.interactionMode,
        modelSelection: settled.modelSelection,
      },
      runtimeMode: "approval-required",
      interactionMode: "plan",
      modelSelection,
    });
  });

  it("keeps a stale draft suggestion from answering a remote request or replacing new text", async ({
    onTestFinished,
  }) => {
    await using _mounted = await mountChatView({
      ...chat({ messages: [question, suggestedReply] }),
      configureFixture: withComputerLinksFixture,
    });
    const { put, byEnvironmentId } = useComputerLinksStore.getState();
    onTestFinished(() => useComputerLinksStore.setState({ byEnvironmentId }));
    const remote = fakeComputerLinksClient();
    __setComputerLinksClientForTests(FLEET_REMOTE_ENVIRONMENT_ID, remote.client);
    const request = {
      ...fleetPendingRequest(LOCAL_ENVIRONMENT_ID, "run-tests", "Check the build"),
      parentThreadId: THREAD_ID,
    };
    await expect.element(draftSuggestion()).toBeEnabled();
    const beforeRequest = draftSuggestion().element() as HTMLButtonElement;
    put(FLEET_REMOTE_ENVIRONMENT_ID, fleetLinksSnapshot({ pending: [request] }));
    beforeRequest.click();
    await expect.element(page.getByTestId("remote-start-panel")).toBeVisible();
    expect(draftSuggestion().query()).toBeNull();
    expect(composerDraftFor(THREAD_ID)?.prompt ?? "").toBe("");

    put(FLEET_REMOTE_ENVIRONMENT_ID, fleetLinksSnapshot({ pending: [] }));
    await expect.element(draftSuggestion()).toBeEnabled();
    const beforeTyping = draftSuggestion().element() as HTMLButtonElement;
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "Keep my own words");
    beforeTyping.click();
    await expect.element(draftSuggestion()).not.toBeInTheDocument();
    await waitForComposerText("Keep my own words");
    expect(sends()).toHaveLength(0);
    expect(remote.respondRequest).not.toHaveBeenCalled();
  });

  it("sends in the new thread without answering the previous thread's question", async () => {
    const pending = createSnapshotWithPendingUserInput({ canLeaveUnanswered: true, running: true });
    const id = ThreadId.make("second-chat");
    const second = {
      ...settled,
      id,
      title: "Checks",
      session: { ...settled.session!, threadId: id },
    };
    await using mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: { ...pending, threads: [...pending.threads, second] },
    });
    await page.getByRole("button", { name: "Reply in chat", exact: true }).click();
    await expect.element(page.getByText("Replying in chat", { exact: true })).toBeVisible();
    expect(showPlan().query()).toBeNull();

    await mounted.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: LOCAL_ENVIRONMENT_ID, threadId: id },
    });
    await expect.element(page.getByText(reply.text, { exact: true })).toBeVisible();
    await showPlan().click();
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      type: "thread.turn.start",
      threadId: id,
      message: { text: "Show my plan" },
    });
  });

  it("restores the shortcut for the original provider after canceling a switch", async () => {
    const model = (slug: string, name: string) => ({
      slug,
      name,
      isCustom: false,
      capabilities: createModelCapabilities({ optionDescriptors: [] }),
    });
    await using _mounted = await mountChatView({
      ...chat(),
      configureFixture(fixture) {
        fixture.serverConfig = {
          ...fixture.serverConfig,
          providers: [
            { ...fixture.serverConfig.providers[0]!, models: [model("gpt-5", "GPT-5")] },
            { ...CLAUDE_TEST_PROVIDER, models: [model("claude-opus-4-7", "Opus 4.7")] },
          ],
        };
      },
    });
    await expect.element(showPlan()).toBeVisible();
    (await waitForElement(findComposerProviderModelPicker, "Missing model picker.")).click();
    await page.getByRole("tab", { name: /Claude/ }).click();
    await clickComboboxItemContainingText("Opus");
    const dialog = page.getByRole("alertdialog", { name: /Switch to Claude/ });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(sends()).toHaveLength(0);
    await showPlan().click();
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      type: "thread.turn.start",
      threadId: THREAD_ID,
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      message: { text: "Show my plan" },
    });
  });

  it.each(["permissions", "mode", "model", "whitespace"])(
    "ignores a stale click after the composer changes %s before the next frame",
    async (change) => {
      await using _mounted = await mountChatView({
        ...chat(),
        configureFixture: withCodexModels,
      });
      await expect.element(showPlan()).toBeEnabled();
      const button = showPlan().element() as HTMLButtonElement;
      const draft = useComposerDraftStore.getState();
      if (change === "permissions") draft.setRuntimeMode(THREAD_REF, "approval-required");
      if (change === "mode") draft.setInteractionMode(THREAD_REF, "plan");
      if (change === "model") {
        draft.setModelSelection(THREAD_REF, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6-astra",
        });
      }
      if (change === "whitespace") draft.setPrompt(THREAD_REF, "   ");
      button.click();
      await waitForLayout();
      expect(sends()).toHaveLength(0);
      if (change === "whitespace") {
        expect(showPlan().query()).toBeNull();
        expect(composerDraftFor(THREAD_ID)?.prompt).toBe("   ");
        return;
      }
      await showPlan().click();
      await vi.waitFor(() => expect(sends()).toHaveLength(1));
      if (change === "permissions") {
        expect(settingsAndTurn("thread.runtime-mode.set")).toMatchObject([
          { type: "thread.turn.start", runtimeMode: "approval-required" },
        ]);
      }
      if (change === "mode") {
        expect(settingsAndTurn("thread.interaction-mode.set")).toMatchObject([
          { type: "thread.turn.start", interactionMode: "plan" },
        ]);
      }
      if (change === "model") {
        const modelSelection = { instanceId: "codex", model: "gpt-6-astra" };
        await vi.waitFor(() =>
          expect(settingsAndTurn("thread.meta.update")).toMatchObject([
            { type: "thread.turn.start", modelSelection },
          ]),
        );
      }
    },
  );

  it("protects a new draft from a stale click and stays hidden for attachments alone", async () => {
    await using _mounted = await mountChatView(chat());
    await expect.element(showPlan()).toBeEnabled();
    const button = showPlan().element() as HTMLButtonElement;
    const draft = useComposerDraftStore.getState();
    // The old button can still be mounted until React paints the new draft.
    draft.setPrompt(THREAD_REF, "Keep this draft");
    button.click();
    await expect.element(showPlan()).not.toBeInTheDocument();
    await waitForComposerText("Keep this draft");

    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    draft.addAttachment(THREAD_REF, {
      id: "notes",
      type: "file",
      kind: "text",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    });
    const remove = page.getByRole("button", { name: "Remove notes.txt" });
    await expect.element(remove).toBeVisible();
    expect(composerDraftFor(THREAD_ID)?.prompt).toBe("Keep this draft");
    draft.setPrompt(THREAD_REF, "");
    await waitForLayout();
    expect(showPlan().query()).toBeNull();
    expect(composerDraftFor(THREAD_ID)?.attachments[0]?.file).toBe(file);
    await remove.click();
    await expect.element(showPlan()).toBeEnabled();
    expect(sends()).toHaveLength(0);
  });

  it("leaves unsent terminal context in the composer", async () => {
    const context = createTerminalContext({
      id: "output",
      terminalLabel: "Terminal 1",
      lineStart: 1,
      lineEnd: 2,
      text: "Checking files\nDone",
    });
    useComposerDraftStore.getState().addTerminalContext(THREAD_REF, context);
    await using _mounted = await mountChatView(chat());
    await expect
      .element(page.getByRole("button", { name: "Remove Terminal 1 lines 1-2" }))
      .toBeVisible();
    await expectBlocked();
    expect(composerDraftFor(THREAD_ID)?.terminalContexts[0]?.text).toBe(context.text);
  });

  it.each([
    [
      "review by a one-time guest",
      {
        participants: [{ ...roomAgent, guest: true, leftAt: isoAt(1_010) }],
        messages: [question, { ...reply, participantId: roomAgent.id }],
      },
    ],
    ["streaming reply", { messages: [question, { ...reply, streaming: true }] }],
    ["different turn", { messages: [question, { ...reply, turnId: TurnId.make("old") }] }],
    ["different reply", { latestTurn: { ...turn, assistantMessageId: MessageId.make("other") } }],
    [
      "running session",
      { session: { ...thread.session!, status: "running", activeTurnId: TurnId.make("next") } },
    ],
    [
      "pending question",
      { activities: createSnapshotWithPendingUserInput().threads[0]!.activities },
    ],
    [
      "plan awaiting implementation",
      { interactionMode: "plan", proposedPlans: thread.proposedPlans },
    ],
    [
      "pending approval",
      {
        activities: [
          {
            id: EventId.make("approval"),
            kind: "approval.requested",
            tone: "info",
            summary: "Approval requested",
            payload: { requestId: "request", requestKind: "command", detail: "git status" },
            turnId: null,
            createdAt: isoAt(1_011),
          },
        ],
      },
    ],
  ] satisfies [string, Partial<OrchestrationThread>][])(
    "stays hidden for a %s",
    async (_, changes) => {
      await using _mounted = await mountChatView(chat(changes));
      await expectBlocked();
    },
  );

  it("blocks a stale click only while this thread has a schedule request", async ({
    onTestFinished,
  }) => {
    await using _mounted = await mountChatView({
      ...chat(),
      configureFixture: (fixture) => withPrimaryCapabilities(fixture, { scheduledTasks: true }),
    });
    const { byEnvironment, put } = useScheduledTasksStore.getState();
    onTestFinished(() => useScheduledTasksStore.setState({ byEnvironment }));
    const request: ScheduledTaskRequest = {
      requestId: "schedule-check",
      threadId: THREAD_ID,
      action: "create",
      taskId: null,
      name: "Daily check",
      details: ["Weekdays at 9:00"],
      createdAt: isoAt(1_011),
    };
    const other = { ...request, requestId: "other-check", threadId: ThreadId.make("other-chat") };
    const publish = (requests: ScheduledTaskRequest[]) =>
      put(LOCAL_ENVIRONMENT_ID, { tasks: [], timeZone: "UTC", requests });
    await expect.element(showPlan()).toBeEnabled();
    const button = showPlan().element() as HTMLButtonElement;
    publish([request, other]);
    button.click();
    const panel = page.getByTestId("schedule-request-panel");
    await expect.element(panel).toBeVisible();
    await expectBlocked();

    publish([other]);
    await expect.element(panel).not.toBeInTheDocument();
    await showPlan().click();
    await vi.waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0]).toMatchObject({
      type: "thread.turn.start",
      threadId: THREAD_ID,
      message: { text: "Show my plan" },
    });
    expect(wsRequests.some((r) => r._tag === WS_METHODS.scheduledTasksRespondRequest)).toBe(false);
  });

  it("stays hidden when the selected provider is disabled", async () => {
    await using _mounted = await mountChatView({
      ...chat(),
      configureFixture(fixture) {
        fixture.serverConfig = {
          ...fixture.serverConfig,
          providers: fixture.serverConfig.providers.map((provider) => ({
            ...provider,
            enabled: false,
          })),
        };
      },
    });
    await expectBlocked();
  });

  it.each([
    [
      "refusal",
      new OrchestrationDispatchCommandError({
        message: "The chat or its settings changed. This prompt was not sent.",
      }),
      "Couldn't send the prompt",
    ],
    [
      "pending request at acceptance",
      new OrchestrationDispatchCommandError({
        message: "Check for pending requests in this chat before using a prompt button.",
      }),
      "Couldn't send the prompt",
    ],
    [
      "lost acknowledgment",
      new TransportRequestLostError(),
      "Couldn't confirm the prompt was sent",
    ],
  ] as const)(
    "handles an explicit retry after a %s without adding a draft",
    async (kind, error, notice) => {
      await using _mounted = await mountChatView(chat());
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const attempts: ClientOrchestrationCommand[] = [];
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, {
        ...api,
        orchestration: {
          ...api.orchestration,
          dispatchCommand: async (request) => {
            if (request.type === "thread.turn.start") {
              attempts.push(request);
              if (attempts.length === 1) throw error;
            }
            return api.orchestration.dispatchCommand(request);
          },
        },
      });
      await showPlan().click();
      await vi.waitFor(() => expect(document.body.innerText).toContain(notice));
      if (kind === "refusal")
        expect(document.body.innerText).toContain("This prompt was not sent.");
      expect(page.getByRole("button", { name: "Retry last message" }).query()).toBeNull();
      await expect.element(showPlan()).toBeEnabled();
      expect(attempts).toHaveLength(1);
      expect(sends()).toHaveLength(0);
      expect(composerDraftFor(THREAD_ID)?.prompt ?? "").toBe("");
      await showPlan().click();
      await vi.waitFor(() => expect(sends()).toHaveLength(1));
      expect(attempts).toHaveLength(2);
      if (kind !== "lost acknowledgment") {
        expect(attempts[1]!.commandId).not.toBe(attempts[0]!.commandId);
      } else {
        expect(attempts[1]).toEqual(attempts[0]);
      }
      expect(sends()[0]).toMatchObject({
        type: "thread.turn.start",
        message: { text: "Show my plan" },
      });
    },
  );

  it.each(["rejected", "acknowledged"])(
    "leaves newer preferences alone when the prompt is %s",
    async (result) => {
      await using _mounted = await mountChatView({ ...chat(), configureFixture: withCodexModels });
      await expect.element(showPlan()).toBeEnabled();
      const draft = useComposerDraftStore.getState();
      draft.setRuntimeMode(THREAD_REF, "approval-required");
      draft.setInteractionMode(THREAD_REF, "plan");
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
      draft.setModelSelection(THREAD_REF, modelSelection);
      const api = readEnvironmentApi(LOCAL_ENVIRONMENT_ID)!;
      const attempts: ClientOrchestrationCommand[] = [];
      __setEnvironmentApiOverrideForTests(LOCAL_ENVIRONMENT_ID, {
        ...api,
        orchestration: {
          ...api.orchestration,
          dispatchCommand: async (command) => {
            attempts.push(command);
            if (command.type === "thread.turn.start") {
              draft.setModelSelection(THREAD_REF, settled.modelSelection);
              draft.setInteractionMode(THREAD_REF, "default");
              if (result === "rejected") {
                throw new OrchestrationDispatchCommandError({
                  message: "Another device sent first.",
                });
              }
            }
            return api.orchestration.dispatchCommand(command);
          },
        },
      });
      await waitForLayout();
      await showPlan().click();
      if (result === "rejected") {
        await vi.waitFor(() =>
          expect(document.body.innerText).toContain("Another device sent first."),
        );
      } else {
        await vi.waitFor(() =>
          expect(useLocalDispatchStore.getState().byThreadKey[THREAD_KEY]?.acceptedAt).toBeTypeOf(
            "number",
          ),
        );
      }
      await waitForLayout();
      expect(attempts).toMatchObject([
        {
          type: "thread.turn.start",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
      ]);
      expect(composerDraftFor(THREAD_ID)).toMatchObject({
        modelSelectionByProvider: { [settled.modelSelection.instanceId]: settled.modelSelection },
        interactionMode: "default",
      });
    },
  );

  it.each(["new approval", "new draft", "another mode"])(
    "keeps the previous retry when a %s arrives between click and dispatch",
    async (change) => {
      await using _mounted = await mountChatView(chat());
      await expect.element(showPlan()).toBeEnabled();
      useStore.getState().setError(THREAD_ID, "Earlier send failed.");
      const draft = useComposerDraftStore.getState();
      draft.setRuntimeMode(THREAD_REF, "approval-required");
      const { byEnvironment, put } = useScheduledTasksStore.getState();
      onTestFinished(() => useScheduledTasksStore.setState({ byEnvironment }));
      await waitForLayout();
      vi.mocked(forgetFailedSend).mockClear();
      (showPlan().element() as HTMLButtonElement).click();
      if (change === "new draft") draft.setPrompt(THREAD_REF, "Do not lose this.");
      if (change === "another mode") draft.setInteractionMode(THREAD_REF, "plan");
      if (change === "new approval") {
        put(LOCAL_ENVIRONMENT_ID, {
          tasks: [],
          timeZone: "UTC",
          requests: [
            {
              requestId: "during-send",
              threadId: THREAD_ID,
              action: "create",
              taskId: null,
              name: "Check",
              details: ["Tomorrow"],
              createdAt: isoAt(1_012),
            },
          ],
        });
      }
      await vi.waitFor(() =>
        expect(document.body.innerText).toContain("The chat or composer changed"),
      );
      expect(settingsAndTurn("thread.runtime-mode.set")).toHaveLength(0);
      expect(forgetFailedSend).not.toHaveBeenCalledWith(THREAD_KEY);
      if (change === "new draft") {
        await waitForComposerText("Do not lose this.");
        expect(selectThreadByRef(useStore.getState(), THREAD_REF)?.error).toBe(
          "Earlier send failed.",
        );
      }
    },
  );
});
