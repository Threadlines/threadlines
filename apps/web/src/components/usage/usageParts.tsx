import type { UsageProviderKind } from "@threadlines/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { usageMeterColor } from "~/lib/providerUsage";
import { cn } from "~/lib/utils";

import {
  AntigravityIcon,
  ClaudeAI,
  FxIcon,
  GrokIcon,
  MuseIcon,
  OpenAI,
  OpenCodeIcon,
  PiIcon,
  type Icon,
} from "../Icons";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { UsagePaceMark, usagePaceCutoutStyle, usagePaceLabel } from "./UsagePaceMark";
import type { UsageLimitMeter } from "./usageLimits.logic";
import {
  USAGE_METRIC_LABELS,
  USAGE_METRICS,
  USAGE_PROVIDER_COLORS,
  type UsageMetric,
  type UsageStat,
  type UsageTrend,
} from "./usageView.logic";

/** For figures in columns, where digits have to line up. Headline figures stay in the body face. */
export const USAGE_NUMBER_CLASS = "font-mono tabular-nums";

/** The same glyphs the model picker draws, keyed by the usage contract's names. */
export const USAGE_PROVIDER_ICONS: Record<UsageProviderKind, Icon> = {
  claude: ClaudeAI,
  codex: OpenAI,
  grok: GrokIcon,
  pi: PiIcon,
  muse: MuseIcon,
  opencode: OpenCodeIcon,
  fx: FxIcon,
  antigravity: AntigravityIcon,
};

/** The square that ties a row to its color in the chart. */
export function UsageSwatch({ color }: { readonly color: string }) {
  return (
    <span
      aria-hidden
      className="block size-2 shrink-0 rounded-[2px]"
      style={{ backgroundColor: color }}
    />
  );
}

/** A share of the whole as a thin bar. The number beside it says the same, so it is decoration. */
export function UsageShareBar({
  className,
  color,
  share,
}: {
  readonly className?: string;
  readonly color: string;
  readonly share: number;
}) {
  return (
    <span
      aria-hidden
      className={cn("block h-1 min-w-0 overflow-hidden rounded-full bg-muted", className)}
    >
      <span
        className="block h-full rounded-full"
        style={{ width: `${share * 100}%`, backgroundColor: color }}
      />
    </span>
  );
}

/** The window in miniature: when a model or a project was used, not how much. */
export function UsageTrendBars({
  className,
  color,
  trend,
}: {
  readonly className?: string;
  readonly color: string;
  readonly trend: UsageTrend;
}) {
  return (
    <span aria-hidden className={cn("flex h-4 min-w-0 items-end gap-px", className)}>
      {trend.map((bin) => (
        <span
          key={bin.key}
          className="min-w-0 max-w-1.5 flex-1 rounded-t-[1px]"
          style={
            bin.isUnread
              ? { height: "100%", backgroundColor: "var(--muted)" }
              : bin.height === 0
                ? { height: 1, backgroundColor: "var(--border)" }
                : { height: `${Math.max(8, bin.height * 100)}%`, backgroundColor: color }
          }
        />
      ))}
    </span>
  );
}

/** How full one plan limit is, with the mark for how much of its window has passed. */
export function UsageLimitBar({
  accountLabel,
  meter,
  provider,
  usedPercent,
}: {
  readonly accountLabel: string;
  readonly meter: UsageLimitMeter;
  readonly provider: UsageProviderKind | null;
  readonly usedPercent: number;
}) {
  const { pace } = meter;
  return (
    <div
      role="meter"
      aria-label={`${accountLabel} ${meter.label} ${usedPercent}% used${usagePaceLabel(pace?.detail)}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={usedPercent}
      className="relative h-1.5 w-full"
    >
      <div
        className="h-full w-full overflow-hidden rounded-full bg-muted"
        style={usagePaceCutoutStyle(pace?.elapsedPercent)}
      >
        <div
          className="h-full rounded-full transition-[width]"
          style={{
            width: `${Math.max(0, Math.min(100, usedPercent))}%`,
            backgroundColor:
              usageMeterColor(usedPercent, meter.warning) ??
              (provider ? USAGE_PROVIDER_COLORS[provider] : "var(--foreground)"),
          }}
        />
      </div>
      {pace ? (
        <UsagePaceMark
          elapsedPercent={pace.elapsedPercent}
          usedPercent={usedPercent}
          detail={pace.detail}
        />
      ) : null}
    </div>
  );
}

/** What the page is counting, for the tabs that list rather than chart. */
export function UsageMetricPicker({
  metric,
  onMetricChange,
}: {
  readonly metric: UsageMetric;
  readonly onMetricChange: (metric: UsageMetric) => void;
}) {
  return (
    <SegmentedControl
      size="sm"
      aria-label="Count by"
      value={metric}
      onValueChange={onMetricChange}
      data-testid="usage-metric"
    >
      {USAGE_METRICS.map((option) => (
        <SegmentedControlItem key={option} value={option}>
          {USAGE_METRIC_LABELS[option]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** A quiet line under a section: what a figure leaves out, or what it means. */
export function UsageNote({
  children,
  className,
  testId,
}: {
  readonly children: ReactNode;
  readonly className?: string;
  readonly testId?: string;
}) {
  return (
    <p className={cn("text-xs text-muted-foreground", className)} data-testid={testId}>
      {children}
    </p>
  );
}

/** Up to four figures side by side, two by two on a phone. */
export function UsageStatGrid({
  className,
  stats,
  testId,
}: {
  readonly className?: string;
  readonly stats: readonly UsageStat[];
  readonly testId?: string;
}) {
  return (
    <dl
      className={cn("grid grid-cols-2 gap-x-6 gap-y-4 @3xl:grid-cols-4", className)}
      data-testid={testId}
    >
      {stats.map((stat) => (
        <div key={stat.label} className="flex min-w-0 flex-col">
          <dt className="truncate text-xs text-muted-foreground select-none">{stat.label}</dt>
          <dd className="truncate text-lg leading-snug font-semibold tracking-tight">
            {stat.value}
          </dd>
          {stat.context ? (
            <dd className="text-xs wrap-anywhere text-muted-foreground">{stat.context}</dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

/** The rows to draw of a long list, with the button that shows the rest. */
export function useShortList<Row>(
  rows: readonly Row[],
  limit: number,
  plural: string,
): { readonly shown: readonly Row[]; readonly toggle: ReactNode } {
  const [showAll, setShowAll] = useState(false);
  return {
    shown: showAll ? rows : rows.slice(0, limit),
    toggle:
      rows.length <= limit ? null : (
        <button
          type="button"
          className="mt-2 cursor-pointer rounded px-3 py-1 text-xs text-muted-foreground transition-colors select-none hover:text-foreground focus-ring"
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? "Show fewer" : `Show all ${rows.length} ${plural}`}
        </button>
      ),
  };
}

/** The arrow at the start of a row that opens, turned down while it is open. */
export function UsageRowChevron({ open }: { readonly open: boolean }) {
  return (
    <ChevronRightIcon
      aria-hidden
      className={cn(
        "size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}
