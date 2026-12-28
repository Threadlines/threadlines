/**
 * ClaudeUsage — subscription usage snapshot for the Claude provider card.
 *
 * The numbers behind Claude Code's `/usage` screen come from Claude Code
 * itself: a quiet session asks it with the SDK's `get_usage` control request
 * (`claudeUsageCheckFromGetUsage`), and Claude Code fetches them with its own
 * sign-in. Threadlines never sends a Claude credential anywhere. Mid-turn
 * deltas arrive separately via `rate_limit_event` — see
 * `applyClaudeRateLimitInfoToAccountUsage` below.
 *
 * `get_usage` is experimental, so no step here fails the provider probe. A
 * check that cannot produce numbers says why (`ClaudeUsageCheck`), and the
 * driver keeps showing the last reading meanwhile (see
 * `carryClaudeAccountUsageForward`).
 *
 * The stored sign-in is still read here, for one thing only: whether a Claude
 * CLI started now would renew it (`isClaudeSignInRenewalDue`), so a quiet
 * session is never stopped mid-renewal. Only its expiry and whether it can
 * renew are kept; the tokens are dropped as soon as they are parsed. The CLI
 * owns the store and its refresh-token rotation.
 *
 * @module provider/Layers/ClaudeUsage
 */
import type {
  ServerProviderAccountUsage,
  ServerProviderAuthCapabilityReason,
  ServerProviderScopedUsageWindow,
  ServerProviderSpendControlLimit,
  ServerProviderUsageWindow,
} from "@threadlines/contracts";
import { createHash } from "node:crypto";
import * as NodeOS from "node:os";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { readEnvVar } from "../ProviderInstanceEnvironment.ts";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { usageResetTimeMs } from "@threadlines/shared/usageLimits";

import {
  type ClaudeFolderConfig,
  makeClaudeEnvironment,
  resolveClaudeConfigDir,
} from "../Drivers/ClaudeHome.ts";
import { spawnAndCollect } from "../providerSnapshot.ts";

export const CLAUDE_CODE_OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
export const CLAUDE_MACOS_KEYCHAIN_SERVICE = "Claude Code-credentials";
const KEYCHAIN_READ_TIMEOUT_MS = 1_500;
const FIVE_HOUR_WINDOW_MINS = 300;
const SEVEN_DAY_WINDOW_MINS = 10_080;

/**
 * The stored sign-in, read only for its expiry and whether it can renew. The
 * token fields are parsed to tell a sign-in from an empty record, then dropped
 * (`extractClaudeOAuthCredential`).
 */
const ClaudeCredentialsPayload = Schema.Struct({
  claudeAiOauth: Schema.optional(
    Schema.Struct({
      accessToken: Schema.optional(Schema.String),
      refreshToken: Schema.optional(Schema.NullOr(Schema.String)),
      expiresAt: Schema.optional(Schema.NullOr(Schema.Number)),
      refreshTokenExpiresAt: Schema.optional(Schema.NullOr(Schema.Number)),
    }),
  ),
});
type ClaudeCredentialsPayload = typeof ClaudeCredentialsPayload.Type;

const ClaudeCredentialsFile = Schema.fromJsonString(ClaudeCredentialsPayload);
const decodeClaudeCredentialsFile = Schema.decodeUnknownEffect(ClaudeCredentialsFile);

const ClaudeUsageWindow = Schema.Struct({
  utilization: Schema.optional(Schema.NullOr(Schema.Number)),
  resets_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
});
export type ClaudeUsageWindow = typeof ClaudeUsageWindow.Type;

/**
 * Entry in the endpoint's generic `limits` array. Unscoped entries (`scope`
 * null) duplicate `five_hour`/`seven_day`; scoped entries describe limits
 * that only apply to part of the account's usage (e.g. one model's weekly cap).
 */
const ClaudeUsageLimitEntry = Schema.Struct({
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  group: Schema.optional(Schema.NullOr(Schema.String)),
  percent: Schema.optional(Schema.NullOr(Schema.Number)),
  severity: Schema.optional(Schema.NullOr(Schema.String)),
  resets_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  scope: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        model: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              display_name: Schema.optional(Schema.NullOr(Schema.String)),
            }),
          ),
        ),
        surface: Schema.optional(
          Schema.NullOr(
            Schema.Union([
              Schema.String,
              Schema.Struct({
                display_name: Schema.optional(Schema.NullOr(Schema.String)),
              }),
            ]),
          ),
        ),
      }),
    ),
  ),
});
export type ClaudeUsageLimitEntry = typeof ClaudeUsageLimitEntry.Type;

/**
 * Extra-usage (overage) spend for the billing period, as Claude Code's
 * `get_usage` reports it. Amounts are in minor units of `currency` (cents for
 * USD); `is_enabled` is false while extra usage cannot cover sends.
 */
const ClaudeExtraUsage = Schema.Struct({
  is_enabled: Schema.Boolean,
  monthly_limit: Schema.optional(Schema.NullOr(Schema.Number)),
  used_credits: Schema.optional(Schema.NullOr(Schema.Number)),
  utilization: Schema.optional(Schema.NullOr(Schema.Number)),
  currency: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ClaudeExtraUsage = typeof ClaudeExtraUsage.Type;

/**
 * One per-model weekly window as Claude Code reports it beside the raw rows:
 * `get_usage`'s `model_scoped`, for a CLI that leaves the raw rows out.
 */
const ClaudeModelScopedWindow = Schema.Struct({
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  utilization: Schema.optional(Schema.NullOr(Schema.Number)),
  resets_at: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
});

/**
 * The usage endpoint's body, as Claude Code passes it on in `get_usage`'s
 * `rate_limits`: the main and named windows, the server's own rows (`limits`),
 * Claude Code's per-model summary (`model_scoped`), and extra-usage spend.
 */
const ClaudeOAuthUsageResponse = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(ClaudeUsageWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeUsageWindow)),
  seven_day_opus: Schema.optional(Schema.NullOr(ClaudeUsageWindow)),
  seven_day_sonnet: Schema.optional(Schema.NullOr(ClaudeUsageWindow)),
  limits: Schema.optional(Schema.NullOr(Schema.Array(ClaudeUsageLimitEntry))),
  model_scoped: Schema.optional(Schema.NullOr(Schema.Array(ClaudeModelScopedWindow))),
  extra_usage: Schema.optional(Schema.NullOr(ClaudeExtraUsage)),
});
export type ClaudeOAuthUsageResponse = typeof ClaudeOAuthUsageResponse.Type;
const decodeClaudeOAuthUsageResponse = Schema.decodeUnknownOption(ClaudeOAuthUsageResponse);

const CLAUDE_USAGE_LIMIT_GROUP_DURATION_MINS: Record<string, number> = {
  session: FIVE_HOUR_WINDOW_MINS,
  daily: 1_440,
  weekly: SEVEN_DAY_WINDOW_MINS,
};

function normalizeUsagePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  // Rounding never spends a window: 99.6% still has room.
  return value >= 100 ? 100 : Math.max(0, Math.min(99, Math.round(value)));
}

/**
 * The endpoint reports `resets_at` as an ISO 8601 string; tolerate epoch
 * numbers too. Normalized to epoch milliseconds — the UI's reset-countdown
 * formatter accepts either seconds or milliseconds.
 */
export function normalizeClaudeUsageResetsAt(
  value: string | number | null | undefined,
): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export function normalizeClaudeUsageWindow(
  window: ClaudeUsageWindow | null | undefined,
  windowDurationMins: number,
): ServerProviderUsageWindow | undefined {
  if (!window || typeof window.utilization !== "number") return undefined;

  const usedPercent = normalizeUsagePercent(window.utilization);
  const resetsAt = normalizeClaudeUsageResetsAt(window.resets_at);
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    windowDurationMins,
  };
}

/**
 * Map a scoped `limits` entry (non-null `scope`) onto a scoped usage window.
 * Unscoped entries are skipped — they duplicate `five_hour`/`seven_day` —
 * as are entries without a percent or a usable scope label.
 */
