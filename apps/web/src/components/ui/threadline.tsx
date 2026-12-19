import type * as React from "react";

import { cn } from "~/lib/utils";

/**
 * Brand primitives for the Threadlines design language.
 *
 * The system rule: every surface is a thread, and every surface gets at most
 * ONE live node. Accent color means "current / live / now" — nothing else.
 */

/**
 * The live node: a small accent dot with a soft halo ping. Marks where work
 * is happening right now. Limit to one per visible surface. Size it via
 * `className` (defaults to an 8px dot); the halo scales with the dot.
 */
function LiveNode({
  className,
  dotClassName,
  haloClassName,
  ...props
}: React.ComponentPropsWithoutRef<"span"> & {
  dotClassName?: string;
  haloClassName?: string;
}) {
  return (
    <span
      aria-hidden="true"
      {...props}
      className={cn("relative inline-flex size-2 shrink-0", className)}
    >
      <span
        className={cn(
          "thread-halo absolute inset-0 rounded-full",
          haloClassName ?? "bg-primary-graph",
        )}
      />
      <span className={cn("relative size-full rounded-full", dotClassName ?? "bg-primary-graph")} />
    </span>
  );
}

/**
 * The halo around a node drawn in an SVG graph, as its own HTML layer over
 * the graph (or between its layers). On a Retina or scaled display, or a
 * zoomed page, Chromium animates an SVG shape's transform on the main thread:
 * a pulsing `<circle>` costs a style and paint pass every display frame, even
 * while the halo rests unseen. Here the compositor moves the span, and the
 * circle inside it never changes.
 *
 * `cx`, `cy` and `r` are the node's, in the graph's own units. Render it in
 * the positioned box the graph fills: from that box's top left corner at one
 * px a unit, or, with `viewBox`, scaled with a graph that stretches to it.
 */
function GraphNodeHalo({
  animation,
  cx,
  cy,
  r,
  viewBox,
}: {
  animation: "thread-halo" | "no-thread-halo";
  cx: number;
  cy: number;
  r: number;
  viewBox?: { readonly width: number; readonly height: number };
}) {
  // Whole-px edges, the fraction kept inside: the circle lands where the graph draws it.
  const left = viewBox ? 0 : Math.floor(cx - r);
  const top = viewBox ? 0 : Math.floor(cy - r);
  const width = viewBox?.width ?? Math.ceil(cx + r) - left;
  const height = viewBox?.height ?? Math.ceil(cy + r) - top;
  const x = cx - left;
  const y = cy - top;
  return (
    <span
      aria-hidden="true"
      className={cn(animation, "pointer-events-none absolute block text-primary-graph")}
      data-graph-node-halo=""
      style={{
        left,
        top,
        width: viewBox ? "100%" : width,
        height: viewBox ? "100%" : height,
        transformOrigin: `${(x / width) * 100}% ${(y / height) * 100}%`,
      }}
    >
      <svg
        className="block size-full overflow-visible"
        fill="none"
        viewBox={`0 0 ${width} ${height}`}
      >
        <circle cx={x} cy={y} fill="currentColor" r={r} />
      </svg>
    </span>
  );
}

/**
 * Section voice: tiny uppercase tracked label prefixed by a hairline tick
 * that ends in a node — a 14px fragment of the brand threadline.
 */
function SectionLabel({
  as: Comp = "div",
  className,
  children,
  icon,
  tick = true,
  ...props
}: React.ComponentPropsWithoutRef<"div"> & {
  as?: "div" | "span" | "h2" | "h3" | "h4";
  icon?: React.ReactNode;
  tick?: boolean;
}) {
  return (
    <Comp
      {...props}
      className={cn(
        "flex min-w-0 items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/55",
        className,
      )}
    >
      {tick ? <SectionTick /> : null}
      {icon ?? null}
      <span className="min-w-0 truncate">{children}</span>
    </Comp>
  );
}

function SectionTick({ className }: { className?: string }) {
  return (
    <span aria-hidden="true" className={cn("flex shrink-0 items-center", className)}>
      <span className="h-px w-2.5 rounded-full bg-border" />
      <span className="ml-[3px] size-[3px] rounded-full bg-muted-foreground/50" />
    </span>
  );
}

/**
 * One row on an activity thread: a gutter that draws a continuous vertical line
 * through a centered node, beside the row content. Stack `SpineRow`s with no
 * vertical gap and they read as one unbroken spine; drop `connectTop` on the
 * first row and `connectBottom` on the last (the live terminus). Colour the
 * line by setting the `--spine` custom property on any ancestor; it falls back
 * to the hairline border colour. For row-specific accents, set `--spine-top`
 * and/or `--spine-bottom` on the row to override each connector segment.
 *
 * The node sits `nodeOffset` px below the top of the row's content box, and the
 * connectors meet it there. The default suits rows whose first line is 20px
 * tall on 4px of top padding; a row with a different first line (denser prose,
 * say) passes its own offset so the node lands on that line rather than on
 * whatever the row happens to render first.
 */
const SPINE_NODE_OFFSET_PX = 14;
const SPINE_TOP_STYLE = {
  background: "var(--spine-top, var(--spine, var(--border)))",
} satisfies React.CSSProperties;
const SPINE_BOTTOM_STYLE = {
  background: "var(--spine-bottom, var(--spine, var(--border)))",
} satisfies React.CSSProperties;

