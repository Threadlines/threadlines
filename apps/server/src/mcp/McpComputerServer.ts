/**
 * Native macOS computer-use and zero-extension real Chrome MCP endpoint:
 * `threadlines_computer` at `/mcp/computer`
 * (`docs/design/native-computer-use-and-chrome.md`).
 *
 * Mirrors `McpDeviceServer.ts`:
 * - Requires a thread-scoped bearer token carrying `scope.computer === true`
 *   (never issued to side runtimes).
 * - Checks `outsideLimit` on every request and rejects limited sessions with
 *   `outsideComputerDetail`.
 * - Hand-registered so `computer_screenshot` and `chrome_screenshot` return
 *   native MCP `image` content blocks instead of unreadable base64 strings.
 */
import {
  ChromeClickToolInput,
  ChromeConnectToolInput,
  ChromeNavigateToolInput,
  ChromeOpenTabToolInput,
  ChromePressToolInput,
  ChromeReleaseToolInput,
  ChromeScreenshotToolInput,
  ChromeScrollToolInput,
  ChromeSelectToolInput,
  ChromeSnapshotToolInput,
  ChromeStatusToolInput,
  ChromeTypeToolInput,
  WindowsAppsToolInput,
  WindowsLaunchInput,
  WindowsActionInputs,
  validWindowsAction,
  ComputerAppsToolInput,
  ComputerAppToolInput,
  ComputerClickToolInput,
  ComputerControlError,
  ComputerDragToolInput,
  ComputerPressToolInput,
  ComputerScreenshotToolInput,
  ComputerScrollToolInput,
  ComputerSnapshotToolInput,
  ComputerTypeToolInput,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { McpProtocol, McpSchema, McpServer, Tool } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import {
  enabledUnixTool,
  enabledWindowsTool,
  type UnixComputerTools,
  type WindowsTools,
} from "../computerUse/platform.ts";
import {
  ComputerControlService,
  type ComputerControlServiceShape,
} from "../computerUse/ComputerControlService.ts";
import { makeDailyAnalyticsCounter } from "../telemetry/DailyCounter.ts";
import {
  CHROME_CLICK_TOOL_NAME,
  CHROME_CONNECT_TOOL_NAME,
  CHROME_NAVIGATE_TOOL_NAME,
  CHROME_OPEN_TAB_TOOL_NAME,
  CHROME_PRESS_TOOL_NAME,
  CHROME_RELEASE_TOOL_NAME,
  CHROME_SCREENSHOT_TOOL_NAME,
  CHROME_SCROLL_TOOL_NAME,
  CHROME_SELECT_TOOL_NAME,
  CHROME_SNAPSHOT_TOOL_NAME,
  CHROME_STATUS_TOOL_NAME,
  CHROME_TYPE_TOOL_NAME,
  COMPUTER_APPS_TOOL_NAME,
  COMPUTER_APP_TOOL_NAME,
  COMPUTER_CLICK_TOOL_NAME,
  COMPUTER_DRAG_TOOL_NAME,
  COMPUTER_PRESS_TOOL_NAME,
  COMPUTER_SCREENSHOT_TOOL_NAME,
  COMPUTER_SCROLL_TOOL_NAME,
  COMPUTER_SNAPSHOT_TOOL_NAME,
  COMPUTER_TOOLS,
  computerToolsForPlatform,
  COMPUTER_TYPE_TOOL_NAME,
} from "./computerTools.ts";
import {
  MCP_COMPUTER_ROUTE_PATH,
  normalizeMcpHttpResponse,
  listOnlyGrantedTools,
  readBearerToken,
  unauthorizedMcpResponse,
} from "./McpHttpServer.ts";
import { type McpInvocationScope, mcpSessionRegistry } from "./McpSessionRegistry.ts";
import { makeOutsideToolLimits, outsideComputerDetail } from "./outsideToolLimit.ts";
import { toolMeta } from "./toolLoading.ts";

/** Caller scope for one `/mcp/computer` request, with fresh `outsideLimit`. */
export class McpComputerInvocation extends Context.Service<
  McpComputerInvocation,
  McpInvocationScope
>()("@threadlines/server/mcp/McpComputerInvocation") {}

const jsonDecoder = new TextDecoder();
const jsonEncoder = new TextEncoder();

export function computerServerInstructionsFor(input: {
  readonly browser: boolean;
  readonly nativeApps: boolean;
  readonly windows: boolean;
  readonly foreground?: boolean | undefined;
}): string {
  return [
    "Default to threadlines_browser for all web work, including external sites.",
    ...(input.browser
      ? [
          "Use chrome_* only when the user asks for their real browser, refers to an open tab there, or hits a login, passkey, or extension block in threadlines_browser.",
        ]
      : []),
    ...(input.nativeApps ? ["Use computer_* for native desktop apps only."] : []),
    "Use only listed tools.",
    ...(input.windows && input.nativeApps
      ? ["Reuse a Windows window grant for its approved operations."]
      : []),
    ...(input.windows && input.foreground === true
      ? ["Foreground input requires explicit mode=foreground."]
      : []),
    "Never work around denied or revoked access with another tool.",
  ].join(" ");
}

function rewriteInitializeInstructions(
  response: HttpServerResponse.HttpServerResponse,
  instructions: string,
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
    if (
      typeof result !== "object" ||
      result === null ||
      !("serverInfo" in result) ||
      !("instructions" in result)
    ) {
      return message;
    }
    if (result.instructions === instructions) return message;
    changed = true;
    return { ...message, result: { ...result, instructions } };
  };
  const updated = Array.isArray(parsed) ? parsed.map(rewrite) : rewrite(parsed);
  if (!changed) return response;
  return HttpServerResponse.setBody(
    response,
    HttpBody.uint8Array(jsonEncoder.encode(JSON.stringify(updated)), body.contentType),
  );
}

