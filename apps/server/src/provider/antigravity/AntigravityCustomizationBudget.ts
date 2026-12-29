// @effect-diagnostics nodeBuiltinImport:off - reads Antigravity skill, workflow, and custom agent metadata from disk
/**
 * AntigravityCustomizationBudget estimates a profile/project's customization
 * token footprint against Antigravity CLI's 20,000-token cap.
 *
 * Antigravity CLI (`agy acp`) attaches dynamic ACP `session/new` MCP servers
 * eagerly and shares one 20,000-token `customization_token_budget` across MCP
 * tools (full schema when eager, bare server + tool name when lazy), skills,
 * workflows, and custom subagents (rules have a separate 20,000-token budget
 * in 1.5.21+). When over 20,000 tokens, `agy` evicts the largest items first,
 * disabling evicted MCP tools completely.
 *
 * @module provider/antigravity/AntigravityCustomizationBudget
 */
import * as fs from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import type {
  ProviderExtensionBudgetContributor,
  ProviderExtensionBudgetSegment,
  ProviderExtensionCustomizationBudget,
  ProviderExtensionMcpServer,
  ProviderExtensionSkill,
  ServerSettings,
} from "@threadlines/contracts";
import {
  agentChatReadingMode,
  agentInvitesMode,
  agentThreadsMode,
} from "@threadlines/shared/serverSettings";
import { Tool } from "effect/ai";

import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "../../mcp/browserTools.ts";
import { AskUserToRunTool } from "../../mcp/commandTools.ts";
import {
  computerToolsEnabled,
  unixComputerTools,
  windowsTools,
  providerWindowsTools,
} from "../../computerUse/platform.ts";
import { COMPUTER_MCP_SERVER_NAME, computerToolsForPlatform } from "../../mcp/computerTools.ts";
import { measureDeferredDispatchPairBytes } from "../../mcp/deferredToolDispatch.ts";
import { DEVICE_TOOLS } from "../../mcp/deviceTools.ts";
import { BROWSER_MCP_SERVER_NAME } from "../../mcp/McpHttpServer.ts";
import { RoomEndpointToolkit } from "../../mcp/McpRoomServer.ts";
import { PAGES_MCP_SERVER_NAME, PreviewPageTool, ShowPageTool } from "../../mcp/pageTools.ts";
import {
  CHAT_READ_TOOL_NAMES,
  INVITE_TOOL_NAMES,
  MULTI_AGENT_ROOM_TOOL_NAMES,
  PROJECT_NOTE_WRITE_TOOL_NAME,
  ROOM_MCP_SERVER_NAME,
  SCHEDULE_TOOL_NAMES,
  SCHEDULED_RUN_TOOL_NAME,
  THREAD_TOOL_NAMES,
} from "../../mcp/roomToolAccess.ts";
import { FindVsCodeThemeTool, PreviewThemeTool, ShowThemeTool } from "../../mcp/themeTools.ts";
import { isAntigravityLoadedUpFront, isLoadedUpFront } from "../../mcp/toolLoading.ts";
import type { AntigravityInstalledPluginRecord } from "./AntigravityExtensions.ts";
import { readRegularFile } from "./AntigravityFileReads.ts";
import { antigravityAgentDir } from "./AntigravityProfile.ts";
import {
  antigravityExemptsBuiltinSkillsVersion,
  antigravitySupportsNativeLazyMcpVersion,
} from "./AntigravityRelease.ts";

/** Hard eager customization token budget enforced by Antigravity CLI (`customization_token_budget`). */
export const ANTIGRAVITY_EAGER_TOKEN_LIMIT = 20_000;
/** Warn once estimated usage reaches 80% of the 20,000-token eager cap. */
export const ANTIGRAVITY_EAGER_WARNING_THRESHOLD = 16_000;
/** Conservative 4 UTF-8 bytes/token estimate matching Antigravity's truncation boundary. */
const BYTES_PER_TOKEN = 4;
/** Conservative minimum byte cost per lazy MCP tool (server + tool name listing overhead in `agy`). */
const LAZY_MCP_TOOL_MIN_BYTES = 24;
const MAX_BUILTIN_SKILL_BYTES = 32_000;
const MAX_CUSTOM_ENTRY_FILES = 200;
const MAX_CUSTOM_JSON_BYTES = 128_000;
const MAX_TOP_CONTRIBUTORS = 5;

