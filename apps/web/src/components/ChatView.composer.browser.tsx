import {
  ChildRequestId,
  type DictationStatus,
  EventId,
  ORCHESTRATION_WS_METHODS,
  MessageId,
  type OrchestrationReadModel,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadId,
  type ThreadParticipantId,
  type TurnId,
  WS_METHODS,
} from "@threadlines/contracts";
import { createModelCapabilities } from "@threadlines/shared/model";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  writeBrowserSavedEnvironmentRegistry,
  writeBrowserSavedEnvironmentSecret,
} from "../clientPersistenceStorage";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "../composerDraftStore";
import { saveComposerDraftAttachments } from "../composerDraftAttachmentSave";
import { resetPrimaryEnvironmentDescriptorForTests } from "../environments/primary";
import { readEnvironmentConnection } from "../environments/runtime";
import {
  clearAttachmentBlobsForTest,
  createMemoryAttachmentBlobBackend,
  readAttachmentBlob,
  setAttachmentBlobBackendForTest,
  stashAttachmentBlobKey,
} from "../lib/attachmentBlobStore";
import { PROMPT_STASH_STORAGE_KEY, usePromptStashStore } from "../promptStashStore";
import { useRoomRecipientStore } from "../rooms";
import { pictureDragProps } from "../lib/pictureDrag";
import { updateClientSettingsAndPersist } from "../hooks/useSettings";
import { isMacPlatform } from "../lib/utils";
import { useTerminalStateStore } from "../terminalStateStore";
import { chooseTheme, readThemeState } from "../theme/themeStore";
import { type NormalizedWsRpcRequestBody } from "../../test/wsRpcHarness";
import { nextFrames } from "../lib/frameProbe.browser-harness";

import {
  LOCAL_ENVIRONMENT_ID,
  THREAD_ID,
  PROJECT_ID,
  THREAD_REF,
  THREAD_KEY,
  NOW_ISO,
  fixture,
  rpcHarness,
  wsRequests,
  DEFAULT_VIEWPORT,
  PHONE_VIEWPORT,
  createTerminalContext,
  createSnapshotForTargetUser,
  addThreadToSnapshot,
  sendShellThreadUpsert,
  serverThreadPath,
  CLAUDE_TEST_PROVIDER,
  createSnapshotWithPromptSuggestion,
  withPrimaryCapabilities,
  waitForLayout,
  waitForElement,
  waitForURL,
  waitForComposerEditor,
  pressComposerKey,
  pressComposerUndo,
  waitForComposerText,
  setComposerSelectionByTextOffsets,
  waitForComposerMenuItem,
  waitForSendButton,
  findComposerProviderModelPicker,
  waitForServerConfigToApply,
  releaseModShortcut,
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

/** Headless Chromium has no microphone, so this hands dictation the sound itself. */
const microphone = vi.hoisted(() => ({
  hear: null as ((samples: Int16Array) => void) | null,
}));

vi.mock("../realtimeAudio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../realtimeAudio")>()),
  RealtimeMicCapture: {
    start: async (listener: (samples: Int16Array) => void) => {
      microphone.hear = listener;
      return {
        setEnabled: () => undefined,
        stop: () => {
          microphone.hear = null;
        },
      };
    },
  },
}));

