import {
  isProviderAvailable,
  LEGACY_RUNTIME_MODES,
  type ModelSelection,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderAccountUsage,
  type ServerProviderModel,
  type ServerProviderScopedUsageWindow,
  type ServerProviderUsageLimit,
  type ServerProviderUsageWindow,
  type UsageSwitchAccount,
} from "@threadlines/contracts";
import {
  hasPerUseBilling,
  readAccountUsageBlock,
  usageLimitWindowFromMinutes,
  usageResetTimeMs,
  usageScopeHoldsModel,
  usageWorkspace,
} from "./usageLimits.ts";

// Match the usage panel. A recent snapshot can still carry older windows.
const STALE_AFTER_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
const WEEK_MINUTES = 7 * 24 * 60;

function fresh(checkedAt: string, nowMs: number): boolean {
  const age = nowMs - Date.parse(checkedAt);
  return age >= 0 && age < STALE_AFTER_MS;
}

function sameAccount(left: ServerProvider, right: ServerProvider): boolean {
  const email = left.auth.email?.trim().toLowerCase();
  const accountId = left.auth.accountId;
  return (
    left.driver === right.driver &&
    ((!!email && email === right.auth.email?.trim().toLowerCase()) ||
      (!!accountId && accountId === right.auth.accountId))
  );
}

function ownsReading(provider: ServerProvider, usage: ServerProviderAccountUsage): boolean {
  const { auth, driver } = provider;
  const email = auth.email?.trim().toLowerCase();
  if (!email && !auth.accountId?.trim()) return false;
  if (auth.usageEmail !== undefined && auth.usageEmail.trim().toLowerCase() !== email) return false;
  // Several drivers share a wire source. Only accept known driver/source pairs.
  switch (usage.source) {
    case "claude-oauth-usage":
      // A long-lived token reads its quota through an independent sign-in.
      // The display omits usageEmail both when it matches and when unknown.
      return (
        driver === "claudeAgent" &&
        (auth.type !== "longLivedOAuthToken" || (!!email && usage.matchesChatAccount === true))
      );
    case "codex-rate-limits":
      return driver === "codex" && usageWorkspace(auth) !== null;
    case "muse-subscription-usage":
      return driver === "muse";
    case "grok-billing":
      // This source is shared, so check the provider's own identifier as well.
      return (
        ["antigravity", "opencode", "grok", "fx"].includes(driver) &&
        usage.primaryLimitId === (driver === "fx" ? "fx-gateway" : driver)
      );
    default:
      return false;
  }
}

function listedModel(provider: ServerProvider, slug: string) {
  const matches = provider.models.filter((row) => row.slug === slug);
  return matches.length === 1 ? matches[0] : undefined;
}

/** A custom name or a CLI fallback cannot establish that two picks mean the same model. */
function advertised(provider: ServerProvider, model: ServerProviderModel | undefined): boolean {
  return (
    provider.modelCatalogSource !== "fallback" &&
    !!model &&
    !model.isCustom &&
    !model.fallbackOnly &&
    !model.keptForExistingPicks
  );
}

function availableModel(
  provider: ServerProvider,
  selection: ModelSelection,
  mode: RuntimeMode,
): ServerProviderModel | undefined {
  const { auth } = provider;
  const chat = auth.capabilities?.chat;
  const usage = auth.capabilities?.usage;
  if (
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.runnable === false ||
    provider.status !== "ready" ||
    provider.statusReason !== undefined ||
    auth.status !== "authenticated" ||
    auth.modelProvider !== undefined ||
    hasPerUseBilling(provider) ||
    (chat && chat.status !== "verified" && chat.status !== "configured") ||
    (usage && usage.status !== "verified") ||
    !(provider.supportedRuntimeModes ?? LEGACY_RUNTIME_MODES).includes(mode)
  ) {
    return undefined;
  }
  const model = listedModel(provider, selection.model);
  if (
    !model ||
    model.keptForExistingPicks ||
    (model.supportedRuntimeModes && !model.supportedRuntimeModes.includes(mode))
  ) {
    return undefined;
  }
  // Option normalizers may silently substitute defaults. Require each exact pick.
  for (const { id, value } of selection.options ?? []) {
    const descriptor = model.capabilities?.optionDescriptors?.find((option) => option.id === id);
    if (!descriptor) return undefined;
    if (descriptor.type === "boolean") {
      if (typeof value !== "boolean") return undefined;
    } else if (!descriptor.options.some((option) => option.id === value)) return undefined;
  }
  return model;
}

