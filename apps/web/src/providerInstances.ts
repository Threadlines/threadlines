/**
 * Instance-aware view over the wire `ServerProvider[]`.
 *
 * The wire carries one `ServerProvider` per *configured instance* — the
 * default built-in codex instance, a user-authored `codex_personal`, an
 * unavailable shadow for a fork driver, etc. Legacy UI code collapsed these
 * into a single bucket per built-in driver via `.find((p) => p.driver === kind)`,
 * which silently dropped every custom instance after the first. This module
 * replaces that pattern with `ProviderInstanceEntry[]`, keyed on
 * `ProviderInstanceId`, so the model picker, settings list, and composer
 * can treat built-in and custom instances uniformly.
 *
 * @module providerInstances
 */
import {
  ACP_REGISTRY_DRIVER_KIND,
  defaultInstanceIdForDriver,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderState,
} from "@threadlines/contracts";

import { formatProviderDriverKindLabel } from "./providerModels";

/**
 * Drivers the client renders in pickers and settings rows: the client
 * definitions in `components/settings/providerDriverMeta.ts`
 * (`DRIVER_OPTIONS`), then community agents, which have no tile of their own
 * (they are added from the community list). A test keeps the lists in sync.
 */
export const MAINTAINED_PROVIDER_DRIVER_KINDS = [
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("fx"),
  ProviderDriverKind.make("cursor"),
  ProviderDriverKind.make("opencode"),
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("muse"),
  ProviderDriverKind.make("pi"),
  ACP_REGISTRY_DRIVER_KIND,
] as const;

const MAINTAINED_PROVIDER_DRIVER_KIND_SET = new Set<string>(
  MAINTAINED_PROVIDER_DRIVER_KINDS.map(String),
);

export function isMaintainedProviderDriverKind(driverKind: ProviderDriverKind): boolean {
  return MAINTAINED_PROVIDER_DRIVER_KIND_SET.has(String(driverKind));
}

/**
 * UI-facing projection of one configured provider instance. Carries the
 * snapshot verbatim for callers that need server-side fields we don't
 * hoist here, plus the precomputed `instanceId` / `driverKind` /
 * `displayName` used by every picker and settings view.
 */
export interface ProviderInstanceEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly continuationGroupKey?: string | undefined;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerProviderState;
  /**
   * True when this entry is the default instance for its driver kind —
   * i.e. its instance id equals `defaultInstanceIdForDriver(driverKind)`.
   * The settings panel and picker sort defaults before customs.
   */
  readonly isDefault: boolean;
  /** True when `availability === "unavailable"` is absent or "available". */
  readonly isAvailable: boolean;
  readonly snapshot: ServerProvider;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/**
 * Turn an instance id slug into a human-readable label. Splits on `_` / `-`
 * and camelCase boundaries and title-cases each token, so `codex_personal`
 * becomes "Codex Personal" and `myCustomInstance` becomes "My Custom
 * Instance".
 *
 * This is a fallback used only when the wire snapshot's `displayName`
 * doesn't disambiguate a non-default instance from the default one of the
 * same driver (today every built-in driver hard-codes a single presentation
 * label per kind, so two instances of the same kind arrive with identical
 * display names). When a server/driver later plumbs the user's configured
 * `ProviderInstanceConfig.displayName` through to the snapshot, that value
 * will take precedence over this fallback.
 */
function humanizeInstanceId(instanceId: ProviderInstanceId): string {
  return instanceId
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(" ")
    .filter((token) => token.length > 0)
    .map((token) => token.charAt(0).toUpperCase() + token.slice(1))
    .join(" ");
}

function driverKindLabel(driverKind: ProviderDriverKind): string {
  return PROVIDER_DISPLAY_NAMES[driverKind] ?? formatProviderDriverKindLabel(driverKind);
}

/**
 * The name an instance goes by everywhere: the agent's name for its own row,
 * and "Claude · Work" for an extra account, unless the user's name already
 * says which agent it is ("Codex Personal").
 */
export function formatProviderInstanceName(input: {
  readonly agentName: string;
  readonly displayName: string | undefined;
  readonly isDefault: boolean;
  /**
   * The instance is an agent of its own rather than an account of
   * `agentName` (a community agent): its name stands alone.
   */
  readonly ownsName?: boolean | undefined;
}): string {
  const name = input.displayName?.trim();
  if (!name) return input.agentName;
  if (
    input.isDefault ||
    input.ownsName === true ||
    name.toLowerCase().includes(input.agentName.toLowerCase())
  ) {
    return name;
  }
  return `${input.agentName} · ${name}`;
}

/** The preset colors for an instance's badge, in the order they are offered. */
export const PROVIDER_ACCENT_SWATCHES = [
  "#00347D",
  "#16a34a",
  "#ea580c",
  "#dc2626",
  "#7c3aed",
] as const;

export function normalizeProviderAccentColor(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}

