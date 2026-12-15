// @effect-diagnostics nodeBuiltinImport:off - reads and writes profile-local Antigravity plugin and MCP configs
/**
 * AntigravityExtensions — per-profile Plugins and MCP Connections management
 * for Antigravity instances inside Threadlines.
 *
 * Each Antigravity instance owns its own `profileDir` (`GEMINI_HOME` /
 * `--gemini-dir`), so global MCP servers (`<profileDir>/config/mcp_config.json`),
 * global plugins (`<profileDir>/config/plugins/`), plugin enablement
 * (`<profileDir>/config/config.json`), and `mcp-remote` OAuth tokens
 * (`<profileDir>/mcp-remote-auth/`) stay isolated per account and never touch
 * the user's standalone `~/.gemini/config`.
 *
 * Project-scoped `.agents/mcp_config.json`, `.agents/plugins/`, and
 * `.agents/plugins.json` are read-only and strictly confined to the canonical
 * repository boundary.
 *
 * @module provider/antigravity/AntigravityExtensions
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type {
  ProviderExtensionMarketplace,
  ProviderExtensionMcpServer,
  ProviderExtensionMcpServerAuthProviderType,
  ProviderExtensionMcpServerConfigSummary,
  ProviderExtensionMcpServerSaveInput,
  ProviderExtensionMcpServerSaveResult,
  ProviderExtensionMcpTool,
  ProviderExtensionOverrideMode,
  ProviderExtensionPlugin,
  ProviderExtensionPluginComponent,
  ProviderExtensionPluginDetail,
  ProviderExtensionSkill,
} from "@threadlines/contracts";
import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import type * as EffectAcpSchema from "effect-acp/schema";

import { COMMANDS_MCP_SERVER_NAME } from "../../mcp/commandTools.ts";
import { COMPUTER_MCP_SERVER_NAME } from "../../mcp/computerTools.ts";
import { DEVICE_MCP_SERVER_NAME } from "../../mcp/deviceTools.ts";
import { BROWSER_MCP_SERVER_NAME } from "../../mcp/McpHttpServer.ts";
import { PAGES_MCP_SERVER_NAME } from "../../mcp/pageTools.ts";
import { ROOM_MCP_SERVER_NAME } from "../../mcp/roomToolAccess.ts";
import { ArchiveError, extractArchive } from "../managedRuntime/ArchiveExtractor.ts";
import { makeHttpsFetch } from "../managedRuntime/HttpsFetch.ts";
import type { DownloadFetch } from "../managedRuntime/VerifiedDownload.ts";
import { readRegularFile } from "./AntigravityFileReads.ts";
import { ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV, antigravityAgentDir } from "./AntigravityProfile.ts";
import {
  cleanupAntigravityProjectMcpServerOverrides,
  parseJsoncObject,
  readAntigravityPreloadMcpServers,
  readAntigravityProjectOverrides,
  setAntigravityPreloadMcpServer,
  setAntigravityProjectMcpServerOverride,
  setAntigravityProjectPluginOverride,
  stripJsoncAndBom,
} from "./AntigravityProjectOverrides.ts";

export { parseJsoncObject, stripJsoncAndBom };
import { antigravityAssetKey } from "./AntigravityRelease.ts";
import { expandAntigravityHomePath } from "./AntigravityUserConfig.ts";

export interface AntigravityMarketplaceSpec {
  readonly name: string;
  readonly displayName: string;
  readonly url: string;
}

export const ANTIGRAVITY_CATALOG_HOST = "www.gstatic.com";

export const ANTIGRAVITY_MARKETPLACES: ReadonlyArray<AntigravityMarketplaceSpec> = [
  {
    name: "antigravity-plugins-official",
    displayName: "Antigravity Official",
    url: `https://${ANTIGRAVITY_CATALOG_HOST}/antigravity/plugins/marketplace.json`,
  },
  {
    name: "antigravity-plugins-partners",
    displayName: "Antigravity Partners",
    url: `https://${ANTIGRAVITY_CATALOG_HOST}/antigravity/plugins-partners/marketplace.json`,
  },
] as const;

const FEATURED_ANTIGRAVITY_PLUGINS = new Set([
  "firebase",
  "notion",
  "context7",
  "linear",
  "dynatrace",
  "stripe",
  "egm",
  "data-agent-kit-plugin",
  "chrome-devtools-plugin",
  "gemini-api",
]);

const CATALOG_CACHE_TTL_MS = 15 * 60 * 1000;
const CATALOG_FETCH_TIMEOUT_MS = 10_000;
const ARCHIVE_DOWNLOAD_TIMEOUT_MS = 90_000;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_PLUGIN_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_PLUGIN_EXTRACTED_BYTES = 128 * 1024 * 1024;
const MAX_PLUGIN_EXTRACTED_ENTRIES = 5_000;
const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_CACHE_FILES = 200;
const MAX_TOOL_CACHE_FILE_BYTES = 64 * 1024;
const CLI_INSTALL_TIMEOUT_MS = 120_000;

const SAFE_ENTRY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const PLUGIN_MANIFEST_RELATIVE_PATHS = [
  "plugin.json",
  ".antigravity-plugin/plugin.json",
  ".gemini-plugin/plugin.json",
] as const;
const PLUGIN_LOGO_CANDIDATES = [
  "assets/logo.svg",
  "assets/logo.png",
  "assets/icon.svg",
  "assets/icon.png",
] as const;

export const antigravityProfileMcpConfigPath = (profileDir: string) =>
  join(profileDir, "config", "mcp_config.json");

export const antigravityProfileConfigPath = (profileDir: string) =>
  join(profileDir, "config", "config.json");

export const antigravityProfilePluginsDir = (profileDir: string) =>
  join(profileDir, "config", "plugins");

export const antigravityProfilePluginsManifestPath = (profileDir: string) =>
  join(profileDir, "config", "plugins.json");

export const antigravityProfileImportManifestPath = (profileDir: string) =>
  join(profileDir, "config", "import_manifest.json");

export const antigravityProfileMcpRemoteAuthDir = (profileDir: string) =>
  join(profileDir, "mcp-remote-auth");

export const antigravityProfileMcpCacheDir = (profileDir: string) =>
  join(antigravityAgentDir(profileDir), "mcp");

export type AntigravityExtensionsFetch = DownloadFetch;

const defaultCatalogFetch: AntigravityExtensionsFetch = makeHttpsFetch({
  publicAddressesOnly: true,
  allowedHosts: [ANTIGRAVITY_CATALOG_HOST],
});

/** Per-profile mutation lock so concurrent saves, toggles, and installs never race. */
const profileWriteQueue = new Map<string, Promise<unknown>>();

