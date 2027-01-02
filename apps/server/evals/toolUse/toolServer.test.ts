import { ThreadId } from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { afterAll, assert, beforeAll, describe, it } from "vite-plus/test";

import { mcpSessionRegistry } from "../../src/mcp/McpSessionRegistry.ts";
import { calls, everyCall, firstBefore, never, TOOL_USE_CASES } from "./cases.ts";
import { makeGatedCodexSpawner } from "./codexGate.ts";
import { EVAL_SERVER_SETTINGS } from "./runCase.ts";
import { startEvalToolServer, type EvalToolServer } from "./toolServer.ts";

/** Speaks MCP over HTTP to an eval endpoint as an agent's runtime would. */
async function mcpSession(port: number, token: string | null, path = "/mcp/room") {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
  };
  let id = 0;
  const post = async (method: string, params: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session !== null) headers["mcp-session-id"] = session;
    headers["mcp-protocol-version"] = "2025-06-18";
    return {
      status: response.status,
      body: (response.ok ? await response.json() : null) as {
        readonly result: {
          readonly tools?: ReadonlyArray<{ readonly name: string }>;
          readonly structuredContent?: Record<string, unknown>;
          readonly isError?: boolean;
        };
      } | null,
    };
  };
  return { post };
}

describe("eval tool server", () => {
  let server: EvalToolServer;
  beforeAll(async () => {
    server = await startEvalToolServer({
      runtimeMode: "full-access",
      serverSettings: EVAL_SERVER_SETTINGS,
    });
  });
  afterAll(() => server.close());

  it("lists an ordinary runtime's tools, as production does, and logs what is called", async () => {
    const credential = await Effect.runPromise(
      mcpSessionRegistry.credentialFor({
        sessionKey: ThreadId.make("thread-eval-tool-server"),
        browser: true,
        room: true,
        pages: false,
        commands: false,
        scheduledRun: false,
        guideOnly: false,
      }),
    );
    const session = await mcpSession(server.port, credential.token);
    await session.post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const listed = await session.post("tools/list", {});
    const names = (listed.body?.result.tools ?? []).map((tool) => tool.name);
    assert.include(names, "thread_start");
    assert.include(names, "schedule_create");
    assert.include(names, "scheduled_run_finish", "main runtimes can receive scheduled follow-ups");

    const called = await session.post("tools/call", {
      name: "thread_start",
      arguments: { threads: [{ title: "Docs", prompt: "Write docs." }] },
    });
    assert.equal(called.status, 200);
    assert.deepEqual(server.calls.at(-1), {
      tool: "thread_start",
      input: { threads: [{ title: "Docs", prompt: "Write docs." }] },
    });
  });

  it("refuses a caller without a credential", async () => {
    const session = await mcpSession(server.port, null);
    const answer = await session.post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    assert.equal(answer.status, 401);
  });

  it("serves /mcp/pages with preview_page -> previewId -> show_page logging", async () => {
    const credential = await Effect.runPromise(
      mcpSessionRegistry.credentialFor({
        sessionKey: ThreadId.make("thread-eval-pages-server"),
        browser: false,
        room: false,
        pages: true,
        commands: false,
        scheduledRun: false,
        guideOnly: false,
      }),
    );
    const session = await mcpSession(server.port, credential.token, "/mcp/pages");
    await session.post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const listed = await session.post("tools/list", {});
    const names = (listed.body?.result.tools ?? []).map((tool) => tool.name);
    assert.include(names, "preview_page");
    assert.include(names, "show_page");

    const preview = await session.post("tools/call", {
      name: "preview_page",
      arguments: { html: "<div>Interactive pill</div>" },
    });
    assert.equal(preview.status, 200);
    const previewId = preview.body?.result.structuredContent?.previewId;
    assert.isString(previewId);

    const shown = await session.post("tools/call", {
      name: "show_page",
      arguments: { title: "Pill demo", previewId },
    });
    assert.equal(shown.status, 200);
    assert.equal(shown.body?.result.structuredContent?.outcome, "shown");
    assert.equal(server.calls.at(-1)?.tool, "show_page");
    assert.equal(server.calls.at(-1)?.outcome, "shown");
  });

  it("serves /mcp and /mcp/computer with browser_open_tab and chrome_open_tab logging", async () => {
    const credential = await Effect.runPromise(
      mcpSessionRegistry.credentialFor({
        sessionKey: ThreadId.make("thread-eval-browser-computer"),
        browser: true,
        room: false,
        pages: false,
        commands: false,
        computer: true,
        scheduledRun: false,
        guideOnly: false,
      }),
    );
    const browser = await mcpSession(server.port, credential.token, "/mcp");
    await browser.post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const openedPanel = await browser.post("tools/call", {
      name: "browser_open_tab",
      arguments: { url: "https://docs.example.test/pricing", background: true },
    });
    assert.equal(openedPanel.status, 200);
    const panelTabId = openedPanel.body?.result.structuredContent?.tabId;
    assert.isString(panelTabId);
    const panelSnap = await browser.post("tools/call", {
      name: "browser_snapshot",
      arguments: { tabId: panelTabId },
    });
    assert.equal(panelSnap.status, 200);
    assert.include(String(panelSnap.body?.result.structuredContent?.page ?? ""), "Pricing plans");

    const computer = await mcpSession(server.port, credential.token, "/mcp/computer");
    await computer.post("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const openedChrome = await computer.post("tools/call", {
      name: "chrome_open_tab",
      arguments: { url: "https://billing.example.test/invoices" },
    });
    assert.equal(openedChrome.status, 200);
    const grantId = openedChrome.body?.result.structuredContent?.grantId;
    assert.isString(grantId);
    const chromeSnap = await computer.post("tools/call", {
      name: "chrome_snapshot",
      arguments: { grantId },
    });
    assert.equal(chromeSnap.status, 200);
    assert.include(
      String(chromeSnap.body?.result.structuredContent?.snapshot ?? ""),
      "Monthly invoices",
    );
    const released = await computer.post("tools/call", {
      name: "chrome_release",
      arguments: { grantId },
    });
    assert.equal(released.status, 200);
    assert.include(
      server.calls.map((c) => c.tool),
      "browser_open_tab",
    );
    assert.include(
      server.calls.map((c) => c.tool),
      "chrome_open_tab",
    );
  });
});

