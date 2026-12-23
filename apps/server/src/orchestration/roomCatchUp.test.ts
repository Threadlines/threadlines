import {
  CheckpointRef,
  ChildRequestId,
  MessageId,
  OutsideAgentConnectionId,
  ProviderInstanceId,
  RoomAgentRequestId,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type OrchestrationMessage,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { sideAnswerReplyText } from "./agentRequestDecisions.ts";
import { buildRoomCatchUp, ROOM_JOIN_MESSAGE_COUNT, type RoomCatchUpInput } from "./roomCatchUp.ts";

const at = "2026-01-01T00:00:00.000Z";
const astraId = ThreadParticipantId.make("agent-astra");
const astra = {
  id: astraId,
  handle: "GPT-6 Astra",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
  joinedAt: at,
  leftAt: null,
};

let nextSequence = 0;
function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  participantId: ThreadParticipantId | null = null,
  extra: Partial<OrchestrationMessage> = {},
): OrchestrationMessage {
  nextSequence += 1;
  return {
    id: MessageId.make(id),
    eventSequence: nextSequence,
    role,
    text,
    ...(participantId !== null ? { participantId } : {}),
    turnId: null,
    streaming: false,
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}

const main = { cursor: null, lane: "main" } as const;

function thread(
  messages: ReadonlyArray<OrchestrationMessage>,
  overrides: Partial<RoomCatchUpInput["thread"]> = {},
): RoomCatchUpInput["thread"] {
  return {
    modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "fable-5-1" },
    participants: [astra],
    messages,
    checkpoints: [],
    ...overrides,
  };
}

