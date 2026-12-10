/**
 * The device tools' endpoint, `threadlines_device` at `/mcp/device`
 * (docs/design/devices.md).
 *
 * Its own MCP server, like McpCommandsServer: a provider lists it only for
 * sessions started with `deviceTools`, and Codex approves calls per server.
 * The same bearer credentials as `/mcp` (McpSessionRegistry); a credential
 * reaches this endpoint only if it carries the `device` grant, and each call
 * checks again that "Use devices" and "Agents can use devices" are still on.
 *
 * Hand-registered rather than a toolkit so `device_screenshot` can answer
 * with an MCP image block instead of base64 the model cannot see.
 */
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { McpProtocol, McpSchema, McpServer, Tool } from "effect/ai";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { isLoopbackAddress, requestRemoteAddress } from "../auth/utils.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { makeDailyAnalyticsCounter } from "../telemetry/DailyCounter.ts";
import {
  deviceAction,
  deviceClose,
  deviceElements,
  deviceInfo,
  deviceList,
  deviceLogs,
  deviceOpen,
  deviceScreenshot,
} from "./deviceToolHandlers.ts";
import { makeOutsideToolLimits } from "./outsideToolLimit.ts";
import {
  DEVICE_ACTION_TOOL_NAME,
  DEVICE_CLOSE_TOOL_NAME,
  DEVICE_ELEMENTS_TOOL_NAME,
  DEVICE_INFO_TOOL_NAME,
  DEVICE_LIST_TOOL_NAME,
  DEVICE_LOGS_TOOL_NAME,
  DEVICE_OPEN_TOOL_NAME,
  DEVICE_SCREENSHOT_TOOL_NAME,
  DEVICE_TOOLS,
  DeviceToolListInput,
} from "./deviceTools.ts";
import {
  DeviceToolActionInput,
  DeviceToolCloseInput,
  DeviceToolElementsInput,
  type DeviceToolElementsResult,
  type DeviceToolLogsResult,
  DeviceToolLogsInput,
  DeviceToolOpenInput,
  DeviceToolTargetInput,
} from "@threadlines/contracts";
import { formatDeviceAxTreeText } from "@threadlines/shared/deviceAccessibility";
import {
  MCP_DEVICE_ACTIVITY_ROUTE_PATH,
  MCP_DEVICE_ROUTE_PATH,
  normalizeMcpHttpResponse,
  readBearerToken,
  unauthorizedMcpResponse,
} from "./McpHttpServer.ts";
import { type McpInvocationScope, mcpSessionRegistry } from "./McpSessionRegistry.ts";
import { toolMeta } from "./toolLoading.ts";

/** Which runtime a device tool call came from, with the outside-work limit read for this request. */
export class McpDeviceInvocation extends Context.Service<McpDeviceInvocation, McpInvocationScope>()(
  "@threadlines/server/mcp/McpDeviceInvocation",
) {}

const authenticate = Effect.gen(function* () {
  const limits = yield* makeOutsideToolLimits;
  return Effect.fn("McpDeviceServer.authenticate")(function* (
    handler: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Types.unhandled,
      McpDeviceInvocation
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const scope = yield* mcpSessionRegistry.resolve(readBearerToken(request));
    if (scope === null || !scope.device) {
      return unauthorizedMcpResponse;
    }
    // Read on every request: outside work can arrive in a session that started without it.
    const outsideLimit = yield* limits.forScope(scope);
    return yield* handler.pipe(
      Effect.provideService(McpDeviceInvocation, {
        ...scope,
        ...(outsideLimit !== null ? { outsideLimit } : {}),
      }),
      Effect.map(normalizeMcpHttpResponse),
    );
  });
});

const AuthenticationLive = HttpRouter.middleware<{
  provides: McpDeviceInvocation;
}>()(authenticate).layer;

const describe = (tool: Tool.Any) =>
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

/** A failure the model can read: the error's own words. Interrupts and defects stay what they are. */
const failureResult = <E>(cause: Cause.Cause<E>) => {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const error = cause.reasons.find(Cause.isFailReason)?.error;
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? String(error.message)
      : "The device tool failed.";
  return Effect.succeed(textResult(message, true));
};

