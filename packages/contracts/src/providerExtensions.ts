import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

export const ProviderExtensionsInventoryInput = Schema.Struct({
  cwd: Schema.optional(TrimmedNonEmptyString),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  providerThreadId: Schema.optional(TrimmedNonEmptyString),
  includeMcpServers: Schema.optional(Schema.Boolean),
  includeApps: Schema.optional(Schema.Boolean),
  /**
   * Include every plugin the marketplaces offer, not just the installed ones. Codex's store runs to
   * thousands of entries, so only Browse asks for it. Omitted means included, for older clients.
   */
  includePluginCatalog: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionsInventoryInput = typeof ProviderExtensionsInventoryInput.Type;

export const ProviderExtensionProviderStatus = Schema.Literals([
  "ready",
  "partial",
  "error",
  "disabled",
  "unsupported",
]);
export type ProviderExtensionProviderStatus = typeof ProviderExtensionProviderStatus.Type;

export const ProviderExtensionPlugin = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  displayName: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  installed: Schema.optional(Schema.Boolean),
  source: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optional(TrimmedNonEmptyString),
  authPolicy: Schema.optional(TrimmedNonEmptyString),
  installPolicy: Schema.optional(TrimmedNonEmptyString),
  availability: Schema.optional(TrimmedNonEmptyString),
  marketplaceName: Schema.optional(TrimmedNonEmptyString),
  marketplacePath: Schema.optional(TrimmedNonEmptyString),
  remoteMarketplaceName: Schema.optional(TrimmedNonEmptyString),
  version: Schema.optional(TrimmedNonEmptyString),
  availableVersion: Schema.optional(TrimmedNonEmptyString),
  developerName: Schema.optional(TrimmedNonEmptyString),
  category: Schema.optional(TrimmedNonEmptyString),
  websiteUrl: Schema.optional(TrimmedNonEmptyString),
  keywords: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  installPath: Schema.optional(TrimmedNonEmptyString),
  installedAt: Schema.optional(IsoDateTime),
  lastUpdated: Schema.optional(IsoDateTime),
  installCount: Schema.optional(NonNegativeInt),
  projectPath: Schema.optional(TrimmedNonEmptyString),
  /** Remote logo URL the browser can load directly. */
  iconUrl: Schema.optional(TrimmedNonEmptyString),
  /** Absolute local logo path; the browser reaches it through the plugin icon route. */
  iconPath: Schema.optional(TrimmedNonEmptyString),
  /** Promoted by the provider's catalog, used to seed browsing before the user searches. */
  featured: Schema.optional(Schema.Boolean),
  /** True when the selected project overrides this plugin's machine-wide enabled state. */
  projectOverride: Schema.optional(Schema.Boolean),
  /** Machine-wide default enabled state when `projectOverride` is true. */
  defaultEnabled: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionPlugin = typeof ProviderExtensionPlugin.Type;

export const ProviderExtensionMarketplace = Schema.Struct({
  name: TrimmedNonEmptyString,
  displayName: Schema.optional(TrimmedNonEmptyString),
  /** Where the marketplace came from: a git URL, a GitHub repo, or a local path. */
  source: Schema.optional(TrimmedNonEmptyString),
  path: Schema.optional(TrimmedNonEmptyString),
  pluginCount: Schema.optional(NonNegativeInt),
  installedPluginCount: Schema.optional(NonNegativeInt),
  /** Remote catalogs have no local manifest and cannot be removed locally. */
  remote: Schema.optional(Schema.Boolean),
  removable: Schema.optional(Schema.Boolean),
  loadError: Schema.optional(TrimmedString),
});
export type ProviderExtensionMarketplace = typeof ProviderExtensionMarketplace.Type;

/**
 * A single thing a plugin contributes to a session. Both providers describe plugins as bundles of
 * these, so the settings UI can render one shape regardless of where the data came from.
 */
export const ProviderExtensionPluginComponentKind = Schema.Literals([
  "skill",
  "agent",
  "hook",
  "mcpServer",
  "rule",
  "app",
  "appTemplate",
  "scheduledTask",
  "lspServer",
]);
export type ProviderExtensionPluginComponentKind = typeof ProviderExtensionPluginComponentKind.Type;

export const ProviderExtensionPluginComponent = Schema.Struct({
  kind: ProviderExtensionPluginComponentKind,
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedString),
  /** Short qualifier shown beside the name, e.g. a hook event name or an MCP transport. */
  detail: Schema.optional(TrimmedNonEmptyString),
  /** Filesystem path, when the component maps to an inventory item keyed by path (skills). */
  path: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionPluginComponent = typeof ProviderExtensionPluginComponent.Type;

export const ProviderExtensionPluginComponentTokenCost = Schema.Struct({
  name: TrimmedNonEmptyString,
  alwaysOnTokens: Schema.optional(NonNegativeInt),
  onInvokeTokens: Schema.optional(NonNegativeInt),
});
export type ProviderExtensionPluginComponentTokenCost =
  typeof ProviderExtensionPluginComponentTokenCost.Type;

/** Estimated context cost of installing a plugin. Only Claude reports this today. */
export const ProviderExtensionPluginTokenCost = Schema.Struct({
  alwaysOnTokens: Schema.optional(NonNegativeInt),
  components: Schema.Array(ProviderExtensionPluginComponentTokenCost),
});
export type ProviderExtensionPluginTokenCost = typeof ProviderExtensionPluginTokenCost.Type;

export const ProviderExtensionPluginDetail = Schema.Struct({
  pluginId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  displayName: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(TrimmedString),
  version: Schema.optional(TrimmedNonEmptyString),
  developerName: Schema.optional(TrimmedNonEmptyString),
  websiteUrl: Schema.optional(TrimmedNonEmptyString),
  repositoryUrl: Schema.optional(TrimmedNonEmptyString),
  license: Schema.optional(TrimmedNonEmptyString),
  marketplaceName: Schema.optional(TrimmedNonEmptyString),
  marketplacePath: Schema.optional(TrimmedNonEmptyString),
  shareUrl: Schema.optional(TrimmedNonEmptyString),
  components: Schema.Array(ProviderExtensionPluginComponent),
  tokenCost: Schema.optional(ProviderExtensionPluginTokenCost),
});
export type ProviderExtensionPluginDetail = typeof ProviderExtensionPluginDetail.Type;

export const ProviderExtensionSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  displayName: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(TrimmedString),
  shortDescription: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  scope: Schema.optional(TrimmedNonEmptyString),
  source: Schema.optional(TrimmedNonEmptyString),
  bundleId: Schema.optional(TrimmedNonEmptyString),
  bundleName: Schema.optional(TrimmedNonEmptyString),
  bundleDisplayName: Schema.optional(TrimmedNonEmptyString),
  /**
   * The server can flip this skill's enabled state on its own. Absent means it cannot, so the
   * client renders status text instead of a toggle. Plugin-bundled skills follow their plugin
   * and are never toggled directly.
   */
  canToggle: Schema.optional(Schema.Boolean),
  /**
   * The skill directory sits directly inside a user or project skills root the server is allowed
   * to delete from. Never set for plugin-bundled or provider-shipped skills.
   */
  canDelete: Schema.optional(Schema.Boolean),
  /**
   * False when the skill's file lives on a remote provider host rather than this machine, so the
   * server will not read it from the local filesystem. Absent means readable when reported.
   */
  canRead: Schema.optional(Schema.Boolean),
  /**
   * Canonical filesystem target when `path` or its skill folder is a symlink pointing elsewhere
   * (for example, a shared dotfiles folder). Display-only so the user knows edits affect other tools.
   */
  resolvedPath: Schema.optional(TrimmedNonEmptyString),
  /**
   * Provider configuration file that controls this skill's enabled state (for example,
   * `~/.grok/config.toml` or `opencode.json`), when opening that file helps the user manage it.
   */
  configPath: Schema.optional(TrimmedNonEmptyString),
  /**
   * Short note shown in the detail modal explaining toggle scope or why a toggle is locked
   * (for example, Threadlines-only profile toggles or a project config overriding a user toggle).
   */
  toggleNotice: Schema.optional(TrimmedString),
  /** True when the selected project overrides this skill's machine-wide enabled state. */
  projectOverride: Schema.optional(Schema.Boolean),
  /** Machine-wide default enabled state when `projectOverride` is true. */
  defaultEnabled: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionSkill = typeof ProviderExtensionSkill.Type;

export const ProviderExtensionMcpTool = Schema.Struct({
  name: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedString),
  description: Schema.optional(TrimmedString),
  inputSchema: Schema.optional(Schema.Unknown),
  outputSchema: Schema.optional(Schema.Unknown),
  annotations: Schema.optional(Schema.Unknown),
});
export type ProviderExtensionMcpTool = typeof ProviderExtensionMcpTool.Type;

export const ProviderExtensionMcpResource = Schema.Struct({
  name: TrimmedNonEmptyString,
  uri: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedString),
  description: Schema.optional(TrimmedString),
  mimeType: Schema.optional(TrimmedNonEmptyString),
  size: Schema.optional(NonNegativeInt),
  annotations: Schema.optional(Schema.Unknown),
});
export type ProviderExtensionMcpResource = typeof ProviderExtensionMcpResource.Type;

export const ProviderExtensionMcpResourceTemplate = Schema.Struct({
  name: TrimmedNonEmptyString,
  uriTemplate: TrimmedNonEmptyString,
  title: Schema.optional(TrimmedString),
  description: Schema.optional(TrimmedString),
  mimeType: Schema.optional(TrimmedNonEmptyString),
  annotations: Schema.optional(Schema.Unknown),
});
export type ProviderExtensionMcpResourceTemplate = typeof ProviderExtensionMcpResourceTemplate.Type;

/**
 * Why a connection exists. Users think in terms of "Cloudflare", not "an MCP server contributed by
 * a plugin", so every connection has to be able to name where it came from.
 */
export const ProviderExtensionMcpOriginKind = Schema.Literals([
  "plugin",
  "user",
  "project",
  "builtin",
]);
export type ProviderExtensionMcpOriginKind = typeof ProviderExtensionMcpOriginKind.Type;

export const ProviderExtensionMcpOrigin = Schema.Struct({
  kind: ProviderExtensionMcpOriginKind,
  pluginId: Schema.optional(TrimmedNonEmptyString),
  pluginName: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionMcpOrigin = typeof ProviderExtensionMcpOrigin.Type;

export const ProviderExtensionMcpServerMode = Schema.Literals(["stdio", "http", "oauth"]);
export type ProviderExtensionMcpServerMode = typeof ProviderExtensionMcpServerMode.Type;

export const ProviderExtensionMcpServerAuthProviderType = Schema.Literals(["google_credentials"]);
export type ProviderExtensionMcpServerAuthProviderType =
  typeof ProviderExtensionMcpServerAuthProviderType.Type;

/** Non-secret configuration summary used to prefill edit forms without returning raw credentials. */
export const ProviderExtensionMcpServerConfigSummary = Schema.Struct({
  mode: ProviderExtensionMcpServerMode,
  command: Schema.optional(TrimmedNonEmptyString),
  args: Schema.optional(Schema.Array(Schema.String)),
  cwd: Schema.optional(TrimmedNonEmptyString),
  envKeys: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  url: Schema.optional(TrimmedNonEmptyString),
  headerKeys: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  authProviderType: Schema.optional(ProviderExtensionMcpServerAuthProviderType),
  timeoutSeconds: Schema.optional(Schema.Int),
});
export type ProviderExtensionMcpServerConfigSummary =
  typeof ProviderExtensionMcpServerConfigSummary.Type;

export const ProviderExtensionMcpServer = Schema.Struct({
  /** Display name. Providers namespace plugin-owned servers, and that prefix is noise on screen. */
  name: TrimmedNonEmptyString,
  /**
   * The identifier the provider's CLI actually accepts, when it differs from the display name.
   * Commands must use this: `claude mcp login supabase` fails for `plugin:supabase:supabase`.
   */
  configuredName: Schema.optional(TrimmedNonEmptyString),
  origin: Schema.optional(ProviderExtensionMcpOrigin),
  authStatus: Schema.optional(TrimmedNonEmptyString),
  status: Schema.optional(TrimmedNonEmptyString),
  transport: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  canToggle: Schema.optional(Schema.Boolean),
  canEdit: Schema.optional(Schema.Boolean),
  /** True when the selected project overrides this server's machine-wide enabled state. */
  projectOverride: Schema.optional(Schema.Boolean),
  /** Machine-wide default enabled state when `projectOverride` is true. */
  defaultEnabled: Schema.optional(Schema.Boolean),
  /** True when this connection preloads synchronously before Turn 1 over ACP session setup. */
  loadBeforeFirstTurn: Schema.optional(Schema.Boolean),
  /** True when this connection supports the "Load before first turn" toggle. */
  canLoadBeforeFirstTurn: Schema.optional(Schema.Boolean),
  configPath: Schema.optional(TrimmedNonEmptyString),
  config: Schema.optional(ProviderExtensionMcpServerConfigSummary),
  tools: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  toolDefinitions: Schema.optional(Schema.Array(ProviderExtensionMcpTool)),
  /** Tool names explicitly configured as eager (full schema charged to provider budget). */
  eagerTools: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Tool allowlist when configured (`enabledTools`); absent means all non-disabled tools are enabled. */
  enabledTools: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** Tool names explicitly disabled (`disabledTools` or per-tool `disabled: true`). */
  disabledTools: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** True when local cached tool discovery hit a limit or unreadable files, so toolDefinitions is incomplete. */
  toolDefinitionsTruncated: Schema.optional(Schema.Boolean),
  resources: Schema.optional(Schema.Array(ProviderExtensionMcpResource)),
  resourceTemplates: Schema.optional(Schema.Array(ProviderExtensionMcpResourceTemplate)),
  toolCount: Schema.optional(NonNegativeInt),
  resourceCount: Schema.optional(NonNegativeInt),
  detail: Schema.optional(TrimmedString),
});
export type ProviderExtensionMcpServer = typeof ProviderExtensionMcpServer.Type;

/**
 * Load state for an inventory section the initial request may skip. "deferred" means the caller
 * asked to omit it (MCP servers and Codex apps both reach remote backends, so the settings page
 * fetches them after first paint instead of on the critical path).
 */
export const ProviderExtensionInventorySectionStatus = Schema.Literals([
  "deferred",
  "ready",
  "error",
]);
export type ProviderExtensionInventorySectionStatus =
  typeof ProviderExtensionInventorySectionStatus.Type;

export const ProviderExtensionApp = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  displayName: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(TrimmedString),
  enabled: Schema.optional(Schema.Boolean),
  accessible: Schema.optional(Schema.Boolean),
  /** Remote logo published by the provider. Rendered the same way plugin artwork is. */
  iconUrl: Schema.optional(TrimmedNonEmptyString),
  iconUrlDark: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionApp = typeof ProviderExtensionApp.Type;

export const ProviderExtensionHookHandler = Schema.Literals([
  "command",
  "mcpTool",
  "prompt",
  "agent",
  "other",
]);
export type ProviderExtensionHookHandler = typeof ProviderExtensionHookHandler.Type;

/** Something a provider runs on its own at a set point in a session, such as before a tool call. */
export const ProviderExtensionHook = Schema.Struct({
  key: TrimmedNonEmptyString,
  /** The session event that fires it, as the provider names it (`preToolUse`, `PreToolUse`). */
  event: TrimmedNonEmptyString,
  /** Which tools or inputs it applies to. Absent means all of them. */
  matcher: Schema.optional(TrimmedString),
  handler: ProviderExtensionHookHandler,
  /** The command line, or `server/tool` for an MCP tool. */
  command: Schema.optional(TrimmedString),
  /** Where it is configured: user, project, local, plugin, or a managed source. */
  source: TrimmedNonEmptyString,
  sourcePath: Schema.optional(TrimmedNonEmptyString),
  pluginId: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  /** Codex's trust state for the hook's current contents: trusted, untrusted, modified, managed. */
  trustStatus: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionHook = typeof ProviderExtensionHook.Type;

/**
 * Which surfaces this provider instance actually manages on the Plugins & Skills page.
 * Absent on older servers; clients fall back to Codex/Claude defaults when omitted.
 */
export const ProviderExtensionProviderCapabilities = Schema.Struct({
  plugins: Schema.optional(Schema.Boolean),
  mcpServers: Schema.optional(Schema.Boolean),
  mcpServerManage: Schema.optional(Schema.Boolean),
  pluginMarketplaces: Schema.optional(Schema.Boolean),
  pluginSourceInstall: Schema.optional(Schema.Boolean),
  apps: Schema.optional(Schema.Boolean),
  hooks: Schema.optional(Schema.Boolean),
  skillCreate: Schema.optional(Schema.Boolean),
  /** Supports per-project enable/disable overrides for plugins and skills without changing the machine-wide default. */
  projectOverrides: Schema.optional(Schema.Boolean),
  /** Supports per-project enable/disable overrides for user-managed MCP servers. */
  mcpProjectOverrides: Schema.optional(Schema.Boolean),
  /** Supports per-tool enabled and eager policies on user-managed MCP servers. */
  mcpToolPolicies: Schema.optional(Schema.Boolean),
  /** Supports opting user-managed MCP servers into synchronous Turn-1 preloading over ACP. */
  mcpPreloadBeforeFirstTurn: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionProviderCapabilities =
  typeof ProviderExtensionProviderCapabilities.Type;

export const ProviderExtensionBudgetSegmentId = Schema.Literals([
  "threadlinesTools",
  "plugins",
  "skills",
  "workflows",
  "agents",
  "mcpServers",
  "builtin",
]);
export type ProviderExtensionBudgetSegmentId = typeof ProviderExtensionBudgetSegmentId.Type;

export const ProviderExtensionBudgetSegment = Schema.Struct({
  id: ProviderExtensionBudgetSegmentId,
  label: TrimmedNonEmptyString,
  tokens: NonNegativeInt,
  itemCount: NonNegativeInt,
});
export type ProviderExtensionBudgetSegment = typeof ProviderExtensionBudgetSegment.Type;

export const ProviderExtensionBudgetContributor = Schema.Struct({
  kind: Schema.Literals(["plugin", "mcpServer", "skill", "workflow", "agent"]),
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  tokens: NonNegativeInt,
  itemCount: NonNegativeInt,
});
export type ProviderExtensionBudgetContributor = typeof ProviderExtensionBudgetContributor.Type;

/**
 * Estimated eager customization token footprint against a provider's hard cap
 * (Antigravity's 20,000-token eager budget across skills, agents, and MCP tools).
 */
export const ProviderExtensionCustomizationBudget = Schema.Struct({
  estimatedTokens: NonNegativeInt,
  limitTokens: NonNegativeInt,
  status: Schema.Literals(["ok", "warning", "over"]),
  segments: Schema.Array(ProviderExtensionBudgetSegment),
  topContributors: Schema.Array(ProviderExtensionBudgetContributor),
  /** Enabled MCP servers whose tool definitions were not cached locally yet. */
  unmeasuredMcpServers: Schema.optional(NonNegativeInt),
  scope: Schema.Literals(["machine", "project"]),
});
export type ProviderExtensionCustomizationBudget = typeof ProviderExtensionCustomizationBudget.Type;

export const ProviderExtensionProviderInventory = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  status: ProviderExtensionProviderStatus,
  message: Schema.optional(TrimmedString),
  capabilities: Schema.optional(ProviderExtensionProviderCapabilities),
  plugins: Schema.Array(ProviderExtensionPlugin),
  marketplaces: Schema.Array(ProviderExtensionMarketplace),
  /** `deferred` means `plugins` holds only installed plugins; the store was not requested. */
  pluginCatalogStatus: Schema.optional(ProviderExtensionInventorySectionStatus),
  skills: Schema.Array(ProviderExtensionSkill),
  mcpServers: Schema.Array(ProviderExtensionMcpServer),
  mcpServersStatus: Schema.optional(ProviderExtensionInventorySectionStatus),
  mcpServersMessage: Schema.optional(TrimmedString),
  /** The provider returned exactly as many servers as we asked for, so the count is a floor. */
  mcpServersTruncated: Schema.optional(Schema.Boolean),
  apps: Schema.Array(ProviderExtensionApp),
  /** Covers the connected apps, which are read from a local snapshot on every inventory load. */
  appsStatus: Schema.optional(ProviderExtensionInventorySectionStatus),
  appsMessage: Schema.optional(TrimmedString),
  /** As above: the apps count is a page size, not a total. */
  appsTruncated: Schema.optional(Schema.Boolean),
  /**
   * Covers the full app directory, which costs a backend round-trip and is only fetched when the
   * user opens Browse. `deferred` means the catalog is not in `apps` yet.
   */
  appsCatalogStatus: Schema.optional(ProviderExtensionInventorySectionStatus),
  /** Absent when the provider could not list them (older CLIs) or the server predates hooks. */
  hooks: Schema.optional(Schema.Array(ProviderExtensionHook)),
  /** Config problems the provider reported while reading hooks. */
  hooksMessage: Schema.optional(TrimmedString),
  /** Estimated eager customization token footprint when the provider enforces a hard cap. */
  customizationBudget: Schema.optional(ProviderExtensionCustomizationBudget),
});
export type ProviderExtensionProviderInventory = typeof ProviderExtensionProviderInventory.Type;

export const ProviderInstructionFileKind = Schema.Literals(["codex-agents", "claude-instructions"]);
export type ProviderInstructionFileKind = typeof ProviderInstructionFileKind.Type;

export const ProviderInstructionFileScope = Schema.Literals(["project", "project-local", "user"]);
export type ProviderInstructionFileScope = typeof ProviderInstructionFileScope.Type;

export const ProviderInstructionFileReadOnlyReason = Schema.Literals([
  "symbolic-link",
  "not-regular-file",
  "unreadable",
]);
export type ProviderInstructionFileReadOnlyReason =
  typeof ProviderInstructionFileReadOnlyReason.Type;

export const ProviderInstructionFile = Schema.Struct({
  kind: ProviderInstructionFileKind,
  scope: ProviderInstructionFileScope,
  path: TrimmedNonEmptyString,
  relativePath: Schema.optional(TrimmedNonEmptyString),
  exists: Schema.Boolean,
  editable: Schema.Boolean,
  readOnlyReason: Schema.optional(ProviderInstructionFileReadOnlyReason),
  contents: Schema.optional(Schema.String),
});
export type ProviderInstructionFile = typeof ProviderInstructionFile.Type;

export const ProviderInstructionFilesInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
});
export type ProviderInstructionFilesInput = typeof ProviderInstructionFilesInput.Type;

export const ProviderInstructionFilesResult = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  generatedAt: IsoDateTime,
  instructionFiles: Schema.Array(ProviderInstructionFile),
});
export type ProviderInstructionFilesResult = typeof ProviderInstructionFilesResult.Type;

export const ProviderExtensionsInventoryResult = Schema.Struct({
  cwd: Schema.optional(TrimmedNonEmptyString),
  generatedAt: IsoDateTime,
  providers: Schema.Array(ProviderExtensionProviderInventory),
  instructionFiles: Schema.Array(ProviderInstructionFile),
});
export type ProviderExtensionsInventoryResult = typeof ProviderExtensionsInventoryResult.Type;

export const ProviderInstructionWriteInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  kind: ProviderInstructionFileKind,
  contents: Schema.String.check(Schema.isMaxLength(200_000)),
});
export type ProviderInstructionWriteInput = typeof ProviderInstructionWriteInput.Type;

