import {
  ChildRequestId,
  ApprovalRequestId,
  EventId,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  MessageId,
  type ModelSelection,
  OutsideAgentConnectionId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RetryAccountPick,
  ScheduledTaskId,
  type ServerProviderAccountUsage,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { scopedThreadKey } from "@threadlines/client-runtime";
import { createModelCapabilities, createModelSelection } from "@threadlines/shared/model";
import { formatUserInputReply, unansweredQuestionText } from "@threadlines/shared/questionAnswers";
import { questionAnswerMessageId } from "@threadlines/shared/queuedFollowUps";
import * as Effect from "effect/Effect";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { getPrimaryEnvironmentConnection } from "../environments/runtime";
import { getClientSettings, updateSettings } from "../hooks/useSettings";
import { useComposerDraftStore } from "../composerDraftStore";
import { selectThreadByRef, useStore } from "../store";
import { appendTerminalContextBlockToPrompt } from "../lib/terminalContext";
import { useRoomRecipientStore } from "../rooms";
import { RETRY_PICKS_STORAGE_KEY } from "./chat/retryPicks";

import {
  THREAD_ID,
  THREAD_REF,
  THREAD_KEY,
  NOW_ISO,
  fixture,
  encodeServerConfig,
  rpcHarness,
  wsRequests,
  DEFAULT_VIEWPORT,
  WIDE_FOOTER_VIEWPORT,
  PHONE_VIEWPORT,
  isoAt,
  createSnapshotForTargetUser,
  createAssistantMessage,
  createUserMessage,
  createSnapshotWithLongProposedPlan,
  createSnapshotWithPendingUserInput,
  createSnapshotWithPlanFollowUpPrompt,
  waitForElement,
  waitForComposerEditor,
  waitForComposerText,
  pressComposerKey,
  type TestFixture,
  findComposerProviderModelPicker,
  findVisibleComposerFooter,
  waitForButtonByText,
  waitForButtonByAriaLabel,
  waitForButtonByTextWithin,
  waitForButtonContainingText,
  waitForLayout,
  waitForServerConfigToApply,
  mountChatView,
  registerChatViewSuiteHooks,
  sendShellThreadUpsert,
  threadRefFor,
  withPrimaryCapabilities,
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

/** A Codex model with five regular effort levels and both optional modes. */
function withEffortModel(nextFixture: TestFixture): void {
  const [codexProvider] = nextFixture.serverConfig.providers;
  if (!codexProvider) return;
  nextFixture.serverConfig = {
    ...nextFixture.serverConfig,
    providers: [
      {
        ...codexProvider,
        models: [
          {
            slug: "gpt-5",
            name: "GPT-5",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select" as const,
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium", isDefault: true },
                    { id: "high", label: "High" },
                    { id: "xhigh", label: "Extra High" },
                    { id: "max", label: "Max" },
                    { id: "ultra", label: "Ultra" },
                    { id: "persistent", label: "Persistent" },
                  ],
                },
                { type: "boolean", id: "fastMode", label: "Fast Mode" },
              ],
            }),
          },
        ],
      },
    ],
  };
}

