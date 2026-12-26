/**
 * Plan usage limits: whether an account's usage reading says it is out of
 * room, and until when. Used by the drivers (a limit's reset time when the
 * agent didn't name one), the server's "Continue at reset" (has the limit
 * really reset?) and the client (which other accounts still have room).
 *
 * Only plan-wide windows count. A window scoped to one model (Claude's weekly
 * Opus cap) never blocks the account as a whole.
 *
 * @module usageLimits
 */
import type {
  OrchestrationContinueAtReset,
  OrchestrationSession,
  OrchestrationUsageLimitWindow,
  RuntimeUsageLimit,
  ServerProvider,
  ServerProviderAccountUsage,
  ServerProviderUsageLimit,
  ServerProviderUsageWindow,
  UsageSwitchMode,
} from "@threadlines/contracts";

/** What a continuing thread sends once its usage limit resets. */
export const CONTINUE_AT_RESET_MESSAGE = "Continue where you left off.";

/** A pending switch is due immediately. Only a real reset wait can run on older servers. */
export function usageContinuation(
  session:
    | Pick<OrchestrationSession, "lastErrorUsageLimit" | "lastErrorAt" | "continueAtReset">
    | null
    | undefined,
): (OrchestrationContinueAtReset & { readonly accountSwitch?: UsageSwitchMode }) | null {
  const limit = session?.lastErrorUsageLimit;
  if (limit?.pendingSwitch && limit.resetsAt && session?.lastErrorAt) {
    return {
      at: session.lastErrorAt,
      resetsAt: limit.resetsAt,
      accountSwitch: limit.pendingSwitch,
    };
  }
  return session?.continueAtReset ?? null;
}

/**
 * A reset choice, cancellation or successful dispatch consumes the failure's
 * one-shot switch, also one still waiting for background work.
 */
export function clearPendingSwitch<T extends Pick<OrchestrationSession, "lastErrorUsageLimit">>(
  session: T,
): T {
  const limit = session.lastErrorUsageLimit;
  if (!limit?.pendingSwitch && !limit?.switchAfterWork) return session;
  const { pendingSwitch: _pending, switchAfterWork: _held, ...rest } = limit;
  return { ...session, lastErrorUsageLimit: rest };
}

/** Filing and child state use small session summaries without timestamps. */
export interface UsageWaitFields {
  readonly continueAtReset?: unknown;
  readonly lastErrorUsageLimit?: { readonly pendingSwitch?: UsageSwitchMode } | null | undefined;
}

export function waitsForUsage(session: UsageWaitFields | null | undefined): boolean {
  return session?.continueAtReset != null || session?.lastErrorUsageLimit?.pendingSwitch != null;
}

const PER_USE_AUTH_TYPES: ReadonlySet<string> = new Set([
  "apikey",
  "amazonbedrock",
  "geminiapikey",
  "agentplatform",
]);

/** Match variants like apiKey, api_key and gemini-api-key for invites and account switches. */
export function hasPerUseBilling(provider: ServerProvider): boolean {
  return PER_USE_AUTH_TYPES.has((provider.auth.type ?? "").toLowerCase().replace(/[\s_-]+/gu, ""));
}

/** Older Codex versions omit workspaces. A list with no clear selection is ambiguous. */
export function usageWorkspace(auth: ServerProvider["auth"]): string | null | undefined {
  if (!auth.workspaces) return undefined;
  const active = auth.workspaces.filter((workspace) => workspace.current);
  return active.length === 1 ? active[0]!.id : null;
}

/** A single login can have separate allowances in different ChatGPT workspaces. */
export function sameUsageWorkspace(
  left: ServerProvider["auth"],
  right: ServerProvider["auth"],
): boolean {
  return usageWorkspace(left) === usageWorkspace(right);
}

/** How long after the reset time the thread continues, so the agent's own clock has moved on too. */
export const CONTINUE_AT_RESET_DELAY_MS = 60_000;

/** When a thread waiting for `resetsAtMs` continues. */
export function continueAtResetTimeMs(resetsAtMs: number): number {
  return resetsAtMs + CONTINUE_AT_RESET_DELAY_MS;
}

