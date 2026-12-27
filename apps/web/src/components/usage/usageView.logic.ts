import {
  USAGE_MAX_WINDOW_DAYS,
  USAGE_WINDOW_DAY_OPTIONS,
  type UsageProviderKind,
  type UsageSource,
  type UsageWindowDays,
} from "@threadlines/contracts";
import {
  enumerateDays,
  formatDayShort,
  formatPercent,
  formatTokensCompact,
  formatUsd,
  usageDayFormatter,
  windowStartDay,
} from "@threadlines/shared/usageFormat";
import {
  NO_PROJECT_KEY,
  sumProjectPeriods,
  sumUsagePeriods,
  type CostQuality,
  type DailyTotals,
  type HourlyTotals,
  type MergedProjectUsage,
  type MergedUsage,
  type ModelTotals,
  type PeriodTotals,
  type UsageBreakdown,
  type UsageTally,
} from "@threadlines/shared/usageMerge";

import type { UsageAcrossEnvironments, UsageEnvironmentReport } from "~/lib/usageReactQuery";

/** Product names, as the providers write them. */
export const USAGE_PROVIDER_LABELS: Record<UsageProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok",
  pi: "Pi",
  muse: "Muse Code",
  opencode: "OpenCode",
  fx: "fx",
  antigravity: "Antigravity",
};

/**
 * The brand hues, defined in `index.css` for both themes, where the reasons
 * for each are. Every provider has one: a new provider needs its hue checked
 * against all of these before it joins.
 *
 * Held as CSS variables rather than utility classes because the page paints
 * them into inline styles for bars and meters.
 */
export const USAGE_PROVIDER_COLORS: Record<UsageProviderKind, string> = {
  claude: "var(--provider-claude)",
  codex: "var(--provider-codex)",
  grok: "var(--provider-grok)",
  pi: "var(--provider-pi)",
  muse: "var(--provider-muse)",
  opencode: "var(--provider-opencode)",
  fx: "var(--provider-fx)",
  antigravity: "var(--provider-antigravity)",
};

/** Reading order for legends and rows: the same order every time. */
export const USAGE_PROVIDER_READING_ORDER: readonly UsageProviderKind[] = [
  "claude",
  "codex",
  "grok",
  "pi",
  "muse",
  "opencode",
  "fx",
  "antigravity",
];

/**
 * The series colors from `index.css`, for models and projects, in stacking
 * order. The order is what the color-vision check validated, so bars stack in
 * slot order.
 */
const USAGE_SERIES_COLORS = [
  "var(--usage-model-1)",
  "var(--usage-model-2)",
  "var(--usage-model-3)",
  "var(--usage-model-4)",
  "var(--usage-model-5)",
  "var(--usage-model-6)",
] as const;

const USAGE_OTHER_COLOR = "var(--usage-model-other)";

/** Series key for what is past the palette, folded into one gray band. */
const OTHER_SERIES_KEY = "other";

/**
 * Which palette slot each model owns.
 *
 * Assigned from the whole scan rather than the selected window, so switching
 * between 7, 30 and 90 days never repaints a model: color follows the model,
 * not its rank in the window. The leading Claude model takes slot 1, the
 * terracotta family; the rest fill the slots in token order.
 */
export function assignUsageModelSlots(models: readonly ModelTotals[]): ReadonlyMap<string, number> {
  const ranked = [...models].sort((a, b) => b.totalTokens - a.totalTokens);
  const slots = new Map<string, number>();
  const claudeLead = ranked.find((model) => model.provider === "claude");
  if (claudeLead) slots.set(claudeLead.key, 0);
  let next = claudeLead ? 1 : 0;
  for (const model of ranked) {
    if (next >= USAGE_SERIES_COLORS.length) break;
    if (slots.has(model.key)) continue;
    slots.set(model.key, next);
    next += 1;
  }
  return slots;
}

function usageSeriesColor(slots: ReadonlyMap<string, number>, key: string): string {
  const slot = slots.get(key);
  return slot === undefined ? USAGE_OTHER_COLOR : (USAGE_SERIES_COLORS[slot] ?? "");
}

/** Placeholder models (`<synthetic>` among them) carry neither tokens nor cost. */
export function visibleUsageModels(breakdown: UsageBreakdown): readonly ModelTotals[] {
  return breakdown.models.filter((model) => model.totalTokens > 0 || model.costUsd > 0);
}

/* -------------------------------------------------------------------------- */
/* Measures and token kinds                                                   */
/* -------------------------------------------------------------------------- */

/**
 * What the page counts. "new" leaves out cache reads: the agent re-reading its
 * own context each turn, which usually dwarfs everything else.
 */
export type UsageMetric = "tokens" | "new" | "cost";

export const USAGE_METRICS: readonly UsageMetric[] = ["tokens", "new", "cost"];

export const USAGE_METRIC_LABELS: Record<UsageMetric, string> = {
  tokens: "All tokens",
  new: "New tokens",
  cost: "API cost",
};

export function usageMetricValue(tally: UsageTally | undefined, metric: UsageMetric): number {
  if (!tally) return 0;
  if (metric === "cost") return tally.costUsd;
  return metric === "new" ? tally.totalTokens - tally.cachedInputTokens : tally.totalTokens;
}

const WHOLE_DOLLARS = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

/** Cents stop saying anything once a figure is in the hundreds. */
export function formatUsageCost(value: number): string {
  return value >= 100 ? WHOLE_DOLLARS.format(value) : formatUsd(value);
}

