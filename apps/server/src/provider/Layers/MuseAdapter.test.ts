/**
 * The Muse adapter against scripted `muse serve` hosts: every request and
 * command is recorded, and the test plays the host's notifications (shapes
 * from Muse Code 1.4.9 and the published MSP schema) and checks the runtime
 * events that come out.
 */
import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  ApprovalRequestId,
  MessageId,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type RuntimeMode,
  ThreadId,
  RuntimeTaskId,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import { ServerConfig } from "../../config.ts";
import {
  TokenUsageTelemetry,
  type TokenUsageTelemetrySample,
} from "../../telemetry/TokenUsageTelemetry.ts";
import {
  isProcessRunning,
  startTestAgentProcess,
  type TestAgentProcess,
} from "../testAgentProcess.ts";
import { steerRejectionOf } from "../Errors.ts";
import { PROJECT_BRIEF_CLEARED_NOTE } from "../projectBriefPreface.ts";
import {
  type MuseHost,
  MuseHostError,
  type MuseHostExit,
  type MuseHostOptions,
  type MuseNotification,
  type MuseServerRequest,
} from "../muse/MuseHost.ts";
import { museWorkspaceRoot } from "../muse/MuseLaunch.ts";
import { MuseSessionResult, MuseTokenUsageEvent } from "../muse/MuseProtocol.ts";
import { makeMuseAdapter } from "./MuseAdapter.ts";

const decodeSessionResult = Schema.decodeUnknownSync(MuseSessionResult);
const decodeTokenUsage = Schema.decodeUnknownSync(MuseTokenUsageEvent);
const INSTANCE_ID = ProviderInstanceId.make("muse");
const SESSION = "01a14000-0000-7000-8000-000000000001";

interface Call {
  readonly kind: "request" | "command";
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface FakeHost {
  readonly options: MuseHostOptions;
  readonly calls: Array<Call>;
  readonly notify: (method: string, params: Record<string, unknown>) => Effect.Effect<void>;
  readonly serverRequest: (method: string, params: Record<string, unknown>) => Effect.Effect<void>;
  readonly exit: (exit: MuseHostExit) => Effect.Effect<void>;
  /** Whether the adapter has closed (or the test has ended) this host. */
  readonly closed: Effect.Effect<boolean>;
}

/** Scripts a host's answer: a result, an error, or `undefined` for the default. */
type Responder = (call: Call) => Record<string, unknown> | MuseHostError | undefined;

/** A scripted host factory: each host the adapter starts is recorded in `hosts`. */
function scriptedHosts(
  responder: Responder = () => undefined,
  agent?: TestAgentProcess,
  version = "1.4.9",
) {
  const hosts: Array<FakeHost> = [];
  let commandIds = 0;
  const startHost = (options: MuseHostOptions) =>
    Effect.gen(function* () {
      const notifications = yield* Queue.unbounded<MuseNotification>();
      const serverRequests = yield* Queue.unbounded<MuseServerRequest>();
      const exited = yield* Deferred.make<MuseHostExit>();
      const calls: Array<Call> = [];
      const answer = (call: Call): Effect.Effect<Record<string, unknown>, MuseHostError> => {
        calls.push(call);
        const scripted = responder(call);
        if (scripted instanceof MuseHostError) return Effect.fail(scripted);
        return Effect.succeed(scripted ?? defaultAnswer(call));
      };
      const defaultAnswer = (call: Call): Record<string, unknown> => {
        switch (call.method) {
          case "session/start":
          case "session/resume":
            return {
              session: {
                sessionId: (call.params.sessionId as string | undefined) ?? SESSION,
                approvalMode: { mode: call.params.approvalMode ?? "promptUnmatched" },
                permissionState: { profileId: call.params.permissionProfile },
              },
              viewCursor: "v4:1",
              history: { mode: "none", noneReason: "excluded", items: null },
              pendingRequests: [],
            };
          case "turn/start":
            return { turnId: call.params.commandId, disposition: "started", status: "accepted" };
          case "approval/decide":
            return { status: "accepted", terminal: true };
          case "account/read":
            return { state: "accountLogin", credentialRequired: true };
          default:
            return {};
        }
      };
      // With a real process behind it, closing the host ends that process first.
      yield* Effect.addFinalizer(() =>
        (agent === undefined ? Effect.void : Effect.andThen(agent.stop, agent.exited)).pipe(
          Effect.andThen(Deferred.succeed(exited, { kind: "clean" })),
        ),
      );
      const host: MuseHost = {
        initialize: {
          serverVersion: version,
          grantedCapabilities: ["sessionMcp"],
          experimentalApi: true,
          museHome: "/tmp/muse",
          platformOs: "macos",
          sandboxAvailability: "available",
          sessionDurability: "durable",
        },
        request: (method, params) =>
          Effect.suspend(() => answer({ kind: "request", method, params: params ?? {} })),
        command: (method, params, commandOptions) =>
          Effect.suspend(() =>
            answer({
              kind: "command",
              method,
              params: { ...params, commandId: commandOptions?.commandId ?? `cmd-${++commandIds}` },
            }),
          ),
        mintCommandId: () => `01a14000-0000-7000-8000-${String(++commandIds).padStart(12, "0")}`,
        notifications: Stream.fromQueue(notifications),
        serverRequests: Stream.fromQueue(serverRequests),
        exited: Deferred.await(exited),
        hasExited: Deferred.isDone(exited),
        stderrTail: () => "",
        ...(agent !== undefined ? { pid: agent.pid } : {}),
      };
      hosts.push({
        options,
        calls,
        notify: (method, params) =>
          Queue.offer(notifications, { method, params }).pipe(Effect.asVoid),
        serverRequest: (method, params) =>
          Queue.offer(serverRequests, { method, params }).pipe(Effect.asVoid),
        exit: (exit) => Deferred.succeed(exited, exit).pipe(Effect.asVoid),
        closed: Deferred.isDone(exited),
      });
      return host;
    });
  return { hosts, startHost: startHost as never };
}

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "muse-adapter-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const workspace = () => realpathSync(mkdtempSync(join(tmpdir(), "threadlines-muse-test-")));

const setup = (
  input: {
    readonly responder?: Responder;
    readonly version?: string;
    readonly suggestions?: boolean;
    readonly allowApiKeyBilling?: boolean;
    readonly binaryPath?: string;
    /** A real process behind each host, for proof it is gone after a stop. */
    readonly agent?: TestAgentProcess;
  } = {},
) =>
  Effect.gen(function* () {
    const scripted = scriptedHosts(input.responder, input.agent, input.version);
    const binaryPath = input.binaryPath ?? "muse";
    const adapter = yield* makeMuseAdapter({
      promptSuggestions: Effect.succeed(input.suggestions === true),
      instanceId: INSTANCE_ID,
      settings: {
        enabled: true,
        binaryPath,
        allowApiKeyBilling: input.allowApiKeyBilling ?? false,
        customModels: [],
      },
      binaryPath: () => binaryPath,
      environment: {},
      instanceEnvironment: undefined,
      readContributorMode: Effect.succeed(false),
      sandboxAvailable: () => true,
      models: () => [],
      onSubscriptionUsage: () => Effect.void,
      onAccountChanged: Effect.void,
      startHost: scripted.startHost,
    });
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const nextEvent = (predicate: (event: ProviderRuntimeEvent) => boolean) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (predicate(event)) return event;
        }
      }).pipe(Effect.timeout(Duration.seconds(5)));
    const threadId = ThreadId.make("muse-thread");
    const start = (runtimeMode: RuntimeMode = "approval-required", cwd = workspace()) =>
      adapter.startSession({ threadId, cwd, runtimeMode }).pipe(Effect.as(cwd));
    const send = (text: string, interactionMode?: "plan") =>
      adapter.sendTurn({
        threadId,
        messageId: MessageId.make(`message-${text}`),
        input: text,
        ...(interactionMode ? { interactionMode } : {}),
      });
    return { ...scripted, adapter, events, nextEvent, threadId, start, send };
  });

const shellApproval = (input: {
  readonly approvalId: string;
  readonly turnId: string;
  readonly sourceIndex?: number;
  readonly choices?: ReadonlyArray<Record<string, unknown>>;
}) => ({
  approvalId: input.approvalId,
  sessionId: SESSION,
  turnId: input.turnId,
  itemId: "item-shell",
  toolName: "shell",
  rawArgs: '{"command":"rm -rf build"}',
  protectedWrite: false,
  judgeEscalated: false,
  currentRequirementId: { approvalId: input.approvalId, sourceIndex: input.sourceIndex ?? 0 },
  availableChoices: input.choices ?? [
    { choiceId: "c-once", decision: "approved", label: "Allow", scope: "once" },
    {
      choiceId: "c-session",
      decision: "approvedForSession",
      label: "Always this session",
      scope: "session",
    },
    { choiceId: "c-abort", decision: "abort", label: "Reject", scope: "once" },
  ],
  subject: { kind: "shell", command: "rm -rf build" },
});

