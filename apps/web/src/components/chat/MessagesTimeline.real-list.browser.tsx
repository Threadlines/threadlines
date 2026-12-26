import { CommandId } from "@threadlines/contracts";
import { ScrollToBottomButton, SideBox } from "./SideBox";
import { useSideRise } from "./useSideRise";
import type { SideAnswerView } from "./sideAnswers";
import "../../index.css";

import {
  type ChildRequestId,
  EnvironmentId,
  type OrchestrationThreadActivity,
  SideTurnId,
  type ThreadId,
  ThreadParticipantId,
  type TurnId,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Component,
  createRef,
  type ReactElement,
  type ReactNode,
  useLayoutEffect,
  useState,
  type ComponentProps,
} from "react";
import { flushSync } from "react-dom";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { largestDrop, nextFrames, readAfterEachPaint } from "../../lib/frameProbe.browser-harness";
import { MessagesTimeline } from "./MessagesTimeline";
import { LIVE_REPRO_GZIP_BASE64 } from "./MessagesTimeline.live-repro.fixture";
import {
  deriveSubagentLiveEntries,
  deriveSubagentProgressState,
  deriveSubagentResultEntries,
  deriveThreadSubagentHistory,
  deriveTimelineEntries,
  deriveWorkLogEntries,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import type { ChatMessage, ProposedPlan } from "../../types";
import { useChatFindStore } from "../../chatFindStore";
import { updateSettings } from "../../hooks/useSettings";
import { forgetThreadScroll, readThreadScroll } from "../../threadScrollMemory";
import { CHAT_FIND_CURRENT_HIGHLIGHT, CHAT_FIND_MATCH_HIGHLIGHT } from "./chatFind/chatFindDom";
import { TIMELINE_ENTRANCE_ANIMATION_ID } from "./timelineEntrance";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const ACTIVE_TURN_ID = "turn-active" as TurnId;
const queryClient = new QueryClient();

function TimelineQueryProvider({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

function renderTimeline(ui: ReactElement) {
  return render(ui, { wrapper: TimelineQueryProvider });
}

function dispatchTouch(
  target: HTMLElement,
  type: "touchstart" | "touchmove" | "touchend",
  clientY: number,
) {
  const touch = new Touch({ identifier: 1, target, clientY, clientX: 0 });
  target.dispatchEvent(
    new TouchEvent(type, {
      bubbles: true,
      cancelable: true,
      touches: type === "touchend" ? [] : [touch],
      changedTouches: [touch],
    }),
  );
}

/** Hands a render crash to the test, where an app's error page would show it. */
class CrashCatcher extends Component<{ onCrash: (error: unknown) => void; children: ReactNode }> {
  override state = { crashed: false };
  static getDerivedStateFromError() {
    return { crashed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.onCrash(error);
  }
  override render() {
    return this.state.crashed ? null : this.props.children;
  }
}

/**
 * Waits for the list to finish its first layout: its scroll position and
 * content height unchanged for 300 ms. A fixed pause can end before a busy CI
 * runner has finished it, and a test that scrolls or measures then races the
 * list's own catch-up.
 */
async function waitForListToSettle(list: HTMLElement) {
  await vi.waitFor(
    async () => {
      const before = [list.scrollTop, list.scrollHeight];
      await new Promise((resolve) => setTimeout(resolve, 300));
      await nextFrames();
      expect([list.scrollTop, list.scrollHeight]).toEqual(before);
    },
    { timeout: 10_000 },
  );
}

/**
 * Waits until the list has stopped adding and removing elements for 600 ms.
 * Rows it builds again after a scroll replace the text a test is about to
 * select, and a selection made in the old text is gone before the actions
 * open.
 */
async function waitForRowsToSettle(list: HTMLElement) {
  let lastChange = performance.now();
  const observer = new MutationObserver(() => {
    lastChange = performance.now();
  });
  observer.observe(list, { childList: true, subtree: true });
  try {
    await vi.waitFor(() => expect(performance.now() - lastChange).toBeGreaterThanOrEqual(600), {
      timeout: 10_000,
      interval: 50,
    });
  } finally {
    observer.disconnect();
  }
}

function assistantBodyTop(messageId: string): number {
  return (
    document
      .querySelector(`[data-message-id="${messageId}"] [data-assistant-message-body="true"]`)
      ?.getBoundingClientRect().top ?? Number.NaN
  );
}

function buildProps() {
  return {
    isWorking: true,
    activeTurnInProgress: true,
    activeTurnId: ACTIVE_TURN_ID,
    activeTurnStartedAt: "2026-04-13T12:00:05.000Z",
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

async function loadAffectedThreadFixture(): Promise<{
  activeTurnId: TurnId;
  activeTurnStartedAt: string;
  cutoff: string;
  activities: OrchestrationThreadActivity[];
  messages: ChatMessage[];
}> {
  const bytes = Uint8Array.from(atob(LIVE_REPRO_GZIP_BASE64), (character) =>
    character.charCodeAt(0),
  );
  const decompressed = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return JSON.parse(await new Response(decompressed).text());
}

function deriveAffectedThreadRenderState(
  fixture: Awaited<ReturnType<typeof loadAffectedThreadFixture>>,
  cutoffMs: number,
) {
  const activities = fixture.activities.filter(
    (activity) => Date.parse(activity.createdAt) <= cutoffMs,
  );
  const messages = fixture.messages.filter((message) => Date.parse(message.createdAt) <= cutoffMs);
  const workEntries = deriveWorkLogEntries(activities, fixture.activeTurnId);
  const subagentResults = deriveSubagentResultEntries(activities);
  const subagentLiveEntries = deriveSubagentLiveEntries(activities);
  const progress = deriveSubagentProgressState({
    activities,
    latestTurnId: fixture.activeTurnId,
    latestTurnSettled: false,
  });
  return {
    timelineEntries: deriveTimelineEntries(
      messages,
      [],
      workEntries,
      subagentResults,
      [],
      subagentLiveEntries,
    ),
    turnAgents: {
      subagents: progress?.items ?? [],
      history: deriveThreadSubagentHistory(activities),
    },
  };
}

describe("MessagesTimeline with the real virtual list", () => {
  afterEach(async () => {
    queryClient.clear();
    await resetTestPage();
  });

  it("does not move streamed text back down as the response grows", async () => {
    const props = buildProps();
    const sentence =
      "This is a plain streamed sentence with enough words to wrap onto another line. ";
    const message: ChatMessage = {
      id: "streaming-response" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(20),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            {
              id: message.id,
              kind: "message",
              createdAt: message.createdAt,
              message: { ...message, text },
            },
          ]}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(message.text));
    let stopReading = () => {};
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);
      const body = document.querySelector<HTMLElement>('[data-assistant-message-body="true"]')!;
      expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
      const positions: number[] = [];
      stopReading = readAfterEachPaint(() => positions.push(body.getBoundingClientRect().top));
      for (let length = 15; length <= 900; length += 15) {
        await screen.rerender(renderList(message.text + sentence.repeat(12).slice(0, length)));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      stopReading();
      expect(
        largestDrop(positions),
        "new lines must not make earlier text bounce down",
      ).toBeLessThanOrEqual(1);
      expect(positions.at(-1)).toBeLessThan(positions[0]! - 100);
      expect(list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);

      // A sideways trackpad swipe can carry a small vertical delta. The
      // reader is still at the bottom and should keep seeing new lines.
      const height = list.scrollHeight;
      list.dispatchEvent(new WheelEvent("wheel", { deltaX: -40, deltaY: -8, bubbles: true }));
      list.scrollTop -= 8;
      await nextFrames(3);
      await screen.rerender(renderList(message.text + sentence.repeat(16)));
      await vi.waitFor(() => {
        expect(list.scrollHeight).toBeGreaterThan(height + 40);
        expect(list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
      });

      // Reading above the tail must still hold the reader's position as the
      // response grows, instead of pulling them back into bottom-follow mode.
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -150, bubbles: true }));
      list.scrollTop -= 150;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const readingTop = body.getBoundingClientRect().top;
      await screen.rerender(renderList(message.text + sentence.repeat(20)));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(Math.abs(body.getBoundingClientRect().top - readingTop)).toBeLessThanOrEqual(1);
    } finally {
      stopReading();
      await screen.unmount();
    }
  });

  // The expanded browser hides the chat with `display: none` and leaves it
  // mounted, so every row reads 0x0 while the agent keeps writing behind it. A
  // thread this long used to run out of React's nested updates.
  it("keeps a long thread working behind the expanded browser", async () => {
    // One turn wrote all of it: with its notes folded there is no long list.
    updateSettings({ foldProgressNotes: false });
    const props = buildProps();
    const sentence = "A reply long enough to wrap onto another line of the chat, and then some. ";
    const entries = (count: number): TimelineEntry[] =>
      Array.from({ length: count }, (_, index) => {
        const id = `reply-${index}` as ChatMessage["id"];
        return {
          id,
          kind: "message",
          createdAt: props.activeTurnStartedAt,
          message: {
            id,
            role: "assistant",
            turnId: ACTIVE_TURN_ID,
            text: sentence.repeat(1 + (index % 4)),
            streaming: false,
            createdAt: props.activeTurnStartedAt,
          },
        };
      });
    const crashes: unknown[] = [];
    const renderList = (hidden: boolean, count: number, working: boolean) => (
      <CrashCatcher onCrash={(error) => crashes.push(error)}>
        <div style={{ height: 600, width: 600, display: hidden ? "none" : "block" }}>
          <MessagesTimeline
            {...props}
            isWorking={working}
            activeTurnInProgress={working}
            timelineEntries={entries(count)}
          />
        </div>
      </CrashCatcher>
    );
    const drawnRows = () => document.querySelectorAll("[data-message-id]").length;
    const screen = await renderTimeline(renderList(false, 1500, true));
    try {
      await waitForListToSettle(
        document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!,
      );

      await screen.rerender(renderList(true, 1500, true));
      await nextFrames();
      await screen.rerender(renderList(true, 1501, true));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(crashes).toEqual([]);
      expect(drawnRows(), "a hidden list must not draw the whole thread").toBeLessThan(100);

      // The turn ending rebuilds the list, still hidden.
      await screen.rerender(renderList(true, 1501, false));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(crashes).toEqual([]);

      await screen.rerender(renderList(false, 1501, false));
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);
      expect(crashes).toEqual([]);
      expect(list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
      const box = list.getBoundingClientRect();
      const rowsInView = [...document.querySelectorAll("[data-message-id]")]
        .map((row) => row.getBoundingClientRect())
        .filter((row) => row.bottom > box.top && row.top < box.bottom)
        .toSorted((a, b) => a.top - b.top);
      expect(rowsInView.length).toBeGreaterThan(1);
      rowsInView.slice(1).forEach((row, index) => {
        expect(row.top).toBeGreaterThanOrEqual(rowsInView[index]!.bottom - 1);
      });
    } finally {
      await screen.unmount();
      updateSettings({ foldProgressNotes: true });
    }
  });

  // A phone scroll starts while the list follows the stream: a scroll to the
  // end is still in flight, and the working row is the only row starting on
  // screen under the tall response. New lines must not move the text under a
  // finger, whether it rests or drags.
  it("leaves a touch drag where the finger put it while the response streams", async () => {
    const props = buildProps();
    const sentence =
      "This is a plain streamed sentence with enough words to wrap onto another line. ";
    const message: ChatMessage = {
      id: "streaming-response" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(20),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            {
              id: message.id,
              kind: "message",
              createdAt: message.createdAt,
              message: { ...message, text },
            },
          ]}
        />
      </div>
    );
    let text = message.text;
    const screen = await renderTimeline(renderList(text));
    const streamChunk = async () => {
      text += sentence;
      await screen.rerender(renderList(text));
      await nextFrames(2);
    };
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);
      const readBodyTop = () =>
        document
          .querySelector<HTMLElement>('[data-assistant-message-body="true"]')!
          .getBoundingClientRect().top;
      await streamChunk();
      await vi.waitFor(
        () => expect(list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1),
        { timeout: 1_500 },
      );

      const drift: number[] = [];
      dispatchTouch(list, "touchstart", 200);
      const restingTop = readBodyTop();
      await streamChunk();
      drift.push(Math.abs(readBodyTop() - restingTop));

      dispatchTouch(list, "touchmove", 220);
      list.scrollTop -= 20;
      await nextFrames();
      const heldTop = readBodyTop();
      for (let chunk = 0; chunk < 6; chunk++) {
        await streamChunk();
        drift.push(Math.abs(readBodyTop() - heldTop));
      }
      dispatchTouch(list, "touchend", 220);

      expect(
        Math.max(...drift),
        `streamed lines must not move the text under the finger (${drift.join(", ")})`,
      ).toBeLessThanOrEqual(1);
    } finally {
      await screen.unmount();
    }
  });

  // The list holds still for a touch until it comes to rest, so a stream that
  // keeps growing meanwhile leaves the view short of the new bottom. A swipe
  // that ended at the bottom still means "follow", even when the list reports
  // that scroll only after more lines landed.
  it("follows the stream again after a swipe ends at the bottom", async () => {
    const props = buildProps();
    const sentence =
      "This is a plain streamed sentence with enough words to wrap onto another line. ";
    const message: ChatMessage = {
      id: "streaming-response" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(20),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            {
              id: message.id,
              kind: "message",
              createdAt: message.createdAt,
              message: { ...message, text },
            },
          ]}
        />
      </div>
    );
    let text = message.text;
    const screen = await renderTimeline(renderList(text));
    // Four lines at a time, past the list's at-end tolerance.
    const streamLines = async () => {
      text += sentence.repeat(4);
      await screen.rerender(renderList(text));
      await nextFrames(2);
    };
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);
      const distanceFromEnd = () => list.scrollHeight - list.clientHeight - list.scrollTop;
      // The list follows the stream once it has measured the new lines, which
      // a busy runner takes more than two frames to do. Wait for it, as below.
      const atBottom = () => expect(distanceFromEnd()).toBeLessThanOrEqual(1);
      await streamLines();
      await vi.waitFor(atBottom, { timeout: 1_500 });

      dispatchTouch(list, "touchstart", 200);
      dispatchTouch(list, "touchmove", 260);
      list.scrollTop -= 60;
      await nextFrames(2);
      // More lines land while the finger rests. Then the finger brings the
      // list back to where the bottom was, which the list reports measured
      // after those lines, and lifts.
      const bottomBeforeLines = list.scrollHeight - list.clientHeight;
      await streamLines();
      list.scrollTop = bottomBeforeLines;
      await nextFrames(2);
      dispatchTouch(list, "touchend", 260);
      // A browser ends every drag with a scrollend after the lift, glide or not.
      list.dispatchEvent(new Event("scrollend"));

      // Once the list rests, it catches up and follows again. Wait for that
      // instead of timing the rest, which a slow machine reaches later.
      await vi.waitFor(atBottom, { timeout: 1_500 });
      await streamLines();
      await vi.waitFor(atBottom, { timeout: 1_500 });
    } finally {
      await screen.unmount();
    }
  });

  // A selection dragged just past the list's top scrolls it a few pixels at a
  // time, a scroll none of the list's own listeners hear. A mouse button holds
  // the list as a finger does: new lines must not pull it back down, letting
  // go where the drag left it stays there, and a press that never moved
  // follows again once the button comes up.
  it("lets a selection drag scroll up while the response streams", async () => {
    const props = buildProps();
    const sentence =
      "This is a plain streamed sentence with enough words to wrap onto another line. ";
    const message: ChatMessage = {
      id: "streaming-response" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(20),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            {
              id: message.id,
              kind: "message",
              createdAt: message.createdAt,
              message: { ...message, text },
            },
          ]}
        />
      </div>
    );
    let text = message.text;
    const screen = await renderTimeline(renderList(text));
    const streamChunk = async () => {
      text += sentence;
      await screen.rerender(renderList(text));
      await nextFrames(2);
    };
    const pointer = (type: "pointerdown" | "pointerup", target: EventTarget) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          button: 0,
          pointerId: 1,
          pointerType: "mouse",
          clientX: 100,
          clientY: 200,
        }),
      );
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);
      const body = document.querySelector<HTMLElement>('[data-assistant-message-body="true"]')!;
      const distanceFromEnd = () => list.scrollHeight - list.clientHeight - list.scrollTop;
      await streamChunk();
      await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1), {
        timeout: 1_500,
      });

      pointer("pointerdown", body);
      const restingTop = body.getBoundingClientRect().top;
      await streamChunk();
      await streamChunk();
      expect(Math.abs(body.getBoundingClientRect().top - restingTop)).toBeLessThanOrEqual(1);
      pointer("pointerup", window);
      await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1), {
        timeout: 1_500,
      });

      // The press takes focus from the composer, as a real one does.
      const composer = document.createElement("textarea");
      document.body.append(composer);
      composer.focus();
      pointer("pointerdown", body);
      composer.blur();
      const pressedTop = list.scrollTop;
      for (let step = 0; step < 12; step++) {
        list.scrollTop -= 3;
        await streamChunk();
      }
      expect(list.scrollTop).toBeLessThanOrEqual(pressedTop - 30);
      pointer("pointerup", document.body);
      const releasedTop = list.scrollTop;
      await streamChunk();
      await streamChunk();
      expect(Math.abs(list.scrollTop - releasedTop)).toBeLessThanOrEqual(1);

      // Back at the bottom once the scroll lock has run out, it follows again.
      await new Promise((resolve) => setTimeout(resolve, 500));
      list.scrollTop = list.scrollHeight;
      await nextFrames(2);
      await streamChunk();
      await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1), {
        timeout: 1_500,
      });

      // A quick drag can leave the bottom in one scroll and let go before the
      // list hears another. It stays where it was let go.
      pointer("pointerdown", body);
      list.scrollTop -= 60;
      await nextFrames(2);
      pointer("pointerup", window);
      const quickTop = list.scrollTop;
      await streamChunk();
      await streamChunk();
      expect(Math.abs(list.scrollTop - quickTop)).toBeLessThanOrEqual(1);
    } finally {
      await screen.unmount();
    }
  });

  it("catches up and follows when a hold that began up the thread ends at the bottom", async () => {
    const props = buildProps();
    const sentence =
      "This is a plain streamed sentence with enough words to wrap onto another line. ";
    const message: ChatMessage = {
      id: "streaming-response" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(20),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            {
              id: message.id,
              kind: "message",
              createdAt: message.createdAt,
              message: { ...message, text },
            },
          ]}
        />
      </div>
    );
    let text = message.text;
    const screen = await renderTimeline(renderList(text));
    const streamChunk = async () => {
      text += sentence;
      await screen.rerender(renderList(text));
      await nextFrames(2);
    };
    const pointer = (type: "pointerdown" | "pointerup", target: EventTarget) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          button: 0,
          pointerId: 1,
          pointerType: "mouse",
          clientX: 100,
          clientY: 200,
        }),
      );
    try {
      const body = document.querySelector<HTMLElement>('[data-assistant-message-body="true"]')!;
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      const distanceFromEnd = () => list.scrollHeight - list.clientHeight - list.scrollTop;
      await waitForListToSettle(list);

      // Reading up the thread: following stops.
      const scrolled: number[] = [];
      list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -150 }));
      list.scrollTop -= 150;
      scrolled.push(Math.round(distanceFromEnd()));
      await new Promise((resolve) => setTimeout(resolve, 600));
      scrolled.push(Math.round(distanceFromEnd()));
      await streamChunk();
      expect(
        distanceFromEnd(),
        `distance from the end after the scroll, the pause and the chunk: ${[...scrolled, Math.round(distanceFromEnd())].join(", ")}`,
      ).toBeGreaterThan(100);

      // A selection drag carries the list to the bottom, and more streams in
      // while the button is still down.
      pointer("pointerdown", body);
      list.scrollTop = list.scrollHeight;
      await nextFrames(2);
      await streamChunk();
      await streamChunk();
      expect(distanceFromEnd()).toBeGreaterThan(20);

      pointer("pointerup", window);
      await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1), {
        timeout: 1_500,
      });
      await streamChunk();
      await streamChunk();
      expect(distanceFromEnd()).toBeLessThanOrEqual(1);
    } finally {
      await screen.unmount();
    }
  });

  // A row that just landed first takes the list's guess of its height, then
  // the list shrinks to the height the row really draws. Desktop browsers
  // settle that before painting, but a phone's scroll can be caught past the
  // new bottom and snap back. The rows a live turn adds must not make the list
  // take back height it just gave them.
  it("never takes back height from the rows a live turn adds", async () => {
    const props = buildProps();
    const createdAt = (second: number) =>
      `2026-04-13T12:00:${String(second).padStart(2, "0")}.000Z`;
    const history: TimelineEntry[] = Array.from({ length: 8 }, (_, index) => {
      const message: ChatMessage = {
        id: `message-history-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Earlier message ${index + 1}, with enough text that the thread scrolls.`,
        streaming: false,
        createdAt: `2026-04-13T11:59:${String(index).padStart(2, "0")}.000Z`,
      };
      return { id: message.id, kind: "message", createdAt: message.createdAt, message };
    });
    const step = (id: string, second: number, running: boolean): TimelineEntry => {
      const entry: WorkLogEntry = {
        id,
        createdAt: createdAt(second),
        ...(running ? {} : { completedAt: createdAt(second + 1) }),
        label: "Read file",
        detail: `apps/web/src/${id}.ts`,
        tone: "tool",
        executionState: running ? "running" : "completed",
        activityKind: running ? "tool.started" : "tool.completed",
        turnId: ACTIVE_TURN_ID,
      };
      return { id, kind: "work", createdAt: entry.createdAt, entry };
    };
    const reply: ChatMessage = {
      id: "reply" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: "",
      streaming: true,
      createdAt: createdAt(12),
    };
    const replyEntry: TimelineEntry = {
      id: reply.id,
      kind: "message",
      createdAt: reply.createdAt,
      message: reply,
    };
    const stages: TimelineEntry[][] = [
      [step("step-1", 10, true)],
      [step("step-1", 10, false), replyEntry],
      [step("step-1", 10, false), replyEntry, step("step-2", 14, false)],
    ];
    const renderList = (live: TimelineEntry[]) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline {...props} timelineEntries={[...history, ...live]} />
      </div>
    );
    const screen = await renderTimeline(renderList([]));
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The list writes its content height on one element, and every write
      // lands here, including ones undone before paint.
      const content = document.querySelector(".legend-list-content-container")!;
      const heightIn = (style: string | null) =>
        Number(/(?:^|;)\s*height:\s*([\d.]+)px/.exec(style ?? "")?.[1] ?? Number.NaN);
      const drops: string[] = [];
      const collect = (records: MutationRecord[]) => {
        for (const record of records) {
          const target = record.target as Element;
          if (target.parentElement !== content) continue;
          const before = heightIn(record.oldValue);
          const after = heightIn(target.getAttribute("style"));
          if (after < before - 1) drops.push(`${before} -> ${after}`);
        }
      };
      const observer = new MutationObserver(collect);
      observer.observe(content, {
        attributes: true,
        attributeFilter: ["style"],
        attributeOldValue: true,
        subtree: true,
      });
      try {
        for (const live of stages) {
          await screen.rerender(renderList(live));
          await nextFrames();
        }
      } finally {
        collect(observer.takeRecords());
        observer.disconnect();
      }
      expect(drops, "rows must land at the height they draw").toEqual([]);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the affected ongoing-thread snapshot at the bottom of the list", async () => {
    const fixture = await loadAffectedThreadFixture();
    const startedAtMs = Date.parse(fixture.activeTurnStartedAt);
    const initialState = deriveAffectedThreadRenderState(fixture, startedAtMs);
    const props = buildProps();
    const onOpenAgentsPanel = vi.fn();
    const renderList = (state: ReturnType<typeof deriveAffectedThreadRenderState>) => (
      <div style={{ height: 710, width: 900 }}>
        <MessagesTimeline
          {...props}
          activeTurnId={fixture.activeTurnId}
          activeTurnStartedAt={fixture.activeTurnStartedAt}
          timelineEntries={state.timelineEntries}
          turnAgents={state.turnAgents}
          onOpenAgentsPanel={onOpenAgentsPanel}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(initialState));

    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]');
      expect(list).not.toBeNull();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-turn-working-anchor="true"]')).not.toBeNull();
      });
      const expectWorkingAnchorAtBottom = (label: string) => {
        const workingAnchor = document.querySelector<HTMLElement>(
          '[data-turn-working-anchor="true"]',
        );
        const currentList = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]');
        expect(workingAnchor, label).not.toBeNull();
        expect(currentList, label).not.toBeNull();
        const listRect = currentList!.getBoundingClientRect();
        const anchorRect = workingAnchor!.getBoundingClientRect();
        expect(anchorRect.bottom, label).toBeGreaterThan(listRect.top);
        expect(anchorRect.top, label).toBeLessThan(listRect.bottom);
        expect(listRect.bottom - anchorRect.bottom, label).toBeLessThan(48);
      };
      // The list's first scroll to the end can land a frame after the anchor
      // mounts, so this waits for it the way each replay tick below does.
      await vi.waitFor(() => {
        expectWorkingAnchorAtBottom("initial snapshot");
      });
      const finalCutoffMs = Date.parse(fixture.cutoff);
      const replayTicks = Array.from(
        new Set(
          fixture.activities
            .map((activity) => Date.parse(activity.createdAt))
            .filter((at) => at > startedAtMs && at <= finalCutoffMs)
            .map((at) => Math.floor(at / 100) * 100),
        ),
      ).sort((left, right) => left - right);
      for (const cutoffMs of replayTicks) {
        await screen.rerender(renderList(deriveAffectedThreadRenderState(fixture, cutoffMs)));
        await vi.waitFor(() => {
          expectWorkingAnchorAtBottom(new Date(cutoffMs).toISOString());
        });
      }
      await new Promise((resolve) => window.setTimeout(resolve, 150));
      expectWorkingAnchorAtBottom("settled replay");
    } finally {
      await screen.unmount();
    }
  });

  it.each(["queued", "initial"])(
    "keeps the selection in place during end scrolling (%s)",
    async (mode) => {
      const ref = createRef<LegendListRef>();
      const renderList = (height: number) => (
        <div style={{ height: 400, width: 600 }}>
          <LegendList
            ref={ref}
            data={[
              { id: "text", height },
              { id: "tail", height: 40 },
            ]}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => <div style={{ height: item.height }}>{item.id}</div>}
            estimatedItemSize={200}
            initialScrollAtEnd={mode === "initial"}
            maintainScrollAtEnd={mode === "initial" && { animated: false }}
            maintainVisibleContentPosition={false}
            style={{ height: "100%" }}
          />
        </div>
      );
      const screen = await renderTimeline(renderList(600));
      try {
        const list = ref.current!.getScrollableNode() as HTMLElement;
        await waitForListToSettle(list);
        const start = list.scrollTop;
        expect(start).toBe(mode === "initial" ? 240 : 0);
        const scrolling =
          mode === "queued" ? ref.current!.scrollToEnd({ animated: false }) : undefined;
        list.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
        );
        await scrolling;
        await screen.rerender(renderList(800));
        await nextFrames(4);
        expect(list.scrollTop).toBe(start);
      } finally {
        window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "mouse" }));
        await screen.unmount();
      }
    },
  );

  function endFollowingList(ref: React.RefObject<LegendListRef | null>, height: number) {
    return (
      <div style={{ height: 400, width: 600 }}>
        <LegendList
          ref={ref}
          data={[height]}
          keyExtractor={() => "response"}
          renderItem={({ item }) => (
            <div data-response style={{ height: item }}>
              Text
            </div>
          )}
          estimatedItemSize={600}
          initialScrollAtEnd
          maintainScrollAtEnd={{ animated: false }}
          maintainVisibleContentPosition
          style={{ height: "100%" }}
        />
      </div>
    );
  }

  it.each(["touch", "momentum", "mouse"])(
    "keeps the visible text still when the last row grows during %s",
    async (gesture) => {
      const ref = createRef<LegendListRef>();
      const screen = await renderTimeline(endFollowingList(ref, 600));
      try {
        const list = ref.current!.getScrollableNode() as HTMLElement;
        await waitForListToSettle(list);
        expect(list.scrollTop).toBe(200);
        const textTop = () => list.querySelector("[data-response]")!.getBoundingClientRect().top;
        const start = textTop();
        if (gesture === "mouse") {
          list.dispatchEvent(
            new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
          );
        } else {
          dispatchTouch(list, "touchstart", 200);
          if (gesture === "momentum") dispatchTouch(list, "touchend", 200);
        }
        await screen.rerender(endFollowingList(ref, 680));
        await nextFrames(3);
        expect(textTop()).toBe(start);
        if (gesture === "touch") dispatchTouch(list, "touchend", 200);
        if (gesture === "mouse") window.dispatchEvent(new PointerEvent("pointerup"));
        await waitForListToSettle(list);
        expect(list.scrollTop).toBe(200);
      } finally {
        await screen.unmount();
      }
    },
  );

  it.each(["pointerup", "pointercancel", "contextmenu", "blur"])(
    "releases a selection outside the list on %s",
    async (event) => {
      const ref = createRef<LegendListRef>();
      const screen = await renderTimeline(endFollowingList(ref, 600));
      try {
        const list = ref.current!.getScrollableNode() as HTMLElement;
        await waitForListToSettle(list);
        list.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse" }));
        window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 2 }));
        await screen.rerender(endFollowingList(ref, 610));
        await nextFrames(3);
        expect(list.scrollTop).toBe(200);
        window.dispatchEvent(new PointerEvent(event, { pointerId: 1 }));
        await screen.rerender(endFollowingList(ref, 650));
        await vi.waitFor(() => expect(list.scrollTop).toBe(250));
      } finally {
        await screen.unmount();
      }
    },
  );

  it("does not resume end following under a resting finger", async () => {
    const ref = createRef<LegendListRef>();
    const screen = await renderTimeline(endFollowingList(ref, 600));
    try {
      const list = ref.current!.getScrollableNode() as HTMLElement;
      await waitForListToSettle(list);
      expect(ref.current!.getState().isFollowingEnd).toBe(true);
      ref.current!.cancelScroll();
      expect(ref.current!.getState().isFollowingEnd).toBe(false);
      const following = vi.fn();
      const unsubscribe = ref.current!.getState().listen("isFollowingEnd", following);
      dispatchTouch(list, "touchstart", 200);
      // cancelScroll checks whether to resume after 500 ms.
      await new Promise((resolve) => setTimeout(resolve, 600));
      unsubscribe();
      expect(following).not.toHaveBeenCalledWith(true);
      expect(ref.current!.getState().isFollowingEnd).toBe(false);
      dispatchTouch(list, "touchend", 200);
    } finally {
      await screen.unmount();
    }
  });

  // LegendList adds a spacer for one frame when a scroll adjustment needs
  // more room than the content has yet. A leftover spacer leaves a blank tail.
  it("removes the temporary end spacer after fractional row growth", async () => {
    // Exercise the library's anchored mode directly: the chat now disables
    // this mode while following streaming text at the bottom.
    const renderList = (height: number) => (
      <div style={{ height: 400, width: 600 }}>
        <LegendList
          data={[
            { id: "response", height },
            { id: "tail", height: 40 },
          ]}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <div style={{ height: item.height }}>{item.id}</div>}
          estimatedItemSize={200}
          initialScrollAtEnd
          maintainScrollAtEnd={{ animated: false }}
          maintainVisibleContentPosition
          style={{ height: "100%" }}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(600));
    const spacers = new Set<HTMLElement>();
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        for (const node of change.addedNodes) {
          if (node instanceof HTMLElement && node.getAttribute("aria-hidden") === "true") {
            spacers.add(node);
          }
        }
      }
    });

    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const content = document.querySelector<HTMLElement>(".legend-list-content-container");
      expect(content).not.toBeNull();
      observer.observe(content!, { childList: true });

      for (let step = 1; step <= 6; step++) {
        await screen.rerender(renderList(600 + step * 23.46875));
        await nextFrames();
      }

      expect(spacers.size).toBeGreaterThan(0);
      await vi.waitFor(() => {
        for (const spacer of spacers) expect(spacer.isConnected).toBe(false);
        expect(getComputedStyle(content!).paddingBottom).toBe("0px");
      });
    } finally {
      observer.disconnect();
      await screen.unmount();
    }
  });

  // A row can change size and change back before the browser draws, as an
  // agent page did while its pictures loaded. If the list measures the row in
  // a commit between the two, its resize observer later finds the size it last
  // reported and stays quiet, and the row below sat over the row's bottom
  // until the thread was opened again. patches/@legendapp__list re-arms the
  // observer whenever a commit records a new size.
  it("keeps the next row clear of a row that shrank and grew back before the frame", async () => {
    const controls = { resizePage: (_height: number) => {}, changeData: () => {} };
    function Row({ item }: { item: { id: string; height: number; version: number } }) {
      const [height, setHeight] = useState(item.height);
      useLayoutEffect(() => {
        if (item.id === "page") controls.resizePage = setHeight;
      });
      return (
        <div data-row={item.id} style={{ height }}>
          {item.id}
        </div>
      );
    }
    function List() {
      const [version, setVersion] = useState(1);
      useLayoutEffect(() => {
        controls.changeData = () => setVersion((value) => value + 1);
      });
      return (
        <div style={{ height: 400, width: 600 }}>
          <LegendList
            data={[
              { id: "page", height: 600, version },
              { id: "reply", height: 100, version: 1 },
            ]}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => <Row item={item} />}
            estimatedItemSize={200}
            initialScrollAtEnd
            maintainScrollAtEnd={{ animated: false }}
            maintainVisibleContentPosition
            style={{ height: "100%" }}
          />
        </div>
      );
    }
    const gapBelowPage = () =>
      document.querySelector('[data-row="reply"]')!.getBoundingClientRect().top -
      document.querySelector('[data-row="page"]')!.getBoundingClientRect().bottom;
    const screen = await renderTimeline(<List />);
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(gapBelowPage()).toBe(0);

      // One task, no frame between: the list lays out the page's row while it
      // is short, then the row grows back on its own.
      flushSync(() => {
        controls.resizePage(500);
        controls.changeData();
      });
      flushSync(() => controls.resizePage(600));
      await nextFrames(3);
      expect(gapBelowPage()).toBe(0);
    } finally {
      await screen.unmount();
    }
  });

  // In a room, another agent can answer above the one working at the bottom.
  // Both write at once, and the answer's steps land above its text. While the
  // list follows the bottom, nothing that grows above the tail may push the
  // text below it down, even for a frame.
  it("keeps both agents' text from bouncing while they write at once", async () => {
    const props = buildProps();
    const astraId = ThreadParticipantId.make("agent-astra");
    const agent = (name: string) => ({
      name,
      modelName: name,
      role: null,
      left: false,
      guest: false,
      reasoning: "High",
      entry: undefined,
    });
    const roomAgents = new Map([
      ["primary", agent("Opus 5.5")],
      ["agent-astra", agent("GPT-6 Astra")],
    ]);
    const at = (second: number) => `2026-04-13T12:00:${String(second).padStart(2, "0")}.000Z`;
    const sentence =
      "This is a plain streamed sentence with enough words to wrap onto another line. ";
    const history: TimelineEntry[] = Array.from({ length: 6 }, (_, index) => {
      const message: ChatMessage = {
        id: `message-history-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Earlier message ${index + 1}, with enough text that the thread scrolls.`,
        streaming: false,
        createdAt: `2026-04-13T11:59:${String(index).padStart(2, "0")}.000Z`,
      };
      return { id: message.id, kind: "message", createdAt: message.createdAt, message };
    });
    const readStep = (id: string, second: number): WorkLogEntry => ({
      id,
      createdAt: at(second),
      completedAt: at(second + 1),
      label: "Read file",
      detail: `apps/web/src/${id}.ts`,
      tone: "tool",
      executionState: "completed",
      activityKind: "tool.completed",
    });
    const workingStep = (id: string, second: number): TimelineEntry => {
      const entry = { ...readStep(id, second), turnId: ACTIVE_TURN_ID };
      return { id, kind: "work", createdAt: entry.createdAt, entry };
    };
    const sideTurnId = SideTurnId.make("side-ask");
    const question: ChatMessage = {
      id: "side-question" as ChatMessage["id"],
      role: "user",
      text: "Does the lock get released on every path?",
      participantId: astraId,
      sideTurnId,
      fromAgent: { participantId: null },
      requestKind: "ask",
      streaming: false,
      createdAt: at(7),
    };
    const answer: ChatMessage = {
      id: "side-answer" as ChatMessage["id"],
      role: "assistant",
      text: sentence,
      participantId: astraId,
      sideTurnId,
      streaming: true,
      createdAt: at(8),
    };
    const reply: ChatMessage = {
      id: "working-reply" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(4),
      streaming: true,
      createdAt: at(12),
    };
    const renderList = (live: {
      reply: string;
      answer: string;
      steps: ReadonlyArray<WorkLogEntry>;
    }) => (
      <div style={{ height: 500, width: 700 }}>
        <MessagesTimeline
          {...props}
          roomAgents={roomAgents}
          sideAnswers={[
            {
              sideTurnId,
              participantId: astraId,
              kind: "ask",
              askedBy: { participantId: null },
              question,
              answer: { ...answer, text: live.answer },
              steps: live.steps,
              state: "answering",
              error: null,
            },
          ]}
          timelineEntries={[
            ...history,
            workingStep("asked-step", 6),
            workingStep("later-step", 10),
            {
              id: reply.id,
              kind: "message",
              createdAt: reply.createdAt,
              message: { ...reply, text: live.reply },
            },
          ]}
        />
      </div>
    );
    const live = { reply: reply.text, answer: answer.text, steps: [] as WorkLogEntry[] };
    const screen = await renderTimeline(renderList(live));
    const tops = { answer: [] as number[], reply: [] as number[] };
    let stopReading = () => {};
    try {
      // An agent's side question starts folded. Open it to watch the answer.
      const toggle = await vi.waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>(
          '[data-timeline-row-id="review-arrival:side-ask"] [data-side-summary] button',
        );
        expect(button?.getAttribute("aria-expanded")).toBe("false");
        return button!;
      });
      toggle.click();
      await vi.waitFor(() =>
        expect(document.querySelector(`[data-message-id="${answer.id}"]`)).toBeTruthy(),
      );
      // Opening it held the chat there. Back at the end, it follows both again.
      await new Promise((resolve) => setTimeout(resolve, 600));
      const scroller = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise((resolve) => setTimeout(resolve, 300));
      stopReading = readAfterEachPaint(() => {
        tops.answer.push(assistantBodyTop(answer.id));
        tops.reply.push(assistantBodyTop(reply.id));
      });
      for (let chunk = 0; chunk < 30; chunk++) {
        live.answer += sentence.slice(0, 30);
        if (chunk % 2 === 0) {
          live.reply += sentence.slice(0, 40);
        }
        if (chunk % 6 === 0) {
          live.steps = [...live.steps, readStep(`side-step-${chunk}`, 8)];
        }
        await screen.rerender(renderList(live));
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      stopReading();

      expect(tops.reply.length).toBeGreaterThan(10);
      expect(tops.reply.every(Number.isFinite)).toBe(true);
      expect(tops.answer.every(Number.isFinite)).toBe(true);
      expect(
        largestDrop(tops.reply),
        "the working agent's text must not bounce down",
      ).toBeLessThanOrEqual(1);
      expect(
        largestDrop(tops.answer),
        "the answering agent's text must not bounce down",
      ).toBeLessThanOrEqual(1);
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      expect(list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
    } finally {
      stopReading();
      await screen.unmount();
    }
  });

  // Half-written markdown can render taller than it ends up (a bare `- `, a
  // code fence before its first line, a link before its `)`), and the list
  // measures a streamed update before the text still waiting to be revealed
  // is hidden. While the list follows the bottom, neither may pull the text
  // down.
  it("keeps streamed markdown from bouncing as its blocks arrive", async () => {
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const props = buildProps();
    const script = [
      "Here is what happens when a job fails, step by step, with the parts that matter most.",
      "",
      "- The job leaves the queue before the lock is taken, so a stuck lock loses it too.",
      "- A failure logs the error and returns early, which leaves the lock held for good.",
      "- Retries run one attempt fewer than asked, because the loop stops before the last.",
      "",
      "```ts",
      "for (let attempt = 1; attempt <= attempts; attempt++) {",
      "  await fn();",
      "}",
      "```",
      "",
      "See [the retry loop](/tmp/project/src/retry.ts:4) and [the drain loop](/tmp/project/src/queue.ts:19) for where each starts.",
      "",
      "1. Release the lock in a finally block, so a failure can never leak it.",
      "2. Keep failed jobs on a list instead of dropping them on the floor.",
      "",
      "",
    ]
      .join("\n")
      .repeat(3);
    const history: TimelineEntry[] = Array.from({ length: 6 }, (_, index) => {
      const message: ChatMessage = {
        id: `message-history-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Earlier message ${index + 1}, with enough text that the thread scrolls.`,
        streaming: false,
        createdAt: `2026-04-13T11:59:${String(index).padStart(2, "0")}.000Z`,
      };
      return { id: message.id, kind: "message", createdAt: message.createdAt, message };
    });
    const reply: ChatMessage = {
      id: "streaming-markdown" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: "",
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const renderList = (text: string) => (
      <div style={{ height: 500, width: 700 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            ...history,
            {
              id: reply.id,
              kind: "message",
              createdAt: reply.createdAt,
              message: { ...reply, text },
            },
          ]}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(""));
    // Runs of frames the list spent pinned to its bottom, with the reply's top
    // in each.
    const pinnedRuns: number[][] = [[]];
    let stopReading = () => {};
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);
      stopReading = readAfterEachPaint(() => {
        const top = assistantBodyTop(reply.id);
        const pinned = list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
        if (pinned && Number.isFinite(top)) pinnedRuns.at(-1)!.push(top);
        else if (pinnedRuns.at(-1)!.length > 0) pinnedRuns.push([]);
      });
      for (let length = 9; length <= script.length; length += 9) {
        await screen.rerender(renderList(script.slice(0, length)));
        await nextFrames();
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      stopReading();

      expect(pinnedRuns.flat().length).toBeGreaterThan(50);
      expect(
        Math.max(...pinnedRuns.filter((run) => run.length > 1).map(largestDrop)),
        "streamed blocks must not pull the text down",
      ).toBeLessThanOrEqual(1);
      expect(list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1);
    } finally {
      stopReading();
      hasFocusSpy.mockRestore();
      await screen.unmount();
    }
  });

  // A live reply fades and rises in as it arrives. The list re-sorts its row
  // elements in the DOM once positions settle, moving them with insertBefore,
  // and a reply already on screen must not play that entrance again: blink out
  // and rise 3px in the middle of a sentence.
  it("plays a streaming reply's entrance once, not again when the list re-sorts its rows", async () => {
    const props = buildProps();
    const reply: ChatMessage = {
      id: "streaming-reply" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: "Reading the queue before touching the lock.",
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    // The reply's opacity and top after every painted frame. The first frame
    // of an animation always draws its start, however slow the machine, so
    // reading each frame cannot miss an entrance.
    const frames: { opacity: number; top: number }[] = [];
    const stopReading = readAfterEachPaint(() => {
      const row = document.querySelector(`[data-message-id="${reply.id}"]`);
      const body = row?.querySelector('[data-assistant-message-body="true"]');
      if (!row || !body) return;
      let opacity = 1;
      for (let node: Element | null = body; node && node !== row.parentElement;) {
        opacity *= Number(getComputedStyle(node).opacity);
        node = node.parentElement;
      }
      frames.push({ opacity, top: body.getBoundingClientRect().top });
    });
    const screen = await renderTimeline(
      <div style={{ height: 500, width: 700 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            { id: reply.id, kind: "message", createdAt: reply.createdAt, message: reply },
          ]}
        />
      </div>,
    );
    try {
      // The entrance runs on the page's animation clock, which a busy or
      // background tab advances late: wait for it to end and for a frame
      // painted after that, not for a fixed time a slow machine may miss.
      await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0), { timeout: 5_000 });
      await Promise.all(
        document
          .getAnimations()
          .filter((animation) => animation.id === TIMELINE_ENTRANCE_ANIMATION_ID)
          .map((animation) => animation.finished),
      );
      const endedAt = frames.length;
      await vi.waitFor(() => expect(frames.length).toBeGreaterThan(endedAt), { timeout: 5_000 });
      expect(frames[0]!.opacity, "the reply fades in as it arrives").toBeLessThan(1);
      const settled = frames.at(-1)!;
      expect(settled.opacity).toBe(1);

      const moved = frames.length;
      const row = document.querySelector(`[data-message-id="${reply.id}"]`)!;
      const container = row.parentElement!;
      container.parentElement!.insertBefore(container, container.parentElement!.firstChild);
      await nextFrames(3);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const afterMove = frames.slice(moved);
      expect(afterMove.length).toBeGreaterThan(0);
      for (const frame of afterMove) {
        expect(frame.opacity, "the reply must not blink out").toBe(1);
        expect(frame.top, "the reply must not drop").toBe(settled.top);
      }
    } finally {
      stopReading();
      await screen.unmount();
    }
  });

  it("removes stale end space when a live working anchor settles", async () => {
    const turnId = "turn-settles" as TurnId;
    const userMessage: ChatMessage = {
      id: "message-user" as ChatMessage["id"],
      role: "user",
      text: "Watch checks and ship when green",
      streaming: false,
      createdAt: "2026-08-21T21:37:36.097Z",
    };
    const firstAssistantMessage: ChatMessage = {
      id: "message-assistant-progress" as ChatMessage["id"],
      role: "assistant",
      turnId,
      text: "The fix worked. Vercel now passes and only the big CI job is still running.",
      streaming: false,
      createdAt: "2026-08-21T21:37:58.782Z",
      completedAt: "2026-08-21T21:38:00.708Z",
    };
    const finalAssistantMessage: ChatMessage = {
      id: "message-assistant-final" as ChatMessage["id"],
      role: "assistant",
      turnId,
      text: [
        "Yes, the restart killed my watcher, but nothing was lost. Current state:",
        "",
        "- My length fix cleared both failures. The Vercel preview now builds, and all small checks pass.",
        "- Only the big CI job is still running. It takes about 15 minutes.",
        "- The PR is mergeable once that goes green.",
        "",
        "I started a new watcher. When CI passes I'll merge the PR, wait for CI on main, then tag the stable.",
      ].join("\n"),
      streaming: false,
      createdAt: "2026-08-21T21:38:05.801Z",
      completedAt: "2026-08-21T21:38:08.221Z",
    };
    const commandEntry: WorkLogEntry = {
      id: "work-command",
      createdAt: "2026-08-21T21:38:01.950Z",
      completedAt: "2026-08-21T21:38:03.150Z",
      label: "Ran command",
      detail: "gh pr checks 168 --watch --interval 30 > $null 2>&1",
      command: "gh pr checks 168 --watch --interval 30 > $null 2>&1",
      tone: "tool",
      executionState: "completed",
      activityKind: "tool.completed",
      turnId,
    };
    const historyEntries: TimelineEntry[] = Array.from({ length: 10 }, (_, index) => {
      const message: ChatMessage = {
        id: `message-history-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text:
          index % 2 === 0
            ? `Earlier user message ${index + 1} with enough text to make the thread scroll.`
            : [
                `Earlier assistant response ${index + 1}.`,
                "",
                "This row is intentionally a little taller so the regression test uses a scrollable timeline, matching the real session shape.",
              ].join("\n"),
        streaming: false,
        createdAt: `2026-08-21T21:36:${String(index).padStart(2, "0")}.000Z`,
      };
      return {
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      };
    });
    const entries: TimelineEntry[] = [
      ...historyEntries,
      {
        id: userMessage.id,
        kind: "message",
        createdAt: userMessage.createdAt,
        message: userMessage,
      },
      {
        id: firstAssistantMessage.id,
        kind: "message",
        createdAt: firstAssistantMessage.createdAt,
        message: firstAssistantMessage,
      },
      {
        id: commandEntry.id,
        kind: "work",
        createdAt: commandEntry.createdAt,
        entry: commandEntry,
      },
      {
        id: finalAssistantMessage.id,
        kind: "message",
        createdAt: finalAssistantMessage.createdAt,
        message: finalAssistantMessage,
      },
    ];
    const props = buildProps();
    const renderList = (active: boolean) => (
      <div style={{ height: 710, width: 900 }}>
        <MessagesTimeline
          {...props}
          isWorking={active}
          activeTurnInProgress={active}
          activeTurnId={turnId}
          activeTurnStartedAt="2026-08-21T21:37:46.481Z"
          timelineEntries={entries}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(true));

    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]');
      expect(list).not.toBeNull();
      await vi.waitFor(() => {
        expect(document.querySelector('[data-turn-working-anchor="true"]')).not.toBeNull();
      });
      await new Promise((resolve) => window.setTimeout(resolve, 150));

      await screen.rerender(renderList(false));
      await vi.waitFor(() => {
        expect(document.querySelector('[data-turn-working-anchor="true"]')).toBeNull();
      });
      await new Promise((resolve) => window.setTimeout(resolve, 150));

      const finalRow = document.querySelector<HTMLElement>(
        '[data-message-id="message-assistant-final"]',
      );
      const currentList = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]');
      expect(finalRow).not.toBeNull();
      expect(currentList).not.toBeNull();
      const listRect = currentList!.getBoundingClientRect();
      const finalRowRect = finalRow!.getBoundingClientRect();
      expect(listRect.bottom - finalRowRect.bottom).toBeLessThan(64);
    } finally {
      await screen.unmount();
    }
  });

  it("follows the end when the composer grows right after the reader scrolls back down", async () => {
    const entries = messageEntries(
      Array.from({ length: 40 }, (_, i) =>
        chatMessage(`grow-${i}`, i % 2 === 0 ? "user" : "assistant", `${i}. ${FILLER}`, i),
      ),
    );
    const screen = await renderTimeline(
      <div data-testid="timeline-room" style={{ height: 500, width: 600 }}>
        <MessagesTimeline
          {...buildProps()}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={entries}
        />
      </div>,
    );
    try {
      const list = document.querySelector<HTMLElement>("[data-chat-messages-list]")!;
      const room = document.querySelector<HTMLElement>('[data-testid="timeline-room"]')!;
      const distanceFromEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight;
      await waitForListToSettle(list);
      wheelScroll(list, -120);
      await nextFrames(2);
      expect(distanceFromEnd()).toBeGreaterThan(100);
      wheelScroll(list, 200);
      await nextFrames(2);
      expect(distanceFromEnd()).toBeLessThanOrEqual(1);

      room.style.height = "370px";
      await vi.waitFor(() => {
        expect(list.clientHeight).toBeLessThan(400);
        expect(distanceFromEnd()).toBeLessThanOrEqual(1);
      });

      // Scrolling up and staying there still leaves the reader alone.
      wheelScroll(list, -200);
      await nextFrames(2);
      const top = list.scrollTop;
      room.style.height = "300px";
      await waitForListToSettle(list);
      expect(Math.abs(list.scrollTop - top)).toBeLessThanOrEqual(1);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps messages folded when they replace expanded messages after a scroll", async () => {
    const longText = Array.from({ length: 30 }, (_, i) => `Line ${i} of a long message.`).join(
      "\n",
    );
    const entries = messageEntries(
      Array.from({ length: 80 }, (_, i) => chatMessage(`long-${i}`, "user", longText, i)),
    );
    const screen = await renderTimeline(
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...buildProps()}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={entries}
        />
      </div>,
    );
    try {
      const list = document.querySelector<HTMLElement>("[data-chat-messages-list]")!;
      await waitForListToSettle(list);
      // Expand every mounted message so the result is independent of which
      // slot the list chooses for the first message.
      const slots = new Set(list.querySelectorAll("[data-timeline-root]"));
      const buttons = [...list.querySelectorAll("button")].filter(
        (button) => button.textContent === "Show full message",
      );
      expect(buttons.length).toBeGreaterThan(0);
      for (const button of buttons) button.click();
      const expanded = '[data-user-message-collapsed="false"]';
      await vi.waitFor(() => expect(list.querySelector(expanded)).not.toBeNull());

      wheelScroll(list, -list.scrollHeight);
      await vi.waitFor(() => {
        expect(
          list.querySelector('[data-message-id="long-0"] [data-user-message-collapsed="true"]'),
        ).not.toBeNull();
        expect(list.querySelector(expanded)).toBeNull();
      }, AFTER_SCROLL);
      expect(
        [...list.querySelectorAll("[data-timeline-root]")].some((slot) => slots.has(slot)),
      ).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps mounted row DOM and state intact when a live working anchor settles", async () => {
    const turnId = "turn-settles-preserve-dom" as TurnId;
    // Use enough earlier rows that the tail sits far beyond the virtualized
    // top window, catching any cache reset that zeroes totalSize and clamps
    // the render window back to index 0.
    const historyEntries: TimelineEntry[] = Array.from({ length: 60 }, (_, index) => {
      const message: ChatMessage = {
        id: `message-preserve-history-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text: [
          `Earlier turn ${index + 1} with enough copy to fill the scrollable timeline viewport.`,
          "",
          "Extra paragraph so 60 rows push the settled tail well past the virtualized top window.",
        ].join("\n"),
        streaming: false,
        createdAt: `2026-08-21T21:${String(30 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
      };
      return {
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      };
    });
    const finalMessage: ChatMessage = {
      id: "message-preserve-final" as ChatMessage["id"],
      role: "assistant",
      turnId,
      text: "Final streamed answer that stays mounted across turn completion.",
      streaming: false,
      createdAt: "2026-08-21T21:38:05.801Z",
      completedAt: "2026-08-21T21:38:08.221Z",
    };
    const entries: TimelineEntry[] = [
      ...historyEntries,
      {
        id: finalMessage.id,
        kind: "message",
        createdAt: finalMessage.createdAt,
        message: finalMessage,
      },
    ];
    const props = buildProps();
    const renderList = (active: boolean) => (
      <div style={{ height: 710, width: 900 }}>
        <MessagesTimeline
          {...props}
          isWorking={active}
          activeTurnInProgress={active}
          activeTurnId={turnId}
          activeTurnStartedAt="2026-08-21T21:37:46.481Z"
          timelineEntries={entries}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(true));

    try {
      await vi.waitFor(() => {
        expect(document.querySelector('[data-turn-working-anchor="true"]')).not.toBeNull();
        expect(document.querySelector('[data-message-id="message-preserve-final"]')).not.toBeNull();
      });
      await new Promise((resolve) => window.setTimeout(resolve, 150));

      const beforeList = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]');
      const beforeRow = document.querySelector<HTMLElement>(
        '[data-message-id="message-preserve-final"]',
      );
      expect(beforeList).not.toBeNull();
      expect(beforeRow).not.toBeNull();

      await screen.rerender(renderList(false));
      await vi.waitFor(() => {
        expect(document.querySelector('[data-turn-working-anchor="true"]')).toBeNull();
      });
      await new Promise((resolve) => window.setTimeout(resolve, 150));

      const afterList = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]');
      const afterRow = document.querySelector<HTMLElement>(
        '[data-message-id="message-preserve-final"]',
      );
      expect(afterList).toBe(beforeList);
      expect(afterRow).toBe(beforeRow);
      const listRect = afterList!.getBoundingClientRect();
      const rowRect = afterRow!.getBoundingClientRect();
      expect(listRect.bottom - rowRect.bottom).toBeLessThan(64);
    } finally {
      await screen.unmount();
    }
  });
});

describe("mobile upward scroll stability", () => {
  it("defers DOM scrollTop adjustments during touch upward scroll and commits without a visual jump", async () => {
    const props = buildProps();
    const entries: TimelineEntry[] = Array.from({ length: 36 }, (_, index) => {
      const isAssistant = index % 2 === 1;
      const codeLines = Array.from(
        { length: 8 + (index % 5) * 4 },
        (_, line) =>
          `const value_${index}_${line} = computeScrollOffset(viewportTop, pendingDelta_${line});`,
      ).join("\n");
      const text = isAssistant
        ? [
            `Turn ${index}: updated [MessagesTimeline.tsx](file:///Users/will/projects/threadlines/apps/web/src/components/chat/MessagesTimeline.tsx#L100-L220) and [ChatView.tsx](file:///Users/will/projects/threadlines/apps/web/src/components/ChatView.tsx#L50-L90).`,
            "",
            "```ts",
            codeLines,
            "```",
            "",
            `- First bullet for reply ${index} with details that wrap on a narrow phone viewport.`,
            `- Second bullet for reply ${index} checking scroll stability while climbing up.`,
          ].join("\n")
        : `User message ${index}: please inspect the scroll behavior on mobile Safari.`;
      const message: ChatMessage = {
        id: `mobile-msg-${index}` as ChatMessage["id"],
        role: isAssistant ? "assistant" : "user",
        text,
        streaming: false,
        createdAt: `2026-04-13T12:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
      };
      return { id: message.id, kind: "message", createdAt: message.createdAt, message };
    });

    const screen = await renderTimeline(
      <div style={{ height: 700, width: 390 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={entries}
        />
      </div>,
    );

    const firstVisibleMessage = (list: HTMLElement) => {
      const box = list.getBoundingClientRect();
      const rows = [...list.querySelectorAll<HTMLElement>("[data-message-id]")]
        .map((element) => ({
          id: element.dataset.messageId!,
          top: element.getBoundingClientRect().top,
          bottom: element.getBoundingClientRect().bottom,
        }))
        .filter((row) => row.bottom > box.top + 4 && row.top < box.bottom - 4)
        .toSorted((a, b) => a.top - b.top);
      return rows[0] ?? null;
    };

    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);
      expect(list.scrollTop).toBeGreaterThan(800);

      dispatchTouch(list, "touchstart", 520);
      dispatchTouch(list, "touchmove", 560);

      const unexpectedReversals: string[] = [];
      for (let step = 0; step < 12 && list.scrollTop > 220; step += 1) {
        const target = Math.max(180, list.scrollTop - 110);
        list.scrollTop = target;
        await nextFrames(2);
        if (list.scrollTop > target + 2) {
          unexpectedReversals.push(`step ${step}: target ${target}, got ${list.scrollTop}`);
        }
      }
      expect(
        unexpectedReversals,
        `touch drag should not mutate scrollTop backward (${unexpectedReversals.join("; ")})`,
      ).toEqual([]);

      // Capture the anchor row on screen right before touch momentum settles.
      const beforeSettle = firstVisibleMessage(list);
      expect(beforeSettle).not.toBeNull();
      dispatchTouch(list, "touchend", 560);

      // Post-touch momentum step before settle.
      const glideTarget = Math.max(120, list.scrollTop - 60);
      list.scrollTop = glideTarget;
      await nextFrames(2);
      const beforeCommit = firstVisibleMessage(list);
      expect(beforeCommit).not.toBeNull();

      // Let LegendList and MessagesTimeline settle (150ms quiet timer).
      await new Promise((resolve) => setTimeout(resolve, 260));
      await nextFrames(2);

      const settledAnchor = list.querySelector<HTMLElement>(
        `[data-message-id="${beforeCommit!.id}"]`,
      );
      expect(settledAnchor).not.toBeNull();
      expect(
        Math.abs(settledAnchor!.getBoundingClientRect().top - beforeCommit!.top),
      ).toBeLessThanOrEqual(3);

      // Continuing to scroll to the very top must cleanly reach message 0 with no blank gap.
      for (let step = 0; step < 150 && list.scrollTop > 0; step += 1) {
        list.scrollTop = Math.max(0, list.scrollTop - 350);
        await nextFrames(2);
      }
      expect(list.scrollTop).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 220));
      await nextFrames(2);
      const firstRow = list.querySelector<HTMLElement>('[data-message-id="mobile-msg-0"]');
      expect(firstRow).not.toBeNull();
      expect(firstRow!.getBoundingClientRect().top - list.getBoundingClientRect().top).toBeLessThan(
        64,
      );
    } finally {
      await screen.unmount();
    }
  });

  it.each([
    {
      change: "prepend",
      anchor: "B",
      from: 100,
      to: 300,
      next: ["X", "Y", "A", "B", "C", "D", "E"],
    },
    { change: "trim", anchor: "D", from: 300, to: 100, next: ["C", "D", "E"] },
  ])(
    "anchors the previously visible row when a $change beats the scroll event",
    async ({ anchor, from, to, next }) => {
      const ref = createRef<LegendListRef>();
      let changeRows = () => {};
      function List() {
        const [rows, setRows] = useState(["A", "B", "C", "D", "E"]);
        useLayoutEffect(() => {
          changeRows = () => setRows(next);
        }, []);
        return (
          <div style={{ height: 90, width: 600 }}>
            <LegendList
              ref={ref}
              data={rows}
              keyExtractor={(item) => item}
              renderItem={({ item }) => (
                <div data-row={item} style={{ height: 100 }}>
                  {item}
                </div>
              )}
              estimatedItemSize={100}
              drawDistance={600}
              maintainVisibleContentPosition
              style={{ height: "100%" }}
            />
          </div>
        );
      }
      const screen = await renderTimeline(<List />);
      try {
        const list = ref.current!.getScrollableNode() as HTMLElement;
        await waitForListToSettle(list);
        // Change the rows before the list processes the new scroll offset.
        list.scrollTop = from;
        const top = () => list.querySelector(`[data-row="${anchor}"]`)!.getBoundingClientRect().top;
        const before = top();
        flushSync(changeRows);
        await nextFrames(4);
        expect(top()).toBe(before);
        expect(list.scrollTop).toBe(to);
      } finally {
        await screen.unmount();
      }
    },
  );

  it("uses the live viewport when rows grow before the scroll frame flushes", async () => {
    const resizeRow = new Map<string, (height: number) => void>();
    const listRef = createRef<LegendListRef>();
    const items = Array.from({ length: 24 }, (_, index) => ({
      id: `row-${index}`,
      height: 120,
    }));

    function Row({ item }: { item: { id: string; height: number } }) {
      const [height, setHeight] = useState(item.height);
      useLayoutEffect(() => {
        resizeRow.set(item.id, setHeight);
      }, [item.id]);
      return (
        <div data-row-id={item.id} style={{ height }}>
          {item.id}
        </div>
      );
    }

    const screen = await renderTimeline(
      <div style={{ height: 600, width: 390 }}>
        <LegendList
          ref={listRef}
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <Row item={item} />}
          estimatedItemSize={120}
          drawDistance={600}
          initialScrollIndex={12}
          maintainVisibleContentPosition
          style={{ height: "100%" }}
        />
      </div>,
    );

    try {
      const scroller = listRef.current!.getScrollableNode() as HTMLElement;
      await waitForListToSettle(scroller);
      const beforeScroll = scroller.scrollTop;
      expect(beforeScroll).toBeGreaterThan(800);

      // Resize a row before the scroll event reaches the list. The first
      // move leaves row 9 above the viewport. The second puts row 10 below it.
      const movedScroll = beforeScroll - 200;
      scroller.scrollTop = movedScroll;
      flushSync(() => resizeRow.get("row-9")!(240));
      await nextFrames(4);
      expect(Math.abs(scroller.scrollTop - (movedScroll + 120))).toBeLessThanOrEqual(4);

      const jumpedScroll = scroller.scrollTop - 900;
      scroller.scrollTop = jumpedScroll;
      flushSync(() => resizeRow.get("row-10")!(240));
      await nextFrames(4);
      expect(scroller.scrollTop).toBe(jumpedScroll);
    } finally {
      await screen.unmount();
    }
  });

  it("does not double-apply a negative adjustment when already clamped at max scroll", async () => {
    const resizeRow = new Map<string, (height: number) => void>();
    const listRef = createRef<LegendListRef>();
    const items = Array.from({ length: 18 }, (_, index) => ({
      id: `shrink-row-${index}`,
      height: index === 11 ? 300 : 120,
    }));

    function Row({ item }: { item: { id: string; height: number } }) {
      const [height, setHeight] = useState(item.height);
      useLayoutEffect(() => {
        resizeRow.set(item.id, setHeight);
      }, [item.id]);
      return (
        <div data-shrink-row={item.id} style={{ height }}>
          {item.id}
        </div>
      );
    }

    const screen = await renderTimeline(
      <div style={{ height: 600, width: 390 }}>
        <LegendList
          ref={listRef}
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <Row item={item} />}
          estimatedItemSize={120}
          drawDistance={600}
          initialScrollAtEnd
          maintainVisibleContentPosition
          style={{ height: "100%" }}
        />
      </div>,
    );

    try {
      const scroller = listRef.current!.getScrollableNode() as HTMLElement;
      await waitForListToSettle(scroller);
      const initialMax = scroller.scrollHeight - scroller.clientHeight;
      expect(Math.abs(scroller.scrollTop - initialMax)).toBeLessThanOrEqual(2);

      // Shrink an already-mounted row above the viewport by 150px while at maxScroll.
      const shrinkAbove = resizeRow.get("shrink-row-11");
      expect(shrinkAbove).toBeDefined();
      flushSync(() => {
        shrinkAbove!(150);
      });
      await nextFrames(4);

      // The browser clamped scrollTop down by ~150px; ScrollAdjust must not subtract another 150px.
      const expectedMax = scroller.scrollHeight - scroller.clientHeight;
      expect(Math.abs(scroller.scrollTop - expectedMax)).toBeLessThanOrEqual(4);
    } finally {
      await screen.unmount();
    }
  });

  it("stays put when rows expand above and the active turn settles during a touch hold", async () => {
    const props = buildProps();
    const sentence = "Streaming sentence that wraps cleanly across lines on a mobile viewport. ";
    const history: TimelineEntry[] = Array.from({ length: 16 }, (_, index) => {
      const message: ChatMessage = {
        id: `hist-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text: `History message ${index}: ${sentence.repeat(3)}`,
        streaming: false,
        createdAt: `2026-04-13T11:${String(index).padStart(2, "0")}:00.000Z`,
      };
      return { id: message.id, kind: "message", createdAt: message.createdAt, message };
    });
    const streamingMessage: ChatMessage = {
      id: "active-stream" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(12),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };

    const renderList = (streamText: string, active: boolean, expandedHistoryText?: string) => {
      const entries: TimelineEntry[] = [
        ...history.map((entry, idx) =>
          idx === 6 && expandedHistoryText && entry.kind === "message"
            ? { ...entry, message: { ...entry.message, text: expandedHistoryText } }
            : entry,
        ),
        {
          id: streamingMessage.id,
          kind: "message",
          createdAt: streamingMessage.createdAt,
          message: { ...streamingMessage, text: streamText, streaming: active },
        },
      ];
      return (
        <div style={{ height: 700, width: 390 }}>
          <MessagesTimeline
            {...props}
            isWorking={active}
            activeTurnInProgress={active}
            timelineEntries={entries}
          />
        </div>
      );
    };

    let streamText = streamingMessage.text;
    const screen = await renderTimeline(renderList(streamText, true));
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);

      // Start touch hold and scroll up well away from the bottom.
      dispatchTouch(list, "touchstart", 400);
      dispatchTouch(list, "touchmove", 460);
      list.scrollTop = Math.max(0, list.scrollTop - 420);
      await nextFrames(3);

      const listBeforeTurnEnd = list;
      const listTop = list.getBoundingClientRect().top;
      const midVisible = [...list.querySelectorAll<HTMLElement>("[data-message-id]")]
        .map((el) => ({ id: el.dataset.messageId!, rect: el.getBoundingClientRect() }))
        .filter((row) => row.rect.top >= listTop + 4 && row.rect.bottom <= listTop + 700)
        .toSorted((a, b) => a.rect.top - b.rect.top)[0];
      expect(midVisible).toBeDefined();
      const anchorId = midVisible!.id;
      const anchorTopBefore = midVisible!.rect.top;

      // Expand a row above the viewport, stream more at the bottom, AND settle
      // the active turn while the finger is still holding the list.
      streamText += sentence.repeat(8);
      await screen.rerender(renderList(streamText, false, sentence.repeat(18)));
      await nextFrames(3);

      // LegendList must not have remounted under the finger.
      expect(document.querySelector('[data-chat-messages-list="true"]')).toBe(listBeforeTurnEnd);

      // Lift finger and let settle timers run.
      dispatchTouch(list, "touchend", 460);
      await new Promise((resolve) => setTimeout(resolve, 260));
      await nextFrames(3);

      // Must NOT have snapped to the bottom, and the anchor row stayed in place.
      const distanceFromBottom = list.scrollHeight - list.clientHeight - list.scrollTop;
      expect(distanceFromBottom).toBeGreaterThan(250);
      const anchorAfter = list.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
      expect(anchorAfter).not.toBeNull();
      const anchorTopAfter = anchorAfter!.getBoundingClientRect().top;
      expect(
        Math.abs(anchorTopAfter - anchorTopBefore),
        `anchor=${anchorId} before=${anchorTopBefore} after=${anchorTopAfter} scrollTop=${list.scrollTop} scrollHeight=${list.scrollHeight}`,
      ).toBeLessThanOrEqual(4);
    } finally {
      await screen.unmount();
    }
  });

  it("recognizes a reversed touch drag at the bottom and stays scrolled up", async () => {
    const props = buildProps();
    const sentence = "Reversed drag sentence long enough to wrap onto multiple phone lines. ";
    const message: ChatMessage = {
      id: "reversed-stream" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: sentence.repeat(24),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const renderList = (text: string) => (
      <div style={{ height: 600, width: 390 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            {
              id: message.id,
              kind: "message",
              createdAt: message.createdAt,
              message: { ...message, text },
            },
          ]}
        />
      </div>
    );
    let text = message.text;
    const screen = await renderTimeline(renderList(text));
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);

      // Start touch at 300, nudge finger up on screen first (rubber-band pull
      // down at the bottom to 285), then drag finger down to 310 (only +10px
      // from startY, but +25px from minY).
      dispatchTouch(list, "touchstart", 300);
      dispatchTouch(list, "touchmove", 285);
      dispatchTouch(list, "touchmove", 310);
      list.scrollTop = Math.max(0, list.scrollTop - 120);
      await nextFrames(2);
      dispatchTouch(list, "touchend", 310);

      // Wait for settle and stream more lines.
      await new Promise((resolve) => setTimeout(resolve, 260));
      text += sentence.repeat(6);
      await screen.rerender(renderList(text));
      await nextFrames(3);

      const distanceFromBottom = list.scrollHeight - list.clientHeight - list.scrollTop;
      expect(distanceFromBottom).toBeGreaterThan(100);
    } finally {
      await screen.unmount();
    }
  });

  it("saves the live visible row to scroll memory if unmounted mid-touch-glide", async () => {
    const props = buildProps();
    const threadKey = "mobile-scroll-memory-test";
    forgetThreadScroll(threadKey);
    const entries: TimelineEntry[] = Array.from({ length: 24 }, (_, index) => {
      const message: ChatMessage = {
        id: `mem-msg-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Memory test message ${index} with enough text to occupy multiple lines on mobile.`,
        streaming: false,
        createdAt: `2026-04-13T12:00:${String(index).padStart(2, "0")}.000Z`,
      };
      return { id: message.id, kind: "message", createdAt: message.createdAt, message };
    });

    const screen = await renderTimeline(
      <div style={{ height: 600, width: 390 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={entries}
          scrollMemory={{ threadKey, hasNews: false }}
        />
      </div>,
    );

    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);

      dispatchTouch(list, "touchstart", 400);
      dispatchTouch(list, "touchmove", 460);
      list.scrollTop = Math.max(0, list.scrollTop - 400);
      await nextFrames(2);
      // Unmount immediately while touch is still active (before settle).
      await screen.unmount();

      const saved = readThreadScroll(threadKey);
      expect(saved).not.toBeNull();
      expect(saved!.rowKey).toMatch(/^mem-msg-/);
    } finally {
      forgetThreadScroll(threadKey);
    }
  });

  // iOS ignores a position written under a glide and carries on from its own,
  // so a correction written early leaves the reader a whole section away.
  it.each([
    "the page is busy",
    "the page freezes for over three seconds",
    "flicks go on for over ten seconds",
  ])("leaves a glide alone until the browser ends it while %s", async (reason) => {
    const resizeRow = new Map<string, (height: number) => void>();
    const listRef = createRef<LegendListRef>();
    const items = Array.from({ length: 30 }, (_, index) => `glide-row-${index}`);

    function Row({ id }: { id: string }) {
      const [height, setHeight] = useState(120);
      useLayoutEffect(() => {
        resizeRow.set(id, setHeight);
      }, [id]);
      return (
        <div data-glide-row={id} style={{ height }}>
          {id}
        </div>
      );
    }

    const screen = await renderTimeline(
      <div style={{ height: 600, width: 390 }}>
        <LegendList
          ref={listRef}
          data={items}
          keyExtractor={(item) => item}
          renderItem={({ item }) => <Row id={item} />}
          estimatedItemSize={120}
          drawDistance={600}
          initialScrollIndex={18}
          maintainVisibleContentPosition
          style={{ height: "100%" }}
        />
      </div>,
    );
    // Moving the list from a test ends each move with a scrollend of its own.
    // A glide has one, when it stops.
    let glideEnded = false;
    const holdBackScrollEnd = (event: Event) => {
      if (!glideEnded) event.stopImmediatePropagation();
    };
    window.addEventListener("scrollend", holdBackScrollEnd, true);
    let clockAhead = 0;
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockAhead);

    try {
      const scroller = listRef.current!.getScrollableNode() as HTMLElement;
      await waitForListToSettle(scroller);
      const glideTo = (top: number) => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll"));
      };

      dispatchTouch(scroller, "touchstart", 300);
      flushSync(() => resizeRow.get("glide-row-15")!(620));
      await nextFrames(2);
      dispatchTouch(scroller, "touchend", 340);
      let position = scroller.scrollTop - 40;
      glideTo(position);
      await nextFrames(1);

      if (reason === "the page is busy") {
        const busyUntil = performance.now() + 300;
        while (performance.now() < busyUntil);
      } else if (reason === "the page freezes for over three seconds") {
        clockAhead = 3_100;
      } else {
        clockAhead = 11_000;
        position -= 40;
        glideTo(position);
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(scroller.scrollTop, "nothing may move the list mid-glide").toBe(position);

      const row = scroller.querySelector<HTMLElement>('[data-glide-row="glide-row-18"]')!;
      const before = row.getBoundingClientRect().top;
      glideEnded = true;
      scroller.dispatchEvent(new Event("scrollend"));
      await nextFrames(2);
      expect(scroller.scrollTop).toBe(position + 500);
      expect(Math.abs(row.getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
    } finally {
      clock.mockRestore();
      window.removeEventListener("scrollend", holdBackScrollEnd, true);
      await screen.unmount();
    }
  });

  it("does not pull a flick back to the bottom when the page stalls just after it leaves", async () => {
    const props = buildProps();
    const message: ChatMessage = {
      id: "flicked-stream" as ChatMessage["id"],
      role: "assistant",
      turnId: ACTIVE_TURN_ID,
      text: "Flicked sentence long enough to wrap onto multiple phone lines. ".repeat(40),
      streaming: true,
      createdAt: props.activeTurnStartedAt,
    };
    const screen = await renderTimeline(
      <div style={{ height: 600, width: 390 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={[
            { id: message.id, kind: "message", createdAt: message.createdAt, message },
          ]}
        />
      </div>,
    );
    // Moving the list from a test sends a scrollend that a glide would not.
    const holdBackScrollEnd = (event: Event) => event.stopImmediatePropagation();
    window.addEventListener("scrollend", holdBackScrollEnd, true);
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);

      // The last the page hears before it stalls is 12px, still close enough
      // to the bottom to count as being there.
      dispatchTouch(list, "touchstart", 300);
      dispatchTouch(list, "touchmove", 312);
      list.scrollTop -= 12;
      const position = list.scrollTop;
      await nextFrames(2);
      dispatchTouch(list, "touchend", 312);
      const busyUntil = performance.now() + 300;
      while (performance.now() < busyUntil);
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(list.scrollTop, "nothing may move the list mid-glide").toBe(position);
    } finally {
      window.removeEventListener("scrollend", holdBackScrollEnd, true);
      await screen.unmount();
    }
  });

  it("does not interrupt a touch scroll near 70px from the top and still reaches row 0", async () => {
    const resizeRow = new Map<string, (height: number) => void>();
    const listRef = createRef<LegendListRef>();
    const items = Array.from({ length: 16 }, (_, index) => ({
      id: `top-row-${index}`,
      height: 120,
    }));

    function Row({ item }: { item: { id: string; height: number } }) {
      const [height, setHeight] = useState(item.height);
      useLayoutEffect(() => {
        resizeRow.set(item.id, setHeight);
      }, [item.id]);
      return (
        <div data-top-row={item.id} style={{ height }}>
          {item.id}
        </div>
      );
    }

    const screen = await renderTimeline(
      <div style={{ height: 600, width: 390 }}>
        <LegendList
          ref={listRef}
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <Row item={item} />}
          estimatedItemSize={120}
          drawDistance={800}
          initialScrollIndex={4}
          maintainVisibleContentPosition
          style={{ height: "100%" }}
        />
      </div>,
    );

    try {
      const scroller = listRef.current!.getScrollableNode() as HTMLElement;
      await waitForListToSettle(scroller);

      dispatchTouch(scroller, "touchstart", 300);
      // Grow row 0 above the viewport by +120px while touch is active (pending = +120).
      const growRow0 = resizeRow.get("top-row-0");
      expect(growRow0).toBeDefined();
      flushSync(() => {
        growRow0!(240);
      });
      await nextFrames(2);

      // Scrolling near 70px from the top must NOT synchronously rewrite scrollTop mid-gesture.
      scroller.scrollTop = 70;
      await nextFrames(2);
      expect(Math.abs(scroller.scrollTop - 70)).toBeLessThanOrEqual(2);

      // Reaching the top edge (scrollTop = 0) commits pending so row 0 is reachable without clipping.
      scroller.scrollTop = 0;
      await nextFrames(2);
      expect(scroller.scrollTop).toBeGreaterThanOrEqual(115);

      scroller.scrollTop = 0;
      dispatchTouch(scroller, "touchend", 420);
      await new Promise((resolve) => setTimeout(resolve, 220));
      await nextFrames(2);
      const row0 = scroller.querySelector<HTMLElement>('[data-top-row="top-row-0"]');
      expect(row0).not.toBeNull();
      expect(
        Math.abs(row0!.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
    } finally {
      await screen.unmount();
    }
  });

  it("cancels queued viewport-resize stick-to-bottom frames on reader wheel scroll up", async () => {
    const props = buildProps();
    const entries: TimelineEntry[] = Array.from({ length: 18 }, (_, index) => {
      const message: ChatMessage = {
        id: `resize-msg-${index}` as ChatMessage["id"],
        role: index % 2 === 0 ? "user" : "assistant",
        text: `Resize test message ${index} with multiple lines of text to create scroll range.`,
        streaming: false,
        createdAt: `2026-04-13T12:00:${String(index).padStart(2, "0")}.000Z`,
      };
      return { id: message.id, kind: "message", createdAt: message.createdAt, message };
    });

    const renderWithHeight = (height: number) => (
      <div style={{ height, width: 390 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={entries}
        />
      </div>
    );

    const screen = await renderTimeline(renderWithHeight(700));
    try {
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      await waitForListToSettle(list);

      // Trigger viewport resize to queue the 6 stick-to-bottom settling frames.
      await screen.rerender(renderWithHeight(620));
      await nextFrames(1);

      // Before those frames finish, reader wheels up and scrolls away from the bottom.
      list.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -120 }),
      );
      list.scrollTop = Math.max(0, list.scrollTop - 320);
      await nextFrames(10);

      const distanceFromBottom = list.scrollHeight - list.clientHeight - list.scrollTop;
      expect(distanceFromBottom).toBeGreaterThan(200);
    } finally {
      await screen.unmount();
    }
  });
});

