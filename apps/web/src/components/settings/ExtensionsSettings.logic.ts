import type {
  EnvironmentId,
  ProviderExtensionApp,
  ProviderExtensionMcpServer,
  ProviderExtensionPluginComponent,
  ProviderExtensionPluginComponentKind,
  ProviderExtensionPluginDetail,
  ProviderExtensionProviderInventory,
  ProviderExtensionSkill,
  ProviderExtensionsInventoryResult,
} from "@threadlines/contracts";

import { formatTokenCount } from "../../lib/formatTokenCount";
import type { ThreadSortInput } from "../../lib/threadSort";
import { compareNames } from "../../lib/nameSort";
import { sortScopedProjectsByActivity } from "../Sidebar.logic";

export type ExtensionItemKind = "plugin" | "skill" | "mcp" | "app";

export {
  extensionMcpNeedsAuthStatus,
  extensionMcpOAuthActionIntent,
  extensionMcpOAuthActionLabel,
  type ExtensionMcpAuthStatusInput,
  type ExtensionMcpOAuthActionIntent,
} from "../../mcpAuthStatus";

// ── Skill grouping ───────────────────────────────────────────────────

export type ExtensionSkillGroupKey = "project" | "personal" | "plugin" | "builtin";

/**
 * Where a skill came from, which is what a reader wants to know first: one they wrote for this
 * project, one they wrote for themselves, one a plugin brought, or one the provider ships.
 */
export function extensionSkillGroupKey(skill: {
  readonly scope?: string | undefined;
  readonly bundleId?: string | undefined;
}): ExtensionSkillGroupKey {
  if (skill.bundleId?.trim()) return "plugin";
  const scope = skill.scope?.trim().toLowerCase();
  if (scope === "project") return "project";
  if (scope === "system") return "builtin";
  return "personal";
}

const EXTENSION_SKILL_GROUP_ORDER = [
  "project",
  "personal",
  "plugin",
  "builtin",
] as const satisfies ReadonlyArray<ExtensionSkillGroupKey>;

export const EXTENSION_SKILL_GROUP_LABELS: Record<ExtensionSkillGroupKey, string> = {
  project: "Project skills",
  personal: "Personal skills",
  plugin: "From plugins",
  builtin: "Built in",
};

export interface ExtensionSkillGroup<T> {
  readonly key: ExtensionSkillGroupKey;
  readonly label: string;
  readonly items: ReadonlyArray<T>;
}

/** Groups in a fixed origin order, each sorted by the name shown on the row. Empty groups drop. */
export function groupExtensionSkills<T>(
  items: ReadonlyArray<T>,
  read: (item: T) => {
    readonly scope?: string | undefined;
    readonly bundleId?: string | undefined;
    readonly sortKey: string;
  },
): ReadonlyArray<ExtensionSkillGroup<T>> {
  return EXTENSION_SKILL_GROUP_ORDER.flatMap((key) => {
    const matching = items.filter((item) => extensionSkillGroupKey(read(item)) === key);
    if (matching.length === 0) return [];
    return [
      {
        key,
        label: EXTENSION_SKILL_GROUP_LABELS[key],
        items: matching.toSorted((left, right) =>
          read(left).sortKey.localeCompare(read(right).sortKey),
        ),
      },
    ];
  });
}

export interface ExtensionSkillIdentity {
  readonly providerId: string;
  readonly name: string;
  readonly scope?: string | undefined;
}

/**
 * Codex ships built-in skills under its own `.system` root, and installing the same skill yourself
 * leaves both reported under one name. The user's copy is the one that shadows the built-in and the
 * only one with edit and delete affordances, so the built-in is dropped from the list.
 */
export function dedupeShadowedSkills<T>(
  items: ReadonlyArray<T>,
  read: (item: T) => ExtensionSkillIdentity,
): ReadonlyArray<T> {
  const key = (entry: ExtensionSkillIdentity) =>
    `${entry.providerId}\0${entry.name.trim().toLowerCase()}`;
  const shadowedByUserCopy = new Set(
    items.flatMap((item) => {
      const entry = read(item);
      return entry.scope?.trim().toLowerCase() === "user" ? [key(entry)] : [];
    }),
  );
  return items.filter((item) => {
    const entry = read(item);
    if (entry.scope?.trim().toLowerCase() !== "system") return true;
    return !shadowedByUserCopy.has(key(entry));
  });
}

export interface ExtensionSkillPluginBucket<T> {
  readonly bundleId: string;
  readonly label: string;
  /** Every skill the plugin ships, matching or not. */
  readonly total: number;
  readonly matching: ReadonlyArray<T>;
  /**
   * The query narrowed this plugin to some of its skills, so the matches are the point and the
   * group opens itself. A query that matches the plugin's own name matches all of them, which is
   * not a reason to unfold a hundred rows.
   */
  readonly autoExpand: boolean;
}

