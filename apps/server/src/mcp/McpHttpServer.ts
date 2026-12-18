/**
 * Where the agent's browser tools arrive.
 *
 * One HTTP endpoint rather than a delivery path per provider: Claude takes an
 * MCP server of `type: "http"` with headers, and Codex takes a URL and a bearer
 * through its thread config, so the same door serves both and there is only one
 * place for the auth to be wrong.
 *
 * Every request carries a credential that says which thread it belongs to, and
 * that is the only thing that decides which browser it can drive -- see
 * McpSessionRegistry for why the model is not asked.
 */
import type {
  PreviewAutomationBrowserHost,
  PreviewAutomationScreenshot,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Layer from "effect/Layer";
import type * as Types from "effect/Types";
import { McpSchema, McpProtocol, McpServer, Tool } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import {
  BrowserScreenshotTool,
  BrowserScreenshotToolkit,
  BrowserStandardToolkit,
} from "./browserTools.ts";
import {
  BrowserScreenshotHandlersLive,
  BrowserToolkitHandlersLive,
} from "./browserToolHandlers.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";
import { mcpSessionRegistry } from "./McpSessionRegistry.ts";
import { makeOutsideToolLimits } from "./outsideToolLimit.ts";
import { toolMeta } from "./toolLoading.ts";

/** How the tools are namespaced to a provider, so `browser_click` arrives as
 *  something the user can recognise in the transcript. */
export const BROWSER_MCP_SERVER_NAME = "threadlines_browser";
/** Where the endpoint lives, shared with whoever has to tell a provider about it. */
export const MCP_ROUTE_PATH = "/mcp";
/** The room tools' endpoint (McpRoomServer): its own server, so its tools are
 *  never listed to a runtime outside a room. */
export const MCP_ROOM_ROUTE_PATH = "/mcp/room";

/**
 * What a provider needs to be told to reach the browser tools.
 *
 * Loopback regardless of what the server is bound to: this address is handed to
 * a process on this machine, and pointing it at a public interface would put
 * the tools somewhere they have no reason to be.
 */
export function mcpEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_ROUTE_PATH}`;
}

/** The room tools' address, on loopback for the same reason. */
export function mcpRoomEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_ROOM_ROUTE_PATH}`;
}

/** The page tools' endpoint (McpPagesServer): its own server, so Codex can
 *  approve its calls without approving the browser's. */
export const MCP_PAGES_ROUTE_PATH = "/mcp/pages";

/** The page tools' address, on loopback for the same reason. */
export function mcpPagesEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_PAGES_ROUTE_PATH}`;
}

/** `ask_user_to_run`'s endpoint (McpCommandsServer): its own server, so Codex
 *  can approve its calls (they only ask the user) without approving others. */
export const MCP_COMMANDS_ROUTE_PATH = "/mcp/commands";

/** The command tool's address, on loopback for the same reason. */
export function mcpCommandsEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_COMMANDS_ROUTE_PATH}`;
}

/** The device tools' endpoint (McpDeviceServer, docs/design/devices.md): its
 *  own server, so a provider lists them only for sessions with `deviceTools`. */
export const MCP_DEVICE_ROUTE_PATH = "/mcp/device";

/** The device tools' address, on loopback for the same reason. */
export function mcpDeviceEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_DEVICE_ROUTE_PATH}`;
}

/** Native macOS computer-use and real Chrome tools endpoint (McpComputerServer). */
export const MCP_COMPUTER_ROUTE_PATH = "/mcp/computer";

/** The computer-use and real Chrome tools' address, always on loopback. */
export function mcpComputerEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_COMPUTER_ROUTE_PATH}`;
}

/** Loopback activity callback for bound `agent-device` launchers (McpDeviceServer). */
export const MCP_DEVICE_ACTIVITY_ROUTE_PATH = "/mcp/device/activity";