/**
 * Resolve an entry's displayName with a tiered priority:
 *
 *   1. A snapshot `displayName` that differs from the driver-kind label —
 *      the server has explicitly named this instance, trust it.
 *   2. For non-default instances, a humanized `instanceId` — the server
 *      fell back to the driver-level presentation constant (which is the
 *      same for every instance of that kind), so we differentiate at the
 *      UI layer by slug. This is what keeps "Codex" + "Codex Personal"
 *      distinguishable in tooltips and list labels today.
 *   3. The snapshot's `displayName` (if any) — default instance, trust
 *      whatever label the driver stamped.
 *   4. `driverKindLabel(driverKind)` — nothing else on hand, so use the
 *      canonical brand label from contracts (falling back to a generic
 *      title-case of the kind slug).
 */
export function resolveInstanceDisplayName(
  name: string | undefined,
  instanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  isDefault: boolean,
): string {
  const trimmedName = name?.trim();
  const kindLabel = driverKindLabel(driverKind);
  if (trimmedName && trimmedName !== kindLabel) {
    return formatProviderInstanceName({
      agentName: kindLabel,
      displayName: trimmedName,
      isDefault,
      ownsName: driverKind === ACP_REGISTRY_DRIVER_KIND,
    });
  }
  if (!isDefault) {
    const humanized = humanizeInstanceId(instanceId);
    if (humanized.length > 0) return humanized;
  }
  return trimmedName || kindLabel;
}

/**
 * Project the wire `ServerProvider[]` into instance entries, one per
 * configured instance. Preserves the server's ordering (which sources
 * from `deriveProviderInstanceConfigMap` — explicit `providerInstances.*`
 * first, synthesized defaults after) so callers that want "default first"
 * should sort with `sortProviderInstanceEntries` below.
 */