/**
 * One bucket per plugin, so a plugin shipping a hundred skills is one row until it is asked for.
 * Buckets with nothing matching drop out entirely.
 */
export function bucketSkillsByPlugin<T>(
  items: ReadonlyArray<T>,
  read: (item: T) => {
    readonly bundleId: string;
    readonly label: string;
    readonly sortKey: string;
    readonly matches: boolean;
  },
): ReadonlyArray<ExtensionSkillPluginBucket<T>> {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const bundleId = read(item).bundleId;
    const existing = buckets.get(bundleId);
    if (existing) existing.push(item);
    else buckets.set(bundleId, [item]);
  }

  return [...buckets.entries()]
    .flatMap(([bundleId, bucketItems]) => {
      const matching = bucketItems
        .filter((item) => read(item).matches)
        .toSorted((left, right) => read(left).sortKey.localeCompare(read(right).sortKey));
      if (matching.length === 0) return [];
      return [
        {
          bundleId,
          label: read(bucketItems[0]!).label,
          total: bucketItems.length,
          matching,
          autoExpand: matching.length < bucketItems.length,
        },
      ];
    })
    .toSorted((left, right) => left.label.localeCompare(right.label));
}

/**
 * Whether the loaded inventory can say anything about the provider currently filtered to. A
 * provider-scoped fetch only returns that provider, so selecting a different chip leaves an
 * inventory that legitimately has no entry for it. Every section would then render its real empty
 * label ("No plugins installed") while the refetch is still running, which reads as a definitive
 * answer rather than a gap. A real error is not this case: the error presentation owns that.
 */
export function isProviderCoverageMissing(input: {
  readonly providerInstanceId: string;
  readonly inventoryProviderInstanceIds: ReadonlyArray<string>;
  readonly hasInventory: boolean;
  readonly hasError: boolean;
}): boolean {
  if (!input.providerInstanceId || !input.hasInventory || input.hasError) return false;
  return !input.inventoryProviderInstanceIds.includes(input.providerInstanceId);
}

/**
 * Folds a reload of some providers into the inventory on screen. A change to one provider reloads
 * just that one, and a reload that skipped the MCP check keeps the connections already shown,
 * since the change could not have touched them.
 */
export function mergeRefreshedProviders(
  current: ProviderExtensionsInventoryResult | null,
  refreshed: ProviderExtensionsInventoryResult,
): ProviderExtensionsInventoryResult {
  if (!current) return refreshed;
  const refreshedById = new Map(
    refreshed.providers.map((provider) => [String(provider.instanceId), provider]),
  );
  const providers = current.providers.map((previous) => {
    const next = refreshedById.get(String(previous.instanceId));
    if (!next) return previous;
    refreshedById.delete(String(previous.instanceId));
    const keepConnections =
      next.mcpServersStatus === "deferred" &&
      previous.mcpServersStatus !== undefined &&
      previous.mcpServersStatus !== "deferred";
    if (!keepConnections) return next;
    const { mcpServersMessage: _message, mcpServersTruncated: _truncated, ...rest } = next;
    return {
      ...rest,
      mcpServers: previous.mcpServers,
      mcpServersStatus: previous.mcpServersStatus,
      ...(previous.mcpServersMessage !== undefined
        ? { mcpServersMessage: previous.mcpServersMessage }
        : {}),
      ...(previous.mcpServersTruncated !== undefined
        ? { mcpServersTruncated: previous.mcpServersTruncated }
        : {}),
    };
  });
  return { ...refreshed, providers: [...providers, ...refreshedById.values()] };
}

export type ExtensionBrowserLoadState = "ready" | "loading" | "error";

export interface ExtensionBrowserStatusLine {
  readonly state: ExtensionBrowserLoadState;
  readonly text: string;
}

/**
 * What the Browse dialog says under its title. A deferred catalog is fetched when the dialog
 * opens, and for apps that takes seconds while the already-connected rows are on screen. Without
 * this the line reads "9 visible from 9 total" the whole time and the dialog looks finished.
 */
export function extensionBrowserStatusLine(input: {
  readonly providerLabel: string;
  readonly sectionTitle: string;
  readonly visibleCount: number;
  readonly totalCount: number;
  readonly isCurated: boolean;
  readonly isLoading: boolean;
  readonly hasError: boolean;
}): ExtensionBrowserStatusLine {
  const subject = input.sectionTitle.toLowerCase();
  if (input.isLoading) {
    return {
      state: "loading",
      text: `${input.providerLabel} - ${input.visibleCount} shown, loading all ${subject}`,
    };
  }
  if (input.hasError) {
    return {
      state: "error",
      text: `${input.providerLabel} - ${input.visibleCount} shown, could not load all ${subject}`,
    };
  }
  return {
    state: "ready",
    text: input.isCurated
      ? `${input.providerLabel} - featured and most installed. Search to reach all ${input.totalCount}.`
      : `${input.providerLabel} - ${input.visibleCount} visible from ${input.totalCount} total`,
  };
}

