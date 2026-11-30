/**
 * Draws a StrandDrawing (agentsStrandGeometry.ts) and measures the rows it is
 * drawn over.
 *
 * Ink: the trunk is `--agent-line`, strands and hollow rings are opaque
 * `--muted-foreground`, and colour is status only (blue running, amber needs
 * you, red failed). Hollow rings never paint a fill: the lines under them are
 * masked out instead, so a custom theme's see-through surfaces stay clean.
 */
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import {
  EMPTY_STRAND_DRAWING,
  isHollowNode,
  strandNodeRadius,
  type StrandDrawing,
  type StrandNodeMark,
} from "./agentsStrandGeometry";

const PATH_TONE_CLASS: Record<"trunk" | "strand" | "dashed", string> = {
  trunk: "stroke-(--agent-line) [stroke-width:2px]",
  strand: "stroke-muted-foreground [stroke-width:1.75px]",
  dashed: "stroke-(--agent-line) [stroke-width:2px] [stroke-dasharray:1_5]",
};

/** One node, drawn in place. Shared by every strand drawing and the stops. */
export function StrandNodeShape({ node }: { node: StrandNodeMark }): ReactNode {
  const { x, y, state } = node;
  const small = node.size === "small";
  if (node.shape === "square") {
    const half = small ? 3 : 4.5;
    return (
      <rect
        x={x - half}
        y={y - half}
        width={half * 2}
        height={half * 2}
        rx={small ? 1.5 : 3}
        className={
          state === "failed"
            ? "fill-destructive"
            : state === "running" || state === "waiting" || state === "retrying"
              ? "fill-primary-graph"
              : "fill-muted-foreground"
        }
      />
    );
  }
  switch (state) {
    case "running":
      return (
        <g>
          <circle
            cx={x}
            cy={y}
            r={small ? 3 : 5}
            className="thread-halo fill-primary-graph"
            data-strand-live="true"
          />
          <circle cx={x} cy={y} r={small ? 3 : 5} className="fill-primary-graph" />
        </g>
      );
    case "waiting":
      return (
        <g>
          {small ? null : (
            <circle
              cx={x}
              cy={y}
              r={7.25}
              className="fill-none stroke-warning [stroke-width:1.5px]"
              data-strand-attention="true"
            />
          )}
          <circle cx={x} cy={y} r={small ? 3 : 4.5} className="fill-warning" />
        </g>
      );
    case "retrying":
      return <circle cx={x} cy={y} r={small ? 3 : 4.5} className="fill-warning" />;
    case "failed":
      return <circle cx={x} cy={y} r={small ? 3 : 5} className="fill-destructive" />;
    case "dot":
      return <circle cx={x} cy={y} r={2.5} className="fill-muted-foreground" />;
    case "queued":
      return (
        <circle
          cx={x}
          cy={y}
          r={small ? 2 : 3.25}
          className="fill-none stroke-(--agent-line) [stroke-width:1.5px]"
        />
      );
    case "stopped":
      return (
        <g>
          <circle
            cx={x}
            cy={y}
            r={small ? 2.25 : 4}
            className="fill-none stroke-muted-foreground [stroke-width:2px]"
          />
          <path
            d={`M${x - (small ? 1.5 : 2.5)} ${y}H${x + (small ? 1.5 : 2.5)}`}
            className="stroke-muted-foreground [stroke-width:2px]"
          />
        </g>
      );
    default:
      // completed and trunk: a hollow ring.
      return (
        <circle
          cx={x}
          cy={y}
          r={small ? 2.25 : 4}
          className={cn(
            "fill-none stroke-muted-foreground",
            small ? "[stroke-width:1.5px]" : "[stroke-width:2px]",
          )}
        />
      );
  }
}

/**
 * The drawing over a list. Positioned at the list's top-left and sized to it;
 * the list keeps the pointer.
 */
