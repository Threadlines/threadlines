/**
 * The OpenCode adapter against a scripted OpenCode: requests are recorded,
 * and the test plays the server's event frames (shapes as recorded from
 * OpenCode 2.0.22) and checks the runtime events that come out.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  ApprovalRequestId,
  MessageId,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  RuntimeTaskId,
  type RuntimeUsageLimit,
  type ServerProviderSlashCommand,
  ThreadId,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import {
  TokenUsageTelemetry,
  type TokenUsageTelemetrySample,
} from "../../telemetry/TokenUsageTelemetry.ts";
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import { stageOpenCodePeerSend } from "../../mcp/openCodePeerMessages.ts";
import { openCodeRoomServerName, openCodeThreadToolKey } from "../opencode/OpenCodeRules.ts";
import type { OpenCodeClient } from "../opencode/OpenCodeClient.ts";
import { OPENCODE_SESSION_TOOL_DENIES } from "../opencode/OpenCodeRules.ts";
import { openCodeServerEnvironment } from "../opencode/OpenCodeServer.ts";
import { decodeOpenCodeFrame } from "../opencode/OpenCodeEvents.ts";
import type {
  OpenCodeServerManagerShape,
  OpenCodeServerSignal,
} from "../opencode/OpenCodeServerManager.ts";
import { makeOpenCodeAdapter } from "./OpenCodeAdapter.ts";
import { OPENCODE_SUGGESTION_PROMPT } from "./OpenCodePromptSuggestions.ts";

const INSTANCE_ID = ProviderInstanceId.make("opencode");
const ROOT = "ses_root";

interface Call {
  readonly method: string;
  readonly input: unknown;
}

/** Only what the adapter calls; every call is recorded. */
function fakeClient(
  calls: Array<Call>,
  overrides: Record<
    string,
    (input: any, requestOptions?: { readonly signal?: AbortSignal }) => unknown
  > = {},
) {
  const call =
    (
      method: string,
      result: (input: any, requestOptions?: { readonly signal?: AbortSignal }) => unknown = () =>
        undefined,
    ) =>
    async (input: unknown, requestOptions?: { readonly signal?: AbortSignal }) => {
      calls.push({ method, input });
      return (overrides[method] ?? result)(input, requestOptions);
    };
  return {
    agent: {
      list: call("agent.list", () => ({
        data: [
          {
            id: "build",
            mode: "primary",
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
          {
            id: "plan",
            mode: "primary",
            permissions: [{ action: "edit", resource: "*", effect: "deny" }],
          },
        ],
      })),
    },
    location: { reload: call("location.reload") },
    config: {
      shells: call("config.shells", () => []),
      get: call("config.get", () => []),
    },
    file: { read: call("file.read", () => Promise.reject(new Error("not found"))) },
    model: { list: call("model.list", () => ({ data: [] })) },
    mcp: { list: call("mcp.list", () => ({ data: [] })) },
    experimental: {
      mcp: {
        app: { resource: call("mcp.app.resource"), call: call("mcp.app.call") },
        add: call("mcp.add"),
        remove: call("mcp.remove"),
      },
      session: {
        instructions: { entry: { put: call("instructions.put") } },
        contextUsage: call("session.contextUsage", () => Promise.reject(new Error("not found"))),
      },
      job: { list: call("job.list", () => []), cancel: call("job.cancel") },
    },
    command: { list: call("command.list", () => ({ data: [] })) },
    permission: { reply: call("permission.reply"), list: call("permission.list", () => []) },
    shell: {
      remove: call("shell.remove"),
      get: call("shell.get"),
      output: call("shell.output", () => ({
        location: {},
        data: { output: "", cursor: 0, size: 0, truncated: false },
      })),
      list: call("shell.list", () => ({ location: {}, data: [] })),
    },
    message: { list: call("message.list", () => ({ data: [], cursor: {} })) },
    session: {
      create: call("session.create", () => ({ id: ROOT, location: { directory: "/" } })),
      get: call("session.get", () => ({ id: ROOT })),
      update: call("session.update"),
      prompt: call("session.prompt", (input) => ({ id: input.id })),
      generate: call("session.generate", () => ({
        text: "",
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        cost: 0,
      })),
      command: call("session.command"),
      interrupt: call("session.interrupt", () => ({ interrupted: true })),
      active: call("session.active", () => ({})),
      list: call("session.list", () => ({ data: [] })),
      switchAgent: call("session.switchAgent"),
      switchModel: call("session.switchModel"),
      inbox: { list: call("session.inbox.list", () => []), cancel: call("session.inbox.cancel") },
      form: {
        list: call("form.list", () => []),
        reply: call("form.reply"),
        cancel: call("form.cancel"),
      },
    },
  } as unknown as OpenCodeClient;
}

function frame(type: string, data: Record<string, unknown>) {
  return { id: "evt_x", created: Date.now(), type, data };
}

const harnessWith = (
  overrides: Record<
    string,
    (input: any, requestOptions?: { readonly signal?: AbortSignal }) => unknown
  > = {},
  options: {
    readonly serverUrl?: string;
    readonly external?: boolean;
    readonly isRunning?: boolean;
    readonly onSessionCommands?: (
      sessionKey: string,
      commands: ReadonlyArray<ServerProviderSlashCommand> | undefined,
    ) => Effect.Effect<void>;
    readonly onCatalogChanged?: Effect.Effect<void>;
    readonly readUsageLimit?: Effect.Effect<RuntimeUsageLimit | undefined>;
    readonly promptSuggestions?: {
      readonly shouldSuggest: (modelSlug: string | undefined) => Effect.Effect<boolean>;
    };
    readonly omitSessionGenerate?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly environment?: NodeJS.ProcessEnv;
  } = {},
) =>
  Effect.gen(function* () {
    const calls: Array<Call> = [];
    const signals = yield* PubSub.unbounded<OpenCodeServerSignal>();
    const client = fakeClient(calls, overrides);
    if (options.omitSessionGenerate) {
      delete (client.session as unknown as Record<string, unknown>).generate;
    }
    const active = {
      generation: 1,
      server: {
        url: options.serverUrl ?? "http://127.0.0.1:1",
        client,
        version: "2.0.22",
        external: options.external ?? false,
        exited: Effect.never,
        pid: null,
      },
      streamReady: Effect.void,
    };
    const manager: OpenCodeServerManagerShape = {
      server: Effect.succeed(active),
      lease: Effect.void,
      retire: Effect.void,
      withServer: (use) => Effect.scoped(use(active)),
      signals: Stream.fromPubSub(signals),
      running: Effect.succeed(options.isRunning === false ? undefined : active.server),
    };
    const adapter = yield* makeOpenCodeAdapter({
      instanceId: INSTANCE_ID,
      settings: {
        enabled: true,
        binaryPath: "opencode",
        serverUrl: options.external ? (options.serverUrl ?? "http://127.0.0.1:1") : "",
        serverPassword: "",
        accountFolder: "",
        customModels: [],
      },
      manager,
      ...(options.onSessionCommands ? { onSessionCommands: options.onSessionCommands } : {}),
      ...(options.onCatalogChanged ? { onCatalogChanged: options.onCatalogChanged } : {}),
      ...(options.readUsageLimit ? { readUsageLimit: options.readUsageLimit } : {}),
      ...(options.promptSuggestions ? { promptSuggestions: options.promptSuggestions } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
      environment: options.environment ?? {},
    });
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const allEvents: Array<ProviderRuntimeEvent> = [];
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => {
        allEvents.push(event);
        return Queue.offer(events, event);
      }),
      Effect.forkScoped,
    );
    // Let the adapter's signal loop subscribe before anything is published.
    yield* Effect.sleep(Duration.millis(10));

    const send = (type: string, data: Record<string, unknown>) => {
      const decoded = decodeOpenCodeFrame(frame(type, data));
      if (decoded._tag !== "Event") throw new Error(`frame ${type} did not decode`);
      return PubSub.publish(signals, { _tag: "Event", generation: 1, event: decoded.event });
    };
    const next = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (predicate(event)) return event;
        }
      }).pipe(Effect.timeout(Duration.seconds(5)));
    const drain = Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(30));
      return yield* Queue.takeAll(events);
    });

    const threadId = ThreadId.make("thread-1");
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-adapter-")));
    return { adapter, calls, signals, events, allEvents, send, next, drain, threadId, cwd };
  });
const harness = harnessWith();

const waitUntil = (label: string, check: () => boolean, timeoutMs = 5_000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
      yield* Effect.sleep(Duration.millis(5));
    }
  });

/** Has OpenCode ask about shell commands, and tells whether each ran without the user. */
const shellAsker = ({
  calls,
  allEvents,
  send,
}: {
  readonly calls: ReadonlyArray<Call>;
  readonly allEvents: ReadonlyArray<ProviderRuntimeEvent>;
  readonly send: (type: string, data: Record<string, unknown>) => Effect.Effect<boolean>;
}) => {
  let asks = 0;
  const ask = (input: Record<string, unknown> | undefined, resources = [String(input?.command)]) =>
    Effect.gen(function* () {
      asks += 1;
      const permissionId = `per_${asks}`;
      const call = { sessionID: ROOT, assistantMessageID: "msg_a", id: `call_${asks}` };
      if (input) {
        yield* send("session.tool.input.started", { ...call, name: "shell" });
        yield* send("session.tool.called", { ...call, input, executed: false });
      }
      yield* send("permission.asked", {
        id: permissionId,
        sessionID: ROOT,
        action: "shell",
        resources,
        save: [],
        source: { type: "tool", messageID: "msg_a", id: call.id },
      });
      const isRan = () =>
        calls.some(
          ({ method, input: reply }) =>
            method === "permission.reply" &&
            (reply as { requestID: string }).requestID === permissionId &&
            (reply as { decision: string }).decision === "once",
        );
      const isAsked = () =>
        allEvents.some(
          (event) =>
            event.type === "request.opened" &&
            (event.raw as { payload?: { id?: string } } | undefined)?.payload?.id === permissionId,
        );
      yield* waitUntil(`permission decision for ${permissionId}`, () => isRan() || isAsked());
      return isRan() ? "ran" : "asked";
    });
  const lastAsked = () => {
    const event = allEvents.findLast((candidate) => candidate.type === "request.opened");
    return event?.type === "request.opened" ? event.payload : undefined;
  };
  return { ask, lastAsked, lastCallId: () => `call_${asks}` };
};

