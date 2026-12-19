import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { GraphNodeHalo } from "../ui/threadline";
import { computeLiveLineGeometry, type LiveLineGeometry } from "./DraftLiveLine.logic";

/**
 * The live line from now to the composer: the next thread, drawn as the
 * branch it will become. On a drawn map it leaves the main line at now and
 * runs down the right edge to the composer; in the rows layout (phones) it is
 * the gutter line the rows hang off, running down the left to the composer.
 *
 * The composer lives outside the new-thread screen (it is the chat view's own,
 * docked where a thread's composer sits), so the line is drawn over the whole
 * chat column through a portal, measured from the anchors the map leaves
 * (`data-draft-map-now`, `data-draft-map-gutter`) and the composer's box. It
 * mounts and unmounts with the screen, so it leaves the moment a message is
 * sent.
 */

/** The element the new-thread screen scrolls in, if any. */
function scrollViewportOf(screen: HTMLElement, column: HTMLElement): HTMLElement | null {
  const inner = screen.querySelector<HTMLElement>("[data-draft-scroll]");
  if (inner) return inner;
  let element = screen.parentElement;
  while (element && element !== column) {
    const overflowY = getComputedStyle(element).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return element;
    element = element.parentElement;
  }
  return null;
}

function readGeometry(column: HTMLElement, screen: HTMLElement): LiveLineGeometry | null {
  const form = column.querySelector("[data-chat-composer-form]");
  if (!form) return null;
  return computeLiveLineGeometry({
    column: column.getBoundingClientRect(),
    composer: form.getBoundingClientRect(),
    viewport: scrollViewportOf(screen, column)?.getBoundingClientRect() ?? null,
    now: column.querySelector("[data-draft-map-now]")?.getBoundingClientRect() ?? null,
    gutter: column.querySelector("[data-draft-map-gutter]")?.getBoundingClientRect() ?? null,
  });
}

