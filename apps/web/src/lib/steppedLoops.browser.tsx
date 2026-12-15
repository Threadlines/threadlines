import "../index.css";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { WorkingAnchorDots } from "../components/chat/WorkingAnchorDots";
import { WorkingShimmer } from "../components/chat/WorkingShimmer";
import { readAfterEachPaint } from "./frameProbe.browser-harness";
import { installSteppedLoops } from "./steppedLoops";

// Boxes sliding 300px a second, forever. At 30 poses a second one only ever
// sits on a multiple of 10px.
const SCENE = (
  <div style={{ position: "relative", width: 400, height: 60 }}>
    <style>{`
      @keyframes test-slide { from { transform: translateX(0); } to { transform: translateX(300px); } }
      .test-loop { position: absolute; left: 0; width: 4px; height: 4px; animation: test-slide 1s linear infinite; }
      .test-stepped { --loop-fps: 30; }
    `}</style>
    <div data-loop="plain" className="test-loop" style={{ top: 0 }} />
    <div data-loop="stepped" className="test-loop test-stepped" style={{ top: 10 }} />
    <div
      data-loop="late"
      className="test-loop test-stepped"
      style={{ top: 20, animationDuration: "2s", animationDelay: "137ms" }}
    />
    <div
      data-loop="held"
      className="test-loop test-stepped"
      style={{ top: 30, animationPlayState: "paused" }}
    />
  </div>
);

const POSE_MS = 1000 / 30;

function loopOf(name: string): { element: HTMLElement; animation: Animation } {
  const element = document.querySelector<HTMLElement>(`[data-loop="${name}"]`);
  const animation = element?.getAnimations()[0];
  if (!element || !animation) throw new Error(`no loop ${name}`);
  return { element, animation };
}

const isStepped = (animation: Animation) =>
  String(animation.effect?.getTiming().easing).startsWith("steps(");

/** The longest a run of frames is watched for what a test is about. */
const WATCH_CAP_MS = 10_000;

/**
 * Where each loop's box stands on every frame drawn, in px from where it
 * starts, until the run shows what the test is about (`enough`). It is not a
 * fixed stretch of time: a busy machine draws a frame or two in half a
 * second, which shows one pose and says nothing. A loop that never shows it
 * ends the run at the cap, and fails on what it did show.
 */
async function positionsUntil<Name extends string>(
  names: ReadonlyArray<Name>,
  enough: (positions: Record<Name, number[]>) => boolean,
): Promise<Record<Name, number[]>> {
  const positions = Object.fromEntries(names.map((name) => [name, [] as number[]])) as Record<
    Name,
    number[]
  >;
  const loops = names.map((name) => {
    const { element } = loopOf(name);
    return { name, element, origin: element.parentElement!.getBoundingClientRect().left };
  });
  let stop = () => {};
  await new Promise<void>((resolve) => {
    const cap = setTimeout(resolve, WATCH_CAP_MS);
    stop = readAfterEachPaint(() => {
      for (const loop of loops) {
        positions[loop.name].push(loop.element.getBoundingClientRect().left - loop.origin);
      }
      if (enough(positions)) {
        clearTimeout(cap);
        resolve();
      }
    });
  });
  stop();
  return positions;
}

const offGrid = (positions: ReadonlyArray<number>, grid: number) =>
  positions.filter((x) => Math.abs(x - Math.round(x / grid) * grid) > 0.01);

/** How far the moment a loop's first pose begins is from the grid stepped loops share, in ms. */
function msOffSharedGrid(animation: Animation, poseMs = POSE_MS): number {
  const begins = Number(animation.startTime) + (animation.effect?.getComputedTiming().delay ?? 0);
  const past = ((begins % poseMs) + poseMs) % poseMs;
  return Math.min(past, poseMs - past);
}

