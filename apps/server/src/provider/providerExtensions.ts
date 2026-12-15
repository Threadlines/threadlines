import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { spawn as spawnNodeProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import * as CodexClient from "effect-codex-app-server/client";
import type * as CodexSchema from "effect-codex-app-server/schema";
import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  type ProviderExtensionMcpOAuthStartInput,
  type ProviderExtensionMcpOAuthStartResult,
  type ProviderExtensionMcpReloadInput,
  type ProviderExtensionMcpReloadResult,
  type ProviderExtensionMcpServerRemoveInput,
  type ProviderExtensionMcpServerRemoveResult,
  type ProviderExtensionMcpServerSaveInput,
  type ProviderExtensionMcpServerSaveResult,
  type ProviderExtensionMcpServerToggleInput,
  type ProviderExtensionMcpServerToggleResult,
  type ProviderExtensionMcpToolPolicyInput,
  type ProviderExtensionMcpToolPolicyResult,
  type ProviderExtensionMcpServerPreloadInput,
  type ProviderExtensionMcpServerPreloadResult,
  type ProviderExtensionMcpResource,
  type ProviderExtensionMcpResourceReadInput,
  type ProviderExtensionMcpResourceReadResult,
  type ProviderExtensionMcpResourceTemplate,
  ProviderExtensionsError,
  type ProviderExtensionApp,
  type ProviderExtensionMcpServer,
  type ProviderExtensionMcpTool,
  type ProviderExtensionMcpToolCallInput,
  type ProviderExtensionMcpToolCallResult,
  type ProviderExtensionMarketplace,
  type ProviderExtensionMarketplaceAddInput,
  type ProviderExtensionMarketplaceAddResult,
  type ProviderExtensionMarketplaceRemoveInput,
  type ProviderExtensionMarketplaceRemoveResult,
  type ProviderExtensionOperationStatusInput,
  type ProviderExtensionOperationStatusResult,
  type ProviderExtensionPlugin,
  type ProviderInstanceEnvironment,
  type ProviderExtensionPluginComponent,
  type ProviderExtensionPluginComponentKind,
  type ProviderExtensionPluginDetail,
  type ProviderExtensionPluginInstallInput,
  type ProviderExtensionPluginInstallResult,
  type ProviderExtensionPluginMarketplaceRefreshInput,
  type ProviderExtensionPluginMarketplaceRefreshResult,
  type ProviderExtensionPluginReadInput,
  type ProviderExtensionPluginReadResult,
  type ProviderExtensionPluginToggleInput,
  type ProviderExtensionPluginToggleResult,
  type ProviderExtensionPluginTokenCost,
  type ProviderExtensionPluginUninstallInput,
  type ProviderExtensionPluginUninstallResult,
  type ProviderExtensionPluginUpdateInput,
  type ProviderExtensionPluginUpdateResult,
  type ProviderExtensionsInventoryInput,
  type ProviderExtensionsInventoryResult,
  type ProviderExtensionHook,
  type ProviderExtensionHookHandler,
  type ProviderExtensionProviderInventory,
  type ProviderExtensionSkill,
  type ProviderExtensionSkillCreateInput,
  type ProviderExtensionSkillCreateResult,
  type ProviderExtensionSkillDeleteInput,
  type ProviderExtensionSkillDeleteResult,
  type ProviderExtensionSkillReadInput,
  type ProviderExtensionSkillReadResult,
  type ProviderExtensionSkillToggleInput,
  type ProviderExtensionSkillToggleResult,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  type ProviderInstructionFile,
  type ProviderInstructionFilesInput,
  type ProviderInstructionFilesResult,
  type ProviderInstructionFileKind,
  type ProviderInstructionFileReadOnlyReason,
  type ProviderInstructionWriteInput,
  type ProviderInstructionWriteResult,
  type ServerProvider,
  type ServerSettings,
} from "@threadlines/contracts";

import { codexAppServerCommandOptions } from "./codexAppServerArgs.ts";
import {
  claudeInstanceBaseEnvironment,
  claudeLocalSettingsFiles,
  makeClaudeEnvironment,
  resolveClaudeConfigDir,
} from "./Drivers/ClaudeHome.ts";
import {
  codexSqliteHomePath,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
  type CodexHomeLayout,
} from "./Drivers/CodexHomeLayout.ts";
import { buildCodexInitializeParams } from "./Layers/CodexProvider.ts";
import { deriveProviderInstanceConfigMap } from "./Layers/ProviderInstanceRegistryHydration.ts";
import {
  ANTIGRAVITY_DRIVER,
  findRepositoryRoot,
  isExternalOpenCodeConfig,
  isPathWithinBoundary,
  readOtherProviderInventory,
  resolveOtherProviderEnabled,
  resolveOtherProviderSkillRoots,
  setOtherProviderSkillEnabled,
  syncOtherProviderAfterSkillMutation,
} from "./otherProviderExtensions.ts";
import {
  type AntigravityMcpRemoteCredentialBackup,
  type McpRemoteBrowserLaunchOutcome,
  clearAntigravityMcpRemoteCredentials,
  detectMcpRemoteBrowserLaunchOutcome,
  extractMcpRemoteAuthorizationUrl,
  hasAntigravityMcpRemoteTokens,
  installAntigravityPlugin,
  readAntigravityPluginDetail,
  refreshAntigravityPluginCatalog,
  removeAntigravityMcpServer,
  resolveAntigravityMcpOAuthTarget,
  restoreAntigravityMcpRemoteCredentials,
  saveAntigravityMcpServer,
  setAntigravityMcpServerEnabled,
  setAntigravityMcpServerPreload,
  setAntigravityMcpToolPolicy,
  setAntigravityPluginEnabled,
  snapshotAntigravityMcpRemoteCredentials,
  terminateAntigravityChildProcessGroup,
  uninstallAntigravityPlugin,
} from "./antigravity/AntigravityExtensions.ts";
import {
  antigravityInstancePaths,
  stripAntigravityAmbientEnv,
} from "./antigravity/AntigravityProfile.ts";
import { antigravityUserHome } from "./antigravity/AntigravityUserConfig.ts";
import { mergeProviderInstanceEnvironment } from "./ProviderInstanceEnvironment.ts";
import { spawnAndCollect } from "./providerSnapshot.ts";
import { planCliSpawn } from "../cliSpawn.ts";
import { PtyAdapter } from "../terminal/Services/PTY.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const INVENTORY_COMMAND_TIMEOUT = Duration.seconds(20);
const CODEX_APP_SERVER_INVENTORY_TIMEOUT = Duration.seconds(20);
const decodeCodexJson = Schema.decodeUnknownSync(Schema.Json);
const CODEX_APP_SERVER_REQUEST_TIMEOUT = Duration.seconds(15);
const CODEX_LOCAL_PLUGIN_CATALOG_TIMEOUT = Duration.seconds(5);
/**
 * A cold `app/list` resolves the whole apps/connectors directory through the ChatGPT backend and
 * reliably takes 11-16s (measured against codex 0.145.0); the app-server only caches it in memory,
 * and every inventory read spawns a fresh process. Callers keep apps off the initial-paint path
 * (`includeApps: false`), so the deferred fetch can afford a generous timeout, and successful
 * reads are cached below so the cost is paid once per server run, not per settings visit.
 */
const CODEX_APP_SERVER_APPS_REQUEST_TIMEOUT = Duration.seconds(30);
/** The overall inventory budget must outlast the apps request when apps are included. */
const CODEX_APP_SERVER_INVENTORY_WITH_APPS_TIMEOUT = Duration.seconds(45);
const CODEX_APPS_CACHE_TTL = Duration.minutes(15);
const CODEX_MCP_ORIGIN_TIMEOUT = Duration.seconds(3);
const CODEX_APP_SERVER_ACTION_TIMEOUT = Duration.seconds(120);
const CLAUDE_PLUGIN_ACTION_TIMEOUT = Duration.seconds(120);
const CODEX_EXTENSION_INVENTORY_PAGE_LIMIT = 100;
/** `app/read` accepts at most this many ids per call. */
const CODEX_APP_READ_MAX_IDS = 100;
const MAX_CODEX_MCP_ORIGIN_PLUGINS = 40;
const CODEX_MCP_OAUTH_DEFAULT_TIMEOUT_SECONDS = 300;
const CODEX_MCP_OAUTH_MAX_TIMEOUT_SECONDS = 900;
const CLAUDE_MCP_LOGIN_VERIFY_INTERVAL_SECONDS = 3;
const MAX_SKILL_FILE_BYTES = 32_000;
const MAX_SKILL_ROOT_SCAN_DIRECTORIES = 250;
const MAX_SKILL_ROOT_SCAN_DEPTH = 6;
const MAX_CLAUDE_NESTED_SKILL_ROOT_SCAN_DIRECTORIES = 400;
const MAX_CLAUDE_NESTED_SKILL_ROOT_SCAN_DEPTH = 5;
const MAX_ERROR_MESSAGE_LENGTH = 240;

/**
 * Where a request without a `cwd` runs. Omitting `cwd` means "machine-wide": the
 * user-level view of what a provider has installed, independent of any project.
 * The home directory is the only cwd that answers that question. `process.cwd()`
 * would instead report the project-level config of whatever folder the server
 * happened to be launched from, which is a different machine's-worth of noise
 * every time the server starts somewhere new.
 */
function machineScopeCwd(): string {
  return homedir();
}

const CLAUDE_NESTED_SKILL_ROOT_SKIP_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".claude",
  ".codex",
  ".next",
  ".turbo",
  ".vercel",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
]);

const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const decodeAntigravitySettings = Schema.decodeUnknownSync(AntigravitySettings);

