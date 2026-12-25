import {
  type CommandId,
  EventId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationSession,
  type OrchestrationThreadShell,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@threadlines/contracts";
import {
  type AutoArchiveInactiveThreadsDays,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
} from "@threadlines/contracts/settings";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { OrchestrationCommandInvariantError } from "../Errors.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { ThreadAutoArchiveSweeper } from "../Services/ThreadAutoArchiveSweeper.ts";
import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  ScheduledTaskRepository,
  ScheduledTaskRepositoryLive,
  type ScheduledTaskRepositoryShape,
} from "../../scheduled/ScheduledTaskRepository.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../../serverSettings.ts";
import { makeThreadAutoArchiveSweeperLive } from "./ThreadAutoArchiveSweeper.ts";

const NOW_MS = Date.now();
const PROJECT_ID = ProjectId.make("project-thread-auto-archive");
const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
} as const;

function daysAgo(days: number): string {
  return new Date(NOW_MS - days * 24 * 60 * 60 * 1_000).toISOString();
}

function thread(
  id: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return {
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: daysAgo(45),
    updatedAt: daysAgo(45),
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    session: null,
    latestUserMessageAt: daysAgo(45),
    hasPendingApprovals: false,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    handedBackAt: null,
    handedBackTurnId: null,
    awaitedChildThreadCount: 0,
    pendingChildApproval: false,
    pendingSettingsChange: false,
    pendingSecretRequest: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    diffStatBaselineTurnCount: 0,
    ...overrides,
  };
}

function runningSession(threadId: ThreadId): OrchestrationSession {
  return {
    threadId,
    status: "running",
    providerName: "codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    runtimeMode: "full-access",
    activeTurnId: null,
    pendingBackgroundTaskCount: 0,
    lastError: null,
    updatedAt: daysAgo(45),
  };
}

function makeSnapshotQuery(
  threads: readonly OrchestrationThreadShell[],
  leadThreadId?: ThreadId,
  /** A thread as read right before its archive, when it changed since the snapshot. */
  latest: Readonly<Record<string, OrchestrationThreadShell>> = {},
  failingLookupThreadIds?: ReadonlySet<ThreadId>,
): ProjectionSnapshotQueryShape {
  const shellSnapshot = {
    snapshotSequence: 1,
    projects:
      leadThreadId === undefined
        ? []
        : [
            {
              id: PROJECT_ID,
              kind: "workspace" as const,
              title: "Project",
              workspaceRoot: "/repo/project",
              defaultModelSelection: null,
              scripts: [],
              leadThreadId,
              createdAt: daysAgo(60),
              updatedAt: daysAgo(60),
            },
          ],
    threads: [...threads],
    updatedAt: new Date(NOW_MS).toISOString(),
  };
  return {
    getProjectCatalog: () => Effect.die("unused"),
    getCommandReadModel: () => Effect.die("unused"),
    getSnapshot: () => Effect.die("unused"),
    listRunningWorkflowRuns: () => Effect.succeed([]),
    listArchivedThreadsLiveState: () => Effect.succeed([]),
    getShellSnapshot: () => Effect.succeed(shellSnapshot),
    getArchivedShellSnapshot: () => Effect.die("unused"),
    getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 1 }),
    getCounts: () => Effect.die("unused"),
    getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
    isProjectPhoneAlertsMuted: () => Effect.succeed(false),
    listProjectShells: () => Effect.die("unused"),
    getProjectShellById: () => Effect.succeed(Option.none()),
    getThreadCheckpointContext: () => Effect.succeed(Option.none()),
    getFullThreadDiffContext: () => Effect.succeed(Option.none()),
    listThreadDiffStatBaselines: () => Effect.succeed([]),
    listThreadTurnOverlapsSince: () => Effect.succeed([]),
    listThreadIdsWithOpenAgentRequests: () => Effect.succeed([]),
    listClaimedSettingsChanges: () => Effect.succeed([]),
    listSecretRequests: () => Effect.succeed([]),
    listThreadShells: () => Effect.succeed([]),
    getThreadShellById: (threadId) =>
      failingLookupThreadIds?.has(threadId) === true
        ? Effect.fail(
            new PersistenceSqlError({
              operation: "getThreadShellById",
              detail: "simulated shell lookup failure",
            }),
          )
        : Effect.succeed(
            Option.fromNullishOr(
              latest[threadId] ?? threads.find((entry) => entry.id === threadId),
            ),
          ),
    getTurnActivities: () => Effect.succeed([]),
    getThreadMessage: () => Effect.succeed(Option.none()),
    hasAssistantMessageForTurn: () => Effect.succeed(false),
    getThreadIngestionContext: () => Effect.succeed(Option.none()),
    listThreadsWithMove: () => Effect.succeed([]),
    isThreadWorkspacePathInUse: () => Effect.succeed(false),
    getThreadDetailById: () => Effect.succeed(Option.none()),
  };
}

