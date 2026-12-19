import type { BackdropZone } from "@threadlines/contracts";
import {
  BACKDROP_FRAME_SANDBOX,
  buildBackdropFrameDocument,
} from "@threadlines/shared/themeBackdropFrame";
import { color, formatHex, relativeLuminance } from "@threadlines/shared/themeColor";
import { glassTextColors } from "@threadlines/shared/themeContrast";
import { BUILTIN_THEME_TOKENS } from "@threadlines/shared/themeBuiltinTokens";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

// The backdrop frame (packages/shared themes/backdropRuntime.ts) driven by hand,
// the way ThemeBackdropHost drives it, with its test hooks on.

/**
 * How long a wait on the frame may take. In the test browser the frame runs
 * on the page's main thread (a sandboxed frame gets no process of its own),
 * and each of its GL calls can wait on the GPU process. On CI that is one
 * software GPU shared by every test tab, and it has gone 6 s without letting
 * the frame draw or answer a probe. A healthy machine answers in milliseconds, and a wait
 * returns as soon as its check passes, so the room only costs time when the
 * machine is starved.
 */
const FRAME_WAIT_MS = 20_000;

/** Waits on the frame. It answers a probe between frames. */
const waitForFrame = <T,>(
  callback: () => T | Promise<T>,
  options?: { readonly timeout?: number; readonly interval?: number },
) => vi.waitFor(callback, { timeout: FRAME_WAIT_MS, interval: 50, ...options });

type Message = Record<string, unknown> & { type: string };
interface Probe {
  tints: Record<string, number>;
  boxes: Record<string, { maxR: number; maxG: number; maxB: number }>;
  worst: Record<string, { low: number; high: number }>;
  shown: Record<string, { low: number; high: number }>;
  drawnFrames: number;
  ticks: number;
  generation: number;
  workerAlive: boolean;
  throttle: number;
  t: number;
  staleDropped: number;
  fading: boolean;
  hasMask: boolean;
  frostPasses: number;
  tintMapPasses: number;
  tintMapStale: boolean;
  state: "running" | "hold" | "paused";
}

const tokens = BUILTIN_THEME_TOKENS.dark;
const texts = glassTextColors(tokens);

const LIVE = {
  motion: "live",
  visible: true,
  busy: false,
  idle: false,
  focused: false,
  power: "ac",
  thermal: "nominal",
  slowdown: 0,
} as const;

/** The reading column: text in its core, feathered 40 px around it. */
const COLUMN: BackdropZone = {
  id: "column",
  edge: "soft",
  shape: "rect",
  rect: { x: 160, y: 60, w: 480, h: 380 },
  core: { x: 200, y: 100, w: 400, h: 300 },
  tint: 0.2,
  tintColor: formatHex({ ...color(tokens.background), a: 1 }),
};