/** The launcher activity callback address, always on loopback. */
export function mcpDeviceActivityEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_DEVICE_ACTIVITY_ROUTE_PATH}`;
}

/**
 * The same endpoint, in the shape Codex takes it.
 *
 * Codex configures MCP servers through a flat config overlay on thread/start
 * rather than a structured field, so this is the one place that knows the key
 * names -- and which of them its transports accept. Claude gets the same URL and the same credential a different way; that
 * they agree is the point of there being one endpoint.
 */
export function codexBrowserThreadConfig(input: {
  readonly port: number;
  readonly credential: string;
}): Record<string, Schema.Json> {
  const prefix = `mcp_servers.${BROWSER_MCP_SERVER_NAME}`;
  return {
    [`${prefix}.url`]: mcpEndpointUrl(input.port),
    // Headers rather than `bearer_token`: Codex accepts that key only for its
    // other transport and refuses to start a thread at all when it appears on
    // a streamable HTTP server -- not a browser without tools, a session that
    // will not begin.
    [`${prefix}.http_headers`]: { Authorization: `Bearer ${input.credential}` },
  };
}

/** What an endpoint answers a request whose credential does not reach it. */
export const unauthorizedMcpResponse = HttpServerResponse.jsonUnsafe(
  {
    error: "invalid_credential",
    message: "A thread-scoped bearer credential is required.",
  },
  {
    status: 401,
    headers: { "cache-control": "no-store", "www-authenticate": "Bearer" },
  },
);

/** The bearer credential a request carries, or "" without one. */
export const readBearerToken = (request: HttpServerRequest.HttpServerRequest): string => {
  const header = request.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
};

/**
 * An empty 200 turned into a 202.
 *
 * A JSON-RPC notification has no reply, so the transport answers with an empty
 * body -- but it answers 200 with `content-type: application/json`, which
 * promises a JSON document that is not there. Codex takes that promise
 * seriously, tries to parse nothing, fails with "EOF while parsing a value",
 * and abandons the handshake: the server is registered with zero tools and the
 * model is told the browser is unavailable.
 *
 * 202 Accepted is what the MCP spec asks for on a notification, and it says
 * what is true -- received, nothing to return.
 */
export function normalizeMcpHttpResponse(
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse {
  const body = response.body;
  const empty =
    body._tag === "Empty" ||
    ((body._tag === "Uint8Array" || body._tag === "Raw") && body.contentLength === 0);
  return response.status === 200 && empty ? HttpServerResponse.setStatus(response, 202) : response;
}

const jsonDecoder = new TextDecoder();
const jsonEncoder = new TextEncoder();

/**
 * A `tools/list` answer cut down to the tools the credential may call. An
 * endpoint's toolkit is one for every caller, so without this every caller
 * would see every tool: on the room endpoint a side runtime's forbidden ones
 * and a scheduled run's own `scheduled_run_finish`, on `/mcp/connect` a
 * See-only connection's start tools. Each handler still refuses a caller it
 * doesn't serve. Anything that isn't a JSON body with a tool list passes as is.
 */
export function listOnlyGrantedTools(
  response: HttpServerResponse.HttpServerResponse,
  granted: ReadonlySet<string>,
  replacements?: ReadonlyMap<string, unknown>,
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
  const narrow = (message: unknown): unknown => {
    if (typeof message !== "object" || message === null || !("result" in message)) {
      return message;
    }
    const result = message.result;
    if (typeof result !== "object" || result === null || !("tools" in result)) return message;
    if (!Array.isArray(result.tools)) return message;
    const tools = result.tools.filter(
      (tool: unknown) =>
        typeof tool === "object" &&
        tool !== null &&
        "name" in tool &&
        typeof tool.name === "string" &&
        granted.has(tool.name),
    );
    if (replacements)
      for (const [i, tool] of tools.entries()) {
        const replacement = replacements.get(tool.name);
        if (replacement) {
          tools[i] = replacement;
          changed = true;
        }
      }
    if (!changed && tools.length === result.tools.length) return message;
    changed = true;
    return { ...message, result: { ...result, tools } };
  };
  const narrowed = Array.isArray(parsed) ? parsed.map(narrow) : narrow(parsed);
  if (!changed) return response;
  return HttpServerResponse.setBody(
    response,
    HttpBody.uint8Array(jsonEncoder.encode(JSON.stringify(narrowed)), body.contentType),
  );
}

const authenticate = Effect.gen(function* () {
  const limits = yield* makeOutsideToolLimits;
  return Effect.fn("McpHttpServer.authenticate")(function* (
    handler: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Types.unhandled,
      McpInvocationContext
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const scope = yield* mcpSessionRegistry.resolve(readBearerToken(request));
    // A side runtime's credential is valid, just not here: it never drives
    // the browser, whatever the runtime was told about.
    if (scope === null || !scope.browser) {
      return unauthorizedMcpResponse;
    }
    const outsideLimit = yield* limits.forScope(scope);
    return yield* handler.pipe(
      Effect.provideService(McpInvocationContext, {
        threadId: scope.threadId,
        agentId: scope.agentId,
        participantId: scope.participantId,
        ...(outsideLimit !== null ? { outsideLimit } : {}),
      }),
      Effect.map(normalizeMcpHttpResponse),
    );
  });
});

const AuthenticationLive = HttpRouter.middleware<{
  provides: McpInvocationContext;
}>()(authenticate).layer;

/**
 * The screenshot tool, registered by hand so it can answer with a picture.
 *
 * A toolkit puts whatever a tool returns into `structuredContent`, which for a
 * screenshot means a base64 string in a JSON field -- thousands of tokens the
 * model cannot see. It was, in our own agent's words, strictly worse than the
 * tool not existing.
 *
 * MCP has an image content type for exactly this. Getting at it means doing
 * what the toolkit does internally -- run the handler, take its one result --
 * and then splitting the image out of the payload into a content block, with
 * the dimensions left behind as text so the model can reason about size
 * without being handed the bytes twice.
 */
const registerScreenshot = Effect.fn("McpHttpServer.registerScreenshot")(function* () {
  const server = yield* McpServer.McpServer;
  const built = yield* BrowserScreenshotToolkit;
  const tool = BrowserScreenshotTool;

  yield* server.addTool({
    tool: new McpSchema.Tool({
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
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      // The thread comes off the request's own fiber. A hand-registered
      // handler does not run under the router middleware that provides it, so
      // reading it from the surrounding scope would get whichever request
      // happened to build this layer.
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(fiber.context, McpInvocationContext);
        return built.handle("browser_screenshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: screenshotFailure,
            onSuccess: ({ encodedResult }) => {
              const shot = encodedResult as PreviewAutomationScreenshot;
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: {
                    width: shot.width,
                    height: shot.height,
                    ...(shot.originX === undefined ? {} : { originX: shot.originX }),
                    ...(shot.originY === undefined ? {} : { originY: shot.originY }),
                    ...(shot.coordinateSpace === undefined
                      ? {}
                      : { coordinateSpace: shot.coordinateSpace }),
                    ...(shot.browserHost === undefined ? {} : { browserHost: shot.browserHost }),
                  },
                  content: [
                    { type: "text", text: describeScreenshot(shot) },
                    {
                      type: "image",
                      data: new Uint8Array(Buffer.from(shot.data, "base64")),
                      // Older clients only ever sent PNG, and did not say.
                      mimeType: shot.mimeType ?? "image/png",
                    },
                  ],
                }),
              );
            },
          }),
        );
      }),
  });
});

/**
 * The words beside the picture. The size is in CSS pixels, the unit every
 * other browser tool takes; cropped and full-page captures name their origin
 * and coordinate space so the model does not click the wrong point.
 */
const describeBrowserHost = (host: PreviewAutomationBrowserHost): string => {
  const details = [host.name?.trim() ?? "", host.os?.trim() ?? ""].filter(
    (part) => part.length > 0,
  );
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return host.local
    ? ` Browser panel is on this computer${suffix}.`
    : ` Browser panel is on another computer${suffix}, not this workspace's computer.`;
};

