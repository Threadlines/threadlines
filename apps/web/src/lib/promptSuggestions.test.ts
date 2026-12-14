import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  ChildRequestId,
  EventId,
  type OrchestrationThreadActivity,
  ProviderDriverKind,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";

import {
  deriveLatestPromptSuggestion,
  type PromptSuggestionSelectionInput,
  PROMPT_SUGGESTION_SWEEP,
  resolvePromptSuggestionView,
  resolveRoomFallbackSuggestionTurnId,
  type RoomSuggestionMessage,
  selectPromptSuggestion,
  startPromptSuggestionSweeps,
} from "./promptSuggestions";
import { roomTurnOwners } from "../rooms";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");

function makeActivity(
  id: string,
  kind: string,
  payload: unknown,
  turnId: string | null = "turn-1",
): OrchestrationThreadActivity {
  return {
    id: EventId.make(id),
    tone: "info",
    kind,
    summary: kind,
    payload,
    turnId: turnId === null ? null : TurnId.make(turnId),
    createdAt: "2026-03-23T00:00:00.000Z",
  };
}

describe("promptSuggestions", () => {
  it("derives the latest prompt suggestion", () => {
    expect(
      deriveLatestPromptSuggestion([
        makeActivity("activity-1", "prompt-suggestion.updated", {
          suggestion: "Add tests.",
        }),
        makeActivity("activity-2", "tool.started", {}),
        makeActivity("activity-3", "prompt-suggestion.updated", {
          suggestion: "run the test suite.",
        }),
      ])?.text,
    ).toBe("run the test suite.");
  });

  it("can scope suggestions to the latest turn", () => {
    expect(
      deriveLatestPromptSuggestion(
        [
          makeActivity("activity-1", "prompt-suggestion.updated", {
            suggestion: "Old suggestion.",
          }),
          makeActivity(
            "activity-2",
            "prompt-suggestion.updated",
            {
              suggestion: "New suggestion.",
            },
            "turn-2",
          ),
        ],
        { turnId: TurnId.make("turn-1") },
      )?.text,
    ).toBe("Old suggestion.");
  });

  it("ignores blank or malformed suggestions", () => {
    expect(
      deriveLatestPromptSuggestion([
        makeActivity("activity-1", "prompt-suggestion.updated", {
          suggestion: "   ",
        }),
        makeActivity("activity-2", "prompt-suggestion.updated", {}),
      ]),
    ).toBeNull();
  });

  it("withdraws an earlier suggestion when a newer activity carries null", () => {
    expect(
      deriveLatestPromptSuggestion([
        makeActivity("activity-1", "prompt-suggestion.updated", {
          suggestion: "Run the tests.",
          provider: "antigravity",
        }),
        makeActivity("activity-2", "prompt-suggestion.updated", {
          suggestion: null,
          provider: "antigravity",
        }),
      ]),
    ).toBeNull();
  });

  it("surfaces suggestions for OpenCode and community ACP drivers", () => {
    const opencode = ProviderDriverKind.make("opencode");
    const communityAcp = ProviderDriverKind.make("acpRegistry");
    expect(
      selectPromptSuggestion({
        recipientDriverKind: opencode,
        phase: "ready",
        sideAnswerInProgress: false,
        isSendBusy: false,
        hasComposerApproval: false,
        pendingUserInputCount: 0,
        showPlanFollowUpPrompt: false,
        queuedMessageCount: 0,
        latestTurn: { turnId: TurnId.make("turn-1"), state: "completed" },
        dismissedTurnId: null,
        activities: [
          makeActivity("activity-oc", "prompt-suggestion.updated", {
            suggestion: "run the tests",
            provider: opencode,
          }),
        ],
      }),
    ).toEqual({ id: "activity-oc", text: "run the tests" });

    expect(
      selectPromptSuggestion({
        recipientDriverKind: communityAcp,
        phase: "ready",
        sideAnswerInProgress: false,
        isSendBusy: false,
        hasComposerApproval: false,
        pendingUserInputCount: 0,
        showPlanFollowUpPrompt: false,
        queuedMessageCount: 0,
        latestTurn: { turnId: TurnId.make("turn-1"), state: "completed" },
        dismissedTurnId: null,
        activities: [
          makeActivity("activity-acp", "prompt-suggestion.updated", {
            suggestion: "check git diff",
            provider: communityAcp,
          }),
        ],
      }),
    ).toEqual({ id: "activity-acp", text: "check git diff" });
  });
});

