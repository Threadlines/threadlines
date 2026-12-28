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
import { TIMELINE_ENTRANCE_ANIMATION_ID } from "./timelineEntrance";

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

function failedCommand(id: string, command: string, second: number): TimelineEntry {
  return {
    id,
    kind: "work",
    createdAt: at(second),
    entry: {
      id,
      createdAt: at(second),
      completedAt: at(second),
      label: "Command run",
      tone: "error",
      itemType: "command_execution",
      command,
      executionState: "failed",
      turnId: TURN_ID,
    },
  };
}

const PICTURE = {
  id: "picture",
  name: "picture.png",
  previewUrl:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};

const FILLER = "Enough words to wrap onto a second line in a narrow list, so the chat scrolls. ";

/** Your message, then notes with two steps each. */
function turn(notes: number, words = FILLER.repeat(2)): TimelineEntry[] {
  const entries: TimelineEntry[] = [message("request", "user", FILLER.repeat(8), 1)];
  for (let index = 1; index <= notes; index += 1) {
    const second = index * 10;
    entries.push(
      message(`note-${index}`, "assistant", `Note number ${index}. ${words}`, second),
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
/** Two lines of an update's note, once the agent is past it. */
const short = (id: string) => document.querySelector<HTMLElement>(`[data-feed-update-of="${id}"]`);
/** From the last row to the message box. */
const emptyUnderChat = () => {
  const rows = [...document.querySelectorAll("[data-timeline-row-id]")];
  const last = Math.max(...rows.map((row) => row.getBoundingClientRect().bottom));
  return list().getBoundingClientRect().bottom - last;
};
const feed = () => document.querySelector<HTMLElement>("[data-feed]");
const listToggle = () => document.querySelector<HTMLElement>("[data-feed-toggle]")!;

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

/** Styles arrive after the first import, and every position here needs them. */
async function waitForProductionStyles() {
  await vi.waitFor(() =>
    expect(getComputedStyle(document.body).getPropertyValue("--background").trim()).not.toBe(""),
  );
}

describe("the Feed in the chat", () => {
  beforeEach(async () => {
    threadKey = `environment-local:feed-${(threads += 1)}`;
    await waitForProductionStyles();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    updateSettings({ foldProgressNotes: true });
    useChatFindStore.setState({ available: false, open: false, query: "" });
    forgetThreadScroll(threadKey);
    queryClient.clear();
    await resetTestPage();
  });

  it("shortens an update as the next one's first step lands, and nothing as the answer does", async () => {
    const screen = await render(chat(turn(1)));
    await settle();
    expect(note("note-1")).not.toBeNull();
    expect(short("note-1")).toBeNull();

    for (const count of [2, 3, 4]) {
      await screen.rerender(chat(turn(count)));
      await settle();
      expect(note(`note-${count - 1}`)).toBeNull();
      expect(short(`note-${count - 1}`)).not.toBeNull();
      expect(note(`note-${count}`)).not.toBeNull();
      expect(fromEnd()).toBeLessThanOrEqual(1);
    }
    expect(short("note-1")).toBeNull();

    const answered = [...turn(4), message("answer", "assistant", FILLER.repeat(3), 60)];
    await screen.rerender(chat(answered));
    await settle();
    const places = () => [note("note-4"), short("note-3"), note("answer")].map(top);
    const before = places();
    expect(before.every(Number.isFinite)).toBe(true);
    await screen.rerender(chat(answered, { isWorking: false, activeTurnInProgress: false }));
    await settle();
    // The answer's last line is a little taller than the working line it replaces.
    const [moved, ...others] = places().map((place, index) => place - before[index]!);
    expect(Math.abs(moved!)).toBeLessThanOrEqual(2);
    for (const other of others) expect(other).toBeCloseTo(moved!, 0);
  });

  it("rests on the message box as updates shorten, and the rows above glide down", async () => {
    // Held at its first frame: a slow computer could draw past all of it.
    const glides: Animation[] = [];
    const animate = Element.prototype.animate;
    vi.spyOn(Element.prototype, "animate").mockImplementation(function (this: Element, ...how) {
      const animation = animate.apply(this, how);
      if (animation.id !== TIMELINE_ENTRANCE_ANIMATION_ID) {
        animation.pause();
        glides.push(animation);
      }
      return animation;
    });
    const steps = turn(5, FILLER.repeat(4));
    const withoutSteps = steps.length - 2;
    const screen = await render(chat(steps.slice(0, withoutSteps)));
    await settle();
    const under = emptyUnderChat();
    const barsAt = top(feed());
    const olderAt = top(note("note-4"));
    const newestAt = top(note("note-5"));
    expect([barsAt, olderAt, newestAt].every(Number.isFinite)).toBe(true);

    await screen.rerender(chat(steps.slice(0, withoutSteps + 1)));
    await settle();
    expect(note("note-4")).toBeNull();
    // They leave from where they were, and are drawn there.
    expect(Math.abs(top(feed()) - barsAt)).toBeLessThanOrEqual(1);
    expect(Math.abs(top(short("note-4")) - olderAt)).toBeLessThanOrEqual(8);
    const older = short("note-4")!.getBoundingClientRect();
    const drawn = document.elementFromPoint(older.left + older.width / 2, older.top + 6);
    expect(short("note-4")!.contains(drawn)).toBe(true);
    // The newest one only makes way for its first step.
    const movedUp = newestAt - top(note("note-5"));
    expect(movedUp).toBeGreaterThanOrEqual(0);
    expect(movedUp).toBeLessThan(40);

    for (const glide of glides) glide.finish();
    expect(top(feed())).toBeGreaterThan(barsAt + 60);
    expect(newestAt - top(note("note-5"))).toBe(movedUp);
    expect(emptyUnderChat()).toBeCloseTo(under, 0);
    expect(fromEnd()).toBeLessThanOrEqual(1);

    // Your next message folds the updates away, and the chat rests there too.
    await screen.rerender(chat([...steps, message("request-2", "user", "Next.", 90)]));
    await settle();
    expect(short("note-4")).toBeNull();
    expect(emptyUnderChat()).toBeCloseTo(under, 0);
    expect(fromEnd()).toBeLessThanOrEqual(1);
  });

  it("shortens nothing while the reader is scrolled up, and comes back to the same place", async () => {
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

    // Back at the end nothing changes by itself; the next step shortens them.
    await scrollBy(4_000);
    expect(fromEnd()).toBeLessThanOrEqual(1);
    expect(note("note-3")).not.toBeNull();
    await again.rerender(chat(turn(5), memory));
    await settle();
    expect(short("note-2")).toBeNull();
    expect(short("note-3")).not.toBeNull();
    expect(short("note-4")).not.toBeNull();
    expect(note("note-5")).not.toBeNull();
  });

  it("holds back the steps that pile up while the reader is scrolled up, until they ask", async () => {
    const working = (steps: number) => [
      ...turn(2),
      message("note-3", "assistant", "Note number 3.", 30),
      ...Array.from({ length: steps }, (_, index) => {
        const late = step(`late-${index}`, `src/late-${index}.ts`, 31 + index);
        // The first picture is on a step that is held back.
        return index === 6 && late.kind === "work"
          ? { ...late, entry: { ...late.entry, images: [PICTURE] } }
          : late;
      }),
    ];
    const memory = { scrollMemory: { threadKey, hasNews: false } };
    const behind = () => document.querySelector<HTMLElement>("[data-activity-behind]");
    const screen = await render(chat(turn(2), memory));
    await settle();
    await scrollBy(-60);
    const readingAt = top(note("note-2"));
    await screen.rerender(chat(working(5), memory));
    await settle();
    expect(behind()?.textContent).toBe("2 more steps");
    const height = list().scrollHeight;
    await screen.rerender(chat(working(12), memory));
    await settle();
    expect(behind()?.textContent).toBe("9 more steps");
    expect(list().scrollHeight).toBe(height);
    expect(Math.abs(top(note("note-2")) - readingAt)).toBeLessThanOrEqual(1);

    await userEvent.click(page.getByRole("button", { name: "9 more steps" }));
    await settle();
    expect(behind()!.querySelectorAll("[data-activity-line]")).toHaveLength(9);
    // Left and opened again, it goes on listing them, at the end of the chat too.
    await screen.unmount();
    const again = await render(chat(working(12), memory));
    await settle();
    await scrollBy(4_000);
    expect(fromEnd()).toBeLessThanOrEqual(1);
    await again.rerender(chat(working(14), memory));
    await settle();
    expect(behind()!.querySelectorAll("[data-activity-line]")).toHaveLength(11);
  });

  it("holds a plan the reader is on still as the turn ends, while the steps after it move above it", async () => {
    const plan: TimelineEntry = {
      id: "plan",
      kind: "proposed-plan",
      createdAt: at(23),
      proposedPlan: {
        id: "plan" as never,
        turnId: TURN_ID,
        planMarkdown: "# Add saving\n\n1. Write the save file\n2. Load it on start",
        implementedAt: null,
        implementationThreadId: null,
        dismissedAt: null,
        createdAt: at(23),
        updatedAt: at(23),
      },
    };
    const entries = [
      ...turn(2),
      plan,
      step("late-1", "src/late-1.ts", 24),
      step("late-2", "src/late-2.ts", 25),
      message("answer", "assistant", FILLER.repeat(8), 30),
    ];
    const planRow = () =>
      document.querySelector<HTMLElement>('[data-timeline-row-kind="proposed-plan"]')!;
    const lateStep = () => top(page.getByText("late-1.ts").element() as HTMLElement);
    const screen = await render(chat(entries));
    await settle();
    await scrollBy(-160);
    const readingAt = top(planRow());
    expect(planRow().dataset.agentLine).toBe("through");
    expect(lateStep()).toBeGreaterThan(readingAt);

    await screen.rerender(chat(entries, { isWorking: false, activeTurnInProgress: false }));
    await settle();
    expect(planRow().dataset.agentLine).toBe("end");
    expect(lateStep()).toBeLessThan(top(planRow()));
    expect(Math.abs(top(planRow()) - readingAt)).toBeLessThanOrEqual(1);
  });

  it("lists every update under the pointer, and keeps them open as the agent writes on", async () => {
    const screen = await render(chat(turn(4, "")));
    await settle();
    const before = top(feed());
    expect(before).toBeGreaterThan(0);
    await userEvent.click(page.getByRole("button", { name: "4 updates" }));
    await settle();
    expect(Math.abs(top(feed()) - before)).toBeLessThanOrEqual(1);
    expect(listToggle().getAttribute("aria-expanded")).toBe("true");
    expect(top(note("note-1"))).toBeGreaterThan(before);

    await screen.rerender(chat(turn(5, "")));
    await settle();
    expect(Math.abs(top(feed()) - before)).toBeLessThanOrEqual(1);
    expect(note("note-1")).not.toBeNull();
    expect(note("note-4")).not.toBeNull();

    await userEvent.click(page.getByRole("button", { name: "5 updates" }));
    await settle();
    expect(note("note-1")).toBeNull();
  });

  it("opens an older update from its bars, and what failed from the words", async () => {
    const entries = turn(4, "");
    const failed = failedCommand("read-1-b", "deploy preview", 12);
    await render(chat(entries.map((entry) => (entry.id === failed.id ? failed : entry))));
    await settle();
    expect(page.getByText("first-1.ts").query()).toBeNull();
    await userEvent.click(page.getByRole("button", { name: "Update 1, 2 steps" }));
    await settle();
    expect(note("note-1")).not.toBeNull();
    await expect.element(page.getByText("first-1.ts")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "1 of 8 steps failed" }));
    await settle();
    expect(note("note-1")).toBeNull();
    expect(document.querySelector('[data-feed-list="failed"]')?.textContent).toContain("deploy");
    expect(page.getByText("first-1.ts").query()).toBeNull();
  });

  it("keeps what stopped the agent in the chat, but not a background command that failed", async () => {
    const ended = (
      id: string,
      activityKind: string,
      label: string,
      second: number,
      detail?: string,
    ): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: at(second),
      entry: {
        id,
        createdAt: at(second),
        label,
        tone: "error",
        activityKind,
        ...(activityKind === "task.completed" ? { taskType: "local_bash" } : {}),
        turnId: TURN_ID,
        ...(detail === undefined ? {} : { detail }),
      } as Extract<TimelineEntry, { kind: "work" }>["entry"],
    });
    const entries = turn(4, "");
    await render(
      chat(
        [
          ...entries.slice(0, 3),
          ended("background", "task.completed", "vp run typecheck", 12),
          ...entries.slice(3),
          ended(
            "restart",
            "provider.session.restart-interrupted",
            "Turn interrupted by a server restart",
            59,
            "Threadlines restarted while this turn was in progress, so its agent session is gone. Send a message to continue.",
          ),
        ],
        { isWorking: false, activeTurnInProgress: false },
      ),
    );
    await settle();
    await expect.element(page.getByText("Stopped when Threadlines restarted")).toBeVisible();
    await expect.element(page.getByText("Send a message to continue.")).toBeVisible();
    expect(page.getByText("vp run typecheck").query()).toBeNull();
    // Under the steps it came after, and the note above them is no answer.
    const stop = page.getByText("Stopped when Threadlines restarted").element() as HTMLElement;
    const lastStep = page.getByText("second-4.ts").element() as HTMLElement;
    expect(top(stop)).toBeGreaterThan(top(lastStep));
    expect(document.querySelector("[data-turn-footer]")).toBeNull();

    await userEvent.click(page.getByRole("button", { name: "1 of 9 steps failed" }));
    await settle();
    await expect.element(page.getByText("Background command failed")).toBeVisible();
    await expect.element(page.getByText("vp run typecheck")).toBeVisible();
  });

  it("says that checks failed in red only once the agent stopped on them", async () => {
    const failed = failedCommand("read-2-b", "npx vitest run", 22);
    const entries = turn(2, "").map((entry) => (entry.id === failed.id ? failed : entry));
    const isRed = () =>
      document
        .querySelector('[data-feed-fact="checks"]')!
        .classList.contains("text-destructive-foreground");
    const screen = await render(chat(entries));
    await settle();
    await expect.element(page.getByText("Last checks failed")).toBeVisible();
    expect(isRed()).toBe(false);

    const stopped = { isWorking: false, activeTurnInProgress: false };
    await screen.rerender(chat(entries, stopped));
    await settle();
    expect(isRed()).toBe(true);

    await screen.rerender(chat([...entries, message("reply", "user", "Fix it.", 40)]));
    await settle();
    expect(isRed()).toBe(false);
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

  it("opens an update for a match from find in chat and from search", async () => {
    const answered = [...turn(5), message("answer", "assistant", FILLER, 60)];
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
    await userEvent.click(page.getByRole("button", { name: "Update 2, 2 steps" }));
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
    // High enough in the chat for its updates to open in view.
    await scrollBy(top(feed()) - 200);
    const before = top(feed());
    expect(before).toBeCloseTo(200, -1);
    await userEvent.click(page.getByRole("button", { name: "4 updates" }));
    await settle();
    expect(note("note-1")).not.toBeNull();
    expect(Math.abs(top(feed()) - before)).toBeLessThanOrEqual(1);
  });

  it("shortens nothing while a step the reader opened is on screen", async () => {
    const openStep = () =>
      document.querySelector<HTMLElement>('[data-activity-group] [aria-expanded="true"]');
    const screen = await render(chat(turn(2)));
    await settle();
    await userEvent.click(page.getByRole("button", { name: /second-2/ }));
    await settle();
    expect(openStep()).not.toBeNull();
    await screen.rerender(chat(turn(3)));
    await settle();
    expect(openStep()).not.toBeNull();
    expect(note("note-2")).not.toBeNull();

    await userEvent.click(openStep()!);
    await scrollBy(4_000);
    await screen.rerender(chat(turn(4)));
    await settle();
    expect(note("note-2")).toBeNull();
  });

  it("counts only its own files in each part of a turn you wrote in the middle of", async () => {
    const edited = (path: string, second: number): TimelineEntry => ({
      id: path,
      kind: "work",
      createdAt: at(second),
      entry: {
        id: path,
        createdAt: at(second),
        label: "File change",
        tone: "tool",
        itemType: "file_change",
        executionState: "completed",
        turnId: TURN_ID,
        changedFiles: [path],
      },
    });
    const paths = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const answer = message("answer", "assistant", "All three are done.", 6);
    await render(
      chat(
        [
          message("request", "user", "Change these.", 1),
          edited(paths[0]!, 2),
          message("steer", "user", "And two more.", 3),
          edited(paths[1]!, 4),
          edited(paths[2]!, 5),
          answer,
        ],
        {
          isWorking: false,
          activeTurnInProgress: false,
          turnDiffSummaryByAssistantMessageId: new Map([
            [
              answer.message.id,
              {
                turnId: TURN_ID,
                completedAt: at(7),
                files: paths.map((path) => ({
                  path,
                  kind: "modified",
                  additions: 1,
                  deletions: 0,
                })),
              },
            ],
          ]),
        },
      ),
    );
    await settle();
    const words = [...document.querySelectorAll("[data-feed]")].map(
      (element) => /Edited \d+ files?/u.exec(element.textContent ?? "")?.[0],
    );
    expect(words).toEqual(["Edited 1 file", "Edited 2 files"]);
  });

  it("keeps every note in the chat with the setting off", async () => {
    updateSettings({ foldProgressNotes: false });
    await render(chat(turn(2)));
    await settle();
    expect(feed()).toBeNull();
    expect(note("note-1")).not.toBeNull();
    expect(note("note-2")).not.toBeNull();
  });
});
