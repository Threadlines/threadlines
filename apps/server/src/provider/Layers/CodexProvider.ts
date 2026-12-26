import { createHash } from "node:crypto";

import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Types from "effect/Types";
import { ChildProcessSpawner } from "effect/process";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";

import type {
  CodexSettings,
  ServerProvider,
  ServerProviderAccountUsage,
  ServerProviderAccountTokenUsage,
  ServerProviderRateLimitResetCredits,
  ServerProviderSpendControlLimit,
  ServerProviderUsageCredits,
  ServerProviderUsageLimit,
  ServerProviderUsageWindow,
  ServerProviderState,
  ModelCapabilities,
  ModelInputModality,
  ModelUpgradeInfo,
  ServerProviderModel,
  ServerProviderModelProvider,
  ServerProviderSecurityNotice,
  ServerProviderSkill,
  ServerProviderWorkspace,
} from "@threadlines/contracts";
import { RUNTIME_MODES, ServerSettingsError } from "@threadlines/contracts";

import { createModelCapabilities } from "@threadlines/shared/model";
import { isCommandAvailable } from "@threadlines/shared/shell";
import { sameUsageWorkspace } from "@threadlines/shared/usageLimits";
import { DEFAULT_CODEX_SERVICE_TIER_SELECTION } from "../../codexServiceTier.ts";
import { CODEX_APP_SERVER_ARGS, codexAppServerCommandOptions } from "../codexAppServerArgs.ts";
import {
  codexModelProviderLaunch,
  type CodexModelProviderLaunch,
} from "../codexModelProviderLaunch.ts";
import { detectProviderBinary } from "../providerDetection.ts";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  readCliStartFailure,
  withStartFailureReason,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import packageJson from "../../../package.json" with { type: "json" };
import { retainProviderTokenUsageBuckets } from "../providerTokenUsageHistory.ts";
const isCodexAppServerSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);
const isCodexAppServerProcessExitedError = Schema.is(CodexErrors.CodexAppServerProcessExitedError);

const CODEX_PRESENTATION = {
  displayName: "Codex",
  showInteractionModeToggle: true,
  supportedRuntimeModes: RUNTIME_MODES,
  goalCapabilities: {
    pause: true,
    tokenBudget: true,
    progress: "tokens",
  },
} as const;

const CODEX_PROVIDER_PENDING_MESSAGE = "Checking Codex provider status.";
const CODEX_PROVIDER_TIMEOUT_MESSAGE =
  "Codex status check timed out after 60 seconds. Existing sessions may still work; refresh provider status if this keeps happening.";

export interface CodexAppServerProviderSnapshot {
  readonly account: CodexSchema.V2GetAccountResponse;
  /** The ChatGPT logins Codex holds and their workspaces (`accountSession/list`). */
  readonly accountSessions?: CodexSchema.V2AccountSessionsResponse;
  readonly rateLimits?: CodexSchema.V2GetAccountRateLimitsResponse;
  readonly tokenUsage?: CodexSchema.V2GetAccountTokenUsageResponse;
  /** Codex's model providers and which one new chats use (`modelProvider/list`). */
  readonly modelProviders?: CodexSchema.V2ModelProviderListResponse;
  /**
   * What Codex's config says about the provider its chats run on, when that
   * is not OpenAI (`config/read`). Absent on OpenAI, or when Codex gave no
   * answer.
   */
  readonly gateway?: CodexGatewayConfig;
  /**
   * What OpenAI asks this account to do about its security
   * (`account/securitySetup/read`). Absent when Codex gave no answer; a
   * `notice` of null is its answer that there is nothing to do.
   */
  readonly securitySetup?: CodexSchema.V2GetAccountSecuritySetupResponse;
  readonly version: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

/** The parts of Codex's config that matter when its chats run on another provider. */
export interface CodexGatewayConfig {
  readonly providerId: string;
  /**
   * Whether Codex answered with its config. When it did not, the model and
   * definition below are unknown, not absent.
   */
  readonly configRead: boolean;
  /** The config's `model`: what Codex itself uses on that provider. */
  readonly model?: string;
  /**
   * The provider's entry in the config's `model_providers`, as Codex reports
   * it. It can hold secrets, so it stays on the server. Absent for a provider
   * Codex has built in.
   */
  readonly definition?: unknown;
}

/**
 * Whether a gateway counts spend itself (`usage_url`). A ChatGPT limit reset
 * would then be used up without lifting the limit the user hit, so none is
 * offered, as in Codex's own usage menu.
 */
function codexGatewayMetersSpend({ definition }: CodexGatewayConfig): boolean {
  return (
    typeof definition === "object" &&
    definition !== null &&
    "usage_url" in definition &&
    typeof definition.usage_url === "string" &&
    definition.usage_url.trim() !== ""
  );
}

const REASONING_EFFORT_LABELS: Record<CodexSchema.V2ModelListResponse__ReasoningEffort, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const DEFAULT_CODEX_SERVICE_TIER_LABEL = "Standard";
const DEFAULT_CODEX_INPUT_MODALITIES: ReadonlyArray<ModelInputModality> = ["text", "image"];
const CODEX_FAST_MODE_DESCRIPTION = "Fast mode increases usage.";

function titleCaseIdentifier(value: string): string {
  const words = value.trim().replace(/[_-]+/g, " ");
  if (words.length === 0) return "Unknown";
  return words.replace(/\b\w/g, (char) => char.toUpperCase());
}

function reasoningEffortLabel(reasoningEffort: string): string {
  return REASONING_EFFORT_LABELS[reasoningEffort] ?? titleCaseIdentifier(reasoningEffort);
}

function codexAccountAuthLabel(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account) return undefined;
  if (account.type === "apiKey") return "OpenAI API Key";
  if (account.type === "amazonBedrock") return "Amazon Bedrock";
  if (account.type === "gcp") return "Google Cloud Vertex AI";
  if (account.type !== "chatgpt") return undefined;

  // Codex adds plans faster than we label them (the type is an open string),
  // so a plan we don't know yet still reads as a ChatGPT subscription.
  switch (account.planType) {
    case "free":
      return "ChatGPT Free Subscription";
    case "go":
      return "ChatGPT Go Subscription";
    case "plus":
      return "ChatGPT Plus Subscription";
    case "pro":
      return "ChatGPT Pro 20x Subscription";
    case "prolite":
      return "ChatGPT Pro 5x Subscription";
    case "promax":
      return "ChatGPT Pro 25x Subscription";
    case "team":
      return "ChatGPT Team Subscription";
    case "self_serve_business_usage_based":
    case "self_serve_business_prolite":
    case "business":
      return "ChatGPT Business Subscription";
    case "ent26":
    case "enterprise_cbp_usage_based":
    case "enterprise_cbp_automation":
    case "enterprise":
      return "ChatGPT Enterprise Subscription";
    case "edu":
    case "edu_plus":
    case "edu_pro":
      return "ChatGPT Edu Subscription";
    default:
      return "ChatGPT Subscription";
  }
}

function codexAccountEmail(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account || account.type !== "chatgpt") return undefined;
  return account.email;
}

function optionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function optionalNonNegativeInt(value: number | null | undefined): number | undefined {
  if (value === null || value === undefined || !Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

function normalizeUsagePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeCodexUsageWindow(
  window: CodexSchema.V2GetAccountRateLimitsResponse__RateLimitWindow | null | undefined,
): ServerProviderUsageWindow | undefined {
  if (!window) return undefined;

  const usedPercent = normalizeUsagePercent(window.usedPercent);
  const resetsAt = optionalNonNegativeInt(window.resetsAt);
  const windowDurationMins = optionalNonNegativeInt(window.windowDurationMins);
  return {
    usedPercent,
    remainingPercent: Math.max(0, 100 - usedPercent),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
  };
}

function normalizeCodexUsageCredits(
  credits: CodexSchema.V2GetAccountRateLimitsResponse__CreditsSnapshot | null | undefined,
): ServerProviderUsageCredits | undefined {
  if (!credits) return undefined;

  const balance = optionalString(credits.balance);
  return {
    hasCredits: credits.hasCredits,
    unlimited: credits.unlimited,
    ...(balance ? { balance } : {}),
  };
}

function normalizeCodexRateLimitResetCredits(
  credits: CodexSchema.V2GetAccountRateLimitsResponse["rateLimitResetCredits"],
  accountId: string | undefined,
): ServerProviderRateLimitResetCredits | undefined {
  if (!credits) return undefined;

  const availableCount = Number(credits.availableCount);
  if (!Number.isInteger(availableCount) || availableCount < 0) {
    return undefined;
  }

  const detailedCredits = Array.isArray(credits.credits)
    ? credits.credits.flatMap((credit) => {
        const id = optionalString(credit.id);
        const grantedAt = Number(credit.grantedAt);
        const expiresAt = credit.expiresAt == null ? undefined : Number(credit.expiresAt);
        if (
          !id ||
          !Number.isSafeInteger(grantedAt) ||
          grantedAt < 0 ||
          (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt < 0))
        ) {
          return [];
        }

        const title = optionalString(credit.title);
        const description = optionalString(credit.description);
        return [
          {
            id,
            resetType: credit.resetType,
            status: credit.status,
            grantedAt,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
          },
        ];
      })
    : undefined;

  return {
    availableCount,
    ...(accountId ? { accountId } : {}),
    ...(detailedCredits ? { credits: detailedCredits } : {}),
  };
}

const CODEX_SPEND_CONTROL_PLANS: ReadonlySet<string> = new Set([
  "self_serve_business_prolite",
  "self_serve_business_usage_based",
  "business",
  "ent26",
  "enterprise_cbp_automation",
  "enterprise_cbp_usage_based",
  "enterprise",
  "edu",
  "edu_plus",
  "edu_pro",
  "sci",
  "sci_plus",
]);

function supportsCodexSpendControlLimit(
  planType: CodexSchema.V2GetAccountRateLimitsResponse__PlanType | null | undefined,
): boolean {
  // Custom providers and gateways can report a monthly cap without a ChatGPT plan.
  return planType == null || planType === "unknown" || CODEX_SPEND_CONTROL_PLANS.has(planType);
}

function formatCodexSpendControlAmount(rawValue: string, unit: string | undefined): string {
  if (unit === "usd") {
    if (rawValue.startsWith("$")) return rawValue;
    const numeric = Number(rawValue);
    if (Number.isFinite(numeric)) {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: 2,
        maximumFractionDigits: 4,
      }).format(numeric);
    }
    return `$${rawValue}`;
  }
  if (unit === "credit") {
    if (/credits?$/i.test(rawValue) || rawValue.startsWith("$")) return rawValue;
    const numeric = Number(rawValue);
    if (Number.isFinite(numeric)) {
      return `${rawValue} ${Math.abs(numeric) === 1 ? "credit" : "credits"}`;
    }
    return `${rawValue} credits`;
  }
  return rawValue;
}

