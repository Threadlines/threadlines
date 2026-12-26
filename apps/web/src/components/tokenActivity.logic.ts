import {
  formatProviderTokenCount,
  type ProviderAccountTokenUsageBucketPresentation,
  type ProviderAccountTokenUsagePresentation,
} from "../lib/providerUsage";

export type TokenActivityMode = "daily" | "weekly" | "cumulative";

export const TOKEN_ACTIVITY_DAY_MS = 86_400_000;
const DAY_MS = TOKEN_ACTIVITY_DAY_MS;
export const ACTIVITY_MODE_LABELS: Record<TokenActivityMode, string> = {
  daily: "Daily",
  weekly: "Weekly",
  cumulative: "Cumulative",
};

/** What the calendar needs of a token history, whoever kept it. */
export type TokenActivityHistory = Pick<
  ProviderAccountTokenUsagePresentation,
  "checkedAt" | "completeLifetimeHistory" | "coverageEndDate" | "coverageStartDate"
> & {
  readonly buckets: ReadonlyArray<
    Pick<ProviderAccountTokenUsageBucketPresentation, "startDate" | "tokens">
  >;
};

export interface TokenActivityCell {
  readonly dateKey: string;
  readonly value: number | null;
  readonly intensityPercent: number;
  readonly tooltip: string;
}

export interface TokenActivityWeek {
  readonly weekKey: string;
  readonly monthLabel: string | null;
  readonly tooltip: string;
  readonly cells: ReadonlyArray<TokenActivityCell>;
}

interface TokenActivityDay {
  readonly dateKey: string;
  readonly ms: number;
  readonly reported: boolean;
  readonly dailyTokens: number;
  readonly weeklyTokens: number;
  readonly cumulativeTokens: number;
  /** A day up to this one has an unknown total, so the running total is only a floor. */
  readonly cumulativeIsFloor: boolean;
}

function parseDateKey(dateKey: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(dateKey);
  if (!match) return null;
  const [, year, month, day] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day));
}

function formatDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcDayStartMs(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function startOfWeekUtc(ms: number): number {
  const date = new Date(ms);
  const day = date.getUTCDay();
  return ms - day * DAY_MS;
}

function endOfWeekUtc(ms: number): number {
  return startOfWeekUtc(ms) + 6 * DAY_MS;
}

function formatLongDate(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(ms));
}

function formatMonthLabel(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    timeZone: "UTC",
  }).format(new Date(ms));
}

function formatTokenActivityTooltip(
  mode: TokenActivityMode,
  ms: number,
  value: number | null,
): string {
  if (value === null) {
    return mode === "weekly"
      ? `Usage unavailable for week of ${formatLongDate(startOfWeekUtc(ms))}`
      : `Usage unavailable on ${formatLongDate(ms)}`;
  }
  const tokenLabel = formatProviderTokenCount(value) ?? "0";
  if (mode === "weekly") {
    return `${tokenLabel} tokens on week of ${formatLongDate(startOfWeekUtc(ms))}`;
  }
  if (mode === "cumulative") {
    return `${tokenLabel} tokens through ${formatLongDate(ms)}`;
  }
  return `${tokenLabel} tokens on ${formatLongDate(ms)}`;
}

/**
 * `isFloor` marks a total with unknown days in it: the usage it counts
 * happened, and maybe more.
 */
function formatTokenActivityWeekTooltip(
  mode: TokenActivityMode,
  weekStartMs: number,
  weekEndMs: number,
  value: number | null,
  isFloor = false,
): string {
  if (value === null) {
    return `Usage unavailable for week of ${formatLongDate(weekStartMs)}`;
  }
  const tokenLabel = isFloor
    ? `At least ${formatProviderTokenCount(value, { roundDown: true }) ?? "0"}`
    : (formatProviderTokenCount(value) ?? "0");
  if (mode === "weekly") {
    return `${tokenLabel} tokens on week of ${formatLongDate(weekStartMs)}`;
  }
  if (mode === "cumulative") {
    return `${tokenLabel} tokens through week of ${formatLongDate(weekStartMs)}`;
  }
  return formatTokenActivityTooltip(mode, weekEndMs, value);
}

