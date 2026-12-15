/**
 * How Antigravity's tool calls reach the timeline: bounded text, no inline
 * image data, and an MCP call made through `call_mcp_tool` shown as that
 * tool rather than as a shell command.
 *
 * `agy acp` puts whole command output, file text and screenshots on its tool
 * updates. Each update is bounded here before the ACP core reads it, so the
 * runtime events (what is stored and shown) never carry more than
 * `ANTIGRAVITY_TOOL_TEXT_LIMIT` characters per field, marker included. An
 * edit's `diff` block is the exception: the core counts the edit's lines
 * from its old and new text, so they stay whole. Content blocks keep the
 * shape ACP gives them, so the core can read every field it expects.
 * Rules follow T3 Code's (AntigravityProtocol.ts, commits df67c4f7f9,
 * c4dc9ed55b, 7f928416b2): a command line keeps its start (the program and
 * its target are there), output and other text keep their end, and a cut
 * never splits a character.
 *
 * @module provider/antigravity/AntigravityToolCalls
 */
import {
  AGENT_PAGE_PREVIEW_TOOL_NAME,
  AGENT_PAGE_SHOW_TOOL_NAME,
} from "@threadlines/shared/agentPages";
import * as Schema from "effect/Schema";
import * as EffectAcpSchema from "effect-acp/schema";

import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "../../mcp/browserTools.ts";
import { ASK_USER_TO_RUN_TOOL_NAME, COMMANDS_MCP_SERVER_NAME } from "../../mcp/commandTools.ts";
import {
  DEFERRED_DISPATCH_TOOL_NAMES,
  DEFERRED_TOOL_CALL_NAME,
  DEFERRED_TOOL_HELP_NAME,
} from "../../mcp/deferredToolDispatch.ts";
import { COMPUTER_MCP_SERVER_NAME, COMPUTER_TOOLS } from "../../mcp/computerTools.ts";
import { DEVICE_MCP_SERVER_NAME, DEVICE_TOOLS } from "../../mcp/deviceTools.ts";
import { BROWSER_MCP_SERVER_NAME } from "../../mcp/McpHttpServer.ts";
import { PAGES_MCP_SERVER_NAME } from "../../mcp/pageTools.ts";
import {
  ROOM_MCP_SERVER_NAME,
  ROOM_TOOL_NAMES,
  SCHEDULED_RUN_TOOL_NAME,
} from "../../mcp/roomToolAccess.ts";
import {
  THEME_FIND_VSCODE_TOOL_NAME,
  THEME_PREVIEW_TOOL_NAME,
  THEME_SHOW_TOOL_NAME,
} from "../../mcp/themeTools.ts";
import { type AcpToolCallState, makeToolCallState } from "../acp/AcpRuntimeModel.ts";

/** The most characters one tool text field keeps, its cut marker included. */
export const ANTIGRAVITY_TOOL_TEXT_LIMIT = 8_000;
/** All text kept from one tool update, across its fields. */
const UPDATE_TEXT_BUDGET = 64_000;
/** Values kept from one payload, so a huge array or object can't flood it. */
const PAYLOAD_NODE_BUDGET = 512;
const MAX_DEPTH = 12;

const OUTPUT_CUT = "[Earlier output truncated]\n\n";
const OUTPUT_HEAD_CUT = "\n\n[Output truncated]";
const COMMAND_CUT = "\n\n[Command truncated]";

