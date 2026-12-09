/**
 * Compact per-endpoint on-demand tool dispatch (`tool_help` + `tool_call`).
 *
 * Some providers (notably Antigravity CLI over ACP) mark every dynamically
 * attached MCP server tool eager and enforce a shared 20,000-token budget across
 * eager tools, skills, workflows, and custom agents. For those sessions, an
 * endpoint can keep its up-front tools (`isLoadedUpFront`) registered directly
 * while collapsing its `loadedOnDemand` tools behind two tiny pre-approved
 * dispatchers on the same endpoint:
 * - `tool_help`: lists live permitted on-demand tools or returns one tool's
 *   exact description and JSON Schema from the server registry.
 * - `tool_call`: validates the caller's live permissions and forwards execution
 *   through `McpServer.callTool` so all existing toolkit guards, schema
 *   validation, secret scrubbing, and rich MCP results (including image blocks)
 *   run identically to a direct call.
 *
 * Non-compact callers never see `tool_help` or `tool_call` in `tools/list` and
 * are refused if they attempt to call them directly.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool } from "effect/ai";
import { HttpBody, HttpServerResponse } from "effect/http";

import type { McpInvocationScope } from "./McpSessionRegistry.ts";
import { loadedUpFront, toolMeta } from "./toolLoading.ts";

export const DEFERRED_TOOL_HELP_NAME = "tool_help";
export const DEFERRED_TOOL_CALL_NAME = "tool_call";
export const DEFERRED_DISPATCH_TOOL_NAMES = [
  DEFERRED_TOOL_HELP_NAME,
  DEFERRED_TOOL_CALL_NAME,
] as const;

const DEFERRED_DISPATCH_NAME_SET: ReadonlySet<string> = new Set(DEFERRED_DISPATCH_TOOL_NAMES);

export const DeferredToolHelpParameters = Schema.Struct({
  tool: Schema.optionalKey(
    Schema.String.annotate({
      description: "Tool name to inspect; omit to list available on-demand tools.",
    }),
  ),
});

export const DeferredToolCallParameters = Schema.Struct({
  tool: Schema.String.annotate({
    description: "Name of an on-demand tool listed by tool_help.",
  }),
  arguments: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Unknown).annotate({
      description: "Arguments object matching the tool's schema from tool_help.",
    }),
  ),
});

export const DeferredToolHelpTool = loadedUpFront(
  Tool.make(DEFERRED_TOOL_HELP_NAME, {
    description: "List or inspect on-demand tools on this server.",
    parameters: DeferredToolHelpParameters,
    success: Schema.Struct({}),
  })
    .annotate(Tool.Title, "Inspect on-demand tools")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

export const DeferredToolCallTool = loadedUpFront(
  Tool.make(DEFERRED_TOOL_CALL_NAME, {
    description: "Call an on-demand tool listed by tool_help. Pass { tool, arguments }.",
    parameters: DeferredToolCallParameters,
    success: Schema.Struct({}),
  })
    .annotate(Tool.Title, "Call an on-demand tool")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

/** Dynamic `tool_help` description naming the session's live on-demand tools. */
export function deferredToolHelpDescription(deferredNames: ReadonlyArray<string>): string {
  return deferredNames.length === 0
    ? "List or inspect on-demand tools on this server."
    : `List or inspect on-demand tools (${deferredNames.join(", ")}). Call with tool name before tool_call.`;
}

/** Dynamic `tool_call` description stating how many on-demand tools are available. */
export function deferredToolCallDescription(deferredNames: ReadonlyArray<string>): string {
  return deferredNames.length === 0
    ? "Call an on-demand tool listed by tool_help. Pass { tool, arguments }."
    : `Call an on-demand tool from tool_help (${deferredNames.length} available). Pass { tool, arguments }.`;
}

