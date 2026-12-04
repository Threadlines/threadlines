/**
 * The not found page's drawing (pages/404.astro): the homepage hero's threads
 * land on the 0 of a large "404". With no headline to frame, they fan straight
 * from the logos (geometry.ts `fanDrawing`) into the hero's twist, which sits
 * on top of the ring. Each arriving pulse flashes the ring in that thread's
 * color, carries on down an ink trunk from the ring's bottom, and rings the
 * button at the trunk's end. The threads are the hero's strings (strings.ts)
 * and the pulses the hero's heartbeat (pulses.ts): one loop, stopped in a
 * hidden tab and under reduced motion.
 */
import { drawThreads, pourIn } from "./draw";
import { f, fanDrawing, lengthOf, type Pt, quarter } from "./geometry";
import {
  flash,
  mk,
  motion,
  offBox,
  phoneQuery,
  reducedMotion,
  resolveColor,
  splitQuery,
  threadColor,
} from "./dom";
import { createHeartbeat } from "./pulses";
import { createStrings, type StringThread } from "./strings";

/** The hero's timing: one arrival a second, one round per full set of agents. */
const ARRIVAL_GAP_MS = 1000;
const FIRST_ARRIVAL_MS = 1800;
/** How long a pulse takes round the ring before it leaves down the trunk. */
const THROUGH_RING_MS = 240;

/** Below this the words sit to the right of the trunk, which turns to the gutter (404.astro). */
const narrowQuery = matchMedia("(max-width: 760px)");

