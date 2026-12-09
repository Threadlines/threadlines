"use client";

import { type ReactNode, useMemo, useState } from "react";
import { GaugeIcon, RotateCcwIcon } from "lucide-react";

import {
  formatProviderTokenCount,
  type ProviderAccountTokenUsageBucketPresentation,
  type ProviderAccountTokenUsagePresentation,
  type ProviderAccountUsagePresentation,
  type ProviderAccountUsageWindowPresentation,
  usageMeterColor,
} from "../lib/providerUsage";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { SegmentedControl, SegmentedControlItem } from "./ui/segmented-control";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { ProviderExternalResetsButton } from "./ProviderRateLimitResetCredit";
import { UsagePaceMark, usagePaceCutoutStyle, usagePaceLabel } from "./usage/UsagePaceMark";
import { useUtcDayStartMs } from "../hooks/useLocalDayStartMs";

type TokenActivityMode = "daily" | "weekly" | "cumulative";
type TokenActivityRange = "13-weeks" | "1-year";

const DAY_MS = 86_400_000;
const ACTIVITY_MODE_LABELS: Record<TokenActivityMode, string> = {
  daily: "Daily",
  weekly: "Weekly",
  cumulative: "Cumulative",
};
const TOKEN_ACTIVITY_LEGEND_LEVELS = [0, 20, 40, 65, 90] as const;

interface TokenActivityCell {
  readonly dateKey: string;
  readonly value: number | null;
  readonly intensityPercent: number;
  readonly tooltip: string;
}

interface TokenActivityWeek {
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

function tokenActivityColorClass(intensityPercent: number, reported = true): string {
  if (!reported) return "bg-muted/25";
  if (intensityPercent <= 0) return "bg-muted/70";
  if (intensityPercent < 15) return "bg-primary-graph/30";
  if (intensityPercent < 30) return "bg-primary-graph/45";
  if (intensityPercent < 45) return "bg-primary-graph/60";
  if (intensityPercent < 65) return "bg-primary-graph/75";
  if (intensityPercent < 85) return "bg-primary-graph/90";
  return "bg-primary-graph";
}

function scaleTokenActivityIntensity(value: number, maxValue: number): number {
  if (value <= 0 || maxValue <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, value / maxValue));
  return Math.max(8, Math.round(Math.pow(ratio, 1.45) * 100));
}