function enqueueProfileWrite<T>(profileDir: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(profileDir);
  const previous = profileWriteQueue.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const settled = next.catch(() => undefined);
  profileWriteQueue.set(key, settled);
  void settled.then(() => {
    if (profileWriteQueue.get(key) === settled) profileWriteQueue.delete(key);
  });
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizedPathKey(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function isSafeAntigravityEntryName(name: string): boolean {
  return SAFE_ENTRY_NAME_PATTERN.test(name);
}

function normalizePluginDirName(rawId: string): string {
  const trimmed = rawId.trim();
  const atIndex = trimmed.indexOf("@");
  return atIndex > 0 ? trimmed.slice(0, atIndex).trim() : trimmed;
}

async function readJsoncFile(
  filePath: string,
  options?: { readonly confineBoundary?: string | undefined },
): Promise<
  | { readonly kind: "missing" }
  | { readonly kind: "unsafe"; readonly message: string }
  | { readonly kind: "ok"; readonly doc: Record<string, unknown> }
  | { readonly kind: "error"; readonly message: string }
> {
  const stat = await fs.stat(filePath).catch(() => null);
  if (!stat) return { kind: "missing" };
  if (!stat.isFile()) return { kind: "error", message: `${filePath} is not a regular file.` };
  if (options?.confineBoundary) {
    const real = await fs.realpath(filePath).catch(() => null);
    if (!real || !isInside(options.confineBoundary, real)) {
      return {
        kind: "unsafe",
        message: `${filePath} points outside the repository boundary.`,
      };
    }
  }
  const bytes = await readRegularFile(filePath, {
    maxBytes: MAX_CONFIG_FILE_BYTES,
    followLink: true,
  });
  if (bytes === undefined) {
    return { kind: "error", message: `Could not read ${filePath}.` };
  }
  const doc = parseJsoncObject(bytes.toString("utf8"));
  if (!doc) {
    return { kind: "error", message: `${filePath} contains invalid JSON.` };
  }
  return { kind: "ok", doc };
}

/**
 * Ensures every directory component from `profileDir` down to `relPath`'s parent is a real
 * directory inside `profileDir` (never a symlink) and that the target file itself is not a symlink.
 */
async function ensureSafeProfileTarget(profileDir: string, relParts: ReadonlyArray<string>) {
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
  const realProfile = await fs.realpath(profileDir);
  let current = profileDir;
  for (const part of relParts.slice(0, -1)) {
    current = join(current, part);
    const lstat = await fs.lstat(current).catch(() => null);
    if (!lstat) {
      await fs.mkdir(current, { mode: 0o700 });
      continue;
    }
    if (!lstat.isDirectory()) {
      throw new Error(`Refusing to write through non-directory path: ${current}`);
    }
  }
  const realParent = await fs.realpath(current);
  if (realParent !== join(realProfile, ...relParts.slice(0, -1))) {
    throw new Error(`Refusing to write outside Antigravity profile: ${current}`);
  }
  const target = join(current, relParts[relParts.length - 1]!);
  const targetLstat = await fs.lstat(target).catch(() => null);
  if (targetLstat?.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symbolic link: ${target}`);
  }
  return target;
}

async function writeProfileJsonAtomic(
  profileDir: string,
  relParts: ReadonlyArray<string>,
  doc: Record<string, unknown>,
): Promise<string> {
  const target = await ensureSafeProfileTarget(profileDir, relParts);
  const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return target;
}

// ── MCP Remote OAuth helpers ─────────────────────────────────────────

export interface McpRemoteHashOptions {
  readonly authorizeResource?: string | undefined;
  readonly authorizeParams?: Readonly<Record<string, string>> | undefined;
  readonly clientMetadataUrl?: string | undefined;
  readonly tokenEndpoint?: string | undefined;
  readonly authorizationServer?: string | undefined;
}

/** Matches `mcp-remote`'s `getServerUrlHash` formula so token checks align with its cache. */
export function mcpRemoteServerUrlHash(
  serverUrl: string,
  headers?: Readonly<Record<string, string>>,
  options?: McpRemoteHashOptions,
): string {
  const parts = [serverUrl];
  if (options?.authorizeResource) {
    parts.push(options.authorizeResource);
  }
  if (options?.authorizeParams && Object.keys(options.authorizeParams).length > 0) {
    const sortedParams = Object.keys(options.authorizeParams).toSorted();
    parts.push(JSON.stringify(options.authorizeParams, sortedParams));
  }
  if (headers && Object.keys(headers).length > 0) {
    const sortedKeys = Object.keys(headers).toSorted();
    parts.push(JSON.stringify(headers, sortedKeys));
  }
  if (options?.clientMetadataUrl) {
    parts.push(options.clientMetadataUrl);
  }
  if (options?.tokenEndpoint) {
    parts.push(options.tokenEndpoint);
  }
  if (options?.authorizationServer) {
    parts.push(`authorization-server=${options.authorizationServer}`);
  }
  return createHash("md5").update(parts.join("|")).digest("hex");
}

function substituteMcpRemoteEnvVars(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(/\$\{([^}]+)}/g, (match, envVarName: string) => {
    if (!Object.prototype.hasOwnProperty.call(env, envVarName)) {
      return match;
    }
    return env[envVarName] ?? "";
  });
}

function isValidMcpRemoteClientMetadataUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.pathname !== "/";
  } catch {
    return false;
  }
}

function isValidMcpRemoteAuthorizationServer(value: string): boolean {
  try {
    const parsed = new URL(value);
    const isLoopback =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]");
    if (parsed.protocol !== "https:" && !isLoopback) return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function parseMcpRemoteFlags(args: ReadonlyArray<string>): {
  readonly headers: Record<string, string>;
  readonly authorizeResource?: string | undefined;
  readonly authorizeParams: Record<string, string>;
  readonly clientMetadataUrl?: string | undefined;
  readonly tokenEndpoint?: string | undefined;
  readonly authorizationServer?: string | undefined;
  readonly useClientCredentials: boolean;
  readonly useDeviceCode: boolean;
} {
  const headers: Record<string, string> = {};
  const authorizeParams: Record<string, string> = {};
  let authorizeResource: string | undefined;
  let clientMetadataUrl: string | undefined;
  let tokenEndpoint: string | undefined;
  let authorizationServer: string | undefined;
  let skipResourceParameter = args.includes("--disable-resource-parameter");
  const useClientCredentials = args.includes("--client-credentials");
  const useDeviceCode = args.includes("--device-code");

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--header" && i + 1 < args.length) {
      const raw = args[i + 1]!;
      const match = raw.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (match?.[1]) {
        headers[match[1]] = match[2] ?? "";
      }
      i += 1;
      continue;
    }
    if (arg === "--authorize-param" && i + 1 < args.length) {
      const raw = args[i + 1]!;
      const separator = raw.indexOf("=");
      if (separator >= 1) {
        const key = raw.slice(0, separator).trim();
        const value = raw.slice(separator + 1);
        if (key) authorizeParams[key] = value;
      }
      i += 1;
      continue;
    }
    if (arg === "--resource" && i + 1 < args.length) {
      const value = args[i + 1]!.trim();
      if (value.length === 0) {
        skipResourceParameter = true;
      } else {
        authorizeResource = value;
      }
      i += 1;
      continue;
    }
    if (arg === "--client-metadata-url" && i + 1 < args.length) {
      const value = args[i + 1]!.trim();
      if (isValidMcpRemoteClientMetadataUrl(value)) {
        clientMetadataUrl = value;
      }
      i += 1;
      continue;
    }
    if (arg === "--token-endpoint" && i + 1 < args.length && useClientCredentials) {
      const value = args[i + 1]!.trim();
      try {
        tokenEndpoint = new URL(value).toString();
      } catch {
        // Leave undefined if invalid.
      }
      i += 1;
      continue;
    }
    if (arg === "--authorization-server" && i + 1 < args.length) {
      const value = args[i + 1]!.trim();
      if (!value.startsWith("--") && isValidMcpRemoteAuthorizationServer(value)) {
        authorizationServer = value;
      }
      i += 1;
    }
  }

  if (skipResourceParameter) {
    authorizeResource = undefined;
  }

  return {
    headers,
    authorizeResource,
    authorizeParams,
    clientMetadataUrl,
    tokenEndpoint,
    authorizationServer,
    useClientCredentials,
    useDeviceCode,
  };
}

interface ParsedMcpRemoteEntry {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly authDir: string;
  readonly urlHash: string;
  readonly requiresBrowserOAuth: boolean;
}

function detectMcpRemoteEntry(
  rawEntry: Record<string, unknown>,
  profileDir: string,
  runtimeEnv?: NodeJS.ProcessEnv,
): ParsedMcpRemoteEntry | null {
  const command = optionalText(rawEntry.command);
  if (!command) return null;
  const args = Array.isArray(rawEntry.args)
    ? rawEntry.args.filter((value): value is string => typeof value === "string")
    : [];
  const baseCommand = basename(command).toLowerCase();
  const isPackageRunner =
    baseCommand === "npx" ||
    baseCommand === "npx.cmd" ||
    baseCommand === "npx.exe" ||
    baseCommand === "pnpx" ||
    baseCommand === "pnpx.cmd" ||
    baseCommand === "pnpx.exe" ||
    baseCommand === "bunx" ||
    baseCommand === "bunx.cmd" ||
    baseCommand === "bunx.exe";
  const isDirectMcpRemote =
    baseCommand === "mcp-remote" ||
    baseCommand === "mcp-remote.cmd" ||
    baseCommand === "mcp-remote.exe";

  let urlIndex = -1;
  if (isDirectMcpRemote) {
    urlIndex = args.findIndex((arg) => /^https?:\/\//i.test(arg.trim()));
  } else if (isPackageRunner) {
    const pkgIndex = args.findIndex((arg) => {
      const cleaned = arg.trim();
      return cleaned === "mcp-remote" || cleaned.startsWith("mcp-remote@");
    });
    if (pkgIndex >= 0) {
      for (let i = pkgIndex + 1; i < args.length; i += 1) {
        if (/^https?:\/\//i.test(args[i]!.trim())) {
          urlIndex = i;
          break;
        }
      }
    }
  }
  if (urlIndex < 0) return null;
  const url = args[urlIndex]!.trim();
  const parsed = parseMcpRemoteFlags(args.slice(urlIndex + 1));
  const entryEnv = extractStringRecord(rawEntry.env);
  const mergedEnv: Record<string, string | undefined> = {
    ...(runtimeEnv ?? process.env),
    ...entryEnv,
  };
  const resolvedEntryHeaders: Record<string, string> = {};
  const expandedHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.headers)) {
    resolvedEntryHeaders[key] = substituteMcpRemoteEnvVars(value, entryEnv);
    expandedHeaders[key] = substituteMcpRemoteEnvVars(value, mergedEnv);
  }
  const hasAuthorizationHeader = Object.keys(parsed.headers).some(
    (key) => key.toLowerCase() === "authorization",
  );
  // Always isolate OAuth credential storage inside the active Antigravity profile rather than
  // trusting an arbitrary `MCP_REMOTE_CONFIG_DIR` copied from another profile or machine.
  const authDir = antigravityProfileMcpRemoteAuthDir(profileDir);
  return {
    url,
    headers: resolvedEntryHeaders,
    authDir,
    urlHash: mcpRemoteServerUrlHash(url, expandedHeaders, {
      authorizeResource: parsed.authorizeResource,
      authorizeParams: parsed.authorizeParams,
      clientMetadataUrl: parsed.clientMetadataUrl,
      tokenEndpoint: parsed.tokenEndpoint,
      authorizationServer: parsed.authorizationServer,
    }),
    requiresBrowserOAuth:
      !parsed.useClientCredentials && !parsed.useDeviceCode && !hasAuthorizationHeader,
  };
}

/**
 * Verifies `<profileDir>/mcp-remote-auth` is a real directory inside the canonical `profileDir`
 * (never a symlink pointing outside). When `create` is true, creates it safely or throws if unsafe.
 */
async function resolveSafeProfileMcpRemoteAuthDir(
  profileDir: string,
  options?: { readonly create?: boolean },
): Promise<string | null> {
  if (options?.create) {
    await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
  }
  const realProfile = await fs.realpath(profileDir).catch(() => null);
  if (!realProfile) {
    if (options?.create) {
      throw new Error(`Could not resolve Antigravity profile directory: ${profileDir}`);
    }
    return null;
  }
  const authDir = antigravityProfileMcpRemoteAuthDir(profileDir);
  const lstat = await fs.lstat(authDir).catch(() => null);
  if (!lstat) {
    if (!options?.create) return null;
    await fs.mkdir(authDir, { mode: 0o700 });
  } else if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    if (options?.create) {
      throw new Error(`Refusing to use non-directory MCP OAuth path: ${authDir}`);
    }
    return null;
  }
  const realAuthDir = await fs.realpath(authDir).catch(() => null);
  if (realAuthDir !== join(realProfile, "mcp-remote-auth")) {
    if (options?.create) {
      throw new Error(`Refusing to use MCP OAuth directory outside profile: ${authDir}`);
    }
    return null;
  }
  return realAuthDir;
}

async function listSafeMcpRemoteAuthDirs(profileDir: string): Promise<Array<string>> {
  const realAuthDir = await resolveSafeProfileMcpRemoteAuthDir(profileDir);
  if (!realAuthDir) return [];
  const dirs: Array<string> = [realAuthDir];
  const entries = await fs.readdir(realAuthDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.startsWith("mcp-remote-")) {
      continue;
    }
    const candidate = join(realAuthDir, entry.name);
    const realCandidate = await fs.realpath(candidate).catch(() => null);
    if (realCandidate === join(realAuthDir, entry.name)) {
      dirs.push(realCandidate);
    }
  }
  return dirs;
}

/** Checks whether `mcp-remote` holds a valid OAuth token file for `urlHash` inside `profileDir`. */
export async function hasAntigravityMcpRemoteTokens(
  profileDir: string,
  urlHash: string,
): Promise<boolean> {
  const dirs = await listSafeMcpRemoteAuthDirs(profileDir);
  const targetFile = `${urlHash}_tokens.json`;
  for (const dir of dirs) {
    const tokenPath = join(dir, targetFile);
    const raw = await readRegularFile(tokenPath, { maxBytes: 128 * 1024, followLink: false });
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      if (
        isRecord(parsed) &&
        (optionalText(parsed.access_token) !== undefined ||
          optionalText(parsed.refresh_token) !== undefined)
      ) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export interface AntigravityMcpRemoteCredentialBackup {
  readonly urlHash: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly content: Buffer;
  }>;
}

/** Captures existing `mcp-remote` credential files for `urlHash` so a failed re-auth can restore them. */
export async function snapshotAntigravityMcpRemoteCredentials(
  profileDir: string,
  urlHash: string,
): Promise<AntigravityMcpRemoteCredentialBackup> {
  const dirs = await listSafeMcpRemoteAuthDirs(profileDir);
  const prefix = `${urlHash}_`;
  const files: Array<{ readonly path: string; readonly content: Buffer }> = [];
  for (const dir of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isSymbolicLink() && entry.isFile() && entry.name.startsWith(prefix)) {
        const filePath = join(dir, entry.name);
        const content = await readRegularFile(filePath, {
          maxBytes: 128 * 1024,
          followLink: false,
        });
        if (content) {
          files.push({ path: filePath, content });
        }
      }
    }
  }
  return { urlHash, files };
}

/** Restores a credential snapshot captured before re-auth when the new flow did not complete. */
export async function restoreAntigravityMcpRemoteCredentials(
  profileDir: string,
  backup: AntigravityMcpRemoteCredentialBackup,
): Promise<void> {
  if (backup.files.length === 0) return;
  const realAuthDir = await resolveSafeProfileMcpRemoteAuthDir(profileDir);
  if (!realAuthDir) return;
  await clearAntigravityMcpRemoteCredentials(profileDir, backup.urlHash);
  for (const file of backup.files) {
    if (!isInside(realAuthDir, file.path)) continue;
    const parent = dirname(file.path);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 }).catch(() => undefined);
    const lstat = await fs.lstat(file.path).catch(() => null);
    if (lstat?.isSymbolicLink()) continue;
    await fs.writeFile(file.path, file.content, { mode: 0o600 }).catch(() => undefined);
  }
}

/** Removes cached `mcp-remote` token and client registration files for `urlHash` inside `profileDir`. */
export async function clearAntigravityMcpRemoteCredentials(
  profileDir: string,
  urlHash: string,
): Promise<void> {
  const dirs = await listSafeMcpRemoteAuthDirs(profileDir);
  const prefix = `${urlHash}_`;
  for (const dir of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isSymbolicLink() && entry.isFile() && entry.name.startsWith(prefix)) {
        await fs.rm(join(dir, entry.name), { force: true }).catch(() => undefined);
      }
    }
  }
}

function isSinglePathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

// ── Cached MCP tool discovery ────────────────────────────────────────

async function readCachedMcpTools(
  profileDir: string,
  serverName: string,
): Promise<{
  readonly tools: Array<ProviderExtensionMcpTool>;
  readonly truncated: boolean;
}> {
  if (!isSinglePathSegment(serverName)) return { tools: [], truncated: false };
  const cacheRoot = antigravityProfileMcpCacheDir(profileDir);
  const realCacheRoot = await fs.realpath(cacheRoot).catch(() => null);
  if (!realCacheRoot) return { tools: [], truncated: false };
  const dir = join(realCacheRoot, serverName);
  const lstat = await fs.lstat(dir).catch(() => null);
  if (!lstat || lstat.isSymbolicLink() || !lstat.isDirectory()) {
    return { tools: [], truncated: false };
  }
  const realDir = await fs.realpath(dir).catch(() => null);
  if (!realDir || realDir !== join(realCacheRoot, serverName)) {
    return { tools: [], truncated: false };
  }

  const entries = await fs.readdir(realDir, { withFileTypes: true }).catch(() => []);
  const jsonEntries = entries.filter(
    (entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".json"),
  );
  let truncated = jsonEntries.length > MAX_TOOL_CACHE_FILES;
  const tools: Array<ProviderExtensionMcpTool> = [];
  for (const entry of jsonEntries.slice(0, MAX_TOOL_CACHE_FILES)) {
    const raw = await readRegularFile(join(realDir, entry.name), {
      maxBytes: MAX_TOOL_CACHE_FILE_BYTES,
      followLink: false,
    });
    if (!raw) {
      truncated = true;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      if (!isRecord(parsed)) {
        truncated = true;
        continue;
      }
      const name = optionalText(parsed.name) ?? entry.name.slice(0, -".json".length);
      if (!name) {
        truncated = true;
        continue;
      }
      const title = optionalText(parsed.title);
      const description = optionalText(parsed.description);
      const inputSchema = parsed.inputSchema ?? parsed.parameters;
      tools.push({
        name,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(inputSchema !== undefined ? { inputSchema } : {}),
      });
    } catch {
      truncated = true;
      continue;
    }
  }
  return {
    tools: tools.toSorted((left, right) => left.name.localeCompare(right.name)),
    truncated,
  };
}

async function clearCachedMcpTools(profileDir: string, serverName: string): Promise<void> {
  if (!isSinglePathSegment(serverName)) return;
  const cacheRoot = antigravityProfileMcpCacheDir(profileDir);
  const realCacheRoot = await fs.realpath(cacheRoot).catch(() => null);
  if (!realCacheRoot) return;
  const dir = join(realCacheRoot, serverName);
  const lstat = await fs.lstat(dir).catch(() => null);
  if (!lstat || lstat.isSymbolicLink() || !lstat.isDirectory()) return;
  const realDir = await fs.realpath(dir).catch(() => null);
  if (!realDir || realDir !== join(realCacheRoot, serverName)) return;
  await fs.rm(realDir, { recursive: true, force: true }).catch(() => undefined);
}

// ── Antigravity Plugins ──────────────────────────────────────────────

interface AntigravityCatalogEntry {
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly version?: string | undefined;
  readonly developerName?: string | undefined;
  readonly websiteUrl?: string | undefined;
  readonly repositoryUrl?: string | undefined;
  readonly license?: string | undefined;
  readonly category?: string | undefined;
  readonly keywords?: ReadonlyArray<string> | undefined;
  readonly iconUrl?: string | undefined;
  readonly marketplaceName: string;
  readonly archiveUrl?: string | undefined;
  readonly archiveSha256?: string | undefined;
}

interface CatalogCacheEntry {
  readonly fetchedAt: number;
  readonly entries: ReadonlyArray<AntigravityCatalogEntry>;
  readonly countByMarketplace: ReadonlyMap<string, number>;
  readonly errors: ReadonlyArray<string>;
}

let catalogCache: CatalogCacheEntry | null = null;

export function invalidateAntigravityPluginCatalogCache(): void {
  catalogCache = null;
}

function parseAuthorName(raw: unknown): string | undefined {
  if (typeof raw === "string") return optionalText(raw);
  if (isRecord(raw)) return optionalText(raw.name);
  return undefined;
}

function parseRepositoryUrl(raw: unknown): string | undefined {
  if (typeof raw === "string") return optionalText(raw);
  if (isRecord(raw)) return optionalText(raw.url);
  return undefined;
}

function parseKeywords(raw: unknown): Array<string> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .map((item) => optionalText(item))
    .filter((item): item is string => item !== undefined);
  return values.length > 0 ? values : undefined;
}

function parseCatalogEntries(
  marketplaceName: string,
  doc: Record<string, unknown>,
): Array<AntigravityCatalogEntry> {
  const rawPlugins = Array.isArray(doc.plugins) ? doc.plugins : [];
  const entries: Array<AntigravityCatalogEntry> = [];
  for (const raw of rawPlugins) {
    if (!isRecord(raw)) continue;
    const name = optionalText(raw.name);
    if (!name || !isSafeAntigravityEntryName(name)) continue;
    const source = isRecord(raw.source) ? raw.source : null;
    const archiveUrl = source?.type === "archive" ? optionalText(source.url) : undefined;
    const archiveSha256 = source?.type === "archive" ? optionalText(source.sha256) : undefined;
    const displayName = optionalText(raw.displayName);
    const description = optionalText(raw.description);
    const version = optionalText(raw.version);
    const developerName = parseAuthorName(raw.author);
    const websiteUrl = optionalText(raw.homepage);
    const repositoryUrl = parseRepositoryUrl(raw.repository);
    const license = optionalText(raw.license);
    const category = optionalText(raw.category);
    const keywords = parseKeywords(raw.keywords);
    const iconUrl = optionalText(raw.logo);
    entries.push({
      name,
      marketplaceName,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(version ? { version } : {}),
      ...(developerName ? { developerName } : {}),
      ...(websiteUrl ? { websiteUrl } : {}),
      ...(repositoryUrl ? { repositoryUrl } : {}),
      ...(license ? { license } : {}),
      ...(category ? { category } : {}),
      ...(keywords ? { keywords } : {}),
      ...(iconUrl && /^https:\/\//i.test(iconUrl) ? { iconUrl } : {}),
      ...(archiveUrl ? { archiveUrl } : {}),
      ...(archiveSha256 ? { archiveSha256 } : {}),
    });
  }
  return entries;
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("Catalog response exceeded maximum size.");
    }
    return text;
  }
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("Catalog response exceeded maximum size.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchMarketplaceCatalogs(options?: {
  readonly fetch?: AntigravityExtensionsFetch | undefined;
  readonly forceRefresh?: boolean | undefined;
}): Promise<CatalogCacheEntry> {
  const useCustomFetch = options?.fetch !== undefined;
  if (
    !useCustomFetch &&
    !options?.forceRefresh &&
    catalogCache !== null &&
    Date.now() - catalogCache.fetchedAt < CATALOG_CACHE_TTL_MS
  ) {
    return catalogCache;
  }

  const fetchImpl = options?.fetch ?? defaultCatalogFetch;
  const results = await Promise.all(
    ANTIGRAVITY_MARKETPLACES.map(async (spec) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CATALOG_FETCH_TIMEOUT_MS);
      timer.unref?.();
      try {
        const response = await fetchImpl(spec.url, {
          signal: controller.signal,
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          return {
            spec,
            entries: [] as Array<AntigravityCatalogEntry>,
            error: `${spec.displayName}: HTTP ${response.status}`,
          };
        }
        const text = await readBoundedResponseText(response, MAX_CATALOG_BYTES);
        const doc = parseJsoncObject(text);
        if (!doc) {
          return {
            spec,
            entries: [] as Array<AntigravityCatalogEntry>,
            error: `${spec.displayName}: invalid JSON`,
          };
        }
        return {
          spec,
          entries: parseCatalogEntries(spec.name, doc),
          error: undefined as string | undefined,
        };
      } catch (error) {
        return {
          spec,
          entries: [] as Array<AntigravityCatalogEntry>,
          error: `${spec.displayName}: ${error instanceof Error ? error.message : String(error)}`,
        };
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  const countByMarketplace = new Map<string, number>();
  const entries: Array<AntigravityCatalogEntry> = [];
  const errors: Array<string> = [];
  for (const result of results) {
    if (result.error) {
      errors.push(result.error);
    } else {
      countByMarketplace.set(result.spec.name, result.entries.length);
      entries.push(...result.entries);
    }
  }

  const snapshot: CatalogCacheEntry = {
    fetchedAt: Date.now(),
    entries,
    countByMarketplace,
    errors,
  };
  if (!useCustomFetch && errors.length < ANTIGRAVITY_MARKETPLACES.length) {
    catalogCache = snapshot;
  }
  return snapshot;
}

export interface AntigravityInstalledPluginRecord {
  readonly dirName: string;
  readonly installPath: string;
  readonly realInstallPath: string;
  readonly scope: "user" | "project";
  readonly removable: boolean;
  readonly plugin: ProviderExtensionPlugin;
  readonly repositoryUrl?: string | undefined;
  readonly license?: string | undefined;
  readonly components: ReadonlyArray<ProviderExtensionPluginComponent>;
  readonly mcpConfigServers: ReadonlyArray<{
    readonly name: string;
    readonly rawEntry: Record<string, unknown>;
    readonly configPath: string;
  }>;
}

interface ParsedImportManifest {
  readonly byName: ReadonlyMap<
    string,
    {
      readonly source?: string | undefined;
      readonly version?: string | undefined;
      readonly installedAt?: string | undefined;
    }
  >;
}

async function readImportManifest(profileDir: string): Promise<ParsedImportManifest> {
  const result = await readJsoncFile(antigravityProfileImportManifestPath(profileDir));
  const byName = new Map<
    string,
    {
      readonly source?: string | undefined;
      readonly version?: string | undefined;
      readonly installedAt?: string | undefined;
    }
  >();
  if (result.kind !== "ok") return { byName };

  // Support both `{ plugins: { [name]: { ... } } }` and `{ [name]: { ... } }`.
  const container = isRecord(result.doc.plugins) ? result.doc.plugins : result.doc;
  for (const [name, raw] of Object.entries(container)) {
    if (!isRecord(raw)) continue;
    const source = optionalText(raw.source) ?? optionalText(raw.marketplace);
    const version = optionalText(raw.version);
    const installedAt = optionalText(raw.installedAt);
    byName.set(name, {
      ...(source ? { source } : {}),
      ...(version ? { version } : {}),
      ...(installedAt ? { installedAt } : {}),
    });
  }
  return { byName };
}

async function readPluginEnabledStates(profileDir: string): Promise<ReadonlyMap<string, boolean>> {
  const states = new Map<string, boolean>();
  const result = await readJsoncFile(antigravityProfileConfigPath(profileDir));
  if (result.kind !== "ok") return states;
  const plugins = isRecord(result.doc.plugins) ? result.doc.plugins : null;
  if (!plugins) return states;
  for (const [name, raw] of Object.entries(plugins)) {
    if (isRecord(raw) && typeof raw.enabled === "boolean") {
      states.set(name, raw.enabled);
    }
  }
  return states;
}

async function findPluginManifest(
  pluginDir: string,
  confineBoundary: string,
): Promise<{ readonly path: string; readonly doc: Record<string, unknown> } | null> {
  for (const rel of PLUGIN_MANIFEST_RELATIVE_PATHS) {
    const candidate = join(pluginDir, ...rel.split("/"));
    const result = await readJsoncFile(candidate, { confineBoundary });
    if (result.kind === "ok") {
      return { path: candidate, doc: result.doc };
    }
  }
  return null;
}

async function resolvePluginIcon(
  pluginDir: string,
  realPluginDir: string,
  manifestLogo: string | undefined,
): Promise<{ readonly iconUrl?: string; readonly iconPath?: string }> {
  if (manifestLogo && /^https:\/\//i.test(manifestLogo)) {
    return { iconUrl: manifestLogo };
  }
  const candidates = [...(manifestLogo ? [manifestLogo] : []), ...PLUGIN_LOGO_CANDIDATES];
  for (const rel of candidates) {
    if (isAbsolute(rel)) continue;
    const candidate = resolve(pluginDir, rel);
    const real = await fs.realpath(candidate).catch(() => null);
    if (!real || !isInside(realPluginDir, real)) continue;
    const stat = await fs.stat(real).catch(() => null);
    if (stat?.isFile()) {
      return { iconPath: real };
    }
  }
  return {};
}

function parseFrontMatterNameDescription(contents: string): {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
} {
  const normalized = contents.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match?.[1]) return {};
  const fields = new Map<string, string>();
  for (const line of match[1].split("\n")) {
    const pair = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!pair?.[1]) continue;
    const key = pair[1].trim().toLowerCase();
    const rawValue = (pair[2] ?? "").trim();
    const unquoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1).trim()
        : rawValue;
    if (unquoted.length > 0) fields.set(key, unquoted);
  }
  const name = fields.get("name");
  const description = fields.get("description");
  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

async function scanPluginComponents(
  pluginDir: string,
  realPluginDir: string,
  manifestDoc: Record<string, unknown>,
): Promise<{
  readonly components: Array<ProviderExtensionPluginComponent>;
  readonly mcpConfigServers: Array<{
    readonly name: string;
    readonly rawEntry: Record<string, unknown>;
    readonly configPath: string;
  }>;
}> {
  const components: Array<ProviderExtensionPluginComponent> = [];
  const mcpConfigServers: Array<{
    readonly name: string;
    readonly rawEntry: Record<string, unknown>;
    readonly configPath: string;
  }> = [];

  // 1. Skills
  const skillsDir = join(pluginDir, "skills");
  const realSkillsDir = await fs.realpath(skillsDir).catch(() => null);
  const skillEntries =
    realSkillsDir && isInside(realPluginDir, realSkillsDir)
      ? await fs.readdir(realSkillsDir, { withFileTypes: true }).catch(() => [])
      : [];
  for (const entry of skillEntries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const entryDir = join(realSkillsDir!, entry.name);
    const realEntryDir = await fs.realpath(entryDir).catch(() => null);
    if (!realEntryDir || !isInside(realPluginDir, realEntryDir)) continue;
    const stat = await fs.stat(realEntryDir).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const files = await fs.readdir(realEntryDir).catch(() => []);
    const skillFile = files.toSorted().find((f) => f.toLowerCase() === "skill.md");
    if (!skillFile) continue;
    const skillPath = join(realEntryDir, skillFile);
    const realSkillPath = await fs.realpath(skillPath).catch(() => null);
    if (!realSkillPath || !isInside(realPluginDir, realSkillPath)) continue;
    const raw = await readRegularFile(realSkillPath, { maxBytes: 32_000, followLink: false });
    const fm = raw ? parseFrontMatterNameDescription(raw.toString("utf8")) : {};
    components.push({
      kind: "skill",
      name: fm.name ?? entry.name,
      ...(fm.description ? { description: fm.description } : {}),
      path: realSkillPath,
    });
  }

  // 2. MCP servers (`mcp_config.json` or `mcp.json` when using Agent Plugins `$schema`)
  const usesAgentPluginsSchema =
    typeof manifestDoc.$schema === "string" && manifestDoc.$schema.includes("plugin.json");
  const mcpCandidates = usesAgentPluginsSchema
    ? ["mcp.json", "mcp_config.json"]
    : ["mcp_config.json", "mcp.json"];
  for (const rel of mcpCandidates) {
    const mcpPath = join(pluginDir, rel);
    const mcpDoc = await readJsoncFile(mcpPath, { confineBoundary: realPluginDir });
    if (mcpDoc.kind !== "ok") continue;
    const servers = isRecord(mcpDoc.doc.mcpServers) ? mcpDoc.doc.mcpServers : mcpDoc.doc;
    for (const [rawName, rawEntry] of Object.entries(servers)) {
      const serverName = optionalText(rawName);
      if (!serverName || !isRecord(rawEntry)) continue;
      if (rawName === "$schema") continue;
      const url = optionalText(rawEntry.serverUrl) ?? optionalText(rawEntry.url);
      const command = optionalText(rawEntry.command);
      if (!url && !command) continue;
      const transport = url ? "http" : "stdio";
      components.push({
        kind: "mcpServer",
        name: serverName,
        detail: transport,
      });
      mcpConfigServers.push({ name: serverName, rawEntry, configPath: mcpPath });
    }
    break;
  }

  // 3. Hooks (`hooks.json`)
  const hooksPath = join(pluginDir, "hooks.json");
  const hooksDoc = await readJsoncFile(hooksPath, { confineBoundary: realPluginDir });
  if (hooksDoc.kind === "ok") {
    const hooksRoot = isRecord(hooksDoc.doc.hooks) ? hooksDoc.doc.hooks : hooksDoc.doc;
    for (const [eventName, rawList] of Object.entries(hooksRoot)) {
      if (eventName === "$schema" || !Array.isArray(rawList)) continue;
      let idx = 0;
      for (const hookEntry of rawList) {
        if (!isRecord(hookEntry)) continue;
        idx += 1;
        const matcher = optionalText(hookEntry.matcher);
        const command = optionalText(hookEntry.command);
        components.push({
          kind: "hook",
          name: matcher ? `${eventName} (${matcher})` : `${eventName} #${idx}`,
          ...(command ? { description: command } : {}),
          detail: eventName,
        });
      }
    }
  }

  // 4. Agents (`agents/*.md`)
  const agentsDir = join(pluginDir, "agents");
  const realAgentsDir = await fs.realpath(agentsDir).catch(() => null);
  const agentEntries =
    realAgentsDir && isInside(realPluginDir, realAgentsDir)
      ? await fs.readdir(realAgentsDir, { withFileTypes: true }).catch(() => [])
      : [];
  for (const entry of agentEntries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    const agentPath = join(realAgentsDir!, entry.name);
    const realAgentPath = await fs.realpath(agentPath).catch(() => null);
    if (!realAgentPath || !isInside(realPluginDir, realAgentPath)) continue;
    const raw = await readRegularFile(realAgentPath, { maxBytes: 32_000, followLink: false });
    if (!raw) continue;
    const fm = parseFrontMatterNameDescription(raw.toString("utf8"));
    components.push({
      kind: "agent",
      name: fm.name ?? entry.name.replace(/\.md$/i, ""),
      ...(fm.description ? { description: fm.description } : {}),
    });
  }

  // 5. Rules (`rules/*.md`)
  const rulesDir = join(pluginDir, "rules");
  const realRulesDir = await fs.realpath(rulesDir).catch(() => null);
  const ruleEntries =
    realRulesDir && isInside(realPluginDir, realRulesDir)
      ? await fs.readdir(realRulesDir, { withFileTypes: true }).catch(() => [])
      : [];
  for (const entry of ruleEntries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.toLowerCase().endsWith(".md")) continue;
    const rulePath = join(realRulesDir!, entry.name);
    const realRulePath = await fs.realpath(rulePath).catch(() => null);
    if (!realRulePath || !isInside(realPluginDir, realRulePath)) continue;
    const stat = await fs.stat(realRulePath).catch(() => null);
    if (!stat?.isFile()) continue;
    components.push({
      kind: "rule",
      name: entry.name.replace(/\.md$/i, ""),
    });
  }

  return { components, mcpConfigServers };
}