describe("ThreadAutoArchiveSweeper", () => {
  let runtime: ManagedRuntime.ManagedRuntime<ThreadAutoArchiveSweeper, unknown> | null = null;

  afterEach(async () => {
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  });

  async function createHarness(input: {
    readonly inactiveDays: AutoArchiveInactiveThreadsDays;
    readonly threads: readonly OrchestrationThreadShell[];
    readonly leadThreadId?: ThreadId;
    readonly failingThreadIds?: ReadonlySet<ThreadId>;
    readonly failingLookupThreadIds?: ReadonlySet<ThreadId>;
    readonly settingsShape?: ServerSettingsShape;
    /** The children each parent's archive takes along, as the decider would decide. */
    readonly takesAlong?: Readonly<Record<string, readonly string[]>>;
    readonly latest?: Readonly<Record<string, OrchestrationThreadShell>>;
    readonly withScheduledTaskRepository?: boolean;
  }) {
    const dispatched: Array<Extract<OrchestrationCommand, { type: "thread.archive" }>> = [];
    const stopped: string[] = [];
    // What the archives wrote: each child taken along gets its own archived event.
    const written: OrchestrationEvent[] = [];
    const writeArchived = (commandId: CommandId, threadId: string) =>
      written.push({
        sequence: written.length + 2,
        eventId: EventId.make(`event-${written.length}`),
        type: "thread.archived",
        aggregateKind: "thread",
        aggregateId: ThreadId.make(threadId),
        occurredAt: new Date(NOW_MS).toISOString(),
        commandId,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          threadId: ThreadId.make(threadId),
          archivedAt: new Date(NOW_MS).toISOString(),
          updatedAt: new Date(NOW_MS).toISOString(),
        },
      } as OrchestrationEvent);
    let onDispatch: (() => void) | null = null;
    // Bounded so a regression that never dispatches fails in seconds instead
    // of hanging until the suite-wide timeout.
    const nextDispatch = () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no archive dispatched")), 5_000);
        onDispatch = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    const orchestrationEngine: OrchestrationEngineShape = {
      readEvents: (fromSequenceExclusive) =>
        Stream.fromIterable(written.filter((event) => event.sequence > fromSequenceExclusive)),
      readThreadEvents: () => Effect.succeed([]),
      getCommandReceipt: () => Effect.succeed(Option.none()),
      dispatch: (command) => {
        if (command.type === "thread.session.stop") {
          return Effect.sync(() => {
            stopped.push(command.threadId);
            return { sequence: 0 };
          });
        }
        if (command.type !== "thread.archive") {
          return Effect.die(`Unexpected command: ${command.type}`);
        }
        return Effect.sync(() => {
          dispatched.push(command);
          onDispatch?.();
        }).pipe(
          Effect.andThen(
            input.failingThreadIds?.has(command.threadId) === true
              ? Effect.fail(
                  new OrchestrationCommandInvariantError({
                    commandType: command.type,
                    detail: "test dispatch failure",
                  }),
                )
              : Effect.sync(() => {
                  writeArchived(command.commandId, command.threadId);
                  for (const child of input.takesAlong?.[command.threadId] ?? []) {
                    writeArchived(command.commandId, child);
                  }
                  return { sequence: written.length + 1 };
                }),
          ),
        );
      },
      streamDomainEvents: Stream.empty,
      subscribeDomainEvents: Effect.succeed(Stream.empty),
    };
    const baseLayer = makeThreadAutoArchiveSweeperLive({ sweepIntervalMs: 60_000 }).pipe(
      Layer.provideMerge(
        input.settingsShape === undefined
          ? ServerSettingsService.layerTest({
              autoArchiveInactiveThreadsDays: input.inactiveDays,
            })
          : Layer.succeed(ServerSettingsService, input.settingsShape),
      ),
      Layer.provideMerge(
        Layer.succeed(
          ProjectionSnapshotQuery,
          makeSnapshotQuery(
            input.threads,
            input.leadThreadId,
            input.latest,
            input.failingLookupThreadIds,
          ),
        ),
      ),
      Layer.provideMerge(Layer.succeed(OrchestrationEngineService, orchestrationEngine)),
    );
    let scheduleRepo: ScheduledTaskRepositoryShape | null = null;
    if (input.withScheduledTaskRepository) {
      const repoLayer = baseLayer.pipe(
        Layer.provideMerge(
          ScheduledTaskRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory)),
        ),
      );
      const repoRuntime = ManagedRuntime.make(repoLayer);
      runtime = repoRuntime;
      scheduleRepo = await repoRuntime.runPromise(Effect.service(ScheduledTaskRepository));
    } else {
      runtime = ManagedRuntime.make(baseLayer);
    }
    const sweeper = await runtime.runPromise(Effect.service(ThreadAutoArchiveSweeper));
    return { dispatched, stopped, nextDispatch, sweeper, scheduleRepo };
  }

  it("archives nothing when disabled", async () => {
    const { dispatched, sweeper } = await createHarness({
      inactiveDays: 0,
      threads: [thread("inactive")],
    });

    expect(await runtime!.runPromise(sweeper.sweepNow())).toBe(0);
    expect(dispatched).toEqual([]);
  });

  it("archives an inactive unprotected thread", async () => {
    const candidate = thread("inactive");
    const { dispatched, sweeper } = await createHarness({
      inactiveDays: 30,
      threads: [candidate],
    });

    expect(await runtime!.runPromise(sweeper.sweepNow())).toBe(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toEqual({
      type: "thread.archive",
      commandId: expect.stringContaining(`thread-auto-archive:${candidate.id}:`),
      threadId: candidate.id,
    });
  });

  it("supports 7-day and 14-day inactive thresholds", async () => {
    const tenDaysOld = thread("ten-days-old", {
      createdAt: daysAgo(10),
      updatedAt: daysAgo(10),
      latestUserMessageAt: daysAgo(10),
    });
    const twentyDaysOld = thread("twenty-days-old", {
      createdAt: daysAgo(20),
      updatedAt: daysAgo(20),
      latestUserMessageAt: daysAgo(20),
    });
    const fiveDaysOld = thread("five-days-old", {
      createdAt: daysAgo(5),
      updatedAt: daysAgo(5),
      latestUserMessageAt: daysAgo(5),
    });

    const sevenDay = await createHarness({
      inactiveDays: 7,
      threads: [fiveDaysOld, tenDaysOld, twentyDaysOld],
    });
    expect(await runtime!.runPromise(sevenDay.sweeper.sweepNow())).toBe(2);
    expect(sevenDay.dispatched.map((command) => command.threadId)).toEqual([
      twentyDaysOld.id,
      tenDaysOld.id,
    ]);

    await runtime!.dispose();
    runtime = null;

    const fourteenDay = await createHarness({
      inactiveDays: 14,
      threads: [fiveDaysOld, tenDaysOld, twentyDaysOld],
    });
    expect(await runtime!.runPromise(fourteenDay.sweeper.sweepNow())).toBe(1);
    expect(fourteenDay.dispatched.map((command) => command.threadId)).toEqual([twentyDaysOld.id]);
  });

  it("stops the sessions of what it archives, and leaves a parent whose child is still at work or owes a check-back", async () => {
    const idleParent = thread("idle-parent");
    const busyParent = thread("busy-parent");
    const waitingParent = thread("waiting-parent");
    const busyChild = thread("busy-child", {
      parentThreadId: busyParent.id,
      attachedToParent: true,
    });
    const { dispatched, stopped, sweeper } = await createHarness({
      inactiveDays: 30,
      threads: [
        idleParent,
        thread("idle-child", { parentThreadId: idleParent.id, attachedToParent: true }),
        // Its archive separates this one (a command still running in its
        // terminal), so it keeps running.
        thread("separated-child", {
          parentThreadId: idleParent.id,
          attachedToParent: true,
          updatedAt: daysAgo(1),
          latestUserMessageAt: daysAgo(1),
        }),
        busyParent,
        { ...busyChild, session: runningSession(busyChild.id) },
        waitingParent,
        // Idle, but set to come back in its session, which the archive would stop.
        thread("check-back-child", {
          parentThreadId: waitingParent.id,
          attachedToParent: true,
          checkBacks: [
            {
              id: "cb-1",
              participantId: null,
              scheduledFor: new Date(NOW_MS + 20 * 60 * 1_000).toISOString(),
              exact: true,
              recurring: false,
              durable: false,
            },
          ],
        }),
      ],
      takesAlong: { [idleParent.id]: ["idle-child"] },
    });

    await runtime!.runPromise(sweeper.sweepNow());
    expect(dispatched.map((command) => command.threadId)).toEqual(
      expect.arrayContaining([idleParent.id]),
    );
    expect(dispatched.map((command) => command.threadId)).not.toContain(busyParent.id);
    expect(dispatched.map((command) => command.threadId)).not.toContain(waitingParent.id);
    expect(stopped).toEqual(expect.arrayContaining([idleParent.id, "idle-child"]));
    expect(stopped).not.toContain("separated-child");
    // Inactive long enough itself, but archiving it would end its check-back.
    expect(dispatched.map((command) => command.threadId)).not.toContain("check-back-child");
    expect(stopped).not.toContain("check-back-child");
  });

  it("keeps a thread the user put others under until those are archived", async () => {
    const group = thread("group");
    const emptied = thread("emptied-group");
    const { dispatched, sweeper } = await createHarness({
      inactiveDays: 30,
      threads: [
        group,
        thread("in-group", {
          placedUnderThreadId: group.id,
          updatedAt: daysAgo(1),
          latestUserMessageAt: daysAgo(1),
        }),
        emptied,
        thread("was-in-group", { placedUnderThreadId: emptied.id, archivedAt: daysAgo(2) }),
      ],
    });
    await runtime!.runPromise(sweeper.sweepNow());
    expect(dispatched.map((command) => command.threadId)).toEqual([emptied.id]);
  });

  it("stops counting a check-back once its time is long past, and checks again right before archiving", async () => {
    const checkBack = (scheduledForMs: number) => ({
      id: "cb-1",
      participantId: null,
      scheduledFor: new Date(scheduledForMs).toISOString(),
      exact: true,
      recurring: false,
      durable: false,
    });
    const staleParent = thread("stale-parent");
    const changedSince = thread("changed-since");
    const { dispatched, sweeper } = await createHarness({
      inactiveDays: 30,
      threads: [
        staleParent,
        // Its runtime ended without the report landing: the entry is two days old.
        thread("stale-check-back-child", {
          parentThreadId: staleParent.id,
          attachedToParent: true,
          checkBacks: [checkBack(NOW_MS - 2 * 24 * 60 * 60 * 1_000)],
        }),
        changedSince,
      ],
      // Set a check-back after the sweep's snapshot was taken.
      latest: {
        [changedSince.id]: {
          ...changedSince,
          updatedAt: new Date(NOW_MS).toISOString(),
          checkBacks: [checkBack(NOW_MS + 20 * 60 * 1_000)],
        },
      },
    });

    await runtime!.runPromise(sweeper.sweepNow());
    const archivedIds = dispatched.map((command) => command.threadId);
    expect(archivedIds).toContain(staleParent.id);
    expect(archivedIds).not.toContain(changedSince.id);
  });

  it("does not archive protected or recently active threads", async () => {
    const running = thread("running");
    const { dispatched, sweeper } = await createHarness({
      inactiveDays: 30,
      threads: [
        thread("pinned", { pinnedAt: daysAgo(40) }),
        // The project's lead chat: archiving it would end its role.
        thread("lead"),
        { ...running, session: runningSession(running.id) },
        thread("approval", { hasPendingApprovals: true }),
        thread("recent", { updatedAt: daysAgo(2) }),
      ],
      leadThreadId: ThreadId.make("lead"),
    });

    expect(await runtime!.runPromise(sweeper.sweepNow())).toBe(0);
    expect(dispatched).toEqual([]);
  });

  it("sweeps as soon as the retention setting turns on", async () => {
    const candidate = thread("inactive");
    const enabled: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoArchiveInactiveThreadsDays: 30,
    };
    // Starts disabled, so only the settings change can produce this archive.
    // `getSettings` follows the stream the way the real service does: the
    // current value is updated before subscribers see the change event.
    let current: ServerSettings = DEFAULT_SERVER_SETTINGS;
    const settingsShape: ServerSettingsShape = {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Effect.sync(() => current),
      readStored: Effect.sync(() => current),
      updateSettings: () => Effect.die("unused"),
      updateSettingsWith: () => Effect.die("unused"),
      updateSettingsChecked: () => Effect.die("unused"),
      streamChanges: Stream.make(enabled).pipe(
        Stream.tap((settings) =>
          Effect.sync(() => {
            current = settings;
          }),
        ),
      ),
      subscribeChanges: Effect.die("unused"),
    };
    const { dispatched, nextDispatch, sweeper } = await createHarness({
      inactiveDays: 0,
      threads: [candidate],
      settingsShape,
    });

    const scope = await runtime!.runPromise(Scope.make("sequential"));
    try {
      const archived = nextDispatch();
      await runtime!.runPromise(sweeper.start().pipe(Scope.provide(scope)));
      await archived;
      expect(dispatched.map((command) => command.threadId)).toEqual([candidate.id]);
    } finally {
      await runtime!.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("continues archiving after one dispatch fails", async () => {
    const failing = thread("failing");
    const remaining = thread("remaining");
    const { dispatched, sweeper } = await createHarness({
      inactiveDays: 30,
      threads: [failing, remaining],
      failingThreadIds: new Set([failing.id]),
    });

    expect(await runtime!.runPromise(sweeper.sweepNow())).toBe(1);
    expect(dispatched.map((command) => command.threadId)).toEqual([failing.id, remaining.id]);
  });

  it("archives wrapped attached child threads after 1 day and re-checks parent state before dispatch", async () => {
    const activeParent = thread("active-parent", {
      createdAt: daysAgo(5),
      updatedAt: daysAgo(0.1),
      latestUserMessageAt: daysAgo(0.1),
    });
    const busyLaterParent = thread("busy-later-parent", {
      createdAt: daysAgo(5),
      updatedAt: daysAgo(0.1),
      latestUserMessageAt: daysAgo(0.1),
    });
    const unreadableParent = thread("unreadable-parent", {
      createdAt: daysAgo(5),
      updatedAt: daysAgo(0.1),
      latestUserMessageAt: daysAgo(0.1),
    });
    const wrappedChild = thread("wrapped-child", {
      parentThreadId: activeParent.id,
      attachedToParent: true,
      createdAt: daysAgo(3),
      updatedAt: daysAgo(2),
      latestUserMessageAt: daysAgo(2),
      doneOverride: { state: "done", at: daysAgo(2) },
    });
    const unwrappedChild = thread("unwrapped-child", {
      parentThreadId: activeParent.id,
      attachedToParent: true,
      createdAt: daysAgo(3),
      updatedAt: daysAgo(2),
      latestUserMessageAt: daysAgo(2),
    });
    const parentStartedAwaitingChild = thread("parent-started-awaiting-child", {
      parentThreadId: busyLaterParent.id,
      attachedToParent: true,
      createdAt: daysAgo(3),
      updatedAt: daysAgo(2),
      latestUserMessageAt: daysAgo(2),
      doneOverride: { state: "done", at: daysAgo(2) },
    });
    const parentLookupFailedChild = thread("parent-lookup-failed-child", {
      parentThreadId: unreadableParent.id,
      attachedToParent: true,
      createdAt: daysAgo(3),
      updatedAt: daysAgo(2),
      latestUserMessageAt: daysAgo(2),
      doneOverride: { state: "done", at: daysAgo(2) },
    });

    const { dispatched, stopped, sweeper } = await createHarness({
      inactiveDays: 30,
      threads: [
        activeParent,
        busyLaterParent,
        unreadableParent,
        wrappedChild,
        unwrappedChild,
        parentStartedAwaitingChild,
        parentLookupFailedChild,
      ],
      // Between snapshot and dispatch, busyLaterParent began awaiting a child and
      // unreadableParent fails to load (must fail closed).
      latest: {
        [busyLaterParent.id]: {
          ...busyLaterParent,
          awaitedChildThreadCount: 1,
        },
      },
      failingLookupThreadIds: new Set([unreadableParent.id]),
    });

    expect(await runtime!.runPromise(sweeper.sweepNow())).toBe(1);
    expect(dispatched.map((command) => command.threadId)).toEqual([wrappedChild.id]);
    expect(stopped).toEqual([wrappedChild.id]);
  });

  it("does not archive a wrapped child with a persisted waiting schedule approval request", async () => {
    const activeParent = thread("schedule-parent", {
      createdAt: daysAgo(5),
      updatedAt: daysAgo(0.1),
      latestUserMessageAt: daysAgo(0.1),
    });
    const wrappedChildWithSchedule = thread("wrapped-child-schedule", {
      parentThreadId: activeParent.id,
      attachedToParent: true,
      createdAt: daysAgo(3),
      updatedAt: daysAgo(2),
      latestUserMessageAt: daysAgo(2),
      doneOverride: { state: "done", at: daysAgo(2) },
    });
    const wrappedChildEligible = thread("wrapped-child-eligible", {
      parentThreadId: activeParent.id,
      attachedToParent: true,
      createdAt: daysAgo(3),
      updatedAt: daysAgo(2),
      latestUserMessageAt: daysAgo(2),
      doneOverride: { state: "done", at: daysAgo(2) },
    });

    const { dispatched, sweeper, scheduleRepo } = await createHarness({
      inactiveDays: 30,
      threads: [activeParent, wrappedChildWithSchedule, wrappedChildEligible],
      withScheduledTaskRepository: true,
    });

    await runtime!.runPromise(
      scheduleRepo!.insertRequest({
        requestId: "sched-req-1",
        threadId: wrappedChildWithSchedule.id,
        participantId: null,
        action: "update",
        taskId: ScheduledTaskId.make("task-1"),
        payload: {
          change: {
            kind: "update",
            input: { id: ScheduledTaskId.make("task-1"), status: "paused" },
          },
          name: "Nightly check",
          details: ["Pause task"],
        },
        createdAt: daysAgo(0.1),
      }),
    );

    expect(await runtime!.runPromise(sweeper.sweepNow())).toBe(1);
    expect(dispatched.map((command) => command.threadId)).toEqual([wrappedChildEligible.id]);
  });
});
