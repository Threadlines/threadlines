import {
  isProviderAvailable,
  LEGACY_RUNTIME_MODES,
  type MessageId,
  type ModelSelection,
  type OrchestrationSession,
  type ProviderInstanceId,
  type RetryAccountPick,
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
  isModelUsageNearLimit,
  readAccountUsageBlock,
  readsAnotherLogin,
  usageLimitWindowFromMinutes,
  usageResetTimeMs,
  usageScopeHoldsModel,
  usageWorkspace,
} from "./usageLimits.ts";

// Allow three 5-minute poll intervals so a single missed probe does not lock out sends.
const STALE_AFTER_MS = 15 * 60_000;
const CLOCK_SKEW_SLACK_MS = 60_000;
// Providers round weekly and 5-hour resets up to the next hour; allow 65 minutes of slack.
const RESET_ROUNDING_SLACK_MS = 65 * 60_000;
const HOUR_MS = 60 * 60_000;
const WEEK_MINUTES = 7 * 24 * 60;

function fresh(checkedAt: string, nowMs: number): boolean {
  const checkedMs = Date.parse(checkedAt);
  if (!Number.isFinite(checkedMs)) return false;
  const age = nowMs - checkedMs;
  return age >= -CLOCK_SKEW_SLACK_MS && age < STALE_AFTER_MS;
}

/** An ambiguous instance ID cannot identify a login for routing. */
export function onlyProvider(
  providers: readonly ServerProvider[],
  instanceId: ProviderInstanceId,
): ServerProvider | undefined {
  const matches = providers.filter((provider) => provider.instanceId === instanceId);
  return matches.length === 1 ? matches[0] : undefined;
}

/** True when two configured instances of the same driver point at the same login. */
export function sameProviderAccount(left: ServerProvider, right: ServerProvider): boolean {
  const email = left.auth.email?.trim().toLowerCase();
  const accountId = left.auth.accountId;
  return (
    left.driver === right.driver &&
    ((!!email && email === right.auth.email?.trim().toLowerCase()) ||
      (!!accountId && accountId === right.auth.accountId))
  );
}

/** Whether an account was picked for the failure or stopped message that Retry would send again. */
export function isRetryPickCurrent(
  pick: RetryAccountPick,
  session: Partial<Pick<OrchestrationSession, "lastError" | "lastErrorAt">> | null | undefined,
  messageId: MessageId | null,
): boolean {
  return "stoppedMessageId" in pick
    ? pick.stoppedMessageId === messageId
    : Boolean(session?.lastError) && session?.lastErrorAt === pick.lastErrorAt;
}

/** True when the user configured an account cap below 100% or any model cap on this account. */
export function hasConfiguredUsageCaps(account: UsageSwitchAccount | undefined): boolean {
  if (!account) return false;
  return (
    (account.capPercent !== undefined && account.capPercent < 100) ||
    Object.keys(account.modelCaps ?? {}).length > 0
  );
}

/**
 * A pending probe can show a cached email. Gateways and API keys bill separately,
 * and a gateway whose last check failed is reported only as unknown.
 */
function confirmedLogin(providers: readonly ServerProvider[], instanceId: ProviderInstanceId) {
  const provider = onlyProvider(providers, instanceId);
  return provider?.auth.status === "authenticated" &&
    provider.statusReason !== "provider_probe_pending" &&
    provider.auth.modelProvider === undefined &&
    provider.auth.modelProviderUnknown !== true &&
    !hasPerUseBilling(provider)
    ? provider
    : undefined;
}