function optionalText(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function requiredText(value: string | null | undefined): string | null {
  return optionalText(value) ?? null;
}

function quotedCodexConfigPathSegment(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function codexPluginEnabledConfigPath(pluginId: string): string {
  return ["plugins", quotedCodexConfigPathSegment(pluginId), "enabled"].join(".");
}

function sanitizeErrorMessage(message: string): string {
  const normalized = message.replace(/\s+/g, " ").trim();
  const htmlStart = normalized.search(/<(!doctype|html|head|body|div|meta|style|svg)\b/i);
  const withoutHtml = htmlStart >= 0 ? normalized.slice(0, htmlStart) : normalized;
  const withoutTags = withoutHtml
    .replace(/<\/?[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cleaned = withoutTags.replace(/[:\s]+$/g, "");

  if (cleaned.length === 0) return "Provider command failed.";
  if (cleaned.length <= MAX_ERROR_MESSAGE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3).trimEnd()}...`;
}

function toErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return sanitizeErrorMessage(cause.message);
  }
  if (cause && typeof cause === "object" && "message" in cause) {
    const message = String((cause as { readonly message?: unknown }).message ?? "").trim();
    if (message.length > 0) return sanitizeErrorMessage(message);
  }
  return sanitizeErrorMessage(String(cause));
}

export function isCodexAppsDirectoryAccessDeniedError(cause: unknown): boolean {
  const message = toErrorMessage(cause);
  return /\b403\b/i.test(message) && /\bforbidden\b/i.test(message);
}

function resultMessage<A>(result: Result.Result<A, unknown>): string | undefined {
  return Result.isFailure(result) ? toErrorMessage(result.failure) : undefined;
}

function relativePathWithinRoot(path: Path.Path, root: string, relativePath: string) {
  const absolutePath = path.resolve(root, relativePath);
  const relativeToRoot = path.relative(root, absolutePath).replaceAll("\\", "/");
  if (
    relativeToRoot.length === 0 ||
    relativeToRoot === "." ||
    relativeToRoot === ".." ||
    relativeToRoot.startsWith("../") ||
    path.isAbsolute(relativeToRoot)
  ) {
    return null;
  }
  return { absolutePath, relativePath: relativeToRoot };
}

function instructionRelativePath(kind: ProviderInstructionFileKind): string {
  switch (kind) {
    case "codex-agents":
      return "AGENTS.md";
    case "claude-instructions":
      return "CLAUDE.md";
  }
}

function instructionProviderLabel(kind: ProviderInstructionFileKind): string {
  switch (kind) {
    case "codex-agents":
      return "Codex";
    case "claude-instructions":
      return "Claude";
  }
}

function makeInstructionFile(input: {
  readonly kind: ProviderInstructionFileKind;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly exists: boolean;
  readonly editable: boolean;
  readonly readOnlyReason?: ProviderInstructionFileReadOnlyReason | undefined;
  readonly contents?: string | undefined;
}): ProviderInstructionFile {
  return {
    kind: input.kind,
    scope: "project",
    path: input.absolutePath,
    relativePath: input.relativePath,
    exists: input.exists,
    editable: input.editable,
    ...(input.readOnlyReason !== undefined ? { readOnlyReason: input.readOnlyReason } : {}),
    ...(input.contents !== undefined ? { contents: input.contents } : {}),
  };
}

const readSymbolicLinkTarget = Effect.fn("providerExtensions.readSymbolicLinkTarget")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readLink(filePath).pipe(Effect.catch(() => Effect.succeed(null)));
});

const readInstructionFile = Effect.fn("providerExtensions.readInstructionFile")(function* (
  cwd: string,
  kind: ProviderInstructionFileKind,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const normalizedCwd = path.resolve(cwd);
  const target = relativePathWithinRoot(path, normalizedCwd, instructionRelativePath(kind));
  if (!target) {
    return yield* new ProviderExtensionsError({
      message: `Invalid ${instructionProviderLabel(kind)} instruction path.`,
    });
  }

  const linkTarget = yield* readSymbolicLinkTarget(target.absolutePath);
  if (linkTarget !== null) {
    const contents = yield* fileSystem
      .readFileString(target.absolutePath)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
    return makeInstructionFile({
      kind,
      absolutePath: target.absolutePath,
      relativePath: target.relativePath,
      exists: true,
      editable: false,
      readOnlyReason: "symbolic-link",
      ...(contents !== undefined ? { contents } : {}),
    });
  }

  const stat = yield* fileSystem
    .stat(target.absolutePath)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  if (!stat) {
    return makeInstructionFile({
      kind,
      absolutePath: target.absolutePath,
      relativePath: target.relativePath,
      exists: false,
      editable: true,
      contents: "",
    });
  }
  if (stat.type !== "File") {
    return makeInstructionFile({
      kind,
      absolutePath: target.absolutePath,
      relativePath: target.relativePath,
      exists: true,
      editable: false,
      readOnlyReason: "not-regular-file",
    });
  }

  const contents = yield* fileSystem
    .readFileString(target.absolutePath)
    .pipe(Effect.catch(() => Effect.void));
  return makeInstructionFile({
    kind,
    absolutePath: target.absolutePath,
    relativePath: target.relativePath,
    exists: true,
    editable: contents !== undefined,
    ...(contents === undefined ? { readOnlyReason: "unreadable" as const } : {}),
    ...(contents !== undefined ? { contents } : {}),
  });
});

export const writeInstructionFile = Effect.fn("providerExtensions.writeInstructionFile")(function* (
  input: ProviderInstructionWriteInput,
): Effect.fn.Return<
  ProviderInstructionWriteResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const normalizedCwd = path.resolve(input.cwd);
  const target = relativePathWithinRoot(path, normalizedCwd, instructionRelativePath(input.kind));
  if (!target) {
    return yield* new ProviderExtensionsError({
      message: `Invalid ${instructionProviderLabel(input.kind)} instruction path.`,
    });
  }

  const linkTarget = yield* readSymbolicLinkTarget(target.absolutePath);
  if (linkTarget !== null) {
    return yield* new ProviderExtensionsError({
      message: `${target.relativePath} is a symbolic link and cannot be edited from settings.`,
    });
  }

  yield* fileSystem.makeDirectory(path.dirname(target.absolutePath), { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderExtensionsError({
          message: `Failed to create instruction directory: ${cause.message}`,
          cause,
        }),
    ),
  );
  yield* fileSystem.writeFileString(target.absolutePath, input.contents).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderExtensionsError({
          message: `Failed to write ${target.relativePath}: ${cause.message}`,
          cause,
        }),
    ),
  );

  const file = yield* readInstructionFile(normalizedCwd, input.kind);
  return { file };
});

const readInstructionFiles = Effect.fn("providerExtensions.readInstructionFiles")(function* (
  cwd: string | undefined,
) {
  if (!cwd) return [];
  return yield* Effect.all(
    [readInstructionFile(cwd, "codex-agents"), readInstructionFile(cwd, "claude-instructions")],
    { concurrency: "unbounded" },
  );
});

export const readProviderInstructionFiles = Effect.fn(
  "providerExtensions.readProviderInstructionFiles",
)(function* (
  input: ProviderInstructionFilesInput,
): Effect.fn.Return<
  ProviderInstructionFilesResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const cwd = path.resolve(input.cwd);
  const generatedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const instructionFiles = yield* readInstructionFiles(cwd);
  return {
    cwd,
    generatedAt,
    instructionFiles,
  };
});

function codexPluginSource(source: CodexSchema.V2PluginListResponse__PluginSource): string {
  switch (source.type) {
    case "local":
      return source.path;
    case "git":
      return source.url;
    case "npm":
      return source.version ? `${source.package}@${source.version}` : source.package;
    case "remote":
      return "Remote catalog";
  }
}

export function mapCodexPluginInventory(response: CodexSchema.V2PluginListResponse): {
  readonly plugins: ProviderExtensionPlugin[];
  readonly marketplaces: ProviderExtensionMarketplace[];
} {
  const byId = new Map<string, ProviderExtensionPlugin>();
  const featuredPluginIds = new Set(response.featuredPluginIds ?? []);
  for (const marketplace of response.marketplaces) {
    const marketplaceName = requiredText(marketplace.name);
    const marketplacePath = optionalText(marketplace.path ?? null);
    for (const plugin of marketplace.plugins) {
      const id = requiredText(plugin.id);
      if (!id) continue;
      const availableVersion = optionalText(plugin.version ?? null);
      const version = optionalText(plugin.localVersion ?? null) ?? availableVersion;
      const developerName = optionalText(plugin.interface?.developerName ?? null);
      const category = optionalText(plugin.interface?.category ?? null);
      const websiteUrl = optionalText(plugin.interface?.websiteUrl ?? null);
      const iconUrl = optionalText(plugin.interface?.logoUrl ?? null);
      const iconPath = optionalText(plugin.interface?.logo ?? null);
      const keywords = (plugin.keywords ?? [])
        .map((keyword) => optionalText(keyword))
        .filter((keyword): keyword is string => keyword !== undefined);
      const mapped = {
        id,
        name: requiredText(plugin.name) ?? id,
        displayName: optionalText(plugin.interface?.displayName ?? null),
        description: optionalText(
          plugin.interface?.shortDescription ?? plugin.interface?.longDescription ?? null,
        ),
        enabled: plugin.enabled,
        installed: plugin.installed,
        source: optionalText(codexPluginSource(plugin.source)),
        authPolicy: optionalText(plugin.authPolicy),
        installPolicy: optionalText(plugin.installPolicy),
        availability: optionalText(plugin.availability),
        ...(marketplaceName ? { marketplaceName } : {}),
        ...(marketplacePath ? { marketplacePath } : {}),
        ...(!marketplacePath && marketplaceName ? { remoteMarketplaceName: marketplaceName } : {}),
        ...(version ? { version } : {}),
        ...(availableVersion && version && availableVersion !== version
          ? { availableVersion }
          : {}),
        ...(developerName ? { developerName } : {}),
        ...(category ? { category } : {}),
        ...(websiteUrl ? { websiteUrl } : {}),
        ...(keywords.length > 0 ? { keywords } : {}),
        ...(iconUrl ? { iconUrl } : {}),
        ...(iconPath ? { iconPath } : {}),
        ...(featuredPluginIds.has(id) ? { featured: true } : {}),
      } satisfies ProviderExtensionPlugin;
      const existing = byId.get(id);
      if (!existing || (mapped.installed === true && existing.installed !== true)) {
        byId.set(id, mapped);
      }
    }
  }
  const loadErrorsByPath = new Map(
    (response.marketplaceLoadErrors ?? []).map((error) => [
      error.marketplacePath,
      sanitizeErrorMessage(error.message),
    ]),
  );
  const marketplaces = response.marketplaces.flatMap((marketplace) => {
    const name = requiredText(marketplace.name);
    if (!name) return [];
    const path = optionalText(marketplace.path ?? null);
    const displayName = optionalText(marketplace.interface?.displayName ?? null);
    const loadError = path ? loadErrorsByPath.get(path) : undefined;
    return [
      {
        name,
        ...(displayName ? { displayName } : {}),
        ...(path ? { source: path, path } : {}),
        pluginCount: marketplace.plugins.length,
        installedPluginCount: marketplace.plugins.filter((plugin) => plugin.installed === true)
          .length,
        remote: !path,
        removable: Boolean(path),
        ...(loadError !== undefined ? { loadError } : {}),
      } satisfies ProviderExtensionMarketplace,
    ];
  });
  return {
    plugins: [...byId.values()].toSorted((left, right) => left.name.localeCompare(right.name)),
    marketplaces: marketplaces.toSorted((left, right) => left.name.localeCompare(right.name)),
  };
}

function localMarketplaceNameForRemote(remoteMarketplaceName: string): string | undefined {
  const suffix = "-remote";
  return remoteMarketplaceName.endsWith(suffix)
    ? optionalText(remoteMarketplaceName.slice(0, -suffix.length))
    : undefined;
}

/**
 * Codex's default plugin list can replace an official local marketplace entry with its remote
 * directory mirror. Keep remote-only plugins, but prefer a matching local entry because it has a
 * concrete marketplace path and can be read and installed without another backend lookup.
 */
function mergeCodexPluginCatalogResponses(
  primary: CodexSchema.V2PluginListResponse,
  local: CodexSchema.V2PluginListResponse,
): CodexSchema.V2PluginListResponse {
  const separator = "\u0000";
  const pairKey = (marketplaceName: string, pluginName: string) =>
    `${marketplaceName}${separator}${pluginName}`;
  const localPlugins = new Set<string>();

  for (const marketplace of local.marketplaces) {
    if (!optionalText(marketplace.path ?? null)) continue;
    for (const plugin of marketplace.plugins) {
      localPlugins.add(pairKey(marketplace.name, plugin.name));
    }
  }

  const installedRemotePlugins = new Set<string>();
  for (const marketplace of primary.marketplaces) {
    if (optionalText(marketplace.path ?? null)) continue;
    const localMarketplaceName = localMarketplaceNameForRemote(marketplace.name);
    if (!localMarketplaceName) continue;
    for (const plugin of marketplace.plugins) {
      const key = pairKey(localMarketplaceName, plugin.name);
      if (plugin.installed && localPlugins.has(key)) installedRemotePlugins.add(key);
    }
  }

  const localMarketplaces = local.marketplaces.flatMap((marketplace) => {
    const plugins = marketplace.plugins.filter(
      (plugin) => !installedRemotePlugins.has(pairKey(marketplace.name, plugin.name)),
    );
    return plugins.length > 0 || marketplace.plugins.length === 0
      ? [{ ...marketplace, plugins }]
      : [];
  });
  const localMarketplaceKeys = new Set(
    local.marketplaces.map(
      (marketplace) => `${marketplace.name}${separator}${marketplace.path ?? ""}`,
    ),
  );
  const primaryMarketplaces = primary.marketplaces.flatMap((marketplace) => {
    const marketplaceKey = `${marketplace.name}${separator}${marketplace.path ?? ""}`;
    if (localMarketplaceKeys.has(marketplaceKey)) return [];

    const localMarketplaceName = optionalText(marketplace.path ?? null)
      ? undefined
      : localMarketplaceNameForRemote(marketplace.name);
    if (!localMarketplaceName) return [marketplace];

    const plugins = marketplace.plugins.filter(
      (plugin) => plugin.installed || !localPlugins.has(pairKey(localMarketplaceName, plugin.name)),
    );
    return plugins.length > 0 || marketplace.plugins.length === 0
      ? [{ ...marketplace, plugins }]
      : [];
  });

  const marketplaceLoadErrors = [
    ...(local.marketplaceLoadErrors ?? []),
    ...(primary.marketplaceLoadErrors ?? []),
  ].filter(
    (error, index, errors) =>
      errors.findIndex(
        (candidate) =>
          candidate.marketplacePath === error.marketplacePath &&
          candidate.message === error.message,
      ) === index,
  );
  const featuredPluginIds = [
    ...new Set([...(primary.featuredPluginIds ?? []), ...(local.featuredPluginIds ?? [])]),
  ];

  return {
    marketplaces: [...localMarketplaces, ...primaryMarketplaces],
    ...(featuredPluginIds.length > 0 ? { featuredPluginIds } : {}),
    ...(marketplaceLoadErrors.length > 0 ? { marketplaceLoadErrors } : {}),
  };
}

/**
 * The inventory without the plugin store: `plugin/installed` answers in a fraction of a second
 * with only what is installed, where the full list runs to thousands of remote entries. Codex has
 * no marketplace list of its own, so the local catalog (cheap, already on disk) still names every
 * marketplace, including ones with nothing installed yet. Remote marketplaces only show up through
 * what was installed from them, so their size is unknown here.
 */
export function mapCodexInstalledPluginInventory(
  installed: CodexSchema.V2PluginListResponse,
  local: CodexSchema.V2PluginListResponse | undefined,
): {
  readonly plugins: ProviderExtensionPlugin[];
  readonly marketplaces: ProviderExtensionMarketplace[];
  readonly loadErrorMessage: string | undefined;
} {
  // Filtered because the fallback for older Codex builds passes the full list here.
  const installedInventory = mapCodexPluginInventory(installed);
  const plugins = installedInventory.plugins.filter((plugin) => plugin.installed === true);
  const marketplaceKey = (marketplace: ProviderExtensionMarketplace) =>
    `${marketplace.name}\u0000${marketplace.path ?? ""}`;
  const installedCounts = new Map(
    installedInventory.marketplaces.map(
      (marketplace) => [marketplaceKey(marketplace), marketplace.installedPluginCount] as const,
    ),
  );
  const localMarketplaces = local ? mapCodexPluginInventory(local).marketplaces : [];
  const localKeys = new Set(localMarketplaces.map(marketplaceKey));
  const marketplaces = [
    ...localMarketplaces.map((marketplace) => ({
      ...marketplace,
      installedPluginCount: installedCounts.get(marketplaceKey(marketplace)) ?? 0,
    })),
    ...installedInventory.marketplaces
      .filter((marketplace) => !localKeys.has(marketplaceKey(marketplace)))
      .map(({ pluginCount: _unknownSize, ...marketplace }) => marketplace),
  ].toSorted((left, right) => left.name.localeCompare(right.name));
  const loadErrors = [
    ...(installed.marketplaceLoadErrors ?? []),
    ...(local?.marketplaceLoadErrors ?? []),
  ].filter(
    (error, index, errors) =>
      errors.findIndex(
        (candidate) =>
          candidate.marketplacePath === error.marketplacePath &&
          candidate.message === error.message,
      ) === index,
  );
  return {
    plugins,
    marketplaces,
    loadErrorMessage: codexMarketplaceLoadErrorMessage({
      marketplaces: [],
      marketplaceLoadErrors: loadErrors,
    }),
  };
}

export function mapCodexHooks(response: CodexSchema.V2HooksListResponse): {
  readonly hooks: ProviderExtensionHook[];
  readonly message: string | undefined;
} {
  const byKey = new Map<string, ProviderExtensionHook>();
  const problems: string[] = [];
  for (const entry of response.data) {
    for (const hook of entry.hooks) {
      const key = requiredText(hook.key);
      if (!key || byKey.has(key)) continue;
      const command =
        hook.handlerType === "command"
          ? optionalText(hook.command)
          : hook.handlerType === "mcpTool"
            ? optionalText(`${hook.server}/${hook.tool}`)
            : undefined;
      const matcher = optionalText(hook.matcher ?? null);
      const pluginId = optionalText(hook.pluginId ?? null);
      const sourcePath = optionalText(hook.sourcePath);
      byKey.set(key, {
        key,
        event: hook.eventName,
        handler: hook.handlerType,
        source: hook.source,
        enabled: hook.enabled,
        trustStatus: hook.trustStatus,
        ...(matcher ? { matcher } : {}),
        ...(command ? { command } : {}),
        ...(sourcePath ? { sourcePath } : {}),
        ...(pluginId ? { pluginId } : {}),
      });
    }
    for (const error of entry.errors) problems.push(`${error.path}: ${error.message}`);
    problems.push(...entry.warnings);
  }
  const message = problems.length > 0 ? sanitizeErrorMessage(problems.join(" ")) : undefined;
  return { hooks: [...byKey.values()], message };
}

export function mapCodexPlugins(
  response: CodexSchema.V2PluginListResponse,
): ProviderExtensionPlugin[] {
  return mapCodexPluginInventory(response).plugins;
}

const pluginComponentKindOrder = new Map<ProviderExtensionPluginComponentKind, number>([
  ["skill", 0],
  ["agent", 1],
  ["hook", 2],
  ["mcpServer", 3],
  ["rule", 4],
  ["app", 5],
  ["appTemplate", 6],
  ["scheduledTask", 7],
  ["lspServer", 8],
]);

function sortPluginComponents(
  components: ReadonlyArray<ProviderExtensionPluginComponent>,
): ProviderExtensionPluginComponent[] {
  return components.toSorted((left, right) => {
    const kindOrder =
      (pluginComponentKindOrder.get(left.kind) ?? Number.MAX_SAFE_INTEGER) -
      (pluginComponentKindOrder.get(right.kind) ?? Number.MAX_SAFE_INTEGER);
    return kindOrder !== 0 ? kindOrder : left.name.localeCompare(right.name);
  });
}

function codexScheduledTaskSchedule(
  schedule: CodexSchema.V2PluginReadResponse__ScheduledTaskSchedule,
): string {
  switch (schedule.type) {
    case "hourly": {
      const interval =
        schedule.intervalHours === 1 ? "Every hour" : `Every ${schedule.intervalHours} hours`;
      return schedule.days && schedule.days.length > 0
        ? `${interval} on ${schedule.days.join(", ")}`
        : interval;
    }
    case "daily":
      return `Daily at ${schedule.time}`;
    case "weekdays":
      return `Weekdays at ${schedule.time}`;
    case "weekly":
      return `${schedule.days.join(", ")} at ${schedule.time}`;
  }
}

export function mapCodexPluginDetail(
  detail: CodexSchema.V2PluginReadResponse__PluginDetail,
): ProviderExtensionPluginDetail {
  const summary = detail.summary;
  const components: ProviderExtensionPluginComponent[] = [];

  for (const skill of detail.skills) {
    const name = requiredText(skill.name);
    if (!name) continue;
    const description = optionalText(skill.shortDescription ?? skill.description);
    const path = optionalText(skill.path ?? null);
    components.push({
      kind: "skill",
      name,
      ...(description ? { description } : {}),
      ...(path ? { path } : {}),
      enabled: skill.enabled,
    });
  }
  for (const hook of detail.hooks) {
    const name = requiredText(hook.key);
    if (!name) continue;
    const eventName = optionalText(hook.eventName);
    components.push({
      kind: "hook",
      name,
      ...(eventName ? { detail: eventName } : {}),
    });
  }
  for (const serverName of detail.mcpServers) {
    const name = requiredText(serverName);
    if (name) components.push({ kind: "mcpServer", name });
  }
  for (const app of detail.apps) {
    const name = requiredText(app.name);
    if (!name) continue;
    const description = optionalText(app.description ?? null);
    const category = optionalText(app.category ?? null);
    components.push({
      kind: "app",
      name,
      ...(description ? { description } : {}),
      ...(category ? { detail: category } : {}),
    });
  }
  for (const template of detail.appTemplates) {
    const name = requiredText(template.name);
    if (!name) continue;
    const description = optionalText(template.description ?? null);
    const category = optionalText(template.category ?? null);
    components.push({
      kind: "appTemplate",
      name,
      ...(description ? { description } : {}),
      ...(category ? { detail: category } : {}),
    });
  }
  for (const task of detail.scheduledTasks ?? []) {
    const name = requiredText(task.name);
    if (!name) continue;
    const schedule = optionalText(codexScheduledTaskSchedule(task.schedule));
    components.push({
      kind: "scheduledTask",
      name,
      ...(schedule ? { detail: schedule } : {}),
    });
  }

  const pluginId = requiredText(summary.id) ?? requiredText(summary.name) ?? "plugin";
  const name = requiredText(summary.name) ?? pluginId;
  const displayName = optionalText(summary.interface?.displayName ?? null);
  const description = optionalText(
    detail.description ??
      summary.interface?.shortDescription ??
      summary.interface?.longDescription ??
      null,
  );
  const version = optionalText(summary.localVersion ?? summary.version ?? null);
  const developerName = optionalText(summary.interface?.developerName ?? null);
  const websiteUrl = optionalText(summary.interface?.websiteUrl ?? null);
  const marketplaceName = optionalText(detail.marketplaceName);
  const marketplacePath = optionalText(detail.marketplacePath ?? null);
  const shareUrl = optionalText(detail.shareUrl ?? summary.shareContext?.shareUrl ?? null);

  return {
    pluginId,
    name,
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    ...(version ? { version } : {}),
    ...(developerName ? { developerName } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(marketplaceName ? { marketplaceName } : {}),
    ...(marketplacePath ? { marketplacePath } : {}),
    ...(shareUrl ? { shareUrl } : {}),
    components: sortPluginComponents(components),
  };
}

/**
 * `plugin/read` resolves remote-catalog plugins through the ChatGPT backend, which 404s for plugins
 * the catalog will not describe. Surfacing that as a raw upstream error puts a backend URL and a
 * JSON body in the settings dialog, so translate it into something a user can act on.
 */
export function codexPluginReadError(cause: unknown): ProviderExtensionsError {
  const message = toErrorMessage(cause);
  const isMissingRemotePlugin =
    /remote plugin catalog/i.test(message) && /\b404\b|not found/i.test(message);
  return isMissingRemotePlugin
    ? new ProviderExtensionsError({
        message: "Codex does not publish the contents of this remote catalog plugin.",
        cause,
      })
    : toProviderExtensionsError(cause);
}

export function codexMarketplaceLoadErrorMessage(
  response: CodexSchema.V2PluginListResponse,
): string | undefined {
  const errors = response.marketplaceLoadErrors ?? [];
  if (errors.length === 0) return undefined;

  const namedErrors = errors
    .slice(0, 3)
    .map(
      (error) =>
        `${sanitizeErrorMessage(error.marketplacePath)} (${sanitizeErrorMessage(error.message)})`,
    );
  const remainingCount = errors.length - namedErrors.length;
  const marketplaceLabel = errors.length === 1 ? "marketplace" : "marketplaces";
  const suffix = remainingCount > 0 ? `, +${remainingCount} more` : "";
  return sanitizeErrorMessage(
    `Failed to load ${errors.length} plugin ${marketplaceLabel}: ${namedErrors.join(", ")}${suffix}.`,
  );
}

/**
 * User skills live in `<CODEX_HOME>/skills`. With a shadow home in play the app-server reports
 * paths through the shadow, which symlinks that directory back to the shared home, so both spellings
 * count as the same root.
 */
export function codexUserSkillsRoots(path: Path.Path, layout: CodexHomeLayout): string[] {
  const roots = [path.join(layout.sharedHomePath, "skills")];
  if (layout.effectiveHomePath && layout.effectiveHomePath !== layout.sharedHomePath) {
    roots.push(path.join(layout.effectiveHomePath, "skills"));
  }
  return roots;
}

function mapCodexSkills(
  response: CodexSchema.V2SkillsListResponse,
  cwd: string,
): ProviderExtensionSkill[] {
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const skills = matchingEntry
    ? matchingEntry.skills
    : response.data.flatMap((entry) => entry.skills);
  return skills
    .flatMap((skill) => {
      const path = requiredText(skill.path);
      if (!path) return [];
      const displayName = optionalText(skill.interface?.displayName ?? null);
      return [
        {
          name: requiredText(skill.name) ?? displayName ?? path,
          path,
          displayName,
          description: optionalText(skill.description),
          shortDescription: optionalText(
            skill.shortDescription ?? skill.interface?.shortDescription ?? null,
          ),
          enabled: skill.enabled,
          scope: skill.scope,
          source: "Codex app-server",
        },
      ];
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

/** Scopes whose entries a name-matched toggle is allowed to touch. */
const CODEX_SHADOWABLE_SKILL_SCOPES = new Set(["user", "system"]);

/**
 * Codex keys a skill's enabled state by path, so a personal copy and the built-in it shadows carry
 * two independent flags under one name. The list shows them as a single row, so its toggle has to
 * govern both: writing only one leaves the other live and the row lying about it.
 *
 * Project-scoped (`repo`) and plugin-bundled entries never participate. Two projects using the
 * same skill name are genuinely unrelated.
 */
export function codexShadowedSkillWritePaths(
  response: CodexSchema.V2SkillsListResponse,
  target: { readonly name?: string | undefined; readonly path?: string | undefined },
): string[] {
  const entries = response.data.flatMap((entry) => entry.skills);
  const nameKey = (value: string | null | undefined) => optionalText(value)?.toLowerCase();
  const targetPath = optionalText(target.path);
  const targetName =
    nameKey(target.name) ??
    nameKey(entries.find((entry) => requiredText(entry.path) === targetPath)?.name);
  if (!targetName) return [];

  const paths = new Set<string>();
  for (const entry of entries) {
    if (!CODEX_SHADOWABLE_SKILL_SCOPES.has(entry.scope)) continue;
    if (nameKey(entry.name) !== targetName) continue;
    const path = requiredText(entry.path);
    // The requested path is written on its own; this is only the copies alongside it.
    if (!path || path === targetPath) continue;
    paths.add(path);
  }
  return [...paths];
}

function codexMcpAuthStatusLabel(
  authStatus: CodexSchema.V2ListMcpServerStatusResponse__McpAuthStatus,
): string {
  switch (authStatus) {
    case "unknown":
      return "Auth status unknown";
    case "unsupported":
      return "No auth required";
    case "notLoggedIn":
      return "Not logged in";
    case "bearerToken":
      return "Bearer token";
    case "oAuth":
      return "OAuth";
  }
}

function codexMcpServerStatusLabel(
  server: CodexSchema.V2ListMcpServerStatusResponse__McpServerStatus,
): string {
  // A separate inventory process can report a startup error without a thread status.
  if (
    server.runtimeStatus === "authenticationRequired" ||
    server.authStatus === "notLoggedIn" ||
    /OAuth authorization required/i.test(server.toolsError ?? "")
  ) {
    return "Needs auth";
  }
  switch (server.runtimeStatus) {
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "disabled":
      return "Disabled";
    case "starting":
      return "Starting";
    case "notStarted":
      return "Not started";
    default:
      return server.toolsError ? "Failed" : "Ready";
  }
}

export function mapCodexMcpServers(
  response: CodexSchema.V2ListMcpServerStatusResponse,
  pluginOwners?: ReadonlyArray<{
    readonly pluginId: string;
    readonly pluginName: string;
    readonly mcpServers: ReadonlyArray<string>;
  }>,
): ProviderExtensionMcpServer[] {
  const ownersByServerName =
    pluginOwners === undefined
      ? undefined
      : new Map(
          pluginOwners.flatMap((owner) =>
            owner.mcpServers.flatMap((rawServerName) => {
              const serverName = requiredText(rawServerName);
              return serverName ? ([[serverName, owner]] as const) : [];
            }),
          ),
        );

  return response.data
    .flatMap((server) => {
      const name = requiredText(server.name);
      if (!name) return [];
      const owner = ownersByServerName?.get(name);
      const origin =
        ownersByServerName === undefined
          ? undefined
          : owner
            ? {
                kind: "plugin" as const,
                pluginId: owner.pluginId,
                pluginName: owner.pluginName,
              }
            : { kind: "user" as const };
      const toolDefinitions = Object.entries(server.tools ?? {})
        .flatMap(([toolName, tool]) => {
          const resolvedName = requiredText(tool.name) ?? requiredText(toolName);
          if (!resolvedName) return [];
          return [
            {
              name: resolvedName,
              title: optionalText(tool.title ?? null),
              description: optionalText(tool.description ?? null),
              inputSchema: tool.inputSchema,
              ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
              ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
            } satisfies ProviderExtensionMcpTool,
          ];
        })
        .toSorted((left, right) => left.name.localeCompare(right.name));
      const tools = toolDefinitions.map((tool) => tool.name);
      const resources = (server.resources ?? [])
        .flatMap((resource) => {
          const resourceName = requiredText(resource.name);
          const uri = requiredText(resource.uri);
          if (!resourceName || !uri) return [];
          return [
            {
              name: resourceName,
              uri,
              title: optionalText(resource.title ?? null),
              description: optionalText(resource.description ?? null),
              mimeType: optionalText(resource.mimeType ?? null),
              ...(typeof resource.size === "number" && resource.size >= 0
                ? { size: resource.size }
                : {}),
              ...(resource.annotations !== undefined ? { annotations: resource.annotations } : {}),
            } satisfies ProviderExtensionMcpResource,
          ];
        })
        .toSorted((left, right) => left.name.localeCompare(right.name));
      const resourceTemplates = (server.resourceTemplates ?? [])
        .flatMap((template) => {
          const templateName = requiredText(template.name);
          const uriTemplate = requiredText(template.uriTemplate);
          if (!templateName || !uriTemplate) return [];
          return [
            {
              name: templateName,
              uriTemplate,
              title: optionalText(template.title ?? null),
              description: optionalText(template.description ?? null),
              mimeType: optionalText(template.mimeType ?? null),
              ...(template.annotations !== undefined ? { annotations: template.annotations } : {}),
            } satisfies ProviderExtensionMcpResourceTemplate,
          ];
        })
        .toSorted((left, right) => left.name.localeCompare(right.name));
      return [
        {
          name,
          ...(origin ? { origin } : {}),
          authStatus: codexMcpAuthStatusLabel(server.authStatus),
          status: codexMcpServerStatusLabel(server),
          ...(tools.length > 0 ? { tools } : {}),
          ...(toolDefinitions.length > 0 ? { toolDefinitions } : {}),
          ...(resources.length > 0 ? { resources } : {}),
          ...(resourceTemplates.length > 0 ? { resourceTemplates } : {}),
          toolCount: tools.length,
          resourceCount: resources.length + resourceTemplates.length,
        },
      ];
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

const readCodexMcpPluginOwners = Effect.fn("providerExtensions.readCodexMcpPluginOwners")(
  function* (
    client: CodexClient.CodexAppServerClientShape,
    plugins: ReadonlyArray<ProviderExtensionPlugin>,
  ) {
    const installedPlugins = plugins.filter((plugin) => plugin.installed === true);
    if (installedPlugins.length > MAX_CODEX_MCP_ORIGIN_PLUGINS) return undefined;

    // `plugin/read` 404s for remote-catalog plugins, and a slow probe should not hold up the
    // inventory, so each plugin succeeds or drops out on its own. One failure must not cost us
    // origin for every other plugin.
    const probes = yield* Effect.all(
      installedPlugins.map((plugin) =>
        client
          .request("plugin/read", {
            pluginName: plugin.name,
            ...(plugin.marketplacePath ? { marketplacePath: plugin.marketplacePath } : {}),
            ...(plugin.remoteMarketplaceName
              ? { remoteMarketplaceName: plugin.remoteMarketplaceName }
              : {}),
          })
          .pipe(
            Effect.map((response) => ({
              pluginId: plugin.id,
              pluginName: plugin.name,
              mcpServers: response.plugin.mcpServers,
            })),
            Effect.timeoutOption(CODEX_MCP_ORIGIN_TIMEOUT),
            Effect.catch(() => Effect.succeed(Option.none())),
          ),
      ),
      { concurrency: 4 },
    );

    const owners = probes.flatMap((probe) => (Option.isSome(probe) ? [probe.value] : []));
    return owners.length > 0 ? owners : undefined;
  },
);

function compareAppsByName(left: ProviderExtensionApp, right: ProviderExtensionApp): number {
  return left.name.localeCompare(right.name);
}

function mapCodexApps(response: CodexSchema.V2AppsListResponse): ProviderExtensionApp[] {
  return response.data
    .flatMap((app) => {
      const id = requiredText(app.id);
      const name = requiredText(app.name);
      if (!id || !name) return [];
      const iconUrl = optionalText(app.logoUrl ?? null);
      const iconUrlDark = optionalText(app.logoUrlDark ?? null);
      return [
        {
          id,
          name,
          description: optionalText(app.description ?? app.appMetadata?.seoDescription ?? null),
          enabled: app.isEnabled,
          accessible: app.isAccessible,
          ...(iconUrl ? { iconUrl } : {}),
          ...(iconUrlDark ? { iconUrlDark } : {}),
        },
      ];
    })
    .toSorted(compareAppsByName);
}

/**
 * `app/installed` reads a locally committed runtime snapshot, so it answers without a backend
 * round-trip. It carries connectivity but only a best-effort name, which `app/read` then fills in.
 */
export function mapCodexInstalledApps(
  response: CodexSchema.V2AppsInstalledResponse,
): ProviderExtensionApp[] {
  return response.apps
    .flatMap((app) => {
      const id = requiredText(app.id);
      if (!id) return [];
      return [
        {
          id,
          name: optionalText(app.runtimeName ?? null) ?? id,
          enabled: app.enabled,
          // Being in the snapshot is what "connected" means; the directory says nothing about it.
          accessible: true,
        },
      ];
    })
    .toSorted(compareAppsByName);
}

/** Canonical names, descriptions, and logos for apps already known to be installed. */
export function mergeCodexAppMetadata(
  apps: ReadonlyArray<ProviderExtensionApp>,
  response: CodexSchema.V2AppsReadResponse,
): ProviderExtensionApp[] {
  const metadataById = new Map(
    response.apps.flatMap((entry) => {
      const id = requiredText(entry.id);
      return id ? [[id, entry] as const] : [];
    }),
  );
  return apps
    .map((app) => {
      const metadata = metadataById.get(app.id);
      if (!metadata) return app;
      const description = optionalText(metadata.description ?? null);
      const iconUrl = optionalText(metadata.iconUrl ?? null);
      const iconUrlDark = optionalText(metadata.iconUrlDark ?? null);
      return {
        ...app,
        name: requiredText(metadata.name) ?? app.name,
        ...(description ? { description } : {}),
        ...(iconUrl ? { iconUrl } : {}),
        ...(iconUrlDark ? { iconUrlDark } : {}),
      };
    })
    .toSorted(compareAppsByName);
}

/**
 * The connected snapshot and the full directory describe the same apps from different angles.
 * Connectivity is only the snapshot's to state; everything descriptive takes whichever source
 * actually has a value.
 */
export function mergeCodexAppSources(
  installed: ReadonlyArray<ProviderExtensionApp>,
  catalog: ReadonlyArray<ProviderExtensionApp>,
): ProviderExtensionApp[] {
  const merged = new Map<string, ProviderExtensionApp>();
  for (const app of catalog) merged.set(app.id, app);
  for (const app of installed) {
    const listed = merged.get(app.id);
    if (!listed) {
      merged.set(app.id, app);
      continue;
    }
    // A snapshot name that fell back to the id carries no information, so the directory wins.
    const name = app.name === app.id ? listed.name : app.name;
    const description = app.description ?? listed.description;
    const iconUrl = app.iconUrl ?? listed.iconUrl;
    const iconUrlDark = app.iconUrlDark ?? listed.iconUrlDark;
    merged.set(app.id, {
      ...listed,
      ...app,
      name,
      ...(description ? { description } : {}),
      ...(iconUrl ? { iconUrl } : {}),
      ...(iconUrlDark ? { iconUrlDark } : {}),
    });
  }
  return [...merged.values()].toSorted(compareAppsByName);
}

/**
 * Last-good `app/list` results, keyed by the identity that determines what the backend returns
 * (binary, home/account, and optional thread gating). Entries within the TTL satisfy inventory
 * reads without a request; entries past it still serve as a fallback when a refresh fails.
 */
type CodexAppsCacheEntry = {
  readonly apps: ProviderExtensionApp[];
  readonly fetchedAtMillis: number;
};

const codexAppsCache = new Map<string, CodexAppsCacheEntry>();
let codexAppsCacheGlobalGeneration = 0;
const codexAppsCacheInstanceGenerations = new Map<ProviderInstanceId, number>();

function codexAppsCacheGeneration(instanceId: ProviderInstanceId): string {
  return `${codexAppsCacheGlobalGeneration}:${codexAppsCacheInstanceGenerations.get(instanceId) ?? 0}`;
}

export function invalidateCodexAppsCache(): void {
  codexAppsCacheGlobalGeneration += 1;
  codexAppsCache.clear();
}

export function invalidateCodexAppsCacheForInstance(instanceId: ProviderInstanceId): void {
  codexAppsCacheInstanceGenerations.set(
    instanceId,
    (codexAppsCacheInstanceGenerations.get(instanceId) ?? 0) + 1,
  );
  const prefix = `${instanceId}|`;
  for (const key of codexAppsCache.keys()) {
    if (key.startsWith(prefix)) {
      codexAppsCache.delete(key);
    }
  }
}

function codexAppsCacheKey(input: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string | undefined;
  readonly effectiveHomePath: string | undefined;
  readonly providerThreadId: string | undefined;
}): string {
  return [
    input.instanceId,
    input.binaryPath?.trim() || "codex",
    input.effectiveHomePath?.trim() || "default-home",
    input.providerThreadId ?? "no-thread",
  ].join("|");
}

function codexInventoryTimeoutMessage(label: string): string {
  return `Timed out reading Codex ${label}.`;
}

function collectCodexRequest<A, E, R>(
  label: string,
  timeout: Duration.Duration = CODEX_APP_SERVER_REQUEST_TIMEOUT,
): (
  effect: Effect.Effect<A, E, R>,
) => Effect.Effect<Result.Result<A, E | ProviderExtensionsError>, never, R> {
  return (effect) =>
    effect.pipe(
      Effect.timeoutOption(timeout),
      Effect.flatMap((result) =>
        Option.isSome(result)
          ? Effect.succeed(result.value)
          : Effect.fail(
              new ProviderExtensionsError({
                message: codexInventoryTimeoutMessage(label),
              }),
            ),
      ),
      Effect.result,
    );
}

function isThreadNotFoundError(cause: unknown): boolean {
  return /\bthread not found\b/i.test(toErrorMessage(cause));
}

type CodexProviderExtensionActionContext = {
  readonly config: CodexSettings;
  readonly cwd: string;
  readonly environment: Record<string, string>;
};

type ClaudeProviderExtensionActionContext = {
  readonly config: ClaudeSettings;
  readonly cwd: string;
  readonly environment: Record<string, string>;
};

const providerExtensionOperations = new Map<string, ProviderExtensionOperationStatusResult>();
interface ActiveAntigravityOAuthRun {
  readonly cancel: () => Promise<void>;
  backup: AntigravityMcpRemoteCredentialBackup;
  backupCaptured: boolean;
}
const activeAntigravityOAuthRunsByHash = new Map<string, ActiveAntigravityOAuthRun>();
const activeAntigravityOAuthRunsByServer = new Map<string, ActiveAntigravityOAuthRun>();
const isProviderExtensionsError = Schema.is(ProviderExtensionsError);

/**
 * Skill files and plugin icons the server itself reported, which are the only ones it will read,
 * serve, or delete on request. Each inventory load replaces just its own entry (provider, cwd, and
 * whether the store was included), so a filtered load, another client, or the composer's skill
 * lookup cannot revoke paths that a view loaded earlier is still showing.
 */
const MAX_REPORTED_EXTENSION_PATH_SCOPES = 64;
const reportedExtensionPaths = new Map<
  string,
  {
    readonly instanceId: string;
    readonly skillPaths: Map<string, { readonly boundary?: string | undefined }>;
    readonly pluginIconPaths: Set<string>;
  }
>();

function recordReportedExtensionPaths(
  scope: string,
  providers: ReadonlyArray<ProviderExtensionProviderInventory>,
  projectBoundary?: string | undefined,
): void {
  for (const provider of providers) {
    const instanceId = String(provider.instanceId);
    const key = JSON.stringify([instanceId, scope]);
    reportedExtensionPaths.delete(key);
    const skillPaths = new Map<string, { readonly boundary?: string | undefined }>();
    for (const skill of provider.skills) {
      if (!skill.path || skill.canRead === false) continue;
      // Confine non-Codex/Claude project skills to the canonical project boundary on read.
      const enforceBoundary =
        projectBoundary !== undefined &&
        skill.scope?.trim().toLowerCase() === "project" &&
        provider.driver !== CODEX_DRIVER &&
        provider.driver !== CLAUDE_DRIVER
          ? projectBoundary
          : undefined;
      skillPaths.set(skill.path, enforceBoundary ? { boundary: enforceBoundary } : {});
    }
    reportedExtensionPaths.set(key, {
      instanceId,
      skillPaths,
      pluginIconPaths: new Set(
        provider.plugins.flatMap((plugin) => (plugin.iconPath ? [plugin.iconPath] : [])),
      ),
    });
  }
  for (const key of reportedExtensionPaths.keys()) {
    if (reportedExtensionPaths.size <= MAX_REPORTED_EXTENSION_PATH_SCOPES) break;
    reportedExtensionPaths.delete(key);
  }
}

function forgetReportedSkillPath(filePath: string): void {
  for (const entry of reportedExtensionPaths.values()) entry.skillPaths.delete(filePath);
}

export function isCurrentProviderExtensionPluginIconPath(filePath: string): boolean {
  for (const entry of reportedExtensionPaths.values()) {
    if (entry.pluginIconPaths.has(filePath)) return true;
  }
  return false;
}

function findReportedExtensionSkillEntry(
  filePath: string,
  providerInstanceId?: ProviderInstanceId | string,
): { readonly boundary?: string | undefined } | null {
  const expectedInstance =
    providerInstanceId !== undefined ? String(providerInstanceId) : undefined;
  for (const entry of reportedExtensionPaths.values()) {
    if (expectedInstance !== undefined && entry.instanceId !== expectedInstance) continue;
    const found = entry.skillPaths.get(filePath);
    if (found !== undefined) return found;
  }
  return null;
}

export function isCurrentProviderExtensionSkillPath(
  filePath: string,
  providerInstanceId?: ProviderInstanceId | string,
): boolean {
  return findReportedExtensionSkillEntry(filePath, providerInstanceId) !== null;
}

/**
 * The reported skill a read or delete names, matched by its exact path or,
 * failing that, by the file it resolves to. Create returns the path it wrote,
 * and the inventory can list the same file through a different spelling of a
 * linked folder (macOS's /var is /private/var); both still name one reported
 * skill, so the request is no wider than the inventory.
 */
const findReportedSkillEntryForRequest = (
  filePath: string,
  providerInstanceId?: ProviderInstanceId | string,
) =>
  Effect.gen(function* () {
    const exact = findReportedExtensionSkillEntry(filePath, providerInstanceId);
    if (exact !== null) return exact;
    const fileSystem = yield* FileSystem.FileSystem;
    const realPathOf = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.option, Effect.map(Option.getOrUndefined));
    const requested = yield* realPathOf(filePath);
    if (requested === undefined) return null;
    const expectedInstance =
      providerInstanceId !== undefined ? String(providerInstanceId) : undefined;
    for (const entry of reportedExtensionPaths.values()) {
      if (expectedInstance !== undefined && entry.instanceId !== expectedInstance) continue;
      for (const [reportedPath, found] of entry.skillPaths) {
        if ((yield* realPathOf(reportedPath)) === requested) return found;
      }
    }
    return null;
  });

function recordProviderExtensionOperation(
  status: ProviderExtensionOperationStatusResult,
): ProviderExtensionOperationStatusResult {
  providerExtensionOperations.set(status.operationId, status);
  return status;
}

const nowIsoString = Effect.map(DateTime.now, DateTime.formatIso);

function isoStringAfterSeconds(seconds: number): Effect.Effect<string> {
  return DateTime.now.pipe(Effect.map((now) => DateTime.formatIso(DateTime.add(now, { seconds }))));
}

function boundedOAuthTimeoutSeconds(value: number | undefined): number {
  if (value === undefined || value <= 0) return CODEX_MCP_OAUTH_DEFAULT_TIMEOUT_SECONDS;
  return Math.min(Math.max(value, 30), CODEX_MCP_OAUTH_MAX_TIMEOUT_SECONDS);
}

function commandArg(value: string): string {
  return /^[A-Za-z0-9._:/?=&,-]+$/.test(value) ? value : `"${value.replaceAll('"', '\\"')}"`;
}

function powerShellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function posixSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function codexHomeCommandPrefix(codexHomePath: string | undefined): ReadonlyArray<string> {
  const normalized = optionalText(codexHomePath);
  if (!normalized) return [];
  return process.platform === "win32"
    ? [`$env:CODEX_HOME=${powerShellSingleQuote(normalized)};`]
    : [`CODEX_HOME=${posixSingleQuote(normalized)}`];
}

export function codexMcpLoginCommandForDisplay(input: {
  readonly serverName: string;
  readonly scopes?: ReadonlyArray<string> | undefined;
  readonly binaryPath?: string | undefined;
  readonly codexHomePath?: string | undefined;
}): string {
  const prefix = codexHomeCommandPrefix(input.codexHomePath);
  const args = [
    commandArg(optionalText(input.binaryPath) ?? "codex"),
    "mcp",
    "login",
    commandArg(input.serverName),
  ];
  const scopes = input.scopes ?? [];
  if (scopes.length > 0) {
    args.push("--scopes", commandArg(scopes.join(",")));
  }
  return [...prefix, ...args].join(" ");
}

export function codexSkillConfigWriteParams(
  input: Pick<ProviderExtensionSkillToggleInput, "enabled" | "name" | "path">,
): CodexSchema.V2SkillsConfigWriteParams | null {
  const path = optionalText(input.path);
  if (path) return { enabled: input.enabled, path };

  const name = optionalText(input.name);
  if (name) return { enabled: input.enabled, name };

  return null;
}

function claudeMcpLoginCommand(serverName: string): string {
  return ["claude", "mcp", "login", serverName].map(commandArg).join(" ");
}

function claudeShellArg(value: string): string {
  return process.platform === "win32" ? commandArg(value) : value;
}

function compactProcessEnv(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function toProviderExtensionsError(cause: unknown): ProviderExtensionsError {
  return isProviderExtensionsError(cause)
    ? cause
    : new ProviderExtensionsError({
        message: toErrorMessage(cause),
        cause,
      });
}

function mapCodexRequestError<A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, ProviderExtensionsError, R> {
  return effect.pipe(Effect.mapError(toProviderExtensionsError));
}

const resolveProviderActionConfig = Effect.fn("providerExtensions.resolveProviderActionConfig")(
  function* (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly settings: ServerSettings;
  }): Effect.fn.Return<ProviderInstanceConfig, ProviderExtensionsError> {
    const configMap = deriveProviderInstanceConfigMap(input.settings);
    const providerConfig = configMap[input.providerInstanceId];
    if (!providerConfig) {
      return yield* new ProviderExtensionsError({
        message: `Provider ${input.providerInstanceId} is not configured.`,
      });
    }
    return providerConfig;
  },
);

const resolveCodexActionContext = Effect.fn("providerExtensions.resolveCodexActionContext")(
  function* (input: {
    readonly cwd?: string | undefined;
    readonly providerInstanceId: ProviderInstanceId;
    readonly settings: ServerSettings;
  }): Effect.fn.Return<
    CodexProviderExtensionActionContext,
    ProviderExtensionsError,
    FileSystem.FileSystem | Path.Path
  > {
    const cwd = input.cwd ?? machineScopeCwd();
    const providerConfig = yield* resolveProviderActionConfig(input);
    if (providerConfig.driver !== CODEX_DRIVER) {
      return yield* new ProviderExtensionsError({
        message: "Native extension actions are currently implemented for Codex providers.",
      });
    }

    const decoded = yield* Effect.try({
      try: () => decodeCodexSettings(providerConfig.config ?? {}),
      catch: (cause) =>
        new ProviderExtensionsError({
          message: `Could not decode Codex settings for ${input.providerInstanceId}.`,
          cause,
        }),
    });
    const enabled = providerConfig.enabled ?? decoded.enabled;
    if (!enabled) {
      return yield* new ProviderExtensionsError({
        message: "Provider is disabled.",
      });
    }

    const config = { ...decoded, enabled };
    const layout = yield* resolveCodexHomeLayout(config);
    const shadowHome = yield* materializeCodexShadowHome(layout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderExtensionsError({
            message: cause.message,
            cause,
          }),
      ),
    );
    const sqliteHomePath = codexSqliteHomePath(layout, shadowHome);
    return {
      config,
      cwd,
      environment: compactProcessEnv({
        ...withCodexSqliteHome(
          mergeProviderInstanceEnvironment(providerConfig.environment ?? []),
          sqliteHomePath,
        ),
        ...(layout.effectiveHomePath ? { CODEX_HOME: layout.effectiveHomePath } : {}),
      }),
    };
  },
);

const resolveClaudeActionContext = Effect.fn("providerExtensions.resolveClaudeActionContext")(
  function* (input: {
    readonly cwd?: string | undefined;
    readonly providerInstanceId: ProviderInstanceId;
    readonly settings: ServerSettings;
  }): Effect.fn.Return<ClaudeProviderExtensionActionContext, ProviderExtensionsError, Path.Path> {
    const cwd = input.cwd ?? machineScopeCwd();
    const providerConfig = yield* resolveProviderActionConfig(input);
    if (providerConfig.driver !== CLAUDE_DRIVER) {
      return yield* new ProviderExtensionsError({
        message: "Claude plugin actions are only available for Claude providers.",
      });
    }

    const decoded = yield* Effect.try({
      try: () => decodeClaudeSettings(providerConfig.config ?? {}),
      catch: (cause) =>
        new ProviderExtensionsError({
          message: `Could not decode Claude settings for ${input.providerInstanceId}.`,
          cause,
        }),
    });
    const enabled = providerConfig.enabled ?? decoded.enabled;
    if (!enabled) {
      return yield* new ProviderExtensionsError({
        message: "Provider is disabled.",
      });
    }

    const config = { ...decoded, enabled };
    const baseEnvironment = claudeInstanceEnvironmentFor(config, providerConfig.environment);
    const claudeEnvironment = yield* makeClaudeEnvironment(config, baseEnvironment);
    return {
      config,
      cwd,
      environment: compactProcessEnv(claudeEnvironment),
    };
  },
);

function runCodexAppServerAction<A>(
  context: CodexProviderExtensionActionContext,
  action: (
    client: CodexClient.CodexAppServerClientShape,
  ) => Effect.Effect<A, ProviderExtensionsError>,
): Effect.Effect<A, ProviderExtensionsError, ChildProcessSpawner.ChildProcessSpawner> {
  return Effect.scoped(
    Effect.gen(function* () {
      const clientContext = yield* Layer.build(
        CodexClient.layerCommand({
          ...codexAppServerCommandOptions(context.config.binaryPath, context.environment),
          cwd: context.cwd,
          env: context.environment,
          bufferNotifications: false,
          bufferRequests: false,
        }),
      );
      const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
        Effect.provide(clientContext),
      );
      yield* client
        .request("initialize", buildCodexInitializeParams())
        .pipe(Effect.mapError(toProviderExtensionsError));
      yield* client
        .notify("initialized", undefined)
        .pipe(Effect.mapError(toProviderExtensionsError));
      return yield* action(client);
    }),
  ).pipe(
    Effect.timeoutOption(CODEX_APP_SERVER_ACTION_TIMEOUT),
    Effect.flatMap((result) =>
      Option.isSome(result)
        ? Effect.succeed(result.value)
        : Effect.fail(
            new ProviderExtensionsError({
              message: "Timed out running Codex extension action.",
            }),
          ),
    ),
    Effect.mapError(toProviderExtensionsError),
  );
}

const readCodexAppServerInventory = Effect.fn("providerExtensions.readCodexAppServerInventory")(
  function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly config: CodexSettings;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly providerThreadId?: string | undefined;
    readonly includeMcpServers?: boolean | undefined;
    readonly includeApps?: boolean | undefined;
    readonly includePluginCatalog?: boolean | undefined;
  }): Effect.fn.Return<
    Pick<
      ProviderExtensionProviderInventory,
      | "plugins"
      | "marketplaces"
      | "pluginCatalogStatus"
      | "skills"
      | "mcpServers"
      | "mcpServersStatus"
      | "mcpServersMessage"
      | "mcpServersTruncated"
      | "apps"
      | "appsStatus"
      | "appsCatalogStatus"
      | "appsMessage"
      | "appsTruncated"
      | "hooks"
      | "hooksMessage"
      | "status"
      | "message"
    >,
    never,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    const path = yield* Path.Path;
    const layout = yield* resolveCodexHomeLayout(input.config);
    const materialized = yield* materializeCodexShadowHome(layout).pipe(Effect.result);
    if (Result.isFailure(materialized)) {
      return {
        status: "error",
        message: materialized.failure.message,
        plugins: [],
        marketplaces: [],
        skills: [],
        mcpServers: [],
        apps: [],
      };
    }

    const sqliteHomePath = codexSqliteHomePath(layout, materialized.success);
    const env = {
      ...withCodexSqliteHome(input.environment, sqliteHomePath),
      ...(layout.effectiveHomePath ? { CODEX_HOME: layout.effectiveHomePath } : {}),
    };
    const includeApps = input.includeApps ?? true;
    const includePluginCatalog = input.includePluginCatalog ?? true;
    const appsCacheKey = codexAppsCacheKey({
      instanceId: input.instanceId,
      binaryPath: input.config.binaryPath,
      effectiveHomePath: layout.effectiveHomePath ?? env.CODEX_HOME,
      providerThreadId: input.providerThreadId,
    });
    const appsCacheGeneration = codexAppsCacheGeneration(input.instanceId);
    const cachedApps = codexAppsCache.get(appsCacheKey);
    const nowMillis = DateTime.toEpochMillis(yield* DateTime.now);
    const freshCachedApps =
      cachedApps !== undefined &&
      nowMillis - cachedApps.fetchedAtMillis <= Duration.toMillis(CODEX_APPS_CACHE_TTL)
        ? cachedApps
        : undefined;
    const fetchApps = includeApps && freshCachedApps === undefined;
    const clientResult = yield* Effect.scoped(
      Effect.gen(function* () {
        const clientContext = yield* Layer.build(
          CodexClient.layerCommand({
            ...codexAppServerCommandOptions(input.config.binaryPath, env),
            cwd: input.cwd,
            env,
            bufferNotifications: false,
            bufferRequests: false,
          }),
        );
        const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
          Effect.provide(clientContext),
        );
        yield* client.request("initialize", buildCodexInitializeParams());
        yield* client.notify("initialized", undefined);

        const mcpStatusParams = {
          detail: "toolsAndAuthOnly" as const,
          limit: CODEX_EXTENSION_INVENTORY_PAGE_LIMIT,
          ...(input.providerThreadId !== undefined ? { threadId: input.providerThreadId } : {}),
        };
        const mcpStatusWithoutThreadParams = {
          detail: "toolsAndAuthOnly" as const,
          limit: CODEX_EXTENSION_INVENTORY_PAGE_LIMIT,
        };
        const appListParams = {
          limit: CODEX_EXTENSION_INVENTORY_PAGE_LIMIT,
          ...(input.providerThreadId !== undefined ? { threadId: input.providerThreadId } : {}),
        };
        const appListWithoutThreadParams = {
          limit: CODEX_EXTENSION_INVENTORY_PAGE_LIMIT,
        };
        const appInstalledParams: CodexSchema.V2AppsInstalledParams =
          input.providerThreadId !== undefined ? { threadId: input.providerThreadId } : {};
        const emptyMcpServerResponse: CodexSchema.V2ListMcpServerStatusResponse = {
          data: [],
        };

        const includeMcpServers = input.includeMcpServers ?? true;
        const mcpServersEffect = includeMcpServers
          ? client.request("mcpServerStatus/list", mcpStatusParams).pipe(
              Effect.catch((cause) =>
                input.providerThreadId !== undefined && isThreadNotFoundError(cause)
                  ? client.request("mcpServerStatus/list", mcpStatusWithoutThreadParams)
                  : Effect.fail(cause),
              ),
              collectCodexRequest("MCP servers"),
            )
          : Effect.succeed(Result.succeed(emptyMcpServerResponse));

        // The connected set is a local snapshot read, so it runs on every inventory load and the
        // Apps section can render immediately. The directory behind `app/list` stays deferred.
        const installedAppsEffect = client.request("app/installed", appInstalledParams).pipe(
          Effect.catch((cause) =>
            input.providerThreadId !== undefined && isThreadNotFoundError(cause)
              ? client.request("app/installed", {})
              : Effect.fail(cause),
          ),
          Effect.flatMap((snapshot) => {
            const base = mapCodexInstalledApps(snapshot);
            if (base.length === 0) return Effect.succeed(base);
            return client
              .request("app/read", {
                appIds: base.slice(0, CODEX_APP_READ_MAX_IDS).map((app) => app.id),
                includeTools: false,
              })
              .pipe(
                // Names and logos are a nicety. Losing them leaves the connected list intact,
                // which beats reporting the whole section as failed.
                Effect.map((metadata) => mergeCodexAppMetadata(base, metadata)),
                Effect.catch(() => Effect.succeed(base)),
              );
          }),
          collectCodexRequest("connected apps"),
        );

        const appsEffect = fetchApps
          ? client.request("app/list", appListParams).pipe(
              Effect.catch((cause) =>
                input.providerThreadId !== undefined && isThreadNotFoundError(cause)
                  ? client.request("app/list", appListWithoutThreadParams)
                  : Effect.fail(cause),
              ),
              Effect.catch((cause) =>
                isCodexAppsDirectoryAccessDeniedError(cause)
                  ? Effect.succeed({ data: [] })
                  : Effect.fail(cause),
              ),
              Effect.map(mapCodexApps),
              Effect.tap((apps) =>
                Effect.map(DateTime.now, (now) => {
                  if (codexAppsCacheGeneration(input.instanceId) === appsCacheGeneration) {
                    codexAppsCache.set(appsCacheKey, {
                      apps,
                      fetchedAtMillis: DateTime.toEpochMillis(now),
                    });
                  }
                }),
              ),
              collectCodexRequest("apps", CODEX_APP_SERVER_APPS_REQUEST_TIMEOUT),
            )
          : Effect.succeed(Result.succeed<ProviderExtensionApp[]>(freshCachedApps?.apps ?? []));

        // Without the store, `plugin/installed` stands in for the full list: 44 KB instead of 12 MB
        // on a real account. The local catalog still runs either way; it names the marketplaces.
        const pluginsEffect = yield* Effect.cached(
          Effect.all(
            [
              includePluginCatalog
                ? client
                    .request("plugin/list", { cwds: [input.cwd] })
                    .pipe(collectCodexRequest("plugins"))
                : client
                    .request("plugin/installed", { cwds: [input.cwd] })
                    .pipe(collectCodexRequest("plugins")),
              client
                .request("plugin/list", {
                  cwds: [input.cwd],
                  marketplaceKinds: ["local"],
                })
                .pipe(collectCodexRequest("local plugins", CODEX_LOCAL_PLUGIN_CATALOG_TIMEOUT)),
            ],
            { concurrency: 2 },
          ).pipe(
            Effect.flatMap(([primaryResult, localResult]) => {
              const local = Result.isSuccess(localResult) ? localResult.success : undefined;
              if (!includePluginCatalog) {
                if (Result.isSuccess(primaryResult)) {
                  return Effect.succeed(
                    Result.succeed(mapCodexInstalledPluginInventory(primaryResult.success, local)),
                  );
                }
                // An older Codex without `plugin/installed`, or a failed read: the full list still
                // says what is installed, including from remote marketplaces the local catalog
                // cannot see. Only when that fails too does the provider report the failure.
                return client.request("plugin/list", { cwds: [input.cwd] }).pipe(
                  collectCodexRequest("plugins"),
                  Effect.map((fullResult) =>
                    Result.isFailure(fullResult)
                      ? Result.fail(primaryResult.failure)
                      : Result.succeed(
                          mapCodexInstalledPluginInventory(
                            local
                              ? mergeCodexPluginCatalogResponses(fullResult.success, local)
                              : fullResult.success,
                            local,
                          ),
                        ),
                  ),
                );
              }
              let response: CodexSchema.V2PluginListResponse;
              if (Result.isFailure(primaryResult)) {
                if (!local) return Effect.succeed(Result.fail(primaryResult.failure));
                response = local;
              } else {
                response = local
                  ? mergeCodexPluginCatalogResponses(primaryResult.success, local)
                  : primaryResult.success;
              }
              return Effect.succeed(
                Result.succeed({
                  ...mapCodexPluginInventory(response),
                  loadErrorMessage: codexMarketplaceLoadErrorMessage(response),
                }),
              );
            }),
          ),
        );
        const mcpPluginOwnersFiber = yield* (
          includeMcpServers
            ? pluginsEffect.pipe(
                Effect.flatMap((plugins) =>
                  Result.isSuccess(plugins)
                    ? readCodexMcpPluginOwners(client, plugins.success.plugins)
                    : Effect.succeed(undefined),
                ),
              )
            : Effect.succeed(undefined)
        ).pipe(Effect.forkScoped);

        // The requests are independent JSON-RPC calls; serializing them just delays whichever
        // runs last and starts its timeout window late, so let them all go at once.
        const [plugins, skills, mcpServerResponse, apps, installedApps, hooks] = yield* Effect.all(
          [
            pluginsEffect,
            client.request("skills/list", { cwds: [input.cwd] }).pipe(
              Effect.map((response) => mapCodexSkills(response, input.cwd)),
              collectCodexRequest("skills"),
            ),
            mcpServersEffect,
            appsEffect,
            installedAppsEffect,
            client
              .request("hooks/list", { cwds: [input.cwd] })
              .pipe(Effect.map(mapCodexHooks), collectCodexRequest("hooks")),
          ],
          { concurrency: 6 },
        );
        const mcpPluginOwnersExit = mcpPluginOwnersFiber.pollUnsafe();
        const mcpPluginOwners =
          mcpPluginOwnersExit !== undefined && Exit.isSuccess(mcpPluginOwnersExit)
            ? mcpPluginOwnersExit.value
            : undefined;
        const mcpServers = Result.isFailure(mcpServerResponse)
          ? Result.fail(mcpServerResponse.failure)
          : Result.succeed(mapCodexMcpServers(mcpServerResponse.success, mcpPluginOwners));
        return { includeMcpServers, plugins, skills, mcpServers, apps, installedApps, hooks };
      }),
    ).pipe(
      Effect.result,
      Effect.timeoutOption(
        fetchApps
          ? CODEX_APP_SERVER_INVENTORY_WITH_APPS_TIMEOUT
          : CODEX_APP_SERVER_INVENTORY_TIMEOUT,
      ),
    );

    if (Option.isNone(clientResult)) {
      return {
        status: "error",
        message: codexInventoryTimeoutMessage("extension inventory"),
        plugins: [],
        marketplaces: [],
        skills: [],
        mcpServers: [],
        apps: [],
      };
    }

    if (Result.isFailure(clientResult.value)) {
      return {
        status: "error",
        message: toErrorMessage(clientResult.value.failure),
        plugins: [],
        marketplaces: [],
        skills: [],
        mcpServers: [],
        apps: [],
      };
    }

    const data = clientResult.value.success;
    const messages = [
      resultMessage(data.plugins),
      Result.isSuccess(data.plugins) ? data.plugins.success.loadErrorMessage : undefined,
      resultMessage(data.skills),
    ].filter((message): message is string => Boolean(message));
    const mcpServersMessage = Result.isFailure(data.mcpServers)
      ? resultMessage(data.mcpServers)
      : undefined;
    // Apps failures report through their own section like MCP servers do: the Apps section shows
    // the error and a retry, without flagging the whole provider as "loaded with issues". When a
    // refresh fails but an earlier read succeeded, the stale list beats an empty error state.
    const appsFailureMessage = Result.isFailure(data.apps) ? resultMessage(data.apps) : undefined;
    const staleAppsFallback =
      Result.isFailure(data.apps) && cachedApps !== undefined ? cachedApps.apps : undefined;
    const catalogApps = Result.isSuccess(data.apps) ? data.apps.success : (staleAppsFallback ?? []);
    const catalogLoaded = Result.isSuccess(data.apps) || staleAppsFallback !== undefined;
    const installedApps = Result.isSuccess(data.installedApps) ? data.installedApps.success : [];
    const apps = mergeCodexAppSources(installedApps, catalogApps);
    const installedAppsFailureMessage = Result.isFailure(data.installedApps)
      ? resultMessage(data.installedApps)
      : undefined;
    // The connected list is what the section renders, so its own read decides the section status.
    const appsStatus = Result.isSuccess(data.installedApps) ? "ready" : "error";
    const appsCatalogStatus =
      includeApps || freshCachedApps !== undefined
        ? catalogLoaded
          ? "ready"
          : "error"
        : "deferred";
    const appsMessage =
      [
        installedAppsFailureMessage,
        appsFailureMessage !== undefined && staleAppsFallback !== undefined
          ? `${appsFailureMessage} Showing the last loaded apps.`
          : appsFailureMessage,
      ]
        .filter((message): message is string => Boolean(message))
        .join(" ") || undefined;

    const plugins = Result.isSuccess(data.plugins) ? data.plugins.success.plugins : [];
    const marketplaces = Result.isSuccess(data.plugins) ? data.plugins.success.marketplaces : [];
    const skills = Result.isSuccess(data.skills)
      ? annotateCodexSkillCapabilities(annotatePluginBackedSkills(data.skills.success, plugins), {
          path,
          userSkillsRoots: codexUserSkillsRoots(path, layout),
        })
      : [];
    const mcpServersStatus = data.includeMcpServers
      ? Result.isSuccess(data.mcpServers)
        ? "ready"
        : "error"
      : "deferred";

    return {
      status: messages.length > 0 ? "partial" : "ready",
      ...(messages.length > 0 ? { message: messages.join(" ") } : {}),
      plugins,
      marketplaces,
      pluginCatalogStatus: includePluginCatalog
        ? Result.isSuccess(data.plugins)
          ? "ready"
          : "error"
        : "deferred",
      skills,
      mcpServers: Result.isSuccess(data.mcpServers) ? data.mcpServers.success : [],
      mcpServersStatus,
      ...(mcpServersMessage ? { mcpServersMessage } : {}),
      ...(Result.isSuccess(data.mcpServers) &&
      data.mcpServers.success.length === CODEX_EXTENSION_INVENTORY_PAGE_LIMIT
        ? { mcpServersTruncated: true }
        : {}),
      apps,
      appsStatus,
      appsCatalogStatus,
      ...(appsMessage ? { appsMessage } : {}),
      // An older Codex without `hooks/list` simply shows no hooks rather than an error.
      ...(Result.isSuccess(data.hooks) ? { hooks: data.hooks.success.hooks } : {}),
      ...(Result.isSuccess(data.hooks) && data.hooks.success.message
        ? { hooksMessage: data.hooks.success.message }
        : {}),
      ...(catalogApps.length === CODEX_EXTENSION_INVENTORY_PAGE_LIMIT
        ? { appsTruncated: true }
        : {}),
    };
  },
);

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? optionalText(value) : undefined;
}

function booleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function nonNegativeIntegerField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function jsonString(value: unknown): string | undefined {
  if (typeof value === "string") return optionalText(value);
  if (!value || typeof value !== "object") return undefined;
  try {
    return optionalText(JSON.stringify(value));
  } catch {
    return undefined;
  }
}

function shortClaudePluginName(id: string): string {
  return optionalText(id.split("@")[0]) ?? id;
}

function claudePluginMarketplaceName(id: string): string | undefined {
  return optionalText(id.split("@")[1]);
}

function knownIsoDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

function claudePluginSource(source: unknown): string | undefined {
  if (typeof source === "string") return optionalText(source);
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const record = source as Record<string, unknown>;
  return stringField(record, "url") ?? stringField(record, "path") ?? jsonString(source);
}

function mapClaudeInstalledPlugin(record: Record<string, unknown>): ProviderExtensionPlugin | null {
  const id = stringField(record, "id");
  if (!id) return null;
  const marketplaceName = claudePluginMarketplaceName(id);
  const version = stringField(record, "version");
  const scope = stringField(record, "scope");
  const installPath = stringField(record, "installPath");
  const installedAt = knownIsoDate(stringField(record, "installedAt"));
  const lastUpdated = knownIsoDate(stringField(record, "lastUpdated"));
  const projectPath = stringField(record, "projectPath");
  return {
    id,
    name: shortClaudePluginName(id),
    installed: true,
    enabled: booleanField(record, "enabled") ?? false,
    source: "Claude CLI",
    ...(marketplaceName ? { marketplaceName, remoteMarketplaceName: marketplaceName } : {}),
    ...(scope ? { scope } : {}),
    ...(version && version !== "unknown" ? { version } : {}),
    ...(installPath ? { installPath } : {}),
    ...(installedAt ? { installedAt } : {}),
    ...(lastUpdated ? { lastUpdated } : {}),
    ...(projectPath ? { projectPath } : {}),
  };
}

function mapClaudeAvailablePlugin(record: Record<string, unknown>): ProviderExtensionPlugin | null {
  const id = stringField(record, "pluginId");
  const name = stringField(record, "name") ?? (id ? shortClaudePluginName(id) : undefined);
  const marketplaceName =
    stringField(record, "marketplaceName") ?? (id ? claudePluginMarketplaceName(id) : undefined);
  if (!id || !name) return null;
  const source = claudePluginSource(record.source);
  const description = stringField(record, "description");
  const version = stringField(record, "version");
  const installCount = nonNegativeIntegerField(record, "installCount");
  return {
    id,
    name,
    installed: false,
    ...(description ? { description } : {}),
    ...(source ? { source } : {}),
    ...(marketplaceName ? { marketplaceName, remoteMarketplaceName: marketplaceName } : {}),
    ...(version ? { version } : {}),
    ...(installCount !== undefined ? { installCount } : {}),
  };
}

type ParsedClaudePluginListEntry = {
  readonly plugin: ProviderExtensionPlugin;
  readonly mcpServers: Readonly<Record<string, unknown>>;
};

function recordField(
  record: Record<string, unknown>,
  key: string,
): Readonly<Record<string, unknown>> {
  const value = record[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseClaudePluginListJson(value: unknown): ParsedClaudePluginListEntry[] {
  const root = Array.isArray(value) ? { installed: value } : value;
  if (!root || typeof root !== "object" || Array.isArray(root)) return [];
  const record = root as Record<string, unknown>;
  const byId = new Map<string, ParsedClaudePluginListEntry>();

  const available = Array.isArray(record.available) ? record.available : [];
  for (const entry of available) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const plugin = mapClaudeAvailablePlugin(entry as Record<string, unknown>);
    if (plugin) byId.set(plugin.id, { plugin, mcpServers: {} });
  }

  const installed = Array.isArray(record.installed) ? record.installed : [];
  for (const entry of installed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const installedRecord = entry as Record<string, unknown>;
    const plugin = mapClaudeInstalledPlugin(installedRecord);
    if (!plugin) continue;
    const availablePlugin = byId.get(plugin.id)?.plugin;
    const description = availablePlugin?.description ?? plugin.description;
    const source = plugin.source ?? availablePlugin?.source;
    const version = plugin.version ?? availablePlugin?.version;
    const installCount = availablePlugin?.installCount;
    byId.set(plugin.id, {
      plugin: {
        ...availablePlugin,
        ...plugin,
        ...(description ? { description } : {}),
        ...(source ? { source } : {}),
        ...(version ? { version } : {}),
        ...(installCount !== undefined ? { installCount } : {}),
      },
      mcpServers: recordField(installedRecord, "mcpServers"),
    });
  }

  return [...byId.values()].toSorted((left, right) => {
    const installedRank =
      Number(right.plugin.installed === true) - Number(left.plugin.installed === true);
    return installedRank !== 0 ? installedRank : left.plugin.name.localeCompare(right.plugin.name);
  });
}

function parseClaudePluginListText(output: string): ProviderExtensionPlugin[] {
  const plugins: ProviderExtensionPlugin[] = [];
  let current: ProviderExtensionPlugin | null = null;

  for (const line of output.split(/\r?\n/g)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("> ")) {
      if (current) plugins.push(current);
      const id = trimmed.slice(2).trim();
      current = { id, name: id, installed: true, source: "Claude CLI" };
      continue;
    }

    if (!current) continue;
    const version = trimmed.match(/^Version:\s*(.+)$/i)?.[1]?.trim();
    if (version && version !== "unknown") {
      current = { ...current, version };
      continue;
    }
    const scope = trimmed.match(/^Scope:\s*(.+)$/i)?.[1]?.trim();
    if (scope) {
      current = { ...current, scope };
      continue;
    }
    const status = trimmed
      .match(/^Status:\s*(.+)$/i)?.[1]
      ?.trim()
      .toLowerCase();
    if (status) {
      current = { ...current, enabled: status.includes("enabled") };
    }
  }

  if (current) plugins.push(current);
  return plugins.toSorted((left, right) => left.name.localeCompare(right.name));
}

function parseClaudePluginListEntries(output: string): ParsedClaudePluginListEntry[] {
  const trimmed = output.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return parseClaudePluginListJson(JSON.parse(trimmed));
    } catch {
      // Fall back to Claude's human-readable format below.
    }
  }
  return parseClaudePluginListText(output).map((plugin) => ({ plugin, mcpServers: {} }));
}

export function parseClaudePluginList(output: string): ProviderExtensionPlugin[] {
  return parseClaudePluginListEntries(output).map((entry) => entry.plugin);
}

export function parseClaudeMarketplaceList(
  output: string,
  plugins: ReadonlyArray<ProviderExtensionPlugin> = [],
): ProviderExtensionMarketplace[] {
  const trimmed = output.trim();
  if (!trimmed) return [];

  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];

  return value
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const record = entry as Record<string, unknown>;
      const name = stringField(record, "name");
      if (!name) return [];
      const source = stringField(record, "repo") ?? stringField(record, "source");
      const path = stringField(record, "installLocation");
      const matchingPlugins = plugins.filter((plugin) => plugin.id.endsWith(`@${name}`));
      return [
        {
          name,
          ...(source ? { source } : {}),
          ...(path ? { path } : {}),
          pluginCount: matchingPlugins.length,
          installedPluginCount: matchingPlugins.filter((plugin) => plugin.installed === true)
            .length,
          remote: false,
          removable: true,
        } satisfies ProviderExtensionMarketplace,
      ];
    })
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

export type ClaudeMarketplaceManifestPlugin = {
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly category?: string | undefined;
  readonly developerName?: string | undefined;
  readonly websiteUrl?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly source?:
    | string
    | {
        readonly url?: string | undefined;
      }
    | undefined;
};

const ClaudeMarketplaceManifestSchema = Schema.Struct({
  plugins: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeClaudeMarketplaceManifest = Schema.decodeUnknownOption(ClaudeMarketplaceManifestSchema);

export function parseClaudeMarketplaceManifest(
  value: unknown,
): Map<string, ClaudeMarketplaceManifestPlugin> {
  const decoded = decodeClaudeMarketplaceManifest(value);
  if (Option.isNone(decoded)) return new Map();

  const plugins = new Map<string, ClaudeMarketplaceManifestPlugin>();
  for (const entry of decoded.value.plugins ?? []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const name = stringField(record, "name");
    if (!name) continue;

    const author = record.author;
    const developerName =
      typeof author === "string"
        ? optionalText(author)
        : author && typeof author === "object" && !Array.isArray(author)
          ? stringField(author as Record<string, unknown>, "name")
          : undefined;
    const keywords = Array.isArray(record.keywords)
      ? record.keywords
          .map((keyword) => (typeof keyword === "string" ? optionalText(keyword) : undefined))
          .filter((keyword): keyword is string => keyword !== undefined)
      : [];
    const rawSource = record.source;
    const sourceUrl =
      rawSource && typeof rawSource === "object" && !Array.isArray(rawSource)
        ? stringField(rawSource as Record<string, unknown>, "url")
        : undefined;
    const source =
      typeof rawSource === "string"
        ? optionalText(rawSource)
        : sourceUrl
          ? { url: sourceUrl }
          : undefined;

    plugins.set(name, {
      ...(stringField(record, "displayName")
        ? { displayName: stringField(record, "displayName") }
        : {}),
      ...(stringField(record, "description")
        ? { description: stringField(record, "description") }
        : {}),
      ...(stringField(record, "category") ? { category: stringField(record, "category") } : {}),
      ...(developerName ? { developerName } : {}),
      ...(stringField(record, "homepage") ? { websiteUrl: stringField(record, "homepage") } : {}),
      ...(keywords.length > 0 ? { keywords } : {}),
      ...(source ? { source } : {}),
    });
  }
  return plugins;
}

export function deriveClaudePluginGitHubOwner(
  source: unknown,
  marketplaceRepo: string | undefined,
): string | undefined {
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const url = stringField(source as Record<string, unknown>, "url");
    if (!url) return undefined;
    try {
      const parsed = new URL(url);
      const [owner, repository] = parsed.pathname.split("/").filter(Boolean);
      return parsed.protocol === "https:" &&
        parsed.hostname.toLowerCase() === "github.com" &&
        owner &&
        repository
        ? owner
        : undefined;
    } catch {
      return undefined;
    }
  }

  const sourcePath = typeof source === "string" ? optionalText(source) : undefined;
  if (!sourcePath || (!sourcePath.startsWith("./") && /^[a-z][a-z\d+.-]*:\/\//i.test(sourcePath))) {
    return undefined;
  }
  const normalizedRepo = optionalText(marketplaceRepo);
  if (!normalizedRepo || !/^[^/\s]+\/[^/\s]+$/.test(normalizedRepo)) return undefined;
  return optionalText(normalizedRepo.split("/")[0]);
}

type ParsedClaudePluginDetails = {
  readonly name?: string | undefined;
  readonly version?: string | undefined;
  readonly description?: string | undefined;
  readonly components: ProviderExtensionPluginComponent[];
  readonly tokenCost?: ProviderExtensionPluginTokenCost | undefined;
};

const emptyClaudePluginDetails: ParsedClaudePluginDetails = { components: [] };

function parseClaudeTokenValue(value: string): number | undefined {
  const normalized = value.trim().replace(/^~/, "").replaceAll(",", "");
  const match = normalized.match(/^(\d+(?:\.\d+)?)([kKmM]?)$/);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
  return Math.round(amount * multiplier);
}

export function parseClaudePluginDetails(output: string): ParsedClaudePluginDetails {
  const lines = output.split(/\r?\n/g);
  const components: ProviderExtensionPluginComponent[] = [];
  const componentKinds = {
    Skills: "skill",
    Agents: "agent",
    Hooks: "hook",
    "LSP servers": "lspServer",
  } as const satisfies Readonly<
    Record<string, Exclude<ProviderExtensionPluginComponentKind, "mcpServer">>
  >;

  for (const line of lines) {
    const inventory = line.match(
      /^\s*(Skills|Agents|Hooks|MCP servers|LSP servers)\s*\((\d+)\)\s*(.*)$/,
    );
    if (!inventory || inventory[1] === "MCP servers") continue;
    const kind = componentKinds[inventory[1] as keyof typeof componentKinds];
    for (const rawName of (inventory[3] ?? "").split(",")) {
      const name = requiredText(rawName);
      if (name) components.push({ kind, name });
    }
  }

  const alwaysOnMatch = output.match(/Always-on:\s*~?([\d.]+[kKmM]?)\s*tok/i);
  const alwaysOnTokens = alwaysOnMatch?.[1] ? parseClaudeTokenValue(alwaysOnMatch[1]) : undefined;
  const componentTokenCosts: ProviderExtensionPluginTokenCost["components"][number][] = [];
  const tableHeaderIndex = lines.findIndex((line) =>
    /^\s*component\s{2,}always-on\s{2,}on-invoke\s*$/i.test(line),
  );
  if (tableHeaderIndex >= 0) {
    for (const line of lines.slice(tableHeaderIndex + 1)) {
      const trimmed = line.trim();
      if (!trimmed || /^On-invoke cost\b/i.test(trimmed) || /^Token counts\b/i.test(trimmed)) {
        break;
      }
      const columns = trimmed.split(/\s{2,}/g);
      const name = requiredText(columns[0]);
      if (!name || columns.length < 3) continue;
      const componentAlwaysOnTokens = parseClaudeTokenValue(columns[1] ?? "");
      const onInvokeTokens = parseClaudeTokenValue(columns[2] ?? "");
      if (componentAlwaysOnTokens === undefined && onInvokeTokens === undefined) continue;
      componentTokenCosts.push({
        name,
        ...(componentAlwaysOnTokens !== undefined
          ? { alwaysOnTokens: componentAlwaysOnTokens }
          : {}),
        ...(onInvokeTokens !== undefined ? { onInvokeTokens } : {}),
      });
    }
  }

  const firstContentIndex = lines.findIndex((line) => optionalText(line) !== undefined);
  const header =
    firstContentIndex >= 0
      ? lines[firstContentIndex]?.trim().match(/^(.+?)\s+([vV]?\d[\w.+-]*)$/)
      : null;
  const name = optionalText(header?.[1]);
  const version = optionalText(header?.[2]);
  const descriptionBoundary =
    firstContentIndex >= 0
      ? lines.findIndex(
          (line, index) =>
            index > firstContentIndex && /^\s*(?:Source:|Component inventory\s*$)/i.test(line),
        )
      : -1;
  const description =
    header && firstContentIndex >= 0
      ? lines
          .slice(
            firstContentIndex + 1,
            descriptionBoundary >= 0 ? descriptionBoundary : firstContentIndex + 2,
          )
          .map((line) => optionalText(line))
          .find((line) => line !== undefined)
      : undefined;
  const tokenCost =
    alwaysOnTokens !== undefined || componentTokenCosts.length > 0
      ? {
          ...(alwaysOnTokens !== undefined ? { alwaysOnTokens } : {}),
          components: componentTokenCosts,
        }
      : undefined;

  return {
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    ...(description ? { description } : {}),
    components: sortPluginComponents(components),
    ...(tokenCost ? { tokenCost } : {}),
  };
}

type ClaudePluginManifestDetail = {
  readonly name?: string | undefined;
  readonly version?: string | undefined;
  readonly description?: string | undefined;
  readonly developerName?: string | undefined;
  readonly websiteUrl?: string | undefined;
  readonly repositoryUrl?: string | undefined;
  readonly license?: string | undefined;
};

function parseClaudePluginManifest(value: unknown): ClaudePluginManifestDetail {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const author = record.author;
  const authorName =
    typeof author === "string"
      ? optionalText(author)
      : author && typeof author === "object" && !Array.isArray(author)
        ? stringField(author as Record<string, unknown>, "name")
        : undefined;
  const authorUrl =
    author && typeof author === "object" && !Array.isArray(author)
      ? stringField(author as Record<string, unknown>, "url")
      : undefined;
  const repository = record.repository;
  const repositoryUrl =
    typeof repository === "string"
      ? optionalText(repository)
      : repository && typeof repository === "object" && !Array.isArray(repository)
        ? stringField(repository as Record<string, unknown>, "url")
        : undefined;

  return {
    ...(stringField(record, "name") ? { name: stringField(record, "name") } : {}),
    ...(stringField(record, "version") ? { version: stringField(record, "version") } : {}),
    ...(stringField(record, "description")
      ? { description: stringField(record, "description") }
      : {}),
    ...(authorName ? { developerName: authorName } : {}),
    ...(authorUrl ? { websiteUrl: authorUrl } : {}),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(stringField(record, "license") ? { license: stringField(record, "license") } : {}),
  };
}

const readClaudePluginManifest = Effect.fn("providerExtensions.readClaudePluginManifest")(
  function* (installPath: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const contents = yield* fileSystem
      .readFileString(path.join(installPath, ".claude-plugin", "plugin.json"))
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (contents === null) return {};
    try {
      return parseClaudePluginManifest(JSON.parse(contents));
    } catch {
      return {};
    }
  },
);

const readClaudeMarketplaceManifest = Effect.fn("providerExtensions.readClaudeMarketplaceManifest")(
  function* (installLocation: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const contents = yield* fileSystem
      .readFileString(path.join(installLocation, ".claude-plugin", "marketplace.json"))
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (contents === null) return new Map<string, ClaudeMarketplaceManifestPlugin>();
    try {
      return parseClaudeMarketplaceManifest(JSON.parse(contents));
    } catch {
      return new Map<string, ClaudeMarketplaceManifestPlugin>();
    }
  },
);

/**
 * `claude mcp list` prefixes each status with a terminal glyph ("✔ Connected", "! Needs
 * authentication", "✘ Failed to connect", "⏸ Pending approval", "- Not configured"). The glyph is
 * decoration for a terminal, and the settings page shows the words.
 */
function normalizeClaudeMcpStatus(value: string | undefined): string | undefined {
  const normalized = optionalText(value?.replace(/^(?:[\s!\-✔✓✘✗✖⏸⚠]|️)+/u, ""));
  if (!normalized) return undefined;
  return /^needs authentication$/i.test(normalized) ? "Needs authentication" : normalized;
}

function parseClaudeMcpName(rawName: string): {
  readonly name: string;
  readonly configuredName: string;
  readonly pluginName?: string | undefined;
} {
  const parts = rawName
    .split(":")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts[0] === "plugin" && parts.length >= 3) {
    const pluginName = parts[1];
    if (!pluginName) return { name: rawName.trim(), configuredName: rawName.trim() };
    const serverName = parts.slice(2).join(":");
    return {
      name: serverName === pluginName ? pluginName : `${pluginName}:${serverName}`,
      configuredName: rawName.trim(),
      pluginName,
    };
  }
  return { name: rawName.trim(), configuredName: rawName.trim() };
}

function claudeMcpPluginOrigin(
  parsedName: ReturnType<typeof parseClaudeMcpName>,
  pluginEntries: ReadonlyArray<ParsedClaudePluginListEntry>,
): ProviderExtensionMcpServer["origin"] {
  const installedEntries = pluginEntries.filter((entry) => entry.plugin.installed === true);
  if (parsedName.pluginName) {
    const matchingPlugin = installedEntries.find(
      (entry) =>
        entry.plugin.name === parsedName.pluginName ||
        shortClaudePluginName(entry.plugin.id) === parsedName.pluginName,
    );
    return {
      kind: "plugin",
      ...(matchingPlugin ? { pluginId: matchingPlugin.plugin.id } : {}),
      pluginName: parsedName.pluginName,
    };
  }

  const matchingPlugin = installedEntries.find((entry) =>
    Object.keys(entry.mcpServers).some(
      (rawServerName) => requiredText(rawServerName) === parsedName.name,
    ),
  );
  return matchingPlugin
    ? {
        kind: "plugin",
        pluginId: matchingPlugin.plugin.id,
        pluginName: matchingPlugin.plugin.name,
      }
    : { kind: "user" };
}

export function parseClaudeMcpList(
  output: string,
  pluginEntries: ReadonlyArray<ParsedClaudePluginListEntry> = [],
): ProviderExtensionMcpServer[] {
  const servers: ProviderExtensionMcpServer[] = [];
  for (const line of output.split(/\r?\n/g)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.toLowerCase().startsWith("checking ")) continue;
    const match = trimmed.match(/^(.+?):\s+(.+?)(?:\s+-\s+(.+))?$/);
    if (!match) continue;
    const rawName = match[1];
    if (!rawName) continue;
    const parsedName = parseClaudeMcpName(rawName);
    const target = match[2] ?? "";
    const status = normalizeClaudeMcpStatus(match[3]);
    const transport = target.match(/\(([^)]+)\)\s*$/)?.[1]?.trim();
    const detail = optionalText(target.replace(/\s*\([^)]*\)\s*$/, ""));
    // "Failed to connect: Incompatible auth server" mentions auth but no login fixes it, so only
    // a status that asks for sign-in counts.
    const authStatus =
      status && providerExtensionMcpNeedsAuthStatus({ status }) ? status : undefined;
    servers.push({
      name: parsedName.name,
      ...(parsedName.configuredName !== parsedName.name
        ? { configuredName: parsedName.configuredName }
        : {}),
      origin: claudeMcpPluginOrigin(parsedName, pluginEntries),
      status: optionalText(status) ?? "configured",
      ...(authStatus ? { authStatus } : {}),
      transport: optionalText(transport),
      ...(detail ? { detail } : {}),
    });
  }
  return servers.toSorted((left, right) => left.name.localeCompare(right.name));
}

function providerExtensionMcpNeedsAuthStatus(
  input: Pick<ProviderExtensionMcpServer, "authStatus" | "status" | "detail">,
): boolean {
  return [input.authStatus, input.status, input.detail]
    .map((value) => value?.trim().toLowerCase() ?? "")
    .some(
      (value) =>
        value.includes("unauth") ||
        value.includes("not logged in") ||
        value.includes("not authenticated") ||
        value.includes("needs auth") ||
        value.includes("auth required") ||
        value.includes("authentication required") ||
        value.includes("login required") ||
        value.includes("expired"),
    );
}

const verifyClaudeMcpLoginStatus = Effect.fn("providerExtensions.verifyClaudeMcpLoginStatus")(
  function* (
    context: ClaudeProviderExtensionActionContext,
    serverName: string,
  ): Effect.fn.Return<
    { readonly authenticated: boolean; readonly message: string },
    ProviderExtensionsError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    const result = yield* runClaudeCommand({
      binaryPath: context.config.binaryPath,
      args: ["mcp", "list"],
      cwd: context.cwd,
      env: context.environment,
      timeout: INVENTORY_COMMAND_TIMEOUT,
    }).pipe(Effect.mapError(toProviderExtensionsError));
    if (result.code !== 0) {
      return yield* new ProviderExtensionsError({
        message: claudeCommandFailureMessage({ args: ["mcp", "list"], ...result }),
      });
    }

    const servers = parseClaudeMcpList(result.stdout);
    const server = servers.find(
      (entry) => entry.configuredName === serverName || entry.name === serverName,
    );
    if (!server) {
      return {
        authenticated: false,
        message: `Claude login command exited, but ${serverName} was not reported by \`claude mcp list\`.`,
      };
    }

    if (providerExtensionMcpNeedsAuthStatus(server)) {
      return {
        authenticated: false,
        message: `${serverName} still needs authentication after the browser login flow. The browser sign-in may have been cancelled or not completed.`,
      };
    }

    return {
      authenticated: true,
      message: `${serverName} login completed.`,
    };
  },
);

