import type {
  ProviderInstanceId,
  ServerProvider,
  UsageSwitchAccount,
} from "@threadlines/contracts";
import { hasWeeklyReading } from "@threadlines/shared/usageAccountSelection";
import { deriveDisplayProviderInstanceEntries } from "../../providerInstances";

export interface AccountDraft {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly note?: string;
  readonly selected: boolean;
  readonly cap: string;
  readonly hours: string;
  readonly families: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly cap: string;
  }>;
}

/** Snapshot the choices when the editor opens so usage refreshes never reorder the form. */
export function accountDrafts(
  providers: readonly ServerProvider[],
  accounts: readonly UsageSwitchAccount[],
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
  return [...ids].map((instanceId) => {
    const entry = entries.find((item) => item.instanceId === instanceId);
    const account = accounts.find((item) => item.instanceId === instanceId);
    const note =
      !entry || !entry.enabled || !entry.isAvailable || !choices.includes(entry)
        ? "No matching account available"
        : !hasWeeklyReading(entry.snapshot)
          ? "No weekly usage reading"
          : null;
    return {
      instanceId,
      name: entry?.displayName ?? "Missing account",
      ...(note ? { note } : {}),
      selected: account !== undefined,
      cap: String(account?.capPercent ?? 100),
      hours: String(account?.releaseHours ?? 5),
      families: Object.entries(account?.modelCaps ?? {}).map(([name, cap]) => ({
        id: "saved-" + name,
        name,
        cap: String(cap),
      })),
    };
  });
}

function wholeNumber(value: string, min: number, max: number) {
  return /^\d+$/u.test(value) && Number(value) >= min && Number(value) <= max;
}

export function accountError(draft: AccountDraft): string | null {
  if (!draft.selected) return null;
  if (!wholeNumber(draft.cap, 1, 100) || draft.families.some((f) => !wholeNumber(f.cap, 1, 100))) {
    return "Enter whole percentages from 1 to 100.";
  }
  if (!wholeNumber(draft.hours, 0, 24)) return "Enter a whole number of hours from 0 to 24.";
  const names = draft.families.map((family) => family.name.trim().toLowerCase());
  if (names.includes("")) return "Enter a model family or remove the empty row.";
  if (new Set(names).size !== names.length) return "Use each model family only once.";
  return null;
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
