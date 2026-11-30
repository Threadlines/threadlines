/**
 * Drawing a set of threads (a HeroDrawing from geometry.ts) into an SVG: the
 * homepage hero, the not found page and the share images all draw them this
 * way. Each thread is a filled ribbon (a drop at its logo tapering to the
 * line) with a dot at the logo; where one band passes in front of the other,
 * a casing cut from the band behind keeps a clear gap either side, so its
 * lines and pulses break cleanly under the front band.
 */
import { f, type HeroDrawing, type HeroThread, type Pt, ribbonOf, threadWidth } from "./geometry";
import { mk, motion, threadColor } from "./dom";

export interface DrawnThread {
  readonly thread: HeroThread;
  /** The whole run, logo to ring: what a pulse rides. */
  readonly all: Pt[];
  readonly width: (d: number) => number;
  readonly el: SVGPathElement;
  readonly restD: string;
  /** The ribbon and its logo dot, for dimming one thread. */
  readonly parts: ReadonlyArray<SVGElement>;
}

export interface DrawnThreads {
  readonly threads: DrawnThread[];
  /** Per band, under that band's casing mask: where its pulses go. */
  readonly pulseGroups: readonly [SVGGElement, SVGGElement];
}

/**
 * The pour on first paint: a mask that grows down over `content`, never
 * replayed, and gone once it ends so the drawing doesn't pay for it on every
 * pulse. Does nothing with motion off.
 */
export function pourIn(svg: SVGSVGElement, content: SVGGElement, W: number, H: number, id: string) {
  if (!motion()) return;
  const defs = mk("defs", {}, svg);
  const reveal = mk(
    "mask",
    { id, maskUnits: "userSpaceOnUse", x: -50, y: 0, width: W + 100, height: H + 40 },
    defs,
  );
  const rect = mk("rect", { x: -50, y: 0, width: W + 100, height: H + 40, fill: "#fff" }, reveal);
  content.setAttribute("mask", `url(#${id})`);
  rect.style.transformBox = "fill-box";
  rect.style.transformOrigin = "50% 0";
  const pour = rect.animate([{ transform: "scaleY(0)" }, { transform: "scaleY(1)" }], {
    duration: 1900,
    easing: "cubic-bezier(0.5, 0, 0.25, 1)",
    fill: "backwards",
  });
  const done = () => {
    content.removeAttribute("mask");
    defs.remove();
  };
  pour.addEventListener("finish", done, { once: true });
  pour.addEventListener("cancel", done, { once: true });
}

/**
 * Draws `drawing`'s threads into `content`, `W` by `H`. `id` keeps two
 * drawings' masks apart. `weight(j)` draws one thread heavier (a share image's
 * own agent); `order` is the order they are drawn in, last on top.
 */
export function drawThreads(
  content: SVGGElement,
  drawing: HeroDrawing,
  opts: {
    readonly W: number;
    readonly H: number;
    readonly id: string;
    readonly weight?: (j: number) => number;
    readonly order?: ReadonlyArray<number>;
  },
): DrawnThreads {
  const { W, H, id } = opts;
  const local = mk("defs", {}, content);
  const masks = ([0, 1] as const).map((band) => {
    const m = mk(
      "mask",
      { id: `${id}-under-${band}`, maskUnits: "userSpaceOnUse", x: 0, y: 0, width: W, height: H },
      local,
    );
    mk("rect", { x: 0, y: 0, width: W, height: H, fill: "#fff" }, m);
    return m;
  });
  const groups = ([0, 1] as const).map((band) =>
    mk("g", { mask: `url(#${id}-under-${band})` }, content),
  );
  const pulseGroups = [0, 1].map((band) =>
    mk("g", { mask: `url(#${id}-under-${band})` }, content),
  ) as [SVGGElement, SVGGElement];
  const byJ = new Map(drawing.threads.map((thread) => [thread.j, thread]));
  const order = opts.order ?? drawing.threads.map((thread) => thread.j);
  const drawn = new Map<number, DrawnThread>();
  for (const j of order) {
    const thread = byJ.get(j);
    if (!thread) continue;
    const heavy = opts.weight?.(j) ?? 1;
    const width = threadWidth({
      strokeW: drawing.strokeW * heavy,
      drop: drawing.drop * heavy,
      taper: drawing.taper,
    });
    const color = threadColor(j);
    const all = [...thread.head, ...thread.tail];
    const restD = ribbonOf(all, width);
    const el = mk(
      "path",
      { d: restD, fill: color, class: "nt-s", "data-s": j },
      groups[thread.band],
    );
    const drop = mk(
      "circle",
      {
        cx: f(thread.start[0]),
        cy: f(thread.start[1] + 0.5),
        r: (drawing.drop * heavy) / 2 + 0.3,
        fill: color,
        class: "nt-s",
        "data-s": j,
      },
      groups[thread.band],
    );
    for (const run of thread.frontRuns) {
      mk(
        "path",
        {
          d: "M" + run.map((p) => `${f(p[0])} ${f(p[1])}`).join("L"),
          fill: "none",
          stroke: "#000",
          "stroke-width": drawing.strokeW * heavy + drawing.gap * 2,
          "stroke-linecap": "butt",
          "stroke-linejoin": "round",
        },
        masks[1 - thread.band]!,
      );
    }
    drawn.set(j, { thread, all, width, el, restD, parts: [el, drop] });
  }
  return {
    // In thread order, whatever order they were drawn in.
    threads: drawing.threads.flatMap((thread) => drawn.get(thread.j) ?? []),
    pulseGroups,
  };
}