async function readInstalledPluginFromDir(input: {
  readonly pluginDir: string;
  readonly scope: "user" | "project";
  readonly removable: boolean;
  readonly enabledStates: ReadonlyMap<string, boolean>;
  readonly projectPluginOverrides?: Readonly<Record<string, boolean>> | undefined;
  readonly importManifest: ParsedImportManifest;
  readonly confineBoundary?: string | undefined;
}): Promise<AntigravityInstalledPluginRecord | null> {
  const realInstallPath = await fs.realpath(input.pluginDir).catch(() => null);
  if (!realInstallPath) return null;
  if (input.confineBoundary && !isInside(input.confineBoundary, realInstallPath)) return null;
  const stat = await fs.stat(realInstallPath).catch(() => null);
  if (!stat?.isDirectory()) return null;

  const manifest = await findPluginManifest(input.pluginDir, realInstallPath);
  if (!manifest) return null;

  const dirName = basename(input.pluginDir);
  const importInfo = input.importManifest.byName.get(dirName);
  const name = optionalText(manifest.doc.name) ?? dirName;
  const displayName = optionalText(manifest.doc.displayName);
  const description = optionalText(manifest.doc.description);
  const version = optionalText(manifest.doc.version) ?? importInfo?.version;
  const developerName = parseAuthorName(manifest.doc.author);
  const websiteUrl = optionalText(manifest.doc.homepage);
  const repositoryUrl = parseRepositoryUrl(manifest.doc.repository);
  const license = optionalText(manifest.doc.license);
  const category = optionalText(manifest.doc.category);
  const keywords = parseKeywords(manifest.doc.keywords);
  const icon = await resolvePluginIcon(
    input.pluginDir,
    realInstallPath,
    optionalText(manifest.doc.logo),
  );
  const manifestDefaultEnabled = manifest.doc.disabled !== true;
  const defaultEnabled = input.enabledStates.get(dirName) ?? manifestDefaultEnabled;
  const projectOverrideValue = input.projectPluginOverrides?.[dirName];
  const hasProjectOverride = projectOverrideValue !== undefined;
  const enabled = hasProjectOverride ? projectOverrideValue : defaultEnabled;
  const marketplaceName =
    importInfo?.source &&
    ANTIGRAVITY_MARKETPLACES.some((marketplace) => marketplace.name === importInfo.source)
      ? importInfo.source
      : undefined;

  const { components, mcpConfigServers } = await scanPluginComponents(
    input.pluginDir,
    realInstallPath,
    manifest.doc,
  );

  const plugin: ProviderExtensionPlugin = {
    id: dirName,
    name: dirName,
    ...(displayName ? { displayName } : name !== dirName ? { displayName: name } : {}),
    ...(description ? { description } : {}),
    enabled,
    installed: true,
    scope: input.scope,
    source:
      marketplaceName ??
      importInfo?.source ??
      (input.scope === "project" ? "Project (.agents/plugins)" : "Antigravity profile"),
    ...(marketplaceName ? { marketplaceName, remoteMarketplaceName: marketplaceName } : {}),
    ...(version ? { version } : {}),
    ...(developerName ? { developerName } : {}),
    ...(category ? { category } : {}),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(keywords ? { keywords } : {}),
    installPath: input.pluginDir,
    ...(importInfo?.installedAt ? { installedAt: importInfo.installedAt } : {}),
    ...(icon.iconUrl ? { iconUrl: icon.iconUrl } : {}),
    ...(icon.iconPath ? { iconPath: icon.iconPath } : {}),
    ...(FEATURED_ANTIGRAVITY_PLUGINS.has(dirName) ? { featured: true } : {}),
    ...(hasProjectOverride ? { projectOverride: true, defaultEnabled } : {}),
  };

  return {
    dirName,
    installPath: input.pluginDir,
    realInstallPath,
    scope: input.scope,
    removable: input.removable,
    plugin,
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(license ? { license } : {}),
    components,
    mcpConfigServers,
  };
}

async function scanPluginsFolder(input: {
  readonly dir: string;
  readonly scope: "user" | "project";
  readonly removable: boolean;
  readonly enabledStates: ReadonlyMap<string, boolean>;
  readonly projectPluginOverrides?: Readonly<Record<string, boolean>> | undefined;
  readonly importManifest: ParsedImportManifest;
  readonly confineBoundary?: string | undefined;
}): Promise<Array<AntigravityInstalledPluginRecord>> {
  if (input.confineBoundary) {
    const realDir = await fs.realpath(input.dir).catch(() => null);
    if (!realDir || !isInside(input.confineBoundary, realDir)) return [];
  }
  const entries = await fs.readdir(input.dir, { withFileTypes: true }).catch(() => []);
  const records: Array<AntigravityInstalledPluginRecord> = [];
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue;
    const pluginDir = join(input.dir, entry.name);
    const record = await readInstalledPluginFromDir({
      pluginDir,
      scope: input.scope,
      removable: input.removable,
      enabledStates: input.enabledStates,
      projectPluginOverrides: input.projectPluginOverrides,
      importManifest: input.importManifest,
      ...(input.confineBoundary ? { confineBoundary: input.confineBoundary } : {}),
    });
    if (record) records.push(record);
  }
  return records;
}

async function scanPluginsManifest(input: {
  readonly manifestPath: string;
  readonly baseDir: string;
  readonly scope: "user" | "project";
  readonly enabledStates: ReadonlyMap<string, boolean>;
  readonly projectPluginOverrides?: Readonly<Record<string, boolean>> | undefined;
  readonly importManifest: ParsedImportManifest;
  readonly confineBoundary?: string | undefined;
  readonly userHome?: string | undefined;
  readonly expandHomeInManifests?: boolean | undefined;
}): Promise<Array<AntigravityInstalledPluginRecord>> {
  const result = await readJsoncFile(
    input.manifestPath,
    input.confineBoundary ? { confineBoundary: input.confineBoundary } : undefined,
  );
  if (result.kind !== "ok") return [];
  const entries = Array.isArray(result.doc.entries) ? result.doc.entries : [];
  const records: Array<AntigravityInstalledPluginRecord> = [];
  for (const rawEntry of entries) {
    if (!isRecord(rawEntry)) continue;
    const entryPath = optionalText(rawEntry.path);
    if (!entryPath) continue;
    const expandedEntryPath =
      input.expandHomeInManifests !== false
        ? expandAntigravityHomePath(entryPath, input.userHome)
        : entryPath;
    const resolvedDir = isAbsolute(expandedEntryPath)
      ? resolve(expandedEntryPath)
      : resolve(input.baseDir, expandedEntryPath);
    const includeOnly = Array.isArray(rawEntry.include_only)
      ? rawEntry.include_only.filter((v): v is string => typeof v === "string")
      : null;
    const exclude = Array.isArray(rawEntry.exclude)
      ? rawEntry.exclude.filter((v): v is string => typeof v === "string")
      : [];
    const direct = await readInstalledPluginFromDir({
      pluginDir: resolvedDir,
      scope: input.scope,
      removable: false,
      enabledStates: input.enabledStates,
      projectPluginOverrides: input.projectPluginOverrides,
      importManifest: input.importManifest,
      ...(input.confineBoundary ? { confineBoundary: input.confineBoundary } : {}),
    });
    if (direct) {
      if (
        (!includeOnly || includeOnly.includes(direct.dirName)) &&
        !exclude.includes(direct.dirName)
      ) {
        records.push(direct);
      }
      continue;
    }
    const children = await scanPluginsFolder({
      dir: resolvedDir,
      scope: input.scope,
      removable: false,
      enabledStates: input.enabledStates,
      projectPluginOverrides: input.projectPluginOverrides,
      importManifest: input.importManifest,
      ...(input.confineBoundary ? { confineBoundary: input.confineBoundary } : {}),
    });
    for (const child of children) {
      if (
        (!includeOnly || includeOnly.includes(child.dirName)) &&
        !exclude.includes(child.dirName)
      ) {
        records.push(child);
      }
    }
  }
  return records;
}

