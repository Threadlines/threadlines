import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import "../../index.css";

import {
  EnvironmentId,
  SideTurnId,
  type ThreadId,
  ThreadParticipantId,
  type TurnId,
} from "@threadlines/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { commandOutputMessageId } from "@threadlines/shared/commandRuns";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { nextFrames, readAfterEachPaint } from "../../lib/frameProbe.browser-harness";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage, ProposedPlan } from "../../types";
import { MessagesTimeline } from "./MessagesTimeline";
import type { SideAnswerView } from "./sideAnswers";

const TURN_ID = "turn-done" as TurnId;
const VIEW_HEIGHT = 520;
// A chat of its own per test: opened rows are remembered by thread.
let threadKey = "";
let threads = 0;
const queryClient = new QueryClient();

const at = (second: number) => new Date(Date.UTC(2026, 3, 13, 12, 0, second)).toISOString();

const SENTENCE = "The cleanup runs after the retry, so a late response can still write to it. ";
/** Several screens of text. */
const LONG_TEXT = Array.from(
  { length: 40 },
  (_, index) => `Finding ${index + 1}. ${SENTENCE.repeat(2)}`,
).join("\n\n");

function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  second: number,
  more: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id: id as ChatMessage["id"],
    role,
    text,
    turnId: role === "assistant" ? TURN_ID : null,
    streaming: false,
    createdAt: at(second),
    ...more,
  };
}

function entry(chatMessage: ChatMessage): TimelineEntry {
  return {
    id: chatMessage.id,
    kind: "message",
    createdAt: chatMessage.createdAt,
    message: chatMessage,
  };
}

function step(id: string, second: number, detail: { file: string } | { command: string }) {
  const work: Extract<TimelineEntry, { kind: "work" }>["entry"] = {
    id,
    createdAt: at(second),
    completedAt: at(second),
    label: "command" in detail ? "Ran command" : "Read file",
    tone: "tool",
    executionState: "completed",
    turnId: TURN_ID,
    ...("command" in detail
      ? { itemType: "command_execution" as const, command: detail.command }
      : {
          itemType: "dynamic_tool_call" as const,
          toolTitle: "Read file",
          detail: detail.file,
        }),
  };
  return { id, kind: "work" as const, createdAt: at(second), entry: work };
}

const BEFORE = Array.from({ length: 12 }, (_, index) =>
  entry(message(`before-${index}`, index % 2 ? "assistant" : "user", SENTENCE.repeat(3), index)),
);
const AFTER = Array.from({ length: 12 }, (_, index) =>
  entry(
    message(`after-${index}`, index % 2 ? "assistant" : "user", SENTENCE.repeat(3), 200 + index),
  ),
);

const AGENTS = new Map(
  ["Opus", "Astra"].map((name, index) => [
    index ? "agent-1" : "primary",
    {
      name,
      modelName: name,
      role: null,
      left: false,
      guest: false,
      reasoning: null,
      entry: undefined,
    },
  ]),
);

/** A finished review by Astra that the main agent asked for. */
function review(text = LONG_TEXT, second = 100): SideAnswerView {
  const sideTurnId = SideTurnId.make("review-1");
  const participantId = ThreadParticipantId.make("agent-1");
  return {
    sideTurnId,
    participantId,
    askedBy: { participantId: null },
    question: message("review-question", "user", "Review the timer change.", second - 10, {
      sideTurnId,
      participantId,
      requestKind: "review",
      fromAgent: { participantId: null },
    }),
    answer: message("review-answer", "assistant", text, second, { sideTurnId, participantId }),
    kind: "review",
    steps: [],
    state: "answered",
    error: null,
  };
}