describe("selectPromptSuggestion", () => {
  function makeInput(
    overrides?: Partial<PromptSuggestionSelectionInput>,
  ): PromptSuggestionSelectionInput {
    return {
      recipientDriverKind: CLAUDE,
      phase: "ready",
      sideAnswerInProgress: false,
      isSendBusy: false,
      hasComposerApproval: false,
      pendingUserInputCount: 0,
      showPlanFollowUpPrompt: false,
      queuedMessageCount: 0,
      latestTurn: { turnId: TurnId.make("turn-1"), state: "completed" },
      dismissedTurnId: null,
      activities: [
        makeActivity("activity-1", "prompt-suggestion.updated", { suggestion: "Add tests." }),
      ],
      ...overrides,
    };
  }

  it("surfaces the suggestion for a completed turn on an idle, empty composer", () => {
    expect(selectPromptSuggestion(makeInput())).toEqual({
      id: "activity-1",
      text: "Add tests.",
    });
  });

  it("shows a suggestion only while the next message goes to the kind of agent that made it", () => {
    // Recorded before the provider was stamped: only Claude made those.
    expect(selectPromptSuggestion(makeInput({ recipientDriverKind: CODEX }))).toBeNull();

    const fromCodex = [
      makeActivity("activity-codex", "prompt-suggestion.updated", {
        suggestion: "Ship it.",
        provider: "codex",
      }),
    ];
    expect(
      selectPromptSuggestion(makeInput({ activities: fromCodex, recipientDriverKind: CODEX }))
        ?.text,
    ).toBe("Ship it.");
    expect(
      selectPromptSuggestion(makeInput({ activities: fromCodex, recipientDriverKind: CLAUDE })),
    ).toBeNull();
    // Turned off in Settings: the ones already made hide too.
    expect(
      selectPromptSuggestion(
        makeInput({
          activities: fromCodex,
          recipientDriverKind: CODEX,
          recipientSuggestionsOff: true,
        }),
      ),
    ).toBeNull();
  });

  it("in a room, shows only the suggestion of the agent the next message goes to", () => {
    const activities = [
      makeActivity("activity-own", "prompt-suggestion.updated", { suggestion: "Add tests." }),
      {
        ...makeActivity("activity-other", "prompt-suggestion.updated", {
          suggestion: "Make a PR.",
        }),
        participantId: ThreadParticipantId.make("agent-2"),
      },
    ];
    const fromAgent = (participantId: string | null) => (activity: OrchestrationThreadActivity) =>
      (activity.participantId ?? null) === participantId;

    expect(
      selectPromptSuggestion(makeInput({ activities, isFromRecipient: fromAgent("agent-2") }))
        ?.text,
    ).toBe("Make a PR.");
    expect(
      selectPromptSuggestion(makeInput({ activities, isFromRecipient: fromAgent(null) }))?.text,
    ).toBe("Add tests.");
    expect(
      selectPromptSuggestion(makeInput({ activities, isFromRecipient: fromAgent("agent-3") })),
    ).toBeNull();
  });

  it("uses fallbackTurnId in a room when another agent ran the latest turn and dismisses per target turn", () => {
    const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
    const astraId = ThreadParticipantId.make("agent-astra");
    const geminiTurn = TurnId.make("turn-gemini");
    const astraTurn = TurnId.make("turn-astra");
    const activities = [
      makeActivity(
        "activity-gemini",
        "prompt-suggestion.updated",
        { suggestion: "Open a PR for fix/windows-browser-capture.", provider: "antigravity" },
        geminiTurn,
      ),
      {
        ...makeActivity(
          "activity-astra",
          "prompt-suggestion.updated",
          { suggestion: "Run the smoke tests.", provider: "codex" },
          astraTurn,
        ),
        participantId: astraId,
      },
    ];
    const fromAgent =
      (participantId: ThreadParticipantId | null) => (activity: OrchestrationThreadActivity) =>
        (activity.participantId ?? null) === participantId;

    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: ANTIGRAVITY,
          isFromRecipient: fromAgent(null),
          latestTurn: { turnId: astraTurn, state: "completed" },
          fallbackTurnId: geminiTurn,
          activities,
        }),
      ),
    ).toEqual({
      id: "activity-gemini",
      text: "Open a PR for fix/windows-browser-capture.",
    });

    // Dismissing Gemini's fallback turn hides Gemini's suggestion without hiding Astra's.
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: ANTIGRAVITY,
          isFromRecipient: fromAgent(null),
          latestTurn: { turnId: astraTurn, state: "completed" },
          fallbackTurnId: geminiTurn,
          dismissedTurnId: geminiTurn,
          activities,
        }),
      ),
    ).toBeNull();
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: CODEX,
          isFromRecipient: fromAgent(astraId),
          latestTurn: { turnId: astraTurn, state: "completed" },
          fallbackTurnId: null,
          dismissedTurnId: geminiTurn,
          activities,
        }),
      )?.text,
    ).toBe("Run the smoke tests.");

    // Dismissing both turns keeps both hidden when switching back and forth.
    const bothDismissed = new Set([geminiTurn, astraTurn]);
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: ANTIGRAVITY,
          isFromRecipient: fromAgent(null),
          latestTurn: { turnId: astraTurn, state: "completed" },
          fallbackTurnId: geminiTurn,
          dismissedTurnId: null,
          dismissedTurnIds: bothDismissed,
          activities,
        }),
      ),
    ).toBeNull();
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: CODEX,
          isFromRecipient: fromAgent(astraId),
          latestTurn: { turnId: astraTurn, state: "completed" },
          fallbackTurnId: null,
          dismissedTurnId: null,
          dismissedTurnIds: bothDismissed,
          activities,
        }),
      ),
    ).toBeNull();

    // If Astra's intervening turn failed or was interrupted, Gemini's fallback still shows;
    // while Astra's own turn is still running or when addressing Astra directly, nothing shows.
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: ANTIGRAVITY,
          isFromRecipient: fromAgent(null),
          latestTurn: { turnId: astraTurn, state: "error" },
          fallbackTurnId: geminiTurn,
          activities,
        }),
      )?.text,
    ).toBe("Open a PR for fix/windows-browser-capture.");
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: ANTIGRAVITY,
          isFromRecipient: fromAgent(null),
          latestTurn: { turnId: astraTurn, state: "interrupted" },
          fallbackTurnId: geminiTurn,
          activities,
        }),
      )?.text,
    ).toBe("Open a PR for fix/windows-browser-capture.");
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: ANTIGRAVITY,
          isFromRecipient: fromAgent(null),
          latestTurn: { turnId: astraTurn, state: "running" },
          fallbackTurnId: geminiTurn,
          activities,
        }),
      ),
    ).toBeNull();
    expect(
      selectPromptSuggestion(
        makeInput({
          recipientDriverKind: CODEX,
          isFromRecipient: fromAgent(astraId),
          latestTurn: { turnId: astraTurn, state: "error" },
          fallbackTurnId: null,
          activities,
        }),
      ),
    ).toBeNull();
  });

  it.each([
    ["running phase", { phase: "running" } as const],
    ["a side answer in a room", { sideAnswerInProgress: true }],
    ["send in flight", { isSendBusy: true }],
    ["pending approval", { hasComposerApproval: true }],
    ["pending user input", { pendingUserInputCount: 1 }],
    ["plan follow-up", { showPlanFollowUpPrompt: true }],
    ["queued messages", { queuedMessageCount: 1 }],
  ])("hides the suggestion during %s", (_label, overrides) => {
    expect(selectPromptSuggestion(makeInput(overrides))).toBeNull();
  });

  it("hides the suggestion until the latest turn has completed", () => {
    expect(
      selectPromptSuggestion(
        makeInput({ latestTurn: { turnId: TurnId.make("turn-1"), state: "running" } }),
      ),
    ).toBeNull();
  });

  it("hides the suggestion the user already responded to, even once the composer empties", () => {
    // Reproduces the post-submit flash: composer is empty again and the dispatch
    // has been acknowledged (isSendBusy false), but the next turn has not yet
    // registered so the latest turn is still the dismissed completed one.
    expect(
      selectPromptSuggestion(makeInput({ dismissedTurnId: TurnId.make("turn-1") })),
    ).toBeNull();
  });

  it("surfaces a fresh suggestion once a newer turn completes", () => {
    expect(
      selectPromptSuggestion(
        makeInput({
          latestTurn: { turnId: TurnId.make("turn-2"), state: "completed" },
          dismissedTurnId: TurnId.make("turn-1"),
          activities: [
            makeActivity(
              "activity-2",
              "prompt-suggestion.updated",
              { suggestion: "Ship it." },
              "turn-2",
            ),
          ],
        }),
      )?.text,
    ).toBe("Ship it.");
  });
});

