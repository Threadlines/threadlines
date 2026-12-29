import "../../index.css";
import type { ChatMessage } from "../../types";
import type { WorkLogEntry } from "../../session-logic";

import {
  CommandId,
  RoomAgentRequestId,
  ChildRequestId,
  OutsideAgentConnectionId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProjectNoteSuggestionId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProjectNoteSuggestion,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type OrchestrationAgentRequest,
} from "@threadlines/contracts";
import { chatReadAnswerMessageId } from "@threadlines/shared/chatReads";
import { buildCommandOutputMessage, commandOutputMessageId } from "@threadlines/shared/commandRuns";
import { secretAnswerMessageId } from "@threadlines/shared/secretRequests";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef, type ReactElement, type ReactNode } from "react";
import type { LegendListRef } from "@legendapp/list/react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { useUiStateStore } from "../../uiStateStore";
import { __resetClientSettingsPersistenceForTests } from "../../hooks/useSettings";
import { deriveTimelineEntries } from "../../session-logic";
import { questionReplyTexts } from "../../questionReply";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const scrollToEndSpy = vi.fn();
const getStateSpy = vi.fn(() => ({ isAtEnd: true }));

// Viewport 100 / content 200 at offset 0 — a full viewport away from the end.
const AWAY_FROM_END_SCROLL_METRICS = {
  layoutMeasurement: { height: 100 },
  contentSize: { height: 200 },
  contentOffset: { y: 0 },
  contentInset: { bottom: 0 },
};
let timelineScrollMetrics: typeof AWAY_FROM_END_SCROLL_METRICS = AWAY_FROM_END_SCROLL_METRICS;

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");

  function LegendList(props: {
    data: Array<{ id: string }>;
    keyExtractor: (item: { id: string }) => string;
    renderItem: (args: { item: { id: string } }) => React.ReactNode;
    ListHeaderComponent?: React.ReactNode;
    ListFooterComponent?: React.ReactNode;
    maintainScrollAtEnd?: unknown;
    onScroll?: (event: {
      nativeEvent: {
        layoutMeasurement: { height: number };
        contentSize: { height: number };
        contentOffset: { y: number };
        contentInset: { bottom: number };
      };
    }) => void;
    onWheelCapture?: React.WheelEventHandler<HTMLDivElement>;
    onTouchStartCapture?: React.TouchEventHandler<HTMLDivElement>;
    onTouchMoveCapture?: React.TouchEventHandler<HTMLDivElement>;
    onTouchEndCapture?: React.TouchEventHandler<HTMLDivElement>;
    ref?: React.Ref<LegendListRef>;
  }) {
    React.useImperativeHandle(
      props.ref,
      () =>
        ({
          scrollToEnd: scrollToEndSpy,
          cancelScroll: () => undefined,
          scrollToIndex: async () => undefined,
          getState: getStateSpy,
        }) as unknown as LegendListRef,
    );

    return (
      <div
        data-testid="legend-list"
        data-maintain-scroll-at-end={props.maintainScrollAtEnd ? "true" : "false"}
        onScroll={() => {
          props.onScroll?.({ nativeEvent: timelineScrollMetrics });
        }}
        onWheelCapture={props.onWheelCapture}
        onTouchStartCapture={props.onTouchStartCapture}
        onTouchMoveCapture={props.onTouchMoveCapture}
        onTouchEndCapture={props.onTouchEndCapture}
      >
        {props.ListHeaderComponent}
        {props.data.map((item) => (
          <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
        ))}
        {props.ListFooterComponent}
      </div>
    );
  }

  return { LegendList };
});

import { MessagesTimeline } from "./MessagesTimeline";
import { readDrawnBlocks } from "./chatFind/chatFindDom";
import type { SideAnswerView } from "./sideAnswers";

const MESSAGE_CREATED_AT = "2026-04-13T12:00:00.000Z";

// User rows resolve attachment previews through react-query, so timeline
// renders need the provider the app root supplies. The wrapper option keeps
// it across screen.rerender calls.
const timelineQueryClient = new QueryClient();

function TimelineQueryProvider({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={timelineQueryClient}>{children}</QueryClientProvider>;
}

async function waitForProductionStyles() {
  await vi.waitFor(() => {
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe("");
  });
}

function renderTimeline(ui: ReactElement) {
  return render(ui, { wrapper: TimelineQueryProvider });
}

function buildProps() {
  return {
    isWorking: false,
    activeTurnInProgress: false,
    activeTurnId: null,
    activeTurnStartedAt: null,
    listRef: createRef<LegendListRef | null>(),
    turnDiffSummaryByAssistantMessageId: new Map(),
    routeThreadKey: "environment-local:thread-1",
    onOpenTurnDiff: vi.fn(),
    revertTurnCountByUserMessageId: new Map(),
    onRevertUserMessage: vi.fn(),
    isRevertingCheckpoint: false,
    onImageExpand: vi.fn(),
    onPreviewFile: vi.fn(),
    activeThreadEnvironmentId: EnvironmentId.make("environment-local"),
    markdownCwd: undefined,
    resolvedTheme: "dark" as const,
    timestampFormat: "24-hour" as const,
    workspaceRoot: undefined,
    onIsAtEndChange: vi.fn(),
  };
}

/**
 * Draws this document as a touch screen does: `(pointer: coarse)` rules apply
 * and hover rules don't. Returns the undo. It rewrites the page's own media
 * rules, not the browser's: CDP touch emulation, once turned off, leaves hover
 * off for the rest of the tab on Linux CI, and later specs share that tab.
 */
function drawAsTouchScreen() {
  const undo: Array<() => void> = [];
  const rewrite = (rules: CSSRuleList) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        const original = rule.media.mediaText;
        const touch = original.includes("(hover: hover)")
          ? "not all"
          : original.replace("(pointer: coarse)", "all").replace("(hover: none)", "all");
        if (touch !== original) {
          rule.media.mediaText = touch;
          undo.push(() => {
            rule.media.mediaText = original;
          });
        }
      }
      // Media rules, layers and (nested) style rules all hold rules.
      if (rule instanceof CSSGroupingRule) {
        rewrite(rule.cssRules);
      }
    }
  };
  for (const sheet of document.styleSheets) {
    rewrite(sheet.cssRules);
  }
  return () => {
    for (const step of undo) step();
  };
}

function buildUserTimelineEntry(text: string, messageId = "message-1") {
  return {
    id: `entry-${messageId}`,
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: messageId as never,
      role: "user" as const,
      text,
      createdAt: MESSAGE_CREATED_AT,
      streaming: false,
    },
  };
}

function buildAssistantTimelineEntry(text: string) {
  return {
    id: "assistant-entry-1",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: "assistant-message-1" as never,
      role: "assistant" as const,
      text,
      createdAt: MESSAGE_CREATED_AT,
      completedAt: "2026-04-13T12:00:30.000Z",
      streaming: false,
    },
  };
}

function buildSubagentResultTimelineEntry(objective: string) {
  return {
    id: "subagent-result:turn-1:agent-1",
    kind: "subagent-result" as const,
    createdAt: MESSAGE_CREATED_AT,
    result: {
      id: "subagent-result:turn-1:agent-1",
      createdAt: MESSAGE_CREATED_AT,
      turnId: TurnId.make("turn-1"),
      agentThreadId: "agent-1",
      label: "Reviewer subagent",
      role: "reviewer",
      objective,
      status: "completed" as const,
      body: "**Finding:** subagent output is visible.",
      model: "gpt-5.5",
      reasoningEffort: "medium",
    },
  };
}

const ACTIVITY_ROW_TURN_ID = TurnId.make("turn-activity");

/** Enough tool rows that the work row collapses into its activity receipt,
 *  which is the row the subagent summary extends. */
function buildOverflowingWorkTimelineEntries() {
  return Array.from({ length: 8 }, (_, index) => ({
    id: `work-${index}`,
    kind: "work" as const,
    createdAt: `2026-04-13T12:0${index}:00.000Z`,
    entry: {
      id: `work-${index}`,
      createdAt: `2026-04-13T12:0${index}:00.000Z`,
      turnId: ACTIVITY_ROW_TURN_ID,
      label: "command",
      detail: `Step ${index + 1}`,
      command: `echo step-${index + 1}`,
      tone: "tool" as const,
    },
  }));
}

function buildTurnSubagent(
  id: string,
  status: "running" | "completed" | "waiting" | "interrupted",
) {
  return {
    id,
    agentThreadId: id,
    transcriptAgentId: id,
    turnId: ACTIVITY_ROW_TURN_ID,
    label: "Subagent",
    role: null,
    objective: "Review the change",
    status,
    statusLabel:
      status === "waiting"
        ? "Needs approval"
        : status === "completed"
          ? "Done"
          : status === "interrupted"
            ? "Stopped"
            : "Running",
    model: null,
    reasoningEffort: null,
    liveBody: null,
    telemetry: null,
    createdAt: "2026-04-13T12:00:00.000Z",
    updatedAt: "2026-04-13T12:00:10.000Z",
  };
}