function coversModel(window: ServerProviderScopedUsageWindow, names: readonly string[]): boolean {
  const { scopeLabel: name, scopeModels: models, scopeExcludes: excludes } = window;
  // An exclusion in the display name must also win over a broader slug match.
  if (excludes && names.some((label) => usageScopeHoldsModel({ name, models: excludes }, label))) {
    return false;
  }
  return names.some((label) => usageScopeHoldsModel({ name, models }, label));
}

/** Only the designated plan can supply account clocks, even when Codex lists other limits. */
function planLimit(usage: ServerProviderAccountUsage): ServerProviderUsageLimit | undefined {
  if (usage.pendingPlanRead) return undefined;
  const { limits, primaryLimitId } = usage;
  const candidates =
    primaryLimitId === undefined
      ? limits
      : limits.filter((limit) => limit.limitId === primaryLimitId);
  const plan = candidates[0];
  if (!plan || candidates.length !== 1) return undefined;
  // A legacy Codex snapshot can label the first named bucket primary even
  // if the actual plan had no ID. It is safe to use an anonymous plan alone.
  if (
    usage.source === "codex-rate-limits" &&
    (plan.limitId !== primaryLimitId ||
      (limits.length > 1 && limits.some((limit) => !limit.limitId)))
  )
    return undefined;
  if (usage.source === "claude-oauth-usage") {
    // Claude reports just one plan. Its five_hour event can arrive before seven_day.
    if (
      limits.length !== 1 ||
      primaryLimitId !== "claude" ||
      (plan.primary && plan.primary.windowDurationMins !== 300) ||
      plan.secondary?.windowDurationMins !== WEEK_MINUTES
    ) {
      return undefined;
    }
  }
  return plan;
}

/** A setup hint only. Sends also check identity, freshness, model, options and available quota. */
export function hasWeeklyReading(provider: ServerProvider): boolean {
  const plan = provider.accountUsage && planLimit(provider.accountUsage);
  if (!plan) return false;
  const windows =
    provider.driver === "antigravity" ? (plan.scoped ?? []) : [plan.primary, plan.secondary];
  return windows.some((window) => window?.windowDurationMins === WEEK_MINUTES);
}

/** An applicable limit after checking freshness, percentages and the reset time. */
interface WindowReading {
  readonly scope?: string;
  readonly used: number;
  readonly reset: number;
  readonly period: "session" | "weekly" | "other";
}

function readWindow(
  window: ServerProviderUsageWindow,
  checkedAt: string,
  nowMs: number,
  scope?: string,
): WindowReading | undefined {
  const { usedPercent: used, remainingPercent: remaining } = window;
  const reset = usageResetTimeMs(window.resetsAt);
  const minutes = window.windowDurationMins;
  const period = usageLimitWindowFromMinutes(minutes);
  if (
    !fresh(window.checkedAt ?? checkedAt, nowMs) ||
    reset === undefined ||
    reset <= nowMs ||
    minutes === undefined ||
    reset > nowMs + minutes * 60_000 ||
    period === undefined ||
    !Number.isInteger(used) ||
    !Number.isInteger(remaining) ||
    used < 0 ||
    used >= 100 ||
    remaining <= 0 ||
    remaining > 100
  ) {
    return undefined;
  }
  return {
    used: Math.max(used, 100 - remaining),
    reset,
    // The display groups monthly limits with weeks. They cannot release a weekly reserve.
    period: minutes === WEEK_MINUTES ? "weekly" : period === "session" ? "session" : "other",
    ...(scope ? { scope } : {}),
  };
}