export function formatUsageMetric(value: number, metric: UsageMetric): string {
  return metric === "cost" ? formatUsageCost(value) : formatTokensCompact(value);
}

/** One decimal under ten percent, where whole numbers would blur small shares together. */
export function formatUsageShare(share: number): string {
  return formatPercent(share, share > 0 && share < 0.1 ? 1 : 0);
}

export const USAGE_COST_FOOTNOTE = "* At API list prices, not what you paid.";

export type UsageTokenKind = "output" | "fresh" | "writes" | "reads";

interface UsageTokenKindSpec {
  readonly kind: UsageTokenKind;
  /** Ink density, heaviest for the tokens that cost the most per token. */
  readonly color: string;
  readonly read: (tally: UsageTally) => number;
}

/** Stacking order, bottom first: the scarce, expensive kinds sit on the baseline. */
const USAGE_TOKEN_KINDS: readonly UsageTokenKindSpec[] = [
  {
    kind: "output",
    color: "color-mix(in srgb, var(--foreground) 88%, transparent)",
    read: (tally) => tally.outputTokens,
  },
  {
    kind: "fresh",
    color: "color-mix(in srgb, var(--foreground) 62%, transparent)",
    read: (tally) => tally.uncachedInputTokens,
  },
  {
    kind: "writes",
    color: "color-mix(in srgb, var(--foreground) 40%, transparent)",
    read: (tally) => tally.cacheCreationTokens,
  },
  {
    kind: "reads",
    color: "color-mix(in srgb, var(--foreground) 20%, transparent)",
    read: (tally) => tally.cachedInputTokens,
  },
];

export const USAGE_TOKEN_KIND_LABELS: Record<UsageTokenKind, string> = {
  output: "Output",
  fresh: "Fresh input",
  writes: "Cache writes",
  reads: "Cache reads",
};

/* -------------------------------------------------------------------------- */
/* Windows and periods                                                        */
/* -------------------------------------------------------------------------- */

/** The windows the page offers: the last 24 hours, then the day windows. */
export type UsagePageWindow = "24h" | UsageWindowDays;

export const USAGE_PAGE_WINDOWS: readonly UsagePageWindow[] = ["24h", ...USAGE_WINDOW_DAY_OPTIONS];

export function formatUsagePageWindow(window: UsagePageWindow): string {
  return window === "24h" ? "24h" : `${window}d`;
}

export type UsagePeriodUnit = "day" | "hour";

/** How many hours the 24h window shows; the same number before it is the comparison. */
const USAGE_WINDOW_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;

/** Start of the hour holding `timestampMs`, the same boundaries the server buckets on. */
function hourStartOf(timestampMs: number): number {
  return Math.floor(timestampMs / HOUR_MS) * HOUR_MS;
}

/** The words a unit brings to every label on the page. */
const USAGE_UNIT_WORDS = {
  day: {
    one: "day",
    plural: "days",
    listTitle: "Days",
    current: "Today",
    currentSoFar: "today so far",
    yourAverage: "your daily average",
  },
  hour: {
    one: "hour",
    plural: "hours",
    listTitle: "Hours",
    current: "This hour",
    currentSoFar: "this hour so far",
    yourAverage: "your hourly average",
  },
} as const satisfies Record<UsagePeriodUnit, Record<string, string>>;

export function usageListTitle(unit: UsagePeriodUnit): string {
  return USAGE_UNIT_WORDS[unit].listTitle;
}

/** "Last 24 hours" or "Last 30 days", for the panel that shows the window. */
export function usageWindowTitle(window: UsagePageWindow): string {
  return window === "24h" ? "Last 24 hours" : `Last ${window} days`;
}

/** One day or one hour of the window, present whether or not it had usage. */
export interface UsagePeriod {
  readonly key: string;
  /** "Wed Sep 23" or "Wed 2 PM". */
  readonly label: string;
  /** For the chart's axis: "Sep 23" or "2 PM". */
  readonly tickLabel: string;
  /** Today, or this hour: still filling up. */
  readonly isCurrent: boolean;
  /** From before the days that are read, so its usage isn't known rather than none. */
  readonly isUnread: boolean;
  readonly totals: PeriodTotals | null;
}

/**
 * Everything the page draws for the selected window, in one shape whether the
 * window counts days or hours: every period in order, the window added up,
 * and the same stretch right before it for comparison.
 */
export interface UsageWindowView {
  readonly unit: UsagePeriodUnit;
  /** Oldest first, one per calendar day or hour, idle ones included. */
  readonly periods: readonly UsagePeriod[];
  readonly breakdown: UsageBreakdown;
  /** The first day the figures cover, when the window starts before it; else null. */
  readonly readSinceDay: string | null;
  readonly rangeLabel: string;
  readonly previous:
    | { readonly totals: UsageTally; readonly rangeLabel: string }
    | { readonly unavailable: string };
  /** What reading from cache saved at API prices. Hours don't record it. */
  readonly cacheSavingsUsd: number | null;
  /** The part of the responses that had no known price. Hours don't record it. */
  readonly unpricedShare: number | null;
}

/** How far back a scan got, which is less than its window while older days are being read. */
type UsageScanReach = Pick<UsageAcrossEnvironments, "comparableSinceDay" | "readSinceDay">;

const OLDER_DAYS_UNREAD = "Older days haven't been read";