const readWindowsTools = (computer: ComputerControlServiceShape): WindowsTools | undefined => {
  const raw = computer.windowsTools?.();
  return typeof raw === "object" && raw !== null && "inspection" in raw ? raw : undefined;
};

const readUnixTools = (computer: ComputerControlServiceShape): UnixComputerTools | undefined => {
  const raw = computer.unixTools?.();
  return typeof raw === "object" && raw !== null && "nativeApps" in raw ? raw : undefined;
};

const resolveLiveUnixTools = (
  computer: ComputerControlServiceShape,
): Effect.Effect<UnixComputerTools | undefined> => {
  const fallback = readUnixTools(computer);
  if (typeof computer.resolveUnixTools !== "function") return Effect.succeed(fallback);
  const maybeEffect = computer.resolveUnixTools();
  if (!Effect.isEffect(maybeEffect)) return Effect.succeed(fallback);
  return maybeEffect.pipe(
    Effect.map((raw) =>
      typeof raw === "object" && raw !== null && "nativeApps" in raw ? raw : fallback,
    ),
    Effect.catchCause(() => Effect.succeed(fallback)),
  );
};

const authenticate = Effect.gen(function* () {
  const limits = yield* makeOutsideToolLimits;
  const computer = yield* ComputerControlService;
  const descriptors = new Map<string, Map<string, McpSchema.Tool>>();
  return Effect.fn("McpComputerServer.authenticate")(function* (
    handler: Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Types.unhandled,
      McpComputerInvocation
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const scope = yield* mcpSessionRegistry.resolve(readBearerToken(request));
    if (scope === null || !scope.computer) {
      return unauthorizedMcpResponse;
    }
    // Read on every request: outside work can arrive in a session that started without it.
    const outsideLimit = yield* limits.forScope(scope);
    const liveUnixFlags =
      readWindowsTools(computer) === undefined ? yield* resolveLiveUnixTools(computer) : undefined;
    return yield* handler.pipe(
      Effect.provideService(McpComputerInvocation, {
        ...scope,
        ...(outsideLimit !== null ? { outsideLimit } : {}),
      }),
      Effect.map(normalizeMcpHttpResponse),
      Effect.map((response) => {
        const flags = readWindowsTools(computer);
        if (flags) {
          // Registration uses the widest schema. Narrow the shared tools for every live permission combination.
          const key = JSON.stringify(flags);
          let current = descriptors.get(key);
          if (!current) {
            current = new Map(
              computerToolsForPlatform("win32", flags).map((tool) => [tool.name, describe(tool)]),
            );
            descriptors.set(key, current);
          }
          const instructions = computerServerInstructionsFor({
            browser: flags.browser,
            nativeApps: flags.inspection,
            windows: true,
            foreground: flags.foreground,
          });
          return rewriteInitializeInstructions(
            listOnlyGrantedTools(response, new Set(current.keys()), current),
            instructions,
          );
        }
        const effective = liveUnixFlags
          ? {
              browser: liveUnixFlags.browser,
              nativeApps: computer.supportsNativeApps && liveUnixFlags.nativeApps,
            }
          : {
              browser: true,
              nativeApps: computer.supportsNativeApps,
            };
        const instructions = computerServerInstructionsFor({
          browser: effective.browser,
          nativeApps: effective.nativeApps,
          windows: false,
        });
        const narrowed = liveUnixFlags
          ? listOnlyGrantedTools(
              response,
              new Set(
                COMPUTER_TOOLS.filter((tool) => enabledUnixTool(tool.name, effective)).map(
                  (tool) => tool.name,
                ),
              ),
            )
          : response;
        return rewriteInitializeInstructions(narrowed, instructions);
      }),
    );
  });
});

