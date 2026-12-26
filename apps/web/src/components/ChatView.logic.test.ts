import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  OutsideAgentConnectionId,
  type OrchestrationThreadActivity,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  RuntimeTaskId,
} from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { type EnvironmentState, useStore } from "../store";
import { type ChatMessage, type Thread } from "../types";

import {
  createUpwardScrollDetector,
  buildRevertConfirmView,
  resolveRemoteBehindCount,
  resolveWorkingTreeChanges,
  MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  buildExpiredTerminalContextToastCopy,
  classifyModelSwitch,
  createLocalDispatchSnapshot,
  deriveLockedProvider,
  backgroundRunCommandsMatch,
  deriveComposerSendState,
  deriveDetectedBackgroundRunLabel,
  deriveFailedTurnRetryMessageId,
  deriveProviderBackgroundRuns,
  deriveThreadProviderBackgroundRuns,
  matchDetectedProviderRun,
  deriveProviderSendPreflight,
  deriveProviderAuthReconnectPrompt,
  desktopCapturedScreenshotToFile,
  filterUnresolvedProviderBackgroundRuns,
  hasServerAcknowledgedLocalDispatch,
  isRetryableThreadError,
  isScrollMetricsAtEnd,
  deriveTimelineScrolledFarFromEnd,
  TIMELINE_SCROLLED_FAR_FROM_END_PX,
  mergeLocalDraftThreadWithServerThread,
  threadHasPromotableServerActivity,
  reconcileSteeringHandoffStatuses,
  resolveQueuedFollowUpSendNowMode,
  reconcileMountedTerminalThreadIds,
  resolveSendEnvMode,
  shouldConfirmTerminalKill,
  shouldOfferFailedTurnRetry,
  shouldShowThreadErrorNotice,
  shouldRefreshThreadDetailAfterEventLoopStall,
  shouldWriteThreadErrorToCurrentServerThread,
  THREAD_DETAIL_STALL_REFRESH_COOLDOWN_MS,
  THREAD_DETAIL_STALL_REFRESH_THRESHOLD_MS,
  waitForStartedServerThread,
  resolveThreadBranchToRecord,
  deriveThreadTimelineEntries,
  deriveThreadWorkLogEntries,
  requestSetupTerminalReveal,
  settleSetupTerminalReveal,
  goalSavesModelPick,
  automaticSwitchForDraft,
  followAutomaticSwitches,
  settledSession,
} from "./ChatView.logic";
import { deriveWorkLogEntries } from "../session-logic";
import { commandOutputMessageId } from "@threadlines/shared/commandRuns";
import { buildTemporaryWorktreeBranchName } from "@threadlines/shared/git";
import { questionAnswerMessageId } from "@threadlines/shared/queuedFollowUps";
import { secretAnswerMessageId } from "@threadlines/shared/secretRequests";

const localEnvironmentId = EnvironmentId.make("environment-local");

describe("setup terminal reveal", () => {
  const at = (second: number) => `2026-10-25T10:00:${String(second).padStart(2, "0")}.000Z`;
  const activity = (kind: string, second: number, payload: unknown = {}) => ({
    kind,
    createdAt: at(second),
    payload,
  });

  const started = [
    activity("setup-script.requested", 1),
    activity("setup-script.started", 2, { terminalId: "setup-install", tracked: true }),
  ];

  it("brings the setup terminal forward once the script fails, whichever view asks", () => {
    requestSetupTerminalReveal("environment-local:thread-1", at(0));
    // The claim arrives with the thread and its first turn; then it runs in
    // the background.
    expect(settleSetupTerminalReveal("environment-local:thread-1", started.slice(0, 1))).toBeNull();
    expect(settleSetupTerminalReveal("environment-local:thread-1", started)).toBeNull();
    const failed = [
      ...started,
      activity("setup-script.failed", 9, { terminalId: "setup-install", exitCode: 1 }),
    ];
    expect(settleSetupTerminalReveal("environment-local:thread-1", failed)).toBe("setup-install");
    // Once only: a later view of the thread leaves the terminals alone.
    expect(settleSetupTerminalReveal("environment-local:thread-1", failed)).toBeNull();
  });

  it("brings it forward at the start when the server can't report how the script ends", () => {
    requestSetupTerminalReveal("environment-local:thread-2", at(0));
    expect(
      settleSetupTerminalReveal("environment-local:thread-2", [
        activity("setup-script.started", 2, { terminalId: "setup-install", tracked: false }),
      ]),
    ).toBe("setup-install");
  });

  it.each([
    ["worked", activity("setup-script.finished", 3, { terminalId: "setup-install", exitCode: 0 })],
    ["never started", activity("setup-script.failed", 3)],
    [
      "was stopped by closing its tab",
      activity("setup-script.failed", 3, { terminalId: "setup-install", exitCode: null }),
    ],
  ])("leaves the terminal closed for good when the script %s", (_end, end) => {
    requestSetupTerminalReveal("environment-local:thread-3", at(0));
    expect(settleSetupTerminalReveal("environment-local:thread-3", [...started, end])).toBeNull();
    expect(
      settleSetupTerminalReveal("environment-local:thread-3", [
        ...started,
        end,
        activity("setup-script.failed", 5, { terminalId: "later", exitCode: 1 }),
      ]),
    ).toBeNull();
  });
});

describe("isScrollMetricsAtEnd", () => {
  it("treats content shorter than the viewport as already at the end", () => {
    expect(
      isScrollMetricsAtEnd({
        scrollOffset: 0,
        viewportLength: 800,
        contentLength: 640,
      }),
    ).toBe(true);
  });

  it("treats a small residual gap near the end as still at the end", () => {
    expect(
      isScrollMetricsAtEnd({
        scrollOffset: 276,
        viewportLength: 500,
        contentLength: 800,
      }),
    ).toBe(true);
  });

  it("returns false when there is visible content below the viewport", () => {
    expect(
      isScrollMetricsAtEnd({
        scrollOffset: 240,
        viewportLength: 500,
        contentLength: 800,
      }),
    ).toBe(false);
  });

  it("accounts for bottom content inset", () => {
    expect(
      isScrollMetricsAtEnd({
        scrollOffset: 280,
        viewportLength: 500,
        contentLength: 800,
        contentInsetEnd: 20,
      }),
    ).toBe(true);
  });
});

describe("deriveTimelineScrolledFarFromEnd", () => {
  it("clears immediately when the timeline reports at-end", () => {
    expect(
      deriveTimelineScrolledFarFromEnd({ current: true, isAtEnd: true, distanceFromEnd: 500 }),
    ).toBe(false);
  });

  it("engages only beyond the far threshold", () => {
    expect(
      deriveTimelineScrolledFarFromEnd({
        current: false,
        isAtEnd: false,
        distanceFromEnd: TIMELINE_SCROLLED_FAR_FROM_END_PX,
      }),
    ).toBe(true);
    expect(
      deriveTimelineScrolledFarFromEnd({
        current: false,
        isAtEnd: false,
        distanceFromEnd: TIMELINE_SCROLLED_FAR_FROM_END_PX - 1,
      }),
    ).toBe(false);
  });

  it("holds the current state inside the hysteresis band so panel height changes cannot oscillate it", () => {
    // Collapsing the panel shrinks the composer and reveals ~200px more timeline;
    // a mid-band distance must not flip the signal in either direction.
    expect(
      deriveTimelineScrolledFarFromEnd({ current: true, isAtEnd: false, distanceFromEnd: 120 }),
    ).toBe(true);
    expect(
      deriveTimelineScrolledFarFromEnd({ current: false, isAtEnd: false, distanceFromEnd: 120 }),
    ).toBe(false);
  });

  it("releases once the user is back within the at-end tolerance", () => {
    expect(
      deriveTimelineScrolledFarFromEnd({ current: true, isAtEnd: false, distanceFromEnd: 10 }),
    ).toBe(false);
  });

  it("holds the current state when scroll metrics are unavailable", () => {
    expect(
      deriveTimelineScrolledFarFromEnd({ current: true, isAtEnd: false, distanceFromEnd: null }),
    ).toBe(true);
  });

  it("uses a measured panel threshold when provided", () => {
    expect(
      deriveTimelineScrolledFarFromEnd({
        current: false,
        isAtEnd: false,
        distanceFromEnd: 200,
        farThresholdPx: 180,
      }),
    ).toBe(true);
    expect(
      deriveTimelineScrolledFarFromEnd({
        current: false,
        isAtEnd: false,
        distanceFromEnd: 160,
        farThresholdPx: 180,
      }),
    ).toBe(false);
  });
});

describe("classifyModelSwitch", () => {
  const CODEX = ProviderDriverKind.make("codex");
  const CLAUDE = ProviderDriverKind.make("claudeAgent");

  it("applies a plain in-driver model swap", () => {
    expect(
      classifyModelSwitch({
        boundProvider: CODEX,
        pickedDriverKind: CODEX,
        boundContinuationGroupKey: "codex:home:/a",
        pickedContinuationGroupKey: "codex:home:/a",
      }),
    ).toBe("apply");
  });

  it("confirms moving a thread off an account that was removed", () => {
    expect(
      classifyModelSwitch({
        boundProvider: CLAUDE,
        pickedDriverKind: CLAUDE,
        boundContinuationGroupKey: null,
        pickedContinuationGroupKey: "claude:home:/a",
        boundInstanceMissing: true,
      }),
    ).toBe("confirm-handoff");
  });

  it("applies when the thread has no binding yet", () => {
    expect(
      classifyModelSwitch({
        boundProvider: null,
        pickedDriverKind: CLAUDE,
        boundContinuationGroupKey: null,
        pickedContinuationGroupKey: null,
      }),
    ).toBe("apply");
  });

  it("confirms a cross-driver switch", () => {
    expect(
      classifyModelSwitch({
        boundProvider: CODEX,
        pickedDriverKind: CLAUDE,
        boundContinuationGroupKey: "codex:home:/a",
        pickedContinuationGroupKey: "claudeAgent:instance:claudeAgent",
      }),
    ).toBe("confirm-handoff");
  });

  it("confirms a same-driver switch to an account with its own history", () => {
    expect(
      classifyModelSwitch({
        boundProvider: CLAUDE,
        pickedDriverKind: CLAUDE,
        boundContinuationGroupKey: "claudeAgent:instance:claudeAgent",
        pickedContinuationGroupKey: "claudeAgent:instance:claudeAgent_work_3f9a",
      }),
    ).toBe("confirm-handoff");
  });

  it("applies a same-driver switch when a continuation group is unknown", () => {
    expect(
      classifyModelSwitch({
        boundProvider: CODEX,
        pickedDriverKind: CODEX,
        boundContinuationGroupKey: null,
        pickedContinuationGroupKey: "codex:home:/b",
      }),
    ).toBe("apply");
  });
});

describe("deriveLockedProvider", () => {
  const CODEX = ProviderDriverKind.make("codex");

  it("locks to the resolved driver for custom provider instances", () => {
    const startedThread = {
      latestTurn: null,
      messages: [{ id: "message-1" }],
      session: null,
    } as unknown as Thread;

    expect(
      deriveLockedProvider({
        thread: startedThread,
        selectedProvider: CODEX,
        threadProvider: null,
      }),
    ).toBe(CODEX);
  });
});