const waitForClaudeMcpLoginStatus = Effect.fn("providerExtensions.waitForClaudeMcpLoginStatus")(
  function* (input: {
    readonly context: ClaudeProviderExtensionActionContext;
    readonly serverName: string;
    readonly operationId: string;
    readonly timeoutSecs: number;
  }): Effect.fn.Return<
    { readonly authenticated: boolean; readonly message: string },
    ProviderExtensionsError,
    ChildProcessSpawner.ChildProcessSpawner
  > {
    const maxAttempts = Math.max(
      1,
      Math.ceil(input.timeoutSecs / CLAUDE_MCP_LOGIN_VERIFY_INTERVAL_SECONDS),
    );

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const verification = yield* verifyClaudeMcpLoginStatus(input.context, input.serverName);
      if (verification.authenticated) return verification;

      recordProviderExtensionOperation({
        operationId: input.operationId,
        kind: "mcp-oauth",
        status: "running",
        message: `Waiting for ${input.serverName} browser sign-in to complete.`,
      });

      if (attempt < maxAttempts - 1) {
        yield* Effect.sleep(Duration.seconds(CLAUDE_MCP_LOGIN_VERIFY_INTERVAL_SECONDS));
      }
    }

    return {
      authenticated: false,
      message: `${input.serverName} still needs authentication after waiting for the browser login flow. The browser sign-in may have been cancelled or not completed.`,
    };
  },
);

