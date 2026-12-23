// @effect-diagnostics nodeBuiltinImport:off
/** fx's mid-turn messages and questions, through the adapter, against a scripted `fx acp`. */
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ApprovalRequestId,
  FxSettings,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  type ProviderUserInputAnswers,
  ThreadId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import { makeAcpAdapter } from "./AcpAdapter.ts";
import type { UsageLedgerEntry } from "../../usage/usageLedger.ts";
import { FX_ACP_DESCRIPTOR } from "./FxAcpSupport.ts";

const isWindows = process.platform === "win32";

/**
 * Speaks as fx 0.0.21 does. The prompt decides the case:
 * - "refuse": waits for a steer, answers the turn, then refuses the steer as
 *   undelivered. The steer sent again runs as a turn of its own.
 * - "ask": asks two questions, and replies with what it heard, in order.
 * - "give up": asks, then withdraws the question.
 * - "die": waits for a steer, answers the turn, then exits.
 * - "stop": works until it is cancelled. A steer after that starts new work.
 */
const FAKE_FX = String.raw`
const readline = require("node:readline");
const out = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const say = (text) =>
  out({
    method: "session/update",
    params: {
      sessionId: "fx-1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });
const usage = { totalTokens: 11, inputTokens: 10, outputTokens: 1 };
const question = (title, choices) => ({
  type: "string",
  title,
  oneOf: [...choices, "Other"].map((choice) => ({ const: choice, title: choice })),
});
const ask = () =>
  out({
    id: 900,
    method: "elicitation/create",
    params: {
      sessionId: "fx-1",
      toolCallId: "call-1",
      mode: "form",
      message:
        "fx asks: 1. Which branch?\n- main: The release branch\n- dev: Work in progress\n\n2. Run the tests?\n- Yes: All of them",
      requestedSchema: {
        type: "object",
        properties: {
          answer_1: question("Which branch?", ["main", "dev"]),
          answer_2: question("Run the tests?", ["Yes", "No"]),
        },
        required: ["answer_1", "answer_2"],
      },
    },
  });
let main;
let mode = "";
const heard = [];
const steered = [];
const finishAsked = () => {
  say(heard.join(" | "));
  out({ id: main, result: { stopReason: "end_turn", usage } });
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === 900 && message.method === undefined) {
    heard.push("form " + JSON.stringify(message.result ?? { error: message.error.code }));
    finishAsked();
    return;
  }
  switch (message.method) {
    case "initialize":
      return out({
        id: message.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, _meta: { fx: { steering: true } } },
          agentInfo: { name: "fx", version: "0.0.21" },
          authMethods: [],
        },
      });
    case "session/new":
      return out({ id: message.id, result: { sessionId: "fx-1", configOptions: [] } });
    case "session/prompt": {
      const text = message.params.prompt.map((block) => block.text).join("\n");
      const steer = message.params._meta?.fx?.steer === true;
      if (!steer) {
        main = message.id;
        mode = text;
        if (text !== "ask" && text !== "give up") return say("Working.");
        ask();
        if (text === "give up") out({ method: "$/cancel_request", params: { requestId: 900 } });
        return;
      }
      if (mode === "refuse") {
        mode = "refused";
        out({ id: main, result: { stopReason: "end_turn", usage } });
        return out({
          id: message.id,
          error: {
            code: -32600,
            message:
              "Steering prompt was not delivered because the turn ended first; send it as a new prompt",
          },
        });
      }
      if (mode === "die") {
        out({ id: main, result: { stopReason: "end_turn", usage } });
        return process.stdout.write("", () => process.exit(1));
      }
      if (mode === "stop") {
        steered.push(message.id);
        return;
      }
      if (mode === "stopped") {
        say("New work.");
        return out({ id: message.id, result: { stopReason: "end_turn", usage } });
      }
      if (mode === "refused") {
        say("Then: " + text);
        return out({ id: message.id, result: { stopReason: "end_turn", usage } });
      }
      heard.push("message " + text);
      return out({
        id: message.id,
        result: { stopReason: "end_turn", _meta: { fx: { steering: "absorbed" } } },
      });
    }
    case "session/cancel":
      mode = "stopped";
      out({ id: main, result: { stopReason: "cancelled", usage } });
      for (const id of steered) {
        out({ id, error: { code: -32600, message: "Steering prompt was not delivered because the turn ended first" } });
      }
      return;
    default:
      if (message.id !== undefined) out({ id: message.id, result: {} });
  }
});
`;

const makeFakeFx = (steering: boolean) =>
  Effect.promise(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fake-fx-"));
    const script = path.join(dir, "fx.cjs");
    await writeFile(
      script,
      steering ? FAKE_FX : FAKE_FX.replace("steering: true", "steering: false"),
      "utf8",
    );
    const wrapper = path.join(dir, isWindows ? "fx.cmd" : "fx.sh");
    await writeFile(
      wrapper,
      isWindows
        ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
      "utf8",
    );
    await chmod(wrapper, 0o755);
    return wrapper;
  });

