/**
 * Loopback HTTP route (`POST /internal/agent-git-guard`) used by the Pi
 * extension's `tool_call` hook so Pi evaluates live Agent Git rules through the
 * exact same parser, server settings, and thread-scope lookup as Claude Code.
 *
 * Authenticated with the session's `McpSessionRegistry` bearer token.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { readBearerToken, unauthorizedMcpResponse } from "../mcp/McpHttpServer.ts";
import { mcpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import { agentGitGuardLookup, defaultShellDialectForPlatform } from "./agentGitGuardLookup.ts";

export const AGENT_GIT_GUARD_ROUTE_PATH = "/internal/agent-git-guard";

const AgentGitGuardRequestBody = Schema.Struct({
  command: Schema.String,
  dialect: Schema.optionalKey(Schema.Literals(["posix", "powershell"])),
});

const decodeBody = Schema.decodeUnknownOption(AgentGitGuardRequestBody);

export function agentGitGuardEndpointUrl(port: number): string {
  return `http://127.0.0.1:${port}${AGENT_GIT_GUARD_ROUTE_PATH}`;
}

export const agentGitGuardRouteLayer = HttpRouter.add(
  "POST",
  AGENT_GIT_GUARD_ROUTE_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = readBearerToken(request);
    const scope = token.length > 0 ? yield* mcpSessionRegistry.resolve(token) : null;
    if (scope === null) {
      return unauthorizedMcpResponse;
    }

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined));
    const decoded = decodeBody(rawBody);
    if (decoded._tag === "None") {
      return HttpServerResponse.jsonUnsafe(
        { allowed: false, reason: "Invalid Agent Git guard request payload." },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }

    const verdict = yield* agentGitGuardLookup.checkCommand({
      sessionKey: scope.sessionKey,
      command: decoded.value.command,
      dialect: decoded.value.dialect ?? defaultShellDialectForPlatform(),
    });

    return HttpServerResponse.jsonUnsafe(
      verdict.allowed
        ? { allowed: true }
        : {
            allowed: false,
            rule: verdict.rule,
            reason: verdict.reason,
          },
      { headers: { "cache-control": "no-store" } },
    );
  }),
);