const screenshotResult = (shot: {
  readonly device: { readonly name: string; readonly version: string };
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}) =>
  new McpSchema.CallToolResult({
    isError: false,
    structuredContent: { width: shot.width, height: shot.height },
    content: [
      {
        type: "text",
        text: `Screenshot of ${shot.device.name} (${shot.device.version}), ${shot.width}x${shot.height} pixels.`,
      },
      { type: "image", data: shot.png, mimeType: "image/png" },
    ],
  });

const formatElementsText = (result: DeviceToolElementsResult): string =>
  formatDeviceAxTreeText(
    {
      screenWidth: result.screenWidth,
      screenHeight: result.screenHeight,
      nodes: result.nodes,
      totalCount: result.totalCount,
      truncated: result.truncated,
    },
    {
      deviceName: result.device.name,
      platform: result.device.platform,
      version: result.device.version,
      appId: result.foregroundApp?.id ?? null,
    },
  );

const formatLogsText = (result: DeviceToolLogsResult): string => {
  const headerParts = [
    `${result.device.name} (${result.device.version})`,
    `source=${result.source}`,
    result.foregroundApp ? `foreground=${result.foregroundApp.id}` : null,
    `${result.entries.length} entries${result.truncated ? " (truncated)" : ""}`,
  ].filter(Boolean);
  const lines = [headerParts.join(" · ")];
  if (result.filterNote) lines.push(result.filterNote);
  if (result.entries.length > 0) lines.push("");
  for (const entry of result.entries) {
    const scope = [entry.process, entry.tag].filter(Boolean).join("/");
    const pid = entry.pid !== undefined ? `[${entry.pid}]` : "";
    lines.push(
      `${entry.timestamp} ${entry.level.toUpperCase().padEnd(5)} ${scope}${pid}: ${entry.message}`,
    );
  }
  return lines.join("\n");
};

