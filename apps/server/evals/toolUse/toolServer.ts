/**
 * The tool endpoints an eval's agent talks to: production's room and browser
 * MCP endpoints (same tool list, descriptions, per-runtime filtering and
 * sign-in check against the shared credential registry) with canned handlers.
 * Agent pages and command requests are off in evals, so their endpoints and
 * instructions are both absent.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { RuntimeMode } from "@threadlines/contracts";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer } from "effect/http";

import * as McpComputerServer from "../../src/mcp/McpComputerServer.ts";
import * as McpHttpServer from "../../src/mcp/McpHttpServer.ts";
import * as McpPagesServer from "../../src/mcp/McpPagesServer.ts";
import * as McpRoomServer from "../../src/mcp/McpRoomServer.ts";
import { ProjectionSnapshotQuery } from "../../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import type { PreviewAutomationBroker } from "../../src/preview/PreviewAutomationBroker.ts";
import { ServerSettingsService } from "../../src/serverSettings.ts";
import {
  makeCannedPagesLayer,
  makeCannedRoomHandlers,
  makeCannedBrowserHandlers,
  makeCannedComputerLayer,
  type CannedAnswers,
  type RenderPage,
  type ToolCall,
} from "./cannedTools.ts";

export interface EvalToolServer {
  readonly port: number;
  /** Every tool call the agent made, in order. */
  readonly calls: ReadonlyArray<ToolCall>;
  readonly close: () => Promise<void>;
}

/** A tool as `tools/list` gives it. */
export interface ListedTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: {
    readonly properties?: Readonly<Record<string, { readonly description?: string }>>;
  };
}

export interface EvalToolServerInput {
  readonly answers?: CannedAnswers | (() => CannedAnswers);
  readonly renderPage?: RenderPage;
  /** Real pages behind the browser tools; absent, they answer with canned ones. */
  readonly browserPanel?: Layer.Layer<PreviewAutomationBroker>;
  /** Rewrites each tool's description on its way to the agent. */
  readonly toolText?: (tool: ListedTool) => ListedTool;
  /** The eval thread's access: a thread it starts gets at most this. */
  readonly runtimeMode: RuntimeMode;
  readonly serverSettings: Parameters<typeof ServerSettingsService.layerTest>[0];
}

/**
 * Longer than any run. At node's 5 seconds, a call an agent makes just as its
 * idle connection closes fails, which says nothing about the agent.
 */
const KEEP_ALIVE = { keepAliveTimeout: 60 * 60_000 };

/** Stands before the tool server and changes only what `tools/list` answers. */
function startToolTextProxy(
  target: number,
  toolText: (tool: ListedTool) => ListedTool,
): Promise<http.Server> {
  const edit = (body: string) => {
    const message = JSON.parse(body) as { result?: { tools?: ReadonlyArray<ListedTool> } };
    if (message.result?.tools !== undefined) {
      message.result = { ...message.result, tools: message.result.tools.map(toolText) };
    }
    return JSON.stringify(message);
  };
  const proxy = http.createServer(KEEP_ALIVE, (request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const lists = body.includes('"tools/list"');
      const forwarded = http.request(
        {
          host: "127.0.0.1",
          port: target,
          path: request.url,
          method: request.method,
          headers: request.headers,
        },
        (answer) => {
          if (!lists) {
            response.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(response);
            return;
          }
          const parts: Array<Buffer> = [];
          answer.on("data", (chunk: Buffer) => parts.push(chunk));
          answer.on("end", () => {
            const text = Buffer.concat(parts).toString();
            const edited = String(answer.headers["content-type"]).includes("event-stream")
              ? text.replace(/^data: (.*)$/gm, (_, data: string) => `data: ${edit(data)}`)
              : edit(text);
            const { "content-length": _length, ...headers } = answer.headers;
            response.writeHead(answer.statusCode ?? 502, headers);
            response.end(edited);
          });
        },
      );
      forwarded.on("error", () => response.destroy());
      response.on("close", () => forwarded.destroy());
      forwarded.end(body);
    });
  });
  return new Promise((resolve) => proxy.listen(0, "127.0.0.1", () => resolve(proxy)));
}

export async function startEvalToolServer(input: EvalToolServerInput): Promise<EvalToolServer> {
  const calls: Array<ToolCall> = [];
  const routes = Layer.mergeAll(
    McpRoomServer.makeLayer(
      makeCannedRoomHandlers(calls, input.answers, { runtimeMode: input.runtimeMode }),
    ),
    input.browserPanel === undefined
      ? McpHttpServer.makeLayer(makeCannedBrowserHandlers(calls))
      : McpHttpServer.layer.pipe(Layer.provide(input.browserPanel)),
    McpComputerServer.layer.pipe(Layer.provide(makeCannedComputerLayer(calls))),
    McpPagesServer.layer.pipe(Layer.provide(makeCannedPagesLayer(calls, input.renderPage))),
  );
  const layer = HttpRouter.serve(routes, { disableLogger: true }).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => http.createServer(KEEP_ALIVE), { host: "127.0.0.1", port: 0 }),
    ),
    Layer.provide(ServerSettingsService.layerTest(input.serverSettings)),
    // Read to limit an outside agent's credential; an eval's agent has none,
    // and its thread no outside work.
    Layer.provide(
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadShellById: () => Effect.succeed(Option.none()),
        getThreadDetailById: () => Effect.succeed(Option.none()),
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(layer);
  const address = await runtime.runPromise(
    Effect.map(Effect.service(HttpServer.HttpServer), (server) => server.address),
  );
  if (address._tag === "UnixPathAddress") throw new Error("The eval tool server has no TCP port.");
  if (input.toolText === undefined) {
    return { port: address.port, calls, close: () => runtime.dispose() };
  }
  const proxy = await startToolTextProxy(address.port, input.toolText);
  return {
    port: (proxy.address() as AddressInfo).port,
    calls,
    close: async () => {
      proxy.closeAllConnections();
      proxy.close();
      await runtime.dispose();
    },
  };
}