const EXTENSION_PROVIDER_DRIVER_ORDER: Readonly<Record<string, number>> = {
  codex: 0,
  claudeAgent: 1,
  antigravity: 2,
  grok: 3,
  cursor: 4,
  opencode: 5,
  pi: 6,
  muse: 7,
  fx: 8,
};

export function extensionProviderDriverSortRank(driverKind: string): number {
  return EXTENSION_PROVIDER_DRIVER_ORDER[driverKind] ?? 9;
}

function isLegacyManagedDriver(driver: string): boolean {
  return driver === "codex" || driver === "claudeAgent";
}

export function isExtensionInventoryProviderActive(
  provider: Pick<ProviderExtensionProviderInventory, "status">,
): boolean {
  return provider.status !== "disabled" && provider.status !== "unsupported";
}

export function providerSupportsPlugins(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return provider.capabilities?.plugins ?? isLegacyManagedDriver(String(provider.driver));
}

export function providerSupportsMcpServers(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return provider.capabilities?.mcpServers ?? isLegacyManagedDriver(String(provider.driver));
}

export function providerSupportsApps(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return provider.capabilities?.apps ?? String(provider.driver) === "codex";
}

export function providerSupportsHooks(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return provider.capabilities?.hooks ?? isLegacyManagedDriver(String(provider.driver));
}

export function providerSupportsSkillCreate(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return provider.capabilities?.skillCreate ?? isLegacyManagedDriver(String(provider.driver));
}

export function providerSupportsMcpServerManage(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return provider.capabilities?.mcpServerManage === true;
}

export function providerSupportsPluginMarketplaces(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return (
    provider.capabilities?.pluginMarketplaces ?? isLegacyManagedDriver(String(provider.driver))
  );
}

export function providerSupportsPluginSourceInstall(
  provider: Pick<ProviderExtensionProviderInventory, "driver" | "capabilities">,
): boolean {
  return provider.capabilities?.pluginSourceInstall === true;
}

const EXTENSION_BROWSER_MAX_SINGLETON_GROUP_RATIO = 0.6;