const INVITE_SET = new Set<string>(INVITE_TOOL_NAMES);
const MULTI_AGENT_ROOM_SET = new Set<string>(MULTI_AGENT_ROOM_TOOL_NAMES);
const THREAD_SET = new Set<string>(THREAD_TOOL_NAMES);
const CHAT_READ_SET = new Set<string>(CHAT_READ_TOOL_NAMES);
const SCHEDULE_SET = new Set<string>(SCHEDULE_TOOL_NAMES);

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function measureToolBytes(tool: Tool.Any): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: Tool.getJsonSchema(tool),
    }),
    "utf8",
  );
}

function lazyMcpToolBytes(serverName: string, toolName: string): number {
  // Lazy MCP tools count only bare server + tool name in Antigravity's
  // customization budget (`SplitEnabledToolsByEagerLazy`).
  const lineBytes = Buffer.byteLength(`${serverName} ${toolName}\n`, "utf8");
  return Math.max(LAZY_MCP_TOOL_MIN_BYTES, lineBytes);
}

let cachedToolBytes: Readonly<{
  browserAllEager: { readonly bytes: number; readonly count: number };
  browserNativeLazy: { readonly bytes: number; readonly count: number };
  pagesCompact: { readonly bytes: number; readonly count: number };
  pagesNativeLazy: { readonly bytes: number; readonly count: number };
  commands: { readonly bytes: number; readonly count: number };
  device: { readonly bytes: number; readonly count: number };
  roomTools: ReadonlyArray<{
    readonly name: string;
    readonly bytes: number;
    readonly lazyBytes: number;
    readonly upFront: boolean;
    readonly antigravityUpFront: boolean;
  }>;
}> | null = null;

function threadlinesToolBytesTable() {
  if (cachedToolBytes !== null) return cachedToolBytes;
  const sumToolkit = (tools: ReadonlyArray<Tool.Any>) => ({
    bytes: tools.reduce((total, tool) => total + measureToolBytes(tool), 0),
    count: tools.length,
  });
  const sumNativeLazy = (serverName: string, tools: ReadonlyArray<Tool.Any>) => ({
    bytes: tools.reduce(
      (total, tool) =>
        total +
        (isAntigravityLoadedUpFront(tool)
          ? measureToolBytes(tool)
          : lazyMcpToolBytes(serverName, tool.name)),
      0,
    ),
    count: tools.length,
  });
  const browserTools: ReadonlyArray<Tool.Any> = [
    ...Object.values(BrowserStandardToolkit.tools),
    ...Object.values(BrowserScreenshotToolkit.tools),
  ];
  const roomTools = Object.values(RoomEndpointToolkit.tools).map((tool) => ({
    name: tool.name,
    bytes: measureToolBytes(tool),
    lazyBytes: lazyMcpToolBytes(ROOM_MCP_SERVER_NAME, tool.name),
    upFront: isLoadedUpFront(tool),
    antigravityUpFront: isAntigravityLoadedUpFront(tool),
  }));
  const pageTools = [
    ShowPageTool,
    PreviewPageTool,
    ShowThemeTool,
    PreviewThemeTool,
    FindVsCodeThemeTool,
  ];
  const upFrontPageTools = pageTools.filter((tool) => isLoadedUpFront(tool));
  const deferredPageNames = pageTools
    .filter((tool) => !isLoadedUpFront(tool))
    .map((tool) => tool.name);
  const pagesUpFront = sumToolkit(upFrontPageTools);
  const pagesDispatchBytes = measureDeferredDispatchPairBytes(deferredPageNames);
  cachedToolBytes = {
    browserAllEager: sumToolkit(browserTools),
    browserNativeLazy: sumNativeLazy(BROWSER_MCP_SERVER_NAME, browserTools),
    pagesCompact: {
      bytes: pagesUpFront.bytes + pagesDispatchBytes,
      count: pagesUpFront.count + (deferredPageNames.length > 0 ? 2 : 0),
    },
    pagesNativeLazy: sumNativeLazy(PAGES_MCP_SERVER_NAME, pageTools),
    commands: sumToolkit([AskUserToRunTool]),
    device: sumToolkit(DEVICE_TOOLS),
    roomTools,
  };
  return cachedToolBytes;
}