export const ProviderInstructionWriteResult = Schema.Struct({
  file: ProviderInstructionFile,
});
export type ProviderInstructionWriteResult = typeof ProviderInstructionWriteResult.Type;

const ProviderExtensionActionBaseInput = {
  cwd: Schema.optional(TrimmedNonEmptyString),
  providerInstanceId: ProviderInstanceId,
};

export const ProviderExtensionMcpOAuthStartInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  serverName: TrimmedNonEmptyString,
  scopes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  timeoutSecs: Schema.optional(NonNegativeInt),
});
export type ProviderExtensionMcpOAuthStartInput = typeof ProviderExtensionMcpOAuthStartInput.Type;

export const ProviderExtensionMcpOAuthStartResult = Schema.Struct({
  operationId: TrimmedNonEmptyString,
  serverName: TrimmedNonEmptyString,
  authorizationUrl: Schema.optional(TrimmedNonEmptyString),
  terminalCommand: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type ProviderExtensionMcpOAuthStartResult = typeof ProviderExtensionMcpOAuthStartResult.Type;

export const ProviderExtensionOperationStatusInput = Schema.Struct({
  operationId: TrimmedNonEmptyString,
});
export type ProviderExtensionOperationStatusInput =
  typeof ProviderExtensionOperationStatusInput.Type;

export const ProviderExtensionOperationStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "expired",
]);
export type ProviderExtensionOperationStatus = typeof ProviderExtensionOperationStatus.Type;

