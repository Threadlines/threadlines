import {
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderRateLimitResetCredits,
  type UsageProviderKind,
} from "@threadlines/contracts";

import {
  deriveProviderAccountUsagePresentationForProvider,
  headlineUsageMeter,
  type ProviderAccountUsageNotice,
  type ProviderAccountUsageSpendControlPresentation,
  type ProviderAccountUsageWindowPresentation,
  type ProviderExternalResetsLink,
  type ProviderRateLimitResetCreditAttentionUrgency,
} from "~/lib/providerUsage";
import { formatProviderDriverKindLabel } from "~/providerModels";

import { canViewProviderRateLimitResetCredits } from "../ProviderRateLimitResetCredit";

export interface UsageLimitMeter {
  readonly key: string;
  readonly label: string;
  /** What the shared presentation says about it, without the percent the row already shows. */
  readonly detail: string;
  /** "resets in 2d 9h", when the provider says. */
  readonly resetDetail: string | null;
  /** Unset for a balance or an unlimited budget: there is a figure, but nothing to fill. */
  readonly usedPercent: number | null;
  readonly warning: boolean;
  readonly reachedLimit: boolean;
  /** How much of the window has passed, for the pace mark. */
  readonly pace: { readonly elapsedPercent: number; readonly detail: string } | null;
  /** "out in about 19 hours", when it would run out before it resets. */
  readonly forecast: string | null;
}

export type UsageLimitResets =
  | {
      readonly kind: "credits";
      /** Resets that can be used now. */
      readonly availableCount: number;
      /** Resets the account holds in all, the ones it can't use yet included. */
      readonly heldCount: number;
      /** "next expires in 4d 23h", "expires in 4d 23h" for the only one, or null. */
      readonly detail: string | null;
      readonly urgency: ProviderRateLimitResetCreditAttentionUrgency | null;
      /** What the dialog lists, or null when there is nothing in it to see. */
      readonly credits: ServerProviderRateLimitResetCredits | null;
    }
  | { readonly kind: "link"; readonly link: ProviderExternalResetsLink };

export interface UsageLimitAccount {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  /** Whose reset the dialog spends: a sign-in that changes meanwhile can't lose one. */
  readonly accountId: string | null;
  readonly provider: UsageProviderKind | null;
  /** "ChatGPT Pro Subscription", as the provider names it. */
  readonly plan: string | null;
  readonly meters: readonly UsageLimitMeter[];
  /** The one meter that stands for the account: whichever is closest to its limit. */
  readonly headline: UsageLimitMeter | null;
  readonly resets: UsageLimitResets | null;
  /** Why the provider could not check usage just now, and whether signing in fixes it. */
  readonly notice: ProviderAccountUsageNotice | null;
}

export const USAGE_PROVIDER_BY_DRIVER: ReadonlyMap<ProviderDriverKind, UsageProviderKind> = new Map(
  [
    [ProviderDriverKind.make("claudeAgent"), "claude"],
    [ProviderDriverKind.make("codex"), "codex"],
    [ProviderDriverKind.make("cursor"), "grok"],
    [ProviderDriverKind.make("grok"), "grok"],
    [ProviderDriverKind.make("pi"), "pi"],
    [ProviderDriverKind.make("muse"), "muse"],
    [ProviderDriverKind.make("opencode"), "opencode"],
    [ProviderDriverKind.make("fx"), "fx"],
    [ProviderDriverKind.make("antigravity"), "antigravity"],
  ],
);

/** A shorter window is used in bursts, so its first hour says nothing about its last. */
const FORECAST_MIN_WINDOW_MINS = 7 * 24 * 60;
/** Too little of the window has passed to tell a pace from a busy morning. */
const FORECAST_MIN_ELAPSED_PERCENT = 10;
/** The same margin the "ahead of pace" wording uses. */
const FORECAST_MIN_LEAD_PERCENT = 5;

/**
 * When a weekly window runs out if the work goes on as it has, or null when it
 * lasts until its reset or there isn't enough of it to tell.
 */
