import {
  ChildRequestId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RoomAgentRequestId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type OrchestrationMessage,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  continuesTakenOver,
  RESTART_CONTINUE_MESSAGE,
  restartContinueMessage,
  restartContinueVerdict,
  workStoppedByShutdown,
} from "./continueTurns.ts";

const now = "2026-01-01T01:00:00.000Z";
const threadId = ThreadId.make("thread-restart");

function userMessage(
  id: string,
  createdAt: string,
  fields: Partial<OrchestrationMessage> = {},
): OrchestrationMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: "words",
    turnId: null,
    streaming: false,
    createdAt,
    updatedAt: createdAt,
    ...fields,
  };
}

function cutThread(
  messages: ReadonlyArray<OrchestrationMessage>,
  overrides: Partial<OrchestrationThread> = {},
): OrchestrationThread {
  return {
    id: threadId,
    projectId: ProjectId.make("project-restart"),
    title: "Restart",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    agentRequests: EMPTY_AGENT_REQUEST_STATE,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    parentAttachmentEpoch: 0,
    handedBackAt: null,
    handedBackTurnId: null,
    archivedWithParentAt: null,
    childRequests: EMPTY_CHILD_REQUEST_STATE,
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    deletedAt: null,
    messages: [...messages],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: {
      threadId,
      status: "interrupted",
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: now,
    },
    ...overrides,
  } as OrchestrationThread;
}

const verdict = (
  thread: OrchestrationThread,
  input: Partial<Parameters<typeof restartContinueVerdict>[1]> = {},
) =>
  restartContinueVerdict(thread, {
    turnStarted: true,
    participantId: null,
    waitingOnUser: false,
    settingOn: true,
    now,
    ...input,
  });

const withSessionStatus = (
  thread: OrchestrationThread,
  status: NonNullable<OrchestrationThread["session"]>["status"],
): OrchestrationThread => ({ ...thread, session: { ...thread.session!, status } });

const minutesAgo = (minutes: number) =>
  new Date(Date.parse(now) - minutes * 60 * 1000).toISOString();

