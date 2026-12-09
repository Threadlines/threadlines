import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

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

type LiveLineGeometry =
  | {
      readonly kind: "drawn";
      readonly width: number;
      readonly height: number;
      readonly from: { readonly x: number; readonly y: number };
      readonly to: { readonly x: number; readonly y: number };
    }
  | {
      readonly kind: "gutter";
      readonly width: number;
      readonly height: number;
      readonly x: number;
      readonly top: number;
      readonly bottom: number;
    };

/** How far in from the composer's right edge the line meets it. */
const COMPOSER_EDGE_INSET = 18;
/** How far above the first row the gutter line fades in. */
const GUTTER_LEAD = 28;

function readGeometry(column: HTMLElement): LiveLineGeometry | null {
  const form = column.querySelector("[data-chat-composer-form]");
  if (!form) return null;
  const box = column.getBoundingClientRect();
  const composer = form.getBoundingClientRect();
  const now = column.querySelector("[data-draft-map-now]");
  if (now) {
    const point = now.getBoundingClientRect();
    return {
      kind: "drawn",
      width: box.width,
      height: box.height,
      from: { x: point.left - box.left, y: point.top - box.top },
      to: { x: composer.right - box.left - COMPOSER_EDGE_INSET, y: composer.top - box.top },
    };
  }
  const gutter = column.querySelector("[data-draft-map-gutter]");
  if (gutter) {
    const point = gutter.getBoundingClientRect();
    return {
      kind: "gutter",
      width: box.width,
      height: box.height,
      x: point.left - box.left,
      top: point.top - box.top - GUTTER_LEAD,
      bottom: composer.top - box.top,
    };
  }
  return null;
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
      const next = readGeometry(column);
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
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      resizes.disconnect();
      mutations.disconnect();
      column.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
    };
  }, [column, screenRef]);

  if (!column || !geometry) return null;
  return createPortal(<LiveLineDrawing geometry={geometry} />, column);
}

function LiveNode({ x, y }: { x: number; y: number }) {
  return (
    <>
      <circle
        className="no-thread-halo text-primary-graph"
        cx={x}
        cy={y}
        fill="currentColor"
        r="5"
      />
      <circle className="text-primary-graph" cx={x} cy={y} fill="currentColor" r="3.2" />
    </>
  );
}

function LiveLineDrawing({ geometry }: { geometry: LiveLineGeometry }) {
  const gradientId = "draft-live-line";
  const stops = (
    <>
      <stop offset="0" stopColor="var(--muted-foreground)" stopOpacity="0.4" />
      <stop offset="1" stopColor="var(--primary-graph)" stopOpacity="0.85" />
    </>
  );
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-20"
      data-draft-live-line={geometry.kind}
      fill="none"
      height={geometry.height}
      width={geometry.width}
    >
      {geometry.kind === "drawn"
        ? (() => {
            const { from, to } = geometry;
            // Round the corner out of the main line, then straight down. When the
            // composer's edge is not right of now (Home's rows end there), the
            // line simply drops.
            const bendY = Math.min(to.y, from.y + 40);
            const turns = to.x - from.x > 12;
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
                      ? `M ${from.x} ${from.y} C ${from.x + 24} ${from.y} ${to.x} ${from.y + 10} ${to.x} ${bendY} L ${to.x} ${to.y}`
                      : `M ${from.x} ${from.y} C ${from.x} ${from.y + 20} ${to.x} ${from.y + 20} ${to.x} ${bendY} L ${to.x} ${to.y}`
                  }
                  pathLength={1}
                  stroke={`url(#${gradientId})`}
                  strokeLinecap="round"
                  strokeWidth="1.4"
                  style={{ animationDelay: "0.7s" }}
                />
                <LiveNode x={to.x} y={to.y} />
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
                <LiveNode x={x} y={bottom} />
              </>
            );
          })()}
    </svg>
  );
}
