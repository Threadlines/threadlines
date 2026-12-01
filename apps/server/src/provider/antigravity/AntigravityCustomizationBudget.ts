// @effect-diagnostics nodeBuiltinImport:off - reads built-in Antigravity skill metadata from profileDir
/**
 * AntigravityCustomizationBudget — estimates a profile/project's eager
 * customization token footprint against Antigravity CLI's 20,000-token cap.
 *
 * Antigravity CLI (`agy acp`) attaches dynamic session MCP servers eagerly and
 * shares one 20,000-token `customization_token_budget` across eager MCP tools,
 * skills, workflows, and subagents (rules have their own 20,000-token budget in
 * 1.5.21+). When the eager set exceeds 20,000 tokens, `agy` evicts the largest
 * items first, silently dropping MCP tools or skills.
 *
 * @module provider/antigravity/AntigravityCustomizationBudget
 */
import * as fs from "node:fs/promises";
import { join } from "node:path";

import type {
  ProviderExtensionBudgetContributor,
  ProviderExtensionBudgetSegment,
  ProviderExtensionCustomizationBudget,
  ProviderExtensionMcpServer,
  ProviderExtensionSkill,
  ServerSettings,
} from "@threadlines/contracts";
import { agentInvitesMode, agentThreadsMode } from "@threadlines/shared/serverSettings";
import { Tool } from "effect/ai";

import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "../../mcp/browserTools.ts";
import { AskUserToRunTool } from "../../mcp/commandTools.ts";
import { DEVICE_TOOLS } from "../../mcp/deviceTools.ts";
import { RoomEndpointToolkit } from "../../mcp/McpRoomServer.ts";
import { PreviewPageTool, ShowPageTool } from "../../mcp/pageTools.ts";
import {
  INVITE_TOOL_NAMES,
  MULTI_AGENT_ROOM_TOOL_NAMES,
  PROJECT_NOTE_WRITE_TOOL_NAME,
  SCHEDULE_TOOL_NAMES,
  SCHEDULED_RUN_TOOL_NAME,
  THREAD_TOOL_NAMES,
} from "../../mcp/roomToolAccess.ts";
import { FindVsCodeThemeTool, PreviewThemeTool, ShowThemeTool } from "../../mcp/themeTools.ts";
import type { AntigravityInstalledPluginRecord } from "./AntigravityExtensions.ts";
import { readRegularFile } from "./AntigravityFileReads.ts";
import { antigravityAgentDir } from "./AntigravityProfile.ts";

/** Hard eager customization token budget enforced by Antigravity CLI (`customization_token_budget`). */
export const ANTIGRAVITY_EAGER_TOKEN_LIMIT = 20_000;
/** Warn once estimated usage reaches 80% of the 20,000-token eager cap. */
export const ANTIGRAVITY_EAGER_WARNING_THRESHOLD = 16_000;
/** Conservative 4 UTF-8 bytes/token estimate matching Antigravity's truncation boundary. */
const BYTES_PER_TOKEN = 4;
const MAX_BUILTIN_SKILL_BYTES = 32_000;
const MAX_TOP_CONTRIBUTORS = 5;

const INVITE_SET = new Set<string>(INVITE_TOOL_NAMES);
const MULTI_AGENT_ROOM_SET = new Set<string>(MULTI_AGENT_ROOM_TOOL_NAMES);
const THREAD_SET = new Set<string>(THREAD_TOOL_NAMES);
const SCHEDULE_SET = new Set<string>(SCHEDULE_TOOL_NAMES);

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

let cachedToolBytes: Readonly<{
  browser: { readonly bytes: number; readonly count: number };
  pages: { readonly bytes: number; readonly count: number };
  commands: { readonly bytes: number; readonly count: number };
  device: { readonly bytes: number; readonly count: number };
  roomByName: ReadonlyMap<string, number>;
}> | null = null;

