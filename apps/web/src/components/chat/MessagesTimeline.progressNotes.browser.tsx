import "../../index.css";

import { EnvironmentId, type TurnId } from "@threadlines/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { useChatFindStore } from "../../chatFindStore";
import { updateSettings } from "../../hooks/useSettings";
import { nextFrames } from "../../lib/frameProbe.browser-harness";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import type { TimelineEntry } from "../../session-logic";
import { forgetThreadScroll } from "../../threadScrollMemory";
import type { ChatMessage } from "../../types";
import { MessagesTimeline } from "./MessagesTimeline";

const TURN_ID = "turn-active" as TurnId;
// A chat of its own per test: opened rows are remembered by thread.
let threadKey = "";
let threads = 0;
const queryClient = new QueryClient();

const at = (second: number) => new Date(Date.UTC(2026, 3, 13, 12, 0, second)).toISOString();

function message(id: string, role: "user" | "assistant", text: string, second: number) {
  const chatMessage: ChatMessage = {
    id: id as ChatMessage["id"],
    role,
    text,
    turnId: role === "assistant" ? TURN_ID : null,
    streaming: false,
    createdAt: at(second),
  };
  return { id, kind: "message" as const, createdAt: at(second), message: chatMessage };
}

function step(id: string, file: string, second: number): TimelineEntry {
  return {
    id,
    kind: "work",
    createdAt: at(second),
    entry: {
      id,
      createdAt: at(second),
      completedAt: at(second),
      label: "Read file",
      tone: "tool",
      itemType: "dynamic_tool_call",
      toolTitle: "Read file",
      detail: file,
      executionState: "completed",
      turnId: TURN_ID,
    },
  };
}

const FILLER = "Enough words to wrap onto a second line in a narrow list, so the chat scrolls. ";

/** Your message, then notes with two steps each. */
function turn(notes: number): TimelineEntry[] {
  const entries: TimelineEntry[] = [message("request", "user", FILLER.repeat(8), 1)];
  for (let index = 1; index <= notes; index += 1) {
    const second = index * 10;
    entries.push(
      message(`note-${index}`, "assistant", `Note number ${index}. ${FILLER.repeat(2)}`, second),
      step(`read-${index}-a`, `src/first-${index}.ts`, second + 1),
      step(`read-${index}-b`, `src/second-${index}.ts`, second + 2),
    );
  }
  return entries;
}

type TimelineProps = React.ComponentProps<typeof MessagesTimeline>;

function chat(entries: TimelineEntry[], overrides: Partial<TimelineProps> = {}) {
  return (
    <QueryClientProvider client={queryClient}>
      <div style={{ height: 420, width: 600 }}>
        <MessagesTimeline
          {...props}
          routeThreadKey={threadKey}
          timelineEntries={entries}
          {...overrides}
        />
      </div>
    </QueryClientProvider>
  );
}