/** Plays a shell call that OpenCode moves to the background as `shellId`. */
const backgroundShell = (
  send: (type: string, data: Record<string, unknown>) => Effect.Effect<boolean>,
  shellId: string,
) =>
  Effect.gen(function* () {
    yield* send("session.tool.input.started", {
      sessionID: ROOT,
      assistantMessageID: "msg_a",
      id: `call_${shellId}`,
      name: "shell",
    });
    yield* send("session.tool.called", {
      sessionID: ROOT,
      assistantMessageID: "msg_a",
      id: `call_${shellId}`,
      input: { command: "npm run dev" },
      executed: false,
    });
    yield* send("session.tool.success", {
      sessionID: ROOT,
      id: `call_${shellId}`,
      metadata: { status: "running", shellID: shellId },
    });
  });

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "opencode-adapter-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("OpenCodeAdapter", () => {
  it("enables apps on managed servers and respects explicit OpenCode flag overrides", () => {
    const flags = (value: string) =>
      openCodeServerEnvironment({ OPENCODE_FLAGS: value }, "pw").OPENCODE_FLAGS;
    expect(flags("")).toBe("mcp_apps");
    expect(flags("rich_media")).toBe("rich_media,mcp_apps");
    expect(flags("mcp_apps")).toBe("mcp_apps");
    expect(flags("rich_media, -mcp_apps")).toBe("rich_media,-mcp_apps");
  });

  it("turns automations off on managed servers and keeps the user's inline config", () => {
    const content = (value?: string) =>
      openCodeServerEnvironment({ OPENCODE_CONFIG_CONTENT: value }, "pw").OPENCODE_CONFIG_CONTENT!;
    expect(JSON.parse(content())).toEqual({ automations: false });
    expect(JSON.parse(content('{ "model": "a/b", /* mine */ "automations": true, }'))).toEqual({
      model: "a/b",
      automations: false,
    });
    // Unreadable content is OpenCode's to report, not ours to replace.
    expect(content("{ broken")).toBe("{ broken");
  });

  it.live("says a command failed when it exits with an error", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      for (const [exit, status] of [
        [0, "completed"],
        [2, "failed"],
      ] as const) {
        const call = { sessionID: ROOT, assistantMessageID: "msg_a", id: `call_${exit}` };
        yield* send("session.tool.input.started", { ...call, name: "shell" });
        yield* send("session.tool.called", { ...call, input: { command: "tsc" }, executed: false });
        // OpenCode calls both a success.
        yield* send("session.tool.success", { ...call, metadata: { status: "completed", exit } });
        const ended = yield* next((e) => e.type === "item.completed" && e.itemId === call.id);
        expect(ended.payload).toMatchObject({ status, data: { item: { exitCode: exit } } });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("keeps app data separate from the model output and ignores ordinary tool results", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harnessWith({
        "mcp.list": () => ({ data: [{ name: "charts" }] }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("chart"), input: "plot" });
      const input = { region: "east" };
      const resourceUri = "ui://charts/view";
      const content = [{ type: "text", text: "model" }];
      const app = {
        server: "charts\u{1F4C8}v2",
        resourceUri,
        content: [{ type: "text", text: "view" }],
        structuredContent: { count: 5 },
        meta: { label: "private" },
      };
      const play = (id: string, name: string, metadata: unknown) =>
        Effect.gen(function* () {
          const base = { sessionID: ROOT, assistantMessageID: "msg_a", id };
          yield* send("session.tool.input.started", { ...base, name });
          yield* send("session.tool.called", { ...base, input, executed: false });
          yield* send("session.tool.success", { ...base, content, metadata });
          return yield* next((e) => e.type === "item.completed" && e.itemId === id);
        });
      const event = yield* play("app", "charts__v2_show_chart", { mcpApp: app });
      expect(event.payload).toMatchObject({
        itemType: "mcp_tool_call",
        data: { server: app.server, tool: "show_chart", result: { content } },
        mcpApp: {
          server: app.server,
          tool: "show_chart",
          arguments: input,
          resourceUri,
          result: {
            content: app.content,
            structuredContent: app.structuredContent,
            _meta: app.meta,
          },
        },
      });
      for (const [id, metadata] of Object.entries({
        ordinary: {},
        wrongServer: { mcpApp: app },
        invalidUri: { mcpApp: { ...app, server: "charts", resourceUri: "https://example.org" } },
        resultOnly: { _meta: { ui: { resourceUri } } },
      })) {
        const ordinary = yield* play(id, "charts_show", metadata);
        expect(ordinary.payload).not.toHaveProperty("mcpApp");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("reads app documents and calls tools on the session's server without a turn", () =>
    Effect.gen(function* () {
      const server = "charts";
      const uri = "ui://charts/view";
      const contents = [
        {
          type: "text",
          uri,
          text: "<main/>",
          mimeType: "text/html;profile=mcp-app",
          _meta: { ui: { prefersBorder: true } },
        },
        { type: "blob", uri, blob: "YQ==" },
      ];
      const result = {
        content: [{ type: "text", text: "failed" }],
        structuredContent: { count: 1 },
        _meta: { code: 42 },
        isError: true,
      };
      const { adapter, calls, threadId, cwd } = yield* harnessWith({
        "mcp.app.resource": () => ({ data: { server, uri, contents } }),
        "mcp.app.call": () => ({ data: result }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      expect(yield* adapter.readMcpResource!(threadId, { server, uri })).toEqual(contents);
      expect(
        yield* adapter.callMcpTool!(threadId, { server, tool: "refresh", arguments: { page: 2 } }),
      ).toEqual(result);
      const target = { server, sessionID: ROOT, location: { directory: cwd } };
      expect(
        calls.filter((c) => c.method.startsWith("mcp.app.") || c.method === "session.prompt"),
      ).toEqual([
        { method: "mcp.app.resource", input: { ...target, uri } },
        { method: "mcp.app.call", input: { ...target, name: "refresh", arguments: { page: 2 } } },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("rejects malformed documents and drops invalid optional tool fields", () =>
    Effect.gen(function* () {
      const { adapter, threadId, cwd } = yield* harnessWith({
        "mcp.app.resource": () => ({ data: { contents: [null] } }),
        "mcp.app.call": () => ({
          data: { content: [null, { type: "text", text: "ok" }], structuredContent: 7, _meta: [] },
        }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const server = "charts";
      expect(
        yield* Effect.flip(adapter.readMcpResource!(threadId, { server, uri: "ui://charts/view" })),
      ).toMatchObject({
        method: "mcp.app.resource",
        detail: "Invalid MCP resource response.",
      });
      expect(
        yield* adapter.callMcpTool!(threadId, { server, tool: "refresh", arguments: {} }),
      ).toEqual({
        content: [{ type: "text", text: "ok" }],
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("maps app request failures, rejects missing sessions and aborts stalled calls", () =>
    Effect.gen(function* () {
      let signal: AbortSignal | undefined;
      const { adapter, threadId, cwd } = yield* harnessWith({
        "mcp.app.resource": () => Promise.reject({ _tag: "AppRefused", message: "disabled" }),
        "mcp.app.call": (_, options) => {
          signal = options?.signal;
          return new Promise(() => {});
        },
      });
      const read = () =>
        adapter.readMcpResource!(threadId, { server: "charts", uri: "ui://charts/view" });
      expect((yield* Effect.flip(read()))._tag).toBe("ProviderAdapterSessionNotFoundError");
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      expect(yield* Effect.flip(read())).toMatchObject({
        _tag: "ProviderAdapterRequestError",
        method: "mcp.app.resource",
        detail: "AppRefused: disabled",
      });
      yield* Effect.gen(function* () {
        const request = yield* adapter.callMcpTool!(threadId, {
          server: "charts",
          tool: "refresh",
          arguments: {},
        }).pipe(Effect.flip, Effect.forkScoped);
        yield* TestClock.adjust("31 seconds");
        expect(yield* Fiber.join(request)).toMatchObject({
          _tag: "ProviderAdapterRequestError",
          method: "mcp.app.call",
          detail: "Timed out.",
        });
        expect(signal?.aborted).toBe(true);
      }).pipe(Effect.provide(TestClock.layer()));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "confirms a staged peer send only from the active root using its own tool, exact arguments, and unused receipt",
    () =>
      Effect.gen(function* () {
        const { adapter, send, next, drain, threadId, cwd } = yield* harness;
        yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access", roomTools: true });
        const [scope] = yield* mcpSessionRegistry.sharingDirectory(cwd);
        if (!scope) throw new Error("Test runtime has no MCP scope");
        const turn = yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("peer"),
          input: "send a notice",
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_peer" });
        const input = {
          threadId: "destination",
          targetProjectId: "destination-project",
          message: "Build passed.",
          mode: "quiet" as const,
        };
        const confirmed: string[] = [];
        const receipt = stageOpenCodePeerSend(scope, input, (turnId) =>
          Effect.sync(() => {
            confirmed.push(turnId);
            return { outcome: "asked_user", detail: "Approval requested." };
          }),
        );
        expect(receipt).toBeTypeOf("string");
        const content = [
          { type: "text", text: JSON.stringify({ outcome: "awaiting_provider", receipt }) },
        ];
        const tool = `${openCodeRoomServerName(openCodeThreadToolKey(threadId))}_thread_peer_send`;
        const call = (id: string, name: string, args: typeof input, sessionID = ROOT) =>
          Effect.gen(function* () {
            yield* send("session.tool.input.started", {
              sessionID,
              assistantMessageID: "assistant",
              id,
              name,
            });
            yield* send("session.tool.called", { sessionID, id, input: args });
            yield* send("session.tool.success", { sessionID, id, content });
            yield* drain;
          });
        yield* send("session.created", {
          sessionID: "ses_child",
          parentID: ROOT,
          agent: "general",
        });
        yield* call("child-session", tool, input, "ses_child");
        yield* call("wrong-server", "threadlines_r_deadbeef_thread_peer_send", input);
        yield* call("wrong-args", tool, { ...input, message: "Different text." });
        yield* call("wrong-project", tool, { ...input, targetProjectId: "different-project" });
        expect(confirmed).toEqual([]);
        yield* send("session.tool.input.started", {
          sessionID: ROOT,
          assistantMessageID: "assistant",
          id: "real-call",
          name: tool,
        });
        yield* send("session.tool.called", { sessionID: ROOT, id: "real-call", input });
        yield* send("session.tool.success", { sessionID: ROOT, id: "real-call", content });
        const result = yield* next((e) => e.type === "item.completed" && e.itemId === "real-call");
        expect(result.payload).toMatchObject({ status: "completed" });
        expect(JSON.stringify(result.payload)).toContain("Approval requested.");
        expect(JSON.stringify(result.payload)).not.toContain(receipt!);
        expect(confirmed).toEqual([turn.turnId]);
        yield* call("replay", tool, input);
        expect(confirmed).toEqual([turn.turnId]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.live("keeps a turn open while steered input waits for the next execution", () =>
    Effect.gen(function* () {
      const { adapter, calls, send, next, drain, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m1"),
        input: "go",
      });
      expect(turn.turnId).toBe("msg_tl_m1");
      expect(calls.find((call) => call.method === "session.prompt")?.input).toMatchObject({
        sessionID: ROOT,
        id: "msg_tl_m1",
        delivery: "steer",
      });

      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m1" });
      yield* adapter.steerTurn({
        threadId,
        expectedTurnId: turn.turnId,
        messageId: MessageId.make("m2"),
        input: "also this",
      });
      // The execution ends before reading the steer: the turn must not end.
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      expect((yield* drain).some((event) => event.type === "turn.completed")).toBe(false);

      // OpenCode starts another execution to deliver it; that one ends the turn.
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m2" });
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      const completed = yield* next((event) => event.type === "turn.completed");
      expect(completed).toMatchObject({ turnId: turn.turnId, payload: { state: "completed" } });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("ends Threadlines' instructions entry with the project's brief", () =>
    Effect.gen(function* () {
      const { adapter, calls, threadId, cwd } = yield* harness;
      const brief = "Use pnpm here. Never touch the generated folder.";
      yield* adapter.startSession({
        threadId,
        cwd,
        runtimeMode: "full-access",
        projectInstructions: brief,
      });
      const put = calls.find((call) => call.method === "instructions.put")?.input as
        | { readonly key: string; readonly value: string }
        | undefined;
      expect(put?.key).toBe("threadlines");
      expect(put?.value.endsWith(`\n\n${brief}`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("turns an execution nobody asked for into the agent's own turn", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* send("session.execution.started", { sessionID: ROOT });
      const started = yield* next((event) => event.type === "turn.started");
      expect(started.turnId).toMatch(/^wake_/);
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      const completed = yield* next((event) => event.type === "turn.completed");
      expect(completed.turnId).toBe(started.turnId);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("names a failed run by OpenCode's error type", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m1"),
        input: "go",
      });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m1" });
      yield* send("session.execution.failed", {
        sessionID: ROOT,
        error: { type: "provider.rate-limit", message: "Too many requests, slow down." },
      });
      const completed = yield* next((event) => event.type === "turn.completed");
      expect(completed).toMatchObject({
        turnId: turn.turnId,
        payload: { state: "failed", failureCategory: "rate_limit" },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("files a subagent's work under the agent, linked to its spawning call", () =>
    Effect.gen(function* () {
      const { adapter, calls, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });
      const turn = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m1"),
        input: "delegate",
      });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.tool.input.started", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_1",
        name: "subagent",
      });
      yield* send("session.tool.called", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_1",
        input: { agent: "general", description: "Count lines", prompt: "Count the lines" },
        executed: false,
      });
      yield* send("session.created", {
        sessionID: "ses_child",
        parentID: ROOT,
        agent: "general",
        title: "Count lines",
      });
      yield* send("session.tool.progress", {
        sessionID: ROOT,
        id: "call_1",
        metadata: { sessionID: "ses_child", status: "running" },
      });
      yield* send("session.text.delta", {
        sessionID: "ses_child",
        assistantMessageID: "msg_c",
        ordinal: 0,
        delta: "42 lines",
      });

      const linked = yield* next(
        (event) => event.type === "subagent.metadata.updated" && event.payload.callId === "call_1",
      );
      expect(linked.payload).toMatchObject({
        agentThreadId: "ses_child",
        status: "running",
        isBackgrounded: false,
      });
      const childText = yield* next((event) => event.type === "content.delta");
      expect(childText).toMatchObject({
        turnId: turn.turnId,
        providerRefs: { providerThreadId: "ses_child" },
        payload: { delta: "42 lines" },
      });
      // The child got its parent's approval rules.
      expect(
        calls.some(
          (call) =>
            call.method === "session.update" &&
            (call.input as { sessionID: string }).sessionID === "ses_child",
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("confirms a stopped thread only once OpenCode says its shells ended", () =>
    Effect.gen(function* () {
      // The shared server ends the shell a moment after the stop removes it.
      let shellReads = 0;
      const { adapter, calls, send, next, threadId, cwd } = yield* harnessWith({
        "shell.get": () => ({
          location: {},
          data: { status: ++shellReads === 1 ? "running" : "killed" },
        }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "serve" });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* backgroundShell(send, "sh_1");
      yield* next((event) => event.type === "task.started");

      yield* adapter.stopSession(threadId);
      expect(yield* adapter.confirmThreadStopped!(threadId, [])).toEqual({ confirmed: true });
      expect(shellReads).toBe(2);
      expect(calls.some((call) => call.method === "session.active")).toBe(true);
      // Proven once, nothing is left to ask about.
      expect(yield* adapter.confirmThreadStopped!(threadId, [])).toEqual({ confirmed: true });
      expect(shellReads).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("after a restart, asks the server what still runs before it confirms", () =>
    Effect.gen(function* () {
      // This process never ran the thread: what its last stop knew is gone.
      let active: Record<string, unknown> = { [ROOT]: { type: "running" } };
      let shells: Array<{ status: string }> = [{ status: "running" }];
      const { adapter, calls, threadId, cwd } = yield* harnessWith({
        "session.active": () => active,
        "session.list": (input: { parentID: string }) => ({
          data: input.parentID === ROOT ? [{ id: "ses_child" }] : [],
        }),
        "shell.list": () => ({ location: {}, data: shells }),
      });
      const known = [
        { sessionKey: threadId, resumeCursor: { schemaVersion: 1, sessionId: ROOT }, cwd },
      ];
      expect(yield* adapter.confirmThreadStopped!(threadId, known)).toEqual({
        confirmed: false,
        reason: "OpenCode still runs its work; OpenCode still runs 1 shell in its folder",
      });
      // Its child counts too.
      active = { ses_child: { type: "running" } };
      shells = [];
      expect(yield* adapter.confirmThreadStopped!(threadId, known)).toEqual({
        confirmed: false,
        reason: "OpenCode still runs its work",
      });
      active = {};
      expect(yield* adapter.confirmThreadStopped!(threadId, known)).toEqual({ confirmed: true });
      expect(
        calls.some(
          (call) =>
            call.method === "shell.list" &&
            (call.input as { location: { directory: string } }).location.directory === cwd,
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("stops one background shell, and its end is reported once", () =>
    Effect.gen(function* () {
      const { adapter, calls, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "serve" });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m1" });
      yield* send("session.tool.input.started", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_sh",
        name: "shell",
      });
      yield* send("session.tool.called", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_sh",
        input: { command: "npm run dev" },
        executed: false,
      });
      yield* send("session.tool.success", {
        sessionID: ROOT,
        id: "call_sh",
        metadata: { status: "running", shellID: "sh_1" },
      });
      const started = yield* next((event) => event.type === "task.started");
      expect(started.payload).toMatchObject({ taskId: "sh_1", stoppable: true });

      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("sh_1"))).toBe(true);
      expect(calls.find((call) => call.method === "shell.remove")?.input).toMatchObject({
        id: "sh_1",
      });
      const stopped = yield* next((event) => event.type === "task.completed");
      expect(stopped.payload).toMatchObject({ taskId: "sh_1", status: "stopped" });
      // The shell's own exit that follows ends nothing a second time: up to
      // the turn's end, no other task.completed arrives.
      yield* send("shell.exited", { id: "sh_1", exit: 143 });
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      const later: Array<ProviderRuntimeEvent> = [];
      yield* next((event) => {
        later.push(event);
        return event.type === "turn.completed";
      });
      expect(later.some((event) => event.type === "task.completed")).toBe(false);
      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("sh_1"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("tracks images and videos made in the background until they end or are stopped", () =>
    Effect.gen(function* () {
      let listed: ReadonlyArray<Record<string, unknown>> = [];
      const { adapter, calls, send, signals, next, threadId, cwd } = yield* harnessWith({
        "job.list": () => listed,
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const job = (id: string, kind: string, status: string, title?: string) =>
        send("experimental.job.updated", {
          info: { id, kind, sessionID: ROOT, status, title, time: { started: 1 } },
        });
      const ended = (id: string) =>
        next((event) => event.type === "task.completed" && event.payload.taskId === id);
      const pending = Effect.map(
        adapter.listSessions(),
        (all) => all[0]?.pendingBackgroundTaskCount,
      );

      // Shells and subagents have events of their own.
      yield* job("sh_1", "shell", "running", "npm test");
      yield* job("image_1", "image", "running", "A red bird,\non a wire");
      yield* job("image_2", "image", "running", "A blue bird");
      yield* job("video_1", "video", "running");
      const snapshot = yield* next(
        (event) => event.type === "task.snapshot.updated" && event.payload.tasks.length === 3,
      );
      expect(snapshot.payload).toMatchObject({
        tasks: [
          { taskId: "image_1", kind: "other", description: "Image: A red bird, on a wire" },
          { taskId: "image_2", stoppable: true },
          { taskId: "video_1", description: "Generating video" },
        ],
      });
      // An idle session with a render left is not closed.
      expect(yield* pending).toBe(3);

      yield* job("image_1", "image", "completed", "A red bird");
      expect((yield* ended("image_1")).payload).toMatchObject({ status: "completed" });

      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("image_2"))).toBe(
        true,
      );
      expect(calls.find((call) => call.method === "job.cancel")?.input).toMatchObject({
        id: "image_2",
        quiet: false,
      });
      expect((yield* ended("image_2")).payload).toMatchObject({ status: "stopped" });

      // One ended and one began while the stream was down.
      listed = [
        { id: "video_1", kind: "video", sessionID: ROOT, status: "error" },
        { id: "video_2", kind: "video", sessionID: ROOT, status: "running", title: "A river" },
      ];
      yield* PubSub.publish(signals, { _tag: "StreamOpened", generation: 1 });
      expect((yield* ended("video_1")).payload).toMatchObject({ status: "failed" });
      // An update still queued from before brings nothing back.
      yield* job("video_1", "video", "running");
      const found = yield* next((event) => event.type === "task.started");
      expect(found.payload).toMatchObject({ taskId: "video_2", description: "Video: A river" });
      expect(yield* pending).toBe(1);

      // Stopping the thread cancels it, and counts only once OpenCode agrees.
      yield* adapter.stopSession(threadId);
      expect(calls.findLast((call) => call.method === "job.cancel")?.input).toMatchObject({
        id: "video_2",
        quiet: true,
      });
      expect(yield* adapter.confirmThreadStopped!(threadId, [])).toEqual({
        confirmed: false,
        reason: "OpenCode is still making an image or video",
      });
      listed = [];
      expect(yield* adapter.confirmThreadStopped!(threadId, [])).toEqual({ confirmed: true });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("says how a background shell ended", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "test" });
      yield* send("session.execution.started", { sessionID: ROOT });
      const ends = [
        [{ status: "exited", exit: 0 }, "completed"],
        [{ status: "exited", exit: 1 }, "failed"],
        // A signal ended it, so it has no exit code.
        [{ status: "exited" }, "failed"],
        // OpenCode ended it: at its time limit, or by hand.
        [{ status: "timeout" }, "stopped"],
        [{ status: "killed" }, "stopped"],
      ] as const;
      for (const [index, [end, status]] of ends.entries()) {
        const id = `sh_${index}`;
        yield* backgroundShell(send, id);
        const call = yield* next((event) => event.type === "item.completed");
        expect(call.payload).toMatchObject({ data: { item: { backgrounded: true } } });
        yield* send("shell.exited", { id, ...end });
        const ended = yield* next((event) => event.type === "task.completed");
        expect(ended.payload).toMatchObject({ taskId: id, status });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("ends a background shell that was already gone when Stop came", () =>
    Effect.gen(function* () {
      // Its exit was lost (a dropped stream): removing it fails, and OpenCode
      // says it already exited cleanly.
      const { adapter, send, next, threadId, cwd } = yield* harnessWith({
        "shell.remove": () => Promise.reject(new Error("no such shell")),
        "shell.get": () => ({ location: {}, data: { status: "exited", exit: 0 } }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "serve" });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* backgroundShell(send, "sh_gone");
      yield* next((event) => event.type === "task.started");

      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("sh_gone"))).toBe(
        true,
      );
      const ended = yield* next((event) => event.type === "task.completed");
      expect(ended.payload).toMatchObject({ taskId: "sh_gone", status: "completed" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("reports a stopped subagent's end once, and its own end still clears its asks", () =>
    Effect.gen(function* () {
      // The interrupt finds nothing running, so the stop ends the run itself;
      // the child's own end that arrives after must not end it again.
      const { adapter, send, next, threadId, cwd } = yield* harnessWith({
        "session.interrupt": () => ({ interrupted: false }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "delegate" });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m1" });
      yield* send("session.tool.input.started", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_bg",
        name: "subagent",
      });
      yield* send("session.tool.called", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_bg",
        input: { agent: "general", description: "Audit deps", prompt: "Audit", background: true },
        executed: false,
      });
      yield* send("session.created", { sessionID: "ses_bg", parentID: ROOT, agent: "general" });
      yield* send("session.tool.progress", {
        sessionID: ROOT,
        id: "call_bg",
        metadata: { sessionID: "ses_bg", status: "running" },
      });
      yield* next((event) => event.type === "task.started");

      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("ses_bg"))).toBe(true);
      const stopped = yield* next((event) => event.type === "task.completed");
      expect(stopped.payload).toMatchObject({ taskId: "ses_bg", status: "stopped" });
      // An ask the child had already sent lands after the Stop ended its run.
      yield* send("permission.asked", {
        id: "per_late",
        sessionID: "ses_bg",
        action: "shell",
        resources: ["npm audit"],
        save: [],
        source: { type: "tool", messageID: "msg_c", id: "call_late" },
      });
      const asked = yield* next((event) => event.type === "request.opened");
      yield* send("session.execution.succeeded", { sessionID: "ses_bg" });
      yield* next(
        (event) => event.type === "request.resolved" && event.requestId === asked.requestId,
      );
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      const later: Array<ProviderRuntimeEvent> = [];
      yield* next((event) => {
        later.push(event);
        return event.type === "turn.completed";
      });
      expect(later.some((event) => event.type === "task.completed")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("asks again when a Stop misses a subagent, and names one that keeps running", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const running: Record<string, unknown> = { ses_slow: {}, ses_stuck: {} };
      const { adapter, allEvents, send, next, threadId, cwd } = yield* harnessWith({
        "session.active": () => ({ ...running }),
        "session.interrupt": ({ sessionID }: { sessionID: string }) => {
          asked.push(sessionID);
          if (sessionID === ROOT) return { interrupted: false };
          if (sessionID === "ses_stuck" || asked.filter((id) => id === sessionID).length === 1) {
            throw new Error("OpenCode is busy");
          }
          delete running[sessionID];
          return { interrupted: true };
        },
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "delegate" });
      yield* send("session.execution.started", { sessionID: ROOT });
      for (const [sessionID, title] of [
        ["ses_slow", "Audit deps"],
        ["ses_stuck", "Fix tests"],
      ]) {
        yield* send("session.created", { sessionID, parentID: ROOT, agent: "general", title });
        yield* next((event) => event.type === "subagent.metadata.updated");
      }
      const call = { sessionID: ROOT, assistantMessageID: "msg_a", id: "call_stuck" };
      yield* send("session.tool.input.started", { ...call, name: "subagent" });
      yield* send("session.tool.called", {
        ...call,
        input: { agent: "general", description: "Fix tests", prompt: "Fix" },
        executed: false,
      });

      yield* adapter.interruptTurn(threadId);
      // The call that started it names it only now. It is still to be stopped.
      yield* send("session.tool.progress", {
        sessionID: ROOT,
        id: "call_stuck",
        metadata: { sessionID: "ses_stuck", status: "running" },
      });
      yield* next((event) => event.type === "turn.completed");
      const warnings = () => allEvents.filter((event) => event.type === "runtime.warning");
      yield* waitUntil("the warning", () => warnings().length > 0, 10_000);

      expect(asked.filter((id) => id === "ses_slow")).toHaveLength(2);
      expect(asked.filter((id) => id === "ses_stuck")).toHaveLength(5);
      // The one that ended did so without an event of its own.
      expect(
        allEvents.filter(
          (event) =>
            event.type === "subagent.metadata.updated" && event.payload.status === "interrupted",
        ),
      ).toMatchObject([{ payload: { agentThreadId: "ses_slow" } }]);
      expect(warnings()).toMatchObject([
        { payload: { message: "A subagent may still be running after Stop: Fix tests" } },
      ]);

      // Ending the session can't reach it either, and OpenCode's server runs on.
      yield* adapter.stopSession(threadId);
      yield* next((event) => event.type === "session.exited");
      expect(warnings()).toHaveLength(2);
      expect(warnings()[1]).toMatchObject({
        payload: { message: expect.stringContaining("may still be running") },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("stops one background subagent without stopping the agent", () =>
    Effect.gen(function* () {
      const { adapter, calls, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "delegate" });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.tool.input.started", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_bg",
        name: "subagent",
      });
      yield* send("session.tool.called", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_bg",
        input: { agent: "general", description: "Audit deps", prompt: "Audit", background: true },
        executed: false,
      });
      yield* send("session.created", { sessionID: "ses_bg", parentID: ROOT, agent: "general" });
      yield* send("session.tool.progress", {
        sessionID: ROOT,
        id: "call_bg",
        metadata: { sessionID: "ses_bg", status: "running" },
      });
      const started = yield* next((event) => event.type === "task.started");
      expect(started.payload).toMatchObject({ taskId: "ses_bg", stoppable: true });

      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("ses_bg"))).toBe(true);
      const interrupts = calls
        .filter((call) => call.method === "session.interrupt")
        .map((call) => (call.input as { sessionID: string }).sessionID);
      expect(interrupts).toEqual(["ses_bg"]);
      yield* send("session.execution.interrupted", { sessionID: "ses_bg" });
      const stopped = yield* next((event) => event.type === "task.completed");
      expect(stopped.payload).toMatchObject({ taskId: "ses_bg", status: "stopped" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("tracks a subagent in the background when its call returns before it ends", () =>
    Effect.gen(function* () {
      // Shapes as OpenCode 2.6.7 sends them: no `background` input.
      const { adapter, allEvents, send, next, drain, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "delegate" });
      yield* send("session.execution.started", { sessionID: ROOT });
      const call = { sessionID: ROOT, assistantMessageID: "msg_a", id: "call_bg" };
      const metadata = { sessionID: "ses_bg", status: "running" };
      yield* send("session.tool.input.started", { ...call, name: "subagent" });
      yield* send("session.tool.called", {
        ...call,
        input: { agent: "general", description: "Audit deps", prompt: "Audit" },
        executed: false,
      });
      yield* send("session.created", { sessionID: "ses_bg", parentID: ROOT, agent: "general" });
      yield* send("session.tool.progress", { sessionID: ROOT, id: "call_bg", metadata });
      yield* send("session.tool.success", {
        ...call,
        content: [{ type: "text", text: "The subagent is working in the background. DO NOT poll" }],
        metadata,
      });

      const returned = yield* next(
        (event) => event.type === "item.completed" && event.itemId === "call_bg",
      );
      expect(returned.payload).toMatchObject({
        data: { item: { agentsStates: { ses_bg: { status: "running" } } } },
      });
      expect(JSON.stringify(returned.payload)).not.toContain("DO NOT poll");
      const pending = Effect.map(
        adapter.listSessions(),
        (listed) => listed[0]?.pendingBackgroundTaskCount,
      );
      expect(yield* pending).toBe(1);

      yield* send("session.text.ended", {
        sessionID: "ses_bg",
        assistantMessageID: "msg_c",
        ordinal: 0,
        text: "All deps are current.",
      });
      yield* send("session.execution.succeeded", { sessionID: "ses_bg" });
      yield* drain;
      expect(yield* pending).toBe(0);
      const ended = allEvents.filter(
        (event) =>
          event.type === "subagent.metadata.updated" && event.payload.status === "completed",
      );
      expect(ended.map((event) => event.payload)).toMatchObject([
        { agentThreadId: "ses_bg", resultBody: "All deps are current." },
      ]);
      const taskEvents = () =>
        allEvents.flatMap((event) =>
          event.type === "task.started" || event.type === "task.completed" ? [event.type] : [],
        );
      expect(taskEvents()).toEqual(["task.started", "task.completed"]);

      // Its own subagent's report wakes it: busy again, so it counts again.
      yield* send("session.execution.started", { sessionID: "ses_bg" });
      yield* drain;
      expect(yield* pending).toBe(1);
      expect(taskEvents()).toEqual(["task.started", "task.completed", "task.started"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("shows a quick background subagent as finished when its call answers after it", () =>
    Effect.gen(function* () {
      const { adapter, allEvents, send, drain, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "delegate" });
      yield* send("session.execution.started", { sessionID: ROOT });
      const call = { sessionID: ROOT, assistantMessageID: "msg_a", id: "call_quick" };
      yield* send("session.tool.input.started", { ...call, name: "subagent" });
      yield* send("session.tool.called", { ...call, input: { agent: "general" }, executed: false });
      yield* send("session.created", { sessionID: "ses_quick", parentID: ROOT, agent: "general" });
      yield* send("session.execution.succeeded", { sessionID: "ses_quick" });
      yield* send("session.tool.success", {
        ...call,
        content: [],
        metadata: { sessionID: "ses_quick", status: "running" },
      });
      yield* drain;
      expect((yield* adapter.listSessions())[0]?.pendingBackgroundTaskCount ?? 0).toBe(0);
      const statuses = allEvents.flatMap((event) =>
        event.type === "subagent.metadata.updated" ? [event.payload.status] : [],
      );
      expect(statuses.at(-1)).toBe("completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("knows subagents of subagents again after a restart", () =>
    Effect.gen(function* () {
      const families: Record<string, ReadonlyArray<string>> = {
        [ROOT]: ["ses_child"],
        ses_child: ["ses_grandchild"],
      };
      let resumedDir = "";
      const general = [{ action: "*", resource: "*", effect: "allow" }];
      const { adapter, calls, send, next, drain, threadId, cwd } = yield* harnessWith({
        "agent.list": () => ({
          data: [
            { id: "build", mode: "primary" },
            { id: "general", mode: "subagent", permissions: general },
          ],
        }),
        "session.get": () => ({ id: ROOT, location: { directory: resumedDir } }),
        "session.list": ({ parentID }: { parentID: string }) => ({
          data: (families[parentID] ?? []).map((id) => ({ id, agent: "general" })),
        }),
      });
      resumedDir = cwd;
      yield* adapter.startSession({
        threadId,
        cwd,
        runtimeMode: "approval-required",
        resumeCursor: { schemaVersion: 1, sessionId: ROOT },
      });
      const transcript = yield* adapter.readSubagentTranscript!(threadId, {
        threadId,
        agentId: "ses_grandchild",
      });
      expect(transcript.agent).toMatchObject({ id: "ses_grandchild" });
      yield* send("permission.asked", {
        id: "per_deep",
        sessionID: "ses_grandchild",
        action: "shell",
        resources: ["npm audit"],
        save: [],
        source: { type: "tool", messageID: "msg_g", id: "call_deep" },
      });
      const asked = yield* next((event) => event.type === "request.opened");
      expect(asked.providerRefs).toMatchObject({ providerThreadId: "ses_grandchild" });
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(asked.requestId!),
        "acceptForSession",
      );
      expect(calls).toContainEqual({
        method: "session.update",
        input: {
          sessionID: "ses_grandchild",
          permissions: expect.arrayContaining([
            { action: "shell", resource: "npm audit", effect: "allow" },
            ...OPENCODE_SESSION_TOOL_DENIES,
          ]),
        },
      });
      general.push({ action: "shell", resource: "npm audit", effect: "deny" });
      yield* send("agent.updated", {});
      yield* drain;
      const audits = calls.findLast(
        (made) =>
          made.method === "session.update" &&
          (made.input as { sessionID: string }).sessionID === "ses_grandchild",
      )?.input as { readonly permissions: ReadonlyArray<{ resource: string; effect: string }> };
      expect(audits.permissions.findLast((rule) => rule.resource === "npm audit")?.effect).toBe(
        "deny",
      );

      // Working again, it is held to this build's rules, not to those it was left with.
      yield* send("session.execution.started", { sessionID: "ses_child" });
      yield* drain;
      const ruled = calls.findLast(
        (made) =>
          made.method === "session.update" &&
          (made.input as { sessionID: string }).sessionID === "ses_child",
      )?.input as { readonly permissions: ReadonlyArray<unknown> } | undefined;
      expect(ruled?.permissions.slice(-OPENCODE_SESSION_TOOL_DENIES.length)).toEqual(
        OPENCODE_SESSION_TOOL_DENIES,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("answers OpenCode's asks itself in full access and shows them otherwise", () =>
    Effect.gen(function* () {
      const { adapter, calls, send, next, threadId, cwd } = yield* harness;
      const ask = {
        id: "per_1",
        sessionID: ROOT,
        action: "shell",
        resources: ["echo hi"],
        save: ["echo *"],
        source: { type: "tool", messageID: "msg_a", id: "call_9" },
      };
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* send("permission.asked", ask);
      yield* Effect.sleep(Duration.millis(30));
      expect(calls.find((call) => call.method === "permission.reply")?.input).toMatchObject({
        requestID: "per_1",
        decision: "once",
      });

      yield* adapter.stopSession(threadId);
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });
      yield* send("permission.asked", { ...ask, id: "per_2" });
      const opened = yield* next((event) => event.type === "request.opened");
      expect(opened).toMatchObject({
        itemId: "call_9",
        payload: { requestType: "exec_command_approval" },
      });
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(opened.requestId!),
        "decline",
      );
      // A decline carries a note, so the model moves on instead of the run ending.
      expect(calls.findLast((call) => call.method === "permission.reply")?.input).toMatchObject({
        requestID: "per_2",
        decision: "reject",
        message: expect.stringContaining("declined"),
      });
      yield* next(
        (event) => event.type === "request.resolved" && event.payload.decision === "decline",
      );

      // A session grant keeps the denies nothing may override.
      yield* send("permission.asked", { ...ask, id: "per_3" });
      const third = yield* next((event) => event.type === "request.opened");
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(third.requestId!),
        "acceptForSession",
      );
      const granted = calls.findLast((call) => call.method === "session.update")?.input as {
        readonly permissions: ReadonlyArray<unknown>;
      };
      expect(granted.permissions).toEqual(
        expect.arrayContaining([
          { action: "shell", resource: "echo *", effect: "allow" },
          ...OPENCODE_SESSION_TOOL_DENIES,
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("holds what the user allowed for the session to a deny they add later", () =>
    Effect.gen(function* () {
      const permissions = [{ action: "*", resource: "*", effect: "allow" }];
      const agents = () => ({
        data: [{ id: "build", mode: "primary", permissions: [...permissions] }],
      });
      /** Answers to give before the real one. */
      const answers: Array<() => unknown> = [];
      const { adapter, calls, send, next, threadId, cwd } = yield* harnessWith({
        "agent.list": () => (answers.shift() ?? agents)(),
      });
      const settle = Effect.sleep(Duration.millis(30));
      const deny = (resource: string) => {
        permissions.push({ action: "shell", resource, effect: "deny" });
        return send("agent.updated", {});
      };
      /** The npm rules on the session, in the order that decides. */
      const npmRules = () =>
        (
          calls.findLast((call) => call.method === "session.update")?.input as {
            readonly permissions: ReadonlyArray<{ resource: string; effect: string }>;
          }
        ).permissions
          .filter((rule) => rule.resource.startsWith("npm"))
          .map((rule) => `${rule.effect} ${rule.resource}`);
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });
      yield* send("permission.asked", {
        id: "per_npm",
        sessionID: ROOT,
        action: "shell",
        resources: ["npm test"],
        save: ["npm *"],
        source: { type: "tool", messageID: "msg_a", id: "call_1" },
      });
      const asked = yield* next((event) => event.type === "request.opened");
      // Wider than the command, so the card says so.
      expect(asked.payload).toMatchObject({
        detail: "npm test",
        description: '"Always allow this session" covers npm *',
      });
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(asked.requestId!),
        "acceptForSession",
      );
      expect(npmRules()).toEqual(["allow npm *"]);

      // An answer from before the deny arrives after it.
      const before = agents();
      let release = () => {};
      answers.push(() => new Promise((resolve) => (release = () => resolve(before))));
      yield* send("agent.updated", {});
      yield* settle;
      yield* deny("npm publish *");
      yield* settle;
      release();
      yield* settle;
      expect(npmRules()).toEqual(["allow npm *", "deny npm publish *"]);

      // OpenCode fails to answer once.
      answers.push(() => Promise.reject(new Error("connection reset")));
      yield* deny("npm unpublish *");
      yield* Effect.sleep(Duration.millis(400));
      expect(npmRules()).toEqual(["allow npm *", "deny npm publish *", "deny npm unpublish *"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("leaves a stopped session's rules to the runtime that has it next", () =>
    Effect.gen(function* () {
      let release: (() => void) | undefined;
      let hold = false;
      const agents = {
        data: [
          {
            id: "build",
            mode: "primary",
            permissions: [{ action: "shell", resource: "rm *", effect: "deny" }],
          },
        ],
      };
      const { adapter, calls, send, drain, threadId, cwd } = yield* harnessWith({
        "agent.list": () =>
          hold
            ? new Promise((resolve) => (release = () => resolve(agents)))
            : { data: [{ id: "build", mode: "primary" }] },
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "auto-accept-edits" });
      hold = true;
      yield* send("agent.updated", {});
      yield* drain;
      expect(release).toBeDefined();
      yield* adapter.stopSession(threadId);
      calls.length = 0;
      release!();
      yield* drain;
      expect(calls.some((call) => call.method === "session.update")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("never plans on the build agent's rules after a switch that failed halfway", () =>
    Effect.gen(function* () {
      let refuse = false;
      const { adapter, calls, threadId, cwd } = yield* harnessWith({
        "session.update": () => {
          if (refuse) throw new Error("connection reset");
        },
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "auto-accept-edits" });
      const plan = {
        threadId,
        messageId: MessageId.make("m1"),
        input: "plan it",
        interactionMode: "plan" as const,
      };
      refuse = true;
      yield* adapter.sendTurn(plan).pipe(Effect.flip);
      expect(calls.some((call) => call.method === "session.prompt")).toBe(false);

      refuse = false;
      calls.length = 0;
      yield* adapter.sendTurn(plan);
      const sent = calls.map((call) => call.method);
      expect(sent.indexOf("session.update")).toBeGreaterThanOrEqual(0);
      expect(sent.indexOf("session.update")).toBeLessThan(sent.indexOf("session.prompt"));
      expect(calls.find((call) => call.method === "session.update")?.input).toMatchObject({
        permissions: expect.arrayContaining([{ action: "edit", resource: "*", effect: "deny" }]),
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("switches back to the build agent when the answer to a switch was lost", () =>
    Effect.gen(function* () {
      let lost = true;
      const { adapter, calls, send, threadId, cwd } = yield* harnessWith({
        "session.switchAgent": () => {
          if (lost) throw new Error("connection reset");
        },
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "auto-accept-edits" });
      const turn = { threadId, messageId: MessageId.make("m1"), input: "go" };
      yield* adapter.sendTurn({ ...turn, interactionMode: "plan" }).pipe(Effect.flip);
      lost = false;
      yield* send("agent.updated", {});
      yield* Effect.sleep(Duration.millis(30));
      yield* adapter.sendTurn(turn);
      expect(calls.findLast((call) => call.method === "session.switchAgent")?.input).toMatchObject({
        agent: "build",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("runs commands that only look around in Auto-accept edits, and asks about the rest", () =>
    Effect.gen(function* () {
      const permissions = [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "ask" },
        { action: "shell", resource: "du *", effect: "ask" },
      ];
      let agentListCalls = 0;
      let sessionUpdateStarted = 0;
      let sessionUpdateSettled = 0;
      let updateArrives = Promise.resolve();
      const environment: NodeJS.ProcessEnv = {};
      const { adapter, calls, allEvents, send, next, threadId, cwd } = yield* harnessWith(
        {
          "agent.list": () => {
            agentListCalls += 1;
            return { data: [{ id: "build", mode: "primary", permissions }] };
          },
          "session.update": () => {
            sessionUpdateStarted += 1;
            return updateArrives.finally(() => {
              sessionUpdateSettled += 1;
            });
          },
        },
        { environment },
      );
      const { ask, lastAsked, lastCallId } = shellAsker({ calls, allEvents, send });
      mkdirSync(join(cwd, ".git"));
      writeFileSync(join(cwd, ".git", "config"), "");

      yield* adapter.startSession({ threadId, cwd, runtimeMode: "auto-accept-edits" });
      // OpenCode sends this as a session starts, and the rules are then read again.
      const agentListsBefore = agentListCalls;
      yield* send("agent.updated", {});
      yield* waitUntil("agent rules reload", () => agentListCalls > agentListsBefore);
      expect(yield* ask({ command: "ls -la", description: "List files" })).toBe("ran");
      expect(yield* ask({ command: "git status --short" })).toBe("ran");
      // Agents often name the project folder first. OpenCode's ask leaves that out.
      expect(yield* ask({ command: `cd ${cwd} && git status` }, ["git status"])).toBe("ran");

      expect(yield* ask({ command: "npm install" })).toBe("asked");
      yield* next((event) => event.type === "request.opened");
      // What the user approves is what runs, not the parts OpenCode's ask lists.
      expect(yield* ask({ command: "cd / && ls | sh" }, ["ls", "sh"])).toBe("asked");
      expect(lastAsked()).toMatchObject({
        detail: "cd / && ls | sh",
        args: { command: "cd / && ls | sh" },
      });
      // The folder it needs is a question of its own, and can be the only one.
      expect(yield* ask({ command: "export PATH=.; ls" }, ["ls"])).toBe("asked");
      expect(lastAsked()?.detail).toBe("export PATH=.; ls");
      // The user's own rules still ask, for a command and for a file.
      expect(yield* ask({ command: "du -sh ." })).toBe("asked");
      expect(yield* ask({ command: "cat .env" })).toBe("asked");
      expect(yield* ask({ command: "cut -c 1- a.ts -d .env" })).toBe("asked");
      // Options the account sets for ripgrep can reach any file.
      expect(yield* ask({ command: "rg KEY src" })).toBe("ran");
      environment.RIPGREP_CONFIG_PATH = "/tmp/ripgreprc";
      expect(yield* ask({ command: "rg KEY src" })).toBe("asked");
      expect(yield* ask({ command: "ls", workdir: "/" })).toBe("asked");
      expect(lastAsked()).toMatchObject({ detail: "ls", description: "Runs in /" });
      // The folder it needs is a question of its own, and can be the only one.
      const eventsBefore = allEvents.length;
      yield* send("permission.asked", {
        id: "per_folder",
        sessionID: ROOT,
        action: "external_directory",
        resources: ["/*"],
        save: ["/*"],
        source: { type: "tool", messageID: "msg_a", id: lastCallId() },
      });
      yield* waitUntil("folder ask", () => allEvents.length > eventsBefore);
      expect(lastAsked()).toMatchObject({
        requestType: "permissions_approval",
        title: "Wants to use a folder outside the project",
        detail: "/*",
        reason: "Needed to run ls",
        description: "Runs in /",
      });
      expect(yield* ask({ command: "cd / && ls", background: true }, ["ls"])).toBe("asked");
      expect(lastAsked()?.detail).toBe("cd / && ls");
      // A call the adapter never saw can't be judged.
      expect(yield* ask(undefined, ["ls"])).toBe("asked");
      expect(lastAsked()?.detail).toBe("ls");

      // While OpenCode takes new rules, what the agent may edit isn't known.
      let updateArrived = () => {};
      updateArrives = new Promise((resolve) => (updateArrived = resolve));
      permissions.push({ action: "shell", resource: "rm *", effect: "deny" });
      const updatesStartedBefore = sessionUpdateStarted;
      const updatesSettledBefore = sessionUpdateSettled;
      yield* send("agent.updated", {});
      yield* waitUntil(
        "in-flight session.update",
        () => sessionUpdateStarted > updatesStartedBefore,
      );
      expect(yield* ask({ command: "git status" })).toBe("asked");
      expect(yield* ask({ command: "ls" })).toBe("ran");
      updateArrived();
      yield* waitUntil("settled session.update", () => sessionUpdateSettled > updatesSettledBefore);
      yield* Effect.sleep(Duration.millis(50));
      expect(yield* ask({ command: "git status" })).toBe("ran");

      // Once the agent may edit .git, it could have git run a program of its own.
      yield* send("permission.asked", {
        id: "per_git",
        sessionID: ROOT,
        action: "edit",
        resources: [".git"],
        save: [],
      });
      const gitEdit = yield* next(
        (event) =>
          event.type === "request.opened" && event.payload.requestType === "file_change_approval",
      );
      yield* adapter.respondToRequest(threadId, gitEdit.requestId as never, "acceptForSession");
      expect(yield* ask({ command: "git status" })).toBe("asked");
      expect(yield* ask({ command: "ls" })).toBe("ran");

      yield* adapter.stopSession(threadId);
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });
      expect(yield* ask({ command: "ls -la" })).toBe("asked");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "runs PowerShell commands that only look around on Windows, and none in another shell",
    () =>
      Effect.gen(function* () {
        const POWERSHELL = {
          path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          name: "powershell",
          acceptable: true,
        };
        const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
        const asksWith = (
          environment: NodeJS.ProcessEnv,
          configs: ReadonlyArray<unknown>,
          shells: ReadonlyArray<unknown>,
        ) =>
          Effect.gen(function* () {
            const { adapter, calls, allEvents, send, threadId, cwd } = yield* harnessWith(
              {
                "agent.list": () => ({
                  data: [
                    {
                      id: "build",
                      mode: "primary",
                      permissions: [
                        { action: "*", resource: "*", effect: "allow" },
                        { action: "read", resource: "*.env", effect: "ask" },
                      ],
                    },
                  ],
                }),
                "config.shells": () => shells,
                "config.get": () => configs,
              },
              { platform: "win32", environment },
            );
            mkdirSync(join(cwd, ".git"));
            writeFileSync(join(cwd, ".git", "config"), "");
            yield* adapter.startSession({ threadId, cwd, runtimeMode: "auto-accept-edits" });
            return shellAsker({ calls, allEvents, send }).ask;
          });

        const ask = yield* asksWith({}, [{ type: "document", info: {} }], [POWERSHELL]);
        expect(yield* ask({ command: "Get-ChildItem -Force | Select-Object Name" })).toBe("ran");
        expect(yield* ask({ command: "Get-Content package.json" })).toBe("ran");
        expect(yield* ask({ command: "Get-Content .env" })).toBe("asked");
        expect(yield* ask({ command: "Remove-Item package.json" })).toBe("asked");
        // Windows hands a program its arguments as one text, git's included.
        expect(yield* ask({ command: "git status" })).toBe("asked");

        // The same words mean something else to Git Bash, wherever it is named.
        for (const [environment, configs, shells] of [
          [{ Shell: GIT_BASH }, [], [POWERSHELL]],
          [{}, [{ type: "document", info: { shell: GIT_BASH } }], [POWERSHELL]],
          [{}, [], [{ path: GIT_BASH, name: "bash", acceptable: true }]],
          [{}, [], []],
        ] as const) {
          const askElsewhere = yield* asksWith(environment, configs, shells);
          expect(yield* askElsewhere({ command: "ls" })).toBe("asked");
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("ignores a stop meant for a turn that already ended", () =>
    Effect.gen(function* () {
      const { adapter, calls, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "go" });
      yield* adapter.interruptTurn(threadId, "msg_tl_old" as never);
      expect(calls.some((call) => call.method === "session.interrupt")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("keeps tracking unconfirmed background shells across restart and ServerGone", () =>
    Effect.gen(function* () {
      let shellRunning = true;
      const { adapter, signals, send, next, threadId, cwd } = yield* harnessWith({
        "shell.get": () => ({
          location: {},
          data: { status: shellRunning ? "running" : "killed" },
        }),
        "shell.list": () => ({
          location: {},
          data: shellRunning ? [{ status: "running" }] : [],
        }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "serve" });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* backgroundShell(send, "sh_1");
      yield* next((event) => event.type === "task.started");

      // Stop leaves sh_1 unconfirmed; restarting and cleanly stopping must not drop it.
      yield* adapter.stopSession(threadId);
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.stopSession(threadId);

      // Even after ServerGone drops the stale generation's client, confirmThreadStopped
      // falls back to querying the server instead of trusting ranHere.
      yield* PubSub.publish(signals, {
        _tag: "ServerGone",
        generation: 1,
        unexpected: false,
        detail: "disconnected",
      });
      yield* Effect.sleep(Duration.millis(20));

      const known = [
        { sessionKey: threadId, resumeCursor: { schemaVersion: 1, sessionId: ROOT }, cwd },
      ];
      expect(yield* adapter.confirmThreadStopped!(threadId, known)).toEqual({
        confirmed: false,
        reason: "OpenCode still runs 1 shell in its folder",
      });

      shellRunning = false;
      expect(yield* adapter.confirmThreadStopped!(threadId, known)).toEqual({ confirmed: true });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "does not duplicate text when a queued text.ended frame arrives after reconnect resync",
    () =>
      Effect.gen(function* () {
        const now = Date.now();
        const { adapter, signals, events, send, next, threadId, cwd } = yield* harnessWith({
          "session.active": () => ({}),
          "message.list": () => ({
            data: [
              { type: "idle", outcome: "succeeded", time: { created: now + 1000 } },
              {
                id: "msg_1",
                type: "assistant",
                time: { created: now + 500, completed: now + 900 },
                content: [{ type: "text", text: "Hello once" }],
              },
            ],
            cursor: {},
          }),
        });
        yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "hi" });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m1" });

        yield* PubSub.publish(signals, { _tag: "StreamOpened", generation: 1 });
        const itemCompleted = yield* next(
          (event) => event.type === "item.completed" && event.itemId === "msg_1:text:0",
        );
        expect(itemCompleted.payload).toMatchObject({
          itemType: "assistant_message",
          detail: "Hello once",
        });
        const completed = yield* next((event) => event.type === "turn.completed");
        expect(completed.payload).toMatchObject({ state: "completed" });

        // Drain any prior events, then replay a queued text.ended for the same block.
        yield* Effect.sleep(Duration.millis(20));
        yield* Queue.clear(events);
        yield* send("session.text.ended", {
          sessionID: ROOT,
          assistantMessageID: "msg_1",
          ordinal: 0,
          text: "Hello once",
        });
        yield* Effect.sleep(Duration.millis(30));
        const extra = yield* Queue.clear(events);
        expect(extra.filter((event) => event.type === "item.completed")).toHaveLength(0);
        expect(extra.filter((event) => event.type === "content.delta")).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "shares one session.active call on reconnect and skips resync HTTP work for idle sessions",
    () =>
      Effect.gen(function* () {
        let createdCount = 0;
        const { adapter, calls, signals, cwd } = yield* harnessWith({
          "session.create": () => ({ id: `ses_reconnect_${++createdCount}` }),
          "session.active": () => ({}),
        });
        const idleThreadA = ThreadId.make("thread-idle-a");
        const idleThreadB = ThreadId.make("thread-idle-b");
        yield* adapter.startSession({ threadId: idleThreadA, cwd, runtimeMode: "full-access" });
        yield* adapter.startSession({ threadId: idleThreadB, cwd, runtimeMode: "full-access" });
        calls.length = 0;

        yield* PubSub.publish(signals, { _tag: "StreamOpened", generation: 1 });
        yield* Effect.sleep(Duration.millis(50));

        expect(calls.filter((call) => call.method === "session.active")).toHaveLength(1);
        expect(calls.filter((call) => call.method === "session.list")).toHaveLength(0);
        expect(calls.filter((call) => call.method === "permission.list")).toHaveLength(0);
        expect(calls.filter((call) => call.method === "form.list")).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("marks resumeFailed on missing sessions and fails startSession on transient errors", () =>
    Effect.gen(function* () {
      const notFound = yield* harnessWith({
        "session.get": () =>
          Promise.reject({ _tag: "SessionNotFoundError", message: "session missing" }),
      });
      const fallback = yield* notFound.adapter.startSession({
        threadId: notFound.threadId,
        cwd: notFound.cwd,
        runtimeMode: "full-access",
        resumeCursor: { schemaVersion: 1, sessionId: "ses_gone" },
      });
      expect(fallback.resumeFailed).toBe(true);
      expect(fallback.providerThreadId).toBe(ROOT);

      // An unparseable cursor also reports resumeFailed on fallback and rejects when required.
      const invalidCursor = yield* notFound.adapter.startSession({
        threadId: ThreadId.make("thread-bad-cursor"),
        cwd: notFound.cwd,
        runtimeMode: "full-access",
        resumeCursor: { legacy: true },
      });
      expect(invalidCursor.resumeFailed).toBe(true);

      const requiredErr = yield* notFound.adapter
        .startSession({
          threadId: ThreadId.make("thread-bad-required"),
          cwd: notFound.cwd,
          runtimeMode: "full-access",
          resumeCursor: { legacy: true },
          resumePolicy: "required",
        })
        .pipe(Effect.flip);
      expect(requiredErr.message).toContain("cannot resume");

      // A transient error must not silently wipe the conversation and create a blank session.
      const transient = yield* harnessWith({
        "session.get": () => Promise.reject(new Error("connect ECONNREFUSED")),
      });
      const transientErr = yield* transient.adapter
        .startSession({
          threadId: transient.threadId,
          cwd: transient.cwd,
          runtimeMode: "full-access",
          resumeCursor: { schemaVersion: 1, sessionId: "ses_alive" },
        })
        .pipe(Effect.flip);
      expect(transientErr.message).toContain("ECONNREFUSED");
      expect(transient.calls.some((call) => call.method === "session.create")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("applies the resumed agent's rules and keeps a custom primary agent on turns", () =>
    Effect.gen(function* () {
      let resumedDir = "";
      const { adapter, calls, threadId, cwd } = yield* harnessWith({
        "agent.list": () => ({
          data: [
            {
              id: "build",
              mode: "primary",
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            },
            {
              id: "coder",
              mode: "primary",
              permissions: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "shell", resource: "git push*", effect: "deny" },
              ],
            },
          ],
        }),
        "session.get": () => ({
          id: ROOT,
          agent: "coder",
          location: { directory: resumedDir },
        }),
      });
      resumedDir = cwd;
      yield* adapter.startSession({
        threadId,
        cwd,
        runtimeMode: "full-access",
        resumeCursor: { schemaVersion: 1, sessionId: ROOT },
      });
      const initialUpdate = calls.find((call) => call.method === "session.update")?.input as
        | {
            readonly permissions: ReadonlyArray<{
              action: string;
              resource: string;
              effect: string;
            }>;
          }
        | undefined;
      expect(initialUpdate?.permissions).toContainEqual({
        action: "shell",
        resource: "git push*",
        effect: "deny",
      });

      // Sending a normal turn stays on the resumed custom agent rather than clobbering it with `build`.
      yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m1"),
        input: "check status",
      });
      expect(calls.some((call) => call.method === "session.switchAgent")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("returns undelivered on failed sends and contextDeferred on typed slash commands", () =>
    Effect.gen(function* () {
      let failPrompt = true;
      const { adapter, calls, send, next, threadId, cwd } = yield* harnessWith({
        "command.list": () => ({ data: [{ name: "review" }] }),
        "session.prompt": (input) =>
          failPrompt ? Promise.reject(new Error("model quota exceeded")) : { id: input.id },
      });
      yield* adapter.startSession({
        threadId,
        cwd,
        runtimeMode: "full-access",
        contextSeed: {
          version: 1,
          fromProvider: "claudeAgent" as never,
          entries: [{ kind: "message", role: "user", text: "Earlier context" }],
        },
      });

      const failed = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m1"),
        input: "hi",
      });
      expect(failed.undelivered).toBe(true);
      const failedEvent = yield* next((event) => event.type === "turn.completed");
      expect(failedEvent.payload).toMatchObject({
        state: "failed",
        errorMessage: "OpenCode did not accept the message: model quota exceeded",
      });

      // Slash command with server-prepended context runs as a command and defers context.
      const cmd = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m2"),
        input: "Room catch-up\n\n/review src/index.ts",
        typed: { text: "/review src/index.ts", context: "Room catch-up" },
      });
      expect(cmd.contextDeferred).toBe(true);
      expect(calls.find((call) => call.method === "session.command")?.input).toMatchObject({
        name: "review",
        text: "src/index.ts",
      });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      yield* next((event) => event.type === "turn.completed" && event.turnId === cmd.turnId);

      // Pending seed is still delivered on the first successful regular prompt.
      failPrompt = false;
      const ok = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m3"),
        input: "now continue",
      });
      expect(ok.undelivered).toBeUndefined();
      expect(ok.contextDeferred).toBeUndefined();
      const promptCall = calls.findLast((call) => call.method === "session.prompt")?.input as {
        readonly text: string;
      };
      expect(promptCall.text).toContain("Earlier context");
      expect(promptCall.text).toContain("now continue");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("forwards skills on steerTurn", () =>
    Effect.gen(function* () {
      const { adapter, calls, send, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m1"),
        input: "start",
      });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* adapter.steerTurn({
        threadId,
        expectedTurnId: turn.turnId,
        messageId: MessageId.make("m2"),
        input: "use this skill",
        skills: [{ name: "my-skill", path: "/skills/my-skill/SKILL.md" }],
      });
      expect(calls.findLast((call) => call.method === "session.prompt")?.input).toMatchObject({
        id: "msg_tl_m2",
        skills: [{ id: "my-skill" }],
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("backfills running tool inputs, declined tools, and compaction token usage", () =>
    Effect.gen(function* () {
      const now = Date.now();
      const { adapter, signals, send, next, threadId, cwd } = yield* harnessWith({
        "session.active": () => ({ [ROOT]: { type: "running" } }),
        "message.list": () => ({
          data: [
            {
              id: "msg_2",
              type: "assistant",
              time: { created: now + 500 },
              content: [
                {
                  type: "tool",
                  id: "call_running",
                  name: "shell",
                  state: { status: "running", input: { command: "pnpm test" } },
                },
                {
                  type: "tool",
                  id: "call_declined",
                  name: "edit",
                  state: {
                    status: "error",
                    input: { path: "README.md" },
                    error: { type: "permission.rejected", message: "User declined" },
                  },
                },
              ],
            },
          ],
          cursor: {},
        }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "work" });
      yield* send("session.execution.started", { sessionID: ROOT });

      yield* PubSub.publish(signals, { _tag: "StreamOpened", generation: 1 });
      const runningUpdated = yield* next(
        (event) => event.type === "item.updated" && event.itemId === "call_running",
      );
      expect(runningUpdated.payload).toMatchObject({
        itemType: "command_execution",
        detail: "pnpm test",
      });
      const declinedCompleted = yield* next(
        (event) => event.type === "item.completed" && event.itemId === "call_declined",
      );
      expect(declinedCompleted.payload).toMatchObject({
        itemType: "file_change",
        status: "declined",
      });

      // Compaction updates token usage when OpenCode includes post-compaction tokens.
      yield* send("session.compaction.started", { sessionID: ROOT, reason: "auto" });
      yield* send("session.compaction.ended", {
        sessionID: ROOT,
        reason: "auto",
        tokens: { input: 1200, output: 300, cache: { read: 500 } },
      });
      const compactionCompleted = yield* next(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "context_compaction",
      );
      expect(compactionCompleted.payload).toMatchObject({
        status: "completed",
        data: { trigger: "auto", postTokens: 2000 },
      });
      const usageEvent = yield* next((event) => event.type === "thread.token-usage.updated");
      expect(usageEvent.payload).toMatchObject({
        usage: { usedTokens: 2000, lastInputTokens: 1200, lastCachedInputTokens: 500 },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("charges reasoning and subagents to the turn, and leaves them out of the context", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const { turnId } = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m1"),
        input: "delegate",
      });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m1" });
      const reading = (sessionID: string, tokens: Record<string, unknown>) =>
        Effect.gen(function* () {
          yield* send("session.step.ended", { sessionID, assistantMessageID: "msg_a", tokens });
          return yield* next((event) => event.type === "thread.token-usage.updated");
        });
      expect(
        yield* reading(ROOT, { input: 400, output: 70, reasoning: 30, cache: { read: 200 } }),
      ).toMatchObject({ turnId, payload: { usage: { usedTokens: 670, lastUsedTokens: 700 } } });

      yield* send("session.created", { sessionID: "ses_child", parentID: ROOT, agent: "general" });
      yield* next((event) => event.type === "subagent.metadata.updated");
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      yield* next((event) => event.type === "turn.completed");
      // Started between turns, by a subagent the turn left working.
      yield* send("session.created", { sessionID: "ses_nested", parentID: "ses_child" });
      expect(
        yield* reading("ses_nested", { input: 90, output: 5, reasoning: 5, cache: { read: 10 } }),
      ).toMatchObject({
        turnId,
        providerRefs: { providerThreadId: "ses_nested" },
        payload: { usage: { usedTokens: 0, lastUsedTokens: 110 } },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("says what fills the context, scaled to what the model counted", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harnessWith({
        "session.contextUsage": async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return contextUsage;
        },
      });
      const contextUsage = {
        window: { measured: 9_000, limit: 100_000, reserve: 16_000 },
        buckets: [
          { id: "files", tokens: 6_000 },
          { id: "agents_global", tokens: 1_000 },
          { id: "agents_local", tokens: 2_000 },
          { id: "chat", tokens: 990 },
          { id: "agents", tokens: 6 },
          { id: "new-in-a-later-version", tokens: 4 },
          { id: "media", tokens: 0 },
        ],
      };
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m1"), input: "read" });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m1" });
      yield* send("session.step.ended", {
        sessionID: ROOT,
        assistantMessageID: "msg-root-1",
        tokens: { input: 4_500, output: 500, cache: { read: 0 } },
      });
      yield* send("session.execution.succeeded", { sessionID: ROOT });
      // A goal's budget needs the reading before the turn ends.
      const reading = yield* next(
        (event) => event.type === "thread.token-usage.updated" || event.type === "turn.completed",
      );
      expect(reading.payload).toMatchObject({
        usage: {
          usedTokens: 5_000,
          maxTokens: 100_000,
          contextCategories: [
            { id: "files", name: "Files", tokens: 3_000 },
            { id: "memory_files", name: "Instruction files", tokens: 1_500 },
            { id: "messages", name: "Messages", tokens: 495 },
            { id: "other", name: "Other", tokens: 5 },
            { id: "compact_buffer", name: "Compact buffer", tokens: 16_000, reserved: true },
          ],
        },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "tracks idle compaction busy/ready transitions, preserves failure errors, and assigns unique itemIds",
    () =>
      Effect.gen(function* () {
        const { adapter, send, next, threadId, cwd } = yield* harnessWith({});
        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
        });

        yield* send("session.compaction.started", { sessionID: ROOT, reason: "auto" });
        const firstStart = yield* next(
          (event) =>
            event.type === "item.started" && event.payload.itemType === "context_compaction",
        );
        expect((yield* adapter.listSessions())[0]?.status).toBe("running");

        yield* send("session.compaction.failed", {
          sessionID: ROOT,
          reason: "auto",
          error: {
            type: "ApiError",
            message: "Context summary failed upstream",
          },
        });
        const firstFail = yield* next(
          (event) =>
            event.type === "item.completed" && event.payload.itemType === "context_compaction",
        );
        expect(firstFail.itemId).toBe(firstStart.itemId);
        expect(firstFail.payload).toMatchObject({
          itemType: "context_compaction",
          status: "failed",
          detail: "Context summary failed upstream",
          data: { trigger: "auto", error: "Context summary failed upstream" },
        });
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");

        yield* send("session.compaction.started", { sessionID: ROOT, reason: "manual" });
        const secondStart = yield* next(
          (event) =>
            event.type === "item.started" && event.payload.itemType === "context_compaction",
        );
        expect(secondStart.itemId).not.toBe(firstStart.itemId);
        yield* send("session.compaction.ended", { sessionID: ROOT, reason: "manual" });
        const secondEnd = yield* next(
          (event) =>
            event.type === "item.completed" && event.payload.itemType === "context_compaction",
        );
        expect(secondEnd.itemId).toBe(secondStart.itemId);
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("skips loopback MCP registration for remote external servers and warns gracefully", () =>
    Effect.gen(function* () {
      const remote = yield* harnessWith(
        {},
        { serverUrl: "http://192.168.1.50:4096", external: true },
      );
      const session = yield* remote.adapter.startSession({
        threadId: remote.threadId,
        cwd: "/remote/only/project",
        runtimeMode: "full-access",
        roomTools: true,
      });
      expect(session.cwd).toBe("/remote/only/project");
      expect(session.roomTools).toBe(false);
      expect(remote.calls.some((call) => call.method === "mcp.add")).toBe(false);
      const warning = yield* remote.next((event) => event.type === "runtime.warning");
      expect(warning.payload).toMatchObject({ message: expect.stringContaining("remote") });

      // External loopback server where mcp.add fails degrades with a warning instead of failing.
      const externalLoopback = yield* harnessWith(
        { "mcp.add": () => Promise.reject(new Error("connection refused")) },
        { serverUrl: "http://127.0.0.1:4096", external: true },
      );
      const degraded = yield* externalLoopback.adapter.startSession({
        threadId: ThreadId.make("thread-ext-loopback"),
        cwd: externalLoopback.cwd,
        runtimeMode: "full-access",
        roomTools: true,
      });
      expect(degraded.roomTools).toBe(false);
      const degradedWarning = yield* externalLoopback.next(
        (event) => event.type === "runtime.warning",
      );
      expect(degradedWarning.payload).toMatchObject({
        message: expect.stringContaining("continuing without them"),
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("starts on a computer where OpenCode takes a while to list its agents", () =>
    Effect.gen(function* () {
      let asked = 0;
      let ready = false;
      const { adapter, threadId, cwd } = yield* harnessWith({
        "agent.list": () => {
          asked += 1;
          return { data: ready ? [{ id: "build", mode: "primary" }] : [] };
        },
      });
      yield* Effect.gen(function* () {
        const started = yield* adapter
          .startSession({ threadId, cwd, runtimeMode: "auto-accept-edits" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        /** One more ask that comes back empty, for each quarter second. */
        const secondsPass = (seconds: number) =>
          Effect.gen(function* () {
            for (let quarter = 0; quarter < seconds * 4; quarter += 1) {
              yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
              yield* TestClock.adjust(Duration.millis(250));
            }
          });
        while (asked === 0) yield* secondsPass(0.25);
        yield* secondsPass(15);
        expect(started.pollUnsafe()).toBeUndefined();
        ready = true;
        yield* secondsPass(5);
        expect((yield* Fiber.join(started)).threadId).toBe(threadId);
      }).pipe(Effect.provide(TestClock.layer()));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails startup when the agent catalog cannot be loaded", () =>
    Effect.gen(function* () {
      const { adapter, threadId, cwd } = yield* harnessWith({
        "agent.list": () => Promise.reject(new Error("catalog unavailable")),
      });
      const err = yield* adapter
        .startSession({
          threadId,
          cwd,
          runtimeMode: "auto-accept-edits",
        })
        .pipe(Effect.flip);
      expect(err.message).toContain("catalog unavailable");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("keeps large file attachment notes when running a typed slash command", () =>
    Effect.gen(function* () {
      const { adapter, calls, threadId, cwd } = yield* harnessWith({
        "command.list": () => ({ data: [{ name: "review" }] }),
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const cmd = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("m-attach"),
        input: "Room catch-up\n\n/review check this",
        typed: { text: "/review check this", context: "Room catch-up" },
        attachments: [
          {
            type: "file",
            id: "att-large.patch",
            name: "big.patch",
            mimeType: "application/octet-stream",
            sizeBytes: 1024,
            kind: "other",
          },
        ],
      });
      expect(cmd.contextDeferred).toBe(true);
      const commandCall = calls.find((call) => call.method === "session.command")?.input as {
        readonly name: string;
        readonly text: string;
      };
      expect(commandCall.name).toBe("review");
      expect(commandCall.text).toContain("check this");
      expect(commandCall.text).toContain("big.patch");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("emits turn.proposed.completed for plan turns from plan file or final text", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "approval-required" });

      // Turn 1: plan agent writes `.opencode/plans/refactor.md` and prints a short summary.
      const planDir = join(cwd, ".opencode", "plans");
      mkdirSync(planDir, { recursive: true });
      const planFile = join(planDir, "refactor.md");
      writeFileSync(planFile, "# Refactor plan\n\n1. Extract parser\n2. Add tests\n");

      const turn1 = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("plan-1"),
        input: "plan this refactor",
        interactionMode: "plan",
      });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_plan-1" });
      yield* send("session.tool.input.started", {
        sessionID: ROOT,
        assistantMessageID: "msg_p1",
        id: "call_plan_write",
        name: "write",
      });
      yield* send("session.tool.called", {
        sessionID: ROOT,
        assistantMessageID: "msg_p1",
        id: "call_plan_write",
        input: { filePath: ".opencode/plans/refactor.md" },
      });
      yield* send("session.tool.success", {
        sessionID: ROOT,
        id: "call_plan_write",
      });
      yield* send("session.text.delta", {
        sessionID: ROOT,
        assistantMessageID: "msg_p1",
        ordinal: 0,
        delta: "Wrote the plan to .opencode/plans/refactor.md.",
      });
      yield* send("session.text.ended", {
        sessionID: ROOT,
        assistantMessageID: "msg_p1",
        ordinal: 0,
        text: "Wrote the plan to .opencode/plans/refactor.md.",
      });
      yield* send("session.execution.succeeded", { sessionID: ROOT });

      const proposed1 = yield* next((event) => event.type === "turn.proposed.completed");
      expect(proposed1).toMatchObject({
        turnId: turn1.turnId,
        payload: { planMarkdown: "# Refactor plan\n\n1. Extract parser\n2. Add tests" },
      });
      yield* next((event) => event.type === "turn.completed" && event.turnId === turn1.turnId);

      // Turn 2: plan agent replies inline without writing a file.
      const turn2 = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("plan-2"),
        input: "plan step 2",
        interactionMode: "plan",
      });
      yield* send("session.execution.started", { sessionID: ROOT });
      yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_plan-2" });
      yield* send("session.text.delta", {
        sessionID: ROOT,
        assistantMessageID: "msg_p2",
        ordinal: 0,
        delta: "## Inline plan\n- Update routes",
      });
      yield* send("session.execution.succeeded", { sessionID: ROOT });

      const proposed2 = yield* next((event) => event.type === "turn.proposed.completed");
      expect(proposed2).toMatchObject({
        turnId: turn2.turnId,
        payload: { planMarkdown: "## Inline plan\n- Update routes" },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("reads live command output for in-flight and background shells", () =>
    Effect.gen(function* () {
      let outputText = "compiling...\n";
      const { adapter, send, next, threadId, cwd } = yield* harnessWith({
        "shell.output": (input: { id: string }) => {
          if (input.id === "sh_gone") {
            return Promise.reject({ _tag: "ShellNotFoundError", message: "missing" });
          }
          return {
            location: {},
            data: {
              output: outputText,
              cursor: outputText.length,
              size: outputText.length,
              truncated: false,
            },
          };
        },
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m-out"), input: "build" });
      yield* send("session.execution.started", { sessionID: ROOT });

      // Unknown tool call is unavailable.
      expect(yield* adapter.readCommandOutput!(threadId, "call_unknown")).toEqual({
        status: "unavailable",
      });

      // Started shell before shellID arrives is pending.
      yield* send("session.tool.input.started", {
        sessionID: ROOT,
        assistantMessageID: "msg_s",
        id: "call_sh_live",
        name: "shell",
      });
      yield* next((event) => event.type === "item.started" && event.itemId === "call_sh_live");
      expect(yield* adapter.readCommandOutput!(threadId, "call_sh_live")).toEqual({
        status: "pending",
      });

      // Once shellID arrives on progress, live output streams from shell.output.
      yield* send("session.tool.progress", {
        sessionID: ROOT,
        id: "call_sh_live",
        metadata: { shellID: "sh_live" },
      });
      yield* Effect.sleep(Duration.millis(20));
      expect(yield* adapter.readCommandOutput!(threadId, "call_sh_live")).toEqual({
        status: "running",
        output: "compiling...\n",
        totalBytes: 13,
      });

      // Backgrounded shell stays readable even after the tool call finishes.
      outputText = "listening on :3000\n";
      yield* send("session.tool.success", {
        sessionID: ROOT,
        id: "call_sh_live",
        metadata: { status: "running", shellID: "sh_live" },
      });
      yield* next((event) => event.type === "task.started");
      expect(yield* adapter.readCommandOutput!(threadId, "call_sh_live")).toEqual({
        status: "running",
        output: "listening on :3000\n",
        totalBytes: 19,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("stops waiting on an old shell at the user's next message, not on a new one", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      const startTurn = (id: string) =>
        adapter.sendTurn({ threadId, messageId: MessageId.make(id), input: id });
      const execute = (id: string) =>
        send("session.execution.started", { sessionID: ROOT }).pipe(
          Effect.andThen(
            send("session.inbox.delivered", { sessionID: ROOT, inboxID: `msg_tl_${id}` }),
          ),
        );
      /** Whether the first shell is awaited once the next message is in. */
      const awaitedAfter = (id: string, sent: ReturnType<typeof startTurn>) =>
        Effect.gen(function* () {
          yield* send("session.execution.succeeded", { sessionID: ROOT });
          yield* next((event) => event.type === "turn.completed");
          yield* sent;
          yield* execute(id);
          yield* backgroundShell(send, `sh_after_${id}`);
          const event = yield* next(
            (entry) =>
              entry.type === "task.snapshot.updated" &&
              entry.payload.tasks.some((task) => task.taskId === `sh_after_${id}`),
          );
          return event.type === "task.snapshot.updated"
            ? event.payload.tasks.find((task) => task.taskId === "sh_first")?.awaited !== false
            : undefined;
        });
      yield* startTurn("start");
      yield* execute("start");
      yield* backgroundShell(send, "sh_first");
      yield* next((event) => event.type === "task.snapshot.updated");

      expect(yield* awaitedAfter("soon", startTurn("soon"))).toBe(true);
      const in20Minutes = (yield* Clock.currentTimeMillis) + 20 * 60_000;
      const later = TestClock.setTime(in20Minutes).pipe(
        Effect.andThen(startTurn("later")),
        Effect.provide(TestClock.layer()),
      );
      expect(yield* awaitedAfter("later", later)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("releases background commands without releasing background subagents", () =>
    Effect.gen(function* () {
      const { adapter, send, next, threadId, cwd } = yield* harness;
      yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m-bg"), input: "run both" });
      yield* send("session.execution.started", { sessionID: ROOT });

      yield* backgroundShell(send, "sh_dev");
      yield* next((event) => event.type === "task.snapshot.updated");

      yield* send("session.tool.input.started", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_bg_agent",
        name: "subagent",
      });
      yield* send("session.tool.called", {
        sessionID: ROOT,
        assistantMessageID: "msg_a",
        id: "call_bg_agent",
        input: { background: true, description: "Audit deps" },
      });
      yield* send("session.created", {
        sessionID: "ses_bg_child",
        parentID: ROOT,
        agent: "general",
        title: "Audit deps",
      });
      yield* send("session.tool.progress", {
        sessionID: ROOT,
        id: "call_bg_agent",
        metadata: { sessionID: "ses_bg_child" },
      });
      yield* next(
        (event) =>
          event.type === "task.snapshot.updated" &&
          event.payload.tasks.some((task) => task.taskId === "ses_bg_child"),
      );

      yield* adapter.releaseBackgroundCommands!(threadId);
      const snapshot = yield* next(
        (event) =>
          event.type === "task.snapshot.updated" &&
          event.payload.tasks.some((task) => task.taskId === "sh_dev" && task.awaited === false),
      );
      if (snapshot.type !== "task.snapshot.updated") throw new Error("expected task snapshot");
      const shellTask = snapshot.payload.tasks.find((task) => task.taskId === "sh_dev");
      const agentTask = snapshot.payload.tasks.find((task) => task.taskId === "ses_bg_child");
      expect(shellTask).toMatchObject({ kind: "command", awaited: false });
      expect(agentTask).toMatchObject({ kind: "agent" });
      expect(agentTask?.awaited).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "reloads extensions, invalidates caches on SSE events, and publishes session commands",
    () =>
      Effect.gen(function* () {
        let commandList = [{ name: "review", description: "Review diff" }];
        let mcpList = [{ name: "linear" }];
        const publishedCommands: Array<{
          readonly sessionKey: string;
          readonly commands: ReadonlyArray<ServerProviderSlashCommand> | undefined;
        }> = [];
        let catalogChangeCount = 0;

        const { adapter, calls, send, threadId, cwd } = yield* harnessWith(
          {
            "command.list": () => ({ data: commandList }),
            "mcp.list": () => ({ data: mcpList }),
            "message.list": () => ({
              data: [
                {
                  id: "msg_c1",
                  type: "assistant",
                  content: [
                    {
                      type: "tool",
                      id: "call_mcp",
                      name: "linear_list_issues",
                      state: { status: "completed", input: { team: "ENG" } },
                    },
                  ],
                },
              ],
              cursor: {},
            }),
          },
          {
            onSessionCommands: (sessionKey, commands) =>
              Effect.sync(() => {
                publishedCommands.push({ sessionKey, commands });
              }),
            onCatalogChanged: Effect.sync(() => {
              catalogChangeCount += 1;
            }),
          },
        );

        yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
        // Initial slash commands are published asynchronously after startup so
        // cold-directory command catalogs do not delay the first turn.
        yield* Effect.sleep(Duration.millis(20));
        expect(publishedCommands.at(-1)).toEqual({
          sessionKey: threadId,
          commands: [{ name: "review", description: "Review diff" }],
        });

        // Live `command.updated` refreshes session commands and notifies catalog change.
        commandList = [
          { name: "review", description: "Review diff" },
          { name: "deploy", description: "Deploy app" },
        ];
        yield* send("command.updated", {});
        yield* Effect.sleep(Duration.millis(40));
        expect(publishedCommands.at(-1)).toEqual({
          sessionKey: threadId,
          commands: [
            { name: "review", description: "Review diff" },
            { name: "deploy", description: "Deploy app" },
          ],
        });
        expect(catalogChangeCount).toBeGreaterThanOrEqual(1);

        // `plugin.updated` invalidates caches, refreshes commands, and notifies catalog change.
        const catalogBeforePlugin = catalogChangeCount;
        commandList = [{ name: "plugin-cmd", description: "From plugin" }];
        yield* send("plugin.updated", {});
        yield* Effect.sleep(Duration.millis(40));
        expect(publishedCommands.at(-1)).toEqual({
          sessionKey: threadId,
          commands: [{ name: "plugin-cmd", description: "From plugin" }],
        });
        expect(catalogChangeCount).toBeGreaterThan(catalogBeforePlugin);

        // `models-dev.refreshed` notifies catalog change.
        const catalogBeforeModelsDev = catalogChangeCount;
        yield* send("models-dev.refreshed", {});
        yield* Effect.sleep(Duration.millis(20));
        expect(catalogChangeCount).toBeGreaterThan(catalogBeforeModelsDev);

        // `noteExtensionsChanged` reloads the running OpenCode server and refreshes commands.
        commandList = [{ name: "fresh", description: "Fresh command" }];
        yield* adapter.noteExtensionsChanged!();
        expect(calls.some((call) => call.method === "location.reload")).toBe(true);
        expect(publishedCommands.at(-1)).toEqual({
          sessionKey: threadId,
          commands: [{ name: "fresh", description: "Fresh command" }],
        });

        // Subagent transcript uses cached MCP server names when summarizing MCP tools.
        yield* send("session.created", {
          sessionID: "ses_mcp_child",
          parentID: ROOT,
          agent: "general",
          title: "Check Linear",
        });
        yield* Effect.sleep(Duration.millis(20));
        const transcript = yield* adapter.readSubagentTranscript!(threadId, {
          threadId,
          agentId: "ses_mcp_child",
        });
        expect(transcript.entries[0]?.toolUses[0]?.summary).toContain("linear");

        // Stopping the session clears its published commands.
        yield* adapter.stopSession(threadId);
        expect(publishedCommands.at(-1)).toEqual({
          sessionKey: threadId,
          commands: undefined,
        });

        // Idle server: noteExtensionsChanged does not call location.reload.
        const idle = yield* harnessWith({}, { isRunning: false });
        yield* idle.adapter.noteExtensionsChanged!();
        expect(idle.calls.some((call) => call.method === "location.reload")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "emits runtime.error on failed turns and attaches usageLimit on rate-limit failures",
    () =>
      Effect.gen(function* () {
        const { adapter, send, next, threadId, cwd } = yield* harnessWith(
          {},
          {
            readUsageLimit: Effect.succeed({
              window: "session",
              resetsAt: "2026-05-01T15:00:00.000Z",
            }),
          },
        );
        yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });

        // Auth error emits `authentication_error` runtime.error after `turn.completed`.
        yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m-auth"), input: "hi" });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m-auth" });
        yield* send("session.execution.failed", {
          sessionID: ROOT,
          error: { type: "provider.auth", message: "Invalid API key" },
        });
        const authDone = yield* next((event) => event.type === "turn.completed");
        expect(authDone.payload).toMatchObject({ state: "failed", failureCategory: "auth" });
        const authRuntimeError = yield* next((event) => event.type === "runtime.error");
        expect(authRuntimeError.payload).toMatchObject({
          class: "authentication_error",
          failureCategory: "auth",
          message: expect.stringContaining("Invalid API key"),
        });

        // Rate-limit failure attaches `usageLimit` for Continue at reset.
        yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m-rl"), input: "hi again" });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m-rl" });
        yield* send("session.execution.failed", {
          sessionID: ROOT,
          error: { type: "provider.rate-limit", message: "Go rolling limit reached" },
        });
        const rlDone = yield* next((event) => event.type === "turn.completed");
        expect(rlDone.payload).toMatchObject({
          state: "failed",
          failureCategory: "rate_limit",
          usageLimit: {
            window: "session",
            resetsAt: "2026-05-01T15:00:00.000Z",
          },
        });
        const rlRuntimeError = yield* next((event) => event.type === "runtime.error");
        expect(rlRuntimeError.payload).toMatchObject({
          class: "provider_error",
          failureCategory: "rate_limit",
        });

        // The free models ran out: no plan's window or reset time belongs to that.
        yield* adapter.sendTurn({ threadId, messageId: MessageId.make("m-free"), input: "hi" });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m-free" });
        yield* send("session.execution.failed", {
          sessionID: ROOT,
          error: {
            type: "provider.free-limit",
            message:
              "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
          },
        });
        const freeDone = yield* next((event) => event.type === "turn.completed");
        expect(freeDone.payload).toEqual({
          state: "failed",
          errorMessage: "You've hit OpenCode's free limit.",
          failureCategory: "rate_limit",
          usageLimit: { free: true },
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "reads remote plan files through client.file.read and reconciles shells on reconnect",
    () =>
      Effect.gen(function* () {
        let shellStatus = "running";
        const { adapter, send, next, signals, threadId, cwd } = yield* harnessWith(
          {
            "file.read": (input: { path: string }) =>
              input.path === ".opencode/plans/remote.md"
                ? new TextEncoder().encode("# Remote Plan\n\nShip it.")
                : Promise.reject(new Error("not found")),
            "shell.get": () => ({ location: {}, data: { status: shellStatus, exit: 0 } }),
          },
          { serverUrl: "http://192.168.1.50:4096", external: true },
        );

        // Put a decoy local file at the same path to prove an external server reads via client.file.read.
        const planDir = join(cwd, ".opencode", "plans");
        mkdirSync(planDir, { recursive: true });
        writeFileSync(join(planDir, "remote.md"), "# Wrong Local Plan");

        yield* adapter.startSession({ threadId, cwd, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("m-rem-plan"),
          input: "plan remotely",
          interactionMode: "plan",
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: "msg_tl_m-rem-plan" });
        yield* send("session.tool.input.started", {
          sessionID: ROOT,
          assistantMessageID: "msg_rp",
          id: "call_rp",
          name: "write",
        });
        yield* send("session.tool.called", {
          sessionID: ROOT,
          assistantMessageID: "msg_rp",
          id: "call_rp",
          input: { filePath: ".opencode/plans/remote.md" },
        });
        yield* send("session.tool.success", { sessionID: ROOT, id: "call_rp" });
        yield* send("session.execution.succeeded", { sessionID: ROOT });

        const proposed = yield* next((event) => event.type === "turn.proposed.completed");
        expect(proposed.payload).toEqual({ planMarkdown: "# Remote Plan\n\nShip it." });
        yield* next((event) => event.type === "turn.completed");

        // Background shell exits while SSE is disconnected; resync reconciles and clears the snapshot.
        yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("m-bg-reconcile"),
          input: "serve",
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", {
          sessionID: ROOT,
          inboxID: "msg_tl_m-bg-reconcile",
        });
        yield* backgroundShell(send, "sh_recon");
        yield* next((event) => event.type === "task.snapshot.updated");
        yield* send("session.execution.succeeded", { sessionID: ROOT });
        yield* next((event) => event.type === "turn.completed");

        shellStatus = "exited";
        yield* PubSub.publish(signals, { _tag: "StreamOpened", generation: 1 });
        const completedTask = yield* next(
          (event) => event.type === "task.completed" && event.payload.taskId === "sh_recon",
        );
        expect(completedTask.payload).toMatchObject({ status: "completed" });
        const emptySnapshot = yield* next(
          (event) => event.type === "task.snapshot.updated" && event.payload.tasks.length === 0,
        );
        expect(emptySnapshot.payload).toEqual({ tasks: [] });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("lists and reads external OpenCode sessions for import with safety checks", () =>
    Effect.gen(function* () {
      const cwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-external-import-")));
      const otherCwd = realpathSync(mkdtempSync(join(tmpdir(), "opencode-external-other-")));
      const messagesBySession: Record<string, ReadonlyArray<Record<string, unknown>>> = {
        ses_ready: [
          {
            id: "msg_user_1",
            type: "user",
            text: "Fix the cache key collision",
            time: { created: 1_700_000_001_000 },
          },
          {
            id: "msg_asst_1",
            type: "assistant",
            time: { created: 1_700_000_002_000, completed: 1_700_000_003_000 },
            content: [
              { type: "reasoning", text: "checking keys" },
              { type: "text", text: "Normalized the cache key." },
            ],
          },
        ],
        ses_busy: [
          {
            id: "msg_busy_1",
            type: "user",
            text: "Running now",
            time: { created: 1_700_000_010_000 },
          },
        ],
        ses_empty: [],
      };
      const sessionInfoById: Record<string, Record<string, unknown>> = {
        ses_ready: {
          id: "ses_ready",
          title: "Cache key fix",
          location: { directory: cwd },
          time: { created: 1_700_000_000_000, updated: 1_700_000_005_000 },
        },
        ses_busy: {
          id: "ses_busy",
          title: "Active run",
          location: { directory: cwd },
          time: { created: 1_700_000_010_000, updated: 1_700_000_011_000 },
        },
        ses_empty: {
          id: "ses_empty",
          title: "Empty",
          location: { directory: cwd },
          time: { created: 1_700_000_012_000, updated: 1_700_000_012_000 },
        },
        ses_child: {
          id: "ses_child",
          parentID: "ses_ready",
          title: "Subagent",
          location: { directory: cwd },
          time: { created: 1_700_000_013_000, updated: 1_700_000_013_000 },
        },
        ses_other: {
          id: "ses_other",
          title: "Other repo",
          location: { directory: otherCwd },
          time: { created: 1_700_000_014_000, updated: 1_700_000_014_000 },
        },
        ses_archived: {
          id: "ses_archived",
          title: "Archived",
          location: { directory: cwd },
          time: {
            created: 1_700_000_015_000,
            updated: 1_700_000_015_000,
            archived: 1_700_000_016_000,
          },
        },
      };

      const { adapter, calls } = yield* harnessWith({
        "session.list": () => ({
          data: [
            sessionInfoById.ses_ready,
            sessionInfoById.ses_busy,
            sessionInfoById.ses_empty,
            sessionInfoById.ses_child,
            sessionInfoById.ses_other,
            sessionInfoById.ses_archived,
          ],
          cursor: { next: "cursor-page-2" },
        }),
        "session.active": () => ({ ses_busy: { type: "running" } }),
        "session.get": ({ sessionID }) => sessionInfoById[sessionID],
        "message.list": ({ sessionID }) => ({
          data: messagesBySession[sessionID] ?? [],
          cursor: {},
        }),
      });

      const page = yield* adapter.listExternalThreads!({
        providerInstanceId: INSTANCE_ID,
        cwd,
      });

      expect(page.nextCursor).toBe("cursor-page-2");
      expect(page.data.map((candidate) => candidate.providerThreadId)).toEqual([
        "ses_ready",
        "ses_busy",
        "ses_empty",
      ]);
      expect(page.data[0]).toMatchObject({
        providerInstanceId: INSTANCE_ID,
        providerThreadId: "ses_ready",
        source: "cli",
        name: "Cache key fix",
        preview: "Fix the cache key collision",
        status: "idle",
        canImport: true,
      });
      expect(page.data[1]).toMatchObject({
        providerThreadId: "ses_busy",
        status: "active",
        canImport: false,
      });
      expect(page.data[2]).toMatchObject({
        providerThreadId: "ses_empty",
        canImport: false,
      });

      const listCall = calls.find((call) => call.method === "session.list");
      expect(listCall?.input).toMatchObject({
        directory: cwd,
        parentID: null,
        archived: false,
        order: "desc",
      });

      const snapshot = yield* adapter.readExternalThread!({
        providerThreadId: "ses_ready",
        expectedCwd: cwd,
      });
      expect(snapshot.driver).toBe("opencode");
      expect(snapshot.resumeCursor).toEqual({
        schemaVersion: 1,
        sessionId: "ses_ready",
      });
      expect(snapshot.messages).toEqual([
        {
          providerItemId: "msg_user_1",
          providerTurnId: "msg_user_1",
          role: "user",
          text: "Fix the cache key collision",
          createdAt: new Date(1_700_000_001_000).toISOString(),
        },
        {
          providerItemId: "msg_asst_1",
          providerTurnId: "msg_user_1",
          role: "assistant",
          text: "Normalized the cache key.",
          createdAt: new Date(1_700_000_002_000).toISOString(),
        },
      ]);

      // Rejects subagent, archived, active, wrong-directory, and empty sessions.
      for (const badId of ["ses_child", "ses_archived", "ses_busy", "ses_other", "ses_empty"]) {
        const failed = yield* adapter.readExternalThread!({
          providerThreadId: badId,
          expectedCwd: cwd,
        }).pipe(Effect.result);
        expect(failed._tag).toBe("Failure");
        if (failed._tag === "Failure") {
          expect(failed.failure._tag).toBe("ProviderAdapterValidationError");
        }
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "boots fresh Plan sessions directly with the plan agent and enforces resumePolicy=required without moving directories",
    () =>
      Effect.gen(function* () {
        const otherDir = realpathSync(mkdtempSync(join(tmpdir(), "opencode-other-")));
        const { adapter, calls, threadId, cwd } = yield* harnessWith({
          "session.get": (input: { sessionID: string }) => ({
            id: input.sessionID,
            directory: otherDir,
          }),
        });

        // Fresh session in Plan mode creates with agent="plan" right away.
        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          interactionMode: "plan",
        });
        const createCall = calls.find((call) => call.method === "session.create");
        expect(createCall?.input).toMatchObject({ agent: "plan" });
        yield* adapter.stopSession(threadId);

        // resumePolicy="required" rejects missing cursor without calling session.create.
        const countBefore = calls.filter((call) => call.method === "session.create").length;
        const missingCursor = yield* adapter
          .startSession({
            threadId,
            cwd,
            runtimeMode: "full-access",
            resumePolicy: "required",
          })
          .pipe(Effect.result);
        expect(missingCursor._tag).toBe("Failure");
        expect(calls.filter((call) => call.method === "session.create").length).toBe(countBefore);

        // resumePolicy="required" refuses cross-directory session.move.
        const moved = yield* adapter
          .startSession({
            threadId,
            cwd,
            runtimeMode: "full-access",
            resumePolicy: "required",
            resumeCursor: { schemaVersion: 1, sessionId: "ses_other_dir" },
          })
          .pipe(Effect.result);
        expect(moved._tag).toBe("Failure");
        expect(calls.some((call) => call.method === "session.move")).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "generates prompt suggestions via session.generate after user turns and aborts stale calls",
    () =>
      Effect.gen(function* () {
        let shouldSuggest = true;
        let blockGenerate = false;
        let lastAbortSignal: AbortSignal | undefined;
        let generateStarted = yield* Deferred.make<void>();
        let releaseBlockedGenerate = yield* Deferred.make<void>();
        const emptyUsage = {
          tokens: { input: 100, output: 6, reasoning: 0, cache: { read: 90, write: 0 } },
          cost: 0.0001,
        };

        const { adapter, calls, send, next, allEvents, threadId, cwd } = yield* harnessWith(
          {
            "session.generate": async (_input, requestOptions) => {
              lastAbortSignal = requestOptions?.signal;
              if (blockGenerate) {
                await Effect.runPromise(Deferred.succeed(generateStarted, undefined));
                await Effect.runPromise(Deferred.await(releaseBlockedGenerate));
                return { text: "Stale suggestion that must drop", ...emptyUsage };
              }
              return { text: '  "Run the test suite."  ', ...emptyUsage };
            },
          },
          {
            promptSuggestions: {
              shouldSuggest: () => Effect.sync(() => shouldSuggest),
            },
          },
        );

        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
        });

        // 1. User-facing turn completes -> calls session.generate and emits sanitized suggestion.
        const firstTurn = yield* adapter.sendTurn({
          threadId,
          input: "Fix the sidebar layout",
          suggestNextMessage: true,
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: firstTurn.turnId });
        yield* send("session.execution.succeeded", { sessionID: ROOT });

        const suggestionEvent = yield* next(
          (event) =>
            event.type === "turn.prompt-suggestion.updated" && event.turnId === firstTurn.turnId,
        );
        expect(suggestionEvent.type).toBe("turn.prompt-suggestion.updated");
        if (suggestionEvent.type === "turn.prompt-suggestion.updated") {
          expect(suggestionEvent.payload.suggestion).toBe("Run the test suite.");
        }
        const generateCalls = calls.filter((call) => call.method === "session.generate");
        expect(generateCalls).toHaveLength(1);
        expect(generateCalls[0]?.input).toEqual({
          sessionID: ROOT,
          prompt: OPENCODE_SUGGESTION_PROMPT,
        });

        // 2. Non-user turn (suggestNextMessage omitted) -> zero extra session.generate calls.
        const secondTurn = yield* adapter.sendTurn({
          threadId,
          input: "Automated check",
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: secondTurn.turnId });
        yield* send("session.execution.succeeded", { sessionID: ROOT });
        yield* next(
          (event) => event.type === "turn.completed" && event.turnId === secondTurn.turnId,
        );
        yield* Effect.sleep(Duration.millis(20));
        expect(calls.filter((call) => call.method === "session.generate")).toHaveLength(1);

        let queued = false;
        const queuedTurn = yield* adapter.sendTurn({
          threadId,
          input: "Check the queue",
          suggestNextMessage: true,
          suggestionReady: Effect.sync(() => !queued),
        });
        queued = true;
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: queuedTurn.turnId });
        yield* send("session.execution.succeeded", { sessionID: ROOT });
        yield* next(
          (event) => event.type === "turn.completed" && event.turnId === queuedTurn.turnId,
        );
        yield* Effect.sleep(Duration.millis(20));
        expect(calls.filter((call) => call.method === "session.generate")).toHaveLength(1);

        // 3. Failed turn -> zero extra session.generate calls.
        const failedTurn = yield* adapter.sendTurn({
          threadId,
          input: "Failing turn",
          suggestNextMessage: true,
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: failedTurn.turnId });
        yield* send("session.execution.failed", {
          sessionID: ROOT,
          error: { type: "provider", message: "boom" },
        });
        yield* next(
          (event) => event.type === "turn.completed" && event.turnId === failedTurn.turnId,
        );
        yield* Effect.sleep(Duration.millis(20));
        expect(calls.filter((call) => call.method === "session.generate")).toHaveLength(1);

        // 4. Setting disabled -> zero extra session.generate calls.
        shouldSuggest = false;
        const disabledTurn = yield* adapter.sendTurn({
          threadId,
          input: "While disabled",
          suggestNextMessage: true,
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: disabledTurn.turnId });
        yield* send("session.execution.succeeded", { sessionID: ROOT });
        yield* next(
          (event) => event.type === "turn.completed" && event.turnId === disabledTurn.turnId,
        );
        yield* Effect.sleep(Duration.millis(20));
        expect(calls.filter((call) => call.method === "session.generate")).toHaveLength(1);
        shouldSuggest = true;

        // 5. Starting a new turn aborts an in-flight session.generate and drops its stale result.
        blockGenerate = true;
        const thirdTurn = yield* adapter.sendTurn({
          threadId,
          input: "Check lint",
          suggestNextMessage: true,
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: thirdTurn.turnId });
        yield* send("session.execution.succeeded", { sessionID: ROOT });
        yield* Deferred.await(generateStarted).pipe(Effect.timeout("5 seconds"));
        const abortedSignal = lastAbortSignal;
        blockGenerate = false;

        const fourthTurn = yield* adapter.sendTurn({
          threadId,
          input: "Ship it",
          suggestNextMessage: true,
        });
        expect(abortedSignal?.aborted).toBe(true);
        yield* Deferred.succeed(releaseBlockedGenerate, undefined);
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: fourthTurn.turnId });
        yield* send("session.execution.succeeded", { sessionID: ROOT });

        const fourthSuggestion = yield* next(
          (event) =>
            event.type === "turn.prompt-suggestion.updated" && event.turnId === fourthTurn.turnId,
        );
        expect(fourthSuggestion.type).toBe("turn.prompt-suggestion.updated");
        yield* Effect.sleep(Duration.millis(25));
        expect(
          allEvents.some(
            (event) =>
              event.type === "turn.prompt-suggestion.updated" && event.turnId === thirdTurn.turnId,
          ),
        ).toBe(false);

        // 6. A late interrupt for an older turn keeps the active suggestion alive,
        // while a turn-specific interrupt for the owning completed turn aborts it.
        generateStarted = yield* Deferred.make<void>();
        releaseBlockedGenerate = yield* Deferred.make<void>();
        blockGenerate = true;
        const fifthTurn = yield* adapter.sendTurn({
          threadId,
          input: "Verify docs",
          suggestNextMessage: true,
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: fifthTurn.turnId });
        yield* send("session.execution.succeeded", { sessionID: ROOT });
        yield* Deferred.await(generateStarted).pipe(Effect.timeout("5 seconds"));
        const fifthSignal = lastAbortSignal;
        blockGenerate = false;

        yield* adapter.interruptTurn(threadId, firstTurn.turnId);
        expect(fifthSignal?.aborted).toBe(false);

        yield* adapter.interruptTurn(threadId, fifthTurn.turnId);
        expect(fifthSignal?.aborted).toBe(true);
        yield* Deferred.succeed(releaseBlockedGenerate, undefined);
        yield* Effect.sleep(Duration.millis(25));
        expect(
          allEvents.some(
            (event) =>
              event.type === "turn.prompt-suggestion.updated" && event.turnId === fifthTurn.turnId,
          ),
        ).toBe(false);

        yield* adapter.stopSession(threadId);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "skips session.generate when the session suppresses prompt suggestions or the client lacks generate",
    () =>
      Effect.gen(function* () {
        // Suppressed session (promptSuggestions: false) must never call session.generate
        // even when a message qualifies for suggestNextMessage: true.
        const suppressed = yield* harnessWith(
          {
            "session.generate": () => ({
              text: "Should never run",
              tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
              cost: 0,
            }),
          },
          {
            promptSuggestions: { shouldSuggest: () => Effect.succeed(true) },
          },
        );
        yield* suppressed.adapter.startSession({
          threadId: suppressed.threadId,
          cwd: suppressed.cwd,
          runtimeMode: "full-access",
          promptSuggestions: false,
        });
        const suppressedTurn = yield* suppressed.adapter.sendTurn({
          threadId: suppressed.threadId,
          input: "Person message on child thread",
          suggestNextMessage: true,
        });
        yield* suppressed.send("session.execution.started", { sessionID: ROOT });
        yield* suppressed.send("session.inbox.delivered", {
          sessionID: ROOT,
          inboxID: suppressedTurn.turnId,
        });
        yield* suppressed.send("session.execution.succeeded", {
          sessionID: ROOT,
        });
        yield* suppressed.next(
          (event) => event.type === "turn.completed" && event.turnId === suppressedTurn.turnId,
        );
        yield* Effect.sleep(Duration.millis(25));
        expect(suppressed.calls.filter((call) => call.method === "session.generate")).toHaveLength(
          0,
        );
        yield* suppressed.adapter.stopSession(suppressed.threadId);

        // Older OpenCode client without session.generate completes cleanly without throwing.
        const legacy = yield* harnessWith(
          {},
          {
            promptSuggestions: { shouldSuggest: () => Effect.succeed(true) },
            omitSessionGenerate: true,
          },
        );
        yield* legacy.adapter.startSession({
          threadId: legacy.threadId,
          cwd: legacy.cwd,
          runtimeMode: "full-access",
        });
        const legacyTurn = yield* legacy.adapter.sendTurn({
          threadId: legacy.threadId,
          input: "Hello",
          suggestNextMessage: true,
        });
        yield* legacy.send("session.execution.started", { sessionID: ROOT });
        yield* legacy.send("session.inbox.delivered", {
          sessionID: ROOT,
          inboxID: legacyTurn.turnId,
        });
        yield* legacy.send("session.execution.succeeded", { sessionID: ROOT });
        const completed = yield* legacy.next(
          (event) => event.type === "turn.completed" && event.turnId === legacyTurn.turnId,
        );
        expect(completed.type).toBe("turn.completed");
        yield* legacy.adapter.stopSession(legacy.threadId);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "records token telemetry for root steps, child subagents, compactions, and prompt suggestions",
    () => {
      const recorded: Array<TokenUsageTelemetrySample> = [];
      const telemetryLayer = Layer.succeed(TokenUsageTelemetry, {
        captureConsent: () => 0,
        record: (sample, consent) => {
          if (consent !== null) recorded.push(sample);
        },
        flush: Effect.void,
      });
      return Effect.gen(function* () {
        const { adapter, send, next, threadId, cwd } = yield* harnessWith(
          {
            "session.generate": () => ({
              text: "Run the test suite.",
              tokens: {
                input: 120,
                output: 15,
                reasoning: 5,
                cache: { read: 40, write: 10 },
              },
            }),
          },
          {
            promptSuggestions: { shouldSuggest: () => Effect.succeed(true) },
          },
        );
        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          modelSelection: {
            instanceId: INSTANCE_ID,
            model: "anthropic/claude-sonnet-4-6",
          },
        });
        const turn = yield* adapter.sendTurn({
          threadId,
          input: "Check tokens",
          suggestNextMessage: true,
        });
        yield* send("session.execution.started", { sessionID: ROOT });
        yield* send("session.inbox.delivered", { sessionID: ROOT, inboxID: turn.turnId });

        // Root step with reasoning tokens added into outputTokens.
        yield* send("session.step.started", {
          sessionID: ROOT,
          assistantMessageID: "msg-root-1",
          model: { providerID: "anthropic", id: "claude-sonnet-4-6" },
        });
        yield* send("session.step.ended", {
          sessionID: ROOT,
          assistantMessageID: "msg-root-1",
          tokens: {
            input: 400,
            output: 70,
            reasoning: 30,
            cache: { read: 200, write: 50 },
          },
        });

        // Child subagent session running on a distinct model.
        yield* send("session.created", {
          sessionID: "ses_child_tokens",
          parentID: ROOT,
          agent: "general",
        });
        yield* send("session.step.started", {
          sessionID: "ses_child_tokens",
          assistantMessageID: "msg-child-1",
          model: { providerID: "anthropic", id: "claude-haiku-4-5" },
        });
        yield* send("session.step.ended", {
          sessionID: "ses_child_tokens",
          assistantMessageID: "msg-child-1",
          tokens: {
            input: 90,
            output: 25,
            cache: { read: 10 },
          },
        });

        // Compaction summary tokens.
        yield* send("session.compaction.ended", {
          sessionID: ROOT,
          reason: "auto",
          tokens: { input: 300, output: 60, cache: { read: 100 } },
        });

        // Finish turn -> triggers session.generate prompt suggestion.
        yield* send("session.execution.succeeded", { sessionID: ROOT });
        yield* next((event) => event.type === "turn.prompt-suggestion.updated");

        expect(recorded).toEqual([
          {
            provider: "opencode",
            model: "anthropic/claude-sonnet-4-6",
            totals: {
              uncachedInputTokens: 400,
              cachedInputTokens: 200,
              cacheCreationTokens: 50,
              outputTokens: 100,
              reasoningTokens: 30,
            },
          },
          {
            provider: "opencode",
            model: "anthropic/claude-haiku-4-5",
            totals: {
              uncachedInputTokens: 90,
              cachedInputTokens: 10,
              cacheCreationTokens: 0,
              outputTokens: 25,
              reasoningTokens: 0,
            },
          },
          {
            provider: "opencode",
            model: "anthropic/claude-sonnet-4-6",
            totals: {
              uncachedInputTokens: 300,
              cachedInputTokens: 100,
              cacheCreationTokens: 0,
              outputTokens: 60,
              reasoningTokens: 0,
            },
          },
          {
            provider: "opencode",
            model: "anthropic/claude-sonnet-4-6",
            totals: {
              uncachedInputTokens: 120,
              cachedInputTokens: 40,
              cacheCreationTokens: 10,
              outputTokens: 20,
              reasoningTokens: 5,
            },
          },
        ]);
        yield* adapter.stopSession(threadId);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(testLayer, telemetryLayer)));
    },
  );
});
