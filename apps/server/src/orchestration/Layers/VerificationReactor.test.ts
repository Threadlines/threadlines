// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  EventId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationVerificationStanding,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VerificationRunId,
} from "@threadlines/contracts";
import {
  applyVerificationEvent,
  verificationFixMessageId,
  type VerificationEvent,
} from "@threadlines/shared/threadVerification";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../config.ts";
import { CheckpointRevert, type TurnPaths } from "../../checkpointing/Services/CheckpointRevert.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import {
  ProjectSetupScriptRunner,
  type ProjectSetupScriptRunnerShape,
} from "../../project/Services/ProjectSetupScriptRunner.ts";
import { setupProcessId } from "../../project/setupStatus.ts";
import { makeClearedWorktrees } from "../../vcs/clearedWorktrees.ts";
import { setupHash } from "../../vcs/storedWorktrees.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import {
  VerificationRunner,
  type VerificationExecInput,
  type VerificationExecResult,
} from "../../verification/VerificationRunner.ts";
import { WorkspaceEntries } from "../../workspace/Services/WorkspaceEntries.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { makeVerificationReactor } from "./VerificationReactor.ts";

const NOW = "2026-12-18T10:00:00.000Z";
const PROJECT = ProjectId.make("project-1");
const THREAD = ThreadId.make("thread-1");
const TURN_1 = TurnId.make("turn-1");
const TURN_2 = TurnId.make("turn-2");
const MODEL = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
};

