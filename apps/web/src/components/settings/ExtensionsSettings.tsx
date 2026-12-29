import {
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  DatabaseIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderIcon,
  HistoryIcon,
  KeyRoundIcon,
  LoaderIcon,
  MonitorIcon,
  PackageMinusIcon,
  PackagePlusIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  PowerIcon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  TerminalIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { formatTokenCount } from "../../lib/formatTokenCount";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import type {
  EnvironmentApi,
  EnvironmentId,
  ProviderExtensionApp,
  ProviderExtensionCustomizationBudget,
  ProviderExtensionHook,
  ProviderExtensionMcpServer,
  ProviderExtensionMcpTool,
  ProviderExtensionOverrideMode,
  ProviderExtensionPlugin,
  ProviderExtensionPluginComponent,
  ProviderExtensionPluginDetail,
  ProviderExtensionProviderInventory,
  ProviderExtensionsInventoryResult,
  ProviderExtensionSkill,
} from "@threadlines/contracts";
import { ProviderDriverKind, type ProviderInstanceId } from "@threadlines/contracts";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { openInPreferredEditor } from "../../editorPreferences";
import { ProviderGlyph, ProviderInstanceIconById } from "../chat/ProviderInstanceIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveEnvironmentHttpUrl } from "../../environments/runtime";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { usePlaceScopeArrival } from "../../hooks/usePlaceArrival";
import { useScopeMachines } from "./useScopeMachines";
import { readEnvironmentApi, useEnvironmentApiAvailable } from "../../environmentApi";
import { ensureLocalApi } from "../../localApi";
import {
  buildExtensionJsonSchemaFormArguments,
  createExtensionInventoryMemoryCache,
  deriveExtensionPluginGroupLabel,
  deriveDetectedProviderThreadId,
  deriveExtensionJsonSchemaFormFields,
  deriveExtensionScopeGroups,
  deriveExtensionSkillBundleKey,
  deriveExtensionSkillBundleLabel,
  extensionMcpNeedsAuthStatus,
  extensionMcpOAuthActionIntent,
  extensionMcpOAuthActionLabel,
  extensionScopeKey,
  extensionTextMatchesFilter,
  extensionProviderDriverSortRank,
  formatSkillDisplayName,
  groupExtensionSkills,
  bucketSkillsByPlugin,
  extensionBrowserStatusLine,
  dedupeShadowedSkills,
  EXTENSION_SKILL_GROUP_LABELS,
  type ExtensionSkillPluginBucket,
  rankPluginsAcrossProviders,
  resolveExtensionScope,
  selectCuratedPlugins,
  shouldCuratePluginBrowse,
  groupPluginComponents,
  isExtensionInventoryProviderActive,
  isLikelyLocalPath,
  isProviderCoverageMissing,
  mergeRefreshedProviders,
  makeExtensionInventoryCacheKey,
  providerSupportsApps,
  providerSupportsMcpServerManage,
  providerSupportsMcpServers,
  providerSupportsPluginMarketplaces,
  providerSupportsPlugins,
  providerSupportsPluginSourceInstall,
  providerSupportsSkillCreate,
  type ExtensionScopeGroup,
  type ExtensionScopeSelection,
  type PluginComponentTarget,
  resolvePluginComponentTarget,
  summarizePluginDetail,
  makeExtensionJsonSchemaFormDefaults,
  shouldRenderExtensionBrowserGroups,
  type ExtensionItemKind,
} from "./ExtensionsSettings.logic";
import {
  parseExtensionsSettingsTab,
  resolveExtensionsSettingsTab,
  type ExtensionsSettingsTab,
} from "./extensionsSettingsTabs";
import {
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { useServerConfig, useServerProviders } from "../../rpc/serverState";
import {
  selectSidebarThreadsAcrossEnvironments,
  selectThreadsAcrossEnvironments,
  selectWorkspaceProjectsAcrossEnvironments,
  useStore,
} from "../../store";
import { providerMcpLoginCommand, type ExtensionMcpLoginProvider } from "../../mcpAuthStatus";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CopyIconButton } from "../CopyButton";
import { PageTabButton } from "../ui/page-tabs";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import {
  Menu,
  MENU_PICK_ITEM_CLASS_NAME,
  MENU_PICK_ITEM_SELECTED_CLASS_NAME,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import {
  DropdownChevron,
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { failureNotice, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { InstallPluginSourceDialog, McpServerDialog } from "./ExtensionsMcpDialogs";
import {
  SETTINGS_GROUP_ROW_CLASS,
  SettingsGroup,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { cn } from "../../lib/utils";

const EXTENSION_SECTION_PREVIEW_LIMIT = 10;
const EXTENSION_BROWSER_PAGE_SIZE = 80;
const EXTENSION_INVENTORY_CACHE_MAX_ENTRIES = 5;
// Every visit reloads, so an old list is only on screen until the new one lands. That beats the
// loading placeholders, which is what a short expiry brought back after ten minutes.
const EXTENSION_INVENTORY_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
// Coming straight back to the same view (a tab switch, a provider chip clicked twice) reuses a
// load from seconds ago instead of starting every provider process again.
const EXTENSION_INVENTORY_REUSE_MS = 15_000;
const EXTENSIONS_CODEX_DRIVER = ProviderDriverKind.make("codex");
const EXTENSIONS_CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const EXTENSIONS_ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
type ExtensionSectionKey = "plugins" | "skills" | "mcpServers" | "apps";
type ExtensionBrowserFilter =
  | "all"
  | "enabled"
  | "disabled"
  | "installed"
  | "needs-auth"
  | "official"
  | "local";
type ExtensionBrowserSort = "recommended" | "popular" | "bundle" | "name" | "status" | "category";

type ExtensionItem =
  | {
      readonly kind: "plugin";
      readonly provider: ProviderExtensionProviderInventory;
      readonly id: string;
      readonly title: string;
      readonly detail?: string | undefined;
      readonly enabled?: boolean | undefined;
      readonly searchValues: ReadonlyArray<string | null | undefined>;
      readonly plugin: ProviderExtensionPlugin;
    }
  | {
      readonly kind: "skill";
      readonly provider: ProviderExtensionProviderInventory;
      readonly id: string;
      readonly title: string;
      readonly detail?: string | undefined;
      readonly enabled?: boolean | undefined;
      readonly searchValues: ReadonlyArray<string | null | undefined>;
      readonly skill: ProviderExtensionSkill;
    }
  | {
      readonly kind: "mcp";
      readonly provider: ProviderExtensionProviderInventory;
      readonly id: string;
      readonly title: string;
      readonly detail?: string | undefined;
      readonly enabled?: undefined;
      readonly searchValues: ReadonlyArray<string | null | undefined>;
      readonly server: ProviderExtensionMcpServer;
    }
  | {
      readonly kind: "app";
      readonly provider: ProviderExtensionProviderInventory;
      readonly id: string;
      readonly title: string;
      readonly detail?: string | undefined;
      readonly enabled?: boolean | undefined;
      readonly searchValues: ReadonlyArray<string | null | undefined>;
      readonly app: ProviderExtensionApp;
    };

interface ExtensionSectionConfig {
  readonly key: ExtensionSectionKey;
  readonly title: string;
  readonly label: string;
  readonly browseLabel: string;
  readonly icon: ReactNode;
  readonly items: ReadonlyArray<ExtensionItem>;
  /** Everything reachable from Browse. Defaults to `items`; plugins add the uninstalled catalog. */
  readonly browseItems?: ReadonlyArray<ExtensionItem> | undefined;
  /** The provider returned exactly our page size, so `totalCount` is a floor. */
  readonly isTruncated?: boolean | undefined;
  /** The section is skipped on the initial inventory read and fetched on demand. */
  readonly isDeferred?: boolean | undefined;
  readonly previewLimit?: number | undefined;
  readonly totalCount: number;
  readonly emptyLabel: string;
  readonly statusMessage?: string | undefined;
  readonly loadLabel?: string | undefined;
  readonly isLoading?: boolean | undefined;
  /** The deferred load this section browses failed. Browse says so instead of failing silently. */
  readonly loadFailed?: boolean | undefined;
  readonly onLoad?: (() => void) | undefined;
}

type ExtensionActionStatus = "running" | "success" | "error";

interface ExtensionActionHistoryEntry {
  readonly label: string;
  readonly status: ExtensionActionStatus;
  readonly startedAt: string;
  readonly durationMs?: number | undefined;
  readonly output?: string | undefined;
}

interface ExtensionsSettingsPanelMemoryState {
  scope?: ExtensionScopeSelection | undefined;
  /** Carries its machine: a filter picked on one machine means nothing on another. */
  providerFilter?:
    | { readonly environmentId: EnvironmentId; readonly instanceId: string }
    | undefined;
  manualThreadOverride?: { readonly scopeKey: string; readonly value: string } | undefined;
  showAdvancedContext?: boolean | undefined;
  /** Overridden by a `tab` search param, so a shared link still opens where it points. */
  tab?: ExtensionsSettingsTab | undefined;
  /** Plugin bundles left open on the Skills tab. */
  expandedSkillPlugins?: ReadonlyArray<string> | undefined;
  showMarketplaces?: boolean | undefined;
}

type ExtensionProvidersApi = NonNullable<EnvironmentApi["providers"]>;

/** One provider filter chip: the instance, its label, and the driver behind it. */
interface ExtensionProviderChip {
  readonly value: string;
  readonly label: string;
  readonly driver: string;
}

const EMPTY_PROVIDER_CHIPS: ReadonlyArray<ExtensionProviderChip> = [];

interface ExtensionsScopeContextValue {
  readonly environmentId: EnvironmentId | null;
}

/**
 * The machine every plugin call in this panel goes to. The project picker spans
 * machines, so the API is resolved from the scope rather than from whichever
 * backend this client is paired with.
 */
const ExtensionsScopeContext = createContext<ExtensionsScopeContextValue | null>(null);

/** `null` when the scope's machine is disconnected, or runs a server predating this API. */
function readScopedProvidersApi(environmentId: EnvironmentId | null): ExtensionProvidersApi | null {
  if (!environmentId) return null;
  return readEnvironmentApi(environmentId)?.providers ?? null;
}

/**
 * Returns a getter rather than the API itself, for two reasons: a disconnected
 * machine must render a notice instead of throwing on the way to one, and the
 * connection behind an environment is rebuilt on reconnect, so the API has to be
 * resolved when the call is made rather than held from an earlier render.
 */
function useScopedProvidersApi(): () => ExtensionProvidersApi {
  const environmentId = useContext(ExtensionsScopeContext)?.environmentId ?? null;
  return useCallback(() => {
    const api = readScopedProvidersApi(environmentId);
    if (!api) {
      throw new Error("This machine is not connected.");
    }
    return api;
  }, [environmentId]);
}

const extensionInventoryCache =
  createExtensionInventoryMemoryCache<ProviderExtensionsInventoryResult>({
    maxEntries: EXTENSION_INVENTORY_CACHE_MAX_ENTRIES,
    ttlMs: EXTENSION_INVENTORY_CACHE_TTL_MS,
  });
interface ExtensionInventoryRequest {
  readonly key: string;
  outdated: boolean;
}
/** Those lists being asked for now, oldest first. */
const extensionInventoryRequests = new Set<ExtensionInventoryRequest>();
/** Keeps a list's answers still on their way, or those asked for before `newer`, out of the cache. */
function outdateInventoryRequests(key: string, newer?: ExtensionInventoryRequest) {
  for (const request of extensionInventoryRequests) {
    if (request === newer) return;
    if (request.key === key) request.outdated = true;
  }
}

const extensionsSettingsPanelMemoryState: ExtensionsSettingsPanelMemoryState = {};

const loadedPluginIconSrcs = new Set<string>();

/**
 * Plugin logos come either as a catalog URL or as a path inside the installed package. Local files
 * are served through the provider's HTTP route, which relay-paired environments cannot reach, so
 * every failure falls back to the kind glyph rather than a broken image.
 */
function PluginIcon({
  environmentId,
  iconUrl,
  iconPath,
  fallback,
  sizeClassName = "size-4",
}: {
  environmentId: EnvironmentId | null;
  iconUrl?: string | undefined;
  iconPath?: string | undefined;
  fallback: ReactNode;
  sizeClassName?: string;
}) {
  const src = (() => {
    if (iconUrl) return iconUrl;
    if (!iconPath || !environmentId) return null;
    try {
      return resolveEnvironmentHttpUrl({
        environmentId,
        pathname: "/api/plugin-icon",
        searchParams: { path: iconPath },
      });
    } catch {
      return null;
    }
  })();
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(() =>
    src && loadedPluginIconSrcs.has(src) ? "loaded" : "loading",
  );

  if (!src || status === "error") return <>{fallback}</>;

  return (
    <>
      {status !== "loaded" ? fallback : null}
      <img
        src={src}
        alt=""
        className={`${sizeClassName} shrink-0 rounded-md object-contain ${status === "loaded" ? "" : "hidden"}`}
        onLoad={() => {
          loadedPluginIconSrcs.add(src);
          setStatus("loaded");
        }}
        onError={() => setStatus("error")}
      />
    </>
  );
}

function extensionItemActionKey(item: ExtensionItem): string {
  return `${item.provider.instanceId}:${item.kind}:${item.id}`;
}

function providerTitle(provider: ProviderExtensionProviderInventory): string {
  return provider.displayName ?? (provider.driver === "claudeAgent" ? "Claude" : provider.driver);
}

function inventoryHasLoadedMcpServers(inventory: ProviderExtensionsInventoryResult): boolean {
  return inventory.providers.some(
    (provider) => provider.mcpServersStatus === "ready" || provider.mcpServers.length > 0,
  );
}

/**
 * Whether the full app directory has been fetched. The connected apps come from a local snapshot
 * on every load, so their presence says nothing about the catalog.
 */
function inventoryHasLoadedApps(inventory: ProviderExtensionsInventoryResult): boolean {
  return inventory.providers.some((provider) => provider.appsCatalogStatus === "ready");
}

function extensionKindLabel(kind: ExtensionItemKind): string {
  switch (kind) {
    case "plugin":
      return "Plugin";
    case "skill":
      return "Skill";
    case "mcp":
      return "MCP server";
    case "app":
      return "App";
  }
}

function optionalDetail(parts: ReadonlyArray<string | null | undefined>): string | undefined {
  // Providers often repeat the same phrase across status fields ("Needs authentication" as both the
  // auth status and the status), so de-duplicate rather than rendering it twice.
  const seen = new Set<string>();
  const detail = parts
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .filter((part) => {
      const key = part.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(" - ");
  return detail.length > 0 ? detail : undefined;
}

function formatBoolean(value: boolean | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value ? "Yes" : "No";
}

/**
 * The page's primary structure. Underline tabs rather than chips: chips sit next to the filter
 * chips and read as one more filter, which is exactly what these are not.
 */
/** The account's icon, for rows, headers and choices that belong to exactly one account. */
function ExtensionAccountIcon({
  provider,
  className = "size-3 text-muted-foreground/70",
  fallback,
}: {
  provider: { readonly instanceId: ProviderInstanceId; readonly driver: string };
  className?: string;
  fallback?: ReactNode;
}) {
  const environmentId = useContext(ExtensionsScopeContext)?.environmentId ?? null;
  return (
    <ProviderInstanceIconById
      instanceId={provider.instanceId}
      driverKind={provider.driver}
      environmentId={environmentId}
      className={className}
      fallback={fallback}
    />
  );
}

function EmptyList({ label }: { label: string }) {
  return <p className="py-1 text-xs text-muted-foreground">{label}</p>;
}

function pluginExtensionItem(
  provider: ProviderExtensionProviderInventory,
  plugin: ProviderExtensionPlugin,
): ExtensionItem {
  const title = plugin.displayName ?? plugin.name;
  return {
    kind: "plugin",
    provider,
    id: plugin.id,
    title,
    detail: plugin.description ?? plugin.scope ?? plugin.source,
    enabled: plugin.enabled,
    searchValues: [
      plugin.id,
      plugin.name,
      plugin.displayName,
      plugin.description,
      plugin.scope,
      plugin.source,
      plugin.version,
      plugin.installPath,
      plugin.projectPath,
      plugin.authPolicy,
      plugin.installPolicy,
      plugin.availability,
      plugin.marketplaceName,
      plugin.marketplacePath,
      plugin.remoteMarketplaceName,
      ...(plugin.keywords ?? []),
    ],
    plugin,
  };
}

function skillExtensionItem(
  provider: ProviderExtensionProviderInventory,
  skill: ProviderExtensionSkill,
): ExtensionItem {
  const title = skill.displayName ?? formatSkillDisplayName(skill.name, skill.bundleName);
  return {
    kind: "skill",
    provider,
    id: skill.path,
    title,
    detail: skill.shortDescription ?? skill.scope ?? skill.path,
    enabled: skill.enabled,
    searchValues: [
      skill.name,
      skill.displayName,
      skill.description,
      skill.shortDescription,
      skill.scope,
      skill.source,
      skill.bundleId,
      skill.bundleName,
      skill.bundleDisplayName,
      skill.path,
    ],
    skill,
  };
}

function mcpExtensionItem(
  provider: ProviderExtensionProviderInventory,
  server: ProviderExtensionMcpServer,
): ExtensionItem {
  return {
    kind: "mcp",
    provider,
    id: server.name,
    title: server.name,
    detail:
      optionalDetail([server.transport, server.status, server.detail]) ??
      `${server.toolCount ?? 0} tools`,
    searchValues: [
      server.name,
      server.authStatus,
      server.status,
      server.transport,
      server.detail,
      ...(server.tools ?? []),
      ...(server.toolDefinitions ?? []).flatMap((tool) => [
        tool.name,
        tool.title,
        tool.description,
      ]),
      ...(server.resources ?? []).flatMap((resource) => [
        resource.name,
        resource.title,
        resource.description,
        resource.uri,
      ]),
      ...(server.resourceTemplates ?? []).flatMap((resource) => [
        resource.name,
        resource.title,
        resource.description,
        resource.uriTemplate,
      ]),
    ],
    server,
  };
}

function appExtensionItem(
  provider: ProviderExtensionProviderInventory,
  app: ProviderExtensionApp,
): ExtensionItem {
  const title = app.displayName ?? app.name;
  return {
    kind: "app",
    provider,
    id: app.id,
    title,
    detail: app.description,
    // Codex reports every directory app as enabled unless it is banned in config.toml, so an
    // On badge only means something for apps that are actually connected to the account.
    ...(app.accessible === true ? { enabled: app.enabled } : {}),
    searchValues: [app.id, app.name, app.displayName, app.description],
    app,
  };
}

function skillBundlePlugin(item: ExtensionItem): ProviderExtensionPlugin | null {
  if (item.kind !== "skill") return null;
  const bundleId = item.skill.bundleId?.trim();
  if (!bundleId) return null;
  return item.provider.plugins.find((plugin) => plugin.id === bundleId) ?? null;
}

function skillBundleLabel(skill: ProviderExtensionSkill): string {
  return deriveExtensionSkillBundleLabel({
    bundleId: skill.bundleId,
    bundleName: skill.bundleName,
    bundleDisplayName: skill.bundleDisplayName,
    scope: skill.scope,
    source: skill.source,
  });
}

function skillBundleKey(skill: ProviderExtensionSkill): string {
  return deriveExtensionSkillBundleKey({
    bundleId: skill.bundleId,
    bundleName: skill.bundleName,
    scope: skill.scope,
    source: skill.source,
  });
}

/** `<root>/<name>/SKILL.md` -> `<root>/<name>`: the folder a delete removes. */
function skillFolderPath(skillPath: string): string {
  const separatorIndex = skillPath.replaceAll("\\", "/").lastIndexOf("/");
  return separatorIndex > 0 ? skillPath.slice(0, separatorIndex) : skillPath;
}

function findRefreshedExtensionItem(
  current: ExtensionItem,
  inventory: ProviderExtensionsInventoryResult,
): ExtensionItem | null {
  const provider =
    inventory.providers.find((entry) => entry.instanceId === current.provider.instanceId) ?? null;
  if (!provider) return null;

  switch (current.kind) {
    case "plugin": {
      const plugin = provider.plugins.find((entry) => entry.id === current.plugin.id);
      return plugin ? pluginExtensionItem(provider, plugin) : null;
    }
    case "skill": {
      const skill = provider.skills.find((entry) => entry.path === current.skill.path);
      return skill ? skillExtensionItem(provider, skill) : null;
    }
    case "mcp": {
      const server = provider.mcpServers.find((entry) => entry.name === current.server.name);
      return server ? mcpExtensionItem(provider, server) : null;
    }
    case "app": {
      const app = provider.apps.find((entry) => entry.id === current.app.id);
      return app ? appExtensionItem(provider, app) : null;
    }
  }
}

function filterExtensionItems(
  items: ReadonlyArray<ExtensionItem>,
  filterText: string,
): ReadonlyArray<ExtensionItem> {
  return items.filter((item) => extensionTextMatchesFilter(item.searchValues, filterText));
}

function compareExtensionItemsByTitle(left: ExtensionItem, right: ExtensionItem): number {
  return left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
}

function extensionItemInstalled(item: ExtensionItem): boolean {
  if (item.kind === "plugin") return item.plugin.installed === true;
  if (item.kind === "skill") return skillBundlePlugin(item)?.installed === true;
  if (item.kind === "app") return item.app.accessible === true;
  return false;
}

function extensionItemNeedsAuth(item: ExtensionItem): boolean {
  if (item.kind === "mcp") {
    return extensionMcpNeedsAuthStatus(item.server);
  }

  if (item.kind === "plugin") {
    const authPolicy = item.plugin.authPolicy?.toLowerCase() ?? "";
    const availability = item.plugin.availability?.toLowerCase() ?? "";
    return [authPolicy, availability].some(
      (value) =>
        value.includes("unauth") ||
        value.includes("not authenticated") ||
        value.includes("needs auth") ||
        value.includes("login required") ||
        value.includes("expired"),
    );
  }

  return false;
}

function extensionItemIsLocal(item: ExtensionItem): boolean {
  if (extensionOpenPath(item)) return true;
  if (item.kind === "plugin") {
    return [item.plugin.source, item.plugin.projectPath, item.plugin.marketplacePath].some(
      isLikelyLocalPath,
    );
  }
  if (item.kind === "skill") {
    return isLikelyLocalPath(item.skill.path) || isLikelyLocalPath(item.skill.source);
  }
  return false;
}

function extensionItemIsOfficial(item: ExtensionItem): boolean {
  const values =
    item.kind === "plugin"
      ? [
          item.plugin.source,
          item.plugin.installPath,
          item.plugin.marketplaceName,
          item.plugin.marketplacePath,
          item.plugin.remoteMarketplaceName,
        ]
      : item.kind === "skill"
        ? [item.skill.source, item.skill.path]
        : [item.provider.displayName, item.provider.driver];

  return values.some((value) => {
    const normalized = value?.toLowerCase() ?? "";
    return (
      normalized.includes("official") ||
      normalized.includes("openai-curated") ||
      normalized.includes("claude-plugins-official") ||
      normalized.includes("antigravity-plugins-official")
    );
  });
}

function extensionItemPriorityRank(item: ExtensionItem): number {
  if (extensionItemNeedsAuth(item)) return 0;
  if (item.enabled === true) return 1;
  if (extensionItemInstalled(item)) return 2;
  if (extensionItemIsLocal(item)) return 3;
  return 4;
}

function extensionItemStatusRank(item: ExtensionItem): number {
  if (extensionItemNeedsAuth(item)) return 0;
  if (item.enabled === true) return 1;
  if (extensionItemInstalled(item)) return 2;
  if (item.enabled === false) return 3;
  return 4;
}

function extensionItemGroupLabel(item: ExtensionItem): string {
  if (item.kind === "mcp") {
    return item.server.status ?? item.server.authStatus ?? item.server.transport ?? "MCP servers";
  }

  if (item.kind === "plugin") {
    return deriveExtensionPluginGroupLabel({
      category: item.plugin.category,
      scope: item.plugin.scope,
      marketplaceName: item.plugin.marketplaceName,
      remoteMarketplaceName: item.plugin.remoteMarketplaceName,
      installPolicy: item.plugin.installPolicy,
      availability: item.plugin.availability,
      isOfficial: extensionItemIsOfficial(item),
      isLocal: extensionItemIsLocal(item),
    });
  }

  if (item.kind === "skill") {
    return skillBundleLabel(item.skill);
  }

  if (item.kind === "app") {
    if (item.app.enabled === false) return "Disabled";
    if (item.app.accessible === false) return "Unavailable";
    return "Apps";
  }

  return "Other";
}

function extensionItemGroupKey(item: ExtensionItem, sort: ExtensionBrowserSort): string {
  if (sort === "name") {
    const firstLetter = item.title.trim().charAt(0).toUpperCase();
    return /^[A-Z0-9]$/.test(firstLetter) ? firstLetter : "#";
  }
  if (sort === "status") {
    if (extensionItemNeedsAuth(item)) return "Needs auth";
    if (item.enabled === true) return "Enabled";
    if (extensionItemInstalled(item)) return "Installed";
    if (item.enabled === false) return "Disabled";
    return "Available";
  }
  if (sort === "bundle" && item.kind === "skill") {
    return skillBundleKey(item.skill);
  }
  return extensionItemGroupLabel(item);
}

function sortExtensionItems(
  items: ReadonlyArray<ExtensionItem>,
  sort: ExtensionBrowserSort,
): ReadonlyArray<ExtensionItem> {
  return items.toSorted((left, right) => {
    if (sort === "name") return compareExtensionItemsByTitle(left, right);
    if (sort === "status") {
      const statusRank = extensionItemStatusRank(left) - extensionItemStatusRank(right);
      return statusRank || compareExtensionItemsByTitle(left, right);
    }
    if (sort === "category") {
      const categoryRank = extensionItemGroupLabel(left).localeCompare(
        extensionItemGroupLabel(right),
        undefined,
        { sensitivity: "base" },
      );
      return categoryRank || compareExtensionItemsByTitle(left, right);
    }
    if (sort === "bundle") {
      const bundleRank = extensionItemGroupLabel(left).localeCompare(
        extensionItemGroupLabel(right),
        undefined,
        { sensitivity: "base" },
      );
      return bundleRank || compareExtensionItemsByTitle(left, right);
    }
    const priorityRank = extensionItemPriorityRank(left) - extensionItemPriorityRank(right);
    return priorityRank || compareExtensionItemsByTitle(left, right);
  });
}

function extensionItemMatchesBrowserFilter(
  item: ExtensionItem,
  filter: ExtensionBrowserFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "enabled":
      return item.enabled === true;
    case "disabled":
      return item.enabled === false;
    case "installed":
      return extensionItemInstalled(item);
    case "needs-auth":
      return extensionItemNeedsAuth(item);
    case "official":
      return extensionItemIsOfficial(item);
    case "local":
      return extensionItemIsLocal(item);
  }
}

function mcpOAuthActionIntent(item: ExtensionItem) {
  if (item.kind !== "mcp") return null;
  if (item.provider.driver === EXTENSIONS_ANTIGRAVITY_DRIVER && item.server.canEdit !== true) {
    return null;
  }
  return extensionMcpOAuthActionIntent(item.server);
}

function mcpLoginProviderForItem(item: ExtensionItem): ExtensionMcpLoginProvider {
  return item.provider.driver === EXTENSIONS_CLAUDE_DRIVER ? "claudeAgent" : "codex";
}

function ExtensionItemBadges({
  item,
  showProvider = false,
}: {
  item: ExtensionItem;
  showProvider?: boolean;
}) {
  return (
    <div className="flex shrink-0 flex-wrap justify-end gap-1">
      {/* Both providers ship a "figma"; without this the rows are indistinguishable. */}
      {showProvider ? (
        <Badge size="sm" variant="outline">
          {/* The logo alone: a mark would cover it at this size, and the name follows. */}
          <ProviderGlyph
            instanceId={item.provider.instanceId}
            driverKind={String(item.provider.driver)}
            className="size-2.5"
          />
          {providerTitle(item.provider)}
        </Badge>
      ) : null}
      {extensionItemNeedsAuth(item) ? (
        <Badge size="sm" variant="warning">
          Auth
        </Badge>
      ) : null}
      {typeof item.enabled === "boolean" ? (
        <Badge size="sm" variant={item.enabled ? "success" : "outline"}>
          {item.enabled ? "On" : "Off"}
        </Badge>
      ) : null}
      {extensionItemInstalled(item) ? (
        <Badge size="sm" variant="outline">
          {/* Nothing is installed for an app; it is a connection to a ChatGPT account. */}
          {item.kind === "app" ? "Connected" : "Installed"}
        </Badge>
      ) : null}
      {extensionItemIsOfficial(item) ? (
        <Badge size="sm" variant="outline">
          Official
        </Badge>
      ) : null}
      {extensionItemIsLocal(item) ? (
        <Badge size="sm" variant="outline">
          Local
        </Badge>
      ) : null}
    </div>
  );
}

function extensionOpenPath(item: ExtensionItem): string | null {
  if (item.kind === "skill") {
    return item.skill.canRead === false ? null : item.skill.path;
  }
  if (item.kind === "plugin" && isLikelyLocalPath(item.plugin.installPath)) {
    return item.plugin.installPath ?? null;
  }
  if (item.kind === "plugin" && isLikelyLocalPath(item.plugin.source)) {
    return item.plugin.source ?? null;
  }
  return null;
}

function extensionClipboardDetails(item: ExtensionItem): string {
  switch (item.kind) {
    case "plugin":
      return JSON.stringify(
        {
          kind: item.kind,
          id: item.plugin.id,
          name: item.plugin.name,
          displayName: item.plugin.displayName,
          description: item.plugin.description,
          installed: item.plugin.installed,
          enabled: item.plugin.enabled,
          source: item.plugin.source,
          version: item.plugin.version,
          installPath: item.plugin.installPath,
          installedAt: item.plugin.installedAt,
          lastUpdated: item.plugin.lastUpdated,
          installCount: item.plugin.installCount,
          projectPath: item.plugin.projectPath,
          scope: item.plugin.scope,
          authPolicy: item.plugin.authPolicy,
          installPolicy: item.plugin.installPolicy,
          availability: item.plugin.availability,
          marketplaceName: item.plugin.marketplaceName,
          marketplacePath: item.plugin.marketplacePath,
          remoteMarketplaceName: item.plugin.remoteMarketplaceName,
          provider: providerTitle(item.provider),
        },
        null,
        2,
      );
    case "skill":
      return JSON.stringify(
        {
          kind: item.kind,
          name: item.skill.name,
          displayName: item.skill.displayName,
          description: item.skill.description,
          shortDescription: item.skill.shortDescription,
          enabled: item.skill.enabled,
          scope: item.skill.scope,
          source: item.skill.source,
          bundleId: item.skill.bundleId,
          bundleName: item.skill.bundleName,
          bundleDisplayName: item.skill.bundleDisplayName,
          path: item.skill.path,
          provider: providerTitle(item.provider),
        },
        null,
        2,
      );
    case "mcp":
      return JSON.stringify(
        {
          kind: item.kind,
          name: item.server.name,
          authStatus: item.server.authStatus,
          status: item.server.status,
          transport: item.server.transport,
          tools: item.server.tools,
          toolDefinitions: item.server.toolDefinitions,
          resources: item.server.resources,
          resourceTemplates: item.server.resourceTemplates,
          toolCount: item.server.toolCount,
          resourceCount: item.server.resourceCount,
          detail: item.server.detail,
          provider: providerTitle(item.provider),
        },
        null,
        2,
      );
    case "app":
      return JSON.stringify(
        {
          kind: item.kind,
          id: item.app.id,
          name: item.app.name,
          displayName: item.app.displayName,
          description: item.app.description,
          enabled: item.app.enabled,
          accessible: item.app.accessible,
          provider: providerTitle(item.provider),
        },
        null,
        2,
      );
  }
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseJsonInput(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.length === 0) return {};
  return JSON.parse(trimmed);
}

function actionBaseInput(item: ExtensionItem, cwd: string) {
  const trimmedCwd = cwd.trim();
  return {
    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
    providerInstanceId: item.provider.instanceId as ProviderInstanceId,
  };
}

function overrideModeForToggle(
  provider: ProviderExtensionProviderInventory,
  cwd: string,
): ProviderExtensionOverrideMode | undefined {
  if (provider.capabilities?.projectOverrides !== true) return undefined;
  return cwd.trim().length > 0 ? "project" : "global";
}

function overrideModeForMcpToggle(
  provider: ProviderExtensionProviderInventory,
  cwd: string,
): ProviderExtensionOverrideMode | undefined {
  if (provider.capabilities?.mcpProjectOverrides !== true) return undefined;
  return cwd.trim().length > 0 ? "project" : "global";
}

function pluginSelectorInput(plugin: ProviderExtensionPlugin) {
  return {
    pluginName: plugin.name,
    ...(plugin.marketplacePath ? { marketplacePath: plugin.marketplacePath } : {}),
    ...(plugin.remoteMarketplaceName
      ? { remoteMarketplaceName: plugin.remoteMarketplaceName }
      : {}),
    ...(plugin.scope ? { scope: plugin.scope } : {}),
  };
}

function isCodexProvider(provider: ProviderExtensionProviderInventory): boolean {
  return provider.driver === EXTENSIONS_CODEX_DRIVER;
}

function isClaudeProvider(provider: ProviderExtensionProviderInventory): boolean {
  return provider.driver === EXTENSIONS_CLAUDE_DRIVER;
}

function isAntigravityProvider(provider: ProviderExtensionProviderInventory): boolean {
  return provider.driver === EXTENSIONS_ANTIGRAVITY_DRIVER;
}

function findManagedClaudePluginForMcp(item: ExtensionItem | null): ProviderExtensionPlugin | null {
  if (!item || item.kind !== "mcp" || !isClaudeProvider(item.provider)) return null;
  const serverName = item.server.name.toLowerCase();
  const serverPluginName = serverName.split(":")[0] ?? serverName;
  return (
    item.provider.plugins.find((plugin) => {
      const pluginName = plugin.name.toLowerCase();
      const pluginIdName = plugin.id.split("@")[0]?.toLowerCase();
      return (
        pluginName === serverName ||
        pluginName === serverPluginName ||
        pluginIdName === serverName ||
        pluginIdName === serverPluginName
      );
    }) ?? null
  );
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

function extensionActionFailureTitle(label: string): `Couldn't ${string}` {
  if (label === "Authorize" || label === "Re-auth") return "Couldn't sign in";
  if (label === "Plugin details") return "Couldn't load plugin details";
  return `Couldn't ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

function openPathInEditor(targetPath: string, workspaceRoot: string) {
  let api: ReturnType<typeof ensureLocalApi>;
  try {
    api = ensureLocalApi();
  } catch (error) {
    toastManager.add(
      failureNotice({
        title: "Couldn't open the plugin's files",
        error,
      }),
    );
    return;
  }

  void openInPreferredEditor(api, targetPath, workspaceRoot).catch((error) => {
    toastManager.add(
      failureNotice({
        title: "Couldn't open the plugin's files",
        error,
      }),
    );
  });
}

function revealPathInFileManager(targetPath: string) {
  let api: ReturnType<typeof ensureLocalApi>;
  try {
    api = ensureLocalApi();
  } catch (error) {
    toastManager.add(
      failureNotice({
        title: "Couldn't open the folder",
        error,
      }),
    );
    return;
  }

  void api.shell.openInEditor(targetPath, "file-manager").catch((error) => {
    toastManager.add(
      failureNotice({
        title: "Couldn't open the folder",
        error,
      }),
    );
  });
}

function DetailRow({
  label,
  value,
  copyValue,
}: {
  label: string;
  value: ReactNode;
  copyValue?: string | undefined;
}) {
  if (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim().length === 0)
  ) {
    return null;
  }

  return (
    <div className="grid gap-1.5 border-t border-group-divider py-2.5 first:border-t-0 sm:grid-cols-[8rem_minmax(0,1fr)_auto] sm:items-start">
      <dt className="text-[11.5px] font-medium text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-break-word text-xs text-foreground">{value}</dd>
      {copyValue ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <CopyIconButton
                value={copyValue}
                what={label.toLowerCase()}
                size="icon-xs"
                variant="ghost"
                className="size-6 rounded-sm text-muted-foreground hover:text-foreground max-sm:hidden"
                aria-label={`Copy ${label}`}
              />
            }
          />
          <TooltipPopup side="top">Copy {label.toLowerCase()}</TooltipPopup>
        </Tooltip>
      ) : null}
    </div>
  );
}

function ExtensionActionOutput({ value }: { value: string | null }) {
  if (!value) return null;

  return (
    <pre className="max-h-56 overflow-auto surface-group p-3 text-[11px] leading-relaxed text-muted-foreground">
      {value}
    </pre>
  );
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.max(1, Math.round(milliseconds))} ms`;
  return `${(milliseconds / 1000).toFixed(1)} s`;
}

function actionOutputPreview(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 320 ? `${trimmed.slice(0, 317).trimEnd()}...` : trimmed;
}

function ExtensionActionSummary({ entry }: { entry?: ExtensionActionHistoryEntry | undefined }) {
  if (!entry) return null;
  const variant =
    entry.status === "success" ? "success" : entry.status === "error" ? "error" : "outline";

  return (
    <div className="surface-group px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <HistoryIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
        <span className="text-[11.5px] font-medium text-muted-foreground">Last action</span>
        <Badge size="sm" variant={variant}>
          {entry.status === "running" ? "Running" : entry.status === "success" ? "Done" : "Failed"}
        </Badge>
        <span className="min-w-0 truncate font-mono text-[11px] text-foreground/80">
          {entry.label}
          {entry.durationMs !== undefined ? ` (${formatDuration(entry.durationMs)})` : ""}
        </span>
      </div>
      {entry.output ? (
        <div className="mt-1 truncate text-[11px] text-muted-foreground">{entry.output}</div>
      ) : null}
    </div>
  );
}

function estimateEagerMcpServerTokens(tools: ReadonlyArray<ProviderExtensionMcpTool>): number {
  if (tools.length === 0) return 0;
  const encoder = new TextEncoder();
  let bytes = 0;
  for (const tool of tools) {
    bytes += encoder.encode(
      JSON.stringify({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
      }),
    ).length;
  }
  return bytes <= 0 ? 0 : Math.ceil(bytes / 4);
}

function ExtensionToolsList({
  tools,
  onSelectTool,
  eagerTools,
  enabledTools,
  disabledTools,
  forceAllEager,
  canManagePolicies,
  busyToolName,
  scopeNote,
  onToggleToolEnabled,
  onToggleToolEager,
}: {
  tools: ReadonlyArray<ProviderExtensionMcpTool>;
  onSelectTool?: (tool: ProviderExtensionMcpTool) => void;
  eagerTools?: ReadonlyArray<string>;
  enabledTools?: ReadonlyArray<string>;
  disabledTools?: ReadonlyArray<string>;
  forceAllEager?: boolean;
  canManagePolicies?: boolean;
  busyToolName?: string | null;
  scopeNote?: string;
  onToggleToolEnabled?: (toolName: string, nextEnabled: boolean) => void;
  onToggleToolEager?: (toolName: string, nextEager: boolean) => void;
}) {
  if (tools.length === 0) return null;

  const editablePolicies = canManagePolicies === true && forceAllEager !== true;
  const enabledAllowlist =
    !forceAllEager && enabledTools && enabledTools.length > 0 ? new Set(enabledTools) : null;
  const disabledSet = forceAllEager ? new Set<string>() : new Set(disabledTools ?? []);
  const eagerSet = new Set(eagerTools ?? []);
  let activeCount = 0;
  let eagerCount = 0;
  const rows = tools.map((tool) => {
    const isEnabled =
      forceAllEager === true ||
      (!disabledSet.has(tool.name) && (!enabledAllowlist || enabledAllowlist.has(tool.name)));
    const isEager = forceAllEager === true || eagerSet.has(tool.name);
    if (isEnabled) {
      activeCount += 1;
      if (isEager) eagerCount += 1;
    }
    return { tool, isEnabled, isEager };
  });
  const countSummary =
    activeCount === tools.length ? String(tools.length) : `${activeCount} of ${tools.length} on`;
  const eagerSummary =
    forceAllEager === true ? ", all eager" : eagerCount > 0 ? `, ${eagerCount} eager` : "";

  return (
    <div className="space-y-2 border-t border-group-divider pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <div className="text-[11.5px] font-medium text-muted-foreground">
          Tools ({countSummary}
          {eagerSummary})
        </div>
        {scopeNote ? <div className="text-[11px] text-muted-foreground">{scopeNote}</div> : null}
      </div>
      <div className="divide-y divide-group-divider surface-group">
        {rows.map(({ tool, isEnabled, isEager }) => (
          <div key={tool.name} className="flex min-w-0 items-center gap-2 px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className={cn(
                    "truncate font-mono text-[11px]",
                    isEnabled ? "text-foreground/90" : "text-muted-foreground line-through",
                  )}
                >
                  {tool.name}
                </span>
                {!editablePolicies && !isEnabled ? (
                  <Badge size="sm" variant="outline" className="shrink-0">
                    Off
                  </Badge>
                ) : null}
                {!editablePolicies && isEnabled && isEager ? (
                  <Badge size="sm" variant="outline" className="shrink-0">
                    Eager
                  </Badge>
                ) : null}
              </div>
              {tool.description || tool.title ? (
                <div className="truncate text-[11px] text-muted-foreground">
                  {tool.description ?? tool.title}
                </div>
              ) : null}
            </div>
            {editablePolicies && onToggleToolEager ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="xs"
                      variant={isEager && isEnabled ? "outline" : "ghost"}
                      disabled={!isEnabled || busyToolName !== null}
                      aria-pressed={isEager}
                      aria-label={`${isEager ? "Load on demand" : "Always load"} ${tool.name}`}
                      className={cn(
                        "min-w-20 shrink-0 justify-center",
                        isEager && isEnabled
                          ? "text-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => onToggleToolEager(tool.name, !isEager)}
                    >
                      {isEager ? "Eager" : "On demand"}
                    </Button>
                  }
                />
                <TooltipPopup side="top">
                  {isEager
                    ? "Loaded eagerly with its full schema. Click to load on demand and save token budget."
                    : "Loaded on demand to save token budget. Click to load eagerly on every turn."}
                </TooltipPopup>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <CopyIconButton
                    value={formatJson(tool.inputSchema ?? {})}
                    what="tool schema"
                    size="icon-xs"
                    variant="ghost"
                    className="size-6 shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
                    aria-label={`Copy ${tool.name} schema`}
                  />
                }
              />
              <TooltipPopup side="top">Copy schema</TooltipPopup>
            </Tooltip>
            {onSelectTool ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="size-6 shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
                      onClick={() => onSelectTool(tool)}
                      aria-label={`Prepare ${tool.name}`}
                    >
                      <PlayIcon className="size-3" />
                    </Button>
                  }
                />
                <TooltipPopup side="top">Use tool</TooltipPopup>
              </Tooltip>
            ) : null}
            {editablePolicies && onToggleToolEnabled ? (
              <Switch
                size="sm"
                checked={isEnabled}
                disabled={busyToolName !== null}
                aria-label={`${isEnabled ? "Disable" : "Enable"} ${tool.name}`}
                onCheckedChange={(checked) => onToggleToolEnabled(tool.name, Boolean(checked))}
              />
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function ExtensionResourcesList({
  server,
  onReadResource,
}: {
  server: ProviderExtensionMcpServer;
  onReadResource: (uri: string) => void;
}) {
  const resources = server.resources ?? [];
  const templates = server.resourceTemplates ?? [];
  if (resources.length === 0 && templates.length === 0) return null;

  return (
    <div className="space-y-2 border-t border-group-divider pt-3">
      <div className="text-[11.5px] font-medium text-muted-foreground">Resources</div>
      <div className="divide-y divide-group-divider surface-group">
        {resources.map((resource) => (
          <div key={resource.uri} className="flex min-w-0 items-center gap-2 px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-[11px] text-foreground/90">
                {resource.name}
              </div>
              <div className="truncate text-[11px] text-muted-foreground">{resource.uri}</div>
            </div>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="size-6 rounded-sm text-muted-foreground hover:text-foreground"
                    onClick={() => onReadResource(resource.uri)}
                    aria-label={`Read ${resource.name}`}
                  >
                    <DatabaseIcon className="size-3" />
                  </Button>
                }
              />
              <TooltipPopup side="top">Read resource</TooltipPopup>
            </Tooltip>
          </div>
        ))}
        {templates.map((template) => (
          <div key={template.uriTemplate} className="flex min-w-0 items-center gap-2 px-2.5 py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-[11px] text-foreground/90">
                {template.name}
              </div>
              <div className="truncate text-[11px] text-muted-foreground">
                {template.uriTemplate}
              </div>
            </div>
            <Tooltip>
              <TooltipTrigger
                render={
                  <CopyIconButton
                    value={template.uriTemplate}
                    what="resource template"
                    size="icon-xs"
                    variant="ghost"
                    className="size-6 rounded-sm text-muted-foreground hover:text-foreground"
                    aria-label={`Copy ${template.name}`}
                  />
                }
              />
              <TooltipPopup side="top">Copy template</TooltipPopup>
            </Tooltip>
          </div>
        ))}
      </div>
    </div>
  );
}

type SkillContentsState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly contents: string; readonly truncated: boolean }
  | { readonly status: "error"; readonly message: string };

type PluginDetailState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly detail: ProviderExtensionPluginDetail }
  | { readonly status: "error"; readonly message: string };

/** Dot-separated meta line. Skips blanks so a sparse plugin does not render stray separators. */
function PluginMetaLine({ parts }: { parts: ReadonlyArray<string | undefined> }) {
  const present = parts.filter((part): part is string => Boolean(part?.trim()));
  if (present.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
      {present.map((part, index) => (
        <span key={part} className="flex items-center gap-2">
          {index > 0 ? (
            <span aria-hidden className="text-muted-foreground/40">
              ·
            </span>
          ) : null}
          <span className="truncate">{part}</span>
        </span>
      ))}
    </div>
  );
}

function PluginTokenCost({ detail }: { detail: ProviderExtensionPluginDetail }) {
  const alwaysOn = detail.tokenCost?.alwaysOnTokens;
  if (alwaysOn === undefined) return null;

  return (
    <div className="flex items-baseline gap-2 text-xs text-muted-foreground">
      <span className="font-mono text-foreground">{formatTokenCount(alwaysOn)} tok</span>
      <span>added to every session</span>
    </div>
  );
}

function PluginComponentRow({
  component,
  onInvoke,
}: {
  component: ProviderExtensionPluginComponent;
  onInvoke: (() => void) | null;
}) {
  const body = (
    <>
      <span className="min-w-0 truncate text-xs text-foreground">{component.name}</span>
      {component.detail ? (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
          {component.detail}
        </span>
      ) : null}
      {component.enabled === false ? (
        <Badge size="sm" variant="outline">
          Off
        </Badge>
      ) : null}
    </>
  );

  if (!onInvoke) {
    return (
      <div className="flex min-w-0 items-center gap-2 border-t border-group-divider py-1.5 first:border-t-0">
        {body}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="group flex min-w-0 items-center gap-2 border-t border-group-divider py-1.5 text-left transition-colors first:border-t-0 hover:text-foreground focus-ring"
      onClick={onInvoke}
    >
      {body}
      <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground/45 transition-colors group-hover:text-muted-foreground" />
    </button>
  );
}

function PluginComponents({
  state,
  provider,
  onSelectTarget,
  onRetry,
}: {
  state: PluginDetailState;
  provider: ProviderExtensionProviderInventory;
  onSelectTarget: (target: PluginComponentTarget) => void;
  onRetry: () => void;
}) {
  const groups = useMemo(
    () => (state.status === "ready" ? groupPluginComponents(state.detail.components) : []),
    [state],
  );

  if (state.status === "idle") return null;

  return (
    <section className="space-y-2 border-t border-group-divider pt-3">
      <h3 className="text-[11.5px] font-medium text-muted-foreground">What it adds</h3>
      {state.status === "loading" ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <LoaderIcon className="size-3.5 animate-spin" />
          Reading plugin contents
        </div>
      ) : null}
      {state.status === "error" ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 text-xs text-muted-foreground">{state.message}</span>
          <Button size="xs" variant="outline" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : null}
      {state.status === "ready" && groups.length === 0 ? (
        <div className="text-xs text-muted-foreground">
          This plugin does not contribute any components.
        </div>
      ) : null}
      {groups.map((group) => (
        <div key={group.kind} className="grid gap-1 sm:grid-cols-[8rem_minmax(0,1fr)]">
          <div className="pt-1.5 text-[11.5px] font-medium text-muted-foreground">
            {group.label}
            <span className="ml-1 font-mono font-normal text-muted-foreground/50">
              {group.components.length}
            </span>
          </div>
          <div className="min-w-0">
            {group.components.map((component) => {
              const target = resolvePluginComponentTarget(component, provider);
              return (
                <PluginComponentRow
                  key={`${component.kind}:${component.name}`}
                  component={component}
                  onInvoke={target ? () => onSelectTarget(target) : null}
                />
              );
            })}
          </div>
        </div>
      ))}
    </section>
  );
}

/** What an action changed, so the page reloads just that provider (see refreshAfterMutation). */
interface ExtensionInventoryChange {
  /** Omit to refresh every provider in scope (e.g. shared skill folders across providers). */
  readonly providerInstanceId?: string | undefined;
  /** Plugins can bring MCP servers with them; skills cannot. */
  readonly affectsConnections: boolean;
}

function inventoryChangeFor(
  item: ExtensionItem,
  affectsConnections: boolean,
): ExtensionInventoryChange {
  return { providerInstanceId: String(item.provider.instanceId), affectsConnections };
}

function ExtensionDetailDialog({
  item,
  onClose,
  onSelectItem,
  onEditMcpServer,
  environmentId,
  cwd,
  machineLabel,
  providerThreadId,
  onInventoryMutated,
  lastAction,
  onActionHistoryChange,
}: {
  item: ExtensionItem | null;
  onClose: () => void;
  onSelectItem: (item: ExtensionItem) => void;
  onEditMcpServer: (
    provider: ProviderExtensionProviderInventory,
    server: ProviderExtensionMcpServer,
  ) => void;
  environmentId: EnvironmentId | null;
  cwd: string;
  /** Named in the delete confirmation so it is clear which machine loses the folder. */
  machineLabel: string;
  providerThreadId: string;
  onInventoryMutated: (change: ExtensionInventoryChange) => Promise<void>;
  lastAction?: ExtensionActionHistoryEntry | undefined;
  onActionHistoryChange: (itemKey: string, entry: ExtensionActionHistoryEntry) => void;
}) {
  const providersApi = useScopedProvidersApi();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isLocalMachine = environmentId === null || environmentId === primaryEnvironmentId;
  const openPath = item ? extensionOpenPath(item) : null;
  const skillConfigPath =
    item?.kind === "skill" && item.skill.configPath && isLikelyLocalPath(item.skill.configPath)
      ? item.skill.configPath
      : null;
  const mcpConfigPath =
    item?.kind === "mcp" && item.server.configPath && isLikelyLocalPath(item.server.configPath)
      ? item.server.configPath
      : null;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyToolName, setBusyToolName] = useState<string | null>(null);
  const [busyPreload, setBusyPreload] = useState(false);
  const [actionOutput, setActionOutput] = useState<string | null>(null);
  const [selectedTool, setSelectedTool] = useState<ProviderExtensionMcpTool | null>(null);
  const [toolArguments, setToolArguments] = useState("{}");
  const [toolArgumentMode, setToolArgumentMode] = useState<"form" | "json">("json");
  const [toolFormValues, setToolFormValues] = useState<Record<string, string | boolean>>({});
  const [pluginDetail, setPluginDetail] = useState<PluginDetailState>({ status: "idle" });
  const [pluginDetailAttempt, setPluginDetailAttempt] = useState(0);
  const [skillContents, setSkillContents] = useState<SkillContentsState>({ status: "idle" });
  const pollRef = useRef(0);
  const busyActionRef = useRef<number | null>(null);
  const nextActionTokenRef = useRef(0);
  const managedClaudePlugin = useMemo(() => findManagedClaudePluginForMcp(item), [item]);
  const mcpOwningPlugin = useMemo(() => {
    if (!item || item.kind !== "mcp" || item.server.origin?.kind !== "plugin") return null;
    const pluginId = item.server.origin.pluginId?.trim();
    if (!pluginId) return null;
    return item.provider.plugins.find((plugin) => plugin.id === pluginId) ?? null;
  }, [item]);
  const skillOwningPlugin = useMemo(() => {
    if (!item || item.kind !== "skill" || !item.skill.bundleId) return null;
    return item.provider.plugins.find((plugin) => plugin.id === item.skill.bundleId) ?? null;
  }, [item]);

  useEffect(() => {
    setBusyAction(null);
    setBusyToolName(null);
    setBusyPreload(false);
    setActionOutput(null);
    setSelectedTool(null);
    setToolArguments("{}");
    setToolArgumentMode("json");
    setToolFormValues({});
    setPluginDetail({ status: "idle" });
    setPluginDetailAttempt(0);
    setSkillContents({ status: "idle" });
    busyActionRef.current = null;
    pollRef.current += 1;
  }, [item?.kind, item?.id, item?.provider.instanceId]);

  // A plugin's component inventory needs a provider round trip, so it loads with the dialog rather
  // than behind a button: "what does this add" is the question the dialog exists to answer.
  useEffect(() => {
    if (!item || item.kind !== "plugin" || item.plugin.installed !== true) return;

    let cancelled = false;
    setPluginDetail({ status: "loading" });
    void (async () => {
      try {
        const result = await providersApi().readExtensionPlugin({
          ...actionBaseInput(item, cwd),
          ...pluginSelectorInput(item.plugin),
        });
        if (!cancelled) setPluginDetail({ status: "ready", detail: result.plugin });
      } catch (error) {
        if (cancelled) return;
        setPluginDetail({
          status: "error",
          message: error instanceof Error ? error.message : "Could not read plugin contents.",
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cwd, item, pluginDetailAttempt, providersApi]);

  useEffect(() => {
    if (!item || item.kind !== "skill" || item.skill.canRead === false) return;

    let cancelled = false;
    setSkillContents({ status: "loading" });
    void (async () => {
      try {
        const result = await providersApi().readExtensionSkill({
          ...actionBaseInput(item, cwd),
          path: item.skill.path,
        });
        if (!cancelled) {
          setSkillContents({
            status: "ready",
            contents: result.contents,
            truncated: result.truncated === true,
          });
        }
      } catch (error) {
        if (cancelled) return;
        setSkillContents({
          status: "error",
          message: error instanceof Error ? error.message : "Could not read this skill.",
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cwd, item, providersApi]);

  const pluginDetailValue = pluginDetail.status === "ready" ? pluginDetail.detail : null;
  const pluginDescription =
    item?.kind === "plugin"
      ? (pluginDetailValue?.description ?? item.plugin.description)
      : undefined;
  const pluginVersion =
    item?.kind === "plugin" ? (item.plugin.version ?? pluginDetailValue?.version) : undefined;
  // Many plugins name their developer after the plugin, which would just echo the dialog title.
  const pluginDeveloperName =
    item?.kind === "plugin" &&
    item.plugin.developerName &&
    item.plugin.developerName.trim().toLowerCase() !== item.title.trim().toLowerCase()
      ? item.plugin.developerName
      : undefined;

  const selectComponentTarget = useCallback(
    (target: PluginComponentTarget) => {
      if (!item) return;
      if (target.kind === "skill") {
        onSelectItem(skillExtensionItem(item.provider, target.skill));
        return;
      }
      if (target.kind === "mcp") {
        onSelectItem(mcpExtensionItem(item.provider, target.server));
        return;
      }
      onSelectItem(appExtensionItem(item.provider, target.app));
    },
    [item, onSelectItem],
  );

  const runDialogAction = useCallback(
    async (label: string, action: () => Promise<string | null | undefined>) => {
      if (busyActionRef.current !== null) return;
      const actionToken = nextActionTokenRef.current + 1;
      nextActionTokenRef.current = actionToken;
      busyActionRef.current = actionToken;
      const itemKey = item ? extensionItemActionKey(item) : null;
      const startedAt = new Date().toISOString();
      const startedMs = performance.now();
      setBusyAction(label);
      setActionOutput(null);
      if (itemKey) {
        onActionHistoryChange(itemKey, {
          label,
          status: "running",
          startedAt,
        });
      }
      try {
        const output = await action();
        if (output) setActionOutput(output);
        if (itemKey) {
          onActionHistoryChange(itemKey, {
            label,
            status: "success",
            startedAt,
            durationMs: performance.now() - startedMs,
            ...(actionOutputPreview(output) ? { output: actionOutputPreview(output) } : {}),
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "An error occurred.";
        setActionOutput(message);
        if (itemKey) {
          onActionHistoryChange(itemKey, {
            label,
            status: "error",
            startedAt,
            durationMs: performance.now() - startedMs,
            ...(actionOutputPreview(message) ? { output: actionOutputPreview(message) } : {}),
          });
        }
        toastManager.add(
          failureNotice({
            title: extensionActionFailureTitle(label),
            reason: message,
          }),
        );
      } finally {
        if (busyActionRef.current === actionToken) {
          busyActionRef.current = null;
        }
        setBusyAction((current) => (current === label ? null : current));
      }
    },
    [item, onActionHistoryChange],
  );

  const mcpOAuthIntent = item ? mcpOAuthActionIntent(item) : null;
  const mcpOAuthActionLabel = extensionMcpOAuthActionLabel(mcpOAuthIntent);
  const mcpOAuthActionAvailable = mcpOAuthIntent !== null;

  const startMcpOAuth = useCallback(() => {
    if (!item || item.kind !== "mcp") return;
    void runDialogAction(mcpOAuthActionLabel, async () => {
      const providers = providersApi();
      const result = await providers.startExtensionMcpOAuth({
        ...actionBaseInput(item, cwd),
        serverName: item.server.configuredName ?? item.server.name,
        timeoutSecs: 300,
      });
      // The browser prompt opens where the user is sitting, not on the machine
      // running the provider, so this stays a local-shell call.
      let openedAuthorizationUrl = result.authorizationUrl ?? null;
      if (openedAuthorizationUrl) {
        await ensureLocalApi().shell.openExternal(openedAuthorizationUrl);
      }
      const pollId = pollRef.current + 1;
      pollRef.current = pollId;
      setActionOutput(
        openedAuthorizationUrl
          ? `Opened OAuth for ${item.server.name}.\n\nFallback:\n${result.terminalCommand}`
          : `Started login for ${item.server.name}. Complete the browser prompt if one opens.\n\nFallback:\n${result.terminalCommand}`,
      );

      const expiresAt = Date.parse(result.expiresAt);
      while (pollRef.current === pollId && Date.now() < expiresAt + 15_000) {
        await wait(1_500);
        if (pollRef.current !== pollId) return null;
        const status = await providers.getExtensionOperationStatus({
          operationId: result.operationId,
        });
        if (!openedAuthorizationUrl && status.authorizationUrl) {
          openedAuthorizationUrl = status.authorizationUrl;
          await ensureLocalApi().shell.openExternal(openedAuthorizationUrl);
        }
        setActionOutput(
          `${status.message ?? status.status}\n\nFallback:\n${result.terminalCommand}`,
        );
        if (status.status !== "running") {
          if (status.status === "completed") {
            toastManager.add({
              type: "success",
              title: `Signed in to ${item.server.name}`,
            });
            await onInventoryMutated(inventoryChangeFor(item, true));
            return status.message ?? status.status;
          }
          const message = status.error
            ? `${status.message ?? status.status}\n\n${status.error}`
            : (status.message ?? status.status);
          throw new Error(message);
        }
      }
      throw new Error(`Sign-in timed out.\n\nFallback:\n${result.terminalCommand}`);
    });
  }, [cwd, item, mcpOAuthActionLabel, onInventoryMutated, providersApi, runDialogAction]);

  const reloadMcp = useCallback(() => {
    if (!item) return;
    void runDialogAction("Reload MCP", async () => {
      await providersApi().reloadExtensionMcpServers(actionBaseInput(item, cwd));
      await onInventoryMutated(inventoryChangeFor(item, true));
      return "MCP servers reloaded.";
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const toggleMcpServer = useCallback(() => {
    if (!item || item.kind !== "mcp") return;
    const nextEnabled = item.server.enabled === false;
    const overrideMode = overrideModeForMcpToggle(item.provider, cwd);
    const projectScoped = overrideMode === "project";
    void runDialogAction(nextEnabled ? "Enable connection" : "Disable connection", async () => {
      const api = providersApi();
      if (!api.setExtensionMcpServerEnabled) {
        throw new Error("This server does not support toggling MCP connections.");
      }
      const result = await api.setExtensionMcpServerEnabled({
        ...actionBaseInput(item, cwd),
        serverName: item.server.configuredName ?? item.server.name,
        enabled: nextEnabled,
        ...(overrideMode ? { overrideMode } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      const scopeSuffix = projectScoped ? " for this project" : "";
      const antigravityNote =
        projectScoped && item.provider.driver === EXTENSIONS_ANTIGRAVITY_DRIVER
          ? " New Antigravity sessions pick it up."
          : "";
      return `Connection ${result.effectiveEnabled ? "enabled" : "disabled"}${scopeSuffix}.${antigravityNote}`;
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const clearMcpProjectOverride = useCallback(() => {
    if (!item || item.kind !== "mcp" || cwd.trim().length === 0) return;
    void runDialogAction("Reset connection override", async () => {
      const api = providersApi();
      if (!api.setExtensionMcpServerEnabled) {
        throw new Error("This server does not support toggling MCP connections.");
      }
      const result = await api.setExtensionMcpServerEnabled({
        ...actionBaseInput(item, cwd),
        serverName: item.server.configuredName ?? item.server.name,
        enabled: item.server.defaultEnabled ?? true,
        overrideMode: "clearProject",
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return `Reset to machine default (${result.effectiveEnabled ? "enabled" : "disabled"}).`;
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const updateToolPolicy = useCallback(
    async (toolName: string, patch: { readonly enabled?: boolean; readonly eager?: boolean }) => {
      if (!item || item.kind !== "mcp") return;
      setBusyToolName(toolName);
      try {
        const api = providersApi();
        if (!api.setExtensionMcpToolPolicy) {
          throw new Error("This server does not support updating MCP tool settings.");
        }
        await api.setExtensionMcpToolPolicy({
          ...actionBaseInput(item, cwd),
          serverName: item.server.configuredName ?? item.server.name,
          toolName,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.eager !== undefined ? { eager: patch.eager } : {}),
        });
        await onInventoryMutated(inventoryChangeFor(item, true));
      } catch (policyError) {
        toastManager.add(
          failureNotice({
            title: `Couldn't update ${toolName}`,
            error: policyError,
          }),
        );
      } finally {
        setBusyToolName((current) => (current === toolName ? null : current));
      }
    },
    [cwd, item, onInventoryMutated, providersApi],
  );

  const toggleMcpPreload = useCallback(
    async (nextPreload: boolean) => {
      if (!item || item.kind !== "mcp") return;
      setBusyPreload(true);
      try {
        const api = providersApi();
        if (!api.setExtensionMcpServerPreload) {
          throw new Error("This server does not support Turn-1 MCP preloading.");
        }
        await api.setExtensionMcpServerPreload({
          ...actionBaseInput(item, cwd),
          serverName: item.server.configuredName ?? item.server.name,
          loadBeforeFirstTurn: nextPreload,
        });
        await onInventoryMutated(inventoryChangeFor(item, true));
      } catch (preloadError) {
        toastManager.add(
          failureNotice({
            title: `Couldn't update ${item.server.name}`,
            error: preloadError,
          }),
        );
      } finally {
        setBusyPreload(false);
      }
    },
    [cwd, item, onInventoryMutated, providersApi],
  );

  const removeMcpServer = useCallback(() => {
    if (!item || item.kind !== "mcp") return;
    void runDialogAction("Remove connection", async () => {
      const api = providersApi();
      if (!api.removeExtensionMcpServer) {
        throw new Error("This server does not support removing MCP connections.");
      }
      const confirmed = await ensureLocalApi().dialogs.confirm(
        `Remove ${item.server.name} from ${providerTitle(item.provider)}?`,
      );
      if (!confirmed) return "Removal cancelled.";
      await api.removeExtensionMcpServer({
        ...actionBaseInput(item, cwd),
        serverName: item.server.configuredName ?? item.server.name,
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      onClose();
      return "Connection removed.";
    });
  }, [cwd, item, onClose, onInventoryMutated, providersApi, runDialogAction]);

  const toggleSkill = useCallback(() => {
    if (!item || item.kind !== "skill") return;
    const nextEnabled = !(item.skill.enabled ?? true);
    const overrideMode = overrideModeForToggle(item.provider, cwd);
    const projectScoped = overrideMode === "project";
    void runDialogAction(nextEnabled ? "Enable skill" : "Disable skill", async () => {
      const result = await providersApi().setExtensionSkillEnabled({
        ...actionBaseInput(item, cwd),
        path: item.skill.path,
        enabled: nextEnabled,
        ...(overrideMode ? { overrideMode } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, false));
      const scopeSuffix = projectScoped ? " for this project" : "";
      const antigravityNote =
        projectScoped && item.provider.driver === EXTENSIONS_ANTIGRAVITY_DRIVER
          ? " New Antigravity sessions pick it up."
          : "";
      return `Skill ${result.effectiveEnabled ? "enabled" : "disabled"}${scopeSuffix}.${antigravityNote}`;
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const clearSkillProjectOverride = useCallback(() => {
    if (!item || item.kind !== "skill" || cwd.trim().length === 0) return;
    void runDialogAction("Reset skill override", async () => {
      const result = await providersApi().setExtensionSkillEnabled({
        ...actionBaseInput(item, cwd),
        path: item.skill.path,
        enabled: item.skill.defaultEnabled ?? true,
        overrideMode: "clearProject",
      });
      await onInventoryMutated(inventoryChangeFor(item, false));
      return `Reset to machine default (${result.effectiveEnabled ? "enabled" : "disabled"}).`;
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const deleteSkill = useCallback(() => {
    if (!item || item.kind !== "skill") return;
    const folder = skillFolderPath(item.skill.path);
    void runDialogAction("Delete skill", async () => {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        `Delete ${item.title}? Deletes the folder ${folder} on ${machineLabel}.`,
      );
      if (!confirmed) return "Delete cancelled.";
      await providersApi().deleteExtensionSkill({
        ...actionBaseInput(item, cwd),
        path: item.skill.path,
      });
      await onInventoryMutated({ affectsConnections: false });
      // The item this dialog is bound to no longer exists, so there is nothing left to show.
      onClose();
      return "Skill deleted.";
    });
  }, [cwd, item, machineLabel, onClose, onInventoryMutated, providersApi, runDialogAction]);

  const installPlugin = useCallback(() => {
    if (!item || item.kind !== "plugin") return;
    void runDialogAction("Install plugin", async () => {
      const result = await providersApi().installExtensionPlugin({
        ...actionBaseInput(item, cwd),
        ...pluginSelectorInput(item.plugin),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return formatJson(result);
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const uninstallPlugin = useCallback(() => {
    if (!item || item.kind !== "plugin") return;
    void runDialogAction("Uninstall plugin", async () => {
      const confirmed = await ensureLocalApi().dialogs.confirm(`Uninstall ${item.plugin.name}?`);
      if (!confirmed) return "Uninstall cancelled.";
      await providersApi().uninstallExtensionPlugin({
        ...actionBaseInput(item, cwd),
        pluginId: item.plugin.id,
        ...(item.plugin.scope ? { scope: item.plugin.scope } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return "Plugin uninstalled.";
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const togglePlugin = useCallback(() => {
    if (!item || item.kind !== "plugin") return;
    const nextEnabled = !(item.plugin.enabled ?? true);
    const overrideMode = overrideModeForToggle(item.provider, cwd);
    const projectScoped = overrideMode === "project";
    void runDialogAction(nextEnabled ? "Enable plugin" : "Disable plugin", async () => {
      const result = await providersApi().setExtensionPluginEnabled({
        ...actionBaseInput(item, cwd),
        pluginId: item.plugin.id,
        ...(item.plugin.scope ? { scope: item.plugin.scope } : {}),
        enabled: nextEnabled,
        ...(overrideMode ? { overrideMode } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      const scopeSuffix = projectScoped ? " for this project" : "";
      const antigravityNote =
        projectScoped && item.provider.driver === EXTENSIONS_ANTIGRAVITY_DRIVER
          ? " New Antigravity sessions pick it up."
          : "";
      return `Plugin ${result.effectiveEnabled ? "enabled" : "disabled"}${scopeSuffix}.${antigravityNote}`;
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const clearPluginProjectOverride = useCallback(() => {
    if (!item || item.kind !== "plugin" || cwd.trim().length === 0) return;
    void runDialogAction("Reset plugin override", async () => {
      const result = await providersApi().setExtensionPluginEnabled({
        ...actionBaseInput(item, cwd),
        pluginId: item.plugin.id,
        ...(item.plugin.scope ? { scope: item.plugin.scope } : {}),
        enabled: item.plugin.defaultEnabled ?? true,
        overrideMode: "clearProject",
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return `Reset to machine default (${result.effectiveEnabled ? "enabled" : "disabled"}).`;
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const updatePlugin = useCallback(() => {
    if (!item || item.kind !== "plugin") return;
    void runDialogAction("Update plugin", async () => {
      await providersApi().updateExtensionPlugin({
        ...actionBaseInput(item, cwd),
        pluginId: item.plugin.id,
        ...(item.plugin.scope ? { scope: item.plugin.scope } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return item.provider.driver === EXTENSIONS_CLAUDE_DRIVER
        ? "Plugin updated. Open Claude chats pick it up with their next message."
        : "Plugin updated.";
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction]);

  const toggleSkillOwningPlugin = useCallback(() => {
    if (!item || !skillOwningPlugin) return;
    const nextEnabled = !(skillOwningPlugin.enabled ?? true);
    const overrideMode = overrideModeForToggle(item.provider, cwd);
    void runDialogAction(nextEnabled ? "Enable plugin" : "Disable plugin", async () => {
      const result = await providersApi().setExtensionPluginEnabled({
        ...actionBaseInput(item, cwd),
        pluginId: skillOwningPlugin.id,
        ...(skillOwningPlugin.scope ? { scope: skillOwningPlugin.scope } : {}),
        enabled: nextEnabled,
        ...(overrideMode ? { overrideMode } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return `Plugin ${result.effectiveEnabled ? "enabled" : "disabled"}.`;
    });
  }, [cwd, item, onInventoryMutated, providersApi, runDialogAction, skillOwningPlugin]);

  const readManagedClaudePlugin = useCallback(() => {
    if (!item || !managedClaudePlugin) return;
    void runDialogAction("Plugin details", async () => {
      const result = await providersApi().readExtensionPlugin({
        ...actionBaseInput(item, cwd),
        ...pluginSelectorInput(managedClaudePlugin),
      });
      return summarizePluginDetail(result.plugin);
    });
  }, [cwd, item, managedClaudePlugin, providersApi, runDialogAction]);

  const toggleManagedClaudePlugin = useCallback(() => {
    if (!item || !managedClaudePlugin) return;
    const nextEnabled = !(managedClaudePlugin.enabled ?? true);
    const overrideMode = overrideModeForToggle(item.provider, cwd);
    void runDialogAction(nextEnabled ? "Enable plugin" : "Disable plugin", async () => {
      const result = await providersApi().setExtensionPluginEnabled({
        ...actionBaseInput(item, cwd),
        pluginId: managedClaudePlugin.id,
        ...(managedClaudePlugin.scope ? { scope: managedClaudePlugin.scope } : {}),
        enabled: nextEnabled,
        ...(overrideMode ? { overrideMode } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return `Plugin ${result.effectiveEnabled ? "enabled" : "disabled"}.`;
    });
  }, [cwd, item, managedClaudePlugin, onInventoryMutated, providersApi, runDialogAction]);

  const uninstallManagedClaudePlugin = useCallback(() => {
    if (!item || !managedClaudePlugin) return;
    void runDialogAction("Uninstall plugin", async () => {
      const confirmed = await ensureLocalApi().dialogs.confirm(
        `Uninstall ${managedClaudePlugin.name}?`,
      );
      if (!confirmed) return "Uninstall cancelled.";
      await providersApi().uninstallExtensionPlugin({
        ...actionBaseInput(item, cwd),
        pluginId: managedClaudePlugin.id,
        ...(managedClaudePlugin.scope ? { scope: managedClaudePlugin.scope } : {}),
      });
      await onInventoryMutated(inventoryChangeFor(item, true));
      return "Plugin uninstalled.";
    });
  }, [cwd, item, managedClaudePlugin, onInventoryMutated, providersApi, runDialogAction]);

  const selectedToolFormFields = useMemo(
    () => deriveExtensionJsonSchemaFormFields(selectedTool?.inputSchema),
    [selectedTool],
  );

  const runSelectedTool = useCallback(() => {
    if (!item || item.kind !== "mcp" || !selectedTool) return;
    void runDialogAction("Run tool", async () => {
      const threadId = providerThreadId.trim();
      if (!threadId) {
        return "A provider thread id is required to run MCP tools.";
      }
      const argumentsValue =
        toolArgumentMode === "form" && selectedToolFormFields
          ? buildExtensionJsonSchemaFormArguments(selectedToolFormFields, toolFormValues)
          : parseJsonInput(toolArguments);
      const result = await providersApi().callExtensionMcpTool({
        ...actionBaseInput(item, cwd),
        serverName: item.server.configuredName ?? item.server.name,
        toolName: selectedTool.name,
        providerThreadId: threadId,
        arguments: argumentsValue,
      });
      return formatJson(result);
    });
  }, [
    cwd,
    item,
    providersApi,
    providerThreadId,
    runDialogAction,
    selectedTool,
    selectedToolFormFields,
    toolArgumentMode,
    toolArguments,
    toolFormValues,
  ]);

  const readResource = useCallback(
    (uri: string) => {
      if (!item || item.kind !== "mcp") return;
      void runDialogAction("Read resource", async () => {
        const threadId = providerThreadId.trim();
        const result = await providersApi().readExtensionMcpResource({
          ...actionBaseInput(item, cwd),
          serverName: item.server.configuredName ?? item.server.name,
          uri,
          ...(threadId ? { providerThreadId: threadId } : {}),
        });
        return formatJson(result);
      });
    },
    [cwd, item, providersApi, providerThreadId, runDialogAction],
  );

  const codexActionsAvailable = item ? isCodexProvider(item.provider) : false;
  const claudeActionsAvailable = item ? isClaudeProvider(item.provider) : false;
  const antigravityActionsAvailable = item ? isAntigravityProvider(item.provider) : false;
  const scopedEnvironmentId = useContext(ExtensionsScopeContext)?.environmentId ?? environmentId;
  const canManageToolPolicies =
    antigravityActionsAvailable &&
    item?.kind === "mcp" &&
    item.server.canEdit === true &&
    item.provider.capabilities?.mcpToolPolicies === true &&
    readScopedProvidersApi(scopedEnvironmentId)?.setExtensionMcpToolPolicy !== undefined;
  const canToggleMcpPreload =
    antigravityActionsAvailable &&
    item?.kind === "mcp" &&
    item.server.canLoadBeforeFirstTurn === true &&
    item.provider.capabilities?.mcpPreloadBeforeFirstTurn === true &&
    readScopedProvidersApi(scopedEnvironmentId)?.setExtensionMcpServerPreload !== undefined;
  const mcpTools =
    item?.kind === "mcp"
      ? (item.server.toolDefinitions ??
        (item.server.tools ?? []).map(
          (tool) => ({ name: tool }) satisfies ProviderExtensionMcpTool,
        ))
      : [];
  const mcpEagerTokenEstimate = useMemo(
    () =>
      item?.kind === "mcp" && item.server.toolDefinitions
        ? estimateEagerMcpServerTokens(item.server.toolDefinitions)
        : 0,
    [item],
  );
  const mcpForcesAllToolsEager =
    item?.kind === "mcp" &&
    item.server.loadBeforeFirstTurn === true &&
    item.server.status !== "Needs auth";
  const selectTool = useCallback((tool: ProviderExtensionMcpTool) => {
    const formFields = deriveExtensionJsonSchemaFormFields(tool.inputSchema);
    setSelectedTool(tool);
    setToolArguments("{}");
    setToolArgumentMode(formFields ? "form" : "json");
    setToolFormValues(formFields ? makeExtensionJsonSchemaFormDefaults(formFields) : {});
  }, []);

  return (
    <Dialog
      open={item !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {item ? (
        <DialogPopup className="max-w-2xl overflow-hidden">
          <DialogHeader className="border-b border-border/70">
            <div className="flex min-w-0 items-start gap-3 pr-8">
              <span className="mt-0.5 shrink-0">
                <ExtensionItemGlyph
                  item={item}
                  environmentId={environmentId}
                  sizeClassName="size-8"
                  containerClassName="inline-flex size-8 items-center justify-center text-muted-foreground"
                />
              </span>
              <div className="min-w-0 space-y-1">
                <DialogTitle className="truncate text-base">{item.title}</DialogTitle>
                <DialogDescription>
                  {extensionKindLabel(item.kind)} from {providerTitle(item.provider)} (
                  {item.provider.instanceId})
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <DialogPanel className="space-y-4 border-b border-border/70 bg-muted/15 px-6 py-4">
            <div className="flex flex-wrap gap-1.5">
              <Badge size="sm" variant="outline">
                {extensionKindLabel(item.kind)}
              </Badge>
              {typeof item.enabled === "boolean" ? (
                <Badge size="sm" variant={item.enabled ? "success" : "outline"}>
                  {item.enabled ? "On" : "Off"}
                </Badge>
              ) : null}
            </div>
            {item.kind === "plugin" ? (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  {pluginDescription ? (
                    // Some descriptions are whole prompt paragraphs; keep the identity block
                    // scannable and let the title attribute carry the rest.
                    <p
                      className="line-clamp-3 text-xs leading-relaxed text-foreground/90"
                      title={pluginDescription}
                    >
                      {pluginDescription}
                    </p>
                  ) : null}
                  <PluginMetaLine
                    parts={[
                      pluginDeveloperName,
                      pluginVersion ? `v${pluginVersion}` : undefined,
                      item.plugin.availableVersion
                        ? `v${item.plugin.availableVersion} available`
                        : undefined,
                      item.plugin.category,
                      item.plugin.marketplaceName,
                    ]}
                  />
                  {pluginDetail.status === "ready" ? (
                    <PluginTokenCost detail={pluginDetail.detail} />
                  ) : null}
                </div>
                <PluginComponents
                  state={pluginDetail}
                  provider={item.provider}
                  onSelectTarget={selectComponentTarget}
                  onRetry={() => setPluginDetailAttempt((attempt) => attempt + 1)}
                />
                <details className="group border-t border-group-divider pt-3">
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:text-muted-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronRightIcon className="size-3 transition-transform group-open:rotate-90" />
                    Provenance
                  </summary>
                  <dl className="mt-1">
                    <DetailRow label="ID" value={item.plugin.id} copyValue={item.plugin.id} />
                    <DetailRow label="Name" value={item.plugin.name} copyValue={item.plugin.name} />
                    <DetailRow label="Display" value={item.plugin.displayName} />
                    <DetailRow
                      label="Website"
                      value={item.plugin.websiteUrl}
                      copyValue={item.plugin.websiteUrl}
                    />
                    <DetailRow
                      label="Repository"
                      value={pluginDetailValue?.repositoryUrl}
                      copyValue={pluginDetailValue?.repositoryUrl}
                    />
                    <DetailRow label="License" value={pluginDetailValue?.license} />
                    <DetailRow
                      label="Share URL"
                      value={pluginDetailValue?.shareUrl}
                      copyValue={pluginDetailValue?.shareUrl}
                    />
                    <DetailRow label="Installed" value={formatBoolean(item.plugin.installed)} />
                    <DetailRow label="Enabled" value={formatBoolean(item.plugin.enabled)} />
                    <DetailRow label="Auth Policy" value={item.plugin.authPolicy} />
                    <DetailRow label="Install Policy" value={item.plugin.installPolicy} />
                    <DetailRow label="Availability" value={item.plugin.availability} />
                    <DetailRow label="Marketplace" value={item.plugin.marketplaceName} />
                    <DetailRow
                      label="Install Path"
                      value={item.plugin.installPath}
                      copyValue={item.plugin.installPath}
                    />
                    <DetailRow label="Installed At" value={item.plugin.installedAt} />
                    <DetailRow label="Last Updated" value={item.plugin.lastUpdated} />
                    <DetailRow
                      label="Install Count"
                      value={
                        item.plugin.installCount !== undefined
                          ? String(item.plugin.installCount)
                          : undefined
                      }
                    />
                    <DetailRow
                      label="Project Path"
                      value={item.plugin.projectPath}
                      copyValue={item.plugin.projectPath}
                    />
                    <DetailRow
                      label="Market Path"
                      value={item.plugin.marketplacePath}
                      copyValue={item.plugin.marketplacePath}
                    />
                    <DetailRow label="Scope" value={item.plugin.scope} />
                    <DetailRow
                      label="Source"
                      value={item.plugin.source}
                      copyValue={item.plugin.source}
                    />
                  </dl>
                </details>
              </div>
            ) : null}
            {item.kind !== "plugin" ? (
              <dl className="surface-group px-3">
                {item.kind === "skill" ? (
                  <>
                    <DetailRow label="Name" value={item.skill.name} copyValue={item.skill.name} />
                    <DetailRow label="Display" value={item.skill.displayName} />
                    <DetailRow label="Summary" value={item.skill.shortDescription} />
                    <DetailRow label="Description" value={item.skill.description} />
                    <DetailRow label="Enabled" value={formatBoolean(item.skill.enabled)} />
                    <DetailRow
                      label="Bundle"
                      value={item.skill.bundleId ? skillBundleLabel(item.skill) : undefined}
                    />
                    <DetailRow
                      label="Bundle ID"
                      value={item.skill.bundleId}
                      copyValue={item.skill.bundleId}
                    />
                    <DetailRow label="Scope" value={item.skill.scope} />
                    <DetailRow label="Source" value={item.skill.source} />
                    <DetailRow label="Path" value={item.skill.path} copyValue={item.skill.path} />
                    <DetailRow
                      label="Links to"
                      value={item.skill.resolvedPath}
                      copyValue={item.skill.resolvedPath}
                    />
                    <DetailRow
                      label="Config"
                      value={item.skill.configPath}
                      copyValue={item.skill.configPath}
                    />
                  </>
                ) : null}
                {item.kind === "mcp" ? (
                  <>
                    <DetailRow label="Name" value={item.server.name} copyValue={item.server.name} />
                    <DetailRow label="Status" value={item.server.status} />
                    <DetailRow label="Auth" value={item.server.authStatus} />
                    <DetailRow label="Transport" value={item.server.transport} />
                    <DetailRow
                      label="Tool Count"
                      value={String(item.server.toolCount ?? item.server.tools?.length ?? 0)}
                    />
                    <DetailRow label="Resources" value={String(item.server.resourceCount ?? 0)} />
                    <DetailRow label="Detail" value={item.server.detail} />
                    <DetailRow
                      label="Config"
                      value={item.server.configPath}
                      copyValue={item.server.configPath}
                    />
                    <DetailRow
                      label="Managed By"
                      value={
                        managedClaudePlugin
                          ? `${managedClaudePlugin.name} plugin`
                          : mcpOwningPlugin
                            ? `${mcpOwningPlugin.displayName ?? mcpOwningPlugin.name} plugin`
                            : undefined
                      }
                      copyValue={managedClaudePlugin?.id ?? mcpOwningPlugin?.id}
                    />
                  </>
                ) : null}
                {item.kind === "app" ? (
                  <>
                    <DetailRow label="ID" value={item.app.id} copyValue={item.app.id} />
                    <DetailRow label="Name" value={item.app.name} copyValue={item.app.name} />
                    <DetailRow label="Display" value={item.app.displayName} />
                    <DetailRow label="Description" value={item.app.description} />
                    <DetailRow label="Enabled" value={formatBoolean(item.app.enabled)} />
                    <DetailRow label="Connected" value={formatBoolean(item.app.accessible)} />
                  </>
                ) : null}
              </dl>
            ) : null}
            {item.kind === "skill" && (item.skill.toggleNotice || item.skill.resolvedPath) ? (
              <div className="space-y-1 text-xs text-muted-foreground">
                {item.skill.toggleNotice ? <p>{item.skill.toggleNotice}</p> : null}
                {item.skill.resolvedPath ? (
                  <p>
                    Shared through a symlink. Editing or deleting this skill affects other tools
                    using that folder.
                  </p>
                ) : null}
              </div>
            ) : null}
            {item.kind === "skill" ? (
              <section className="space-y-2 border-t border-group-divider pt-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[11.5px] font-medium text-muted-foreground">Contents</h3>
                  {skillContents.status === "ready" ? (
                    <div className="flex items-center gap-1.5">
                      {skillContents.truncated ? (
                        <Badge size="sm" variant="outline">
                          Truncated
                        </Badge>
                      ) : null}
                      <CopyIconButton
                        value={skillContents.contents}
                        what="skill"
                        size="xs"
                        variant="ghost"
                      >
                        Copy
                      </CopyIconButton>
                    </div>
                  ) : null}
                </div>
                {item.skill.canRead === false ? (
                  <div className="text-xs text-muted-foreground">
                    This skill lives on a remote server and cannot be read from this machine.
                  </div>
                ) : null}
                {skillContents.status === "loading" ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <LoaderIcon className="size-3.5 animate-spin" />
                    Reading skill
                  </div>
                ) : null}
                {skillContents.status === "error" ? (
                  <div className="text-xs text-muted-foreground">{skillContents.message}</div>
                ) : null}
                {skillContents.status === "ready" ? (
                  <pre className="max-h-72 overflow-auto surface-group p-3 text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {skillContents.contents}
                  </pre>
                ) : null}
              </section>
            ) : null}
            {item.kind === "mcp" ? (
              <>
                {canToggleMcpPreload ? (
                  <div className="surface-group flex items-center justify-between gap-3 px-3 py-2.5">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-medium text-foreground">
                        Load before first turn
                      </div>
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        Wait for this connection before the first turn starts.{" "}
                        {mcpEagerTokenEstimate > 0 && item.server.toolDefinitionsTruncated !== true
                          ? `Loads all ${mcpTools.length} ${mcpTools.length === 1 ? "tool" : "tools"} eagerly (~${formatTokenCount(mcpEagerTokenEstimate)} tokens toward the 20k budget).`
                          : "Loads all tools eagerly toward the 20k budget."}{" "}
                        {cwd.trim().length > 0
                          ? "Profile-wide. Applies to new sessions."
                          : "Applies to new sessions."}
                        {item.server.loadBeforeFirstTurn === true &&
                        item.server.status === "Needs auth"
                          ? " Sign in first before Turn-1 preloading takes effect."
                          : ""}
                      </p>
                    </div>
                    <Switch
                      size="sm"
                      checked={item.server.loadBeforeFirstTurn === true}
                      disabled={busyPreload || busyAction !== null}
                      aria-label={`Load ${item.server.name} before first turn`}
                      onCheckedChange={(checked) => void toggleMcpPreload(Boolean(checked))}
                    />
                  </div>
                ) : null}
                <ExtensionToolsList
                  tools={mcpTools}
                  {...(item.server.eagerTools ? { eagerTools: item.server.eagerTools } : {})}
                  {...(item.server.enabledTools ? { enabledTools: item.server.enabledTools } : {})}
                  {...(item.server.disabledTools
                    ? { disabledTools: item.server.disabledTools }
                    : {})}
                  {...(mcpForcesAllToolsEager
                    ? {
                        forceAllEager: true,
                        scopeNote: "All tools load eagerly while Load before first turn is on.",
                      }
                    : canManageToolPolicies
                      ? {
                          canManagePolicies: true,
                          busyToolName,
                          scopeNote:
                            cwd.trim().length > 0
                              ? "Profile-wide. Applies to new sessions."
                              : "Applies to new sessions.",
                          onToggleToolEnabled: (toolName, nextEnabled) =>
                            void updateToolPolicy(toolName, { enabled: nextEnabled }),
                          onToggleToolEager: (toolName, nextEager) =>
                            void updateToolPolicy(toolName, { eager: nextEager }),
                        }
                      : {})}
                  {...(codexActionsAvailable ? { onSelectTool: selectTool } : {})}
                />
                <ExtensionResourcesList server={item.server} onReadResource={readResource} />
                {selectedTool ? (
                  <div className="space-y-2 border-t border-group-divider pt-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[11.5px] font-medium text-muted-foreground">
                          Tool call
                        </div>
                        <div className="truncate font-mono text-[11px] text-foreground/80">
                          {selectedTool.name}
                        </div>
                      </div>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busyAction !== null || !providerThreadId.trim()}
                        onClick={runSelectedTool}
                      >
                        {busyAction === "Run tool" ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          <PlayIcon className="size-3.5" />
                        )}
                        Run
                      </Button>
                    </div>
                    {selectedToolFormFields ? (
                      <div className="flex gap-1">
                        <Button
                          size="xs"
                          variant={toolArgumentMode === "form" ? "default" : "outline"}
                          onClick={() => setToolArgumentMode("form")}
                        >
                          Form
                        </Button>
                        <Button
                          size="xs"
                          variant={toolArgumentMode === "json" ? "default" : "outline"}
                          onClick={() => setToolArgumentMode("json")}
                        >
                          JSON
                        </Button>
                      </div>
                    ) : null}
                    {toolArgumentMode === "form" && selectedToolFormFields ? (
                      <div className="grid gap-2 surface-group p-3">
                        {selectedToolFormFields.map((field) => {
                          const value = toolFormValues[field.name];
                          return (
                            <label key={field.name} className="grid gap-1.5">
                              <span className="flex min-w-0 items-center gap-2">
                                <span className="truncate font-mono text-[11px] font-medium text-foreground/90">
                                  {field.name}
                                </span>
                                {field.required ? (
                                  <Badge size="sm" variant="outline">
                                    required
                                  </Badge>
                                ) : null}
                              </span>
                              {field.description ? (
                                <span className="text-[11px] text-muted-foreground">
                                  {field.description}
                                </span>
                              ) : null}
                              {field.type === "boolean" ? (
                                <div className="flex items-center gap-2">
                                  <Switch
                                    checked={value === true}
                                    onCheckedChange={(checked) =>
                                      setToolFormValues((current) => ({
                                        ...current,
                                        [field.name]: Boolean(checked),
                                      }))
                                    }
                                    aria-label={field.name}
                                  />
                                  <span className="text-xs text-muted-foreground">
                                    {value === true ? "True" : "False"}
                                  </span>
                                </div>
                              ) : field.type === "json" ? (
                                <Textarea
                                  size="sm"
                                  spellCheck={false}
                                  value={typeof value === "string" ? value : ""}
                                  onChange={(event) =>
                                    setToolFormValues((current) => ({
                                      ...current,
                                      [field.name]: event.currentTarget.value,
                                    }))
                                  }
                                  className="font-mono text-xs"
                                  aria-label={`${field.name} JSON`}
                                />
                              ) : field.enumValues ? (
                                <Select
                                  value={typeof value === "string" ? value : ""}
                                  onValueChange={(nextValue) =>
                                    setToolFormValues((current) => ({
                                      ...current,
                                      [field.name]: nextValue ?? "",
                                    }))
                                  }
                                >
                                  <SelectTrigger className="w-full" aria-label={field.name}>
                                    <SelectValue>
                                      {typeof value === "string" && value
                                        ? value
                                        : `Select ${field.name}`}
                                    </SelectValue>
                                  </SelectTrigger>
                                  <SelectPopup align="start" alignItemWithTrigger={false}>
                                    {field.enumValues.map((enumValue) => (
                                      <SelectItem key={enumValue} value={enumValue}>
                                        {enumValue}
                                      </SelectItem>
                                    ))}
                                  </SelectPopup>
                                </Select>
                              ) : (
                                <Input
                                  nativeInput
                                  type={field.type === "number" ? "number" : "text"}
                                  value={typeof value === "string" ? value : ""}
                                  onChange={(event) =>
                                    setToolFormValues((current) => ({
                                      ...current,
                                      [field.name]: event.currentTarget.value,
                                    }))
                                  }
                                  aria-label={field.name}
                                />
                              )}
                            </label>
                          );
                        })}
                      </div>
                    ) : (
                      <Textarea
                        size="sm"
                        spellCheck={false}
                        value={toolArguments}
                        onChange={(event) => setToolArguments(event.currentTarget.value)}
                        className="font-mono text-xs"
                        aria-label="Tool arguments JSON"
                      />
                    )}
                  </div>
                ) : null}
              </>
            ) : null}
            {(item.kind === "plugin" && item.plugin.projectOverride === true) ||
            (item.kind === "skill" && item.skill.projectOverride === true) ||
            (item.kind === "mcp" && item.server.projectOverride === true) ? (
              <p className="text-xs text-muted-foreground">
                {(
                  item.kind === "plugin"
                    ? (item.plugin.enabled ?? true) === (item.plugin.defaultEnabled ?? true)
                    : item.kind === "skill"
                      ? (item.skill.enabled ?? true) === (item.skill.defaultEnabled ?? true)
                      : (item.server.enabled ?? true) === (item.server.defaultEnabled ?? true)
                )
                  ? "Pinned for this project"
                  : "Overridden for this project"}{" "}
                (machine default:{" "}
                {(item.kind === "plugin"
                  ? item.plugin.defaultEnabled
                  : item.kind === "skill"
                    ? item.skill.defaultEnabled
                    : item.server.defaultEnabled) === false
                  ? "Off"
                  : "On"}
                ).
              </p>
            ) : null}
            <ExtensionActionSummary entry={lastAction} />
            <ExtensionActionOutput value={actionOutput} />
          </DialogPanel>
          <DialogFooter>
            {(codexActionsAvailable || claudeActionsAvailable || antigravityActionsAvailable) &&
            item.kind === "mcp" ? (
              <>
                {mcpOAuthActionAvailable ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={startMcpOAuth}
                  >
                    {busyAction === mcpOAuthActionLabel ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <KeyRoundIcon className="size-3.5" />
                    )}
                    {mcpOAuthActionLabel}
                  </Button>
                ) : null}
                {item.server.canToggle === true ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={toggleMcpServer}
                    >
                      {busyAction === "Enable connection" || busyAction === "Disable connection" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <PowerIcon className="size-3.5" />
                      )}
                      {item.server.enabled === false ? "Enable" : "Disable"}
                    </Button>
                    {item.server.projectOverride === true && cwd.trim().length > 0 ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busyAction !== null}
                        onClick={clearMcpProjectOverride}
                      >
                        {busyAction === "Reset connection override" ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          <RefreshCwIcon className="size-3.5" />
                        )}
                        Use machine default
                      </Button>
                    ) : null}
                  </>
                ) : null}
                {item.server.canEdit === true ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={() => onEditMcpServer(item.provider, item.server)}
                    >
                      <PencilIcon className="size-3.5" />
                      Edit
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={removeMcpServer}
                    >
                      {busyAction === "Remove connection" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <Trash2Icon className="size-3.5" />
                      )}
                      Remove
                    </Button>
                  </>
                ) : null}
                {antigravityActionsAvailable && mcpOwningPlugin ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={() =>
                      onSelectItem(pluginExtensionItem(item.provider, mcpOwningPlugin))
                    }
                  >
                    <PlugIcon className="size-3.5" />
                    Open plugin
                  </Button>
                ) : null}
                {codexActionsAvailable ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={reloadMcp}
                  >
                    {busyAction === "Reload MCP" ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3.5" />
                    )}
                    Reload MCP
                  </Button>
                ) : null}
                {mcpOAuthActionAvailable && (codexActionsAvailable || claudeActionsAvailable) ? (
                  <CopyIconButton
                    value={providerMcpLoginCommand(mcpLoginProviderForItem(item), item.server.name)}
                    what="login command"
                    icon={TerminalIcon}
                    iconClassName="size-3.5"
                    size="xs"
                    variant="outline"
                  >
                    Copy login
                  </CopyIconButton>
                ) : null}
              </>
            ) : null}
            {item.kind === "skill" && item.skill.canToggle === true ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={toggleSkill}
                >
                  {busyAction === "Enable skill" || busyAction === "Disable skill" ? (
                    <LoaderIcon className="size-3.5 animate-spin" />
                  ) : (
                    <PowerIcon className="size-3.5" />
                  )}
                  {item.skill.enabled === false ? "Enable" : "Disable"}
                </Button>
                {item.skill.projectOverride === true && cwd.trim().length > 0 ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={clearSkillProjectOverride}
                  >
                    {busyAction === "Reset skill override" ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3.5" />
                    )}
                    Use machine default
                  </Button>
                ) : null}
              </>
            ) : null}
            {item.kind === "skill" && skillOwningPlugin ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={() =>
                    onSelectItem(pluginExtensionItem(item.provider, skillOwningPlugin))
                  }
                >
                  <PlugIcon className="size-3.5" />
                  Open plugin
                </Button>
                {skillOwningPlugin.installed === true ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={toggleSkillOwningPlugin}
                  >
                    {busyAction === "Enable plugin" || busyAction === "Disable plugin" ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <PowerIcon className="size-3.5" />
                    )}
                    {skillOwningPlugin.enabled === false ? "Enable plugin" : "Disable plugin"}
                  </Button>
                ) : null}
              </>
            ) : null}
            {item.kind === "skill" && item.skill.canDelete === true ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busyAction !== null}
                onClick={deleteSkill}
              >
                {busyAction === "Delete skill" ? (
                  <LoaderIcon className="size-3.5 animate-spin" />
                ) : (
                  <Trash2Icon className="size-3.5" />
                )}
                Delete
              </Button>
            ) : null}
            {codexActionsAvailable && item.kind === "plugin" ? (
              <>
                {item.plugin.installed === true ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={togglePlugin}
                    >
                      {busyAction === "Enable plugin" || busyAction === "Disable plugin" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <PowerIcon className="size-3.5" />
                      )}
                      {item.plugin.enabled === false ? "Enable" : "Disable"}
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={uninstallPlugin}
                    >
                      {busyAction === "Uninstall plugin" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <PackageMinusIcon className="size-3.5" />
                      )}
                      Uninstall
                    </Button>
                  </>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={installPlugin}
                  >
                    {busyAction === "Install plugin" ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <PackagePlusIcon className="size-3.5" />
                    )}
                    Install
                  </Button>
                )}
              </>
            ) : null}
            {claudeActionsAvailable && item.kind === "plugin" ? (
              <>
                {item.plugin.installed === true ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={togglePlugin}
                    >
                      {busyAction === "Enable plugin" || busyAction === "Disable plugin" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <PowerIcon className="size-3.5" />
                      )}
                      {item.plugin.enabled === false ? "Enable" : "Disable"}
                    </Button>
                    {item.plugin.projectOverride === true && cwd.trim().length > 0 ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busyAction !== null}
                        onClick={clearPluginProjectOverride}
                      >
                        {busyAction === "Reset plugin override" ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          <RefreshCwIcon className="size-3.5" />
                        )}
                        Use machine default
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={updatePlugin}
                    >
                      {busyAction === "Update plugin" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <RefreshCwIcon className="size-3.5" />
                      )}
                      Update
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={uninstallPlugin}
                    >
                      {busyAction === "Uninstall plugin" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <PackageMinusIcon className="size-3.5" />
                      )}
                      Uninstall
                    </Button>
                  </>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={installPlugin}
                  >
                    {busyAction === "Install plugin" ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <PackagePlusIcon className="size-3.5" />
                    )}
                    Install
                  </Button>
                )}
              </>
            ) : null}
            {antigravityActionsAvailable && item.kind === "plugin" ? (
              <>
                {item.plugin.installed === true ? (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busyAction !== null}
                      onClick={togglePlugin}
                    >
                      {busyAction === "Enable plugin" || busyAction === "Disable plugin" ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        <PowerIcon className="size-3.5" />
                      )}
                      {item.plugin.enabled === false ? "Enable" : "Disable"}
                    </Button>
                    {item.plugin.projectOverride === true && cwd.trim().length > 0 ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busyAction !== null}
                        onClick={clearPluginProjectOverride}
                      >
                        {busyAction === "Reset plugin override" ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          <RefreshCwIcon className="size-3.5" />
                        )}
                        Use machine default
                      </Button>
                    ) : null}
                    {item.plugin.scope !== "project" ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busyAction !== null}
                        onClick={uninstallPlugin}
                      >
                        {busyAction === "Uninstall plugin" ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          <PackageMinusIcon className="size-3.5" />
                        )}
                        Uninstall
                      </Button>
                    ) : null}
                  </>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busyAction !== null}
                    onClick={installPlugin}
                  >
                    {busyAction === "Install plugin" ? (
                      <LoaderIcon className="size-3.5 animate-spin" />
                    ) : (
                      <PackagePlusIcon className="size-3.5" />
                    )}
                    Install
                  </Button>
                )}
              </>
            ) : null}
            {claudeActionsAvailable && item.kind === "mcp" && managedClaudePlugin ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={readManagedClaudePlugin}
                >
                  {busyAction === "Plugin details" ? (
                    <LoaderIcon className="size-3.5 animate-spin" />
                  ) : (
                    <WrenchIcon className="size-3.5" />
                  )}
                  Plugin details
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={toggleManagedClaudePlugin}
                >
                  {busyAction === "Enable plugin" || busyAction === "Disable plugin" ? (
                    <LoaderIcon className="size-3.5 animate-spin" />
                  ) : (
                    <PowerIcon className="size-3.5" />
                  )}
                  {managedClaudePlugin.enabled === false ? "Enable plugin" : "Disable plugin"}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busyAction !== null}
                  onClick={uninstallManagedClaudePlugin}
                >
                  {busyAction === "Uninstall plugin" ? (
                    <LoaderIcon className="size-3.5 animate-spin" />
                  ) : (
                    <PackageMinusIcon className="size-3.5" />
                  )}
                  Uninstall plugin
                </Button>
              </>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <CopyIconButton
                    value={extensionClipboardDetails(item)}
                    what={`${extensionKindLabel(item.kind).toLowerCase()} metadata`}
                    iconClassName="size-3.5"
                    size="icon-xs"
                    variant="ghost"
                    className="size-7 rounded-sm text-muted-foreground hover:text-foreground"
                    aria-label={`Copy ${extensionKindLabel(item.kind).toLowerCase()} metadata`}
                  />
                }
              />
              <TooltipPopup side="top">Copy metadata</TooltipPopup>
            </Tooltip>
            {isLocalMachine && (skillConfigPath || mcpConfigPath) ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => openPathInEditor((skillConfigPath ?? mcpConfigPath)!, cwd)}
              >
                <FileTextIcon className="size-3.5" />
                Open config
              </Button>
            ) : null}
            {isLocalMachine && openPath ? (
              <>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => revealPathInFileManager(openPath)}
                >
                  <FolderIcon className="size-3.5" />
                  Reveal in folder
                </Button>
                <Button size="xs" onClick={() => openPathInEditor(openPath, cwd)}>
                  <ExternalLinkIcon className="size-3.5" />
                  Open path
                </Button>
              </>
            ) : null}
          </DialogFooter>
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

/** A count the provider capped at our page size is a floor, not a total. */
function formatSectionTotal(total: number, isTruncated: boolean | undefined): string {
  return isTruncated ? `${total}+` : String(total);
}

function ExtensionPreviewSection({
  title,
  environmentId,
  isTruncated,
  previewLimit,
  items,
  totalCount,
  emptyLabel,
  statusMessage,
  loadLabel,
  isLoading,
  onLoad,
  filterText,
  onSelect,
  panelId,
  browseLabel,
  browseAvailable,
  onBrowse,
}: {
  title: string;
  environmentId: EnvironmentId | null;
  isTruncated?: boolean | undefined;
  previewLimit?: number | undefined;
  items: ReadonlyArray<ExtensionItem>;
  totalCount: number;
  emptyLabel: string;
  statusMessage?: string | undefined;
  loadLabel?: string | undefined;
  isLoading?: boolean | undefined;
  onLoad?: (() => void) | undefined;
  filterText: string;
  onSelect: (item: ExtensionItem) => void;
  panelId: string;
  browseLabel: string;
  /** The Browse dialog has content beyond the visible items (e.g. an uninstalled catalog). */
  browseAvailable?: boolean | undefined;
  onBrowse: () => void;
}) {
  const isFiltering = filterText.trim().length > 0;
  const visibleItems = items.slice(0, previewLimit ?? EXTENSION_SECTION_PREVIEW_LIMIT);
  const hiddenCount = Math.max(0, items.length - visibleItems.length);

  return (
    <SettingsGroup id={panelId} role="tabpanel" className="min-w-0 overflow-hidden">
      <div className="flex min-h-9 items-center justify-between gap-3 border-b border-group-divider px-3.5 py-1.5">
        <div className="min-w-0 text-xs text-muted-foreground">
          {totalCount > 0
            ? isFiltering
              ? `${items.length} matching, ${formatSectionTotal(totalCount, isTruncated)} total`
              : `${formatSectionTotal(totalCount, isTruncated)} ${title.toLowerCase()}`
            : title}
        </div>
        {isLoading ? (
          <span className="inline-flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
            <LoaderIcon className="size-3 animate-spin" />
            Loading
          </span>
        ) : totalCount > 0 && visibleItems.length !== items.length ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {visibleItems.length}/{items.length}
          </span>
        ) : null}
      </div>
      {visibleItems.length > 0 ? (
        <>
          {/* Two columns: skills and apps are short-titled and numerous, so a single column is
              mostly empty space and twice the scrolling. */}
          <div className="grid lg:grid-cols-2">
            {visibleItems.map((item) => (
              <button
                key={`${item.kind}:${item.id}`}
                className={cn(
                  GROUP_GRID_CELL_CLASS,
                  "group flex min-h-12 w-full min-w-0 items-center gap-2.5 px-3.5 py-2 text-left transition-colors hover:bg-foreground/[0.03] focus-ring",
                )}
                onClick={() => onSelect(item)}
                type="button"
              >
                <ExtensionItemGlyph item={item} environmentId={environmentId} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13.5px] font-medium text-foreground">
                    {item.title}
                  </div>
                  {item.detail ? (
                    <div className="truncate text-xs text-muted-foreground">{item.detail}</div>
                  ) : null}
                </div>
                <ExtensionItemBadges item={item} />
                <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/45 transition-colors group-hover:text-muted-foreground" />
              </button>
            ))}
          </div>
          {items.length > 0 ? (
            <button
              className="w-full border-t border-group-divider px-3.5 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.03] hover:text-foreground focus-ring"
              onClick={onBrowse}
              type="button"
            >
              {hiddenCount > 0 ? `${browseLabel} (${hiddenCount} more)` : browseLabel}
            </button>
          ) : null}
        </>
      ) : (
        <div className="px-3.5 py-2.5">
          <EmptyList label={isFiltering && totalCount > 0 ? "No matches." : emptyLabel} />
          {statusMessage && !isFiltering ? (
            <div className="mt-1 text-[11px] text-muted-foreground">{statusMessage}</div>
          ) : null}
          {loadLabel && !isFiltering ? (
            <Button
              size="xs"
              variant="outline"
              className="mt-2"
              disabled={isLoading}
              onClick={onLoad}
            >
              {isLoading ? (
                <LoaderIcon className="size-3.5 animate-spin" />
              ) : (
                <RefreshCwIcon className="size-3.5" />
              )}
              {loadLabel}
            </Button>
          ) : null}
          {totalCount > 0 || browseAvailable ? (
            <Button size="xs" variant="outline" className="mt-2" onClick={onBrowse}>
              {browseLabel}
            </Button>
          ) : null}
        </div>
      )}
    </SettingsGroup>
  );
}

const EXTENSION_BROWSER_FILTER_OPTIONS: ReadonlyArray<{
  readonly value: ExtensionBrowserFilter;
  readonly label: string;
}> = [
  { value: "all", label: "All" },
  { value: "enabled", label: "Enabled" },
  { value: "disabled", label: "Disabled" },
  { value: "installed", label: "Installed" },
  { value: "needs-auth", label: "Needs auth" },
  { value: "official", label: "Official" },
  { value: "local", label: "Local" },
];

const EXTENSION_BROWSER_SORT_OPTIONS: ReadonlyArray<{
  readonly value: ExtensionBrowserSort;
  readonly label: string;
}> = [
  { value: "recommended", label: "Recommended" },
  { value: "bundle", label: "Bundle" },
  { value: "name", label: "Name" },
  { value: "status", label: "Status" },
  { value: "category", label: "Category" },
];

function defaultExtensionBrowserSort(section: ExtensionSectionConfig | null): ExtensionBrowserSort {
  return section?.key === "skills" ? "bundle" : "recommended";
}

function groupExtensionItems(
  items: ReadonlyArray<ExtensionItem>,
  sort: ExtensionBrowserSort,
): ReadonlyArray<{
  readonly key: string;
  readonly label: string;
  readonly items: ReadonlyArray<ExtensionItem>;
}> {
  const groups = new Map<string, ExtensionItem[]>();
  for (const item of items) {
    const key = extensionItemGroupKey(item, sort);
    const existing = groups.get(key);
    if (existing) {
      existing.push(item);
    } else {
      groups.set(key, [item]);
    }
  }

  return [...groups.entries()].map(([key, groupItems]) => ({
    key,
    label: groupItems[0] ? extensionItemGroupLabel(groupItems[0]) : key,
    items: groupItems,
  }));
}

function ExtensionItemGlyph({
  item,
  environmentId,
  sizeClassName = "size-4",
  containerClassName,
}: {
  item: ExtensionItem;
  environmentId: EnvironmentId | null;
  sizeClassName?: string;
  /**
   * Footprint for the plain kind glyph, so it lines up with artwork of the same
   * size. Never a tile: only a vendor's own artwork brings one.
   */
  containerClassName?: string | undefined;
}) {
  const glyphClassName = containerClassName
    ? "size-5 shrink-0 text-muted-foreground/60"
    : `${sizeClassName} shrink-0 text-muted-foreground/45`;
  const fallbackClassName = glyphClassName;
  const fallback =
    item.kind === "skill" ? (
      <FileTextIcon className={fallbackClassName} />
    ) : item.kind === "mcp" ? (
      <DatabaseIcon className={fallbackClassName} />
    ) : item.kind === "app" ? (
      <BotIcon className={fallbackClassName} />
    ) : (
      <PlugIcon className={fallbackClassName} />
    );

  const wrappedFallback = containerClassName ? (
    <span className={containerClassName}>{fallback}</span>
  ) : (
    fallback
  );

  // Apps publish a remote logo and nothing else, so they take the same path plugin artwork does.
  if (item.kind === "app") {
    return (
      <PluginIcon
        environmentId={environmentId}
        iconUrl={item.app.iconUrl}
        fallback={wrappedFallback}
        sizeClassName={sizeClassName}
      />
    );
  }
  if (item.kind !== "plugin") return wrappedFallback;
  return (
    <PluginIcon
      environmentId={environmentId}
      iconUrl={item.plugin.iconUrl}
      iconPath={item.plugin.iconPath}
      fallback={wrappedFallback}
      sizeClassName={sizeClassName}
    />
  );
}

/** Row subtitle for an installed plugin: its own words when it has them, its provenance otherwise. */
function installedPluginDetail(plugin: ProviderExtensionPlugin): string | undefined {
  return (
    optionalDetail([plugin.description]) ??
    optionalDetail([
      plugin.version ? `v${plugin.version}` : undefined,
      plugin.marketplaceName ?? plugin.remoteMarketplaceName,
      plugin.scope,
      plugin.source,
    ])
  );
}

/**
 * A cell in a two-column group list (installed plugins, apps): an inset hairline
 * above every cell but the first (the first two, once they sit side by side),
 * and a hairline between the columns.
 */
const GROUP_GRID_CELL_CLASS =
  "relative not-first:before:pointer-events-none not-first:before:absolute not-first:before:top-0 not-first:before:right-3.5 not-first:before:left-3.5 not-first:before:h-px not-first:before:bg-group-divider lg:nth-2:before:hidden lg:odd:after:pointer-events-none lg:odd:after:absolute lg:odd:after:top-2.5 lg:odd:after:right-0 lg:odd:after:bottom-2.5 lg:odd:after:w-px lg:odd:after:bg-group-divider";

/**
 * Installed plugins as rows rather than a strip of logos. The strip answered "what do I have" but
 * nothing else, so enabling or disabling one meant opening it first.
 */
function InstalledPluginRow({
  item,
  environmentId,
  isBusy,
  onSelect,
  onToggle,
}: {
  item: Extract<ExtensionItem, { kind: "plugin" }>;
  environmentId: EnvironmentId | null;
  isBusy: boolean;
  onSelect: (item: ExtensionItem) => void;
  onToggle: (item: Extract<ExtensionItem, { kind: "plugin" }>, nextEnabled: boolean) => void;
}) {
  const enabled = item.plugin.enabled !== false;
  const detail = installedPluginDetail(item.plugin);
  const providerName = providerTitle(item.provider);

  return (
    <div
      className={cn(
        GROUP_GRID_CELL_CLASS,
        "group flex min-h-12 min-w-0 items-center gap-2.5 px-3.5 py-2",
      )}
    >
      <button
        type="button"
        className="-mx-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-sm px-1 py-0.5 text-left transition-colors hover:text-foreground focus-ring"
        onClick={() => onSelect(item)}
      >
        <PluginIcon
          environmentId={environmentId}
          iconUrl={item.plugin.iconUrl}
          iconPath={item.plugin.iconPath}
          sizeClassName="size-[18px]"
          fallback={<PlugIcon className="size-[18px] shrink-0 text-muted-foreground/60" />}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium text-foreground">
            {item.title}
          </span>
          {detail ? (
            <span className="block truncate text-xs text-muted-foreground">{detail}</span>
          ) : null}
        </span>
      </button>
      {item.plugin.projectOverride === true ? (
        <Badge size="sm" variant="outline" className="shrink-0">
          This project
        </Badge>
      ) : null}
      <span
        className="flex shrink-0 items-center text-muted-foreground"
        title={providerName}
        role="img"
        aria-label={providerName}
      >
        <ExtensionAccountIcon provider={item.provider} className="size-3.5" />
      </span>
      <Switch
        size="sm"
        checked={enabled}
        disabled={isBusy}
        aria-label={`${enabled ? "Disable" : "Enable"} ${item.title}`}
        onCheckedChange={(checked) => onToggle(item, Boolean(checked))}
      />
      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/45 transition-colors group-hover:text-muted-foreground" />
    </div>
  );
}

/**
 * Displays a provider's estimated eager customization footprint against its
 * hard token cap (Antigravity's 20,000-token eager tool and skill budget), with
 * a clear warning when approaching or exceeding the limit.
 */
function CustomizationBudgetStrip({
  provider,
  budget,
}: {
  provider: ProviderExtensionProviderInventory;
  budget: ProviderExtensionCustomizationBudget;
}) {
  const ratio = budget.limitTokens > 0 ? budget.estimatedTokens / budget.limitTokens : 0;
  const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const isOver = budget.status === "over";
  const isWarning = budget.status === "warning";
  const scopeLabel = budget.scope === "project" ? "This project" : "All projects";
  const valueTone = isOver
    ? "text-destructive"
    : isWarning
      ? "text-warning-foreground"
      : "text-muted-foreground";
  const fillTone = isOver ? "bg-destructive" : isWarning ? "bg-warning" : "bg-foreground/45";
  const showContributors =
    budget.topContributors.length > 0 &&
    (budget.status !== "ok" || (budget.topContributors[0]?.tokens ?? 0) >= 1_000);

  return (
    <SettingsGroup
      className="space-y-2 px-3.5 py-2.5"
      data-testid="extensions-customization-budget"
      data-budget-status={budget.status}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <ExtensionAccountIcon provider={provider} className="size-3.5 text-muted-foreground" />
          <span className="truncate text-[13px] font-medium text-foreground">
            {providerTitle(provider)} tool &amp; skill budget
          </span>
          <span className="shrink-0 text-xs text-muted-foreground" aria-hidden="true">
            ·
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{scopeLabel}</span>
        </div>
        <span className={cn("shrink-0 font-mono text-[11px] tabular-nums", valueTone)}>
          ~{formatTokenCount(budget.estimatedTokens)} / {formatTokenCount(budget.limitTokens)}{" "}
          tokens ({percent}%)
        </span>
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10"
        role="progressbar"
        aria-label={`${providerTitle(provider)} customization budget`}
        aria-valuemin={0}
        aria-valuemax={budget.limitTokens}
        aria-valuenow={budget.estimatedTokens}
      >
        <div
          className={cn("h-full rounded-full transition-[width]", fillTone)}
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
        {budget.segments.map((segment, index) => (
          <span key={segment.id} className="inline-flex items-center gap-1 tabular-nums">
            {index > 0 ? <span aria-hidden="true">·</span> : null}
            <span>{segment.label}</span>
            <span className="font-mono text-[11px]">~{formatTokenCount(segment.tokens)}</span>
          </span>
        ))}
        {budget.unmeasuredMcpServers && budget.unmeasuredMcpServers > 0 ? (
          <span className="inline-flex items-center gap-1">
            <span aria-hidden="true">·</span>
            <span>
              +{budget.unmeasuredMcpServers} unmeasured{" "}
              {budget.unmeasuredMcpServers === 1 ? "MCP server" : "MCP servers"}
            </span>
          </span>
        ) : null}
      </div>
      {isOver || isWarning ? (
        <p className={cn("text-xs", isOver ? "text-destructive" : "text-foreground")}>
          {isOver
            ? "Over Antigravity's 20k-token eager limit. Antigravity drops its largest MCP tools when over budget; disable unused plugins or skills for this project."
            : "Near Antigravity's 20k-token eager limit. Disable unused plugins or skills for this project so MCP tools stay available."}
        </p>
      ) : null}
      {showContributors ? (
        <div className="truncate text-xs text-muted-foreground">
          Largest:{" "}
          {budget.topContributors.slice(0, 3).map((contributor, index) => (
            <span key={`${contributor.kind}:${contributor.id}`} className="tabular-nums">
              {index > 0 ? ", " : ""}
              {contributor.label}{" "}
              <span className="font-mono text-[11px]">
                (~{formatTokenCount(contributor.tokens)})
              </span>
            </span>
          ))}
        </div>
      ) : null}
    </SettingsGroup>
  );
}

function InstalledPluginsList({
  items,
  environmentId,
  busyPluginId,
  emptyLabel = "No plugins installed.",
  onSelect,
  onToggle,
}: {
  items: ReadonlyArray<Extract<ExtensionItem, { kind: "plugin" }>>;
  environmentId: EnvironmentId | null;
  busyPluginId: string | null;
  emptyLabel?: string;
  onSelect: (item: ExtensionItem) => void;
  onToggle: (item: Extract<ExtensionItem, { kind: "plugin" }>, nextEnabled: boolean) => void;
}) {
  if (items.length === 0) {
    return (
      <SettingsGroup className="px-3.5 py-3">
        <EmptyList label={emptyLabel} />
      </SettingsGroup>
    );
  }

  return (
    <SettingsGroup className="grid lg:grid-cols-2">
      {items.map((item) => (
        <InstalledPluginRow
          key={`${item.provider.instanceId}:${item.id}`}
          item={item}
          environmentId={environmentId}
          isBusy={busyPluginId === item.plugin.id}
          onSelect={onSelect}
          onToggle={onToggle}
        />
      ))}
    </SettingsGroup>
  );
}

function InstalledPluginsSkeleton() {
  return (
    <SettingsGroup
      className="grid lg:grid-cols-2"
      aria-hidden="true"
      data-testid="extensions-installed-plugins-skeleton"
    >
      {["first", "second", "third", "fourth"].map((key) => (
        <div
          key={key}
          className={cn(GROUP_GRID_CELL_CLASS, "flex min-h-12 items-center gap-2.5 px-3.5 py-2")}
        >
          <Skeleton className="size-4 shrink-0 rounded-sm" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className="h-3 w-28 max-w-full rounded-full" />
            <Skeleton className="h-2.5 w-40 max-w-full rounded-full" />
          </div>
          <Skeleton className="h-4 w-8 rounded-full" />
        </div>
      ))}
    </SettingsGroup>
  );
}

function SkillListSkeleton() {
  return (
    <div aria-hidden="true" data-testid="extensions-skills-skeleton">
      {["first-skill", "second-skill", "third-skill", "fourth-skill"].map((rowKey) => (
        <div
          key={rowKey}
          className="flex min-h-11 items-center gap-2.5 border-t border-group-divider px-3.5 py-2.5 first:border-t-0"
        >
          <Skeleton className="size-3.5 shrink-0 rounded-sm" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Skeleton className="h-3 w-28 max-w-full rounded-full" />
            <Skeleton className="h-2.5 w-48 max-w-full rounded-full" />
          </div>
          <Skeleton className="h-4 w-8 rounded-full" />
        </div>
      ))}
    </div>
  );
}

function ConnectionsTableSkeleton() {
  return (
    <div aria-hidden="true" data-testid="extensions-connections-skeleton">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 border-b border-group-divider pb-1.5 sm:grid-cols-[minmax(0,1fr)_9rem_10rem]">
        <Skeleton className="h-2.5 w-20 max-w-full rounded-full" />
        <Skeleton className="hidden h-2.5 w-10 max-w-full rounded-full sm:block" />
        <Skeleton className="h-2.5 w-12 max-w-full rounded-full" />
      </div>
      {["first-connection", "second-connection"].map((rowKey) => (
        <div
          key={rowKey}
          className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-group-divider py-2 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_9rem_10rem]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Skeleton className="size-3.5 shrink-0 rounded-sm" />
            <Skeleton className="h-3 w-32 max-w-full rounded-full" />
          </span>
          <Skeleton className="hidden h-3 w-20 max-w-full rounded-full sm:block" />
          <Skeleton className="h-3 w-16 max-w-full rounded-full" />
        </div>
      ))}
    </div>
  );
}

interface ExtensionAttentionEntry {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly item?: ExtensionItem | undefined;
}

/** Things that are broken or half-configured, above the fold instead of inside a collapsed panel. */
function NeedsAttention({
  entries,
  onSelect,
}: {
  entries: ReadonlyArray<ExtensionAttentionEntry>;
  onSelect: (item: ExtensionItem) => void;
}) {
  if (entries.length === 0) return null;

  return (
    <section className="space-y-2">
      <h3 className="px-1 text-[13px] font-medium text-foreground">Needs attention</h3>
      <SettingsGroup className="overflow-hidden">
        {entries.map((entry) => {
          const body = (
            <>
              <KeyRoundIcon className="size-3.5 shrink-0 text-warning-foreground/80" />
              <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">
                {entry.title}
              </span>
              <span className="min-w-0 truncate text-xs text-muted-foreground">{entry.detail}</span>
            </>
          );
          return entry.item ? (
            <button
              key={entry.key}
              type="button"
              className={cn(
                SETTINGS_GROUP_ROW_CLASS,
                "flex w-full min-w-0 items-center gap-2 px-3.5 py-2 text-left transition-colors hover:bg-foreground/[0.03] focus-ring",
              )}
              onClick={() => entry.item && onSelect(entry.item)}
            >
              {body}
              <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/45" />
            </button>
          ) : (
            <div
              key={entry.key}
              className={cn(
                SETTINGS_GROUP_ROW_CLASS,
                "flex min-w-0 items-center gap-2 px-3.5 py-2",
              )}
            >
              {body}
            </div>
          );
        })}
      </SettingsGroup>
    </section>
  );
}

interface ExtensionHookRow {
  readonly provider: ProviderExtensionProviderInventory;
  readonly hook: ProviderExtensionHook;
}

const HOOK_SOURCE_LABELS: Readonly<Record<string, string>> = {
  user: "User settings",
  project: "Project settings",
  local: "Local settings",
  system: "System",
  sessionFlags: "Session",
};

function hookSourceLabel(hook: ProviderExtensionHook): string {
  if (hook.source === "plugin") {
    const plugin = hook.pluginId?.split("@")[0];
    return plugin ? `${plugin} plugin` : "Plugin";
  }
  return (
    HOOK_SOURCE_LABELS[hook.source] ??
    (/managed|mdm|cloud/i.test(hook.source) ? "Managed" : hook.source)
  );
}

/** Why a listed hook will not run, if it will not. */
function hookInactiveLabel(hook: ProviderExtensionHook): string | null {
  if (hook.enabled === false) return "Off";
  if (hook.trustStatus === "untrusted") return "Not trusted";
  if (hook.trustStatus === "modified") return "Changed since trusted";
  return null;
}

/**
 * Hooks are provider config rather than something Threadlines installs, so the list is read-only:
 * what fires it, what it runs, and which file it lives in (on hover).
 */
function HooksList({ rows }: { rows: ReadonlyArray<ExtensionHookRow> }) {
  if (rows.length === 0) {
    return <div className="py-2 text-xs text-muted-foreground">No hooks match the search.</div>;
  }
  return (
    <div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 border-b border-group-divider pb-1.5 text-[11.5px] font-medium text-muted-foreground sm:grid-cols-[12rem_minmax(0,1fr)_10rem]">
        <span>Event</span>
        <span className="hidden sm:block">Runs</span>
        <span>Set in</span>
      </div>
      {rows.map(({ provider, hook }) => {
        const inactive = hookInactiveLabel(hook);
        return (
          <div
            key={`${provider.instanceId}:${hook.key}`}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-group-divider py-2 first:border-t-0 sm:grid-cols-[12rem_minmax(0,1fr)_10rem]"
            title={hook.sourcePath}
          >
            <span className="min-w-0">
              <span className="block truncate font-mono text-xs text-foreground">{hook.event}</span>
              {hook.matcher ? (
                <span className="block truncate text-[11px] text-muted-foreground">
                  {hook.matcher}
                </span>
              ) : null}
            </span>
            <span className="hidden min-w-0 truncate font-mono text-[11px] text-muted-foreground sm:block">
              {hook.command ?? hook.handler}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-foreground/90">
              <ExtensionAccountIcon provider={provider} />
              <span className="truncate">{hookSourceLabel(hook)}</span>
              {inactive ? (
                <Badge size="sm" variant="outline">
                  {inactive}
                </Badge>
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * One table over every provider's MCP servers. The origin column is the point: a connection that
 * arrived with a plugin should say so and lead back to it, rather than looking hand-configured.
 */
function ConnectionsTable({
  items,
  environmentId,
  isLoading,
  busyMcpKey,
  emptyLabel = "No connections configured.",
  onSelect,
  onToggle,
}: {
  items: ReadonlyArray<ExtensionItem>;
  environmentId: EnvironmentId | null;
  isLoading: boolean;
  busyMcpKey?: string | null | undefined;
  emptyLabel?: string;
  onSelect: (item: ExtensionItem) => void;
  onToggle?: (item: Extract<ExtensionItem, { kind: "mcp" }>, nextEnabled: boolean) => void;
}) {
  if (items.length === 0) {
    // Do not assert emptiness while the inventory is still arriving.
    return isLoading ? (
      <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
        <LoaderIcon className="size-3.5 animate-spin" />
        Reading connections
      </div>
    ) : (
      <div className="py-2 text-xs text-muted-foreground">{emptyLabel}</div>
    );
  }

  return (
    <div>
      {/* Type folds away below sm: three fixed columns starve the name column on a phone. */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 border-b border-group-divider pb-1.5 text-[11.5px] font-medium text-muted-foreground sm:grid-cols-[minmax(0,1fr)_9rem_10rem]">
        <span>Connection</span>
        <span className="hidden sm:block">Type</span>
        <span>Status</span>
      </div>
      {items.map((item) => {
        if (item.kind !== "mcp") return null;
        const origin = item.server.origin;
        const needsAuth = extensionItemNeedsAuth(item);
        const rowKey = `${item.provider.instanceId}:${item.id}`;
        const canToggle = item.server.canToggle === true && onToggle !== undefined;
        const enabled = item.server.enabled !== false;
        return (
          <div key={rowKey} className="border-t border-group-divider py-1 first:border-t-0">
            <div className="-mx-1.5 grid w-[calc(100%+0.75rem)] grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-md px-1.5 py-1 transition-colors hover:bg-accent/40 sm:grid-cols-[minmax(0,1fr)_9rem_10rem]">
              <button
                type="button"
                className="flex min-w-0 items-center gap-2 rounded-sm text-left focus-ring sm:col-span-2 sm:grid sm:grid-cols-[minmax(0,1fr)_9rem] sm:gap-3"
                onClick={() => onSelect(item)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {/* The type column is hidden on a phone, so the provider mark rides with the name. */}
                  <span className="sm:hidden">
                    <ExtensionAccountIcon provider={item.provider} />
                  </span>
                  <ExtensionItemGlyph item={item} environmentId={environmentId} />
                  <span className="min-w-0">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-xs text-foreground">{item.title}</span>
                      {item.server.projectOverride === true ? (
                        <Badge size="sm" variant="outline" className="shrink-0">
                          This project
                        </Badge>
                      ) : null}
                      {item.server.loadBeforeFirstTurn === true &&
                      enabled &&
                      item.server.status !== "Needs auth" ? (
                        <Badge size="sm" variant="outline" className="shrink-0">
                          Turn 1
                        </Badge>
                      ) : null}
                    </span>
                    {origin?.kind === "plugin" ? (
                      <span className="block truncate text-[11px] text-muted-foreground">
                        Provided by the {origin.pluginName ?? origin.pluginId} plugin
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="hidden min-w-0 flex-col gap-0.5 sm:flex">
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-foreground/90">
                    <ExtensionAccountIcon provider={item.provider} />
                    <span className="truncate">{providerTitle(item.provider)}</span>
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5">
                    {item.server.transport ? (
                      <span className="truncate font-mono text-[11px] text-muted-foreground">
                        {item.server.transport}
                      </span>
                    ) : null}
                    {origin?.kind === "plugin" ? (
                      <Badge size="sm" variant="outline">
                        Plugin
                      </Badge>
                    ) : null}
                  </span>
                </span>
              </button>
              <span className="flex min-w-0 items-center justify-between gap-2">
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate rounded-sm text-left focus-ring"
                  onClick={() => onSelect(item)}
                >
                  {needsAuth ? (
                    <Badge size="sm" variant="warning">
                      Needs auth
                    </Badge>
                  ) : (
                    <span className="truncate text-[11px] text-muted-foreground">
                      {item.server.status ?? "Ready"}
                    </span>
                  )}
                </button>
                {canToggle ? (
                  <Switch
                    size="sm"
                    checked={enabled}
                    disabled={busyMcpKey === rowKey}
                    aria-label={`${enabled ? "Disable" : "Enable"} ${item.title}`}
                    onCheckedChange={(checked) => onToggle(item, Boolean(checked))}
                  />
                ) : null}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Marketplaces sit between installed plugins and the catalog, because they are what turns one into
 * the other. Provider-managed catalogs are shown but not removable.
 */
function MarketplacesBlock({
  provider,
  cwd,
  onMutated,
}: {
  provider: ProviderExtensionProviderInventory;
  cwd: string;
  onMutated: (change: ExtensionInventoryChange) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const providersApi = useScopedProvidersApi();
  const [isAdding, setIsAdding] = useState(false);
  const [source, setSource] = useState("");

  const run = useCallback(
    async (label: string, action: () => Promise<string | undefined>) => {
      setBusy(label);
      try {
        const message = await action();
        toastManager.add({
          type: "success",
          title: label,
          description: message ?? "Done.",
        });
        // Removing or refreshing a marketplace can change installed plugins, and with them MCP.
        await onMutated({
          providerInstanceId: String(provider.instanceId),
          affectsConnections: true,
        });
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: extensionActionFailureTitle(label),
            error,
          }),
        );
      } finally {
        setBusy(null);
      }
    },
    [onMutated, provider.instanceId],
  );

  const baseInput = {
    ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
    providerInstanceId: provider.instanceId,
  };

  return (
    <section className="space-y-2 border-t border-group-divider pt-3 first:border-t-0 first:pt-0">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[11.5px] font-medium text-muted-foreground">
          <ExtensionAccountIcon provider={provider} />
          {providerTitle(provider)}
        </h3>
        <div className="flex gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            onClick={() =>
              void run("Update marketplaces", async () => {
                const result = await providersApi().refreshExtensionPluginMarketplaces(baseInput);
                return result.errors?.length
                  ? result.errors.join(" ")
                  : (result.refreshedMarketplaces?.join(", ") ?? result.output);
              })
            }
          >
            {busy === "Update marketplaces" ? (
              <LoaderIcon className="size-3.5 animate-spin" />
            ) : (
              <RefreshCwIcon className="size-3.5" />
            )}
            Update all
          </Button>
          {providerSupportsPluginMarketplaces(provider) ? (
            <Button size="xs" variant="outline" onClick={() => setIsAdding((value) => !value)}>
              <PackagePlusIcon className="size-3.5" />
              Add
            </Button>
          ) : null}
        </div>
      </div>
      {isAdding && providerSupportsPluginMarketplaces(provider) ? (
        <div className="flex gap-2">
          <Input
            nativeInput
            value={source}
            placeholder="Git URL, owner/repo, or local path"
            aria-label="Marketplace source"
            onChange={(event) => setSource(event.currentTarget.value)}
          />
          <Button
            size="xs"
            disabled={busy !== null || source.trim().length === 0}
            onClick={() =>
              void run("Add marketplace", async () => {
                const result = await providersApi().addExtensionMarketplace({
                  ...baseInput,
                  source: source.trim(),
                });
                setSource("");
                setIsAdding(false);
                return result.message ?? `Added ${result.name ?? source.trim()}.`;
              })
            }
          >
            Add
          </Button>
        </div>
      ) : null}
      {provider.marketplaces.length === 0 ? (
        <div className="text-xs text-muted-foreground">No marketplaces configured.</div>
      ) : (
        <div>
          {provider.marketplaces.map((marketplace) => (
            <div
              key={marketplace.name}
              className="flex min-w-0 items-center gap-3 border-t border-group-divider py-2 first:border-t-0"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs text-foreground">
                  {marketplace.displayName ?? marketplace.name}
                </div>
                <div className="truncate font-mono text-[11px] text-muted-foreground">
                  {[
                    marketplace.remote ? "remote catalog" : marketplace.source,
                    marketplace.pluginCount !== undefined
                      ? `${marketplace.pluginCount} plugins`
                      : undefined,
                    marketplace.installedPluginCount
                      ? `${marketplace.installedPluginCount} installed`
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                {marketplace.loadError ? (
                  <div className="truncate text-[11px] text-destructive">
                    {marketplace.loadError}
                  </div>
                ) : null}
              </div>
              {marketplace.removable ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(`Remove ${marketplace.name}`, async () => {
                      const confirmed = await ensureLocalApi().dialogs.confirm(
                        `Remove ${marketplace.name}?`,
                      );
                      if (!confirmed) return "Cancelled.";
                      await providersApi().removeExtensionMarketplace({
                        ...baseInput,
                        name: marketplace.name,
                      });
                      return `Removed ${marketplace.name}.`;
                    })
                  }
                >
                  <PackageMinusIcon className="size-3.5" />
                  Remove
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ExtensionBrowserItemRow({
  item,
  groupLabel,
  environmentId,
  showProvider,
  onSelect,
}: {
  item: ExtensionItem;
  groupLabel?: string | undefined;
  environmentId: EnvironmentId | null;
  showProvider: boolean;
  onSelect: (item: ExtensionItem) => void;
}) {
  return (
    <button
      type="button"
      className="group grid min-h-12 w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-accent/45 focus-ring"
      onClick={() => onSelect(item)}
    >
      {/* Catalog rows are two lines tall, so the artwork carries the row rather than
          sitting in it as an afterthought. */}
      <ExtensionItemGlyph
        item={item}
        environmentId={environmentId}
        sizeClassName="size-8"
        containerClassName="inline-flex size-8 items-center justify-center"
      />
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <div className="truncate text-xs font-medium text-foreground">{item.title}</div>
          {groupLabel ? (
            <span className="hidden max-w-44 shrink-0 truncate rounded-sm bg-muted/45 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground sm:inline-block">
              {groupLabel}
            </span>
          ) : null}
        </div>
        {item.detail ? (
          <div className="truncate text-[11px] text-muted-foreground">{item.detail}</div>
        ) : null}
      </div>
      <ExtensionItemBadges item={item} showProvider={showProvider} />
      <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/45 transition-colors group-hover:text-muted-foreground" />
    </button>
  );
}

function ExtensionBrowserDialog({
  section,
  providerLabel,
  initialQuery,
  environmentId,
  onClose,
  onSelect,
}: {
  section: ExtensionSectionConfig | null;
  providerLabel: string;
  initialQuery: string;
  environmentId: EnvironmentId | null;
  onClose: () => void;
  onSelect: (item: ExtensionItem) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ExtensionBrowserFilter>("all");
  const [sort, setSort] = useState<ExtensionBrowserSort>("recommended");
  const [visibleLimit, setVisibleLimit] = useState(EXTENSION_BROWSER_PAGE_SIZE);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showEntireCatalog, setShowEntireCatalog] = useState(false);
  const sortOptions = useMemo(
    () =>
      EXTENSION_BROWSER_SORT_OPTIONS.filter(
        (option) => option.value !== "bundle" || section?.key === "skills",
      ),
    [section?.key],
  );

  useEffect(() => {
    setQuery(initialQuery);
    setFilter("all");
    setSort(defaultExtensionBrowserSort(section));
    setVisibleLimit(EXTENSION_BROWSER_PAGE_SIZE);
    setCollapsedGroups({});
    setShowEntireCatalog(false);
  }, [initialQuery, section?.key]);

  const browseSourceItems = section?.browseItems ?? section?.items ?? [];
  const spansProviders =
    new Set(browseSourceItems.map((item) => String(item.provider.instanceId))).size > 1;
  const matchingItems = useMemo(
    () => filterExtensionItems(browseSourceItems, query),
    [browseSourceItems, query],
  );
  // Curation is only the opening view. Any explicit refinement — a search or a filter — means the
  // user asked for something specific, and answering it from a 50-item slice would be a lie.
  const isCurated =
    section?.key === "plugins" &&
    !showEntireCatalog &&
    filter === "all" &&
    shouldCuratePluginBrowse(browseSourceItems.length, query);
  const searchedItems = useMemo(
    () =>
      isCurated
        ? selectCuratedPlugins(matchingItems, (item) => ({
            providerId: String(item.provider.instanceId),
            ...(item.kind === "plugin"
              ? {
                  featured: item.plugin.featured,
                  installed: item.plugin.installed,
                  installCount: item.plugin.installCount,
                }
              : {}),
          }))
        : matchingItems,
    [isCurated, matchingItems],
  );
  // Counts describe the whole catalog, not the slice on screen: "Installed 0" while you have 18
  // installed reads as a fact about your machine rather than about this list.
  const filterCounts = useMemo(
    () =>
      Object.fromEntries(
        EXTENSION_BROWSER_FILTER_OPTIONS.map((option) => [
          option.value,
          matchingItems.filter((item) => extensionItemMatchesBrowserFilter(item, option.value))
            .length,
        ]),
      ) as Record<ExtensionBrowserFilter, number>,
    [matchingItems],
  );
  const browserItems = useMemo(() => {
    const filtered = searchedItems.filter((item) =>
      extensionItemMatchesBrowserFilter(item, filter),
    );
    // "Recommended" over plugins means the same cross-provider ranking whether you are looking at
    // the opening slice or the whole catalog. Other sections have no popularity signal, so they
    // keep the triage order that puts problems first.
    if (sort !== "recommended") return sortExtensionItems(filtered, sort);
    if (section?.key !== "plugins") return sortExtensionItems(filtered, sort);
    return isCurated
      ? filtered
      : rankPluginsAcrossProviders(filtered, (item) => ({
          providerId: String(item.provider.instanceId),
          ...(item.kind === "plugin"
            ? {
                featured: item.plugin.featured,
                installed: item.plugin.installed,
                installCount: item.plugin.installCount,
              }
            : {}),
        }));
  }, [filter, isCurated, searchedItems, section?.key, sort]);
  const browserStatusLine = extensionBrowserStatusLine({
    providerLabel,
    sectionTitle: section?.title ?? "",
    visibleCount: browserItems.length,
    totalCount: browseSourceItems.length,
    isCurated,
    isLoading: section?.isLoading === true,
    hasError: section?.loadFailed === true,
  });
  const visibleItems = browserItems.slice(0, visibleLimit);
  const groups = useMemo(() => groupExtensionItems(visibleItems, sort), [sort, visibleItems]);
  const renderGroups =
    section?.key === "skills" && sort === "bundle"
      ? groups.length > 0
      : shouldRenderExtensionBrowserGroups(groups, sort);
  const hiddenCount = Math.max(0, browserItems.length - visibleItems.length);
  const nextVisibleCount = Math.min(EXTENSION_BROWSER_PAGE_SIZE, hiddenCount);
  const hasActiveRefinement =
    query.trim().length > 0 || filter !== "all" || sort !== defaultExtensionBrowserSort(section);

  const toggleGroup = useCallback((groupKey: string) => {
    setCollapsedGroups((current) => ({ ...current, [groupKey]: !current[groupKey] }));
  }, []);

  return (
    <Dialog
      open={section !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {section ? (
        <DialogPopup className="max-h-[min(86vh,54rem)] max-w-5xl overflow-hidden">
          <DialogHeader className="shrink-0 border-b border-border/70">
            <div className="flex min-w-0 items-start gap-3 pr-8">
              <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-5">
                {section.icon}
              </span>
              <div className="min-w-0 space-y-1">
                <DialogTitle className="truncate text-base">
                  Browse {section.key === "plugins" ? "plugins" : section.title.toLowerCase()}
                </DialogTitle>
                <DialogDescription className="flex items-center gap-1.5">
                  {browserStatusLine.state === "loading" ? (
                    <LoaderIcon className="size-3 shrink-0 animate-spin" />
                  ) : null}
                  {browserStatusLine.text}
                </DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <div className="shrink-0 space-y-3 border-b border-border/70 bg-muted/15 px-6 py-4">
            <div className="grid gap-2 lg:grid-cols-[minmax(14rem,1fr)_12rem]">
              <div className="relative min-w-0">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/60" />
                <Input
                  nativeInput
                  type="search"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.currentTarget.value);
                    setVisibleLimit(EXTENSION_BROWSER_PAGE_SIZE);
                  }}
                  placeholder={`Search ${section.title.toLowerCase()}`}
                  className="w-full [&_[data-slot=input]]:pl-8"
                  aria-label={`Search ${section.title.toLowerCase()}`}
                />
              </div>
              <Select
                value={sort}
                onValueChange={(value) => {
                  setSort(value as ExtensionBrowserSort);
                  setVisibleLimit(EXTENSION_BROWSER_PAGE_SIZE);
                }}
              >
                <SelectTrigger className="w-full" aria-label="Sort plugins">
                  <SelectValue>
                    {sortOptions.find((option) => option.value === sort)?.label ?? "Recommended"}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {sortOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {EXTENSION_BROWSER_FILTER_OPTIONS.map((option) => (
                <Button
                  key={option.value}
                  size="xs"
                  variant={filter === option.value ? "outline" : "ghost"}
                  className={cn(
                    "h-7 rounded-sm px-2 text-[11px]",
                    filter === option.value
                      ? "border-primary/35 bg-accent/70 text-foreground shadow-none"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-pressed={filter === option.value ? "" : undefined}
                  onClick={() => {
                    setFilter(option.value);
                    setVisibleLimit(EXTENSION_BROWSER_PAGE_SIZE);
                  }}
                >
                  {isCurated && option.value === "all"
                    ? "Featured"
                    : // Apps are account connections, so "Installed" would be the wrong word.
                      section?.key === "apps" && option.value === "installed"
                      ? "Connected"
                      : option.label}
                  <span className="font-mono tabular-nums text-foreground/80">
                    {isCurated && option.value === "all"
                      ? searchedItems.length
                      : filterCounts[option.value]}
                  </span>
                </Button>
              ))}
              {hasActiveRefinement ? (
                <Button
                  size="xs"
                  variant="outline"
                  className="ml-auto"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                    setSort(defaultExtensionBrowserSort(section));
                    setVisibleLimit(EXTENSION_BROWSER_PAGE_SIZE);
                    setCollapsedGroups({});
                  }}
                >
                  Clear
                </Button>
              ) : null}
            </div>
          </div>
          {isCurated ? (
            <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-group-divider bg-muted/10 px-6 py-2 text-[11px] text-muted-foreground">
              <span>
                Showing {searchedItems.length} featured and most-installed plugins. Search, or
              </span>
              <button
                type="button"
                className="font-medium text-foreground underline-offset-2 hover:underline focus-ring"
                onClick={() => {
                  setShowEntireCatalog(true);
                  setSort("category");
                  setVisibleLimit(EXTENSION_BROWSER_PAGE_SIZE);
                }}
              >
                browse all {browseSourceItems.length} by category
              </button>
            </div>
          ) : null}
          <div className="min-h-0 p-0">
            {visibleItems.length > 0 ? (
              <div className="max-h-[min(58vh,36rem)] overflow-y-auto overscroll-contain">
                {renderGroups ? (
                  <div className="divide-y divide-border/45">
                    {groups.map((group) => {
                      const collapsed = collapsedGroups[group.key] === true;
                      return (
                        <section key={group.key}>
                          <div className="sticky top-0 z-10 flex min-h-8 w-full items-center justify-between gap-3 border-b border-border/35 bg-popover/95 px-4 py-1.5 backdrop-blur">
                            <button
                              type="button"
                              className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-foreground focus-ring"
                              onClick={() => toggleGroup(group.key)}
                              aria-expanded={!collapsed}
                            >
                              <span className="min-w-0 truncate text-[11.5px] font-medium text-muted-foreground">
                                {group.label}
                              </span>
                            </button>
                            <span className="flex items-center gap-2 text-[10px] text-muted-foreground">
                              <span className="font-mono tabular-nums">{group.items.length}</span>
                              <button
                                type="button"
                                className="rounded-sm p-0.5 transition-colors hover:text-foreground focus-ring"
                                onClick={() => toggleGroup(group.key)}
                                aria-label={collapsed ? "Expand bundle" : "Collapse bundle"}
                              >
                                <ChevronDownIcon
                                  className={cn(
                                    "size-3 transition-transform",
                                    collapsed ? "-rotate-90" : "",
                                  )}
                                />
                              </button>
                            </span>
                          </div>
                          {!collapsed ? (
                            <div className="divide-y divide-border/35">
                              {group.items.map((item) => (
                                <ExtensionBrowserItemRow
                                  key={`${item.kind}:${item.id}`}
                                  item={item}
                                  environmentId={environmentId}
                                  showProvider={spansProviders}
                                  onSelect={onSelect}
                                />
                              ))}
                            </div>
                          ) : null}
                        </section>
                      );
                    })}
                  </div>
                ) : (
                  <div className="divide-y divide-border/35">
                    {visibleItems.map((item) => (
                      <ExtensionBrowserItemRow
                        key={`${item.kind}:${item.id}`}
                        item={item}
                        groupLabel={
                          sort === "recommended" ? undefined : extensionItemGroupLabel(item)
                        }
                        environmentId={environmentId}
                        showProvider={spansProviders}
                        onSelect={onSelect}
                      />
                    ))}
                  </div>
                )}
                {hiddenCount > 0 ? (
                  <button
                    className="w-full border-t border-group-divider px-4 py-2 text-left text-[11px] text-muted-foreground transition-colors hover:bg-accent/55 hover:text-foreground focus-ring"
                    onClick={() =>
                      setVisibleLimit((current) =>
                        Math.min(browserItems.length, current + EXTENSION_BROWSER_PAGE_SIZE),
                      )
                    }
                    type="button"
                  >
                    Load {nextVisibleCount} more
                  </button>
                ) : null}
                {/* The rows already on screen are the connected ones; the catalog behind them can
                    take seconds, so the list has to say it is still filling. */}
                {section.isLoading ? (
                  <div className="flex items-center gap-2 border-t border-group-divider px-4 py-2 text-[11px] text-muted-foreground">
                    <LoaderIcon className="size-3 animate-spin" />
                    {`Loading more ${section.title.toLowerCase()}`}
                  </div>
                ) : section.loadFailed ? (
                  <div className="flex flex-wrap items-center gap-2 border-t border-group-divider px-4 py-2 text-[11px] text-muted-foreground">
                    <span>
                      {section.statusMessage ??
                        `Could not load all ${section.title.toLowerCase()}.`}
                    </span>
                    {section.loadLabel && section.onLoad ? (
                      <Button size="xs" variant="outline" onClick={section.onLoad}>
                        <RefreshCwIcon className="size-3.5" />
                        {section.loadLabel}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : section.isLoading ? (
              // Opening Browse is what starts a deferred catalog fetch, so the first paint here is
              // a load in progress rather than an empty result.
              <div className="flex items-center gap-2 px-6 py-5 text-xs text-muted-foreground">
                <LoaderIcon className="size-3.5 animate-spin" />
                {`Loading ${section.title.toLowerCase()}`}
              </div>
            ) : (
              <div className="px-6 py-5">
                <EmptyList
                  label={`No ${section.title.toLowerCase()} match the current browser filters.`}
                />
              </div>
            )}
          </div>
        </DialogPopup>
      ) : null}
    </Dialog>
  );
}

function skillToggleUnavailableReason(
  item: Extract<ExtensionItem, { kind: "skill" }>,
  followsPlugin: boolean,
): string {
  if (item.skill.toggleNotice) {
    return item.skill.toggleNotice;
  }
  if (item.skill.canRead === false) {
    return "Managed on the remote server.";
  }
  if (followsPlugin || item.skill.bundleId !== undefined) {
    const bundleLabel = item.skill.bundleDisplayName ?? item.skill.bundleName;
    return bundleLabel
      ? `Controlled by the ${bundleLabel} plugin. Click to manage.`
      : "Controlled by its plugin. Click to manage.";
  }
  if (String(item.provider.driver) === "claudeAgent") {
    return "Claude only toggles personal skills. Click to reveal folder.";
  }
  return `${providerTitle(item.provider)} loads this skill from disk. Click to reveal or remove.`;
}

/**
 * One skill, as a row. The control on the right matches the switch column across the list:
 * an interactive switch when the skill can be toggled, or a disabled switch with a tooltip
 * explaining why it is locked (bundled with a plugin, project-scoped, or unsupported by the
 * provider).
 */
function SkillListRow({
  item,
  environmentId,
  isBusy,
  onSelect,
  onToggle,
}: {
  item: Extract<ExtensionItem, { kind: "skill" }>;
  environmentId: EnvironmentId | null;
  isBusy: boolean;
  onSelect: (item: ExtensionItem) => void;
  /** Omitted for plugin-bundled rows, which follow their plugin's switch instead. */
  onToggle?:
    | ((item: Extract<ExtensionItem, { kind: "skill" }>, nextEnabled: boolean) => void)
    | undefined;
}) {
  const enabled = item.skill.enabled !== false;
  const description = item.skill.shortDescription ?? item.skill.description ?? item.skill.path;

  return (
    <div className="group flex min-h-11 items-center gap-2.5 border-t border-group-divider px-3.5 first:border-t-0">
      <button
        className="-mx-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-sm px-1 py-2.5 text-left transition-colors hover:text-foreground focus-ring"
        onClick={() => onSelect(item)}
        type="button"
      >
        <ExtensionAccountIcon
          provider={item.provider}
          className="size-3.5 text-muted-foreground/60"
          fallback={
            <ExtensionItemGlyph
              item={item}
              environmentId={environmentId}
              sizeClassName="size-3.5"
            />
          }
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium text-foreground">
            {item.title}
          </span>
          <span className="block truncate text-xs text-muted-foreground">{description}</span>
        </span>
      </button>
      {item.skill.projectOverride === true ? (
        <Badge size="sm" variant="outline" className="shrink-0">
          This project
        </Badge>
      ) : null}
      {item.skill.canToggle === true && onToggle ? (
        <Switch
          size="sm"
          checked={enabled}
          disabled={isBusy}
          aria-label={`${enabled ? "Disable" : "Enable"} ${item.title}`}
          onCheckedChange={(checked) => onToggle(item, Boolean(checked))}
        />
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="inline-flex">
                <Switch
                  size="sm"
                  checked={enabled}
                  disabled
                  aria-label={`${item.title} (${enabled ? "enabled" : "disabled"}, cannot be toggled)`}
                />
              </span>
            }
          />
          <TooltipPopup side="top" align="end">
            {skillToggleUnavailableReason(item, onToggle === undefined)}
          </TooltipPopup>
        </Tooltip>
      )}
    </div>
  );
}

/**
 * A plugin's skills, behind one disclosure row. A single plugin can ship a hundred of them, which
 * as a flat list buries everything the user actually wrote. The switch is the plugin's own
 * enable/disable: bundled skills follow their plugin rather than toggling one by one.
 */
function SkillPluginGroup({
  bucket,
  plugin,
  environmentId,
  expanded,
  isBusy,
  onToggleExpanded,
  onTogglePlugin,
  onSelect,
}: {
  bucket: ExtensionSkillPluginBucket<Extract<ExtensionItem, { kind: "skill" }>>;
  plugin: ProviderExtensionPlugin | null;
  environmentId: EnvironmentId | null;
  expanded: boolean;
  isBusy: boolean;
  onToggleExpanded: () => void;
  onTogglePlugin: (nextEnabled: boolean) => void;
  onSelect: (item: ExtensionItem) => void;
}) {
  const enabled = plugin?.enabled !== false;
  // Buckets are only built from matching skills, so the first one names the provider.
  const provider = bucket.matching[0]?.provider ?? null;
  const providerName = provider ? providerTitle(provider) : "";
  const countLabel =
    bucket.matching.length === bucket.total
      ? `${bucket.total} ${bucket.total === 1 ? "skill" : "skills"}`
      : `${bucket.matching.length} of ${bucket.total} matching`;

  return (
    <div className="border-t border-group-divider first:border-t-0">
      <div className="flex min-h-11 items-center gap-2.5 px-3.5">
        <button
          type="button"
          className="-mx-1 flex min-w-0 flex-1 items-center gap-2.5 rounded-sm px-1 py-2.5 text-left transition-colors hover:text-foreground focus-ring"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
        >
          <ChevronDownIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground/60 transition-transform",
              expanded ? "" : "-rotate-90",
            )}
          />
          <PluginIcon
            environmentId={environmentId}
            iconUrl={plugin?.iconUrl}
            iconPath={plugin?.iconPath}
            sizeClassName="size-4"
            fallback={<PlugIcon className="size-4 shrink-0 text-muted-foreground/45" />}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13.5px] font-medium text-foreground">
              {bucket.label}
            </span>
            <span className="block truncate text-xs text-muted-foreground">{countLabel}</span>
          </span>
        </button>
        {plugin?.projectOverride === true ? (
          <Badge size="sm" variant="outline" className="shrink-0">
            This project
          </Badge>
        ) : null}
        {provider ? (
          <span
            className="flex shrink-0 items-center text-muted-foreground"
            title={providerName}
            role="img"
            aria-label={providerName}
          >
            <ExtensionAccountIcon provider={provider} className="size-3.5" />
          </span>
        ) : null}
        {plugin ? (
          <Switch
            size="sm"
            checked={enabled}
            disabled={isBusy}
            aria-label={`${enabled ? "Disable" : "Enable"} ${bucket.label}`}
            onCheckedChange={(checked) => onTogglePlugin(Boolean(checked))}
          />
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex">
                  <Switch
                    size="sm"
                    checked={enabled}
                    disabled
                    aria-label={`${bucket.label} (${enabled ? "enabled" : "disabled"}, cannot be toggled)`}
                  />
                </span>
              }
            />
            <TooltipPopup side="top" align="end">
              Plugin state cannot be changed here.
            </TooltipPopup>
          </Tooltip>
        )}
      </div>
      {expanded ? (
        <div className="pl-5">
          {bucket.matching.map((item) => (
            <SkillListRow
              key={`${item.provider.instanceId}:${item.skill.path}`}
              item={item}
              environmentId={environmentId}
              isBusy={false}
              onSelect={onSelect}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function NewSkillDialog({
  open,
  providers,
  cwd,
  onClose,
  onCreated,
  onFailure,
}: {
  open: boolean;
  /** Providers in scope that can hold a new skill. The picker is hidden when there is only one. */
  providers: ReadonlyArray<ProviderExtensionProviderInventory>;
  cwd: string;
  onClose: () => void;
  onCreated: (change: ExtensionInventoryChange) => Promise<void>;
  onFailure: (error: unknown) => void;
}) {
  const providersApi = useScopedProvidersApi();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [providerInstanceId, setProviderInstanceId] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setError(null);
    setIsSaving(false);
    setProviderInstanceId(String(providers[0]?.instanceId ?? ""));
  }, [open, providers]);

  const trimmedName = name.trim();
  const nameIsValid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmedName) && trimmedName.length <= 64;
  const canSave = nameIsValid && providerInstanceId.length > 0 && !isSaving;

  const save = useCallback(async () => {
    if (!canSave) return;
    setIsSaving(true);
    setError(null);
    try {
      const result = await providersApi().createExtensionSkill({
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        providerInstanceId: providerInstanceId as ProviderInstanceId,
        name: trimmedName,
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      // Refresh every provider in scope so symlinked or shared skill directories stay in sync.
      await onCreated({ affectsConnections: false });
      toastManager.add({
        type: "success",
        title: "Skill created",
        description: result.path,
      });
      onClose();
    } catch (createError) {
      onFailure(createError);
      setError(createError instanceof Error ? createError.message : "The skill was not created.");
    } finally {
      setIsSaving(false);
    }
  }, [
    canSave,
    cwd,
    description,
    onClose,
    onCreated,
    onFailure,
    providerInstanceId,
    providersApi,
    trimmedName,
  ]);

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="sm:max-w-md">
        <DialogPanel>
          <DialogHeader>
            <DialogTitle>New skill</DialogTitle>
            <DialogDescription>
              Writes a SKILL.md into your personal skills folder. Open it afterwards to fill in the
              instructions.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {providers.length > 1 ? (
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium text-muted-foreground">Provider</span>
                <Select
                  value={providerInstanceId}
                  onValueChange={(value) => setProviderInstanceId(String(value))}
                >
                  <SelectTrigger className="w-full" aria-label="Provider">
                    <SelectValue>
                      {providerTitle(
                        providers.find(
                          (provider) => String(provider.instanceId) === providerInstanceId,
                        ) ?? providers[0]!,
                      )}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    {providers.map((provider) => (
                      <SelectItem key={provider.instanceId} value={String(provider.instanceId)}>
                        {providerTitle(provider)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </label>
            ) : null}
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-muted-foreground">Name</span>
              <Input
                nativeInput
                autoFocus
                value={name}
                placeholder="review-checklist"
                onChange={(event) => setName(event.currentTarget.value)}
              />
              <span className="block text-[11px] text-muted-foreground">
                Lower-case letters, digits, and single hyphens. This is the folder name too.
              </span>
            </label>
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium text-muted-foreground">Description</span>
              <Textarea
                value={description}
                rows={3}
                placeholder="When the agent should reach for this skill."
                onChange={(event) => setDescription(event.currentTarget.value)}
              />
            </label>
            {error ? <p className="text-[11px] text-destructive">{error}</p> : null}
          </div>
          <DialogFooter>
            <Button size="xs" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button size="xs" disabled={!canSave} onClick={() => void save()}>
              {isSaving ? <LoaderIcon className="size-3.5 animate-spin" /> : null}
              Create skill
            </Button>
          </DialogFooter>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function MachineGlyph({ isPrimary }: { isPrimary: boolean }) {
  return isPrimary ? (
    <MonitorIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
  ) : (
    <CloudIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
  );
}

const ALL_PROVIDERS_FILTER_VALUE = "__all__";

/**
 * Which provider's plugins and skills the page shows. A segmented control while
 * the choices fit (All plus up to three); a dropdown once a machine has more
 * accounts than that, since provider accounts are open-ended.
 */
function ExtensionProviderFilter({
  options,
  value,
  onChange,
}: {
  options: ReadonlyArray<ExtensionProviderChip>;
  value: string | null;
  onChange: (instanceId: string | null) => void;
}) {
  const selected = value ?? ALL_PROVIDERS_FILTER_VALUE;
  const choose = (next: string) => onChange(next === ALL_PROVIDERS_FILTER_VALUE ? null : next);
  const accountIcon = (option: ExtensionProviderChip, className: string) => (
    <ExtensionAccountIcon
      provider={{ instanceId: option.value as ProviderInstanceId, driver: option.driver }}
      className={className}
    />
  );

  if (options.length > 3) {
    const selectedOption = options.find((option) => option.value === value);
    return (
      <Select value={selected} onValueChange={(next) => next !== null && choose(next)}>
        <SelectTrigger size="sm" className="w-auto min-w-36 max-w-64" aria-label="Provider">
          <SelectValue>
            {selectedOption ? (
              <span className="flex min-w-0 items-center gap-1.5">
                {accountIcon(selectedOption, "size-3.5")}
                <span className="min-w-0 truncate">{selectedOption.label}</span>
              </span>
            ) : (
              "All providers"
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          <SelectItem value={ALL_PROVIDERS_FILTER_VALUE}>All providers</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              <span className="flex min-w-0 items-center gap-2">
                {accountIcon(option, "size-3.5")}
                <span className="min-w-0 truncate">{option.label}</span>
              </span>
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );
  }

  return (
    <SegmentedControl value={selected} onValueChange={choose} aria-label="Provider">
      <SegmentedControlItem value={ALL_PROVIDERS_FILTER_VALUE}>All providers</SegmentedControlItem>
      {options.map((option) => (
        <SegmentedControlItem key={option.value} value={option.value}>
          {accountIcon(option, "size-3")}
          <span className="min-w-0 truncate">{option.label}</span>
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/**
 * Which machine, and optionally which project on it, the inventory is read for.
 * Built from the same pieces as the sidebar's picker so the two read alike, but
 * kept local: the sidebar's version carries drafts, renames, and grouping menus
 * that have nothing to do with plugins.
 *
 * With one machine known there is no machine to name, so the groups collapse to
 * a flat "All projects" plus projects, exactly as the sidebar drops its machine
 * filter when there is nowhere else the work could be.
 */
function ExtensionScopePicker({
  groups,
  scope,
  onScopeChange,
}: {
  groups: ReadonlyArray<ExtensionScopeGroup>;
  scope: ExtensionScopeSelection | null;
  onScopeChange: (next: ExtensionScopeSelection) => void;
}) {
  const showMachineGroups = groups.length > 1;
  const soleGroup = groups.length === 1 ? groups[0] : undefined;
  const selectedKey = scope ? extensionScopeKey(scope) : "";
  const selectedGroup =
    groups.find((group) => group.environmentId === scope?.environmentId) ?? null;
  const selectedProject =
    selectedGroup?.projects.find((project) => project.key === selectedKey) ?? null;
  const triggerLabel = selectedProject
    ? selectedProject.label
    : showMachineGroups && selectedGroup
      ? `All projects · ${selectedGroup.label}`
      : "All projects";

  const machineRow = (group: ExtensionScopeGroup) => (
    <MenuItem
      data-testid={`extension-scope-machine-${group.environmentId}`}
      className={cn(
        MENU_PICK_ITEM_CLASS_NAME,
        selectedKey === group.machineKey && MENU_PICK_ITEM_SELECTED_CLASS_NAME,
      )}
      onClick={() => onScopeChange({ environmentId: group.environmentId, cwd: null })}
    >
      {showMachineGroups ? (
        <MachineGlyph isPrimary={group.isPrimary} />
      ) : (
        <FolderIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
      )}
      <span className="min-w-0 flex-1 truncate">All projects</span>
    </MenuItem>
  );

  const projectRows = (group: ExtensionScopeGroup) =>
    group.projects.map((project) => (
      <MenuItem
        key={project.key}
        data-testid={`extension-scope-${project.key}`}
        className={cn(
          MENU_PICK_ITEM_CLASS_NAME,
          selectedKey === project.key && MENU_PICK_ITEM_SELECTED_CLASS_NAME,
        )}
        onClick={() => onScopeChange({ environmentId: project.environmentId, cwd: project.cwd })}
      >
        <ProjectFavicon
          cwd={project.cwd}
          environmentId={project.environmentId}
          name={project.label}
          className="size-3.5 shrink-0"
        />
        <span className="min-w-0 flex-1 truncate">{project.label}</span>
      </MenuItem>
    ));

  return (
    <Menu>
      <MenuTrigger
        data-testid="extension-scope-trigger"
        aria-label="Plugin scope"
        // Level with the provider filter beside it; capped so a long project or
        // machine name truncates instead of wrapping the row.
        render={
          <Button
            size="sm"
            variant="outline"
            className="min-w-32 max-w-64 justify-start gap-1.5 font-normal"
          />
        }
      >
        {selectedProject ? (
          <ProjectFavicon
            cwd={selectedProject.cwd}
            environmentId={selectedProject.environmentId}
            name={selectedProject.label}
            className="size-3.5 shrink-0"
          />
        ) : showMachineGroups && selectedGroup ? (
          <MachineGlyph isPrimary={selectedGroup.isPrimary} />
        ) : (
          <FolderIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
        )}
        <span className="min-w-0 flex-1 truncate text-left">{triggerLabel}</span>
        <DropdownChevron solid />
      </MenuTrigger>
      <MenuPopup align="start" side="bottom" className="min-w-56">
        {showMachineGroups ? (
          groups.map((group, index) => (
            <MenuGroup key={group.environmentId}>
              {index > 0 ? <MenuSeparator /> : null}
              <MenuGroupLabel>{group.label}</MenuGroupLabel>
              {machineRow(group)}
              {projectRows(group)}
            </MenuGroup>
          ))
        ) : soleGroup ? (
          <>
            {machineRow(soleGroup)}
            {soleGroup.projects.length > 0 ? <MenuSeparator /> : null}
            {projectRows(soleGroup)}
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function ExtensionsSettingsPanel() {
  const projects = useStore(useShallow(selectWorkspaceProjectsAcrossEnvironments));
  const threads = useStore(useShallow(selectThreadsAcrossEnvironments));
  const sidebarThreads = useStore(useShallow(selectSidebarThreadsAcrossEnvironments));
  const serverConfig = useServerConfig();
  const serverProviders = useServerProviders();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const machineOptions = useScopeMachines();
  const scopeGroups = useMemo(
    () => deriveExtensionScopeGroups(projects, sidebarThreads, machineOptions),
    [machineOptions, projects, sidebarThreads],
  );
  // A place link from a thread opens on that thread's computer and project,
  // once the page lists them (waiting, bounded, while they load). A computer
  // it never lists is left alone rather than shown as this one
  // (resolveExtensionScope would fall back to it).
  const [placeArrival, setPlaceArrival] = useState<{ key: string; click: string } | null>(null);
  const cancelScopeArrival = usePlaceScopeArrival((scope) => {
    const group = scopeGroups.find((entry) => entry.environmentId === scope.environmentId);
    if (group === undefined) return false;
    const selection = { environmentId: scope.environmentId, cwd: scope.project };
    if (
      scope.project !== null &&
      !group.projects.some((entry) => entry.key === extensionScopeKey(selection))
    ) {
      return false;
    }
    setRememberedScope(selection);
    setPlaceArrival({ key: extensionScopeKey(selection), click: scope.click });
    return true;
  }, "settings.plugins");
  const [rememberedScope, setRememberedScope] = useState<ExtensionScopeSelection | null>(
    () => extensionsSettingsPanelMemoryState.scope ?? null,
  );
  const scope = useMemo(
    () => resolveExtensionScope(scopeGroups, rememberedScope),
    [rememberedScope, scopeGroups],
  );
  const scopeEnvironmentId = scope?.environmentId ?? null;
  const scopeCwd = scope?.cwd ?? null;
  // Downstream inputs omit an empty cwd, which is exactly what a machine scope means.
  const cwd = scopeCwd ?? "";
  const isPrimaryScope = scopeEnvironmentId !== null && scopeEnvironmentId === primaryEnvironmentId;
  const scopeKey = scope ? extensionScopeKey(scope) : "";
  const environmentApiAvailable = useEnvironmentApiAvailable(scopeEnvironmentId);
  const scopeContextValue = useMemo<ExtensionsScopeContextValue>(
    () => ({ environmentId: scopeEnvironmentId }),
    [scopeEnvironmentId],
  );
  const scopeMachineLabel =
    scopeGroups.find((group) => group.environmentId === scopeEnvironmentId)?.label ??
    "This machine";
  // Recomputed whenever the connection registry moves, so reconnecting a machine
  // takes the notice down and starts the load without any other nudge.
  const scopeIsReachable = useMemo(
    () => environmentApiAvailable && readScopedProvidersApi(scopeEnvironmentId) !== null,
    [environmentApiAvailable, scopeEnvironmentId],
  );
  const localProviderEntries = useMemo(
    () =>
      sortProviderInstanceEntries(deriveProviderInstanceEntries(serverProviders))
        .filter((provider) => provider.enabled && provider.isAvailable)
        .toSorted(
          (left, right) =>
            extensionProviderDriverSortRank(String(left.driverKind)) -
            extensionProviderDriverSortRank(String(right.driverKind)),
        ),
    [serverProviders],
  );
  const localProviderOptions = useMemo(
    () =>
      localProviderEntries.map((provider) => ({
        value: String(provider.instanceId),
        label: provider.displayName,
        driver: String(provider.driverKind),
      })),
    [localProviderEntries],
  );
  // A remote machine's provider instances are its own, and this client's server
  // config says nothing about them. Its chips come from the inventory it returned,
  // tagged with the machine that answered so they cannot outlive a scope hop.
  const [remoteProviders, setRemoteProviders] = useState<{
    readonly environmentId: EnvironmentId;
    readonly options: ReadonlyArray<ExtensionProviderChip>;
  } | null>(null);
  const providerOptions = isPrimaryScope
    ? localProviderOptions
    : remoteProviders?.environmentId === scopeEnvironmentId
      ? remoteProviders.options
      : EMPTY_PROVIDER_CHIPS;
  const [providerFilter, setProviderFilter] = useState(
    () => extensionsSettingsPanelMemoryState.providerFilter ?? null,
  );
  // Derived, not reset by an effect: a filter must stop applying on the render
  // the scope changes, or one request goes out naming another machine's provider.
  const providerInstanceId =
    providerFilter && providerFilter.environmentId === scopeEnvironmentId
      ? providerFilter.instanceId
      : "";
  const [manualThreadOverride, setManualThreadOverride] = useState(
    () => extensionsSettingsPanelMemoryState.manualThreadOverride ?? null,
  );
  const manualProviderThreadId =
    manualThreadOverride && manualThreadOverride.scopeKey === scopeKey
      ? manualThreadOverride.value
      : "";
  const [showAdvancedContext, setShowAdvancedContext] = useState(
    () => extensionsSettingsPanelMemoryState.showAdvancedContext ?? false,
  );
  // Read loosely: the panel is also mounted outside its own route in tests, and a strict
  // subscription would fail there rather than fall back to the remembered tab.
  const searchTab = useSearch({
    strict: false,
    select: (search) => parseExtensionsSettingsTab((search as { readonly tab?: unknown }).tab),
  });
  const navigate = useNavigate();
  const [rememberedTab, setRememberedTab] = useState(() => extensionsSettingsPanelMemoryState.tab);
  const tab = resolveExtensionsSettingsTab(searchTab, rememberedTab);
  const selectTab = useCallback(
    (next: ExtensionsSettingsTab) => {
      setRememberedTab(next);
      void navigate({
        to: "/settings/plugins",
        replace: true,
        search: (previous) => ({ ...previous, tab: next }),
      });
    },
    [navigate],
  );
  const [isCreatingSkill, setIsCreatingSkill] = useState(false);
  const [busySkillPath, setBusySkillPath] = useState<string | null>(null);
  const [busySkillPluginId, setBusySkillPluginId] = useState<string | null>(null);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [showMarketplaces, setShowMarketplaces] = useState(
    () => extensionsSettingsPanelMemoryState.showMarketplaces ?? false,
  );
  const [expandedSkillPlugins, setExpandedSkillPlugins] = useState<ReadonlyArray<string>>(
    () => extensionsSettingsPanelMemoryState.expandedSkillPlugins ?? [],
  );
  const [pageQuery, setPageQuery] = useState("");
  const deferredPageQuery = useDeferredValue(pageQuery);
  const queryClient = useQueryClient();
  const refreshRequestRef = useRef(0);
  const inventoryRequestKeyRef = useRef("");
  const selectedProviderOption = useMemo(
    () => providerOptions.find((provider) => provider.value === providerInstanceId),
    [providerInstanceId, providerOptions],
  );
  // MCP tool calls need a Codex thread. With no provider filter there is still exactly one Codex
  // instance to scope against, so keep detecting it rather than losing the capability.
  const threadScopeProvider =
    selectedProviderOption ??
    providerOptions.find((provider) => provider.driver === EXTENSIONS_CODEX_DRIVER) ??
    providerOptions[0];
  // Plugin icon files are served by whichever machine owns the scope.
  const selectedEnvironmentId = scopeEnvironmentId;
  const detectedProviderThreadId = useMemo(
    () =>
      deriveDetectedProviderThreadId({
        cwd,
        providerDriver: threadScopeProvider?.driver ?? "",
        providerInstanceId: threadScopeProvider?.value ?? "",
        projects: projects.map((project) => ({
          environmentId: project.environmentId,
          id: project.id,
          cwd: project.cwd,
        })),
        threads: threads.map((thread) => ({
          key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          environmentId: thread.environmentId,
          id: thread.id,
          projectId: thread.projectId,
          provider: thread.session?.provider ? String(thread.session.provider) : "",
          providerInstanceId: thread.session?.providerInstanceId
            ? String(thread.session.providerInstanceId)
            : undefined,
          providerThreadId: thread.session?.providerThreadId,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
          sessionUpdatedAt: thread.session?.updatedAt,
          lastSeenAt: thread.lastSeenAt,
        })),
      }),
    [cwd, projects, threadScopeProvider, threads],
  );
  const effectiveProviderThreadId = manualProviderThreadId.trim() || detectedProviderThreadId;
  const providerThreadContextSource = manualProviderThreadId.trim()
    ? "manual"
    : detectedProviderThreadId
      ? "auto"
      : "none";
  const providerThreadContextDescription =
    providerThreadContextSource === "manual"
      ? "Using a manual Codex thread context for MCP tool calls and thread-scoped inventory."
      : providerThreadContextSource === "auto"
        ? "Using the active Codex session for MCP tool calls and thread-scoped inventory."
        : "OAuth, reload, plugins, and skills work without this. Running MCP tools needs an active Codex thread.";
  const inventoryRequestKey = useMemo(
    () =>
      makeExtensionInventoryCacheKey({
        environmentId: scopeEnvironmentId ?? "",
        cwd: scopeCwd,
        providerInstanceId: providerInstanceId || "all",
        providerThreadId: effectiveProviderThreadId,
      }) ?? "",
    [effectiveProviderThreadId, providerInstanceId, scopeCwd, scopeEnvironmentId],
  );
  inventoryRequestKeyRef.current = inventoryRequestKey;
  const initialCachedInventory = inventoryRequestKey
    ? extensionInventoryCache.peek(inventoryRequestKey)
    : null;
  const initialMcpInventoryRequested = initialCachedInventory
    ? inventoryHasLoadedMcpServers(initialCachedInventory.value)
    : false;
  const initialAppsInventoryRequested = initialCachedInventory
    ? inventoryHasLoadedApps(initialCachedInventory.value)
    : false;
  const [inventory, setInventory] = useState<ProviderExtensionsInventoryResult | null>(
    () => initialCachedInventory?.value ?? null,
  );
  const [selectedItem, setSelectedItem] = useState<ExtensionItem | null>(null);
  const [isBrowsingCatalog, setIsBrowsingCatalog] = useState(false);
  const [isBrowsingApps, setIsBrowsingApps] = useState(false);
  const [isInstallingPluginSource, setIsInstallingPluginSource] = useState(false);
  const [mcpDialogState, setMcpDialogState] = useState<
    | { readonly open: false }
    | {
        readonly open: true;
        readonly editing: {
          readonly provider: ProviderExtensionProviderInventory;
          readonly server: ProviderExtensionMcpServer;
        } | null;
      }
  >({ open: false });
  const [busyMcpKey, setBusyMcpKey] = useState<string | null>(null);
  const pendingSelectMcpRef = useRef<{
    readonly providerInstanceId: string;
    readonly serverName: string;
    readonly afterGeneratedAt?: string | undefined;
  } | null>(null);
  const [actionHistoryByItem, setActionHistoryByItem] = useState<
    Record<string, ExtensionActionHistoryEntry>
  >({});
  const [isLoading, setIsLoading] = useState(false);
  // The request key of the last load this panel applied, as opposed to one read from the cache.
  const [appliedInventoryKey, setAppliedInventoryKey] = useState<string | null>(null);
  const [mcpCheck, setMcpCheck] = useState<{
    readonly requestKey: string;
    readonly providerId: string;
  } | null>(null);
  const mcpLoadingProviderId =
    mcpCheck?.requestKey === inventoryRequestKey ? mcpCheck.providerId : null;
  const [appsLoadingProviderId, setAppsLoadingProviderId] = useState<string | null>(null);
  const [pluginCatalogLoadingProviderId, setPluginCatalogLoadingProviderId] = useState<
    string | null
  >(null);
  const [lastInventoryLoadMs, setLastInventoryLoadMs] = useState<number | null>(
    () => initialCachedInventory?.loadDurationMs ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const mcpInventoryRequestedRef = useRef(initialMcpInventoryRequested);
  const appsInventoryRequestedRef = useRef(initialAppsInventoryRequested);
  // Not restored from the cache: the store costs seconds, so each visit starts without it and
  // only Browse brings it back.
  const pluginCatalogRequestedRef = useRef(false);
  // The check of connections that follows a load, once per view.
  const autoMcpCheckRef = useRef<{ readonly requestKey: string | null } | null>(null);

  const clearInventory = useCallback((options?: { readonly loading?: boolean }) => {
    refreshRequestRef.current += 1;
    mcpInventoryRequestedRef.current = false;
    appsInventoryRequestedRef.current = false;
    pluginCatalogRequestedRef.current = false;
    autoMcpCheckRef.current = null;
    setInventory(null);
    setLastInventoryLoadMs(null);
    setError(null);
    setSelectedItem(null);
    setMcpCheck(null);
    setAppsLoadingProviderId(null);
    setPluginCatalogLoadingProviderId(null);
    setIsLoading(options?.loading ?? false);
  }, []);

  const invalidateInventoryRefresh = useCallback(() => {
    refreshRequestRef.current += 1;
    setError(null);
    setSelectedItem(null);
    setMcpCheck(null);
    setAppsLoadingProviderId(null);
    setPluginCatalogLoadingProviderId(null);
  }, []);

  // The resolved scope is what gets remembered, so a pick that lapsed does not
  // come back on the next visit.
  useEffect(() => {
    extensionsSettingsPanelMemoryState.scope = scope ?? undefined;
  }, [scope]);

  useEffect(() => {
    extensionsSettingsPanelMemoryState.providerFilter = providerFilter ?? undefined;
  }, [providerFilter]);

  useEffect(() => {
    extensionsSettingsPanelMemoryState.manualThreadOverride = manualThreadOverride ?? undefined;
  }, [manualThreadOverride]);

  useEffect(() => {
    extensionsSettingsPanelMemoryState.showAdvancedContext = showAdvancedContext;
  }, [showAdvancedContext]);

  useEffect(() => {
    extensionsSettingsPanelMemoryState.tab = tab;
  }, [tab]);

  useEffect(() => {
    extensionsSettingsPanelMemoryState.expandedSkillPlugins = expandedSkillPlugins;
  }, [expandedSkillPlugins]);

  useEffect(() => {
    extensionsSettingsPanelMemoryState.showMarketplaces = showMarketplaces;
  }, [showMarketplaces]);

  // Only this device's provider list is authoritative about this device. A remote
  // scope's chips come from its own inventory, so nothing here may clear them.
  useEffect(() => {
    if (!isPrimaryScope || !providerFilter) return;
    if (localProviderOptions.length === 0) {
      if (serverConfig) {
        setProviderFilter(null);
        clearInventory();
      }
      return;
    }
    if (!localProviderOptions.some((provider) => provider.value === providerFilter.instanceId)) {
      setProviderFilter(null);
      clearInventory();
    }
  }, [clearInventory, isPrimaryScope, localProviderOptions, providerFilter, serverConfig]);

  useEffect(() => {
    setSelectedItem(null);
  }, [providerInstanceId, scopeKey]);

  // Another scope starts the page over, whatever opened it: the picker, a link,
  // or a computer that left.
  const [shownScope, setShownScope] = useState({ key: scopeKey, restarts: 0 });
  if (shownScope.key !== scopeKey) {
    // The first scope to resolve leaves what the last visit remembered.
    const restarts = shownScope.key === "" ? 0 : 1;
    setShownScope({ key: scopeKey, restarts: shownScope.restarts + restarts });
    // Adjusting state while rendering: one computer's plugins are never drawn under another's
    // name, which would also ask that computer for their icons.
    if (restarts > 0) {
      setInventory(null);
      setSelectedItem(null);
      // What is open belongs to the computer it was opened on, and would save to this one.
      setIsBrowsingCatalog(false);
      setIsBrowsingApps(false);
      setIsCreatingSkill(false);
      setIsInstallingPluginSource(false);
      setMcpDialogState({ open: false });
    }
  }
  const restartsRef = useRef<number | null>(0);
  useLayoutEffect(() => {
    restartsRef.current = shownScope.restarts;
    return () => {
      restartsRef.current = null;
    };
  }, [shownScope.restarts]);
  useLayoutEffect(() => {
    if (shownScope.restarts === 0) return;
    pendingSelectMcpRef.current = null;
    setShowAdvancedContext(false);
    clearInventory({ loading: true });
  }, [clearInventory, shownScope.restarts]);
  /** Does what follows a form's save, unless the page has started over since: a slow save would close
   *  the form open for the next computer, or open that one's connection of the same name. */
  const unlessMoved = (act: () => void) => {
    if (restartsRef.current === shownScope.restarts) act();
  };
  // After a switch the original form is gone. Name the computer without
  // showing its error details in the next computer's form.
  const reportFailureAfterMove = (title: `Couldn't ${string}`, error: unknown) => {
    if (restartsRef.current !== shownScope.restarts) {
      toastManager.add(failureNotice({ title: `${title} (${scopeMachineLabel})`, error }));
    }
  };

  useEffect(() => {
    mcpInventoryRequestedRef.current = false;
    appsInventoryRequestedRef.current = false;
    setMcpCheck(null);
    setAppsLoadingProviderId(null);
    invalidateInventoryRefresh();
  }, [effectiveProviderThreadId, invalidateInventoryRefresh]);

  useEffect(() => {
    if (!inventoryRequestKey) {
      clearInventory();
      return;
    }

    const cachedInventory = extensionInventoryCache.get(inventoryRequestKey);
    if (!cachedInventory) return;

    setInventory(cachedInventory.value);
    mcpInventoryRequestedRef.current = inventoryHasLoadedMcpServers(cachedInventory.value);
    appsInventoryRequestedRef.current = inventoryHasLoadedApps(cachedInventory.value);
    setLastInventoryLoadMs(cachedInventory.loadDurationMs);
    setError(null);
  }, [clearInventory, inventoryRequestKey]);

  // Async callbacks need the list on screen and whether an error rules out reusing a recent answer.
  const inventoryRef = useRef(inventory);
  const errorRef = useRef(error);
  useEffect(() => {
    inventoryRef.current = inventory;
    errorRef.current = error;
  }, [error, inventory]);

  const refresh = useCallback(
    async (options?: {
      readonly invalidateCache?: boolean;
      readonly includeMcpServers?: boolean;
      readonly includeApps?: boolean;
      readonly includePluginCatalog?: boolean;
      // Section loads (connections, apps, the store) show their own progress, so the page-wide
      // "Loading" label and load time stay with the load that brought the page.
      readonly background?: boolean;
      // A change to one provider can reuse the other providers from a current list.
      readonly onlyProviderInstanceId?: string;
    }): Promise<boolean> => {
      const requestKey = inventoryRequestKey;
      // All visits share the cache. Only merge into the exact list it still holds. Another
      // change may have cleared or replaced it, even while this page was closed.
      const mergeBase = options?.onlyProviderInstanceId
        ? extensionInventoryCache.peek(requestKey)?.value
        : undefined;
      const onlyProviderInstanceId =
        mergeBase && mergeBase === inventoryRef.current
          ? options?.onlyProviderInstanceId
          : undefined;
      if (options?.invalidateCache) {
        if (requestKey) {
          extensionInventoryCache.delete(requestKey);
          outdateInventoryRequests(requestKey);
        }
        void queryClient.invalidateQueries({ queryKey: ["provider-skills"] });
      }
      // A change can finish after the page moved on. Its reload must not take the
      // place of the one the new view waits for.
      if (inventoryRequestKeyRef.current !== requestKey) return false;
      const requestId = refreshRequestRef.current + 1;
      refreshRequestRef.current = requestId;
      const requestCwd = scopeCwd?.trim() ?? "";
      const requestEnvironmentId = scopeEnvironmentId;
      // A full reload also replaces the connections a one-provider skill change could skip.
      const includeMcpServers =
        options?.onlyProviderInstanceId && !onlyProviderInstanceId
          ? options.includeMcpServers === true || mcpInventoryRequestedRef.current
          : (options?.includeMcpServers ?? mcpInventoryRequestedRef.current);
      const includeApps = options?.includeApps ?? appsInventoryRequestedRef.current;
      const includePluginCatalog =
        options?.includePluginCatalog ?? pluginCatalogRequestedRef.current;
      const requestProviderInstanceId = onlyProviderInstanceId ?? providerInstanceId;
      // A machine scope has no cwd and is still a request; nothing to ask means no
      // scope resolved yet, or a machine this client cannot currently reach.
      const providersApi = readScopedProvidersApi(requestEnvironmentId);
      if (!providersApi) {
        setInventory(null);
        setLastInventoryLoadMs(null);
        setError(null);
        setIsLoading(false);
        return false;
      }

      if (!options?.background) setIsLoading(true);
      setError(null);
      if (includeMcpServers) {
        mcpInventoryRequestedRef.current = true;
      }
      if (includeApps) {
        appsInventoryRequestedRef.current = true;
      }
      if (includePluginCatalog) {
        pluginCatalogRequestedRef.current = true;
      }
      const request = { key: requestKey, outdated: false };
      extensionInventoryRequests.add(request);
      const startedMs = performance.now();
      try {
        const response = await providersApi.getExtensions({
          // No cwd is the machine-wide request: the server answers with the
          // user-level inventory rather than any one project's.
          ...(requestCwd ? { cwd: requestCwd } : {}),
          // An empty filter means "every configured provider"; the server already fans out when
          // no instance id is supplied.
          ...(requestProviderInstanceId
            ? { providerInstanceId: requestProviderInstanceId as ProviderInstanceId }
            : {}),
          ...(effectiveProviderThreadId ? { providerThreadId: effectiveProviderThreadId } : {}),
          includeMcpServers,
          includeApps,
          includePluginCatalog,
        });
        const loadDurationMs = performance.now() - startedMs;
        const isCurrent =
          refreshRequestRef.current === requestId && inventoryRequestKeyRef.current === requestKey;
        // A one-provider reload only means something merged into the page it was issued from.
        if (onlyProviderInstanceId && !isCurrent) return false;
        const result =
          onlyProviderInstanceId && mergeBase
            ? mergeRefreshedProviders(mergeBase, response)
            : response;
        // A full answer can warm another view unless a change or a newer answer superseded it.
        if (requestKey && !request.outdated) {
          extensionInventoryCache.set(requestKey, result, loadDurationMs);
          outdateInventoryRequests(requestKey, request);
        }
        if (isCurrent) {
          // An unfiltered load is the only one that sees every provider, so it is
          // the only one allowed to redraw a remote machine's chips.
          if (!requestProviderInstanceId && requestEnvironmentId) {
            setRemoteProviders({
              environmentId: requestEnvironmentId,
              options: result.providers
                .filter(isExtensionInventoryProviderActive)
                .toSorted(
                  (left, right) =>
                    extensionProviderDriverSortRank(String(left.driver)) -
                    extensionProviderDriverSortRank(String(right.driver)),
                )
                .map((provider) => ({
                  value: String(provider.instanceId),
                  label: provider.displayName ?? String(provider.driver),
                  driver: String(provider.driver),
                })),
            });
          }
          setInventory(result);
          setAppliedInventoryKey(requestKey);
          setSelectedItem((current) =>
            current ? findRefreshedExtensionItem(current, result) : current,
          );
          if (!options?.background) setLastInventoryLoadMs(loadDurationMs);
        }
        return isCurrent;
      } catch (refreshError) {
        if (
          refreshRequestRef.current === requestId &&
          inventoryRequestKeyRef.current === requestKey
        ) {
          setError(
            refreshError instanceof Error ? refreshError.message : "Plugin inventory failed.",
          );
          setLastInventoryLoadMs(null);
        }
        return false;
      } finally {
        extensionInventoryRequests.delete(request);
        if (
          refreshRequestRef.current === requestId &&
          inventoryRequestKeyRef.current === requestKey
        ) {
          setIsLoading(false);
        }
      }
    },
    [
      effectiveProviderThreadId,
      inventoryRequestKey,
      providerInstanceId,
      queryClient,
      scopeCwd,
      scopeEnvironmentId,
      // Not read here: it is what makes a reconnect retry the load.
      scopeIsReachable,
    ],
  );

  useEffect(() => {
    const loadDelayMs = manualProviderThreadId.trim().length > 0 ? 350 : 0;
    const timeoutId = window.setTimeout(() => {
      const recent = inventoryRequestKey ? extensionInventoryCache.peek(inventoryRequestKey) : null;
      if (
        recent &&
        errorRef.current === null &&
        Date.now() - recent.cachedAtMs < EXTENSION_INVENTORY_REUSE_MS
      ) {
        // Counts as this view's load, so deferred sections still fill in behind it. A load still
        // running for the previous view can no longer land here or clear its own spinner.
        // It may have been cached since this view last looked, so it is shown from here too, and
        // later reloads ask for the sections it holds.
        refreshRequestRef.current += 1;
        setInventory(recent.value);
        mcpInventoryRequestedRef.current ||= inventoryHasLoadedMcpServers(recent.value);
        appsInventoryRequestedRef.current ||= inventoryHasLoadedApps(recent.value);
        setLastInventoryLoadMs(recent.loadDurationMs);
        setIsLoading(false);
        setAppliedInventoryKey(inventoryRequestKey);
        return;
      }
      void refresh();
    }, loadDelayMs);
    return () => window.clearTimeout(timeoutId);
  }, [inventoryRequestKey, manualProviderThreadId, refresh]);

  const hasInventory = inventory !== null;
  // The loaded inventory predates the current provider chip, so it cannot answer for it yet.
  // Showing skeletons while the refetch runs is the honest reading; empty labels would not be.
  const providerCoverageMissing = isProviderCoverageMissing({
    providerInstanceId,
    inventoryProviderInstanceIds: (inventory?.providers ?? []).map((provider) =>
      String(provider.instanceId),
    ),
    hasInventory,
    hasError: error !== null,
  });
  const isInitialInventoryLoading =
    (scopeIsReachable && !hasInventory && error === null) || (providerCoverageMissing && isLoading);
  const selectedItemActionKey = selectedItem ? extensionItemActionKey(selectedItem) : null;
  const selectedItemLastAction = selectedItemActionKey
    ? actionHistoryByItem[selectedItemActionKey]
    : undefined;
  const recordItemActionHistory = useCallback(
    (itemKey: string, entry: ExtensionActionHistoryEntry) => {
      setActionHistoryByItem((current) => ({ ...current, [itemKey]: entry }));
    },
    [],
  );
  // Prefer a one-provider reload. A skill change can then keep the connections already on screen.
  const refreshAfterMutation = useCallback(
    async (change?: ExtensionInventoryChange) => {
      await refresh({
        invalidateCache: true,
        ...(change?.providerInstanceId
          ? { onlyProviderInstanceId: change.providerInstanceId }
          : {}),
        // A provider can supply connections before the page has requested them.
        // Ask for them when they change, without making skill toggles check every provider.
        ...(change ? { includeMcpServers: change.affectsConnections } : {}),
      });
    },
    [refresh],
  );
  const loadMcpServers = useCallback(
    async (provider: ProviderExtensionProviderInventory) => {
      const providerId = String(provider.instanceId);
      if (mcpLoadingProviderId === providerId) return false;
      const check = { requestKey: inventoryRequestKey, providerId };
      setMcpCheck(check);
      mcpInventoryRequestedRef.current = true;
      try {
        return await refresh({ includeMcpServers: true, invalidateCache: true, background: true });
      } finally {
        setMcpCheck((current) => (current === check ? null : current));
      }
    },
    [inventoryRequestKey, mcpLoadingProviderId, refresh],
  );
  const loadApps = useCallback(
    async (provider: ProviderExtensionProviderInventory) => {
      const providerId = String(provider.instanceId);
      if (appsLoadingProviderId === providerId) return;
      setAppsLoadingProviderId(providerId);
      appsInventoryRequestedRef.current = true;
      try {
        await refresh({ includeApps: true, invalidateCache: true, background: true });
      } finally {
        setAppsLoadingProviderId((current) => (current === providerId ? null : current));
      }
    },
    [appsLoadingProviderId, refresh],
  );
  const loadPluginCatalog = useCallback(
    async (provider: ProviderExtensionProviderInventory) => {
      const providerId = String(provider.instanceId);
      if (pluginCatalogLoadingProviderId === providerId) return;
      setPluginCatalogLoadingProviderId(providerId);
      pluginCatalogRequestedRef.current = true;
      try {
        await refresh({ includePluginCatalog: true, invalidateCache: true, background: true });
      } finally {
        setPluginCatalogLoadingProviderId((current) => (current === providerId ? null : current));
      }
    },
    [pluginCatalogLoadingProviderId, refresh],
  );

  const providerScopedInventory = useMemo(
    () =>
      (inventory?.providers ?? []).filter((provider) =>
        providerInstanceId
          ? String(provider.instanceId) === providerInstanceId
          : isExtensionInventoryProviderActive(provider),
      ),
    [inventory, providerInstanceId],
  );
  const allPluginItems = useMemo(
    () =>
      providerScopedInventory.flatMap((provider) =>
        provider.plugins.map((plugin) => pluginExtensionItem(provider, plugin)),
      ),
    [providerScopedInventory],
  );
  const allMcpItems = useMemo(
    () =>
      providerScopedInventory.flatMap((provider) =>
        provider.mcpServers.map((server) => mcpExtensionItem(provider, server)),
      ),
    [providerScopedInventory],
  );
  // Both tabs read the same single inventory load; nothing here refetches per tab.
  const allSkillItems = useMemo(
    () =>
      dedupeShadowedSkills(
        providerScopedInventory.flatMap((provider) =>
          provider.skills.map((skill) => skillExtensionItem(provider, skill)),
        ),
        (item) => ({
          providerId: String(item.provider.instanceId),
          name: item.kind === "skill" ? item.skill.name : item.title,
          scope: item.kind === "skill" ? item.skill.scope : undefined,
        }),
      ),
    [providerScopedInventory],
  );
  const skillItems = useMemo(
    () =>
      allSkillItems.filter(
        (item): item is Extract<ExtensionItem, { kind: "skill" }> => item.kind === "skill",
      ),
    [allSkillItems],
  );
  // Bundled skills are bucketed per plugin instead of listed flat, so the groups only ever hold
  // the skills a person wrote themselves.
  const skillGroups = useMemo(
    () =>
      groupExtensionSkills(
        filterExtensionItems(
          skillItems.filter((item) => !item.skill.bundleId?.trim()),
          deferredPageQuery,
        ).filter(
          (item): item is Extract<ExtensionItem, { kind: "skill" }> => item.kind === "skill",
        ),
        (item) => ({
          scope: item.skill.scope,
          bundleId: item.skill.bundleId,
          sortKey: item.title.toLowerCase(),
        }),
      ),
    [deferredPageQuery, skillItems],
  );
  const skillPluginBuckets = useMemo(() => {
    const bundled = skillItems.filter((item) => Boolean(item.skill.bundleId?.trim()));
    const matching = new Set(
      filterExtensionItems(bundled, deferredPageQuery).map((item) => item.id),
    );
    return bucketSkillsByPlugin(bundled, (item) => ({
      bundleId: item.skill.bundleId ?? "",
      label: skillBundleLabel(item.skill),
      sortKey: item.title.toLowerCase(),
      matches: matching.has(item.id),
    }));
  }, [deferredPageQuery, skillItems]);
  const toggleSkillPlugin = useCallback(
    async (item: Extract<ExtensionItem, { kind: "skill" }>, nextEnabled: boolean) => {
      const providersApi = readScopedProvidersApi(scopeEnvironmentId);
      const plugin = skillBundlePlugin(item);
      if (!providersApi || !plugin) return;
      setBusySkillPluginId(plugin.id);
      try {
        const overrideMode = overrideModeForToggle(item.provider, cwd);
        await providersApi.setExtensionPluginEnabled({
          ...actionBaseInput(item, cwd),
          pluginId: plugin.id,
          ...(plugin.scope ? { scope: plugin.scope } : {}),
          enabled: nextEnabled,
          ...(overrideMode ? { overrideMode } : {}),
        });
        await refresh({ invalidateCache: true });
      } catch (toggleError) {
        toastManager.add(
          failureNotice({
            title: `Couldn't ${nextEnabled ? "enable" : "disable"} the plugin`,
            error: toggleError,
          }),
        );
      } finally {
        setBusySkillPluginId((current) => (current === plugin.id ? null : current));
      }
    },
    [cwd, refresh, scopeEnvironmentId],
  );
  const skillCreateProviders = useMemo(
    () => providerScopedInventory.filter(providerSupportsSkillCreate),
    [providerScopedInventory],
  );
  const pluginCapableProviders = useMemo(
    () => providerScopedInventory.filter(providerSupportsPlugins),
    [providerScopedInventory],
  );
  const pluginSourceInstallProviders = useMemo(
    () => providerScopedInventory.filter(providerSupportsPluginSourceInstall),
    [providerScopedInventory],
  );
  const mcpCapableProviders = useMemo(
    () => providerScopedInventory.filter(providerSupportsMcpServers),
    [providerScopedInventory],
  );
  const mcpManageProviders = useMemo(
    () => providerScopedInventory.filter(providerSupportsMcpServerManage),
    [providerScopedInventory],
  );
  const toggleMcpRow = useCallback(
    async (item: Extract<ExtensionItem, { kind: "mcp" }>, nextEnabled: boolean) => {
      const providersApi = readScopedProvidersApi(scopeEnvironmentId);
      if (!providersApi?.setExtensionMcpServerEnabled) return;
      const busyKey = `${item.provider.instanceId}:${item.id}`;
      setBusyMcpKey(busyKey);
      try {
        const overrideMode = overrideModeForMcpToggle(item.provider, cwd);
        await providersApi.setExtensionMcpServerEnabled({
          ...actionBaseInput(item, cwd),
          serverName: item.server.configuredName ?? item.server.name,
          enabled: nextEnabled,
          ...(overrideMode ? { overrideMode } : {}),
        });
        await refreshAfterMutation({
          providerInstanceId: String(item.provider.instanceId),
          affectsConnections: true,
        });
      } catch (toggleError) {
        toastManager.add(
          failureNotice({
            title: `Couldn't ${nextEnabled ? "enable" : "disable"} the connection`,
            error: toggleError,
          }),
        );
      } finally {
        setBusyMcpKey((current) => (current === busyKey ? null : current));
      }
    },
    [cwd, refreshAfterMutation, scopeEnvironmentId],
  );
  useEffect(() => {
    const pending = pendingSelectMcpRef.current;
    if (!pending || !inventory) return;
    if (
      pending.afterGeneratedAt !== undefined &&
      inventory.generatedAt === pending.afterGeneratedAt
    ) {
      return;
    }
    const provider = inventory.providers.find(
      (entry) => String(entry.instanceId) === pending.providerInstanceId,
    );
    if (!provider) return;
    pendingSelectMcpRef.current = null;
    const server = provider.mcpServers.find((entry) => entry.name === pending.serverName);
    if (server) {
      setSelectedItem(mcpExtensionItem(provider, server));
    }
  }, [inventory]);
  const toggleSkillRow = useCallback(
    async (item: Extract<ExtensionItem, { kind: "skill" }>, nextEnabled: boolean) => {
      const providersApi = readScopedProvidersApi(scopeEnvironmentId);
      if (!providersApi) return;
      const busyKey = `${item.provider.instanceId}:${item.skill.path}`;
      setBusySkillPath(busyKey);
      try {
        const overrideMode = overrideModeForToggle(item.provider, cwd);
        await providersApi.setExtensionSkillEnabled({
          ...actionBaseInput(item, cwd),
          path: item.skill.path,
          enabled: nextEnabled,
          ...(overrideMode ? { overrideMode } : {}),
        });
        await refresh({ invalidateCache: true });
      } catch (toggleError) {
        toastManager.add(
          failureNotice({
            title: `Couldn't ${nextEnabled ? "enable" : "disable"} the skill`,
            error: toggleError,
          }),
        );
      } finally {
        setBusySkillPath((current) => (current === busyKey ? null : current));
      }
    },
    [cwd, refresh, scopeEnvironmentId],
  );

  // Apps are a Codex concept; other drivers report an empty list.
  const codexProviders = useMemo(
    () => providerScopedInventory.filter(providerSupportsApps),
    [providerScopedInventory],
  );
  const allAppItems = useMemo(
    () =>
      codexProviders.flatMap((provider) =>
        provider.apps.map((app) => appExtensionItem(provider, app)),
      ),
    [codexProviders],
  );
  const appsCatalogProvider = codexProviders.find(
    (provider) =>
      provider.appsCatalogStatus === "deferred" || provider.appsCatalogStatus === "error",
  );
  // The catalog is the only part still worth a round-trip; the connected list is already here.
  const appsCatalogPending = codexProviders.some(
    (provider) => provider.appsCatalogStatus === "deferred",
  );
  const appsSection = useMemo((): ExtensionSectionConfig => {
    // The connected apps come from the local snapshot on every load. Only the full ChatGPT
    // directory behind Browse costs a backend round-trip.
    const connected = allAppItems.filter(extensionItemInstalled);
    const catalogCount = allAppItems.length - connected.length;
    const truncated = codexProviders.some((provider) => provider.appsTruncated);
    const failed = codexProviders.some((provider) => provider.appsStatus === "error");
    const catalogFailed = codexProviders.some((provider) => provider.appsCatalogStatus === "error");
    return {
      key: "apps",
      title: "Apps",
      label: "Apps",
      browseLabel: appsCatalogPending
        ? "Browse all apps"
        : catalogCount > 0
          ? `Browse ${catalogCount}${truncated ? "+" : ""} more`
          : "Browse all apps",
      icon: <BotIcon className="size-3.5" />,
      items: sortExtensionItems(filterExtensionItems(connected, deferredPageQuery), "recommended"),
      browseItems: sortExtensionItems(
        filterExtensionItems(allAppItems, deferredPageQuery),
        "recommended",
      ),
      totalCount: connected.length,
      emptyLabel: failed ? "Apps failed to load." : "No connected apps.",
      statusMessage: codexProviders.find((provider) => provider.appsMessage)?.appsMessage,
      loadLabel: failed || catalogFailed ? "Retry apps" : undefined,
      isLoading: appsLoadingProviderId !== null,
      loadFailed: catalogFailed,
      ...(appsCatalogProvider ? { onLoad: () => void loadApps(appsCatalogProvider) } : {}),
    };
  }, [
    allAppItems,
    appsCatalogPending,
    appsCatalogProvider,
    appsLoadingProviderId,
    codexProviders,
    deferredPageQuery,
    loadApps,
  ]);
  // Browse is the moment the catalog is actually wanted, so opening it starts the fetch and the
  // dialog shows its own loading state rather than an empty list behind a dead button.
  const browseApps = useCallback(() => {
    setIsBrowsingApps(true);
    if (appsCatalogPending && appsCatalogProvider) void loadApps(appsCatalogProvider);
  }, [appsCatalogPending, appsCatalogProvider, loadApps]);
  const customizationBudgets = useMemo(
    () =>
      providerScopedInventory.flatMap((provider) =>
        provider.customizationBudget ? [{ provider, budget: provider.customizationBudget }] : [],
      ),
    [providerScopedInventory],
  );
  const projectOverrideProvidersLabel = useMemo(() => {
    if (scopeCwd === null) return null;
    const names = [
      ...new Set(
        providerScopedInventory
          .filter((provider) => provider.capabilities?.projectOverrides === true)
          .map((provider) => providerTitle(provider)),
      ),
    ];
    if (names.length === 0) return null;
    if (names.length === 1) return names[0]!;
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  }, [providerScopedInventory, scopeCwd]);
  const mcpProjectOverrideProvidersLabel = useMemo(() => {
    if (scopeCwd === null) return null;
    const names = [
      ...new Set(
        providerScopedInventory
          .filter((provider) => provider.capabilities?.mcpProjectOverrides === true)
          .map((provider) => providerTitle(provider)),
      ),
    ];
    if (names.length === 0) return null;
    if (names.length === 1) return names[0]!;
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  }, [providerScopedInventory, scopeCwd]);
  const searchedInstalledPlugins = useMemo(
    () =>
      sortExtensionItems(
        filterExtensionItems(allPluginItems.filter(extensionItemInstalled), deferredPageQuery),
        "recommended",
      ).filter(
        (item): item is Extract<ExtensionItem, { kind: "plugin" }> => item.kind === "plugin",
      ),
    [allPluginItems, deferredPageQuery],
  );
  const togglePluginRow = useCallback(
    async (item: Extract<ExtensionItem, { kind: "plugin" }>, nextEnabled: boolean) => {
      const providersApi = readScopedProvidersApi(scopeEnvironmentId);
      if (!providersApi) return;
      setBusyPluginId(item.plugin.id);
      try {
        const overrideMode = overrideModeForToggle(item.provider, cwd);
        await providersApi.setExtensionPluginEnabled({
          ...actionBaseInput(item, cwd),
          pluginId: item.plugin.id,
          ...(item.plugin.scope ? { scope: item.plugin.scope } : {}),
          enabled: nextEnabled,
          ...(overrideMode ? { overrideMode } : {}),
        });
        await refresh({ invalidateCache: true });
      } catch (toggleError) {
        toastManager.add(
          failureNotice({
            title: `Couldn't ${nextEnabled ? "enable" : "disable"} the plugin`,
            error: toggleError,
          }),
        );
      } finally {
        setBusyPluginId((current) => (current === item.plugin.id ? null : current));
      }
    },
    [cwd, refresh, scopeEnvironmentId],
  );
  // Marketplaces are plumbing, not a destination: one line naming them, management behind it.
  const marketplaceSummary = useMemo(() => {
    const names = providerScopedInventory.flatMap((provider) =>
      provider.marketplaces.map((marketplace) => marketplace.displayName ?? marketplace.name),
    );
    if (names.length === 0) return null;
    return `${names.length} ${names.length === 1 ? "source" : "sources"}: ${names.join(", ")}`;
  }, [providerScopedInventory]);
  const searchedConnections = useMemo(
    () => sortExtensionItems(filterExtensionItems(allMcpItems, deferredPageQuery), "recommended"),
    [allMcpItems, deferredPageQuery],
  );
  // MCP status is fetched lazily, so the one action that reveals connection auth belongs with the
  // connections, not buried under skills. Refresh is global, so one provider drives them all.
  const mcpAuthCheckProvider = providerScopedInventory.find(
    (provider) => provider.mcpServersStatus === "deferred" || provider.mcpServersStatus === "error",
  );
  const mcpAuthCheckFailed = providerScopedInventory.some(
    (provider) => provider.mcpServersStatus === "error",
  );
  // Why a check failed, since the retry button alone does not say.
  const mcpFailureMessages = providerScopedInventory.flatMap((provider) =>
    provider.mcpServersStatus === "error" && provider.mcpServersMessage
      ? [`${providerTitle(provider)}: ${provider.mcpServersMessage}`]
      : [],
  );
  const allHookRows = useMemo(
    () =>
      providerScopedInventory.flatMap((provider) =>
        (provider.hooks ?? []).map((hook): ExtensionHookRow => ({ provider, hook })),
      ),
    [providerScopedInventory],
  );
  const searchedHookRows = useMemo(() => {
    const query = deferredPageQuery.trim().toLowerCase();
    if (!query) return allHookRows;
    return allHookRows.filter(({ hook }) =>
      [hook.event, hook.matcher, hook.command, hookSourceLabel(hook)].some((value) =>
        value?.toLowerCase().includes(query),
      ),
    );
  }, [allHookRows, deferredPageQuery]);
  const hookMessages = providerScopedInventory.flatMap((provider) =>
    provider.hooksMessage ? [`${providerTitle(provider)}: ${provider.hooksMessage}`] : [],
  );
  // The MCP health checks take seconds, so the first load skips them and plugins and skills show
  // right away. Connections then fill in on their own, once per scope, after that load lands (a
  // cached inventory is about to be refreshed anyway). A failed check waits for the retry button.
  const mcpDeferredProvider = providerScopedInventory.find(
    (provider) => provider.mcpServersStatus === "deferred",
  );
  const [autoMcpRetry, setAutoMcpRetry] = useState(0);
  useEffect(() => {
    if (tab !== "plugins" || isLoading || error !== null || !mcpDeferredProvider) return;
    if (mcpLoadingProviderId !== null) return;
    if (appliedInventoryKey !== inventoryRequestKey) return;
    if (autoMcpCheckRef.current?.requestKey === inventoryRequestKey) return;
    const check = { requestKey: inventoryRequestKey };
    autoMcpCheckRef.current = check;
    void loadMcpServers(mcpDeferredProvider).then((applied) => {
      // A change reloaded first and superseded the check, so connections are still unchecked.
      // Clear the once-per-scope mark and nudge the effect to run it again.
      if (applied || autoMcpCheckRef.current !== check) return;
      autoMcpCheckRef.current = null;
      setAutoMcpRetry((count) => count + 1);
    });
  }, [
    appliedInventoryKey,
    autoMcpRetry,
    error,
    inventoryRequestKey,
    isLoading,
    loadMcpServers,
    mcpDeferredProvider,
    mcpLoadingProviderId,
    tab,
  ]);

  // The store is only loaded behind Browse, the same way the apps directory is.
  const pluginCatalogProvider = providerScopedInventory.find(
    (provider) =>
      provider.pluginCatalogStatus === "deferred" || provider.pluginCatalogStatus === "error",
  );
  const pluginCatalogPending = providerScopedInventory.some(
    (provider) => provider.pluginCatalogStatus === "deferred",
  );
  const catalogSection = useMemo((): ExtensionSectionConfig => {
    const installed = searchedInstalledPlugins;
    const browseItems = sortExtensionItems(
      filterExtensionItems(allPluginItems, deferredPageQuery),
      "recommended",
    );
    const catalogFailed = providerScopedInventory.some(
      (provider) => provider.pluginCatalogStatus === "error",
    );
    return {
      key: "plugins",
      title: "Plugins",
      label: "Plugins",
      browseLabel: "Browse catalog",
      icon: <PlugIcon className="size-3.5" />,
      items: installed,
      browseItems,
      totalCount: installed.length,
      emptyLabel: "No plugins installed.",
      loadLabel: catalogFailed ? "Retry catalog" : undefined,
      isLoading: pluginCatalogLoadingProviderId !== null,
      loadFailed: catalogFailed,
      ...(pluginCatalogProvider
        ? { onLoad: () => void loadPluginCatalog(pluginCatalogProvider) }
        : {}),
    };
  }, [
    allPluginItems,
    deferredPageQuery,
    loadPluginCatalog,
    pluginCatalogLoadingProviderId,
    pluginCatalogProvider,
    providerScopedInventory,
    searchedInstalledPlugins,
  ]);
  // Opening Browse is the moment the store is wanted, so it starts the fetch and the dialog shows
  // its own loading state over the installed plugins already on screen.
  const browseCatalog = useCallback(() => {
    setIsBrowsingCatalog(true);
    if (pluginCatalogPending && pluginCatalogProvider)
      void loadPluginCatalog(pluginCatalogProvider);
  }, [loadPluginCatalog, pluginCatalogPending, pluginCatalogProvider]);

  // Only what the first load knows. Connections that need sign-in arrive seconds later with the MCP
  // check, and listing them here pushed the page down under the reader; the Connections list
  // already leads with them, badged.
  const attentionEntries = useMemo((): ReadonlyArray<ExtensionAttentionEntry> => {
    const providerIssues = providerScopedInventory.flatMap((provider) =>
      provider.status === "error" || provider.status === "partial"
        ? [
            {
              key: `provider:${provider.instanceId}`,
              title: providerTitle(provider),
              detail: provider.message ?? "Inventory partially loaded.",
            },
          ]
        : [],
    );
    const marketplaceIssues = providerScopedInventory.flatMap((provider) =>
      provider.marketplaces.flatMap((marketplace) =>
        marketplace.loadError
          ? [
              {
                key: `marketplace:${provider.instanceId}:${marketplace.name}`,
                title: marketplace.displayName ?? marketplace.name,
                detail: marketplace.loadError,
              },
            ]
          : [],
      ),
    );
    return [...providerIssues, ...marketplaceIssues];
  }, [providerScopedInventory]);

  return (
    <ExtensionsScopeContext.Provider value={scopeContextValue}>
      <SettingsPageContainer
        wide
        placeScopeClick={placeArrival?.key === scopeKey ? placeArrival.click : ""}
      >
        {isInitialInventoryLoading ? (
          <span className="sr-only" role="status">
            Loading plugins and connections
          </span>
        ) : null}
        <div className="space-y-4">
          <div className="flex items-end justify-between gap-3 border-b border-border">
            <div className="flex items-center gap-5" role="tablist" aria-label="Plugins and skills">
              <PageTabButton
                label="Plugins"
                count={allPluginItems.filter(extensionItemInstalled).length}
                active={tab === "plugins"}
                panelId="extensions-tab-plugins"
                onClick={() => selectTab("plugins")}
              />
              <PageTabButton
                label="Skills"
                count={allSkillItems.length}
                active={tab === "skills"}
                panelId="extensions-tab-skills"
                onClick={() => selectTab("skills")}
              />
            </div>
            <div className="min-w-0 truncate pb-2 text-[11px] text-muted-foreground">
              {isLoading ? (
                <span className="inline-flex items-center gap-1.5">
                  <LoaderIcon className="size-3 animate-spin" />
                  Loading
                </span>
              ) : inventory?.generatedAt ? (
                `Loaded ${new Date(inventory.generatedAt).toLocaleTimeString()}${
                  lastInventoryLoadMs !== null ? ` in ${formatDuration(lastInventoryLoadMs)}` : ""
                }`
              ) : null}
            </div>
          </div>
          {scope !== null && !scopeIsReachable ? (
            <p className="text-xs text-muted-foreground">{scopeMachineLabel} is not connected.</p>
          ) : null}
          <Input
            nativeInput
            value={pageQuery}
            placeholder={tab === "skills" ? "Search skills" : "Search plugins and connections"}
            aria-label={tab === "skills" ? "Search skills" : "Search plugins and connections"}
            onChange={(event) => setPageQuery(event.currentTarget.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <ExtensionProviderFilter
              options={providerOptions}
              value={providerInstanceId || null}
              onChange={(instanceId) => {
                if (instanceId === null) {
                  setProviderFilter(null);
                } else if (scopeEnvironmentId) {
                  setProviderFilter({ environmentId: scopeEnvironmentId, instanceId });
                }
              }}
            />
            {scopeGroups.length > 0 ? (
              <ExtensionScopePicker
                groups={scopeGroups}
                scope={scope}
                onScopeChange={(selection) => {
                  cancelScopeArrival();
                  setPlaceArrival(null);
                  setRememberedScope(selection);
                }}
              />
            ) : null}
          </div>
          {customizationBudgets.length > 0 ? (
            <div className="space-y-2">
              {customizationBudgets.map(({ provider, budget }) => (
                <CustomizationBudgetStrip
                  key={provider.instanceId}
                  provider={provider}
                  budget={budget}
                />
              ))}
            </div>
          ) : null}
        </div>

        {tab === "plugins" ? (
          <>
            <SettingsSection
              bare
              place="plugins.installed"
              description={
                projectOverrideProvidersLabel
                  ? `Plugin packages installed on this machine. Toggles for ${projectOverrideProvidersLabel} apply only to this project.`
                  : "Plugin packages installed on this machine. They can bundle skills, commands, and connections."
              }
              headerAction={
                pluginCapableProviders.length > 0 || pluginSourceInstallProviders.length > 0 ? (
                  <div className="flex items-center gap-1.5">
                    {pluginSourceInstallProviders.length > 0 ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setIsInstallingPluginSource(true)}
                      >
                        <PackagePlusIcon className="size-3.5" />
                        Install from source
                      </Button>
                    ) : null}
                    {pluginCapableProviders.length > 0 ? (
                      <Button size="xs" variant="outline" onClick={browseCatalog}>
                        <SearchIcon className="size-3.5" />
                        Browse catalog
                      </Button>
                    ) : null}
                  </div>
                ) : undefined
              }
            >
              <div className="space-y-4" id="extensions-tab-plugins" role="tabpanel">
                {isInitialInventoryLoading ? (
                  <InstalledPluginsSkeleton />
                ) : (
                  <InstalledPluginsList
                    items={searchedInstalledPlugins}
                    environmentId={selectedEnvironmentId}
                    busyPluginId={busyPluginId}
                    emptyLabel={
                      pluginCapableProviders.length === 0 && providerScopedInventory.length > 0
                        ? `${selectedProviderOption?.label ?? "Selected providers"} does not manage plugins here.`
                        : "No plugins installed."
                    }
                    onSelect={setSelectedItem}
                    onToggle={(target, nextEnabled) => void togglePluginRow(target, nextEnabled)}
                  />
                )}
                <NeedsAttention entries={attentionEntries} onSelect={setSelectedItem} />
              </div>
            </SettingsSection>

            {codexProviders.length > 0 ? (
              <SettingsSection
                bare
                place="plugins.apps"
                description="Apps connected to your ChatGPT account. They run on OpenAI's servers and only work with Codex."
              >
                <div>
                  <ExtensionPreviewSection
                    environmentId={selectedEnvironmentId}
                    title={appsSection.title}
                    items={appsSection.items}
                    totalCount={appsSection.totalCount}
                    isTruncated={appsSection.isTruncated}
                    emptyLabel={appsSection.emptyLabel}
                    statusMessage={appsSection.statusMessage}
                    loadLabel={appsSection.loadLabel}
                    isLoading={appsSection.isLoading}
                    onLoad={appsSection.onLoad}
                    filterText={deferredPageQuery}
                    onSelect={setSelectedItem}
                    panelId="extensions-apps"
                    browseLabel={appsSection.browseLabel}
                    browseAvailable
                    onBrowse={browseApps}
                  />
                </div>
              </SettingsSection>
            ) : null}
          </>
        ) : (
          <SettingsSection
            place="plugins.skills"
            description={
              projectOverrideProvidersLabel
                ? `Instruction files that teach an agent one kind of task. Toggles for ${projectOverrideProvidersLabel} apply only to this project.`
                : "Instruction files that teach an agent one kind of task. Stored as folders on this machine."
            }
            headerAction={
              <div className="flex items-center gap-2">
                {hasInventory && isLoading ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <LoaderIcon className="size-3 animate-spin" />
                    Refreshing
                  </span>
                ) : null}
                {skillCreateProviders.length > 0 ? (
                  <Button size="xs" variant="outline" onClick={() => setIsCreatingSkill(true)}>
                    <PackagePlusIcon className="size-3.5" />
                    New skill
                  </Button>
                ) : null}
              </div>
            }
          >
            <div id="extensions-tab-skills" role="tabpanel">
              {isInitialInventoryLoading ? (
                <SkillListSkeleton />
              ) : skillGroups.length > 0 || skillPluginBuckets.length > 0 ? (
                <>
                  {skillGroups.map((group) => (
                    <div key={group.key}>
                      <div className="border-t border-group-divider px-3.5 pt-2.5 pb-1 text-xs font-medium text-muted-foreground first:border-t-0">
                        {group.label}
                      </div>
                      {group.items.map((item) => {
                        const rowKey = `${item.provider.instanceId}:${item.skill.path}`;
                        return (
                          <SkillListRow
                            key={rowKey}
                            item={item}
                            environmentId={selectedEnvironmentId}
                            isBusy={busySkillPath === rowKey}
                            onSelect={setSelectedItem}
                            onToggle={(target, nextEnabled) =>
                              void toggleSkillRow(target, nextEnabled)
                            }
                          />
                        );
                      })}
                    </div>
                  ))}
                  {skillPluginBuckets.length > 0 ? (
                    <div>
                      <div className="border-t border-group-divider px-3.5 pt-2.5 pb-1 text-xs font-medium text-muted-foreground">
                        {EXTENSION_SKILL_GROUP_LABELS.plugin}
                      </div>
                      {skillPluginBuckets.map((bucket) => {
                        const first = bucket.matching[0]!;
                        const plugin = skillBundlePlugin(first);
                        return (
                          <SkillPluginGroup
                            key={bucket.bundleId}
                            bucket={bucket}
                            plugin={plugin}
                            environmentId={selectedEnvironmentId}
                            expanded={
                              bucket.autoExpand || expandedSkillPlugins.includes(bucket.bundleId)
                            }
                            isBusy={busySkillPluginId === plugin?.id}
                            onToggleExpanded={() =>
                              setExpandedSkillPlugins((current) =>
                                current.includes(bucket.bundleId)
                                  ? current.filter((id) => id !== bucket.bundleId)
                                  : [...current, bucket.bundleId],
                              )
                            }
                            onTogglePlugin={(nextEnabled) =>
                              void toggleSkillPlugin(first, nextEnabled)
                            }
                            onSelect={setSelectedItem}
                          />
                        );
                      })}
                    </div>
                  ) : null}
                </>
              ) : (
                <SettingsRow
                  title={
                    !scopeIsReachable ? (
                      scope === null ? (
                        "No machine available"
                      ) : (
                        `${scopeMachineLabel} is not connected`
                      )
                    ) : isLoading ? (
                      <span className="inline-flex items-center gap-2">
                        <LoaderIcon className="size-3.5 animate-spin" />
                        Loading skills
                      </span>
                    ) : error ? (
                      "Inventory failed to load"
                    ) : allSkillItems.length > 0 ? (
                      "No matching skills"
                    ) : (
                      "No skills reported"
                    )
                  }
                  description={
                    !scopeIsReachable
                      ? scope === null
                        ? "Add a computer or a project to inspect skills."
                        : "Reconnect this machine to inspect its skills."
                      : isLoading
                        ? "Reading skills from configured providers."
                        : error
                          ? "The inventory could not be loaded. Details are shown above."
                          : allSkillItems.length > 0
                            ? "No skill matches the search above."
                            : scopeCwd === null
                              ? "No skills were reported on this machine."
                              : "No skills were reported for this project."
                  }
                />
              )}
            </div>
          </SettingsSection>
        )}

        {tab === "plugins" ? (
          <>
            <SettingsSection
              place="plugins.connections"
              description={
                mcpProjectOverrideProvidersLabel
                  ? `MCP servers your agents can use. Toggles for ${mcpProjectOverrideProvidersLabel} apply only to this project.`
                  : undefined
              }
              headerAction={
                mcpAuthCheckProvider || mcpManageProviders.length > 0 ? (
                  <div className="flex items-center gap-1.5">
                    {mcpManageProviders.length > 0 ? (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setMcpDialogState({ open: true, editing: null })}
                      >
                        <PlusIcon className="size-3.5" />
                        Add connection
                      </Button>
                    ) : null}
                    {mcpAuthCheckProvider ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={mcpLoadingProviderId !== null}
                        onClick={() => void loadMcpServers(mcpAuthCheckProvider)}
                      >
                        {mcpLoadingProviderId !== null ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          <KeyRoundIcon className="size-3.5" />
                        )}
                        {mcpAuthCheckFailed ? "Retry MCP auth" : "Check MCP auth"}
                      </Button>
                    ) : null}
                  </div>
                ) : null
              }
            >
              <div className="px-3.5 py-2.5">
                {isInitialInventoryLoading ? (
                  <ConnectionsTableSkeleton />
                ) : (
                  <ConnectionsTable
                    items={searchedConnections}
                    environmentId={selectedEnvironmentId}
                    busyMcpKey={busyMcpKey}
                    // A deferred provider is about to be checked, so "none configured" would lie.
                    isLoading={
                      isLoading ||
                      mcpLoadingProviderId !== null ||
                      mcpDeferredProvider !== undefined
                    }
                    emptyLabel={
                      mcpCapableProviders.length === 0 && providerScopedInventory.length > 0
                        ? `${selectedProviderOption?.label ?? "Selected providers"} does not report MCP connections here.`
                        : "No connections configured."
                    }
                    onSelect={setSelectedItem}
                    onToggle={(target, nextEnabled) => void toggleMcpRow(target, nextEnabled)}
                  />
                )}
                {mcpFailureMessages.map((message) => (
                  <div key={message} className="mt-1 text-[11px] text-muted-foreground">
                    {message}
                  </div>
                ))}
              </div>
            </SettingsSection>

            {/* Only shown when a provider has hooks: most setups have none, and an empty
                section for config Threadlines cannot edit would be noise. */}
            {allHookRows.length > 0 || hookMessages.length > 0 ? (
              <SettingsSection
                place="plugins.hooks"
                description="Commands providers run on their own at set points, like before a tool runs. They live in each provider's config files."
              >
                <div className="px-3.5 py-2.5">
                  <HooksList rows={searchedHookRows} />
                  {hookMessages.map((message) => (
                    <div key={message} className="mt-1 text-[11px] text-muted-foreground">
                      {message}
                    </div>
                  ))}
                </div>
              </SettingsSection>
            ) : null}

            {marketplaceSummary || codexProviders.length > 0 ? (
              <SettingsSection place="plugins.advanced">
                {marketplaceSummary ? (
                  <SettingsRow
                    place="plugins.marketplaceSources"
                    description={
                      <span className="block truncate" title={marketplaceSummary}>
                        {marketplaceSummary}
                      </span>
                    }
                    control={
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setShowMarketplaces((open) => !open)}
                        aria-expanded={showMarketplaces}
                      >
                        <ChevronDownIcon
                          className={`size-3.5 transition-transform ${showMarketplaces ? "" : "-rotate-90"}`}
                        />
                        Manage
                      </Button>
                    }
                  >
                    {showMarketplaces ? (
                      <div className="mt-3 space-y-3 border-t border-group-divider py-3">
                        {pluginCapableProviders.map((provider) => (
                          <MarketplacesBlock
                            key={provider.instanceId}
                            provider={provider}
                            cwd={cwd}
                            onMutated={refreshAfterMutation}
                          />
                        ))}
                      </div>
                    ) : null}
                  </SettingsRow>
                ) : null}
                {codexProviders.length > 0 ? (
                  <SettingsRow
                    place="plugins.mcpContext"
                    description={providerThreadContextDescription}
                    control={
                      <div className="flex w-full items-center justify-between gap-2 sm:w-auto sm:justify-end">
                        <Badge
                          size="sm"
                          variant={providerThreadContextSource === "none" ? "outline" : "success"}
                        >
                          {providerThreadContextSource === "manual"
                            ? "Manual"
                            : providerThreadContextSource === "auto"
                              ? "Auto"
                              : "No context"}
                        </Badge>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => setShowAdvancedContext((open) => !open)}
                          aria-expanded={showAdvancedContext}
                        >
                          <ChevronDownIcon
                            className={`size-3.5 transition-transform ${showAdvancedContext ? "" : "-rotate-90"}`}
                          />
                          Advanced
                        </Button>
                      </div>
                    }
                  >
                    {showAdvancedContext ? (
                      <div className="mt-3 grid gap-3 border-t border-group-divider py-3 sm:grid-cols-[minmax(0,1fr)_minmax(16rem,20rem)] sm:items-start">
                        <div className="min-w-0 space-y-1">
                          <div className="text-[11.5px] font-medium text-muted-foreground">
                            Detected context
                          </div>
                          <div
                            className="truncate font-mono text-[11px] text-foreground/80"
                            title={detectedProviderThreadId || undefined}
                          >
                            {detectedProviderThreadId || "No active Codex thread detected"}
                          </div>
                          <p className="text-[11px] text-muted-foreground">
                            Leave the override empty to use the detected active session.
                          </p>
                        </div>
                        <Input
                          nativeInput
                          value={manualProviderThreadId}
                          onChange={(event) => {
                            setManualThreadOverride({ scopeKey, value: event.currentTarget.value });
                            invalidateInventoryRefresh();
                          }}
                          placeholder="override provider thread id"
                          className="w-full"
                          aria-label="Override provider thread id"
                        />
                      </div>
                    ) : null}
                  </SettingsRow>
                ) : null}
              </SettingsSection>
            ) : null}
          </>
        ) : null}

        <ExtensionBrowserDialog
          environmentId={selectedEnvironmentId}
          section={isBrowsingCatalog ? catalogSection : null}
          providerLabel={
            providerInstanceId ? (selectedProviderOption?.label ?? "") : "All providers"
          }
          initialQuery={pageQuery}
          onClose={() => setIsBrowsingCatalog(false)}
          onSelect={(item) => {
            setIsBrowsingCatalog(false);
            setSelectedItem(item);
          }}
        />
        <ExtensionBrowserDialog
          environmentId={selectedEnvironmentId}
          section={isBrowsingApps ? appsSection : null}
          providerLabel={
            providerInstanceId ? (selectedProviderOption?.label ?? "") : "All providers"
          }
          initialQuery={pageQuery}
          onClose={() => setIsBrowsingApps(false)}
          onSelect={(item) => {
            setIsBrowsingApps(false);
            setSelectedItem(item);
          }}
        />
        {/* Each computer gets its own forms, so a save that fails late shows in no other's. */}
        <NewSkillDialog
          key={`skill-${shownScope.restarts}`}
          open={isCreatingSkill}
          providers={skillCreateProviders}
          cwd={cwd}
          onClose={() => unlessMoved(() => setIsCreatingSkill(false))}
          onCreated={refreshAfterMutation}
          onFailure={(error) => reportFailureAfterMove("Couldn't create the skill", error)}
        />
        <McpServerDialog
          key={`connection-${shownScope.restarts}`}
          open={mcpDialogState.open}
          editing={mcpDialogState.open ? mcpDialogState.editing : null}
          providers={mcpManageProviders}
          cwd={cwd}
          providersApi={() => {
            const api = readScopedProvidersApi(scopeEnvironmentId);
            if (!api) throw new Error("This machine is not connected.");
            return api;
          }}
          onClose={() => unlessMoved(() => setMcpDialogState({ open: false }))}
          onFailure={(error) => reportFailureAfterMove("Couldn't save the connection", error)}
          onSaved={async (saved) => {
            if (saved.isOAuth) {
              unlessMoved(() => {
                pendingSelectMcpRef.current = {
                  providerInstanceId: saved.providerInstanceId,
                  serverName: saved.serverName,
                  afterGeneratedAt: inventory?.generatedAt,
                };
              });
            }
            await refreshAfterMutation({
              providerInstanceId: saved.providerInstanceId,
              affectsConnections: true,
            });
          }}
        />
        <InstallPluginSourceDialog
          key={`source-${shownScope.restarts}`}
          open={isInstallingPluginSource}
          providers={pluginSourceInstallProviders}
          cwd={cwd}
          providersApi={() => {
            const api = readScopedProvidersApi(scopeEnvironmentId);
            if (!api) throw new Error("This machine is not connected.");
            return api;
          }}
          onClose={() => unlessMoved(() => setIsInstallingPluginSource(false))}
          onFailure={(error) => reportFailureAfterMove("Couldn't install the plugin", error)}
          onInstalled={async (targetProviderId) => {
            await refreshAfterMutation({
              providerInstanceId: targetProviderId,
              affectsConnections: true,
            });
          }}
        />
        <ExtensionDetailDialog
          item={selectedItem}
          environmentId={selectedEnvironmentId}
          cwd={cwd}
          machineLabel={scopeMachineLabel}
          providerThreadId={effectiveProviderThreadId}
          onClose={() => setSelectedItem(null)}
          onSelectItem={setSelectedItem}
          onEditMcpServer={(provider, server) => {
            setSelectedItem(null);
            setMcpDialogState({ open: true, editing: { provider, server } });
          }}
          onInventoryMutated={refreshAfterMutation}
          lastAction={selectedItemLastAction}
          onActionHistoryChange={recordItemActionHistory}
        />
      </SettingsPageContainer>
    </ExtensionsScopeContext.Provider>
  );
}
