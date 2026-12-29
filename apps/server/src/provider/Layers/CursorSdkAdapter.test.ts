import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ApprovalRequestId,
  CursorSettings,
  MessageId,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  RuntimeTaskId,
  ThreadId,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { NodeServices } from "@effect/platform-node";
import { afterEach, describe, expect, it } from "vitest";

import { ServerConfig } from "../../config.ts";
import { AnalyticsService } from "../../telemetry/Services/AnalyticsService.ts";
import {
  makeTokenUsageTelemetryLayer,
  PROVIDER_TOKENS_PROCESSED_EVENT,
  TokenUsageTelemetry,
} from "../../telemetry/TokenUsageTelemetry.ts";
import { makeCursorSdkTextGeneration } from "../../textGeneration/CursorSdkTextGeneration.ts";
import { makeCursorSdkAuthFlows } from "../cursorSdk/CursorSdkAuth.ts";
import {
  makeCursorSdkResumeCursor,
  parseCursorSdkResumeCursor,
} from "../cursorSdk/CursorSdkCursor.ts";
import { cursorSdkInstancePaths } from "../cursorSdk/CursorSdkPaths.ts";
import type {
  CursorSdkMethod,
  CursorSdkModelListItem,
  CursorSdkRequestMap,
  CursorSdkToolApprovalRequest,
  CursorSdkWorkerEvent,
} from "../cursorSdk/CursorSdkProtocol.ts";
import {
  CursorSdkWorkerError,
  type CursorSdkWorkerClientShape,
} from "../cursorSdk/CursorSdkWorkerClient.ts";
import type { UsageLedgerEntry } from "../../usage/usageLedger.ts";
import {
  cursorAuth,
  cursorPresentation,
  isCursorScheduledProbeDue,
} from "../Drivers/CursorDriver.ts";
import {
  classifyWireErrorCategory,
  cursorSdkUsageLimitFromError,
  extractTurnCostUsdFromAgentUsage,
  isCursorSdkPlanUsageLimitError,
  makeCursorSdkAdapter,
  runtimeModeToSdkFlags,
} from "./CursorSdkAdapter.ts";

const decodeCursorSettings = Schema.decodeSync(CursorSettings);
const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFS.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFS.rm(dir, { recursive: true, force: true })),
  );
});

interface RecordedWorkerCall {
  readonly method: CursorSdkMethod;
  readonly params: unknown;
}

function makeFakeWorker(handlers: {
  readonly onRequest?: <M extends CursorSdkMethod>(
    method: M,
    params: CursorSdkRequestMap[M]["params"],
    emit: (event: CursorSdkWorkerEvent) => void,
    requestId: string,
  ) => Effect.Effect<CursorSdkRequestMap[M]["result"], CursorSdkWorkerError>;
  readonly pid?: number | undefined;
}) {
  return Effect.gen(function* () {
    const pubsub = yield* Effect.acquireRelease(
      PubSub.unbounded<CursorSdkWorkerEvent>(),
      PubSub.shutdown,
    );
    const calls: Array<RecordedWorkerCall> = [];
    let reqCounter = 0;
    let currentPid = handlers.pid;
    let leaseCount = 0;
    const emit = (event: CursorSdkWorkerEvent) => {
      PubSub.publishUnsafe(pubsub, event);
    };

    const client: CursorSdkWorkerClientShape = {
      request: (method, params, options) => {
        const requestId = `mock_${++reqCounter}`;
        calls.push({ method, params });
        options?.onRequestId?.(requestId);
        if (handlers.onRequest) {
          return handlers.onRequest(method, params, emit, requestId);
        }
        return Effect.fail(
          new CursorSdkWorkerError({ method, message: `Unhandled mock method ${method}` }),
        );
      },
      lease: Effect.acquireRelease(
        Effect.sync(() => {
          leaseCount += 1;
        }),
        () =>
          Effect.sync(() => {
            leaseCount = Math.max(0, leaseCount - 1);
          }),
      ),
      withProbe: (use) => Effect.scoped(use),
      isRunning: Effect.sync(() => currentPid !== undefined),
      pid: Effect.sync(() => currentPid),
      restart: Effect.sync(() => {
        currentPid = undefined;
      }),
      get events() {
        return Stream.fromPubSub(pubsub);
      },
      get subscribeEvents() {
        return PubSub.subscribe(pubsub);
      },
    };
    return {
      client,
      calls,
      emit,
      activeLeases: () => leaseCount,
      setPid: (pid: number | undefined) => {
        currentPid = pid;
      },
    };
  });
}

const CATALOG: ReadonlyArray<CursorSdkModelListItem> = [
  { id: "default", displayName: "Auto", aliases: ["auto"] },
  {
    id: "gpt-5.4",
    displayName: "GPT 5.4",
    parameters: [
      {
        id: "effort",
        displayName: "Reasoning",
        values: [
          { value: "low", displayName: "Low" },
          { value: "high", displayName: "High" },
        ],
      },
    ],
  },
];