/** A day window, narrowed from the scan by {@link deriveUsageWindow}. */
export function buildDayWindowView(input: {
  /** The window's merge. */
  readonly merged: MergedUsage;
  /** The whole scan's days, which reach back before the window. */
  readonly scanDaily: readonly DailyTotals[];
  readonly scanSinceDay: string;
  readonly reach: UsageScanReach;
  readonly sinceDay: string;
  readonly untilDay: string;
}): UsageWindowView {
  const byDay = new Map(input.merged.daily.map((entry) => [entry.day, entry]));
  const days = enumerateDays(input.sinceDay, input.untilDay);
  const previousUntil = windowStartDay(input.sinceDay, 2);
  const previousSince = windowStartDay(previousUntil, days.length);
  const previous = sumUsagePeriods(
    input.scanDaily.filter((entry) => entry.day >= previousSince && entry.day <= previousUntil),
  );

  return {
    unit: "day",
    periods: days.map((day) => ({
      key: day,
      label: formatDayWithWeekday(day),
      tickLabel: formatDayShort(day),
      isCurrent: day === input.untilDay,
      isUnread: day < input.reach.readSinceDay,
      totals: byDay.get(day) ?? null,
    })),
    breakdown: input.merged,
    readSinceDay: input.sinceDay < input.reach.readSinceDay ? input.reach.readSinceDay : null,
    rangeLabel: formatUsageDateRange(input.sinceDay, input.untilDay),
    // The scan reaches back USAGE_MAX_WINDOW_DAYS, so the longest window has
    // nothing to compare against and says so rather than using a partial one.
    previous:
      previousSince < input.scanSinceDay
        ? { unavailable: `Activity scans go back ${USAGE_MAX_WINDOW_DAYS} days` }
        : previousSince < input.reach.comparableSinceDay
          ? { unavailable: OLDER_DAYS_UNREAD }
          : previous.records === 0
            ? { unavailable: `No activity in the ${days.length} days before` }
            : {
                totals: previous,
                rangeLabel: formatUsageDateRange(previousSince, previousUntil),
              },
    cacheSavingsUsd: input.merged.costQuality.cacheSavingsUsd,
    unpricedShare: input.merged.costQuality.unpricedShare,
  };
}

/**
 * Hour labels in the viewer's zone. Buckets start on absolute hours, which a
 * half-hour zone (India, Newfoundland, central Australia) sees at :30 past, so
 * minutes show whenever the local start is not on the hour.
 */
function hourFormatter(options: Intl.DateTimeFormatOptions): (hourStartMs: number) => string {
  const onTheHour = new Intl.DateTimeFormat("en-US", { ...options, hour: "numeric" });
  const offTheHour = new Intl.DateTimeFormat("en-US", {
    ...options,
    hour: "numeric",
    minute: "2-digit",
  });
  return (hourStartMs) =>
    (new Date(hourStartMs).getMinutes() === 0 ? onTheHour : offTheHour).format(hourStartMs);
}

const formatHourTick = hourFormatter({});
const formatHourLabel = hourFormatter({ weekday: "short" });
const formatHourRangeStart = hourFormatter({ month: "short", day: "numeric" });

/**
 * The last 24 hours, ending with the hour that holds `anchorMs`. Labels are in
 * the viewer's own time zone; the hours themselves are absolute, so every
 * computer's usage lines up whatever its zone.
 */
export function buildHourWindowView(input: {
  readonly hourly: readonly HourlyTotals[];
  /** When the scan was read. The window ends on that hour, not on "now". */
  readonly anchorMs: number;
  readonly reach: UsageScanReach;
  /** The zone the scan's days are in. */
  readonly timeZone: string;
}): UsageWindowView {
  const lastHour = hourStartOf(input.anchorMs);
  const firstHour = lastHour - (USAGE_WINDOW_HOURS - 1) * HOUR_MS;
  const previousFirstHour = firstHour - USAGE_WINDOW_HOURS * HOUR_MS;
  const dayOf = usageDayFormatter(input.timeZone);
  const byHour = new Map(input.hourly.map((entry) => [entry.hourStartMs, entry]));
  const hours = Array.from({ length: USAGE_WINDOW_HOURS }, (_unused, index) => {
    return firstHour + index * HOUR_MS;
  });
  const inWindow = hours.flatMap((hour) => {
    const entry = byHour.get(hour);
    return entry ? [entry] : [];
  });
  const previous = sumUsagePeriods(
    input.hourly.filter(
      (entry) => entry.hourStartMs < firstHour && entry.hourStartMs >= previousFirstHour,
    ),
  );

  return {
    unit: "hour",
    periods: hours.map((hour) => ({
      key: String(hour),
      label: formatHourLabel(hour),
      tickLabel: formatHourTick(hour),
      isCurrent: hour === lastHour,
      isUnread: dayOf(hour) < input.reach.readSinceDay,
      totals: byHour.get(hour) ?? null,
    })),
    breakdown: sumUsagePeriods(inWindow),
    readSinceDay: dayOf(firstHour) < input.reach.readSinceDay ? input.reach.readSinceDay : null,
    rangeLabel: `${formatHourRangeStart(firstHour)} to now`,
    previous:
      dayOf(previousFirstHour) < input.reach.comparableSinceDay
        ? { unavailable: OLDER_DAYS_UNREAD }
        : previous.records === 0
          ? { unavailable: `No activity in the ${USAGE_WINDOW_HOURS} hours before` }
          : { totals: previous, rangeLabel: `the ${USAGE_WINDOW_HOURS} hours before` },
    cacheSavingsUsd: null,
    unpricedShare: null,
  };
}