export const ProviderExtensionOperationStatusResult = Schema.Struct({
  operationId: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  status: ProviderExtensionOperationStatus,
  authorizationUrl: Schema.optional(TrimmedNonEmptyString),
  message: Schema.optional(TrimmedString),
  error: Schema.optional(TrimmedString),
  completedAt: Schema.optional(IsoDateTime),
});
export type ProviderExtensionOperationStatusResult =
  typeof ProviderExtensionOperationStatusResult.Type;

export const ProviderExtensionMcpReloadInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
});
export type ProviderExtensionMcpReloadInput = typeof ProviderExtensionMcpReloadInput.Type;

export const ProviderExtensionMcpReloadResult = Schema.Struct({
  reloaded: Schema.Boolean,
});
export type ProviderExtensionMcpReloadResult = typeof ProviderExtensionMcpReloadResult.Type;

export const ProviderExtensionMcpServerName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);

export const ProviderExtensionMcpServerSaveInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  name: ProviderExtensionMcpServerName,
  /** When renaming an existing user-managed server, the previous key to replace. */
  previousName: Schema.optional(ProviderExtensionMcpServerName),
  mode: ProviderExtensionMcpServerMode,
  command: Schema.optional(TrimmedNonEmptyString),
  args: Schema.optional(Schema.Array(Schema.String)),
  serverCwd: Schema.optional(TrimmedNonEmptyString),
  env: Schema.optional(Schema.Record(TrimmedNonEmptyString, Schema.String)),
  /** Existing env keys to keep unchanged when editing without re-entering secrets. */
  keepEnvKeys: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  url: Schema.optional(TrimmedNonEmptyString),
  headers: Schema.optional(Schema.Record(TrimmedNonEmptyString, Schema.String)),
  /** Existing header keys to keep unchanged when editing without re-entering secrets. */
  keepHeaderKeys: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  authProviderType: Schema.optional(ProviderExtensionMcpServerAuthProviderType),
  timeoutSeconds: Schema.optional(Schema.Int),
  enabled: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionMcpServerSaveInput = typeof ProviderExtensionMcpServerSaveInput.Type;

