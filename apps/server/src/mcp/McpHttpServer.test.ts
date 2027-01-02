import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import { BROWSER_CLIP_CHUNK_BYTES } from "@threadlines/contracts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  type OrchestrationCommand,
  type ScheduledTask,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { participantSessionKey, sideSessionKey } from "@threadlines/shared/threadParticipants";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import type * as NetAddress from "effect/net/NetAddress";
import * as NodeHttp from "node:http";
import { describe, expect, it, vi } from "vite-plus/test";

import { AssistantAlerts, type AssistantAlertsShape } from "../assistants/AssistantAlerts.ts";
import { CommandRuns } from "../commandRuns/CommandRuns.ts";
import { DeviceService } from "../device/DeviceService.ts";
import { ComputerLinkRepository } from "../links/ComputerLinkRepository.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectContext } from "../projectContext/ProjectContext.ts";
import { ScheduledTasks } from "../scheduled/ScheduledTasks.ts";
import * as PreviewAutomationBroker from "../preview/PreviewAutomationBroker.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ScheduledTasks } from "../scheduled/ScheduledTasks.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  makeSecretScrubber,
  SecretScrubber,
  type SecretScrubberShape,
} from "../secrets/SecretScrubber.ts";
import { AgentSecretRequests } from "../secrets/AgentSecretRequests.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as McpCommandsServer from "./McpCommandsServer.ts";
import * as McpDeviceServer from "./McpDeviceServer.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import { normalizeMcpHttpResponse } from "./McpHttpServer.ts";
import { PullRequestAutomationWatcher } from "../orchestration/Services/PullRequestAutomationWatcher.ts";
import * as McpRoomServer from "./McpRoomServer.ts";
import { confirmOpenCodePeerSend, stageOpenCodePeerSend } from "./openCodePeerMessages.ts";
import { makeMcpSessionRegistry, mcpSessionRegistry } from "./McpSessionRegistry.ts";
import { ROOM_TOOL_NAMES } from "./roomToolAccess.ts";
import { ConnectToolkit } from "../outsideAgents/connectTools.ts";
import { BrowserScreenshotToolkit, BrowserStandardToolkit } from "./browserTools.ts";
import { AskUserToRunTool } from "./commandTools.ts";
import { DEVICE_TOOLS } from "./deviceTools.ts";
import { AgentPages } from "../pages/AgentPages.ts";
import * as McpPagesServer from "./McpPagesServer.ts";
import { CLAUDE_PAGE_TOOL_IDS, PreviewPageTool, ShowPageTool } from "./pageTools.ts";
import { FindVsCodeThemeTool, PreviewThemeTool, ShowThemeTool } from "./themeTools.ts";

/**
 * The whole browser feature hung on this.
 *
 * A JSON-RPC notification has no reply, and the transport answered 200 with
 * `content-type: application/json` and nothing in the body. Codex believed the
 * content type, tried to parse an empty document, failed with "EOF while
 * parsing a value", and gave up on the handshake -- registering the server with
 * zero tools. Every browser tool was then missing, and the model told the user
 * the in-app browser was unavailable, which was true and impossible to act on.
 */
describe("normalizeMcpHttpResponse", () => {
  it("turns an empty 200 into 202, because there is nothing to parse", () => {
    const normalized = normalizeMcpHttpResponse(HttpServerResponse.empty({ status: 200 }));

    expect(normalized.status).toBe(202);
  });

  it("leaves a response that actually has a body alone", () => {
    // tools/list is the one that matters: turning that into a 202 would break
    // the handshake in the opposite direction.
    const normalized = normalizeMcpHttpResponse(
      HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
    );

    expect(normalized.status).toBe(200);
  });

  it("leaves other statuses alone even when they are empty", () => {
    // A 401 carries meaning in its status; promoting it to 202 would say the
    // opposite of what happened.
    for (const status of [204, 401, 404, 500]) {
      expect(normalizeMcpHttpResponse(HttpServerResponse.empty({ status })).status).toBe(status);
    }
  });
});

const THREAD = ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a01");
const AGENT = ThreadParticipantId.make("6f1c9a3e-2b7d-4a55-8e0f-9c3d2b1a0e44");
const SIDE_TURN = SideTurnId.make("b2c4d6e8-1a3b-4c5d-8e9f-0a1b2c3d4e5f");
/** A thread a scheduled task's run started. */
const RUN_THREAD = ThreadId.make("3c1d9e27-5a40-4f8b-9b1e-6d2a7c4e8f10");

describe("McpSessionRegistry", () => {
  it("gives simultaneous provider runtimes separate agent identities", async () => {
    const registry = makeMcpSessionRegistry();
    const request = { sessionKey: THREAD, browser: true, room: false };
    const first = await Effect.runPromise(registry.credentialFor(request));
    const second = await Effect.runPromise(registry.credentialFor(request));

    expect(second.token).not.toBe(first.token);
    const firstScope = await Effect.runPromise(registry.resolve(first.token));
    const secondScope = await Effect.runPromise(registry.resolve(second.token));
    expect(firstScope?.threadId).toBe(THREAD);
    expect(secondScope?.threadId).toBe(THREAD);
    expect(secondScope?.agentId).not.toBe(firstScope?.agentId);
  });

  it("never lets the late stop of a replaced runtime revoke its successor", async () => {
    const registry = makeMcpSessionRegistry();
    const key = participantSessionKey(THREAD, AGENT);
    const old = await Effect.runPromise(
      registry.credentialFor({ sessionKey: key, browser: true, room: true }),
    );
    const replacement = await Effect.runPromise(
      registry.credentialFor({ sessionKey: key, browser: true, room: true }),
    );

    await Effect.runPromise(registry.revoke(key, old.generation));

    expect(await Effect.runPromise(registry.resolve(old.token))).toBeNull();
    const scope = await Effect.runPromise(registry.resolve(replacement.token));
    expect(scope?.threadId).toBe(THREAD);
    expect(scope?.participantId).toBe(AGENT);

    await Effect.runPromise(registry.revoke(key, replacement.generation));
    expect(await Effect.runPromise(registry.resolve(replacement.token))).toBeNull();
  });

  it("scopes a side runtime to its side turn, never the browser, and its kind's room tools", async () => {
    const registry = makeMcpSessionRegistry();
    const key = sideSessionKey(THREAD, SIDE_TURN, AGENT);
    const scopeOf = async (sideKind: "ask" | "review") => {
      const credential = await Effect.runPromise(
        // Asking for the browser changes nothing: a side runtime never gets it.
        registry.credentialFor({ sessionKey: key, browser: true, room: true, sideKind }),
      );
      return Effect.runPromise(registry.resolve(credential.token));
    };

    const answerer = await scopeOf("ask");
    expect(answerer?.threadId).toBe(THREAD);
    expect(answerer?.participantId).toBe(AGENT);
    expect(answerer?.side).toEqual({ sideTurnId: SIDE_TURN, kind: "ask" });
    expect(answerer?.browser).toBe(false);
    // An answerer can look things up in the app guide too; a reviewer reads only the checkout.
    expect([...(answerer?.roomTools ?? [])].toSorted()).toEqual([
      "app_guide",
      "room_diff",
      "room_history",
    ]);

    const reviewer = await scopeOf("review");
    expect(reviewer?.browser).toBe(false);
    expect([...(reviewer?.roomTools ?? [])]).toEqual(["room_diff"]);
  });

  it("gives a thread with rooms and agent-started threads off the app's own tools and those that read chats, never to a side runtime", async () => {
    const registry = makeMcpSessionRegistry();
    const main = await Effect.runPromise(
      registry.credentialFor({ sessionKey: THREAD, browser: true, room: true, guideOnly: true }),
    );
    expect([...((await Effect.runPromise(registry.resolve(main.token)))?.roomTools ?? [])]).toEqual(
      [
        "setup_status",
        "app_guide",
        "ask_choice",
        "settings_change",
        "secret_request",
        "alert_assistants",
        "project_note_read",
        "project_note_write",
        "pr_watch",
        "thread_search",
        "thread_read",
      ],
    );
    const side = await Effect.runPromise(
      registry.credentialFor({
        sessionKey: sideSessionKey(THREAD, SIDE_TURN, AGENT),
        browser: true,
        room: true,
        sideKind: "review",
        guideOnly: true,
      }),
    );
    expect([...((await Effect.runPromise(registry.resolve(side.token)))?.roomTools ?? [])]).toEqual(
      ["room_diff"],
    );
  });
});

// ---------------------------------------------------------------------------
// The two endpoints, served for real.
// ---------------------------------------------------------------------------

const unused = () => Effect.die("not used by this test");

/** A room with one added agent, as the projection would return it. */
const ROOM_THREAD = {
  id: THREAD,
  modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
  participants: [
    {
      id: AGENT,
      handle: "Opus 5.5",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      joinedAt: "2026-09-27T10:00:00.000Z",
      leftAt: null,
    },
  ],
  session: null,
  sideTurn: null,
  messages: [],
};

/** A fixed snapshot for room reads, with optional recording of commands. */
const roomServerStubs = (
  settings?: Parameters<typeof ServerSettingsService.layerTest>[0],
  thread: object = ROOM_THREAD,
  secretScrubber: SecretScrubberShape = makeSecretScrubber(),
  project: object | null = null,
  dispatch: (command: OrchestrationCommand) => Effect.Effect<{ sequence: number }> = unused,
  listThreadShells: (query: unknown) => Effect.Effect<ReadonlyArray<object>> = unused,
) =>
  Layer.mergeAll(
    Layer.succeed(OrchestrationEngineService, {
      readEvents: () => Effect.die("not used by this test") as never,
      dispatch,
      getCommandReceipt: unused,
      streamDomainEvents: Effect.die("not used by this test") as never,
      subscribeDomainEvents: unused(),
    } as never),
    Layer.mock(PullRequestAutomationWatcher)({}),
    Layer.succeed(ProjectionSnapshotQuery, {
      getThreadDetailById: () => Effect.succeed(Option.some(thread)),
      getThreadShellById: () => Effect.succeed(Option.some(thread)),
      listThreadShells,
      getProjectShellById: () => Effect.succeed(Option.fromNullishOr(project)),
    } as never),
    Layer.succeed(ProviderRegistry, { getProviders: Effect.succeed([]) } as never),
    Layer.succeed(ProviderService, { listSessions: () => Effect.succeed([]) } as never),
    Layer.succeed(GitVcsDriver, {} as never),
    Layer.succeed(AgentSecretRequests, { destinations: {} } as never),
    Layer.succeed(SecretScrubber, secretScrubber),
    ServerSettingsService.layerTest(settings),
    PreviewAutomationBroker.layer,
  );
const RoomServerStubs = roomServerStubs();

/** Serve `routes` on a loopback port for the rest of the enclosing scope. */
const serve = <A, E>(routes: Layer.Layer<A, E, HttpRouter.HttpRouter>) =>
  Effect.gen(function* () {
    yield* routes.pipe(HttpRouter.serve, Layer.build);
    const server = yield* HttpServer.HttpServer;
    return `http://127.0.0.1:${(server.address as NetAddress.InetAddress).port}`;
  });

const onLoopback = Effect.provide(
  NodeHttpServer.layer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
);

const post = (url: string, token: string, body: unknown, session?: string, signal?: AbortSignal) =>
  fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(session !== undefined
        ? { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" }
        : {}),
    },
    body: JSON.stringify(body),
    ...(signal !== undefined ? { signal } : {}),
  });

/** Initialize an MCP session; its id and server instructions, or the refusal's status. */
const openSession = async (url: string, token: string) => {
  const response = await post(url, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
  });
  if (response.status !== 200) {
    return { status: response.status } as const;
  }
  const body = (await response.json()) as {
    result?: { instructions?: string };
  };
  const session = response.headers.get("mcp-session-id") ?? "";
  await post(url, token, { jsonrpc: "2.0", method: "notifications/initialized" }, session);
  return { status: 200, session, instructions: body.result?.instructions } as const;
};

