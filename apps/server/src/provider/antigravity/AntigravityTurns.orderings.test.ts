// @effect-diagnostics nodeBuiltinImport:off
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";

import { it } from "@effect/vitest";
import {
  ApprovalRequestId,
  type ChatAttachment,
  ProviderDriverKind,
  type ProviderRuntimeEvent,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { describe, expect } from "vite-plus/test";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import type { AcpTurnMachineSeam } from "../acp/AcpAdapter.ts";
import type { AcpToolCallState } from "../acp/AcpRuntimeModel.ts";
import {
  ANTIGRAVITY_STEER_NOTE,
  antigravityFailure,
  antigravityTurnBehavior,
  antigravityTurnUsageTotals,
  antigravityWorkAfterPrompt,
} from "./AntigravityTurns.ts";
import { normalizeAntigravityToolCall } from "./AntigravityToolCalls.ts";
import {
  completedTurns,
  promptTexts,
  replyTo,
  startAgy,
  TEST_OUTCOME_WATCH_MS,
  testServices,
} from "./AntigravityTurns.test-harness.ts";

describe("Antigravity commands and edits", () => {
  it.live(
    "puts the session's own commands on the status, less Threadlines' own, and clears them",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("simple");
        yield* agy.waitFor(() => agy.commandReports.length > 0);
        expect(agy.commandReports).toEqual([["goal", "compact"]]);
        yield* agy.adapter.stopSession(agy.threadId);
        expect(agy.commandReports.at(-1)).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("reports a list that keeps changing at most once per interval, the newest last", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("flapping");
      yield* agy.waitFor(() => agy.commandReports.length > 0);
      yield* Effect.sleep("1 second");
      // The first list went at once; the nine changes after it wait.
      expect(agy.commandReports).toHaveLength(1);
      yield* agy.waitFor(() => agy.commandReports.length > 1, 700);
      yield* Effect.sleep("500 millis");
      expect(agy.commandReports).toEqual([["goal", "compact"], ["goal"]]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("runs only the person's typed command the session lists, as typed, in plan mode", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("simple");
      yield* agy.waitFor(() => agy.commandReports.length > 0);
      const send = (input: string, typed?: { text: string; context?: string }) =>
        Effect.gen(function* () {
          const before = completedTurns(agy.events).length;
          const turn = yield* agy.adapter.sendTurn({
            threadId: agy.threadId,
            input,
            interactionMode: "plan",
            attachments: [],
            ...(typed ? { typed } : {}),
          });
          yield* agy.waitFor((events) => completedTurns(events).length === before + 1);
          return turn;
        });
      // Advertised, and a skill the status lists: commands.
      yield* send("/compact", { text: "/compact" });
      yield* send("/review the diff", { text: "/review the diff" });
      // Not listed, a path and plain text: ordinary text.
      yield* send("/etc is missing", { text: "/etc is missing" });
      yield* send("/tmp/out.log is empty", { text: "/tmp/out.log is empty" });
      yield* send("/compact");
      // Spaces in front change nothing: the trimmed text decides.
      yield* send("  /compact", { text: "  /compact" });
      // The server's context in front: the command goes alone, its context deferred.
      const deferred = yield* send("Earlier turns\n\n---\n\n/compact", {
        text: "/compact",
        context: "Earlier turns",
      });
      expect(deferred.contextDeferred).toBe(true);
      expect(promptTexts(yield* agy.frames())).toEqual([
        "/compact",
        "/review the diff",
        "/plan /etc is missing",
        "/plan /tmp/out.log is empty",
        "/plan /compact",
        "/compact",
        "/compact",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("asks for an answer first only after words the user typed mid-turn", () =>
    Effect.gen(function* () {
      const steer = (input: string, typed?: { text: string; context?: string }) =>
        Effect.gen(function* () {
          const agy = yield* startAgy("steer");
          const { turnId } = yield* agy.adapter.sendTurn({
            threadId: agy.threadId,
            input: "go",
            typed: { text: "go" },
            attachments: [],
          });
          yield* agy.waitFor((events) => replyTo(events, turnId).includes("Working on it."));
          yield* agy.adapter.steerTurn!({
            threadId: agy.threadId,
            expectedTurnId: turnId,
            input,
            ...(typed ? { typed } : {}),
          });
          yield* agy.waitFor((events) => completedTurns(events).length === 1);
          return promptTexts(yield* agy.frames());
        });
      // The message that starts the turn goes without it.
      expect(yield* steer("how's it going?", { text: "how's it going?" })).toEqual([
        "go",
        `how's it going?\n\n${ANTIGRAVITY_STEER_NOTE}`,
      ]);
      // An agent's reply or a report Threadlines wrote.
      expect(yield* steer("The review is done.")).toEqual(["go", "The review is done."]);
      // A command takes everything after its name as its own words.
      expect(yield* steer("/review the diff", { text: "/review the diff" })).toEqual([
        "go",
        "/review the diff",
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "withholds contextAttachments on a deferred slash command and sends them on the next regular turn",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const earlierImage: ChatAttachment = {
          type: "image",
          id: "ctx-img-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const file = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: earlierImage,
        })!;
        yield* Effect.promise(async () => {
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, Uint8Array.from([0x89, 0x50, 0x4e, 0x47]));
        });

        const agy = yield* startAgy("simple");
        yield* agy.waitFor(() => agy.commandReports.length > 0);

        const deferred = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "Earlier turns\n\n---\n\n/compact",
          typed: { text: "/compact", context: "Earlier turns" },
          attachments: [],
          contextAttachments: [earlierImage],
        });
        expect(deferred.contextDeferred).toBe(true);
        yield* agy.waitFor((events) => completedTurns(events).length === 1);

        const normal = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "Earlier turns\n\n---\n\ncontinue",
          typed: { text: "continue", context: "Earlier turns" },
          attachments: [],
          contextAttachments: [earlierImage],
        });
        expect(normal.contextDeferred).toBeUndefined();
        yield* agy.waitFor((events) => completedTurns(events).length === 2);

        const prompts = (yield* agy.frames())
          .filter((frame) => frame.method === "session/prompt")
          .map(
            (frame) => (frame.params as { prompt: ReadonlyArray<Record<string, unknown>> }).prompt,
          );
        expect(prompts).toHaveLength(2);
        expect(prompts[0]!.some((block) => block.type === "image")).toBe(false);
        expect(prompts[1]!.some((block) => block.type === "image")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("ends the session on a revert, its running work and turn stopped first", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("hang");
      expect(agy.adapter.capabilities.conversationRollback).toBe("new-session");
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("I'll report"));
      yield* Effect.sleep("300 millis");

      const rolledBack = yield* agy.adapter.rollbackThread(agy.threadId, 1);
      expect(rolledBack.conversationRolledBack).toBe(true);
      expect(completedTurns(agy.events)).toEqual([
        expect.objectContaining({
          turnId,
          payload: { state: "cancelled", stopReason: "cancelled" },
        }),
      ]);
      const frames = yield* agy.frames();
      expect(frames.filter((frame) => frame.method === "session/cancel")).toHaveLength(1);
      expect(agy.events.some((event) => event.type === "session.exited")).toBe(true);
      expect(yield* agy.adapter.hasSession(agy.threadId)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );
});

/**
 * Holds the turn machine's driver at the first seam `matches` picks, until
 * released (`AcpAdapterOptions.turnMachineSeams`); `reached` waits for it to
 * get there. A seam can also just be watched (`seen`).
 */
const makeGate = (matches: (seam: AcpTurnMachineSeam) => boolean) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const seen: Array<AcpTurnMachineSeam> = [];
    let held = false;
    const seams = (seam: AcpTurnMachineSeam) =>
      Effect.suspend(() => {
        seen.push(seam);
        if (held || !matches(seam)) return Effect.void;
        held = true;
        return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)));
      });
    return {
      seams,
      seen,
      reached: Deferred.await(reached),
      release: Deferred.succeed(release, undefined),
    };
  });

const eventIndex = (events: ReadonlyArray<ProviderRuntimeEvent>, type: string) =>
  events.findIndex((event) => event.type === type);

describe("Antigravity turn driver, the orderings", () => {
  it.live("publishes a turn's end that a session stop lands on (finding 1)", () =>
    Effect.gen(function* () {
      const gate = yield* makeGate(
        (seam) => seam.point === "stepCommitted" && seam.commands.includes("endTurn"),
      );
      const agy = yield* startAgy("simple", undefined, "full-access", gate.seams);
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "hi",
        attachments: [],
      });
      // The step that ends the turn is committed; its commands haven't run.
      yield* gate.reached;
      const stopping = yield* agy.adapter.stopSession(agy.threadId).pipe(Effect.forkScoped);
      yield* Effect.sleep("200 millis");
      yield* gate.release;
      yield* Fiber.join(stopping);
      expect(completedTurns(agy.events).map((event) => event.turnId)).toEqual([turnId]);
      expect(agy.events.some((event) => event.type === "turn.aborted")).toBe(false);
      expect(eventIndex(agy.events, "turn.completed")).toBeLessThan(
        eventIndex(agy.events, "session.exited"),
      );
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("sends a steer only after the prompt it steers, whose setup ran first (finding 2)", () =>
    Effect.gen(function* () {
      const gate = yield* makeGate((seam) => seam.point === "promptSetup" && seam.prompt === 1);
      const agy = yield* startAgy("steer", undefined, "full-access", gate.seams);
      // Both calls return once their prompts are written, so both wait on the gate.
      const sending = yield* agy.adapter
        .sendTurn({ threadId: agy.threadId, input: "first message", attachments: [] })
        .pipe(Effect.forkScoped);
      yield* gate.reached;
      const started = agy.events.find((event) => event.type === "turn.started");
      const turnId = started!.turnId!;
      // The first prompt's setup hasn't returned; the steer queues behind it and waits to write.
      const steering = yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "the steer",
      }).pipe(Effect.forkScoped);
      yield* Effect.sleep("200 millis");
      expect(steering.pollUnsafe()).toBeUndefined();
      const prompts = (frames: ReadonlyArray<Record<string, unknown>>) =>
        frames.flatMap((frame) =>
          frame.method === "session/prompt" ? [JSON.stringify(frame.params)] : [],
        );
      expect(prompts(yield* agy.frames())).toEqual([]);
      yield* gate.release;
      expect((yield* Fiber.join(sending)).turnId).toBe(turnId);
      expect((yield* Fiber.join(steering)).turnId).toBe(turnId);
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      const sent = prompts(yield* agy.frames());
      expect(sent).toHaveLength(2);
      expect(sent[0]).toContain("first message");
      expect(sent[1]).toContain("the steer");
      expect(replyTo(agy.events, turnId)).toContain("Steered:");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("keeps a wake that follows the answer at once in the answered turn (finding 6)", () =>
    Effect.gen(function* () {
      // The answer is read and held back while the command's end and the
      // start of its wake sit behind it.
      const gate = yield* makeGate((seam) => seam.point === "answerRead" && seam.prompt === 1);
      const agy = yield* startAgy("background-quick", undefined, "full-access", gate.seams);
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* gate.reached;
      yield* Effect.sleep("150 millis");
      yield* gate.release;
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      yield* Effect.sleep("500 millis");
      expect(agy.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(completedTurns(agy.events).map((event) => event.turnId)).toEqual([turnId]);
      expect(replyTo(agy.events, turnId)).toContain("The build passed.");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("writes an answered prompt's usage when the session stops right after (finding 8)", () =>
    Effect.gen(function* () {
      // The reader is held on the reply's text; the answer queues behind it.
      const gate = yield* makeGate(
        (seam) => seam.point === "stepCommitted" && seam.event === "agentOutput",
      );
      const agy = yield* startAgy("simple", undefined, "full-access", gate.seams);
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "hi",
        attachments: [],
      });
      yield* gate.reached;
      yield* Effect.sleep("200 millis");
      const stopping = yield* agy.adapter.stopSession(agy.threadId).pipe(Effect.forkScoped);
      yield* Effect.sleep("100 millis");
      yield* gate.release;
      yield* Fiber.join(stopping);
      yield* Effect.sleep("100 millis");
      expect(agy.usage.map((entry) => [entry.turnId, entry.totals.uncachedInputTokens])).toEqual([
        [turnId, 10],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("drops an older reading of the records that lands after a newer one (finding 4)", () =>
    Effect.gen(function* () {
      // The first reading (both children at work) is held until the newer
      // one (both reported) is in.
      const gate = yield* makeGate(
        (seam) => seam.point === "childrenRead" && seam.generation === 1,
      );
      const agy = yield* startAgy("records-one-reply", undefined, "full-access", gate.seams);
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "research and review",
        attachments: [],
      });
      yield* gate.reached;
      yield* agy.waitFor(() =>
        gate.seen.some(
          (seam) =>
            seam.point === "stepCommitted" &&
            seam.event === "childrenAtWork" &&
            seam.commands.includes("armTimer"),
        ),
      );
      yield* gate.release;
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(replyTo(agy.events, turnId)).toContain("Both agents reported.");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("counts a quiet limit from the agent's last activity (finding 7)", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("quiet-activity", (descriptor) => ({
        ...descriptor,
        turnMachine: { ...descriptor.turnMachine!, silentLimit: Duration.millis(1_000) },
      }));
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("I'll report"));
      const answeredAt = Date.now();
      yield* agy.waitFor((events) => completedTurns(events).length === 1, 1_000);
      const elapsed = Date.now() - answeredAt;
      // Activity 100 ms in: the limit ends ~1.1 s in, not after a second full wait (~2 s).
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(1_600);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "keeps a stopped command until the agent ends it, recycling one that won't (finding 3)",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("stuck");
        const { turnId } = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "build it",
          attachments: [],
        });
        yield* agy.waitFor((events) => replyTo(events, turnId).includes("I'll report"));
        yield* Effect.sleep("200 millis");
        yield* agy.adapter.interruptTurn(agy.threadId);
        // The turn shows cancelled at once.
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(completedTurns(agy.events)[0]?.payload.state).toBe("cancelled");
        // A message sent now waits for the stop, which the agent never confirms.
        const waiting = yield* agy.adapter
          .sendTurn({ threadId: agy.threadId, input: "next", attachments: [] })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Effect.sleep("250 millis");
        expect(agy.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
        // The cancel deadline passes and the agent is restarted.
        yield* agy.waitFor(
          (events) =>
            events.some(
              (event) =>
                event.type === "runtime.warning" && event.payload.warningKind === "cancel-timeout",
            ),
          2_000,
        );
        expect(Exit.isFailure(yield* Fiber.join(waiting))).toBe(true);
        yield* agy.waitFor((events) => events.some((event) => event.type === "session.exited"));
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "reports a send whose mode setup failed undelivered, keeping its history for the next",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("mode-fails-once", undefined, "auto-accept-edits", undefined, {
          version: 1,
          fromProvider: ProviderDriverKind.make("claudeAgent"),
          entries: [{ kind: "message", role: "user", text: "the earlier conversation" }],
        });
        // The first prompt after a handoff: plan mode asks for the `default`
        // mode, and switching to it fails once.
        const first = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "plan it",
          interactionMode: "plan",
          attachments: [],
        });
        expect(first.undelivered).toBe(true);
        yield* agy.waitFor((events) => completedTurns(events).length === 1);
        expect(completedTurns(agy.events)[0]?.payload.state).toBe("failed");
        const prompts = () =>
          agy
            .frames()
            .pipe(
              Effect.map((frames) => frames.filter((frame) => frame.method === "session/prompt")),
            );
        expect(yield* prompts()).toHaveLength(0);

        const second = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "plan it again",
          interactionMode: "plan",
          attachments: [],
        });
        expect(second.undelivered).toBeUndefined();
        yield* agy.waitFor((events) => completedTurns(events).length === 2);
        const sent = yield* prompts();
        expect(sent).toHaveLength(1);
        // The history the first send took went with the one that went out.
        expect(JSON.stringify(sent[0])).toContain("the earlier conversation");
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live(
    "returns a send undelivered, never hanging, when the session stops before its prompt goes out",
    () =>
      Effect.gen(function* () {
        const gate = yield* makeGate((seam) => seam.point === "promptSetup" && seam.prompt === 1);
        const agy = yield* startAgy("simple", undefined, "full-access", gate.seams);
        // The send returns once its prompt is written: it waits on the gate.
        const sending = yield* agy.adapter
          .sendTurn({ threadId: agy.threadId, input: "hi", attachments: [] })
          .pipe(Effect.forkScoped);
        yield* gate.reached;
        yield* agy.adapter.stopSession(agy.threadId);
        expect((yield* Fiber.join(sending)).undelivered).toBe(true);
        const frames = yield* agy.frames();
        expect(frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  // On Windows, libuv's uv_fs_close intentionally no-ops fd <= 2, so the mock child cannot
  // break its inherited stdin pipe via closeSync(0); protocol-level undelivered behavior on
  // EPIPE is covered cross-platform by packages/effect-acp/src/protocol.test.ts.
  it.live.skipIf(process.platform === "win32")(
    "returns a send undelivered when the agent stopped reading its stdin",
    () =>
      Effect.gen(function* () {
        const agy = yield* startAgy("deaf", undefined, "full-access", undefined, {
          version: 1,
          fromProvider: ProviderDriverKind.make("claudeAgent"),
          entries: [{ kind: "message", role: "user", text: "the earlier conversation" }],
        });
        yield* Effect.sleep("300 millis");
        // The prompt can be queued, but never written: the send says so, and
        // doesn't wait on an answer that can't come.
        const sent = yield* agy.adapter.sendTurn({
          threadId: agy.threadId,
          input: "hello",
          attachments: [],
        });
        expect(sent.undelivered).toBe(true);
        const frames = yield* agy.frames();
        expect(frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("lets go of each prompt's record once its answer is in, a steered one's too", () =>
    Effect.gen(function* () {
      const gate = yield* makeGate(() => false);
      const agy = yield* startAgy("steer", undefined, "full-access", gate.seams);
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "go",
        attachments: [],
      });
      yield* agy.waitFor((events) => replyTo(events, turnId).includes("Working on it."));
      // The first prompt is answered after the steer that replaced it.
      yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "try again",
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      yield* Effect.sleep("200 millis");
      // The next message's first step finds no record left of either prompt.
      const before = gate.seen.length;
      yield* agy.adapter.sendTurn({ threadId: agy.threadId, input: "next", attachments: [] });
      const sendStep = gate.seen
        .slice(before)
        .find((seam) => seam.point === "stepCommitted" && seam.event === "send");
      expect(sendStep).toMatchObject({ promptsHeld: 0 });
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("sends a prompt whose log baseline can't be read in time, judged by its own answer", () =>
    Effect.gen(function* () {
      // The profile's file system stalls: noting where the log stands never returns.
      const agy = yield* startAgy("log-error", (descriptor) => ({
        ...descriptor,
        turnMachine: {
          ...descriptor.turnMachine!,
          outcomeWatchTimeout: Duration.millis(TEST_OUTCOME_WATCH_MS),
          outcome: { watch: () => Effect.never },
        },
      }));
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "hi",
        attachments: [],
      });
      yield* agy.waitFor((events) => completedTurns(events).length === 1, 800);
      // With no baseline the log's error can't be tied to the prompt: its own answer stands.
      expect(completedTurns(agy.events)[0]).toMatchObject({
        turnId,
        payload: { state: "completed" },
      });
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("lets a revert wait for a stop under way until the agent's process is gone", () =>
    Effect.gen(function* () {
      const gate = yield* makeGate((seam) => seam.point === "processTeardown");
      const agy = yield* startAgy("simple", undefined, "full-access", gate.seams);
      // The stand-in's session ids carry its process id.
      const sessionId = (agy.session.resumeCursor as { readonly sessionId: string }).sessionId;
      const pid = Number(sessionId.split("-")[1]);
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const stopping = yield* agy.adapter.stopSession(agy.threadId).pipe(Effect.forkScoped);
      yield* gate.reached;
      // The stop has begun: the session reads as gone, but its process isn't.
      expect(yield* agy.adapter.hasSession(agy.threadId)).toBe(false);
      expect(alive()).toBe(true);
      const waiting = yield* agy.adapter.whenStopped!(agy.threadId).pipe(Effect.forkScoped);
      yield* Effect.sleep("200 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* gate.release;
      yield* Fiber.join(waiting);
      expect(alive()).toBe(false);
      yield* Fiber.join(stopping);
      // With nothing running, it answers at once.
      yield* agy.adapter.whenStopped!(agy.threadId);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("holds a turn through an approval asked again while the user waits", () =>
    Effect.gen(function* () {
      const opened = (events: ReadonlyArray<ProviderRuntimeEvent>) =>
        events.flatMap((event) => (event.type === "request.opened" ? [event] : []));
      // Quiet limits far shorter than the wait: a request the machine lost
      // track of would end the turn under the open card.
      const agy = yield* startAgy(
        "wake-permission-reask",
        (descriptor) => ({
          ...descriptor,
          turnMachine: {
            ...descriptor.turnMachine!,
            silentLimit: Duration.millis(500),
            replyQuietLimit: Duration.millis(300),
          },
        }),
        "approval-required",
      );
      const { turnId } = yield* agy.adapter.sendTurn({
        threadId: agy.threadId,
        input: "build it",
        attachments: [],
      });
      yield* agy.waitFor((events) => opened(events).length === 2);
      // Past the reply's quiet limit (300 ms) and the settle after it (200 ms).
      yield* Effect.sleep("900 millis");
      expect(completedTurns(agy.events)).toHaveLength(0);
      const reasked = opened(agy.events)[1]!;
      yield* agy.adapter.respondToRequest(
        agy.threadId,
        ApprovalRequestId.make(String(reasked.requestId)),
        "accept",
      );
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      // One turn, ended once the reply after the answer was done.
      expect(completedTurns(agy.events).map((event) => event.turnId)).toEqual([turnId]);
      expect(replyTo(agy.events, turnId)).toContain("Done after asking.");
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("fails a steer when the session stops before the steer is written to the agent", () =>
    Effect.gen(function* () {
      const gate = yield* makeGate((seam) => seam.point === "promptSetup" && seam.prompt === 1);
      const agy = yield* startAgy("steer", undefined, "full-access", gate.seams);
      expect(agy.adapter.capabilities.activeTurnSteering).toBe("supported");
      const sending = yield* agy.adapter
        .sendTurn({ threadId: agy.threadId, input: "first message", attachments: [] })
        .pipe(Effect.forkScoped);
      yield* gate.reached;
      const started = agy.events.find((event) => event.type === "turn.started");
      const turnId = started!.turnId!;
      const steering = yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "never written",
      }).pipe(Effect.exit, Effect.forkScoped);
      yield* agy.waitFor(() =>
        gate.seen.some((seam) => seam.point === "stepCommitted" && seam.event === "steer"),
      );
      yield* agy.adapter.stopSession(agy.threadId);
      expect((yield* Fiber.join(sending)).undelivered).toBe(true);
      expect(Exit.isFailure(yield* Fiber.join(steering))).toBe(true);
      const prompts = (yield* agy.frames()).filter((frame) => frame.method === "session/prompt");
      expect(prompts).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );

  it.live("does not send a steer alone when its turn's opening prompt fails mode setup first", () =>
    Effect.gen(function* () {
      const agy = yield* startAgy("mode-fails-once", undefined, "auto-accept-edits", undefined, {
        version: 1,
        fromProvider: ProviderDriverKind.make("claudeAgent"),
        entries: [{ kind: "message", role: "user", text: "the earlier conversation" }],
      });
      const sending = yield* agy.adapter
        .sendTurn({
          threadId: agy.threadId,
          input: "plan it",
          interactionMode: "plan",
          attachments: [],
        })
        .pipe(Effect.forkScoped);
      yield* agy.waitFor((events) => events.some((event) => event.type === "turn.started"));
      const turnId = agy.events.find((event) => event.type === "turn.started")!.turnId!;
      const steering = yield* agy.adapter.steerTurn!({
        threadId: agy.threadId,
        expectedTurnId: turnId,
        input: "also check tests",
      }).pipe(Effect.exit, Effect.forkScoped);
      const first = yield* Fiber.join(sending);
      expect(first.undelivered).toBe(true);
      expect(Exit.isFailure(yield* Fiber.join(steering))).toBe(true);
      yield* agy.waitFor((events) => completedTurns(events).length === 1);
      expect(completedTurns(agy.events)[0]?.payload.state).toBe("failed");
      const prompts = (yield* agy.frames()).filter((frame) => frame.method === "session/prompt");
      expect(prompts).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(testServices)),
  );
});

describe("Antigravity turn reading", () => {
  const tool = (fields: Partial<AcpToolCallState>): AcpToolCallState => ({
    toolCallId: "call",
    data: {},
    ...fields,
  });

  it("holds nothing for a real call_mcp_tool call, as normalized before the turn sees it", () => {
    const update = {
      title: "MCP Tool list_issues",
      kind: "execute",
      rawInput: { ServerName: "github", ToolName: "list_issues", Arguments: { repo: "x/y" } },
    };
    const call = tool({
      toolCallId: "call_mcp",
      kind: "execute",
      title: update.title,
      data: update,
    });
    expect(antigravityWorkAfterPrompt(normalizeAntigravityToolCall(call, update))).toBeUndefined();
    // A later update that shows a command makes it one again: it holds the turn.
    const shown = { kind: "execute", rawInput: { CommandLine: "rm -rf build" } };
    const command = normalizeAntigravityToolCall(normalizeAntigravityToolCall(call, update), shown);
    expect(antigravityWorkAfterPrompt(command)).toEqual({
      kind: "command",
    });
  });

  it("tells the work that outlives a prompt from what ends with it", () => {
    expect(
      antigravityWorkAfterPrompt(
        tool({ kind: "execute", data: { rawInput: { CommandLine: "npm test" } } }),
      ),
    ).toEqual({ kind: "command" });
    // A daemon (a dev server) may never end.
    expect(
      antigravityWorkAfterPrompt(
        tool({
          kind: "execute",
          data: { rawInput: { CommandLine: "npm run dev", IsDaemon: true } },
        }),
      ),
    ).toBeUndefined();
    expect(antigravityWorkAfterPrompt(tool({ kind: "other", title: "Running schedule" }))).toEqual({
      kind: "timer",
    });
    expect(
      antigravityWorkAfterPrompt(
        tool({
          kind: "other",
          title: "Running invoke_subagent",
          data: { rawInput: { Role: "Artist", Prompt: "Paint" } },
        }),
      ),
    ).toEqual({ kind: "subagents", count: 1 });
    // agy 1.5 titles a launch it ran without asking "Run invoke_subagent".
    expect(
      antigravityWorkAfterPrompt(
        tool({
          kind: "other",
          title: "Run invoke_subagent",
          data: { rawInput: { Role: "Artist", Prompt: "Paint" } },
        }),
      ),
    ).toEqual({ kind: "subagents", count: 1 });
    // A batch launch counts each subagent.
    expect(
      antigravityWorkAfterPrompt(
        tool({
          kind: "other",
          title: "Running invoke_subagent",
          data: {
            rawInput: {
              Subagents: [
                { Role: "Artist", Prompt: "Paint" },
                { Role: "Critic", Prompt: "Judge" },
              ],
            },
          },
        }),
      ),
    ).toEqual({ kind: "subagents", count: 2 });
    // Native swarm `add` calls count each worker; non-add and MCP swarm calls do not.
    const swarmAdd = normalizeAntigravityToolCall(
      tool({
        kind: "other",
        title: "Run swarm",
        data: { rawInput: { action: "add", name: "shard", brief: "Audit", tasks: ["A", "B"] } },
      }),
      {
        kind: "other",
        title: "Run swarm",
        rawInput: { action: "add", name: "shard", brief: "Audit", tasks: ["A", "B"] },
      },
    );
    expect(antigravityWorkAfterPrompt(swarmAdd)).toEqual({ kind: "subagents", count: 2 });
    expect(
      antigravityWorkAfterPrompt(
        tool({
          kind: "other",
          title: "Run swarm",
          data: { rawInput: { action: "status" } },
        }),
      ),
    ).toBeUndefined();
    const mcpSwarm = normalizeAntigravityToolCall(
      tool({
        kind: "other",
        title: "Run swarm",
        data: { rawInput: { action: "add", name: "shard" } },
      }),
      {
        kind: "other",
        title: "Run swarm",
        rawInput: { action: "add", name: "shard" },
        _meta: { is_mcp_tool_call: true },
      },
    );
    expect(antigravityWorkAfterPrompt(mcpSwarm)).toBeUndefined();
    expect(antigravityWorkAfterPrompt(tool({ kind: "read", title: "Read file" }))).toBeUndefined();
  });

  it("reads Google's error renderings into retryable failures and a quota reset", () => {
    const nowMs = Date.UTC(2026, 10, 23, 12);
    expect(
      antigravityFailure({
        errorText: "UNAVAILABLE (code 503): The service is currently unavailable.",
        nowMs,
      }),
    ).toEqual({
      errorMessage: "Antigravity: The service is currently unavailable. (503 UNAVAILABLE)",
      failureCategory: "overloaded",
    });
    // A plain rate limit fails the turn without a usage-limit notice.
    expect(
      antigravityFailure({
        errorText:
          "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[reason:RATE_LIMIT_EXCEEDED]]",
        nowMs,
      }),
    ).toMatchObject({ failureCategory: "rate_limit" });
    // A quota with only a delay resets that long from now.
    expect(
      antigravityFailure({
        errorText: "Details: [map[metadata:map[quotaResetDelay:1h30m0s] reason:QUOTA_EXHAUSTED]]",
        nowMs,
      })?.usageLimit,
    ).toEqual({ resetsAt: "2026-11-23T13:30:00.000Z" });
    // `refusal` is the stop reason an exhausted quota gets, with no text.
    expect(
      antigravityFailure({ errorText: undefined, stopReason: "refusal", nowMs }),
    ).toMatchObject({ failureCategory: "rate_limit", usageLimit: {} });
    expect(antigravityFailure({ errorText: undefined, stopReason: "end_turn", nowMs })).toBe(
      undefined,
    );
    // A 404 before the model answered: a model the account can't use.
    expect(
      antigravityFailure({
        errorText:
          "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
        reachedModel: false,
        nowMs,
      })?.failureCategory,
    ).toBe("model_unavailable");
    // 1.5 JSON quota details + retryDelay + protobuf length byte prefix before status name.
    expect(
      antigravityFailure({
        errorText:
          'PRESOURCE_EXHAUSTED (code 429): Exhausted. {"details":[{"reason":"QUOTA_EXHAUSTED","metadata":{"quotaResetTimeStamp":"2026-11-23T11:00:00Z","retryDelay":"45.2s"}}]}',
        nowMs,
      }),
    ).toEqual({
      errorMessage: "You've reached your Antigravity quota for now.",
      failureCategory: "rate_limit",
      usageLimit: { resetsAt: "2026-11-23T12:00:45.200Z" },
    });
    // 1.5.28 NON_RETRYABLE_QUOTA_EXCEEDED surfaces as quota exhaustion (Go map, JSON, or bare token).
    expect(
      antigravityFailure({
        errorText:
          "Details: [map[metadata:map[quotaResetDelay:30m0s] reason:NON_RETRYABLE_QUOTA_EXCEEDED]]",
        nowMs,
      }),
    ).toEqual({
      errorMessage: "You've reached your Antigravity quota for now.",
      failureCategory: "rate_limit",
      usageLimit: { resetsAt: "2026-11-23T12:30:00.000Z" },
    });
    expect(
      antigravityFailure({
        errorText:
          'RESOURCE_EXHAUSTED (code 429): Quota exceeded. {"details":[{"reason":"NON_RETRYABLE_QUOTA_EXCEEDED"}]}',
        nowMs,
      }),
    ).toEqual({
      errorMessage: "You've reached your Antigravity quota for now.",
      failureCategory: "rate_limit",
      usageLimit: {},
    });
    // Prepaid balance still takes precedence over NON_RETRYABLE_QUOTA_EXCEEDED.
    expect(
      antigravityFailure({
        errorText:
          'RESOURCE_EXHAUSTED (code 429): Your organization\'s prepaid balance is insufficient. {"reason":"NON_RETRYABLE_QUOTA_EXCEEDED"}',
        nowMs,
      }),
    ).toEqual({
      errorMessage:
        "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
      failureCategory: "refusal",
    });
    expect(
      antigravityFailure({
        errorText: "PRESOURCE_EXHAUSTED (code 429): Too many requests.",
        nowMs,
      }),
    ).toEqual({
      errorMessage: "Antigravity: Too many requests. (429 RESOURCE_EXHAUSTED)",
      failureCategory: "rate_limit",
    });
    // VALIDATION_REQUIRED surfaces only allowlisted Google verification URLs.
    expect(
      antigravityFailure({
        errorText:
          'PERMISSION_DENIED: Verify your account. {"reason":"VALIDATION_REQUIRED","validation_url":"https://accounts.google.com/v3/signin/continue?plt=xyz"}',
        nowMs,
      }),
    ).toEqual({
      errorMessage:
        "Google needs you to verify this account before Antigravity can continue. Verify it at https://accounts.google.com/v3/signin/continue?plt=xyz, then try again.",
      failureCategory: "auth",
    });
    expect(
      antigravityFailure({
        errorText: "VALIDATION_REQUIRED https://evil.example/v3/signin/continue",
        nowMs,
      })?.errorMessage,
    ).not.toContain("evil.example");
    // Mid-turn 401 after the model already answered is retryable; initial 401 is auth.
    expect(
      antigravityFailure({
        errorText: "UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
        reachedModel: true,
        nowMs,
      })?.failureCategory,
    ).toBe("server_error");
    expect(
      antigravityFailure({
        errorText: "UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
        reachedModel: false,
        nowMs,
      })?.failureCategory,
    ).toBe("auth");
  });

  it.effect(
    "gives a quota with no reset time the one the plan meter knows for the turn's model",
    () =>
      Effect.gen(function* () {
        const profileDir = yield* Effect.promise(() =>
          mkdtemp(path.join(os.tmpdir(), "threadlines-agy-turn-")),
        );
        const asked: Array<string> = [];
        const behavior = antigravityTurnBehavior(profileDir, (model) =>
          Effect.sync(() => {
            asked.push(model);
            return { window: "weekly" as const, resetsAt: "2026-11-24T00:00:00.000Z" };
          }),
        );
        const { check } = yield* behavior.turnMachine!.outcome!.watch(
          "session-1",
          "claude-sonnet-agent",
        );
        const quota = {
          _tag: "AcpRequestError",
          errorMessage: "Details: [map[reason:QUOTA_EXHAUSTED]]",
        };
        expect(yield* check({ error: quota })).toMatchObject({
          failureCategory: "rate_limit",
          usageLimit: { window: "weekly", resetsAt: "2026-11-24T00:00:00.000Z" },
        });
        expect(asked).toEqual(["claude-sonnet-agent"]);

        // A reset time the agent gave wins, and the meter isn't asked.
        const timed = {
          _tag: "AcpRequestError",
          errorMessage:
            "Details: [map[metadata:map[quotaResetDelay:1h0m0s] reason:QUOTA_EXHAUSTED]]",
        };
        expect((yield* check({ error: timed }))?.usageLimit?.window).toBeUndefined();
        expect(asked).toHaveLength(1);

        // 1.5.28 NON_RETRYABLE_QUOTA_EXCEEDED is also recognized and filled from the plan meter.
        const nonRetryable = {
          _tag: "AcpRequestError",
          errorMessage: "RESOURCE_EXHAUSTED: NON_RETRYABLE_QUOTA_EXCEEDED",
        };
        expect(yield* check({ error: nonRetryable })).toMatchObject({
          failureCategory: "rate_limit",
          usageLimit: { window: "weekly", resetsAt: "2026-11-24T00:00:00.000Z" },
        });
        expect(asked).toHaveLength(2);

        // ACP -32004 overloaded keeps failureCategory="overloaded" even when carrying a recognized API error code.
        const overloadedWithApiStatus = {
          _tag: "AcpRequestError",
          code: -32004,
          errorMessage: "UNAVAILABLE (code 500): Service busy.",
        };
        expect(yield* check({ error: overloadedWithApiStatus })).toEqual({
          errorMessage: "Antigravity: Service busy. (500 UNAVAILABLE)",
          failureCategory: "overloaded",
        });
      }),
  );

  it("keeps a result that only wrote to the cache", () => {
    expect(
      antigravityTurnUsageTotals({
        inputTokens: 0,
        outputTokens: 0,
        cachedWriteTokens: 1_200,
        totalTokens: 1_200,
      }),
    ).toMatchObject({ cacheCreationTokens: 1_200 });
  });

  it("counts cached reads as input and thinking inside output", () => {
    expect(
      antigravityTurnUsageTotals({
        inputTokens: 1_000,
        cachedReadTokens: 4_000,
        outputTokens: 50,
        thoughtTokens: 80,
        totalTokens: 5_050,
      }),
    ).toEqual({
      uncachedInputTokens: 1_000,
      cachedInputTokens: 4_000,
      cacheCreationTokens: 0,
      outputTokens: 50,
      reasoningTokens: 50,
    });
  });
});