describe("resolveRoomFallbackSuggestionTurnId", () => {
  const astraId = ThreadParticipantId.make("agent-astra");
  const childReport = {
    threadId: ThreadId.make("child-1"),
    requestId: ChildRequestId.make("req-1"),
    kind: "report" as const,
  };
  const msg = (
    overrides: Partial<RoomSuggestionMessage> & { readonly role: "user" | "assistant" | "system" },
  ): RoomSuggestionMessage => ({
    streaming: false,
    ...overrides,
  });

  const resolve = (
    messages: ReadonlyArray<RoomSuggestionMessage>,
    options: {
      readonly recipientAgentId: ThreadParticipantId | null;
      readonly latestTurnId: TurnId;
      readonly sessionParticipantId: ThreadParticipantId | null;
    },
  ) =>
    resolveRoomFallbackSuggestionTurnId({
      messages,
      turnOwners: roomTurnOwners(messages),
      ...options,
    });

  it("falls back to Gemini's latest completed turn after Astra answered a child-thread report", () => {
    const geminiTurn = TurnId.make("turn-gemini");
    const astraTurn = TurnId.make("turn-astra");
    const messages = [
      msg({ role: "user" }),
      msg({ role: "assistant", turnId: geminiTurn }),
      msg({ role: "user", participantId: astraId, fromThread: childReport }),
      msg({ role: "assistant", participantId: astraId, turnId: astraTurn }),
    ];

    expect(
      resolve(messages, {
        recipientAgentId: null,
        latestTurnId: astraTurn,
        sessionParticipantId: astraId,
      }),
    ).toBe(geminiTurn);
  });

  it("falls back to an added participant's turn when the thread's own agent answered a room reply", () => {
    const astraTurn = TurnId.make("turn-astra");
    const geminiTurn = TurnId.make("turn-gemini");
    const messages = [
      msg({ role: "user", participantId: astraId }),
      msg({ role: "assistant", participantId: astraId, turnId: astraTurn }),
      msg({ role: "user", fromAgent: { participantId: astraId }, requestKind: "reply" }),
      msg({ role: "assistant", turnId: geminiTurn }),
    ];

    expect(
      resolve(messages, {
        recipientAgentId: astraId,
        latestTurnId: geminiTurn,
        sessionParticipantId: null,
      }),
    ).toBe(astraTurn);
  });

  it("returns null when the latest turn already belongs to the addressed agent", () => {
    const geminiTurn1 = TurnId.make("turn-gemini-1");
    const geminiTurn2 = TurnId.make("turn-gemini-2");
    const messages = [
      msg({ role: "user" }),
      msg({ role: "assistant", turnId: geminiTurn1 }),
      msg({ role: "user" }),
    ];

    // Even if geminiTurn2 produced no assistant message, session ownership prevents falling back to turn 1.
    expect(
      resolve(messages, {
        recipientAgentId: null,
        latestTurnId: geminiTurn2,
        sessionParticipantId: null,
      }),
    ).toBeNull();
  });

  it("returns null once a person sends a newer message or steers another agent", () => {
    const geminiTurn = TurnId.make("turn-gemini");
    const astraTurn = TurnId.make("turn-astra");

    const withUserMessageToAstra = [
      msg({ role: "user" }),
      msg({ role: "assistant", turnId: geminiTurn }),
      msg({ role: "user", participantId: astraId }),
      msg({ role: "assistant", participantId: astraId, turnId: astraTurn }),
    ];
    expect(
      resolve(withUserMessageToAstra, {
        recipientAgentId: null,
        latestTurnId: astraTurn,
        sessionParticipantId: astraId,
      }),
    ).toBeNull();

    const withPersonSteerIntoAstra = [
      msg({ role: "user" }),
      msg({ role: "assistant", turnId: geminiTurn }),
      msg({ role: "user", participantId: astraId, fromThread: childReport }),
      msg({ role: "assistant", participantId: astraId, turnId: astraTurn }),
      msg({ role: "user", participantId: astraId, turnId: astraTurn }),
    ];
    expect(
      resolve(withPersonSteerIntoAstra, {
        recipientAgentId: null,
        latestTurnId: astraTurn,
        sessionParticipantId: astraId,
      }),
    ).toBeNull();
  });

  it("still falls back when a person steered the recipient's own turn or side/cancelled messages intervened", () => {
    const geminiTurn = TurnId.make("turn-gemini");
    const astraTurn = TurnId.make("turn-astra");
    const messages = [
      msg({ role: "user" }),
      msg({ role: "assistant", turnId: geminiTurn }),
      msg({ role: "user", turnId: geminiTurn }),
      msg({ role: "user", sideTurnId: SideTurnId.make("side-1"), participantId: astraId }),
      msg({ role: "assistant", sideTurnId: SideTurnId.make("side-1"), participantId: astraId }),
      msg({ role: "user", notSent: true }),
      msg({ role: "user", requestKind: "reply", requestOutcome: "cancelled" }),
      msg({ role: "user", participantId: astraId, fromThread: childReport }),
      msg({ role: "assistant", participantId: astraId, turnId: astraTurn }),
    ];

    expect(
      resolve(messages, {
        recipientAgentId: null,
        latestTurnId: astraTurn,
        sessionParticipantId: astraId,
      }),
    ).toBe(geminiTurn);
  });

  it("returns null when the recipient had a newer prompt without an assistant reply or is still streaming", () => {
    const geminiTurn = TurnId.make("turn-gemini");
    const astraTurn = TurnId.make("turn-astra");

    const failedNewerPromptForGemini = [
      msg({ role: "user" }),
      msg({ role: "assistant", turnId: geminiTurn }),
      msg({ role: "user", fromThread: childReport }),
      msg({ role: "user", participantId: astraId, fromThread: childReport }),
      msg({ role: "assistant", participantId: astraId, turnId: astraTurn }),
    ];
    expect(
      resolve(failedNewerPromptForGemini, {
        recipientAgentId: null,
        latestTurnId: astraTurn,
        sessionParticipantId: astraId,
      }),
    ).toBeNull();

    const streamingGemini = [
      msg({ role: "user" }),
      msg({ role: "assistant", turnId: geminiTurn, streaming: true }),
      msg({ role: "user", participantId: astraId, fromThread: childReport }),
      msg({ role: "assistant", participantId: astraId, turnId: astraTurn }),
    ];
    expect(
      resolve(streamingGemini, {
        recipientAgentId: null,
        latestTurnId: astraTurn,
        sessionParticipantId: astraId,
      }),
    ).toBeNull();
  });
});

