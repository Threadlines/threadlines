import { useState } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";

import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { USAGE_NUMBER_CLASS, UsageSwatch } from "./usageParts";
import {
  USAGE_CHART_GROUP_LABELS,
  type UsageBarChart,
  type UsageChartColumn,
  type UsageChartGroup,
} from "./usageView.logic";

/** One day or hour as a stacked bar, in whatever height it is given. */
function UsageBar({
  column,
  dimmed = false,
  onMouseEnter,
}: {
  readonly column: UsageChartColumn;
  readonly dimmed?: boolean;
  readonly onMouseEnter?: () => void;
}) {
  return (
    <div
      className={cn("flex h-full min-w-0 flex-1 flex-col justify-end", dimmed && "opacity-40")}
      data-testid="usage-chart-day"
      onMouseEnter={onMouseEnter}
    >
      {/* The DOM's first segment sits on the baseline. The border no color
          paints under is the gap between stacked segments. */}
      <div
        className="flex flex-col-reverse overflow-hidden rounded-t-[3px]"
        style={{ height: `${column.heightPercent}%` }}
      >
        {column.segments.map((segment) => (
          <div
            key={segment.key}
            className="shrink-0 border-t-2 border-transparent bg-clip-padding last:border-t-0"
            style={{ height: `${segment.percent}%`, backgroundColor: segment.color }}
          />
        ))}
      </div>
    </div>
  );
}

/** The bars alone, for a panel that only shows their shape. */
export function UsageMiniChart({ chart }: { readonly chart: UsageBarChart }) {
  return (
    <div aria-hidden className="select-none">
      <div
        className={cn(
          "flex h-24 items-end border-b border-border",
          chart.columns.length > 60 ? "gap-px" : "gap-0.5",
        )}
      >
        {chart.columns.map((column) => (
          <UsageBar key={column.key} column={column} />
        ))}
      </div>
      <UsageChartAxis labels={chart.axisLabels} className="mt-1.5" />
    </div>
  );
}

function UsageChartAxis({
  className,
  labels,
}: {
  readonly className?: string;
  readonly labels: readonly string[];
}) {
  return (
    <div className={cn("flex justify-between gap-2", className)}>
      {labels.map((label) => (
        <span key={label} className="text-[11px] text-muted-foreground select-none">
          {label}
        </span>
      ))}
    </div>
  );
}

