// @effect-diagnostics nodeBuiltinImport:off
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { CursorSettings } from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import * as EffectAcpErrors from "effect-acp/errors";
import { expect } from "vite-plus/test";

import { closeLaunchGate, holdLaunchGate, makeLaunchGate } from "../managedRuntime/LaunchGate.ts";
import type { AcpProviderDescriptor } from "./AcpProviderDescriptor.ts";
import { makeWarmAcpPromptSuggestionSampler } from "./AcpWarmPromptSuggestionSampler.ts";
import { TEST_ACP_DESCRIPTOR } from "./TestAcpDescriptor.test-helper.ts";

const decodeCursorSettings = Schema.decodeSync(CursorSettings);

/**
 * Lightweight Node JSON-RPC mock ACP agent supporting multiple sessions per
 * process, `session/close`, `thought_level` options after model switches,
 * controlled crashes, tool calls, and hanging prompts.
 */
const MOCK_WARM_ACP_AGENT_SOURCE = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.env.WARM_ACP_LOG;
const mode = process.env.WARM_ACP_MODE || "normal";
const replyPrefix = process.env.WARM_ACP_REPLY_PREFIX || "Run tests";
let sessionSeq = 0;
let closedFirst = false;

function log(entry) {
  if (!logPath) return;
  appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n", "utf8");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function modelOptions(currentModel, currentThought) {
  const options = [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
    },
  ];
  if (currentModel === "gemini-4-hydrogen") {
    options.push({
      id: "thought_level",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: currentThought,
      options: [
        { value: "high", name: "High" },
        { value: "medium", name: "Medium" },
        { value: "low", name: "Low" },
      ],
    });
  }
  return options;
}