function normalizeCodexSpendControlLimit(
  limit: CodexSchema.V2GetAccountRateLimitsResponse__SpendControlLimitSnapshot | null | undefined,
  options?: {
    readonly reached?: boolean;
    readonly checkedAt?: string;
  },
): ServerProviderSpendControlLimit | undefined {
  if (!limit) return undefined;

  const rawLimit = optionalString(limit.limit);
  const rawUsed = optionalString(limit.used);
  if (!rawLimit || !rawUsed) {
    return undefined;
  }

  const unit = optionalString(limit.unit);
  const isUnlimited = rawLimit.toLowerCase() === "unlimited";
  const normalizedLimit = isUnlimited ? "unlimited" : formatCodexSpendControlAmount(rawLimit, unit);
  const used = formatCodexSpendControlAmount(rawUsed, unit);
  const resetsAt = optionalNonNegativeInt(limit.resetsAt);
  return {
    limit: normalizedLimit,
    used,
    remainingPercent: isUnlimited ? 100 : normalizeUsagePercent(limit.remainingPercent),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(isUnlimited ? { unlimited: true } : {}),
    ...(options?.reached === true ? { reached: true } : {}),
    ...(options?.checkedAt ? { checkedAt: options.checkedAt } : {}),
  };
}

function normalizeCodexUsageLimit(
  snapshot: CodexSchema.V2GetAccountRateLimitsResponse__RateLimitSnapshot,
  options?: {
    readonly fallbackLimitId?: string;
    readonly inheritedPlanType?: string;
    readonly checkedAt?: string;
  },
): ServerProviderUsageLimit | undefined {
  const limitId = optionalString(snapshot.limitId) ?? optionalString(options?.fallbackLimitId);
  const limitName = optionalString(snapshot.limitName);
  const planType = optionalString(snapshot.planType);
  const effectivePlanType = planType ?? options?.inheritedPlanType;
  const rateLimitReachedType = optionalString(snapshot.rateLimitReachedType);
  const spendControlReached =
    typeof snapshot.spendControlReached === "boolean" ? snapshot.spendControlReached : undefined;
  const credits = normalizeCodexUsageCredits(snapshot.credits);
  const individualLimit = supportsCodexSpendControlLimit(effectivePlanType)
    ? normalizeCodexSpendControlLimit(snapshot.individualLimit, {
        ...(spendControlReached === true ? { reached: true } : {}),
        ...(options?.checkedAt ? { checkedAt: options.checkedAt } : {}),
      })
    : undefined;
  const primary = normalizeCodexUsageWindow(snapshot.primary);
  const secondary = normalizeCodexUsageWindow(snapshot.secondary);

  if (
    !limitId &&
    !limitName &&
    !planType &&
    !rateLimitReachedType &&
    spendControlReached === undefined &&
    !credits &&
    !individualLimit &&
    !primary &&
    !secondary
  ) {
    return undefined;
  }

  return {
    ...(limitId ? { limitId } : {}),
    ...(limitName ? { limitName } : {}),
    ...(planType ? { planType } : {}),
    ...(rateLimitReachedType ? { rateLimitReachedType } : {}),
    ...(rateLimitReachedType && options?.checkedAt
      ? { rateLimitReachedCheckedAt: options.checkedAt }
      : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(spendControlReached !== undefined && options?.checkedAt
      ? { spendControlCheckedAt: options.checkedAt }
      : {}),
    ...(credits ? { credits } : {}),
    ...(individualLimit ? { individualLimit } : {}),
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
  };
}

function normalizeCodexTokenUsage(
  tokenUsage: CodexSchema.V2GetAccountTokenUsageResponse | undefined,
  checkedAt: string,
): ServerProviderAccountTokenUsage | undefined {
  if (!tokenUsage) return undefined;

  const dailyBuckets = retainProviderTokenUsageBuckets(
    (tokenUsage.dailyUsageBuckets ?? [])
      .map((bucket) => {
        const startDate = optionalString(bucket.startDate);
        const tokens = optionalNonNegativeInt(bucket.tokens);
        return startDate && tokens !== undefined ? { startDate, tokens } : undefined;
      })
      .filter((bucket): bucket is { readonly startDate: string; readonly tokens: number } =>
        Boolean(bucket),
      ),
  );

  const summary = {
    ...(optionalNonNegativeInt(tokenUsage.summary.currentStreakDays) !== undefined
      ? { currentStreakDays: optionalNonNegativeInt(tokenUsage.summary.currentStreakDays) }
      : {}),
    ...(optionalNonNegativeInt(tokenUsage.summary.lifetimeTokens) !== undefined
      ? { lifetimeTokens: optionalNonNegativeInt(tokenUsage.summary.lifetimeTokens) }
      : {}),
    ...(optionalNonNegativeInt(tokenUsage.summary.longestRunningTurnSec) !== undefined
      ? { longestRunningTurnSec: optionalNonNegativeInt(tokenUsage.summary.longestRunningTurnSec) }
      : {}),
    ...(optionalNonNegativeInt(tokenUsage.summary.longestStreakDays) !== undefined
      ? { longestStreakDays: optionalNonNegativeInt(tokenUsage.summary.longestStreakDays) }
      : {}),
    ...(optionalNonNegativeInt(tokenUsage.summary.peakDailyTokens) !== undefined
      ? { peakDailyTokens: optionalNonNegativeInt(tokenUsage.summary.peakDailyTokens) }
      : {}),
  };

  if (dailyBuckets.length === 0 && Object.keys(summary).length === 0) {
    return undefined;
  }

  return {
    checkedAt,
    scope: "account",
    dailyBuckets,
    summary,
  };
}

function normalizeCodexAccountUsage(
  rateLimits: CodexSchema.V2GetAccountRateLimitsResponse | undefined,
  tokenUsage: CodexSchema.V2GetAccountTokenUsageResponse | undefined,
  checkedAt: string,
  accountId: string | undefined,
): ServerProviderAccountUsage | undefined {
  const limits: ServerProviderUsageLimit[] = [];
  const seen = new Set<string>();
  const rateLimitResetCredits = normalizeCodexRateLimitResetCredits(
    rateLimits?.rateLimitResetCredits,
    accountId,
  );
  const appendLimit = (
    snapshot: CodexSchema.V2GetAccountRateLimitsResponse__RateLimitSnapshot,
    fallbackLimitId?: string,
  ) => {
    const normalized = normalizeCodexUsageLimit(snapshot, {
      ...(fallbackLimitId !== undefined ? { fallbackLimitId } : {}),
    });
    if (!normalized) return;

    const key = normalized.limitId ?? normalized.limitName ?? `limit-${limits.length}`;
    if (seen.has(key)) return;
    seen.add(key);
    limits.push(normalized);
  };

  if (rateLimits) {
    appendLimit(rateLimits.rateLimits);
  }
  const byLimitId = rateLimits?.rateLimitsByLimitId ?? {};
  for (const [limitId, snapshot] of Object.entries(byLimitId)) {
    appendLimit(snapshot, limitId);
  }

  const normalizedTokenUsage = normalizeCodexTokenUsage(tokenUsage, checkedAt);
  if (limits.length === 0 && !rateLimitResetCredits && !normalizedTokenUsage) return undefined;

  // A keyed feature bucket is not necessarily the account's plan.
  const primaryLimitId = optionalString(rateLimits?.rateLimits.limitId);
  const ordinaryUsageAllowed = rateLimits?.ordinaryUsageAllowed;
  return {
    source: "codex-rate-limits",
    checkedAt,
    ...(primaryLimitId ? { primaryLimitId } : {}),
    ...(typeof ordinaryUsageAllowed === "boolean" ? { ordinaryUsageAllowed } : {}),
    ...(rateLimitResetCredits ? { rateLimitResetCredits } : {}),
    limits,
    ...(normalizedTokenUsage ? { tokenUsage: normalizedTokenUsage } : {}),
  };
}

function findMatchingCodexLimitIndex(
  usage: ServerProviderAccountUsage,
  limitId: string | undefined,
): number {
  if (limitId !== undefined) {
    return usage.limits.findIndex((limit) => limit.limitId === limitId);
  }
  if (usage.primaryLimitId !== undefined) {
    const primaryIndex = usage.limits.findIndex((limit) => limit.limitId === usage.primaryLimitId);
    return primaryIndex >= 0 ? primaryIndex : usage.limits.length > 0 ? 0 : -1;
  }
  return usage.limits.length > 0 ? 0 : -1;
}

function reconcileSpendControlLimitReached(
  limit: ServerProviderSpendControlLimit,
  spendControlReached: boolean | undefined,
): ServerProviderSpendControlLimit {
  if (spendControlReached === true) {
    return limit.reached === true ? limit : { ...limit, reached: true };
  }
  if (spendControlReached === false && limit.reached !== undefined) {
    const { reached: _reached, ...rest } = limit;
    return rest;
  }
  return limit;
}

/** Freeze window and refusal times before a sparse notification advances the account time. */
function pinCodexRateLimitTimes(
  limit: ServerProviderUsageLimit,
  checkedAt: string,
): ServerProviderUsageLimit {
  const { primary, secondary, scoped } = limit;
  const pinPrimary = primary && primary.checkedAt === undefined;
  const pinSecondary = secondary && secondary.checkedAt === undefined;
  const pinScoped = scoped?.some((window) => window.checkedAt === undefined);
  const pinRefusal = limit.rateLimitReachedType && limit.rateLimitReachedCheckedAt === undefined;
  if (!pinPrimary && !pinSecondary && !pinScoped && !pinRefusal) return limit;
  return {
    ...limit,
    ...(pinRefusal ? { rateLimitReachedCheckedAt: checkedAt } : {}),
    ...(pinPrimary ? { primary: { ...primary, checkedAt } } : {}),
    ...(pinSecondary ? { secondary: { ...secondary, checkedAt } } : {}),
    ...(pinScoped && scoped
      ? {
          scoped: scoped.map((window) =>
            window.checkedAt === undefined ? { ...window, checkedAt } : window,
          ),
        }
      : {}),
  };
}

/**
 * Fold a sparse `account/rateLimits/updated` notification into the usage
 * snapshot from the last full probe. Per the app-server protocol, rolling
 * updates carry only changed values and must be merged into the most recent
 * `account/rateLimits/read` response. Returns `undefined` when the
 * notification carries nothing usable.
 */
export function mergeCodexAccountUsageRateLimits(
  current: ServerProviderAccountUsage | undefined,
  rateLimits: CodexSchema.V2AccountRateLimitsUpdatedNotification["rateLimits"],
  checkedAt: string,
): ServerProviderAccountUsage | undefined {
  const incomingLimitId = optionalString(rateLimits.limitId);
  const limitIndex = current ? findMatchingCodexLimitIndex(current, incomingLimitId) : -1;
  const existingLimit = current && limitIndex >= 0 ? current.limits[limitIndex] : undefined;
  const sparseLimit = normalizeCodexUsageLimit(rateLimits, {
    ...(existingLimit?.planType ? { inheritedPlanType: existingLimit.planType } : {}),
    checkedAt,
  });
  if (!sparseLimit) return undefined;

  if (!current) {
    return {
      source: "codex-rate-limits",
      checkedAt,
      // A rolling notification can describe a feature instead of the plan.
      // Keep its display label, but wait for the first full read to route.
      pendingPlanRead: true,
      ...(sparseLimit.limitId ? { primaryLimitId: sparseLimit.limitId } : {}),
      limits: [sparseLimit],
    };
  }

  const mergeIntoExisting = (limit: ServerProviderUsageLimit): ServerProviderUsageLimit => {
    const merged: ServerProviderUsageLimit = { ...limit, ...sparseLimit };
    // Preserve prior spend-control state and pin its original reading time so
    // an unrelated sparse window update never refreshes the cap's timestamp.
    const nextSpendControlReached =
      sparseLimit.spendControlReached !== undefined
        ? sparseLimit.spendControlReached
        : limit.spendControlReached;
    const nextSpendControlCheckedAt =
      sparseLimit.spendControlReached !== undefined
        ? sparseLimit.spendControlCheckedAt
        : limit.spendControlReached !== undefined
          ? (limit.spendControlCheckedAt ?? current.checkedAt)
          : undefined;

    let nextIndividualLimit: ServerProviderSpendControlLimit | undefined;
    if (sparseLimit.individualLimit !== undefined) {
      nextIndividualLimit = reconcileSpendControlLimitReached(
        sparseLimit.individualLimit,
        nextSpendControlReached,
      );
    } else if (limit.individualLimit !== undefined) {
      const pinned: ServerProviderSpendControlLimit = limit.individualLimit.checkedAt
        ? limit.individualLimit
        : { ...limit.individualLimit, checkedAt: current.checkedAt };
      nextIndividualLimit = reconcileSpendControlLimitReached(
        pinned,
        sparseLimit.spendControlReached,
      );
    }

    return {
      ...merged,
      ...(nextSpendControlReached !== undefined
        ? { spendControlReached: nextSpendControlReached }
        : {}),
      ...(nextSpendControlCheckedAt !== undefined
        ? { spendControlCheckedAt: nextSpendControlCheckedAt }
        : {}),
      ...(nextIndividualLimit !== undefined ? { individualLimit: nextIndividualLimit } : {}),
    };
  };

  /**
   * Pin un-updated spend-control timestamps on untouched buckets so advancing
   * `accountUsage.checkedAt` for another bucket never refreshes their cap's
   * apparent reading time.
   */
  const pinUntouchedSpendControl = (limit: ServerProviderUsageLimit): ServerProviderUsageLimit => {
    const needsIndividualPin =
      limit.individualLimit !== undefined && limit.individualLimit.checkedAt === undefined;
    const needsReachedPin =
      limit.spendControlReached !== undefined && limit.spendControlCheckedAt === undefined;
    if (!needsIndividualPin && !needsReachedPin) return limit;
    return {
      ...limit,
      ...(needsIndividualPin && limit.individualLimit
        ? { individualLimit: { ...limit.individualLimit, checkedAt: current.checkedAt } }
        : {}),
      ...(needsReachedPin ? { spendControlCheckedAt: current.checkedAt } : {}),
    };
  };

  const limits = current.limits.map((limit, index) => {
    // Pin only the old readings. Replacement windows inherit the new checkedAt.
    const previous = pinCodexRateLimitTimes(limit, current.checkedAt);
    return index === limitIndex ? mergeIntoExisting(previous) : pinUntouchedSpendControl(previous);
  });
  if (limitIndex === -1) limits.push(sparseLimit);
  return {
    ...current,
    ...(current.limits.length === 0 ? { pendingPlanRead: true as const } : {}),
    checkedAt,
    limits,
  };
}

function parseIsoMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function isSameCodexAuthAccount(
  left: ServerProvider["auth"],
  right: ServerProvider["auth"],
): boolean {
  if (left.status !== "authenticated" || right.status !== "authenticated") return false;
  if (left.type !== right.type || left.email !== right.email) return false;
  return sameUsageWorkspace(left, right);
}

/**
 * Reconcile a newly completed Codex probe snapshot against the live snapshot.
 * Probes fetch rate limits concurrently with models and skills, so a live
 * `account/rateLimits/updated` change that arrived after the
 * probe started must not be overwritten by the probe's older answer.
 */
export function reconcileCodexSnapshotAccountUsage(
  previous: ServerProvider,
  next: ServerProvider,
): ServerProvider {
  if (
    !isSameCodexAuthAccount(previous.auth, next.auth) ||
    previous.accountUsage?.source !== "codex-rate-limits"
  ) {
    return next;
  }
  const previousUsage = previous.accountUsage;
  const nextUsage = next.accountUsage;
  if (nextUsage !== undefined && nextUsage.source !== "codex-rate-limits") {
    return next;
  }
  const nextBaseMs = parseIsoMs(nextUsage?.checkedAt ?? next.checkedAt);
  if (nextBaseMs === undefined) return next;

  // Sparse notifications advance only the readings they supplied. Keep
  // their effective times when moving them under the probe's clock.
  const previousLimits = previousUsage.limits.map((limit) =>
    pinCodexRateLimitTimes(limit, previousUsage.checkedAt),
  );
  const newerWindow = (live?: ServerProviderUsageWindow, probe?: ServerProviderUsageWindow) => {
    const liveMs = parseIsoMs(live?.checkedAt);
    const probeMs = parseIsoMs(probe?.checkedAt) ?? nextBaseMs;
    return liveMs !== undefined && liveMs > probeMs ? live : undefined;
  };
  // A null in a sparse notification means unavailable. A later full
  // probe that no longer reports the refusal can clear it.
  const hasNewerRefusal = (live: ServerProviderUsageLimit, probe?: ServerProviderUsageLimit) => {
    const liveMs = parseIsoMs(live.rateLimitReachedCheckedAt);
    const probeMs = parseIsoMs(probe?.rateLimitReachedCheckedAt) ?? nextBaseMs;
    return live.rateLimitReachedType !== undefined && liveMs !== undefined && liveMs > probeMs;
  };

  let changed = false;
  const matchedPrevIndexes = new Set<number>();
  const reconciledExisting = (nextUsage?.limits ?? []).map((nextLimit) => {
    const prevIndex = findMatchingCodexLimitIndex(previousUsage, nextLimit.limitId);
    const prevLimit = prevIndex >= 0 ? previousLimits[prevIndex] : undefined;
    if (!prevLimit) return nextLimit;
    matchedPrevIndexes.add(prevIndex);

    const prevReachedMs = parseIsoMs(prevLimit.spendControlCheckedAt);
    const nextReachedMs = parseIsoMs(nextLimit.spendControlCheckedAt) ?? nextBaseMs;
    const keepPrevReached =
      prevLimit.spendControlReached !== undefined &&
      prevReachedMs !== undefined &&
      prevReachedMs > nextReachedMs;

    const prevIndividualMs = parseIsoMs(prevLimit.individualLimit?.checkedAt);
    const nextIndividualMs = parseIsoMs(nextLimit.individualLimit?.checkedAt) ?? nextBaseMs;
    const keepPrevIndividual =
      prevLimit.individualLimit !== undefined &&
      prevIndividualMs !== undefined &&
      prevIndividualMs > nextIndividualMs;

    const primary = newerWindow(prevLimit.primary, nextLimit.primary);
    const secondary = newerWindow(prevLimit.secondary, nextLimit.secondary);
    const keepRefusal = hasNewerRefusal(prevLimit, nextLimit);
    if (!primary && !secondary && !keepPrevReached && !keepPrevIndividual && !keepRefusal) {
      return nextLimit;
    }
    changed = true;

    const spendControlReached = keepPrevReached
      ? prevLimit.spendControlReached
      : nextLimit.spendControlReached;
    const spendControlCheckedAt = keepPrevReached
      ? prevLimit.spendControlCheckedAt
      : nextLimit.spendControlCheckedAt;
    const baseIndividual = keepPrevIndividual
      ? prevLimit.individualLimit
      : nextLimit.individualLimit;
    const winningIndividualMs = keepPrevIndividual ? prevIndividualMs : nextIndividualMs;
    const winningReachedMs = keepPrevReached ? prevReachedMs : nextReachedMs;
    const individualLimit =
      baseIndividual && spendControlReached !== undefined && winningReachedMs >= winningIndividualMs
        ? reconcileSpendControlLimitReached(baseIndividual, spendControlReached)
        : baseIndividual;

    return {
      ...nextLimit,
      ...(primary ? { primary } : {}),
      ...(secondary ? { secondary } : {}),
      ...(keepRefusal
        ? {
            rateLimitReachedType: prevLimit.rateLimitReachedType,
            rateLimitReachedCheckedAt: prevLimit.rateLimitReachedCheckedAt,
          }
        : {}),
      ...(spendControlReached !== undefined ? { spendControlReached } : {}),
      ...(spendControlCheckedAt !== undefined ? { spendControlCheckedAt } : {}),
      ...(individualLimit !== undefined ? { individualLimit } : {}),
    };
  });

  // A failed read or a newly introduced limit ID can leave a live bucket
  // entirely absent from the probe.
  const carriedUnmatched: ServerProviderUsageLimit[] = [];
  previousLimits.forEach((prevLimit, index) => {
    if (matchedPrevIndexes.has(index)) return;
    const prevReachedMs = parseIsoMs(prevLimit.spendControlCheckedAt);
    const prevIndividualMs = parseIsoMs(prevLimit.individualLimit?.checkedAt);
    const hasNewerReached =
      prevLimit.spendControlReached !== undefined &&
      prevReachedMs !== undefined &&
      prevReachedMs > nextBaseMs;
    const hasNewerIndividual =
      prevLimit.individualLimit !== undefined &&
      prevIndividualMs !== undefined &&
      prevIndividualMs > nextBaseMs;
    const keepRefusal = hasNewerRefusal(prevLimit);
    if (
      !keepRefusal &&
      !hasNewerReached &&
      !hasNewerIndividual &&
      !newerWindow(prevLimit.primary) &&
      !newerWindow(prevLimit.secondary)
    ) {
      return;
    }
    changed = true;
    // A newer window can keep this bucket after a full read cleared its refusal.
    const {
      rateLimitReachedType: _type,
      rateLimitReachedCheckedAt: _at,
      ...withoutRefusal
    } = prevLimit;
    carriedUnmatched.push(keepRefusal ? prevLimit : withoutRefusal);
  });

  if (!changed) return next;
  const limits = [...reconciledExisting, ...carriedUnmatched];
  const baseUsage: ServerProviderAccountUsage = nextUsage ?? {
    source: "codex-rate-limits",
    checkedAt: next.checkedAt,
    limits: [],
  };
  // A carried label is useful for display. Only a plan present in the
  // probe itself can confirm the allowance for automatic routing.
  const inheritedPlanId =
    baseUsage.primaryLimitId === undefined ? previousUsage.primaryLimitId : undefined;
  const pendingPlanRead =
    !baseUsage.limits.some((limit) => limit.limitId === baseUsage.primaryLimitId) ||
    inheritedPlanId !== undefined ||
    (baseUsage.primaryLimitId === undefined && previousUsage.pendingPlanRead);
  return {
    ...next,
    accountUsage: {
      ...baseUsage,
      ...(pendingPlanRead ? { pendingPlanRead: true as const } : {}),
      ...(inheritedPlanId ? { primaryLimitId: inheritedPlanId } : {}),
      limits,
    },
  };
}

function mapCodexModelCapabilities(
  model: CodexSchema.V2ModelListResponse__Model,
): ModelCapabilities {
  const reasoningOptions = model.supportedReasoningEfforts.map(
    ({ reasoningEffort, description }) => {
      const normalizedDescription = optionalString(description);
      return {
        id: reasoningEffort,
        label: reasoningEffortLabel(reasoningEffort),
        ...(normalizedDescription ? { description: normalizedDescription } : {}),
        ...(reasoningEffort === model.defaultReasoningEffort ? { isDefault: true } : {}),
      };
    },
  );
  const defaultReasoning = reasoningOptions.find((option) => option.isDefault)?.id;
  const serviceTierOptions = mapCodexServiceTierOptions(model);
  const defaultServiceTier = serviceTierOptions.find((option) => option.isDefault)?.id;
  const supportsLegacyFastMode =
    serviceTierOptions.length === 0 && (model.additionalSpeedTiers ?? []).includes("fast");
  const inputModalities = (model.inputModalities ?? DEFAULT_CODEX_INPUT_MODALITIES).filter(
    (modality): modality is "text" | "image" => modality === "text" || modality === "image",
  );
  return createModelCapabilities({
    inputModalities,
    supportsPersonality: model.supportsPersonality ?? false,
    optionDescriptors: [
      ...(reasoningOptions.length > 0
        ? [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select" as const,
              options: reasoningOptions,
              ...(defaultReasoning ? { currentValue: defaultReasoning } : {}),
            },
          ]
        : []),
      ...(serviceTierOptions.length > 0
        ? [
            {
              id: "serviceTier",
              label: "Speed",
              ...(serviceTierOptions.length === 2
                ? {
                    description:
                      optionalString(model.serviceTiers?.[0]?.description) ??
                      CODEX_FAST_MODE_DESCRIPTION,
                  }
                : {}),
              type: "select" as const,
              options: serviceTierOptions,
              ...(defaultServiceTier ? { currentValue: defaultServiceTier } : {}),
            },
          ]
        : []),
      ...(supportsLegacyFastMode
        ? [
            {
              id: "fastMode",
              label: "Fast Mode",
              description: CODEX_FAST_MODE_DESCRIPTION,
              type: "boolean" as const,
            },
          ]
        : []),
    ],
  });
}