/**
 * Measures Threadlines' own MCP tools enabled by `settings` for a typical
 * Antigravity chat session. On `agy 1.5.26+` (`nativeLazyMcp: true`), tools
 * marked `_meta["antigravity/alwaysLoad"]: true` count their full schemas while
 * lazy tools bill bare lazy names. Older versions (`1.5.24-1.5.25`) force
 * dynamic MCP servers eager and use compact `tool_help` / `tool_call` dispatch
 * on `threadlines_room` and `threadlines_pages`.
 */
export function measureThreadlinesEagerMcpTools(
  settings: ServerSettings | undefined,
  options?: { readonly nativeLazyMcp?: boolean | undefined },
): {
  readonly bytes: number;
  readonly count: number;
} {
  const table = threadlinesToolBytesTable();
  const nativeLazyMcp = options?.nativeLazyMcp === true;
  const browser = nativeLazyMcp ? table.browserNativeLazy : table.browserAllEager;
  let bytes = browser.bytes;
  let count = browser.count;

  if (settings?.enableAgentPages !== false) {
    const pages = nativeLazyMcp ? table.pagesNativeLazy : table.pagesCompact;
    bytes += pages.bytes;
    count += pages.count;
  }
  if (settings?.enableCommandRequests !== false) {
    bytes += table.commands.bytes;
    count += table.commands.count;
  }
  if (settings?.enableDevices === true && settings.agentDeviceAccess === true) {
    bytes += table.device.bytes;
    count += table.device.count;
  }
  if (computerToolsEnabled(settings)) {
    const selectedTools =
      process.platform === "win32"
        ? (() => {
            const flags = providerWindowsTools();
            const selected = windowsTools(
              settings,
              flags.inspection,
              flags.interaction,
              flags.foreground,
              flags.launch,
            );
            return computerToolsForPlatform("win32", {
              ...selected,
              browser: selected.browser && flags.browser,
            });
          })()
        : computerToolsForPlatform(
            process.platform,
            undefined,
            unixComputerTools(settings, process.platform),
          );
    for (const tool of selectedTools) {
      bytes +=
        nativeLazyMcp && !isAntigravityLoadedUpFront(tool)
          ? lazyMcpToolBytes(COMPUTER_MCP_SERVER_NAME, tool.name)
          : measureToolBytes(tool);
      count++;
    }
  }

  const invitesOn = settings ? agentInvitesMode(settings) !== "off" : true;
  const threadsOn = settings ? agentThreadsMode(settings) !== "off" : true;
  const readsChats = threadsOn || agentChatReadingMode(settings) !== "off";
  const noteWriteOn = settings?.projectNotes !== "off";
  const deferredRoomNames: Array<string> = [];
  for (const tool of table.roomTools) {
    if (tool.name === SCHEDULED_RUN_TOOL_NAME) continue;
    // Standard solo chats do not attach multi-agent room coordination tools.
    if (MULTI_AGENT_ROOM_SET.has(tool.name)) continue;
    if (!invitesOn && INVITE_SET.has(tool.name)) continue;
    if (CHAT_READ_SET.has(tool.name)) {
      if (!readsChats) continue;
    } else if (!threadsOn && (THREAD_SET.has(tool.name) || SCHEDULE_SET.has(tool.name))) continue;
    if (!noteWriteOn && tool.name === PROJECT_NOTE_WRITE_TOOL_NAME) continue;
    if (nativeLazyMcp ? tool.antigravityUpFront : tool.upFront) {
      bytes += tool.bytes;
      count += 1;
    } else if (nativeLazyMcp) {
      bytes += tool.lazyBytes;
      count += 1;
    } else {
      deferredRoomNames.push(tool.name);
    }
  }
  if (!nativeLazyMcp && deferredRoomNames.length > 0) {
    bytes += measureDeferredDispatchPairBytes(deferredRoomNames);
    count += 2;
  }
  return { bytes, count };
}