async function mountFrame() {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", BACKDROP_FRAME_SANDBOX);
  frame.srcdoc = buildBackdropFrameDocument({ testHooks: true });
  frame.style.cssText = "position:fixed;left:0;top:0;width:800px;height:500px;border:0";
  const messages: Message[] = [];
  const onMessage = (event: MessageEvent) => {
    if (event.source === frame.contentWindow) messages.push(event.data as Message);
  };
  window.addEventListener("message", onMessage);
  document.body.appendChild(frame);
  await waitForFrame(() => expect(messages.some((message) => message.type === "ready")).toBe(true));
  const post = (message: Record<string, unknown>) => frame.contentWindow?.postMessage(message, "*");
  /** The frame's state; `measure` also reads back each zone's frost box and tint (a GPU wait). */
  const probe = async (measure = false) => {
    const before = messages.length;
    post({ type: "test:probe", measure });
    return waitForFrame(() => {
      const found = messages.slice(before).find((message) => message.type === "test:probe");
      if (!found) throw new Error("no probe answer yet");
      return found as unknown as Probe;
    });
  };
  /**
   * What each zone's core shows now: capture switched on reads back the
   * picture on screen once, the probe carries it, and capture goes off again.
   * Left on through a fade, it reads back every 33 ms step, and on a busy CI
   * machine's shared software GPU that starves the frame past a probe's wait.
   */
  const shownNow = async () => {
    post({ type: "test:capture-shown", on: true });
    const answer = await probe();
    post({ type: "test:capture-shown", on: false });
    return answer.shown;
  };
  const start = (
    mode: "grid" | "pixels" | "canvas",
    script: string,
    zones: BackdropZone[] = [],
    textColors: ReadonlyArray<{ color: string; ratio: number }> = texts,
    still?: string,
  ) => {
    post({
      type: "init",
      mode,
      script,
      maxFps: 24,
      base: "dark",
      palette: { ...tokens },
      textColors: textColors.map((text) => text.color),
      textRatios: textColors.map((text) => text.ratio),
      blur: 16,
      ...(still ? { still } : {}),
    });
    post({ type: "viewport", width: 800, height: 500, dpr: window.devicePixelRatio || 1 });
    post({ type: "zones", zones });
    post({ type: "activity", activity: { working: 0, waiting: 0 } });
    post({ type: "conditions", conditions: LIVE });
  };
  const failure = () =>
    waitForFrame(() => {
      const found = messages.find((message) => message.type === "failure");
      if (!found) throw new Error("no failure yet");
      return found as Message & { reason: string; detail?: string };
    });
  /**
   * Waits for a frame past `count`. Art the frame stopped says why; a frame
   * that is only slow shows how far it got.
   */
  const framesAbove = (count: number) =>
    waitForFrame(async () => {
      const answer = await probe();
      const stopped = messages.find((message) => message.type === "failure");
      if (stopped) {
        throw new Error(
          `The art stopped: ${String(stopped.reason)} ${String(stopped.detail ?? "")}`,
        );
      }
      const { drawnFrames, ticks, generation, workerAlive, throttle, state } = answer;
      expect(
        drawnFrames,
        `the frame so far: ${JSON.stringify({ ticks, generation, workerAlive, throttle, state })}`,
      ).toBeGreaterThan(count);
      return answer;
    });
  const dispose = () => {
    window.removeEventListener("message", onMessage);
    frame.remove();
  };
  return { post, messages, probe, shownNow, start, failure, framesAbove, dispose };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const GRID_ART = `threadlines.backdrop({
  mode: "grid", cell: { width: 10, height: 14 }, glyphs: " .:+#",
  draw(grid, info) {
    for (let i = 0; i < grid.glyph.length; i++) {
      grid.glyph[i] = (i + Math.floor(info.t * 10)) % 5;
      grid.fg[i * 4] = 120; grid.fg[i * 4 + 1] = 200; grid.fg[i * 4 + 2] = 255; grid.fg[i * 4 + 3] = 255;
      grid.bg[i * 4 + 3] = 0;
    }
  },
});`;

/** Every glass text color, against the brightest pixel shown in the zone's core over every frame since capture began. */
function expectReadable(worst: { low: number; high: number } | undefined) {
  expect(worst).toBeDefined();
  for (const text of texts) {
    const ratio = (relativeLuminance(color(text.color)) + 0.05) / (worst!.high + 0.05);
    // 8-bit rounding of the shown pixels can land a hair under the exact ratio.
    expect([text.color, ratio >= text.ratio - 0.05]).toEqual([text.color, true]);
  }
}

let mounted: Awaited<ReturnType<typeof mountFrame>> | null = null;
afterEach(() => {
  mounted?.dispose();
  mounted = null;
});

// A few frame waits in a row can each take FRAME_WAIT_MS on a starved machine.
describe("backdrop frame", { timeout: 60_000 }, () => {
  it("keeps the page's timers on time while the art spins", async () => {
    mounted = await mountFrame();
    // Every frame holds the worker for SPIN_MS. Slowed twice, a tick has
    // 800 ms before it counts as missed, so the first frame comes back after
    // three misses rather than the art being stopped as too heavy (six) in
    // the middle of it.
    const SPIN_MS = 3_000;
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw() { const end = performance.now() + ${SPIN_MS}; while (performance.now() < end) {} } });`,
    );
    mounted.post({ type: "conditions", conditions: { ...LIVE, slowdown: 2 } });
    await waitForFrame(async () => expect((await mounted!.probe()).ticks).toBeGreaterThan(0));
    // A second of short timers, inside the art's first frame.
    let worst = 0;
    for (const until = performance.now() + 1_000; performance.now() < until;) {
      const asked = performance.now();
      await sleep(25);
      worst = Math.max(worst, performance.now() - asked - 25);
    }
    // On the page's thread, the art would hold a timer for most of a frame.
    // The frame's own drawing does run there in the test browser, and a
    // starved software GPU has held the page 140 ms on CI and seconds locally.
    expect(worst).toBeLessThan(SPIN_MS / 2);
    // Hold the art and let the frame in flight come back: Chromium lets a
    // worker stopped mid-spin run on for about 1.5 s, into the next test.
    // Art already stopped as too heavy has nothing left to wait for.
    mounted.post({ type: "conditions", conditions: { ...LIVE, slowdown: 2, busy: true } });
    await waitForFrame(async () => {
      const { ticks, drawnFrames, state } = await mounted!.probe();
      const stopped = mounted!.messages.some((message) => message.type === "failure");
      expect(
        stopped || (state === "hold" && ticks === drawnFrames),
        `state ${state}, ${ticks - drawnFrames} frame(s) in flight`,
      ).toBe(true);
    });
  });

  it("gives the art no network, nested scripts or fonts", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `const out = {};
      const settle = (key, promise) => promise.then(() => { out[key] = "open"; }, () => { out[key] = "blocked"; });
      try { settle("fetch", fetch("https://example.com/")); } catch { out.fetch = "blocked"; }
      try { const socket = new WebSocket("wss://example.com/"); socket.onopen = () => { out.socket = "open"; }; socket.onerror = () => { out.socket = "blocked"; }; } catch { out.socket = "blocked"; }
      // The prelude hides importScripts; reach the original to show the content policy holds on its own.
      try { WorkerGlobalScope.prototype.importScripts.call(self, "https://example.com/x.js"); out.scripts = "open"; } catch { out.scripts = "blocked"; }
      try { settle("font", new FontFace("x", "url(https://example.com/x.woff2)").load()); } catch { out.font = "blocked"; }
      threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw() { if (Object.keys(out).length === 4) throw new Error("reach " + JSON.stringify(out)); } });`,
    );
    const failure = await mounted.failure();
    expect(failure.reason).toBe("script-error");
    const reached = JSON.parse(failure.detail!.slice(failure.detail!.indexOf("{")));
    expect(reached).toEqual({
      fetch: "blocked",
      socket: "blocked",
      scripts: "blocked",
      font: "blocked",
    });
  });

  it("refuses art that declares a name the runtime needs, and says which", async () => {
    // A script's top-level `function` and `var` exist before any of the
    // script runs, the prelude included: these replace or hide what the
    // prelude reports, schedules and allocates with.
    for (const [declaration, name] of [
      ["function postMessage() {}", "postMessage"],
      ["var performance;", "performance"],
      ["function Uint8Array() {}", "Uint8Array"],
    ] as const) {
      mounted?.dispose();
      mounted = await mountFrame();
      mounted.start(
        "grid",
        `${declaration}
        threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #", draw() {} });`,
      );
      const failure = await mounted.failure();
      expect(failure.reason).toBe("script-error");
      expect(failure.detail).toContain(`declares ${name},`);
    }
  });

  it("takes the timers away from the art, the platform's copies too", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `const out = {};
      const levels = [self];
      for (let level = Object.getPrototypeOf(self); level; level = Object.getPrototypeOf(level)) levels.push(level);
      for (const name of ["setTimeout", "setInterval", "clearTimeout", "clearInterval"]) {
        out[name] = levels.some((level) => { try { level[name].call(self, () => {}, 0); return true; } catch { return false; } }) ? "open" : "closed";
      }
      threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw() { throw new Error("reach " + JSON.stringify(out)); } });`,
    );
    const failure = await mounted.failure();
    expect(JSON.parse(failure.detail!.slice(failure.detail!.indexOf("{")))).toEqual({
      setTimeout: "closed",
      setInterval: "closed",
      clearTimeout: "closed",
      clearInterval: "closed",
    });
  });

  it("reports the art's error even when the art makes errors unreadable", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `Object.defineProperty(Error, Symbol.hasInstance, { value() { throw 0; } });
      threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw() { throw new Error("broken on purpose"); } });`,
    );
    expect((await mounted.failure()).reason).toBe("script-error");
  });

  it("fails art whose worker never reports in, rather than waiting on it", async () => {
    mounted = await mountFrame();
    mounted.post({ type: "test:launch-ms", ms: 1_000 });
    mounted.post({ type: "test:mute-workers", on: true });
    mounted.start("grid", GRID_ART);
    const failure = await mounted.failure();
    expect([failure.reason, failure.detail]).toEqual([
      "script-error",
      "The art didn't start: its worker never reported in.",
    ]);
  });

  it("runs art that takes the global names for itself", async () => {
    // `let` at a script's top level hides a global name from every identifier
    // lookup in the script, the prelude's included.
    const taken =
      "Object, Math, Number, Array, Error, TypeError, ArrayBuffer, Int16Array, Uint8Array, " +
      "Uint8ClampedArray, Uint32Array, OffscreenCanvas, performance, setTimeout, queueMicrotask, " +
      "addEventListener, postMessage, globalThis, self, Date, JSON, Promise, Symbol, Reflect";
    for (const [mode, art] of [
      [
        "grid",
        `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #", draw(grid) { grid.glyph.fill(1); } });`,
      ],
      [
        "pixels",
        `threadlines.backdrop({ mode: "pixels", width: 16, height: 10, draw(pixels) { pixels.data.fill(255); } });`,
      ],
      [
        "canvas",
        `threadlines.backdrop({ mode: "canvas", context: "2d", draw(ctx) { ctx.fillRect(0, 0, 10, 10); } });`,
      ],
    ] as const) {
      mounted?.dispose();
      mounted = await mountFrame();
      mounted.start(mode, `let ${taken};\n${art}`);
      await mounted.framesAbove(1);
    }
  });

  it("terminates the worker while paused, remeasures new zones, and resumes the art's time", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [COLUMN]);
    await mounted.framesAbove(3);
    mounted.post({ type: "conditions", conditions: { ...LIVE, visible: false } });
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    const paused = await mounted.probe();
    await sleep(500);
    const later = await mounted.probe();
    expect(later.ticks).toBe(paused.ticks);
    expect(later.drawnFrames).toBe(paused.drawnFrames);

    // Zones still update while paused: the kept frame is measured again.
    mounted.post({ type: "zones", zones: [{ ...COLUMN, id: "composer" }] });
    await waitForFrame(async () =>
      expect(Object.keys((await mounted!.probe()).tints)).toEqual(["composer"]),
    );

    const resumedAt = performance.now();
    mounted.post({ type: "conditions", conditions: LIVE });
    const resumed = await mounted.framesAbove(paused.drawnFrames + 2);
    expect(resumed.generation).toBe(paused.generation + 1);
    expect(resumed.t).toBeGreaterThan(paused.t);
    expect(resumed.t - paused.t).toBeLessThan((performance.now() - resumedAt) / 1000 + 0.3);
  });

  it("dissolves the picture on screen into the art when it resumes after a pause", async () => {
    mounted = await mountFrame();
    // The art's first worker paints white. A worker started after a pause
    // begins its own state over, and this one paints black.
    mounted.start(
      "grid",
      `let first = true;
      threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        setup(info) { first = info.frame === 1; },
        draw(grid) {
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.glyph[i] = -1;
            grid.bg.fill(first ? 255 : 0, i * 4, i * 4 + 3);
            grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [COLUMN],
      [],
    );
    await mounted.framesAbove(4);
    mounted.post({ type: "conditions", conditions: { ...LIVE, visible: false } });
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    const paused = await mounted.probe();
    // A minute-long fade: however slow the machine, the checks below land in
    // its first part. The test ends it on purpose further down.
    mounted.post({ type: "test:fade-ms", ms: 60_000 });
    mounted.post({ type: "conditions", conditions: LIVE });

    const resumed = await mounted.framesAbove(paused.drawnFrames);
    expect(resumed.generation).toBe(paused.generation + 1);
    expect(resumed.fading).toBe(true);
    // The restarted art is black; the white from before the pause still shows over it.
    expect((await mounted.shownNow()).column?.high).toBeGreaterThan(0.25);

    // Held still mid-fade (the user drags a divider), the fade holds too:
    // even cut short to end at once, it waits for the art to run again.
    mounted.post({ type: "conditions", conditions: { ...LIVE, busy: true } });
    await waitForFrame(async () => expect((await mounted!.probe()).state).toBe("hold"));
    mounted.post({ type: "test:fade-ms", ms: 1 });
    await sleep(500);
    expect((await mounted.probe()).fading).toBe(true);

    mounted.post({ type: "conditions", conditions: LIVE });
    await waitForFrame(async () => expect((await mounted!.probe()).fading).toBe(false), {
      interval: 100,
    });
    expect((await mounted.shownNow()).column?.high).toBeLessThan(0.05);
  });

  it("fades a theme's first frame in from the still the app shows until then", async () => {
    mounted = await mountFrame();
    const white = document.createElement("canvas");
    white.width = 16;
    white.height = 10;
    const context = white.getContext("2d")!;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, white.width, white.height);
    mounted.post({ type: "test:fade-ms", ms: 60_000 });
    // The art paints black; its still is white.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) {
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.glyph[i] = -1;
            grid.bg.fill(0, i * 4, i * 4 + 3);
            grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [COLUMN],
      [],
      white.toDataURL("image/png"),
    );
    const first = await mounted.framesAbove(0);
    expect(first.fading).toBe(true);
    expect((await mounted.shownNow()).column?.high).toBeGreaterThan(0.25);
    mounted.post({ type: "test:fade-ms", ms: 1 });
    await waitForFrame(async () => expect((await mounted!.probe()).fading).toBe(false), {
      interval: 100,
    });
    expect((await mounted.shownNow()).column?.high).toBeLessThan(0.05);
  });

  it("draws one frame for Motion: Still and stands on it, then moves on from it when Live", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [COLUMN]);
    mounted.post({ type: "conditions", conditions: { ...LIVE, motion: "still" } });
    const first = await mounted.framesAbove(0);
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    const standing = await mounted.probe();
    await sleep(600);
    // No more frames, and no worker: one frame, standing.
    const later = await mounted.probe();
    expect(later.drawnFrames).toBe(standing.drawnFrames);
    expect(later.workerAlive).toBe(false);
    expect(later.state).toBe("paused");

    // A new window size: one new frame for it, then it stands again.
    mounted.post({ type: "viewport", width: 700, height: 450, dpr: window.devicePixelRatio || 1 });
    const resized = await mounted.framesAbove(later.drawnFrames);
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    await sleep(400);
    expect((await mounted.probe()).drawnFrames).toBeLessThanOrEqual(resized.drawnFrames + 1);

    mounted.post({ type: "conditions", conditions: LIVE });
    const moving = await mounted.framesAbove(resized.drawnFrames + 2);
    expect(moving.generation).toBeGreaterThan(first.generation);
  });

  it("steps the rate down when ticks go unanswered, then stops the art as too heavy", async () => {
    mounted = await mountFrame();
    // In front, the art runs at its own 24 fps: even slowed twice (6 fps) a
    // reply is due within 333 ms, so a 700 ms frame misses at every rate,
    // with room to spare for a busy machine's late timers.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw() { const end = performance.now() + 700; while (performance.now() < end) {} } });`,
    );
    mounted.post({ type: "conditions", conditions: { ...LIVE, focused: true } });
    await waitForFrame(async () => expect((await mounted!.probe()).throttle).toBeGreaterThan(0), {
      interval: 50,
    });
    expect((await mounted.failure()).reason).toBe("too-heavy");
  });

  it("counts work the art defers past its frame, and slows art that hides it there", async () => {
    mounted = await mountFrame();
    // Each frame looks free, but queues 30 ms of work to run right after its
    // reply: over the 60 ms a second budget even when a busy machine (CI)
    // manages only a few frames a second.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw() { Promise.resolve().then(() => { const end = performance.now() + 30; while (performance.now() < end) {} }); } });`,
    );
    await waitForFrame(async () => expect((await mounted!.probe()).throttle).toBeGreaterThan(0), {
      interval: 250,
    });
  });

  it("counts work the art hides in reading its ticks", async () => {
    mounted = await mountFrame();
    // Every tick's data runs through the art's own getter, which spends 30 ms.
    mounted.start(
      "grid",
      `const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get;
      Object.defineProperty(MessageEvent.prototype, "data", { get() { const end = performance.now() + 30; while (performance.now() < end) {} return data.call(this); } });
      threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #", draw() {} });`,
    );
    await waitForFrame(async () => expect((await mounted!.probe()).throttle).toBeGreaterThan(0), {
      interval: 250,
    });
  });

  it("counts work the art hides in the fields its reply is built from", async () => {
    mounted = await mountFrame();
    // The art owns the grid it draws into: a getter there runs as the reply is built.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) {
          if (Object.getOwnPropertyDescriptor(grid, "cols").get) return;
          const cols = grid.cols;
          Object.defineProperty(grid, "cols", { configurable: true, get() { const end = performance.now() + 30; while (performance.now() < end) {} return cols; } });
        } });`,
    );
    await waitForFrame(async () => expect((await mounted!.probe()).throttle).toBeGreaterThan(0), {
      interval: 250,
    });
  });

  it("keeps counting work the art defers when the art patches the built-ins", async () => {
    mounted = await mountFrame();
    // The same hidden work, with Math.max made to say there was none: the
    // prelude measures with its own copy.
    mounted.start(
      "grid",
      `this.Math.max = () => 0;
      threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw() { Promise.resolve().then(() => { const end = performance.now() + 30; while (performance.now() < end) {} }); } });`,
    );
    await waitForFrame(async () => expect((await mounted!.probe()).throttle).toBeGreaterThan(0), {
      interval: 250,
    });
  });

  it("takes new text contrast while it runs, without starting the art over", async () => {
    mounted = await mountFrame();
    // White art; no text to keep readable yet, so the column keeps its floor.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) {
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.glyph[i] = -1;
            grid.bg.fill(255, i * 4, i * 4 + 4);
          }
        } });`,
      [COLUMN],
      [],
    );
    await mounted.framesAbove(3);
    const before = await mounted.probe(true);
    expect(before.tints.column).toBeCloseTo(COLUMN.tint, 2);
    // The Glass slider moved: the app's light text now needs 4.5:1 over that white.
    mounted.post({
      type: "glass",
      textColors: texts.map((text) => text.color),
      textRatios: texts.map(() => 4.5),
      clarity: 0,
    });
    await waitForFrame(async () =>
      expect((await mounted!.probe(true)).tints.column).toBeGreaterThan(0.5),
    );
    const after = await mounted.framesAbove(before.drawnFrames + 2);
    expect(after.generation).toBe(before.generation);
  });

  it("keeps column text readable when the art turns white", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid, info) {
          const white = info.t > 1;
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.glyph[i] = 1;
            grid.fg.fill(white ? 255 : 30, i * 4, i * 4 + 4);
            grid.bg.fill(white ? 255 : 10, i * 4, i * 4 + 4);
          }
        } });`,
      [COLUMN],
    );
    mounted.post({ type: "test:capture-shown", on: true });
    await waitForFrame(
      async () => expect((await mounted!.probe(true)).boxes.column?.maxR).toBe(1),
      {
        interval: 50,
      },
    );
    await mounted.framesAbove((await mounted.probe()).drawnFrames + 3);
    expectReadable((await mounted.probe()).worst.column);
  });

  it("shows the art as it is at Clear: no frost and no readability tint", async () => {
    mounted = await mountFrame();
    // Black and white stripes, one cell wide: frost blends them to grey.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid, info) {
          for (let i = 0; i < grid.glyph.length; i++) {
            const value = (i % info.cols) % 2 === 0 ? 255 : 0;
            grid.glyph[i] = 1;
            grid.fg.fill(value, i * 4, i * 4 + 3);
            grid.bg.fill(value, i * 4, i * 4 + 3);
            grid.fg[i * 4 + 3] = 255;
            grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [{ ...COLUMN, tint: 0 }],
    );
    mounted.post({ type: "test:capture-shown", on: true });
    // The theme's own: frosted to grey, and darkened further for the light text.
    await waitForFrame(async () =>
      expect((await mounted!.probe()).shown.column?.high).toBeLessThan(0.5),
    );
    mounted.post({
      type: "glass",
      textColors: texts.map((text) => text.color),
      textRatios: texts.map((text) => text.ratio),
      clarity: 1,
    });
    // Clear: the stripes come through sharp, full black and full white.
    await waitForFrame(async () => {
      const shown = (await mounted!.probe()).shown.column;
      expect(shown?.low).toBeLessThan(0.02);
      expect(shown?.high).toBeGreaterThan(0.98);
    });
  });

  it("preserves non-zero zone floors at Clear while skipping frost and tint-map work", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) { grid.glyph.fill(-1); grid.bg.fill(255); } });`,
      [{ ...COLUMN, tint: 0.5, tintColor: "#000000" }],
    );
    mounted.post({
      type: "glass",
      textColors: texts.map((text) => text.color),
      textRatios: texts.map((text) => text.ratio),
      clarity: 1,
    });
    await mounted.framesAbove(3);
    // White art blended 50% with black floor is mid-gray (~0.21 luminance), never raw white (~1.0).
    const shown = await mounted.shownNow();
    expect(shown.column?.high).toBeLessThan(0.35);
    expect(shown.column?.low).toBeGreaterThan(0.1);
    // Test probe with measure=true still computes frost on demand when skipped at Clear.
    const measured = await mounted.probe(true);
    expect(measured.boxes.column?.maxR).toBe(1);
  });

  it("reuses bitmap texture storage across steady-state canvas frames and handles resize and webgl2 stats", async () => {
    mounted = await mountFrame();
    mounted.start(
      "canvas",
      `threadlines.backdrop({ mode: "canvas", context: "webgl2",
        draw(gl, info) {
          gl.viewport(0, 0, info.cols, info.rows);
          const bright = info.frame >= 3 ? 1.0 : 0.0;
          gl.clearColor(bright, bright, bright, 1.0);
          gl.clear(gl.COLOR_BUFFER_BIT);
        } });`,
      [{ ...COLUMN, tint: 0 }],
    );
    mounted.post({
      type: "glass",
      textColors: texts.map((text) => text.color),
      textRatios: texts.map((text) => text.ratio),
      clarity: 1,
    });
    await mounted.framesAbove(4);
    expect((await mounted.shownNow()).column?.high).toBeGreaterThan(0.95);
    // Resize reallocates texture storage and keeps drawing.
    mounted.post({ type: "viewport", width: 640, height: 420, dpr: 1 });
    await mounted.framesAbove((await mounted.probe()).drawnFrames + 2);
    expect((await mounted.shownNow()).column?.high).toBeGreaterThan(0.95);
    const stats = await waitForFrame(
      () => {
        const found = mounted!.messages.findLast((message) => message.type === "stats");
        if (!found) throw new Error("no stats yet");
        return found;
      },
      { interval: 100 },
    );
    expect(stats.canvasContext).toBe("webgl2");
    expect(mounted.messages.some((message) => message.type === "failure")).toBe(false);
  });

  it("batches clicks without losing them across ticks or resize, clears them on pause, and gates hover behind opt-in", async () => {
    mounted = await mountFrame();
    // 1 fps makes batching multiple clicks before the next tick deterministic.
    // Red channel encodes total clicks seen by draw (x60), green encodes setup clicks (must stay 0),
    // blue encodes whether hover coordinates ever showed up (must stay 0 without hover: true).
    mounted.post({
      type: "init",
      mode: "grid",
      script: `Object.prototype.hover = true;
        let totalClicks = 0, setupClicks = 0, sawHover = 0;
        threadlines.backdrop({ mode: "grid", cell: { width: 20, height: 20 }, glyphs: " ",
          setup(info) {
            setupClicks += info.pointer.clicks.length;
            Object.freeze(info);
          },
          draw(grid, info) {
            totalClicks += info.pointer.clicks.length;
            if (info.pointer.inside || info.pointer.x !== 0 || info.pointer.y !== 0) sawHover = 1;
            const r = Math.min(255, totalClicks * 60);
            const g = setupClicks > 0 ? 255 : 0;
            const b = sawHover ? 255 : 0;
            for (let i = 0; i < grid.glyph.length; i++) {
              grid.glyph[i] = -1;
              grid.bg[i * 4] = r; grid.bg[i * 4 + 1] = g; grid.bg[i * 4 + 2] = b; grid.bg[i * 4 + 3] = 255;
            }
          } });`,
      maxFps: 1,
      base: "dark",
      palette: { ...tokens },
      textColors: texts.map((text) => text.color),
      textRatios: texts.map((text) => text.ratio),
      blur: 16,
      clarity: 1,
    });
    mounted.post({ type: "viewport", width: 800, height: 500, dpr: 1 });
    mounted.post({ type: "zones", zones: [{ ...COLUMN, tint: 0 }] });
    mounted.post({ type: "conditions", conditions: { ...LIVE, focused: true } });

    const caps = await waitForFrame(() => {
      const found = mounted!.messages.find((message) => message.type === "capabilities");
      if (!found) throw new Error("no capabilities yet");
      return found;
    });
    expect(caps.hover).toBe(false);
    await mounted.framesAbove(1);

    // Send two clicks and a hover move + viewport resize before the next 1 fps tick.
    mounted.post({ type: "pointer", kind: "move", x: 123, y: 456 });
    mounted.post({ type: "pointer", kind: "click", x: 100, y: 120 });
    mounted.post({ type: "pointer", kind: "click", x: 200, y: 220 });
    mounted.post({ type: "viewport", width: 760, height: 480, dpr: 1 });

    // Count ticks already sent, including any draw still in flight. Wait for
    // a frame that started after the clicks and resize before reading pixels.
    const afterResize = await mounted.probe();
    await mounted.framesAbove(afterResize.ticks);
    const measured = await mounted.probe(true);
    // 2 clicks * 60 = 120 / 255 ~= 0.47; setupClicks = 0; sawHover = 0.
    expect(measured.boxes.column?.maxR).toBeGreaterThan(0.4);
    expect(measured.boxes.column?.maxG).toBe(0);
    expect(measured.boxes.column?.maxB).toBe(0);

    // Queue a click before pausing and another while paused: pausing drops pending input
    // so the restarted worker starts clean once the resume fade finishes.
    mounted.post({ type: "pointer", kind: "click", x: 250, y: 250 });
    mounted.post({ type: "conditions", conditions: { ...LIVE, visible: false } });
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    const paused = await mounted.probe();
    mounted.post({ type: "pointer", kind: "click", x: 300, y: 300 });
    mounted.post({ type: "conditions", conditions: { ...LIVE, focused: true } });
    await mounted.framesAbove(paused.drawnFrames);
    await waitForFrame(async () => expect((await mounted!.probe()).fading).toBe(false));
    const afterResume = await mounted.probe(true);
    expect(afterResume.boxes.column?.maxR).toBe(0);
  });

  it("delivers hover coordinates when opted in and clears inside on leave", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 20, height: 20 }, glyphs: " ", hover: true,
        draw(grid, info) {
          const on = info.pointer.inside && info.pointer.x === 320 && info.pointer.y === 240;
          const v = on ? 255 : 0;
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.glyph[i] = -1;
            grid.bg[i * 4] = v; grid.bg[i * 4 + 1] = v; grid.bg[i * 4 + 2] = v; grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [{ ...COLUMN, tint: 0 }],
    );
    const caps = await waitForFrame(() => {
      const found = mounted!.messages.find((message) => message.type === "capabilities");
      if (!found) throw new Error("no capabilities yet");
      return found;
    });
    expect(caps.hover).toBe(true);
    mounted.post({ type: "pointer", kind: "move", x: 320, y: 240 });
    await waitForFrame(async () =>
      expect((await mounted!.probe(true)).boxes.column?.maxR).toBeGreaterThan(0.95),
    );
    mounted.post({ type: "pointer", kind: "leave" });
    await waitForFrame(async () =>
      expect((await mounted!.probe(true)).boxes.column?.maxR).toBeLessThan(0.05),
    );
  });

  it("rejects a non-boolean hover declaration", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #", hover: "yes", draw() {} });`,
    );
    const failure = await mounted.failure();
    expect(failure.reason).toBe("script-error");
    expect(failure.detail).toContain("hover");
  });

  it("keeps column text readable over one-pixel white lines on black", async () => {
    mounted = await mountFrame();
    mounted.start(
      "canvas",
      `threadlines.backdrop({ mode: "canvas", context: "2d",
        draw(ctx, info) {
          ctx.fillStyle = "#000"; ctx.fillRect(0, 0, info.width, info.height);
          ctx.fillStyle = "#fff";
          const pixel = 1 / info.scale;
          for (let x = 0; x < info.width; x += 6) ctx.fillRect(x, 0, pixel, info.height);
          for (let y = 0; y < info.height; y += 9) ctx.fillRect(0, y, info.width, pixel);
        } });`,
      [COLUMN],
    );
    mounted.post({ type: "test:capture-shown", on: true });
    await mounted.framesAbove(6);
    const answer = await mounted.probe();
    expectReadable(answer.worst.column);
    expect(mounted.messages.some((message) => message.type === "failure")).toBe(false);
  });

  it("keeps a core readable where another zone's feather in another color crosses it", async () => {
    mounted = await mountFrame();
    // A gray-tinted zone whose feather reaches into the column's core: the gray
    // needs far more tint than the column's own color to hold the same text.
    const crossing: BackdropZone = {
      id: "crossing",
      edge: "soft",
      shape: "rect",
      rect: { x: 420, y: 60, w: 360, h: 380 },
      core: { x: 640, y: 100, w: 120, h: 300 },
      tint: 0.2,
      tintColor: "#666666",
    };
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) { grid.glyph.fill(-1); grid.bg.fill(255); } });`,
      [COLUMN, crossing],
    );
    mounted.post({ type: "test:capture-shown", on: true });
    await mounted.framesAbove(6);
    expectReadable((await mounted.probe()).worst.column);
  });

  it("draws a new theme's first frame at once, even while the app is busy, and says so at once", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [COLUMN]);
    // Arrow keys previewing themes keep the app busy.
    mounted.post({ type: "conditions", conditions: { ...LIVE, busy: true } });
    const first = await waitForFrame(
      () => {
        const beat = mounted!.messages.find(
          (message) => message.type === "heartbeat" && Number(message.frame) > 0,
        );
        if (!beat) throw new Error("no frame announced yet");
        return beat;
      },
      { interval: 20 },
    );
    // Announced on the first frame, not on the next once-a-second heartbeat.
    expect(first.frame).toBe(1);
    // After it, busy holds the art.
    await sleep(300);
    expect((await mounted.probe()).drawnFrames).toBe(1);
  });

  it("runs at a quarter of its rate when the CPU watchdog has slowed it twice, and says it is throttled", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [COLUMN]);
    mounted.post({ type: "conditions", conditions: { ...LIVE, slowdown: 2 } });
    const stats = await waitForFrame(
      () => {
        const all = mounted!.messages.filter(
          (message) => message.type === "stats" && Number(message.fps) > 0,
        );
        if (all.length < 2) throw new Error("not enough stats yet");
        return all.at(-1)!;
      },
      { interval: 100 },
    );
    // Behind other apps the art runs at 10 fps; slowed twice, 2.5.
    expect(Number(stats.fps)).toBeLessThan(5);
    expect(stats.throttled).toBe(true);
  });

  it("rounds a hard zone's corners like the surface over it, leaving the corners to the art", async () => {
    mounted = await mountFrame();
    // White glass over black art: a square zone is white edge to edge; a
    // rounded one (the composer's outline) leaves its corners black.
    const hardZone = (id: string, x: number, radii?: BackdropZone["radii"]): BackdropZone => ({
      id,
      edge: "hard",
      shape: "rect",
      rect: { x, y: 100, w: 200, h: 120 },
      core: { x, y: 100, w: 200, h: 120 },
      ...(radii ? { radii } : {}),
      tint: 1,
      tintColor: "#ffffff",
    });
    mounted.start(
      "canvas",
      `threadlines.backdrop({ mode: "canvas", context: "2d",
        draw(ctx, info) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, info.width, info.height); } });`,
      [hardZone("square", 100), hardZone("round", 450, [24, 24, 24, 24])],
    );
    mounted.post({ type: "test:capture-shown", on: true });
    await mounted.framesAbove(4);
    const { worst } = await mounted.probe();
    expect(worst.square?.low).toBeGreaterThan(0.9);
    expect(worst.round?.high).toBeGreaterThan(0.9);
    expect(worst.round?.low).toBeLessThan(0.05);
  });

  it("tints each zone in its own color however many kinds a layout has, and follows a zone that moves", async () => {
    mounted = await mountFrame();
    // Six opaque zones, each its own gray, over black art: more kinds of zone
    // than one layer of the zone mask holds.
    const grays = [40, 80, 120, 160, 200, 240];
    const zoneAt = (index: number, y: number): BackdropZone => {
      const rect = { x: 20 + index * 130, y, w: 100, h: 120 };
      const gray = grays[index]!.toString(16).padStart(2, "0");
      return {
        id: `zone-${index}`,
        edge: "hard",
        shape: "rect",
        rect,
        core: rect,
        tint: 1,
        tintColor: `#${gray}${gray}${gray}`,
      };
    };
    const zones = grays.map((_, index) => zoneAt(index, 60));
    mounted.start(
      "canvas",
      `threadlines.backdrop({ mode: "canvas", context: "2d",
        draw(ctx, info) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, info.width, info.height); } });`,
      zones,
    );
    await mounted.framesAbove(2);
    const expectOwnGray = (shown: Record<string, { low: number; high: number }>, index: number) => {
      const own = relativeLuminance(color(zones[index]!.tintColor));
      expect([index, shown[`zone-${index}`]?.low]).toEqual([index, expect.closeTo(own, 3)]);
      expect([index, shown[`zone-${index}`]?.high]).toEqual([index, expect.closeTo(own, 3)]);
    };
    const first = await mounted.shownNow();
    for (const index of grays.keys()) expectOwnGray(first, index);
    // The last zone moves down: its gray shows where it stands now.
    mounted.post({ type: "zones", zones: [...zones.slice(0, 5), zoneAt(5, 300)] });
    expectOwnGray(await mounted.shownNow(), 5);
  });

  it("keeps column text readable where a tint passes, fails, then passes again", async () => {
    mounted = await mountFrame();
    // Black text under green glass: red art passes with no tint, fails as
    // the green dims it, passes again near opaque. Black art beside it needs
    // most of the green, so the map must not blend the two into the gap.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) {
          grid.glyph.fill(-1);
          for (let i = 0; i < grid.cols * grid.rows; i++) {
            const red = (i % grid.cols) < grid.cols / 2;
            grid.bg[i * 4] = red ? 255 : 0; grid.bg[i * 4 + 1] = 0; grid.bg[i * 4 + 2] = 0; grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [{ ...COLUMN, tint: 0, tintColor: "#00a000" }],
      [{ color: "#000000", ratio: 4.5 }],
    );
    mounted.post({ type: "test:capture-shown", on: true });
    await mounted.framesAbove(6);
    const darkest = (await mounted.probe()).worst.column!.low;
    // 8-bit rounding of the shown pixels can land a hair under the exact ratio.
    expect((darkest + 0.05) / 0.05).toBeGreaterThanOrEqual(4.45);
  });

  it("keeps column text readable where tiled cells let an angled background show", async () => {
    mounted = await mountFrame();
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #", gap: 2,
        background: ["#000000", "#ffffff"], backgroundAngle: 90,
        draw(grid) {
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.glyph[i] = -1;
            grid.bg[i * 4] = 0; grid.bg[i * 4 + 1] = 0; grid.bg[i * 4 + 2] = 0; grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [COLUMN],
    );
    mounted.post({ type: "test:capture-shown", on: true });
    await mounted.framesAbove(6);
    const answer = await mounted.probe(true);
    // Black cells, but the seams show the gradient, white toward the right, and the frost carries it.
    expect(answer.boxes.column!.maxR).toBeGreaterThan(0.1);
    expectReadable(answer.worst.column);
    expect(mounted.messages.some((message) => message.type === "failure")).toBe(false);
  });

  it("reports a lost graphics context", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART);
    await mounted.framesAbove(2);
    mounted.post({ type: "test:lose-context" });
    expect((await mounted.failure()).reason).toBe("context-lost");
  });

  it("ignores replies from a terminated worker generation", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART);
    await mounted.framesAbove(2);
    mounted.post({ type: "conditions", conditions: { ...LIVE, visible: false } });
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    mounted.post({ type: "conditions", conditions: LIVE });
    const resumed = await mounted.framesAbove((await mounted.probe()).drawnFrames + 1);
    mounted.post({ type: "test:replay-stale" });
    await waitForFrame(async () =>
      expect((await mounted!.probe()).staleDropped).toBeGreaterThan(resumed.staleDropped),
    );
    await mounted.framesAbove(resumed.drawnFrames + 2);
    expect(mounted.messages.some((message) => message.type === "failure")).toBe(false);
  });

  it("freezes ticks while held unfocused, keeps the worker warm, and resumes immediately from the same scene", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [COLUMN]);
    await mounted.framesAbove(3);

    mounted.post({ type: "conditions", conditions: { ...LIVE, hold: true } });
    await waitForFrame(async () => {
      const p = await mounted!.probe();
      expect(p.state).toBe("hold");
      expect(p.ticks).toBe(p.drawnFrames);
    });
    const held = await mounted.probe();
    expect(held.workerAlive).toBe(true);

    // Resize, activity changes, and turn-done pulses while held must not wake ticks.
    mounted.post({ type: "viewport", width: 760, height: 480, dpr: window.devicePixelRatio || 1 });
    mounted.post({ type: "activity", activity: { working: 2, waiting: 0 } });
    mounted.post({ type: "pulse", kind: "turn-done" });
    await sleep(350);
    const stillHeld = await mounted.probe();
    expect(stillHeld.state).toBe("hold");
    expect(stillHeld.workerAlive).toBe(true);
    expect(stillHeld.generation).toBe(held.generation);
    expect(stillHeld.ticks).toBe(held.ticks);
    expect(stillHeld.drawnFrames).toBe(held.drawnFrames);

    // Clearing hold resumes immediately without restarting the worker, fading, or jumping art time.
    const resumedAt = performance.now();
    mounted.post({ type: "conditions", conditions: { ...LIVE, focused: true } });
    const resumed = await mounted.framesAbove(stillHeld.drawnFrames);
    expect(resumed.generation).toBe(stillHeld.generation);
    expect(resumed.fading).toBe(false);
    expect(resumed.t).toBeGreaterThan(stillHeld.t);
    expect(resumed.t - stillHeld.t).toBeLessThan((performance.now() - resumedAt) / 1000 + 0.25);
  });

  it("draws no frost or tint map behind glass that hides the whole window, and both the moment it doesn't", async () => {
    mounted = await mountFrame();
    const solid = (x: number, w: number): BackdropZone => ({
      id: `solid-${x}`,
      edge: "hard",
      shape: "rect",
      rect: { x, y: -1, w, h: 502 },
      core: { x, y: -1, w, h: 502 },
      tint: 1,
      tintColor: COLUMN.tintColor,
    });
    mounted.start("grid", GRID_ART, [solid(-1, 302), solid(300, 501)]);
    const covered = await mounted.framesAbove(6);
    expect(covered).toMatchObject({ frostPasses: 0, tintMapPasses: 0 });

    // Held there, as the app does, dragging Glass up from Solid frosts the frame on screen.
    mounted.post({ type: "conditions", conditions: { ...LIVE, hold: true } });
    await waitForFrame(async () => expect((await mounted!.probe()).state).toBe("hold"));
    const held = await mounted.probe();
    mounted.post({ type: "zones", zones: [solid(-1, 302), { ...solid(300, 501), tint: 0.2 }] });
    const shown = await mounted.shownNow();
    expect(shown["solid-300"]!.high).not.toBeCloseTo(relativeLuminance(color(COLUMN.tintColor)), 3);
    const after = await mounted.probe();
    expect(after.ticks).toBe(held.ticks);
    expect(after.frostPasses).toBe(1);
    expect(after.tintMapPasses).toBe(1);
  });

  it("drops clicks made behind opaque glass, rather than answering them all when the art shows again", async () => {
    mounted = await mountFrame();
    const wall: BackdropZone = {
      ...COLUMN,
      edge: "hard",
      rect: { x: -1, y: -1, w: 802, h: 502 },
      core: { x: -1, y: -1, w: 802, h: 502 },
      tint: 1,
    };
    // Any click turns the art white for good.
    mounted.start(
      "grid",
      `let lit = 0;
      threadlines.backdrop({ mode: "grid", cell: { width: 20, height: 20 }, glyphs: " ",
        draw(grid, info) {
          if (info.pointer.clicks.length > 0) lit = 255;
          grid.glyph.fill(-1);
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.bg[i * 4] = lit; grid.bg[i * 4 + 1] = lit; grid.bg[i * 4 + 2] = lit; grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [wall],
    );
    await mounted.framesAbove(1);
    mounted.post({ type: "conditions", conditions: { ...LIVE, hold: true } });
    for (let index = 0; index < 5; index++) {
      mounted.post({ type: "pointer", kind: "click", x: 300, y: 200 });
    }
    mounted.post({ type: "zones", zones: [COLUMN] });
    mounted.post({ type: "conditions", conditions: { ...LIVE, focused: true } });
    const shown = await mounted.probe();
    await mounted.framesAbove(shown.drawnFrames + 3);
    expect((await mounted.probe(true)).boxes.column?.maxR).toBe(0);
    mounted.post({ type: "pointer", kind: "click", x: 300, y: 200 });
    await waitForFrame(async () =>
      expect((await mounted!.probe(true)).boxes.column?.maxR).toBeGreaterThan(0.95),
    );
  });

  it("tints the art's first frame for itself after the graphics come back, not for the ground before it", async () => {
    mounted = await mountFrame();
    // White art over a dark ground, at one frame a second: the next tints are far off.
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) { grid.glyph.fill(-1); grid.bg.fill(255); } });`,
      [COLUMN],
    );
    await mounted.framesAbove(1);
    mounted.post({ type: "test:capture-shown", on: true });
    mounted.post({ type: "test:lose-context" });
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    const lost = await mounted.probe();
    mounted.post({ type: "test:restore-context" });
    await mounted.framesAbove(lost.drawnFrames + 2);
    expectReadable((await mounted.probe()).worst.column);
  });

  it("still frosts an opaque zone's feather, which lets the art through", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [{ ...COLUMN, tint: 1 }]);
    const drawn = await mounted.framesAbove(4);
    expect(drawn.frostPasses).toBeGreaterThanOrEqual(drawn.drawnFrames);
    expect(drawn.tintMapPasses).toBe(0);
  });

  it("works patch tints out a few times a second, at once for new zones or text, and for the frame it stops on", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [COLUMN]);
    mounted.post({ type: "conditions", conditions: { ...LIVE, focused: true } });
    const from = await mounted.framesAbove(5);
    const fromAt = performance.now();
    const to = await mounted.framesAbove(from.drawnFrames + 40);
    const elapsed = performance.now() - fromAt;
    const passes = to.tintMapPasses - from.tintMapPasses;
    expect(passes).toBeGreaterThan(0);
    // At most one each 120 ms, with room for the probes' own timing.
    expect(passes).toBeLessThanOrEqual(Math.ceil(elapsed / 120) + 2);
    expect(to.frostPasses - from.frostPasses).toBeGreaterThanOrEqual(40);

    // Stopped on a frame: its tints are its own, then each change draws them once.
    mounted.post({ type: "conditions", conditions: { ...LIVE, hold: true } });
    await waitForFrame(async () => {
      const p = await mounted!.probe();
      expect(p.state).toBe("hold");
      expect(p.ticks).toBe(p.drawnFrames);
    });
    const held = await mounted.probe();
    expect(held.tintMapStale).toBe(false);
    mounted.post({ type: "zones", zones: [{ ...COLUMN, tint: 0.3 }] });
    expect((await mounted.probe()).tintMapPasses).toBe(held.tintMapPasses + 1);
    mounted.post({
      type: "glass",
      textColors: texts.map((text) => text.color),
      textRatios: texts.map(() => 3),
      clarity: 0.5,
    });
    expect((await mounted.probe()).tintMapPasses).toBe(held.tintMapPasses + 2);
    mounted.post({ type: "viewport", width: 760, height: 480, dpr: window.devicePixelRatio || 1 });
    expect((await mounted.probe()).tintMapPasses).toBe(held.tintMapPasses + 3);
  });

  it("lets Motion: Still shut down its worker even when hold is set", async () => {
    mounted = await mountFrame();
    mounted.start("grid", GRID_ART, [COLUMN]);
    mounted.post({ type: "conditions", conditions: { ...LIVE, motion: "still", hold: true } });
    await mounted.framesAbove(0);
    await waitForFrame(async () => {
      const p = await mounted!.probe();
      expect(p.workerAlive).toBe(false);
      expect(p.state).toBe("paused");
    });
  });

  it("redraws one frame without fading when a context restores or a theme opens during hold", async () => {
    mounted = await mountFrame();
    const white = document.createElement("canvas");
    white.width = 16;
    white.height = 10;
    const context = white.getContext("2d")!;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, white.width, white.height);

    // Opening while already held paints the first frame directly (no frozen fade), then holds.
    mounted.post({ type: "test:fade-ms", ms: 60_000 });
    mounted.start(
      "grid",
      `threadlines.backdrop({ mode: "grid", cell: { width: 10, height: 14 }, glyphs: " #",
        draw(grid) {
          for (let i = 0; i < grid.glyph.length; i++) {
            grid.glyph[i] = -1;
            grid.bg.fill(0, i * 4, i * 4 + 3);
            grid.bg[i * 4 + 3] = 255;
          }
        } });`,
      [COLUMN],
      [],
      white.toDataURL("image/png"),
    );
    mounted.post({ type: "conditions", conditions: { ...LIVE, hold: true } });
    const first = await mounted.framesAbove(0);
    expect(first.fading).toBe(false);
    expect((await mounted.shownNow()).column?.high).toBeLessThan(0.05);
    await waitForFrame(async () => expect((await mounted!.probe()).state).toBe("hold"));

    // Losing and restoring the WebGL context while held clears `shown`, repaints one frame, then holds again.
    const beforeLoss = await mounted.probe();
    mounted.post({ type: "test:lose-context" });
    await waitForFrame(async () => expect((await mounted!.probe()).workerAlive).toBe(false));
    mounted.post({ type: "test:restore-context" });
    const restored = await mounted.framesAbove(beforeLoss.drawnFrames);
    expect(restored.fading).toBe(false);
    await waitForFrame(async () => {
      const p = await mounted!.probe();
      expect(p.state).toBe("hold");
      expect(p.workerAlive).toBe(true);
    });
    expect(mounted.messages.some((message) => message.type === "failure")).toBe(false);
  });

  it("retains canvas artwork through a Motion: Still fade, captures downscaled stills, and resumes cleanly after hiding", async () => {
    mounted = await mountFrame();
    const black = document.createElement("canvas");
    black.width = 16;
    black.height = 10;
    const context = black.getContext("2d")!;
    context.fillStyle = "#000";
    context.fillRect(0, 0, black.width, black.height);

    // WebGL2 canvas paints bright white over a dark theme base; the still is black.
    // Under Motion: Still, frame 1 triggers a fade from the still and immediately
    // pauses the worker, so `gpu.source` must stay alive until the fade finishes.
    mounted.post({ type: "test:fade-ms", ms: 200 });
    mounted.start(
      "canvas",
      `threadlines.backdrop({ mode: "canvas", context: "webgl2",
        draw(gl, info) {
          gl.viewport(0, 0, info.cols, info.rows);
          gl.clearColor(1.0, 1.0, 1.0, 1.0);
          gl.clear(gl.COLOR_BUFFER_BIT);
        } });`,
      [{ ...COLUMN, tint: 0 }],
      [],
      black.toDataURL("image/png"),
    );
    mounted.post({
      type: "glass",
      textColors: [],
      textRatios: [],
      clarity: 1,
    });
    mounted.post({ type: "conditions", conditions: { ...LIVE, motion: "still" } });

    await mounted.framesAbove(0);
    await waitForFrame(async () => {
      const p = await mounted!.probe();
      expect(p.workerAlive).toBe(false);
      expect(p.state).toBe("paused");
      expect(p.fading).toBe(false);
    });
    // Final standing pixels must be the white canvas art, never the dark theme base.
    expect((await mounted.shownNow()).column?.high).toBeGreaterThan(0.95);

    // Capturing a downscaled still builds mipmaps on a temporary copy of single-level `gpu.art`.
    const requestId = "still-mip-check";
    mounted.post({ type: "capture-still", requestId, width: 160, height: 100 });
    const stillReply = await waitForFrame(() => {
      const found = mounted!.messages.find(
        (message) => message.type === "still" && message.requestId === requestId,
      );
      if (!found) throw new Error("no still yet");
      return found as Message & { dataUrl: string };
    });
    expect(stillReply.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
    const decoded = new Image();
    decoded.src = stillReply.dataUrl;
    await decoded.decode();
    expect([decoded.width, decoded.height]).toEqual([160, 100]);
    const checkCanvas = document.createElement("canvas");
    checkCanvas.width = 160;
    checkCanvas.height = 100;
    const checkCtx = checkCanvas.getContext("2d")!;
    checkCtx.drawImage(decoded, 0, 0);
    const [r, g, b] = checkCtx.getImageData(80, 50, 1, 1).data;
    expect([r, g, b]).toEqual([255, 255, 255]);

    // Resizing while paused (e.g. idle or busy) must resample the retained canvas
    // art target instead of wiping it to the dark theme base color.
    mounted.post({ type: "conditions", conditions: { ...LIVE, idle: true } });
    await waitForFrame(async () => expect((await mounted!.probe()).state).toBe("paused"));
    mounted.post({ type: "viewport", width: 720, height: 460, dpr: 1 });
    expect((await mounted.shownNow()).column?.high).toBeGreaterThan(0.95);

    // Hiding drops the zone mask and keeps it dropped across hidden zone/glass
    // messages; becoming visible again rebuilds it cleanly.
    mounted.post({ type: "conditions", conditions: { ...LIVE, visible: false } });
    await waitForFrame(async () => {
      const p = await mounted!.probe();
      expect(p.state).toBe("paused");
      expect(p.hasMask).toBe(false);
    });
    mounted.post({ type: "zones", zones: [{ ...COLUMN, id: "hidden-zone", tint: 0 }] });
    mounted.post({ type: "glass", textColors: [], textRatios: [], clarity: 1 });
    expect((await mounted.probe()).hasMask).toBe(false);
    const hidden = await mounted.probe();
    mounted.post({ type: "conditions", conditions: { ...LIVE, motion: "still", visible: true } });
    await waitForFrame(async () => expect((await mounted!.probe()).hasMask).toBe(true));
    mounted.post({ type: "conditions", conditions: LIVE });
    await mounted.framesAbove(hidden.drawnFrames + 1);
    await waitForFrame(async () => expect((await mounted!.probe()).fading).toBe(false));
    expect((await mounted.shownNow())["hidden-zone"]?.high).toBeGreaterThan(0.95);
    expect(mounted.messages.some((message) => message.type === "failure")).toBe(false);
  });

  it("caps frame and canvas pixel ratio to 1 on high-DPI viewports", async () => {
    mounted = await mountFrame();
    mounted.start(
      "canvas",
      `threadlines.backdrop({ mode: "canvas", context: "webgl2",
        draw(gl, info) {
          gl.viewport(0, 0, info.cols, info.rows);
          const ok = info.scale === 1 && info.cols === 800 && info.rows === 500;
          gl.clearColor(ok ? 1.0 : 0.0, ok ? 1.0 : 0.0, ok ? 1.0 : 0.0, 1.0);
          gl.clear(gl.COLOR_BUFFER_BIT);
        } });`,
      [{ ...COLUMN, tint: 0 }],
      [],
    );
    mounted.post({ type: "glass", textColors: [], textRatios: [], clarity: 1 });
    mounted.post({ type: "viewport", width: 800, height: 500, dpr: 2 });
    const afterResize = await mounted.probe();
    await mounted.framesAbove(afterResize.ticks + 1);
    expect((await mounted.shownNow()).column?.high).toBeGreaterThan(0.95);
  });
});