describe("deriveComposerSendState", () => {
  it("waits for instructions when only a chat destination is in the draft", () => {
    const prompt = "@thread_peer_send(targetProjectId=workspace,threadId=other) ";
    const state = { prompt, attachmentCount: 0, terminalContexts: [] };
    expect(deriveComposerSendState(state).hasSendableContent).toBe(false);
    expect(
      deriveComposerSendState({ ...state, prompt: "Send the result to " + prompt })
        .hasSendableContent,
    ).toBe(true);
  });

  it("treats expired terminal pills as non-sendable content", () => {
    const state = deriveComposerSendState({
      prompt: "\uFFFC",
      attachmentCount: 0,
      terminalContexts: [
        {
          id: "ctx-expired",
          threadId: ThreadId.make("thread-1"),
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 4,
          lineEnd: 4,
          text: "",
          createdAt: "2026-03-17T12:52:29.000Z",
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("");
    expect(state.sendableTerminalContexts).toEqual([]);
    expect(state.expiredTerminalContextCount).toBe(1);
    expect(state.hasSendableContent).toBe(false);
  });

  it("keeps text sendable while excluding expired terminal pills", () => {
    const state = deriveComposerSendState({
      prompt: `yoo \uFFFC waddup`,
      attachmentCount: 0,
      terminalContexts: [
        {
          id: "ctx-expired",
          threadId: ThreadId.make("thread-1"),
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 4,
          lineEnd: 4,
          text: "",
          createdAt: "2026-03-17T12:52:29.000Z",
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("yoo  waddup");
    expect(state.expiredTerminalContextCount).toBe(1);
    expect(state.hasSendableContent).toBe(true);
  });

  it("treats transcript highlight contexts as sendable content", () => {
    const state = deriveComposerSendState({
      prompt: "",
      attachmentCount: 0,
      terminalContexts: [],
      transcriptHighlightContexts: [
        {
          id: "highlight-1",
          threadId: ThreadId.make("thread-1"),
          sourceMessageId: MessageId.make("assistant-1"),
          sourceRole: "assistant",
          selectedText: "selected text",
          note: "my answer",
          createdAt: "2026-03-17T12:52:29.000Z",
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("");
    expect(state.sendableTranscriptHighlightContexts).toHaveLength(1);
    expect(state.hasSendableContent).toBe(true);
  });

  it("treats browser annotations as sendable without any typed text", () => {
    // A picked element or a drawing is a complete message: the annotation says
    // where, its note says what.
    const withPickedElement = deriveComposerSendState({
      prompt: "",
      attachmentCount: 0,
      terminalContexts: [],
      pickedElementContextCount: 1,
    });
    const withDrawing = deriveComposerSendState({
      prompt: "",
      attachmentCount: 0,
      terminalContexts: [],
      drawingContextCount: 1,
    });

    expect(withPickedElement.hasSendableContent).toBe(true);
    expect(withDrawing.hasSendableContent).toBe(true);
  });
});

describe("desktopCapturedScreenshotToFile", () => {
  it("converts a desktop-captured PNG data URL into a File", async () => {
    const file = desktopCapturedScreenshotToFile({
      name: "screenshot-20260609.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,AQID",
      width: 1,
      height: 1,
      capturedAt: "2026-06-09T12:00:00.000Z",
      source: "macos-screencapture",
    });

    expect(file).not.toBeNull();
    if (!file) return;
    expect(file?.name).toBe("screenshot-20260609.png");
    expect(file?.type).toBe("image/png");
    expect(Array.from(new Uint8Array(await file.arrayBuffer()))).toEqual([1, 2, 3]);
  });

  it("returns null for non-base64 image data", () => {
    expect(
      desktopCapturedScreenshotToFile({
        name: "bad.png",
        mimeType: "image/png",
        sizeBytes: 3,
        dataUrl: "data:image/png,not-base64",
        width: 1,
        height: 1,
        capturedAt: "2026-06-09T12:00:00.000Z",
        source: "windows-snipping-tool-clipboard",
      }),
    ).toBeNull();
  });
});

describe("deriveProviderAuthReconnectPrompt", () => {
  const claudeProvider = ProviderDriverKind.make("claudeAgent");
  const codexProvider = ProviderDriverKind.make("codex");

  it("detects Claude authentication failures from the thread error", () => {
    expect(
      deriveProviderAuthReconnectPrompt({
        provider: claudeProvider,
        threadError: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
      }),
    ).toEqual({
      provider: claudeProvider,
      command: "claude auth login",
      message: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
    });
  });

  it("does not ask to sign in over a request Claude's service refused with a 403", () => {
    const threadError =
      "Failed to authenticate. API Error: 403 Access to this model requires an access grant your request does not have.";
    const activity: OrchestrationThreadActivity = {
      id: EventId.make("evt-refused"),
      tone: "error",
      kind: "runtime.error",
      summary: "Runtime error",
      payload: { message: threadError, class: "provider_error", provider: claudeProvider },
      turnId: null,
      createdAt: "2026-10-06T01:52:59.846Z",
    };

    expect(
      deriveProviderAuthReconnectPrompt({
        provider: claudeProvider,
        threadError,
        activities: [activity],
      }),
    ).toBeNull();
    // Nothing is wrong with the sign-in, so sending the message again is the way on.
    expect(isRetryableThreadError({ threadError, activities: [activity] })).toBe(true);

    // A sign-in problem earlier in the same thread does not change that.
    const earlierSignInFailure: OrchestrationThreadActivity = {
      id: EventId.make("evt-earlier-auth"),
      tone: "error",
      kind: "runtime.error",
      summary: "Authentication required",
      payload: {
        message: "Not logged in · Please run /login",
        class: "authentication_error",
        provider: claudeProvider,
      },
      turnId: null,
      createdAt: "2026-10-05T12:00:00.000Z",
    };
    expect(
      deriveProviderAuthReconnectPrompt({
        provider: claudeProvider,
        threadError,
        activities: [earlierSignInFailure, activity],
      }),
    ).toBeNull();
  });

  it("detects structured authentication runtime activities", () => {
    const activity: OrchestrationThreadActivity = {
      id: EventId.make("evt-auth"),
      tone: "error",
      kind: "runtime.error",
      summary: "Authentication required",
      payload: {
        message: "Failed to authenticate.",
        class: "authentication_error",
        provider: claudeProvider,
      },
      turnId: null,
      createdAt: "2026-03-29T00:00:00.000Z",
    };

    expect(
      deriveProviderAuthReconnectPrompt({
        provider: claudeProvider,
        activities: [activity],
      }),
    ).toEqual({
      provider: claudeProvider,
      command: "claude auth login",
      message: "Failed to authenticate.",
    });
  });

  it("asks a provider Threadlines signs in itself to sign in, with no terminal command", () => {
    const piProvider = ProviderDriverKind.make("pi");
    const message =
      "DeepSeek rejected Pi's key or sign-in: Authentication Fails. Sign in again from Settings → Pi → Sign in, then retry.";
    const signInFailure = (provider: ProviderDriverKind): OrchestrationThreadActivity => ({
      id: EventId.make(`evt-${provider}-auth`),
      tone: "error",
      kind: "runtime.error",
      summary: "Runtime error",
      payload: { message, class: "authentication_error", failureCategory: "auth", provider },
      turnId: null,
      createdAt: "2026-10-25T08:13:00.250Z",
    });

    expect(
      deriveProviderAuthReconnectPrompt({
        provider: piProvider,
        providerStatus: { driver: piProvider },
        threadError: message,
        activities: [signInFailure(piProvider)],
      }),
    ).toEqual({ provider: piProvider, command: null, message });

    // The failure the thread shows says for itself whether signing in fixes it: a
    // later 403 filed under permission is not a sign-in problem though it mentions
    // credentials, and the earlier sign-in failure doesn't make it one.
    const refused =
      '403: {"error":{"message":"Invalid authentication credentials for this region"}}';
    const refusal: OrchestrationThreadActivity = {
      ...signInFailure(piProvider),
      id: EventId.make("evt-pi-refused"),
      payload: {
        message: refused,
        class: "provider_error",
        failureCategory: "permission",
        provider: piProvider,
      },
      createdAt: "2026-10-25T09:00:00.000Z",
    };
    const afterSignInFailure = [signInFailure(piProvider), refusal];
    expect(
      deriveProviderAuthReconnectPrompt({
        provider: piProvider,
        providerStatus: { driver: piProvider },
        threadError: refused,
        activities: afterSignInFailure,
      }),
    ).toBeNull();
    expect(isRetryableThreadError({ threadError: refused, activities: afterSignInFailure })).toBe(
      true,
    );

    // A bare provider error says nothing either way, so its wording still decides.
    const museProvider = ProviderDriverKind.make("muse");
    const hostExit = "Muse host exited: 401 Unauthorized";
    expect(
      deriveProviderAuthReconnectPrompt({
        provider: museProvider,
        threadError: hostExit,
        activities: [
          {
            ...signInFailure(museProvider),
            payload: { message: hostExit, class: "provider_error", provider: museProvider },
          },
        ],
      }),
    ).toEqual({ provider: museProvider, command: "muse login", message: hostExit });

    // A community agent whose sign-in Threadlines can't run has nothing to offer.
    const communityProvider = ProviderDriverKind.make("acpRegistry");
    expect(
      deriveProviderAuthReconnectPrompt({
        provider: communityProvider,
        providerStatus: { driver: communityProvider },
        threadError: message,
        activities: [signInFailure(communityProvider)],
      }),
    ).toBeNull();
  });

  it("detects a revoked Codex refresh token as a terminal sign-in prompt", () => {
    const message =
      "Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.";

    expect(
      deriveProviderAuthReconnectPrompt({
        provider: codexProvider,
        threadError: message,
      }),
    ).toEqual({
      provider: codexProvider,
      command: "codex login",
      message,
    });
  });

  it("ignores unrelated runtime errors", () => {
    expect(
      deriveProviderAuthReconnectPrompt({
        provider: claudeProvider,
        threadError: "Sandbox setup failed",
      }),
    ).toBeNull();
  });
});

describe("automaticSwitchForDraft", () => {
  const login = (id: string) => ProviderInstanceId.make(id);
  /** A sent message: its account, and the one an automatic switch took it from. */
  const sent = (id: string, instance: string, from?: string): ChatMessage => ({
    id: MessageId.make(id),
    role: "user",
    text: "",
    turnId: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    streaming: false,
    agentModels: {
      primary: {
        modelSelection: { instanceId: login(instance), model: "m" },
        nameIndex: 1,
        ...(from === undefined ? {} : { automaticSwitchFrom: login(from) }),
      },
    },
  });
  /** A sent message that moved to a listed backup. */
  const handoff = (id: string, instance: string, from: string): ChatMessage => {
    const message = sent(id, instance, from);
    const stamp = message.agentModels!.primary!;
    const automaticSwitchFromModel = { instanceId: login(from), model: "m" };
    return { ...message, agentModels: { primary: { ...stamp, automaticSwitchFromModel } } };
  };
  const twoMoves = [sent("1", "a"), sent("2", "b", "a"), handoff("3", "c", "b")];
  /** A handoff from `a` to `b` that the user cancelled before it was sent. */
  const cancelled: ChatMessage = { ...handoff("2", "b", "a"), notSent: true };

  it.each<{
    readonly name: string;
    readonly messages: ChatMessage[];
    readonly draft: string | null;
    /** The draft's model, when it isn't the one the messages ran on. */
    readonly model?: string;
    /** The last message this view already followed. */
    readonly followed?: string;
    readonly follows: string | undefined;
  }>([
    { name: "one move away from its account", messages: twoMoves, draft: "b", follows: "c" },
    { name: "a move and then a handoff", messages: twoMoves, draft: "a", follows: "c" },
    {
      name: "two moves between accounts, when it left the first by hand",
      messages: [sent("1", "a"), sent("2", "b", "a"), sent("3", "c", "b")],
      draft: "a",
      follows: undefined,
    },
    {
      name: "a restart after a move between accounts, when it was picked by hand",
      messages: [
        sent("1", "a"),
        sent("2", "b", "a"),
        { ...sent("3", "b"), trigger: "serverRestart" },
      ],
      draft: "a",
      follows: undefined,
    },
    { name: "a draft already there", messages: twoMoves, draft: "c", follows: undefined },
    { name: "a draft on another account", messages: twoMoves, draft: "d", follows: undefined },
    { name: "a draft with no pick", messages: twoMoves, draft: null, follows: undefined },
    {
      name: "a move before the user's own later message",
      messages: [...twoMoves, sent("4", "c")],
      draft: "a",
      follows: undefined,
    },
    {
      name: "a move that was never sent",
      messages: [sent("1", "a"), { ...sent("2", "b", "a"), notSent: true }],
      draft: "a",
      follows: undefined,
    },
    {
      name: "moves made on the computer the chat came from",
      messages: twoMoves.map((message) => ({ ...message, imported: true as const })),
      draft: "b",
      follows: undefined,
    },
    {
      name: "a restart that followed the move",
      messages: [...twoMoves, { ...sent("4", "c"), trigger: "serverRestart" }],
      draft: "a",
      follows: "c",
    },
    {
      name: "a reset that followed the move",
      messages: [...twoMoves, { ...sent("4", "c"), trigger: "usageLimitReset" }],
      draft: "a",
      follows: "c",
    },
    {
      name: "the user picked again since the last move it followed",
      messages: twoMoves,
      draft: "a",
      followed: "2",
      follows: undefined,
    },
    {
      name: "a handoff it followed was cancelled",
      messages: [sent("1", "a"), cancelled],
      draft: "b",
      followed: "2",
      follows: "a",
    },
    {
      name: "the first switch in a chat that moved here was cancelled",
      messages: [{ ...sent("1", "a"), imported: true }, cancelled],
      draft: "b",
      followed: "2",
      follows: "a",
    },
    {
      name: "a move between accounts it followed was cancelled",
      messages: [sent("1", "a"), { ...sent("2", "b", "a"), notSent: true }],
      draft: "b",
      followed: "2",
      follows: "a",
    },
    {
      name: "a move to an account the user had picked with another model was cancelled",
      messages: [sent("1", "a"), { ...sent("2", "b", "a"), notSent: true }],
      draft: "b",
      model: "other",
      followed: "2",
      follows: undefined,
    },
    {
      name: "a handoff was cancelled after the user changed the backup's model",
      messages: [sent("1", "a"), cancelled],
      draft: "b",
      model: "other",
      followed: "2",
      follows: undefined,
    },
    {
      name: "a move between accounts was cancelled and the chat then went to a backup",
      messages: [sent("1", "a"), { ...sent("2", "b", "a"), notSent: true }, handoff("3", "c", "a")],
      draft: "b",
      followed: "2",
      follows: "c",
    },
    {
      name: "a cancelled handoff that was sent again",
      messages: [sent("1", "a"), cancelled, handoff("3", "b", "a")],
      draft: "b",
      followed: "2",
      follows: undefined,
    },
    {
      name: "a cancelled handoff that then went to another backup",
      messages: [sent("1", "a"), cancelled, handoff("3", "c", "a")],
      draft: "b",
      followed: "2",
      follows: "c",
    },
    {
      name: "a handoff was cancelled and the user picked another account",
      messages: [sent("1", "a"), cancelled],
      draft: "d",
      followed: "2",
      follows: undefined,
    },
  ])("settles a draft after $name", ({ messages, draft, model = "m", followed, follows }) => {
    const moved = automaticSwitchForDraft(
      messages,
      draft === null ? null : { instanceId: login(draft), model },
      followed as MessageId | undefined,
    );

    expect(moved?.instanceId).toBe(follows);
  });
});

describe("a move to a backup that Stop called off", () => {
  const first = { instanceId: ProviderInstanceId.make("first"), model: "m" };
  const backup = { instanceId: ProviderInstanceId.make("backup"), model: "n" };
  const asked: ChatMessage = {
    id: MessageId.make("asked"),
    role: "user",
    text: "",
    turnId: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    streaming: false,
    agentModels: { primary: { modelSelection: first, nameIndex: 1 } },
  };
  const moved: ChatMessage = {
    ...asked,
    id: MessageId.make("moved"),
    agentModels: {
      primary: {
        modelSelection: backup,
        nameIndex: 1,
        automaticSwitchFrom: first.instanceId,
        automaticSwitchFromModel: first,
      },
    },
  };
  const request: ChatMessage = { ...asked, id: MessageId.make("request"), agentModels: {} };
  /** A child's report that waits for its turn. It carries the pick the chat had when it came. */
  const report: ChatMessage = {
    ...asked,
    id: MessageId.make("report"),
    agentModels: { primary: { modelSelection: backup, nameIndex: 1 } },
  };
  const queuedFollowUps = [
    { messageId: report.id, text: "", attachments: [], queuedAt: report.createdAt },
  ] as unknown as NonNullable<Thread["queuedFollowUps"]>;
  /** The chat after `messages`, with its session still on the backup. */
  const chat = (
    messages: ChatMessage[],
    modelSelection = first,
    latestTurn?: NonNullable<Parameters<typeof makeThread>[0]>["latestTurn"],
  ): Thread => ({
    ...makeThread({
      messages,
      latestTurn: latestTurn ?? null,
      session: {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: backup.instanceId,
        status: "ready",
        orchestrationStatus: "stopped",
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    }),
    modelSelection,
  });
  const onBackup = {
    turnId: TurnId.make("on-backup"),
    state: "completed" as const,
    requestedAt: "2026-12-22T00:00:01.000Z",
    startedAt: null,
    completedAt: null,
  };
  const refused: ChatMessage = {
    ...moved,
    agentModels: {
      primary: { ...moved.agentModels!.primary!, automaticSwitchRefusedTurns: [onBackup.turnId] },
    },
  };
  const firstsOther = { ...first, instanceId: ProviderInstanceId.make("first-other") };
  const backupsOther = { ...backup, instanceId: ProviderInstanceId.make("backup-other") };

  it.each([
    { state: "was called off", thread: chat([asked, moved]), runsOn: undefined },
    {
      state: "was called off, and Retry went to the first provider's other account",
      thread: chat([asked, moved], firstsOther),
      runsOn: undefined,
    },
    {
      state: "went through before a goal saved another pick",
      thread: chat([asked, moved], firstsOther, onBackup),
      runsOn: backup.instanceId,
    },
    {
      state: "was called off before another request arrived",
      thread: chat([asked, moved, request]),
      runsOn: undefined,
    },
    {
      state: "was called off after the backup refused its message",
      thread: chat([asked, refused], first, onBackup),
      runsOn: undefined,
    },
    { state: "stands", thread: chat([asked, moved], backup), runsOn: backup.instanceId },
    {
      state: "came with the chat from another computer",
      thread: chat([asked, { ...moved, imported: true }]),
      runsOn: backup.instanceId,
    },
  ])(
    "counts the backup's session as the chat's own only while the move stands: it $state",
    (row) => {
      expect(settledSession(row.thread)?.providerInstanceId).toBe(row.runsOn);
    },
  );

  it("leaves the model picker with the first account's agent", () => {
    const claude = ProviderDriverKind.make("claudeAgent");

    const locked = deriveLockedProvider({
      thread: chat([asked, moved]),
      selectedProvider: claude,
      threadProvider: claude,
    });

    expect(locked).toBe(claude);
  });

  // Each row: the chat as it is now, and what its draft on `draft` had followed until then.
  it.each<{
    readonly name: string;
    readonly thread: Thread;
    readonly draft: ModelSelection;
    readonly latestId: MessageId;
    readonly calledOffId?: MessageId;
    readonly goesTo: ModelSelection | undefined;
  }>([
    {
      name: "back from a move in a chat with earlier messages",
      thread: chat([asked, moved]),
      draft: backup,
      latestId: moved.id,
      goesTo: first,
    },
    {
      name: "back from a move that opened the chat",
      thread: chat([moved]),
      draft: backup,
      latestId: moved.id,
      goesTo: first,
    },
    {
      name: "back from a move that another chat's request followed before Stop",
      thread: chat([asked, moved, request]),
      draft: backup,
      latestId: request.id,
      goesTo: first,
    },
    {
      name: "back from a move with a child's report waiting behind it",
      thread: { ...chat([asked, moved, report]), queuedFollowUps },
      draft: backup,
      latestId: moved.id,
      goesTo: first,
    },
    {
      name: "nowhere when Retry goes to the first provider's other account",
      thread: chat([asked, moved], firstsOther),
      draft: first,
      latestId: asked.id,
      calledOffId: moved.id,
      goesTo: undefined,
    },
    {
      name: "to the backup provider's other account when Retry goes there",
      thread: chat([asked, moved], backupsOther),
      draft: backup,
      latestId: moved.id,
      goesTo: backupsOther,
    },
    {
      name: "nowhere when the user has picked another account since",
      thread: chat([asked, moved]),
      draft: firstsOther,
      latestId: moved.id,
      goesTo: undefined,
    },
    {
      name: "to the backup when the move stands",
      thread: chat([asked, moved], backup),
      draft: first,
      latestId: asked.id,
      goesTo: backup,
    },
  ])("sends the draft $name", ({ thread, draft, latestId, calledOffId, goesTo }) => {
    const followed = followAutomaticSwitches(thread, draft, { latestId, calledOffId });

    expect(followed?.moved).toEqual(goesTo);
  });

  it.each([
    { saved: "back when it had followed the move", draft: backup, goesTo: first },
    { saved: "nowhere when it holds another pick", draft: firstsOther, goesTo: undefined },
  ])("sends a saved draft $saved, the first time the chat is opened", ({ draft, goesTo }) => {
    const followed = followAutomaticSwitches(chat([asked, moved]), draft, undefined);

    expect(followed?.moved).toEqual(goesTo);
  });
});

describe("shouldShowThreadErrorNotice", () => {
  it("hides provider authentication errors already rendered in the timeline", () => {
    expect(
      shouldShowThreadErrorNotice({
        threadError:
          "Your access token could not be refreshed because your refresh token was revoked.",
        hasInlineProviderAuthError: true,
      }),
    ).toBe(false);
  });

  it("hides an error the agent marked as a sign-in failure once the timeline offers sign-in", () => {
    // Claude Code's words for an ended organization sign-in match no auth phrase.
    const threadError = "Claude Code didn't start because your organization sign-in has ended.";
    expect(
      shouldShowThreadErrorNotice({
        threadError,
        hasInlineProviderAuthError: true,
        signInPromptMessage: threadError,
      }),
    ).toBe(false);
    expect(
      shouldShowThreadErrorNotice({
        threadError,
        hasInlineProviderAuthError: false,
        signInPromptMessage: threadError,
      }),
    ).toBe(true);
  });

  it("keeps provider authentication errors as a fallback when no inline recovery is visible", () => {
    expect(
      shouldShowThreadErrorNotice({
        threadError: "Not logged in. Run `codex login` in a terminal, then retry.",
        hasInlineProviderAuthError: false,
      }),
    ).toBe(true);
  });

  it("keeps unrelated thread errors visible even when the timeline contains an auth error", () => {
    expect(
      shouldShowThreadErrorNotice({
        threadError: "Could not stop the background process.",
        hasInlineProviderAuthError: true,
      }),
    ).toBe(true);
  });
});

describe("deriveFailedTurnRetryMessageId", () => {
  const userMessage = {
    id: MessageId.make("message-user"),
    role: "user" as const,
    text: "retry me",
  };

  it("sits on the message that started the failed turn, not on one steered into it", () => {
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [
          userMessage,
          {
            id: MessageId.make("message-steer"),
            role: "user",
            // Typed while the turn ran, so it carries that turn's id.
            turnId: TurnId.make("turn-failed"),
          },
        ],
        sessionLastError: "Provider process exited",
      }),
    ).toBe(userMessage.id);
  });

  it("offers no Retry once the pictures that were all of the message are removed", () => {
    const retryFor = (message: { text: string }) =>
      deriveFailedTurnRetryMessageId({
        messages: [{ ...userMessage, ...message, attachments: [], removedPictures: 1 }],
        sessionLastError: "Provider process exited",
      });
    expect(retryFor({ text: "" })).toBeNull();
    expect(retryFor({ text: "What is this?" })).toBe(userMessage.id);
  });

  it("targets a session failure, a stopped turn, and nothing when the turn completed", () => {
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [userMessage],
        sessionLastError: "Provider process exited",
      }),
    ).toBe(userMessage.id);
    for (const orchestrationStatus of ["interrupted", "ready", "stopped"] as const) {
      expect(
        deriveFailedTurnRetryMessageId({
          messages: [userMessage, { id: MessageId.make("message-partial"), role: "assistant" }],
          sessionLastError: null,
          latestTurnState: "interrupted",
          orchestrationStatus,
          hasSession: true,
        }),
      ).toBe(userMessage.id);
    }
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [userMessage],
        sessionLastError: null,
        latestTurnState: null,
        orchestrationStatus: "interrupted",
        hasSession: true,
      }),
    ).toBe(userMessage.id);
    // A completed turn gets no Retry even if session status stayed interrupted (e.g. after revert).
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [userMessage, { id: MessageId.make("message-success"), role: "assistant" }],
        sessionLastError: null,
        latestTurnState: "completed",
        orchestrationStatus: "interrupted",
        hasSession: true,
      }),
    ).toBeNull();
    // Stopping a provider-initiated turn (check-back / background wake-up) never puts Retry on an earlier user message.
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [userMessage, { id: MessageId.make("message-success"), role: "assistant" }],
        sessionLastError: null,
        latestTurnState: "interrupted",
        latestTurnProviderInitiated: true,
        orchestrationStatus: "ready",
        hasSession: true,
      }),
    ).toBeNull();
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [userMessage],
        sessionLastError: null,
        latestTurnState: "interrupted",
        hasSession: false,
      }),
    ).toBeNull();
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [userMessage, { id: MessageId.make("message-success"), role: "assistant" }],
        sessionLastError: null,
      }),
    ).toBeNull();
  });

  it("ignores queued or cancelled messages and never jumps past an agent-origin or unsent turn", () => {
    const queuedId = MessageId.make("message-queued");
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [
          userMessage,
          { id: queuedId, role: "user" },
          {
            id: MessageId.make("message-cancelled-report"),
            role: "user",
            fromThread: {
              threadId: ThreadId.make("thread-child"),
              requestId: "req-1" as never,
              kind: "report",
            },
            requestOutcome: "cancelled",
          },
        ],
        queuedMessageIds: [queuedId],
        sessionLastError: null,
        latestTurnState: "interrupted",
        hasSession: true,
      }),
    ).toBe(userMessage.id);

    // If an agent hand-off was the stopped turn, do not place Retry on an earlier user bubble.
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [
          userMessage,
          {
            id: MessageId.make("message-handoff"),
            role: "user",
            fromAgent: { participantId: null },
          },
        ],
        sessionLastError: null,
        latestTurnState: "interrupted",
        hasSession: true,
      }),
    ).toBeNull();

    // A message marked notSent cannot be retried by the server.
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [
          userMessage,
          {
            id: MessageId.make("message-not-sent"),
            role: "user",
            notSent: true,
          },
        ],
        sessionLastError: null,
        latestTurnState: "interrupted",
        hasSession: true,
      }),
    ).toBeNull();

    // A room participant who already left cannot retry the turn.
    expect(
      deriveFailedTurnRetryMessageId({
        messages: [userMessage],
        sessionLastError: null,
        latestTurnState: "interrupted",
        hasSession: true,
        sessionParticipantId: "participant-gone" as never,
        participants: [
          {
            id: "participant-gone" as never,
            handle: "Astra",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-astra",
            },
            joinedAt: "2026-01-01T00:00:00.000Z",
            leftAt: "2026-01-01T00:05:00.000Z",
          },
        ],
      }),
    ).toBeNull();
  });
});

