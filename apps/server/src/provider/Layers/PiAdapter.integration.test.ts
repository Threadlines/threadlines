/**
 * PiAdapter against a real Pi and the test model server. Runs when a Pi
 * `cli.js` is available (THREADLINES_PI_CLI, or the server's pinned dev
 * dependency).
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
  type RuntimeMode,
  ThreadId,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { suggestionPageFixture } from "../promptSuggestionPages.test-helper.ts";
import { ServerConfig } from "../../config.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { parsePiResumeCursor } from "../pi/PiCursor.ts";
import {
  makeTestPiHome,
  resolveTestPiCli,
  startTestModelServer,
  testPiEnvironment,
} from "../pi/testing/PiTestServers.ts";
import { makePiAdapter } from "./PiAdapter.ts";

const piCli = resolveTestPiCli();
const INSTANCE_ID = ProviderInstanceId.make("pi");

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "pi-adapter-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

/**
 * A project folder, named as the adapter names it. The adapter resolves a
 * session's folder with the native realpath, which on Windows also expands
 * short names in the temp path (`PROGRA~1` is `Program Files`).
 */
const folder = () => realpathSync.native(mkdtempSync(join(tmpdir(), "threadlines-pi-project-")));

/** `withoutEnv`: variables the test Pi must not see, such as a provider's key. */
const setupWith = (withoutEnv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const model = yield* Effect.acquireRelease(
      Effect.promise(() => startTestModelServer()),
      (server) => Effect.promise(() => server.close()),
    );
    const home = makeTestPiHome(model.url);
    const environment = testPiEnvironment(home.agentDir);
    for (const name of withoutEnv) delete environment[name];
    const adapter = yield* makePiAdapter({
      promptSuggestions: Effect.succeed(true),
      instanceId: INSTANCE_ID,
      settings: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
      launch: Effect.succeed({ command: process.execPath, prefixArgs: [piCli!] }),
      instanceEnvironment: undefined,
      baseEnvironment: environment,
      extensionDir: mkdtempSync(join(tmpdir(), "threadlines-pi-ext-")),
      models: () => [],
    });
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const seen: Array<ProviderRuntimeEvent> = [];
    const nextEvent = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (predicate(event)) return event;
        }
      }).pipe(Effect.timeout(Duration.seconds(30)));
    const turnEnd = (threadId: ThreadId) =>
      nextEvent((event) => event.type === "turn.completed" && event.threadId === threadId);
    const start = (
      threadId: ThreadId,
      input: {
        readonly runtimeMode?: RuntimeMode;
        readonly cwd?: string;
        readonly resumeCursor?: unknown;
        readonly forkFrom?: { readonly providerThreadId: string; readonly lastTurnId?: string };
        readonly projectInstructions?: string;
      } = {},
    ) =>
      adapter.startSession({
        threadId,
        cwd: input.cwd ?? folder(),
        runtimeMode: input.runtimeMode ?? "full-access",
        ...(input.resumeCursor !== undefined ? { resumeCursor: input.resumeCursor } : {}),
        ...(input.forkFrom ? { forkFrom: input.forkFrom } : {}),
        ...(input.projectInstructions !== undefined
          ? { projectInstructions: input.projectInstructions }
          : {}),
      });
    const send = (threadId: ThreadId, text: string, interactionMode?: "plan") =>
      adapter.sendTurn({
        threadId,
        messageId: MessageId.make(`m-${text.slice(0, 20)}`),
        input: text,
        ...(interactionMode ? { interactionMode } : {}),
      });
    /** The user messages the model saw on its last request. */
    const lastUserMessages = () =>
      ((model.requests.at(-1)?.messages ?? []) as Array<{ role: string; content: unknown }>)
        .filter((message) => message.role === "user")
        .map((message) => JSON.stringify(message.content));
    return { adapter, model, home, nextEvent, turnEnd, start, send, seen, lastUserMessages };
  });
const setup = setupWith([]);

const run = <A, E, R extends Layer.Success<typeof testLayer> | Scope.Scope>(
  body: Effect.Effect<A, E, R>,
) => Effect.scoped(body).pipe(Effect.provide(testLayer));