/** Why the listed entry's caps hold a same-login preset, or null. Never switches accounts. */
export function blockedBySharedCap(
  selection: ModelSelection,
  input: {
    readonly accounts: readonly UsageSwitchAccount[];
    readonly providers: readonly ServerProvider[];
    readonly nowMs: number;
  },
): "cap_reached" | "usage_stale" | null {
  const { accounts, providers, nowMs } = input;
  const { instanceId } = selection;
  if (accounts.some((account) => account.instanceId === instanceId)) return null;
  const pick = confirmedLogin(providers, instanceId);
  if (!pick) return null;
  let stale = false;
  for (const account of accounts) {
    if (!hasConfiguredUsageCaps(account)) continue;
    const listed = confirmedLogin(providers, account.instanceId);
    if (!listed || !sameProviderAccount(pick, listed)) continue;
    // Separate ChatGPT workspaces on the same login can have independent allowances.
    const here = usageWorkspace(pick.auth);
    const there = usageWorkspace(listed.auth);
    if (here && there && here !== there) continue;
    const model = listedModel(listed, selection.model, { allowAlias: true });
    // A fresh reading can't tell which cap applies to an unknown model.
    if (!model) return "cap_reached";
    const verdict = evaluateEligibility(listed, model, account, nowMs);
    if (verdict.ok) continue;
    if (verdict.reason !== "usage_stale") return "cap_reached";
    stale = true;
  }
  return stale ? "usage_stale" : null;
}

function ownsReading(provider: ServerProvider, usage: ServerProviderAccountUsage): boolean {
  const { auth, driver } = provider;
  const email = auth.email?.trim().toLowerCase();
  if (!email && !auth.accountId?.trim()) return false;
  if (auth.usageEmail !== undefined && auth.usageEmail.trim().toLowerCase() !== email) return false;
  // Only Claude and Codex share native conversation history across accounts.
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
    default:
      return false;
  }
}

function listedModel(provider: ServerProvider, slug: string, options?: { allowAlias: boolean }) {
  const matches = provider.models.filter((row) => row.slug === slug);
  if (matches.length || !options?.allowAlias) return matches.length === 1 ? matches[0] : undefined;
  // A custom preset such as "fable" can name a provider alias on the capped entry.
  // Only use it for the cap check. Switching accounts still requires an exact match.
  const aliases = provider.models.filter(
    (row) =>
      advertised(provider, row) &&
      row.aliases?.some((alias) => alias.toLowerCase() === slug.toLowerCase()),
  );
  return aliases.length === 1 ? aliases[0] : undefined;
}

/** Match the family as a whole word in either a display label or a versioned slug. */
function namesFable(label: string): boolean {
  return usageScopeHoldsModel({ name: "Fable", models: ["Fable"] }, label);
}

export function isClaudeFable(provider: ServerProvider, selection: ModelSelection): boolean {
  return (
    provider.driver === "claudeAgent" &&
    (namesFable(selection.model) || namesFable(listedModel(provider, selection.model)?.name ?? ""))
  );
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

/** The picked model when this account can run it now on its plan, whatever usage is left. */
export function availableModel(
  provider: ServerProvider,
  selection: ModelSelection,
  mode: RuntimeMode,
  options?: { readonly requireUsageVerified?: boolean },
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
    auth.modelProviderUnknown === true ||
    hasPerUseBilling(provider) ||
    (chat && chat.status !== "verified" && chat.status !== "configured") ||
    (options?.requireUsageVerified !== false && usage && usage.status !== "verified")
  ) {
    return undefined;
  }
  return compatibleUsageModel(provider, selection, mode);
}

/** An account offered in the limit notice must be able to reopen the same history. */
export function sharesUsageHistory(
  source: ServerProvider | undefined,
  target: ServerProvider | undefined,
): boolean {
  const group = source?.continuation?.groupKey;
  return !!group && source?.driver === target?.driver && target?.continuation?.groupKey === group;
}

/** Check the exact model, options and access mode independently of automatic switching. */
export function compatibleUsageModel(
  provider: ServerProvider,
  selection: ModelSelection,
  mode: RuntimeMode,
): ServerProviderModel | undefined {
  if (!(provider.supportedRuntimeModes ?? LEGACY_RUNTIME_MODES).includes(mode)) return undefined;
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
  return [plan.primary, plan.secondary].some(
    (window) => window?.windowDurationMins === WEEK_MINUTES,
  );
}