describe("shouldOfferFailedTurnRetry", () => {
  it("uses the session lifecycle instead of a stale projected turn", () => {
    const failedMessageId = MessageId.make("message-user");

    expect(
      shouldOfferFailedTurnRetry({
        isServerThread: true,
        failedMessageId,
        orchestrationStatus: "stopped",
      }),
    ).toBe(true);
    expect(
      shouldOfferFailedTurnRetry({
        isServerThread: true,
        failedMessageId,
        orchestrationStatus: "ready",
      }),
    ).toBe(true);
    for (const orchestrationStatus of ["starting", "running"] as const) {
      expect(
        shouldOfferFailedTurnRetry({
          isServerThread: true,
          failedMessageId,
          orchestrationStatus,
        }),
      ).toBe(false);
    }
  });
});

describe("isRetryableThreadError", () => {
  function runtimeErrorActivity(input: {
    id: string;
    errorClass?: string;
    message?: string;
    createdAt?: string;
  }): OrchestrationThreadActivity {
    return {
      id: EventId.make(input.id),
      tone: "error",
      kind: "runtime.error",
      summary: input.message ?? "Turn failed",
      payload: {
        message: input.message ?? "Turn failed",
        ...(input.errorClass !== undefined ? { class: input.errorClass } : {}),
      },
      turnId: null,
      createdAt: input.createdAt ?? "2026-03-29T00:00:00.000Z",
    };
  }

  it("is false without a thread error", () => {
    expect(
      isRetryableThreadError({
        threadError: null,
        activities: [runtimeErrorActivity({ id: "evt-1", errorClass: "transport_error" })],
      }),
    ).toBe(false);
    expect(isRetryableThreadError({ threadError: "   " })).toBe(false);
  });

  it("is true for transport and provider errors", () => {
    expect(
      isRetryableThreadError({
        threadError: "API Error: Unable to connect to API (ECONNRESET)",
        activities: [
          runtimeErrorActivity({
            id: "evt-transport",
            errorClass: "transport_error",
            message: "API Error: Unable to connect to API (ECONNRESET)",
          }),
        ],
      }),
    ).toBe(true);
    expect(
      isRetryableThreadError({
        threadError: "Claude turn failed.",
        activities: [runtimeErrorActivity({ id: "evt-provider", errorClass: "provider_error" })],
      }),
    ).toBe(true);
  });

  it("is true when no runtime error activity exists", () => {
    expect(
      isRetryableThreadError({
        threadError: "Provider process exited before the turn started",
        activities: [],
      }),
    ).toBe(true);
  });

  it("is false for authentication, permission, and validation classes", () => {
    for (const errorClass of ["authentication_error", "permission_error", "validation_error"]) {
      expect(
        isRetryableThreadError({
          threadError: "Turn failed",
          activities: [runtimeErrorActivity({ id: `evt-${errorClass}`, errorClass })],
        }),
      ).toBe(false);
    }
  });

  it("is false for auth-shaped and usage-limit thread errors regardless of activities", () => {
    expect(
      isRetryableThreadError({
        threadError: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
      }),
    ).toBe(false);
    expect(
      isRetryableThreadError({
        threadError: "You've hit your usage limit.",
        activities: [runtimeErrorActivity({ id: "evt-usage", errorClass: "provider_error" })],
      }),
    ).toBe(false);
  });

  it("uses the most recent runtime error activity", () => {
    expect(
      isRetryableThreadError({
        threadError: "API Error: Unable to connect to API (ECONNRESET)",
        activities: [
          runtimeErrorActivity({
            id: "evt-old-auth",
            errorClass: "authentication_error",
            createdAt: "2026-03-29T00:00:00.000Z",
          }),
          runtimeErrorActivity({
            id: "evt-new-transport",
            errorClass: "transport_error",
            createdAt: "2026-03-29T00:05:00.000Z",
          }),
        ],
      }),
    ).toBe(true);
  });
});

describe("buildExpiredTerminalContextToastCopy", () => {
  it("formats clear empty-state guidance", () => {
    expect(buildExpiredTerminalContextToastCopy(1, "empty")).toEqual({
      title: "Expired terminal context won't be sent",
      description: "Remove it or re-add it to include terminal output.",
    });
  });

  it("formats omission guidance for sent messages", () => {
    expect(buildExpiredTerminalContextToastCopy(2, "omitted")).toEqual({
      title: "Expired terminal contexts omitted from message",
      description: "Re-add it if you want that terminal output included.",
    });
  });
});

describe("resolveSendEnvMode", () => {
  it("keeps worktree mode for git repositories", () => {
    expect(resolveSendEnvMode({ requestedEnvMode: "worktree", isGitRepo: true })).toBe("worktree");
  });

  it("forces local mode for non-git repositories", () => {
    expect(resolveSendEnvMode({ requestedEnvMode: "worktree", isGitRepo: false })).toBe("local");
    expect(resolveSendEnvMode({ requestedEnvMode: "local", isGitRepo: false })).toBe("local");
  });
});

describe("shouldConfirmTerminalKill", () => {
  it("confirms when the terminal still has a running subprocess", () => {
    expect(
      shouldConfirmTerminalKill({
        runningTerminalIds: ["default", "terminal-2"],
        terminalId: "terminal-2",
        sessionExited: false,
      }),
    ).toBe(true);
  });

  it("does not confirm when no subprocess is running in the terminal", () => {
    expect(
      shouldConfirmTerminalKill({
        runningTerminalIds: ["terminal-2"],
        terminalId: "default",
        sessionExited: false,
      }),
    ).toBe(false);
  });

  it("does not confirm when the close follows a session exit", () => {
    expect(
      shouldConfirmTerminalKill({
        runningTerminalIds: ["default"],
        terminalId: "default",
        sessionExited: true,
      }),
    ).toBe(false);
  });
});

describe("matchDetectedProviderRun", () => {
  const run = (id: string, pid: number, outputFile: string) => ({
    id,
    source: "provider" as const,
    label: `Dev server ${id}`,
    command: "npm run dev",
    detail: "Local Bash task",
    statusLabel: "Running",
    urls: [],
    pids: [pid],
    commandHints: ["npm run dev"],
    startedAt: null,
    outputFile,
    described: true,
  });

  it("pairs a process with the run that owns it, not one that merely shares its command", () => {
    const first = run("a", 1001, "/tmp/tasks/a.output");
    const second = run("b", 2002, "/tmp/tasks/b.output");

    expect(
      matchDetectedProviderRun({
        command: "npm run dev",
        pid: 2002,
        providerBackgroundRuns: [first, second],
      })?.outputFile,
    ).toBe("/tmp/tasks/b.output");
  });
});