/** Fields that hold a command line: the start says what runs. The core reads the same ones. */
const COMMAND_LINE_FIELDS = new Set([
  "CommandLine",
  "command_line",
  "commandLine",
  "command",
  "cmd",
  "executable",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A fresh copy, so the engine can't keep the large original alive through a slice. */
const copyText = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");

/** Keeps the end of long text, within `limit` with its marker; never half a character. */
export function boundAntigravityText(text: string, limit = ANTIGRAVITY_TOOL_TEXT_LIMIT): string {
  if (text.length <= limit) return text;
  const room = Math.max(0, limit - OUTPUT_CUT.length);
  const tail = room === 0 ? "" : text.slice(-room).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyText(`${OUTPUT_CUT}${tail}`);
}

/** Keeps the start of long report or prose text, within `limit` with its marker; never half a character. */
export function boundAntigravityTextHead(
  text: string,
  limit = ANTIGRAVITY_TOOL_TEXT_LIMIT,
): string {
  if (text.length <= limit) return copyText(text);
  const room = Math.max(0, limit - OUTPUT_HEAD_CUT.length);
  const head = text
    .slice(0, room)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
  return copyText(head.length > 0 ? `${head}${OUTPUT_HEAD_CUT}` : OUTPUT_HEAD_CUT.trimStart());
}

/** Keeps the start of a long command line, within `limit` with its marker; never half a character. */
export function boundAntigravityCommandLine(
  text: string,
  limit = ANTIGRAVITY_TOOL_TEXT_LIMIT,
): string {
  if (text.length <= limit) return text;
  const room = Math.max(0, limit - COMMAND_CUT.length);
  const head = text.slice(0, room).replace(/[\uD800-\uDBFF]$/u, "");
  return copyText(`${head}${COMMAND_CUT}`);
}

interface Budget {
  nodes: number;
  text: number;
}

/** One text field within the update's budget; a field past it keeps only its marker. */
function boundField(value: string, budget: { text: number }, field?: string): string {
  const limit = Math.min(ANTIGRAVITY_TOOL_TEXT_LIMIT, Math.max(0, budget.text));
  const text =
    field !== undefined && COMMAND_LINE_FIELDS.has(field)
      ? boundAntigravityCommandLine(value, limit)
      : boundAntigravityText(value, limit);
  budget.text -= text.length;
  return text;
}

const isInlineImage = (record: Record<string, unknown>) =>
  record.type === "image" ||
  (typeof record.mimeType === "string" && record.mimeType.toLowerCase().startsWith("image/"));

/**
 * A free-form payload value (`rawInput`, `rawOutput`, `_meta`: any JSON to
 * ACP) with its text bounded and inline image data left out. `undefined`
 * means "drop it".
 */
function boundValue(value: unknown, budget: Budget, depth: number, field?: string): unknown {
  if (depth > MAX_DEPTH || budget.nodes-- <= 0) return undefined;
  if (typeof value === "string") {
    if (/^data:image\//iu.test(value)) return undefined;
    return boundField(value, budget, field);
  }
  if (Array.isArray(value)) {
    const kept: Array<unknown> = [];
    for (const entry of value) {
      if (budget.nodes <= 0) break;
      const bounded = boundValue(entry, budget, depth + 1);
      if (bounded !== undefined) kept.push(bounded);
    }
    return kept;
  }
  if (!isRecord(value)) return value;
  const image = isInlineImage(value);
  // A command line is budgeted before any other field, so a large field
  // beside it can never leave it just the cut marker. The keys keep their order.
  const entries = Object.entries(value);
  const bounded = new Map<string, unknown>();
  for (const [key, entry] of [
    ...entries.filter(([key]) => COMMAND_LINE_FIELDS.has(key)),
    ...entries.filter(([key]) => !COMMAND_LINE_FIELDS.has(key)),
  ]) {
    if (budget.nodes <= 0) break;
    if (image && (key === "data" || key === "blob")) continue;
    bounded.set(key, boundValue(entry, budget, depth + 1, key));
  }
  const kept: Record<string, unknown> = {};
  for (const [key] of entries) {
    const entry = bounded.get(key);
    if (entry !== undefined) kept[key] = entry;
  }
  return kept;
}

/** A tool payload (`rawInput`, `rawOutput`, `_meta`) with its text bounded and images left out. */
export function boundAntigravityToolPayload(
  payload: unknown,
  budget: { text: number } = { text: UPDATE_TEXT_BUDGET },
): unknown {
  const nodes: Budget = { nodes: PAYLOAD_NODE_BUDGET, text: budget.text };
  const bounded = boundValue(payload, nodes, 0);
  budget.text = nodes.text;
  return bounded;
}

const isToolCallContent = Schema.is(EffectAcpSchema.ToolCallContent);

/**
 * One tool content block, bounded field by field in its own shape, or
 * `undefined` for a block that is only bytes (an image, audio, a binary
 * resource). A diff stays whole. A block this can't rebuild as valid ACP
 * content is left as it came.
 */
function boundContentEntry(
  entry: EffectAcpSchema.ToolCallContent,
  budget: { text: number },
): EffectAcpSchema.ToolCallContent | undefined {
  if (entry.type === "terminal") {
    const terminalId = boundAntigravityCommandLine(entry.terminalId, 256);
    budget.text -= terminalId.length;
    return { type: "terminal", terminalId };
  }
  if (entry.type !== "content") return entry;
  const block = entry.content;
  let bounded: EffectAcpSchema.ToolCallContent;
  switch (block.type) {
    case "image":
    case "audio":
      return undefined;
    case "text":
      bounded = {
        type: "content",
        content: { type: "text", text: boundField(block.text, budget) },
      };
      break;
    case "resource_link":
      // A `data:` link is the bytes themselves, like an image.
      if (/^data:/iu.test(block.uri)) return undefined;
      bounded = {
        type: "content",
        content: {
          type: "resource_link",
          uri: boundField(block.uri, budget, "command"),
          name: boundField(block.name, budget),
          ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
          ...(typeof block.title === "string" ? { title: boundField(block.title, budget) } : {}),
          ...(typeof block.size === "number" ? { size: block.size } : {}),
        },
      };
      break;
    case "resource": {
      const resource = block.resource;
      if (!("text" in resource) || /^data:/iu.test(resource.uri)) return undefined;
      bounded = {
        type: "content",
        content: {
          type: "resource",
          resource: {
            uri: boundField(resource.uri, budget, "command"),
            text: boundField(resource.text, budget),
            ...(typeof resource.mimeType === "string" ? { mimeType: resource.mimeType } : {}),
          },
        },
      };
      break;
    }
    default:
      return entry;
  }
  return isToolCallContent(bounded) ? bounded : entry;
}

/**
 * Bounds one session update before the ACP core reads it: a tool call's
 * title, payloads and content. Other updates pass through.
 */
export function normalizeAntigravitySessionUpdate(
  notification: EffectAcpSchema.SessionNotification,
): EffectAcpSchema.SessionNotification {
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return notification;
  }
  // What says what runs (the input) is budgeted first, then what it printed.
  const budget = { text: UPDATE_TEXT_BUDGET };
  const rawInput =
    update.rawInput !== undefined
      ? boundAntigravityToolPayload(update.rawInput, budget)
      : undefined;
  const rawOutput =
    update.rawOutput !== undefined
      ? boundAntigravityToolPayload(update.rawOutput, budget)
      : undefined;
  const content = update.content?.flatMap((entry) => {
    const bounded = boundContentEntry(entry, budget);
    return bounded === undefined ? [] : [bounded];
  });
  const meta =
    update._meta !== undefined && update._meta !== null
      ? boundAntigravityToolPayload(update._meta, budget)
      : undefined;
  return {
    ...notification,
    update: {
      ...update,
      ...(typeof update.title === "string" ? { title: boundAntigravityText(update.title) } : {}),
      ...(update.rawInput !== undefined ? { rawInput } : {}),
      ...(update.rawOutput !== undefined ? { rawOutput } : {}),
      ...(update.content !== undefined && update.content !== null
        ? { content: content ?? [] }
        : {}),
      ...(update._meta !== undefined && update._meta !== null
        ? { _meta: isRecord(meta) ? meta : null }
        : {}),
    },
  } as EffectAcpSchema.SessionNotification;
}

// ── Auto-review escalation metadata (`_meta.antigravity.autoReview`) ──

export type AntigravityAutoReviewDecision = "approved" | "escalated";

export interface AntigravityAutoReviewTrigger {
  readonly type: string;
  readonly detail?: string;
}

export interface AntigravityAutoReview {
  readonly decision: AntigravityAutoReviewDecision;
  readonly mode: string;
  readonly trigger?: AntigravityAutoReviewTrigger;
}

const AUTO_REVIEW_FIELD_LIMIT = 64;
const AUTO_REVIEW_DETAIL_LIMIT = 500;

function trimAutoReviewField(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const collapsed = value.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return undefined;
  if (collapsed.length <= limit) return copyText(collapsed);
  const sliced = collapsed
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd();
  return sliced.length > 0 ? copyText(sliced) : undefined;
}

/** Validates an already-extracted `autoReview` record (e.g. from `toolCall.data`). */
export function readAntigravityAutoReview(value: unknown): AntigravityAutoReview | undefined {
  if (!isRecord(value)) return undefined;
  if (value.decision !== "approved" && value.decision !== "escalated") return undefined;
  const mode = trimAutoReviewField(value.mode, AUTO_REVIEW_FIELD_LIMIT);
  if (mode === undefined) return undefined;
  let trigger: AntigravityAutoReviewTrigger | undefined;
  if (isRecord(value.trigger)) {
    const type = trimAutoReviewField(value.trigger.type, AUTO_REVIEW_FIELD_LIMIT);
    if (type !== undefined) {
      const detail = trimAutoReviewField(value.trigger.detail, AUTO_REVIEW_DETAIL_LIMIT);
      trigger = detail !== undefined ? { type, detail } : { type };
    }
  }
  return trigger !== undefined
    ? { decision: value.decision, mode, trigger }
    : { decision: value.decision, mode };
}

/**
 * Extracts Antigravity's `_meta.antigravity.autoReview` decision and trigger
 * metadata from a `tool_call`, `tool_call_update`, or `session/request_permission`
 * `_meta` object.
 */
export function extractAntigravityAutoReview(meta: unknown): AntigravityAutoReview | undefined {
  if (!isRecord(meta)) return undefined;
  const antigravity = meta.antigravity;
  if (!isRecord(antigravity)) return undefined;
  return readAntigravityAutoReview(antigravity.autoReview);
}

// ── MCP tools reached through `call_mcp_tool` ────────────────────────

/** An MCP tool call through `call_mcp_tool`, as its input names it. */
export interface AntigravityProxiedMcpTool {
  readonly server: string;
  readonly tool: string;
  readonly arguments?: Record<string, unknown>;
}

/** The fields of a tool call update the wrapper check reads. */
export interface AntigravityToolCallUpdate {
  readonly title?: string | null | undefined;
  readonly kind?: string | null | undefined;
  readonly rawInput?: unknown;
  readonly content?: ReadonlyArray<{ readonly type: string }> | null | undefined;
  readonly locations?: ReadonlyArray<unknown> | null | undefined;
  readonly _meta?: unknown;
}

/** The input of a `call_mcp_tool` call holds these and nothing else. */
const WRAPPER_INPUT_KEYS = new Set(["ServerName", "ToolName", "Arguments"]);

const DIRECT_MCP_TITLE_PREFIX = "Run mcp_";

/**
 * Exact lookup of `Run mcp_<server>_<tool>` titles for Threadlines' own MCP
 * servers, built from the canonical tool inventories so an external MCP server
 * whose name shares a prefix (e.g. `threadlines_room_extra` + `status`) can
 * never collide with `threadlines_room`.
 */
const DIRECT_THREADLINES_MCP_TITLES: ReadonlyMap<
  string,
  { readonly server: string; readonly tool: string }
> = (() => {
  const entries = new Map<string, { readonly server: string; readonly tool: string }>();
  const register = (server: string, tools: ReadonlyArray<string>) => {
    for (const tool of tools) {
      entries.set(`${DIRECT_MCP_TITLE_PREFIX}${server}_${tool}`, { server, tool });
    }
  };
  register(ROOM_MCP_SERVER_NAME, [
    ...ROOM_TOOL_NAMES,
    SCHEDULED_RUN_TOOL_NAME,
    ...DEFERRED_DISPATCH_TOOL_NAMES,
  ]);
  register(PAGES_MCP_SERVER_NAME, [
    AGENT_PAGE_SHOW_TOOL_NAME,
    AGENT_PAGE_PREVIEW_TOOL_NAME,
    THEME_SHOW_TOOL_NAME,
    THEME_PREVIEW_TOOL_NAME,
    THEME_FIND_VSCODE_TOOL_NAME,
    ...DEFERRED_DISPATCH_TOOL_NAMES,
  ]);
  register(COMMANDS_MCP_SERVER_NAME, [ASK_USER_TO_RUN_TOOL_NAME]);
  register(
    DEVICE_MCP_SERVER_NAME,
    DEVICE_TOOLS.map((tool) => tool.name),
  );
  register(
    COMPUTER_MCP_SERVER_NAME,
    COMPUTER_TOOLS.map((tool) => tool.name),
  );
  register(BROWSER_MCP_SERVER_NAME, [
    ...Object.keys(BrowserStandardToolkit.tools),
    ...Object.keys(BrowserScreenshotToolkit.tools),
  ]);
  return entries;
})();

/** A sign that the call edits a file or runs a terminal. */
function editOrTerminalEvidence(update: AntigravityToolCallUpdate): boolean {
  if (update.kind === "edit" || update.kind === "delete" || update.kind === "move") return true;
  if (update.content?.some((entry) => entry.type === "diff" || entry.type === "terminal"))
    return true;
  return (update.locations?.length ?? 0) > 0;
}

/** Whether merged `toolCall` data already carries edit, diff, terminal, or file location evidence. */
function mergedEditOrTerminalEvidence(toolCall: AcpToolCallState): boolean {
  if (toolCall.kind === "edit" || toolCall.kind === "delete" || toolCall.kind === "move") {
    return true;
  }
  const { content, locations } = toolCall.data;
  if (
    Array.isArray(content) &&
    content.some((entry) => isRecord(entry) && (entry.type === "diff" || entry.type === "terminal"))
  ) {
    return true;
  }
  return Array.isArray(locations) && locations.length > 0;
}

function hasUnexpectedCommandField(rawInput: unknown, allowsLowercaseCommand: boolean): boolean {
  if (!isRecord(rawInput)) return false;
  return Object.keys(rawInput).some(
    (key) => COMMAND_LINE_FIELDS.has(key) && !(allowsLowercaseCommand && key === "command"),
  );
}

/**
 * Whether merged `toolCall` state carries a shell command retained from an
 * earlier update (even when a newer update replaces `rawInput`). For
 * `ask_user_to_run`, a command that matches the current update's lowercase
 * `rawInput.command` is legitimate.
 */
function hasRetainedCommandEvidence(
  toolCall: AcpToolCallState,
  update: AntigravityToolCallUpdate,
  allowsLowercaseCommand: boolean,
): boolean {
  const mergedCommand =
    toolCall.command ??
    (typeof toolCall.data.command === "string" ? toolCall.data.command : undefined);
  if (mergedCommand === undefined) return false;
  if (!allowsLowercaseCommand) return true;
  const currentCommand =
    isRecord(update.rawInput) && typeof update.rawInput.command === "string"
      ? update.rawInput.command.trim()
      : undefined;
  return currentCommand === undefined || currentCommand !== mergedCommand;
}

/** A sign that the call runs a command or changes a file: never an MCP wrapper then. */
function commandOrEditEvidence(update: AntigravityToolCallUpdate): boolean {
  if (editOrTerminalEvidence(update)) return true;
  return hasUnexpectedCommandField(update.rawInput, false);
}

/** Server and tool names kept, at most this long. */
const NAME_LIMIT = 256;

/**
 * The MCP tool this update positively says it runs through `call_mcp_tool`,
 * read from the update exactly as the agent sent it (before any bounding):
 * an `execute` call titled exactly "MCP Tool <ToolName>", whose input holds
 * exactly `ServerName` and `ToolName` (non-empty text) and `Arguments` (an
 * object), with no command or edit about it (agy 1.5.12, T3 Code
 * 7f928416b2). Anything else is `undefined` and stays what the agent
 * called it.
 */
export function antigravityProxiedMcpTool(
  update: AntigravityToolCallUpdate,
): AntigravityProxiedMcpTool | undefined {
  const input = update.rawInput;
  if (!isRecord(input) || commandOrEditEvidence(update)) return undefined;
  if (update.kind !== "execute") return undefined;
  const keys = Object.keys(input);
  if (keys.length !== WRAPPER_INPUT_KEYS.size || !keys.every((key) => WRAPPER_INPUT_KEYS.has(key)))
    return undefined;
  const { ServerName: server, ToolName: tool, Arguments: args } = input;
  if (typeof server !== "string" || typeof tool !== "string" || !server || !tool) return undefined;
  if (!isRecord(args)) return undefined;
  if (update.title !== `MCP Tool ${tool}`) return undefined;
  return { server, tool, arguments: args };
}

/**
 * The Threadlines MCP tool `agy acp` 1.5 invokes directly as `kind: "other"`,
 * `title: "Run mcp_<server>_<tool>"` with tool arguments in `rawInput`.
 * Matches only the exact registered Threadlines server/tool inventory and
 * rejects edits, terminals, file locations, non-object inputs, and unexpected
 * command-line fields (`ask_user_to_run`'s own `command` parameter is the sole
 * exception).
 */
const DEFERRED_DISPATCH_TARGETS: Readonly<Record<string, ReadonlySet<string>>> = {
  [ROOM_MCP_SERVER_NAME]: new Set<string>(ROOM_TOOL_NAMES),
  [PAGES_MCP_SERVER_NAME]: new Set<string>([
    THEME_SHOW_TOOL_NAME,
    THEME_PREVIEW_TOOL_NAME,
    THEME_FIND_VSCODE_TOOL_NAME,
  ]),
};

const DEFERRED_HELP_INPUT_KEYS = new Set(["tool", "toolSummary"]);
const DEFERRED_CALL_INPUT_KEYS = new Set(["tool", "arguments", "toolSummary"]);

/**
 * Validates that a `Run mcp_<server>_tool_help` or `Run mcp_<server>_tool_call`
 * payload actually matches Threadlines' dispatcher schema, preventing an
 * external server named e.g. `threadlines_room_tool` with a tool named `call`
 * from colliding with `threadlines_room` + `tool_call`.
 */
function matchesDeferredDispatchInput(server: string, tool: string, rawInput: unknown): boolean {
  if (tool === DEFERRED_TOOL_HELP_NAME) {
    if (rawInput === undefined || rawInput === null) return true;
    if (!isRecord(rawInput)) return false;
    if (!Object.keys(rawInput).every((key) => DEFERRED_HELP_INPUT_KEYS.has(key))) return false;
    return rawInput.tool === undefined || typeof rawInput.tool === "string";
  }
  if (tool === DEFERRED_TOOL_CALL_NAME) {
    if (!isRecord(rawInput)) return false;
    if (!Object.keys(rawInput).every((key) => DEFERRED_CALL_INPUT_KEYS.has(key))) return false;
    const allowedTargets = DEFERRED_DISPATCH_TARGETS[server];
    if (typeof rawInput.tool !== "string" || !allowedTargets?.has(rawInput.tool)) return false;
    return rawInput.arguments === undefined || isRecord(rawInput.arguments);
  }
  return true;
}

export function antigravityDirectMcpTool(
  update: AntigravityToolCallUpdate,
): AntigravityProxiedMcpTool | undefined {
  if (update.kind !== "other" || editOrTerminalEvidence(update)) return undefined;
  if (typeof update.title !== "string") return undefined;
  const matched = DIRECT_THREADLINES_MCP_TITLES.get(update.title);
  if (matched === undefined) return undefined;
  if (update.rawInput !== undefined && update.rawInput !== null && !isRecord(update.rawInput)) {
    return undefined;
  }
  const allowsLowercaseCommand =
    matched.server === COMMANDS_MCP_SERVER_NAME && matched.tool === ASK_USER_TO_RUN_TOOL_NAME;
  if (hasUnexpectedCommandField(update.rawInput, allowsLowercaseCommand)) {
    return undefined;
  }
  if (!matchesDeferredDispatchInput(matched.server, matched.tool, update.rawInput)) {
    return undefined;
  }
  return {
    server: matched.server,
    tool: matched.tool,
    ...(isRecord(update.rawInput) ? { arguments: update.rawInput } : {}),
  };
}

/**
 * What an approval for the call shows: the server and the tool first, then
 * its arguments, so a cut short loses the arguments' tail, never the target.
 */
export function antigravityMcpToolLabel(mcp: AntigravityProxiedMcpTool): string {
  const args = mcp.arguments === undefined ? "" : ` ${JSON.stringify(mcp.arguments)}`;
  return boundAntigravityCommandLine(`MCP tool ${mcp.server} · ${mcp.tool}${args}`);
}

/** The MCP tool a call was already shown as, from the fields `asMcpToolCall` set. */
function shownMcpTool(
  toolCall: AcpToolCallState,
): { server: string; tool: string; mode: "wrapper" | "direct" } | undefined {
  const { server, tool } = toolCall.data;
  if (typeof server !== "string" || typeof tool !== "string") return undefined;
  return { server, tool, mode: toolCall.mcpCallMode ?? "wrapper" };
}

/**
 * The call as that MCP tool. Its arguments come from the merged, bounded
 * input (the newest restatement of them), never from the unbounded report.
 */
function asMcpToolCall(
  toolCall: AcpToolCallState,
  names: { readonly server: string; readonly tool: string },
  mode: "wrapper" | "direct",
): AcpToolCallState {
  const { item: _item, command: _command, ...data } = toolCall.data;
  const { command: _shown, ...rest } = toolCall;
  const input = isRecord(data.rawInput) ? data.rawInput : undefined;
  const rawArgs = mode === "wrapper" ? input?.Arguments : input;
  const mcp: AntigravityProxiedMcpTool = {
    server: boundAntigravityCommandLine(names.server, NAME_LIMIT),
    tool: boundAntigravityCommandLine(names.tool, NAME_LIMIT),
    ...(isRecord(rawArgs) ? { arguments: rawArgs } : {}),
  };
  const { arguments: _old, ...withoutArguments } = data;
  return {
    ...rest,
    kind: "other",
    itemType: "mcp_tool_call",
    mcpCallMode: mode,
    // The approval panel names a tool call by its title.
    title: mcp.tool,
    detail: antigravityMcpToolLabel(mcp),
    data: {
      ...withoutArguments,
      kind: "other",
      server: mcp.server,
      tool: mcp.tool,
      ...(mcp.arguments !== undefined ? { arguments: mcp.arguments } : {}),
    },
  };
}

/**
 * The merged call as the core would show it without the MCP look an earlier
 * update gave it: rebuilt from its merged data, so neither the MCP title nor
 * its label stays. Its kind is the report's, else an edit when a diff says
 * it changed a file (so the diff still counts as file-change evidence), else
 * the `execute` a wrapper was.
 */
function withoutMcpTool(
  toolCall: AcpToolCallState,
  update: AntigravityToolCallUpdate,
): AcpToolCallState {
  const { server: _server, tool: _tool, arguments: _args, item: _item, ...data } = toolCall.data;
  const diff =
    (update.content ?? []).some((entry) => entry.type === "diff") ||
    (Array.isArray(data.content) &&
      data.content.some((entry) => isRecord(entry) && entry.type === "diff"));
  const kind = update.kind ?? (diff ? "edit" : "execute");
  const rebuilt = makeToolCallState({
    toolCallId: toolCall.toolCallId,
    title: update.title,
    kind: kind as EffectAcpSchema.ToolKind,
    ...(toolCall.status !== undefined
      ? { status: toolCall.status === "inProgress" ? "in_progress" : toolCall.status }
      : {}),
    rawInput: data.rawInput,
    rawOutput: data.rawOutput,
    content: data.content as ReadonlyArray<EffectAcpSchema.ToolCallContent> | undefined,
    locations: data.locations as ReadonlyArray<EffectAcpSchema.ToolCallLocation> | undefined,
  });
  const { itemType: _itemType, mcpCallMode: _mcpCallMode, ...rest } = toolCall;
  return rebuilt ?? { ...rest, kind, data: { ...data, kind } };
}

function isWrapperInput(value: unknown, shown: { server: string; tool: string }): boolean {
  if (!isRecord(value)) return false;
  return (
    Object.keys(value).every((key) => WRAPPER_INPUT_KEYS.has(key)) &&
    value.ServerName === shown.server &&
    value.ToolName === shown.tool &&
    (value.Arguments === undefined || isRecord(value.Arguments))
  );
}

function normalizeAntigravityToolCallShape(
  toolCall: AcpToolCallState,
  update: AntigravityToolCallUpdate,
): AcpToolCallState {
  const shown = shownMcpTool(toolCall);

  // If the call is already established as an MCP tool, validate strictly against
  // that same wire form (`wrapper` vs `direct`) and merged state.
  if (shown !== undefined) {
    const restated = isRecord(update.rawInput) ? update.rawInput : undefined;
    if (shown.mode === "direct") {
      const allowsLowercaseCommand =
        shown.server === COMMANDS_MCP_SERVER_NAME && shown.tool === ASK_USER_TO_RUN_TOOL_NAME;
      const conflictingDirect =
        mergedEditOrTerminalEvidence(toolCall) ||
        editOrTerminalEvidence(update) ||
        hasRetainedCommandEvidence(toolCall, update, allowsLowercaseCommand) ||
        (update.kind !== undefined && update.kind !== null && update.kind !== "other") ||
        (update.title !== undefined &&
          update.title !== null &&
          update.title !== `${DIRECT_MCP_TITLE_PREFIX}${shown.server}_${shown.tool}`) ||
        (update.rawInput !== undefined && update.rawInput !== null && !isRecord(update.rawInput)) ||
        hasUnexpectedCommandField(restated, allowsLowercaseCommand) ||
        hasUnexpectedCommandField(toolCall.data.rawInput, allowsLowercaseCommand);
      return conflictingDirect
        ? withoutMcpTool(toolCall, update)
        : asMcpToolCall(toolCall, shown, "direct");
    }

    const conflictingWrapper =
      mergedEditOrTerminalEvidence(toolCall) ||
      commandOrEditEvidence(update) ||
      hasRetainedCommandEvidence(toolCall, update, false) ||
      hasUnexpectedCommandField(toolCall.data.rawInput, false) ||
      (update.kind !== undefined && update.kind !== null && update.kind !== "execute") ||
      (update.title !== undefined &&
        update.title !== null &&
        update.title !== `MCP Tool ${shown.tool}`) ||
      (update.rawInput !== undefined && update.rawInput !== null && !isRecord(update.rawInput)) ||
      (restated !== undefined && !isWrapperInput(restated, shown));
    return conflictingWrapper
      ? withoutMcpTool(toolCall, update)
      : asMcpToolCall(toolCall, shown, "wrapper");
  }

  // An already-tagged native swarm call must be validated (and reverted on
  // edit/terminal/command/title/MCP conflict) before the early edit guard below.
  if (readTaggedSwarmTool(toolCall) !== undefined) {
    return normalizeAntigravitySwarmToolCall(toolCall, update);
  }

  // Never upgrade a call whose merged state already carries edit, diff,
  // terminal, or file location evidence into an MCP or swarm tool call.
  if (mergedEditOrTerminalEvidence(toolCall)) return toolCall;

  const named = antigravityProxiedMcpTool(update);
  if (named !== undefined) {
    return hasRetainedCommandEvidence(toolCall, update, false) ||
      hasUnexpectedCommandField(toolCall.data.rawInput, false)
      ? toolCall
      : asMcpToolCall(toolCall, named, "wrapper");
  }
  const direct = antigravityDirectMcpTool(update);
  if (direct !== undefined) {
    const allowsLowercaseCommand =
      direct.server === COMMANDS_MCP_SERVER_NAME && direct.tool === ASK_USER_TO_RUN_TOOL_NAME;
    return toolCall.data.item !== undefined ||
      hasRetainedCommandEvidence(toolCall, update, allowsLowercaseCommand) ||
      hasUnexpectedCommandField(toolCall.data.rawInput, allowsLowercaseCommand)
      ? toolCall
      : asMcpToolCall(toolCall, direct, "direct");
  }
  return normalizeAntigravitySwarmToolCall(toolCall, update);
}

/**
 * A tool call as the timeline should show it, given the update that just
 * arrived, as the agent sent it. A call the update positively shows to be
 * `call_mcp_tool` or a direct Threadlines MCP tool (`Run mcp_<server>_<tool>`)
 * is that MCP tool, with its server and tool, not a command; a later update
 * with no command or edit about it keeps it so, with the newest arguments.
 * Anything else stays, or goes back to, what the agent described. Validated
 * `_meta.antigravity.autoReview` metadata is preserved across every rebuild.
 */
export function normalizeAntigravityToolCall(
  toolCall: AcpToolCallState,
  update: AntigravityToolCallUpdate,
): AcpToolCallState {
  const autoReview =
    extractAntigravityAutoReview(update._meta) ??
    readAntigravityAutoReview(toolCall.data.autoReview);
  const normalized = normalizeAntigravityToolCallShape(toolCall, update);
  if (autoReview === undefined) return normalized;
  return {
    ...normalized,
    data: {
      ...normalized.data,
      autoReview,
    },
  };
}

// ── Native swarm tools (`swarm`, `post_message`, `read_board`, `swarm_wait`) ──

export type AntigravitySwarmToolName = "swarm" | "post_message" | "read_board" | "swarm_wait";

export interface AntigravitySwarmToolInfo {
  readonly tool: AntigravitySwarmToolName;
  readonly action?: string;
}

const RAW_SWARM_TITLES = new Map<string, AntigravitySwarmToolName>([
  ["Running swarm", "swarm"],
  ["Run swarm?", "swarm"],
  ["Run swarm", "swarm"],
  ["Running post_message", "post_message"],
  ["Run post_message?", "post_message"],
  ["Run post_message", "post_message"],
  ["Running read_board", "read_board"],
  ["Run read_board?", "read_board"],
  ["Run read_board", "read_board"],
  ["Running swarm_wait", "swarm_wait"],
  ["Run swarm_wait?", "swarm_wait"],
  ["Run swarm_wait", "swarm_wait"],
]);

const SWARM_TOOL_NAMES = new Set<AntigravitySwarmToolName>([
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
]);

function isSwarmToolName(value: unknown): value is AntigravitySwarmToolName {
  return typeof value === "string" && SWARM_TOOL_NAMES.has(value as AntigravitySwarmToolName);
}

function isMcpMeta(meta: unknown): boolean {
  return isRecord(meta) && meta.is_mcp_tool_call === true;
}

function allowedSwarmKind(
  tool: AntigravitySwarmToolName,
  kind: string | null | undefined,
): boolean {
  if (kind === undefined || kind === null || kind === "other") return true;
  if (tool === "read_board") return kind === "read";
  if (tool === "swarm_wait") return kind === "think";
  return false;
}

function readTaggedSwarmTool(toolCall: AcpToolCallState): AntigravitySwarmToolInfo | undefined {
  const tagged = toolCall.data.antigravitySwarm;
  if (!isRecord(tagged) || !isSwarmToolName(tagged.tool)) return undefined;
  const action =
    typeof tagged.action === "string" && tagged.action.trim().length > 0
      ? tagged.action.trim().toLowerCase()
      : undefined;
  return action !== undefined ? { tool: tagged.tool, action } : { tool: tagged.tool };
}

function swarmActionFromInput(rawInput: unknown): string | undefined {
  if (!isRecord(rawInput) || typeof rawInput.action !== "string") return undefined;
  const trimmed = rawInput.action.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Identifies a native Antigravity swarm tool call (`swarm`, `post_message`,
 * `read_board`, `swarm_wait`) from either a previously normalized tag or its
 * raw ACP title. Returns `undefined` for MCP calls or calls with edit,
 * terminal, or command evidence.
 */
export function identifyAntigravitySwarmToolCall(
  toolCall: AcpToolCallState,
  update?: AntigravityToolCallUpdate,
): AntigravitySwarmToolInfo | undefined {
  if (toolCall.data.antigravityIsMcp === true || isMcpMeta(update?._meta)) return undefined;
  if (
    mergedEditOrTerminalEvidence(toolCall) ||
    hasUnexpectedCommandField(toolCall.data.rawInput, false)
  ) {
    return undefined;
  }
  if (update !== undefined && commandOrEditEvidence(update)) return undefined;
  const tagged = readTaggedSwarmTool(toolCall);
  const titleCandidate =
    typeof update?.title === "string"
      ? RAW_SWARM_TITLES.get(update.title.trim())
      : typeof toolCall.title === "string"
        ? RAW_SWARM_TITLES.get(toolCall.title.trim())
        : undefined;
  const tool = tagged?.tool ?? titleCandidate;
  if (tool === undefined) return undefined;
  if (!allowedSwarmKind(tool, toolCall.kind)) return undefined;
  if (update !== undefined && !allowedSwarmKind(tool, update.kind)) return undefined;
  const action =
    swarmActionFromInput(toolCall.data.rawInput) ??
    swarmActionFromInput(update?.rawInput) ??
    tagged?.action;
  return action !== undefined ? { tool, action } : { tool };
}

function cleanHandle(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^@+/u, "") : "";
}

function cleanChannel(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/^#+/u, "") : "";
}

function formatSwarmToolPresentation(
  tool: AntigravitySwarmToolName,
  action: string | undefined,
  rawInput: unknown,
): { readonly kind: NonNullable<AcpToolCallState["kind"]>; readonly title: string } {
  const input = isRecord(rawInput) ? rawInput : undefined;
  switch (tool) {
    case "swarm": {
      const name = cleanHandle(input?.name);
      switch (action) {
        case "add": {
          const tasks = Array.isArray(input?.tasks) ? input.tasks.length : 0;
          const n =
            typeof input?.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
          const count = Math.max(tasks, n);
          if (count > 1 && name.length > 0) {
            return { kind: "other", title: `Add ${count} swarm workers (@${name}-1..${count})` };
          }
          if (count > 1) return { kind: "other", title: `Add ${count} swarm workers` };
          return {
            kind: "other",
            title: name.length > 0 ? `Add swarm worker @${name}` : "Add swarm worker",
          };
        }
        case "kill":
          return {
            kind: "other",
            title: name.length > 0 ? `Stop swarm worker @${name}` : "Stop swarm worker",
          };
        case "status":
          return { kind: "other", title: "Check swarm status" };
        case "models":
          return { kind: "other", title: "List swarm models" };
        case "model": {
          const model = typeof input?.model === "string" ? input.model.trim() : "";
          if (name.toLowerCase() === "all") {
            return {
              kind: "other",
              title:
                model.length > 0
                  ? `Switch all swarm workers to ${model}`
                  : "Switch swarm model for all workers",
            };
          }
          if (name.length > 0 && model.length > 0) {
            return { kind: "other", title: `Switch @${name} model to ${model}` };
          }
          if (name.length > 0) return { kind: "other", title: `Switch swarm model for @${name}` };
          if (model.length > 0) return { kind: "other", title: `Switch swarm model to ${model}` };
          return { kind: "other", title: "Switch swarm model" };
        }
        case "title": {
          const title = typeof input?.title === "string" ? input.title.trim() : "";
          return {
            kind: "other",
            title: title.length > 0 ? `Set swarm title "${title}"` : "Set swarm title",
          };
        }
        case "channel": {
          const op = typeof input?.op === "string" ? input.op.trim() : "";
          const channel = cleanChannel(input?.channel);
          if (op.length > 0 && channel.length > 0) {
            return { kind: "other", title: `Swarm channel ${op} #${channel}` };
          }
          return {
            kind: "other",
            title: op.length > 0 ? `Swarm channel ${op}` : "Manage swarm channels",
          };
        }
        case "join": {
          const swarm = typeof input?.swarm === "string" ? input.swarm.trim() : "";
          return {
            kind: "other",
            title: swarm.length > 0 ? `Join swarm ${swarm}` : "Join swarm",
          };
        }
        default:
          return { kind: "other", title: "Run swarm" };
      }
    }
    case "post_message": {
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" ? `Post to #${channel}` : "Post to swarm board",
      };
    }
    case "read_board": {
      if (input?.status === true) return { kind: "other", title: "Read swarm status" };
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" && channel !== "*"
            ? `Read #${channel}`
            : "Read swarm board",
      };
    }
    case "swarm_wait":
      return { kind: "think", title: "Wait for swarm board" };
  }
}