const listTools = async (url: string, token: string) => {
  const opened = await openSession(url, token);
  if (!("session" in opened)) {
    return opened;
  }
  const response = await post(
    url,
    token,
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    opened.session,
  );
  const body = (await response.json()) as {
    result: {
      tools: Array<{
        name: string;
        inputSchema: { type?: unknown };
        _meta?: Record<string, unknown>;
      }>;
    };
  };
  return {
    status: 200,
    tools: body.result.tools.map((tool) => tool.name).toSorted(),
    metaByTool: Object.fromEntries(body.result.tools.map((tool) => [tool.name, tool._meta])),
    schemaByTool: Object.fromEntries(
      body.result.tools.map((tool) => [tool.name, tool.inputSchema]),
    ),
    // MCP clients reject a whole list over one tool whose input isn't an
    // object; Claude then drops every tool on the endpoint.
    nonObjectInputs: body.result.tools
      .filter((tool) => tool.inputSchema.type !== "object")
      .map((tool) => tool.name),
  } as const;
};

/** Antigravity strips anyOf, so the served ask_choice group must stay one flat object. */
const expectFlatChoiceSchema = (schema: unknown) => {
  const served = JSON.stringify(schema);
  for (const keyword of ["anyOf", "oneOf", "allOf"]) {
    expect(served).not.toContain(`"${keyword}"`);
  }
  const root = schema as {
    properties: { groups: { items: { $ref?: string; properties?: object } } };
    $defs?: Record<string, { properties?: object }>;
  };
  const items = root.properties.groups.items;
  // The group may be inline or a reference into $defs.
  const group = items.$ref ? root.$defs?.[items.$ref.split("/").pop() ?? ""] : items;
  expect(Object.keys(group?.properties ?? {})).toEqual(
    expect.arrayContaining(["header", "question", "mode", "reason", "options"]),
  );
};

/** Poll until `done` holds, for at most five seconds. */
const waitFor = async (done: () => boolean) => {
  for (let waited = 0; waited < 5_000 && !done(); waited += 20) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Return the wire response, including JSON-RPC errors for invalid tool arguments. */
const callToolRpc = async (url: string, token: string, name: string, args: object = {}) => {
  const opened = await openSession(url, token);
  if (!("session" in opened)) throw new Error(`refused: ${opened.status}`);
  const response = await post(
    url,
    token,
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name, arguments: args } },
    opened.session,
  );
  const body = (await response.json()) as {
    error?: { code: number; message: string };
    result: {
      isError: boolean;
      structuredContent: Record<string, unknown>;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };
  return body;
};

/** Call one tool in a fresh session and read its normal result. */
const callTool = async (url: string, token: string, name: string, args: object = {}) =>
  (await callToolRpc(url, token, name, args)).result;