export const ProviderExtensionMcpServerSaveResult = Schema.Struct({
  name: TrimmedNonEmptyString,
  configPath: TrimmedNonEmptyString,
});
export type ProviderExtensionMcpServerSaveResult = typeof ProviderExtensionMcpServerSaveResult.Type;

export const ProviderExtensionMcpServerRemoveInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  serverName: TrimmedNonEmptyString,
});
export type ProviderExtensionMcpServerRemoveInput =
  typeof ProviderExtensionMcpServerRemoveInput.Type;

export const ProviderExtensionMcpServerRemoveResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type ProviderExtensionMcpServerRemoveResult =
  typeof ProviderExtensionMcpServerRemoveResult.Type;

export const ProviderExtensionOverrideMode = Schema.Literals([
  "auto",
  "project",
  "global",
  "clearProject",
]);
export type ProviderExtensionOverrideMode = typeof ProviderExtensionOverrideMode.Type;

export const ProviderExtensionMcpServerToggleInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  serverName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  overrideMode: Schema.optional(ProviderExtensionOverrideMode),
});
export type ProviderExtensionMcpServerToggleInput =
  typeof ProviderExtensionMcpServerToggleInput.Type;

export const ProviderExtensionMcpServerToggleResult = Schema.Struct({
  effectiveEnabled: Schema.Boolean,
});
export type ProviderExtensionMcpServerToggleResult =
  typeof ProviderExtensionMcpServerToggleResult.Type;

export const ProviderExtensionMcpToolPolicyInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  serverName: TrimmedNonEmptyString,
  toolName: TrimmedNonEmptyString,
  enabled: Schema.optional(Schema.Boolean),
  eager: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionMcpToolPolicyInput = typeof ProviderExtensionMcpToolPolicyInput.Type;

export const ProviderExtensionMcpToolPolicyResult = Schema.Struct({
  serverName: TrimmedNonEmptyString,
  toolName: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  eager: Schema.Boolean,
});
export type ProviderExtensionMcpToolPolicyResult = typeof ProviderExtensionMcpToolPolicyResult.Type;

export const ProviderExtensionMcpServerPreloadInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  serverName: TrimmedNonEmptyString,
  loadBeforeFirstTurn: Schema.Boolean,
});
export type ProviderExtensionMcpServerPreloadInput =
  typeof ProviderExtensionMcpServerPreloadInput.Type;

export const ProviderExtensionMcpServerPreloadResult = Schema.Struct({
  serverName: TrimmedNonEmptyString,
  loadBeforeFirstTurn: Schema.Boolean,
});
export type ProviderExtensionMcpServerPreloadResult =
  typeof ProviderExtensionMcpServerPreloadResult.Type;

export const ProviderExtensionSkillToggleInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  name: Schema.optional(TrimmedNonEmptyString),
  path: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  overrideMode: Schema.optional(ProviderExtensionOverrideMode),
});
export type ProviderExtensionSkillToggleInput = typeof ProviderExtensionSkillToggleInput.Type;

