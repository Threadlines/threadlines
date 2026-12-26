import type { LegendListRef } from "@legendapp/list/react";
import type { SideTurnId } from "@threadlines/contracts";
import { type Departure, RISE_MS } from "./sideSchedule";
import { sideRowId, type SideAnswerView } from "./sideAnswers";
import { rowEntranceRef } from "./timelineEntrance";

const easing = "cubic-bezier(0.215, 0.61, 0.355, 1)";
export function sideSeat(root: HTMLElement, id: string) {
  return root.querySelector<HTMLElement>(`[data-side-seat="${CSS.escape(id)}"]`);
}
/** The rows a box row lands as: its row in the chat first, then what shows
 *  under it while it is open. A question that ended without an answer has
 *  no row to land on. */
export function targetIds(view: SideAnswerView): string[] {
  if (view.kind === "review") return [sideRowId(view.sideTurnId)];
  if (!view.answer) return [];
  return [
    sideRowId(view.sideTurnId),
    ...(view.steps.length ? ["side-steps:" + view.sideTurnId] : []),
    view.answer.id,
  ];
}
function rowFor(root: HTMLElement, key: string) {
  return root.querySelector<HTMLElement>(`[data-timeline-row-id="${CSS.escape(key)}"]`);
}
function measure(root: HTMLElement) {
  return [
    ...root.querySelectorAll<HTMLElement>(
      "[data-timeline-row-id],[data-side-seat],[data-side-header],[data-side-peek],[data-side-box]",
    ),
  ].map((node) => ({ node, row: node.dataset.timelineRowId, rect: node.getBoundingClientRect() }));
}

/** The middle of the line a row's name is on. Rows are slimmer in the box than
 *  in the chat, so a flight lines up on this and not on their top edges. */
function nameMiddle(face: HTMLElement) {
  const rect = (face.querySelector(".side-name") ?? face).getBoundingClientRect();
  return rect.top + rect.height / 2;
}

export function cancelSideClose(seat: HTMLElement) {
  for (const animation of seat.getAnimations()) {
    if (animation.id === "side-close") animation.cancel();
  }
}

export function captureRise(
  root: HTMLElement,
  departures: Departure[],
  views: readonly SideAnswerView[],
  following: boolean,
  reduced: boolean,
) {
  const items = departures.map((d) => {
    const seat = sideSeat(root, d.id);
    const face = seat?.querySelector<HTMLElement>("[data-side-summary]");
    const view = views.find((v) => v.sideTurnId === d.id)!;
    return {
      ...d,
      seat,
      keys: targetIds(view),
      rect: face?.getBoundingClientRect(),
      middle: face ? nameMiddle(face) : 0,
      clone: face?.cloneNode(true) as HTMLElement | undefined,
    };
  });
  return {
    root,
    items,
    following,
    reduced,
    before: measure(root),
    button: root.querySelector("[data-side-bottom]")?.getBoundingClientRect(),
  };
}