/** Measures the exact serialized wire bytes of `tool_help` + `tool_call` for `deferredNames`. */
export function measureDeferredDispatchPairBytes(deferredNames: ReadonlyArray<string>): number {
  if (deferredNames.length === 0) return 0;
  const helpBytes = Buffer.byteLength(
    JSON.stringify({
      name: DEFERRED_TOOL_HELP_NAME,
      description: deferredToolHelpDescription(deferredNames),
      inputSchema: Tool.getJsonSchema(DeferredToolHelpTool),
    }),
    "utf8",
  );
  const callBytes = Buffer.byteLength(
    JSON.stringify({
      name: DEFERRED_TOOL_CALL_NAME,
      description: deferredToolCallDescription(deferredNames),
      inputSchema: Tool.getJsonSchema(DeferredToolCallTool),
    }),
    "utf8",
  );
  return helpBytes + callBytes;
}

const describeDispatchTool = (tool: typeof DeferredToolHelpTool | typeof DeferredToolCallTool) =>
  new McpSchema.Tool({
    name: tool.name,
    description: Tool.getDescription(tool),
    inputSchema: Tool.getJsonSchema(tool),
    annotations: {
      ...Context.getOption(tool.annotations, Tool.Title).pipe(
        Option.map((title) => ({ title })),
        Option.getOrUndefined,
      ),
      readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
      destructiveHint: Context.get(tool.annotations, Tool.Destructive),
      idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
      openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
    },
    // A toolkit passes `_meta` on by itself; here it is by hand (toolLoading.ts).
    _meta: toolMeta(tool),
  });

const textResult = (text: string, isError: boolean, structured?: Record<string, unknown>) =>
  new McpSchema.CallToolResult({
    isError,
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    content: [{ type: "text", text }],
  });

const decodeHelp = Schema.decodeUnknownEffect(DeferredToolHelpParameters);
const decodeCall = Schema.decodeUnknownEffect(DeferredToolCallParameters);

export interface DeferredToolPartition {
  readonly upFront: ReadonlySet<string>;
  readonly deferred: ReadonlySet<string>;
}

/**
 * Registers `tool_help` and `tool_call` on the active `McpServer`, enforcing
 * per-request `scope.compactDeferredTools` and live tool availability.
 */