describe("deriveDetectedBackgroundRunLabel", () => {
  it("uses provider intent before command-derived fallbacks", () => {
    const command =
      "node -e \"let n=0; const t=setInterval(()=>console.log('background test', ++n), 1000); setTimeout(()=>{clearInterval(t); console.log('done')}, 120000)\"";

    expect(
      deriveDetectedBackgroundRunLabel({
        command: `${command.slice(0, 96)}...`,
        port: null,
        providerBackgroundRuns: [
          {
            id: "provider:task-command",
            source: "provider",
            label: "Run a 2-minute counter that logs every second",
            command,
            detail: "Local Bash task",
            statusLabel: "Running",
            urls: [],
            pids: [],
            commandHints: [command],

            startedAt: null,

            outputFile: null,

            described: true,
          },
        ],
      }),
    ).toBe("Run a 2-minute counter that logs every second");
  });

  it("falls back to a compact command intent label", () => {
    expect(
      deriveDetectedBackgroundRunLabel({
        command:
          '"C:\\Program Files\\nodejs\\node.exe" -e "setInterval(() => console.log(1), 1000)"',
        port: null,
        providerBackgroundRuns: [],
      }),
    ).toBe("Node inline script");
    expect(
      deriveDetectedBackgroundRunLabel({
        command: "C:\\repo\\node_modules\\.bin\\vp.cmd run dev:desktop",
        port: 5733,
        providerBackgroundRuns: [],
      }),
    ).toBe("vp run dev:desktop");
  });

  it("derives a compact intent label for timed Node counters", () => {
    expect(
      deriveDetectedBackgroundRunLabel({
        command:
          "node -e \"let n=0; const t=setInterval(()=>console.log('background test', ++n), 1000); setTimeout(()=>{clearInterval(t); console.log('done')}, 120000)\"",
        port: null,
        providerBackgroundRuns: [],
      }),
    ).toBe("2-minute Node counter");
  });

  it("derives command intent through shell launcher wrappers", () => {
    expect(
      deriveDetectedBackgroundRunLabel({
        command: String.raw`powershell -Command "node -e \"setInterval(() => console.log(1), 1000)\""`,
        port: null,
        providerBackgroundRuns: [],
      }),
    ).toBe("Node inline script");
  });

  it("uses stable generic labels when no command intent exists", () => {
    expect(
      deriveDetectedBackgroundRunLabel({
        command: null,
        port: null,
        providerBackgroundRuns: [],
      }),
    ).toBe("Agent background process");
    expect(
      deriveDetectedBackgroundRunLabel({
        command: null,
        port: 5733,
        providerBackgroundRuns: [],
      }),
    ).toBe("Local preview");
  });
});

describe("deriveProviderBackgroundRuns", () => {
  function taskActivity(
    kind: "task.started" | "task.progress" | "task.completed",
    payload: Record<string, unknown>,
    sequence: number,
    turnId = TurnId.make("turn-1"),
  ): OrchestrationThreadActivity {
    return {
      id: EventId.make(`event-${kind}-${sequence}`),
      tone: kind === "task.completed" ? "info" : "thinking",
      kind,
      summary: kind,
      payload,
      turnId,
      sequence,
      createdAt: `2026-06-23T00:00:0${sequence}.000Z`,
    };
  }

  function commandToolActivity(
    command: string,
    sequence: number,
    turnId = TurnId.make("turn-1"),
    kind: "tool.started" | "tool.updated" | "tool.completed" = "tool.completed",
    toolCallId = "tool-command-1",
  ): OrchestrationThreadActivity {
    const status =
      kind === "tool.completed" ? "completed" : kind === "tool.started" ? "inProgress" : undefined;
    return {
      id: EventId.make(`event-tool-${sequence}`),
      tone: kind === "tool.completed" ? "info" : "tool",
      kind,
      summary: "Ran command",
      payload: {
        itemType: "command_execution",
        title: "Ran command",
        ...(status ? { status } : {}),
        detail: command,
        data: {
          toolCallId,
          toolName: "Bash",
          input: { command },
          item: {
            id: toolCallId,
            input: { command },
          },
        },
      },
      turnId,
      sequence,
      createdAt: `2026-06-23T00:00:0${sequence}.000Z`,
    };
  }

  function assistantMessage(text: string): ChatMessage {
    return {
      id: MessageId.make("message-preview"),
      role: "assistant",
      text,
      createdAt: "2026-06-23T00:00:10.000Z",
      streaming: false,
    };
  }

  it("scans unchanged replies once and finds a PID added to the streaming message", () => {
    const text = vi.fn(() => "A previous reply.");
    const previous = {
      ...assistantMessage(""),
      id: MessageId.make("previous"),
      get text() {
        return text();
      },
    };
    const pids = (reply: string) =>
      deriveProviderBackgroundRuns({
        activities: [],
        messages: [previous, { ...assistantMessage(reply), streaming: true }],
        pendingBackgroundTaskCount: 0,
      }).detectionSeeds.pids;

    expect(pids("Starting")).toEqual([]);
    const reads = text.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    expect(pids("Starting a server")).toEqual([]);
    expect(text).toHaveBeenCalledTimes(reads);
    expect(pids("Starting a server with PID 4321")).toEqual([4321]);
  });

  it("reconstructs active provider task rows from persisted task activity", () => {
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "task-dev-server",
            taskType: "background-command",
            detail: "Starting local preview http://localhost:5953",
          },
          1,
        ),
        taskActivity(
          "task.progress",
          {
            taskId: "task-dev-server",
            detail: "Local preview ready at http://localhost:5953",
          },
          2,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: "provider:task-dev-server",
      source: "provider",
      label: "Local preview ready at http://localhost:5953",
      detail: "Background Command task",
      statusLabel: "Running",
      urls: ["http://localhost:5953"],
    });
    expect(detectionSeeds.urls).toEqual(["http://localhost:5953"]);
  });

  it("dates a Claude background command from its tool call and finds its output file", () => {
    const outputFile = "/private/tmp/claude-502/-repo/session-1/tasks/b1x2.output";
    const { runs } = deriveProviderBackgroundRuns({
      activities: [
        commandToolActivity("vp run dev", 1, TurnId.make("turn-1"), "tool.started", "toolu_bash"),
        {
          id: EventId.make("event-bash-output"),
          tone: "tool",
          kind: "tool.output.updated",
          summary: "Command output",
          payload: {
            toolCallId: "toolu_bash",
            streamKind: "command_output",
            detail: `Command running in background with ID: b1x2. Output is being written to: ${outputFile}`,
          },
          turnId: TurnId.make("turn-1"),
          sequence: 2,
          createdAt: "2026-06-23T00:00:02.000Z",
        },
        taskActivity(
          "task.started",
          {
            taskId: "b1x2",
            taskType: "local_bash",
            description: "Start web dev server",
            toolUseId: "toolu_bash",
          },
          3,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      label: "Start web dev server",
      startedAt: "2026-06-23T00:00:01.000Z",
      outputFile,
      described: true,
    });
  });

  it("never mines pid 1 from task details", () => {
    const { runs } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "task-orphan-hunt",
            taskType: "background-command",
            detail: "Detected background process PID 1 and PID 4242 still running",
          },
          1,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(runs).toHaveLength(1);
    expect(runs[0]?.pids).toEqual([4242]);
  });

  it("hands a task its driver can stop to the row that shows it", () => {
    const { runs, stoppableSubagentTasks } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "task-dev-server",
            taskType: "local_bash",
            detail: "Start the web dev server",
            stoppable: true,
          },
          1,
        ),
        taskActivity(
          "task.started",
          { taskId: "task-old-cli", taskType: "local_bash", detail: "Watch CI" },
          2,
        ),
        taskActivity(
          "task.started",
          {
            taskId: "task-review-agent",
            taskType: "local_agent",
            detail: "Review the diff",
            toolUseId: "tool-review-agent",
            stoppable: true,
          },
          3,
        ),
        taskActivity(
          "task.started",
          {
            taskId: "task-finished-agent",
            taskType: "local_agent",
            detail: "Read the docs",
            toolUseId: "tool-finished-agent",
            stoppable: true,
          },
          4,
        ),
        taskActivity("task.completed", { taskId: "task-finished-agent", status: "completed" }, 5),
        taskActivity(
          "task.started",
          {
            taskId: "task-workflow",
            taskType: "local_workflow",
            detail: "Run the release checklist",
            stoppable: true,
          },
          6,
        ),
        // Its start left the recent window; progress still says it can stop.
        taskActivity(
          "task.progress",
          { taskId: "task-long-runner", detail: "Step 3 of 9", stoppable: true },
          7,
        ),
        taskActivity(
          "task.started",
          { taskId: "task-image", taskType: "image", detail: "Image: A red bird", stoppable: true },
          8,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 6,
      // An agent at work does not turn commands, workflows and renders into agents.
      activeSubagentCount: 1,
    });

    const providerTaskIdOf = (id: string) => runs.find((run) => run.id === id)?.providerTaskId;
    expect(providerTaskIdOf("provider:task-dev-server")).toBe("task-dev-server");
    expect(providerTaskIdOf("provider:task-workflow")).toBe("task-workflow");
    expect(providerTaskIdOf("provider:task-long-runner")).toBe("task-long-runner");
    expect(providerTaskIdOf("provider:task-image")).toBe("task-image");
    // Started where the driver could not say: Stop falls back to the process.
    expect(runs.some((run) => run.id === "provider:task-old-cli")).toBe(true);
    expect(providerTaskIdOf("provider:task-old-cli")).toBeUndefined();
    // Agents are rows in the agents panel, found by task or by launching call.
    expect([...stoppableSubagentTasks]).toEqual([["task-review-agent", "tool-review-agent"]]);
  });

  it("keeps a quiet task's row and Stop from the session after its start left the window", () => {
    const { runs, stoppableSubagentTasks } = deriveProviderBackgroundRuns({
      activities: [
        // All that is left of this command in the window: progress whose
        // wording reads like an agent. The session still lists it as a command.
        taskActivity(
          "task.progress",
          { taskId: "task-subagent-tests", detail: "Test subagent startup", stoppable: true },
          1,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 3,
      activeSubagentCount: 1,
      awaitedTasks: [
        {
          kind: "command",
          description: "Run the subagent tests",
          taskId: RuntimeTaskId.make("task-subagent-tests"),
          stoppable: true,
        },
        {
          kind: "workflow",
          description: "Release checklist",
          taskId: RuntimeTaskId.make("task-quiet-workflow"),
          stoppable: true,
        },
        {
          kind: "agent",
          description: "Review the diff",
          taskId: RuntimeTaskId.make("task-quiet-agent"),
          toolUseId: "tool-quiet-agent",
          stoppable: true,
        },
      ],
    });

    expect(runs.find((run) => run.id === "provider:task-subagent-tests")?.providerTaskId).toBe(
      "task-subagent-tests",
    );
    expect(runs.find((run) => run.id === "provider:task-quiet-workflow")).toMatchObject({
      label: "Release checklist",
      providerTaskId: "task-quiet-workflow",
    });
    // The agent is a row in the agents panel, found by its launching call.
    expect(stoppableSubagentTasks.get("task-quiet-agent")).toBe("tool-quiet-agent");
  });

  it("leaves a workflow with a run card to the card, recent or quiet", () => {
    // The session counts its own two workflows and one task it never described.
    const { runs, stoppableSubagentTasks } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "task-carded",
            taskType: "local_workflow",
            detail: "Audit the API",
            stoppable: true,
          },
          1,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 3,
      awaitedTasks: [
        {
          kind: "workflow",
          description: "Release checklist",
          taskId: RuntimeTaskId.make("task-quiet-carded"),
          stoppable: true,
        },
      ],
      workflowRuns: [
        { taskId: "task-carded", status: "running" },
        { taskId: "task-quiet-carded", status: "running" },
        // Another room agent's run is not in this session's count.
        { taskId: "task-other-agent", status: "running" },
      ],
    });

    // No row for a carded workflow, and none mistaken for an agent; the
    // undescribed task keeps its placeholder.
    expect(runs.map((run) => run.id)).toEqual(["provider:unknown:1"]);
    expect(stoppableSubagentTasks.size).toBe(0);
  });

  it("hides local and remote agent tasks without active subagent records", () => {
    for (const taskType of ["local_agent", "remote_agent"]) {
      const { runs } = deriveProviderBackgroundRuns({
        activities: [
          taskActivity(
            "task.started",
            {
              taskId: `task-bg-${taskType}`,
              taskType,
              detail: "Inventory Threadlines features thoroughly",
              toolUseId: `tool-${taskType}`,
            },
            1,
          ),
          // Progress activities never repeat taskType; the suppression from the
          // task.started classification must stick.
          taskActivity(
            "task.progress",
            {
              taskId: `task-bg-${taskType}`,
              detail: "Reading packages/contracts/src/rpc.ts",
              lastToolName: "Read",
              toolUseId: `tool-${taskType}`,
            },
            2,
            TurnId.make("turn-2"),
          ),
        ],
        messages: [],
        pendingBackgroundTaskCount: 1,
        activeSubagentCount: 0,
      });

      expect(runs).toEqual([]);
    }
  });

  it("hides tasks tagged with a subagent type from background runs", () => {
    const { runs } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.progress",
          {
            taskId: "task-bg-agent",
            detail: "Reading packages/contracts/src/rpc.ts",
            subagentType: "Explore",
            toolUseId: "tool-agent-bg",
          },
          1,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
      activeSubagentCount: 0,
    });

    expect(runs).toEqual([]);
  });

  it("keeps a normalized provider command when task payload exposes one", () => {
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "task-dev-server",
            taskType: "background-command",
            command:
              "C:\\Users\\Will\\AppData\\Local\\Programs\\node.exe scripts/dev-runner.ts dev",
            detail: "Starting local preview http://localhost:5953",
          },
          1,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(runs[0]?.command).toBe("node scripts/dev-runner.ts dev");
    expect(detectionSeeds.commandHints).toContain("node scripts/dev-runner.ts dev");
  });

  it("uses active command tool activities to seed detection without rendering provider runs", () => {
    const command =
      'node -e "let n=0; const t=setInterval(()=>console.log(n++), 1000); setTimeout(()=>clearInterval(t), 120000)"';
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [commandToolActivity(command, 1, TurnId.make("turn-1"), "tool.started")],
      messages: [],
      pendingBackgroundTaskCount: 0,
      activeCommandTurnId: TurnId.make("turn-1"),
    });

    expect(runs).toEqual([]);
    expect(detectionSeeds.commandHints).toContain(command);
  });

  it("does not render many foreground command tools as background runs", () => {
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        commandToolActivity(
          'sed -n "1,140p" apps/server/src/bin.ts',
          1,
          TurnId.make("turn-1"),
          "tool.started",
          "tool-command-1",
        ),
        commandToolActivity(
          'sed -n "1,80p" apps/server/dist/bin.mjs',
          2,
          TurnId.make("turn-1"),
          "tool.started",
          "tool-command-2",
        ),
        commandToolActivity(
          'rg -n "background run" apps/web/src',
          3,
          TurnId.make("turn-1"),
          "tool.started",
          "tool-command-3",
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 0,
      activeCommandTurnId: TurnId.make("turn-1"),
    });

    expect(runs).toEqual([]);
    expect(detectionSeeds.commandHints).toEqual([
      'sed -n "1,140p" apps/server/src/bin.ts',
      'sed -n "1,80p" apps/server/dist/bin.mjs',
      'rg -n "background run" apps/web/src',
    ]);
  });

  it("ignores active command tool activities from inactive historical turns", () => {
    const command =
      'node -e "let n=0; const t=setInterval(()=>console.log(n++), 1000); setTimeout(()=>clearInterval(t), 120000)"';
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        commandToolActivity(command, 1, TurnId.make("turn-old"), "tool.started", "old-command"),
      ],
      messages: [],
      pendingBackgroundTaskCount: 0,
      activeCommandTurnId: TurnId.make("turn-current"),
    });

    expect(runs).toEqual([]);
    expect(detectionSeeds.commandHints).toEqual([]);
  });

  it("does not render command-only rows when there is no active command turn", () => {
    const command =
      'node -e "let n=0; const t=setInterval(()=>console.log(n++), 1000); setTimeout(()=>clearInterval(t), 120000)"';
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [commandToolActivity(command, 1, TurnId.make("turn-old"), "tool.started")],
      messages: [],
      pendingBackgroundTaskCount: 0,
      activeCommandTurnId: null,
    });

    expect(runs).toEqual([]);
    expect(detectionSeeds.commandHints).toEqual([]);
  });

  it("removes active command tool activities when the command completes", () => {
    const command =
      'node -e "let n=0; const t=setInterval(()=>console.log(n++), 1000); setTimeout(()=>clearInterval(t), 120000)"';
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        commandToolActivity(command, 1, TurnId.make("turn-1"), "tool.started", "tool-command-1"),
        commandToolActivity(command, 2, TurnId.make("turn-1"), "tool.completed", "tool-command-1"),
      ],
      messages: [],
      pendingBackgroundTaskCount: 0,
      activeCommandTurnId: TurnId.make("turn-1"),
    });

    expect(runs).toEqual([]);
    expect(detectionSeeds.commandHints).toEqual([]);
  });

  it("uses command tool activity to seed detection for provider-only background tasks", () => {
    const command =
      'node -e "let n=0; const t=setInterval(()=>console.log(n++), 1000); setTimeout(()=>clearInterval(t), 120000)"';
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "task-bash-background",
            description: "Run a 2-minute counter that logs every second",
          },
          1,
        ),
        taskActivity(
          "task.progress",
          {
            taskId: "task-bash-background",
            description: "Run a 2-minute counter that logs every second",
            summary: "Local Bash task",
            lastToolName: "Bash",
          },
          2,
        ),
        commandToolActivity(command, 3),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(runs[0]?.label).toBe("Run a 2-minute counter that logs every second");
    expect(runs[0]?.command).toBe(command);
    expect(detectionSeeds.commandHints).toContain(command);
  });

  it("does not duplicate a provider task when its command tool activity is still running", () => {
    const command =
      'node -e "let n=0; const t=setInterval(()=>console.log(n++), 1000); setTimeout(()=>clearInterval(t), 120000)"';
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "task-bash-background",
            description: "Run a 2-minute counter that logs every second",
          },
          1,
        ),
        commandToolActivity(command, 2, TurnId.make("turn-1"), "tool.started"),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(runs).toHaveLength(1);
    expect(runs[0]?.id).toBe("provider:task-bash-background");
    expect(runs[0]?.command).toBe(command);
    expect(detectionSeeds.commandHints).toContain(command);
  });

  it("does not seed active provider task detection from older command turns", () => {
    const previousTurnId = TurnId.make("turn-previous");
    const activeTurnId = TurnId.make("turn-active");
    const command =
      'node -e "let n=0; const t=setInterval(()=>console.log(n++), 1000); setTimeout(()=>clearInterval(t), 120000)"';
    const { detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [
        commandToolActivity("vp run dev:desktop", 1, previousTurnId),
        taskActivity(
          "task.started",
          {
            taskId: "task-bash-background",
            description: "Run a 2-minute counter that logs every second",
          },
          2,
          activeTurnId,
        ),
        commandToolActivity(command, 3, activeTurnId),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(detectionSeeds.commandHints).toContain(command);
    expect(detectionSeeds.commandHints).not.toContain("vp run dev:desktop");
  });

  it("removes provider task rows when completion activity is present", () => {
    const { runs } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity("task.started", { taskId: "task-dev-server", detail: "Starting" }, 1),
        taskActivity("task.completed", { taskId: "task-dev-server", status: "completed" }, 2),
      ],
      messages: [],
      pendingBackgroundTaskCount: 0,
    });

    expect(runs).toEqual([]);
  });

  it("adds placeholder rows when only the provider pending count is known", () => {
    const { runs } = deriveProviderBackgroundRuns({
      activities: [],
      messages: [],
      pendingBackgroundTaskCount: 1,
    });

    expect(runs).toEqual([
      {
        id: "provider:unknown:1",
        source: "provider",
        providerKind: "task",
        label: "Background task",
        command: null,
        detail: "The agent started this but didn't say what it is.",
        statusLabel: "Tracked",
        urls: [],
        pids: [],
        commandHints: [],
        startedAt: null,
        outputFile: null,
        described: false,
      },
    ]);
  });

  it("does not duplicate active subagents as anonymous provider background rows", () => {
    const { runs } = deriveProviderBackgroundRuns({
      activities: [],
      messages: [],
      pendingBackgroundTaskCount: 1,
      activeSubagentCount: 1,
    });

    expect(runs).toEqual([]);
  });

  it("does not surface Claude subagent task progress as a background run", () => {
    const { runs } = deriveProviderBackgroundRuns({
      activities: [
        taskActivity(
          "task.started",
          {
            taskId: "subagent-task-1",
            taskType: "general-purpose",
            description: "Output sample sentences to chat",
          },
          1,
        ),
        taskActivity(
          "task.progress",
          {
            taskId: "subagent-task-1",
            taskType: "general-purpose",
            description: "Output sample sentences to chat",
            summary: "General purpose subagent returned a sample sentence.",
          },
          2,
        ),
      ],
      messages: [],
      pendingBackgroundTaskCount: 1,
      activeSubagentCount: 1,
    });

    expect(runs).toEqual([]);
  });

  it("seeds detection from mentioned localhost preview URLs without rendering a run", () => {
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [],
      messages: [
        assistantMessage(
          "Started the preview server. Web: http://localhost:5953 and API: http://localhost:13993",
        ),
      ],
      pendingBackgroundTaskCount: 0,
    });

    expect(runs).toEqual([]);
    expect(detectionSeeds.urls).toEqual(["http://localhost:5953", "http://localhost:13993"]);
    expect(detectionSeeds.pids).toEqual([]);
  });

  it("seeds detection from mentioned background process PIDs without rendering a run", () => {
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [],
      messages: [assistantMessage("Left a live background process running. PID 21820")],
      pendingBackgroundTaskCount: 0,
    });

    expect(runs).toEqual([]);
    expect(detectionSeeds.pids).toEqual([21820]);
    expect(detectionSeeds.urls).toEqual([]);
  });

  it("does not seed detection from instructional localhost prose", () => {
    const { runs, detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [],
      messages: [assistantMessage("To preview, run `npm run dev` and open http://localhost:3000.")],
      pendingBackgroundTaskCount: 0,
    });

    expect(runs).toEqual([]);
    // The URL is still mined as a detection seed; nothing renders unless the
    // server later confirms a live listener on that port.
    expect(detectionSeeds.urls).toEqual(["http://localhost:3000"]);
  });

  it("extracts command hints from mentioned detached preview messages", () => {
    const { detectionSeeds } = deriveProviderBackgroundRuns({
      activities: [],
      messages: [
        assistantMessage(
          [
            "Started a detached preview.",
            "$env:THREADLINES_PORT_OFFSET='280'",
            "Set-Location -LiteralPath 'C:\\Users\\Will\\Desktop\\Projects\\badcode'",
            "node scripts/dev-runner.ts dev --no-browser --home-dir '$env:TEMP\\threadlines-activity-preview-280\\home'",
            "Web: http://localhost:6013",
          ].join("\n"),
        ),
      ],
      pendingBackgroundTaskCount: 0,
    });

    expect(detectionSeeds.commandHints[0]).toContain("THREADLINES_PORT_OFFSET");
    expect(detectionSeeds.commandHints[0]).toContain("scripts/dev-runner.ts");
    expect(detectionSeeds.commandHints[0]).toContain("threadlines-activity-preview-280");
  });

  it("moves a task the thread already tracks as a subagent off the run list", () => {
    const activities = [
      taskActivity(
        "task.started",
        {
          taskId: "task-codex-exec",
          taskType: "local_bash",
          description: "Review the adapter",
          toolUseId: "tool-codex-exec",
          detail: "codex exec running at http://localhost:5959",
        },
        1,
      ),
      taskActivity("task.progress", { taskId: "task-codex-exec", detail: "Still reviewing" }, 2),
    ];

    const promoted = deriveProviderBackgroundRuns({
      activities,
      messages: [],
      pendingBackgroundTaskCount: 1,
      activeSubagentCount: 1,
      subagentSpawnCallIds: new Set(["tool-codex-exec"]),
    });

    // The row is gone from the run list, but its stop handles survive: the
    // agent row it moved to has no other way to stop the process.
    expect(promoted.runs).toEqual([]);
    expect(promoted.promotedSubagentRuns.get("tool-codex-exec")).toMatchObject({
      id: "provider:task-codex-exec",
      label: "Still reviewing",
      urls: ["http://localhost:5959"],
    });
    expect(promoted.detectionSeeds.urls).toEqual(["http://localhost:5959"]);

    // Without the subagent record it is an ordinary background run.
    const plain = deriveProviderBackgroundRuns({
      activities,
      messages: [],
      pendingBackgroundTaskCount: 1,
    });
    expect(plain.runs).toHaveLength(1);
    expect(plain.promotedSubagentRuns.size).toBe(0);
  });

  it("reuses the cached activity snapshot across ordinary streaming message deltas", () => {
    const activities: OrchestrationThreadActivity[] = [
      {
        id: EventId.make("evt-bg-task-start"),
        tone: "info",
        kind: "task.started",
        summary: "Background task started",
        payload: {
          taskId: "task-cache-1",
          taskType: "local_bash",
          description: "Run dev server",
          command: "vp dev",
        },
        turnId: TurnId.make("turn-1"),
        sequence: 1,
        createdAt: "2026-03-01T10:00:00.000Z",
      },
    ];
    const emptySpawnIds = new Set<string>();
    const first = deriveThreadProviderBackgroundRuns(
      "thread-cache-test",
      activities,
      [
        {
          id: MessageId.make("msg-stream-1"),
          role: "assistant",
          text: "First chunk of ordinary prose.",
          createdAt: "2026-03-01T10:00:01.000Z",
          streaming: true,
        },
      ],
      1,
      0,
      TurnId.make("turn-1"),
      emptySpawnIds,
      undefined,
      undefined,
    );
    const second = deriveThreadProviderBackgroundRuns(
      "thread-cache-test",
      activities,
      [
        {
          id: MessageId.make("msg-stream-1"),
          role: "assistant",
          text: "First chunk of ordinary prose. Second chunk with more prose.",
          createdAt: "2026-03-01T10:00:01.000Z",
          streaming: true,
        },
      ],
      1,
      0,
      TurnId.make("turn-1"),
      emptySpawnIds,
      undefined,
      undefined,
    );
    expect(second).toBe(first);

    const withUrl = deriveThreadProviderBackgroundRuns(
      "thread-cache-test",
      activities,
      [
        {
          id: MessageId.make("msg-stream-1"),
          role: "assistant",
          text: "Preview server running at http://127.0.0.1:4173",
          createdAt: "2026-03-01T10:00:01.000Z",
          streaming: true,
        },
      ],
      1,
      0,
      TurnId.make("turn-1"),
      emptySpawnIds,
      undefined,
      undefined,
    );
    expect(withUrl.runs).toBe(first.runs);
    expect(withUrl.promotedSubagentRuns).toBe(first.promotedSubagentRuns);
    expect(withUrl.stoppableSubagentTasks).toBe(first.stoppableSubagentTasks);
    expect(withUrl.detectionSeeds.urls).toContain("http://127.0.0.1:4173");
  });
});