export function playRise(
  scene: ReturnType<typeof captureRise>,
  list: LegendListRef | null,
  miss: (ids: SideTurnId[]) => void,
  done: () => void,
) {
  const { root, items, following, reduced, before } = scene;

  const cleanup: (() => void)[] = [];
  const animate = (
    el: HTMLElement,
    frames: Keyframe[],
    duration: number,
    delay = 0,
    curve = "linear",
  ) => {
    const anim = el.animate(frames, {
      duration,
      delay,
      easing: curve,
      fill: "backwards",
      id: "side-rise",
    });
    cleanup.push(() => anim.cancel());
    return anim;
  };
  let finished = false;
  const end = () => {
    if (finished) return;
    finished = true;
    for (const clear of cleanup) clear();
    done();
  };
  const later = (fn: () => void, ms: number) => {
    const timer = window.setTimeout(fn, ms);
    cleanup.push(() => clearTimeout(timer));
  };
  const maxDelay = Math.max(...items.map((item) => item.delay));
  const scroll = list?.getScrollableNode?.();
  const overBox = before.find((b) => b.node.hasAttribute("data-side-box"));
  const inserts = items.filter((item) => item.mode === "rise");
  const moving = items.some((item) => item.mode === "rise");
  // The list measures the viewport and the new rows separately. Retarget
  // from the original screen position whenever its layout catches up.
  if (moving && scroll instanceof HTMLElement) {
    const box = overBox?.node;
    if (box?.isConnected && overBox) {
      // The groups align to the bottom. Measure them in the final layout
      // before extending the top edge back up to its previous position.
      // The note may still be opening or closing, so look at where that ends.
      const settling = box
        .getAnimations({ subtree: true })
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => ({ animation, at: animation.currentTime }));
      for (const { animation } of settling)
        animation.currentTime = Number(animation.effect!.getComputedTiming().endTime) - 0.01;
      const height = box.getBoundingClientRect().height;
      const spare = parseFloat(getComputedStyle(box).marginTop) || 0;
      for (const { animation, at } of settling) animation.currentTime = at;
      const previous = overBox.rect.height;
      for (const { node, rect } of before) {
        if (node === box || !box.contains(node)) continue;
        const delta = rect.top - node.getBoundingClientRect().top;
        if (Math.abs(delta) > 0.4)
          animate(
            node,
            [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }],
            300,
            0,
            easing,
          );
      }
      // Keep the contribution to the composer stack constant throughout.
      if (previous > height)
        animate(
          box,
          [
            { height: previous + "px", marginTop: height + spare - previous + "px" },
            { height: height + "px", marginTop: spare + "px" },
          ],
          300,
          0,
          easing,
        );
    } else if (box && overBox) {
      const clip = document.createElement("div");
      clip.dataset.sideShell = "";
      clip.className = "fixed pointer-events-none overflow-hidden z-30";
      clip.inert = true;
      const { left, top, width, height } = overBox.rect;
      Object.assign(clip.style, {
        left: left + "px",
        top: top + "px",
        width: width + "px",
        height: height + "px",
      });
      const edge = box.cloneNode(false) as HTMLElement;
      edge.removeAttribute("data-side-box");
      edge.style.width = "100%";
      edge.style.height = "100%";
      // Retain the headers and the note at their old offsets, including a scrolled box.
      edge.style.position = "relative";
      edge.style.overflow = "hidden";
      clip.append(edge);
      root.append(clip);
      const insetTop = edge.clientTop;
      const insetLeft = edge.clientLeft;
      for (const { node, rect } of before) {
        if (!node.matches("[data-side-header],[data-side-peek]")) continue;
        const header = node.cloneNode(true) as HTMLElement;
        Object.assign(header.style, {
          position: "absolute",
          top: rect.top - top - insetTop + "px",
          left: rect.left - left - insetLeft + "px",
          width: rect.width + "px",
        });
        edge.append(header);
      }
      const slide = animate(
        edge,
        [{ transform: "translateY(0)" }, { transform: `translateY(${height}px)` }],
        300,
        0,
        easing,
      );
      slide.onfinish = () => clip.remove();
      slide.effect?.updateTiming({ fill: "both" });
      cleanup.push(() => clip.remove());
    }
    const flips = new Map<HTMLElement, { row: HTMLElement; top: number; anim: Animation }>();
    // Retargeted rows continue on one animation clock that starts with the
    // first painted frame. A wall clock from this effect would make them
    // skip ahead by however long a slow commit took to paint.
    let origin: number | null = null;
    const pin = requestAnimationFrame(() => {
      origin = Number(document.timeline.currentTime);
      for (const { anim } of flips.values()) if (anim.playState !== "idle") anim.startTime = origin;
    });
    cleanup.push(() => cancelAnimationFrame(pin));
    // LegendList clips each positioned row. Move its own container so
    // the clip travels with the text.
    const align = () => {
      // The list can reuse a moving container for a different row.
      for (const [layer, flip] of flips) {
        if (!layer.contains(flip.row)) {
          flip.anim.cancel();
          flips.delete(layer);
        }
      }
      if (origin !== null && Number(document.timeline.currentTime) - origin >= 300) return;
      const state = list?.getState();
      if (!state) return;
      // Each inserted segment of the caller's line grows from the seam
      // between its old neighbours. The summary stays hidden until landing.
      const position = (node: HTMLElement, index: number, top: number, grow = false) => {
        const layer = state.elementAtIndex(index);
        if (!(layer instanceof HTMLElement) || !layer.contains(node)) return;
        const prev = flips.get(layer);
        const shift = prev ? new DOMMatrix(getComputedStyle(layer).transform).m42 : 0;
        const delta = top - node.getBoundingClientRect().top + shift;
        if ((prev || !grow) && Math.abs((prev?.top ?? 0) - delta) < 0.4) return;
        prev?.anim.cancel();
        const anim = animate(
          layer,
          [
            { transformOrigin: "top", transform: `translateY(${delta}px) scaleY(${grow ? 0 : 1})` },
            { transformOrigin: "top", transform: "translateY(0) scaleY(1)" },
          ],
          300,
          0,
          easing,
        );
        if (origin !== null) anim.startTime = origin;
        flips.set(layer, { row: node, top: delta, anim });
      };
      const seams = new Map<number, number>();
      for (const { node, row, rect } of before) {
        if (!row) continue;
        const index = state.indexByKey(row);
        if (index === undefined) continue;
        seams.set(index + 1, rect.bottom);
        if (node.isConnected && node.dataset.timelineRowId === row) position(node, index, rect.top);
      }
      for (const { keys } of inserts) {
        const index = state.indexByKey(keys[0]!);
        const row = rowFor(root, keys[0]!);
        if (index === undefined || !row?.hasAttribute("data-agent-line")) continue;
        let seam = index;
        while (seam > 0 && !seams.has(seam) && index - seam < inserts.length) seam--;
        const top = seams.get(seam);
        if (top !== undefined) position(row, index, top, true);
      }
    };
    align();
    const observer = new MutationObserver(align);
    observer.observe(scroll, {
      attributes: true,
      attributeFilter: ["style"],
      childList: true,
      subtree: true,
    });
    const resize = new ResizeObserver(align);
    resize.observe(scroll);
    scroll.addEventListener("scroll", align);
    const stop = () => {
      observer.disconnect();
      resize.disconnect();
      scroll.removeEventListener("scroll", align);
    };
    const release = () => {
      stop();
      for (const flip of flips.values()) flip.anim.cancel();
    };
    for (const event of ["wheel", "touchstart", "pointerdown"]) {
      scroll.addEventListener(event, release, { passive: true });
      cleanup.push(() => scroll.removeEventListener(event, release));
    }
    cleanup.push(stop);
    later(stop, 300);
  }
  const unseen: SideTurnId[] = [];
  const toButton: { float: HTMLElement; rect: DOMRect; delay: number }[] = [];
  for (const [order, item] of items.entries()) {
    const { seat, keys, mode, clone, rect, middle, delay } = item;
    if (mode === "close") {
      if (seat) {
        const closing = animate(seat, [{ opacity: 1 }, { opacity: 0 }], reduced ? 140 : 180);
        closing.effect?.updateTiming({ fill: "both" });
        closing.id = "side-close";
      }
      continue;
    }
    const state = list?.getState?.();
    const bounds = scroll instanceof HTMLElement ? scroll.getBoundingClientRect() : null;
    const index = keys.length ? state?.indexByKey?.(keys[0]!) : undefined;
    const top =
      index !== undefined && state && bounds
        ? state.positionAtIndex(index) -
          (following ? Math.max(0, state.contentLength - bounds.height) : state.scroll)
        : undefined;
    const below = !following && bounds && top !== undefined && top >= bounds.height;
    const above =
      top !== undefined && index !== undefined && state && top + state.sizeAtIndex(index) <= 0;
    if (below) unseen.push(item.id);
    const travel = mode === "rise" && !above && keys.length > 0 && rect && clone;
    const reveal = travel ? delay + RISE_MS : 0;
    // LegendList mounts rows after the parent layout effect, and can recycle
    // them during travel. Hide each new copy before the browser paints it.
    const start = Number(document.timeline.currentTime);
    const seen = new WeakSet<HTMLElement>();
    const show = () => {
      const elapsed = Number(document.timeline.currentTime) - start;
      for (const key of keys) {
        const row = rowFor(root, key);
        if (!row || seen.has(row)) continue;
        seen.add(row);
        const body = row.querySelector<HTMLElement>("[data-side-summary]") ?? row;
        if (!travel || below) {
          animate(body, [{ opacity: 0 }, { opacity: 1 }], mode === "retain" ? 200 : 220, -elapsed);
        } else if (elapsed < reveal) {
          const hidden = animate(body, [{ opacity: 0 }, { opacity: 0 }], reveal, -elapsed);
          // The row itself takes the travelling copy's place. What shows
          // under an open row fades in after it.
          hidden.onfinish = () => {
            if (key !== keys[0]) rowEntranceRef(body);
          };
          const branch = row.querySelector<HTMLElement>("[data-side-branch]");
          if (branch) animate(branch, [{ opacity: 0 }, { opacity: 1 }], 180, reveal - elapsed);
        }
      }
    };
    show();
    if (scroll instanceof HTMLElement && keys.length) {
      const mounts = new MutationObserver(show);
      mounts.observe(scroll, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["data-timeline-row-id"],
      });
      cleanup.push(() => mounts.disconnect());
    }
    if (!rect || !clone || mode === "retain") continue;
    const float = document.createElement("div");
    float.className = "pointer-events-none fixed rounded-md";
    float.dataset.sideFlight = item.id;
    float.inert = true;
    const shade = document.createElement("div");
    clone.style.position = "relative";
    shade.className = "elevate-popover absolute inset-0 rounded-md bg-card";
    Object.assign(float.style, {
      top: rect.top + "px",
      left: rect.left + "px",
      width: rect.width + "px",
      height: rect.height + "px",
      transformOrigin: below ? "center" : "left center",
      // Results that share the one line lift off it in turn, the next to
      // leave always on top.
      zIndex: String(50 + items.length - order),
    });
    const backing = document.createElement("div");
    backing.className = "absolute inset-0 rounded-md bg-card";
    float.append(shade, backing, clone);
    root.append(float);
    cleanup.push(() => float.remove());
    if (!travel) {
      float.style.opacity = "0";
      animate(float, [{ opacity: 1 }, { opacity: 0 }], reduced ? 140 : 180).onfinish = () =>
        float.remove();
      continue;
    }
    // The compositor can finish before the remove callback runs.
    shade.style.opacity = "0";
    backing.style.opacity = "0";
    float.style.opacity = "0";
    animate(
      shade,
      [{ opacity: 0 }, { offset: 0.12, opacity: 1 }, { offset: 0.78, opacity: 1 }, { opacity: 0 }],
      RISE_MS,
      delay,
    );
    // The row starts opaque even before its shadow appears.
    animate(
      backing,
      [{ opacity: 1 }, { offset: 0.12, opacity: 1 }, { opacity: 0 }],
      RISE_MS,
      delay,
      easing,
    );
    if (below) {
      toButton.push({ float, rect, delay });
      continue;
    }
    const destination = () => {
      const row = rowFor(root, keys[0]!);
      const target = row?.querySelector<HTMLElement>("[data-side-summary]") ?? row;
      const dest = target?.getBoundingClientRect();
      const x = dest ? dest.left - rect.left : 0;
      const layer = index !== undefined ? state?.elementAtIndex(index) : null;
      const shift =
        layer instanceof HTMLElement ? new DOMMatrix(getComputedStyle(layer).transform).m42 : 0;
      const y = target
        ? nameMiddle(target) - shift - middle
        : (bounds?.top ?? 0) + (top ?? 0) - rect.top;
      const scale = dest && rect.width ? ` scaleX(${dest.width / rect.width})` : "";
      return `translate(${x}px,${y}px)${scale}`;
    };
    const motion = animate(
      float,
      [{ transform: "translate(0,0)" }, { transform: destination() }],
      RISE_MS,
      delay,
      easing,
    );
    animate(float, [{ opacity: 1 }, { opacity: 1 }], RISE_MS, delay);
    motion.effect?.updateTiming({ fill: "both" });
    motion.onfinish = () => float.remove();
    // Retarget after the list measures the new row, and until the box has
    // settled: a taller note under the next review moves the chat up meanwhile.
    let raf = requestAnimationFrame(function adjust() {
      if (motion.effect instanceof KeyframeEffect)
        motion.effect.setKeyframes([{ transform: "translate(0,0)" }, { transform: destination() }]);
      if (Number(document.timeline.currentTime) - start < 300) raf = requestAnimationFrame(adjust);
    });
    cleanup.push(() => cancelAnimationFrame(raf));
  }
  if (unseen.length) {
    miss(unseen);
    // miss runs in a layout effect. Measure after React commits the new
    // label and before the browser paints the first frame at the old width.
    queueMicrotask(() => {
      if (finished) return;
      const el = root.querySelector<HTMLElement>("[data-side-bottom]");
      if (!el) return;
      if (reduced) {
        animate(el, [{ opacity: 0 }, { opacity: 1 }], 140);
        return;
      }
      const dest = el.getBoundingClientRect();
      const delta = scene.button ? scene.button.top - dest.top : 0;
      const anchor = el.closest<HTMLElement>("[data-side-bottom-anchor]");
      if (delta && anchor)
        animate(
          anchor,
          [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }],
          300,
          0,
          easing,
        );
      const label = el.querySelector<HTMLElement>("[data-unseen-replies]");
      if (label) animate(label, [{ opacity: 0 }, { opacity: 1 }], 75, 190);
      const fromWidth = scene.button?.width ?? dest.height;
      animate(
        el,
        [{ width: fromWidth + "px" }, { width: dest.width + "px" }],
        204,
        51,
        "ease-in-out",
      );

      for (const { float, rect, delay } of toButton) {
        const x = dest.left - rect.left + (dest.width - rect.width) / 2;
        const y = dest.top - rect.top + (dest.height - rect.height) / 2;
        // At 40% of the flight the button has widened by just over a
        // third. Stay inside its round ends from then until the fade ends.
        const fittingWidth = Math.min(dest.width, fromWidth + (dest.width - fromWidth) / 3);
        const scale = Math.min(
          1,
          Math.max(0, fittingWidth - dest.height) / rect.width,
          dest.height / rect.height,
        );
        const shrink = animate(
          float,
          [{ scale: "1" }, { scale: String(scale) }],
          RISE_MS * 0.4,
          delay,
          easing,
        );
        shrink.effect?.updateTiming({ fill: "both" });
        animate(
          float,
          [{ translate: "0px 0px" }, { translate: `${x}px ${y}px` }],
          RISE_MS,
          delay,
          easing,
        );
        const fade = animate(
          float,
          [
            { opacity: 1 },
            { offset: 0.4, opacity: 1 },
            { offset: 0.7, opacity: 0 },
            { opacity: 0 },
          ],
          RISE_MS,
          delay,
        );
        fade.onfinish = () => float.remove();
      }
    });
  }
  later(end, maxDelay + RISE_MS + 240);
  return end;
}