export const registerDeferredToolDispatch = (options: {
  readonly readScope: (fiber: { readonly context: Context.Context<never> }) => McpInvocationScope;
  readonly resolveSessionTools: (scope: McpInvocationScope) => Effect.Effect<DeferredToolPartition>;
}) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;

    yield* server.addTool({
      tool: describeDispatchTool(DeferredToolHelpTool),
      annotations: DeferredToolHelpTool.annotations,
      handle: (payload) =>
        Effect.withFiber((fiber) =>
          Effect.gen(function* () {
            const scope = options.readScope(fiber);
            if (!scope.compactDeferredTools) {
              return textResult("On-demand tool dispatch is not enabled for this session.", true);
            }
            const input = yield* decodeHelp(payload ?? {}).pipe(
              Effect.map((value) => ({ ok: true as const, value })),
              Effect.catch((error) =>
                Effect.succeed({
                  ok: false as const,
                  message: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
            if (!input.ok) {
              return textResult(`Invalid arguments for tool_help: ${input.message}`, true);
            }
            const { upFront, deferred } = yield* options.resolveSessionTools(scope);
            const registeredDeferred = server.tools.filter(
              ({ tool }) => !DEFERRED_DISPATCH_NAME_SET.has(tool.name) && deferred.has(tool.name),
            );
            const requested = input.value.tool?.trim();
            if (!requested) {
              if (registeredDeferred.length === 0) {
                return textResult("No on-demand tools are available in this session.", false, {
                  tools: [],
                });
              }
              const summary = registeredDeferred.map(({ tool }) => ({
                name: tool.name,
                description: tool.description ?? "",
              }));
              const lines = [
                "On-demand tools on this server (call tool_help({ tool }) for parameters, then tool_call({ tool, arguments })):",
                ...summary.map((item) => `- ${item.name}: ${item.description}`),
              ];
              return textResult(lines.join("\n"), false, { tools: summary });
            }
            if (DEFERRED_DISPATCH_NAME_SET.has(requested)) {
              return textResult(
                `Tool "${requested}" is a dispatcher; pass the name of an on-demand tool instead.`,
                true,
              );
            }
            if (!deferred.has(requested)) {
              if (upFront.has(requested)) {
                return textResult(
                  `Tool "${requested}" is already registered directly; call it directly instead of through tool_call.`,
                  true,
                );
              }
              return textResult(`Tool "${requested}" is not available in this session.`, true);
            }
            const entry = registeredDeferred.find(({ tool }) => tool.name === requested);
            if (!entry) {
              return textResult(`Tool "${requested}" is not available in this session.`, true);
            }
            const { tool } = entry;
            const detail = {
              name: tool.name,
              description: tool.description ?? "",
              inputSchema: tool.inputSchema,
              ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
            };
            const text = [
              `Tool: ${tool.name}`,
              ...(tool.description ? [`Description: ${tool.description}`] : []),
              "Input schema:",
              JSON.stringify(tool.inputSchema),
              `Call via tool_call({ tool: ${JSON.stringify(tool.name)}, arguments: { ... } }).`,
            ].join("\n");
            return textResult(text, false, detail);
          }),
        ),
    });

    yield* server.addTool({
      tool: describeDispatchTool(DeferredToolCallTool),
      annotations: DeferredToolCallTool.annotations,
      handle: (payload) =>
        Effect.withFiber((fiber) =>
          Effect.gen(function* () {
            const scope = options.readScope(fiber);
            if (!scope.compactDeferredTools) {
              return textResult("On-demand tool dispatch is not enabled for this session.", true);
            }
            const input = yield* decodeCall(payload ?? {}).pipe(
              Effect.map((value) => ({ ok: true as const, value })),
              Effect.catch((error) =>
                Effect.succeed({
                  ok: false as const,
                  message: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
            if (!input.ok) {
              return textResult(
                `Invalid arguments for tool_call: ${input.message}. Pass { tool, arguments }.`,
                true,
              );
            }
            const requested = input.value.tool.trim();
            if (!requested || DEFERRED_DISPATCH_NAME_SET.has(requested)) {
              return textResult(`Tool "${requested}" cannot be invoked through tool_call.`, true);
            }
            const { upFront, deferred } = yield* options.resolveSessionTools(scope);
            if (!deferred.has(requested)) {
              if (upFront.has(requested)) {
                return textResult(
                  `Tool "${requested}" is already registered directly; call it directly instead of through tool_call.`,
                  true,
                );
              }
              return textResult(`Tool "${requested}" is not available in this session.`, true);
            }
            const client = Context.getOption(
              fiber.context as Context.Context<McpSchema.McpServerClient>,
              McpSchema.McpServerClient,
            );
            if (Option.isNone(client)) {
              return textResult("Missing MCP client context for on-demand tool dispatch.", true);
            }
            return yield* server
              .callTool({
                name: requested,
                arguments: input.value.arguments ?? {},
              })
              .pipe(
                Effect.provideService(McpSchema.McpServerClient, client.value),
                Effect.catch((error) => {
                  const message = error instanceof Error ? error.message : String(error);
                  if ("_tag" in error && error._tag === "InvalidParams") {
                    return Effect.succeed(
                      textResult(
                        `Invalid arguments for ${requested}: ${message}. Call tool_help({ tool: ${JSON.stringify(requested)} }) to inspect its schema.`,
                        true,
                      ),
                    );
                  }
                  return Effect.succeed(textResult(`Tool ${requested} failed: ${message}`, true));
                }),
              );
          }),
        ),
    });
  });

const jsonDecoder = new TextDecoder();
const jsonEncoder = new TextEncoder();

/** Checks whether a normalized MCP JSON-RPC response contains `initialize` or `tools/list`. */
export function inspectMcpJsonRpcResponse(response: HttpServerResponse.HttpServerResponse): {
  readonly hasInitialize: boolean;
  readonly hasToolList: boolean;
} {
  const body = response.body;
  if (body._tag !== "Uint8Array" || !body.contentType.includes("json")) {
    return { hasInitialize: false, hasToolList: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonDecoder.decode(body.body));
  } catch {
    return { hasInitialize: false, hasToolList: false };
  }
  let hasInitialize = false;
  let hasToolList = false;
  const check = (message: unknown): void => {
    if (typeof message !== "object" || message === null || !("result" in message)) return;
    const result = message.result;
    if (typeof result !== "object" || result === null) return;
    if ("protocolVersion" in result && "serverInfo" in result) hasInitialize = true;
    if ("tools" in result && Array.isArray(result.tools)) hasToolList = true;
  };
  if (Array.isArray(parsed)) {
    for (const message of parsed) check(message);
  } else {
    check(parsed);
  }
  return { hasInitialize, hasToolList };
}

/**
 * Rewrites `tools/list` (and optionally `initialize` instructions) for a
 * session. Non-compact callers see `upFront U deferred` directly with
 * `tool_help` and `tool_call` stripped. Compact callers see `upFront` directly
 * plus `tool_help` and `tool_call` (naming the live deferred tools) whenever
 * `deferred` is non-empty.
 */
export function rewriteCompactMcpResponse(
  response: HttpServerResponse.HttpServerResponse,
  options: {
    readonly upFront: ReadonlySet<string>;
    readonly deferred: ReadonlySet<string>;
    readonly compactDeferredTools: boolean;
    readonly instructions?: string | undefined;
  },
): HttpServerResponse.HttpServerResponse {
  const body = response.body;
  if (body._tag !== "Uint8Array" || !body.contentType.includes("json")) return response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonDecoder.decode(body.body));
  } catch {
    return response;
  }
  let changed = false;
  const rewrite = (message: unknown): unknown => {
    if (typeof message !== "object" || message === null || !("result" in message)) return message;
    const result = message.result;
    if (typeof result !== "object" || result === null) return message;

    let nextResult: Record<string, unknown> | null = null;

    if (
      options.instructions !== undefined &&
      "protocolVersion" in result &&
      "serverInfo" in result
    ) {
      changed = true;
      nextResult = { ...(result as Record<string, unknown>), instructions: options.instructions };
    }

    if ("tools" in result && Array.isArray(result.tools)) {
      const allTools = result.tools as ReadonlyArray<unknown>;
      if (!options.compactDeferredTools) {
        const filtered = allTools.filter((entry) => {
          if (typeof entry !== "object" || entry === null || !("name" in entry)) return false;
          const name = (entry as { readonly name: unknown }).name;
          return (
            typeof name === "string" &&
            !DEFERRED_DISPATCH_NAME_SET.has(name) &&
            (options.upFront.has(name) || options.deferred.has(name))
          );
        });
        if (filtered.length !== allTools.length) {
          changed = true;
          nextResult = { ...(nextResult ?? (result as Record<string, unknown>)), tools: filtered };
        }
      } else {
        const deferredNames: Array<string> = [];
        for (const entry of allTools) {
          if (typeof entry !== "object" || entry === null || !("name" in entry)) continue;
          const name = (entry as { readonly name: unknown }).name;
          if (
            typeof name === "string" &&
            !DEFERRED_DISPATCH_NAME_SET.has(name) &&
            options.deferred.has(name)
          ) {
            deferredNames.push(name);
          }
        }
        const includeDispatch = deferredNames.length > 0;
        const filtered: Array<unknown> = [];
        for (const entry of allTools) {
          if (typeof entry !== "object" || entry === null || !("name" in entry)) continue;
          const name = (entry as { readonly name: unknown }).name;
          if (typeof name !== "string") continue;
          if (options.upFront.has(name) && !DEFERRED_DISPATCH_NAME_SET.has(name)) {
            filtered.push(entry);
          } else if (includeDispatch && name === DEFERRED_TOOL_HELP_NAME) {
            filtered.push({
              ...(entry as Record<string, unknown>),
              description: deferredToolHelpDescription(deferredNames),
            });
          } else if (includeDispatch && name === DEFERRED_TOOL_CALL_NAME) {
            filtered.push({
              ...(entry as Record<string, unknown>),
              description: deferredToolCallDescription(deferredNames),
            });
          }
        }
        changed = true;
        nextResult = { ...(nextResult ?? (result as Record<string, unknown>)), tools: filtered };
      }
    }

    return nextResult !== null ? { ...message, result: nextResult } : message;
  };
  const updated = Array.isArray(parsed) ? parsed.map(rewrite) : rewrite(parsed);
  if (!changed) return response;
  return HttpServerResponse.setBody(
    response,
    HttpBody.uint8Array(jsonEncoder.encode(JSON.stringify(updated)), body.contentType),
  );
}