function SpineRow({
  node,
  connectTop = true,
  connectBottom = true,
  nodeOffset = SPINE_NODE_OFFSET_PX,
  className,
  style,
  children,
}: {
  node: React.ReactNode;
  connectTop?: boolean;
  connectBottom?: boolean;
  /** Distance in px from the top of the row's content box to the node's centre. */
  nodeOffset?: number;
  className?: string | undefined;
  style?: React.CSSProperties | undefined;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex gap-2", className)} style={style}>
      {/* Whole-pixel geometry: the 1px line sits at x=7 (no transform, so the
          browser cannot snap it to a neighbouring column) and the node is
          centred in a 15px box, i.e. on x=7.5, the line's own centre. Odd node
          sizes then land every edge on a whole pixel. */}
      <div className="relative w-4 shrink-0 self-stretch">
        {connectTop ? (
          <span
            aria-hidden="true"
            className="absolute top-0 left-[7px] w-px"
            style={{ ...SPINE_TOP_STYLE, height: nodeOffset }}
          />
        ) : null}
        {connectBottom ? (
          <span
            aria-hidden="true"
            className="absolute bottom-0 left-[7px] w-px"
            style={{ ...SPINE_BOTTOM_STYLE, top: nodeOffset }}
          />
        ) : null}
        {/* Centring the node in a box of twice the offset puts its centre on the
            offset without taking the row out of flow. */}
        <span
          className="relative z-10 flex w-[15px] items-center justify-center"
          style={{ height: nodeOffset * 2 }}
        >
          {node}
        </span>
      </div>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

type SpineNodeKind = "done" | "running" | "warning" | "error" | "group" | "pending";

const TONE_SPINE_DOT_CLASS_NAME = {
  warning: "size-[5px] rounded-full bg-warning",
  error: "size-[5px] rounded-full bg-destructive",
} as const satisfies Record<"warning" | "error", string>;

/** The glyph that sits on a spine for one row. The accent halo is reserved for
 *  the surface's single live node; a still-running step gets a small accent
 *  tick, settled steps are solid muted dots (filled in, unlike the hollow ring
 *  of a step not yet started), warnings/errors are compact tone dots, and a
 *  collapsed group of steps is a hollow ring (same family, reads as
 *  "openable"). Sizes stay odd so nodes centre on the spine's half-pixel. */
function SpineNode({ kind }: { kind: SpineNodeKind }) {
  if (kind === "running") {
    return (
      <span
        aria-hidden="true"
        className="size-[5px] animate-status-pulse rounded-full bg-primary-graph/80"
      />
    );
  }
  if (kind === "warning" || kind === "error") {
    return <span aria-hidden="true" className={TONE_SPINE_DOT_CLASS_NAME[kind]} />;
  }
  if (kind === "group" || kind === "pending") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "size-[7px] rounded-full border bg-background",
          kind === "group" ? "border-muted-foreground/45" : "border-muted-foreground/30",
        )}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="relative z-10 size-[5px] rounded-full bg-muted-foreground"
    />
  );
}

/**
 * Accent fade for the connectors approaching a live node: the spine warms
 * toward accent as it comes down to the row where work is happening now, and
 * settles to the hairline colour a row and a half above it. The line past the
 * live node stays hairline, so colour only ever covers ground already walked.
 *
 * @param rowsBeforeLive Rows between this row and the live one; 0 is the live
 *   row itself, negative rows come after it.
 */
function spineAccentRowStyle(rowsBeforeLive: number): React.CSSProperties {
  if (rowsBeforeLive < 0) {
    return SPINE_HAIRLINE_ROW_STYLE;
  }
  return {
    ["--spine-top"]: spineAccentSegment(rowsBeforeLive + 0.5, rowsBeforeLive),
    ["--spine-bottom"]:
      rowsBeforeLive === 0
        ? "var(--spine, var(--border))"
        : spineAccentSegment(rowsBeforeLive, rowsBeforeLive - 0.5),
  } as React.CSSProperties;
}

const SPINE_HAIRLINE_ROW_STYLE = {
  ["--spine-top"]: "var(--spine, var(--border))",
  ["--spine-bottom"]: "var(--spine, var(--border))",
} as React.CSSProperties;

function spineAccentColor(distanceFromLive: number): string {
  if (distanceFromLive >= 1.5) {
    return "var(--border)";
  }
  const primaryMix = Math.round(82 - distanceFromLive * 48);
  return `color-mix(in oklab, var(--primary-graph) ${primaryMix}%, var(--border))`;
}

function spineAccentSegment(fromDistance: number, toDistance: number): string {
  const from = spineAccentColor(fromDistance);
  const to = spineAccentColor(toDistance);
  return from === to ? from : `linear-gradient(to bottom, ${from}, ${to})`;
}

/**
 * Current marker: a short rounded accent segment marking the selected item
 * in a list or rail. The parent needs `relative`; override the edge/offsets
 * via `className` (defaults to the left edge, vertically centered).
 */
function CurrentMarker({ className, ...props }: React.ComponentPropsWithoutRef<"span">) {
  return (
    <span
      aria-hidden="true"
      {...props}
      className={cn(
        "pointer-events-none absolute left-0 top-1/2 z-10 h-3.5 w-0.5 -translate-y-1/2 rounded-full bg-primary-graph",
        className,
      )}
    />
  );
}

export {
  CurrentMarker,
  GraphNodeHalo,
  LiveNode,
  SectionLabel,
  SpineNode,
  SpineRow,
  spineAccentRowStyle,
  type SpineNodeKind,
};