const sessionState = new Map();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  log({ method, params });

  if (method === "initialize") {
    const sessionCapabilities = mode === "no-close-capability" ? {} : { close: {} };
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "agy-mock", version: "1.5.26" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities,
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
      },
    });
    return;
  }

  if (method === "session/new") {
    sessionSeq += 1;
    if (mode === "crash-on-second-session-new" && sessionSeq === 2) {
      process.exit(42);
      return;
    }
    const sessionId = "warm-sess-" + process.pid + "-" + sessionSeq;
    sessionState.set(sessionId, { model: "gemini-4-neon", thought: "high" });
    const modes =
      mode === "auto-only-mode"
        ? {
            currentModeId: "auto",
            availableModes: [{ id: "auto", name: "Auto" }],
          }
        : {
            currentModeId: "auto",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "auto", name: "Auto" },
            ],
          };
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        modes,
        configOptions: modelOptions("gemini-4-neon", "high"),
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    if (mode === "reject-thought-level" && params.configId === "thought_level") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "thought_level locked" },
      });
      return;
    }
    const state = sessionState.get(params.sessionId) || { model: "gemini-4-neon", thought: "high" };
    if (params.configId === "model") state.model = String(params.value);
    if (params.configId === "thought_level") state.thought = String(params.value);
    sessionState.set(params.sessionId, state);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: modelOptions(state.model, state.thought),
      },
    });
    return;
  }

  if (method === "session/close") {
    sessionState.delete(params.sessionId);
    send({ jsonrpc: "2.0", id, result: {} });
    if (mode === "exit-after-first-close" && !closedFirst) {
      closedFirst = true;
      setTimeout(() => process.exit(0), 20);
    }
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params.sessionId;
    const state = sessionState.get(sessionId) || { model: "gemini-4-neon", thought: "high" };
    if (mode === "tool-call") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "Run command",
            kind: "execute",
            status: "pending",
          },
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      }, 20);
      return;
    }
    if (mode === "hang-prompt") {
      // Never replies; waits for close or cancel/kill.
      return;
    }
    if (mode === "refusal") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Quota reached" },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "refusal" } });
      return;
    }
    if (mode === "api-error-banner") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\n",
            },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: replyPrefix + " #" + sessionSeq + " (" + state.model + ":" + state.thought + ")",
          },
        },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (id !== undefined) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Method not found: " + method },
    });
  }
});
`;

interface LoggedFrame {
  readonly pid: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function readLoggedFrames(logPath: string): ReadonlyArray<LoggedFrame> {
  try {
    return readFileSync(logPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as LoggedFrame);
  } catch {
    return [];
  }
}

function makeTempFixture(prefix: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const scriptPath = path.join(dir, "warm-mock-agent.mjs");
  const logPath = path.join(dir, "frames.jsonl");
  writeFileSync(scriptPath, MOCK_WARM_ACP_AGENT_SOURCE, "utf8");
  return {
    dir,
    scriptPath,
    logPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeWarmDescriptor(options: {
  readonly scriptPath: string;
  readonly logPath: string;
  readonly mode?: string;
  readonly replyPrefix?: string;
  readonly gate?: ReturnType<typeof makeLaunchGate>;
  readonly onEphemeralSessionClosed?: (sessionId: string) => Effect.Effect<void>;
  readonly onSpawnLaunch?: (
    launch: { readonly disableAllMcpServers?: boolean } | undefined,
  ) => void;
  readonly getMode?: () => string;
}): AcpProviderDescriptor<CursorSettings> {
  const { authMethodId: _authMethodId, ...baseDescriptor } = TEST_ACP_DESCRIPTOR;
  return {
    ...baseDescriptor,
    isolateTextGeneration: true,
    agentModeFor: () => "default",
    spawn: (_settings, cwd, environment, launch) =>
      Effect.gen(function* () {
        options.onSpawnLaunch?.(launch);
        if (options.gate) {
          yield* holdLaunchGate(
            options.gate,
            () => new EffectAcpErrors.AcpSpawnError({ command: "mock-acp", cause: "gate closed" }),
          );
        }
        return {
          command: process.execPath,
          args: [options.scriptPath],
          cwd,
          env: {
            ...environment,
            WARM_ACP_LOG: options.logPath,
            WARM_ACP_MODE: options.getMode?.() ?? options.mode ?? "normal",
            ...(options.replyPrefix ? { WARM_ACP_REPLY_PREFIX: options.replyPrefix } : {}),
          },
          shell: false,
        };
      }),
    ...(options.onEphemeralSessionClosed
      ? { onEphemeralSessionClosed: options.onEphemeralSessionClosed }
      : {}),
  };
}

const waitUntil = (predicate: () => boolean, timeoutMs = 5_000): Effect.Effect<void> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) {
        return yield* Effect.die(new Error("Timed out waiting for condition"));
      }
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
    }
  });

it.layer(NodeServices.layer)("AcpWarmPromptSuggestionSampler", (it) => {
  it.effect(
    "reuses one initialized process across suggestions, lowers thought level, closes each session, and cleans up files",
    () =>
      Effect.gen(function* () {
        const fixture = makeTempFixture("threadlines-warm-suggestion-reuse-");
        yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
        const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const events: Array<string> = [];

        const sampler = yield* makeWarmAcpPromptSuggestionSampler({
          descriptor: makeWarmDescriptor({
            scriptPath: fixture.scriptPath,
            logPath: fixture.logPath,
            onEphemeralSessionClosed: (sessionId) =>
              Effect.sync(() => {
                events.push(`cleanup:${sessionId}`);
              }),
          }),
          settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
          environment: process.env,
          commandSpawner,
          fileSystem,
        });

        const first = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Predict next message 1",
          model: "gemini-4-hydrogen",
        });
        const second = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Predict next message 2",
          model: "gemini-4-hydrogen",
        });

        expect(first).toBe("Run tests #1 (gemini-4-hydrogen:low)");
        expect(second).toBe("Run tests #2 (gemini-4-hydrogen:low)");

        const frames = readLoggedFrames(fixture.logPath);
        const initFrames = frames.filter((frame) => frame.method === "initialize");
        const newSessionFrames = frames.filter((frame) => frame.method === "session/new");
        const closeFrames = frames.filter((frame) => frame.method === "session/close");

        // Exactly one process and one initialize across both turns.
        expect(initFrames).toHaveLength(1);
        expect(new Set(frames.map((frame) => frame.pid)).size).toBe(1);
        expect(newSessionFrames).toHaveLength(2);
        expect(closeFrames).toHaveLength(2);
        // Both sessions reused the same isolated empty temp directory.
        expect(newSessionFrames[0]?.params?.cwd).toBe(newSessionFrames[1]?.params?.cwd);
        expect(newSessionFrames[0]?.params?.cwd).not.toBe(process.cwd());
        // Ephemeral cleanup ran for both unique session IDs.
        expect(events).toHaveLength(2);
        expect(events[0]).not.toBe(events[1]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps the warm process alive when a requested model is unavailable without sending session/prompt",
    () =>
      Effect.gen(function* () {
        const fixture = makeTempFixture("threadlines-warm-suggestion-missing-model-");
        yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
        const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const cleaned: Array<string> = [];

        const sampler = yield* makeWarmAcpPromptSuggestionSampler({
          descriptor: makeWarmDescriptor({
            scriptPath: fixture.scriptPath,
            logPath: fixture.logPath,
            onEphemeralSessionClosed: (sessionId) =>
              Effect.sync(() => {
                cleaned.push(sessionId);
              }),
          }),
          settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
          environment: process.env,
          commandSpawner,
          fileSystem,
        });

        const skipped = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Should not prompt",
          model: "gemini-4-nonexistent",
        });
        const ok = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Should reuse warm process",
          model: "gemini-4-hydrogen",
        });

        expect(skipped).toBeUndefined();
        expect(ok).toBe("Run tests #2 (gemini-4-hydrogen:low)");

        const frames = readLoggedFrames(fixture.logPath);
        expect(frames.filter((frame) => frame.method === "initialize")).toHaveLength(1);
        expect(frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(1);
        expect(frames.filter((frame) => frame.method === "session/close")).toHaveLength(2);
        expect(cleaned).toHaveLength(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "recycles the warm process on tool_call, idle expiry, maxSessions, and version-key change",
    () =>
      Effect.gen(function* () {
        const fixture = makeTempFixture("threadlines-warm-suggestion-recycle-");
        yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
        const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;

        let agentMode = "tool-call";
        let versionKey = "v1";
        const sampler = yield* makeWarmAcpPromptSuggestionSampler({
          descriptor: makeWarmDescriptor({
            scriptPath: fixture.scriptPath,
            logPath: fixture.logPath,
            getMode: () => agentMode,
          }),
          settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
          environment: process.env,
          commandSpawner,
          fileSystem,
          getVersionKey: Effect.sync(() => versionKey),
          idleMs: 150,
          maxSessions: 2,
        });

        // 1. tool_call cancels prompt and recycles the process.
        const rejected = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Trigger tool call",
          model: "gemini-4-hydrogen",
        });
        expect(rejected).toBeUndefined();

        // 2. Next sample boots a fresh process (PID #2), then reuses it for session 2 (maxSessions=2).
        agentMode = "normal";
        const a = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Normal 1",
          model: "gemini-4-hydrogen",
        });
        const b = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Normal 2",
          model: "gemini-4-hydrogen",
        });
        expect(a).toBe("Run tests #1 (gemini-4-hydrogen:low)");
        expect(b).toBe("Run tests #2 (gemini-4-hydrogen:low)");

        // 3. Third normal sample hits maxSessions=2 recycle -> new process (PID #3).
        const c = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Normal 3",
          model: "gemini-4-hydrogen",
        });
        expect(c).toBe("Run tests #1 (gemini-4-hydrogen:low)");

        // 4. Changing versionKey recycles -> new process (PID #4).
        versionKey = "v2";
        const d = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "After update",
          model: "gemini-4-hydrogen",
        });
        expect(d).toBe("Run tests #1 (gemini-4-hydrogen:low)");

        // 5. Advancing past idleMs evicts PID #4 -> next sample spawns PID #5.
        yield* TestClock.adjust("200 millis");
        const e = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "After idle",
          model: "gemini-4-hydrogen",
        });
        expect(e).toBe("Run tests #1 (gemini-4-hydrogen:low)");

        const initPids = readLoggedFrames(fixture.logPath)
          .filter((frame) => frame.method === "initialize")
          .map((frame) => frame.pid);
        expect(initPids).toHaveLength(5);
        expect(new Set(initPids).size).toBe(5);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "releases LaunchGate on unexpected idle exit and retries once when a reused process dies on session/new",
    () =>
      Effect.gen(function* () {
        const fixture = makeTempFixture("threadlines-warm-suggestion-crash-");
        yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
        const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const gate = makeLaunchGate();

        // Part A: process exits unexpectedly while idle -> gate.holds drops to 0 automatically.
        let agentMode = "exit-after-first-close";
        const sampler = yield* makeWarmAcpPromptSuggestionSampler({
          descriptor: makeWarmDescriptor({
            scriptPath: fixture.scriptPath,
            logPath: fixture.logPath,
            gate,
            getMode: () => agentMode,
          }),
          settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
          environment: process.env,
          commandSpawner,
          fileSystem,
        });

        const first = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "First",
          model: "gemini-4-hydrogen",
        });
        expect(first).toBe("Run tests #1 (gemini-4-hydrogen:low)");
        yield* waitUntil(() => gate.holds === 0);
        expect(gate.holds).toBe(0);

        // Part B: warm process dies on second session/new -> sampler retries once on a fresh process.
        agentMode = "crash-on-second-session-new";
        const second = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Second",
          model: "gemini-4-hydrogen",
        });
        expect(second).toBe("Run tests #1 (gemini-4-hydrogen:low)");

        agentMode = "normal";
        const third = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Third (triggers crash on warm process #2, retries on #3)",
          model: "gemini-4-hydrogen",
        });
        expect(third).toBe("Run tests #1 (gemini-4-hydrogen:low)");

        const initFrames = readLoggedFrames(fixture.logPath).filter(
          (frame) => frame.method === "initialize",
        );
        expect(initFrames).toHaveLength(3);
      }).pipe(Effect.scoped),
  );

  for (const scenario of ["success", "timeout", "typing", "changed-during-boot"] as const) {
    it.effect("handles a stalled suggestion with " + scenario, () =>
      Effect.gen(function* () {
        const fixture = makeTempFixture("threadlines-suggestion-timeout-");
        yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
        let boots = 0;
        const sampler = yield* makeWarmAcpPromptSuggestionSampler({
          descriptor: makeWarmDescriptor({
            scriptPath: fixture.scriptPath,
            logPath: fixture.logPath,
            getMode: () => (++boots === 1 || scenario === "timeout" ? "hang-prompt" : "normal"),
          }),
          settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
          environment: process.env,
          commandSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          fileSystem: yield* FileSystem.FileSystem,
        });
        const prompts = () =>
          readLoggedFrames(fixture.logPath).filter((frame) => frame.method === "session/prompt");
        const span = yield* Effect.currentSpan;
        const result = yield* sampler
          .sample({
            cwd: process.cwd(),
            prompt: "Private transcript",
            model: "gemini-4-hydrogen",
            retryIf: Effect.sync(
              () => scenario !== "typing" && !(scenario === "changed-during-boot" && boots > 1),
            ),
          })
          .pipe(Effect.forkScoped);
        yield* waitUntil(() => prompts().length === 1);
        yield* TestClock.adjust("11999 millis");
        expect(boots).toBe(1);
        yield* TestClock.adjust("1 milli");
        if (scenario === "timeout") {
          yield* waitUntil(() => prompts().length === 2);
          yield* TestClock.adjust("12 seconds");
        }
        const text = yield* Fiber.join(result);
        if (scenario === "success") expect(text).toContain("Run tests");
        else expect(text).toBeUndefined();
        const retried = scenario === "success" || scenario === "timeout";
        expect(prompts()).toHaveLength(retried ? 2 : 1);
        if (retried) expect(prompts()[1]?.pid).not.toBe(prompts()[0]?.pid);
        expect(boots).toBe(scenario === "typing" ? 1 : 2);
        expect(span.attributes.get("suggestion.first")).toBe("timeout");
        expect(span.attributes.get("suggestion.retry")).toBe(
          scenario === "success"
            ? "answered"
            : scenario === "timeout"
              ? "timeout"
              : "retry-ineligible",
        );
      }).pipe(Effect.withSpan("test.retry"), Effect.scoped),
    );
  }

  it.effect("keeps a completed suggestion if cleanup crosses the timeout", () =>
    Effect.gen(function* () {
      const fixture = makeTempFixture("threadlines-suggestion-cleanup-");
      yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
      const cleaning = yield* Deferred.make<void>();
      const sampler = yield* makeWarmAcpPromptSuggestionSampler({
        descriptor: makeWarmDescriptor({
          scriptPath: fixture.scriptPath,
          logPath: fixture.logPath,
          onEphemeralSessionClosed: () =>
            Deferred.succeed(cleaning, undefined).pipe(Effect.andThen(Effect.sleep("13 seconds"))),
        }),
        settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
        commandSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        fileSystem: yield* FileSystem.FileSystem,
        environment: process.env,
      });
      let checks = 0;
      const sample = yield* sampler
        .sample({
          cwd: process.cwd(),
          prompt: "Suggest",
          model: "gemini-4-hydrogen",
          retryIf: Effect.sync(() => {
            checks++;
            return false;
          }),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(cleaning);
      yield* TestClock.adjust("14 seconds");
      expect(yield* Fiber.join(sample)).toContain("Run tests");
      expect(checks).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("drains LaunchGate immediately when close() runs while a prompt is in flight", () =>
    Effect.gen(function* () {
      const fixture = makeTempFixture("threadlines-warm-suggestion-close-inflight-");
      yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
      const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const gate = makeLaunchGate();
      const cleaned = yield* Deferred.make<string>();

      const sampler = yield* makeWarmAcpPromptSuggestionSampler({
        descriptor: makeWarmDescriptor({
          scriptPath: fixture.scriptPath,
          logPath: fixture.logPath,
          mode: "hang-prompt",
          gate,
          onEphemeralSessionClosed: (sessionId) =>
            Deferred.succeed(cleaned, sessionId).pipe(Effect.asVoid),
        }),
        settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
        environment: process.env,
        commandSpawner,
        fileSystem,
      });

      const inFlight = yield* sampler
        .sample({
          cwd: process.cwd(),
          prompt: "Hang forever",
          model: "gemini-4-hydrogen",
        })
        .pipe(Effect.forkScoped);

      yield* waitUntil(() =>
        readLoggedFrames(fixture.logPath).some((frame) => frame.method === "session/prompt"),
      );
      expect(gate.holds).toBe(1);

      // Simulates Antigravity sign-in/sign-out draining LaunchGate via stopSessions.
      const reopen = yield* closeLaunchGate(gate, {
        whenAlreadyClosed: () => "already closed",
        whenStillHeld: () => "still held",
        stop: sampler.close,
      });
      expect(gate.holds).toBe(0);
      yield* reopen;

      const result = yield* Fiber.join(inFlight);
      expect(result).toBeUndefined();
      const cleanedId = yield* Deferred.await(cleaned).pipe(Effect.timeout("5 seconds"));
      expect(cleanedId).toContain("warm-sess-");
    }).pipe(Effect.scoped),
  );

  it.effect("serializes concurrent sample calls onto the single warm process", () =>
    Effect.gen(function* () {
      const fixture = makeTempFixture("threadlines-warm-suggestion-concurrent-");
      yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
      const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;

      const samplerScope = yield* Scope.make("sequential");
      const sampler = yield* makeWarmAcpPromptSuggestionSampler({
        descriptor: makeWarmDescriptor({
          scriptPath: fixture.scriptPath,
          logPath: fixture.logPath,
        }),
        settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
        environment: process.env,
        commandSpawner,
        fileSystem,
      }).pipe(Effect.provideService(Scope.Scope, samplerScope));

      const [first, second] = yield* Effect.all(
        [
          sampler.sample({
            cwd: process.cwd(),
            prompt: "Concurrent 1",
            model: "gemini-4-hydrogen",
          }),
          sampler.sample({
            cwd: process.cwd(),
            prompt: "Concurrent 2",
            model: "gemini-4-hydrogen",
          }),
        ],
        { concurrency: "unbounded" },
      );

      expect([first, second].toSorted()).toEqual([
        "Run tests #1 (gemini-4-hydrogen:low)",
        "Run tests #2 (gemini-4-hydrogen:low)",
      ]);

      const frames = readLoggedFrames(fixture.logPath);
      expect(frames.filter((frame) => frame.method === "initialize")).toHaveLength(1);
      expect(frames.filter((frame) => frame.method === "session/new")).toHaveLength(2);

      // Closing the owning scope shuts down the warm process cleanly.
      yield* Scope.close(samplerScope, Exit.void);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "passes disableAllMcpServers, skips prompts on missing supervised mode or rejected low effort, recycles without session/close, and rechecks queued eligibility",
    () =>
      Effect.gen(function* () {
        const fixture = makeTempFixture("threadlines-warm-suggestion-guards-");
        yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
        const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;

        const seenDisableAllMcp: Array<boolean | undefined> = [];
        let agentMode = "auto-only-mode";
        const sampler = yield* makeWarmAcpPromptSuggestionSampler({
          descriptor: makeWarmDescriptor({
            scriptPath: fixture.scriptPath,
            logPath: fixture.logPath,
            getMode: () => agentMode,
            onSpawnLaunch: (launch) => {
              seenDisableAllMcp.push(launch?.disableAllMcpServers);
            },
          }),
          settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
          environment: process.env,
          commandSpawner,
          fileSystem,
        });

        // 1. Missing supervised mode ("default") skips prompting instead of running in "auto".
        const autoOnly = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Must not run in auto",
          model: "gemini-4-hydrogen",
        });
        expect(autoOnly).toBeUndefined();
        expect(seenDisableAllMcp).toEqual([true]);

        // 2. Rejected thought_level downgrade skips prompting instead of burning high effort.
        yield* sampler.close;
        agentMode = "reject-thought-level";
        const highLocked = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Must not run at high effort",
          model: "gemini-4-hydrogen",
        });
        expect(highLocked).toBeUndefined();

        // 3. Pinned-model allowLiveModel / shouldProceed recheck skips prompting when flipped off.
        yield* sampler.close;
        agentMode = "normal";
        let allowed = true;
        const firstAllowed = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Allowed turn",
          model: "gemini-4-hydrogen",
          shouldProceed: () => Effect.sync(() => allowed),
          allowLiveModel: () => Effect.sync(() => allowed),
        });
        expect(firstAllowed).toBe("Run tests #1 (gemini-4-hydrogen:low)");

        allowed = false;
        const blockedByShouldProceed = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Blocked before session",
          model: "gemini-4-hydrogen",
          shouldProceed: () => Effect.sync(() => allowed),
          allowLiveModel: () => Effect.sync(() => allowed),
        });
        expect(blockedByShouldProceed).toBeUndefined();

        let liveChecks = 0;
        const blockedByLiveCheck = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Blocked before prompt",
          model: "gemini-4-hydrogen",
          shouldProceed: () => Effect.succeed(true),
          allowLiveModel: ({ slug }) =>
            Effect.sync(() => {
              liveChecks += 1;
              expect(slug).toBe("gemini-4-hydrogen");
              return false;
            }),
        });
        expect(blockedByLiveCheck).toBeUndefined();
        expect(liveChecks).toBe(1);

        // 4. Agent without sessionCapabilities.close recycles the process on every turn.
        yield* sampler.close;
        agentMode = "no-close-capability";
        const noClose1 = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "No close 1",
          model: "gemini-4-hydrogen",
        });
        const noClose2 = yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "No close 2",
          model: "gemini-4-hydrogen",
        });
        expect(noClose1).toBe("Run tests #1 (gemini-4-hydrogen:low)");
        expect(noClose2).toBe("Run tests #1 (gemini-4-hydrogen:low)");

        const frames = readLoggedFrames(fixture.logPath);
        // Only the 1 allowed normal call + 2 no-close calls should have prompted.
        expect(frames.filter((frame) => frame.method === "session/prompt")).toHaveLength(3);
      }).pipe(Effect.scoped),
  );

  it.effect("rejects refusal stop reasons, hidden outcome errors, and provider error banners", () =>
    Effect.gen(function* () {
      const fixture = makeTempFixture("threadlines-warm-suggestion-errors-");
      yield* Effect.addFinalizer(() => Effect.sync(fixture.cleanup));
      const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;

      let agentMode = "refusal";
      let reportHiddenOutcomeFailure = false;
      const descriptor: AcpProviderDescriptor<CursorSettings> = {
        ...makeWarmDescriptor({
          scriptPath: fixture.scriptPath,
          logPath: fixture.logPath,
          getMode: () => agentMode,
        }),
        turnMachine: {
          workAfterPrompt: () => undefined,
          steer: false,
          silentLimit: Duration.minutes(5),
          outcome: {
            watch: () =>
              Effect.succeed({
                check: () =>
                  Effect.succeed(
                    reportHiddenOutcomeFailure
                      ? { errorMessage: "Antigravity: Requested entity was not found." }
                      : undefined,
                  ),
              }),
          },
        },
      };

      const sampler = yield* makeWarmAcpPromptSuggestionSampler({
        descriptor,
        settings: decodeCursorSettings({ enabled: true, binaryPath: fixture.scriptPath }),
        environment: process.env,
        commandSpawner,
        fileSystem,
        isFailureText: (text) => /\bNOT_FOUND \(code 404\):/u.test(text),
      });

      // 1. stopReason === "refusal" is skipped even if text chunks arrived.
      expect(
        yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Refusal turn",
          model: "gemini-4-hydrogen",
        }),
      ).toBeUndefined();

      // 2. Rendered error banner on a normal end_turn is rejected by isFailureText.
      yield* sampler.close;
      agentMode = "api-error-banner";
      expect(
        yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Error banner turn",
          model: "gemini-4-hydrogen",
        }),
      ).toBeUndefined();

      // 3. Hidden failure reported by descriptor.turnMachine.outcome is rejected.
      yield* sampler.close;
      agentMode = "normal";
      reportHiddenOutcomeFailure = true;
      expect(
        yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Hidden log error turn",
          model: "gemini-4-hydrogen",
        }),
      ).toBeUndefined();

      // 4. Normal reply succeeds once no failure is reported.
      reportHiddenOutcomeFailure = false;
      expect(
        yield* sampler.sample({
          cwd: process.cwd(),
          prompt: "Healthy turn",
          model: "gemini-4-hydrogen",
        }),
      ).toBe("Run tests #2 (gemini-4-hydrogen:low)");
    }).pipe(Effect.scoped),
  );
});
