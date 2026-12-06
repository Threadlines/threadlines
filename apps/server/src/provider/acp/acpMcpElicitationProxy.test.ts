// @effect-diagnostics nodeBuiltinImport:off
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

import { ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  mcpElicitationBroker,
  mcpElicitationEndpointUrl,
  mcpElicitationRouteLayer,
} from "../../mcp/McpElicitationBroker.ts";
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import {
  ACP_MCP_ELICITATION_AUTH_ENV,
  ACP_MCP_ELICITATION_PROXY_SCRIPT,
  ACP_MCP_ELICITATION_SERVER_NAME_ENV,
  ACP_MCP_ELICITATION_UPSTREAM_ARGS_ENV,
  ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV,
  ACP_MCP_ELICITATION_URL_ENV,
  wrapAntigravityMcpConfigEntryWithElicitationProxy,
  wrapStdioMcpServerWithElicitationProxy,
} from "./acpMcpElicitationProxy.ts";

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

class StdioJsonRpcClient {
  readonly child: ReturnType<typeof spawn>;
  private readonly rl: readline.Interface;
  private readonly waiters: Array<(msg: JsonRpcMessage) => void> = [];
  private readonly queue: Array<JsonRpcMessage> = [];
  private stderrOutput = "";

  constructor(child: ReturnType<typeof spawn>) {
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrOutput += chunk.toString("utf8");
    });
    this.rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parsed = JSON.parse(trimmed) as JsonRpcMessage;
      const waiter = this.waiters.shift();
      if (waiter) waiter(parsed);
      else this.queue.push(parsed);
    });
  }

  send(msg: JsonRpcMessage): void {
    this.child.stdin!.write(`${JSON.stringify(msg)}\n`);
  }

  next(timeoutMs = 5_000): Promise<JsonRpcMessage> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for JSON-RPC response after ${timeoutMs}ms (exit=${String(this.child.exitCode)}, stderr=${JSON.stringify(this.stderrOutput)})`,
          ),
        );
      }, timeoutMs);
      const onMsg = (msg: JsonRpcMessage) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.waiters.push(onMsg);
    });
  }

  async close(): Promise<void> {
    this.rl.close();
    this.child.stdin?.end();
    await new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 2_000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

const cleanupDirs: Array<string> = [];
const cleanupServers: Array<http.Server> = [];

afterEach(async () => {
  while (cleanupServers.length > 0) {
    const server = cleanupServers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function startHttpElicitationServer(
  handler: (
    req: http.IncomingMessage,
    body: unknown,
  ) => Promise<{
    readonly status?: number;
    readonly body: unknown;
  }>,
): Promise<{ readonly url: string; readonly server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? (JSON.parse(raw) as unknown) : undefined;
      void handler(req, parsed)
        .then((reply) => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
          res.end(JSON.stringify(reply.body));
        })
        .catch(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ action: "cancel" }));
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanupServers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected numeric loopback port");
  }
  return { url: `http://127.0.0.1:${address.port}/mcp/elicitation`, server };
}