const props = {
  isWorking: true,
  activeTurnInProgress: true,
  activeTurnId: TURN_ID,
  activeTurnStartedAt: at(1),
  listRef: createRef<LegendListRef | null>(),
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

const list = () => document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
const fromEnd = () => list().scrollHeight - list().clientHeight - list().scrollTop;
const note = (id: string) => document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
const top = (element: HTMLElement | null) => element?.getBoundingClientRect().top ?? Number.NaN;
const progress = () => document.querySelector<HTMLElement>("[data-progress-notes]");

/** The scroll position and content height unchanged for 300 ms. */
async function settle() {
  await vi.waitFor(
    async () => {
      const before = [list().scrollTop, list().scrollHeight];
      await new Promise((resolve) => setTimeout(resolve, 300));
      await nextFrames();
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

describe("progress notes", () => {
  beforeEach(() => {
    threadKey = `environment-local:progress-notes-${(threads += 1)}`;
  });
  afterEach(async () => {
    updateSettings({ foldProgressNotes: true });
    useChatFindStore.setState({ available: false, open: false, query: "" });
    forgetThreadScroll(threadKey);
    queryClient.clear();
    await resetTestPage();
  });

  it("folds a note as the next message lands, and nothing as the turn ends", async () => {
    const screen = await render(chat(turn(1)));
    await settle();
    expect(note("note-1")).not.toBeNull();
    expect(progress()).toBeNull();

    for (const count of [2, 3, 4]) {
      await screen.rerender(chat(turn(count)));
      await settle();
      expect(note(`note-${count - 1}`)).toBeNull();
      expect(note(`note-${count}`)).not.toBeNull();
      expect(fromEnd()).toBeLessThanOrEqual(1);
    }

    const answered = [...turn(4), message("answer", "assistant", FILLER.repeat(3), 60)];
    await screen.rerender(chat(answered));
    await settle();
    const answerTop = top(note("answer"));
    const progressTop = top(progress());
    await screen.rerender(chat(answered, { isWorking: false, activeTurnInProgress: false }));
    await settle();
    expect(Math.abs(top(note("answer")) - answerTop)).toBeLessThanOrEqual(12);
    expect(top(note("answer")) - answerTop).toBeCloseTo(top(progress()) - progressTop, 0);
  });

  it("folds nothing while the reader is scrolled up, and comes back to the same place", async () => {
    const memory = { scrollMemory: { threadKey, hasNews: false } };
    const screen = await render(chat(turn(2), memory));
    await settle();
    await scrollBy(-60);
    const readingAt = top(note("note-2"));
    expect(Number.isFinite(readingAt)).toBe(true);

    await screen.rerender(chat(turn(3), memory));
    await screen.rerender(chat(turn(4), memory));
    await settle();
    expect(Math.abs(top(note("note-2")) - readingAt)).toBeLessThanOrEqual(1);

    await screen.unmount();
    const again = await render(chat(turn(4), memory));
    await settle();
    expect(Math.abs(top(note("note-2")) - readingAt)).toBeLessThanOrEqual(1);

    // Back at the end nothing vanishes by itself; the next message folds them.
    await scrollBy(4_000);
    expect(fromEnd()).toBeLessThanOrEqual(1);
    expect(note("note-3")).not.toBeNull();
    await again.rerender(chat(turn(5), memory));
    await settle();
    expect(note("note-3")).toBeNull();
    expect(note("note-4")).toBeNull();
    expect(note("note-5")).not.toBeNull();
  });

  it("opens under the pointer, and stays open as the agent writes on", async () => {
    const screen = await render(chat(turn(4)));
    await settle();
    const before = top(progress());
    await userEvent.click(page.getByRole("button", { name: "Progress" }));
    await settle();
    expect(Math.abs(top(progress()) - before)).toBeLessThanOrEqual(1);
    expect(progress()!.getAttribute("aria-expanded")).toBe("true");
    expect(top(note("note-1"))).toBeGreaterThan(before);

    await screen.rerender(chat(turn(5)));
    await settle();
    expect(Math.abs(top(progress()) - before)).toBeLessThanOrEqual(1);
    expect(note("note-1")).not.toBeNull();

    await userEvent.click(page.getByRole("button", { name: "Progress" }));
    await settle();
    expect(note("note-1")).toBeNull();
  });

  it("leaves the text the reader selected alone", async () => {
    const screen = await render(chat(turn(2)));
    await settle();
    const selection = document.getSelection()!;
    selection.selectAllChildren(note("note-2")!.querySelector("p")!);
    await nextFrames(2);
    await screen.rerender(chat(turn(3)));
    await settle();
    expect(selection.toString()).toContain("Note number 2.");

    selection.removeAllRanges();
    await nextFrames(2);
    await screen.rerender(chat(turn(4)));
    await settle();
    expect(note("note-2")).toBeNull();
  });

  it("opens for a match from find in chat and from search", async () => {
    const answered = [...turn(3), message("answer", "assistant", FILLER, 60)];
    const done = { isWorking: false, activeTurnInProgress: false };
    const screen = await render(chat(answered, done));
    await settle();
    expect(note("note-2")).toBeNull();
    useChatFindStore.getState().setAvailable(true);
    useChatFindStore.getState().requestOpen();
    await userEvent.fill(page.getByTestId("chat-find-input"), "number 2.");
    await vi.waitFor(() => expect(note("note-2")).not.toBeNull(), { timeout: 5_000 });
    await expect.element(page.getByTestId("chat-find-tally")).toHaveTextContent("1 of 1");

    await userEvent.keyboard("{Escape}");
    await userEvent.click(page.getByRole("button", { name: "Progress" }));
    await settle();
    expect(note("note-2")).toBeNull();
    const searchTarget = { messageId: "note-2" as never, query: "number 2.", requestKey: "jump-1" };
    await screen.rerender(chat(answered, { ...done, searchTarget }));
    await vi.waitFor(() => expect(note("note-2")).not.toBeNull(), { timeout: 5_000 });
  });

  it("does not pull the reader back to a search result they have moved on from", async () => {
    const entries = [
      ...turn(4),
      message("request-2", "user", FILLER.repeat(30), 60),
      message("answer-2", "assistant", "The needle is here.", 61),
    ];
    const searchTarget = { messageId: "answer-2" as never, query: "needle", requestKey: "jump-1" };
    await render(chat(entries, { isWorking: false, activeTurnInProgress: false, searchTarget }));
    await settle();
    expect(top(note("answer-2"))).toBeLessThan(420);
    await scrollBy(-10_000);
    // High enough in the chat for its notes to open in view.
    await scrollBy(200);
    const before = top(progress());
    await userEvent.click(page.getByRole("button", { name: "Progress" }));
    await settle();
    expect(note("note-1")).not.toBeNull();
    expect(Math.abs(top(progress()) - before)).toBeLessThanOrEqual(1);
  });

  it("folds nothing while a step the reader opened is on screen", async () => {
    const oneStep = (notes: number) => turn(notes).filter((entry) => !entry.id.endsWith("-b"));
    const openStep = () =>
      document.querySelector<HTMLElement>('[data-activity-group] [aria-expanded="true"]');
    const screen = await render(chat(oneStep(2)));
    await settle();
    await userEvent.click(page.getByRole("button", { name: /second-2|first-2/ }));
    await settle();
    expect(openStep()).not.toBeNull();
    await screen.rerender(chat(oneStep(3)));
    await settle();
    expect(openStep()).not.toBeNull();
    expect(note("note-2")).not.toBeNull();

    await userEvent.click(openStep()!);
    await scrollBy(4_000);
    await screen.rerender(chat(oneStep(4)));
    await settle();
    expect(note("note-2")).toBeNull();
  });

  it("keeps every note in the chat with the setting off", async () => {
    updateSettings({ foldProgressNotes: false });
    await render(chat(turn(2)));
    await settle();
    expect(progress()).toBeNull();
    expect(note("note-1")).not.toBeNull();
    expect(note("note-2")).not.toBeNull();
  });
});