const listRef = createRef<LegendListRef | null>();
const props = {
  isWorking: false,
  activeTurnInProgress: false,
  activeTurnId: null,
  activeTurnStartedAt: null,
  listRef,
  turnDiffSummaryByAssistantMessageId: new Map(),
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

function chat(
  timelineEntries: TimelineEntry[],
  overrides: Partial<React.ComponentProps<typeof MessagesTimeline>> = {},
) {
  return (
    <QueryClientProvider client={queryClient}>
      <div
        className="@container/side-chat bg-background"
        style={{ height: VIEW_HEIGHT, width: 700 }}
      >
        <MessagesTimeline
          {...props}
          routeThreadKey={threadKey}
          timelineEntries={timelineEntries}
          roomAgents={AGENTS}
          {...overrides}
        />
      </div>
    </QueryClientProvider>
  );
}

const list = () => document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
const fromEnd = () => list().scrollHeight - list().clientHeight - list().scrollTop;
const top = (element: Element | null | undefined) =>
  (element?.getBoundingClientRect().top ?? Number.NaN) - list().getBoundingClientRect().top;
const showLess = () => document.querySelector<HTMLButtonElement>("[data-show-less]");

/** The scroll position and content height unchanged for 300 ms. */
async function settle() {
  await vi.waitFor(
    async () => {
      const before = [list().scrollTop, list().scrollHeight];
      await new Promise((resolve) => setTimeout(resolve, 300));
      await nextFrames(4);
      expect([list().scrollTop, list().scrollHeight]).toEqual(before);
    },
    { timeout: 10_000 },
  );
}

async function scrollBy(distance: number) {
  list().dispatchEvent(new WheelEvent("wheel", { deltaY: distance, bubbles: true }));
  list().scrollTop += distance;
  // Past the pause before a scroll to the end follows it again.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await settle();
}

/** Scrolls until `element` is `place` px under the top of the chat. */
async function scrollTo(element: () => Element | null, place: number) {
  for (let step = 0; step < 60 && element() === null; step += 1) {
    list().scrollTop -= 300;
    await nextFrames(3);
  }
  expect(element()).not.toBeNull();
  // The list measures the rows above it on the way there, which moves it.
  for (let attempt = 0; attempt < 5 && Math.abs(top(element()) - place) > 1; attempt += 1) {
    await scrollBy(top(element()) - place);
  }
  expect(Math.abs(top(element()) - place)).toBeLessThanOrEqual(1);
}

const find = (selector: string) => list().querySelector<HTMLElement>(selector);
/** Where the chat puts what it brings the reader to: a fifth of the way down. */
const PLACED_AT = VIEW_HEIGHT / 5;

describe("opening something long in the chat", () => {
  beforeEach(async () => {
    threadKey = `environment-local:show-less-${(threads += 1)}`;
    await document.fonts.ready;
  });
  afterEach(async () => {
    queryClient.clear();
    await resetTestPage();
  });

  const reviewRow = () =>
    document.querySelector<HTMLElement>('[data-timeline-row-kind="review-arrival"] button');

  it("opens the last review on its first lines, and Show less takes it back", async () => {
    await render(chat(BEFORE, { sideAnswers: [review()] }));
    await settle();
    const closedAt = top(reviewRow());
    expect(closedAt).toBeGreaterThan(VIEW_HEIGHT - 100);

    await userEvent.click(reviewRow()!);
    await settle();
    expect(document.querySelector('[data-message-id="review-answer"]')).not.toBeNull();
    // Up from the bottom edge, where nothing of it would show, but not away.
    expect(Math.abs(top(reviewRow()) - PLACED_AT)).toBeLessThanOrEqual(4);
    expect(showLess(), "its own row is in view").toBeNull();

    await scrollBy(2_000);
    await expect.element(page.getByRole("button", { name: "Show less" })).toBeVisible();
    // Closed in one frame, with no empty or half-scrolled one on the way: every
    // frame shows the review where it was being read, or its row in place.
    const answer = () => document.querySelector('[data-message-id="review-answer"]');
    const readAt = `answer at ${Math.round(top(answer()))}`;
    const frames: string[] = [];
    const stop = readAfterEachPaint(() =>
      frames.push(
        answer() === null
          ? `row at ${Math.round(top(reviewRow()))}`
          : `answer at ${Math.round(top(answer()))}`,
      ),
    );
    await userEvent.click(showLess()!);
    await settle();
    stop();
    expect([...new Set(frames)]).toEqual([readAt, `row at ${Math.round(closedAt)}`]);
    await vi.waitFor(() => expect(document.activeElement).toBe(reviewRow()), { timeout: 5_000 });
    expect(showLess()).toBeNull();
  });

  const plan: ProposedPlan = {
    id: "opens" as ProposedPlan["id"],
    turnId: null,
    planMarkdown: `# The plan\n\n${LONG_TEXT}`,
    implementedAt: null,
    implementationThreadId: null,
    dismissedAt: null,
    createdAt: at(100),
    updatedAt: at(100),
  };
  const outputId = commandOutputMessageId("run-1");
  const LONG_MESSAGE = entry(message("opens", "user", LONG_TEXT, 100));
  const FOLDER_CHANGES = new Map([
    [
      "opens" as ChatMessage["id"],
      {
        turnId: "turn-files" as TurnId,
        completedAt: at(100),
        files: Array.from({ length: 60 }, (_, index) => ({
          path: `src/chat/file-${index}.ts`,
          kind: "modified",
          additions: 3,
          deletions: 1,
        })),
      },
    ],
  ]);
  const MESSAGE_TOGGLE = "[data-user-message-footer] [data-scroll-anchor-ignore]";
  /** Each thing that opens inside its own row, and what opens it. */
  const opens: ReadonlyArray<readonly [name: string, entry: TimelineEntry, toggle: string]> = [
    ["a message you sent", LONG_MESSAGE, MESSAGE_TOGGLE],
    [
      "a message one agent sent another",
      entry(
        message("opens", "user", LONG_TEXT, 100, {
          fromAgent: { participantId: null },
          participantId: ThreadParticipantId.make("agent-1"),
        }),
      ),
      "[data-agent-message-fold]",
    ],
    [
      "a step",
      step("opens", 100, { command: `./deploy.sh ${LONG_TEXT}` }),
      "[data-activity-group] [aria-expanded]",
    ],
    [
      "the output of a command",
      entry(message(outputId, "user", LONG_TEXT, 100)),
      "[data-command-output-message] [aria-expanded]",
    ],
    [
      "a plan",
      { id: plan.id, kind: "proposed-plan", createdAt: at(100), proposedPlan: plan },
      '[data-timeline-row-kind="proposed-plan"] [data-scroll-anchor-ignore]',
    ],
    [
      "a folder of changed files",
      entry(
        message("opens", "assistant", "Done.", 100, {
          turnId: "turn-files" as TurnId,
          completedAt: at(100),
        }),
      ),
      ".surface-group button.w-full[aria-expanded]",
    ],
  ];
  it.each(opens)("opens %s in place, and Show less takes it back", async (_, opened, toggle) => {
    await render(
      chat([...BEFORE, opened, ...AFTER], { turnDiffSummaryByAssistantMessageId: FOLDER_CHANGES }),
    );
    await settle();
    // A step is in its Feed's list.
    if (find(toggle) === null && opened.kind === "work") {
      await scrollTo(() => find("[data-feed-toggle]"), 200);
      await userEvent.click(find("[data-feed-toggle]")!);
      await settle();
    }
    await scrollTo(() => find(toggle), 200);
    const rowId = find(toggle)!
      .closest("[data-timeline-row-id]")!
      .getAttribute("data-timeline-row-id");
    const row = () => find(`[data-timeline-row-id="${rowId}"]`)!;
    const closedHeight = row().offsetHeight;
    const closedAt = top(row());

    await userEvent.click(find(toggle)!);
    await settle();
    expect(row().offsetHeight).toBeGreaterThan(VIEW_HEIGHT);
    expect(Math.abs(top(row()) - closedAt)).toBeLessThanOrEqual(1);

    await scrollBy(1_000);
    await userEvent.click(showLess()!);
    await settle();
    expect(row().offsetHeight).toBe(closedHeight);
    // Back on its start: a folder's is its toggle, partway down its row, and a
    // plan's is its row, with the toggle a view further down.
    expect([top(row()), top(find(toggle))]).toContainEqual(
      expect.toSatisfy((place: number) => place >= 0 && place < VIEW_HEIGHT / 2),
    );
    expect(document.activeElement).toBe(find(toggle));
    expect(showLess()).toBeNull();
  });

  it("closes a long message from its own Show less without losing the reader's place", async () => {
    await render(chat([...BEFORE, LONG_MESSAGE, ...AFTER]));
    await settle();
    await scrollTo(() => find(MESSAGE_TOGGLE), 200);
    await userEvent.click(find(MESSAGE_TOGGLE)!);
    await settle();
    // Offered down to the message's last lines, and gone once they are read.
    const end = () =>
      find('[data-user-message-collapsible="true"]')!.getBoundingClientRect().bottom;
    const endTop = () => end() - list().getBoundingClientRect().top;
    await scrollBy(endTop() - VIEW_HEIGHT);
    expect(showLess()).not.toBeNull();
    await scrollBy(VIEW_HEIGHT - 60);
    expect(endTop()).toBeGreaterThan(0);
    expect(showLess()).toBeNull();
    await scrollTo(() => find(MESSAGE_TOGGLE), 300);

    await userEvent.click(find(MESSAGE_TOGGLE)!);
    await settle();
    expect(find('[data-user-message-collapsed="true"]')).not.toBeNull();
    expect(
      Math.abs(top(find('[data-user-message-collapsible="true"]')) - PLACED_AT),
    ).toBeLessThanOrEqual(4);
  });

  it("goes back up to a Feed's list button far above its updates", async () => {
    const turn = Array.from({ length: 60 }, (_, index) => [
      step(`step-${index}`, 100 + index, { file: `file-${index}.ts` }),
      entry(message(`note-${index}`, "assistant", `Note ${index}. ${SENTENCE}`, 100 + index)),
    ]).flat();
    await render(chat([entry(message("asked", "user", "Fix the timer.", 90)), ...turn]));
    await settle();
    const updates = () => find("[data-feed-toggle]");
    await userEvent.click(updates()!);
    await settle();
    await scrollBy(3_000);

    await userEvent.click(showLess()!);
    await settle();
    expect(updates()!.getAttribute("aria-expanded")).toBe("false");
    await vi.waitFor(() => expect(document.activeElement).toBe(updates()), { timeout: 5_000 });
    expect(top(updates())).toBeGreaterThanOrEqual(0);
    expect(document.querySelector('[data-message-id="note-1"]')).toBeNull();
  });

  it("closes the Feed around a short review the reader is in", async () => {
    const turn = Array.from({ length: 60 }, (_, index) => [
      step(`step-${index}`, 100 + index, { file: `file-${index}.ts` }),
      entry(message(`note-${index}`, "assistant", `Note ${index}. ${SENTENCE}`, 100 + index)),
    ]).flat();
    await render(
      chat([entry(message("asked", "user", "Fix the timer.", 80)), ...turn], {
        sideAnswers: [review(SENTENCE.repeat(6), 130)],
      }),
    );
    await settle();
    const updates = () => find("[data-feed-toggle]");
    await userEvent.click(updates()!);
    await settle();
    for (let part = 0; part < 20 && reviewRow() === null; part += 1) await scrollBy(400);
    await scrollBy(top(reviewRow()) - 200);
    await userEvent.click(reviewRow()!);
    await settle();
    await scrollBy(top(find('[data-message-id="review-answer"]')) - 100);
    expect(top(reviewRow()), "the review's own row is in view").toBeGreaterThan(0);

    await userEvent.click(showLess()!);
    await settle();
    expect(updates()!.getAttribute("aria-expanded")).toBe("false");
  });

  it.each([
    ["", false],
    [", with motion reduced", true],
  ])("stays on what a finger opened at the end, once it is off%s", async (_, reduced) => {
    const original = window.matchMedia.bind(window);
    const matchMedia = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) =>
        reduced && query.includes("prefers-reduced-motion: reduce")
          ? original("all")
          : original(query),
      );
    onTestFinished(() => matchMedia.mockRestore());
    await render(chat(BEFORE, { sideAnswers: [review()] }));
    await settle();
    const row = reviewRow()!;
    const touch = new Touch({ identifier: 1, target: row, clientX: 200, clientY: 500 });
    const touches = { bubbles: true, cancelable: true, changedTouches: [touch] };
    row.dispatchEvent(new TouchEvent("touchstart", { ...touches, touches: [touch] }));
    row.dispatchEvent(new TouchEvent("touchend", { ...touches, touches: [] }));
    row.click();
    await settle();
    expect(Math.abs(top(reviewRow()) - PLACED_AT)).toBeLessThanOrEqual(4);
  });

  it("stays on a review that a slow computer takes long to draw", async () => {
    await render(chat(BEFORE, { sideAnswers: [review()] }));
    await settle();
    // Each frame takes 300 ms, so it is drawn after the pause in following.
    const frame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => window.setTimeout(() => callback(performance.now()), 300));
    const cancel = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => window.clearTimeout(id));
    onTestFinished(() => {
      frame.mockRestore();
      cancel.mockRestore();
    });
    await userEvent.click(reviewRow()!);
    await vi.waitFor(
      () => {
        expect(document.querySelector('[data-message-id="review-answer"]')).not.toBeNull();
        expect(Math.abs(top(reviewRow()) - PLACED_AT)).toBeLessThanOrEqual(4);
      },
      { timeout: 8_000 },
    );
  });

  it("goes on following the chat after something short opens at its end", async () => {
    const screen = await render(chat(BEFORE, { sideAnswers: [review("Looks good.")] }));
    await settle();
    await userEvent.click(reviewRow()!);
    await vi.waitFor(() => expect(find('[data-message-id="review-answer"]')).not.toBeNull());
    await nextFrames(4);
    // More arrives at once, before following would have resumed by itself.
    await screen.rerender(chat([...BEFORE, ...AFTER], { sideAnswers: [review("Looks good.")] }));
    await vi.waitFor(
      () => {
        expect(find('[data-message-id="after-11"]')).not.toBeNull();
        expect(fromEnd()).toBeLessThanOrEqual(1);
      },
      { timeout: 8_000 },
    );
  });
});
