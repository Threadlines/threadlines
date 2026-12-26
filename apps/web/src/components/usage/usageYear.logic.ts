import type { ServerProvider, UsageProviderKind } from "@threadlines/contracts";
import { usageWorkspace } from "@threadlines/shared/usageLimits";

import {
  deriveProviderAccountUsagePresentationForProvider,
  type ProviderAccountTokenUsagePresentation,
} from "~/lib/providerUsage";

import {
  TOKEN_ACTIVITY_DAY_MS,
  tokenActivityStartMs,
  type TokenActivityHistory,
} from "../tokenActivity.logic";
import { USAGE_PROVIDER_BY_DRIVER } from "./usageLimits.logic";
import { USAGE_PROVIDER_READING_ORDER } from "./usageView.logic";

/** The token history one agent keeps, counted once however many accounts show it. */
export interface UsageYearHistory {
  readonly provider: UsageProviderKind;
  readonly scope: ProviderAccountTokenUsagePresentation["scope"];
  readonly history: TokenActivityHistory;
  /** Its longest task in seconds, with the wording Settings uses. */
  readonly longestTask: { readonly seconds: number; readonly label: string } | null;
}

function dayMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** The first day the calendar draws, so the figures cover the days on screen and no others. */
function yearStart(today: string): string {
  return new Date(tokenActivityStartMs(dayMs(today))).toISOString().slice(0, 10);
}

/** One name per account, for the agents that report an account's whole history. */
function accountIdentity({ auth, instanceId }: ServerProvider): string {
  if (auth.accountId) return auth.accountId;
  // Codex names its account by email, and a login can work in several workspaces.
  return auth.email
    ? `${auth.email.trim().toLowerCase()}:${usageWorkspace(auth) ?? ""}`
    : instanceId;
}

/**
 * Up to a year of tokens per day, from the agents that keep one: Codex reports
 * its account, Claude Code's is read from this computer's files. Two sign-ins
 * to one account, or two that share a folder, report the same days and count
 * once. An agent last used more than a year ago has nothing to show here.
 */
export function buildUsageYearHistories(
  providers: readonly ServerProvider[],
  nowMs: number,
): readonly UsageYearHistory[] {
  const histories = new Map<string, UsageYearHistory>();
  const since = yearStart(new Date(nowMs).toISOString().slice(0, 10));
  for (const provider of providers) {
    const kind = USAGE_PROVIDER_BY_DRIVER.get(provider.driver);
    if (!provider.enabled || kind === undefined) continue;
    const history = deriveProviderAccountUsagePresentationForProvider(provider, nowMs)?.tokenUsage;
    if (!history?.buckets.some(({ startDate, tokens }) => tokens > 0 && startDate >= since)) {
      continue;
    }

    const identity =
      history.scope === "local"
        ? history.buckets.map((bucket) => `${bucket.startDate}=${bucket.tokens}`).join()
        : accountIdentity(provider);
    const key = `${kind}:${identity}`;
    const known = histories.get(key);
    // ISO instants with the same precision sort lexicographically.
    if (known && known.history.checkedAt >= history.checkedAt) continue;

    const seconds = provider.accountUsage?.tokenUsage?.summary.longestRunningTurnSec;
    const label = history.summary.find((entry) => entry.key === "longestRunningTurnSec")?.value;
    histories.set(key, {
      provider: kind,
      scope: history.scope,
      history,
      longestTask: seconds !== undefined && label !== undefined ? { seconds, label } : null,
    });
  }
  return [...histories.values()];
}

/** The agents that have a history, in the order the rest of the page lists them. */
export function usageYearProviders(
  histories: readonly UsageYearHistory[],
): readonly UsageProviderKind[] {
  return USAGE_PROVIDER_READING_ORDER.filter((provider) =>
    histories.some((entry) => entry.provider === provider),
  );
}

export interface UsageYear {
  readonly history: TokenActivityHistory;
  readonly totalTokens: number;
  /**
   * Days in a row with usage, up to today, or yesterday while today is still
   * empty. With a reading older than that, up to the day it was made.
   */
  readonly currentStreak: string;
  readonly longestStreak: string;
  readonly busiestMonth: { readonly label: string; readonly tokens: number };
  /** Codex alone keeps this. */
  readonly longestTask: string | null;
}

const MONTH_LABEL = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

function dayBefore(day: string): string {
  return new Date(dayMs(day) - TOKEN_ACTIVITY_DAY_MS).toISOString().slice(0, 10);
}

