import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointRef,
  ChildRequestId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationAwaitedBackgroundTask,
  type OrchestrationEvent,
  type OrchestrationVerificationRun,
  type PeerStartInput,
  type PeerWatchEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  VerificationRunId,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { childRequestCommandId } from "../orchestration/childRequestIds.ts";
import { OrchestrationEngineLive } from "../orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../orchestration/Layers/ProjectionSnapshotQuery.ts";
import { ThreadBootstrapLive } from "../orchestration/Layers/ThreadBootstrap.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../orchestration/Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import {
  ThreadBootstrap,
  type ThreadBootstrapShape,
} from "../orchestration/Services/ThreadBootstrap.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadRepositoryLive } from "../persistence/Layers/ProjectionThreads.ts";
import { ProjectionTurnRepositoryLive } from "../persistence/Layers/ProjectionTurns.ts";
import {
  ProjectionTurnRepository,
  type ProjectionTurnRepositoryShape,
} from "../persistence/Services/ProjectionTurns.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../persistence/Layers/Sqlite.ts";
import { ProjectSetupScriptRunner } from "../project/Services/ProjectSetupScriptRunner.ts";
import { RepositoryIdentityResolver } from "../project/Services/RepositoryIdentityResolver.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import {
  RelayDeviceRepository,
  RelayDeviceRepositoryLive,
} from "../relay/RelayDeviceRepository.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VcsStatusBroadcaster } from "../vcs/VcsStatusBroadcaster.ts";
import { linkBootstrapKey, linkCommandId, linkMessageId, linkThreadId } from "./linkIds.ts";
import {
  LinkRequestRepository,
  LinkRequestRepositoryError,
  LinkRequestRepositoryLive,
  type LinkRequestRepositoryShape,
} from "./LinkRequestRepository.ts";
import {
  LinkRequests,
  LinkRequestsLive,
  OWED_STOPS_RETRY_EVERY,
  type PeerLink,
} from "./LinkRequests.ts";

const AT = "2026-10-20T10:00:00.000Z";
const PROJECT = ProjectId.make("project-1");
const PROJECT_KEY = "github.com/threadlines/threadlines";
const DEVICE = "device-windows";
const WINDOWS = EnvironmentId.make("env-windows");
const PARENT = ThreadId.make("windows-parent");

const link = (patch: Partial<PeerLink> = {}): PeerLink => ({
  deviceId: DEVICE,
  label: "Windows PC",
  environmentId: WINDOWS,
  environmentPinned: false,
  access: "allowed",
  readAccess: "off",
  maxRuntimeMode: "auto",
  ...patch,
});

const startInput = (requestId: string): PeerStartInput => ({
  requestId: ChildRequestId.make(requestId),
  parent: {
    environmentId: WINDOWS,
    environmentLabel: "Windows PC",
    threadId: PARENT,
    threadTitle: "Ship the release",
    handle: "Codex",
  },
  projectKey: PROJECT_KEY,
  workspace: { kind: "worktree" },
  title: "Write the changelog",
  prompt: "Write the changelog from the merged PRs.",
  agent: { instanceId: "codex", model: "gpt-6-astra" },
  runtimeMode: "full-access",
  interactionMode: "default",
  reportBack: true,
});

const PROVIDER = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Pro Subscription" },
  models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false }],
} as unknown as ServerProvider;

/** Real time: these suites run on the test clock, and the work under test is forked. */
const wallClockSleep = (durationMs: number) =>
  Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, durationMs)));

/** Waits (in real time) until `check` holds. */
const eventually = <E, R>(check: Effect.Effect<boolean, E, R>, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (yield* check) return;
      yield* wallClockSleep(20);
    }
    return yield* Effect.die(new Error(`Timed out waiting until ${what}.`));
  });

/** Everything a watch replays on connect, up to `synced`. */
const replay = (watch: Stream.Stream<PeerWatchEvent>) =>
  watch.pipe(
    Stream.takeUntil((event) => event.type === "synced"),
    Stream.runCollect,
  );

/**
 * The child's computer: the real orchestration engine, projections, thread
 * setup and ledger on one database. `boot` starts a LinkRequests process on
 * it; booting another one later is a restart of that process, and `patch`
 * swaps parts of it to stop it at a chosen point (a crash) or hold it there.
 * With `dbPath` the database is a file: a second computer made on it, after
 * the first one's scope closed, is a whole new server process.
 */
const makeComputer = (options: { readonly dbPath?: string } = {}) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "link-requests-project-"));
    const orchestration = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    );
    const bootstrapLayer = ThreadBootstrapLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(GitWorkflowService)({}),
          Layer.mock(VcsStatusBroadcaster)({}),
          Layer.mock(ProjectSetupScriptRunner)({}),
        ),
      ),
    );
    const base = Layer.mergeAll(
      bootstrapLayer,
      LinkRequestRepositoryLive,
      RelayDeviceRepositoryLive,
      ProjectionTurnRepositoryLive,
      ProjectionThreadRepositoryLive,
    ).pipe(
      Layer.provideMerge(orchestration),
      Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
      Layer.provideMerge(
        Layer.mock(RepositoryIdentityResolver)({
          resolve: () =>
            Effect.succeed({
              canonicalKey: PROJECT_KEY,
              locator: { source: "git-remote", remoteName: "origin", remoteUrl: "x" },
            }),
        }),
      ),
      Layer.provideMerge(
        options.dbPath === undefined
          ? SqlitePersistenceMemory
          : makeSqlitePersistenceLive(options.dbPath),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "link-requests-test-" })),
    );
    const context = yield* Layer.buildWithScope(base, scope);
    const engine = Context.get(context, OrchestrationEngineService);
    const snapshots = Context.get(context, ProjectionSnapshotQuery);
    const ledger = Context.get(context, LinkRequestRepository);
    const devices = Context.get(context, RelayDeviceRepository);
    const realBootstrap = Context.get(context, ThreadBootstrap);
    const turnsRepo = Context.get(context, ProjectionTurnRepository);

    yield* engine.dispatch({
      type: "project.create",
      commandId: CommandId.make("project-create"),
      projectId: PROJECT,
      title: "threadlines",
      workspaceRoot,
      defaultModelSelection: null,
      createdAt: AT,
    });

    /** A linked computer's device row here, as pairing leaves it. */
    const addLink = (
      deviceId: string,
      access: "off" | "ask" | "allowed",
      state: "active" | "revoked" = "active",
      pinnedTo: EnvironmentId | null = null,
    ) =>
      Effect.gen(function* () {
        yield* devices.insertApproving({
          deviceId,
          requestId: `pairing-${deviceId}`,
          relayOrigin: "http://relay.test",
          label: "Windows PC",
          kind: "computer",
          platform: null,
          devicePublicKey: "key",
          grant: "peer",
          linkEnvironmentId: pinnedTo,
          now: AT,
        });
        yield* devices.transition({ deviceId, from: ["approving"], to: "active", now: AT });
        yield* devices.setLinkSettings({ deviceId, access, maxRuntimeMode: "auto", now: AT });
        if (state === "revoked") {
          yield* devices.transition({ deviceId, from: ["active"], to: "revoked", now: AT });
        }
      });

    const boot = (
      patch: {
        readonly ledger?: Partial<LinkRequestRepositoryShape>;
        readonly bootstrap?: Partial<ThreadBootstrapShape>;
        readonly engine?: Partial<OrchestrationEngineShape>;
        readonly snapshots?: Partial<ProjectionSnapshotQueryShape>;
        readonly turns?: Partial<ProjectionTurnRepositoryShape>;
      } = {},
    ) =>
      Effect.gen(function* () {
        const layer = LinkRequestsLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(LinkRequestRepository, { ...ledger, ...patch.ledger }),
              Layer.succeed(ThreadBootstrap, { ...realBootstrap, ...patch.bootstrap }),
              Layer.succeed(OrchestrationEngineService, { ...engine, ...patch.engine }),
              Layer.succeed(ProjectionSnapshotQuery, { ...snapshots, ...patch.snapshots }),
              Layer.succeed(ProjectionTurnRepository, { ...turnsRepo, ...patch.turns }),
              Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([PROVIDER]) }),
              Layer.mock(GitVcsDriver)({
                execute: () =>
                  Effect.succeed({
                    exitCode: 1 as never,
                    stdout: "",
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  }),
              }),
              ServerEnvironment.layerTest({
                environmentId: EnvironmentId.make("env-mac-mini"),
                label: "Mac mini",
              }),
              ServerSettingsService.layerTest(),
            ),
          ),
          Layer.provide(Layer.succeedContext(context)),
        );
        return Context.get(yield* Layer.buildWithScope(layer, scope), LinkRequests);
      });

    const thread = (threadId: ThreadId) =>
      snapshots.getThreadDetailById(threadId).pipe(Effect.map(Option.getOrUndefined));
    const request = (requestId: string) =>
      ledger.get(DEVICE, ChildRequestId.make(requestId)).pipe(Effect.map(Option.getOrThrow));
    const firstTurnCommitted = (requestId: string) =>
      engine
        .getCommandReceipt(
          childRequestCommandId(linkBootstrapKey(DEVICE, ChildRequestId.make(requestId)), "turn"),
        )
        .pipe(Effect.map(Option.isSome));
    const events = engine.readEvents(0).pipe(Stream.runCollect);

    return {
      engine,
      ledger,
      devices,
      bootstrap: realBootstrap,
      snapshots,
      turns: turnsRepo,

      addLink,
      boot,
      thread,
      request,
      firstTurnCommitted,
      events,
    };
  });

type Computer = Effect.Success<ReturnType<typeof makeComputer>>;

/** A start from an allowed link, set up: its thread exists and its first turn was asked for. */
const startedChild = (computer: Computer, requestId: string, patch: Partial<PeerStartInput> = {}) =>
  Effect.gen(function* () {
    const service = yield* computer.boot();
    const started = yield* service.start(link(), { ...startInput(requestId), ...patch });
    assert.equal(started.status, "started");
    yield* eventually(computer.firstTurnCommitted(requestId), "its first turn is committed");
    return { service, threadId: linkThreadId(DEVICE, requestId) };
  });

const stopRequestedFor = (events: ReadonlyArray<OrchestrationEvent>, threadId: ThreadId) =>
  events.some(
    (event) =>
      event.type === "thread.session-stop-requested" && event.payload.threadId === threadId,
  );

const stopsFor = (events: ReadonlyArray<OrchestrationEvent>, threadId: ThreadId) =>
  events.filter(
    (event) =>
      event.type === "thread.session-stop-requested" && event.payload.threadId === threadId,
  ).length;

/** The thread's agent finished its turn with nothing running. */
const idleSession = (
  computer: Computer,
  threadId: ThreadId,
  after = "",
  awaitedBackgroundTaskCount = 0,
) =>
  computer.engine.dispatch({
    type: "thread.session.set",
    commandId: CommandId.make(`idle-${threadId}${after}`),
    threadId,
    session: {
      threadId,
      status: "ready",
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "auto",
      activeTurnId: null,
      awaitedBackgroundTaskCount,
      lastError: null,
      updatedAt: AT,
    },
    createdAt: AT,
  });

/** What an agent that doesn't hold the thread has left running there. */
const otherAgentLeftRunning = (
  computer: Computer,
  threadId: ThreadId,
  tasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask>,
) =>
  computer.engine.dispatch({
    type: "thread.other-agent-tasks.set",
    commandId: CommandId.make(`other-agent-${tasks.length}-${threadId}`),
    threadId,
    participantId: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
    tasks,
    createdAt: AT,
  });

/**
 * The thread that asked (PARENT on Windows PC) moves here and takes the
 * link's thread back as its child:
 * released by the link first, then imported, as LinkMoves does it
 * (`release: false` imports only, as if the release had run before
 * something new arrived).
 */