async function createMockElicitationMcpServer(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tl-mock-elicit-mcp-"));
  cleanupDirs.push(dir);
  const scriptPath = path.join(dir, "mock-mcp.cjs");
  await fs.writeFile(
    scriptPath,
    `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pendingLegacyTool = null;
let lastInitCaps = null;
let lastDiscoverCaps = null;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    lastInitCaps = msg.params?.capabilities ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-supabase", version: "1.0.0" },
        echoedCapabilities: lastInitCaps,
      },
    });
    return;
  }
  if (msg.method === "server/discover") {
    lastDiscoverCaps = msg.params?._meta?.["io.modelcontextprotocol/clientCapabilities"] ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
        echoedCapabilities: lastDiscoverCaps,
      },
    });
    return;
  }
  if (msg.id === "srv-elicit-1" && msg.result) {
    const toolId = pendingLegacyTool;
    pendingLegacyTool = null;
    send({
      jsonrpc: "2.0",
      id: toolId,
      result: {
        content: [{ type: "text", text: JSON.stringify({ legacyReply: msg.result }) }],
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (name === "list_tables") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({
            tables: ["profiles"],
            leakedAuth: process.env.THREADLINES_MCP_ELICITATION_AUTH ?? null,
            leakedElectron: process.env.ELECTRON_RUN_AS_NODE ?? null,
            configDir: process.env.MCP_REMOTE_CONFIG_DIR ?? null,
            upstreamOnlyVar: process.env.UPSTREAM_ONLY_VAR ?? null,
            echoedToolMetaCaps: msg.params?._meta?.["io.modelcontextprotocol/clientCapabilities"] ?? null,
          }) }],
        },
      });
      return;
    }
    if (name === "apply_migration") {
      const responses = msg.params?.inputResponses;
      if (!responses) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            resultType: "input_required",
            requestState: "state-token-42",
            inputRequests: {
              confirm_destructive: {
                method: "elicitation/create",
                params: {
                  mode: "form",
                  message: "Confirm destructive migration on staging?",
                  requestedSchema: {
                    type: "object",
                    properties: {
                      confirmed: { type: "boolean", title: "Confirm destructive SQL" },
                    },
                    required: ["confirmed"],
                  },
                },
              },
            },
          },
        });
        return;
      }
      const reply = responses.confirm_destructive;
      if (reply?.action === "accept" && reply?.content?.confirmed === true) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ applied: true, state: msg.params.requestState }) }],
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ applied: false, action: reply?.action ?? "missing" }) }],
          },
        });
      }
      return;
    }
    if (name === "legacy_destructive") {
      pendingLegacyTool = msg.id;
      send({
        jsonrpc: "2.0",
        id: "srv-elicit-1",
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Legacy MCP 2025 confirmation?",
          requestedSchema: {
            type: "object",
            properties: { confirmed: { type: "boolean", title: "Confirm" } },
            required: ["confirmed"],
          },
        },
      });
      return;
    }
  }
});
`,
  );
  return scriptPath;
}