/** Reported weekly model scopes for an account, used to populate model-cap pickers in Settings. */
export function reportedWeeklyModelScopes(provider: ServerProvider): string[] {
  const plan = provider.accountUsage && planLimit(provider.accountUsage);
  if (!plan?.scoped) return [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const window of plan.scoped) {
    if (window.windowDurationMins !== WEEK_MINUTES) continue;
    const label = window.scopeLabel.trim();
    const key = label.toLowerCase();
    if (!label || key === "claude" || seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  return labels;
}

/** Live weekly usage summary for an account row in Settings, when available. */
export function weeklyPlanSummary(
  provider: ServerProvider,
  nowMs: number,
): { readonly usedPercent: number; readonly resetsAtMs?: number } | null {
  const usage = provider.accountUsage;
  const plan = usage && planLimit(usage);
  if (!plan) return null;
  const weekly = [plan.primary, plan.secondary].find(
    (window) => window?.windowDurationMins === WEEK_MINUTES,
  );
  if (!weekly) return null;
  const reset = usageResetTimeMs(weekly.resetsAt);
  const usedPercent = Math.max(weekly.usedPercent, 100 - weekly.remainingPercent);
  return {
    usedPercent,
    ...(reset !== undefined && reset > nowMs ? { resetsAtMs: reset } : {}),
  };
}

/** An applicable limit after checking freshness, percentages and the reset time. */
interface WindowReading {
  readonly scope?: string;
  readonly used: number;
  /** Undefined only for an explicitly untouched 0% window whose reset clock has not started. */
  readonly reset: number | undefined;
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
    minutes === undefined ||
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
  const effectiveUsed = Math.max(used, 100 - remaining);
  if (reset === undefined) {
    // An untouched 0% window often omits resetsAt until the first message starts its clock.
    if (effectiveUsed !== 0) return undefined;
    return {
      used: 0,
      reset: undefined,
      period: minutes === WEEK_MINUTES ? "weekly" : period === "session" ? "session" : "other",
      ...(scope ? { scope } : {}),
    };
  }
  if (reset <= nowMs || reset > nowMs + minutes * 60_000 + RESET_ROUNDING_SLACK_MS) {
    return undefined;
  }
  return {
    used: effectiveUsed,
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
    if (!coversModel(window, names)) continue;
    const scope = window.scopeLabel.trim().toLowerCase();
    const reading = readWindow(window, usage.checkedAt, nowMs, scope);
    if (!reading) return undefined;
    windows.push(reading);
  }

  return windows;
}

type EligibilityResult =
  | { readonly ok: true; readonly reset: number }
  | {
      readonly ok: false;
      readonly reason: "cap_reached";
      readonly capPercent: number;
      readonly liftsAtMs?: number;
    }
  | { readonly ok: false; readonly reason: "usage_stale" | "unconfirmed_fable" };

/** The earliest applicable weekly reset, only after every applicable limit has room. */
function evaluateEligibility(
  provider: ServerProvider,
  model: ServerProviderModel,
  account: UsageSwitchAccount,
  nowMs: number,
  requireFableWeek = false,
): EligibilityResult {
  // Keep the version a single word. "Opus 5" must not catch "claude-opus-5-5".
  const slugWords = model.slug.replace(/(\d)-(?=\d)/gu, "$1.").replace(/[-_/]/gu, " ");
  const names = [model.name, model.slug, slugWords];
  const windows = applicableWindows(provider, names, nowMs);
  if (!windows) return { ok: false, reason: "usage_stale" };

  const weekly = new Map<string | undefined, number | undefined>();
  let claudeModelWeek: string | undefined;
  for (const window of windows) {
    if (window.period !== "weekly") continue;
    if (weekly.has(window.scope)) return { ok: false, reason: "usage_stale" };
    // "Fable" and "Claude Fable" both describe this model. Neither can win by order.
    if (provider.driver === "claudeAgent" && window.scope && window.scope !== "claude") {
      if (claudeModelWeek) return { ok: false, reason: "usage_stale" };
      claudeModelWeek = window.scope;
    }
    weekly.set(window.scope, window.reset);
  }
  if (!weekly.has(undefined)) {
    return { ok: false, reason: "usage_stale" };
  }

  const planCap = account.capPercent ?? 100;
  const releaseHours = account.releaseHours ?? 5;
  const caps = new Map<string, number>();
  const releaseAt = nowMs + releaseHours * HOUR_MS;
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
      if (!weekly.has(scope) || (matched !== undefined && matched !== scope)) {
        return { ok: false, reason: "usage_stale" };
      }
      // A longer description can enforce a family cap, but cannot prove the exact
      // Claude family reset required to lift it.
      if (provider.driver === "claudeAgent" && !exactModel && scope !== name && used >= cap) {
        return { ok: false, reason: "cap_reached", capPercent: cap };
      }
      caps.set(scope, Math.min(caps.get(scope) ?? 100, cap));
      matched = scope;
    }
    // A broader pool such as "Claude" cannot prove that "Fable" has room.
    if (family && !matched) return { ok: false, reason: "usage_stale" };
  }

  for (const window of windows) {
    const cap = window.scope ? (caps.get(window.scope) ?? 100) : planCap;
    if (window.used < cap) continue;
    // A session can inherit only its own pool's weekly reset. Untouched windows
    // have no reset yet and never invent an early release time.
    const reset = weekly.get(window.scope);
    if (window.period === "other" || reset === undefined || reset > releaseAt) {
      const liftsAtMs =
        window.period !== "other" && reset !== undefined
          ? reset - releaseHours * HOUR_MS
          : undefined;
      return {
        ok: false,
        reason: "cap_reached",
        capPercent: cap,
        ...(liftsAtMs !== undefined ? { liftsAtMs } : {}),
      };
    }
  }
  // Only report missing Fable access when the login otherwise has room under its caps.
  if (requireFableWeek && !namesFable(claudeModelWeek ?? "")) {
    return { ok: false, reason: "unconfirmed_fable" };
  }
  const activeResets = [...weekly.values()].filter((value): value is number => value !== undefined);
  return { ok: true, reset: activeResets.length > 0 ? Math.min(...activeResets) : Infinity };
}

