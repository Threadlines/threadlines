import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CursorSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  ThreadId,
} from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { NodeServices } from "@effect/platform-node";
import { afterEach, describe, expect, it } from "vitest";

import { ServerConfig } from "../../config.ts";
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
  CursorSdkWorkerEvent,
} from "../cursorSdk/CursorSdkProtocol.ts";
import {
  CursorSdkWorkerError,
  type CursorSdkWorkerClientShape,
} from "../cursorSdk/CursorSdkWorkerClient.ts";
import { makeCursorSdkAdapter } from "./CursorSdkAdapter.ts";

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
            catalog: () => CATALOG,
          });

          // 1. listProcesses exposes the shared worker pid
          expect(yield* adapter.listProcesses!()).toEqual([{ kind: "shared", pid: 43210 }]);

          // 2. warmUpStandby triggers workspace.prewarm and releaseCwdCache triggers workspace.release
          yield* adapter.warmUpStandby!({
            threadId: ThreadId.make("pool:proj-1"),
            cwd: repoDir,
            runtimeMode: "auto",
          });
          expect(worker.calls.some((c) => c.method === "workspace.prewarm")).toBe(true);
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
          expect(fallbackSession.resumeFailed).toBe(true);
          expect(worker.calls.some((c) => c.method === "agent.resume")).toBe(false);
          const parsedFallback = parseCursorSdkResumeCursor(fallbackSession.resumeCursor);
          expect(parsedFallback?.kind).toBe("cursor-sdk");
          // Stopping unused session cleans it from store (deleteFromStore: true)
          yield* adapter.stopSession(ThreadId.make("legacy-fallback"));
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
          expect(worker.calls.some((c) => c.method === "agent.rewind")).toBe(true);

          // Stopping a used session keeps it on disk (deleteFromStore: false)
          yield* adapter.stopSession(threadId);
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
});