function withoutSwarmTool(
  toolCall: AcpToolCallState,
  update: AntigravityToolCallUpdate,
  markMcp: boolean,
): AcpToolCallState {
  const { antigravitySwarm: _swarm, ...data } = toolCall.data;
  const nextData = markMcp ? { ...data, antigravityIsMcp: true } : data;
  const kind = update.kind ?? toolCall.kind;
  const rebuilt = makeToolCallState({
    toolCallId: toolCall.toolCallId,
    title: update.title,
    ...(kind ? { kind: kind as EffectAcpSchema.ToolKind } : {}),
    ...(toolCall.status !== undefined
      ? { status: toolCall.status === "inProgress" ? "in_progress" : toolCall.status }
      : {}),
    rawInput: nextData.rawInput,
    rawOutput: nextData.rawOutput,
    content: nextData.content as ReadonlyArray<EffectAcpSchema.ToolCallContent> | undefined,
    locations: nextData.locations as ReadonlyArray<EffectAcpSchema.ToolCallLocation> | undefined,
  });
  return rebuilt
    ? { ...rebuilt, data: { ...rebuilt.data, ...(markMcp ? { antigravityIsMcp: true } : {}) } }
    : { ...toolCall, data: nextData };
}

function normalizeAntigravitySwarmToolCall(
  toolCall: AcpToolCallState,
  update: AntigravityToolCallUpdate,
): AcpToolCallState {
  const mcp = isMcpMeta(update._meta);
  const tagged = readTaggedSwarmTool(toolCall);
  if (mcp) {
    return tagged !== undefined
      ? withoutSwarmTool(toolCall, update, true)
      : { ...toolCall, data: { ...toolCall.data, antigravityIsMcp: true } };
  }
  const updateTitle = typeof update.title === "string" ? update.title.trim() : undefined;
  const updateRawTool = updateTitle !== undefined ? RAW_SWARM_TITLES.get(updateTitle) : undefined;
  const conflictingTaggedTitle =
    tagged !== undefined &&
    updateTitle !== undefined &&
    updateTitle.length > 0 &&
    updateRawTool !== tagged.tool;
  if (tagged !== undefined && conflictingTaggedTitle) {
    return withoutSwarmTool(toolCall, update, false);
  }
  const identified = identifyAntigravitySwarmToolCall(toolCall, update);
  if (identified === undefined) {
    return tagged !== undefined ? withoutSwarmTool(toolCall, update, false) : toolCall;
  }
  // Only rewrite calls that either came in under a raw `Run <tool>` title or were
  // already tagged as a native swarm tool.
  if (tagged === undefined && updateRawTool === undefined) {
    const currentRaw =
      typeof toolCall.title === "string" ? RAW_SWARM_TITLES.get(toolCall.title.trim()) : undefined;
    if (currentRaw === undefined) return toolCall;
  }
  const presentation = formatSwarmToolPresentation(
    identified.tool,
    identified.action,
    toolCall.data.rawInput,
  );
  const title = boundAntigravityText(presentation.title);
  return {
    ...toolCall,
    kind: presentation.kind,
    title,
    detail: title,
    data: {
      ...toolCall.data,
      kind: presentation.kind,
      antigravitySwarm: identified,
    },
  };
}