export function normalizeClaudeScopedUsageWindow(
  entry: ClaudeUsageLimitEntry,
): ServerProviderScopedUsageWindow | undefined {
  if (!entry.scope || typeof entry.percent !== "number") return undefined;

  const surfaceLabel =
    typeof entry.scope.surface === "string"
      ? entry.scope.surface.trim()
      : entry.scope.surface?.display_name?.trim();
  const scopeLabel = entry.scope.model?.display_name?.trim() || surfaceLabel;
  if (!scopeLabel) return undefined;

  const usedPercent = normalizeUsagePercent(entry.percent);
  const resetsAt = normalizeClaudeUsageResetsAt(entry.resets_at);
  const windowDurationMins =
    typeof entry.group === "string"
      ? CLAUDE_USAGE_LIMIT_GROUP_DURATION_MINS[entry.group]
      : undefined;
  const severity = entry.severity?.trim();
  return {
    scopeLabel,
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(severity ? { severity } : {}),
  };
}

/**
 * The scoped windows of one reading: from the server's own rows when the body
 * carries them (they have labels, groups and severity), else from Claude
 * Code's per-model summary. Only fall back to named weeks if both lists are absent.
 */
function claudeScopedUsageWindows(
  payload: ClaudeOAuthUsageResponse,
): ReadonlyArray<ServerProviderScopedUsageWindow> {
  if (payload.limits) {
    return payload.limits
      .map((entry) => normalizeClaudeScopedUsageWindow(entry))
      .filter((window): window is ServerProviderScopedUsageWindow => window !== undefined);
  }
  const weekly = payload.model_scoped ?? [
    { ...payload.seven_day_opus, display_name: "Opus" },
    { ...payload.seven_day_sonnet, display_name: "Sonnet" },
  ];
  return weekly.flatMap((entry) => {
    if (!Number.isFinite(entry.utilization)) return [];
    const window = normalizeClaudeScopedUsageWindow({
      scope: { model: { display_name: entry.display_name ?? null } },
      percent: entry.utilization ?? null,
      resets_at: entry.resets_at ?? null,
      group: "weekly",
    });
    return window ? [window] : [];
  });
}

function formatClaudeCurrencyMinorUnits(
  minorAmount: number,
  currencyCode: string | null | undefined,
): string {
  const code = currencyCode?.trim().toUpperCase() || "USD";
  try {
    const formatter = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
    });
    const fractionDigits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    const divisor = 10 ** fractionDigits;
    return formatter.format(minorAmount / divisor);
  } catch {
    return `$${(minorAmount / 100).toFixed(2)}`;
  }
}