type UsageReading = Pick<ServerProvider, "accountUsage" | "auth">;
type ModelNames = Pick<ServerProviderModel, "name" | "slug">;

/** A reading that says this model is out of room. An old one counts until its reset passes. */
function usageSpent(provider: UsageReading, model: ModelNames, nowMs: number): boolean {
  const usage = provider.accountUsage;
  return (
    usage !== undefined &&
    !readsAnotherLogin(provider) &&
    (readAccountUsageBlock(usage, nowMs).state === "blocked" ||
      usage.limits.some((limit) => Boolean(limit.rateLimitReachedType)) ||
      isModelUsageNearLimit(usage, model.name, nowMs, 100) ||
      isModelUsageNearLimit(usage, model.slug, nowMs, 100))
  );
}

/** The month or budget behind a refusal is still full. Its window names no model to match by. */
function refusedUntilReset(usage: ServerProviderAccountUsage, nowMs: number): boolean {
  return usage.limits.some(
    (limit) =>
      limit.rateLimitReachedType !== undefined &&
      [
        limit.individualLimit,
        ...(limit.scoped ?? []).filter((window) => window.scopeModels === undefined),
      ].some(
        (window) =>
          window?.remainingPercent === 0 && (usageResetTimeMs(window.resetsAt) ?? 0) > nowMs,
      ),
  );
}