describe("restartContinueVerdict", () => {
  it("continues a turn the user typed, and a continue of one, until restarts loop", () => {
    const typed = userMessage("typed", minutesAgo(30), { composer: "typed" });
    const restartContinue = (id: string, at: string) =>
      userMessage(id, at, { text: RESTART_CONTINUE_MESSAGE, trigger: "serverRestart" });

    expect(verdict(cutThread([typed]))).toEqual({ kind: "continue", participantId: null });
    // Startup's reaper marks the interrupted session stopped before this runs.
    expect(verdict(withSessionStatus(cutThread([typed]), "stopped")).kind).toBe("continue");
    // A turn the user started since: neither continue nor note.
    expect(verdict(withSessionStatus(cutThread([typed]), "running")).kind).toBe("movedOn");
    expect(verdict(cutThread([typed, restartContinue("c1", minutesAgo(3))]))).toEqual({
      kind: "continue",
      participantId: null,
    });
    // Three continues in five minutes, each cut off again: stop trying.
    expect(
      verdict(
        cutThread([
          typed,
          restartContinue("c1", minutesAgo(4)),
          restartContinue("c2", minutesAgo(2)),
          restartContinue("c3", minutesAgo(1)),
        ]),
      ).kind,
    ).toBe("note");
    // The same three spread over more than the window keep going.
    expect(
      verdict(
        cutThread([
          typed,
          restartContinue("c1", minutesAgo(20)),
          restartContinue("c2", minutesAgo(2)),
          restartContinue("c3", minutesAgo(1)),
        ]),
      ).kind,
    ).toBe("continue");
  });

  it("continues a turn started by answering the agent's question", () => {
    // An answer card or Implement stamps the device, not the composer.
    const answer = userMessage("question-answer:layout", minutesAgo(70), {
      sentFrom: { kind: "computer", os: "macOS", place: "here" },
    });
    expect(verdict(cutThread([answer]), { turnMessageId: answer.id }).kind).toBe("continue");
  });

  it("leaves a note when the turn waited on the user or wasn't the user's", () => {
    const typed = userMessage("typed", minutesAgo(1), { composer: "typed" });
    expect(verdict(cutThread([typed]), { waitingOnUser: true }).kind).toBe("note");

    // A continue the computer it moved from sent: nothing here goes on from it.
    const continued = { trigger: "serverRestart" as const };
    const there = userMessage("there", minutesAgo(1), { ...continued, imported: true });
    expect(verdict(cutThread([there])).kind).toBe("note");
    expect(verdict(cutThread([userMessage("here", minutesAgo(1), continued)])).kind).toBe(
      "continue",
    );

    // Another thread's request: continuing it would not answer that thread.
    const fromParent = userMessage("request", minutesAgo(1), {
      fromThread: {
        kind: "request",
        threadId: ThreadId.make("parent"),
        requestId: ChildRequestId.make("child-request-1"),
      },
    });
    expect(verdict(cutThread([fromParent])).kind).toBe("note");

    expect(verdict(cutThread([typed], { archivedAt: now })).kind).toBe("note");
    expect(verdict(cutThread([typed]), { settingOn: false }).kind).toBe("note");
    // The agent never got the message: "continue" would lose it.
    expect(verdict(cutThread([typed]), { turnStarted: false }).kind).toBe("note");
    // Unless that message was itself a continue a second restart caught.
    const unsent = userMessage("unsent", minutesAgo(1), continued);
    expect(
      verdict(cutThread([typed, unsent]), { turnStarted: false, turnMessageId: unsent.id }).kind,
    ).toBe("continue");
  });

  it("continues a scheduled run, also one its agent never got, but no other message like it", () => {
    const task = userMessage("task", minutesAgo(1));
    expect(verdict(cutThread([task])).kind).toBe("note");
    expect(verdict(cutThread([task]), { scheduledRun: true }).kind).toBe("continue");
    expect(verdict(cutThread([task]), { scheduledRun: true, turnStarted: false }).kind).toBe(
      "continue",
    );
    expect(verdict(cutThread([task]), { scheduledRun: true, waitingOnUser: true }).kind).toBe(
      "note",
    );
  });

  it("continues for another thread only while that thread still waits on the turn", () => {
    const from = (kind: "request" | "report", extra: object = {}) => ({
      fromThread: {
        kind,
        threadId: ThreadId.make("other"),
        requestId: ChildRequestId.make("child-request-1"),
        ...extra,
      },
    });
    const request = userMessage("request", minutesAgo(9), from("request"));
    const restarted = userMessage("restarted", minutesAgo(8), { trigger: "serverRestart" });
    const atReset = userMessage("at-reset", minutesAgo(8), { trigger: "usageLimitReset" });
    const kindOf = (messages: ReadonlyArray<OrchestrationMessage>, answersOpenRequest: boolean) =>
      verdict(cutThread(messages), { answersOpenRequest }).kind;

    expect(kindOf([request], true)).toBe("continue");
    expect(kindOf([request], false)).toBe("note");
    // Cut off again: judged by the request the first continue picked up.
    expect(kindOf([request, restarted], true)).toBe("continue");
    expect(kindOf([request, restarted], false)).toBe("note");
    // One that never ran in between is not what the continue picked up.
    const unsent = userMessage("unsent", minutesAgo(8), { notSent: true, composer: "typed" });
    expect(kindOf([request, unsent, restarted], false)).toBe("note");
    // The user armed this one: it goes on whoever waits.
    expect(kindOf([request, atReset], false)).toBe("continue");
    // A report from one of its own threads woke it.
    expect(kindOf([userMessage("report", minutesAgo(1), from("report"))], false)).toBe("continue");
    // The same for one that woke another agent of the room.
    const reviewer = ThreadParticipantId.make("agent-reviewer");
    const woken = userMessage("report", minutesAgo(1), {
      ...from("report"),
      participantId: reviewer,
    });
    const room = cutThread([woken], {
      participants: [
        {
          id: reviewer,
          handle: "Reviewer",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          joinedAt: minutesAgo(60),
          leftAt: null,
        },
      ],
    });
    expect(verdict(room, { participantId: reviewer }).kind).toBe("continue");
    // A lead chat's pass is owed nothing.
    const pass = from("request", {
      ceiling: { runtimeMode: "full-access", interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE },
    });
    expect(kindOf([userMessage("pass", minutesAgo(1), pass)], true)).toBe("note");
  });

  it("never continues a turn the user stopped", () => {
    const typed = userMessage("typed", minutesAgo(1), { composer: "typed" });
    const cut = cutThread([typed]);
    const turnId = TurnId.make("cut");
    const stoppedBefore = { ...cut, session: { ...cut.session!, stopRequestedTurnId: turnId } };
    expect(verdict(stoppedBefore, { turnId }).kind).toBe("note");
    const stoppedSince = {
      ...cut,
      agentRequests: { ...EMPTY_AGENT_REQUEST_STATE, chainEpoch: 1 },
    };
    expect(verdict(stoppedSince, { turnId, chainEpoch: 0 }).kind).toBe("note");
    expect(verdict(stoppedSince, { turnId, chainEpoch: 1 }).kind).toBe("continue");
  });

  it("judges a continue by the turn the restart cut, not the newest message (finding 7)", () => {
    const typed = userMessage("typed", minutesAgo(30), { composer: "typed" });
    // A check-back's turn was cut: it started with no message, so no continue.
    expect(verdict(cutThread([typed]), { turnMessageId: null }).kind).toBe("note");
    // The person's own turn was cut: it continues.
    expect(verdict(cutThread([typed]), { turnMessageId: MessageId.make("typed") }).kind).toBe(
      "continue",
    );
  });

  it("continues a settled room reply when it carries forward a user turn", () => {
    const gemini = ThreadParticipantId.make("agent-gemini");
    const opus = ThreadParticipantId.make("agent-opus");
    const participants: OrchestrationThread["participants"] = [
      {
        id: gemini,
        handle: "Gemini 4 Neon",
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        joinedAt: minutesAgo(60),
        leftAt: null,
      },
      {
        id: opus,
        handle: "Opus 5.5",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        },
        joinedAt: minutesAgo(60),
        leftAt: null,
      },
    ];
    const reqId = RoomAgentRequestId.make("req-handoff-1");

    // Gemini handed off to primary, user queued a question that ran first, then
    // the queued hand-off reply started and was cut off by the restart.
    const askGemini = userMessage("m-user-1", minutesAgo(10), {
      participantId: gemini,
      composer: "typed",
    });
    const handOffToPrimary = userMessage("m-handoff", minutesAgo(9), {
      fromAgent: { participantId: gemini },
      requestId: reqId,
      requestKind: "hand_off",
    });
    const handOffReply = userMessage("hand-off-reply:req-handoff-1", minutesAgo(2), {
      participantId: gemini,
      fromAgent: { participantId: null },
      requestId: reqId,
      requestKind: "reply",
    });
    const interveningQuestion = userMessage("m-user-2", minutesAgo(2), {
      participantId: gemini,
      composer: "typed",
    });

    expect(
      verdict(
        cutThread([askGemini, handOffToPrimary, handOffReply, interveningQuestion], {
          participants,
        }),
        { participantId: gemini, turnMessageId: handOffReply.id },
      ),
    ).toEqual({ kind: "continue", participantId: gemini });

    // Primary agent's own chained replies / continues after a person turn (including
    // Implement via sentFrom) also continue.
    const implement = userMessage("m-implement", minutesAgo(15), {
      sentFrom: { kind: "computer", name: "Mac", os: "macOS" },
    });
    const priorContinue = userMessage("m-restart-1", minutesAgo(12), {
      text: RESTART_CONTINUE_MESSAGE,
      trigger: "serverRestart",
    });
    const reviewReply = userMessage("review-reply:1", minutesAgo(5), {
      fromAgent: { participantId: opus },
      requestKind: "reply",
    });
    const secondReply = userMessage("hand-off-reply:2", minutesAgo(1), {
      fromAgent: { participantId: gemini },
      requestKind: "reply",
    });
    expect(
      verdict(cutThread([implement, priorContinue, reviewReply, secondReply], { participants }), {
        participantId: null,
        turnMessageId: secondReply.id,
      }),
    ).toEqual({ kind: "continue", participantId: null });

    // A background review started during a user turn still resumes even if an
    // unrelated hand-off ran and finished for that agent before the review
    // reply returned, and even if a later hand-off is queued behind it.
    const bgReviewId = RoomAgentRequestId.make("req-bg-review-user");
    const bgReviewRequest = userMessage("m-bg-review-req", minutesAgo(8), {
      participantId: opus,
      fromAgent: { participantId: gemini },
      requestId: bgReviewId,
      requestKind: "review",
    });
    const interveningHandOff = userMessage("m-intervening-handoff", minutesAgo(5), {
      participantId: gemini,
      fromAgent: { participantId: null },
      requestKind: "hand_off",
    });
    const queuedHandOffMsg = userMessage("m-queued-handoff", minutesAgo(2), {
      participantId: gemini,
      fromAgent: { participantId: null },
      requestKind: "hand_off",
    });
    const bgReviewReply = userMessage("review-reply:bg-user", minutesAgo(1), {
      participantId: gemini,
      fromAgent: { participantId: opus },
      requestId: bgReviewId,
      requestKind: "reply",
    });
    expect(
      verdict(
        cutThread(
          [askGemini, bgReviewRequest, interveningHandOff, queuedHandOffMsg, bgReviewReply],
          {
            participants,
            queuedFollowUps: [
              {
                messageId: queuedHandOffMsg.id,
                text: "Queued hand-off",
                attachments: [],
                participantId: gemini,
                fromAgent: { participantId: null },
                runtimeMode: "full-access",
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                createdAt: minutesAgo(2),
              },
            ],
            agentRequests: {
              ...EMPTY_AGENT_REQUEST_STATE,
              open: [
                {
                  requestId: RoomAgentRequestId.make("req-queued-handoff"),
                  kind: "hand_off",
                  status: "queued",
                  from: { participantId: null },
                  to: { participantId: gemini },
                  callerTurnId: TurnId.make("turn-queued"),
                  requestMessageId: queuedHandOffMsg.id,
                  chainEpoch: 0,
                  createdAt: minutesAgo(2),
                },
              ],
            },
          },
        ),
        { participantId: gemini, turnMessageId: bgReviewReply.id },
      ),
    ).toEqual({ kind: "continue", participantId: gemini });
  });

  it("does not continue a room hand-off request or a reply for a non-user turn", () => {
    const gemini = ThreadParticipantId.make("agent-gemini");
    const opus = ThreadParticipantId.make("agent-opus");
    const participants: OrchestrationThread["participants"] = [
      {
        id: gemini,
        handle: "Gemini 4 Neon",
        modelSelection: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
        },
        joinedAt: minutesAgo(60),
        leftAt: null,
      },
      {
        id: opus,
        handle: "Opus 5.5",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
        },
        joinedAt: minutesAgo(60),
        leftAt: null,
      },
    ];

    // Direct hand-off request is never continued.
    const handOff = userMessage("m-handoff", minutesAgo(2), {
      participantId: gemini,
      fromAgent: { participantId: null },
      requestKind: "hand_off",
    });
    expect(
      verdict(cutThread([handOff], { participants }), {
        participantId: gemini,
        turnMessageId: handOff.id,
      }).kind,
    ).toBe("note");

    // Gemini had an earlier user turn, then primary handed off to Gemini, and
    // Opus replied to Gemini during that hand-off: even after startup settles
    // the open hand-off, Gemini's turn before the reply was the hand-off, not
    // the user's earlier message.
    const oldUserTurn = userMessage("m-old-user", minutesAgo(30), {
      participantId: gemini,
      composer: "typed",
    });
    const reviewReplyToGemini = userMessage("review-reply:nested", minutesAgo(1), {
      participantId: gemini,
      fromAgent: { participantId: opus },
      requestKind: "reply",
    });
    expect(
      verdict(cutThread([oldUserTurn, handOff, reviewReplyToGemini], { participants }), {
        participantId: gemini,
        turnMessageId: reviewReplyToGemini.id,
      }).kind,
    ).toBe("note");

    // An open hand-off targeting the receiving agent also blocks continuing a reply.
    expect(
      verdict(
        cutThread([oldUserTurn, reviewReplyToGemini], {
          participants,
          agentRequests: {
            ...EMPTY_AGENT_REQUEST_STATE,
            open: [
              {
                requestId: RoomAgentRequestId.make("req-open-handoff"),
                kind: "hand_off",
                status: "running",
                from: { participantId: null },
                to: { participantId: gemini },
                callerTurnId: TurnId.make("turn-parent"),
                requestMessageId: handOff.id,
                chainEpoch: 0,
                createdAt: minutesAgo(3),
              },
            ],
          },
        }),
        { participantId: gemini, turnMessageId: reviewReplyToGemini.id },
      ).kind,
    ).toBe("note");

    // A reply tracing back to a parent request (even through a usage-limit
    // continue) or a scheduled task does not continue.
    const fromParent = userMessage("m-parent", minutesAgo(10), {
      fromThread: {
        kind: "request",
        threadId: ThreadId.make("parent"),
        requestId: ChildRequestId.make("child-req-1"),
      },
    });
    const limitContinue = userMessage("m-limit", minutesAgo(5), {
      trigger: "usageLimitReset",
    });
    const replyToPrimary = userMessage("hand-off-reply:parent", minutesAgo(1), {
      fromAgent: { participantId: gemini },
      requestKind: "reply",
    });
    expect(
      verdict(cutThread([fromParent, limitContinue, replyToPrimary], { participants }), {
        participantId: null,
        turnMessageId: replyToPrimary.id,
      }).kind,
    ).toBe("note");

    const scheduledStart = userMessage("m-sched", minutesAgo(10));
    expect(
      verdict(cutThread([scheduledStart, replyToPrimary], { participants }), {
        participantId: null,
        turnMessageId: replyToPrimary.id,
      }).kind,
    ).toBe("note");

    // A delayed background review started during a scheduled turn does not
    // inherit an unrelated user question asked before the reply arrived.
    const schedReviewId = RoomAgentRequestId.make("req-bg-review-sched");
    const schedReviewRequest = userMessage("m-sched-review-req", minutesAgo(9), {
      participantId: opus,
      fromAgent: { participantId: null },
      requestId: schedReviewId,
      requestKind: "review",
    });
    const unrelatedUserQuestion = userMessage("m-unrelated-user", minutesAgo(4), {
      composer: "typed",
    });
    const schedReviewReply = userMessage("review-reply:sched", minutesAgo(1), {
      fromAgent: { participantId: opus },
      requestId: schedReviewId,
      requestKind: "reply",
    });
    expect(
      verdict(
        cutThread([scheduledStart, schedReviewRequest, unrelatedUserQuestion, schedReviewReply], {
          participants,
        }),
        { participantId: null, turnMessageId: schedReviewReply.id },
      ).kind,
    ).toBe("note");

    // A cancelled or notSent reply is never continued.
    const cancelledReply = userMessage("hand-off-reply:cancelled", minutesAgo(1), {
      participantId: gemini,
      fromAgent: { participantId: null },
      requestKind: "reply",
      requestOutcome: "cancelled",
    });
    expect(
      verdict(cutThread([oldUserTurn, cancelledReply], { participants }), {
        participantId: gemini,
        turnMessageId: cancelledReply.id,
      }).kind,
    ).toBe("note");
  });
});

