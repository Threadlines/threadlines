import {
  CommandId,
  RoomAgentRequestId,
  EventId,
  MessageId,
  type OrchestrationAgentRequest,
  type OrchestrationThreadActivity,
  SIDE_ANSWER_OUTCOME_ACTIVITY_KIND,
  SideTurnId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { WorkLogEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import { findableRowBlocks } from "./chatFind/chatFindRows";
import {
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
  waitsOnReview,
} from "./MessagesTimeline.logic";
import {
  deriveSideAnswers,
  foldedSideExchanges,
  sideCount,
  sideLiveNote,
  sideLiveWords,
  sideOpen,
  sideEnding,
  sideResult,
  sideStatus,
  sideExchangeRows,
  type SideAnswerView,
} from "./sideAnswers";

const astra = ThreadParticipantId.make("agent-astra");

const question = (sideTurnId: SideTurnId, createdAt: string): ChatMessage => ({
  id: MessageId.make(`question-${sideTurnId}`),
  role: "user",
  text: "Is the lock released on every path?",
  participantId: astra,
  sideTurnId,
  createdAt,
  streaming: false,
});

const answer = (sideTurnId: SideTurnId, createdAt: string): ChatMessage => ({
  id: MessageId.make(`side-answer:${sideTurnId}`),
  role: "assistant",
  text: "Yes, except when the write fails.",
  participantId: astra,
  sideTurnId,
  createdAt,
  streaming: false,
});

const outcome = (
  sideTurnId: SideTurnId,
  payload: Record<string, unknown>,
): OrchestrationThreadActivity => ({
  id: EventId.make(`outcome-${sideTurnId}`),
  kind: SIDE_ANSWER_OUTCOME_ACTIVITY_KIND,
  summary: "Side answer ended",
  tone: "info",
  payload,
  turnId: null,
  sideTurnId,
  createdAt: "2026-01-01T00:00:09Z",
});

describe("deriveSideAnswers", () => {
  it("reads each side answer's state from the running side turn and how it ended", () => {
    const sideTurnId = SideTurnId.make("side-1");
    const stateOf = (input: {
      readonly running?: "running" | "cancelling";
      readonly answered?: boolean;
      readonly outcome?: Record<string, unknown>;
    }) =>
      deriveSideAnswers({
        messages: [
          question(sideTurnId, "2026-01-01T00:00:01Z"),
          ...(input.answered ? [answer(sideTurnId, "2026-01-01T00:00:05Z")] : []),
        ],
        activities: input.outcome ? [outcome(sideTurnId, input.outcome)] : [],
        sideTurns: input.running
          ? [
              {
                sideTurnId,
                participantId: astra,
                messageId: MessageId.make(`question-${sideTurnId}`),
                status: input.running,
                startedAt: "2026-01-01T00:00:01Z",
              },
            ]
          : [],
      }).map((view) => [view.state, view.error]);

    expect(stateOf({ running: "running", answered: true })).toEqual([["answering", null]]);
    expect(stateOf({ running: "cancelling" })).toEqual([["stopping", null]]);
    expect(stateOf({ answered: true })).toEqual([["answered", null]]);
    expect(stateOf({ outcome: { outcome: "failed", error: "Codex is signed out." } })).toEqual([
      ["failed", "Codex is signed out."],
    ]);
    // Stopped partway: what it said stays, and it still reads as stopped.
    expect(stateOf({ answered: true, outcome: { outcome: "interrupted" } })).toEqual([
      ["stopped", null],
    ]);
    expect(stateOf({ outcome: { outcome: "completed" } })).toEqual([
      ["failed", "it ended without a reply."],
    ]);
  });

  it("explains an older empty review using the denied read, whatever its batch did after it", () => {
    const id = SideTurnId.make("side-review");
    const read = (
      file: string,
      rawOutput?: string,
      status = "failed",
    ): OrchestrationThreadActivity => ({
      ...outcome(id, {
        status,
        detail: "/private/checkout/DuplicateWarning/" + file,
        data: { kind: "read", rawOutput },
      }),
      id: EventId.make(file),
      kind: "tool.completed",
    });
    const request = {
      ...question(id, "2026-01-01T00:00:01Z"),
      requestKind: "review" as const,
      requestOutcome: "failed" as const,
    };
    const activities = [
      read("index.tsx", "permission check failed for read_file: user denied permission"),
      read("DuplicateWarning.tsx"),
      read("styles.css", "body {}", "completed"),
      read("missing.ts", "file does not exist"),
      outcome(id, { outcome: "completed" }),
    ];
    const view = (messages: ChatMessage[]) =>
      deriveSideAnswers({ messages, activities, sideTurns: [] })[0];
    expect(view([request])?.error).toBe(
      "The reviewer was denied access to DuplicateWarning/index.tsx.",
    );
    expect(view([{ ...request, requestError: "Disconnected" }])?.error).toBe("Disconnected");
    expect(view([{ ...request, requestKind: "ask" }])?.error).toBe("it ended without a reply.");
  });

  it("keeps an agent's review tagged after it settles, read from its request message", () => {
    const sideTurnId = SideTurnId.make("side-review");
    const request: ChatMessage = {
      ...question(sideTurnId, "2026-01-01T00:00:01Z"),
      fromAgent: { participantId: null },
      requestKind: "review",
      reviewInput: {
        basis: {
          kind: "uncommitted",
          files: 2,
          truncated: true,
          capturedAt: "2026-01-01T00:00:01Z",
        },
        diff: "diff --git a/lock.ts b/lock.ts",
      },
    };
    // Settled: the side turn is gone, only the messages remain.
    const [view] = deriveSideAnswers({
      messages: [request, answer(sideTurnId, "2026-01-01T00:00:05Z")],
      activities: [],
      sideTurns: [],
    });
    expect(view).toMatchObject({
      kind: "review",
      askedBy: { participantId: null },
      state: "answered",
    });
    const answerRow = sideExchangeRows({
      view: view!,
      askedAtMs: 0,
      publishedAtMs: null,
      compact: false,
      expanded: true,
    }).asked.find((row) => row.id === view!.answer?.id);
    expect(answerRow).toMatchObject({ kind: "message", sideReview: request, sideDetail: request });
  });
});

describe("sideLiveWords", () => {
  it("starts at a sentence, never inside a word", () => {
    const text =
      "The device picker lists hidden rows too. The object picker has no Connect action. " +
      "I'll finish checking which saved state survives reconnect.";
    expect(sideLiveWords(text)).toBe("I'll finish checking which saved state survives reconnect.");
  });
  it("keeps the sentence before one that has only just begun", () => {
    expect(sideLiveWords("One. The object picker has no Connect action. I'll")).toBe(
      "The object picker has no Connect action. I'll",
    );
  });
  it("starts at a whole word in a sentence too long to look back through", () => {
    expect(sideLiveWords("checking ".repeat(200))).toMatch(/^checking checking/u);
  });
  it("drops Markdown marks and lines with no words", () => {
    expect(
      sideLiveWords("## Findings\n\n- **One issue** in [the picker](src/picker.ts:4)\n---\n"),
    ).toBe("Findings One issue in the picker");
    expect(sideLiveWords("")).toBe("");
  });
});

describe("sideLiveNote", () => {
  it("shows whole sentences from the end of the newest line, as many as fit", () => {
    const plan = "I'll trace the headline through storage, then check the scrubber.";
    expect(sideLiveNote(plan)).toBe(plan);
    expect(
      sideLiveNote(
        `${plan}\n\nThe migration, snapshot queries, and message merges carry it through. I found a case where a stopped request can still get a headline.`,
      ),
    ).toBe("I found a case where a stopped request can still get a headline.");
  });
  it("waits for the end of a sentence still being typed", () => {
    expect(sideLiveNote("The scrubber holds. Next I'll look at")).toBe("The scrubber holds.");
    expect(sideLiveNote("The scrubber holds.\n\nNext I'll look at")).toBe("The scrubber holds.");
    expect(sideLiveNote("Next I'll look at")).toBe("");
  });
  it("leaves out tables", () => {
    expect(sideLiveNote("Two defects.\n\n| File | Defect |\n| --- | --- |")).toBe("Two defects.");
  });
});

describe("sideCount", () => {
  const views = (kinds: ReadonlyArray<SideAnswerView["kind"]>) =>
    kinds.map((kind) => ({ kind }) as SideAnswerView);
  it("counts reviews and questions apart", () => {
    expect(sideCount(views(["review", "review", "review"]))).toBe("3 reviews");
    expect(sideCount(views(["ask", "ask"]))).toBe("2 questions");
    expect(sideCount(views(["review", "ask", "review"]))).toBe("2 reviews, 1 question");
  });
});

describe("side exchanges in the timeline", () => {
  const at = (seconds: number) => `2026-01-01T00:00:${String(seconds).padStart(2, "0")}Z`;
  const userEntry = {
    id: "user-entry",
    kind: "message" as const,
    createdAt: at(0),
    message: {
      id: MessageId.make("user"),
      role: "user" as const,
      text: "Fix the lock, then have Astra look at it.",
      createdAt: at(0),
      streaming: false,
    },
  };
  const step = (id: string, seconds: number) => ({
    id,
    kind: "work" as const,
    createdAt: at(seconds),
    entry: {
      id,
      createdAt: at(seconds),
      label: "Read file",
      tone: "tool" as const,
      itemType: "dynamic_tool_call" as const,
      toolTitle: "Read file",
      detail: "src/lock.ts",
      turnId: "turn-1" as never,
    } satisfies WorkLogEntry,
  });
  const sideTurnId = SideTurnId.make("side-1");
  const exchange = (
    overrides: Partial<SideAnswerView> & { readonly answeredAt?: number },
  ): SideAnswerView => {
    const { answeredAt, ...rest } = overrides;
    return {
      sideTurnId,
      participantId: astra,
      kind: "ask",
      askedBy: null,
      question: question(sideTurnId, at(5)),
      answer:
        answeredAt === undefined
          ? null
          : { ...answer(sideTurnId, at(answeredAt - 1)), completedAt: at(answeredAt) },
      steps: [],
      state: answeredAt === undefined ? "answering" : "answered",
      error: null,
      ...rest,
    };
  };
  const derive = (
    entries: Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"],
    sideAnswers: ReadonlyArray<SideAnswerView>,
    options: {
      readonly working?: boolean;
      /** The reader opened (true) or folded (false) the exchange's row. */
      readonly opened?: boolean;
      readonly pending?: boolean;
      /** The agent at work (default: the thread's own). */
      readonly agent?: ThreadParticipantId;
      readonly roomAgentNames?: ReadonlyMap<string, string>;
      readonly openAgentRequests?: ReadonlyArray<OrchestrationAgentRequest>;
    } = {},
  ) =>
    deriveMessagesTimelineRows({
      roomAgentNames: options.roomAgentNames,
      openAgentRequestByMessageId: new Map(
        (options.openAgentRequests ?? []).map((request) => [request.requestMessageId, request]),
      ),
      timelineEntries: entries,
      isWorking: options.working ?? true,
      activeTurnInProgress: options.working ?? true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: at(0),
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
      sideAnswers,
      pendingSideTurnIds: new Set(options.pending ? [sideTurnId] : []),
      openedSideTurns: new Map(options.opened === undefined ? [] : [[sideTurnId, options.opened]]),
      workingParticipantId: options.agent ?? null,
    });
  const layout = (rows: ReadonlyArray<MessagesTimelineRow>) =>
    rows.map((row) => (row.kind === "side-status" ? `${row.id} ${row.state}` : row.id));

  it("puts an agent's review right after the step that asked, and its later work below", () => {
    const rows = derive(
      [userEntry, step("read", 2), step("review-call", 4), step("edit", 10)],
      [exchange({ askedBy: { participantId: null }, answeredAt: 8 })],
    );
    // The agent waited for the answer, so the question and the reply's row
    // read as one block. The row stays folded until the reader opens it.
    expect(layout(rows)).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "review-arrival:side-1",
      "edit",
      "working-indicator-row",
    ]);
    expect(rows[3]).toMatchObject({ kind: "review-arrival", expanded: false });
    const opened = derive(
      [userEntry, step("read", 2), step("review-call", 4), step("edit", 10)],
      [exchange({ askedBy: { participantId: null }, answeredAt: 8 })],
      { opened: true },
    );
    expect(layout(opened).slice(2, 5)).toEqual([
      "question-side-1",
      "review-arrival:side-1",
      "side-answer:side-1",
    ]);
  });

  it("leaves your side question's status to the box, then lands its row below, open", () => {
    const entries = [userEntry, step("read", 2), step("edit", 10)];
    const live = derive(entries, [exchange({})]);
    // Nothing under the question while the box shows the row.
    expect(layout(live)).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "edit",
      "working-indicator-row",
    ]);
    // The box owns live text, including when the reader watches it.
    const streaming = { ...answer(sideTurnId, at(9)), streaming: true };
    expect(layout(derive(entries, [exchange({ answer: streaming })], { opened: true }))).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "edit",
      "working-indicator-row",
    ]);

    // Done after the agent went on: a link under the question, and the row
    // lands open where the chat had got to, with the answer under it.
    const done = derive([...entries, step("test", 14)], [exchange({ answeredAt: 12 })]);
    expect(layout(done)).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "side-status:side-1 answered-below",
      "edit",
      "review-arrival:side-1",
      "side-answer:side-1",
      "test",
      "working-indicator-row",
    ]);
    expect(done.find((row) => row.kind === "side-status")).toMatchObject({
      rowId: "review-arrival:side-1",
    });
    // It lands on the line of the agent that kept working, which runs on.
    expect(done.find((row) => row.id === "review-arrival:side-1")).toMatchObject({
      expanded: true,
      agentLine: { placement: "through", agent: null },
    });
    expect(done.at(-1)?.agentLine).toMatchObject({ placement: "end", agent: null });
    expect(done.find((row) => row.id === "side-answer:side-1")).toMatchObject({
      sideDetail: { id: "question-side-1" },
    });
    // Folded by the reader, the row stays and the answer goes.
    expect(
      layout(
        derive([...entries, step("test", 14)], [exchange({ answeredAt: 12 })], { opened: false }),
      ),
    ).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "side-status:side-1 answered-below",
      "edit",
      "review-arrival:side-1",
      "test",
      "working-indicator-row",
    ]);
  });

  const batchReview = (
    id: SideTurnId,
    overrides: Partial<SideAnswerView> = {},
    batch = "round-1",
  ): SideAnswerView => {
    const askedBy = { participantId: null };
    const participantId = id === sideTurnId ? astra : ThreadParticipantId.make("other");
    return exchange({
      sideTurnId: id,
      participantId,
      kind: "review",
      askedBy,
      question: {
        ...question(id, at(5)),
        participantId,
        fromAgent: askedBy,
        requestKind: "review",
        requestId: RoomAgentRequestId.make("request-" + id),
        reviewInput: {
          batchId: CommandId.make(batch),
          basis: { kind: "uncommitted", files: 1, truncated: false, capturedAt: at(5) },
          diff: "+test",
        },
      },
      ...overrides,
    });
  };

  it("keeps separate batches apart and posts watched replies once at completion", () => {
    const second = SideTurnId.make("side-2");
    const views = [
      batchReview(sideTurnId, {
        state: "answered",
        answer: { ...answer(sideTurnId, at(6)), completedAt: at(16) },
      }),
      batchReview(second, {
        state: "answered",
        answer: {
          ...answer(second, at(8)),
          participantId: ThreadParticipantId.make("other"),
          completedAt: at(9),
        },
      }),
      batchReview(SideTurnId.make("third"), { state: "failed", error: "Disconnected" }, "round-2"),
      batchReview(SideTurnId.make("fourth"), { state: "stopped" }, "round-2"),
    ];
    const rows = derive([userEntry, step("test", 11)], views, { opened: true });
    expect(layout(rows)).toEqual([
      "user-entry",
      "review-group:round-1",
      "review-group:round-2",
      "review-arrival:third",
      "review-arrival:fourth",
      "review-arrival:side-2",
      "test",
      "review-arrival:side-1",
      "side-answer:side-1",
      "working-indicator-row",
    ]);
    expect(
      findableRowBlocks(rows[1]!, {
        cwd: undefined,
        skills: [],
        visualizations: true,
        sideAnswerRequests: new Set(),
      }),
    ).toEqual([views[0]!.question.text]);
    expect(rows[2]).toMatchObject({
      members: [
        { view: { state: "failed", error: "Disconnected" } },
        { view: { state: "stopped" } },
      ],
    });
    expect(rows[5]).toMatchObject({ view: views[1] });
    expect(rows[8]).toMatchObject({ sideReview: views[0]!.question });
    expect(layout(derive([userEntry, step("test", 11)], views))).toEqual(
      layout(rows).filter((id) => id !== "side-answer:side-1"),
    );
  });

  it("drops a finished review call that its request already shows, and keeps one turned down", () => {
    const call = (id: string, from: number, to: number, result: object) => ({
      id,
      kind: "work" as const,
      createdAt: at(from),
      entry: {
        id,
        createdAt: at(from),
        completedAt: at(to),
        label: "Tool call",
        tone: "tool",
        itemType: "mcp_tool_call",
        detail: "threadlines_room · room_review: agent=GPT-6-Astra request=Check the lock",
        toolResult: JSON.stringify(result),
        executionState: "completed",
        turnId: "turn-1" as never,
      } satisfies WorkLogEntry,
    });
    const steps = (sideAnswers: ReadonlyArray<SideAnswerView>) =>
      derive(
        [
          userEntry,
          call("sent", 4, 10, { outcome: "completed" }),
          call("refused", 4, 6, { outcome: "refused", detail: "Out of quota" }),
          call("no-request", 12, 13, { outcome: "completed" }),
          // It ran at the same time, and its own request is not in the chat.
          call("other", 4, 10, { outcome: "answered", requestId: "request-elsewhere" }),
          call("named", 4, 10, { outcome: "answered", requestId: "request-side-1" }),
        ],
        sideAnswers,
      ).flatMap((row) => (row.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : []));
    expect(steps([batchReview(sideTurnId, { askedBy: { participantId: null } })])).toEqual([
      "refused",
      "no-request",
      "other",
    ]);
    // A review you asked for yourself is not the agent's call.
    expect(steps([batchReview(sideTurnId, { askedBy: null })])).toContain("sent");
  });

  it("keeps streaming text out of find and partial answers in the finished review", () => {
    const live = batchReview(sideTurnId, {
      answer: { ...answer(sideTurnId, at(6)), streaming: true },
    });
    const other = batchReview(SideTurnId.make("other"));
    expect(layout(derive([userEntry], [live, other]))).not.toContain(live.answer!.id);
    expect(layout(derive([userEntry], [live, other], { opened: true }))).not.toContain(
      live.answer!.id,
    );
    const stopped = derive([userEntry], [{ ...live, state: "stopped" }, other]);
    expect(layout(stopped)).toEqual([
      "user-entry",
      "review-group:round-1",
      "review-arrival:side-1",
      "working-indicator-row",
    ]);
  });

  it("moves only recorded replies into the review and keeps cancellation visible", () => {
    const first = batchReview(sideTurnId, { state: "answered", answer: answer(sideTurnId, at(7)) });
    const views = [first, batchReview(SideTurnId.make("other"))];
    const receipt = {
      ...userEntry,
      id: "receipt",
      createdAt: at(8),
      message: {
        ...userEntry.message,
        id: MessageId.make("receipt"),
        createdAt: at(8),
        fromAgent: { participantId: astra },
        requestId: first.question.requestId,
        requestKind: "reply" as const,
      },
    };
    const sent = derive([userEntry, receipt], views);
    expect(layout(sent)).not.toContain("receipt");
    expect(sent.find((row) => row.kind === "review-arrival")).toMatchObject({
      delivery: receipt.message,
    });
    const failed = derive(
      [userEntry, receipt],
      [{ ...first, state: "failed", answer: null, error: "offline", endedAt: at(9) }],
    );
    expect(failed.find((row) => row.kind === "review-arrival")).toMatchObject({
      delivery: receipt.message,
      createdAt: at(9),
    });
    const cancelled = derive(
      [userEntry, { ...receipt, message: { ...receipt.message, requestOutcome: "cancelled" } }],
      views,
    );
    expect(layout(cancelled)).toContain("receipt");
    expect(cancelled.find((row) => row.kind === "review-arrival")).toMatchObject({
      delivery: undefined,
    });
    expect(derive([userEntry], views).find((row) => row.kind === "review-arrival")).toMatchObject({
      delivery: undefined,
    });
  });

  it("says who the working row waits for, and leaves the answerer's step to its row", () => {
    const roomAgentNames = new Map([
      ["primary", "Opus 5.5"],
      [astra, "GPT-6-Astra"],
    ]);
    const call = (kind: "ask" | "review", running = true) => ({
      id: "review-call",
      kind: "work" as const,
      createdAt: at(4),
      entry: {
        id: "review-call",
        createdAt: at(4),
        label: "MCP tool call",
        tone: "tool",
        itemType: "mcp_tool_call",
        detail: `threadlines_room · room_${kind}: agent=GPT-6-Astra request=Check the lock`,
        executionState: running ? "running" : "completed",
        turnId: "turn-1" as never,
      } satisfies WorkLogEntry,
    });
    const reading = { ...step("astra-read", 6).entry, executionState: "running" as const };
    const thinking = {
      id: "astra-think",
      createdAt: at(7),
      label: "Thinking",
      tone: "thinking",
      detail: "The retry path never releases it.",
      executionState: "running",
      redactedThinking: false,
    } satisfies WorkLogEntry;
    const review = (overrides: Parameters<typeof exchange>[0] = {}) =>
      exchange({ askedBy: { participantId: null }, kind: "review", ...overrides });
    /** The working row's words, and whether the reply has a row of its own
     *  in the chat, which names its step (SideRow). */
    const live = (
      entries: Parameters<typeof derive>[0],
      sideAnswers: ReadonlyArray<SideAnswerView>,
      options: {
        readonly requests?: ReadonlyArray<OrchestrationAgentRequest>;
        readonly working?: boolean;
        readonly names?: ReadonlyMap<string, string>;
      } = {},
    ) => {
      const rows = derive(entries, sideAnswers, {
        roomAgentNames: options.names ?? roomAgentNames,
        openAgentRequests: options.requests ?? [],
        working: options.working ?? true,
      });
      const working = rows.find((row) => row.kind === "working");
      return {
        label: working?.kind === "working" ? working.label : null,
        thought: working?.kind === "working" ? working.thought : null,
        row: rows.some((row) => row.kind === "review-arrival"),
      };
    };

    const batch = [batchReview(sideTurnId), batchReview(SideTurnId.make("other"))];
    expect(live([userEntry, call("review")], batch).label).toBe(
      "Opus 5.5 is waiting for 2 reviews",
    );
    expect(
      live([userEntry, call("review")], [{ ...batch[0]!, state: "answered" }, batch[1]!]).label,
    ).toBe("Opus 5.5 is waiting for the last review");
    expect(live([userEntry], batch).label).toBe("Opus 5.5 is working");
    for (const steps of [[reading], [thinking]]) {
      expect(live([userEntry, call("review")], [review({ steps })])).toEqual({
        label: "Opus 5.5 is waiting for the review",
        thought: null,
        row: false,
      });
    }
    // An agent's question: its reply's row names the answerer's step, so the
    // working row only says who it waits for, with its own agent's thought.
    for (const overrides of [
      { steps: [reading] },
      { steps: [thinking] },
      { state: "stopping" as const },
    ]) {
      expect(live([userEntry, call("ask")], [review({ kind: "ask", ...overrides })])).toEqual({
        label: "Opus 5.5 is waiting for GPT-6-Astra",
        thought: null,
        row: true,
      });
    }
    expect(
      live([userEntry, call("ask")], [review({ kind: "ask", steps: [reading] })], {
        names: new Map([[astra, "GPT-6-Astra"]]),
      }).label,
    ).toBe("Waiting for GPT-6-Astra");
    // With no name for the answerer, the row reads the call itself.
    expect(
      live([userEntry, call("ask")], [review({ kind: "ask", steps: [reading] })], {
        names: new Map([["primary", "Opus 5.5"]]),
      }).label,
    ).toBe("Asking GPT-6-Astra");

    expect(live([userEntry, call("review", false)], [review({ steps: [reading] })])).toEqual({
      label: "Opus 5.5 is working",
      thought: null,
      row: false,
    });
    // The user's own side question is not the one the call waits for.
    expect(live([userEntry, call("review")], [exchange({ steps: [reading] })])).toEqual({
      label: "Asking GPT-6-Astra for a review",
      thought: null,
      row: false,
    });
  });

  it("uses a request and arrival for a single review and leaves the working row in place", () => {
    const review = exchange({ kind: "review", askedBy: { participantId: null }, answeredAt: 8 });
    const rows = derive([userEntry, step("work", 6)], [review]);
    expect(layout(rows)).toEqual([
      "user-entry",
      "review-group:side-1",
      "work",
      "review-arrival:side-1",
      "working-indicator-row",
    ]);
    expect(rows[3]?.agentLine?.placement).toBe("through");
    expect(rows[4]?.padTop).toBe(false);
    const final = {
      ...userEntry,
      id: "final",
      createdAt: at(7),
      message: {
        ...userEntry.message,
        createdAt: at(7),
        role: "assistant" as const,
        turnId: "turn-1" as never,
      },
    };
    const settled = derive([userEntry, step("work", 6), final], [review], { working: false });
    expect(settled.at(-1)?.agentLine).toBeUndefined();
  });

  it("keeps the same work groups through lift-off and only then links the answer", () => {
    const entries = [userEntry, step("read", 6), step("edit", 10)];
    const view = exchange({ answeredAt: 8 });
    const waiting = derive(entries, [view], { pending: true });
    expect(layout(waiting)).toEqual([
      "user-entry",
      "question-side-1",
      "read",
      "edit",
      "working-indicator-row",
    ]);
    const landed = derive(entries, [view]);
    expect(layout(landed)).toContain("side-status:side-1 answered-below");
    expect(layout(landed)).toContain("review-arrival:side-1");
    const groups = (rows: MessagesTimelineRow[]) =>
      rows.flatMap((row) =>
        row.kind === "work"
          ? [{ id: row.id, folded: row.folded, entries: row.groupedEntries }]
          : [],
      );
    expect(groups(waiting)).toEqual(groups(landed));
    // Ended before it said anything: a note under the question, and no row.
    const stopped = derive(entries, [exchange({ state: "stopped", outcome: "stopped" })]);
    expect(layout(stopped)).toContain("side-status:side-1 stopped");
    expect(layout(stopped)).not.toContain("side-answer:side-1");
    expect(layout(stopped)).not.toContain("review-arrival:side-1");
    const failed = derive(entries, [exchange({ state: "failed", error: "offline" })]);
    expect(layout(failed)).toContain("side-status:side-1 failed");
    expect(layout(failed)).not.toContain("review-arrival:side-1");
  });

  it("only branches from the requesting agent and ends its last branch there", () => {
    const entries = [userEntry, step("read", 6)];
    const review = exchange({ kind: "review", askedBy: { participantId: null }, answeredAt: 8 });
    const findArrival = (rows: MessagesTimelineRow[]) =>
      rows.find((r) => r.kind === "review-arrival")!;
    expect(
      findArrival(derive(entries, [review], { agent: ThreadParticipantId.make("different") }))
        .agentLine,
    ).toBeUndefined();
    expect(findArrival(derive(entries, [{ ...review, askedBy: null }])).agentLine).toBeUndefined();
    const end = derive(entries, [review], { working: false, opened: true });
    expect(findArrival(end).agentLine?.placement).toBe("end");
    expect(end.at(-1)?.agentLine).toMatchObject({ placement: "past", nested: "end", heads: false });
  });

  it("shows only known outcomes, preserving partial text", () => {
    const review = batchReview(sideTurnId);
    const partial = { ...answer(sideTurnId, at(8)), text: "**One issue**\nmore" };
    const read = (q: ChatMessage, messages: ChatMessage[] = []) =>
      sideResult(
        deriveSideAnswers({ messages: [q, ...messages], activities: [], sideTurns: [] })[0]!,
      );
    expect(read(review.question)).toBe("Ended");
    expect(read(review.question, [partial])).toBe("One issue");
    expect(
      read({ ...review.question, requestOutcome: "failed", requestError: "offline" }, [partial]),
    ).toBe("Failed · offline · One issue");
  });

  it("keeps a side question's live answer in the box even once the agent at work stops", () => {
    // Whether an agent is working can change while the answer is written;
    // the answer must not show in the chat by itself when it does.
    const rows = derive([userEntry, step("read", 2)], [exchange({})], { working: false });
    expect(layout(rows)).toEqual(["user-entry", "read", "question-side-1"]);
  });

  it("posts a watched answer at completion", () => {
    const rows = derive(
      [userEntry, step("read", 2), step("edit", 10), step("test", 14)],
      [exchange({ answeredAt: 12 })],
      { opened: true },
    );
    expect(layout(rows)).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "side-status:side-1 answered-below",
      "edit",
      "review-arrival:side-1",
      "side-answer:side-1",
      "test",
      "working-indicator-row",
    ]);
  });

  it("lays out an answered side question the same way whatever else was said meanwhile", () => {
    // Nothing between the question and its answer: the answer still follows
    // the question's line, so steps that show up later cannot re-lay it out.
    const rows = derive(
      [userEntry, step("read", 2), step("edit", 10)],
      [exchange({ answeredAt: 8 })],
    );
    expect(layout(rows)).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "side-status:side-1 answered-below",
      "review-arrival:side-1",
      "side-answer:side-1",
      "edit",
      "working-indicator-row",
    ]);
  });

  it("stays below the answer it followed when the turn settles and lifts its last steps", () => {
    const response = {
      id: "response-entry",
      kind: "message" as const,
      createdAt: at(10),
      message: {
        id: MessageId.make("response"),
        role: "assistant" as const,
        text: "Fixed the lock.",
        turnId: "turn-1" as never,
        createdAt: at(10),
        completedAt: at(11),
        streaming: false,
      },
    };
    // A step recorded after the answer; a settled turn shows it above it.
    const rows = derive(
      [userEntry, response, step("checkpoint", 21)],
      [exchange({ answeredAt: 13, question: question(sideTurnId, at(12)) })],
      {
        working: false,
      },
    );
    expect(layout(rows)).toEqual([
      "user-entry",
      "checkpoint",
      "response-entry",
      "question-side-1",
      "side-status:side-1 answered-below",
      "review-arrival:side-1",
      "side-answer:side-1",
    ]);
  });

  it("stays where it was asked when a settled turn stands its page at the answer", () => {
    const response = {
      id: "response-entry",
      kind: "message" as const,
      createdAt: at(20),
      message: {
        id: MessageId.make("response"),
        role: "assistant" as const,
        text: "Fixed the lock.",
        turnId: "turn-1" as never,
        createdAt: at(20),
        completedAt: at(21),
        streaming: false,
      },
    };
    const page = {
      id: "page-entry",
      kind: "page" as const,
      createdAt: at(3),
      page: {
        pageId: "page-1" as never,
        versionId: "v1" as never,
        version: 1,
        turnId: "turn-1" as never,
        participantId: null,
        title: "Lock timeline",
        kind: "html" as const,
        height: 400,
        createdAt: at(3),
        updatedAt: at(3),
      },
    };
    // The agent showed a page, was asked a question, and kept working. The
    // page settles at the answer; the exchange keeps its place among the steps.
    const rows = derive(
      [userEntry, step("read", 2), page, step("edit", 10), response],
      [exchange({ answeredAt: 8 })],
      { working: false },
    );
    expect(layout(rows)).toEqual([
      "user-entry",
      "read",
      "question-side-1",
      "side-status:side-1 answered-below",
      "review-arrival:side-1",
      "side-answer:side-1",
      "edit",
      "page-entry",
      "response-entry",
    ]);
  });

  it("waits on a review past a command its agent moved on from", () => {
    const running = (id: string, s: number, entry: Partial<WorkLogEntry>) => ({
      ...step(id, s),
      entry: { ...step(id, s).entry, executionState: "running" as const, ...entry },
    });
    const call = running("call", 6, {
      itemType: "mcp_tool_call",
      detail: "threadlines_room · room_review: agent=GPT-6-Astra request=Check the lock",
    });
    const command = running("server", 1, { itemType: "command_execution", command: "npm start" });
    const said = {
      id: "said",
      kind: "message" as const,
      createdAt: at(3),
      message: {
        id: MessageId.make("said"),
        role: "assistant" as const,
        turnId: command.entry.turnId ?? null,
        text: "The server is up.",
        streaming: false,
        createdAt: at(3),
      },
    };
    const waits = (timelineEntries: Parameters<typeof waitsOnReview>[0]["timelineEntries"]) =>
      waitsOnReview({
        timelineEntries,
        turnId: "turn-1" as never,
        sideAnswers: [exchange({ askedBy: { participantId: null }, kind: "review" })],
        openAgentRequests: [],
      });
    expect(waits([userEntry, command, said, call])).toBe(true);
    expect(waits([userEntry, said, { ...command, createdAt: at(5) }, call])).toBe(false);
  });

  describe("on agents' lines", () => {
    it("names the agent whose first step is to ask for a review", () => {
      const asked = derive(
        [userEntry, step("edit", 20)],
        [batchReview(sideTurnId, { askedBy: { participantId: null } })],
      );
      expect(lines(asked)[layout(asked).indexOf("review-group:round-1")]).toBe("start own named");
      expect(lines(asked).filter((line) => line?.includes("named"))).toHaveLength(1);
    });

    const lines = (rows: ReadonlyArray<MessagesTimelineRow>) =>
      rows.map((row) =>
        row.agentLine
          ? [
              row.agentLine.placement,
              row.agentLine.agent ?? "own",
              ...(row.agentLine.heads ? ["named"] : []),
              ...(row.agentLine.nested ? [`nested-${row.agentLine.nested}`] : []),
              ...(row.agentLine.echoesAnswer ? ["echo"] : []),
            ].join(" ")
          : null,
      );

    it("hangs the working agent's stretch on one line through a side exchange, named once", () => {
      const rows = derive(
        [userEntry, step("read", 2), step("review-call", 4), step("edit", 10)],
        [exchange({ askedBy: { participantId: null }, answeredAt: 8 })],
      );
      expect(layout(rows)).toEqual([
        "user-entry",
        "read",
        "question-side-1",
        "review-arrival:side-1",
        "edit",
        "working-indicator-row",
      ]);
      // The question and the reply's row stay on the asker's line.
      expect(lines(rows)).toEqual([
        null,
        "start own named",
        "through own",
        "through own",
        "through own",
        "end own",
      ]);
    });

    it("hangs another agent answering inside the stretch on a line of its own", () => {
      const sideStep = { ...step("side-read", 6).entry, turnId: null };
      const streaming = { ...answer(sideTurnId, at(7)), streaming: true };
      // Asked through a room tool: the question says who asked.
      const question = {
        ...exchange({}).question,
        fromAgent: { participantId: null },
        requestKind: "ask" as const,
      };
      const asked = [
        exchange({
          askedBy: { participantId: null },
          question,
          steps: [sideStep],
          answer: streaming,
        }),
      ];
      const entries = [userEntry, step("read", 2), step("ask-call", 4)];
      // Folded, the reply is one row under the question.
      expect(layout(derive(entries, asked))).toEqual([
        "user-entry",
        "read",
        "question-side-1",
        "review-arrival:side-1",
        "working-indicator-row",
      ]);
      expect(layout(derive(entries, asked, { opened: true }))).toEqual([
        "user-entry",
        "read",
        "question-side-1",
        "review-arrival:side-1",
        "side-steps:side-1",
        "side-answer:side-1",
        "working-indicator-row",
      ]);
      // Its steps are the stretch it is on for as long as it answers, notes
      // already written or not: they keep landing under the same one answer.
      // They fold once it is done.
      const sideStepsFolded = (views: typeof asked) => {
        const row = derive(entries, views, { opened: true }).find(
          (row) => row.id === "side-steps:side-1",
        );
        return row?.kind === "work" ? row.folded : undefined;
      };
      expect(sideStepsFolded(asked)).toBe(false);
      expect(
        sideStepsFolded([
          exchange({
            askedBy: { participantId: null },
            question,
            steps: [sideStep],
            answeredAt: 9,
          }),
        ]),
      ).toBe(true);
      // Open, its steps and answer hang off the reply's row, while the
      // working agent's line runs past.
      expect(lines(derive(entries, asked, { opened: true }))).toEqual([
        null,
        "start own named",
        "through own",
        "through own",
        "through agent-astra nested-through",
        "through agent-astra nested-end",
        "end own",
      ]);
      const answered = [
        exchange({ askedBy: { participantId: null }, question, steps: [sideStep], answeredAt: 8 }),
      ];
      expect(lines(derive(entries, answered, { opened: true })).slice(3)).toEqual([
        "through own",
        "through agent-astra nested-through",
        "through agent-astra nested-end",
        "end own",
      ]);
    });

    it("names the thread's own agent when it answers on the side inside another agent's stretch", () => {
      const ownQuestion = {
        ...question(sideTurnId, at(5)),
        participantId: undefined,
        fromAgent: { participantId: astra },
        requestKind: "ask" as const,
      };
      const ownAnswer = {
        ...answer(sideTurnId, at(7)),
        participantId: undefined,
        completedAt: at(8),
      };
      const rows = derive(
        [userEntry, step("read", 2), step("ask-call", 4)],
        [
          exchange({
            participantId: null,
            askedBy: { participantId: astra },
            question: ownQuestion,
            steps: [{ ...step("side-read", 6).entry, turnId: null }],
            answer: ownAnswer,
            state: "answered",
          }),
        ],
        { agent: astra },
      );
      expect(layout(rows)).toEqual([
        "user-entry",
        "read",
        "question-side-1",
        "review-arrival:side-1",
        "working-indicator-row",
      ]);
      // Astra's line runs past the question and the reply's row.
      expect(lines(rows)).toEqual([
        null,
        "start agent-astra named",
        "through agent-astra",
        "through agent-astra",
        "end agent-astra",
      ]);
    });

    it("starts a line where the speaker changes, and a hand-off's repeated reply is one line", () => {
      const message = (
        id: string,
        seconds: number,
        fields: Partial<ChatMessage> & Pick<ChatMessage, "role" | "text">,
      ) => ({
        id: `${id}-entry`,
        kind: "message" as const,
        createdAt: at(seconds),
        message: {
          id: MessageId.make(id),
          createdAt: at(seconds),
          completedAt: at(seconds),
          streaming: false,
          ...fields,
        },
      });
      const astraStep = { ...step("astra-read", 5) };
      astraStep.entry = { ...astraStep.entry, turnId: "turn-2" as never };
      const reply = "The lock is released on every path now.";
      const rows = derive(
        [
          userEntry,
          step("read", 2),
          message("opus-answer", 3, {
            role: "assistant",
            text: "Fixed the lock.",
            turnId: "turn-1" as never,
          }),
          message("hand-off", 4, {
            role: "user",
            text: "Check every path releases it.",
            participantId: astra,
            fromAgent: { participantId: null },
            requestKind: "hand_off",
            requestOutcome: "answered",
          }),
          astraStep,
          message("astra-answer", 6, {
            role: "assistant",
            text: reply,
            participantId: astra,
            turnId: "turn-2" as never,
          }),
          message("reply", 7, {
            role: "user",
            text: reply,
            fromAgent: { participantId: astra },
            requestKind: "reply",
          }),
        ],
        [],
        { working: false },
      );
      expect(lines(rows)).toEqual([
        null,
        "start own named",
        "end own",
        // A hand-off is its writer speaking.
        "single own named",
        "start agent-astra named",
        "end agent-astra",
        "single agent-astra named echo",
      ]);
    });

    it("keeps the thread's own agent's finished work its own while another agent works", () => {
      const response = {
        id: "response-entry",
        kind: "message" as const,
        createdAt: at(3),
        message: {
          id: MessageId.make("response"),
          role: "assistant" as const,
          text: "Fixed the lock.",
          turnId: "turn-1" as never,
          createdAt: at(3),
          completedAt: at(3),
          streaming: false,
        },
      };
      const toAstra = {
        ...userEntry,
        id: "to-astra-entry",
        createdAt: at(4),
        message: { ...userEntry.message, id: MessageId.make("to-astra"), createdAt: at(4) },
      };
      const astraStep = { ...step("astra-read", 5) };
      astraStep.entry = { ...astraStep.entry, turnId: "turn-2" as never };
      const rows = derive([userEntry, step("read", 2), response, toAstra, astraStep], [], {
        agent: astra,
        working: true,
      });
      expect(layout(rows)).toEqual([
        "user-entry",
        "read",
        "response-entry",
        "to-astra-entry",
        "astra-read",
        "working-indicator-row",
      ]);
      // Astra is at work; the earlier turn is still the thread's own agent's.
      expect(lines(rows)).toEqual([
        null,
        "start own named",
        "end own",
        null,
        "start agent-astra named",
        "end agent-astra",
      ]);
    });

    it("lands a side answer posted after the stretch on a row of its own", () => {
      const response = {
        id: "response-entry",
        kind: "message" as const,
        createdAt: at(10),
        message: {
          id: MessageId.make("response"),
          role: "assistant" as const,
          text: "Fixed the lock.",
          turnId: "turn-1" as never,
          createdAt: at(10),
          completedAt: at(11),
          streaming: false,
        },
      };
      const sideStep = { ...step("side-read", 12).entry, turnId: null };
      const rows = derive(
        [userEntry, step("read", 2), response],
        [exchange({ answeredAt: 13, steps: [sideStep] })],
        { working: false },
      );
      expect(layout(rows)).toEqual([
        "user-entry",
        "read",
        "question-side-1",
        "side-status:side-1 answered-below",
        "response-entry",
        "review-arrival:side-1",
        "side-steps:side-1",
        "side-answer:side-1",
      ]);
      expect(lines(rows)).toEqual([
        null,
        "start own named",
        "through own",
        "through own",
        "end own",
        // Off the main agent's line: the row names the answerer, and its
        // steps and answer hang under it.
        null,
        "through agent-astra",
        "end agent-astra",
      ]);
    });

    it("keeps an exchange on the asker's line when its turn stopped right after asking", () => {
      // Asked through a room tool: the question says who asked.
      const asked = {
        ...question(sideTurnId, at(5)),
        fromAgent: { participantId: null },
        requestKind: "ask" as const,
      };
      const rows = derive(
        [userEntry, step("read", 2), step("review-call", 4)],
        [exchange({ askedBy: { participantId: null }, question: asked, answeredAt: 8 })],
        { working: false },
      );
      expect(layout(rows)).toEqual([
        "user-entry",
        "read",
        "question-side-1",
        "review-arrival:side-1",
      ]);
      expect(lines(rows)).toEqual([null, "start own named", "through own", "end own"]);
    });
  });
});

