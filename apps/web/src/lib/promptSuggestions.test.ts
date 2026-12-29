import { describe, expect, it } from "vite-plus/test";
import {
  ChildRequestId,
  EventId,
  MessageId,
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
  resolveRoomFallbackSuggestionTurnId,
  type RoomSuggestionMessage,
  selectPromptSuggestion,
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
    id: MessageId.make("message"),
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
