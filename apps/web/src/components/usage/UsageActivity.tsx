import { useMemo, useState } from "react";

import { cn } from "~/lib/utils";

import { UsageYearSection } from "./UsageCalendar";
import { UsageChart } from "./UsageChart";
import {
  USAGE_NUMBER_CLASS,
  UsageNote,
  UsageRowChevron,
  UsageStatGrid,
  UsageSwatch,
  useShortList,
} from "./usageParts";
import type { UsageYearHistory } from "./usageYear.logic";
import {
  buildUsageBarChart,
  buildUsageStats,
  formatUsageMetric,
  USAGE_CHART_GROUPS,
  USAGE_METRIC_LABELS,
  USAGE_METRICS,
  usageChartGroupSupportsMetric,
  usageListTitle,
  usageMetricValue,
  type UsageChartColumn,
  type UsageChartGroup,
  type UsageMetric,
  type UsageProjects,
  type UsageWindowView,
} from "./usageView.logic";

/** Enough rows to see a week and a half or half a day; the rest are one click away. */
const PERIOD_ROW_LIMIT = 10;

/** When the work happened: the window as a chart and a list, and the year around it. */
export function UsageActivity({
  computerLabel,
  histories,
  metric,
  modelSlots,
  onMetricChange,
  projects,
  projectsMissingNote,
  view,
}: {
  /** The computer the past year is read from, when there are others it could be. */
  readonly computerLabel: string | null;
  readonly histories: readonly UsageYearHistory[];
  readonly metric: UsageMetric;
  readonly modelSlots: ReadonlyMap<string, number>;
  readonly onMetricChange: (metric: UsageMetric) => void;
  /** Null when no computer can split its usage by project. */
  readonly projects: UsageProjects | null;
  /** Names the computers a split by project leaves out. */
  readonly projectsMissingNote: string | null;
  readonly view: UsageWindowView;
}) {
  const [chosenGroup, setGroup] = useState<UsageChartGroup>("models");
  // Cost has no split by token type; the choice comes back with the tokens.
  // Projects can go too, when the one computer that reports them does.
  const isDrawable =
    usageChartGroupSupportsMetric(chosenGroup, metric) &&
    (chosenGroup !== "projects" || projects !== null);
  const group = isDrawable ? chosenGroup : "models";
  const chart = useMemo(
    () => buildUsageBarChart({ view, group, metric, modelSlots, projects }),
    [group, metric, modelSlots, projects, view],
  );
  const stats = useMemo(() => buildUsageStats(view, metric), [metric, view]);

  return (
    <div className="flex flex-col gap-10">
      <section>
        <div
          role="group"
          aria-label="Count by"
          className="flex justify-between gap-4 border-b border-border sm:justify-start sm:gap-8"
          data-testid="usage-metric"
        >
          {USAGE_METRICS.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={option === metric}
              className={cn(
                "-mb-px flex cursor-pointer flex-col items-start border-b-2 px-0.5 pb-2.5 transition-colors select-none focus-ring",
                option === metric
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              onClick={() => onMetricChange(option)}
            >
              <span className="text-xl leading-tight font-semibold tracking-tight sm:text-[26px]">
                {formatUsageMetric(usageMetricValue(view.breakdown, option), option)}
              </span>
              <span className="text-xs text-muted-foreground">
                {USAGE_METRIC_LABELS[option]}
                {option === "cost" ? "*" : null}
              </span>
            </button>
          ))}
        </div>
        <div className="mt-4">
          <UsageChart
            chart={chart}
            group={group}
            groups={USAGE_CHART_GROUPS.filter(
              (option) => option !== "projects" || projects !== null,
            ).map((option) => ({
              group: option,
              disabled: !usageChartGroupSupportsMetric(option, metric),
            }))}
            onGroupChange={setGroup}
          />
          {group === "projects" && projectsMissingNote ? (
            <UsageNote className="mt-3">{projectsMissingNote}</UsageNote>
          ) : null}
        </div>
        <UsageStatGrid className="mt-6" stats={stats} testId="usage-stats-band" />
      </section>
      <UsageYearSection computerLabel={computerLabel} histories={histories} />
      <UsagePeriods columns={chart.columns} view={view} />
    </div>
  );
}

/** The chart's bars as a list, newest first, each one opening to who was in it. */
function UsagePeriods({
  columns,
  view,
}: {
  readonly columns: readonly UsageChartColumn[];
  readonly view: UsageWindowView;
}) {
  const rows = columns.filter((column) => column.value > 0).toReversed();
  const peak = Math.max(0, ...rows.map((row) => row.value));
  const title = usageListTitle(view.unit);
  const { shown, toggle } = useShortList(rows, PERIOD_ROW_LIMIT, title.toLowerCase());
  if (rows.length === 0) return null;
  return (
    <section>
      <h2 className="text-sm font-medium">{title}</h2>
      <div className="surface-group mt-2.5 divide-y divide-group-divider overflow-hidden">
        {shown.map((row) => (
          <UsagePeriodRow key={row.key} column={row} widthPercent={(row.value / peak) * 100} />
        ))}
      </div>
      {toggle}
    </section>
  );
}

function UsagePeriodRow({
  column,
  widthPercent,
}: {
  readonly column: UsageChartColumn;
  readonly widthPercent: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="usage-period-row">
      <button
        type="button"
        aria-expanded={open}
        className="grid w-full cursor-pointer grid-cols-[6.5rem_minmax(0,1fr)_3.75rem] items-center gap-3 px-3 py-2 text-left text-[13px] transition-colors select-none hover:bg-accent/60 focus-ring ring-inset sm:grid-cols-[7.5rem_minmax(0,1fr)_4.5rem]"
        onClick={() => setOpen(!open)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <UsageRowChevron open={open} />
          <span className="truncate">{column.listLabel}</span>
        </span>
        <span aria-hidden className="flex h-2 min-w-0">
          <span className="flex h-full gap-0.5" style={{ width: `${widthPercent}%` }}>
            {column.segments.map((segment) => (
              <span
                key={segment.key}
                className="h-full basis-0 first:rounded-l-[2px] last:rounded-r-[2px]"
                style={{ flexGrow: segment.percent, backgroundColor: segment.color }}
              />
            ))}
          </span>
        </span>
        <span className={cn(USAGE_NUMBER_CLASS, "text-right text-xs")}>{column.totalLabel}</span>
      </button>
      {open ? (
        <ul className="flex flex-col gap-1.5 px-3 pt-1 pb-3 pl-8 text-xs">
          {column.entries.map((entry) => (
            <li key={entry.key} className="flex min-w-0 items-center gap-2">
              <UsageSwatch color={entry.color} />
              <span className="min-w-0 flex-1 truncate">{entry.label}</span>
              <span className={cn(USAGE_NUMBER_CLASS, "shrink-0")}>{entry.valueLabel}</span>
              <span
                className={cn(USAGE_NUMBER_CLASS, "w-10 shrink-0 text-right text-muted-foreground")}
              >
                {entry.shareLabel}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