export function formatExtensionGroupLabel(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const spaced = trimmed.replace(/[-_]+/g, " ");
  if (spaced === spaced.toUpperCase()) return spaced;
  return spaced.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

export interface ExtensionPluginGroupLabelInput {
  /** The provider's own category. Present on most catalog plugins for both providers. */
  readonly category?: string | undefined;
  readonly scope?: string | undefined;
  readonly marketplaceName?: string | undefined;
  readonly remoteMarketplaceName?: string | undefined;
  readonly installPolicy?: string | undefined;
  readonly availability?: string | undefined;
  readonly isOfficial: boolean;
  readonly isLocal: boolean;
}

export function deriveExtensionPluginGroupLabel({
  category,
  scope,
  marketplaceName,
  remoteMarketplaceName,
  installPolicy,
  availability,
  isOfficial,
  isLocal,
}: ExtensionPluginGroupLabelInput): string {
  // A real category beats a derived bucket: it is what makes 2,500 catalog entries navigable.
  if (category) return formatExtensionGroupLabel(category);
  if (scope) return formatExtensionGroupLabel(scope);
  if (isOfficial) return "Official catalog";
  if (isLocal) return "Local";
  const catalogName = marketplaceName ?? remoteMarketplaceName;
  if (catalogName) return formatExtensionGroupLabel(catalogName);
  if (installPolicy) return formatExtensionGroupLabel(installPolicy);
  if (availability) return formatExtensionGroupLabel(availability);
  return "Plugins";
}

/** Display order for a plugin's component inventory. Skills first: they are what users look for. */
const PLUGIN_COMPONENT_KIND_ORDER = [
  "skill",
  "agent",
  "mcpServer",
  "hook",
  "rule",
  "app",
  "appTemplate",
  "scheduledTask",
  "lspServer",
] as const satisfies ReadonlyArray<ProviderExtensionPluginComponentKind>;

const PLUGIN_COMPONENT_KIND_LABELS: Record<
  ProviderExtensionPluginComponentKind,
  { readonly one: string; readonly many: string }
> = {
  skill: { one: "Skill", many: "Skills" },
  agent: { one: "Agent", many: "Agents" },
  hook: { one: "Hook", many: "Hooks" },
  mcpServer: { one: "MCP server", many: "MCP servers" },
  rule: { one: "Rule", many: "Rules" },
  app: { one: "App", many: "Apps" },
  appTemplate: { one: "App template", many: "App templates" },
  scheduledTask: { one: "Scheduled task", many: "Scheduled tasks" },
  lspServer: { one: "LSP server", many: "LSP servers" },
};

/**
 * Providers namespace a bundled skill as `<plugin>:<skill>`, which reads as duplication once the
 * row already says which plugin it came from. Same treatment MCP server names get.
 */
export function formatSkillDisplayName(name: string, bundleName: string | undefined): string {
  const trimmed = name.trim();
  const bundle = bundleName?.trim();
  if (!bundle || !trimmed.toLowerCase().startsWith(`${bundle.toLowerCase()}:`)) return trimmed;
  const remainder = trimmed.slice(bundle.length + 1).trim();
  return remainder.length > 0 ? remainder : trimmed;
}

export function pluginComponentKindLabel(
  kind: ProviderExtensionPluginComponentKind,
  count: number,
): string {
  const labels = PLUGIN_COMPONENT_KIND_LABELS[kind];
  return count === 1 ? labels.one : labels.many;
}

export interface PluginComponentGroup {
  readonly kind: ProviderExtensionPluginComponentKind;
  readonly label: string;
  readonly components: ReadonlyArray<ProviderExtensionPluginComponent>;
}

export function groupPluginComponents(
  components: ReadonlyArray<ProviderExtensionPluginComponent>,
): ReadonlyArray<PluginComponentGroup> {
  return PLUGIN_COMPONENT_KIND_ORDER.flatMap((kind) => {
    const matching = components.filter((component) => component.kind === kind);
    if (matching.length === 0) return [];
    return [
      {
        kind,
        label: pluginComponentKindLabel(kind, matching.length),
        components: matching,
      },
    ];
  });
}

/**
 * A provider's plugin list is its entire catalog — Codex reports well over two thousand. Opening
 * Browse onto all of them is unusable, so an unsearched catalog shows a curated slice instead:
 * what you already have, what the provider promotes, then the most installed.
 */
const CURATED_PLUGIN_BROWSE_THRESHOLD = 60;
const CURATED_PLUGIN_BROWSE_LIMIT = 50;

export interface CuratedPluginCandidate {
  /** Which provider published it. The ranking interleaves providers rather than concatenating. */
  readonly providerId: string;
  readonly featured?: boolean | undefined;
  readonly installed?: boolean | undefined;
  readonly installCount?: number | undefined;
}

export function shouldCuratePluginBrowse(totalItems: number, query: string): boolean {
  return query.trim().length === 0 && totalItems > CURATED_PLUGIN_BROWSE_THRESHOLD;
}

/**
 * The providers publish incomparable signals: Codex marks plugins as featured but reports no
 * install counts, Claude reports counts but marks nothing as featured. Ranking them in one pile
 * therefore sorts by provider, not by popularity. Rank within each provider on its own terms, then
 * interleave, so the opening view is genuinely mixed.
 */
export function rankPluginsAcrossProviders<T>(
  items: ReadonlyArray<T>,
  read: (item: T) => CuratedPluginCandidate,
): ReadonlyArray<T> {
  const byProvider = new Map<string, T[]>();
  for (const item of items) {
    const providerId = read(item).providerId;
    const existing = byProvider.get(providerId);
    if (existing) existing.push(item);
    else byProvider.set(providerId, [item]);
  }

  const ranked = [...byProvider.values()].map((group) =>
    group.toSorted((left, right) => {
      const leftRead = read(left);
      const rightRead = read(right);
      const featuredRank = Number(rightRead.featured === true) - Number(leftRead.featured === true);
      if (featuredRank !== 0) return featuredRank;
      return (rightRead.installCount ?? 0) - (leftRead.installCount ?? 0);
    }),
  );

  const interleaved: T[] = [];
  for (let index = 0; ; index += 1) {
    const before = interleaved.length;
    for (const group of ranked) {
      const next = group[index];
      if (next !== undefined) interleaved.push(next);
    }
    if (interleaved.length === before) break;
  }
  return interleaved;
}

export function selectCuratedPlugins<T>(
  items: ReadonlyArray<T>,
  read: (item: T) => CuratedPluginCandidate,
): ReadonlyArray<T> {
  return rankPluginsAcrossProviders(items, read).slice(0, CURATED_PLUGIN_BROWSE_LIMIT);
}

/** Plain-text rendering of a plugin's contents, for surfaces that only have a text output slot. */
export function summarizePluginDetail(detail: ProviderExtensionPluginDetail): string {
  const heading = [detail.displayName ?? detail.name, detail.version].filter(Boolean).join(" ");
  const lines = [heading, ...(detail.description ? [detail.description] : [])];

  for (const group of groupPluginComponents(detail.components)) {
    const names = group.components.map((component) => component.name).join(", ");
    lines.push(`${group.label} (${group.components.length}): ${names}`);
  }

  const alwaysOn = detail.tokenCost?.alwaysOnTokens;
  if (alwaysOn !== undefined) {
    lines.push(`Always-on cost: ~${formatTokenCount(alwaysOn)} tok per session`);
  }

  return lines.join("\n");
}

export type PluginComponentTarget =
  | { readonly kind: "skill"; readonly skill: ProviderExtensionSkill }
  | { readonly kind: "mcp"; readonly server: ProviderExtensionMcpServer }
  | { readonly kind: "app"; readonly app: ProviderExtensionApp };

function lastNameSegment(value: string): string {
  const segments = value.split(":");
  return segments[segments.length - 1]?.trim() ?? value;
}

/**
 * Resolve a plugin component back to the inventory entry it refers to, so the detail dialog can
 * navigate to it. Returns null when the provider does not expose a matching entry.
 */
export function resolvePluginComponentTarget(
  component: ProviderExtensionPluginComponent,
  provider: Pick<ProviderExtensionProviderInventory, "skills" | "mcpServers" | "apps">,
): PluginComponentTarget | null {
  const name = component.name.trim().toLowerCase();
  if (name.length === 0) return null;

  if (component.kind === "skill") {
    const path = component.path?.trim();
    const skill =
      (path ? provider.skills.find((entry) => entry.path === path) : undefined) ??
      provider.skills.find((entry) => entry.name.trim().toLowerCase() === name);
    return skill ? { kind: "skill", skill } : null;
  }

  if (component.kind === "mcpServer") {
    const server =
      provider.mcpServers.find((entry) => entry.name.trim().toLowerCase() === name) ??
      provider.mcpServers.find(
        (entry) => lastNameSegment(entry.name).toLowerCase() === lastNameSegment(name),
      );
    return server ? { kind: "mcp", server } : null;
  }

  if (component.kind === "app") {
    const app = provider.apps.find(
      (entry) => entry.id.trim().toLowerCase() === name || entry.name.trim().toLowerCase() === name,
    );
    return app ? { kind: "app", app } : null;
  }

  return null;
}

export interface ExtensionSkillBundleLabelInput {
  readonly bundleId?: string | undefined;
  readonly bundleName?: string | undefined;
  readonly bundleDisplayName?: string | undefined;
  readonly scope?: string | undefined;
  readonly source?: string | undefined;
}

function marketplaceNameFromBundleId(bundleId: string | undefined): string | undefined {
  const marketplaceName = bundleId?.split("@").slice(1).join("@").trim();
  return marketplaceName && marketplaceName.length > 0 ? marketplaceName : undefined;
}

export function deriveExtensionSkillBundleLabel({
  bundleId,
  bundleName,
  bundleDisplayName,
  scope,
  source,
}: ExtensionSkillBundleLabelInput): string {
  const bundleTitle =
    bundleDisplayName?.trim() || bundleName?.trim() || bundleId?.split("@")[0]?.trim();
  if (bundleTitle) {
    const marketplaceName = marketplaceNameFromBundleId(bundleId);
    return marketplaceName
      ? `${formatExtensionGroupLabel(bundleTitle)} (${marketplaceName})`
      : formatExtensionGroupLabel(bundleTitle);
  }
  if (scope) return formatExtensionGroupLabel(scope);
  if (source) return formatExtensionGroupLabel(source);
  return "Skills";
}

export function deriveExtensionSkillBundleKey({
  bundleId,
  bundleName,
  scope,
  source,
}: ExtensionSkillBundleLabelInput): string {
  if (bundleId?.trim()) return `bundle:${bundleId.trim().toLowerCase()}`;
  if (bundleName?.trim()) return `bundle-name:${bundleName.trim().toLowerCase()}`;
  if (scope?.trim()) return `scope:${scope.trim().toLowerCase()}`;
  if (source?.trim()) return `source:${source.trim().toLowerCase()}`;
  return "skills";
}

export function shouldRenderExtensionBrowserGroups(
  groups: ReadonlyArray<{ readonly items: ReadonlyArray<unknown> }>,
  sort: string,
): boolean {
  // A ranked list is the point of this one; slicing it into groups would destroy the ranking.
  if (sort === "recommended" || groups.length <= 1) return false;
  const singletonGroupCount = groups.filter((group) => group.items.length === 1).length;
  const singletonGroupRatio = singletonGroupCount / groups.length;
  return (
    groups.some((group) => group.items.length > 1) &&
    singletonGroupRatio <= EXTENSION_BROWSER_MAX_SINGLETON_GROUP_RATIO
  );
}

export interface ExtensionProviderThreadProject {
  readonly environmentId: string;
  readonly id: string;
  readonly cwd: string;
}

export interface ExtensionProviderThreadCandidate {
  readonly key: string;
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
  readonly provider: string;
  readonly providerInstanceId?: string | undefined;
  readonly providerThreadId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly sessionUpdatedAt?: string | undefined;
  /** Server-held "last seen"; part of how recently the user touched a thread. */
  readonly lastSeenAt?: string | null | undefined;
}

export interface ExtensionInventoryCacheKeyInput {
  readonly environmentId: string;
  /** `null` for a machine-wide scope, which asks the server for the user-level view. */
  readonly cwd: string | null;
  readonly providerInstanceId: string;
  readonly providerThreadId?: string | undefined;
}

export interface ExtensionInventoryMemoryCacheEntry<T> {
  readonly value: T;
  readonly cachedAtMs: number;
  readonly loadDurationMs: number | null;
}

export interface ExtensionInventoryMemoryCacheOptions {
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly nowMs?: () => number;
}

/**
 * Two machines can root a project at the same path, so the environment is part of
 * the identity of a cached inventory. An empty cwd is a machine-wide scope rather
 * than a missing selection, so only the environment and provider are required.
 */
export function makeExtensionInventoryCacheKey({
  environmentId,
  cwd,
  providerInstanceId,
  providerThreadId,
}: ExtensionInventoryCacheKeyInput): string | null {
  const environmentKey = environmentId.trim();
  const providerKey = providerInstanceId.trim();
  if (!environmentKey || !providerKey) return null;

  return JSON.stringify([
    environmentKey,
    normalizedCwdKey(cwd ?? ""),
    providerKey,
    providerThreadId?.trim() ?? "",
  ]);
}

export function createExtensionInventoryMemoryCache<T>({
  maxEntries,
  ttlMs,
  nowMs = () => Date.now(),
}: ExtensionInventoryMemoryCacheOptions) {
  const entries = new Map<string, ExtensionInventoryMemoryCacheEntry<T>>();
  const isFresh = (entry: ExtensionInventoryMemoryCacheEntry<T>) =>
    nowMs() - entry.cachedAtMs <= ttlMs;

  const peek = (key: string): ExtensionInventoryMemoryCacheEntry<T> | null => {
    const entry = entries.get(key);
    return entry && isFresh(entry) ? entry : null;
  };

  const get = (key: string): ExtensionInventoryMemoryCacheEntry<T> | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    if (!isFresh(entry)) {
      entries.delete(key);
      return null;
    }

    entries.delete(key);
    entries.set(key, entry);
    return entry;
  };

  const set = (
    key: string,
    value: T,
    loadDurationMs: number | null,
  ): ExtensionInventoryMemoryCacheEntry<T> => {
    const entry = {
      value,
      cachedAtMs: nowMs(),
      loadDurationMs,
    };
    entries.delete(key);
    entries.set(key, entry);

    while (entries.size > Math.max(0, maxEntries)) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }

    return entry;
  };

  return {
    get,
    peek,
    set,
    delete: (key: string) => entries.delete(key),
    clear: () => entries.clear(),
    size: () => entries.size,
  };
}