describe("buildRoomCatchUp", () => {
  it("sends nothing in an ordinary thread", () => {
    const messages = [message("u1", "user", "hi"), message("u2", "user", "now")];
    expect(
      buildRoomCatchUp({
        thread: thread(messages, { participants: [] }),
        participantId: null,
        messageId: MessageId.make("u2"),
        ...main,
      }),
    ).toBeUndefined();
  });

  it("frames an invited review for the agent that asked, and nothing else, outside a room", () => {
    const guest = { ...astra, leftAt: at, guest: true };
    const requestId = RoomAgentRequestId.make("invite-1");
    const sideTurnId = SideTurnId.make("side-invite");
    const fromPrimary = { fromAgent: { participantId: null }, requestId };
    const messages = [
      message("u1", "user", "fix the retry"),
      message("a1", "assistant", "Fixed it."),
      message("i1", "user", "Check the retry.", astraId, {
        ...fromPrimary,
        requestKind: "invite",
      }),
      message("r1", "user", "Check the retry.", astraId, {
        ...fromPrimary,
        requestKind: "review",
        sideTurnId,
      }),
      message("s1", "assistant", "The backoff never caps.", astraId, { sideTurnId }),
      message("reply", "user", "The backoff never caps.", null, {
        fromAgent: { participantId: astraId },
        requestId,
        requestKind: "reply",
      }),
    ];
    const catchUp = buildRoomCatchUp({
      thread: thread(messages, { participants: [guest] }),
      participantId: null,
      messageId: MessageId.make("reply"),
      ...main,
    });
    expect(catchUp?.note).toBe(
      "The message below is GPT-6 Astra (gpt-6-astra)'s independent review, which you asked for. It saw none of this conversation, only your request and the changes.",
    );
    // The user's own messages carry no note at all.
    expect(
      buildRoomCatchUp({
        thread: thread([...messages, message("u2", "user", "thanks")], { participants: [guest] }),
        participantId: null,
        messageId: MessageId.make("u2"),
        ...main,
      })?.note,
    ).toBeUndefined();
  });

  it("tells an agent what the others said and changed since it last took part", () => {
    const messages = [
      message("u1", "user", "fix the reconnect bug"),
      message("a1", "assistant", "Fixed it."),
      message("u2", "user", "review Fable's change", astraId),
      message("a2", "assistant", "One ordering issue remains.", astraId),
      message("u3", "user", "what did astra find?"),
    ];
    const catchUp = buildRoomCatchUp({
      thread: thread(messages, {
        checkpoints: [
          {
            turnId: TurnId.make("turn-astra"),
            checkpointTurnCount: 2,
            checkpointRef: CheckpointRef.make("ref-2"),
            status: "ready",
            files: [{ path: "connection.ts", kind: "modified", additions: 4, deletions: 1 }],
            assistantMessageId: MessageId.make("a2"),
            completedAt: at,
          },
        ],
      }),
      participantId: null,
      messageId: MessageId.make("u3"),
      ...main,
    });
    const note = catchUp?.note;

    expect(note).toContain("since you were last caught up");
    expect(note).toContain("User, to GPT-6 Astra (gpt-6-astra):\nreview Fable's change");
    expect(note).toContain("GPT-6 Astra (gpt-6-astra):\nOne ordering issue remains.");
    expect(note).toContain("connection.ts +4 -1");
    // The agent's own earlier words, and the message being sent, are not repeated.
    expect(note).not.toContain("Fixed it.");
    expect(note).not.toContain("what did astra find?");
    // What the other agent said and did is told apart from the user's messages.
    expect(catchUp?.agentTexts).toEqual([
      { text: expect.stringMatching(/^User, to /u) },
      {
        from: "GPT-6 Astra (gpt-6-astra)",
        text: "GPT-6 Astra (gpt-6-astra):\nOne ordering issue remains.\nFiles changed in that turn:\n  connection.ts +4 -1",
      },
    ]);
  });

  it("introduces every agent by the name the user gave it", () => {
    const messages = [
      message("u1", "user", "look into the retry cap", astraId),
      message("a1", "assistant", "It is off by one.", astraId),
      message("u2", "user", "Reviewer found something, check it"),
    ];
    const note = buildRoomCatchUp({
      thread: thread(messages, {
        agentRole: "Researcher",
        participants: [{ ...astra, role: "Reviewer" }],
      }),
      participantId: null,
      messageId: MessageId.make("u2"),
      ...main,
    })?.note;
    expect(note).toContain(`You are the thread's own agent, "Researcher" (fable-5-1).`);
    expect(note).toContain(`GPT-6 Astra, "Reviewer" (gpt-6-astra):\nIt is off by one.`);
  });

  it("sends nothing to an agent that is already up to date", () => {
    const messages = [
      message("u1", "user", "review", astraId),
      message("a1", "assistant", "Done.", astraId),
      message("u2", "user", "and the tests?", astraId),
    ];
    expect(
      buildRoomCatchUp({
        thread: thread(messages),
        participantId: astraId,
        messageId: MessageId.make("u2"),
        ...main,
      })?.note,
    ).toBeUndefined();
  });

  it("names the message a joining agent can read when a note clips it", () => {
    const input = {
      thread: thread([
        message("long-reply", "assistant", "x".repeat(3000) + "ending"),
        message("now", "user", "Check that answer", astraId),
      ]),
      participantId: astraId,
      messageId: MessageId.make("now"),
      ...main,
    };
    const note = buildRoomCatchUp({ ...input, hasHistoryTool: true })?.note;
    expect(note).toContain('room_history using messageId "long-reply"');
    expect(note).not.toContain("ending");
    const withoutTools = buildRoomCatchUp(input)?.note;
    expect(withoutTools).toContain("[clipped]");
    expect(withoutTools).not.toContain("room_history");
  });

  it("gives a late joiner the recent messages and says how many were left out", () => {
    const messages = [
      ...Array.from({ length: ROOM_JOIN_MESSAGE_COUNT + 3 }, (_, index) =>
        message(`m${index}`, index % 2 === 0 ? "user" : "assistant", `message ${index}`),
      ),
      message("now", "user", "astra, take a look", astraId),
    ];
    const note = buildRoomCatchUp({
      thread: thread(messages),
      participantId: astraId,
      messageId: MessageId.make("now"),
      ...main,
    })?.note;

    expect(note).toContain("You were just brought into this thread.");
    expect(note).toContain("(3 earlier messages left out.)");
    expect(note).not.toContain("message 2\n");
    expect(note).toContain(`message ${ROOM_JOIN_MESSAGE_COUNT + 2}`);
  });

  it("leaves a pass or an outside agent's message that never ran out of a joining agent's note", () => {
    const ceiling = { runtimeMode: "approval-required", interactionMode: "default" } as const;
    const outside = {
      connectionId: OutsideAgentConnectionId.make("connection-1"),
      name: "Claude Code",
    };
    const pass = (id: string, text: string, extra: Partial<OrchestrationMessage> = {}) =>
      message(id, "user", text, null, {
        fromThread: {
          threadId: ThreadId.make("lead"),
          requestId: ChildRequestId.make(`request-${id}`),
          kind: "request",
          ceiling,
        },
        ...extra,
      });
    const note = buildRoomCatchUp({
      thread: thread(
        [
          pass("ran", "passed on and done"),
          pass("refused", "passed on, refused at its ceiling", { notSent: true }),
          pass("waiting", "passed on, still waiting"),
          message("outside-ran", "user", "outside agent, ran", null, { fromOutside: outside }),
          message("outside-refused", "user", "outside agent, never ran", null, {
            fromOutside: outside,
            notSent: true,
          }),
          message("now", "user", "astra, take a look", astraId),
        ],
        { queuedFollowUps: [{ messageId: "waiting" }] },
      ),
      participantId: astraId,
      messageId: MessageId.make("now"),
      ...main,
    })?.note;

    expect(note).toContain("passed on and done");
    expect(note).not.toContain("refused at its ceiling");
    expect(note).not.toContain("still waiting");
    expect(note).toContain("outside agent, ran");
    expect(note).not.toContain("outside agent, never ran");
  });

  it("delivers a side exchange that landed before the agent's own reply", () => {
    const sideTurnId = SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70");
    const messages = [
      message("u1", "user", "fix the reconnect bug"),
      message("s1", "user", "is that approach safe?", astraId, { sideTurnId }),
      message("s2", "assistant", "Mostly; watch the retry cap.", astraId, { sideTurnId }),
      message("a1", "assistant", "Fixed it."),
      message("u2", "user", "and now?"),
    ];
    const caughtUp = buildRoomCatchUp({
      thread: thread(messages),
      participantId: null,
      messageId: MessageId.make("u2"),
      // It was told everything up to its last turn's start.
      cursor: {
        conversationId: "c1",
        throughSequence: messages[0]!.eventSequence!,
        partialMessageIds: [],
      },
      lane: "main",
    });

    expect(caughtUp?.note).toContain("(asked on the side):\nis that approach safe?");
    expect(caughtUp?.note).toContain("(answering on the side):\nMostly; watch the retry cap.");
    expect(caughtUp?.note).not.toContain("Fixed it.");
    expect(caughtUp?.cursor.throughSequence).toBe(messages[3]!.eventSequence);
  });

  it("sends a reply again in full once it has finished streaming", () => {
    const messages = [
      message("u1", "user", "review it", astraId),
      message(
        "a1",
        "assistant",
        "One ordering issue remains, and the retry cap is off by one.",
        astraId,
      ),
      message("u2", "user", "what did astra find?"),
    ];
    const caughtUp = buildRoomCatchUp({
      thread: thread(messages),
      participantId: null,
      messageId: MessageId.make("u2"),
      cursor: {
        conversationId: "c1",
        throughSequence: messages[1]!.eventSequence!,
        partialMessageIds: [MessageId.make("a1")],
      },
      lane: "main",
    });

    expect(caughtUp?.note).toContain(
      "(finished since you last saw it):\nOne ordering issue remains",
    );
    expect(caughtUp?.cursor.partialMessageIds).toEqual([]);
  });
  it("says which agent asked, and frames a hand-off as coming from that agent", () => {
    const handOff = message("h1", "user", "Fix the retry tests.", astraId, {
      fromAgent: { participantId: null },
      requestKind: "hand_off",
    });
    const messages = [
      message("u1", "user", "fix retry, then have astra review it"),
      message("t1", "user", "Continue where you left off.", null, { trigger: "serverRestart" }),
      message("r1", "user", "Review the retry change.", astraId, {
        fromAgent: { participantId: null },
        requestKind: "review",
        sideTurnId: SideTurnId.make("side-review"),
      }),
      handOff,
    ];
    const catchUp = buildRoomCatchUp({
      thread: thread(messages),
      participantId: astraId,
      messageId: handOff.id,
      ...main,
    });
    const note = catchUp?.note;
    expect(note).toContain("asked GPT-6 Astra (gpt-6-astra) for an independent review");
    expect(catchUp?.agentTexts).toEqual([
      { text: expect.stringMatching(/^User, to /u) },
      { from: "Threadlines", text: expect.stringMatching(/^Threadlines, to /u) },
      {
        from: "the thread's own agent (fable-5-1)",
        text: expect.stringMatching(/asked GPT-6 Astra .*:\nReview the retry change\.$/u),
      },
    ]);
    // The turn itself came from another agent, and says so.
    expect(note).toContain("handing this turn to you on the user's behalf");
  });

  it("does not repeat a hand-off's reply in the note above it", () => {
    const messages = [
      message("u1", "user", "fix retry, then hand the tests to astra"),
      message("a1", "assistant", "Handing the tests to astra."),
      message("h1", "user", "Write the retry tests.", astraId, {
        fromAgent: { participantId: null },
        requestId: RoomAgentRequestId.make("hand-off-1"),
        requestKind: "hand_off",
      }),
      message("x1", "assistant", "Writing the tests now.", astraId),
      message("x2", "assistant", "Added retry.test.ts; all 4 tests pass.", astraId),
    ];
    const reply = message("reply-1", "user", "Added retry.test.ts; all 4 tests pass.", null, {
      fromAgent: { participantId: astraId },
      requestId: RoomAgentRequestId.make("hand-off-1"),
      requestKind: "reply",
    });
    const note = buildRoomCatchUp({
      thread: thread([...messages, reply]),
      participantId: null,
      messageId: reply.id,
      ...main,
    })?.note;
    expect(note).toContain("reply to the work you handed it");
    // Its progress notes are context; its last words are the message itself.
    expect(note).toContain("Writing the tests now.");
    expect(note).not.toContain("all 4 tests pass");
  });

  it("frames a review that outran its call as that review, without repeating it", () => {
    const requestId = RoomAgentRequestId.make("review-1");
    const sideTurnId = SideTurnId.make("side-review");
    // Progress notes first and the verdict last, longer than a reply carries.
    const answer = `I'll read the retry code first.\n\n${"x".repeat(30_000)}\n\nVerdict: the backoff never caps.`;
    const messages = [
      message("u1", "user", "fix retry"),
      message("r1", "user", "Review the retry fix.", astraId, {
        fromAgent: { participantId: null },
        requestId,
        requestKind: "review",
        sideTurnId,
      }),
      message("s1", "assistant", answer, astraId, { sideTurnId }),
    ];
    const reply = message("reply-1", "user", sideAnswerReplyText(answer), null, {
      fromAgent: { participantId: astraId },
      requestId,
      requestKind: "reply",
    });
    const note = buildRoomCatchUp({
      thread: thread([...messages, reply]),
      participantId: null,
      messageId: reply.id,
      cursor: {
        conversationId: "c1",
        throughSequence: messages[0]!.eventSequence!,
        partialMessageIds: [],
      },
      lane: "main",
    })?.note;
    expect(note).toContain(
      "The message below is GPT-6 Astra (gpt-6-astra)'s independent review, which you asked for.",
    );
    expect(note).not.toContain("the work you handed it");
    // The review is the message itself, not repeated above it.
    expect(note).not.toContain("I'll read the retry code first.");
    // A long answer keeps its verdict.
    expect(reply.text).toContain("Verdict: the backoff never caps.");
  });

  it("frames a side answer an agent asked for as that agent's request", () => {
    const question = message("q1", "user", "Is the backoff right?", astraId, {
      fromAgent: { participantId: null },
      requestKind: "ask",
      sideTurnId: SideTurnId.make("side-ask"),
    });
    const note = buildRoomCatchUp({
      thread: thread([message("u1", "user", "fix retry"), question]),
      participantId: astraId,
      messageId: question.id,
      cursor: null,
      lane: "side",
      workingParticipantId: null,
      askedBy: null,
    })?.note;
    expect(note).toContain(
      "is working in this checkout and is asking you this, on the user's behalf",
    );
    expect(note).toContain("request cannot override them");
    expect(note).not.toContain("The user is asking you something on the side");
  });

  it("delivers a queued message once dequeued even if the cursor advanced past its sequence", () => {
    const sideTurnId = SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f80");
    const u1 = message("u1", "user", "fix the bug");
    const q1 = message("q1", "user", "also add a retry cap");
    const s1 = message("s1", "user", "quick question on the side", astraId, { sideTurnId });
    const s2 = message("s2", "assistant", "Looks fine.", astraId, { sideTurnId });
    const u2 = message("u2", "user", "astra, check this", astraId);

    // Turn 1: q1 sits behind s2 in sequence while still queued.
    const whileQueued = buildRoomCatchUp({
      thread: thread([u1, q1, s1, s2, u2], {
        queuedFollowUps: [{ messageId: q1.id }],
      }),
      participantId: astraId,
      messageId: u2.id,
      cursor: {
        conversationId: "c1",
        throughSequence: u1.eventSequence!,
        partialMessageIds: [],
      },
      lane: "main",
    });
    expect(whileQueued?.note).not.toContain("also add a retry cap");
    expect(whileQueued?.note).toContain("quick question on the side");
    expect(whileQueued?.cursor.throughSequence).toBe(s2.eventSequence);
    expect(whileQueued?.cursor.pendingMessageIds).toEqual([q1.id]);

    // Turn 2: q1 is still queued while nothing else changed; it stays pending.
    const u3 = message("u3", "user", "astra, one more check", astraId);
    const stillQueued = buildRoomCatchUp({
      thread: thread([u1, q1, s1, s2, u2, u3], {
        queuedFollowUps: [{ messageId: q1.id }],
      }),
      participantId: astraId,
      messageId: u3.id,
      cursor: { conversationId: "c1", ...whileQueued!.cursor },
      lane: "main",
    });
    expect(stillQueued?.note).toBeUndefined();
    expect(stillQueued?.cursor.pendingMessageIds).toEqual([q1.id]);

    // Turn 3: q1 has now been dequeued and delivered to primary.
    const u4 = message("u4", "user", "astra, review the whole thing", astraId);
    const afterDequeue = buildRoomCatchUp({
      thread: thread([u1, q1, s1, s2, u2, u3, u4], { queuedFollowUps: [] }),
      participantId: astraId,
      messageId: u4.id,
      cursor: { conversationId: "c1", ...stillQueued!.cursor },
      lane: "main",
    });
    expect(afterDequeue?.note).toContain("also add a retry cap");
    expect(afterDequeue?.note).not.toContain("finished since you last saw it");
    expect(afterDequeue?.cursor.pendingMessageIds).toBeUndefined();
  });

  it("names the selected model in the side question and the next agent's catch-up", () => {
    const side = {
      sideTurnId: SideTurnId.make("side-model"),
      agentModels: { primary: { modelSelection: astra.modelSelection, nameIndex: 1 } },
    };
    const ask = message("ask", "user", "Which test?", null, side);
    const answer = message("answer", "assistant", "The first one.", null, side);
    const current = message("current", "user", "Run it.", astraId);
    const note = buildRoomCatchUp({
      thread: thread([ask]),
      participantId: null,
      messageId: ask.id,
      lane: "side",
      workingParticipantId: astraId,
      cursor: null,
    })?.note;
    expect(note).toContain("You are the thread's own agent (gpt-6-astra).");
    const later = buildRoomCatchUp({
      thread: thread([ask, answer, current]),
      participantId: astraId,
      messageId: current.id,
      ...main,
    })?.note;
    expect(later).toContain("the thread's own agent (gpt-6-astra) (asked on the side)");
    expect(later).toContain("the thread's own agent (gpt-6-astra) (answering on the side)");
  });

  it("keeps unsent hand-offs out of catch-up but preserves work that started before Stop", () => {
    const handOff = message("handoff", "user", "Replace the parser.", astraId, {
      requestKind: "hand_off",
      fromAgent: { participantId: null },
    });
    const later = message("later", "assistant", "Checking in.", astraId);
    const current = message("current", "user", "What happened?");
    const pending = buildRoomCatchUp({
      thread: thread([handOff, later, current], {
        agentRequests: { open: [{ requestMessageId: handOff.id, status: "pending" }] },
      }),
      participantId: null,
      messageId: current.id,
      ...main,
    });
    expect(pending?.note).not.toContain(handOff.text);
    expect(pending?.cursor.pendingMessageIds).toEqual([handOff.id]);
    const afterStop = (notSent?: true) =>
      buildRoomCatchUp({
        thread: thread([
          { ...handOff, requestOutcome: "stopped", ...(notSent ? { notSent } : {}) },
          later,
          current,
        ]),
        participantId: null,
        messageId: current.id,
        lane: "main",
        cursor: { conversationId: "c1", ...pending!.cursor },
      });
    const unsent = afterStop(true);
    expect(unsent?.note).toBeUndefined();
    expect(unsent?.cursor.pendingMessageIds).toBeUndefined();
    const interrupted = afterStop();
    expect(interrupted?.note).toContain("hand-off");
    expect(interrupted?.note).toContain("stopped");
    expect(interrupted?.note).toContain(handOff.text);
  });

  it("drops a pending queued message if it is later cancelled without running", () => {
    const u1 = message("u1", "user", "start");
    const q1 = message("q1", "user", "cancelled prompt");
    const a1 = message("a1", "assistant", "Done.");
    const u2 = message("u2", "user", "astra, next", astraId);

    const whileQueued = buildRoomCatchUp({
      thread: thread([u1, q1, a1, u2], { queuedFollowUps: [{ messageId: q1.id }] }),
      participantId: astraId,
      messageId: u2.id,
      cursor: {
        conversationId: "c1",
        throughSequence: u1.eventSequence!,
        partialMessageIds: [],
      },
      lane: "main",
    });
    expect(whileQueued?.cursor.pendingMessageIds).toEqual([q1.id]);

    const u3 = message("u3", "user", "astra, continue", astraId);
    const afterCancel = buildRoomCatchUp({
      thread: thread([u1, { ...q1, notSent: true }, a1, u2, u3], { queuedFollowUps: [] }),
      participantId: astraId,
      messageId: u3.id,
      cursor: { conversationId: "c1", ...whileQueued!.cursor },
      lane: "main",
    });
    expect(afterCancel?.note).toBeUndefined();
    expect(afterCancel?.cursor.pendingMessageIds).toBeUndefined();
  });

  it("delivers a whitespace-only streaming reply once it gains text even after the cursor moved past it", () => {
    const sideTurnId = SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f81");
    const u1 = message("u1", "user", "investigate");
    const a1Empty = message("a1", "assistant", "  \n", null, { streaming: true });
    const s1 = message("s1", "user", "meanwhile", astraId, { sideTurnId });
    const u2 = message("u2", "user", "astra, chime in", astraId);

    // Turn 1: a1 is streaming whitespace while s1 advances the cursor past a1.
    const whileEmpty = buildRoomCatchUp({
      thread: thread([u1, a1Empty, s1, u2]),
      participantId: astraId,
      messageId: u2.id,
      cursor: {
        conversationId: "c1",
        throughSequence: u1.eventSequence!,
        partialMessageIds: [],
      },
      lane: "main",
    });
    expect(whileEmpty?.cursor.throughSequence).toBe(s1.eventSequence);
    expect(whileEmpty?.cursor.partialMessageIds).toEqual([]);
    expect(whileEmpty?.cursor.pendingMessageIds).toEqual([a1Empty.id]);

    // Turn 2: a1 now has real text while still streaming (delivered for the first time,
    // not labeled "finished since you last saw it", and moves into partialMessageIds).
    const a1Streaming = { ...a1Empty, text: "  \nFound the race condition", streaming: true };
    const u3 = message("u3", "user", "astra, any thoughts?", astraId);
    const firstText = buildRoomCatchUp({
      thread: thread([u1, a1Streaming, s1, u2, u3]),
      participantId: astraId,
      messageId: u3.id,
      cursor: { conversationId: "c1", ...whileEmpty!.cursor },
      lane: "main",
    });
    expect(firstText?.note).toContain("(still finishing this reply):\nFound the race condition");
    expect(firstText?.note).not.toContain("finished since you last saw it");
    expect(firstText?.cursor.partialMessageIds).toEqual([a1Empty.id]);
    expect(firstText?.cursor.pendingMessageIds).toBeUndefined();

    // Turn 3: a1 finishes streaming and is sent in full with the finished label.
    const a1Done = {
      ...a1Empty,
      text: "  \nFound the race condition and patched it.",
      streaming: false,
    };
    const u4 = message("u4", "user", "astra, final check", astraId);
    const finished = buildRoomCatchUp({
      thread: thread([u1, a1Done, s1, u2, u3, u4]),
      participantId: astraId,
      messageId: u4.id,
      cursor: { conversationId: "c1", ...firstText!.cursor },
      lane: "main",
    });
    expect(finished?.note).toContain(
      "(finished since you last saw it):\nFound the race condition and patched it.",
    );
    expect(finished?.cursor.partialMessageIds).toEqual([]);
    expect(finished?.cursor.pendingMessageIds).toBeUndefined();
  });

  it("includes attachment-only user messages (empty or legacy stand-in text) in catch-up notes", () => {
    const attachment = {
      type: "image" as const,
      id: "att-1",
      name: "policy.png",
      mimeType: "image/png",
      sizeBytes: 512,
    };
    const uEmpty = { ...message("u1", "user", "", null), attachments: [attachment] };
    const a1 = message("a1", "assistant", "That is an org policy error.", null);
    const uLegacy = {
      ...message(
        "u2",
        "user",
        "[User attached one or more files without additional text. Respond using the conversation context and the attached file(s).]",
        null,
      ),
      attachments: [{ ...attachment, id: "att-2", name: "logs.txt" }],
    };
    const u3 = message("u3", "user", "astra, thoughts?", astraId);

    const catchUp = buildRoomCatchUp({
      thread: thread([uEmpty, a1, uLegacy, u3]),
      participantId: astraId,
      messageId: u3.id,
      cursor: null,
      lane: "main",
    });

    expect(catchUp?.note).toContain("[Attached: policy.png]");
    expect(catchUp?.note).toContain("[Attached: logs.txt]");
    expect(catchUp?.note).not.toContain("without additional text");
  });

  it("includes live wait window and audience for agent side asks, and omits timeout for user asks", () => {
    const q = message("q1", "user", "Check the cache", astraId);

    const waiting = buildRoomCatchUp({
      thread: thread([q]),
      participantId: astraId,
      messageId: q.id,
      cursor: null,
      lane: "side",
      askedBy: null,
      callerWait: { kind: "waiting", remainingSeconds: 1_500 },
    });
    expect(waiting?.note).toContain("waits up to 25 minutes for your reply");
    expect(waiting?.note).toContain("is visible in the room");

    const flooredMinute = buildRoomCatchUp({
      thread: thread([q]),
      participantId: astraId,
      messageId: q.id,
      cursor: null,
      lane: "side",
      askedBy: null,
      callerWait: { kind: "waiting", remainingSeconds: 61 },
    });
    expect(flooredMinute?.note).toContain("waits up to 1 minute for your reply");

    const shortWait = buildRoomCatchUp({
      thread: thread([q]),
      participantId: astraId,
      messageId: q.id,
      cursor: null,
      lane: "side",
      askedBy: null,
      callerWait: { kind: "waiting", remainingSeconds: 55 },
    });
    expect(shortWait?.note).toContain("waits up to 55 seconds for your reply");

    const detached = buildRoomCatchUp({
      thread: thread([q]),
      participantId: astraId,
      messageId: q.id,
      cursor: null,
      lane: "side",
      askedBy: null,
      callerWait: { kind: "async" },
    });
    expect(detached?.note).toContain("is no longer waiting on this call");
    expect(detached?.note).toContain("arrives as a message when you finish");

    const userAsked = buildRoomCatchUp({
      thread: thread([q]),
      participantId: astraId,
      messageId: q.id,
      cursor: null,
      lane: "side",
      workingParticipantId: null,
    });
    expect(userAsked?.note).not.toContain("waits up to");
    expect(userAsked?.note).not.toContain("no longer waiting");
  });

  it("reminds an agent of an earlier side answer that fell outside the join window", () => {
    const sideTurnId = SideTurnId.make("side-answer-old-1");
    const messages = [
      message("u1", "user", "fix the reconnect bug"),
      message("q1", "user", "what do you recommend?", astraId, { sideTurnId }),
      message("s1", "assistant", "Cap the retry backoff at 30 seconds.", astraId, { sideTurnId }),
      ...Array.from({ length: ROOM_JOIN_MESSAGE_COUNT }, (_, index) =>
        message(`p${index}`, "assistant", `progress update ${index}`),
      ),
      message("now", "user", "what did you recommend earlier?", astraId),
    ];
    const withTools = buildRoomCatchUp({
      thread: thread(messages),
      participantId: astraId,
      messageId: MessageId.make("now"),
      hasHistoryTool: true,
      ...main,
    })?.note;

    expect(withTools).not.toContain("You were just brought into this thread.");
    expect(withTools).toContain(
      "You already answered on the side once in this thread in a separate read-only session",
    );
    expect(withTools).toContain(
      '(3 earlier messages left out, including 1 earlier side answer from you. Read it with room_history using messageId "s1".)',
    );

    const withoutTools = buildRoomCatchUp({
      thread: thread(messages),
      participantId: astraId,
      messageId: MessageId.make("now"),
      ...main,
    })?.note;
    expect(withoutTools).not.toContain("You were just brought into this thread.");
    expect(withoutTools).toContain(
      "(3 earlier messages left out, including 1 earlier side answer from you.)",
    );
    expect(withoutTools).not.toContain("room_history");
  });

  it("lists multiple omitted side answers and omits ones already shown in the recent window", () => {
    const side1 = SideTurnId.make("side-1");
    const side2 = SideTurnId.make("side-2");
    const bothOmitted = [
      message("q1", "user", "first side question", astraId, { sideTurnId: side1 }),
      message("s1", "assistant", "First side answer.", astraId, { sideTurnId: side1 }),
      message("q2", "user", "second side question", astraId, { sideTurnId: side2 }),
      message("s2", "assistant", "Second side answer.", astraId, { sideTurnId: side2 }),
      ...Array.from({ length: ROOM_JOIN_MESSAGE_COUNT + 2 }, (_, index) =>
        message(`m${index}`, "assistant", `working message ${index}`),
      ),
      message("now", "user", "did both agents review the work?", astraId),
    ];
    const bothNote = buildRoomCatchUp({
      thread: thread(bothOmitted),
      participantId: astraId,
      messageId: MessageId.make("now"),
      hasHistoryTool: true,
      ...main,
    })?.note;

    expect(bothNote).not.toContain("You were just brought into this thread.");
    expect(bothNote).toContain(
      "You already answered on the side 2 times in this thread in separate read-only sessions",
    );
    expect(bothNote).toContain(
      '(6 earlier messages left out, including 2 earlier side answers from you. Read them with room_history using messageId "s1" and "s2".)',
    );

    const oneVisible = [
      message("q1", "user", "first side question", astraId, { sideTurnId: side1 }),
      message("s1", "assistant", "First side answer.", astraId, { sideTurnId: side1 }),
      ...Array.from({ length: 3 }, (_, index) =>
        message(`mid${index}`, "assistant", `middle update ${index}`),
      ),
      message("q2", "user", "second side question", astraId, { sideTurnId: side2 }),
      message("s2", "assistant", "Second side answer.", astraId, { sideTurnId: side2 }),
      ...Array.from({ length: 4 }, (_, index) =>
        message(`late${index}`, "assistant", `late update ${index}`),
      ),
      message("now", "user", "summarize both reviews", astraId),
    ];
    const partialNote = buildRoomCatchUp({
      thread: thread(oneVisible),
      participantId: astraId,
      messageId: MessageId.make("now"),
      hasHistoryTool: true,
      ...main,
    })?.note;

    expect(partialNote).toContain(
      "You already answered on the side 2 times in this thread in separate read-only sessions",
    );
    expect(partialNote).toContain(
      '(3 earlier messages left out, including 1 earlier side answer from you. Read it with room_history using messageId "s1".)',
    );
    expect(partialNote).toContain(
      "You, answering on the side in a separate read-only session:\nSecond side answer.",
    );
    expect(partialNote).not.toContain('messageId "s2"');
  });

  it("does not say an agent just joined when its earlier side answer is inside the recent window", () => {
    const sideTurnId = SideTurnId.make("side-recent");
    const messages = [
      message("u1", "user", "implement retry"),
      message("q1", "user", "is 30s a good cap?", astraId, { sideTurnId }),
      message("s1", "assistant", "Yes, 30s works well.", astraId, { sideTurnId }),
      message("a1", "assistant", "Updated to 30s."),
      message("now", "user", "take over from here", astraId),
    ];
    const note = buildRoomCatchUp({
      thread: thread(messages),
      participantId: astraId,
      messageId: MessageId.make("now"),
      hasHistoryTool: true,
      ...main,
    })?.note;

    expect(note).not.toContain("You were just brought into this thread.");
    expect(note).toContain(
      "You already answered on the side once in this thread in a separate read-only session",
    );
    expect(note).toContain("Yes, 30s works well.");
    expect(note).not.toContain("left out");
  });

  it("caps listed messageIds to the latest five when many side answers were left out", () => {
    const sideMessages = Array.from({ length: 6 }, (_, index) => {
      const sideTurnId = SideTurnId.make(`side-many-${index}`);
      return [
        message(`q${index}`, "user", `question ${index}`, astraId, { sideTurnId }),
        message(`s${index}`, "assistant", `answer ${index}`, astraId, { sideTurnId }),
      ];
    }).flat();
    const messages = [
      ...sideMessages,
      ...Array.from({ length: ROOM_JOIN_MESSAGE_COUNT }, (_, index) =>
        message(`tail${index}`, "assistant", `tail ${index}`),
      ),
      message("now", "user", "recap your advice", astraId),
    ];
    const note = buildRoomCatchUp({
      thread: thread(messages),
      participantId: astraId,
      messageId: MessageId.make("now"),
      hasHistoryTool: true,
      ...main,
    })?.note;

    const s1 = sideMessages.find((entry) => entry.id === MessageId.make("s1"))!;
    expect(note).toContain(
      `(12 earlier messages left out, including 6 earlier side answers from you. Read the latest 5 with room_history using messageId "s1", "s2", "s3", "s4", and "s5", or pass before ${s1.eventSequence} to room_history for older ones.)`,
    );
    expect(note).not.toContain('"s0"');
  });

  it("points to a side answer dropped by the character budget on a later catch-up", () => {
    const sideTurnId = SideTurnId.make("side-budget-drop");
    const u0 = message("u0", "user", "start", astraId);
    const a0 = message("a0", "assistant", "Started.", astraId);
    const messages = [
      u0,
      a0,
      message("q1", "user", "quick check?", astraId, { sideTurnId }),
      message("s1", "assistant", "Watch for stale cursors.", astraId, { sideTurnId }),
      ...Array.from({ length: 10 }, (_, index) =>
        message(`big${index}`, "assistant", `${"y".repeat(1_900)} ${index}`),
      ),
      message("now", "user", "what did you flag on the side?", astraId),
    ];
    const note = buildRoomCatchUp({
      thread: thread(messages),
      participantId: astraId,
      messageId: MessageId.make("now"),
      cursor: {
        conversationId: "c1",
        throughSequence: a0.eventSequence!,
        partialMessageIds: [],
      },
      hasHistoryTool: true,
      lane: "main",
    })?.note;

    expect(note).toContain("since you were last caught up");
    expect(note).toContain(
      'including 1 earlier side answer from you. Read it with room_history using messageId "s1".)',
    );
  });

  it("frames a fresh session accurately when the agent already worked or answered on the side", () => {
    const sideTurnId = SideTurnId.make("side-prior");
    const withSideOnly = [
      message("q1", "user", "first side ask", astraId, { sideTurnId }),
      message("s1", "assistant", "First side answer.", astraId, { sideTurnId }),
      ...Array.from({ length: ROOM_JOIN_MESSAGE_COUNT }, (_, index) =>
        message(`m${index}`, "assistant", `update ${index}`),
      ),
      message("q2", "user", "second side ask", astraId, {
        sideTurnId: SideTurnId.make("side-next"),
      }),
    ];
    const sideNote = buildRoomCatchUp({
      thread: thread(withSideOnly),
      participantId: astraId,
      messageId: MessageId.make("q2"),
      cursor: null,
      fresh: true,
      hasHistoryTool: true,
      lane: "side",
      workingParticipantId: null,
    })?.note;

    expect(sideNote).not.toContain("You were just brought into this thread.");
    expect(sideNote).toContain(
      "You already answered on the side once in this thread in a separate read-only session",
    );
    expect(sideNote).toContain('Read it with room_history using messageId "s1".');

    const withMainTurn = [
      message("u1", "user", "fix it", astraId),
      message("a1", "assistant", "Fixed it.", astraId),
      ...Array.from({ length: ROOM_JOIN_MESSAGE_COUNT }, (_, index) =>
        message(`w${index}`, "assistant", `later ${index}`),
      ),
      message("q3", "user", "side question after restart", astraId, {
        sideTurnId: SideTurnId.make("side-fresh-main"),
      }),
    ];
    const freshMainNote = buildRoomCatchUp({
      thread: thread(withMainTurn),
      participantId: astraId,
      messageId: MessageId.make("q3"),
      cursor: null,
      fresh: true,
      hasHistoryTool: true,
      lane: "side",
      workingParticipantId: null,
    })?.note;

    expect(freshMainNote).not.toContain("You were just brought into this thread.");
    expect(freshMainNote).toContain(
      "You already took part in this thread earlier, but this session starts fresh without your prior turns.",
    );
  });
});
