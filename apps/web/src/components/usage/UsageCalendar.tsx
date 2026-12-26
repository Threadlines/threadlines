import type { UsageProviderKind } from "@threadlines/contracts";
import { formatTokensCompact } from "@threadlines/shared/usageFormat";
import { useMemo, useState } from "react";

import { useUtcDayStartMs } from "~/hooks/useLocalDayStartMs";
import { useMediaQuery } from "~/hooks/useMediaQuery";

import { TokenActivityCalendar } from "../TokenActivityCalendar";
import {
  ACTIVITY_MODE_LABELS,
  buildTokenActivityWeeks,
  type TokenActivityMode,
} from "../tokenActivity.logic";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { UsageNote, UsageStatGrid } from "./usageParts";
import {
  buildUsageYear,
  usageYearProviders,
  type UsageYear,
  type UsageYearHistory,
} from "./usageYear.logic";
import { USAGE_PROVIDER_LABELS } from "./usageView.logic";

/** As many weeks as a phone can show with squares big enough to tell apart. */
const PHONE_WEEKS = 20;

/** The strip opens on the newest weeks; the rest of the year is a swipe away. */
function scrollToNewest(strip: HTMLDivElement | null) {
  if (strip) strip.scrollLeft = strip.scrollWidth;
}

const ACTIVITY_MODES: readonly TokenActivityMode[] = ["daily", "weekly", "cumulative"];

type YearAgent = UsageProviderKind | "all";

function UsageCalendarGrid({
  isWholeYear = false,
  mode,
  todayMs,
  year,
}: {
  /** On a phone, all of it in a strip that scrolls, rather than the newest weeks. */
  readonly isWholeYear?: boolean;
  readonly mode: TokenActivityMode;
  readonly todayMs: number;
  readonly year: UsageYear;
}) {
  const isPhone = useMediaQuery("max-sm");
  const weeks = useMemo(
    () => buildTokenActivityWeeks(year.history, mode, todayMs),
    [mode, todayMs, year],
  );
  if (isPhone && isWholeYear) {
    return (
      <div
        ref={scrollToNewest}
        className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        data-testid="usage-year-strip"
      >
        <TokenActivityCalendar
          weeks={weeks}
          mode={mode}
          usageLabel="Past year"
          className="w-[52rem]"
        />
      </div>
    );
  }
  return (
    <TokenActivityCalendar
      weeks={isPhone ? weeks.slice(-PHONE_WEEKS) : weeks}
      mode={mode}
      usageLabel="Past year"
    />
  );
}

/** The past year of every agent together, for the Overview's panel. */
export function UsageYearSummary({
  histories,
}: {
  readonly histories: readonly UsageYearHistory[];
}) {
  const todayMs = useUtcDayStartMs();
  const year = useMemo(() => buildUsageYear(histories, "all", todayMs), [histories, todayMs]);
  if (year === null) return null;
  return (
    <>
      <UsageCalendarGrid mode="daily" todayMs={todayMs} year={year} />
      <p className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
        <span>
          <span className="font-medium text-foreground">{year.currentStreak}</span> current streak
        </span>
        <span>
          <span className="font-medium text-foreground">{year.longestStreak}</span> longest streak
        </span>
      </p>
    </>
  );
}

/** The past year, by agent: the calendar and the records it holds. */
export function UsageYearSection({
  computerLabel,
  histories,
}: {
  readonly computerLabel: string | null;
  readonly histories: readonly UsageYearHistory[];
}) {
  const [chosenAgent, setChosenAgent] = useState<YearAgent>("all");
  const [mode, setMode] = useState<TokenActivityMode>("daily");
  const todayMs = useUtcDayStartMs();
  const providers = usageYearProviders(histories);
  // An agent that was turned off meanwhile has nothing left to show.
  const agent = chosenAgent !== "all" && !providers.includes(chosenAgent) ? "all" : chosenAgent;
  const year = useMemo(
    () => buildUsageYear(histories, agent, todayMs),
    [agent, histories, todayMs],
  );
  if (year === null) return null;

  return (
    <section data-testid="usage-year">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <h2 className="text-sm font-medium">Past year</h2>
        <span className="text-xs text-muted-foreground">
          {formatTokensCompact(year.totalTokens)} tokens
        </span>
        <div className="flex flex-wrap gap-2 sm:ms-auto">
          {providers.length > 1 ? (
            <SegmentedControl
              size="sm"
              aria-label="Agent"
              value={agent}
              onValueChange={setChosenAgent}
            >
              <SegmentedControlItem value="all">
                {providers.length === 2 ? "Both" : "All"}
              </SegmentedControlItem>
              {providers.map((provider) => (
                <SegmentedControlItem key={provider} value={provider}>
                  {USAGE_PROVIDER_LABELS[provider]}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          ) : null}
          <SegmentedControl
            size="sm"
            aria-label="Calendar view"
            value={mode}
            onValueChange={setMode}
          >
            {ACTIVITY_MODES.map((option) => (
              <SegmentedControlItem key={option} value={option}>
                {ACTIVITY_MODE_LABELS[option]}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </div>
      </div>
      <div className="mt-4">
        <UsageCalendarGrid isWholeYear mode={mode} todayMs={todayMs} year={year} />
      </div>
      <UsageStatGrid
        className="mt-4"
        stats={[
          { label: "Current streak", value: year.currentStreak, context: null },
          { label: "Longest streak", value: year.longestStreak, context: null },
          {
            label: "Busiest month",
            value: year.busiestMonth.label,
            context: `${formatTokensCompact(year.busiestMonth.tokens)} tokens`,
          },
          ...(year.longestTask === null
            ? []
            : [{ label: "Longest task", value: year.longestTask, context: "Codex, all time" }]),
        ]}
      />
      <UsageNote className="mt-4">{describeCoverage(histories, agent, computerLabel)}</UsageNote>
    </section>
  );
}

/** Whose work the calendar holds: an account's, or one computer's. */
function describeCoverage(
  histories: readonly UsageYearHistory[],
  agent: YearAgent,
  computerLabel: string | null,
): string {
  const labels = (scope: UsageYearHistory["scope"]) =>
    usageYearProviders(histories.filter((entry) => entry.scope === scope))
      .filter((provider) => agent === "all" || provider === agent)
      .map((provider) => USAGE_PROVIDER_LABELS[provider]);
  return [
    ...labels("local").map(
      (label) => `${label} counts the history on ${computerLabel ?? "your computer"}.`,
    ),
    ...labels("account").map((label) =>
      computerLabel === null
        ? `${label} counts your whole account, on any computer.`
        : `${label} counts the account on ${computerLabel}, across all computers.`,
    ),
  ].join(" ");
}