function bytesToTokens(bytes: number): number {
  return bytes <= 0 ? 0 : Math.ceil(bytes / BYTES_PER_TOKEN);
}

function skillEntryBytes(input: {
  readonly name: string;
  readonly path?: string | undefined;
  readonly description?: string | undefined;
}): number {
  const location = input.path ? ` (${input.path})` : "";
  const description = input.description ? `: ${input.description}` : "";
  return Buffer.byteLength(`- ${input.name}${location}${description}\n`, "utf8");
}

function mcpServerToolBytes(server: ProviderExtensionMcpServer): {
  readonly bytes: number;
  readonly toolCount: number;
  readonly measured: boolean;
  readonly partial: boolean;
} {
  const defs = server.toolDefinitions;
  if (!defs || defs.length === 0) {
    return { bytes: 0, toolCount: server.toolCount ?? 0, measured: false, partial: false };
  }
  const forceAllEager = server.loadBeforeFirstTurn === true && server.status !== "Needs auth";
  const enabledSet =
    !forceAllEager && server.enabledTools && server.enabledTools.length > 0
      ? new Set(server.enabledTools)
      : null;
  const disabledSet = forceAllEager ? new Set<string>() : new Set(server.disabledTools ?? []);
  const eagerSet = new Set(server.eagerTools ?? []);
  const serverLabel = server.configuredName ?? server.name;

  let bytes = 0;
  let activeCount = 0;
  for (const tool of defs) {
    if (enabledSet && !enabledSet.has(tool.name)) continue;
    if (disabledSet.has(tool.name)) continue;
    activeCount += 1;
    if (forceAllEager || eagerSet.has(tool.name)) {
      bytes += Buffer.byteLength(
        JSON.stringify({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
        }),
        "utf8",
      );
    } else {
      bytes += lazyMcpToolBytes(serverLabel, tool.name);
    }
  }
  return {
    bytes,
    toolCount: activeCount,
    measured: true,
    partial: server.toolDefinitionsTruncated === true,
  };
}

function parseSimpleFrontMatter(raw: string): {
  readonly name?: string;
  readonly description?: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match?.[1]) return {};
  const lines = match[1].split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let value = kv[2]!.trim();
    if (value === ">" || value === ">-" || value === "|" || value === "|-") {
      const folded: Array<string> = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1]!)) {
        i += 1;
        folded.push(lines[i]!.trim());
      }
      value = folded.join(" ").trim();
    } else if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (key === "name" && value) name = value;
    if (key === "description" && value) description = value;
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

interface MeasuredCustomizationItem {
  readonly name: string;
  readonly bytes: number;
}