function mapCodexModelUpgradeInfo(
  upgradeInfo: CodexSchema.V2ModelListResponse__ModelUpgradeInfo | null | undefined,
): ModelUpgradeInfo | undefined {
  const model = optionalString(upgradeInfo?.model);
  if (!model) {
    return undefined;
  }

  const mapped: Types.Mutable<ModelUpgradeInfo> = { model };
  const modelLink = optionalString(upgradeInfo?.modelLink);
  const upgradeCopy = optionalString(upgradeInfo?.upgradeCopy);
  const migrationMarkdown = optionalString(upgradeInfo?.migrationMarkdown);
  if (modelLink) mapped.modelLink = modelLink;
  if (upgradeCopy) mapped.upgradeCopy = upgradeCopy;
  if (migrationMarkdown) mapped.migrationMarkdown = migrationMarkdown;
  // Codex reports the retirement as Unix seconds.
  const retirementAt = upgradeInfo?.retirementAt;
  if (typeof retirementAt === "number" && Number.isFinite(retirementAt) && retirementAt > 0) {
    mapped.retiresAt = new Date(retirementAt * 1000).toISOString();
  }
  return mapped;
}

function mapCodexServiceTierOptions(model: CodexSchema.V2ModelListResponse__Model) {
  const serviceTiers = model.serviceTiers ?? [];
  if (serviceTiers.length === 0) {
    return [];
  }

  const configuredDefaultServiceTier = optionalString(model.defaultServiceTier);
  const hasConfiguredDefaultServiceTier =
    configuredDefaultServiceTier !== undefined &&
    serviceTiers.some((tier) => tier.id === configuredDefaultServiceTier);
  const defaultOption: {
    id: string;
    label: string;
    isDefault?: true;
  } = {
    id: DEFAULT_CODEX_SERVICE_TIER_SELECTION,
    label: DEFAULT_CODEX_SERVICE_TIER_LABEL,
  };
  if (!hasConfiguredDefaultServiceTier) {
    defaultOption.isDefault = true;
  }

  return [
    defaultOption,
    ...serviceTiers.map((tier) => {
      const description = optionalString(tier.description);
      const option: {
        id: string;
        label: string;
        description?: string;
        isDefault?: true;
      } = {
        id: tier.id,
        label: tier.name,
      };
      if (description) {
        option.description = description;
      }
      if (tier.id === configuredDefaultServiceTier) {
        option.isDefault = true;
      }
      return option;
    }),
  ];
}