describe("MuseAdapter", () => {
  it.effect("rechecks billing after switching a running session to an API key", () =>
    Effect.gen(function* () {
      let state = "accountLogin";
      const { start, send, hosts } = yield* setup({
        responder: (call) => (call.method === "account/read" ? { state } : undefined),
      });
      yield* start();
      state = "apiKey";
      expect((yield* Effect.flip(send("hello"))).message).toContain("bills per use");
      expect(hosts[0]!.calls.some((c) => c.method === "turn/start")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the plan host when Muse refuses a goal and skips rewind during a turn", () =>
    Effect.gen(function* () {
      const { adapter, hosts, threadId, send } = yield* setup({
        version: "1.5.0",
        responder: (call) =>
          call.method === "goal/set"
            ? new MuseHostError({ operation: call.method, detail: "refused", code: -32030 })
            : undefined,
      });
      yield* adapter.startSession({
        threadId,
        cwd: workspace(),
        interactionMode: "plan",
        runtimeMode: "full-access",
      });
      yield* Effect.flip(adapter.setThreadGoal({ threadId, origin: "user", objective: "plan" }));
      expect(hosts).toHaveLength(1);
      expect(hosts[0]!.options.args).toContain("--disable-write");
      yield* send("busy", "plan");
      expect((yield* adapter.rollbackThread(threadId, 1)).conversationRolledBack).toBe(false);
      expect(hosts[0]!.calls.some((c) => c.method === "session/rewindPoints")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("projects every goal change and uses bare pause, resume and clear commands", () =>
    Effect.gen(function* () {
      const { hosts, start, adapter, threadId, nextEvent } = yield* setup({
        version: "1.5.0",
        responder: (call) => (call.method.startsWith("goal/") ? { status: "accepted" } : undefined),
      });
      yield* start();
      const host = hosts[0]!;
      const input = { threadId, origin: "user" as const };
      for (const [method, objective, status] of [
        ["goal/set", "one", "active"],
        ["goal/edit", "two", "active"],
        ["goal/pause", "two", "paused"],
        ["goal/resume", "two", "active"],
        ["goal/clear", "two", null],
      ] as const) {
        const writesText = method === "goal/set" || method === "goal/edit";
        const action =
          status === null
            ? adapter.clearThreadGoal(threadId)
            : adapter
                .setThreadGoal({ ...input, ...(writesText ? { objective } : { status }) })
                .pipe(Effect.asVoid);
        const fiber = yield* Effect.forkChild(action);
        for (let i = 0; i < 50 && host.calls.at(-1)?.method !== method; i++) yield* Effect.yieldNow;
        expect(host.calls.at(-1)?.method).toBe(method);
        expect(host.calls.at(-1)?.params).toEqual({
          sessionId: SESSION,
          commandId: expect.any(String),
          ...(writesText ? { objective } : {}),
        });
        yield* host.notify("session/goalChanged", {
          sessionId: SESSION,
          goal:
            status === null
              ? null
              : { objective, status, percentComplete: 30, createdAtMs: 1000, updatedAtMs: 2000 },
        });
        yield* Fiber.join(fiber);
        const event = yield* nextEvent(
          (e) => e.type === "goal.updated" || e.type === "goal.cleared",
        );
        const held = yield* adapter.getThreadGoal(threadId);
        if (status === null) {
          expect(event.type).toBe("goal.cleared");
          expect(held).toBeNull();
        } else {
          expect(held).toMatchObject({
            objective,
            status,
            createdAt: "1970-01-01T00:00:01.000Z",
            lastCheck: "30%",
          });
          expect(event.payload).toEqual({ goal: held });
        }
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  describe("goal effort", () => {
    const pick = (effort?: string) => ({
      instanceId: INSTANCE_ID,
      model: "muse-spark",
      ...(effort ? { options: [{ id: "reasoningEffort", value: effort }] } : {}),
    });
    /** A thread whose host answers each goal command with the goal it leaves. */
    const goalThread = (
      onEffort: Responder = () => ({ status: "accepted" }),
      snapshot: unknown = { state: { goal: null, reasoningEffort: { reasoningEffort: "low" } } },
    ) =>
      Effect.gen(function* () {
        const made = yield* setup({
          version: "1.5.0",
          responder: (call) => {
            const { method, params } = call;
            if (method === "session/setReasoningEffort") return onEffort(call);
            if (method.startsWith("goal/")) return { status: "accepted" };
            if (method === "session/resume")
              return {
                session: { sessionId: params.sessionId, modelId: "muse-spark" },
                history: { snapshot },
              };
            return undefined;
          },
        });
        const { adapter, hosts, threadId } = made;
        const change = (
          input: { readonly objective: string } | { readonly status: "active" | "paused" },
          effort?: string,
        ) =>
          Effect.gen(function* () {
            const host = hosts.at(-1)!;
            const before = host.calls.length;
            const fiber = yield* Effect.forkChild(
              adapter.setThreadGoal({
                threadId,
                origin: "user",
                modelSelection: pick(effort),
                ...input,
              }),
            );
            const sent = () => host.calls.slice(before).some((c) => c.method.startsWith("goal/"));
            for (let i = 0; i < 50 && !sent(); i++) yield* Effect.yieldNow;
            if (sent()) {
              yield* host.notify("session/goalChanged", {
                sessionId: SESSION,
                goal: {
                  objective: "one",
                  status: "status" in input ? input.status : "active",
                  percentComplete: 0,
                  createdAtMs: 1000,
                  updatedAtMs: 2000,
                },
              });
            }
            return yield* Fiber.join(fiber);
          });
        const message = (text: string, effort?: string) =>
          adapter.sendTurn({
            threadId,
            messageId: MessageId.make(`message-${text}`),
            input: text,
            modelSelection: pick(effort),
          });
        /** The effort, goal and message commands so far, in order. */
        const sent = () =>
          hosts
            .flatMap((host) => host.calls)
            .flatMap(({ method, params }) =>
              method === "session/setReasoningEffort"
                ? [`effort ${params.reasoningEffort}`]
                : method.startsWith("goal/") || method === "turn/start"
                  ? [method]
                  : [],
            );
        return { ...made, change, message, sent };
      });

    it.effect("starts, resumes and carries on a goal with the effort picked for it", () =>
      Effect.gen(function* () {
        const { start, change, message, sent } = yield* goalThread();
        yield* start();
        yield* change({ objective: "one" }, "high");
        yield* change({ status: "paused" }, "low");
        yield* change({ status: "active" }, "low");
        yield* message("carry on harder", "max");
        expect(sent()).toEqual([
          "effort high",
          "goal/set",
          "goal/pause",
          "effort low",
          "goal/resume",
          "effort max",
          "turn/start",
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("sends a message in a thread without a goal as before", () =>
      Effect.gen(function* () {
        const { start, message, sent } = yield* goalThread();
        yield* start();
        yield* message("hello", "max");
        expect(sent()).toEqual(["turn/start"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect.each([
      { saved: "kept", snapshot: undefined },
      // Muse leaves the snapshot out of a long conversation.
      { saved: "may have kept", snapshot: null },
    ])("clears an effort a reopened session $saved when none is picked", ({ snapshot }) =>
      Effect.gen(function* () {
        const { adapter, threadId, change, sent } = yield* goalThread(undefined, snapshot);
        yield* adapter.startSession({
          threadId,
          cwd: workspace(),
          runtimeMode: "approval-required",
          resumeCursor: { schemaVersion: 1, sessionId: SESSION },
        });
        yield* change({ objective: "one" });
        expect(sent()).toEqual(["effort null", "goal/set"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("sets the effort again after a change that may have landed", () =>
      Effect.gen(function* () {
        let answers = 0;
        const { start, change, sent } = yield* goalThread(() =>
          answers++ === 0
            ? new MuseHostError({ operation: "effort", detail: "timed out" })
            : { status: "accepted" },
        );
        yield* start();
        yield* Effect.flip(change({ objective: "one" }, "high"));
        yield* change({ objective: "one" });
        expect(sent()).toEqual(["effort high", "effort null", "goal/set"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("sends a message even when Muse refuses its effort for the goal", () =>
      Effect.gen(function* () {
        const { start, change, message, sent } = yield* goalThread(({ params }) =>
          params.reasoningEffort === "max"
            ? new MuseHostError({ operation: "effort", detail: "refused", code: -32030 })
            : { status: "accepted" },
        );
        yield* start();
        yield* change({ objective: "one" }, "high");
        yield* message("hello", "max");
        expect(sent()).toEqual(["effort high", "goal/set", "effort max", "turn/start"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("still starts the goal on a Muse Code that can't set the effort", () =>
      Effect.gen(function* () {
        const { start, change } = yield* goalThread(
          () =>
            new MuseHostError({ operation: "effort", detail: "method not found", code: -32601 }),
        );
        yield* start();
        expect(yield* change({ objective: "one" }, "high")).toMatchObject({ status: "active" });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.effect("doesn't start the goal on another effort when Muse refuses the change", () =>
      Effect.gen(function* () {
        const { start, change, message, sent } = yield* goalThread(
          () => new MuseHostError({ operation: "effort", detail: "refused", code: -32030 }),
        );
        yield* start();
        expect((yield* Effect.flip(change({ objective: "one" }, "high"))).message).toContain(
          "refused",
        );
        expect(sent()).toEqual(["effort high"]);
        yield* message("hello", "high");
        expect(sent()).toEqual(["effort high", "turn/start"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  it.effect("uses managed goals for older hosts and unsupported native commands", () =>
    Effect.gen(function* () {
      for (const version of ["1.4.28", "1.5.0"]) {
        const { adapter, threadId } = yield* setup({
          version,
          responder: (call) =>
            call.method === "goal/set"
              ? new MuseHostError({
                  operation: call.method,
                  detail: "Method not found",
                  code: -32601,
                })
              : undefined,
        });
        yield* adapter.startSession({
          threadId,
          cwd: workspace(),
          runtimeMode: "approval-required",
          resumeCursor: { schemaVersion: 1, sessionId: SESSION },
        });
        if (version === "1.5.0") {
          expect(adapter.needsManagedGoal(threadId)).toBe(false);
          expect(adapter.needsManagedGoal(threadId, "role")).toBe(true);
          yield* Effect.flip(adapter.setThreadGoal({ threadId, objective: "one", origin: "user" }));
        }
        expect(adapter.needsManagedGoal(threadId)).toBe(true);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each(["applied", "profile mismatch", "approval mode refused"])(
    "pages exact points and waits for publication before checking child permissions (%s)",
    (permissions) =>
      Effect.gen(function* () {
        let attempt: Record<string, unknown> = {};
        let reads = 0;
        const { adapter, threadId, start, hosts } = yield* setup({
          version: "1.5.0",
          responder: ({ method, params }) => {
            if (method === "session/rewindPoints")
              return {
                sessionId: SESSION,
                sourceInstanceId: "source",
                candidates: [
                  {
                    capability: "exact",
                    selection: params.cursor ? "older" : "newest",
                    unitId: "turn",
                  },
                ],
                nextCursor: params.cursor ? null : "second",
              };
            if (method === "session/rewind") {
              attempt = params;
              return { commandId: params.commandId, status: "accepted" };
            }
            if (method === "session/rewindRead")
              return {
                sessionId: SESSION,
                sourceInstanceId: "source",
                attempt: {
                  ...attempt,
                  phase: reads++ ? "ready" : "preparing",
                  publicationState: "published",
                },
              };
            if (method === "session/rewindAttach")
              return {
                session: {
                  sessionId: attempt.childSessionId,
                  modelId: "new",
                  permissionState: {
                    profileId: permissions === "profile mismatch" ? ":read-only" : ":ask-me",
                  },
                },
              };
            if (method === "session/setApprovalMode" && permissions === "approval mode refused")
              return new MuseHostError({ operation: method, detail: "refused" });
            return undefined;
          },
        });
        yield* start();
        const fiber = yield* Effect.forkChild(adapter.rollbackThread(threadId, 2));
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(fiber)).conversationRolledBack).toBe(permissions === "applied");
        expect(reads).toBe(2);
        expect(attempt).toMatchObject({
          selection: "older",
          backgroundTasks: "keep",
          sessionId: SESSION,
        });
        expect(
          hosts[0]!.calls.find((c) => c.method === "session/rewindAttach")?.params,
        ).toMatchObject({
          attemptId: attempt.commandId,
          sessionId: SESSION,
          permissionProfile: ":ask-me",
        });
        if (permissions !== "applied") {
          expect(yield* hosts[0]!.closed).toBe(true);
          expect((yield* adapter.listSessions())[0]?.providerThreadId).toBe(SESSION);
          expect((yield* adapter.rollbackThread(threadId, 1)).conversationRolledBack).toBe(false);
          return;
        }
        expect((yield* adapter.listSessions())[0]).toMatchObject({
          providerThreadId: attempt.childSessionId,
          resumeCursor: { sessionId: attempt.childSessionId },
          model: "new",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the source when points are missing, unsafe or refused", () =>
    Effect.gen(function* () {
      for (const reason of ["empty", "blocked", "missing", "refused"]) {
        const { start, adapter, threadId, hosts } = yield* setup({
          responder: ({ method }) => {
            if (method !== "session/rewindPoints") return undefined;
            if (reason === "missing" || reason === "refused")
              return new MuseHostError({
                operation: method,
                code: reason === "missing" ? -32601 : -32030,
                detail: reason,
              });
            return {
              sessionId: SESSION,
              sourceInstanceId: "source",
              nextCursor: null,
              candidates:
                reason === "empty"
                  ? []
                  : [{ unitId: "unit", selection: "unsafe", capability: "reviewRequired" }],
            };
          },
        });
        yield* start();
        expect((yield* adapter.rollbackThread(threadId, 1)).conversationRolledBack).toBe(false);
        expect(hosts[0]!.calls.some((call) => call.method === "session/rewind")).toBe(false);
        expect((yield* adapter.listSessions())[0]?.providerThreadId).toBe(SESSION);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it("retains the last completion's refusal on session reads and token usage events", () => {
    const completion = {
      turnId: "turn-1",
      finishReason: "content_filter",
      refusal: { category: "bio", replyHadOutput: true },
    };
    const lastTurn = { ...completion, terminal: "completed" };
    expect(
      decodeSessionResult({
        session: { sessionId: SESSION },
        lastTurn,
      }).lastTurn,
    ).toEqual(lastTurn);
    expect(
      decodeTokenUsage({
        sessionId: SESSION,
        ...completion,
        usage: { inputTokens: 10 },
      }),
    ).toMatchObject(completion);
  });

  it.effect("reports a safety refusal even when Muse marks the turn completed", () =>
    Effect.gen(function* () {
      const { hosts, start, send, nextEvent } = yield* setup();
      yield* start();
      for (const [terminal, refusal, errorMessage] of [
        [
          "completed",
          { category: "bio", replyHadOutput: true },
          "Muse Code's safety filter cut the reply short (bio).",
        ],
        ["completed", { replyHadOutput: false }, "Muse Code's safety filter blocked the reply."],
        ["completed", undefined, "Muse Code's safety filter blocked the reply."],
        [
          "failed",
          { category: " test ", message: " Detailed reason. " },
          "Muse Code's safety filter blocked the reply (test). Detailed reason.",
        ],
      ] as const) {
        const turn = yield* send(errorMessage);
        yield* hosts[0]!.notify("turn/completed", {
          sessionId: SESSION,
          turnId: turn.turnId,
          terminal,
          finishReason: "content_filter",
          refusal,
        });
        expect(yield* nextEvent((event) => event.type === "turn.completed")).toMatchObject({
          turnId: turn.turnId,
          payload: { state: "failed", failureCategory: "refusal", errorMessage },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("uses the turn result even if an earlier completion was filtered", () =>
    Effect.gen(function* () {
      const { hosts, start, send, nextEvent } = yield* setup();
      yield* start();
      const turn = yield* send("continue");
      const ids = { sessionId: SESSION, turnId: turn.turnId };
      yield* hosts[0]!.notify("session/tokenUsage", {
        ...ids,
        usage: { inputTokens: 50, outputTokens: 2 },
        finishReason: "content_filter",
        refusal: { replyHadOutput: true },
      });
      yield* hosts[0]!.notify("turn/completed", {
        ...ids,
        terminal: "completed",
        finishReason: "new_reason",
      });
      expect(
        yield* nextEvent(
          (e) => e.type === "thread.token-usage.updated" || e.type === "turn.completed",
        ),
      ).toMatchObject({
        type: "thread.token-usage.updated",
        payload: { usage: { usedTokens: 52 } },
      });
      expect(yield* nextEvent((event) => event.type === "turn.completed")).toMatchObject({
        payload: { state: "completed" },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails the active turn when Muse closes after a journal write error", () =>
    Effect.gen(function* () {
      const { hosts, start, send, nextEvent } = yield* setup();
      yield* start();
      const turn = yield* send("go");
      yield* hosts[0]!.notify("session/closed", { sessionId: SESSION, reason: "journalError" });
      expect(yield* nextEvent((event) => event.type === "turn.completed")).toMatchObject({
        turnId: turn.turnId,
        payload: {
          state: "failed",
          errorMessage: expect.stringContaining("could not write to its journal"),
        },
      });
      expect(yield* nextEvent((event) => event.type === "session.exited")).toMatchObject({
        payload: { exitKind: "error", reason: expect.stringContaining("journal") },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("includes the summarizer's usage on the completed compaction item", () =>
    Effect.gen(function* () {
      const { hosts, start, send, nextEvent } = yield* setup();
      yield* start();
      const turn = yield* send("continue");
      const summarizerUsage = {
        inputTokens: 120,
        outputTokens: 30,
        cachedTokens: 5,
        reasoningTokens: 2,
      };
      yield* hosts[0]!.notify("item/completed", {
        sessionId: SESSION,
        item: {
          itemId: "compact-1",
          kind: "compaction",
          revision: 1,
          status: "completed",
          outcome: "compacted",
          trigger: "auto",
          turnId: turn.turnId,
          summarizerUsage,
        },
      });
      expect(yield* nextEvent((event) => event.type === "item.completed")).toMatchObject({
        payload: {
          itemType: "context_compaction",
          status: "completed",
          data: { trigger: "auto", summarizerUsage },
        },
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "marks idle compaction running then ready and resets ready on noop manual compaction",
    () =>
      Effect.gen(function* () {
        const { adapter, hosts, start, threadId, nextEvent } = yield* setup({
          responder: (call) => (call.method === "session/compact" ? { status: "noop" } : undefined),
        });
        yield* start();

        yield* hosts[0]!.notify("item/started", {
          sessionId: SESSION,
          item: {
            itemId: "idle-compact-1",
            kind: "compaction",
            revision: 1,
            status: "inProgress",
            trigger: "auto",
          },
        });
        yield* nextEvent(
          (event) =>
            event.type === "item.started" && event.payload.itemType === "context_compaction",
        );
        expect((yield* adapter.listSessions())[0]?.status).toBe("running");

        yield* hosts[0]!.notify("item/completed", {
          sessionId: SESSION,
          item: {
            itemId: "idle-compact-1",
            kind: "compaction",
            revision: 2,
            status: "failed",
            outcome: "failed",
            trigger: "auto",
            failureReason: "Summary request timed out",
          },
        });
        const completed = yield* nextEvent(
          (event) =>
            event.type === "item.completed" && event.payload.itemType === "context_compaction",
        );
        expect(completed.payload).toMatchObject({
          itemType: "context_compaction",
          status: "failed",
          detail: "Summary request timed out",
          data: { trigger: "auto", error: "Summary request timed out" },
        });
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");

        yield* adapter.compactContext!(threadId);
        const noopReady = yield* nextEvent(
          (event) =>
            event.type === "session.state.changed" &&
            event.payload.state === "ready" &&
            event.payload.reason === "status:compact_noop",
        );
        expect(noopReady.payload).toMatchObject({ state: "ready" });
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("uses only a known Muse hint, without sending a second turn", () =>
    Effect.gen(function* () {
      let hintId = "test";
      const { adapter, hosts, start, threadId, nextEvent, events } = yield* setup({
        suggestions: true,
        responder: (call) => (call.method === "session/promptHint" ? { hintId } : undefined),
      });
      yield* start();
      const host = hosts[0]!;
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "change it",
        suggestNextMessage: true,
      });
      yield* host.notify("turn/completed", {
        sessionId: SESSION,
        turnId: turn.turnId,
        terminal: "completed",
      });
      const hint = yield* nextEvent((event) => event.type === "turn.prompt-suggestion.updated");
      expect(hint).toMatchObject({
        turnId: turn.turnId,
        payload: { suggestion: "Run the relevant tests" },
      });
      expect(host.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
      expect(host.calls.find((call) => call.method === "session/promptHint")).toMatchObject({
        kind: "request",
        params: {
          sessionId: SESSION,
          candidates: expect.arrayContaining([{ id: "test", description: expect.any(String) }]),
        },
      });
      hintId = "unexpected text";
      const unknown = yield* adapter.sendTurn({
        threadId,
        input: "next",
        suggestNextMessage: true,
      });
      yield* host.notify("turn/completed", {
        sessionId: SESSION,
        turnId: unknown.turnId,
        terminal: "completed",
      });
      yield* nextEvent((e) => e.type === "turn.completed" && e.turnId === unknown.turnId);
      yield* Effect.yieldNow;
      expect(
        (yield* Queue.takeBetween(events, 0, Number.MAX_SAFE_INTEGER)).some(
          (e) => e.type === "turn.prompt-suggestion.updated",
        ),
      ).toBe(false);

      for (const options of [
        { suggestNextMessage: true, suggestionReady: Effect.succeed(false) },
        {},
        { suggestNextMessage: true, interactionMode: "plan" as const },
      ]) {
        const skipped = yield* adapter.sendTurn({ threadId, input: "another", ...options });
        yield* hosts.at(-1)!.notify("turn/completed", {
          sessionId: SESSION,
          turnId: skipped.turnId,
          terminal: "completed",
        });
        yield* nextEvent((e) => e.type === "turn.completed" && e.turnId === skipped.turnId);
        yield* Effect.yieldNow;
      }
      expect(
        hosts.flatMap((h) => h.calls).filter((call) => call.method === "session/promptHint"),
      ).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops asking an older Muse host for unsupported hints", () =>
    Effect.gen(function* () {
      const { adapter, hosts, start, threadId, nextEvent } = yield* setup({
        suggestions: true,
        responder: (call) =>
          call.method === "session/promptHint"
            ? new MuseHostError({
                operation: call.method,
                code: -32601,
                detail: "Method not found",
              })
            : undefined,
      });
      yield* start();
      const host = hosts[0]!;
      for (const input of ["one", "two"]) {
        const turn = yield* adapter.sendTurn({ threadId, input, suggestNextMessage: true });
        yield* host.notify("turn/completed", {
          sessionId: SESSION,
          turnId: turn.turnId,
          terminal: "completed",
        });
        yield* nextEvent((e) => e.type === "turn.completed" && e.turnId === turn.turnId);
        yield* Effect.yieldNow;
      }
      expect(host.calls.filter((c) => c.method === "session/promptHint")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live.skipIf(process.platform === "win32")(
    "proves a stopped host, and what it left in a process group of its own, are gone",
    () =>
      Effect.gen(function* () {
        const agent = yield* startTestAgentProcess;
        const { adapter, threadId, start } = yield* setup({ agent });
        yield* start();
        // A stop for a move notes what the host started first (ProviderService does).
        yield* adapter.noteBeforeStop!(threadId);
        yield* adapter.stopSession(threadId);
        // The host is gone; a shell it put in a group of its own lives on.
        expect(isProcessRunning(agent.shellPid)).toBe(true);

        expect(yield* adapter.confirmThreadStopped!(threadId)).toEqual({ confirmed: true });
        expect(isProcessRunning(agent.shellPid)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends the device note as a part of its own, outside the words Muse shows", () =>
    Effect.gen(function* () {
      const { hosts, adapter, threadId, start } = yield* setup();
      yield* start();
      yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("message-from-phone"),
        input: "hi",
        deviceNote: "Sent from their phone.",
      });
      const turnStart = hosts[0]!.calls.find((call) => call.method === "turn/start")!;
      const parts = turnStart.params.input as ReadonlyArray<{ type: string; text?: string }>;
      expect(parts.slice(-2)).toEqual([
        { type: "text", text: "Sent from their phone." },
        { type: "text", text: "hi" },
      ]);
      expect(turnStart.params.displayText).toBe("hi");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("streams a turn's text and settles it on Muse's terminal", () =>
    Effect.gen(function* () {
      const { hosts, events, nextEvent, start, send } = yield* setup();
      yield* start();
      const turn = yield* send("hi");
      const host = hosts[0]!;
      const turnStart = host.calls.find((call) => call.method === "turn/start")!;
      expect(turnStart.params.commandId).toBe(turn.turnId);
      // Threadlines' instructions ride the first turn only.
      expect(JSON.stringify(turnStart.params.input)).toContain("threadlines_browser");
      expect(turnStart.params.displayText).toBe("hi");

      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      yield* host.notify("item/started", {
        sessionId: SESSION,
        item: {
          itemId: "msg-1",
          kind: "agentMessage",
          revision: 1,
          status: "inProgress",
          turnId: turn.turnId,
          text: "",
        },
      });
      yield* host.notify("item/delta", {
        sessionId: SESSION,
        itemId: "msg-1",
        delta: "Hello",
        field: "text",
      });
      const delta = yield* nextEvent((event) => event.type === "content.delta");
      expect(delta.type === "content.delta" && delta.payload.delta).toBe("Hello");
      // The completed item carries text the deltas never brought.
      yield* host.notify("item/completed", {
        sessionId: SESSION,
        item: {
          itemId: "msg-1",
          kind: "agentMessage",
          revision: 2,
          status: "completed",
          turnId: turn.turnId,
          text: "Hello there",
          messagePhase: "finalAnswer",
        },
      });
      const rest = yield* nextEvent((event) => event.type === "content.delta");
      expect(rest.type === "content.delta" && rest.payload.delta).toBe(" there");
      yield* host.notify("turn/completed", {
        sessionId: SESSION,
        turnId: turn.turnId,
        terminal: "completed",
      });
      const completed = yield* nextEvent((event) => event.type === "turn.completed");
      expect(completed.type === "turn.completed" && completed.payload.state).toBe("completed");

      // A start replayed after a delivery gap does not reopen the finished turn.
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      for (let i = 0; i < 5; i += 1) yield* Effect.yieldNow;
      const replayed = yield* Queue.clear(events);
      expect(replayed.some((event) => event.type === "turn.started")).toBe(false);
      yield* send("again");
      const second = host.calls.filter((call) => call.method === "turn/start")[1]!;
      expect(JSON.stringify(second.params.input)).not.toContain("threadlines_browser");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends a message to the next turn once the turn's visible work is done", () =>
    Effect.gen(function* () {
      const { hosts, adapter, threadId, nextEvent, start, send } = yield* setup();
      yield* start();
      const turn = yield* send("hi");
      const host = hosts[0]!;
      const steer = (text: string) =>
        adapter.steerTurn({
          threadId,
          expectedTurnId: turn.turnId,
          messageId: MessageId.make(`message-${text}`),
          input: text,
        });
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      yield* steer("while it works");
      expect(host.calls.filter((call) => call.method === "turn/steer")).toHaveLength(1);

      // Muse's order: the answer starts, the visible work is done while
      // background checks hold the turn open, then the answer completes.
      const answer = { itemId: "msg-1", kind: "agentMessage", turnId: turn.turnId };
      yield* host.notify("item/started", {
        sessionId: SESSION,
        item: { ...answer, revision: 1, status: "inProgress", text: "" },
      });
      yield* host.notify("turn/foregroundCompleted", {
        sessionId: SESSION,
        turnId: turn.turnId,
        blockingAgents: ["reminder-1"],
      });
      yield* host.notify("item/completed", {
        sessionId: SESSION,
        item: {
          ...answer,
          revision: 2,
          status: "completed",
          text: "Done.",
          messagePhase: "finalAnswer",
        },
      });
      yield* nextEvent((event) => event.type === "content.delta");

      // Steered in now, it would reach only the background checks.
      const refused = yield* steer("what did it print?").pipe(Effect.flip);
      expect(refused._tag === "ProviderAdapterRequestError" && steerRejectionOf(refused)).toBe(
        "turn-finishing",
      );
      expect(host.calls.filter((call) => call.method === "turn/steer")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows a turn Muse starts after its message was reported as not accepted", () =>
    Effect.gen(function* () {
      const { hosts, nextEvent, start, send } = yield* setup({
        responder: (call) =>
          call.method === "turn/start"
            ? new MuseHostError({ operation: "turn/start", detail: "timed out", kind: "timeout" })
            : undefined,
      });
      yield* start();
      const turn = yield* send("hi");
      const failed = yield* nextEvent((event) => event.type === "turn.completed");
      expect(failed.type === "turn.completed" && failed.payload.state).toBe("failed");

      // Muse took the message after all: its work shows instead of running unseen.
      yield* hosts[0]!.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      const late = yield* nextEvent((event) => event.type === "turn.started");
      expect(late.turnId).toBe(turn.turnId);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("answers a shell approval's decline with Muse's reject choice", () =>
    Effect.gen(function* () {
      const { hosts, adapter, nextEvent, start, send, threadId } = yield* setup();
      yield* start();
      const turn = yield* send("clean up");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      // The request and the notification carry the same approval: one card.
      const command = `rm -rf build ${"a".repeat(3_000)} | sh`;
      const approval = {
        ...shellApproval({ approvalId: "a-1", turnId: turn.turnId }),
        subject: { kind: "shell", command },
        judgeEscalated: true,
        reviewerReason: " This removes the build directory. ",
      };
      yield* host.serverRequest("approval/request", approval);
      yield* host.notify("approval/requested", approval);
      const opened = yield* nextEvent((event) => event.type === "request.opened");
      expect(opened.payload).toMatchObject({
        detail: command,
        reason: "This removes the build directory.",
      });
      expect(opened.type === "request.opened" && opened.payload.availableDecisions).toEqual([
        "accept",
        "acceptForSession",
        "decline",
        "cancel",
      ]);
      yield* adapter.respondToRequest(
        threadId,
        ApprovalRequestId.make(opened.requestId!),
        "decline",
      );
      const decide = host.calls.find((call) => call.method === "approval/decide")!;
      expect(decide.params).toMatchObject({
        approvalId: "a-1",
        choiceId: "c-abort",
        requirementId: { approvalId: "a-1", sourceIndex: 0 },
      });
      const resolved = yield* nextEvent((event) => event.type === "request.resolved");
      expect(resolved.type === "request.resolved" && resolved.payload.decision).toBe("decline");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps a multi-stage approval open and asks again for its next stage", () =>
    Effect.gen(function* () {
      const { hosts, adapter, nextEvent, start, send, threadId } = yield* setup({
        responder: (call) =>
          call.method === "approval/decide" ? { status: "accepted", terminal: false } : undefined,
      });
      yield* start();
      const turn = yield* send("build it");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      // Muse 1.4.9 asks about a compound command part by part.
      const stage = (sourceIndex: number, argv: ReadonlyArray<string>) => ({
        requirementId: { approvalId: "a-2", sourceIndex },
        position: sourceIndex + 1,
        totalStages: 2,
        argv,
      });
      const subject = {
        kind: "shell",
        command: "make && make install",
        stages: [stage(0, ["make"]), stage(1, ["make", "install"])],
      };
      yield* host.notify("approval/requested", {
        ...shellApproval({ approvalId: "a-2", turnId: turn.turnId }),
        subject,
      });
      const first = yield* nextEvent((event) => event.type === "request.opened");
      // On the command's own row.
      expect(first.itemId).toBe("item-shell");
      expect(first.type === "request.opened" && first.payload.detail).toBe("Step 1 of 2: make");
      yield* adapter.respondToRequest(threadId, ApprovalRequestId.make(first.requestId!), "accept");
      yield* host.notify("approval/updated", {
        approvalId: "a-2",
        sessionId: SESSION,
        currentRequirementId: { approvalId: "a-2", sourceIndex: 1 },
        availableChoices: shellApproval({ approvalId: "a-2", turnId: turn.turnId })
          .availableChoices,
        subject,
        change: { kind: "stageResolved" },
      });
      const resolvedFirst = yield* nextEvent((event) => event.type === "request.resolved");
      expect(resolvedFirst.requestId).toBe(first.requestId);
      const second = yield* nextEvent((event) => event.type === "request.opened");
      expect(second.requestId).not.toBe(first.requestId);
      expect(second.type === "request.opened" && second.payload.detail).toBe(
        "Step 2 of 2: make install",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("approves file writes inside the workspace itself under auto-accept edits", () =>
    Effect.gen(function* () {
      const { hosts, nextEvent, start, send } = yield* setup();
      const cwd = yield* start("auto-accept-edits");
      const turn = yield* send("edit");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      const write = (approvalId: string, path: string) => ({
        ...shellApproval({ approvalId, turnId: turn.turnId }),
        toolName: "edit_file",
        subject: { kind: "fileAccess", access: "write", path },
      });
      yield* host.notify("approval/requested", write("a-in", join(cwd, "src", "app.ts")));
      yield* host.notify("approval/requested", write("a-out", join(tmpdir(), "elsewhere.txt")));
      const opened = yield* nextEvent((event) => event.type === "request.opened");
      expect(opened.type === "request.opened" && opened.payload.detail).toBe(
        join(tmpdir(), "elsewhere.txt"),
      );
      const decided = host.calls.filter((call) => call.method === "approval/decide");
      expect(decided.map((call) => [call.params.approvalId, call.params.choiceId])).toEqual([
        ["a-in", "c-once"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("names a subagent by its child session from its first row", () =>
    Effect.gen(function* () {
      const { hosts, nextEvent, start, send } = yield* setup();
      yield* start();
      const turn = yield* send("review");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      // Muse 1.4.9 starts the item before its child session exists.
      const subagent = (revision: number, fields: Record<string, unknown>) =>
        host.notify(revision === 1 ? "item/started" : "item/updated", {
          sessionId: SESSION,
          item: {
            itemId: "sub-1",
            kind: "subagent",
            revision,
            status: "inProgress",
            turnId: turn.turnId,
            subagentId: "subagent-1",
            objective: "review tip.js",
            ...fields,
          },
        });
      yield* subagent(1, {});
      yield* subagent(2, { childSessionId: "child-1" });
      yield* subagent(3, { childSessionId: "child-1", status: "completed" });
      const named = new Set<string>();
      yield* nextEvent((event) => {
        if (event.type !== "subagent.metadata.updated") return false;
        if (event.payload.agentThreadId) named.add(event.payload.agentThreadId);
        return event.payload.status === "completed";
      });
      expect(named).toEqual(new Set(["child-1"]));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("stops one subagent left running past its turn, and nothing else", () =>
    Effect.gen(function* () {
      const { hosts, adapter, nextEvent, start, send, threadId } = yield* setup();
      yield* start();
      const turn = yield* send("research");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      const subagent = (revision: number, status: string) =>
        host.notify(revision === 1 ? "item/started" : "item/updated", {
          sessionId: SESSION,
          item: {
            itemId: "sub-bg",
            kind: "subagent",
            revision,
            status,
            turnId: turn.turnId,
            subagentId: "agent-bg",
            childSessionId: "child-bg",
            objective: "audit dependencies",
          },
        });
      yield* subagent(1, "inProgress");
      yield* host.notify("turn/completed", {
        sessionId: SESSION,
        turnId: turn.turnId,
        terminal: "completed",
      });
      // The turn ended with the subagent still at work: it is background work now.
      const started = yield* nextEvent((event) => event.type === "task.started");
      expect(started.payload).toMatchObject({ taskId: "sub-bg", stoppable: true });

      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("sub-bg"))).toBe(true);
      const methods = host.calls.map((call) => call.method);
      expect(host.calls.find((call) => call.method === "subagent/stop")?.params).toMatchObject({
        subagentId: "agent-bg",
      });
      expect(methods).not.toContain("task/stopAll");
      expect(methods).not.toContain("turn/interrupt");

      yield* subagent(2, "cancelled");
      const stopped = yield* nextEvent((event) => event.type === "task.completed");
      expect(stopped.payload).toMatchObject({ taskId: "sub-bg", status: "stopped" });
      expect(yield* adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make("sub-bg"))).toBe(
        false,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("says which command the thread waits on, until it is released or ends", () =>
    Effect.gen(function* () {
      const { hosts, adapter, nextEvent, start, send, threadId } = yield* setup();
      yield* start();
      const turn = yield* send("serve");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      const shell = (revision: number, status: string) =>
        host.notify(revision === 1 ? "item/started" : "item/updated", {
          sessionId: SESSION,
          item: {
            itemId: "shell-bg",
            kind: "toolCall",
            tool: "shell",
            revision,
            status,
            background: true,
            turnId: turn.turnId,
            args: JSON.stringify({ command: "npm run dev" }),
          },
        });
      const nextTasks = Effect.gen(function* () {
        const event = yield* nextEvent((entry) => entry.type === "task.snapshot.updated");
        return event.type === "task.snapshot.updated" ? event.payload.tasks : [];
      });
      yield* shell(1, "inProgress");
      const task = { taskId: "shell-bg", kind: "command", description: "npm run dev" };
      const [running] = yield* nextTasks;
      expect(running).toMatchObject(task);
      expect(running?.awaited).toBeUndefined();

      yield* adapter.releaseBackgroundCommands!(threadId);
      expect(yield* nextTasks).toMatchObject([{ ...task, awaited: false }]);

      yield* shell(2, "completed");
      expect(yield* nextTasks).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("stops the turn, its subagents and background work, and keeps their reports quiet", () =>
    Effect.gen(function* () {
      const { hosts, adapter, events, nextEvent, start, send, threadId } = yield* setup();
      yield* start();
      const turn = yield* send("research");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      yield* host.notify("item/started", {
        sessionId: SESSION,
        item: {
          itemId: "sub-1",
          kind: "subagent",
          revision: 1,
          status: "inProgress",
          turnId: turn.turnId,
          subagentId: "agent-1",
          childSessionId: "child-1",
          objective: "look around",
        },
      });
      yield* nextEvent((event) => event.type === "subagent.metadata.updated");
      const stopping = yield* adapter.interruptTurn(threadId, turn.turnId).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* host.notify("turn/completed", {
        sessionId: SESSION,
        turnId: turn.turnId,
        terminal: "cancelled",
      });
      const completed = yield* nextEvent((event) => event.type === "turn.completed");
      expect(completed.type === "turn.completed" && completed.payload.state).toBe("interrupted");
      yield* Fiber.join(stopping);
      const methods = host.calls.map((call) => call.method);
      expect(methods).toEqual(
        expect.arrayContaining(["subagent/stop", "task/stopAll", "turn/interrupt"]),
      );
      // The stopped subagent's report would start a turn of Muse's own: it is withdrawn.
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: "muse-wake-1" });
      yield* Effect.sleep(Duration.millis(50));
      expect(
        host.calls.some(
          (call) => call.method === "turn/interrupt" && call.params.turnId === "muse-wake-1",
        ),
      ).toBe(true);
      const started = yield* Queue.clear(events);
      expect(started.some((event) => event.type === "turn.started")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("forks natively, then reopens the copy with Threadlines' tools and access", () =>
    Effect.gen(function* () {
      const FORK = "01a14000-0000-7000-8000-0000000000f0";
      const { hosts, adapter, threadId } = yield* setup({
        responder: (call) =>
          call.method === "session/fork"
            ? {
                // A fork keeps the source's profile until it is reopened.
                session: {
                  sessionId: FORK,
                  approvalMode: { mode: "promptUnmatched" },
                  permissionState: { profileId: ":unrestricted" },
                },
                viewCursor: "v4:1",
                history: { mode: "none", noneReason: "excluded", items: null },
                pendingRequests: [],
              }
            : undefined,
      });
      const session = yield* adapter.startSession({
        threadId,
        cwd: workspace(),
        runtimeMode: "approval-required",
        forkFrom: { providerThreadId: SESSION, lastTurnId: "turn-3" },
      });

      expect(session.resumeCursor).toMatchObject({ sessionId: FORK });
      expect(hosts).toHaveLength(2);
      const fork = hosts[0]!.calls.find((call) => call.method === "session/fork")!;
      expect(fork.params).toMatchObject({ sessionId: SESSION, cutPoint: { lastTurnId: "turn-3" } });
      expect(yield* hosts[0]!.closed).toBe(true);
      const reopen = hosts[1]!.calls.find((call) => call.method === "session/resume")!;
      expect(reopen.params).toMatchObject({ sessionId: FORK, permissionProfile: ":ask-me" });
      expect(Object.keys((reopen.params.config as { mcpServers: object }).mcpServers)).toContain(
        "threadlines_browser",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("recycles a host that ignores Stop before the next message starts on it", () =>
    Effect.gen(function* () {
      const { hosts, adapter, events, start, send, threadId } = yield* setup();
      yield* start();
      const turn = yield* send("research");
      const stuck = hosts[0]!;
      yield* stuck.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      yield* stuck.notify("item/started", {
        sessionId: SESSION,
        item: {
          itemId: "sub-1",
          kind: "subagent",
          revision: 1,
          status: "inProgress",
          turnId: turn.turnId,
          subagentId: "agent-1",
          objective: "look around",
        },
      });
      const stopping = yield* adapter.interruptTurn(threadId, turn.turnId).pipe(Effect.forkScoped);
      // Sent while the stop is pending: it waits for the stopped turn.
      const next = yield* send("next").pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      // Muse never confirms the stop.
      yield* TestClock.adjust(Duration.seconds(16));
      yield* Fiber.join(stopping);
      const nextTurn = yield* Fiber.join(next);

      expect(yield* stuck.closed).toBe(true);
      expect(hosts).toHaveLength(2);
      const startedOn = hosts[1]!.calls.find((call) => call.method === "turn/start");
      expect(startedOn?.params.commandId).toBe(nextTurn.turnId);
      expect(yield* hosts[1]!.closed).toBe(false);
      // The subagent died with the stuck host.
      const seen = yield* Queue.clear(events);
      expect(
        seen.some(
          (event) =>
            event.type === "task.completed" &&
            event.payload.taskId === "sub-1" &&
            event.payload.status === "stopped",
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "waits for background work before switching to plan mode, restarting or rewinding the host",
    () =>
      Effect.gen(function* () {
        const { adapter, threadId, hosts, nextEvent, start, send } = yield* setup({
          version: "1.5.0",
        });
        yield* start("full-access");
        const turn = yield* send("go");
        const host = hosts[0]!;
        yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
        yield* host.notify("item/started", {
          sessionId: SESSION,
          item: {
            itemId: "wf-1",
            kind: "workflow",
            revision: 1,
            status: "inProgress",
            turnId: turn.turnId,
            workflowRunId: "run-1",
            entryId: "review",
          },
        });
        yield* host.notify("turn/completed", {
          sessionId: SESSION,
          turnId: turn.turnId,
          terminal: "completed",
        });
        yield* nextEvent((event) => event.type === "turn.completed");
        expect(yield* adapter.rollbackThread(threadId, 1)).toEqual({
          threadId,
          turns: [{ id: turn.turnId, items: [] }],
          conversationRolledBack: false,
        });
        expect(host.calls.some((call) => call.method === "session/rewindPoints")).toBe(false);
        const refused = yield* send("plan it", "plan").pipe(Effect.flip);
        expect(refused.message).toContain("still finishing background work");
        // An access change restarts the session, and waits the same way.
        const restart = yield* start("approval-required").pipe(Effect.flip);
        expect(restart.message).toContain("still finishing background work");
        expect(hosts).toHaveLength(1);

        yield* host.notify("item/completed", {
          sessionId: SESSION,
          item: {
            itemId: "wf-1",
            kind: "workflow",
            revision: 2,
            status: "completed",
            turnId: turn.turnId,
            workflowRunId: "run-1",
            entryId: "review",
          },
        });
        yield* nextEvent((event) => event.type === "task.completed");
        const planTurn = yield* send("plan it", "plan");
        expect(hosts).toHaveLength(2);
        const planHost = hosts[1]!;
        expect(planHost.options.args).toEqual(
          expect.arrayContaining(["--disable-write", "--contributor-mode", "off"]),
        );
        expect(planHost.options.args).not.toContain("--disable-sandbox");
        const resume = planHost.calls.find((call) => call.method === "session/resume")!;
        expect(resume.params).toMatchObject({
          sessionId: SESSION,
          permissionProfile: ":read-only",
        });
        // Read-only answers the plan: the final message becomes the proposed plan.
        yield* planHost.notify("turn/started", { sessionId: SESSION, turnId: planTurn.turnId });
        yield* planHost.notify("item/completed", {
          sessionId: SESSION,
          item: {
            itemId: "plan-msg",
            kind: "agentMessage",
            revision: 1,
            status: "completed",
            turnId: planTurn.turnId,
            text: "1. Do the thing",
            messagePhase: "finalAnswer",
          },
        });
        yield* planHost.notify("turn/completed", {
          sessionId: SESSION,
          turnId: planTurn.turnId,
          terminal: "completed",
        });
        const proposed = yield* nextEvent((event) => event.type === "turn.proposed.completed");
        expect(proposed.type === "turn.proposed.completed" && proposed.payload.planMarkdown).toBe(
          "1. Do the thing",
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails the running turn and reports rewind unavailable after the host dies", () =>
    Effect.gen(function* () {
      const { adapter, threadId, hosts, nextEvent, start, send } = yield* setup();
      yield* start();
      const turn = yield* send("go");
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
      yield* host.exit({ kind: "crash", code: 101 });
      const completed = yield* nextEvent((event) => event.type === "turn.completed");
      expect(completed.type === "turn.completed" && completed.payload.state).toBe("failed");
      const exited = yield* nextEvent((event) => event.type === "session.exited");
      expect(exited.type === "session.exited" && exited.payload.exitKind).toBe("error");
      expect(yield* adapter.rollbackThread(threadId, 1)).toEqual({
        threadId,
        turns: [],
        conversationRolledBack: false,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("reads back the events a delivery gap dropped", () =>
    Effect.gen(function* () {
      let turnId = "";
      const { hosts, nextEvent, start, send } = yield* setup({
        responder: (call) =>
          call.method === "view/page"
            ? {
                events: [
                  {
                    method: "item/completed",
                    params: {
                      sessionId: SESSION,
                      viewCursor: "v4:9",
                      item: {
                        itemId: "msg-gap",
                        kind: "agentMessage",
                        revision: 2,
                        status: "completed",
                        turnId,
                        text: "recovered",
                      },
                    },
                  },
                ],
                nextCursor: null,
              }
            : undefined,
      });
      yield* start();
      const turn = yield* send("go");
      turnId = turn.turnId;
      const host = hosts[0]!;
      yield* host.notify("turn/started", { sessionId: SESSION, turnId });
      yield* host.notify("view/gap", { sessionId: SESSION, after: "v4:2", next: "v4:9" });
      const recovered = yield* nextEvent(
        (event) =>
          event.type === "item.completed" && event.payload.itemType === "assistant_message",
      );
      expect(recovered.type === "item.completed" && recovered.payload.detail).toBe("recovered");
      expect(host.calls.find((call) => call.method === "view/page")?.params).toMatchObject({
        cursor: "v4:2",
        direction: "forward",
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("says when the plan's usage limit stops a turn", () =>
    Effect.gen(function* () {
      const { hosts, nextEvent, start, send } = yield* setup();
      yield* start();
      const turn = yield* send("go");
      yield* hosts[0]!.notify("turn/completed", {
        sessionId: SESSION,
        turnId: turn.turnId,
        terminal: "failed",
        error: {
          kind: "modelError",
          message: "Subscription quota exhausted",
          retryable: false,
          quota: { limitKind: "tierLimit", resetsAtMs: Date.UTC(2026, 9, 16, 12) },
        },
      });
      const completed = yield* nextEvent((event) => event.type === "turn.completed");
      expect(completed.type === "turn.completed" && completed.payload.errorMessage).toContain(
        "usage limit is reached",
      );
      expect(completed.type === "turn.completed" && completed.payload.failureCategory).toBe(
        "rate_limit",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "sends the project's brief on a new conversation, and on a resume only when it changed",
    () =>
      Effect.gen(function* () {
        const brief = "Use pnpm here. Never touch the generated folder.";
        // Each start is a fresh adapter, as after a server restart.
        const firstTurn = (input: {
          readonly projectInstructions?: string;
          readonly resumeCursor?: unknown;
        }) =>
          Effect.gen(function* () {
            const { hosts, adapter, threadId } = yield* setup();
            yield* adapter.startSession({
              threadId,
              cwd: workspace(),
              runtimeMode: "approval-required",
              ...input,
            });
            const turn = yield* adapter.sendTurn({
              threadId,
              messageId: MessageId.make("message-hi"),
              input: "hi",
            });
            const turnStart = hosts.at(-1)!.calls.find((call) => call.method === "turn/start")!;
            const texts = (turnStart.params.input as ReadonlyArray<{ text?: string }>).map(
              (part) => part.text,
            );
            return { texts, cursor: turn.resumeCursor };
          });

        // After Threadlines' instructions, ahead of the user's words.
        const fresh = yield* firstTurn({ projectInstructions: brief });
        expect(fresh.texts).toHaveLength(3);
        expect(fresh.texts.slice(1)).toEqual([brief, "hi"]);

        const same = yield* firstTurn({ projectInstructions: brief, resumeCursor: fresh.cursor });
        expect(same.texts).toEqual(["hi"]);

        const changed = yield* firstTurn({
          projectInstructions: `${brief} Tests run with vp.`,
          resumeCursor: same.cursor,
        });
        expect(changed.texts).toEqual([`${brief} Tests run with vp.`, "hi"]);

        const cleared = yield* firstTurn({ resumeCursor: changed.cursor });
        expect(cleared.texts).toEqual([PROJECT_BRIEF_CLEARED_NOTE, "hi"]);

        // The note is said once.
        const after = yield* firstTurn({ resumeCursor: cleared.cursor });
        expect(after.texts).toEqual(["hi"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses to run on an API key unless per-use billing is allowed", () =>
    Effect.gen(function* () {
      const apiKey: Responder = (call) =>
        call.method === "account/read" ? { state: "apiKey", credentialRequired: true } : undefined;
      const refused = yield* setup({ responder: apiKey }).pipe(
        Effect.flatMap(({ start }) => start()),
        Effect.flip,
      );
      expect(refused.message).toContain("bills per use");
      const allowed = yield* setup({ responder: apiKey, allowApiKeyBilling: true });
      yield* allowed.start();
      expect(allowed.hosts[0]!.calls.some((call) => call.method === "session/start")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "deduplicates replayed text deltas after an equal-revision snapshot and still publishes non-shell tool output",
    () =>
      Effect.gen(function* () {
        const { hosts, events, nextEvent, start, send } = yield* setup();
        yield* start();
        const turn = yield* send("hi");
        const host = hosts[0]!;
        yield* host.notify("turn/started", { sessionId: SESSION, turnId: turn.turnId });
        yield* host.notify("item/started", {
          sessionId: SESSION,
          item: {
            itemId: "msg-gap",
            kind: "agentMessage",
            revision: 1,
            status: "inProgress",
            turnId: turn.turnId,
            text: "",
          },
        });
        yield* host.notify("item/delta", {
          sessionId: SESSION,
          itemId: "msg-gap",
          delta: "Hello",
          field: "text",
        });
        const first = yield* nextEvent((event) => event.type === "content.delta");
        expect(first.type === "content.delta" && first.payload.delta).toBe("Hello");

        // Equal-revision snapshot carries older prefix "He", followed by replayed "llo" and fresh "!".
        yield* host.notify("item/updated", {
          sessionId: SESSION,
          item: {
            itemId: "msg-gap",
            kind: "agentMessage",
            revision: 1,
            status: "inProgress",
            turnId: turn.turnId,
            text: "He",
          },
        });
        yield* host.notify("item/delta", {
          sessionId: SESSION,
          itemId: "msg-gap",
          delta: "llo",
          field: "text",
        });
        yield* host.notify("item/delta", {
          sessionId: SESSION,
          itemId: "msg-gap",
          delta: "!",
          field: "text",
        });
        const nextDelta = yield* nextEvent((event) => event.type === "content.delta");
        expect(nextDelta.type === "content.delta" && nextDelta.payload.delta).toBe("!");

        // Non-shell tool visibleOutput delta still emits live item.updated with data.result.
        yield* host.notify("item/started", {
          sessionId: SESSION,
          item: {
            itemId: "read-1",
            kind: "toolCall",
            toolName: "read_file",
            revision: 1,
            status: "inProgress",
            turnId: turn.turnId,
            args: JSON.stringify({ path: "README.md" }),
          },
        });
        yield* nextEvent((event) => event.type === "item.started" && event.itemId === "read-1");
        yield* Queue.clear(events);
        yield* host.notify("item/delta", {
          sessionId: SESSION,
          itemId: "read-1",
          delta: "line 1\n",
          field: "visibleOutput",
        });
        const updated = yield* nextEvent(
          (event) => event.type === "item.updated" && event.itemId === "read-1",
        );
        expect(updated.type === "item.updated" && updated.payload.data).toMatchObject({
          result: "line 1\n",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "boots fresh Plan sessions directly as a plan host and adopts a matching standby host",
    () =>
      Effect.gen(function* () {
        const { hosts, adapter, threadId } = yield* setup();
        const cwd = workspace();

        // Standby warm-up pre-starts one plan host without creating a session.
        yield* adapter.warmUpStandby!({
          threadId,
          cwd,
          runtimeMode: "full-access",
          interactionMode: "plan",
        });
        yield* TestClock.adjust(Duration.millis(10));
        expect(hosts).toHaveLength(1);
        expect(hosts[0]!.calls.some((call) => call.method === "session/start")).toBe(false);

        // Matching startSession adopts that standby host directly (no second spawn).
        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          interactionMode: "plan",
        });
        expect(hosts).toHaveLength(1);
        expect(hosts[0]!.calls.some((call) => call.method === "session/start")).toBe(true);

        // Sending a Plan turn does not trigger a host restart either.
        yield* adapter.sendTurn({
          threadId,
          messageId: MessageId.make("msg-plan-1"),
          input: "make a plan",
          interactionMode: "plan",
        });
        expect(hosts).toHaveLength(1);

        // stopSession discards an unadopted standby host too.
        yield* adapter.stopSession(threadId);
        yield* adapter.warmUpStandby!({
          threadId,
          cwd,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* TestClock.adjust(Duration.millis(10));
        expect(hosts).toHaveLength(2);
        yield* adapter.stopSession(threadId);
        yield* adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        expect(hosts).toHaveLength(3);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("adopts a standby host when cwd is accessed through a symlink", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return;
      const { hosts, adapter, threadId } = yield* setup();
      const targetCwd = workspace();
      const linkParent = mkdtempSync(join(tmpdir(), "muse-link-"));
      const symlinkCwd = join(linkParent, "workspace-link");
      symlinkSync(targetCwd, symlinkCwd, "dir");

      yield* adapter.warmUpStandby!({
        threadId,
        cwd: symlinkCwd,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust(Duration.millis(10));
      expect(hosts).toHaveLength(1);

      yield* adapter.startSession({
        threadId,
        cwd: symlinkCwd,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      expect(hosts).toHaveLength(1);
      expect(hosts[0]!.calls.some((call) => call.method === "session/start")).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "pools standby hosts across threads and worktrees, tracks only the adopting thread in process ledger, and keeps relative binary paths per-cwd",
    () =>
      Effect.gen(function* () {
        const stopped = yield* Deferred.make<void>();
        const agent: TestAgentProcess = {
          pid: 42_001,
          shellPid: 42_002,
          exited: Deferred.await(stopped),
          stop: Deferred.succeed(stopped, undefined).pipe(Effect.asVoid),
        };
        const { hosts, adapter } = yield* setup({ agent });
        const repoA = workspace();
        const repoB = workspace();
        const warmingThread = ThreadId.make("muse-pool-warmer");
        const adoptingThread = ThreadId.make("muse-pool-adopter");

        // Warm without cwd (worktree draft / project pool) and adopt in repoB on another thread.
        yield* adapter.warmUpStandby!({
          threadId: warmingThread,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* TestClock.adjust(Duration.millis(10));
        expect(hosts).toHaveLength(1);
        // Unadopted pooled standby is not yet bound to any thread in the process ledger.
        expect(yield* adapter.listProcesses!()).toEqual([]);

        yield* adapter.startSession({
          threadId: adoptingThread,
          cwd: repoB,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        expect(hosts).toHaveLength(1);
        expect(hosts[0]!.calls.some((call) => call.method === "session/start")).toBe(true);
        const startCall = hosts[0]!.calls.find((call) => call.method === "session/start");
        expect(startCall?.params.workspaceRoot).toBe(museWorkspaceRoot(repoB));
        // Only the adopting thread owns the process ledger entry.
        expect(
          (yield* adapter.listProcesses!()).map((owner) =>
            owner.kind === "thread" ? owner.threadId : undefined,
          ),
        ).toEqual([adoptingThread]);

        // Relative binary path downgrades to per-cwd pooling: warming repoA does not adopt in repoB.
        const relative = yield* setup({ binaryPath: "./bin/muse" });
        yield* relative.adapter.warmUpStandby!({
          threadId: warmingThread,
          cwd: repoA,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* TestClock.adjust(Duration.millis(10));
        expect(relative.hosts).toHaveLength(1);

        yield* relative.adapter.startSession({
          threadId: adoptingThread,
          cwd: repoB,
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        expect(relative.hosts).toHaveLength(2);

        // releaseCwdCache closes the relative-binary pooled host still sitting ready for repoA.
        expect(yield* relative.hosts[0]!.closed).toBe(false);
        yield* relative.adapter.releaseCwdCache!(repoA);
        expect(yield* relative.hosts[0]!.closed).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "records Muse tokenUsage deltas once per viewCursor and ignores contextUsage updates",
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
        const { hosts, start, send, nextEvent } = yield* setup({
          responder: (call) =>
            call.method === "view/page"
              ? {
                  events: [
                    // Overlapping replayed tokenUsage with the same viewCursor must not double-count.
                    {
                      method: "session/tokenUsage",
                      params: {
                        sessionId: SESSION,
                        viewCursor: "cursor-1",
                        modelId: "muse-spark-1.3",
                        promptTokens: 500,
                        usage: {
                          inputTokens: 500,
                          cacheReadTokens: 200,
                          cacheWriteTokens: 50,
                          outputTokens: 120,
                          reasoningTokens: 30,
                        },
                      },
                    },
                    // New missed tokenUsage recovered from the gap must be counted once.
                    {
                      method: "session/tokenUsage",
                      params: {
                        sessionId: SESSION,
                        viewCursor: "cursor-2",
                        modelId: "muse-spark-1.3",
                        promptTokens: 300,
                        usage: {
                          inputTokens: 300,
                          cachedTokens: 100,
                          outputTokens: 40,
                        },
                      },
                    },
                  ],
                  nextCursor: "cursor-2",
                }
              : undefined,
        });
        yield* start();
        const turn = yield* send("count tokens");
        const host = hosts[0]!;

        // Live contextUsage snapshot must NOT be counted as processed tokens.
        yield* host.notify("session/contextUsage", {
          sessionId: SESSION,
          usedTokens: 9_000,
          windowTokens: 128_000,
        });

        // Live tokenUsage with cursor-1.
        yield* host.notify("session/tokenUsage", {
          sessionId: SESSION,
          turnId: turn.turnId,
          viewCursor: "cursor-1",
          modelId: "muse-spark-1.3",
          promptTokens: 500,
          usage: {
            inputTokens: 500,
            cacheReadTokens: 200,
            cacheWriteTokens: 50,
            outputTokens: 120,
            reasoningTokens: 30,
          },
        });
        yield* nextEvent((event) => event.type === "thread.token-usage.updated");

        // Trigger gap recovery which replays cursor-1 and adds cursor-2.
        yield* host.notify("view/gap", {
          sessionId: SESSION,
          after: "cursor-0",
          next: "cursor-2",
        });
        yield* nextEvent((event) => event.type === "thread.token-usage.updated");
        yield* nextEvent((event) => event.type === "thread.token-usage.updated");

        // Subagent item cumulative usage deltas + workflow child usage (never folded into session/tokenUsage).
        yield* host.notify("item/updated", {
          sessionId: SESSION,
          item: {
            itemId: "sub-1",
            kind: "subagent",
            revision: 1,
            status: "inProgress",
            turnId: turn.turnId,
            childSessionId: "child-session-1",
            usage: { inputTokens: 150, cacheReadTokens: 50, outputTokens: 25 },
          },
        });
        yield* host.notify("item/completed", {
          sessionId: SESSION,
          item: {
            itemId: "sub-1",
            kind: "subagent",
            revision: 2,
            status: "completed",
            turnId: turn.turnId,
            childSessionId: "child-session-1",
            usage: { inputTokens: 250, cacheReadTokens: 100, outputTokens: 45 },
          },
        });
        yield* host.notify("item/completed", {
          sessionId: SESSION,
          item: {
            itemId: "wf-1",
            kind: "workflow",
            revision: 1,
            status: "completed",
            turnId: turn.turnId,
            workflowRunId: "wf-run-1",
            children: [
              {
                childId: "worker-1",
                attempt: 1,
                status: "completed",
                modelId: "muse-wonder-1.0",
                usage: { inputTokens: 400, cacheReadTokens: 150, outputTokens: 60 },
              },
            ],
          },
        });
        yield* nextEvent((event) => event.type === "item.completed");
        yield* nextEvent((event) => event.type === "item.completed");

        expect(recorded).toEqual([
          {
            provider: "muse",
            model: "muse-spark-1.3",
            totals: {
              uncachedInputTokens: 250,
              cachedInputTokens: 200,
              cacheCreationTokens: 50,
              outputTokens: 120,
              reasoningTokens: 30,
            },
          },
          {
            provider: "muse",
            model: "muse-spark-1.3",
            totals: {
              uncachedInputTokens: 200,
              cachedInputTokens: 100,
              cacheCreationTokens: 0,
              outputTokens: 40,
              reasoningTokens: 0,
            },
          },
          {
            provider: "muse",
            model: undefined,
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 50,
              cacheCreationTokens: 0,
              outputTokens: 25,
              reasoningTokens: 0,
            },
          },
          {
            provider: "muse",
            model: undefined,
            totals: {
              uncachedInputTokens: 50,
              cachedInputTokens: 50,
              cacheCreationTokens: 0,
              outputTokens: 20,
              reasoningTokens: 0,
            },
          },
          {
            provider: "muse",
            model: "muse-wonder-1.0",
            totals: {
              uncachedInputTokens: 250,
              cachedInputTokens: 150,
              cacheCreationTokens: 0,
              outputTokens: 60,
              reasoningTokens: 0,
            },
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(testLayer, telemetryLayer)));
    },
  );
});