/** `usageSpent` for leaving a login: a refusal lapses with age, or once a window beside it resets. */
export function usageStillSpent(provider: UsageReading, model: ModelNames, nowMs: number): boolean {
  const usage = provider.accountUsage;
  if (!usage || readsAnotherLogin(provider)) return false;
  // A window carries its own reset, so an old reading of a full one still counts.
  const { ordinaryUsageAllowed: _refusal, ...windows } = usage;
  if (
    isModelUsageNearLimit(windows, model.name, nowMs, 100) ||
    isModelUsageNearLimit(windows, model.slug, nowMs, 100) ||
    refusedUntilReset(usage, nowMs)
  ) {
    return true;
  }
  // Another feature's limit resets on its own clock and says nothing of the account's refusal.
  // Codex can leave out the plan's name beside the features it names.
  const plan = planLimit(usage) ?? usage.limits.find((limit) => limit.limitId === undefined);
  const resetSince = usage.limits.some(
    (limit) =>
      (plan === undefined ||
        limit === plan ||
        (usage.ordinaryUsageAllowed !== false && limit.rateLimitReachedType !== undefined)) &&
      [limit.primary, limit.secondary].some((window) => {
        const reset = usageResetTimeMs(window?.resetsAt);
        return reset !== undefined && reset <= nowMs;
      }),
  );
  return !resetSince && fresh(usage.checkedAt, nowMs) && usageSpent(provider, model, nowMs);
}

/** Whether Claude's extra usage carries chats on past the plan's limits, until it is spent too. */
export function isExtraUsageOpen(usage: ServerProviderAccountUsage | undefined): boolean {
  return (
    usage?.source === "claude-oauth-usage" &&
    usage.limits.some(
      ({ extraUsage, extraUsageAllowedAt }) =>
        extraUsageAllowedAt !== undefined ||
        (extraUsage !== undefined &&
          extraUsage.reached !== true &&
          (extraUsage.unlimited === true || extraUsage.remainingPercent > 0)),
    )
  );
}

/**
 * Whether an account was out for this model as of its last reading, on the plan's limit or the
 * model's own. Judged at the time of that reading, so only a newer one clears it. One whose extra
 * usage has room can still be picked.
 */
export function wasOutWhenLastRead(provider: ServerProvider, modelSlug: string): boolean {
  if (readsAnotherLogin(provider) || isExtraUsageOpen(provider.accountUsage)) return false;
  const usage = provider.accountUsage;
  const readAtMs = Date.parse(usage?.checkedAt ?? "") || 0;
  const name = listedModel(provider, modelSlug)?.name ?? modelSlug;
  return [name, modelSlug].some((model) => isModelUsageNearLimit(usage, model, readAtMs, 100));
}

/** Claude Fast Mode spends additional usage credits instead of the plan's allowance. */
export function usesPaidFastMode(provider: ServerProvider, selection: ModelSelection): boolean {
  return (
    provider.driver === "claudeAgent" &&
    selection.options?.some(({ id, value }) => id === "fastMode" && value === true) === true
  );
}

/** A pick another account can take over unchanged: an advertised model on the plan's allowance. */
function canChangeAccount(source: ServerProvider, selection: ModelSelection): boolean {
  return (
    source.auth.modelProvider === undefined &&
    source.auth.modelProviderUnknown !== true &&
    advertised(source, listedModel(source, selection.model)) &&
    !usesPaidFastMode(source, selection)
  );
}

/** Backup-only logins need a confirmed sign-in, and Fable also needs its own weekly reading. */
export function backupModelHasRoom(
  provider: ServerProvider,
  selection: ModelSelection,
  mode: RuntimeMode,
  nowMs: number,
): boolean {
  const fable = isClaudeFable(provider, selection);
  const model = availableModel(provider, selection, mode, { requireUsageVerified: fable });
  if (!model) return false;
  // Other backups can run without a usage probe unless this login is known to be out.
  if (!fable) return !usageStillSpent(provider, model, nowMs);
  return (
    canChangeAccount(provider, selection) &&
    evaluateEligibility(provider, model, { instanceId: provider.instanceId }, nowMs, true).ok
  );
}