const toDisplayName = (model: CodexSchema.V2ModelListResponse__Model): string => {
  // Capitalize 'gpt' to 'GPT-' and capitalize any letter following a dash
  return model.displayName
    .replace(/^gpt/i, "GPT") // Handle start with 'gpt' or 'GPT'
    .replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase());
};

export function parseCodexModelListResponse(
  response: CodexSchema.V2ModelListResponse,
): ReadonlyArray<ServerProviderModel> {
  return response.data.map((model) => {
    const mapped: Types.Mutable<ServerProviderModel> = {
      slug: model.model,
      name: toDisplayName(model),
      isCustom: false,
      capabilities: mapCodexModelCapabilities(model),
    };
    const description = optionalString(model.description);
    const availabilityMessage = optionalString(model.availabilityNux?.message);
    const upgrade = optionalString(model.upgrade);
    const upgradeInfo = mapCodexModelUpgradeInfo(model.upgradeInfo);
    if (description) mapped.description = description;
    if (model.isDefault) mapped.isDefault = true;
    if (model.hidden) mapped.isHidden = true;
    if (availabilityMessage) mapped.availabilityMessage = availabilityMessage;
    if (upgrade) mapped.upgrade = upgrade;
    if (upgradeInfo) mapped.upgradeInfo = upgradeInfo;
    return mapped;
  });
}