export function deriveProviderInstanceEntries(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ProviderInstanceEntry> {
  return providers.map(deriveProviderInstanceEntry);
}

function deriveProviderInstanceEntry(snapshot: ServerProvider): ProviderInstanceEntry {
  const instanceId = snapshot.instanceId;
  const driverKind = snapshot.driver;
  const defaultId = defaultInstanceIdForDriver(driverKind);
  const isDefault = instanceId === defaultId;
  const displayName = resolveInstanceDisplayName(
    snapshot.displayName,
    instanceId,
    driverKind,
    isDefault,
  );
  return {
    instanceId,
    driverKind,
    displayName,
    accentColor: normalizeProviderAccentColor(snapshot.accentColor),
    continuationGroupKey: snapshot.continuation?.groupKey,
    enabled: snapshot.enabled,
    installed: snapshot.installed,
    status: snapshot.status,
    isDefault,
    isAvailable: snapshot.availability !== "unavailable",
    snapshot,
    models: snapshot.models,
  };
}

/**
 * Sort instance entries so the default instance of each driver kind appears
 * before any custom instances of the same kind. Within a kind, custom
 * instances keep their settings-author order (which is how the server
 * emits them). Stable across kinds: entries retain the server's
 * cross-driver ordering.
 */
export function sortProviderInstanceEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<ProviderInstanceEntry> {
  // Group by driver kind preserving first-appearance order, then emit
  // default-first within each kind. Using a Map keeps the "first-seen"
  // semantics for kinds whose default instance is absent (unusual but
  // possible during the migration).
  const byKind = new Map<ProviderDriverKind, ProviderInstanceEntry[]>();
  for (const entry of entries) {
    const bucket = byKind.get(entry.driverKind);
    if (bucket) {
      bucket.push(entry);
    } else {
      byKind.set(entry.driverKind, [entry]);
    }
  }
  const sorted: ProviderInstanceEntry[] = [];
  for (const bucket of byKind.values()) {
    const defaults = bucket.filter((entry) => entry.isDefault);
    const customs = bucket.filter((entry) => !entry.isDefault);
    sorted.push(...defaults, ...customs);
  }
  return sorted;
}

export function filterMaintainedProviderInstanceEntries(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<ProviderInstanceEntry> {
  return entries.filter((entry) => isMaintainedProviderDriverKind(entry.driverKind));
}

/**
 * The list every user-facing surface shows: maintained drivers only, in
 * default-first picker order. Composer, chat view, and the setup screen all
 * need the same projection, and disagreeing on it would mean one surface
 * offering an instance another refuses to run.
 */
export function deriveDisplayProviderInstanceEntries(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ProviderInstanceEntry> {
  return filterMaintainedProviderInstanceEntries(
    sortProviderInstanceEntries(deriveProviderInstanceEntries(providers)),
  );
}

/**
 * Look up a single instance entry by exact `instanceId`. Missing snapshots
 * are not inferred from driver kind in UI routing code.
 */
export function getProviderInstanceEntry(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): ProviderInstanceEntry | undefined {
  const snapshot = providers.find((candidate) => candidate.instanceId === instanceId);
  return snapshot && deriveProviderInstanceEntry(snapshot);
}

/**
 * Model list for a specific instance. Returns `[]` when the instance isn't
 * present so callers don't have to thread optionality through render code.
 */
export function getProviderInstanceModels(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
): ReadonlyArray<ServerProviderModel> {
  return getProviderInstanceEntry(providers, instanceId)?.models ?? [];
}

/**
 * Resolve the routing key for a selection that may reference an instance
 * id that no longer exists (e.g. a persisted thread selection after the
 * user deleted the custom instance). Returns the first enabled instance
 * as a fallback so downstream code can still send a turn.
 */
export function resolveSelectableProviderInstance(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId | undefined,
): ProviderInstanceId | undefined {
  if (instanceId === undefined) {
    return deriveProviderInstanceEntries(providers).find(
      (entry) => entry.enabled && entry.isAvailable,
    )?.instanceId;
  }
  const entries = deriveProviderInstanceEntries(providers);
  const requested = entries.find((entry) => entry.instanceId === instanceId);
  if (requested && requested.enabled && requested.isAvailable) {
    return instanceId;
  }
  return entries.find((entry) => entry.enabled && entry.isAvailable)?.instanceId;
}

/**
 * The instance a composer targets, and the agent behind it. The candidates
 * (the user's unsaved pick, the session's instance, the thread's saved one)
 * are tried in order; one that is turned off or gone gives way to an
 * enabled instance, of the same agent when there is one. The agent always
 * follows the instance chosen, so every agent-specific control agrees with
 * the model the composer shows and sends.
 */
export function resolveComposerProviderSelection(input: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly candidates: ReadonlyArray<ProviderInstanceId | string | null | undefined>;
  /** A thread bound to one agent: other agents' instances are passed over. */
  readonly lockedProvider: ProviderDriverKind | null;
  /** The agent when no instance is known yet (providers still loading). */
  readonly fallbackDriverKind: ProviderDriverKind;
}): { readonly instanceId: ProviderInstanceId; readonly driverKind: ProviderDriverKind } {
  const { entries, lockedProvider } = input;
  for (const candidate of input.candidates) {
    if (!candidate) continue;
    const match = entries.find((entry) => entry.instanceId === candidate && entry.enabled);
    if (!match || (lockedProvider && match.driverKind !== lockedProvider)) continue;
    return { instanceId: match.instanceId, driverKind: match.driverKind };
  }
  // The agent the thread asked for, even when its instance is off: another
  // instance of it is the closest stand-in.
  let requestedKind = lockedProvider;
  for (const candidate of input.candidates) {
    if (requestedKind || !candidate) continue;
    requestedKind = entries.find((entry) => entry.instanceId === candidate)?.driverKind ?? null;
  }
  const kind = requestedKind ?? input.fallbackDriverKind;
  const fallback =
    entries.find((entry) => entry.enabled && entry.driverKind === kind) ??
    entries.find((entry) => entry.enabled) ??
    entries[0];
  if (fallback) return { instanceId: fallback.instanceId, driverKind: fallback.driverKind };
  const firstCandidate = input.candidates.find((candidate) => Boolean(candidate));
  return { instanceId: ProviderInstanceId.make(firstCandidate ?? kind), driverKind: kind };
}

/**
 * The agent alone, for an account that is on another computer: ids are per
 * computer, so the entry found here is some other account of the same agent.
 */
export function entryWithoutAccount(entry: ProviderInstanceEntry): ProviderInstanceEntry {
  return {
    ...entry,
    displayName: driverKindLabel(entry.driverKind),
    accentColor: undefined,
    isDefault: true,
  };
}

/** What an icon has to know about an account to mark it (`providerAccountMark`). */
export type ProviderAccountIdentity = Pick<
  ProviderInstanceEntry,
  "driverKind" | "displayName" | "accentColor" | "isDefault"
>;

/** The small letter badge on an account's icon. */
export interface ProviderAccountMark {
  readonly letters: string;
  /** The color the user picked; without one the badge is grey. */
  readonly color: string | undefined;
}

/**
 * The mark that tells an account from the others of its agent, or null where
 * the agent's logo is enough. It depends on the account alone, never on the
 * screen, so an account looks the same everywhere: only `ProviderInstanceIcon`
 * should ask.
 */
export function providerAccountMark(account: ProviderAccountIdentity): ProviderAccountMark | null {
  // An extra account always has the agent's own row to be told from. A
  // community agent isn't an account of another agent: its logo is its own.
  const isExtraAccount = !account.isDefault && account.driverKind !== ACP_REGISTRY_DRIVER_KIND;
  // A picked color asks for the mark on any account, the agent's own included.
  if (!account.accentColor && !isExtraAccount) return null;
  return { letters: accountMarkLetters(account.displayName), color: account.accentColor };
}

/**
 * An account is named "Claude · Work" and its logo already says Claude, so
 * the mark spells the account: "W" ("Side Project" gives "SP").
 */
function accountMarkLetters(displayName: string): string {
  const separator = displayName.lastIndexOf(" · ");
  const name = separator === -1 ? displayName : displayName.slice(separator + 3);
  return (
    name
      .replace(/[_-]+/g, " ")
      .split(/\s+/u)
      // Its first letter or digit, past an emoji or a bracket before it.
      .flatMap((word) => word.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? [])
      .slice(0, 2)
      .join("")
  );
}