export function forecastUsageRunOut(
  window: Pick<
    ProviderAccountUsageWindowPresentation,
    "elapsedPercent" | "reachedLimit" | "usedPercent" | "windowDurationMins"
  >,
): string | null {
  const { elapsedPercent, reachedLimit, usedPercent, windowDurationMins } = window;
  if (
    reachedLimit ||
    usedPercent >= 100 ||
    elapsedPercent === undefined ||
    windowDurationMins === undefined ||
    windowDurationMins < FORECAST_MIN_WINDOW_MINS ||
    elapsedPercent < FORECAST_MIN_ELAPSED_PERCENT ||
    usedPercent - elapsedPercent < FORECAST_MIN_LEAD_PERCENT
  ) {
    return null;
  }
  const elapsedMins = (elapsedPercent / 100) * windowDurationMins;
  const hours = Math.round(((100 - usedPercent) * elapsedMins) / usedPercent / 60);
  if (hours < 1) return "out in less than an hour";
  if (hours < 48) return `out in about ${hours === 1 ? "an hour" : `${hours} hours`}`;
  return `out in about ${Math.round(hours / 24)} days`;
}

/** The shared wording joins its parts with these; a spend control uses the dash. */
const DETAIL_SEPARATOR = / (?:·|-) /u;

function detailParts(detail: string): readonly string[] {
  return detail.split(DETAIL_SEPARATOR);
}

function windowMeter(window: ProviderAccountUsageWindowPresentation): UsageLimitMeter {
  const parts = detailParts(window.detail);
  const forecast = forecastUsageRunOut(window);
  const detail = withoutUsedPercent(window.detail);
  return {
    key: window.key,
    label: window.label,
    // The forecast says how far ahead of pace it is.
    detail: forecast === null ? detail : detail.replace(/^ahead of pace(?: · |$)/u, ""),
    resetDetail: parts.find((part) => part.startsWith("resets")) ?? null,
    usedPercent: window.usedPercent,
    warning: window.warning,
    reachedLimit: window.reachedLimit,
    pace:
      window.elapsedPercent !== undefined && window.paceDetail !== undefined
        ? { elapsedPercent: window.elapsedPercent, detail: window.paceDetail }
        : null,
    forecast,
  };
}

/** "62% used · resets in 1h 48m" without the "62% used", which the row says on its own. */
function withoutUsedPercent(detail: string): string {
  return detailParts(detail)
    .filter((part) => !/^\d+(?:\.\d+)?% used$/u.test(part))
    .join(" · ");
}

function spendMeter(
  key: string,
  spend: ProviderAccountUsageSpendControlPresentation,
): UsageLimitMeter {
  return {
    key,
    label: spend.label,
    detail: spend.unlimited ? spend.detail : withoutUsedPercent(spend.detail),
    resetDetail: detailParts(spend.detail).find((part) => part.startsWith("resets")) ?? null,
    usedPercent: spend.unlimited ? null : spend.usedPercent,
    warning: spend.warning,
    reachedLimit: spend.reachedLimit,
    pace: null,
    forecast: null,
  };
}

const SPEND_CONTROL_KEY = "spend-control";

const ACCOUNT_OUT_METER: UsageLimitMeter = {
  key: "account-limit",
  label: "Account",
  detail: "limit reached",
  resetDetail: null,
  usedPercent: 100,
  warning: true,
  reachedLimit: true,
  pace: null,
  forecast: null,
};

/**
 * What each enabled provider says about its plan: the meters and resets its
 * card in Settings shows, read through the same presentation. A provider with
 * nothing to meter (an API key) is left out rather than shown empty; one whose
 * usage check has something to say keeps its place and says it.
 */