export function StrandArt({
  drawing,
  width,
  className,
}: {
  drawing: StrandDrawing;
  width: number;
  className?: string;
}) {
  const maskId = useId();
  const height = Math.max(drawing.height, 1);
  const hollow = drawing.nodes.filter((node) => isHollowNode(node.state));
  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn("pointer-events-none absolute top-0 left-0 overflow-visible", className)}
      data-strand-art="true"
    >
      {hollow.length > 0 ? (
        <defs>
          <mask
            id={maskId}
            maskUnits="userSpaceOnUse"
            x={-8}
            y={-8}
            width={width + 16}
            height={height + 16}
          >
            <rect x={-8} y={-8} width={width + 16} height={height + 16} fill="white" />
            {hollow.map((node) => (
              <circle
                key={node.key}
                cx={node.x}
                cy={node.y}
                r={strandNodeRadius(node)}
                fill="black"
              />
            ))}
          </mask>
        </defs>
      ) : null}
      <g mask={hollow.length > 0 ? `url(#${maskId})` : undefined}>
        {drawing.paths.map((path) => (
          <path
            key={path.key}
            d={path.d}
            className={cn(
              "fill-none [stroke-linecap:round] [stroke-linejoin:round]",
              PATH_TONE_CLASS[path.tone],
              path.tieBack && "strand-tie-back",
            )}
            {...(path.tieBack ? { pathLength: 1 } : {})}
            data-strand-path={path.key}
          />
        ))}
      </g>
      {drawing.nodes.map((node) => (
        <g key={node.key} data-strand-node={node.key} data-strand-state={node.state}>
          <StrandNodeShape node={node} />
        </g>
      ))}
    </svg>
  );
}

/** A row's measured box, read from the DOM. */
export interface MeasuredStrandRow {
  readonly element: HTMLElement;
  readonly top: number;
  readonly height: number;
}

function sameDrawing(left: StrandDrawing, right: StrandDrawing): boolean {
  if (left.height !== right.height || left.paths.length !== right.paths.length) {
    return false;
  }
  if (left.nodes.length !== right.nodes.length) {
    return false;
  }
  for (let index = 0; index < left.paths.length; index += 1) {
    const a = left.paths[index];
    const b = right.paths[index];
    if (a?.d !== b?.d || a?.key !== b?.key || a?.tieBack !== b?.tieBack || a?.tone !== b?.tone) {
      return false;
    }
  }
  for (let index = 0; index < left.nodes.length; index += 1) {
    const a = left.nodes[index];
    const b = right.nodes[index];
    if (a?.key !== b?.key || a?.x !== b?.x || a?.y !== b?.y || a?.state !== b?.state) {
      return false;
    }
  }
  return true;
}

/**
 * Measures the container's `[data-strand-row]` children and lays them out.
 * It measures on mount, when `structureKey` changes (rows added, folded,
 * restated), when the container or any row resizes, and once the fonts load.
 * The panel's one-second clock re-renders rows without re-measuring.
 */
export function useStrandLayout(
  containerRef: RefObject<HTMLElement | null>,
  structureKey: string,
  layout: (rows: ReadonlyArray<MeasuredStrandRow>) => StrandDrawing,
): { readonly drawing: StrandDrawing; readonly width: number } {
  const [state, setState] = useState<{ drawing: StrandDrawing; width: number }>({
    drawing: EMPTY_STRAND_DRAWING,
    width: 0,
  });

  // Always the latest `layout`, without making the effects below depend on it.
  const measure = useEffectEvent(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const rows: MeasuredStrandRow[] = [];
    for (const child of container.children) {
      if (child instanceof HTMLElement && child.dataset.strandRow !== undefined) {
        rows.push({ element: child, top: child.offsetTop, height: child.offsetHeight });
      }
    }
    const drawing = layout(rows);
    const width = container.clientWidth;
    setState((previous) =>
      previous.width === width && sameDrawing(previous.drawing, drawing)
        ? previous
        : { drawing, width },
    );
  });

  // Before paint, so the drawing never trails the rows it hangs from: on
  // mount and whenever the rows change. The observer then follows any row or
  // the list resizing (wrapped text, a narrower panel).
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    // Records which arrangement the drawing was made for (and gives tests a hook).
    container.dataset.strandMeasured = structureKey;
    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    for (const child of container.children) {
      if (child instanceof HTMLElement && child.dataset.strandRow !== undefined) {
        observer.observe(child);
      }
    }
    return () => observer.disconnect();
  }, [containerRef, structureKey]);

  // Row heights settle once the bundled fonts arrive.
  useEffect(() => {
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) {
        measure();
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