/** "Since Dec 21" for a window whose first days aren't read, or null when they all are. */
export function formatReadSince(view: UsageWindowView): string | null {
  return view.readSinceDay === null ? null : `Since ${formatDayShort(view.readSinceDay)}`;
}

/** The end of "No models used …", which can only speak for the days that are read. */
export function formatEmptyRange(view: UsageWindowView): string {
  return view.readSinceDay === null
    ? "in this time range"
    : `since ${formatDayShort(view.readSinceDay)}`;
}

/** Says what the figures leave out while older days of the window are still being read. */
export function formatStillReadingNote(
  view: UsageWindowView,
  { isReading }: Pick<UsageAcrossEnvironments, "isReading">,
): string | null {
  return isReading && view.readSinceDay !== null
    ? `Still reading the days before ${formatDayShort(view.readSinceDay)}.`
    : null;
}

/**
 * One line naming the computers whose server predates hourly usage, for the
 * 24h window only: their days count, but their hours would silently read as
 * zero without it.
 */
export function formatHourlyMissingNote(labels: readonly string[]): string | null {
  if (labels.length === 0) return null;
  const one = labels.length === 1;
  return `${formatNames(labels)} ${one ? "runs" : "run"} an older version of Threadlines, so ${
    one ? "its" : "their"
  } 24h usage isn't counted here.`;
}

/* -------------------------------------------------------------------------- */
/* Projects                                                                   */
/* -------------------------------------------------------------------------- */

export const USAGE_PROJECTS_UNAVAILABLE =
  "No computer reported usage by project. Update Threadlines if it's out of date.";

/** The split by project, with each project named and given its color. */
export interface UsageProjects {
  readonly merged: MergedProjectUsage;
  readonly labels: ReadonlyMap<string, string>;
  readonly slots: ReadonlyMap<string, number>;
}

const USAGE_NO_PROJECT_LABEL = "Other folders";

function usageProjectLabel(projects: UsageProjects, key: string): string {
  return key === NO_PROJECT_KEY ? USAGE_NO_PROJECT_LABEL : (projects.labels.get(key) ?? key);
}

/**
 * Which color each project owns, by its rank over the whole scan: like the
 * models, a project keeps its color when the window changes.
 */
export function assignUsageProjectSlots(merged: MergedProjectUsage): ReadonlyMap<string, number> {
  return new Map(
    sumProjectPeriods(merged, merged.byPeriod.keys())
      .filter((project) => project.key !== NO_PROJECT_KEY)
      .slice(0, USAGE_SERIES_COLORS.length)
      .map((project, slot) => [project.key, slot]),
  );
}

/* -------------------------------------------------------------------------- */
/* Chart                                                                      */
/* -------------------------------------------------------------------------- */

export type UsageChartGroup = "models" | "projects" | "providers" | "kinds";

export const USAGE_CHART_GROUPS: readonly UsageChartGroup[] = [
  "models",
  "projects",
  "providers",
  "kinds",
];

export const USAGE_CHART_GROUP_LABELS: Record<UsageChartGroup, string> = {
  models: "Models",
  projects: "Projects",
  providers: "Agents",
  kinds: "Token types",
};

/**
 * Whether a split can be drawn in a measure. Usage carries one cost figure for
 * all its tokens, so cost cannot be divided by token type.
 */
export function usageChartGroupSupportsMetric(
  group: UsageChartGroup,
  metric: UsageMetric,
): boolean {
  return !(group === "kinds" && metric === "cost");
}

interface UsageChartSeriesSpec extends UsageChartSeries {
  readonly value: (period: UsagePeriod) => number;
}

export interface UsageChartSeries {
  readonly key: string;
  readonly label: string;
  readonly color: string;
}

export interface UsageChartGridline {
  readonly value: number;
  readonly label: string;
  /** Distance from the top of the plot, as a percentage. */
  readonly topPercent: number;
}

export interface UsageChartSegment {
  readonly key: string;
  readonly color: string;
  /** Share of the column's own height, or of its row in the list. */
  readonly percent: number;
}

export interface UsageChartEntry {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly valueLabel: string;
  readonly shareLabel: string;
}

/** One day or hour: its bar, and everything the hover card says about it. */
export interface UsageChartColumn {
  readonly key: string;
  /** For the hover card, with "today so far" or "this hour so far" when current. */
  readonly label: string;
  /** For the list under the chart: "Today" or "This hour" when current. */
  readonly listLabel: string;
  readonly isUnread: boolean;
  readonly value: number;
  /** Bar height as a share of the plot. */
  readonly heightPercent: number;
  /** Bottom first, in series order, zeros dropped. */
  readonly segments: readonly UsageChartSegment[];
  /** Largest first, so the card reads as "who carried the day". */
  readonly entries: readonly UsageChartEntry[];
  readonly totalLabel: string;
  /** Against the average active period in the window, or `null` when idle. */
  readonly comparisonLabel: string | null;
}

export interface UsageBarChart {
  /** Legend order, which is also stacking order from the baseline up. */
  readonly series: readonly UsageChartSeries[];
  readonly gridlines: readonly UsageChartGridline[];
  /** Window start, midpoint and end. Three ticks, whatever the window length. */
  readonly axisLabels: readonly string[];
  readonly columns: readonly UsageChartColumn[];
  readonly isEmpty: boolean;
}

const GRIDLINE_COUNT = 4;