/** Runs one turn and returns its events, answering a question with `answers`. */
const runTurn = (input: {
  readonly prompt: string;
  readonly steer?: string;
  /** Presses Stop as the steer is sent. */
  readonly stop?: boolean;
  readonly answers?: ProviderUserInputAnswers;
  /** An fx that takes no messages mid-turn. */
  readonly steering?: boolean;
}) =>
  Effect.gen(function* () {
    const usage = yield* Queue.unbounded<UsageLedgerEntry>();
    // The host runs fx itself here; on Windows the real one goes through WSL.
    const { resolveSessionCwd: _cwd, spawn: _spawn, ...descriptor } = FX_ACP_DESCRIPTOR;
    const adapter = yield* makeAcpAdapter(
      {
        ...descriptor,
        resolveBinaryOnHost: () => true,
        spawn: (settings, cwd) => ({ command: settings.binaryPath, args: ["acp"], cwd }),
      },
      yield* Schema.decodeEffect(FxSettings)({
        enabled: true,
        binaryPath: yield* makeFakeFx(input.steering ?? true),
      }),
      { recordTurnUsage: (entry) => Queue.offer(usage, entry).pipe(Effect.asVoid) },
    );
    const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
    yield* Stream.runForEach(adapter.streamEvents, (event) => Queue.offer(queue, event)).pipe(
      Effect.forkScoped,
    );
    const threadId = ThreadId.make("fx-adapter-thread");
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("fx"),
      threadId,
      cwd: process.cwd(),
      runtimeMode: "full-access",
    });
    const { turnId } = yield* adapter.sendTurn({ threadId, input: input.prompt });
    const events: ProviderRuntimeEvent[] = [];
    // Stop is pressed on an fx that is at work.
    while (input.stop && events.at(-1)?.type !== "content.delta") {
      events.push(yield* Queue.take(queue));
    }
    if (input.steer !== undefined) {
      const steer = adapter.steerTurn!({ threadId, input: input.steer, expectedTurnId: turnId });
      yield* input.stop
        ? Effect.all([Effect.ignore(steer), adapter.interruptTurn(threadId)], {
            concurrency: "unbounded",
          })
        : steer;
    }
    while (events.at(-1)?.type !== "turn.completed") {
      const event = yield* Queue.take(queue);
      events.push(event);
      if (event.type === "user-input.requested" && input.answers !== undefined) {
        yield* adapter.respondToUserInput(
          threadId,
          ApprovalRequestId.make(event.requestId!),
          input.answers,
        );
      }
    }
    const counted = yield* Queue.take(usage);
    yield* Effect.ignore(adapter.stopSession(threadId));
    return {
      events,
      counted,
      text: events
        .flatMap((event) => (event.type === "content.delta" ? [event.payload.delta] : []))
        .join(""),
    };
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-fx-adapter-test-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

it.live("sends a message again that fx refused as its turn ended, inside the same turn", () =>
  Effect.gen(function* () {
    const { events, text, counted } = yield* runTurn({ prompt: "refuse", steer: "use tabs" });
    assert.equal(text, "Working.Then: use tabs");
    // One turn holds both replies.
    assert.equal(events.filter((event) => event.type === "turn.started").length, 1);
    assert.deepInclude(events.at(-1)?.payload, { state: "completed" });
    assert.deepInclude(counted.totals, { uncachedInputTokens: 20, outputTokens: 2 });
  }),
);

it.live("sends fx an answer in the user's own words as a message ahead of its form", () =>
  Effect.gen(function* () {
    const { events, text } = yield* runTurn({
      prompt: "ask",
      answers: { answer_1: "staging", answer_2: "Yes" },
    });
    const asked = events.find((event) => event.type === "user-input.requested");
    assert.deepEqual(asked?.type === "user-input.requested" ? asked.payload.questions : undefined, [
      {
        id: "answer_1",
        header: "Question 1",
        question: "Which branch?",
        options: [
          { label: "main", description: "The release branch" },
          { label: "dev", description: "Work in progress" },
        ],
        multiSelect: false,
      },
      {
        id: "answer_2",
        header: "Question 2",
        question: "Run the tests?",
        options: [
          { label: "Yes", description: "All of them" },
          { label: "No", description: "No" },
        ],
        multiSelect: false,
      },
    ]);
    // fx refuses a form with any answer but its own choices.
    assert.equal(
      text,
      'message My answer to "Which branch?": staging | form {"action":"accept","content":{"answer_1":"Other","answer_2":"Yes"}}',
    );
  }),
);

it.live("closes a question fx withdrew because nobody answered in time", () =>
  Effect.gen(function* () {
    const { events, text } = yield* runTurn({ prompt: "give up" });
    const asked = events.find((event) => event.type === "user-input.requested");
    const closed = events.find((event) => event.type === "user-input.resolved");
    if (asked !== undefined) assert.equal(closed?.requestId, asked.requestId);
    assert.equal(text, 'form {"error":-32800}');
  }),
);

it.live("counts what fx used when it dies with a message still unanswered", () =>
  Effect.gen(function* () {
    const { events, counted } = yield* runTurn({ prompt: "die", steer: "use tabs" });
    assert.deepInclude(events.at(-1)?.payload, { state: "failed" });
    assert.deepInclude(counted.totals, { uncachedInputTokens: 10, outputTokens: 1 });
  }),
);

it.live("sends fx nothing more once Stop is pressed", () =>
  Effect.gen(function* () {
    const { events, text } = yield* runTurn({ prompt: "stop", steer: "use tabs", stop: true });
    assert.equal(text, "Working.");
    assert.deepInclude(events.at(-1)?.payload, { state: "cancelled" });
  }),
);

it.live("says so when a typed answer can't reach fx", () =>
  Effect.gen(function* () {
    const { events, text } = yield* runTurn({
      prompt: "ask",
      answers: { answer_1: "staging", answer_2: "Yes" },
      steering: false,
    });
    const warning = events.find((event) => event.type === "runtime.warning");
    assert.equal(
      warning?.type === "runtime.warning" ? warning.payload.message : undefined,
      "fx did not get your answers. Send them as a message.",
    );
    assert.equal(text, 'form {"action":"cancel"}');
  }),
);