/** The window as stacked bars, with who is in them and what each day or hour held. */
export function UsageChart({
  chart,
  group,
  groups,
  onGroupChange,
}: {
  readonly chart: UsageBarChart;
  readonly group: UsageChartGroup;
  /** The splits on offer; the ones the chosen measure can't draw are disabled. */
  readonly groups: readonly { readonly group: UsageChartGroup; readonly disabled: boolean }[];
  readonly onGroupChange: (group: UsageChartGroup) => void;
}) {
  // The hovered period, held as an index so a window switch under the cursor
  // cannot leave the card describing a period the chart no longer shows.
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  // Touch devices scrub instead of hovering: the finger drags across the bars
  // and the card pins to the top of the plot, out from under the hand.
  const isCoarsePointer = useMediaQuery("(pointer: coarse)");
  const scrubToClientX = (clientX: number, plot: HTMLElement) => {
    const rect = plot.getBoundingClientRect();
    if (rect.width <= 0 || chart.columns.length === 0) return;
    const fraction = Math.min(0.999, Math.max(0, (clientX - rect.left) / rect.width));
    setHoveredIndex(Math.floor(fraction * chart.columns.length));
  };
  const hoveredColumn = hoveredIndex === null ? null : (chart.columns[hoveredIndex] ?? null);
  // The hovered bar's center across the bar area, which starts after the
  // gridline labels' gutter.
  const hoveredFraction =
    hoveredIndex === null ? 0 : (hoveredIndex + 0.5) / Math.max(1, chart.columns.length);
  // The card sits on whichever side has room, flipping past the midline.
  const hoveredOnLeftHalf = hoveredFraction <= 0.5;
  return (
    <div className="flex min-w-0 flex-col" data-testid="usage-chart">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-h-6 min-w-0 flex-1 basis-64 flex-wrap items-center gap-x-3.5 gap-y-1">
          {chart.series.map((series) => (
            <span
              key={series.key}
              className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
              data-testid="usage-chart-legend-item"
            >
              <UsageSwatch color={series.color} />
              <span className="truncate">{series.label}</span>
            </span>
          ))}
        </div>
        <SegmentedControl
          size="sm"
          aria-label="Split by"
          value={group}
          onValueChange={onGroupChange}
          data-testid="usage-chart-group"
        >
          {groups.map((option) => (
            <SegmentedControlItem
              key={option.group}
              value={option.group}
              disabled={option.disabled}
            >
              {USAGE_CHART_GROUP_LABELS[option.group]}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </div>

      <div className="relative mt-6 h-[220px] border-b border-border">
        {chart.gridlines.map((gridline) => (
          <div
            key={gridline.value}
            aria-hidden
            className="pointer-events-none absolute inset-x-0 border-t border-border/45"
            style={{ top: `${gridline.topPercent}%` }}
          >
            <span
              className={cn(
                USAGE_NUMBER_CLASS,
                "absolute left-0 bottom-0.5 text-[10px] text-muted-foreground",
              )}
            >
              {gridline.label}
            </span>
          </div>
        ))}
        {/* Per-day columns drive the card for a mouse. A finger scrubs
            instead: press and drag moves the highlight, lifting clears it, so
            the card never needs a dismiss affordance on touch. touch-action
            keeps vertical page scrolling alive; only horizontal movement is
            claimed. */}
        <div
          className={cn(
            "absolute inset-y-0 right-0 left-11 flex touch-pan-y select-none items-end",
            chart.columns.length > 60 ? "gap-px" : "gap-0.5",
          )}
          onMouseLeave={() => setHoveredIndex(null)}
          onPointerDown={(event) => {
            if (event.pointerType !== "touch") return;
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // A pointer that lifted mid-gesture cannot be captured; the
              // scrub still tracks whatever move events do arrive.
            }
            scrubToClientX(event.clientX, event.currentTarget);
          }}
          onPointerMove={(event) => {
            if (event.pointerType !== "touch") return;
            scrubToClientX(event.clientX, event.currentTarget);
          }}
          onPointerUp={(event) => {
            if (event.pointerType !== "touch") return;
            setHoveredIndex(null);
          }}
          onPointerCancel={(event) => {
            if (event.pointerType !== "touch") return;
            setHoveredIndex(null);
          }}
        >
          {chart.columns.map((column, index) => (
            <UsageBar
              key={column.key}
              column={column}
              dimmed={hoveredIndex !== null && hoveredIndex !== index}
              onMouseEnter={() => {
                // Touch taps synthesize mouseenter after the finger lifts;
                // honoring it would resurrect the card the pointerup cleared.
                if (!isCoarsePointer) setHoveredIndex(index);
              }}
            />
          ))}
        </div>
        {hoveredColumn ? (
          <div
            className={cn(
              "pointer-events-none absolute top-2 z-10 w-60 rounded-md border bg-popover px-3 py-2.5 text-popover-foreground shadow-md/5",
              // A scrubbing finger sits on the plot, so the card pins to the
              // top center instead of chasing the highlight under it.
              isCoarsePointer && "left-1/2 -translate-x-1/2",
            )}
            // Clamped so a narrow plot never pushes the card past its own
            // edge: the card slides over the bar rather than overflowing.
            style={
              isCoarsePointer
                ? undefined
                : hoveredOnLeftHalf
                  ? {
                      left: `min(calc(2.75rem + (100% - 2.75rem) * ${hoveredFraction} + 10px), calc(100% - 15rem))`,
                    }
                  : {
                      right: `min(calc((100% - 2.75rem) * ${1 - hoveredFraction} + 10px), calc(100% - 15rem))`,
                    }
            }
            data-testid="usage-chart-card"
          >
            <p className="text-xs text-muted-foreground">{hoveredColumn.label}</p>
            {hoveredColumn.entries.length > 0 ? (
              <div className="mt-1.5 flex flex-col gap-1">
                {hoveredColumn.entries.map((entry) => (
                  <span key={entry.key} className="flex items-center gap-1.5 text-xs">
                    <UsageSwatch color={entry.color} />
                    <span className="min-w-0 flex-1 truncate text-foreground/85">
                      {entry.label}
                    </span>
                    <span className={cn(USAGE_NUMBER_CLASS, "shrink-0 text-foreground")}>
                      {entry.valueLabel}
                    </span>
                    <span
                      className={cn(
                        USAGE_NUMBER_CLASS,
                        "w-9 shrink-0 text-right text-muted-foreground",
                      )}
                    >
                      {entry.shareLabel}
                    </span>
                  </span>
                ))}
              </div>
            ) : (
              <p className="mt-1.5 text-xs text-muted-foreground">No activity</p>
            )}
            <div className="mt-1.5 flex items-center gap-1.5 border-t border-border/60 pt-1.5 text-xs">
              <span className="flex-1 text-muted-foreground">Total</span>
              <span className={cn(USAGE_NUMBER_CLASS, "text-foreground")}>
                {hoveredColumn.totalLabel}
              </span>
            </div>
            {hoveredColumn.comparisonLabel ? (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {hoveredColumn.comparisonLabel}
              </p>
            ) : null}
          </div>
        ) : null}
        {chart.isEmpty ? (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
            No activity in this time range.
          </p>
        ) : null}
      </div>
      <UsageChartAxis labels={chart.axisLabels} className="mt-1.5 pl-11" />
    </div>
  );
}
