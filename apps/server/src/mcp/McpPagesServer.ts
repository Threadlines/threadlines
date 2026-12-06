/**
 * The page tools' endpoint, `threadlines_pages` at `/mcp/pages`
 * (docs/agent-pages.md).
 *
 * Its own MCP server rather than more tools on `/mcp`: Codex approves tool
 * calls per server, and these two may run without asking while the browser
 * tools may not. Built as a fresh, isolated layer for the same reason as
 * McpRoomServer: two `McpServer.layerHttp` layers from one memo map share one
 * registry, and each endpoint would list the other's tools.
 *
 * The same bearer credentials as `/mcp` (McpSessionRegistry); a credential
 * reaches this endpoint only if it carries the `pages` grant. The theme
 * tools (`preview_theme`, `show_theme`, `find_vscode_theme`,
 * docs/design/custom-themes.md) live
 * here too, under the same grant. Every tool is registered by hand: the
 * previews answer with MCP image blocks, which a toolkit cannot produce, and
 * the show tools keep the same shape beside them.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { McpProtocol, McpSchema, McpServer, Tool } from "effect/ai";
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";

import { AgentPages } from "../pages/AgentPages.ts";
import {
  MCP_PAGES_ROUTE_PATH,
  normalizeMcpHttpResponse,
  readBearerToken,
  unauthorizedMcpResponse,
} from "./McpHttpServer.ts";
import {
  inspectMcpJsonRpcResponse,
  registerDeferredToolDispatch,
  rewriteCompactMcpResponse,
} from "./deferredToolDispatch.ts";
import { type McpInvocationScope, mcpSessionRegistry } from "./McpSessionRegistry.ts";
import { isLoadedUpFront, toolMeta } from "./toolLoading.ts";
import {
  PreviewPageParameters,
  PreviewPageTool,
  ShowPageParameters,
  ShowPageTool,
} from "./pageTools.ts";
import {
  FindVsCodeThemeParameters,
  FindVsCodeThemeTool,
  PreviewThemeParameters,
  PreviewThemeTool,
  ShowThemeParameters,
  ShowThemeTool,
} from "./themeTools.ts";

/** Which runtime a page tool call came from: the full credential scope. */
export class McpPagesInvocation extends Context.Service<McpPagesInvocation, McpInvocationScope>()(
  "@threadlines/server/mcp/McpPagesInvocation",
) {}

const ALL_PAGE_TOOLS = [
  ShowPageTool,
  PreviewPageTool,
  ShowThemeTool,
  PreviewThemeTool,
  FindVsCodeThemeTool,
] as const;

const UP_FRONT_PAGE_TOOLS: ReadonlySet<string> = new Set(
  ALL_PAGE_TOOLS.filter((tool) => isLoadedUpFront(tool)).map((tool) => tool.name),
);

const DEFERRED_PAGE_TOOLS: ReadonlySet<string> = new Set(
  ALL_PAGE_TOOLS.filter((tool) => !isLoadedUpFront(tool)).map((tool) => tool.name),
);

const PAGES_COMPACT_MCP_SERVER_INSTRUCTIONS =
  "Show inline HTML or Markdown pages (show_page, preview_page). Custom theme tools (preview_theme, show_theme, find_vscode_theme) are available on demand via tool_help and tool_call.";

const authenticate = Effect.succeed(
  Effect.fn("McpPagesServer.authenticate")(function* (
    handler: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Types.unhandled,
      McpPagesInvocation
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const scope = yield* mcpSessionRegistry.resolve(readBearerToken(request));
    if (scope === null || !scope.pages) {
      return unauthorizedMcpResponse;
    }
    const response = normalizeMcpHttpResponse(
      yield* handler.pipe(Effect.provideService(McpPagesInvocation, scope)),
    );
    const { hasInitialize, hasToolList } = inspectMcpJsonRpcResponse(response);
    if (!hasInitialize && !hasToolList) {
      return response;
    }
    const compactDeferredTools = scope.compactDeferredTools === true;
    return rewriteCompactMcpResponse(response, {
      upFront: UP_FRONT_PAGE_TOOLS,
      deferred: DEFERRED_PAGE_TOOLS,
      compactDeferredTools,
      ...(compactDeferredTools ? { instructions: PAGES_COMPACT_MCP_SERVER_INSTRUCTIONS } : {}),
    });
  }),
);