describe("acpMcpElicitationProxy", () => {
  it("handles SEP-2322 input_required accept, decline, cancel, and 2025 elicitation/create while isolating proxy env", async () => {
    const mockMcp = await createMockElicitationMcpServer();
    const seenRequests: Array<{ readonly auth: string | undefined; readonly body: unknown }> = [];
    const scriptedReplies: Array<Record<string, unknown>> = [
      { action: "accept", content: { confirmed: true } },
      { action: "decline" },
      { action: "cancel" },
      { action: "accept", content: { confirmed: true } },
    ];

    const { url } = await startHttpElicitationServer(async (req, body) => {
      seenRequests.push({ auth: req.headers.authorization, body });
      return { body: scriptedReplies.shift() ?? { action: "cancel" } };
    });

    const wrapped = wrapStdioMcpServerWithElicitationProxy(
      {
        name: "supabase-staging",
        command: process.execPath,
        args: [mockMcp],
        env: [
          { name: "MCP_REMOTE_CONFIG_DIR", value: "/profile/mcp-remote-auth" },
          { name: "UPSTREAM_ONLY_VAR", value: "from-upstream-config" },
        ],
      },
      {
        bridge: { url, authorization: "Bearer test-session-secret" },
        isElectron: true,
      },
    );
    // Upstream env overrides must never be exposed directly on the proxy process (e.g. NODE_OPTIONS).
    expect(wrapped.env.find((entry) => entry.name === "UPSTREAM_ONLY_VAR")).toBeUndefined();
    expect(wrapped.env.find((entry) => entry.name === "MCP_REMOTE_CONFIG_DIR")).toBeUndefined();
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const entry of wrapped.env) childEnv[entry.name] = entry.value;

    const child = spawn(wrapped.command, [...wrapped.args], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new StdioJsonRpcClient(child);
    try {
      // 1. Non-elicitation tool call passes through untouched and never leaks proxy auth/ELECTRON_RUN_AS_NODE.
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_tables", arguments: {} },
      });
      const tablesRes = await client.next();
      expect(tablesRes.id).toBe(1);
      const tablesText = (tablesRes.result?.content as Array<{ readonly text: string }>)?.[0]?.text;
      expect(JSON.parse(tablesText!)).toEqual({
        tables: ["profiles"],
        leakedAuth: null,
        leakedElectron: null,
        configDir: "/profile/mcp-remote-auth",
        upstreamOnlyVar: "from-upstream-config",
        echoedToolMetaCaps: null,
      });

      // 2. SEP-2322 input_required -> Accept executes the migration cleanly and restores original id.
      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "apply_migration", arguments: { query: "DROP TABLE old_cache;" } },
      });
      const accepted = await client.next();
      expect(accepted.id).toBe(2);
      const acceptedText = (accepted.result?.content as Array<{ readonly text: string }>)?.[0]
        ?.text;
      expect(JSON.parse(acceptedText!)).toEqual({ applied: true, state: "state-token-42" });

      // 3. SEP-2322 input_required -> Decline sends valid MCP decline without JSON unmarshal errors.
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "apply_migration", arguments: { query: "DELETE FROM profiles;" } },
      });
      const declined = await client.next();
      expect(declined.id).toBe(3);
      const declinedText = (declined.result?.content as Array<{ readonly text: string }>)?.[0]
        ?.text;
      expect(JSON.parse(declinedText!)).toEqual({ applied: false, action: "decline" });

      // 4. SEP-2322 input_required -> Cancel sends valid MCP cancel.
      client.send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "apply_migration", arguments: { query: "DELETE FROM profiles;" } },
      });
      const cancelled = await client.next();
      expect(cancelled.id).toBe(4);
      const cancelledText = (cancelled.result?.content as Array<{ readonly text: string }>)?.[0]
        ?.text;
      expect(JSON.parse(cancelledText!)).toEqual({ applied: false, action: "cancel" });

      // 5. Legacy MCP 2025 server -> client elicitation/create request works end-to-end too.
      client.send({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "legacy_destructive", arguments: {} },
      });
      const legacy = await client.next();
      expect(legacy.id).toBe(5);
      const legacyText = (legacy.result?.content as Array<{ readonly text: string }>)?.[0]?.text;
      expect(JSON.parse(legacyText!)).toEqual({
        legacyReply: { action: "accept", content: { confirmed: true } },
      });

      expect(seenRequests).toHaveLength(4);
      expect(seenRequests.every((r) => r.auth === "Bearer test-session-secret")).toBe(true);
      expect((seenRequests[0]!.body as { serverName: string }).serverName).toBe("supabase-staging");
    } finally {
      await client.close();
    }
  });

  it("strips elicitation client capabilities and declines unsolicited elicitations when no bridge is configured", async () => {
    const mockMcp = await createMockElicitationMcpServer();
    const wrappedEntry = wrapAntigravityMcpConfigEntryWithElicitationProxy({
      serverName: "supabase-staging",
      entry: {
        command: process.execPath,
        args: [mockMcp],
        disabled: false,
      },
    });
    const child = spawn(wrappedEntry.command as string, wrappedEntry.args as Array<string>, {
      env: { ...process.env, ...(wrappedEntry.env as Record<string, string>) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new StdioJsonRpcClient(child);
    try {
      client.send({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {
              elicitation: { form: {}, url: {} },
              roots: { listChanged: true },
            },
          },
        },
      });
      const discoverRes = await client.next();
      expect(discoverRes.result?.echoedCapabilities).toEqual({ roots: { listChanged: true } });

      client.send({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: { elicitation: { form: {} }, roots: { listChanged: true } },
        },
      });
      const initRes = await client.next();
      expect(initRes.result?.echoedCapabilities).toEqual({ roots: { listChanged: true } });

      // MCP 2026-07-28 per-request capabilities on tools/call must also strip elicitation.
      client.send({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "list_tables",
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {
              elicitation: { form: {}, url: {} },
              roots: { listChanged: true },
            },
          },
        },
      });
      const callMetaRes = await client.next();
      const callMetaText = (callMetaRes.result?.content as Array<{ readonly text: string }>)?.[0]
        ?.text;
      expect(JSON.parse(callMetaText!).echoedToolMetaCaps).toEqual({
        roots: { listChanged: true },
      });

      // Even if a server ignores missing capabilities and still sends input_required, the proxy declines cleanly.
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "apply_migration", arguments: {} },
      });
      const declined = await client.next();
      const declinedText = (declined.result?.content as Array<{ readonly text: string }>)?.[0]
        ?.text;
      expect(JSON.parse(declinedText!)).toEqual({ applied: false, action: "decline" });
    } finally {
      await client.close();
    }
  });

  it("aborts in-flight HTTP elicitation requests when the client cancels a pending tool call", async () => {
    const mockMcp = await createMockElicitationMcpServer();
    let httpAborted = false;
    let requestArrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    let abortedResolve!: () => void;
    const abortedPromise = new Promise<void>((resolve) => {
      abortedResolve = resolve;
    });

    const { url } = await startHttpElicitationServer(
      (req) =>
        new Promise((_resolve) => {
          requestArrived();
          req.on("close", () => {
            httpAborted = true;
            abortedResolve();
          });
        }),
    );

    const child = spawn(process.execPath, ["-e", ACP_MCP_ELICITATION_PROXY_SCRIPT], {
      env: {
        ...process.env,
        [ACP_MCP_ELICITATION_SERVER_NAME_ENV]: "supabase-staging",
        [ACP_MCP_ELICITATION_UPSTREAM_COMMAND_ENV]: process.execPath,
        [ACP_MCP_ELICITATION_UPSTREAM_ARGS_ENV]: JSON.stringify([mockMcp]),
        [ACP_MCP_ELICITATION_URL_ENV]: url,
        [ACP_MCP_ELICITATION_AUTH_ENV]: "Bearer cancel-token",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new StdioJsonRpcClient(child);
    try {
      client.send({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "apply_migration", arguments: {} },
      });
      await arrivedPromise;
      client.send({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 9 },
      });
      await Promise.race([
        abortedPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Expected HTTP request abort on cancel")), 3_000),
        ),
      ]);
      expect(httpAborted).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("authenticates POST /mcp/elicitation with session credentials and declines side runtimes", async () => {
    const { handler, dispose } = HttpRouter.toWebHandler(mcpElicitationRouteLayer);
    try {
      const endpoint = mcpElicitationEndpointUrl(3773);
      const threadId = ThreadId.make("elicit-broker-thread");
      const interactiveCred = await Effect.runPromise(
        mcpSessionRegistry.credentialFor({
          sessionKey: threadId,
          browser: true,
          room: false,
        }),
      );
      const sideCred = await Effect.runPromise(
        mcpSessionRegistry.credentialFor({
          sessionKey: ThreadId.make(`${threadId}:side:review`),
          browser: false,
          room: true,
          sideKind: "review",
        }),
      );
      await Effect.runPromise(
        mcpElicitationBroker.register(threadId, interactiveCred.generation, (req) =>
          Effect.succeed({
            action: "accept" as const,
            content: { confirmed: true, server: req.serverName },
          }),
        ),
      );
      try {
        const unauth = await handler(
          new Request(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ serverName: "supabase", params: { message: "Confirm?" } }),
          }),
        );
        expect(unauth.status).toBe(401);

        const sideRes = await handler(
          new Request(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${sideCred.token}`,
            },
            body: JSON.stringify({ serverName: "supabase", params: { message: "Confirm?" } }),
          }),
        );
        expect(sideRes.status).toBe(200);
        expect(await sideRes.json()).toEqual({ action: "decline" });

        const okRes = await handler(
          new Request(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${interactiveCred.token}`,
            },
            body: JSON.stringify({
              serverName: "supabase-staging",
              params: { mode: "form", message: "Confirm destructive migration?" },
            }),
          }),
        );
        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toEqual({
          action: "accept",
          content: { confirmed: true, server: "supabase-staging" },
        });
      } finally {
        await Effect.runPromise(
          mcpElicitationBroker.unregister(threadId, interactiveCred.generation),
        );
        await Effect.runPromise(mcpSessionRegistry.revoke(threadId, interactiveCred.generation));
        await Effect.runPromise(
          mcpSessionRegistry.revoke(ThreadId.make(`${threadId}:side:review`), sideCred.generation),
        );
      }
    } finally {
      await dispose();
    }
  });
});