const takenBack = (
  computer: Computer,
  service: Effect.Success<ReturnType<Computer["boot"]>>,
  threadId: ThreadId,
  options: { readonly release?: boolean } = {},
) =>
  Effect.gen(function* () {
    if (options.release !== false) yield* service.releaseThread(DEVICE, threadId);
    yield* computer.engine.dispatch({
      type: "thread.import",
      commandId: CommandId.make("import-parent"),
      threadId: ThreadId.make("parent-arrived"),
      projectId: PROJECT,
      title: "Ship the release",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      movedFrom: {
        environmentId: WINDOWS,
        environmentPinned: true,
        label: "Windows PC",
        threadId: PARENT,
        movedAt: AT,
      },
      messages: [],
      activities: [],
      adoptsChildren: { linkDeviceId: DEVICE, children: [{ threadId }] },
      createdAt: AT,
    });
    const child = yield* computer.thread(threadId);
    assert.equal(child?.parentThreadId, "parent-arrived");
    assert.isNull(child?.remoteOrigin ?? null);
  });

/** The user here starts a turn in the thread, and its agent is at work on it. */
const userTurnRunning = (
  computer: Computer,
  threadId: ThreadId,
  turnId = "user-turn",
  startedBy?: MessageId,
) =>
  Effect.gen(function* () {
    yield* computer.engine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`running-${turnId}`),
      threadId,
      ...(startedBy !== undefined ? { turnStartedBy: { messageId: startedBy } } : {}),
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "auto",
        activeTurnId: TurnId.make(turnId),
        lastError: null,
        updatedAt: AT,
      },
      createdAt: AT,
    });
  });

/** The turn is recorded as over, which its session going idle doesn't do. */
const turnOver = (computer: Computer, threadId: ThreadId, turnId: string) =>
  computer.engine.dispatch({
    type: "thread.turn.complete",
    commandId: CommandId.make(`over-${turnId}`),
    threadId,
    turnId: TurnId.make(turnId),
    state: "completed",
    completedAt: AT,
    createdAt: AT,
  });

/** A check of `turnId` that failed. */
const failedCheck = (turnId: string): OrchestrationVerificationRun => ({
  runId: VerificationRunId.make(`check-${turnId}`),
  turnId: TurnId.make(turnId),
  rootTurnId: TurnId.make(turnId),
  scriptId: "test",
  scriptName: "Test",
  command: "vp test",
  trigger: "auto",
  status: "failed",
  attempt: 0,
  maxRetries: 2,
  startedAt: AT,
});

/** The check of `turnId` runs and fails, and `retryMessageId` is to start its retry. */
const checkFails = (
  computer: Computer,
  threadId: ThreadId,
  turnId: string,
  retryMessageId: MessageId,
) =>
  Effect.gen(function* () {
    const run = failedCheck(turnId);
    yield* computer.engine.dispatch({
      type: "thread.verification.start",
      commandId: CommandId.make(`check-starts-${turnId}`),
      threadId,
      run: { ...run, status: "running" },
      createdAt: AT,
    });
    yield* computer.engine.dispatch({
      type: "thread.verification.finish",
      commandId: CommandId.make(`check-fails-${turnId}`),
      threadId,
      runId: run.runId,
      status: "failed",
      finishedAt: AT,
      durationMs: 1,
      exitCode: 1,
      timedOut: false,
      outputTail: null,
      willRetry: true,
      retryMessageId,
      createdAt: AT,
    });
  });

/**
 * The link sends a message into the turn running there, and that turn takes
 * it: recorded the way the provider reactor does once the agent has it.
 */
const sentIntoTurn = (
  computer: Computer,
  service: Effect.Success<ReturnType<Computer["boot"]>>,
  threadId: ThreadId,
  requestId: string,
  options: {
    readonly turnId?: string;
    readonly askedBy?: ThreadParticipantId | null;
    /** From an older computer, which can't ask for that: the user here presses Steer now. */
    readonly byUserHere?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const turnId = TurnId.make(options.turnId ?? "user-turn");
    const messageId = linkMessageId(DEVICE, requestId);
    const sent = yield* service.send(link(), {
      requestId: ChildRequestId.make(requestId),
      threadId,
      text: `Do ${requestId}.`,
      ...(options.byUserHere === true ? {} : { steer: true as const }),
      ...(options.askedBy !== undefined ? { askedBy: options.askedBy } : {}),
    });
    assert.equal(sent.status, "queued");
    if (options.byUserHere === true) {
      yield* computer.engine.dispatch({
        type: "thread.follow-up.send-now",
        commandId: CommandId.make(`steer-now-${requestId}`),
        threadId,
        messageId,
        createdAt: AT,
      });
    }
    const queued = (yield* computer.thread(threadId))?.queuedFollowUps?.find(
      (entry) => entry.messageId === messageId,
    );
    assert.isTrue(queued?.steer);
    assert.equal(queued?.steerTurnId, turnId);
    yield* computer.engine.dispatch({
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make(`steered-${requestId}`),
      threadId,
      messageId,
      steeredTurnId: turnId,
      createdAt: AT,
    });
  });

/**
 * A request whose turn answered (turn-1) and left work running, and what a
 * test plays out in its thread from there. The agent's session goes idle
 * first, then the turn's end is told, then the turn is recorded as over: the
 * order in a project without checkpoints.
 */
const waitingAnswer = Effect.gen(function* () {
  const computer = yield* makeComputer();
  yield* computer.addLink(DEVICE, "allowed");
  const { service, threadId } = yield* startedChild(computer, "request-1");
  yield* service.startReactor();
  const says = (turnId: string, startedBy: MessageId | null, reply: string) =>
    Effect.gen(function* () {
      yield* userTurnRunning(computer, threadId, turnId, startedBy ?? undefined);
      yield* computer.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(`reply-${turnId}`),
        threadId,
        messageId: MessageId.make(`reply-${turnId}`),
        delta: reply,
        turnId: TurnId.make(turnId),
        createdAt: AT,
      });
    });
  const goesIdle = (after: string, backgroundTasks = 0) =>
    idleSession(computer, threadId, after, backgroundTasks);
  const endIsTold = (turnId: string, startedBy: MessageId | null) =>
    Effect.gen(function* () {
      yield* service.onTurnEnd({
        child: (yield* computer.thread(threadId))!,
        end: { turnId: TurnId.make(turnId), outcome: "completed" },
        pendingMessageId: startedBy,
        createdAt: AT,
      });
    });
  const isOver = (turnId: string) => turnOver(computer, threadId, turnId);
  const runs = (turnId: string, startedBy: MessageId | null, reply: string, backgroundTasks = 0) =>
    Effect.gen(function* () {
      yield* says(turnId, startedBy, reply);
      yield* goesIdle(turnId, backgroundTasks);
      yield* endIsTold(turnId, startedBy);
      yield* isOver(turnId);
    });
  const userAsks = (id: string) =>
    Effect.gen(function* () {
      const messageId = MessageId.make(id);
      yield* computer.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`start-${id}`),
        threadId,
        message: { messageId, role: "user", text: "Also check the docs.", attachments: [] },
        runtimeMode: "auto",
        interactionMode: "default",
        createdAt: AT,
      });
      return messageId;
    });
  /** The thread is left alone for that long. */
  const passes = (seconds: number) =>
    Effect.gen(function* () {
      yield* wallClockSleep(100);
      yield* TestClock.adjust(Duration.seconds(seconds));
      yield* wallClockSleep(100);
    });
  const heard = Effect.map(computer.request("request-1"), (row) => [row.status, row.reportText]);

  yield* runs("turn-1", linkMessageId(DEVICE, "request-1"), "The tests are running.", 1);
  assert.deepEqual(yield* heard, ["awaiting_background", null]);
  return { computer, threadId, says, goesIdle, endIsTold, isOver, runs, userAsks, passes, heard };
});

/**
 * request-1's own turn (turn-1), which took three more messages while it ran:
 * one from the agent that asked first, one from another agent, and one from an
 * older computer. No reactor runs, so the ledger hears of those only as a
 * turn ends.
 */