const AuthenticationLive = HttpRouter.middleware<{
  provides: McpComputerInvocation;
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
    _meta: toolMeta(tool),
  });

const textResult = (text: string, isError: boolean, structured?: Record<string, unknown>) =>
  new McpSchema.CallToolResult({
    isError,
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    content: [{ type: "text", text }],
  });

const isComputerControlError = Schema.is(ComputerControlError);

const failureResult = <E>(cause: Cause.Cause<E>) => {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const error = cause.reasons.find(Cause.isFailReason)?.error;
  if (isComputerControlError(error)) {
    return Effect.succeed(
      textResult(
        /DENIED|REVOKED|BLOCKED|USER_STOPPED|GRANT_NOT_FOUND|USER_TOOK_CONTROL/.test(error.code) &&
          !error.detail.includes("Do not retry")
          ? error.detail + " Do not retry through another tool."
          : error.detail,
        true,
        {
          code: error.code,
          detail: error.detail,
          ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
          ...(error.inspectBeforeRetry !== undefined
            ? { inspectBeforeRetry: error.inspectBeforeRetry }
            : {}),
        },
      ),
    );
  }
  const message =
    typeof error === "object" && error !== null && "message" in error
      ? String(error.message)
      : "The computer control tool failed.";
  return Effect.succeed(textResult(message, true));
};

const imageResult = (input: {
  readonly label: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly width: number;
  readonly height: number;
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly scale: number;
  readonly extra?: Record<string, unknown> | undefined;
}) => {
  const data = new Uint8Array(Buffer.from(input.base64, "base64"));
  const mimeType = input.mimeType === "image/jpeg" ? "image/jpeg" : "image/png";
  return new McpSchema.CallToolResult({
    isError: false,
    structuredContent: {
      mimeType,
      width: input.width,
      height: input.height,
      logicalWidth: input.logicalWidth,
      logicalHeight: input.logicalHeight,
      scale: input.scale,
      ...input.extra,
    },
    content: [
      {
        type: "text",
        text: `${input.label} (${input.width}x${input.height} px, logical ${input.logicalWidth}x${input.logicalHeight}, scale ${input.scale}).`,
      },
      { type: "image", data, mimeType },
    ],
  });
};

const checkCallerAccess = (
  caller: McpInvocationScope,
): Effect.Effect<void, ComputerControlError> => {
  if (!caller.computer || caller.side !== undefined) {
    return Effect.fail(
      new ComputerControlError({
        code: "NOT_ALLOWED",
        detail: "This agent session is not permitted to use computer or Chrome control tools.",
        retryable: false,
      }),
    );
  }
  if (caller.outsideLimit !== undefined) {
    return Effect.fail(
      new ComputerControlError({
        code: "OUTSIDE_WORK_LIMITED",
        detail: outsideComputerDetail(caller.outsideLimit),
        retryable: false,
      }),
    );
  }
  return Effect.void;
};

