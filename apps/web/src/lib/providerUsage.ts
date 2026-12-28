import type {
  ServerProvider,
  ServerProviderAccountUsage,
  ServerProviderAccountTokenUsage,
  ServerProviderModel,
  ServerProviderRateLimitResetCredit,
  ServerProviderScopedUsageWindow,
  ServerProviderSpendControlLimit,
  ServerProviderUsageCredits,
  ServerProviderUsageLimit,
  ServerProviderUsageWindow,
} from "@threadlines/contracts";
import { usageStillSpent } from "@threadlines/shared/usageAccountSelection";
import { type UsageScope, usageScopeHoldsModel } from "@threadlines/shared/usageLimits";

/**
 * `warning` is the single "render attention affordances" signal for usage
 * bars: it folds together reached limits, the local near-limit threshold,
 * and provider-reported severity so components never re-derive it.
 */
export interface ProviderAccountUsageWindowPresentation {
  readonly key: string;
  readonly label: string;
  /**
   * The label without its window length, for compact stacks ("Fable" for
   * "Fable (weekly)"). Unset when the label is already as short as it gets.
   */
  readonly shortLabel?: string;
  readonly detail: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly reachedLimit: boolean;
  readonly warning: boolean;
  /**
   * How much of the window has passed (0-100), where a usage bar draws its
   * pace mark: usage left of the mark is on track to last until the reset.
   * Unset when the provider doesn't say how long the window is or when it
   * resets.
   */
  readonly elapsedPercent?: number;
  /**
   * The pace mark's hover text, "44% of the week has passed". Set exactly
   * when `elapsedPercent` is.
   */
  readonly paceDetail?: string;
  /** How long the window is, when the provider says. Orders the composer's usage rings. */
  readonly windowDurationMins?: number;
  /** When the window resets (epoch ms), when the provider says. */
  readonly resetsAtMs?: number;
  /**
   * Set on a window that caps one model, not the whole account (Claude's
   * per-model weekly limits): the name the provider gives it ("Fable"), its
   * period ("Weekly"), and when it resets ("resets in 3d 16h").
   */
  readonly scope?: UsageScope & {
    readonly period: string | null;
    readonly resetDetail: string | null;
  };
}

export interface ProviderAccountUsageSpendControlPresentation {
  readonly label: string;
  readonly detail: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly reachedLimit: boolean;
  readonly warning: boolean;
  readonly unlimited?: boolean;
  /** When the period resets (epoch ms), when the provider says. */
  readonly resetsAtMs?: number;
}

export interface ProviderAccountUsageBalancePresentation {
  readonly key: string;
  readonly label: string;
  /** Compact readout for dense rows (Settings), e.g. "$4.99 left". */
  readonly shortLabel: string;
  /** Full readout for cards, popovers, and the Usage page, e.g. "$4.99 left · $0.34 used". */
  readonly detail: string;
}

export interface ProviderAccountUsageResetCreditsPresentation {
  readonly availableCount: number;
  /**
   * Total unexpired banked units (available plus threshold-locked) when some
   * banked resets are not yet claimable (`bankedCount > availableCount`).
   */
  readonly bankedCount?: number;
  readonly label: string;
  /** Compact availability copy for dense rows, e.g. "4 available". */
  readonly shortLabel: string;
  readonly detail: string;
  /** Highest expiration urgency among usable credits — render attention affordances. */
  readonly expirationUrgency?: ProviderRateLimitResetCreditAttentionUrgency;
}

const RESET_CREDIT_DAY_MS = 24 * 60 * 60 * 1000;
const RESET_CREDIT_CRITICAL_EXPIRATION_MS = 2 * RESET_CREDIT_DAY_MS;
const RESET_CREDIT_SOON_EXPIRATION_MS = 7 * RESET_CREDIT_DAY_MS;

export type ProviderRateLimitResetCreditUrgency = "expired" | "critical" | "soon" | "normal";

export function providerRateLimitResetCreditExpirationUrgency(
  expiresAt: number | undefined,
  nowMs = Date.now(),
): ProviderRateLimitResetCreditUrgency {
  const expiresAtMs = normalizeResetTimestampMs(expiresAt);
  if (expiresAtMs === null) return "normal";
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs <= 0) return "expired";
  if (remainingMs < RESET_CREDIT_CRITICAL_EXPIRATION_MS) return "critical";
  if (remainingMs < RESET_CREDIT_SOON_EXPIRATION_MS) return "soon";
  return "normal";
}

export type ProviderRateLimitResetCreditAttentionUrgency = Extract<
  ProviderRateLimitResetCreditUrgency,
  "soon" | "critical"
>;

function soonestResetCreditExpirationMs(
  credits: ReadonlyArray<ServerProviderRateLimitResetCredit> | undefined,
  nowMs: number,
  includeIneligible = false,
): number | null {
  let soonest: number | null = null;
  for (const credit of credits ?? []) {
    if (credit.status !== "available" && !(includeIneligible && credit.status === "unknown")) {
      continue;
    }
    const expiresAtMs = normalizeResetTimestampMs(credit.expiresAt);
    if (expiresAtMs === null || expiresAtMs <= nowMs) continue;
    if (soonest === null || expiresAtMs < soonest) soonest = expiresAtMs;
  }
  return soonest;
}

function bankedResetCreditsCount(
  credits: ReadonlyArray<ServerProviderRateLimitResetCredit> | undefined,
  nowMs: number,
): number {
  let total = 0;
  for (const credit of credits ?? []) {
    if (credit.status !== "available" && credit.status !== "unknown") continue;
    const expiresAtMs = normalizeResetTimestampMs(credit.expiresAt);
    if (expiresAtMs !== null && expiresAtMs <= nowMs) continue;
    const units = credit.remainingCount ?? 1;
    if (Number.isInteger(units) && units > 0) total += units;
  }
  return total;
}

export function providerRateLimitResetCreditsExpirationUrgency(
  credits: ReadonlyArray<ServerProviderRateLimitResetCredit> | undefined,
  nowMs = Date.now(),
): ProviderRateLimitResetCreditAttentionUrgency | undefined {
  let highest: ProviderRateLimitResetCreditAttentionUrgency | undefined;
  for (const credit of credits ?? []) {
    if (credit.status !== "available") continue;
    const urgency = providerRateLimitResetCreditExpirationUrgency(credit.expiresAt, nowMs);
    if (urgency === "critical") return "critical";
    if (urgency === "soon") highest = "soon";
  }
  return highest;
}

export interface ProviderAccountTokenUsageBucketPresentation {
  readonly startDate: string;
  readonly label: string;
  readonly tokens: number;
  readonly tokenLabel: string;
  readonly intensityPercent: number;
}

