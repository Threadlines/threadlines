import type {
  ProviderInstanceId,
  ServerProvider,
  UsageSwitchAccount,
} from "@threadlines/contracts";
import {
  hasWeeklyReading,
  reportedWeeklyModelScopes,
  sameProviderAccount,
  weeklyPlanSummary,
} from "@threadlines/shared/usageAccountSelection";
import { deriveDisplayProviderInstanceEntries } from "../../providerInstances";

export interface AccountDraft {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  /** Shown only when two listed accounts share the exact same display name. */
  readonly disambiguator?: string;
  /** Human-readable status or weekly reset summary shown under the account name. */
  readonly subtitle: string;
  readonly availableScopes: readonly string[];
  readonly snapshot?: ServerProvider;
  readonly selected: boolean;
  readonly cap: string;
  readonly hours: string;
  readonly families: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly cap: string;
  }>;
}

function formatResetCountdown(resetsAtMs: number, nowMs: number): string {
  const remainingMinutes = Math.max(1, Math.round((resetsAtMs - nowMs) / 60_000));
  const days = Math.floor(remainingMinutes / (24 * 60));
  const hours = Math.floor((remainingMinutes % (24 * 60)) / 60);
  const minutes = remainingMinutes % 60;
  if (days > 0) return hours > 0 ? `resets in ${days}d ${hours}h` : `resets in ${days}d`;
  if (hours > 0) return minutes > 0 ? `resets in ${hours}h ${minutes}m` : `resets in ${hours}h`;
  return `resets in ${minutes}m`;
}

/** Snapshot the choices when the editor opens so usage refreshes never reorder the form. */
export function accountDrafts(
  providers: readonly ServerProvider[],
  accounts: readonly UsageSwitchAccount[],
  nowMs: number = Date.now(),
): AccountDraft[] {
  const entries = deriveDisplayProviderInstanceEntries(providers);
  const choices = entries.filter(
    (entry) =>
      entry.continuationGroupKey &&
      entries.some(
        (other) =>
          other.instanceId !== entry.instanceId &&
          other.driverKind === entry.driverKind &&
          other.continuationGroupKey === entry.continuationGroupKey,
      ),
  );
  // Keep saved IDs removable even if a provider was disabled or removed.
  const ids = new Set([...choices, ...accounts].map((item) => item.instanceId));
  const items = [...ids].map((instanceId) => {
    const entry = entries.find((item) => item.instanceId === instanceId);
    const account = accounts.find((item) => item.instanceId === instanceId);
    const name = entry?.displayName ?? "Missing account";
    const summary = entry ? weeklyPlanSummary(entry.snapshot, nowMs) : null;
    const subtitle =
      !entry || !entry.enabled || !entry.isAvailable || !choices.includes(entry)
        ? "No matching account available"
        : summary
          ? summary.resetsAtMs !== undefined
            ? `${summary.usedPercent}% used · ${formatResetCountdown(summary.resetsAtMs, nowMs)}`
            : `${summary.usedPercent}% used · weekly clock not started`
          : !hasWeeklyReading(entry.snapshot)
            ? "No weekly usage reading yet"
            : "Weekly usage ready";
    const availableScopes = entry ? reportedWeeklyModelScopes(entry.snapshot) : [];
    return {
      instanceId,
      name,
      subtitle,
      availableScopes,
      ...(entry ? { snapshot: entry.snapshot } : {}),
      selected: account !== undefined,
      cap: String(account?.capPercent ?? 100),
      hours: String(account?.releaseHours ?? 5),
      families: Object.entries(account?.modelCaps ?? {}).map(([scopeName, cap]) => ({
        id: "saved-" + scopeName,
        name: scopeName,
        cap: String(cap),
      })),
    };
  });

  return applyDisambiguators(items);
}