export function extensionTextMatchesFilter(
  values: ReadonlyArray<string | null | undefined>,
  filterText: string,
): boolean {
  const normalizedFilter = filterText.trim().toLowerCase();
  if (normalizedFilter.length === 0) return true;

  return values.some((value) => value?.toLowerCase().includes(normalizedFilter) ?? false);
}

export function isLikelyLocalPath(value: string | null | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  return /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(trimmed);
}

export type ExtensionJsonSchemaFieldType = "string" | "number" | "boolean" | "json";

export interface ExtensionJsonSchemaFormField {
  readonly name: string;
  readonly type: ExtensionJsonSchemaFieldType;
  readonly required: boolean;
  readonly description?: string | undefined;
  readonly defaultValue?: unknown;
  readonly enumValues?: ReadonlyArray<string> | undefined;
}

const MAX_SCHEMA_FORM_FIELDS = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaType(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.find((entry): entry is string => typeof entry === "string" && entry !== "null");
  }
  return undefined;
}

function formFieldType(propertySchema: Record<string, unknown>): ExtensionJsonSchemaFieldType {
  const type = schemaType(propertySchema.type);
  if (type === "integer" || type === "number") return "number";
  if (type === "boolean") return "boolean";
  if (type === "string") return "string";
  return "json";
}

