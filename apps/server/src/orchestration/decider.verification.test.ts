import {
  ChildRequestBatchId,
  ChildRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VerificationRunId,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationVerificationRun,
  type ProjectScript,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { userAskedForTurn } from "./continueTurns.ts";
import { decideOrchestrationCommand } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";

const NOW = "2026-12-18T10:00:00.000Z";
const PROJECT = ProjectId.make("project-verify");
const PARENT = ThreadId.make("thread-parent");
const THREAD = ThreadId.make("thread-verify");
const TURN_1 = TurnId.make("turn-1");
const RUN_1 = VerificationRunId.make("vrun-1");
const MODEL = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
};

let seq = 1;
async function applyEvents(
  model: OrchestrationReadModel,
  events: OrchestrationEvent | ReadonlyArray<OrchestrationEvent>,
): Promise<OrchestrationReadModel> {
  let next = model;
  const list = Array.isArray(events) ? events : [events];
  for (const event of list) {
    next = await Effect.runPromise(
      projectEvent(next, {
        ...event,
        sequence: seq++,
      }),
    );
  }
  return next;
}

function makeEvent<T extends OrchestrationEvent["type"]>(
  type: T,
  aggregateKind: "project" | "thread",
  aggregateId: ProjectId | ThreadId,
  payload: Extract<OrchestrationEvent, { type: T }>["payload"],
): OrchestrationEvent {
  const id = seq;
  return {
    sequence: id,
    eventId: EventId.make(`evt-${id}`),
    aggregateKind,
    aggregateId,
    type,
    occurredAt: NOW,
    commandId: CommandId.make(`cmd-${id}`),
    causationEventId: null,
    correlationId: CommandId.make(`cmd-${id}`),
    metadata: {},
    payload,
  } as unknown as OrchestrationEvent;
}