function threadlinesToolBytesTable() {
  if (cachedToolBytes !== null) return cachedToolBytes;
  const sumToolkit = (tools: ReadonlyArray<Tool.Any>) => ({
    bytes: tools.reduce((total, tool) => total + measureToolBytes(tool), 0),
    count: tools.length,
  });
  const roomByName = new Map<string, number>();
  for (const tool of Object.values(RoomEndpointToolkit.tools)) {
    roomByName.set(tool.name, measureToolBytes(tool));
  }
  cachedToolBytes = {
    browser: sumToolkit([
      ...Object.values(BrowserStandardToolkit.tools),
      ...Object.values(BrowserScreenshotToolkit.tools),
    ]),
    pages: sumToolkit([
      ShowPageTool,
      PreviewPageTool,
      ShowThemeTool,
      PreviewThemeTool,
      FindVsCodeThemeTool,
    ]),
    commands: sumToolkit([AskUserToRunTool]),
    device: sumToolkit(DEVICE_TOOLS),
    roomByName,
  };
  return cachedToolBytes;
}

/** Measures Threadlines' own eager MCP tools enabled by `settings` for a typical chat session. */
export function measureThreadlinesEagerMcpTools(settings: ServerSettings | undefined): {
  readonly bytes: number;
  readonly count: number;
} {
  const table = threadlinesToolBytesTable();
  let bytes = table.browser.bytes;
  let count = table.browser.count;

  if (settings?.enableAgentPages !== false) {
    bytes += table.pages.bytes;
    count += table.pages.count;
  }
  if (settings?.enableCommandRequests !== false) {
    bytes += table.commands.bytes;
    count += table.commands.count;
  }
  if (settings?.enableDevices === true && settings.agentDeviceAccess === true) {
    bytes += table.device.bytes;
    count += table.device.count;
  }

  const invitesOn = settings ? agentInvitesMode(settings) !== "off" : true;
  const threadsOn = settings ? agentThreadsMode(settings) !== "off" : true;
  const noteWriteOn = settings?.projectNotes !== "off";
  for (const [name, size] of table.roomByName) {
    if (name === SCHEDULED_RUN_TOOL_NAME) continue;
    // Standard solo chats do not attach multi-agent room coordination tools.
    if (MULTI_AGENT_ROOM_SET.has(name)) continue;
    if (!invitesOn && INVITE_SET.has(name)) continue;
    if (!threadsOn && (THREAD_SET.has(name) || SCHEDULE_SET.has(name))) continue;
    if (!noteWriteOn && name === PROJECT_NOTE_WRITE_TOOL_NAME) continue;
    bytes += size;
    count += 1;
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
} {
  const defs = server.toolDefinitions;
  if (!defs || defs.length === 0) {
    return { bytes: 0, toolCount: server.toolCount ?? 0, measured: false };
  }
  let bytes = 0;
  for (const tool of defs) {
    bytes += Buffer.byteLength(
      JSON.stringify({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
      }),
      "utf8",
    );
  }
  return { bytes, toolCount: defs.length, measured: true };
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
 * Computes the estimated Antigravity eager customization budget for a profile
 * and optional project scope, breaking down Threadlines MCP tools, enabled
 * plugins, standalone skills, standalone MCP servers, and built-in skills.
 */
export async function computeAntigravityCustomizationBudget(input: {
  readonly profileDir: string;
  readonly installedPlugins: ReadonlyArray<AntigravityInstalledPluginRecord>;
  readonly skills: ReadonlyArray<ProviderExtensionSkill>;
  readonly mcpServers: ReadonlyArray<ProviderExtensionMcpServer>;
  readonly serverSettings?: ServerSettings | undefined;
  readonly scope: "machine" | "project";
}): Promise<ProviderExtensionCustomizationBudget> {
  const [threadlines, builtin] = await Promise.all([
    Promise.resolve(measureThreadlinesEagerMcpTools(input.serverSettings)),
    measureBuiltinAntigravitySkills(input.profileDir),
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

  let standaloneMcpBytes = 0;
  let standaloneMcpToolsCount = 0;
  for (const server of standaloneMcpServers) {
    const measured = mcpServerToolBytes(server);
    if (measured.measured) {
      standaloneMcpBytes += measured.bytes;
      standaloneMcpToolsCount += measured.toolCount;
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