export function buildUsageLimitAccounts(
  providers: readonly ServerProvider[],
  nowMs: number,
): readonly UsageLimitAccount[] {
  return providers.flatMap((provider) => {
    if (!provider.enabled) return [];
    const usage = deriveProviderAccountUsagePresentationForProvider(provider, nowMs);
    if (!usage) return [];

    const meters: readonly UsageLimitMeter[] = [
      ...usage.windows.map(windowMeter),
      ...(usage.spendControl ? [spendMeter(SPEND_CONTROL_KEY, usage.spendControl)] : []),
      ...(usage.extraUsage ? [spendMeter("extra-usage", usage.extraUsage)] : []),
      ...(usage.balances ?? []).map((balance) => ({
        key: balance.key,
        label: balance.label,
        detail: balance.detail,
        resetDetail: null,
        usedPercent: null,
        warning: false,
        reachedLimit: false,
        pace: null,
        forecast: null,
      })),
    ];
    // Codex can say an account is out without saying which limit it reached.
    const metersOrOut: readonly UsageLimitMeter[] =
      meters.length === 0 && usage.reachedLimit ? [ACCOUNT_OUT_METER] : meters;
    const rawCredits = provider.accountUsage?.rateLimitResetCredits;
    const canViewCredits = canViewProviderRateLimitResetCredits(provider, rawCredits, nowMs);
    const heldCount = usage.resetCredits?.bankedCount ?? usage.resetCredits?.availableCount ?? 0;
    const resets: UsageLimitResets | null = usage.resetCredits
      ? {
          kind: "credits",
          availableCount: usage.resetCredits.availableCount,
          heldCount,
          detail: !canViewCredits
            ? null
            : heldCount === 1
              ? usage.resetCredits.detail.replace(/^next expires/u, "expires")
              : usage.resetCredits.detail,
          urgency: usage.resetCredits.expirationUrgency ?? null,
          credits: canViewCredits && rawCredits ? rawCredits : null,
        }
      : usage.externalResets
        ? { kind: "link", link: usage.externalResets }
        : null;
    const hasResets = resets !== null && (resets.kind === "link" || resets.heldCount > 0);
    if (metersOrOut.length === 0 && !usage.notice && !hasResets) return [];

    const headline = headlineUsageMeter(usage);
    const headlineKey =
      headline === null ? undefined : "key" in headline ? headline.key : SPEND_CONTROL_KEY;
    return [
      {
        instanceId: provider.instanceId,
        driver: provider.driver,
        label: provider.displayName?.trim() || formatProviderDriverKindLabel(provider.driver),
        accountId: provider.auth.accountId ?? null,
        provider: USAGE_PROVIDER_BY_DRIVER.get(provider.driver) ?? null,
        plan: provider.auth.label ?? null,
        meters: metersOrOut,
        headline: metersOrOut.find((meter) => meter.key === headlineKey) ?? metersOrOut[0] ?? null,
        resets,
        notice: usage.notice ?? null,
      },
    ];
  });
}

/** The accounts closest to stopping work first, the rest in the order Settings keeps them. */
export function rankUsageLimitAccounts(
  accounts: readonly UsageLimitAccount[],
): readonly UsageLimitAccount[] {
  const weight = ({ headline }: UsageLimitAccount) =>
    headline?.reachedLimit ? 2 : headline?.warning ? 1 : 0;
  return accounts.toSorted((a, b) => weight(b) - weight(a));
}

/** "2 resets left", "1 reset ready, 3 banked", "1 banked reset" or "No resets left". */
export function formatUsageResetCount(
  resets: Extract<UsageLimitResets, { kind: "credits" }>,
): string {
  if (resets.availableCount > 0 && resets.heldCount > resets.availableCount) {
    const ready = resets.availableCount === 1 ? "1 reset" : `${resets.availableCount} resets`;
    return `${ready} ready, ${resets.heldCount} banked`;
  }
  if (resets.availableCount > 0) {
    return resets.availableCount === 1 ? "1 reset left" : `${resets.availableCount} resets left`;
  }
  if (resets.heldCount > 0) {
    return resets.heldCount === 1 ? "1 banked reset" : `${resets.heldCount} banked resets`;
  }
  return "No resets left";
}