function enumValues(propertySchema: Record<string, unknown>): ReadonlyArray<string> | undefined {
  if (!Array.isArray(propertySchema.enum)) return undefined;
  const values = propertySchema.enum.flatMap((value) =>
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? [String(value)]
      : [],
  );
  return values.length > 0 ? values : undefined;
}

export function deriveExtensionJsonSchemaFormFields(
  schema: unknown,
): ReadonlyArray<ExtensionJsonSchemaFormField> | null {
  if (!isRecord(schema)) return null;
  const properties = isRecord(schema.properties) ? schema.properties : null;
  if (!properties) return null;

  const propertyEntries = Object.entries(properties).filter(
    (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
  );
  if (propertyEntries.length === 0 || propertyEntries.length > MAX_SCHEMA_FORM_FIELDS) {
    return null;
  }

  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((value): value is string => typeof value === "string")
      : [],
  );

  return propertyEntries.map(([name, propertySchema]) => ({
    name,
    type: formFieldType(propertySchema),
    required: required.has(name),
    description:
      typeof propertySchema.description === "string" ? propertySchema.description : undefined,
    defaultValue:
      Object.hasOwn(propertySchema, "default") && propertySchema.default !== undefined
        ? propertySchema.default
        : undefined,
    enumValues: enumValues(propertySchema),
  }));
}