/** The text and place of the one range find in chat paints as current. */
function currentFindHighlight(): { text: string; rect: DOMRect } | null {
  const highlight = CSS.highlights.get(CHAT_FIND_CURRENT_HIGHLIGHT);
  const [range] = highlight ? [...highlight] : [];
  if (!range) return null;
  const live = document.createRange();
  live.setStart(range.startContainer, range.startOffset);
  live.setEnd(range.endContainer, range.endOffset);
  return { text: live.toString(), rect: live.getBoundingClientRect() };
}

function findTally(): string | null {
  return document.querySelector('[data-testid="chat-find-tally"]')?.textContent ?? null;
}

function isInsideList(rect: DOMRect): boolean {
  const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
  const listRect = list.getBoundingClientRect();
  return rect.height > 0 && rect.top >= listRect.top && rect.bottom <= listRect.bottom;
}

function chatMessage(
  id: string,
  role: ChatMessage["role"],
  text: string,
  index: number,
): ChatMessage {
  return {
    id: id as ChatMessage["id"],
    role,
    text,
    streaming: false,
    createdAt: new Date(Date.UTC(2026, 3, 13, 12, 0, index)).toISOString(),
  };
}

function messageEntries(messages: ReadonlyArray<ChatMessage>): TimelineEntry[] {
  return messages.map((message) => ({
    id: message.id,
    kind: "message" as const,
    createdAt: message.createdAt,
    message,
  }));
}