/**
 * One series per item that owns a color, in color order, and one gray series
 * for the rest.
 */
function coloredSeries(input: {
  readonly items: readonly { readonly key: string; readonly label: string }[];
  readonly slots: ReadonlyMap<string, number>;
  readonly value: (period: UsagePeriod, key: string) => number;
  readonly foldLabel: (folded: readonly { readonly key: string }[]) => string;
}): readonly UsageChartSeriesSpec[] {
  const slotOf = (key: string) => input.slots.get(key) ?? USAGE_SERIES_COLORS.length;
  const folded = input.items.filter((item) => !input.slots.has(item.key));
  return [
    ...input.items
      .filter((item) => input.slots.has(item.key))
      .toSorted((a, b) => slotOf(a.key) - slotOf(b.key))
      .map((item) => ({
        key: item.key,
        label: item.label,
        color: usageSeriesColor(input.slots, item.key),
        value: (period: UsagePeriod) => input.value(period, item.key),
      })),
    ...(folded.length === 0
      ? []
      : [
          {
            key: OTHER_SERIES_KEY,
            label: input.foldLabel(folded),
            color: USAGE_OTHER_COLOR,
            value: (period: UsagePeriod) =>
              folded.reduce((sum, item) => sum + input.value(period, item.key), 0),
          },
        ]),
  ];
}

function formatMore(count: number, one: string): string {
  return count === 1 ? `1 more ${one}` : `${count} more ${one}s`;
}

function chartSeriesSpecs(input: {
  readonly view: UsageWindowView;
  readonly group: UsageChartGroup;
  readonly metric: UsageMetric;
  readonly modelSlots: ReadonlyMap<string, number>;
  readonly projects: UsageProjects | null;
}): readonly UsageChartSeriesSpec[] {
  const { metric, projects } = input;
  const { breakdown, periods } = input.view;
  switch (input.group) {
    case "providers": {
      const present = new Set(breakdown.providers.map((entry) => entry.provider));
      return USAGE_PROVIDER_READING_ORDER.filter((provider) => present.has(provider)).map(
        (provider) => ({
          key: provider,
          label: USAGE_PROVIDER_LABELS[provider],
          color: USAGE_PROVIDER_COLORS[provider],
          value: ({ totals }) => usageMetricValue(totals?.byProvider.get(provider), metric),
        }),
      );
    }
    case "kinds":
      return USAGE_TOKEN_KINDS.filter((spec) => metric !== "new" || spec.kind !== "reads").map(
        (spec) => ({
          key: spec.kind,
          label: USAGE_TOKEN_KIND_LABELS[spec.kind],
          color: spec.color,
          value: ({ totals }) => (totals ? spec.read(totals) : 0),
        }),
      );
    case "projects": {
      if (projects === null) return [];
      const keys = sumProjectPeriods(
        projects.merged,
        periods.map((period) => period.key),
      ).map(({ key }) => ({ key, label: usageProjectLabel(projects, key) }));
      return coloredSeries({
        items: keys,
        slots: projects.slots,
        value: (period, key) =>
          usageMetricValue(projects.merged.byPeriod.get(period.key)?.get(key), metric),
        foldLabel: (folded) => {
          const named = folded.filter((item) => item.key !== NO_PROJECT_KEY).length;
          if (named === 0) return USAGE_NO_PROJECT_LABEL;
          return named === folded.length ? formatMore(named, "project") : "Everything else";
        },
      });
    }
    case "models":
      return coloredSeries({
        items: visibleUsageModels(breakdown).map(({ key, model }) => ({ key, label: model })),
        slots: input.modelSlots,
        value: ({ totals }, key) => usageMetricValue(totals?.byModel.get(key), metric),
        foldLabel: (folded) => formatMore(folded.length, "model"),
      });
  }
}

/**
 * One stacked bar per day or hour of the window, idle ones included: a gap is
 * information, and dropping it would compress the axis into a lie about when
 * the work happened.
 */
export function buildUsageBarChart(input: {
  readonly view: UsageWindowView;
  readonly group: UsageChartGroup;
  readonly metric: UsageMetric;
  readonly modelSlots: ReadonlyMap<string, number>;
  readonly projects: UsageProjects | null;
}): UsageBarChart {
  const { view, metric } = input;
  const words = USAGE_UNIT_WORDS[view.unit];
  const specs = chartSeriesSpecs(input);

  const valuesByPeriod = view.periods.map((period) =>
    specs.map((spec) => Math.max(0, spec.value(period))),
  );
  const totals = valuesByPeriod.map((values) => values.reduce((sum, value) => sum + value, 0));
  const activeTotals = totals.filter((total) => total > 0);
  const average =
    activeTotals.length === 0
      ? 0
      : activeTotals.reduce((sum, total) => sum + total, 0) / activeTotals.length;
  const axisMax = niceAxisMax(Math.max(0, ...totals));

  return {
    // A series that is zero across the whole window earns no legend entry.
    series: specs
      .filter((_spec, index) => valuesByPeriod.some((values) => (values[index] ?? 0) > 0))
      .map(({ key, label, color }) => ({ key, label, color })),
    gridlines: axisMax === 0 ? [] : buildGridlines(axisMax, metric),
    // The window always ends now, and "Today" or "Now" orients a reader faster
    // than a date or hour they would have to check against a clock.
    axisLabels: axisTicks(view.periods).map((period, index, ticks) =>
      index === ticks.length - 1 ? (view.unit === "day" ? "Today" : "Now") : period.tickLabel,
    ),
    columns: view.periods.map((period, periodIndex) => {
      const total = totals[periodIndex] ?? 0;
      const active = specs
        .map((spec, index) => ({ spec, value: valuesByPeriod[periodIndex]?.[index] ?? 0 }))
        .filter((entry) => entry.value > 0);
      return {
        key: period.key,
        label: period.isCurrent ? `${period.label}, ${words.currentSoFar}` : period.label,
        listLabel: period.isCurrent ? words.current : period.label,
        isUnread: period.isUnread,
        value: total,
        heightPercent: axisMax === 0 ? 0 : (total / axisMax) * 100,
        segments: active.map(({ spec, value }) => ({
          key: spec.key,
          color: spec.color,
          percent: (value / total) * 100,
        })),
        entries: active
          .toSorted((a, b) => b.value - a.value)
          .map(({ spec, value }) => ({
            key: spec.key,
            label: spec.label,
            color: spec.color,
            valueLabel: formatUsageMetric(value, metric),
            shareLabel: formatPercent(value / total, 0),
          })),
        totalLabel: formatUsageMetric(total, metric),
        comparisonLabel:
          total > 0 && average > 0
            ? formatAgainstAverage(total / average, words.yourAverage)
            : null,
      };
    }),
    isEmpty: activeTotals.length === 0 && view.readSinceDay === null,
  };
}