export const ProviderExtensionSkillToggleResult = Schema.Struct({
  effectiveEnabled: Schema.Boolean,
});
export type ProviderExtensionSkillToggleResult = typeof ProviderExtensionSkillToggleResult.Type;

export const ProviderExtensionSkillReadInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  /** Absolute path of the skill file, as reported by the inventory. */
  path: TrimmedNonEmptyString,
});
export type ProviderExtensionSkillReadInput = typeof ProviderExtensionSkillReadInput.Type;

export const ProviderExtensionSkillReadResult = Schema.Struct({
  contents: Schema.String,
  /** The file exceeded the read budget and the tail was dropped. */
  truncated: Schema.optional(Schema.Boolean),
});
export type ProviderExtensionSkillReadResult = typeof ProviderExtensionSkillReadResult.Type;

/**
 * Skill names double as directory names and as the identifier providers match on, so they are
 * restricted to kebab-case. The server rejects anything else rather than sanitizing it.
 */
export const ProviderExtensionSkillName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
);

export const ProviderExtensionSkillCreateInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  name: ProviderExtensionSkillName,
  description: Schema.optional(TrimmedString),
});
export type ProviderExtensionSkillCreateInput = typeof ProviderExtensionSkillCreateInput.Type;

export const ProviderExtensionSkillCreateResult = Schema.Struct({
  /** Absolute path of the SKILL.md that was written. */
  path: TrimmedNonEmptyString,
});
export type ProviderExtensionSkillCreateResult = typeof ProviderExtensionSkillCreateResult.Type;

export const ProviderExtensionSkillDeleteInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  /** Absolute path of the skill file, as reported by the inventory. */
  path: TrimmedNonEmptyString,
});
export type ProviderExtensionSkillDeleteInput = typeof ProviderExtensionSkillDeleteInput.Type;

export const ProviderExtensionSkillDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type ProviderExtensionSkillDeleteResult = typeof ProviderExtensionSkillDeleteResult.Type;

export const ProviderExtensionPluginReadInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  pluginName: TrimmedNonEmptyString,
  marketplacePath: Schema.optional(TrimmedNonEmptyString),
  remoteMarketplaceName: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionPluginReadInput = typeof ProviderExtensionPluginReadInput.Type;

export const ProviderExtensionPluginReadResult = Schema.Struct({
  plugin: ProviderExtensionPluginDetail,
});
export type ProviderExtensionPluginReadResult = typeof ProviderExtensionPluginReadResult.Type;

export const ProviderExtensionPluginInstallInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  pluginName: TrimmedNonEmptyString,
  /** Optional direct install source (GitHub URL or local directory path) for drivers that support it. */
  source: Schema.optional(TrimmedNonEmptyString),
  marketplacePath: Schema.optional(TrimmedNonEmptyString),
  remoteMarketplaceName: Schema.optional(TrimmedNonEmptyString),
  scope: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionPluginInstallInput = typeof ProviderExtensionPluginInstallInput.Type;