export function normalizeClaudeExtraUsage(
  extraUsage: ClaudeExtraUsage | null | undefined,
  checkedAt?: string,
): ServerProviderSpendControlLimit | undefined {
  if (!extraUsage?.is_enabled) return undefined;

  const usedMinor =
    typeof extraUsage.used_credits === "number" &&
    Number.isFinite(extraUsage.used_credits) &&
    extraUsage.used_credits >= 0
      ? extraUsage.used_credits
      : extraUsage.utilization === 0
        ? 0
        : undefined;
  if (usedMinor === undefined) return undefined;

  const used = formatClaudeCurrencyMinorUnits(usedMinor, extraUsage.currency);
  const monthlyLimit = extraUsage.monthly_limit;
  if (monthlyLimit === null || monthlyLimit === undefined) {
    return {
      limit: "unlimited",
      used,
      remainingPercent: 100,
      unlimited: true,
      ...(checkedAt ? { checkedAt } : {}),
    };
  }
  if (!Number.isFinite(monthlyLimit) || monthlyLimit < 0) return undefined;

  const usedPercent =
    typeof extraUsage.utilization === "number" && Number.isFinite(extraUsage.utilization)
      ? normalizeUsagePercent(extraUsage.utilization)
      : monthlyLimit > 0
        ? normalizeUsagePercent((usedMinor / monthlyLimit) * 100)
        : 100;
  const remainingPercent = Math.max(0, 100 - usedPercent);
  return {
    limit: formatClaudeCurrencyMinorUnits(monthlyLimit, extraUsage.currency),
    used,
    remainingPercent,
    ...(monthlyLimit === 0 ? { reached: true } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
}

export function normalizeClaudeAccountUsage(
  payload: ClaudeOAuthUsageResponse,
  checkedAt: string,
): ServerProviderAccountUsage | undefined {
  const primary = normalizeClaudeUsageWindow(payload.five_hour, FIVE_HOUR_WINDOW_MINS);
  const secondary = normalizeClaudeUsageWindow(payload.seven_day, SEVEN_DAY_WINDOW_MINS);
  const scoped = claudeScopedUsageWindows(payload);
  const extraUsage = normalizeClaudeExtraUsage(payload.extra_usage, checkedAt);
  if (!primary && !secondary && scoped.length === 0 && !extraUsage) return undefined;

  // Each window records when it was read, so a reading kept across a failed
  // check can say how old it is.
  return {
    source: "claude-oauth-usage",
    checkedAt,
    primaryLimitId: "claude",
    limits: [
      {
        limitId: "claude",
        ...(primary ? { primary: { ...primary, checkedAt } } : {}),
        ...(secondary ? { secondary: { ...secondary, checkedAt } } : {}),
        ...(scoped.length > 0
          ? { scoped: scoped.map((window) => ({ ...window, checkedAt })) }
          : {}),
        ...(extraUsage ? { extraUsage } : {}),
      },
    ],
  };
}

/**
 * How long a reading stands before an event that repeats it is worth
 * publishing again. An unchanged window publishes nothing, so without this a
 * steady reading would look older and older while events keep confirming it.
 */
const CLAUDE_USAGE_READING_CONFIRM_INTERVAL_MS = 5 * 60 * 1000;

function isReadingDueForConfirmation(readAt: string | undefined, checkedAt: string): boolean {
  const readAtMs = readAt === undefined ? Number.NaN : Date.parse(readAt);
  const checkedAtMs = Date.parse(checkedAt);
  if (!Number.isFinite(readAtMs)) return true;
  return (
    Number.isFinite(checkedAtMs) &&
    checkedAtMs - readAtMs >= CLAUDE_USAGE_READING_CONFIRM_INTERVAL_MS
  );
}

function hasUsageWindowReset(
  window: { readonly resetsAt?: number | undefined },
  nowMs: number,
): boolean {
  const resetMs = usageResetTimeMs(window.resetsAt);
  return resetMs !== undefined && resetMs <= nowMs;
}

/**
 * The usage to keep showing when a check produced no numbers: the previous
 * reading, moved forward to `nowMs`. A window whose reset time has passed
 * starts over: nothing used, and no reset time until it is read again. Each
 * window keeps the time it was read, so the client can say how old it is.
 * The local token calendar comes along as it was. `undefined` when there is
 * neither a window nor a calendar to keep.
 */
export function carryClaudeAccountUsageForward(
  previous: ServerProviderAccountUsage | undefined,
  nowMs: number,
): ServerProviderAccountUsage | undefined {
  if (!previous || previous.source !== "claude-oauth-usage") return undefined;

  // A reading saved before windows recorded their own time is as old as the
  // snapshot it came in: without that it would pass for a current one.
  const rollWindow = (stored: ServerProviderUsageWindow): ServerProviderUsageWindow => {
    const window = stored.checkedAt ? stored : { ...stored, checkedAt: previous.checkedAt };
    if (!hasUsageWindowReset(window, nowMs)) return window;
    const { resetsAt: _resetsAt, ...rest } = window;
    return { ...rest, usedPercent: 0, remainingPercent: 100 };
  };
  const rollScopedWindow = (
    stored: ServerProviderScopedUsageWindow,
  ): ServerProviderScopedUsageWindow => {
    const window = stored.checkedAt ? stored : { ...stored, checkedAt: previous.checkedAt };
    if (!hasUsageWindowReset(window, nowMs)) return window;
    const { resetsAt: _resetsAt, severity: _severity, ...rest } = window;
    return { ...rest, usedPercent: 0, remainingPercent: 100 };
  };
  const rollExtraUsage = (
    stored: ServerProviderSpendControlLimit,
  ): ServerProviderSpendControlLimit => {
    const extra = stored.checkedAt ? stored : { ...stored, checkedAt: previous.checkedAt };
    if (!hasUsageWindowReset(extra, nowMs)) return extra;
    const { resetsAt: _resetsAt, reached: _reached, ...rest } = extra;
    return extra.unlimited ? rest : { ...rest, remainingPercent: 100 };
  };

  const limits = previous.limits.flatMap((limit) => {
    const hasWindows =
      limit.primary !== undefined ||
      limit.secondary !== undefined ||
      (limit.scoped?.length ?? 0) > 0 ||
      limit.extraUsage !== undefined;
    if (!hasWindows) return [];
    return [
      {
        ...limit,
        ...(limit.primary ? { primary: rollWindow(limit.primary) } : {}),
        ...(limit.secondary ? { secondary: rollWindow(limit.secondary) } : {}),
        ...(limit.scoped ? { scoped: limit.scoped.map(rollScopedWindow) } : {}),
        ...(limit.extraUsage ? { extraUsage: rollExtraUsage(limit.extraUsage) } : {}),
      },
    ];
  });
  // A failed check or a restart can keep the meters but cannot verify the current chat login.
  const { matchesChatAccount: _matchesChatAccount, ...display } = previous;
  return limits.length > 0 || previous.tokenUsage ? { ...display, limits } : undefined;
}

function isNewerReading(candidate: string | undefined, than: string | undefined): boolean {
  const candidateMs = candidate === undefined ? Number.NaN : Date.parse(candidate);
  const thanMs = than === undefined ? Number.NaN : Date.parse(than);
  return Number.isFinite(candidateMs) && Number.isFinite(thanMs) && candidateMs > thanMs;
}

/**
 * One model can have distinct session and weekly limits with the same label. The label itself can
 * change between checks, from "Fable" to "Claude Fable".
 */
function sameClaudeScope(a: ServerProviderScopedUsageWindow, b: ServerProviderScopedUsageWindow) {
  return (
    a.windowDurationMins === b.windowDurationMins &&
    claudeModelLabel(a.scopeLabel) === claudeModelLabel(b.scopeLabel)
  );
}

/**
 * A fresh endpoint reading with any window swapped for the previous one when
 * that was read later. A check takes seconds, and a chat reply can publish a
 * newer window while it runs: publishing the check must not roll that back.
 * The endpoint still decides which windows exist, so only windows it
 * returned are considered. Returns `fresh` itself when nothing was newer.
 */
/**
 * Combine `get_usage`'s measured spend amounts (`fresh`) with live overage
 * status/reset metadata (`earlier`). `get_usage` carries balances (`used`,
 * `limit`, `remainingPercent`) but omits live overage rejection/reset fields,
 * while `rate_limit_event` carries `reached` and `resetsAt` without balances.
 */
function mergeClaudeExtraUsage(
  fresh: ServerProviderSpendControlLimit | undefined,
  earlier: ServerProviderSpendControlLimit | undefined,
): { readonly value: ServerProviderSpendControlLimit | undefined; readonly changed: boolean } {
  if (fresh === undefined || earlier === undefined) {
    return { value: fresh, changed: false };
  }
  const freshCheckedMs = fresh.checkedAt === undefined ? Number.NaN : Date.parse(fresh.checkedAt);
  const earlierResetMs = usageResetTimeMs(earlier.resetsAt);
  const earlierResetUnexpired =
    earlierResetMs !== undefined &&
    (!Number.isFinite(freshCheckedMs) || freshCheckedMs < earlierResetMs);
  const earlierIsNewer = isNewerReading(earlier.checkedAt, fresh.checkedAt);

  const nextResetsAt = fresh.resetsAt ?? (earlierResetUnexpired ? earlier.resetsAt : undefined);
  const sameMeasuredBalance =
    fresh.limit === earlier.limit &&
    fresh.used === earlier.used &&
    fresh.remainingPercent === earlier.remainingPercent &&
    Boolean(fresh.unlimited) === Boolean(earlier.unlimited);
  const keepEarlierReached = earlierIsNewer
    ? earlier.reached
    : (fresh.reached ??
      (earlier.reached === true && sameMeasuredBalance && earlierResetUnexpired
        ? true
        : undefined));
  const nextCheckedAt = earlierIsNewer ? earlier.checkedAt : fresh.checkedAt;

  const { reached: _freshReached, ...freshBase } = fresh;
  const merged: ServerProviderSpendControlLimit = {
    ...freshBase,
    ...(nextResetsAt !== undefined ? { resetsAt: nextResetsAt } : {}),
    ...(keepEarlierReached === true ? { reached: true } : {}),
    ...(nextCheckedAt !== undefined ? { checkedAt: nextCheckedAt } : {}),
  };
  const changed =
    merged.resetsAt !== fresh.resetsAt ||
    merged.reached !== fresh.reached ||
    merged.checkedAt !== fresh.checkedAt;
  return { value: changed ? merged : fresh, changed };
}

export function preferNewerClaudeUsageReadings(
  previous: ServerProviderAccountUsage | undefined,
  fresh: ServerProviderAccountUsage | undefined,
): ServerProviderAccountUsage | undefined {
  if (!previous || !fresh || previous.source !== fresh.source) return fresh;
  if (previous.matchesChatAccount !== fresh.matchesChatAccount) {
    // Never mix windows with different ownership proof. After a failed check,
    // an older cached token probe must not reopen a newer exhausted window.
    // Keep the unverified meters for display until the probe catches up.
    if (
      fresh.matchesChatAccount &&
      previous.limits.some((limit) =>
        [limit.primary, limit.secondary, limit.extraUsage, ...(limit.scoped ?? [])].some(
          (window) =>
            window && isNewerReading(window.checkedAt ?? previous.checkedAt, fresh.checkedAt),
        ),
      )
    ) {
      // Local token history has its own clock and cannot authorize a send.
      if (
        fresh.tokenUsage &&
        (!previous.tokenUsage ||
          isNewerReading(fresh.tokenUsage.checkedAt, previous.tokenUsage.checkedAt))
      ) {
        return { ...previous, tokenUsage: fresh.tokenUsage };
      }
      return previous;
    }
    return fresh;
  }
  let changed = false;
  const limits = fresh.limits.map((limit) => {
    const earlier = previous.limits.find((candidate) => candidate.limitId === limit.limitId);
    if (!earlier) return limit;
    const pick = <Window extends ServerProviderUsageWindow>(
      freshWindow: Window | undefined,
      earlierWindow: Window | undefined,
    ): Window | undefined => {
      if (
        freshWindow === undefined ||
        earlierWindow === undefined ||
        !isNewerReading(earlierWindow.checkedAt, freshWindow.checkedAt)
      ) {
        if (!earlierWindow || !freshWindow || !staysSpentAtNearlyFull(earlierWindow, freshWindow)) {
          return freshWindow;
        }
        changed = true;
        return { ...freshWindow, usedPercent: 100, remainingPercent: 0 };
      }
      changed = true;
      return earlierWindow;
    };
    const primary = pick(limit.primary, earlier.primary);
    const secondary = pick(limit.secondary, earlier.secondary);
    const extraMerged = mergeClaudeExtraUsage(limit.extraUsage, earlier.extraUsage);
    if (extraMerged.changed) changed = true;
    const extraUsage = extraMerged.value;
    const listed = limit.scoped?.map(
      (window) =>
        pick(
          window,
          earlier.scoped?.find((candidate) => sameClaudeScope(candidate, window)),
        ) ?? window,
    );
    // A model refused since this check was asked can still be missing from it.
    const refusedSince = (earlier.scoped ?? []).filter(
      (window) =>
        window.usedPercent >= 100 &&
        isNewerReading(window.checkedAt, fresh.checkedAt) &&
        !listed?.some((candidate) => sameClaudeScope(candidate, window)),
    );
    if (refusedSince.length > 0) changed = true;
    const scoped = refusedSince.length > 0 ? [...(listed ?? []), ...refusedSince] : listed;
    const allowedAt = isNewerReading(earlier.extraUsageAllowedAt, fresh.checkedAt)
      ? earlier.extraUsageAllowedAt
      : undefined;
    if (allowedAt !== undefined) changed = true;
    return {
      ...limit,
      ...(allowedAt !== undefined ? { extraUsageAllowedAt: allowedAt } : {}),
      ...(primary ? { primary } : {}),
      ...(secondary ? { secondary } : {}),
      ...(extraUsage ? { extraUsage } : {}),
      ...(scoped ? { scoped } : {}),
    };
  });
  return changed ? { ...fresh, limits } : fresh;
}

/** One window's reading in a `rate_limit_event`. */
export interface ClaudeRateLimitEventWindow {
  /** `rejected` when the window has no room left, whatever `utilization` says. */
  readonly status?: string | undefined;
  readonly utilization?: number | undefined;
  readonly resetsAt?: number | undefined;
}

/**
 * The Agent SDK's `rate_limit_event` stream message. Structural subset of
 * the SDK's `SDKRateLimitInfo` so this module stays decoupled from the SDK
 * package. Unlike the OAuth endpoint's 0–100 `utilization`, the event's is a
 * 0–1 fraction (0.79 = 79%), with `resetsAt` in epoch seconds.
 *
 * The top-level window (`rateLimitType` + `utilization`) only carries a
 * reading once it crosses a warning threshold. `unifiedWindows` carries
 * every window the CLI tracked on each response, and `usageScopes` the weekly
 * limits some models have to themselves, also on another model's reply. The
 * CLI sends both at runtime but the SDK's typings omit `unifiedWindows` and
 * mark `usageScopes` internal, so they are read defensively.
 */
export interface ClaudeRateLimitEventInfo extends ClaudeRateLimitEventWindow {
  readonly rateLimitType?: string | undefined;
  readonly unifiedWindows?: unknown;
  readonly usageScopes?: unknown;
  /** The model whose own limit refused a request ("Fable"), from the refusal's error note. */
  readonly limitModel?: string | undefined;
  readonly overageStatus?: string | undefined;
  readonly overageResetsAt?: number | undefined;
  readonly isUsingOverage?: boolean | undefined;
  readonly overageInUse?: boolean | undefined;
  readonly limitScope?: string | undefined;
}

const CLAUDE_RATE_LIMIT_EVENT_WINDOWS: Record<
  string,
  { readonly field: "primary" | "secondary"; readonly windowDurationMins: number }
> = {
  five_hour: { field: "primary", windowDurationMins: FIVE_HOUR_WINDOW_MINS },
  seven_day: { field: "secondary", windowDurationMins: SEVEN_DAY_WINDOW_MINS },
};

/**
 * Per-model events identify a weekly model family, without the endpoint's
 * display label. Only an unambiguous existing week can receive the update.
 */
const CLAUDE_RATE_LIMIT_EVENT_SCOPED_KEYWORDS: Record<string, string> = {
  seven_day_opus: "opus",
  seven_day_sonnet: "sonnet",
};

/** The weekly limit some models have to themselves. Its events don't say which models. */
const CLAUDE_MODEL_WEEK_EVENT_TYPE = "seven_day_overage_included";

/** How far apart the endpoint and the events can put one reset: they round it differently. */
const CLAUDE_SAME_RESET_SLACK_MS = 60_000;

/** How long after a refusal a reply to an earlier request can still arrive. */
const CLAUDE_LATE_REPLY_MS = 2 * 60_000;

/** Whether extra usage (overage) is currently covering Claude sends. */
export function isClaudeOverageCovering(info: ClaudeRateLimitEventInfo): boolean {
  return (
    info.overageStatus === "allowed" ||
    info.overageStatus === "allowed_warning" ||
    info.isUsingOverage === true ||
    info.overageInUse === true
  );
}

/**
 * Whether the event refused a request. The limit that refused is dated again each time, so a late
 * reply, or a check asked just before the refusal, can't undo it. Extra usage that pays for a
 * request sends the plan's refusal on every reply, and that is none.
 */
function refusesClaudeRequest(info: ClaudeRateLimitEventInfo): boolean {
  return info.status === "rejected" && !isClaudeOverageCovering(info);
}

/** Whether it refused one in the period under way. Claude Code can repeat an earlier refusal. */
function refusesClaudeRequestNow(info: ClaudeRateLimitEventInfo, checkedAt: string): boolean {
  return refusesClaudeRequest(info) && !hasUsageWindowReset(info, Date.parse(checkedAt));
}

type ClaudeUsageLimit = ServerProviderAccountUsage["limits"][number];

function claudeUsageLimitIndex(usage: ServerProviderAccountUsage): number {
  const targetLimitId = usage.primaryLimitId ?? "claude";
  const index = usage.limits.findIndex((limit) => limit.limitId === targetLimitId);
  return index >= 0 ? index : 0;
}

function usageWindowsEqual(
  left: ServerProviderUsageWindow | undefined,
  right: ServerProviderUsageWindow,
): boolean {
  return (
    left !== undefined &&
    left.usedPercent === right.usedPercent &&
    left.remainingPercent === right.remainingPercent &&
    left.resetsAt === right.resetsAt &&
    left.windowDurationMins === right.windowDurationMins
  );
}

function withClaudeUsageWindow(
  limit: ClaudeUsageLimit,
  field: "primary" | "secondary",
  window: ServerProviderUsageWindow,
): ClaudeUsageLimit {
  return field === "primary" ? { ...limit, primary: window } : { ...limit, secondary: window };
}

/**
 * The model-only weekly limits in an event's `usageScopes`: the one the
 * request counted toward (`claimed`) and the rest. Claude Code doesn't age
 * them, so one past its reset is left out.
 */
function readClaudeModelWeeks(
  usageScopes: unknown,
  checkedAt: string,
): ReadonlyArray<ClaudeRateLimitEventWindow> {
  if (!usageScopes || typeof usageScopes !== "object") return [];
  const { claimed, others } = usageScopes as {
    readonly claimed?: unknown;
    readonly others?: unknown;
  };
  const scopes = [claimed, ...(others && typeof others === "object" ? Object.values(others) : [])];
  return scopes.flatMap((scope) => {
    if (!scope || typeof scope !== "object") return [];
    const { utilization, resets_at, at_limit } = scope as Record<string, unknown>;
    const resetsAt = typeof resets_at === "number" ? resets_at : undefined;
    if (hasUsageWindowReset({ resetsAt }, Date.parse(checkedAt))) return [];
    return [
      {
        // At the limit, an ordinary request no longer fits, even at 99%.
        status: at_limit === true ? "rejected" : undefined,
        utilization: typeof utilization === "number" ? utilization : undefined,
        resetsAt,
      },
    ];
  });
}

/**
 * Every window reading in one event, keyed by window type. `unifiedWindows`
 * and `usageScopes` win over the top-level window, which can be a warning held
 * from an earlier response.
 */
function readClaudeRateLimitEventWindows(
  info: ClaudeRateLimitEventInfo,
  checkedAt: string,
): Map<string, ClaudeRateLimitEventWindow> {
  const windows = new Map<string, ClaudeRateLimitEventWindow>();
  const hasReset = (window: ClaudeRateLimitEventWindow) =>
    hasUsageWindowReset(window, Date.parse(checkedAt));
  if (info.rateLimitType) {
    windows.set(info.rateLimitType, {
      // A team's shared pool can refuse a request while the plan's window has room.
      status: info.limitScope === "group_pool" ? undefined : info.status,
      utilization: info.utilization,
      resetsAt: info.resetsAt,
    });
  }
  if (info.unifiedWindows && typeof info.unifiedWindows === "object") {
    for (const [rateLimitType, window] of Object.entries(
      info.unifiedWindows as Record<string, unknown>,
    )) {
      if (window && typeof window === "object") {
        // One without a verdict takes the top-level one, unless that is from an earlier period.
        const held = windows.get(rateLimitType);
        const isEarlier = held !== undefined && hasReset(held) && !hasReset(window);
        windows.set(rateLimitType, { status: isEarlier ? undefined : held?.status, ...window });
      }
    }
  }
  // A reading held since before the model week's reset says nothing of the new week.
  const heldWeek = windows.get(CLAUDE_MODEL_WEEK_EVENT_TYPE);
  if (heldWeek && hasReset(heldWeek)) windows.delete(CLAUDE_MODEL_WEEK_EVENT_TYPE);
  // A refusal that names its model needs no scope to say which week it was.
  const [modelWeek, ...otherWeeks] =
    info.limitModel === undefined ? readClaudeModelWeeks(info.usageScopes, checkedAt) : [];
  if (modelWeek && otherWeeks.length === 0) {
    windows.set(CLAUDE_MODEL_WEEK_EVENT_TYPE, modelWeek);
  } else if (modelWeek) {
    // Scopes carry ids and no names, so several can't be told apart.
    windows.delete(CLAUDE_MODEL_WEEK_EVENT_TYPE);
  }
  return windows;
}

/**
 * Merge a live `rate_limit_event` into the usage snapshot fetched from the
 * OAuth endpoint. Each window the event reports patches its matching window;
 * the rest of the snapshot is preserved. Returns `undefined` when there is
 * nothing to apply (unknown window types, missing utilization, or a reading
 * that only repeats a recent one).
 */
export function applyClaudeRateLimitInfoToAccountUsage(
  current: ServerProviderAccountUsage | undefined,
  info: ClaudeRateLimitEventInfo,
  checkedAt: string,
): ServerProviderAccountUsage | undefined {
  let next = current;
  for (const [rateLimitType, window] of readClaudeRateLimitEventWindows(info, checkedAt)) {
    next = applyClaudeRateLimitWindow(next, rateLimitType, window, checkedAt, info) ?? next;
  }
  next = applyClaudeRateLimitOverage(next, info, checkedAt) ?? next;
  next = applyClaudeExtraUsageAllowed(next, info, checkedAt) ?? next;
  return next === current ? undefined : next;
}

/**
 * Keep whether extra usage pays for requests, as the last reply or refusal said. The balance
 * comes from the endpoint, so it can be missing or still show the spent one of last month.
 */
function applyClaudeExtraUsageAllowed(
  current: ServerProviderAccountUsage | undefined,
  info: ClaudeRateLimitEventInfo,
  checkedAt: string,
): ServerProviderAccountUsage | undefined {
  if (!current || info.limitScope === "group_pool") return undefined;
  const limitIndex = claudeUsageLimitIndex(current);
  const existing = current.limits[limitIndex];
  if (!existing) return undefined;

  const { extraUsageAllowedAt: allowedAt, ...limit } = existing;
  const withLimit = (next: ClaudeUsageLimit) => ({
    ...current,
    checkedAt,
    limits: current.limits.map((entry, index) => (index === limitIndex ? next : entry)),
  });
  if (info.overageStatus === "rejected" || refusesClaudeRequestNow(info, checkedAt)) {
    return allowedAt === undefined ? undefined : withLimit(limit);
  }
  if (!isClaudeOverageCovering(info) || !isReadingDueForConfirmation(allowedAt, checkedAt)) {
    return undefined;
  }
  return withLimit({ ...limit, extraUsageAllowedAt: checkedAt });
}

/**
 * Patch an existing `extraUsage` entry from a live `rate_limit_event`'s
 * overage status and reset time. Preserves the last measured `remainingPercent`
 * when toggling `reached` so a subsequent `allowed` event restores the row
 * instead of leaving it stuck at zero. Pooled team denials (`group_pool`) leave
 * the member's own extra-usage balance untouched.
 */
function applyClaudeRateLimitOverage(
  current: ServerProviderAccountUsage | undefined,
  info: ClaudeRateLimitEventInfo,
  checkedAt: string,
): ServerProviderAccountUsage | undefined {
  if (!current || info.limitScope === "group_pool") return undefined;

  const resetsAt = normalizeClaudeUsageResetsAt(info.overageResetsAt);
  const status = info.overageStatus;
  // A refused request is one extra usage didn't pay for, whatever balance it still shows.
  const isRejected = status === "rejected" || refusesClaudeRequestNow(info, checkedAt);
  const isAllowed = isClaudeOverageCovering(info);
  if (!isRejected && !isAllowed && resetsAt === undefined) return undefined;

  const limitIndex = claudeUsageLimitIndex(current);
  const existingLimit = current.limits[limitIndex];
  const existing = existingLimit?.extraUsage;
  if (!existingLimit || !existing) return undefined;

  const { reached: _prevReached, ...base } = existing;
  const nextExtraUsage: ServerProviderSpendControlLimit = {
    ...base,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(isRejected ? { reached: true } : !isAllowed && existing.reached ? { reached: true } : {}),
    checkedAt,
  };
  if (
    existing.resetsAt === nextExtraUsage.resetsAt &&
    Boolean(existing.reached) === Boolean(nextExtraUsage.reached) &&
    !(status === "rejected" && refusesClaudeRequest(info)) &&
    !isReadingDueForConfirmation(existing.checkedAt, checkedAt)
  ) {
    return undefined;
  }
  return {
    ...current,
    checkedAt,
    limits: current.limits.map((limit, index) =>
      index === limitIndex ? { ...limit, extraUsage: nextExtraUsage } : limit,
    ),
  };
}

type ClaudeWindowReading = Pick<
  ServerProviderUsageWindow,
  "usedPercent" | "resetsAt" | "checkedAt"
>;

/** Whether a reading that shows room is of the same period as one that shows the window spent. */
function isRoomInSpentClaudePeriod(spent: ClaudeWindowReading, next: ClaudeWindowReading): boolean {
  if (spent.usedPercent < 100 || next.usedPercent >= 100) return false;
  const spentResetMs = usageResetTimeMs(spent.resetsAt);
  const nextResetMs = usageResetTimeMs(next.resetsAt);
  return (
    spentResetMs !== undefined &&
    nextResetMs !== undefined &&
    Math.abs(spentResetMs - nextResetMs) <= CLAUDE_SAME_RESET_SLACK_MS
  );
}

/** Whether a spent window reads 99% again: too little for the request that was refused. */
function staysSpentAtNearlyFull(spent: ClaudeWindowReading, next: ClaudeWindowReading): boolean {
  return next.usedPercent >= 99 && isRoomInSpentClaudePeriod(spent, next);
}

/**
 * Whether a live reading leaves a spent limit spent. Replies to parallel requests arrive out of
 * order, so one just after the refusal can still say 98%. A later one means the limit was raised.
 */
function staysSpentAfterReply(
  spent: ClaudeWindowReading | undefined,
  next: ClaudeWindowReading,
): boolean {
  if (!spent) return false;
  const nextMs = Date.parse(next.checkedAt ?? "");
  // A reply that names no reset is of the period under way.
  const reply =
    next.resetsAt === undefined && !hasUsageWindowReset(spent, nextMs)
      ? { ...next, resetsAt: spent.resetsAt }
      : next;
  const sinceMs = nextMs - Date.parse(spent.checkedAt ?? "");
  return (
    staysSpentAtNearlyFull(spent, reply) ||
    (sinceMs < CLAUDE_LATE_REPLY_MS && isRoomInSpentClaudePeriod(spent, reply))
  );
}

const claudeModelLabel = (label: string) =>
  label
    .trim()
    .toLowerCase()
    .replace(/^claude\s+/u, "");

/**
 * The one weekly row a model limit's event belongs to. Some event types name a
 * family, and a refusal can name the model. The rest name neither, so they go
 * to the only model week that isn't a family with an event type of its own.
 */
function findClaudeModelWeek(
  scoped: ReadonlyArray<ServerProviderScopedUsageWindow>,
  rateLimitType: string,
  limitModel: string | undefined,
): ServerProviderScopedUsageWindow | undefined {
  // A session can share the same family label and must keep its own reading.
  const weeks = scoped.filter((row) => row.windowDurationMins === SEVEN_DAY_WINDOW_MINS);
  const isModelWeek = rateLimitType === CLAUDE_MODEL_WEEK_EVENT_TYPE;
  const family = CLAUDE_RATE_LIMIT_EVENT_SCOPED_KEYWORDS[rateLimitType];
  if (family === undefined && !isModelWeek) return undefined;
  const model = family ?? limitModel;
  const ownEvents = Object.values(CLAUDE_RATE_LIMIT_EVENT_SCOPED_KEYWORDS);
  const [week, ...others] = weeks.filter((row) => {
    const label = claudeModelLabel(row.scopeLabel);
    return model === undefined ? !ownEvents.includes(label) : label === claudeModelLabel(model);
  });
  return others.length > 0 ? undefined : week;
}

/** The week of a model that refused a request before the reading listed it, when the event names it. */
function unlistedClaudeModelWeek(
  scoped: ReadonlyArray<ServerProviderScopedUsageWindow>,
  rateLimitType: string,
  limitModel: string | undefined,
): Pick<ServerProviderScopedUsageWindow, "scopeLabel" | "windowDurationMins"> | undefined {
  const family = CLAUDE_RATE_LIMIT_EVENT_SCOPED_KEYWORDS[rateLimitType];
  const scopeLabel = family
    ? family.charAt(0).toUpperCase() + family.slice(1)
    : rateLimitType === CLAUDE_MODEL_WEEK_EVENT_TYPE
      ? limitModel?.trim()
      : undefined;
  if (!scopeLabel) return undefined;
  const week = { scopeLabel, windowDurationMins: SEVEN_DAY_WINDOW_MINS };
  const isListed = scoped.some(
    (row) =>
      row.windowDurationMins === week.windowDurationMins &&
      claudeModelLabel(row.scopeLabel) === claudeModelLabel(scopeLabel),
  );
  return isListed ? undefined : week;
}

/** Whether the reading shows the window that refused a request as spent. */
export function showsClaudeRefusal(
  usage: ServerProviderAccountUsage | undefined,
  info: ClaudeRateLimitEventInfo,
  nowMs: number,
): boolean {
  const limit = usage?.limits[claudeUsageLimitIndex(usage)];
  if (!limit || info.rateLimitType === undefined) return false;
  const target = CLAUDE_RATE_LIMIT_EVENT_WINDOWS[info.rateLimitType];
  const window = target
    ? limit[target.field]
    : findClaudeModelWeek(limit.scoped ?? [], info.rateLimitType, info.limitModel);
  return window !== undefined && window.usedPercent >= 100 && !hasUsageWindowReset(window, nowMs);
}

function applyClaudeRateLimitWindow(
  current: ServerProviderAccountUsage | undefined,
  rateLimitType: string,
  window: ClaudeRateLimitEventWindow,
  checkedAt: string,
  info: ClaudeRateLimitEventInfo,
): ServerProviderAccountUsage | undefined {
  // A refusal says the window is spent, with or without a figure.
  const utilization = window.status === "rejected" ? 1 : window.utilization;
  if (typeof utilization !== "number" || !Number.isFinite(utilization)) {
    return undefined;
  }

  const usedPercent = normalizeUsagePercent(utilization * 100);
  const remainingPercent = 100 - usedPercent;
  const resetsAt = normalizeClaudeUsageResetsAt(window.resetsAt);
  // One listed beside the window that refused can be a held reading.
  const isRefusal =
    rateLimitType === info.rateLimitType &&
    window.status === "rejected" &&
    refusesClaudeRequest(info);

  const windowTarget = CLAUDE_RATE_LIMIT_EVENT_WINDOWS[rateLimitType];
  if (windowTarget) {
    const limitIndex = current ? claudeUsageLimitIndex(current) : -1;
    const existingLimit = current?.limits[limitIndex];
    const existingWindow = existingLimit?.[windowTarget.field];
    // A refusal is of the period under way, so one that names no reset keeps the known one.
    const knownResetsAt =
      window.status === "rejected" &&
      existingWindow &&
      !hasUsageWindowReset(existingWindow, Date.parse(checkedAt))
        ? existingWindow.resetsAt
        : undefined;
    const nextResetsAt = resetsAt ?? knownResetsAt;
    const nextWindow: ServerProviderUsageWindow = {
      usedPercent,
      remainingPercent,
      ...(nextResetsAt !== undefined ? { resetsAt: nextResetsAt } : {}),
      windowDurationMins: windowTarget.windowDurationMins,
      checkedAt,
    };
    if (!current) {
      return {
        source: "claude-oauth-usage",
        checkedAt,
        primaryLimitId: "claude",
        pendingPlanRead: true,
        limits: [withClaudeUsageWindow({ limitId: "claude" }, windowTarget.field, nextWindow)],
      };
    }

    if (!existingLimit) {
      return {
        ...current,
        checkedAt,
        pendingPlanRead: true,
        limits: [
          ...current.limits,
          withClaudeUsageWindow({ limitId: "claude" }, windowTarget.field, nextWindow),
        ],
      };
    }
    if (staysSpentAfterReply(existingWindow, nextWindow)) return undefined;
    if (
      usageWindowsEqual(existingWindow, nextWindow) &&
      !isRefusal &&
      !isReadingDueForConfirmation(existingWindow?.checkedAt, checkedAt)
    ) {
      return undefined;
    }
    return {
      ...current,
      checkedAt,
      limits: current.limits.map((limit, index) =>
        index === limitIndex ? withClaudeUsageWindow(limit, windowTarget.field, nextWindow) : limit,
      ),
    };
  }

  const limitIndex = current ? claudeUsageLimitIndex(current) : -1;
  const existingLimit = current?.limits[limitIndex];
  const scoped = existingLimit?.scoped ?? [];

  // The named model's limit is the one that refused, not each window listed beside it.
  const limitModel = rateLimitType === info.rateLimitType ? info.limitModel : undefined;
  const existingScoped = findClaudeModelWeek(scoped, rateLimitType, limitModel);
  if (!current || !existingLimit || !existingScoped) {
    // Recorded also when extra usage paid, or automatic switching would take the account for one
    // with room. Without a reset nothing would end it, so that one waits for the next check.
    const week =
      rateLimitType === info.rateLimitType &&
      window.status === "rejected" &&
      resetsAt !== undefined &&
      !hasUsageWindowReset({ resetsAt }, Date.parse(checkedAt))
        ? unlistedClaudeModelWeek(scoped, rateLimitType, limitModel)
        : undefined;
    if (!week) return undefined;
    const refused = { ...week, usedPercent, remainingPercent, resetsAt, checkedAt };
    if (!current || !existingLimit) {
      return {
        ...(current ?? { source: "claude-oauth-usage", primaryLimitId: "claude" }),
        checkedAt,
        pendingPlanRead: true,
        limits: [...(current?.limits ?? []), { limitId: "claude", scoped: [refused] }],
      };
    }
    return {
      ...current,
      checkedAt,
      limits: current.limits.map((limit, index) =>
        index === limitIndex ? { ...limit, scoped: [...scoped, refused] } : limit,
      ),
    };
  }

  const nextScoped: ServerProviderScopedUsageWindow = {
    ...existingScoped,
    usedPercent,
    remainingPercent,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    checkedAt,
  };
  if (staysSpentAfterReply(existingScoped, { usedPercent, resetsAt, checkedAt })) return undefined;
  if (
    existingScoped.usedPercent === nextScoped.usedPercent &&
    existingScoped.remainingPercent === nextScoped.remainingPercent &&
    existingScoped.resetsAt === nextScoped.resetsAt &&
    !isRefusal &&
    !isReadingDueForConfirmation(existingScoped.checkedAt, checkedAt)
  ) {
    return undefined;
  }
  return {
    ...current,
    checkedAt,
    limits: current.limits.map((limit, index) =>
      index === limitIndex
        ? {
            ...limit,
            scoped: scoped.map((row) => (row === existingScoped ? nextScoped : row)),
          }
        : limit,
    ),
  };
}

/**
 * What Threadlines keeps from the stored sign-in: when it expires and whether
 * it can renew, for the renewal guard. The tokens themselves are never kept.
 */
export interface ClaudeOAuthCredential {
  /**
   * When the CLI will treat the access token as expired (epoch ms), from the
   * stored field the CLI itself decides on. Absent when the store records
   * none, which the CLI reads as never expiring.
   */
  readonly expiresAt?: number;
  /** Whether the store holds a refresh token; without one the CLI cannot renew. */
  readonly renewable: boolean;
  /**
   * When the sign-in itself ends (epoch ms): the refresh token's own end,
   * which Claude Code 2.1.318+ saves at sign-in and renewals never move.
   * Absent when the store records none, or one Claude Code would ignore.
   */
  readonly signInEndsAt?: number;
}

function normalizeCredentialString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Whether Claude runs on a long-lived `CLAUDE_CODE_OAUTH_TOKEN` in this
 * environment. That keeps the CLI off the stored sign-in, and the token has
 * no access to plan usage.
 */
export function hasClaudeChatOnlyToken(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    normalizeCredentialString(readEnvVar(environment, CLAUDE_CODE_OAUTH_TOKEN_ENV, platform)) !==
    undefined
  );
}

/**
 * A stored sign-in, reduced to what the renewal guard needs. One without an
 * access token is no sign-in at all.
 */
export function extractClaudeOAuthCredential(
  credentials: ClaudeCredentialsPayload | undefined,
): ClaudeOAuthCredential | undefined {
  if (normalizeCredentialString(credentials?.claudeAiOauth?.accessToken) === undefined) {
    return undefined;
  }
  const expiresAt = credentials?.claudeAiOauth?.expiresAt;
  const renewable =
    normalizeCredentialString(credentials?.claudeAiOauth?.refreshToken ?? undefined) !== undefined;
  const signInEndsAt = claudeSignInEndsAt({
    renewable,
    expiresAt,
    refreshTokenExpiresAt: credentials?.claudeAiOauth?.refreshTokenExpiresAt,
  });
  return {
    ...(typeof expiresAt === "number" && Number.isFinite(expiresAt) ? { expiresAt } : {}),
    renewable,
    ...(signInEndsAt !== undefined ? { signInEndsAt } : {}),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Claude Code reads a sign-in end more than ten years out as bad data. */
const CLAUDE_SIGN_IN_END_HORIZON_MS = 3_650 * DAY_MS;
/**
 * How far before its saved end a sign-in may already have ended. Claude Code
 * says "ends between (end - 3 days) and end", and ignores the saved end once
 * the access token outlives it by more than this.
 */
export const CLAUDE_SIGN_IN_END_UNCERTAINTY_MS = 3 * DAY_MS;

/**
 * The saved end of a Claude sign-in, read as Claude Code 2.1.318 reads it:
 * only for a renewable sign-in, and not when the access token already runs
 * well past it (an end saved by an older login that renewals carried along).
 */
function claudeSignInEndsAt(input: {
  readonly renewable: boolean;
  readonly expiresAt: number | null | undefined;
  readonly refreshTokenExpiresAt: number | null | undefined;
}): number | undefined {
  const end = input.refreshTokenExpiresAt;
  if (!input.renewable || typeof end !== "number" || !Number.isFinite(end) || end <= 0) {
    return undefined;
  }
  if (
    typeof input.expiresAt === "number" &&
    input.expiresAt > end + CLAUDE_SIGN_IN_END_UNCERTAINTY_MS
  ) {
    return undefined;
  }
  return end;
}

/**
 * The window a stored sign-in ends in, for the provider snapshot: undefined
 * when there is no sign-in or no usable end, and `"unknown"` when the store
 * could not be read this time (the caller keeps what it knew).
 */
export function claudeSignInEndsWindow(
  stored: ClaudeStoredSignIn,
  nowMs: number,
): { readonly earliest: string; readonly latest: string } | "unknown" | undefined {
  if (stored._tag === "Unreadable") return "unknown";
  if (stored._tag === "Absent") return undefined;
  const end = stored.credential.signInEndsAt;
  if (end === undefined || end > nowMs + CLAUDE_SIGN_IN_END_HORIZON_MS) return undefined;
  return {
    earliest: new Date(end - CLAUDE_SIGN_IN_END_UNCERTAINTY_MS).toISOString(),
    latest: new Date(end).toISOString(),
  };
}

/**
 * The keychain item Claude Code keeps its login in, for the environment it
 * runs with (Claude Code 2.1.289): `Claude Code-credentials`, plus `-` and
 * the first 8 hex of sha256 of the config folder (NFC, otherwise verbatim)
 * when `CLAUDE_CONFIG_DIR` is set. `CLAUDE_SECURESTORAGE_CONFIG_DIR` takes
 * precedence; set but empty, it names the default item.
 */
export function claudeKeychainServiceName(environment: NodeJS.ProcessEnv): string {
  const secureStorageDir = environment.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const hashInput =
    secureStorageDir !== undefined ? secureStorageDir : environment.CLAUDE_CONFIG_DIR;
  if (!hashInput) return CLAUDE_MACOS_KEYCHAIN_SERVICE;
  const digest = createHash("sha256").update(hashInput.normalize("NFC")).digest("hex");
  return `${CLAUDE_MACOS_KEYCHAIN_SERVICE}-${digest.slice(0, 8)}`;
}

/** The keychain account Claude Code files its login under. */
export function claudeKeychainAccountName(environment: NodeJS.ProcessEnv): string {
  let name: string | undefined;
  try {
    name = environment.USER || NodeOS.userInfo().username;
  } catch {
    name = undefined;
  }
  return name && /^[a-zA-Z0-9._-]+$/.test(name) ? name : "claude-code-user";
}

/** One place the CLI may keep its login: read, confirmed empty, or not readable. */
type ClaudeCredentialStoreRead =
  | { readonly _tag: "Found"; readonly payload: ClaudeCredentialsPayload }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Failed"; readonly transient: boolean };

/** `security find-generic-password` exits with this when no item matches. */
const SECURITY_ITEM_NOT_FOUND_EXIT_CODE = 44;

/**
 * Read the OAuth credentials Claude Code keeps in `<config folder>/.credentials.json`
 * (its store off macOS, and its fallback on macOS). `NotFound` when the file
 * is missing (API-key auth, keychain storage).
 */
const readClaudeCredentialsFile = Effect.fn("readClaudeCredentialsFile")(function* (
  claudeSettings: ClaudeFolderConfig,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ClaudeCredentialStoreRead, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDir = yield* resolveClaudeConfigDir(claudeSettings, environment);
  const credentialsPath = path.join(configDir, ".credentials.json");

  const exists = yield* fileSystem.exists(credentialsPath).pipe(Effect.option);
  if (Option.isNone(exists)) return { _tag: "Failed", transient: true };
  if (!exists.value) return { _tag: "NotFound" };
  return yield* fileSystem.readFileString(credentialsPath).pipe(
    Effect.flatMap((content) => decodeClaudeCredentialsFile(content)),
    Effect.map((payload): ClaudeCredentialStoreRead => ({ _tag: "Found", payload })),
    Effect.orElseSucceed((): ClaudeCredentialStoreRead => ({ _tag: "Failed", transient: false })),
  );
});

/**
 * Reads the login from the macOS keychain the way the CLI would: `security`
 * runs with the CLI's own environment, so a `HOME` override changes what it
 * can reach exactly as it does for Claude. A read that did not finish is a
 * `transient` failure: the CLI may still find a login there.
 */
const readClaudeMacOSKeychainCredentials = Effect.fn("readClaudeMacOSKeychainCredentials")(
  function* (
    environment: NodeJS.ProcessEnv,
    platform: NodeJS.Platform = process.platform,
  ): Effect.fn.Return<ClaudeCredentialStoreRead, never, ChildProcessSpawner.ChildProcessSpawner> {
    if (platform !== "darwin") return { _tag: "NotFound" };

    const readSecret = (args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const command = ChildProcess.make("security", args, { shell: false, env: environment });
        const result = yield* spawnAndCollect("security", command).pipe(
          Effect.timeoutOption(KEYCHAIN_READ_TIMEOUT_MS),
          Effect.catch(() => Effect.succeed(Option.none())),
        );
        if (Option.isNone(result) || result.value.signal) {
          return { _tag: "Failed", transient: true } as const;
        }
        if (result.value.code === 0) {
          return { _tag: "Secret", secret: result.value.stdout.trim() } as const;
        }
        return result.value.code === SECURITY_ITEM_NOT_FOUND_EXIT_CODE
          ? ({ _tag: "NotFound" } as const)
          : ({ _tag: "Failed", transient: false } as const);
      });

    const service = claudeKeychainServiceName(environment);
    const accountScopedArgs = [
      "find-generic-password",
      "-a",
      claudeKeychainAccountName(environment),
      "-w",
      "-s",
      service,
    ] as const;
    const serviceScopedArgs = ["find-generic-password", "-w", "-s", service] as const;
    const accountScoped = yield* readSecret(accountScopedArgs);
    // The service-wide lookup covers every account, so its answer stands
    // whenever the account-scoped one found nothing usable.
    const read =
      accountScoped._tag === "Secret" && accountScoped.secret
        ? accountScoped
        : yield* readSecret(serviceScopedArgs);
    if (read._tag !== "Secret") return read;
    if (!read.secret) return { _tag: "NotFound" };

    return yield* decodeClaudeCredentialsFile(read.secret).pipe(
      Effect.map((payload): ClaudeCredentialStoreRead => ({ _tag: "Found", payload })),
      Effect.orElseSucceed((): ClaudeCredentialStoreRead => ({ _tag: "Failed", transient: false })),
    );
  },
);

/**
 * What the credential store holds for an instance's normal Claude sign-in.
 * `Absent` is only reported once every store was read and none holds a
 * login: that is the one state that means "signed out". `Unreadable` covers
 * the rest, and is `transient` when a read did not finish (a slow keychain
 * on a busy machine), so a login may be there all the same.
 */
export type ClaudeStoredSignIn =
  | { readonly _tag: "Present"; readonly credential: ClaudeOAuthCredential }
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Unreadable"; readonly transient: boolean };

/**
 * The sign-in this instance's Claude would use, read in the CLI's order
 * (keychain on macOS, then the folder's file) for the exact environment it
 * is spawned with. Never another instance's login: an account whose store is
 * empty is signed out rather than borrowing someone else's.
 */
export const readClaudeStoredSignIn = Effect.fn("readClaudeStoredSignIn")(function* (
  claudeSettings: ClaudeFolderConfig,
  options: {
    readonly platform?: NodeJS.Platform;
    /** The instance's environment before Claude-specific additions. */
    readonly environment?: NodeJS.ProcessEnv;
  } = {},
): Effect.fn.Return<
  ClaudeStoredSignIn,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const spawnEnvironment = yield* makeClaudeEnvironment(
    claudeSettings,
    options.environment ?? process.env,
  );
  const keychain = yield* readClaudeMacOSKeychainCredentials(spawnEnvironment, options.platform);
  const keychainCredential =
    keychain._tag === "Found" ? extractClaudeOAuthCredential(keychain.payload) : undefined;
  if (keychainCredential) return { _tag: "Present", credential: keychainCredential };

  const file = yield* readClaudeCredentialsFile(claudeSettings, spawnEnvironment);
  const fileCredential =
    file._tag === "Found" ? extractClaudeOAuthCredential(file.payload) : undefined;
  if (fileCredential) return { _tag: "Present", credential: fileCredential };

  if (keychain._tag === "Failed") return { _tag: "Unreadable", transient: keychain.transient };
  if (file._tag === "Failed") return { _tag: "Unreadable", transient: file.transient };
  return { _tag: "Absent" };
});

/**
 * How close to expiry the stored sign-in must be before a starting CLI is
 * expected to renew it. The CLI's own margin is 5 minutes; this is wider so
 * a clock that runs slightly off still lands on the careful side.
 */
const CLAUDE_SIGN_IN_RENEWAL_WINDOW_MS = 10 * 60 * 1000;

/**
 * Whether a Claude CLI started now may try to renew the stored sign-in. A
 * renewal rotates the refresh token, and a CLI stopped before it saved the
 * new one leaves the stored sign-in dead, so callers must not start a
 * short-lived CLI, or stop a running one, while this holds.
 *
 * Only `CLAUDE_CODE_OAUTH_TOKEN` keeps the CLI off the stored sign-in; with an
 * API key or auth token in the environment it renews all the same (checked
 * against Claude Code 2.1.289). A store that could not be read in time counts
 * as due: the CLI may still read it.
 */
export function isClaudeSignInRenewalDue(input: {
  readonly stored: ClaudeStoredSignIn;
  readonly environment: NodeJS.ProcessEnv;
  readonly nowMs: number;
}): boolean {
  if (hasClaudeChatOnlyToken(input.environment)) return false;
  if (input.stored._tag === "Unreadable") return input.stored.transient;
  if (input.stored._tag === "Absent") return false;
  const { expiresAt, renewable } = input.stored.credential;
  return (
    renewable &&
    expiresAt !== undefined &&
    expiresAt - input.nowMs <= CLAUDE_SIGN_IN_RENEWAL_WINDOW_MS
  );
}

/**
 * `isClaudeSignInRenewalDue` for the store as it is now. The store is not
 * read at all when the environment keeps the CLI off the stored sign-in.
 */
export const checkClaudeSignInRenewalDue = <R>(input: {
  readonly readStoredSignIn: Effect.Effect<ClaudeStoredSignIn, never, R>;
  readonly environment: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, never, R> =>
  Effect.gen(function* () {
    if (hasClaudeChatOnlyToken(input.environment)) return false;
    const stored = yield* input.readStoredSignIn;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return isClaudeSignInRenewalDue({ stored, environment: input.environment, nowMs });
  });

/** Why a usage check produced no numbers. */
export type ClaudeUsageUnavailableReason = ServerProviderAuthCapabilityReason;

/** The outcome of one usage check: fresh numbers, or why there are none. */
export type ClaudeUsageCheck =
  | {
      readonly _tag: "Fresh";
      readonly usage: ServerProviderAccountUsage;
      /** Internal only. The login reported by the separate session that read these limits. */
      readonly ownerEmail?: string;
      /**
       * Claude Code omitted the full list of model windows. Named weeks can
       * still update individual readings without clearing the other models.
       */
      readonly scopedUnknown?: true;
    }
  | { readonly _tag: "Unavailable"; readonly reason: ClaudeUsageUnavailableReason };

export const claudeUsageUnavailable = (reason: ClaudeUsageUnavailableReason): ClaudeUsageCheck => ({
  _tag: "Unavailable",
  reason,
});

/** The part of Claude Code's `get_usage` answer the bars are built from. */
export type ClaudeGetUsageAnswer = Pick<
  SDKControlGetUsageResponse,
  "rate_limits_available" | "rate_limits"
>;

/**
 * Claude Code's `get_usage` answer as a usage check. `rate_limits` carries the
 * usage endpoint's body as Claude Code read it with its own sign-in, so it
 * goes through the same normalizer the bars always used. No answer (a CLI too
 * old to know the request, a timeout), no plan limits for this sign-in, or a
 * body without any window are all `unreachable`: the last reading stays.
 */
export function claudeUsageCheckFromGetUsage(
  answer: ClaudeGetUsageAnswer | undefined,
  checkedAt: string,
): ClaudeUsageCheck {
  if (!answer?.rate_limits_available || !answer.rate_limits) {
    return claudeUsageUnavailable("unreachable");
  }
  const payload = Option.getOrUndefined(decodeClaudeOAuthUsageResponse(answer.rate_limits));
  const usage = payload ? normalizeClaudeAccountUsage(payload, checkedAt) : undefined;
  if (!payload || !usage) return claudeUsageUnavailable("unreachable");
  // Only an explicit list can confirm which model limits exist. Count active
  // scoped rows (those carrying a percentage) before normalization drops
  // unreadable shapes or labels; inactive null-percent rows are not missing data.
  const expectedScopes =
    payload.limits?.filter(
      (row) => (row.scope != null || row.kind?.endsWith("_scoped")) && row.percent != null,
    ).length ?? payload.model_scoped?.filter((entry) => entry.utilization != null).length;
  return expectedScopes === claudeScopedWindowsOf(usage).length
    ? { _tag: "Fresh", usage }
    : { _tag: "Fresh", usage: { ...usage, pendingPlanRead: true }, scopedUnknown: true };
}

/** The per-model windows a reading lists. */
export function claudeScopedWindowsOf(
  usage: ServerProviderAccountUsage | undefined,
): ReadonlyArray<ServerProviderScopedUsageWindow> {
  const limit = usage?.limits.find((candidate) => candidate.limitId === "claude");
  return limit?.scoped ?? [];
}

/**
 * Fill gaps in a partial reading with the same login's previous model windows.
 * Carried readings keep their timestamps so a newer chat update still wins.
 */
export function keepEarlierScopedWindows(
  usage: ServerProviderAccountUsage,
  earlier: ReadonlyArray<ServerProviderScopedUsageWindow>,
): ServerProviderAccountUsage {
  if (earlier.length === 0) return usage;
  const reported = claudeScopedWindowsOf(usage);
  const missing = earlier.filter((old) => !reported.some((window) => sameClaudeScope(window, old)));
  if (missing.length === 0) return usage;
  return {
    ...usage,
    limits: usage.limits.map((limit) =>
      limit.limitId === "claude" ? { ...limit, scoped: [...reported, ...missing] } : limit,
    ),
  };
}