describe("ChatView (full app): plans, questions and turn controls", () => {
  registerChatViewSuiteHooks();

  it("uses the active worktree path when saving a proposed plan to the workspace", async () => {
    const snapshot = createSnapshotWithLongProposedPlan();
    const threads = snapshot.threads.slice();
    const targetThreadIndex = threads.findIndex((thread) => thread.id === THREAD_ID);
    const targetThread = targetThreadIndex >= 0 ? threads[targetThreadIndex] : undefined;
    if (targetThread) {
      threads[targetThreadIndex] = {
        ...targetThread,
        worktreePath: "/repo/worktrees/plan-thread",
      };
    }

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads,
      },
    });

    try {
      const planActionsButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Plan actions"]'),
        "Unable to find proposed plan actions button.",
      );
      planActionsButton.click();

      const saveToWorkspaceItem = await waitForElement(
        () =>
          (Array.from(document.querySelectorAll('[data-slot="menu-item"]')).find(
            (item) => item.textContent?.trim() === "Save to workspace",
          ) ?? null) as HTMLElement | null,
        'Unable to find "Save to workspace" menu item.',
      );
      saveToWorkspaceItem.click();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(
            "Enter a path relative to /repo/worktrees/plan-thread.",
          );
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("takes one picture out of a sent message once the user confirms", async () => {
    const messageId = "msg-user-pictures" as MessageId;
    const picture = (id: string) => ({
      type: "image" as const,
      id,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: 128,
    });
    const base = createSnapshotForTargetUser({ targetMessageId: messageId, targetText: "" });
    const removals: Array<Record<string, unknown>> = [];
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                messages: [
                  createUserMessage({
                    id: messageId,
                    text: "Compare these",
                    offsetSeconds: 0,
                    attachments: [picture("before"), picture("after")],
                  }),
                ],
              }
            : thread,
        ),
      },
      configureFixture: (nextFixture) =>
        withPrimaryCapabilities(nextFixture, { messagePictureRemoval: true }),
      resolveRpc: (body) => {
        if (
          body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand ||
          body.type !== "thread.message.picture.remove"
        ) {
          return undefined;
        }
        removals.push(body);
        const sequence = fixture.snapshot.snapshotSequence + 1;
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence,
            eventId: EventId.make("evt-picture-removed"),
            aggregateKind: "thread",
            aggregateId: THREAD_ID,
            occurredAt: NOW_ISO,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.message-picture-removed",
            payload: {
              threadId: THREAD_ID,
              messageId,
              attachmentId: body.attachmentId as string,
              at: NOW_ISO,
            },
          },
        });
        return { sequence };
      },
    });

    try {
      await waitForServerConfigToApply();
      const before = page.getByRole("img", { name: "before.png" });
      await expect.element(before).toBeVisible();
      const openMenu = () => page.getByRole("button", { name: "Options for before.png" }).click();
      await openMenu();
      await page.getByText("Remove from chat…").click();
      const dialog = page.getByTestId("picture-remove-dialog");
      await expect.element(dialog).toMatchTextContent(/already seen it and keeps it/);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      expect(removals).toEqual([]);

      await openMenu();
      await page.getByText("Remove from chat…").click();
      await dialog.getByRole("button", { name: "Remove" }).click();
      await expect.element(page.getByText("Picture removed")).toBeVisible();
      await expect.element(before).not.toBeInTheDocument();
      await expect.element(page.getByRole("img", { name: "after.png" })).toBeVisible();
      expect(removals).toEqual([
        expect.objectContaining({ threadId: THREAD_ID, messageId, attachmentId: "before" }),
      ]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("changes effort from the meter in the settings and stays open for more changes", async () => {
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: fixture.snapshot,
      configureFixture: withEffortModel,
    });

    try {
      await waitForServerConfigToApply();
      const footer = await waitForElement(
        findVisibleComposerFooter,
        "Unable to find composer footer.",
      );
      const modelButton = await waitForElement(
        () => footer.querySelector<HTMLButtonElement>('[data-chat-provider-model-picker="true"]'),
        "Unable to find provider model picker.",
      );
      const buttonEffort = () =>
        modelButton.querySelector<HTMLElement>('[data-model-picker-trigger-effort="true"]')
          ?.textContent;
      await vi.waitFor(() => expect(buttonEffort()).toContain("Medium"));

      modelButton.click();
      const meter = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-effort-meter="true"]'),
        "Unable to find the effort meter.",
      );
      const level = (id: string) =>
        meter.querySelector<HTMLButtonElement>(`[data-effort-level="${id}"]`)!;
      expect(level("medium").getAttribute("aria-checked")).toBe("true");

      level("high").click();
      await vi.waitFor(() => {
        expect(buttonEffort()).toContain("High");
        expect(level("high").getAttribute("aria-checked")).toBe("true");
      });
      // Still open: the model list and the rest of the settings are right there.
      expect(document.querySelector('[data-model-picker-settings="true"]')).not.toBeNull();

      // The arrow keys step one level at a time, and focus follows. The key
      // goes to the level itself: on a busy CI runner something in the picker
      // can take focus back to its search field, and a key sent to whatever
      // has focus lands there instead.
      let mediumFocused = false;
      level("medium").addEventListener(
        "focus",
        () => {
          mediumFocused = true;
        },
        { once: true },
      );
      level("high").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      );
      await vi.waitFor(() => {
        expect(buttonEffort()).toContain("Medium");
        expect(mediumFocused).toBe(true);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps Ultra and Persistent out of the meter and lets one replace the other", async () => {
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-effort" as MessageId,
        targetText: "Check the changes.",
      }),
      configureFixture: withEffortModel,
    });

    try {
      await waitForServerConfigToApply();
      const picker = await waitForElement(findComposerProviderModelPicker, "Missing model picker.");
      picker.click();
      const meter = page.getByRole("radiogroup", { name: "Reasoning" });
      const max = meter.getByRole("radio", { name: "Max" });
      const ultra = page.getByRole("button", { name: "Ultra", exact: true });
      const persistent = page.getByRole("button", { name: "Persistent", exact: true });
      const fast = page.getByRole("switch", { name: "Fast Mode" });
      await max.click();
      expect(meter.getByRole("radio").elements()).toHaveLength(5);
      max
        .element()
        .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await expect.element(max).toBeChecked();
      await fast.click();
      await ultra.click();
      await expect.element(ultra).toHaveAttribute("aria-pressed", "true");
      await expect.element(max).not.toBeChecked();
      await persistent.click();
      await expect.element(persistent).toHaveAttribute("aria-pressed", "true");
      await expect.element(ultra).toHaveAttribute("aria-pressed", "false");
      await expect.element(fast).toBeChecked();
      expect(picker.textContent).toContain("Persistent");
      await meter.getByRole("radio", { name: "High", exact: true }).click();
      await expect.element(persistent).toHaveAttribute("aria-pressed", "false");
      await expect.element(fast).toBeChecked();
      expect(picker.textContent).toContain("High");
    } finally {
      await mounted.cleanup();
    }
  });

  it("dismisses every question on Close without sending single, typed or multiple draft answers", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithPendingUserInput({
        canLeaveUnanswered: true,
        isBlocking: false,
        running: true,
        additionalQuestions: [
          {
            id: "extras",
            header: "Extras",
            question: "Which extras should the report include?",
            multiSelect: true,
            options: [
              { label: "Photos", description: "Photos" },
              { label: "Costs", description: "Costs" },
            ],
          },
        ],
      }),
    });
    try {
      (await waitForButtonContainingText("Tight")).click();
      (await waitForButtonByText("Next question")).click();
      await page.getByLabelText("Custom answer").fill("This is still a draft.");
      (await waitForButtonByText("Next question")).click();
      (await waitForButtonContainingText("Photos")).click();
      (await waitForButtonContainingText("Costs")).click();
      await expect.element(page.getByRole("button", { name: "Submit answers" })).toBeEnabled();
      await page.getByRole("button", { name: "Close questions" }).click();
      const responses = () =>
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.user-input.respond",
        );
      await vi.waitFor(() => expect(responses()).toHaveLength(1));
      const [response] = responses();
      expect(response).toMatchObject({
        requestId: "req-browser-user-input",
        unanswered: { scope: "dismissed", risk: "dismissed", extras: "dismissed" },
      });
      expect(response).toHaveProperty("answers", {});
      expect(response).not.toHaveProperty("reply");
    } finally {
      await mounted.cleanup();
    }
  });

  it("answers the questions with a chat reply instead of sending it as a message", async () => {
    const promptText = () =>
      useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "";
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithPendingUserInput({ canLeaveUnanswered: true, running: true }),
    });

    try {
      (await waitForButtonContainingText("Tight")).click();
      (await waitForButtonByText("Next question")).click();
      (await waitForButtonByText("Reply in chat")).click();

      // The card steps aside: the message box is back, and says what Send does.
      await waitForComposerEditor();
      await expect.element(page.getByText("Replying in chat", { exact: true })).toBeVisible();
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "Keep it to the footer for now", ["to the footer for now"]);
      await waitForComposerText("Keep it to the footer for now");
      await pressComposerKey("Enter");

      await vi.waitFor(
        () => {
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.user-input.respond",
            ),
          ).toMatchObject({
            requestId: "req-browser-user-input",
            answers: { scope: "Tight" },
            unanswered: { risk: "replied_in_chat" },
            // Claude reads an answer as the user's words, so the part that is not says so.
            reply: {
              text: "Keep it to the footer for now",
              pastedRanges: [{ start: 8, end: 29 }],
            },
          });
        },
        { timeout: 8_000, interval: 16 },
      );
      // It went as the answer, never also as a message of its own.
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            (request.type === "thread.follow-up.submit" || request.type === "thread.turn.start"),
        ),
      ).toBe(false);
      await vi.waitFor(() => expect(promptText()).toBe(""));

      // Another device answered first: the agent refuses this reply, and it
      // comes back to the box.
      const sent = wsRequests.find(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.user-input.respond",
      ) as unknown as { commandId: string };
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: fixture.snapshot.snapshotSequence + 1,
          eventId: EventId.make("evt-reply-refused"),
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
              id: EventId.make("activity-reply-refused"),
              kind: "provider.user-input.respond.failed",
              tone: "error",
              summary: "Your reply didn't reach the agent",
              payload: {
                requestId: "req-browser-user-input",
                commandId: sent.commandId,
                detail: "Those questions were already answered.",
              },
              turnId: "turn-pending-input" as TurnId,
              createdAt: isoAt(1),
            },
          },
        },
      });
      await waitForComposerText("Keep it to the footer for now");
    } finally {
      await mounted.cleanup();
    }
  });

  describe("Choice drafts", () => {
    const { subscribeChoiceDraft, setChoiceDraft } = ORCHESTRATION_WS_METHODS;
    const card = { threadId: THREAD_ID, requestId: "req-browser-user-input" };
    const enableDrafts = (next: TestFixture) =>
      withPrimaryCapabilities(next, { choiceDrafts: true });
    const writes = () => wsRequests.filter((request) => request._tag === setChoiceDraft);
    const replies = () =>
      wsRequests.filter((request) => request.type === "thread.user-input.respond");
    const waitForSubscription = () =>
      vi.waitFor(() => expect(wsRequests).toContainEqual({ _tag: subscribeChoiceDraft, ...card }));

    it("shares a phone pick immediately and keeps newer typing across a delayed update", async () => {
      let revision = 1;
      await using _mounted = await mountChatView({
        viewport: PHONE_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput({ choice: true }),
        configureFixture: enableDrafts,
        resolveRpc: (body) => (body._tag === setChoiceDraft ? ++revision : undefined),
      });
      await waitForSubscription();
      rpcHarness.emitStreamValue(subscribeChoiceDraft, {
        revision,
        answers: { scope: { selectedOptionLabels: ["Broad"] } },
      });
      await expect
        .element(await waitForButtonContainingText("Broad"))
        .toHaveAttribute("aria-pressed", "true");

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        (await waitForButtonContainingText("Tight")).click();
        await waitForLayout();
        expect(writes()).toMatchObject([
          { ...card, questionId: "scope", answer: { selectedOptionLabels: ["Tight"] } },
        ]);
        (await waitForButtonByText("Next question")).click();
        await waitForButtonContainingText("Conservative");
        const answer = page.getByLabelText("Custom answer");
        // Locator.fill advances fake timers every 50ms while Playwright waits,
        // which can expire the 200ms typing debounce on a slow CI runner before
        // the assertion below. userEvent.keyboard does not advance fake timers.
        const textarea = answer.element() as HTMLTextAreaElement;
        window.focus();
        textarea.focus();
        await userEvent.keyboard("Test");
        await userEvent.keyboard(" on a copy first");
        rpcHarness.emitStreamValue(subscribeChoiceDraft, {
          revision: ++revision,
          answers: { scope: { selectedOptionLabels: ["Tight"] }, risk: { customAnswer: "Older" } },
        });
        await vi.advanceTimersByTimeAsync(0);
        await waitForLayout();
        expect(textarea.value).toBe("Test on a copy first");
        expect(writes()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1_000);
      } finally {
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      expect(writes()[1]).toMatchObject({
        ...card,
        questionId: "risk",
        answer: { customAnswer: "Test on a copy first" },
      });
      expect(replies()).toEqual([]);
    });

    it("keeps a second pick while the host acknowledges the first, then accepts a later edit", async () => {
      let acknowledge!: (revision: number) => void;
      const first = new Promise<number>((resolve) => {
        acknowledge = resolve;
      });
      await using _mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput({ choice: true }),
        configureFixture: enableDrafts,
        resolveRpc: (body) => {
          if (body._tag === setChoiceDraft) return writes().length === 1 ? first : 2;
          return undefined;
        },
      });
      await waitForSubscription();
      const tight = await waitForButtonContainingText("Tight");
      const broad = await waitForButtonContainingText("Broad");
      tight.click();
      await vi.waitFor(() => expect(writes()).toHaveLength(1));
      broad.click();
      const update = (revision: number, pick: string) =>
        rpcHarness.emitStreamValue(subscribeChoiceDraft, {
          revision,
          answers: { scope: { selectedOptionLabels: [pick] } },
        });
      update(1, "Tight");
      await waitForLayout();
      await expect.element(broad).toHaveAttribute("aria-pressed", "true");
      acknowledge(1);
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      expect(writes()[1]).toMatchObject({
        questionId: "scope",
        answer: { selectedOptionLabels: ["Broad"] },
      });
      update(3, "Tight");
      await expect.element(tight).toHaveAttribute("aria-pressed", "true");
      expect(writes()).toHaveLength(2);
      expect(replies()).toEqual([]);
    });

    it("keeps a failed edit visible until a fresh host update arrives", async () => {
      await using _mounted = await mountChatView({
        viewport: PHONE_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput({ choice: true }),
        configureFixture: enableDrafts,
        resolveRpc: (body) => (body._tag === setChoiceDraft ? null : undefined),
      });
      await waitForSubscription();
      const update = (revision: number, customAnswer: string) =>
        rpcHarness.emitStreamValue(subscribeChoiceDraft, {
          revision,
          answers: { scope: { customAnswer } },
        });
      const text = page.getByLabelText("Custom answer");
      update(1, "Initial");
      await expect.element(text).toHaveValue("Initial");
      await text.fill("Still typing");
      await vi.waitFor(() => expect(writes()).toHaveLength(1));
      await waitForLayout();
      await expect.element(text).toHaveValue("Still typing");
      update(2, "Saved on desktop");
      await expect.element(text).toHaveValue("Saved on desktop");
      expect(writes()).toHaveLength(1);
      expect(replies()).toEqual([]);
    });

    it("keeps the newer answer when reconnecting after the first snapshot", async () => {
      let acknowledge!: (revision: number) => void;
      const lost = new Promise<number>((resolve) => {
        acknowledge = resolve;
      });
      await using _mounted = await mountChatView({
        viewport: PHONE_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput({ choice: true }),
        configureFixture: enableDrafts,
        resolveRpc: (body) => {
          if (body._tag === setChoiceDraft) return writes().length === 1 ? lost : 3;
          return undefined;
        },
      });
      await waitForSubscription();
      const text = page.getByLabelText("Custom answer");
      rpcHarness.emitStreamValue(subscribeChoiceDraft, {
        revision: 1,
        answers: { scope: { customAnswer: "Initial" } },
      });
      await expect.element(text).toHaveValue("Initial");
      try {
        (await waitForButtonContainingText("Tight")).click();
        await vi.waitFor(() => expect(writes()).toHaveLength(1));
        await getPrimaryEnvironmentConnection().client.reconnect();
        await vi.waitFor(() =>
          expect(
            wsRequests.filter((request) => request._tag === subscribeChoiceDraft),
          ).toHaveLength(2),
        );
        rpcHarness.emitStreamValue(subscribeChoiceDraft, {
          revision: 3,
          answers: { scope: { customAnswer: "Changed on desktop" } },
        });
        await expect.element(text).toHaveValue("Changed on desktop");
        expect(writes()).toHaveLength(1);
        expect(replies()).toEqual([]);
      } finally {
        acknowledge(2);
      }
    });

    it("lets the desktop review and submit the phone's answers without echoing them", async () => {
      await using _mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput({
          choice: true,
          additionalQuestions: [
            { id: "notes", header: "Notes", question: "Any constraints?", options: [] },
          ],
        }),
        configureFixture: enableDrafts,
      });
      await waitForSubscription();
      rpcHarness.emitStreamValue(subscribeChoiceDraft, {
        revision: 5,
        answers: {
          scope: { selectedOptionLabels: ["Tight"] },
          risk: { skipped: true },
          notes: { customAnswer: "Keep the keyboard shortcuts." },
        },
      });
      await expect
        .element(await waitForButtonContainingText("Tight"))
        .toHaveAttribute("aria-pressed", "true");
      (await waitForButtonByText("Next question")).click();
      await waitForButtonContainingText("Conservative");
      await page.getByRole("button", { name: "Next question" }).click();
      await expect
        .element(page.getByRole("textbox", { name: /^(Custom|Your) answer$/ }))
        .toHaveValue("Keep the keyboard shortcuts.");
      expect(writes()).toEqual([]);
      expect(replies()).toEqual([]);

      (await waitForButtonByText("Submit answers")).click();
      await vi.waitFor(() =>
        expect(replies()).toMatchObject([
          {
            ...card,
            answers: { scope: "Tight", notes: "Keep the keyboard shortcuts." },
            unanswered: { risk: "skipped" },
          },
        ]),
      );
    });

    it.each([
      { name: "a Choice on an older host", choice: true, choiceDrafts: false },
      { name: "a provider question on a current host", choice: false, choiceDrafts: true },
    ])("keeps answers local for $name", async ({ choice, choiceDrafts }) => {
      await using _mounted = await mountChatView({
        viewport: DEFAULT_VIEWPORT,
        snapshot: createSnapshotWithPendingUserInput({
          choice,
          isBlocking: false,
          canLeaveUnanswered: true,
        }),
        configureFixture: (next) => withPrimaryCapabilities(next, { choiceDrafts }),
      });
      (await waitForButtonContainingText("Broad")).click();
      (await waitForButtonByText("Next question")).click();
      await waitForButtonContainingText("Conservative");
      expect(wsRequests.some((request) => request._tag === subscribeChoiceDraft)).toBe(false);
      expect(writes()).toEqual([]);
    });
  });

  it("submits pending user input only after explicitly reviewing the final answer", async () => {
    let resolveDispatch!: (value: { sequence: number }) => void;
    const pendingDispatch = new Promise<{ sequence: number }>((resolve) => {
      resolveDispatch = resolve;
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithPendingUserInput(),
      resolveRpc: (body) => {
        if (body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return pendingDispatch;
        }
        return undefined;
      },
    });

    try {
      const firstOption = await waitForButtonContainingText("Tight");
      firstOption.click();
      (await waitForButtonByText("Next question")).click();

      const finalOption = await waitForButtonContainingText("Conservative");
      finalOption.click();
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.user-input.respond",
        ),
      ).toBe(false);
      (await waitForButtonByText("Submit answers")).click();

      await vi.waitFor(
        () => {
          const dispatchRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.user-input.respond",
          ) as
            | {
                _tag: string;
                type?: string;
                requestId?: string;
                answers?: Record<string, unknown>;
              }
            | undefined;

          expect(dispatchRequest).toMatchObject({
            _tag: ORCHESTRATION_WS_METHODS.dispatchCommand,
            type: "thread.user-input.respond",
            requestId: "req-browser-user-input",
            answers: {
              scope: "Tight",
              risk: "Conservative",
            },
          });
          expect(finalOption.disabled).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );

      finalOption.click();
      expect(
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.user-input.respond",
        ),
      ).toHaveLength(1);
      resolveDispatch({ sequence: fixture.snapshot.snapshotSequence + 1 });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { name: "async desktop", viewport: DEFAULT_VIEWPORT, isBlocking: false },
    { name: "blocking desktop", viewport: DEFAULT_VIEWPORT, isBlocking: true },
  ])(
    "keeps answer typing separate from the Stop-to-Steer composer switch ($name)",
    async ({ viewport, isBlocking }) => {
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, isBlocking ? "Keep checking the repository while I sign in." : "");
      const mounted = await mountChatView({
        viewport,
        snapshot: createSnapshotWithPendingUserInput({ isBlocking, running: true, signIn: true }),
        configureFixture: (nextFixture) => {
          nextFixture.serverConfig = {
            ...nextFixture.serverConfig,
            environment: {
              ...nextFixture.serverConfig.environment,
              serverVersion: import.meta.env.APP_VERSION,
            },
          };
          nextFixture.welcome = {
            ...nextFixture.welcome,
            environment: {
              ...nextFixture.welcome.environment,
              serverVersion: import.meta.env.APP_VERSION,
            },
          };
        },
      });
      try {
        document.documentElement.classList.add("dark");
        const stop = await waitForElement(
          () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
          "Stop must remain available when only the answer field has text.",
        );
        (await waitForButtonContainingText("Only one worked")).click();
        await page
          .getByLabelText("Custom answer", { exact: true })
          .fill("Codex is ready. Claude still needs help.", { timeout: 5_000 });
        expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]?.prompt ?? "").toBe(
          isBlocking ? "Keep checking the repository while I sign in." : "",
        );
        // Plain DOM clicks: Playwright hit-tests the click point, and on phone
        // the scroll-to-bottom pill can cover the panel header while the
        // timeline is still settling to the end.
        (await waitForButtonByAriaLabel("Collapse questions")).click();
        await expect.element(stop, { timeout: 5_000 }).toBeVisible();
        expect(
          wsRequests.some(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.user-input.respond",
          ),
        ).toBe(false);
        (await waitForButtonByAriaLabel("Expand questions")).click();
        await expect
          .element(page.getByLabelText("Custom answer", { exact: true }), { timeout: 5_000 })
          .toHaveValue("Codex is ready. Claude still needs help.");
        if (!isBlocking) {
          const editor = page.getByTestId("composer-editor");
          await editor.fill("Keep checking the repository while I sign in.", { timeout: 5_000 });
          await waitForComposerText("Keep checking the repository while I sign in.");
          await waitForButtonByAriaLabel("Steer active turn");
          expect(document.querySelector('button[aria-label="Stop generation"]')).toBeNull();
          // Clear through the draft store. Playwright's empty fill presses Delete
          // over a select-all, which the editor does not reliably turn into an
          // empty draft, and the point here is the empty-draft state, not the key.
          useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
          await waitForButtonByAriaLabel("Stop generation");
          expect(document.querySelector('button[aria-label="Steer active turn"]')).toBeNull();
          await editor.fill("Keep checking the repository while I sign in.", { timeout: 5_000 });
          await waitForComposerText("Keep checking the repository while I sign in.");
          await waitForButtonByAriaLabel("Steer active turn");
        }
        if (isBlocking) {
          // The blocked row keeps the saved draft readable and Stop inside it.
          const blockedRow = await waitForElement(
            () =>
              document.querySelector<HTMLElement>(
                '[data-chat-composer-blocked-by-question="true"]',
              ),
            "Unable to find the blocked composer row.",
          );
          expect(blockedRow.textContent).toContain("Keep checking the repository while I sign in.");
          expect(blockedRow.contains(stop)).toBe(true);
          expect(document.querySelector('[data-chat-composer-footer="true"]')).toBeNull();
          useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
          await vi.waitFor(() => {
            expect(blockedRow.textContent).toContain("Answer the question above, or stop the turn");
          });
        }
        if (isBlocking) {
          expect(document.querySelector('[contenteditable="true"]')).toBeNull();
          stop.click();
          await vi.waitFor(() => {
            expect(
              wsRequests.find(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.turn.interrupt",
              ),
            ).toMatchObject({ turnId: "turn-pending-input" });
          });
        } else {
          expect(document.body.textContent).toContain("The agent keeps working while you answer.");
          await expect
            .element(await waitForComposerEditor(), { timeout: 5_000 })
            .toMatchTextContent("Keep checking the repository while I sign in.");
          (await waitForButtonByText("Submit answer")).click();
          await vi.waitFor(() => {
            expect(
              wsRequests.find(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.user-input.respond",
              ),
            ).toMatchObject({ answers: { sign_in: "Codex is ready. Claude still needs help." } });
          });
          await page.getByLabelText("Steer active turn").click({ timeout: 5_000 });
          await vi.waitFor(() => {
            expect(
              wsRequests.find(
                (request) =>
                  request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                  request.type === "thread.follow-up.submit",
              ),
            ).toMatchObject({ message: { text: "Keep checking the repository while I sign in." } });
          });
        }
      } finally {
        document.documentElement.classList.remove("dark");
        await mounted.cleanup();
      }
    },
  );

  it("keeps Stop reachable when an approval overlaps an async question", async () => {
    const snapshot = createSnapshotWithPendingUserInput({ isBlocking: false, running: true });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                activities: [
                  ...thread.activities,
                  {
                    id: EventId.make("activity-overlapping-approval"),
                    kind: "approval.requested",
                    tone: "info",
                    summary: "Approval requested",
                    payload: {
                      requestId: "req-overlapping-approval",
                      requestKind: "command",
                      detail: "git status",
                    },
                    turnId: "turn-pending-input" as TurnId,
                    sequence: 2,
                    createdAt: isoAt(1_001),
                  },
                ],
              },
        ),
      },
    });
    try {
      await expect.element(page.getByText("Command approval requested")).toBeVisible();
      const stop = page.getByLabelText("Stop generation");
      await expect.element(stop).toBeVisible();
      expect(document.querySelectorAll('button[aria-label="Stop generation"]')).toHaveLength(1);
      await stop.click();
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.interrupt",
          ),
        ).toMatchObject({ turnId: "turn-pending-input" });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows why the agent asks and leaves out Always allow when the agent says so", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-approval-words" as MessageId,
      targetText: "approval words target",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-approval-words" as TurnId,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                activities: [
                  ...thread.activities,
                  {
                    id: EventId.make("activity-approval-words"),
                    kind: "approval.requested",
                    tone: "info",
                    summary: "File-read approval requested",
                    payload: {
                      requestId: "req-approval-words",
                      requestKind: "file-read",
                      toolName: "Read",
                      detail: "/Users/me/.ssh/config",
                      title: "Claude wants to read a file outside this project",
                      reason: "Path is outside the allowed working directories",
                      description: "Claude will have read access to files in ~/.ssh",
                      // Exactly the detail above: not repeated.
                      blockedPath: "/Users/me/.ssh/config",
                      availableDecisions: ["accept", "decline", "cancel"],
                      defaultToNo: true,
                    },
                    turnId: "turn-approval-words" as TurnId,
                    sequence: 2,
                    createdAt: isoAt(1_001),
                  },
                ],
              },
        ),
      },
    });
    try {
      await expect
        .element(page.getByTestId("pending-approval-heading"))
        .toHaveTextContent("Claude wants to read a file outside this project");
      await expect
        .element(page.getByTestId("pending-approval-detail"))
        .toHaveTextContent("/Users/me/.ssh/config");
      const notes = document.querySelector<HTMLElement>('[data-pending-approval-notes="true"]');
      expect(notes?.textContent).toContain("Why: Path is outside the allowed working directories");
      expect(notes?.textContent).toContain("Claude will have read access to files in ~/.ssh");
      expect(notes?.textContent).not.toContain("Path:");
      await expect.element(page.getByRole("button", { name: "Approve once" })).toBeVisible();
      expect(
        [...document.querySelectorAll("button")].some(
          (button) => button.textContent === "Always allow this session",
        ),
      ).toBe(false);

      // Focus left on Approve must not carry to the next request: answered
      // elsewhere, this one gives way to another the agent wants said no to.
      const appendActivity = (sequence: number, kind: string, payload: Record<string, unknown>) =>
        rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
          kind: "event",
          event: {
            sequence: fixture.snapshot.snapshotSequence + sequence,
            eventId: EventId.make(`evt-approval-words-${sequence}`),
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
                id: EventId.make(`activity-approval-words-${sequence}`),
                kind,
                tone: "info",
                summary: kind,
                payload,
                turnId: "turn-approval-words" as TurnId,
                createdAt: isoAt(1_001 + sequence),
              },
            },
          },
        });
      (await waitForButtonByText("Approve once")).focus();
      appendActivity(1, "approval.requested", {
        requestId: "req-approval-next",
        requestKind: "command",
        detail: "git push --force",
        defaultToNo: true,
      });
      appendActivity(2, "approval.resolved", { requestId: "req-approval-words" });
      await expect
        .element(page.getByTestId("pending-approval-detail"))
        .toHaveTextContent("git push --force");
      expect(document.activeElement?.textContent).not.toBe("Approve once");
    } finally {
      await mounted.cleanup();
    }
  });

  it("declines but can't approve where the server says so", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-approval-here" as MessageId,
      targetText: "approval here target",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-approval-here" as TurnId,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                runtimeMode: "auto-accept-edits" as const,
                activities: [
                  ...thread.activities,
                  {
                    id: EventId.make("activity-approval-here"),
                    kind: "approval.requested",
                    tone: "info" as const,
                    summary: "Approval requested",
                    payload: {
                      requestId: "req-approval-here",
                      requestKind: "command",
                      detail: "npm test",
                    },
                    turnId: "turn-approval-here" as TurnId,
                    createdAt: isoAt(1_001),
                  },
                ],
              },
        ),
      },
      configureFixture: (next) => {
        next.serverConfig = { ...next.serverConfig, mayAllowRequests: false };
      },
    });
    try {
      await expect
        .element(page.getByText("You can't approve this from a browser on the same computer"))
        .toBeVisible();
      await expect.element(page.getByRole("button", { name: "Approve once" })).toBeDisabled();
      await expect
        .element(page.getByRole("button", { name: "Always allow this session" }))
        .toBeDisabled();

      await page.getByRole("button", { name: "Decline" }).click();
      await vi.waitFor(() =>
        expect(
          wsRequests.find((request) => request.type === "thread.approval.respond"),
        ).toMatchObject({ requestId: "req-approval-here", decision: "decline" }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("lowers a chat's access but can't raise it where the server says so", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-access-here" as MessageId,
      targetText: "access here target",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID ? { ...thread, runtimeMode: "auto-accept-edits" } : thread,
        ),
      },
      configureFixture: (next) => {
        next.serverConfig = { ...next.serverConfig, mayAllowRequests: false };
      },
    });
    try {
      const access = page.getByRole("button", { name: /^Access level/ });
      // Picked here before the chat was lowered from another device.
      useComposerDraftStore.getState().setRuntimeMode(THREAD_REF, "full-access");
      await expect
        .element(access)
        .toHaveAttribute("data-chat-composer-access", "auto-accept-edits");
      await access.click();
      const level = (mode: string) =>
        waitForElement(
          () => document.querySelector<HTMLElement>(`[data-access-option="${mode}"]`),
          `No ${mode} level.`,
        );
      await expect.element(await level("full-access")).toHaveAttribute("aria-disabled", "true");
      (await level("approval-required")).click();
      await expect
        .element(access)
        .toHaveAttribute("data-chat-composer-access", "approval-required");
    } finally {
      await mounted.cleanup();
    }
  });

  it("won't send a waiting message that would raise the access where the server says so", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-waiting-here" as MessageId,
      targetText: "waiting here target",
      sessionStatus: "running",
      sessionActiveTurnId: TurnId.make("turn-running"),
    });
    // Both queued while the chat still had full access.
    const waiting = (id: string, text: string) => ({
      messageId: `msg-waiting-${id}` as MessageId,
      text,
      attachments: [],
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      createdAt: NOW_ISO,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                runtimeMode: "approval-required" as const,
                queuedFollowUps: [
                  waiting("app", "then push the branch"),
                  { ...waiting("browser", "and update the docs"), mayRaiseAccess: false as const },
                ],
              }
            : thread,
        ),
      },
      configureFixture: (next) => {
        withPrimaryCapabilities(next, { sendQueuedFollowUpNow: true });
        next.serverConfig = { ...next.serverConfig, mayAllowRequests: false };
      },
    });
    const sent = () =>
      wsRequests.flatMap((request) =>
        request.type === "thread.follow-up.send-now" ? [request.messageId] : [],
      );
    try {
      const steerNow = page.getByRole("button", { name: "Steer now" });
      const fromApp = steerNow.first();
      await expect.element(fromApp).toHaveAttribute("aria-disabled", "true");
      await fromApp.click({ force: true });
      await expect.element(page.getByText("This would raise the chat's access")).toBeVisible();

      // This browser's own can't raise the chat, so it goes.
      await steerNow.last().click();
      await vi.waitFor(() => expect(sent()).toEqual(["msg-waiting-browser"]));
    } finally {
      await mounted.cleanup();
    }
  });

  it("answers an approval once, however often its button is clicked", async () => {
    const turnId = "turn-approval-twice" as TurnId;
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-approval-twice" as MessageId,
      targetText: "approval twice target",
      sessionStatus: "running",
      sessionActiveTurnId: turnId,
    });
    const activity = (id: string, kind: string, payload: Record<string, unknown>) => ({
      id: EventId.make(id),
      kind,
      tone: "info" as const,
      summary: kind,
      payload: { requestId: "req-approval-twice", ...payload },
      turnId,
      createdAt: isoAt(1_001),
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                activities: [
                  ...thread.activities,
                  activity("activity-approval-twice", "approval.requested", {
                    requestKind: "command",
                    detail: "npm test",
                  }),
                ],
              },
        ),
      },
    });
    const answers = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.approval.respond",
      ).length;
    try {
      const approve = page.getByRole("button", { name: "Approve once" });
      await approve.click();
      await vi.waitFor(() => expect(answers()).toBe(1));
      // The server has the answer, and its agent hasn't closed the request yet.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await expect.element(approve).toBeDisabled();

      // The agent refused it: it can be answered again.
      rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
        kind: "event",
        event: {
          sequence: fixture.snapshot.snapshotSequence + 1,
          eventId: EventId.make("evt-approval-twice"),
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
            activity: activity("activity-approval-refused", "provider.approval.respond.failed", {
              detail: "connection reset",
            }),
          },
        },
      });
      await expect.element(approve).toBeEnabled();
    } finally {
      await mounted.cleanup();
    }
  });

  it("declines a waiting approval and steers the turn with a message typed meanwhile", async () => {
    // "Send when done" is picked, and still the message steers: the turn is
    // waiting on the user, so waiting for it to finish would never send.
    updateSettings({ followUpDelivery: "queue" });
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-approval-redirect" as MessageId,
      targetText: "approval redirect target",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-approval-redirect" as TurnId,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                activities: [
                  ...thread.activities,
                  {
                    id: EventId.make("activity-approval-redirect"),
                    kind: "approval.requested",
                    tone: "info",
                    summary: "Approval requested",
                    payload: {
                      requestId: "req-approval-redirect",
                      requestKind: "command",
                      detail: "rm -rf build",
                    },
                    turnId: "turn-approval-redirect" as TurnId,
                    sequence: 2,
                    createdAt: isoAt(1_001),
                  },
                ],
              },
        ),
      },
    });
    const dispatchIndex = (type: string) =>
      wsRequests.findIndex(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand && request.type === type,
      );
    try {
      await expect.element(page.getByText("Command approval requested")).toBeVisible();
      const editor = await waitForComposerEditor();
      expect(editor.getAttribute("aria-placeholder")).toBe(
        "Type to decline and tell the agent what to do instead",
      );
      await waitForButtonByAriaLabel("Stop generation");

      await page
        .getByTestId("composer-editor")
        .fill("Use the clean script instead", { timeout: 5_000 });
      await waitForComposerText("Use the clean script instead");
      (await waitForButtonByAriaLabel("Decline and send")).click();

      await vi.waitFor(() => {
        expect(wsRequests[dispatchIndex("thread.approval.respond")]).toMatchObject({
          requestId: "req-approval-redirect",
          decision: "decline",
        });
        expect(wsRequests[dispatchIndex("thread.follow-up.submit")]).toMatchObject({
          turnId: "turn-approval-redirect",
          delivery: "steer",
          message: { text: "Use the clean script instead" },
        });
      });
      // The agent hears "no" before it reads what to do instead.
      expect(dispatchIndex("thread.approval.respond")).toBeLessThan(
        dispatchIndex("thread.follow-up.submit"),
      );
    } finally {
      updateSettings({ followUpDelivery: "steer" });
      await mounted.cleanup();
    }
  });

  it("does not implement a plan on Enter while an approval waits, and declines it for feedback", async () => {
    // A background agent asked after the plan turn settled.
    const snapshot = createSnapshotWithPlanFollowUpPrompt();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                activities: [
                  ...thread.activities,
                  {
                    id: EventId.make("activity-plan-approval"),
                    kind: "approval.requested",
                    tone: "info",
                    summary: "Approval requested",
                    payload: {
                      requestId: "req-plan-approval",
                      requestKind: "command",
                      detail: "npm run lint",
                    },
                    turnId: null,
                    sequence: 90,
                    createdAt: isoAt(1_090),
                  },
                ],
              },
        ),
      },
    });
    const dispatchIndex = (type: string) =>
      wsRequests.findIndex(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand && request.type === type,
      );
    try {
      await expect.element(page.getByText("Command approval requested")).toBeVisible();
      (await waitForComposerEditor()).focus();
      await userEvent.keyboard("{Enter}");

      await page.getByTestId("composer-editor").fill("Skip the second step", { timeout: 5_000 });
      await waitForComposerText("Skip the second step");
      (await waitForButtonByAriaLabel("Decline and send")).click();
      await vi.waitFor(() => {
        expect(wsRequests[dispatchIndex("thread.approval.respond")]).toMatchObject({
          requestId: "req-plan-approval",
          decision: "decline",
        });
        expect(wsRequests[dispatchIndex("thread.turn.start")]).toMatchObject({
          message: { text: expect.stringContaining("Skip the second step") },
        });
      });
      expect(dispatchIndex("thread.approval.respond")).toBeLessThan(
        dispatchIndex("thread.turn.start"),
      );
      // The empty Enter sent nothing: the one turn is the feedback.
      expect(
        wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.start",
        ),
      ).toHaveLength(1);
    } finally {
      await mounted.cleanup();
    }
  });

  it("stops one background command through the agent from the runs list", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-stop-one-task" as MessageId,
      targetText: "stop one task target",
      sessionStatus: "ready",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                session: thread.session
                  ? { ...thread.session, pendingBackgroundTaskCount: 1 }
                  : thread.session,
                activities: [
                  ...thread.activities,
                  {
                    id: EventId.make("activity-dev-server-started"),
                    kind: "task.started",
                    tone: "info",
                    summary: "background-command task started",
                    payload: {
                      taskId: "task-dev-server",
                      taskType: "background-command",
                      detail: "Start the web dev server",
                      stoppable: true,
                    },
                    turnId: null,
                    sequence: 50,
                    createdAt: isoAt(1_050),
                  },
                ],
              }
            : thread,
        ),
      },
    });
    try {
      await page.getByRole("button", { name: "1 background run" }).click();
      await page.getByRole("button", { name: "Stop Start the web dev server" }).click();
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.background-task.stop",
          ),
        ).toMatchObject({ threadId: THREAD_ID, taskId: "task-dev-server" });
      });
      // One task, not the session.
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.session.stop",
        ),
      ).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("closes a failed turn's error on the server and keeps the message's Retry", async () => {
    const offline = "API Error: Can't reach the API server (ENOTFOUND)";
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-error-close" as MessageId,
      targetText: "error close target",
      sessionStatus: "error",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID && thread.session
            ? { ...thread, session: { ...thread.session, activeTurnId: null, lastError: offline } }
            : thread,
        ),
      },
    });
    try {
      await expect.element(page.getByText(offline)).toBeVisible();
      await page.getByLabelText("Dismiss error").click();
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.error.dismiss",
          ),
        ).toMatchObject({ threadId: THREAD_ID, lastError: offline, lastErrorAt: null });
      });
      await expect.element(page.getByText(offline)).not.toBeInTheDocument();
      await expect.element(page.getByLabelText("Retry this message")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  const alternate = { instanceId: ProviderInstanceId.make("alternate"), model: "gpt-5" };

  /** Two accounts share history, with neither enrolled for automatic switching. */
  function mountFailedTurnWithTwoAccounts(
    overrides: Partial<TestFixture["snapshot"]["threads"][number]> = {},
    capabilities: Parameters<typeof withPrimaryCapabilities>[1] = {
      retryAccount: true,
      retryModel: true,
    },
    catalog?: readonly { slug: string; name: string; aliases?: readonly string[] }[],
  ) {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-retry"),
      targetText: "Check the changes.",
      sessionStatus: "error",
    });
    return mountChatView({
      viewport: DEFAULT_VIEWPORT,
      initialPath: `/${THREAD_REF.environmentId}/${overrides.id ?? THREAD_ID}`,
      configureFixture(next) {
        withEffortModel(next);
        withPrimaryCapabilities(next, capabilities);
        const provider = next.serverConfig.providers[0]!;
        const account = {
          ...provider,
          models: catalog?.map((model) => ({ ...provider.models[0]!, ...model })) ?? [
            ...provider.models,
            { ...provider.models[0]!, slug: "gpt-5.5", name: "GPT-5.5", capabilities: null },
          ],
          continuation: { groupKey: "shared" },
        };
        next.serverConfig = {
          ...next.serverConfig,
          settings: { ...next.serverConfig.settings, enableRooms: true },
          providers: [
            account,
            { ...account, instanceId: alternate.instanceId, displayName: "Team" },
          ],
        };
      },
      snapshot: {
        ...base,
        threads: base.threads.map((thread) => ({
          ...thread,
          session: {
            ...thread.session!,
            lastError: "Can't reach the API server (ENOTFOUND)",
            lastErrorAt: NOW_ISO,
          },
          ...overrides,
        })),
      },
    });
  }

  async function pickModel(name: string, account?: RegExp) {
    await waitForServerConfigToApply();
    const picker = await waitForElement(findComposerProviderModelPicker, "Missing model picker.");
    picker.click();
    if (account) await page.getByRole("tab", { name: account }).click();
    await page.getByRole("option", { name: new RegExp(`${name}(?!\\.)`) }).click();
  }
  const pickTeamAccount = () => pickModel("GPT-5", /Team/);

  const pickedClaude = createModelSelection(
    ProviderInstanceId.make("claude-team"),
    "claude-opus-4-7",
  );
  const confirmClaudeHandoff = () =>
    page.getByRole("button", { name: /^Switch to Claude/ }).click();

  /** Both accounts are enrolled for automatic switching, with no backup provider. */
  function withHandoffAccounts(next: TestFixture) {
    withEffortModel(next);
    const codex = next.serverConfig.providers[0]!;
    next.serverConfig = {
      ...next.serverConfig,
      settings: {
        ...next.serverConfig.settings,
        enableRooms: true,
        usageSwitchAccounts: [
          { instanceId: codex.instanceId },
          { instanceId: pickedClaude.instanceId },
        ],
        usageSwitchBackups: [],
      },
      providers: [
        codex,
        {
          ...codex,
          instanceId: pickedClaude.instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude Team",
          models: [
            { slug: pickedClaude.model, name: "Opus 4.7", isCustom: false, capabilities: null },
          ],
        },
      ],
    };
  }

  /** Existing manual routes need no one-time permission. */
  function withoutSwitching(next: TestFixture) {
    withHandoffAccounts(next);
    next.serverConfig = {
      ...next.serverConfig,
      settings: { ...next.serverConfig.settings, usageSwitchAccounts: [] },
    };
  }

  function mountHandoffChat(
    latestTurn: TestFixture["snapshot"]["threads"][number]["latestTurn"],
    session: Partial<NonNullable<TestFixture["snapshot"]["threads"][number]["session"]>> = {},
    options: Pick<Parameters<typeof mountChatView>[0], "configureFixture" | "resolveRpc"> = {},
  ) {
    const base = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("before-pick"),
      targetText: "Check the changes.",
    });
    const thread = base.threads[0]!;
    const source = thread.modelSelection.instanceId;
    return mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: [
          {
            ...thread,
            latestTurn,
            session: { ...thread.session!, providerInstanceId: source, ...session },
          },
        ],
      },
      configureFixture: withHandoffAccounts,
      ...options,
    });
  }

  // A pick can be confirmed now or covered by "Don't ask again", even without a turn ID.
  it.each([
    {
      suppress: false,
      latestTurn: {
        turnId: TurnId.make("before-handoff"),
        state: "completed" as const,
        requestedAt: isoAt(1),
        startedAt: isoAt(1),
        completedAt: isoAt(2),
        assistantMessageId: null,
      },
      handleWarning: confirmClaudeHandoff,
    },
    {
      suppress: true,
      latestTurn: null,
      handleWarning: () => expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument(),
    },
  ])(
    "sends a new message to the provider picked without a backup (warning suppressed: $suppress)",
    async ({ suppress, latestTurn, handleWarning }) => {
      const mounted = await mountHandoffChat(latestTurn);
      const previous = getClientSettings().suppressCrossProviderSwitchWarning;
      try {
        updateSettings({ suppressCrossProviderSwitchWarning: suppress });
        await pickModel("Opus", /Claude/);
        await handleWarning();
        await page.getByTestId("composer-editor").fill("Explain the changes.");
        await userEvent.keyboard("{Enter}");

        await vi.waitFor(() => {
          const start = wsRequests.find((request) => request.type === "thread.turn.start");
          expect(start).toMatchObject({
            threadId: THREAD_ID,
            message: { text: "Explain the changes." },
            modelSelection: pickedClaude,
            handoffFrom: { instanceId: "codex", turnId: latestTurn?.turnId ?? null },
          });
          expect(start).not.toHaveProperty("trigger");
        });
      } finally {
        updateSettings({ suppressCrossProviderSwitchWarning: previous });
        await mounted.cleanup();
      }
    },
  );

  it("retries on another model picked on the same account", async () => {
    const mounted = await mountFailedTurnWithTwoAccounts();
    try {
      await pickModel("GPT-5.5");
      await page.getByRole("button", { name: "Retry last message" }).click();

      await vi.waitFor(() => {
        const retry = wsRequests.find((request) => request.type === "thread.turn.retry");
        expect(retry).toMatchObject({ retryModel: { instanceId: "codex", model: "gpt-5.5" } });
        expect(retry).not.toHaveProperty("retryAccount");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not retry on the old model when the server is too old to change it", async () => {
    const mounted = await mountFailedTurnWithTwoAccounts({}, { retryAccount: true });
    try {
      await pickModel("GPT-5.5");
      await page.getByRole("button", { name: "Retry last message" }).click();

      await expect.element(page.getByText(/Update Threadlines .* another model/)).toBeVisible();
      expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  const gpt5On = (id: string) => ({ instanceId: ProviderInstanceId.make(id), model: "gpt-5" });

  /** What the server records each time it sends a message, a Retry included. */
  const preparing = (modelSelection: ModelSelection, messageId?: MessageId) => ({
    id: EventId.make(`preparing-${modelSelection.instanceId}`),
    tone: "info" as const,
    kind: "provider.turn.preparing",
    summary: "Preparing provider turn",
    payload: { phase: "preparing", modelSelection, ...(messageId ? { messageId } : {}) },
    turnId: null,
    createdAt: isoAt(600),
  });

  /** The message keeps what it was first sent with. A Retry only leaves its own activity. */
  const attempts = (sent: ModelSelection, retriedWith: ModelSelection | null) => ({
    modelSelection: retriedWith ?? sent,
    messages: createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-retry"),
      targetText: "Check the changes.",
    }).threads[0]!.messages.map((message) => ({
      ...message,
      agentModels: { primary: { modelSelection: sent, nameIndex: 1 } },
    })),
    activities: retriedWith ? [preparing(retriedWith)] : [],
  });

  it("uses another account picked for the model the last Retry changed to", async () => {
    const sent = gpt5On("codex");
    const mounted = await mountFailedTurnWithTwoAccounts(
      attempts(sent, { ...sent, model: "gpt-5.5" }),
    );
    try {
      await pickModel("GPT-5.5", /Team/);
      await page.getByRole("button", { name: "Retry last message" }).click();

      await vi.waitFor(() => {
        expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
          retryAccount: { instanceId: "alternate", model: "gpt-5.5" },
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { sentTo: "codex", retriedOn: null, pick: "alternate" },
    // The message keeps the account it was sent to. The last attempt ran on another.
    { sentTo: "codex", retriedOn: "alternate", pick: "codex" },
  ])(
    "goes on with the work when Retry is on another account and model ($pick)",
    async (accounts) => {
      const mounted = await mountFailedTurnWithTwoAccounts(
        attempts(gpt5On(accounts.sentTo), accounts.retriedOn ? gpt5On(accounts.retriedOn) : null),
      );
      try {
        await pickModel("GPT-5.5", accounts.pick === "codex" ? /^Codex$/ : /Team/);
        await page.getByRole("button", { name: "Retry last message" }).click();

        await vi.waitFor(() => {
          expect(wsRequests.find((request) => request.type === "thread.turn.start")).toMatchObject({
            message: { text: "Continue where you left off." },
            modelSelection: { instanceId: accounts.pick, model: "gpt-5.5" },
            trigger: "accountSwitch",
          });
        });
        expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  /** Leave the chat for the Usage page and come back, which rebuilds the chat view. */
  async function visitUsage(mounted: Awaited<ReturnType<typeof mountFailedTurnWithTwoAccounts>>) {
    const threadPath = mounted.router.state.location.pathname;
    await mounted.router.navigate({ to: "/usage" });
    await vi.waitFor(() => expect(findComposerProviderModelPicker()).toBeNull());
    await mounted.router.navigate({ to: threadPath });
  }

  it.each(["Retry last message", "Retry this message"])(
    "%s uses the account picked for the same model after a failure",
    async (retryLabel) => {
      const mounted = await mountFailedTurnWithTwoAccounts();
      try {
        await pickTeamAccount();

        await page.getByRole("button", { name: retryLabel }).click();

        await vi.waitFor(() => {
          expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
            threadId: THREAD_ID,
            retryAccount: { ...alternate, lastErrorAt: NOW_ISO },
          });
        });
      } finally {
        await mounted.cleanup();
      }
    },
  );

  const codexCatalogModel = { slug: "gpt-5-codex", name: "GPT-5 Codex" };
  const replacementModel = { slug: "gpt-5.5", name: "GPT-5.5" };

  it.each([
    { button: "Retry this message", catalog: [codexCatalogModel] },
    { button: "Retry last message", catalog: [codexCatalogModel, replacementModel] },
  ])(
    "$button keeps the picked account when the catalog ID is also an alias",
    async ({ button, catalog }) => {
      const sent = { ...gpt5On("codex"), model: codexCatalogModel.slug };
      const mounted = await mountFailedTurnWithTwoAccounts(
        attempts(sent, null),
        undefined,
        catalog,
      );
      try {
        await pickModel(codexCatalogModel.name, /Team/);
        await page.getByRole("button", { name: button }).click();

        await vi.waitFor(() => {
          expect(
            wsRequests.filter((request) => request.type === "thread.turn.retry"),
          ).toMatchObject([
            { retryAccount: { ...alternate, model: sent.model, lastErrorAt: NOW_ISO } },
          ]);
        });
        expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  const advertisedModel = {
    slug: "team-codex",
    name: "Team Codex",
    aliases: [codexCatalogModel.slug],
  };

  const replacements = [
    { expected: replacementModel, models: [codexCatalogModel, replacementModel] },
    { expected: advertisedModel, models: [codexCatalogModel, replacementModel, advertisedModel] },
  ];

  async function removePickedCatalogModel(picked = codexCatalogModel, expected = replacementModel) {
    await vi.waitFor(() =>
      expect(findComposerProviderModelPicker()?.textContent).toContain(picked.name),
    );
    rpcHarness.emitStreamValue(WS_METHODS.subscribeServerConfig, {
      version: 1,
      type: "snapshot",
      config: encodeServerConfig({
        ...fixture.serverConfig,
        providers: fixture.serverConfig.providers.map((entry) => ({
          ...entry,
          models: entry.models.filter((model) => model.slug !== picked.slug),
        })),
      }),
    });
    await vi.waitFor(() =>
      expect(findComposerProviderModelPicker()?.textContent).toContain(expected.name),
    );
  }

  it.each(replacements)(
    "warns on an old server when the picked catalog ID resolves to $expected.name on the same account",
    async ({ expected, models }) => {
      const mounted = await mountFailedTurnWithTwoAccounts(
        attempts(gpt5On("codex"), null),
        { retryAccount: true },
        [{ slug: "gpt-5", name: "GPT-5" }, ...models],
      );
      try {
        await pickModel(codexCatalogModel.name);
        await removePickedCatalogModel(codexCatalogModel, expected);
        await page.getByRole("button", { name: "Retry last message" }).click();

        await expect.element(page.getByText(/Update Threadlines .* another model/)).toBeVisible();
        expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("keeps the original Retry for server validation when an unrelated model replaces the pick", async () => {
    const original = { slug: "gpt-5", name: "GPT-5" };
    const mounted = await mountFailedTurnWithTwoAccounts(
      attempts(gpt5On("codex"), null),
      undefined,
      [original, replacementModel],
    );
    try {
      await pickModel(original.name, /Team/);
      await removePickedCatalogModel(original);
      await page.getByRole("button", { name: "Retry last message" }).click();

      await vi.waitFor(() => {
        expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
          retryAccount: { ...alternate, model: original.slug, lastErrorAt: NOW_ISO },
        });
      });
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(replacements)(
    "uses $expected.name when the picked catalog ID disappears before Retry",
    async ({ expected, models }) => {
      const sent = { ...gpt5On("codex"), model: codexCatalogModel.slug };
      const mounted = await mountFailedTurnWithTwoAccounts(attempts(sent, null), undefined, models);
      try {
        await pickModel(codexCatalogModel.name, /Team/);
        await removePickedCatalogModel(codexCatalogModel, expected);
        await page.getByRole("button", { name: "Retry last message" }).click();
        await vi.waitFor(() => {
          expect(wsRequests.find((request) => request.type === "thread.turn.start")).toMatchObject({
            modelSelection: { ...alternate, model: expected.slug },
            trigger: "accountSwitch",
          });
        });
        expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("keeps the picked account when the catalog ID resolves back to the failed model", async () => {
    const sent = { ...gpt5On("codex"), model: replacementModel.slug };
    const mounted = await mountFailedTurnWithTwoAccounts(attempts(sent, null), undefined, [
      codexCatalogModel,
      replacementModel,
    ]);
    try {
      await pickModel(codexCatalogModel.name, /Team/);
      await removePickedCatalogModel();
      await page.getByRole("button", { name: "Retry last message" }).click();
      await vi.waitFor(() => {
        expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
          retryAccount: { ...alternate, model: sent.model, lastErrorAt: NOW_ISO },
        });
      });
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("retries an unchanged picked model on an old server when its catalog ID disappears", async () => {
    const sent = { ...gpt5On("codex"), model: codexCatalogModel.slug };
    const threadId = ThreadId.make("retry-unchanged-alias");
    useComposerDraftStore.getState().setModelSelection(threadRefFor(threadId), sent);
    const mounted = await mountFailedTurnWithTwoAccounts(
      { id: threadId, ...attempts(sent, null) },
      { retryAccount: true },
      [codexCatalogModel, replacementModel],
    );
    try {
      await waitForServerConfigToApply();
      await removePickedCatalogModel();
      await page.getByRole("button", { name: "Retry last message" }).click();
      await vi.waitFor(() => {
        expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(true);
      });
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  const takesStoppedPick = { retryAccount: true, retryAccountAfterStop: true };

  /** The turn is running, or Stop ended it without an error. */
  const turnOf = (id: ThreadId, state: "running" | "interrupted") => {
    const turnId = TurnId.make("turn-stopped");
    return {
      id,
      session: {
        threadId: id,
        status: state,
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access" as const,
        activeTurnId: state === "running" ? turnId : null,
        lastError: null,
        updatedAt: NOW_ISO,
      },
      latestTurn: {
        turnId,
        state,
        requestedAt: isoAt(1),
        startedAt: isoAt(1),
        completedAt: state === "running" ? null : isoAt(2),
        assistantMessageId: null,
      },
    };
  };

  const expectRetryOf = (threadId: ThreadId) =>
    vi.waitFor(() => {
      const messages = fixture.snapshot.threads.find(({ id }) => id === threadId)!.messages;
      expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
        threadId,
        retryAccount: {
          ...alternate,
          stoppedMessageId: messages.findLast(({ role }) => role === "user")!.id,
        },
      });
    });

  it("uses the account picked for the same model after Stop", async () => {
    const threadId = ThreadId.make("retry-stopped");
    const mounted = await mountFailedTurnWithTwoAccounts(
      turnOf(threadId, "interrupted"),
      takesStoppedPick,
    );
    try {
      await pickTeamAccount();

      await page.getByRole("button", { name: "Retry this message" }).click();

      await expectRetryOf(threadId);
    } finally {
      await mounted.cleanup();
    }
  });

  /** The server reports a change to the chat, the `step`th one in a test. */
  const emitThreadEvent = (
    step: number,
    type: string,
    payload: { threadId: ThreadId } & Record<string, unknown>,
  ) =>
    rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
      kind: "event",
      event: {
        sequence: fixture.snapshot.snapshotSequence + step,
        eventId: EventId.make(`evt-turn-${step}`),
        aggregateKind: "thread",
        aggregateId: payload.threadId,
        occurredAt: NOW_ISO,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type,
        payload,
      },
    });
  const emitSession = (
    step: number,
    session: NonNullable<TestFixture["snapshot"]["threads"][number]["session"]>,
  ) => emitThreadEvent(step, "thread.session-set", { threadId: session.threadId, session });

  it.each(["queue", "steer"] as const)(
    "keeps %s delivery for a pick during a turn with automatic switching off",
    async (delivery) => {
      const running = turnOf(THREAD_ID, "running");
      const mounted = await mountHandoffChat(running.latestTurn, running.session, {
        configureFixture: withoutSwitching,
      });
      const previous = getClientSettings().followUpDelivery;
      try {
        updateSettings({ followUpDelivery: delivery });
        await pickModel("Opus", /Claude/);
        await confirmClaudeHandoff();

        await page.getByTestId("composer-editor").fill("Review this when ready.");
        await userEvent.keyboard("{Enter}");

        await vi.waitFor(() => {
          const followUp = wsRequests.find((request) => request.type === "thread.follow-up.submit");
          expect(followUp).toMatchObject({
            turnId: running.latestTurn.turnId,
            delivery,
            message: { text: "Review this when ready." },
            modelSelection: pickedClaude,
          });
        });
        expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
      } finally {
        updateSettings({ followUpDelivery: previous });
        await mounted.cleanup();
      }
    },
  );

  const handoffStarts = () => wsRequests.filter((request) => request.type === "thread.turn.start");

  it.each(["queue", "steer"] as const)(
    "holds a direct switch during a turn instead of using %s and sends it once idle",
    async (delivery) => {
      const running = turnOf(THREAD_ID, "running");
      const mounted = await mountHandoffChat(running.latestTurn, running.session);
      const previous = getClientSettings().followUpDelivery;
      try {
        updateSettings({ followUpDelivery: delivery });
        await pickModel("Opus", /Claude/);
        await confirmClaudeHandoff();
        const editor = page.getByTestId("composer-editor");
        await editor.fill("Review this when ready.");

        await userEvent.keyboard("{Enter}");

        await expect.element(page.getByText("Wait for this turn to finish")).toBeVisible();
        await expect.element(editor).toHaveTextContent("Review this when ready.");
        expect(wsRequests.some((r) => r.type === "thread.follow-up.submit")).toBe(false);
        expect(handoffStarts()).toHaveLength(0);

        emitSession(1, turnOf(THREAD_ID, "interrupted").session);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await vi.waitFor(() =>
          expect(handoffStarts()[0]).toMatchObject({
            modelSelection: pickedClaude,
            handoffFrom: { instanceId: "codex", turnId: running.latestTurn.turnId },
            message: { text: "Review this when ready." },
          }),
        );
      } finally {
        updateSettings({ followUpDelivery: previous });
        await mounted.cleanup();
      }
    },
  );

  it("retains the draft and original pick after the server refuses a direct send", async () => {
    let refused = false;
    const mounted = await mountHandoffChat(
      null,
      {},
      {
        resolveRpc(body) {
          if (
            body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand ||
            body.type !== "thread.turn.start" ||
            refused
          )
            return undefined;
          refused = true;
          return Effect.fail(
            new OrchestrationDispatchCommandError({ message: "Account unavailable." }),
          );
        },
      },
    );
    try {
      await pickModel("Opus", /Claude/);
      await confirmClaudeHandoff();
      const editor = page.getByTestId("composer-editor");
      await editor.fill("Check the results.");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("Couldn't send the message"),
      );
      await expect.element(editor).toHaveTextContent("Check the results.");

      await page.getByRole("button", { name: "Send message", exact: true }).click();

      await vi.waitFor(() =>
        expect(handoffStarts()[1]).toMatchObject({
          message: { text: "Check the results." },
          modelSelection: pickedClaude,
          handoffFrom: { instanceId: "codex", turnId: null },
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("accepts a fresh pick of the same provider shown in a restored draft", async () => {
    const mounted = await mountHandoffChat(null);
    try {
      useComposerDraftStore.getState().setModelSelection(THREAD_REF, pickedClaude);
      await waitForLayout();
      await pickModel("Opus", /Claude/);
      await confirmClaudeHandoff();
      await page.getByTestId("composer-editor").fill("Try again.");

      await userEvent.keyboard("{Enter}");

      await vi.waitFor(() =>
        expect(handoffStarts()[0]).toMatchObject({
          modelSelection: pickedClaude,
          handoffFrom: { instanceId: "codex", turnId: null },
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("lets a room recipient choice replace a provider picked before the room formed", async () => {
    const mounted = await mountHandoffChat(null);
    const chosen = useRoomRecipientStore.getState().chosen;
    const id = ThreadParticipantId.make("joined");
    try {
      await pickModel("Opus", /Claude/);
      await confirmClaudeHandoff();
      emitThreadEvent(1, "thread.participant-added", {
        threadId: THREAD_ID,
        participant: {
          id,
          handle: "Sol",
          modelSelection: pickedClaude,
          joinedAt: NOW_ISO,
          leftAt: null,
        },
        updatedAt: NOW_ISO,
      });
      (await waitForElement(findComposerProviderModelPicker, "Missing model picker.")).click();
      const agent = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-room-agent-row="joined"]'),
        "Missing room recipient.",
      );
      agent.click();
      await userEvent.keyboard("{Escape}");
      await page.getByTestId("composer-editor").fill("Review this.");

      await userEvent.keyboard("{Enter}");

      await vi.waitFor(() => expect(handoffStarts()).toHaveLength(1));
      expect(handoffStarts()[0]).toMatchObject({ participantId: id, modelSelection: pickedClaude });
      expect(handoffStarts()[0]).not.toHaveProperty("handoffFrom");
    } finally {
      useRoomRecipientStore.setState({ chosen });
      await mounted.cleanup();
    }
  });

  it.each(["queue", "steer"] as const)(
    "keeps the draft instead of using %s if a turn starts after the provider pick",
    async (delivery) => {
      const mounted = await mountHandoffChat(null);
      const previous = getClientSettings().followUpDelivery;
      try {
        updateSettings({ followUpDelivery: delivery });
        await pickModel("Opus", /Claude/);
        await confirmClaudeHandoff();
        emitSession(1, turnOf(THREAD_ID, "running").session);
        await waitForButtonByAriaLabel("Stop generation");
        const editor = page.getByTestId("composer-editor");
        await editor.fill("Explain the changes.");

        await userEvent.keyboard("{Enter}");

        await expect.element(page.getByText("Pick the provider again")).toBeVisible();
        await expect.element(editor).toHaveTextContent("Explain the changes.");
        expect(wsRequests.some((request) => request.type === "thread.follow-up.submit")).toBe(
          false,
        );
        expect(handoffStarts()).toHaveLength(0);
      } finally {
        updateSettings({ followUpDelivery: previous });
        await mounted.cleanup();
      }
    },
  );

  /** The mock accepts the first send. A new session timestamp acknowledges it in the UI. */
  function reportClaudeReady() {
    emitSession(1, {
      ...fixture.snapshot.threads[0]!.session!,
      status: "ready",
      providerName: "claudeAgent",
      providerInstanceId: pickedClaude.instanceId,
      lastError: null,
      lastErrorAt: null,
      updatedAt: isoAt(1_020),
    });
  }

  async function expectNextMessageWithoutHandoff(previousStarts = 1) {
    await page.getByTestId("composer-editor").fill("Explain the changes.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();

    await vi.waitFor(() => expect(handoffStarts()).toHaveLength(previousStarts + 1));
    const next = handoffStarts()[previousStarts];
    expect(next).toMatchObject({
      message: { text: "Explain the changes." },
      modelSelection: pickedClaude,
    });
    expect(next).not.toHaveProperty("handoffFrom");
    expect(next).not.toHaveProperty("trigger");
  }

  it("sends the next typed message without repeating the handoff from Implement", async () => {
    const snapshot = createSnapshotWithPlanFollowUpPrompt();
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot,
      configureFixture: withoutSwitching,
    });
    try {
      await pickModel("Opus", /Claude/);
      await confirmClaudeHandoff();
      (await waitForButtonByText("Implement")).click();
      await vi.waitFor(() => {
        expect(handoffStarts()[0]).toMatchObject({
          threadId: THREAD_ID,
          modelSelection: pickedClaude,
          sourceProposedPlan: { planId: snapshot.threads[0]!.proposedPlans[0]!.id },
        });
      });
      expect(handoffStarts()[0]).not.toHaveProperty("composer");
      expect(handoffStarts()[0]).not.toHaveProperty("handoffFrom");
      reportClaudeReady();

      await expectNextMessageWithoutHandoff();
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends the next typed message without repeating the provider handoff from Retry", async () => {
    const mounted = await mountHandoffChat(null, {
      status: "error",
      lastError: "Can't reach the API server (ENOTFOUND)",
      lastErrorAt: NOW_ISO,
    });
    try {
      await pickModel("Opus", /Claude/);
      await confirmClaudeHandoff();
      const retry = page.getByRole("button", { name: "Retry last message" });
      await retry.click();
      await vi.waitFor(() => {
        expect(handoffStarts()[0]).toMatchObject({
          trigger: "accountSwitch",
          modelSelection: pickedClaude,
        });
      });
      await expect.element(retry).toBeEnabled();
      reportClaudeReady();
      await expect.element(retry).not.toBeInTheDocument();

      await expectNextMessageWithoutHandoff();
    } finally {
      await mounted.cleanup();
    }
  });

  it("clears a repeat pick when Retry reaches the provider that failed to start", async () => {
    const mounted = await mountHandoffChat(
      null,
      {
        status: "error",
        lastError: "Can't reach the API server (ENOTFOUND)",
        lastErrorAt: NOW_ISO,
      },
      {
        configureFixture(next) {
          withHandoffAccounts(next);
          // The last message was sent to Claude, but the session is still on Codex.
          const thread = next.snapshot.threads[0]!;
          next.snapshot = {
            ...next.snapshot,
            threads: [{ ...thread, messages: attempts(pickedClaude, null).messages }],
          };
        },
      },
    );
    try {
      await pickModel("Opus", /Claude/);
      await confirmClaudeHandoff();
      const retry = page.getByRole("button", { name: "Retry last message" });
      await retry.click();
      await vi.waitFor(() =>
        expect(wsRequests.find((r) => r.type === "thread.turn.retry")).toMatchObject({
          retryModel: pickedClaude,
        }),
      );
      await expect.element(retry).toBeEnabled();
      reportClaudeReady();
      await expect.element(retry).not.toBeInTheDocument();

      await expectNextMessageWithoutHandoff(0);
    } finally {
      await mounted.cleanup();
    }
  });

  const secondClaude = { ...pickedClaude, instanceId: ProviderInstanceId.make("claude-home") };

  /** The last message went to one of two Claude accounts, which never started. */
  const mountFailedSwitchToClaude = (
    overrides: Partial<TestFixture["snapshot"]["threads"][number]> = {},
  ) =>
    mountHandoffChat(
      null,
      {
        status: "error",
        lastError: "Can't reach the API server (ENOTFOUND)",
        lastErrorAt: NOW_ISO,
      },
      {
        configureFixture(next) {
          withHandoffAccounts(next);
          // Two Claude accounts share history. The chat's own is still on Codex.
          const [codex, claude] = next.serverConfig.providers;
          const team = { ...claude!, continuation: { groupKey: "claude" } };
          next.serverConfig = {
            ...next.serverConfig,
            providers: [
              { ...codex!, continuation: { groupKey: "codex" } },
              team,
              { ...team, instanceId: secondClaude.instanceId, displayName: "Claude Home" },
            ],
          };
          const thread = next.snapshot.threads[0]!;
          next.snapshot = {
            ...next.snapshot,
            threads: [{ ...thread, messages: attempts(pickedClaude, null).messages, ...overrides }],
          };
        },
      },
    );

  it("retries on the second account picked after a switch to the first one failed to start", async () => {
    const mounted = await mountFailedSwitchToClaude();
    try {
      await pickModel("Opus", /Claude Home/);
      await confirmClaudeHandoff();
      await page.getByRole("button", { name: "Retry last message" }).click();

      await vi.waitFor(() =>
        expect(handoffStarts()[0]).toMatchObject({
          trigger: "accountSwitch",
          modelSelection: secondClaude,
        }),
      );
      expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("says so instead of retrying on the first account when a goal keeps Retry from moving", async () => {
    const mounted = await mountFailedSwitchToClaude({ goal: { ...retryGoal, status: "active" } });
    try {
      await pickModel("Opus", /Claude Home/);
      await confirmClaudeHandoff();
      await page
        .getByRole("button", { name: /^Retry/ })
        .first()
        .click();

      await expect
        .element(page.getByText(/Retry can't move this chat to Claude Home/))
        .toBeVisible();
      expect(handoffStarts()).toHaveLength(0);
      expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("asks for a new pick if that second account is turned off before Retry", async () => {
    const mounted = await mountFailedSwitchToClaude();
    try {
      await pickModel("Opus", /Claude Home/);
      await confirmClaudeHandoff();
      await disableAccount(secondClaude.instanceId);
      await page.getByRole("button", { name: "Retry last message" }).click();

      await expect.element(page.getByText(/That account is off or missing/)).toBeVisible();
      expect(handoffStarts()).toHaveLength(0);
      expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  const switchedMessage = (id: MessageId, from: ModelSelection, to: ModelSelection) => ({
    ...createUserMessage({ id, text: "Check", offsetSeconds: 0 }),
    agentModels: {
      primary: { modelSelection: to, nameIndex: 1, automaticSwitchFrom: from.instanceId },
    },
  });

  it.each([
    { name: "the first Retry", switchedTo: gpt5On("codex") },
    { name: "a second Retry", switchedTo: alternate },
  ])("keeps the account a Retry switches to, for $name", async ({ switchedTo }) => {
    const threadId = ThreadId.make("retry-switches");
    const messageId = MessageId.make("switched");
    const ref = threadRefFor(threadId);
    const lastSent = gpt5On("codex");
    useComposerDraftStore.getState().setModelSelection(ref, lastSent);
    const mounted = await mountFailedTurnWithTwoAccounts({
      id: threadId,
      modelSelection: switchedTo,
      latestTurn: null,
      messages: [
        // An earlier switch left the account that Retry comes back to.
        switchedMessage(MessageId.make("before"), alternate, gpt5On("third")),
        switchedMessage(messageId, gpt5On("third"), switchedTo),
      ],
      activities: [preparing(lastSent, messageId)],
    });
    const chat = () => selectThreadByRef(useStore.getState(), ref);
    const shown = () => useComposerDraftStore.getState().getComposerDraft(ref)?.activeProvider;
    try {
      await page.getByRole("button", { name: "Retry last message" }).click();
      await vi.waitFor(() =>
        expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(true),
      );
      expect(shown()).toBe(lastSent.instanceId);

      emitThreadEvent(1, "thread.turn-start-requested", {
        threadId,
        messageId,
        modelSelection: alternate,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: isoAt(601),
      });
      // The record of the send comes after the turn, once the box has had time to update.
      await vi.waitFor(() =>
        expect(chat()?.session?.providerInstanceId).toBe(alternate.instanceId),
      );
      await waitForLayout();
      emitThreadEvent(2, "thread.activity-appended", {
        threadId,
        activity: { ...preparing(alternate, messageId), createdAt: isoAt(601) },
      });
      await vi.waitFor(() => expect(shown()).toBe(alternate.instanceId));

      // The sidebar's copy of the chat still has the account saved before Retry.
      fixture.snapshot = {
        ...fixture.snapshot,
        snapshotSequence: fixture.snapshot.snapshotSequence + 3,
        threads: fixture.snapshot.threads.map((thread) =>
          thread.id === threadId ? { ...thread, title: "From the sidebar" } : thread,
        ),
      };
      sendShellThreadUpsert(threadId);
      await vi.waitFor(() => expect(chat()?.title).toBe("From the sidebar"));
      expect(chat()?.modelSelection.instanceId).toBe(switchedTo.instanceId);
      await waitForLayout();
      expect(shown()).toBe(alternate.instanceId);
    } finally {
      await mounted.cleanup();
    }
  });

  /** The server takes the Stop at once. The turn ends later, with its session. */
  const pressStop = async (threadId: ThreadId) => {
    await page.getByRole("button", { name: "Stop generation" }).click();
    await vi.waitFor(() =>
      expect(wsRequests.some((request) => request.type === "thread.turn.interrupt")).toBe(true),
    );
    const { turnId } = turnOf(threadId, "running").latestTurn;
    emitThreadEvent(1, "thread.turn-interrupt-requested", {
      threadId,
      turnId,
      createdAt: NOW_ISO,
    });
  };

  it("uses the account picked while Stop is still ending the turn", async () => {
    const threadId = ThreadId.make("retry-stopping");
    const mounted = await mountFailedTurnWithTwoAccounts(
      turnOf(threadId, "running"),
      takesStoppedPick,
    );
    try {
      await pressStop(threadId);
      await visitUsage(mounted);
      await pickTeamAccount();
      emitSession(2, turnOf(threadId, "interrupted").session);

      await page.getByRole("button", { name: "Retry this message" }).click();

      await expectRetryOf(threadId);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps default retry routing for an account picked once the stopped message is sent again", async () => {
    const threadId = ThreadId.make("retry-after-stop-again");
    const running = turnOf(threadId, "running").session;
    const mounted = await mountFailedTurnWithTwoAccounts(
      turnOf(threadId, "running"),
      takesStoppedPick,
    );
    try {
      await pressStop(threadId);
      emitSession(2, turnOf(threadId, "interrupted").session);
      await page.getByRole("button", { name: "Retry this message" }).click();
      emitSession(3, { ...running, status: "starting", activeTurnId: null });
      await expect
        .element(page.getByRole("button", { name: "Retry this message" }))
        .not.toBeInTheDocument();
      await pickTeamAccount();
      emitSession(4, { ...running, activeTurnId: TurnId.make("turn-again") });
      emitSession(5, {
        ...running,
        status: "error",
        activeTurnId: null,
        lastError: "It failed again",
        lastErrorAt: isoAt(3),
      });

      await page.getByRole("button", { name: "Retry this message" }).click();

      await vi.waitFor(() => {
        const retries = wsRequests.filter((request) => request.type === "thread.turn.retry");
        expect(retries).toHaveLength(2);
        expect(retries[1]).not.toHaveProperty("retryAccount");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not send an account picked after Stop to a server that would refuse it", async () => {
    const mounted = await mountFailedTurnWithTwoAccounts(
      turnOf(ThreadId.make("retry-stopped-old-server"), "interrupted"),
    );
    try {
      await pickTeamAccount();
      await page.getByRole("button", { name: "Retry this message" }).click();

      await expect.element(page.getByText(/Update Threadlines .* to retry/)).toBeVisible();
      expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a pick when visiting Usage and returning before Retry", async () => {
    const threadId = ThreadId.make("retry-after-usage");
    const mounted = await mountFailedTurnWithTwoAccounts({ id: threadId });
    try {
      await pickTeamAccount();
      await visitUsage(mounted);
      await page.getByRole("button", { name: "Retry last message" }).click();

      await vi.waitFor(() => {
        expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
          threadId,
          retryAccount: { ...alternate, lastErrorAt: NOW_ISO },
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  /** Opens a chat as a reload does: the box and the pick come back from what was saved. */
  const mountWithSavedPick = (
    threadId: ThreadId,
    pick: RetryAccountPick,
    ...[overrides, capabilities]: Parameters<typeof mountFailedTurnWithTwoAccounts>
  ) => {
    const { instanceId, model } = pick;
    useComposerDraftStore.getState().setModelSelection(threadRefFor(threadId), {
      instanceId,
      model,
    });
    localStorage.setItem(
      RETRY_PICKS_STORAGE_KEY,
      JSON.stringify({ [scopedThreadKey(threadRefFor(threadId))]: pick }),
    );
    return mountFailedTurnWithTwoAccounts({ ...overrides, id: threadId }, capabilities);
  };

  it("uses the account picked before a reload", async () => {
    const threadId = ThreadId.make("retry-after-reload");
    const pick = { ...alternate, lastErrorAt: NOW_ISO };
    const mounted = await mountWithSavedPick(threadId, pick);
    try {
      await page.getByRole("button", { name: "Retry last message" }).click();

      await vi.waitFor(() =>
        expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
          threadId,
          retryAccount: pick,
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("goes back to the account an automatic switch left when it was picked before a reload", async () => {
    const threadId = ThreadId.make("retry-back-after-reload");
    const message = switchedMessage(MessageId.make("switched"), gpt5On("codex"), alternate);
    const stopped = turnOf(threadId, "interrupted");
    const pick = { ...gpt5On("codex"), stoppedMessageId: message.id };
    const mounted = await mountWithSavedPick(
      threadId,
      pick,
      {
        ...stopped,
        modelSelection: alternate,
        session: { ...stopped.session, providerInstanceId: alternate.instanceId },
        messages: [message],
      },
      takesStoppedPick,
    );
    try {
      await page.getByRole("button", { name: "Retry this message" }).click();

      await vi.waitFor(() =>
        expect(wsRequests.find((request) => request.type === "thread.turn.retry")).toMatchObject({
          threadId,
          retryAccount: pick,
        }),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  async function disableAccount(instanceId: ProviderInstanceId) {
    rpcHarness.emitStreamValue(WS_METHODS.subscribeServerConfig, {
      version: 1,
      type: "snapshot",
      config: encodeServerConfig({
        ...fixture.serverConfig,
        providers: fixture.serverConfig.providers.map((entry) =>
          entry.instanceId === instanceId ? { ...entry, enabled: false } : entry,
        ),
      }),
    });
    await waitForLayout();
  }

  it("asks for a new pick without sending if the selected provider is turned off", async () => {
    const mounted = await mountHandoffChat(null);
    try {
      await pickModel("Opus", /Claude/);
      await confirmClaudeHandoff();
      await disableAccount(pickedClaude.instanceId);

      await page.getByTestId("composer-editor").fill("Explain the changes.");
      await userEvent.keyboard("{Enter}");

      await expect.element(page.getByText("Pick the provider again")).toBeVisible();
      expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each([
    { model: "gpt-5", pick: "GPT-5" },
    // No activity or message stamp. The thread still names the original model.
    { model: "gpt-5-codex", pick: "GPT-5.5" },
  ])(
    "asks for a new pick if the chosen account is turned off before Retry ($model)",
    async ({ model, pick }) => {
      const mounted = await mountFailedTurnWithTwoAccounts({
        id: ThreadId.make("retry-disabled"),
        modelSelection: { ...gpt5On("codex"), model },
      });
      try {
        await pickModel(pick, /Team/);
        await disableAccount(alternate.instanceId);
        await page.getByRole("button", { name: "Retry last message" }).click();

        await expect.element(page.getByText(/Pick an available account/)).toBeVisible();
        expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
        expect(wsRequests.some((request) => request.type === "thread.turn.start")).toBe(false);
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("does not send a picked retry to an older server that could ignore the account", async () => {
    const mounted = await mountFailedTurnWithTwoAccounts(
      { id: ThreadId.make("retry-old-server") },
      {},
    );
    try {
      await pickTeamAccount();
      await page.getByRole("button", { name: "Retry last message" }).click();

      await expect.element(page.getByText(/Update Threadlines .* to retry/)).toBeVisible();
      expect(wsRequests.some((request) => request.type === "thread.turn.retry")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it.each(["running", "completed"] as const)(
    "keeps the picked account when reopening a %s retry",
    async (state) => {
      const original = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5");
      const answer = createAssistantMessage({
        id: MessageId.make("retry-answer"),
        text: "Checked the changes.",
        offsetSeconds: 2,
      });
      const turnId = "picked-retry" as TurnId;
      // The switch tracker remembers previously opened threads across mounts.
      const threadId = ThreadId.make(`reopen-retry-${state}`);
      const ref = threadRefFor(threadId);
      useComposerDraftStore.getState().setModelSelection(ref, alternate);
      const mounted = await mountFailedTurnWithTwoAccounts({
        id: threadId,
        modelSelection: alternate,
        session: {
          threadId,
          status: state === "running" ? "running" : "ready",
          providerName: "codex",
          providerInstanceId: alternate.instanceId,
          runtimeMode: "full-access",
          activeTurnId: state === "running" ? turnId : null,
          lastError: null,
          updatedAt: NOW_ISO,
        },
        latestTurn: {
          turnId,
          state,
          requestedAt: isoAt(1),
          startedAt: isoAt(1),
          completedAt: state === "running" ? null : isoAt(3),
          assistantMessageId: state === "running" ? null : answer.id,
        },
        messages: [
          {
            ...createUserMessage({ id: MessageId.make("routed"), text: "Check", offsetSeconds: 0 }),
            agentModels: {
              primary: {
                modelSelection: original,
                nameIndex: 1,
                automaticSwitchFrom: alternate.instanceId,
              },
            },
          },
          ...(state === "running"
            ? []
            : [
                {
                  ...answer,
                  turnId,
                  agentModels: { primary: { modelSelection: alternate, nameIndex: 1 } },
                },
              ]),
        ],
      });
      try {
        await expect.element(page.getByText("Check", { exact: true })).toBeVisible();
        expect(useComposerDraftStore.getState().getComposerDraft(ref)?.activeProvider).toBe(
          alternate.instanceId,
        );
      } finally {
        await mounted.cleanup();
      }
    },
  );

  const retryGoal = {
    threadId: THREAD_ID,
    objective: "Fix the tests",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  };

  it.each([
    {
      context: "the primary agent in a room",
      thread: {
        participants: [
          {
            id: ThreadParticipantId.make("c44e73b1-ef58-4fbe-91fc-b65130a50cc2"),
            handle: "Reviewer",
            modelSelection: alternate,
            joinedAt: NOW_ISO,
            leftAt: null,
          },
        ],
      },
    },
    { context: "an active goal", thread: { goal: { ...retryGoal, status: "active" as const } } },
    {
      context: "a usage-limited goal",
      thread: { goal: { ...retryGoal, status: "usageLimited" as const } },
    },
  ])("keeps default retry routing after an account pick for $context", async ({ thread }) => {
    const mounted = await mountFailedTurnWithTwoAccounts(thread);
    try {
      await pickTeamAccount();
      await page.getByRole("button", { name: "Retry this message" }).click();

      await vi.waitFor(() => {
        const retry = wsRequests.find((request) => request.type === "thread.turn.retry");
        expect(retry).toMatchObject({ threadId: THREAD_ID });
        expect(retry).not.toHaveProperty("retryAccount");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps default retry routing when the other account was already in the draft", async () => {
    useComposerDraftStore.getState().setModelSelection(THREAD_REF, alternate);
    const mounted = await mountFailedTurnWithTwoAccounts({}, {});
    try {
      await page.getByRole("button", { name: "Retry last message" }).click();

      await vi.waitFor(() => {
        const retry = wsRequests.find((request) => request.type === "thread.turn.retry");
        expect(retry).toMatchObject({ threadId: THREAD_ID });
        expect(retry).not.toHaveProperty("retryAccount");
      });
    } finally {
      await mounted.cleanup();
    }
  });

  /** A known reset keeps Continue at reset available alongside the settings link. */
  function mountSwitchingNotice(configureFixture: (next: TestFixture) => void) {
    return mountHandoffChat(
      null,
      {
        status: "error",
        lastError: "You've hit your weekly limit",
        lastErrorAt: NOW_ISO,
        lastErrorUsageLimit: { window: "weekly", resetsAt: isoAt(3_600) },
      },
      { configureFixture },
    );
  }

  /** Leave the same-provider list empty to isolate the backup list's effect. */
  function withBackupsOnly(...usageSwitchBackups: ModelSelection[]) {
    return (next: TestFixture) => {
      withoutSwitching(next);
      next.serverConfig = {
        ...next.serverConfig,
        settings: { ...next.serverConfig.settings, usageSwitchBackups },
      };
    };
  }

  const switchingSettingsLink = () =>
    page.getByRole("link", { name: "Account switching settings" });

  it("links the usage limit notice to account switching settings when both lists are empty", async () => {
    const mounted = await mountSwitchingNotice(withoutSwitching);
    try {
      await expect.element(page.getByText(/Automatic account switching is off\./)).toBeVisible();
      await expect.element(page.getByRole("switch", { name: "Continue at reset" })).toBeVisible();

      await switchingSettingsLink().click();

      await expect.element(page.getByRole("button", { name: "Choose accounts" })).toBeVisible();
      expect(mounted.router.state.location.hash).toContain("place=threads.usageSwitchAccounts");
    } finally {
      await mounted.cleanup();
    }
  });

  it("explains in the usage limit notice when neither list includes this account", async () => {
    const mounted = await mountSwitchingNotice(withBackupsOnly(pickedClaude));
    try {
      await expect
        .element(page.getByText(/This account isn't listed for automatic switching\./))
        .toBeVisible();
      await expect.element(switchingSettingsLink()).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  /** The only account there is, so nothing in Settings could switch it. */
  function withOneAccount(next: TestFixture) {
    withoutSwitching(next);
    next.serverConfig = {
      ...next.serverConfig,
      providers: next.serverConfig.providers.slice(0, 1),
    };
  }

  // Either list can allow a switch, even when the other list is empty.
  it.each([
    { when: "no other account is signed in", configure: withOneAccount },
    { when: "this account is on the accounts list", configure: withHandoffAccounts },
    {
      when: "this account is only a backup",
      configure: withBackupsOnly(
        createModelSelection(ProviderInstanceId.make("codex"), "gpt-5"),
        pickedClaude,
      ),
    },
  ])("omits setup from the usage limit notice when $when", async ({ configure }) => {
    const mounted = await mountSwitchingNotice(configure);
    try {
      await waitForServerConfigToApply();
      await expect.element(page.getByRole("switch", { name: "Continue at reset" })).toBeVisible();
      await expect.element(switchingSettingsLink()).not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  function emitContinueAtReset(continueAtReset: { resetsAt: string; at: string } | null) {
    rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
      kind: "event",
      event: {
        sequence: fixture.snapshot.snapshotSequence + 1,
        eventId: EventId.make("evt-continue-at-reset"),
        aggregateKind: "thread",
        aggregateId: THREAD_ID,
        occurredAt: NOW_ISO,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.continue-at-reset-set",
        payload: {
          threadId: THREAD_ID,
          lastErrorAt: NOW_ISO,
          continueAtReset,
          updatedAt: NOW_ISO,
        },
      },
    });
  }

  it("lets the user cancel a pending automatic switch before offering manual accounts", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-auto-switch"),
      targetText: "continue this work",
      sessionStatus: "error",
    });
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      resolveRpc(body) {
        if (body.type === "thread.turn.start" && body.trigger === "accountSwitch") {
          // The next draft was edited while the switch was still in flight.
          useComposerDraftStore.getState().setModelSelection(THREAD_REF, pickedClaude);
        }
        return undefined;
      },
      configureFixture(next) {
        const account = {
          ...next.serverConfig.providers[0]!,
          continuation: { groupKey: "shared" },
        };
        next.serverConfig = {
          ...next.serverConfig,
          providers: [
            account,
            { ...account, instanceId: ProviderInstanceId.make("alternate"), displayName: "Team" },
          ],
        };
      },
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID && thread.session
            ? {
                ...thread,
                session: {
                  ...thread.session,
                  lastError: "You've hit your weekly limit",
                  lastErrorAt: NOW_ISO,
                  lastErrorUsageLimit: {
                    window: "weekly" as const,
                    resetsAt: isoAt(3_600),
                    pendingSwitch: "orReset" as const,
                  },
                },
              }
            : thread,
        ),
      },
    });
    try {
      const cancel = page.getByRole("button", { name: "Cancel automatic switch" });
      const manual = page.getByRole("button", { name: /Use .*Team/ });
      const wait = page.getByRole("switch", { name: "Continue at reset" });
      await expect.element(cancel).toBeVisible();
      await expect.element(switchingSettingsLink()).not.toBeInTheDocument();
      await expect.element(manual).not.toBeInTheDocument();
      await expect.element(wait).not.toBeInTheDocument();
      await cancel.click();
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.continue-at-reset.set",
          ),
        ).toMatchObject({ threadId: THREAD_ID, lastErrorAt: NOW_ISO, enabled: false });
      });
      emitContinueAtReset(null);
      await expect.element(cancel).not.toBeInTheDocument();
      await expect.element(wait).not.toBeChecked();
      await expect.element(manual).toBeVisible();
      await manual.click();
      await vi.waitFor(() => {
        const send = wsRequests.find((request) => request.type === "thread.turn.start");
        expect(send).toMatchObject({
          trigger: "accountSwitch",
          modelSelection: alternate,
          limitSwitchFrom: "codex",
        });
        expect(wsRequests.find((request) => request.type === "thread.meta.update")).toMatchObject({
          sentWith: expect.any(String),
          modelSelection: alternate,
        });
      });
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.activeProvider).toBe(
        pickedClaude.instanceId,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  /** A usage limit stopped the agent while a command ran on, and "Team" had room to take over. */
  function mountHeldSwitch(input: {
    resetsAt: string;
    continueAtReset?: { resetsAt: string; at: string };
  }) {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-held-switch"),
      targetText: "continue this work",
      sessionStatus: "error",
    });
    return mountChatView({
      viewport: PHONE_VIEWPORT,
      configureFixture(next) {
        const account = {
          ...next.serverConfig.providers[0]!,
          continuation: { groupKey: "shared" },
        };
        next.serverConfig = {
          ...next.serverConfig,
          providers: [
            account,
            { ...account, instanceId: ProviderInstanceId.make("alternate"), displayName: "Team" },
          ],
        };
      },
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID && thread.session
            ? {
                ...thread,
                latestTurn: {
                  turnId: "turn-held-switch" as TurnId,
                  state: "error" as const,
                  requestedAt: NOW_ISO,
                  startedAt: NOW_ISO,
                  completedAt: NOW_ISO,
                  assistantMessageId: null,
                },
                session: {
                  ...thread.session,
                  activeTurnId: null,
                  lastError: "You've hit your session limit",
                  lastErrorAt: NOW_ISO,
                  lastErrorUsageLimit: {
                    window: "session" as const,
                    resetsAt: input.resetsAt,
                    switchAfterWork: true as const,
                  },
                  ...(input.continueAtReset ? { continueAtReset: input.continueAtReset } : {}),
                  pendingBackgroundTaskCount: 1,
                  awaitedBackgroundTaskCount: 1,
                  awaitedBackgroundTasks: [
                    { kind: "command" as const, description: "Run the tests" },
                  ],
                },
              }
            : thread,
        ),
      },
    });
  }

  it.each([
    { name: "alone", waitsForReset: false },
    { name: "with Continue at reset on", waitsForReset: true },
  ])(
    "says a switch waits for background work, and cancels only the switch ($name)",
    async ({ waitsForReset }) => {
      const resetsAt = isoAt(3_600);
      const wait = { resetsAt, at: isoAt(3_660) };
      const mounted = await mountHeldSwitch({
        resetsAt,
        ...(waitsForReset ? { continueAtReset: wait } : {}),
      });
      try {
        const held = page.getByText("Switches after background work.");
        const cancel = page.getByRole("button", { name: "Cancel automatic switch" });
        const manual = page.getByRole("button", { name: /Use .*Team/ });
        const continueSwitch = page.getByRole("switch", { name: "Continue at reset" });
        await expect.element(held).toBeVisible();
        // Moving by hand would end the work the switch waits for, and the
        // Continue at reset switch would drop it: both come back after Cancel.
        await expect.element(manual).not.toBeInTheDocument();
        await expect.element(continueSwitch).not.toBeInTheDocument();
        await cancel.click();
        await vi.waitFor(() => {
          expect(
            wsRequests.find(
              (request) =>
                request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
                request.type === "thread.continue-at-reset.set",
            ),
          ).toMatchObject({ threadId: THREAD_ID, lastErrorAt: NOW_ISO, enabled: waitsForReset });
        });
        emitContinueAtReset(waitsForReset ? wait : null);
        await expect.element(held).not.toBeInTheDocument();
        await expect.element(cancel).not.toBeInTheDocument();
        await expect.element(continueSwitch).toHaveAttribute("aria-checked", String(waitsForReset));
        await expect.element(manual).toBeVisible();
      } finally {
        await mounted.cleanup();
      }
    },
  );

  it("stops announcing a waiting switch once the limit has reset", async () => {
    // The work outlasted the limit, so the server will drop the switch.
    const mounted = await mountHeldSwitch({ resetsAt: isoAt(0) });
    try {
      await expect.element(page.getByRole("button", { name: /Use .*Team/ })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Cancel automatic switch" }))
        .not.toBeInTheDocument();
      await page.getByRole("button", { name: /Use .*Team/ }).click();
      await vi.waitFor(() => {
        expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.activeProvider).toBe(
          alternate.instanceId,
        );
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers the first account's other logins once Stop ends a move to a backup", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: MessageId.make("msg-user-stopped-move"),
      targetText: "continue this work",
      sessionStatus: "stopped",
    });
    const thread = snapshot.threads[0]!;
    const first = thread.modelSelection;
    const backup = { instanceId: ProviderInstanceId.make("backup"), model: "claude-fable-5" };
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture(next) {
        const account = {
          ...next.serverConfig.providers[0]!,
          continuation: { groupKey: "first" },
        };
        const spare = {
          ...account,
          instanceId: backup.instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Backup",
          continuation: { groupKey: "backup" },
          models: [
            {
              slug: backup.model,
              name: backup.model,
              isCustom: false,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
          ],
        };
        next.serverConfig = {
          ...next.serverConfig,
          providers: [
            account,
            { ...account, instanceId: ProviderInstanceId.make("alternate"), displayName: "Team" },
            spare,
            { ...spare, instanceId: ProviderInstanceId.make("backup-2"), displayName: "Spare" },
          ],
        };
      },
      snapshot: {
        ...snapshot,
        threads: [
          {
            ...thread,
            messages: [
              {
                ...thread.messages.find(({ role }) => role === "user")!,
                agentModels: {
                  primary: {
                    modelSelection: backup,
                    nameIndex: 1,
                    automaticSwitchFrom: first.instanceId,
                    automaticSwitchFromModel: first,
                    ...(thread.latestTurn
                      ? { automaticSwitchAfterTurn: thread.latestTurn.turnId }
                      : {}),
                  },
                },
              },
            ],
            session: {
              ...thread.session!,
              providerInstanceId: backup.instanceId,
              lastError: "You've hit your weekly limit",
              lastErrorAt: NOW_ISO,
              lastErrorUsageLimit: { window: "weekly", resetsAt: isoAt(3_600) },
            },
          },
        ],
      },
    });
    try {
      await expect.element(page.getByRole("button", { name: /Use .*Team/ })).toBeVisible();
      await expect.element(page.getByRole("button", { name: /Spare/ })).not.toBeInTheDocument();
      // The notice speaks of the account that hit the limit, not of the backup that never ran.
      await expect.element(page.getByText(/Codex.*weekly limit/)).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  const limitedAgentId = ThreadParticipantId.make("c44e73b1-ef58-4fbe-91fc-b65130a50cc2");
  const limitedModel = createModelSelection(ProviderInstanceId.make("codex-room"), "gpt-5", [
    { id: "reasoningEffort", value: "persistent" },
  ]);

  function mountRoomLimit({
    leftAt = null,
    modelSelection = limitedModel,
    teamUsage,
  }: {
    leftAt?: string | null;
    modelSelection?: typeof limitedModel;
    teamUsage?: ServerProviderAccountUsage;
  } = {}) {
    const message = createUserMessage({
      id: MessageId.make("msg-user-room-limit"),
      text: "continue this work",
      offsetSeconds: 0,
    });
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: message.id,
      targetText: message.text,
      sessionStatus: "error",
    });
    const thread = snapshot.threads[0]!;
    return mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture(next) {
        withEffortModel(next);
        const own = next.serverConfig.providers[0]!;
        const account = {
          ...own,
          instanceId: limitedModel.instanceId,
          displayName: "Room",
          continuation: { groupKey: "shared" },
        };
        next.serverConfig = {
          ...next.serverConfig,
          settings: { ...next.serverConfig.settings, enableRooms: true },
          providers: [
            own,
            account,
            {
              ...account,
              instanceId: ProviderInstanceId.make("codex-team"),
              displayName: "Team",
              ...(teamUsage ? { accountUsage: teamUsage } : {}),
            },
            {
              ...account,
              instanceId: ProviderInstanceId.make("codex-restricted"),
              displayName: "Restricted",
              supportedRuntimeModes: ["approval-required"],
            },
            // Shared history alone cannot make this account run the chosen effort.
            {
              ...account,
              instanceId: ProviderInstanceId.make("codex-basic"),
              displayName: "Basic",
              models: [
                {
                  ...account.models[0]!,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
            },
          ],
        };
      },
      snapshot: {
        ...snapshot,
        threads: [
          {
            ...thread,
            messages: [
              {
                ...message,
                participantId: limitedAgentId,
                agentModels: { [limitedAgentId]: { modelSelection: limitedModel, nameIndex: 2 } },
              },
            ],
            participants: [
              {
                id: limitedAgentId,
                handle: "GPT-5 2",
                modelSelection,
                joinedAt: NOW_ISO,
                leftAt,
              },
            ],
            session: {
              ...thread.session!,
              participantId: limitedAgentId,
              providerInstanceId: limitedModel.instanceId,
              pendingBackgroundTaskCount: 0,
              awaitedBackgroundTaskCount: 0,
              lastError: "You've hit your weekly limit",
              lastErrorAt: NOW_ISO,
              lastErrorUsageLimit: { window: "weekly", resetsAt: isoAt(3_600) },
            },
          },
        ],
      },
    });
  }

  it("continues the limited room agent with its current persistent effort and leaves the original draft alone", async () => {
    const mounted = await mountRoomLimit({ modelSelection: limitedModel });
    const chosenBefore = useRoomRecipientStore.getState().chosen;
    try {
      // The next typed message goes to the original agent, the switch does not.
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      const own = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5");
      useComposerDraftStore.getState().setModelSelection(THREAD_REF, own);
      const switchAccount = page.getByRole("button", { name: /Use .*Team/ });
      await expect.element(page.getByRole("switch", { name: "Continue at reset" })).toBeVisible();
      await expect.element(page.getByText("GPT-5 2 weekly limit.")).toBeVisible();
      await expect.element(switchingSettingsLink()).not.toBeInTheDocument();
      await expect.element(switchAccount).toBeVisible();
      await switchAccount.click();

      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.start",
          ),
        ).toMatchObject({
          threadId: THREAD_ID,
          participantId: limitedAgentId,
          trigger: "accountSwitch",
          modelSelection: { ...limitedModel, instanceId: "codex-team" },
          message: { text: "Continue where you left off." },
        });
      });
      await expect.element(switchAccount).toBeEnabled();
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.activeProvider).toBe(
        own.instanceId,
      );
    } finally {
      useRoomRecipientStore.setState({ chosen: chosenBefore });
      await mounted.cleanup();
    }
  });

  it("does not switch accounts for a limited agent that left the room", async () => {
    const mounted = await mountRoomLimit({ leftAt: isoAt(10) });
    try {
      await expect.element(page.getByRole("switch", { name: "Continue at reset" })).toBeVisible();
      await expect
        .element(
          page.getByRole("button", { name: /Use .*(Team|Basic|Restricted)|Use another account/ }),
        )
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("does not offer an account whose own limit for the model is used up", async () => {
    const teamUsage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: NOW_ISO,
      limits: [
        {
          limitId: "codex",
          scoped: [{ scopeLabel: "GPT-5", usedPercent: 100, remainingPercent: 0 }],
        },
      ],
    };
    const mounted = await mountRoomLimit({ teamUsage });
    try {
      await expect.element(page.getByRole("switch", { name: "Continue at reset" })).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: /Use .*Team|Use another account/ }))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps the usage limit notice through an attached file and flips Continue at reset", async () => {
    const resetsAt = isoAt(3_600);
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-continue-at-reset" as MessageId,
      targetText: "continue at reset target",
      sessionStatus: "error",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID && thread.session
            ? {
                ...thread,
                session: {
                  ...thread.session,
                  activeTurnId: null,
                  lastError: "You've hit your weekly limit",
                  lastErrorAt: NOW_ISO,
                  lastErrorUsageLimit: { window: "weekly" as const, resetsAt },
                },
              }
            : thread,
        ),
      },
    });
    try {
      const continueSwitch = page.getByRole("switch", { name: "Continue at reset" });
      await expect.element(continueSwitch).toHaveAttribute("aria-checked", "false");

      // Attaching a file is not closing the notice.
      const input = await waitForElement(
        () =>
          document.querySelector<HTMLInputElement>('input[type="file"][multiple]:not([accept])'),
        "The attach-files picker did not render.",
      );
      const transfer = new DataTransfer();
      transfer.items.add(new File(["# notes"], "notes.md", { type: "" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await expect
        .element(page.getByRole("button", { name: "Preview notes.md" }))
        .toBeInTheDocument();
      await expect.element(continueSwitch).toBeVisible();

      await continueSwitch.click();
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.continue-at-reset.set",
          ),
        ).toMatchObject({ threadId: THREAD_ID, lastErrorAt: NOW_ISO, enabled: true });
      });
      // The server's answer changes nothing on the session but the wait.
      emitContinueAtReset({ resetsAt, at: isoAt(3_660) });
      await expect.element(continueSwitch).toHaveAttribute("aria-checked", "true");
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers Stop for the background work a failed turn left running", async () => {
    // A turn that died on a usage limit while two dev servers it started kept
    // going: the thread still waits on them, and the agent can't be asked to
    // stop them, so the composer has to.
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-background-stop" as MessageId,
      targetText: "background stop target",
      sessionStatus: "error",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                latestTurn: {
                  turnId: "turn-background-stop" as TurnId,
                  state: "error",
                  requestedAt: NOW_ISO,
                  startedAt: NOW_ISO,
                  completedAt: NOW_ISO,
                  assistantMessageId: null,
                },
                session: thread.session
                  ? {
                      ...thread.session,
                      activeTurnId: null,
                      lastError: "You've hit your session limit",
                      pendingBackgroundTaskCount: 2,
                      awaitedBackgroundTaskCount: 2,
                      awaitedBackgroundTasks: [
                        { kind: "command" as const, description: "Start the web dev server" },
                        { kind: "command" as const, description: "Start the test server" },
                      ],
                    }
                  : thread.session,
              }
            : thread,
        ),
      },
    });
    try {
      const stop = page.getByLabelText("Stop background work");
      await expect.element(stop).toBeVisible();
      await stop.click();
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.session.stop",
          ),
        ).toMatchObject({ threadId: THREAD_ID });
      });
      expect(
        wsRequests.some(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.interrupt",
        ),
        "There is no turn to interrupt.",
      ).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("says whose outside work limits the agent's tools until Start fresh stops it", async () => {
    // Assistants worked in this thread, so its agent's Threadlines tools only
    // read. Start fresh stops the session; the server clears the mark once
    // the agent is gone, and the notice goes with it.
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-outside-work" as MessageId,
      targetText: "outside work target",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                outsideWork: [
                  {
                    participantId: null,
                    connections: [
                      {
                        connectionId: OutsideAgentConnectionId.make("connection-grok"),
                        name: "Grok Bot",
                      },
                      {
                        connectionId: OutsideAgentConnectionId.make("connection-dots"),
                        name: "dots",
                      },
                    ],
                    since: NOW_ISO,
                    version: 1,
                  },
                ],
              }
            : thread,
        ),
      },
      resolveRpc: (body) => {
        if (
          body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand ||
          body.type !== "thread.session.stop"
        ) {
          return undefined;
        }
        fixture.snapshot = {
          ...fixture.snapshot,
          snapshotSequence: fixture.snapshot.snapshotSequence + 1,
          threads: fixture.snapshot.threads.map((thread) =>
            thread.id === THREAD_ID ? { ...thread, outsideWork: [] } : thread,
          ),
        };
        queueMicrotask(() => sendShellThreadUpsert(THREAD_ID));
        return { sequence: fixture.snapshot.snapshotSequence };
      },
    });
    try {
      await expect.element(page.getByText("Grok Bot and dots worked here.")).toBeVisible();
      await expect.element(page.getByText("Tools are limited until a fresh start.")).toBeVisible();
      await page.getByRole("button", { name: "Start fresh" }).click();
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.session.stop",
          ),
        ).toMatchObject({ threadId: THREAD_ID });
      });
      await expect
        .element(page.getByText("Grok Bot and dots worked here."))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("leaves scheduled prompts out of the composer when Stop cancels a check", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-watch" as MessageId,
      targetText: "review the report",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-watch" as TurnId,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                queuedFollowUps: [
                  {
                    messageId: "watch-message" as MessageId,
                    scheduledTaskId: ScheduledTaskId.make("watch"),
                    text: "check for a new reply",
                    attachments: [],
                    runtimeMode: "full-access" as const,
                    interactionMode: "default" as const,
                    createdAt: NOW_ISO,
                  },
                ],
              }
            : thread,
        ),
      },
    });
    try {
      await expect.element(page.getByText("check for a new reply")).toBeVisible();
      await page.getByLabelText("Stop generation").click();
      const dispatched = () =>
        wsRequests.filter((request) => request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand);
      // Older servers do not cancel scheduled messages on interrupt.
      await vi.waitFor(() =>
        expect(dispatched()).toContainEqual(
          expect.objectContaining({ type: "thread.follow-up.unqueue", messageId: "watch-message" }),
        ),
      );
      const order = dispatched().map((request) => request.type);
      expect(order.indexOf("thread.turn.interrupt")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("thread.turn.interrupt")).toBeLessThan(
        order.indexOf("thread.follow-up.unqueue"),
      );
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt ?? "").toBe("");
    } finally {
      await mounted.cleanup();
    }
  });

  it("queues a message for after the turn, and Stop puts queued messages back in the box", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-queue-test" as MessageId,
      targetText: "queue target",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-queue-test" as TurnId,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                queuedFollowUps: [
                  {
                    messageId: "msg-queued-earlier" as MessageId,
                    text: "then run the tests",
                    attachments: [],
                    pastedRanges: [{ start: 5, end: 18 }],
                    runtimeMode: "full-access" as const,
                    interactionMode: "default" as const,
                    createdAt: NOW_ISO,
                  },
                  {
                    messageId: "msg-queued-outside" as MessageId,
                    text: "also bump the version",
                    attachments: [],
                    fromOutside: {
                      connectionId: OutsideAgentConnectionId.make("connection-grok"),
                      name: "Grok Bot",
                    },
                    runtimeMode: "full-access" as const,
                    interactionMode: "default" as const,
                    createdAt: NOW_ISO,
                  },
                ],
              }
            : thread,
        ),
      },
    });
    const dispatched = (type: string) =>
      wsRequests.find(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand && request.type === type,
      );
    try {
      await expect.element(page.getByText("then run the tests"), { timeout: 5_000 }).toBeVisible();
      // An outside agent's message names it, and can be removed but not edited.
      const outside = page.getByText("also bump the version");
      await expect.element(outside).toBeVisible();
      await expect.element(page.getByText("Queued from Grok Bot")).toBeVisible();
      expect(page.getByLabelText("Remove queued message").elements()).toHaveLength(2);
      expect(page.getByLabelText("Edit queued message").elements()).toHaveLength(1);

      const editor = page.getByTestId("composer-editor");
      await editor.fill("and update the changelog", { timeout: 5_000 });
      await waitForComposerText("and update the changelog");
      await page.getByLabelText("Choose how this message is sent").click({ timeout: 5_000 });
      await page.getByRole("menuitemradio", { name: "Send when done" }).click({ timeout: 5_000 });
      // Overriding in the composer does not change the global setting.
      expect(getClientSettings().followUpDelivery).toBe("steer");
      await page.getByLabelText("Send when this reply finishes").click({ timeout: 5_000 });
      await vi.waitFor(() => {
        expect(dispatched("thread.follow-up.submit")).toMatchObject({
          delivery: "queue",
          message: { text: "and update the changelog" },
        });
      });

      await page.getByLabelText("Stop generation").click({ timeout: 5_000 });
      await vi.waitFor(() => {
        expect(dispatched("thread.follow-up.unqueue")).toMatchObject({
          messageId: "msg-queued-earlier",
        });
        expect(dispatched("thread.turn.interrupt")).toBeDefined();
      });
      await waitForComposerText("then run the tests");
      // What the user had brought into it is still known as that.
      expect(useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.pastedTexts).toEqual([
        "run the tests",
      ]);
    } finally {
      updateSettings({ followUpDelivery: "steer" });
      await mounted.cleanup();
    }
  });

  it("shows what you answered in a queued answer, and puts your own words back in the box", async () => {
    const turnId = "turn-queued-answers" as TurnId;
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-queued-answers" as MessageId,
      targetText: "queued answers target",
      sessionStatus: "running",
      sessionActiveTurnId: turnId,
    });
    const answered = (id: string, question: string, answer: string) => {
      const requestId = ApprovalRequestId.make(id);
      const questions = [
        {
          id: "choice",
          header: "Choice",
          question,
          options: [
            { label: "Alder", description: "Short." },
            { label: "Birch", description: "Light." },
          ],
          multiSelect: false,
        },
      ];
      const answers = { choice: answer };
      const step = (kind: string, payload: Record<string, unknown>) => ({
        id: EventId.make(`${kind}:${id}`),
        kind,
        tone: "info" as const,
        summary: kind,
        payload: { requestId, ...payload },
        turnId,
        createdAt: NOW_ISO,
      });
      return {
        activities: [
          step("user-input.requested", { questions, responseMode: "message" }),
          step("user-input.resolved", { answers }),
        ],
        followUp: {
          messageId: questionAnswerMessageId(requestId),
          text: formatUserInputReply(questions, answers)!,
          attachments: [],
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdAt: NOW_ISO,
        },
      };
    };
    const picked = answered("request-picked", "Which name should it have?", "Alder");
    const replied = answered(
      "request-replied",
      "Which color should it be?",
      unansweredQuestionText("replied_in_chat", "Who is it for?"),
    );
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                activities: [...thread.activities, ...picked.activities, ...replied.activities],
                queuedFollowUps: [picked.followUp, replied.followUp],
              }
            : thread,
        ),
      },
    });
    const queued = page.getByRole("listitem");
    try {
      await expect
        .element(queued.filter({ hasText: "Alder" }), { timeout: 5_000 })
        .toMatchTextContent("Alder Which name should it have?");
      const reply = queued.filter({ hasText: "Who is it for?" });
      await expect.element(reply).toMatchTextContent("Who is it for? Which color should it be?");

      await reply.getByLabelText("Edit queued message").click({ timeout: 5_000 });
      // Not the line that tells the agent the question wasn't answered.
      await waitForComposerText("Which color should it be?\n\nWho is it for?");
    } finally {
      await mounted.cleanup();
    }
  });

  it("steers a queued message immediately when Steer now is clicked, and hides it on older servers", async () => {
    const reviewerId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-steer-now-test" as MessageId,
      targetText: "steer now target",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-steer-now-test" as TurnId,
    });
    const snapshot = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              participants: [
                {
                  id: reviewerId,
                  handle: "Reviewer",
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-6-astra",
                  },
                  role: "Reviewer",
                  joinedAt: NOW_ISO,
                  leftAt: null,
                },
              ],
              queuedFollowUps: [
                {
                  messageId: "msg-queued-own" as MessageId,
                  text: "actually use SQLite instead",
                  attachments: [],
                  runtimeMode: "full-access" as const,
                  interactionMode: "default" as const,
                  createdAt: NOW_ISO,
                },
                {
                  messageId: "msg-queued-reviewer" as MessageId,
                  text: "review the migration later",
                  participantId: reviewerId,
                  attachments: [],
                  runtimeMode: "full-access" as const,
                  interactionMode: "default" as const,
                  createdAt: NOW_ISO,
                },
                {
                  messageId: "msg-queued-outside-2" as MessageId,
                  text: "outside note",
                  attachments: [],
                  fromOutside: {
                    connectionId: OutsideAgentConnectionId.make("connection-grok"),
                    name: "Grok Bot",
                  },
                  runtimeMode: "full-access" as const,
                  interactionMode: "default" as const,
                  createdAt: NOW_ISO,
                },
              ],
            }
          : thread,
      ),
    };

    // Older server without sendQueuedFollowUpNow hides Steer now.
    const olderMounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
    });
    try {
      await expect
        .element(page.getByText("actually use SQLite instead"), { timeout: 5_000 })
        .toBeVisible();
      expect(page.getByRole("button", { name: "Steer now" }).elements()).toHaveLength(0);
    } finally {
      await olderMounted.cleanup();
    }

    // Capable server shows Steer now only for the running agent's own queued message.
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      configureFixture: (next) => withPrimaryCapabilities(next, { sendQueuedFollowUpNow: true }),
    });
    try {
      await expect
        .element(page.getByText("actually use SQLite instead"), { timeout: 5_000 })
        .toBeVisible();
      const steerButtons = page.getByRole("button", { name: "Steer now" }).elements();
      expect(steerButtons).toHaveLength(1);
      await page.getByRole("button", { name: "Steer now" }).click({ timeout: 5_000 });
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.follow-up.send-now",
          ),
        ).toMatchObject({
          threadId: THREAD_ID,
          messageId: "msg-queued-own",
        });
      });
      // Optimistically transitions the row into Steering while leaving the rest queued.
      await expect.element(page.getByText("Steering", { exact: true })).toBeVisible();
      await expect.element(page.getByText("review the migration later")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("steers a message another thread's agent queued, which can't be edited or removed", async () => {
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-parent-steer" as MessageId,
      targetText: "parent steer target",
      sessionStatus: "running",
      sessionActiveTurnId: TurnId.make("turn-running"),
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (next) =>
        withPrimaryCapabilities(next, {
          sendQueuedFollowUpNow: true,
          sendQueuedThreadMessageNow: true,
        }),
      snapshot: {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                queuedFollowUps: [
                  {
                    messageId: "msg-queued-parent" as MessageId,
                    text: "stop, use the merged PRs only",
                    attachments: [],
                    fromThread: {
                      threadId: ThreadId.make("thread-parent"),
                      requestId: ChildRequestId.make("request-parent"),
                      kind: "request" as const,
                    },
                    runtimeMode: "full-access" as const,
                    interactionMode: "default" as const,
                    createdAt: NOW_ISO,
                  },
                ],
              }
            : thread,
        ),
      },
    });
    try {
      await expect
        .element(page.getByText("stop, use the merged PRs only"), { timeout: 5_000 })
        .toBeVisible();
      expect(page.getByRole("button", { name: "Remove queued message" }).elements()).toEqual([]);
      expect(page.getByRole("button", { name: "Edit queued message" }).elements()).toEqual([]);
      await page.getByRole("button", { name: "Steer now" }).click({ timeout: 5_000 });
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.follow-up.send-now",
          ),
        ).toMatchObject({ threadId: THREAD_ID, messageId: "msg-queued-parent" });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens all of a queued message, yours or an agent's, over the chat on a phone", async () => {
    const longText = appendTerminalContextBlockToPrompt(
      [
        "First, rebase onto main",
        ...Array.from({ length: 60 }, (_, index) => `Step ${index + 1} of the plan`),
        "Last, open the pull request",
      ].join("\n"),
      [
        {
          terminalId: "terminal-1",
          terminalLabel: "Terminal 1",
          lineStart: 1,
          lineEnd: 1,
          text: "error: merge conflict",
        },
      ],
    );
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-queue-detail" as MessageId,
      targetText: "queue detail target",
      sessionStatus: "running",
      sessionActiveTurnId: TurnId.make("turn-running"),
    });
    const queuedFields = {
      attachments: [],
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      createdAt: NOW_ISO,
    };
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                queuedFollowUps: [
                  { ...queuedFields, messageId: "msg-queued-own" as MessageId, text: longText },
                  {
                    ...queuedFields,
                    messageId: "msg-queued-agent" as MessageId,
                    text: "Use the merged PRs only.\n\n- **Skip** the drafts",
                    fromThread: {
                      threadId: ThreadId.make("thread-parent"),
                      requestId: ChildRequestId.make("request-parent"),
                      kind: "request" as const,
                    },
                  },
                ],
              }
            : thread,
        ),
      },
    });
    try {
      const queue = await waitForElement(
        () => document.querySelector<HTMLElement>("[data-chat-follow-up-queue]"),
        "queue",
      );
      const queueTop = queue.getBoundingClientRect().top;
      await page.getByRole("button", { name: "First, rebase onto main" }).click({ timeout: 5_000 });
      const own = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-queued-message-detail="msg-queued-own"]'),
        "the whole message",
      );
      expect(own.textContent).toContain("Last, open the pull request");
      // Its chip opens on hover only, so the panel writes the snippet out.
      expect(own.querySelector("pre")?.textContent).toContain("error: merge conflict");
      // Too long for the screen: it scrolls in its panel, and nothing under it moves.
      expect(own.scrollHeight).toBeGreaterThan(own.clientHeight);
      await vi.waitFor(() => {
        const panel = own.closest('[data-slot="popover-popup"]')!.getBoundingClientRect();
        expect(panel.top).toBeGreaterThanOrEqual(0);
        expect(panel.right).toBeLessThanOrEqual(window.innerWidth);
        expect(panel.bottom).toBeLessThanOrEqual(queue.getBoundingClientRect().bottom);
      });
      expect(queue.getBoundingClientRect().top).toBe(queueTop);
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(own.isConnected).toBe(false));

      await page
        .getByRole("button", { name: "Use the merged PRs only." })
        .click({ timeout: 5_000 });
      const fromAgent = await waitForElement(
        () =>
          document.querySelector<HTMLElement>('[data-queued-message-detail="msg-queued-agent"]'),
        "the agent's whole message",
      );
      // An agent's words read as they do in the chat, as markdown.
      await vi.waitFor(() =>
        expect(fromAgent.querySelector("li strong")?.textContent).toBe("Skip"),
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens a steer's drawing and file before the server has them", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-steer-detail" as MessageId,
        targetText: "steer detail target",
        sessionStatus: "running",
        sessionActiveTurnId: TurnId.make("turn-running"),
      }),
      // Still on its way: the server never answers this send.
      resolveRpc: (body) =>
        body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
        body.type === "thread.follow-up.submit"
          ? Effect.never
          : undefined,
    });
    try {
      const file = new File(["buy milk"], "notes.txt", { type: "text/plain" });
      const drawing = document.createElement("canvas").toDataURL("image/png");
      const drafts = useComposerDraftStore.getState();
      drafts.setPrompt(THREAD_REF, "look at this");
      drafts.addAttachments(THREAD_REF, [
        {
          type: "file",
          kind: "text",
          id: "draft-notes",
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
        },
      ]);
      drafts.setDrawingContexts(THREAD_REF, [
        {
          id: "drawing-steer",
          threadId: THREAD_ID,
          createdAt: NOW_ISO,
          note: null,
          imageDataUrl: drawing,
          url: "https://example.com/",
          elements: [],
        },
      ]);
      await waitForComposerText("look at this");
      await page.getByLabelText("Steer active turn").click({ timeout: 5_000 });

      await page.getByRole("button", { name: "Steering look at this" }).click({ timeout: 5_000 });
      const picture = await waitForElement(
        () => document.querySelector<HTMLImageElement>("[data-queued-message-detail] img"),
        "the steer's drawing",
      );
      expect(picture.src).toBe(drawing);
      await page.getByRole("button", { name: "Preview notes.txt" }).click({ timeout: 5_000 });
      await expect.element(page.getByText("buy milk")).toBeVisible();
    } finally {
      await mounted.cleanup();
    }
  });

  it("sends a paused queued message immediately when Send now is clicked", async () => {
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-paused-send-now" as MessageId,
      targetText: "paused target",
      sessionStatus: "ready",
      sessionActiveTurnId: null,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      configureFixture: (next) => withPrimaryCapabilities(next, { sendQueuedFollowUpNow: true }),
      snapshot: {
        ...baseSnapshot,
        threads: baseSnapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                queuedFollowUps: [
                  {
                    messageId: "msg-queued-paused" as MessageId,
                    text: "continue with the refactor",
                    attachments: [],
                    runtimeMode: "full-access" as const,
                    interactionMode: "default" as const,
                    createdAt: NOW_ISO,
                  },
                ],
              }
            : thread,
        ),
      },
    });
    try {
      await expect
        .element(page.getByText("continue with the refactor"), { timeout: 5_000 })
        .toBeVisible();
      await expect.element(page.getByText("Paused", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Send now" }).click({ timeout: 5_000 });
      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.follow-up.send-now",
          ),
        ).toMatchObject({
          threadId: THREAD_ID,
          messageId: "msg-queued-paused",
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  // A programmatic click misses the pointerdown that can suppress mousedown on touch.
  async function tap(element: Element) {
    const { x, y, width, height } = element.getBoundingClientRect();
    const session = cdp();
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: x + width / 2, y: y + height / 2 }],
    });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  it("chooses Send when done with a tap on a phone and keeps the cursor in the draft", async () => {
    await using _mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-phone-send" as MessageId,
        targetText: "Keep working",
        sessionStatus: "running",
        sessionActiveTurnId: "turn-phone-send" as TurnId,
      }),
    });
    const editor = page.getByTestId("composer-editor");
    await editor.fill("Check the report.");
    await waitForComposerText("Check the report.");
    await userEvent.keyboard("{End}{ArrowLeft}");

    await tap(await waitForButtonByAriaLabel("Choose how this message is sent"));
    const queue = page.getByRole("menuitemradio", { name: "Send when done" });
    await expect.element(queue, { timeout: 5_000 }).toBeVisible();
    await tap(queue.element());
    await expect.element(page.getByLabelText("Send when this reply finishes")).toBeVisible();
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard("s");
    await waitForComposerText("Check the reports.");
  });

  it("opens implementation actions with a tap on a phone", async () => {
    await using _mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotWithPlanFollowUpPrompt(),
    });
    await tap(await waitForButtonByAriaLabel("Implementation actions"));
    await expect
      .element(page.getByRole("menuitem", { name: "Implement in a new thread" }), {
        timeout: 5_000,
      })
      .toBeVisible();
  });

  it("sends one message the other way on Ctrl+Enter, and leaves the menu's choice alone", async ({
    onTestFinished,
  }) => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-opposite-delivery" as MessageId,
        targetText: "opposite delivery target",
        sessionStatus: "running",
        sessionActiveTurnId: "turn-opposite-delivery" as TurnId,
      }),
    });
    const submitted = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.follow-up.submit",
      );
    const sendWith = async (text: string, keys: string) => {
      const editor = page.getByTestId("composer-editor");
      await editor.fill(text, { timeout: 5_000 });
      await waitForComposerText(text);
      await userEvent.keyboard(keys);
      await vi.waitFor(() => {
        expect(submitted().at(-1)).toMatchObject({ message: { text } });
      });
      await waitForComposerText("");
    };
    try {
      // The menu says steer (the default).
      await sendWith("hold this one", "{Control>}{Enter}{/Control}");
      expect(submitted().at(-1)).toMatchObject({ delivery: "queue" });
      expect(getClientSettings().followUpDelivery).toBe("steer");
      await sendWith("steer this one", "{Enter}");
      // With its options, so a steer can turn Fast Mode off in the running reply.
      expect(submitted().at(-1)).toMatchObject({
        delivery: "steer",
        modelSelection: { model: expect.any(String) },
        runtimeMode: expect.any(String),
        interactionMode: expect.any(String),
      });

      // The global default is "Send when done", and untouched threads follow it.
      updateSettings({ followUpDelivery: "queue" });
      await sendWith("correct it now", "{Control>}{Enter}{/Control}");
      expect(submitted().at(-1)).toMatchObject({ delivery: "steer" });
      expect(getClientSettings().followUpDelivery).toBe("queue");

      // Overriding back to "Steer now" in the composer overrides only this thread.
      await page
        .getByTestId("composer-editor")
        .fill("override for this thread", { timeout: 5_000 });
      await waitForComposerText("override for this thread");
      await page.getByLabelText("Choose how this message is sent").click({ timeout: 5_000 });
      await page.getByRole("menuitemradio", { name: "Steer now" }).click({ timeout: 5_000 });
      await page.getByLabelText("Steer active turn").click({ timeout: 5_000 });
      await vi.waitFor(() => {
        expect(submitted().at(-1)).toMatchObject({
          delivery: "steer",
          message: { text: "override for this thread" },
        });
      });
      await waitForComposerText("");
      expect(getClientSettings().followUpDelivery).toBe("queue");

      // On Android, where Enter adds a line, Ctrl+Enter sends as the button does.
      const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android Mobile");
      onTestFinished(() => userAgent.mockRestore());
      await sendWith("from an Android keyboard", "{Control>}{Enter}{/Control}");
      expect(submitted().at(-1)).toMatchObject({ delivery: "steer" });
    } finally {
      updateSettings({ followUpDelivery: "steer" });
      await mounted.cleanup();
    }
  });

  it("sends plan feedback attachments in plan mode instead of implementing and restores feedback on failure", async () => {
    let failNextTurnStart = false;
    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: createSnapshotWithPlanFollowUpPrompt(),
      resolveRpc: (body) => {
        if (
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.turn.start"
        ) {
          if (failNextTurnStart) {
            failNextTurnStart = false;
            return Effect.fail(
              new OrchestrationDispatchCommandError({ message: "Plan feedback failed." }),
            );
          }
          return { sequence: fixture.snapshot.snapshotSequence + 1 };
        }
        return undefined;
      },
    });

    const turnStartCommands = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.start",
      ) as Array<{
        interactionMode?: string;
        sourceProposedPlan?: unknown;
        message?: { text?: string; attachments?: ReadonlyArray<{ name?: string; type?: string }> };
      }>;

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const makeAttachment = (id: string, name: string) => {
      const file = new File([pngBytes], name, { type: "image/png" });
      return {
        type: "image" as const,
        id,
        name,
        mimeType: "image/png",
        sizeBytes: pngBytes.byteLength,
        previewUrl: URL.createObjectURL(file),
        file,
      };
    };

    try {
      await waitForButtonByText("Implement");

      // A recipient alone can't refine the plan or start implementation.
      useComposerDraftStore
        .getState()
        .setPrompt(THREAD_REF, "@thread_peer_send(targetProjectId=project-a,threadId=chat-a) ");
      expect((await waitForButtonByText("Refine")).disabled).toBe(true);

      // When feedback dispatch fails, both text and attachment are restored to the composer.
      failNextTurnStart = true;
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "Adjust step 2 for this mockup");
      useComposerDraftStore
        .getState()
        .addAttachments(THREAD_REF, [makeAttachment("plan-img-2", "retry-mockup.png")]);
      await waitForComposerText("Adjust step 2 for this mockup");

      (await waitForButtonByText("Refine")).click();

      await vi.waitFor(
        () => {
          expect(turnStartCommands()).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      await vi.waitFor(
        () => {
          const draft = useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY];
          expect(draft?.prompt).toBe("Adjust step 2 for this mockup");
          expect(draft?.attachments.some((a) => a.name === "retry-mockup.png")).toBe(true);
        },
        { timeout: 8_000, interval: 16 },
      );

      // Clearing the text while keeping the attachment keeps Refine (not Implement) and sends in plan mode.
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
      await waitForComposerText("");
      const refineButton = await waitForButtonByText("Refine");
      refineButton.click();

      await vi.waitFor(
        () => {
          expect(turnStartCommands()).toHaveLength(2);
        },
        { timeout: 8_000, interval: 16 },
      );

      const secondCommand = turnStartCommands()[1]!;
      expect(secondCommand.interactionMode).toBe("plan");
      expect(secondCommand.sourceProposedPlan).toBeUndefined();
      expect(secondCommand.message?.text).not.toContain("PLEASE IMPLEMENT THIS PLAN:");
      expect(secondCommand.message?.attachments).toHaveLength(1);
      expect(secondCommand.message?.attachments?.[0]?.name).toBe("retry-mockup.png");
    } finally {
      await mounted.cleanup();
    }
  });

  it("uses the room planner's model when implementing a plan in a new thread", async () => {
    const codexParticipantId = ThreadParticipantId.make("4d5e6f70-1234-4abc-8def-1234567890ab");
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const codexInstanceId = ProviderInstanceId.make("codex");
    const codexSelection = createModelSelection(codexInstanceId, "gpt-5.3-codex");
    const baseSnapshot = createSnapshotWithPlanFollowUpPrompt({
      modelSelection: { instanceId: claudeInstanceId, model: "claude-opus-4-7" },
      planMarkdown: "# Room plan\n\n- Implement with Codex.",
    });
    const roomSnapshot = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              participants: [
                {
                  id: codexParticipantId,
                  handle: "GPT-5.3 Codex",
                  modelSelection: codexSelection,
                  joinedAt: NOW_ISO,
                  leftAt: null,
                },
              ],
              session: {
                threadId: thread.id,
                status: "ready" as const,
                providerName: "codex" as const,
                providerInstanceId: codexInstanceId,
                participantId: codexParticipantId,
                runtimeMode: "full-access" as const,
                activeTurnId: null,
                lastError: null,
                updatedAt: NOW_ISO,
              },
            }
          : thread,
      ),
    };

    const mounted = await mountChatView({
      viewport: WIDE_FOOTER_VIEWPORT,
      snapshot: roomSnapshot,
      configureFixture: (nextFixture) => {
        const codexProvider = nextFixture.serverConfig.providers[0]!;
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          settings: {
            ...nextFixture.serverConfig.settings,
            enableRooms: true,
            newThreadRoomAgents: [{ modelSelection: codexSelection }],
          },
          providers: [
            {
              ...codexProvider,
              models: [
                ...codexProvider.models,
                {
                  slug: "gpt-5.3-codex",
                  name: "GPT-5.3 Codex",
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
            },
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              instanceId: claudeInstanceId,
              displayName: "Claude",
              enabled: true,
              installed: true,
              version: "2.1.117",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: NOW_ISO,
              models: [
                {
                  slug: "claude-opus-4-7",
                  name: "Opus 4.7",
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
      resolveRpc: (body) => {
        if (
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.turn.start" &&
          body.threadId !== THREAD_ID
        ) {
          return Effect.fail(
            new OrchestrationDispatchCommandError({ message: "Captured new-thread command." }),
          );
        }
        return undefined;
      },
    });

    const newThreadTurnStarts = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.start" &&
          request.threadId !== THREAD_ID,
      ) as Array<{
        modelSelection?: { instanceId?: string; model?: string };
        bootstrap?: {
          createThread?: {
            modelSelection?: { instanceId?: string; model?: string };
            participants?: ReadonlyArray<{
              handle?: string;
              modelSelection?: { instanceId?: string; model?: string };
            }>;
          };
        };
      }>;

    try {
      await waitForButtonByText("Implement");
      const actionsTrigger = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>('button[aria-label="Implementation actions"]'),
        "Unable to find implementation actions trigger.",
      );
      actionsTrigger.click();

      const implementInNewThreadItem = await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
            (element) => element.textContent?.trim() === "Implement in a new thread",
          ) ?? null,
        "Unable to find Implement in a new thread menu item.",
      );
      implementInNewThreadItem.click();

      await vi.waitFor(
        () => {
          expect(newThreadTurnStarts()).toHaveLength(1);
        },
        { timeout: 8_000, interval: 16 },
      );
      await waitForLayout();

      const command = newThreadTurnStarts()[0]!;
      expect(command.modelSelection).toMatchObject({
        instanceId: "codex",
        model: "gpt-5.3-codex",
      });
      expect(command.bootstrap?.createThread?.modelSelection).toMatchObject({
        instanceId: "codex",
        model: "gpt-5.3-codex",
      });
      // Default room agents are numbered past the new thread's primary planner model.
      expect(command.bootstrap?.createThread?.participants).toMatchObject([
        {
          handle: "GPT-5.3 Codex 2",
          modelSelection: { instanceId: "codex", model: "gpt-5.3-codex" },
        },
      ]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows a Retry button on the last sent message after stopping a thread and dispatches thread.turn.retry", async () => {
    const stoppedTurnId = "turn-stop-retry" as TurnId;
    const earlierUserId = MessageId.make("msg-user-earlier");
    const lastUserId = MessageId.make("msg-user-stopped-last");
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: earlierUserId,
      targetText: "Earlier message",
      sessionStatus: "running",
      sessionActiveTurnId: stoppedTurnId,
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id !== THREAD_ID
            ? thread
            : {
                ...thread,
                messages: [
                  {
                    id: earlierUserId,
                    role: "user",
                    text: "Check why the test failed",
                    turnId: null,
                    streaming: false,
                    createdAt: isoAt(10),
                    updatedAt: isoAt(10),
                  },
                  {
                    id: MessageId.make("msg-assistant-earlier"),
                    role: "assistant",
                    text: "It is a timer race.",
                    turnId: "turn-earlier" as TurnId,
                    streaming: false,
                    createdAt: isoAt(20),
                    updatedAt: isoAt(20),
                  },
                  {
                    id: lastUserId,
                    role: "user",
                    text: "Fix the timer race and run tests",
                    turnId: null,
                    streaming: false,
                    createdAt: isoAt(30),
                    updatedAt: isoAt(30),
                  },
                  {
                    id: MessageId.make("msg-assistant-stopped"),
                    role: "assistant",
                    text: "Working on the timer race...",
                    turnId: stoppedTurnId,
                    streaming: true,
                    createdAt: isoAt(32),
                    updatedAt: isoAt(35),
                  },
                ],
                latestTurn: {
                  turnId: stoppedTurnId,
                  state: "running",
                  requestedAt: isoAt(30),
                  startedAt: isoAt(31),
                  completedAt: null,
                  assistantMessageId: MessageId.make("msg-assistant-stopped"),
                },
              },
        ),
      },
      resolveRpc: (body) => {
        if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return undefined;
        }
        if (body.type === "thread.turn.interrupt") {
          fixture.snapshot = {
            ...fixture.snapshot,
            snapshotSequence: fixture.snapshot.snapshotSequence + 1,
            threads: fixture.snapshot.threads.map((thread) =>
              thread.id !== THREAD_ID
                ? thread
                : {
                    ...thread,
                    latestTurn: {
                      turnId: stoppedTurnId,
                      state: "interrupted",
                      requestedAt: isoAt(30),
                      startedAt: isoAt(31),
                      completedAt: isoAt(40),
                      assistantMessageId: MessageId.make("msg-assistant-stopped"),
                    },
                    session: thread.session
                      ? {
                          ...thread.session,
                          status: "ready",
                          activeTurnId: null,
                          lastError: null,
                          updatedAt: isoAt(40),
                        }
                      : null,
                  },
            ),
          };
          queueMicrotask(() => sendShellThreadUpsert(THREAD_ID));
          return { sequence: fixture.snapshot.snapshotSequence };
        }
        if (body.type === "thread.turn.retry") {
          fixture.snapshot = {
            ...fixture.snapshot,
            snapshotSequence: fixture.snapshot.snapshotSequence + 1,
            threads: fixture.snapshot.threads.map((thread) =>
              thread.id !== THREAD_ID
                ? thread
                : {
                    ...thread,
                    session: thread.session
                      ? {
                          ...thread.session,
                          status: "starting",
                          activeTurnId: null,
                          lastError: null,
                          updatedAt: isoAt(45),
                        }
                      : null,
                  },
            ),
          };
          queueMicrotask(() => sendShellThreadUpsert(THREAD_ID));
          return { sequence: fixture.snapshot.snapshotSequence };
        }
        return undefined;
      },
    });

    try {
      // No Retry button while the turn is running.
      expect(document.querySelector('button[aria-label="Retry this message"]')).toBeNull();

      await page.getByLabelText("Stop generation").click({ timeout: 5_000 });

      await vi.waitFor(() => {
        const retryButtons = document.querySelectorAll<HTMLButtonElement>(
          'button[aria-label="Retry this message"]',
        );
        expect(retryButtons).toHaveLength(1);
        expect(retryButtons[0]?.closest(`[data-message-id="${lastUserId}"]`)).not.toBeNull();
      });

      await page.getByRole("button", { name: "Retry this message" }).click({ timeout: 5_000 });

      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.turn.retry",
          ),
        ).toMatchObject({ threadId: THREAD_ID });
      });

      // Once retrying starts, the button disappears.
      await vi.waitFor(() => {
        expect(document.querySelector('button[aria-label="Retry this message"]')).toBeNull();
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("prioritizes a ready plan over an older task list in the header popover and dismisses it cleanly", async () => {
    const base = createSnapshotWithPlanFollowUpPrompt();
    const olderTurnId = "turn-older-tasks" as TurnId;
    const planId = base.threads.find((thread) => thread.id === THREAD_ID)!.proposedPlans[0]!.id;
    const snapshot = {
      ...base,
      threads: base.threads.map((thread) =>
        thread.id !== THREAD_ID
          ? thread
          : {
              ...thread,
              activities: [
                ...thread.activities,
                {
                  id: EventId.make("evt-old-task-list"),
                  tone: "info" as const,
                  kind: "turn.plan.updated",
                  summary: "Updated tasks",
                  payload: {
                    plan: [
                      { step: "Audit legacy task flow", status: "inProgress" },
                      { step: "Step 2", status: "pending" },
                      { step: "Step 3", status: "pending" },
                      { step: "Step 4", status: "pending" },
                      { step: "Step 5", status: "pending" },
                      { step: "Step 6", status: "pending" },
                      { step: "Step 7", status: "pending" },
                    ],
                  },
                  turnId: olderTurnId,
                  createdAt: isoAt(1),
                },
              ],
            },
      ),
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      resolveRpc: (body) => {
        if (
          body._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          body.type === "thread.proposed-plan.dismiss"
        ) {
          const nextSeq = fixture.snapshot.snapshotSequence + 1;
          const dismissedAt = isoAt(50);
          const dismissedPlanId = body.planId;
          fixture.snapshot = {
            ...fixture.snapshot,
            snapshotSequence: nextSeq,
            threads: fixture.snapshot.threads.map((thread) =>
              thread.id !== THREAD_ID
                ? thread
                : {
                    ...thread,
                    proposedPlans: thread.proposedPlans.map((plan) =>
                      plan.id === dismissedPlanId
                        ? { ...plan, dismissedAt, updatedAt: dismissedAt }
                        : plan,
                    ),
                  },
            ),
          };
          const dismissedPlan = fixture.snapshot.threads
            .find((thread) => thread.id === THREAD_ID)
            ?.proposedPlans.find((plan) => plan.id === dismissedPlanId);
          if (dismissedPlan) {
            queueMicrotask(() => {
              rpcHarness.emitStreamValue(ORCHESTRATION_WS_METHODS.subscribeThread, {
                kind: "event",
                event: {
                  sequence: nextSeq,
                  eventId: EventId.make("evt-plan-dismissed"),
                  aggregateKind: "thread",
                  aggregateId: THREAD_ID,
                  occurredAt: dismissedAt,
                  commandId: null,
                  causationEventId: null,
                  correlationId: null,
                  metadata: {},
                  type: "thread.proposed-plan-upserted",
                  payload: {
                    threadId: THREAD_ID,
                    proposedPlan: dismissedPlan,
                  },
                },
              });
            });
          }
          return { sequence: nextSeq };
        }
        return undefined;
      },
    });

    try {
      const planTrigger = await waitForButtonByAriaLabel("Plan ready");
      expect(planTrigger.textContent).toContain("Plan");
      expect(planTrigger.querySelector("[data-plan-progress='trigger']")).toBeNull();
      planTrigger.click();

      const planSection = await waitForElement(
        () => document.querySelector<HTMLElement>('section[aria-label="Plan ready"]'),
        'Expected "Plan ready" section in activity popover.',
      );
      expect(planSection.textContent).not.toContain("Audit legacy task flow");

      const dismissButton = await waitForButtonByTextWithin(planSection, "Dismiss");
      dismissButton.click();

      await vi.waitFor(() => {
        expect(
          wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.proposed-plan.dismiss",
          ),
        ).toMatchObject({ threadId: THREAD_ID, planId });
      });

      // After dismissal, even while the thread stays in Plan mode, the older
      // task list resumes as idle "Tasks" rather than active or mislabeled "Plan".
      const tasksTrigger = await waitForButtonByAriaLabel("Tasks, 0 of 7 done");
      expect(tasksTrigger.textContent).toContain("0/7");
      tasksTrigger.click();

      const tasksSection = await waitForElement(
        () => document.querySelector<HTMLElement>('section[aria-label="Tasks"]'),
        'Expected fallback "Tasks" section after dismissing the ready plan.',
      );
      expect(tasksSection.textContent).toContain("Audit legacy task flow");
      expect(tasksSection.textContent).not.toContain("Auditing legacy task flow");
    } finally {
      await mounted.cleanup();
    }
  });
});
