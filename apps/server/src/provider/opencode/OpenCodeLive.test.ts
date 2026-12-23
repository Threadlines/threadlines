/**
 * Optional checks against a real OpenCode 2 install, in an isolated home so
 * they never touch the user's own OpenCode data. Most run real model turns
 * on OpenCode's free models, so they are slow; the subagent check scripts a
 * local model instead.
 * Enable with: THREADLINES_OPENCODE_BIN=/path/to/opencode vp run '@threadlines/server#test' OpenCodeLive
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  ThreadId,
} from "@threadlines/contracts";
import { compareSemverVersions } from "@threadlines/shared/semver";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import { makeOpenCodeAdapter } from "../Layers/OpenCodeAdapter.ts";
import { runOpenCode } from "./OpenCodeClient.ts";
import { makeOpenCodeServerManager } from "./OpenCodeServerManager.ts";

const binaryPath = process.env.THREADLINES_OPENCODE_BIN;
const INSTANCE_ID = ProviderInstanceId.make("opencode");
const TURN_TIMEOUT = Duration.seconds(150);

function isolatedEnvironment(): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), "threadlines-opencode-"));
  return {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: join(home, "data"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
  };
}

function workspace(): string {
  const directory = mkdtempSync(join(tmpdir(), "threadlines-opencode-work-"));
  mkdirSync(directory, { recursive: true });
  return realpathSync(directory);
}

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "opencode-live-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

/** A free model, so the checks need no credentials. */
const pickFreeModel = (
  manager: Effect.Success<ReturnType<typeof makeOpenCodeServerManager>>,
  cwd: string,
) =>
  manager.withServer(({ server }) =>
    runOpenCode("model.list", (signal) =>
      server.client.model.list({ location: { directory: cwd } }, { signal }),
    ).pipe(
      // The list fills a moment after the server starts.
      Effect.repeat({
        until: (result) => (result.data ?? []).some((model) => model.providerID === "opencode"),
        schedule: Schedule.spaced(Duration.millis(250)),
        times: 40,
      }),
      Effect.map((result) => {
        const free = (result.data ?? []).filter(
          (model) =>
            model.providerID === "opencode" &&
            (model.cost ?? []).every((tier) => tier.input === 0 && tier.output === 0),
        );
        const model = free.find((candidate) => candidate.id === "space-bunny-free") ?? free[0];
        if (!model) throw new Error("OpenCode lists no free model.");
        return `${model.providerID}/${model.id}`;
      }),
    ),
  );

interface ScriptedStep {
  readonly text?: string;
  readonly tool?: { readonly name: string; readonly input: unknown };
}
interface ScriptedMessage {
  readonly role: string;
  readonly content: unknown;
}

const messageText = (message: ScriptedMessage | undefined) =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");

/**
 * An OpenAI-style model whose replies are scripted: `steps` maps a word in a
 * user message to what the model does at each step after it. `results` holds
 * what its tool calls returned.
 */