function formatAgainstAverage(ratio: number, yourAverage: string): string {
  return ratio >= 1
    ? `${ratio.toFixed(1)}x ${yourAverage}`
    : `${formatPercent(ratio, 0)} of ${yourAverage}`;
}

/** Start, middle and end, de-duplicated for windows too short to have three. */
function axisTicks(periods: readonly UsagePeriod[]): readonly UsagePeriod[] {
  if (periods.length === 0) return [];
  const ticks = [
    periods[0],
    periods[Math.floor((periods.length - 1) / 2)],
    periods[periods.length - 1],
  ];
  return [...new Set(ticks.filter((period): period is UsagePeriod => period !== undefined))];
}

function buildGridlines(axisMax: number, metric: UsageMetric): readonly UsageChartGridline[] {
  return Array.from({ length: GRIDLINE_COUNT }, (_unused, index) => {
    const fraction = (GRIDLINE_COUNT - index) / GRIDLINE_COUNT;
    const value = axisMax * fraction;
    return {
      value,
      label: formatUsageMetric(value, metric),
      topPercent: (1 - fraction) * 100,
    };
  });
}

const AXIS_STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] as const;

/**
 * The smallest round ceiling above the peak that also divides evenly into
 * {@link GRIDLINE_COUNT} bands, so every gridline label is a number a reader can
 * hold in their head.
 */
function niceAxisMax(peak: number): number {
  if (!(peak > 0)) return 0;
  const band = peak / GRIDLINE_COUNT;
  const magnitude = 10 ** Math.floor(Math.log10(band));
  const normalized = band / magnitude;
  const step = AXIS_STEPS.find((candidate) => normalized <= candidate + 1e-9) ?? 10;
  return step * magnitude * GRIDLINE_COUNT;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** `2026-09-23` to `Wed Sep 23`. */
function formatDayWithWeekday(day: string): string {
  const [year = 0, month = 1, dayOfMonth = 1] = day
    .split("-")
    .map((part) => Number.parseInt(part, 10));
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay()] ?? "";
  return `${weekday} ${formatDayShort(day)}`;
}

/** `2026-07-12` and `2026-08-10` to `Jul 12 to Aug 10`. */
function formatUsageDateRange(sinceDay: string, untilDay: string): string {
  return `${formatDayShort(sinceDay)} to ${formatDayShort(untilDay)}`;
}

/* -------------------------------------------------------------------------- */
/* Stats                                                                      */
/* -------------------------------------------------------------------------- */

export interface UsageStat {
  readonly label: string;
  readonly value: string;
  /** One line of context, or nothing when the figure has none worth adding. */
  readonly context: string | null;
}

function usageStatLabels(unit: UsagePeriodUnit): readonly string[] {
  const { one } = USAGE_UNIT_WORDS[unit];
  return [
    `Average ${one}`,
    `Busiest ${one}`,
    "Change",
    unit === "day" ? "Saved by caching" : "Cache hit rate",
  ];
}

export function usageCacheHitShare(tally: UsageTally): number {
  const input = tally.uncachedInputTokens + tally.cachedInputTokens + tally.cacheCreationTokens;
  return input === 0 ? 0 : tally.cachedInputTokens / input;
}

/** How the window's total moved against the stretch before it, or null with nothing before. */
function formatUsageChange(view: UsageWindowView, metric: UsageMetric): string | null {
  if ("unavailable" in view.previous) return null;
  const before = usageMetricValue(view.previous.totals, metric);
  if (before === 0) return null;
  const change = usageMetricValue(view.breakdown, metric) / before - 1;
  return `${change >= 0 ? "+" : "-"}${formatPercent(Math.abs(change), 0)}`;
}

/** "+16% vs the 30 days before", or null with nothing before to compare with. */
export function formatUsageComparison(view: UsageWindowView, metric: UsageMetric): string | null {
  const change = formatUsageChange(view, metric);
  return change === null
    ? null
    : `${change} vs the ${view.periods.length} ${USAGE_UNIT_WORDS[view.unit].plural} before`;
}