function buildTokenActivityWeeks(
  tokenUsage: ProviderAccountTokenUsagePresentation,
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
        readonly bucket: ProviderAccountTokenUsageBucketPresentation;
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
  const startMs = startOfWeekUtc(endMs) - 51 * 7 * DAY_MS;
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

function TokenActivitySquare(props: { readonly cell: TokenActivityCell }) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        closeDelay={0}
        render={
          <span
            role="img"
            aria-label={props.cell.tooltip}
            className={cn(
              "block aspect-square w-full min-w-0 cursor-default rounded-[var(--app-radius-tiny)] transition-[filter] duration-150 ease-out",
              "hover:brightness-125",
              tokenActivityColorClass(props.cell.intensityPercent, props.cell.value !== null),
            )}
          />
        }
      />
      <TooltipPopup
        side="top"
        className="pointer-events-none"
        positionerClassName="pointer-events-none"
      >
        {props.cell.tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

function TokenActivityWeekColumn(props: {
  readonly week: TokenActivityWeek;
  readonly mode: TokenActivityMode;
}) {
  if (props.mode === "daily") {
    return (
      <div className="grid min-w-0 grid-rows-7 gap-0.5">
        {props.week.cells.map((cell) => (
          <TokenActivitySquare key={cell.dateKey} cell={cell} />
        ))}
      </div>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        closeDelay={0}
        render={
          <div
            role="img"
            aria-label={props.week.tooltip}
            className="group grid min-w-0 cursor-default grid-rows-7 gap-0.5"
          >
            {props.week.cells.map((cell) => (
              <span
                key={cell.dateKey}
                aria-hidden="true"
                className={cn(
                  "block aspect-square w-full min-w-0 rounded-[var(--app-radius-tiny)] transition-[filter] duration-150 ease-out",
                  "group-hover:brightness-125",
                  tokenActivityColorClass(cell.intensityPercent, cell.value !== null),
                )}
              />
            ))}
          </div>
        }
      />
      <TooltipPopup
        side="top"
        className="pointer-events-none"
        positionerClassName="pointer-events-none"
      >
        {props.week.tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

function TokenActivityGrid(props: {
  readonly weeks: ReadonlyArray<TokenActivityWeek>;
  readonly mode: TokenActivityMode;
  readonly usageLabel: string;
  readonly className?: string | undefined;
}) {
  return (
    <div className={cn("min-w-0 pb-1", props.className)}>
      <div
        className="grid min-w-0 gap-0.5 overflow-visible"
        style={{
          gridTemplateColumns: `repeat(${props.weeks.length}, minmax(0, 1fr))`,
        }}
        aria-label={`${props.usageLabel} ${ACTIVITY_MODE_LABELS[props.mode].toLowerCase()} token activity`}
      >
        {props.weeks.map((week) => (
          <TokenActivityWeekColumn key={week.weekKey} week={week} mode={props.mode} />
        ))}
      </div>
      <div
        className="mt-2 grid min-w-0 gap-0.5"
        style={{
          gridTemplateColumns: `repeat(${props.weeks.length}, minmax(0, 1fr))`,
        }}
        aria-hidden
      >
        {props.weeks.map((week) => (
          <span
            key={week.weekKey}
            className="h-3 overflow-visible text-[10px] leading-none text-muted-foreground"
          >
            {week.monthLabel}
          </span>
        ))}
      </div>
      <div
        className="mt-1.5 flex items-center justify-end gap-1 text-[10px] leading-none text-muted-foreground"
        aria-label="Token activity intensity from less to more"
      >
        <span>Less</span>
        <span className="flex items-center gap-0.5" aria-hidden>
          {TOKEN_ACTIVITY_LEGEND_LEVELS.map((level) => (
            <span
              key={level}
              className={cn(
                "size-2.5 rounded-[var(--app-radius-tiny)]",
                tokenActivityColorClass(level),
              )}
            />
          ))}
        </span>
        <span>More</span>
      </div>
    </div>
  );
}

function UsageLimitBar(props: {
  readonly usageLabel: string;
  readonly window: ProviderAccountUsageWindowPresentation;
}) {
  const meterColor = usageMeterColor(props.window.usedPercent, props.window.warning);
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
        <span className="font-medium text-foreground">{props.window.label}</span>
        <span className="text-muted-foreground">{props.window.detail}</span>
      </div>
      <div
        role="meter"
        aria-label={`${props.usageLabel} ${props.window.label} ${props.window.usedPercent}% used${usagePaceLabel(props.window.paceDetail)}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={props.window.usedPercent}
        className="relative h-1.5"
      >
        <div
          className="h-full w-full overflow-hidden rounded-full bg-muted"
          style={usagePaceCutoutStyle(
            props.window.elapsedPercent !== undefined && props.window.paceDetail !== undefined
              ? props.window.elapsedPercent
              : undefined,
          )}
        >
          <div
            className={cn("h-full rounded-full transition-[width]", !meterColor && "bg-primary")}
            style={{ width: `${props.window.usedPercent}%`, backgroundColor: meterColor }}
          />
        </div>
        {props.window.elapsedPercent !== undefined && props.window.paceDetail !== undefined ? (
          <UsagePaceMark
            elapsedPercent={props.window.elapsedPercent}
            usedPercent={props.window.usedPercent}
            detail={props.window.paceDetail}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ProviderUsageDashboard(props: {
  readonly usage: ProviderAccountUsagePresentation;
  readonly displayName: string;
  /** The Sign in to offer beside a notice that asks for one. */
  readonly signInAction?: ReactNode | undefined;
  readonly showLimits?: boolean | undefined;
  readonly onResetAccountUsage?: (() => void) | undefined;
  readonly accountUsageResetInFlight?: boolean | undefined;
}) {
  const [activityMode, setActivityMode] = useState<TokenActivityMode>("daily");
  const [activityRange, setActivityRange] = useState<TokenActivityRange>("13-weeks");
  const tokenUsage = props.usage.tokenUsage ?? null;
  // Moves on at UTC midnight, so a page left open overnight shows the new day.
  const todayUtcMs = useUtcDayStartMs();
  const activityWeeks = useMemo(
    () =>
      tokenUsage === null ? [] : buildTokenActivityWeeks(tokenUsage, activityMode, todayUtcMs),
    [activityMode, todayUtcMs, tokenUsage],
  );
  const mobileActivityWeeks =
    activityRange === "13-weeks" ? activityWeeks.slice(-13) : activityWeeks;
  const showLimits = props.showLimits ?? true;
  const hasLimits =
    showLimits &&
    (props.usage.windows.length > 0 ||
      (props.usage.balances?.length ?? 0) > 0 ||
      props.usage.spendControl !== undefined ||
      props.usage.extraUsage !== undefined ||
      props.usage.resetCredits !== undefined ||
      props.usage.notice !== undefined);
  const availableResetCount = props.usage.resetCredits?.availableCount ?? 0;
  const bankedResetCount = props.usage.resetCredits?.bankedCount ?? 0;
  const canReset =
    showLimits &&
    props.onResetAccountUsage !== undefined &&
    (availableResetCount > 0 || bankedResetCount > 0);

  return (
    <div className="grid gap-5">
      {hasLimits ? (
        <section className="grid gap-3" aria-label={`${props.usage.label} limits`}>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <GaugeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="font-medium text-foreground">{props.usage.label}</span>
            </div>
            {props.usage.resetCredits ? (
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{props.usage.resetCredits.label}</span>
                <span aria-hidden>-</span>
                <span>{props.usage.resetCredits.detail}</span>
                {canReset ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="h-6 gap-1.5 px-2 text-[11px]"
                    disabled={props.accountUsageResetInFlight === true}
                    onClick={props.onResetAccountUsage}
                    aria-label={
                      availableResetCount === 0
                        ? `View banked ${props.displayName} usage resets`
                        : props.usage.resetCredits.expirationUrgency
                          ? `Reset ${props.displayName} usage (a reset expires soon)`
                          : `Reset ${props.displayName} usage`
                    }
                  >
                    <RotateCcwIcon className="size-3" />
                    {props.accountUsageResetInFlight
                      ? "Resetting"
                      : availableResetCount > 0
                        ? "Reset"
                        : "View resets"}
                    {props.usage.resetCredits.expirationUrgency ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "-right-px -top-px absolute h-1.5 w-1.5 rounded-full ring-2 ring-background",
                          props.usage.resetCredits.expirationUrgency === "critical"
                            ? "bg-destructive"
                            : "bg-warning",
                        )}
                      />
                    ) : null}
                  </Button>
                ) : null}
              </div>
            ) : props.usage.externalResets ? (
              <ProviderExternalResetsButton
                link={props.usage.externalResets}
                className="h-6 px-2 text-[11px]"
              />
            ) : null}
          </div>
          <div className="grid gap-3 empty:hidden sm:grid-cols-2">
            {(props.usage.balances ?? []).map((balance) => (
              <div key={balance.key} className="space-y-1.5 sm:col-span-2">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
                  <span className="font-medium text-foreground">{balance.label}</span>
                  <span className="text-muted-foreground tabular-nums">{balance.detail}</span>
                </div>
              </div>
            ))}
            {props.usage.spendControl ? (
              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
                  <span className="font-medium text-foreground">
                    {props.usage.spendControl.label}
                  </span>
                  <span className="text-muted-foreground">{props.usage.spendControl.detail}</span>
                </div>
                {!props.usage.spendControl.unlimited ? (
                  <div
                    role="meter"
                    aria-label={`${props.usage.label} ${props.usage.spendControl.label} ${props.usage.spendControl.usedPercent}% used`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={props.usage.spendControl.usedPercent}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width]",
                        !usageMeterColor(
                          props.usage.spendControl.usedPercent,
                          props.usage.spendControl.warning,
                        ) && "bg-primary",
                      )}
                      style={{
                        width: `${props.usage.spendControl.usedPercent}%`,
                        backgroundColor: usageMeterColor(
                          props.usage.spendControl.usedPercent,
                          props.usage.spendControl.warning,
                        ),
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            {props.usage.windows.map((window) => (
              <UsageLimitBar key={window.key} usageLabel={props.usage.label} window={window} />
            ))}
            {props.usage.extraUsage ? (
              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
                  <span className="font-medium text-foreground">
                    {props.usage.extraUsage.label}
                  </span>
                  <span className="text-muted-foreground">{props.usage.extraUsage.detail}</span>
                </div>
                {!props.usage.extraUsage.unlimited ? (
                  <div
                    role="meter"
                    aria-label={`${props.usage.label} ${props.usage.extraUsage.label} ${props.usage.extraUsage.usedPercent}% used`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={props.usage.extraUsage.usedPercent}
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width]",
                        !usageMeterColor(
                          props.usage.extraUsage.usedPercent,
                          props.usage.extraUsage.warning,
                        ) && "bg-primary",
                      )}
                      style={{
                        width: `${props.usage.extraUsage.usedPercent}%`,
                        backgroundColor: usageMeterColor(
                          props.usage.extraUsage.usedPercent,
                          props.usage.extraUsage.warning,
                        ),
                      }}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          {props.usage.notice ? (
            <div
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground"
              data-usage-notice={props.usage.notice.signIn ? "sign-in" : "retrying"}
            >
              <span className="min-w-0">{props.usage.notice.text}</span>
              {props.usage.notice.signIn ? props.signInAction : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {tokenUsage ? (
        <section
          className="grid gap-4"
          aria-label={
            tokenUsage.scope === "local" ? tokenUsage.label : `${tokenUsage.label} activity`
          }
        >
          {tokenUsage.summary.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-5">
              {tokenUsage.summary.map((entry, index) => {
                const isFirstMobileRow = index < 2;
                const isRightMobileColumn = index % 2 === 1;
                const isLastUnpairedEntry =
                  tokenUsage.summary.length % 2 === 1 && index === tokenUsage.summary.length - 1;
                return (
                  <div
                    key={entry.key}
                    className={cn(
                      "min-w-0 border-group-divider px-3 py-2 sm:col-span-1 sm:border-t-0 sm:border-l sm:px-4 sm:first:border-l-0 sm:first:ps-0",
                      !isFirstMobileRow && "border-t",
                      isRightMobileColumn && "border-l",
                      isLastUnpairedEntry && "col-span-2",
                    )}
                  >
                    <div className="truncate text-sm font-medium text-foreground">
                      {entry.value}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {entry.label}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className="grid gap-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h4 className="text-sm font-semibold text-foreground">
                  {tokenUsage.scope === "local" ? "Local token activity" : "Token activity"}
                </h4>
                {tokenUsage.scope === "local" ? (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Observed on this computer from Claude Code history.
                  </p>
                ) : null}
              </div>
              <SegmentedControl
                value={activityMode}
                onValueChange={setActivityMode}
                aria-label="Token activity view"
              >
                {(["daily", "weekly", "cumulative"] as const).map((mode) => (
                  <SegmentedControlItem key={mode} value={mode}>
                    {ACTIVITY_MODE_LABELS[mode]}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
            <SegmentedControl
              className="sm:hidden"
              value={activityRange}
              onValueChange={setActivityRange}
              aria-label="Token activity range"
            >
              {(["13-weeks", "1-year"] as const).map((range) => (
                <SegmentedControlItem key={range} value={range}>
                  {range === "13-weeks" ? "13 weeks" : "1 year"}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
            {activityWeeks.length > 0 ? (
              <>
                <div className="overflow-x-auto sm:hidden">
                  <TokenActivityGrid
                    weeks={mobileActivityWeeks}
                    mode={activityMode}
                    usageLabel={tokenUsage.label}
                    className={activityRange === "1-year" ? "min-w-[40rem]" : undefined}
                  />
                </div>
                <div className="hidden sm:block">
                  <TokenActivityGrid
                    weeks={activityWeeks}
                    mode={activityMode}
                    usageLabel={tokenUsage.label}
                  />
                </div>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">No token activity has been reported.</p>
            )}
          </div>
        </section>
      ) : null}

      {!hasLimits && !tokenUsage ? (
        <p className="text-xs text-muted-foreground">
          Usage data is not available for this provider instance yet.
        </p>
      ) : null}
    </div>
  );
}
