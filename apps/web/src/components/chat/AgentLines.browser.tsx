import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import { AGENT_LINE_ANIMATION_ID } from "./AgentLines";
import {
  type AgentLinesSceneState,
  legendListMock,
  sceneProps,
  sceneSubagent,
  seedStartedThreads,
} from "./AgentLines.browser-fixture";

vi.mock("@legendapp/list/react", () => legendListMock());

import { MessagesTimeline } from "./MessagesTimeline";

const queryClient = new QueryClient();

function Providers({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

type SceneOverrides = Partial<ReturnType<typeof sceneProps>>;

async function renderScene(state: AgentLinesSceneState, overrides: SceneOverrides = {}) {
  seedStartedThreads(state);
  const props = { ...sceneProps(state), ...overrides };
  const screen = await render(<MessagesTimeline {...props} />, { wrapper: Providers });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-started-thread]")).not.toBeNull();
  });
  return {
    screen,
    props,
    rerender: (next: SceneOverrides) => screen.rerender(<MessagesTimeline {...props} {...next} />),
  };
}

const anchor = () => document.querySelector<HTMLElement>("[data-turn-working-anchor='true']");
const workingRow = () => anchor()?.querySelector<HTMLElement>("p");
const heading = () => document.querySelector<HTMLElement>("[data-turn-agents-line='true']");
const lines = () => [
  ...document.querySelectorAll<HTMLElement>("[data-turn-live-agent-status='true']"),
];
// Hover targets whose words hold still. The roster's and the record's own
// text carry live clocks, and the locator built from that text misses when a
// second ticks over before the pointer gets there.
const hoverLines = () =>
  userEvent.hover(document.querySelector<HTMLElement>("[data-turn-live-agent-name='true']")!);
const hoverStartedThreads = () =>
  userEvent.hover(document.querySelector<HTMLElement>("[data-started-threads-heading]")!);
const lineMotion = () =>
  document.getAnimations().filter((animation) => animation.id === AGENT_LINE_ANIMATION_ID);
const motionTargets = () =>
  lineMotion().map((animation) => {
    const effect = animation.effect as KeyframeEffect;
    const target = effect.target as HTMLElement;
    return effect.pseudoElement
      ? `${target.dataset.agentLineId}${effect.pseudoElement}`
      : target.dataset.agentLinePing
        ? `ping:${target.closest<HTMLElement>("[data-agent-line-id]")?.dataset.agentLineId}`
        : target.dataset.turnLiveAgentAction
          ? `step:${target.closest<HTMLElement>("[data-agent-line-id]")?.dataset.agentLineId}`
          : "other";
  });