function scaleTokenActivityIntensity(value: number, maxValue: number): number {
  if (value <= 0 || maxValue <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, value / maxValue));
  return Math.max(8, Math.round(Math.pow(ratio, 1.45) * 100));
}

/** The first day the calendar draws when its last week is the one with `dayMs` in it. */
export function tokenActivityStartMs(dayMs: number): number {
  return startOfWeekUtc(dayMs) - 51 * 7 * DAY_MS;
}

export function buildTokenActivityWeeks(
  tokenUsage: TokenActivityHistory,
  mode: TokenActivityMode,
  anchorMs: number,
): ReadonlyArray<TokenActivityWeek> {
  const buckets = tokenUsage.buckets;
  const datedBuckets = buckets
    .map((bucket) => {
      const ms = parseDateKey(bucket.startDate);
      return ms === null ? null : { ms, bucket };
    })
    .filter(
      (
        entry,
      ): entry is {
        readonly ms: number;
        readonly bucket: TokenActivityHistory["buckets"][number];
      } => Boolean(entry),
    );
  if (datedBuckets.length === 0) return [];

  // Today is the later of this browser's day and the day the data was
  // checked, at most a day ahead: a server whose clock runs a little ahead,
  // or a check after midnight while the page stays open, lands on today.
  // Anything after today is the future and stays blank.
  const checkedAtMs = Date.parse(tokenUsage.checkedAt);
  const browserDayMs = utcDayStartMs(anchorMs);
  const anchorDayMs = Number.isNaN(checkedAtMs)
    ? browserDayMs
    : Math.min(Math.max(browserDayMs, utcDayStartMs(checkedAtMs)), browserDayMs + DAY_MS);
  const endMs = endOfWeekUtc(anchorDayMs);
  const startMs = tokenActivityStartMs(anchorDayMs);
  const coverageStartMs = tokenUsage.coverageStartDate
    ? parseDateKey(tokenUsage.coverageStartDate)
    : null;
  const coverageEndMs = tokenUsage.coverageEndDate
    ? parseDateKey(tokenUsage.coverageEndDate)
    : null;
  const reportedStartMs =
    coverageStartMs ??
    (tokenUsage.completeLifetimeHistory
      ? startMs
      : Math.min(...datedBuckets.map((entry) => entry.ms)));
  const reportedEndMs =
    coverageEndMs ??
    (Number.isNaN(checkedAtMs)
      ? Math.max(...datedBuckets.map((entry) => entry.ms))
      : Math.min(anchorDayMs, checkedAtMs));
  const tokenByDate = new Map(
    datedBuckets.map((entry) => [entry.bucket.startDate, entry.bucket.tokens]),
  );
  const weeklyTotals = new Map<string, number>();
  let carriedCumulativeTokens = 0;

  for (const entry of datedBuckets) {
    if (entry.ms > anchorDayMs) continue;
    if (entry.ms < startMs) {
      carriedCumulativeTokens += entry.bucket.tokens;
    }
    const weekKey = formatDateKey(startOfWeekUtc(entry.ms));
    weeklyTotals.set(weekKey, (weeklyTotals.get(weekKey) ?? 0) + entry.bucket.tokens);
  }

  const days: TokenActivityDay[] = [];
  let cumulativeTokens = carriedCumulativeTokens;
  // Usage carried in from before the grid is a floor too when unknown days
  // lie among it: the known range starts after the first of those days.
  const earliestBucketMs = Math.min(...datedBuckets.map((entry) => entry.ms));
  let unknownDaySeen =
    !tokenUsage.completeLifetimeHistory &&
    carriedCumulativeTokens > 0 &&
    reportedStartMs > earliestBucketMs;
  for (let ms = startMs; ms <= endMs; ms += DAY_MS) {
    const dateKey = formatDateKey(ms);
    const dailyTokens = ms > anchorDayMs ? 0 : (tokenByDate.get(dateKey) ?? 0);
    cumulativeTokens += dailyTokens;
    // A day outside the known range still shows usage it does have: only
    // its zero is unknown, since its files may be gone.
    const reported =
      ms <= anchorDayMs && ((ms >= reportedStartMs && ms <= reportedEndMs) || dailyTokens > 0);
    if (!reported && ms <= anchorDayMs) unknownDaySeen = true;
    days.push({
      dateKey,
      ms,
      reported,
      dailyTokens,
      weeklyTokens: weeklyTotals.get(formatDateKey(startOfWeekUtc(ms))) ?? 0,
      cumulativeTokens,
      cumulativeIsFloor: unknownDaySeen,
    });
  }

  // A running total stays meaningful past an unknown day, as a floor: it
  // shows on every day so far unless it is a zero that might not be one.
  const cumulativeValue = (day: TokenActivityDay): number | null =>
    day.ms > anchorDayMs || (day.cumulativeTokens === 0 && day.cumulativeIsFloor)
      ? null
      : day.cumulativeTokens;
  const maxValue = Math.max(
    0,
    ...days
      .filter((day) => (mode === "cumulative" ? cumulativeValue(day) !== null : day.reported))
      .map((day) =>
        mode === "daily"
          ? day.dailyTokens
          : mode === "weekly"
            ? day.weeklyTokens
            : day.cumulativeTokens,
      ),
  );
  const weeks: TokenActivityWeek[] = [];
  let previousMonth = -1;
  for (let weekStartMs = startMs; weekStartMs <= endMs; weekStartMs += 7 * DAY_MS) {
    const cells: TokenActivityCell[] = [];
    const weekDays = days.slice(weeks.length * 7, weeks.length * 7 + 7);
    const reportedWeekDays = weekDays.filter((day) => day.reported);
    // A week with an unknown past day can't be called quiet; usage it does
    // have still shows.
    const weekPartlyUnknown = weekDays.some((day) => !day.reported && day.ms <= anchorDayMs);
    const weekQuiet = reportedWeekDays.every((day) => day.dailyTokens === 0);
    // The week's running total is its last day so far.
    const lastPastDay = weekDays.findLast((day) => day.ms <= anchorDayMs);
    const weekValue =
      mode === "cumulative"
        ? lastPastDay
          ? cumulativeValue(lastPastDay)
          : null
        : reportedWeekDays.length === 0 || (weekPartlyUnknown && weekQuiet)
          ? null
          : mode === "weekly"
            ? (reportedWeekDays[0]?.weeklyTokens ?? 0)
            : reportedWeekDays.reduce((sum, day) => sum + day.dailyTokens, 0);
    const weekIsFloor =
      mode === "cumulative" ? lastPastDay?.cumulativeIsFloor === true : weekPartlyUnknown;
    const weekTooltip = formatTokenActivityWeekTooltip(
      mode,
      weekDays[0]?.ms ?? weekStartMs,
      weekDays[weekDays.length - 1]?.ms ?? weekStartMs,
      weekValue,
      weekIsFloor,
    );
    let monthLabel: string | null = null;
    for (const [offset, day] of weekDays.entries()) {
      const month = new Date(day.ms).getUTCMonth();
      const dayOfMonth = new Date(day.ms).getUTCDate();
      if ((weeks.length === 0 && offset === 0) || (dayOfMonth <= 7 && month !== previousMonth)) {
        monthLabel = formatMonthLabel(day.ms);
        previousMonth = month;
      }
      const value =
        mode === "cumulative"
          ? cumulativeValue(day) === null
            ? null
            : day.cumulativeTokens > 0
              ? weekValue
              : 0
          : !day.reported
            ? null
            : mode === "daily"
              ? day.dailyTokens
              : day.dailyTokens > 0
                ? day.weeklyTokens
                : 0;
      cells.push({
        dateKey: day.dateKey,
        value,
        intensityPercent: scaleTokenActivityIntensity(value ?? 0, maxValue),
        tooltip: formatTokenActivityTooltip(mode, day.ms, value),
      });
    }
    weeks.push({
      weekKey: formatDateKey(weekStartMs),
      monthLabel,
      tooltip: weekTooltip,
      cells,
    });
  }

  const latestMonthLabel = formatMonthLabel(anchorDayMs);
  const firstWeek = weeks[0];
  if (firstWeek?.monthLabel === latestMonthLabel) {
    weeks[0] = {
      weekKey: firstWeek.weekKey,
      monthLabel: null,
      tooltip: firstWeek.tooltip,
      cells: firstWeek.cells,
    };
  }
  return weeks;
}