/** The first day a zero in this history means "no usage" rather than "not kept". */
function knownSince(history: TokenActivityHistory): string | null {
  if (history.coverageStartDate) return history.coverageStartDate;
  if (history.completeLifetimeHistory) return null;
  return history.buckets.map((bucket) => bucket.startDate).toSorted()[0] ?? null;
}

/**
 * Adds the chosen histories up. A day counts as known only when every one of
 * them knows it, so an agent whose older files are gone never makes a quiet
 * day out of a day it can't speak for.
 */
function mergeHistories(histories: readonly TokenActivityHistory[]): TokenActivityHistory {
  const tokensByDay = new Map<string, number>();
  for (const { buckets } of histories) {
    for (const { startDate, tokens } of buckets) {
      tokensByDay.set(startDate, (tokensByDay.get(startDate) ?? 0) + tokens);
    }
  }
  const since = histories
    .map(knownSince)
    .filter((day) => day !== null)
    .toSorted()
    .at(-1);
  const until = histories
    .map((history) => history.coverageEndDate ?? history.checkedAt.slice(0, 10))
    .toSorted()[0];
  return {
    checkedAt:
      histories
        .map((history) => history.checkedAt)
        .toSorted()
        .at(-1) ?? "",
    completeLifetimeHistory: since === undefined,
    ...(since === undefined ? {} : { coverageStartDate: since }),
    ...(until === undefined ? {} : { coverageEndDate: until }),
    buckets: [...tokensByDay]
      .map(([startDate, tokens]) => ({ startDate, tokens }))
      .toSorted((a, b) => a.startDate.localeCompare(b.startDate)),
  };
}

/** The past year of one agent, or of all of them together. Null with nothing to show. */
export function buildUsageYear(
  histories: readonly UsageYearHistory[],
  provider: UsageProviderKind | "all",
  todayMs: number,
): UsageYear | null {
  const chosen = histories.filter((entry) => provider === "all" || entry.provider === provider);
  if (chosen.length === 0) return null;
  const history = mergeHistories(chosen.map((entry) => entry.history));

  // Today by this browser's clock, or by the server's when that one is ahead.
  const today = [new Date(todayMs).toISOString(), history.checkedAt]
    .map((instant) => instant.slice(0, 10))
    .toSorted()
    .at(-1)!;
  const since = yearStart(today);
  const active = history.buckets
    .filter((bucket) => bucket.tokens > 0 && bucket.startDate <= today)
    .map((bucket) => bucket.startDate);
  const activeDays = new Set(active);

  // A run whose first day is where the history starts may be longer than it looks.
  const describeStreak = (lastDay: string): { days: number; label: string } => {
    let days = 0;
    let day = lastDay;
    while (activeDays.has(day)) {
      days += 1;
      day = dayBefore(day);
    }
    const isFloor =
      days > 0 && history.coverageStartDate !== undefined && day < history.coverageStartDate;
    return {
      days,
      label: `${days}${isFloor ? "+" : ""} ${days === 1 && !isFloor ? "day" : "days"}`,
    };
  };
  const streaks = active
    .filter(
      (day, index) =>
        // A run that ended before this year is not one of its records.
        day >= since && (active[index + 1] === undefined || dayBefore(active[index + 1]!) !== day),
    )
    .map(describeStreak);
  const longest = streaks.reduce((best, streak) => (streak.days > best.days ? streak : best), {
    days: 0,
    label: "0 days",
  });

  const months = new Map<string, number>();
  for (const { startDate, tokens } of history.buckets) {
    if (startDate < since || startDate > today) continue;
    const month = startDate.slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + tokens);
  }
  const [busiest, busiestTokens] = [...months].toSorted((a, b) => b[1] - a[1])[0] ?? [];
  if (busiest === undefined || busiestTokens === undefined) return null;

  // Days after the last reading are unknown rather than quiet.
  let lastDay = today;
  while (
    !activeDays.has(lastDay) &&
    history.coverageEndDate !== undefined &&
    lastDay > history.coverageEndDate
  ) {
    lastDay = dayBefore(lastDay);
  }

  return {
    history,
    totalTokens: [...months.values()].reduce((sum, tokens) => sum + tokens, 0),
    currentStreak: describeStreak(activeDays.has(lastDay) ? lastDay : dayBefore(lastDay)).label,
    longestStreak: longest.label,
    busiestMonth: { label: MONTH_LABEL.format(dayMs(`${busiest}-01`)), tokens: busiestTokens },
    longestTask:
      chosen
        .flatMap((entry) => (entry.longestTask ? [entry.longestTask] : []))
        .toSorted((a, b) => b.seconds - a.seconds)[0]?.label ?? null,
  };
}