/** The block scalar openers worth supporting: plugin authors use these for long descriptions. */
const SKILL_BLOCK_SCALAR_MARKERS = new Set([">", ">-", "|", "|-"]);

/**
 * Front matter is read by hand rather than with a YAML library, because these files only ever use
 * top-level `key: value` plus block scalars. A folded block (`>`) joins its lines with spaces, a
 * literal block (`|`) keeps the newlines. Without this a long description reads as just ">".
 */
export function parseSkillFrontMatter(frontMatter: string): Map<string, string> {
  const metadata = new Map<string, string>();
  const lines = frontMatter.split(/\r?\n/g);
  for (let index = 0; index < lines.length; index += 1) {
    // Only top-level keys: anything indented belongs to the value above it.
    const match = lines[index]!.match(/^([a-zA-Z0-9_-]+):\s*(.*?)\s*$/);
    if (!match) continue;
    const key = normalizeSkillMetadataKey(match[1]!);
    const rawValue = match[2] ?? "";
    if (!SKILL_BLOCK_SCALAR_MARKERS.has(rawValue)) {
      metadata.set(key, parseSkillMetadataValue(rawValue));
      continue;
    }

    const body: string[] = [];
    while (index + 1 < lines.length) {
      const next = lines[index + 1]!;
      // A blank line stays inside the block; anything back at the left margin ends it.
      if (next.trim().length > 0 && !/^\s/.test(next)) break;
      body.push(next.trim());
      index += 1;
    }
    const folded = rawValue.startsWith(">");
    metadata.set(
      key,
      folded ? body.filter((entry) => entry.length > 0).join(" ") : body.join("\n").trim(),
    );
  }
  return metadata;
}

function parseSkillMarkdown(input: {
  readonly name: string;
  readonly path: string;
  readonly contents: string;
}) {
  const frontMatter = input.contents.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const metadata = frontMatter ? parseSkillFrontMatter(frontMatter[1]!) : new Map<string, string>();
  const enabled = parseSkillMetadataBoolean(metadata.get("defaultenabled")) ?? true;
  return {
    name: optionalText(metadata.get("name")) ?? input.name,
    path: input.path,
    ...(optionalText(metadata.get("displayname"))
      ? { displayName: optionalText(metadata.get("displayname")) }
      : {}),
    ...(optionalText(metadata.get("description"))
      ? { description: optionalText(metadata.get("description")) }
      : {}),
    ...(optionalText(metadata.get("shortdescription"))
      ? { shortDescription: optionalText(metadata.get("shortdescription")) }
      : {}),
    enabled,
    source: "Filesystem",
  } satisfies ProviderExtensionSkill;
}

function normalizeSkillMetadataKey(value: string): string {
  return value.replace(/[-_]/g, "").toLowerCase();
}

function parseSkillMetadataValue(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseSkillMetadataBoolean(value: string | undefined): boolean | undefined {
  const normalized = optionalText(value)?.toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

function withSkillInventoryMetadata(
  skill: ProviderExtensionSkill,
  input: { readonly scope: "project" | "user"; readonly source: string },
): ProviderExtensionSkill {
  return {
    name: skill.name,
    path: skill.path,
    ...(skill.displayName !== undefined ? { displayName: skill.displayName } : {}),
    ...(skill.description !== undefined ? { description: skill.description } : {}),
    ...(skill.shortDescription !== undefined ? { shortDescription: skill.shortDescription } : {}),
    ...(skill.enabled !== undefined ? { enabled: skill.enabled } : {}),
    scope: input.scope,
    source: input.source,
    ...(skill.bundleId !== undefined ? { bundleId: skill.bundleId } : {}),
    ...(skill.bundleName !== undefined ? { bundleName: skill.bundleName } : {}),
    ...(skill.bundleDisplayName !== undefined
      ? { bundleDisplayName: skill.bundleDisplayName }
      : {}),
  };
}

interface DiscoveredClaudeSkill {
  readonly skill: ProviderExtensionSkill;
  readonly scope: "project" | "user";
  readonly source: string;
  readonly priority: number;
  readonly namespace?: string | undefined;
  readonly relativeDirectory: string;
}

interface ClaudeSkillRoot {
  readonly root: string;
  readonly scope: "project" | "user";
  readonly source: string;
  readonly priority: number;
  readonly namespace?: string | undefined;
}

function posixRelativePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

function normalizedPathKey(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export interface PluginBackedSkillBundle {
  readonly bundleId: string;
  readonly bundleName: string;
}

export function derivePluginBackedSkillBundle(skillPath: string): PluginBackedSkillBundle | null {
  const normalized = skillPath.replaceAll("\\", "/");
  const pluginCacheMatch = normalized.match(/\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+\/skills\//i);
  if (pluginCacheMatch) {
    const marketplaceName = optionalText(pluginCacheMatch[1]);
    const pluginName = optionalText(pluginCacheMatch[2]);
    if (marketplaceName && pluginName) {
      return {
        bundleId: `${pluginName}@${marketplaceName}`,
        bundleName: pluginName,
      };
    }
  }

  const runtimePluginMatch = normalized.match(/\/plugins\/([^/]+)\/plugins\/([^/]+)\/skills\//i);
  if (runtimePluginMatch) {
    const marketplaceName = optionalText(runtimePluginMatch[1]);
    const pluginName = optionalText(runtimePluginMatch[2]);
    if (marketplaceName && pluginName) {
      return {
        bundleId: `${pluginName}@${marketplaceName}`,
        bundleName: pluginName,
      };
    }
  }

  return null;
}

/**
 * Claude auto-loads each folder in the user skills dir as a plugin named `<folder>@skills-dir`,
 * which is what `claude plugin enable|disable` takes and what lands in settings.json.
 */
export const CLAUDE_SKILLS_DIR_PLUGIN_SUFFIX = "@skills-dir";

/**
 * A skill is only managed when its folder sits directly inside a root, `<root>/<folder>/SKILL.md`.
 * Namespaced skills nested deeper belong to a layout Threadlines did not create, so they are left
 * alone. Returns the skill's own directory when it matches.
 */
export function skillDirectoryUnderRoots(
  path: Path.Path,
  roots: ReadonlyArray<string>,
  skillPath: string,
): string | null {
  const directory = path.dirname(path.resolve(skillPath));
  const parent = normalizedPathKey(path.dirname(directory));
  return roots.some((root) => normalizedPathKey(path.resolve(root)) === parent) ? directory : null;
}

/** `enabledPlugins` in a Claude settings.json, ignoring anything that is not a boolean. */
export function parseClaudeEnabledPlugins(contents: string): Map<string, boolean> {
  const enabled = new Map<string, boolean>();
  if (contents.trim().length === 0) return enabled;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return enabled;
  }
  if (typeof parsed !== "object" || parsed === null) return enabled;
  const map = (parsed as { readonly enabledPlugins?: unknown }).enabledPlugins;
  if (typeof map !== "object" || map === null) return enabled;
  for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
    if (typeof value === "boolean") enabled.set(key, value);
  }
  return enabled;
}

/**
 * Reads Claude's user, project, and local `enabledPlugins` layers so a project scope
 * knows both the effective enabled state and whether `.claude/settings.local.json`
 * overrides the base default.
 */
const readClaudeEnabledPluginLayers = Effect.fn("providerExtensions.readClaudeEnabledPluginLayers")(
  function* (input: {
    readonly claudeConfigDir: string;
    readonly claudeHome: string;
    readonly cwd: string;
    readonly includeProjectRoots: boolean;
  }): Effect.fn.Return<
    {
      readonly baseEnabledPlugins: Map<string, boolean>;
      readonly localOverrides: Map<string, boolean>;
      readonly effectiveEnabledPlugins: Map<string, boolean>;
    },
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const readMap = (filePath: string) =>
      fileSystem.readFileString(filePath).pipe(
        Effect.map(parseClaudeEnabledPlugins),
        Effect.catch(() => Effect.succeed(new Map<string, boolean>())),
      );
    const projectDirectory = path.resolve(input.cwd);
    const isHome = normalizedPathKey(projectDirectory) === normalizedPathKey(input.claudeHome);
    const useProject = input.includeProjectRoots && !isHome;
    const localFiles = useProject
      ? yield* claudeLocalSettingsFiles({ cwd: projectDirectory, home: input.claudeHome })
      : [];
    const [userMap, projectMap, localMaps] = yield* Effect.all(
      [
        readMap(path.join(input.claudeConfigDir, "settings.json")),
        useProject
          ? readMap(path.join(projectDirectory, ".claude", "settings.json"))
          : Effect.succeed(new Map<string, boolean>()),
        Effect.forEach(localFiles, readMap, { concurrency: 4 }),
      ],
      { concurrency: "unbounded" },
    );
    const baseEnabledPlugins = new Map<string, boolean>(userMap);
    for (const [key, value] of projectMap) baseEnabledPlugins.set(key, value);
    const localOverrides = new Map<string, boolean>();
    for (const map of localMaps) {
      for (const [key, value] of map) localOverrides.set(key, value);
    }
    const effectiveEnabledPlugins = new Map<string, boolean>(baseEnabledPlugins);
    for (const [key, value] of localOverrides) effectiveEnabledPlugins.set(key, value);
    return { baseEnabledPlugins, localOverrides, effectiveEnabledPlugins };
  },
);

const claudeLocalWriteSemaphores = new Map<string, Semaphore.Semaphore>();

function enqueueClaudeLocalWrite<A, E, R>(
  queueKey: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  let semaphore = claudeLocalWriteSemaphores.get(queueKey);
  if (!semaphore) {
    semaphore = Semaphore.makeUnsafe(1);
    claudeLocalWriteSemaphores.set(queueKey, semaphore);
  }
  return semaphore.withPermits(1)(effect);
}

const isNotFoundFileError = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "reason" in cause &&
  typeof (cause as { reason?: { _tag?: unknown } }).reason === "object" &&
  (cause as { reason?: { _tag?: unknown } }).reason !== null &&
  (cause as { reason?: { _tag?: unknown } }).reason?._tag === "NotFound";

const readClaudeLocalSettingsDocument = Effect.fn(
  "providerExtensions.readClaudeLocalSettingsDocument",
)(function* (
  targetPath: string,
): Effect.fn.Return<
  { readonly exists: boolean; readonly doc: Record<string, unknown> },
  ProviderExtensionsError,
  FileSystem.FileSystem
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const existingRaw = yield* fileSystem.readFileString(targetPath).pipe(
    Effect.catch((cause) =>
      isNotFoundFileError(cause)
        ? Effect.succeed<string | null>(null)
        : Effect.fail(
            new ProviderExtensionsError({
              message: `Could not read ${targetPath}.`,
              cause,
            }),
          ),
    ),
  );
  if (existingRaw === null) {
    return { exists: false, doc: {} };
  }
  if (existingRaw.trim().length === 0) {
    return { exists: true, doc: {} };
  }
  try {
    const parsed: unknown = JSON.parse(existingRaw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return yield* new ProviderExtensionsError({
        message: `${targetPath} must contain a JSON object.`,
      });
    }
    return { exists: true, doc: { ...(parsed as Record<string, unknown>) } };
  } catch (cause) {
    return yield* new ProviderExtensionsError({
      message: `Could not parse ${targetPath} as JSON.`,
      cause,
    });
  }
});

const writeClaudeLocalSettingsDocument = Effect.fn(
  "providerExtensions.writeClaudeLocalSettingsDocument",
)(function* (
  targetPath: string,
  doc: Record<string, unknown>,
): Effect.fn.Return<void, ProviderExtensionsError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parentDir = path.dirname(targetPath);
  yield* fileSystem.makeDirectory(parentDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderExtensionsError({
          message: `Could not create ${parentDir}.`,
          cause,
        }),
    ),
  );
  const tempPath = `${targetPath}.${randomUUID().slice(0, 8)}.tmp`;
  yield* fileSystem.writeFileString(tempPath, `${JSON.stringify(doc, null, 2)}\n`).pipe(
    Effect.andThen(fileSystem.rename(tempPath, targetPath)),
    Effect.tapError(() => fileSystem.remove(tempPath).pipe(Effect.ignore)),
    Effect.mapError(
      (cause) =>
        new ProviderExtensionsError({
          message: `Could not update ${targetPath}.`,
          cause,
        }),
    ),
  );
});

