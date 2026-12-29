import { describe, expect, it } from "vite-plus/test";
import {
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  EventId,
  MessageId,
  SideTurnId,
  TurnId,
  type OrchestrationThreadActivity,
} from "@threadlines/contracts";
import { deriveWorkLogEntries, type WorkLogEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import { feedTailSteps } from "./feed";
import { feedPartId, type FeedView } from "./feedView";
import {
  computeStableMessagesTimelineRows,
  NO_STABLE_TIMELINE_ROWS,
  deriveFindTimelineRows,
  deriveMessagesTimelineRows,
  resolveAssistantMessageCopyState,
} from "./MessagesTimeline.logic";
import type { SideAnswerView } from "./sideAnswers";

describe("resolveAssistantMessageCopyState", () => {
  it("omits inline visualization directives from copied assistant text", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: 'Summary\n\n::codex-inline-vis{file="connection-map.html"}',
        streaming: false,
      }),
    ).toEqual({
      text: "Summary",
      visible: true,
    });
  });
});

describe("deriveMessagesTimelineRows", () => {
  it("keeps a subagent's own tool calls out of the conversation's work rows", () => {
    const workEntry = (id: string, overrides: Partial<WorkLogEntry> = {}) => ({
      id,
      kind: "work" as const,
      createdAt: "2026-01-01T00:00:00Z",
      entry: {
        id,
        createdAt: "2026-01-01T00:00:00Z",
        label: id,
        tone: "tool" as const,
        turnId: "turn-1" as never,
        ...overrides,
      },
    });

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        workEntry("main-read"),
        workEntry("child-read", { sourceAgentThreadId: "agent-1" }),
        workEntry("child-edit", { sourceAgentThreadId: "agent-1" }),
        workEntry("main-edit"),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    // One group of the main agent's two rows: the receipt's "2 actions" count
    // comes straight off this list, so excluding here excludes from the count.
    expect(rows.length).toBe(1);
    const [row] = rows;
    expect(row?.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : null).toEqual([
      "main-read",
      "main-edit",
    ]);
  });

  it("keeps private thinking out of the work rows while it runs", () => {
    const workEntry = (id: string, overrides: Partial<WorkLogEntry> = {}) => ({
      id,
      kind: "work" as const,
      createdAt: "2026-01-01T00:00:00Z",
      entry: {
        id,
        createdAt: "2026-01-01T00:00:00Z",
        label: id,
        tone: "tool" as const,
        turnId: "turn-1" as never,
        ...overrides,
      },
    });

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        workEntry("main-read"),
        workEntry("private-think", {
          tone: "thinking",
          redactedThinking: true,
          executionState: "running",
        }),
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    // Private thinking is status (the working anchor names it), never a row —
    // so its completion can never remove a row the user was looking at.
    const workRow = rows.find((row) => row.kind === "work");
    expect(
      workRow?.kind === "work" ? workRow.groupedEntries.map((entry) => entry.id) : null,
    ).toEqual(["main-read"]);
  });

  it("hands the working row all foreground commands still running, oldest first", () => {
    const workEntry = (id: string, overrides: Partial<WorkLogEntry> = {}) => ({
      id,
      kind: "work" as const,
      createdAt: "2026-01-01T00:00:00Z",
      entry: {
        id,
        createdAt: "2026-01-01T00:00:00Z",
        label: id,
        tone: "tool" as const,
        turnId: "turn-1" as never,
        ...overrides,
      },
    });
    const command = workEntry("test-run", {
      itemType: "command_execution",
      executionState: "running",
      toolCallId: "toolu_1",
      outputPreview: "PASS src/a.test.ts\n",
      outputUpdatedAt: "2026-01-01T00:00:05Z",
    });
    const siblingCommand = workEntry("build-run", {
      itemType: "command_execution",
      executionState: "running",
      toolCallId: "toolu_3",
      createdAt: "2026-01-01T00:00:10Z",
    });
    const workingCommands = (timelineEntries: ReturnType<typeof workEntry>[]) => {
      const rows = deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: true,
        activeTurnId: "turn-1" as never,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      });
      const working = rows.find((row) => row.kind === "working");
      return working?.kind === "working" ? working.commands : undefined;
    };

    expect(workingCommands([workEntry("main-read"), command])).toEqual([
      {
        id: "test-run",
        toolCallId: "toolu_1",
        label: "Running a command",
        startedAt: "2026-01-01T00:00:00Z",
        streamedOutput: "PASS src/a.test.ts\n",
        outputUpdatedAt: "2026-01-01T00:00:05Z",
      },
    ]);
    // A quicker command started alongside it ending doesn't hide it, and a still-running sibling stays tracked too.
    expect(
      workingCommands([
        command,
        workEntry("lint", { itemType: "command_execution", toolCallId: "toolu_2" }),
        siblingCommand,
      ]),
    ).toEqual([
      {
        id: "test-run",
        toolCallId: "toolu_1",
        label: "Running a command",
        startedAt: "2026-01-01T00:00:00Z",
        streamedOutput: "PASS src/a.test.ts\n",
        outputUpdatedAt: "2026-01-01T00:00:05Z",
      },
      {
        id: "build-run",
        toolCallId: "toolu_3",
        label: "Running a command",
        startedAt: "2026-01-01T00:00:10Z",
        streamedOutput: null,
        outputUpdatedAt: null,
      },
    ]);
    // Once it has ended there is no command to show.
    expect(workingCommands([workEntry("test-run", { itemType: "command_execution" })])).toEqual([]);
  });

  it("keeps one work group when live agent commentary interleaves with the turn's steps", () => {
    const workEntry = (id: string, createdAt: string) => ({
      id,
      kind: "work" as const,
      createdAt,
      entry: {
        id,
        createdAt,
        label: id,
        tone: "tool" as const,
        turnId: "turn-1" as never,
      },
    });
    // The live entry's timestamp moves with every streamed update, so if it
    // could split work groups, the receipt would flicker as the agent streams.
    const liveEntry = {
      id: "subagent-live:turn-1:agent-1",
      kind: "subagent-live" as const,
      createdAt: "2026-01-01T00:00:05Z",
      live: {
        id: "subagent-live:turn-1:agent-1",
        createdAt: "2026-01-01T00:00:05Z",
        turnId: "turn-1" as never,
        agentThreadId: "agent-1",
        label: "Subagent",
        role: null,
        objective: null,
        body: "Checking the runtime path.",
        model: null,
        reasoningEffort: null,
      },
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        workEntry("main-read", "2026-01-01T00:00:00Z"),
        liveEntry,
        workEntry("main-edit", "2026-01-01T00:00:10Z"),
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    // One work group plus the always-present working anchor for the live turn.
    expect(rows).toHaveLength(2);
    const [row, anchorRow] = rows;
    expect(row?.kind === "work" ? row.groupedEntries.map((entry) => entry.id) : null).toEqual([
      "main-read",
      "main-edit",
    ]);
    expect(row?.kind === "work" ? row.isLive : null).toBe(true);
    expect(anchorRow?.kind).toBe("working");
  });

  it("only enables assistant copy for the terminal assistant message in a turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "user-1-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:00Z",
          message: {
            id: "user-1" as never,
            role: "user",
            text: "Write a poem",
            turnId: null,
            createdAt: "2026-01-01T00:00:00Z",
            streaming: false,
          },
        },
        {
          id: "assistant-thought-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-thought" as never,
            role: "assistant",
            text: "I should ground this first.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            completedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "Here is the poem.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:20Z",
            completedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => row.kind)).toEqual(["message", "message", "message"]);
    const [, note, answer] = rows;
    expect(note?.kind === "message" && note.showAssistantCopyButton).toBe(false);
    expect(answer?.kind === "message" && answer.showAssistantCopyButton).toBe(true);
  });

  it("moves settled-turn work that trails the response above the assistant message", () => {
    const workEntry = (id: string, createdAt: string) => ({
      id,
      kind: "work" as const,
      createdAt,
      entry: {
        id,
        createdAt,
        label: id,
        tone: "tool" as const,
        turnId: "turn-1" as never,
      },
    });

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        workEntry("ran-command", "2026-01-01T00:00:05Z"),
        {
          id: "assistant-final-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-final" as never,
            role: "assistant",
            text: "All done.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            completedAt: "2026-01-01T00:00:20Z",
            streaming: false,
          },
        },
        // Turn-end bookkeeping (the checkpoint's changed-files activity) is
        // recorded after the response completes.
        workEntry("checkpoint-files", "2026-01-01T00:00:21Z"),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    // The trailing activity folds into the work group above the response; the
    // response stays the turn's last row.
    expect(rows.map((row) => row.kind)).toEqual(["work", "message"]);
    const [workRow] = rows;
    expect(
      workRow?.kind === "work" ? workRow.groupedEntries.map((entry) => entry.id) : null,
    ).toEqual(["ran-command", "checkpoint-files"]);
  });

  it("puts a page a settled turn showed after its reply above that reply, and marks a later turn's update", () => {
    const page = (turnId: string, versionId: string, createdAt: string) => ({
      id: `page:page-1:${turnId}`,
      kind: "page" as const,
      createdAt,
      page: {
        pageId: "page-1" as never,
        versionId: versionId as never,
        version: versionId === "v1" ? 1 : 2,
        turnId: turnId as never,
        participantId: null,
        title: "Funnel",
        kind: "html" as const,
        height: 400,
        createdAt,
        updatedAt: createdAt,
      },
    });
    const reply = (id: string, turnId: string, createdAt: string) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt,
      message: {
        id: id as never,
        role: "assistant" as const,
        text: "Here it is.",
        turnId: turnId as never,
        createdAt,
        completedAt: createdAt,
        streaming: false,
      },
    });

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        reply("reply-1", "turn-1", "2026-01-01T00:00:10Z"),
        page("turn-1", "v1", "2026-01-01T00:00:11Z"),
        page("turn-2", "v2", "2026-01-01T00:00:20Z"),
        reply("reply-2", "turn-2", "2026-01-01T00:00:21Z"),
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    expect(rows.map((row) => (row.kind === "page" ? `page:${row.updated}` : row.id))).toEqual([
      "page:false",
      "reply-1-entry",
      "page:true",
      "reply-2-entry",
    ]);
  });

  it("keeps a page where it was shown while its agent works on, then settles it above the reply", () => {
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const step = (second: number) => ({
      id: `step-${second}`,
      kind: "work" as const,
      createdAt: at(second),
      entry: {
        id: `step-${second}`,
        createdAt: at(second),
        label: `step-${second}`,
        tone: "tool" as const,
        turnId: "turn-1" as never,
      },
    });
    const shown = (pageId: string, second: number) => ({
      id: `page:${pageId}:turn-1`,
      kind: "page" as const,
      createdAt: at(second),
      page: {
        pageId: pageId as never,
        versionId: `${pageId}-v1` as never,
        version: 1,
        turnId: "turn-1" as never,
        participantId: null,
        title: "Funnel",
        kind: "html" as const,
        height: 400,
        createdAt: at(second),
        updatedAt: at(second),
      },
    });
    // Two steps, a page, many more steps than a working chat lists, a second
    // page, one more step.
    const turn = [
      step(1),
      step(2),
      shown("first", 3),
      ...[4, 5, 6, 7, 8, 9, 10, 11].map(step),
      shown("second", 12),
      step(13),
    ];
    const derive = (
      timelineEntries: Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"],
      isWorking: boolean,
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking,
        ...(isWorking ? { activeTurnId: "turn-1" as never, activeTurnInProgress: true } : {}),
        activeTurnStartedAt: isWorking ? at(0) : null,
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      });
    const stepsOf = (rows: ReturnType<typeof derive>) =>
      rows.map((row) =>
        row.kind === "work"
          ? `work:${row.groupedEntries.length}:${row.folded}`
          : row.kind === "page"
            ? `page:${row.page.pageId}`
            : row.kind,
      );

    // Still working: each page stands between the steps before and after it,
    // on the agent's line.
    const working = derive(turn, true);
    expect(stepsOf(working).slice(0, 5)).toEqual([
      "work:2:true",
      "page:first",
      "work:8:true",
      "page:second",
      "work:1:false",
    ]);
    expect(working.slice(0, 5).map((row) => row.agentLine?.placement)).toEqual([
      "start",
      "through",
      "through",
      "through",
      "through",
    ]);

    // Working, but the chat has not been told the turn's id: the page still
    // stays put while the turn's note is streaming.
    const unnamed = deriveMessagesTimelineRows({
      timelineEntries: [
        step(1),
        shown("first", 3),
        step(4),
        {
          id: "note-entry",
          kind: "message" as const,
          createdAt: at(5),
          message: {
            id: "note" as never,
            role: "assistant" as const,
            text: "Checking the numbers",
            turnId: "turn-1" as never,
            createdAt: at(5),
            streaming: true,
          },
        },
      ],
      isWorking: true,
      activeTurnStartedAt: at(0),
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });
    expect(unnamed.slice(0, 4).map((row) => row.kind)).toEqual(["work", "page", "work", "message"]);

    // Answered: the steps read as one folded stretch, then the pages in the
    // order they were shown, then the reply. The turn's late bookkeeping
    // joins the steps.
    const answered = derive(
      [
        ...turn,
        {
          id: "reply-entry",
          kind: "message" as const,
          createdAt: at(20),
          message: {
            id: "reply" as never,
            role: "assistant" as const,
            text: "Here it is.",
            turnId: "turn-1" as never,
            createdAt: at(20),
            completedAt: at(20),
            streaming: false,
          },
        },
        step(21),
      ],
      false,
    );
    expect(stepsOf(answered)).toEqual(["work:12:true", "page:first", "page:second", "message"]);
    // The pages open the answer: the line bends into the first, and the rest
    // of the answer sits past the bend.
    expect(answered.map((row) => row.agentLine?.placement)).toEqual([
      "start",
      "end",
      "past",
      "past",
    ]);
    expect(answered.map((row) => row.agentLine?.heads)).toEqual([true, false, false, false]);
  });

  it("bends the line into a page or command card that ends a turn, and names the agent on a page that starts one", () => {
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const step = {
      id: "step",
      kind: "work" as const,
      createdAt: at(1),
      entry: {
        id: "step",
        createdAt: at(1),
        label: "step",
        tone: "tool" as const,
        turnId: "turn-1" as never,
      },
    };
    const shown = {
      id: "page:page-1:turn-1",
      kind: "page" as const,
      createdAt: at(2),
      page: {
        pageId: "page-1" as never,
        versionId: "v1" as never,
        version: 1,
        turnId: "turn-1" as never,
        participantId: null,
        title: "Funnel",
        kind: "html" as const,
        height: 400,
        createdAt: at(2),
        updatedAt: at(2),
      },
    };
    const reply = {
      id: "reply-entry",
      kind: "message" as const,
      createdAt: at(3),
      message: {
        id: "reply" as never,
        role: "assistant" as const,
        text: "Here it is.",
        turnId: "turn-1" as never,
        createdAt: at(3),
        completedAt: at(3),
        streaming: false,
      },
    };
    const lines = (
      timelineEntries: Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"],
    ) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      }).map((row) => [row.kind, row.agentLine?.placement, row.agentLine?.heads]);

    // The turn ended on its pages, with no reply: the first opens the answer.
    const second = {
      ...shown,
      id: "page:page-2:turn-1",
      page: { ...shown.page, pageId: "page-2" as never, versionId: "v2" as never },
    };
    expect(lines([step, shown, second])).toEqual([
      ["work", "start", true],
      ["page", "end", false],
      ["page", "past", false],
    ]);
    // A page an earlier turn ended on stays on the line above a later turn's reply.
    const later = {
      ...reply,
      message: { ...reply.message, turnId: "turn-2" as never },
    };
    expect(lines([step, shown, later])).toEqual([
      ["work", "start", true],
      ["page", "through", false],
      ["message", "end", false],
    ]);
    // The turn's steps are gone: the page opens the answer and names its agent.
    expect(lines([shown, reply])).toEqual([
      ["page", "single", true],
      ["message", "past", false],
    ]);

    // A command card is part of the answer too: the line bends into it, and
    // into the first of a card and a page shown together.
    const card = {
      id: "command-request:request-1",
      kind: "command-request" as const,
      createdAt: at(2),
      request: {
        requestId: "request-1" as never,
        turnId: "turn-1" as never,
        participantId: null,
        command: "pnpm install",
        reason: "It needs your password.",
        dialect: "posix" as const,
        dismissedAt: null,
        createdAt: at(2),
        updatedAt: at(2),
      },
    };
    expect(lines([step, card, reply])).toEqual([
      ["work", "start", true],
      ["command-request", "end", false],
      ["message", "past", false],
    ]);
    expect(lines([step, card, { ...shown, createdAt: at(2) }, reply])).toEqual([
      ["work", "start", true],
      ["command-request", "end", false],
      ["page", "past", false],
      ["message", "past", false],
    ]);
    // The turn ended on its card, with no reply.
    expect(lines([step, card])).toEqual([
      ["work", "start", true],
      ["command-request", "end", false],
    ]);
  });

  it("keeps the active turn's trailing work below its streamed commentary", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-commentary-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:05Z",
          message: {
            id: "assistant-commentary" as never,
            role: "assistant",
            text: "Let me check that file.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:05Z",
            streaming: false,
          },
        },
        {
          id: "live-read",
          kind: "work" as const,
          createdAt: "2026-01-01T00:00:10Z",
          entry: {
            id: "live-read",
            createdAt: "2026-01-01T00:00:10Z",
            label: "live-read",
            tone: "tool" as const,
            turnId: "turn-1" as never,
          },
        },
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    // Mid-turn a tool that starts after streamed commentary is the newest
    // activity — it must not jump above the text.
    expect(rows.map((row) => row.kind)).toEqual(["message", "work", "working"]);
  });

  it("puts a suggested note after its turn's content, and one without a turn above the working row", () => {
    const suggestion = (id: string, turnId: string | null, createdAt: string) => ({
      id: id as never,
      projectId: "project-1" as never,
      title: `Note ${id}`,
      summary: "One line.",
      text: "The text.",
      author: {
        kind: "agent" as const,
        threadId: "thread-1" as never,
        participantId: null,
        agentName: "Codex",
      },
      turnId: turnId as never,
      createdAt,
    });
    const message = (id: string, role: "user" | "assistant", turnId: string, minute: number) => ({
      id: `${id}-entry`,
      kind: "message" as const,
      createdAt: `2026-01-01T00:${minute}:00Z`,
      message: {
        id: id as never,
        role,
        text: id,
        turnId: turnId as never,
        createdAt: `2026-01-01T00:${minute}:00Z`,
        ...(role === "assistant" ? { completedAt: `2026-01-01T00:${minute}:30Z` } : {}),
        streaming: false,
      },
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        message("ask-1", "user", "turn-1", 10),
        message("answer-1", "assistant", "turn-1", 11),
        message("ask-2", "user", "turn-2", 20),
        {
          id: "live-read",
          kind: "work" as const,
          createdAt: "2026-01-01T00:21:00Z",
          entry: {
            id: "live-read",
            createdAt: "2026-01-01T00:21:00Z",
            label: "live-read",
            tone: "tool" as const,
            turnId: "turn-2" as never,
          },
        },
      ],
      isWorking: true,
      activeTurnId: "turn-2" as never,
      activeTurnStartedAt: "2026-01-01T00:20:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
      noteSuggestions: [
        suggestion("outside", null, "2026-01-01T00:05:00Z"),
        suggestion("live", "turn-2", "2026-01-01T00:21:30Z"),
        suggestion("earlier", "turn-1", "2026-01-01T00:10:30Z"),
      ],
    });

    expect(rows.map((row) => row.id)).toEqual([
      "ask-1-entry",
      "answer-1-entry",
      "note-suggestion:earlier",
      "ask-2-entry",
      expect.any(String),
      "note-suggestion:live",
      "note-suggestion:outside",
      "working-indicator-row",
    ]);
    // On the live turn's line, not its own agent's stretch: the working row keeps it.
    const live = rows.find((row) => row.id === "note-suggestion:live");
    expect(live?.agentLine?.placement).toBe("through");
  });

  it("marks only the active assistant turn as streaming for copy controls", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-one-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:10Z",
          message: {
            id: "assistant-one" as never,
            role: "assistant",
            text: "Earlier response.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            completedAt: "2026-01-01T00:00:11Z",
            streaming: false,
          },
        },
        {
          id: "assistant-two-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-two" as never,
            role: "assistant",
            text: "Active response.",
            turnId: "turn-2" as never,
            createdAt: "2026-01-01T00:00:20Z",
            completedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      isWorking: false,
      activeTurnInProgress: true,
      activeTurnId: "turn-2" as never,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRows[0]?.assistantCopyStreaming).toBe(false);
    expect(assistantRows[0]?.assistantTurnInProgress).toBe(false);
    expect(assistantRows[1]?.assistantCopyStreaming).toBe(true);
    expect(assistantRows[1]?.assistantTurnInProgress).toBe(true);
  });

  it("does not attach assistant diff summaries from a different turn", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:20Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "No changes",
            turnId: "turn-current" as never,
            createdAt: "2026-01-01T00:00:20Z",
            completedAt: "2026-01-01T00:00:30Z",
            streaming: false,
          },
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map([
        [
          "assistant-1" as never,
          {
            turnId: "turn-stale" as never,
            completedAt: "2026-01-01T00:00:30Z",
            assistantMessageId: "assistant-1" as never,
            checkpointTurnCount: 2,
            files: [{ path: "src/index.ts", additions: 3, deletions: 1 }],
          },
        ],
      ]),
      revertTurnCountByUserMessageId: new Map(),
    });

    const assistantRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "message" }> =>
        row.kind === "message" && row.message.role === "assistant",
    );

    expect(assistantRow?.assistantTurnDiffSummary).toBeUndefined();
  });

  it("marks only the latest active-turn work group as live while working", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "work-before-response",
          kind: "work",
          createdAt: "2026-01-01T00:00:01Z",
          entry: {
            id: "thinking-1",
            createdAt: "2026-01-01T00:00:01Z",
            label: "Thinking",
            detail: "Working through the next step",
            tone: "thinking",
            executionState: "running",
            turnId: "turn-1" as never,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:02Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "I am checking that.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:02Z",
            streaming: false,
          },
        },
        {
          id: "work-after-response",
          kind: "work",
          createdAt: "2026-01-01T00:00:03Z",
          entry: {
            id: "search-1",
            createdAt: "2026-01-01T00:00:03Z",
            label: "Searched web",
            tone: "tool",
            itemType: "web_search",
            executionState: "completed",
            turnId: "turn-1" as never,
          },
        },
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const workRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "work" }> => row.kind === "work",
    );

    expect(workRows.map((row) => row.isLive)).toEqual([false, true]);
    expect(workRows.map((row) => row.liveStartedAt)).toEqual([null, "2026-01-01T00:00:00Z"]);
  });

  it("names the latest provider lifecycle status on the working anchor instead of a row", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "provider-preparing-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:01Z",
          entry: {
            id: "provider-preparing",
            createdAt: "2026-01-01T00:00:01Z",
            label: "Preparing provider turn",
            detail: "Preparing context and provider session before handing off to the provider",
            tone: "info",
            providerLifecyclePhase: "preparing",
            turnId: null,
          },
        },
        {
          id: "provider-started-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:02Z",
          entry: {
            id: "provider-started",
            createdAt: "2026-01-01T00:00:02Z",
            label: "Waiting for model response",
            detail: "Provider accepted the turn and is preparing a response",
            tone: "thinking",
            providerLifecyclePhase: "waiting-for-model",
            turnId: "turn-1" as never,
          },
        },
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    // Lifecycle narration renders no rows: the working anchor is the single
    // connection status, so the chat never says "preparing" twice.
    const workRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "work" }> => row.kind === "work",
    );
    expect(workRows.flatMap((row) => row.groupedEntries)).toEqual([]);
    const workingRow = rows.find((row) => row.kind === "working");
    expect(workingRow?.kind === "working" ? workingRow.label : null).toBe("Waiting for model");
  });

  it("hides provider lifecycle status after concrete turn activity appears", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "provider-started-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:01Z",
          entry: {
            id: "provider-started",
            createdAt: "2026-01-01T00:00:01Z",
            label: "Waiting for model response",
            detail: "Provider accepted the turn and is preparing a response",
            tone: "thinking",
            providerLifecyclePhase: "waiting-for-model",
            turnId: "turn-1" as never,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:02Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "I am checking that.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:02Z",
            streaming: false,
          },
        },
        {
          id: "tool-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:03Z",
          entry: {
            id: "tool-1",
            createdAt: "2026-01-01T00:00:03Z",
            label: "Listed directory",
            tone: "tool",
            itemType: "command_execution",
            turnId: "turn-1" as never,
          },
        },
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const workRows = rows.filter(
      (row): row is Extract<(typeof rows)[number], { kind: "work" }> => row.kind === "work",
    );

    expect(workRows).toHaveLength(1);
    expect(workRows[0]?.groupedEntries.map((entry) => entry.id)).toEqual(["tool-1"]);
    expect(workRows[0]?.isLive).toBe(true);
    // With the lifecycle status stale, the anchor goes back to the generic label.
    const workingRow = rows.find((row) => row.kind === "working");
    expect(workingRow?.kind === "working" ? workingRow.label : null).toBe("Working");
  });

  it("settles a running command when later same-turn thinking reviews its output", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:01Z",
          entry: {
            id: "command-1",
            createdAt: "2026-01-01T00:00:01Z",
            label: "Ran command",
            tone: "tool",
            itemType: "command_execution",
            executionState: "running",
            turnId: "turn-1" as never,
          },
        },
        {
          id: "thinking-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:02Z",
          entry: {
            id: "thinking-1",
            createdAt: "2026-01-01T00:00:02Z",
            label: "Thinking",
            detail: "Reviewing command output",
            tone: "thinking",
            executionState: "running",
            turnId: "turn-1" as never,
          },
        },
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const workRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "work" }> => row.kind === "work",
    );

    expect(workRow?.groupedEntries[0]?.executionState).toBe("completed");
    expect(workRow?.groupedEntries[1]?.executionState).toBe("running");
  });

  it("settles a running command when a later same-turn assistant message starts", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "command-entry",
          kind: "work",
          createdAt: "2026-01-01T00:00:01Z",
          entry: {
            id: "command-1",
            createdAt: "2026-01-01T00:00:01Z",
            label: "Ran command",
            tone: "tool",
            itemType: "command_execution",
            executionState: "running",
            turnId: "turn-1" as never,
          },
        },
        {
          id: "assistant-entry",
          kind: "message",
          createdAt: "2026-01-01T00:00:02Z",
          message: {
            id: "assistant-1" as never,
            role: "assistant",
            text: "The command finished.",
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:02Z",
            streaming: true,
          },
        },
      ],
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const workRow = rows.find(
      (row): row is Extract<(typeof rows)[number], { kind: "work" }> => row.kind === "work",
    );

    expect(workRow?.groupedEntries[0]?.executionState).toBe("completed");
  });
});