const FILLER =
  "A paragraph that is long enough to wrap onto a second line in a narrow list, so the chat scrolls well past one screen.";

async function openFind(query: string) {
  useChatFindStore.getState().setAvailable(true);
  useChatFindStore.getState().requestOpen();
  const input = page.getByTestId("chat-find-input");
  await expect.element(input).toBeInTheDocument();
  await userEvent.fill(input, query);
}

// A find that has to scroll the list to its match, draw the row and unfold
// it takes several frames. On a busy machine that runs past waitFor's default
// second, as the list's other movements in this file do.
const FIND_JUMP_WAIT = { timeout: 5_000 };

describe("find in chat with the real virtual list", () => {
  afterEach(async () => {
    useChatFindStore.setState({ available: false, open: false, query: "" });
    queryClient.clear();
    await resetTestPage();
  });

  it("counts a match the list has not drawn, jumps to it and paints it current", async () => {
    const props = buildProps();
    const messages = Array.from({ length: 80 }, (_, index) => {
      const role = index % 2 === 0 ? "user" : "assistant";
      const word = index === 3 || index === 79 ? " The pelican was here." : "";
      return chatMessage(`message-${index}`, role, `${FILLER}${word}`, index);
    });
    const screen = await renderTimeline(
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={messageEntries(messages)}
        />
      </div>,
    );
    try {
      await vi.waitFor(() => {
        expect(document.querySelector('[data-message-id="message-79"]')).not.toBeNull();
      });
      expect(document.querySelector('[data-message-id="message-3"]')).toBeNull();

      await openFind("PELICAN");
      // Read where the reader is: the match on screen comes first.
      await vi.waitFor(() => expect(findTally()).toBe("2 of 2"));
      await vi.waitFor(() => {
        expect(currentFindHighlight()?.text).toBe("pelican");
      });

      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(findTally()).toBe("1 of 2"));
      await vi.waitFor(() => {
        const current = currentFindHighlight();
        expect(current?.text).toBe("pelican");
        expect(document.querySelector('[data-message-id="message-3"]')).not.toBeNull();
        expect(isInsideList(current!.rect)).toBe(true);
      }, FIND_JUMP_WAIT);
      expect(CSS.highlights.get(CHAT_FIND_MATCH_HIGHLIGHT)?.size).toBeGreaterThan(0);

      // The count is the chat's, not the screen's: scrolling the first match
      // away does not change it.
      const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
      list.scrollTop = list.scrollHeight;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(findTally()).toBe("1 of 2");

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="chat-find-bar"]')).toBeNull();
      });
      expect(CSS.highlights.has(CHAT_FIND_CURRENT_HIGHLIGHT)).toBe(false);
      expect(CSS.highlights.has(CHAT_FIND_MATCH_HIGHLIGHT)).toBe(false);
    } finally {
      await screen.unmount();
    }
  });

  // A find jump to the last row holds the list there instead of following new
  // output. Pressing the mouse on the text holds the list too, but letting go
  // of a click must not hand the list back to following.
  it("keeps a match at the tail in place after a click on the text", async () => {
    const props = buildProps();
    const sentence =
      "This is a plain streamed sentence with enough words to wrap onto another line. ";
    const history = Array.from({ length: 10 }, (_, index) =>
      chatMessage(`message-${index}`, index % 2 === 0 ? "user" : "assistant", FILLER, index),
    );
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={messageEntries([
            ...history,
            { ...chatMessage("message-streaming", "assistant", text, 10), streaming: true },
          ])}
        />
      </div>
    );
    let text = `${sentence.repeat(6)}\n\nThe pelican is at the tail.`;
    const screen = await renderTimeline(renderList(text));
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await openFind("pelican");
      await vi.waitFor(() => expect(currentFindHighlight()?.text).toBe("pelican"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const matchTop = currentFindHighlight()!.rect.top;

      const body = document.querySelector<HTMLElement>('[data-message-id="message-streaming"]')!;
      for (const type of ["pointerdown", "pointerup"] as const) {
        body.dispatchEvent(
          new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, pointerType: "mouse" }),
        );
      }
      for (let chunk = 0; chunk < 4; chunk++) {
        text += `\n\n${sentence}`;
        await screen.rerender(renderList(text));
        await nextFrames(2);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(Math.abs(currentFindHighlight()!.rect.top - matchTop)).toBeLessThanOrEqual(1);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the current match where it is while the agent writes more", async () => {
    const props = buildProps();
    const base = `${FILLER} The pelican came first.`;
    const streaming = (text: string): ChatMessage => ({
      ...chatMessage("message-streaming", "assistant", text, 1),
      streaming: true,
    });
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={messageEntries([
            chatMessage("message-question", "user", FILLER, 0),
            streaming(text),
          ])}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(base));
    try {
      await openFind("pelican");
      await vi.waitFor(() => expect(findTally()).toBe("1 of 1"));
      await vi.waitFor(() => expect(currentFindHighlight()?.text).toBe("pelican"));

      await screen.rerender(renderList(`${base}\n\nThen another pelican, and a third pelican.`));
      await vi.waitFor(() => expect(findTally()).toBe("1 of 3"));
      await new Promise((resolve) => setTimeout(resolve, 400));
      const current = currentFindHighlight();
      expect(current?.text).toBe("pelican");
      // Still the first one: the earlier paragraph, above the new text.
      const firstParagraph = document.querySelector<HTMLElement>(
        '[data-message-id="message-streaming"] [data-chat-find-body] p',
      )!;
      expect(firstParagraph.textContent).toContain("came first");
      const paragraphRect = firstParagraph.getBoundingClientRect();
      expect(current!.rect.top).toBeGreaterThanOrEqual(paragraphRect.top - 1);
      expect(current!.rect.bottom).toBeLessThanOrEqual(paragraphRect.bottom + 1);
    } finally {
      await screen.unmount();
    }
  });

  it("selects a match the agent writes after the search found none", async () => {
    const props = buildProps();
    const base = `${FILLER} Nothing to see yet.`;
    const renderList = (text: string) => (
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={messageEntries([
            chatMessage("message-question", "user", FILLER, 0),
            { ...chatMessage("message-streaming", "assistant", text, 1), streaming: true },
          ])}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(base));
    try {
      await openFind("heron");
      await vi.waitFor(() => expect(findTally()).toBe("No results"));
      await screen.rerender(renderList(`${base}\n\nA heron landed.`));
      await vi.waitFor(() => {
        expect(findTally()).toBe("1 of 1");
        expect(currentFindHighlight()?.text).toBe("heron");
      });
    } finally {
      await screen.unmount();
    }
  });

  it("opens a folded message to show its match, and leaves it open", async () => {
    const props = buildProps();
    const longText = Array.from({ length: 30 }, (_, line) =>
      line === 27 ? "The walrus line is near the end." : `Line ${line} of a long message.`,
    ).join("\n");
    const messages = [
      chatMessage("message-long", "user", longText, 0),
      ...Array.from({ length: 12 }, (_, index) =>
        chatMessage(
          `message-after-${index}`,
          index % 2 === 0 ? "assistant" : "user",
          FILLER,
          index + 1,
        ),
      ),
    ];
    const screen = await renderTimeline(
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={messageEntries(messages)}
        />
      </div>,
    );
    try {
      await openFind("walrus");
      await vi.waitFor(() => expect(findTally()).toBe("1 of 1"));
      await vi.waitFor(() => {
        const body = document.querySelector<HTMLElement>(
          '[data-message-id="message-long"] [data-user-message-body="true"]',
        );
        expect(body?.dataset.userMessageCollapsed).toBe("false");
        const current = currentFindHighlight();
        expect(current?.text).toBe("walrus");
        expect(isInsideList(current!.rect)).toBe(true);
      }, FIND_JUMP_WAIT);

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="chat-find-bar"]')).toBeNull();
      });
      const body = () =>
        document.querySelector<HTMLElement>(
          '[data-message-id="message-long"] [data-user-message-body="true"]',
        );
      expect(body()?.dataset.userMessageCollapsed).toBe("false");

      // Folded again by the reader, it opens again for the next find.
      await userEvent.click(page.getByRole("button", { name: "Show less" }));
      await vi.waitFor(() => expect(body()?.dataset.userMessageCollapsed).toBe("true"));
      useChatFindStore.getState().requestOpen();
      await vi.waitFor(() => {
        expect(body()?.dataset.userMessageCollapsed).toBe("false");
        expect(currentFindHighlight()?.text).toBe("walrus");
      }, FIND_JUMP_WAIT);
    } finally {
      await screen.unmount();
    }
  });

  it("opens a report folded to its first line on the way to a match further down", async () => {
    const props = buildProps();
    const report: ChatMessage = {
      ...chatMessage(
        "message-report",
        "user",
        "The release is ready.\n\n- The **installer** builds\n- The otter test passes",
        0,
      ),
      fromThread: {
        threadId: "thread-child" as ThreadId,
        requestId: "request-child" as ChildRequestId,
        kind: "report",
      },
    };
    const screen = await renderTimeline(
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={messageEntries([
            report,
            chatMessage("message-after", "assistant", FILLER, 1),
          ])}
        />
      </div>,
    );
    try {
      await vi.waitFor(() => {
        expect(document.querySelector("[data-agent-message-fold]")?.textContent).toBe(
          "The release is ready.",
        );
      });
      await openFind("otter");
      await vi.waitFor(() => expect(findTally()).toBe("1 of 1"));
      // Opened, with the match painted in the list item it is in.
      await vi.waitFor(() => {
        expect(document.querySelector("[data-agent-message-fold]")).toBeNull();
        const current = currentFindHighlight();
        expect(current?.text).toBe("otter");
        const item = [
          ...document.querySelectorAll<HTMLElement>('[data-message-id="message-report"] li'),
        ].find((li) => li.textContent?.includes("otter"))!;
        const itemRect = item.getBoundingClientRect();
        expect(current!.rect.top).toBeGreaterThanOrEqual(itemRect.top - 1);
        expect(current!.rect.bottom).toBeLessThanOrEqual(itemRect.bottom + 1);
      }, FIND_JUMP_WAIT);
    } finally {
      await screen.unmount();
    }
  });

  it("folds a run's first message to its task's line, and opens it for a match inside", async () => {
    const props = { ...buildProps(), routeThreadKey: "environment-local:thread-run" };
    const runMessage = chatMessage(
      "message-run",
      "user",
      "Event task: Triage labeled issues.\n\nRead the issue about the narwhal and propose a fix.",
      0,
    );
    const screen = await renderTimeline(
      <div style={{ height: 500, width: 600 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          scheduledRunLabel="Event · Triage labeled issues"
          scheduledRunEvent
          timelineEntries={messageEntries([
            runMessage,
            chatMessage("message-answer", "assistant", FILLER, 1),
            chatMessage("message-later", "user", "And the otter?", 2),
          ])}
        />
      </div>,
    );
    try {
      // One line naming the task; the instructions wait behind it.
      const fold = page.getByRole("button", { name: "Event · Triage labeled issues" });
      await expect.element(fold).toHaveAttribute("aria-expanded", "false");
      expect(document.body.textContent).not.toContain("narwhal");
      // Only the run's own message folds; later ones show whole.
      await expect.element(page.getByText("And the otter?")).toBeVisible();

      // Opened on click, and folded again with Show less.
      await fold.click();
      await expect.element(page.getByText(/about the narwhal/)).toBeVisible();
      await page.getByRole("button", { name: "Show less" }).click();
      await expect
        .element(page.getByRole("button", { name: "Event · Triage labeled issues" }))
        .toBeVisible();
      expect(document.body.textContent).not.toContain("narwhal");

      // Find counts the whole message and opens it to show the match.
      await openFind("narwhal");
      await vi.waitFor(() => expect(findTally()).toBe("1 of 1"));
      await vi.waitFor(() => {
        expect(document.querySelector("[data-run-message-fold]")).toBeNull();
        expect(currentFindHighlight()?.text).toBe("narwhal");
      }, FIND_JUMP_WAIT);
    } finally {
      await screen.unmount();
    }
  });

  it("counts the whole of a collapsed plan and opens it on the way to a match", async () => {
    const props = buildProps();
    const planMarkdown = [
      "# Ship the importer",
      "",
      ...Array.from({ length: 24 }, (_, step) =>
        step === 20 ? "- Step 20: move the narwhal fixtures" : `- Step ${step}: keep going`,
      ),
    ].join("\n");
    const plan: ProposedPlan = {
      id: "plan-1" as ProposedPlan["id"],
      turnId: null,
      planMarkdown,
      implementedAt: null,
      implementationThreadId: null,
      dismissedAt: null,
      createdAt: "2026-04-13T12:00:00.000Z",
      updatedAt: "2026-04-13T12:00:00.000Z",
    };
    const screen = await renderTimeline(
      <div style={{ height: 500, width: 600 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={[
            { id: plan.id, kind: "proposed-plan", createdAt: plan.createdAt, proposedPlan: plan },
            ...messageEntries([chatMessage("message-after", "assistant", FILLER, 1)]),
          ]}
        />
      </div>,
    );
    try {
      await vi.waitFor(() => {
        expect(document.querySelector("[data-chat-find-folded]")).not.toBeNull();
      });
      await openFind("narwhal");
      // Not in the plan's preview, but counted all the same.
      await vi.waitFor(() => expect(findTally()).toBe("1 of 1"));
      await vi.waitFor(() => {
        expect(document.querySelector("[data-chat-find-folded]")).toBeNull();
        expect(currentFindHighlight()?.text).toBe("narwhal");
      }, FIND_JUMP_WAIT);
    } finally {
      await screen.unmount();
    }
  });
});

const SELECTION_POPOVER = "[data-transcript-selection-popover='true']";

// The rect of `word` in a message's body as drawn right now, or null when the
// list has not drawn the message.
function wordRect(messageId: string, word: string): DOMRect | null {
  const body = document.querySelector(`[data-transcript-message-id="${messageId}"]`);
  if (!body) return null;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const index = (node as Text).data.indexOf(word);
    if (index < 0) continue;
    const range = document.createRange();
    range.setStart(node, index);
    range.setEnd(node, index + word.length);
    return range.getBoundingClientRect();
  }
  return null;
}

// Selects `word` the way a drag does, letting the button go outside the list
// as a drag that scrolled it does.
function dragSelectWord(messageId: string, word: string) {
  const body = document.querySelector<HTMLElement>(`[data-transcript-message-id="${messageId}"]`)!;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const index = (node as Text).data.indexOf(word);
    if (index < 0) continue;
    const bounds = body.getBoundingClientRect();
    body.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        clientX: bounds.left + 4,
        clientY: bounds.top + 4,
      }),
    );
    window.getSelection()!.setBaseAndExtent(node, index, node, index + word.length);
    document.body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    return;
  }
  throw new Error(`"${word}" is not in ${messageId}`);
}