const updateClaudeLocalEnabledPluginFile = Effect.fn(
  "providerExtensions.updateClaudeLocalEnabledPluginFile",
)(function* (input: {
  readonly targetPath: string;
  readonly pluginId: string;
  readonly nextValue: boolean | null;
  readonly skipIfMissingKey: boolean;
}): Effect.fn.Return<void, ProviderExtensionsError, FileSystem.FileSystem | Path.Path> {
  const { exists, doc } = yield* readClaudeLocalSettingsDocument(input.targetPath);
  const existingEnabled =
    typeof doc.enabledPlugins === "object" &&
    doc.enabledPlugins !== null &&
    !Array.isArray(doc.enabledPlugins)
      ? { ...(doc.enabledPlugins as Record<string, unknown>) }
      : {};
  const hasKey = Object.prototype.hasOwnProperty.call(existingEnabled, input.pluginId);
  if (input.nextValue === null && (!exists || (input.skipIfMissingKey && !hasKey))) {
    return;
  }
  if (input.nextValue === null) {
    delete existingEnabled[input.pluginId];
  } else {
    existingEnabled[input.pluginId] = input.nextValue;
  }
  if (Object.keys(existingEnabled).length > 0) {
    doc.enabledPlugins = existingEnabled;
  } else {
    delete doc.enabledPlugins;
  }
  yield* writeClaudeLocalSettingsDocument(input.targetPath, doc);
});

/**
 * Writes or clears one `enabledPlugins` entry in the project's `.claude/settings.local.json`
 * (preferring the main repository checkout's shared local file for linked worktrees, and
 * clearing any shadowing entry in a worktree-local file so the new state takes effect).
 */
const writeClaudeProjectLocalEnabledPlugin = Effect.fn(
  "providerExtensions.writeClaudeProjectLocalEnabledPlugin",
)(function* (input: {
  readonly claudeConfigDir: string;
  readonly claudeHome: string;
  readonly cwd: string;
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly clear: boolean;
}): Effect.fn.Return<
  ProviderExtensionPluginToggleResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const projectDirectory = path.resolve(input.cwd);
  const localFiles = yield* claudeLocalSettingsFiles({
    cwd: projectDirectory,
    home: input.claudeHome,
  });
  const primaryPath =
    localFiles[0] ?? path.join(projectDirectory, ".claude", "settings.local.json");
  const shadowingPaths = localFiles.slice(1);
  return yield* enqueueClaudeLocalWrite(
    normalizedPathKey(primaryPath),
    Effect.gen(function* () {
      const layers = yield* readClaudeEnabledPluginLayers({
        claudeConfigDir: input.claudeConfigDir,
        claudeHome: input.claudeHome,
        cwd: projectDirectory,
        includeProjectRoots: true,
      });
      const defaultEnabled = layers.baseEnabledPlugins.get(input.pluginId) ?? true;
      const shouldClear = input.clear || input.enabled === defaultEnabled;
      yield* updateClaudeLocalEnabledPluginFile({
        targetPath: primaryPath,
        pluginId: input.pluginId,
        nextValue: shouldClear ? null : input.enabled,
        skipIfMissingKey: true,
      });
      for (const shadowPath of shadowingPaths) {
        yield* updateClaudeLocalEnabledPluginFile({
          targetPath: shadowPath,
          pluginId: input.pluginId,
          nextValue: null,
          skipIfMissingKey: true,
        });
      }
      const afterLayers = yield* readClaudeEnabledPluginLayers({
        claudeConfigDir: input.claudeConfigDir,
        claudeHome: input.claudeHome,
        cwd: projectDirectory,
        includeProjectRoots: true,
      });
      return {
        effectiveEnabled: afterLayers.effectiveEnabledPlugins.get(input.pluginId) ?? defaultEnabled,
      };
    }),
  );
});

const CLAUDE_HOOK_HANDLERS: Readonly<Record<string, ProviderExtensionHookHandler>> = {
  command: "command",
  prompt: "prompt",
  agent: "agent",
};

/**
 * The `hooks` block of a Claude settings file or a plugin's `hooks/hooks.json`: each event maps to
 * matcher groups, and each group lists what runs. Handler types Threadlines does not model are kept
 * as "other" rather than dropped, so the list never hides a hook that runs.
 */
export function parseClaudeHooks(
  root: unknown,
  origin: {
    readonly source: string;
    readonly sourcePath: string;
    readonly pluginId?: string | undefined;
  },
): ProviderExtensionHook[] {
  const hooksBlock =
    root && typeof root === "object" && !Array.isArray(root)
      ? (root as Record<string, unknown>).hooks
      : undefined;
  if (!hooksBlock || typeof hooksBlock !== "object" || Array.isArray(hooksBlock)) return [];
  return Object.entries(hooksBlock as Record<string, unknown>).flatMap(([rawEvent, groups]) => {
    const event = requiredText(rawEvent);
    if (!event || !Array.isArray(groups)) return [];
    return groups.flatMap((group, groupIndex) => {
      if (!group || typeof group !== "object" || Array.isArray(group)) return [];
      const groupRecord = group as Record<string, unknown>;
      const matcher = stringField(groupRecord, "matcher");
      const handlers = Array.isArray(groupRecord.hooks) ? groupRecord.hooks : [];
      return handlers.flatMap((handler, handlerIndex) => {
        if (!handler || typeof handler !== "object" || Array.isArray(handler)) return [];
        const record = handler as Record<string, unknown>;
        const command =
          stringField(record, "command") ??
          stringField(record, "prompt") ??
          stringField(record, "url");
        return [
          {
            key: `${origin.sourcePath}#${event}/${groupIndex}/${handlerIndex}`,
            event,
            handler: CLAUDE_HOOK_HANDLERS[stringField(record, "type") ?? ""] ?? "other",
            source: origin.source,
            sourcePath: origin.sourcePath,
            ...(matcher && matcher !== "*" ? { matcher } : {}),
            ...(command ? { command } : {}),
            ...(origin.pluginId ? { pluginId: origin.pluginId } : {}),
          } satisfies ProviderExtensionHook,
        ];
      });
    });
  });
}

/**
 * Claude has no command that lists hooks, so they are read where Claude reads them: the user,
 * project, and local settings files, and each enabled plugin's `hooks/hooks.json`.
 */
const readClaudeHooks = Effect.fn("providerExtensions.readClaudeHooks")(function* (input: {
  readonly claudeHome: string;
  /** The folder Claude reads its user settings from (`CLAUDE_CONFIG_DIR`). */
  readonly claudeConfigDir: string;
  readonly cwd: string;
  readonly plugins: ReadonlyArray<ProviderExtensionPlugin>;
}): Effect.fn.Return<ProviderExtensionHook[], never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userSettings = path.join(input.claudeConfigDir, "settings.json");
  const projectDirectory = path.resolve(input.cwd);
  // The machine scope's cwd is the home directory, whose project file is the user file.
  const isHome = normalizedPathKey(projectDirectory) === normalizedPathKey(input.claudeHome);
  const localSettingsFiles = isHome
    ? []
    : yield* claudeLocalSettingsFiles({ cwd: projectDirectory, home: input.claudeHome });
  const sources = [
    { source: "user", sourcePath: userSettings },
    ...(isHome
      ? []
      : [
          {
            source: "project",
            sourcePath: path.join(projectDirectory, ".claude", "settings.json"),
          },
          ...localSettingsFiles.map((sourcePath) => ({ source: "local", sourcePath })),
        ]),
    ...input.plugins.flatMap((plugin) => {
      const installPath = optionalText(plugin.installPath);
      if (plugin.installed !== true || plugin.enabled === false || !installPath) return [];
      return [
        {
          source: "plugin",
          sourcePath: path.join(installPath, "hooks", "hooks.json"),
          pluginId: plugin.id,
        },
      ];
    }),
  ];
  const roots = yield* Effect.forEach(
    sources,
    (origin) =>
      fileSystem.readFileString(origin.sourcePath).pipe(
        Effect.map((contents): unknown => {
          try {
            return JSON.parse(contents);
          } catch {
            return undefined;
          }
        }),
        Effect.catch(() => Effect.succeed(undefined)),
      ),
    { concurrency: 8 },
  );
  // `disableAllHooks` in any settings file switches off every hook, not just that file's.
  const allDisabled = roots.some(
    (root, index) =>
      sources[index]?.source !== "plugin" &&
      root !== null &&
      typeof root === "object" &&
      (root as Record<string, unknown>).disableAllHooks === true,
  );
  const hooks = roots.flatMap((root, index) => {
    const origin = sources[index];
    return origin ? parseClaudeHooks(root, origin) : [];
  });
  return allDisabled ? hooks.map((hook) => ({ ...hook, enabled: false })) : hooks;
});

export function annotateClaudeSkillCapabilities(
  skills: ReadonlyArray<ProviderExtensionSkill>,
  input: {
    readonly path: Path.Path;
    readonly userSkillsRoot: string;
    readonly writableRoots: ReadonlyArray<string>;
    readonly enabledPlugins: ReadonlyMap<string, boolean>;
    readonly baseEnabledPlugins?: ReadonlyMap<string, boolean> | undefined;
    readonly localOverrides?: ReadonlyMap<string, boolean> | undefined;
  },
): ProviderExtensionSkill[] {
  return skills.map((skill) => {
    // A bundled skill follows the plugin that ships it; it is neither toggled nor deleted here.
    if (skill.bundleId !== undefined) return skill;
    const skillsDirDirectory = skillDirectoryUnderRoots(
      input.path,
      [input.userSkillsRoot],
      skill.path,
    );
    const pluginId = skillsDirDirectory
      ? `${input.path.basename(skillsDirDirectory)}${CLAUDE_SKILLS_DIR_PLUGIN_SUFFIX}`
      : null;
    const canDelete =
      skillDirectoryUnderRoots(input.path, input.writableRoots, skill.path) !== null;
    const defaultEnabled = pluginId ? (input.baseEnabledPlugins?.get(pluginId) ?? true) : undefined;
    const localOverride = pluginId ? input.localOverrides?.get(pluginId) : undefined;
    const hasProjectOverride =
      pluginId !== null &&
      localOverride !== undefined &&
      defaultEnabled !== undefined &&
      localOverride !== defaultEnabled;
    return {
      ...skill,
      ...(pluginId ? { enabled: input.enabledPlugins.get(pluginId) ?? true, canToggle: true } : {}),
      ...(hasProjectOverride ? { projectOverride: true, defaultEnabled } : {}),
      ...(canDelete ? { canDelete: true } : {}),
    };
  });
}

export function annotateCodexSkillCapabilities(
  skills: ReadonlyArray<ProviderExtensionSkill>,
  input: { readonly path: Path.Path; readonly userSkillsRoots: ReadonlyArray<string> },
): ProviderExtensionSkill[] {
  return skills.map((skill) => {
    if (skill.bundleId !== undefined) return skill;
    // Codex toggles every skill it reports through `skills/config/write`. Its own bundled skills
    // live a level deeper (`skills/.system/<name>/`), so the direct-child rule excludes them from
    // deletion on its own.
    const canDelete =
      skillDirectoryUnderRoots(input.path, input.userSkillsRoots, skill.path) !== null;
    return { ...skill, canToggle: true, ...(canDelete ? { canDelete: true } : {}) };
  });
}

function annotatePluginBackedSkills(
  skills: ReadonlyArray<ProviderExtensionSkill>,
  plugins: ReadonlyArray<ProviderExtensionPlugin>,
): ProviderExtensionSkill[] {
  const pluginsById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  return skills.map((skill) => {
    const bundle = derivePluginBackedSkillBundle(skill.path);
    if (!bundle) return skill;

    const plugin = pluginsById.get(bundle.bundleId);
    return {
      ...skill,
      bundleId: plugin?.id ?? bundle.bundleId,
      bundleName: plugin?.name ?? bundle.bundleName,
      ...(plugin?.displayName !== undefined ? { bundleDisplayName: plugin.displayName } : {}),
    };
  });
}

function skillNamespace(input: {
  readonly rootNamespace?: string | undefined;
  readonly relativeDirectory: string;
}): string | undefined {
  const parent = input.relativeDirectory.split("/").slice(0, -1).join("/");
  const parts = [input.rootNamespace, parent].flatMap((value) => {
    const trimmed = optionalText(value);
    return trimmed ? [trimmed] : [];
  });
  return parts.length > 0 ? parts.join("/") : undefined;
}

function namespaceSkillName(
  skill: ProviderExtensionSkill,
  namespace: string,
): ProviderExtensionSkill {
  return {
    ...skill,
    name: `${namespace}:${skill.name}`,
  };
}

function finalizeClaudeSkills(
  discovered: ReadonlyArray<DiscoveredClaudeSkill>,
): ProviderExtensionSkill[] {
  const byName = new Map<string, DiscoveredClaudeSkill[]>();
  for (const entry of discovered) {
    const group = byName.get(entry.skill.name) ?? [];
    group.push(entry);
    byName.set(entry.skill.name, group);
  }

  const output: ProviderExtensionSkill[] = [];
  for (const group of byName.values()) {
    if (group.length === 1) {
      output.push(group[0]!.skill);
      continue;
    }

    const namespaceEntries: ProviderExtensionSkill[] = [];
    const unprefixedEntries: DiscoveredClaudeSkill[] = [];
    for (const entry of group) {
      if (entry.namespace) {
        namespaceEntries.push(namespaceSkillName(entry.skill, entry.namespace));
      } else {
        unprefixedEntries.push(entry);
      }
    }

    if (unprefixedEntries.length > 0) {
      const winner = unprefixedEntries.toSorted(
        (left, right) => right.priority - left.priority,
      )[0]!;
      output.push(winner.skill);
    }
    output.push(...namespaceEntries);
  }

  const uniqueByNameAndPath = new Map<string, ProviderExtensionSkill>();
  for (const skill of output) {
    uniqueByNameAndPath.set(`${skill.name}\0${skill.path}`, skill);
  }
  return [...uniqueByNameAndPath.values()].toSorted((left, right) =>
    left.name.localeCompare(right.name),
  );
}

/**
 * The child directories of `directory` in listing order, so capped walks stay deterministic. The
 * entries are stat'ed concurrently: a serial stat per entry is what made a scan of a large home
 * directory take most of a second.
 */
const listChildDirectories = Effect.fn("providerExtensions.listChildDirectories")(function* (
  directory: string,
  skip?: ReadonlySet<string>,
): Effect.fn.Return<string[], never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.catch(() => Effect.succeed([])));
  const children = entries
    .filter((entry) => !skip?.has(entry))
    .map((entry) => path.join(directory, entry));
  const stats = yield* Effect.forEach(
    children,
    (child) => fileSystem.stat(child).pipe(Effect.catch(() => Effect.succeed(null))),
    { concurrency: 16 },
  );
  return children.filter((_, index) => stats[index]?.type === "Directory");
});

const readSkillsFromRoot = Effect.fn("providerExtensions.readSkillsFromRoot")(function* (
  rootInput: ClaudeSkillRoot,
): Effect.fn.Return<DiscoveredClaudeSkill[], never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(rootInput.root);
  const stat = yield* fileSystem.stat(root).pipe(Effect.catch(() => Effect.succeed(null)));
  if (!stat || stat.type !== "Directory") return [];

  let scannedDirectories = 0;
  const skillDirectories: Array<{
    readonly directory: string;
    readonly skillPath: string;
    readonly size: number;
  }> = [];

  const walk = (
    directory: string,
    depth: number,
  ): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      if (depth > MAX_SKILL_ROOT_SCAN_DEPTH) return;
      if (scannedDirectories >= MAX_SKILL_ROOT_SCAN_DIRECTORIES) return;
      scannedDirectories += 1;

      const skillPath = path.join(directory, "SKILL.md");
      const skillStat = yield* fileSystem
        .stat(skillPath)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (directory !== root && skillStat?.type === "File") {
        skillDirectories.push({ directory, skillPath, size: Number(skillStat.size) });
        return;
      }

      for (const child of yield* listChildDirectories(directory)) {
        yield* walk(child, depth + 1);
      }
    });

  yield* walk(root, 0);

  const skills: Array<DiscoveredClaudeSkill | null> = yield* Effect.forEach(
    skillDirectories,
    ({ directory, skillPath, size }) =>
      Effect.gen(function* () {
        const entry = path.basename(directory);
        const relativeDirectory = posixRelativePath(path.relative(root, directory));
        const namespace = skillNamespace({
          rootNamespace: rootInput.namespace,
          relativeDirectory,
        });
        if (size > MAX_SKILL_FILE_BYTES) {
          const skill = withSkillInventoryMetadata(
            {
              name: entry,
              path: skillPath,
              enabled: true,
            },
            rootInput,
          );
          return {
            skill,
            scope: rootInput.scope,
            source: rootInput.source,
            priority: rootInput.priority,
            namespace,
            relativeDirectory,
          } satisfies DiscoveredClaudeSkill;
        }
        const contents = yield* fileSystem
          .readFileString(skillPath)
          .pipe(Effect.catch(() => Effect.succeed("")));
        const skill = withSkillInventoryMetadata(
          parseSkillMarkdown({ name: entry, path: skillPath, contents }),
          rootInput,
        );
        return {
          skill,
          scope: rootInput.scope,
          source: rootInput.source,
          priority: rootInput.priority,
          namespace,
          relativeDirectory,
        } satisfies DiscoveredClaudeSkill;
      }),
    { concurrency: 8 },
  );

  return skills
    .filter((skill): skill is DiscoveredClaudeSkill => skill !== null)
    .toSorted((left, right) => left.skill.name.localeCompare(right.skill.name));
});

const discoverNestedClaudeSkillRoots = Effect.fn(
  "providerExtensions.discoverNestedClaudeSkillRoots",
)(function* (
  cwd: string,
): Effect.fn.Return<ClaudeSkillRoot[], never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(cwd);
  const roots: ClaudeSkillRoot[] = [];
  let scannedDirectories = 0;

  const walk = (
    directory: string,
    depth: number,
  ): Effect.Effect<void, never, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      if (depth > MAX_CLAUDE_NESTED_SKILL_ROOT_SCAN_DEPTH) return;
      if (scannedDirectories >= MAX_CLAUDE_NESTED_SKILL_ROOT_SCAN_DIRECTORIES) return;
      scannedDirectories += 1;

      const skillRoot = path.join(directory, ".claude", "skills");
      const skillRootStat = yield* fileSystem
        .stat(skillRoot)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (skillRootStat?.type === "Directory") {
        const relativeDirectory = posixRelativePath(path.relative(root, directory));
        const namespace =
          relativeDirectory.length > 0 && relativeDirectory !== "." ? relativeDirectory : undefined;
        roots.push({
          root: skillRoot,
          scope: "project",
          source: namespace ? `Claude project: ${namespace}` : "Claude project",
          priority: 1_500 - depth,
          namespace,
        });
      }

      for (const child of yield* listChildDirectories(
        directory,
        CLAUDE_NESTED_SKILL_ROOT_SKIP_DIRECTORIES,
      )) {
        yield* walk(child, depth + 1);
      }
    });

  yield* walk(root, 0);
  return roots;
});

function claudeAncestorSkillRoots(path: Path.Path, cwd: string): ClaudeSkillRoot[] {
  const roots: ClaudeSkillRoot[] = [];
  const startingDirectory = path.resolve(cwd);
  let current = startingDirectory;
  let depth = 0;

  while (true) {
    const relativeDirectory = posixRelativePath(path.relative(startingDirectory, current));
    const label =
      relativeDirectory.length > 0 && relativeDirectory !== "." ? relativeDirectory : undefined;
    roots.push({
      root: path.join(current, ".claude", "skills"),
      scope: "project",
      source: label ? `Claude project: ${label}` : "Claude project",
      priority: 1_000 - depth,
    });

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
    depth += 1;
  }

  return roots;
}

function uniqueClaudeSkillRoots(
  roots: ReadonlyArray<ClaudeSkillRoot>,
  path: Path.Path,
): ClaudeSkillRoot[] {
  const byPath = new Map<string, ClaudeSkillRoot>();
  for (const root of roots) {
    const resolved = path.resolve(root.root);
    const key = normalizedPathKey(resolved);
    const existing = byPath.get(key);
    if (!existing || root.priority > existing.priority) {
      byPath.set(key, { ...root, root: resolved });
    }
  }
  return [...byPath.values()].toSorted((left, right) => right.priority - left.priority);
}

/**
 * Installed plugins ship skills inside their own package. Nothing else scans there, so a plugin's
 * skills were invisible in the skills inventory even while its detail dialog counted them.
 */
export function claudePluginSkillRoots(
  path: Path.Path,
  plugins: ReadonlyArray<ProviderExtensionPlugin>,
): ClaudeSkillRoot[] {
  return plugins.flatMap((plugin) => {
    const installPath = optionalText(plugin.installPath);
    // A disabled plugin contributes nothing to a session, so its bundled skills are not available
    // and should not pad the inventory.
    if (plugin.installed !== true || plugin.enabled === false || !installPath) return [];
    return [
      {
        root: path.join(installPath, "skills"),
        scope: "user" as const,
        source: `Claude plugin: ${plugin.name}`,
        // Below project and user roots: a skill you wrote should win over a bundled one.
        priority: -1,
      },
    ];
  });
}

/** A Claude instance's environment before Claude-specific additions, as its driver builds it. */
function claudeInstanceEnvironmentFor(
  config: Pick<ClaudeSettings, "accountFolder">,
  environment: ProviderInstanceEnvironment | undefined,
): NodeJS.ProcessEnv {
  return mergeProviderInstanceEnvironment(environment ?? [], claudeInstanceBaseEnvironment(config));
}

/** The user skills root Claude auto-loads as `<name>@skills-dir` plugins. */
export function claudeUserSkillsRoot(path: Path.Path, claudeConfigDir: string): string {
  return path.join(claudeConfigDir, "skills");
}

/**
 * Every skills root Threadlines is allowed to write to or delete from: the user root plus the
 * project roots discovered around the cwd. Plugin-bundled roots are deliberately excluded — those
 * belong to the plugin that installed them.
 */
const claudeWritableSkillRoots = Effect.fn("providerExtensions.claudeWritableSkillRoots")(
  function* (
    claudeConfigDir: string,
    cwd: string,
    options?: { readonly includeProjectRoots?: boolean },
  ): Effect.fn.Return<ClaudeSkillRoot[], never, FileSystem.FileSystem | Path.Path> {
    const path = yield* Path.Path;
    const userRoot: ClaudeSkillRoot = {
      root: claudeUserSkillsRoot(path, claudeConfigDir),
      scope: "user",
      source: "Claude user",
      priority: 0,
    };
    // On machine scope (`projectCwd === undefined`), never recursively scan
    // hundreds of subdirectories under `homedir()` for unrelated project roots.
    if (options?.includeProjectRoots === false) {
      return [userRoot];
    }
    const isHomeDirectory =
      normalizedPathKey(path.resolve(cwd)) === normalizedPathKey(path.resolve(homedir()));
    const nestedProjectRoots = isHomeDirectory ? [] : yield* discoverNestedClaudeSkillRoots(cwd);
    // A project under the home directory walks its ancestors up through ~/.claude/skills, which
    // would re-file every personal skill as a project skill. The user root keeps its own identity.
    const userRootKey = normalizedPathKey(path.resolve(userRoot.root));
    const ancestorRoots = claudeAncestorSkillRoots(path, cwd).filter(
      (root) => normalizedPathKey(path.resolve(root.root)) !== userRootKey,
    );
    return uniqueClaudeSkillRoots([...nestedProjectRoots, ...ancestorRoots, userRoot], path);
  },
);

/** Reads skills from the writable roots (see `claudeWritableSkillRoots`) plus each plugin's own. */
const readClaudeSkills = Effect.fn("providerExtensions.readClaudeSkills")(function* (
  writableRoots: ReadonlyArray<ClaudeSkillRoot>,
  plugins: ReadonlyArray<ProviderExtensionPlugin>,
) {
  const path = yield* Path.Path;
  const skillRoots = uniqueClaudeSkillRoots(
    [...writableRoots, ...claudePluginSkillRoots(path, plugins)],
    path,
  );
  const discovered = yield* Effect.forEach(skillRoots, readSkillsFromRoot, {
    concurrency: 8,
  });
  return finalizeClaudeSkills(discovered.flat());
});

const CLAUDE_PTY_COLUMNS = 120;
const CLAUDE_PTY_ROWS = 30;
const ANSI_ESCAPE_PATTERN =
  /\u001B\[[0-9;?]*[A-Za-z]|\u001B\]8;[^\u0007\u001B]*(?:\u0007|\u001B\\)/g;

function stripTerminalEscapes(value: string): string {
  return value.replace(ANSI_ESCAPE_PATTERN, "");
}