async function seedProjectAndThread(options?: { withVerifyScript?: boolean }) {
  let model = createEmptyReadModel(NOW);
  model = await applyEvents(
    model,
    makeEvent("project.created", "project", PROJECT, {
      projectId: PROJECT,
      kind: "workspace",
      title: "Verify Repo",
      workspaceRoot: "/tmp/verify-repo",
      defaultModelSelection: null,
      scripts:
        options?.withVerifyScript === false
          ? []
          : [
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
    }),
  );
  model = await applyEvents(
    model,
    makeEvent("thread.created", "thread", THREAD, {
      threadId: THREAD,
      projectId: PROJECT,
      title: "Verify thread",
      modelSelection: MODEL,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "auto-accept-edits",
      branch: null,
      worktreePath: null,
      createdAt: NOW,
      updatedAt: NOW,
    }),
  );
  return model;
}

function makeRun(
  overrides: Partial<OrchestrationVerificationRun> = {},
): OrchestrationVerificationRun {
  return {
    runId: RUN_1,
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
    ...overrides,
  };
}

const decide = (
  readModel: OrchestrationReadModel,
  command: Parameters<typeof decideOrchestrationCommand>[0]["command"],
) => Effect.runPromise(decideOrchestrationCommand({ command, readModel }));

describe("decider verification", () => {
  it("keeps several checks, also when an older app that knows one saves the project", async () => {
    const check = (id: string, verifyOnTurnEnd: boolean | undefined): ProjectScript => ({
      id,
      name: id,
      command: `pnpm ${id}`,
      icon: "test",
      runOnWorktreeCreate: false,
      ...(verifyOnTurnEnd !== undefined ? { verifyOnTurnEnd } : {}),
      verifyMaxRetries: 2,
      verifyTimeoutSeconds: 120,
    });
    const save = (scripts: ReadonlyArray<ProjectScript>) => ({
      type: "project.meta.update" as const,
      commandId: CommandId.make("cmd-save"),
      projectId: PROJECT,
      scripts,
    });
    const seeded = await seedProjectAndThread({ withVerifyScript: false });
    const both = [check("test", true), check("lint", true)];
    const saved = await decide(seeded, save(both));
    expect(saved).toMatchObject({ payload: { scripts: both } });

    const model = await applyEvents(seeded, saved as OrchestrationEvent);
    // The older app turns the others off when it saves one.
    const older = [check("test", undefined), check("lint", true)];
    expect(await decide(model, save(older))).toMatchObject({ payload: { scripts: both } });

    // All checks run, so the request names none of them.
    const request = await decide(model, {
      type: "thread.verification.run",
      commandId: CommandId.make("cmd-run"),
      threadId: THREAD,
      createdAt: NOW,
    });
    expect((request as OrchestrationEvent).payload).not.toHaveProperty("scriptId");
  });

  it("cancels an active verification run on user stop, new turn, pause, and archive", async () => {
    const base = await seedProjectAndThread();
    const withRunning = await applyEvents(
      base,
      makeEvent("thread.verification-started", "thread", THREAD, {
        threadId: THREAD,
        run: makeRun(),
      }),
    );

    const onInterrupt = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-interrupt"),
          threadId: THREAD,
          createdAt: NOW,
        },
        readModel: withRunning,
      }),
    );
    const interruptEvents = Array.isArray(onInterrupt) ? onInterrupt : [onInterrupt];
    expect(interruptEvents.some((e) => e.type === "thread.verification-cancelled")).toBe(true);

    const onPause = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.verification.pause.set",
          commandId: CommandId.make("cmd-pause"),
          threadId: THREAD,
          paused: true,
          createdAt: NOW,
        },
        readModel: withRunning,
      }),
    );
    const pauseEvents = Array.isArray(onPause) ? onPause : [onPause];
    expect(pauseEvents.map((e) => e.type)).toEqual([
      "thread.verification-pause-set",
      "thread.verification-cancelled",
    ]);

    const onUserTurn = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-user-turn"),
          threadId: THREAD,
          message: {
            messageId: MessageId.make("msg-user-2"),
            role: "user",
            text: "Wait, do something else",
            attachments: [],
          },
          modelSelection: MODEL,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          createdAt: NOW,
        },
        readModel: withRunning,
      }),
    );
    const turnEvents = Array.isArray(onUserTurn) ? onUserTurn : [onUserTurn];
    expect(turnEvents.some((e) => e.type === "thread.verification-cancelled")).toBe(true);

    const onArchive = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.archive",
          commandId: CommandId.make("cmd-archive"),
          threadId: THREAD,
        },
        readModel: withRunning,
      }),
    );
    const archiveEvents = Array.isArray(onArchive) ? onArchive : [onArchive];
    expect(archiveEvents.some((e) => e.type === "thread.verification-cancelled")).toBe(true);
  });

  it("lets the user keep or undo test edits once, and never restarts a stopped wait", async () => {
    const seeded = await seedProjectAndThread();
    const keep = {
      type: "thread.verification.tests.keep",
      commandId: CommandId.make("cmd-keep"),
      threadId: THREAD,
      runId: RUN_1,
      createdAt: NOW,
    } as const;

    for (const [exitCode, status] of [
      [0, "passed"],
      [1, "failed"],
    ] as const) {
      const undecided = await applyEvents(
        seeded,
        makeEvent("thread.verification-started", "thread", THREAD, {
          threadId: THREAD,
          run: makeRun({
            status: "failed",
            exitCode,
            failureCause: "tests_changed",
            changedTests: [{ path: "a.test.ts", turnId: TURN_1 }],
          }),
        }),
      );
      const kept = await decide(undecided, keep);
      expect(kept).toMatchObject({
        type: "thread.verification-finished",
        payload: { status, exitCode, testsDecision: "kept", failureCause: null },
      });
      const decided = await applyEvents(undecided, kept as OrchestrationEvent);
      await expect(decide(decided, keep)).rejects.toThrow("already kept or undid");

      const undo = {
        type: "thread.verification.run",
        commandId: CommandId.make("cmd-undo"),
        threadId: THREAD,
        undoTestsOfRunId: RUN_1,
        createdAt: NOW,
      } as const;
      const undone = await decide(undecided, undo);
      expect(undone).toMatchObject({
        type: "thread.verification-requested",
        payload: { undoTestsOfRunId: RUN_1 },
      });
      // Every check runs again, not only the one of that run.
      expect((undone as OrchestrationEvent).payload).not.toHaveProperty("scriptId");
      // An undo elsewhere already started a newer check: this card is out of date.
      const superseded = await applyEvents(
        undecided,
        makeEvent("thread.verification-started", "thread", THREAD, {
          threadId: THREAD,
          run: makeRun({ runId: VerificationRunId.make("vrun-2") }),
        }),
      );
      await expect(decide(superseded, keep)).rejects.toThrow("newer check");
      await expect(decide(superseded, undo)).rejects.toThrow("newer check");
    }

    const stopped = await applyEvents(
      seeded,
      makeEvent("thread.verification-started", "thread", THREAD, {
        threadId: THREAD,
        run: makeRun({ status: "cancelled", waitingForSetup: true }),
      }),
    );
    await expect(
      decide(stopped, {
        type: "thread.verification.start",
        commandId: CommandId.make("cmd-start-again"),
        threadId: THREAD,
        run: makeRun(),
        createdAt: NOW,
      }),
    ).rejects.toThrow("no longer running");
  });

  it("cancels live verification when checkpoint revert is requested", async () => {
    const base = await seedProjectAndThread();
    const withRunning = await applyEvents(
      base,
      makeEvent("thread.verification-started", "thread", THREAD, {
        threadId: THREAD,
        run: makeRun(),
      }),
    );

    const result = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.checkpoint.revert",
          commandId: CommandId.make("cmd-revert"),
          threadId: THREAD,
          turnCount: 0,
          createdAt: NOW,
        },
        readModel: withRunning,
      }),
    );

    const events = Array.isArray(result) ? result : [result];
    expect(events.map((e) => e.type)).toEqual([
      "thread.verification-cancelled",
      "thread.checkpoint-revert-requested",
    ]);
  });

  it("rejects stale verificationRetry turn start after cancellation or pause, and rejects manual verify while a turn is running", async () => {
    const base = await seedProjectAndThread();
    const retryMsgId = MessageId.make("msg-stale-retry");
    const cancelledModel = {
      ...base,
      threads: base.threads.map((t) =>
        t.id === THREAD
          ? {
              ...t,
              latestTurn: {
                turnId: TURN_1,
                state: "completed" as const,
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                assistantMessageId: null,
              },
              verification: {
                paused: false,
                runs: [
                  makeRun({
                    status: "failed",
                    willRetry: false,
                    retryMessageId: retryMsgId,
                    exhaustedReason: "cancelled",
                  }),
                ],
              },
            }
          : t,
      ),
    };

    const staleRetryExit = await Effect.runPromiseExit(
      decideOrchestrationCommand({
        command: {
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-stale-retry"),
          threadId: THREAD,
          message: {
            messageId: retryMsgId,
            role: "user",
            text: "Stale retry",
            attachments: [],
          },
          trigger: "verificationRetry",
          modelSelection: MODEL,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          createdAt: NOW,
        },
        readModel: cancelledModel,
      }),
    );
    expect(staleRetryExit._tag).toBe("Failure");

    const runningTurnModel = {
      ...base,
      threads: base.threads.map((t) =>
        t.id === THREAD
          ? {
              ...t,
              latestTurn: {
                turnId: TURN_1,
                state: "running" as const,
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: null,
                assistantMessageId: null,
              },
            }
          : t,
      ),
    };
    const manualDuringTurnExit = await Effect.runPromiseExit(
      decideOrchestrationCommand({
        command: {
          type: "thread.verification.run",
          commandId: CommandId.make("cmd-manual-while-running"),
          threadId: THREAD,
          createdAt: NOW,
        },
        readModel: runningTurnModel,
      }),
    );
    expect(manualDuringTurnExit._tag).toBe("Failure");
  });

  it("rebinds a held child request on verificationRetry without creating a duplicate owedReport", async () => {
    let model = await seedProjectAndThread();
    model = await applyEvents(
      model,
      makeEvent("thread.created", "thread", PARENT, {
        threadId: PARENT,
        projectId: PROJECT,
        title: "Parent thread",
        modelSelection: MODEL,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "auto-accept-edits",
        branch: null,
        worktreePath: null,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    // Mark THREAD as a child of PARENT with an open awaiting_background request
    // and an owed report on the failed turn.
    const failedTurnMessageId = MessageId.make("msg-child-1");
    const retryMessageId = MessageId.make("msg-child-retry");
    const requestId = ChildRequestId.make("creq-1");
    model = {
      ...model,
      threads: model.threads.map((t) => {
        if (t.id === PARENT) {
          return {
            ...t,
            childRequests: {
              ...t.childRequests,
              open: [
                {
                  requestId,
                  batchId: ChildRequestBatchId.make("batch-1"),
                  kind: "start",
                  from: { participantId: null },
                  callerTurnId: TurnId.make("parent-turn-1"),
                  deliveryEpoch: 0,
                  status: "awaiting_background",
                  candidateTurnId: TURN_1,
                  childThreadId: THREAD,
                  childMessageId: failedTurnMessageId,
                  launch: {
                    title: "Verify thread",
                    prompt: "Do the work",
                    modelSelection: MODEL,
                    runtimeMode: "auto-accept-edits",
                    interactionMode: "default",
                    reportBack: true,
                    runSetup: false,
                    workspace: { kind: "project_folder" },
                  },
                  createdAt: NOW,
                },
              ],
            },
          };
        }
        if (t.id === THREAD) {
          return {
            ...t,
            parentThreadId: PARENT,
            attachedToParent: true,
            latestTurn: {
              turnId: TURN_1,
              state: "completed" as const,
              requestedAt: NOW,
              startedAt: NOW,
              completedAt: NOW,
              assistantMessageId: null,
            },
            childRequests: {
              ...t.childRequests,
              owedReports: [
                {
                  deliveryEpoch: 0,
                  attachmentEpoch: 0,
                  turnId: TURN_1,
                  createdAt: NOW,
                },
              ],
            },
            verification: {
              paused: false,
              runs: [
                makeRun({
                  status: "failed",
                  willRetry: true,
                  retryMessageId,
                }),
              ],
            },
          };
        }
        return t;
      }),
    };

    const result = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-verify-retry"),
          threadId: THREAD,
          message: {
            messageId: retryMessageId,
            role: "user",
            text: "Fix failing verification",
            attachments: [],
          },
          trigger: "verificationRetry",
          modelSelection: MODEL,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          createdAt: NOW,
        },
        readModel: model,
      }),
    );

    const events = Array.isArray(result) ? result : [result];
    const rebound = events.find((e) => e.type === "thread.child-request-updated");
    expect(rebound).toBeDefined();
    expect(rebound?.payload).toMatchObject({
      threadId: PARENT,
      requestId,
      status: "running",
      childMessageId: retryMessageId,
    });
    // Must drop the stale owedReport for the failed turn and NOT create a duplicate owedReport.
    expect(events.some((e) => e.type === "thread.child-report-dropped")).toBe(true);
    expect(events.some((e) => e.type === "thread.child-report-owed")).toBe(false);
  });

  it("does not treat verificationRetry as userAskedForTurn in continueTurns", () => {
    expect(
      userAskedForTurn({
        id: MessageId.make("m1"),
        role: "user",
        text: "Retry",
        trigger: "verificationRetry",
        turnId: null,
        streaming: false,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toBe(false);
    expect(
      userAskedForTurn({
        id: MessageId.make("m2"),
        role: "user",
        text: "Continue",
        trigger: "serverRestart",
        turnId: null,
        streaming: false,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ).toBe(true);
  });
});