function appendCustomCodexModels(
  models: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderModel> {
  if (customModels.length === 0) {
    return models;
  }

  const seen = new Set(models.map((model) => model.slug));
  const fallbackCapabilities = models.find((model) => model.capabilities)?.capabilities ?? null;
  const customEntries: ServerProviderModel[] = [];
  for (const rawModel of customModels) {
    const slug = rawModel.trim();
    if (!slug || seen.has(slug)) {
      continue;
    }
    seen.add(slug);
    customEntries.push({
      slug,
      name: slug,
      isCustom: true,
      capabilities: fallbackCapabilities,
    });
  }
  return customEntries.length === 0 ? models : [...models, ...customEntries];
}

export function parseCodexSkillsListResponse(
  response: CodexSchema.V2SkillsListResponse,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> {
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const skills = matchingEntry
    ? matchingEntry.skills
    : response.data.flatMap((entry) => entry.skills);

  return skills.map((skill) => {
    const shortDescription =
      skill.shortDescription ?? skill.interface?.shortDescription ?? undefined;

    const parsedSkill: Types.Mutable<ServerProviderSkill> = {
      name: skill.name,
      path: skill.path,
      enabled: skill.enabled,
    };

    if (skill.description) {
      parsedSkill.description = skill.description;
    }
    if (skill.scope) {
      parsedSkill.scope = skill.scope;
    }
    if (skill.interface?.displayName) {
      parsedSkill.displayName = skill.interface.displayName;
    }
    if (shortDescription) {
      parsedSkill.shortDescription = shortDescription;
    }

    return parsedSkill;
  });
}

export const requestCodexModelCatalog = Effect.fn("requestCodexModelCatalog")(function* (
  client: CodexClient.CodexAppServerClientShape,
) {
  const models: CodexSchema.V2ModelListResponse__Model[] = [];
  let cursor: string | null | undefined = undefined;

  do {
    const response: CodexSchema.V2ModelListResponse = yield* client.request(
      "model/list",
      cursor ? { cursor } : {},
    );
    models.push(...response.data);
    cursor = response.nextCursor;
  } while (cursor);

  return models;
});

export function buildCodexInitializeParams(): CodexSchema.V1InitializeParams {
  return {
    clientInfo: {
      name: "threadlines_desktop",
      title: "Threadlines Desktop",
      version: packageJson.version,
    },
    capabilities: {
      experimentalApi: true,
    },
  };
}

export const makeCodexAppServerClient = Effect.fn("makeCodexAppServerClient")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  if (!isCommandAvailable(input.binaryPath, { env: input.environment ?? process.env })) {
    return yield* new CodexErrors.CodexAppServerSpawnError({
      command: [input.binaryPath, ...CODEX_APP_SERVER_ARGS].join(" "),
      cause: new Error("Codex CLI is not available on PATH."),
    });
  }

  // `~` is not shell-expanded when env vars are set via `child_process.spawn`,
  // so `CODEX_HOME=~/.codex_work` would reach codex verbatim and trip
  // "CODEX_HOME points to '~/.codex_work', but that path does not exist".
  // Expand here for parity with `CodexTextGeneration`/`CodexSessionRuntime`.
  const resolvedHomePath = input.homePath ? expandHomePath(input.homePath) : undefined;
  const clientContext = yield* Layer.build(
    CodexClient.layerCommand({
      ...codexAppServerCommandOptions(input.binaryPath, input.environment),
      cwd: input.cwd,
      env: {
        ...(input.environment ?? process.env),
        ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
      },
      bufferNotifications: false,
      bufferRequests: false,
    }),
  );
  return yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
    Effect.provide(clientContext),
  );
});

export const initializeCodexAppServerClient = Effect.fn("initializeCodexAppServerClient")(
  function* (client: CodexClient.CodexAppServerClientShape) {
    const initialize = yield* client.request("initialize", buildCodexInitializeParams());
    yield* client.notify("initialized", undefined);
    return initialize;
  },
);

const probeCodexAppServerProvider = Effect.fn("probeCodexAppServerProvider")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly cwd: string;
  readonly customModels?: ReadonlyArray<string>;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  const client = yield* makeCodexAppServerClient(input);
  const initialize = yield* initializeCodexAppServerClient(client);

  // Extract the version string after the first '/' in userAgent, up to the next space or the end
  const versionMatch = initialize.userAgent.match(/\/([^\s]+)/);
  const version = versionMatch ? versionMatch[1] : undefined;

  // The provider list is read beside the account, ahead of the signed-out
  // return below: a Codex moved back to OpenAI while signed out must still
  // say so, or the gateway it left would stay remembered.
  const [accountResponse, modelProviders] = yield* Effect.all(
    [client.request("account/read", {}), readCodexModelProviders(client)],
    { concurrency: "unbounded" },
  );
  if (!accountResponse.account && accountResponse.requiresOpenaiAuth) {
    return {
      account: accountResponse,
      ...(modelProviders ? { modelProviders } : {}),
      version,
      models: appendCustomCodexModels([], input.customModels ?? []),
      skills: [],
    } satisfies CodexAppServerProviderSnapshot;
  }

  const [skillsResponse, models, rateLimits, tokenUsage, accountSessions, gateway, securitySetup] =
    yield* Effect.all(
      [
        client.request("skills/list", {
          cwds: [input.cwd],
        }),
        requestCodexModelCatalog(client).pipe(
          Effect.map((data) => parseCodexModelListResponse({ data })),
        ),
        client.request("account/rateLimits/read", null).pipe(Effect.orElseSucceed(() => undefined)),
        client.request("account/usage/read", {}).pipe(Effect.orElseSucceed(() => undefined)),
        accountResponse.account?.type === "chatgpt"
          ? readCodexAccountSessions(client)
          : Effect.succeed(undefined),
        readCodexGatewayConfig(client, modelProviders),
        accountResponse.account?.type === "chatgpt"
          ? readCodexSecuritySetup(client)
          : Effect.succeed(undefined),
      ],
      { concurrency: "unbounded" },
    );

  return {
    account: accountResponse,
    ...(accountSessions ? { accountSessions } : {}),
    ...(rateLimits ? { rateLimits } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(modelProviders ? { modelProviders } : {}),
    ...(securitySetup ? { securitySetup } : {}),
    ...(gateway ? { gateway } : {}),
    version,
    models: appendCustomCodexModels(models, input.customModels ?? []),
    skills: parseCodexSkillsListResponse(skillsResponse, input.cwd),
  } satisfies CodexAppServerProviderSnapshot;
});

/**
 * How long the status check waits for the workspace list. Its names come from
 * OpenAI's servers; a slow answer only hides the switcher, never the check.
 */
const CODEX_ACCOUNT_SESSIONS_TIMEOUT = Duration.seconds(8);

/**
 * The ChatGPT logins Codex holds, with their workspaces' names and kinds
 * (refreshed from OpenAI: without it only the selected workspace's id is
 * known). Undefined from a Codex without it (before 0.167), on a failure, or
 * when it doesn't answer in time.
 */