function applyDisambiguators(items: readonly AccountDraft[]): AccountDraft[] {
  const nameCounts = new Map<string, number>();
  for (const item of items) {
    const key = item.name.trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  return items.map((item) => {
    const { disambiguator: _old, ...rest } = item;
    if (!item.snapshot) {
      return { ...rest, disambiguator: item.instanceId };
    }
    if ((nameCounts.get(item.name.trim().toLowerCase()) ?? 0) <= 1) return rest;
    const email = item.snapshot.auth.email?.trim();
    return { ...rest, disambiguator: email || item.instanceId };
  });
}

/**
 * Refresh live display metadata (weekly usage countdown, reported model scopes,
 * and login identity) while keeping the dialog's row order and user edits stable.
 */
export function refreshAccountDrafts(
  drafts: readonly AccountDraft[],
  providers: readonly ServerProvider[],
  nowMs: number = Date.now(),
): AccountDraft[] {
  const entries = deriveDisplayProviderInstanceEntries(providers);
  const choices = entries.filter(
    (entry) =>
      entry.continuationGroupKey &&
      entries.some(
        (other) =>
          other.instanceId !== entry.instanceId &&
          other.driverKind === entry.driverKind &&
          other.continuationGroupKey === entry.continuationGroupKey,
      ),
  );
  const items: AccountDraft[] = drafts.map((draft) => {
    const entry = entries.find((item) => item.instanceId === draft.instanceId);
    const name = entry?.displayName ?? "Missing account";
    const summary = entry ? weeklyPlanSummary(entry.snapshot, nowMs) : null;
    const subtitle =
      !entry || !entry.enabled || !entry.isAvailable || !choices.includes(entry)
        ? "No matching account available"
        : summary
          ? summary.resetsAtMs !== undefined
            ? `${summary.usedPercent}% used · ${formatResetCountdown(summary.resetsAtMs, nowMs)}`
            : `${summary.usedPercent}% used · weekly clock not started`
          : !hasWeeklyReading(entry.snapshot)
            ? "No weekly usage reading yet"
            : "Weekly usage ready";
    const availableScopes = entry ? reportedWeeklyModelScopes(entry.snapshot) : [];
    const { snapshot: _prevSnapshot, ...rest } = draft;
    return {
      ...rest,
      name,
      subtitle,
      availableScopes,
      ...(entry ? { snapshot: entry.snapshot } : {}),
    };
  });
  return applyDisambiguators(items);
}

function wholeNumber(value: string, min: number, max: number) {
  return /^\d+$/u.test(value) && Number(value) >= min && Number(value) <= max;
}

export function accountError(
  draft: AccountDraft,
  allDrafts: readonly AccountDraft[] = [],
): string | null {
  if (!draft.selected) return null;
  if (draft.snapshot) {
    const duplicate = allDrafts.find(
      (other) =>
        other.selected &&
        other.instanceId !== draft.instanceId &&
        other.snapshot !== undefined &&
        sameProviderAccount(draft.snapshot!, other.snapshot),
    );
    if (duplicate) {
      return `Uses the same login as ${duplicate.name}. Include only one.`;
    }
  }
  if (!wholeNumber(draft.cap, 1, 100) || draft.families.some((f) => !wholeNumber(f.cap, 1, 100))) {
    return "Enter whole percentages from 1 to 100.";
  }
  if (!wholeNumber(draft.hours, 0, 24)) return "Enter a whole number of hours from 0 to 24.";
  const names = draft.families.map((family) => family.name.trim().toLowerCase());
  if (names.includes("")) return "Choose a model family or remove the empty row.";
  if (new Set(names).size !== names.length) return "Use each model family only once.";
  return null;
}

/** True when this draft configures an account cap below 100% or any model cap. */
export function draftHasCaps(draft: Pick<AccountDraft, "cap" | "families">): boolean {
  return draft.cap !== "100" || draft.families.length > 0;
}

/** Only checked accounts are submitted, with no partial updates while the user edits caps. */
export function selectedAccounts(drafts: readonly AccountDraft[]): UsageSwitchAccount[] {
  return drafts
    .filter((draft) => draft.selected)
    .map((draft) => ({
      instanceId: draft.instanceId,
      capPercent: Number(draft.cap),
      releaseHours: Number(draft.hours),
      ...(draft.families.length > 0
        ? {
            modelCaps: Object.fromEntries(
              draft.families.map((family) => [family.name.trim(), Number(family.cap)]),
            ),
          }
        : {}),
    }));
}