describe("ChatView (full app): composer", () => {
  registerChatViewSuiteHooks();

  it("keeps pasted Android text editable after Return until the user taps Send", async ({
    onTestFinished,
  }) => {
    const userAgent = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android Mobile");
    onTestFinished(() => userAgent.mockRestore());
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: MessageId.make("msg-android-return"),
        targetText: "Earlier message",
      }),
    });
    try {
      const sent = () => wsRequests.filter((request) => request.type === "thread.turn.start");
      const editor = page.getByTestId("composer-editor");
      await editor.click();
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "First line");
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      await waitForComposerText("First line");
      await userEvent.keyboard("{Enter}");
      await waitForComposerText("First line\n");
      expect(sent()).toHaveLength(0);

      await userEvent.keyboard("Second line");
      await userEvent.click(await waitForSendButton());
      await expect.poll(sent).toMatchObject([{ message: { text: "First line\nSecond line" } }]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("supports dead-key composition that resolves to another surround symbol without an extra undo step", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "quoted");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-dead-quote" as MessageId,
        targetText: "surround dead quote",
      }),
    });

    try {
      await waitForComposerText("quoted");
      await setComposerSelectionByTextOffsets({ start: 0, end: "quoted".length });
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Dead",
          bubbles: true,
          cancelable: true,
        }),
      );
      composerEditor.dispatchEvent(
        new InputEvent("beforeinput", {
          data: "'",
          inputType: "insertCompositionText",
          bubbles: true,
          cancelable: true,
        }),
      );
      const resolvedInputEvent = new InputEvent("beforeinput", {
        data: "'",
        inputType: "insertText",
        bubbles: true,
        cancelable: true,
      });
      composerEditor.dispatchEvent(resolvedInputEvent);
      expect(resolvedInputEvent.defaultPrevented).toBe(true);
      await waitForComposerText("'quoted'");
      await pressComposerUndo();
      await waitForComposerText("quoted");
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows a pending schedule request on a hosted phone paired with a computer", async ({
    onTestFinished,
  }) => {
    vi.stubEnv("VITE_HTTP_URL", "");
    vi.stubEnv("VITE_WS_URL", "");
    vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "nightly");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    // The harness server is the phone's saved computer, with no server at the page origin.
    resetPrimaryEnvironmentDescriptorForTests();
    writeBrowserSavedEnvironmentRegistry([
      {
        environmentId: LOCAL_ENVIRONMENT_ID,
        label: "Paired computer",
        httpBaseUrl: "https://paired.example.test/",
        wsBaseUrl: "wss://paired.example.test/",
        createdAt: NOW_ISO,
        lastConnectedAt: null,
      },
    ]);
    writeBrowserSavedEnvironmentSecret(LOCAL_ENVIRONMENT_ID, "example-token-1");
    onTestFinished(() => writeBrowserSavedEnvironmentRegistry([]));

    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-schedule" as MessageId,
        targetText: "Remind me tomorrow",
      }),
      configureFixture(server) {
        withPrimaryCapabilities(server, { scheduledTasks: true });
        server.scheduledTasks = {
          tasks: [],
          timeZone: "UTC",
          requests: [
            {
              requestId: "request-1",
              threadId: THREAD_ID,
              action: "create",
              taskId: null,
              name: "Tomorrow's reminder",
              details: ["Once, tomorrow"],
              createdAt: NOW_ISO,
            },
          ],
        };
      },
    });
    onTestFinished(mounted.cleanup);

    expect(mounted.router.state.matches[0]?.context.authGateState?.status).toBe("hosted-static");
    const heading = page.getByTestId("schedule-request-panel-heading");
    await expect.element(heading, { timeout: 5_000 }).toBeVisible();
    expect(readEnvironmentConnection(LOCAL_ENVIRONMENT_ID)?.kind).toBe("saved");
    await expect
      .element(heading)
      .toHaveTextContent(`The agent wants to schedule "Tomorrow's reminder"`);
  });

  it("surrounds text after a mention using the correct expanded offsets", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "hi @package.json there");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-surround-after-mention" as MessageId,
        targetText: "surround after mention",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain("package.json");
        },
        { timeout: 8_000, interval: 16 },
      );
      await waitForComposerText("hi @package.json there");
      await setComposerSelectionByTextOffsets({
        start: "hi package.json ".length,
        end: "hi package.json there".length,
      });
      await pressComposerKey("(");
      await waitForComposerText("hi @package.json (there)");
    } finally {
      await mounted.cleanup();
    }
  });

  it("types the @ for a project file at the caret, after a file chip", async () => {
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "hi @package.json there");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-project-file-after-mention" as MessageId,
        targetText: "project file after mention",
      }),
    });

    try {
      await waitForComposerText("hi @package.json there");
      // The caret after "there": the chip counts as one character on screen.
      await setComposerSelectionByTextOffsets({
        start: "hi package.json there".length,
        end: "hi package.json there".length,
      });
      await page.getByRole("button", { name: "Add to message" }).click();
      await page.getByRole("menuitem", { name: /Project file/ }).click();
      await waitForComposerText("hi @package.json there @");
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps removed terminal context pills removed when a new one is added", async () => {
    const removedLabel = "Terminal 1 lines 1-2";
    const addedLabel = "Terminal 2 lines 9-10";
    useComposerDraftStore.getState().addTerminalContext(
      THREAD_REF,
      createTerminalContext({
        id: "ctx-removed",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "bun i\nno changes",
      }),
    );

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-terminal-pill-backspace" as MessageId,
        targetText: "terminal pill backspace target",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      const removeButton = await waitForElement(
        () =>
          document.querySelector<HTMLButtonElement>(`button[aria-label="Remove ${removedLabel}"]`),
        "Unable to find terminal context remove button.",
      );
      removeButton.click();

      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]).toBeUndefined();
          expect(document.body.textContent).not.toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      useComposerDraftStore.getState().addTerminalContext(
        THREAD_REF,
        createTerminalContext({
          id: "ctx-added",
          terminalLabel: "Terminal 2",
          lineStart: 9,
          lineEnd: 10,
          text: "git status\nOn branch main",
        }),
      );

      await vi.waitFor(
        () => {
          const draft = useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY];
          expect(draft?.terminalContexts.map((context) => context.id)).toEqual(["ctx-added"]);
          expect(document.body.textContent).toContain(addedLabel);
          expect(document.body.textContent).not.toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("removes terminal context attachments when their terminal is killed", async () => {
    const terminalId = "terminal-killed-context";
    const removedLabel = "Terminal 1 line 7";
    useTerminalStateStore.setState({
      terminalStateByThreadKey: {
        [THREAD_KEY]: {
          terminalOpen: true,
          terminalHeight: 280,
          terminalIds: [terminalId],
          runningTerminalIds: [],
          activeTerminalId: terminalId,
          terminalGroups: [{ id: "group-terminal-killed-context", terminalIds: [terminalId] }],
          activeTerminalGroupId: "group-terminal-killed-context",
        },
      },
    });
    useComposerDraftStore.getState().addTerminalContext(THREAD_REF, {
      ...createTerminalContext({
        id: "ctx-terminal-killed",
        terminalLabel: "Terminal 1",
        lineStart: 7,
        lineEnd: 7,
        text: "received",
      }),
      terminalId,
    });

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-terminal-kill-context" as MessageId,
        targetText: "terminal kill context target",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      const killTerminalButton = await waitForElement(
        () =>
          Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
            button.getAttribute("aria-label")?.startsWith("Kill Terminal"),
          ) ?? null,
        "Unable to find terminal kill button.",
      );
      killTerminalButton.click();

      await vi.waitFor(
        () => {
          expect(useComposerDraftStore.getState().draftsByThreadKey[THREAD_KEY]).toBeUndefined();
          expect(document.body.textContent).not.toContain(removedLabel);
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("warns when sending text while omitting expired terminal pills", async () => {
    const expiredLabel = "Terminal 1 line 4";
    useComposerDraftStore.getState().addTerminalContext(
      THREAD_REF,
      createTerminalContext({
        id: "ctx-expired-send-warning",
        terminalLabel: "Terminal 1",
        lineStart: 4,
        lineEnd: 4,
        text: "",
      }),
    );
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "yoowaddup");

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-expired-pill-warning" as MessageId,
        targetText: "expired pill warning target",
      }),
    });

    try {
      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(expiredLabel);
        },
        { timeout: 8_000, interval: 16 },
      );

      const sendButton = await waitForSendButton();
      expect(sendButton.disabled).toBe(false);
      sendButton.click();

      await vi.waitFor(
        () => {
          expect(document.body.textContent).toContain(
            "Expired terminal context omitted from message",
          );
          expect(document.body.textContent).not.toContain(expiredLabel);
          expect(document.body.textContent).toContain("yoowaddup");
        },
        { timeout: 8_000, interval: 16 },
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("shows a pointer cursor and dispatches one interrupt for repeated stop clicks", async () => {
    const activeTurnId = "turn-stop-button" as TurnId;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-stop-button-cursor" as MessageId,
        targetText: "stop button cursor target",
        sessionStatus: "running",
        sessionActiveTurnId: activeTurnId,
      }),
    });

    try {
      const stopButton = await waitForElement(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop generation"]'),
        "Unable to find stop generation button.",
      );

      expect(getComputedStyle(stopButton).cursor).toBe("pointer");
      stopButton.click();
      stopButton.click();

      await vi.waitFor(() => {
        const interruptRequests = wsRequests.filter(
          (request) =>
            request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
            request.type === "thread.turn.interrupt",
        );
        expect(interruptRequests).toHaveLength(1);
        expect(interruptRequests[0]).toMatchObject({
          threadId: THREAD_ID,
          turnId: activeTurnId,
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("offers a suggestion retry only while the Antigravity composer is empty", async () => {
    const base = createSnapshotWithPromptSuggestion("unused");
    const instanceId = ProviderInstanceId.make("antigravity");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: base.threads.map((thread) =>
          thread.id === THREAD_ID
            ? {
                ...thread,
                modelSelection: { instanceId, model: "gemini-4-neon" },
                activities: [],
              }
            : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        withPrimaryCapabilities(nextFixture, { suggestionRetry: true });
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            ...nextFixture.serverConfig.providers,
            {
              ...CLAUDE_TEST_PROVIDER,
              driver: ProviderDriverKind.make("antigravity"),
              instanceId,
            },
          ],
        };
      },
    });
    try {
      const subscriptions = () =>
        [...rpcHarness.activeStreams].filter(
          (request) => request._tag === WS_METHODS.presenceSuggestionRetry,
        );
      const expected = {
        _tag: WS_METHODS.presenceSuggestionRetry,
        threadId: THREAD_ID,
        turnId: "turn-prompt-suggestion",
      };
      await waitForComposerEditor();
      await vi.waitFor(() => expect(subscriptions()).toEqual([expected]));
      await page.getByTestId("composer-editor").fill("private draft");
      await waitForComposerText("private draft");
      await vi.waitFor(() => expect(subscriptions()).toHaveLength(0));
      useComposerDraftStore.getState().setPrompt(THREAD_REF, "");
      await vi.waitFor(() => expect(subscriptions()).toEqual([expected]));
    } finally {
      await mounted.cleanup();
    }
  });

  // Mount a Claude thread that ended with a prompt suggestion and wait for
  // the composer to show it in place of the hint.
  const mountPromptSuggestion = async (suggestion: string) => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithPromptSuggestion(suggestion),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [...nextFixture.serverConfig.providers, CLAUDE_TEST_PROVIDER],
        };
      },
    });
    const text = await waitForElement(
      () => {
        const found = document.querySelector<HTMLElement>('[data-prompt-suggestion-text="true"]');
        return found?.textContent === suggestion ? found : null;
      },
      () =>
        `The composer never showed the suggestion "${suggestion}"; it shows "${
          document.querySelector('[data-prompt-suggestion-text="true"]')?.textContent ?? ""
        }".`,
    );
    const composerEditor = await waitForComposerEditor();
    return { mounted, text, composerEditor };
  };

  const waitForSuggestionGone = (message: string) =>
    waitForElement(
      () =>
        document.querySelector(
          '[data-prompt-suggestion-text="true"], [data-prompt-suggestion-remainder="true"]',
        )
          ? null
          : document.body,
      message,
    );

  it("shows the agent's suggestion inside the composer in place of the hint", async () => {
    const suggestion = "Commit this and open the PR";
    const { mounted, text, composerEditor } = await mountPromptSuggestion(suggestion);
    try {
      // Inside the message box, over the editor, not floating above it.
      const editorRect = composerEditor.getBoundingClientRect();
      const textRect = text.getBoundingClientRect();
      expect(textRect.top).toBeGreaterThanOrEqual(editorRect.top - 1);
      expect(textRect.bottom).toBeLessThanOrEqual(editorRect.bottom + 1);
      expect(composerEditor.getAttribute("aria-placeholder")).toBe(
        `Suggested: ${suggestion}. Press Tab to use it.`,
      );
      // The usual hint gives way; its "@ / $" help moves under the suggestion.
      const composerForm = document.querySelector('[data-chat-composer-form="true"]');
      expect(composerForm?.textContent).not.toContain("Ask anything");
      expect(document.querySelector('[data-prompt-suggestion="true"]')?.textContent).toContain(
        "/ commands",
      );

      // Clicking its Tab key takes it too.
      document.querySelector<HTMLElement>('[data-prompt-suggestion-accept="true"]')?.click();
      await waitForElement(
        () => (composerEditor.textContent?.trim() === suggestion ? composerEditor : null),
        () =>
          `Clicking the Tab key never moved the suggestion into the composer; it holds "${
            composerEditor.textContent ?? ""
          }".`,
      );
      await waitForSuggestionGone("The suggestion stayed drawn over the text it filled in.");
    } finally {
      await mounted.cleanup();
    }
  });

  it("accepts the prompt suggestion with Tab from the focused composer", async () => {
    const suggestion = "Commit this and open the PR";
    const { mounted, composerEditor } = await mountPromptSuggestion(suggestion);
    try {
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );

      await waitForElement(
        () => (composerEditor.textContent?.trim() === suggestion ? composerEditor : null),
        () =>
          `Tab never moved the suggestion into the composer; it holds "${
            composerEditor.textContent ?? ""
          }".`,
      );
      await waitForSuggestionGone("The suggestion stayed drawn over the text Tab filled in.");
      // Focus stays in the composer instead of tabbing out to the toolbar.
      expect(document.activeElement).toBe(composerEditor);
    } finally {
      await mounted.cleanup();
    }
  });

  it("accepts the prompt suggestion and prefix completion with Right Arrow without interfering with caret movement or modifiers", async () => {
    const suggestion = "Commit this and open the PR";
    const { mounted, composerEditor } = await mountPromptSuggestion(suggestion);
    try {
      // Modifier chords on Right Arrow do not accept.
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      await waitForLayout();
      expect(composerEditor.textContent?.trim()).toBe("");

      // Plain Right Arrow in an empty box accepts the full suggestion.
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
      await waitForElement(
        () => (composerEditor.textContent?.trim() === suggestion ? composerEditor : null),
        () =>
          `Right Arrow never moved the suggestion into the composer; it holds "${
            composerEditor.textContent ?? ""
          }".`,
      );
      await waitForSuggestionGone(
        "The suggestion stayed drawn over the text Right Arrow filled in.",
      );

      // With typed text matching the start of the suggestion, moving the caret
      // left hides completion so Right Arrow moves the caret instead of accepting.
      await page.getByTestId("composer-editor").fill("commit this");
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-prompt-suggestion-remainder="true"]'),
        "Typing the suggestion's first words dropped the rest of it.",
      );
      await userEvent.keyboard("{ArrowLeft}");
      await waitForSuggestionGone("Moving the caret back left the completion visible.");
      await userEvent.keyboard("{ArrowRight}");
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-prompt-suggestion-remainder="true"]'),
        "Moving the caret back to the end did not restore the completion.",
      );
      expect(composerEditor.textContent?.trim()).toBe("commit this");

      // Once at the end with completion visible, plain Right Arrow finishes it.
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
      await waitForElement(
        () =>
          composerEditor.textContent?.trim() === "commit this and open the PR"
            ? composerEditor
            : null,
        () =>
          `Right Arrow never finished the suggestion; the composer holds "${
            composerEditor.textContent ?? ""
          }".`,
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps words selected after Tab when Tab's own focus lands a frame late", async () => {
    const suggestion = "Commit this and open the PR";
    const { mounted, composerEditor } = await mountPromptSuggestion(suggestion);
    // A busy tab draws its next frame late: what Tab put off until then
    // runs after the user's next keys.
    const realRequestAnimationFrame = window.requestAnimationFrame;
    const heldFrames: FrameRequestCallback[] = [];
    try {
      await page.getByTestId("composer-editor").fill("commit this");
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-prompt-suggestion-remainder="true"]'),
        "Typing the suggestion's first words dropped the rest of it.",
      );
      window.requestAnimationFrame = (callback) => {
        heldFrames.push(callback);
        return heldFrames.length;
      };
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );
      await waitForElement(
        () =>
          composerEditor.textContent?.trim() === "commit this and open the PR"
            ? composerEditor
            : null,
        "Tab never finished the suggestion.",
      );
      await page.getByTestId("composer-editor").fill("commit this");
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-prompt-suggestion-remainder="true"]'),
        "The rest did not come back after retyping the suggestion's first words.",
      );
      await userEvent.keyboard("{Shift>}{ArrowLeft}{ArrowLeft}{/Shift}");
      window.requestAnimationFrame = realRequestAnimationFrame;
      for (const callback of heldFrames.splice(0)) callback(performance.now());
      await nextFrames(3);
      await waitForSuggestionGone("The rest stayed after the cursor while words were selected.");
      expect(window.getSelection()?.toString()).toBe("is");
    } finally {
      window.requestAnimationFrame = realRequestAnimationFrame;
      await mounted.cleanup();
    }
  });

  it("offers no rest once the typed words make the composer scroll", async () => {
    const suggestion = `${"Check the next module and note anything odd. ".repeat(24)}Then stop.`;
    const { mounted, composerEditor } = await mountPromptSuggestion(suggestion.trim());
    try {
      const typed = suggestion.slice(0, suggestion.length - "Then stop.".length - 1);
      await page.getByTestId("composer-editor").fill(typed);
      await waitForElement(
        () =>
          composerEditor.scrollHeight > composerEditor.clientHeight + 1 ? composerEditor : null,
        "The typed words never made the composer scroll.",
      );
      // The overlay does not follow the editor's scroll, so the rest would sit
      // off screen; it is not offered, and Tab adds nothing unseen.
      await waitForSuggestionGone("The rest stayed after the composer started scrolling.");
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
      );
      await waitForLayout();
      expect(composerEditor.textContent?.endsWith("Then stop.")).toBe(false);
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps showing the addressed room agent's suggestion after another agent answers a child report", async () => {
    const astraId = "4d3c2b1a-9f8e-4d7c-8b6a-5f4e3d2c1b0a" as ThreadParticipantId;
    const ownTurnId = "turn-prompt-suggestion" as TurnId;
    const astraTurnId = "turn-astra-child-report" as TurnId;
    const base = createSnapshotWithPromptSuggestion("Open a PR for this branch");
    // Pin the composer to the thread's own agent while Astra holds the latest turn.
    useRoomRecipientStore.getState().choose(THREAD_REF, null);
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
                    id: astraId,
                    handle: "GPT-6.3-Astra",
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-5.3-codex",
                    },
                    joinedAt: NOW_ISO,
                    leftAt: null,
                  },
                ],
                messages: [
                  ...thread.messages,
                  {
                    id: MessageId.make("msg-own-reply"),
                    role: "assistant" as const,
                    text: "The changes are uncommitted. Let me know if you want a PR opened.",
                    turnId: ownTurnId,
                    streaming: false,
                    createdAt: "2026-02-23T00:00:10.000Z",
                    updatedAt: "2026-02-23T00:00:10.000Z",
                  },
                  {
                    id: MessageId.make("msg-child-report"),
                    role: "user" as const,
                    text: "Windows verification passed.",
                    participantId: astraId,
                    fromThread: {
                      threadId: "thread-child-windows" as ThreadId,
                      requestId: ChildRequestId.make("req-child-windows"),
                      kind: "report" as const,
                    },
                    turnId: null,
                    streaming: false,
                    createdAt: "2026-02-23T00:01:00.000Z",
                    updatedAt: "2026-02-23T00:01:00.000Z",
                  },
                  {
                    id: MessageId.make("msg-astra-reply"),
                    role: "assistant" as const,
                    text: "Final Windows verification passed.",
                    participantId: astraId,
                    turnId: astraTurnId,
                    streaming: false,
                    createdAt: "2026-02-23T00:01:03.000Z",
                    updatedAt: "2026-02-23T00:01:03.000Z",
                  },
                ],
                latestTurn: {
                  turnId: astraTurnId,
                  state: "completed" as const,
                  requestedAt: "2026-02-23T00:01:00.000Z",
                  startedAt: "2026-02-23T00:01:01.000Z",
                  completedAt: "2026-02-23T00:01:03.000Z",
                  assistantMessageId: MessageId.make("msg-astra-reply"),
                },
                session: {
                  ...thread.session!,
                  participantId: astraId,
                  providerName: "codex",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  status: "ready" as const,
                  activeTurnId: null,
                  updatedAt: "2026-02-23T00:01:03.000Z",
                },
                activities: [
                  ...thread.activities,
                  {
                    id: EventId.make("activity-astra-suggestion"),
                    tone: "info" as const,
                    kind: "prompt-suggestion.updated",
                    summary: "Prompt suggestion updated",
                    payload: { suggestion: "Run the Windows smoke suite", provider: "codex" },
                    turnId: astraTurnId,
                    participantId: astraId,
                    createdAt: "2026-02-23T00:01:04.000Z",
                  },
                ],
              }
            : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [...nextFixture.serverConfig.providers, CLAUDE_TEST_PROVIDER],
        };
      },
    });

    try {
      const suggestionText = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-prompt-suggestion-text="true"]'),
        "Unable to find the addressed room agent's fallback prompt suggestion.",
      );
      expect(suggestionText.textContent).toBe("Open a PR for this branch");

      // Escape dismisses the fallback turn's suggestion specifically.
      const composerEditor = await waitForComposerEditor();
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await waitForElement(
        () => (document.querySelector('[data-prompt-suggestion="true"]') ? null : document.body),
        "Pressing Escape did not dismiss the fallback prompt suggestion.",
      );

      // Switching to Astra still shows Astra's own suggestion on the latest turn.
      useRoomRecipientStore.getState().choose(THREAD_REF, astraId);
      const astraSuggestion = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-prompt-suggestion-text="true"]'),
        "Unable to find Astra's prompt suggestion after switching recipients.",
      );
      expect(astraSuggestion.textContent).toBe("Run the Windows smoke suite");

      // Dismissing Astra's suggestion and switching back must not resurrect Gemini's.
      composerEditor.focus();
      composerEditor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await waitForElement(
        () => (document.querySelector('[data-prompt-suggestion="true"]') ? null : document.body),
        "Pressing Escape did not dismiss Astra's prompt suggestion.",
      );
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await waitForLayout();
      expect(document.querySelector('[data-prompt-suggestion="true"]')).toBeNull();
    } finally {
      useRoomRecipientStore.getState().choose(THREAD_REF, null);
      await mounted.cleanup();
    }
  });

  it("inserts /compact from the active fx session", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-fx" as MessageId,
      targetText: "fx commands",
    });
    const instanceId = ProviderInstanceId.make("fx");
    const model = "gemini-4-hydrogen";
    const mounted = await mountChatView({
      viewport: PHONE_VIEWPORT,
      snapshot: {
        ...snapshot,
        threads: snapshot.threads.map((thread) => ({
          ...thread,
          modelSelection: { instanceId, model },
          session: thread.session && { ...thread.session, providerName: "fx" },
        })),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          providers: [
            ...nextFixture.serverConfig.providers,
            {
              ...CLAUDE_TEST_PROVIDER,
              driver: ProviderDriverKind.make("fx"),
              instanceId,
              version: "0.0.20",
              models: [
                {
                  slug: model,
                  name: model,
                  isCustom: false,
                  capabilities: createModelCapabilities({ optionDescriptors: [] }),
                },
              ],
              sessionCommands: [
                {
                  sessions: [THREAD_ID],
                  commands: [
                    { name: "compact", description: "Summarize context into a fresh window" },
                  ],
                },
              ],
            },
          ],
        };
      },
    });
    try {
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("/comp");
      const item = await waitForComposerMenuItem("provider-slash-command:fx:compact");
      await item.click();
      await waitForComposerText("/compact ");
    } finally {
      await mounted.cleanup();
    }
  });

  it("opens the model picker when selecting /model", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-model-command-target" as MessageId,
        targetText: "model command thread",
      }),
    });

    try {
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("/mod");

      const menuItem = await waitForComposerMenuItem("slash:model");
      await menuItem.click();

      await vi.waitFor(() => {
        expect(document.querySelector(".model-picker-list")).not.toBeNull();
        expect(findComposerProviderModelPicker()?.textContent).not.toContain("/model");
      });

      await nextFrames(2);

      await vi.waitFor(() => {
        const searchInput = document.querySelector<HTMLInputElement>(
          'input[placeholder="Search models..."]',
        );
        expect(searchInput).not.toBeNull();
        expect(document.activeElement).toBe(searchInput);
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("closes /theme from its ✕, and New theme starts a request with ideas to finish it", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-theme-command-target" as MessageId,
        targetText: "theme command thread",
      }),
    });
    const editorText = () => page.getByTestId("composer-editor").element().textContent ?? "";

    try {
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("/them");
      await (await waitForComposerMenuItem("slash:theme")).click();
      const picker = page.getByRole("listbox", { name: "Themes" });
      await expect.element(picker).toBeVisible();
      // Preview the next theme with the arrows, then Enter on the ✕: it
      // closes and puts the old theme back, never keeps the preview.
      const committedBefore = readThemeState().committed;
      await vi.waitFor(() => expect(document.activeElement).toBe(picker.element()));
      await userEvent.keyboard("{ArrowRight}");
      await vi.waitFor(() => expect(readThemeState().trial).not.toBeNull());
      page.getByRole("button", { name: "Close themes" }).element().focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(picker).not.toBeInTheDocument();
      expect(readThemeState().trial).toBeNull();
      expect(readThemeState().committed).toEqual(committedBefore);

      await page.getByTestId("composer-editor").fill("/them");
      await (await waitForComposerMenuItem("slash:theme")).click();
      await page.getByRole("button", { name: "New theme", exact: true }).click();
      // The sentence lands in the message box (and stays), with how it works above it.
      await vi.waitFor(() =>
        expect(editorText()).toContain("Make me a Threadlines theme that feels like"),
      );
      await expect
        .element(page.getByText("Finish the sentence below and send it.", { exact: false }))
        .toBeVisible();
      await page.getByRole("button", { name: "a rainy night in Tokyo" }).click();
      await vi.waitFor(() => expect(editorText()).toContain("feels like a rainy night in Tokyo."));
    } finally {
      await mounted.cleanup();
    }
  });

  it("keeps a /theme preview with Keep, and sets the Glass there without moving the preview", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-theme-keep-target" as MessageId,
        targetText: "theme keep thread",
      }),
    });

    try {
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("/them");
      await (await waitForComposerMenuItem("slash:theme")).click();
      const picker = page.getByRole("listbox", { name: "Themes" });
      await vi.waitFor(() => expect(document.activeElement).toBe(picker.element()));
      // Nothing previewed yet: nothing to keep.
      expect(page.getByRole("button", { name: "Keep" }).query()).toBeNull();
      // System, Light, Dark, then the first starter with art.
      await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
      await vi.waitFor(() => expect(readThemeState().active.manifest?.backdrop).toBeTruthy());
      const previewed = readThemeState().trial?.choice;
      expect(previewed).toBeTruthy();

      // The Glass slider takes its own arrow keys: the glass moves, the preview stays.
      const glass = page.getByRole("slider", { name: "Glass" });
      await expect.element(glass).toBeVisible();
      expect(glass.element().getAttribute("aria-valuetext")).toBe("The theme's own");
      (glass.element() as HTMLElement).focus();
      await userEvent.keyboard("{ArrowRight}");
      await vi.waitFor(() => expect(glass.element().getAttribute("aria-valuenow")).toBe("55"));
      expect(readThemeState().trial?.choice).toEqual(previewed);

      await page.getByRole("button", { name: "Keep" }).click();
      await expect.element(picker).not.toBeInTheDocument();
      await vi.waitFor(() => expect(readThemeState().committed).toEqual(previewed));
      expect(readThemeState().trial).toBeNull();

      // Saved: the picker opens on the same glass.
      await page.getByTestId("composer-editor").fill("/them");
      await (await waitForComposerMenuItem("slash:theme")).click();
      // The strip takes focus once it settles; only then is the slider's key its own.
      await vi.waitFor(() => expect(document.activeElement).toBe(picker.element()));
      await expect
        .element(page.getByRole("slider", { name: "Glass" }))
        .toHaveAttribute("aria-valuenow", "55");
      (page.getByRole("slider", { name: "Glass" }).element() as HTMLElement).focus();
      await userEvent.keyboard("{ArrowLeft}");
      await expect
        .element(page.getByRole("slider", { name: "Glass" }))
        .toHaveAttribute("aria-valuenow", "50");
    } finally {
      chooseTheme({ kind: "builtin", id: "system" });
      await mounted.cleanup();
    }
  });

  it("toggles the model picker and shows jump keys immediately from the shortcut", async () => {
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "msg-user-model-picker-shortcut-target" as MessageId,
      targetText: "model picker shortcut thread",
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...snapshot,
        projects: snapshot.projects.map((project) =>
          project.id === PROJECT_ID
            ? Object.assign({}, project, {
                defaultModelSelection: {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
              })
            : project,
        ),
        threads: snapshot.threads.map((thread) =>
          thread.id === THREAD_ID
            ? Object.assign({}, thread, {
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              })
            : thread,
        ),
      },
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "modelPicker.toggle",
              shortcut: {
                key: "m",
                metaKey: false,
                ctrlKey: true,
                shiftKey: true,
                altKey: false,
                modKey: false,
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
                metaKey: false,
                ctrlKey: true,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
            },
            {
              command: "modelPicker.jump.1",
              shortcut: {
                key: "1",
                metaKey: false,
                ctrlKey: true,
                shiftKey: false,
                altKey: false,
                modKey: false,
              },
              whenAst: { type: "identifier", name: "modelPickerOpen" },
            },
          ],
          providers: [
            {
              ...nextFixture.serverConfig.providers[0]!,
              models: [
                {
                  slug: "gpt-5.1-codex-max",
                  name: "GPT-5.1 Codex Max",
                  isCustom: false,
                  capabilities: createModelCapabilities({
                    optionDescriptors: [
                      { id: "fastMode", label: "Fast Mode", type: "boolean" as const },
                    ],
                  }),
                },
                {
                  slug: "gpt-5.3-codex",
                  name: "GPT-5.3 Codex",
                  isCustom: false,
                  capabilities: createModelCapabilities({
                    optionDescriptors: [
                      { id: "fastMode", label: "Fast Mode", type: "boolean" as const },
                    ],
                  }),
                },
                {
                  slug: "gpt-5.4",
                  name: "GPT-5.4",
                  isCustom: false,
                  capabilities: createModelCapabilities({
                    optionDescriptors: [
                      { id: "fastMode", label: "Fast Mode", type: "boolean" as const },
                    ],
                  }),
                },
              ],
            },
          ],
        };
      },
    });

    try {
      await waitForServerConfigToApply();
      await waitForComposerEditor();

      const initialPath = mounted.router.state.location.pathname;
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "m",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      await vi.waitFor(() => {
        expect(document.querySelector(".model-picker-list")).not.toBeNull();
      });

      const jumpLabel = isMacPlatform(navigator.platform) ? "⌃1" : "Ctrl+1";
      await vi.waitFor(() => {
        expect(
          Array.from(
            document.querySelectorAll<HTMLElement>('.model-picker-list [data-slot="kbd"]'),
          ).some((element) => element.textContent?.trim() === jumpLabel),
        ).toBe(true);
      });
      expect(mounted.router.state.location.pathname).toBe(initialPath);

      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "m",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );

      await vi.waitFor(() => {
        expect(document.querySelector(".model-picker-list")).toBeNull();
      });
    } finally {
      releaseModShortcut("Control");
      await mounted.cleanup();
    }
  });

  it("offers enabled Codex plugins in the mention menu", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-plugin" as MessageId,
        targetText: "Find changes",
      }),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.serverGetProviderExtensions
          ? {
              cwd: "/repo/project",
              generatedAt: NOW_ISO,
              providers: [
                {
                  instanceId: ProviderInstanceId.make("codex"),
                  driver: ProviderDriverKind.make("codex"),
                  status: "ready",
                  plugins: [
                    {
                      id: "github@openai",
                      name: "github",
                      displayName: "GitHub",
                      enabled: true,
                      installed: true,
                      marketplaceName: "OpenAI",
                    },
                    { id: "gitlab@local", name: "gitlab", enabled: false, installed: true },
                    { id: "git@store", name: "git", enabled: true, installed: false },
                  ],
                  skills: [],
                  marketplaces: [],
                  mcpServers: [],
                  apps: [],
                },
              ],
              instructionFiles: [],
            }
          : undefined,
    });
    try {
      await waitForComposerEditor();
      await page.getByTestId("composer-editor").fill("Check @git");
      const plugin = await waitForComposerMenuItem("plugin:github@openai");
      expect(plugin.textContent).toContain("GitHub");
      expect(document.querySelectorAll('[data-composer-item-id^="plugin:"]')).toHaveLength(1);
      plugin.click();
      await waitForComposerText('Check @"plugin://github@openai" ');
      await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Check GitHub");
      await (await waitForSendButton()).click();
      await vi.waitFor(() => {
        expect(wsRequests.find((request) => request.type === "thread.turn.start")).toMatchObject({
          message: { text: "Check [@github](plugin://github@openai)" },
        });
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("puts a drawing on a pasted picture in that picture's place", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-draw-on-picture" as MessageId,
        targetText: "draw on it",
      }),
    });
    const draftNow = () => useComposerDraftStore.getState().getComposerDraft(THREAD_REF);

    try {
      const input = await waitForElement(
        () =>
          document.querySelector<HTMLInputElement>('input[type="file"][multiple]:not([accept])'),
        "The attach-files picker did not render.",
      );
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 200;
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob!], "login.png", { type: "image/png" }));
      transfer.items.add(new File([blob!], "other.png", { type: "image/png" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));

      await page.getByRole("button", { name: "Preview login.png" }).click();
      await page.getByRole("button", { name: "Draw on this picture" }).click();
      await page.getByLabelText("Drawing area").click();
      await page.getByLabelText("Note for the agent").fill("move this up");
      await page.getByRole("button", { name: "Attach to chat" }).click();

      await vi.waitFor(() => {
        expect(draftNow()?.attachments.map((entry) => entry.name)).toEqual(["other.png"]);
        expect(draftNow()?.drawingContexts).toEqual([
          expect.objectContaining({ note: "move this up", url: "picture:login.png" }),
        ]);
      });
      await expect
        .element(page.getByRole("button", { name: "Draw on this picture" }))
        .not.toBeInTheDocument();
    } finally {
      await mounted.cleanup();
    }
  });

  it("still saves a file attached just before the user leaves the thread", async () => {
    // Reading a file into a data URL takes a moment; hold this one's read open.
    let releaseRead: () => void = () => {};
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const realArrayBuffer = File.prototype.arrayBuffer;
    const arrayBufferSpy = vi
      .spyOn(File.prototype, "arrayBuffer")
      .mockImplementation(async function (this: File) {
        if (this.name === "left-behind.txt") await readHeld;
        return realArrayBuffer.call(this);
      });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-left-behind" as MessageId,
        targetText: "left behind",
      }),
    });
    try {
      const input = await waitForElement(
        () =>
          document.querySelector<HTMLInputElement>('input[type="file"][multiple]:not([accept])'),
        "The attach-files picker did not render.",
      );
      const transfer = new DataTransfer();
      transfer.items.add(new File(["kept"], "left-behind.txt", { type: "text/plain" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await expect.element(page.getByTitle("left-behind.txt")).toBeInTheDocument();
    } finally {
      // Leaving the thread unmounts its composer while the file is still being read.
      await mounted.cleanup();
    }
    releaseRead();
    await vi.waitFor(
      () => {
        expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").toContain("left-behind.txt");
      },
      { timeout: 5_000, interval: 50 },
    );
    arrayBufferSpy.mockRestore();
  });

  it("edits a user prompt from a stopped stale turn while preserving attachments, skills and marks", async () => {
    const comment = "> Please also delete the old table.";
    const originalText = `Original prompt for branching.\n${comment}`;
    const sourceMessageId = "msg-user-edit-and-branch" as MessageId;
    const staleTurnId = "turn-stale-edit-and-branch" as TurnId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: sourceMessageId,
      targetText: originalText,
      targetAttachmentCount: 1,
    });
    const sourceMessage = baseSnapshot.threads[0]?.messages.find(
      (message) => message.id === sourceMessageId,
    );
    if (!sourceMessage) {
      throw new Error("Expected source message fixture.");
    }
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              latestTurn: {
                turnId: staleTurnId,
                state: "running",
                requestedAt: NOW_ISO,
                startedAt: NOW_ISO,
                completedAt: null,
                assistantMessageId: null,
              },
              messages: [
                {
                  ...sourceMessage,
                  pastedRanges: [
                    { start: originalText.indexOf(comment), end: originalText.length },
                  ],
                  skills: [
                    {
                      name: "review",
                      path: "/Users/test/.codex/skills/review/SKILL.md",
                    },
                  ],
                },
              ],
              session: thread.session
                ? {
                    ...thread.session,
                    status: "stopped",
                    activeTurnId: null,
                  }
                : null,
            }
          : thread,
      ),
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      resolveRpc: (body) => {
        if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return undefined;
        }
        if (body.type === "thread.fork") {
          const nextThreadId = body.threadId as ThreadId;
          fixture.snapshot = addThreadToSnapshot(fixture.snapshot, nextThreadId);
          queueMicrotask(() => sendShellThreadUpsert(nextThreadId));
        }
        return { sequence: fixture.snapshot.snapshotSequence + 1 };
      },
    });

    try {
      const sourceMessageRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-message-id="${sourceMessageId}"]`),
        () =>
          `Source message did not render. Rendered message ids: ${[
            ...document.querySelectorAll<HTMLElement>("[data-message-id]"),
          ]
            .map((element) => element.dataset.messageId)
            .join(", ")}`,
      );
      expect(sourceMessageRow.textContent).toContain("Original prompt for branching.");
      await page.elementLocator(sourceMessageRow).hover();
      const branchButton = await waitForElement(
        () =>
          sourceMessageRow.querySelector<HTMLButtonElement>(
            'button[aria-label="Branch from here"]',
          ),
        "Branch button did not render for the source message.",
      );
      await page.elementLocator(branchButton).click();
      await expect
        .element(page.getByText("Edit this prompt in a new thread?", { exact: true }))
        .toBeInTheDocument();

      const editTextarea = await waitForElement(
        () => document.querySelector<HTMLTextAreaElement>('[role="alertdialog"] textarea'),
        "Edit-and-branch prompt textarea did not render.",
      );
      await page.elementLocator(editTextarea).fill(`Edited prompt for the branch.\n${comment}`);
      await page.getByRole("button", { name: "Start branch" }).click();

      let forkRequest: NormalizedWsRpcRequestBody | undefined;
      await vi.waitFor(
        () => {
          forkRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.fork",
          );
          expect(forkRequest).toBeDefined();
        },
        { timeout: 8_000, interval: 16 },
      );

      expect(forkRequest).toMatchObject({
        type: "thread.fork",
        sourceThreadId: THREAD_ID,
        sourceMessageId,
        message: {
          role: "user",
          text: `Edited prompt for the branch.\n${comment}`,
          attachments: [
            {
              id: "attachment-1",
              name: "attachment-1.png",
              mimeType: "image/png",
            },
          ],
          skills: [
            {
              name: "review",
              path: "/Users/test/.codex/skills/review/SKILL.md",
            },
          ],
        },
      });

      expect(forkRequest?.pastedRanges).toEqual([
        { start: "Edited prompt for the branch.\n".length, end: expect.any(Number) },
      ]);

      const nextThreadId = forkRequest?.threadId as ThreadId;
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(nextThreadId),
        "Edit-and-branch should navigate to the new server thread.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  it("stashes and restores a large image via IndexedDB without base64 in localStorage, and updates the unsaved tooltip copy", async () => {
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-stash-idb" as MessageId,
        targetText: "stash test",
      }),
    });

    try {
      const input = await waitForElement(
        () =>
          document.querySelector<HTMLInputElement>('input[type="file"][multiple]:not([accept])'),
        "The attach-files picker did not render.",
      );
      const bigBytes = new Uint8Array(4_000_000);
      // PNG signature followed by payload so it's a valid large image attachment.
      bigBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
      const transfer = new DataTransfer();
      transfer.items.add(new File([bigBytes], "retina-hero.png", { type: "image/png" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));

      await vi.waitFor(() => {
        expect(
          useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.attachments,
        ).toHaveLength(1);
      });

      // Stash the image-only prompt via the "+" menu.
      await page.getByRole("button", { name: "Add to message" }).click();
      await page.getByRole("menuitem", { name: /Stash this prompt/ }).click();

      await vi.waitFor(() => {
        expect(usePromptStashStore.getState().entries).toHaveLength(1);
        expect(
          useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.attachments ?? [],
        ).toHaveLength(0);
      });

      const stashed = usePromptStashStore.getState().entries[0]!;
      expect(stashed.attachments).toHaveLength(1);
      expect(stashed.attachments[0]?.dataUrl).toBeUndefined();
      // localStorage stays tiny (metadata only, no base64).
      expect((localStorage.getItem(PROMPT_STASH_STORAGE_KEY) ?? "").length).toBeLessThan(2_000);
      const stashKey = stashAttachmentBlobKey(stashed.id, stashed.attachments[0]!.id);
      expect((await readAttachmentBlob(stashKey)).status).toBe("ok");

      // Restore it from the Stashed prompts submenu.
      await page.getByRole("button", { name: "Add to message" }).click();
      await page.getByRole("menuitem", { name: /Stashed prompts/ }).click();
      await page.getByRole("menuitem", { name: /1 attachment/ }).click();

      await vi.waitFor(() => {
        const restored = useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.attachments;
        expect(restored).toHaveLength(1);
        expect(restored?.[0]?.name).toBe("retina-hero.png");
        expect(restored?.[0]?.sizeBytes).toBe(4_000_000);
      });
      await vi.waitFor(async () => {
        expect((await readAttachmentBlob(stashKey)).status).toBe("not-found");
      });

      // Now simulate IndexedDB rejecting writes: warning icon tooltip says "on reload".
      setAttachmentBlobBackendForTest({
        put: async () => false,
        get: async () => ({ status: "error" }),
        deleteMany: async () => {},
        listMeta: async () => null,
      });
      const failedTransfer = new DataTransfer();
      failedTransfer.items.add(new File(["tiny"], "unsaved.txt", { type: "text/plain" }));
      input.files = failedTransfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));

      const warningIcon = await waitForElement(
        () =>
          document.querySelector<HTMLElement>('[aria-label="Draft attachment may not persist"]'),
        "Unsaved attachment warning icon did not render.",
      );
      await page.elementLocator(warningIcon).hover();
      await expect
        .element(
          page.getByText("Draft attachment could not be saved locally and may be lost on reload."),
        )
        .toBeVisible();
    } finally {
      setAttachmentBlobBackendForTest(null);
      usePromptStashStore.setState({ entries: [] });
      localStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
      await clearAttachmentBlobsForTest();
      await mounted.cleanup();
    }
  });

  it("sends nothing when a picture joins the draft after Send was pressed", async () => {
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
    const names = () =>
      useComposerDraftStore
        .getState()
        .getComposerDraft(THREAD_REF)
        ?.attachments.map(({ name }) => name);
    const sent = () =>
      wsRequests.filter(
        (request) =>
          request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
          request.type === "thread.turn.start",
      );
    // The draft's own picture is still loading, as right after a reload.
    const storage = createMemoryAttachmentBlobBackend();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    setAttachmentBlobBackendForTest(storage);
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "Look at this");
    useComposerDraftStore.getState().addAttachments(THREAD_REF, [picture("own")]);
    await saveComposerDraftAttachments(THREAD_REF);
    setAttachmentBlobBackendForTest({
      ...storage,
      get: async (key) => {
        await held;
        return storage.get(key);
      },
    });
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    await useComposerDraftStore.persist.rehydrate();
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-late-picture" as MessageId,
        targetText: "late picture",
      }),
    });

    try {
      await waitForServerConfigToApply();
      await pressComposerKey("Enter");
      // Dropped on the thread's row while the first one loads.
      useComposerDraftStore.getState().addAttachments(THREAD_REF, [picture("late")]);
      release();
      await expect.element(page.getByText("A file was just added to this draft")).toBeVisible();
      expect(sent()).toEqual([]);
      expect(names()).toEqual(["own.png", "late.png"]);

      await pressComposerKey("Enter");
      await vi.waitFor(() =>
        expect(sent()).toEqual([
          expect.objectContaining({
            message: expect.objectContaining({
              attachments: [
                expect.objectContaining({ name: "own.png" }),
                expect.objectContaining({ name: "late.png" }),
              ],
            }),
          }),
        ]),
      );
    } finally {
      release();
      setAttachmentBlobBackendForTest(null);
      await mounted.cleanup();
    }
  });

  it("saves a queued attachment when the user leaves before it reaches the draft", async () => {
    const otherId = "other-chat" as ThreadId;
    useComposerDraftStore.getState().setPrompt({ ...THREAD_REF, threadId: otherId }, "Other draft");
    const snapshot = createSnapshotForTargetUser({
      targetMessageId: "user-in-progress" as MessageId,
      targetText: "Keep working",
      sessionStatus: "running",
      sessionActiveTurnId: "turn-in-progress" as TurnId,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        {
          ...snapshot,
          threads: snapshot.threads.map((thread) => ({
            ...thread,
            queuedFollowUps: [
              {
                messageId: "queued-report" as MessageId,
                text: "Check the report",
                attachments: [
                  {
                    type: "file",
                    kind: "text",
                    id: "queued-file",
                    name: "report.txt",
                    mimeType: "text/plain",
                    sizeBytes: 5,
                  },
                ],
                runtimeMode: "full-access",
                interactionMode: "default",
                createdAt: NOW_ISO,
              },
            ],
          })),
        },
        otherId,
      ),
    });
    let arrive = () => {};
    const file = new Promise<Response>((resolve) => {
      arrive = () => resolve(new Response("March"));
    });
    const realFetch = window.fetch;
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation((input, init) =>
        String(input).endsWith("/attachments/queued-file") ? file : realFetch(input, init),
      );
    const draft = () => useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
    try {
      await page.getByLabelText("Edit queued message").click();
      await expect.poll(() => draft()?.prompt).toBe("Check the report");
      await mounted.router.navigate({ to: serverThreadPath(otherId) });
      await expect.element(page.getByTestId("composer-editor")).toHaveTextContent("Other draft");
      arrive();
      await expect.poll(() => draft()?.attachments[0]?.name).toBe("report.txt");
      await expect.poll(() => draft()?.persistedAttachments[0]?.name).toBe("report.txt");
    } finally {
      fetchSpy.mockRestore();
      await clearAttachmentBlobsForTest();
      await mounted.cleanup();
    }
  });

  it("keeps a picture dropped in the message box when the user leaves before it loads", async () => {
    const otherId = "thread-left-for" as ThreadId;
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-slow-picture" as MessageId,
          targetText: "slow picture",
        }),
        otherId,
      ),
    });
    let arrive = () => {};
    const slow = new Promise<Response>((resolve) => {
      arrive = () =>
        resolve(new Response(new Blob(["slow"], { type: "image/png" }), { status: 200 }));
    });
    const realFetch = window.fetch;
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockImplementation((input, init) =>
        input === "/slow-picture" ? slow : realFetch(input, init),
      );

    try {
      await waitForServerConfigToApply();
      const carried = new DataTransfer();
      const source = document.createElement("img");
      source.addEventListener("dragstart", (event) =>
        pictureDragProps({ src: "/slow-picture", name: "slow.png" }).onDragStart(
          event as unknown as React.DragEvent<HTMLImageElement>,
        ),
      );
      source.dispatchEvent(new DragEvent("dragstart", { dataTransfer: carried }));
      const editor = await waitForComposerEditor();
      editor.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: carried }),
      );
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledWith("/slow-picture"));
      await page.getByTestId(`thread-row-${otherId}`).click();
      await waitForURL(
        mounted.router,
        (path) => path === serverThreadPath(otherId),
        "The other thread should open.",
      );
      arrive();
      await vi.waitFor(() => {
        const stored = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}") as {
          state?: { draftsByThreadKey?: Record<string, { attachments: Array<{ name: string }> }> };
        };
        expect(
          stored.state?.draftsByThreadKey?.[THREAD_KEY]?.attachments.map(({ name }) => name),
        ).toEqual(["slow.png"]);
      });
    } finally {
      fetchSpy.mockRestore();
      await clearAttachmentBlobsForTest();
      await mounted.cleanup();
    }
  });

  it.each([
    { opened: "another chat", holds: "second chat" },
    { opened: "a new chat", holds: "" },
  ])("puts dictated words in the chat they were spoken in after $opened opens", async (next) => {
    const otherThreadId = "thread-dictation-other" as ThreadId;
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "first chat");
    useComposerDraftStore
      .getState()
      .setPrompt({ ...THREAD_REF, threadId: otherThreadId }, "second chat");
    await updateClientSettingsAndPersist({ dictationHoldToRecord: false });
    let answer = (_text: string) => {};
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-dictation" as MessageId,
          targetText: "dictation",
        }),
        otherThreadId,
      ),
      resolveRpc: (body) =>
        body._tag === WS_METHODS.dictationTranscribe
          ? new Promise((resolve) => {
              answer = (text) => resolve({ text });
            })
          : undefined,
    });
    const shown = () =>
      document.querySelector<HTMLElement>('[data-testid="composer-editor"]')?.textContent;

    try {
      await waitForComposerText("first chat");
      const model = { bytesDownloaded: 0, bytesTotal: 1, error: null };
      const speechReady: DictationStatus = {
        runtime: { ...model, supported: true, state: "ready" },
        models: [
          { ...model, id: "parakeet", state: "ready" },
          { ...model, id: "moonshine", state: "missing" },
        ],
        engine: "idle",
        loadedModel: null,
        modelsDir: "/models",
      };
      rpcHarness.emitStreamValue(WS_METHODS.dictationSubscribeStatus, speechReady);
      await page.getByRole("button", { name: "Dictate" }).click();
      await expect
        .element(page.getByRole("button", { name: "Stop recording" }), { timeout: 5_000 })
        .toBeVisible();
      microphone.hear?.(new Int16Array(16_000));

      if (next.holds) {
        await mounted.router.navigate({ to: serverThreadPath(otherThreadId) });
      } else {
        await page.getByTestId("new-thread-button").click();
      }
      await expect.poll(shown).toBe(next.holds);
      await vi.waitFor(() =>
        expect(wsRequests.some(({ _tag }) => _tag === WS_METHODS.dictationTranscribe)).toBe(true),
      );
      answer("and more");

      const firstDraft = () =>
        useComposerDraftStore.getState().getComposerDraft(THREAD_REF)?.prompt;
      await expect.poll(firstDraft).toBe("first chat and more");
      expect(shown()).toBe(next.holds);
    } finally {
      await mounted.cleanup();
    }
  });

  it("dictates into the note the mic or shortcut was used on, through one shared session", async () => {
    const otherThreadId = "thread-dictation-other" as ThreadId;
    useComposerDraftStore.getState().setPrompt(THREAD_REF, "typed");
    await updateClientSettingsAndPersist({ dictationHoldToRecord: false });
    let answer = (_text: string) => {};
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: addThreadToSnapshot(
        createSnapshotForTargetUser({
          targetMessageId: "msg-user-note-dictation" as MessageId,
          targetText: "dictation",
        }),
        otherThreadId,
      ),
      configureFixture: (nextFixture) => {
        nextFixture.serverConfig = {
          ...nextFixture.serverConfig,
          keybindings: [
            {
              command: "composer.dictate",
              shortcut: {
                key: "d",
                metaKey: false,
                ctrlKey: true,
                shiftKey: true,
                altKey: false,
                modKey: false,
              },
            },
          ],
        };
      },
      resolveRpc: (body) =>
        body._tag === WS_METHODS.dictationTranscribe
          ? new Promise((resolve) => {
              answer = (text) => resolve({ text });
            })
          : undefined,
    });
    const composerText = () =>
      document.querySelector<HTMLElement>('[data-testid="composer-editor"]')?.textContent;
    const transcriptions = () =>
      wsRequests.filter(({ _tag }) => _tag === WS_METHODS.dictationTranscribe).length;
    const note = () => document.querySelector<HTMLTextAreaElement>("form textarea[data-slot]");
    const noteForm = () => page.elementLocator(note()!.closest("form")!);
    const shortcut = async () => {
      const init = { key: "d", code: "KeyD", ctrlKey: true, shiftKey: true, bubbles: true };
      const target = document.activeElement ?? document.body;
      target.dispatchEvent(new KeyboardEvent("keydown", init));
      target.dispatchEvent(new KeyboardEvent("keyup", init));
      // A second press straight away would read as the same key still held.
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    const recording = () =>
      expect
        .element(page.getByRole("button", { name: "Stop recording" }), { timeout: 5_000 })
        .toBeVisible();

    try {
      await waitForComposerText("typed");
      const model = { bytesDownloaded: 0, bytesTotal: 1, error: null };
      rpcHarness.emitStreamValue(WS_METHODS.dictationSubscribeStatus, {
        runtime: { ...model, supported: true, state: "ready" },
        models: [
          { ...model, id: "parakeet", state: "ready" },
          { ...model, id: "moonshine", state: "missing" },
        ],
        engine: "idle",
        loadedModel: null,
        modelsDir: "/models",
      } satisfies DictationStatus);

      // A new note, opened by highlighting transcript text.
      const words = await waitForElement(
        () =>
          document.querySelector<HTMLElement>('[data-transcript-message-id="msg-assistant-21"]'),
        "The message text did not render.",
      );
      words.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      document.getSelection()!.selectAllChildren(words);
      window.dispatchEvent(new MouseEvent("mouseup"));
      await page.getByRole("button", { name: "Add note" }).click();
      await vi.waitFor(() => expect(note()).not.toBeNull());

      // Clicking the mic on an unfocused, still empty note focuses and records it.
      note()!.blur();
      await noteForm().getByRole("button", { name: "Dictate" }).click();
      await recording();
      expect(document.activeElement).toBe(note());
      await expect.element(page.getByRole("button", { name: "Dictate" })).toBeDisabled();
      microphone.hear?.(new Int16Array(16_000));

      // The first Escape ends only the dictation.
      await userEvent.keyboard("{Escape}");
      await expect.element(noteForm().getByRole("button", { name: "Dictate" })).toBeEnabled();
      expect(microphone.hear).toBeNull();
      expect(transcriptions()).toBe(0);

      // The shortcut follows the focused note; its words stay its own after focus moves.
      note()!.focus();
      await shortcut();
      await recording();
      microphone.hear?.(new Int16Array(16_000));
      await shortcut();
      await vi.waitFor(() => expect(transcriptions()).toBe(1));
      await expect.element(noteForm().getByRole("button", { name: "Add" })).toBeDisabled();
      // An empty note being dictated into survives a click elsewhere.
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      words.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      document.getSelection()!.removeAllRanges();
      window.dispatchEvent(new MouseEvent("mouseup"));
      await nextFrames(2);
      note()!.blur();
      answer("spoken note");
      await expect.poll(() => note()?.value).toBe("spoken note");
      expect(composerText()).toBe("typed");
      await expect.element(noteForm().getByRole("button", { name: "Add" })).toBeEnabled();

      // With the note open but not focused, the shortcut is still the composer's.
      note()!.blur();
      await shortcut();
      await recording();
      await expect.element(noteForm().getByRole("button", { name: "Dictate" })).toBeDisabled();
      microphone.hear?.(new Int16Array(16_000));
      await shortcut();
      await vi.waitFor(() => expect(transcriptions()).toBe(2));
      answer("for the composer");
      await expect.poll(composerText).toBe("typed for the composer");
      expect(note()?.value).toBe("spoken note");

      // A note attached to the message dictates too.
      await noteForm().getByRole("button", { name: "Add" }).click();
      const editNote = page.getByRole("button", { name: /^Edit note on highlighted/ });
      await editNote.click();
      await vi.waitFor(() => expect(note()).not.toBeNull());
      await noteForm().getByRole("button", { name: "Dictate" }).click();
      await recording();
      // Escape ends the dictation before it closes anything; Cancel closes and ends it.
      await userEvent.keyboard("{Escape}");
      await expect.element(noteForm().getByRole("button", { name: "Dictate" })).toBeEnabled();
      expect(note()?.value).toBe("spoken note");
      // The same with focus in the chat box: what was typed in the note stays too.
      await userEvent.fill(note()!, "spoken note, edited");
      await noteForm().getByRole("button", { name: "Dictate" }).click();
      await recording();
      document.querySelector<HTMLElement>('[data-testid="composer-editor"]')!.focus();
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(microphone.hear).toBeNull());
      await nextFrames(2);
      expect(note()?.value).toBe("spoken note, edited");
      await noteForm().getByRole("button", { name: "Dictate" }).click();
      await recording();
      await noteForm().getByRole("button", { name: "Cancel" }).click();
      await vi.waitFor(() => expect(note()).toBeNull());
      expect(microphone.hear).toBeNull();
      expect(transcriptions()).toBe(2);
      await editNote.click();
      await vi.waitFor(() => expect(note()).not.toBeNull());
      await noteForm().getByRole("button", { name: "Dictate" }).click();
      await recording();
      microphone.hear?.(new Int16Array(16_000));
      await noteForm().getByRole("button", { name: "Stop recording" }).click();
      await vi.waitFor(() => expect(transcriptions()).toBe(3));
      await expect.element(noteForm().getByRole("button", { name: "Save" })).toBeDisabled();

      // Leaving the chat drops the note's words rather than putting them anywhere else.
      await mounted.router.navigate({ to: serverThreadPath(otherThreadId) });
      await vi.waitFor(() => expect(note()).toBeNull());
      answer("too late");
      await expect.element(page.getByRole("button", { name: "Dictate" })).toBeEnabled();
      expect(composerText()).toBe("");
      const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_REF);
      expect(draft?.prompt).toBe("typed for the composer");
      expect(draft?.transcriptHighlightContexts.map((context) => context.note)).toEqual([
        "spoken note",
      ]);
    } finally {
      await mounted.cleanup();
    }
  });

  it("allows confirming a fork from an attachment-only user message with empty instruction", async () => {
    const sourceMessageId = "msg-user-att-fork-source" as MessageId;
    const baseSnapshot = createSnapshotForTargetUser({
      targetMessageId: sourceMessageId,
      targetText:
        "[User attached one or more files without additional text. Respond using the conversation context and the attached file(s).]",
    });
    const sourceMessage = baseSnapshot.threads[0]?.messages.find(
      (message) => message.id === sourceMessageId,
    );
    if (!sourceMessage) {
      throw new Error("Expected attachment-only source message fixture.");
    }
    const snapshot: OrchestrationReadModel = {
      ...baseSnapshot,
      threads: baseSnapshot.threads.map((thread) =>
        thread.id === THREAD_ID
          ? {
              ...thread,
              messages: [
                {
                  ...sourceMessage,
                  attachments: [
                    {
                      type: "image" as const,
                      id: "attachment-only-1",
                      name: "policy.png",
                      mimeType: "image/png",
                      sizeBytes: 2048,
                    },
                  ],
                },
              ],
              session: thread.session
                ? {
                    ...thread.session,
                    status: "stopped",
                    activeTurnId: null,
                  }
                : null,
            }
          : thread,
      ),
    };

    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot,
      resolveRpc: (body) => {
        if (body._tag !== ORCHESTRATION_WS_METHODS.dispatchCommand) {
          return undefined;
        }
        if (body.type === "thread.fork") {
          const nextThreadId = body.threadId as ThreadId;
          fixture.snapshot = addThreadToSnapshot(fixture.snapshot, nextThreadId);
          queueMicrotask(() => sendShellThreadUpsert(nextThreadId));
        }
        return { sequence: fixture.snapshot.snapshotSequence + 1 };
      },
    });

    try {
      const sourceMessageRow = await waitForElement(
        () => document.querySelector<HTMLElement>(`[data-message-id="${sourceMessageId}"]`),
        "Attachment-only source message did not render.",
      );
      await page.elementLocator(sourceMessageRow).hover();
      const branchButton = await waitForElement(
        () =>
          sourceMessageRow.querySelector<HTMLButtonElement>(
            'button[aria-label="Branch from here"]',
          ),
        "Branch button did not render for the attachment-only source message.",
      );
      await page.elementLocator(branchButton).click();
      await expect
        .element(page.getByText("Edit this prompt in a new thread?", { exact: true }))
        .toBeInTheDocument();
      await expect
        .element(page.getByText("No text in the source message.", { exact: true }))
        .toBeInTheDocument();

      const confirmButton = page.getByRole("button", { name: "Start branch" });
      await expect.element(confirmButton).toBeEnabled();
      await confirmButton.click();

      let forkRequest: NormalizedWsRpcRequestBody | undefined;
      await vi.waitFor(
        () => {
          forkRequest = wsRequests.find(
            (request) =>
              request._tag === ORCHESTRATION_WS_METHODS.dispatchCommand &&
              request.type === "thread.fork",
          );
          expect(forkRequest).toBeDefined();
        },
        { timeout: 8_000, interval: 16 },
      );

      expect(forkRequest).toMatchObject({
        type: "thread.fork",
        sourceThreadId: THREAD_ID,
        sourceMessageId,
        message: {
          role: "user",
          text: "",
          attachments: [
            {
              id: "attachment-only-1",
              name: "policy.png",
              mimeType: "image/png",
            },
          ],
        },
      });
    } finally {
      await mounted.cleanup();
    }
  });
});