async function scanMarkdownItemsInDir(input: {
  readonly dir: string;
  readonly confineBoundary: string;
  readonly includeWorkflowJsonSubdirs: boolean;
  readonly seen: Set<string>;
  readonly out: Array<MeasuredCustomizationItem>;
}): Promise<void> {
  const realBoundary = await fs.realpath(input.confineBoundary).catch(() => null);
  if (!realBoundary) return;
  const realDir = await fs.realpath(input.dir).catch(() => null);
  if (!realDir || !isInside(realBoundary, realDir)) return;
  const entries = await fs.readdir(realDir, { withFileTypes: true }).catch(() => []);
  const candidateEntries = entries.filter(
    (entry) =>
      !entry.name.startsWith(".") &&
      (entry.name.toLowerCase().endsWith(".md") ||
        (input.includeWorkflowJsonSubdirs && (entry.isDirectory() || entry.isSymbolicLink()))),
  );
  for (const entry of candidateEntries
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .slice(0, MAX_CUSTOM_ENTRY_FILES)) {
    const entryPath = join(realDir, entry.name);
    const realEntry = await fs.realpath(entryPath).catch(() => null);
    if (!realEntry || !isInside(realBoundary, realEntry)) continue;
    const stat = await fs.stat(realEntry).catch(() => null);
    if (!stat) continue;

    if (stat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const raw = await readRegularFile(realEntry, {
        maxBytes: MAX_BUILTIN_SKILL_BYTES,
        followLink: false,
      });
      if (!raw) continue;
      const fm = parseSimpleFrontMatter(raw.toString("utf8"));
      const name = fm.name ?? entry.name.replace(/\.md$/i, "");
      if (!name || input.seen.has(name)) continue;
      input.seen.add(name);
      input.out.push({
        name,
        bytes: skillEntryBytes({ name, path: realEntry, description: fm.description }),
      });
    } else if (input.includeWorkflowJsonSubdirs && stat.isDirectory()) {
      const wfPath = join(realEntry, "workflow.json");
      const realWfPath = await fs.realpath(wfPath).catch(() => null);
      if (!realWfPath || !isInside(realBoundary, realWfPath)) continue;
      const raw = await readRegularFile(realWfPath, {
        maxBytes: MAX_CUSTOM_JSON_BYTES,
        followLink: false,
      });
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw.toString("utf8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
        const record = parsed as Record<string, unknown>;
        const name =
          typeof record.name === "string" && record.name.trim().length > 0
            ? record.name.trim()
            : entry.name;
        const description =
          typeof record.description === "string" && record.description.trim().length > 0
            ? record.description.trim()
            : undefined;
        if (!name || input.seen.has(name)) continue;
        input.seen.add(name);
        input.out.push({
          name,
          bytes: skillEntryBytes({ name, path: realWfPath, description }),
        });
      } catch {
        continue;
      }
    }
  }
}

async function scanAgentsJsonFile(input: {
  readonly filePath: string;
  readonly confineBoundary: string;
  readonly seen: Set<string>;
  readonly out: Array<MeasuredCustomizationItem>;
}): Promise<void> {
  const realBoundary = await fs.realpath(input.confineBoundary).catch(() => null);
  if (!realBoundary) return;
  const realFile = await fs.realpath(input.filePath).catch(() => null);
  if (!realFile || !isInside(realBoundary, realFile)) return;
  const raw = await readRegularFile(realFile, {
    maxBytes: MAX_CUSTOM_JSON_BYTES,
    followLink: false,
  });
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return;
  }
  const addAgent = (name: string, description: string | undefined) => {
    const trimmed = name.trim();
    if (!trimmed || input.seen.has(trimmed)) return;
    input.seen.add(trimmed);
    input.out.push({
      name: trimmed,
      bytes: skillEntryBytes({ name: trimmed, path: realFile, description }),
    });
  };
  if (Array.isArray(parsed)) {
    for (const item of parsed.slice(0, MAX_CUSTOM_ENTRY_FILES)) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      if (record.disabled === true || record.enabled === false) continue;
      if (typeof record.name === "string") {
        addAgent(
          record.name,
          typeof record.description === "string"
            ? record.description.trim() || undefined
            : undefined,
        );
      }
    }
  } else if (typeof parsed === "object" && parsed !== null) {
    const root = parsed as Record<string, unknown>;
    const agentsMap =
      typeof root.agents === "object" && root.agents !== null && !Array.isArray(root.agents)
        ? (root.agents as Record<string, unknown>)
        : root;
    for (const [key, value] of Object.entries(agentsMap).slice(0, MAX_CUSTOM_ENTRY_FILES)) {
      if (
        key === "$schema" ||
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value)
      ) {
        continue;
      }
      const record = value as Record<string, unknown>;
      if (record.disabled === true || record.enabled === false) continue;
      const name =
        typeof record.name === "string" && record.name.trim().length > 0 ? record.name.trim() : key;
      const description =
        typeof record.description === "string" ? record.description.trim() || undefined : undefined;
      addAgent(name, description);
    }
  }
}