export function findAuthorizationUrl(output: string): string | undefined {
  const match = stripTerminalEscapes(output).match(/https:\/\/[^\s"'<>]+/);
  return match ? optionalText(match[0]) : undefined;
}

/**
 * `claude mcp login` refuses to run when stdin is not a terminal, even though it completes the flow
 * through a localhost callback rather than through stdin. Piped stdio therefore fails before the
 * browser is ever opened, so this path borrows the terminal feature's PTY.
 */
const runClaudeCommandInPty = Effect.fn("providerExtensions.runClaudeCommandInPty")(
  function* (input: {
    readonly binaryPath: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeout: Duration.Duration;
  }): Effect.fn.Return<
    { readonly code: number; readonly output: string },
    ProviderExtensionsError,
    PtyAdapter
  > {
    const pty = yield* PtyAdapter;
    const process = yield* pty
      .spawn({
        shell: input.binaryPath,
        args: [...input.args],
        cwd: input.cwd,
        cols: CLAUDE_PTY_COLUMNS,
        rows: CLAUDE_PTY_ROWS,
        env: input.env,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderExtensionsError({
              message: `Could not start a terminal for ${input.binaryPath}: ${cause.message}`,
              cause,
            }),
        ),
      );

    let output = "";
    const exited = Effect.callback<{ readonly code: number; readonly output: string }>((resume) => {
      const offData = process.onData((chunk) => {
        output += chunk;
      });
      const offExit = process.onExit((event) => {
        resume(Effect.succeed({ code: event.exitCode, output }));
      });
      return Effect.sync(() => {
        offData();
        offExit();
      });
    });

    const result = yield* exited.pipe(Effect.timeoutOption(input.timeout));
    if (Option.isNone(result)) {
      yield* Effect.sync(() => process.kill());
      return yield* new ProviderExtensionsError({
        message: `Timed out waiting for ${input.binaryPath} ${input.args.join(" ")}.`,
      });
    }
    return { code: result.value.code, output: stripTerminalEscapes(result.value.output) };
  },
);

const runClaudeCommand = Effect.fn("providerExtensions.runClaudeCommand")(function* (input: {
  readonly binaryPath: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeout?: Duration.Duration | undefined;
}) {
  const plan = planCliSpawn(input.binaryPath, input.args, input.env);
  const result = yield* spawnAndCollect(
    input.binaryPath,
    ChildProcess.make(
      plan.command,
      [...plan.args],
      hideWindowsConsole({
        ...plan.options,
        cwd: input.cwd,
        env: input.env,
      }),
    ),
  ).pipe(Effect.timeoutOption(input.timeout ?? INVENTORY_COMMAND_TIMEOUT));
  if (Option.isNone(result)) {
    return yield* new ProviderExtensionsError({
      message: `Timed out running ${input.binaryPath} ${input.args.join(" ")}.`,
    });
  }
  return result.value;
});

function claudeCommandFailureMessage(input: {
  readonly args: ReadonlyArray<string>;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
  readonly signal?: string;
}): string {
  const detail = optionalText(input.stderr) ?? optionalText(input.stdout);
  const command = `claude ${input.args.join(" ")}`;
  if (detail) {
    return `${command} failed: ${detail}`;
  }
  return input.signal
    ? `${command} exited with signal ${input.signal}.`
    : `${command} failed with exit code ${input.code}.`;
}

function claudeMcpLoginFailureMessage(input: {
  readonly serverName: string;
  readonly args: ReadonlyArray<string>;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
  readonly signal?: string;
}): string {
  const base = claudeCommandFailureMessage(input);
  if (
    /\b(awaiting|pending) approval\b/i.test(base) ||
    /\.mcp\.json servers are awaiting approval/i.test(base)
  ) {
    return `${base}\n\nClaude has not approved one or more .mcp.json servers for this project yet. Run \`claude\` in this project, approve the MCP configuration, then retry authorization in Threadlines.`;
  }
  if (/\bNo MCP server named\b/i.test(base) && /\s/.test(input.serverName)) {
    return `${base}\n\nThreadlines tried to log in to "${input.serverName}". If Claude still cannot find it after refreshing, run \`claude mcp list\` in this project and use the exact server name reported by Claude.`;
  }
  return base;
}

const runClaudePluginAction = Effect.fn("providerExtensions.runClaudePluginAction")(function* (
  context: ClaudeProviderExtensionActionContext,
  args: ReadonlyArray<string>,
) {
  const result = yield* runClaudeCommand({
    binaryPath: context.config.binaryPath,
    args,
    cwd: context.cwd,
    env: context.environment,
    timeout: CLAUDE_PLUGIN_ACTION_TIMEOUT,
  }).pipe(Effect.mapError(toProviderExtensionsError));
  if (result.code !== 0) {
    return yield* new ProviderExtensionsError({
      message: claudeCommandFailureMessage({ args, ...result }),
    });
  }
  return result;
});

function claudePluginSelector(input: {
  readonly pluginId?: string | undefined;
  readonly pluginName?: string | undefined;
  readonly remoteMarketplaceName?: string | undefined;
}): string {
  const raw = optionalText(input.pluginId) ?? optionalText(input.pluginName) ?? "";
  if (!raw || raw.includes("@") || !input.remoteMarketplaceName) return raw;
  return `${raw}@${input.remoteMarketplaceName}`;
}

function claudePluginScopeArgs(
  scope: string | undefined,
  allowedScopes: ReadonlySet<string> = new Set(["user", "project", "local"]),
): ReadonlyArray<string> {
  const normalized = optionalText(scope)?.toLowerCase();
  return normalized && allowedScopes.has(normalized) ? ["--scope", normalized] : [];
}

function claudePluginMcpComponents(
  mcpServers: Readonly<Record<string, unknown>>,
): ProviderExtensionPluginComponent[] {
  return Object.entries(mcpServers).flatMap(([rawName, definition]) => {
    const name = requiredText(rawName);
    if (!name) return [];
    const detail =
      definition && typeof definition === "object" && !Array.isArray(definition)
        ? stringField(definition as Record<string, unknown>, "type")
        : undefined;
    return [
      {
        kind: "mcpServer",
        name,
        ...(detail ? { detail } : {}),
      } satisfies ProviderExtensionPluginComponent,
    ];
  });
}

function unsupportedProviderExtensionAction(driver: ProviderDriverKind, action: string) {
  return new ProviderExtensionsError({
    message: `${action} is not implemented for provider driver ${driver}.`,
  });
}

/**
 * `claude plugin list --json` carries no description for installed plugins, and the marketplace
 * entry it merges with is missing for some. Their manifest is already on disk, and only installed
 * plugins have an install path, so this is a couple of reads rather than one per catalog entry.
 */
const describeInstalledClaudePlugins = Effect.fn(
  "providerExtensions.describeInstalledClaudePlugins",
)(function* (plugins: ReadonlyArray<ProviderExtensionPlugin>) {
  const needingDescription = plugins.flatMap((plugin) => {
    const installPath = optionalText(plugin.installPath);
    return !optionalText(plugin.description) && installPath ? [{ id: plugin.id, installPath }] : [];
  });
  if (needingDescription.length === 0) return plugins;

  const manifests = new Map(
    yield* Effect.all(
      needingDescription.map((target) =>
        readClaudePluginManifest(target.installPath).pipe(
          Effect.map((manifest) => [target.id, manifest] as const),
        ),
      ),
      { concurrency: 4 },
    ),
  );

  return plugins.map((plugin) => {
    const description = manifests.get(plugin.id)?.description;
    return description ? { ...plugin, description } : plugin;
  });
});

function enrichClaudePluginsFromMarketplaceManifests(
  plugins: ReadonlyArray<ProviderExtensionPlugin>,
  marketplaces: ReadonlyArray<ProviderExtensionMarketplace>,
  manifests: ReadonlyMap<string, ReadonlyMap<string, ClaudeMarketplaceManifestPlugin>>,
): ProviderExtensionPlugin[] {
  const marketplacesByName = new Map(
    marketplaces.map((marketplace) => [marketplace.name, marketplace] as const),
  );

  return plugins.map((plugin) => {
    const separatorIndex = plugin.id.lastIndexOf("@");
    if (separatorIndex <= 0 || separatorIndex === plugin.id.length - 1) return plugin;
    const pluginName = plugin.id.slice(0, separatorIndex);
    const marketplaceName = plugin.id.slice(separatorIndex + 1);
    const manifest = manifests.get(marketplaceName)?.get(pluginName);
    if (!manifest) return plugin;

    const displayName = optionalText(plugin.displayName) ?? manifest.displayName;
    const description = optionalText(plugin.description) ?? manifest.description;
    const category = optionalText(plugin.category) ?? manifest.category;
    const developerName = optionalText(plugin.developerName) ?? manifest.developerName;
    const websiteUrl = optionalText(plugin.websiteUrl) ?? manifest.websiteUrl;
    const existingKeywords = (plugin.keywords ?? [])
      .map((keyword) => optionalText(keyword))
      .filter((keyword): keyword is string => keyword !== undefined);
    const keywords = existingKeywords.length > 0 ? existingKeywords : manifest.keywords;
    const githubOwner = deriveClaudePluginGitHubOwner(
      manifest.source,
      marketplacesByName.get(marketplaceName)?.source,
    );
    // These load from github.com at render time; this is a deliberate tradeoff for catalog legibility.
    const iconUrl =
      optionalText(plugin.iconUrl) ??
      (githubOwner ? `https://github.com/${githubOwner}.png?size=80` : undefined);

    return {
      ...plugin,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(category ? { category } : {}),
      ...(developerName ? { developerName } : {}),
      ...(websiteUrl ? { websiteUrl } : {}),
      ...(keywords && keywords.length > 0 ? { keywords: [...keywords] } : {}),
      ...(iconUrl ? { iconUrl } : {}),
    };
  });
}

const readClaudeInventory = Effect.fn("providerExtensions.readClaudeInventory")(function* (input: {
  readonly config: ClaudeSettings;
  readonly cwd: string;
  readonly includeProjectRoots?: boolean | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly includeMcpServers?: boolean | undefined;
  readonly includePluginCatalog?: boolean | undefined;
}) {
  const includePluginCatalog = input.includePluginCatalog ?? true;
  const claudeEnvironment = yield* makeClaudeEnvironment(input.config, input.environment);
  const path = yield* Path.Path;
  const claudeHome = claudeEnvironment.HOME ?? process.env.HOME ?? process.env.USERPROFILE ?? "";
  const resolvedClaudeHome = path.resolve(claudeHome);
  const claudeConfigDir = yield* resolveClaudeConfigDir(input.config, claudeEnvironment);
  // `claude mcp list` health-checks every configured server, which takes seconds, so it only runs
  // when asked for, the same as Codex's MCP status.
  const includeMcpServers = input.includeMcpServers ?? true;

  // The skill-root scan does not depend on the CLI, so it runs alongside it rather than after.
  const pluginListArgs = includePluginCatalog
    ? ["plugin", "list", "--available", "--json"]
    : ["plugin", "list", "--json"];
  const [pluginResult, marketplaceResult, mcpResult, writableRoots, enabledPluginLayers] =
    yield* Effect.all(
      [
        runClaudeCommand({
          binaryPath: input.config.binaryPath,
          args: pluginListArgs,
          cwd: input.cwd,
          env: claudeEnvironment,
        }).pipe(
          Effect.flatMap((result) =>
            result.code === 0
              ? Effect.succeed(result)
              : Effect.fail(
                  new ProviderExtensionsError({
                    message: claudeCommandFailureMessage({ args: pluginListArgs, ...result }),
                  }),
                ),
          ),
          Effect.map((result) => parseClaudePluginListEntries(result.stdout)),
          Effect.result,
        ),
        runClaudeCommand({
          binaryPath: input.config.binaryPath,
          args: ["plugin", "marketplace", "list", "--json"],
          cwd: input.cwd,
          env: claudeEnvironment,
        }).pipe(
          Effect.flatMap((result) =>
            result.code === 0
              ? Effect.succeed(result)
              : Effect.fail(
                  new ProviderExtensionsError({
                    message: claudeCommandFailureMessage({
                      args: ["plugin", "marketplace", "list", "--json"],
                      ...result,
                    }),
                  }),
                ),
          ),
          Effect.result,
        ),
        includeMcpServers
          ? runClaudeCommand({
              binaryPath: input.config.binaryPath,
              args: ["mcp", "list"],
              cwd: input.cwd,
              env: claudeEnvironment,
            }).pipe(Effect.result)
          : Effect.succeed(undefined),
        claudeWritableSkillRoots(claudeConfigDir, input.cwd, {
          includeProjectRoots: input.includeProjectRoots ?? true,
        }),
        readClaudeEnabledPluginLayers({
          claudeConfigDir,
          claudeHome: resolvedClaudeHome,
          cwd: input.cwd,
          includeProjectRoots: input.includeProjectRoots ?? true,
        }),
      ],
      { concurrency: "unbounded" },
    );

  const pluginEntries = Result.isSuccess(pluginResult) ? pluginResult.success : [];
  const describedPlugins = yield* describeInstalledClaudePlugins(
    pluginEntries.map((entry) => entry.plugin),
  );
  const marketplaces = Result.isSuccess(marketplaceResult)
    ? parseClaudeMarketplaceList(marketplaceResult.success.stdout, describedPlugins)
    : [];
  const marketplaceManifests = new Map(
    yield* Effect.all(
      marketplaces.flatMap((marketplace) => {
        const installLocation = optionalText(marketplace.path);
        if (!installLocation) return [];
        return [
          readClaudeMarketplaceManifest(installLocation).pipe(
            Effect.map((manifest) => [marketplace.name, manifest] as const),
          ),
        ];
      }),
      { concurrency: 4 },
    ),
  );
  const plugins = enrichClaudePluginsFromMarketplaceManifests(
    describedPlugins,
    marketplaces,
    marketplaceManifests,
  ).map((plugin) => {
    if (plugin.installed !== true) return plugin;
    const localOverride = enabledPluginLayers.localOverrides.get(plugin.id);
    if (localOverride === undefined) return plugin;
    const defaultEnabled = enabledPluginLayers.baseEnabledPlugins.get(plugin.id) ?? true;
    return {
      ...plugin,
      enabled: localOverride,
      projectOverride: true,
      defaultEnabled,
    };
  });
  // Without the store, counting plugins per marketplace would count only installed ones; each
  // manifest (already read for the icons above) knows the real size.
  const countedMarketplaces = includePluginCatalog
    ? marketplaces
    : marketplaces.map(({ pluginCount: _installedOnly, ...marketplace }) => {
        const offered = marketplaceManifests.get(marketplace.name)?.size;
        return offered ? { ...marketplace, pluginCount: offered } : marketplace;
      });
  const [skillsResult, hooks] = yield* Effect.all(
    [
      readClaudeSkills(writableRoots, plugins).pipe(Effect.result),
      readClaudeHooks({ claudeHome: resolvedClaudeHome, claudeConfigDir, cwd: input.cwd, plugins }),
    ],
    { concurrency: "unbounded" },
  );
  const messages = [resultMessage(pluginResult), resultMessage(skillsResult)].filter(
    (message): message is string => Boolean(message),
  );
  // MCP failures report through their own section, as Codex's do, so a slow or broken server does
  // not flag the whole provider as loaded with issues.
  const mcpServersMessage =
    mcpResult !== undefined && Result.isFailure(mcpResult) ? resultMessage(mcpResult) : undefined;
  const skills = Result.isSuccess(skillsResult)
    ? annotateClaudeSkillCapabilities(annotatePluginBackedSkills(skillsResult.success, plugins), {
        path,
        userSkillsRoot: claudeUserSkillsRoot(path, claudeConfigDir),
        writableRoots: writableRoots.map((root) => root.root),
        enabledPlugins: enabledPluginLayers.effectiveEnabledPlugins,
        baseEnabledPlugins: enabledPluginLayers.baseEnabledPlugins,
        localOverrides: enabledPluginLayers.localOverrides,
      })
    : [];
  return {
    status: messages.length > 0 ? "partial" : "ready",
    ...(messages.length > 0 ? { message: messages.join(" ") } : {}),
    plugins,
    marketplaces: countedMarketplaces,
    pluginCatalogStatus: includePluginCatalog
      ? Result.isSuccess(pluginResult)
        ? "ready"
        : "error"
      : "deferred",
    skills,
    mcpServers:
      mcpResult !== undefined && Result.isSuccess(mcpResult)
        ? parseClaudeMcpList(mcpResult.success.stdout, pluginEntries)
        : [],
    mcpServersStatus:
      mcpResult === undefined ? "deferred" : Result.isSuccess(mcpResult) ? "ready" : "error",
    ...(mcpServersMessage ? { mcpServersMessage } : {}),
    apps: [],
    hooks,
  } satisfies Pick<
    ProviderExtensionProviderInventory,
    | "plugins"
    | "marketplaces"
    | "pluginCatalogStatus"
    | "skills"
    | "mcpServers"
    | "mcpServersStatus"
    | "mcpServersMessage"
    | "apps"
    | "hooks"
    | "status"
    | "message"
  >;
});

function fallbackSkillsFromSnapshot(
  snapshot: ServerProvider | undefined,
): ProviderExtensionSkill[] {
  return (snapshot?.skills ?? []).map((skill) => ({
    name: skill.name,
    path: skill.path,
    displayName: skill.displayName,
    description: skill.description,
    shortDescription: skill.shortDescription,
    enabled: skill.enabled,
    scope: skill.scope,
    source: "Provider status",
  }));
}

const CODEX_CAPABILITIES = {
  plugins: true,
  mcpServers: true,
  pluginMarketplaces: true,
  apps: true,
  hooks: true,
  skillCreate: true,
} as const;

const CLAUDE_CAPABILITIES = {
  plugins: true,
  mcpServers: true,
  pluginMarketplaces: true,
  apps: false,
  hooks: true,
  skillCreate: true,
  projectOverrides: true,
} as const;

const readProviderInventory = Effect.fn("providerExtensions.readProviderInventory")(
  function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly config: ProviderInstanceConfig;
    readonly snapshot: ServerProvider | undefined;
    readonly cwd: string;
    readonly projectCwd?: string | undefined;
    readonly resolveProjectBoundary?: Effect.Effect<{
      readonly repoRoot: string | undefined;
      readonly projectBoundary: string | undefined;
    }>;
    readonly stateDir?: string | undefined;
    readonly providerThreadId?: string | undefined;
    readonly includeMcpServers?: boolean | undefined;
    readonly includeApps?: boolean | undefined;
    readonly includePluginCatalog?: boolean | undefined;
    readonly serverSettings?: ServerSettings | undefined;
  }) {
    const processEnv = mergeProviderInstanceEnvironment(input.config.environment ?? []);
    const base = {
      instanceId: input.instanceId,
      driver: input.config.driver,
      displayName: input.config.displayName ?? input.snapshot?.displayName,
    };

    if (input.config.driver === CODEX_DRIVER) {
      const decoded = yield* Effect.try({
        try: () => decodeCodexSettings(input.config.config ?? {}),
        catch: (cause) =>
          new ProviderExtensionsError({
            message: `Could not decode Codex settings for ${input.instanceId}.`,
            cause,
          }),
      });
      const enabled = input.config.enabled ?? decoded.enabled;
      if (!enabled) {
        return {
          ...base,
          status: "disabled",
          message: "Provider is disabled.",
          capabilities: CODEX_CAPABILITIES,
          plugins: [],
          marketplaces: [],
          skills: fallbackSkillsFromSnapshot(input.snapshot),
          mcpServers: [],
          apps: [],
        } satisfies ProviderExtensionProviderInventory;
      }

      const inventory = yield* readCodexAppServerInventory({
        instanceId: input.instanceId,
        config: { ...decoded, enabled },
        cwd: input.cwd,
        environment: processEnv,
        ...(input.providerThreadId !== undefined
          ? { providerThreadId: input.providerThreadId }
          : {}),
        ...(input.includeMcpServers !== undefined
          ? { includeMcpServers: input.includeMcpServers }
          : {}),
        ...(input.includeApps !== undefined ? { includeApps: input.includeApps } : {}),
        ...(input.includePluginCatalog !== undefined
          ? { includePluginCatalog: input.includePluginCatalog }
          : {}),
      });
      return {
        ...base,
        ...inventory,
        capabilities: CODEX_CAPABILITIES,
        skills:
          inventory.skills.length > 0
            ? inventory.skills
            : fallbackSkillsFromSnapshot(input.snapshot),
      } satisfies ProviderExtensionProviderInventory;
    }

    if (input.config.driver === CLAUDE_DRIVER) {
      const decoded = yield* Effect.try({
        try: () => decodeClaudeSettings(input.config.config ?? {}),
        catch: (cause) =>
          new ProviderExtensionsError({
            message: `Could not decode Claude settings for ${input.instanceId}.`,
            cause,
          }),
      });
      const enabled = input.config.enabled ?? decoded.enabled;
      if (!enabled) {
        return {
          ...base,
          status: "disabled",
          message: "Provider is disabled.",
          capabilities: CLAUDE_CAPABILITIES,
          plugins: [],
          marketplaces: [],
          skills: [],
          mcpServers: [],
          apps: [],
        } satisfies ProviderExtensionProviderInventory;
      }
      const inventory = yield* readClaudeInventory({
        config: { ...decoded, enabled },
        cwd: input.cwd,
        includeProjectRoots: input.projectCwd !== undefined,
        environment: processEnv,
        ...(input.includeMcpServers !== undefined
          ? { includeMcpServers: input.includeMcpServers }
          : {}),
        ...(input.includePluginCatalog !== undefined
          ? { includePluginCatalog: input.includePluginCatalog }
          : {}),
      });
      return {
        ...base,
        ...inventory,
        capabilities: CLAUDE_CAPABILITIES,
      } satisfies ProviderExtensionProviderInventory;
    }

    const resolvedProject = input.resolveProjectBoundary
      ? yield* input.resolveProjectBoundary
      : undefined;
    return yield* readOtherProviderInventory({
      instanceId: input.instanceId,
      config: input.config,
      snapshot: input.snapshot,
      processEnv,
      ...(input.projectCwd !== undefined ? { projectCwd: input.projectCwd } : {}),
      ...(resolvedProject?.repoRoot !== undefined ? { repoRoot: resolvedProject.repoRoot } : {}),
      ...(resolvedProject?.projectBoundary !== undefined
        ? { projectBoundary: resolvedProject.projectBoundary }
        : {}),
      ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
      ...(input.includePluginCatalog !== undefined
        ? { includePluginCatalog: input.includePluginCatalog }
        : {}),
      ...(input.serverSettings !== undefined ? { serverSettings: input.serverSettings } : {}),
    });
  },
);

const resolveAntigravityActionContext = Effect.fn(
  "providerExtensions.resolveAntigravityActionContext",
)(function* (input: {
  readonly cwd?: string | undefined;
  readonly providerInstanceId: ProviderInstanceId;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  {
    readonly profileDir: string;
    readonly tempRoot: string;
    readonly stateDir: string;
    readonly binaryPath?: string | undefined;
    readonly env: NodeJS.ProcessEnv;
    readonly userHome: string;
    readonly projectCwd?: string | undefined;
    readonly projectBoundary?: string | undefined;
  },
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver !== ANTIGRAVITY_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Antigravity action");
  }
  if (!resolveOtherProviderEnabled(providerConfig, undefined)) {
    return yield* new ProviderExtensionsError({ message: "Provider is disabled." });
  }
  if (!input.stateDir) {
    return yield* new ProviderExtensionsError({
      message: "Antigravity profile state directory is unavailable.",
    });
  }
  const decoded = yield* Effect.try({
    try: () => decodeAntigravitySettings(providerConfig.config ?? {}),
    catch: (cause) =>
      new ProviderExtensionsError({
        message: `Could not decode Antigravity settings for ${input.providerInstanceId}.`,
        cause,
      }),
  });
  const paths = antigravityInstancePaths(input.stateDir, String(input.providerInstanceId));
  const projectCwd = optionalText(input.cwd);
  let projectBoundary: string | undefined;
  if (projectCwd) {
    const fileSystem = yield* FileSystem.FileSystem;
    const repoRoot = yield* findRepositoryRoot(projectCwd);
    projectBoundary = yield* fileSystem
      .realPath(repoRoot)
      .pipe(Effect.catch(() => Effect.succeed(repoRoot)));
  }
  const env = mergeProviderInstanceEnvironment(providerConfig.environment ?? []);
  return {
    profileDir: paths.profileDir,
    tempRoot: paths.tempRoot,
    stateDir: input.stateDir,
    ...(optionalText(decoded.binaryPath) ? { binaryPath: optionalText(decoded.binaryPath) } : {}),
    env,
    userHome: antigravityUserHome(process.platform, env, homedir()),
    ...(projectCwd ? { projectCwd } : {}),
    ...(projectBoundary ? { projectBoundary } : {}),
  };
});

const MCP_REMOTE_BROWSER_OUTCOME_WAIT_MS = 5_000;