describe("backgroundRunCommandsMatch", () => {
  it("matches agent shell-snapshot wrappers against the tracked command", () => {
    const tracked =
      "until gh run list --commit 75bdfb9 --json status | jq -e 'all(.status == \"completed\")'; do sleep 60; done";
    const detected =
      "zsh -c source /Users/demo/.claude/shell-snapshots/snapshot-zsh-123.sh 2>/dev/null || true && setopt NO_EXTENDED_GLOB 2>/dev/null || true && eval 'until gh run list --commit 75bdfb9 --json status | jq -e '\"'\"'all(.status == \"completed\")'\"'\"'; do sleep 60; done'";

    expect(backgroundRunCommandsMatch(detected, tracked)).toBe(true);
    expect(backgroundRunCommandsMatch(detected, "vp run dev")).toBe(false);
  });
});

describe("filterUnresolvedProviderBackgroundRuns", () => {
  const providerUrlRun = {
    id: "provider:task-dev-server",
    source: "provider" as const,
    label: "Local preview ready at http://localhost:5953",
    command: null,
    detail: "Background Command task",
    statusLabel: "Running",
    urls: ["http://localhost:5953"],
    pids: [],
    commandHints: [],

    startedAt: null,

    outputFile: null,

    described: true,
  };

  it("keeps provider runs while detection has not covered their URL yet", () => {
    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [providerUrlRun],
        detectedBackgroundRuns: [],
      }),
    ).toEqual([providerUrlRun]);
  });

  it("removes provider runs once a detected run covers their URL", () => {
    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [providerUrlRun],
        detectedBackgroundRuns: [{ urls: ["http://localhost:5953"] }],
      }),
    ).toEqual([]);
  });

  it("removes tracked runs whose process was detected through the shell-snapshot wrapper", () => {
    const command =
      "until gh run list --commit 75bdfb9 --json status | jq -e 'all(.status == \"completed\")'; do sleep 60; done";
    const trackedRun = {
      id: "provider:task-ci-watch",
      source: "provider" as const,
      label: "Watch CI for terminal tree-kill commit",
      command,
      detail: "Background Command task",
      statusLabel: "Running",
      urls: [],
      pids: [],
      commandHints: [command],

      startedAt: null,

      outputFile: null,

      described: true,
    };

    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [trackedRun],
        detectedBackgroundRuns: [
          {
            urls: [],
            command:
              "zsh -c source /Users/demo/.claude/shell-snapshots/snapshot-zsh-123.sh 2>/dev/null || true && eval 'until gh run list --commit 75bdfb9 --json status | jq -e '\"'\"'all(.status == \"completed\")'\"'\"'; do sleep 60; done'",
          },
        ],
      }),
    ).toEqual([]);
  });

  it("keeps provider rows without URLs until the provider task settles", () => {
    const providerRun = {
      id: "provider:unknown:1",
      source: "provider" as const,
      providerKind: "task" as const,
      label: "Background task",
      command: null,
      detail: "The agent started this but didn't say what it is.",
      statusLabel: "Tracked",
      urls: [],
      pids: [],
      commandHints: [],
      startedAt: null,
      outputFile: null,
      described: false,
    };

    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [providerRun],
        detectedBackgroundRuns: [{ urls: ["http://localhost:5953"] }],
      }),
    ).toEqual([providerRun]);
  });

  it("removes provider runs once a detected run covers their PID", () => {
    const providerPidRun = {
      id: "provider:task-process",
      source: "provider" as const,
      label: "Background process",
      command: null,
      detail: "Provider-managed",
      statusLabel: "Running",
      urls: [],
      pids: [21820],
      commandHints: [],

      startedAt: null,

      outputFile: null,

      described: true,
    };

    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [providerPidRun],
        detectedBackgroundRuns: [{ urls: [], pids: [21820] }],
      }),
    ).toEqual([]);
  });

  it("removes provider command rows once a detected run covers their command", () => {
    const command = 'node -e "let n=0; setInterval(() => console.log(n++), 1000)"';
    const providerCommandRun = {
      id: "provider:task-command",
      source: "provider" as const,
      label: "Run a 2-minute counter",
      command,
      detail: "Local Bash task",
      statusLabel: "Running",
      urls: [],
      pids: [],
      commandHints: [command],

      startedAt: null,

      outputFile: null,

      described: true,
    };

    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [providerCommandRun],
        detectedBackgroundRuns: [{ urls: [], pids: [4242], command }],
      }),
    ).toEqual([]);
  });

  it("removes provider command rows when the detected command is compacted", () => {
    const command =
      "node -e \"let n=0; const t=setInterval(()=>console.log('background test', ++n), 1000); setTimeout(()=>{clearInterval(t); console.log('done')}, 120000)\"";
    const detectedCommand = `${command.slice(0, 96)}...`;
    const providerCommandRun = {
      id: "provider:task-command",
      source: "provider" as const,
      label: "Run a 2-minute counter",
      command,
      detail: "Local Bash task",
      statusLabel: "Running",
      urls: [],
      pids: [],
      commandHints: [command],

      startedAt: null,

      outputFile: null,

      described: true,
    };

    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [providerCommandRun],
        detectedBackgroundRuns: [{ urls: [], pids: [43748], command: detectedCommand }],
      }),
    ).toEqual([]);
  });

  it("removes provider command rows when the provider command is a shell launcher wrapper", () => {
    const detectedCommand = 'node -e "let n=0; setInterval(() => console.log(n++), 1000)"';
    const wrappedCommand = String.raw`powershell -Command "node -e \"let n=0; setInterval(() => console.log(n++), 1000)\""`;
    const providerCommandRun = {
      id: "provider:command:tool-command",
      source: "provider" as const,
      providerKind: "command" as const,
      label: "Node inline script",
      command: wrappedCommand,
      detail: "Command tool",
      statusLabel: "Running",
      urls: [],
      pids: [],
      commandHints: [wrappedCommand],

      startedAt: null,

      outputFile: null,

      described: true,
    };

    expect(
      filterUnresolvedProviderBackgroundRuns({
        providerBackgroundRuns: [providerCommandRun],
        detectedBackgroundRuns: [{ urls: [], pids: [4242], command: detectedCommand }],
      }),
    ).toEqual([]);
  });
});