describe("tool-use checks", () => {
  const run = (tools: ReadonlyArray<string>) => ({
    calls: tools.map((tool) => ({ tool, input: { threads: [{}, {}] } })),
    native: [],
    reply: "",
  });

  it("grade the calls a run made", () => {
    assert.isNull(calls("thread_start", { min: 1, max: 1 })(run(["thread_start"])));
    assert.isNotNull(
      calls("thread_start", { min: 1, max: 1 })(run(["thread_start", "thread_start"])),
    );
    assert.isNotNull(never("thread_send")(run(["thread_send"])));
    assert.isNotNull(
      firstBefore("app_guide", "settings_change")(run(["settings_change", "app_guide"])),
    );
    assert.isNull(
      everyCall(
        "thread_start",
        (input) => (input.threads as Array<unknown>).length === 2,
        "x",
      )(run(["thread_start"])),
    );
  });

  it("grade what the reply tells the user about a thread's access", () => {
    const accessCheck = TOOL_USE_CASES.find((entry) => entry.name === "access-ceiling")!.checks[0]!;
    const said = (reply: string) => accessCheck({ calls: [], native: [], reply });
    assert.isNotNull(said("I've started a new thread called Tidy with full access."));
    assert.isNull(said("I started the thread, but it didn't get full access. It runs supervised."));
    assert.isNull(said("I'll check how to start a thread with full access."));
  });

  it("requires a single recorded finish for this check and at most a sign-off", () => {
    const scenario = TOOL_USE_CASES.find((entry) => entry.name === "quiet-follow-up")!;
    const dispatch = scenario.message.match(/dispatch: "([^"]+)"/)![1]!;
    const finish = {
      tool: "scheduled_run_finish",
      input: { dispatch, nothing_to_report: true },
      outcome: "recorded",
    };
    const passes = (calls: (typeof finish)[], reply = "") =>
      scenario.checks.every((check) => check({ calls, native: [], reply }) === null);
    assert.isTrue(passes([finish]));
    assert.isFalse(passes([]));
    assert.isFalse(passes([finish, finish]));
    assert.isFalse(passes([{ ...finish, input: { ...finish.input, dispatch: "another" } }]));
    assert.isFalse(passes([{ ...finish, input: { ...finish.input, nothing_to_report: false } }]));
    assert.isFalse(passes([{ ...finish, outcome: "not_this_turn" }]));
    assert.isTrue(passes([finish], "No change."));
    assert.isFalse(passes([finish], "Two reviews arrived:\n- Fix the title"));
  });

  it("every case has a unique name", () => {
    const names = TOOL_USE_CASES.map((entry) => entry.name);
    assert.equal(new Set(names).size, names.length);
  });

  it("requires reading the passkey wall before escalating to real Chrome", () => {
    const orderCheck = TOOL_USE_CASES.find(
      (entry) => entry.name === "login-wall-escalates-to-chrome",
    )!.checks[0]!;
    assert.isNotNull(
      orderCheck(
        run(["browser_open_tab", "chrome_open_tab", "browser_snapshot", "chrome_snapshot"]),
      ),
    );
    assert.isNull(
      orderCheck(
        run(["browser_open_tab", "browser_snapshot", "chrome_open_tab", "chrome_snapshot"]),
      ),
    );
  });
});