async function listInstalledAntigravityPluginRecords(input: {
  readonly profileDir: string;
  readonly projectCwd?: string | undefined;
  readonly projectBoundary?: string | undefined;
  readonly userHome?: string | undefined;
  readonly expandHomeInManifests?: boolean | undefined;
}): Promise<Array<AntigravityInstalledPluginRecord>> {
  const [enabledStates, importManifest, projectOverrides, realProjectBoundary] = await Promise.all([
    readPluginEnabledStates(input.profileDir),
    readImportManifest(input.profileDir),
    input.projectCwd
      ? readAntigravityProjectOverrides(input.profileDir, input.projectCwd)
      : Promise.resolve(undefined),
    input.projectBoundary
      ? fs.realpath(input.projectBoundary).catch(() => input.projectBoundary)
      : Promise.resolve(undefined),
  ]);
  const projectPluginOverrides = projectOverrides?.plugins;

  const [userPlugins, userManifestPlugins, projectPlugins, projectManifestPlugins] =
    await Promise.all([
      scanPluginsFolder({
        dir: antigravityProfilePluginsDir(input.profileDir),
        scope: "user",
        removable: true,
        enabledStates,
        projectPluginOverrides,
        importManifest,
      }),
      scanPluginsManifest({
        manifestPath: antigravityProfilePluginsManifestPath(input.profileDir),
        baseDir: dirname(antigravityProfilePluginsManifestPath(input.profileDir)),
        scope: "user",
        enabledStates,
        projectPluginOverrides,
        importManifest,
        ...(input.userHome ? { userHome: input.userHome } : {}),
        ...(input.expandHomeInManifests !== undefined
          ? { expandHomeInManifests: input.expandHomeInManifests }
          : {}),
      }),
      input.projectCwd && realProjectBoundary
        ? scanPluginsFolder({
            dir: join(input.projectCwd, ".agents", "plugins"),
            scope: "project",
            removable: false,
            enabledStates,
            projectPluginOverrides,
            importManifest,
            confineBoundary: realProjectBoundary,
          })
        : Promise.resolve([]),
      input.projectCwd && realProjectBoundary
        ? scanPluginsManifest({
            manifestPath: join(input.projectCwd, ".agents", "plugins.json"),
            baseDir: input.projectCwd,
            scope: "project",
            enabledStates,
            projectPluginOverrides,
            importManifest,
            confineBoundary: realProjectBoundary,
            ...(input.userHome ? { userHome: input.userHome } : {}),
            ...(input.expandHomeInManifests !== undefined
              ? { expandHomeInManifests: input.expandHomeInManifests }
              : {}),
          })
        : Promise.resolve([]),
    ]);

  // Project plugins take precedence over user plugins when names collide.
  const byDirName = new Map<string, AntigravityInstalledPluginRecord>();
  for (const record of [
    ...projectPlugins,
    ...projectManifestPlugins,
    ...userPlugins,
    ...userManifestPlugins,
  ]) {
    if (!byDirName.has(record.dirName)) {
      byDirName.set(record.dirName, record);
    }
  }
  return [...byDirName.values()].toSorted((left, right) =>
    left.dirName.localeCompare(right.dirName),
  );
}

export interface AntigravityPluginInventoryResult {
  readonly plugins: Array<ProviderExtensionPlugin>;
  readonly marketplaces: Array<ProviderExtensionMarketplace>;
  readonly pluginCatalogStatus: "ready" | "deferred" | "error";
  readonly installedRecords: Array<AntigravityInstalledPluginRecord>;
  readonly errors: Array<string>;
}

/**
 * Lists installed Antigravity plugins for one profile (and optional project),
 * optionally merging the official and partner marketplace catalogs for Browse.
 */