describe("finished turns and the live step", () => {
  const userEntry = (id: string, createdAt: string) => ({
    id: `${id}-entry`,
    kind: "message" as const,
    createdAt,
    message: {
      id: id as never,
      role: "user" as const,
      text: "Fix the PR row",
      turnId: null,
      createdAt,
      streaming: false,
    },
  });
  const assistantEntry = (
    id: string,
    createdAt: string,
    completedAt?: string,
    turnId = "turn-1",
  ) => ({
    id: `${id}-entry`,
    kind: "message" as const,
    createdAt,
    message: {
      id: id as never,
      role: "assistant" as const,
      text: id,
      turnId: turnId as never,
      createdAt,
      ...(completedAt ? { completedAt } : {}),
      streaming: false,
    },
  });
  const workEntry = (id: string, createdAt: string, entry: Partial<WorkLogEntry> = {}) => ({
    id,
    kind: "work" as const,
    createdAt,
    entry: {
      id,
      createdAt,
      label: "Read file",
      tone: "tool" as const,
      itemType: "dynamic_tool_call" as const,
      toolTitle: "Read file",
      detail: "apps/web/src/service.ts",
      turnId: "turn-1" as never,
      ...entry,
    },
  });
  const settledTurn = [
    userEntry("user-1", "2026-01-01T00:00:00Z"),
    assistantEntry("note", "2026-01-01T00:00:05Z", "2026-01-01T00:00:06Z"),
    workEntry("read", "2026-01-01T00:00:07Z"),
    assistantEntry("answer", "2026-01-01T00:01:00Z", "2026-01-01T00:01:15Z"),
  ];
  const derive = (
    timelineEntries: Parameters<typeof deriveMessagesTimelineRows>[0]["timelineEntries"],
    overrides: Partial<Parameters<typeof deriveMessagesTimelineRows>[0]> = {},
  ) =>
    deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
      ...overrides,
    });
  const messageRow = (rows: ReturnType<typeof derive>, id: string) => {
    const row = rows.find((candidate) => candidate.id === `${id}-entry`);
    return row?.kind === "message" ? row : undefined;
  };

  it("keeps a finished turn's story in place and puts the footer on its answer", () => {
    const rows = derive(settledTurn);

    // Nothing folds: the note and the step stay where they were.
    expect(rows.map((row) => row.id)).toEqual([
      "user-1-entry",
      "note-entry",
      "read",
      "answer-entry",
    ]);
    expect(messageRow(rows, "note")).toMatchObject({ settledNote: true, turnSummary: null });
    expect(messageRow(rows, "answer")).toMatchObject({
      settledNote: false,
      turnSummary: { workedMs: 75_000 },
    });
  });

  it("hangs a turn's work on one line that bends into its answer, without moving a thing", () => {
    const live = derive(settledTurn, {
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
    });
    const settled = derive(settledTurn);
    const placement = (rows: ReturnType<typeof derive>) =>
      rows.map((row) => [row.kind, row.agentLine?.placement ?? null, row.padTop]);

    // While it works, everything after your message hangs on the agent's
    // line, named at the first row, down into the working row.
    expect(placement(live)).toEqual([
      ["message", null, false],
      ["message", "start", true],
      ["work", "through", false],
      ["message", "through", true],
      ["working", "end", false],
    ]);
    // When it ends the line bends into the answer; only the line's end moves,
    // never the room above a row.
    expect(placement(settled)).toEqual([
      ["message", null, false],
      ["message", "start", true],
      ["work", "through", false],
      ["message", "end", true],
    ]);
  });

  describe("the Feed", () => {
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}Z`;
    const feed: { feed: FeedView } = { feed: { heldAt: null, opened: new Set() } };
    const opened = (...ids: string[]) => ({ feed: { heldAt: null, opened: new Set(ids) } });
    const heldAt = (second: number) => ({
      feed: { heldAt: at(second), opened: new Set<string>() },
    });
    const working = {
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: at(0),
    };
    const saying = (id: string, second: number, text: string) => {
      const entry = assistantEntry(id, at(second));
      return { ...entry, message: { ...entry.message, text } };
    };
    type Rows = ReturnType<typeof derive>;
    const ids = (entries: ReadonlyArray<WorkLogEntry>) => entries.map(({ id }) => id).join("+");
    /** Each row in a word or two, without the working line. */
    const shown = (rows: Rows) =>
      rows.flatMap((row) => {
        if (row.kind === "working") return [];
        // Only there for the agents a turn without an answer ran, and it had none.
        if (row.kind === "work" && row.groupedEntries.length === 0) return [];
        if (row.kind === "feed-update") {
          const words = row.note === null ? "" : `${row.note.id}: `;
          return [`${row.open ? "open" : "short"} ${words}${ids(row.entries)}`];
        }
        if (row.kind === "work") {
          if (!row.feedTail) return [ids(row.groupedEntries)];
          const { listed, behind } = feedTailSteps(row.groupedEntries, row.feedTail);
          return [`newest ${ids(listed)}${behind.length === 0 ? "" : `, behind ${ids(behind)}`}`];
        }
        return [row.kind === "feed" ? "feed" : row.id.replace(/-entry$/u, "")];
      });
    const feedOf = (rows: Rows) => {
      const row = rows.find((candidate) => candidate.kind === "feed");
      return row?.kind === "feed" ? row : undefined;
    };
    const turn = [
      userEntry("user", at(0)),
      workEntry("read-1", at(1)),
      assistantEntry("note-1", at(2)),
      workEntry("read-2", at(3)),
      assistantEntry("note-2", at(4)),
      workEntry("read-3", at(5)),
      assistantEntry("note-3", at(6)),
      workEntry("read-4", at(7)),
    ];
    const answered = [...turn, assistantEntry("answer", at(8), at(9))];
    const next = userEntry("next", at(10));

    it("shortens an update when the next one's first step lands, never when words do", () => {
      const live = derive(turn, { ...working, ...feed });
      const drawn = [
        "user",
        "feed",
        "short note-1: read-2",
        "short note-2: read-3",
        "note-3",
        "newest read-4",
      ];
      expect(shown(live)).toEqual(drawn);
      expect(feedOf(live)).toMatchObject({
        live: true,
        runningGroupId: "note-3",
        updateCount: 4,
        noteIds: ["note-1", "note-2", "note-3"],
        // It heads the agent's line, where the first step did.
        padTop: true,
        agentLine: { placement: "start", heads: true, turnId: "turn-1" },
      });
      expect(feedOf(live)!.groups.map(({ id, entries }) => [id, ids(entries)])).toEqual([
        ["steps", "read-1"],
        ["note-1", "read-2"],
        ["note-2", "read-3"],
        ["note-3", "read-4"],
      ]);

      // Words alone may be the answer, and nothing above an answer moves.
      expect(shown(derive(answered, { ...working, ...feed }))).toEqual([...drawn, "answer"]);
      expect(shown(derive(answered, feed))).toEqual([...drawn, "answer"]);
      const steps = [...answered, workEntry("read-5", at(9))];
      const goesOn = [
        "user",
        "feed",
        "short note-2: read-3",
        "short note-3: read-4",
        "answer",
        "newest read-5",
      ];
      expect(shown(derive(steps, { ...working, ...feed }))).toEqual(goesOn);
      // Stopped there, it keeps its steps where they are.
      expect(shown(derive(steps, feed))).toEqual(goesOn);
      expect(shown(derive(turn, feed))).toEqual(drawn);
    });

    it("never folds words that are still coming in", () => {
      const writing = assistantEntry("writing", at(2));
      const rows = derive(
        [
          userEntry("user", at(0)),
          assistantEntry("note", at(1)),
          { ...writing, message: { ...writing.message, streaming: true } },
          userEntry("next", at(3)),
          assistantEntry("answer", at(4), at(5), "turn-2"),
        ],
        { ...working, ...feed },
      );
      expect(shown(rows)).toContain("writing");
    });

    it("counts a note without steps that folded, so its Feed opens", () => {
      const rows = derive(
        [
          userEntry("user", at(0)),
          assistantEntry("note-1", at(1)),
          workEntry("read", at(2)),
          assistantEntry("note-2", at(3)),
          assistantEntry("answer", at(4), at(5)),
          next,
        ],
        feed,
      );
      expect(shown(rows)).toEqual(["user", "feed", "answer", "next"]);
      expect(feedOf(rows)!.updateCount).toBe(2);
    });

    it("keeps a line for what an agent did before its first words", () => {
      expect(shown(derive(turn.slice(0, 4), { ...working, ...feed }))).toEqual([
        "user",
        "feed",
        "short read-1",
        "note-1",
        "newest read-2",
      ]);
    });

    it("folds the updates once you write back, and opens them again", () => {
      const rows = (view = feed) => derive([...answered, next], view);
      expect(shown(rows())).toEqual(["user", "feed", "answer", "next"]);
      const { id } = feedOf(rows())!;
      // One update opens under the Feed's words.
      expect(shown(rows(opened(feedPartId(id, "note-1"))))).toEqual([
        "user",
        "feed",
        "note-1",
        "open read-2",
        "answer",
        "next",
      ]);
      // The whole list has every note in full, over what came of it.
      expect(shown(rows(opened(id)))).toEqual([
        "user",
        "feed",
        "short read-1",
        "note-1",
        "short read-2",
        "note-2",
        "short read-3",
        "note-3",
        "short read-4",
        "answer",
        "next",
      ]);
      // It stopped without an answer: what it said last stays.
      expect(shown(derive([...turn, next], feed))).toEqual(["user", "feed", "note-3", "next"]);
    });

    it("folds nothing the reader has hold of, and adds what lands below it", () => {
      expect(shown(derive(turn, { ...working, ...heldAt(3) }))).toEqual([
        "user",
        "feed",
        "short read-1",
        "note-1",
        "newest read-2",
        "note-2",
        "newest read-3",
        "note-3",
        "newest read-4",
      ]);
      // Your next message, sent from another device, waits too.
      expect(shown(derive([...answered, next], heldAt(9)))).toEqual([
        ...shown(derive(answered, feed)),
        "next",
      ]);
    });

    it("adds a few steps of each update under a reader who holds the chat, and a line for the rest", () => {
      const steps = (name: string, ...seconds: number[]) =>
        seconds.map((second) => workEntry(`${name}-${second}`, at(second)));
      const long = [
        userEntry("user", at(0)),
        assistantEntry("one", at(1)),
        // Started before every step the reader saw, and ended after them.
        workEntry("one-slow", at(1), { completedAt: at(6) }),
        ...steps("one", 2, 3),
        // One they saw, whose command ended much later in the background.
        workEntry("one-background", at(4), { completedAt: at(30), backgroundedAt: at(4) }),
        ...steps("one", 5, 7, 8, 9, 10),
        assistantEntry("two", at(11)),
        ...steps("two", 12, 13, 14, 15, 16),
      ];
      expect(shown(derive(long, { ...working, ...heldAt(5) }))).toEqual([
        "user",
        "feed",
        "one",
        "newest one-3+one-background+one-5+one-slow+one-7+one-8, behind one-9+one-10",
        "two",
        "newest two-12+two-13+two-14, behind two-15+two-16",
      ]);
      // Following again, it is back to the newest ones.
      expect(shown(derive(long, { ...working, ...feed })).at(-1)).toBe(
        "newest two-14+two-15+two-16",
      );
    });

    it("keeps what may be the answer, and what an agent last said", () => {
      // Long, or something it wanted seen.
      const kept = [
        saying("long", 2, "word ".repeat(200)),
        saying("picture", 3, "Here it is:\n\n![The page](/tmp/page.png)"),
        saying("code", 4, "Run this:\n\n```sh\nmake\n```"),
        saying("table", 5, "| A | B |\n| - | - |\n| 1 | 2 |"),
        saying("picture-link", 5, "Here it is: [the page](/tmp/page.png)"),
        saying("picture-path", 5, "Here it is: /tmp/page.png"),
        saying("indented", 5, "Run this:\n\n    make"),
        saying("quote", 5, "Part 1 is running.\n\n> Keep the lid open until 7:15 PM."),
      ];
      const rows = derive(
        [
          userEntry("user", at(0)),
          ...kept,
          assistantEntry("folds", at(6)),
          workEntry("read", at(7)),
          assistantEntry("answer", at(8), at(9)),
          next,
        ],
        feed,
      );
      expect(shown(rows)).toEqual([
        "user",
        "feed",
        "long",
        "picture",
        "code",
        "table",
        "picture-link",
        "picture-path",
        "indented",
        "quote",
        "answer",
        "next",
      ]);

      // You wrote back mid-turn, or it handed over to another agent.
      const steered = [
        ...turn,
        userEntry("steer", at(8)),
        assistantEntry("note-4", at(9)),
        workEntry("read-5", at(10)),
        assistantEntry("answer", at(11), at(12)),
      ];
      expect(shown(derive(steered, feed))).toEqual([
        "user",
        "feed",
        "note-3",
        "steer",
        "feed",
        "note-4",
        "newest read-5",
        "answer",
      ]);
      const handOff = userEntry("hand-off", at(8));
      const handedOver = [
        ...turn,
        {
          ...handOff,
          message: {
            ...handOff.message,
            fromAgent: { participantId: null },
            requestKind: "hand_off" as const,
          },
        },
        assistantEntry("next-agent", at(9), at(10), "turn-2"),
      ];
      expect(shown(derive(handedOver, feed))).toContain("note-3");
    });

    it("reads a turn an error cut short in the order it happened, through each Retry", () => {
      const sentTo = (model: string) => ({
        modelSelection: { instanceId: "opencode" as never, model },
        nameIndex: 1,
      });
      // Neither comes from a tool, as the fixture's own steps do.
      const withoutTool = ({ entry, ...row }: ReturnType<typeof workEntry>) => {
        const { itemType: _itemType, toolTitle: _toolTitle, ...rest } = entry;
        return { ...row, entry: rest };
      };
      const failed = (id: string, second: number, model = "big-pickle") =>
        withoutTool(
          workEntry(id, at(second), {
            label: "Runtime error",
            tone: "error",
            detail: "You've hit the free limit.",
            activityKind: "runtime.error",
            turnId: null,
            sentTo: sentTo(model),
          }),
        );
      const asked = (id: string, second: number, model: string) =>
        withoutTool(
          workEntry(id, at(second), {
            providerLifecyclePhase: "preparing",
            turnId: null,
            sentTo: sentTo(model),
          }),
        );
      const headings = (rows: Rows) =>
        rows.flatMap((row) => (row.agentLine?.heads ? [row.agentLine.asWritten] : []));
      const cutShort = [
        userEntry("user", at(0)),
        asked("sent", 0, "big-pickle"),
        assistantEntry("opening", at(1), at(1)),
        workEntry("read-1", at(2)),
        failed("limit", 3),
      ];
      const stopped = derive(cutShort, feed);
      expect(shown(stopped)).toEqual(["user", "feed", "opening", "newest read-1", "limit"]);
      // Its first words are no answer, and the error is not another agent's.
      expect(messageRow(stopped, "opening")).toMatchObject({
        turnSummary: null,
        settledNote: false,
      });
      expect(headings(stopped)).toHaveLength(1);
      expect(shown(derive([...cutShort, next], feed))).toEqual([
        "user",
        "feed",
        "opening",
        "limit",
        "next",
      ]);
      // Without a Feed too.
      const plain = derive(cutShort);
      expect(shown(plain)).toEqual(["user", "opening", "read-1+limit"]);
      expect(messageRow(plain, "opening")).toMatchObject({ turnSummary: null });

      // The same error again takes the first one's place.
      const again = [...cutShort, asked("retry", 4, "big-pickle"), failed("limit-2", 5)];
      const twice = derive(again, feed);
      expect(shown(twice)).toEqual(["user", "feed", "opening", "newest read-1", "limit-2"]);
      expect(ids(feedOf(twice)!.groups[0]!.entries)).toBe("read-1+limit-2");

      // So it does when the Retry got as far, and the first words are still no answer.
      const asFar = derive(
        [
          ...cutShort,
          asked("retry", 4, "big-pickle"),
          assistantEntry("opening-2", at(5), at(5), "turn-2"),
          workEntry("read-2", at(6), { turnId: "turn-2" as never }),
          failed("limit-2", 7),
        ],
        feed,
      );
      expect(shown(asFar).filter((row) => row.startsWith("limit"))).toEqual(["limit-2"]);
      expect(messageRow(asFar, "opening")?.turnSummary).toBeNull();
      expect(messageRow(asFar, "opening-2")?.turnSummary).toBeNull();

      // Once another agent has joined, an error doesn't say which model hit it.
      const other = assistantEntry("reviewer", at(4), at(4), "turn-r");
      const inRoom = derive(
        [
          ...cutShort,
          { ...other, message: { ...other.message, participantId: "reviewer" as never } },
          failed("limit-2", 5),
          asked("retry", 6, "big-pickle"),
          failed("limit-3", 7),
        ],
        feed,
      );
      expect(shown(inRoom).join(" ")).toContain("limit-2");
      expect(shown(inRoom).join(" ")).toContain("limit-3");

      const reply = assistantEntry("answer", at(8), at(9), "turn-2");
      const replied = derive([...again, asked("retry-2", 7, "big-pickle"), reply], feed);
      expect(shown(replied)).toEqual([
        "user",
        "feed",
        "opening",
        "newest read-1",
        "limit-2",
        "answer",
      ]);
      expect(headings(replied)).toHaveLength(1);
      expect(messageRow(replied, "answer")?.turnSummary).not.toBeNull();

      // On another model, what the Retry did is under that model's name.
      const switched = [
        ...cutShort,
        asked("retry", 4, "deepseek"),
        failed("limit-2", 5, "deepseek"),
      ];
      const both = derive(switched, feed);
      expect(shown(both).filter((row) => row.startsWith("limit"))).toEqual(["limit", "limit-2"]);
      expect(headings(both).at(-1)?.modelSelection.model).toBe("deepseek");
      expect(headings(both)).toHaveLength(2);
    });

    it("keeps a step that waited for you, with what the agent said before it", () => {
      const waited = (fields: Partial<WorkLogEntry>, after = [next]) =>
        derive(
          [
            userEntry("user", at(0)),
            assistantEntry("note-1", at(1)),
            assistantEntry("note-2", at(2)),
            workEntry("waited", at(3), fields),
            assistantEntry("note-3", at(4), at(5)),
            workEntry("read", at(6)),
            assistantEntry("answer", at(7), at(8)),
            ...after,
          ],
          feed,
        );
      const question: Partial<WorkLogEntry> = {
        itemType: "dynamic_tool_call",
        toolTitle: "Question",
        detail: "Which?",
      };
      const expected = ["user", "feed", "note-2", "waited", "answer", "next"];
      expect(shown(waited(question))).toEqual(expected);
      // Until then the question stands for itself, with no line about it.
      expect(shown(waited(question, []))).toEqual([
        "user",
        "feed",
        "short note-1: ",
        "note-2",
        "waited",
        "note-3",
        "newest read",
        "answer",
      ]);

      const signIn = waited({
        tone: "error",
        authReconnect: { provider: "codex" as never, command: "codex login", message: "Sign in" },
      });
      expect(shown(signIn)).toEqual(expected);
      // The note it wrote since proves the sign-in works again, folded or not.
      const { shared } = computeStableMessagesTimelineRows(signIn, NO_STABLE_TIMELINE_ROWS);
      expect(shared.resolvedProviderAuthReconnectIds).toEqual(new Set(["waited"]));

      // An error of the agent's own stays too.
      expect(
        shown(
          waited({ tone: "error", itemType: undefined as never, detail: "Lost the connection" }),
        ),
      ).toEqual(["user", "feed", "waited", "answer", "next"]);
    });

    it("starts again under your answer to a question it stopped for", () => {
      const picked = userEntry("picked", at(9));
      const rows = derive(
        [
          ...turn,
          workEntry("asked", at(8), { itemType: "dynamic_tool_call", toolTitle: "Question" }),
          {
            ...picked,
            message: {
              ...picked.message,
              turnId: "turn-1" as never,
              questionReply: { items: [], chatReply: null, agentWaited: true, standIn: true },
            },
          },
          assistantEntry("note-4", at(10)),
          workEntry("read-5", at(11)),
        ],
        { ...working, ...feed },
      );
      expect(shown(rows)).toEqual([
        "user",
        "feed",
        "note-3",
        "asked",
        "picked",
        "feed",
        "note-4",
        "newest read-5",
      ]);
      expect(rows.flatMap((row) => (row.kind === "feed" ? [row.live] : []))).toEqual([false, true]);
    });

    describe("what the agent made for you", () => {
      const onTurn = { turnId: "turn-1" as never, createdAt: at(3), updatedAt: at(3) };
      const made = [
        {
          id: "page",
          kind: "page" as const,
          createdAt: at(3),
          page: {
            ...onTurn,
            pageId: "demo" as never,
            versionId: "v1" as never,
            version: 1,
            participantId: null,
            title: "Demo",
            kind: "html" as const,
            height: 400,
          },
        },
        {
          id: "mcp-app",
          kind: "mcp-app" as const,
          createdAt: at(3),
          app: {
            turnId: onTurn.turnId,
            toolCallId: "call-1",
            ref: { server: "deploys", tool: "list", resourceUri: "ui://deploys/list" },
          },
        },
        {
          id: "proposed-plan",
          kind: "proposed-plan" as const,
          createdAt: at(3),
          proposedPlan: {
            ...onTurn,
            id: "plan-1" as never,
            planMarkdown: "# Add saving",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
          },
        },
        {
          id: "command-request",
          kind: "command-request" as const,
          createdAt: at(3),
          request: {
            ...onTurn,
            requestId: "request-1" as never,
            participantId: null,
            command: "pnpm install",
            reason: "It needs your password.",
            dialect: "posix" as const,
            dismissedAt: null,
          },
        },
      ];
      const lineOf = (rows: Rows, ...rowIds: string[]) =>
        rowIds.map((id) => {
          const row = rows.find((candidate) => candidate.id === id);
          return [id, row?.agentLine?.placement];
        });

      it.each(made)("opens the answer with a $kind, off the line its work hangs on", (panel) => {
        const worked = [
          userEntry("user", at(0)),
          assistantEntry("note-1", at(1)),
          workEntry("read-1", at(2)),
          panel,
          assistantEntry("note-2", at(4)),
          workEntry("read-2", at(5)),
        ];
        // Where it was shown while the agent works on.
        const live = derive(worked, { ...working, ...feed });
        expect(shown(live)).toEqual([
          "user",
          "feed",
          "short note-1: read-1",
          panel.id,
          "note-2",
          "newest read-2",
        ]);
        expect(lineOf(live, panel.id)).toEqual([[panel.id, "through"]]);

        const answer = [...worked, assistantEntry("answer", at(6), at(7))];
        const settled = derive(answer, feed);
        expect(shown(settled)).toEqual([
          "user",
          "feed",
          "short note-1: read-1",
          "note-2",
          "newest read-2",
          panel.id,
          "answer",
        ]);
        const past = [
          [panel.id, "end"],
          ["answer-entry", "past"],
        ];
        expect(lineOf(settled, panel.id, "answer-entry")).toEqual(past);

        const later = derive([...answer, next], feed);
        expect(shown(later)).toEqual(["user", "feed", panel.id, "answer", "next"]);
        expect(lineOf(later, panel.id, "answer-entry")).toEqual(past);
        // Nor is it one of the updates the Feed lists.
        const listed = derive([...answer, next], opened(feedOf(later)!.id));
        expect(shown(listed).slice(-3)).toEqual([panel.id, "answer", "next"]);
        expect(feedOf(listed)!.listEndId).toBe(listed.at(-4)!.id);
        expect(messageRow(listed, "answer")!.divided).toBeUndefined();
      });

      it("keeps the line running past a plan that names no turn while the agent works on", () => {
        const plan = made[2]!;
        const live = derive(
          [
            userEntry("user", at(0)),
            workEntry("read-1", at(2)),
            { ...plan, proposedPlan: { ...plan.proposedPlan!, turnId: null } } as typeof plan,
          ],
          { ...working, ...feed },
        );
        expect(lineOf(live, plan.id, live.at(-1)!.id)).toEqual([
          [plan.id, "through"],
          [live.at(-1)!.id, "end"],
        ]);
      });

      it("leaves it under the last words of a turn that worked on and never replied", () => {
        const page = made[0]!;
        const begun = [
          userEntry("user", at(0)),
          workEntry("read-1", at(1)),
          assistantEntry("note-1", at(2)),
        ];
        const stopped = [...begun, page, workEntry("read-2", at(4))];
        const rows = derive(stopped, feed);
        expect(shown(rows)).toEqual([
          "user",
          "feed",
          "short read-1",
          "note-1",
          "page",
          "newest read-2",
        ]);
        expect(lineOf(rows, "note-1-entry", "page")).toEqual([
          ["note-1-entry", "through"],
          ["page", "through"],
        ]);
        expect(shown(derive([...stopped, next], feed))).toEqual([
          "user",
          "feed",
          "note-1",
          "page",
          "next",
        ]);

        // Its last step can have started before the page came.
        const cutOff = derive([...begun, workEntry("read-2", at(2)), page], feed);
        expect(shown(cutOff).slice(-3)).toEqual(["note-1", "newest read-2", "page"]);
        expect(lineOf(cutOff, "page")).toEqual([["page", "end"]]);
        // The call that showed it is no more work, so those words are the reply.
        const showing = workEntry("show", at(2), {
          itemType: "mcp_tool_call",
          mcpCall: { server: "threadlines_pages", tool: "show_page" },
        });
        const replied = shown(derive([...begun, showing, page], feed));
        expect(replied.indexOf("page")).toBeLessThan(replied.indexOf("note-1"));

        // Nothing moves as an old chat's steps come in, or the checkpoint's files.
        const loading = derive([...begun, page], {
          ...feed,
          incompleteTurnIds: new Set(["turn-1" as never]),
        });
        expect(shown(loading).slice(-2)).toEqual(["note-1", "page"]);
        const files = workEntry(`${CHECKPOINT_FILES_ACTIVITY_ID_PREFIX}1`, at(5));
        const saved = derive([...begun, workEntry("read-2", at(2)), page, files], feed);
        expect(shown(saved).slice(-3)[0]).toBe("note-1");
        expect(shown(saved).at(-1)).toBe("page");
      });

      it("counts the checks a turn ran after what it showed", () => {
        const rows = derive(
          [
            userEntry("user", at(0)),
            assistantEntry("note-1", at(1)),
            made[0]!,
            workEntry("test", at(4), {
              itemType: "command_execution",
              command: "npm test",
              executionState: "completed",
              exitCode: 0,
            }),
          ],
          feed,
        );
        expect(shown(rows).indexOf("note-1")).toBeLessThan(shown(rows).indexOf("page"));
        expect(messageRow(rows, "note-1")!.turnSummary?.agentChecks).toHaveLength(1);
      });

      it("leaves it above what you wrote back while the turn went on", () => {
        const steered = derive(
          [
            userEntry("user", at(0)),
            workEntry("read-1", at(2)),
            made[0]!,
            assistantEntry("note-1", at(4)),
            userEntry("steer", at(5)),
            workEntry("read-2", at(6)),
            assistantEntry("answer", at(7), at(8)),
          ],
          feed,
        );
        expect(shown(steered)).toEqual([
          "user",
          "feed",
          "page",
          "note-1",
          "steer",
          "feed",
          "newest read-2",
          "answer",
        ]);
      });
    });

    const sideTurnId = SideTurnId.make("side");
    const asked = (state: "answering" | "answered") => {
      const question = userEntry("ask", at(4)).message;
      const view: SideAnswerView = {
        sideTurnId,
        participantId: "reviewer" as never,
        kind: "ask",
        askedBy: { participantId: null },
        question: { ...question, sideTurnId, fromAgent: { participantId: null } },
        answer:
          state === "answered"
            ? { ...assistantEntry("reply", at(8), at(8)).message, sideTurnId }
            : null,
        steps: [workEntry("reviewed", at(5)).entry],
        state,
        error: null,
        ...(state === "answered" ? { endedAt: at(8) } : {}),
      };
      return { ...working, sideAnswers: [view] };
    };

    it("draws the work of an agent it asked, and folds the question once that is answered", () => {
      const asking = [
        userEntry("user", at(0)),
        assistantEntry("note", at(2)),
        workEntry("read", at(3)),
      ];
      const waiting = derive(asking, { ...asked("answering"), ...feed });
      expect(shown(waiting)).toEqual([
        "user",
        "feed",
        "note",
        "newest read",
        "ask",
        "review-arrival:side",
      ]);
      expect(feedOf(waiting)!.groups.map(({ id, entries }) => [id, ids(entries)])).toEqual([
        ["note", "read"],
        ["side", "reviewed"],
      ]);

      // The answer landing moves nothing above it: the agent going on does.
      expect(shown(derive(asking, { ...asked("answered"), ...feed }))).toEqual(shown(waiting));

      const back = [...asking, assistantEntry("after", at(9)), workEntry("edit", at(10))];
      const drawn = (view = feed) => derive(back, { ...asked("answered"), ...view });
      const folded = ["review-arrival:side", "after", "newest edit"];
      expect(shown(drawn())).toEqual(["user", "feed", "short note: read", ...folded]);
      const { id, foldedAskIds } = feedOf(drawn())!;
      expect(foldedAskIds).toEqual(["ask"]);
      // It is back with the update that asked, and stays while the reader holds it.
      expect(shown(drawn(opened(feedPartId(id, "note"))))).toEqual([
        "user",
        "feed",
        "note",
        "open read",
        "ask",
        ...folded,
      ]);
      expect(shown(drawn(heldAt(6)))).toContain("ask");

      // It ended its turn meanwhile, and another agent has the next one.
      const later = derive(
        [
          ...asking,
          assistantEntry("answer", at(5), at(5)),
          userEntry("next", at(6)),
          workEntry("other", at(7), { turnId: "turn-2" as never }),
          {
            ...assistantEntry("other-answer", at(9), at(10), "turn-2"),
            message: {
              ...assistantEntry("other-answer", at(9), at(10), "turn-2").message,
              participantId: "other" as never,
            },
          },
        ],
        { ...asked("answered"), isWorking: false, activeTurnInProgress: false, ...feed },
      );
      expect(
        later.flatMap((row) => (row.kind === "feed" ? [row.groups.map(({ id }) => id)] : [])),
      ).toEqual([["note", "side"], ["steps"]]);
    });

    it("leaves the waits for you and for an agent it asked out of an update's time", () => {
      const run = workEntry("run", at(3), {
        completedAt: at(14),
        approvalWaits: [[Date.parse(at(6)), Date.parse(at(13))]],
      });
      const rows = derive(
        [
          userEntry("user", at(0)),
          assistantEntry("note", at(2)),
          run,
          assistantEntry("after", at(15)),
          workEntry("edit", at(16)),
        ],
        { ...asked("answered"), ...feed },
      );
      const update = rows.find((row) => row.kind === "feed-update");
      // 13 seconds, less the agent's 4 to 8 and yours from 6 to 13.
      expect(update).toMatchObject({ note: { id: "note" }, durationMs: 4_000 });
    });
  });

  it("names a stretch by its turn even when its first steps name none", () => {
    // Reasoning can arrive without a turn id; the stretch is still the turn's.
    const rows = derive([
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      workEntry("thinking", "2026-01-01T00:00:02Z", { turnId: null }),
      assistantEntry("answer", "2026-01-01T00:00:10Z", "2026-01-01T00:00:11Z", "turn-7"),
    ]);
    expect(rows.map((row) => [row.agentLine?.placement, row.agentLine?.turnId])).toEqual([
      [undefined, undefined],
      ["start", "turn-7"],
      ["end", "turn-7"],
    ]);
  });

  it("names a whole stretch the way its first stamped message recorded its agent", () => {
    const sol = { instanceId: "codex" as never, model: "gpt-6.1-sol" };
    const asHigh = {
      modelSelection: { ...sol, options: [{ id: "reasoningEffort", value: "high" }] },
      nameIndex: 1,
    };
    const asLow = {
      modelSelection: { ...sol, options: [{ id: "reasoningEffort", value: "low" }] },
      nameIndex: 1,
    };
    const stamped = (entry: ReturnType<typeof assistantEntry>, asWritten: typeof asHigh) => ({
      ...entry,
      message: { ...entry.message, agentModels: { primary: asWritten } },
    });
    const rows = derive([
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      workEntry("read", "2026-01-01T00:00:01Z"),
      stamped(assistantEntry("note", "2026-01-01T00:00:02Z", "2026-01-01T00:00:03Z"), asHigh),
      stamped(assistantEntry("answer", "2026-01-01T00:00:10Z", "2026-01-01T00:00:11Z"), asLow),
    ]);
    // The steps before the first stamp take it too, and a later stamp in the
    // same stretch does not rename it.
    expect(rows.map((row) => row.agentLine?.asWritten ?? null)).toEqual([
      null,
      asHigh,
      asHigh,
      asHigh,
    ]);
  });

  const imported = (entry: ReturnType<typeof assistantEntry>) => ({
    ...entry,
    message: { ...entry.message, turnId: null, imported: true as const },
  });

  it("knows an imported message once the line the move left is no longer loaded", () => {
    const rows = derive([
      imported(assistantEntry("answer-there", "2026-01-01T00:00:01Z")),
      userEntry("user-1", "2026-01-01T00:00:02Z"),
      assistantEntry("answer-here", "2026-01-01T00:00:03Z"),
    ]);
    expect(
      rows.flatMap((row) => (row.agentLine ? [[row.id, row.agentLine.brought ?? false]] : [])),
    ).toEqual([
      ["answer-there-entry", true],
      ["answer-here-entry", false],
    ]);
  });

  it("knows which rows a moved chat brought from the computer it came from", () => {
    const movedIn = (
      id: string,
      createdAt: string,
      agentGot: "memory" | "fell_back",
    ): Parameters<typeof derive>[0][number] => ({
      id,
      kind: "moved-in",
      createdAt,
      movedIn: {
        id,
        createdAt,
        fromLabel: "Mac mini",
        movedAt: createdAt,
        agentGot,
        brought: [],
        left: [],
      },
    });
    const rows = derive([
      imported(assistantEntry("answer-there", "2026-01-01T00:00:01Z")),
      workEntry("step-there", "2026-01-01T00:00:02Z", { turnId: null }),
      movedIn("moved-in", "2026-01-01T00:00:03Z", "memory"),
      userEntry("user-1", "2026-01-01T00:00:04Z"),
      workEntry("step-here", "2026-01-01T00:00:05Z"),
      // Its session couldn't be resumed here. The step above is still this computer's.
      movedIn("fell-back", "2026-01-01T00:00:06Z", "fell_back"),
      workEntry("later-step-here", "2026-01-01T00:00:07Z", { turnId: "turn-2" as never }),
    ]);
    expect(
      rows.flatMap((row) => (row.agentLine ? [[row.id, row.agentLine.brought ?? false]] : [])),
    ).toEqual([
      ["answer-there-entry", true],
      ["step-there", true],
      ["step-here", false],
      ["later-step-here", false],
    ]);
  });

  it("folds a stretch once the agent writes again, and keeps the one it is on open", () => {
    const entries = [
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      assistantEntry("note-1", "2026-01-01T00:00:02Z", "2026-01-01T00:00:03Z"),
      workEntry("read-1", "2026-01-01T00:00:04Z"),
      assistantEntry("note-2", "2026-01-01T00:00:10Z", "2026-01-01T00:00:11Z"),
      workEntry("read-2", "2026-01-01T00:00:12Z"),
    ];
    const folds = (rows: ReturnType<typeof derive>) =>
      rows.flatMap((row) => (row.kind === "work" ? [[row.id, row.folded]] : []));

    expect(
      folds(
        derive(entries, {
          isWorking: true,
          activeTurnInProgress: true,
          activeTurnId: "turn-1" as never,
          activeTurnStartedAt: "2026-01-01T00:00:00Z",
        }),
      ),
    ).toEqual([
      ["read-1", true],
      ["read-2", false],
    ]);
    // Once the answer is written, the stretch before it folds too, so the
    // turn ending folds nothing more.
    const answered = [...entries, assistantEntry("answer", "2026-01-01T00:00:20Z")];
    expect(
      folds(
        derive(answered, {
          isWorking: true,
          activeTurnInProgress: true,
          activeTurnId: "turn-1" as never,
          activeTurnStartedAt: "2026-01-01T00:00:00Z",
        }),
      ),
    ).toEqual(folds(derive(answered)));
    expect(folds(derive(answered))).toEqual([
      ["read-1", true],
      ["read-2", true],
    ]);
  });

  it("folds a stretch once the agent takes newer steps past a receipt that split them", () => {
    // A finished agent's receipt lands mid-turn and splits the steps in two.
    // Only the newer half is the stretch the agent is on.
    const receipt = {
      id: "receipt",
      kind: "subagent-result" as const,
      createdAt: "2026-01-01T00:00:06Z",
      result: {
        id: "receipt",
        createdAt: "2026-01-01T00:00:06Z",
        turnId: "turn-1" as never,
        agentThreadId: "agent-1",
        label: "Explorer",
        role: null,
        objective: null,
        status: "completed" as const,
        body: "Done.",
        model: null,
        reasoningEffort: null,
      },
    };
    const working = {
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
    };
    const folds = (rows: ReturnType<typeof derive>) =>
      rows.flatMap((row) => (row.kind === "work" ? [[row.id, row.folded]] : []));
    const before = [
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      workEntry("read-1", "2026-01-01T00:00:04Z"),
      receipt,
    ];

    // Until the agent does something more, the stretch before the receipt is
    // still the one it is on.
    expect(folds(derive(before, working))).toEqual([["read-1", false]]);
    expect(
      folds(derive([...before, workEntry("read-2", "2026-01-01T00:00:08Z")], working)),
    ).toEqual([
      ["read-1", true],
      ["read-2", false],
    ]);
  });

  it("folds the stretch an agent handed off from, and keeps open the one the next agent is on", () => {
    // In a room, a hand-off is a message one agent writes to another inside
    // your exchange: the writer is done with its steps the moment it is sent.
    const handOff = {
      ...userEntry("hand-off", "2026-01-01T00:00:06Z"),
      message: {
        ...userEntry("hand-off", "2026-01-01T00:00:06Z").message,
        text: "Take the retry loop from here.",
        fromAgent: { participantId: null },
        requestKind: "hand_off" as const,
      },
    };
    const working = {
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnId: "turn-2" as never,
      activeTurnStartedAt: "2026-01-01T00:00:06Z",
    };
    const folds = (rows: ReturnType<typeof derive>) =>
      rows.flatMap((row) => (row.kind === "work" ? [[row.id, row.folded]] : []));
    const handedOff = [
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      workEntry("read-1", "2026-01-01T00:00:04Z"),
      handOff,
    ];

    expect(folds(derive(handedOff, working))).toEqual([["read-1", true]]);
    // Another agent's reply landing while this one works is not its own
    // words: it stays on its stretch until it takes a newer step.
    const reply = {
      ...handOff,
      id: "reply-entry",
      message: { ...handOff.message, id: "reply" as never, requestKind: "reply" as const },
    };
    expect(
      folds(
        derive([handedOff[0]!, handedOff[1]!, reply], {
          ...working,
          activeTurnId: "turn-1" as never,
        }),
      ),
    ).toEqual([["read-1", false]]);
    expect(
      folds(
        derive(
          [
            ...handedOff,
            workEntry("read-2", "2026-01-01T00:00:08Z", { turnId: "turn-2" as never }),
          ],
          working,
        ),
      ),
    ).toEqual([
      ["read-1", true],
      ["read-2", false],
    ]);
  });

  it("keeps the room above the agent's first line when the group above it draws nothing", () => {
    // Right after you send, the turn request (and then a step still running)
    // sit in a group that draws nothing, so the working row is the first line.
    const turnRequest = workEntry("request", "2026-01-01T00:00:01Z", {
      label: "Preparing provider turn",
      tone: "info",
      providerLifecyclePhase: "preparing",
    });
    const runningRead = workEntry("read", "2026-01-01T00:00:03Z", { executionState: "running" });
    for (const work of [[turnRequest], [turnRequest, runningRead]]) {
      const rows = derive([userEntry("user-1", "2026-01-01T00:00:00Z"), ...work], {
        isWorking: true,
        activeTurnInProgress: true,
        activeTurnId: "turn-1" as never,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
      });
      expect(rows.at(-1)).toMatchObject({
        kind: "working",
        padTop: true,
        agentLine: { placement: "single", heads: true },
      });
    }
  });

  it("counts a retried turn's work, not the wait before the retry", () => {
    // The first attempt failed after 6s and the user pressed Retry 18 minutes
    // later. Retry sends no user message, only a turn request.
    const turnRequest = (id: string, createdAt: string) =>
      workEntry(id, createdAt, {
        label: "Preparing provider turn",
        tone: "info",
        providerLifecyclePhase: "preparing",
      });
    const rows = derive([
      userEntry("user-1", "2026-01-01T00:44:42Z"),
      turnRequest("request-1", "2026-01-01T00:44:42Z"),
      assistantEntry("failure", "2026-01-01T00:44:48Z", "2026-01-01T00:44:48Z"),
      turnRequest("request-2", "2026-01-01T01:02:46Z"),
      assistantEntry("answer", "2026-01-01T01:02:53Z", "2026-01-01T01:02:54Z"),
    ]);

    // 6s for the failed attempt and 8s for the retry.
    expect(messageRow(rows, "answer")?.turnSummary).toMatchObject({ workedMs: 14_000 });
  });

  it("keeps an earlier turn's footer while a later turn runs, and times each turn on its own", () => {
    // A background task woke the thread 20 minutes after the first answer,
    // without a new user message.
    const entries = [
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      assistantEntry("answer-1", "2026-01-01T00:00:30Z", "2026-01-01T00:00:40Z", "turn-1"),
      workEntry("read-2", "2026-01-01T00:20:40Z", { turnId: "turn-2" as never }),
      assistantEntry("answer-2", "2026-01-01T00:21:00Z", "2026-01-01T00:21:10Z", "turn-2"),
    ];
    const running = derive(entries.slice(0, 3), {
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnId: "turn-2" as never,
      activeTurnStartedAt: "2026-01-01T00:20:40Z",
    });
    const settled = derive(entries);

    expect(messageRow(running, "answer-1")?.turnSummary).toMatchObject({ workedMs: 40_000 });
    expect(messageRow(settled, "answer-1")?.turnSummary).toMatchObject({ workedMs: 40_000 });
    // From the wake-up's first step, not from the first answer.
    expect(messageRow(settled, "answer-2")?.turnSummary).toMatchObject({ workedMs: 30_000 });
  });

  it("keeps a turn whole when it hands off to another agent partway", () => {
    const handOff = {
      ...userEntry("hand-off", "2026-01-01T00:00:50Z"),
      message: {
        ...userEntry("hand-off", "2026-01-01T00:00:50Z").message,
        text: "Take the retry loop from here.",
        fromAgent: { participantId: null },
        requestKind: "hand_off" as const,
      },
    };
    const rows = derive([
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      workEntry("read", "2026-01-01T00:00:07Z"),
      handOff,
      assistantEntry("answer", "2026-01-01T00:01:00Z", "2026-01-01T00:01:15Z"),
    ]);

    // Timed from the user's message, with the work before the hand-off.
    expect(messageRow(rows, "answer")?.turnSummary).toMatchObject({ workedMs: 75_000 });
  });

  it("keeps a turn whole when you answer the question it waited on", () => {
    const answered = userEntry("picked", "2026-01-01T00:00:50Z");
    const rows = derive([
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      workEntry("read", "2026-01-01T00:00:07Z"),
      {
        ...answered,
        message: {
          ...answered.message,
          turnId: "turn-1" as never,
          questionReply: { items: [], chatReply: null, agentWaited: true, standIn: true },
        },
      },
      assistantEntry("answer", "2026-01-01T00:01:00Z", "2026-01-01T00:01:15Z"),
    ]);

    expect(messageRow(rows, "answer")?.turnSummary).toMatchObject({ workedMs: 75_000 });
  });

  it("keeps a turn whole when a thread it started reports back into it partway", () => {
    const report = {
      ...userEntry("report", "2026-01-01T00:00:50Z"),
      message: {
        ...userEntry("report", "2026-01-01T00:00:50Z").message,
        text: "Changelog written: 14 entries.",
        // Steered into the running turn, so it carries that turn's id.
        turnId: "turn-1" as never,
        fromThread: {
          threadId: "child" as never,
          requestId: "request-1" as never,
          kind: "report" as const,
        },
      },
    };
    const rows = derive([
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      workEntry("read", "2026-01-01T00:00:07Z"),
      report,
      assistantEntry("answer", "2026-01-01T00:01:00Z", "2026-01-01T00:01:15Z"),
    ]);

    expect(messageRow(rows, "answer")?.turnSummary).toMatchObject({ workedMs: 75_000 });
  });

  it("leaves the turn in flight alone, and a turn with no answer keeps its tracker", () => {
    const inFlight = derive(settledTurn, {
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
    });
    const settled = derive(settledTurn);
    // Stopped before the agent said anything: there is no answer for a footer.
    const stopped = derive([settledTurn[0]!, settledTurn[2]!]);
    const trackerOf = (rows: ReturnType<typeof derive>) =>
      rows.find((row) => row.kind === "work")?.trackerTurnIds;

    expect(messageRow(inFlight, "note")).toMatchObject({ settledNote: false, turnSummary: null });
    expect(messageRow(inFlight, "answer")).toMatchObject({ turnSummary: null });
    expect(inFlight.at(-1)?.kind).toBe("working");
    // Once the turn ends, its agents ride on the answer's footer instead.
    expect(trackerOf(settled)).toEqual([]);
    expect(messageRow(settled, "answer")?.turnSummary?.trackerTurnIds).toEqual(["turn-1"]);
    expect(trackerOf(stopped)).toEqual(["turn-1"]);
  });

  it("moves a finished turn's agent count to the working row while its agents run", () => {
    const withLiveAgentsOf = (
      timelineEntries: Parameters<typeof derive>[0],
      turnId: string,
    ): ReturnType<typeof derive> =>
      derive(timelineEntries, {
        liveAgentCount: 1,
        liveAgentTrackerKeys: { turnIds: new Set([TurnId.make(turnId)]), spawnCallIds: new Set() },
      });
    const workingRow = (rows: ReturnType<typeof derive>) =>
      rows.find((row) => row.kind === "working");

    // The count shows once, beside "Agent working", not on the footer too.
    const running = withLiveAgentsOf(settledTurn, "turn-1");
    expect(messageRow(running, "answer")?.turnSummary?.trackerTurnIds).toEqual([]);
    expect(workingRow(running)).toMatchObject({
      label: "Agent working",
      trackerTurnIds: ["turn-1"],
    });
    // A turn with no answer hands over its group's tracker the same way.
    const stopped = withLiveAgentsOf([settledTurn[0]!, settledTurn[2]!], "turn-1");
    expect(stopped.find((row) => row.kind === "work")?.trackerTurnIds).toEqual([]);
    expect(workingRow(stopped)).toMatchObject({ trackerTurnIds: ["turn-1"] });
    // Another turn's agent leaves this turn's count where it is.
    const elsewhere = withLiveAgentsOf(settledTurn, "turn-0");
    expect(messageRow(elsewhere, "answer")?.turnSummary?.trackerTurnIds).toEqual(["turn-1"]);
    expect(workingRow(elsewhere)).toMatchObject({ trackerTurnIds: [] });
    // The last one landed: the count is back under the answer.
    const landed = derive(settledTurn);
    expect(messageRow(landed, "answer")?.turnSummary?.trackerTurnIds).toEqual(["turn-1"]);
    expect(workingRow(landed)).toBeUndefined();
  });

  it("names the step running right now on the working row", () => {
    const rows = derive(
      [
        userEntry("user-1", "2026-01-01T00:00:00Z"),
        workEntry("read", "2026-01-01T00:00:07Z", { executionState: "running" }),
      ],
      {
        isWorking: true,
        activeTurnId: "turn-1" as never,
        activeTurnStartedAt: "2026-01-01T00:00:00Z",
      },
    );
    const thinking = derive(settledTurn.slice(0, 1), {
      isWorking: true,
      activeStatusLabel: "Waiting for approval",
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
    });

    expect(rows.at(-1)).toMatchObject({ kind: "working", label: "Reading service.ts" });
    expect(thinking.at(-1)).toMatchObject({ kind: "working", label: "Waiting for approval" });
  });

  it("shows a running thought's newest paragraph under the working row", () => {
    const thought = (executionState: "running" | "completed") => ({
      id: "thought",
      kind: "work" as const,
      createdAt: "2026-01-01T00:00:07Z",
      entry: {
        id: "thought",
        createdAt: "2026-01-01T00:00:07Z",
        label: "Checking the equation first.",
        tone: "thinking" as const,
        activityKind: "thinking.progress" as const,
        redactedThinking: false,
        executionState,
        detail: "Checking the equation first.\n\n**Solutions** come from the Lucas numbers.",
        turnId: "turn-1" as never,
      },
    });
    const live = {
      isWorking: true,
      activeTurnId: "turn-1" as never,
      activeTurnStartedAt: "2026-01-01T00:00:00Z",
    };
    const thinking = derive(
      [userEntry("user-1", "2026-01-01T00:00:00Z"), thought("running")],
      live,
    );
    const done = derive([userEntry("user-1", "2026-01-01T00:00:00Z"), thought("completed")], live);

    expect(thinking.at(-1)).toMatchObject({
      kind: "working",
      label: "Thinking",
      thought: "Solutions come from the Lucas numbers.",
    });
    expect(done.at(-1)).toMatchObject({ kind: "working", thought: null });
  });

  it("sums up a finished turn's edits and the latest result of each check", () => {
    const command = (id: string, executionState: "completed" | "failed") =>
      workEntry(id, "2026-01-01T00:00:10Z", {
        label: "Ran command",
        itemType: "command_execution",
        command: "pnpm exec vp run typecheck",
        executionState,
      });
    const rows = derive(
      [
        userEntry("user-1", "2026-01-01T00:00:00Z"),
        workEntry("edit", "2026-01-01T00:00:08Z", {
          itemType: "file_change",
          changedFiles: ["C:\\repo\\src\\a.ts", "c:/repo/src/a.ts", "src/b.ts"],
        }),
        command("typecheck-1", "failed"),
        command("typecheck-2", "completed"),
        // A rerun something turned down never ran, so it leaves the result be.
        workEntry("typecheck-3", "2026-01-01T00:00:12Z", {
          label: "Ran command",
          itemType: "command_execution",
          command: "pnpm exec vp run typecheck",
          executionState: "failed",
          blocked: { by: "auto-mode" },
        }),
        // OpenCode's edit names the file in full, its file list from the project.
        workEntry("edit-again", "2026-01-01T00:00:13Z", {
          itemType: "file_change",
          changedFiles: ["src\\a.ts", "C:\\repo\\src\\b.ts"],
        }),
        assistantEntry("answer", "2026-01-01T00:01:00Z"),
      ],
      { workspaceRoot: "C:\\repo" },
    );

    expect(messageRow(rows, "answer")?.turnSummary).toMatchObject({
      editedFileCount: 2,
      checks: { passed: 1, failed: 0 },
    });
  });

  it("does not say checks passed when a piped one printed a failure", () => {
    const checksAfter = (...outputs: ReadonlyArray<string>) => {
      const rows = derive([
        userEntry("user-1", "2026-01-01T00:00:00Z"),
        ...outputs.map((outputPreview, index) =>
          workEntry(`tests-${index}`, `2026-01-01T00:00:1${index}Z`, {
            label: "Ran command",
            itemType: "command_execution",
            command: `npx vitest run | tail -${index + 3}`,
            executionState: "completed",
            outputPreview,
          }),
        ),
        assistantEntry("answer", "2026-01-01T00:01:00Z"),
      ]);
      return messageRow(rows, "answer")?.turnSummary?.checks;
    };
    const failed = "Tests  1 failed | 2 passed (3)";
    const passed =
      "Test Files  1 passed (1)\nTests  3 passed (3)\nStart at  03:47:12\nDuration  3.48s";

    expect(checksAfter(failed)).toEqual({ passed: 0, failed: 1 });
    expect(checksAfter(failed, passed)).toEqual({ passed: 1, failed: 0 });
    // The rerun shows no failure, but not that everything passed either.
    expect(checksAfter(failed, "Tests  3 passed (3)")).toBeNull();
  });

  it("says a turn's checks passed only when every result is known", () => {
    const checks = (...commands: ReadonlyArray<readonly [string, number?]>) =>
      messageRow(
        derive([
          userEntry("user-1", "2026-01-01T00:00:00Z"),
          ...commands.map(([command, exitCode], index) =>
            workEntry(`check-${index}`, `2026-01-01T00:00:1${index}Z`, {
              label: "Ran command",
              itemType: "command_execution",
              command,
              executionState: "completed",
              ...(exitCode === undefined ? {} : { exitCode }),
            }),
          ),
          assistantEntry("answer", "2026-01-01T00:01:00Z"),
        ]),
        "answer",
      )?.turnSummary?.checks;

    expect(checks(["npm test"], ["npm run lint"])).toEqual({ passed: 2, failed: 0 });
    expect(checks(["npm test | tail"], ["npm run lint"])).toBeNull();
    expect(checks(["npm test > test.log && touch ok &"])).toBeNull();
    expect(checks(["npm test; rc=$?; npm run lint; rc=$?; exit $rc"])).toBeNull();
    expect(checks(["npm test | tail"], ["npm run lint", 1])).toEqual({ passed: 0, failed: 1 });
  });

  it("lists the checks of the turn's own agent, each by its last run", () => {
    const check = (id: string, command: string, overrides: Partial<WorkLogEntry> = {}) =>
      workEntry(id, `2026-01-01T00:00:1${id}Z`, {
        label: "Ran command",
        itemType: "command_execution",
        command,
        executionState: "completed",
        ...overrides,
      });
    const summary = () =>
      messageRow(
        derive([
          userEntry("user-1", "2026-01-01T00:00:00Z"),
          check("0", "npm test", { executionState: "failed" }),
          check("1", "git status"),
          check("2", "npm test", { commandCwd: "/repo", outputPreview: "ok" }),
          check("3", "npm run lint | tail -2"),
          // Rewrites files and checks nothing.
          check("4", "npx prettier --write ."),
          // Started twice, and still going when the answer came.
          check("5", "npm run build", { unfinished: "running" }),
          check("6", "npm run build", { unfinished: "running" }),
          assistantEntry("answer", "2026-01-01T00:01:00Z"),
        ]),
        "answer",
      )?.turnSummary?.agentChecks;

    expect(summary()).toEqual([
      {
        id: "2",
        kinds: ["test"],
        command: "npm test",
        cwd: "/repo",
        output: "ok",
        verdict: "passed",
      },
      {
        id: "3",
        kinds: ["lint"],
        command: "npm run lint | tail -2",
        cwd: undefined,
        output: undefined,
        verdict: "unconfirmed",
      },
      {
        id: "6",
        kinds: ["build"],
        command: "npm run build",
        verdict: "unconfirmed",
        unfinished: "running",
      },
    ]);
  });

  it("does not credit an agent with the checks of the one that handed over", () => {
    const check = (id: string, command: string) =>
      workEntry(id, `2026-01-01T00:00:1${id}Z`, {
        label: "Ran command",
        itemType: "command_execution",
        command,
        executionState: "completed",
      });
    const handOff = userEntry("hand-off", "2026-01-01T00:00:15Z");
    const checksOf = (between: typeof handOff) =>
      messageRow(
        derive([
          userEntry("user-1", "2026-01-01T00:00:00Z"),
          check("0", "npm test"),
          between,
          check("6", "npm run lint"),
          assistantEntry("answer", "2026-01-01T00:01:00Z"),
        ]),
        "answer",
      )?.turnSummary?.agentChecks.map(({ command }) => command);

    expect(
      checksOf({
        ...handOff,
        message: { ...handOff.message, fromAgent: { participantId: null } } as never,
      }),
    ).toEqual(["npm run lint"]);
  });

  it("keeps a failure when the rerun does not say how its checks ended", () => {
    const rows = derive([
      userEntry("user-1", "2026-01-01T00:00:00Z"),
      ...["npx vitest run a.test.ts", "npx vitest run && git push"].map((command, index) =>
        workEntry(`check-${index}`, `2026-01-01T00:00:1${index}Z`, {
          label: "Ran command",
          itemType: "command_execution",
          command,
          executionState: "failed",
        }),
      ),
      assistantEntry("answer", "2026-01-01T00:01:00Z"),
    ]);
    expect(messageRow(rows, "answer")?.turnSummary?.checks).toEqual({ passed: 0, failed: 1 });
  });

  it("drops a failed check once a wider one passes", () => {
    const checksAfter = (
      ...runs: ReadonlyArray<readonly [string, "completed" | "failed" | "running"]>
    ) => {
      const rows = derive([
        userEntry("user-1", "2026-01-01T00:00:00Z"),
        ...runs.map(([command, executionState], index) =>
          workEntry(`tests-${index}`, `2026-01-01T00:00:1${index}Z`, {
            label: "Ran command",
            itemType: "command_execution",
            command,
            executionState,
          }),
        ),
        assistantEntry("answer", "2026-01-01T00:01:00Z"),
      ]);
      return messageRow(rows, "answer")?.turnSummary?.checks;
    };

    expect(checksAfter(["npx vitest run a.test.ts", "failed"], ["npm test", "completed"])).toEqual({
      passed: 1,
      failed: 0,
    });
    // The answer came before it ended, so nobody saw how it did.
    expect(checksAfter(["npx vitest run a.test.ts", "failed"], ["npm test", "running"])).toEqual({
      passed: 0,
      failed: 1,
    });
    expect(checksAfter(["npm test", "failed"], ["npm test", "running"])).toEqual({
      passed: 0,
      failed: 1,
    });
    expect(checksAfter(["npm test", "running"])).toBeNull();
    // The one that still runs could fail.
    expect(checksAfter(["npm run lint", "completed"], ["npm test", "running"])).toBeNull();
    expect(checksAfter(["npm test", "failed"], ["npx vitest run a.test.ts", "completed"])).toEqual({
      passed: 1,
      failed: 1,
    });
  });
});

describe("computeStableMessagesTimelineRows", () => {
  it("returns the previous result when row order and content are unchanged", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      turnId: null,
      createdAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const initial = computeStableMessagesTimelineRows(rows, NO_STABLE_TIMELINE_ROWS);

    const repeated = computeStableMessagesTimelineRows(rows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result).toBe(initial.result);
  });

  it("reuses work rows when equivalent timeline derivations create new grouped arrays", () => {
    const firstWorkEntry = {
      id: "work-1",
      createdAt: "2026-01-01T00:00:00Z",
      label: "thinking",
      detail: "Inspecting repository state",
      tone: "thinking" as const,
    };
    const secondWorkEntry = {
      id: "work-2",
      createdAt: "2026-01-01T00:00:01Z",
      label: "read",
      detail: "Reading package.json",
      tone: "tool" as const,
    };

    const createRows = () =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          {
            id: "entry-work-1",
            kind: "work",
            createdAt: firstWorkEntry.createdAt,
            entry: firstWorkEntry,
          },
          {
            id: "entry-work-2",
            kind: "work",
            createdAt: secondWorkEntry.createdAt,
            entry: secondWorkEntry,
          },
        ],
        isWorking: false,
        activeTurnStartedAt: null,
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      });

    const firstRows = createRows();
    const initial = computeStableMessagesTimelineRows(firstRows, NO_STABLE_TIMELINE_ROWS);
    const secondRows = createRows();

    expect(secondRows[0]).not.toBe(firstRows[0]);

    const repeated = computeStableMessagesTimelineRows(secondRows, initial);

    expect(repeated).toBe(initial);
    expect(repeated.result[0]).toBe(initial.result[0]);
  });

  it("keeps what the rows share with every row while a reply streams in", () => {
    const question = {
      id: "user-1" as never,
      role: "user" as const,
      text: "Is the lock released?",
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const ask = {
      id: "ask-1" as never,
      role: "user" as const,
      text: "Check the retry path.",
      fromAgent: { participantId: null },
      requestId: "request-1" as never,
      requestKind: "ask" as const,
      turnId: null,
      createdAt: "2026-01-01T00:00:20Z",
      streaming: false,
    };
    const entry = (message: ChatMessage) => ({
      id: `entry-${message.id}`,
      kind: "message" as const,
      createdAt: message.createdAt,
      message,
    });
    const rowsWith = (replyText: string, extra: ReadonlyArray<ChatMessage> = []) =>
      deriveMessagesTimelineRows({
        timelineEntries: [
          entry(question),
          entry({
            id: "reply-1" as never,
            role: "assistant",
            text: replyText,
            turnId: "turn-1" as never,
            createdAt: "2026-01-01T00:00:10Z",
            streaming: true,
          }),
          ...extra.map(entry),
        ],
        isWorking: true,
        activeTurnId: "turn-1" as never,
        activeTurnStartedAt: "2026-01-01T00:00:01Z",
        turnDiffSummaryByAssistantMessageId: new Map(),
        revertTurnCountByUserMessageId: new Map(),
      });

    const initial = computeStableMessagesTimelineRows(rowsWith("Reading"), NO_STABLE_TIMELINE_ROWS);
    // Only the streaming reply changed: the rows are new, what they share is
    // not, so the rows that did not change are not drawn again.
    const streamed = computeStableMessagesTimelineRows(rowsWith("Reading the lock"), initial);
    expect(streamed.result).not.toBe(initial.result);
    expect(streamed.shared).toBe(initial.shared);

    // A change to what they share gives a new part, and keeps the rest.
    const asked = computeStableMessagesTimelineRows(rowsWith("Reading the lock", [ask]), streamed);
    expect(asked.shared).not.toBe(streamed.shared);
    expect([...asked.shared.sideAnswerRequests.keys()]).toEqual(["request-1"]);
    expect(asked.shared.authorLineMessageIds).toBe(streamed.shared.authorLineMessageIds);
    expect(asked.shared.threadStartCallsByTurn).toBe(streamed.shared.threadStartCallsByTurn);
  });

  it("returns a new result when row order changes without content changes", () => {
    const firstUserMessage = {
      id: "user-1" as never,
      role: "user" as const,
      text: "First",
      turnId: null,
      createdAt: "2026-01-01T00:00:00Z",
      streaming: false,
    };
    const secondUserMessage = {
      id: "user-2" as never,
      role: "user" as const,
      text: "Second",
      turnId: null,
      createdAt: "2026-01-01T00:00:10Z",
      streaming: false,
    };

    const firstRows = deriveMessagesTimelineRows({
      timelineEntries: [
        {
          id: "entry-user-1",
          kind: "message",
          createdAt: firstUserMessage.createdAt,
          message: firstUserMessage,
        },
        {
          id: "entry-user-2",
          kind: "message",
          createdAt: secondUserMessage.createdAt,
          message: secondUserMessage,
        },
      ],
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const initial = computeStableMessagesTimelineRows(firstRows, NO_STABLE_TIMELINE_ROWS);

    const reordered = computeStableMessagesTimelineRows([firstRows[1]!, firstRows[0]!], initial);

    expect(reordered).not.toBe(initial);
    expect(reordered.result).toEqual([initial.result[1], initial.result[0]]);
  });
});

describe("agent lifecycle parking through the real work-log derivation", () => {
  const makeActivity = (overrides: {
    id: string;
    kind?: string;
    summary?: string;
    tone?: OrchestrationThreadActivity["tone"];
    payload?: Record<string, unknown>;
    turnId?: string | null;
    createdAt?: string;
  }): OrchestrationThreadActivity => ({
    id: EventId.make(overrides.id),
    kind: overrides.kind ?? "tool.started",
    summary: overrides.summary ?? "Tool call",
    tone: overrides.tone ?? "tool",
    payload: overrides.payload ?? {},
    turnId: (overrides.turnId ?? null) as OrchestrationThreadActivity["turnId"],
    createdAt: overrides.createdAt ?? "2026-08-15T00:00:00.000Z",
  });

  const SPAWN_TOOL_USE_ID = "toolu_01GSFNVFM8ppotb3KXjK3ASy";

  /** A Claude subagent's per-tool progress tick, as projected on the parent
   *  thread: unique activity id, no turn (the agent runs between turns), and
   *  the agent's identity in `subagentType`. */
  const agentTaskProgress = (id: string, detail: string): OrchestrationThreadActivity =>
    makeActivity({
      id,
      kind: "task.progress",
      summary: "Reasoning update",
      tone: "thinking",
      payload: {
        taskId: "a46aeb71b8e19f84b",
        detail,
        lastToolName: "Bash",
        toolUseId: SPAWN_TOOL_USE_ID,
        subagentType: "claude",
      },
      createdAt: "2026-08-15T00:02:00.000Z",
    });

  it("parks a background agent's task stream as anchors instead of inline rows", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "main-command",
        kind: "tool.completed",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_main",
          status: "completed",
          data: { command: "grep -n checkoutCwd apps/web/src/store.ts" },
        },
        turnId: "22222222-2222-4222-8222-222222222222",
      }),
      makeActivity({
        id: "agent-spawn",
        kind: "tool.updated",
        summary: "Subagent task",
        payload: {
          itemType: "collab_agent_tool_call",
          toolCallId: SPAWN_TOOL_USE_ID,
          status: "inProgress",
          detail: "claude: Fix missing-worktree bug trio",
          data: {
            toolName: "Agent",
            input: { description: "Fix missing-worktree bug trio", subagent_type: "claude" },
          },
        },
        turnId: "22222222-2222-4222-8222-222222222222",
        createdAt: "2026-08-15T00:01:00.000Z",
      }),
      agentTaskProgress("agent-step-1", "Running List provider dirs"),
      agentTaskProgress("agent-step-2", "Editing packages/contracts/src/rpc.ts"),
      // A background task the agent started inside its own conversation (a
      // test run): owned rows belong to the agent's lane, not the feed.
      makeActivity({
        id: "agent-owned-task",
        kind: "task.completed",
        summary: "Task completed",
        tone: "info",
        payload: {
          taskId: "bb6wn5cu6",
          status: "completed",
          detail: "Run reactor tests",
          toolUseId: "toolu_inner_bash",
          ownerAgentToolUseId: SPAWN_TOOL_USE_ID,
        },
        createdAt: "2026-08-15T00:02:30.000Z",
      }),
      // A plain background command task carries no agent identity and must
      // keep narrating inline.
      makeActivity({
        id: "bash-task",
        kind: "task.progress",
        summary: "Reasoning update",
        tone: "thinking",
        payload: { taskId: "bash-1", detail: "Running dev server" },
        createdAt: "2026-08-15T00:03:00.000Z",
      }),
    ];

    const workEntries = deriveWorkLogEntries(activities);
    const rows = deriveMessagesTimelineRows({
      timelineEntries: workEntries.map((entry) => ({
        id: entry.id,
        kind: "work" as const,
        createdAt: entry.createdAt,
        entry,
      })),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const workRow = rows.find((row) => row.kind === "work");
    expect(workRow?.kind).toBe("work");
    if (workRow?.kind !== "work") return;

    const groupedIds = workRow.groupedEntries.map((entry) => entry.id);
    const anchorIds = workRow.agentAnchorEntries.map((entry) => entry.id);

    expect(groupedIds).toContain("main-command");
    expect(groupedIds).toContain("bash-task");
    expect(groupedIds).not.toContain("agent-step-1");
    expect(groupedIds).not.toContain("agent-step-2");
    expect(groupedIds).not.toContain("agent-owned-task");
    expect(anchorIds).toContain("agent-spawn");
    expect(anchorIds).toContain("agent-step-1");
    expect(anchorIds).toContain("agent-step-2");
    expect(anchorIds).toContain("agent-owned-task");
  });
});

describe("tracker spawn-id fallback for turnless groups", () => {
  const spawnAnchor: WorkLogEntry = {
    id: "spawn",
    createdAt: "2026-08-15T00:00:00.000Z",
    label: "Subagent task",
    tone: "tool",
    itemType: "collab_agent_tool_call",
    toolCallId: "toolu_spawn",
  };
  const agentStep: WorkLogEntry = {
    id: "agent-step",
    createdAt: "2026-08-15T00:01:00.000Z",
    label: "Running List provider dirs",
    tone: "thinking",
    activityKind: "task.progress",
    subagentTask: { subagentType: "claude", toolUseId: "toolu_spawn" },
  };

  it("names the spawns of a turnless all-anchor group so its tracker can render", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [spawnAnchor, agentStep].map((entry) => ({
        id: entry.id,
        kind: "work" as const,
        createdAt: entry.createdAt,
        entry,
      })),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const workRow = rows.find((row) => row.kind === "work");
    expect(workRow?.kind).toBe("work");
    if (workRow?.kind !== "work") return;
    expect(workRow.groupedEntries).toEqual([]);
    expect(workRow.trackerTurnIds).toEqual([]);
    expect(workRow.trackerAgentSpawnIds).toEqual(["toolu_spawn"]);
  });

  it("keeps the spawn fallback off groups that already track a turn", () => {
    const turnedSpawn: WorkLogEntry = {
      ...spawnAnchor,
      turnId: "33333333-3333-4333-8333-333333333333" as NonNullable<WorkLogEntry["turnId"]>,
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [turnedSpawn, agentStep].map((entry) => ({
        id: entry.id,
        kind: "work" as const,
        createdAt: entry.createdAt,
        entry,
      })),
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    });

    const workRow = rows.find((row) => row.kind === "work");
    expect(workRow?.kind).toBe("work");
    if (workRow?.kind !== "work") return;
    expect(workRow.trackerTurnIds).toEqual(["33333333-3333-4333-8333-333333333333"]);
    expect(workRow.trackerAgentSpawnIds).toEqual([]);
  });
});

describe("streaming timeline prefix", () => {
  const createdAt = "2026-01-01T00:00:00Z";
  const old = TurnId.make("old");
  const active = TurnId.make("active");
  function message(id: string, role: "user" | "assistant", turnId: TurnId, text = id) {
    return {
      id,
      kind: "message" as const,
      createdAt,
      message: {
        id: MessageId.make(id),
        text,
        role,
        turnId,
        createdAt,
        streaming: role === "assistant" && turnId === active,
      },
    };
  }
  function work(id: string, turnId: TurnId, fields: Partial<WorkLogEntry> = {}) {
    return {
      id,
      kind: "work" as const,
      createdAt,
      entry: { id, createdAt, tone: "tool" as const, label: id, turnId, ...fields },
    };
  }
  function page(version: number, turnId: TurnId) {
    return {
      id: "page-" + version,
      kind: "page" as const,
      createdAt,
      page: {
        pageId: "page" as never,
        versionId: String(version) as never,
        version,
        turnId,
        participantId: null,
        title: "Chart",
        kind: "html" as const,
        height: 400,
        createdAt,
        updatedAt: createdAt,
      },
    };
  }
  type Input = Parameters<typeof deriveMessagesTimelineRows>[0];
  function stream(): Input {
    return {
      timelineEntries: [
        message("first", "user", old),
        work("step", old),
        message("answer", "assistant", old),
        page(1, old),
        message("next", "user", active),
        work("start", active, { providerLifecyclePhase: "preparing" }),
        work("command", active, { executionState: "running", command: "ls" }),
        page(2, active),
      ],
      isWorking: true,
      activeTurnInProgress: true,
      activeTurnId: active,
      activeTurnStartedAt: createdAt,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map([[MessageId.make("first"), 1]]),
    };
  }
  function check(input: Input) {
    const rows = deriveMessagesTimelineRows(input);
    // A new first message forces independent, full placement.
    expect(rows).toStrictEqual(deriveMessagesTimelineRows(structuredClone(input)));
    return rows;
  }
  it("reuses the prefix through work and text chunks, then settles and starts another turn", () => {
    const input = stream();
    const first = check(input);
    let stable = computeStableMessagesTimelineRows(first, NO_STABLE_TIMELINE_ROWS);
    for (let chunk = 0; chunk < 30; chunk++) {
      const entries = input.timelineEntries.map((e) =>
        e.kind === "work" ? { ...e, entry: { ...e.entry } } : { ...e },
      );
      entries.push(work("thinking", active, { tone: "thinking", detail: String(chunk) }));
      if (chunk > 1) entries.push(message("reply", "assistant", active, "x".repeat(chunk)));
      if (chunk > 10) entries.push(page(3, active));
      const rows = check({
        ...input,
        timelineEntries: entries,
        sideAnswers: [],
        activeStatusLabel: String(chunk),
        revertTurnCountByUserMessageId: new Map(input.revertTurnCountByUserMessageId),
      });
      expect(rows[0]).toBe(first[0]);
      expect(rows.find((r) => r.id === "answer")).toBe(first.find((r) => r.id === "answer"));
      expect(rows.find((r) => r.id === "page-2")).toMatchObject({ updated: true });
      stable = computeStableMessagesTimelineRows(rows, stable);
      expect(stable.result).toStrictEqual(rows);
      expect(stable.result[0]).toBe(first[0]);
    }
    const reply = message("reply", "assistant", active);
    reply.message.streaming = false;
    const finished = [...input.timelineEntries, reply];
    check({ ...input, timelineEntries: finished, isWorking: false, activeTurnInProgress: false });
    const next = TurnId.make("next");
    const following = [...finished, message("third", "user", next), work("read", next)];
    check({ ...input, timelineEntries: following, activeTurnId: next });
    check({
      ...input,
      timelineEntries: [...following, message("last", "assistant", next)],
      activeTurnId: next,
    });
  });
  it("keeps the prefix while find in chat reads the same thread with its Feeds opened", () => {
    const base = stream();
    const input = {
      ...base,
      timelineEntries: [
        base.timelineEntries[0]!,
        message("note", "assistant", old),
        ...base.timelineEntries.slice(1),
      ],
    };
    const drawn = () => ({ ...input, feed: { heldAt: null, opened: new Set<string>() } });
    const found = () => ({ ...input, feed: { heldAt: null, opened: new Set(["feed:first:1"]) } });
    const row = (rows: ReturnType<typeof deriveMessagesTimelineRows>) =>
      rows.find(({ id }) => id === "feed:first:1");
    const first = row(deriveMessagesTimelineRows(drawn()));
    const firstFound = row(deriveFindTimelineRows(found()));
    expect([first, firstFound]).toMatchObject([{ open: false }, { open: true }]);
    expect(row(deriveMessagesTimelineRows(drawn()))).toBe(first);
    expect(row(deriveFindTimelineRows(found()))).toBe(firstFound);
  });
  it("keeps the prefix when only the suffix reorders, without reading the full index", () => {
    const rows = check(stream());
    const first = computeStableMessagesTimelineRows(rows, NO_STABLE_TIMELINE_ROWS);
    const previous = {
      result: first.result,
      shared: first.shared,
      get byId(): typeof first.byId {
        throw new Error("indexed the completed prefix");
      },
    };
    const moved = [...rows.slice(0, -2), { ...rows.at(-1)! }, { ...rows.at(-2)! }];
    const next = computeStableMessagesTimelineRows(moved, previous);
    expect(next.result.at(-2)).toBe(first.result.at(-1));
    expect(next.result.at(-1)).toBe(first.result.at(-2));
    expect(next.byId.get(rows[0]!.id)).toBe(first.result[0]);
    expect(next.byId.size).toBe(rows.length);
  });

  it("invalidates on reverts, late work, steering and room placements", () => {
    const input = stream();
    const entries = input.timelineEntries;
    check(input);
    const diff = { turnId: old, completedAt: createdAt, files: [], checkpointTurnCount: 3 };
    const turnDiffSummaryByAssistantMessageId = new Map([[MessageId.make("answer"), diff]]);
    const updated = check({ ...input, turnDiffSummaryByAssistantMessageId });
    expect(updated.find((row) => row.id === "answer")).toMatchObject({
      assistantTurnDiffSummary: diff,
    });
    check(input);
    check({
      ...input,
      noteSuggestions: [
        {
          id: "note" as never,
          projectId: "project" as never,
          title: "Note",
          summary: "Summary",
          text: "Text",
          author: {
            kind: "agent",
            threadId: "thread" as never,
            participantId: null,
            agentName: "Codex",
          },
          turnId: old,
          createdAt,
        },
      ],
    });
    check({ ...input, revertTurnCountByUserMessageId: new Map() });
    check({
      ...input,
      timelineEntries: [...entries, work("late", old), message("new", "assistant", active)],
    });
    const steering = [
      ...entries,
      message("part", "assistant", active),
      message("steer", "user", active),
      work("more", active),
    ];
    check({ ...input, timelineEntries: steering });
    check({ ...input, timelineEntries: [...steering, message("final", "assistant", active)] });
    const sideTurnId = SideTurnId.make("side");
    const sideAnswers = [
      {
        sideTurnId,
        participantId: null,
        kind: "ask" as const,
        askedBy: null,
        question: { ...message("ask", "user", old).message, sideTurnId },
        answer: { ...message("result", "assistant", old).message, sideTurnId },
        steps: [],
        state: "answered" as const,
        error: null,
      },
    ];
    check(input);
    for (const open of [false, true]) {
      check({
        ...input,
        sideAnswers,
        openedSideTurns: new Map([[sideTurnId, open]]),
        pendingSideTurnIds: new Set(open ? [] : [sideTurnId]),
      });
    }
    check({ ...input, timelineEntries: [...entries, message("reply", "assistant", active)] });
    const feed = { heldAt: null, opened: new Set<string>() };
    const noted = [entries[0]!, message("note", "assistant", old), ...entries.slice(1)];
    const folded = check({ ...input, timelineEntries: noted, feed });
    expect(folded.map((row) => row.id)).toContain("feed:first:1");
    for (const id of ["feed:first:1", feedPartId("feed:first:1", "note")]) {
      check({ ...input, timelineEntries: noted, feed: { ...feed, opened: new Set([id]) } });
    }
    check({ ...input, timelineEntries: noted, feed: { ...feed, heldAt: createdAt } });
    check({ ...input, timelineEntries: noted });
  });
});