/**
 * How a usual day or hour looks in the chosen measure, and how this window
 * compares with the stretch before it.
 *
 * Averages divide by periods that had any usage at all. Dividing by calendar
 * days would make a week off look like a drop in intensity rather than a week
 * off.
 */
export function buildUsageStats(view: UsageWindowView, metric: UsageMetric): readonly UsageStat[] {
  const words = USAGE_UNIT_WORDS[view.unit];
  const [averageLabel = "", busiestLabel = "", changeLabel = "", cacheLabel = ""] = usageStatLabels(
    view.unit,
  );
  const active = view.periods
    .map((period) => ({ period, value: usageMetricValue(period.totals ?? undefined, metric) }))
    .filter((entry) => entry.value > 0);
  const total = usageMetricValue(view.breakdown, metric);
  const busiest = active.reduce<(typeof active)[number] | null>(
    (best, entry) => (best === null || entry.value > best.value ? entry : best),
    null,
  );
  const change = formatUsageChange(view, metric);
  const cacheHits = formatPercent(usageCacheHitShare(view.breakdown), 0);

  return [
    {
      label: averageLabel,
      value: formatUsageMetric(active.length === 0 ? 0 : total / active.length, metric),
      context: `${active.length} of ${
        view.periods.filter((period) => !period.isUnread).length
      } ${words.plural} active`,
    },
    {
      label: busiestLabel,
      value: formatUsageMetric(busiest?.value ?? 0, metric),
      context: busiest?.period.label ?? null,
    },
    {
      label: changeLabel,
      value: change ?? "N/A",
      context:
        "unavailable" in view.previous
          ? view.previous.unavailable
          : change === null
            ? "Nothing to compare with"
            : `from ${formatUsageMetric(usageMetricValue(view.previous.totals, metric), metric)} ${
                view.unit === "day"
                  ? `(${view.previous.rangeLabel})`
                  : `in ${view.previous.rangeLabel}`
              }`,
    },
    view.cacheSavingsUsd === null
      ? { label: cacheLabel, value: cacheHits, context: "of input came from cache" }
      : {
          label: cacheLabel,
          value: `${formatUsageCost(view.cacheSavingsUsd)}*`,
          context: `${cacheHits} of input came from cache`,
        },
  ];
}

/* -------------------------------------------------------------------------- */
/* Models and projects                                                        */
/* -------------------------------------------------------------------------- */

/** Up to 30 bars across the window, keyed by the first period each covers. */
export type UsageTrend = readonly {
  readonly key: string;
  /** 0 to 1. */
  readonly height: number;
  /** Covers a period that isn't read, so its height isn't known. */
  readonly isUnread: boolean;
}[];

const TREND_MAX_BINS = 30;

function buildTrend(
  periods: readonly UsagePeriod[],
  value: (period: UsagePeriod) => number,
): UsageTrend {
  const binCount = Math.min(TREND_MAX_BINS, periods.length);
  const perBin = periods.length / Math.max(1, binCount);
  const bins = Array.from({ length: binCount }, (_unused, bin) => {
    const covered = periods.slice(Math.floor(bin * perBin), Math.floor((bin + 1) * perBin));
    return {
      key: covered[0]?.key ?? String(bin),
      isUnread: covered.some((period) => period.isUnread),
      value: covered.reduce((sum, period) => sum + value(period), 0),
    };
  });
  const peak = Math.max(0, ...bins.map((bin) => bin.value));
  return bins.map(({ key, isUnread, value: total }) => ({
    key,
    isUnread,
    height: peak === 0 ? 0 : total / peak,
  }));
}

/** What a row says in the chosen measure, whatever the row is about. */
interface UsageRow {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly tally: UsageTally;
  readonly value: number;
  readonly share: number;
  readonly trend: UsageTrend;
}

export interface UsageModelRow extends UsageRow {
  readonly provider: UsageProviderKind;
}

export function buildUsageModelRows(input: {
  readonly view: UsageWindowView;
  readonly metric: UsageMetric;
  readonly modelSlots: ReadonlyMap<string, number>;
}): readonly UsageModelRow[] {
  const { view, metric } = input;
  const total = usageMetricValue(view.breakdown, metric);
  return visibleUsageModels(view.breakdown)
    .map((model) => {
      const value = usageMetricValue(model, metric);
      return {
        key: model.key,
        label: model.model,
        provider: model.provider,
        color: usageSeriesColor(input.modelSlots, model.key),
        tally: model,
        value,
        share: total === 0 ? 0 : value / total,
        trend: buildTrend(view.periods, ({ totals }) =>
          usageMetricValue(totals?.byModel.get(model.key), metric),
        ),
      };
    })
    .toSorted((a, b) => b.value - a.value);
}

export interface UsageProjectRow extends UsageRow {
  /** Who worked on it, largest first. */
  readonly providers: readonly {
    readonly provider: UsageProviderKind;
    readonly value: number;
    readonly share: number;
  }[];
}

/**
 * The window by project, largest first, with the usage no project claims last
 * however large it is: it is what is left over, not a project.
 */