describe("Grok Build tool approvals and URL prompts", () => {
  it("only offers Supervised when the installed or next SDK supports it", () => {
    const supported = ["approval-required", "auto", "full-access"];
    expect(cursorPresentation(undefined).supportedRuntimeModes).toEqual(supported);
    for (const version of ["1.5.4", "1.6.0-beta.1", "invalid"]) {
      expect(cursorPresentation(version).supportedRuntimeModes).toEqual(["auto", "full-access"]);
    }
    const smart = { autoReview: true, sandboxEnabled: process.platform !== "win32" };
    for (const version of ["1.5.4", undefined]) {
      expect(runtimeModeToSdkFlags("approval-required", version)).toEqual({
        ...smart,
        toolApprovalEnabled: false,
      });
      expect(runtimeModeToSdkFlags("auto", version)).toEqual({
        ...smart,
        toolApprovalEnabled: false,
      });
    }
    for (const version of ["1.6.0", "1.10.0", "2.0.0"]) {
      expect(cursorPresentation(version).supportedRuntimeModes).toEqual(supported);
      expect(runtimeModeToSdkFlags("auto", version)).toEqual({
        ...smart,
        toolApprovalEnabled: true,
      });
      const supervised = { autoReview: false, sandboxEnabled: false, toolApprovalEnabled: true };
      expect(runtimeModeToSdkFlags("approval-required", version)).toEqual(supervised);
      expect(runtimeModeToSdkFlags("auto-accept-edits", version)).toEqual(supervised);
      expect(runtimeModeToSdkFlags("full-access", version)).toEqual({
        ...supervised,
        toolApprovalEnabled: false,
      });
    }
  });

  const elicitation = {
    serverName: "calendar",
    toolCallId: "call",
    toolName: "list",
    mode: "url" as const,
    elicitationId: "server-id",
    host: "example.org",
    url: "https://example.org/login",
    message: "Sign in",
  };
  const start = (
    cwd: string,
    runtimeMode: "approval-required" | "full-access" = "approval-required",
  ) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("approval-thread");
      const run = { sessionKey: threadId, runId: "run" };
      let runNumber = 0;
      const releaseReply = yield* Deferred.make<void>();
      let failReply = true;
      const worker = yield* makeFakeWorker({
        pid: 12345,
        onRequest: (method, params, emit) => {
          if (method === "agent.create") return Effect.succeed({ agentId: "agent" } as never);
          if (method === "agent.rewind") return Effect.succeed({ rolledBack: true } as never);
          if (method === "agent.resume")
            return Effect.succeed({ resumed: true, agentId: "agent" } as never);
          if (method === "agent.send") {
            run.runId = "run-" + ++runNumber;
            if (runtimeMode === "full-access") {
              emit({
                ...run,
                type: "run.elicitation_request",
                elicitationRequestId: "early",
                request: elicitation,
              });
              return Effect.yieldNow.pipe(Effect.as({ runId: run.runId } as never));
            }
            if (runNumber > 1) return Effect.succeed({ runId: run.runId } as never);
            emit({
              ...run,
              type: "run.delta",
              update: {
                type: "tool-call-started",
                callId: "call",
                toolCall: { type: "shell", args: { command: "pwd" } },
              },
            });
            emit({
              ...run,
              type: "run.approval_request",
              approvalId: "early",
              request: {
                kind: "shell",
                command: "pwd",
                workingDirectory: cwd,
                reason: "Check directory",
                toolCallId: "call",
              },
            });
            return Effect.yieldNow.pipe(Effect.as({ runId: run.runId } as never));
          }
          if (method === "agent.approval.respond" || method === "agent.elicitation.respond") {
            const id =
              method === "agent.approval.respond"
                ? (params as CursorSdkRequestMap["agent.approval.respond"]["params"]).approvalId
                : (params as CursorSdkRequestMap["agent.elicitation.respond"]["params"])
                    .elicitationRequestId;
            if (id === "retry" && failReply) {
              failReply = false;
              return Deferred.await(releaseReply).pipe(
                Effect.andThen(
                  Effect.fail(new CursorSdkWorkerError({ method, message: "Timed out" })),
                ),
              );
            }
            return Effect.succeed({ resolved: id !== "stale" } as never);
          }
          return Effect.succeed({} as never);
        },
      });
      const adapter = yield* makeCursorSdkAdapter({
        instanceId: ProviderInstanceId.make("cursor"),
        settings: decodeCursorSettings({ enabled: true }),
        worker: worker.client,
        catalog: () => CATALOG,
        sdkVersion: () => "1.6.0",
      });
      const queue = yield* Queue.unbounded<ProviderRuntimeEvent>();
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => Queue.offer(queue, event)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const next = <T extends ProviderRuntimeEvent["type"]>(type: T) =>
        Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(queue);
            if (event.type === type) return event as Extract<ProviderRuntimeEvent, { type: T }>;
            expect(event.type).not.toMatch(/^(request|user-input)[.]/);
          }
        }).pipe(Effect.timeout("2 seconds"));
      const { attachmentsDir } = yield* ServerConfig;
      const path = NodePath.join(attachmentsDir, "staged.txt");
      yield* Effect.promise(async () => {
        await NodeFS.mkdir(attachmentsDir, { recursive: true });
        await NodeFS.writeFile(path, "notes");
      });
      yield* adapter.startSession({ threadId, cwd, runtimeMode });
      expect(worker.calls.find((c) => c.method === "agent.create")?.params).toMatchObject({
        autoReview: false,
        sandboxEnabled: false,
        toolApprovalEnabled: runtimeMode === "approval-required",
      });
      yield* adapter.sendTurn({
        threadId,
        input: "test",
        attachments: [
          {
            type: "file",
            kind: "text",
            id: "staged",
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
          },
        ],
      });
      const ask = (approvalId: string, request: CursorSdkToolApprovalRequest) =>
        worker.emit({ ...run, type: "run.approval_request", approvalId, request });
      const reply = (requestId: string, decision: ProviderApprovalDecision) =>
        adapter.respondToRequest(threadId, ApprovalRequestId.make(requestId), decision);
      return { adapter, worker, threadId, run, next, path, ask, reply, releaseReply };
    });

  const testLayer = (dir: string) =>
    ServerConfig.layerTest(dir, { prefix: "cursor-approvals-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );

  it("routes early URL prompts in Full Access and declines unsafe links", async () => {
    const cwd = await makeTempDir("cursor-url-");
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worker, adapter, threadId, run, next } = yield* start(cwd, "full-access");
        const replies = () =>
          worker.calls.filter((c) => c.method === "agent.elicitation.respond").map((c) => c.params);
        const ask = (id: string, url = elicitation.url) =>
          worker.emit({
            ...run,
            type: "run.elicitation_request",
            elicitationRequestId: id,
            request: { ...elicitation, url },
          });
        ask("unsafe", "file:///etc/passwd");
        ask("second");
        ask("third");
        const prompts = yield* Effect.forEach(["early", "second", "third"], (id) =>
          Effect.gen(function* () {
            const opened = yield* next("user-input.requested");
            expect(opened).toMatchObject({
              requestId: id,
              payload: {
                questions: [],
                isBlocking: true,
                elicitation: {
                  mode: "url",
                  serverName: "calendar",
                  message: "Sign in",
                  url: elicitation.url,
                },
              },
            });
            expect(opened.turnId).toBeDefined();
            return opened;
          }),
        );
        for (const [opened, action] of [
          [prompts[2]!, "cancel"],
          [prompts[0]!, "accept"],
          [prompts[1]!, "decline"],
        ] as const) {
          const id = opened.requestId!;
          const answers = action === "cancel" ? {} : { action };
          yield* adapter.respondToUserInput(threadId, ApprovalRequestId.make(id), answers);
          expect(replies()).toContainEqual({
            sessionKey: threadId,
            elicitationRequestId: id,
            response: { action },
          });
          expect(yield* next("user-input.resolved")).toMatchObject({
            requestId: id,
            turnId: opened.turnId,
            payload: { answers },
          });
        }
        expect(replies()).toContainEqual({
          sessionKey: threadId,
          elicitationRequestId: "unsafe",
          response: { action: "decline" },
        });
        expect(replies()).toHaveLength(4);
      }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
    );
  });

  it("keeps URL prompts retryable after invalid, overlapping and failed responses", async () => {
    const cwd = await makeTempDir("cursor-url-retry-");
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worker, adapter, threadId, run, next, releaseReply } = yield* start(
          cwd,
          "full-access",
        );
        const reply = (id: string, action: string) =>
          adapter.respondToUserInput(threadId, ApprovalRequestId.make(id), { action });
        yield* next("user-input.requested");
        yield* reply("early", "cancel");
        yield* next("user-input.resolved");
        worker.emit({
          ...run,
          type: "run.elicitation_request",
          elicitationRequestId: "retry",
          request: elicitation,
        });
        yield* next("user-input.requested");
        expect(yield* reply("retry", "bad").pipe(Effect.flip)).toMatchObject({
          detail: "Choose Accept, Decline, or Cancel.",
        });
        const first = yield* reply("retry", "accept").pipe(
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
        expect(yield* reply("retry", "decline").pipe(Effect.flip)).toMatchObject({
          detail: expect.stringContaining("already being sent"),
        });
        yield* Deferred.succeed(releaseReply, undefined);
        expect(yield* Fiber.join(first)).toMatchObject({ detail: "Timed out" });
        yield* reply("retry", "decline");
        expect(yield* next("user-input.resolved")).toMatchObject({
          requestId: "retry",
          payload: { answers: { action: "decline" } },
        });
        expect(worker.calls.filter((c) => c.method === "agent.elicitation.respond")).toHaveLength(
          3,
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
    );
  });

  it.each(["abort", "complete", "stop", "exit", "interrupt", "stale"])(
    "closes URL prompts on %s",
    async (action) => {
      const cwd = await makeTempDir("cursor-url-close-");
      await Effect.runPromise(
        Effect.gen(function* () {
          const { worker, adapter, threadId, run, next } = yield* start(cwd, "full-access");
          const reply = (id: string) =>
            adapter.respondToUserInput(threadId, ApprovalRequestId.make(id), { action: "accept" });
          let id = (yield* next("user-input.requested")).requestId!;
          switch (action) {
            case "abort":
              worker.emit({ ...run, type: "run.elicitation_aborted", elicitationRequestId: id });
              break;
            case "complete":
              worker.emit({ ...run, type: "run.completed", status: "finished" });
              break;
            case "stop":
              yield* adapter.stopSession(threadId);
              break;
            case "exit":
              worker.emit({ type: "worker.exited", detail: "Exited" });
              break;
            case "interrupt":
              yield* adapter.interruptTurn(threadId);
              worker.emit({
                ...run,
                type: "run.elicitation_request",
                elicitationRequestId: "late",
                request: elicitation,
              });
              worker.emit({ ...run, type: "run.completed", status: "cancelled" });
              break;
            case "stale":
              yield* reply(id);
              yield* next("user-input.resolved");
              worker.emit({
                ...run,
                type: "run.elicitation_request",
                elicitationRequestId: "stale",
                request: elicitation,
              });
              id = (yield* next("user-input.requested")).requestId!;
              expect(yield* reply(id).pipe(Effect.flip)).toMatchObject({
                detail: "Unknown pending user-input request: stale",
              });
              break;
          }
          expect(yield* next("user-input.resolved")).toMatchObject({
            requestId: id,
            payload: {
              answers: {},
              reason:
                action === "abort" || action === "interrupt"
                  ? "turn-interrupted"
                  : "session-stopped",
            },
          });
          expect(yield* reply(id).pipe(Effect.flip)).toMatchObject({
            detail: "Unknown pending user-input request: " + id,
          });
          if (action === "interrupt") {
            yield* next("turn.completed");
            expect(
              worker.calls.find((c) => c.method === "agent.elicitation.respond")?.params,
            ).toMatchObject({ elicitationRequestId: "late", response: { action: "cancel" } });
          }
        }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
      );
    },
  );

  it("ends a subagent the run left open, so it does not read as running", async () => {
    const cwd = await makeTempDir("cursor-open-task-");
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worker, run, next } = yield* start(cwd, "full-access");
        yield* next("user-input.requested");
        worker.emit({
          ...run,
          type: "run.delta",
          update: {
            type: "tool-call-started",
            callId: "agent-call",
            toolCall: { type: "task", args: { description: "Audit deps" } },
          },
        });
        yield* next("task.started");
        worker.emit({ ...run, type: "run.elicitation_aborted", elicitationRequestId: "early" });
        yield* next("user-input.resolved");
        worker.emit({ ...run, type: "run.completed", status: "cancelled" });
        expect((yield* next("task.completed")).payload).toMatchObject({
          taskId: "agent-call",
          status: "stopped",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
    );
  });

  it("links early approvals, passes decisions once and limits automatic grants to attached servers and files", async () => {
    const cwd = await makeTempDir("cursor-approval-");
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worker, run, next, path, ask, reply } = yield* start(cwd);
        const responses = () =>
          worker.calls.filter((c) => c.method === "agent.approval.respond").map((c) => c.params);
        const check = (
          approvalId: string,
          requestType: string,
          detail: string,
          decision: ProviderApprovalDecision,
          expected: unknown,
        ) =>
          Effect.gen(function* () {
            const event = yield* next("request.opened");
            expect(event.payload).toMatchObject({
              requestType,
              detail,
              availableDecisions: ["accept", "decline", "cancel"],
            });
            expect(event.requestId).toBeTruthy();
            yield* reply(event.requestId!, decision);
            expect(responses().at(-1)).toEqual({
              sessionKey: run.sessionKey,
              approvalId,
              decision: expected,
            });
            expect(yield* next("request.resolved")).toMatchObject({
              requestId: event.requestId,
              payload: { requestType, decision },
            });
            return event;
          });
        const approved = { kind: "approved" };
        const rejected = { kind: "rejected", reason: "Rejected by user." };
        const shell = yield* check(
          "early",
          "command_execution_approval",
          "pwd",
          "accept",
          approved,
        );
        expect(shell).toMatchObject({
          itemId: "call",
          payload: {
            reason: "Check directory",
            args: { kind: "shell", cwd, workingDirectory: cwd, command: "pwd" },
          },
        });
        expect(yield* reply(shell.requestId!, "accept").pipe(Effect.flip)).toMatchObject({
          detail: expect.stringContaining("Unknown pending approval request"),
        });
        const long = `echo ${"a".repeat(3_000)} | sh`;
        ask("long", { kind: "shell", command: long, workingDirectory: cwd });
        yield* check("long", "command_execution_approval", long, "decline", rejected);
        const mcp = { kind: "mcp", toolName: "query", args: { key: "value" } } as const;
        ask("browser", { ...mcp, serverName: "threadlines_browser" });
        ask("file", { kind: "read", path });
        ask("external", { ...mcp, serverName: "other" });
        const external = yield* check(
          "external",
          "dynamic_tool_call",
          "other/query",
          "decline",
          rejected,
        );
        expect(external.payload.args).toMatchObject({
          toolName: "other/query",
          tool: "query",
          input: mcp.args,
        });
        expect(responses().slice(2, 4)).toEqual(
          ["browser", "file"].map((approvalId) => ({
            sessionKey: run.sessionKey,
            approvalId,
            decision: approved,
          })),
        );
        ask("unattached", { ...mcp, serverName: "threadlines_device" });
        yield* check(
          "unattached",
          "dynamic_tool_call",
          "threadlines_device/query",
          "decline",
          rejected,
        );
        const write = { kind: "write", path, isNewFile: true, diff: "+hello" } as const;
        ask("create", write);
        expect(
          (yield* check(
            "create",
            "file_change_approval",
            "Create " + path,
            "acceptForSession",
            approved,
          )).payload.args,
        ).toEqual(write);
        ask("edit", { ...write, isNewFile: false });
        yield* check("edit", "file_change_approval", "Edit " + path, "decline", rejected);
        ask("delete", { kind: "delete", path });
        yield* check("delete", "file_change_approval", "Delete " + path, "decline", rejected);
        yield* Effect.promise(async () => {
          await NodeFS.unlink(path);
          if (process.platform !== "win32") await NodeFS.symlink(cwd, path);
        });
        ask("read", { kind: "read", path });
        expect(
          (yield* check("read", "file_read_approval", path, "decline", rejected)).payload
            .blockedPath,
        ).toBe(path);
        ask("future", { kind: "unknown", original: { kind: "future" } });
        yield* check(
          "future",
          "permissions_approval",
          "Allow Grok Build to use future?",
          "cancel",
          { kind: "rejected", reason: "Cancelled by user.", interrupt: true },
        );
        ask("late", { kind: "delete", path });
        worker.emit({ ...run, type: "run.completed", status: "finished" });
        expect((yield* next("turn.completed")).payload.state).toBe("interrupted");
        expect(responses().at(-1)).toMatchObject({
          approvalId: "late",
          decision: { kind: "rejected" },
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
    );
  });

  it("writes each note between steps as its own message", async () => {
    const cwd = await makeTempDir("cursor-notes-");
    await Effect.runPromise(
      Effect.gen(function* () {
        const { worker, run, next, reply } = yield* start(cwd);
        yield* reply((yield* next("request.opened")).requestId!, "accept");
        yield* next("request.resolved");
        const update = (type: string, fields: object = {}) =>
          worker.emit({ ...run, type: "run.delta", update: { type, ...fields } });
        const step = (thought: string, note: string, callId: string) => {
          update("thinking-delta", { text: thought });
          update("thinking-completed");
          update("text-delta", { text: "\n" });
          update("text-delta", { text: note });
          const toolCall = { type: "shell", args: { command: "pwd" } };
          update("tool-call-started", { callId, toolCall });
          update("tool-call-completed", { callId, toolCall });
        };
        step("First.", "> Keep the lid open.", "one");
        step("Second.", "Part 1 is done.", "two");
        update("text-delta", { text: "All done." });
        worker.emit({ ...run, type: "run.completed", status: "finished", result: "All done." });

        const written: Array<unknown> = [];
        while (written.length < 5) {
          const { payload } = yield* next("item.completed");
          if (payload.itemType === "assistant_message" || payload.itemType === "reasoning") {
            written.push(payload.data);
          }
        }
        expect(written).toEqual([
          { summary: "First." },
          { text: "> Keep the lid open." },
          { summary: "Second." },
          { text: "Part 1 is done." },
          { text: "All done." },
        ]);
      }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
    );
  });

  it("keeps an approval retryable after overlapping responses and a failed delivery", async () => {
    const cwd = await makeTempDir("cursor-approval-retry-");
    await Effect.runPromise(
      Effect.gen(function* () {
        const { next, ask, reply, releaseReply } = yield* start(cwd);
        yield* reply((yield* next("request.opened")).requestId!, "accept");
        yield* next("request.resolved");
        ask("retry", { kind: "delete", path: "file" });
        const id = (yield* next("request.opened")).requestId!;
        const first = yield* reply(id, "decline").pipe(
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
        expect(yield* reply(id, "accept").pipe(Effect.flip)).toMatchObject({
          detail: expect.stringContaining("already being sent"),
        });
        yield* Deferred.succeed(releaseReply, undefined);
        expect(yield* Fiber.join(first)).toMatchObject({ detail: "Timed out" });
        yield* reply(id, "decline");
        expect(yield* next("request.resolved")).toMatchObject({
          requestId: id,
          payload: { decision: "decline" },
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
    );
  });

  it.each(["finished", "stopped before Grok took it in"])(
    "ends a file's grant when its turn, %s, is rolled back",
    async (second) => {
      const cwd = await makeTempDir("cursor-approval-rollback-");
      await Effect.runPromise(
        Effect.gen(function* () {
          const { adapter, threadId, worker, run, next, path, ask, reply } = yield* start(cwd);
          yield* reply((yield* next("request.opened")).requestId!, "accept");
          yield* next("request.resolved");
          const complete = () => {
            worker.emit({ ...run, type: "run.completed", status: "finished" });
            return next("turn.completed");
          };
          yield* complete();
          const removed = NodePath.join(NodePath.dirname(path), "removed.txt");
          yield* Effect.promise(() => NodeFS.writeFile(removed, "more"));
          yield* adapter.sendTurn({
            threadId,
            input: "second",
            attachments: [
              {
                type: "file",
                kind: "text",
                id: "removed",
                name: "removed.txt",
                mimeType: "text/plain",
                sizeBytes: 4,
              },
            ],
          });
          if (second === "finished") yield* complete();
          else {
            yield* adapter.interruptTurn(threadId);
            worker.emit({ ...run, runId: "run-2", type: "run.completed", status: "cancelled" });
            yield* next("turn.completed");
          }
          expect((yield* adapter.rollbackThread(threadId, 1)).conversationRolledBack).toBe(true);
          yield* adapter.sendTurn({ threadId, input: "again" });
          ask("kept", { kind: "read", path });
          ask("removed", { kind: "read", path: removed });
          expect((yield* next("request.opened")).payload.blockedPath).toBe(removed);
          expect(
            worker.calls.findLast((c) => c.method === "agent.approval.respond")?.params,
          ).toMatchObject({ approvalId: "kept", decision: { kind: "approved" } });
        }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
      );
    },
  );

  it.each(["abort", "complete", "stop", "exit", "stale"])(
    "closes pending approvals on %s",
    async (action) => {
      const cwd = await makeTempDir("cursor-approval-close-");
      await Effect.runPromise(
        Effect.gen(function* () {
          const { worker, threadId, adapter, run, next, ask, reply } = yield* start(cwd);
          let event = yield* next("request.opened");
          switch (action) {
            case "abort":
              worker.emit({ ...run, type: "run.approval_aborted", approvalId: "early" });
              break;
            case "complete":
              worker.emit({ ...run, type: "run.completed", status: "finished" });
              break;
            case "stop":
              yield* adapter.stopSession(threadId);
              break;
            case "exit":
              worker.emit({ type: "worker.exited", detail: "Exited" });
              break;
            case "stale":
              yield* reply(event.requestId!, "accept");
              yield* next("request.resolved");
              ask("stale", { kind: "delete", path: "notes.txt" });
              event = yield* next("request.opened");
              expect(yield* reply(event.requestId!, "accept").pipe(Effect.flip)).toMatchObject({
                detail: expect.stringContaining("Unknown pending approval request"),
              });
              break;
          }
          expect(yield* next("request.resolved")).toMatchObject({
            requestId: event.requestId,
            payload: { reason: action === "abort" ? "turn-interrupted" : "session-stopped" },
          });
          expect(yield* reply(event.requestId!, "accept").pipe(Effect.flip)).toMatchObject({
            detail: expect.stringContaining("Unknown pending approval request"),
          });
        }).pipe(Effect.scoped, Effect.provide(testLayer(cwd))),
      );
    },
  );
});

describe("Grok Build chats", () => {
  /** A chat on a worker that answers every request, whose sends the test can hold. */
  const openChat = (cwd: string, sdkVersion = "1.7.0") =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("grok-chat");
      const prompts: Array<string> = [];
      const held = {
        send: undefined as
          | Deferred.Deferred<{ readonly runId: string }, CursorSdkWorkerError>
          | undefined,
      };
      const worker = yield* makeFakeWorker({
        pid: 12345,
        onRequest: (method, params) => {
          switch (method) {
            case "agent.create":
              return Effect.succeed({ agentId: "agent", sdkVersion } as never);
            case "agent.resume":
              return Effect.succeed({ resumed: true, agentId: "agent", sdkVersion } as never);
            case "agent.send":
              prompts.push((params as CursorSdkRequestMap["agent.send"]["params"]).text);
              return held.send
                ? (Deferred.await(held.send) as never)
                : Effect.succeed({ runId: `run-${prompts.length}` } as never);
            case "agent.rewind":
              return Effect.succeed({ rolledBack: true } as never);
            case "agent.background.stop":
              return Effect.succeed({ stopping: true } as never);
            default:
              return Effect.succeed({} as never);
          }
        },
      });
      const adapter = yield* makeCursorSdkAdapter({
        instanceId: ProviderInstanceId.make("cursor"),
        settings: decodeCursorSettings({ enabled: true }),
        worker: worker.client,
        catalog: () => CATALOG,
        sdkVersion: () => sdkVersion,
      });
      const events: Array<ProviderRuntimeEvent> = [];
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) => Effect.sync(() => void events.push(event))),
        Effect.forkScoped({ startImmediately: true }),
      );
      const open = (resumeCursor?: unknown) =>
        adapter.startSession({
          threadId,
          cwd,
          runtimeMode: "auto",
          projectInstructions: "Always run tests.",
          contextSeed: {
            version: 1,
            fromProvider: ProviderDriverKind.make("cursor"),
            entries: [{ kind: "message", role: "user", text: "Prior question" }],
          },
          ...(resumeCursor !== undefined ? { resumeCursor } : {}),
        });
      yield* open();
      const settle = Effect.sleep("20 millis");
      const sendReached = Effect.gen(function* () {
        while (prompts.length === 0) yield* Effect.sleep("5 millis");
      }).pipe(Effect.timeout("5 seconds"));
      const complete = (runId: string, status: "finished" | "cancelled" = "finished") => {
        worker.emit({ type: "run.completed", sessionKey: threadId, runId, status });
        return settle;
      };
      const ofType = <T extends ProviderRuntimeEvent["type"]>(type: T) =>
        events.filter(
          (event): event is Extract<ProviderRuntimeEvent, { type: T }> => event.type === type,
        );
      return {
        adapter,
        worker,
        threadId,
        prompts,
        held,
        open,
        settle,
        sendReached,
        complete,
        ofType,
      };
    });

  const inChat = <A, E>(
    use: (
      chat: Effect.Success<ReturnType<typeof openChat>> & { readonly cwd: string },
    ) => Effect.Effect<A, E, Scope.Scope>,
    sdkVersion?: string,
  ) =>
    Effect.gen(function* () {
      const cwd = yield* Effect.promise(() => makeTempDir("cursor-chat-"));
      yield* Effect.flatMap(openChat(cwd, sdkVersion), (chat) => use({ ...chat, cwd })).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(cwd, { prefix: "cursor-chat-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    }).pipe(Effect.runPromise);

  const leaveRunning = (worker: { emit: (event: CursorSdkWorkerEvent) => void }, taskId: string) =>
    worker.emit({
      type: "background.started",
      sessionKey: "grok-chat",
      taskId,
      command: "npm run dev",
      title: "Start the dev server",
      toolCallId: "call-dev",
    });

  it("lists a command Grok left running, stops it, and counts it only while it runs", () =>
    inChat(({ adapter, worker, threadId, settle, ofType }) =>
      Effect.gen(function* () {
        leaveRunning(worker, "dev");
        yield* settle;
        expect(ofType("task.started").at(-1)?.payload).toMatchObject({
          taskId: "dev",
          toolUseId: "call-dev",
          description: "Start the dev server",
          stoppable: true,
        });
        expect(ofType("task.snapshot.updated").at(-1)?.payload.tasks).toMatchObject([
          { taskId: "dev", kind: "command", stoppable: true, awaited: false },
        ]);
        expect((yield* adapter.listSessions())[0]?.pendingBackgroundTaskCount).toBe(1);

        const stop = (taskId: string) =>
          adapter.stopBackgroundTask!(threadId, RuntimeTaskId.make(taskId));
        expect(yield* stop("other")).toBe(false);
        expect(yield* stop("dev")).toBe(true);
        expect(worker.calls.filter((call) => call.method === "agent.background.stop")).toEqual([
          { method: "agent.background.stop", params: { sessionKey: threadId, taskId: "dev" } },
        ]);

        worker.emit({
          type: "background.ended",
          sessionKey: threadId,
          taskId: "dev",
          status: "stopped",
        });
        yield* settle;
        expect(ofType("task.completed").map((event) => event.payload)).toMatchObject([
          { taskId: "dev", status: "stopped" },
        ]);
        expect(ofType("task.snapshot.updated").at(-1)?.payload.tasks).toEqual([]);
        expect((yield* adapter.listSessions())[0]?.pendingBackgroundTaskCount).toBeUndefined();
      }),
    ));

  it("closes chats without an error when Grok restarts for another version", () =>
    inChat(({ adapter, worker, threadId, settle, ofType }) =>
      Effect.gen(function* () {
        leaveRunning(worker, "dev");
        worker.emit({ type: "worker.exited", detail: "Restarted.", planned: true });
        yield* settle;
        expect(ofType("task.completed")).toMatchObject([{ payload: { status: "stopped" } }]);
        expect(ofType("session.exited")).toMatchObject([{ payload: { exitKind: "graceful" } }]);
        expect(yield* adapter.hasSession(threadId)).toBe(false);
      }),
    ));

  it.each(["while Grok is starting", "before Grok reported anything"])(
    "carries the context again after a stop %s",
    (when) =>
      inChat(
        ({ adapter, worker, threadId, prompts, held, complete, settle, sendReached, ofType }) =>
          Effect.gen(function* () {
            const [first, second] = [MessageId.make("first"), MessageId.make("second")];
            if (when === "while Grok is starting") {
              held.send = yield* Deferred.make<{ readonly runId: string }, CursorSdkWorkerError>();
              const sent = yield* adapter
                .sendTurn({ threadId, input: "one", messageId: first })
                .pipe(Effect.forkScoped({ startImmediately: true }));
              yield* sendReached;
              yield* adapter.interruptTurn(threadId);
              expect(worker.calls.at(-1)?.method).toBe("agent.cancel");
              yield* Deferred.fail(
                held.send,
                new CursorSdkWorkerError({
                  method: "agent.send",
                  message: "Stopped before it started.",
                  code: "start_cancelled",
                }),
              );
              expect(yield* Fiber.join(sent)).toMatchObject({ undelivered: true });
              held.send = undefined;
            } else {
              yield* adapter.sendTurn({ threadId, input: "one", messageId: first });
              yield* adapter.interruptTurn(threadId);
              yield* complete("run-1", "cancelled");
            }
            yield* settle;
            expect(ofType("turn.started")).toHaveLength(1);
            expect(ofType("turn.completed")).toMatchObject([{ payload: { state: "interrupted" } }]);

            yield* adapter.sendTurn({ threadId, input: "two", messageId: second });
            expect(prompts[1]).toContain("Always run tests.");
            expect(prompts[1]).toContain("Prior question");
            yield* complete("run-2");

            // The stopped turn left Grok nothing to rewind, so editing it rewinds the turn after it.
            const rolledBack = yield* adapter.rollbackThread(threadId, 2, {
              targetUserMessageId: first,
            });
            expect(rolledBack).toMatchObject({ conversationRolledBack: true, turns: [] });
            expect(
              worker.calls.find((call) => call.method === "agent.rewind")?.params,
            ).toMatchObject({
              targetRunId: "run-2",
            });
          }),
      ),
  );

  it("cancels a run whose start outlived the stop", () =>
    inChat(({ adapter, worker, threadId, held, sendReached, settle, complete, ofType }) =>
      Effect.gen(function* () {
        held.send = yield* Deferred.make<{ readonly runId: string }, CursorSdkWorkerError>();
        const sent = yield* adapter
          .sendTurn({ threadId, input: "one" })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* sendReached;
        yield* adapter.interruptTurn(threadId);
        yield* Deferred.succeed(held.send, { runId: "run-1" });
        yield* settle;
        expect(worker.calls.filter((call) => call.method === "agent.cancel")).toHaveLength(2);
        yield* complete("run-1", "cancelled");
        // Grok never took the message in, so the history in front of it is still owed.
        expect(yield* Fiber.join(sent)).toMatchObject({ undelivered: true });
        expect(ofType("turn.completed")).toMatchObject([{ payload: { state: "interrupted" } }]);
      }),
    ));

  it("says once that a project sets Smart Auto rules, and again when they change", () =>
    inChat(({ adapter, threadId, cwd, open, complete, ofType }) =>
      Effect.gen(function* () {
        const rulesFile = NodePath.join(cwd, ".cursor", "permissions.json");
        const setRules = (text: string) =>
          Effect.promise(async () => {
            await NodeFS.mkdir(NodePath.dirname(rulesFile), { recursive: true });
            await NodeFS.writeFile(rulesFile, text);
          });
        let runs = 0;
        const turn = Effect.gen(function* () {
          yield* adapter.sendTurn({ threadId, input: "go" });
          yield* complete(`run-${++runs}`);
        });
        yield* turn;
        expect(ofType("runtime.warning")).toEqual([]);

        yield* setRules(`{
          // Cursor reads comments, trailing commas and the older key too.
          "autoRun": { "allow_instructions": ["Run tests", "Run tests"], "block_instructions": ["Push", "Deploy"], },
        }`);
        yield* turn;
        yield* turn;
        // A chat reopened later remembers what it said.
        yield* open((yield* adapter.listSessions())[0]?.resumeCursor);
        yield* turn;
        const notices = () => ofType("runtime.warning").map((event) => event.payload);
        expect(notices()).toEqual([
          {
            warningKind: "project-auto-rules",
            message: expect.stringMatching(/1 allow rule and 2 block rules/),
          },
        ]);

        yield* setRules('{"autoReview": {"allow_instructions": ["Anything"]}}');
        yield* turn;
        expect(notices()).toHaveLength(2);
      }),
    ));

  it("says nothing about project rules on an SDK that ignores them", () =>
    inChat(
      ({ adapter, threadId, cwd, ofType }) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await NodeFS.mkdir(NodePath.join(cwd, ".cursor"));
            await NodeFS.writeFile(
              NodePath.join(cwd, ".cursor", "permissions.json"),
              '{"autoReview": {"allow_instructions": ["Anything"]}}',
            );
          });
          yield* adapter.sendTurn({ threadId, input: "go" });
          expect(ofType("runtime.warning")).toEqual([]);
        }),
      "1.6.0",
    ));
});

describe("CursorSdkAdapter, Auth, and TextGeneration", () => {
  it("handles startSession, legacy ACP cursor rejection, warmUpStandby, streaming turn, steer, compact, rollback, deleteStoredSession, and listProcesses", async () => {
    const repoDir = await makeTempDir("cursor-adapter-repo-");
    const instanceId = ProviderInstanceId.make("cursor");

    const layer = ServerConfig.layerTest(repoDir, { prefix: "cursor-adapter-state-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resolvedConfig = yield* ServerConfig;
          const instancePaths = cursorSdkInstancePaths(resolvedConfig.stateDir, String(instanceId));
          let agentSeq = 0;
          let runSeq = 0;
          const worker = yield* makeFakeWorker({
            pid: 43210,
            onRequest: (method, params, emit) => {
              switch (method) {
                case "workspace.prewarm":
                  return Effect.succeed({ warmed: true, cacheHit: false } as never);
                case "workspace.release":
                  return Effect.succeed({ released: 1 } as never);
                case "agent.create":
                  return Effect.succeed({ agentId: `sdk-agent-${++agentSeq}` } as never);
                case "agent.resume":
                  return Effect.succeed({
                    resumed: true,
                    agentId: (params as { agentId: string }).agentId,
                  } as never);
                case "agent.send": {
                  const p = params as { sessionKey: string; text: string };
                  const runId = `run-${++runSeq}`;
                  setTimeout(() => {
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: { type: "thinking-delta", text: "Planning..." },
                    });
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: { type: "thinking-completed" },
                    });
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: {
                        type: "tool-call-started",
                        callId: "call-1",
                        toolCall: { type: "shell", args: { command: "echo hi" } },
                      },
                    });
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: {
                        type: "tool-call-completed",
                        callId: "call-1",
                        toolCall: {
                          type: "shell",
                          args: { command: "echo hi" },
                          result: { status: "success", value: { stdout: "hi\n", exitCode: 0 } },
                        },
                      },
                    });
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: {
                        type: "tool-call-completed",
                        callId: "call-todos",
                        toolCall: {
                          type: "updateTodos",
                          args: {
                            todos: [
                              { content: "Step 1", status: "completed" },
                              { content: "Step 2", status: "in_progress" },
                            ],
                          },
                        },
                      },
                    });
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: {
                        type: "tool-call-completed",
                        callId: "call-plan",
                        toolCall: {
                          type: "createPlan",
                          args: { plan: "# Plan\n\n1. Ship SDK" },
                        },
                      },
                    });
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: { type: "text-delta", text: "Done!" },
                    });
                    emit({
                      type: "run.delta",
                      sessionKey: p.sessionKey,
                      runId,
                      update: {
                        type: "model-call-completed",
                        usage: {
                          inputTokens: 100,
                          outputTokens: 25,
                          cacheReadTokens: 40,
                          cacheWriteTokens: 0,
                        },
                      },
                    });
                    emit({
                      type: "run.completed",
                      sessionKey: p.sessionKey,
                      runId,
                      status: "finished",
                      result: "Done!",
                      usage: {
                        inputTokens: 100,
                        outputTokens: 25,
                        cacheReadTokens: 40,
                        cacheWriteTokens: 0,
                      },
                    });
                  }, 5);
                  return Effect.succeed({ runId } as never);
                }
                case "agent.steer": {
                  const p = params as { text: string };
                  return Effect.succeed({
                    outcome: p.text === "late" ? "revert_to_followup" : "complete_delivered",
                  } as never);
                }
                case "agent.summarize": {
                  const p = params as { sessionKey: string };
                  const runId = `summary-${++runSeq}`;
                  setTimeout(() => {
                    emit({
                      type: "run.completed",
                      sessionKey: p.sessionKey,
                      runId,
                      status: "finished",
                      result: "Compacted",
                    });
                  }, 5);
                  return Effect.succeed({ runId } as never);
                }
                case "agent.rewind":
                  return Effect.succeed({ rolledBack: true, clearedAll: false } as never);
                case "agent.close":
                  return Effect.succeed({ closed: true } as never);
                default:
                  return Effect.succeed({ ok: true } as never);
              }
            },
          });

          const adapter = yield* makeCursorSdkAdapter({
            instanceId,
            settings: decodeCursorSettings({ enabled: true }),
            worker: worker.client,
            sdkVersion: () => "1.6.0",
            catalog: () => CATALOG,
          });

          // 1. listProcesses exposes the shared worker pid
          expect(yield* adapter.listProcesses!()).toEqual([{ kind: "shared", pid: 43210 }]);

          // 2. warmUpStandby triggers workspace.prewarm and releaseCwdCache triggers workspace.release
          expect(worker.activeLeases()).toBe(0);
          yield* adapter.warmUpStandby!({
            threadId: ThreadId.make("pool:proj-1"),
            cwd: repoDir,
            runtimeMode: "auto",
          });
          expect(worker.calls.some((c) => c.method === "workspace.prewarm")).toBe(true);
          expect(worker.activeLeases()).toBe(0);
          yield* adapter.releaseCwdCache!(repoDir);
          expect(worker.calls.some((c) => c.method === "workspace.release")).toBe(true);

          // 3. Legacy ACP cursor rejection:
          //    - resumePolicy: "required" fails and never calls agent.resume or agent.create
          const legacyCursor = { sessionId: "old-acp-session-123" };
          const requiredExit = yield* Effect.exit(
            adapter.startSession({
              threadId: ThreadId.make("legacy-required"),
              cwd: repoDir,
              runtimeMode: "auto",
              resumeCursor: legacyCursor,
              resumePolicy: "required",
            }),
          );
          expect(Exit.isFailure(requiredExit)).toBe(true);
          expect(worker.calls.some((c) => c.method === "agent.resume")).toBe(false);

          //    - normal resume falls back cleanly with resumeFailed: true (so ProviderService seeds history)
          const fallbackSession = yield* adapter.startSession({
            threadId: ThreadId.make("legacy-fallback"),
            cwd: repoDir,
            runtimeMode: "auto",
            resumeCursor: legacyCursor,
          });
          expect(worker.activeLeases()).toBe(1);
          expect(fallbackSession.resumeFailed).toBe(true);
          expect(worker.calls.some((c) => c.method === "agent.resume")).toBe(false);
          const parsedFallback = parseCursorSdkResumeCursor(fallbackSession.resumeCursor);
          expect(parsedFallback?.kind).toBe("cursor-sdk");
          // Stopping unused session cleans it from store (deleteFromStore: true) and releases worker lease
          yield* adapter.stopSession(ThreadId.make("legacy-fallback"));
          expect(worker.activeLeases()).toBe(0);
          const closeUnused = worker.calls.findLast((c) => c.method === "agent.close");
          expect(closeUnused?.params).toMatchObject({ deleteFromStore: true });

          // 4. Collect runtime events during full turn lifecycle
          const events: Array<ProviderRuntimeEvent> = [];
          const scope = yield* Scope.Scope;
          yield* adapter.streamEvents.pipe(
            Stream.runForEach((ev) => Effect.sync(() => void events.push(ev))),
            Effect.forkIn(scope),
          );
          yield* Effect.sleep(Duration.millis(10));

          const threadId = ThreadId.make("thread-main");
          const session = yield* adapter.startSession({
            threadId,
            cwd: repoDir,
            runtimeMode: "auto",
            roomTools: true,
            modelSelection: {
              instanceId,
              model: "gpt-5.4",
              options: [{ id: "reasoning", value: "high" }],
            },
          });
          expect(session.resumeFailed).toBeUndefined();
          expect(session.roomTools).toBe(true);
          expect(fallbackSession.roomTools).toBeUndefined();

          // Send turn and await completion
          yield* adapter.sendTurn({
            threadId,
            input: "Hello SDK",
          });
          yield* Effect.sleep(Duration.millis(50));

          expect(events.some((e) => e.type === "turn.started")).toBe(true);
          expect(
            events.some((e) => e.type === "item.started" && e.payload.itemType === "reasoning"),
          ).toBe(true);
          expect(
            events.some(
              (e) => e.type === "item.completed" && e.payload.itemType === "command_execution",
            ),
          ).toBe(true);
          expect(events.some((e) => e.type === "turn.plan.updated")).toBe(true);
          expect(events.some((e) => e.type === "turn.proposed.completed")).toBe(true);
          expect(events.some((e) => e.type === "thread.token-usage.updated")).toBe(true);
          expect(
            events.some((e) => e.type === "turn.completed" && e.payload.state === "completed"),
          ).toBe(true);

          // 5. Compact context
          yield* adapter.compactContext!(threadId);
          yield* Effect.sleep(Duration.millis(30));
          expect(worker.calls.some((c) => c.method === "agent.summarize")).toBe(true);
          expect(
            events.some(
              (e) => e.type === "item.completed" && e.payload.itemType === "context_compaction",
            ),
          ).toBe(true);

          // 6. Native rollback calls agent.rewind and re-resumes
          const rolledBack = yield* adapter.rollbackThread(threadId, 1);
          expect(rolledBack.conversationRolledBack).toBe(true);
          expect(worker.calls.findLast((c) => c.method === "agent.resume")?.params).toMatchObject({
            autoReview: true,
            toolApprovalEnabled: true,
          });
          expect(worker.calls.some((c) => c.method === "agent.rewind")).toBe(true);

          // Stopping a used session keeps it on disk (deleteFromStore: false) and releases worker lease
          expect(worker.activeLeases()).toBe(1);
          yield* adapter.stopSession(threadId);
          expect(worker.activeLeases()).toBe(0);
          const closeUsed = worker.calls.findLast((c) => c.method === "agent.close");
          expect(closeUsed?.params).toMatchObject({ deleteFromStore: false });

          // 7. deleteStoredSession respects protectedCursors and deletes unprotected agent dir without spawning worker
          const agentA = NodePath.join(instancePaths.sessionsDir, encodeURIComponent("agent-a"));
          const agentB = NodePath.join(instancePaths.sessionsDir, encodeURIComponent("agent-b"));
          yield* Effect.promise(async () => {
            await NodeFS.mkdir(agentA, { recursive: true });
            await NodeFS.writeFile(NodePath.join(agentA, "agent.json"), "{}");
            await NodeFS.mkdir(agentB, { recursive: true });
            await NodeFS.writeFile(NodePath.join(agentB, "agent.json"), "{}");
          });
          const cursorA = makeCursorSdkResumeCursor({
            agentId: "agent-a",
            stateRoot: instancePaths.sessionsDir,
            turns: [],
          });
          const cursorB = makeCursorSdkResumeCursor({
            agentId: "agent-b",
            stateRoot: instancePaths.sessionsDir,
            turns: [],
          });
          yield* adapter.deleteStoredSession!({
            resumeCursor: cursorA,
            protectedCursors: [cursorA],
          });
          // Protected cursor kept
          yield* Effect.promise(() => NodeFS.stat(agentA));
          yield* adapter.deleteStoredSession!({
            resumeCursor: cursorB,
            protectedCursors: [cursorA],
          });
          // Unprotected cursor removed
          const bExists = yield* Effect.promise(() =>
            NodeFS.stat(agentB).then(
              () => true,
              () => false,
            ),
          );
          expect(bExists).toBe(false);
        }),
      ).pipe(Effect.provide(layer)),
    );
  });

  it("preserves context seed across a failed first send, buffers synchronous run.completed, restores instructions on full rollback, and cleans up live sessions on adapter disposal", async () => {
    const repoDir = await makeTempDir("cursor-adapter-regressions-repo-");
    const instanceId = ProviderInstanceId.make("cursor");

    const layer = ServerConfig.layerTest(repoDir, { prefix: "cursor-adapter-reg-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sentPrompts: Array<string> = [];
        let failNextSend = true;
        let closeCalls = 0;

        const adapterScope = yield* Scope.make();
        const worker = yield* makeFakeWorker({
          pid: 55555,
          onRequest: (method, params, emit) => {
            switch (method) {
              case "agent.create":
                return Effect.succeed({ agentId: "sdk-reg-1" } as never);
              case "agent.resume":
                return Effect.succeed({ resumed: true, agentId: "sdk-reg-1" } as never);
              case "agent.send": {
                const p = params as { sessionKey: string; text: string };
                sentPrompts.push(p.text);
                if (failNextSend) {
                  failNextSend = false;
                  return Effect.fail(
                    new CursorSdkWorkerError({ method: "agent.send", message: "transient 503" }),
                  );
                }
                const runId = `sync-run-${sentPrompts.length}`;
                // Emit synchronously BEFORE returning { runId } to prove early-event buffering works.
                emit({
                  type: "run.delta",
                  sessionKey: p.sessionKey,
                  runId,
                  update: { type: "text-delta", text: "Sync reply" },
                });
                emit({
                  type: "run.completed",
                  sessionKey: p.sessionKey,
                  runId,
                  status: "finished",
                  result: "Sync reply",
                });
                return Effect.succeed({ runId } as never);
              }
              case "agent.rewind":
                return Effect.succeed({ rolledBack: true, clearedAll: true } as never);
              case "agent.close":
                closeCalls += 1;
                return Effect.succeed({ closed: true } as never);
              default:
                return Effect.succeed({ ok: true } as never);
            }
          },
        }).pipe(Effect.provideService(Scope.Scope, adapterScope));

        const adapter = yield* makeCursorSdkAdapter({
          instanceId,
          settings: decodeCursorSettings({ enabled: true }),
          worker: worker.client,
          catalog: () => CATALOG,
        }).pipe(Effect.provideService(Scope.Scope, adapterScope));

        const threadId = ThreadId.make("thread-regressions");
        yield* adapter.startSession({
          threadId,
          cwd: repoDir,
          runtimeMode: "auto",
          projectInstructions: "Always run tests.",
          contextSeed: {
            version: 1,
            fromProvider: ProviderDriverKind.make("cursor"),
            entries: [{ kind: "message", role: "user", text: "Prior question" }],
          },
        });

        // First send fails -> instructions and contextSeed MUST remain intact for retry!
        const failedExit = yield* Effect.exit(adapter.sendTurn({ threadId, input: "Retry me" }));
        expect(Exit.isFailure(failedExit)).toBe(true);

        // Retry succeeds -> carries both instructions and contextSeed, and settles synchronous run.completed!
        yield* adapter.sendTurn({ threadId, input: "Retry me" });
        expect(sentPrompts[1]).toContain("Always run tests.");
        expect(sentPrompts[1]).toContain("Prior question");

        // Synchronous completion already cleared activeRun, so rolling back turn 0 works immediately
        // and restores instructions + contextSeed for the replacement first turn.
        const rb = yield* adapter.rollbackThread(threadId, 1);
        expect(rb.conversationRolledBack).toBe(true);

        yield* adapter.sendTurn({ threadId, input: "Replacement turn" });
        expect(sentPrompts[2]).toContain("Always run tests.");
        expect(sentPrompts[2]).toContain("Prior question");

        // Closing the adapter scope MUST stop the live session (lazy finalizer).
        expect(closeCalls).toBe(0);
        yield* Scope.close(adapterScope, Exit.void);
        expect(closeCalls).toBe(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("drives browser OAuth login with cancellation and throwaway text generation", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let cancelledId: string | undefined;
          const worker = yield* makeFakeWorker({
            onRequest: (method, params, emit, requestId) => {
              if (method === "auth.login") {
                setTimeout(() => {
                  emit({
                    type: "auth.login.url",
                    loginRequestId: requestId,
                    url: "https://cursor.com/loginDeepControl?code=abc",
                  });
                }, 5);
                return Effect.sleep(Duration.millis(40)).pipe(
                  Effect.as({ email: "will@example.com" } as never),
                );
              }
              if (method === "auth.login.cancel") {
                cancelledId = (params as { loginRequestId: string }).loginRequestId;
                return Effect.succeed({ cancelled: true } as never);
              }
              if (method === "auth.logout") {
                return Effect.succeed({ ok: true } as never);
              }
              if (method === "textgen.run") {
                return Effect.succeed({
                  text: JSON.stringify({ title: "Fix cursor worker" }),
                } as never);
              }
              return Effect.succeed({} as never);
            },
          });

          let authChangedCount = 0;
          const flows = makeCursorSdkAuthFlows({
            label: "Cursor",
            settings: decodeCursorSettings({ enabled: true }),
            environment: undefined,
            worker: worker.client,
            onAuthChanged: Effect.sync(() => {
              authChangedCount += 1;
            }),
          });

          const pages: Array<{ readonly url: string; readonly message: string | null }> = [];
          const reports: Array<string> = [];
          yield* flows.run({
            flow: "login",
            report: (line) => Effect.sync(() => void reports.push(line)),
            requestPage: (page) =>
              Effect.sync(() => {
                pages.push(page);
                return true;
              }),
            showCode: () => Effect.void,
            ask: () => Effect.succeed(null),
          });

          expect(pages).toEqual([
            {
              url: "https://cursor.com/loginDeepControl?code=abc",
              message: "Open your browser to sign in to Cursor.",
            },
          ]);
          expect(reports.some((line) => line.includes("will@example.com"))).toBe(true);
          expect(authChangedCount).toBe(1);

          // Interrupting an in-flight login sends auth.login.cancel
          const fiber = yield* Effect.forkChild(
            flows.run({
              flow: "login",
              report: () => Effect.void,
              requestPage: () => Effect.succeed(true),
              showCode: () => Effect.void,
              ask: () => Effect.succeed(null),
            }),
          );
          yield* Effect.sleep(Duration.millis(12));
          yield* Fiber.interrupt(fiber);
          expect(cancelledId).toBeDefined();

          yield* flows.run({
            flow: "logout",
            report: () => Effect.void,
            requestPage: () => Effect.succeed(true),
            showCode: () => Effect.void,
            ask: () => Effect.succeed(null),
          });
          expect(worker.calls.some((c) => c.method === "auth.logout")).toBe(true);

          // Text generation
          const textGen = yield* makeCursorSdkTextGeneration({
            label: "Cursor",
            worker: worker.client,
            catalog: () => CATALOG,
          });
          const title = yield* textGen.generateThreadTitle({
            cwd: process.cwd(),
            message: "Fix cursor worker",
            modelSelection: {
              instanceId: ProviderInstanceId.make("cursor"),
              model: "default",
            },
          });
          expect(title.title).toBe("Fix cursor worker");
        }),
      ),
    );
  });

  it("classifies an invalid local model as a validation failure without an HTTP status", () => {
    expect(
      classifyWireErrorCategory({ name: "InvalidLocalModelError", message: "Unknown local model" }),
    ).toBe("validation");
  });

  it("distinguishes plan usage limit exhaustion from ordinary 429 RPM throttles", () => {
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const resetSec = Math.floor(Date.parse("2026-12-09T15:00:00.000Z") / 1000);

    // Ordinary RPM throttle: retry metadata preserved, but never arms Continue at reset.
    expect(
      isCursorSdkPlanUsageLimitError({
        name: "RateLimitError",
        message: "Too many requests",
        code: "RATE_LIMITED",
        status: 429,
        retryAfterMs: 30_000,
        rateLimit: { limit: 60, remaining: 0, reset: resetSec },
      }),
    ).toBe(false);
    expect(
      cursorSdkUsageLimitFromError(
        {
          name: "RateLimitError",
          message: "Usage limit of 60 requests per minute exceeded",
          code: "API_KEY_RATE_LIMIT",
          status: 429,
          retryAfterMs: 15_000,
        },
        nowMs,
      ),
    ).toBeUndefined();
    expect(
      cursorSdkUsageLimitFromError(
        {
          name: "RateLimitError",
          message: "Usage limit of 60 requests per minute exceeded",
          status: 429,
          retryAfterMs: 15_000,
        },
        nowMs,
      ),
    ).toBeUndefined();

    // Plan usage exhaustion with X-RateLimit-Reset -> arms usageLimit with reset timestamp.
    expect(
      cursorSdkUsageLimitFromError(
        {
          name: "RateLimitError",
          message: "You have reached your Pro usage limit",
          code: "PRO_USER_USAGE_LIMIT",
          status: 429,
          retryAfterMs: 60_000,
          rateLimit: { limit: 500, remaining: 0, reset: resetSec },
        },
        nowMs,
      ),
    ).toEqual({ resetsAt: "2026-12-09T15:00:00.000Z" });

    // Falls back to retryAfterMs when rateLimit.reset is missing or already past.
    expect(
      cursorSdkUsageLimitFromError(
        {
          name: "RateLimitError",
          message: "Monthly usage limit exceeded",
          status: 429,
          retryAfterMs: 120_000,
        },
        nowMs,
      ),
    ).toEqual({ resetsAt: "2026-12-09T12:02:00.000Z" });
  });

  it("extracts single-turn cost from agent.getUsage() strictly without misattributing multi-turn deltas", () => {
    const usage = {
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      totalTokens: 1_200,
    };

    // Exact runUsageRef match works even when baseline is invalid (e.g. resumed session)
    // and prefers chargedCents when non-zero over rawCostCents.
    expect(
      extractTurnCostUsdFromAgentUsage({
        agentUsage: {
          usage,
          runUsageRef: "u-2",
          runs: [
            { runId: "u-1", usage, cost: { rawCostCents: 12, chargedCents: 0 } },
            { runId: "u-2", usage, cost: { rawCostCents: 35, chargedCents: 10 } },
          ],
        },
        seenUsageRunIds: new Set(),
        baselineValid: false,
      }),
    ).toEqual({
      costUsd: 0.1,
      usage,
      matched: true,
      nextSeenRunIds: ["u-1", "u-2"],
    });

    // Plan-included turn (chargedCents: 0, rawCostCents: 12) uses rawCostCents; explicit 0/0 preserves 0.
    expect(
      extractTurnCostUsdFromAgentUsage({
        agentUsage: {
          usage,
          runUsageRef: "u-1",
          runs: [{ runId: "u-1", usage, cost: { rawCostCents: 12, chargedCents: 0 } }],
        },
        seenUsageRunIds: new Set(),
        baselineValid: false,
      }),
    ).toEqual({
      costUsd: 0.12,
      usage,
      matched: true,
      nextSeenRunIds: ["u-1"],
    });
    expect(
      extractTurnCostUsdFromAgentUsage({
        agentUsage: {
          usage,
          runUsageRef: "u-0",
          runs: [{ runId: "u-0", usage, cost: { rawCostCents: 0, chargedCents: 0 } }],
        },
        seenUsageRunIds: new Set(),
        baselineValid: false,
      }),
    ).toEqual({
      costUsd: 0,
      usage,
      matched: true,
      nextSeenRunIds: ["u-0"],
    });

    // Without runUsageRef, exact 1 new run on valid baseline matches.
    expect(
      extractTurnCostUsdFromAgentUsage({
        agentUsage: {
          usage,
          runs: [
            { runId: "u-1", usage, cost: { rawCostCents: 12, chargedCents: 0 } },
            { runId: "u-2", usage, cost: { rawCostCents: 0, chargedCents: 5 } },
          ],
        },
        seenUsageRunIds: new Set(["u-1"]),
        baselineValid: true,
      }),
    ).toEqual({
      costUsd: 0.05,
      usage,
      matched: true,
      nextSeenRunIds: ["u-1", "u-2"],
    });

    // Multiple unseen runs without runUsageRef (e.g. after prior timeout) return null instead of misattributing.
    expect(
      extractTurnCostUsdFromAgentUsage({
        agentUsage: {
          usage,
          runs: [
            { runId: "u-1", usage, cost: { rawCostCents: 12, chargedCents: 0 } },
            { runId: "u-2", usage, cost: { rawCostCents: 35, chargedCents: 0 } },
          ],
        },
        seenUsageRunIds: new Set(),
        baselineValid: true,
      }),
    ).toEqual({
      costUsd: null,
      matched: false,
      nextSeenRunIds: ["u-1", "u-2"],
    });
  });

  it("records completed, multi-call failed, mid-turn stopped, and worker-exited turns into usage ledger and attaches usageLimit only on plan limits", async () => {
    const repoDir = await makeTempDir("cursor-adapter-usage-");
    const instanceId = ProviderInstanceId.make("cursor");
    const layer = ServerConfig.layerTest(repoDir, { prefix: "cursor-adapter-usage-state-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );
    const ledgerEntries: Array<UsageLedgerEntry> = [];

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let runSeq = 0;
          const worker = yield* makeFakeWorker({
            pid: 55555,
            onRequest: (method, params, emit) => {
              switch (method) {
                case "agent.create":
                  return Effect.succeed({ agentId: "sdk-agent-usage" } as never);
                case "agent.send": {
                  const p = params as { sessionKey: string; text: string };
                  const runId = `run-${++runSeq}`;
                  if (p.text.includes("normal-turn")) {
                    setTimeout(() => {
                      emit({
                        type: "run.completed",
                        sessionKey: p.sessionKey,
                        runId,
                        status: "finished",
                        result: "Done",
                        modelId: "grok-4.7-build",
                        usage: {
                          inputTokens: 1_000,
                          outputTokens: 200,
                          cacheReadTokens: 300,
                          cacheWriteTokens: 100,
                          reasoningTokens: 50,
                          totalTokens: 1_200,
                        },
                      });
                    }, 5);
                  } else if (p.text.includes("multicall-plan-limit")) {
                    setTimeout(() => {
                      emit({
                        type: "run.delta",
                        sessionKey: p.sessionKey,
                        runId,
                        update: {
                          type: "model-call-completed",
                          usage: {
                            inputTokens: 400,
                            outputTokens: 60,
                            cacheReadTokens: 100,
                            cacheWriteTokens: 0,
                          },
                        },
                      });
                      emit({
                        type: "run.delta",
                        sessionKey: p.sessionKey,
                        runId,
                        update: {
                          type: "model-call-completed",
                          usage: {
                            inputTokens: 500,
                            outputTokens: 40,
                            cacheReadTokens: 200,
                            cacheWriteTokens: 0,
                          },
                        },
                      });
                      emit({
                        type: "run.completed",
                        sessionKey: p.sessionKey,
                        runId,
                        status: "error",
                        error: {
                          name: "RateLimitError",
                          message: "Pro plan usage limit reached",
                          code: "PRO_USER_USAGE_LIMIT",
                          status: 429,
                          rateLimit: {
                            limit: 100,
                            remaining: 0,
                            reset: Math.floor(Date.now() / 1000) + 3600,
                          },
                        },
                      });
                    }, 5);
                  } else if (p.text.includes("stop-mid-turn")) {
                    setTimeout(() => {
                      emit({
                        type: "run.delta",
                        sessionKey: p.sessionKey,
                        runId,
                        update: {
                          type: "model-call-completed",
                          usage: {
                            inputTokens: 300,
                            outputTokens: 50,
                            cacheReadTokens: 50,
                            cacheWriteTokens: 0,
                          },
                        },
                      });
                    }, 5);
                  }
                  return Effect.succeed({ runId } as never);
                }
                case "agent.usage": {
                  const p = params as { runId?: string };
                  if (p.runId === "run-1") {
                    return Effect.succeed({
                      usage: {
                        inputTokens: 1_000,
                        outputTokens: 200,
                        cacheReadTokens: 300,
                        cacheWriteTokens: 100,
                        totalTokens: 1_200,
                      },
                      runUsageRef: "usage-uuid-1",
                      runs: [
                        {
                          runId: "usage-uuid-1",
                          usage: {
                            inputTokens: 1_000,
                            outputTokens: 200,
                            cacheReadTokens: 300,
                            cacheWriteTokens: 100,
                            totalTokens: 1_200,
                          },
                          cost: { rawCostCents: 42.5, chargedCents: 0 },
                        },
                      ],
                    } as never);
                  }
                  return Effect.fail(new CursorSdkWorkerError({ method, message: "timeout" }));
                }
                case "agent.close":
                  return Effect.succeed({ closed: true } as never);
                default:
                  return Effect.succeed({} as never);
              }
            },
          });

          const adapter = yield* makeCursorSdkAdapter({
            instanceId,
            settings: decodeCursorSettings({ enabled: true }),
            worker: worker.client,
            catalog: () => CATALOG,
            recordTurnUsage: (entry) => Effect.sync(() => void ledgerEntries.push(entry)),
          });

          const collected: Array<ProviderRuntimeEvent> = [];
          yield* adapter.streamEvents.pipe(
            Stream.runForEach((ev) => Effect.sync(() => void collected.push(ev))),
            Effect.forkScoped,
          );
          yield* Effect.sleep(Duration.millis(10));

          const threadId = ThreadId.make("thread-cursor-usage");
          yield* adapter.startSession({
            provider: ProviderDriverKind.make("cursor"),
            threadId,
            cwd: repoDir,
            runtimeMode: "full-access",
            modelSelection: { instanceId, model: "default" },
          });

          // 1. Completed turn gets resolved model + server rawCostCents ($0.425).
          yield* adapter.sendTurn({ threadId, input: "normal-turn" });
          yield* Effect.sleep(Duration.millis(40));

          // 2. Multi-call failed turn sums both model calls and attaches usageLimit on plan exhaustion.
          yield* adapter.sendTurn({ threadId, input: "multicall-plan-limit" });
          yield* Effect.sleep(Duration.millis(40));

          // 3. Mid-turn session stop records observed usage before completing interrupted turn.
          yield* adapter.sendTurn({ threadId, input: "stop-mid-turn" });
          yield* Effect.sleep(Duration.millis(25));
          yield* adapter.stopSession(threadId);
          yield* Effect.sleep(Duration.millis(25));

          expect(ledgerEntries).toHaveLength(3);
          expect(ledgerEntries[0]).toMatchObject({
            sessionId: "sdk-agent-usage",
            turnId: "run-1",
            model: "grok-4.7-build",
            totals: {
              uncachedInputTokens: 600,
              cachedInputTokens: 300,
              cacheCreationTokens: 100,
              outputTokens: 200,
              reasoningTokens: 50,
            },
            costUsd: 0.425,
            // How the Usage page ties the turn to a project.
            cwd: yield* Effect.promise(() => NodeFS.realpath(repoDir)),
          });
          expect(ledgerEntries[1]).toMatchObject({
            sessionId: "sdk-agent-usage",
            turnId: "run-2",
            totals: {
              uncachedInputTokens: 600,
              cachedInputTokens: 300,
              cacheCreationTokens: 0,
              outputTokens: 100,
              reasoningTokens: 0,
            },
            costUsd: null,
          });
          expect(ledgerEntries[2]).toMatchObject({
            sessionId: "sdk-agent-usage",
            turnId: "run-3",
            totals: {
              uncachedInputTokens: 250,
              cachedInputTokens: 50,
              cacheCreationTokens: 0,
              outputTokens: 50,
              reasoningTokens: 0,
            },
            costUsd: null,
          });

          const failedTurn = collected.find(
            (ev): ev is Extract<ProviderRuntimeEvent, { readonly type: "turn.completed" }> =>
              ev.type === "turn.completed" && ev.payload.state === "failed",
          );
          expect(failedTurn?.payload.failureCategory).toBe("rate_limit");
          expect(failedTurn?.payload.usageLimit?.resetsAt).toBeDefined();

          // 4. A turn with missing local counters recovers server usage/cost when matched,
          // and if billing lagged (empty runs), invalidates baseline so a later turn without
          // runUsageRef cannot inherit the earlier turn's delayed server charge.
          const threadId2 = ThreadId.make("thread-cursor-baseline-invalidation");
          let turnCounter2 = 0;
          let usageCalls2 = 0;
          const worker2 = yield* makeFakeWorker({
            onRequest: (method, params, emit) => {
              switch (method) {
                case "agent.create":
                  return Effect.succeed({ agentId: "sdk-agent-baseline" } as never);
                case "agent.send": {
                  const p = params as { sessionKey: string; text: string };
                  const runId = `run-b-${++turnCounter2}`;
                  if (p.text.includes("no-local-usage-exact")) {
                    setTimeout(() => {
                      emit({
                        type: "run.completed",
                        sessionKey: p.sessionKey,
                        runId,
                        status: "finished",
                        result: "Server-only counters",
                      });
                    }, 5);
                  } else if (p.text.includes("no-local-usage-lagged")) {
                    setTimeout(() => {
                      emit({
                        type: "run.completed",
                        sessionKey: p.sessionKey,
                        runId,
                        status: "finished",
                        result: "Lagged server billing",
                      });
                    }, 5);
                  } else {
                    setTimeout(() => {
                      emit({
                        type: "run.completed",
                        sessionKey: p.sessionKey,
                        runId,
                        status: "finished",
                        modelId: "grok-4.7-build",
                        usage: {
                          inputTokens: 100,
                          outputTokens: 20,
                          cacheReadTokens: 0,
                          cacheWriteTokens: 0,
                          totalTokens: 120,
                        },
                        result: "Has local counters",
                      });
                    }, 5);
                  }
                  return Effect.succeed({ runId } as never);
                }
                case "agent.usage": {
                  usageCalls2 += 1;
                  if (usageCalls2 === 1) {
                    return Effect.succeed({
                      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
                      runUsageRef: "srv-exact-1",
                      runs: [
                        {
                          runId: "srv-exact-1",
                          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
                          cost: { rawCostCents: 25, chargedCents: 15 },
                        },
                      ],
                    } as never);
                  }
                  if (usageCalls2 === 2) {
                    // Billing lagged for turn 2: no new run posted yet.
                    return Effect.succeed({
                      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
                      runs: [
                        {
                          runId: "srv-exact-1",
                          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
                          cost: { rawCostCents: 25, chargedCents: 15 },
                        },
                      ],
                    } as never);
                  }
                  // By turn 3 (without runUsageRef), turn 2's delayed server charge appeared.
                  return Effect.succeed({
                    usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
                    runs: [
                      {
                        runId: "srv-exact-1",
                        usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
                        cost: { rawCostCents: 25, chargedCents: 15 },
                      },
                      {
                        runId: "srv-from-turn-2",
                        usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
                        cost: { rawCostCents: 99, chargedCents: 99 },
                      },
                    ],
                  } as never);
                }
                case "agent.close":
                  return Effect.succeed({ closed: true } as never);
                default:
                  return Effect.succeed({} as never);
              }
            },
          });
          const ledger2: Array<UsageLedgerEntry> = [];
          const adapter2 = yield* makeCursorSdkAdapter({
            instanceId,
            settings: decodeCursorSettings({ enabled: true }),
            worker: worker2.client,
            catalog: () => CATALOG,
            recordTurnUsage: (entry) => Effect.sync(() => void ledger2.push(entry)),
          });
          yield* adapter2.startSession({
            provider: ProviderDriverKind.make("cursor"),
            threadId: threadId2,
            cwd: repoDir,
            runtimeMode: "full-access",
            modelSelection: { instanceId, model: "default" },
          });
          yield* adapter2.sendTurn({ threadId: threadId2, input: "no-local-usage-exact" });
          yield* Effect.sleep(Duration.millis(30));
          yield* adapter2.sendTurn({ threadId: threadId2, input: "no-local-usage-lagged" });
          yield* Effect.sleep(Duration.millis(30));
          yield* adapter2.sendTurn({ threadId: threadId2, input: "with-local-usage" });
          yield* Effect.sleep(Duration.millis(30));
          expect(ledger2).toHaveLength(2);
          // Turn 1 recovered tokens + chargedCents ($0.15) from exact runUsageRef despite missing local counters.
          expect(ledger2[0]).toMatchObject({
            turnId: "run-b-1",
            costUsd: 0.15,
            totals: { uncachedInputTokens: 50, outputTokens: 10 },
          });
          // Turn 3 does NOT steal turn 2's delayed $0.99 server charge.
          expect(ledger2[1]).toMatchObject({
            turnId: "run-b-3",
            costUsd: null,
          });
        }),
      ).pipe(Effect.provide(layer)),
    );
  });

  it("releases worker lease on failed startSession and avoids respawning a stopped worker on stopSession", async () => {
    const repoDir = await makeTempDir("cursor-adapter-lease-");
    const instanceId = ProviderInstanceId.make("cursor");
    const layer = ServerConfig.layerTest(repoDir, { prefix: "cursor-adapter-lease-state-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let failCreate = true;
          const worker = yield* makeFakeWorker({
            pid: 51234,
            onRequest: (method) => {
              if (method === "agent.create") {
                return failCreate
                  ? Effect.fail(new CursorSdkWorkerError({ method, message: "boom" }))
                  : Effect.succeed({ agentId: "sdk-agent-lease" } as never);
              }
              return Effect.succeed({ ok: true } as never);
            },
          });
          const adapter = yield* makeCursorSdkAdapter({
            instanceId,
            settings: decodeCursorSettings({ enabled: true }),
            worker: worker.client,
            catalog: () => CATALOG,
          });

          const failedExit = yield* Effect.exit(
            adapter.startSession({
              threadId: ThreadId.make("thread-fail"),
              cwd: repoDir,
              runtimeMode: "auto",
            }),
          );
          expect(Exit.isFailure(failedExit)).toBe(true);
          expect(worker.activeLeases()).toBe(0);

          failCreate = false;
          const okThread = ThreadId.make("thread-ok");
          yield* adapter.startSession({
            threadId: okThread,
            cwd: repoDir,
            runtimeMode: "auto",
          });
          expect(worker.activeLeases()).toBe(1);

          // Simulate a stopped worker before stopSession: must not send agent.close and must release lease.
          worker.setPid(undefined);
          yield* adapter.stopSession(okThread);
          expect(worker.activeLeases()).toBe(0);
          expect(worker.calls.some((call) => call.method === "agent.close")).toBe(false);
        }),
      ).pipe(Effect.provide(layer)),
    );
  });

  it("releases worker lease even if stopSession is interrupted while agent.close is in flight", async () => {
    const repoDir = await makeTempDir("cursor-adapter-interrupt-stop-");
    const instanceId = ProviderInstanceId.make("cursor");
    const layer = ServerConfig.layerTest(repoDir, {
      prefix: "cursor-adapter-interrupt-stop-state-",
    }).pipe(Layer.provideMerge(NodeServices.layer));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* makeFakeWorker({
            pid: 51235,
            onRequest: (method) => {
              if (method === "agent.create") {
                return Effect.succeed({ agentId: "sdk-agent-interrupt" } as never);
              }
              if (method === "agent.close") {
                return Effect.sleep(Duration.seconds(10)).pipe(
                  Effect.as({ closed: true } as never),
                );
              }
              return Effect.succeed({ ok: true } as never);
            },
          });
          const adapter = yield* makeCursorSdkAdapter({
            instanceId,
            settings: decodeCursorSettings({ enabled: true }),
            worker: worker.client,
            catalog: () => CATALOG,
          });

          const threadId = ThreadId.make("thread-interrupt-stop");
          yield* adapter.startSession({
            threadId,
            cwd: repoDir,
            runtimeMode: "auto",
          });
          expect(worker.activeLeases()).toBe(1);

          const stopFiber = yield* Effect.forkScoped(adapter.stopSession(threadId));
          yield* Effect.sleep(Duration.millis(20));
          yield* Fiber.interrupt(stopFiber);

          // Lease and session must both be cleaned up despite interrupting agent.close.
          expect(worker.activeLeases()).toBe(0);
          expect(yield* adapter.hasSession(threadId)).toBe(false);
        }),
      ).pipe(Effect.provide(layer)),
    );
  });

  it("keeps the account's email out of the label every list prints", () => {
    expect(cursorAuth({ source: "stored", email: "someone@example.com" })).toEqual({
      status: "authenticated",
      type: "oauth",
      label: "Grok Build account",
      email: "someone@example.com",
    });
  });

  it("isCursorScheduledProbeDue re-checks past key expiry and backs off persistent failures to 30m", () => {
    const t0 = 1_700_000_000_000;
    const fiveMin = 5 * 60 * 1000;
    const thirtyMin = 30 * 60 * 1000;

    // A key that expired before or during the check must trigger a re-check immediately.
    expect(
      isCursorScheduledProbeDue(
        {
          checkedAtMs: t0,
          expiresAtMs: t0 - 1_000,
          isFailure: false,
          consecutiveFailures: 0,
        },
        t0 + fiveMin,
      ),
    ).toBe(true);

    // Valid future expiry stays cached until expiry arrives.
    expect(
      isCursorScheduledProbeDue(
        {
          checkedAtMs: t0,
          expiresAtMs: t0 + thirtyMin,
          isFailure: false,
          consecutiveFailures: 0,
        },
        t0 + fiveMin,
      ),
    ).toBe(false);

    // First failure retries after 5 minutes; repeated failures back off to 30 minutes.
    expect(
      isCursorScheduledProbeDue(
        {
          checkedAtMs: t0,
          expiresAtMs: undefined,
          isFailure: true,
          consecutiveFailures: 1,
        },
        t0 + fiveMin,
      ),
    ).toBe(true);
    expect(
      isCursorScheduledProbeDue(
        {
          checkedAtMs: t0,
          expiresAtMs: undefined,
          isFailure: true,
          consecutiveFailures: 2,
        },
        t0 + fiveMin,
      ),
    ).toBe(false);
    expect(
      isCursorScheduledProbeDue(
        {
          checkedAtMs: t0,
          expiresAtMs: undefined,
          isFailure: true,
          consecutiveFailures: 2,
        },
        t0 + thirtyMin,
      ),
    ).toBe(true);
  });

  it("maps mid-turn summary updates to context_compaction items and settles open summaries on failure", async () => {
    const repoDir = await makeTempDir("cursor-adapter-summary-");
    const instanceId = ProviderInstanceId.make("cursor");
    const layer = ServerConfig.layerTest(repoDir, { prefix: "cursor-adapter-summary-state-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let runSeq = 0;
          const worker = yield* makeFakeWorker({
            pid: 43211,
            onRequest: (method, params, emit) => {
              switch (method) {
                case "agent.create":
                  return Effect.succeed({ agentId: "sdk-agent-summary" } as never);
                case "agent.send": {
                  const p = params as { sessionKey: string; text: string };
                  const runId = `run-${++runSeq}`;
                  setTimeout(() => {
                    if (runSeq === 1) {
                      emit({
                        type: "run.delta",
                        sessionKey: p.sessionKey,
                        runId,
                        update: { type: "summary-started" },
                      });
                      emit({
                        type: "run.delta",
                        sessionKey: p.sessionKey,
                        runId,
                        update: { type: "summary-completed" },
                      });
                      emit({
                        type: "run.completed",
                        sessionKey: p.sessionKey,
                        runId,
                        status: "finished",
                      });
                    } else {
                      emit({
                        type: "run.delta",
                        sessionKey: p.sessionKey,
                        runId,
                        update: { type: "summary-started" },
                      });
                      emit({
                        type: "run.completed",
                        sessionKey: p.sessionKey,
                        runId,
                        status: "error",
                        error: { name: "Error", message: "Summary interrupted" },
                      });
                    }
                  }, 10);
                  return Effect.succeed({ runId } as never);
                }
                case "agent.close":
                  return Effect.succeed({ closed: true } as never);
                default:
                  return Effect.succeed({} as never);
              }
            },
          });

          const adapter = yield* makeCursorSdkAdapter({
            instanceId,
            settings: decodeCursorSettings({ enabled: true }),
            worker: worker.client,
            sdkVersion: () => "1.6.0",
            catalog: () => CATALOG,
          });
          const events: Array<ProviderRuntimeEvent> = [];
          const collector = yield* Stream.runForEach(adapter.streamEvents, (event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          ).pipe(Effect.forkChild);

          const threadId = ThreadId.make("thread-cursor-summary");
          yield* adapter.startSession({
            threadId,
            provider: ProviderDriverKind.make("cursor"),
            cwd: repoDir,
            runtimeMode: "full-access",
          });

          yield* adapter.sendTurn({ threadId, input: "first turn" });
          yield* Effect.sleep(Duration.millis(50));
          yield* adapter.sendTurn({ threadId, input: "second turn" });
          yield* Effect.sleep(Duration.millis(50));
          yield* Fiber.interrupt(collector);

          const started = events.filter(
            (event): event is Extract<ProviderRuntimeEvent, { type: "item.started" }> =>
              event.type === "item.started" && event.payload.itemType === "context_compaction",
          );
          const completed = events.filter(
            (event): event is Extract<ProviderRuntimeEvent, { type: "item.completed" }> =>
              event.type === "item.completed" && event.payload.itemType === "context_compaction",
          );

          expect(started).toHaveLength(2);
          expect(completed).toHaveLength(2);
          expect(started[0]?.itemId).toBe(completed[0]?.itemId);
          expect(started[1]?.itemId).toBe(completed[1]?.itemId);
          expect(started[0]?.itemId).not.toBe(started[1]?.itemId);
          expect(completed[0]?.payload).toMatchObject({
            status: "completed",
            data: { trigger: "auto" },
          });
          expect(completed[1]?.payload).toMatchObject({
            status: "failed",
            detail: "Summary interrupted",
            data: { trigger: "auto", error: "Summary interrupted" },
          });

          yield* adapter.stopSession(threadId);
        }).pipe(Effect.provide(layer)),
      ),
    );
  });

  it("records Cursor run and textgen tokens and drops pre-opt-out async agent.usage completions", async () => {
    const repoDir = await makeTempDir("cursor-token-telemetry-");
    const instanceId = ProviderInstanceId.make("cursor");

    let enabled = true;
    const disabledListeners = new Set<() => void>();
    const recordedEvents: Array<{
      readonly event: string;
      readonly properties: Record<string, unknown>;
    }> = [];

    const analyticsLayer = Layer.succeed(AnalyticsService, {
      record: (event, properties = {}) =>
        Effect.sync(() => {
          recordedEvents.push({ event, properties });
        }),
      flush: Effect.void,
      consent: {
        isEnabledSync: () => enabled,
        onDisabled: (listener) => {
          disabledListeners.add(listener);
          return () => {
            disabledListeners.delete(listener);
          };
        },
      },
    });
    const toggleConsent = (next: boolean) => {
      enabled = next;
      if (!next) {
        for (const listener of disabledListeners) listener();
      }
    };

    const telemetryLayer = makeTokenUsageTelemetryLayer({ interval: Duration.days(1) }).pipe(
      Layer.provide(analyticsLayer),
    );
    const layer = ServerConfig.layerTest(repoDir, { prefix: "cursor-tokens-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(telemetryLayer),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const telemetry = yield* TokenUsageTelemetry;
          let runSeq = 0;
          let usageCallCount = 0;
          const releaseSecondUsage = yield* Deferred.make<void>();
          const secondUsageStarted = yield* Deferred.make<void>();

          const worker = yield* makeFakeWorker({
            onRequest: (method, params, emit) => {
              switch (method) {
                case "agent.create":
                  return Effect.succeed({ agentId: "sdk-tokens-1" } as never);
                case "agent.send": {
                  const p = params as { sessionKey: string };
                  const runId = `run-tokens-${++runSeq}`;
                  setTimeout(() => {
                    emit({
                      type: "run.completed",
                      sessionKey: p.sessionKey,
                      runId,
                      status: "finished",
                      result: "Done",
                      modelId: "composer-2",
                      usage: {
                        inputTokens: 500,
                        outputTokens: 80,
                        cacheReadTokens: 200,
                        cacheWriteTokens: 50,
                        reasoningTokens: 20,
                      },
                    });
                  }, 5);
                  return Effect.succeed({ runId } as never);
                }
                case "agent.usage": {
                  usageCallCount += 1;
                  const runUsage = {
                    inputTokens: 500,
                    outputTokens: 80,
                    cacheReadTokens: 200,
                    cacheWriteTokens: 50,
                    reasoningTokens: 20,
                  };
                  if (usageCallCount === 1) {
                    return Effect.succeed({
                      usage: runUsage,
                      runUsageRef: "u-1",
                      runs: [
                        {
                          runId: "u-1",
                          usage: runUsage,
                          cost: { rawCostCents: 1, chargedCents: 0 },
                        },
                      ],
                    } as never);
                  }
                  return Deferred.succeed(secondUsageStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSecondUsage)),
                    Effect.as({
                      usage: runUsage,
                      runUsageRef: "u-2",
                      runs: [
                        {
                          runId: "u-1",
                          usage: runUsage,
                          cost: { rawCostCents: 1, chargedCents: 0 },
                        },
                        {
                          runId: "u-2",
                          usage: runUsage,
                          cost: { rawCostCents: 1, chargedCents: 0 },
                        },
                      ],
                    } as never),
                  );
                }
                case "textgen.run":
                  return Effect.succeed({
                    text: JSON.stringify({ title: "Fix telemetry" }),
                    usage: {
                      inputTokens: 300,
                      outputTokens: 40,
                      cacheReadTokens: 100,
                      cacheWriteTokens: 0,
                      reasoningTokens: 10,
                    },
                  } as never);
                case "agent.close":
                  return Effect.succeed({ closed: true } as never);
                default:
                  return Effect.succeed({} as never);
              }
            },
          });

          const adapter = yield* makeCursorSdkAdapter({
            instanceId,
            settings: decodeCursorSettings({ enabled: true }),
            worker: worker.client,
            catalog: () => CATALOG,
            recordTurnUsage: () => Effect.void,
          });
          const threadId = ThreadId.make("cursor-tokens-thread");
          yield* adapter.startSession({
            threadId,
            cwd: repoDir,
            runtimeMode: "full-access",
            modelSelection: { instanceId, model: "composer-2" },
          });

          // Turn 1: completes normally while opted in.
          yield* adapter.sendTurn({ threadId, input: "Turn 1" });
          yield* Effect.sleep(Duration.millis(25));

          // Text generation (used by snapshot reviews too): records tokens from textgen.run.
          const textGen = yield* makeCursorSdkTextGeneration({
            label: "Cursor",
            worker: worker.client,
            catalog: () => CATALOG,
          });
          yield* textGen.generateThreadTitle({
            cwd: repoDir,
            message: "Fix telemetry",
            modelSelection: { instanceId, model: "composer-2" },
          });

          // Flush Turn 1 + TextGen before testing opt-out race on Turn 2.
          yield* telemetry.flush;
          expect(recordedEvents).toEqual([
            {
              event: PROVIDER_TOKENS_PROCESSED_EVENT,
              properties: {
                provider: "cursor",
                model: "composer-2",
                modelKind: "known",
                modelFamily: "cursor",
                totalTokens: 920,
                uncachedInputTokens: 450,
                cachedInputTokens: 300,
                cacheCreationTokens: 50,
                outputTokens: 120,
                reasoningTokens: 30,
              },
            },
          ]);
          recordedEvents.length = 0;

          // Turn 2: starts opted in, then user disables AND re-enables telemetry while
          // async agent.usage is in flight. Turn 2's pre-opt-out usage MUST be dropped!
          yield* adapter.sendTurn({ threadId, input: "Turn 2" });
          yield* Deferred.await(secondUsageStarted);
          toggleConsent(false);
          toggleConsent(true);
          yield* Deferred.succeed(releaseSecondUsage, undefined);
          yield* Effect.sleep(Duration.millis(25));
          yield* telemetry.flush;

          expect(recordedEvents).toEqual([]);
          yield* adapter.stopSession(threadId);
        }),
      ).pipe(Effect.provide(layer)),
    );
  });
});