export function makeExtensionJsonSchemaFormDefaults(
  fields: ReadonlyArray<ExtensionJsonSchemaFormField>,
): Record<string, string | boolean> {
  return Object.fromEntries(
    fields.map((field) => {
      if (field.type === "boolean") {
        return [field.name, field.defaultValue === true] as const;
      }
      if (field.defaultValue === undefined) return [field.name, ""] as const;
      if (field.type === "json")
        return [field.name, JSON.stringify(field.defaultValue, null, 2)] as const;
      return [field.name, String(field.defaultValue)] as const;
    }),
  );
}

export function buildExtensionJsonSchemaFormArguments(
  fields: ReadonlyArray<ExtensionJsonSchemaFormField>,
  values: Readonly<Record<string, string | boolean>>,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};

  for (const field of fields) {
    const value = values[field.name];
    if (field.type === "boolean") {
      output[field.name] = value === true;
      continue;
    }

    const text = typeof value === "string" ? value.trim() : "";
    if (text.length === 0 && !field.required) continue;
    if (field.type === "number") {
      const numberValue = Number(text);
      if (!Number.isFinite(numberValue)) {
        throw new Error(`${field.name} must be a number.`);
      }
      output[field.name] = numberValue;
      continue;
    }
    if (field.type === "json") {
      output[field.name] = text.length > 0 ? JSON.parse(text) : null;
      continue;
    }
    output[field.name] = text;
  }

  return output;
}

function normalizedCwdKey(value: string): string {
  return value.trim().replaceAll("\\", "/").toLowerCase();
}

function scopedLocalKey(environmentId: string, localId: string): string {
  return `${environmentId}:${localId}`;
}

function parsedTime(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

// ── Plugin scope ─────────────────────────────────────────────────────
//
// A plugin inventory is read by one machine, so a scope names both the machine
// and, optionally, a project on it. Omitting the project asks that machine for
// its user-level inventory. Two machines can root a project at the same path,
// so a cwd alone never identifies a scope.

export interface ExtensionScopeSelection {
  readonly environmentId: EnvironmentId;
  /** `null` selects the machine itself: every project, user-level installs. */
  readonly cwd: string | null;
}

export interface ExtensionScopeProjectInput {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly name: string;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface ExtensionScopeMachineInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
}

export interface ExtensionScopeProjectEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly label: string;
}

export interface ExtensionScopeGroup {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  /** Key of this machine's own entry, the one that carries no project. */
  readonly machineKey: string;
  /** Agent Instructions opens on this project regardless of the menu order. */
  readonly mostRecentProject: ExtensionScopeProjectEntry | null;
  readonly projects: ReadonlyArray<ExtensionScopeProjectEntry>;
}

export function extensionScopeKey(scope: ExtensionScopeSelection): string {
  return JSON.stringify([
    scope.environmentId,
    scope.cwd === null ? null : normalizedCwdKey(scope.cwd),
  ]);
}

/**
 * One group per machine, each holding that machine's projects by name.
 * Machines with no projects still get a group: their user-level inventory is
 * exactly what the machine entry is for.
 */