function sameGeometry(left: LiveLineGeometry | null, right: LiveLineGeometry | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function DraftLiveLine({ screenRef }: { screenRef: RefObject<HTMLElement | null> }) {
  const [column, setColumn] = useState<HTMLElement | null>(null);
  const [geometry, setGeometry] = useState<LiveLineGeometry | null>(null);

  // After commit, not in a layout effect: this component's layout effects run
  // before its parent's ref is attached.
  useEffect(() => {
    setColumn(screenRef.current?.closest<HTMLElement>("[data-chat-column]") ?? null);
  }, [screenRef]);

  useLayoutEffect(() => {
    const screen = screenRef.current;
    if (!column || !screen) return;
    let frame = 0;
    const sync = () => {
      const next = readGeometry(column, screen);
      setGeometry((current) => (sameGeometry(current, next) ? current : next));
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(sync);
    };
    sync();
    const resizes = new ResizeObserver(schedule);
    resizes.observe(column);
    resizes.observe(screen);
    const scroller = scrollViewportOf(screen, column);
    if (scroller) resizes.observe(scroller);
    const form = column.querySelector("[data-chat-composer-form]");
    if (form) resizes.observe(form);
    // The map draws in after data arrives and grows or folds later.
    const mutations = new MutationObserver(schedule);
    mutations.observe(screen, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    column.addEventListener("scroll", schedule, { capture: true, passive: true });
    screen.addEventListener("animationend", schedule);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      resizes.disconnect();
      mutations.disconnect();
      column.removeEventListener("scroll", schedule, { capture: true });
      screen.removeEventListener("animationend", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [column, screenRef]);

  if (!column || !geometry) return null;
  return createPortal(<LiveLineDrawing geometry={geometry} />, column);
}

function LiveLineDrawing({ geometry }: { geometry: LiveLineGeometry }) {
  const gradientId = "draft-live-line";
  // The node sits on the composer's top edge; the line stops at it.
  const node = geometry.kind === "drawn" ? geometry.to : { x: geometry.x, y: geometry.bottom };
  const clipBottom = node.y;
  const stops = (
    <>
      <stop offset="0" stopColor="var(--muted-foreground)" stopOpacity="0.4" />
      <stop offset="1" stopColor="var(--primary-graph)" stopOpacity="0.85" />
    </>
  );
  return (
    <>
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-20"
        data-draft-live-line={geometry.kind}
        fill="none"
        height={geometry.height}
        width={geometry.width}
      >
        <defs>
          {/* The visible scroll area, down to the composer's top edge: the line never
            runs over the header or into the composer. */}
          <clipPath id={`${gradientId}-clip`}>
            <rect
              height={Math.max(0, clipBottom - geometry.clipTop)}
              width={geometry.width}
              x="0"
              y={geometry.clipTop}
            />
          </clipPath>
        </defs>
        <g clipPath={`url(#${gradientId}-clip)`}>
          {geometry.kind === "drawn"
            ? (() => {
                const { from, to } = geometry;
                // Round the corner out of the main line into the right-hand lane,
                // then straight down to the composer's edge. Fall back to a
                // direct drop if the anchor is not left of that edge.
                const dx = to.x - from.x;
                const dy = to.y - from.y;
                const bendY = Math.min(to.y, from.y + 40);
                const turns = dx > 12;
                const turnCtrlX = from.x + Math.min(24, dx * 0.65);
                const turnCtrlY = from.y + Math.min(10, dy * 0.25);
                const dropCtrlY = from.y + Math.min(20, dy * 0.5);
                return (
                  <>
                    <defs>
                      <linearGradient
                        gradientUnits="userSpaceOnUse"
                        id={gradientId}
                        x1="0"
                        x2="0"
                        y1={from.y}
                        y2={to.y}
                      >
                        {stops}
                      </linearGradient>
                    </defs>
                    <path
                      className="no-thread-line"
                      d={
                        turns
                          ? `M ${from.x} ${from.y} C ${turnCtrlX} ${from.y} ${to.x} ${turnCtrlY} ${to.x} ${bendY} L ${to.x} ${to.y}`
                          : `M ${from.x} ${from.y} C ${from.x} ${dropCtrlY} ${to.x} ${dropCtrlY} ${to.x} ${bendY} L ${to.x} ${to.y}`
                      }
                      pathLength={1}
                      stroke={`url(#${gradientId})`}
                      strokeLinecap="round"
                      strokeWidth="1.4"
                      style={{ animationDelay: "0.7s" }}
                    />
                  </>
                );
              })()
            : (() => {
                const { x, top, bottom } = geometry;
                const liveFrom = Math.max(top, bottom - 70);
                return (
                  <>
                    <defs>
                      <linearGradient
                        gradientUnits="userSpaceOnUse"
                        id={`${gradientId}-fade`}
                        x1="0"
                        x2="0"
                        y1={top}
                        y2={top + 34}
                      >
                        <stop offset="0" stopColor="var(--muted-foreground)" stopOpacity="0" />
                        <stop offset="1" stopColor="var(--muted-foreground)" stopOpacity="0.45" />
                      </linearGradient>
                      <linearGradient
                        gradientUnits="userSpaceOnUse"
                        id={gradientId}
                        x1="0"
                        x2="0"
                        y1={liveFrom}
                        y2={bottom}
                      >
                        {stops}
                      </linearGradient>
                    </defs>
                    <path
                      d={`M ${x} ${top} L ${x} ${liveFrom}`}
                      stroke={`url(#${gradientId}-fade)`}
                      strokeLinecap="round"
                      strokeWidth="1.4"
                    />
                    <path
                      d={`M ${x} ${liveFrom} L ${x} ${bottom}`}
                      stroke={`url(#${gradientId})`}
                      strokeLinecap="round"
                      strokeWidth="1.4"
                    />
                  </>
                );
              })()}
        </g>
        <circle
          className="text-primary-graph"
          cx={node.x}
          cy={node.y}
          fill="currentColor"
          r="3.2"
        />
      </svg>
      {/* Clipped to the drawing's box, as the drawing itself is. */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-0 left-0 z-20 block overflow-hidden"
        style={{ width: geometry.width, height: geometry.height }}
      >
        <GraphNodeHalo animation="no-thread-halo" cx={node.x} cy={node.y} r={5} />
      </span>
    </>
  );
}