export const CHROME_TAB_QUICK_START =
  "Drive only this approved tab using its grantId with chrome_snapshot (pass refs and the latest snapshot's documentGeneration as expectedGeneration to actions), chrome_screenshot, chrome_navigate (same origin only; use chrome_open_tab for another origin), chrome_status, chrome_click, chrome_type, chrome_press, chrome_scroll, and chrome_select. Call chrome_release before ending your turn when finished unless the user asks you to keep watching the tab.";

export const COMPUTER_APPS_QUICK_START =
  "Inspect an approved window with computer_snapshot (pass ocr: true for canvas or PDF apps) or computer_screenshot, then act with computer_click, computer_type, computer_press, computer_drag, computer_scroll, and computer_app. Prefer element refs from snapshots so actions run in the background without moving the user's cursor. If a call returns USER_TOOK_CONTROL or OUTCOME_UNKNOWN, stop and inspect before retrying.";

const registerComputerTools = Effect.fn("McpComputerServer.registerComputerTools")(function* () {
  const server = yield* McpServer.McpServer;
  const computer = yield* ComputerControlService;
  const validationErrors = new WeakSet<McpSchema.CallToolResult>();

  const callerOf = (fiber: { readonly context: Context.Context<never> }) =>
    Context.getUnsafe(
      fiber.context as Context.Context<McpComputerInvocation>,
      McpComputerInvocation,
    );

  const badArguments = (error: unknown) => {
    const result = textResult(
      `The arguments do not fit the tool's schema: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
    validationErrors.add(result);
    return result;
  };

  const jsonHandler = <A>(
    schema: Schema.Top & { readonly Type: A },
    run: (
      caller: McpInvocationScope,
      input: A,
    ) => Effect.Effect<Record<string, unknown>, ComputerControlError>,
  ) => {
    const decode = Schema.decodeUnknownEffect(schema as Schema.Decoder<A, never>);
    return (caller: McpInvocationScope, payload: unknown) =>
      checkCallerAccess(caller).pipe(
        Effect.andThen(
          decode(payload ?? {}).pipe(
            Effect.matchEffect({
              onFailure: (err) =>
                Effect.succeed(
                  badArguments(
                    Object.is(schema, ComputerTypeToolInput) ||
                      Object.is(schema, WindowsActionInputs.type)
                      ? "Invalid field arguments."
                      : err,
                  ),
                ),
              onSuccess: (input) =>
                run(caller, input).pipe(
                  Effect.map((result) =>
                    textResult(JSON.stringify(result, null, 2), false, result),
                  ),
                  Effect.catchCause(failureResult),
                ),
            }),
          ),
        ),
        Effect.catchCause(failureResult),
      );
  };

  const decodeComputerScreenshot = Schema.decodeUnknownEffect(ComputerScreenshotToolInput);
  const decodeChromeScreenshot = Schema.decodeUnknownEffect(ChromeScreenshotToolInput);

  const windows = readWindowsTools(computer) !== undefined;
  const handlers: Record<
    string,
    (caller: McpInvocationScope, payload: unknown) => Effect.Effect<McpSchema.CallToolResult>
  > = {
    [COMPUTER_APPS_TOOL_NAME]: jsonHandler(
      windows ? WindowsAppsToolInput : ComputerAppsToolInput,
      (caller, input) =>
        computer.listApps(caller, input).pipe(
          Effect.map((result) => ({
            ...result,
            quickStart: readWindowsTools(computer)
              ? "Pass bundleId and pid to computer_snapshot or computer_screenshot. Use a listed windowId or omit it for the picker. Reuse the windowId and grantId across approved operations."
              : COMPUTER_APPS_QUICK_START,
          })),
        ),
    ),
    [COMPUTER_SNAPSHOT_TOOL_NAME]: jsonHandler(ComputerSnapshotToolInput, (caller, input) =>
      computer.snapshotWindow(caller, input),
    ),
    [COMPUTER_SCREENSHOT_TOOL_NAME]: (caller, payload) =>
      checkCallerAccess(caller).pipe(
        Effect.andThen(
          decodeComputerScreenshot(payload ?? {}).pipe(
            Effect.matchEffect({
              onFailure: (err) => Effect.succeed(badArguments(err)),
              onSuccess: (input) =>
                computer.screenshotWindow(caller, input).pipe(
                  Effect.map((shot) =>
                    imageResult({
                      label: shot.grantId
                        ? `Window ${shot.windowId}, grant ${shot.grantId}${shot.frameId ? ", frame " + shot.frameId : ""}`
                        : `Window screenshot of ${input.bundleId} (window ${input.windowId})`,
                      ...(shot.grantId
                        ? {
                            extra: {
                              windowId: shot.windowId,
                              grantId: shot.grantId,
                              ...(shot.frameId ? { frameId: shot.frameId } : {}),
                            },
                          }
                        : {}),
                      ...shot,
                    }),
                  ),
                  Effect.catchCause(failureResult),
                ),
            }),
          ),
        ),
        Effect.catchCause(failureResult),
      ),
    [COMPUTER_CLICK_TOOL_NAME]: jsonHandler(ComputerClickToolInput, (caller, input) => {
      const { bundleId, reason, ...params } = input;
      return computer.runComputerAction(caller, "click", { bundleId, reason, params });
    }),
    [COMPUTER_TYPE_TOOL_NAME]: jsonHandler(ComputerTypeToolInput, (caller, input) => {
      const { bundleId, reason, ...params } = input;
      return computer.runComputerAction(caller, "type", { bundleId, reason, params });
    }),
    [COMPUTER_PRESS_TOOL_NAME]: jsonHandler(ComputerPressToolInput, (caller, input) => {
      const { bundleId, reason, ...params } = input;
      return computer.runComputerAction(caller, "press", { bundleId, reason, params });
    }),
    [COMPUTER_DRAG_TOOL_NAME]: jsonHandler(ComputerDragToolInput, (caller, input) => {
      const { bundleId, reason, from, to, ...rest } = input;
      return computer.runComputerAction(caller, "drag", {
        bundleId,
        reason,
        params: {
          ...rest,
          fromPoint: from,
          toPoint: to,
        },
      });
    }),
    [COMPUTER_SCROLL_TOOL_NAME]: jsonHandler(ComputerScrollToolInput, (caller, input) => {
      const { bundleId, reason, ...params } = input;
      return computer.runComputerAction(caller, "scroll", { bundleId, reason, params });
    }),
    [COMPUTER_APP_TOOL_NAME]: jsonHandler(ComputerAppToolInput, (caller, input) => {
      const { bundleId, reason, x, y, width, height, ...rest } = input;
      const hasBounds =
        x !== undefined || y !== undefined || width !== undefined || height !== undefined;
      return computer.runComputerAction(caller, "app", {
        bundleId,
        reason,
        params: {
          ...rest,
          ...(hasBounds
            ? {
                bounds: {
                  ...(x !== undefined ? { x } : {}),
                  ...(y !== undefined ? { y } : {}),
                  ...(width !== undefined ? { width } : {}),
                  ...(height !== undefined ? { height } : {}),
                },
              }
            : {}),
        },
      });
    }),

    // Real Chrome tab tools
    [CHROME_CONNECT_TOOL_NAME]: jsonHandler(ChromeConnectToolInput, (caller, input) =>
      computer.connectChromeTab(caller, input).pipe(
        Effect.map((result) => ({
          ...result,
          quickStart: CHROME_TAB_QUICK_START,
        })),
      ),
    ),
    [CHROME_OPEN_TAB_TOOL_NAME]: jsonHandler(ChromeOpenTabToolInput, (caller, input) =>
      computer.openChromeTab(caller, input).pipe(
        Effect.map((result) => ({
          ...result,
          quickStart: CHROME_TAB_QUICK_START,
        })),
      ),
    ),
    [CHROME_NAVIGATE_TOOL_NAME]: jsonHandler(ChromeNavigateToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "navigate",
        url: input.url,
      }),
    ),
    [CHROME_STATUS_TOOL_NAME]: jsonHandler(ChromeStatusToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, { op: "status" }),
    ),
    [CHROME_SNAPSHOT_TOOL_NAME]: jsonHandler(ChromeSnapshotToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "snapshot",
        ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
        ...(input.selector !== undefined ? { selector: input.selector } : {}),
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
      }),
    ),
    [CHROME_SCREENSHOT_TOOL_NAME]: (caller, payload) =>
      checkCallerAccess(caller).pipe(
        Effect.andThen(
          decodeChromeScreenshot(payload ?? {}).pipe(
            Effect.matchEffect({
              onFailure: (err) => Effect.succeed(badArguments(err)),
              onSuccess: (input) =>
                computer.invokeChromeOp(caller, input.grantId, { op: "screenshot" }).pipe(
                  Effect.map((shot) =>
                    imageResult({
                      label: `Real Chrome tab screenshot (${input.grantId})`,
                      mimeType: typeof shot.mimeType === "string" ? shot.mimeType : "image/png",
                      base64: typeof shot.base64 === "string" ? shot.base64 : "",
                      width: typeof shot.width === "number" ? shot.width : 1,
                      height: typeof shot.height === "number" ? shot.height : 1,
                      logicalWidth: typeof shot.logicalWidth === "number" ? shot.logicalWidth : 1,
                      logicalHeight:
                        typeof shot.logicalHeight === "number" ? shot.logicalHeight : 1,
                      scale: typeof shot.scale === "number" ? shot.scale : 1,
                      extra: {
                        ...(typeof shot.documentGeneration === "number"
                          ? { documentGeneration: shot.documentGeneration }
                          : {}),
                        ...(typeof shot.grantId === "string" ? { grantId: shot.grantId } : {}),
                        ...(typeof shot.origin === "string" ? { origin: shot.origin } : {}),
                      },
                    }),
                  ),
                  Effect.catchCause(failureResult),
                ),
            }),
          ),
        ),
        Effect.catchCause(failureResult),
      ),
    [CHROME_CLICK_TOOL_NAME]: jsonHandler(ChromeClickToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "click",
        ref: input.ref,
        expectedGeneration: input.expectedGeneration,
        ...(input.doubleClick !== undefined ? { doubleClick: input.doubleClick } : {}),
      }),
    ),
    [CHROME_TYPE_TOOL_NAME]: jsonHandler(ChromeTypeToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "type",
        ref: input.ref,
        text: input.text,
        expectedGeneration: input.expectedGeneration,
        ...(input.clear !== undefined ? { clear: input.clear } : {}),
        ...(input.submit !== undefined ? { submit: input.submit } : {}),
      }),
    ),
    [CHROME_PRESS_TOOL_NAME]: jsonHandler(ChromePressToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "press",
        key: input.key,
        ...(input.modifiers !== undefined ? { modifiers: input.modifiers } : {}),
        ...(input.expectedGeneration !== undefined
          ? { expectedGeneration: input.expectedGeneration }
          : {}),
      }),
    ),
    [CHROME_SCROLL_TOOL_NAME]: jsonHandler(ChromeScrollToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "scroll",
        ...(input.deltaX !== undefined ? { deltaX: input.deltaX } : {}),
        ...(input.deltaY !== undefined ? { deltaY: input.deltaY } : {}),
        ...(input.expectedGeneration !== undefined
          ? { expectedGeneration: input.expectedGeneration }
          : {}),
      }),
    ),
    [CHROME_SELECT_TOOL_NAME]: jsonHandler(ChromeSelectToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "select",
        ref: input.ref,
        values: input.values,
        expectedGeneration: input.expectedGeneration,
      }),
    ),
    [CHROME_RELEASE_TOOL_NAME]: jsonHandler(ChromeReleaseToolInput, (caller, input) =>
      computer.invokeChromeOp(caller, input.grantId, {
        op: "release",
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      }),
    ),
  };

  const toolCallCounter = yield* makeDailyAnalyticsCounter<{
    readonly tool: string;
    readonly outcome: "ok" | "error" | "validation_error";
  }>({
    event: "computer.tool_calls",
    keyOf: ({ tool, outcome }) => `${tool}\u0000${outcome}`,
  });

  if (windows)
    for (const [name, schema] of Object.entries(WindowsActionInputs)) {
      const action = name as keyof typeof WindowsActionInputs;
      handlers["computer_" + name] = jsonHandler(schema, (caller, input) => {
        const { bundleId, ...params } = input;
        return computer.runComputerAction(caller, action, { bundleId, params });
      });
    }
  const launch = jsonHandler(WindowsLaunchInput, (caller, input) =>
    computer.launchWindowsApp(caller, input),
  );
  const validCall = (name: string, payload: unknown) => {
    const flags = readWindowsTools(computer);
    if (!flags) return true;
    const args = (payload ?? {}) as Record<string, unknown>;
    if (name === COMPUTER_APPS_TOOL_NAME)
      return (
        (flags.launch || (args.includeInstalled === undefined && args.query === undefined)) &&
        (typeof args.query !== "string" || args.query.length <= 128)
      );
    if (name === COMPUTER_APP_TOOL_NAME && args.action === "launch")
      return (
        flags.launch && Object.keys(args).every((k) => ["action", "launchId", "reason"].includes(k))
      );
    if (name === COMPUTER_APP_TOOL_NAME && args.action === "menu" && !flags.interaction)
      return false;
    const action = name.slice("computer_".length);
    return (
      !Object.hasOwn(WindowsActionInputs, action) ||
      (args.launchId === undefined && validWindowsAction(action, args, flags.foreground))
    );
  };
  for (const tool of windows
    ? computerToolsForPlatform("win32", {
        browser: true,
        inspection: true,
        interaction: true,
        foreground: true,
        launch: true,
      })
    : COMPUTER_TOOLS) {
    if (!windows && !computer.supportsNativeApps && !tool.name.startsWith("chrome_")) continue;
    const enabled = () => {
      if (!windows) return true;
      const flags = readWindowsTools(computer);
      return flags !== undefined && enabledWindowsTool(tool.name, flags);
    };
    const handler = handlers[tool.name]!;
    const handle = (caller: McpInvocationScope, payload: unknown) =>
      windows &&
      tool.name === COMPUTER_APP_TOOL_NAME &&
      (payload as { action?: unknown } | null)?.action === "launch"
        ? launch(caller, payload)
        : handler(caller, payload);
    yield* server.addTool({
      tool: describe(tool),
      annotations: windows
        ? Context.add(tool.annotations, McpSchema.EnabledWhen, enabled)
        : tool.annotations,
      handle: (payload) =>
        windows && !validCall(tool.name, payload)
          ? Effect.succeed(
              textResult("Unsupported Windows action.", true, {
                code: "UNSUPPORTED_ACTION",
                retryable: false,
              }),
            )
          : !enabled()
            ? Effect.succeed(
                textResult("Access disabled. Do not retry through another tool.", true),
              )
            : Effect.withFiber((fiber) =>
                handle(callerOf(fiber), payload).pipe(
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

export const COMPUTER_MCP_SERVER_INSTRUCTIONS =
  "Default to threadlines_browser for all web work, including external sites. Use chrome_* only when the user asks for their real browser, refers to an open tab there, or hits a login, passkey, or extension block in threadlines_browser. Use computer_* for native desktop apps only. Use only listed tools. Reuse a Windows window grant for its approved operations. Foreground input requires explicit mode=foreground. Never work around denied or revoked access with another tool.";

export const layer = Layer.fresh(
  Layer.effectDiscard(registerComputerTools()).pipe(
    Layer.provideMerge(
      McpServer.layerHttp({
        name: "threadlines-computer",
        version: "1",
        path: MCP_COMPUTER_ROUTE_PATH,
        instructions: COMPUTER_MCP_SERVER_INSTRUCTIONS,
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(Layer.provide(AuthenticationLive)),
    ),
  ),
);