/** Every included account this chat can use is at its cap or out. An unread one may have room. */
export function usageExhausted(input: {
  readonly accounts: readonly UsageSwitchAccount[];
  readonly providers: readonly ServerProvider[];
  readonly selection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly nowMs: number;
  /** Accounts the pool won't move this chat back to. Its own still counts. */
  readonly excluded?: readonly ProviderInstanceId[];
}): boolean {
  const { accounts, providers, selection, runtimeMode, nowMs, excluded } = input;
  const source = providers.find((provider) => provider.instanceId === selection.instanceId);
  const movable = source !== undefined && canChangeAccount(source, selection);
  let sawCurrent = false;
  for (const account of accounts) {
    const isCurrent = account.instanceId === selection.instanceId;
    if (!isCurrent && excluded?.includes(account.instanceId)) continue;
    const provider = providers.find((entry) => entry.instanceId === account.instanceId);
    if (!provider || !sharesUsageHistory(source, provider)) continue;
    const model = availableModel(provider, selection, runtimeMode, { requireUsageVerified: false });
    if (!model) continue;
    // Room on an account the pool never moves this chat to is no use to it.
    if (!isCurrent && (!movable || !advertised(provider, model))) continue;
    // Missing Fable usage rules out a move, but doesn't prove exhaustion for a handoff.
    const verdict = evaluateEligibility(provider, model, account, nowMs);
    const out =
      !verdict.ok && (verdict.reason === "cap_reached" || usageStillSpent(provider, model, nowMs));
    if (!out) return false;
    if (isCurrent) sawCurrent = true;
  }
  // A signed-out or missing account needs the user, whatever its peers have left.
  return sawCurrent;
}

export type UsageAccountUnavailableReason =
  | "cap_reached"
  | "usage_stale"
  | "duplicate_login"
  | "unavailable";

export type UsageAccountSelectionResult =
  | { readonly kind: "manual" }
  | {
      readonly kind: "unavailable";
      readonly reason: UsageAccountUnavailableReason;
      readonly capPercent?: number;
      readonly liftsAtMs?: number;
      readonly hasStaleUsage?: true;
      /** A candidate had plan room, but no matching Fable week to confirm access. */
      readonly hasUnconfirmedFable?: true;
    }
  | {
      readonly kind: "selected";
      readonly instanceId: ProviderInstanceId;
      /** Set when an uncapped account fell back cleanly because fresh usage was unavailable. */
      readonly fallback?: "usage_stale";
    };