describe("MCP endpoints", () => {
  it("registers a compact PR watch only for the credential's active agent and turn", async () => {
    const turnId = TurnId.make("watch");
    const sessionKey = participantSessionKey(THREAD, AGENT);
    const thread = {
      ...ROOM_THREAD,
      deletedAt: null,
      session: { status: "running", participantId: AGENT, activeTurnId: turnId },
    };
    const stubs = Layer.merge(
      roomServerStubs(undefined, thread),
      Layer.mock(PullRequestAutomationWatcher)({
        watch: (caller, input, isLive) =>
          Effect.gen(function* () {
            expect(caller).toEqual({ threadId: THREAD, participantId: AGENT, turnId });
            expect(input).toEqual({ number: 42, until: "merge" });
            expect(yield* isLive).toBe(true);
            return { outcome: "watching" as const, detail: "Watching PR #42." };
          }),
      }),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(McpRoomServer.layer.pipe(Layer.provide(stubs)));
          const agent = yield* mcpSessionRegistry.credentialFor({
            sessionKey,
            browser: false,
            room: true,
            compactDeferredTools: true,
          });
          yield* Effect.addFinalizer(() => mcpSessionRegistry.revoke(sessionKey, agent.generation));
          const response = yield* Effect.promise(() =>
            callTool(`${base}/mcp/room`, agent.token, "tool_call", {
              tool: "pr_watch",
              arguments: { number: 42, until: "merge" },
            }),
          );
          expect(response.structuredContent).toEqual({
            outcome: "watching",
            detail: "Watching PR #42.",
          });
        }),
      ).pipe(onLoopback),
    );
  });

  it("preserves unsent messages, request outcomes and waiting replies in room_history", async () => {
    const longText = "  " + "a".repeat(23_997) + "🍐 A rare match" + "b".repeat(500) + "\n";
    const message = (id: string, eventSequence: number) => ({
      id,
      eventSequence,
      role: "user",
      text: id,
      createdAt: "2026-09-27T10:00:00.000Z",
    });
    const thread = {
      ...ROOM_THREAD,
      messages: [
        { ...message("unsent", 1), text: longText, notSent: true },
        {
          ...message("stopped", 2),
          requestKind: "hand_off",
          fromAgent: { participantId: null },
          participantId: AGENT,
          requestOutcome: "stopped",
        },
        {
          ...message("pending", 3),
          requestKind: "hand_off",
          fromAgent: { participantId: null },
          participantId: AGENT,
        },
        { ...message("reply", 4), requestKind: "reply", fromAgent: { participantId: AGENT } },
      ],
      agentRequests: { open: [{ requestMessageId: "pending", status: "pending" }] },
      queuedFollowUps: [{ messageId: "reply" }],
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpRoomServer.layer.pipe(Layer.provide(roomServerStubs(undefined, thread))),
          );
          const main = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
          });
          yield* Effect.addFinalizer(() => mcpSessionRegistry.revoke(THREAD, main.generation));
          const result = yield* Effect.promise(() =>
            callTool(`${base}/mcp/room`, main.token, "room_history"),
          );
          expect(result.structuredContent.messages).toMatchObject([
            { messageId: "unsent", notSent: true },
            { messageId: "stopped", requestOutcome: "stopped" },
            { messageId: "pending", requestStatus: "pending" },
            { messageId: "reply", requestStatus: "queued" },
          ]);
          const history = (args: object) =>
            Effect.promise(() => callTool(`${base}/mcp/room`, main.token, "room_history", args));
          const search = yield* history({ query: "RARE MATCH" });
          expect(search.structuredContent.messages).toMatchObject([
            { messageId: "unsent", clipped: true, text: expect.stringContaining("A rare match") },
          ]);
          const first = yield* history({ messageId: "unsent" });
          expect(first.structuredContent.messages).toMatchObject([
            { notSent: true, text: longText.slice(0, 23_999), nextOffset: 23_999 },
          ]);
          const last = yield* history({ messageId: "unsent", offset: 23_999 });
          expect(last.structuredContent.messages).toMatchObject([{ text: longText.slice(23_999) }]);
          expect((yield* history({ messageId: "unknown" })).structuredContent.outcome).toBe(
            "refused",
          );
          expect((yield* history({ offset: 1 })).structuredContent.outcome).toBe("refused");
        }),
      ).pipe(onLoopback),
    );
  });

  it("bounds staged peer receipts and drops them after expiry or runtime revocation", async () => {
    const credential = await Effect.runPromise(
      mcpSessionRegistry.credentialFor({
        sessionKey: THREAD,
        browser: false,
        room: true,
        toolDirectory: "staging-test",
      }),
    );
    const scope = await Effect.runPromise(mcpSessionRegistry.resolve(credential.token));
    if (!scope) throw new Error("Missing test credential");
    const input = { threadId: "peer", message: "hello" };
    const confirm = vi.fn(() => Effect.succeed({ outcome: "asked_user", detail: "asked" }));
    try {
      const receipts = Array.from({ length: 8 }, () =>
        stageOpenCodePeerSend(scope, input, confirm),
      );
      expect(new Set(receipts).size).toBe(8);
      expect(stageOpenCodePeerSend(scope, input, confirm)).toBeUndefined();
      const finish = (receipt: string | undefined) =>
        Effect.runPromise(
          confirmOpenCodePeerSend(THREAD, scope.generation, TurnId.make("turn"), input, [
            { type: "text", text: JSON.stringify({ outcome: "awaiting_provider", receipt }) },
          ]),
        );
      const afterExpiry = Date.now() + 61_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(afterExpiry);
      try {
        expect((await finish(receipts[0])).outcome).toBe("refused");
      } finally {
        clock.mockRestore();
      }
      await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, scope.generation));
      expect((await finish(receipts[1])).outcome).toBe("refused");
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, scope.generation));
    }
  });
  it.each([false, true])(
    "posts grouped choices through the room endpoint (compact %s)",
    async (compactDeferredTools) => {
      const turnId = TurnId.make("turn-choice");
      const sessionKey = participantSessionKey(THREAD, AGENT);
      const thread = {
        ...ROOM_THREAD,
        archivedAt: null,
        deletedAt: null,
        activities: [],
        session: { status: "running", activeTurnId: turnId, participantId: AGENT },
      };
      const scrubber = makeSecretScrubber();
      scrubber.watch("DEMO_KEY", "sample-value-do-not-show");
      const commands: OrchestrationCommand[] = [];
      const stubs = roomServerStubs(undefined, thread, scrubber, null, (command) =>
        Effect.sync(() => ({ sequence: commands.push(command) })),
      );
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const base = yield* serve(McpRoomServer.layer.pipe(Layer.provide(stubs)));
            const credential = yield* mcpSessionRegistry.credentialFor({
              sessionKey,
              browser: true,
              room: true,
              compactDeferredTools,
            });
            yield* Effect.addFinalizer(() =>
              mcpSessionRegistry.revoke(sessionKey, credential.generation),
            );
            const ask = (groups: object[]) =>
              Effect.promise(() =>
                callTool(
                  `${base}/mcp/room`,
                  credential.token,
                  compactDeferredTools ? "tool_call" : "ask_choice",
                  compactDeferredTools ? { tool: "ask_choice", arguments: { groups } } : { groups },
                ),
              );
            const layout = {
              header: "Layout",
              question: "Which layout?",
              reason: "Portrait fits the report.",
              mode: "one",
              options: [
                { label: "Landscape" },
                { label: "Portrait", recommended: true },
                { label: "Keep current" },
              ],
            };
            const extras = {
              header: "Extras",
              question: "Which extras?",
              reason: "Sources make the figures easy to check.",
              mode: "many",
              options: [
                { label: "Photos" },
                { label: "Costs" },
                { label: "Sources", recommended: true },
              ],
            };
            // A limit the card cannot enforce must not silently disappear.
            const unsupported = [{ ...extras, maxSelections: 1 }];
            if (compactDeferredTools) {
              expect((yield* ask(unsupported)).isError).toBe(true);
              const help = yield* Effect.promise(() =>
                callTool(`${base}/mcp/room`, credential.token, "tool_help", { tool: "ask_choice" }),
              );
              expectFlatChoiceSchema(help.structuredContent.inputSchema);
            } else {
              const response = yield* Effect.promise(() =>
                callToolRpc(`${base}/mcp/room`, credential.token, "ask_choice", {
                  groups: unsupported,
                }),
              );
              expect(response.error?.code).toBe(-32602);
              // Check the schema tools/list actually serves, not only Tool.getJsonSchema.
              const listed = yield* Effect.promise(() =>
                listTools(`${base}/mcp/room`, credential.token),
              );
              expectFlatChoiceSchema(
                "schemaByTool" in listed ? listed.schemaByTool.ask_choice : undefined,
              );
            }
            // Options sent with a typed answer are refused too.
            const reading = {
              header: "Reading",
              question: "What does the meter read?",
              mode: "text",
            };
            expect(
              (yield* ask([{ ...reading, options: layout.options }])).structuredContent,
            ).toMatchObject({ outcome: "refused" });
            // A choice with no reason is refused by the handler, not failed as a parameter error.
            const unexplained = {
              header: extras.header,
              question: extras.question,
              mode: extras.mode,
              options: extras.options,
            };
            expect((yield* ask([unexplained])).structuredContent).toMatchObject({
              outcome: "refused",
            });
            expect(
              (yield* ask([layout, { ...extras, reason: "sample-value-do-not-show" }]))
                .structuredContent,
            ).toMatchObject({ outcome: "refused" });
            expect(
              (yield* ask([
                layout,
                { ...extras, options: [...extras.options, { label: " Costs " }] },
              ])).structuredContent,
            ).toMatchObject({ outcome: "refused" });
            expect(commands).toHaveLength(0);
            // Both omitted and explicitly empty fields must work through the endpoint.
            const note = {
              header: "Note",
              question: "What note should I add?",
              mode: "text",
              options: [],
              reason: "",
            };
            const posted = yield* ask([layout, extras, reading, note]);
            expect(posted.isError).toBe(false);
            expect(posted.structuredContent).toMatchObject({ outcome: "asked_user" });
            expect(commands).toHaveLength(1);
            expect(commands[0]).toMatchObject({
              type: "thread.activity.append",
              threadId: THREAD,
              requireActiveQuestionTurn: true,
              activity: {
                turnId,
                participantId: AGENT,
                kind: "user-input.requested",
                payload: {
                  requestId: expect.any(String),
                  isBlocking: false,
                  responseMode: "message",
                  canLeaveUnanswered: true,
                  questions: [
                    {
                      id: "choice-1",
                      multiSelect: false,
                      question: "Portrait fits the report. Which layout?",
                      options: [
                        { label: "Portrait (Recommended)" },
                        { label: "Landscape" },
                        { label: "Keep current" },
                      ],
                    },
                    {
                      id: "choice-2",
                      multiSelect: true,
                      options: [
                        { label: "Sources (Recommended)" },
                        { label: "Photos" },
                        { label: "Costs" },
                      ],
                    },
                    {
                      id: "choice-3",
                      multiSelect: false,
                      question: "What does the meter read?",
                      options: [],
                    },
                    {
                      id: "choice-4",
                      multiSelect: false,
                      question: "What note should I add?",
                      options: [],
                    },
                  ],
                },
              },
            });
          }),
        ).pipe(onLoopback),
      );
    },
  );

  it("stages a shared OpenCode peer send over HTTP and rechecks the original input after its native confirmation", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scrubber = makeSecretScrubber();
          const base = yield* serve(
            McpRoomServer.layer.pipe(
              Layer.provide(
                roomServerStubs(undefined, { ...ROOM_THREAD, participants: [] }, scrubber),
              ),
            ),
          );
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
            toolDirectory: "isolated-open-code-test",
          });
          yield* Effect.addFinalizer(() =>
            mcpSessionRegistry.revoke(THREAD, credential.generation),
          );
          const listed = yield* Effect.promise(() =>
            listTools(`${base}/mcp/room`, credential.token),
          );
          expect("tools" in listed && listed.tools).not.toContain("ask_choice");
          expect("tools" in listed && listed.tools).not.toContain("thread_request_action");
          expect("tools" in listed && listed.tools).not.toContain("schedule_delete");
          expect("tools" in listed && listed.tools).not.toContain("thread_archived");
          expect("tools" in listed && listed.tools).not.toContain("pr_watch");
          const tooLong = yield* Effect.promise(() =>
            callTool(`${base}/mcp/room`, credential.token, "thread_peer_send", {
              threadId: "peer-target",
              mode: "quiet",
              message: "x".repeat(16_001),
            }),
          );
          expect(tooLong.structuredContent).toMatchObject({
            outcome: "refused",
            detail: expect.stringContaining("16,000"),
          });
          const sameProjectInput = {
            threadId: "peer-target",
            message: "Test value xyz-rec-123456",
          };
          const input = { ...sameProjectInput, targetProjectId: "peer-project" };
          const result = yield* Effect.promise(() =>
            callTool(`${base}/mcp/room`, credential.token, "thread_peer_send", input),
          );
          expect(result.isError).toBe(false);
          expect(result.structuredContent).toMatchObject({
            outcome: "awaiting_provider",
            receipt: expect.any(String),
          });
          expect(JSON.stringify(result.content)).not.toContain("peer-target");
          expect(JSON.stringify(result.content)).not.toContain("peer-project");
          for (const mismatch of [sameProjectInput, { ...input, targetProjectId: "other" }]) {
            const outcome = yield* confirmOpenCodePeerSend(
              THREAD,
              credential.generation,
              TurnId.make("turn"),
              mismatch,
              result.content,
            );
            expect(outcome.detail).toContain("could not be verified");
          }
          // The scrubber changed after the HTTP handler returned; the adapter must recheck it.
          scrubber.watch("EXAMPLE_KEY", "xyz-rec-123456");
          const outcome = yield* confirmOpenCodePeerSend(
            THREAD,
            credential.generation,
            TurnId.make("turn"),
            input,
            result.content,
          );
          expect(outcome.outcome).toBe("refused");
          expect(outcome.detail).toContain("EXAMPLE_KEY");
          const retry = yield* confirmOpenCodePeerSend(
            THREAD,
            credential.generation,
            TurnId.make("turn"),
            input,
            result.content,
          );
          expect(retry.detail).toContain("could not be verified");
        }),
      ).pipe(onLoopback),
    );
  });
  it("limits an agent outside work reached: no changes, guide or browser; its room peers keep theirs", async () => {
    const marked = {
      ...ROOM_THREAD,
      projectId: "project-1",
      outsideWork: [
        {
          participantId: null,
          connections: [{ connectionId: "connection-1", name: "Grok Bot" }],
          since: "2026-10-30T10:00:00.000Z",
        },
      ],
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            Layer.mergeAll(McpHttpServer.layer, McpRoomServer.layer).pipe(
              Layer.provide(roomServerStubs(undefined, marked)),
            ),
          );
          const agent = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
          });
          const peer = yield* mcpSessionRegistry.credentialFor({
            sessionKey: participantSessionKey(THREAD, AGENT),
            browser: true,
            room: true,
          });
          const result = yield* Effect.promise(async () => ({
            stop: await callTool(`${base}/mcp/room`, agent.token, "thread_stop", {
              threadId: "child-1",
            }),
            archive: await callTool(`${base}/mcp/room`, agent.token, "thread_request_action", {
              threadId: "self",
              action: "archive",
            }),
            archived: await callTool(`${base}/mcp/room`, agent.token, "thread_archived"),
            guide: await callTool(`${base}/mcp/room`, agent.token, "app_guide", {}),
            browser: await callTool(`${base}/mcp`, agent.token, "browser_status", {}),
            ownRead: await callTool(`${base}/mcp/room`, agent.token, "room_agents"),
            peerStop: await callTool(`${base}/mcp/room`, peer.token, "thread_stop", {
              threadId: "child-1",
            }),
          }));
          const limited = "Grok Bot's work ran in this agent's session";
          expect(result.archive.structuredContent).toMatchObject({
            outcome: "refused",
            detail: expect.stringContaining(limited),
          });
          expect(result.archived.structuredContent).toMatchObject({
            outcome: "refused",
            threads: [],
          });
          expect(result.stop.structuredContent).toMatchObject({
            outcome: "refused",
            detail: expect.stringContaining(limited),
          });
          expect(result.guide.structuredContent).toMatchObject({
            outcome: "refused",
            answer: expect.stringContaining(limited),
          });
          expect(JSON.stringify(result.browser)).toContain("browser panel is off");
          expect(result.ownRead.isError).toBe(false);
          // Another agent of the room isn't marked: its call reaches the handler.
          expect(JSON.stringify(result.peerStop)).not.toContain(limited);
          yield* mcpSessionRegistry.revoke(THREAD, agent.generation);
          yield* mcpSessionRegistry.revoke(participantSessionKey(THREAD, AGENT), peer.generation);
        }),
      ).pipe(onLoopback),
    );
  });

  it("refuses a call that would carry a saved key to another agent or thread", async () => {
    const secretScrubber = makeSecretScrubber();
    secretScrubber.watch("STRIPE_SECRET_KEY", "sk_test_51Hq9xYz");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpRoomServer.layer.pipe(
              Layer.provide(roomServerStubs(undefined, ROOM_THREAD, secretScrubber)),
            ),
          );
          const agent = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
          });
          const result = yield* Effect.promise(async () => ({
            send: await callTool(`${base}/mcp/room`, agent.token, "thread_send", {
              threadId: "child-1",
              message: "Use sk_test_51Hq9xYz for the webhook.",
            }),
            ask: await callTool(`${base}/mcp/room`, agent.token, "room_ask", {
              agent: "Reviewer",
              question: "Is sk_test_51Hq9xYz the live key?",
            }),
            // Linked computers get the words, and the user's card shows them.
            search: await callTool(`${base}/mcp/room`, agent.token, "thread_search", {
              query: "sk_test_51Hq9xYz",
            }),
          }));
          for (const call of [result.send, result.ask, result.search]) {
            expect(call.structuredContent).toMatchObject({
              outcome: "refused",
              detail:
                "Your call contains STRIPE_SECRET_KEY. Don't pass a key through this tool. The other agent can ask the user for it.",
            });
          }
          yield* mcpSessionRegistry.revoke(THREAD, agent.generation);
        }),
      ).pipe(onLoopback),
    );
  });

  it("lists only its own tools on each endpoint, and keeps side runtimes off the browser", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            Layer.mergeAll(McpHttpServer.layer, McpRoomServer.layer).pipe(
              Layer.provide(RoomServerStubs),
            ),
          );
          const main = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
          });
          const reviewer = yield* mcpSessionRegistry.credentialFor({
            sessionKey: sideSessionKey(THREAD, SIDE_TURN, AGENT),
            browser: false,
            room: true,
            sideKind: "review",
          });
          const browserOnly = yield* mcpSessionRegistry.credentialFor({
            sessionKey: participantSessionKey(THREAD, AGENT),
            browser: true,
            room: false,
          });
          const scheduledRun = yield* mcpSessionRegistry.credentialFor({
            sessionKey: RUN_THREAD,
            browser: true,
            room: true,
            scheduledRun: true,
          });
          const guideOnly = yield* mcpSessionRegistry.credentialFor({
            sessionKey: RUN_THREAD,
            browser: true,
            room: true,
            guideOnly: true,
          });

          const result = yield* Effect.promise(async () => ({
            browser: await listTools(`${base}/mcp`, main.token),
            room: await listTools(`${base}/mcp/room`, main.token),
            // Each credential lists only the room tools it may call.
            scheduledRunRoom: await listTools(`${base}/mcp/room`, scheduledRun.token),
            guideOnlyRoom: await listTools(`${base}/mcp/room`, guideOnly.token),
            reviewerRoom: await listTools(`${base}/mcp/room`, reviewer.token),
            reviewerOnBrowser: await openSession(`${base}/mcp`, reviewer.token),
            // The screenshot is registered by hand, outside the toolkit; the
            // refusal comes before any tool is looked at.
            reviewerScreenshot: (
              await post(`${base}/mcp`, reviewer.token, {
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "browser_screenshot", arguments: {} },
              })
            ).status,
            reviewerOnRoom: await openSession(`${base}/mcp/room`, reviewer.token),
            browserOnlyOnRoom: await openSession(`${base}/mcp/room`, browserOnly.token),
            // Handlers learn who called from the credential, not the model.
            agents: await callTool(`${base}/mcp/room`, main.token, "room_agents"),
            reviewerAgents: await callTool(`${base}/mcp/room`, reviewer.token, "room_agents"),
            // Not listed to a reviewer, and refused if called anyway.
            reviewerGuide: await callTool(`${base}/mcp/room`, reviewer.token, "app_guide"),
          }));

          expect(result.browser.status).toBe(200);
          const browserTools = "tools" in result.browser ? result.browser.tools : [];
          expect(browserTools).toContain("browser_screenshot");
          expect(browserTools.every((name) => name.startsWith("browser_"))).toBe(true);
          expect("tools" in result.room ? result.room.tools : []).toEqual(
            [...ROOM_TOOL_NAMES].toSorted(),
          );
          expect("tools" in result.scheduledRunRoom ? result.scheduledRunRoom.tools : []).toEqual(
            [
              ...ROOM_TOOL_NAMES.filter(
                (name) =>
                  name !== "thread_request_action" &&
                  name !== "thread_archived" &&
                  name !== "schedule_delete" &&
                  name !== "pr_watch",
              ),
              "scheduled_run_finish",
            ].toSorted(),
          );
          expect("tools" in result.reviewerRoom ? result.reviewerRoom.tools : []).toEqual([
            "room_diff",
          ]);
          expect("tools" in result.guideOnlyRoom ? result.guideOnlyRoom.tools : []).toEqual([
            "alert_assistants",
            "app_guide",
            "ask_choice",
            "pr_watch",
            "project_note_read",
            "project_note_write",
            "secret_request",
            "settings_change",
            "setup_status",
            "thread_read",
            "thread_search",
          ]);
          for (const listed of [result.browser, result.scheduledRunRoom]) {
            expect("nonObjectInputs" in listed ? listed.nonObjectInputs : ["(not listed)"]).toEqual(
              [],
            );
          }
          expect(result.reviewerOnBrowser.status).toBe(401);
          expect(result.reviewerScreenshot).toBe(401);
          expect(result.reviewerOnRoom.status).toBe(200);
          expect(result.browserOnlyOnRoom.status).toBe(401);
          expect(result.agents.isError).toBe(false);
          expect(
            (result.agents.structuredContent.agents as Array<{ key: string; you: boolean }>).map(
              (agent) => [agent.key, agent.you],
            ),
          ).toEqual([
            ["primary", true],
            [AGENT, false],
          ]);
          expect(result.reviewerAgents.isError).toBe(false);
          expect(result.reviewerAgents.structuredContent.outcome).toBe("refused");
          expect(result.reviewerGuide.structuredContent.outcome).toBe("refused");

          yield* mcpSessionRegistry.revoke(THREAD, main.generation);
          yield* mcpSessionRegistry.revoke(
            sideSessionKey(THREAD, SIDE_TURN, AGENT),
            reviewer.generation,
          );
          yield* mcpSessionRegistry.revoke(
            participantSessionKey(THREAD, AGENT),
            browserOnly.generation,
          );
          yield* mcpSessionRegistry.revoke(RUN_THREAD, scheduledRun.generation);
        }),
      ).pipe(onLoopback),
    );
  });

  it.each([
    {
      name: "lists only the caller's project",
      movedFrom: null,
      expected: { outcome: "ok", tasks: [{ id: "review", eachRun: "this_thread" }] },
    },
    {
      name: "refuses a fenced thread",
      movedFrom: { fenced: true, label: "Laptop" },
      expected: { outcome: "not_allowed", tasks: [] },
    },
  ])("schedule_list $name without reading history", async ({ movedFrom, expected }) => {
    const state = { id: THREAD, projectId: "here", deletedAt: null, movedFrom };
    const task = {
      id: "review",
      projectId: "here",
      name: "Review",
      prompt: "Review changes.",
      cadence: { kind: "manual" },
      timeZone: "UTC",
      status: "active",
      error: null,
      nextRunAt: null,
      lastRun: null,
      target: { kind: "thread", threadId: THREAD },
      checkout: "local",
      modelSelection: ROOM_THREAD.modelSelection,
    };
    const fullRead = vi.fn(() => Effect.succeed(Option.none()));
    const stubs = Layer.mergeAll(
      RoomServerStubs,
      Layer.succeed(ProjectionSnapshotQuery, {
        getThreadShellById: () => Effect.succeed(Option.some({ ...ROOM_THREAD, ...state })),
        getProjectShellById: () => Effect.succeed(Option.none()),
        getThreadStateById: () => Effect.succeed(Option.some(state)),
        getThreadDetailById: fullRead,
      } as never),
      Layer.succeed(ScheduledTasks, {
        snapshot: Effect.succeed({
          tasks: [task, { ...task, id: "other", projectId: "elsewhere" }],
        }),
      } as never),
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(McpRoomServer.layer.pipe(Layer.provide(stubs)));
          const agent = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: false,
            room: true,
          });
          yield* Effect.addFinalizer(() => mcpSessionRegistry.revoke(THREAD, agent.generation));
          return yield* Effect.promise(() =>
            callTool(`${base}/mcp/room`, agent.token, "schedule_list"),
          );
        }),
      ).pipe(onLoopback),
    );

    expect(result.structuredContent).toMatchObject(expected);
    expect(fullRead).not.toHaveBeenCalled();
  });

  it.each([
    ["those that read chats", "ask", ["thread_read", "thread_search"]],
    ["none with reading off too", "off", []],
  ] as const)(
    "while agents may not start threads, lists no schedule tools and of the thread tools %s, but a run keeps its own",
    async (_, agentChatReading, threadTools) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const base = yield* serve(
              McpRoomServer.layer.pipe(
                Layer.provide(
                  roomServerStubs({ agentThreads: "off", agentInvites: "off", agentChatReading }),
                ),
              ),
            );
            const scheduledRun = yield* mcpSessionRegistry.credentialFor({
              sessionKey: RUN_THREAD,
              browser: true,
              room: true,
              scheduledRun: true,
            });
            const listed = yield* Effect.promise(() =>
              listTools(`${base}/mcp/room`, scheduledRun.token),
            );
            const tools = "tools" in listed ? listed.tools : [];
            expect(tools).toContain("scheduled_run_finish");
            expect(tools).toContain("room_agents");
            expect(tools.filter((name) => name.startsWith("schedule_"))).toEqual([]);
            expect(tools.filter((name) => name.startsWith("thread_"))).toEqual(threadTools);
            expect(tools).not.toContain("room_invite");
            expect(tools).not.toContain("room_available_agents");
            yield* mcpSessionRegistry.revoke(RUN_THREAD, scheduledRun.generation);
          }),
        ).pipe(onLoopback),
      );
    },
  );

  it("hides multi-agent room tools on solo threads while keeping invite, thread, schedule, and app tools", async () => {
    const soloThread = {
      ...ROOM_THREAD,
      participants: [],
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpRoomServer.layer.pipe(Layer.provide(roomServerStubs(undefined, soloThread))),
          );
          const main = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
          });
          const listed = yield* Effect.promise(() => listTools(`${base}/mcp/room`, main.token));
          const tools = "tools" in listed ? listed.tools : [];
          for (const roomOnly of [
            "room_agents",
            "room_ask",
            "room_review",
            "room_hand_off",
            "room_history",
            "room_diff",
          ]) {
            expect(tools).not.toContain(roomOnly);
          }
          expect(tools).toContain("room_invite");
          expect(tools).toContain("room_available_agents");
          expect(tools).toContain("thread_start");
          expect(tools).toContain("app_guide");
          yield* mcpSessionRegistry.revoke(THREAD, main.generation);
        }),
      ).pipe(onLoopback),
    );
  });

  // Exercise the actual MCP decoder, including the compact dispatcher. Each refusal
  // must happen before the scheduler receives a request to show a card.
  const taskId = "9aa69a41-1234-4444-aaaa-b46d2daff1ee";
  const otherId = "9aa69a41-5678-4444-aaaa-b46d2daff1ee";
  const unknownTask = {
    result: {
      structuredContent: { outcome: "refused", detail: expect.stringContaining("in this project") },
    },
  };
  it.each([
    {
      why: "a simultaneous pause",
      args: { id: taskId, paused: true },
      expected: { error: { code: -32602 } },
    },
    {
      why: "an extra id via tool_call",
      tool: "tool_call",
      args: { tool: "schedule_delete", arguments: { id: taskId, secondId: otherId } },
      expected: {
        result: {
          isError: true,
          content: [{ text: expect.stringContaining("Invalid arguments") }],
        },
      },
    },
    {
      why: "multiple ids via tool_call",
      tool: "tool_call",
      args: { tool: "schedule_delete", arguments: { id: [taskId, otherId] } },
      expected: {
        result: {
          isError: true,
          content: [{ text: expect.stringContaining("Invalid arguments") }],
        },
      },
    },
    { why: "a shared short id", args: { id: taskId.slice(0, 8) }, expected: unknownTask },
    { why: "another project's id", args: { id: otherId }, expected: unknownTask },
    {
      why: "a shared connection",
      args: { id: taskId },
      scope: { toolDirectory: "shared" },
      expected: { result: { structuredContent: { outcome: "not_allowed" } } },
    },
    {
      why: "a scheduled run",
      args: { id: taskId },
      scope: { scheduledRun: true },
      expected: { result: { structuredContent: { outcome: "not_allowed" } } },
    },
    {
      why: "a turn change during the lookup",
      args: { id: taskId },
      afterLookup: "turn-2",
      expected: {
        result: {
          structuredContent: {
            outcome: "not_allowed",
            detail: expect.stringContaining("own turn"),
          },
        },
      },
    },
  ])(
    "schedule_delete refuses $why without a card",
    async ({ args, tool, scope, afterLookup, expected }) => {
      const thread = {
        ...ROOM_THREAD,
        projectId: "local",
        deletedAt: null,
        session: { activeTurnId: "turn-1", participantId: null },
      };
      const propose = vi.fn(() => Effect.die("Unexpected deletion proposal"));
      const schedules = Layer.mock(ScheduledTasks)({
        snapshot: Effect.sync(() => {
          thread.session.activeTurnId = afterLookup ?? "turn-1";
          return {
            tasks: [
              { id: taskId, name: "Check PR", projectId: thread.projectId },
              { id: otherId, name: "Check PR", projectId: "elsewhere" },
            ] as ScheduledTask[],
            requests: [],
            timeZone: "UTC",
          };
        }),
        propose,
      });
      const response = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const base = yield* serve(
              McpRoomServer.layer.pipe(
                Layer.provide(Layer.merge(roomServerStubs(undefined, thread), schedules)),
              ),
            );
            const credential = yield* mcpSessionRegistry.credentialFor({
              sessionKey: THREAD,
              browser: false,
              room: true,
              compactDeferredTools: tool === "tool_call",
              ...scope,
            });
            yield* Effect.addFinalizer(() =>
              mcpSessionRegistry.revoke(THREAD, credential.generation),
            );
            return yield* Effect.promise(() =>
              callToolRpc(`${base}/mcp/room`, credential.token, tool ?? "schedule_delete", args),
            );
          }),
        ).pipe(onLoopback),
      );
      expect(response).toMatchObject(expected);
      expect(propose).not.toHaveBeenCalled();
    },
  );

  it("delivers the same unconfirmed thread actions through native and compact tools", async () => {
    const projectId = "project-1";
    const at = "2026-10-12T00:00:00.000Z";
    const turnId = "turn-1";
    const archived = { threadId: "restorable", title: "Project test", archivedAt: at };
    const thread = {
      ...ROOM_THREAD,
      projectId,
      participants: [],
      activities: [],
      archivedAt: null,
      deletedAt: null,
      agentRequests: EMPTY_AGENT_REQUEST_STATE,
      childRequests: EMPTY_CHILD_REQUEST_STATE,
      parentThreadId: null,
      attachedToParent: false,
      messages: [
        {
          id: "user-1",
          role: "user",
          text: "Manage threads",
          turnId: null,
          streaming: false,
          composer: "typed",
          createdAt: at,
          updatedAt: at,
        },
      ],
      session: { status: "running", participantId: null, activeTurnId: turnId },
      latestTurn: { state: "running", turnId, startedAt: at, requestedAt: at },
    };
    const commands: OrchestrationCommand[] = [];
    const stubs = roomServerStubs(
      undefined,
      thread,
      undefined,
      null,
      (command) => Effect.sync(() => ({ sequence: commands.push(command) })),
      (query) =>
        Effect.sync(() => {
          expect(query).toEqual({ projectIds: [projectId], includeArchived: true });
          return [{ ...archived, id: archived.threadId, projectId, branch: "hidden" }];
        }),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(McpRoomServer.layer.pipe(Layer.provide(stubs)));
          for (const compact of [false, true]) {
            const agent = yield* mcpSessionRegistry.credentialFor({
              sessionKey: THREAD,
              browser: false,
              room: true,
              compactDeferredTools: compact,
            });
            const call = (tool: string, input: object) =>
              Effect.promise(() =>
                callTool(
                  `${base}/mcp/room`,
                  agent.token,
                  compact ? "tool_call" : tool,
                  compact ? { tool, arguments: input } : input,
                ),
              );
            const lookup = yield* call("thread_archived", { title: "test" });
            expect(lookup.structuredContent).toEqual({ outcome: "ok", threads: [archived] });
            const inputs = [
              { threadId: "self", action: "archive" },
              { threadId: "another", action: "archive" },
              { threadId: archived.threadId, action: "unarchive" },
              { threadId: "self", action: "delete" },
              { threadId: "another", action: "delete" },
              { threadId: archived.threadId, action: "delete" },
            ];
            for (const input of inputs) {
              const request = yield* call("thread_request_action", input);
              expect(request).toMatchObject({ structuredContent: { outcome: "requested" } });
              expect(commands.at(-1)).toMatchObject({
                type: "thread.action.request",
                threadId: THREAD,
                callerTurnId: turnId,
                action: input.action,
                targetThreadId: input.threadId === "self" ? THREAD : input.threadId,
              });
            }
            yield* mcpSessionRegistry.revoke(THREAD, agent.generation);
          }
        }),
      ).pipe(onLoopback),
    );
    expect(commands).toHaveLength(12);
    expect(new Set(commands.map((command) => command.commandId)).size).toBe(commands.length);
  });

  it("hides thread_move, alert_assistants, and project_note_read when prerequisites are absent, and lists them when present", async () => {
    const projectThread = {
      ...ROOM_THREAD,
      projectId: "project-1",
      runtimeMode: "full-access",
    };
    const listWith = async (opts: {
      readonly linked: boolean;
      readonly receivers: boolean;
      readonly notes: boolean;
      readonly generalChat?: boolean;
    }) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let notesAvailable = opts.notes;
            const base = yield* serve(
              McpRoomServer.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    roomServerStubs(
                      undefined,
                      projectThread,
                      undefined,
                      opts.generalChat ? { id: "project-1", kind: "general-chat" } : null,
                    ),
                    Layer.succeed(ComputerLinkRepository, {
                      list: Effect.succeed(
                        opts.linked ? [{ state: "active" }] : [{ state: "revoked" }],
                      ),
                    } as never),
                    Layer.succeed(AssistantAlerts, {
                      hasReceivers: () => Effect.succeed(opts.receivers),
                    } as unknown as AssistantAlertsShape),
                    Layer.succeed(ProjectContext, {
                      agentNotes: () =>
                        Effect.sync(() => (notesAvailable ? [{ title: "Test note" }] : [])),
                    } as never),
                  ),
                ),
              ),
            );
            const main = yield* mcpSessionRegistry.credentialFor({
              sessionKey: THREAD,
              browser: true,
              room: true,
            });
            const listed = yield* Effect.promise(() => listTools(`${base}/mcp/room`, main.token));
            // Flip notes on and make an ordinary tool call: it must not
            // overwrite the recorded `tools/list` scope.
            notesAvailable = true;
            yield* Effect.promise(() => callTool(`${base}/mcp/room`, main.token, "app_guide"));
            const scope = yield* mcpSessionRegistry.lastListedRoomScope(THREAD);
            yield* mcpSessionRegistry.revoke(THREAD, main.generation);
            return { tools: "tools" in listed ? listed.tools : [], scope };
          }),
        ).pipe(onLoopback),
      );

    const absent = await listWith({ linked: false, receivers: false, notes: false });
    expect(absent.tools).not.toContain("thread_move");
    expect(absent.tools).not.toContain("alert_assistants");
    expect(absent.tools).not.toContain("project_note_read");
    expect(absent.tools).toContain("thread_start");
    expect(absent.tools).toContain("app_guide");
    expect(absent.scope).toMatchObject({
      hasLinkedComputers: false,
      hasAssistantReceivers: false,
      hasProjectNotes: false,
    });

    const generalChat = await listWith({
      linked: false,
      receivers: true,
      notes: false,
      generalChat: true,
    });
    expect(generalChat.tools).not.toContain("alert_assistants");
    expect(generalChat.tools).not.toContain("pr_watch");
    expect(generalChat.scope).toMatchObject({
      hasAssistantReceivers: false,
      hasProjectNotes: false,
    });

    const present = await listWith({ linked: true, receivers: true, notes: true });
    expect(present.tools).toContain("thread_move");
    expect(present.tools).toContain("alert_assistants");
    expect(present.tools).toContain("project_note_read");
    expect(present.scope).toMatchObject({
      hasLinkedComputers: true,
      hasAssistantReceivers: true,
      hasProjectNotes: true,
    });
  });

  it("stores browser recordings by thread without exposing chunks to the agent", async () => {
    const bytes = Buffer.alloc(BROWSER_CLIP_CHUNK_BYTES + 11, 42);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped();
          const broker = yield* PreviewAutomationBroker.make;
          const base = yield* serve(
            McpHttpServer.layer.pipe(
              Layer.provide(Layer.succeed(PreviewAutomationBroker.PreviewAutomationBroker, broker)),
              Layer.provide(
                Layer.succeed(ProjectionSnapshotQuery, {
                  getThreadShellById: () => Effect.succeed(Option.none()),
                  getThreadDetailById: () => Effect.succeed(Option.none()),
                } as never),
              ),
              Layer.provide(Layer.succeed(ServerConfig, { attachmentsDir: dir } as never)),
              Layer.provide(NodeServices.layer),
            ),
          );
          const requests = yield* broker.connectClient({
            hostId: "desktop",
            operations: ["recordingStart", "recordingStop", "recordingRead"],
            features: [],
            machineLocal: true,
          });
          yield* Stream.runForEach(requests, (message) => {
            if ("_tag" in message) return Effect.void;
            const offset = (message.input as { offset: number }).offset;
            const result =
              message.operation === "recordingStart"
                ? { tabId: "one" }
                : message.operation === "recordingStop"
                  ? {
                      id: "5de31b5c-5d7d-49d9-9ad5-b38c2ba7b286",
                      extension: "mp4",
                      sizeBytes: bytes.length,
                      truncated: false,
                    }
                  : bytes.subarray(offset, offset + BROWSER_CLIP_CHUNK_BYTES).toString("base64");
            return broker.respond({ requestId: message.requestId, result });
          }).pipe(Effect.forkScoped);
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
          });
          yield* Effect.addFinalizer(() =>
            mcpSessionRegistry.revoke(THREAD, credential.generation),
          );
          const start = yield* Effect.promise(() =>
            callTool(base + "/mcp", credential.token, "browser_recording_start"),
          );
          expect(start.structuredContent).toMatchObject({ tabId: "one" });
          const stop = yield* Effect.promise(() =>
            callTool(base + "/mcp", credential.token, "browser_recording_stop", { tabId: "one" }),
          );
          expect(stop.isError, JSON.stringify(stop.content).slice(0, 300)).toBe(false);
          const files = yield* fs.readDirectory(dir);
          expect(files).toHaveLength(1);
          expect(files[0]).toMatch(new RegExp("^" + THREAD + "-.*[.]mp4$"));
          expect(stop.structuredContent).toEqual({
            markdown: "![Browser recording](/attachments/" + files[0] + ")",
            sizeBytes: bytes.length,
            truncated: false,
          });
          expect(Buffer.from(yield* fs.readFile(path.join(dir, files[0]!))).equals(bytes)).toBe(
            true,
          );
        }),
      ).pipe(onLoopback, Effect.provide(NodeServices.layer)),
    );
  });

  it("answers a screenshot with a picture of the type the browser sent", async () => {
    // A few bytes of JPEG header are enough: the server carries them, it does not decode them.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* PreviewAutomationBroker.make;
          const base = yield* serve(
            McpHttpServer.layer.pipe(
              Layer.provide(Layer.succeed(PreviewAutomationBroker.PreviewAutomationBroker, broker)),
              Layer.provide(
                Layer.succeed(ProjectionSnapshotQuery, {
                  getThreadShellById: () => Effect.succeed(Option.none()),
                  getThreadDetailById: () => Effect.succeed(Option.none()),
                } as never),
              ),
            ),
          );
          // The desktop's side: answers every request with a shrunk JPEG.
          const requests = yield* broker.connectClient({
            hostId: "desktop",
            operations: ["screenshot"],
            features: [],
            machineLocal: true,
          });
          yield* Stream.runForEach(requests, (message) =>
            "_tag" in message
              ? Effect.void
              : broker.respond({
                  requestId: message.requestId,
                  result: {
                    data: jpeg,
                    width: 2560,
                    height: 1440,
                    mimeType: "image/jpeg",
                    scale: 0.5,
                  },
                }),
          ).pipe(Effect.forkScoped);
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
          });
          const called = yield* Effect.promise(() =>
            callTool(`${base}/mcp`, credential.token, "browser_screenshot"),
          );
          yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          return called;
        }),
      ).pipe(onLoopback),
    );

    expect(result.isError).toBe(false);
    const image = result.content.find((block) => block.type === "image");
    expect(image).toEqual({ type: "image", data: jpeg, mimeType: "image/jpeg" });
    // The page's size, and how to read a point off a picture shown at half size.
    const text = result.content.find((block) => block.type === "text")?.text ?? "";
    expect(text).toContain("2560x1440 CSS pixels");
    expect(text).toContain("50%");
    expect(text).not.toContain("Browser panel is on");
  });

  it("reports remote browserHost metadata on tabs, evaluate, screenshots, and execution errors", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const { tabsResult, evaluateResult, errorResult, shotResult } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* PreviewAutomationBroker.make;
          const base = yield* serve(
            McpHttpServer.layer.pipe(
              Layer.provide(Layer.succeed(PreviewAutomationBroker.PreviewAutomationBroker, broker)),
              Layer.provide(
                Layer.succeed(ProjectionSnapshotQuery, {
                  getThreadShellById: () => Effect.succeed(Option.none()),
                  getThreadDetailById: () => Effect.succeed(Option.none()),
                } as never),
              ),
            ),
          );
          const requests = yield* broker.connectClient(
            {
              hostId: "windows-pc",
              operations: ["tabs", "evaluate", "status", "screenshot"],
              features: ["cancel"],
              machineLocal: false,
            },
            {
              readDevice: Effect.succeed({ name: "Windows Desktop", os: "Windows" }),
            },
          );
          yield* Stream.runForEach(requests, (message) =>
            "_tag" in message
              ? Effect.void
              : message.operation === "status"
                ? broker.respond({
                    requestId: message.requestId,
                    error: "No browser tab exists with id missing-tab.",
                  })
                : broker.respond({
                    requestId: message.requestId,
                    result:
                      message.operation === "tabs"
                        ? {
                            tabs: [
                              {
                                id: "tab-1",
                                title: "Apple Developer",
                                url: "https://developer.apple.com/",
                                active: true,
                                agent: true,
                              },
                            ],
                            panelOpen: true,
                          }
                        : message.operation === "evaluate"
                          ? { result: "https://developer.apple.com/enroll" }
                          : {
                              data: png,
                              width: 1280,
                              height: 800,
                              mimeType: "image/png",
                            },
                  }),
          ).pipe(Effect.forkScoped);
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
          });
          const tabsResult = yield* Effect.promise(() =>
            callTool(`${base}/mcp`, credential.token, "browser_tabs"),
          );
          const evaluateResult = yield* Effect.promise(() =>
            callTool(`${base}/mcp`, credential.token, "browser_evaluate", {
              expression: "location.href",
            }),
          );
          const errorResult = yield* Effect.promise(() =>
            callTool(`${base}/mcp`, credential.token, "browser_status", { tabId: "missing-tab" }),
          );
          const shotResult = yield* Effect.promise(() =>
            callTool(`${base}/mcp`, credential.token, "browser_screenshot"),
          );
          yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          return { tabsResult, evaluateResult, errorResult, shotResult };
        }),
      ).pipe(onLoopback),
    );

    expect(tabsResult.isError).toBe(false);
    const tabsPayload = JSON.parse(
      tabsResult.content.find((block) => block.type === "text")?.text ?? "{}",
    ) as { browserHost?: unknown };
    expect(tabsPayload.browserHost).toEqual({
      local: false,
      name: "Windows Desktop",
      os: "Windows",
    });

    expect(evaluateResult.isError).toBe(false);
    const evalPayload = JSON.parse(
      evaluateResult.content.find((block) => block.type === "text")?.text ?? "{}",
    ) as { result?: unknown; browserHost?: unknown };
    expect(evalPayload.result).toBe("https://developer.apple.com/enroll");
    expect(evalPayload.browserHost).toEqual({
      local: false,
      name: "Windows Desktop",
      os: "Windows",
    });

    expect(errorResult.isError).toBe(true);
    const errorText = errorResult.content.find((block) => block.type === "text")?.text ?? "";
    expect(errorText).toContain("No browser tab exists with id missing-tab.");
    expect(errorText).toContain("browser panel on another computer: Windows Desktop, Windows");

    expect(shotResult.isError).toBe(false);
    const shotText = shotResult.content.find((block) => block.type === "text")?.text ?? "";
    expect(shotText).toContain(
      "Browser panel is on another computer (Windows Desktop, Windows), not this workspace's computer.",
    );
  });

  it("pre-allows for Claude every tool the pages endpoint lists, and previews a theme in pictures", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const { listed, preview } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpPagesServer.layer.pipe(
              Layer.provide(
                Layer.mock(AgentPages)({
                  assetsDirOf: () => null,
                  previewTheme: () =>
                    Effect.succeed({
                      outcome: "previewed",
                      text: "Checks: every readability check passes.",
                      shots: [
                        { layout: "thread", png },
                        { layout: "new-thread", png },
                      ],
                    }),
                }),
              ),
            ),
          );
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: false,
            room: false,
            pages: true,
          });
          const url = `${base}/mcp/pages`;
          const listed = yield* Effect.promise(() => listTools(url, credential.token));
          const preview = yield* Effect.promise(() =>
            callTool(url, credential.token, "preview_theme", { theme: {} }),
          );
          yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          return { listed, preview };
        }),
      ).pipe(onLoopback),
    );

    const tools = "tools" in listed ? listed.tools : [];
    expect(tools).toContain("show_theme");
    expect(tools).toContain("preview_theme");
    expect(tools).toContain("find_vscode_theme");
    // A tool Claude must ask about would stop every page and theme mid-turn.
    expect(tools.map((name) => `mcp__threadlines_pages__${name}`).toSorted()).toEqual(
      [...CLAUDE_PAGE_TOOL_IDS].toSorted(),
    );
    expect(preview.isError).toBe(false);
    expect(preview.content.map((block) => block.type)).toEqual(["text", "image", "image"]);
  });

  it("returns the page authoring guide from preview_page({ guide: true })", async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpPagesServer.layer.pipe(
              Layer.provide(
                Layer.mock(AgentPages)({
                  assetsDirOf: () => null,
                  preview: (_scope, input) =>
                    Effect.succeed(
                      input.guide === true
                        ? { outcome: "guide", text: "CSS vars: --background, --foreground" }
                        : { outcome: "refused", detail: "expected guide" },
                    ),
                }),
              ),
            ),
          );
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: false,
            room: false,
            pages: true,
          });
          const res = yield* Effect.promise(() =>
            callTool(`${base}/mcp/pages`, credential.token, "preview_page", { guide: true }),
          );
          yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          return res;
        }),
      ).pipe(onLoopback),
    );

    expect(result.isError).toBe(false);
    expect(result.content).toEqual([
      { type: "text", text: "CSS vars: --background, --foreground" },
    ]);
  });

  it("compacts on-demand room tools behind tool_help and tool_call while enforcing live scope, outside limits, and secret scrubbing", async () => {
    const soloThread = { ...ROOM_THREAD, participants: [] };
    const outsideMarked = {
      ...ROOM_THREAD,
      projectId: "project-1",
      outsideWork: [
        {
          participantId: null,
          connections: [{ connectionId: "connection-1", name: "Grok Bot" }],
        },
      ],
    };
    const scrubber = makeSecretScrubber();
    scrubber.watch("LIVE_KEY", "super-secret-value-12345");

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const soloBase = yield* serve(
            McpRoomServer.layer.pipe(
              Layer.provide(roomServerStubs(undefined, soloThread, scrubber)),
            ),
          );
          const soloUrl = `${soloBase}/mcp/room`;

          // Compact credential on a solo thread: only up-front tools + tool_help + tool_call.
          const compact = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
            compactDeferredTools: true,
          });
          // Non-compact credential: never sees tool_help/tool_call and cannot call them.
          const standard = yield* mcpSessionRegistry.credentialFor({
            sessionKey: participantSessionKey(THREAD, AGENT),
            browser: true,
            room: true,
          });
          // Side runtime never enables compactDeferredTools even if requested.
          const side = yield* mcpSessionRegistry.credentialFor({
            sessionKey: sideSessionKey(THREAD, SIDE_TURN, AGENT),
            browser: false,
            room: true,
            sideKind: "review",
            compactDeferredTools: true,
          });

          const compactListed = yield* Effect.promise(() => listTools(soloUrl, compact.token));
          const standardListed = yield* Effect.promise(() => listTools(soloUrl, standard.token));
          const sideListed = yield* Effect.promise(() => listTools(soloUrl, side.token));

          const compactTools = "tools" in compactListed ? compactListed.tools : [];
          expect(compactTools).toEqual(["app_guide", "secret_request", "tool_call", "tool_help"]);

          const standardTools = "tools" in standardListed ? standardListed.tools : [];
          expect(standardTools).not.toContain("tool_help");
          expect(standardTools).not.toContain("tool_call");
          expect(standardTools).toContain("schedule_create");
          expect(standardTools).toContain("schedule_delete");

          const sideTools = "tools" in sideListed ? sideListed.tools : [];
          expect(sideTools).not.toContain("tool_help");
          expect(sideTools).not.toContain("tool_call");

          // tool_help lists only live deferred tools for this solo thread (no room_review/room_hand_off).
          const helpAll = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_help"),
          );
          expect(helpAll.isError).toBe(false);
          const listedDeferredNames = (
            helpAll.structuredContent.tools as Array<{ name: string }>
          ).map((item) => item.name);
          expect(listedDeferredNames).toContain("schedule_create");
          expect(listedDeferredNames).toContain("schedule_delete");
          expect(listedDeferredNames).toContain("settings_change");
          expect(listedDeferredNames).toContain("ask_choice");
          expect(listedDeferredNames).toContain("thread_request_action");
          expect(listedDeferredNames).toContain("thread_archived");
          expect(listedDeferredNames).not.toContain("room_review");
          expect(listedDeferredNames).not.toContain("app_guide");

          // tool_help({ tool }) returns the exact parameter schema.
          const helpOne = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_help", { tool: "schedule_create" }),
          );
          expect(helpOne.isError).toBe(false);
          expect(helpOne.structuredContent.name).toBe("schedule_create");
          expect(helpOne.structuredContent.inputSchema).toBeTruthy();
          const peerHelp = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_help", { tool: "thread_peer_send" }),
          );
          expect(peerHelp.structuredContent).toMatchObject({
            description: expect.stringContaining("chat chip"),
            inputSchema: {
              properties: { targetProjectId: { type: "string" } },
              required: ["threadId", "message"],
            },
          });

          // Hidden multi-agent tool and direct up-front tool are both refused by tool_help and tool_call.
          const hiddenHelp = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_help", { tool: "room_review" }),
          );
          expect(hiddenHelp.isError).toBe(true);
          const directCall = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_call", { tool: "app_guide", arguments: {} }),
          );
          expect(directCall.isError).toBe(true);
          expect(directCall.content[0]?.text).toContain("directly");

          // Invalid arguments return an error with a tool_help hint.
          const badArgs = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_call", {
              tool: "schedule_create",
              arguments: {},
            }),
          );
          expect(badArgs.isError).toBe(true);
          expect(badArgs.content[0]?.text).toContain("tool_help");

          // Secret scrubber still fires inside RoomToolHandlersLive when dispatched via tool_call.
          const leakedSecret = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_call", {
              tool: "project_note_write",
              arguments: {
                title: "Leak",
                summary: "Should fail",
                text: "Contains super-secret-value-12345",
              },
            }),
          );
          expect(leakedSecret.isError).toBe(false);
          expect(leakedSecret.structuredContent.outcome).toBe("refused");
          expect(String(leakedSecret.structuredContent.detail)).toContain("LIVE_KEY");

          // Successful deferred tool call runs through RoomToolHandlersLive with full output.
          const available = yield* Effect.promise(() =>
            callTool(soloUrl, compact.token, "tool_call", {
              tool: "room_available_agents",
              arguments: {},
            }),
          );
          expect(available.isError).toBe(false);
          expect(Array.isArray(available.structuredContent.providers)).toBe(true);

          // Non-compact credentials are refused if they invoke tool_help or tool_call directly.
          const refusedStandard = yield* Effect.promise(() =>
            callTool(soloUrl, standard.token, "tool_help"),
          );
          expect(refusedStandard.isError).toBe(true);

          yield* mcpSessionRegistry.revoke(THREAD, compact.generation);
          yield* mcpSessionRegistry.revoke(
            participantSessionKey(THREAD, AGENT),
            standard.generation,
          );
          yield* mcpSessionRegistry.revoke(
            sideSessionKey(THREAD, SIDE_TURN, AGENT),
            side.generation,
          );
        }),
      ).pipe(onLoopback),
    );

    // Outside work limit is enforced through tool_call just like a direct call.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const limitedBase = yield* serve(
            McpRoomServer.layer.pipe(
              Layer.provide(roomServerStubs(undefined, outsideMarked, scrubber)),
            ),
          );
          const compact = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
            compactDeferredTools: true,
          });
          const limitedCall = yield* Effect.promise(() =>
            callTool(`${limitedBase}/mcp/room`, compact.token, "tool_call", {
              tool: "project_note_write",
              arguments: {
                title: "Blocked",
                summary: "Outside limit",
                text: "Safe text",
              },
            }),
          );
          expect(limitedCall.isError).toBe(false);
          expect(limitedCall.structuredContent.outcome).toBe("refused");
          expect(String(limitedCall.structuredContent.detail)).toContain("Grok Bot");
          yield* mcpSessionRegistry.revoke(THREAD, compact.generation);
        }),
      ).pipe(onLoopback),
    );
  });

  it("compacts theme tools behind tool_help and tool_call on /mcp/pages while preserving image blocks", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpPagesServer.layer.pipe(
              Layer.provide(
                Layer.mock(AgentPages)({
                  assetsDirOf: () => null,
                  previewTheme: () =>
                    Effect.succeed({
                      outcome: "previewed",
                      text: "Checks: every readability check passes.",
                      shots: [
                        { layout: "thread", png },
                        { layout: "new-thread", png },
                      ],
                    }),
                }),
              ),
            ),
          );
          const url = `${base}/mcp/pages`;
          const compact = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: false,
            room: false,
            pages: true,
            compactDeferredTools: true,
          });
          const standard = yield* mcpSessionRegistry.credentialFor({
            sessionKey: participantSessionKey(THREAD, AGENT),
            browser: false,
            room: false,
            pages: true,
          });

          const compactListed = yield* Effect.promise(() => listTools(url, compact.token));
          expect("tools" in compactListed ? compactListed.tools : []).toEqual([
            "preview_page",
            "show_page",
            "tool_call",
            "tool_help",
          ]);

          const help = yield* Effect.promise(() =>
            callTool(url, compact.token, "tool_help", { tool: "preview_theme" }),
          );
          expect(help.isError).toBe(false);
          expect(help.structuredContent.name).toBe("preview_theme");

          const preview = yield* Effect.promise(() =>
            callTool(url, compact.token, "tool_call", {
              tool: "preview_theme",
              arguments: { theme: {} },
            }),
          );
          expect(preview.isError).toBe(false);
          expect(preview.content.map((block) => block.type)).toEqual(["text", "image", "image"]);

          const refusedStandard = yield* Effect.promise(() =>
            callTool(url, standard.token, "tool_call", {
              tool: "preview_theme",
              arguments: { theme: {} },
            }),
          );
          expect(refusedStandard.isError).toBe(true);

          yield* mcpSessionRegistry.revoke(THREAD, compact.generation);
          yield* mcpSessionRegistry.revoke(
            participantSessionKey(THREAD, AGENT),
            standard.generation,
          );
        }),
      ).pipe(onLoopback),
    );
  });

  it("emits antigravity/alwaysLoad on up-front tools across all five MCP servers and supports toggling compactDeferredTools on live credentials", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            Layer.mergeAll(
              McpHttpServer.layer.pipe(
                Layer.provide(Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({})),
                Layer.provide(
                  Layer.succeed(ProjectionSnapshotQuery, {
                    getThreadShellById: () => Effect.succeed(Option.none()),
                    getThreadDetailById: () => Effect.succeed(Option.none()),
                  } as never),
                ),
              ),
              McpRoomServer.layer.pipe(Layer.provide(roomServerStubs(undefined, ROOM_THREAD))),
              McpPagesServer.layer.pipe(
                Layer.provide(Layer.mock(AgentPages)({ assetsDirOf: () => null })),
              ),
              McpCommandsServer.layer.pipe(Layer.provide(Layer.mock(CommandRuns)({}))),
              McpDeviceServer.layer.pipe(
                Layer.provide(Layer.mock(DeviceService)({})),
                Layer.provide(
                  Layer.succeed(ProjectionSnapshotQuery, {
                    getThreadShellById: () => Effect.succeed(Option.none()),
                    getThreadDetailById: () => Effect.succeed(Option.none()),
                  } as never),
                ),
              ),
            ),
          );

          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
            pages: true,
            commands: true,
            device: true,
            compactDeferredTools: true,
          });
          const side = yield* mcpSessionRegistry.credentialFor({
            sessionKey: sideSessionKey(THREAD, SIDE_TURN, AGENT),
            browser: false,
            room: true,
            sideKind: "review",
            compactDeferredTools: true,
          });
          // Normal thread key minted with `sideKind` must also refuse compact dispatch updates.
          const sideByKind = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: false,
            room: true,
            sideKind: "review",
            compactDeferredTools: true,
          });

          // Before flipping off compact mode, room and pages list tool_help / tool_call.
          const compactPages = yield* Effect.promise(() =>
            listTools(`${base}/mcp/pages`, credential.token),
          );
          expect("tools" in compactPages ? compactPages.tools : []).toContain("tool_help");

          // Toggling compactDeferredTools off on the live credential exposes all tools directly
          // while keeping side runtimes untouched.
          yield* mcpSessionRegistry.setCompactDeferredTools(THREAD, credential.generation, false);
          yield* mcpSessionRegistry.setCompactDeferredTools(
            sideSessionKey(THREAD, SIDE_TURN, AGENT),
            side.generation,
            true,
          );
          yield* mcpSessionRegistry.setCompactDeferredTools(THREAD, sideByKind.generation, true);
          const sideScope = yield* mcpSessionRegistry.resolve(side.token);
          const sideByKindScope = yield* mcpSessionRegistry.resolve(sideByKind.token);
          expect(sideScope?.compactDeferredTools).toBeUndefined();
          expect(sideByKindScope?.compactDeferredTools).toBeUndefined();

          const browserListed = yield* Effect.promise(() =>
            listTools(`${base}/mcp`, credential.token),
          );
          const roomListed = yield* Effect.promise(() =>
            listTools(`${base}/mcp/room`, credential.token),
          );
          const pagesListed = yield* Effect.promise(() =>
            listTools(`${base}/mcp/pages`, credential.token),
          );
          const commandsListed = yield* Effect.promise(() =>
            listTools(`${base}/mcp/commands`, credential.token),
          );
          const deviceListed = yield* Effect.promise(() =>
            listTools(`${base}/mcp/device`, credential.token),
          );

          if (
            !("metaByTool" in browserListed) ||
            !("metaByTool" in roomListed) ||
            !("metaByTool" in pagesListed) ||
            !("metaByTool" in commandsListed) ||
            !("metaByTool" in deviceListed)
          ) {
            throw new Error("Expected tools/list responses from all five MCP servers");
          }

          // Browser: 5 up-front tools (including hand-registered browser_screenshot) eager;
          // on-demand tools carry anthropic/alwaysLoad: false without antigravity/alwaysLoad.
          for (const name of [
            "browser_snapshot",
            "browser_screenshot",
            "browser_navigate",
            "browser_click",
            "browser_type",
          ]) {
            expect(browserListed.metaByTool[name]).toEqual({ "antigravity/alwaysLoad": true });
          }
          expect(browserListed.metaByTool["browser_tabs"]).toEqual({
            "anthropic/alwaysLoad": false,
          });

          // Room: direct tools (no tool_help/tool_call), up-front tools eager, on-demand lazy
          // (with thread_start marked eager on Antigravity so it bypasses call_mcp_tool).
          expect(roomListed.tools).not.toContain("tool_help");
          expect(roomListed.tools).not.toContain("tool_call");
          expect(roomListed.metaByTool["app_guide"]).toEqual({ "antigravity/alwaysLoad": true });
          expect(roomListed.metaByTool["room_ask"]).toEqual({ "antigravity/alwaysLoad": true });
          expect(roomListed.metaByTool["thread_start"]).toEqual({
            "anthropic/alwaysLoad": false,
            "antigravity/alwaysLoad": true,
          });
          expect(roomListed.metaByTool["schedule_create"]).toEqual({
            "anthropic/alwaysLoad": false,
          });

          // Pages: direct tools (no tool_help/tool_call), show_page/preview_page eager, themes lazy.
          expect(pagesListed.tools).not.toContain("tool_help");
          expect(pagesListed.metaByTool["show_page"]).toEqual({ "antigravity/alwaysLoad": true });
          expect(pagesListed.metaByTool["preview_page"]).toEqual({
            "antigravity/alwaysLoad": true,
          });
          expect(pagesListed.metaByTool["preview_theme"]).toEqual({
            "anthropic/alwaysLoad": false,
          });

          // Commands & device: hand-registered tools emit antigravity/alwaysLoad: true.
          expect(commandsListed.metaByTool["ask_user_to_run"]).toEqual({
            "antigravity/alwaysLoad": true,
          });
          for (const name of ["device_list", "device_open", "device_screenshot", "device_close"]) {
            expect(deviceListed.metaByTool[name]).toEqual({ "antigravity/alwaysLoad": true });
          }
          for (const name of ["device_info", "device_elements", "device_logs", "device_action"]) {
            expect(deviceListed.metaByTool[name]).toEqual({ "anthropic/alwaysLoad": false });
          }

          yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          yield* mcpSessionRegistry.revoke(THREAD, sideByKind.generation);
          yield* mcpSessionRegistry.revoke(
            sideSessionKey(THREAD, SIDE_TURN, AGENT),
            side.generation,
          );
        }),
      ).pipe(onLoopback),
    );
  });

  it("validates browser_click target has exactly one selector key before forwarding", async () => {
    const forwarded: Array<unknown> = [];
    const { empty, multi, valid } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpHttpServer.layer.pipe(
              Layer.provide(
                Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
                  invoke: ({ input }) =>
                    Effect.sync(() => {
                      forwarded.push(input);
                      return {
                        tabId: "tab-1",
                        url: "http://localhost:3000",
                        title: "App",
                        loading: false,
                        width: 800,
                        height: 600,
                      };
                    }),
                }),
              ),
              Layer.provide(
                Layer.succeed(ProjectionSnapshotQuery, {
                  getThreadShellById: () => Effect.succeed(Option.none()),
                  getThreadDetailById: () => Effect.succeed(Option.none()),
                } as never),
              ),
            ),
          );
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            pages: false,
          });
          const url = `${base}/mcp`;
          const empty = yield* Effect.promise(() =>
            callTool(url, credential.token, "browser_click", { target: {} }),
          );
          const multi = yield* Effect.promise(() =>
            callTool(url, credential.token, "browser_click", {
              target: { ref: "e1", text: "Save" },
            }),
          );
          const valid = yield* Effect.promise(() =>
            callTool(url, credential.token, "browser_click", { target: { ref: "e1" } }),
          );
          yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          return { empty, multi, valid };
        }),
      ).pipe(onLoopback),
    );

    expect(empty.isError).toBe(true);
    expect(multi.isError).toBe(true);
    expect(valid.isError).toBe(false);
    expect(forwarded).toEqual([{ target: { ref: "e1" } }]);
  });

  /**
   * Room asks wait minutes for an answer inside a tool call, and a request is
   * stopped only when its last waiter leaves. That needs the HTTP server to
   * interrupt a tool handler whose client went away.
   */
  it("interrupts a tool handler when its client drops the call", async () => {
    let interrupted = false;
    let started = false;
    const WaitTool = Tool.make("wait", { success: Schema.String });
    const WaitToolkit = Toolkit.make(WaitTool);
    const handlers = WaitToolkit.toLayer({
      wait: () =>
        Effect.sync(() => {
          started = true;
        }).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            }),
          ),
        ),
    });
    const routes = McpServer.toolkit(WaitToolkit).pipe(
      Layer.provide(handlers),
      Layer.provideMerge(
        McpServer.layerHttp({
          name: "wait",
          version: "1",
          path: "/wait",
          protocols: [McpProtocol.v2025_06_18],
        }),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(Layer.fresh(routes));
          yield* Effect.promise(async () => {
            const opened = await openSession(`${base}/wait`, "unused");
            if (!("session" in opened)) throw new Error("no session");
            const abort = new AbortController();
            const call = post(
              `${base}/wait`,
              "unused",
              {
                jsonrpc: "2.0",
                id: 9,
                method: "tools/call",
                params: { name: "wait", arguments: {} },
              },
              opened.session,
              abort.signal,
            ).catch(() => undefined);
            await waitFor(() => started);
            abort.abort();
            await call;
            await waitFor(() => interrupted);
          });
        }),
      ).pipe(onLoopback),
    );

    expect(started).toBe(true);
    expect(interrupted).toBe(true);
  });

  it("returns crisp one-line server instructions on initialize across all five endpoints", async () => {
    const initialized = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            Layer.mergeAll(
              McpHttpServer.layer,
              McpCommandsServer.layer,
              McpDeviceServer.layer,
              McpPagesServer.layer,
              McpRoomServer.layer,
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  RoomServerStubs,
                  Layer.mock(CommandRuns)({}),
                  Layer.mock(DeviceService)({}),
                  Layer.mock(AgentPages)({ assetsDirOf: () => null }),
                ),
              ),
            ),
          );
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: true,
            pages: true,
            commands: true,
            device: true,
          });
          const guideOnly = yield* mcpSessionRegistry.credentialFor({
            sessionKey: RUN_THREAD,
            browser: false,
            room: true,
            guideOnly: true,
          });
          const reviewer = yield* mcpSessionRegistry.credentialFor({
            sessionKey: sideSessionKey(THREAD, SIDE_TURN, AGENT),
            browser: false,
            room: true,
            sideKind: "review",
          });
          const result = yield* Effect.promise(async () => ({
            browser: await openSession(`${base}/mcp`, credential.token),
            commands: await openSession(`${base}/mcp/commands`, credential.token),
            device: await openSession(`${base}/mcp/device`, credential.token),
            pages: await openSession(`${base}/mcp/pages`, credential.token),
            room: await openSession(`${base}/mcp/room`, credential.token),
            roomGuideOnly: await openSession(`${base}/mcp/room`, guideOnly.token),
            roomReviewer: await openSession(`${base}/mcp/room`, reviewer.token),
          }));
          yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          yield* mcpSessionRegistry.revoke(RUN_THREAD, guideOnly.generation);
          yield* mcpSessionRegistry.revoke(
            sideSessionKey(THREAD, SIDE_TURN, AGENT),
            reviewer.generation,
          );
          return result;
        }),
      ).pipe(onLoopback),
    );

    expect(initialized.browser).toMatchObject({
      status: 200,
      instructions: McpHttpServer.BROWSER_MCP_SERVER_INSTRUCTIONS,
    });
    expect(initialized.commands).toMatchObject({
      status: 200,
      instructions: McpCommandsServer.COMMANDS_MCP_SERVER_INSTRUCTIONS,
    });
    expect(initialized.device).toMatchObject({
      status: 200,
      instructions: McpDeviceServer.DEVICE_MCP_SERVER_INSTRUCTIONS,
    });
    expect(initialized.pages).toMatchObject({
      status: 200,
      instructions: McpPagesServer.PAGES_MCP_SERVER_INSTRUCTIONS,
    });
    expect(initialized.room).toMatchObject({
      status: 200,
      instructions: expect.stringContaining("room coordination"),
    });
    // Agents learn from this line that the choice tool also takes typed answers.
    expect("instructions" in initialized.room ? initialized.room.instructions : "").toContain(
      "choice and typed-answer questions",
    );
    expect(initialized.roomGuideOnly).toMatchObject({
      status: 200,
      instructions: expect.stringContaining("app guide"),
    });
    expect(
      "instructions" in initialized.roomGuideOnly ? initialized.roomGuideOnly.instructions : "",
    ).not.toContain("room coordination");
    expect(initialized.roomReviewer).toMatchObject({
      status: 200,
      instructions: "Threadlines workspace tools for this session: checkout git diff.",
    });
  });

  it("authenticates POST /mcp/device/activity and validates its payload", async () => {
    const reported: Array<{
      readonly token: string;
      readonly command: string;
      readonly phase: string;
    }> = [];
    const statuses = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpDeviceServer.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  RoomServerStubs,
                  Layer.mock(DeviceService)({
                    reportAgentActivity: (token, report) =>
                      Effect.sync(() => {
                        if (token !== "valid-device-token") return false;
                        reported.push({ token, command: report.command, phase: report.phase });
                        return true;
                      }),
                  }),
                ),
              ),
            ),
          );
          return yield* Effect.promise(async () => {
            const ok = await fetch(`${base}/mcp/device/activity`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer valid-device-token",
              },
              body: JSON.stringify({ phase: "start", command: "press", runId: "run-1" }),
            });
            const wrongToken = await fetch(`${base}/mcp/device/activity`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer wrong-token",
              },
              body: JSON.stringify({ phase: "start", command: "press", runId: "run-1" }),
            });
            const badBody = await fetch(`${base}/mcp/device/activity`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer valid-device-token",
              },
              body: JSON.stringify({ phase: "invalid" }),
            });
            return { ok: ok.status, wrongToken: wrongToken.status, badBody: badBody.status };
          });
        }),
      ).pipe(onLoopback),
    );

    expect(statuses).toEqual({ ok: 202, wrongToken: 401, badBody: 400 });
    expect(reported).toEqual([{ token: "valid-device-token", command: "press", phase: "start" }]);
  });

  it("prepends windowed-emulator warnings to device_open text and counts schema validation errors separately", async () => {
    const recorded: Array<{
      readonly event: string;
      readonly properties: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    const results = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const base = yield* serve(
            McpDeviceServer.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  RoomServerStubs,
                  Layer.succeed(AnalyticsService, {
                    record: (event, properties) =>
                      Effect.sync(() => {
                        recorded.push({ event, properties });
                      }),
                    flush: Effect.void,
                    consent: {
                      isEnabledSync: () => true,
                      onDisabled: () => () => {},
                    },
                  }),
                  Layer.mock(DeviceService)({
                    state: Effect.succeed({ enabled: true, agentAccessEnabled: true } as never),
                    list: () =>
                      Effect.succeed({
                        hostStatus: "ready",
                        devices: [
                          {
                            id: "emulator-5554",
                            platform: "android",
                            name: "fat-play-pixel10",
                            version: "Android 17.0",
                            booted: true,
                            physical: false,
                          },
                        ],
                      } as never),
                    agentOpen: () =>
                      Effect.succeed({
                        device: {
                          id: "emulator-5554",
                          platform: "android",
                          name: "fat-play-pixel10",
                          version: "Android 17.0",
                          booted: true,
                          physical: false,
                        },
                        session: {} as never,
                        command: "/state/device/bin/agent-device",
                        agentSession: "tl-session",
                        windowedEmulator: true,
                      } as never),
                  }),
                ),
              ),
            ),
          );
          const credential = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: false,
            room: false,
            device: true,
          });
          try {
            const url = `${base}/mcp/device`;
            const opened = yield* Effect.promise(() =>
              callTool(url, credential.token, "device_open", { deviceId: "emulator-5554" }),
            );
            const invalid = yield* Effect.promise(() =>
              callTool(url, credential.token, "device_open", { platform: "blackberry" }),
            );
            return { opened, invalid };
          } finally {
            yield* mcpSessionRegistry.revoke(THREAD, credential.generation);
          }
        }),
      ).pipe(onLoopback),
    );

    expect(results.opened.isError).toBe(false);
    expect(results.opened.content[0]?.text).toContain("Warning: fat-play-pixel10 (emulator-5554)");
    expect(results.opened.content[0]?.text).toContain('wait text "Done" 15000');
    expect(results.invalid.isError).toBe(true);
    expect(recorded).toContainEqual({
      event: "device.tool_calls",
      properties: { tool: "device_open", outcome: "ok", count: 1 },
    });
    expect(recorded).toContainEqual({
      event: "device.tool_calls",
      properties: { tool: "device_open", outcome: "validation_error", count: 1 },
    });
  });
});