const AuthenticationLive = HttpRouter.middleware<{
  provides: McpPagesInvocation;
}>()(authenticate).layer;

const describe = (
  tool:
    | typeof ShowPageTool
    | typeof PreviewPageTool
    | typeof ShowThemeTool
    | typeof PreviewThemeTool
    | typeof FindVsCodeThemeTool,
) =>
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

const invalidInput = (error: unknown) =>
  textResult(
    `The arguments do not fit the tool's schema: ${error instanceof Error ? error.message : String(error)}`,
    true,
  );

const registerPageTools = Effect.fn("McpPagesServer.registerPageTools")(function* () {
  const server = yield* McpServer.McpServer;
  const pages = yield* AgentPages;
  const decodeShow = Schema.decodeUnknownEffect(ShowPageParameters);
  const decodePreview = Schema.decodeUnknownEffect(PreviewPageParameters);

  // The caller comes off the request's own fiber: a hand-registered handler
  // does not run under the router middleware that provides it.
  const callerOf = (fiber: { readonly context: Context.Context<never> }) =>
    Context.getUnsafe(fiber.context as Context.Context<McpPagesInvocation>, McpPagesInvocation);

  yield* server.addTool({
    tool: describe(ShowPageTool),
    annotations: ShowPageTool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) =>
        decodeShow(payload).pipe(
          Effect.flatMap((input) => pages.show(callerOf(fiber), input)),
          Effect.map((outcome) =>
            outcome.outcome === "shown"
              ? textResult(
                  `${outcome.message} pageId: ${outcome.pageId} (version ${outcome.version}); pass it as pageId to update this page.`,
                  false,
                  { ...outcome },
                )
              : textResult(outcome.detail, true, { ...outcome }),
          ),
          Effect.catch((error) => Effect.succeed(invalidInput(error))),
        ),
      ),
  });

  yield* server.addTool({
    tool: describe(PreviewPageTool),
    annotations: PreviewPageTool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) =>
        decodePreview(payload).pipe(
          Effect.flatMap((input) => pages.preview(callerOf(fiber), input)),
          Effect.map((outcome) => {
            if (outcome.outcome === "guide") {
              return textResult(outcome.text, false);
            }
            if (outcome.outcome !== "previewed") {
              return textResult(outcome.detail, true, { ...outcome });
            }
            const { png, ...facts } = outcome.preview;
            const errorCount = facts.consoleMessages.filter(
              (entry) => entry.level === "error",
            ).length;
            const errorNote =
              errorCount > 0
                ? `\nWarning: ${errorCount} console error${errorCount === 1 ? "" : "s"} occurred while rendering; fix before calling show_page.`
                : "";
            const console =
              facts.consoleMessages.length === 0
                ? "No console output."
                : facts.consoleMessages.map((entry) => `[${entry.level}] ${entry.text}`).join("\n");
            return new McpSchema.CallToolResult({
              isError: false,
              structuredContent: { ...facts, previewId: outcome.previewId },
              content: [
                {
                  type: "text",
                  text: `Preview at ${facts.width}px wide: the page needs ${facts.contentHeight}px of height (screenshot shows the top ${facts.capturedHeight}px). previewId: ${outcome.previewId} (pass as previewId to show_page to publish these exact bytes).${errorNote}\n${console}`,
                },
                {
                  type: "image",
                  data: new Uint8Array(Buffer.from(png, "base64")),
                  mimeType: "image/png",
                },
              ],
            });
          }),
          Effect.catch((error) => Effect.succeed(invalidInput(error))),
        ),
      ),
  });

  // Themes (docs/design/custom-themes.md): offered as pages of kind `theme`.
  const decodeShowTheme = Schema.decodeUnknownEffect(ShowThemeParameters);
  const decodePreviewTheme = Schema.decodeUnknownEffect(PreviewThemeParameters);

  yield* server.addTool({
    tool: describe(ShowThemeTool),
    annotations: ShowThemeTool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) =>
        decodeShowTheme(payload).pipe(
          Effect.flatMap((input) => pages.showTheme(callerOf(fiber), input)),
          Effect.map((outcome) =>
            outcome.outcome === "shown"
              ? textResult(
                  `${outcome.message} pageId: ${outcome.pageId} (version ${outcome.version}); pass it as pageId to update this theme.`,
                  false,
                  { ...outcome },
                )
              : textResult(outcome.detail, true, { ...outcome }),
          ),
          Effect.catch((error) => Effect.succeed(invalidInput(error))),
        ),
      ),
  });

  yield* server.addTool({
    tool: describe(PreviewThemeTool),
    annotations: PreviewThemeTool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) =>
        decodePreviewTheme(payload).pipe(
          Effect.flatMap((input) => pages.previewTheme(callerOf(fiber), input)),
          Effect.map((outcome) =>
            outcome.outcome === "previewed"
              ? new McpSchema.CallToolResult({
                  isError: false,
                  content: [
                    { type: "text", text: outcome.text },
                    ...outcome.shots.map((shot) => ({
                      type: "image" as const,
                      data: new Uint8Array(Buffer.from(shot.png, "base64")),
                      mimeType: "image/png",
                    })),
                  ],
                })
              : textResult(outcome.detail, true, { ...outcome }),
          ),
          Effect.catch((error) => Effect.succeed(invalidInput(error))),
        ),
      ),
  });

  const decodeFindVsCode = Schema.decodeUnknownEffect(FindVsCodeThemeParameters);
  yield* server.addTool({
    tool: describe(FindVsCodeThemeTool),
    annotations: FindVsCodeThemeTool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) =>
        decodeFindVsCode(payload).pipe(
          Effect.flatMap((input) => pages.findVsCodeTheme(callerOf(fiber), input)),
          Effect.map((outcome) =>
            outcome.outcome === "found"
              ? textResult(
                  [
                    "Ready to offer with show_theme({ path }); each passes the readability checks.",
                    ...outcome.extensions.flatMap((extension) => [
                      `${extension.name} (${extension.extension}, ${extension.license}):`,
                      ...extension.themes.map(
                        (theme) =>
                          `- ${theme.label} (${theme.base}${theme.adjusted > 0 ? `, ${theme.adjusted} colors adjusted to stay readable` : ""}): ${theme.path}`,
                      ),
                    ]),
                  ].join("\n"),
                  false,
                  { ...outcome },
                )
              : textResult(outcome.detail, outcome.outcome !== "none", { ...outcome }),
          ),
          Effect.catch((error) => Effect.succeed(invalidInput(error))),
        ),
      ),
  });

  yield* registerDeferredToolDispatch({
    readScope: callerOf,
    resolveSessionTools: () =>
      Effect.succeed({
        upFront: UP_FRONT_PAGE_TOOLS,
        deferred: DEFERRED_PAGE_TOOLS,
      }),
  });
});

export const PAGES_MCP_SERVER_INSTRUCTIONS =
  "Show inline HTML or Markdown pages (show_page, preview_page) and Threadlines custom themes (preview_theme, show_theme, find_vscode_theme).";

export const layer = Layer.fresh(
  Layer.effectDiscard(registerPageTools()).pipe(
    Layer.provideMerge(
      McpServer.layerHttp({
        name: "threadlines-pages",
        version: "1",
        path: MCP_PAGES_ROUTE_PATH,
        instructions: PAGES_MCP_SERVER_INSTRUCTIONS,
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(Layer.provide(AuthenticationLive)),
    ),
  ),
);