async function measureStandaloneWorkflowsAndAgents(input: {
  readonly profileDir: string;
  readonly projectCwd?: string | undefined;
  readonly projectBoundary?: string | undefined;
  readonly scope: "machine" | "project";
}): Promise<{
  readonly workflows: ReadonlyArray<MeasuredCustomizationItem>;
  readonly agents: ReadonlyArray<MeasuredCustomizationItem>;
}> {
  const workflows: Array<MeasuredCustomizationItem> = [];
  const agents: Array<MeasuredCustomizationItem> = [];
  const seenWorkflows = new Set<string>();
  const seenAgents = new Set<string>();

  if (input.scope === "project" && input.projectCwd) {
    const boundary = input.projectBoundary ?? input.projectCwd;
    for (const folder of [".agents", ".agent"]) {
      await scanMarkdownItemsInDir({
        dir: join(input.projectCwd, folder, "workflows"),
        confineBoundary: boundary,
        includeWorkflowJsonSubdirs: true,
        seen: seenWorkflows,
        out: workflows,
      });
      await scanMarkdownItemsInDir({
        dir: join(input.projectCwd, folder, "agents"),
        confineBoundary: boundary,
        includeWorkflowJsonSubdirs: false,
        seen: seenAgents,
        out: agents,
      });
      await scanAgentsJsonFile({
        filePath: join(input.projectCwd, folder, "agents.json"),
        confineBoundary: boundary,
        seen: seenAgents,
        out: agents,
      });
    }
  }

  const configDir = join(input.profileDir, "config");
  await scanMarkdownItemsInDir({
    dir: join(configDir, "workflows"),
    confineBoundary: input.profileDir,
    includeWorkflowJsonSubdirs: true,
    seen: seenWorkflows,
    out: workflows,
  });
  await scanMarkdownItemsInDir({
    dir: join(configDir, "agents"),
    confineBoundary: input.profileDir,
    includeWorkflowJsonSubdirs: false,
    seen: seenAgents,
    out: agents,
  });
  await scanAgentsJsonFile({
    filePath: join(configDir, "agents.json"),
    confineBoundary: input.profileDir,
    seen: seenAgents,
    out: agents,
  });

  return { workflows, agents };
}

/** Measures Antigravity's built-in skills unpacked under `<profileDir>/antigravity-acp/builtin/skills`. */
async function measureBuiltinAntigravitySkills(profileDir: string): Promise<{
  readonly bytes: number;
  readonly count: number;
}> {
  const dir = join(antigravityAgentDir(profileDir), "builtin", "skills");
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  let bytes = 0;
  let count = 0;
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    const skillPath = join(dir, entry.name, "SKILL.md");
    const raw = await readRegularFile(skillPath, {
      maxBytes: MAX_BUILTIN_SKILL_BYTES,
      followLink: true,
    });
    if (!raw) continue;
    const fm = parseSimpleFrontMatter(raw.toString("utf8"));
    bytes += skillEntryBytes({
      name: fm.name ?? entry.name,
      path: skillPath,
      description: fm.description,
    });
    count += 1;
  }
  return { bytes, count };
}

/**
 * Computes the estimated Antigravity customization budget for a profile and
 * optional project scope, breaking down Threadlines MCP tools, enabled
 * plugins, standalone skills, standalone workflows and custom agents,
 * standalone MCP servers (charging full schemas only for eager tools), and
 * built-in skills (excluded on Antigravity 1.5.30+).
 */
