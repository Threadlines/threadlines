/**
 * Maps `@cursor/sdk` `ToolCall` payloads into Threadlines tool item metadata
 * (`itemType`, `title`, `detail`, `data`), plan updates (`updateTodos`), and
 * proposed plans (`createPlan`).
 *
 * @module provider/cursorSdk/CursorSdkToolItems
 */
import type { CanonicalItemType } from "@threadlines/contracts";

const DETAIL_MAX_CHARS = 400;
const OUTPUT_MAX_CHARS = 20_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stringField(record: unknown, key: string): string | undefined {
  if (!isRecord(record)) return undefined;
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function numberField(record: unknown, key: string): number | undefined {
  if (!isRecord(record)) return undefined;
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const truncate = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

function relativeToDirectory(directory: string, file: string): string {
  const root = directory.replace(/[\\/]+$/u, "");
  return file.startsWith(`${root}/`) || file.startsWith(`${root}\\`)
    ? file.slice(root.length + 1)
    : file;
}

export interface CursorSdkToolIdentity {
  readonly sdkType: string;
  readonly itemType: CanonicalItemType;
  readonly title: string;
  readonly detail?: string;
  readonly mcp?: { readonly server: string; readonly tool: string };
}

export function identifyCursorSdkToolCall(toolCall: unknown): CursorSdkToolIdentity {
  const type = stringField(toolCall, "type") ?? "unknown";
  const args = isRecord(toolCall) ? toolCall.args : undefined;

  switch (type) {
    case "shell": {
      const command = stringField(args, "command");
      return {
        sdkType: type,
        itemType: "command_execution",
        title: "Command",
        ...(command ? { detail: truncate(command, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "edit":
    case "write":
    case "delete": {
      const targetPath = stringField(args, "path");
      return {
        sdkType: type,
        itemType: "file_change",
        title: type === "delete" ? "Delete file" : "File change",
        ...(targetPath ? { detail: truncate(targetPath, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "read": {
      const targetPath = stringField(args, "path");
      return {
        sdkType: type,
        itemType: "dynamic_tool_call",
        title: "Read file",
        ...(targetPath ? { detail: truncate(targetPath, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "grep": {
      const pattern = stringField(args, "pattern");
      const where = stringField(args, "path");
      const detail = pattern && where ? `${pattern} in ${where}` : (pattern ?? where);
      return {
        sdkType: type,
        itemType: "dynamic_tool_call",
        title: "Search",
        ...(detail ? { detail: truncate(detail, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "glob": {
      const pattern = stringField(args, "globPattern");
      const where = stringField(args, "targetDirectory");
      const detail = pattern && where ? `${pattern} in ${where}` : (pattern ?? where);
      return {
        sdkType: type,
        itemType: "dynamic_tool_call",
        title: "Find files",
        ...(detail ? { detail: truncate(detail, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "ls": {
      const targetPath = stringField(args, "path") ?? ".";
      return {
        sdkType: type,
        itemType: "dynamic_tool_call",
        title: "List files",
        detail: truncate(targetPath, DETAIL_MAX_CHARS),
      };
    }
    case "semSearch": {
      const query = stringField(args, "query");
      return {
        sdkType: type,
        itemType: "dynamic_tool_call",
        title: "Semantic search",
        ...(query ? { detail: truncate(query, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "readLints": {
      const paths = isRecord(args) && Array.isArray(args.paths) ? args.paths : [];
      const first = typeof paths[0] === "string" ? paths[0] : undefined;
      return {
        sdkType: type,
        itemType: "dynamic_tool_call",
        title: "Read lints",
        ...(first ? { detail: truncate(first, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "mcp": {
      const server = stringField(args, "providerIdentifier") ?? "mcp";
      const tool = stringField(args, "toolName") ?? "tool";
      const callArgs = isRecord(args) && isRecord(args.args) ? args.args : undefined;
      const json = callArgs ? JSON.stringify(callArgs) : undefined;
      const base = `${server} · ${tool}`;
      const detail = json && json !== "{}" ? `${base}: ${json}` : base;
      return {
        sdkType: type,
        itemType: "mcp_tool_call",
        title: "MCP tool call",
        detail: truncate(detail, DETAIL_MAX_CHARS),
        mcp: { server, tool },
      };
    }
    case "task": {
      const description = stringField(args, "description") ?? stringField(args, "prompt");
      return {
        sdkType: type,
        itemType: "collab_agent_tool_call",
        title: "Subagent",
        ...(description ? { detail: truncate(description, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "generateImage": {
      const description = stringField(args, "description") ?? stringField(args, "filePath");
      return {
        sdkType: type,
        itemType: "image_view",
        title: "Generate image",
        ...(description ? { detail: truncate(description, DETAIL_MAX_CHARS) } : {}),
      };
    }
    case "createPlan":
      return {
        sdkType: type,
        itemType: "plan",
        title: "Plan",
      };
    case "updateTodos":
      return {
        sdkType: type,
        itemType: "plan",
        title: "Update plan",
      };
    default: {
      const detail = isRecord(args) ? JSON.stringify(args) : undefined;
      return {
        sdkType: type,
        itemType: "dynamic_tool_call",
        title: type,
        ...(detail && detail !== "{}" ? { detail: truncate(detail, DETAIL_MAX_CHARS) } : {}),
      };
    }
  }
}

export function isCursorSdkToolCallError(toolCall: unknown): boolean {
  if (!isRecord(toolCall)) return false;
  const result = toolCall.result;
  if (!isRecord(result)) return false;
  if (result.status === "error") return true;
  if (result.status === "success" && isRecord(result.value)) {
    if (result.value.isError === true) return true;
    const exitCode = numberField(result.value, "exitCode");
    if (exitCode !== undefined && exitCode !== 0) return true;
  }
  return false;
}

export function buildCursorSdkToolData(input: {
  readonly identity: CursorSdkToolIdentity;
  readonly toolCall: unknown;
  readonly directory: string;
  readonly streamedOutput?: string;
}): Record<string, unknown> {
  const args = isRecord(input.toolCall) ? input.toolCall.args : undefined;
  const result =
    isRecord(input.toolCall) && isRecord(input.toolCall.result) ? input.toolCall.result : undefined;
  const value = result?.status === "success" && isRecord(result.value) ? result.value : undefined;
  const errorMessage =
    result?.status === "error"
      ? (stringField(result.error, "message") ??
        (typeof result.error === "string" ? result.error : undefined))
      : undefined;

  switch (input.identity.sdkType) {
    case "shell": {
      const command = stringField(args, "command");
      const stdout = typeof value?.stdout === "string" ? value.stdout : "";
      const stderr = typeof value?.stderr === "string" ? value.stderr : "";
      const combined =
        stdout || stderr
          ? [stdout, stderr].filter(Boolean).join(stdout && stderr ? "\n" : "")
          : (input.streamedOutput ?? "");
      const exitCode = numberField(value, "exitCode");
      return {
        ...(command ? { command } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(combined ? { output: truncate(combined, OUTPUT_MAX_CHARS) } : {}),
        ...(errorMessage ? { error: errorMessage } : {}),
      };
    }
    case "edit":
    case "write":
    case "delete": {
      const rawPath = stringField(args, "path") ?? stringField(value, "path");
      const relPath = rawPath ? relativeToDirectory(input.directory, rawPath) : undefined;
      const diff = stringField(value, "diffString");
      const additions =
        numberField(value, "linesAdded") ??
        numberField(value, "linesCreated") ??
        (input.identity.sdkType === "write" &&
        typeof (args as Record<string, unknown> | undefined)?.fileText === "string"
          ? ((args as Record<string, unknown>).fileText as string).split("\n").length
          : undefined);
      const deletions = numberField(value, "linesRemoved");
      const kind =
        input.identity.sdkType === "delete"
          ? "delete"
          : input.identity.sdkType === "write"
            ? "add"
            : "update";
      return {
        ...(relPath
          ? {
              changes: [
                {
                  path: relPath,
                  kind,
                  ...(diff ? { diff: truncate(diff, OUTPUT_MAX_CHARS) } : {}),
                  ...(additions !== undefined ? { additions } : {}),
                  ...(deletions !== undefined ? { deletions } : {}),
                },
              ],
            }
          : {}),
        ...(errorMessage ? { error: errorMessage } : {}),
      };
    }
    case "mcp": {
      const content = Array.isArray(value?.content) ? value.content : [];
      const textParts = content
        .map((item) =>
          isRecord(item) && isRecord(item.text) && typeof item.text.text === "string"
            ? item.text.text
            : undefined,
        )
        .filter((part): part is string => part !== undefined);
      const output = textParts.join("\n");
      return {
        ...(input.identity.mcp
          ? { server: input.identity.mcp.server, tool: input.identity.mcp.tool }
          : {}),
        ...(isRecord(args) && isRecord(args.args) ? { arguments: args.args } : {}),
        ...(output ? { result: truncate(output, OUTPUT_MAX_CHARS) } : {}),
        ...(errorMessage ? { error: errorMessage } : {}),
      };
    }
    case "task": {
      const description = stringField(args, "description");
      const subagentType =
        isRecord(args) && isRecord(args.subagentType)
          ? (stringField(args.subagentType, "name") ?? stringField(args.subagentType, "kind"))
          : undefined;
      const model = stringField(args, "model");
      const agentId = stringField(value, "agentId");
      return {
        ...(description ? { description } : {}),
        ...(subagentType ? { subagentType } : {}),
        ...(model ? { model } : {}),
        ...(agentId ? { agentId } : {}),
        ...(errorMessage ? { error: errorMessage } : {}),
      };
    }
    default:
      return {
        ...(args !== undefined ? { input: args } : {}),
        ...(errorMessage ? { error: errorMessage } : {}),
      };
  }
}

/** Extract Threadlines plan steps from a `@cursor/sdk` `updateTodos` tool call. */
export function extractCursorSdkTodos(toolCall: unknown):
  | ReadonlyArray<{
      readonly step: string;
      readonly status: "pending" | "inProgress" | "completed";
    }>
  | undefined {
  if (stringField(toolCall, "type") !== "updateTodos") return undefined;
  const args = isRecord(toolCall) ? toolCall.args : undefined;
  const result = isRecord(toolCall) && isRecord(toolCall.result) ? toolCall.result : undefined;
  const rawTodos =
    (result?.status === "success" && isRecord(result.value) && Array.isArray(result.value.todos)
      ? result.value.todos
      : undefined) ?? (isRecord(args) && Array.isArray(args.todos) ? args.todos : undefined);
  if (!rawTodos) return undefined;

  const steps: Array<{
    readonly step: string;
    readonly status: "pending" | "inProgress" | "completed";
  }> = [];
  for (const item of rawTodos) {
    if (!isRecord(item)) continue;
    const content = stringField(item, "content");
    if (!content) continue;
    const rawStatus = stringField(item, "status");
    const status =
      rawStatus === "completed"
        ? "completed"
        : rawStatus === "inProgress" || rawStatus === "in_progress"
          ? "inProgress"
          : "pending";
    steps.push({ step: content, status });
  }
  return steps;
}

/** Extract proposed plan markdown from a `@cursor/sdk` `createPlan` tool call. */
export function extractCursorSdkPlanMarkdown(toolCall: unknown): string | undefined {
  if (stringField(toolCall, "type") !== "createPlan") return undefined;
  const args = isRecord(toolCall) ? toolCall.args : undefined;
  return stringField(args, "plan");
}