export function deriveExtensionScopeGroups(
  projects: ReadonlyArray<ExtensionScopeProjectInput>,
  threads: ReadonlyArray<
    ThreadSortInput & {
      readonly environmentId: string;
      readonly projectId: string;
      readonly archivedAt: string | null;
    }
  >,
  machines: ReadonlyArray<ExtensionScopeMachineInput>,
): ReadonlyArray<ExtensionScopeGroup> {
  const projectsByEnvironment = new Map<EnvironmentId, ExtensionScopeProjectEntry[]>();
  const seenCwdsByEnvironment = new Map<EnvironmentId, Set<string>>();

  // Keep the most recently active entry for each folder before sorting the menu.
  for (const project of sortScopedProjectsByActivity(projects, threads, "updated_at")) {
    const cwd = project.cwd.trim();
    if (!cwd) continue;

    const seenCwds = seenCwdsByEnvironment.get(project.environmentId) ?? new Set<string>();
    seenCwdsByEnvironment.set(project.environmentId, seenCwds);
    const cwdKey = normalizedCwdKey(cwd);
    if (seenCwds.has(cwdKey)) continue;
    seenCwds.add(cwdKey);

    const entry: ExtensionScopeProjectEntry = {
      key: extensionScopeKey({ environmentId: project.environmentId, cwd }),
      environmentId: project.environmentId,
      cwd,
      label: project.name,
    };
    const entries = projectsByEnvironment.get(project.environmentId) ?? [];
    projectsByEnvironment.set(project.environmentId, entries);
    entries.push(entry);
  }

  // Projects can be streamed in before their machine lands in the registry.
  // Naming the group after the environment keeps them pickable meanwhile.
  const knownEnvironmentIds = new Set(machines.map((machine) => machine.environmentId));
  const unregisteredMachines = [...projectsByEnvironment.keys()]
    .filter((environmentId) => !knownEnvironmentIds.has(environmentId))
    .toSorted((left, right) => left.localeCompare(right))
    .map((environmentId) => ({ environmentId, label: environmentId, isPrimary: false }));

  return [...machines, ...unregisteredMachines].map((machine) => {
    const entries = projectsByEnvironment.get(machine.environmentId) ?? [];
    return {
      environmentId: machine.environmentId,
      label: machine.label,
      isPrimary: machine.isPrimary,
      machineKey: extensionScopeKey({ environmentId: machine.environmentId, cwd: null }),
      mostRecentProject: entries[0] ?? null,
      projects: entries.toSorted(
        (left, right) => compareNames(left.label, right.label) || left.key.localeCompare(right.key),
      ),
    };
  });
}

/**
 * The scope actually in force. A remembered pick survives only while it still
 * names something: a machine that dropped off, or a project that was removed,
 * falls back rather than pinning the panel to a scope nothing can answer. With
 * nothing remembered, the panel opens on this device's machine-wide view rather
 * than singling out any one project.
 */
export function resolveExtensionScope(
  groups: ReadonlyArray<ExtensionScopeGroup>,
  remembered: ExtensionScopeSelection | null,
): ExtensionScopeSelection | null {
  if (remembered) {
    const group = groups.find((entry) => entry.environmentId === remembered.environmentId);
    if (group) {
      if (remembered.cwd === null) return { environmentId: group.environmentId, cwd: null };
      const rememberedKey = extensionScopeKey(remembered);
      const project = group.projects.find((entry) => entry.key === rememberedKey);
      if (project) return { environmentId: project.environmentId, cwd: project.cwd };
    }
  }

  const primaryGroup = groups.find((group) => group.isPrimary) ?? groups[0];
  return primaryGroup ? { environmentId: primaryGroup.environmentId, cwd: null } : null;
}

export function deriveDetectedProviderThreadId({
  cwd,
  providerDriver,
  providerInstanceId,
  projects,
  threads,
}: {
  readonly cwd: string;
  readonly providerDriver: string;
  readonly providerInstanceId: string;
  readonly projects: ReadonlyArray<ExtensionProviderThreadProject>;
  readonly threads: ReadonlyArray<ExtensionProviderThreadCandidate>;
}): string {
  const cwdKey = normalizedCwdKey(cwd);
  const selectedProviderDriver = providerDriver.trim();
  const selectedProviderInstanceId = providerInstanceId.trim();
  if (!cwdKey || !selectedProviderDriver || !selectedProviderInstanceId) return "";

  const projectRefs = new Set(
    projects
      .filter((project) => normalizedCwdKey(project.cwd) === cwdKey)
      .map((project) => scopedLocalKey(project.environmentId, project.id)),
  );
  if (projectRefs.size === 0) return "";

  let best: {
    readonly providerThreadId: string;
    readonly instanceRank: number;
    readonly timestamp: number;
  } | null = null;

  for (const thread of threads) {
    if (!projectRefs.has(scopedLocalKey(thread.environmentId, thread.projectId))) continue;
    if (thread.provider !== selectedProviderDriver) continue;

    const providerThreadId = thread.providerThreadId?.trim();
    if (!providerThreadId) continue;

    const candidateInstanceId = thread.providerInstanceId?.trim();
    if (candidateInstanceId && candidateInstanceId !== selectedProviderInstanceId) continue;

    const instanceRank = candidateInstanceId === selectedProviderInstanceId ? 1 : 0;
    const timestamp = Math.max(
      parsedTime(thread.lastSeenAt ?? undefined),
      parsedTime(thread.sessionUpdatedAt),
      parsedTime(thread.updatedAt),
      parsedTime(thread.createdAt),
    );

    if (
      !best ||
      instanceRank > best.instanceRank ||
      (instanceRank === best.instanceRank && timestamp > best.timestamp)
    ) {
      best = { providerThreadId, instanceRank, timestamp };
    }
  }

  return best?.providerThreadId ?? "";
}
