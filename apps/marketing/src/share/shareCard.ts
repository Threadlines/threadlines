/**
 * Draws a share image's artboard (ShareCard.astro): the agent threads fanning
 * from the logos through the twist into the window's ring, drawn as the hero
 * draws them (scripts/threads/draw.ts) at the card's scale, each with its
 * pulse held still somewhere along its run. Fits the headline, puts the
 * window's thread name under the ring, and marks the card `data-drawn` once
 * it is ready for its picture (scripts/render-share-images.ts waits for it).
 */
import { boxOf, mk, resolveColor, threadColor } from "../scripts/threads/dom";
import { drawThreads } from "../scripts/threads/draw";
import { f, fanDrawing, lengthOf, type Pt } from "../scripts/threads/geometry";
import { coreColor, dotWidth } from "../scripts/threads/pulses";

/** The card draws the hero's twist and lines this much larger. */
const SCALE = 1.35;
/** Where the ring sits across the card: the twist's centre. */
const RING_X = 990;
/** The focused agent's thread is drawn this much heavier; the others at this opacity. */
const FOCUS_WEIGHT = 1.35;
const DIMMED = 0.33;
/** The headline's largest size, and how low its small line may reach. */
const HEADLINE_MAX_PX = 88;
const COPY_BOTTOM_PX = 590;
/** Where each pulse is held, as a fraction of its thread's fall from the logo (over 1: into the twist). */
const PULSES = [0.4, 0.62, 0.2, 0.84, 0.5, 0.3, 0.72, 0.22, 0.55];

const card = document.querySelector<HTMLElement>("[data-share-card]")!;
const svg = card.querySelector<SVGSVGElement>("[data-share-art]")!;
const focus = new Set(
  [...card.querySelectorAll("[data-share-chip]")].flatMap((chip, index) =>
    chip.classList.contains("focused") ? [index] : [],
  ),
);

/** The point `d` along `pts`. */
function pointAt(pts: ReadonlyArray<Pt>, d: number): Pt {
  let run = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (run + seg >= d) {
      const t = seg ? (d - run) / seg : 0;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    run += seg;
  }
  return pts[pts.length - 1]!;
}

/**
 * The headline as large as fits: no word past the column, and the small line
 * above the bottom. An agent's headline of three or more lines then evens its
 * lines out, so the agent's name is not left with one word on the last line.
 */
function fitHeadline() {
  const h1 = card.querySelector<HTMLElement>("[data-share-h1]")!;
  const line = card.querySelector<HTMLElement>("[data-share-line]")!;
  const origin = card.getBoundingClientRect();
  for (let size = HEADLINE_MAX_PX; size >= 48; size -= 2) {
    h1.style.fontSize = `${size}px`;
    const fits = h1.scrollWidth <= h1.clientWidth && boxOf(line, origin).b <= COPY_BOTTOM_PX;
    if (fits) break;
  }
  const lines = Math.round(h1.offsetHeight / parseFloat(getComputedStyle(h1).lineHeight));
  if (focus.size > 0 && lines >= 3) h1.style.textWrap = "balance";
}

function draw() {
  const origin = card.getBoundingClientRect();
  const placer = card.querySelector<HTMLElement>("[data-share-window]")!;
  const win = placer.querySelector<HTMLElement>("[data-hero-window]")!;
  const title = win.querySelector<HTMLElement>(".hw-crumb-title")!;
  // The window's thread name goes under the ring.
  placer.style.left = `${RING_X - (boxOf(title, origin).cx - boxOf(placer, origin).l)}px`;
  const w = boxOf(win, origin);
  const chips = [...card.querySelectorAll<HTMLElement>("[data-share-chip] .k-chip")].map((chip) =>
    boxOf(chip, origin),
  );
  const drawing = fanDrawing({ chips, ringX: RING_X, ringY: w.t, phone: false, scale: SCALE });

  const W = card.offsetWidth;
  const H = card.offsetHeight;
  svg.setAttribute("width", String(W));
  svg.setAttribute("height", String(H));
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.replaceChildren();
  const content = mk("g", {}, svg);
  const order = drawing.threads.map((thread) => thread.j).filter((j) => !focus.has(j));
  order.push(...focus);
  const drawn = drawThreads(content, drawing, {
    W,
    H,
    id: "card",
    weight: (j) => (focus.has(j) ? FOCUS_WEIGHT : 1),
    order,
  });

  for (const { thread, all, parts } of drawn.threads) {
    const lit = focus.size === 0 || focus.has(thread.j);
    if (!lit) for (const part of parts) part.setAttribute("opacity", String(DIMMED));
    // The pulse, held: a dot with its glow, sized as the heartbeat draws it.
    const at = PULSES[thread.j % PULSES.length]!;
    const head = lengthOf(thread.head);
    const p = pointAt(all, at <= 1 ? head * at : head + lengthOf(thread.tail) * (at - 1));
    const core = dotWidth(1.7) * SCALE * (focus.has(thread.j) ? FOCUS_WEIGHT : 1);
    const color = threadColor(thread.j);
    const pulse = mk("g", { opacity: lit ? 1 : DIMMED }, drawn.pulseGroups[thread.band]);
    const glow = mk("circle", { cx: f(p[0]), cy: f(p[1]), r: (core * 2.3) / 2 }, pulse);
    glow.style.fill = `color-mix(in oklch, ${resolveColor(color)} 62%, transparent)`;
    const dot = mk("circle", { cx: f(p[0]), cy: f(p[1]), r: core / 2 }, pulse);
    dot.style.fill = coreColor(color);
  }

  // The window's own ring (HeroWindow's top port), at the card's scale.
  const wrap = win.parentElement!;
  const port = wrap.querySelector<HTMLElement>(".nt-port.top")!;
  const wb = boxOf(wrap, origin);
  port.hidden = false;
  port.style.left = `${RING_X - wb.l}px`;
  port.style.top = `${w.t - wb.t}px`;
  port.style.transform = `scale(${SCALE})`;
}

void document.fonts.ready.then(() => {
  fitHeadline();
  draw();
  card.dataset.drawn = "";
});
