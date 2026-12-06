/**
 * Thread-scoped MCP elicitation bridge for providers whose ACP server does not
 * forward MCP `elicitation/create` requests to the ACP client (notably
 * Antigravity `agy acp` 1.5, which converts MCP elicitations into plain
 * allow/deny permission prompts and fails with empty JSON content).
 *
 * Interactive ACP sessions register their `requestUserInput`-backed elicitation
 * handler keyed by `(sessionKey, generation)` when the session starts and
 * unregister it when the session stops. The loopback `POST /mcp/elicitation`
 * route authenticates the caller with the same session-scoped bearer token
 * minted by `mcpSessionRegistry` (so no process can prompt another thread, and
 * side runtimes are always declined).
 *
 * @module mcp/McpElicitationBroker
 */
import type { ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Schema from "effect/Schema";

import { readBearerToken, unauthorizedMcpResponse } from "./McpHttpServer.ts";
import { mcpSessionRegistry } from "./McpSessionRegistry.ts";

/** Loopback route path for session-scoped MCP elicitation prompts. */
export const MCP_ELICITATION_ROUTE_PATH = "/mcp/elicitation";

export function mcpElicitationEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${MCP_ELICITATION_ROUTE_PATH}`;
}

export interface McpElicitationBrokerRequest {
  readonly serverName: string;
  readonly mode?: string | null | undefined;
  readonly message: string;
  readonly url?: string | null | undefined;
  readonly requestedSchema?: unknown;
}

export type McpElicitationBrokerResponse =
  | { readonly action: "accept"; readonly content?: Schema.Json | undefined }
  | { readonly action: "decline" | "cancel" };

export type McpElicitationHandler = (
  request: McpElicitationBrokerRequest,
) => Effect.Effect<McpElicitationBrokerResponse>;

export interface McpElicitationBrokerShape {
  readonly register: (
    sessionKey: ThreadId,
    generation: number,
    handler: McpElicitationHandler,
  ) => Effect.Effect<void>;
  readonly unregister: (sessionKey: ThreadId, generation: number) => Effect.Effect<void>;
  readonly elicit: (
    sessionKey: ThreadId,
    generation: number,
    request: McpElicitationBrokerRequest,
  ) => Effect.Effect<McpElicitationBrokerResponse>;
}

const brokerKey = (sessionKey: ThreadId, generation: number) => `${sessionKey}\0${generation}`;

export const makeMcpElicitationBroker = (): McpElicitationBrokerShape => {
  const handlers = new Map<string, McpElicitationHandler>();

  return {
    register: (sessionKey, generation, handler) =>
      Effect.sync(() => {
        handlers.set(brokerKey(sessionKey, generation), handler);
      }),
    unregister: (sessionKey, generation) =>
      Effect.sync(() => {
        handlers.delete(brokerKey(sessionKey, generation));
      }),
    elicit: (sessionKey, generation, request) =>
      Effect.suspend(() => {
        const handler = handlers.get(brokerKey(sessionKey, generation));
        if (handler === undefined) {
          return Effect.succeed({ action: "decline" as const });
        }
        return handler(request);
      }),
  };
};

/** Process-wide broker mirroring `mcpSessionRegistry`. */
export const mcpElicitationBroker = makeMcpElicitationBroker();

const ElicitationHttpBody = Schema.Struct({
  serverName: Schema.String,
  params: Schema.Struct({
    mode: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    message: Schema.String,
    url: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
    requestedSchema: Schema.optionalKey(Schema.Unknown),
  }),
});

const decodeElicitationHttpBody = Schema.decodeUnknownOption(ElicitationHttpBody);

/**
 * Loopback HTTP route (`POST /mcp/elicitation`) serving the stdio MCP
 * elicitation proxy for interactive provider sessions.
 */
export const mcpElicitationRouteLayer = HttpRouter.add(
  "POST",
  MCP_ELICITATION_ROUTE_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = readBearerToken(request);
    const scope = token.length > 0 ? yield* mcpSessionRegistry.resolve(token) : null;
    if (scope === null) {
      return unauthorizedMcpResponse;
    }
    // Side runtimes never prompt the user.
    if (scope.side !== undefined) {
      return HttpServerResponse.jsonUnsafe(
        { action: "decline" },
        { headers: { "cache-control": "no-store" } },
      );
    }

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
    const decoded = decodeElicitationHttpBody(rawBody);
    if (decoded._tag === "None") {
      return HttpServerResponse.jsonUnsafe(
        { error: "invalid_request", message: "Invalid MCP elicitation request payload." },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }

    const serverName = decoded.value.serverName.trim() || "MCP server";
    const result = yield* mcpElicitationBroker.elicit(scope.sessionKey, scope.generation, {
      serverName,
      message: decoded.value.params.message,
      ...(decoded.value.params.mode !== undefined ? { mode: decoded.value.params.mode } : {}),
      ...(decoded.value.params.url !== undefined ? { url: decoded.value.params.url } : {}),
      ...(decoded.value.params.requestedSchema !== undefined
        ? { requestedSchema: decoded.value.params.requestedSchema }
        : {}),
    });

    return HttpServerResponse.jsonUnsafe(result, {
      headers: { "cache-control": "no-store" },
    });
  }),
);
