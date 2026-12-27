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

  it("follows a new message when the chat got a few pixels shorter just before it", async () => {
    const entries = messageEntries(
      Array.from({ length: 24 }, (_, i) =>
        chatMessage(`short-${i}`, i % 2 === 0 ? "user" : "assistant", `${i}. ${FILLER}`, i),
      ),
    );
    const sent = messageEntries([
      chatMessage("sent", "user", `${FILLER} ${FILLER}`, 30),
      chatMessage("answer", "assistant", "Done.", 31),
    ]);
    const props = buildProps();
    const renderList = (view: number, timelineEntries: TimelineEntry[]) => (
      <div style={{ height: view, width: 520 }}>
        <MessagesTimeline
          {...props}
          isWorking={false}
          activeTurnInProgress={false}
          timelineEntries={timelineEntries}
        />
      </div>
    );
    const screen = await renderTimeline(renderList(460, entries));
    try {
      const list = document.querySelector<HTMLElement>("[data-chat-messages-list]")!;
      const belowRows = document.createElement("div");
      belowRows.style.height = "3px";
      list.querySelector(".legend-list-content-container")!.after(belowRows);
      await waitForListToSettle(list);
      list.scrollTop = list.scrollHeight;
      await nextFrames(3);
      const end = list.scrollTop;

      // Reading the position here makes the browser move it up 3px. The new
      // rows then land before the list hears about either.
      belowRows.style.height = "0px";
      expect(list.scrollTop).toBe(end - 3);
      await screen.rerender(renderList(440, [...entries, sent[0]!]));
      await screen.rerender(renderList(440, [...entries, ...sent]));
      await waitForListToSettle(list);
      expect(list.scrollTop).toBeGreaterThan(end + 50);
      expect(list.scrollHeight - list.scrollTop - list.clientHeight).toBeLessThanOrEqual(1);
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

  /** A list whose reader flicks up 40px just after a row above them grew by
   *  500px. The browser has not said yet that the scroll ended. */
  async function renderFlickedList() {
    const resizeRow = new Map<string, (height: number) => void>();
    const listRef = createRef<LegendListRef>();
    const items = Array.from({ length: 30 }, (_, index) => `flick-row-${index}`);
    function Row({ id }: { id: string }) {
      const [height, setHeight] = useState(120);
      useLayoutEffect(() => {
        resizeRow.set(id, setHeight);
      }, [id]);
      return (
        <div data-flick-row={id} style={{ height }}>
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
    let scrollEnds = false;
    const holdBackScrollEnd = (event: Event) => {
      if (!scrollEnds) event.stopImmediatePropagation();
    };
    window.addEventListener("scrollend", holdBackScrollEnd, true);
    const scroller = listRef.current!.getScrollableNode() as HTMLElement;
    const moveTo = (top: number) => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    };
    await waitForListToSettle(scroller);
    dispatchTouch(scroller, "touchstart", 300);
    flushSync(() => resizeRow.get("flick-row-15")!(620));
    await nextFrames(2);
    dispatchTouch(scroller, "touchend", 340);
    const position = scroller.scrollTop - 40;
    moveTo(position);
    await nextFrames(1);
    return {
      scroller,
      position,
      moveTo,
      growRowAbove: (height: number) => flushSync(() => resizeRow.get("flick-row-15")!(height)),
      isTouchScrolling: () => listRef.current!.getState().isTouchScrolling,
      rowTop: () =>
        scroller
          .querySelector<HTMLElement>('[data-flick-row="flick-row-18"]')!
          .getBoundingClientRect().top,
      endScroll: () => {
        scrollEnds = true;
        scroller.dispatchEvent(new Event("scrollend"));
        scrollEnds = false;
      },
      cleanup: async () => {
        window.removeEventListener("scrollend", holdBackScrollEnd, true);
        await screen.unmount();
      },
    };
  }

  // Safari reports none of the touches of a drag that catches a glide. It says
  // the scroll ended as that drag ends, then puts its own position back over a
  // correction written on that word.
  it("keeps the reader's place when the browser puts its own position back after a correction", async () => {
    const list = await renderFlickedList();
    try {
      const before = list.rowTop();
      list.endScroll();
      expect(list.scroller.scrollTop).toBe(list.position + 500);
      await nextFrames(1);

      list.moveTo(list.position);
      expect(Math.abs(list.rowTop() - before), "no row may move on screen").toBeLessThanOrEqual(1);

      await vi.waitFor(() => expect(list.scroller.scrollTop).toBe(list.position + 500), {
        timeout: 5_000,
      });
      expect(Math.abs(list.rowTop() - before)).toBeLessThanOrEqual(1);
    } finally {
      await list.cleanup();
    }
  });

  it("ends a touch scroll while text above the reader keeps growing", async () => {
    const list = await renderFlickedList();
    let height = 620;
    const growing = window.setInterval(() => list.growRowAbove((height += 20)), 50);
    try {
      list.endScroll();
      await vi.waitFor(() => expect(list.isTouchScrolling()).toBe(false), {
        timeout: 5_000,
        interval: 10,
      });
    } finally {
      window.clearInterval(growing);
      await list.cleanup();
    }
  });

  // A turn's folded steps load as the reader nears them, which changes the
  // guess for a row that already has a place in the list.
  it("keeps the reader's place when a row above is measured at its newly guessed height", async () => {
    interface Item {
      readonly id: string;
      readonly guess: number;
    }
    const listRef = createRef<LegendListRef>();
    const items: Item[] = Array.from({ length: 30 }, (_, index) => ({
      id: `guess-row-${index}`,
      guess: index === 8 ? 34 : 104,
    }));
    const list = (data: ReadonlyArray<Item>) => (
      <div style={{ height: 600, width: 390 }}>
        <LegendList
          ref={listRef}
          data={data}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => (
            <div data-guess-row={item.id} style={{ height: 104 }}>
              {item.id}
            </div>
          )}
          estimatedItemSize={104}
          getEstimatedItemSize={(item) => item.guess}
          drawDistance={200}
          initialScrollIndex={18}
          maintainVisibleContentPosition
          style={{ height: "100%" }}
        />
      </div>
    );
    const screen = await renderTimeline(list(items));
    try {
      const scroller = listRef.current!.getScrollableNode() as HTMLElement;
      await waitForListToSettle(scroller);
      expect(scroller.querySelector('[data-guess-row="guess-row-8"]')).toBeNull();
      await screen.rerender(
        list(items.map((item, index) => (index === 8 ? { ...item, guess: 104 } : item))),
      );
      await waitForListToSettle(scroller);

      for (let step = 0; step < 30; step++) {
        const viewTop = scroller.getBoundingClientRect().top;
        const row = [...scroller.querySelectorAll<HTMLElement>("[data-guess-row]")].find(
          (element) => {
            const top = element.getBoundingClientRect().top - viewTop;
            return top >= 0 && top < 400;
          },
        )!;
        const id = row.dataset.guessRow!;
        const before = row.getBoundingClientRect().top;
        scroller.scrollTop -= 40;
        await nextFrames(3);
        const after = scroller
          .querySelector<HTMLElement>(`[data-guess-row="${id}"]`)!
          .getBoundingClientRect().top;
        expect(Math.abs(after - before - 40), `step ${step}`).toBeLessThanOrEqual(1);
      }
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
  afterEach(async () => {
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
  const box = () => document.querySelector<HTMLElement>("[data-side-box]");
  const line = () => box()?.querySelector<HTMLButtonElement>("[data-side-line]") ?? null;
  /** Opens the one line into a row for each, then moves the pointer off it. */
  const openLine = async () => {
    await userEvent.click(line()!);
    await leaveBox();
    expect(line()?.getAttribute("aria-expanded")).toBe("true");
  };
  const waitForRiseToFinish = async () => {
    await vi.waitFor(() => {
      expect(document.querySelector("[data-side-flight],[data-side-shell]")).toBeNull();
      expect(document.getAnimations().filter((a) => a.id === "side-rise")).toHaveLength(0);
    }, FIND_JUMP_WAIT);
    await nextFrames(2);
  };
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
});