describe("reconcileMountedTerminalThreadIds", () => {
  it("keeps previously mounted open threads and adds the active open thread", () => {
    expect(
      reconcileMountedTerminalThreadIds({
        currentThreadIds: [ThreadId.make("thread-hidden"), ThreadId.make("thread-stale")],
        openThreadIds: [ThreadId.make("thread-hidden"), ThreadId.make("thread-active")],
        activeThreadId: ThreadId.make("thread-active"),
        activeThreadTerminalOpen: true,
      }),
    ).toEqual([ThreadId.make("thread-hidden"), ThreadId.make("thread-active")]);
  });

  it("drops mounted threads once their terminal drawer is no longer open", () => {
    expect(
      reconcileMountedTerminalThreadIds({
        currentThreadIds: [ThreadId.make("thread-closed")],
        openThreadIds: [],
        activeThreadId: ThreadId.make("thread-closed"),
        activeThreadTerminalOpen: false,
      }),
    ).toEqual([]);
  });

  it("keeps only the most recently active hidden terminal threads", () => {
    expect(
      reconcileMountedTerminalThreadIds({
        currentThreadIds: [
          ThreadId.make("thread-1"),
          ThreadId.make("thread-2"),
          ThreadId.make("thread-3"),
        ],
        openThreadIds: [
          ThreadId.make("thread-1"),
          ThreadId.make("thread-2"),
          ThreadId.make("thread-3"),
          ThreadId.make("thread-4"),
        ],
        activeThreadId: ThreadId.make("thread-4"),
        activeThreadTerminalOpen: true,
        maxHiddenThreadCount: 2,
      }),
    ).toEqual([ThreadId.make("thread-2"), ThreadId.make("thread-3"), ThreadId.make("thread-4")]);
  });

  it("moves the active thread to the end so it is treated as most recently used", () => {
    expect(
      reconcileMountedTerminalThreadIds({
        currentThreadIds: [
          ThreadId.make("thread-a"),
          ThreadId.make("thread-b"),
          ThreadId.make("thread-c"),
        ],
        openThreadIds: [
          ThreadId.make("thread-a"),
          ThreadId.make("thread-b"),
          ThreadId.make("thread-c"),
        ],
        activeThreadId: ThreadId.make("thread-a"),
        activeThreadTerminalOpen: true,
        maxHiddenThreadCount: 2,
      }),
    ).toEqual([ThreadId.make("thread-b"), ThreadId.make("thread-c"), ThreadId.make("thread-a")]);
  });

  it("defaults to the hidden mounted terminal cap", () => {
    const currentThreadIds = Array.from(
      { length: MAX_HIDDEN_MOUNTED_TERMINAL_THREADS + 2 },
      (_, index) => ThreadId.make(`thread-${index + 1}`),
    );

    expect(
      reconcileMountedTerminalThreadIds({
        currentThreadIds,
        openThreadIds: currentThreadIds,
        activeThreadId: null,
        activeThreadTerminalOpen: false,
      }),
    ).toEqual(currentThreadIds.slice(-MAX_HIDDEN_MOUNTED_TERMINAL_THREADS));
  });
});

describe("shouldWriteThreadErrorToCurrentServerThread", () => {
  it("routes errors to the active server thread when route and target match", () => {
    const threadId = ThreadId.make("thread-1");
    const routeThreadRef = scopeThreadRef(localEnvironmentId, threadId);

    expect(
      shouldWriteThreadErrorToCurrentServerThread({
        serverThread: {
          environmentId: localEnvironmentId,
          id: threadId,
        },
        routeThreadRef,
        targetThreadId: threadId,
      }),
    ).toBe(true);
  });

  it("does not route draft-thread errors into server-backed state", () => {
    const threadId = ThreadId.make("thread-1");

    expect(
      shouldWriteThreadErrorToCurrentServerThread({
        serverThread: undefined,
        routeThreadRef: scopeThreadRef(localEnvironmentId, threadId),
        targetThreadId: threadId,
      }),
    ).toBe(false);
  });
});

const makeThread = (input?: {
  id?: ThreadId;
  session?: Thread["session"];
  messages?: Thread["messages"];
  activities?: Thread["activities"];
  proposedPlans?: Thread["proposedPlans"];
  turnDiffSummaries?: Thread["turnDiffSummaries"];
  error?: string | null;
  latestTurn?: {
    turnId: TurnId;
    state: "running" | "completed";
    requestedAt: string;
    startedAt: string | null;
    completedAt: string | null;
  } | null;
}): Thread => ({
  id: input?.id ?? ThreadId.make("thread-1"),
  environmentId: localEnvironmentId,
  codexThreadId: null,
  projectId: ProjectId.make("project-1"),
  title: "Thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  session: input?.session ?? null,
  messages: input?.messages ?? [],
  proposedPlans: input?.proposedPlans ?? [],
  error: input?.error ?? null,
  createdAt: "2026-03-29T00:00:00.000Z",
  archivedAt: null,
  pinnedAt: null,
  doneOverride: null,
  lastSeenAt: null,
  updatedAt: "2026-03-29T00:00:00.000Z",
  latestTurn: input?.latestTurn
    ? {
        ...input.latestTurn,
        assistantMessageId: null,
      }
    : null,
  branch: null,
  worktreePath: null,
  effectiveCwd: null,
  goal: null,
  turnDiffSummaries: input?.turnDiffSummaries ?? [],
  activities: input?.activities ?? [],
});

describe("mergeLocalDraftThreadWithServerThread", () => {
  it("hydrates a promoted draft from the matching server thread without changing route ownership", () => {
    const threadId = ThreadId.make("thread-promoted");
    const localDraftThread = makeThread({
      id: threadId,
      messages: [],
    });
    const serverThread = makeThread({
      id: threadId,
      session: {
        provider: ProviderDriverKind.make("codex"),
        status: "connecting",
        orchestrationStatus: "starting",
        createdAt: "2026-03-29T00:00:01.000Z",
        updatedAt: "2026-03-29T00:00:01.000Z",
      },
      messages: [
        {
          id: "message-promoted" as never,
          role: "user",
          text: "keep this visible",
          createdAt: "2026-03-29T00:00:01.000Z",
          completedAt: "2026-03-29T00:00:01.000Z",
          streaming: false,
        },
      ],
    });

    const merged = mergeLocalDraftThreadWithServerThread(localDraftThread, serverThread);

    expect(merged).toMatchObject({
      id: threadId,
      session: {
        status: "connecting",
        orchestrationStatus: "starting",
      },
      messages: [
        {
          id: "message-promoted",
          text: "keep this visible",
        },
      ],
    });
  });

  it("ignores server state for a different thread", () => {
    const localDraftThread = makeThread({ id: ThreadId.make("thread-local") });
    const serverThread = makeThread({ id: ThreadId.make("thread-server") });

    expect(mergeLocalDraftThreadWithServerThread(localDraftThread, serverThread)).toBe(
      localDraftThread,
    );
  });
});

function setStoreThreads(threads: ReadonlyArray<ReturnType<typeof makeThread>>) {
  const projectId = ProjectId.make("project-1");
  const environmentState: EnvironmentState = {
    projectIds: [projectId],
    projectById: {
      [projectId]: {
        id: projectId,
        environmentId: localEnvironmentId,
        kind: "workspace" as const,
        name: "Project",
        cwd: "/tmp/project",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        createdAt: "2026-03-29T00:00:00.000Z",
        updatedAt: "2026-03-29T00:00:00.000Z",
        scripts: [],
      },
    },
    threadIds: threads.map((thread) => thread.id),
    threadIdsByProjectId: {
      [projectId]: threads.map((thread) => thread.id),
    },
    threadShellById: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        {
          id: thread.id,
          environmentId: thread.environmentId,
          codexThreadId: thread.codexThreadId,
          projectId: thread.projectId,
          title: thread.title,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          error: thread.error,
          createdAt: thread.createdAt,
          archivedAt: thread.archivedAt,
          pinnedAt: thread.pinnedAt,
          doneOverride: thread.doneOverride,
          lastSeenAt: thread.lastSeenAt,
          updatedAt: thread.updatedAt,
          branch: thread.branch,
          worktreePath: thread.worktreePath,
          effectiveCwd: thread.effectiveCwd,
          goal: null,
        },
      ]),
    ),
    threadSessionById: Object.fromEntries(threads.map((thread) => [thread.id, thread.session])),
    threadTurnStateById: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        {
          latestTurn: thread.latestTurn,
          ...(thread.pendingSourceProposedPlan
            ? { pendingSourceProposedPlan: thread.pendingSourceProposedPlan }
            : {}),
        },
      ]),
    ),
    messagesByThreadId: Object.fromEntries(threads.map((thread) => [thread.id, thread.messages])),
    activitiesByThreadId: Object.fromEntries(
      threads.map((thread) => [thread.id, thread.activities]),
    ),
    proposedPlanIdsByThreadId: Object.fromEntries(
      threads.map((thread) => [thread.id, thread.proposedPlans.map((plan) => plan.id)]),
    ),
    proposedPlanByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        Object.fromEntries(thread.proposedPlans.map((plan) => [plan.id, plan])),
      ]),
    ),
    turnDiffIdsByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        thread.turnDiffSummaries.map((summary) => summary.turnId),
      ]),
    ),
    turnDiffSummaryByThreadId: Object.fromEntries(
      threads.map((thread) => [
        thread.id,
        Object.fromEntries(thread.turnDiffSummaries.map((summary) => [summary.turnId, summary])),
      ]),
    ),
    agentRequestsByThreadId: {},
    childRequestsByThreadId: {},
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
  useStore.setState({
    activeEnvironmentId: localEnvironmentId,
    environmentStateById: {
      [localEnvironmentId]: environmentState,
    },
  });
}