describe("tool input schemas", () => {
  // MCP clients refuse a tools/list whose inputSchema isn't an object; Claude
  // Code then drops the whole server. `parameters: Schema.Struct({})` becomes
  // "object or array", so a tool without inputs leaves `parameters` out.
  it("describe every tool's input as an object", () => {
    const tools: ReadonlyArray<Tool.Any> = [
      ...Object.values(McpRoomServer.RoomEndpointToolkit.tools),
      ...Object.values(BrowserStandardToolkit.tools),
      ...Object.values(BrowserScreenshotToolkit.tools),
      ...Object.values(ConnectToolkit.tools),
      ...DEVICE_TOOLS,
      AskUserToRunTool,
      ShowPageTool,
      PreviewPageTool,
      ShowThemeTool,
      PreviewThemeTool,
      FindVsCodeThemeTool,
    ];
    for (const tool of tools) {
      expect(Tool.getJsonSchema(tool).type, tool.name).toBe("object");
    }
  });

  // `Schema.optional` wraps properties in `anyOf: [T, { type: "null" }]` and
  // `Schema.Number` wraps numbers in `anyOf: [number, Infinity/NaN]`, which
  // bloats tool schemas and causes providers that strip `anyOf` (Antigravity)
  // to drop the field's type and description. Use `Schema.optionalKey` and
  // `Schema.Finite` (or `Schema.Int`) instead.
  it("avoids Schema.optional null-union and Schema.Number Infinity/NaN bloat on Threadlines MCP tool inputs", () => {
    const tools: ReadonlyArray<Tool.Any> = [
      ...Object.values(McpRoomServer.RoomEndpointToolkit.tools),
      ...Object.values(BrowserStandardToolkit.tools),
      ...Object.values(BrowserScreenshotToolkit.tools),
      ...DEVICE_TOOLS,
      AskUserToRunTool,
      ShowPageTool,
      PreviewPageTool,
      ShowThemeTool,
      PreviewThemeTool,
      FindVsCodeThemeTool,
    ];
    // Explicitly nullable parameters (null has distinct runtime semantics).
    const allowedNullablePaths = new Set(["browser_resize.width", "browser_resize.height"]);
    const walk = (node: unknown, path: string) => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (Array.isArray(obj.anyOf)) {
        const hasNull = obj.anyOf.some(
          (branch) =>
            typeof branch === "object" &&
            branch !== null &&
            (branch as { type?: unknown }).type === "null",
        );
        if (hasNull && !allowedNullablePaths.has(path)) {
          throw new Error(
            `${path} emits anyOf with null; use Schema.optionalKey instead of Schema.optional`,
          );
        }
        const hasInfinity = obj.anyOf.some(
          (branch) =>
            typeof branch === "object" &&
            branch !== null &&
            Array.isArray((branch as { enum?: unknown }).enum) &&
            (branch as { enum: Array<unknown> }).enum.includes("Infinity"),
        );
        if (hasInfinity) {
          throw new Error(
            `${path} emits Infinity/NaN enum; use Schema.Finite instead of Schema.Number`,
          );
        }
        for (const branch of obj.anyOf) walk(branch, path);
      }
      if (obj.properties && typeof obj.properties === "object") {
        for (const [key, value] of Object.entries(obj.properties as Record<string, unknown>)) {
          walk(value, `${path}.${key}`);
        }
      }
      if (obj.additionalProperties && typeof obj.additionalProperties === "object") {
        walk(obj.additionalProperties, `${path}.*`);
      }
      if (obj.patternProperties && typeof obj.patternProperties === "object") {
        for (const [pattern, value] of Object.entries(
          obj.patternProperties as Record<string, unknown>,
        )) {
          walk(value, `${path}[${pattern}]`);
        }
      }
      if (obj.items) walk(obj.items, `${path}[]`);
      if (Array.isArray(obj.prefixItems)) {
        for (const [index, item] of obj.prefixItems.entries()) {
          walk(item, `${path}[${index}]`);
        }
      }
      for (const keyword of ["oneOf", "allOf"] as const) {
        if (Array.isArray(obj[keyword])) {
          for (const branch of obj[keyword]) walk(branch, path);
        }
      }
      for (const defsKey of ["$defs", "definitions"] as const) {
        if (obj[defsKey] && typeof obj[defsKey] === "object") {
          for (const [name, value] of Object.entries(obj[defsKey] as Record<string, unknown>)) {
            walk(value, `${path}.${defsKey}.${name}`);
          }
        }
      }
    };
    for (const tool of tools) {
      walk(Tool.getJsonSchema(tool), tool.name);
    }

    // Negative fixtures: ensure nested record values and `$defs` are checked.
    const badRecordTool = Tool.make("bad_record", {
      parameters: Schema.Struct({
        counts: Schema.Record(Schema.String, Schema.Number),
      }),
      success: Schema.Void,
    });
    expect(() => walk(Tool.getJsonSchema(badRecordTool), "bad_record")).toThrow(
      /Infinity\/NaN enum/,
    );
    expect(() =>
      walk(
        {
          type: "object",
          $defs: {
            Nested: {
              anyOf: [{ type: "string" }, { type: "null" }],
            },
          },
        },
        "bad_defs",
      ),
    ).toThrow(/anyOf with null/);
  });
});