describe("continuesTakenOver", () => {
  const typed = userMessage("typed", minutesAgo(30), { composer: "typed" });
  const atReset = userMessage("at-reset", minutesAgo(20), { trigger: "usageLimitReset" });
  const secondReset = userMessage("second-reset", minutesAgo(15), { trigger: "usageLimitReset" });
  const restarted = userMessage("restarted", minutesAgo(10), { trigger: "serverRestart" });
  const secondRestart = userMessage("second-restart", minutesAgo(5), { trigger: "serverRestart" });

  // Each row: the messages in order, the last of which starts the turn.
  it.each([
    {
      name: "a restart's own and the continue it cut off",
      messages: [typed, atReset, restarted],
      expected: ["restarted", "at-reset"],
    },
    {
      name: "the continue that several restarts cut off, and each of theirs",
      messages: [typed, atReset, restarted, secondRestart],
      expected: ["second-restart", "restarted", "at-reset"],
    },
    {
      name: "only the last of two continues at a reset for a restart",
      messages: [typed, atReset, secondReset, restarted],
      expected: ["restarted", "second-reset"],
    },
    {
      name: "a restart's own, once another message ran since the older one",
      messages: [atReset, typed, restarted],
      expected: ["restarted"],
    },
    {
      name: "a restart's own, when the older one was called off",
      messages: [typed, { ...atReset, notSent: true as const }, restarted],
      expected: ["restarted"],
    },
    {
      name: "only its own for a continue at the reset",
      messages: [typed, restarted, atReset],
      expected: ["at-reset"],
    },
  ])("names $name", ({ messages, expected }) => {
    expect([...continuesTakenOver(cutThread(messages), messages.at(-1)!)]).toEqual(expected);
  });
});