/** Keep account-wide refusals, but use only the selected plan's windows for caps and ranking. */
function applicableWindows(
  provider: ServerProvider,
  names: readonly string[],
  nowMs: number,
): WindowReading[] | undefined {
  const usage = provider.accountUsage;
  if (
    !usage ||
    !ownsReading(provider, usage) ||
    !fresh(usage.checkedAt, nowMs) ||
    readAccountUsageBlock(usage, nowMs).state === "blocked"
  ) {
    return undefined;
  }

  const plan = planLimit(usage);
  if (!plan) return undefined;
  for (const limit of usage.limits) {
    if (
      limit.rateLimitReachedType ||
      (limit.spendControlCheckedAt !== undefined && !fresh(limit.spendControlCheckedAt, nowMs)) ||
      (limit.individualLimit && !fresh(limit.individualLimit.checkedAt ?? usage.checkedAt, nowMs))
    ) {
      return undefined;
    }
  }
  const windows: WindowReading[] = [];
  for (const window of [plan.primary, plan.secondary]) {
    if (!window) continue;
    const reading = readWindow(window, usage.checkedAt, nowMs);
    if (!reading) return undefined;
    windows.push(reading);
  }
  for (const window of plan.scoped ?? []) {
    // OpenCode exposes its all-model monthly limit alongside model budgets.
    const monthly =
      provider.driver === "opencode" && window.scopeLabel === "Monthly" && !window.scopeModels;
    if (!monthly && !coversModel(window, names)) continue;
    const scope = monthly ? undefined : window.scopeLabel.trim().toLowerCase();
    const reading = readWindow(window, usage.checkedAt, nowMs, scope);
    if (!reading) return undefined;
    windows.push(reading);
  }

  return windows;
}

/** The earliest applicable weekly reset, only after every applicable limit has room. */
function eligibleReset(
  provider: ServerProvider,
  model: ServerProviderModel,
  account: UsageSwitchAccount,
  nowMs: number,
): number | undefined {
  // Keep the version a single word. "Opus 5" must not catch "claude-opus-5-5".
  const slugWords = model.slug.replace(/(\d)-(?=\d)/gu, "$1.").replace(/[-_/]/gu, " ");
  const names = [model.name, model.slug, slugWords];
  const windows = applicableWindows(provider, names, nowMs);
  if (!windows) return undefined;

  const weekly = new Map<string | undefined, number>();
  let hasClaudeModelWeek = false;
  for (const window of windows) {
    if (window.period !== "weekly") continue;
    if (weekly.has(window.scope)) return undefined;
    // "Fable" and "Claude Fable" both describe this model. Neither can win by order.
    if (provider.driver === "claudeAgent" && window.scope && window.scope !== "claude") {
      if (hasClaudeModelWeek) return undefined;
      hasClaudeModelWeek = true;
    }
    weekly.set(window.scope, window.reset);
  }
  // Only Antigravity reports all usage in per-family pools with no plan window.
  const scopedOnly = provider.driver === "antigravity";
  if (scopedOnly ? weekly.size !== 1 || weekly.has(undefined) : !weekly.has(undefined)) {
    return undefined;
  }

  const planCap = account.capPercent ?? 100;
  const caps = new Map<string, number>();
  const releaseAt = nowMs + (account.releaseHours ?? 5) * HOUR_MS;
  for (const [key, cap] of Object.entries(account.modelCaps ?? {})) {
    const name = key.trim().toLowerCase();
    const exactModel = names.some((label) => label.toLowerCase() === name);
    const family = names.some((label) => usageScopeHoldsModel({ name }, label));
    let matched: string | undefined;
    for (const { scope, used } of windows) {
      if (
        !scope ||
        !(
          scope === name ||
          (exactModel && scope !== "claude") ||
          (family && usageScopeHoldsModel({ name }, scope))
        )
      ) {
        continue;
      }
      if (!weekly.has(scope) || (matched !== undefined && matched !== scope)) return undefined;
      // A longer description can enforce a family cap, but cannot prove the exact
      // Claude family reset required to lift it.
      if (provider.driver === "claudeAgent" && !exactModel && scope !== name && used >= cap) {
        return undefined;
      }
      caps.set(scope, Math.min(caps.get(scope) ?? 100, cap));
      matched = scope;
    }
    // A broader pool such as "Claude" cannot prove that "Fable" has room.
    if (family && !matched) return undefined;
  }

  for (const window of windows) {
    const cap = window.scope
      ? Math.min(caps.get(window.scope) ?? 100, scopedOnly ? planCap : 100)
      : planCap;
    if (window.used < cap) continue;
    // A session can inherit only its own pool's weekly reset.
    const reset = weekly.get(window.scope);
    if (window.period === "other" || reset === undefined || reset > releaseAt) return undefined;
  }
  return Math.min(...weekly.values());
}