const scriptedModel = (steps: Record<string, ReadonlyArray<ScriptedStep>>) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const results: Record<string, ReadonlyArray<string>> = {};
      const server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => {
          const parsed = JSON.parse(body);
          const messages = (parsed.messages ?? []) as ReadonlyArray<ScriptedMessage>;
          const wordIn = (message: ScriptedMessage | undefined) =>
            message?.role === "user"
              ? Object.keys(steps).find((key) => messageText(message).includes(key))
              : undefined;
          const asked = messages.findLastIndex((message) => wordIn(message) !== undefined);
          // Naming the session sends the same words, but offers no tools.
          const word = parsed.tools?.length ? wordIn(messages[asked]) : undefined;
          const done = messages.slice(asked + 1).filter((message) => message.role === "tool");
          if (word) results[word] = done.map(messageText);
          const step = (word ? steps[word]![done.length] : undefined) ?? { text: "noted" };
          const delta = step.tool
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${word}_${done.length}`,
                    type: "function",
                    function: {
                      name: step.tool.name,
                      arguments: JSON.stringify(step.tool.input),
                    },
                  },
                ],
              }
            : { role: "assistant", content: step.text };
          const chunk = (part: unknown, finish: string | null) =>
            `data: ${JSON.stringify({
              id: "scripted",
              object: "chat.completion.chunk",
              created: 1,
              model: "fake",
              choices: [{ index: 0, delta: part, finish_reason: finish }],
            })}\n\n`;
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(chunk(delta, null));
          response.write(chunk({}, step.tool ? "tool_calls" : "stop"));
          response.end("data: [DONE]\n\n");
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      return { server, results, baseURL };
    }),
    ({ server }) =>
      Effect.promise(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }),
  );

const setupWith = (environment: NodeJS.ProcessEnv, modelSlug?: string) =>
  Effect.gen(function* () {
    const manager = yield* makeOpenCodeServerManager({
      binaryPath: binaryPath!,
      environment,
    });
    const adapter = yield* makeOpenCodeAdapter({
      instanceId: INSTANCE_ID,
      settings: {
        enabled: true,
        binaryPath: binaryPath!,
        serverUrl: "",
        serverPassword: "",
        accountFolder: "",
        customModels: [],
      },
      manager,
    });
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const cwd = workspace();
    const model = modelSlug ?? (yield* pickFreeModel(manager, cwd));
    const nextEvent = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (predicate(event)) return event;
        }
      }).pipe(Effect.timeout(TURN_TIMEOUT));
    return { manager, adapter, cwd, model, nextEvent };
  });
const setup = Effect.suspend(() => setupWith(isolatedEnvironment()));

describe.runIf(binaryPath !== undefined)("OpenCode 2 live", () => {
  it.live(
    "starts a private server, streams events, and stops it when idle",
    () =>
      Effect.gen(function* () {
        const manager = yield* makeOpenCodeServerManager({
          binaryPath: binaryPath!,
          environment: isolatedEnvironment(),
          idleTtl: Duration.seconds(1),
        });
        const opened = yield* manager.signals.pipe(
          Stream.filter((signal) => signal._tag === "StreamOpened"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const gone = yield* manager.signals.pipe(
          Stream.filter((signal) => signal._tag === "ServerGone"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );

        const { server } = yield* manager.withServer((active) => Effect.succeed(active));
        expect(server.version).toMatch(/^2\./);
        const info = yield* runOpenCode("info", (signal) => server.client.server.info({ signal }));
        expect(info.version).toBe(server.version);
        yield* Fiber.join(opened);

        const [signal] = yield* Fiber.join(gone);
        expect(signal).toMatchObject({ _tag: "ServerGone", unexpected: false });
        yield* server.exited.pipe(Effect.timeout(Duration.seconds(5)));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  );

  it.live(
    "runs a turn, asks before a command, rolls back, and stops a running command",
    () =>
      Effect.gen(function* () {
        const { adapter, cwd, model, nextEvent } = yield* setup;
        const threadId = ThreadId.make("opencode-live-thread");
        const modelSelection = { instanceId: INSTANCE_ID, model };
        const session = yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "approval-required",
          modelSelection,
        });
        expect(session.providerThreadId).toMatch(/^ses_/);

        // A plain turn streams text and completes.
        const first = yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("live-first"),
          input: "Reply with exactly the word: pineapple",
          modelSelection,
        });
        yield* nextEvent(
          (event) => event.type === "content.delta" && event.turnId === first.turnId,
        );
        const firstDone = yield* nextEvent(
          (event) => event.type === "turn.completed" && event.turnId === first.turnId,
        );
        expect(firstDone).toMatchObject({ payload: { state: "completed" } });

        // Supervised: a command waits for approval, then runs.
        const second = yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("live-second"),
          input:
            "Use your shell tool to run exactly `echo threadlines-ok`, then say what it printed.",
          modelSelection,
        });
        const asked = yield* nextEvent((event) => event.type === "request.opened");
        expect(asked).toMatchObject({ payload: { requestType: "exec_command_approval" } });
        yield* adapter.respondToRequest(threadId, asked.requestId! as never, "accept");
        const ran = yield* nextEvent(
          (event) =>
            event.type === "content.delta" &&
            event.payload.streamKind === "command_output" &&
            event.payload.delta.includes("threadlines-ok"),
        );
        expect(ran.turnId).toBe(second.turnId);
        const secondDone = yield* nextEvent(
          (event) => event.type === "turn.completed" && event.turnId === second.turnId,
        );
        expect(secondDone).toMatchObject({ payload: { state: "completed" } });

        // Rolling back one turn removes the second prompt from OpenCode's history.
        const rolledBack = yield* adapter.rollbackThread(threadId, 1, {
          targetUserMessageId: MessageId.make("live-second"),
        });
        expect(rolledBack.turns.map((turn) => turn.id)).toEqual([first.turnId]);

        // Full access: a long command is stopped and the turn ends interrupted.
        yield* adapter.stopSession(threadId);
        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          modelSelection,
          resumeCursor: session.resumeCursor,
        });
        const third = yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("live-third"),
          input: "Use your shell tool to run exactly `sleep 60`, then say done.",
          modelSelection,
        });
        yield* nextEvent(
          (event) =>
            event.type === "item.started" &&
            event.turnId === third.turnId &&
            event.payload.itemType === "command_execution",
        );
        yield* adapter.interruptTurn(threadId, third.turnId);
        const thirdDone = yield* nextEvent(
          (event) => event.type === "turn.completed" && event.turnId === third.turnId,
        );
        expect(thirdDone).toMatchObject({ payload: { state: "interrupted" } });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    600_000,
  );
  it.live(
    "keeps agents out of other sessions while subagents work in the background",
    () =>
      Effect.gen(function* () {
        // Each call reports what it got, so a refusal cannot hide the next one.
        const reach = {
          name: "execute",
          input: {
            code: `const tried = {};
const session = tools.opencode.session;
const calls = {
  create: () => session.create({ prompt: "stray" }),
  prompt: () => session.prompt({ sessionID: "ses_other", text: "stray" }),
  interrupt: () => session.interrupt({ sessionID: "ses_other" }),
  move: () => session.move({ directory: "." }),
  rename: () => session.rename({ title: "stray" }),
  automation: () => tools.automation.list({}),
};
for (const name of Object.keys(calls)) {
  try { await calls[name](); tried[name] = "reached"; }
  catch (error) { tried[name] = String(error); }
}
return tried;`,
          },
        };
        const delegate = (word: string) => ({
          name: "subagent",
          input: { agent: "general", description: "Look around", prompt: word },
        });
        const model = yield* scriptedModel({
          "case-control": [{ tool: reach }, { text: "tried" }],
          "case-root": [{ tool: reach }, { tool: delegate("case-child") }, { text: "delegated" }],
          "case-child": [{ tool: reach }, { tool: delegate("case-leaf") }, { text: "child done" }],
          "case-leaf": [{ text: "leaf done" }],
        });
        const environment = isolatedEnvironment();
        const configDir = join(environment.XDG_CONFIG_HOME!, "opencode");
        mkdirSync(configDir, { recursive: true });
        // The user's own config allows everything, by name too.
        const permissions = ["*", "opencode_session_*", "opencode_session_create"].map(
          (action) => ({ action, resource: "*", effect: "allow" }),
        );
        writeFileSync(
          join(configDir, "opencode.json"),
          JSON.stringify({
            model: "fake/fake",
            autoupdate: false,
            automations: true,
            permissions,
            agents: { build: { permissions }, general: { permissions } },
            provider: {
              fake: {
                npm: "@ai-sdk/openai-compatible",
                options: { baseURL: model.baseURL, apiKey: "none" },
                models: {
                  fake: {
                    name: "Fake",
                    tool_call: true,
                    limit: { context: 100_000, output: 8_000 },
                  },
                },
              },
            },
          }),
        );
        const { adapter, manager, cwd, nextEvent } = yield* setupWith(environment, "fake/fake");
        const modelSelection = { instanceId: INSTANCE_ID, model: "fake/fake" };

        // These tools, and subagents of subagents by default, came with 2.6.0.
        const { server: running } = yield* manager.server;
        if (compareSemverVersions(running.version, "2.6.0") < 0) return;

        // Without our rules the same call gets through, so the check means something.
        yield* manager.withServer(({ server }) =>
          Effect.promise(async () => {
            const { id: sessionID } = await server.client.session.create({
              location: { directory: cwd },
            });
            await server.client.session.prompt({ sessionID, text: "case-control" });
            await expect
              .poll(() => model.results["case-control"]?.length, { timeout: 30_000 })
              .toBe(1);
          }),
        );
        const tried = (word: string) =>
          JSON.parse(model.results[word]![0]!) as Record<string, string>;
        expect(tried("case-control")).toMatchObject({
          create: "reached",
          prompt: expect.stringContaining("Unable to prompt session"),
          interrupt: expect.stringContaining("Unable to interrupt session"),
          move: "reached",
          rename: "reached",
          // Off for the whole server, whatever the user's config says.
          automation: expect.stringContaining("Unknown tool"),
        });

        const threadId = ThreadId.make("opencode-live-subagents");
        const session = yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          modelSelection,
        });
        yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("live-subagents"),
          input: "case-root",
          modelSelection,
        });
        const started = yield* nextEvent((event) => event.type === "task.started");
        const childId = (started.payload as { readonly taskId: string }).taskId;
        const ended = yield* nextEvent(
          (event) =>
            event.type === "subagent.metadata.updated" &&
            event.payload.agentThreadId !== childId &&
            event.payload.status === "completed",
        );
        const leaf = ended.payload as { readonly agentThreadId: string };
        expect(leaf).toMatchObject({ parentAgentThreadId: childId, resultBody: "leaf done" });

        for (const word of ["case-root", "case-child"]) {
          for (const [name, outcome] of Object.entries(tried(word))) {
            expect(outcome, `${word} ${name}`).toContain("Unknown tool");
          }
        }

        yield* adapter.stopSession(threadId);
        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          modelSelection,
          resumeCursor: session.resumeCursor,
        });
        const transcript = yield* adapter.readSubagentTranscript!(threadId, {
          threadId,
          agentId: leaf.agentThreadId,
        });
        expect(JSON.stringify(transcript.entries)).toContain("leaf done");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    120_000,
  );

  it.live(
    "moves a resumed session to the checkout it resumes in",
    () =>
      Effect.gen(function* () {
        const { adapter, manager, cwd, model, nextEvent } = yield* setup;
        const threadId = ThreadId.make("opencode-live-move");
        const modelSelection = { instanceId: INSTANCE_ID, model };
        const first = yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          modelSelection,
        });
        yield* adapter.stopSession(threadId);

        const elsewhere = workspace();
        yield* adapter.startSession({
          threadId,
          cwd: elsewhere,
          runtimeMode: "full-access",
          modelSelection,
          resumeCursor: first.resumeCursor,
        });
        const info = yield* manager.withServer(({ server }) =>
          runOpenCode("session.get", (signal) =>
            server.client.session.get({ sessionID: first.providerThreadId! }, { signal }),
          ),
        );
        expect(info.location.directory).toBe(elsewhere);

        const turn = yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("live-moved"),
          input: "Reply with exactly the word: moved",
          modelSelection,
        });
        const done = yield* nextEvent(
          (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
        );
        expect(done).toMatchObject({ payload: { state: "completed" } });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    300_000,
  );
});