describe("workStoppedByShutdown", () => {
  const cut = { stoppingSince: now, turnId: TurnId.make("cut"), participantId: null };
  const ended = (
    id: string,
    kind: "task.completed" | "tool.completed" | "tool.started" | "tool.updated",
    createdAt: string,
    payload: Record<string, unknown>,
  ): OrchestrationThreadActivity => ({
    id: EventId.make(id),
    tone: "tool",
    kind,
    summary: kind,
    payload,
    turnId: TurnId.make("cut"),
    createdAt,
  });
  const before = minutesAgo(1);

  it("names what ended once the shutdown began, each once", () => {
    const stopped = workStoppedByShutdown(
      [
        // It failed by itself earlier, and a finished one says nothing.
        ended("early", "tool.completed", before, { status: "failed", detail: "grep x" }),
        ended("done", "tool.completed", now, { status: "completed", detail: "ls" }),
        ended("task", "task.completed", now, {
          status: "stopped",
          toolUseId: "call-1",
          detail: "vp test\n  --watch",
        }),
        ended("call", "tool.completed", now, {
          status: "failed",
          toolCallId: "call-1",
          detail: "vp test --watch",
        }),
        ended("ticks", "tool.completed", now, {
          status: "failed",
          toolCallId: "call-2",
          detail: "echo `date`",
        }),
        // Another agent of the room left this one running.
        {
          ...ended("other", "task.completed", now, { status: "stopped", detail: "npm run dev" }),
          participantId: ThreadParticipantId.make("agent-other"),
        },
      ],
      cut,
    );
    expect(stopped).toEqual(["`vp test --watch`", "`` echo `date` ``"]);

    const text = restartContinueMessage(stopped);
    expect(text).toContain("These hadn't finished before the restart:\n- `vp test --watch`");
    expect(text).toContain("Check before you repeat anything");
    // Nothing known, as after a crash: the general text.
    expect(restartContinueMessage([])).toBe(RESTART_CONTINUE_MESSAGE);
  });

  it("names a call of the cut turn that never recorded an end", () => {
    const open = (toolCallId: string, detail: string, payload: Record<string, unknown> = {}) =>
      ended(toolCallId, "tool.started", before, {
        status: "inProgress",
        toolCallId,
        detail,
        ...payload,
      });
    expect(
      workStoppedByShutdown(
        [
          open("exec-1", "gh run watch 42"),
          // Ended by itself, from an earlier turn, a script's (it may have
          // finished without a word) and one Claude was still writing.
          open("exec-2", "ls"),
          ended("exec-2-end", "tool.completed", before, {
            status: "completed",
            toolCallId: "exec-2",
          }),
          { ...open("exec-3", "sleep 5"), turnId: TurnId.make("earlier") },
          open("toolu_cc_1", "rg -n x"),
          open("toolu_01", "Bash", { data: { toolName: "Bash", input: {} } }),
        ],
        cut,
      ),
    ).toEqual(["`gh run watch 42`"]);
  });

  it("keeps a long list short", () => {
    const many = Array.from({ length: 11 }, (_, index) =>
      ended(`task-${index}`, "task.completed", now, {
        status: "stopped",
        toolUseId: `call-${index}`,
        detail: `${index} ${"x".repeat(300)}`,
      }),
    );
    const stopped = workStoppedByShutdown(many, cut);
    expect(stopped).toHaveLength(9);
    expect(stopped.at(-1)).toBe("and 3 more");
    expect(stopped[0]!.length).toBeLessThan(210);
  });
});