describe.skipIf(!piCli)("PiAdapter with a real Pi", () => {
  it.live(
    "suggests a next message only after an eligible idle Pi turn",
    () =>
      run(
        Effect.gen(function* () {
          const fixture = yield* suggestionPageFixture;
          const { adapter, turnEnd, nextEvent, model } = yield* setup.pipe(
            Effect.provide(fixture.layer),
          );
          const pagesReady = yield* Deferred.make<boolean>();
          const threadId = ThreadId.make("pi-suggestion");
          yield* adapter.startSession({
            threadId,
            cwd: folder(),
            runtimeMode: "full-access",
            contextSeed: {
              version: 1,
              fromProvider: ProviderDriverKind.make("codex"),
              entries: [
                { kind: "tool", text: "preview_page: unpublished draft" },
                { kind: "tool", text: "show_page: failed attempt" },
              ],
            },
          });
          const turn = yield* adapter.sendTurn({
            threadId,
            input: "fix this\nREPLY pnpm test",
            suggestNextMessage: true,
            suggestionReady: Deferred.await(pagesReady),
          });
          yield* fixture.publish(threadId, turn.turnId, "## Before\n\n## After", {
            kind: "markdown",
          });
          yield* Deferred.succeed(pagesReady, true);
          yield* turnEnd(threadId);
          const event = yield* nextEvent((e) => e.type === "turn.prompt-suggestion.updated");
          expect(event).toMatchObject({
            turnId: turn.turnId,
            payload: { suggestion: "pnpm test" },
          });
          expect(model.requests).toHaveLength(2);
          const prediction = JSON.stringify(model.requests[1]?.messages);
          expect(prediction).toContain("Usage popover hierarchy | Before | After");
          expect(prediction).not.toMatch(/unpublished draft|failed attempt/);
          yield* adapter.sendTurn({
            threadId,
            input: "next",
            suggestNextMessage: true,
            suggestionReady: Effect.succeed(false),
          });
          yield* turnEnd(threadId);
          const last = yield* adapter.sendTurn({
            threadId,
            input: "last",
            suggestNextMessage: true,
          });
          yield* turnEnd(threadId);
          yield* nextEvent(
            (e) => e.type === "turn.prompt-suggestion.updated" && e.turnId === last.turnId,
          );
          expect(model.requests).toHaveLength(5);
          expect(JSON.stringify(model.requests[4]?.messages)).toMatch(
            /Usage popover hierarchy.*user: next.*user: last/,
          );
          expect(JSON.stringify(model.requests[3]?.messages)).not.toContain(
            "Usage popover hierarchy",
          );
        }),
      ),
    45_000,
  );

  it.live(
    "streams a turn, asks before a command, and remembers where the session lives",
    () =>
      run(
        Effect.gen(function* () {
          const { adapter, nextEvent, turnEnd, start, send } = yield* setup;
          const threadId = ThreadId.make("pi-a");
          const session = yield* start(threadId, { runtimeMode: "approval-required" });
          expect(parsePiResumeCursor(session.resumeCursor)?.sessionFile).toMatch(/\.jsonl$/u);

          yield* send(threadId, "hello there");
          const delta = yield* nextEvent((event) => event.type === "content.delta");
          expect(delta.type === "content.delta" && delta.payload.delta).toContain("echo");
          const done = yield* turnEnd(threadId);
          expect(done.type === "turn.completed" && done.payload.state).toBe("completed");

          yield* send(threadId, 'TOOL bash {"command":"echo approved"}');
          const opened = yield* nextEvent((event) => event.type === "request.opened");
          expect(opened.type === "request.opened" && opened.payload.requestType).toBe(
            "command_execution_approval",
          );
          // Events and logs are files the agent can read: the nonce stays out.
          expect(JSON.stringify(opened.raw)).toContain("[nonce]");
          if (opened.type !== "request.opened") return;
          yield* adapter.respondToRequest(threadId, opened.requestId as never, "accept");
          const command = yield* nextEvent(
            (event) =>
              event.type === "item.completed" && event.payload.itemType === "command_execution",
          );
          expect(command.type === "item.completed" && command.payload.status).toBe("completed");
          expect(
            JSON.stringify(command.type === "item.completed" ? command.payload.data : {}),
          ).toContain('"exitCode":0');
          yield* turnEnd(threadId);
        }),
      ),
    90_000,
  );

  it.live(
    "shows a tool's row while the model still writes the call",
    () =>
      run(
        Effect.gen(function* () {
          const { adapter, nextEvent, turnEnd, start, send, seen } = yield* setup;
          const threadId = ThreadId.make("pi-early-tool");
          yield* start(threadId);
          const command = (event: ProviderRuntimeEvent) =>
            (event.type === "item.started" ||
              event.type === "item.updated" ||
              event.type === "item.completed") &&
            event.payload.itemType === "command_execution"
              ? [[event.type, event.payload.status, event.payload.detail, event.itemId]]
              : [];

          yield* send(threadId, 'SLOWTOOL 700 bash {"command":"echo late"}');
          const opened = yield* nextEvent((event) => command(event).length > 0);
          // What the model said first is a finished row above it, said once.
          expect(
            seen.some(
              (event) =>
                event.type === "item.completed" && event.payload.itemType === "assistant_message",
            ),
          ).toBe(true);
          yield* turnEnd(threadId);
          const id = opened.itemId;
          expect(seen.flatMap(command)).toEqual([
            ["item.started", "inProgress", undefined, id],
            ["item.updated", "inProgress", "echo late", id],
            ["item.completed", "completed", "echo late", id],
          ]);
          const text = seen.flatMap((event) =>
            event.type === "content.delta" && event.payload.streamKind === "assistant_text"
              ? [event.payload.delta]
              : [],
          );
          expect(text.join("").match(/On it\./gu)).toHaveLength(1);

          // A model that reuses a call's id in its next message still gets a row for each.
          seen.length = 0;
          yield* send(threadId, 'TWICE bash {"command":"echo again"}');
          yield* turnEnd(threadId);
          const finished = seen.flatMap(command).filter(([type]) => type === "item.completed");
          expect(finished.map(([, status]) => status)).toEqual(["completed", "completed"]);
          expect(new Set(finished.map(([, , , itemId]) => itemId)).size).toBe(2);

          // Unwritten, two of these would say the same and share a row in the chat.
          seen.length = 0;
          yield* send(threadId, 'TOOL ls {"path":"."}');
          yield* turnEnd(threadId);
          const listed = seen.find(
            (event) =>
              event.type === "item.started" && event.payload.itemType === "dynamic_tool_call",
          );
          expect(listed?.type === "item.started" && listed.payload.detail).toBeUndefined();

          // Stopped before the call was written: it never ran, so it doesn't read as done.
          seen.length = 0;
          const cut = yield* send(threadId, 'SLOWTOOL 20000 bash {"command":"echo never"}');
          yield* nextEvent((event) => command(event).length > 0);
          yield* adapter.interruptTurn(threadId, cut.turnId);
          yield* turnEnd(threadId);
          expect(seen.flatMap(command).map(([type, status]) => [type, status])).toEqual([
            ["item.started", "inProgress"],
            ["item.completed", "failed"],
          ]);
        }),
      ),
    60_000,
  );

  it.live(
    "plan mode declines writing and proposes the plan; steering joins the turn; Stop interrupts",
    () =>
      run(
        Effect.gen(function* () {
          const { adapter, nextEvent, turnEnd, start, send, lastUserMessages, seen } = yield* setup;
          const threadId = ThreadId.make("pi-b");
          yield* start(threadId);

          yield* send(threadId, 'TOOL write {"path":"x.txt","content":"no"}', "plan");
          const write = yield* nextEvent(
            (event) => event.type === "item.completed" && event.payload.itemType === "file_change",
          );
          expect(write.type === "item.completed" && write.payload.status).toBe("declined");
          yield* nextEvent((event) => event.type === "turn.proposed.completed");
          yield* turnEnd(threadId);

          const slow = yield* send(threadId, "SLOW 1500 one two three four five six");
          yield* nextEvent((event) => event.type === "content.delta");
          yield* adapter.steerTurn!({ threadId, expectedTurnId: slow.turnId, input: "steered in" });
          const steered = yield* turnEnd(threadId);
          expect(steered.turnId).toBe(slow.turnId);
          expect(lastUserMessages().some((text) => text.includes("steered in"))).toBe(true);

          const long = yield* send(threadId, "SLOW 20000 this will be stopped");
          yield* nextEvent((event) => event.type === "content.delta");
          const stopped = Date.now();
          yield* adapter.interruptTurn(threadId, long.turnId);
          const end = yield* turnEnd(threadId);
          expect(end.type === "turn.completed" && end.payload.state).toBe("interrupted");
          // Pi stops on its own: no restart, well inside the first Stop step.
          expect(Date.now() - stopped).toBeLessThan(3_000);
          expect(
            seen.some(
              (event) =>
                event.type === "runtime.warning" &&
                JSON.stringify(event.payload).includes("did not stop in time"),
            ),
          ).toBe(false);
        }),
      ),
    90_000,
  );

  it.live(
    "reports what a compaction cost, not the size it left behind",
    () =>
      run(
        Effect.gen(function* () {
          const { adapter, model, home, nextEvent, turnEnd, start, send } = yield* setup;
          writeFileSync(
            join(home.agentDir, "settings.json"),
            JSON.stringify({
              defaultProvider: "test",
              defaultModel: "test-model",
              compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 },
            }),
          );
          const threadId = ThreadId.make("pi-compact-cost");
          yield* start(threadId);
          for (const text of ["first question", "second question"]) {
            yield* send(threadId, text);
            yield* turnEnd(threadId);
          }
          const requestsBefore = model.requests.length;
          yield* adapter.compactContext!(threadId).pipe(Effect.forkScoped);
          const done = yield* nextEvent((event) => event.type === "item.completed");
          expect(done.payload).toMatchObject({
            itemType: "context_compaction",
            status: "completed",
          });
          const reading = yield* nextEvent((event) => event.type === "thread.token-usage.updated");
          const left = (done.payload as { data: { postTokens: number } }).data.postTokens;
          // The test model server bills every request 110 tokens.
          const spent = (model.requests.length - requestsBefore) * 110;
          expect(spent).toBeGreaterThan(0);
          expect(reading.payload).toMatchObject({
            usage: { usedTokens: left, lastUsedTokens: spent },
          });
          expect(left).not.toBe(spent);
        }),
      ),
    60_000,
  );

  it.live(
    "ends Threadlines' instructions to Pi with the project's brief",
    () =>
      run(
        Effect.gen(function* () {
          const { model, turnEnd, start, send } = yield* setup;
          const threadId = ThreadId.make("pi-brief");
          const brief = "Use pnpm here. Never touch the generated folder.";
          yield* start(threadId, { projectInstructions: brief });
          yield* send(threadId, "hello there");
          yield* turnEnd(threadId);
          const messages = (model.requests.at(-1)?.messages ?? []) as Array<{
            role: string;
            content: unknown;
          }>;
          const system = messages
            .filter((message) => message.role === "system" || message.role === "developer")
            .map((message) =>
              typeof message.content === "string"
                ? message.content
                : JSON.stringify(message.content),
            )
            .join("\n");
          // The last of Threadlines' instructions, then the brief.
          expect(system).toContain(`${FILE_LINK_INSTRUCTIONS}\n\n${brief}`);
        }),
      ),
    60_000,
  );

  it.live(
    "says a provider refusing Pi's key as a sign-in failure, not a turn to retry",
    () =>
      run(
        Effect.gen(function* () {
          const { nextEvent, turnEnd, start, send } = yield* setup;
          const threadId = ThreadId.make("pi-e");
          yield* start(threadId);
          yield* send(
            threadId,
            'STATUS 401 {"error":{"message":"Invalid API key","type":"invalid_request_error"}}',
          );
          const done = yield* turnEnd(threadId);
          expect(done.type === "turn.completed" && done.payload).toMatchObject({
            state: "failed",
            failureCategory: "auth",
            errorMessage:
              "test rejected Pi's key or sign-in: Invalid API key. Sign in again from Settings → Pi → Sign in, then retry.",
          });
          // After the turn's end, outside it: the chat reads it for Sign in.
          const error = yield* nextEvent((event) => event.type === "runtime.error");
          expect(error.turnId).toBeUndefined();
          expect(error.type === "runtime.error" && error.payload).toMatchObject({
            class: "authentication_error",
            failureCategory: "auth",
          });
        }),
      ),
    60_000,
  );

  it.live(
    "says plainly that a model's key is gone when Pi refuses to switch to it",
    () =>
      run(
        Effect.gen(function* () {
          const { adapter, home, start } = yield* setupWith(["ZAI_API_KEY"]);
          const auth = join(home.agentDir, "auth.json");
          writeFileSync(auth, JSON.stringify({ zai: { type: "api_key", key: "not-a-real-key" } }));
          const threadId = ThreadId.make("pi-f");
          yield* start(threadId);
          // Signed out of Z.AI while this chat's Pi runs: Pi refuses its model when it's chosen.
          rmSync(auth);
          const refused = yield* adapter
            .sendTurn({
              threadId,
              messageId: MessageId.make("m-no-key"),
              input: "hello",
              modelSelection: { instanceId: INSTANCE_ID, model: "zai/glm-5.4" },
            })
            .pipe(Effect.flip);
          expect(refused).toMatchObject({
            detail:
              "Pi has no key or sign-in for Z.AI, which this chat's model needs. Sign in to Z.AI from Settings → Pi → Sign in, or pick another model.",
          });
        }),
      ),
    60_000,
  );

  it.live(
    "reverts Pi's memory, resumes after a restart, follows a checkout move, and forks for another thread",
    () =>
      run(
        Effect.gen(function* () {
          const { adapter, turnEnd, start, send, lastUserMessages } = yield* setup;
          const threadId = ThreadId.make("pi-c");
          const cwd = folder();
          yield* start(threadId, { cwd });
          const first = yield* send(threadId, "first message");
          yield* turnEnd(threadId);
          yield* send(threadId, "second message");
          yield* turnEnd(threadId);

          const rolled = yield* adapter.rollbackThread(threadId, 1);
          expect(rolled.conversationRolledBack).toBe(true);
          yield* send(threadId, "after revert");
          yield* turnEnd(threadId);
          expect(lastUserMessages().some((text) => text.includes("second message"))).toBe(false);
          expect(lastUserMessages().some((text) => text.includes("first message"))).toBe(true);

          // Restart on the same cursor: Pi still remembers.
          const cursor = (yield* adapter.listSessions()).find(
            (s) => s.threadId === threadId,
          )?.resumeCursor;
          yield* adapter.stopSession(threadId);
          yield* start(threadId, { cwd, resumeCursor: cursor });
          yield* send(threadId, "after restart");
          yield* turnEnd(threadId);
          expect(lastUserMessages().some((text) => text.includes("after revert"))).toBe(true);

          // The thread moved to another checkout: it continues in a copy there.
          const moved = folder();
          const movedCursor = (yield* adapter.listSessions()).find(
            (s) => s.threadId === threadId,
          )?.resumeCursor;
          yield* adapter.stopSession(threadId);
          const movedSession = yield* start(threadId, { cwd: moved, resumeCursor: movedCursor });
          expect(parsePiResumeCursor(movedSession.resumeCursor)?.cwd).toBe(moved);
          yield* send(threadId, 'TOOL bash {"command":"pwd"}');
          yield* turnEnd(threadId);
          expect(lastUserMessages().some((text) => text.includes("after restart"))).toBe(true);

          // Another thread forks through the first turn only.
          const source = parsePiResumeCursor(movedSession.resumeCursor)!.sessionFile;
          const forkThread = ThreadId.make("pi-d");
          yield* start(forkThread, {
            forkFrom: { providerThreadId: source, lastTurnId: first.turnId },
          });
          yield* send(forkThread, "in the fork");
          yield* turnEnd(forkThread);
          const seenByFork = lastUserMessages();
          expect(seenByFork.some((text) => text.includes("first message"))).toBe(true);
          expect(seenByFork.some((text) => text.includes("after revert"))).toBe(false);
          // The fork holds two turns: the one it copied and its own.
          const forkReverted = yield* adapter.rollbackThread(forkThread, 2);
          expect(forkReverted.conversationRolledBack).toBe(true);
          yield* send(forkThread, "fork again");
          yield* turnEnd(forkThread);
          expect(lastUserMessages().some((text) => text.includes("first message"))).toBe(false);

          // Back on the moved thread, which restarted twice: revert counts back
          // through the turns from before the restarts too, and past the turn
          // reverted earlier, which is gone.
          const reverted = yield* adapter.rollbackThread(threadId, 4);
          expect(reverted.conversationRolledBack).toBe(true);
          yield* send(threadId, "final message");
          yield* turnEnd(threadId);
          expect(lastUserMessages().some((text) => text.includes("first message"))).toBe(false);
          expect(lastUserMessages().some((text) => text.includes("final message"))).toBe(true);
        }),
      ),
    120_000,
  );
});