describe("resolvePromptSuggestionView", () => {
  const suggestion = "Add a test for midnight";
  const view = (prompt: string, cursor = prompt.length) =>
    resolvePromptSuggestionView({ prompt, cursor, suggestion });

  it("takes the hint's place in an empty box", () => {
    expect(view("")).toEqual({ kind: "placeholder" });
  });

  it("keeps the rest after the cursor while the typed text starts it, ignoring case", () => {
    expect(view("add a te")).toEqual({ kind: "completion", remainder: "st for midnight" });
    expect(view("Add a test ")).toEqual({ kind: "completion", remainder: "for midnight" });
  });

  it("goes away once the typed text leaves it, fills it, or the cursor moves back", () => {
    expect(view("Add a toast")).toBeNull();
    expect(view("Add a test for midnight")).toBeNull();
    expect(view("Add a te", 3)).toBeNull();
    expect(view("   ")).toBeNull();
  });

  it("never completes text the editor draws as chips or commands", () => {
    const resolve = (prompt: string, text: string) =>
      resolvePromptSuggestionView({ prompt, cursor: prompt.length, suggestion: text });
    expect(resolve("Look at @src", "Look at @src/app.ts")).toBeNull();
    expect(resolve("Use $rev", "Use $review on it")).toBeNull();
    expect(resolve("/comp", "/compact the thread")).toBeNull();
    expect(resolve("First\nsec", "First\nsecond line")).toBeNull();
  });
});