export const ProviderExtensionPluginInstallResult = Schema.Struct({
  authPolicy: TrimmedNonEmptyString,
  appsNeedingAuth: Schema.Array(Schema.Unknown),
});
export type ProviderExtensionPluginInstallResult = typeof ProviderExtensionPluginInstallResult.Type;

export const ProviderExtensionPluginUninstallInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  pluginId: TrimmedNonEmptyString,
  scope: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionPluginUninstallInput =
  typeof ProviderExtensionPluginUninstallInput.Type;

export const ProviderExtensionPluginUninstallResult = Schema.Struct({
  uninstalled: Schema.Boolean,
});
export type ProviderExtensionPluginUninstallResult =
  typeof ProviderExtensionPluginUninstallResult.Type;

export const ProviderExtensionPluginToggleInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  pluginId: TrimmedNonEmptyString,
  scope: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  overrideMode: Schema.optional(ProviderExtensionOverrideMode),
});
export type ProviderExtensionPluginToggleInput = typeof ProviderExtensionPluginToggleInput.Type;

export const ProviderExtensionPluginToggleResult = Schema.Struct({
  effectiveEnabled: Schema.Boolean,
});
export type ProviderExtensionPluginToggleResult = typeof ProviderExtensionPluginToggleResult.Type;

export const ProviderExtensionPluginUpdateInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  pluginId: TrimmedNonEmptyString,
  scope: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionPluginUpdateInput = typeof ProviderExtensionPluginUpdateInput.Type;

export const ProviderExtensionPluginUpdateResult = Schema.Struct({
  updated: Schema.Boolean,
});
export type ProviderExtensionPluginUpdateResult = typeof ProviderExtensionPluginUpdateResult.Type;

export const ProviderExtensionPluginMarketplaceRefreshInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  marketplaceName: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionPluginMarketplaceRefreshInput =
  typeof ProviderExtensionPluginMarketplaceRefreshInput.Type;

export const ProviderExtensionPluginMarketplaceRefreshResult = Schema.Struct({
  refreshed: Schema.Boolean,
  output: Schema.optional(TrimmedString),
  refreshedMarketplaces: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  errors: Schema.optional(Schema.Array(TrimmedString)),
});
export type ProviderExtensionPluginMarketplaceRefreshResult =
  typeof ProviderExtensionPluginMarketplaceRefreshResult.Type;

export const ProviderExtensionMarketplaceAddInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  /** A git URL, a GitHub owner/repo, or a local path, depending on what the provider accepts. */
  source: TrimmedNonEmptyString,
  refName: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionMarketplaceAddInput = typeof ProviderExtensionMarketplaceAddInput.Type;

export const ProviderExtensionMarketplaceAddResult = Schema.Struct({
  added: Schema.Boolean,
  name: Schema.optional(TrimmedNonEmptyString),
  message: Schema.optional(TrimmedString),
});
export type ProviderExtensionMarketplaceAddResult =
  typeof ProviderExtensionMarketplaceAddResult.Type;

export const ProviderExtensionMarketplaceRemoveInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  name: TrimmedNonEmptyString,
});
export type ProviderExtensionMarketplaceRemoveInput =
  typeof ProviderExtensionMarketplaceRemoveInput.Type;

export const ProviderExtensionMarketplaceRemoveResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type ProviderExtensionMarketplaceRemoveResult =
  typeof ProviderExtensionMarketplaceRemoveResult.Type;

export const ProviderExtensionMcpToolCallInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  serverName: TrimmedNonEmptyString,
  toolName: TrimmedNonEmptyString,
  providerThreadId: TrimmedNonEmptyString,
  arguments: Schema.optional(Schema.Unknown),
});
export type ProviderExtensionMcpToolCallInput = typeof ProviderExtensionMcpToolCallInput.Type;

export const ProviderExtensionMcpToolCallResult = Schema.Struct({
  content: Schema.Array(Schema.Unknown),
  structuredContent: Schema.optional(Schema.Unknown),
  isError: Schema.optional(Schema.Boolean),
  meta: Schema.optional(Schema.Unknown),
});
export type ProviderExtensionMcpToolCallResult = typeof ProviderExtensionMcpToolCallResult.Type;

export const ProviderExtensionMcpResourceReadInput = Schema.Struct({
  ...ProviderExtensionActionBaseInput,
  serverName: TrimmedNonEmptyString,
  uri: TrimmedNonEmptyString,
  providerThreadId: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderExtensionMcpResourceReadInput =
  typeof ProviderExtensionMcpResourceReadInput.Type;

export const ProviderExtensionMcpResourceReadResult = Schema.Struct({
  contents: Schema.Array(Schema.Unknown),
});
export type ProviderExtensionMcpResourceReadResult =
  typeof ProviderExtensionMcpResourceReadResult.Type;

export class ProviderExtensionsError extends Schema.TaggedError<ProviderExtensionsError>()(
  "ProviderExtensionsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