describe("MessagesTimeline", () => {
  it("shows a pull request update from Threadlines without a user bubble", async () => {
    const entry = buildUserTimelineEntry("Checks passed for PR #42 at a123456.");
    const screen = await renderTimeline(
      <div style={{ width: 320 }}>
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[{ ...entry, message: { ...entry.message, pullRequestWatch: true } }]}
        />
      </div>,
    );
    try {
      await waitForProductionStyles();
      await expect.element(page.getByText("pull request update")).toBeVisible();
      await expect.element(page.getByText("Threadlines")).toBeVisible();
      await expect.element(page.getByText("Checks passed for PR #42")).toBeVisible();
      expect(document.querySelector("[data-user-message-footer]")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("shows the message that says which chats were allowed as Threadlines' own", async () => {
    const entry = buildUserTimelineEntry("The user allowed 2 chats for the next 24 hours.");
    const id = chatReadAnswerMessageId("request-1");
    const screen = await renderTimeline(
      <div style={{ width: 320 }}>
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[{ ...entry, id, message: { ...entry.message, id } }]}
        />
      </div>,
    );
    try {
      await waitForProductionStyles();
      await expect.element(page.getByText("to the agent, about chats you allowed")).toBeVisible();
      await expect.element(page.getByText("The user allowed 2 chats")).toBeVisible();
      expect(document.querySelector("[data-user-message-footer]")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("dates both messages after waking on a new day", async () => {
    const sent = new Date(MESSAGE_CREATED_AT);
    const clock = vi.spyOn(Date, "now").mockReturnValue(sent.getTime() + 60_000);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const screen = await renderTimeline(
      <div style={{ width: 320 }}>
        <MessagesTimeline
          {...buildProps()}
          onContinueInNewThread={vi.fn()}
          timestampFormat="12-hour"
          timelineEntries={[
            buildUserTimelineEntry("Can we search archived chats?"),
            buildSubagentResultTimelineEntry("Check the archive"),
            buildAssistantTimelineEntry("Search only checks active chats right now."),
          ]}
        />
      </div>,
    );
    try {
      await waitForProductionStyles();
      const stamps = () =>
        Array.from(
          document.querySelectorAll("[data-user-message-footer] time, [data-turn-footer] time"),
          (el) => el.textContent,
        );
      const time = sent.toLocaleTimeString(undefined, { hour12: true });
      expect(stamps()).toEqual([time, time]);
      const host = page.getByTestId("legend-list").element();
      clock.mockReturnValue(new Date(sent.getFullYear() + 1, 0, 1).getTime());
      window.dispatchEvent(new Event("focus"));
      const day = sent.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
      const dated = `${day}\u00a0· ${time}`;
      await vi.waitFor(() => expect(stamps()).toEqual([dated, dated]));
      expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);
      const name = page.getByText("Check the archive", { exact: true }).element();
      expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
      await page.getByText(dated).first().click();
      await expect
        .element(
          page.getByText(
            sent.toLocaleString(undefined, {
              dateStyle: "full",
              timeStyle: "medium",
              hour12: true,
            }),
          ),
        )
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  it("shows a follow-up below the original conversation after a clock correction", async () => {
    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("original"),
          role: "user",
          text: "Original request",
          createdAt: "2026-09-05T06:53:37.000Z",
          eventSequence: 10,
          streaming: false,
        },
        {
          id: MessageId.make("answer"),
          role: "assistant",
          text: "Original answer",
          createdAt: "2026-09-05T06:53:41.000Z",
          eventSequence: 11,
          streaming: false,
        },
        {
          id: MessageId.make("follow-up"),
          role: "user",
          text: "Request after restart",
          createdAt: "2026-09-05T06:53:05.000Z",
          eventSequence: 12,
          streaming: false,
        },
      ],
      [],
      [],
    );
    const screen = await renderTimeline(
      <MessagesTimeline {...buildProps()} timelineEntries={entries} />,
    );
    try {
      await expect.element(page.getByText("Request after restart", { exact: true })).toBeVisible();
      const original = page.getByText("Original request", { exact: true }).element();
      const answer = page.getByText("Original answer", { exact: true }).element();
      const followUp = page.getByText("Request after restart", { exact: true }).element();
      expect(
        original.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        answer.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    } finally {
      await screen.unmount();
    }
  });

  afterEach(async () => {
    scrollToEndSpy.mockReset();
    getStateSpy.mockClear();
    timelineScrollMetrics = AWAY_FROM_END_SCROLL_METRICS;
    useUiStateStore.setState({ threadChangedFilesExpandedById: {} });
    __resetClientSettingsPersistenceForTests();
    vi.restoreAllMocks();
    await resetTestPage();
  });

  it("calmly says a command is still running, with Cancel turn, after 3m without output", async () => {
    const onInterrupt = vi.fn();
    const fourMinutesAgo = new Date(Date.now() - 4 * 60 * 1_000).toISOString();
    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnStartedAt={fourMinutesAgo}
        onInterrupt={onInterrupt}
        timelineEntries={[
          {
            id: "entry-stalled-command",
            kind: "work",
            createdAt: fourMinutesAgo,
            entry: {
              id: "work-stalled-command",
              createdAt: fourMinutesAgo,
              label: "Ran command",
              tone: "tool",
              itemType: "command_execution",
              command: "git commit -q -F - < /dev/stdin",
              executionState: "running",
            },
          },
        ]}
      />,
    );

    try {
      const stall = document.querySelector<HTMLElement>("[data-turn-working-stall]");
      expect(stall?.dataset.turnWorkingStall).toBe("quiet");
      expect(stall?.textContent).toBe("Still running·no output for 4m·Cancel turn");
      const cancelButton = page.getByRole("button", { name: "Cancel turn" });
      await expect.element(cancelButton).toBeVisible();
      await cancelButton.click();
      expect(onInterrupt).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });

  it("surfaces a hung sibling command even when a newer command has recent output, and hides while waiting on approval", async () => {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1_000).toISOString();
    const tenSecondsAgo = new Date(Date.now() - 10 * 1_000).toISOString();
    const screen = await render(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnStartedAt={fiveMinutesAgo}
        onInterrupt={vi.fn()}
        timelineEntries={[
          {
            id: "entry-hung-sibling",
            kind: "work",
            createdAt: fiveMinutesAgo,
            entry: {
              id: "work-hung-sibling",
              createdAt: fiveMinutesAgo,
              label: "git commit",
              tone: "tool",
              itemType: "command_execution",
              command: "git commit -q -F - < /dev/stdin",
              executionState: "running",
            },
          },
          {
            id: "entry-active-sibling",
            kind: "work",
            createdAt: tenSecondsAgo,
            entry: {
              id: "work-active-sibling",
              createdAt: tenSecondsAgo,
              label: "Running tests",
              tone: "tool",
              itemType: "command_execution",
              command: "pnpm test",
              executionState: "running",
              outputPreview: "PASS src/a.test.ts\n",
              outputUpdatedAt: tenSecondsAgo,
            },
          },
        ]}
      />,
    );

    try {
      const stall = document.querySelector<HTMLElement>("[data-turn-working-stall]");
      expect(stall?.dataset.turnWorkingStall).toBe("quiet");
      expect(stall?.textContent).toContain("no output for 5m");

      // While waiting for user approval, the note is suppressed.
      await screen.rerender(
        <MessagesTimeline
          {...buildProps()}
          isWorking
          activeStatusLabel="Waiting for approval"
          activeTurnStartedAt={fiveMinutesAgo}
          onInterrupt={vi.fn()}
          timelineEntries={[
            {
              id: "entry-hung-sibling",
              kind: "work",
              createdAt: fiveMinutesAgo,
              entry: {
                id: "work-hung-sibling",
                createdAt: fiveMinutesAgo,
                label: "git commit",
                tone: "tool",
                itemType: "command_execution",
                command: "git commit -q -F - < /dev/stdin",
                executionState: "running",
              },
            },
          ]}
        />,
      );
      expect(document.querySelector("[data-turn-working-stall]")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("shows a shared request, queued delivery and one arrival per review", async () => {
    await waitForProductionStyles();
    const now = Date.now();
    const at = (s: number) => new Date(now + s * 1000).toISOString();
    const roomAgents = new Map(
      ["Opus 5.5", "GPT-6.3-Astra", "Gemini 4 Neon", "Fable 5.2"].map((name, i) => [
        i ? "agent" + i : "primary",
        {
          name,
          modelName: name,
          role: null,
          left: false,
          guest: false,
          reasoning: "High",
          entry: undefined,
        },
      ]),
    );
    const request = "Check the retry logic for lock leaks and missing tests.";
    const review = (i: number, done: boolean): SideAnswerView => {
      const participantId = ThreadParticipantId.make("agent" + i);
      const sideTurnId = SideTurnId.make("side" + i);
      const fromAgent = { participantId: null };
      return {
        sideTurnId,
        participantId,
        kind: "review",
        askedBy: fromAgent,
        question: {
          id: MessageId.make("q" + i),
          role: "user",
          createdAt: at(-38),
          streaming: false,
          text: request,
          sideTurnId,
          participantId,
          requestId: RoomAgentRequestId.make("r" + i),
          fromAgent,
          requestKind: "review",
          reviewInput: {
            batchId: CommandId.make("batch"),
            title: "Retry fix",
            basis: { kind: "uncommitted", files: 2, capturedAt: at(-38), truncated: false },
            diff: "+try {",
          },
          ...(done ? { requestOutcome: "answered" as const } : {}),
        },
        answer: done
          ? {
              id: MessageId.make("a" + i),
              role: "assistant",
              createdAt: at(-18 + i * 4),
              streaming: false,
              text: [
                "",
                "The lock stays held if the write throws. Move release() into a finally block.",
                "The retry limit looks right. I found no other issues.",
                "The test only covers timeouts. Add a case where the write throws.",
              ][i]!,
              participantId,
              sideTurnId,
            }
          : null,
        steps: [
          {
            id: "read" + i,
            createdAt: at(-35),
            label: "Read file",
            tone: "tool",
            itemType: "dynamic_tool_call",
            toolTitle: "Read file",
            detail: "src/" + ["", "lock.ts", "retry.ts", "lock.test.ts"][i],
            executionState: done ? "completed" : "running",
          },
        ],
        state: done ? "answered" : "answering",
        error: null,
      };
    };
    const stop = vi.fn();
    const timeline = (
      count: number,
      options: { searchFor?: string; queued?: boolean; interrupted?: boolean } = {},
    ) => {
      const { searchFor } = options;
      const sideAnswers = [1, 2, 3].map((i): SideAnswerView => {
        const view = review(i, i <= count);
        if (!options.interrupted || i <= count) return view;
        return {
          ...view,
          state: "stopped",
          question: {
            ...view.question,
            requestOutcome: i === 2 ? "timeout" : "cancelled",
            requestError: i === 2 ? "No answer within 2 minutes." : "The reviewer left the room.",
          },
        };
      });
      const say = (
        id: string,
        s: number,
        text: string,
        user = false,
        more: Partial<ChatMessage> = {},
      ) => ({
        id,
        kind: "message" as const,
        createdAt: at(s),
        message: {
          id: MessageId.make(id),
          role: user ? ("user" as const) : ("assistant" as const),
          createdAt: at(s),
          streaming: false,
          text,
          ...more,
        },
      });
      const entries = [
        say("u", -66, "Get three independent reviews of the retry fix.", true),
        say("m", -54, "I asked Astra, Neon and Fable to check the same diff."),
        say("t", -27, "I'm running the retry tests while they review."),
        ...sideAnswers.flatMap((a, i) =>
          a.answer
            ? [
                say("rep" + i, -17 + (i + 1) * 4, a.answer.text, true, {
                  fromAgent: { participantId: a.participantId },
                  requestId: a.question.requestId,
                  requestKind: "reply",
                }),
              ]
            : [],
        ),
        ...(count === 3
          ? [say("f", -3, "I'll move the release into finally and add a test for failed writes.")]
          : []),
      ];
      return (
        <div className="w-[320px]">
          <MessagesTimeline
            {...buildProps()}
            roomAgents={roomAgents}
            sideAnswers={sideAnswers}
            queuedFollowUpIds={new Set(options.queued ? ["rep0"] : [])}
            searchTarget={
              searchFor
                ? {
                    messageId: MessageId.make(searchFor),
                    query: "retry logic",
                    requestKey: searchFor,
                  }
                : null
            }
            isWorking={count < 3}
            activeTurnStartedAt={count === 3 ? null : at(-65)}
            timelineEntries={entries}
            onStopSideAnswer={stop}
          />
        </div>
      );
    };
    const screen = await renderTimeline(timeline(0));
    try {
      // The brief waits inside the step. The row says what it is about.
      const asked = () => document.querySelector("[data-review-group] button")!;
      expect(asked().textContent).toContain("Retry fix · 2 files");
      expect(page.getByText(request).elements()).toHaveLength(0);
      expect(document.querySelectorAll("[data-side-summary]")).toHaveLength(0);
      await screen.rerender(timeline(1, { queued: true }));
      await expect.element(page.getByText("queued for Opus 5.5")).toBeVisible();
      await screen.rerender(timeline(3));
      expect(document.querySelectorAll("[data-side-summary]")).toHaveLength(3);
      expect(page.getByText(/queued for|Sent to/u).elements()).toHaveLength(0);
      expect(
        document.querySelectorAll('[data-room-agent-message="side-answer-reply"]'),
      ).toHaveLength(0);
      await screen.rerender(timeline(3, { searchFor: "q2" }));
      const result = () =>
        document.querySelector<HTMLButtonElement>(
          '[data-timeline-row-id="review-arrival:side2"] button',
        )!;
      expect(asked().getAttribute("aria-expanded")).toBe("true");
      await expect.element(page.getByText(request)).toBeVisible();
      expect(result().getAttribute("aria-expanded")).toBe("false");
      for (const searchFor of ["a2", "rep1"]) {
        await screen.rerender(timeline(3, { searchFor }));
        await vi.waitFor(() => expect(result().getAttribute("aria-expanded")).toBe("true"));
        result().click();
        await vi.waitFor(() => expect(result().getAttribute("aria-expanded")).toBe("false"));
      }
      await screen.rerender(timeline(1, { interrupted: true }));
      await expect.element(page.getByText("Timed out").first()).toBeVisible();
      await expect.element(page.getByText("Cancelled").first()).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });

  describe("side questions", () => {
    const astra = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const ACTIVE_TURN = TurnId.make("turn-side");
    const at = (second: number) => `2026-04-13T12:00:${String(second).padStart(2, "0")}.000Z`;
    const [entry] = deriveProviderInstanceEntries([
      {
        driver: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("codex-work"),
        displayName: "Codex · Work",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: MESSAGE_CREATED_AT,
        version: null,
        models: [],
        slashCommands: [],
        skills: [],
      },
    ]);
    const agent = (name: string, mark: typeof entry | undefined) => ({
      name,
      modelName: name,
      role: null,
      left: false,
      guest: false,
      reasoning: null,
      entry: mark,
    });
    const roomAgents = new Map([
      ["primary", agent("Opus 5.5", undefined)],
      [astra as string, agent("GPT-6-Astra", entry)],
    ]);
    const QUESTION = "Is the lock released on every path?";
    const ANSWER = "The lock is released in finally.\n\nThe early return skips it, though.";
    const read = (file: string, running: boolean): WorkLogEntry => ({
      id: "astra-read-" + file,
      createdAt: at(3),
      label: "Read file",
      tone: "tool",
      itemType: "dynamic_tool_call",
      toolTitle: "Read file",
      detail: `src/${file}`,
      executionState: running ? "running" : "completed",
    });
    const sideView = (options: {
      id?: string;
      fromAgent?: boolean;
      kind?: SideAnswerView["kind"];
      state: SideAnswerView["state"];
      answer?: string;
      steps?: WorkLogEntry[];
      question?: string;
      outcome?: "timeout" | "cancelled";
      requestError?: string;
      error?: string;
      asker?: ThreadParticipantId | null;
    }): SideAnswerView => {
      const sideTurnId = SideTurnId.make(options.id ?? "side-q");
      const askedBy = options.fromAgent ? { participantId: options.asker ?? null } : null;
      return {
        sideTurnId,
        participantId: astra,
        kind: options.kind ?? "ask",
        askedBy,
        question: {
          id: MessageId.make(sideTurnId + "-question"),
          role: "user",
          text: options.question ?? QUESTION,
          participantId: astra,
          sideTurnId,
          createdAt: at(2),
          streaming: false,
          ...(askedBy ? { fromAgent: askedBy, requestKind: options.kind ?? "ask" } : {}),
          ...(options.outcome ? { requestOutcome: options.outcome } : {}),
          ...(options.requestError ? { requestError: options.requestError } : {}),
        },
        answer:
          options.answer === undefined
            ? null
            : {
                id: MessageId.make(sideTurnId + "-answer"),
                role: "assistant",
                text: options.answer,
                participantId: astra,
                sideTurnId,
                createdAt: at(5),
                streaming: false,
              },
        steps: options.steps ?? [],
        state: options.state,
        error: options.error ?? null,
      };
    };
    // The main agent at work, so an agent's question sits in its line.
    const entries = [
      buildUserTimelineEntry("Fix the lock."),
      {
        id: "opus-read",
        kind: "work" as const,
        createdAt: at(1),
        entry: {
          ...read("retry.ts", false),
          id: "opus-read",
          createdAt: at(1),
          turnId: ACTIVE_TURN,
        },
      },
    ];
    const timeline = (
      views: SideAnswerView[],
      stop = vi.fn(),
      requests: OrchestrationAgentRequest[] = [],
    ) => (
      <div className="w-[420px]">
        <MessagesTimeline
          {...buildProps()}
          isWorking
          activeTurnId={ACTIVE_TURN}
          activeTurnInProgress
          activeTurnStartedAt={MESSAGE_CREATED_AT}
          roomAgents={roomAgents}
          sideAnswers={views}
          onStopSideAnswer={stop}
          openAgentRequests={requests}
          timelineEntries={entries}
        />
      </div>
    );
    const row = (id = "side-q") =>
      document.querySelector<HTMLButtonElement>(
        `[data-timeline-row-id="review-arrival:${id}"] [data-side-summary] button`,
      );

    const answerFooter = () =>
      document.querySelector<HTMLElement>('[data-message-id="side-q-answer"] [data-turn-footer]');

    it.each(["user", "agent", "review"])(
      "copies and branches from an open %s side answer",
      async (source) => {
        await waitForProductionStyles();
        const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
        const onContinueInNewThread = vi.fn();
        const view = sideView({
          fromAgent: source !== "user",
          kind: source === "review" ? "review" : "ask",
          state: "answered",
          answer: ANSWER,
        });
        const screen = await renderTimeline(
          <MessagesTimeline
            {...buildProps()}
            roomAgents={roomAgents}
            sideAnswers={[view]}
            timelineEntries={entries}
            onContinueInNewThread={onContinueInNewThread}
          />,
        );
        try {
          if (source !== "user") {
            await vi.waitFor(() => expect(row()?.getAttribute("aria-expanded")).toBe("false"));
            expect(answerFooter()).toBeNull();
            row()!.click();
          }
          await vi.waitFor(() => expect(answerFooter()).toBeTruthy());
          const footer = answerFooter()!;
          expect(footer.querySelector("time")?.dateTime).toBe(at(5));
          expect(footer.textContent).toMatch(/\d{2}:\d{2}:05$/);
          const [branch, copy] = footer.querySelectorAll("button[aria-label]");
          expect(branch?.getAttribute("aria-label")).toBe("Branch from here");
          expect(copy?.getAttribute("aria-label")).toBe("Copy link");
          await page.getByText("The early return skips it, though.").hover();
          await vi.waitFor(() => {
            expect(getComputedStyle(branch!).opacity).toBe("1");
            expect(getComputedStyle(copy!.parentElement!).opacity).toBe("1");
          });
          await page.elementLocator(branch!).click();
          expect(onContinueInNewThread).toHaveBeenCalledExactlyOnceWith(view.answer!.id);
          await page.elementLocator(copy!).click();
          expect(writeText).toHaveBeenCalledExactlyOnceWith(ANSWER);
          row()!.click();
          await vi.waitFor(() => expect(answerFooter()).toBeNull());
        } finally {
          await screen.unmount();
        }
      },
    );

    it("keeps actions off a live answer and hides Branch while the main agent works", async () => {
      const render = (state: SideAnswerView["state"], isWorking: boolean) => (
        <MessagesTimeline
          {...buildProps()}
          roomAgents={roomAgents}
          sideAnswers={[sideView({ fromAgent: true, state, answer: ANSWER })]}
          isWorking={isWorking}
          timelineEntries={entries}
          onContinueInNewThread={vi.fn()}
        />
      );
      const screen = await renderTimeline(render("answering", false));
      try {
        await vi.waitFor(() => expect(row()).toBeTruthy());
        row()!.click();
        await vi.waitFor(() =>
          expect(
            document.querySelector('[data-message-id="side-q-answer"]')?.textContent,
          ).toContain("The early return skips it, though."),
        );
        expect(answerFooter()).toBeNull();
        await screen.rerender(render("answered", true));
        await vi.waitFor(() =>
          expect(answerFooter()?.querySelector('[aria-label="Copy link"]')).toBeTruthy(),
        );
        expect(answerFooter()?.querySelector('[aria-label="Branch from here"]')).toBeNull();
        await screen.rerender(render("stopped", false));
        await vi.waitFor(() => {
          expect(answerFooter()?.querySelector('[aria-label="Branch from here"]')).toBeTruthy();
          expect(answerFooter()?.querySelector('[aria-label="Copy link"]')).toBeTruthy();
        });
      } finally {
        await screen.unmount();
      }
    });

    it("shows an agent's side question as a step, its live answer folded under a row", async () => {
      await waitForProductionStyles();
      const stop = vi.fn();
      const screen = await renderTimeline(
        timeline(
          [
            sideView({
              fromAgent: true,
              state: "answering",
              steps: [read("lock.ts", false), read("timer.ts", true)],
            }),
          ],
          stop,
        ),
      );
      try {
        const step = await vi.waitFor(() => {
          const element = document.querySelector<HTMLElement>("[data-side-question]");
          expect(element).not.toBeNull();
          return element!;
        });
        expect(step.textContent).toBe(`Asked GPT-6-Astra · ${QUESTION}`);
        expect(step.querySelector("svg")?.getBoundingClientRect().width).toBe(14);
        expect(page.getByText(/on the side/u).elements()).toHaveLength(0);
        expect(document.querySelector("[data-side-answer-status]")).toBeNull();
        expect(row()?.getAttribute("aria-expanded")).toBe("false");
        expect(row()!.textContent).toContain("GPT-6-Astra");
        expect(row()!.textContent).toContain("timer.ts");
        expect(document.querySelector("[data-review-detail]")).toBeNull();
        // The row sits right under the question.
        const rows = [...document.querySelectorAll<HTMLElement>("[data-timeline-row-id]")];
        const questionIndex = rows.findIndex((r) => r.contains(step));
        expect(rows[questionIndex + 1]?.dataset.timelineRowId).toBe("review-arrival:side-q");

        await page.getByRole("button", { name: "Stop answer by GPT-6-Astra" }).click();
        expect(stop).toHaveBeenCalledExactlyOnceWith("side-q");
        expect(row()?.getAttribute("aria-expanded")).toBe("false");

        row()!.click();
        await vi.waitFor(() => expect(row()?.getAttribute("aria-expanded")).toBe("true"));
        // Settled steps show under the open row. The live one stays on the row.
        await vi.waitFor(() =>
          expect(document.querySelector("[data-review-detail]")?.textContent).toContain("lock.ts"),
        );
        expect(document.querySelector("[data-review-detail]")?.textContent).not.toContain(
          "timer.ts",
        );
        expect(row()!.textContent).toContain("timer.ts");
      } finally {
        await screen.unmount();
      }
    });

    it("folds an agent's answered side question to its first line, marked done", async () => {
      await waitForProductionStyles();
      const screen = await renderTimeline(
        timeline([
          sideView({ fromAgent: true, state: "answered", answer: ANSWER }),
          sideView({ id: "side-live", fromAgent: true, state: "answering" }),
        ]),
      );
      try {
        await vi.waitFor(() => expect(row()?.getAttribute("aria-expanded")).toBe("false"));
        expect(row()!.textContent).toContain("Answered · The lock is released in finally.");
        // The same agent is still on another question: only that row's dots move.
        const marks = (id?: string) => [
          row(id)!.querySelectorAll("[data-side-mark]").length,
          row(id)!.querySelectorAll(".working-dots").length,
        ];
        expect(marks()).toEqual([1, 0]);
        expect(marks("side-live")).toEqual([0, 1]);
        expect(page.getByText("The early return skips it, though.").elements()).toHaveLength(0);
        row()!.click();
        await vi.waitFor(() => expect(row()?.getAttribute("aria-expanded")).toBe("true"));
        expect(row()!.textContent).toContain("Answered Opus 5.5");
        expect(row()!.textContent).not.toContain("The lock is released in finally.");
        await expect.element(page.getByText("The early return skips it, though.")).toBeVisible();
      } finally {
        await screen.unmount();
      }
    });

    it("says why a partial answer ended, above its answer", async () => {
      await waitForProductionStyles();
      const screen = await renderTimeline(
        timeline([
          sideView({
            fromAgent: true,
            state: "stopped",
            outcome: "cancelled",
            requestError: "The server restarted before this finished.",
            answer: "The lock is released in finally.",
            steps: [read("lock.ts", false)],
          }),
        ]),
      );
      try {
        await vi.waitFor(() => expect(row()?.getAttribute("aria-expanded")).toBe("false"));
        expect(row()!.textContent).toContain("Cancelled · The lock is released in finally.");
        row()!.click();
        await vi.waitFor(() => expect(row()?.getAttribute("aria-expanded")).toBe("true"));
        expect(row()!.textContent).toContain("Cancelled");
        const outcome = await vi.waitFor(() => {
          const element = document.querySelector<HTMLElement>("[data-side-outcome]");
          expect(element?.textContent).toBe(
            "Cancelled before GPT-6-Astra answered. The server restarted before this finished.",
          );
          return element!;
        });
        const answer = document.querySelector('[data-timeline-row-id="side-q-answer"]')!;
        const steps = document.querySelector("[data-review-detail]")!;
        expect(answer.textContent).toContain("The lock is released in finally.");
        expect(outcome.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          steps.getBoundingClientRect().top + 1,
        );
        expect(steps.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          answer.getBoundingClientRect().top + 1,
        );
      } finally {
        await screen.unmount();
      }
    });

    it("says where a detached answer goes only while it is being written", async () => {
      await waitForProductionStyles();
      const requestId = RoomAgentRequestId.make("request-detached");
      const view = (state: "answering" | "stopping") => {
        const base = sideView({ fromAgent: true, state, steps: [read("lock.ts", true)] });
        return { ...base, question: { ...base.question, requestId } };
      };
      const requests = [
        {
          requestId,
          kind: "ask" as const,
          from: { participantId: null },
          to: { participantId: astra },
          callerTurnId: ACTIVE_TURN,
          chainEpoch: 0,
          status: "running" as const,
          requestMessageId: MessageId.make("side-q-question"),
          sideTurnId: SideTurnId.make("side-q"),
          replyAsMessage: true,
          createdAt: MESSAGE_CREATED_AT,
        },
      ];
      const screen = await renderTimeline(timeline([view("answering")], vi.fn(), requests));
      try {
        await vi.waitFor(() =>
          expect(row()?.parentElement?.textContent).toContain("goes to Opus 5.5 when done"),
        );
        await screen.rerender(timeline([view("stopping")], vi.fn(), requests));
        await vi.waitFor(() => expect(row()?.textContent).toContain("Stopping"));
        expect(document.body.textContent).not.toContain("goes to Opus 5.5 when done");
      } finally {
        await screen.unmount();
      }
    });
  });

  it("says when the agent will check back, and cancels from the line", async () => {
    // A fixed midday clock, so the check-back 14 minutes out is still today:
    // on the real clock a run after 23:45 reads "Checks back tomorrow at …".
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 3, 13, 12, 0, 0));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const cancelled: string[] = [];
    const scheduledFor = new Date(Date.now() + 14 * 60_000 + 20_000).toISOString();
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking={false}
        checkBacks={[
          {
            id: "wake-1",
            participantId: null,
            scheduledFor,
            exact: true,
            recurring: false,
            description: "Waiting for CI on PR #502",
            durable: false,
          },
        ]}
        onCancelCheckBack={(checkBack) => cancelled.push(checkBack.id)}
        timelineEntries={[
          {
            id: "entry-reply",
            kind: "work",
            createdAt: "2026-04-13T12:00:00.000Z",
            entry: {
              id: "work-reply",
              createdAt: "2026-04-13T12:00:00.000Z",
              label: "Checked PR #502",
              tone: "tool",
            },
          },
        ]}
      />,
    );

    try {
      await expect.element(page.getByText("Waiting for CI on PR #502")).toBeVisible();
      const label = document.querySelector<HTMLElement>("[data-check-back-label='true']");
      expect(label?.textContent).toMatch(/^Checks back at /u);
      expect(document.querySelector("[data-check-back-row='true']")?.textContent).toContain(
        "in 14m",
      );
      await page.getByRole("button", { name: "Cancel" }).click();
      expect(cancelled).toEqual(["wake-1"]);
    } finally {
      await screen.unmount();
    }
  });

  it("shows a suggested note under its turn's answer, and Keep resolves that one", async () => {
    const suggestion: ProjectNoteSuggestion = {
      id: ProjectNoteSuggestionId.make("suggestion-1"),
      projectId: ProjectId.make("project-1"),
      title: "Test database",
      summary: "Tests need the local Postgres on port 5433.",
      text: "Start it with docker compose up db before running the suite.",
      author: {
        kind: "agent",
        threadId: ThreadId.make("thread-1"),
        participantId: null,
        agentName: "Codex",
      },
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-04-13T12:00:20.000Z",
    };
    const resolve = vi.fn(async () => undefined);
    const timeline = (suggestions: ReadonlyArray<ProjectNoteSuggestion>) => (
      <MessagesTimeline
        {...buildProps()}
        noteSuggestions={suggestions}
        onResolveNoteSuggestion={resolve}
        timelineEntries={[
          {
            id: "entry-answer",
            kind: "message",
            createdAt: "2026-04-13T12:00:10.000Z",
            message: {
              id: MessageId.make("answer-1"),
              role: "assistant",
              text: "The suite passes.",
              turnId: TurnId.make("turn-1"),
              createdAt: "2026-04-13T12:00:10.000Z",
              completedAt: "2026-04-13T12:00:30.000Z",
              streaming: false,
            },
          },
        ]}
      />
    );
    const screen = await renderTimeline(timeline([suggestion]));

    try {
      const row = () => document.querySelector("[data-note-suggestion-row='suggestion-1']");
      await expect.element(page.getByText("Test database")).toBeVisible();
      await expect
        .element(page.getByText("Tests need the local Postgres on port 5433."))
        .toBeVisible();
      const answer = page.getByText("The suite passes.").element();
      expect(answer.compareDocumentPosition(row()!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

      await page.getByRole("button", { name: "Keep Test database" }).click();
      expect(resolve).toHaveBeenCalledWith(suggestion, "keep");

      // Kept: the computer's snapshot drops it, and nothing else shows.
      await screen.rerender(timeline([]));
      await expect.poll(() => row()).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("shows web search links in expanded activity", async () => {
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-search",
            kind: "work",
            createdAt: "2026-04-13T12:00:00.000Z",
            entry: {
              id: "work-search",
              createdAt: "2026-04-13T12:00:00.000Z",
              label: "Web search",
              tone: "tool",
              itemType: "web_search",
              detail: "Codex release notes",
              executionState: "completed",
              webLinks: [
                { url: "https://github.com/openai/codex/releases", title: "Codex releases" },
                { url: "https://developers.openai.com/codex/changelog", title: "Codex changelog" },
              ],
            },
          },
        ]}
      />,
    );
    try {
      await page.getByRole("button", { name: /Searched the web/ }).click();
      const releasesLink = page.getByRole("link", { name: "Codex releases" });
      await expect
        .element(releasesLink)
        .toHaveAttribute("href", "https://github.com/openai/codex/releases");
      await expect.element(releasesLink).toHaveAttribute("data-standalone", "");
    } finally {
      await screen.unmount();
    }
  });

  it("renders clickable web links and bare localhost addresses in user messages", async () => {
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-user-links",
            kind: "message",
            createdAt: "2026-04-13T12:00:00.000Z",
            message: {
              id: MessageId.make("msg-user-links"),
              role: "user",
              text: "Check https://github.com/vitejs/vite/issues/1234 and localhost:5173/app please.",
              createdAt: "2026-04-13T12:00:00.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );
    try {
      const issueLink = page.getByRole("link", {
        name: "https://github.com/vitejs/vite/issues/1234",
      });
      await expect
        .element(issueLink)
        .toHaveAttribute("href", "https://github.com/vitejs/vite/issues/1234");
      await expect.element(issueLink).toHaveClass("web-link");

      const localLink = page.getByRole("link", { name: "localhost:5173/app" });
      await expect.element(localLink).toHaveAttribute("href", "http://localhost:5173/app");
      await expect.element(localLink).toHaveClass("web-link");
    } finally {
      await screen.unmount();
    }
  });

  it("highlights search queries that cross a user message link boundary", async () => {
    const messageId = MessageId.make("msg-user-link-search");
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        searchTarget={{
          messageId,
          query: "(https://example.com/guide)",
          requestKey: "user-link-search-1",
        }}
        timelineEntries={[
          {
            id: "entry-user-link-search",
            kind: "message",
            createdAt: "2026-04-13T12:00:00.000Z",
            message: {
              id: messageId,
              role: "user",
              text: "See (https://example.com/guide) next.",
              createdAt: "2026-04-13T12:00:00.000Z",
              streaming: false,
            },
          },
        ]}
      />,
    );
    try {
      const marks = [...screen.container.querySelectorAll("mark.thread-search-inline-match")].map(
        (mark) => mark.textContent,
      );
      expect(marks).toEqual(["(", "https://example.com/guide", ")"]);
    } finally {
      await screen.unmount();
    }
  });

  it("opens a step into its exact command and output, and copies the output", async () => {
    const outputLines = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`);
    const expectedCopiedOutput = outputLines.slice(-20).join("\n");
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-command",
            kind: "work",
            createdAt: "2026-04-13T12:00:00.000Z",
            entry: {
              id: "work-command",
              createdAt: "2026-04-13T12:00:00.000Z",
              label: "Ran command",
              tone: "tool",
              itemType: "command_execution",
              command: "Get-Process",
              rawCommand: "powershell -NoProfile -Command Get-Process",
              executionState: "completed",
              outputPreview: outputLines.join("\n"),
            },
          },
        ]}
      />,
    );

    try {
      const line = page.getByRole("button", { name: "Checked the environment" });
      await line.click();

      await expect.element(line).toHaveAttribute("aria-expanded", "true");
      await expect.element(page.getByText("line 24")).toBeVisible();
      const detail = document.querySelector<HTMLElement>('[data-activity-detail="true"]');
      expect(detail?.textContent).toContain("Get-Process");
      // The oldest lines fall outside the retained tail.
      expect(detail?.textContent).not.toContain("line 4\n");

      // Clicking inside the opened detail leaves it open.
      detail!.click();
      await expect.element(line).toHaveAttribute("aria-expanded", "true");

      await page.getByRole("button", { name: "Copy output" }).click();
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(expectedCopiedOutput);
      });

      await line.click();
      await expect.element(page.getByText("line 24")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("opens a notice into its whole sentence, which a narrow window cuts short", async () => {
    const notice = "This project's .cursor/permissions.json has 2 allow rules for Smart Auto.";
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            id: "entry-notice",
            kind: "work",
            createdAt: "2026-04-13T12:00:00.000Z",
            entry: {
              id: "work-notice",
              createdAt: "2026-04-13T12:00:00.000Z",
              label: notice,
              tone: "info",
            },
          },
        ]}
      />,
    );
    try {
      await page.getByRole("button", { name: notice }).click();
      await vi.waitFor(() => {
        const detail = document.querySelector<HTMLElement>('[data-activity-detail="true"]');
        expect(detail?.textContent).toBe(notice);
      });
    } finally {
      await screen.unmount();
    }
  });

  it("shows a restart as one line that opens to what the agent was sent", async () => {
    const primary = {
      modelSelection: { instanceId: ProviderInstanceId.make("alternate"), model: "gpt-5" },
      nameIndex: 1,
      automaticSwitchFrom: ProviderInstanceId.make("original"),
    };
    const row = (id: string, metadata: Partial<ChatMessage>) => {
      const entry = buildUserTimelineEntry("Threadlines restarted. Check, then continue.", id);
      return {
        ...entry,
        message: { ...entry.message, trigger: "serverRestart" as const, ...metadata },
      };
    };
    const onRetry = vi.fn();
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        failedTurnRetry={{ messageId: MessageId.make("failed"), isRetrying: false, onRetry }}
        timelineEntries={[
          row("resumed", {}),
          row("switched", { agentModels: { primary } }),
          row("backup", {
            agentModels: {
              primary: {
                ...primary,
                automaticSwitchFromModel: {
                  instanceId: ProviderInstanceId.make("original"),
                  model: "claude",
                },
              },
            },
          }),
          row("skipped", { notSent: true }),
          row("refused", {
            agentModels: { primary: { ...primary, resetAfterSwitch: "2026-01-02T00:00:00.000Z" } },
            notSent: true,
          }),
          row("failed", {}),
        ]}
      />,
    );
    try {
      const drawn = (id: string) =>
        document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
      expect(drawn("resumed").textContent).toMatch(/^Threadlines restarted, picked back up at /);
      expect(drawn("switched").textContent).toContain("picked back up on another account at ");
      expect(drawn("backup").textContent).toContain("picked back up on a backup at ");
      expect(drawn("skipped").textContent).toContain("not picked back up because you wrote first");
      expect(drawn("refused").textContent).toContain("account switch skipped, nothing sent");
      expect(drawn("failed").textContent).toMatch(/^Threadlines restarted, tried to pick back up/);
      expect(document.body.textContent).not.toContain("Check, then continue.");

      // Only the line opened shows its message, and it closes again.
      const line = drawn("resumed").querySelector("button")!;
      line.click();
      await vi.waitFor(() =>
        expect(drawn("resumed").textContent).toContain("Check, then continue."),
      );
      expect(line.getAttribute("aria-expanded")).toBe("true");
      expect(drawn("switched").textContent).not.toContain("Check, then continue.");
      line.click();
      await vi.waitFor(() =>
        expect(drawn("resumed").textContent).not.toContain("Check, then continue."),
      );

      // One whose turn failed offers Retry without being opened.
      await page.getByRole("button", { name: "Retry this message" }).click();
      expect(onRetry).toHaveBeenCalledOnce();
    } finally {
      await screen.unmount();
    }
  });

  it("shows message actions on a touch screen, and keeps a tap on the device glyph off them", async () => {
    // A touch screen has no hover to reveal the actions, and widens each
    // button's target to 44px, past the button and over what sits beside it.
    onTestFinished(drawAsTouchScreen());
    const entry = buildUserTimelineEntry("ok");
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onContinueInNewThread={vi.fn()}
        timelineEntries={[
          { ...entry, message: { ...entry.message, sentFrom: { kind: "phone", name: "iPhone" } } },
          buildAssistantTimelineEntry("Done."),
        ]}
      />,
    );

    try {
      // Copy and branch, under the user's message and under the answer.
      const actions = document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Copy link"], button[aria-label="Branch from here"]',
      );
      expect(actions).toHaveLength(4);
      for (const action of actions) {
        let opacity = 1;
        for (let el: Element | null = action; el; el = el.parentElement) {
          opacity *= Number(getComputedStyle(el).opacity);
        }
        expect(opacity).toBe(1);
        const box = action.getBoundingClientRect();
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        expect(hit?.closest("button")).toBe(action);
      }

      const glyph = document.querySelector<HTMLElement>('[aria-label="Sent from iPhone"]')!;
      const rect = glyph.getBoundingClientRect();
      for (const x of [rect.left + 0.5, rect.left + rect.width / 2, rect.right - 0.5]) {
        const hit = document.elementFromPoint(x, rect.top + rect.height / 2);
        expect(hit?.closest("button")).toBeNull();
        expect(glyph.contains(hit)).toBe(true);
      }
    } finally {
      await screen.unmount();
    }
  });

  it("retries only the failed user message from its compact inline action", async () => {
    const onRetry = vi.fn();
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        failedTurnRetry={{
          messageId: MessageId.make("message-2"),
          isRetrying: false,
          onRetry,
        }}
        timelineEntries={[
          buildUserTimelineEntry("Earlier request.", "message-1"),
          buildUserTimelineEntry("Request that failed.", "message-2"),
        ]}
      />,
    );

    try {
      const retryButtons = document.querySelectorAll<HTMLButtonElement>(
        'button[aria-label="Retry this message"]',
      );
      expect(retryButtons).toHaveLength(1);
      expect(retryButtons[0]?.closest('[data-message-id="message-2"]')).not.toBeNull();

      await page.getByRole("button", { name: "Retry this message" }).click();

      expect(onRetry).toHaveBeenCalledOnce();
    } finally {
      await screen.unmount();
    }
  });

  it("does not show assistant branch actions while a turn is working", async () => {
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        onContinueInNewThread={vi.fn()}
        timelineEntries={[buildAssistantTimelineEntry("Earlier implementation notes.")]}
      />,
    );

    try {
      expect(
        document.querySelector<HTMLButtonElement>('button[aria-label="Branch from here"]'),
      ).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("shows what you picked under its question, and every choice once opened", async () => {
    const entry = buildUserTimelineEntry("Which name should it have?\nAlder");
    const answer: ChatMessage = {
      ...entry.message,
      questionReply: {
        items: [
          {
            id: "name",
            question: "Which name should it have?",
            choices: [
              { label: "Alder", recommended: true, description: "Short and plain.", picked: true },
              { label: "Birch", recommended: false, description: null, picked: false },
            ],
            answer: "picked",
            typed: null,
          },
        ],
        chatReply: null,
        agentWaited: true,
        standIn: true,
      },
    };
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onContinueInNewThread={vi.fn()}
        timelineEntries={[{ ...entry, message: answer }]}
      />,
    );

    try {
      const drawn = () =>
        readDrawnBlocks(document.querySelector("[data-timeline-row-id]")!).map(({ text }) => text);
      await expect.element(page.getByText("Alder")).toBeVisible();
      expect(drawn()).toEqual(["Which name should it have?", "Alder"]);
      // No message holds this answer, so there is nothing to branch from.
      expect(document.querySelector('button[aria-label="Branch from here"]')).toBeNull();

      await page.getByRole("button", { name: "Show all choices" }).click();

      await expect.element(page.getByText("Birch")).toBeVisible();
      // Find in chat counts these same texts, in this order (chatFindRows).
      expect(drawn()).toEqual(questionReplyTexts(answer.questionReply!));

      await page.getByRole("button", { name: "Show less" }).click();
      await expect.element(page.getByText("Birch")).not.toBeInTheDocument();
    } finally {
      await screen.unmount();
    }
  });

  it("quotes from your own words when you replied in the chat instead of choosing", async () => {
    const entry = buildUserTimelineEntry("Which name should it have?\n(for the agent)\n\nNeither");
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          {
            ...entry,
            message: {
              ...entry.message,
              questionReply: {
                items: [
                  {
                    id: "name",
                    question: "Which name should it have?",
                    choices: [],
                    answer: "chat",
                    typed: null,
                  },
                ],
                chatReply: "Neither",
                agentWaited: false,
                standIn: false,
              },
            },
          },
        ]}
      />,
    );

    try {
      await expect.element(page.getByText("Which name should it have?")).toBeVisible();
      expect(document.body.textContent).not.toContain("for the agent");
      // A quote is placed by its offset in the message's one body.
      const bodies = document.querySelectorAll('[data-transcript-message-id="message-1"]');
      expect([...bodies].map((body) => body.textContent)).toEqual(["Neither"]);
    } finally {
      await screen.unmount();
    }
  });

  it("folds a thread's report to its first line, and keeps it open once opened", async () => {
    const report = {
      id: MessageId.make("message-report"),
      role: "user" as const,
      text: "The **fix** is in, see [the pull request](https://github.com/o/r/pull/1).\n\n- The tests pass\n- The docs say so",
      fromThread: {
        threadId: ThreadId.make("thread-child"),
        requestId: ChildRequestId.make("request-child"),
        kind: "report" as const,
      },
      createdAt: MESSAGE_CREATED_AT,
      streaming: false,
    };
    const timeline = () => (
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          { id: report.id, kind: "message", createdAt: MESSAGE_CREATED_AT, message: report },
        ]}
      />
    );
    let screen = await renderTimeline(timeline());

    try {
      // Its first line as the chat draws it, no markdown marks; nothing else.
      const folded = page.getByRole("button", { name: "The fix is in, see #1 the pull request." });
      await expect.element(folded).toHaveAttribute("aria-expanded", "false");
      expect(document.body.textContent).not.toContain("The docs say so");
      expect(document.querySelector('[aria-label="Copy message"]')).toBeNull();

      // Opened from the keyboard, focus moves to the message the line gave way to.
      (folded.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("The docs say so")).toBeVisible();
      expect(document.querySelector(".chat-markdown li")).not.toBeNull();
      expect(document.activeElement?.contains(page.getByText("The docs say so").element())).toBe(
        true,
      );

      // The list drops a row it scrolls past and draws it again: still open.
      await screen.unmount();
      screen = await renderTimeline(timeline());
      await expect.element(page.getByText("The docs say so")).toBeVisible();

      await page.getByRole("button", { name: "Show less" }).click();
      const foldedAgain = page.getByRole("button", {
        name: "The fix is in, see #1 the pull request.",
      });
      await expect.element(foldedAgain).toBeVisible();
      await expect.element(foldedAgain).toHaveFocus();
      expect(document.body.textContent).not.toContain("The docs say so");
    } finally {
      await screen.unmount();
    }
  });

  it("folds an outside agent's prompt under its name, never as the user's, and says when it never ran", async () => {
    const prompt = {
      id: MessageId.make("message-outside"),
      role: "user" as const,
      text: "Fix the flaky upload test.\n\nIt fails about one run in five on CI.",
      fromOutside: {
        connectionId: OutsideAgentConnectionId.make("connection-claude"),
        name: "Claude Code",
      },
      createdAt: MESSAGE_CREATED_AT,
      streaming: false,
    };
    const refused = {
      ...prompt,
      id: MessageId.make("message-outside-refused"),
      text: "Also bump the timeout.",
      notSent: true as const,
    };
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          { id: prompt.id, kind: "message", createdAt: MESSAGE_CREATED_AT, message: prompt },
          {
            id: refused.id,
            kind: "message",
            createdAt: MESSAGE_CREATED_AT,
            message: refused,
          },
        ]}
      />,
    );

    try {
      await expect
        .element(page.getByRole("button", { name: "Fix the flaky upload test." }))
        .toHaveAttribute("aria-expanded", "false");
      const rows = [...document.querySelectorAll("[data-outside-agent-message]")];
      expect(rows[0]?.querySelector("[data-outside-agent-message-author]")?.textContent).toBe(
        "Claude Code",
      );
      expect(document.body.textContent).not.toContain("one run in five");
      expect(document.querySelector("[data-user-message-body]")).toBeNull();
      // Only the one whose turn never ran says so.
      expect(
        rows.map(
          (row) =>
            row.querySelector('[data-thread-message-outcome="not-sent"]')?.textContent ?? null,
        ),
      ).toEqual([null, "Not sent"]);
    } finally {
      await screen.unmount();
    }
  });

  it("summarizes a settled turn's working subagents beside the anchor and opens the panel from it", async () => {
    const onOpenAgentsPanel = vi.fn();
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={buildOverflowingWorkTimelineEntries()}
        onOpenAgentsPanel={onOpenAgentsPanel}
        turnAgents={{
          subagents: [
            buildTurnSubagent("agent-1", "running"),
            buildTurnSubagent("agent-2", "running"),
            buildTurnSubagent("agent-3", "completed"),
            buildTurnSubagent("agent-4", "waiting"),
            buildTurnSubagent("agent-stopped", "interrupted"),
            // A different turn's finished agent must not be counted with these.
            { ...buildTurnSubagent("agent-5", "completed"), turnId: TurnId.make("turn-other") },
          ],
        }}
      />,
    );

    try {
      const summary = page.getByRole("button", {
        name: "5 subagents · 2 running · 1 done · 1 stopped · 1 needs you. Open the agents panel.",
      });
      await expect.element(summary).toBeVisible();
      // While its agents work, the turn's count heads their live lines under
      // "Agents working", and only there.
      expect(
        document.querySelector("[data-turn-working-anchor='true']")?.contains(summary.element()),
      ).toBe(true);
      expect(summary.element().closest("[data-turn-agents-line='true']")).not.toBeNull();
      expect(document.querySelectorAll("[data-turn-agents-summary='true']")).toHaveLength(1);

      await summary.click();
      expect(onOpenAgentsPanel).toHaveBeenCalledWith(null);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the tracker visible while the turn's work group is live", async () => {
    const onOpenAgentsPanel = vi.fn();
    // The tail work group renders as the live spine while the turn works. The
    // turn's tracker must not blink out with the settled receipt — it rides on
    // the working anchor at the bottom, next to the turn's live node.
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking
        activeTurnInProgress
        activeTurnId={ACTIVITY_ROW_TURN_ID}
        activeTurnStartedAt="2026-04-13T12:00:00.000Z"
        timelineEntries={buildOverflowingWorkTimelineEntries()}
        onOpenAgentsPanel={onOpenAgentsPanel}
        turnAgents={{
          subagents: [
            buildTurnSubagent("agent-1", "running"),
            buildTurnSubagent("agent-2", "running"),
          ],
        }}
      />,
    );

    try {
      await expect
        .element(page.getByRole("button", { name: "2 subagents. Open the agents panel." }))
        .toBeVisible();
      const anchor = document.querySelector("[data-turn-working-anchor='true']");
      expect(anchor).not.toBeNull();
      expect(anchor?.querySelector("[data-turn-agents-summary='true']")).not.toBeNull();
      // The word stays the turn's own status; the dots say agents are running.
      expect(anchor?.querySelector<HTMLElement>(".working-dots")?.dataset.state).toBe("agents");
      // The settled steps above stay, without a second tracker of their own.
      expect(document.querySelector("[data-work-group='true']")).not.toBeNull();
      expect(document.querySelectorAll("[data-turn-agents-summary='true']")).toHaveLength(1);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the tracker row on a reloaded turn that only delegated, with no count and nothing to expand", async () => {
    const onOpenAgentsPanel = vi.fn();
    // Every entry in the turn is agent lifecycle plumbing, so the conversation
    // has nothing of the main model's to narrate. The tracker still has to be
    // here: it is the only inline sign that two agents ran.
    //
    // This is the cold-load shape, which is how the row is seen most of the
    // time: the turn settled before the page was opened, so there is no live
    // agent state at all and the tracker has to come off the durable history.
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={["spawnAgent", "wait"].map((tool, index) => ({
          id: `entry-collab-${tool}`,
          kind: "work" as const,
          createdAt: `2026-04-13T12:00:0${index}.000Z`,
          entry: {
            id: `work-collab-${tool}`,
            createdAt: `2026-04-13T12:00:0${index}.000Z`,
            completedAt: `2026-04-13T12:00:1${index}.000Z`,
            label: "Subagent task",
            detail: tool,
            tone: "tool" as const,
            itemType: "collab_agent_tool_call" as const,
            executionState: "completed" as const,
            turnId: ACTIVITY_ROW_TURN_ID,
          },
        }))}
        onOpenAgentsPanel={onOpenAgentsPanel}
        turnAgents={{
          subagents: [],
          history: [
            { item: buildTurnSubagent("agent-1", "completed"), resultBody: "50 .tsx files." },
            { item: buildTurnSubagent("agent-2", "completed"), resultBody: "31 .ts files." },
            // Another turn's agent is in the same history and must not count here.
            {
              item: { ...buildTurnSubagent("agent-3", "completed"), turnId: TurnId.make("other") },
              resultBody: null,
            },
          ],
        }}
      />,
    );

    try {
      const summary = page.getByRole("button", {
        name: "2 subagents · 2 done. Open the agents panel.",
      });
      await expect.element(summary).toBeVisible();
      await summary.click();
      expect(onOpenAgentsPanel).toHaveBeenCalledWith(null);

      expect(document.querySelector("[data-turn-agents-line='true']")).not.toBeNull();
      // No lifecycle step anywhere in the chat, and nothing to open.
      expect(document.body.textContent).not.toContain("Subagent task");
      expect(document.querySelector("[data-activity-group='true']")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("gives a turn's tracker to its first activity group only", async () => {
    // A subagent's report splits the turn's work into two activity groups. The
    // tracker describes the whole turn, so repeating it on the second group
    // would read as a duplicated row rather than as more information.
    const workEntry = (id: string, createdAt: string) => ({
      id,
      kind: "work" as const,
      createdAt,
      entry: {
        id,
        createdAt,
        turnId: ACTIVITY_ROW_TURN_ID,
        label: "command",
        detail: id,
        command: `echo ${id}`,
        tone: "tool" as const,
      },
    });
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        timelineEntries={[
          ...Array.from({ length: 8 }, (_, index) =>
            workEntry(`first-${index}`, `2026-04-13T12:0${index}:00.000Z`),
          ),
          {
            ...buildSubagentResultTimelineEntry("Count the files"),
            result: {
              ...buildSubagentResultTimelineEntry("Count the files").result,
              turnId: ACTIVITY_ROW_TURN_ID,
            },
          },
          ...Array.from({ length: 8 }, (_, index) =>
            workEntry(`second-${index}`, `2026-04-13T12:1${index}:00.000Z`),
          ),
        ]}
        onOpenAgentsPanel={vi.fn()}
        turnAgents={{
          subagents: [],
          history: [
            { item: buildTurnSubagent("agent-1", "completed"), resultBody: "50 .tsx files." },
            { item: buildTurnSubagent("agent-2", "completed"), resultBody: "40 .ts files." },
          ],
        }}
      />,
    );

    try {
      const groups = [...document.querySelectorAll("[data-work-group='true']")];
      expect(groups.length).toBe(2);

      const trackers = [...document.querySelectorAll("[data-turn-agents-summary='true']")];
      expect(trackers.length).toBe(1);
      // On the group the turn started in, not a later one.
      expect(groups[0]?.contains(trackers[0] ?? null)).toBe(true);
      expect(trackers[0]?.getAttribute("aria-label")).toBe(
        "2 subagents · 2 done. Open the agents panel.",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("shows a settled turn's live agent once, on the working anchor", async () => {
    // A background agent outlives its turn. Its live status row has one home,
    // the anchor at the tail; the turn's receipt keeps only the tracker chip.
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        isWorking={false}
        timelineEntries={buildOverflowingWorkTimelineEntries()}
        onOpenAgentsPanel={vi.fn()}
        turnAgents={{ subagents: [buildTurnSubagent("agent-1", "running")] }}
      />,
    );

    try {
      const anchor = document.querySelector("[data-turn-working-anchor='true']");
      expect(anchor).not.toBeNull();
      expect(anchor?.textContent).toContain("Agent working");
      // The settled turn is only waiting on its agent: the dots say so.
      expect(anchor?.querySelector<HTMLElement>(".working-dots")?.dataset.state).toBe("agents");
      await vi.waitFor(() => {
        expect(document.querySelectorAll("[data-turn-live-agent-name='true']").length).toBe(1);
      });
      expect(anchor?.querySelector("[data-turn-live-agent-name='true']")).not.toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("keeps one stable, visually distinct status row per live agent", async () => {
    const onOpenAgentsPanel = vi.fn();
    const props = buildProps();
    const liveSubagent = (id: string, step: string, createdAt: string, updatedAt: string) => ({
      ...buildTurnSubagent(id, "running"),
      nickname: id === "agent-tests" ? "Agent panel tests" : "Router sweep",
      telemetry: {
        step,
        totalTokens: null,
        toolUses: null,
        durationMs: null,
        additions: null,
        deletions: null,
      },
      createdAt,
      updatedAt,
    });
    const routerAgent = (step: string, updatedAt: string) =>
      liveSubagent("agent-router", step, "2026-04-13T12:00:00.000Z", updatedAt);
    const testsAgent = (step: string, updatedAt: string) =>
      liveSubagent("agent-tests", step, "2026-04-13T12:00:05.000Z", updatedAt);

    const screen = await renderTimeline(
      <MessagesTimeline
        {...props}
        timelineEntries={buildOverflowingWorkTimelineEntries()}
        onOpenAgentsPanel={onOpenAgentsPanel}
        turnAgents={{
          subagents: [
            routerAgent("reading the router", "2026-04-13T12:00:10.000Z"),
            testsAgent("reading AgentsPanel.browser.tsx", "2026-04-13T12:00:40.000Z"),
          ],
        }}
      />,
    );

    try {
      let statusLines = document.querySelectorAll("[data-turn-live-agent-status='true']");
      expect(statusLines.length).toBe(2);
      expect(statusLines[0]?.textContent).toContain("Router sweep");
      expect(statusLines[0]?.textContent).toContain("reading the router");
      expect(statusLines[1]?.textContent).toContain("Agent panel tests");
      expect(statusLines[1]?.textContent).toContain("reading AgentsPanel.browser.tsx");

      const name = statusLines[0]?.querySelector("[data-turn-live-agent-name='true']");
      const action = statusLines[0]?.querySelector("[data-turn-live-agent-action='true']");
      // The name reads in the line's 85% foreground, the step in the solid
      // muted tone, never faded below readable contrast.
      expect(statusLines[0]?.className).toContain("text-foreground/85");
      expect(name?.className).toContain("font-medium");
      expect(action?.className).toContain("text-muted-foreground");
      expect(action?.className).not.toMatch(/muted-foreground\/\d/u);

      (statusLines[0] as HTMLElement).click();
      expect(onOpenAgentsPanel).toHaveBeenCalledWith("agent-router");

      // The router reports after the test agent. Its action changes in place;
      // the start-time ordering keeps the two identities from trading rows.
      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={buildOverflowingWorkTimelineEntries()}
          onOpenAgentsPanel={onOpenAgentsPanel}
          turnAgents={{
            subagents: [
              routerAgent("checking route output", "2026-04-13T12:00:50.000Z"),
              testsAgent("running browser coverage", "2026-04-13T12:00:45.000Z"),
            ],
          }}
        />,
      );

      statusLines = document.querySelectorAll("[data-turn-live-agent-status='true']");
      expect(statusLines[0]?.textContent).toContain("Router sweep");
      expect(statusLines[0]?.textContent).toContain("checking route output");
      expect(statusLines[1]?.textContent).toContain("Agent panel tests");
      expect(statusLines[1]?.textContent).toContain("running browser coverage");

      await screen.rerender(
        <MessagesTimeline
          {...props}
          timelineEntries={buildOverflowingWorkTimelineEntries()}
          onOpenAgentsPanel={onOpenAgentsPanel}
          turnAgents={{
            subagents: [
              routerAgent("checking route output", "2026-04-13T12:00:50.000Z"),
              testsAgent("running browser coverage", "2026-04-13T12:00:45.000Z"),
              {
                ...liveSubagent(
                  "agent-docs",
                  "waiting for input",
                  "2026-04-13T12:00:10.000Z",
                  "2026-04-13T12:00:46.000Z",
                ),
                nickname: "Docs review",
                status: "waiting",
                statusLabel: "Waiting",
              },
              {
                ...liveSubagent(
                  "agent-api",
                  "waiting for input",
                  "2026-04-13T12:00:15.000Z",
                  "2026-04-13T12:00:47.000Z",
                ),
                nickname: "API review",
                status: "waiting",
                statusLabel: "Waiting",
              },
            ],
          }}
        />,
      );

      statusLines = document.querySelectorAll("[data-turn-live-agent-status='true']");
      expect(statusLines.length).toBe(3);
      expect(statusLines[2]?.textContent).toContain("Docs review");
      expect(statusLines[2]?.getAttribute("data-turn-live-agent-state")).toBe("waiting");
      expect(
        statusLines[2]?.querySelector("[data-agent-face]")?.getAttribute("data-agent-face"),
      ).toBe("waiting");

      const overflow = page.getByRole("button", { name: "Open 1 more active subagent" });
      await expect.element(overflow).toBeVisible();
      await overflow.click();
      expect(onOpenAgentsPanel).toHaveBeenLastCalledWith(null);
    } finally {
      await screen.unmount();
    }

    const settled = await renderTimeline(
      <MessagesTimeline
        {...props}
        timelineEntries={buildOverflowingWorkTimelineEntries()}
        onOpenAgentsPanel={onOpenAgentsPanel}
        turnAgents={{ subagents: [buildTurnSubagent("agent-done", "completed")] }}
      />,
    );

    try {
      expect(document.querySelector("[data-turn-live-agent-status='true']")).toBeNull();
    } finally {
      await settled.unmount();
    }
  });

  it("hides legacy and empty attachment-only text while keeping the branch action", async () => {
    const onContinueInNewThread = vi.fn();
    const attachment = {
      type: "image" as const,
      id: "att-1",
      name: "policy.png",
      mimeType: "image/png",
      sizeBytes: 1200,
      previewUrl: "data:image/png;base64,iVBORw0KGgo=",
    };
    const screen = await renderTimeline(
      <MessagesTimeline
        {...buildProps()}
        onContinueInNewThread={onContinueInNewThread}
        timelineEntries={[
          {
            id: "entry-legacy",
            kind: "message" as const,
            createdAt: MESSAGE_CREATED_AT,
            message: {
              id: MessageId.make("msg-legacy"),
              role: "user" as const,
              text: "[User attached one or more files without additional text. Respond using the conversation context and the attached file(s).]",
              attachments: [attachment],
              createdAt: MESSAGE_CREATED_AT,
              streaming: false,
            },
          },
          {
            id: "entry-empty",
            kind: "message" as const,
            createdAt: MESSAGE_CREATED_AT,
            message: {
              id: MessageId.make("msg-empty"),
              role: "user" as const,
              text: "",
              attachments: [{ ...attachment, id: "att-2", name: "second.png" }],
              createdAt: MESSAGE_CREATED_AT,
              streaming: false,
            },
          },
        ]}
      />,
    );

    try {
      await expect.element(page.getByText(/User attached one or more/)).not.toBeInTheDocument();
      expect(document.querySelectorAll("[data-user-message-body='true']")).toHaveLength(0);
      expect(document.querySelectorAll('button[aria-label="Copy message"]')).toHaveLength(0);
      expect(document.querySelectorAll('button[aria-label="Branch from here"]')).toHaveLength(2);
    } finally {
      await screen.unmount();
    }
  });
  describe("chat captions", () => {
    const at = (second: number) => `2026-04-13T12:01:${String(second).padStart(2, "0")}.000Z`;
    const message = (
      id: string,
      second: number,
      text: string,
      more: Partial<ChatMessage> = {},
    ) => ({
      id,
      kind: "message" as const,
      createdAt: at(second),
      message: {
        id: MessageId.make(id),
        role: "user" as const,
        createdAt: at(second),
        streaming: false,
        text,
        ...more,
      } as ChatMessage,
    });
    it("tells a command's output and a saved key from their text when their records stayed on another computer", async () => {
      const text =
        "I saved STRIPE_SECRET_KEY to .env.local. Its value is not in this conversation.";
      const output = buildCommandOutputMessage({
        run: {
          command: "npm run db:push",
          cwd: "/Users/sam/uploads",
          mode: "run",
          status: "finished",
          exitCode: 0,
          startedAt: at(1),
          finishedAt: at(10),
        },
        output: "Changes applied",
      });
      const screen = await renderTimeline(
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={
            [
              message(commandOutputMessageId("moved"), 1, output),
              message(secretAnswerMessageId("moved"), 2, text),
            ] as never
          }
        />,
      );
      try {
        await page.getByRole("button", { name: "You ran npm run db:push", exact: true }).click();
        await expect.element(page.getByText("Changes applied")).toBeVisible();
        const row = page.getByRole("button", { name: "Saved a key" });
        await expect.element(row).toHaveAttribute("aria-expanded", "false");
        expect(document.body.textContent).not.toContain("STRIPE_SECRET_KEY");
        await row.click();
        await expect.element(page.getByText(text)).toBeVisible();
      } finally {
        await screen.unmount();
      }
    });
  });
});