export async function computeAntigravityCustomizationBudget(input: {
  readonly profileDir: string;
  readonly installedPlugins: ReadonlyArray<AntigravityInstalledPluginRecord>;
  readonly skills: ReadonlyArray<ProviderExtensionSkill>;
  readonly mcpServers: ReadonlyArray<ProviderExtensionMcpServer>;
  readonly serverSettings?: ServerSettings | undefined;
  readonly antigravityVersion?: string | null | undefined;
  readonly projectCwd?: string | undefined;
  readonly projectBoundary?: string | undefined;
  readonly scope: "machine" | "project";
}): Promise<ProviderExtensionCustomizationBudget> {
  const nativeLazyMcp = antigravitySupportsNativeLazyMcpVersion(input.antigravityVersion);
  const exemptBuiltinSkills = antigravityExemptsBuiltinSkillsVersion(input.antigravityVersion);
  const [threadlines, builtin, standaloneCustom] = await Promise.all([
    Promise.resolve(measureThreadlinesEagerMcpTools(input.serverSettings, { nativeLazyMcp })),
    exemptBuiltinSkills
      ? Promise.resolve({ bytes: 0, count: 0 })
      : measureBuiltinAntigravitySkills(input.profileDir),
    measureStandaloneWorkflowsAndAgents({
      profileDir: input.profileDir,
      projectCwd: input.projectCwd,
      projectBoundary: input.projectBoundary,
      scope: input.scope,
    }),
  ]);

  const contributors: Array<ProviderExtensionBudgetContributor> = [];
  let unmeasuredMcpServers = 0;

  // Group plugin-owned MCP servers by pluginId so each plugin's total cost
  // reflects its skills, agents, and bundled MCP tool definitions together.
  const pluginMcpServers = new Map<string, Array<ProviderExtensionMcpServer>>();
  const standaloneMcpServers: Array<ProviderExtensionMcpServer> = [];
  for (const server of input.mcpServers) {
    if (server.enabled === false) continue;
    if (server.origin?.kind === "plugin" && server.origin.pluginId) {
      const list = pluginMcpServers.get(server.origin.pluginId) ?? [];
      list.push(server);
      pluginMcpServers.set(server.origin.pluginId, list);
    } else {
      standaloneMcpServers.push(server);
    }
  }

  let pluginsBytes = 0;
  let pluginsItemCount = 0;
  for (const record of input.installedPlugins) {
    if (record.plugin.enabled === false) continue;
    let bytes = 0;
    let itemCount = 0;
    for (const component of record.components) {
      if (component.kind === "skill" || component.kind === "agent") {
        bytes += skillEntryBytes({
          name: component.name,
          path: component.path,
          description: component.description,
        });
        itemCount += 1;
      }
    }
    const ownedServers = pluginMcpServers.get(record.dirName) ?? [];
    for (const server of ownedServers) {
      const measured = mcpServerToolBytes(server);
      if (measured.measured) {
        bytes += measured.bytes;
        itemCount += measured.toolCount;
        if (measured.partial) {
          unmeasuredMcpServers += 1;
        }
      } else {
        unmeasuredMcpServers += 1;
      }
    }
    pluginsBytes += bytes;
    pluginsItemCount += itemCount;
    const tokens = bytesToTokens(bytes);
    if (tokens > 0) {
      contributors.push({
        kind: "plugin",
        id: record.plugin.id,
        label: record.plugin.displayName ?? record.plugin.name,
        tokens,
        itemCount,
      });
    }
  }

  let standaloneSkillsBytes = 0;
  let standaloneSkillsCount = 0;
  for (const skill of input.skills) {
    if (skill.enabled === false || skill.bundleId !== undefined) continue;
    standaloneSkillsBytes += skillEntryBytes({
      name: skill.name,
      path: skill.path,
      description: skill.description,
    });
    standaloneSkillsCount += 1;
  }

  let standaloneWorkflowsBytes = 0;
  for (const workflow of standaloneCustom.workflows) {
    standaloneWorkflowsBytes += workflow.bytes;
    const tokens = bytesToTokens(workflow.bytes);
    if (tokens > 0) {
      contributors.push({
        kind: "workflow",
        id: workflow.name,
        label: workflow.name,
        tokens,
        itemCount: 1,
      });
    }
  }

  let standaloneAgentsBytes = 0;
  for (const agent of standaloneCustom.agents) {
    standaloneAgentsBytes += agent.bytes;
    const tokens = bytesToTokens(agent.bytes);
    if (tokens > 0) {
      contributors.push({
        kind: "agent",
        id: agent.name,
        label: agent.name,
        tokens,
        itemCount: 1,
      });
    }
  }

  let standaloneMcpBytes = 0;
  let standaloneMcpToolsCount = 0;
  for (const server of standaloneMcpServers) {
    const measured = mcpServerToolBytes(server);
    if (measured.measured) {
      standaloneMcpBytes += measured.bytes;
      standaloneMcpToolsCount += measured.toolCount;
      if (measured.partial) {
        unmeasuredMcpServers += 1;
      }
      const tokens = bytesToTokens(measured.bytes);
      if (tokens > 0) {
        contributors.push({
          kind: "mcpServer",
          id: server.name,
          label: server.name,
          tokens,
          itemCount: measured.toolCount,
        });
      }
    } else {
      unmeasuredMcpServers += 1;
    }
  }

  const segments: Array<ProviderExtensionBudgetSegment> = [
    {
      id: "threadlinesTools",
      label: "Threadlines tools",
      tokens: bytesToTokens(threadlines.bytes),
      itemCount: threadlines.count,
    },
    ...(pluginsBytes > 0 || pluginsItemCount > 0
      ? [
          {
            id: "plugins" as const,
            label: "Plugins",
            tokens: bytesToTokens(pluginsBytes),
            itemCount: pluginsItemCount,
          },
        ]
      : []),
    ...(standaloneSkillsBytes > 0 || standaloneSkillsCount > 0
      ? [
          {
            id: "skills" as const,
            label: "Skills",
            tokens: bytesToTokens(standaloneSkillsBytes),
            itemCount: standaloneSkillsCount,
          },
        ]
      : []),
    ...(standaloneWorkflowsBytes > 0 || standaloneCustom.workflows.length > 0
      ? [
          {
            id: "workflows" as const,
            label: "Workflows",
            tokens: bytesToTokens(standaloneWorkflowsBytes),
            itemCount: standaloneCustom.workflows.length,
          },
        ]
      : []),
    ...(standaloneAgentsBytes > 0 || standaloneCustom.agents.length > 0
      ? [
          {
            id: "agents" as const,
            label: "Agents",
            tokens: bytesToTokens(standaloneAgentsBytes),
            itemCount: standaloneCustom.agents.length,
          },
        ]
      : []),
    ...(standaloneMcpBytes > 0 || standaloneMcpToolsCount > 0
      ? [
          {
            id: "mcpServers" as const,
            label: "MCP servers",
            tokens: bytesToTokens(standaloneMcpBytes),
            itemCount: standaloneMcpToolsCount,
          },
        ]
      : []),
    ...(builtin.bytes > 0 || builtin.count > 0
      ? [
          {
            id: "builtin" as const,
            label: "Built-in",
            tokens: bytesToTokens(builtin.bytes),
            itemCount: builtin.count,
          },
        ]
      : []),
  ];

  const estimatedTokens = segments.reduce((sum, segment) => sum + segment.tokens, 0);
  const status =
    estimatedTokens >= ANTIGRAVITY_EAGER_TOKEN_LIMIT
      ? "over"
      : estimatedTokens >= ANTIGRAVITY_EAGER_WARNING_THRESHOLD
        ? "warning"
        : "ok";

  const topContributors = contributors
    .toSorted((left, right) => right.tokens - left.tokens || left.label.localeCompare(right.label))
    .slice(0, MAX_TOP_CONTRIBUTORS);

  return {
    estimatedTokens,
    limitTokens: ANTIGRAVITY_EAGER_TOKEN_LIMIT,
    status,
    segments,
    topContributors,
    ...(unmeasuredMcpServers > 0 ? { unmeasuredMcpServers } : {}),
    scope: input.scope,
  };
}