export interface ProviderAccountTokenUsageSummaryPresentation {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

export interface ProviderAccountTokenUsagePresentation {
  readonly label: string;
  readonly checkedAt: string;
  readonly scope: "account" | "local";
  readonly coverageStartDate?: string;
  readonly coverageEndDate?: string;
  readonly completeLifetimeHistory: boolean;
  readonly summary: ReadonlyArray<ProviderAccountTokenUsageSummaryPresentation>;
  readonly buckets: ReadonlyArray<ProviderAccountTokenUsageBucketPresentation>;
}

/**
 * A provider whose limit resets can only be spent in the provider's own app.
 * Anthropic offers no public way for another app to claim a Claude reset, so
 * Threadlines links to claude.ai instead of claiming them itself.
 */
export interface ProviderExternalResetsLink {
  readonly label: string;
  readonly url: string;
}

const CLAUDE_EXTERNAL_RESETS_LINK: ProviderExternalResetsLink = {
  label: "Use on claude.ai",
  url: "https://claude.ai/settings/usage",
};

export function providerExternalResetsLink(
  usage: Pick<ServerProviderAccountUsage, "source"> | null | undefined,
): ProviderExternalResetsLink | undefined {
  return usage?.source === "claude-oauth-usage" ? CLAUDE_EXTERNAL_RESETS_LINK : undefined;
}

/**
 * What a usage surface says when the provider could not check usage just now.
 * `signIn` is set only once the provider confirmed its sign-in is gone, so a
 * surface offers Sign in for that and for nothing else.
 */
export interface ProviderAccountUsageNotice {
  readonly text: string;
  readonly signIn: boolean;
  /** Compact label for dense rows when omitted defaults to "Usage signed out" / "Usage unavailable". */
  readonly shortLabel?: string;
}

export interface ProviderAccountUsagePresentation {
  readonly label: string;
  readonly notice?: ProviderAccountUsageNotice;
  readonly balances?: ReadonlyArray<ProviderAccountUsageBalancePresentation>;
  readonly spendControl?: ProviderAccountUsageSpendControlPresentation;
  readonly extraUsage?: ProviderAccountUsageSpendControlPresentation;
  readonly resetCredits?: ProviderAccountUsageResetCreditsPresentation;
  readonly externalResets?: ProviderExternalResetsLink;
  readonly tokenUsage?: ProviderAccountTokenUsagePresentation;
  readonly windows: ReadonlyArray<ProviderAccountUsageWindowPresentation>;
  readonly reachedLimit: boolean;
  /**
   * The account is refused though its 5-hour, weekly and spending limits have room. They show as
   * reached all the same, and no reset of theirs ends it.
   */
  readonly refusedWithRoom?: true;
}

type ProviderAccountUsagePresentationProvider = Pick<
  ServerProvider,
  "accountUsage" | "auth" | "driver"
>;

function normalizeResetTimestampMs(resetsAt: number | undefined): number | null {
  if (!Number.isFinite(resetsAt) || resetsAt === undefined || resetsAt <= 0) return null;
  return resetsAt < 10_000_000_000 ? resetsAt * 1000 : resetsAt;
}

function formatRemainingDuration(untilMs: number, nowMs: number): string | null {
  const diffMinutes = Math.ceil((untilMs - nowMs) / 60_000);
  if (diffMinutes <= 0) return null;
  if (diffMinutes < 60) return `${diffMinutes}m`;

  const hours = Math.floor(diffMinutes / 60);
  const minutes = diffMinutes % 60;
  if (hours < 24) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return remainingHours > 0 ? `${days}d ${remainingHours}h` : `${days}d`;
}

/**
 * A provider checks usage every few minutes, so a reading older than this was
 * kept across failed checks and says so.
 */
const USAGE_READING_STALE_AFTER_MS = 10 * 60 * 1000;

function isUsageReadingStale(checkedAt: string | undefined, nowMs: number): boolean {
  const readAtMs = checkedAt === undefined ? Number.NaN : Date.parse(checkedAt);
  return Number.isFinite(readAtMs) && nowMs - readAtMs >= USAGE_READING_STALE_AFTER_MS;
}

/** "as of 25m ago" for a reading kept across failed checks, else null. */
function formatReadingAgeDetail(checkedAt: string | undefined, nowMs: number): string | null {
  if (checkedAt === undefined || !isUsageReadingStale(checkedAt, nowMs)) return null;
  const elapsedMinutes = Math.floor((nowMs - Date.parse(checkedAt)) / 60_000);
  if (elapsedMinutes < 60) return `as of ${elapsedMinutes}m ago`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  return elapsedHours < 24
    ? `as of ${elapsedHours}h ago`
    : `as of ${Math.floor(elapsedHours / 24)}d ago`;
}

/**
 * How much of a usage window has passed, from its length and its reset time.
 * Unset for a reading that can't be placed in its window: no length, no reset
 * time, a reset already past, or one further off than the window is long.
 */
export function usageWindowElapsedPercent(
  window: Pick<ServerProviderUsageWindow, "resetsAt" | "windowDurationMins">,
  nowMs: number,
): number | undefined {
  const resetMs = normalizeResetTimestampMs(window.resetsAt);
  const minutes = window.windowDurationMins;
  if (resetMs === null || minutes === undefined || minutes <= 0) return undefined;
  const durationMs = minutes * 60_000;
  const remainingMs = resetMs - nowMs;
  if (remainingMs <= 0 || remainingMs > durationMs) return undefined;
  return Math.round((1 - remainingMs / durationMs) * 1000) / 10;
}

/**
 * Short session windows (such as 5h) are used in bursts, so the "ahead of pace"
 * label applies only to weekly (and longer) windows while the pace mark itself
 * shows on every window whose length is known.
 */
const MIN_AHEAD_OF_PACE_WINDOW_MINS = 7 * 24 * 60;

/** "the week", "the day", "the 5-hour window": the span a pace mark measures. */
function formatUsageWindowSpan(minutes: number): string {
  if (minutes === 10_080) return "the week";
  if (minutes === 1_440) return "the day";
  if (minutes % 1_440 === 0) return `the ${minutes / 1_440}-day window`;
  if (minutes % 60 === 0) return `the ${minutes / 60}-hour window`;
  return `the ${minutes}-minute window`;
}

/** "44% of the week has passed", for the pace mark's hover text. */
function formatUsagePaceDetail(
  window: Pick<ServerProviderUsageWindow, "windowDurationMins">,
  elapsedPercent: number | undefined,
): string | null {
  const minutes = window.windowDurationMins;
  if (elapsedPercent === undefined || minutes === undefined) return null;
  return `${Math.round(elapsedPercent)}% of ${formatUsageWindowSpan(minutes)} has passed`;
}

/** The pace fields of a window presentation: both or neither. */
function usagePaceFields(
  window: Pick<ServerProviderUsageWindow, "windowDurationMins">,
  elapsedPercent: number | undefined,
): Pick<ProviderAccountUsageWindowPresentation, "elapsedPercent" | "paceDetail"> {
  const paceDetail = formatUsagePaceDetail(window, elapsedPercent);
  return elapsedPercent !== undefined && paceDetail !== null ? { elapsedPercent, paceDetail } : {};
}

/**
 * How far usage may run past the pace mark before the detail says so, in
 * percentage points. Keeps a bar sitting on its mark, or one early in its
 * window, from flagging every small burst.
 */
const AHEAD_OF_PACE_MARGIN_PERCENT = 5;

/** "ahead of pace" when a weekly (or longer) window is on track to run out before the reset. */
function formatPaceDetail(
  window: Pick<ServerProviderUsageWindow, "windowDurationMins">,
  usedPercent: number,
  elapsedPercent: number | undefined,
): string | null {
  if (
    elapsedPercent === undefined ||
    window.windowDurationMins === undefined ||
    window.windowDurationMins < MIN_AHEAD_OF_PACE_WINDOW_MINS
  ) {
    return null;
  }
  return usedPercent - elapsedPercent >= AHEAD_OF_PACE_MARGIN_PERCENT ? "ahead of pace" : null;
}

function formatResetDetail(resetsAt: number | undefined, nowMs: number): string | null {
  const resetMs = normalizeResetTimestampMs(resetsAt);
  if (resetMs === null) return null;

  const remaining = formatRemainingDuration(resetMs, nowMs);
  return remaining === null ? "resets now" : `resets in ${remaining}`;
}

function selectProviderUsageLimit(
  usage: ServerProviderAccountUsage,
): ServerProviderUsageLimit | null {
  if (usage.primaryLimitId) {
    const primaryLimit = usage.limits.find((limit) => limit.limitId === usage.primaryLimitId);
    if (primaryLimit) return primaryLimit;
  }
  return (
    usage.limits.find((limit) => limit.limitId === "codex") ??
    usage.limits.find((limit) => limit.primary || limit.secondary) ??
    usage.limits[0] ??
    null
  );
}

/**
 * The one usage figure a compact surface shows for an account: its spend
 * control when it has one, else whichever window is closest to its limit, so
 * an account with an exhausted 5-hour window never reads as having room.
 */
export function headlineUsageMeter(
  usage: Pick<ProviderAccountUsagePresentation, "spendControl" | "windows">,
): ProviderAccountUsageSpendControlPresentation | ProviderAccountUsageWindowPresentation | null {
  if (usage.spendControl && !usage.spendControl.unlimited) {
    return usage.spendControl;
  }
  return usage.windows.reduce<ProviderAccountUsageWindowPresentation | null>(
    (worst, window) => (worst === null || window.usedPercent > worst.usedPercent ? window : worst),
    null,
  );
}

/** One line of a compact usage stack: a short label and how full that limit is. */
export interface ProviderUsageMeterLine {
  readonly key: string;
  readonly label: string;
  /** "29% used · resets in 2h 5m", for the hover. */
  readonly detail: string;
  readonly usedPercent: number;
  readonly warning: boolean;
  /** Covers the whole account (spend control, 5h, Weekly) rather than one model. */
  readonly accountWide: boolean;
}

/** How many lines a compact usage stack shows before it starts dropping the emptiest. */
export const COMPACT_USAGE_METER_LIMIT = 4;

/**
 * Every limit an account reports, for a surface with room for a short stack
 * (a Providers row): the spend control when there is one, then each window in
 * the provider's order. Where `headlineUsageMeter` answers "how close am I to
 * any limit", this answers "where do I stand on each one".
 *
 * Past `limit` lines the emptiest scoped ones are dropped. The account-wide
 * lines (spend control, 5h, Weekly) always stay: a reader expects to find them.
 */
export function compactUsageMeters(
  usage: Pick<ProviderAccountUsagePresentation, "spendControl" | "windows">,
  limit: number = COMPACT_USAGE_METER_LIMIT,
): ReadonlyArray<ProviderUsageMeterLine> {
  // A short label two windows share ("Gemini" for its 5h and weekly limits)
  // keeps its period, so the lines stay apart.
  const shortLabelCounts = new Map<string, number>();
  for (const window of usage.windows) {
    if (window.shortLabel === undefined) continue;
    shortLabelCounts.set(window.shortLabel, (shortLabelCounts.get(window.shortLabel) ?? 0) + 1);
  }
  const lines: ReadonlyArray<ProviderUsageMeterLine> = [
    ...(usage.spendControl && !usage.spendControl.unlimited
      ? [
          {
            key: "spend-control",
            label: usage.spendControl.label,
            detail: usage.spendControl.detail,
            usedPercent: usage.spendControl.usedPercent,
            warning: usage.spendControl.warning,
            accountWide: true,
          },
        ]
      : []),
    ...usage.windows.map((window) => ({
      key: window.key,
      label:
        window.shortLabel !== undefined && shortLabelCounts.get(window.shortLabel) === 1
          ? window.shortLabel
          : window.label,
      detail: window.detail,
      usedPercent: window.usedPercent,
      warning: window.warning,
      accountWide: window.key === "primary" || window.key === "secondary",
    })),
  ];
  if (lines.length <= limit) return lines;
  const kept = new Set(lines.filter((line) => line.accountWide));
  const scopedFullestFirst = lines
    .filter((line) => !line.accountWide)
    .toSorted((a, b) => b.usedPercent - a.usedPercent);
  for (const line of scopedFullestFirst) {
    if (kept.size >= limit) break;
    kept.add(line);
  }
  return lines.filter((line) => kept.has(line));
}

/** Usage at or above this is "near limit": bars turn amber and the composer dot appears. */
export const USAGE_WARNING_THRESHOLD_PERCENT = 75;

/**
 * Fill color for a usage meter. Below the warning threshold the caller keeps
 * its neutral fill (`undefined`). From the threshold up, the color blends from
 * the warning amber into the destructive red, fully red at 100%. A warning
 * raised below the threshold (provider-reported severity) stays amber.
 */
export function usageMeterColor(usedPercent: number, warning: boolean): string | undefined {
  if (!warning) return undefined;
  const span = 100 - USAGE_WARNING_THRESHOLD_PERCENT;
  const progress = Math.max(0, Math.min(1, (usedPercent - USAGE_WARNING_THRESHOLD_PERCENT) / span));
  const redPercent = Math.round(progress * 100);
  return `color-mix(in oklab, var(--color-destructive) ${redPercent}%, var(--color-warning))`;
}

/** One ring of the composer meter: a limit that counts for the model the next message goes to. */
export interface ComposerUsageRing {
  /** "spend-control", "account-limit", or the window's key. */
  readonly key: string;
  readonly label: string;
  /** How far round the ring is filled: 100 once the limit is reached. */
  readonly usedPercent: number;
  readonly warning: boolean;
  readonly reachedLimit: boolean;
  /**
   * How much of the window has passed (0-100), where the ring draws its pace
   * mark. Unset for a spend control or when the window's length is unknown.
   */
  readonly elapsedPercent?: number;
}

/**
 * The pace notch on one usage ring, in the ring's own angle (0 at the start of
 * the fill, clockwise): a plain transparent cut through the ring so nothing
 * painted clashes with the ring colors or adjacent rings.
 */
export interface UsageRingPaceMark {
  /** Where the notch sits, in radians from the start of the ring. */
  readonly angle: number;
  /** How wide the cut through the ring is, in viewBox units. */
  readonly cutWidth: number;
}

/** Width of the notch cut through a ring, per unit of its stroke width. */
const PACE_NOTCH_CUT_RATIO = 0.55;

/**
 * Where a ring of `strokeWidth` draws its pace notch, or null when the
 * window's elapsed pace is unknown (or at exact 0% / 100%). Clashes near the
 * fill end stay visible so users can still read the notch when right on pace.
 */
export function usageRingPaceMark(
  ring: Pick<ComposerUsageRing, "elapsedPercent">,
  strokeWidth: number,
): UsageRingPaceMark | null {
  const elapsed = ring.elapsedPercent;
  if (elapsed === undefined || elapsed <= 0 || elapsed >= 100) {
    return null;
  }
  return {
    angle: (2 * Math.PI * elapsed) / 100,
    cutWidth: PACE_NOTCH_CUT_RATIO * strokeWidth,
  };
}

/** The most rings the composer meter draws inside its 24px circle. */
export const COMPOSER_USAGE_RING_LIMIT = 3;

export interface ComposerUsageRings {
  /** Outermost first: the longest limit outside, the model's own cap innermost. */
  readonly rings: ReadonlyArray<ComposerUsageRing>;
  /** Windows that count for the model, in the provider's order. */
  readonly applicableWindows: ReadonlyArray<ProviderAccountUsageWindowPresentation>;
  /** Another model's own caps, which a message to this model doesn't spend. */
  readonly otherModelWindows: ReadonlyArray<ProviderAccountUsageWindowPresentation>;
}

/**
 * A scoped window named for a period rather than a model covers the whole
 * account: OpenCode Go reports its monthly meter as a scoped "Monthly" window.
 */
const PERIOD_SCOPE_NAME =
  /^(?:hourly|daily|weekly|monthly|yearly|annual|\d+\s*(?:h|d|hours?|days?))$/i;

function isAccountWideUsageWindow(window: ProviderAccountUsageWindowPresentation): boolean {
  const scope = window.scope;
  return (
    scope === undefined || (scope.models === undefined && PERIOD_SCOPE_NAME.test(scope.name.trim()))
  );
}

/** Ring order: a spend control first (a month or more), then by window length, longest first. */
function ringLengthMins(window: ProviderAccountUsageWindowPresentation): number {
  if (window.windowDurationMins !== undefined) return window.windowDurationMins;
  // Codex and Claude report 5h as primary and the week as secondary.
  if (window.key === "secondary") return 10_080;
  if (window.key === "primary") return 300;
  return 0;
}

/**
 * The usage rings the composer meter draws for the model the next message
 * goes to (`modelNames`: its display name, short name, slug and aliases).
 * Limits on the whole account always count; a model's own cap counts only for
 * that model. With no names given, every window counts.
 *
 * The rings go outermost first: the spend control, then account-wide windows
 * longest first, then the model's own caps. Past three, reached and warning
 * limits are kept first. An account reported out with nothing to draw gets one
 * full ring, so it never reads as having room.
 */
export function composerUsageRings(
  usage: ProviderAccountUsagePresentation | null | undefined,
  modelNames: ReadonlyArray<string> = [],
): ComposerUsageRings {
  if (!usage) return { rings: [], applicableWindows: [], otherModelWindows: [] };
  const names = modelNames.filter((name) => name.trim().length > 0);
  const applies = (window: ProviderAccountUsageWindowPresentation) =>
    isAccountWideUsageWindow(window) ||
    names.length === 0 ||
    names.some((name) => usageScopeHoldsModel(window.scope!, name));
  const applicableWindows = usage.windows.filter(applies);
  const otherModelWindows = usage.windows.filter((window) => !applies(window));

  type Candidate = ComposerUsageRing & { readonly order: number };
  const candidates: Candidate[] = [];
  const spendControl = usage.spendControl;
  if (spendControl && (!spendControl.unlimited || spendControl.reachedLimit)) {
    candidates.push({
      key: "spend-control",
      label: spendControl.label,
      usedPercent: spendControl.reachedLimit ? 100 : spendControl.usedPercent,
      warning: spendControl.warning || spendControl.reachedLimit,
      reachedLimit: spendControl.reachedLimit,
      order: candidates.length,
    });
  }
  const accountWide = applicableWindows.filter(isAccountWideUsageWindow);
  const modelOwn = applicableWindows.filter((window) => !isAccountWideUsageWindow(window));
  const byLengthDesc = (
    a: ProviderAccountUsageWindowPresentation,
    b: ProviderAccountUsageWindowPresentation,
  ) => ringLengthMins(b) - ringLengthMins(a);
  for (const window of [
    ...accountWide.toSorted(byLengthDesc),
    ...modelOwn.toSorted(byLengthDesc),
  ]) {
    candidates.push({
      key: window.key,
      label: window.label,
      usedPercent: window.reachedLimit ? 100 : window.usedPercent,
      warning: window.warning,
      reachedLimit: window.reachedLimit,
      ...(window.elapsedPercent !== undefined ? { elapsedPercent: window.elapsedPercent } : {}),
      order: candidates.length,
    });
  }

  if (candidates.length === 0) {
    // Out with nothing to draw (Codex can say so with no windows). Another
    // model's own cap being reached is not this model being out.
    const otherModelReached = otherModelWindows.some((window) => window.reachedLimit);
    const accountOut = usage.reachedLimit && !otherModelReached;
    return {
      rings: accountOut
        ? [
            {
              key: "account-limit",
              label: "Limit reached",
              usedPercent: 100,
              warning: true,
              reachedLimit: true,
            },
          ]
        : [],
      applicableWindows,
      otherModelWindows,
    };
  }

  const kept =
    candidates.length <= COMPOSER_USAGE_RING_LIMIT
      ? candidates
      : candidates
          .toSorted(
            (a, b) =>
              Number(b.reachedLimit) - Number(a.reachedLimit) ||
              Number(b.warning) - Number(a.warning) ||
              a.order - b.order,
          )
          .slice(0, COMPOSER_USAGE_RING_LIMIT)
          .toSorted((a, b) => a.order - b.order);
  return {
    rings: kept.map(({ order: _order, ...ring }) => ring),
    applicableWindows,
    otherModelWindows,
  };
}

function hasReachedUsageWindow(window: ServerProviderUsageWindow): boolean {
  return window.usedPercent >= 100 || window.remainingPercent <= 0;
}

function isSpendControlClearedByNewerFalse(
  parentLimit: Pick<
    ServerProviderUsageLimit,
    "spendControlReached" | "spendControlCheckedAt" | "individualLimit"
  >,
): boolean {
  if (parentLimit.spendControlReached !== false) return false;
  const reachedMs =
    parentLimit.spendControlCheckedAt === undefined
      ? Number.NaN
      : Date.parse(parentLimit.spendControlCheckedAt);
  if (!Number.isFinite(reachedMs)) return false;
  const individualMs =
    parentLimit.individualLimit?.checkedAt === undefined
      ? Number.NaN
      : Date.parse(parentLimit.individualLimit.checkedAt);
  return !Number.isFinite(individualMs) || reachedMs > individualMs;
}

function hasReachedSpendControlLimit(
  limit: ServerProviderSpendControlLimit,
  parentLimit?: Pick<
    ServerProviderUsageLimit,
    "spendControlReached" | "spendControlCheckedAt" | "individualLimit"
  >,
): boolean {
  if (parentLimit && isSpendControlClearedByNewerFalse(parentLimit)) {
    return false;
  }
  if (parentLimit?.spendControlReached === true || limit.reached === true) {
    return true;
  }
  if (limit.unlimited === true) {
    return false;
  }
  return limit.remainingPercent <= 0;
}

function formatUsageWindowDurationLabel(
  window: ServerProviderUsageWindow,
  fallback: string,
): string {
  const minutes = window.windowDurationMins;
  if (!Number.isFinite(minutes) || minutes === undefined || minutes <= 0) return fallback;
  if (minutes === 300) return "5h";
  if (minutes === 1_440) return "Daily";
  if (minutes === 10_080) return "Weekly";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function formatBlockingLimitLabel(label: string): string {
  return label.toLowerCase();
}

function formatBlockedByLimitDetail(blockingLimitLabels: ReadonlyArray<string>): string | null {
  const uniqueLabels = [...new Set(blockingLimitLabels)]
    .map(formatBlockingLimitLabel)
    .filter((label) => label.length > 0);
  if (uniqueLabels.length === 0) return null;
  if (uniqueLabels.length === 1) return `blocked by ${uniqueLabels[0]} limit`;
  if (uniqueLabels.length === 2) {
    return `blocked by ${uniqueLabels[0]} and ${uniqueLabels[1]} limits`;
  }
  return `blocked by ${uniqueLabels.length} limits`;
}

function formatUsageWindowPresentation(
  key: ProviderAccountUsageWindowPresentation["key"],
  window: ServerProviderUsageWindow,
  label: string,
  reachedLimit: boolean,
  blockingLimitLabels: ReadonlyArray<string>,
  nowMs: number,
): ProviderAccountUsageWindowPresentation {
  const usedPercent = Math.max(0, Math.min(100, window.usedPercent));
  const remainingPercent = Math.max(0, Math.min(100, window.remainingPercent));
  const windowReachedLimit = reachedLimit || usedPercent >= 100 || remainingPercent <= 0;
  const resetDetail = formatResetDetail(window.resetsAt, nowMs);
  const blockedByLimitDetail = windowReachedLimit
    ? null
    : formatBlockedByLimitDetail(blockingLimitLabels);
  const elapsedPercent = usageWindowElapsedPercent(window, nowMs);
  const detailParts = [
    windowReachedLimit ? "limit reached" : `${usedPercent}% used`,
    // Pace stops mattering once this limit or another one is the blocker.
    windowReachedLimit || blockedByLimitDetail
      ? null
      : formatPaceDetail(window, usedPercent, elapsedPercent),
    blockedByLimitDetail,
    resetDetail,
    formatReadingAgeDetail(window.checkedAt, nowMs),
  ].filter((part): part is string => Boolean(part));

  return {
    key,
    label,
    detail: detailParts.join(" · "),
    usedPercent,
    remainingPercent,
    reachedLimit: windowReachedLimit,
    warning: windowReachedLimit || usedPercent >= USAGE_WARNING_THRESHOLD_PERCENT,
    ...usagePaceFields(window, elapsedPercent),
    ...usageWindowDurationField(window),
    ...resetField(window.resetsAt),
  };
}

function resetField(resetsAt: number | undefined): { readonly resetsAtMs?: number } {
  const resetsAtMs = normalizeResetTimestampMs(resetsAt);
  return resetsAtMs === null ? {} : { resetsAtMs };
}

function usageWindowDurationField(
  window: Pick<ServerProviderUsageWindow, "windowDurationMins">,
): Pick<ProviderAccountUsageWindowPresentation, "windowDurationMins"> {
  const minutes = window.windowDurationMins;
  return minutes !== undefined && minutes > 0 ? { windowDurationMins: minutes } : {};
}

/**
 * Scoped windows only constrain part of the account's usage (e.g. one
 * model's weekly cap), so a reached scoped limit never marks sibling
 * windows as blocked. Provider-reported severity feeds the warning signal
 * ahead of the local threshold.
 */
function formatScopedUsageWindowPresentation(
  window: ServerProviderScopedUsageWindow,
  index: number,
  nowMs: number,
): ProviderAccountUsageWindowPresentation {
  const usedPercent = Math.max(0, Math.min(100, window.usedPercent));
  const remainingPercent = Math.max(0, Math.min(100, window.remainingPercent));
  const reachedLimit = usedPercent >= 100 || remainingPercent <= 0;
  const severityWarning = window.severity !== undefined && window.severity !== "normal";
  const resetDetail = formatResetDetail(window.resetsAt, nowMs);
  const durationLabel = formatUsageWindowDurationLabel(window, "");
  const elapsedPercent = usageWindowElapsedPercent(window, nowMs);
  const detailParts = [
    reachedLimit ? "limit reached" : `${usedPercent}% used`,
    reachedLimit ? null : formatPaceDetail(window, usedPercent, elapsedPercent),
    resetDetail,
    formatReadingAgeDetail(window.checkedAt, nowMs),
  ].filter((part): part is string => Boolean(part));

  return {
    key: `scoped-${index}`,
    label: durationLabel
      ? `${window.scopeLabel} (${durationLabel.toLowerCase()})`
      : window.scopeLabel,
    ...(durationLabel ? { shortLabel: window.scopeLabel } : {}),
    detail: detailParts.join(" · "),
    usedPercent,
    remainingPercent,
    reachedLimit,
    warning: reachedLimit || severityWarning || usedPercent >= USAGE_WARNING_THRESHOLD_PERCENT,
    ...usagePaceFields(window, elapsedPercent),
    ...usageWindowDurationField(window),
    ...resetField(window.resetsAt),
    scope: {
      name: window.scopeLabel,
      ...(window.scopeModels ? { models: window.scopeModels } : {}),
      ...(window.scopeExcludes ? { excludes: window.scopeExcludes } : {}),
      period: durationLabel || null,
      resetDetail,
    },
  };
}

function formatSpendControlPresentation(
  limit: ServerProviderSpendControlLimit,
  reachedLimit: boolean,
  blockingLimitLabels: ReadonlyArray<string>,
  nowMs: number,
  label = "Monthly",
  clearedByNewerFalse = false,
): ProviderAccountUsageSpendControlPresentation {
  const resetDetail = formatResetDetail(limit.resetsAt, nowMs);
  const readingAgeDetail = formatReadingAgeDetail(limit.checkedAt, nowMs);

  if (limit.unlimited === true) {
    const spendControlReachedLimit =
      !clearedByNewerFalse && (reachedLimit || limit.reached === true);
    const blockedByLimitDetail = spendControlReachedLimit
      ? null
      : formatBlockedByLimitDetail(blockingLimitLabels);
    const detailParts = [
      `${limit.used} used`,
      spendControlReachedLimit ? "limit reached" : "no cap",
      blockedByLimitDetail,
      resetDetail,
      readingAgeDetail,
    ].filter((part): part is string => Boolean(part));

    return {
      label,
      detail: detailParts.join(" - "),
      usedPercent: spendControlReachedLimit ? 100 : 0,
      remainingPercent: spendControlReachedLimit ? 0 : 100,
      reachedLimit: spendControlReachedLimit,
      warning: spendControlReachedLimit,
      unlimited: true,
      ...resetField(limit.resetsAt),
    };
  }

  const remainingPercent = Math.max(0, Math.min(100, limit.remainingPercent));
  const measuredUsedPercent = Math.max(0, 100 - remainingPercent);
  const spendControlReachedLimit =
    !clearedByNewerFalse &&
    (reachedLimit || limit.reached === true || measuredUsedPercent >= 100 || remainingPercent <= 0);
  const displayUsedPercent = spendControlReachedLimit ? 100 : measuredUsedPercent;
  const blockedByLimitDetail = spendControlReachedLimit
    ? null
    : formatBlockedByLimitDetail(blockingLimitLabels);
  const detailParts = [
    `${limit.used} used of ${limit.limit}`,
    spendControlReachedLimit ? "limit reached" : `${measuredUsedPercent}% used`,
    blockedByLimitDetail,
    resetDetail,
    readingAgeDetail,
  ].filter((part): part is string => Boolean(part));

  return {
    label,
    detail: detailParts.join(" - "),
    usedPercent: displayUsedPercent,
    remainingPercent,
    reachedLimit: spendControlReachedLimit,
    warning: spendControlReachedLimit || displayUsedPercent >= USAGE_WARNING_THRESHOLD_PERCENT,
    ...resetField(limit.resetsAt),
  };
}

function formatCreditsBalancesPresentation(
  credits: ServerProviderUsageCredits | undefined,
  nowMs: number,
): ReadonlyArray<ProviderAccountUsageBalancePresentation> {
  if (!credits) return [];
  const readingAgeDetail = formatReadingAgeDetail(credits.checkedAt, nowMs);
  const balances: Array<ProviderAccountUsageBalancePresentation> = [];

  if (credits.hasCredits && credits.unlimited) {
    const detailParts = [
      "Unlimited",
      credits.used ? `${credits.used} used` : null,
      readingAgeDetail,
    ].filter((part): part is string => Boolean(part));
    balances.push({
      key: "credits",
      label: "Credits",
      shortLabel: "Unlimited",
      detail: detailParts.join(" · "),
    });
  } else if (
    credits.balance !== undefined &&
    (credits.hasCredits || credits.used !== undefined || credits.balance.startsWith("$"))
  ) {
    const detailParts = [
      `${credits.balance} left`,
      credits.used ? `${credits.used} used` : null,
      readingAgeDetail,
    ].filter((part): part is string => Boolean(part));
    balances.push({
      key: "credits",
      label: "Credits",
      shortLabel: `${credits.balance} left`,
      detail: detailParts.join(" · "),
    });
  }

  if (credits.tokenPassBalance !== undefined) {
    const detailParts = [
      `${credits.tokenPassBalance} left`,
      formatResetDetail(credits.tokenPassResetsAt, nowMs),
      readingAgeDetail,
    ].filter((part): part is string => Boolean(part));
    balances.push({
      key: "token-pass",
      label: "Token Pass",
      shortLabel: `${credits.tokenPassBalance} left`,
      detail: detailParts.join(" · "),
    });
  }

  return balances;
}

function formatResetCreditsPresentation(
  usage: ServerProviderAccountUsage,
  nowMs: number,
): ProviderAccountUsageResetCreditsPresentation | undefined {
  const availableCount =
    usage.rateLimitResetCredits?.availableCount ??
    (usage.source === "codex-rate-limits" ? 0 : undefined);
  if (availableCount === undefined || !Number.isInteger(availableCount) || availableCount < 0) {
    return undefined;
  }

  const credits = usage.rateLimitResetCredits?.credits;
  const bankedCount = Math.max(availableCount, bankedResetCreditsCount(credits, nowMs));
  const expirationUrgency = providerRateLimitResetCreditsExpirationUrgency(credits, nowMs);
  const soonestExpirationMs = soonestResetCreditExpirationMs(
    credits,
    nowMs,
    availableCount === 0 && bankedCount > 0,
  );
  const nextExpiration =
    soonestExpirationMs === null ? null : formatRemainingDuration(soonestExpirationMs, nowMs);

  if (availableCount === 0 && bankedCount > 0) {
    return {
      availableCount,
      bankedCount,
      label: `${bankedCount} banked · 0 available`,
      shortLabel: `${bankedCount} banked`,
      detail: nextExpiration ? `next expires in ${nextExpiration}` : "use more quota to unlock",
    };
  }

  return {
    availableCount,
    ...(bankedCount > availableCount ? { bankedCount } : {}),
    label: availableCount === 1 ? "1 reset available" : `${availableCount} resets available`,
    shortLabel: availableCount <= 0 ? "None available" : `${availableCount} available`,
    detail: nextExpiration ? `next expires in ${nextExpiration}` : "expiration dates unavailable",
    ...(expirationUrgency ? { expirationUrgency } : {}),
  };
}

/** The smallest change each size of token count shows, matching the format below. */
function tokenCountDisplayStep(value: number): number {
  if (value < 1_000) return 1;
  if (value < 10_000) return 100;
  if (value < 1_000_000) return 1_000;
  if (value < 1_000_000_000) return 100_000;
  return value < 10_000_000_000 ? 10_000_000 : 100_000_000;
}

/**
 * A token count for display. `roundDown` is for a floor ("at least"): the
 * shown number must not exceed what was counted.
 */
export function formatProviderTokenCount(
  rawValue: number | undefined,
  options?: { readonly roundDown?: boolean },
): string | null {
  if (rawValue === undefined || !Number.isFinite(rawValue) || rawValue < 0) return null;
  const value = options?.roundDown
    ? Math.floor(rawValue / tokenCountDisplayStep(rawValue)) * tokenCountDisplayStep(rawValue)
    : rawValue;
  if (value < 1_000) return `${Math.round(value)}`;
  if (value < 10_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
  if (value < 1_000_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
  const billionPrecision = value < 10_000_000_000 ? 2 : 1;
  return `${(value / 1_000_000_000).toFixed(billionPrecision).replace(/\.?0+$/, "")}B`;
}

function formatDurationSeconds(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  const seconds = Math.round(value);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) {
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function formatDayCount(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  return rounded === 1 ? "1d" : `${rounded}d`;
}

function formatUsageBucketLabel(startDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(startDate);
  if (!match) return startDate;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function formatTokenUsagePresentation(
  usage: ServerProviderAccountTokenUsage | undefined,
): ProviderAccountTokenUsagePresentation | undefined {
  if (!usage) return undefined;

  const reportedLifetimeTokens = usage.summary.lifetimeTokens;
  const bucketLifetimeTokens = usage.dailyBuckets.reduce(
    (total, bucket) => total + bucket.tokens,
    0,
  );
  const peakTokens = Math.max(0, ...usage.dailyBuckets.map((bucket) => bucket.tokens));
  const buckets = usage.dailyBuckets.map((bucket) => ({
    startDate: bucket.startDate,
    label: formatUsageBucketLabel(bucket.startDate),
    tokens: bucket.tokens,
    tokenLabel: formatProviderTokenCount(bucket.tokens) ?? "0",
    intensityPercent:
      peakTokens > 0 ? Math.max(6, Math.round((bucket.tokens / peakTokens) * 100)) : 0,
  }));

  const summary: ProviderAccountTokenUsageSummaryPresentation[] = [];
  const lifetimeTokens = formatProviderTokenCount(usage.summary.lifetimeTokens);
  if (lifetimeTokens) {
    summary.push({
      key: "lifetimeTokens",
      label: usage.scope === "local" ? "Tracked tokens" : "Lifetime tokens",
      value: lifetimeTokens,
    });
  }
  const peakDailyTokens = formatProviderTokenCount(usage.summary.peakDailyTokens);
  if (peakDailyTokens) {
    summary.push({ key: "peakDailyTokens", label: "Peak tokens", value: peakDailyTokens });
  }
  const longestTurn = formatDurationSeconds(usage.summary.longestRunningTurnSec);
  if (longestTurn) {
    summary.push({ key: "longestRunningTurnSec", label: "Longest task", value: longestTurn });
  }
  const currentStreak = formatDayCount(usage.summary.currentStreakDays);
  if (currentStreak) {
    summary.push({ key: "currentStreakDays", label: "Current streak", value: currentStreak });
  }
  const longestStreak = formatDayCount(usage.summary.longestStreakDays);
  if (longestStreak) {
    summary.push({ key: "longestStreakDays", label: "Longest streak", value: longestStreak });
  }

  if (summary.length === 0 && buckets.length === 0) return undefined;
  return {
    label: usage.scope === "local" ? "Local token activity" : "Token history",
    checkedAt: usage.checkedAt,
    scope: usage.scope ?? "account",
    ...(usage.coverageStartDate ? { coverageStartDate: usage.coverageStartDate } : {}),
    ...(usage.coverageEndDate ? { coverageEndDate: usage.coverageEndDate } : {}),
    completeLifetimeHistory:
      usage.completeLifetimeHistory ??
      (reportedLifetimeTokens !== undefined && bucketLifetimeTokens === reportedLifetimeTokens),
    summary,
    buckets,
  };
}

const PROVIDER_USAGE_SOURCE_LABELS: Record<ServerProviderAccountUsage["source"], string> = {
  "codex-rate-limits": "Codex usage",
  "claude-oauth-usage": "Claude usage",
  "muse-subscription-usage": "Muse Code usage",
  "grok-billing": "Grok usage",
};

export function deriveProviderAccountUsagePresentation(
  usage: ServerProviderAccountUsage | undefined,
  nowMs: number = Date.now(),
): ProviderAccountUsagePresentation | null {
  if (!usage || !(usage.source in PROVIDER_USAGE_SOURCE_LABELS)) return null;

  const resetCredits = formatResetCreditsPresentation(usage, nowMs);
  const tokenUsage = formatTokenUsagePresentation(usage.tokenUsage);
  const limit = selectProviderUsageLimit(usage);
  if (!limit) {
    return resetCredits || tokenUsage
      ? {
          label: PROVIDER_USAGE_SOURCE_LABELS[usage.source],
          ...(resetCredits ? { resetCredits } : {}),
          ...(tokenUsage ? { tokenUsage } : {}),
          windows: [],
          reachedLimit: false,
        }
      : null;
  }

  const reachedLimit = Boolean(limit.rateLimitReachedType);
  const windowInputs = [
    ...(limit.primary
      ? [
          {
            key: "primary" as const,
            label: formatUsageWindowDurationLabel(limit.primary, "5h"),
            window: limit.primary,
          },
        ]
      : []),
    ...(limit.secondary
      ? [
          {
            key: "secondary" as const,
            label: formatUsageWindowDurationLabel(limit.secondary, "Weekly"),
            window: limit.secondary,
          },
        ]
      : []),
  ];
  const spendControlLabel = limit.individualLimit?.label ?? "Monthly";
  const clearedSpendControl = isSpendControlClearedByNewerFalse(limit);
  const spendControlReachedLimit = limit.individualLimit
    ? hasReachedSpendControlLimit(limit.individualLimit, limit)
    : limit.spendControlReached === true;
  const reachedLimitLabels = [
    ...windowInputs
      .filter((input) => hasReachedUsageWindow(input.window))
      .map((input) => input.label),
    ...(spendControlReachedLimit ? [spendControlLabel] : []),
  ];
  const useProviderLevelLimitFallback =
    (reachedLimit || limit.spendControlReached === true) && reachedLimitLabels.length === 0;
  const windows = [
    ...windowInputs.map((input) => {
      const windowReachedLimit = hasReachedUsageWindow(input.window);
      return formatUsageWindowPresentation(
        input.key,
        input.window,
        input.label,
        useProviderLevelLimitFallback || windowReachedLimit,
        windowReachedLimit ? [] : reachedLimitLabels,
        nowMs,
      );
    }),
    ...(limit.scoped ?? []).map((scopedWindow, index) =>
      formatScopedUsageWindowPresentation(scopedWindow, index, nowMs),
    ),
  ];
  const balances = formatCreditsBalancesPresentation(limit.credits, nowMs);
  const spendControl = limit.individualLimit
    ? formatSpendControlPresentation(
        limit.individualLimit,
        useProviderLevelLimitFallback || spendControlReachedLimit,
        spendControlReachedLimit ? [] : reachedLimitLabels,
        nowMs,
        spendControlLabel,
        clearedSpendControl,
      )
    : limit.spendControlReached === true
      ? {
          label: spendControlLabel,
          detail: "limit reached",
          usedPercent: 100,
          remainingPercent: 0,
          reachedLimit: true,
          warning: true,
        }
      : undefined;
  const extraUsage = limit.extraUsage
    ? formatSpendControlPresentation(
        limit.extraUsage,
        limit.extraUsage.reached === true,
        [],
        nowMs,
        limit.extraUsage.label ?? "Extra usage",
      )
    : undefined;
  if (
    windows.length === 0 &&
    balances.length === 0 &&
    !spendControl &&
    !extraUsage &&
    !resetCredits &&
    !tokenUsage &&
    // An account reported out with no numbers still says so.
    !reachedLimit
  ) {
    return null;
  }
  const externalResets = providerExternalResetsLink(usage);

  return {
    label: limit.limitName ?? PROVIDER_USAGE_SOURCE_LABELS[usage.source],
    ...(balances.length > 0 ? { balances } : {}),
    ...(spendControl ? { spendControl } : {}),
    ...(extraUsage ? { extraUsage } : {}),
    ...(resetCredits ? { resetCredits } : {}),
    ...(externalResets ? { externalResets } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
    windows,
    reachedLimit:
      reachedLimit ||
      spendControlReachedLimit ||
      Boolean(spendControl?.reachedLimit) ||
      windows.some((window) => window.reachedLimit),
    ...(useProviderLevelLimitFallback ? { refusedWithRoom: true as const } : {}),
  };
}

function hasStaleUsageReading(
  usage: ServerProviderAccountUsage | undefined,
  nowMs: number,
): boolean {
  const limit = usage ? selectProviderUsageLimit(usage) : null;
  if (!limit) return false;
  return [
    limit.primary,
    limit.secondary,
    limit.individualLimit,
    limit.extraUsage,
    limit.credits,
    ...(limit.scoped ?? []),
  ].some((window) => window !== undefined && isUsageReadingStale(window.checkedAt, nowMs));
}

/**
 * What to say about a Claude usage check that produced no numbers. Sign-in is
 * only offered when Claude reports the sign-in gone; a rate limit or a failed
 * request fixes itself, and stays quiet while the kept numbers are recent.
 * API-key auth has no subscription usage to speak of.
 */
function deriveClaudeUsageNotice(
  provider: ProviderAccountUsagePresentationProvider,
  hasNumbers: boolean,
  hasStaleReading: boolean,
): ProviderAccountUsageNotice | undefined {
  if (provider.driver !== "claudeAgent" || provider.auth.type?.toLowerCase() === "apikey") {
    return undefined;
  }
  const usage = provider.auth.capabilities?.usage;
  if (usage === undefined) {
    // A sign-in whose server said nothing about usage either way: with no
    // numbers to show, say they are missing rather than show nothing.
    return provider.auth.status === "authenticated" && !hasNumbers
      ? { signIn: false, text: "Plan limits can't be read right now." }
      : undefined;
  }
  if (usage.status !== "unavailable") return undefined;
  if (usage.reason === "signed_out") {
    return {
      signIn: true,
      text: hasNumbers
        ? "Claude is signed out. Usage updates only when you chat."
        : "Claude is signed out. Sign in to see usage.",
    };
  }
  if (hasNumbers && !hasStaleReading) return undefined;
  switch (usage.reason) {
    case "rate_limited":
      return { signIn: false, text: "Claude is limiting usage checks. Trying again soon." };
    case "unreachable":
      return { signIn: false, text: "Couldn't check usage just now. Trying again soon." };
    default:
      // A server that gives no reason still gives its own words for it.
      return hasNumbers
        ? undefined
        : { signIn: false, text: usage.detail ?? "Plan limits can't be read right now." };
  }
}

/**
 * What another provider's server says about its own usage check, in its own
 * words (Antigravity: "start a chat to refresh"). A failed read stays quiet
 * while the kept numbers are recent; anything else is said either way.
 */
function deriveReportedUsageNotice(
  provider: ProviderAccountUsagePresentationProvider,
  hasNumbers: boolean,
  hasStaleReading: boolean,
): ProviderAccountUsageNotice | undefined {
  if (provider.driver === "claudeAgent" || provider.auth.status !== "authenticated") {
    return undefined;
  }
  const usage = provider.auth.capabilities?.usage;
  if (usage?.status !== "unavailable" || usage.detail === undefined) return undefined;
  if (usage.reason === "unreachable" && hasNumbers && !hasStaleReading) return undefined;
  const shortLabel =
    provider.driver === "muse" && usage.reason === undefined ? "No usage yet" : undefined;
  return {
    signIn: false,
    text: usage.detail,
    ...(shortLabel ? { shortLabel } : {}),
  };
}

/** What a usage surface is titled when the provider has a notice and no reading. */
function providerUsageLabel(provider: ProviderAccountUsagePresentationProvider): string {
  switch (provider.driver) {
    case "claudeAgent":
      return PROVIDER_USAGE_SOURCE_LABELS["claude-oauth-usage"];
    case "muse":
      return PROVIDER_USAGE_SOURCE_LABELS["muse-subscription-usage"];
    case "fx":
      return "AI Gateway";
    case "antigravity":
      return "Antigravity usage";
    default:
      return "Plan usage";
  }
}

/**
 * The usage presentation for a provider as a whole, not just its usage
 * payload: a Claude subscription whose usage check produced no numbers, or a
 * provider whose server explains its own (Antigravity), comes back with a
 * `notice` (keeping the numbers it has, and any local token
 * history) instead of as nothing, so its surfaces can say what is wrong. A
 * notice with no windows means there is nothing to draw: an empty meter
 * would read as "0% used".
 */
export function deriveProviderAccountUsagePresentationForProvider(
  provider: ProviderAccountUsagePresentationProvider | null | undefined,
  nowMs: number = Date.now(),
): ProviderAccountUsagePresentation | null {
  const presentation = deriveProviderAccountUsagePresentation(provider?.accountUsage, nowMs);
  if (!provider) return presentation;
  const hasNumbers =
    presentation !== null &&
    (presentation.windows.length > 0 ||
      (presentation.balances?.length ?? 0) > 0 ||
      presentation.spendControl !== undefined ||
      presentation.extraUsage !== undefined);
  const hasStaleReading = hasStaleUsageReading(provider.accountUsage, nowMs);
  const notice =
    deriveClaudeUsageNotice(provider, hasNumbers, hasStaleReading) ??
    deriveReportedUsageNotice(provider, hasNumbers, hasStaleReading);
  if (!notice) return presentation;
  return presentation
    ? { ...presentation, notice }
    : {
        label: providerUsageLabel(provider),
        windows: [],
        reachedLimit: false,
        notice,
      };
}

/**
 * True when any tracked window or spend control is at/near its cap — used
 * by ambient indicators (composer meter dot) that should only light up when
 * the user is about to be throttled.
 */
export function isProviderUsageNearLimit(
  presentation: ProviderAccountUsagePresentation | null,
  options: {
    /**
     * False: only limits on the whole account count, never one model's own
     * cap. The model picker's dot on a provider uses this; the model's own
     * limit shows on its row (modelOwnUsageLimit).
     */
    readonly modelLimits?: boolean;
  } = {},
): boolean {
  if (!presentation) return false;
  if (presentation.spendControl?.warning) return true;
  // `reachedLimit` also counts a model's own limit, so it decides only when
  // those count too; a window reached is a window in warning either way.
  if (options.modelLimits !== false) {
    return presentation.reachedLimit || presentation.windows.some((window) => window.warning);
  }
  // Reached with no model's own limit reached: the account itself is out
  // (Codex can say so with no windows at all).
  const modelLimitReached = presentation.windows.some(
    (window) => window.scope !== undefined && window.reachedLimit,
  );
  if (presentation.reachedLimit && !modelLimitReached) return true;
  return presentation.windows.some((window) => window.scope === undefined && window.warning);
}

/**
 * Color for the ambient near-limit indicator: the hottest meter in the
 * presentation, fully red once any limit is reached. `undefined` when the
 * indicator should not show.
 */
export function providerUsageNearLimitColor(
  presentation: ProviderAccountUsagePresentation | null,
): string | undefined {
  if (!presentation || !isProviderUsageNearLimit(presentation)) return undefined;
  if (presentation.reachedLimit) return usageMeterColor(100, true);
  const hottestPercent = [
    ...(presentation.spendControl ? [presentation.spendControl] : []),
    ...presentation.windows,
  ]
    .filter((meter) => meter.warning)
    .reduce((max, meter) => Math.max(max, meter.usedPercent), 0);
  return usageMeterColor(hottestPercent, true);
}

/** A limit as a model's row shows it, with the whole reading for the hover. */
export interface ModelUsageLimitLabel {
  readonly text: string;
  readonly tone: "normal" | "warning" | "reached";
  readonly title: string;
}

/**
 * The limit a model has of its own, if the account reports one: a window
 * whose scope holds the model's name (`usageScopeHoldsModel`). The fullest
 * applies when several do.
 */
export function modelOwnUsageLimit(
  usage: Pick<ProviderAccountUsagePresentation, "windows"> | null | undefined,
  modelName: string,
): ProviderAccountUsageWindowPresentation | null {
  if (!usage) return null;
  return usage.windows.reduce<ProviderAccountUsageWindowPresentation | null>((fullest, window) => {
    if (window.scope === undefined || !usageScopeHoldsModel(window.scope, modelName)) {
      return fullest;
    }
    return fullest === null || window.usedPercent > fullest.usedPercent ? window : fullest;
  }, null);
}

/**
 * What a model's row says about usage. While the account is out for this model, that comes first,
 * whichever limit it is. Otherwise it is the model's own limit, when that has room.
 */
export function modelRowUsageLimit(
  provider: Pick<ServerProvider, "accountUsage" | "auth">,
  usage: ProviderAccountUsagePresentation | null | undefined,
  model: Pick<ServerProviderModel, "name" | "slug" | "subProvider">,
  nowMs: number = Date.now(),
): ModelUsageLimitLabel | null {
  const own = modelOwnUsageLimit(usage, model.name);
  const ownLabel = own ? modelUsageLimitLabel(own) : null;
  // One account's plan needn't cover the models an agent lists from other providers.
  if (!usage || model.subProvider !== undefined) return ownLabel;
  // A full limit that doesn't stop the model has reset since, or is another account's.
  const room = own?.reachedLimit ? null : ownLabel;
  // Claude's extra usage carries chats on past the plan's limits until it is spent too.
  const isPaidFor =
    provider.accountUsage?.source === "claude-oauth-usage" &&
    usage.extraUsage !== undefined &&
    !usage.extraUsage.reachedLimit;
  if (isPaidFor || !usageStillSpent(provider, model, nowMs)) return room;

  const { applicableWindows } = composerUsageRings(usage, [model.name, model.slug]);
  // Of an account refused with room, only a scoped window tells whether it is spent itself.
  const limits = usage.refusedWithRoom
    ? applicableWindows.filter((window) => window.scope !== undefined)
    : [...(usage.spendControl ? [usage.spendControl] : []), ...applicableWindows];
  const spent = limits.filter(
    (limit) => limit.reachedLimit && (limit.resetsAtMs ?? Infinity) > nowMs,
  );
  if (spent.length === 0) {
    // A refusal can name no limit, or a budget whose reset has passed. Otherwise only a separate
    // pool is spent.
    const isRefused =
      usage.refusedWithRoom === true ||
      usage.spendControl?.reachedLimit === true ||
      provider.accountUsage?.ordinaryUsageAllowed === false;
    return isRefused ? limitReachedLabel(null) : room;
  }
  // The model runs again once the last of them resets, so one with no known reset leaves it open.
  const resetsAtMs = Math.max(...spent.map((limit) => limit.resetsAtMs ?? Infinity));
  const reset = Number.isFinite(resetsAtMs) ? formatResetDetail(resetsAtMs, nowMs) : null;
  return limitReachedLabel(
    reset,
    spent.map((limit) => `${limit.label} · ${limit.detail}`),
  );
}

function limitReachedLabel(
  reset: string | null,
  limits: ReadonlyArray<string> = [],
): ModelUsageLimitLabel {
  return {
    text: reset ? `Limit · ${reset}` : "Limit reached",
    tone: "reached",
    title: limits.join("\n") || "Limit reached",
  };
}

/** "Weekly" → "week", for "64% of week". Periods with no such word stay as they are. */
const PERIOD_NOUNS: Readonly<Record<string, string>> = {
  Weekly: "week",
  Daily: "day",
  Monthly: "month",
};

/**
 * What a model's row says about its own limit: "40% of week", in the row's
 * grey until the warning threshold, then amber; "Limit · resets in 3d 16h",
 * in red, once it is reached. The hover has the whole reading.
 */
export function modelUsageLimitLabel(
  window: ProviderAccountUsageWindowPresentation,
): ModelUsageLimitLabel {
  const title = `${window.label} · ${window.detail}`;
  if (window.reachedLimit) return limitReachedLabel(window.scope?.resetDetail ?? null, [title]);
  const percent = Math.round(window.usedPercent);
  const period = window.scope?.period ?? null;
  return {
    text: period ? `${percent}% of ${PERIOD_NOUNS[period] ?? period}` : `${percent}% used`,
    tone: window.warning ? "warning" : "normal",
    title,
  };
}