/** Leave off-pool selections alone. Capped accounts fail closed; uncapped accounts fall back safely. */
export function selectUsageAccount(input: {
  readonly accounts: readonly UsageSwitchAccount[];
  readonly providers: readonly ServerProvider[];
  readonly selection: ModelSelection;
  readonly nowMs: number;
  readonly excluded?: readonly ProviderInstanceId[];
  /** Restrict the check to the user's explicit choice or an already prepared login. */
  readonly onlyCurrent?: boolean;
  /** The original account when rechecking an already prepared switch. */
  readonly sourceInstanceId?: ProviderInstanceId;
  /** A listed backup is automatic even with no source. A fresh pick can change the source manually. */
  readonly automaticDestination?: boolean;
  readonly runtimeMode: RuntimeMode;
}): UsageAccountSelectionResult {
  const { accounts, providers, selection, excluded, runtimeMode, nowMs } = input;
  const current = selection.instanceId;
  const currentAccount = accounts.find((account) => account.instanceId === current);
  if (!currentAccount) return { kind: "manual" };
  const source = onlyProvider(providers, current);
  const group = source?.continuation?.groupKey;
  if (!source || !group?.trim()) {
    return { kind: "unavailable", reason: "unavailable" };
  }
  const enrolled = new Set(accounts.map((account) => account.instanceId));
  const pool = providers.filter((provider) => enrolled.has(provider.instanceId));
  // During the final recheck, current is already the prepared destination.
  const from = input.sourceInstanceId ?? current;
  const original = from === current ? source : pool.find((entry) => entry.instanceId === from);
  const canSwitch = original !== undefined && canChangeAccount(original, selection);
  const automaticFable = input.automaticDestination === true && isClaudeFable(source, selection);

  let best: { instanceId: ProviderInstanceId; reset: number } | undefined;
  let duplicateLogin = false;
  let capHit: { readonly capPercent: number; readonly liftsAtMs?: number } | undefined;
  let staleHit = false;
  let unconfirmedFable = false;

  for (const account of accounts) {
    const id = account.instanceId;
    if ((input.onlyCurrent && id !== current) || excluded?.includes(id)) continue;
    const candidate = onlyProvider(providers, id);
    if (
      !candidate ||
      candidate.driver !== source.driver ||
      candidate.continuation?.groupKey !== group
    ) {
      continue;
    }
    // Re-entering through another instance must never bypass a cap or retry exclusion.
    if (pool.some((other) => other.instanceId !== id && sameProviderAccount(candidate, other))) {
      if (id === current) duplicateLogin = true;
      continue;
    }
    const model = availableModel(candidate, selection, runtimeMode);
    if (!model) {
      if (
        availableModel(candidate, selection, runtimeMode, { requireUsageVerified: false }) !==
        undefined
      ) {
        staleHit = true;
      }
      continue;
    }
    if ((id !== from || automaticFable) && (!canSwitch || !advertised(candidate, model))) continue;
    const requireFableWeek =
      (input.automaticDestination ?? id !== from) && isClaudeFable(candidate, selection);
    const verdict = evaluateEligibility(candidate, model, account, nowMs, requireFableWeek);
    if (!verdict.ok) {
      if (verdict.reason === "cap_reached") {
        if (!capHit || id === current) {
          capHit = {
            capPercent: verdict.capPercent,
            ...(verdict.liftsAtMs !== undefined ? { liftsAtMs: verdict.liftsAtMs } : {}),
          };
        }
      } else {
        staleHit = true;
        if (verdict.reason === "unconfirmed_fable") unconfirmedFable = true;
      }
      continue;
    }
    if (!best || verdict.reset < best.reset || (verdict.reset === best.reset && id === current)) {
      best = { instanceId: id, reset: verdict.reset };
    }
  }
  if (best) return { kind: "selected", instanceId: best.instanceId };
  if (duplicateLogin) return { kind: "unavailable", reason: "duplicate_login" };

  // When the user set no caps on the chosen account, do not lock them out of
  // sending just because a usage probe timed out or went stale after sleep.
  // Never fail open onto a different account or a known-exhausted account.
  const sourceModel = availableModel(source, selection, runtimeMode, {
    requireUsageVerified: false,
  });
  const currentAllowed =
    current === from &&
    !automaticFable &&
    !excluded?.includes(current) &&
    !hasConfiguredUsageCaps(currentAccount) &&
    sourceModel !== undefined &&
    !usageSpent(source, sourceModel, nowMs);
  if (currentAllowed) {
    return { kind: "selected", instanceId: current, fallback: "usage_stale" };
  }

  if (capHit) {
    return {
      kind: "unavailable",
      reason: "cap_reached",
      capPercent: capHit.capPercent,
      ...(capHit.liftsAtMs !== undefined ? { liftsAtMs: capHit.liftsAtMs } : {}),
      ...(staleHit ? { hasStaleUsage: true as const } : {}),
    };
  }
  return {
    kind: "unavailable",
    reason: staleHit ? "usage_stale" : "unavailable",
    ...(staleHit ? { hasStaleUsage: true as const } : {}),
    ...(unconfirmedFable ? { hasUnconfirmedFable: true as const } : {}),
  };
}