export const readCodexAccountSessions = (
  client: CodexClient.CodexAppServerClientShape,
  options = { refreshWorkspaceMetadata: true },
) =>
  client.request("accountSession/list", options).pipe(
    Effect.timeoutOption(CODEX_ACCOUNT_SESSIONS_TIMEOUT),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * How long the status check waits for an answer it can do without. A request
 * Codex never answers would otherwise hold the whole check until it times out
 * and reports nothing at all.
 */
const CODEX_OPTIONAL_READ_TIMEOUT = Duration.seconds(8);

/**
 * Codex's model providers and its default one. Undefined from a Codex without
 * the request (before 0.168), on a failure (a kind of provider these bindings
 * don't know yet fails to decode), or when it doesn't answer in time.
 */
export const readCodexModelProviders = (client: CodexClient.CodexAppServerClientShape) =>
  client.request("modelProvider/list", {}).pipe(
    Effect.timeoutOption(CODEX_OPTIONAL_READ_TIMEOUT),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * OpenAI's security reminder for the signed-in ChatGPT account, asked of its
 * servers. Undefined from a Codex without the request (before 0.169), on a
 * failure, or when it doesn't answer in time.
 */
export const readCodexSecuritySetup = (client: CodexClient.CodexAppServerClientShape) =>
  client.request("account/securitySetup/read", undefined).pipe(
    Effect.timeoutOption(CODEX_OPTIONAL_READ_TIMEOUT),
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
  );

/** Codex's default model provider, when it is not OpenAI's own. */
function codexNonOpenAiDefaultProvider(
  providers: CodexSchema.V2ModelProviderListResponse | undefined,
) {
  const provider = providers?.data.find((entry) => entry.id === providers.defaultProviderId);
  return provider && provider.settings.type !== "openai" && provider.id.trim() !== ""
    ? provider
    : undefined;
}

/**
 * What Codex's config says about the provider its chats run on: the model it
 * names, and the provider's own definition. `config` is the answer to
 * `config/read`, or undefined when Codex gave none. Undefined on OpenAI.
 */
export function codexGatewayConfigFromReads(
  providers: CodexSchema.V2ModelProviderListResponse | undefined,
  config: CodexSchema.V2ConfigReadResponse | undefined,
): CodexGatewayConfig | undefined {
  const provider = codexNonOpenAiDefaultProvider(providers);
  if (!provider) return undefined;
  if (!config) return { providerId: provider.id, configRead: false };
  const model = optionalString(config.config.model);
  const definitions: unknown = config.config.model_providers;
  const definition =
    typeof definitions === "object" && definitions !== null
      ? (definitions as { readonly [id: string]: unknown })[provider.id]
      : undefined;
  return {
    providerId: provider.id,
    configRead: true,
    ...(model ? { model } : {}),
    ...(definition !== undefined && definition !== null ? { definition } : {}),
  };
}

/** Reads Codex's config only when its chats run somewhere other than OpenAI. */
const readCodexGatewayConfig = (
  client: CodexClient.CodexAppServerClientShape,
  providers: CodexSchema.V2ModelProviderListResponse | undefined,
) =>
  codexNonOpenAiDefaultProvider(providers) === undefined
    ? Effect.succeed(undefined)
    : client.request("config/read", {}).pipe(
        Effect.timeoutOption(CODEX_OPTIONAL_READ_TIMEOUT),
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
        Effect.map((config) => codexGatewayConfigFromReads(providers, config)),
      );

/**
 * The model list with the model Codex's config names, as the default. On a
 * gateway Codex lists the gateway's own catalog when the gateway serves one at
 * `/models` (Codex 0.174 and later), and otherwise OpenAI's models, marking
 * one of them default though the gateway may not serve it. Either way the
 * config's model is the one known to work there. Added when the list lacks
 * it, shown when the list hides it,
 * and no longer a custom model when the user had added it by hand.
 */
export function withCodexConfigModel(
  models: ReadonlyArray<ServerProviderModel>,
  configModel: string | undefined,
): ReadonlyArray<ServerProviderModel> {
  const slug = configModel?.trim();
  if (!slug) return models;
  const withoutDefault = models.map(({ isDefault: _isDefault, ...model }) => model);
  const index = withoutDefault.findIndex((model) => model.slug === slug);
  if (index >= 0) {
    return withoutDefault.map((model, position) => {
      if (position !== index) return model;
      // One the user also added by hand is Codex's own from here on: only a
      // model that is not custom can be the default.
      const { isHidden: _isHidden, ...shown } = model;
      return { ...shown, isCustom: false, isDefault: true };
    });
  }
  return [
    ...withoutDefault,
    {
      slug,
      name: slug,
      description: "The model set in Codex's config.",
      isCustom: false,
      isDefault: true,
      capabilities: models.find((model) => model.capabilities)?.capabilities ?? null,
    },
  ];
}

/**
 * What the last status checks learned about the provider Codex's chats run
 * on, for what reads it between checks: one-shot runs (titles, commit
 * messages) and the model list. One per Codex instance. Read it through
 * `currentCodexModelProvider`, which lets it lapse.
 */
export interface CodexModelProviderMemory {
  /** When Codex last said which providers it has, whatever the answer. */
  answeredAtMs?: number | undefined;
  last?:
    | {
        readonly providerId: string;
        /** When Codex last named this provider as its default. */
        readonly confirmedAtMs: number;
        readonly model?: string | undefined;
        /** Absent when the config was never read, or the provider needs Codex's stored sign-in. */
        readonly launch?: CodexModelProviderLaunch | undefined;
        /** Counts spend itself (`codexGatewayMetersSpend`). */
        readonly metersSpend?: true;
      }
    | undefined;
}

/**
 * How long a gateway stays remembered without Codex naming it again: three
 * scheduled checks. Past it, a Codex that can no longer be asked (an older
 * version put back, a check that keeps failing) is not assumed to still be on
 * a gateway the user may have removed.
 */
const CODEX_MODEL_PROVIDER_MEMORY_MS = 15 * 60_000;

/** The remembered gateway, while Codex named it recently enough to go by. */
export function currentCodexModelProvider(
  memory: CodexModelProviderMemory,
  nowMs: number,
): CodexModelProviderMemory["last"] {
  const last = memory.last;
  if (last && nowMs - last.confirmedAtMs > CODEX_MODEL_PROVIDER_MEMORY_MS) {
    memory.last = undefined;
  }
  return memory.last;
}

/**
 * Whether Codex said recently enough which providers it has for the memory to
 * be gone by. Not so right after a start, or while its status checks fail.
 */
export function isCodexModelProviderKnown(
  memory: CodexModelProviderMemory,
  nowMs: number,
): boolean {
  return (
    memory.answeredAtMs !== undefined &&
    nowMs - memory.answeredAtMs <= CODEX_MODEL_PROVIDER_MEMORY_MS
  );
}

/**
 * Asks Codex only which provider its chats run on: two reads of its own
 * config, with none of a status check's calls to OpenAI. For a title or
 * commit message that cannot wait out a slow check and must not guess.
 * Undefined when Codex does not say.
 */
export const probeCodexGateway = Effect.fn("probeCodexGateway")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  const client = yield* makeCodexAppServerClient(input);
  yield* initializeCodexAppServerClient(client);
  const modelProviders = yield* readCodexModelProviders(client);
  if (!modelProviders) return undefined;
  const gateway = yield* readCodexGatewayConfig(client, modelProviders);
  return { modelProviders, ...(gateway ? { gateway } : {}) } satisfies Pick<
    CodexAppServerProviderSnapshot,
    "modelProviders" | "gateway"
  >;
});

/**
 * The gateway a check goes by, remembered for the next one. A check that
 * could not ask Codex which providers it has says nothing, so what was known
 * stands for a while; one that got the provider but not its config keeps
 * what was known of that same provider. Codex's own answer that it is on
 * OpenAI forgets it at once.
 */
export function codexGatewayForCheck(
  snapshot: Pick<CodexAppServerProviderSnapshot, "modelProviders" | "gateway">,
  memory: CodexModelProviderMemory,
  nowMs: number,
): CodexModelProviderMemory["last"] {
  if (snapshot.modelProviders === undefined) return currentCodexModelProvider(memory, nowMs);
  memory.answeredAtMs = nowMs;
  const gateway = snapshot.gateway;
  if (!gateway) {
    memory.last = undefined;
  } else if (gateway.configRead) {
    memory.last = {
      providerId: gateway.providerId,
      confirmedAtMs: nowMs,
      model: gateway.model,
      launch: codexModelProviderLaunch(gateway),
      ...(codexGatewayMetersSpend(gateway) ? { metersSpend: true } : {}),
    };
  } else {
    memory.last = {
      ...(memory.last?.providerId === gateway.providerId ? memory.last : {}),
      providerId: gateway.providerId,
      confirmedAtMs: nowMs,
    };
  }
  return memory.last;
}

/**
 * Where new Codex chats run, when that is not OpenAI: the default model
 * provider of the user's Codex config, such as a company gateway. None for
 * OpenAI itself, and none when the account already is the provider (Amazon
 * Bedrock and Google Cloud sign in as accounts and are named there).
 */
export function codexModelProviderForCheck(
  account: CodexAppServerProviderSnapshot["account"],
  providers: CodexAppServerProviderSnapshot["modelProviders"],
): ServerProviderModelProvider | undefined {
  if (!providers) return undefined;
  const accountType = account.account?.type;
  if (accountType === "amazonBedrock" || accountType === "gcp") return undefined;
  const provider = codexNonOpenAiDefaultProvider(providers);
  if (!provider) return undefined;
  const id = provider.id.trim();
  return { id, name: singleLine(provider.name, MAX_MODEL_PROVIDER_NAME) ?? id };
}