describe("side exchange rows", () => {
  const view = (overrides: Partial<SideAnswerView>): SideAnswerView => {
    const sideTurnId = overrides.sideTurnId ?? SideTurnId.make("side-1");
    return {
      sideTurnId,
      participantId: astra,
      kind: "ask",
      askedBy: null,
      question: question(sideTurnId, "2026-01-01T00:00:01Z"),
      answer: answer(sideTurnId, "2026-01-01T00:00:05Z"),
      steps: [],
      state: "answered",
      error: null,
      ...overrides,
    };
  };

  it("opens your question's row by default and folds reviews and agents' questions", () => {
    const yours = view({});
    const agents = view({ sideTurnId: SideTurnId.make("agent"), askedBy: { participantId: null } });
    const review = view({
      sideTurnId: SideTurnId.make("review"),
      kind: "review",
      askedBy: { participantId: null },
    });
    const none = new Map<SideTurnId, boolean>();
    expect([yours, agents, review].map((v) => sideOpen(v, none))).toEqual([true, false, false]);
    // The reader's choice wins either way.
    const flipped = new Map([
      [yours.sideTurnId, false],
      [agents.sideTurnId, true],
    ]);
    expect([yours, agents, review].map((v) => sideOpen(v, flipped))).toEqual([false, true, false]);
    // Find opens what is folded, a live agent's question included. A review
    // still running has no row yet.
    const liveReview = { ...review, state: "answering" as const };
    expect(foldedSideExchanges([yours, agents, review, liveReview], none)).toEqual([
      agents.sideTurnId,
      review.sideTurnId,
    ]);
    expect(
      foldedSideExchanges(
        [yours, { ...agents, state: "answering" }],
        new Map([[yours.sideTurnId, false]]),
      ),
    ).toEqual([yours.sideTurnId, agents.sideTurnId]);
  });

  it("names how an exchange ended apart from its answer", () => {
    expect(sideStatus(view({}))).toBeNull();
    expect(sideStatus(view({ state: "stopped", outcome: "stopped" }))).toBe("Stopped");
    expect(sideStatus(view({ state: "failed", error: "offline" }))).toBe("Failed · offline");
    expect(sideStatus(view({ state: "failed", outcome: "timeout" }))).toBe("Timed out");
    expect(sideResult(view({ state: "failed", outcome: "timeout" }))).toBe(
      "Timed out · Yes, except when the write fails.",
    );
    // A finished row says it is done, whatever its answer opens with.
    const plan = { ...view({}).answer!, text: "I'll compare the two.\n\nBoth are safe." };
    expect(sideEnding(view({ answer: plan }))).toEqual({
      status: "Answered",
      text: "I'll compare the two.",
    });
    // One that says what it came to shows that instead.
    expect(
      sideEnding(view({ kind: "review", answer: { ...plan, headline: "Both are safe." } })),
    ).toEqual({ status: "Reviewed", text: "Both are safe." });
    // Nor does it fall back to the plan when its last part is only a table.
    expect(sideEnding(view({ answer: { ...plan, headline: "" } })).text).toBe("");
    expect(sideEnding(view({ state: "failed", outcome: "timeout" })).status).toBe("Timed out");
    expect(sideEnding(view({ state: "stopped", answer: null })).status).toBe("Ended");
  });

  it("finds an agent's question as its plain text, and a live reply's row not at all", () => {
    const context = {
      cwd: undefined,
      skills: [],
      visualizations: true,
      sideAnswerRequests: new Set<never>(),
    };
    const sideTurnId = SideTurnId.make("agent");
    const asked = {
      ...question(sideTurnId, "2026-01-01T00:00:01Z"),
      text: "  Is `release()` called on **every** path?\n",
      fromAgent: { participantId: null },
      requestKind: "ask" as const,
    };
    const rows = sideExchangeRows({
      view: view({
        sideTurnId,
        askedBy: { participantId: null },
        question: asked,
        answer: null,
        state: "answering",
      }),
      askedAtMs: 0,
      publishedAtMs: null,
      compact: false,
      expanded: false,
    }).asked;
    expect(rows.map((row) => row.kind)).toEqual(["message", "review-arrival"]);
    expect(findableRowBlocks(rows[0]!, context)).toEqual([
      "Is `release()` called on **every** path?",
    ]);
    expect(findableRowBlocks(rows[1]!, context)).toBeNull();
  });
});