/** Leave off-pool selections alone. An opted-in turn with no safe route must wait. */
export function selectUsageAccount(input: {
  readonly accounts: readonly UsageSwitchAccount[];
  readonly providers: readonly ServerProvider[];
  readonly selection: ModelSelection;
  readonly nowMs: number;
  readonly excluded?: readonly ProviderInstanceId[];
  /** The user chose one specific account in the usage-limit notice. */
  readonly onlyCurrent?: boolean;
  /** The original account when rechecking an already prepared switch. */
  readonly sourceInstanceId?: ProviderInstanceId;
  readonly runtimeMode: RuntimeMode;
}):
  | { readonly kind: "manual" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "selected"; readonly instanceId: ProviderInstanceId } {
  const { accounts, providers, selection, excluded, runtimeMode, nowMs } = input;
  const current = selection.instanceId;
  if (!accounts.some((account) => account.instanceId === current)) return { kind: "manual" };
  const sources = providers.filter((provider) => provider.instanceId === current);
  const source = sources[0];
  const group = source?.continuation?.groupKey;
  if (sources.length !== 1 || !source || !group?.trim()) return { kind: "unavailable" };
  const enrolled = new Set(accounts.map((account) => account.instanceId));
  const pool = providers.filter((provider) => enrolled.has(provider.instanceId));
  // During the final recheck, current is already the prepared destination.
  const from = input.sourceInstanceId ?? current;
  const original = from === current ? source : pool.find((entry) => entry.instanceId === from);
  const canSwitch =
    original &&
    advertised(original, listedModel(original, selection.model)) &&
    // Claude Fast Mode spends additional usage credits.
    !(
      original.driver === "claudeAgent" &&
      selection.options?.some(({ id, value }) => id === "fastMode" && value === true)
    );

  let best: { instanceId: ProviderInstanceId; reset: number } | undefined;
  for (const account of accounts) {
    const id = account.instanceId;
    if ((input.onlyCurrent && id !== current) || excluded?.includes(id)) continue;
    const matches = providers.filter((provider) => provider.instanceId === id);
    const candidate = matches[0];
    if (
      matches.length !== 1 ||
      !candidate ||
      candidate.driver !== source.driver ||
      candidate.continuation?.groupKey !== group ||
      // Re-entering through another instance must never bypass a cap or retry exclusion.
      pool.some((other) => other.instanceId !== id && sameAccount(candidate, other))
    ) {
      continue;
    }
    const model = availableModel(candidate, selection, runtimeMode);
    if (!model) continue;
    if (id !== from && (!canSwitch || !advertised(candidate, model))) continue;
    const reset = eligibleReset(candidate, model, account, nowMs);
    if (reset === undefined) continue;
    if (!best || reset < best.reset || (reset === best.reset && id === current)) {
      best = { instanceId: id, reset };
    }
  }
  return best ? { kind: "selected", instanceId: best.instanceId } : { kind: "unavailable" };
}