export function buildUsageProjectRows(input: {
  readonly view: UsageWindowView;
  readonly metric: UsageMetric;
  readonly projects: UsageProjects;
}): readonly UsageProjectRow[] {
  const { metric, projects, view } = input;
  const totals = sumProjectPeriods(
    projects.merged,
    view.periods.map((period) => period.key),
  );
  const total = totals.reduce((sum, project) => sum + usageMetricValue(project, metric), 0);
  return totals
    .map((project) => {
      const value = usageMetricValue(project, metric);
      return {
        key: project.key,
        label: usageProjectLabel(projects, project.key),
        color: usageSeriesColor(projects.slots, project.key),
        tally: project,
        value,
        share: total === 0 ? 0 : value / total,
        trend: buildTrend(view.periods, (period) =>
          usageMetricValue(projects.merged.byPeriod.get(period.key)?.get(project.key), metric),
        ),
        providers: project.providers
          .map((entry) => {
            const part = usageMetricValue(entry, metric);
            return { provider: entry.provider, value: part, share: value === 0 ? 0 : part / value };
          })
          .toSorted((a, b) => b.value - a.value),
      };
    })
    .toSorted(
      (a, b) =>
        Number(a.key === NO_PROJECT_KEY) - Number(b.key === NO_PROJECT_KEY) || b.value - a.value,
    );
}

/* -------------------------------------------------------------------------- */
/* Computers                                                                  */
/* -------------------------------------------------------------------------- */

export type UsageComputerState = "reporting" | "stale" | "not-reporting";

export interface UsageComputerRow {
  readonly environmentId: string;
  readonly label: string;
  readonly state: UsageComputerState;
  /** The first day it counts from, when its older days couldn't be read; else null. */
  readonly countedSinceDay: string | null;
  readonly detail: string | null;
  readonly sources: readonly UsageSource[];
  /** When the oldest of its folders was read. */
  readonly checkedAt: string | null;
  readonly value: number;
  readonly share: number;
}

/**
 * A row per computer the app knows about, including the ones that answered
 * nothing. Silently dropping an unreachable one would make the totals look
 * complete when they are not.
 */
export function buildUsageComputerRows(input: {
  readonly environments: readonly UsageEnvironmentReport[];
  readonly staleEnvironments: readonly string[];
  readonly breakdown: UsageBreakdown;
  readonly metric: UsageMetric;
}): readonly UsageComputerRow[] {
  const stale = new Set(input.staleEnvironments);
  const tallies = new Map<string, UsageTally>(
    input.breakdown.environments.map((entry) => [entry.environmentId, entry]),
  );
  const total = usageMetricValue(input.breakdown, input.metric);

  return input.environments
    .map(({ environmentId, error, label, summary }) => {
      const isStale = stale.has(environmentId);
      const countedSinceDay =
        summary !== null && error !== null && !isStale ? summary.sinceDay : null;
      const value = usageMetricValue(tallies.get(environmentId), input.metric);
      return {
        environmentId,
        label,
        state:
          summary === null
            ? ("not-reporting" as const)
            : isStale
              ? ("stale" as const)
              : ("reporting" as const),
        countedSinceDay,
        detail:
          summary === null
            ? error
            : isStale
              ? "Threadlines on this computer uses an older format, so its usage isn't counted here."
              : countedSinceDay !== null
                ? `Couldn't read its usage from before ${formatDayShort(countedSinceDay)}. ${error}`
                : null,
        sources: summary?.sources ?? [],
        // ISO instants with the same precision sort lexicographically.
        checkedAt: summary?.sources.map((source) => source.lastScannedAt).toSorted()[0] ?? null,
        value,
        share: total === 0 ? 0 : value / total,
      };
    })
    .toSorted((a, b) => b.value - a.value || a.label.localeCompare(b.label));
}

export const USAGE_COMPUTER_STATE_LABELS: Record<UsageComputerState, string> = {
  reporting: "Reporting",
  stale: "Out of date",
  "not-reporting": "Not reporting",
};

/** One line naming the computers the totals leave out, or null when they are complete. */
export function formatNotCountedNote(computers: readonly UsageComputerRow[]): string | null {
  const missing = computers.filter((computer) => computer.state !== "reporting");
  const sentences = computers.flatMap(({ countedSinceDay, label }) =>
    countedSinceDay === null
      ? []
      : [`${label} is only counted from ${formatDayShort(countedSinceDay)}.`],
  );
  if (missing.length > 0) {
    sentences.unshift(
      `${formatNames(missing.map((computer) => computer.label))} ${
        missing.length === 1 ? "isn't" : "aren't"
      } counted in these totals.`,
    );
  }
  return sentences.length === 0 ? null : sentences.join(" ");
}

/** "Studio", "Studio and Laptop", "Studio, Laptop and Desktop". */
function formatNames(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * What a split by project leaves out: the computers whose server can't make
 * one, which count everywhere else.
 */
export function formatProjectsMissingNote(labels: readonly string[]): string | null {
  if (labels.length === 0) return null;
  const one = labels.length === 1;
  return `${formatNames(labels)} ${one ? "doesn't" : "don't"} report usage by project, so ${
    one ? "its" : "their"
  } usage isn't counted here. Updating Threadlines there may fix it.`;
}

/**
 * Says what the window's cost leaves out, or nothing when every response had a
 * price. Hours can't say how many didn't, only that the scan has some.
 */
export function formatUnpricedNote(
  { unpricedShare }: UsageWindowView,
  scan: CostQuality,
): string | null {
  if (unpricedShare === 0 || scan.unpricedShare === 0) return null;
  return unpricedShare === null
    ? "Models with no known price count as $0."
    : `${unpricedShare < 0.001 ? "Under 0.1%" : formatPercent(unpricedShare, unpricedShare < 0.1 ? 1 : 0)} of responses used a model with no known price and count as $0.`;
}