const MAX_MODEL_PROVIDER_NAME = 60;
const MAX_SECURITY_NOTICE_TITLE = 120;
const MAX_SECURITY_NOTICE_DESCRIPTION = 400;
const MAX_SECURITY_NOTICE_ACTION_LABEL = 40;

/** Text from outside, as one bounded line: no line breaks or control characters. */
function singleLine(value: string | null | undefined, maxLength: number): string | undefined {
  // oxlint-disable-next-line no-control-regex
  const flat = (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ");
  const trimmed = flat.replace(/\s+/gu, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1).trimEnd()}…` : trimmed;
}

/** OpenAI's own sites: the only places a security notice's button may lead. */
const CODEX_SECURITY_NOTICE_HOSTS = ["openai.com", "chatgpt.com"] as const;

/**
 * A security notice's link, kept only when it is an https page on one of
 * OpenAI's sites. The address comes from a server, and the row opens it on a
 * click, so anything else is dropped rather than shown.
 */
function codexSecurityNoticeUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  const host = url.hostname.toLowerCase();
  return CODEX_SECURITY_NOTICE_HOSTS.some((site) => host === site || host.endsWith(`.${site}`))
    ? url.toString()
    : undefined;
}

/**
 * The last security notice a status check read and the account it was for,
 * kept for the checks that get no answer (OpenAI slow). One per Codex
 * instance. It is shown again only to the very same user and workspace: a
 * workspace switch, another login or a sign-out forgets it.
 */
export interface CodexSecurityNoticeMemory {
  last?:
    | {
        readonly identity: string;
        readonly notice: ServerProviderSecurityNotice;
      }
    | undefined;
}

/**
 * The security notice for a check: the one it read, when it is for the
 * account in use, else the remembered one of the same user and workspace.
 */
export function codexSecurityNoticeForCheck(
  account: CodexAppServerProviderSnapshot["account"],
  read: CodexAppServerProviderSnapshot["securitySetup"],
  memory: CodexSecurityNoticeMemory | undefined,
): ServerProviderSecurityNotice | undefined {
  const userId = optionalString(account.userId);
  const workspaceId = optionalString(account.workspaceRouting?.chatgptAccountId);
  if (account.account?.type !== "chatgpt" || !userId || !workspaceId) {
    if (memory) memory.last = undefined;
    return undefined;
  }
  const identity = `${userId}\n${workspaceId}`;
  if (read === undefined) {
    const last = memory?.last;
    if (last?.identity === identity) return last.notice;
    if (memory) memory.last = undefined;
    return undefined;
  }
  const raw = read.notice;
  const title = singleLine(raw?.title, MAX_SECURITY_NOTICE_TITLE);
  // Codex binds a notice to the account that fetched it; one for anyone else
  // is not this person's to act on.
  if (!raw || !title || raw.userId !== userId || raw.accountId !== workspaceId) {
    if (memory) memory.last = undefined;
    return undefined;
  }
  const description = singleLine(raw.description, MAX_SECURITY_NOTICE_DESCRIPTION);
  const label = singleLine(raw.action.label, MAX_SECURITY_NOTICE_ACTION_LABEL);
  const url = codexSecurityNoticeUrl(raw.action.url);
  const notice: ServerProviderSecurityNotice = {
    title,
    ...(description ? { description } : {}),
    ...(label && url ? { action: { label, url } } : {}),
  };
  if (memory) memory.last = { identity, notice };
  return notice;
}

export function activeCodexSession(sessions: CodexSchema.V2AccountSessionsResponse) {
  return (
    sessions.sessions.find((session) => session.sessionId === sessions.activeSessionId) ??
    sessions.sessions.find((session) => session.isActive)
  );
}

/** Only the active login's selected workspace is in use, even when logins share it. */
export function codexWorkspacesFromSessions(
  sessions: CodexSchema.V2AccountSessionsResponse | undefined,
): ReadonlyArray<ServerProviderWorkspace> | undefined {
  if (!sessions) return undefined;
  const active = activeCodexSession(sessions);
  const multi = sessions.supportsChatgptAccountSwitching === true;
  const logins = multi ? sessions.sessions : active ? [active] : [];
  if (!logins.some((login) => login.workspaces.length > 0)) return undefined;
  return logins.flatMap((login, index) => {
    const loginLabel = login.email?.trim() || login.displayName?.trim() || `Account ${index + 1}`;
    return login.workspaces.flatMap((workspace) => {
      const id = workspace.accountId.trim();
      if (!id) return [];
      const current = login === active && id === login.selectedWorkspaceAccountId;
      if (
        !current &&
        (workspace.isDeactivated ||
          workspace.canAccessWithSession === false ||
          workspace.isFedrampCompliantWorkspace)
      )
        return [];
      const name = workspace.name?.trim();
      const kind = workspace.kind?.trim();
      return [
        {
          id,
          ...(multi ? { sessionId: login.sessionId, loginLabel } : {}),
          ...(name ? { name } : {}),
          ...(kind ? { kind } : {}),
          current,
        },
      ];
    });
  });
}

type CodexWorkspaceStatus = Pick<
  ServerProvider["auth"],
  "workspaces" | "supportsChatgptAccountSwitching"
>;

/**
 * The last workspace list a status check read, for the checks that can't read
 * one (OpenAI slow to answer): the Workspace setting, and a switch it is
 * running, stay put instead of blinking out. Each Codex instance forgets its
 * list on sign-out or when it sees an account outside the saved logins.
 */
export interface CodexWorkspaceMemory {
  last?:
    | {
        readonly email: string;
        readonly activeSessionId: string | undefined;
        readonly savedLogins: ReadonlyArray<{
          readonly email: string;
          readonly sessionId: string;
          readonly selectedId: string | undefined;
        }>;
        readonly status: CodexWorkspaceStatus;
      }
    | undefined;
}

/**
 * The workspaces for a check: the ones it read, else the remembered ones of
 * a known login, re-marked with the workspace Codex says is selected now.
 */
function codexWorkspacesForCheck(
  account: CodexAppServerProviderSnapshot["account"],
  sessions: CodexAppServerProviderSnapshot["accountSessions"],
  memory: CodexWorkspaceMemory | undefined,
): CodexWorkspaceStatus {
  if (account.account?.type !== "chatgpt") {
    if (memory) memory.last = undefined;
    return {};
  }
  const email = account.account.email?.trim().toLowerCase() ?? "";
  const workspaces = codexWorkspacesFromSessions(sessions);
  // Keep the previous active-only list on empty legacy reads. A fresh
  // capability change must always replace the cached logins.
  if (
    sessions &&
    (workspaces ||
      sessions.supportsChatgptAccountSwitching === true ||
      memory?.last?.status.supportsChatgptAccountSwitching)
  ) {
    const status = {
      ...(workspaces ? { workspaces } : {}),
      ...(sessions.supportsChatgptAccountSwitching === true
        ? { supportsChatgptAccountSwitching: true }
        : {}),
    };
    if (memory) {
      memory.last = {
        email,
        activeSessionId: activeCodexSession(sessions)?.sessionId,
        // A display name can look like an email. Only match actual login addresses.
        savedLogins: sessions.supportsChatgptAccountSwitching
          ? sessions.sessions.map((login) => ({
              email: login.email?.trim().toLowerCase() ?? "",
              sessionId: login.sessionId,
              selectedId: login.selectedWorkspaceAccountId ?? undefined,
            }))
          : [],
        status,
      };
    }
    return status;
  }
  const last = memory?.last;
  const switched =
    email && last?.email !== email
      ? last?.savedLogins.find((login) => login.email === email)
      : undefined;
  if (!last || (last.email !== email && !switched)) {
    if (memory) memory.last = undefined;
    return {};
  }
  const selectedId = account.workspaceRouting?.chatgptAccountId ?? switched?.selectedId;
  if ((!selectedId && !switched) || !last.status.workspaces) return last.status;
  const activeSessionId = switched?.sessionId ?? last.activeSessionId;
  return {
    ...last.status,
    workspaces: last.status.workspaces.map((workspace) => ({
      ...workspace,
      current:
        workspace.id === selectedId &&
        (!workspace.sessionId || workspace.sessionId === activeSessionId),
    })),
  };
}

/**
 * An opaque name for the user and workspace Codex is signed in to, undefined
 * when signed out. Codex can leave the workspace out of the account; the
 * active login has it too. Whatever it doesn't say counts as empty, so a
 * sign-in it says more about still gets another name.
 */
function codexAccountId(
  account: CodexSchema.V2GetAccountResponse,
  sessions: CodexSchema.V2AccountSessionsResponse | undefined,
): string | undefined {
  if (!account.account) return undefined;
  const user =
    optionalString(account.userId) ??
    optionalString(codexAccountEmail(account.account))?.toLowerCase() ??
    "";
  const workspace =
    optionalString(account.workspaceRouting?.chatgptAccountId) ??
    optionalString(sessions && activeCodexSession(sessions)?.selectedWorkspaceAccountId) ??
    "";
  return createHash("sha256")
    .update(`codex-account-id/1\0${user}\0${workspace}`)
    .digest("hex")
    .slice(0, 16);
}

export class CodexAccountChangedError extends Data.TaggedError("CodexAccountChangedError")<{
  readonly message: string;
}> {}

/**
 * Uses one of the account's resets, which can't be undone. With an
 * `accountId`, Codex is asked who is signed in first, in the process that
 * then uses the reset, and any other account's resets are left alone.
 */
export const consumeCodexRateLimitResetCredit = Effect.fn("consumeCodexRateLimitResetCredit")(
  function* (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly cwd: string;
    readonly idempotencyKey: string;
    readonly creditId?: string;
    readonly accountId?: string | undefined;
    readonly environment?: NodeJS.ProcessEnv;
  }) {
    const client = yield* makeCodexAppServerClient(input);
    yield* initializeCodexAppServerClient(client);
    if (input.accountId !== undefined) {
      const account = yield* client.request("account/read", {});
      const sessions = account.workspaceRouting
        ? undefined
        : yield* readCodexAccountSessions(client, { refreshWorkspaceMetadata: false });
      const current = codexAccountId(account, sessions);
      if (current !== input.accountId) {
        return yield* new CodexAccountChangedError({
          message:
            current === undefined
              ? "Couldn't tell which account Codex is signed in to, so no reset was used. Check that Codex is signed in, then try again."
              : "Codex is signed in to a different account now, so no reset was used. Close this and open resets again.",
        });
      }
    }
    return yield* client.request("account/rateLimitResetCredit/consume", {
      idempotencyKey: input.idempotencyKey,
      ...(input.creditId ? { creditId: input.creditId } : {}),
    });
  },
);

const emptyCodexModelsFromSettings = (codexSettings: CodexSettings): ServerProvider["models"] =>
  codexSettings.customModels
    .map((model) => model.trim())
    .filter((model, index, models) => model.length > 0 && models.indexOf(model) === index)
    .map((model) => ({
      slug: model,
      name: model,
      isCustom: true,
      capabilities: null,
    }));

/**
 * The snapshot for a turned-off instance: no probe runs, only a filesystem
 * look for `codex` where the app-server spawn would find it.
 */
const makeDisabledCodexProvider = (
  codexSettings: CodexSettings,
  checkedAt: string,
  environment: NodeJS.ProcessEnv,
): ServerProviderDraft =>
  buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: false,
    checkedAt,
    models: emptyCodexModelsFromSettings(codexSettings),
    skills: [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Codex is disabled in Threadlines settings.",
    },
    detection: detectProviderBinary({ binaryPath: codexSettings.binaryPath, env: environment }),
  });

const makePendingCodexProvider = (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = emptyCodexModelsFromSettings(codexSettings);

    if (!codexSettings.enabled) {
      return makeDisabledCodexProvider(codexSettings, checkedAt, environment);
    }

    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        statusReason: "provider_probe_pending",
        auth: { status: "unknown" },
        message: CODEX_PROVIDER_PENDING_MESSAGE,
      },
    });
  });

function accountProbeStatus(
  snapshot: Pick<
    CodexAppServerProviderSnapshot,
    "account" | "accountSessions" | "modelProviders" | "securitySetup"
  >,
  workspaceMemory: CodexWorkspaceMemory | undefined,
  securityNoticeMemory: CodexSecurityNoticeMemory | undefined,
  options?: { readonly modelProviderUnknown?: boolean },
): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const { account, accountSessions } = snapshot;
  const authLabel = codexAccountAuthLabel(account.account);
  const authEmail = codexAccountEmail(account.account);
  const modelProvider = codexModelProviderForCheck(account, snapshot.modelProviders);
  const accountType = account.account?.type;
  const modelProviderUnknown =
    !modelProvider &&
    options?.modelProviderUnknown === true &&
    accountType !== "amazonBedrock" &&
    accountType !== "gcp";
  const securityNotice = codexSecurityNoticeForCheck(
    account,
    snapshot.securitySetup,
    securityNoticeMemory,
  );
  const auth = {
    status: account.account ? ("authenticated" as const) : ("unknown" as const),
    ...(account.account?.type ? { type: account.account?.type } : {}),
    ...(authLabel ? { label: authLabel } : {}),
    ...(authEmail ? { email: authEmail } : {}),
    ...codexWorkspacesForCheck(account, accountSessions, workspaceMemory),
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelProviderUnknown ? { modelProviderUnknown: true as const } : {}),
    ...(securityNotice ? { securityNotice } : {}),
  } satisfies ServerProvider["auth"];

  if (account.account) {
    return { status: "ready", auth };
  }

  if (account.requiresOpenaiAuth) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    };
  }

  return { status: "ready", auth };
}

export const checkCodexProviderStatus = Effect.fn("checkCodexProviderStatus")(function* (
  codexSettings: CodexSettings,
  probe: (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly cwd: string;
    readonly customModels: ReadonlyArray<string>;
    readonly environment?: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexAppServerProviderSnapshot,
    CodexErrors.CodexAppServerError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > = probeCodexAppServerProvider,
  environment: NodeJS.ProcessEnv = process.env,
  /** The instance's last workspace list, kept through checks that can't read one. */
  workspaceMemory?: CodexWorkspaceMemory,
  /** The instance's last security notice, kept the same way. */
  securityNoticeMemory?: CodexSecurityNoticeMemory,
  /** What the instance knows of the provider Codex is on, kept between checks. */
  modelProviderMemory: CodexModelProviderMemory = {},
): Effect.fn.Return<
  ServerProviderDraft,
  ServerSettingsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const emptyModels = emptyCodexModelsFromSettings(codexSettings);

  if (!codexSettings.enabled) {
    if (securityNoticeMemory) securityNoticeMemory.last = undefined;
    return makeDisabledCodexProvider(codexSettings, checkedAt, environment);
  }

  const probeResult = yield* probe({
    binaryPath: codexSettings.binaryPath,
    homePath: codexSettings.homePath,
    cwd: process.cwd(),
    customModels: codexSettings.customModels,
    environment,
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(Duration.millis(AUTH_PROBE_TIMEOUT_MS)),
    Effect.result,
  );

  // A check that could not read the account can't tell who is signed in now
  // (a sign-out may have happened behind it), so the kept security notice goes
  // with it. It comes back with OpenAI's next answer.
  if (
    securityNoticeMemory &&
    (Result.isFailure(probeResult) || Option.isNone(probeResult.success))
  ) {
    securityNoticeMemory.last = undefined;
  }

  if (Result.isFailure(probeResult)) {
    const error = probeResult.failure;
    const installed = !isCodexAppServerSpawnError(error);
    // An app server that exits before answering is either a CLI that cannot
    // start at all or one that started and gave up; only the first is fixed
    // by reinstalling.
    const startFailure =
      installed && isCodexAppServerProcessExitedError(error)
        ? yield* readCliStartFailure({ binaryPath: codexSettings.binaryPath, environment })
        : null;
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed,
        version: null,
        status: "error",
        ...(startFailure ? { runnable: false as const } : {}),
        auth: { status: "unknown" },
        message: startFailure
          ? withStartFailureReason("Codex is installed but cannot start.", startFailure)
          : installed
            ? `Codex app-server provider probe failed: ${error.message}.`
            : "Codex CLI (`codex`) is not installed or not on PATH. Install it from https://developers.openai.com/codex/cli and run `codex login`.",
      },
    });
  }

  if (Option.isNone(probeResult.success)) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed: true,
        version: null,
        status: "warning",
        statusReason: "provider_probe_timeout",
        auth: { status: "unknown" },
        message: CODEX_PROVIDER_TIMEOUT_MESSAGE,
      },
    });
  }

  const snapshot = probeResult.success.value;
  const nowMs = yield* Clock.currentTimeMillis;
  const gateway = codexGatewayForCheck(snapshot, modelProviderMemory, nowMs);
  const modelProviderUnknown =
    gateway !== undefined || !isCodexModelProviderKnown(modelProviderMemory, nowMs);
  const accountStatus = accountProbeStatus(snapshot, workspaceMemory, securityNoticeMemory, {
    modelProviderUnknown,
  });
  const accountUsage = normalizeCodexAccountUsage(
    gateway?.metersSpend === true && snapshot.rateLimits
      ? { ...snapshot.rateLimits, rateLimitResetCredits: null }
      : snapshot.rateLimits,
    snapshot.tokenUsage,
    checkedAt,
    codexAccountId(snapshot.account, snapshot.accountSessions),
  );

  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    models: withCodexConfigModel(snapshot.models, gateway?.model),
    skills: snapshot.skills,
    probe: {
      installed: true,
      version: snapshot.version ?? null,
      status: accountStatus.status,
      auth: accountStatus.auth,
      ...(accountUsage ? { accountUsage } : {}),
      ...(accountStatus.message ? { message: accountStatus.message } : {}),
    },
  });
});

// NOTE: the singleton `CodexProviderLive` Layer has been removed as part of
// the per-instance-driver refactor. `CodexDriver.create()` builds a managed
// snapshot per instance (each with its own `CodexSettings`) and hands the
// resulting `ServerProviderShape` back as `ProviderInstance.snapshot`.
//
// The `makePendingCodexProvider` and `checkCodexProviderStatus` helpers are
// re-exported for use by `CodexDriver`.
export { makePendingCodexProvider };
