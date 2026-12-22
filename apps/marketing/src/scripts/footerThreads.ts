/**
 * The footer's threads (components/Footer.astro): they draw themselves in once, from the
 * agents into the logo, when the logo first comes into view, and its lines flick under
 * the pointer like the threads at the top of the homepage.
 *
 * The markup is complete without this. Nothing here runs while the lines are at rest: a
 * flicked line gets its own shape back and the loop stops.
 */
import { alongPaths } from "../lib/footerMark";
import { motion } from "./threads/dom";
import { smooth } from "./threads/geometry";
import { FLICK_MIN_SPEED, flickAmplitude, OMEGA, type Spring, stepSpring } from "./threads/spring";

/** The node is in by then (the transitions in Footer.astro). */
const DRAWN_MS = 2_600;
/** Points along a line while it moves, in the logo's units. */
const STEP = 5;
/** How far along the line a flick reaches, each way. */
const REACH = 90;
/** The ends stay where the dots and the node hold them. */
const HELD = 36;
/** From a line to where a pass still touches it. */
const TOUCH = 14;
/** A little more than the homepage's threads give: these lines are heavier. */
const PUSH = 1.6;
/** The same line flicks at most this often. */
const REST_MS = 260;
/** Each thread further from the touch moves this much less, this much later. */
const FALLOFF = 0.1;
const RIPPLE_MS = 18;

type Points = ReadonlyArray<readonly [number, number]>;

interface Thread extends Spring {
  readonly el: SVGPathElement;
  readonly rest: string;
  readonly points: Points;
  kick: { readonly at: number; readonly vx: number; readonly vy: number } | null;
  moving: boolean;
}

/** Threads that run side by side, or one line of the logo. */
interface Line {
  readonly threads: ReadonlyArray<Thread>;
  /** How far along each point is. */
  readonly at: ReadonlyArray<number>;
  /** Where along the line it was touched. */
  touched: number;
  flickedAt: number;
}

function drawIn(footer: HTMLElement, mark: HTMLElement) {
  if (!motion() || mark.getBoundingClientRect().top < innerHeight) return;
  footer.dataset.draw = "wait";
  const seen = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      footer.dataset.draw = "run";
      setTimeout(() => delete footer.dataset.draw, DRAWN_MS);
    },
    { threshold: 0.3 },
  );
  seen.observe(mark);
}