// Scrolls the list by `delta` the way a reader's wheel does: the wheel comes
// first and tells the list the reader left its end. A bare scrollTop write
// does not. The list hears that scroll a frame later (longer on a busy
// machine), and a row it measures in between snaps it back to the end.
function wheelScroll(list: HTMLElement, delta: number) {
  list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: delta }));
  list.scrollTop += delta;
}

// Scrolls `step` pixels at a time until the list draws message-51, then puts
// its word in the middle of the list and waits for it to hold still there. A
// saved scroll position cannot stand in for this: the list measures rows as
// they come into view, and every row it measures moves the ones below it. On
// a busy machine those measurements can land after the scroll and carry the
// word out of view, so each attempt aims again at where the word is now.
async function scrollPelicanIntoView(list: HTMLElement, step: number) {
  for (let count = 0; count < 40 && !wordRect("message-51", "pelican"); count += 1) {
    wheelScroll(list, step);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await vi.waitFor(
    async () => {
      const word = wordRect("message-51", "pelican");
      expect(word).not.toBeNull();
      const offset = word!.top - list.getBoundingClientRect().top - 180;
      if (Math.abs(offset) > 1) wheelScroll(list, offset);
      await expectPelicanToHoldStill(list);
    },
    { timeout: 10_000 },
  );
}

// The list keeps working after a scroll: it measures rows as they come into
// view, and finishes the scroll on its own timers (up to 200 ms), each of
// which can move the word. Selecting it before it holds still in view can
// leave the actions hidden with the word out of view, or gone with a redrawn
// row; a test that then stops the clock stops the list's fix-up with it.
async function expectPelicanToHoldStill(list: HTMLElement) {
  const before = wordRect("message-51", "pelican");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await nextFrames();
  const after = wordRect("message-51", "pelican");
  const listRect = list.getBoundingClientRect();
  expect(before).not.toBeNull();
  expect(after).not.toBeNull();
  expect(after!.top).toBe(before!.top);
  expect(after!.top).toBeGreaterThanOrEqual(listRect.top);
  expect(after!.bottom).toBeLessThanOrEqual(listRect.bottom);
}

// The element the list places for a message's row: the outermost one that
// holds that message and no other.
function rowElement(messageId: string): HTMLElement {
  let element = document.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`)!;
  while (element.parentElement?.querySelectorAll("[data-message-id]").length === 1) {
    element = element.parentElement;
  }
  return element;
}

function selectionPopover(): HTMLElement | null {
  return document.querySelector<HTMLElement>(SELECTION_POPOVER);
}

function isShown(element: HTMLElement | null): boolean {
  return element !== null && getComputedStyle(element).visibility === "visible";
}

// After a scroll the list draws the rows coming into view and finishes the
// scroll on its own timers before the actions move to the text's new place.
// On a busy CI runner that takes longer than the default second.
const AFTER_SCROLL = { timeout: 5_000 };

describe("text selection popover with the real virtual list", () => {
  afterEach(async () => {
    window.getSelection()?.removeAllRanges();
    queryClient.clear();
    await resetTestPage();
  });

  async function renderLongChat(onAddTranscriptHighlightContext = vi.fn()) {
    const messages = Array.from({ length: 60 }, (_, index) =>
      chatMessage(
        `message-${index}`,
        index % 2 === 0 ? "user" : "assistant",
        index === 51 ? `${FILLER} The pelican was here.` : FILLER,
        index,
      ),
    );
    const screen = await renderTimeline(
      <div style={{ height: 400, width: 600 }}>
        <MessagesTimeline
          {...buildProps()}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={messageEntries(messages)}
          onAddTranscriptHighlightContext={onAddTranscriptHighlightContext}
        />
      </div>,
    );
    const list = document.querySelector<HTMLElement>('[data-chat-messages-list="true"]')!;
    await vi.waitFor(() => {
      expect(document.querySelector('[data-message-id="message-59"]')).not.toBeNull();
    });
    await scrollPelicanIntoView(list, -200);
    await waitForRowsToSettle(list);
    return { screen, list };
  }

  it("keeps the actions beside the selected text as the list scrolls", async () => {
    const { screen, list } = await renderLongChat();
    try {
      dragSelectWord("message-51", "pelican");
      await vi.waitFor(() => expect(isShown(selectionPopover())).toBe(true));
      const gapBelowWord = () =>
        selectionPopover()!.getBoundingClientRect().top - wordRect("message-51", "pelican")!.bottom;
      const gap = gapBelowWord();

      wheelScroll(list, 60);
      await vi.waitFor(() => {
        expect(isShown(selectionPopover())).toBe(true);
        expect(Math.abs(gapBelowWord() - gap)).toBeLessThanOrEqual(1);
      }, AFTER_SCROLL);

      // Out of view the actions hide, and they come back with the text.
      const scrolledAway =
        wordRect("message-51", "pelican")!.top - list.getBoundingClientRect().top;
      wheelScroll(list, scrolledAway + 120);
      await vi.waitFor(() => {
        expect(selectionPopover()).not.toBeNull();
        expect(isShown(selectionPopover())).toBe(false);
      }, AFTER_SCROLL);
      wheelScroll(list, -(scrolledAway + 120));
      await vi.waitFor(() => {
        expect(isShown(selectionPopover())).toBe(true);
        expect(Math.abs(gapBelowWord() - gap)).toBeLessThanOrEqual(1);
      }, AFTER_SCROLL);

      // Clearing the selection takes the actions away.
      window.getSelection()!.removeAllRanges();
      await vi.waitFor(() => expect(selectionPopover()).toBeNull());
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the selection and its actions when the list moves the text's row, unless the reader moved on", async () => {
    const { screen } = await renderLongChat();
    try {
      dragSelectWord("message-51", "pelican");
      await vi.waitFor(() => expect(isShown(selectionPopover())).toBe(true));
      const gapBelowWord = () =>
        selectionPopover()!.getBoundingClientRect().top - wordRect("message-51", "pelican")!.bottom;
      const gap = gapBelowWord();

      // The list keeps its rows' elements in order by moving them, which a
      // scroll can set off. A move collapses every range inside the row, the
      // page's selection too, and nothing says so.
      const moveRow = () => {
        const row = rowElement("message-51");
        row.parentElement!.moveBefore(row, null);
      };
      const expectSelectionBack = () =>
        vi.waitFor(() => {
          expect(window.getSelection()!.toString()).toBe("pelican");
          expect(isShown(selectionPopover())).toBe(true);
          expect(Math.abs(gapBelowWord() - gap)).toBeLessThanOrEqual(1);
        }, AFTER_SCROLL);
      moveRow();
      await expectSelectionBack();

      // An edit inside the message in the same moment as the move.
      const body = document.querySelector<HTMLElement>(
        '[data-transcript-message-body="true"][data-transcript-message-id="message-51"]',
      )!;
      const edit = document.createTextNode("");
      body.append(edit);
      edit.remove();
      moveRow();
      await expectSelectionBack();

      // A click elsewhere before the next frame is the reader's: the actions go.
      moveRow();
      const elsewhere = document
        .createTreeWalker(
          document.querySelector('[data-message-id="message-52"]')!,
          NodeFilter.SHOW_TEXT,
        )
        .nextNode()!;
      window.getSelection()!.collapse(elsewhere, 0);
      await vi.waitFor(() => expect(selectionPopover()).toBeNull());
      await nextFrames();
      expect(window.getSelection()!.isCollapsed).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps a note in progress, and its highlight, while the list redraws the text", async () => {
    const onAddTranscriptHighlightContext = vi.fn();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { screen, list } = await renderLongChat(onAddTranscriptHighlightContext);
    try {
      dragSelectWord("message-51", "pelican");
      // The actions show before the clock stops: with it stopped, nothing that
      // waits on a timer could bring them back, and the click below would wait
      // out its whole timeout for a button that never shows.
      await vi.waitFor(
        () =>
          expect(
            isShown(selectionPopover()),
            `selection "${window.getSelection()?.toString()}", actions ${selectionPopover() ? "hidden" : "absent"}`,
          ).toBe(true),
        { timeout: 5_000 },
      );
      // A copy closes the actions a moment later; a note opened in that
      // moment must outlive it. The clock holds still until the note is open:
      // each click is a round trip to the browser driver, which on a busy
      // machine takes longer than that moment.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await page.getByRole("button", { name: "Copy selected text" }).click();
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("pelican"));
        await page.getByRole("button", { name: "Add note" }).click();
        const noteInput = page.getByPlaceholder("Add context for this highlight");
        await userEvent.fill(noteInput, "Check this bird");
        await vi.advanceTimersByTimeAsync(1_000);
        // React draws what the timers did on its next turn.
        await nextFrames();
        expect(selectionPopover()).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }

      // Far enough away that the list drops the message's row. One jump can
      // be served from slots the list has spare, so climb a step at a time:
      // the rows brought in on the way outnumber the slots, and the list
      // reuses the farthest row's slot first.
      for (let step = 0; step < 100 && list.scrollTop > 0; step += 1) {
        list.scrollTop = Math.max(0, list.scrollTop - 200);
        await nextFrames(2);
      }
      await vi.waitFor(
        () => {
          expect(document.querySelector('[data-transcript-message-id="message-51"]')).toBeNull();
        },
        { timeout: 5_000 },
      );
      const listRect = list.getBoundingClientRect();
      const pinned = selectionPopover()!.getBoundingClientRect();
      expect(isShown(selectionPopover())).toBe(true);
      expect(pinned.top).toBeGreaterThanOrEqual(listRect.top);
      expect(pinned.bottom).toBeLessThanOrEqual(listRect.bottom);

      // Back again, the highlight finds the word in the redrawn row.
      await scrollPelicanIntoView(list, 200);
      await vi.waitFor(
        () => {
          const word = wordRect("message-51", "pelican")!;
          const highlightRect = document.querySelector<HTMLElement>(".transcript-note-highlight")!;
          expect(isShown(highlightRect)).toBe(true);
          const highlight = highlightRect.getBoundingClientRect();
          expect(Math.abs(highlight.left - word.left)).toBeLessThanOrEqual(1);
          expect(highlight.top).toBeLessThanOrEqual(word.top + 1);
          expect(highlight.bottom).toBeGreaterThanOrEqual(word.bottom - 1);
        },
        { timeout: 5_000 },
      );

      await page.getByRole("button", { name: "Add", exact: true }).click();
      expect(onAddTranscriptHighlightContext).toHaveBeenCalledWith({
        sourceMessageId: "message-51",
        sourceRole: "assistant",
        selectedText: "pelican",
        note: "Check this bird",
      });
      await vi.waitFor(() => expect(selectionPopover()).toBeNull());
    } finally {
      await screen.unmount();
    }
  });
});
async function waitForProductionStyles() {
  await vi.waitFor(() =>
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe(""),
  );
  await document.fonts.ready;
}

const riseAgents = new Map(
  ["Opus", "Astra", "Neon"].map((name, i) => [
    i ? "agent" + i : "primary",
    {
      name,
      modelName: name,
      role: null,
      left: false,
      guest: false,
      reasoning: name === "Astra" ? "High" : null,
      entry: undefined,
    },
  ]),
);
// Two reviews asked by the main agent, or two side questions you asked.
// `said` is what each has written so far while it works.
function reviewViews(
  count: number,
  kind: "review" | "ask" = "review",
  said: ReadonlyArray<string> = [],
): SideAnswerView[] {
  return [1, 2].map((i) => {
    const id = SideTurnId.make("test-" + i);
    const participantId = ThreadParticipantId.make("agent" + i);
    const askedBy = kind === "review" ? { participantId: null } : null;
    const done = i <= count;
    const asked = {
      ...chatMessage("question-" + i, "user", "Check the timeout for races.", 85),
      sideTurnId: id,
      participantId,
    };
    const question =
      kind === "ask"
        ? asked
        : {
            ...asked,
            requestKind: "review" as const,
            fromAgent: { participantId: null },
            reviewInput: {
              batchId: CommandId.make("two"),
              basis: {
                kind: "uncommitted" as const,
                files: 2,
                capturedAt: "2026-04-13T12:00:05.000Z",
                truncated: false,
              },
              diff: "+test",
            },
          };
    const answer = done
      ? {
          ...chatMessage(
            "answer-" + i,
            "assistant",
            i === 1
              ? "A delayed timer fires twice.\n\nTest the pelican case."
              : "The cleanup looks good.",
            92,
          ),
          sideTurnId: id,
          participantId,
        }
      : said[i - 1]
        ? {
            ...chatMessage("answer-" + i, "assistant", said[i - 1]!, 88),
            streaming: true,
            sideTurnId: id,
            participantId,
          }
        : null;
    return {
      sideTurnId: id,
      participantId,
      askedBy,
      question,
      answer,
      kind,
      steps: [],
      state: done ? "answered" : "answering",
      error: null,
    };
  });
}
const riseWork: WorkLogEntry = {
  id: "work-land",
  createdAt: chatMessage("step", "assistant", "", 88).createdAt,
  turnId: ACTIVE_TURN_ID,
  label: "Read file",
  detail: "src/timer.ts",
  tone: "tool",
  executionState: "completed",
  activityKind: "tool.completed",
  itemType: "dynamic_tool_call",
  toolTitle: "Read file",
};
const riseEntries: TimelineEntry[] = [
  ...messageEntries(
    Array.from({ length: 80 }, (_, i) =>
      chatMessage(
        "prior-" + i,
        i % 2 ? "user" : "assistant",
        i === 22 ? "Please prioritize the timeout" : FILLER,
        i,
      ),
    ),
  ),
  { id: riseWork.id, kind: "work", entry: riseWork, createdAt: riseWork.createdAt },
];
function RiseList({
  count,
  stop,
  kind = "review",
  said,
  waiting = false,
}: {
  count: number;
  stop: (id: SideTurnId) => void;
  kind?: "review" | "ask";
  said?: ReadonlyArray<string>;
  waiting?: boolean;
}) {
  const [props] = useState(buildProps);
  const [atEnd, setAtEnd] = useState(true);
  const views = reviewViews(count, kind, said);
  const { column, pending, visible, changed, unseen, setFollowing } = useSideRise(
    "test",
    views,
    riseEntries,
    props.listRef,
  );
  return (
    <div
      ref={column}
      className="@container/side-chat relative flex flex-col"
      style={{ height: 520, width: 700 }}
    >
      <div className="relative min-h-0 flex-1">
        <MessagesTimeline
          {...props}
          onIsAtEndChange={setAtEnd}
          timelineEntries={riseEntries}
          roomAgents={riseAgents}
          sideAnswers={views}
          pendingSideTurnIds={pending}
          onSideFollowingChange={setFollowing}
        />
        {(!atEnd || unseen.length > 0) && (
          <ScrollToBottomButton
            views={unseen}
            agents={riseAgents}
            onClick={() => void props.listRef.current?.scrollToEnd({ animated: false })}
          />
        )}
      </div>
      <div className="flow-root">
        {" "}
        {visible.size > 0 && (
          <SideBox
            views={views}
            agents={riseAgents}
            timestampFormat="24-hour"
            names={null}
            stop={stop}
            visible={visible}
            waiting={waiting}
            changed={changed}
          />
        )}
      </div>
      <div data-test-composer="" className="h-8 shrink-0" />{" "}
    </div>
  );
}

describe("side arrivals on the real list", () => {
  const stopWatchers = new Set<() => void>();
  afterEach(async () => {
    for (const stop of stopWatchers) stop();
    stopWatchers.clear();
    vi.restoreAllMocks();
    useChatFindStore.setState({ available: false, open: false, query: "" });
    queryClient.clear();
    await resetTestPage();
  });
  /** Moves the pointer off the box, onto the composer. The chat is no place for
   *  it: Playwright scrolls the list when its first try at a row is blocked,
   *  which reads as the reader leaving the end, and no row slides after that. */
  const leaveBox = () => userEvent.hover(document.querySelector("[data-test-composer]")!);
  async function start(count = 0, kind: "review" | "ask" = "review") {
    await waitForProductionStyles();
    const stop = vi.fn();
    const renderList = (n: number, props: Partial<ComponentProps<typeof RiseList>> = {}) => (
      <RiseList count={n} stop={stop} kind={kind} {...props} />
    );
    const screen = await renderTimeline(renderList(count));
    const list = document.querySelector<HTMLElement>("[data-chat-messages-list]")!;
    await leaveBox();
    await waitForListToSettle(list);
    return {
      stop,
      list,
      finish: (n: number) => screen.rerender(renderList(n)),
      show: (n: number, props: Partial<ComponentProps<typeof RiseList>>) =>
        screen.rerender(renderList(n, props)),
      close: () => screen.unmount(),
    };
  }
  const arrival = '[data-timeline-row-kind="review-arrival"]';
  /** The row right above the reviews that land. */
  const lastStep = () => document.querySelector<HTMLElement>('[data-feed-tail="true"]')!;
  const box = () => document.querySelector<HTMLElement>("[data-side-box]");
  const line = () => box()?.querySelector<HTMLButtonElement>("[data-side-line]") ?? null;
  /** Opens the one line into a row for each, then moves the pointer off it. */
  const openLine = async () => {
    await userEvent.click(line()!);
    await leaveBox();
    expect(line()?.getAttribute("aria-expanded")).toBe("true");
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitForRiseToFinish = async () => {
    await vi.waitFor(() => {
      expect(document.querySelector("[data-side-flight],[data-side-shell]")).toBeNull();
      expect(document.getAnimations().filter((a) => a.id === "side-rise")).toHaveLength(0);
    }, FIND_JUMP_WAIT);
    await nextFrames(2);
  };
  it("shows a reviewer's reasoning level by its name", async () => {
    const test = await start();
    try {
      await openLine();
      const names = [...box()!.querySelectorAll(".side-name")].map((name) => name.textContent);
      expect(names).toEqual(["Astra·High", "Neon"]);
    } finally {
      await test.close();
    }
  });
  it("ends a landed row's branch at the edge of its hover backing", async () => {
    const test = await start();
    try {
      await test.finish(1);
      await vi.waitFor(
        () => expect(document.querySelector(arrival + " [data-side-branch]")).toBeTruthy(),
        { timeout: 4000 },
      );
      const row = document.querySelector<HTMLElement>(arrival + " [data-side-summary]")!;
      const backing =
        row.getBoundingClientRect().left +
        parseFloat(getComputedStyle(row.querySelector("button")!, "::before").left);
      const branch = document.querySelector(arrival + " [data-side-branch]")!;
      expect(backing).toBeLessThan(row.getBoundingClientRect().left);
      expect(branch.getBoundingClientRect().right).toBeCloseTo(backing, 0);
    } finally {
      await test.close();
    }
  });
  it("keeps any number of reviews to the height of one", async () => {
    const test = await start();
    try {
      expect(line()?.textContent).toMatch(/^2 reviews for Opus(Astra|Neon): Starting/u);
      expect(box()?.querySelectorAll("[data-side-seat]")).toHaveLength(0);
      const height = box()!.getBoundingClientRect().height;
      expect(height).toBeLessThan(40);
      await test.finish(1);
      // Its result takes the line before it leaves for the chat.
      expect(line()?.textContent).toContain("Astra: Reviewed · A delayed timer fires twice.");
      await vi.waitFor(() => expect(document.querySelector(arrival)).toBeTruthy(), FIND_JUMP_WAIT);
      await waitForRiseToFinish();
      expect(line()).toBeNull();
      expect(box()?.querySelector(".side-name")?.textContent).toBe("Neon");
      expect(box()!.getBoundingClientRect().height).toBe(height);
    } finally {
      await test.close();
    }
  });
  it("keeps the end of the chat in view as the box opens and closes", async () => {
    const test = await start();
    const gap = () => test.list.scrollHeight - test.list.scrollTop - test.list.clientHeight;
    try {
      const folded = box()!.getBoundingClientRect().height;
      const said = ["The timer is set twice.", ""];
      await test.show(0, { said, waiting: true });
      await vi.waitFor(() =>
        expect(box()!.getBoundingClientRect().height).toBeGreaterThan(folded + 20),
      );
      await waitForListToSettle(test.list);
      expect(gap()).toBeLessThanOrEqual(1);
      await test.show(2, { waiting: false });
      await vi.waitFor(() => expect(document.querySelectorAll(arrival)).toHaveLength(2), {
        timeout: 5000,
      });
      await waitForRiseToFinish();
      expect(box()).toBeNull();
      expect(gap()).toBeLessThanOrEqual(1);
    } finally {
      await test.close();
    }
  });
  it("fits the box to a shorter note without moving the chat", async () => {
    const test = await start();
    const long = "The first timer is set again before the second one has been cleared ".repeat(5);
    const height = () => box()!.getBoundingClientRect().height;
    const lastRow = () => lastStep().getBoundingClientRect().top;
    try {
      const folded = height();
      await test.show(0, { said: [long + "and fires twice.", ""], waiting: true });
      // Three lines of it, and the step is up in the row.
      await vi.waitFor(() => expect(height()).toBeCloseTo(folded + 3 * 19 + 6, 0));
      expect(getComputedStyle(box()!.querySelector(".side-step")!).display).toBe("block");
      await waitForListToSettle(test.list);
      const row = lastRow();
      await test.show(0, { said: ["The names match.", ""], waiting: true });
      await vi.waitFor(() => expect(height()).toBeCloseTo(folded + 19 + 6, 0), 5000);
      await waitForListToSettle(test.list);
      expect(lastRow()).toBeCloseTo(row, 0);
    } finally {
      await test.close();
    }
  });
  it("gives each reviewer a turn on the line", async () => {
    const setInterval = window.setInterval.bind(window);
    const turns = vi
      .spyOn(window, "setInterval")
      .mockImplementation(((run: () => void, ms: number) =>
        setInterval(run, ms === 4000 ? 200 : ms)) as typeof window.setInterval);
    const test = await start();
    try {
      expect(turns.mock.calls.some(([, ms]) => ms === 4000)).toBe(true);
      const said = new Set<string>();
      await vi.waitFor(
        () => {
          said.add(/(Astra|Neon): Starting/u.exec(line()!.textContent)![1]!);
          expect([...said].toSorted()).toEqual(["Astra", "Neon"]);
        },
        { interval: 40 },
      );
    } finally {
      await test.close();
    }
  });
  describe("with another review starting", () => {
    const stop = vi.fn();
    const renderBox = (
      count: number,
      kinds: ReadonlyArray<SideAnswerView> = reviewViews(0),
      waiting = false,
    ) => (
      <div className="flex flex-col justify-end" style={{ width: 700, height: 300 }}>
        <SideBox
          views={kinds.slice(0, count)}
          visible={new Set(kinds.map((view) => view.sideTurnId))}
          agents={riseAgents}
          names={null}
          timestampFormat="24-hour"
          stop={stop}
          waiting={waiting}
          changed={vi.fn()}
        />
        <button type="button">Elsewhere</button>
      </div>
    );
    const seat = () => box()!.querySelector<HTMLElement>("[data-side-summary]")!;
    async function open(count: number) {
      await waitForProductionStyles();
      stop.mockClear();
      const screen = await renderTimeline(renderBox(count));
      await userEvent.hover(page.getByRole("button", { name: "Elsewhere" }));
      return screen;
    }
    it("leaves the rows under the pointer alone until it moves away", async () => {
      const screen = await open(1);
      try {
        const button = seat().querySelector<HTMLElement>(".side-stop")!;
        await userEvent.hover(button);
        const before = button.getBoundingClientRect();
        await screen.rerender(renderBox(2));
        expect(button.getBoundingClientRect()).toEqual(before);
        await userEvent.click(button);
        expect(stop).toHaveBeenCalledExactlyOnceWith("test-1");
        await userEvent.hover(page.getByRole("button", { name: "Elsewhere" }));
        await vi.waitFor(() => expect(line()?.textContent).toMatch(/^2 reviews/u));
        expect(line()?.getAttribute("aria-expanded")).toBe("false");
      } finally {
        await screen.unmount();
      }
    });
    it("keeps the row that has keyboard focus", async () => {
      const screen = await open(1);
      try {
        await userEvent.tab();
        const focused = seat().querySelector("button");
        expect(document.activeElement).toBe(focused);
        await screen.rerender(renderBox(2));
        expect(line()?.getAttribute("aria-expanded")).toBe("true");
        expect(document.activeElement).toBe(focused);
      } finally {
        await screen.unmount();
      }
    });
    it("folds a new pair even if the last one was open", async () => {
      const screen = await open(2);
      try {
        await userEvent.click(line()!);
        await userEvent.hover(page.getByRole("button", { name: "Elsewhere" }));
        expect(line()?.getAttribute("aria-expanded")).toBe("true");
        await screen.rerender(renderBox(1));
        expect(line()).toBeNull();
        await screen.rerender(renderBox(2));
        expect(line()?.getAttribute("aria-expanded")).toBe("false");
      } finally {
        await screen.unmount();
      }
    });
    it("opens the row when a finger lands on the hidden Stop", async () => {
      const screen = await open(1);
      try {
        seat()
          .querySelector(".side-stop")!
          .dispatchEvent(new PointerEvent("click", { bubbles: true, pointerType: "touch" }));
        await expect.element(page.getByText("Independent review for Opus")).toBeVisible();
        expect(stop).not.toHaveBeenCalled();
      } finally {
        await screen.unmount();
      }
    });
    it("shows what a reviewer last said while the chat waits on it", async () => {
      const said = ["The timer is set twice. Now I'll read the cle", "The names match."];
      const live = reviewViews(0, "review", said);
      const peek = () => box()!.querySelector<HTMLElement>("[data-side-peek][data-open]");
      const tail = () => getComputedStyle(box()!.querySelector(".side-words")!).display;
      const screen = await renderTimeline(renderBox(1, live, true));
      try {
        await userEvent.hover(page.getByRole("button", { name: "Elsewhere" }));
        await vi.waitFor(() => expect(peek()?.textContent).toBe("The timer is set twice.Thinking"));
        expect(tail()).toBe("none");
        // The agent went back to work. The box folds once no pointer is on it.
        await userEvent.hover(box()!);
        await screen.rerender(renderBox(1, live, false));
        expect(peek()).not.toBeNull();
        await userEvent.hover(page.getByRole("button", { name: "Elsewhere" }));
        await vi.waitFor(() => expect(peek()).toBeNull());
        expect(tail()).not.toBe("none");
        await vi.waitFor(() => expect(box()!.getBoundingClientRect().height).toBeLessThan(40));
        // A stopped one says so.
        await screen.rerender(renderBox(1, [{ ...live[0]!, state: "stopping" }], true));
        await vi.waitFor(() => expect(peek()?.textContent).toMatch(/Stopping$/u));
        // Two share the one row, and the note says whose it is.
        await screen.rerender(renderBox(2, live, true));
        await vi.waitFor(() => expect(peek()?.textContent).toMatch(/^Astra The timer/u));
        await vi.waitFor(() => expect(peek()?.textContent).toMatch(/^Neon The names match/u), 4000);
        // A result shows even though its agent is already back at work.
        await screen.rerender(renderBox(1, reviewViews(1), false));
        expect(peek()?.textContent).toBe(
          "Reviewed · A delayed timer fires twice.Handing it to Opus",
        );
        // Opened, the row has all of it.
        await userEvent.click(seat().querySelector("button")!);
        expect(box()!.querySelector("[data-side-peek]")).toBeNull();
      } finally {
        await screen.unmount();
      }
    });
    it("shows your own answer before a review that waits for its caller", async () => {
      const [review] = reviewViews(2);
      const [, answer] = reviewViews(2, "ask");
      const screen = await renderTimeline(renderBox(2, [review!, answer!]));
      try {
        expect(line()?.textContent).toMatch(
          /^1 review, 1 questionNeon: Answered · The cleanup looks good/u,
        );
      } finally {
        await screen.unmount();
      }
    });
  });
  it("folds the rows and an open one back into the line", async () => {
    const test = await start();
    try {
      await openLine();
      await page.getByRole("button", { name: /^Astra.*Starting/u }).click();
      await expect.element(page.getByText("Independent review for Opus")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Request" })).toBeVisible();
      await userEvent.click(line()!);
      expect(line()?.getAttribute("aria-expanded")).toBe("false");
      expect(box()?.querySelectorAll("[data-side-seat]")).toHaveLength(0);
      await openLine();
      expect(page.getByText("Independent review for Opus").elements()).toHaveLength(0);
    } finally {
      await test.close();
    }
  });
  it("puts Stop where the clock was while a row is pointed at", async () => {
    const test = await start();
    try {
      await openLine();
      const row = box()!.querySelector<HTMLElement>("[data-side-summary]")!;
      const stop = row.querySelector<HTMLElement>(".side-stop")!;
      const clock = row.querySelector<HTMLElement>(".font-mono")!;
      const before = row.getBoundingClientRect();
      const seen = (element: HTMLElement) => getComputedStyle(element).opacity;
      expect([seen(stop), seen(clock)]).toEqual(["0", "1"]);
      await userEvent.hover(row.querySelector<HTMLElement>(".side-name")!);
      await vi.waitFor(() => expect([seen(stop), seen(clock)]).toEqual(["1", "0"]));
      expect(row.getBoundingClientRect()).toEqual(before);
      // Stop covers no more than the clock it stands in for.
      const tail = row.querySelector(".side-tail")!.getBoundingClientRect();
      expect(stop.getBoundingClientRect().left).toBeGreaterThanOrEqual(tail.right);
    } finally {
      await test.close();
    }
  });
  it("stops only the selected live reviewer", async () => {
    const test = await start();
    try {
      await openLine();
      expect(box()?.querySelectorAll("[data-side-seat]")).toHaveLength(2);
      await userEvent.hover(box()!.querySelector('[data-side-seat="test-2"] .side-name')!);
      await page.getByRole("button", { name: "Stop review by Neon" }).click();
      expect(test.stop).toHaveBeenCalledExactlyOnceWith("test-2");
    } finally {
      await test.close();
    }
  });
  it("stops a reviewer from its open row", async () => {
    const test = await start();
    try {
      await openLine();
      await page.getByRole("button", { name: /^Astra.*Starting/u }).click();
      const stop = page.getByRole("button", { name: "Stop review by Astra" });
      expect(stop.elements()).toHaveLength(1);
      await stop.click();
      expect(test.stop).toHaveBeenCalledExactlyOnceWith("test-1");
    } finally {
      await test.close();
    }
  });
  // At the steepest point the easing curve covers 0.61 / 0.215 times
  // the linear distance. A busy browser can skip refreshes, or spend the
  // whole slide on one late frame, so don't count the positions it painted.
  // A jump between frames less than about 100ms apart still fails.
  function expectEased(points: number[], times: number[]) {
    const distance = Math.abs(points.at(-1)! - points[0]!);
    expect(distance).toBeGreaterThan(1);
    for (let i = 1; i < points.length; i++) {
      const elapsed = times[i]! - times[i - 1]!;
      const limit = (distance * (0.61 / 0.215) * elapsed) / 300;
      expect(
        Math.abs(points[i]! - points[i - 1]!),
        JSON.stringify({ points, times, i }),
      ).toBeLessThanOrEqual(limit + 1);
    }
  }
  // Measuring a descendant alone misses a transform cropped by the list's
  // paint containment. Check the clip, hit target and composer seam every frame.
  function watchLanding(list: HTMLElement) {
    const work = lastStep();
    const composer = document.querySelector<HTMLElement>("[data-test-composer]")!;
    const lower = box()!.querySelector<HTMLElement>('[data-side-seat="test-2"]');
    const initialLower = lower?.getBoundingClientRect().top ?? 0;
    const hiddenTop = box()!.scrollTop;
    const header = () => document.querySelector<HTMLElement>("[data-side-header]");
    const headerText = header()?.querySelector(".font-semibold")?.textContent;
    const headerInset = header()
      ? header()!.getBoundingClientRect().top - box()!.getBoundingClientRect().top
      : 0;
    const times: number[] = [];
    const initialBottom = composer.getBoundingClientRect().top;
    const failures = new Set<string>();
    const points: number[] = [];
    let moves = 0;
    // What the list and the box were doing, for a failure only CI shows.
    const states: string[] = [];
    const sample = () => {
      points.push(work.getBoundingClientRect().top);
      times.push(Number(document.timeline.currentTime));
      const state = JSON.stringify({
        toEnd: list.scrollHeight - list.clientHeight - list.scrollTop,
        list: list.clientHeight,
        content: list.scrollHeight,
        box: box()?.getBoundingClientRect().height,
        pointed: box()?.matches(":hover"),
        jump: document.querySelector("[data-side-bottom]") !== null,
        flights: document.querySelectorAll("[data-side-flight]").length,
        rises: document.getAnimations().filter((a) => a.id === "side-rise").length,
      });
      if (!states.at(-1)?.endsWith(state)) states.push(times.at(-1) + " " + state);
      const bounds = list.getBoundingClientRect();
      for (const clone of document.querySelectorAll<HTMLElement>("[data-side-flight]")) {
        const target = list.querySelector<HTMLElement>(
          `[data-timeline-row-id="review-arrival:${clone.dataset.sideFlight}"] [data-side-summary]`,
        );
        if (
          target &&
          Number(getComputedStyle(clone).opacity) > 0 &&
          Number(getComputedStyle(target).opacity) > 0
        )
          failures.add("duplicate result");
      }
      const panel = box();
      const shell = document.querySelector("[data-side-shell]");
      const edge = (panel ?? shell)?.getBoundingClientRect();
      const bottom = composer.getBoundingClientRect().top;
      if (bottom !== initialBottom || (edge && Math.abs(edge.bottom - bottom) > 0.1))
        failures.add("detached box");
      if (shell && getComputedStyle(shell).overflow !== "hidden") failures.add("unclipped shell");
      // The line goes down with the box, still where it was in it. One row
      // left on its own has no line over it.
      const top = header()?.getBoundingClientRect().top;
      const parent = shell?.firstElementChild ?? panel;
      if (shell && headerText && !shell.textContent?.includes(headerText))
        failures.add("empty closing shell");
      if (top !== undefined && parent && !hiddenTop) {
        if (Math.abs(top - parent.getBoundingClientRect().top - headerInset) > 1)
          failures.add("header left the top edge");
      }
      if (
        panel &&
        lower?.isConnected &&
        Math.abs(lower.getBoundingClientRect().top - initialLower) > 0.1
      )
        failures.add("lower row moved");
      for (const row of list.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
        const r = row.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        if (!r.height || y < bounds.top || y >= Math.min(bounds.bottom, edge?.top ?? bottom))
          continue;
        if (!document.elementsFromPoint(x, y).some((element) => row.contains(element)))
          failures.add("clipped " + row.dataset.timelineRowId);
        for (
          let element: HTMLElement | null = row;
          element && element !== list;
          element = element.parentElement
        ) {
          if (
            !element
              .getAnimations()
              .some(
                (a) =>
                  a.id === "side-rise" &&
                  (a.effect as KeyframeEffect).getKeyframes().some((f) => f.transform),
              )
          )
            continue;
          moves++;
          if (
            getComputedStyle(element).position !== "absolute" ||
            !element.style.contain.includes("paint")
          )
            failures.add("moved inside the clip");
        }
      }
    };
    sample();
    const end = readAfterEachPaint(sample);
    stopWatchers.add(end);
    return () => {
      end();
      stopWatchers.delete(end);
      expect(points.length).toBeGreaterThan(10);
      expect([...failures]).toEqual([]);
      expect(moves, [points.join(), times.join(), ...states].join("\n")).toBeGreaterThan(0);
      return { points, times };
    };
  }
  // How far the chat moves as each lands: up by the new row, down by what the
  // box gives back. Open, the box gives back the first row and the line.
  it.each([
    { layout: "folded", moves: [-36, 2] },
    { layout: "open", moves: [24, 2] },
    { layout: "capped", moves: [-1, 2] },
  ])("paints every row through a swap and the box closing ($layout)", async ({ layout, moves }) => {
    const test = await start();
    try {
      if (layout !== "folded") await openLine();
      if (layout === "capped") {
        box()!.style.maxHeight = "73px";
        box()!.scrollTop = box()!.scrollHeight;
        await waitForListToSettle(test.list);
      }
      for (const [index, move] of moves.entries()) {
        const count = index + 1;
        const finish = watchLanding(test.list);
        await test.finish(count);
        await vi.waitFor(() => {
          expect(document.querySelectorAll(arrival)).toHaveLength(count);
          expect(document.querySelectorAll("[data-side-branch]")).toHaveLength(count);
          expect(document.querySelector("[data-side-flight],[data-side-shell]")).toBeNull();
          expect(document.getAnimations().filter((a) => a.id === "side-rise")).toHaveLength(0);
        }, FIND_JUMP_WAIT);
        await nextFrames(2);
        const { points, times } = finish();
        expect(points.at(-1)! - points[0]!, points.join(",")).toBeCloseTo(move, 0);
        if (Math.abs(move) > 2) expectEased(points, times);
        else expect(Math.max(...points) - Math.min(...points), points.join(",")).toBeLessThan(3);
      }
    } finally {
      await test.close();
    }
  });
  it("publishes simultaneous reviews together in box order", async () => {
    const test = await start();
    try {
      const finish = watchLanding(test.list);
      await test.finish(2);
      expect(line()?.textContent).toContain("2 reviews for Opus");
      expect(document.querySelector(arrival)).toBeNull();
      await vi.waitFor(
        () => expect(document.querySelectorAll("[data-side-flight]")).toHaveLength(2),
        { ...FIND_JUMP_WAIT, interval: 20 },
      );
      expect(box()).toBeNull();
      const rows = [...document.querySelectorAll(arrival)];
      expect(rows.map((r) => r.getAttribute("data-timeline-row-id"))).toEqual([
        "review-arrival:test-1",
        "review-arrival:test-2",
      ]);
      expect(getComputedStyle(rows[0]!.querySelector("[data-side-summary]")!).opacity).toBe("0");
      // The second flight runs 110ms stagger + 340ms rise after its first painted
      // frame, and playRise cleans up at 690ms. A busy runner can outlast a fixed wait.
      await waitForRiseToFinish();
      const { points, times } = finish();
      expectEased(points, times);
    } finally {
      await test.close();
    }
  });
  it.each(["near the top", "midway"])(
    "counts unseen reviews without moving the reader %s and tints them at the end",
    async (place) => {
      const test = await start();
      let stopReading: (() => void) | undefined;
      try {
        const measured = place === "near the top";
        wheelScroll(test.list, measured ? 320 - test.list.scrollTop : -1800);
        await waitForListToSettle(test.list);
        // Once every preceding row is measured, the raw offset must hold too.
        // Farther down, LegendList adjusts it as it revises estimates above
        // the viewport. In either case the same text must stay in place.
        const before = test.list.scrollTop;
        const bounds = test.list.getBoundingClientRect();
        const anchor = [...test.list.querySelectorAll<HTMLElement>("[data-timeline-row-id]")].find(
          (el) => {
            const r = el.getBoundingClientRect();
            return r.top >= bounds.top && r.bottom <= bounds.bottom;
          },
        )!;
        const key = anchor.dataset.timelineRowId;
        const top = anchor.getBoundingClientRect().top;
        const shifts: number[] = [];
        const offsets: number[] = [];
        const button = document.querySelector<HTMLButtonElement>("[data-side-bottom]")!;
        const failures = new Set<string>();
        const widths: number[] = [];
        const resizes: KeyframeEffect[] = [];
        const sampleButton = () => {
          if (!resizes.length) {
            const effect = button.getAnimations().find((a) => a.id === "side-rise")?.effect;
            if (effect instanceof KeyframeEffect) resizes.push(new KeyframeEffect(effect));
          }
          const style = getComputedStyle(button);
          const rect = button.getBoundingClientRect();
          const icon = button.querySelector(":scope > svg")!.getBoundingClientRect();
          widths.push(rect.width);
          if (style.transform !== "none" || style.scale !== "none") failures.add("scaled button");
          if (
            rect.height !== 32 ||
            rect.width < 32 ||
            [
              style.borderTopLeftRadius,
              style.borderTopRightRadius,
              style.borderBottomLeftRadius,
              style.borderBottomRightRadius,
            ].some((radius) => parseFloat(radius) < 16)
          )
            failures.add("lost round ends");
          if (
            icon.width !== 16 ||
            icon.height !== 16 ||
            Math.abs(rect.right - icon.right - 8) > 0.1
          )
            failures.add("deformed chevron");
          const label = button.querySelector("[data-unseen-replies]");
          if (
            label &&
            (getComputedStyle(label).whiteSpace !== "nowrap" ||
              getComputedStyle(label).overflow !== "hidden")
          )
            failures.add("unclipped label");
          const flight = document.querySelector<HTMLElement>("[data-side-flight]");
          if (flight) {
            const opacity = Number(getComputedStyle(flight).opacity);
            if (opacity > 0 && opacity < 1 && flight.getBoundingClientRect().width > rect.width + 1)
              failures.add("clone overhang");
          }
        };
        stopReading = readAfterEachPaint(() => {
          sampleButton();
          const row = test.list.querySelector(`[data-timeline-row-id="${key}"]`);
          shifts.push(Math.abs((row?.getBoundingClientRect().top ?? Infinity) - top));
          offsets.push(test.list.scrollTop);
        });
        for (const count of [1, 2]) {
          widths.length = 0;
          resizes.length = 0;
          sampleButton();
          await test.finish(count);
          await vi.waitFor(
            () =>
              expect(document.querySelector("[data-side-bottom]")?.textContent).toContain(
                count === 1 ? "A delayed timer" : "2 new reviews",
              ),
            { timeout: 2500 },
          );
          expect(document.querySelector("[data-side-bottom]")?.getAttribute("aria-label")).toBe(
            count === 1
              ? "Scroll to bottom, Astra, A delayed timer fires twice."
              : "Scroll to bottom, 2 new reviews",
          );
          await vi.waitFor(
            () => expect(document.querySelector("[data-side-flight]")).toBeNull(),
            FIND_JUMP_WAIT,
          );
          sampleButton();
          expect([...failures]).toEqual([]);
          const direction = count === 1 ? 1 : -1;
          expect((widths.at(-1)! - widths[0]!) * direction).toBeGreaterThan(20);
          expect(
            widths.slice(1).every((w, i) => (w - widths[i]!) * direction >= -0.1),
            widths.join(","),
          ).toBe(true);
          // A busy browser can skip most of the 204ms resize. Also inspect
          // the actual effect between paints at fixed points in both directions.
          const effect = resizes[0];
          if (!effect) throw new Error("Missing button resize animation");
          const replay = new Animation(effect, document.timeline);
          const { delay, duration } = effect.getComputedTiming();
          widths.length = 0;
          for (const fraction of [0, 0.25, 0.5, 0.75]) {
            replay.currentTime = (delay ?? 0) + Number(duration) * fraction;
            sampleButton();
          }
          replay.cancel();
          sampleButton();
          expect([...failures]).toEqual([]);
          expect(widths.slice(1).every((w, i) => (w - widths[i]!) * direction > 0)).toBe(true);
        }
        stopReading();
        stopReading = undefined;
        expect(shifts.length).toBeGreaterThan(10);
        expect(Math.max(...shifts)).toBeLessThanOrEqual(1);
        if (measured) expect(new Set(offsets)).toEqual(new Set([before]));
        document.querySelector<HTMLButtonElement>("[data-side-bottom]")!.click();
        await vi.waitFor(() =>
          expect(document.querySelectorAll(arrival + " .place-arrival-overlay")).toHaveLength(2),
        );
        // The button leaves once the list reports its end, a tick after the tint.
        await vi.waitFor(() => expect(document.querySelector("[data-side-bottom]")).toBeNull());
      } finally {
        stopReading?.();
        await test.close();
      }
    },
  );
  it("cancels the close fade on reentry over the other reviewer", async () => {
    const test = await start();
    try {
      await openLine();
      await userEvent.hover(page.getByRole("button", { name: /Astra.*Starting/u }));
      await test.finish(1);
      await vi.waitFor(() => expect(document.querySelector(arrival)).toBeTruthy(), FIND_JUMP_WAIT);
      const seat = box()!.querySelector<HTMLElement>("[data-side-seat]")!;
      // The fade lasts 180ms, and a pointer move can take longer than that on
      // a busy runner. Hold the hand-off clock so the return lands inside it.
      const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now());
      await leaveBox();
      await vi.waitFor(
        () => expect(seat.getAnimations().some((a) => a.id === "side-close")).toBe(true),
        { interval: 10 },
      );
      await userEvent.hover(page.getByRole("button", { name: /Neon.*Starting/u }));
      await vi.waitFor(
        () => expect(seat.getAnimations().some((a) => a.id === "side-close")).toBe(false),
        { interval: 10 },
      );
      clock.mockRestore();
      await wait(210);
      expect(seat.isConnected).toBe(true);
      expect(getComputedStyle(seat).opacity).toBe("1");
    } finally {
      await test.close();
    }
  });
  it("ignores sticky hover and tap focus on touch screens", async () => {
    const original = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((q) =>
      q.includes("hover: hover") ? original("not all") : original(q),
    );
    const test = await start();
    try {
      await openLine();
      const row = page.getByRole("button", { name: /^Astra.*Starting/u });
      await row.click();
      await row.click();
      await test.finish(2);
      await vi.waitFor(() => expect(box()).toBeNull(), FIND_JUMP_WAIT);
      expect(document.querySelectorAll("[data-side-flight]")).toHaveLength(2);
    } finally {
      await test.close();
    }
  });
  it.each(["window", "column"])("finishes both flights on a %s resize", async (target) => {
    const test = await start();
    try {
      await test.finish(2);
      await vi.waitFor(
        () => expect(document.querySelectorAll("[data-side-flight]")).toHaveLength(2),
        FIND_JUMP_WAIT,
      );
      if (target === "window") window.dispatchEvent(new Event("resize"));
      else {
        document.querySelector<HTMLElement>("[data-test-composer]")!.parentElement!.style.width =
          "600px";
        await nextFrames(2);
      }
      expect(document.querySelector("[data-side-flight]")).toBeNull();
      expect(document.getAnimations().filter((a) => a.id === "side-rise")).toHaveLength(0);
      expect(document.querySelectorAll(arrival)).toHaveLength(2);
    } finally {
      await test.close();
    }
  });
  it("skips travel for reduced motion", async () => {
    const original = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((q) =>
      q.includes("prefers-reduced-motion") ? original("all") : original(q),
    );
    const test = await start();
    try {
      await test.finish(2);
      await vi.waitFor(() => expect(document.querySelectorAll(arrival)).toHaveLength(2), {
        timeout: 2000,
      });
      const effects = document.getAnimations().filter((a) => a.id === "side-rise");
      expect(effects.length).toBeGreaterThan(0);
      for (const a of effects)
        expect((a.effect as KeyframeEffect).getKeyframes().some((f) => f.transform)).toBe(false);
    } finally {
      await test.close();
    }
  });
  it("keeps a find match in place while another review lands", async () => {
    const test = await start(1);
    try {
      await openFind("prioritize");
      await vi.waitFor(
        () => expect(currentFindHighlight()?.text).toBe("prioritize"),
        FIND_JUMP_WAIT,
      );
      await waitForListToSettle(test.list);
      const top = currentFindHighlight()!.rect.top;
      await test.finish(2);
      await vi.waitFor(() => expect(box()).toBeNull(), FIND_JUMP_WAIT);
      await waitForListToSettle(test.list);
      expect(currentFindHighlight()?.rect.top).toBeCloseTo(top, 0);
    } finally {
      await test.close();
    }
  });
  it("leaves a watched result in the box until it closes and loses focus", async () => {
    const test = await start();
    try {
      await openLine();
      const row = page.getByRole("button", { name: /^Astra.*Starting/u });
      await row.click();
      await test.finish(1);
      await vi.waitFor(() => expect(document.querySelector(arrival)).toBeTruthy(), FIND_JUMP_WAIT);
      expect(document.querySelector("[data-side-flight]")).toBeNull();
      const seat = box()!.querySelector<HTMLButtonElement>("[data-side-seat] button")!;
      expect(seat.getAttribute("aria-expanded")).toBe("true");
      seat.click();
      await page.getByRole("button", { name: /^Asked Astra and Neon for reviews/u }).click();
      await vi.waitFor(() => expect(box()?.querySelectorAll("[data-side-seat]")).toHaveLength(1));
    } finally {
      await test.close();
    }
  });
  it("loads finished reviews without a box and opens a match inside one", async () => {
    const test = await start(2);
    try {
      expect(box()).toBeNull();
      expect(document.querySelectorAll(arrival)).toHaveLength(2);
      expect(document.querySelector('[data-timeline-row-id="answer-1"]')).toBeNull();
      await openFind("pelican");
      await vi.waitFor(() => expect(currentFindHighlight()?.text).toBe("pelican"), FIND_JUMP_WAIT);
    } finally {
      await test.close();
    }
  });

  it("opens an agent's folded side question for a match inside it", async () => {
    await waitForProductionStyles();
    const props = buildProps();
    const id = SideTurnId.make("agent-ask");
    const participantId = ThreadParticipantId.make("agent1");
    const askedBy = { participantId: null };
    const lines = [
      "Is the timer safe?",
      "Line two.",
      "Line three.",
      "Line four.",
      "Check the walrus case.",
    ];
    const view: SideAnswerView = {
      sideTurnId: id,
      participantId,
      askedBy,
      kind: "ask",
      question: {
        ...chatMessage("agent-question", "user", lines.join("\n"), 85),
        sideTurnId: id,
        participantId,
        fromAgent: askedBy,
        requestKind: "ask",
      },
      answer: {
        ...chatMessage(
          "agent-answer",
          "assistant",
          "It is safe.\n\nThe pelican case needs a test.",
          92,
        ),
        sideTurnId: id,
        participantId,
      },
      steps: [],
      state: "answered",
      error: null,
    };
    const screen = await renderTimeline(
      <div style={{ height: 520, width: 700 }}>
        <MessagesTimeline
          {...props}
          timelineEntries={riseEntries}
          roomAgents={riseAgents}
          sideAnswers={[view]}
        />
      </div>,
    );
    try {
      const row = () =>
        document.querySelector<HTMLButtonElement>(
          '[data-timeline-row-id="review-arrival:agent-ask"] [data-side-summary] button',
        );
      const step = () =>
        document.querySelector<HTMLButtonElement>("[data-side-question] button[aria-expanded]");
      await vi.waitFor(() => expect(row()?.getAttribute("aria-expanded")).toBe("false"));
      expect(document.querySelector('[data-timeline-row-id="agent-answer"]')).toBeNull();
      await vi.waitFor(() => expect(step()?.getAttribute("aria-expanded")).toBe("false"));
      await openFind("pelican");
      await vi.waitFor(() => {
        expect(row()?.getAttribute("aria-expanded")).toBe("true");
        expect(currentFindHighlight()?.text).toBe("pelican");
      }, FIND_JUMP_WAIT);
      await userEvent.fill(page.getByTestId("chat-find-input"), "walrus");
      await vi.waitFor(() => {
        expect(step()?.getAttribute("aria-expanded")).toBe("true");
        expect(currentFindHighlight()?.text).toBe("walrus");
      }, FIND_JUMP_WAIT);
    } finally {
      await screen.unmount();
    }
  });
  describe("your side questions", () => {
    const toggle = (id: string) =>
      document.querySelector<HTMLButtonElement>(
        `[data-timeline-row-id="review-arrival:${id}"] [data-side-summary] button`,
      );
    // The list paints each row inside its own box (contain: paint), so the
    // link and the note must sit inside their rows to show and take clicks.
    const expectHittable = (element: HTMLElement) => {
      const r = element.getBoundingClientRect();
      expect(r.height).toBeGreaterThanOrEqual(16);
      for (const y of [r.top + 2, r.top + r.height / 2, r.bottom - 2]) {
        const hit = document.elementFromPoint(r.left + r.width / 2, y);
        expect(hit && element.contains(hit), `${element.textContent} at ${y}`).toBe(true);
      }
    };
    it("shows the whole link under an answered question and opens its row from it", async () => {
      const test = await start(1, "ask");
      try {
        await vi.waitFor(() =>
          expect(toggle("test-1")?.getAttribute("aria-expanded")).toBe("true"),
        );
        await userEvent.click(toggle("test-1")!);
        await vi.waitFor(() =>
          expect(toggle("test-1")?.getAttribute("aria-expanded")).toBe("false"),
        );
        const link = page.getByRole("button", { name: "Answered below" });
        await expect.element(link).toBeVisible();
        expectHittable(link.element() as HTMLElement);
        await link.click();
        await vi.waitFor(() =>
          expect(toggle("test-1")?.getAttribute("aria-expanded")).toBe("true"),
        );
      } finally {
        await test.close();
      }
    });
    it("shows the whole note under a question that ended with no answer", async () => {
      await waitForProductionStyles();
      const views = reviewViews(0, "ask").map((view) =>
        view.sideTurnId === "test-1" ? { ...view, state: "stopped" as const } : view,
      );
      const screen = await renderTimeline(
        <div style={{ height: 520, width: 700 }}>
          <MessagesTimeline
            {...buildProps()}
            timelineEntries={riseEntries}
            roomAgents={riseAgents}
            sideAnswers={views}
          />
        </div>,
      );
      try {
        await waitForListToSettle(
          document.querySelector<HTMLElement>("[data-chat-messages-list]")!,
        );
        const note = await vi.waitFor(() => {
          const element = document.querySelector<HTMLElement>(
            '[data-side-answer-status="stopped"]',
          );
          expect(element?.textContent).toBe("Stopped before Astra finished.");
          return element!;
        });
        expectHittable(note);
      } finally {
        await screen.unmount();
      }
    });
    it("lands an answer open on the row it left in the box", async () => {
      const test = await start(0, "ask");
      try {
        expect(line()?.textContent).toMatch(/^2 questions(Astra|Neon): Starting/u);
        expect(document.querySelector("[data-side-answer-status]")).toBeNull();
        const finish = watchLanding(test.list);
        await test.finish(1);
        await vi.waitFor(
          () => expect(document.querySelectorAll("[data-side-flight]")).toHaveLength(1),
          { ...FIND_JUMP_WAIT, interval: 20 },
        );
        await waitForRiseToFinish();
        const { points, times } = finish();
        if (Math.max(...points) - Math.min(...points) > 1) expectEased(points, times);
        expect(document.querySelectorAll(arrival)).toHaveLength(1);
        expect(toggle("test-1")?.getAttribute("aria-expanded")).toBe("true");
        expect(toggle("test-1")?.textContent).toContain("Answered you");
        await expect.element(page.getByText("A delayed timer fires twice.").last()).toBeVisible();
        expect(box()?.querySelectorAll("[data-side-seat]")).toHaveLength(1);
        expect(page.getByText("Answered below").elements()).toHaveLength(1);
        const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
        const copy = document.querySelector<HTMLButtonElement>(
          '[data-message-id="answer-1"] [data-turn-footer] button[aria-label="Copy link"]',
        )!;
        // Hovering the answer while it fades in can make Playwright scroll the
        // chat to reach it, which reads as the reader leaving the end.
        await vi.waitFor(
          () =>
            expect(
              document.getAnimations().filter((a) => a.id === "timeline-entrance"),
            ).toHaveLength(0),
          FIND_JUMP_WAIT,
        );
        await userEvent.hover(page.getByText("Test the pelican case.").last());
        expect(getComputedStyle(copy.closest("[data-timeline-row-id]")!).paddingBottom).toBe("8px");
        expectHittable(copy);
        await userEvent.click(copy);
        expect(writeText).toHaveBeenCalledExactlyOnceWith(
          "A delayed timer fires twice.\n\nTest the pelican case.",
        );
      } finally {
        await test.close();
      }
    });
    it("publishes two side questions that finish together in box order", async () => {
      const test = await start(0, "ask");
      try {
        const finish = watchLanding(test.list);
        await test.finish(2);
        expect(document.querySelector(arrival)).toBeNull();
        await vi.waitFor(
          () => expect(document.querySelectorAll("[data-side-flight]")).toHaveLength(2),
          { ...FIND_JUMP_WAIT, interval: 20 },
        );
        expect(box()).toBeNull();
        expect(
          [...document.querySelectorAll(arrival)].map((r) =>
            r.getAttribute("data-timeline-row-id"),
          ),
        ).toEqual(["review-arrival:test-1", "review-arrival:test-2"]);
        // The flights end about 460ms on, as reviews' do. A busy runner can take longer.
        await waitForRiseToFinish();
        finish();
        expect(toggle("test-2")?.getAttribute("aria-expanded")).toBe("true");
      } finally {
        await test.close();
      }
    });
    it("counts an answer that lands while you read further up", async () => {
      const test = await start(0, "ask");
      let stopReading: (() => void) | undefined;
      try {
        wheelScroll(test.list, -1800);
        await waitForListToSettle(test.list);
        const bounds = test.list.getBoundingClientRect();
        const anchor = [...test.list.querySelectorAll<HTMLElement>("[data-timeline-row-id]")].find(
          (el) => {
            const r = el.getBoundingClientRect();
            return r.top >= bounds.top && r.bottom <= bounds.bottom;
          },
        )!;
        const key = anchor.dataset.timelineRowId;
        const top = anchor.getBoundingClientRect().top;
        const shifts: number[] = [];
        stopReading = readAfterEachPaint(() => {
          const row = test.list.querySelector(`[data-timeline-row-id="${key}"]`);
          shifts.push(Math.abs((row?.getBoundingClientRect().top ?? Infinity) - top));
        });
        await test.finish(1);
        await vi.waitFor(
          () =>
            expect(document.querySelector("[data-side-bottom]")?.getAttribute("aria-label")).toBe(
              "Scroll to bottom, Astra, A delayed timer fires twice.",
            ),
          { timeout: 2500 },
        );
        await vi.waitFor(
          () => expect(document.querySelector("[data-side-flight]")).toBeNull(),
          FIND_JUMP_WAIT,
        );
        stopReading();
        stopReading = undefined;
        expect(shifts.length).toBeGreaterThan(10);
        expect(Math.max(...shifts)).toBeLessThanOrEqual(1);
        document.querySelector<HTMLButtonElement>("[data-side-bottom]")!.click();
        await vi.waitFor(() =>
          expect(document.querySelectorAll(arrival + " .place-arrival-overlay")).toHaveLength(1),
        );
        expect(toggle("test-1")?.getAttribute("aria-expanded")).toBe("true");
      } finally {
        stopReading?.();
        await test.close();
      }
    });
    it("lands without travel for reduced motion", async () => {
      const original = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((q) =>
        q.includes("prefers-reduced-motion") ? original("all") : original(q),
      );
      const test = await start(0, "ask");
      try {
        await test.finish(2);
        await vi.waitFor(() => expect(document.querySelectorAll(arrival)).toHaveLength(2), {
          timeout: 2000,
        });
        const effects = document.getAnimations().filter((a) => a.id === "side-rise");
        expect(effects.length).toBeGreaterThan(0);
        for (const a of effects)
          expect((a.effect as KeyframeEffect).getKeyframes().some((f) => f.transform)).toBe(false);
      } finally {
        await test.close();
      }
    });
    it("holds a hovered answer in the box until the pointer leaves", async () => {
      const test = await start(0, "ask");
      try {
        await openLine();
        await userEvent.hover(
          box()!.querySelector<HTMLElement>('[data-side-seat="test-1"] .side-name')!,
        );
        await test.finish(1);
        await vi.waitFor(
          () => expect(document.querySelector(arrival)).toBeTruthy(),
          FIND_JUMP_WAIT,
        );
        expect(document.querySelector("[data-side-flight]")).toBeNull();
        expect(box()?.querySelector('[data-side-seat="test-1"]')).toBeTruthy();
        await leaveBox();
        await vi.waitFor(() => expect(box()?.querySelectorAll("[data-side-seat]")).toHaveLength(1));
        expect(box()?.querySelector('[data-side-seat="test-2"]')).toBeTruthy();
      } finally {
        await test.close();
      }
    });
  });
});