function makeProject(
  overrides: Partial<OrchestrationProjectShell> = {},
): OrchestrationProjectShell {
  return {
    id: PROJECT,
    kind: "workspace",
    title: "Verify Repo",
    workspaceRoot: "/tmp/verify-repo",
    defaultModelSelection: null,
    scripts: [
      {
        id: "verify",
        name: "Test",
        command: "pnpm test",
        icon: "test",
        runOnWorktreeCreate: false,
        verifyOnTurnEnd: true,
        verifyMaxRetries: 2,
        verifyTimeoutSeconds: 120,
      },
    ],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeThread(overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id: THREAD,
    projectId: PROJECT,
    title: "Feature work",
    modelSelection: MODEL,
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: "main",
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: {
      turnId: TURN_1,
      state: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      assistantMessageId: MessageId.make("assistant-1"),
    },
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    agentRequests: EMPTY_AGENT_REQUEST_STATE,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    parentAttachmentEpoch: 0,
    handedBackAt: null,
    handedBackTurnId: null,
    archivedWithParentAt: null,
    childRequests: EMPTY_CHILD_REQUEST_STATE,
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [
      {
        turnId: TURN_1,
        checkpointTurnCount: 1,
        checkpointRef: "refs/threadlines/checkpoints/1" as never,
        status: "ready",
        files: [{ path: "src/app.ts", kind: "modified", additions: 4, deletions: 1 }],
        assistantMessageId: MessageId.make("assistant-1"),
        completedAt: NOW,
      },
    ],
    diffStatBaselineTurnCount: 0,
    session: {
      threadId: THREAD,
      status: "ready",
      providerName: "codex",
      runtimeMode: "auto-accept-edits",
      activeTurnId: null,
      lastError: null,
      updatedAt: NOW,
    },
    ...overrides,
  };
}

interface HarnessOptions {
  readonly project?: OrchestrationProjectShell;
  readonly thread?: OrchestrationThread;
  readonly turnRows?: ReadonlyArray<{
    readonly turnId: TurnId;
    readonly pendingMessageId: MessageId | null;
    readonly state: "running" | "completed" | "error" | "interrupted";
    readonly checkpointStatus?: "ready" | "missing" | "error" | null;
    readonly checkpointFiles?: ReadonlyArray<{ readonly path: string }>;
  }>;
  readonly onRun?: (input: VerificationExecInput) => VerificationExecResult;
  readonly startupThreadIds?: ReadonlyArray<ThreadId>;
  readonly packagesMissing?: boolean;
  /** Where the server keeps what it cleared, and how setup starts there. */
  readonly cleared?: {
    readonly stateDir: string;
    readonly setup: ProjectSetupScriptRunnerShape["runForThread"];
  };
  /** What the check last showed in this folder, in any thread. */
  readonly newestStanding?: OrchestrationVerificationStanding | undefined;
  /** Why the test edits can't be undone. */
  readonly undoFailure?: string;
}

const makeHarness = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const pubsub = yield* PubSub.unbounded<OrchestrationEvent>();
    const dispatched: OrchestrationCommand[] = [];
    const runnerCalls: VerificationExecInput[] = [];
    const undone: Array<ReadonlyArray<TurnPaths>> = [];
    const state = {
      project: options.project ?? makeProject(),
      thread: options.thread ?? makeThread(),
      turnRows: options.turnRows ?? [],
    };
    let seq = 1;

    const layer = Layer.mergeAll(
      Layer.mock(OrchestrationEngineService)({
        subscribeDomainEvents: Stream.fromPubSub(pubsub).pipe(Effect.succeed),
        dispatch: (command: OrchestrationCommand) =>
          Effect.sync(() => {
            dispatched.push(command);
            if (
              command.type === "thread.verification.start" &&
              command.threadId === state.thread.id
            ) {
              state.thread = {
                ...state.thread,
                verification: applyVerificationEvent(state.thread.verification, {
                  type: "thread.verification-started",
                  payload: command,
                } as unknown as VerificationEvent),
              };
            } else if (
              command.type === "thread.verification.finish" &&
              command.threadId === state.thread.id
            ) {
              state.thread = {
                ...state.thread,
                verification: applyVerificationEvent(state.thread.verification, {
                  type: "thread.verification-finished",
                  payload: command,
                } as unknown as VerificationEvent),
              };
            }
            return { sequence: seq++ };
          }),
      }),
      Layer.mock(ProjectionSnapshotQuery)({
        getThreadDetailById: (threadId: ThreadId) =>
          Effect.sync(() =>
            threadId === state.thread.id ? Option.some(state.thread) : Option.none(),
          ),
        getProjectShellById: (projectId: ProjectId) =>
          Effect.sync(() =>
            projectId === state.project.id ? Option.some(state.project) : Option.none(),
          ),
      }),
      Layer.mock(ProjectionThreadRepository)({
        listThreadIdsWithVerification: () => Effect.sync(() => options.startupThreadIds ?? []),
        newestVerificationStanding: () =>
          Effect.succeed(Option.fromUndefinedOr(options.newestStanding)),
      }),
      Layer.mock(ProjectionTurnRepository)({
        getByTurnId: ({ turnId }) =>
          Effect.sync(() => {
            const row = state.turnRows.find((entry) => entry.turnId === turnId);
            return row ? Option.some(row as never) : Option.none();
          }),
        listByThreadId: () => Effect.sync(() => state.turnRows as never),
      }),
      Layer.mock(VerificationRunner)({
        run: (input: VerificationExecInput) =>
          Effect.sync(() => {
            runnerCalls.push(input);
            if (options.onRun) return options.onRun(input);
            return {
              exitCode: 0,
              timedOut: false,
              cancelled: false,
              durationMs: 25,
              outputTail: "ok",
            };
          }),
        packagesMissing: () => Effect.succeed(options.packagesMissing === true),
      }),
      Layer.mock(CheckpointRevert)({
        undoTurnPaths: ({ edits }) =>
          Effect.sync(() => {
            undone.push(edits);
            return options.undoFailure ?? null;
          }),
      }),
      Layer.mock(WorkspaceEntries)({ invalidate: () => Effect.void }),
      Layer.mock(VcsStatusBroadcaster)({ refreshLocalStatus: () => Effect.succeed({} as never) }),
      options.cleared === undefined
        ? Layer.empty
        : Layer.mergeAll(
            Layer.succeed(ServerConfig, { stateDir: options.cleared.stateDir } as never),
            Layer.succeed(ProjectSetupScriptRunner, {
              runForThread: options.cleared.setup,
            }),
          ),
    );

    const reactor = yield* makeVerificationReactor.pipe(Effect.provide(layer));
    yield* reactor.start();
    // Let the forked domain-event subscription fiber attach to the PubSub.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    const emit = (
      event: Omit<
        OrchestrationEvent,
        | "sequence"
        | "eventId"
        | "commandId"
        | "causationEventId"
        | "correlationId"
        | "metadata"
        | "occurredAt"
      >,
    ) =>
      Effect.gen(function* () {
        yield* PubSub.publish(pubsub, {
          ...event,
          sequence: seq++,
          eventId: EventId.make(`evt-${seq}`),
          commandId: CommandId.make(`cmd-${seq}`),
          causationEventId: null,
          correlationId: CommandId.make(`cmd-${seq}`),
          metadata: {},
          occurredAt: NOW,
        } as OrchestrationEvent);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      });

    return { reactor, state, dispatched, runnerCalls, undone, emit };
  });