describe("startPromptSuggestionSweeps", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sweeps as the suggestion arrives, a few more times, then stops for good", () => {
    vi.useFakeTimers();
    const { durationMs, everyMs, times } = PROMPT_SUGGESTION_SWEEP;
    const starts: number[] = [];
    let sweeping = false;
    startPromptSuggestionSweeps((next) => {
      sweeping = next;
      if (next) starts.push(Date.now());
    });
    const arrivedAt = Date.now();

    // On right away, off once the sweep's CSS has run, still until the next.
    expect(sweeping).toBe(true);
    vi.advanceTimersByTime(durationMs);
    expect(sweeping).toBe(false);
    vi.advanceTimersByTime(everyMs - durationMs - 1);
    expect(sweeping).toBe(false);

    vi.advanceTimersByTime(everyMs * times * 2);
    expect(starts.map((at) => at - arrivedAt)).toEqual(
      Array.from({ length: times }, (_, index) => index * everyMs),
    );
    expect(sweeping).toBe(false);
    // Nothing left running: a suggestion that sits there never animates again.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops early when the suggestion goes away", () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const stop = startPromptSuggestionSweeps((next) => changes.push(next));
    stop();
    vi.advanceTimersByTime(PROMPT_SUGGESTION_SWEEP.everyMs * PROMPT_SUGGESTION_SWEEP.times);
    expect(changes).toEqual([true]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