describe("threadHasPromotableServerActivity", () => {
  const readySession = {
    provider: ProviderDriverKind.make("codex"),
    status: "ready" as const,
    createdAt: "2026-03-29T00:00:00.000Z",
    updatedAt: "2026-03-29T00:00:05.000Z",
    orchestrationStatus: "ready" as const,
  };

  it("does not treat server metadata or the echoed user message as turn activity", () => {
    expect(
      threadHasPromotableServerActivity(
        makeThread({
          session: readySession,
          messages: [
            {
              id: "message-1" as never,
              role: "user",
              text: "start this",
              createdAt: "2026-03-29T00:00:04.000Z",
              completedAt: "2026-03-29T00:00:04.000Z",
              streaming: false,
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it("does not promote on a running session before turn details arrive", () => {
    expect(
      threadHasPromotableServerActivity(
        makeThread({
          session: {
            ...readySession,
            status: "running",
            orchestrationStatus: "running",
          },
        }),
      ),
    ).toBe(false);
  });

  it("promotes once provider turn activity or failure state is visible", () => {
    expect(
      threadHasPromotableServerActivity(
        makeThread({
          latestTurn: {
            turnId: TurnId.make("turn-activity"),
            state: "running",
            requestedAt: "2026-03-29T00:00:04.000Z",
            startedAt: "2026-03-29T00:00:05.000Z",
            completedAt: null,
          },
        }),
      ),
    ).toBe(true);

    expect(threadHasPromotableServerActivity(makeThread({ error: "Failed to start" }))).toBe(true);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setStoreThreads([]);
});

describe("waitForStartedServerThread", () => {
  it("resolves immediately when the thread is already started", async () => {
    const threadId = ThreadId.make("thread-started");
    setStoreThreads([
      makeThread({
        id: threadId,
        latestTurn: {
          turnId: TurnId.make("turn-started"),
          state: "running",
          requestedAt: "2026-03-29T00:00:01.000Z",
          startedAt: "2026-03-29T00:00:01.000Z",
          completedAt: null,
        },
      }),
    ]);

    await expect(
      waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId)),
    ).resolves.toBe(true);
  });

  it("waits for the thread to start via subscription updates", async () => {
    const threadId = ThreadId.make("thread-wait");
    setStoreThreads([makeThread({ id: threadId })]);

    const promise = waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId), 500);

    setStoreThreads([
      makeThread({
        id: threadId,
        latestTurn: {
          turnId: TurnId.make("turn-started"),
          state: "running",
          requestedAt: "2026-03-29T00:00:01.000Z",
          startedAt: "2026-03-29T00:00:01.000Z",
          completedAt: null,
        },
      }),
    ]);

    await expect(promise).resolves.toBe(true);
  });

  it("handles the thread starting between the initial read and subscription setup", async () => {
    const threadId = ThreadId.make("thread-race");
    setStoreThreads([makeThread({ id: threadId })]);

    const originalSubscribe = useStore.subscribe.bind(useStore);
    let raced = false;
    vi.spyOn(useStore, "subscribe").mockImplementation((listener) => {
      if (!raced) {
        raced = true;
        setStoreThreads([
          makeThread({
            id: threadId,
            latestTurn: {
              turnId: TurnId.make("turn-race"),
              state: "running",
              requestedAt: "2026-03-29T00:00:01.000Z",
              startedAt: "2026-03-29T00:00:01.000Z",
              completedAt: null,
            },
          }),
        ]);
      }
      return originalSubscribe(listener);
    });

    await expect(
      waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId), 500),
    ).resolves.toBe(true);
  });

  it("returns false after the timeout when the thread never starts", async () => {
    vi.useFakeTimers();

    const threadId = ThreadId.make("thread-timeout");
    setStoreThreads([makeThread({ id: threadId })]);
    const promise = waitForStartedServerThread(scopeThreadRef(localEnvironmentId, threadId), 500);

    await vi.advanceTimersByTimeAsync(500);

    await expect(promise).resolves.toBe(false);
  });
});

describe("hasServerAcknowledgedLocalDispatch", () => {
  const projectId = ProjectId.make("project-1");
  const previousLatestTurn = {
    turnId: TurnId.make("turn-1"),
    state: "completed" as const,
    requestedAt: "2026-03-29T00:00:00.000Z",
    startedAt: "2026-03-29T00:00:01.000Z",
    completedAt: "2026-03-29T00:00:10.000Z",
    assistantMessageId: null,
  };

  const previousSession = {
    provider: ProviderDriverKind.make("codex"),
    status: "ready" as const,
    createdAt: "2026-03-29T00:00:00.000Z",
    updatedAt: "2026-03-29T00:00:10.000Z",
    orchestrationStatus: "idle" as const,
  };

  it("does not clear local dispatch before server state changes", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestTurn: previousLatestTurn,
        session: previousSession,
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("clears local dispatch when a new turn is already settled", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestTurn: {
          ...previousLatestTurn,
          turnId: TurnId.make("turn-2"),
          requestedAt: "2026-03-29T00:01:00.000Z",
          startedAt: "2026-03-29T00:01:01.000Z",
          completedAt: "2026-03-29T00:01:30.000Z",
        },
        session: {
          ...previousSession,
          updatedAt: "2026-03-29T00:01:30.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("does not clear local dispatch while the session is running a newer turn than latestTurn", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestTurn: previousLatestTurn,
        session: {
          ...previousSession,
          status: "running",
          orchestrationStatus: "running",
          activeTurnId: TurnId.make("turn-2"),
          updatedAt: "2026-03-29T00:01:00.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("does not clear local dispatch while the session is running but latestTurn has not advanced yet", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestTurn: previousLatestTurn,
        session: {
          ...previousSession,
          status: "running",
          orchestrationStatus: "running",
          activeTurnId: undefined,
          updatedAt: "2026-03-29T00:01:00.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(false);
  });

  it("clears local dispatch once the running latestTurn matches the active session turn", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "running",
        latestTurn: {
          ...previousLatestTurn,
          turnId: TurnId.make("turn-2"),
          state: "running",
          requestedAt: "2026-03-29T00:01:00.000Z",
          startedAt: "2026-03-29T00:01:01.000Z",
          completedAt: null,
        },
        session: {
          ...previousSession,
          status: "running",
          orchestrationStatus: "running",
          activeTurnId: TurnId.make("turn-2"),
          updatedAt: "2026-03-29T00:01:01.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });

  it("clears local dispatch when the session changes without an observed running phase", () => {
    const localDispatch = createLocalDispatchSnapshot({
      id: ThreadId.make("thread-1"),
      environmentId: localEnvironmentId,
      codexThreadId: null,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      session: previousSession,
      messages: [],
      proposedPlans: [],
      error: null,
      createdAt: "2026-03-29T00:00:00.000Z",
      archivedAt: null,
      pinnedAt: null,
      doneOverride: null,
      lastSeenAt: null,
      updatedAt: "2026-03-29T00:00:10.000Z",
      latestTurn: previousLatestTurn,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      turnDiffSummaries: [],
      activities: [],
    });

    expect(
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: "ready",
        latestTurn: previousLatestTurn,
        session: {
          ...previousSession,
          updatedAt: "2026-03-29T00:00:11.000Z",
        },
        hasPendingApproval: false,
        hasPendingUserInput: false,
        threadError: null,
      }),
    ).toBe(true);
  });
});

describe("reconcileSteeringHandoffStatuses", () => {
  const queuedMessage = {
    id: "message-steer",
    threadKey: "environment-local:thread-1",
    createdAt: "2026-03-29T00:01:00.000Z",
    status: "queued" as const,
    text: "adjust the current answer",
  };

  it("marks a queued steering handoff read as soon as the server message is visible", () => {
    const messagesById = {
      [queuedMessage.id]: queuedMessage,
    };

    const next = reconcileSteeringHandoffStatuses({
      messagesById,
      activeThreadKey: queuedMessage.threadKey,
      latestTurn: {
        requestedAt: "2026-03-29T00:00:00.000Z",
      },
      serverMessageIds: new Set([queuedMessage.id]),
      failedMessageIds: new Set(),
      queuedMessageIds: new Set(),
    });

    expect(next[queuedMessage.id]?.status).toBe("read");
  });

  it("keeps a queued steering handoff while neither the turn nor server message has acknowledged it", () => {
    const messagesById = {
      [queuedMessage.id]: queuedMessage,
    };

    const next = reconcileSteeringHandoffStatuses({
      messagesById,
      activeThreadKey: queuedMessage.threadKey,
      latestTurn: {
        requestedAt: "2026-03-29T00:00:00.000Z",
      },
      serverMessageIds: new Set(),
      failedMessageIds: new Set(),
      queuedMessageIds: new Set(),
    });

    expect(next).toBe(messagesById);
    expect(next[queuedMessage.id]?.status).toBe("queued");
  });

  it("removes a queued steering handoff after the server rejects it", () => {
    const messagesById = {
      [queuedMessage.id]: queuedMessage,
    };

    const next = reconcileSteeringHandoffStatuses({
      messagesById,
      activeThreadKey: queuedMessage.threadKey,
      latestTurn: {
        requestedAt: "2026-03-29T00:00:00.000Z",
      },
      serverMessageIds: new Set(),
      failedMessageIds: new Set([queuedMessage.id]),
      queuedMessageIds: new Set(),
    });

    expect(next[queuedMessage.id]).toBeUndefined();
  });

  it("drops a steering handoff the server queued for the next turn", () => {
    const next = reconcileSteeringHandoffStatuses({
      messagesById: { [queuedMessage.id]: queuedMessage },
      activeThreadKey: queuedMessage.threadKey,
      latestTurn: { requestedAt: "2026-03-29T00:00:00.000Z" },
      serverMessageIds: new Set(),
      failedMessageIds: new Set(),
      queuedMessageIds: new Set([queuedMessage.id]),
    });

    expect(next[queuedMessage.id]).toBeUndefined();
  });

  it("keeps a promoted queued steer until its pre-send queued entry leaves or is replaced", () => {
    const originalQueuedEntry = { messageId: queuedMessage.id, text: queuedMessage.text };
    const promoted = { ...queuedMessage, queuedEntryBeforeSend: originalQueuedEntry };

    // Still waiting for thread.follow-up-unqueued: keep showing Steering.
    const pendingUnqueue = reconcileSteeringHandoffStatuses({
      messagesById: { [promoted.id]: promoted },
      activeThreadKey: promoted.threadKey,
      latestTurn: { requestedAt: "2026-03-29T00:00:00.000Z" },
      serverMessageIds: new Set(),
      failedMessageIds: new Set(),
      queuedMessageIds: new Set([promoted.id]),
      queuedEntriesById: new Map([[promoted.id, originalQueuedEntry]]),
    });
    expect(pendingUnqueue[promoted.id]?.status).toBe("queued");

    // Server unqueued it: clear the pre-send reference and stay Steering.
    const afterUnqueue = reconcileSteeringHandoffStatuses({
      messagesById: pendingUnqueue,
      activeThreadKey: promoted.threadKey,
      latestTurn: { requestedAt: "2026-03-29T00:00:00.000Z" },
      serverMessageIds: new Set(),
      failedMessageIds: new Set(),
      queuedMessageIds: new Set(),
      queuedEntriesById: new Map(),
    });
    expect(afterUnqueue[promoted.id]?.status).toBe("queued");
    expect(afterUnqueue[promoted.id]?.queuedEntryBeforeSend).toBeUndefined();

    // Server requeued it in the same batch (fresh object): drop Steering immediately.
    const requeuedEntry = { messageId: queuedMessage.id, text: queuedMessage.text };
    const afterRequeue = reconcileSteeringHandoffStatuses({
      messagesById: { [promoted.id]: promoted },
      activeThreadKey: promoted.threadKey,
      latestTurn: { requestedAt: "2026-03-29T00:00:00.000Z" },
      serverMessageIds: new Set(),
      failedMessageIds: new Set(),
      queuedMessageIds: new Set([promoted.id]),
      queuedEntriesById: new Map([[promoted.id, requeuedEntry]]),
    });
    expect(afterRequeue[promoted.id]).toBeUndefined();
  });
});

describe("resolveQueuedFollowUpSendNowMode", () => {
  const reviewerId = ThreadParticipantId.make("agent-reviewer");
  const baseInput = {
    followUp: { messageId: MessageId.make("msg-queued-user") },
    supported: true,
    blocked: false,
    sessionStatus: "running" as const,
    activeTurnId: TurnId.make("turn-1"),
    sessionParticipantId: null,
    isWorking: true,
    waitingOnBackgroundTasks: false,
    voiceActive: false,
    sideAnswerBlocksFollowUpAgent: false,
  };

  it("returns steer when the queued message is for the running agent", () => {
    expect(resolveQueuedFollowUpSendNowMode(baseInput)).toBe("steer");
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...baseInput,
        followUp: { ...baseInput.followUp, participantId: reviewerId },
        sessionParticipantId: reviewerId,
      }),
    ).toBe("steer");
  });

  it("returns null while another room agent runs, while starting, or when unsupported/blocked", () => {
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...baseInput,
        followUp: { ...baseInput.followUp, participantId: reviewerId },
      }),
    ).toBeNull();
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...baseInput,
        sessionStatus: "starting",
        activeTurnId: null,
      }),
    ).toBeNull();
    expect(resolveQueuedFollowUpSendNowMode({ ...baseInput, supported: false })).toBeNull();
    expect(resolveQueuedFollowUpSendNowMode({ ...baseInput, blocked: true })).toBeNull();
  });

  it("returns null for non-user, afterMove, scheduled, and system-generated queued messages", () => {
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...baseInput,
        followUp: {
          ...baseInput.followUp,
          fromOutside: {
            connectionId: OutsideAgentConnectionId.make("conn-1"),
            name: "Grok Bot",
          },
        },
      }),
    ).toBeNull();
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...baseInput,
        followUp: { ...baseInput.followUp, afterMove: true },
      }),
    ).toBeNull();
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...baseInput,
        followUp: { ...baseInput.followUp, scheduledTaskId: ScheduledTaskId.make("task-1") },
      }),
    ).toBeNull();
    for (const systemMessageId of [
      commandOutputMessageId("run-1"),
      secretAnswerMessageId("secret-1"),
      questionAnswerMessageId("question-1"),
    ]) {
      expect(
        resolveQueuedFollowUpSendNowMode({
          ...baseInput,
          followUp: { messageId: systemMessageId },
        }),
      ).toBeNull();
    }
  });

  it("returns send when paused/idle unless blocked by side answer, background tasks, or voice", () => {
    const idleInput = {
      ...baseInput,
      sessionStatus: "ready" as const,
      activeTurnId: null,
      isWorking: false,
    };
    expect(resolveQueuedFollowUpSendNowMode(idleInput)).toBe("send");
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...idleInput,
        waitingOnBackgroundTasks: true,
      }),
    ).toBe("send");
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...idleInput,
        waitingOnBackgroundTasks: true,
        followUp: { ...baseInput.followUp, participantId: reviewerId },
      }),
    ).toBeNull();
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...idleInput,
        voiceActive: true,
        followUp: { ...baseInput.followUp, participantId: reviewerId },
      }),
    ).toBeNull();
    expect(
      resolveQueuedFollowUpSendNowMode({
        ...idleInput,
        sideAnswerBlocksFollowUpAgent: true,
      }),
    ).toBeNull();
  });
});