const describeScreenshot = (shot: PreviewAutomationScreenshot): string => {
  const size = `${shot.width}x${shot.height} CSS pixels`;
  const scaled = shot.scale !== undefined && shot.scale !== 1;
  const percent = scaled ? Math.round((shot.scale ?? 1) * 100) : 100;
  const hostNote = shot.browserHost === undefined ? "" : describeBrowserHost(shot.browserHost);
  if (shot.coordinateSpace === "document") {
    const scaleNote = scaled ? `, shown at ${percent}% to fit` : "";
    return `Full-page screenshot in document coordinates, ${size}${scaleNote}. Use browser_snapshot refs or scroll elements into view before clicking offscreen controls.${hostNote}`;
  }
  const hasOffset =
    (shot.originX !== undefined && shot.originX !== 0) ||
    (shot.originY !== undefined && shot.originY !== 0);
  if (hasOffset) {
    const ox = shot.originX ?? 0;
    const oy = shot.originY ?? 0;
    if (!scaled) {
      return `Cropped element screenshot at viewport origin (${ox}, ${oy}), ${size}. Add (${ox}, ${oy}) to an image point to get viewport coordinates.${hostNote}`;
    }
    return `Cropped element screenshot at viewport origin (${ox}, ${oy}), ${size}, shown at ${percent}% to fit: divide an image position by ${shot.scale} and add (${ox}, ${oy}) to get viewport coordinates.${hostNote}`;
  }
  if (!scaled) {
    return `Screenshot of the page, ${size}.${hostNote}`;
  }
  return `Screenshot of the page, ${size}, shown at ${percent}% to fit: divide a position in the image by ${shot.scale} to get the page position.${hostNote}`;
};