describe("VerificationReactor", () => {
  it.effect("runs verification on turn-diff-completed with file edits and finishes passed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.emit({
          aggregateKind: "thread",
          aggregateId: THREAD,
          type: "thread.turn-diff-completed",
          payload: {
            threadId: THREAD,
            turnId: TURN_1,
            checkpointTurnCount: 1,
            checkpointRef: "refs/threadlines/checkpoints/1" as never,
            status: "ready",
            files: [{ path: "src/app.ts", kind: "modified", additions: 4, deletions: 1 }],
            assistantMessageId: MessageId.make("assistant-1"),
            completedAt: NOW,
            completesTurn: true,
          },
        });
        yield* h.reactor.drain;

        expect(h.runnerCalls).toHaveLength(1);
        expect(h.runnerCalls[0]?.command).toBe("pnpm test");
        expect(h.dispatched.map((c) => c.type)).toEqual([
          "thread.verification.start",
          "thread.verification.finish",
        ]);
        const finish = h.dispatched[1] as Extract<
          OrchestrationCommand,
          { type: "thread.verification.finish" }
        >;
        expect(finish.status).toBe("passed");
        expect(finish.willRetry).toBe(false);
      }),
    ),
  );

  it.effect("skips verification when an interrupted turn is recaptured as ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makeHarness({
          thread: makeThread({
            latestTurn: {
              turnId: TURN_1,
              state: "interrupted",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: null,
            },
          }),
        });
        yield* h.emit({
          aggregateKind: "thread",
          aggregateId: THREAD,
          type: "thread.turn-diff-completed",
          payload: {
            threadId: THREAD,
            turnId: TURN_1,
            checkpointTurnCount: 1,
            checkpointRef: "refs/threadlines/checkpoints/1" as never,
            status: "ready",
            files: [{ path: "src/app.ts", kind: "modified", additions: 1, deletions: 0 }],
            assistantMessageId: null,
            completedAt: NOW,
            completesTurn: true,
          },
        });
        yield* h.reactor.drain;

        expect(h.runnerCalls).toHaveLength(0);
        expect(h.dispatched).toHaveLength(0);
      }),
    ),
  );

  it.effect(
    "skips with no_edits when zero files changed and skips when paused or in plan mode",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const noEdits = yield* makeHarness({
            thread: makeThread({
              checkpoints: [
                {
                  turnId: TURN_1,
                  checkpointTurnCount: 1,
                  checkpointRef: "refs/threadlines/checkpoints/1" as never,
                  status: "ready",
                  files: [],
                  assistantMessageId: MessageId.make("assistant-1"),
                  completedAt: NOW,
                },
              ],
            }),
          });
          yield* noEdits.reactor.ensureTurnVerified(THREAD, TURN_1);
          yield* noEdits.reactor.drain;
          expect(noEdits.runnerCalls).toHaveLength(0);
          expect(
            (
              noEdits.dispatched[0] as Extract<
                OrchestrationCommand,
                { type: "thread.verification.skip" }
              >
            )?.skipReason,
          ).toBe("no_edits");

          const paused = yield* makeHarness({
            thread: makeThread({ verification: { paused: true, runs: [] } }),
          });
          yield* paused.reactor.ensureTurnVerified(THREAD, TURN_1);
          yield* paused.reactor.drain;
          expect(paused.runnerCalls).toHaveLength(0);
          expect(
            (
              paused.dispatched[0] as Extract<
                OrchestrationCommand,
                { type: "thread.verification.skip" }
              >
            )?.skipReason,
          ).toBe("paused");

          const planMode = yield* makeHarness({
            thread: makeThread({ interactionMode: "plan" }),
          });
          yield* planMode.reactor.ensureTurnVerified(THREAD, TURN_1);
          yield* planMode.reactor.drain;
          expect(planMode.runnerCalls).toHaveLength(0);
          expect(
            (
              planMode.dispatched[0] as Extract<
                OrchestrationCommand,
                { type: "thread.verification.skip" }
              >
            )?.skipReason,
          ).toBe("plan_mode");
        }),
      ),
  );

  it.effect(
    "dispatches a verificationRetry turn on failure when retries remain, then stops at max_retries",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makeHarness({
            onRun: () => ({
              exitCode: 1,
              timedOut: false,
              cancelled: false,
              durationMs: 40,
              outputTail: "FAIL src/app.test.ts",
            }),
          });
          yield* h.reactor.ensureTurnVerified(THREAD, TURN_1);
          yield* h.reactor.drain;

          expect(h.dispatched.map((c) => c.type)).toEqual([
            "thread.verification.start",
            "thread.verification.finish",
            "thread.turn.start",
          ]);
          const finish = h.dispatched[1] as Extract<
            OrchestrationCommand,
            { type: "thread.verification.finish" }
          >;
          expect(finish.status).toBe("failed");
          expect(finish.willRetry).toBe(true);
          expect(finish.retryMessageId).toBeTruthy();

          const retryStart = h.dispatched[2] as Extract<
            OrchestrationCommand,
            { type: "thread.turn.start" }
          >;
          expect(retryStart.trigger).toBe("verificationRetry");
          expect(retryStart.message.messageId).toBe(finish.retryMessageId);

          // Now simulate a retry turn at attempt === maxRetries (2/2) failing again: must exhaust.
          const retryMsgId = MessageId.make("retry-msg-2");
          const exhausted = yield* makeHarness({
            thread: makeThread({
              latestTurn: {
                turnId: TURN_2,
                state: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: MessageId.make("assistant-2"),
              },
              messages: [
                {
                  id: retryMsgId,
                  role: "user",
                  text: "Retry 2",
                  trigger: "verificationRetry",
                  turnId: TURN_2,
                  streaming: false,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              ],
              checkpoints: [
                {
                  turnId: TURN_2,
                  checkpointTurnCount: 2,
                  checkpointRef: "refs/threadlines/checkpoints/2" as never,
                  status: "ready",
                  files: [{ path: "src/app.ts", kind: "modified", additions: 1, deletions: 1 }],
                  assistantMessageId: MessageId.make("assistant-2"),
                  completedAt: NOW,
                },
              ],
              verification: {
                paused: false,
                runs: [
                  {
                    runId: VerificationRunId.make("prev-run"),
                    turnId: TURN_1,
                    rootTurnId: TURN_1,
                    scriptId: "verify",
                    scriptName: "Test",
                    command: "pnpm test",
                    trigger: "auto",
                    status: "failed",
                    attempt: 1,
                    maxRetries: 2,
                    startedAt: NOW,
                    finishedAt: NOW,
                    durationMs: 20,
                    exitCode: 1,
                    timedOut: false,
                    outputTail: "still failing",
                    willRetry: true,
                    retryMessageId: retryMsgId,
                  },
                ],
              },
            }),
            turnRows: [{ turnId: TURN_2, pendingMessageId: retryMsgId, state: "completed" }],
            onRun: () => ({
              exitCode: 1,
              timedOut: false,
              cancelled: false,
              durationMs: 40,
              outputTail: "still failing",
            }),
          });
          yield* exhausted.reactor.ensureTurnVerified(THREAD, TURN_2);
          yield* exhausted.reactor.drain;

          expect(exhausted.dispatched.map((c) => c.type)).toEqual([
            "thread.verification.start",
            "thread.verification.finish",
          ]);
          const finalFinish = exhausted.dispatched[1] as Extract<
            OrchestrationCommand,
            { type: "thread.verification.finish" }
          >;
          expect(finalFinish.willRetry).toBe(false);
          expect(finalFinish.exhaustedReason).toBe("max_retries");
        }),
      ),
  );

  it.effect.each([
    { passedIn: "this thread", exhaustedReason: "no_changes", failureCause: undefined },
    { passedIn: "another thread", exhaustedReason: "no_changes", failureCause: undefined },
    { passedIn: "no thread", exhaustedReason: undefined, failureCause: "unresolved" },
  ])("stops when a git retry turn changed zero files (passed in $passedIn)", (expected) =>
    Effect.scoped(
      Effect.gen(function* () {
        const retryMsgId = MessageId.make("retry-msg-1");
        const passed = {
          outcome: "passed" as const,
          command: "pnpm test",
          cwd: "/tmp/verify-repo",
          turnId: TURN_1,
          at: NOW,
        };
        const h = yield* makeHarness({
          newestStanding: expected.passedIn === "another thread" ? passed : undefined,
          thread: makeThread({
            latestTurn: {
              turnId: TURN_2,
              state: "completed",
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: MessageId.make("assistant-2"),
            },
            messages: [
              {
                id: retryMsgId,
                role: "user",
                text: "Retry 1",
                trigger: "verificationRetry",
                turnId: TURN_2,
                streaming: false,
                createdAt: NOW,
                updatedAt: NOW,
              },
            ],
            checkpoints: [
              {
                turnId: TURN_2,
                checkpointTurnCount: 2,
                checkpointRef: "refs/threadlines/checkpoints/2" as never,
                status: "ready",
                files: [],
                assistantMessageId: MessageId.make("assistant-2"),
                completedAt: NOW,
              },
            ],
            verification: {
              paused: false,
              ...(expected.passedIn === "this thread" ? { standing: passed } : {}),
              runs: [
                {
                  runId: VerificationRunId.make("prev-run"),
                  turnId: TURN_1,
                  rootTurnId: TURN_1,
                  scriptId: "verify",
                  scriptName: "Test",
                  command: "pnpm test",
                  trigger: "auto",
                  status: "failed",
                  attempt: 0,
                  maxRetries: 2,
                  startedAt: NOW,
                  finishedAt: NOW,
                  durationMs: 20,
                  exitCode: 1,
                  timedOut: false,
                  outputTail: "failed",
                  willRetry: true,
                  retryMessageId: retryMsgId,
                },
              ],
            },
          }),
          turnRows: [{ turnId: TURN_2, pendingMessageId: retryMsgId, state: "completed" }],
          onRun: () => ({
            exitCode: 1,
            timedOut: false,
            cancelled: false,
            durationMs: 30,
            outputTail: "still failed",
          }),
        });
        yield* h.reactor.ensureTurnVerified(THREAD, TURN_2);
        yield* h.reactor.drain;

        expect(h.dispatched.map((c) => c.type)).toEqual([
          "thread.verification.start",
          "thread.verification.finish",
        ]);
        const finish = h.dispatched[1] as Extract<
          OrchestrationCommand,
          { type: "thread.verification.finish" }
        >;
        expect(finish.willRetry).toBe(false);
        expect(finish.exhaustedReason).toBe(expected.exhaustedReason);
        expect(finish.failureCause).toBe(expected.failureCause);
      }),
    ),
  );

  /** A turn that edited a test, started by `messageId`, whose check exits with `exitCode`. */
  const checkTestEdit = (
    input: { readonly messageId: string; readonly exitCode: number } & Pick<
      HarnessOptions,
      "undoFailure"
    >,
  ) =>
    Effect.gen(function* () {
      const messageId = MessageId.make(input.messageId);
      const thread = makeThread();
      const h = yield* makeHarness({
        thread: {
          ...thread,
          messages: [
            {
              id: messageId,
              role: "user",
              text: "Go",
              turnId: TURN_1,
              streaming: false,
              createdAt: NOW,
              updatedAt: NOW,
            },
          ],
          checkpoints: [
            {
              ...thread.checkpoints[0]!,
              checkpointTurnCount: 3,
              files: [
                { path: "src/app.ts", kind: "modified", additions: 4, deletions: 1 },
                {
                  path: "src/app.test.ts",
                  previousPath: "src/old.test.ts",
                  kind: "modified",
                  additions: 1,
                  deletions: 1,
                },
              ],
            },
          ],
        },
        turnRows: [{ turnId: TURN_1, pendingMessageId: messageId, state: "completed" }],
        onRun: () => ({
          exitCode: input.exitCode,
          timedOut: false,
          cancelled: false,
          durationMs: 5,
          outputTail: "done",
        }),
        ...(input.undoFailure ? { undoFailure: input.undoFailure } : {}),
      });
      yield* h.reactor.ensureTurnVerified(THREAD, TURN_1);
      yield* h.reactor.drain;
      return h;
    });

  it.effect("holds a fix turn's result for the user when it edited a test, whatever it was", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const exitCode of [0, 1]) {
          const h = yield* checkTestEdit({
            messageId: verificationFixMessageId("vrun-0", "key"),
            exitCode,
          });
          expect(h.dispatched.map((c) => c.type)).toEqual([
            "thread.verification.start",
            "thread.verification.finish",
          ]);
          expect(h.state.thread.verification?.runs[0]).toMatchObject({
            status: "failed",
            exitCode,
            failureCause: "tests_changed",
            changedTests: [{ path: "src/app.test.ts" }],
          });
        }
        // A turn the user asked for may change tests: it passes or retries as ever.
        const normal = yield* checkTestEdit({ messageId: "msg-1", exitCode: 0 });
        expect(normal.state.thread.verification?.runs[0]?.status).toBe("passed");

        // Moving on to other work keeps the question open. Working on that test settles it.
        const later = yield* checkTestEdit({
          messageId: verificationFixMessageId("vrun-0", "key"),
          exitCode: 0,
        });
        for (const [turn, path, status] of [
          [4, "src/other.ts", "failed"],
          [5, "src/app.test.ts", "passed"],
        ] as const) {
          const turnId = TurnId.make(`turn-${turn}`);
          const { thread } = later.state;
          later.state.thread = {
            ...thread,
            latestTurn: { ...thread.latestTurn!, turnId },
            checkpoints: [
              ...thread.checkpoints,
              {
                ...thread.checkpoints[0]!,
                turnId,
                checkpointTurnCount: turn,
                files: [{ path, kind: "modified", additions: 1, deletions: 1 }],
              },
            ],
          };
          later.state.turnRows = [
            ...later.state.turnRows,
            { turnId, pendingMessageId: MessageId.make(`msg-${turn}`), state: "completed" },
          ];
          yield* later.reactor.ensureTurnVerified(THREAD, turnId);
          yield* later.reactor.drain;
          expect(later.state.thread.verification?.runs.at(-1)).toMatchObject({ turnId, status });
        }
        yield* later.emit({
          aggregateKind: "thread",
          aggregateId: THREAD,
          type: "thread.verification-requested",
          payload: { threadId: THREAD, requestedAt: NOW },
        });
        yield* later.reactor.drain;
        expect(later.runnerCalls).toHaveLength(4);
        expect(later.state.thread.verification?.runs.at(-1)?.status).toBe("passed");
      }),
    ),
  );

  it.effect("undoes only the test edits and checks again, or says why it couldn't", () =>
    Effect.scoped(
      Effect.gen(function* () {
        for (const undoFailure of [undefined, "This file changed since that turn: a.test.ts"]) {
          const h = yield* checkTestEdit({
            messageId: verificationFixMessageId("vrun-0", "key"),
            exitCode: 0,
            ...(undoFailure ? { undoFailure } : {}),
          });
          const undoTestsOfRunId = h.state.thread.verification!.runs[0]!.runId;
          yield* h.emit({
            aggregateKind: "thread",
            aggregateId: THREAD,
            type: "thread.verification-requested",
            payload: { threadId: THREAD, undoTestsOfRunId, requestedAt: NOW },
          });
          yield* h.reactor.drain;

          expect(h.undone).toEqual([
            [{ turnId: TURN_1, paths: ["src/app.test.ts", "src/old.test.ts"] }],
          ]);
          if (undoFailure) {
            expect(h.runnerCalls).toHaveLength(1);
            expect(h.dispatched.at(-1)).toMatchObject({
              type: "thread.verification.tests.undo.fail",
              runId: undoTestsOfRunId,
              detail: undoFailure,
            });
            continue;
          }
          expect(h.state.thread.verification?.runs.at(-1)).toMatchObject({
            status: "passed",
            trigger: "manual",
            testsDecision: "undone",
          });
          // Decided once: running it again and again doesn't ask again.
          for (let again = 0; again < 2; again += 1) {
            yield* h.emit({
              aggregateKind: "thread",
              aggregateId: THREAD,
              type: "thread.verification-requested",
              payload: { threadId: THREAD, requestedAt: NOW },
            });
            yield* h.reactor.drain;
            expect(h.state.thread.verification?.runs.at(-1)?.status).toBe("passed");
          }
        }
      }),
    ),
  );

  it.effect(
    "waits for worktree setup, and spends no agent turn on a checkout that isn't ready",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const worktreePath = "/tmp/verify-worktree";
          const setup = (state: "started" | "failed") => ({
            id: EventId.make(`setup-${state}`),
            tone: "info" as const,
            kind: `setup-script.${state}`,
            summary: "Setup",
            payload: { worktreePath, setupProcessId },
            turnId: null,
            createdAt: NOW,
          });
          const h = yield* makeHarness({
            thread: makeThread({ worktreePath, activities: [setup("started")] }),
            onRun: () => ({
              exitCode: 1,
              timedOut: false,
              cancelled: false,
              durationMs: 5,
              outputTail: "FAIL",
            }),
          });
          yield* h.reactor.ensureTurnVerified(THREAD, TURN_1);
          yield* Effect.yieldNow.pipe(Effect.repeat({ times: 20 }));
          expect(h.runnerCalls).toHaveLength(0);
          expect(h.state.thread.verification?.runs).toMatchObject([
            { status: "running", waitingForSetup: true },
          ]);

          h.state.thread = { ...h.state.thread, activities: [setup("failed")] };
          yield* h.emit({
            aggregateKind: "thread",
            aggregateId: THREAD,
            type: "thread.activity-appended",
            payload: { threadId: THREAD, activity: setup("failed") },
          });
          yield* h.reactor.drain;
          expect(h.runnerCalls).toHaveLength(1);
          expect(h.dispatched.some((c) => c.type === "thread.turn.start")).toBe(false);
          expect(h.state.thread.verification?.runs).toMatchObject([
            { status: "failed", failureCause: "setup_incomplete" },
          ]);
          expect(h.state.thread.verification?.runs[0]?.waitingForSetup).toBeUndefined();

          const noPackages = yield* makeHarness({
            packagesMissing: true,
            onRun: () => ({
              exitCode: 1,
              timedOut: false,
              cancelled: false,
              durationMs: 5,
              outputTail: "Cannot find module",
            }),
          });
          yield* noPackages.reactor.ensureTurnVerified(THREAD, TURN_1);
          yield* noPackages.reactor.drain;
          expect(noPackages.dispatched.some((c) => c.type === "thread.turn.start")).toBe(false);
          expect(noPackages.state.thread.verification?.runs[0]?.failureCause).toBe(
            "packages_missing",
          );
        }),
      ),
  );

  describe("in a worktree whose packages were cleared", () => {
    const clearedWorktree = (ranSetup: boolean) =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          const base = NodeFs.realpathSync.native(
            NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "tl-check-cleared-")),
          );
          const worktreePath = NodePath.join(base, "worktree");
          const stateDir = NodePath.join(base, "state");
          NodeFs.mkdirSync(worktreePath);
          const store = makeClearedWorktrees(stateDir);
          await store.markMissing({
            path: worktreePath,
            roots: [{ path: "node_modules", markers: [".modules.yaml"] }],
            setupHash: ranSetup ? setupHash("vp install") : null,
            sinceMs: Date.now() - 60_000,
          });
          return { base, worktreePath, stateDir, store };
        }),
        ({ base }) => Effect.sync(() => NodeFs.rmSync(base, { recursive: true, force: true })),
      );
    const project = makeProject({
      scripts: [
        ...makeProject().scripts,
        {
          id: "setup",
          name: "Setup",
          command: "vp install",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
      ],
    });
    type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
    const requestCheck = (h: Harness) =>
      h.emit({
        aggregateKind: "thread",
        aggregateId: THREAD,
        type: "thread.verification-requested",
        payload: { threadId: THREAD, createdAt: NOW },
      });
    const failing = () => ({
      exitCode: 1,
      timedOut: false,
      cancelled: false,
      durationMs: 5,
      outputTail: "Cannot find module",
    });

    it.effect("says the packages are missing instead of reporting a failure", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { worktreePath, stateDir } = yield* clearedWorktree(false);
          const setup = vi.fn(() => Effect.die("setup never ran in this checkout"));
          const h = yield* makeHarness({
            project,
            thread: makeThread({ worktreePath }),
            packagesMissing: true,
            onRun: failing,
            cleared: { stateDir, setup },
          });
          yield* requestCheck(h);
          yield* h.reactor.drain;
          expect(setup).not.toHaveBeenCalled();
          expect(h.runnerCalls).toHaveLength(0);
          expect(h.dispatched.some((c) => c.type === "thread.turn.start")).toBe(false);
          expect(h.state.thread.verification?.runs).toMatchObject([
            {
              status: "failed",
              failureCause: "packages_missing",
              outputTail: expect.stringContaining("packages were cleared"),
            },
          ]);
        }),
      ),
    );

    it.effect("starts setup once, waits for it, and then runs", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { worktreePath, stateDir, store } = yield* clearedWorktree(true);
          const setupActivity = (state: "started" | "finished") => ({
            id: EventId.make(`setup-${state}`),
            tone: "info" as const,
            kind: `setup-script.${state}`,
            summary: "Setup",
            payload: { worktreePath, setupProcessId },
            turnId: null,
            createdAt: NOW,
          });
          const setup = vi.fn(() =>
            Effect.sync(() => {
              h.state.thread = { ...h.state.thread, activities: [setupActivity("started")] };
              return {
                status: "started" as const,
                scriptId: "setup",
                scriptName: "Setup",
                terminalId: "setup-tab",
                cwd: worktreePath,
              };
            }),
          );
          const h: Harness = yield* makeHarness({
            project,
            thread: makeThread({ worktreePath }),
            cleared: { stateDir, setup },
          });
          yield* requestCheck(h);
          yield* Effect.promise(() => vi.waitFor(() => expect(setup).toHaveBeenCalledOnce()));
          yield* Effect.promise(() =>
            vi.waitFor(() =>
              expect(h.state.thread.verification?.runs).toMatchObject([
                { status: "running", waitingForSetup: true },
              ]),
            ),
          );
          expect(h.runnerCalls).toHaveLength(0);

          yield* Effect.promise(() => store.packagesBack(worktreePath));
          const finished = setupActivity("finished");
          h.state.thread = { ...h.state.thread, activities: [finished] };
          yield* h.emit({
            aggregateKind: "thread",
            aggregateId: THREAD,
            type: "thread.activity-appended",
            payload: { threadId: THREAD, activity: finished },
          });
          yield* h.reactor.drain;
          expect(setup).toHaveBeenCalledOnce();
          expect(h.runnerCalls).toHaveLength(1);
          expect(h.state.thread.verification?.runs).toMatchObject([{ status: "passed" }]);
        }),
      ),
    );
  });

  it.effect("runs manual verification without auto-retry on failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makeHarness({
          onRun: () => ({
            exitCode: 1,
            timedOut: false,
            cancelled: false,
            durationMs: 15,
            outputTail: "manual fail",
          }),
        });
        yield* h.emit({
          aggregateKind: "thread",
          aggregateId: THREAD,
          type: "thread.verification-requested",
          payload: {
            threadId: THREAD,
            createdAt: NOW,
          },
        });
        yield* h.reactor.drain;

        expect(h.dispatched.map((c) => c.type)).toEqual([
          "thread.verification.start",
          "thread.verification.finish",
        ]);
        const finish = h.dispatched[1] as Extract<
          OrchestrationCommand,
          { type: "thread.verification.finish" }
        >;
        expect(finish.willRetry).toBe(false);
        expect(finish.exhaustedReason).toBe("manual");
      }),
    ),
  );

  it.effect(
    "detects command_execution edits on non-git checkouts and cancels stale runs on startup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const nonGit = yield* makeHarness({
            thread: makeThread({
              branch: null,
              checkpoints: [],
              activities: [
                {
                  id: EventId.make("act-1"),
                  tone: "tool",
                  kind: "tool.completed",
                  summary: "Ran shell command",
                  payload: { itemType: "command_execution" },
                  turnId: TURN_1,
                  createdAt: NOW,
                },
              ],
            }),
          });
          yield* nonGit.emit({
            aggregateKind: "thread",
            aggregateId: THREAD,
            type: "thread.turn-completed",
            payload: {
              threadId: THREAD,
              turnId: TURN_1,
              state: "completed",
              completedAt: NOW,
            },
          });
          yield* nonGit.reactor.drain;
          expect(nonGit.runnerCalls).toHaveLength(1);

          // Startup recovery cancels stale live runs with server_restart.
          const recovering = yield* makeHarness({
            startupThreadIds: [THREAD],
            thread: makeThread({
              verification: {
                paused: false,
                runs: [
                  {
                    runId: VerificationRunId.make("stale-run"),
                    turnId: TURN_1,
                    rootTurnId: TURN_1,
                    scriptId: "verify",
                    scriptName: "Test",
                    command: "pnpm test",
                    trigger: "auto",
                    status: "running",
                    attempt: 0,
                    maxRetries: 2,
                    startedAt: NOW,
                  },
                ],
              },
            }),
          });
          expect(recovering.dispatched.map((c) => c.type)).toEqual(["thread.verification.cancel"]);
          const cancel = recovering.dispatched[0] as Extract<
            OrchestrationCommand,
            { type: "thread.verification.cancel" }
          >;
          expect(cancel.reason).toBe("server_restart");
        }),
      ),
  );

  it.effect(
    "clears pending retry when verify script is removed or retry session aborts, and skips read-only commands outside Git",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const retryMsgId = MessageId.make("retry-msg-abort");
          const pendingRun = {
            runId: VerificationRunId.make("pending-run-1"),
            turnId: TURN_1,
            rootTurnId: TURN_1,
            scriptId: "verify",
            scriptName: "Test",
            command: "pnpm test",
            trigger: "auto" as const,
            status: "failed" as const,
            attempt: 0,
            maxRetries: 2,
            startedAt: NOW,
            finishedAt: NOW,
            durationMs: 10,
            exitCode: 1,
            timedOut: false,
            outputTail: "fail",
            willRetry: true,
            retryMessageId: retryMsgId,
          };

          // Script removed mid-retry cancels the pending retry instead of leaving it live forever.
          const removedScript = yield* makeHarness({
            project: makeProject({ scripts: [] }),
            thread: makeThread({
              latestTurn: {
                turnId: TURN_2,
                state: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: null,
              },
              verification: { paused: false, runs: [pendingRun] },
            }),
          });
          yield* removedScript.reactor.ensureTurnVerified(THREAD, TURN_2);
          yield* removedScript.reactor.drain;
          expect(removedScript.dispatched.map((c) => c.type)).toEqual([
            "thread.verification.cancel",
          ]);

          // Provider-aborted retry (session ready + latestTurn interrupted, no turn-completed) clears willRetry.
          const aborted = yield* makeHarness({
            thread: makeThread({
              latestTurn: {
                turnId: TURN_2,
                state: "interrupted",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: null,
              },
              session: {
                threadId: THREAD,
                status: "ready",
                providerName: "codex",
                runtimeMode: "auto-accept-edits",
                activeTurnId: null,
                lastError: null,
                updatedAt: NOW,
              },
              verification: { paused: false, runs: [pendingRun] },
            }),
            turnRows: [{ turnId: TURN_2, pendingMessageId: retryMsgId, state: "interrupted" }],
          });
          yield* aborted.emit({
            aggregateKind: "thread",
            aggregateId: THREAD,
            type: "thread.session-set",
            payload: {
              threadId: THREAD,
              session: aborted.state.thread.session!,
            },
          });
          yield* aborted.reactor.drain;
          expect(aborted.dispatched.map((c) => c.type)).toEqual(["thread.verification.retry.fail"]);

          // Non-git read-only command ("pwd") does not count as an edit.
          const nonGitReadOnly = yield* makeHarness({
            thread: makeThread({
              branch: null,
              checkpoints: [],
              activities: [
                {
                  id: EventId.make("act-pwd"),
                  tone: "tool",
                  kind: "tool.completed",
                  summary: "Ran shell command",
                  payload: { itemType: "command_execution", command: "pwd" },
                  turnId: TURN_1,
                  createdAt: NOW,
                },
              ],
            }),
          });
          yield* nonGitReadOnly.reactor.ensureTurnVerified(THREAD, TURN_1);
          yield* nonGitReadOnly.reactor.drain;
          expect(nonGitReadOnly.runnerCalls).toHaveLength(0);
          expect(nonGitReadOnly.dispatched.map((c) => c.type)).toEqual([
            "thread.verification.skip",
          ]);
        }),
      ),
  );
});