const registerDeviceTools = Effect.fn("McpDeviceServer.registerDeviceTools")(function* () {
  const server = yield* McpServer.McpServer;
  const devices = yield* DeviceService;
  const decodeList = Schema.decodeUnknownEffect(DeviceToolListInput);
  const decodeOpen = Schema.decodeUnknownEffect(DeviceToolOpenInput);
  const decodeTarget = Schema.decodeUnknownEffect(DeviceToolTargetInput);
  const decodeClose = Schema.decodeUnknownEffect(DeviceToolCloseInput);
  const decodeElements = Schema.decodeUnknownEffect(DeviceToolElementsInput);
  const decodeLogs = Schema.decodeUnknownEffect(DeviceToolLogsInput);
  const decodeAction = Schema.decodeUnknownEffect(DeviceToolActionInput);
  const validationErrors = new WeakSet<McpSchema.CallToolResult>();

  // The caller comes off the request's own fiber: a hand-registered handler
  // does not run under the router middleware that provides it.
  const callerOf = (fiber: { readonly context: Context.Context<never> }) =>
    Context.getUnsafe(fiber.context as Context.Context<McpDeviceInvocation>, McpDeviceInvocation);

  const badArguments = (error: unknown) => {
    const result = textResult(
      `The arguments do not fit the tool's schema: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
    validationErrors.add(result);
    return result;
  };

  const handlers: Record<
    string,
    (
      caller: McpInvocationScope,
      payload: unknown,
    ) => Effect.Effect<McpSchema.CallToolResult, never, DeviceService>
  > = {
    [DEVICE_LIST_TOOL_NAME]: (caller, payload) =>
      decodeList(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceList(caller, input).pipe(
              Effect.map((result) =>
                textResult(JSON.stringify(result, null, 2), false, { ...result }),
              ),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
    [DEVICE_OPEN_TOOL_NAME]: (caller, payload) =>
      decodeOpen(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceOpen(caller, input).pipe(
              Effect.map((result) =>
                textResult(
                  result.warning
                    ? `Warning: ${result.warning}\n\n${result.quickStart}`
                    : result.quickStart,
                  false,
                  { ...result },
                ),
              ),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
    [DEVICE_SCREENSHOT_TOOL_NAME]: (caller, payload) =>
      decodeTarget(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceScreenshot(caller, input).pipe(
              Effect.map(screenshotResult),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
    [DEVICE_CLOSE_TOOL_NAME]: (caller, payload) =>
      decodeClose(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceClose(caller, input).pipe(
              Effect.as(textResult("Closed.", false, {})),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
    [DEVICE_INFO_TOOL_NAME]: (caller, payload) =>
      decodeTarget(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceInfo(caller, input).pipe(
              Effect.map((result) =>
                textResult(JSON.stringify(result, null, 2), false, { ...result }),
              ),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
    [DEVICE_ELEMENTS_TOOL_NAME]: (caller, payload) =>
      decodeElements(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceElements(caller, input).pipe(
              Effect.map((result) => textResult(formatElementsText(result), false, { ...result })),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
    [DEVICE_LOGS_TOOL_NAME]: (caller, payload) =>
      decodeLogs(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceLogs(caller, input).pipe(
              Effect.map((result) => textResult(formatLogsText(result), false, { ...result })),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
    [DEVICE_ACTION_TOOL_NAME]: (caller, payload) =>
      decodeAction(payload ?? {}).pipe(
        Effect.matchEffect({
          onFailure: (error) => Effect.succeed(badArguments(error)),
          onSuccess: (input) =>
            deviceAction(caller, input).pipe(
              Effect.map((result) =>
                textResult(JSON.stringify(result, null, 2), false, { ...result }),
              ),
              Effect.catchCause(failureResult),
            ),
        }),
      ),
  };

  const toolCallCounter = yield* makeDailyAnalyticsCounter<{
    readonly tool: string;
    readonly outcome: "ok" | "error" | "validation_error";
  }>({
    event: "device.tool_calls",
    keyOf: ({ tool, outcome }) => `${tool}\u0000${outcome}`,
  });

  for (const tool of DEVICE_TOOLS) {
    const handle = handlers[tool.name]!;
    yield* server.addTool({
      tool: describe(tool),
      annotations: tool.annotations,
      handle: (payload) =>
        Effect.withFiber((fiber) =>
          handle(callerOf(fiber), payload).pipe(
            Effect.provideService(DeviceService, devices),
            Effect.tap((result) =>
              Effect.sync(() => {
                toolCallCounter.increment({
                  tool: tool.name,
                  outcome: validationErrors.has(result)
                    ? "validation_error"
                    : result.isError === true
                      ? "error"
                      : "ok",
                });
              }),
            ),
          ),
        ),
    });
  }
});

export const DEVICE_MCP_SERVER_INSTRUCTIONS =
  "Manage and inspect iOS Simulators and Android Emulators in Threadlines' Device tab (list, open, screenshot, info, elements, logs, actions, close).";

const MAX_ACTIVITY_BODY_BYTES = 4096;

const DeviceActivityBody = Schema.Struct({
  phase: Schema.Literals(["start", "heartbeat", "end"]),
  command: Schema.String,
  runId: Schema.String,
});
const decodeDeviceActivityBody = Schema.decodeUnknownOption(DeviceActivityBody);

/** Loopback activity callback for bound `agent-device` launchers (`POST /mcp/device/activity`). */
export const deviceActivityRouteLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const devices = yield* DeviceService;
    yield* router.add(
      "POST",
      MCP_DEVICE_ACTIVITY_ROUTE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const remote = requestRemoteAddress(request);
        if (remote !== undefined && !isLoopbackAddress(remote)) {
          return unauthorizedMcpResponse;
        }
        const token = readBearerToken(request);
        if (token.length === 0) {
          return unauthorizedMcpResponse;
        }
        const rawBody = yield* request.json.pipe(
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(MAX_ACTIVITY_BODY_BYTES),
          ),
          Effect.orElseSucceed(() => undefined),
        );
        const decoded = decodeDeviceActivityBody(rawBody);
        if (decoded._tag === "None") {
          return HttpServerResponse.empty({
            status: 400,
            headers: { "cache-control": "no-store" },
          });
        }
        const accepted = yield* devices.reportAgentActivity(token, decoded.value);
        if (!accepted) {
          return unauthorizedMcpResponse;
        }
        return HttpServerResponse.empty({
          status: 202,
          headers: { "cache-control": "no-store" },
        });
      }),
    );
  }),
);

export const layer = Layer.merge(
  Layer.fresh(
    Layer.effectDiscard(registerDeviceTools()).pipe(
      Layer.provideMerge(
        McpServer.layerHttp({
          name: "threadlines-device",
          version: "1",
          path: MCP_DEVICE_ROUTE_PATH,
          instructions: DEVICE_MCP_SERVER_INSTRUCTIONS,
          protocols: [McpProtocol.v2025_06_18],
        }).pipe(Layer.provide(AuthenticationLive)),
      ),
    ),
  ),
  deviceActivityRouteLayer,
);