/** A hand-registered tool has to build its own failure result; nothing above it
 *  will turn a cause into something the model can read. */
const screenshotFailure = <E>(cause: Cause.Cause<E>) => {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failure = cause.reasons.find(Cause.isFailReason)?.error;
  const message =
    typeof failure === "object" && failure !== null && "message" in failure
      ? String(failure.message)
      : "The screenshot could not be taken.";
  return Effect.succeed(
    new McpSchema.CallToolResult({
      isError: true,
      content: [{ type: "text", text: message }],
    }),
  );
};

export const BROWSER_MCP_SERVER_INSTRUCTIONS =
  "Threadlines' default browser panel for all web work (local and external sites, with persistent sign-ins): read accessibility snapshots, take screenshots, record clips, open background tabs, navigate, click, type, and inspect pages.";

/**
 * The browser endpoint with the given tool handlers: production's below; the
 * tool-use evals (apps/server/evals) serve the same tools and listing with
 * handlers that refuse.
 */
export const makeLayer = <E1, R1, E2, R2>(handlers: {
  readonly standard: Layer.Layer<Tool.HandlersFor<typeof BrowserStandardToolkit.tools>, E1, R1>;
  readonly screenshot: Layer.Layer<Tool.HandlersFor<typeof BrowserScreenshotToolkit.tools>, E2, R2>;
}) =>
  McpServer.toolkit(BrowserStandardToolkit).pipe(
    Layer.provide(handlers.standard),
    Layer.provideMerge(
      Layer.effectDiscard(registerScreenshot()).pipe(Layer.provide(handlers.screenshot)),
    ),
    Layer.provideMerge(
      McpServer.layerHttp({
        name: "threadlines-browser",
        version: "1",
        path: MCP_ROUTE_PATH,
        instructions: BROWSER_MCP_SERVER_INSTRUCTIONS,
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(Layer.provide(AuthenticationLive)),
    ),
  );

export const layer = makeLayer({
  standard: BrowserToolkitHandlersLive,
  screenshot: BrowserScreenshotHandlersLive,
});