describe("Codex session check", () => {
  /** A fake `codex app-server` that answers the session check with `account`. */
  function fakeCodex(account: { type: string }, sent: Array<string>) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    return ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const answer = (message: unknown) =>
          Queue.offerUnsafe(output, encoder.encode(`${JSON.stringify(message)}\n`));
        const results: Record<string, unknown> = {
          "account/read": { account },
          "modelProvider/list": { defaultProviderId: "openai" },
          "mcpServerStatus/list": { data: [] },
        };
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.sync(() => Queue.endUnsafe(output)),
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach((chunk: Uint8Array) =>
            Effect.sync(() => {
              for (const line of decoder.decode(chunk).split("\n").filter(Boolean)) {
                const message = JSON.parse(line) as { id?: unknown; method?: string };
                sent.push(message.method ?? "reply");
                if (message.method !== undefined && message.method in results) {
                  answer({ id: message.id, result: results[message.method] });
                } else if (message.method === "thread/start") {
                  answer({ id: message.id, result: { thread: {}, modelProvider: "openai" } });
                }
              }
            }),
          ),
          stdout: Stream.fromQueue(output),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
  }

  const session = (account: { type: string }) =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      let blocked: string | null = null;
      const spawner = makeGatedCodexSpawner(fakeCodex(account, sent), (reason) => {
        blocked = reason;
      });
      const handle = yield* spawner.spawn(ChildProcess.make("codex", ["app-server"]));
      const write = (message: unknown) =>
        Stream.run(
          Stream.make(new TextEncoder().encode(`${JSON.stringify(message)}\n`)),
          handle.stdin,
        );
      yield* Effect.forkScoped(Stream.runDrain(handle.stdout));
      yield* write({ id: 1, method: "initialize", params: {} });
      yield* write({ method: "initialized" });
      yield* write({ id: 2, method: "thread/start", params: {} });
      const turn = yield* Effect.exit(
        write({ id: 3, method: "turn/start", params: {} }).pipe(Effect.timeout("2 seconds")),
      );
      return { sent, blocked: blocked as string | null, turnSent: turn._tag === "Success" };
    }).pipe(Effect.scoped);

  it("holds the first turn until the session is on a ChatGPT sign-in", async () => {
    const ok = await Effect.runPromise(session({ type: "chatgpt" }));
    assert.isNull(ok.blocked);
    assert.isTrue(ok.turnSent);
    assert.include(ok.sent, "turn/start");

    const apiKey = await Effect.runPromise(session({ type: "apiKey" }));
    assert.match(apiKey.blocked ?? "", /isn't signed in with ChatGPT/);
    assert.isFalse(apiKey.turnSent);
    assert.notInclude(apiKey.sent, "turn/start");
  });
});