export const startProviderExtensionMcpOAuth = Effect.fn(
  "providerExtensions.startProviderExtensionMcpOAuth",
)(function* (input: {
  readonly request: ProviderExtensionMcpOAuthStartInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
  readonly onCompleted?: () => Effect.Effect<void>;
}): Effect.fn.Return<
  ProviderExtensionMcpOAuthStartResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | PtyAdapter
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === ANTIGRAVITY_DRIVER) {
    const path = yield* Path.Path;
    const context = yield* resolveAntigravityActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
      stateDir: input.stateDir,
    });
    const sanitizedEnv = stripAntigravityAmbientEnv(context.env);
    const target = yield* Effect.tryPromise({
      try: () =>
        resolveAntigravityMcpOAuthTarget({
          profileDir: context.profileDir,
          serverName: input.request.serverName,
          runtimeEnv: sanitizedEnv,
        }),
      catch: toProviderExtensionsError,
    });
    const timeoutSecs = boundedOAuthTimeoutSeconds(input.request.timeoutSecs);
    const operationId = randomUUID();
    const expiresAt = yield* isoStringAfterSeconds(timeoutSecs);
    const resolvedProfileDir = path.resolve(context.profileDir);
    const serverRunKey = `${resolvedProfileDir}\0${input.request.serverName.trim().toLowerCase()}`;
    const hashRunKey = `${resolvedProfileDir}\0${target.urlHash}`;

    // Cancel any earlier OAuth attempt for this server or token hash synchronously before
    // registering the new run so concurrent starts never fight over the callback port or backup.
    const previousByHash = activeAntigravityOAuthRunsByHash.get(hashRunKey);
    const previousByServer = activeAntigravityOAuthRunsByServer.get(serverRunKey);
    const inheritedFromActiveRun =
      previousByHash !== undefined &&
      previousByHash.backup.urlHash === target.urlHash &&
      previousByHash.backupCaptured;
    const cancelWaits: Array<Promise<void>> = [];
    if (previousByServer && previousByServer !== previousByHash) {
      cancelWaits.push(previousByServer.cancel());
    }
    if (previousByHash) {
      cancelWaits.push(previousByHash.cancel());
    }

    let combinedOutput = "";
    let detectedUrl: string | undefined;
    let browserLaunchOutcome: McpRemoteBrowserLaunchOutcome | undefined;
    let clientAuthorizationUrl: string | undefined;
    let urlWaitResolved = false;
    let urlWaitResolve: ((url: string | undefined) => void) | null = null;
    let browserOutcomeTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    let finalizationPromise: Promise<void> | null = null;
    let cancelPromise: Promise<void> | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let childProcess: ReturnType<typeof spawnNodeProcess> | null = null;
    let credentialBackup: AntigravityMcpRemoteCredentialBackup = inheritedFromActiveRun
      ? previousByHash.backup
      : { urlHash: target.urlHash, files: [] };

    const clearBrowserOutcomeTimer = () => {
      if (browserOutcomeTimer !== null) {
        clearTimeout(browserOutcomeTimer);
        browserOutcomeTimer = null;
      }
    };

    const resolveUrlWait = (url: string | undefined) => {
      if (urlWaitResolved) return;
      urlWaitResolved = true;
      clientAuthorizationUrl = url;
      clearBrowserOutcomeTimer();
      urlWaitResolve?.(url);
      urlWaitResolve = null;
    };

    const finishChild = (): Promise<void> => {
      clearBrowserOutcomeTimer();
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (!childProcess) return Promise.resolve();
      const currentChild = childProcess;
      childProcess = null;
      try {
        currentChild.stdin?.end();
      } catch {
        // Ignore pipe shutdown errors.
      }
      return terminateAntigravityChildProcessGroup(currentChild);
    };

    const clearActiveRun = () => {
      if (activeAntigravityOAuthRunsByHash.get(hashRunKey) === activeRun) {
        activeAntigravityOAuthRunsByHash.delete(hashRunKey);
      }
      if (activeAntigravityOAuthRunsByServer.get(serverRunKey) === activeRun) {
        activeAntigravityOAuthRunsByServer.delete(serverRunKey);
      }
    };

    const notifyCompleted = () => {
      if (input.onCompleted) {
        void Effect.runPromise(input.onCompleted().pipe(Effect.ignore));
      }
    };

    const restoreBackupIfNeeded = async () => {
      if (credentialBackup.files.length === 0) return;
      await restoreAntigravityMcpRemoteCredentials(context.profileDir, credentialBackup).catch(
        () => undefined,
      );
    };

    const cancelRun = (): Promise<void> => {
      if (cancelPromise) return cancelPromise;
      if (settled) {
        resolveUrlWait(undefined);
        clearActiveRun();
        cancelPromise = finalizationPromise ?? Promise.resolve();
        return cancelPromise;
      }
      settled = true;
      resolveUrlWait(undefined);
      clearActiveRun();
      const stopPromise = finishChild();
      recordProviderExtensionOperation({
        operationId,
        kind: "mcp-oauth",
        status: "failed",
        message: `${input.request.serverName} sign-in was superseded by a newer attempt.`,
        completedAt: new Date().toISOString(),
      });
      cancelPromise = finalizationPromise
        ? Promise.all([stopPromise, finalizationPromise])
            .then(() => undefined)
            .catch(() => undefined)
        : stopPromise;
      return cancelPromise;
    };

    const activeRun: ActiveAntigravityOAuthRun = {
      cancel: cancelRun,
      backup: credentialBackup,
      backupCaptured: inheritedFromActiveRun,
    };
    activeAntigravityOAuthRunsByHash.set(hashRunKey, activeRun);
    activeAntigravityOAuthRunsByServer.set(serverRunKey, activeRun);

    const failBeforeSpawn = (error: ProviderExtensionsError) =>
      Effect.gen(function* () {
        if (!settled) {
          settled = true;
          finalizationPromise = restoreBackupIfNeeded().finally(() => {
            clearActiveRun();
          });
          yield* Effect.promise(() => finalizationPromise!);
        }
        return yield* Effect.fail(error);
      });

    // Wait for any superseded `mcp-remote` process to exit before touching the token dir so it
    // cannot write stray lock/client files across our clear and spawn.
    if (cancelWaits.length > 0) {
      yield* Effect.promise(() => Promise.all(cancelWaits).catch(() => undefined));
      if (settled) {
        return {
          operationId,
          serverName: input.request.serverName,
          terminalCommand: target.terminalCommand,
          expiresAt,
        } satisfies ProviderExtensionMcpOAuthStartResult;
      }
    }

    // Only snapshot disk credentials when no active run for this hash was superseded; an active
    // run already cleared the original tokens and may have left partial lock/client_info files.
    if (!inheritedFromActiveRun) {
      const currentSnapshot = yield* Effect.tryPromise({
        try: () => snapshotAntigravityMcpRemoteCredentials(context.profileDir, target.urlHash),
        catch: toProviderExtensionsError,
      }).pipe(Effect.catch(failBeforeSpawn));
      if (settled) {
        return {
          operationId,
          serverName: input.request.serverName,
          terminalCommand: target.terminalCommand,
          expiresAt,
        } satisfies ProviderExtensionMcpOAuthStartResult;
      }
      if (currentSnapshot.files.length > 0) {
        credentialBackup = currentSnapshot;
        activeRun.backup = currentSnapshot;
      }
      activeRun.backupCaptured = true;
    }

    yield* Effect.tryPromise({
      try: () => clearAntigravityMcpRemoteCredentials(context.profileDir, target.urlHash),
      catch: toProviderExtensionsError,
    }).pipe(Effect.catch(failBeforeSpawn));
    if (settled) {
      return {
        operationId,
        serverName: input.request.serverName,
        terminalCommand: target.terminalCommand,
        expiresAt,
      } satisfies ProviderExtensionMcpOAuthStartResult;
    }

    recordProviderExtensionOperation({
      operationId,
      kind: "mcp-oauth",
      status: "running",
      message: `Starting ${input.request.serverName} OAuth sign-in via mcp-remote.`,
    });

    const spawnEnv = { ...sanitizedEnv, ...target.env };
    const spawnPlan = planCliSpawn(target.command, [...target.args], spawnEnv);
    const child = yield* Effect.try({
      try: () =>
        spawnNodeProcess(spawnPlan.command, [...spawnPlan.args], {
          cwd: context.projectCwd ?? machineScopeCwd(),
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          ...spawnPlan.options,
          windowsHide: true,
        }),
      catch: toProviderExtensionsError,
    }).pipe(Effect.catch(failBeforeSpawn));
    childProcess = child;

    const onOutput = (chunk: Buffer) => {
      combinedOutput += chunk.toString("utf8");
      if (combinedOutput.length > 32_000) {
        combinedOutput = combinedOutput.slice(-32_000);
      }
      if (!detectedUrl) {
        const extracted = extractMcpRemoteAuthorizationUrl(combinedOutput);
        if (extracted) {
          detectedUrl = extracted;
        }
      }
      const outcome = detectMcpRemoteBrowserLaunchOutcome(combinedOutput);
      if (outcome && outcome !== browserLaunchOutcome) {
        if (outcome === "opened") {
          browserLaunchOutcome = "opened";
          if (!settled && !finalizationPromise) {
            recordProviderExtensionOperation({
              operationId,
              kind: "mcp-oauth",
              status: "running",
              message: `Browser opened for ${input.request.serverName} sign-in. Waiting for OAuth completion.`,
            });
          }
          resolveUrlWait(undefined);
          return;
        }
        if (outcome === "failed" && detectedUrl) {
          browserLaunchOutcome = "failed";
          if (!settled && !finalizationPromise) {
            recordProviderExtensionOperation({
              operationId,
              kind: "mcp-oauth",
              status: "running",
              authorizationUrl: detectedUrl,
              message: `Waiting for ${input.request.serverName} OAuth completion.`,
            });
          }
          resolveUrlWait(detectedUrl);
          return;
        }
      }
      if (
        detectedUrl &&
        !browserLaunchOutcome &&
        browserOutcomeTimer === null &&
        !urlWaitResolved &&
        !settled &&
        !finalizationPromise
      ) {
        // `mcp-remote` prints the authorize URL immediately before launching the browser itself.
        // Wait briefly for its launch result so we only open externally when it could not.
        browserOutcomeTimer = setTimeout(() => {
          browserOutcomeTimer = null;
          if (settled || finalizationPromise || browserLaunchOutcome || !detectedUrl) return;
          recordProviderExtensionOperation({
            operationId,
            kind: "mcp-oauth",
            status: "running",
            authorizationUrl: detectedUrl,
            message: `Waiting for ${input.request.serverName} OAuth completion.`,
          });
          resolveUrlWait(detectedUrl);
        }, MCP_REMOTE_BROWSER_OUTCOME_WAIT_MS);
        browserOutcomeTimer.unref?.();
      }
    };

    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);

    child.on("error", (error) => {
      if (settled || finalizationPromise) return;
      settled = true;
      clearBrowserOutcomeTimer();
      const stopPromise = finishChild();
      finalizationPromise = stopPromise
        .catch(() => undefined)
        .then(() => restoreBackupIfNeeded())
        .catch(() => undefined)
        .finally(() => {
          clearActiveRun();
          recordProviderExtensionOperation({
            operationId,
            kind: "mcp-oauth",
            status: "failed",
            message: `${input.request.serverName} sign-in failed to start.`,
            error: toErrorMessage(error),
            completedAt: new Date().toISOString(),
          });
          resolveUrlWait(undefined);
        });
    });

    child.on("close", (code) => {
      if (settled || finalizationPromise) return;
      clearBrowserOutcomeTimer();
      finalizationPromise = hasAntigravityMcpRemoteTokens(context.profileDir, target.urlHash)
        .catch(() => false)
        .then(async (hasTokens) => {
          if (settled) return;
          settled = true;
          const stopPromise = finishChild();
          if (hasTokens) {
            activeRun.backupCaptured = false;
            await stopPromise;
            recordProviderExtensionOperation({
              operationId,
              kind: "mcp-oauth",
              status: "completed",
              message: `${input.request.serverName} OAuth completed.`,
              completedAt: new Date().toISOString(),
            });
            notifyCompleted();
          } else {
            await stopPromise;
            await restoreBackupIfNeeded();
            recordProviderExtensionOperation({
              operationId,
              kind: "mcp-oauth",
              status: "failed",
              message: `${input.request.serverName} sign-in did not complete.`,
              error:
                sanitizeErrorMessage(combinedOutput) ||
                `mcp-remote exited with code ${code ?? "unknown"}.`,
              completedAt: new Date().toISOString(),
            });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          clearActiveRun();
          resolveUrlWait(undefined);
        });
    });

    // Wait briefly so we know whether `mcp-remote` already opened the browser itself or
    // needs the client to open the authorization URL externally.
    const authorizationUrl = yield* Effect.promise(
      () =>
        new Promise<string | undefined>((resolvePromise) => {
          if (urlWaitResolved) {
            resolvePromise(clientAuthorizationUrl);
            return;
          }
          urlWaitResolve = resolvePromise;
          const timer = setTimeout(() => {
            const resolve = urlWaitResolve;
            urlWaitResolve = null;
            resolve?.(undefined);
          }, 8_000);
          timer.unref?.();
        }),
    );

    if (finalizationPromise) {
      yield* Effect.promise(() => finalizationPromise!.catch(() => undefined));
    }

    const deadlineMs = Date.now() + timeoutSecs * 1_000;
    const poll = () => {
      if (settled || finalizationPromise) return;
      void hasAntigravityMcpRemoteTokens(context.profileDir, target.urlHash)
        .catch(() => false)
        .then(async (hasTokens) => {
          if (settled || finalizationPromise) return;
          if (hasTokens) {
            settled = true;
            activeRun.backupCaptured = false;
            const stopPromise = finishChild();
            finalizationPromise = stopPromise
              .catch(() => undefined)
              .finally(() => {
                clearActiveRun();
                recordProviderExtensionOperation({
                  operationId,
                  kind: "mcp-oauth",
                  status: "completed",
                  message: `${input.request.serverName} OAuth completed.`,
                  completedAt: new Date().toISOString(),
                });
                notifyCompleted();
              });
            return;
          }
          if (Date.now() >= deadlineMs) {
            settled = true;
            const stopPromise = finishChild();
            finalizationPromise = stopPromise
              .catch(() => undefined)
              .then(() => restoreBackupIfNeeded())
              .catch(() => undefined)
              .finally(() => {
                clearActiveRun();
                recordProviderExtensionOperation({
                  operationId,
                  kind: "mcp-oauth",
                  status: "expired",
                  message: `${input.request.serverName} OAuth timed out.`,
                  completedAt: new Date().toISOString(),
                });
              });
            return;
          }
          pollTimer = setTimeout(poll, 1_500);
          pollTimer.unref?.();
        });
    };
    if (!settled && !finalizationPromise) {
      pollTimer = setTimeout(poll, 1_000);
      pollTimer.unref?.();
    }

    return {
      operationId,
      serverName: input.request.serverName,
      ...(!settled && authorizationUrl ? { authorizationUrl } : {}),
      terminalCommand: target.terminalCommand,
      expiresAt,
    } satisfies ProviderExtensionMcpOAuthStartResult;
  }
  if (providerConfig.driver === CLAUDE_DRIVER) {
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    const timeoutSecs = boundedOAuthTimeoutSeconds(input.request.timeoutSecs);
    const operationId = randomUUID();
    const expiresAt = yield* isoStringAfterSeconds(timeoutSecs);
    const args = ["mcp", "login", claudeShellArg(input.request.serverName)];
    const terminalCommand = claudeMcpLoginCommand(input.request.serverName);

    recordProviderExtensionOperation({
      operationId,
      kind: "mcp-oauth",
      status: "running",
      message: `Opening ${input.request.serverName} login with Claude.`,
    });

    // Stale OAuth client registrations make the authorize page fail ("Unrecognized client_id")
    // and `claude mcp login` reuses them as-is. A server that still needs authentication has no
    // working credentials to lose, so clear them first and let the login register a fresh client.
    const clearStaleCredentials = runClaudeCommand({
      binaryPath: context.config.binaryPath,
      args: ["mcp", "logout", claudeShellArg(input.request.serverName)],
      cwd: context.cwd,
      env: context.environment,
    }).pipe(Effect.ignore);

    yield* clearStaleCredentials.pipe(
      Effect.andThen(
        runClaudeCommandInPty({
          binaryPath: context.config.binaryPath,
          args,
          cwd: context.cwd,
          env: context.environment,
          timeout: Duration.seconds(timeoutSecs),
        }),
      ),
      Effect.tap((result) =>
        Effect.gen(function* () {
          const completedAt = yield* nowIsoString;
          if (result.code === 0) {
            const verification = yield* waitForClaudeMcpLoginStatus({
              context,
              serverName: input.request.serverName,
              operationId,
              timeoutSecs,
            });
            if (verification.authenticated) {
              recordProviderExtensionOperation({
                operationId,
                kind: "mcp-oauth",
                status: "completed",
                message: verification.message,
                completedAt,
              });
              if (input.onCompleted) {
                yield* input.onCompleted().pipe(Effect.ignore);
              }
            } else {
              recordProviderExtensionOperation({
                operationId,
                kind: "mcp-oauth",
                status: "failed",
                message: `${input.request.serverName} login was not completed.`,
                error: verification.message,
                completedAt,
              });
            }
            return;
          }

          recordProviderExtensionOperation({
            operationId,
            kind: "mcp-oauth",
            status: "failed",
            message: `${input.request.serverName} login failed.`,
            error: claudeMcpLoginFailureMessage({
              serverName: input.request.serverName,
              args,
              code: result.code,
              stdout: result.output,
              stderr: "",
            }),
            completedAt,
          });
        }),
      ),
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const message = toErrorMessage(cause);
          const completedAt = yield* nowIsoString;
          recordProviderExtensionOperation({
            operationId,
            kind: "mcp-oauth",
            status: message.toLowerCase().includes("timed out") ? "expired" : "failed",
            message: `${input.request.serverName} login failed.`,
            error: message,
            completedAt,
          });
        }),
      ),
      Effect.forkDetach,
    );

    return {
      operationId,
      serverName: input.request.serverName,
      terminalCommand,
      expiresAt,
    } satisfies ProviderExtensionMcpOAuthStartResult;
  }

  if (providerConfig.driver !== CODEX_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "MCP OAuth");
  }

  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const timeoutSecs = boundedOAuthTimeoutSeconds(input.request.timeoutSecs);
  const operationId = randomUUID();
  const expiresAt = yield* isoStringAfterSeconds(timeoutSecs);
  const scopes = input.request.scopes ?? [];
  const scope = yield* Scope.make("sequential");

  const startResult = yield* Effect.gen(function* () {
    const clientContext = yield* Layer.buildWithScope(
      CodexClient.layerCommand({
        ...codexAppServerCommandOptions(context.config.binaryPath, context.environment),
        cwd: context.cwd,
        env: context.environment,
        bufferNotifications: false,
        bufferRequests: false,
      }),
      scope,
    );
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(clientContext),
    );

    yield* client.handleServerNotification("mcpServer/oauthLogin/completed", (payload) => {
      if (payload.name !== input.request.serverName) return Effect.void;
      return Effect.gen(function* () {
        const completedAt = yield* nowIsoString;
        recordProviderExtensionOperation({
          operationId,
          kind: "mcp-oauth",
          status: payload.success ? "completed" : "failed",
          message: payload.success
            ? `${input.request.serverName} OAuth completed.`
            : `${input.request.serverName} OAuth failed.`,
          ...(payload.error ? { error: payload.error } : {}),
          completedAt,
        });
        if (payload.success && input.onCompleted) {
          yield* input.onCompleted().pipe(Effect.ignore);
        }
        yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
      });
    });

    yield* client
      .request("initialize", buildCodexInitializeParams())
      .pipe(Effect.mapError(toProviderExtensionsError));
    yield* client.notify("initialized", undefined).pipe(Effect.mapError(toProviderExtensionsError));

    const response = yield* mapCodexRequestError(
      client.request("mcpServer/oauth/login", {
        name: input.request.serverName,
        ...(scopes.length > 0 ? { scopes } : {}),
        timeoutSecs,
      }),
    );

    recordProviderExtensionOperation({
      operationId,
      kind: "mcp-oauth",
      status: "running",
      message: `Waiting for ${input.request.serverName} OAuth completion.`,
    });

    yield* Effect.sleep(Duration.seconds(timeoutSecs + 15)).pipe(
      Effect.tap(() =>
        Effect.gen(function* () {
          const current = providerExtensionOperations.get(operationId);
          if (current?.status === "running") {
            const completedAt = yield* nowIsoString;
            recordProviderExtensionOperation({
              operationId,
              kind: "mcp-oauth",
              status: "expired",
              message: `${input.request.serverName} OAuth timed out.`,
              completedAt,
            });
          }
        }),
      ),
      Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.ignore)),
      Effect.forkDetach,
    );

    return {
      operationId,
      serverName: input.request.serverName,
      authorizationUrl: response.authorizationUrl,
      terminalCommand: codexMcpLoginCommandForDisplay({
        binaryPath: context.config.binaryPath,
        codexHomePath: context.environment.CODEX_HOME,
        serverName: input.request.serverName,
        scopes,
      }),
      expiresAt,
    } satisfies ProviderExtensionMcpOAuthStartResult;
  }).pipe(
    Effect.catch((cause) =>
      Scope.close(scope, Exit.void).pipe(
        Effect.andThen(Effect.fail(toProviderExtensionsError(cause))),
      ),
    ),
  );

  return startResult;
});

export const getProviderExtensionOperationStatus = Effect.fn(
  "providerExtensions.getProviderExtensionOperationStatus",
)(function* (
  input: ProviderExtensionOperationStatusInput,
): Effect.fn.Return<ProviderExtensionOperationStatusResult, ProviderExtensionsError> {
  const status = providerExtensionOperations.get(input.operationId);
  if (!status) {
    return yield* new ProviderExtensionsError({
      message: "Extension operation was not found.",
    });
  }
  return status;
});

export const reloadProviderExtensionMcpServers = Effect.fn(
  "providerExtensions.reloadProviderExtensionMcpServers",
)(function* (input: {
  readonly request: ProviderExtensionMcpReloadInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionMcpReloadResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(client.request("config/mcpServer/reload", undefined)),
  );
  return { reloaded: true };
});

export const saveProviderExtensionMcpServer = Effect.fn(
  "providerExtensions.saveProviderExtensionMcpServer",
)(function* (input: {
  readonly request: ProviderExtensionMcpServerSaveInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionMcpServerSaveResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver !== ANTIGRAVITY_DRIVER) {
    return yield* unsupportedProviderExtensionAction(
      providerConfig.driver,
      "MCP server management",
    );
  }
  const context = yield* resolveAntigravityActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
    stateDir: input.stateDir,
  });
  return yield* Effect.tryPromise({
    try: () =>
      saveAntigravityMcpServer({
        profileDir: context.profileDir,
        request: input.request,
      }),
    catch: toProviderExtensionsError,
  });
});

export const removeProviderExtensionMcpServer = Effect.fn(
  "providerExtensions.removeProviderExtensionMcpServer",
)(function* (input: {
  readonly request: ProviderExtensionMcpServerRemoveInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionMcpServerRemoveResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver !== ANTIGRAVITY_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "MCP server removal");
  }
  const context = yield* resolveAntigravityActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
    stateDir: input.stateDir,
  });
  return yield* Effect.tryPromise({
    try: () =>
      removeAntigravityMcpServer({
        profileDir: context.profileDir,
        serverName: input.request.serverName,
      }),
    catch: toProviderExtensionsError,
  });
});

export const setProviderExtensionMcpServerEnabled = Effect.fn(
  "providerExtensions.setProviderExtensionMcpServerEnabled",
)(function* (input: {
  readonly request: ProviderExtensionMcpServerToggleInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionMcpServerToggleResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver !== ANTIGRAVITY_DRIVER) {
    return yield* unsupportedProviderExtensionAction(
      providerConfig.driver,
      "MCP server enablement",
    );
  }
  const context = yield* resolveAntigravityActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
    stateDir: input.stateDir,
  });
  return yield* Effect.tryPromise({
    try: () =>
      setAntigravityMcpServerEnabled({
        profileDir: context.profileDir,
        serverName: input.request.serverName,
        enabled: input.request.enabled,
        ...(context.projectCwd ? { projectCwd: context.projectCwd } : {}),
        ...(input.request.overrideMode ? { overrideMode: input.request.overrideMode } : {}),
      }),
    catch: toProviderExtensionsError,
  });
});

export const setProviderExtensionMcpToolPolicy = Effect.fn(
  "providerExtensions.setProviderExtensionMcpToolPolicy",
)(function* (input: {
  readonly request: ProviderExtensionMcpToolPolicyInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionMcpToolPolicyResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver !== ANTIGRAVITY_DRIVER) {
    return yield* unsupportedProviderExtensionAction(
      providerConfig.driver,
      "MCP tool policy updates",
    );
  }
  const context = yield* resolveAntigravityActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
    stateDir: input.stateDir,
  });
  return yield* Effect.tryPromise({
    try: () =>
      setAntigravityMcpToolPolicy({
        profileDir: context.profileDir,
        serverName: input.request.serverName,
        toolName: input.request.toolName,
        ...(input.request.enabled !== undefined ? { enabled: input.request.enabled } : {}),
        ...(input.request.eager !== undefined ? { eager: input.request.eager } : {}),
      }),
    catch: toProviderExtensionsError,
  });
});

export const setProviderExtensionMcpServerPreload = Effect.fn(
  "providerExtensions.setProviderExtensionMcpServerPreload",
)(function* (input: {
  readonly request: ProviderExtensionMcpServerPreloadInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionMcpServerPreloadResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver !== ANTIGRAVITY_DRIVER) {
    return yield* unsupportedProviderExtensionAction(
      providerConfig.driver,
      "MCP Turn-1 preloading",
    );
  }
  const context = yield* resolveAntigravityActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
    stateDir: input.stateDir,
  });
  return yield* Effect.tryPromise({
    try: () =>
      setAntigravityMcpServerPreload({
        profileDir: context.profileDir,
        serverName: input.request.serverName,
        loadBeforeFirstTurn: input.request.loadBeforeFirstTurn,
      }),
    catch: toProviderExtensionsError,
  });
});

/**
 * Which skills roots a provider lets Threadlines write to and delete from, and where a newly
 * created skill goes. Resolved from settings alone — no provider process is started, because
 * create and delete are plain filesystem work on both drivers.
 */
interface ProviderSkillRoots {
  readonly driver: string;
  /** Where `createProviderExtensionSkill` scaffolds. User scope only in v1. */
  readonly userSkillsRoot: string;
  /** User-configured roots a skill may be deleted from (may intentionally be symlinked). */
  readonly userWritableRoots: ReadonlyArray<string>;
  /** Project-scoped roots a skill may be deleted from (confined to `projectBoundary` when set). */
  readonly projectWritableRoots: ReadonlyArray<string>;
  /** Canonical boundary confining `projectWritableRoots`. */
  readonly projectBoundary?: string | undefined;
}

const resolveProviderSkillRoots = Effect.fn("providerExtensions.resolveProviderSkillRoots")(
  function* (input: {
    readonly cwd?: string | undefined;
    readonly stateDir?: string | undefined;
    readonly providerInstanceId: ProviderInstanceId;
    readonly settings: ServerSettings;
  }): Effect.fn.Return<
    ProviderSkillRoots,
    ProviderExtensionsError,
    FileSystem.FileSystem | Path.Path
  > {
    const path = yield* Path.Path;
    const projectCwd = optionalText(input.cwd);
    const cwd = projectCwd ?? machineScopeCwd();
    const providerConfig = yield* resolveProviderActionConfig(input);

    if (providerConfig.driver === CLAUDE_DRIVER) {
      const decoded = yield* Effect.try({
        try: () => decodeClaudeSettings(providerConfig.config ?? {}),
        catch: (cause) =>
          new ProviderExtensionsError({
            message: `Could not decode Claude settings for ${input.providerInstanceId}.`,
            cause,
          }),
      });
      if (!(providerConfig.enabled ?? decoded.enabled)) {
        return yield* new ProviderExtensionsError({ message: "Provider is disabled." });
      }
      const claudeConfigDir = yield* resolveClaudeConfigDir(
        decoded,
        claudeInstanceEnvironmentFor(decoded, providerConfig.environment),
      );
      const roots = yield* claudeWritableSkillRoots(claudeConfigDir, cwd, {
        includeProjectRoots: projectCwd !== undefined,
      });
      return {
        driver: providerConfig.driver,
        userSkillsRoot: claudeUserSkillsRoot(path, claudeConfigDir),
        userWritableRoots: roots.filter((root) => root.scope === "user").map((root) => root.root),
        projectWritableRoots: roots
          .filter((root) => root.scope === "project")
          .map((root) => root.root),
      };
    }

    if (providerConfig.driver === CODEX_DRIVER) {
      const decoded = yield* Effect.try({
        try: () => decodeCodexSettings(providerConfig.config ?? {}),
        catch: (cause) =>
          new ProviderExtensionsError({
            message: `Could not decode Codex settings for ${input.providerInstanceId}.`,
            cause,
          }),
      });
      if (!(providerConfig.enabled ?? decoded.enabled)) {
        return yield* new ProviderExtensionsError({ message: "Provider is disabled." });
      }
      const layout = yield* resolveCodexHomeLayout(decoded);
      const roots = codexUserSkillsRoots(path, layout);
      return {
        driver: providerConfig.driver,
        userSkillsRoot: roots[0]!,
        userWritableRoots: roots,
        projectWritableRoots: [],
      };
    }

    if (!resolveOtherProviderEnabled(providerConfig, undefined)) {
      return yield* new ProviderExtensionsError({ message: "Provider is disabled." });
    }
    const processEnv = mergeProviderInstanceEnvironment(providerConfig.environment ?? []);
    const otherRoots = yield* resolveOtherProviderSkillRoots({
      instanceId: input.providerInstanceId,
      config: providerConfig,
      processEnv,
      projectCwd,
      stateDir: input.stateDir,
    });
    if (otherRoots) return otherRoots;

    return yield* new ProviderExtensionsError({
      message: `Managing skills is not supported for ${providerConfig.displayName ?? String(providerConfig.driver)}.`,
    });
  },
);

function skillMarkdownTemplate(input: {
  readonly name: string;
  readonly description: string;
}): string {
  // JSON quoting doubles as a valid YAML double-quoted scalar, so a description with a colon or a
  // quote in it cannot break the front matter.
  return `---
name: ${input.name}
description: ${JSON.stringify(input.description)}
---

# ${input.name}

${input.description}

Replace this with the steps the agent should follow.
`;
}

export const createProviderExtensionSkill = Effect.fn(
  "providerExtensions.createProviderExtensionSkill",
)(function* (input: {
  readonly request: ProviderExtensionSkillCreateInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionSkillCreateResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = input.request.name;
  // The schema already enforces this, but the check is cheap and keeps a malformed name from ever
  // reaching a path join.
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
    return yield* new ProviderExtensionsError({
      message:
        "Skill names use lower-case letters, digits, and single hyphens, up to 64 characters.",
    });
  }

  const roots = yield* resolveProviderSkillRoots({
    cwd: input.request.cwd,
    stateDir: input.stateDir,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const directory = path.join(roots.userSkillsRoot, name);
  const exists = yield* fileSystem
    .exists(directory)
    .pipe(Effect.catch(() => Effect.succeed(false)));
  if (exists) {
    return yield* new ProviderExtensionsError({
      message: `A skill named ${name} already exists at ${directory}.`,
    });
  }

  const skillPath = path.join(directory, "SKILL.md");
  const description =
    optionalText(input.request.description) ?? `Describe when ${name} should be used.`;
  yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.andThen(
      fileSystem.writeFileString(skillPath, skillMarkdownTemplate({ name, description })),
    ),
    Effect.mapError(
      (cause) =>
        new ProviderExtensionsError({
          message: `Could not create the skill at ${skillPath}.`,
          cause,
        }),
    ),
  );
  const createdProvider = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
  if (createdProvider) {
    yield* syncOtherProviderAfterSkillMutation({
      instanceId: input.request.providerInstanceId,
      config: createdProvider,
      processEnv: mergeProviderInstanceEnvironment(createdProvider.environment, process.env),
      stateDir: input.stateDir,
    });
  }
  return { path: skillPath };
});

export const deleteProviderExtensionSkill = Effect.fn(
  "providerExtensions.deleteProviderExtensionSkill",
)(function* (input: {
  readonly request: ProviderExtensionSkillDeleteInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionSkillDeleteResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillPath = input.request.path;
  if (
    (yield* findReportedSkillEntryForRequest(skillPath, input.request.providerInstanceId)) === null
  ) {
    return yield* new ProviderExtensionsError({
      message: "Skill is not in the current provider extensions inventory.",
    });
  }
  if (derivePluginBackedSkillBundle(skillPath)) {
    return yield* new ProviderExtensionsError({
      message: "This skill is installed by a plugin. Uninstall the plugin to remove it.",
    });
  }

  const roots = yield* resolveProviderSkillRoots({
    cwd: input.request.cwd,
    stateDir: input.stateDir,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });

  const linkTarget = yield* fileSystem
    .readLink(skillPath)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  const dirLinkTarget = yield* fileSystem
    .readLink(path.dirname(path.resolve(skillPath)))
    .pipe(Effect.catch(() => Effect.succeed(null)));
  if (linkTarget !== null || dirLinkTarget !== null) {
    return yield* new ProviderExtensionsError({
      message: "Skill could not be deleted because the inventory entry is not a regular file.",
    });
  }
  const stat = yield* fileSystem
    .stat(skillPath)
    .pipe(
      Effect.mapError(() => new ProviderExtensionsError({ message: "Skill could not be read." })),
    );
  if (stat.type !== "File") {
    return yield* new ProviderExtensionsError({
      message: "Skill could not be deleted because the inventory entry is not a regular file.",
    });
  }

  // Compare real paths so a symlinked user skills root (dotfiles or Codex shadow home) resolves
  // to the same place as the shared one. Project roots are additionally confined to the repository
  // boundary so a symlinked project directory cannot authorize deleting outside the checkout.
  const realDirectory = yield* fileSystem
    .realPath(path.dirname(path.resolve(skillPath)))
    .pipe(
      Effect.mapError(
        () => new ProviderExtensionsError({ message: "Skill directory could not be resolved." }),
      ),
    );
  const realUserRoots = yield* Effect.forEach(roots.userWritableRoots, (root) =>
    fileSystem.realPath(root).pipe(Effect.catch(() => Effect.succeed(null))),
  );
  const realProjectRoots = yield* Effect.forEach(roots.projectWritableRoots, (root) =>
    fileSystem.realPath(root).pipe(Effect.catch(() => Effect.succeed(null))),
  );
  const parent = normalizedPathKey(path.dirname(realDirectory));
  const insideUserRoot = realUserRoots.some(
    (root) => root !== null && normalizedPathKey(root) === parent,
  );
  const insideProjectRoot = realProjectRoots.some((root) => {
    if (root === null || normalizedPathKey(root) !== parent) return false;
    if (!roots.projectBoundary) return true;
    return (
      isPathWithinBoundary(path, roots.projectBoundary, root) &&
      isPathWithinBoundary(path, roots.projectBoundary, realDirectory)
    );
  });
  if (!insideUserRoot && !insideProjectRoot) {
    return yield* new ProviderExtensionsError({
      message: "Skill is not in a skills folder Threadlines manages.",
    });
  }

  yield* fileSystem.remove(realDirectory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderExtensionsError({
          message: `Could not delete the skill folder ${realDirectory}.`,
          cause,
        }),
    ),
  );
  forgetReportedSkillPath(skillPath);
  const deletedProvider = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
  if (deletedProvider) {
    yield* syncOtherProviderAfterSkillMutation({
      instanceId: input.request.providerInstanceId,
      config: deletedProvider,
      processEnv: mergeProviderInstanceEnvironment(deletedProvider.environment, process.env),
      stateDir: input.stateDir,
    });
  }
  return { deleted: true };
});

/**
 * Toggles a skill's enabled state using each provider's native or profile mechanism:
 * - Codex: first-class `skills/config/write`
 * - Claude: `<name>@skills-dir` plugin enable/disable for personal skills
 * - Grok: `[skills] ignore` in `<grokHome>/config.toml`
 * - Local OpenCode: `policies` (`action: "skill.use"`) in `<openCodeConfigDir>/opencode.json`
 * - Antigravity: per-skill profile symlinks in Threadlines' isolated `GEMINI_HOME`
 */
export const setProviderExtensionSkillEnabled = Effect.fn(
  "providerExtensions.setProviderExtensionSkillEnabled",
)(function* (input: {
  readonly request: ProviderExtensionSkillToggleInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionSkillToggleResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });

  if (providerConfig.driver === CLAUDE_DRIVER) {
    const path = yield* Path.Path;
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    const skillPath = optionalText(input.request.path);
    const claudeConfigDir = yield* resolveClaudeConfigDir(context.config, context.environment);
    const directory = skillPath
      ? skillDirectoryUnderRoots(path, [claudeUserSkillsRoot(path, claudeConfigDir)], skillPath)
      : null;
    if (!directory) {
      return yield* new ProviderExtensionsError({
        message: "Claude can only enable or disable skills in your personal skills folder.",
      });
    }
    const pluginId = `${path.basename(directory)}${CLAUDE_SKILLS_DIR_PLUGIN_SUFFIX}`;
    const projectCwd = optionalText(input.request.cwd);
    const claudeHome = path.resolve(context.environment.HOME ?? homedir());
    const useProjectOverride =
      input.request.overrideMode === "clearProject" ||
      input.request.overrideMode === "project" ||
      (projectCwd !== undefined &&
        normalizedPathKey(path.resolve(projectCwd)) !== normalizedPathKey(claudeHome) &&
        input.request.overrideMode !== "global");
    if (useProjectOverride) {
      if (!projectCwd) {
        return yield* new ProviderExtensionsError({
          message: "A project path is required to update a project skill override.",
        });
      }
      return yield* writeClaudeProjectLocalEnabledPlugin({
        claudeConfigDir,
        claudeHome,
        cwd: projectCwd,
        pluginId,
        enabled: input.request.enabled,
        clear: input.request.overrideMode === "clearProject",
      });
    }
    yield* runClaudePluginAction(context, [
      "plugin",
      input.request.enabled ? "enable" : "disable",
      pluginId,
    ]);
    return { effectiveEnabled: input.request.enabled };
  }

  if (providerConfig.driver !== CODEX_DRIVER) {
    const skillPath = optionalText(input.request.path);
    if (!skillPath) {
      return yield* new ProviderExtensionsError({
        message: "Skill path is required.",
      });
    }
    const effectiveEnabled = yield* setOtherProviderSkillEnabled({
      instanceId: input.request.providerInstanceId,
      config: providerConfig,
      snapshot: undefined,
      processEnv: mergeProviderInstanceEnvironment(providerConfig.environment, process.env),
      projectCwd: optionalText(input.request.cwd),
      stateDir: input.stateDir,
      skillPath,
      enabled: input.request.enabled,
      overrideMode: input.request.overrideMode,
    }).pipe(Effect.mapError((message) => new ProviderExtensionsError({ message })));
    return { effectiveEnabled };
  }

  const params = codexSkillConfigWriteParams(input.request);
  if (!params) {
    return yield* new ProviderExtensionsError({
      message: "Skill name or path is required.",
    });
  }
  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const response = yield* runCodexAppServerAction(context, (client) =>
    Effect.gen(function* () {
      // A failed listing must not block the toggle: writing the requested path alone is a partial
      // result, which still beats refusing to change anything.
      const shadowedPaths = yield* client.request("skills/list", { cwds: [context.cwd] }).pipe(
        Effect.map((listed) => codexShadowedSkillWritePaths(listed, input.request)),
        Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])),
      );
      const written = yield* mapCodexRequestError(client.request("skills/config/write", params));
      yield* Effect.forEach(
        shadowedPaths,
        (path) =>
          mapCodexRequestError(
            client.request("skills/config/write", { enabled: input.request.enabled, path }),
          ),
        { discard: true },
      );
      return written;
    }),
  );
  return { effectiveEnabled: response.effectiveEnabled };
});