describe("agent lines", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await resetTestPage();
  });

  it("heads live subagent lines with the count on its own line and keeps it off the working row", async () => {
    const { screen } = await renderScene("working");
    try {
      await vi.waitFor(() => expect(heading()).not.toBeNull());
      expect(anchor()?.contains(heading())).toBe(true);
      expect(heading()?.textContent).toBe("3 subagents");
      expect(heading()?.dataset.agentRailHead).toBe("true");
      expect(heading()?.querySelector("svg")).not.toBeNull();
      // The working row says only what the main agent does.
      expect(workingRow()?.querySelector("[data-turn-agents-summary]")).toBeNull();
      expect(workingRow()?.textContent).not.toContain("subagent");
      // A line each, hanging off the rail; the last one ends it.
      expect(lines().map((line) => line.dataset.agentRailLine)).toEqual([
        "through",
        "through",
        "end",
      ]);
      expect(
        lines().map((line) =>
          line.querySelector("[data-agent-face]")?.getAttribute("data-agent-face"),
        ),
      ).toEqual(["running", "running", "running"]);
      expect(lines()[0]?.textContent).toContain("Find unused settings keys");
      expect(lines()[0]?.querySelector("[data-agent-line-clock]")?.textContent).toMatch(
        /^\d+m \d+s$/u,
      );
    } finally {
      await screen.unmount();
    }
  });

  it("opens the agents panel from the heading and a line from its row", async () => {
    const onOpenAgentsPanel = vi.fn();
    const { screen } = await renderScene("working", { onOpenAgentsPanel });
    try {
      await page.getByRole("button", { name: "3 subagents. Open the agents panel." }).click();
      expect(onOpenAgentsPanel).toHaveBeenLastCalledWith(null);
      lines()[1]?.click();
      expect(onOpenAgentsPanel).toHaveBeenLastCalledWith("agent-2");
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the count on the working row, with no heading, when no subagent line is live", async () => {
    const { screen } = await renderScene("working", {
      turnAgents: { subagents: [0, 1, 2].map((index) => sceneSubagent(index, "completed")) },
    });
    try {
      await vi.waitFor(() => {
        expect(workingRow()?.querySelector("[data-turn-agents-summary]")).not.toBeNull();
      });
      expect(heading()).toBeNull();
      expect(lines()).toHaveLength(0);
      expect(workingRow()?.querySelector("[data-turn-agents-summary]")?.textContent).toBe(
        "3 subagents · 3 done",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the finished turn's count in its footer as plain text, without dots", async () => {
    const { screen } = await renderScene("turn");
    try {
      const footer = () => document.querySelector<HTMLElement>("[data-turn-footer='true']");
      await vi.waitFor(() => {
        expect(footer()?.querySelector("[data-turn-agents-summary]")).not.toBeNull();
      });
      const count = footer()!.querySelector<HTMLElement>("[data-turn-agents-summary]")!;
      expect(count.textContent).toBe("3 subagents · 3 done");
      expect(count.querySelectorAll(".rounded-full")).toHaveLength(0);
      expect(heading()).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("colors the part of the count that needs the user, and failures, by their tone", async () => {
    const { screen, rerender } = await renderScene("needs");
    try {
      await vi.waitFor(() => expect(heading()).not.toBeNull());
      const warning = heading()!.querySelector<HTMLElement>("[data-turn-agents-part='warning']");
      expect(warning?.textContent).toBe("1 needs you");
      expect(warning?.className).toContain("text-warning-foreground");

      await rerender({
        turnAgents: {
          subagents: [sceneSubagent(0, "running"), sceneSubagent(1, "failed")],
        },
      });
      const failed = heading()!.querySelector<HTMLElement>("[data-turn-agents-part='destructive']");
      expect(failed?.textContent).toBe("1 failed");
      expect(failed?.className).toContain("text-destructive-foreground");
    } finally {
      await screen.unmount();
    }
  });

  it("words a subagent waiting on the user as Needs you, with an amber face", async () => {
    const { screen } = await renderScene("needs");
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(3));
      const waiting = lines().find((line) => line.dataset.turnLiveAgentState === "waiting")!;
      const step = waiting.querySelector<HTMLElement>("[data-turn-live-agent-action]")!;
      expect(step.textContent?.startsWith("Needs you")).toBe(true);
      expect(step.textContent).toContain("wants to edit providers.tsx");
      expect(step.querySelector("[data-turn-live-agent-needs-you]")?.className).toContain(
        "text-warning-foreground",
      );
      expect(waiting.querySelector("[data-agent-face]")?.getAttribute("data-agent-face")).toBe(
        "waiting",
      );
      // The ring itself turns: its drawn color, not only its state.
      const running = lines().find((line) => line.dataset.turnLiveAgentState === "running")!;
      const ringColor = (line: HTMLElement) =>
        getComputedStyle(line.querySelector("[data-agent-face]")!).borderTopColor;
      expect(ringColor(waiting)).not.toBe(ringColor(running));
      expect(waiting.getAttribute("aria-label")).toBe(
        "Open Check provider settings copy: Needs you, wants to edit providers.tsx",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("hangs the overflow line off the rail as its last elbow", async () => {
    const onOpenAgentsPanel = vi.fn();
    const { screen } = await renderScene("many", { onOpenAgentsPanel });
    try {
      const overflow = page.getByRole("button", { name: "Open 4 more active subagents" });
      await expect.element(overflow).toBeVisible();
      expect(overflow.element().textContent).toBe("+4 more active");
      expect((overflow.element() as HTMLElement).dataset.agentRailLine).toBe("end");
      expect(lines().map((line) => line.dataset.agentRailLine)).toEqual([
        "through",
        "through",
        "through",
      ]);
      await overflow.click();
      expect(onOpenAgentsPanel).toHaveBeenLastCalledWith(null);
    } finally {
      await screen.unmount();
    }
  });

  it("shows a running thread's clock alone and keeps other states' words", async () => {
    const status = (threadId: string) =>
      document.querySelector<HTMLElement>(
        `[data-started-thread='${threadId}'] [data-started-thread-status]`,
      )?.textContent ?? null;
    const running = await renderScene("working");
    try {
      await vi.waitFor(() => expect(status("thread-proxy")).toMatch(/^\d+m \d+s$/u));
      expect(status("thread-prefs")).toMatch(/^\d+m \d+s$/u);
      expect(status("thread-proxy")).not.toContain("working");
      const line = document.querySelector<HTMLElement>("[data-started-thread='thread-proxy']")!;
      expect(line.querySelector("[data-agent-face]")?.getAttribute("data-agent-face")).toBe(
        "running",
      );
      expect(line.dataset.agentRailLine).toBe("through");
      expect(
        document.querySelector<HTMLElement>("[data-started-thread='thread-prefs']")?.dataset
          .agentRailLine,
      ).toBe("end");
      // The computer a linked thread runs on, after its title.
      expect(document.querySelector("[data-started-thread='thread-prefs']")?.textContent).toContain(
        "on Studio PC",
      );
    } finally {
      await running.screen.unmount();
    }

    const finished = await renderScene("turn");
    try {
      await vi.waitFor(() => expect(status("thread-proxy")).toBe("finished"));
      expect(
        document
          .querySelector("[data-started-thread='thread-proxy'] [data-agent-face]")
          ?.getAttribute("data-agent-face"),
      ).toBe("completed");
    } finally {
      await finished.screen.unmount();
    }
  });

  it("plays nothing on first mount or remount, a ping only when a step changes, and an entrance for a new line", async () => {
    const first = await renderScene("working", {
      turnAgents: { subagents: [sceneSubagent(0, "running"), sceneSubagent(1, "running")] },
    });
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(2));
      expect(lineMotion()).toHaveLength(0);

      // A render with nothing new (what a clock tick could cause) plays nothing.
      await first.rerender({
        turnAgents: { subagents: [sceneSubagent(0, "running"), sceneSubagent(1, "running")] },
      });
      expect(lineMotion()).toHaveLength(0);

      await first.rerender({
        turnAgents: {
          subagents: [
            sceneSubagent(0, "running"),
            sceneSubagent(1, "running", "Checking 9 labels"),
          ],
        },
      });
      expect(motionTargets().toSorted()).toEqual(["ping:agent-2", "step:agent-2"]);
      for (const animation of lineMotion()) animation.finish();

      await first.rerender({
        turnAgents: {
          subagents: [
            sceneSubagent(0, "running"),
            sceneSubagent(1, "running", "Checking 9 labels"),
            sceneSubagent(2, "running"),
          ],
        },
      });
      // The new line's elbow draws, then its four parts fade in. No line
      // pings, and the lines already there play nothing.
      const entering = lineMotion().map(
        (animation) => (animation.effect as KeyframeEffect).target as HTMLElement,
      );
      expect(motionTargets()).toContain("agent-3::before");
      expect(entering).toHaveLength(5);
      expect(
        entering.every(
          (target) =>
            target.closest<HTMLElement>("[data-agent-line-id]")?.dataset.agentLineId === "agent-3",
        ),
      ).toBe(true);
      expect(motionTargets().some((target) => target.startsWith("ping:"))).toBe(false);
    } finally {
      await first.screen.unmount();
    }

    // The virtual list remounts rows as they scroll back in: nothing replays.
    const remounted = await renderScene("working");
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(3));
      expect(lineMotion()).toHaveLength(0);
    } finally {
      await remounted.screen.unmount();
    }
  });

  it("plays no line motion when the user asks for reduced motion", async () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) =>
      query.includes("prefers-reduced-motion")
        ? ({ ...matchMedia(query), matches: true } as MediaQueryList)
        : matchMedia(query),
    );
    const { screen, rerender } = await renderScene("working", {
      turnAgents: { subagents: [sceneSubagent(0, "running")] },
    });
    try {
      await rerender({
        turnAgents: {
          subagents: [
            sceneSubagent(0, "running", "Read clientSettings.ts"),
            sceneSubagent(1, "running"),
          ],
        },
      });
      expect(lines()).toHaveLength(2);
      expect(lineMotion()).toHaveLength(0);
    } finally {
      await screen.unmount();
    }
  });

  it("keeps the lines in place under the pointer while a subagent changes state", async () => {
    const { screen, rerender } = await renderScene("working");
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(3));
      const names = () =>
        lines().map((line) => line.querySelector("[data-turn-live-agent-name]")?.textContent);
      const before = names();
      await hoverLines();
      await rerender({
        turnAgents: {
          subagents: [
            sceneSubagent(0, "waiting"),
            sceneSubagent(1, "running"),
            sceneSubagent(2, "running"),
          ],
        },
      });
      // Waiting sorts after running, but not while the pointer is here.
      expect(names()).toEqual(before);
      expect(lines()[0]?.dataset.turnLiveAgentState).toBe("waiting");

      await hoverStartedThreads();
      await vi.waitFor(() => expect(names()[2]).toBe(before[0]));
    } finally {
      await screen.unmount();
    }
  });

  it("holds every line's place under the pointer, including ones folded into the overflow", async () => {
    const five = (first: "running" | "waiting") => [
      sceneSubagent(0, first),
      ...[1, 2, 3, 4].map((index) => sceneSubagent(index, "running")),
    ];
    const { screen, rerender } = await renderScene("working", {
      turnAgents: { subagents: five("running") },
    });
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(3));
      const ids = () => lines().map((line) => line.dataset.agentLineId);
      const overflow = () => document.querySelector<HTMLElement>("[data-turn-live-agent-overflow]");
      const before = ids();
      expect(overflow()?.textContent).toContain("+2 more active");

      await hoverLines();
      await rerender({ turnAgents: { subagents: five("waiting") } });
      // Waiting sorts last, past the cap. Under the pointer it keeps its line.
      expect(ids()).toEqual(before);
      expect(lines()[0]?.dataset.turnLiveAgentState).toBe("waiting");
      expect(overflow()?.textContent).toContain("+2 more active");

      await hoverStartedThreads();
      await vi.waitFor(() => expect(ids()).not.toContain(before[0]));
      expect(overflow()?.textContent).toContain("+2 more active");
    } finally {
      await screen.unmount();
    }
  });

  it("draws in a thread started while its record is on screen, and only that one", async () => {
    seedStartedThreads("working", { withRemote: false });
    const screen = await render(<MessagesTimeline {...sceneProps("working")} />, {
      wrapper: Providers,
    });
    try {
      await vi.waitFor(() => {
        expect(document.querySelectorAll("[data-started-thread]")).toHaveLength(1);
      });
      const threadMotion = () =>
        lineMotion().filter((animation) =>
          ((animation.effect as KeyframeEffect).target as HTMLElement).closest(
            "[data-started-threads]",
          ),
        );
      expect(threadMotion()).toHaveLength(0);

      seedStartedThreads("working");
      await vi.waitFor(() => {
        expect(document.querySelectorAll("[data-started-thread]")).toHaveLength(2);
      });
      const targets = threadMotion().map(
        (animation) => (animation.effect as KeyframeEffect).target as HTMLElement,
      );
      expect(motionTargets()).toContain("thread-prefs::before");
      expect(targets.length).toBeGreaterThan(1);
      expect(
        targets.every(
          (target) =>
            target.closest<HTMLElement>("[data-agent-line-id]")?.dataset.agentLineId ===
            "thread-prefs",
        ),
      ).toBe(true);
      // The hover arrow fades to its own resting opacity, so it stays hidden
      // all through the fade.
      for (const animation of threadMotion()) {
        animation.pause();
        animation.currentTime = 250;
      }
      const arrow = document.querySelector<SVGElement>(
        "[data-agent-line-id='thread-prefs'] > svg.lucide-arrow-up-right",
      );
      expect(arrow === null ? null : getComputedStyle(arrow).opacity).toBe("0");
    } finally {
      await screen.unmount();
    }
  });

  it("draws each rail as one even line through every joint, in both themes and at 2x", async () => {
    for (const theme of ["dark", "light"] as const) {
      for (const zoom of [1, 2]) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        seedStartedThreads("many");
        const screen = await render(
          <div style={{ width: 480, zoom, padding: 8, background: "var(--background)" }}>
            <MessagesTimeline {...sceneProps("many")} />
          </div>,
          { wrapper: Providers },
        );
        try {
          await vi.waitFor(() => {
            expect(document.querySelectorAll("[data-agent-rail-head]")).toHaveLength(2);
          });
          for (const head of document.querySelectorAll<HTMLElement>("[data-agent-rail-head]")) {
            const container = head.closest<HTMLElement>(
              "[data-turn-working-anchor], [data-started-threads]",
            )!;
            const base64 = (await page.screenshot({
              element: container,
              base64: true,
              save: false,
            })) as unknown as string;
            const image = new Image();
            image.src = `data:image/png;base64,${base64}`;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            const context = canvas.getContext("2d")!;
            context.drawImage(image, 0, 0);
            const scale = image.naturalWidth / container.getBoundingClientRect().width;
            const box = container.getBoundingClientRect();
            const top = head.getBoundingClientRect();
            const last = [...container.querySelectorAll("[data-agent-rail-line]")]
              .at(-1)!
              .getBoundingClientRect();
            const colorAt = (x: number, y: number) =>
              context.getImageData(x, y, 1, 1).data.slice(0, 3).join(",");
            const railX = Math.floor((top.left - box.left + 5.5 * zoom) * scale);
            const colors = new Set<string>();
            for (
              let y = Math.round((top.top - box.top + 18 * zoom) * scale);
              y < Math.round((last.top - box.top + 4 * zoom) * scale);
              y++
            ) {
              colors.add(colorAt(railX, y));
            }
            // One color down the whole rail: no gap at a joint, and no pixel
            // where two pieces of the partly clear line lie over each other.
            expect([...colors]).toHaveLength(1);
            const background = colorAt(railX - 2 * zoom, Math.round((last.top - box.top) * scale));
            expect([...colors][0]).not.toBe(background);
            // The last elbow ends the rail: nothing below its turn.
            expect(colorAt(railX, Math.round((last.top - box.top + 17 * zoom) * scale))).toBe(
              background,
            );
            // Its tail reaches the face: drawn where the turn meets the marker.
            const tail = new Set<string>();
            for (const dx of [0, 1]) {
              for (const dy of [0, 1]) {
                tail.add(
                  colorAt(
                    Math.floor((last.left - box.left + 9.5 * zoom) * scale) + dx,
                    Math.floor((last.top - box.top + 9.5 * zoom) * scale) + dy,
                  ),
                );
              }
            }
            expect([...tail].some((color) => color !== background)).toBe(true);
          }
        } finally {
          await screen.unmount();
        }
      }
    }
  });

  it("fits every line inside a 320px chat without sideways overflow", async () => {
    for (const state of ["many", "needs"] as const) {
      seedStartedThreads(state);
      const screen = await render(
        <div style={{ width: 320 }} data-testid="narrow">
          <MessagesTimeline {...sceneProps(state)} />
        </div>,
        { wrapper: Providers },
      );
      try {
        await vi.waitFor(() => expect(heading()).not.toBeNull());
        await vi.waitFor(() =>
          expect(document.querySelector("[data-started-thread='thread-prefs']")).not.toBeNull(),
        );
        const frame = document.querySelector<HTMLElement>("[data-testid='narrow']")!;
        const right = frame.getBoundingClientRect().right;
        for (const element of document.querySelectorAll<HTMLElement>(
          "[data-turn-working-anchor] *, [data-started-threads] *",
        )) {
          expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(right + 0.5);
        }
        expect(frame.scrollWidth).toBeLessThanOrEqual(frame.clientWidth);
        // Too narrow for the computer's name: the title keeps the room.
        const computer = [
          ...document.querySelectorAll<HTMLElement>("[data-started-thread='thread-prefs'] span"),
        ].find((span) => span.textContent === "on Studio PC");
        expect(computer && getComputedStyle(computer).display).toBe("none");
      } finally {
        await screen.unmount();
      }
    }
  });
  it("keeps a line, its place and its stillness when a pending subagent's id arrives", async () => {
    const pending = {
      ...sceneSubagent(0, "running"),
      id: "pending:call-0",
      agentThreadId: null,
      transcriptAgentId: null,
      spawnCallId: "call-0",
    };
    const named = { ...sceneSubagent(0, "running"), spawnCallId: "call-0" };
    const others = [1, 2, 3].map((index) => sceneSubagent(index, "running"));
    const { screen, rerender } = await renderScene("working", {
      turnAgents: { subagents: [pending, ...others] },
    });
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(3));
      const ids = () => lines().map((line) => line.dataset.agentLineId);
      const before = ids();
      expect(before[0]).toBe("spawn:call-0");
      await hoverLines();
      await rerender({ turnAgents: { subagents: [named, ...others] } });
      expect(ids()).toEqual(before);
      expect(lineMotion()).toHaveLength(0);
      expect(document.querySelector("[data-turn-live-agent-overflow]")?.textContent).toContain(
        "+1 more active",
      );
    } finally {
      await screen.unmount();
    }
  });

  it("tells a screen reader how each started thread stands, as the old status dot did", async () => {
    seedStartedThreads("turn", { remoteSummary: false, planReady: true });
    const screen = await render(<MessagesTimeline {...sceneProps("turn")} />, {
      wrapper: Providers,
    });
    try {
      const label = (threadId: string) =>
        document.querySelector(
          `[data-started-thread='${threadId}'] [data-started-thread-status-label]`,
        )?.textContent;
      await vi.waitFor(() => expect(label("thread-proxy")).toBe("Plan Ready"));
      // The linked computer's threads aren't loaded: the line reads the
      // parent's record, where the child rests.
      expect(label("thread-prefs")).toBe("Finished");
    } finally {
      await screen.unmount();
    }
  });

  it("ticks each clock on the shared clock without replaying any motion", async () => {
    const { screen } = await renderScene("working");
    try {
      await vi.waitFor(() => expect(lines()).toHaveLength(3));
      const clock = lines()[0]!.querySelector<HTMLElement>("[data-agent-line-clock]")!;
      const before = clock.textContent;
      await vi.waitFor(() => expect(clock.textContent).not.toBe(before), {
        timeout: 2_500,
        interval: 100,
      });
      expect(clock.textContent).toMatch(/^\d+m \d+s$/u);
      expect(lineMotion()).toHaveLength(0);
    } finally {
      await screen.unmount();
    }
  });

  it("drops the subagent clocks and the computer's name only when the chat is narrow", async () => {
    for (const width of [320, 832]) {
      seedStartedThreads("working");
      const screen = await render(
        <div style={{ width }}>
          <MessagesTimeline {...sceneProps("working")} />
        </div>,
        { wrapper: Providers },
      );
      try {
        await vi.waitFor(() => expect(lines()).toHaveLength(3));
        await vi.waitFor(() =>
          expect(document.querySelector("[data-started-thread='thread-prefs']")).not.toBeNull(),
        );
        const shown = (element: Element | null | undefined) =>
          element ? getComputedStyle(element).display !== "none" : null;
        for (const line of lines()) {
          expect(shown(line.querySelector("[data-agent-line-clock]"))).toBe(width > 360);
        }
        // Thread lines keep their clock at every width.
        expect(
          shown(
            document.querySelector("[data-started-thread='thread-proxy'] [data-agent-line-clock]"),
          ),
        ).toBe(true);
        const computer = [
          ...document.querySelectorAll<HTMLElement>("[data-started-thread='thread-prefs'] span"),
        ].find((span) => span.textContent === "on Studio PC");
        expect(shown(computer)).toBe(width > 360);
        // A thread's title starts where a subagent's name does, and its hidden
        // status label takes no room in the row.
        const threadLine = document.querySelector<HTMLElement>(
          "[data-started-thread='thread-proxy']",
        )!;
        const title = [...threadLine.querySelectorAll<HTMLElement>("span")].find(
          (span) => span.textContent === "Remove the legacy proxy setting",
        )!;
        const name = lines()[0]!.querySelector<HTMLElement>("[data-turn-live-agent-name]")!;
        expect(
          Math.abs(title.getBoundingClientRect().left - name.getBoundingClientRect().left),
        ).toBeLessThan(0.5);
        const statusLabel = threadLine.querySelector<HTMLElement>(
          "[data-started-thread-status-label]",
        )!;
        expect(getComputedStyle(statusLabel).position).toBe("absolute");
      } finally {
        await screen.unmount();
      }
    }
  });
});