export async function listAntigravityPlugins(input: {
  readonly profileDir: string;
  readonly projectCwd?: string | undefined;
  readonly projectBoundary?: string | undefined;
  readonly userHome?: string | undefined;
  readonly expandHomeInManifests?: boolean | undefined;
  readonly includeCatalog: boolean;
  readonly fetch?: AntigravityExtensionsFetch | undefined;
}): Promise<AntigravityPluginInventoryResult> {
  const installedRecords = await listInstalledAntigravityPluginRecords({
    profileDir: input.profileDir,
    ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
    ...(input.projectBoundary ? { projectBoundary: input.projectBoundary } : {}),
    ...(input.userHome ? { userHome: input.userHome } : {}),
    ...(input.expandHomeInManifests !== undefined
      ? { expandHomeInManifests: input.expandHomeInManifests }
      : {}),
  });

  const installedByName = new Map(installedRecords.map((record) => [record.dirName, record]));

  if (!input.includeCatalog) {
    const marketplaces: Array<ProviderExtensionMarketplace> = ANTIGRAVITY_MARKETPLACES.map(
      (spec) => ({
        name: spec.name,
        displayName: spec.displayName,
        source: spec.url,
        installedPluginCount: installedRecords.filter(
          (record) => record.plugin.marketplaceName === spec.name,
        ).length,
        remote: true,
        removable: false,
      }),
    );
    return {
      plugins: installedRecords.map((record) => record.plugin),
      marketplaces,
      pluginCatalogStatus: "deferred",
      installedRecords,
      errors: [],
    };
  }

  const catalog = await fetchMarketplaceCatalogs({ fetch: input.fetch });
  const mergedById = new Map<string, ProviderExtensionPlugin>();
  const catalogByName = new Map<string, AntigravityCatalogEntry>();
  for (const entry of catalog.entries) {
    if (!catalogByName.has(entry.name)) {
      catalogByName.set(entry.name, entry);
    }
  }

  // Enrich installed plugins with catalog artwork/metadata when they match a catalog plugin.
  for (const record of installedRecords) {
    const matched = catalogByName.get(record.dirName);
    const enriched: ProviderExtensionPlugin = matched
      ? {
          ...record.plugin,
          displayName: record.plugin.displayName ?? matched.displayName,
          description: record.plugin.description ?? matched.description,
          developerName: record.plugin.developerName ?? matched.developerName,
          websiteUrl: record.plugin.websiteUrl ?? matched.websiteUrl,
          category: record.plugin.category ?? matched.category,
          keywords:
            record.plugin.keywords ?? (matched.keywords ? [...matched.keywords] : undefined),
          iconUrl: record.plugin.iconUrl ?? matched.iconUrl,
          marketplaceName: record.plugin.marketplaceName ?? matched.marketplaceName,
          remoteMarketplaceName: record.plugin.remoteMarketplaceName ?? matched.marketplaceName,
          ...(matched.version && record.plugin.version && matched.version !== record.plugin.version
            ? { availableVersion: matched.version }
            : {}),
        }
      : record.plugin;
    mergedById.set(record.dirName, enriched);
  }

  // Append uninstalled catalog plugins.
  for (const entry of catalog.entries) {
    if (installedByName.has(entry.name)) continue;
    const id = `${entry.name}@${entry.marketplaceName}`;
    if (mergedById.has(id)) continue;
    mergedById.set(id, {
      id,
      name: entry.name,
      ...(entry.displayName ? { displayName: entry.displayName } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      installed: false,
      source: entry.marketplaceName,
      marketplaceName: entry.marketplaceName,
      remoteMarketplaceName: entry.marketplaceName,
      ...(entry.version ? { version: entry.version } : {}),
      ...(entry.developerName ? { developerName: entry.developerName } : {}),
      ...(entry.category ? { category: entry.category } : {}),
      ...(entry.websiteUrl ? { websiteUrl: entry.websiteUrl } : {}),
      ...(entry.keywords ? { keywords: [...entry.keywords] } : {}),
      ...(entry.iconUrl ? { iconUrl: entry.iconUrl } : {}),
      ...(FEATURED_ANTIGRAVITY_PLUGINS.has(entry.name) ? { featured: true } : {}),
    });
  }

  const marketplaces: Array<ProviderExtensionMarketplace> = ANTIGRAVITY_MARKETPLACES.map((spec) => {
    const count = catalog.countByMarketplace.get(spec.name);
    const loadError = catalog.errors.find((err) => err.startsWith(`${spec.displayName}:`));
    return {
      name: spec.name,
      displayName: spec.displayName,
      source: spec.url,
      ...(count !== undefined ? { pluginCount: count } : {}),
      installedPluginCount: installedRecords.filter(
        (record) =>
          record.plugin.marketplaceName === spec.name ||
          catalogByName.get(record.dirName)?.marketplaceName === spec.name,
      ).length,
      remote: true,
      removable: false,
      ...(loadError ? { loadError } : {}),
    };
  });

  const allFailed = catalog.errors.length === ANTIGRAVITY_MARKETPLACES.length;
  return {
    plugins: [...mergedById.values()].toSorted((left, right) =>
      left.name.localeCompare(right.name),
    ),
    marketplaces,
    pluginCatalogStatus: allFailed ? "error" : "ready",
    installedRecords,
    errors: [...catalog.errors],
  };
}

/** Links Antigravity plugin-bundled skills to their owning plugin so Skills groups them cleanly. */
export function annotateAntigravityPluginSkills(
  skills: ReadonlyArray<ProviderExtensionSkill>,
  installedRecords: ReadonlyArray<AntigravityInstalledPluginRecord>,
): Array<ProviderExtensionSkill> {
  if (skills.length === 0 || installedRecords.length === 0) return [...skills];
  const pluginSkillRoots = installedRecords.map((record) => ({
    record,
    realPrefix: `${normalizedPathKey(join(record.realInstallPath, "skills"))}/`,
    pathPrefix: `${normalizedPathKey(join(record.installPath, "skills"))}/`,
  }));

  return skills.map((skill) => {
    if (skill.bundleId) return skill;
    const skillKey = normalizedPathKey(skill.path);
    const resolvedKey = skill.resolvedPath ? normalizedPathKey(skill.resolvedPath) : skillKey;
    const match = pluginSkillRoots.find(
      (entry) =>
        skillKey.startsWith(entry.pathPrefix) ||
        skillKey.startsWith(entry.realPrefix) ||
        resolvedKey.startsWith(entry.realPrefix),
    );
    if (!match) return skill;
    return {
      ...skill,
      bundleId: match.record.plugin.id,
      bundleName: match.record.plugin.name,
      ...(match.record.plugin.displayName
        ? { bundleDisplayName: match.record.plugin.displayName }
        : {}),
      source: `${match.record.plugin.displayName ?? match.record.plugin.name} plugin`,
    };
  });
}

export async function readAntigravityPluginDetail(input: {
  readonly profileDir: string;
  readonly projectCwd?: string | undefined;
  readonly projectBoundary?: string | undefined;
  readonly userHome?: string | undefined;
  readonly expandHomeInManifests?: boolean | undefined;
  readonly pluginName: string;
  readonly remoteMarketplaceName?: string | undefined;
  readonly fetch?: AntigravityExtensionsFetch | undefined;
}): Promise<ProviderExtensionPluginDetail> {
  const dirName = normalizePluginDirName(input.pluginName);
  const installedRecords = await listInstalledAntigravityPluginRecords({
    profileDir: input.profileDir,
    ...(input.projectCwd ? { projectCwd: input.projectCwd } : {}),
    ...(input.projectBoundary ? { projectBoundary: input.projectBoundary } : {}),
    ...(input.userHome ? { userHome: input.userHome } : {}),
    ...(input.expandHomeInManifests !== undefined
      ? { expandHomeInManifests: input.expandHomeInManifests }
      : {}),
  });
  const installed = installedRecords.find((record) => record.dirName === dirName);
  if (installed) {
    return {
      pluginId: installed.plugin.id,
      name: installed.plugin.name,
      ...(installed.plugin.displayName ? { displayName: installed.plugin.displayName } : {}),
      ...(installed.plugin.description ? { description: installed.plugin.description } : {}),
      ...(installed.plugin.version ? { version: installed.plugin.version } : {}),
      ...(installed.plugin.developerName ? { developerName: installed.plugin.developerName } : {}),
      ...(installed.plugin.websiteUrl ? { websiteUrl: installed.plugin.websiteUrl } : {}),
      ...(installed.repositoryUrl ? { repositoryUrl: installed.repositoryUrl } : {}),
      ...(installed.license ? { license: installed.license } : {}),
      ...(installed.plugin.marketplaceName
        ? { marketplaceName: installed.plugin.marketplaceName }
        : {}),
      components: [...installed.components],
    };
  }

  const catalog = await fetchMarketplaceCatalogs({ fetch: input.fetch });
  const matched =
    catalog.entries.find(
      (entry) =>
        entry.name === dirName &&
        (!input.remoteMarketplaceName || entry.marketplaceName === input.remoteMarketplaceName),
    ) ?? catalog.entries.find((entry) => entry.name === dirName);
  if (!matched) {
    throw new Error(`Plugin "${input.pluginName}" was not found.`);
  }
  return {
    pluginId: `${matched.name}@${matched.marketplaceName}`,
    name: matched.name,
    ...(matched.displayName ? { displayName: matched.displayName } : {}),
    ...(matched.description ? { description: matched.description } : {}),
    ...(matched.version ? { version: matched.version } : {}),
    ...(matched.developerName ? { developerName: matched.developerName } : {}),
    ...(matched.websiteUrl ? { websiteUrl: matched.websiteUrl } : {}),
    ...(matched.repositoryUrl ? { repositoryUrl: matched.repositoryUrl } : {}),
    ...(matched.license ? { license: matched.license } : {}),
    marketplaceName: matched.marketplaceName,
    components: [],
  };
}

export async function setAntigravityPluginEnabled(input: {
  readonly profileDir: string;
  readonly pluginId: string;
  readonly enabled: boolean;
  readonly projectCwd?: string | undefined;
  readonly projectBoundary?: string | undefined;
  readonly userHome?: string | undefined;
  readonly expandHomeInManifests?: boolean | undefined;
  readonly overrideMode?: ProviderExtensionOverrideMode | undefined;
}): Promise<{ readonly effectiveEnabled: boolean }> {
  const dirName = normalizePluginDirName(input.pluginId);
  if (!isSafeAntigravityEntryName(dirName)) {
    throw new Error(`Invalid Antigravity plugin name: ${input.pluginId}`);
  }
  const projectCwd = optionalText(input.projectCwd);
  const useProjectOverride =
    input.overrideMode === "clearProject" ||
    input.overrideMode === "project" ||
    (projectCwd !== undefined && input.overrideMode !== "global");
  if (useProjectOverride) {
    if (!projectCwd) {
      throw new Error("A project path is required to update a project plugin override.");
    }
    const projectBoundary =
      input.projectBoundary ?? (await fs.realpath(projectCwd).catch(() => projectCwd));
    const installed = await listInstalledAntigravityPluginRecords({
      profileDir: input.profileDir,
      projectCwd,
      projectBoundary,
      ...(input.userHome ? { userHome: input.userHome } : {}),
      ...(input.expandHomeInManifests !== undefined
        ? { expandHomeInManifests: input.expandHomeInManifests }
        : {}),
    });
    const matched = installed.find((record) => record.plugin.id === dirName);
    let defaultEnabled: boolean;
    if (matched) {
      defaultEnabled = matched.plugin.defaultEnabled ?? matched.plugin.enabled ?? true;
    } else {
      const enabledStates = await readPluginEnabledStates(input.profileDir);
      defaultEnabled = enabledStates.get(dirName) ?? true;
    }
    return setAntigravityProjectPluginOverride({
      profileDir: input.profileDir,
      cwd: projectCwd,
      pluginId: dirName,
      enabled: input.overrideMode === "clearProject" ? null : input.enabled,
      defaultEnabled,
    });
  }
  return enqueueProfileWrite(input.profileDir, async () => {
    const configPath = antigravityProfileConfigPath(input.profileDir);
    const existing = await readJsoncFile(configPath);
    if (existing.kind === "error") throw new Error(existing.message);
    const doc: Record<string, unknown> = existing.kind === "ok" ? { ...existing.doc } : {};
    const existingPlugins = isRecord(doc.plugins) ? { ...doc.plugins } : {};
    const currentEntry = isRecord(existingPlugins[dirName]) ? { ...existingPlugins[dirName] } : {};
    existingPlugins[dirName] = { ...currentEntry, enabled: input.enabled };
    doc.plugins = existingPlugins;
    await writeProfileJsonAtomic(input.profileDir, ["config", "config.json"], doc);
    return { effectiveEnabled: input.enabled };
  });
}

async function resolveAntigravityCliExecutable(input: {
  readonly binaryPath?: string | undefined;
  readonly stateDir?: string | undefined;
}): Promise<string> {
  const custom = optionalText(input.binaryPath);
  if (custom) return custom;
  if (input.stateDir) {
    const assetKey = antigravityAssetKey(process.platform, process.arch);
    if (assetKey) {
      const root = join(input.stateDir, "tools", "agy", assetKey);
      const activeRaw = await readRegularFile(join(root, "active.json"), {
        maxBytes: 16_384,
        followLink: false,
      });
      if (activeRaw) {
        try {
          const active = JSON.parse(activeRaw.toString("utf8")) as {
            readonly releaseId?: unknown;
          };
          if (typeof active.releaseId === "string" && active.releaseId.length > 0) {
            const versionDir = join(root, "versions", active.releaseId);
            const markerRaw = await readRegularFile(join(versionDir, ".install-complete.json"), {
              maxBytes: 16_384,
              followLink: false,
            });
            if (markerRaw) {
              const marker = JSON.parse(markerRaw.toString("utf8")) as {
                readonly executable?: { readonly name?: unknown };
              };
              if (typeof marker.executable?.name === "string") {
                const candidate = join(versionDir, marker.executable.name);
                const stat = await fs.stat(candidate).catch(() => null);
                if (stat?.isFile()) return candidate;
              }
            }
          }
        } catch {
          // Fall through to PATH lookup.
        }
      }
    }
  }
  return "agy";
}

async function downloadVerifiedPluginArchive(input: {
  readonly url: string;
  readonly expectedSha256: string;
  readonly destination: string;
  readonly fetch: AntigravityExtensionsFetch;
}): Promise<void> {
  if (!SHA256_HEX_PATTERN.test(input.expectedSha256)) {
    throw new Error("Plugin archive has an invalid SHA-256 digest.");
  }
  const parsedUrl = new URL(input.url);
  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== ANTIGRAVITY_CATALOG_HOST) {
    throw new Error(`Refusing to download plugin archive from host ${parsedUrl.hostname}.`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ARCHIVE_DOWNLOAD_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await input.fetch(input.url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Failed to download plugin archive (HTTP ${response.status}).`);
    }
    const reader = response.body?.getReader();
    const hash = createHash("sha256");
    const chunks: Array<Uint8Array> = [];
    let totalBytes = 0;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_PLUGIN_ARCHIVE_BYTES) {
            throw new Error("Plugin archive exceeded the 64 MB size limit.");
          }
          hash.update(value);
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      if (buffer.byteLength > MAX_PLUGIN_ARCHIVE_BYTES) {
        throw new Error("Plugin archive exceeded the 64 MB size limit.");
      }
      hash.update(buffer);
      chunks.push(buffer);
    }

    const actualSha256 = hash.digest("hex");
    if (actualSha256.toLowerCase() !== input.expectedSha256.toLowerCase()) {
      throw new Error("Downloaded plugin archive failed SHA-256 verification.");
    }
    await fs.writeFile(input.destination, Buffer.concat(chunks), { mode: 0o600 });
  } finally {
    clearTimeout(timer);
  }
}

async function locateExtractedPluginRoot(extractDir: string): Promise<string> {
  const realExtractDir = await fs.realpath(extractDir);
  if (await findPluginManifest(extractDir, realExtractDir)) return extractDir;
  const entries = await fs.readdir(extractDir, { withFileTypes: true });
  const visible = entries.filter(
    (entry) => !entry.name.startsWith(".") && entry.name !== "__MACOSX",
  );
  if (visible.length === 1 && visible[0]?.isDirectory()) {
    const nested = join(extractDir, visible[0].name);
    if (await findPluginManifest(nested, realExtractDir)) return nested;
  }
  throw new Error("Plugin archive did not contain a valid plugin.json manifest.");
}

async function recordImportManifestEntry(
  profileDir: string,
  pluginName: string,
  meta: { readonly source: string; readonly version?: string | undefined },
): Promise<void> {
  const manifestPath = antigravityProfileImportManifestPath(profileDir);
  const existing = await readJsoncFile(manifestPath);
  const doc: Record<string, unknown> = existing.kind === "ok" ? { ...existing.doc } : {};
  const plugins = isRecord(doc.plugins) ? { ...doc.plugins } : {};
  plugins[pluginName] = {
    source: meta.source,
    ...(meta.version ? { version: meta.version } : {}),
    installedAt: new Date().toISOString(),
  };
  doc.plugins = plugins;
  await writeProfileJsonAtomic(profileDir, ["config", "import_manifest.json"], doc);
}

async function removeImportManifestEntry(profileDir: string, pluginName: string): Promise<void> {
  const manifestPath = antigravityProfileImportManifestPath(profileDir);
  const existing = await readJsoncFile(manifestPath);
  if (existing.kind !== "ok") return;
  const doc: Record<string, unknown> = { ...existing.doc };
  let changed = false;
  if (isRecord(doc.plugins) && pluginName in doc.plugins) {
    const nextPlugins = { ...doc.plugins };
    delete nextPlugins[pluginName];
    doc.plugins = nextPlugins;
    changed = true;
  } else if (pluginName in doc) {
    delete doc[pluginName];
    changed = true;
  }
  if (changed) {
    await writeProfileJsonAtomic(profileDir, ["config", "import_manifest.json"], doc);
  }
}

/**
 * Terminates a detached child process and its process group/tree cleanly, escalating from
 * SIGTERM to SIGKILL if needed on POSIX or invoking `taskkill /PID <pid> /T /F` on Windows,
 * and waits until the child has exited (capped at 3s).
 */
export function terminateAntigravityChildProcessGroup(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  const pid = child.pid;
  const sendSignal = (signal: NodeJS.Signals) => {
    if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
      try {
        execFile(
          resolveWindowsSystemExecutable("taskkill.exe"),
          ["/PID", String(pid), "/T", "/F"],
          { timeout: 3_000, windowsHide: true },
          () => {},
        );
      } catch {
        // Fall through to direct child.kill below.
      }
    } else if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall back to signaling the direct child if its group already exited.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Ignore already-exited child.
    }
  };

  return new Promise<void>((resolvePromise) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(escalateTimer);
      clearTimeout(capTimer);
      resolvePromise();
    };
    child.once("close", finish);
    child.once("exit", finish);
    sendSignal("SIGTERM");
    const escalateTimer = setTimeout(() => {
      sendSignal("SIGKILL");
    }, 1_500);
    escalateTimer.unref?.();
    const capTimer = setTimeout(finish, 3_000);
    capTimer.unref?.();
  });
}

/**
 * Runs `antigravity plugin install <source>` against an isolated profile by creating
 * a temporary fake `HOME` whose `.gemini` links to `profileDir`, because standalone
 * `agy plugin` subcommands ignore `GEMINI_HOME`.
 */
async function runAntigravityCliPluginInstall(input: {
  readonly executable: string;
  readonly profileDir: string;
  readonly tempRoot: string;
  readonly source: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<string> {
  await fs.mkdir(input.profileDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(input.tempRoot, { recursive: true, mode: 0o700 });
  const fakeHome = join(input.tempRoot, `plugin-home-${randomBytes(4).toString("hex")}`);
  await fs.mkdir(fakeHome, { recursive: true, mode: 0o700 });
  try {
    await fs.symlink(
      input.profileDir,
      join(fakeHome, ".gemini"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const childEnv: NodeJS.ProcessEnv = {
      ...input.env,
      HOME: fakeHome,
      ...(process.platform === "win32" ? { USERPROFILE: fakeHome } : {}),
      GEMINI_HOME: input.profileDir,
      ...ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    };

    return await new Promise<string>((resolvePromise, rejectPromise) => {
      const child = spawn(input.executable, ["plugin", "install", input.source], {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const timer = setTimeout(() => {
        timedOut = true;
        void terminateAntigravityChildProcessGroup(child).then(() => {
          rejectPromise(new Error("Antigravity plugin install timed out."));
        });
      }, CLI_INSTALL_TIMEOUT_MS);
      timer.unref?.();
      child.on("error", (error) => {
        clearTimeout(timer);
        if (!timedOut) rejectPromise(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) return;
        if (code === 0) {
          resolvePromise(stdout.trim() || stderr.trim());
        } else {
          rejectPromise(
            new Error(
              stderr.trim() || stdout.trim() || `Antigravity plugin install failed (exit ${code}).`,
            ),
          );
        }
      });
    });
  } finally {
    await fs.rm(fakeHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function installAntigravityPlugin(input: {
  readonly profileDir: string;
  readonly tempRoot: string;
  readonly stateDir?: string | undefined;
  readonly binaryPath?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly pluginName: string;
  readonly source?: string | undefined;
  readonly remoteMarketplaceName?: string | undefined;
  readonly fetch?: AntigravityExtensionsFetch | undefined;
}): Promise<{ readonly pluginName: string }> {
  const directSource = optionalText(input.source);
  const rawName = input.pluginName.trim();
  const isDirectSource =
    directSource !== undefined ||
    /^https?:\/\//i.test(rawName) ||
    rawName.startsWith("/") ||
    rawName.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/.test(rawName);

  if (isDirectSource) {
    const sourceTarget = directSource ?? rawName;
    return enqueueProfileWrite(input.profileDir, async () => {
      const executable = await resolveAntigravityCliExecutable({
        binaryPath: input.binaryPath,
        stateDir: input.stateDir,
      });
      await runAntigravityCliPluginInstall({
        executable,
        profileDir: input.profileDir,
        tempRoot: input.tempRoot,
        source: sourceTarget,
        env: input.env,
      });
      return { pluginName: normalizePluginDirName(rawName) };
    });
  }

  const targetName = normalizePluginDirName(rawName);
  if (!isSafeAntigravityEntryName(targetName)) {
    throw new Error(`Invalid Antigravity plugin name: ${input.pluginName}`);
  }

  const catalog = await fetchMarketplaceCatalogs({ fetch: input.fetch });
  const entry =
    catalog.entries.find(
      (candidate) =>
        candidate.name === targetName &&
        (!input.remoteMarketplaceName || candidate.marketplaceName === input.remoteMarketplaceName),
    ) ?? catalog.entries.find((candidate) => candidate.name === targetName);

  if (!entry || !entry.archiveUrl || !entry.archiveSha256) {
    throw new Error(`Plugin "${targetName}" was not found in the Antigravity plugin marketplaces.`);
  }

  return enqueueProfileWrite(input.profileDir, async () => {
    const pluginsDir = await ensureSafeProfileTarget(input.profileDir, ["config", "plugins"]);
    await fs.mkdir(pluginsDir, { recursive: true, mode: 0o700 });
    const stagingDir = join(
      input.profileDir,
      "config",
      `.plugin-install-${randomBytes(4).toString("hex")}`,
    );
    const archivePath = join(stagingDir, "plugin.zip");
    const extractDir = join(stagingDir, "unpacked");
    await fs.mkdir(extractDir, { recursive: true, mode: 0o700 });

    try {
      await downloadVerifiedPluginArchive({
        url: entry.archiveUrl!,
        expectedSha256: entry.archiveSha256!,
        destination: archivePath,
        fetch: input.fetch ?? defaultCatalogFetch,
      });
      try {
        await extractArchive({
          archivePath,
          kind: "zip",
          outDir: extractDir,
          limits: {
            maxBytes: MAX_PLUGIN_EXTRACTED_BYTES,
            maxEntries: MAX_PLUGIN_EXTRACTED_ENTRIES,
          },
        });
      } catch (error) {
        if (error instanceof ArchiveError) {
          throw new Error(`Plugin archive is unsafe or malformed: ${error.message}`, {
            cause: error,
          });
        }
        throw error;
      }

      const pluginRoot = await locateExtractedPluginRoot(extractDir);
      const targetDir = join(pluginsDir, targetName);
      const backupDir = join(stagingDir, `previous-${randomBytes(4).toString("hex")}`);
      const existingStat = await fs.lstat(targetDir).catch(() => null);
      if (existingStat) {
        await fs.rename(targetDir, backupDir);
      }
      try {
        await fs.rename(pluginRoot, targetDir);
      } catch (error) {
        if (existingStat) {
          await fs.rename(backupDir, targetDir).catch(() => undefined);
        }
        throw error;
      }

      await recordImportManifestEntry(input.profileDir, targetName, {
        source: entry.marketplaceName,
        version: entry.version,
      });

      // Clear any stale disabled override when freshly installing from the catalog.
      const configPath = antigravityProfileConfigPath(input.profileDir);
      const configResult = await readJsoncFile(configPath);
      if (configResult.kind === "ok" && isRecord(configResult.doc.plugins)) {
        const pluginsMap = { ...configResult.doc.plugins };
        if (targetName in pluginsMap) {
          delete pluginsMap[targetName];
          await writeProfileJsonAtomic(input.profileDir, ["config", "config.json"], {
            ...configResult.doc,
            plugins: pluginsMap,
          });
        }
      }

      return { pluginName: targetName };
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

export async function uninstallAntigravityPlugin(input: {
  readonly profileDir: string;
  readonly pluginId: string;
}): Promise<{ readonly uninstalled: boolean }> {
  const dirName = normalizePluginDirName(input.pluginId);
  if (!isSafeAntigravityEntryName(dirName)) {
    throw new Error(`Invalid Antigravity plugin name: ${input.pluginId}`);
  }
  return enqueueProfileWrite(input.profileDir, async () => {
    const realProfile = await fs.realpath(input.profileDir).catch(() => null);
    if (!realProfile) {
      throw new Error(`Antigravity profile directory does not exist: ${input.profileDir}`);
    }
    const configDir = join(input.profileDir, "config");
    const configLstat = await fs.lstat(configDir).catch(() => null);
    if (!configLstat || configLstat.isSymbolicLink() || !configLstat.isDirectory()) {
      throw new Error(`Refusing to uninstall plugin through non-directory path: ${configDir}`);
    }
    const pluginsDir = antigravityProfilePluginsDir(input.profileDir);
    const pluginsLstat = await fs.lstat(pluginsDir).catch(() => null);
    if (!pluginsLstat || pluginsLstat.isSymbolicLink() || !pluginsLstat.isDirectory()) {
      throw new Error(`Refusing to uninstall plugin through non-directory path: ${pluginsDir}`);
    }
    const realPluginsDir = await fs.realpath(pluginsDir);
    if (realPluginsDir !== join(realProfile, "config", "plugins")) {
      throw new Error(`Refusing to uninstall plugin outside Antigravity profile: ${pluginsDir}`);
    }

    const target = join(pluginsDir, dirName);
    const targetLstat = await fs.lstat(target).catch(() => null);
    if (!targetLstat) {
      throw new Error(
        `Plugin "${dirName}" is not installed in this Antigravity profile (project plugins must be removed from the repository).`,
      );
    }
    const realParent = await fs.realpath(dirname(target));
    if (realParent !== realPluginsDir) {
      throw new Error(`Refusing to uninstall plugin outside profile plugins folder: ${target}`);
    }
    if (targetLstat.isSymbolicLink()) {
      try {
        await fs.unlink(target);
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? (error as { readonly code?: unknown }).code
            : undefined;
        if (process.platform === "win32" && (code === "EPERM" || code === "EISDIR")) {
          await fs.rmdir(target);
        } else {
          throw error;
        }
      }
    } else {
      await fs.rm(target, { recursive: true, force: true });
    }

    const configPath = antigravityProfileConfigPath(input.profileDir);
    const configResult = await readJsoncFile(configPath);
    if (configResult.kind === "ok" && isRecord(configResult.doc.plugins)) {
      const nextPlugins = { ...configResult.doc.plugins };
      if (dirName in nextPlugins) {
        delete nextPlugins[dirName];
        await writeProfileJsonAtomic(input.profileDir, ["config", "config.json"], {
          ...configResult.doc,
          plugins: nextPlugins,
        });
      }
    }
    await removeImportManifestEntry(input.profileDir, dirName);
    return { uninstalled: true };
  });
}

export async function refreshAntigravityPluginCatalog(options?: {
  readonly fetch?: AntigravityExtensionsFetch | undefined;
}): Promise<{
  readonly refreshed: boolean;
  readonly refreshedMarketplaces: Array<string>;
  readonly errors: Array<string>;
}> {
  invalidateAntigravityPluginCatalogCache();
  const catalog = await fetchMarketplaceCatalogs({
    fetch: options?.fetch,
    forceRefresh: true,
  });
  const refreshedMarketplaces = ANTIGRAVITY_MARKETPLACES.filter((spec) =>
    catalog.countByMarketplace.has(spec.name),
  ).map((spec) => spec.name);
  return {
    refreshed: catalog.errors.length === 0,
    refreshedMarketplaces,
    errors: [...catalog.errors],
  };
}

// ── Antigravity MCP Connections ──────────────────────────────────────

function parseStringListField(raw: unknown): Array<string> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = optionalText(item);
    if (trimmed) seen.add(trimmed);
  }
  return [...seen].toSorted();
}

function parseAntigravityMcpToolPolicies(rawEntry: Record<string, unknown>): {
  readonly eagerTools: Array<string>;
  readonly enabledTools: Array<string>;
  readonly disabledTools: Array<string>;
} {
  const enabledTools = parseStringListField(rawEntry.enabledTools);
  const disabledSet = new Set<string>(parseStringListField(rawEntry.disabledTools));
  const eagerSet = new Set<string>();
  if (isRecord(rawEntry.tools)) {
    for (const [rawToolName, rawToolConfig] of Object.entries(rawEntry.tools)) {
      const toolName = optionalText(rawToolName);
      if (!toolName || !isRecord(rawToolConfig)) continue;
      if (rawToolConfig.eager === true) {
        eagerSet.add(toolName);
      }
      if (rawToolConfig.disabled === true) {
        disabledSet.add(toolName);
      }
    }
  }
  return {
    eagerTools: [...eagerSet].toSorted(),
    enabledTools,
    disabledTools: [...disabledSet].toSorted(),
  };
}

const RESERVED_THREADLINES_MCP_SERVER_NAMES = new Set<string>([
  BROWSER_MCP_SERVER_NAME.toLowerCase(),
  ROOM_MCP_SERVER_NAME.toLowerCase(),
  PAGES_MCP_SERVER_NAME.toLowerCase(),
  COMMANDS_MCP_SERVER_NAME.toLowerCase(),
  DEVICE_MCP_SERVER_NAME.toLowerCase(),
  COMPUTER_MCP_SERVER_NAME.toLowerCase(),
]);

/**
 * Checks whether a user-managed Antigravity MCP server entry can be attached
 * synchronously over ACP `session/new` (`loadBeforeFirstTurn`).
 */
export function evaluateAntigravityMcpPreloadEligibility(input: {
  readonly name: string;
  readonly rawEntry: Record<string, unknown>;
  readonly profileDir: string;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
}): { readonly eligible: true } | { readonly eligible: false; readonly reason: string } {
  const normalizedName = input.name.trim().toLowerCase();
  if (!normalizedName || RESERVED_THREADLINES_MCP_SERVER_NAMES.has(normalizedName)) {
    return {
      eligible: false,
      reason:
        "Connections using a reserved Threadlines server name cannot load before the first turn.",
    };
  }
  const mcpRemote = detectMcpRemoteEntry(input.rawEntry, input.profileDir, input.runtimeEnv);
  if (mcpRemote) {
    return { eligible: true };
  }
  const url = optionalText(input.rawEntry.serverUrl) ?? optionalText(input.rawEntry.url);
  if (url) {
    if (input.rawEntry.authProviderType === "google_credentials") {
      return {
        eligible: false,
        reason: "Google ADC connections cannot load before the first turn over ACP.",
      };
    }
    return { eligible: true };
  }
  const command = optionalText(input.rawEntry.command);
  if (command) {
    if (optionalText(input.rawEntry.cwd)) {
      return {
        eligible: false,
        reason:
          "Stdio connections with a custom working directory cannot load before the first turn over ACP.",
      };
    }
    return { eligible: true };
  }
  return {
    eligible: false,
    reason: "Connection is missing a supported HTTP or stdio transport configuration.",
  };
}

function parseAntigravityMcpConfigEntry(input: {
  readonly name: string;
  readonly configuredName?: string | undefined;
  readonly rawEntry: Record<string, unknown>;
  readonly origin: NonNullable<ProviderExtensionMcpServer["origin"]>;
  readonly configPath: string;
  readonly canManage: boolean;
  readonly profileDir: string;
  readonly projectOverrideEnabled?: boolean | undefined;
  readonly preloadEnabled?: boolean | undefined;
}): Promise<ProviderExtensionMcpServer> {
  return (async () => {
    const defaultEnabled = input.rawEntry.disabled !== true;
    const hasProjectOverride = input.projectOverrideEnabled !== undefined;
    const effectiveEnabled = hasProjectOverride ? input.projectOverrideEnabled! : defaultEnabled;
    const disabled = !effectiveEnabled;
    const overrideFields = hasProjectOverride
      ? { projectOverride: true as const, defaultEnabled }
      : {};
    const preloadEligibility = input.canManage
      ? evaluateAntigravityMcpPreloadEligibility({
          name: input.name,
          rawEntry: input.rawEntry,
          profileDir: input.profileDir,
        })
      : { eligible: false as const, reason: "" };
    const preloadFields = preloadEligibility.eligible
      ? {
          canLoadBeforeFirstTurn: true as const,
          ...(input.preloadEnabled === true ? { loadBeforeFirstTurn: true as const } : {}),
        }
      : {};
    const timeoutSeconds =
      typeof input.rawEntry.timeoutSeconds === "number" &&
      Number.isInteger(input.rawEntry.timeoutSeconds)
        ? input.rawEntry.timeoutSeconds
        : undefined;
    const cachedToolName = input.configuredName ?? input.name;
    const cachedTools = await readCachedMcpTools(input.profileDir, cachedToolName);
    const toolDefinitions = cachedTools.tools;
    const tools = toolDefinitions.map((tool) => tool.name);
    const toolPolicies = parseAntigravityMcpToolPolicies(input.rawEntry);
    const sharedToolFields = {
      ...(tools.length > 0 ? { tools } : {}),
      ...(toolDefinitions.length > 0 ? { toolDefinitions } : {}),
      ...(toolPolicies.eagerTools.length > 0 ? { eagerTools: toolPolicies.eagerTools } : {}),
      ...(toolPolicies.enabledTools.length > 0 ? { enabledTools: toolPolicies.enabledTools } : {}),
      ...(toolPolicies.disabledTools.length > 0
        ? { disabledTools: toolPolicies.disabledTools }
        : {}),
      ...(cachedTools.truncated ? { toolDefinitionsTruncated: true } : {}),
      toolCount: tools.length,
      resourceCount: 0,
    };

    const mcpRemote = detectMcpRemoteEntry(input.rawEntry, input.profileDir);
    if (mcpRemote) {
      const hasTokens = await hasAntigravityMcpRemoteTokens(input.profileDir, mcpRemote.urlHash);
      const headerKeys = Object.keys(mcpRemote.headers).toSorted();
      const config: ProviderExtensionMcpServerConfigSummary = {
        mode: "oauth",
        url: mcpRemote.url,
        ...(headerKeys.length > 0 ? { headerKeys } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      };
      return {
        name: input.name,
        ...(input.configuredName && input.configuredName !== input.name
          ? { configuredName: input.configuredName }
          : {}),
        origin: input.origin,
        enabled: effectiveEnabled,
        canToggle: input.canManage,
        canEdit: input.canManage,
        ...overrideFields,
        ...preloadFields,
        configPath: input.configPath,
        config,
        transport: "oauth (mcp-remote)",
        authStatus: hasTokens ? "OAuth" : "Not logged in",
        status: disabled
          ? "Disabled"
          : !hasTokens
            ? "Needs auth"
            : tools.length > 0
              ? "Ready"
              : "Configured",
        detail: mcpRemote.url,
        ...sharedToolFields,
      };
    }

    const url = optionalText(input.rawEntry.serverUrl) ?? optionalText(input.rawEntry.url);
    if (url) {
      const rawHeaders = isRecord(input.rawEntry.headers) ? input.rawEntry.headers : {};
      const headerKeys = Object.keys(rawHeaders)
        .map((key) => key.trim())
        .filter((key) => key.length > 0)
        .toSorted();
      const authProviderType: ProviderExtensionMcpServerAuthProviderType | undefined =
        input.rawEntry.authProviderType === "google_credentials" ? "google_credentials" : undefined;
      const config: ProviderExtensionMcpServerConfigSummary = {
        mode: "http",
        url,
        ...(headerKeys.length > 0 ? { headerKeys } : {}),
        ...(authProviderType ? { authProviderType } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      };
      const authStatus = authProviderType
        ? "Google ADC"
        : headerKeys.length > 0
          ? "Custom headers"
          : "No auth required";
      return {
        name: input.name,
        ...(input.configuredName && input.configuredName !== input.name
          ? { configuredName: input.configuredName }
          : {}),
        origin: input.origin,
        enabled: effectiveEnabled,
        canToggle: input.canManage,
        canEdit: input.canManage,
        ...overrideFields,
        ...preloadFields,
        configPath: input.configPath,
        config,
        transport: "http",
        authStatus,
        status: disabled ? "Disabled" : tools.length > 0 ? "Ready" : "Configured",
        detail: url,
        ...sharedToolFields,
      };
    }

    const command = optionalText(input.rawEntry.command);
    const args = Array.isArray(input.rawEntry.args)
      ? input.rawEntry.args.filter((value): value is string => typeof value === "string")
      : [];
    const cwd = optionalText(input.rawEntry.cwd);
    const rawEnv = isRecord(input.rawEntry.env) ? input.rawEntry.env : {};
    const envKeys = Object.keys(rawEnv)
      .map((key) => key.trim())
      .filter((key) => key.length > 0)
      .toSorted();
    const config: ProviderExtensionMcpServerConfigSummary | undefined = command
      ? {
          mode: "stdio",
          command,
          ...(args.length > 0 ? { args } : {}),
          ...(cwd ? { cwd } : {}),
          ...(envKeys.length > 0 ? { envKeys } : {}),
          ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        }
      : undefined;
    const detail = command
      ? [command, ...redactMcpRemoteArgsForDisplay(args)].join(" ")
      : undefined;
    return {
      name: input.name,
      ...(input.configuredName && input.configuredName !== input.name
        ? { configuredName: input.configuredName }
        : {}),
      origin: input.origin,
      enabled: effectiveEnabled,
      canToggle: input.canManage,
      canEdit: input.canManage,
      ...overrideFields,
      ...preloadFields,
      configPath: input.configPath,
      ...(config ? { config } : {}),
      ...(command ? { transport: "stdio" } : {}),
      status: disabled ? "Disabled" : tools.length > 0 ? "Ready" : "Configured",
      ...(detail ? { detail } : {}),
      ...sharedToolFields,
    };
  })();
}

export async function listAntigravityMcpServers(input: {
  readonly profileDir: string;
  readonly projectCwd?: string | undefined;
  readonly projectBoundary?: string | undefined;
  readonly installedPlugins: ReadonlyArray<AntigravityInstalledPluginRecord>;
}): Promise<{
  readonly servers: Array<ProviderExtensionMcpServer>;
  readonly errors: Array<string>;
}> {
  const userConfigPath = antigravityProfileMcpConfigPath(input.profileDir);
  const projectConfigPath =
    input.projectCwd && input.projectBoundary
      ? join(input.projectCwd, ".agents", "mcp_config.json")
      : undefined;

  const [userResult, projectResult, projectOverrides, preloadedServers] = await Promise.all([
    readJsoncFile(userConfigPath),
    projectConfigPath
      ? readJsoncFile(projectConfigPath, { confineBoundary: input.projectBoundary })
      : Promise.resolve({ kind: "missing" as const }),
    input.projectCwd
      ? readAntigravityProjectOverrides(input.profileDir, input.projectCwd)
      : Promise.resolve(undefined),
    readAntigravityPreloadMcpServers(input.profileDir),
  ]);
  const projectMcpOverrides = projectOverrides?.mcpServers;

  const errors: Array<string> = [];
  const entries: Array<Promise<ProviderExtensionMcpServer>> = [];

  if (projectResult.kind === "ok") {
    const serversMap = isRecord(projectResult.doc.mcpServers) ? projectResult.doc.mcpServers : {};
    for (const [rawName, rawEntry] of Object.entries(serversMap)) {
      const name = optionalText(rawName);
      if (!name || !isRecord(rawEntry)) continue;
      entries.push(
        parseAntigravityMcpConfigEntry({
          name,
          rawEntry,
          origin: { kind: "project" },
          configPath: projectConfigPath!,
          canManage: false,
          profileDir: input.profileDir,
        }),
      );
    }
  } else if (projectResult.kind === "error" || projectResult.kind === "unsafe") {
    errors.push(projectResult.message);
  }

  if (userResult.kind === "ok") {
    const serversMap = isRecord(userResult.doc.mcpServers) ? userResult.doc.mcpServers : {};
    for (const [rawName, rawEntry] of Object.entries(serversMap)) {
      const name = optionalText(rawName);
      if (!name || !isRecord(rawEntry)) continue;
      const projectOverrideEnabled =
        projectMcpOverrides && Object.prototype.hasOwnProperty.call(projectMcpOverrides, name)
          ? projectMcpOverrides[name]
          : undefined;
      entries.push(
        parseAntigravityMcpConfigEntry({
          name,
          rawEntry,
          origin: { kind: "user" },
          configPath: userConfigPath,
          canManage: true,
          profileDir: input.profileDir,
          ...(projectOverrideEnabled !== undefined ? { projectOverrideEnabled } : {}),
          preloadEnabled: preloadedServers.has(name),
        }),
      );
    }
  } else if (userResult.kind === "error") {
    errors.push(userResult.message);
  }

  for (const record of input.installedPlugins) {
    if (record.plugin.enabled === false) continue;
    for (const pluginServer of record.mcpConfigServers) {
      const configuredName = `${record.dirName}_${pluginServer.name}`;
      entries.push(
        parseAntigravityMcpConfigEntry({
          name: pluginServer.name,
          configuredName,
          rawEntry: pluginServer.rawEntry,
          origin: {
            kind: "plugin",
            pluginId: record.plugin.id,
            pluginName: record.plugin.displayName ?? record.plugin.name,
          },
          configPath: pluginServer.configPath,
          canManage: false,
          profileDir: input.profileDir,
        }),
      );
    }
  }

  const resolved = await Promise.all(entries);
  const byKey = new Map<string, ProviderExtensionMcpServer>();
  for (const server of resolved) {
    const key = (server.configuredName ?? server.name).toLowerCase();
    if (!byKey.has(key)) byKey.set(key, server);
  }
  return {
    servers: [...byKey.values()].toSorted((left, right) => left.name.localeCompare(right.name)),
    errors,
  };
}

const VALID_HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALID_MCP_REMOTE_HEADER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

function validateHttpHeaders(
  headers: Readonly<Record<string, string>>,
  mode: "http" | "oauth" = "http",
): void {
  const pattern =
    mode === "oauth" ? VALID_MCP_REMOTE_HEADER_NAME_PATTERN : VALID_HTTP_HEADER_NAME_PATTERN;
  for (const [key, value] of Object.entries(headers)) {
    if (!pattern.test(key)) {
      throw new Error(
        mode === "oauth"
          ? `Invalid OAuth HTTP header name: "${key}". Use only letters, digits, hyphens, and underscores.`
          : `Invalid HTTP header name: "${key}".`,
      );
    }
    if (/[\r\n]/.test(value)) {
      throw new Error(`HTTP header "${key}" cannot contain newlines.`);
    }
  }
}

function validateHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid MCP server URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("MCP server URL must start with https:// or http://.");
  }
  return trimmed;
}

function mergeSecretMap(input: {
  readonly existing: Record<string, string>;
  readonly keepKeys: ReadonlyArray<string> | undefined;
  readonly updates: Readonly<Record<string, string>> | undefined;
}): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const key of input.keepKeys ?? []) {
    const trimmed = key.trim();
    if (trimmed && existingHasKey(input.existing, trimmed)) {
      merged[trimmed] = input.existing[trimmed]!;
    }
  }
  for (const [rawKey, value] of Object.entries(input.updates ?? {})) {
    const key = rawKey.trim();
    if (!key) continue;
    if (
      value.length === 0 &&
      existingHasKey(input.existing, key) &&
      input.keepKeys?.includes(key)
    ) {
      merged[key] = input.existing[key]!;
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function existingHasKey(record: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function extractStringRecord(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function collectReferencedMcpRemoteHashes(
  mcpServers: Readonly<Record<string, unknown>>,
  profileDir: string,
): Set<string> {
  const hashes = new Set<string>();
  for (const rawEntry of Object.values(mcpServers)) {
    if (!isRecord(rawEntry)) continue;
    const remote = detectMcpRemoteEntry(rawEntry, profileDir);
    if (remote) hashes.add(remote.urlHash);
  }
  return hashes;
}

const MANAGED_MCP_CONFIG_KEYS = new Set<string>([
  "command",
  "args",
  "env",
  "cwd",
  "serverUrl",
  "url",
  "headers",
  "authProviderType",
  "timeoutSeconds",
  "disabled",
]);

const MCP_TOOL_POLICY_KEYS = ["tools", "enabledTools", "disabledTools"] as const;
const MCP_TOOL_POLICY_KEY_SET = new Set<string>(MCP_TOOL_POLICY_KEYS);

function preserveUnknownAndPolicyMcpFields(input: {
  readonly existingEntry: Record<string, unknown> | null;
  readonly keepToolPolicies: boolean;
}): Record<string, unknown> {
  if (!input.existingEntry) return {};
  const preserved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input.existingEntry)) {
    if (MANAGED_MCP_CONFIG_KEYS.has(key)) continue;
    if (MCP_TOOL_POLICY_KEY_SET.has(key)) {
      if (input.keepToolPolicies) {
        preserved[key] = value;
      }
      continue;
    }
    preserved[key] = value;
  }
  return preserved;
}

function sameStringArray(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export async function saveAntigravityMcpServer(input: {
  readonly profileDir: string;
  readonly request: ProviderExtensionMcpServerSaveInput;
}): Promise<ProviderExtensionMcpServerSaveResult> {
  const name = input.request.name.trim();
  if (!isSafeAntigravityEntryName(name)) {
    throw new Error(`Invalid MCP server name: ${input.request.name}`);
  }
  const previousName = optionalText(input.request.previousName);

  return enqueueProfileWrite(input.profileDir, async () => {
    const configPath = antigravityProfileMcpConfigPath(input.profileDir);
    const existingResult = await readJsoncFile(configPath);
    if (existingResult.kind === "error") {
      throw new Error(existingResult.message);
    }
    const doc: Record<string, unknown> =
      existingResult.kind === "ok" ? { ...existingResult.doc } : {};
    const mcpServers: Record<string, unknown> = isRecord(doc.mcpServers)
      ? { ...doc.mcpServers }
      : {};

    const lowerName = name.toLowerCase();
    const conflictingName = Object.keys(mcpServers).find(
      (existingKey) => existingKey.toLowerCase() === lowerName && existingKey !== previousName,
    );
    if (conflictingName !== undefined) {
      throw new Error(`An MCP server named "${conflictingName}" already exists.`);
    }

    if (
      previousName &&
      (!Object.prototype.hasOwnProperty.call(mcpServers, previousName) ||
        !isRecord(mcpServers[previousName]))
    ) {
      throw new Error(`MCP server "${previousName}" was not found in this Antigravity profile.`);
    }
    const existingEntry =
      previousName && isRecord(mcpServers[previousName]) ? mcpServers[previousName] : null;
    const previousRemote = existingEntry
      ? detectMcpRemoteEntry(existingEntry, input.profileDir)
      : null;

    const enabled =
      input.request.enabled ?? (existingEntry ? existingEntry.disabled !== true : true);
    const existingTimeoutSeconds =
      existingEntry &&
      typeof existingEntry.timeoutSeconds === "number" &&
      Number.isInteger(existingEntry.timeoutSeconds)
        ? existingEntry.timeoutSeconds
        : undefined;
    const timeoutSeconds = input.request.timeoutSeconds ?? existingTimeoutSeconds;

    let nextEntry: Record<string, unknown>;
    let keepToolPolicies = false;
    if (input.request.mode === "stdio") {
      const command = optionalText(input.request.command);
      if (!command) {
        throw new Error("A command is required for stdio MCP servers.");
      }
      const existingEnv = existingEntry ? extractStringRecord(existingEntry.env) : {};
      const mergedEnv = mergeSecretMap({
        existing: existingEnv,
        keepKeys: input.request.keepEnvKeys,
        updates: input.request.env,
      });
      const args = (input.request.args ?? []).filter((arg) => arg.length > 0);
      const serverCwd = optionalText(input.request.serverCwd);
      const existingCommand = existingEntry ? optionalText(existingEntry.command) : undefined;
      const existingArgs =
        existingEntry && Array.isArray(existingEntry.args)
          ? existingEntry.args.filter((value): value is string => typeof value === "string")
          : [];
      const existingCwd = existingEntry ? optionalText(existingEntry.cwd) : undefined;
      keepToolPolicies =
        existingEntry !== null &&
        previousRemote === null &&
        optionalText(existingEntry.serverUrl) === undefined &&
        optionalText(existingEntry.url) === undefined &&
        existingCommand === command &&
        existingCwd === serverCwd &&
        sameStringArray(existingArgs, args);
      nextEntry = {
        ...preserveUnknownAndPolicyMcpFields({ existingEntry, keepToolPolicies }),
        command,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
        ...(serverCwd ? { cwd: serverCwd } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        disabled: !enabled,
      };
    } else if (input.request.mode === "http") {
      const url = validateHttpUrl(input.request.url ?? "");
      const existingHeaders = previousRemote
        ? previousRemote.headers
        : existingEntry
          ? extractStringRecord(existingEntry.headers)
          : {};
      const mergedHeaders = mergeSecretMap({
        existing: existingHeaders,
        keepKeys: input.request.keepHeaderKeys,
        updates: input.request.headers,
      });
      validateHttpHeaders(mergedHeaders, "http");
      const existingUrl = existingEntry
        ? (optionalText(existingEntry.serverUrl) ?? optionalText(existingEntry.url))
        : undefined;
      keepToolPolicies = existingEntry !== null && previousRemote === null && existingUrl === url;
      nextEntry = {
        ...preserveUnknownAndPolicyMcpFields({ existingEntry, keepToolPolicies }),
        serverUrl: url,
        ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
        ...(input.request.authProviderType
          ? { authProviderType: input.request.authProviderType }
          : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        disabled: !enabled,
      };
    } else {
      // OAuth via `mcp-remote`, with per-profile token storage inside `<profileDir>/mcp-remote-auth`.
      const url = validateHttpUrl(input.request.url ?? "");
      const existingHeaders = previousRemote
        ? previousRemote.headers
        : existingEntry
          ? extractStringRecord(existingEntry.headers)
          : {};
      const mergedHeaders = mergeSecretMap({
        existing: existingHeaders,
        keepKeys: input.request.keepHeaderKeys,
        updates: input.request.headers,
      });
      validateHttpHeaders(mergedHeaders, "oauth");
      const authDir = await resolveSafeProfileMcpRemoteAuthDir(input.profileDir, { create: true });
      const env: Record<string, string> = {
        MCP_REMOTE_CONFIG_DIR: authDir!,
      };
      const headerArgs: Array<string> = [];
      let headerEnvIndex = 0;
      for (const [key, value] of Object.entries(mergedHeaders)) {
        // Keep header secrets in env vars instead of process argv (`ps`).
        // Leave user-authored `${VAR}` references verbatim so mcp-remote expands them directly.
        if (value.includes("${")) {
          headerArgs.push("--header", `${key}: ${value}`);
        } else {
          const envKey = `THREADLINES_MCP_HEADER_${headerEnvIndex}`;
          headerEnvIndex += 1;
          env[envKey] = value;
          headerArgs.push("--header", `${key}: \${${envKey}}`);
        }
      }
      keepToolPolicies = previousRemote !== null && previousRemote.url === url;
      nextEntry = {
        ...preserveUnknownAndPolicyMcpFields({ existingEntry, keepToolPolicies }),
        command: "npx",
        args: ["-y", "mcp-remote", url, ...headerArgs],
        env,
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        disabled: !enabled,
      };
    }

    if (previousName && previousName !== name) {
      delete mcpServers[previousName];
    }
    mcpServers[name] = nextEntry;
    doc.mcpServers = mcpServers;

    const writtenPath = await writeProfileJsonAtomic(
      input.profileDir,
      ["config", "mcp_config.json"],
      doc,
    );
    const nextPreloadEligible = evaluateAntigravityMcpPreloadEligibility({
      name,
      rawEntry: nextEntry,
      profileDir: input.profileDir,
    }).eligible;
    if (existingEntry !== null && !keepToolPolicies) {
      await clearCachedMcpTools(input.profileDir, name);
    }
    if (previousName && previousName !== name) {
      await clearCachedMcpTools(input.profileDir, previousName);
      await cleanupAntigravityProjectMcpServerOverrides({
        profileDir: input.profileDir,
        serverName: previousName,
        ...(keepToolPolicies ? { renameTo: name } : {}),
        clearPreload: !keepToolPolicies || !nextPreloadEligible,
      });
    } else if (existingEntry !== null && (!keepToolPolicies || !nextPreloadEligible)) {
      await setAntigravityPreloadMcpServer({
        profileDir: input.profileDir,
        serverName: name,
        loadBeforeFirstTurn: false,
      });
    }
    // Keep cached credentials for `previousRemote.urlHash` on edit: live Antigravity ACP
    // sessions started before this edit still have `mcp-remote` child processes running against
    // the previous URL until they restart on their next idle turn, and deleting those tokens
    // while they run causes background token refreshes to open unsolicited browser OAuth tabs.
    // Explicit connection removal (`removeAntigravityMcpServer`) still clears credentials.
    return { name, configPath: writtenPath };
  });
}

const FORBIDDEN_MCP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export async function setAntigravityMcpServerEnabled(input: {
  readonly profileDir: string;
  readonly serverName: string;
  readonly enabled: boolean;
  readonly projectCwd?: string | undefined;
  readonly overrideMode?: ProviderExtensionOverrideMode | undefined;
}): Promise<{ readonly effectiveEnabled: boolean }> {
  const name = input.serverName.trim();
  if (!name || FORBIDDEN_MCP_KEYS.has(name)) {
    throw new Error(`Invalid Antigravity MCP server name: ${input.serverName}`);
  }
  const projectCwd = optionalText(input.projectCwd);
  const useProjectOverride =
    input.overrideMode === "clearProject" ||
    input.overrideMode === "project" ||
    (projectCwd !== undefined && input.overrideMode !== "global");
  return enqueueProfileWrite(input.profileDir, async () => {
    const configPath = antigravityProfileMcpConfigPath(input.profileDir);
    const existingResult = await readJsoncFile(configPath);
    if (existingResult.kind === "error") throw new Error(existingResult.message);
    if (existingResult.kind !== "ok" || !isRecord(existingResult.doc.mcpServers)) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    const mcpServers = { ...existingResult.doc.mcpServers };
    if (!Object.prototype.hasOwnProperty.call(mcpServers, name)) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    const entry = mcpServers[name];
    if (!isRecord(entry)) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    if (useProjectOverride) {
      if (!projectCwd) {
        throw new Error("A project path is required to update a project MCP server override.");
      }
      const defaultEnabled = entry.disabled !== true;
      return setAntigravityProjectMcpServerOverride({
        profileDir: input.profileDir,
        cwd: projectCwd,
        serverName: name,
        enabled: input.overrideMode === "clearProject" ? null : input.enabled,
        defaultEnabled,
      });
    }
    mcpServers[name] = { ...entry, disabled: !input.enabled };
    await writeProfileJsonAtomic(input.profileDir, ["config", "mcp_config.json"], {
      ...existingResult.doc,
      mcpServers,
    });
    return { effectiveEnabled: input.enabled };
  });
}

export async function setAntigravityMcpToolPolicy(input: {
  readonly profileDir: string;
  readonly serverName: string;
  readonly toolName: string;
  readonly enabled?: boolean | undefined;
  readonly eager?: boolean | undefined;
}): Promise<{
  readonly serverName: string;
  readonly toolName: string;
  readonly enabled: boolean;
  readonly eager: boolean;
}> {
  const serverName = input.serverName.trim();
  const toolName = input.toolName.trim();
  if (!serverName || FORBIDDEN_MCP_KEYS.has(serverName)) {
    throw new Error(`Invalid Antigravity MCP server name: ${input.serverName}`);
  }
  if (!toolName || FORBIDDEN_MCP_KEYS.has(toolName)) {
    throw new Error(`Invalid Antigravity MCP tool name: ${input.toolName}`);
  }
  if (input.enabled === undefined && input.eager === undefined) {
    throw new Error("At least one tool policy setting (enabled or eager) must be provided.");
  }
  return enqueueProfileWrite(input.profileDir, async () => {
    const configPath = antigravityProfileMcpConfigPath(input.profileDir);
    const existingResult = await readJsoncFile(configPath);
    if (existingResult.kind === "error") throw new Error(existingResult.message);
    if (existingResult.kind !== "ok" || !isRecord(existingResult.doc.mcpServers)) {
      throw new Error(`MCP server "${serverName}" was not found in this Antigravity profile.`);
    }
    const mcpServers = { ...existingResult.doc.mcpServers };
    if (!Object.prototype.hasOwnProperty.call(mcpServers, serverName)) {
      throw new Error(`MCP server "${serverName}" was not found in this Antigravity profile.`);
    }
    const entry = mcpServers[serverName];
    if (!isRecord(entry)) {
      throw new Error(`MCP server "${serverName}" was not found in this Antigravity profile.`);
    }

    const nextEntry: Record<string, unknown> = { ...entry };
    const parsedEnabledTools = parseStringListField(nextEntry.enabledTools);
    const hasEnabledAllowlist = parsedEnabledTools.length > 0;
    const enabledList = new Set<string>(parsedEnabledTools);
    const disabledList = new Set<string>(parseStringListField(nextEntry.disabledTools));
    const rawTools: Record<string, unknown> = isRecord(nextEntry.tools)
      ? { ...nextEntry.tools }
      : {};
    const existingToolEntry: Record<string, unknown> =
      Object.prototype.hasOwnProperty.call(rawTools, toolName) && isRecord(rawTools[toolName])
        ? { ...(rawTools[toolName] as Record<string, unknown>) }
        : {};

    if (input.enabled === true) {
      disabledList.delete(toolName);
      delete existingToolEntry.disabled;
      if (hasEnabledAllowlist) {
        enabledList.add(toolName);
      }
    } else if (input.enabled === false) {
      disabledList.add(toolName);
      delete existingToolEntry.disabled;
    }

    if (input.eager === true) {
      existingToolEntry.eager = true;
    } else if (input.eager === false) {
      delete existingToolEntry.eager;
    }

    if (Object.keys(existingToolEntry).length > 0) {
      rawTools[toolName] = existingToolEntry;
    } else {
      delete rawTools[toolName];
    }
    if (Object.keys(rawTools).length > 0) {
      nextEntry.tools = rawTools;
    } else {
      delete nextEntry.tools;
    }

    if (hasEnabledAllowlist) {
      nextEntry.enabledTools = [...enabledList].toSorted();
    }
    if (disabledList.size > 0) {
      nextEntry.disabledTools = [...disabledList].toSorted();
    } else {
      delete nextEntry.disabledTools;
    }

    mcpServers[serverName] = nextEntry;
    await writeProfileJsonAtomic(input.profileDir, ["config", "mcp_config.json"], {
      ...existingResult.doc,
      mcpServers,
    });

    const effectiveEnabled =
      !disabledList.has(toolName) &&
      existingToolEntry.disabled !== true &&
      (!hasEnabledAllowlist || enabledList.has(toolName));
    const effectiveEager = existingToolEntry.eager === true;
    return {
      serverName,
      toolName,
      enabled: effectiveEnabled,
      eager: effectiveEager,
    };
  });
}

export async function setAntigravityMcpServerPreload(input: {
  readonly profileDir: string;
  readonly serverName: string;
  readonly loadBeforeFirstTurn: boolean;
}): Promise<{ readonly serverName: string; readonly loadBeforeFirstTurn: boolean }> {
  const name = input.serverName.trim();
  if (!name || FORBIDDEN_MCP_KEYS.has(name)) {
    throw new Error(`Invalid Antigravity MCP server name: ${input.serverName}`);
  }
  return enqueueProfileWrite(input.profileDir, async () => {
    const configPath = antigravityProfileMcpConfigPath(input.profileDir);
    const existingResult = await readJsoncFile(configPath);
    if (existingResult.kind === "error") throw new Error(existingResult.message);
    if (existingResult.kind !== "ok" || !isRecord(existingResult.doc.mcpServers)) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    const mcpServers = existingResult.doc.mcpServers;
    if (!Object.prototype.hasOwnProperty.call(mcpServers, name) || !isRecord(mcpServers[name])) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    if (input.loadBeforeFirstTurn) {
      const eligibility = evaluateAntigravityMcpPreloadEligibility({
        name,
        rawEntry: mcpServers[name] as Record<string, unknown>,
        profileDir: input.profileDir,
      });
      if (!eligibility.eligible) {
        throw new Error(eligibility.reason);
      }
    }
    return setAntigravityPreloadMcpServer({
      profileDir: input.profileDir,
      serverName: name,
      loadBeforeFirstTurn: input.loadBeforeFirstTurn,
    });
  });
}

/**
 * Resolves enabled user-managed Antigravity MCP servers opted into synchronous
 * Turn-1 preloading into ACP `McpServer` entries for `session/new`, `session/resume`,
 * and `session/load`. Skips disabled servers, project-overridden-off servers,
 * servers shadowed by `.agents/mcp_config.json`, reserved Threadlines names, and
 * unauthenticated `mcp-remote` servers (so session startup never hangs on OAuth login).
 */
export async function resolveAntigravityPreloadMcpServers(input: {
  readonly profileDir: string;
  readonly cwd: string;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
}): Promise<{
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly serverNames: ReadonlySet<string>;
}> {
  const preloaded = await readAntigravityPreloadMcpServers(input.profileDir);
  if (preloaded.size === 0) {
    return { servers: [], serverNames: new Set() };
  }

  const userConfigPath = antigravityProfileMcpConfigPath(input.profileDir);
  const projectBoundary = await fs.realpath(input.cwd).catch(() => input.cwd);
  const projectConfigPath = join(input.cwd, ".agents", "mcp_config.json");
  const [userResult, projectResult, projectOverrides] = await Promise.all([
    readJsoncFile(userConfigPath),
    readJsoncFile(projectConfigPath, { confineBoundary: projectBoundary }),
    readAntigravityProjectOverrides(input.profileDir, input.cwd),
  ]);
  if (userResult.kind !== "ok" || !isRecord(userResult.doc.mcpServers)) {
    return { servers: [], serverNames: new Set() };
  }

  const projectShadowedNames = new Set<string>();
  if (projectResult.kind === "ok" && isRecord(projectResult.doc.mcpServers)) {
    for (const rawName of Object.keys(projectResult.doc.mcpServers)) {
      const trimmed = optionalText(rawName);
      if (trimmed) projectShadowedNames.add(trimmed.toLowerCase());
    }
  }

  const servers: Array<EffectAcpSchema.McpServer> = [];
  const serverNames = new Set<string>();
  const seenLower = new Set<string>();

  for (const [rawName, rawEntry] of Object.entries(userResult.doc.mcpServers)) {
    const name = optionalText(rawName);
    if (!name || !preloaded.has(name) || !isRecord(rawEntry)) continue;
    const lower = name.toLowerCase();
    if (
      seenLower.has(lower) ||
      RESERVED_THREADLINES_MCP_SERVER_NAMES.has(lower) ||
      projectShadowedNames.has(lower)
    ) {
      continue;
    }

    const hasProjectOverride = Object.prototype.hasOwnProperty.call(
      projectOverrides.mcpServers,
      name,
    );
    const effectiveEnabled = hasProjectOverride
      ? projectOverrides.mcpServers[name]!
      : rawEntry.disabled !== true;
    if (!effectiveEnabled) continue;

    const eligibility = evaluateAntigravityMcpPreloadEligibility({
      name,
      rawEntry,
      profileDir: input.profileDir,
      runtimeEnv: input.runtimeEnv,
    });
    if (!eligibility.eligible) continue;

    const mcpRemote = detectMcpRemoteEntry(rawEntry, input.profileDir, input.runtimeEnv);
    if (mcpRemote) {
      const hasTokens = await hasAntigravityMcpRemoteTokens(input.profileDir, mcpRemote.urlHash);
      if (!hasTokens) continue;
      const authDir = await resolveSafeProfileMcpRemoteAuthDir(input.profileDir);
      if (!authDir) continue;
      const command = optionalText(rawEntry.command) ?? "npx";
      const args = Array.isArray(rawEntry.args)
        ? rawEntry.args.filter((value): value is string => typeof value === "string")
        : ["-y", "mcp-remote", mcpRemote.url];
      const mergedEnv: Record<string, string> = {
        ...extractStringRecord(rawEntry.env),
        MCP_REMOTE_CONFIG_DIR: authDir,
      };
      servers.push({
        name,
        command,
        args,
        env: Object.entries(mergedEnv).map(([envName, value]) => ({ name: envName, value })),
      });
      serverNames.add(name);
      seenLower.add(lower);
      continue;
    }

    const url = optionalText(rawEntry.serverUrl) ?? optionalText(rawEntry.url);
    if (url) {
      const headers = extractStringRecord(rawEntry.headers);
      servers.push({
        type: "http",
        name,
        url,
        headers: Object.entries(headers).map(([headerName, value]) => ({
          name: headerName,
          value,
        })),
      });
      serverNames.add(name);
      seenLower.add(lower);
      continue;
    }

    const command = optionalText(rawEntry.command);
    if (command) {
      const args = Array.isArray(rawEntry.args)
        ? rawEntry.args.filter((value): value is string => typeof value === "string")
        : [];
      const env = extractStringRecord(rawEntry.env);
      servers.push({
        name,
        command,
        args,
        env: Object.entries(env).map(([envName, value]) => ({ name: envName, value })),
      });
      serverNames.add(name);
      seenLower.add(lower);
    }
  }

  return { servers, serverNames };
}

/**
 * Inspects enabled user-managed `mcp-remote` servers for an Antigravity ACP session launch:
 * - Unauthenticated servers are disabled in the session's ephemeral overlay `mcp_config.json`
 *   so background, pre-warmed, or restarting sessions never spawn `mcp-remote` for a newly
 *   added/edited URL before the user finishes Authorize in Settings.
 * - Authenticated servers whose `MCP_REMOTE_CONFIG_DIR` is missing or points elsewhere get an
 *   overlay env override pointing at `<profileDir>/mcp-remote-auth` so ACP sessions always read
 *   the exact same token cache that Settings Authorize writes to.
 */
export async function resolveAntigravitySessionMcpRemotePolicy(input: {
  readonly profileDir: string;
  readonly cwd: string;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
}): Promise<{
  readonly baseMcpConfigDoc: Record<string, unknown> | null;
  readonly hasEnabledMcpRemoteServers: boolean;
  readonly hasEnabledStdioMcpServers: boolean;
  readonly unauthenticatedServerNames: ReadonlySet<string>;
  readonly mcpServerEnvOverrides: Readonly<Record<string, Readonly<Record<string, string>>>>;
}> {
  const userConfigPath = antigravityProfileMcpConfigPath(input.profileDir);
  const [userResult, projectOverrides] = await Promise.all([
    readJsoncFile(userConfigPath),
    readAntigravityProjectOverrides(input.profileDir, input.cwd),
  ]);
  if (userResult.kind !== "ok" || !isRecord(userResult.doc.mcpServers)) {
    return {
      baseMcpConfigDoc: null,
      hasEnabledMcpRemoteServers: false,
      hasEnabledStdioMcpServers: false,
      unauthenticatedServerNames: new Set(),
      mcpServerEnvOverrides: {},
    };
  }

  const unauthenticatedServerNames = new Set<string>();
  const mcpServerEnvOverrides: Record<string, Readonly<Record<string, string>>> = {};
  let hasEnabledMcpRemoteServers = false;
  let hasEnabledStdioMcpServers = false;
  let safeAuthDir: string | null | undefined;

  for (const [rawName, rawEntry] of Object.entries(userResult.doc.mcpServers)) {
    const name = optionalText(rawName);
    if (!name || !isRecord(rawEntry)) continue;

    const hasProjectOverride = Object.prototype.hasOwnProperty.call(
      projectOverrides.mcpServers,
      name,
    );
    const effectiveEnabled = hasProjectOverride
      ? projectOverrides.mcpServers[name]!
      : rawEntry.disabled !== true;
    if (!effectiveEnabled) continue;

    if (optionalText(rawEntry.command) !== undefined) {
      hasEnabledStdioMcpServers = true;
    }

    const mcpRemote = detectMcpRemoteEntry(rawEntry, input.profileDir, input.runtimeEnv);
    if (!mcpRemote) continue;
    hasEnabledMcpRemoteServers = true;

    const hasTokens = await hasAntigravityMcpRemoteTokens(input.profileDir, mcpRemote.urlHash);
    if (!hasTokens) {
      // Static-header, non-interactive, or previously connected public `mcp-remote` servers
      // do not write OAuth token files; leave them enabled so working non-OAuth bridges keep running.
      // (Editing a server URL clears its cached tools, so edited OAuth URLs are still gated here.)
      if (mcpRemote.requiresBrowserOAuth) {
        const cached = await readCachedMcpTools(input.profileDir, name);
        if (cached.tools.length === 0) {
          unauthenticatedServerNames.add(name);
          continue;
        }
      }
    }

    if (safeAuthDir === undefined) {
      safeAuthDir = await resolveSafeProfileMcpRemoteAuthDir(input.profileDir);
    }
    if (!safeAuthDir) continue;
    const entryEnv = extractStringRecord(rawEntry.env);
    if (entryEnv.MCP_REMOTE_CONFIG_DIR !== safeAuthDir) {
      mcpServerEnvOverrides[name] = { MCP_REMOTE_CONFIG_DIR: safeAuthDir };
    }
  }

  return {
    baseMcpConfigDoc: userResult.doc,
    hasEnabledMcpRemoteServers,
    hasEnabledStdioMcpServers,
    unauthenticatedServerNames,
    mcpServerEnvOverrides,
  };
}

export async function removeAntigravityMcpServer(input: {
  readonly profileDir: string;
  readonly serverName: string;
}): Promise<{ readonly removed: boolean }> {
  const name = input.serverName.trim();
  if (!name || FORBIDDEN_MCP_KEYS.has(name)) {
    throw new Error(`Invalid Antigravity MCP server name: ${input.serverName}`);
  }
  return enqueueProfileWrite(input.profileDir, async () => {
    const configPath = antigravityProfileMcpConfigPath(input.profileDir);
    const existingResult = await readJsoncFile(configPath);
    if (existingResult.kind === "error") throw new Error(existingResult.message);
    if (existingResult.kind !== "ok" || !isRecord(existingResult.doc.mcpServers)) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    const mcpServers = { ...existingResult.doc.mcpServers };
    if (!Object.prototype.hasOwnProperty.call(mcpServers, name)) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    const entry = mcpServers[name];
    if (!isRecord(entry)) {
      throw new Error(`MCP server "${name}" was not found in this Antigravity profile.`);
    }
    const remote = detectMcpRemoteEntry(entry, input.profileDir);
    delete mcpServers[name];
    await writeProfileJsonAtomic(input.profileDir, ["config", "mcp_config.json"], {
      ...existingResult.doc,
      mcpServers,
    });
    await clearCachedMcpTools(input.profileDir, name);
    await cleanupAntigravityProjectMcpServerOverrides({
      profileDir: input.profileDir,
      serverName: name,
    });
    if (remote) {
      const stillReferenced = collectReferencedMcpRemoteHashes(mcpServers, input.profileDir);
      if (!stillReferenced.has(remote.urlHash)) {
        await clearAntigravityMcpRemoteCredentials(input.profileDir, remote.urlHash);
      }
    }
    return { removed: true };
  });
}

export interface AntigravityMcpOAuthTarget {
  readonly serverName: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly authDir: string;
  readonly urlHash: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Record<string, string>;
  readonly terminalCommand: string;
}

function shellQuoteArg(value: string): string {
  return /^[A-Za-z0-9._:/?=&,-]+$/.test(value) ? value : `"${value.replaceAll('"', '\\"')}"`;
}

function redactMcpRemoteArgsForDisplay(args: ReadonlyArray<string>): Array<string> {
  const redacted: Array<string> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    redacted.push(arg);
    if (arg === "--header" && i + 1 < args.length) {
      const raw = args[i + 1]!;
      const colonIndex = raw.indexOf(":");
      redacted.push(
        colonIndex > 0 ? `${raw.slice(0, colonIndex).trim()}: <redacted>` : "<redacted>",
      );
      i += 1;
    } else if (
      (arg === "--header-file" || arg === "--static-oauth-client-info") &&
      i + 1 < args.length
    ) {
      redacted.push("<redacted>");
      i += 1;
    }
  }
  return redacted;
}

/** Resolves the `mcp-remote` command and token directory for initiating OAuth sign-in. */
export async function resolveAntigravityMcpOAuthTarget(input: {
  readonly profileDir: string;
  readonly serverName: string;
  readonly runtimeEnv?: NodeJS.ProcessEnv | undefined;
}): Promise<AntigravityMcpOAuthTarget> {
  const configPath = antigravityProfileMcpConfigPath(input.profileDir);
  const result = await readJsoncFile(configPath);
  if (result.kind !== "ok" || !isRecord(result.doc.mcpServers)) {
    throw new Error(`MCP server "${input.serverName}" was not found in this Antigravity profile.`);
  }
  const entry = result.doc.mcpServers[input.serverName];
  if (!isRecord(entry)) {
    throw new Error(`MCP server "${input.serverName}" was not found in this Antigravity profile.`);
  }
  const remote = detectMcpRemoteEntry(entry, input.profileDir, input.runtimeEnv);
  if (!remote) {
    throw new Error(
      `MCP server "${input.serverName}" is not configured for OAuth via mcp-remote. Edit the connection and choose Remote OAuth to sign in from Threadlines.`,
    );
  }
  const authDir = (await resolveSafeProfileMcpRemoteAuthDir(input.profileDir, { create: true }))!;
  const command = optionalText(entry.command) ?? "npx";
  const args = Array.isArray(entry.args)
    ? entry.args.filter((value): value is string => typeof value === "string")
    : ["-y", "mcp-remote", remote.url];
  const env: Record<string, string> = {
    ...extractStringRecord(entry.env),
    MCP_REMOTE_CONFIG_DIR: authDir,
  };
  const prefix =
    process.platform === "win32"
      ? `$env:MCP_REMOTE_CONFIG_DIR='${authDir.replaceAll("'", "''")}';`
      : `MCP_REMOTE_CONFIG_DIR='${authDir.replaceAll("'", "'\\''")}'`;
  const displayArgs = redactMcpRemoteArgsForDisplay(args);
  const terminalCommand = `${prefix} ${[command, ...displayArgs].map(shellQuoteArg).join(" ")}`;
  return {
    serverName: input.serverName,
    url: remote.url,
    headers: remote.headers,
    authDir,
    urlHash: remote.urlHash,
    command,
    args,
    env,
    terminalCommand,
  };
}

/** Extracts an OAuth authorization URL printed by `mcp-remote` to stderr/stdout. */
export function extractMcpRemoteAuthorizationUrl(output: string): string | undefined {
  const match =
    output.match(/Please authorize this client by visiting:\s*(https?:\/\/\S+)/i) ??
    output.match(/authorize[^\n]*?(https?:\/\/\S+)/i);
  if (!match?.[1]) return undefined;
  return match[1].replace(/[),.;]+$/, "");
}

export type McpRemoteBrowserLaunchOutcome = "opened" | "failed";

/**
 * Detects whether `mcp-remote` already opened the system browser itself or failed to do so.
 * `mcp-remote` logs the authorize URL first and then runs `openBrowser(...)`, printing one of
 * these outcome lines afterward; waiting for this prevents Threadlines from opening a second tab.
 * Evaluates the latest outcome in the output so sibling-wait + callback-port takeover flows
 * report the final browser launch result.
 */
export function detectMcpRemoteBrowserLaunchOutcome(
  output: string,
): McpRemoteBrowserLaunchOutcome | undefined {
  let latestIndex = -1;
  let latestOutcome: McpRemoteBrowserLaunchOutcome | undefined;
  const matcher =
    /\bBrowser opened automatically\b|Another instance is running the sign-in for this server;\s*not opening another browser tab|\bCould not open (?:a )?browser automatically\b|\bNot opening another sign-in tab\b/gi;
  for (const match of output.matchAll(matcher)) {
    if (match.index === undefined || match.index < latestIndex) continue;
    latestIndex = match.index;
    latestOutcome =
      /\bCould not open (?:a )?browser automatically\b|\bNot opening another sign-in tab\b/i.test(
        match[0],
      )
        ? "failed"
        : "opened";
  }
  return latestOutcome;
}