const readSkillFilePrefix = Effect.fn("providerExtensions.readSkillFilePrefix")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(filePath);
      const chunks: Uint8Array[] = [];
      let bytesRead = 0;
      while (bytesRead < MAX_SKILL_FILE_BYTES) {
        const chunk = yield* file.readAlloc(MAX_SKILL_FILE_BYTES - bytesRead);
        if (Option.isNone(chunk) || chunk.value.length === 0) break;
        chunks.push(chunk.value);
        bytesRead += chunk.value.length;
      }
      return Buffer.concat(chunks, bytesRead);
    }),
  );
});

export const readProviderExtensionSkill = Effect.fn(
  "providerExtensions.readProviderExtensionSkill",
)(function* (input: {
  readonly request: ProviderExtensionSkillReadInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionSkillReadResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (isExternalOpenCodeConfig(providerConfig)) {
    return yield* new ProviderExtensionsError({
      message: "Remote OpenCode skills cannot be read from this machine.",
    });
  }
  const reportedEntry = yield* findReportedSkillEntryForRequest(
    input.request.path,
    input.request.providerInstanceId,
  );
  if (!reportedEntry) {
    return yield* new ProviderExtensionsError({
      message: "Skill is not in the current provider extensions inventory.",
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const linkTarget = yield* fileSystem
    .readLink(input.request.path)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  if (linkTarget !== null) {
    return yield* new ProviderExtensionsError({
      message:
        "Skill contents could not be read because the inventory entry is not a regular file.",
    });
  }
  if (reportedEntry.boundary) {
    const realTarget = yield* fileSystem
      .realPath(input.request.path)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!realTarget || !isPathWithinBoundary(path, reportedEntry.boundary, realTarget)) {
      return yield* new ProviderExtensionsError({
        message: "Skill contents could not be read outside the project boundary.",
      });
    }
  }

  const stat = yield* fileSystem
    .stat(input.request.path)
    .pipe(
      Effect.mapError(
        () => new ProviderExtensionsError({ message: "Skill contents could not be read." }),
      ),
    );
  if (stat.type !== "File") {
    return yield* new ProviderExtensionsError({
      message:
        "Skill contents could not be read because the inventory entry is not a regular file.",
    });
  }

  const contents = yield* readSkillFilePrefix(input.request.path).pipe(
    Effect.map((bytes) => bytes.toString()),
    Effect.mapError(
      () => new ProviderExtensionsError({ message: "Skill contents could not be read." }),
    ),
  );
  const truncated = Number(stat.size) > MAX_SKILL_FILE_BYTES;
  return {
    contents,
    ...(truncated ? { truncated: true } : {}),
  };
});

export const readProviderExtensionPlugin = Effect.fn(
  "providerExtensions.readProviderExtensionPlugin",
)(function* (input: {
  readonly request: ProviderExtensionPluginReadInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionPluginReadResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === ANTIGRAVITY_DRIVER) {
    const context = yield* resolveAntigravityActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
      stateDir: input.stateDir,
    });
    const plugin = yield* Effect.tryPromise({
      try: () =>
        readAntigravityPluginDetail({
          profileDir: context.profileDir,
          userHome: context.userHome,
          ...(context.projectCwd ? { projectCwd: context.projectCwd } : {}),
          ...(context.projectBoundary ? { projectBoundary: context.projectBoundary } : {}),
          pluginName: input.request.pluginName,
          ...(input.request.remoteMarketplaceName
            ? { remoteMarketplaceName: input.request.remoteMarketplaceName }
            : {}),
        }),
      catch: toProviderExtensionsError,
    });
    return { plugin };
  }
  if (providerConfig.driver === CLAUDE_DRIVER) {
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    const listResult = yield* runClaudePluginAction(context, ["plugin", "list", "--json"]);
    const installedPlugins = parseClaudePluginListEntries(listResult.stdout).filter(
      (entry) => entry.plugin.installed === true,
    );
    const requestedName = input.request.pluginName;
    const selector = claudePluginSelector(input.request);
    const installed =
      installedPlugins.find((entry) => entry.plugin.id === selector) ??
      installedPlugins.find((entry) => entry.plugin.id === requestedName) ??
      installedPlugins.find((entry) => shortClaudePluginName(entry.plugin.id) === requestedName);
    if (!installed) {
      return yield* new ProviderExtensionsError({
        message: `Plugin "${requestedName}" is not installed.`,
      });
    }

    const installPath = optionalText(installed.plugin.installPath);
    const manifest = installPath ? yield* readClaudePluginManifest(installPath) : {};
    const parsedDetails = installPath
      ? yield* runClaudePluginAction(context, [
          "--plugin-dir",
          claudeShellArg(installPath),
          "plugin",
          "details",
          claudeShellArg(installed.plugin.name),
        ]).pipe(
          Effect.map((result) => parseClaudePluginDetails(result.stdout)),
          Effect.catch(() => Effect.succeed(emptyClaudePluginDetails)),
        )
      : emptyClaudePluginDetails;
    const pluginId = installed.plugin.id;
    const name =
      manifest.name ?? optionalText(installed.plugin.name) ?? parsedDetails.name ?? pluginId;
    const description =
      manifest.description ??
      optionalText(installed.plugin.description) ??
      parsedDetails.description;
    const version =
      manifest.version ?? optionalText(installed.plugin.version) ?? parsedDetails.version;
    const marketplaceName = claudePluginMarketplaceName(pluginId);
    const components = sortPluginComponents([
      ...parsedDetails.components,
      ...claudePluginMcpComponents(installed.mcpServers),
    ]);

    return {
      plugin: {
        pluginId,
        name,
        ...(description ? { description } : {}),
        ...(version ? { version } : {}),
        ...(manifest.developerName ? { developerName: manifest.developerName } : {}),
        ...(manifest.websiteUrl ? { websiteUrl: manifest.websiteUrl } : {}),
        ...(manifest.repositoryUrl ? { repositoryUrl: manifest.repositoryUrl } : {}),
        ...(manifest.license ? { license: manifest.license } : {}),
        ...(marketplaceName ? { marketplaceName } : {}),
        components,
        ...(parsedDetails.tokenCost ? { tokenCost: parsedDetails.tokenCost } : {}),
      },
    };
  }
  if (providerConfig.driver !== CODEX_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Plugin details");
  }

  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const response = yield* runCodexAppServerAction(context, (client) =>
    client
      .request("plugin/read", {
        pluginName: input.request.pluginName,
        ...(input.request.marketplacePath
          ? { marketplacePath: input.request.marketplacePath }
          : {}),
        ...(input.request.remoteMarketplaceName
          ? { remoteMarketplaceName: input.request.remoteMarketplaceName }
          : {}),
      })
      .pipe(Effect.mapError(codexPluginReadError)),
  );
  return { plugin: mapCodexPluginDetail(response.plugin) };
});

export const installProviderExtensionPlugin = Effect.fn(
  "providerExtensions.installProviderExtensionPlugin",
)(function* (input: {
  readonly request: ProviderExtensionPluginInstallInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionPluginInstallResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === ANTIGRAVITY_DRIVER) {
    const context = yield* resolveAntigravityActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
      stateDir: input.stateDir,
    });
    yield* Effect.tryPromise({
      try: () =>
        installAntigravityPlugin({
          profileDir: context.profileDir,
          tempRoot: context.tempRoot,
          stateDir: context.stateDir,
          ...(context.binaryPath ? { binaryPath: context.binaryPath } : {}),
          env: context.env,
          pluginName: input.request.pluginName,
          ...(input.request.source ? { source: input.request.source } : {}),
          ...(input.request.remoteMarketplaceName
            ? { remoteMarketplaceName: input.request.remoteMarketplaceName }
            : {}),
        }),
      catch: toProviderExtensionsError,
    });
    return {
      authPolicy: "provider-managed",
      appsNeedingAuth: [],
    };
  }
  if (providerConfig.driver === CLAUDE_DRIVER) {
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    const selector = claudePluginSelector(input.request);
    yield* runClaudePluginAction(context, [
      "plugin",
      "install",
      selector,
      ...claudePluginScopeArgs(input.request.scope ?? "user"),
    ]);
    return {
      authPolicy: "provider-managed",
      appsNeedingAuth: [],
    };
  }
  if (providerConfig.driver !== CODEX_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Plugin install");
  }

  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const response = yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(
      client.request("plugin/install", {
        pluginName: input.request.pluginName,
        ...(input.request.marketplacePath
          ? { marketplacePath: input.request.marketplacePath }
          : {}),
        ...(input.request.remoteMarketplaceName
          ? { remoteMarketplaceName: input.request.remoteMarketplaceName }
          : {}),
      }),
    ),
  );
  return {
    authPolicy: response.authPolicy,
    appsNeedingAuth: [...response.appsNeedingAuth],
  };
});

export const uninstallProviderExtensionPlugin = Effect.fn(
  "providerExtensions.uninstallProviderExtensionPlugin",
)(function* (input: {
  readonly request: ProviderExtensionPluginUninstallInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionPluginUninstallResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === ANTIGRAVITY_DRIVER) {
    const context = yield* resolveAntigravityActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
      stateDir: input.stateDir,
    });
    return yield* Effect.tryPromise({
      try: () =>
        uninstallAntigravityPlugin({
          profileDir: context.profileDir,
          pluginId: input.request.pluginId,
        }),
      catch: toProviderExtensionsError,
    });
  }
  if (providerConfig.driver === CLAUDE_DRIVER) {
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    yield* runClaudePluginAction(context, [
      "plugin",
      "uninstall",
      input.request.pluginId,
      ...claudePluginScopeArgs(input.request.scope),
    ]);
    return { uninstalled: true };
  }
  if (providerConfig.driver !== CODEX_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Plugin uninstall");
  }

  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(client.request("plugin/uninstall", { pluginId: input.request.pluginId })),
  );
  return { uninstalled: true };
});

export const setProviderExtensionPluginEnabled = Effect.fn(
  "providerExtensions.setProviderExtensionPluginEnabled",
)(function* (input: {
  readonly request: ProviderExtensionPluginToggleInput;
  readonly settings: ServerSettings;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionPluginToggleResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === ANTIGRAVITY_DRIVER) {
    const context = yield* resolveAntigravityActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
      stateDir: input.stateDir,
    });
    return yield* Effect.tryPromise({
      try: () =>
        setAntigravityPluginEnabled({
          profileDir: context.profileDir,
          pluginId: input.request.pluginId,
          enabled: input.request.enabled,
          projectCwd: optionalText(input.request.cwd),
          ...(context.projectBoundary ? { projectBoundary: context.projectBoundary } : {}),
          userHome: context.userHome,
          overrideMode: input.request.overrideMode,
        }),
      catch: toProviderExtensionsError,
    });
  }
  if (providerConfig.driver === CODEX_DRIVER) {
    const context = yield* resolveCodexActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    yield* runCodexAppServerAction(context, (client) =>
      mapCodexRequestError(
        client.request("config/value/write", {
          keyPath: codexPluginEnabledConfigPath(input.request.pluginId),
          mergeStrategy: "upsert",
          value: input.request.enabled,
        }),
      ),
    );
    return { effectiveEnabled: input.request.enabled };
  }
  if (providerConfig.driver !== CLAUDE_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Plugin enablement");
  }
  const context = yield* resolveClaudeActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const path = yield* Path.Path;
  const projectCwd = optionalText(input.request.cwd);
  const claudeHome = path.resolve(context.environment.HOME ?? homedir());
  const normalizedScope = optionalText(input.request.scope)?.toLowerCase();
  const useProjectOverride =
    input.request.overrideMode === "clearProject" ||
    input.request.overrideMode === "project" ||
    (projectCwd !== undefined &&
      normalizedPathKey(path.resolve(projectCwd)) !== normalizedPathKey(claudeHome) &&
      input.request.overrideMode !== "global" &&
      (normalizedScope === undefined || normalizedScope === "user"));
  if (useProjectOverride) {
    if (!projectCwd) {
      return yield* new ProviderExtensionsError({
        message: "A project path is required to update a project plugin override.",
      });
    }
    const claudeConfigDir = yield* resolveClaudeConfigDir(context.config, context.environment);
    return yield* writeClaudeProjectLocalEnabledPlugin({
      claudeConfigDir,
      claudeHome,
      cwd: projectCwd,
      pluginId: input.request.pluginId,
      enabled: input.request.enabled,
      clear: input.request.overrideMode === "clearProject",
    });
  }
  yield* runClaudePluginAction(context, [
    "plugin",
    input.request.enabled ? "enable" : "disable",
    input.request.pluginId,
    ...claudePluginScopeArgs(input.request.scope),
  ]);
  return { effectiveEnabled: input.request.enabled };
});

export const updateProviderExtensionPlugin = Effect.fn(
  "providerExtensions.updateProviderExtensionPlugin",
)(function* (input: {
  readonly request: ProviderExtensionPluginUpdateInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionPluginUpdateResult,
  ProviderExtensionsError,
  Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver !== CLAUDE_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Plugin update");
  }
  const context = yield* resolveClaudeActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  yield* runClaudePluginAction(context, [
    "plugin",
    "update",
    input.request.pluginId,
    ...claudePluginScopeArgs(input.request.scope, new Set(["user", "project", "local", "managed"])),
  ]);
  return { updated: true };
});

export const refreshProviderExtensionPluginMarketplaces = Effect.fn(
  "providerExtensions.refreshProviderExtensionPluginMarketplaces",
)(function* (input: {
  readonly request: ProviderExtensionPluginMarketplaceRefreshInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionPluginMarketplaceRefreshResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === ANTIGRAVITY_DRIVER) {
    const result = yield* Effect.tryPromise({
      try: () => refreshAntigravityPluginCatalog(),
      catch: toProviderExtensionsError,
    });
    return {
      refreshed: result.refreshed,
      refreshedMarketplaces: result.refreshedMarketplaces,
      errors: result.errors,
    };
  }
  if (providerConfig.driver === CLAUDE_DRIVER) {
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    const result = yield* runClaudePluginAction(context, [
      "plugin",
      "marketplace",
      "update",
      ...(input.request.marketplaceName ? [claudeShellArg(input.request.marketplaceName)] : []),
    ]);
    const output = optionalText(result.stdout) ?? optionalText(result.stderr);
    return {
      refreshed: true,
      ...(output ? { output } : {}),
      refreshedMarketplaces: input.request.marketplaceName ? [input.request.marketplaceName] : [],
      errors: [],
    };
  }
  if (providerConfig.driver !== CODEX_DRIVER) {
    return yield* unsupportedProviderExtensionAction(
      providerConfig.driver,
      "Plugin marketplace refresh",
    );
  }
  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const response = yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(
      client.request(
        "marketplace/upgrade",
        input.request.marketplaceName ? { marketplaceName: input.request.marketplaceName } : {},
      ),
    ),
  );
  const errors = response.errors.map((error) =>
    sanitizeErrorMessage(`${error.marketplaceName}: ${error.message}`),
  );
  const outputLines = [...response.upgradedRoots.map((root) => `Updated ${root}`), ...errors];
  const output =
    optionalText(outputLines.join("\n")) ??
    optionalText(
      response.selectedMarketplaces.length > 0
        ? `Refreshed ${response.selectedMarketplaces.join(", ")}.`
        : "",
    );
  return {
    refreshed: errors.length === 0,
    ...(output ? { output } : {}),
    refreshedMarketplaces: [...response.selectedMarketplaces],
    errors,
  };
});

const CODEX_MARKETPLACE_SETTLE_ATTEMPTS = 5;
const CODEX_MARKETPLACE_SETTLE_INTERVAL = Duration.millis(400);

/**
 * Poll `plugin/list` until the newly added marketplace shows up, so the action does not report
 * success before the provider will admit the marketplace exists. Gives up quietly: a stale list is
 * a worse outcome than a slightly slow one, but not worth failing an add that actually worked.
 */
const waitForCodexMarketplace = Effect.fn("providerExtensions.waitForCodexMarketplace")(function* (
  client: CodexClient.CodexAppServerClientShape,
  cwd: string | undefined,
  marketplaceName: string,
) {
  const cwds = cwd ? [cwd] : [];
  for (let attempt = 0; attempt < CODEX_MARKETPLACE_SETTLE_ATTEMPTS; attempt += 1) {
    const listed = yield* client.request("plugin/list", { cwds }).pipe(
      Effect.map((response) =>
        response.marketplaces.some((marketplace) => marketplace.name === marketplaceName),
      ),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (listed) return;
    yield* Effect.sleep(CODEX_MARKETPLACE_SETTLE_INTERVAL);
  }
});

export const addProviderExtensionMarketplace = Effect.fn(
  "providerExtensions.addProviderExtensionMarketplace",
)(function* (input: {
  readonly request: ProviderExtensionMarketplaceAddInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionMarketplaceAddResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === CLAUDE_DRIVER) {
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    const result = yield* runClaudePluginAction(context, [
      "plugin",
      "marketplace",
      "add",
      claudeShellArg(input.request.source),
    ]);
    const message = optionalText(result.stdout) ?? optionalText(result.stderr);
    return { added: true, ...(message ? { message } : {}) };
  }
  if (providerConfig.driver !== CODEX_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Marketplace add");
  }
  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const response = yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(
      client.request("marketplace/add", {
        source: input.request.source,
        ...(input.request.refName ? { refName: input.request.refName } : {}),
      }),
    ).pipe(
      // `marketplace/add` can return before a freshly spawned app-server would list the new
      // marketplace, so the caller's refresh came back without it and the add looked like a no-op.
      // Settle here, on the session that just made the change, rather than making the UI poll.
      Effect.tap((added) =>
        waitForCodexMarketplace(client, input.request.cwd, added.marketplaceName),
      ),
    ),
  );
  return {
    added: !response.alreadyAdded,
    name: response.marketplaceName,
    ...(response.alreadyAdded ? { message: "Marketplace was already added." } : {}),
  };
});

export const removeProviderExtensionMarketplace = Effect.fn(
  "providerExtensions.removeProviderExtensionMarketplace",
)(function* (input: {
  readonly request: ProviderExtensionMarketplaceRemoveInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionMarketplaceRemoveResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const providerConfig = yield* resolveProviderActionConfig({
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  if (providerConfig.driver === CLAUDE_DRIVER) {
    const context = yield* resolveClaudeActionContext({
      cwd: input.request.cwd,
      providerInstanceId: input.request.providerInstanceId,
      settings: input.settings,
    });
    yield* runClaudePluginAction(context, [
      "plugin",
      "marketplace",
      "remove",
      claudeShellArg(input.request.name),
    ]);
    return { removed: true };
  }
  if (providerConfig.driver !== CODEX_DRIVER) {
    return yield* unsupportedProviderExtensionAction(providerConfig.driver, "Marketplace removal");
  }
  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(
      client.request("marketplace/remove", {
        marketplaceName: input.request.name,
      }),
    ),
  );
  return { removed: true };
});

export const callProviderExtensionMcpTool = Effect.fn(
  "providerExtensions.callProviderExtensionMcpTool",
)(function* (input: {
  readonly request: ProviderExtensionMcpToolCallInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionMcpToolCallResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const response = yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(
      client.request("mcpServer/tool/call", {
        server: input.request.serverName,
        tool: input.request.toolName,
        threadId: input.request.providerThreadId,
        ...(input.request.arguments !== undefined
          ? { arguments: decodeCodexJson(input.request.arguments) }
          : {}),
      }),
    ),
  );
  return {
    content: [...response.content],
    ...(response.structuredContent !== undefined
      ? { structuredContent: response.structuredContent }
      : {}),
    ...(response.isError !== undefined && response.isError !== null
      ? { isError: response.isError }
      : {}),
    ...(response._meta !== undefined ? { meta: response._meta } : {}),
  };
});

export const readProviderExtensionMcpResource = Effect.fn(
  "providerExtensions.readProviderExtensionMcpResource",
)(function* (input: {
  readonly request: ProviderExtensionMcpResourceReadInput;
  readonly settings: ServerSettings;
}): Effect.fn.Return<
  ProviderExtensionMcpResourceReadResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const context = yield* resolveCodexActionContext({
    cwd: input.request.cwd,
    providerInstanceId: input.request.providerInstanceId,
    settings: input.settings,
  });
  const response = yield* runCodexAppServerAction(context, (client) =>
    mapCodexRequestError(
      client.request("mcpServer/resource/read", {
        server: input.request.serverName,
        uri: input.request.uri,
        ...(input.request.providerThreadId ? { threadId: input.request.providerThreadId } : {}),
      }),
    ),
  );
  return { contents: [...response.contents] };
});

export const readProviderExtensionsInventory = Effect.fn(
  "providerExtensions.readProviderExtensionsInventory",
)(function* (input: {
  readonly request: ProviderExtensionsInventoryInput;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly stateDir?: string | undefined;
}): Effect.fn.Return<
  ProviderExtensionsInventoryResult,
  ProviderExtensionsError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const generatedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const projectCwd = optionalText(input.request.cwd);
  const cwd = projectCwd ?? machineScopeCwd();
  const configMap = deriveProviderInstanceConfigMap(input.settings);
  const snapshotsByInstanceId = new Map(
    input.providers.map((provider) => [provider.instanceId, provider]),
  );
  const requestedInstanceId =
    input.request.providerInstanceId !== undefined
      ? String(input.request.providerInstanceId)
      : undefined;
  const providerEntries = Object.entries(configMap)
    .map(([id, config]) => ({
      instanceId: ProviderInstanceId.make(id),
      config,
    }))
    .filter((entry) => {
      if (requestedInstanceId !== undefined) {
        return String(entry.instanceId) === requestedInstanceId;
      }
      if (entry.config.driver === CODEX_DRIVER || entry.config.driver === CLAUDE_DRIVER) {
        return true;
      }
      const snapshot = snapshotsByInstanceId.get(entry.instanceId);
      if (!resolveOtherProviderEnabled(entry.config, snapshot)) {
        return false;
      }
      // On unfiltered machine views, omit non-Codex/Claude providers that are not installed/ready
      // so uninstalled drivers do not clutter the provider picker with empty rows.
      if (snapshot && snapshot.status === "error" && !snapshot.installed) {
        return false;
      }
      return true;
    });

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Lazily resolve repository root and canonical boundary once per inventory
  // so Codex/Claude starts immediately without waiting on `.git` walks while
  // every non-Codex/Claude provider and the final path recorder reuse one read.
  const resolveProjectBoundary = yield* Effect.cached(
    Effect.gen(function* () {
      if (!projectCwd) {
        return { repoRoot: undefined, projectBoundary: undefined };
      }
      const repoRoot = yield* findRepositoryRoot(projectCwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const projectBoundary = yield* fileSystem
        .realPath(repoRoot)
        .pipe(Effect.catch(() => Effect.succeed(repoRoot)));
      return { repoRoot, projectBoundary };
    }),
  );

  const [providers, instructionFiles] = yield* Effect.all(
    [
      Effect.forEach(
        providerEntries,
        (entry) => {
          const scopedProviderThreadId =
            input.request.providerThreadId !== undefined &&
            (requestedInstanceId === undefined || String(entry.instanceId) === requestedInstanceId)
              ? input.request.providerThreadId
              : undefined;
          return readProviderInventory({
            instanceId: entry.instanceId,
            config: entry.config,
            snapshot: snapshotsByInstanceId.get(entry.instanceId),
            cwd,
            projectCwd,
            resolveProjectBoundary,
            stateDir: input.stateDir,
            providerThreadId: scopedProviderThreadId,
            includeMcpServers: input.request.includeMcpServers,
            includeApps: input.request.includeApps,
            includePluginCatalog: input.request.includePluginCatalog,
            serverSettings: input.settings,
          }).pipe(
            Effect.catch((error: ProviderExtensionsError) =>
              Effect.succeed({
                instanceId: entry.instanceId,
                driver: entry.config.driver,
                displayName: entry.config.displayName,
                status: "error" as const,
                message: error.message,
                plugins: [],
                marketplaces: [],
                skills:
                  entry.config.driver === CODEX_DRIVER || entry.config.driver === CLAUDE_DRIVER
                    ? fallbackSkillsFromSnapshot(snapshotsByInstanceId.get(entry.instanceId))
                    : [],
                mcpServers: [],
                apps: [],
              }),
            ),
          );
        },
        { concurrency: 6 },
      ),
      readInstructionFiles(cwd),
    ],
    { concurrency: "unbounded" },
  );

  const { projectBoundary } = yield* resolveProjectBoundary;

  recordReportedExtensionPaths(
    // A store load reports icons an installed-only load does not, so they keep separate entries.
    `${cwd}\u0000${input.request.includePluginCatalog === false ? "installed" : "catalog"}`,
    providers,
    projectBoundary,
  );

  return {
    cwd,
    generatedAt,
    providers,
    instructionFiles,
  };
});