function start(page: HTMLElement, svg: SVGSVGElement) {
  const agents = [...page.querySelectorAll<HTMLAnchorElement>(".nt-agent")];
  const arrivalPeriodMs = Math.max(1, agents.length) * ARRIVAL_GAP_MS;
  const chipEls = agents.map((agent) => agent.querySelector<HTMLElement>(".nt-chip")!);
  const zero = page.querySelector<HTMLElement>(".nf-zero")!;
  const zeroFlash = zero.querySelector<HTMLElement>("i")!;
  const h1 = page.querySelector<HTMLElement>(".nf-title")!;
  const btn = page.querySelector<HTMLElement>(".nf-btn")!;
  const btnRing = btn.querySelector<HTMLElement>(".nf-btn-ring")!;
  const pageTop = () => page.getBoundingClientRect().top;
  const heartbeat = createHeartbeat({ heroTop: pageTop, pageTop });
  const strings = createStrings(page, heartbeat);
  let colors = agents.map((_, j) => resolveColor(threadColor(j)));
  let content: SVGGElement | null = null;

  // Only opacity and transform animate, so a flash never repaints: the color is set once per arrival.
  function arrive(j: number) {
    zeroFlash.style.setProperty("--flash", colors[j]!);
    flash(
      zeroFlash,
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(1.05)" },
      ],
      900,
    );
  }
  function ringButton(j: number) {
    btnRing.style.setProperty("--flash", colors[j]!);
    flash(
      btnRing,
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: "scale(1.08, 1.25)" },
      ],
      950,
    );
  }

  function build() {
    const phone = phoneQuery.matches;
    const W = page.offsetWidth;
    const H = page.offsetHeight;
    const z = offBox(zero, page);
    const stroke = parseFloat(getComputedStyle(zero).borderTopWidth) || 20;
    const ringX = z.cx;
    // The threads end just inside the top of the ring's stroke; the ring is drawn over them.
    const drawing = fanDrawing({
      chips: chipEls.map((chip) => offBox(chip, page)),
      ringX,
      ringY: z.t + stroke * 0.55,
      phone,
    });

    svg.setAttribute("width", String(W));
    svg.setAttribute("height", String(H));
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    if (!content) {
      content = mk("g", {}, svg);
      pourIn(svg, content, W, H, "nf-reveal");
    }
    content.replaceChildren();

    // ---- the trunk: from the ring's bottom into the button
    const sw = phone ? 2.6 : 3;
    const b = offBox(btn, page);
    const t = offBox(h1, page);
    const r = phone ? 12 : 18;
    const trunk: Pt[] = [[ringX, z.b - stroke / 2]];
    let x = ringX;
    if (narrowQuery.matches) {
      // Kit turns: down a little from the ring, a quarter round, across to the gutter, a quarter
      // round, and down past the heading's node.
      x = t.l - parseFloat(getComputedStyle(page).getPropertyValue("--side"));
      const y = z.b + (phone ? 22 : 26);
      trunk.push(
        [ringX, y - r],
        ...quarter([ringX, y - r], [ringX - r, y], true),
        [x + r, y],
        ...quarter([x + r, y], [x, y + r], false),
      );
    }
    trunk.push([x, b.cy - r], ...quarter([x, b.cy - r], [x + r, b.cy], true), [b.l + 14, b.cy]);
    const trunkG = mk("g", {}, content);
    const trunkEl = mk(
      "path",
      {
        d: "M" + trunk.map((p) => `${f(p[0])} ${f(p[1])}`).join("L"),
        fill: "none",
        "stroke-width": sw,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      },
      trunkG,
    );
    trunkEl.style.stroke = "var(--nt-ink)";
    // A node on the trunk, level with the heading's first line.
    const lh = parseFloat(getComputedStyle(h1).lineHeight) || 36;
    const node = mk(
      "circle",
      { cx: f(x), cy: f(t.t + lh / 2), r: phone ? 3.4 : 4, "stroke-width": phone ? 1.6 : 2 },
      trunkG,
    );
    node.style.fill = "var(--bg)";
    node.style.stroke = "var(--nt-ink)";
    const trunkPulses = mk("g", {}, content);

    // ---- the agent threads, drawn as the hero draws them
    const drawn = drawThreads(content, drawing, { W, H, id: "nf" });
    heartbeat.remove(() => true);
    const trunkLength = lengthOf(trunk);
    const threads: StringThread[] = drawn.threads.map(({ thread, all, width, el, restD }) => {
      const color = threadColor(thread.j);
      let lane = null;
      if (motion()) {
        const speed = phone ? 240 : 310;
        const L = lengthOf(all);
        const arrival = heartbeat.t0 + FIRST_ARRIVAL_MS + thread.j * ARRIVAL_GAP_MS;
        lane = heartbeat.lane({
          parent: drawn.pulseGroups[thread.band],
          pts: all,
          color,
          space: "hero",
          start: arrival - (L / speed) * 1000,
          period: arrivalPeriodMs,
          speed,
          className: "nt-s",
          dataS: thread.j,
          width: phone ? 1.4 : 1.7,
          hooks: [{ at: L - 4, fn: () => arrive(thread.j) }],
        });
        // The pulse comes out of the ring's bottom and runs down the trunk into the button.
        heartbeat.lane({
          parent: trunkPulses,
          pts: trunk,
          color,
          space: "hero",
          start: arrival + THROUGH_RING_MS,
          period: arrivalPeriodMs,
          speed: 330,
          width: sw + 0.8,
          hooks: [{ at: trunkLength - 6, fn: () => ringButton(thread.j) }],
        });
      }
      return {
        j: thread.j,
        band: thread.band,
        head: thread.head,
        tail: thread.tail,
        width,
        el,
        restD,
        lane,
      };
    });
    strings.set(threads);
    applyActive();
  }

  // ---- a logo hovered or focused brings its thread forward
  let active: number | null = null;
  function applyActive() {
    if (active === null) delete svg.dataset.active;
    else svg.dataset.active = String(active);
    for (const node of svg.querySelectorAll(".nt-s")) {
      node.classList.toggle("on", node.getAttribute("data-s") === String(active));
    }
  }
  agents.forEach((agent, j) => {
    const settle = () => {
      const focused = agents.findIndex((other) => other === document.activeElement);
      const hovered = agents.findIndex((other) => other.matches(":hover"));
      active = focused >= 0 ? focused : hovered >= 0 ? hovered : null;
      applyActive();
    };
    const pick = () => {
      active = j;
      applyActive();
    };
    agent.addEventListener("pointerenter", pick);
    agent.addEventListener("focus", pick);
    agent.addEventListener("pointerleave", () => requestAnimationFrame(settle));
    agent.addEventListener("blur", () => requestAnimationFrame(settle));
  });
  document.addEventListener("tl-themechange", () => {
    colors = agents.map((_, j) => resolveColor(threadColor(j)));
  });

  // Fonts arriving, a resize, rotation or a breakpoint measure again, without replaying the pour.
  let frame = 0;
  const rebuild = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      build();
    });
  };
  new ResizeObserver(rebuild).observe(page);
  void document.fonts.ready.then(rebuild);
  for (const query of [phoneQuery, splitQuery, narrowQuery, reducedMotion]) {
    query.addEventListener("change", rebuild);
  }
  build();
}

const page = document.querySelector<HTMLElement>(".nf-hero");
const svg = page?.querySelector<SVGSVGElement>(".nf-art");
if (page && svg) start(page, svg);