/** Step interval (`duration / steps`) for a stepped animation, in ms. */
function stepIntervalMs(animation: Animation): number {
  const timing = animation.effect?.getComputedTiming();
  const match = /^steps\((\d+)/.exec(String(timing?.easing ?? ""));
  if (!timing || !match) return Number.NaN;
  return Number(timing.duration) / Number(match[1]);
}

describe("installSteppedLoops", () => {
  let uninstall: (() => void) | undefined;
  const install = () => {
    uninstall = installSteppedLoops();
  };
  const hasBegun = (name: string) => typeof loopOf(name).animation.startTime === "number";
  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
  });

  it("shows a loop that asks for it 30 poses a second, on the grid stepped loops share, and leaves other loops alone", async () => {
    const screen = await render(SCENE);
    try {
      // It arrives after startup: these loops are already running, one still in its delay.
      await vi.waitFor(() => expect(hasBegun("stepped")).toBe(true), { timeout: 5_000 });
      install();
      await vi.waitFor(
        () => {
          expect(isStepped(loopOf("stepped").animation)).toBe(true);
          expect(isStepped(loopOf("late").animation)).toBe(true);
        },
        { timeout: 5_000 },
      );
      const { plain, stepped } = await positionsUntil(
        ["plain", "stepped"],
        (seen) => new Set(seen.stepped).size > 2 && offGrid(seen.plain, 10).length > 0,
      );
      expect(new Set(stepped).size).toBeGreaterThan(2);
      expect(offGrid(stepped, 10)).toEqual([]);
      expect(offGrid(plain, 10).length).toBeGreaterThan(0);
      expect(isStepped(loopOf("plain").animation)).toBe(false);
      // Started at another moment, with a delay and another length: the same grid.
      expect(msOffSharedGrid(loopOf("stepped").animation)).toBeLessThan(0.05);
      expect(msOffSharedGrid(loopOf("late").animation)).toBeLessThan(0.05);
      // A loop that began paused sent its start before it ran: it is stepped as it comes around.
      loopOf("held").element.style.animationPlayState = "running";
      await vi.waitFor(() => expect(isStepped(loopOf("held").animation)).toBe(true), {
        timeout: 5_000,
      });
    } finally {
      await screen.unmount();
    }
  });

  it("keeps stepped loops at 30 fps across window blur and loops started while blurred", async () => {
    install();
    const screen = await render(SCENE);
    try {
      await vi.waitFor(() => expect(isStepped(loopOf("stepped").animation)).toBe(true), {
        timeout: 5_000,
      });

      window.dispatchEvent(new Event("blur"));
      // A loop that starts after blur is still stepped at 30 fps, never dropped to 4 fps.
      loopOf("held").element.style.animationPlayState = "running";
      await vi.waitFor(() => expect(isStepped(loopOf("held").animation)).toBe(true), {
        timeout: 5_000,
      });
      expect(Math.abs(stepIntervalMs(loopOf("stepped").animation) - POSE_MS)).toBeLessThan(0.05);
      expect(Math.abs(stepIntervalMs(loopOf("held").animation) - POSE_MS)).toBeLessThan(0.05);
      const { stepped } = await positionsUntil(
        ["stepped"],
        (seen) => new Set(seen.stepped).size > 2,
      );
      expect(offGrid(stepped, 10)).toEqual([]);
    } finally {
      window.dispatchEvent(new Event("focus"));
      await screen.unmount();
    }
  });

  it("steps the working dots' loops and the status word's sheen onto the shared 30 fps grid", async () => {
    install();
    const screen = await render(
      <>
        <WorkingAnchorDots state="thinking" />
        <WorkingShimmer text="Thinking" />
      </>,
    );
    try {
      const loops = () =>
        document
          .getAnimations()
          .filter((animation) => animation.effect?.getTiming().iterations === Infinity);
      // Three dots turning, each pulled to the center in its own loop, and the
      // compositor shimmer's mask + counter-translated glint (8 total).
      // The dots' loops start .6s in.
      await vi.waitFor(
        () => {
          expect(loops().length).toBe(8);
          expect(loops().filter((animation) => !isStepped(animation))).toEqual([]);
        },
        { timeout: 5_000 },
      );
      for (const animation of loops()) {
        expect(msOffSharedGrid(animation, POSE_MS)).toBeLessThan(0.05);
        expect(Math.abs(stepIntervalMs(animation) - POSE_MS)).toBeLessThan(0.05);
      }

      // Window blur leaves all 8 loops on the 30 fps grid with their original durations.
      window.dispatchEvent(new Event("blur"));
      for (const animation of loops()) {
        expect(msOffSharedGrid(animation, POSE_MS)).toBeLessThan(0.05);
        expect(Math.abs(stepIntervalMs(animation) - POSE_MS)).toBeLessThan(0.05);
      }
      expect(
        loops()
          .map((animation) => Number(animation.effect?.getComputedTiming().duration))
          .toSorted((a, b) => a - b),
      ).toEqual([2600, 2600, 3600, 3600, 3600, 8000, 8000, 8000]);
    } finally {
      window.dispatchEvent(new Event("focus"));
      await screen.unmount();
    }
  });
});