describe("shouldRefreshThreadDetailAfterEventLoopStall", () => {
  it("refreshes after a visible renderer stall and respects the cooldown", () => {
    expect(
      shouldRefreshThreadDetailAfterEventLoopStall({
        eventLoopDelayMs: THREAD_DETAIL_STALL_REFRESH_THRESHOLD_MS,
        elapsedSinceRefreshMs: THREAD_DETAIL_STALL_REFRESH_COOLDOWN_MS,
        isDocumentVisible: true,
      }),
    ).toBe(true);
    expect(
      shouldRefreshThreadDetailAfterEventLoopStall({
        eventLoopDelayMs: THREAD_DETAIL_STALL_REFRESH_THRESHOLD_MS - 1,
        elapsedSinceRefreshMs: THREAD_DETAIL_STALL_REFRESH_COOLDOWN_MS,
        isDocumentVisible: true,
      }),
    ).toBe(false);
    expect(
      shouldRefreshThreadDetailAfterEventLoopStall({
        eventLoopDelayMs: THREAD_DETAIL_STALL_REFRESH_THRESHOLD_MS,
        elapsedSinceRefreshMs: THREAD_DETAIL_STALL_REFRESH_COOLDOWN_MS - 1,
        isDocumentVisible: true,
      }),
    ).toBe(false);
  });

  it("does not refresh a hidden document after a delayed timer", () => {
    expect(
      shouldRefreshThreadDetailAfterEventLoopStall({
        eventLoopDelayMs: THREAD_DETAIL_STALL_REFRESH_THRESHOLD_MS * 2,
        elapsedSinceRefreshMs: THREAD_DETAIL_STALL_REFRESH_COOLDOWN_MS * 2,
        isDocumentVisible: false,
      }),
    ).toBe(false);
  });
});
describe("buildRevertConfirmView", () => {
  const basePlan = {
    threadId: "thread-1" as never,
    turnCount: 1,
    currentTurnCount: 3,
    mode: "selective" as const,
    revertPaths: ["TODO.md", "docs/notes.md"],
    revertFileCount: 2,
    conflicts: [],
    conflictCount: 0,
    unattributedPathCount: 4,
    hasProviderSession: true,
  };

  it("falls back to generic shared-checkout copy without a plan", () => {
    const view = buildRevertConfirmView({ turnCount: 2, isWorktreeThread: false, plan: null });
    expect(view.title).toBe("Revert this thread to checkpoint 2?");
    expect(view.summary).toBe("This will discard newer messages and turn diffs in this thread.");
    expect(view.notes).toContain("Files changed by other threads or sessions are preserved.");
    expect(view.notes.at(-1)).toBe("This action cannot be undone.");
    expect(view.revertPaths).toEqual([]);
    expect(view.conflicts).toEqual([]);
  });

  it("omits the shared-checkout reassurance for worktree threads without a plan", () => {
    const view = buildRevertConfirmView({ turnCount: 0, isWorktreeThread: true, plan: null });
    expect(view.title).toBe("Revert this thread back to its start?");
    expect(view.notes).not.toContain("Files changed by other threads or sessions are preserved.");
  });

  it("describes workspace-mode reverts as whole-checkout restores", () => {
    const view = buildRevertConfirmView({
      turnCount: 1,
      isWorktreeThread: true,
      plan: { ...basePlan, mode: "workspace" as const },
    });
    expect(view.summary).toBe(
      "This thread owns its worktree, so the entire checkout will be restored.",
    );
    expect(view.revertPaths).toEqual([]);
  });

  it("lists the files that will revert with counts and preserved-work reassurance", () => {
    const view = buildRevertConfirmView({ turnCount: 1, isWorktreeThread: false, plan: basePlan });
    expect(view.summary).toBe("2 files from this thread will be reverted:");
    expect(view.revertPaths).toEqual(["TODO.md", "docs/notes.md"]);
    expect(view.revertPathOverflowCount).toBe(0);
    expect(view.conflictsLabel).toBeNull();
    expect(view.notes).toContain(
      "Changes from other threads, sessions, and manual edits are preserved.",
    );
  });

  it("caps the revert path list and counts the overflow", () => {
    const paths = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const view = buildRevertConfirmView({
      turnCount: 1,
      isWorktreeThread: false,
      plan: { ...basePlan, revertPaths: paths, revertFileCount: 9 },
    });
    expect(view.revertPaths).toHaveLength(6);
    expect(view.revertPathOverflowCount).toBe(3);
  });

  it("lists conflict paths with reason labels and an overflow count", () => {
    const view = buildRevertConfirmView({
      turnCount: 1,
      isWorktreeThread: false,
      plan: {
        ...basePlan,
        conflicts: [
          { path: "a.md", reason: "changed-after-thread" as const },
          { path: "b.md", reason: "interleaved" as const },
          { path: "c.md", reason: "unsupported" as const },
          { path: "d.md", reason: "interleaved" as const },
          { path: "e.md", reason: "interleaved" as const },
          { path: "f.md", reason: "interleaved" as const },
          { path: "g.md", reason: "interleaved" as const },
        ],
        conflictCount: 8,
      },
    });
    expect(view.conflictsLabel).toBe("8 files with conflicting edits will be left untouched:");
    expect(view.conflicts).toHaveLength(6);
    expect(view.conflicts[0]).toEqual({
      path: "a.md",
      reason: "changed after this thread's last edit",
    });
    expect(view.conflicts[1]).toEqual({
      path: "b.md",
      reason: "interleaved with another session's edits",
    });
    expect(view.conflictOverflowCount).toBe(2);
  });

  it("notes when no files need reverting and warns about missing provider sessions", () => {
    const view = buildRevertConfirmView({
      turnCount: 1,
      isWorktreeThread: false,
      plan: { ...basePlan, revertPaths: [], revertFileCount: 0, hasProviderSession: false },
    });
    expect(view.summary).toBe("No file changes need to be reverted.");
    expect(view.notes.some((note) => note.startsWith("No active provider session"))).toBe(true);
  });
});

describe("resolveWorkingTreeChanges", () => {
  const status = (input: {
    isRepo?: boolean;
    hasWorkingTreeChanges: boolean;
    files?: number;
    insertions?: number;
    deletions?: number;
  }) => ({
    isRepo: input.isRepo ?? true,
    hasWorkingTreeChanges: input.hasWorkingTreeChanges,
    workingTree: {
      files: Array.from({ length: input.files ?? 0 }, (_, index) => ({ path: `f${index}` })),
      insertions: input.insertions ?? 0,
      deletions: input.deletions ?? 0,
    },
  });

  it("reports line counts and the file count for a dirty repository", () => {
    expect(
      resolveWorkingTreeChanges(
        status({ hasWorkingTreeChanges: true, files: 3, insertions: 38, deletions: 12 }),
      ),
    ).toEqual({ insertions: 38, deletions: 12, fileCount: 3 });
  });

  it("still reports changes that add no lines, like a binary edit", () => {
    expect(resolveWorkingTreeChanges(status({ hasWorkingTreeChanges: true, files: 1 }))).toEqual({
      insertions: 0,
      deletions: 0,
      fileCount: 1,
    });
  });

  it("stays quiet for a clean tree, a non-repo, and an unloaded status", () => {
    expect(resolveWorkingTreeChanges(status({ hasWorkingTreeChanges: false }))).toBeNull();
    expect(
      resolveWorkingTreeChanges(
        status({ isRepo: false, hasWorkingTreeChanges: true, insertions: 9, deletions: 9 }),
      ),
    ).toBeNull();
    expect(resolveWorkingTreeChanges(null)).toBeNull();
  });
});

describe("resolveRemoteBehindCount", () => {
  it("reports the count only when a repository branch is behind", () => {
    expect(resolveRemoteBehindCount({ isRepo: true, behindCount: 2 })).toBe(2);
  });

  it("stays quiet for an up-to-date branch, a non-repo, and an unloaded status", () => {
    expect(resolveRemoteBehindCount({ isRepo: true, behindCount: 0 })).toBeNull();
    expect(resolveRemoteBehindCount({ isRepo: false, behindCount: 3 })).toBeNull();
    expect(resolveRemoteBehindCount(null)).toBeNull();
  });
});

describe("deriveProviderSendPreflight", () => {
  const makeProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider =>
    ({
      auth: { status: "authenticated" },
      checkedAt: "2026-08-01T00:00:00.000Z",
      displayName: "Codex",
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      instanceId: ProviderInstanceId.make("codex"),
      models: [],
      skills: [],
      slashCommands: [],
      status: "ready",
      version: "1.0.0",
      ...overrides,
    }) satisfies ServerProvider;

  it("interrupts a send to a signed-out instance and offers its sign-in", () => {
    expect(
      deriveProviderSendPreflight({
        instanceId: ProviderInstanceId.make("codex"),
        providers: [makeProvider({ auth: { status: "unauthenticated" }, status: "warning" })],
      }),
    ).toEqual({
      reason: "notAuthenticated",
      provider: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex"),
      providerLabel: "Codex",
      canSignIn: true,
    });
  });

  it("interrupts a send to an instance whose CLI is missing", () => {
    expect(
      deriveProviderSendPreflight({
        instanceId: ProviderInstanceId.make("codex"),
        providers: [
          makeProvider({ installed: false, status: "warning", auth: { status: "unknown" } }),
        ],
      })?.reason,
    ).toBe("notInstalled");
  });

  it("lets a send through while the instance is still being checked", () => {
    expect(
      deriveProviderSendPreflight({
        instanceId: ProviderInstanceId.make("codex"),
        providers: [
          makeProvider({
            installed: false,
            status: "warning",
            auth: { status: "unknown" },
            statusReason: "provider_probe_pending",
          }),
        ],
      }),
    ).toBeNull();
  });

  it("offers sign-in for an agent that signs in through the browser", () => {
    // Antigravity has no login command; its Google sign-in runs in the agent.
    expect(
      deriveProviderSendPreflight({
        instanceId: ProviderInstanceId.make("antigravity"),
        providers: [
          makeProvider({
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: ProviderDriverKind.make("antigravity"),
            auth: { status: "unauthenticated" },
            status: "warning",
          }),
        ],
      }),
    ).toMatchObject({ reason: "notAuthenticated", canSignIn: true });
  });

  it("lets a usable instance through", () => {
    expect(
      deriveProviderSendPreflight({
        instanceId: ProviderInstanceId.make("codex"),
        providers: [makeProvider()],
      }),
    ).toBeNull();
  });

  it("stays out of the way when the provider snapshot cannot judge auth", () => {
    expect(
      deriveProviderSendPreflight({
        instanceId: ProviderInstanceId.make("codex"),
        providers: [makeProvider({ auth: { status: "unknown" } })],
      }),
    ).toBeNull();
  });

  it("never interrupts on a selection it has no snapshot for", () => {
    expect(
      deriveProviderSendPreflight({
        instanceId: ProviderInstanceId.make("codex-personal"),
        providers: [makeProvider({ auth: { status: "unauthenticated" } })],
      }),
    ).toBeNull();
    expect(deriveProviderSendPreflight({ instanceId: null, providers: [] })).toBeNull();
  });
});

describe("resolveThreadBranchToRecord", () => {
  const thread = { branch: "feature/one", worktreePath: "C:/wt/one" };

  it("records the branch the thread's own worktree moved to", () => {
    expect(
      resolveThreadBranchToRecord({
        thread,
        cwd: "C:\\wt\\one\\apps\\web",
        checkoutRef: "feature/two",
      }),
    ).toBe("feature/two");
    expect(
      resolveThreadBranchToRecord({
        thread: { branch: null, worktreePath: "/wt/one" },
        cwd: "/wt/one",
        checkoutRef: "feature/two",
      }),
    ).toBe("feature/two");
  });

  it("stays quiet where the checkout is shared, unchanged, elsewhere, detached, or temporary", () => {
    expect(
      resolveThreadBranchToRecord({
        thread: { ...thread, worktreePath: null },
        cwd: "C:/repo",
        checkoutRef: "feature/two",
      }),
    ).toBeNull();
    expect(
      resolveThreadBranchToRecord({ thread, cwd: "C:/wt/one", checkoutRef: "feature/one" }),
    ).toBeNull();
    expect(
      resolveThreadBranchToRecord({ thread, cwd: "C:/other/repo", checkoutRef: "feature/two" }),
    ).toBeNull();
    expect(resolveThreadBranchToRecord({ thread, cwd: "C:/wt/one", checkoutRef: null })).toBeNull();
    expect(
      resolveThreadBranchToRecord({
        thread,
        cwd: "C:/wt/one",
        checkoutRef: buildTemporaryWorktreeBranchName(),
      }),
    ).toBeNull();
    expect(
      resolveThreadBranchToRecord({
        thread: { ...thread, branch: buildTemporaryWorktreeBranchName() },
        cwd: "C:/wt/one",
        checkoutRef: "feature/two",
      }),
    ).toBeNull();
  });

  it("follows the owner's rename for a guest still on the temporary name", () => {
    // Nothing renames a branch for a guest, so only this catches it up.
    expect(
      resolveThreadBranchToRecord({
        thread: {
          ...thread,
          branch: buildTemporaryWorktreeBranchName(),
          worktreeOrigin: { kind: "thread", threadId: ThreadId.make("thread-coder") },
        },
        cwd: "C:/wt/one",
        checkoutRef: "feature/two",
      }),
    ).toBe("feature/two");
  });
});

describe("createUpwardScrollDetector", () => {
  const at = (scrollOffset: number, contentLength = 5_000) => ({
    scrollOffset,
    viewportLength: 800,
    contentLength,
  });

  it("notices the reader scrolling up away from the end, slow scrolls included", () => {
    const detector = createUpwardScrollDetector();
    detector.observe(at(4_200));
    expect(detector.observe(at(4_199.5))).toBe(false);
    expect(detector.observe(at(4_100))).toBe(true);
  });

  it("ignores following, streaming growth and content that got shorter", () => {
    const detector = createUpwardScrollDetector();
    detector.observe(at(4_200));
    expect(detector.observe(at(4_400, 5_200))).toBe(false);
    // A fold closing clamps the offset up the page; that is not the reader.
    expect(detector.observe(at(3_900, 4_700))).toBe(false);
  });

  it("ignores the list getting taller as a sent message lands, then hears the reader again", () => {
    const detector = createUpwardScrollDetector();
    detector.observe({ scrollOffset: 4_400, viewportLength: 600, contentLength: 5_000 });
    // The emptied message box gives the list 200px, and the new message adds 300px.
    expect(detector.observe(at(4_200, 5_300))).toBe(false);
    expect(detector.observe(at(4_500, 5_300))).toBe(false);
    expect(detector.observe(at(4_400, 5_300))).toBe(true);
  });

  it("ignores a small move that stays at the end", () => {
    const detector = createUpwardScrollDetector();
    detector.observe(at(4_200));
    expect(detector.observe(at(4_190))).toBe(false);
  });
});

describe("a chat's derivations remembered per thread", () => {
  const activity = (
    overrides: Pick<OrchestrationThreadActivity, "id" | "kind" | "summary" | "tone" | "payload"> & {
      readonly turnId?: string;
    },
  ): OrchestrationThreadActivity => ({
    ...overrides,
    turnId: overrides.turnId ? TurnId.make(overrides.turnId) : null,
    createdAt: "2026-10-15T00:00:01.000Z",
  });

  it("derives a thread's steps again when only its active turn changes", () => {
    const activities = [
      activity({
        id: EventId.make("buffering"),
        kind: "provider.model.safety-buffering",
        summary: "Additional safety checks",
        tone: "thinking",
        payload: { showBufferingUi: true, status: "inProgress" },
        turnId: "turn-1",
      }),
    ];
    const turnOne = TurnId.make("turn-1");
    const steps = (activeTurnId: TurnId | null) =>
      deriveThreadWorkLogEntries("environment-local:thread-1", activities, activeTurnId);

    expect(steps(turnOne)).toEqual(deriveWorkLogEntries(activities, turnOne));
    expect(steps(turnOne)).toHaveLength(1);
    // The turn ends with the same activities array: the buffering row goes.
    expect(steps(null)).toEqual([]);
    expect(steps(TurnId.make("turn-2"))).toEqual([]);
    expect(steps(turnOne)).toHaveLength(1);
  });

  it("places steps that arrive later into the same messages' timeline", () => {
    const messages: ChatMessage[] = [
      {
        id: MessageId.make("message-1"),
        role: "user",
        text: "Read the config",
        createdAt: "2026-10-15T00:00:00.000Z",
        streaming: false,
      },
    ];
    // Steps of an older turn, fetched once the reader scrolls back to it.
    const fetchedSteps = deriveWorkLogEntries([
      activity({
        id: EventId.make("read"),
        kind: "tool.completed",
        summary: "Read file",
        tone: "tool",
        payload: { itemType: "dynamic_tool_call", title: "Read file" },
      }),
    ]);
    const kinds = (workEntries: typeof fetchedSteps) =>
      deriveThreadTimelineEntries(
        "environment-local:thread-1",
        messages,
        [],
        workEntries,
        [],
        [],
        [],
        [],
        [],
        [],
        [],
      ).map((entry) => entry.kind);

    expect(kinds([])).toEqual(["message"]);
    expect(kinds(fetchedSteps)).toEqual(["message", "work"]);
  });
});

describe("goalSavesModelPick", () => {
  const codex = ProviderInstanceId.make("codex");
  const work = ProviderInstanceId.make("codex_work");

  it.each([
    { change: "a new goal", hasGoal: false, status: undefined, picked: work, saves: true },
    { change: "a resume", hasGoal: true, status: "active", picked: codex, saves: true },
    {
      change: "a resume with another account picked",
      hasGoal: true,
      status: "active",
      picked: work,
      saves: false,
    },
    { change: "a pause", hasGoal: true, status: "paused", picked: codex, saves: false },
    {
      change: "an edit that starts nothing",
      hasGoal: true,
      status: undefined,
      picked: codex,
      saves: false,
    },
  ] as const)("$change: $saves", ({ hasGoal, status, picked, saves }) => {
    expect(
      goalSavesModelPick({ hasGoal, status, pickedInstanceId: picked, goalInstanceId: codex }),
    ).toBe(saves);
  });
});