/** Usage readings carry reset times in epoch seconds or milliseconds. */
export function usageResetTimeMs(resetsAt: number | undefined): number | undefined {
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= 0) return undefined;
  return resetsAt < 10_000_000_000 ? resetsAt * 1000 : resetsAt;
}

/** A window's length as the limit people know it by: up to a day is the session, a week the weekly one. */
export function usageLimitWindowFromMinutes(
  minutes: number | undefined,
): Exclude<OrchestrationUsageLimitWindow, "other"> | undefined {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) return undefined;
  if (minutes <= 24 * 60) return "session";
  if (minutes >= 6 * 24 * 60) return "weekly";
  return undefined;
}

export type AccountUsageBlock =
  /** The reading says the plan's usage is spent; `resetsAtMs` is the latest reset among the spent windows, when known. */
  | {
      readonly state: "blocked";
      readonly resetsAtMs: number | null;
      readonly window: Exclude<OrchestrationUsageLimitWindow, "other"> | undefined;
    }
  /** The reading has numbers and none of its plan-wide windows is spent. */
  | { readonly state: "open" }
  /** No reading to go by. */
  | { readonly state: "unknown" };

function isUsedUpTo(
  window: Pick<ServerProviderUsageWindow, "usedPercent" | "remainingPercent">,
  percent: number,
): boolean {
  return window.usedPercent >= percent || window.remainingPercent <= 100 - percent;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function spendControlReadAtMs(limit: ServerProviderUsageLimit, fallbackCheckedAt: string): number {
  const individualMs = parseTimestampMs(limit.individualLimit?.checkedAt);
  const reachedMs = parseTimestampMs(limit.spendControlCheckedAt);
  if (individualMs !== undefined && reachedMs !== undefined) {
    return Math.max(individualMs, reachedMs);
  }
  if (individualMs !== undefined) return individualMs;
  if (reachedMs !== undefined) return reachedMs;
  return parseTimestampMs(fallbackCheckedAt) ?? 0;
}

/**
 * True when an explicit `spendControlReached: false` arrived more recently than
 * the last `individualLimit` snapshot (for example an admin raised the cap and
 * Codex sent a sparse recovery update without resending `individualLimit`).
 */
function isSpendControlClearedByNewerFalse(limit: ServerProviderUsageLimit): boolean {
  if (limit.spendControlReached !== false) return false;
  const reachedMs = parseTimestampMs(limit.spendControlCheckedAt);
  if (reachedMs === undefined) return false;
  const individualMs = parseTimestampMs(limit.individualLimit?.checkedAt);
  return individualMs === undefined || reachedMs > individualMs;
}

/**
 * Whether an account's usage reading says it is out of room at `nowMs`. A
 * spent window whose reset time has passed no longer counts: the reading is
 * older than the reset. Codex's `ordinaryUsageAllowed: false` blocks on the
 * backend's word even when no window looks spent.
 */
export function readAccountUsageBlock(
  accountUsage: ServerProviderAccountUsage | undefined,
  nowMs: number,
): AccountUsageBlock {
  return readAccountUsageBlockAt(accountUsage, nowMs, 100);
}

/**
 * Whether an account is close enough to a limit (`percent` of a plan-wide
 * window used, or out of room) that extras which spend usage, like a
 * suggested next message, should wait: by `readAccountUsageBlock`'s rules.
 * False with no reading to go by.
 */
export function isAccountUsageNearLimit(
  accountUsage: ServerProviderAccountUsage | undefined,
  nowMs: number,
  percent: number,
): boolean {
  return readAccountUsageBlockAt(accountUsage, nowMs, percent).state === "blocked";
}

/**
 * `isAccountUsageNearLimit` for one model: checks both plan-wide windows and
 * any model-scoped windows (`scoped`) covering `modelName`, so a provider with
 * per-family pools (Antigravity) pauses extras only when that model's own
 * pool is near its limit.
 */
export function isModelUsageNearLimit(
  accountUsage: ServerProviderAccountUsage | undefined,
  modelName: string,
  nowMs: number,
  percent: number,
): boolean {
  if (isAccountUsageNearLimit(accountUsage, nowMs, percent)) return true;
  if (accountUsage === undefined) return false;
  for (const limit of accountUsage.limits) {
    for (const window of limit.scoped ?? []) {
      const scope = {
        name: window.scopeLabel,
        models: window.scopeModels,
        excludes: window.scopeExcludes,
      };
      if (!isUsedUpTo(window, percent) || !usageScopeHoldsModel(scope, modelName)) continue;
      const resetsAtMs = usageResetTimeMs(window.resetsAt);
      if (resetsAtMs !== undefined && resetsAtMs <= nowMs) continue;
      return true;
    }
  }
  return false;
}

function readAccountUsageBlockAt(
  accountUsage: ServerProviderAccountUsage | undefined,
  nowMs: number,
  spentAtPercent: number,
): AccountUsageBlock {
  if (accountUsage === undefined) return { state: "unknown" };
  let blocked = false;
  let resetsAtMs: number | null = null;
  let window: Exclude<OrchestrationUsageLimitWindow, "other"> | undefined;
  let sawWindow = false;
  for (const limit of accountUsage.limits) {
    for (const candidate of [limit.primary, limit.secondary]) {
      if (candidate === undefined) continue;
      sawWindow = true;
      if (!isUsedUpTo(candidate, spentAtPercent)) continue;
      const resetMs = usageResetTimeMs(candidate.resetsAt);
      if (resetMs !== undefined && resetMs <= nowMs) continue;
      blocked = true;
      if (resetMs !== undefined && (resetsAtMs === null || resetMs > resetsAtMs)) {
        resetsAtMs = resetMs;
        window = usageLimitWindowFromMinutes(candidate.windowDurationMins);
      }
    }
    const individualLimit = limit.individualLimit;
    const clearedByNewerFalse = isSpendControlClearedByNewerFalse(limit);
    const spendReachedMs = parseTimestampMs(limit.spendControlCheckedAt);
    if (individualLimit !== undefined && individualLimit.unlimited !== true) {
      sawWindow = true;
      const resetMs = usageResetTimeMs(individualLimit.resetsAt);
      const hasReset = resetMs !== undefined && resetMs <= nowMs;
      const reachedAfterReset =
        limit.spendControlReached === true &&
        spendReachedMs !== undefined &&
        resetMs !== undefined &&
        spendReachedMs > resetMs;
      const remainingPercent = Math.max(0, Math.min(100, individualLimit.remainingPercent));
      const usedPercent = Math.max(0, 100 - remainingPercent);
      const explicitlyReached =
        limit.spendControlReached === true || individualLimit.reached === true;
      const spent =
        !clearedByNewerFalse &&
        (reachedAfterReset ||
          (!hasReset &&
            (explicitlyReached || isUsedUpTo({ usedPercent, remainingPercent }, spentAtPercent))));
      if (spent) {
        blocked = true;
        if (!hasReset && resetMs !== undefined && (resetsAtMs === null || resetMs > resetsAtMs)) {
          resetsAtMs = resetMs;
          window = undefined;
        }
      }
    } else if (limit.spendControlReached === true || individualLimit?.reached === true) {
      sawWindow = true;
      const resetMs = usageResetTimeMs(individualLimit?.resetsAt);
      const hasReset = resetMs !== undefined && resetMs <= nowMs;
      const reachedAfterReset =
        limit.spendControlReached === true &&
        spendReachedMs !== undefined &&
        resetMs !== undefined &&
        spendReachedMs > resetMs;
      if (!clearedByNewerFalse && (reachedAfterReset || !hasReset)) {
        blocked = true;
        if (!hasReset && resetMs !== undefined && (resetsAtMs === null || resetMs > resetsAtMs)) {
          resetsAtMs = resetMs;
          window = undefined;
        }
      }
    } else if (limit.spendControlReached === false) {
      sawWindow = true;
    }
  }
  if (accountUsage.ordinaryUsageAllowed === false) blocked = true;
  if (blocked) return { state: "blocked", resetsAtMs, window };
  if (sawWindow || accountUsage.ordinaryUsageAllowed === true) return { state: "open" };
  return { state: "unknown" };
}

/** Whether the usage shown was read for another account than the one it chats as, so says nothing of its own limit. */
export function readsAnotherLogin({ auth }: Pick<ServerProvider, "auth">): boolean {
  const [own, shown] = [auth.email, auth.usageEmail].map((email) => email?.trim().toLowerCase());
  return !!own && !!shown && own !== shown;
}

/** `readAccountUsageBlock` for a provider instance, from its own account's usage only. */
export function readProviderUsageBlock(
  provider: Pick<ServerProvider, "auth" | "accountUsage">,
  nowMs: number,
): AccountUsageBlock {
  if (readsAnotherLogin(provider)) return { state: "unknown" };
  return readAccountUsageBlock(provider.accountUsage, nowMs);
}

/** One window of a provider instance's usage reading: the plan's, or one model's own. */
export interface ProviderUsageWindowReading {
  /**
   * Which window it is, the same from one reading to the next. Two windows a
   * provider doesn't tell apart share a key.
   */
  readonly key: string;
  /** Used up, and not yet reset at the time asked about. */
  readonly spent: boolean;
  readonly resetsAtMs: number | undefined;
  /** When this window was last read: a reading can carry a window over from an earlier one. */
  readonly readAtMs: number;
  /**
   * For a window that covers one family of models (`scopeModels`, Antigravity),
   * the family: a spent one stops only threads on that family's models.
   * Undefined for every other window.
   */
  readonly family?: string;
}

/**
 * Every window on a provider instance's usage reading, one model's own
 * windows included. `readProviderUsageBlock` says whether the account as a
 * whole is out of room; this is for following one limit from reading to
 * reading, whichever window it is. Null when there is no reading of the
 * account the instance chats as.
 */
export function listProviderUsageWindows(
  provider: Pick<ServerProvider, "auth" | "accountUsage">,
  nowMs: number,
): ReadonlyArray<ProviderUsageWindowReading> | null {
  const accountUsage = provider.accountUsage;
  if (accountUsage === undefined || readsAnotherLogin(provider)) return null;
  const windows: Array<ProviderUsageWindowReading> = [];
  const add = (
    key: string,
    window: Pick<
      ServerProviderUsageWindow,
      "usedPercent" | "remainingPercent" | "resetsAt" | "checkedAt"
    >,
    family?: string,
  ) => {
    const resetsAtMs = usageResetTimeMs(window.resetsAt);
    const readAtMs = Date.parse(window.checkedAt ?? accountUsage.checkedAt);
    windows.push({
      key,
      spent: isUsedUpTo(window, 100) && (resetsAtMs === undefined || resetsAtMs > nowMs),
      resetsAtMs,
      readAtMs: Number.isFinite(readAtMs) ? readAtMs : 0,
      ...(family !== undefined ? { family } : {}),
    });
  };
  accountUsage.limits.forEach((limit, index) => {
    const limitKey = limit.limitId ?? String(index);
    if (limit.primary) add(`${limitKey}:primary`, limit.primary);
    if (limit.secondary) add(`${limitKey}:secondary`, limit.secondary);
    if (limit.individualLimit && limit.individualLimit.unlimited !== true) {
      const resetsAtMs = usageResetTimeMs(limit.individualLimit.resetsAt);
      const clearedByNewerFalse = isSpendControlClearedByNewerFalse(limit);
      const spendReachedMs = parseTimestampMs(limit.spendControlCheckedAt);
      const reachedAfterReset =
        limit.spendControlReached === true &&
        spendReachedMs !== undefined &&
        resetsAtMs !== undefined &&
        spendReachedMs > resetsAtMs;
      const remainingPercent = Math.max(0, Math.min(100, limit.individualLimit.remainingPercent));
      const spent =
        !clearedByNewerFalse &&
        (reachedAfterReset ||
          ((limit.spendControlReached === true ||
            limit.individualLimit.reached === true ||
            remainingPercent <= 0) &&
            (resetsAtMs === undefined || resetsAtMs > nowMs)));
      windows.push({
        key: `${limitKey}:individualLimit`,
        spent,
        resetsAtMs: reachedAfterReset ? undefined : resetsAtMs,
        readAtMs: spendControlReadAtMs(limit, accountUsage.checkedAt),
      });
    }
    // One label can name a model's session, daily and weekly windows at once.
    for (const scoped of limit.scoped ?? []) {
      add(
        `${limitKey}:scoped:${scoped.scopeLabel}:${scoped.windowDurationMins ?? ""}`,
        scoped,
        scoped.scopeModels !== undefined ? scoped.scopeLabel : undefined,
      );
    }
  });
  return windows;
}

/**
 * The limit an account's reading says it is stopped on, as a failed turn
 * reports it: for an agent that refused a turn without naming the reset time.
 * Undefined when the reading shows no spent window with a reset ahead.
 */
export function usageLimitFromAccountUsage(
  accountUsage: ServerProviderAccountUsage | undefined,
  nowMs: number,
): RuntimeUsageLimit | undefined {
  const block = readAccountUsageBlock(accountUsage, nowMs);
  if (block.state !== "blocked" || block.resetsAtMs === null) return undefined;
  return {
    ...(block.window ? { window: block.window } : {}),
    resetsAt: new Date(block.resetsAtMs).toISOString(),
  };
}

/** What a model-scoped window covers: its name, and for a family limit the names it holds and leaves out. */
export interface UsageScope {
  readonly name: string;
  readonly models?: ReadonlyArray<string> | undefined;
  readonly excludes?: ReadonlyArray<string> | undefined;
}

const nameWords = (name: string) => name.toLowerCase().split(/\s+/).filter(Boolean);
/** Family names also split at hyphens and slashes, so "GPT" holds "GPT-OSS 120B". */
const familyWords = (name: string) =>
  name
    .toLowerCase()
    .split(/[^\p{L}\p{N}.]+/u)
    .filter(Boolean);

const holdsWords = (model: ReadonlyArray<string>, words: ReadonlyArray<string>) =>
  words.length > 0 &&
  model.some((_, start) => words.every((word, offset) => model[start + offset] === word));

/**
 * Whether a model-scoped window holds the model named `modelName`. Providers
 * name such a limit, not the model's id, so it matches whole words: "Fable"
 * holds "Claude Fable 5.2" but "Opus 5" doesn't hold "Opus 5.5". A family
 * limit (`models`) holds a model with any of its names and none of its
 * `excludes`.
 */
export function usageScopeHoldsModel(scope: UsageScope, modelName: string): boolean {
  if (scope.models === undefined) return holdsWords(nameWords(modelName), nameWords(scope.name));
  const model = familyWords(modelName);
  return (
    scope.models.some((name) => holdsWords(model, familyWords(name))) &&
    !(scope.excludes ?? []).some((name) => holdsWords(model, familyWords(name)))
  );
}

/**
 * `usageLimitFromAccountUsage` for one model: also the model's own windows
 * (`scoped` ones that hold it), for providers whose limits each cover a family
 * of models (Antigravity). The latest reset among the spent windows wins.
 */
export function usageLimitForModel(
  accountUsage: ServerProviderAccountUsage | undefined,
  modelName: string,
  nowMs: number,
): RuntimeUsageLimit | undefined {
  const planWide = usageLimitFromAccountUsage(accountUsage, nowMs);
  if (planWide !== undefined || accountUsage === undefined) return planWide;
  let latest: { resetsAtMs: number; minutes: number | undefined } | undefined;
  for (const limit of accountUsage.limits) {
    for (const window of limit.scoped ?? []) {
      const scope = {
        name: window.scopeLabel,
        models: window.scopeModels,
        excludes: window.scopeExcludes,
      };
      if (!isUsedUpTo(window, 100) || !usageScopeHoldsModel(scope, modelName)) continue;
      const resetsAtMs = usageResetTimeMs(window.resetsAt);
      if (resetsAtMs === undefined || resetsAtMs <= nowMs) continue;
      if (latest === undefined || resetsAtMs > latest.resetsAtMs) {
        latest = { resetsAtMs, minutes: window.windowDurationMins };
      }
    }
  }
  if (latest === undefined) return undefined;
  const window = usageLimitWindowFromMinutes(latest.minutes);
  return { ...(window ? { window } : {}), resetsAt: new Date(latest.resetsAtMs).toISOString() };
}