const sharedTurn = Effect.gen(function* () {
  const computer = yield* makeComputer();
  yield* computer.addLink(DEVICE, "allowed");
  const { service, threadId } = yield* startedChild(computer, "request-1", { askedBy: null });
  yield* userTurnRunning(computer, threadId, "turn-1");
  const turnId = "turn-1";
  yield* sentIntoTurn(computer, service, threadId, "same-agent", { turnId, askedBy: null });
  yield* sentIntoTurn(computer, service, threadId, "another-agent", {
    turnId,
    askedBy: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
  });
  yield* sentIntoTurn(computer, service, threadId, "older-computer", { turnId, byUserHere: true });
  assert.equal((yield* computer.request("same-agent")).status, "queued");

  const child = (yield* computer.thread(threadId))!;
  const ends = (
    input: Partial<Parameters<typeof service.onTurnEnd>[0]> & {
      readonly turn: string;
      readonly reply: string;
      readonly error?: string;
    },
  ) =>
    service.onTurnEnd({
      pendingMessageId: null,
      createdAt: AT,
      ...input,
      child: {
        ...child,
        ...input.child,
        messages: [
          ...(input.child ?? child).messages,
          {
            id: MessageId.make(`answer-${input.turn}`),
            role: "assistant",
            text: input.reply,
            turnId: TurnId.make(input.turn),
            streaming: false,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
      },
      end: {
        turnId: TurnId.make(input.turn),
        outcome: input.error === undefined ? "completed" : "failed",
        error: input.error,
      },
    });
  /** What each request's status is, and what its agent was told. */
  const heard = Effect.forEach(
    ["request-1", "same-agent", "another-agent", "older-computer"],
    (requestId) =>
      Effect.map(computer.request(requestId), (row) => [row.status, row.reportText] as const),
  );
  return { child, ends, heard, firstMessage: linkMessageId(DEVICE, "request-1") };
});

/** A service whose reads of `threadId` return `stale`: it read the thread just before it changed. */
const bootReadingStale = (computer: Computer, threadId: ThreadId, stale: unknown) =>
  computer.boot({
    snapshots: {
      getThreadDetailById: (id: ThreadId) =>
        id === threadId
          ? Effect.succeed(Option.some(stale as never))
          : computer.snapshots.getThreadDetailById(id),
    },
  });

it.layer(NodeServices.layer)("LinkRequests", (it) => {
  it.effect("records a start once: a retry gets the same thread and starts nothing more", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      let setups = 0;
      const service = yield* computer.boot({
        bootstrap: {
          startChild: (input) =>
            Effect.suspend(() => {
              setups += 1;
              return computer.bootstrap.startChild(input);
            }),
        },
      });
      const first = yield* service.start(link(), startInput("request-1"));
      const second = yield* service.start(link(), startInput("request-1"));
      yield* eventually(computer.firstTurnCommitted("request-1"), "its first turn is committed");

      assert.equal(first.status, "started");
      assert.deepEqual(second, first);
      assert.equal(setups, 1);
      const child = yield* computer.thread(linkThreadId(DEVICE, "request-1"));
      // The thread carries where it came from, so it gets no agent tools.
      assert.equal(child?.remoteOrigin?.linkDeviceId, DEVICE);
      // Its link wasn't made for a named computer: who asked is unconfirmed.
      assert.isFalse(child?.remoteOrigin?.environmentPinned);
      assert.equal(child?.remoteOrigin?.threadId, PARENT);
      // Never more access than the link allows.
      assert.equal(child?.runtimeMode, "auto");
    }),
  );

  it.effect("refuses a start at a reasoning level its model doesn't offer here", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const service = yield* computer.boot();
      const input = startInput("request-1");
      const answer = yield* service.start(link(), {
        ...input,
        agent: { ...input.agent, options: [{ id: "reasoningEffort", value: "xhigh" }] },
      });
      assert.equal(answer.status, "refused");
      assert.include(answer.reason, `GPT-6 Astra doesn't offer reasoning "xhigh".`);
    }),
  );

  it.effect(
    "a link made for one computer refuses a start that says it comes from another, and keeps its id",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
        const pinned = link({ environmentPinned: true });
        const service = yield* computer.boot();
        const linux = EnvironmentId.make("env-linux");
        const input = startInput("request-1");

        const posing = yield* service.start(pinned, {
          ...input,
          parent: { ...input.parent, environmentId: linux, environmentLabel: "Linux box" },
        });
        assert.deepEqual(posing, {
          status: "refused",
          reason: "This link was made for a different computer.",
        });
        // Nothing recorded, nothing started.
        assert.isTrue(
          Option.isNone(yield* computer.ledger.get(DEVICE, ChildRequestId.make("request-1"))),
        );
        // What it says about itself never replaces the computer it was made for.
        yield* computer.devices.touchLink({ deviceId: DEVICE, environmentId: linux, now: AT });
        const row = Option.getOrThrow(yield* computer.devices.getDevice(DEVICE));
        assert.equal(row.linkEnvironmentId, WINDOWS);
        assert.isTrue(row.linkEnvironmentPinned);

        // Its own computer's start goes ahead, and its thread says the
        // computer that asked is confirmed.
        const own = yield* service.start(pinned, startInput("request-2"));
        assert.equal(own.status, "started");
        yield* eventually(computer.firstTurnCommitted("request-2"), "its first turn is committed");
        const child = yield* computer.thread(linkThreadId(DEVICE, "request-2"));
        assert.equal(child?.remoteOrigin?.environmentId, WINDOWS);
        assert.isTrue(child?.remoteOrigin?.environmentPinned);

        // A link whose invite named no computer keeps the first one it said
        // it was, unconfirmed, and refuses any other after that.
        yield* computer.addLink("device-unpinned", "allowed");
        yield* computer.devices.touchLink({
          deviceId: "device-unpinned",
          environmentId: WINDOWS,
          now: AT,
        });
        yield* computer.devices.touchLink({
          deviceId: "device-unpinned",
          environmentId: linux,
          now: AT,
        });
        const unpinned = Option.getOrThrow(yield* computer.devices.getDevice("device-unpinned"));
        assert.equal(unpinned.linkEnvironmentId, WINDOWS);
        assert.isFalse(unpinned.linkEnvironmentPinned);
        const switched = yield* service.start(link({ deviceId: "device-unpinned" }), {
          ...input,
          requestId: ChildRequestId.make("request-3"),
          parent: { ...input.parent, environmentId: linux, environmentLabel: "Linux box" },
        });
        assert.equal(switched.status, "refused");
      }),
  );

  it.effect("refuses a start that comes after its cancel, and a late Allow finds nothing", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "ask");
      const service = yield* computer.boot();
      // The cancel overtook its start.
      const cancelled = yield* service.cancel(link(), ChildRequestId.make("request-1"));
      const late = yield* service.start(link(), startInput("request-1"));
      assert.equal(cancelled.status, "cancelled");
      assert.equal(late.status, "cancelled");

      // Waiting for this computer's user, then cancelled: Allow is refused.
      const waiting = yield* service.start(link({ access: "ask" }), startInput("request-2"));
      assert.equal(waiting.status, "awaiting_approval");
      const pending = yield* service.pending;
      assert.equal(pending.length, 1);
      // The card can open the thread that asked and say what it would get:
      // full access asked for, capped at the link's most (Auto).
      const asked = startInput("request-2");
      assert.equal(pending[0]?.parentThreadId, asked.parent.threadId);
      assert.equal(pending[0]?.parentEnvironmentId, asked.parent.environmentId);
      assert.equal(pending[0]?.askedBy, "Codex");
      assert.equal(pending[0]?.runtimeMode, "auto");
      yield* service.cancel(link(), ChildRequestId.make("request-2"));
      const allow = yield* Effect.flip(
        service.respond({
          deviceId: DEVICE,
          requestId: ChildRequestId.make("request-2"),
          allow: true,
        }),
      );
      assert.include(allow.detail, "no longer waiting");
      yield* wallClockSleep(100);
      assert.isUndefined(yield* computer.thread(linkThreadId(DEVICE, "request-1")));
      assert.isUndefined(yield* computer.thread(linkThreadId(DEVICE, "request-2")));
    }),
  );

  it.effect(
    "a start from a link that is off never runs, even if the process dies right after",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "off");
        // Dies after recording it: nothing written after the insert lands.
        const dying = yield* computer.boot({
          ledger: {
            settle: () =>
              Effect.fail(new LinkRequestRepositoryError({ operation: "settle", cause: "died" })),
            progress: () =>
              Effect.fail(new LinkRequestRepositoryError({ operation: "progress", cause: "died" })),
          },
        });
        const refused = yield* dying.start(link({ access: "off" }), startInput("request-1"));
        assert.equal(refused.status, "refused");

        const restarted = yield* computer.boot();
        yield* restarted.startReactor();
        yield* wallClockSleep(200);
        assert.isUndefined(yield* computer.thread(linkThreadId(DEVICE, "request-1")));
        assert.isFalse(yield* computer.firstTurnCommitted("request-1"));

        const reports = yield* replay(restarted.watch(link(), {}));
        const denied = reports.find((event) => event.type === "report");
        assert.equal(denied?.type === "report" ? denied.outcome : null, "denied");
        // It never got a thread, so the report names none.
        assert.equal(denied?.type === "report" ? denied.threadId : "missing", null);
        // Acked reports are not offered again.
        if (denied?.type === "report") yield* restarted.ack(link(), { reportId: denied.reportId });
        const after = yield* replay(restarted.watch(link(), {}));
        assert.deepEqual(
          after.map((event) => event.type),
          ["synced"],
        );
      }),
  );

  it.effect(
    "a recorded start whose link was turned off or removed before its setup resumed is ended, not run",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        const removed = "device-removed";
        yield* computer.addLink(DEVICE, "allowed");
        yield* computer.addLink(removed, "allowed");
        // Both were recorded as allowed; the process died before setting them up.
        for (const deviceId of [DEVICE, removed]) {
          yield* computer.ledger.insert({
            linkDeviceId: deviceId,
            requestId: ChildRequestId.make("request-1"),
            status: "received",
            payload: { kind: "start", input: startInput("request-1") },
            threadId: linkThreadId(deviceId, "request-1"),
            messageId: linkMessageId(deviceId, "request-1"),
            now: AT,
          });
        }
        // Meanwhile the user turned one link off and removed the other.
        yield* computer.devices.setLinkSettings({ deviceId: DEVICE, access: "off", now: AT });
        yield* computer.devices.transition({
          deviceId: removed,
          from: ["active"],
          to: "revoked",
          now: AT,
        });
        const service = yield* computer.boot();
        yield* service.startReactor();
        yield* wallClockSleep(200);
        assert.isUndefined(yield* computer.thread(linkThreadId(DEVICE, "request-1")));
        assert.isUndefined(yield* computer.thread(linkThreadId(removed, "request-1")));
        assert.equal((yield* computer.request("request-1")).status, "denied");
        const gone = yield* computer.ledger.get(removed, ChildRequestId.make("request-1"));
        assert.equal(Option.getOrThrow(gone).status, "cancelled");
      }),
  );

  it.effect(
    "a cancel with stopThread stops the thread its start runs in, though the asker never heard its id",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const { service, threadId } = yield* startedChild(computer, "request-1");
        // Its agent is at work.
        yield* computer.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("child-session-running"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "auto",
            activeTurnId: TurnId.make("child-turn-1"),
            lastError: null,
            updatedAt: AT,
          },
          createdAt: AT,
        });

        const cancelled = yield* service.cancel(link(), ChildRequestId.make("request-1"), {
          stopThread: true,
        });
        assert.equal(cancelled.status, "cancelled");
        assert.equal((yield* computer.request("request-1")).status, "cancelled");
        assert.isTrue(stopRequestedFor(yield* computer.events, threadId));
        // The asker ended that turn, so nothing from it is owed back: it can
        // wrap itself there.
        assert.equal((yield* computer.thread(threadId))?.handedBackTurnId, "child-turn-1");
      }),
  );

  it.effect(
    "tells the asking computer how a thread it started stands on connect, and takes its Wrap up",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const service = yield* computer.boot();
        yield* service.start(link(), { ...startInput("request-1"), reportBack: false });
        yield* eventually(
          Effect.map(computer.request("request-1"), (row) => row.status === "answered"),
          "it is answered once set up",
        );
        const threadId = linkThreadId(DEVICE, "request-1");

        const child = yield* computer.thread(threadId);
        assert.isTrue(child?.messages[0]?.fromThread?.noReport);

        // Asked about on connect: its state now, filing included, after the
        // reports. A thread this link didn't start is never described.
        const replayed = yield* replay(
          service.watch(link(), { threads: [threadId, ThreadId.make("not-the-links")] }),
        );
        const states = replayed.filter((event) => event.type === "thread");
        assert.deepEqual(
          states.map((event) => (event.type === "thread" ? event.threadId : null)),
          [threadId],
        );
        const state = states[0];
        assert.equal(state?.type === "thread" ? state.filing?.archived : null, false);
        assert.equal(state?.type === "thread" ? state.filing?.handedBackAt : "missing", null);

        // Wrapped up from there: the word is kept with its stamp, and counts
        // as seeing the thread.
        const override = { state: "done" as const, at: "2026-10-20T12:00:00.000Z" };
        assert.deepEqual(yield* service.wrapThread(link(), { threadId, override }), {
          status: "ok",
        });
        const wrapped = yield* computer.thread(threadId);
        assert.deepEqual(wrapped?.doneOverride, override);
        assert.equal(wrapped?.lastSeenAt, override.at);
        // An older word than the one it has changes nothing.
        yield* service.wrapThread(link(), {
          threadId,
          override: { state: "active", at: "2026-10-20T11:00:00.000Z" },
        });
        assert.deepEqual((yield* computer.thread(threadId))?.doneOverride, override);
        assert.deepEqual(
          yield* service.wrapThread(link(), { threadId: ThreadId.make("not-the-links"), override }),
          { status: "not_yours" },
        );
      }),
  );

  it.effect("turns and sessions of a thread started here are looked at without its history", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      const threadId = ThreadId.make("started-here");
      yield* computer.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-started-here"),
        threadId,
        projectId: PROJECT,
        title: "Started here",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        interactionMode: "default",
        runtimeMode: "auto",
        branch: null,
        worktreePath: null,
        createdAt: AT,
      });
      const reads: Array<"state" | "whole history"> = [];
      const service = yield* computer.boot({
        snapshots: {
          getThreadStateById: (id, options) => {
            reads.push("state");
            return computer.snapshots.getThreadStateById!(id, options);
          },
          getThreadDetailById: (id, options) => {
            reads.push("whole history");
            return computer.snapshots.getThreadDetailById(id, options);
          },
        },
      });
      yield* service.startReactor();

      yield* computer.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("start-user-turn"),
        threadId,
        message: {
          messageId: MessageId.make("m-user"),
          role: "user",
          text: "Check the docs.",
          attachments: [],
        },
        runtimeMode: "auto",
        interactionMode: "default",
        createdAt: AT,
      });
      yield* userTurnRunning(computer, threadId, "first");
      // Events are handled in turn, so by this one's read those before it are done.
      yield* userTurnRunning(computer, threadId, "second");
      yield* eventually(
        Effect.sync(() => reads.length >= 4),
        "the turn and both session changes are looked at",
      );

      // Two for the turn's start, one for each session change.
      assert.deepEqual(reads, ["state", "state", "state", "state"]);
    }),
  );

  it.effect(
    "an answer acked before its turn's checkpoint is handed back, and the asking computer hears it once the turn ends",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const { service, threadId } = yield* startedChild(computer, "request-1");
        yield* service.startReactor();
        const turnId = TurnId.make("child-turn-1");
        const setSession = (status: "running" | "ready") =>
          computer.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`child-session-${status}`),
            threadId,
            session: {
              threadId,
              status,
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("codex"),
              runtimeMode: "auto",
              activeTurnId: status === "running" ? turnId : null,
              lastError: null,
              updatedAt: AT,
            },
            createdAt: AT,
          });
        yield* setSession("running");
        // Its words are final and its session is ready, so the answer goes
        // back before the checkpoint ends the turn.
        yield* setSession("ready");
        const child = (yield* computer.thread(threadId))!;
        yield* service.onTurnEnd({
          child: {
            ...child,
            messages: [
              ...child.messages,
              {
                id: MessageId.make("answer"),
                role: "assistant",
                text: "The changelog is written.",
                turnId,
                streaming: false,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
          },
          end: { turnId, outcome: "completed" },
          pendingMessageId: linkMessageId(DEVICE, "request-1"),
          createdAt: AT,
        });
        const answered = yield* computer.request("request-1");
        assert.equal(answered.status, "answered");
        assert.isNotNull(answered.reportId);

        const heard: Array<PeerWatchEvent> = [];
        yield* service.watch(link(), { threads: [threadId] }).pipe(
          Stream.runForEach((event) => Effect.sync(() => heard.push(event))),
          Effect.forkChild,
        );
        // The asking computer wrote it into its parent while the turn here
        // still reads as running.
        yield* service.ack(link(), { reportId: answered.reportId!, delivered: true });
        assert.equal((yield* computer.thread(threadId))?.handedBackTurnId, turnId);

        yield* computer.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("child-checkpoint"),
          threadId,
          turnId,
          completedAt: AT,
          checkpointRef: CheckpointRef.make("refs/threadlines/checkpoints/child/turn/1"),
          status: "ready",
          files: [],
          checkpointTurnCount: 1,
          completesTurn: true,
          createdAt: AT,
        });
        yield* eventually(
          Effect.sync(() =>
            heard.some(
              (event) =>
                event.type === "thread" &&
                event.threadId === threadId &&
                event.status === "idle" &&
                event.filing !== undefined &&
                event.filing.handedBackAt !== null,
            ),
          ),
          "the asking computer hears it idle and handed back",
        );
      }),
  );

  it.effect(
    "an unlink stops a thread the link started that is still at work after its request was answered; a plain removal leaves it",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const service = yield* computer.boot();
        // Nothing comes back from it, so its request is answered once it is set up.
        yield* service.start(link(), { ...startInput("request-1"), reportBack: false });
        yield* eventually(
          Effect.map(computer.request("request-1"), (row) => row.status === "answered"),
          "it is answered once set up",
        );
        const threadId = linkThreadId(DEVICE, "request-1");
        // Its agent is still at work.
        yield* computer.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("child-session-running"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "auto",
            activeTurnId: TurnId.make("child-turn-1"),
            lastError: null,
            updatedAt: AT,
          },
          createdAt: AT,
        });

        yield* service.dropLink(DEVICE);
        assert.isFalse(stopRequestedFor(yield* computer.events, threadId));

        yield* service.dropLink(DEVICE, { stopRunning: true });
        assert.isTrue(stopRequestedFor(yield* computer.events, threadId));
      }),
  );

  it.effect("a send cancelled while it is being delivered never reaches its thread", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { threadId } = yield* startedChild(computer, "request-1");
      // Held right after the send is recorded, before it is delivered.
      const recorded = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const service = yield* computer.boot({
        ledger: {
          insert: (input) =>
            computer.ledger
              .insert(input)
              .pipe(
                Effect.tap(() =>
                  input.payload.kind === "send"
                    ? Deferred.succeed(recorded, undefined).pipe(
                        Effect.andThen(Deferred.await(resume)),
                      )
                    : Effect.void,
                ),
              ),
        },
      });
      const sending = yield* Effect.forkChild(
        service.send(link(), {
          requestId: ChildRequestId.make("send-1"),
          threadId,
          text: "Add the security fixes too.",
        }),
      );
      yield* Deferred.await(recorded);
      const cancelling = yield* Effect.forkChild(
        service.cancel(link(), ChildRequestId.make("send-1")),
      );
      yield* wallClockSleep(50);
      yield* Deferred.succeed(resume, undefined);
      const sent = yield* Fiber.join(sending);
      const cancelled = yield* Fiber.join(cancelling);

      assert.equal(sent.status, "cancelled");
      assert.equal(cancelled.status, "cancelled");
      const child = yield* computer.thread(threadId);
      const messageId = linkMessageId(DEVICE, "send-1");
      assert.isFalse(child?.messages.some((message) => message.id === messageId));
      assert.isFalse(
        (child?.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId),
      );
    }),
  );

  it.effect("a send recorded just before the process died is delivered after the restart", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { threadId } = yield* startedChild(computer, "request-1");
      // Dies (hangs forever) right after recording the send.
      const recorded = yield* Deferred.make<void>();
      const dying = yield* computer.boot({
        ledger: {
          insert: (input) =>
            computer.ledger
              .insert(input)
              .pipe(
                Effect.tap(() =>
                  input.payload.kind === "send"
                    ? Deferred.succeed(recorded, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.void,
                ),
              ),
        },
      });
      yield* Effect.forkDetach(
        dying.send(link(), {
          requestId: ChildRequestId.make("send-1"),
          threadId,
          text: "Add the security fixes too.",
        }),
      );
      yield* Deferred.await(recorded);

      const restarted = yield* computer.boot();
      yield* restarted.startReactor();
      const messageId = linkMessageId(DEVICE, "send-1");
      yield* eventually(
        Effect.map(computer.thread(threadId), (child) =>
          (child?.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId),
        ),
        "the send waits in its thread",
      );
      assert.equal((yield* computer.request("send-1")).status, "queued");
    }),
  );

  it.effect(
    "a first turn committed just before the process died is reported after the restart, not left open",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        // Dies right after its first turn is committed: the ledger never hears.
        const dying = yield* computer.boot({
          bootstrap: {
            startChild: (input) =>
              computer.bootstrap.startChild(input).pipe(Effect.andThen(Effect.never)),
          },
        });
        yield* dying.start(link(), startInput("request-1"));
        yield* eventually(computer.firstTurnCommitted("request-1"), "its first turn is committed");
        assert.equal((yield* computer.request("request-1")).status, "received");

        const restarted = yield* computer.boot();
        yield* restarted.startReactor();
        const reports = yield* replay(restarted.watch(link(), {}));
        const report = reports.find((event) => event.type === "report");
        assert.equal(report?.type === "report" ? report.outcome : null, "failed");
        assert.include(
          report?.type === "report" ? report.text : "",
          "interrupted by a restart on Mac mini",
        );
        assert.equal(
          report?.type === "report" ? report.threadId : null,
          linkThreadId(DEVICE, "request-1"),
        );
      }),
  );

  it.effect(
    "a send whose queue command lands after its cancel is held back from the provider by the gate",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const { threadId } = yield* startedChild(computer, "request-1");
        // The engine takes the command at once and runs it later, whoever waits.
        const taken = yield* Deferred.make<void>();
        const land = yield* Deferred.make<void>();
        const service = yield* computer.boot({
          engine: {
            dispatch: (command) =>
              command.type !== "thread.remote-request.queue"
                ? computer.engine.dispatch(command)
                : Effect.gen(function* () {
                    const running = yield* Effect.forkDetach(
                      Deferred.await(land).pipe(Effect.andThen(computer.engine.dispatch(command))),
                    );
                    yield* Deferred.succeed(taken, undefined);
                    return yield* Fiber.join(running);
                  }),
          },
        });
        const sending = yield* Effect.forkChild(
          service.send(link(), {
            requestId: ChildRequestId.make("send-1"),
            threadId,
            text: "Add the security fixes too.",
          }),
        );
        yield* Deferred.await(taken);
        // The asking computer went away mid-call (its request is let go of),
        // then took the send back; only then does the queued command land.
        yield* Fiber.interrupt(sending);
        const cancelled = yield* service.cancel(link(), ChildRequestId.make("send-1"));
        assert.equal(cancelled.status, "cancelled");
        yield* Deferred.succeed(land, undefined);
        yield* eventually(
          Effect.map(
            computer.engine.getCommandReceipt(
              linkCommandId(DEVICE, ChildRequestId.make("send-1"), "queue"),
            ),
            Option.isSome,
          ),
          "the queued command lands",
        );

        // It sits in the queue, but the provider reactor's gate takes it back
        // unsent (ProviderCommandReactor's test covers that side).
        const messageId = linkMessageId(DEVICE, "send-1");
        const child = yield* computer.thread(threadId);
        assert.isTrue(
          (child?.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId),
        );
        assert.equal(yield* service.messageVerdict({ threadId, messageId }), "taken-back");
      }),
  );

  it.effect("a send retried after its first call was cut off is delivered, not only answered", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { threadId } = yield* startedChild(computer, "request-1");
      // The first call is cut off right after it recorded the send.
      const recorded = yield* Deferred.make<void>();
      let cutOff = true;
      const service = yield* computer.boot({
        ledger: {
          insert: (input) =>
            computer.ledger
              .insert(input)
              .pipe(
                Effect.tap(() =>
                  input.payload.kind === "send" && cutOff
                    ? Deferred.succeed(recorded, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.void,
                ),
              ),
        },
      });
      const sendInput = {
        requestId: ChildRequestId.make("send-1"),
        threadId,
        text: "Add the security fixes too.",
      };
      const first = yield* Effect.forkChild(service.send(link(), sendInput));
      yield* Deferred.await(recorded);
      yield* Fiber.interrupt(first);
      cutOff = false;

      const retried = yield* service.send(link(), sendInput);
      assert.equal(retried.status, "queued");
      const messageId = linkMessageId(DEVICE, "send-1");
      const child = yield* computer.thread(threadId);
      assert.isTrue(
        (child?.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId),
      );
      assert.equal((yield* computer.request("send-1")).status, "queued");
    }),
  );

  it.effect(
    "a cancel recorded just before the server died is cleaned up when it starts again",
    () =>
      Effect.gen(function* () {
        const dbPath = path.join(
          fs.mkdtempSync(path.join(os.tmpdir(), "link-requests-db-")),
          "state.sqlite",
        );
        const firstRun = yield* Scope.make();
        const first = yield* makeComputer({ dbPath }).pipe(Scope.provide(firstRun));
        yield* first.addLink(DEVICE, "allowed");
        const { service, threadId } = yield* startedChild(first, "request-1");
        const sent = yield* service.send(link(), {
          requestId: ChildRequestId.make("send-1"),
          threadId,
          text: "Add the security fixes too.",
        });
        assert.equal(sent.status, "queued");
        const messageId = linkMessageId(DEVICE, "send-1");

        // The cancel is recorded, then the server dies before it takes the message back.
        const reading = yield* Deferred.make<void>();
        const dying = yield* first.boot({
          snapshots: {
            getThreadDetailById: () =>
              Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)),
          },
        });
        const cancelling = yield* Effect.forkChild(
          dying.cancel(link(), ChildRequestId.make("send-1")),
        );
        yield* Deferred.await(reading);
        yield* Fiber.interrupt(cancelling);
        assert.equal((yield* first.request("send-1")).status, "cancelled");
        yield* Scope.close(firstRun, Exit.void);

        // A new server process on the same database.
        const second = yield* makeComputer({ dbPath });
        assert.isTrue(
          ((yield* second.thread(threadId))?.queuedFollowUps ?? []).some(
            (queued) => queued.messageId === messageId,
          ),
        );
        const restarted = yield* second.boot();
        yield* restarted.startReactor();
        assert.isFalse(
          ((yield* second.thread(threadId))?.queuedFollowUps ?? []).some(
            (queued) => queued.messageId === messageId,
          ),
        );
        assert.isNull((yield* second.request("send-1")).cleanup);
      }),
  );

  it.effect("a cancel or stop whose thread can't be read fails, so the asker tries again", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { threadId } = yield* startedChild(computer, "request-1");
      const unreadable = yield* computer.boot({
        snapshots: {
          getThreadDetailById: () =>
            Effect.fail(
              new PersistenceSqlError({ operation: "getThreadDetailById", detail: "busy" }),
            ),
        },
      });
      const cancel = yield* Effect.flip(
        unreadable.cancel(link(), ChildRequestId.make("request-1"), { stopThread: true }),
      );
      assert.equal(cancel._tag, "PeerRpcError");
      // Still owed: a retry, or a restart, finishes it.
      assert.equal((yield* computer.request("request-1")).cleanup, "stop");
      const stop = yield* Effect.flip(unreadable.stopThread(link(), threadId));
      assert.equal(stop._tag, "PeerRpcError");
    }),
  );

  it.effect(
    "a cancel's clean-up that fails at startup is tried again until it lands, and its message can't run meanwhile",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const { service, threadId } = yield* startedChild(computer, "request-1");
        yield* service.send(link(), {
          requestId: ChildRequestId.make("send-1"),
          threadId,
          text: "Add the security fixes too.",
        });
        const messageId = linkMessageId(DEVICE, "send-1");
        const isQueued = Effect.map(computer.thread(threadId), (child) =>
          (child?.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId),
        );
        let unreadable = true;
        const reads = {
          getThreadDetailById: (id: ThreadId) =>
            unreadable
              ? Effect.fail(
                  new PersistenceSqlError({ operation: "getThreadDetailById", detail: "busy" }),
                )
              : computer.snapshots.getThreadDetailById(id),
        };
        const dying = yield* computer.boot({ snapshots: reads });
        yield* Effect.flip(dying.cancel(link(), ChildRequestId.make("send-1")));
        // Its clean-up didn't land, yet its message may not run.
        assert.isTrue(yield* isQueued);
        assert.equal(yield* dying.messageVerdict({ threadId, messageId }), "taken-back");

        const restarted = yield* computer.boot({ snapshots: reads });
        yield* restarted.startReactor();
        assert.isTrue(yield* isQueued);
        unreadable = false;
        yield* TestClock.adjust(Duration.seconds(2));
        yield* eventually(
          Effect.map(isQueued, (queued) => !queued),
          "the message is taken back",
        );
        assert.isNull((yield* computer.request("send-1")).cleanup);
      }),
  );

  it.effect(
    "restart recovery judges each request by its own turn, not by other work on its thread",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        // A start whose first turn was running when the process stopped, and
        // a send to the same thread, delivered and still waiting there.
        const { service, threadId } = yield* startedChild(computer, "request-1");
        yield* service.send(link(), {
          requestId: ChildRequestId.make("send-1"),
          threadId,
          text: "Add the security fixes too.",
        });
        const restarted = yield* computer.boot();
        // Since the restart the waiting send was started: live work, on the
        // same thread as the cut-off start.
        yield* computer.engine.dispatch({
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make("provider-sends-it"),
          threadId,
          messageId: linkMessageId(DEVICE, "send-1"),
          createdAt: AT,
        });
        yield* restarted.startReactor();

        const start = yield* computer.request("request-1");
        assert.equal(start.status, "failed");
        assert.include(start.reportText ?? "", "interrupted by a restart on Mac mini");
        const send = yield* computer.request("send-1");
        assert.isNull(send.reportId);
      }),
  );

  it.effect("restart recovery classifies nothing until it knows where this process started", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      yield* startedChild(computer, "request-1");
      let unreadable = true;
      const restarted = yield* computer.boot({
        snapshots: {
          getSnapshotSequence: () =>
            unreadable
              ? Effect.fail(
                  new PersistenceSqlError({ operation: "getSnapshotSequence", detail: "busy" }),
                )
              : computer.snapshots.getSnapshotSequence(),
        },
      });
      yield* restarted.startReactor();
      yield* TestClock.adjust(Duration.seconds(2));
      yield* wallClockSleep(100);
      // Still unknown: nothing was judged.
      assert.equal((yield* computer.request("request-1")).status, "queued");
      unreadable = false;
      yield* TestClock.adjust(Duration.seconds(4));
      yield* eventually(
        Effect.map(computer.request("request-1"), (row) => row.status === "failed"),
        "the cut-off turn is reported",
      );
    }),
  );

  it.effect(
    "a start that reports nothing back, settled as soon as it is set up, is still taken back by a cancel",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const service = yield* computer.boot();
        yield* service.start(link(), { ...startInput("request-1"), reportBack: false });
        yield* eventually(
          Effect.map(computer.request("request-1"), (row) => row.status === "answered"),
          "it is settled once set up",
        );
        const threadId = linkThreadId(DEVICE, "request-1");
        const firstMessage = linkMessageId(DEVICE, "request-1");
        assert.equal(yield* service.messageVerdict({ threadId, messageId: firstMessage }), "run");
        // Taken back while its provider is still starting: the report stays
        // as it was, but the turn must not run.
        const cancelled = yield* service.cancel(link(), ChildRequestId.make("request-1"));
        assert.equal(cancelled.status, "already_settled");
        assert.equal((yield* computer.request("request-1")).status, "answered");
        assert.equal(
          yield* service.messageVerdict({ threadId, messageId: firstMessage }),
          "taken-back",
        );
      }),
  );

  it.effect("a start cancelled after its first turn was asked for is taken back at the gate", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { service, threadId } = yield* startedChild(computer, "request-1");
      const requestId = ChildRequestId.make("request-1");
      const firstMessage = linkMessageId(DEVICE, "request-1");
      assert.equal(yield* service.messageVerdict({ threadId, messageId: firstMessage }), "run");
      // The cancel lands after the gate read the request, while it checks the link.
      let reads = 0;
      const overtaken = yield* computer.boot({
        ledger: {
          listByThread: (id) =>
            computer.ledger.listByThread(id).pipe(
              Effect.tap(() => {
                reads += 1;
                return reads === 1 ? service.cancel(link(), requestId) : Effect.void;
              }),
              Effect.orDie,
            ),
        },
      });
      assert.equal(
        yield* overtaken.messageVerdict({ threadId, messageId: firstMessage }),
        "taken-back",
      );
      // The provider reactor asks right before the turn goes (its own test
      // covers that side): this one never reaches the provider.
      assert.equal(
        yield* service.messageVerdict({ threadId, messageId: firstMessage }),
        "taken-back",
      );
    }),
  );

  it.effect(
    "a send or start that arrives as its link is being unlinked is refused by the link as it is now",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const { threadId } = yield* startedChild(computer, "request-1");
        // The unlink turns the link off after the send read it as allowed,
        // just before the send is recorded (and before its drain lists what
        // the link has open, so the drain doesn't find it).
        const service = yield* computer.boot({
          ledger: {
            insert: (input) =>
              computer.devices
                .setLinkSettings({ deviceId: DEVICE, access: "off", now: AT })
                .pipe(Effect.orDie, Effect.andThen(computer.ledger.insert(input))),
          },
        });
        const sent = yield* service.send(link(), {
          requestId: ChildRequestId.make("send-1"),
          threadId,
          text: "Add the security fixes too.",
        });
        assert.deepEqual(sent, {
          status: "refused",
          reason: "Mac mini doesn't take work from Windows PC.",
        });
        const messageId = linkMessageId(DEVICE, "send-1");
        const child = yield* computer.thread(threadId);
        assert.isFalse(child?.messages.some((message) => message.id === messageId));
        assert.isFalse(
          (child?.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId),
        );

        // Removed outright: a start is ended before anything is set up.
        yield* computer.devices.transition({
          deviceId: DEVICE,
          from: ["active"],
          to: "revoked",
          now: AT,
        });
        const late = yield* service.start(link(), startInput("request-2"));
        assert.equal(late.status, "cancelled");
        yield* wallClockSleep(100);
        assert.isUndefined(yield* computer.thread(linkThreadId(DEVICE, "request-2")));
      }),
  );

  it.effect("a request's turn never runs once its link is off, and the asker hears why", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { service, threadId } = yield* startedChild(computer, "request-1");
      const firstMessage = linkMessageId(DEVICE, "request-1");
      assert.equal(yield* service.messageVerdict({ threadId, messageId: firstMessage }), "run");
      // An unlink turns the link off first: whatever the drain hasn't reached
      // yet is held at the gate.
      yield* computer.devices.setLinkSettings({ deviceId: DEVICE, access: "off", now: AT });
      assert.equal(
        yield* service.messageVerdict({ threadId, messageId: firstMessage }),
        "taken-back",
      );
      const row = yield* computer.request("request-1");
      assert.equal(row.status, "denied");
      assert.equal(row.reportText, "Mac mini doesn't take work from Windows PC.");
    }),
  );

  it.effect("a Stop and an unlink reach a command another agent in the thread left running", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { service, threadId } = yield* startedChild(computer, "request-1");
      // The user here queued a message, which no Stop from there takes back.
      yield* userTurnRunning(computer, threadId, "turn-user");
      yield* computer.engine.dispatch({
        type: "thread.follow-up.submit",
        commandId: CommandId.make("user-follow-up"),
        threadId,
        turnId: TurnId.make("turn-user"),
        message: {
          messageId: MessageId.make("m-queued"),
          role: "user",
          text: "Check the docs next.",
          attachments: [],
        },
        delivery: "queue",
        createdAt: AT,
      });
      yield* computer.engine.dispatch({
        type: "thread.turn.complete",
        commandId: CommandId.make("user-turn-ends"),
        threadId,
        turnId: TurnId.make("turn-user"),
        state: "completed",
        completedAt: AT,
        createdAt: AT,
      });
      yield* idleSession(computer, threadId);
      assert.lengthOf((yield* computer.thread(threadId))?.queuedFollowUps ?? [], 1);
      // What the asking computer hears, which decides whether it sends a Stop.
      const saysRunning = Effect.map(
        replay(service.watch(link(), { threads: [threadId] })),
        (events) =>
          events.flatMap((event) =>
            event.type === "thread"
              ? [[event.status, event.filing?.running, event.filing?.leftRunning]]
              : [],
          ),
      );
      assert.deepEqual(yield* saysRunning, [["idle", false, undefined]]);
      assert.equal((yield* service.stopThread(link(), threadId)).status, "not_running");
      const server = { kind: "command" as const, description: "Start the dev server" };
      yield* otherAgentLeftRunning(computer, threadId, [server]);
      assert.deepEqual(yield* saysRunning, [
        ["idle", true, [{ description: "Start the dev server" }]],
      ]);
      assert.equal((yield* service.stopThread(link(), threadId)).status, "stopped");
      assert.equal(stopsFor(yield* computer.events, threadId), 1);

      // Still running, so an unlink owes the stop and asks again until it ends.
      yield* service.dropLink(DEVICE, { stopRunning: true });
      const restarted = yield* computer.boot();
      yield* restarted.startReactor();
      yield* eventually(
        Effect.map(computer.events, (events) => stopsFor(events, threadId) === 2),
        "the stop is asked for again",
      );
      yield* otherAgentLeftRunning(computer, threadId, []);
      yield* TestClock.adjust(OWED_STOPS_RETRY_EVERY);
      yield* eventually(
        Effect.map(computer.ledger.listThreadStopsOwed, (owed) => owed.length === 0),
        "nothing more is owed",
      );
      assert.equal(stopsFor(yield* computer.events, threadId), 2);
    }),
  );

  it.effect("a release leaves a command another agent in the thread left running", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { service, threadId } = yield* startedChild(computer, "request-1");
      yield* idleSession(computer, threadId);
      yield* otherAgentLeftRunning(computer, threadId, [{ kind: "command" }]);
      yield* service.releaseThread(DEVICE, threadId);
      assert.equal((yield* computer.request("request-1")).status, "cancelled");
      assert.isFalse(stopRequestedFor(yield* computer.events, threadId));
    }),
  );

  it.effect(
    "an unlink's stops are asked for until each thread is seen stopped, across a restart, and never its user's later turn",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        yield* computer.addLink("device-later", "allowed");
        const service = yield* computer.boot();
        const session = (threadId: ThreadId, status: "running" | "stopped", turn: string) =>
          computer.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`session-${status}-${threadId}`),
            threadId,
            session: {
              threadId,
              status,
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("codex"),
              runtimeMode: "auto",
              activeTurnId: status === "running" ? TurnId.make(turn) : null,
              lastError: null,
              updatedAt: AT,
            },
            createdAt: AT,
          });
        const working = (deviceId: string, requestId: string) =>
          Effect.gen(function* () {
            // Nothing comes back from it, so its request is answered once it is set up.
            yield* service.start(link({ deviceId }), {
              ...startInput(requestId),
              reportBack: false,
            });
            const threadId = linkThreadId(deviceId, requestId);
            yield* eventually(
              Effect.map(
                computer.ledger.get(deviceId, ChildRequestId.make(requestId)),
                (row) => Option.isSome(row) && row.value.status === "answered",
              ),
              "it is answered once set up",
            );
            yield* session(threadId, "running", `turn-${requestId}`);
            return threadId;
          });
        const stopsFor = (threadId: ThreadId) =>
          Effect.map(
            computer.events,
            (events) =>
              events.filter(
                (event) =>
                  event.type === "thread.session-stop-requested" &&
                  event.payload.threadId === threadId,
              ).length,
          );
        const unlinked = yield* working(DEVICE, "request-1");
        const later = yield* working("device-later", "request-2");
        // An unlink's pass: its link went off after the thread's turn was asked for.
        yield* service.dropLink(DEVICE, { stopRunning: true, turnsBefore: AT });
        // Another link went off before its thread's turn was asked for: that
        // turn is its user's, and the unlink leaves it alone.
        yield* service.dropLink("device-later", {
          stopRunning: true,
          turnsBefore: "1969-12-31T23:59:59.000Z",
        });
        assert.equal(yield* stopsFor(unlinked), 1);
        assert.equal(yield* stopsFor(later), 0);
        // Asking isn't stopping: the thread owes its stop until it is seen stopped.
        assert.deepEqual(
          (yield* computer.ledger.listThreadStopsOwed).map((owed) => owed.threadId),
          [unlinked],
        );

        // The process restarts, and the stop never took: it is asked for again.
        const restarted = yield* computer.boot();
        yield* restarted.startReactor();
        yield* eventually(
          Effect.map(stopsFor(unlinked), (count) => count === 2),
          "the stop is asked for again",
        );
        // Its agent stops: the next pass sees that, and nothing more is owed.
        yield* session(unlinked, "stopped", "turn-request-1");
        yield* TestClock.adjust(OWED_STOPS_RETRY_EVERY);
        yield* eventually(
          Effect.map(computer.ledger.listThreadStopsOwed, (owed) => owed.length === 0),
          "nothing more is owed",
        );
        assert.equal(yield* stopsFor(unlinked), 2);
      }),
  );

  it.effect("a restart's settling whose write fails is tried again until it is written", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      // A start whose first turn was running when the process stopped.
      yield* startedChild(computer, "request-1");
      let unwritable = true;
      const restarted = yield* computer.boot({
        ledger: {
          settle: (input) =>
            unwritable
              ? Effect.fail(new LinkRequestRepositoryError({ operation: "settle", cause: "busy" }))
              : computer.ledger.settle(input),
        },
      });
      yield* restarted.startReactor();
      assert.equal((yield* computer.request("request-1")).status, "queued");
      unwritable = false;
      yield* TestClock.adjust(Duration.seconds(2));
      yield* eventually(
        Effect.map(computer.request("request-1"), (row) => row.status === "failed"),
        "the cut-off turn is reported",
      );
      assert.include(
        (yield* computer.request("request-1")).reportText ?? "",
        "interrupted by a restart on Mac mini",
      );
    }),
  );

  it.effect(
    "a send delivered again after a restart and started at once is live work, not cut off",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        const { threadId } = yield* startedChild(computer, "request-1");
        // The process died right after recording the send.
        const recorded = yield* Deferred.make<void>();
        const dying = yield* computer.boot({
          ledger: {
            insert: (input) =>
              computer.ledger
                .insert(input)
                .pipe(
                  Effect.tap(() =>
                    input.payload.kind === "send"
                      ? Deferred.succeed(recorded, undefined).pipe(Effect.andThen(Effect.never))
                      : Effect.void,
                  ),
                ),
          },
        });
        yield* Effect.forkDetach(
          dying.send(link(), {
            requestId: ChildRequestId.make("send-1"),
            threadId,
            text: "Add the security fixes too.",
          }),
        );
        yield* Deferred.await(recorded);

        // After the restart its delivery lands and the thread, idle, starts it
        // at once (what the provider reactor does), before recovery looks.
        const restarted = yield* computer.boot({
          engine: {
            dispatch: (command) =>
              command.type !== "thread.remote-request.queue"
                ? computer.engine.dispatch(command)
                : computer.engine.dispatch(command).pipe(
                    Effect.tap(() =>
                      computer.engine.dispatch({
                        type: "thread.follow-up.send-queued",
                        commandId: CommandId.make("provider-sends-it"),
                        threadId: command.threadId,
                        messageId: command.messageId,
                        createdAt: command.createdAt,
                      }),
                    ),
                  ),
          },
        });
        yield* restarted.startReactor();
        yield* wallClockSleep(100);

        const send = yield* computer.request("send-1");
        assert.isNull(send.reportId);
        assert.notEqual(send.status, "failed");
      }),
  );

  it.effect(
    "once its asker took the thread back here, a late cancel stops nothing, after a restart too",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
        const { service, threadId } = yield* startedChild(computer, "request-1");
        yield* takenBack(computer, service, threadId);
        assert.equal((yield* computer.request("request-1")).status, "cancelled");
        yield* userTurnRunning(computer, threadId);
        const before = stopsFor(yield* computer.events, threadId);

        // The stop-now cancel the asker owed from before it moved arrives late.
        const late = yield* service.cancel(link(), ChildRequestId.make("request-1"), {
          stopThread: true,
        });
        assert.equal(late.status, "cancelled");
        assert.equal(stopsFor(yield* computer.events, threadId), before);
        assert.isNull((yield* computer.request("request-1")).cleanup);

        // The same cancel recorded just before the process died, its clean-up
        // owed: the restart finishes it without touching the thread.
        yield* computer.ledger.cancel({
          linkDeviceId: DEVICE,
          requestId: ChildRequestId.make("request-1"),
          text: "Stopped.",
          stopThread: true,
          now: AT,
        });
        assert.equal((yield* computer.request("request-1")).cleanup, "stop");
        const restarted = yield* computer.boot();
        yield* restarted.startReactor();
        assert.isNull((yield* computer.request("request-1")).cleanup);
        assert.equal(stopsFor(yield* computer.events, threadId), before);
      }),
  );

  it.effect(
    "a stop, Wrap up or ack the link read just before the take-back does nothing to the thread",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
        const { service, threadId } = yield* startedChild(computer, "request-1");
        // An answer from the turn now running, which the asker hasn't acked yet.
        yield* service.send(link(), {
          requestId: ChildRequestId.make("send-1"),
          threadId,
          text: "Add the security fixes too.",
        });
        yield* userTurnRunning(computer, threadId, "turn-send");
        const child = (yield* computer.thread(threadId))!;
        yield* service.onTurnEnd({
          child: {
            ...child,
            messages: [
              ...child.messages,
              {
                id: MessageId.make("answer"),
                role: "assistant",
                text: "Added the two security fixes.",
                turnId: TurnId.make("turn-send"),
                streaming: false,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
          },
          end: { turnId: TurnId.make("turn-send"), outcome: "completed" },
          pendingMessageId: linkMessageId(DEVICE, "send-1"),
          createdAt: AT,
        });
        const stale = yield* computer.thread(threadId);
        yield* takenBack(computer, service, threadId, { release: false });
        const before = stopsFor(yield* computer.events, threadId);

        const late = yield* bootReadingStale(computer, threadId, stale);
        assert.equal((yield* late.stopThread(link(), threadId)).status, "not_yours");
        yield* late.wrapThread(link(), { threadId, override: { state: "done", at: AT } });
        yield* late.ack(link(), { reportId: "send-1:report", delivered: true });
        assert.equal(stopsFor(yield* computer.events, threadId), before);
        const after = (yield* computer.thread(threadId))!;
        assert.isNull(after.doneOverride);
        assert.isNull(after.handedBackTurnId);
      }),
  );

  it.effect(
    "release stops the turn the link's request started, and never one the user started after it",
    () =>
      Effect.gen(function* () {
        // Its own turn running: the ledger has no turn id for it yet.
        const asked = yield* makeComputer();
        yield* asked.addLink(DEVICE, "allowed", "active", WINDOWS);
        const first = yield* startedChild(asked, "request-1");
        yield* userTurnRunning(asked, first.threadId, "turn-asked");
        assert.isNull((yield* asked.request("request-1")).turnId);
        const before = stopsFor(yield* asked.events, first.threadId);
        // The stop names the turn it means, so it can never end the next one.
        const stops: Array<unknown> = [];
        const recording = yield* asked.boot({
          engine: {
            dispatch: (command) => {
              if (command.type === "thread.session.stop") stops.push(command.expectedTurnId);
              return asked.engine.dispatch(command);
            },
          },
        });
        yield* recording.releaseThread(DEVICE, first.threadId);
        assert.equal(stopsFor(yield* asked.events, first.threadId), before + 1);
        assert.deepEqual(stops, ["turn-asked"]);

        // The user started a turn here since: that one runs on.
        const mine = yield* makeComputer();
        yield* mine.addLink(DEVICE, "allowed", "active", WINDOWS);
        const second = yield* startedChild(mine, "request-1");
        yield* mine.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("user-turn"),
          threadId: second.threadId,
          message: {
            messageId: MessageId.make("m-user"),
            role: "user",
            text: "Also check the docs.",
            attachments: [],
          },
          runtimeMode: "auto",
          interactionMode: "default",
          createdAt: AT,
        });
        yield* userTurnRunning(mine, second.threadId, "turn-user");
        const mineBefore = stopsFor(yield* mine.events, second.threadId);
        yield* second.service.releaseThread(DEVICE, second.threadId);
        assert.equal(stopsFor(yield* mine.events, second.threadId), mineBefore);
        assert.equal((yield* mine.request("request-1")).status, "cancelled");

        // A turn still starting has no id yet, and the request's own, which left
        // work running, is still the thread's latest: its message tells whose it is.
        const stopsWhileStarting = (
          started: "the user's turn" | "the retry of its check",
          when: "before" | "before its end is all recorded" | "as the stop goes out" = "before",
        ) =>
          Effect.gen(function* () {
            const computer = yield* makeComputer();
            yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
            const { service, threadId } = yield* startedChild(computer, "request-1");
            yield* userTurnRunning(computer, threadId, "turn-asked");
            yield* service.onTurnEnd({
              child: (yield* computer.thread(threadId))!,
              end: { turnId: TurnId.make("turn-asked"), outcome: "completed" },
              pendingMessageId: linkMessageId(DEVICE, "request-1"),
              holdForVerification: true,
              createdAt: AT,
            });
            assert.equal((yield* computer.request("request-1")).status, "awaiting_background");
            if (when === "before its end is all recorded") {
              yield* computer.ledger.progress({
                linkDeviceId: DEVICE,
                requestId: ChildRequestId.make("request-1"),
                status: "running",
                from: ["awaiting_background"],
                candidateTurnId: null,
                now: AT,
              });
            }
            yield* idleSession(computer, threadId, "", 1);
            yield* turnOver(computer, threadId, "turn-asked");
            const messageId = MessageId.make("m-next");
            if (started === "the retry of its check") {
              yield* checkFails(computer, threadId, "turn-asked", messageId);
            }
            const starts = Effect.gen(function* () {
              yield* computer.engine.dispatch({
                type: "thread.turn.start",
                commandId: CommandId.make("next-turn"),
                threadId,
                message: {
                  messageId,
                  role: "user",
                  text: "Also check the docs.",
                  attachments: [],
                },
                ...(started === "the retry of its check"
                  ? { trigger: "verificationRetry" as const }
                  : {}),
                runtimeMode: "auto",
                interactionMode: "default",
                createdAt: AT,
              });
              const starting = (yield* computer.thread(threadId))!;
              assert.equal(starting.latestTurn?.turnId, "turn-asked");
              assert.equal(starting.session?.status, "starting");
            });
            if (when !== "as the stop goes out") yield* starts;
            const already = stopsFor(yield* computer.events, threadId);
            const releasing = yield* computer.boot({
              engine: {
                dispatch: (command) =>
                  command.type === "thread.session.stop" && when === "as the stop goes out"
                    ? starts.pipe(Effect.orDie, Effect.andThen(computer.engine.dispatch(command)))
                    : computer.engine.dispatch(command),
              },
            });
            yield* releasing.releaseThread(DEVICE, threadId);
            assert.equal((yield* computer.thread(threadId))?.messages.at(-1)?.id, messageId);
            return stopsFor(yield* computer.events, threadId) - already;
          });
        assert.equal(yield* stopsWhileStarting("the user's turn"), 0);
        assert.equal(yield* stopsWhileStarting("the user's turn", "as the stop goes out"), 0);
        assert.equal(yield* stopsWhileStarting("the retry of its check"), 1);
        assert.equal(
          yield* stopsWhileStarting("the retry of its check", "before its end is all recorded"),
          1,
        );
      }),
  );

  it.effect(
    "release decides its stop before it ends the request, so a retry decides it again",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
        const { threadId } = yield* startedChild(computer, "request-1");
        yield* userTurnRunning(computer, threadId, "turn-asked");
        let unreadable = true;
        const service = yield* computer.boot({
          snapshots: {
            getThreadDetailById: (id: ThreadId) =>
              unreadable
                ? Effect.fail(
                    new PersistenceSqlError({ operation: "getThreadDetailById", detail: "busy" }),
                  )
                : computer.snapshots.getThreadDetailById(id),
          },
        });
        const before = stopsFor(yield* computer.events, threadId);
        yield* Effect.flip(service.releaseThread(DEVICE, threadId));
        // Still open: nothing was decided.
        assert.notEqual((yield* computer.request("request-1")).status, "cancelled");
        unreadable = false;
        yield* service.releaseThread(DEVICE, threadId);
        assert.equal(stopsFor(yield* computer.events, threadId), before + 1);
        assert.equal((yield* computer.request("request-1")).status, "cancelled");
      }),
  );

  it.effect(
    "a link's stop refused for any reason but ownership fails, so the asker keeps it and tries again",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
        const { threadId } = yield* startedChild(computer, "request-1");
        yield* userTurnRunning(computer, threadId, "turn-asked");
        // Frozen for a move, say: the stop is refused, and the thread is still the link's.
        const frozen = yield* computer.boot({
          engine: {
            dispatch: (command) =>
              command.type === "thread.session.stop"
                ? Effect.fail(
                    new OrchestrationCommandInvariantError({
                      commandType: command.type,
                      detail: "This thread is moving to Linux box.",
                    }),
                  )
                : computer.engine.dispatch(command),
          },
        });
        yield* Effect.flip(frozen.stopThread(link(), threadId));
        yield* Effect.flip(
          frozen.cancel(link(), ChildRequestId.make("request-1"), { stopThread: true }),
        );
        assert.equal((yield* computer.request("request-1")).cleanup, "stop");
      }),
  );

  it.effect(
    "a send that landed between the release and the take-back ends, and its message is taken back",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
        const { service, threadId } = yield* startedChild(computer, "request-1");
        yield* service.releaseThread(DEVICE, threadId);
        const sent = yield* service.send(link(), {
          requestId: ChildRequestId.make("send-late"),
          threadId,
          text: "One more thing.",
        });
        assert.equal(sent.status, "queued");
        yield* takenBack(computer, service, threadId, { release: false });
        // Released again once it landed, as LinkMoves does.
        yield* service.releaseThread(DEVICE, threadId);
        assert.equal((yield* computer.request("send-late")).status, "cancelled");
        const child = (yield* computer.thread(threadId))!;
        assert.isFalse(
          (child.queuedFollowUps ?? []).some(
            (queued) => queued.messageId === linkMessageId(DEVICE, "send-late"),
          ),
        );
      }),
  );

  it.effect("a thread its asker took back answers the link as not its own", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
      const { service, threadId } = yield* startedChild(computer, "request-1");
      yield* takenBack(computer, service, threadId);
      const sent = yield* service.send(link(), {
        requestId: ChildRequestId.make("send-late"),
        threadId,
        text: "One more thing.",
      });
      assert.equal(sent.status, "refused");
      assert.equal((yield* service.readThread(link(), { threadId, limit: 10 })).outcome, "refused");
      assert.equal((yield* service.stopThread(link(), threadId)).status, "not_yours");
      assert.equal(
        (yield* service.wrapThread(link(), {
          threadId,
          override: { state: "done", at: AT },
        })).status,
        "not_yours",
      );
      // A late ack of its old answer records nothing on it.
      yield* service.ack(link(), { reportId: "request-1:report", delivered: true });
      assert.isNull((yield* computer.thread(threadId))?.handedBackAt ?? null);
    }),
  );

  it.effect("once released, a watch offers nothing more about the thread", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
      const { service, threadId } = yield* startedChild(computer, "request-1");
      // An answer the asker never acked, and the start still running.
      yield* service.send(link(), {
        requestId: ChildRequestId.make("send-1"),
        threadId,
        text: "Add the security fixes too.",
      });
      const child = (yield* computer.thread(threadId))!;
      const answering = TurnId.make("turn-send");
      yield* service.onTurnEnd({
        child: {
          ...child,
          messages: [
            ...child.messages,
            {
              id: MessageId.make("answer"),
              role: "assistant",
              text: "Added the two security fixes.",
              turnId: answering,
              streaming: false,
              createdAt: AT,
              updatedAt: AT,
            },
          ],
        },
        end: { turnId: answering, outcome: "completed" },
        pendingMessageId: linkMessageId(DEVICE, "send-1"),
        createdAt: AT,
      });
      const offered = yield* replay(service.watch(link(), {}));
      assert.isAbove(offered.filter((event) => event.type !== "synced").length, 0);

      yield* service.releaseThread(DEVICE, threadId);
      const after = yield* replay(service.watch(link(), {}));
      assert.deepEqual(
        after.map((event) => event.type),
        ["synced"],
      );
    }),
  );

  it.effect("returns only the question asked for the linked computer's current request", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { service, threadId } = yield* startedChild(computer, "request-1");
      yield* service.send(link(), {
        requestId: ChildRequestId.make("send-1"),
        threadId,
        text: "Test the patch.",
      });
      const child = (yield* computer.thread(threadId))!;
      const question = (turnId: TurnId, text: string) => ({
        id: EventId.make("question-" + turnId),
        turnId,
        createdAt: AT,
        tone: "info" as const,
        kind: "agent.requester-question",
        summary: "Question for the requesting agent",
        payload: { questions: [{ id: "part", header: "Question", question: text, options: [] }] },
      });
      const answering = TurnId.make("turn-send");
      yield* service.onTurnEnd({
        child: {
          ...child,
          activities: [
            question(TurnId.make("older-turn"), "Already answered"),
            question(answering, "Could you resend part 1?"),
          ],
        },
        end: { turnId: answering, outcome: "completed" },
        pendingMessageId: linkMessageId(DEVICE, "send-1"),
        createdAt: AT,
      });
      const sent = yield* computer.request("send-1");
      assert.include(sent.reportText ?? "", "Could you resend part 1?");
      assert.notInclude(sent.reportText ?? "", "Already answered");
      assert.notEqual((yield* computer.request("request-1")).status, "answered");
    }),
  );

  it.effect(
    "a turn that ends before its start is heard keeps waiting on its background work, and is answered even when the ledger can't be searched",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer();
        yield* computer.addLink(DEVICE, "allowed");
        /** Once set, only the first search of the ledger still works. */
        let searchFails = false;
        let failing = false;
        const service = yield* computer.boot({
          ledger: {
            listByThread: (id) =>
              computer.ledger.listByThread(id).pipe(
                Effect.tap(() =>
                  failing
                    ? new LinkRequestRepositoryError({ operation: "listByThread", cause: "busy" })
                    : Effect.sync(() => {
                        failing = searchFails;
                      }),
                ),
              ),
          },
        });
        const started = yield* service.start(link(), startInput("request-1"));
        assert.equal(started.status, "started");
        yield* eventually(computer.firstTurnCommitted("request-1"), "its first turn is committed");
        const threadId = linkThreadId(DEVICE, "request-1");
        yield* userTurnRunning(computer, threadId, "turn-1");
        yield* sentIntoTurn(computer, service, threadId, "send-1", { turnId: "turn-1" });
        const child = (yield* computer.thread(threadId))!;
        const ends = (turnId: string, awaitedBackgroundTaskCount: number) =>
          service.onTurnEnd({
            child: { ...child, session: { ...child.session!, awaitedBackgroundTaskCount } },
            end: { turnId: TurnId.make(turnId), outcome: "completed" },
            pendingMessageId: turnId === "turn-1" ? linkMessageId(DEVICE, "request-1") : null,
            createdAt: AT,
          });
        const statuses = Effect.all([
          computer.request("request-1"),
          computer.request("send-1"),
        ]).pipe(Effect.map((rows) => rows.map((row) => row.status)));
        yield* ends("turn-1", 1);
        // The reactor hears of the start, then of the steer and a last send, only now.
        yield* sentIntoTurn(computer, service, threadId, "send-2", { turnId: "turn-1" });
        yield* service.startReactor();
        yield* eventually(
          Effect.map(computer.request("send-2"), (row) => row.status === "running"),
          "the ledger has heard everything",
        );
        assert.deepEqual(yield* statuses, ["awaiting_background", "awaiting_background"]);

        searchFails = true;
        yield* ends("turn-2", 0);
        assert.deepEqual(yield* statuses, ["answered", "answered"]);
      }),
  );

  it.effect("answers a send with the turn its own message started, not another", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer();
      yield* computer.addLink(DEVICE, "allowed");
      const { service, threadId } = yield* startedChild(computer, "request-1");
      const sent = yield* service.send(link(), {
        requestId: ChildRequestId.make("send-1"),
        threadId,
        text: "Add the security fixes too.",
      });
      assert.equal(sent.status, "queued");
      const child = (yield* computer.thread(threadId))!;
      const answering = TurnId.make("turn-send");
      yield* service.onTurnEnd({
        child: {
          ...child,
          messages: [
            ...child.messages,
            {
              id: MessageId.make("answer"),
              role: "assistant",
              text: "Added the two security fixes.",
              turnId: answering,
              streaming: false,
              createdAt: AT,
              updatedAt: AT,
            },
          ],
        },
        end: { turnId: answering, outcome: "completed" },
        pendingMessageId: linkMessageId(DEVICE, "send-1"),
        createdAt: AT,
      });
      const send = yield* computer.request("send-1");
      assert.equal(send.status, "answered");
      assert.equal(send.reportText, "Added the two security fixes.");
      assert.notEqual((yield* computer.request("request-1")).status, "answered");
    }),
  );

  it.effect(
    "a turn answers every message it took while it ran, once per agent, even if it ends before the ledger hears",
    () =>
      Effect.gen(function* () {
        const { child, ends, heard, firstMessage } = yield* sharedTurn;
        yield* ends({
          turn: "turn-1",
          reply: "Used the merged PRs only.",
          pendingMessageId: firstMessage,
          // A long turn has pushed one of them out of the messages a thread keeps.
          child: {
            ...child,
            messages: child.messages.filter(
              (message) => message.id !== linkMessageId(DEVICE, "another-agent"),
            ),
          },
        });
        assert.deepEqual(yield* heard, [
          ["answered", "Used the merged PRs only."],
          // The agent that asked first already has that reply: nothing is said twice.
          ["answered", ""],
          ["answered", "Used the merged PRs only."],
          ["answered", "Used the merged PRs only."],
        ]);
      }),
  );

  it.effect(
    "messages that shared a turn all hear how it ends once its background work or its retried check is over",
    () =>
      Effect.gen(function* () {
        const background = yield* sharedTurn;
        yield* background.ends({
          turn: "turn-1",
          reply: "The tests are running.",
          pendingMessageId: background.firstMessage,
          child: {
            ...background.child,
            session: { ...background.child.session!, awaitedBackgroundTaskCount: 1 },
          },
        });
        const waiting = Array.from({ length: 4 }, () => ["awaiting_background", null] as const);
        assert.deepEqual(yield* background.heard, waiting);
        yield* background.ends({ turn: "turn-2", reply: "The tests pass." });
        assert.deepEqual(yield* background.heard, [
          ["answered", "The tests pass."],
          ["answered", ""],
          ["answered", "The tests pass."],
          ["answered", "The tests pass."],
        ]);

        const checked = yield* sharedTurn;
        yield* checked.ends({
          turn: "turn-1",
          reply: "Done.",
          pendingMessageId: checked.firstMessage,
          holdForVerification: true,
        });
        assert.deepEqual(yield* checked.heard, waiting);
        const retryMessageId = MessageId.make("check-retry");
        yield* checked.ends({
          turn: "turn-2",
          reply: "Fixing the check.",
          error: "The provider went away.",
          pendingMessageId: retryMessageId,
          child: {
            ...checked.child,
            verification: {
              paused: false,
              runs: [{ ...failedCheck("turn-1"), willRetry: true, retryMessageId }],
            },
          },
        });
        const failed = "'Write the changelog' failed: The provider went away.";
        assert.deepEqual(yield* checked.heard, [
          ["failed", failed],
          ["failed", ""],
          ["failed", failed],
          ["failed", failed],
        ]);
      }),
  );

  it.effect(
    "an answer waiting on background work goes out once that is over, though another message's turn ran since",
    () =>
      Effect.gen(function* () {
        const thread = yield* waitingAnswer;
        // Its work came back in a turn of its own, whose end hasn't been told yet.
        yield* thread.says("turn-2", null, "Still running.");
        yield* thread.isOver("turn-2");
        yield* thread.goesIdle("turn-2");
        yield* thread.passes(20);
        assert.deepEqual(yield* thread.heard, ["awaiting_background", null]);
        yield* thread.goesIdle("more-work", 1);
        yield* thread.endIsTold("turn-2", null);
        yield* thread.passes(20);
        assert.deepEqual(yield* thread.heard, ["awaiting_background", null]);

        const asked = yield* thread.userAsks("m-user");
        yield* thread.says("turn-3", asked, "The docs are fine.");
        yield* thread.passes(20);
        assert.deepEqual(yield* thread.heard, ["awaiting_background", null]);
        yield* thread.goesIdle("turn-3");
        yield* thread.endIsTold("turn-3", asked);
        yield* thread.passes(20);
        assert.deepEqual(yield* thread.heard, ["awaiting_background", null]);
        yield* thread.isOver("turn-3");
        yield* thread.passes(20);
        assert.deepEqual(yield* thread.heard, ["answered", "Still running."]);
      }),
  );

  it.effect(
    "background work that ends during other messages' turns still gets its time to answer",
    () =>
      Effect.gen(function* () {
        const thread = yield* waitingAnswer;
        yield* thread.runs("turn-2", yield* thread.userAsks("m-first"), "The docs are fine.");
        yield* thread.passes(1);
        // That turn's check has nothing to say about the answer waiting.
        yield* thread.computer.engine.dispatch({
          type: "thread.verification.skip",
          commandId: CommandId.make("check-skipped"),
          threadId: thread.threadId,
          runId: VerificationRunId.make("check-turn-2"),
          turnId: TurnId.make("turn-2"),
          scriptId: "test",
          scriptName: "Test",
          command: "vp test",
          skipReason: "Nothing changed.",
          createdAt: AT,
        });
        yield* thread.passes(9);
        assert.deepEqual(yield* thread.heard, ["awaiting_background", null]);
        yield* thread.runs("turn-3", yield* thread.userAsks("m-second"), "So is the readme.");
        yield* thread.passes(10);
        assert.deepEqual(yield* thread.heard, ["awaiting_background", null]);
        yield* thread.runs("turn-4", null, "The tests pass.");
        assert.deepEqual(yield* thread.heard, ["answered", "The tests pass."]);
      }),
  );

  it.effect("a waiting answer goes out once the last queued message is taken back", () =>
    Effect.gen(function* () {
      const thread = yield* waitingAnswer;
      const { computer, threadId } = thread;
      const messageId = MessageId.make("m-queued");
      yield* thread.says("turn-2", yield* thread.userAsks("m-user"), "The docs are fine.");
      yield* computer.engine.dispatch({
        type: "thread.follow-up.submit",
        commandId: CommandId.make("queue-it"),
        threadId,
        turnId: TurnId.make("turn-2"),
        message: { messageId, role: "user", text: "And the readme.", attachments: [] },
        delivery: "queue",
        createdAt: AT,
      });
      yield* thread.goesIdle("turn-2");
      yield* thread.endIsTold("turn-2", MessageId.make("m-user"));
      yield* thread.isOver("turn-2");
      yield* thread.passes(20);
      assert.deepEqual(yield* thread.heard, ["awaiting_background", null]);
      yield* computer.engine.dispatch({
        type: "thread.follow-up.unqueue",
        commandId: CommandId.make("take-it-back"),
        threadId,
        messageId,
        createdAt: AT,
      });
      yield* thread.passes(20);
      assert.deepEqual(yield* thread.heard, ["answered", "The tests are running."]);
    }),
  );

  it.effect(
    "a request in the user's own turn is at work, and giving the thread back leaves that turn and its retry running",
    () =>
      Effect.gen(function* () {
        const releasedDuring = (turn: "its turn" | "the retry of its turn") =>
          Effect.gen(function* () {
            const computer = yield* makeComputer();
            yield* computer.addLink(DEVICE, "allowed", "active", WINDOWS);
            const { service, threadId } = yield* startedChild(computer, "request-1");
            yield* service.startReactor();
            const starts = (messageId: MessageId, trigger?: "verificationRetry") =>
              computer.engine.dispatch({
                type: "thread.turn.start",
                commandId: CommandId.make(`start-${messageId}`),
                threadId,
                message: { messageId, role: "user", text: "Also check the docs.", attachments: [] },
                ...(trigger !== undefined ? { trigger } : {}),
                runtimeMode: "auto",
                interactionMode: "default",
                createdAt: AT,
              });
            yield* starts(MessageId.make("m-user"));
            yield* userTurnRunning(computer, threadId);
            yield* sentIntoTurn(computer, service, threadId, "send-1");
            yield* eventually(
              Effect.map(computer.request("send-1"), (row) => row.status === "running"),
              "the ledger hears the running turn has it",
            );
            if (turn === "the retry of its turn") {
              yield* service.onTurnEnd({
                child: (yield* computer.thread(threadId))!,
                end: { turnId: TurnId.make("user-turn"), outcome: "completed" },
                pendingMessageId: MessageId.make("m-user"),
                holdForVerification: true,
                createdAt: AT,
              });
              assert.equal((yield* computer.request("send-1")).status, "awaiting_background");
              yield* idleSession(computer, threadId);
              const retryMessageId = MessageId.make("check-retry");
              yield* checkFails(computer, threadId, "user-turn", retryMessageId);
              yield* starts(retryMessageId, "verificationRetry");
              yield* userTurnRunning(computer, threadId, "retry-turn");
              yield* eventually(
                Effect.map(computer.request("send-1"), (row) => row.messageId === retryMessageId),
                "the request follows the retry",
              );
            }
            const before = stopsFor(yield* computer.events, threadId);
            yield* service.releaseThread(DEVICE, threadId);
            assert.equal(stopsFor(yield* computer.events, threadId), before, turn);
            assert.equal((yield* computer.request("send-1")).status, "cancelled");
          });
        yield* releasedDuring("its turn");
        yield* releasedDuring("the retry of its turn");
      }),
  );

  it.effect(
    "after a restart, messages a running turn took get its answer once, or its end with what it had said",
    () =>
      Effect.gen(function* () {
        const restartedWith = (finished: boolean) =>
          Effect.gen(function* () {
            const computer = yield* makeComputer();
            yield* computer.addLink(DEVICE, "allowed");
            const { service, threadId } = yield* startedChild(computer, "request-1");
            yield* userTurnRunning(computer, threadId);
            // The process dies before its ledger hears the turn took them.
            yield* sentIntoTurn(computer, service, threadId, "send-1", { askedBy: null });
            yield* sentIntoTurn(computer, service, threadId, "send-2", { askedBy: null });
            yield* computer.engine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: CommandId.make("answer-text"),
              threadId,
              messageId: MessageId.make("answer"),
              delta: "Used the merged PRs only.",
              turnId: TurnId.make("user-turn"),
              createdAt: AT,
            });
            if (finished) {
              yield* computer.engine.dispatch({
                type: "thread.turn.complete",
                commandId: CommandId.make("user-turn-ends"),
                threadId,
                turnId: TurnId.make("user-turn"),
                state: "completed",
                completedAt: AT,
                createdAt: AT,
              });
            }
            assert.equal((yield* computer.request("send-1")).status, "queued");
            yield* (yield* computer.boot()).startReactor();
            return [yield* computer.request("send-1"), yield* computer.request("send-2")] as const;
          });

        const answered = yield* restartedWith(true);
        assert.deepEqual(
          answered.map((row) => [row.status, row.reportText]),
          [
            ["answered", "Used the merged PRs only."],
            ["answered", ""],
          ],
        );

        const [cutOff, sameAgent] = yield* restartedWith(false);
        assert.equal(cutOff.status, "failed");
        assert.include(cutOff.reportText ?? "", "interrupted by a restart on Mac mini");
        assert.include(cutOff.reportText ?? "", "Used the merged PRs only.");
        assert.deepEqual([sameAgent.status, sameAgent.reportText], ["failed", ""]);
      }),
  );
});