function flickable(svg: SVGSVGElement) {
  let lines: Line[] | null = null;
  let frame = 0;
  let lastStep = 0;
  let last: { x: number; y: number; at: number } | null = null;

  // Worked out on the first pass of a pointer: most visitors never make one.
  const measure = () =>
    [...svg.querySelectorAll<SVGGElement>("[data-string]")].map((group): Line => {
      const paths = [...group.querySelectorAll("path")];
      const rests = paths.map((path) => path.getAttribute("d")!);
      const points = alongPaths(rests, STEP);
      let length = 0;
      return {
        threads: paths.map((el, k) => ({
          el,
          rest: rests[k]!,
          points: points[k]!,
          kick: null,
          moving: false,
          ox: 0,
          oy: 0,
          vx: 0,
          vy: 0,
        })),
        at: points[0]!.map(([x, y], i) => {
          const before = points[0]![i - 1];
          return (length += before ? Math.hypot(x - before[0], y - before[1]) : 0);
        }),
        touched: 0,
        flickedAt: 0,
      };
    });

  const shape = (line: Line, thread: Thread) => {
    const end = line.at.at(-1)!;
    let d = "";
    for (const [i, [x, y]] of thread.points.entries()) {
      const at = line.at[i]!;
      const near = smooth(1 - Math.abs(at - line.touched) / REACH);
      const b = near * smooth(Math.min(at, end - at) / HELD);
      d += `${i ? "L" : "M"}${(x + thread.ox * b).toFixed(1)} ${(y + thread.oy * b).toFixed(1)}`;
    }
    return d;
  };

  const step = (now: number) => {
    frame = 0;
    const dt = Math.min(0.032, (now - lastStep) / 1000);
    lastStep = now;
    let any = false;
    for (const line of lines ?? []) {
      for (const thread of line.threads) {
        if (thread.kick && thread.kick.at <= now) {
          thread.vx += thread.kick.vx;
          thread.vy += thread.kick.vy;
          thread.kick = null;
          thread.moving = true;
        }
        if (thread.kick) any = true;
        if (!thread.moving) continue;
        if (stepSpring(thread, dt, false)) {
          thread.moving = false;
          thread.el.setAttribute("d", thread.rest);
        } else {
          any = true;
          thread.el.setAttribute("d", shape(line, thread));
        }
      }
    }
    if (any) frame = requestAnimationFrame(step);
  };

  const flick = (x: number, y: number, dx: number, dy: number, speed: number) => {
    lines ??= measure();
    const box = svg.viewBox.baseVal;
    const rect = svg.getBoundingClientRect();
    const scale = rect.width / box.width || 1;
    const px = (x - rect.left) / scale + box.x;
    const py = (y - rect.top) / scale + box.y;
    const now = performance.now();

    let hit: { line: Line; thread: number; index: number; away: number } | null = null;
    for (const line of lines) {
      for (const [k, thread] of line.threads.entries()) {
        for (const [i, [tx, ty]] of thread.points.entries()) {
          const away = Math.hypot(tx - px, ty - py);
          if (away < (hit?.away ?? TOUCH)) hit = { line, thread: k, index: i, away };
        }
      }
    }
    if (!hit || now - hit.line.flickedAt < REST_MS) return;
    const { line, thread: first, index } = hit;
    line.flickedAt = now;
    if (!line.threads.some((thread) => thread.moving)) line.touched = line.at[index]!;

    // A string only shows a push across itself, so all of it goes there.
    const { points } = line.threads[first]!;
    const [ax, ay] = points[Math.max(0, index - 1)]!;
    const [bx, by] = points[Math.min(points.length - 1, index + 1)]!;
    const run = Math.hypot(bx - ax, by - ay) || 1;
    const [nx, ny] = [-(by - ay) / run, (bx - ax) / run];
    const across = (dx * nx + dy * ny) / (Math.hypot(dx, dy) || 1);
    const push = Math.sign(across || 1) * Math.max(0.3, Math.abs(across));
    const velocity = (flickAmplitude(speed) * OMEGA * PUSH * push) / scale;
    for (const [k, thread] of line.threads.entries()) {
      const steps = Math.abs(k - first);
      const share = velocity * Math.max(0.2, 1 - steps * FALLOFF);
      thread.kick = { at: now + steps * RIPPLE_MS, vx: nx * share, vy: ny * share };
    }
    if (!frame) {
      lastStep = now;
      frame = requestAnimationFrame(step);
    }
  };

  svg.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "mouse" || !motion()) return;
    const now = performance.now();
    if (last) {
      const dx = event.clientX - last.x;
      const dy = event.clientY - last.y;
      const speed = (Math.hypot(dx, dy) / Math.max(8, now - last.at)) * 1000;
      if (speed > FLICK_MIN_SPEED) flick(event.clientX, event.clientY, dx, dy, speed);
    }
    last = { x: event.clientX, y: event.clientY, at: now };
  });
  svg.addEventListener("pointerleave", () => {
    last = null;
  });
  // A click or a tap plucks one too.
  svg.addEventListener("click", (event) => {
    if (motion()) flick(event.clientX, event.clientY, 0.7, 1, 640);
  });
}

export function startFooterThreads(footer: HTMLElement) {
  const mark = footer.querySelector<HTMLElement>("[data-ft-mark]");
  if (!mark) return;
  drawIn(footer, mark);
  for (const svg of mark.querySelectorAll<SVGSVGElement>(".fm-lines")) flickable(svg);
}
