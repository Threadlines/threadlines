import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ApprovalRequestId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  OrchestrationDispatchCommandError,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadSearchInput,
  type OrchestrationThreadShell,
  type PeerOutsideCallInput,
  type PeerOutsideCallResult,
  type PullRequestListEntry,
  type ScheduledTaskRequest,
  OutsideAgentConnectionId as ConnectionId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { hasPendingSettingsChange } from "@threadlines/shared/settingsChangeState";

import type { AssistantEvent, AssistantEventsShape } from "../assistants/AssistantEvents.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { OrchestrationLayerLive } from "../orchestration/runtimeLayer.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { hasActionableProposedPlan } from "../orchestration/proposedPlans.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import type { ProjectionTurn } from "../persistence/Services/ProjectionTurns.ts";
import { RepositoryIdentityResolverLive } from "../project/Layers/RepositoryIdentityResolver.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import type { PullRequestServiceShape } from "../pullRequest/PullRequestService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ThreadBootstrap,
  type ThreadTurnStartCommand,
} from "../orchestration/Services/ThreadBootstrap.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { makeConnectLimits } from "./connectLimits.ts";
import { makeConnectToolDeps } from "./connectToolDeps.ts";
import {
  type ConnectToolDeps,
  type ConnectToolDoor,
  makeConnectToolHandlers,
} from "./connectToolHandlers.ts";
import { ForwardedGrantCap } from "./forwardedCalls.ts";
import { findComputer, OtherComputerUnreachable } from "./OtherComputers.ts";
import {
  type OutsideAgentCaller,
  OutsideAgentConnections,
  type OutsideAgentLiveGrant,
} from "./OutsideAgentConnections.ts";
import {
  type OutsideAgentRequestRow,
  OutsideAgentRequests,
  type OutsideAgentRequestsShape,
} from "./OutsideAgentRequests.ts";

const AT = "2026-10-23T10:00:00.000Z";
const APP = ProjectId.make("project-app");
const PRIVATE = ProjectId.make("project-private");
const CONNECTION = ConnectionId.make("connection-1");
const CALLER: OutsideAgentCaller = { connectionId: CONNECTION, name: "Claude Code" };
const USER_THREAD = ThreadId.make("user-thread");
const HEAD = "c".repeat(40);

const PROVIDERS = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Pro Subscription" },
    models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false }],
  },
] as unknown as ReadonlyArray<ServerProvider>;

const project = (id: ProjectId, title: string): OrchestrationProjectShell =>
  ({
    id,
    kind: "workspace",
    title,
    workspaceRoot: `/repos/${title}`,
    defaultModelSelection: null,
    scripts: [],
    createdAt: AT,
    updatedAt: AT,
  }) as OrchestrationProjectShell;

const makeThread = (patch: Partial<OrchestrationThread>): OrchestrationThread =>
  ({
    id: USER_THREAD,
    projectId: APP,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    session: null,
    latestTurn: null,
    participants: [],
    parentThreadId: null,
    attachedToParent: false,
    messages: [],
    activities: [],
    proposedPlans: [],
    checkpoints: [],
    createdAt: AT,
    updatedAt: AT,
    ...patch,
  }) as unknown as OrchestrationThread;

/** The thread's sidebar summary, as the projections fold it. */
const shellOf = (thread: OrchestrationThread): OrchestrationThreadShell =>
  ({
    cumulativeDiffStat: null,
    ...thread,
    diffStatBaselineTurnCount: thread.diffStatBaselineTurnCount ?? 0,
    linkedPullRequests: thread.linkedPullRequests ?? [],
    effectiveCwd: thread.effectiveCwd ?? null,
    hasPendingApprovals:
      collectOpenPendingRequests(thread.activities, APPROVAL_ACTIVITY_KINDS).length > 0 ||
      (thread.peerMessages?.pending.length ?? 0) > 0,
    hasPendingUserInput:
      collectOpenPendingRequests(thread.activities, USER_INPUT_ACTIVITY_KINDS).length > 0,
    hasActionableProposedPlan: hasActionableProposedPlan({
      latestTurnId: thread.latestTurn?.turnId ?? null,
      proposedPlans: thread.proposedPlans,
      idOf: (plan) => plan.id,
    }),
    pendingChildApproval: false,
    pendingSettingsChange: hasPendingSettingsChange(thread.settingsRequests),
    awaitedChildThreadCount: 0,
    doneOverride: null,
  }) as unknown as OrchestrationThreadShell;

/** A thread the connection started, idle after its first turn. */
const ownThread = (id: string, patch: Partial<OrchestrationThread> = {}) =>
  makeThread({
    id: ThreadId.make(id),
    title: id,
    outsideOrigin: { connectionId: CONNECTION, name: "Claude Code" },
    messages: [
      {
        id: `${id}-first` as never,
        role: "user",
        text: "Go",
        fromOutside: { connectionId: CONNECTION, name: "Claude Code" },
        turnId: null,
        streaming: false,
        createdAt: AT,
        updatedAt: AT,
      },
    ],
    ...patch,
  });

const running = {
  threadId: USER_THREAD,
  status: "running",
  providerName: "codex",
  runtimeMode: "auto-accept-edits",
  activeTurnId: TurnId.make("turn-running"),
  lastError: null,
  updatedAt: AT,
} as OrchestrationThread["session"];

/** The request store, in memory, as the SQL one behaves. */
const makeRequests = () => {
  const rows = new Map<string, OutsideAgentRequestRow>();
  const key = (connectionId: string, requestId: string) => `${connectionId}\u0000${requestId}`;
  const store: OutsideAgentRequestsShape = {
    get: (input) =>
      Effect.sync(() => Option.fromNullishOr(rows.get(key(input.connectionId, input.requestId)))),
    claim: (row) =>
      Effect.sync(() => {
        if (rows.has(key(row.connectionId, row.requestId))) return false;
        rows.set(key(row.connectionId, row.requestId), {
          ...row,
          state: "starting",
          resultJson: null,
        });
        return true;
      }),
    finish: (input) =>
      Effect.sync(() => {
        const row = rows.get(key(input.connectionId, input.requestId));
        if (row !== undefined) {
          rows.set(key(input.connectionId, input.requestId), {
            ...row,
            state: "done",
            resultJson: input.resultJson,
          });
        }
      }),
    fail: (input) =>
      Effect.sync(() => {
        const row = rows.get(key(input.connectionId, input.requestId));
        if (row !== undefined) {
          rows.set(key(input.connectionId, input.requestId), {
            ...row,
            state: "failed",
            resultJson: input.resultJson,
          });
        }
      }),
    findStart: (input) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          [...rows.values()].find(
            (row) =>
              row.connectionId === input.connectionId &&
              row.threadId === input.threadId &&
              row.tool === "thread_start",
          ),
        ),
      ),
    release: (input) =>
      Effect.sync(() => {
        rows.delete(key(input.connectionId, input.requestId));
      }),
    countStartsSince: (input) =>
      Effect.sync(
        () =>
          [...rows.values()].filter(
            (row) =>
              row.connectionId === input.connectionId &&
              row.tool === "thread_start" &&
              row.createdAt >= input.since,
          ).length,
      ),
    prune: () => Effect.void,
  };
  return { store, rows };
};

/**
 * The tools over a small world: two projects, the threads in them, an engine
 * that records what it is asked, and a bootstrap that makes the thread it is
 * asked for (held at `gate`, when set).
 */
const makeWorld = (
  options: {
    readonly grant?: Partial<OutsideAgentLiveGrant>;
    readonly threads?: ReadonlyArray<OrchestrationThread>;
    /** Turns per thread id (projection_turns rows), for message-following waits. */
    readonly turns?: ReadonlyMap<string, ReadonlyArray<ProjectionTurn>>;
    /** Accepted command receipts, for restart-cut-off request replays. */
    readonly acceptedCommands?: ReadonlySet<string>;
    /** Persisted events per thread id, for command receipt recovery. */
    readonly threadEvents?: ReadonlyMap<string, ReadonlyArray<OrchestrationEvent>>;
    /** The decider's typed refusal of every command of this type. */
    readonly refuse?: {
      readonly type: OrchestrationCommand["type"];
      readonly refusal: "thread_busy" | "above_ceiling";
    };
    /** The door the calls come through (assistants: docs/design/assistants.md). */
    readonly door?: ConnectToolDoor;
    /** The bootstrap fails before it makes the thread (a worktree that couldn't be cut). */
    readonly failSetup?: boolean;
    /** Each git command takes 20 s. */
    readonly slowGit?: boolean;
    /** Agents' scheduled-task changes waiting for the user. */
    readonly scheduleRequests?: ReadonlyArray<ScheduledTaskRequest>;
    /** The assistants' event record, for `inbox`. */
    readonly record?: Pick<AssistantEventsShape, "position" | "since" | "latest">;
    /** The pull request records, for `thread_changes`. */
    readonly pullRequests?: Pick<PullRequestServiceShape, "list" | "lookup">;
    /** Linked computers calls may name (`computer`). */
    readonly otherComputers?: ConnectToolDeps["otherComputers"];
    /** What the door hides in text it shows (the assistants door: the home folder). */
    readonly scrubText?: (text: string) => string;
    /** Whether mock `thread.user-input.respond` auto-publishes `user-input.resolved` (default true). */
    readonly autoResolveAnswers?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    let grant: OutsideAgentLiveGrant | null = {
      connectionId: CONNECTION,
      name: "Claude Code",
      access: "start",
      maxRuntimeMode: "auto-accept-edits",
      projectIds: [APP],
      ...options.grant,
    };
    const threads = new Map<string, OrchestrationThread>(
      (options.threads ?? []).map((thread) => [thread.id, thread]),
    );
    const turnsByThread = new Map<string, ReadonlyArray<ProjectionTurn>>(options.turns ?? []);
    const projects = [
      {
        ...project(APP, "app"),
        repositoryIdentity: {
          canonicalKey: "github.com/acme/app",
          provider: "github",
          owner: "acme",
          name: "app",
        } as never,
      },
      project(PRIVATE, "private"),
    ];
    const dispatched: OrchestrationCommand[] = [];
    const bootstrapped: ThreadTurnStartCommand[] = [];
    const events = yield* PubSub.unbounded<OrchestrationEvent>();
    let gate: Deferred.Deferred<void> | null = null;
    /** Whether `gate` holds the bootstrap before the thread exists, or after. */
    let gateBeforeThread = false;
    const requests = makeRequests();
    const searched: OrchestrationThreadSearchInput[] = [];

    const touch = (threadId: ThreadId) =>
      PubSub.publish(events, {
        aggregateKind: "thread",
        aggregateId: threadId,
        sequence: 1,
        type: "thread.session-set",
      } as unknown as OrchestrationEvent);

    const handlers = yield* makeConnectToolHandlers(
      {
        connections: { grant: () => Effect.sync(() => grant) },
        engine: {
          dispatch: (command) =>
            Effect.gen(function* () {
              if (options.refuse !== undefined && command.type === options.refuse.type) {
                return yield* new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: "Refused by the decider.",
                  refusal: options.refuse.refusal,
                });
              }
              dispatched.push(command);
              if (
                command.type === "thread.user-input.respond" &&
                options.autoResolveAnswers !== false
              ) {
                yield* PubSub.publish(events, {
                  aggregateKind: "thread",
                  aggregateId: command.threadId,
                  sequence: dispatched.length,
                  type: "thread.activity-appended",
                  payload: {
                    threadId: command.threadId,
                    activity: {
                      id: EventId.make(`resolved:${command.commandId}`),
                      tone: "info",
                      kind: "user-input.resolved",
                      summary: "User input submitted",
                      payload: { requestId: command.requestId, answers: command.answers },
                      turnId: null,
                      createdAt: command.createdAt,
                    },
                  },
                } as unknown as OrchestrationEvent);
              }
              return { sequence: dispatched.length };
            }),
          getCommandReceipt: (commandId) =>
            Effect.sync(() =>
              options.acceptedCommands?.has(commandId)
                ? Option.some({
                    commandId,
                    aggregateKind: "thread" as const,
                    aggregateId: USER_THREAD,
                    acceptedAt: AT,
                    resultSequence: 1,
                    status: "accepted" as const,
                    error: null,
                  })
                : Option.none(),
            ),
          readThreadEvents: (input) =>
            Effect.sync(() =>
              (options.threadEvents?.get(input.threadId) ?? []).filter(
                (event) =>
                  event.sequence > input.fromSequenceExclusive &&
                  event.sequence <= input.toSequenceInclusive,
              ),
            ),
        },
        bootstrap: {
          runTurnStart: (command) =>
            Effect.gen(function* () {
              bootstrapped.push(command);
              if (gate !== null && gateBeforeThread) yield* Deferred.await(gate);
              if (options.failSetup === true) {
                return yield* new OrchestrationDispatchCommandError({
                  message: "The worktree couldn't be made.",
                });
              }
              const create = command.bootstrap!.createThread!;
              threads.set(
                command.threadId,
                makeThread({
                  id: command.threadId,
                  projectId: create.projectId,
                  title: create.title,
                  runtimeMode: create.runtimeMode,
                  ...(create.outsideOrigin !== undefined
                    ? { outsideOrigin: create.outsideOrigin }
                    : {}),
                  session: { ...running!, threadId: command.threadId, status: "starting" },
                }),
              );
              if (gate !== null && !gateBeforeThread) yield* Deferred.await(gate);
              return { sequence: 1 };
            }),
        },
        projects: Effect.succeed(projects),
        // As ProjectionSnapshotQuery.listThreadShells picks them.
        listThreads: (input) =>
          Effect.sync(() =>
            [...threads.values()]
              .filter((thread) => input.includeArchived === true || thread.archivedAt == null)
              .filter(
                (thread) =>
                  input.projectIds === undefined || input.projectIds.includes(thread.projectId),
              )
              .filter(
                (thread) => input.threadIds === undefined || input.threadIds.includes(thread.id),
              )
              .filter(
                (thread) =>
                  input.outsideConnectionId === undefined ||
                  thread.outsideOrigin?.connectionId === input.outsideConnectionId,
              )
              .map(shellOf),
          ),
        threadProject: (threadId) => Effect.sync(() => threads.get(threadId)?.projectId),
        readProject: (projectId) =>
          Effect.sync(() => projects.find((entry) => entry.id === projectId)),
        readThread: (threadId) =>
          Effect.sync(() => {
            const thread = threads.get(threadId);
            return thread?.archivedAt != null ? undefined : thread;
          }),
        listTurns: (threadId) => Effect.sync(() => turnsByThread.get(threadId) ?? []),
        status: {
          subscribeEvents: Effect.map(PubSub.subscribe(events), Stream.fromSubscription),
          readShell: (threadId) =>
            Effect.sync(() => {
              const thread = threads.get(threadId);
              return thread === undefined || thread.archivedAt != null
                ? undefined
                : shellOf(thread);
            }),
          scheduleAnswerWaiting: Effect.succeed(
            new Set(options.scheduleRequests?.map((request) => request.threadId)),
          ),
          scheduleAnswerChanges: Stream.empty,
        },
        providers: Effect.succeed(PROVIDERS),
        userDefaultModel: Effect.succeed(null),
        searchThreads: (input) =>
          Effect.sync(() => {
            searched.push(input);
            return [];
          }),
        git: {
          execute: (input) =>
            Effect.succeed({
              exitCode: 0 as never,
              stdout: input.args.includes("--is-inside-work-tree")
                ? "true\n"
                : input.args.includes("symbolic-ref")
                  ? "main\n"
                  : `${HEAD}\n`,
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }).pipe(Effect.delay(options.slowGit ? "20 seconds" : 0)),
          resolveBaseBranchName: () => Effect.succeed("main"),
        },
        requests: requests.store,
        limits: makeConnectLimits(),
        scheduleRequests: Effect.succeed(options.scheduleRequests ?? []),
        threadLink: (threadId) => Effect.succeed(`https://app.threadlines.dev/env-mac/${threadId}`),
        ...(options.record !== undefined ? { record: options.record } : {}),
        ...(options.pullRequests !== undefined ? { pullRequests: options.pullRequests } : {}),
        ...(options.otherComputers !== undefined ? { otherComputers: options.otherComputers } : {}),
      },
      {
        door: options.door ?? "local",
        ...(options.scrubText !== undefined ? { scrubText: options.scrubText } : {}),
      },
    );
    return {
      handlers,
      dispatched,
      bootstrapped,
      searched,
      threads,
      requests,
      setGrant: (next: OutsideAgentLiveGrant | null) => {
        grant = next;
      },
      hold: (where: "after_thread" | "before_thread" = "after_thread") =>
        Effect.map(Deferred.make<void>(), (deferred) => {
          gate = deferred;
          gateBeforeThread = where === "before_thread";
          return deferred;
        }),
      update: (thread: OrchestrationThread, nextTurns?: ReadonlyArray<ProjectionTurn>) =>
        Effect.gen(function* () {
          threads.set(thread.id, thread);
          if (nextTurns !== undefined) turnsByThread.set(thread.id, nextTurns);
          yield* touch(thread.id);
        }),
      setTurns: (threadId: ThreadId, nextTurns: ReadonlyArray<ProjectionTurn>) =>
        Effect.sync(() => {
          turnsByThread.set(threadId, nextTurns);
        }),
      publishEvent: (event: OrchestrationEvent) => PubSub.publish(events, event),
    };
  });

const start = (patch: Record<string, unknown> = {}) => ({
  project: "app",
  prompt: "Fix the flaky test in the sidebar.",
  ...patch,
});

describe("connect tools: access", () => {
  it.effect(
    "reaches the user's threads at Work, answers questions by order, never approvals or forms",
    () =>
      Effect.gen(function* () {
        const activity = (id: string, kind: string, payload: object) => ({
          id,
          kind,
          tone: kind === "approval.requested" ? "approval" : "info",
          summary: kind,
          payload,
          turnId: "turn-1",
          createdAt: AT,
        });
        const thread = makeThread({
          activities: [
            activity("question", "user-input.requested", {
              requestId: "q-1",
              questions: [
                {
                  id: "Which colour?",
                  header: "Colour",
                  question: "Which colour?",
                  options: [{ label: "Red" }, { label: "Blue" }],
                  multiSelect: false,
                },
                {
                  id: "Extras?",
                  header: "Extras",
                  question: "Extras?",
                  options: [{ label: "Fries" }, { label: "Soda" }],
                  multiSelect: true,
                },
              ],
            }),
            activity("approval", "approval.requested", {
              requestId: "a-1",
              requestType: "command_execution_approval",
            }),
            activity("form", "user-input.requested", {
              requestId: "f-1",
              questions: [],
              elicitation: { mode: "form" },
            }),
          ] as never,
        });
        const start = yield* makeWorld({ threads: [thread] });
        expect(
          (yield* start.handlers.thread_answer(CALLER, {
            threadId: USER_THREAD,
            waitingId: "q-1",
            answers: ["Red", ["Fries"]],
          })).outcome,
        ).toBe("not_allowed");
        expect(
          (yield* start.handlers.thread_send(CALLER, { threadId: USER_THREAD, message: "more" }))
            .outcome,
        ).toBe("not_yours");

        const world = yield* makeWorld({ grant: { access: "work" }, threads: [thread] });
        const read = yield* world.handlers.thread_read(CALLER, { threadId: USER_THREAD });
        expect(
          read.waiting?.find((item) => item.requestId === "q-1")?.questions?.[1],
        ).toMatchObject({
          multiSelect: true,
          options: [{ label: "Fries" }, { label: "Soda" }],
        });
        const answer = (
          waitingId: string,
          answers: ReadonlyArray<string | ReadonlyArray<string>>,
        ) => world.handlers.thread_answer(CALLER, { threadId: USER_THREAD, waitingId, answers });
        expect((yield* answer("a-1", ["yes"])).outcome).toBe("not_allowed");
        expect(yield* answer("f-1", ["x"])).toMatchObject({
          outcome: "invalid",
          detail: expect.stringContaining("form"),
        });
        expect((yield* answer("q-1", ["Red"])).detail).toContain("one answer per question");
        // Claude takes no answer much longer than this.
        expect((yield* answer("q-1", ["x".repeat(30_001), ["Fries"]])).detail).toContain("30000");
        expect((yield* answer("q-1", ["Red", ["Burger"]])).detail).toContain(
          "isn't one of the options",
        );
        expect((yield* answer("q-1", [["Red", "Blue"], "Fries"])).detail).toContain("Pick one");
        expect((yield* answer("q-1", ["Red", ["Fries", "No extras"]])).outcome).toBe("invalid");
        expect(world.dispatched).toHaveLength(0);
        const custom = yield* makeWorld({ grant: { access: "work" }, threads: [thread] });
        expect(
          (yield* custom.handlers.thread_answer(CALLER, {
            threadId: USER_THREAD,
            waitingId: "q-1",
            answers: ["Red", "No extras"],
          })).outcome,
        ).toBe("answered");

        // Free text where one option is picked, labels where several may be.
        expect((yield* answer("q-1", ["Green, actually", ["Fries", "Soda"]])).outcome).toBe(
          "answered",
        );
        expect(world.dispatched).toEqual([
          expect.objectContaining({
            type: "thread.user-input.respond",
            threadId: USER_THREAD,
            requestId: "q-1",
            answers: { "Which colour?": "Green, actually", "Extras?": ["Fries", "Soda"] },
            fromOutside: expect.objectContaining({ connectionId: CONNECTION, access: "work" }),
          }),
        ]);
        // Work reaches the thread the user started: it's busy with its question, not someone else's.
        expect(
          (yield* world.handlers.thread_send(CALLER, { threadId: USER_THREAD, message: "more" }))
            .outcome,
        ).toBe("busy");
      }),
  );

  it.effect("refuses a See connection's start, send and stop, whatever its tool list showed", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        grant: { access: "see" },
        threads: [ownThread("mine")],
      });
      const outcomes = [
        (yield* world.handlers.thread_start(CALLER, start())).outcome,
        (yield* world.handlers.thread_send(CALLER, { threadId: "mine", message: "more" })).outcome,
        (yield* world.handlers.thread_stop(CALLER, { threadId: "mine" })).outcome,
      ];
      expect(outcomes).toEqual(["not_allowed", "not_allowed", "not_allowed"]);
      expect(world.bootstrapped).toHaveLength(0);
      expect(world.dispatched).toHaveLength(0);
      // A Remove applies at the next call.
      world.setGrant(null);
      expect((yield* world.handlers.projects(CALLER)).outcome).toBe("not_allowed");
    }),
  );

  it.effect("reads a thread outside the connection's projects as not found", () =>
    Effect.gen(function* () {
      const hidden = makeThread({ id: ThreadId.make("hidden"), projectId: PRIVATE });
      const world = yield* makeWorld({ threads: [hidden, makeThread({ title: "Visible" })] });
      expect((yield* world.handlers.thread_read(CALLER, { threadId: "hidden" })).outcome).toBe(
        "not_found",
      );
      expect((yield* world.handlers.thread_wait(CALLER, { threadId: "hidden" })).outcome).toBe(
        "not_found",
      );
      expect(
        (yield* world.handlers.thread_start(CALLER, start({ project: "private" }))).outcome,
      ).toBe("not_found");
      const listed = yield* world.handlers.threads_list(CALLER, {});
      expect(listed.threads.map((thread) => thread.title)).toEqual(["Visible"]);
      expect((yield* world.handlers.projects(CALLER)).projects.map((entry) => entry.name)).toEqual([
        "app",
      ]);
    }),
  );

  it.effect(
    "starts a labelled thread, capped at the connection's ceiling, the way the app does",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        const result = yield* world.handlers.thread_start(CALLER, start({ access: "full-access" }));
        expect(result).toMatchObject({
          outcome: "started",
          thread: { access: "auto-accept-edits", workspace: "worktree", model: "GPT-6 Astra" },
        });
        const [command] = world.bootstrapped;
        expect(command).toMatchObject({
          runtimeMode: "auto-accept-edits",
          fromOutside: { ...CALLER, maxRuntimeMode: "auto-accept-edits" },
          bootstrap: {
            createThread: {
              projectId: APP,
              runtimeMode: "auto-accept-edits",
              outsideOrigin: CALLER,
            },
            prepareWorktree: { projectCwd: "/repos/app", baseBranch: "main" },
            runSetupScript: true,
          },
        });
      }),
  );

  it.effect("labels a thread an assistant started with which assistant it is", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const grok: OutsideAgentCaller = { ...CALLER, name: "Grok Bot", assistant: "grok-bot" };
      expect((yield* world.handlers.thread_start(grok, start())).outcome).toBe("started");
      expect(world.bootstrapped[0]?.bootstrap?.createThread?.outsideOrigin).toEqual(grok);
    }),
  );

  it.effect("sends only to threads this connection started", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ threads: [makeThread({}), ownThread("mine")] });
      const theirs = yield* world.handlers.thread_send(CALLER, {
        threadId: USER_THREAD,
        message: "Also fix the other one.",
      });
      expect(theirs.outcome).toBe("not_yours");
      const mine = yield* world.handlers.thread_send(CALLER, { threadId: "mine", message: "More" });
      expect(mine.outcome).toBe("sent");
      expect(world.dispatched).toMatchObject([
        {
          type: "thread.turn.start",
          threadId: "mine",
          fromOutside: { ...CALLER, maxRuntimeMode: "auto-accept-edits" },
        },
      ]);
    }),
  );

  it.effect("refuses a send when the user raised the thread above the ceiling", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        threads: [ownThread("raised", { runtimeMode: "full-access" })],
      });
      const result = yield* world.handlers.thread_send(CALLER, {
        threadId: "raised",
        message: "Go",
      });
      expect(result.outcome).toBe("not_allowed");
      expect(result.detail).toContain("above what Claude Code may use");
      expect(world.dispatched).toHaveLength(0);
    }),
  );
});

describe("connect tools: busy and limits", () => {
  it.effect(
    "queues a send while a turn runs, one per thread, and answers busy while an approval waits or when the decider says so",
    () =>
      Effect.gen(function* () {
        const workingSession = { ...running!, threadId: ThreadId.make("working") };
        const world = yield* makeWorld({
          threads: [
            ownThread("working", { session: workingSession }),
            ownThread("holding", {
              session: { ...running!, threadId: ThreadId.make("holding") },
              queuedFollowUps: [
                {
                  messageId: "held" as never,
                  text: "earlier",
                  attachments: [],
                  fromOutside: { connectionId: CONNECTION, name: "Claude Code" },
                  runtimeMode: "auto-accept-edits",
                  interactionMode: "default",
                  createdAt: AT,
                },
              ],
            }),
            ownThread("asking", {
              activities: [
                {
                  id: EventId.make("approval-1"),
                  tone: "approval",
                  kind: "approval.requested",
                  summary: "Run the tests",
                  payload: { requestId: "request-1" },
                  turnId: null,
                  createdAt: AT,
                },
              ],
            }),
          ],
        });
        const working = yield* world.handlers.thread_send(CALLER, {
          threadId: "working",
          message: "x",
        });
        expect(working).toMatchObject({ outcome: "queued", threadId: "working" });
        expect(world.dispatched).toEqual([
          expect.objectContaining({
            type: "thread.follow-up.submit",
            turnId: "turn-running",
            delivery: "queue",
            message: expect.objectContaining({ messageId: working.messageId, text: "x" }),
            fromOutside: expect.objectContaining({ connectionId: CONNECTION }),
          }),
        ]);
        const holding = yield* world.handlers.thread_send(CALLER, {
          threadId: "holding",
          message: "x",
        });
        const asking = yield* world.handlers.thread_send(CALLER, {
          threadId: "asking",
          message: "x",
        });
        expect([holding.outcome, asking.outcome]).toEqual(["busy", "busy"]);
        expect(holding.detail).toContain("earlier message is still queued");
        expect(world.dispatched).toHaveLength(1);

        // The user's own send landed in between: the decider refuses, by type.
        const raced = yield* makeWorld({
          threads: [ownThread("idle")],
          refuse: { type: "thread.turn.start", refusal: "thread_busy" },
        });
        const result = yield* raced.handlers.thread_send(CALLER, {
          threadId: "idle",
          message: "x",
          requestId: "send-1",
        });
        expect(result.outcome).toBe("busy");
        // Nothing happened, so the same request id may try again.
        expect(raced.requests.rows.size).toBe(0);
      }),
  );

  it.live("holds the running cap when starts arrive together", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const gate = yield* world.hold();
      const starts = [];
      for (let index = 0; index < 6; index += 1) {
        starts.push(
          yield* world.handlers
            .thread_start(CALLER, start({ requestId: `start-${index}`, title: `Task ${index}` }))
            .pipe(Effect.forkChild),
        );
      }
      // Let every call reach the bootstrap or its refusal before releasing it.
      yield* Effect.yieldNow;
      yield* Effect.sleep("50 millis");
      yield* Deferred.succeed(gate, undefined);
      const results = yield* Effect.forEach(starts, Fiber.join);
      const outcomes = results.map((result) => result.outcome).toSorted();
      expect(outcomes).toEqual(["limit", "limit", "started", "started", "started", "started"]);
      const refused = results.find((result) => result.outcome === "limit");
      expect(refused?.detail).toContain("the most at once is 4");
    }),
  );

  it.effect("answers limit with when to try again past 120 calls a minute", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      for (let call = 0; call < 120; call += 1) {
        expect((yield* world.handlers.projects(CALLER)).outcome).toBe("ok");
      }
      const over = yield* world.handlers.agents(CALLER, {});
      expect(over.outcome).toBe("limit");
      expect(over.retryAfterSeconds).toBeGreaterThan(0);
    }),
  );
});

describe("connect tools: request ids", () => {
  it.effect("answers a retry from the first call, and refuses the id for other work", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const first = yield* world.handlers.thread_start(CALLER, start({ requestId: "same" }));
      const retry = yield* world.handlers.thread_start(CALLER, start({ requestId: "same" }));
      expect(retry).toEqual(first);
      expect(world.bootstrapped).toHaveLength(1);

      const other = yield* world.handlers.thread_start(
        CALLER,
        start({ requestId: "same", prompt: "Something else" }),
      );
      expect(other.outcome).toBe("conflict");
      expect(world.bootstrapped).toHaveLength(1);
    }),
  );

  it.effect("never runs a start a restart cut off again, and names what it left", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const first = yield* world.handlers.thread_start(CALLER, start({ requestId: "cut-off" }));
      expect(first.outcome).toBe("started");
      // A restart before it answered: the startup sweep marked its row failed.
      const key = `${CONNECTION}\u0000cut-off`;
      world.requests.rows.set(key, {
        ...world.requests.rows.get(key)!,
        state: "failed",
        resultJson: null,
      });

      const retry = yield* world.handlers.thread_start(CALLER, start({ requestId: "cut-off" }));
      expect(retry.outcome).toBe("failed");
      expect(retry.detail).toContain(first.thread!.threadId);
      expect(retry.detail).toContain("new requestId");
      expect(world.bootstrapped).toHaveLength(1);
      // Nor can it take a message: it never finished setting up.
      const made = world.threads.get(first.thread!.threadId)!;
      yield* world.update({ ...made, session: null });
      const send = yield* world.handlers.thread_send(CALLER, {
        threadId: made.id,
        message: "Go",
      });
      expect(send.outcome).toBe("failed");
    }),
  );
});

describe("connect tools: review fixes", () => {
  it.effect(
    "gives a request id reused after its row is gone new ids, never the old message's",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ threads: [ownThread("mine")] });
        const forgetRows = () => world.requests.rows.clear();
        yield* world.handlers.thread_send(CALLER, {
          threadId: "mine",
          message: "Go",
          requestId: "r",
        });
        forgetRows();
        yield* world.handlers.thread_send(CALLER, {
          threadId: "mine",
          message: "Go",
          requestId: "r",
        });
        const [first, second] = world.dispatched.filter(
          (command) => command.type === "thread.turn.start",
        ) as ReadonlyArray<Extract<OrchestrationCommand, { type: "thread.turn.start" }>>;
        expect(second?.message.messageId).not.toBe(first?.message.messageId);
        expect(second?.commandId).not.toBe(first?.commandId);

        const started = yield* world.handlers.thread_start(CALLER, start({ requestId: "s" }));
        forgetRows();
        const again = yield* world.handlers.thread_start(CALLER, start({ requestId: "s" }));
        expect(again.thread?.threadId).not.toBe(started.thread?.threadId);
      }),
  );

  it.live("answers conflict to other work under a request id still in flight", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ threads: [ownThread("mine")] });
      const gate = yield* world.hold();
      const first = yield* world.handlers
        .thread_start(CALLER, start({ requestId: "same" }))
        .pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      const otherStart = yield* world.handlers.thread_start(
        CALLER,
        start({ requestId: "same", prompt: "Something else" }),
      );
      const send = yield* world.handlers.thread_send(CALLER, {
        threadId: "mine",
        message: "More",
        requestId: "same",
      });
      expect([otherStart.outcome, send.outcome]).toEqual(["conflict", "conflict"]);
      yield* Deferred.succeed(gate, undefined);
      expect((yield* Fiber.join(first)).outcome).toBe("started");
      expect(world.bootstrapped).toHaveLength(1);
    }),
  );

  it.effect("won't replay a request whose thread left the connection's projects", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      expect((yield* world.handlers.thread_start(CALLER, start({ requestId: "r" }))).outcome).toBe(
        "started",
      );
      world.setGrant({
        connectionId: CONNECTION,
        name: "Claude Code",
        access: "start",
        maxRuntimeMode: "auto-accept-edits",
        projectIds: [PRIVATE],
      });
      const retry = yield* world.handlers.thread_start(CALLER, start({ requestId: "r" }));
      expect(retry.outcome).toBe("not_found");
      expect(retry.thread).toBeUndefined();
    }),
  );

  it.effect("counts a running thread toward the cap after it was archived", () =>
    Effect.gen(function* () {
      const archivedRunning = (id: string) =>
        ownThread(id, {
          archivedAt: AT,
          session: { ...running!, threadId: ThreadId.make(id) },
        });
      const world = yield* makeWorld({
        threads: ["a", "b", "c", "d"].map(archivedRunning),
      });
      expect((yield* world.handlers.thread_start(CALLER, start())).outcome).toBe("limit");
    }),
  );

  it.effect("doesn't name running threads in projects the connection no longer sees", () =>
    Effect.gen(function* () {
      const runningIn = (id: string, projectId: ProjectId) =>
        ownThread(id, {
          projectId,
          title: `secret ${id}`,
          session: { ...running!, threadId: ThreadId.make(id) },
        });
      const world = yield* makeWorld({
        threads: [runningIn("a", PRIVATE), runningIn("b", PRIVATE), runningIn("c", APP)].concat(
          runningIn("d", APP),
        ),
      });
      const refused = yield* world.handlers.thread_start(CALLER, start());
      expect(refused.outcome).toBe("limit");
      expect(refused.detail).toContain('"secret c"');
      expect(refused.detail).not.toContain("secret a");
      expect(refused.detail).toContain("2 threads in projects you can no longer see");
    }),
  );

  it.effect("searches only the projects the connection sees", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.handlers.threads_list(CALLER, { query: "flaky" });
      expect(world.searched).toMatchObject([{ query: "flaky", projectIds: [APP] }]);
    }),
  );

  it.effect("won't stop a thread the user raised above the ceiling", () =>
    Effect.gen(function* () {
      const raised = ownThread("raised", {
        runtimeMode: "full-access",
        session: { ...running!, threadId: ThreadId.make("raised") },
      });
      const world = yield* makeWorld({ threads: [raised] });
      expect((yield* world.handlers.thread_stop(CALLER, { threadId: "raised" })).outcome).toBe(
        "not_allowed",
      );
      expect(world.dispatched).toHaveLength(0);

      // Raised between the check and the stop: the decider refuses it, by type.
      const racing = yield* makeWorld({
        threads: [
          ownThread("racing", { session: { ...running!, threadId: ThreadId.make("racing") } }),
        ],
        refuse: { type: "thread.turn.interrupt", refusal: "above_ceiling" },
      });
      expect((yield* racing.handlers.thread_stop(CALLER, { threadId: "racing" })).outcome).toBe(
        "not_allowed",
      );

      // Stopping a parent names any child left running above this connection's access limit.
      const parent = ownThread("parent-stop", {
        runtimeMode: "auto-accept-edits",
        session: { ...running!, threadId: ThreadId.make("parent-stop") },
      });
      const raisedChild = ownThread("raised-child", {
        title: "Deploy prod",
        parentThreadId: ThreadId.make("parent-stop"),
        attachedToParent: true,
        runtimeMode: "full-access",
        session: { ...running!, threadId: ThreadId.make("raised-child") },
      });
      const familyWorld = yield* makeWorld({ threads: [parent, raisedChild] });
      const stopped = yield* familyWorld.handlers.thread_stop(CALLER, {
        threadId: "parent-stop",
      });
      expect(stopped.outcome).toBe("stopped");
      expect(stopped.detail).toContain("Deploy prod");
    }),
  );
});

describe("thread_wait", () => {
  it.live("returns when the thread stops working, with its newest reply", () =>
    Effect.gen(function* () {
      const busy = ownThread("busy", { session: { ...running!, threadId: ThreadId.make("busy") } });
      const world = yield* makeWorld({ threads: [busy] });
      const waiting = yield* world.handlers
        .thread_wait(CALLER, { threadId: "busy", seconds: 5 })
        .pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      yield* world.update({
        ...busy,
        session: { ...running!, threadId: busy.id, status: "ready", activeTurnId: null },
        messages: [
          ...busy.messages,
          {
            id: "reply" as never,
            role: "assistant",
            text: "Fixed: the test waited on a timer.",
            turnId: null,
            streaming: false,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
      });
      const result = yield* Fiber.join(waiting);
      expect(result).toMatchObject({
        outcome: "done",
        thread: { status: "idle" },
        reply: "Fixed: the test waited on a timer.",
      });
    }),
  );

  it.effect("says a message whose turn never ran was taken back, so the agent can send again", () =>
    Effect.gen(function* () {
      const refused = ownThread("refused");
      const world = yield* makeWorld({
        threads: [
          {
            ...refused,
            messages: refused.messages.map((message) => ({ ...message, notSent: true as const })),
          },
        ],
      });
      expect(
        yield* world.handlers.thread_wait(CALLER, {
          threadId: "refused",
          messageId: "refused-first",
        }),
      ).toMatchObject({ outcome: "taken_back" });
      // The agent's read labels it too.
      const read = yield* world.handlers.thread_read(CALLER, { threadId: "refused" });
      expect(read.messages.find((message) => message.messageId === "refused-first")).toMatchObject({
        notSent: true,
      });
    }),
  );

  it.live("does not return an earlier turn's reply when a newly sent message's turn starts", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("repro-1236");
      const oldTurn = {
        turnId: TurnId.make("turn-1"),
        state: "completed" as const,
        requestedAt: AT,
        startedAt: AT,
        completedAt: AT,
        assistantMessageId: "reply-1" as never,
      };
      const turnRow = (
        patch: Partial<ProjectionTurn> &
          Pick<ProjectionTurn, "turnId" | "pendingMessageId" | "state">,
      ): ProjectionTurn => ({
        threadId,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        assistantMessageId: null,
        requestedAt: AT,
        startedAt: AT,
        completedAt: null,
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
        checkpointThreadDiffStat: null,
        checkpointCompletedAt: null,
        ...patch,
      });
      const sentMessage = {
        id: "msg-2" as never,
        role: "user" as const,
        text: "New prompt",
        fromOutside: { connectionId: CONNECTION, name: "Claude Code" },
        turnId: null,
        streaming: false,
        createdAt: AT,
        updatedAt: AT,
      };
      const earlierReply = {
        id: "reply-1" as never,
        role: "assistant" as const,
        text: "Earlier Dec 1 reply",
        turnId: TurnId.make("turn-1"),
        streaming: false,
        createdAt: AT,
        updatedAt: AT,
      };
      // Exact state right after thread.turn.start commits: session is starting,
      // latestTurn still points at turn-1, and the new message is pending.
      const starting = ownThread("repro-1236", {
        session: {
          ...running!,
          threadId,
          status: "starting",
          activeTurnId: null,
        },
        latestTurn: oldTurn,
        messages: [...ownThread("repro-1236").messages, earlierReply, sentMessage],
      });
      const completedTurn1 = turnRow({
        turnId: TurnId.make("turn-1"),
        pendingMessageId: MessageId.make("repro-1236-first"),
        state: "completed",
        completedAt: AT,
      });
      const world = yield* makeWorld({
        threads: [starting],
        turns: new Map([
          [
            threadId,
            [
              completedTurn1,
              turnRow({
                turnId: null,
                pendingMessageId: MessageId.make("msg-2"),
                state: "pending",
              }),
            ],
          ],
        ]),
      });
      const waiting = yield* world.handlers
        .thread_wait(CALLER, { threadId, messageId: "msg-2", seconds: 5 })
        .pipe(Effect.forkChild);
      // Provider starts turn-2: latestTurn moves from turn-1 to turn-2 (running).
      yield* Effect.sleep("20 millis");
      yield* world.update(
        {
          ...starting,
          session: {
            ...running!,
            threadId,
            status: "running",
            activeTurnId: TurnId.make("turn-2"),
          },
          latestTurn: {
            turnId: TurnId.make("turn-2"),
            state: "running",
            requestedAt: AT,
            startedAt: AT,
            completedAt: null,
            assistantMessageId: null,
          },
        },
        [
          completedTurn1,
          turnRow({
            turnId: TurnId.make("turn-2"),
            pendingMessageId: MessageId.make("msg-2"),
            state: "running",
          }),
        ],
      );
      // Leave enough time for coalesceLatestAggregateEvents to emit the running reading.
      yield* Effect.sleep("200 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      // Turn-2 completes with its own reply.
      yield* world.update(
        {
          ...starting,
          session: {
            ...running!,
            threadId,
            status: "ready",
            activeTurnId: null,
          },
          latestTurn: {
            turnId: TurnId.make("turn-2"),
            state: "completed",
            requestedAt: AT,
            startedAt: AT,
            completedAt: AT,
            assistantMessageId: "reply-2" as never,
          },
          messages: [
            ...starting.messages,
            {
              id: "reply-2" as never,
              role: "assistant",
              text: "New Dec 3 reply",
              turnId: TurnId.make("turn-2"),
              streaming: false,
              createdAt: AT,
              updatedAt: AT,
            },
          ],
        },
        [
          completedTurn1,
          turnRow({
            turnId: TurnId.make("turn-2"),
            pendingMessageId: MessageId.make("msg-2"),
            state: "completed",
            completedAt: AT,
          }),
        ],
      );
      const result = yield* Fiber.join(waiting);
      expect(result).toMatchObject({
        outcome: "done",
        thread: { status: "idle" },
        reply: "New Dec 3 reply",
        replyMessageId: "reply-2",
      });
    }),
  );

  it.effect(
    "never returns an earlier turn's reply on timeout, empty followed turn, or taken-back message",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("no-stale-reply");
        const oldTurn = {
          turnId: TurnId.make("turn-1"),
          state: "completed" as const,
          requestedAt: AT,
          startedAt: AT,
          completedAt: AT,
          assistantMessageId: "reply-1" as never,
        };
        const earlierReply = {
          id: "reply-1" as never,
          role: "assistant" as const,
          text: "Old reply",
          turnId: TurnId.make("turn-1"),
          streaming: false,
          createdAt: AT,
          updatedAt: AT,
        };
        const msg2 = {
          id: "msg-2" as never,
          role: "user" as const,
          text: "Prompt 2",
          fromOutside: { connectionId: CONNECTION, name: "Claude Code" },
          turnId: null,
          streaming: false,
          createdAt: AT,
          updatedAt: AT,
        };
        const makeTurn = (
          patch: Partial<ProjectionTurn> &
            Pick<ProjectionTurn, "turnId" | "pendingMessageId" | "state">,
        ): ProjectionTurn => ({
          threadId,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          requestedAt: AT,
          startedAt: AT,
          completedAt: null,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
          checkpointThreadDiffStat: null,
          checkpointCompletedAt: null,
          ...patch,
        });

        // 1. Timeout while starting: still_working with null reply (never reply-1).
        const starting = ownThread("no-stale-reply", {
          session: { ...running!, threadId, status: "starting", activeTurnId: null },
          latestTurn: oldTurn,
          messages: [...ownThread("no-stale-reply").messages, earlierReply, msg2],
        });
        const startWorld = yield* makeWorld({
          threads: [starting],
          turns: new Map([
            [
              threadId,
              [
                makeTurn({
                  turnId: TurnId.make("turn-1"),
                  pendingMessageId: MessageId.make("no-stale-reply-first"),
                  state: "completed",
                  completedAt: AT,
                }),
                makeTurn({
                  turnId: null,
                  pendingMessageId: MessageId.make("msg-2"),
                  state: "pending",
                }),
              ],
            ],
          ]),
        });
        const timedOutFiber = yield* startWorld.handlers
          .thread_wait(CALLER, { threadId, messageId: "msg-2", seconds: 2 })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("2 seconds");
        const timedOut = yield* Fiber.join(timedOutFiber);
        expect(timedOut).toMatchObject({
          outcome: "still_working",
          reply: null,
          replyMessageId: null,
        });

        // 2. Followed turn ends with no assistant text: done with null reply (never reply-1).
        const emptyDoneWorld = yield* makeWorld({
          threads: [
            ownThread("no-stale-reply", {
              session: { ...running!, threadId, status: "ready", activeTurnId: null },
              latestTurn: { ...oldTurn, turnId: TurnId.make("turn-2"), assistantMessageId: null },
              messages: [...ownThread("no-stale-reply").messages, earlierReply, msg2],
            }),
          ],
          turns: new Map([
            [
              threadId,
              [
                makeTurn({
                  turnId: TurnId.make("turn-1"),
                  pendingMessageId: MessageId.make("no-stale-reply-first"),
                  state: "completed",
                  completedAt: AT,
                }),
                makeTurn({
                  turnId: TurnId.make("turn-2"),
                  pendingMessageId: MessageId.make("msg-2"),
                  state: "completed",
                  completedAt: AT,
                }),
              ],
            ],
          ]),
        });
        const emptyDone = yield* emptyDoneWorld.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-2",
        });
        expect(emptyDone).toMatchObject({
          outcome: "done",
          reply: null,
          replyMessageId: null,
        });

        // 3. Taken-back message on a thread with an earlier reply omits reply fields.
        const takenBackWorld = yield* makeWorld({
          threads: [
            ownThread("no-stale-reply", {
              session: { ...running!, threadId, status: "ready", activeTurnId: null },
              latestTurn: oldTurn,
              messages: [
                ...ownThread("no-stale-reply").messages,
                earlierReply,
                { ...msg2, notSent: true as const },
              ],
            }),
          ],
        });
        const takenBack = yield* takenBackWorld.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-2",
        });
        expect(takenBack.outcome).toBe("taken_back");
        expect(takenBack.reply).toBeUndefined();
        expect(takenBack.replyMessageId).toBeUndefined();
      }),
  );

  it.live(
    "returns taken_back immediately when a queued message is removed during a running turn",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("queued-cancel");
        const base = ownThread("queued-cancel", {
          session: {
            ...running!,
            threadId,
            status: "running",
            activeTurnId: TurnId.make("turn-1"),
          },
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "running",
            requestedAt: AT,
            startedAt: AT,
            completedAt: null,
            assistantMessageId: null,
          },
          queuedFollowUps: [
            {
              messageId: MessageId.make("queued-msg"),
              text: "Follow up",
              attachments: [],
              fromOutside: { connectionId: CONNECTION, name: "Claude Code" },
              runtimeMode: "auto-accept-edits",
              interactionMode: "default",
              createdAt: AT,
            },
          ],
        });
        const world = yield* makeWorld({ threads: [base] });
        const waiting = yield* world.handlers
          .thread_wait(CALLER, { threadId, messageId: "queued-msg", seconds: 5 })
          .pipe(Effect.forkChild);
        yield* Effect.sleep("20 millis");
        // Remove from queue while turn-1 is STILL running.
        yield* world.update({ ...base, queuedFollowUps: [] });
        const result = yield* Fiber.join(waiting);
        expect(result.outcome).toBe("taken_back");
        expect(result.reply).toBeUndefined();
        expect(result.replyMessageId).toBeUndefined();
      }),
  );

  it.effect(
    "returns the followed message's own reply even after a later turn has already started or finished",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("later-turn");
        const makeTurn = (
          patch: Partial<ProjectionTurn> &
            Pick<ProjectionTurn, "turnId" | "pendingMessageId" | "state">,
        ): ProjectionTurn => ({
          threadId,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          requestedAt: AT,
          startedAt: AT,
          completedAt: null,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
          checkpointThreadDiffStat: null,
          checkpointCompletedAt: null,
          ...patch,
        });
        const world = yield* makeWorld({
          threads: [
            ownThread("later-turn", {
              session: {
                ...running!,
                threadId,
                status: "running",
                activeTurnId: TurnId.make("turn-3"),
              },
              latestTurn: {
                turnId: TurnId.make("turn-3"),
                state: "running",
                requestedAt: "2026-10-23T10:03:00.000Z",
                startedAt: "2026-10-23T10:03:00.000Z",
                completedAt: null,
                assistantMessageId: null,
              },
              messages: [
                ...ownThread("later-turn").messages,
                {
                  id: "msg-2" as never,
                  role: "user",
                  text: "Second prompt",
                  turnId: null,
                  streaming: false,
                  createdAt: "2026-10-23T10:01:00.000Z",
                  updatedAt: "2026-10-23T10:01:00.000Z",
                },
                {
                  id: "reply-2" as never,
                  role: "assistant",
                  text: "Second reply",
                  turnId: TurnId.make("turn-2"),
                  streaming: false,
                  createdAt: "2026-10-23T10:02:00.000Z",
                  updatedAt: "2026-10-23T10:02:00.000Z",
                },
                {
                  id: "msg-3" as never,
                  role: "user",
                  text: "Third prompt",
                  turnId: null,
                  streaming: false,
                  createdAt: "2026-10-23T10:03:00.000Z",
                  updatedAt: "2026-10-23T10:03:00.000Z",
                },
                {
                  id: "reply-3" as never,
                  role: "assistant",
                  text: "Third reply streaming",
                  turnId: TurnId.make("turn-3"),
                  streaming: true,
                  createdAt: "2026-10-23T10:03:05.000Z",
                  updatedAt: "2026-10-23T10:03:05.000Z",
                },
              ],
            }),
          ],
          turns: new Map([
            [
              threadId,
              [
                makeTurn({
                  turnId: TurnId.make("turn-2"),
                  pendingMessageId: MessageId.make("msg-2"),
                  state: "completed",
                  requestedAt: "2026-10-23T10:01:00.000Z",
                  completedAt: "2026-10-23T10:02:00.000Z",
                }),
                makeTurn({
                  turnId: TurnId.make("turn-3"),
                  pendingMessageId: MessageId.make("msg-3"),
                  state: "running",
                  requestedAt: "2026-10-23T10:03:00.000Z",
                }),
              ],
            ],
          ]),
        });
        const result = yield* world.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-2",
          seconds: 5,
        });
        expect(result).toMatchObject({
          outcome: "done",
          reply: "Second reply",
          replyMessageId: "reply-2",
        });
      }),
  );

  it.effect(
    "ignores preceding-turn assistant text projected after a queued message and does not stop at room invites",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("reply-boundaries");
        const turnRow = (
          patch: Partial<ProjectionTurn> &
            Pick<ProjectionTurn, "turnId" | "pendingMessageId" | "state">,
        ): ProjectionTurn => ({
          threadId,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          requestedAt: AT,
          startedAt: AT,
          completedAt: null,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
          checkpointThreadDiffStat: null,
          checkpointCompletedAt: null,
          ...patch,
        });

        // 1. Preceding turn A's final message is projected AFTER dequeued prompt B
        // entered thread.messages: polling B before B binds (and if B finishes
        // unbound with no text) must return null, never A's reply.
        const lateTurnAThread = ownThread("reply-boundaries", {
          session: { ...running!, threadId, status: "starting", activeTurnId: null },
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: AT,
            startedAt: AT,
            completedAt: AT,
            assistantMessageId: "reply-1-late" as never,
          },
          messages: [
            ...ownThread("reply-boundaries").messages,
            {
              id: "msg-2" as never,
              role: "user",
              text: "Queued prompt B",
              turnId: null,
              streaming: false,
              createdAt: "2026-10-23T10:01:00.000Z",
              updatedAt: "2026-10-23T10:01:00.000Z",
            },
            {
              id: "reply-1-late" as never,
              role: "assistant",
              text: "Preceding turn A final reply projected late",
              turnId: TurnId.make("turn-1"),
              streaming: false,
              createdAt: "2026-10-23T10:01:01.000Z",
              updatedAt: "2026-10-23T10:01:01.000Z",
            },
          ],
        });
        const lateWorld = yield* makeWorld({
          threads: [lateTurnAThread],
          turns: new Map([
            [
              threadId,
              [
                turnRow({
                  turnId: TurnId.make("turn-1"),
                  pendingMessageId: MessageId.make("reply-boundaries-first"),
                  state: "completed",
                  completedAt: AT,
                }),
                turnRow({
                  turnId: null,
                  pendingMessageId: MessageId.make("msg-2"),
                  state: "pending",
                  requestedAt: "2026-10-23T10:01:00.000Z",
                }),
              ],
            ],
          ]),
        });
        const polled = yield* lateWorld.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-2",
          seconds: 0,
        });
        expect(polled).toMatchObject({
          outcome: "still_working",
          reply: null,
          replyMessageId: null,
        });

        // Also when unbound B ends with no text of its own.
        const unboundEmptyWorld = yield* makeWorld({
          threads: [
            {
              ...lateTurnAThread,
              session: { ...running!, threadId, status: "ready", activeTurnId: null },
            },
          ],
          turns: new Map([
            [
              threadId,
              [
                turnRow({
                  turnId: TurnId.make("turn-1"),
                  pendingMessageId: MessageId.make("reply-boundaries-first"),
                  state: "completed",
                  completedAt: AT,
                }),
              ],
            ],
          ]),
        });
        const unboundDone = yield* unboundEmptyWorld.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-2",
          seconds: 0,
        });
        expect(unboundDone).toMatchObject({
          outcome: "done",
          reply: null,
          replyMessageId: null,
        });

        // 2. A room invite (role: "user", turnId: null, requestKind: "invite")
        // between prompt B and its reply is a turn aside, not a later user turn.
        const inviteWorld = yield* makeWorld({
          threads: [
            ownThread("reply-boundaries", {
              session: { ...running!, threadId, status: "ready", activeTurnId: null },
              messages: [
                ...ownThread("reply-boundaries").messages,
                {
                  id: "msg-2" as never,
                  role: "user",
                  text: "Prompt with invite",
                  turnId: null,
                  streaming: false,
                  createdAt: "2026-10-23T10:01:00.000Z",
                  updatedAt: "2026-10-23T10:01:00.000Z",
                },
                {
                  id: "invite-1" as never,
                  role: "user",
                  text: "Invited reviewer",
                  requestKind: "invite",
                  turnId: null,
                  streaming: false,
                  createdAt: "2026-10-23T10:01:01.000Z",
                  updatedAt: "2026-10-23T10:01:01.000Z",
                },
                {
                  id: "reply-after-invite" as never,
                  role: "assistant",
                  text: "Final reply after invite",
                  turnId: TurnId.make("turn-2"),
                  streaming: false,
                  createdAt: "2026-10-23T10:01:02.000Z",
                  updatedAt: "2026-10-23T10:01:02.000Z",
                },
              ],
            }),
          ],
        });
        const afterInvite = yield* inviteWorld.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-2",
          seconds: 0,
        });
        expect(afterInvite).toMatchObject({
          outcome: "done",
          reply: "Final reply after invite",
          replyMessageId: "reply-after-invite",
        });

        // A check-back turn that ran after an unbound prompt must not be
        // returned as the prompt's reply in the transcript fallback.
        const checkBackWorld = yield* makeWorld({
          threads: [
            ownThread("reply-boundaries", {
              messages: [
                ...ownThread("reply-boundaries").messages,
                {
                  id: "msg-unbound" as never,
                  role: "user",
                  text: "Silent prompt",
                  turnId: null,
                  streaming: false,
                  createdAt: "2026-10-23T10:01:00.000Z",
                  updatedAt: "2026-10-23T10:01:00.000Z",
                },
                {
                  id: "reply-check-back" as never,
                  role: "assistant",
                  text: "Check-back status update",
                  turnId: TurnId.make("turn-check-back"),
                  streaming: false,
                  createdAt: "2026-10-23T10:01:01.000Z",
                  updatedAt: "2026-10-23T10:01:01.000Z",
                },
              ],
              activities: [
                {
                  id: EventId.make("act-cb-fired"),
                  tone: "info",
                  kind: "check-back.fired",
                  summary: "Checked back",
                  payload: {},
                  turnId: TurnId.make("turn-check-back"),
                  createdAt: "2026-10-23T10:01:00.500Z",
                },
              ],
            }),
          ],
        });
        const afterCheckBack = yield* checkBackWorld.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-unbound",
          seconds: 0,
        });
        expect(afterCheckBack).toMatchObject({
          outcome: "done",
          reply: null,
          replyMessageId: null,
        });
      }),
  );

  it.effect(
    "does not hang on a leftover pending start when the session has already failed or stopped",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("terminal-pending");
        const world = yield* makeWorld({
          threads: [
            ownThread("terminal-pending", {
              session: {
                ...running!,
                threadId,
                status: "error",
                activeTurnId: null,
                lastError: "provider crashed",
              },
              messages: [
                ...ownThread("terminal-pending").messages,
                {
                  id: "msg-failed" as never,
                  role: "user",
                  text: "Crashed prompt",
                  turnId: null,
                  streaming: false,
                  createdAt: "2026-10-23T10:01:00.000Z",
                  updatedAt: "2026-10-23T10:01:00.000Z",
                },
              ],
            }),
          ],
          turns: new Map([
            [
              threadId,
              [
                {
                  turnId: null,
                  threadId,
                  pendingMessageId: MessageId.make("msg-failed"),
                  sourceProposedPlanThreadId: null,
                  sourceProposedPlanId: null,
                  assistantMessageId: null,
                  state: "pending",
                  requestedAt: "2026-10-23T10:01:00.000Z",
                  startedAt: null,
                  completedAt: null,
                  checkpointTurnCount: null,
                  checkpointRef: null,
                  checkpointStatus: null,
                  checkpointFiles: [],
                  checkpointThreadDiffStat: null,
                  checkpointCompletedAt: null,
                },
              ],
            ],
          ]),
        });
        const result = yield* world.handlers.thread_wait(CALLER, {
          threadId,
          messageId: "msg-failed",
          seconds: 0,
        });
        expect(result).toMatchObject({
          outcome: "done",
          reply: null,
          replyMessageId: null,
        });
      }),
  );

  it.effect(
    "reports taken_back when a queued message is removed just before the wait deadline",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("cancel-near-timeout");
        const base = ownThread("cancel-near-timeout", {
          session: {
            ...running!,
            threadId,
            status: "running",
            activeTurnId: TurnId.make("turn-1"),
          },
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "running",
            requestedAt: AT,
            startedAt: AT,
            completedAt: null,
            assistantMessageId: null,
          },
          queuedFollowUps: [
            {
              messageId: MessageId.make("queued-msg"),
              text: "Follow up",
              attachments: [],
              fromOutside: { connectionId: CONNECTION, name: "Claude Code" },
              runtimeMode: "auto-accept-edits",
              interactionMode: "default",
              createdAt: AT,
            },
          ],
        });
        const world = yield* makeWorld({ threads: [base] });
        const waiting = yield* world.handlers
          .thread_wait(CALLER, { threadId, messageId: "queued-msg", seconds: 2 })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        // Mutate state without delivering a coalesced stream tick before timeout:
        // simulates removal committing inside the 150 ms coalescing window.
        world.threads.set(threadId, { ...base, queuedFollowUps: [] });
        yield* TestClock.adjust("2 seconds");
        const result = yield* Fiber.join(waiting);
        expect(result.outcome).toBe("taken_back");
        expect(result.reply).toBeUndefined();
        expect(result.replyMessageId).toBeUndefined();
      }),
  );

  it.live(
    "follows direct and queued thread_send end-to-end through the real orchestration engine and projections",
    () =>
      Effect.gen(function* () {
        const requests = makeRequests();
        const grant: OutsideAgentLiveGrant = {
          connectionId: CONNECTION,
          name: "Claude Code",
          access: "work",
          maxRuntimeMode: "auto-accept-edits",
          projectIds: [APP],
        };
        const layer = Layer.mergeAll(
          OrchestrationLayerLive.pipe(
            Layer.provide(RepositoryIdentityResolverLive),
            Layer.provide(SqlitePersistenceMemory),
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "connect-wait-" })),
            Layer.provideMerge(NodeServices.layer),
          ),
          Layer.succeed(OutsideAgentConnections, {
            authenticate: () => Effect.succeed(null),
            grant: () => Effect.succeed(grant),
          }),
          Layer.succeed(ThreadBootstrap, {
            runTurnStart: () => Effect.die("unused"),
            startChild: () => Effect.die("unused"),
          } as never),
          Layer.succeed(ProviderRegistry, { getProviders: Effect.succeed(PROVIDERS) } as never),
          Layer.succeed(GitVcsDriver, {} as never),
          Layer.succeed(OutsideAgentRequests, requests.store),
          ServerSettingsService.layerTest(),
        );
        yield* Effect.gen(function* () {
          const engine = yield* OrchestrationEngineService;
          const handlers = yield* makeConnectToolHandlers(yield* makeConnectToolDeps);
          const threadId = ThreadId.make("real-thread");
          const modelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6-astra",
          };
          const sessionOf = (
            status: "starting" | "running" | "ready",
            activeTurnId: TurnId | null,
            updatedAt: string,
          ) => ({
            threadId,
            status,
            providerName: "codex" as const,
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "auto-accept-edits" as const,
            activeTurnId,
            lastError: null,
            updatedAt,
          });
          // Seed project, thread, and an earlier completed turn-1 with reply-1.
          yield* engine.dispatch({
            type: "project.create",
            commandId: CommandId.make("cmd-proj"),
            projectId: APP,
            title: "app",
            workspaceRoot: "/repos/app",
            createdAt: "2026-12-01T10:00:00.000Z",
          });
          yield* engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-thread"),
            threadId,
            projectId: APP,
            title: "Real thread",
            modelSelection,
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            branch: "main",
            worktreePath: null,
            outsideOrigin: { connectionId: CONNECTION, name: "Claude Code" },
            createdAt: "2026-12-01T10:00:01.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-turn-1"),
            threadId,
            message: {
              messageId: MessageId.make("msg-1"),
              role: "user",
              text: "Dec 1 prompt",
              attachments: [],
            },
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            createdAt: "2026-12-01T10:00:02.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-1-accept"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-1"), "2026-12-01T10:00:03.000Z"),
            turnStartedBy: { messageId: MessageId.make("msg-1"), turnId: TurnId.make("turn-1") },
            createdAt: "2026-12-01T10:00:03.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-reply-1-delta"),
            threadId,
            messageId: MessageId.make("reply-1"),
            delta: "Earlier Dec 1 reply",
            turnId: TurnId.make("turn-1"),
            createdAt: "2026-12-01T10:00:04.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-reply-1-done"),
            threadId,
            messageId: MessageId.make("reply-1"),
            turnId: TurnId.make("turn-1"),
            completesTurn: false,
            createdAt: "2026-12-01T10:00:05.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-1-ready"),
            threadId,
            session: sessionOf("ready", null, "2026-12-01T10:00:06.000Z"),
            createdAt: "2026-12-01T10:00:06.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("cmd-turn-1-complete"),
            threadId,
            turnId: TurnId.make("turn-1"),
            state: "completed",
            completedAt: "2026-12-01T10:00:06.000Z",
            createdAt: "2026-12-01T10:00:06.000Z",
          });

          // Part A: Direct send -> wait while starting -> provider turn.started ->
          // markProviderTurnAccepted -> assistant reply-2 -> turn-2 completed.
          const sent = yield* handlers.thread_send(CALLER, {
            threadId,
            message: "Dec 3 prompt",
            requestId: "req-direct",
          });
          expect(sent.outcome).toBe("sent");
          const msg2 = MessageId.make(sent.messageId!);
          const waitDirect = yield* handlers
            .thread_wait(CALLER, { threadId, messageId: msg2, seconds: 5 })
            .pipe(Effect.forkChild);
          yield* Effect.sleep("30 millis");
          // Ingestion emits turn.started as provider:true before reactor binds messageId.
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-2-provider"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-2"), "2026-12-03T10:00:01.000Z"),
            turnStartedBy: { provider: true },
            createdAt: "2026-12-03T10:00:01.000Z",
          });
          yield* Effect.sleep("160 millis");
          expect(waitDirect.pollUnsafe()).toBeUndefined();
          // Reactor binds msg2 -> turn-2.
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-2-accept"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-2"), "2026-12-03T10:00:02.000Z"),
            turnStartedBy: { messageId: msg2, turnId: TurnId.make("turn-2") },
            createdAt: "2026-12-03T10:00:02.000Z",
          });
          yield* Effect.sleep("160 millis");
          expect(waitDirect.pollUnsafe()).toBeUndefined();

          // Part B: Queue a third message while turn-2 is still running.
          const queued = yield* handlers.thread_send(CALLER, {
            threadId,
            message: "Queued prompt",
            requestId: "req-queued",
          });
          expect(queued.outcome).toBe("queued");
          const msg3 = MessageId.make(queued.messageId!);
          const waitQueued = yield* handlers
            .thread_wait(CALLER, { threadId, messageId: msg3, seconds: 5 })
            .pipe(Effect.forkChild);

          // Finish turn-2 with reply-2.
          yield* engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-reply-2-delta"),
            threadId,
            messageId: MessageId.make("reply-2"),
            delta: "Dec 3 reply",
            turnId: TurnId.make("turn-2"),
            createdAt: "2026-12-03T10:00:03.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-reply-2-done"),
            threadId,
            messageId: MessageId.make("reply-2"),
            turnId: TurnId.make("turn-2"),
            completesTurn: false,
            createdAt: "2026-12-03T10:00:04.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-2-ready"),
            threadId,
            session: sessionOf("ready", null, "2026-12-03T10:00:05.000Z"),
            createdAt: "2026-12-03T10:00:05.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("cmd-turn-2-complete"),
            threadId,
            turnId: TurnId.make("turn-2"),
            state: "completed",
            completedAt: "2026-12-03T10:00:05.000Z",
            createdAt: "2026-12-03T10:00:05.000Z",
          });

          const directResult = yield* Fiber.join(waitDirect);
          expect(directResult).toMatchObject({
            outcome: "done",
            thread: { status: "idle" },
            reply: "Dec 3 reply",
            replyMessageId: "reply-2",
          });

          // Dequeue msg3: transitions through session.status === "starting" while
          // latestTurn still points at turn-2, then starts and finishes turn-3.
          yield* engine.dispatch({
            type: "thread.follow-up.send-queued",
            commandId: CommandId.make("cmd-dequeue-3"),
            threadId,
            messageId: msg3,
            outsideOrigin: {
              connectionId: CONNECTION,
              name: "Claude Code",
              access: "work",
              maxRuntimeMode: "auto-accept-edits",
            },
            createdAt: "2026-12-03T10:00:06.000Z",
          });
          yield* Effect.sleep("160 millis");
          expect(waitQueued.pollUnsafe()).toBeUndefined();
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-3-accept"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-3"), "2026-12-03T10:00:07.000Z"),
            turnStartedBy: { messageId: msg3, turnId: TurnId.make("turn-3") },
            createdAt: "2026-12-03T10:00:07.000Z",
          });
          yield* Effect.sleep("160 millis");
          expect(waitQueued.pollUnsafe()).toBeUndefined();
          yield* engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-reply-3-delta"),
            threadId,
            messageId: MessageId.make("reply-3"),
            delta: "Queued reply",
            turnId: TurnId.make("turn-3"),
            createdAt: "2026-12-03T10:00:08.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-reply-3-done"),
            threadId,
            messageId: MessageId.make("reply-3"),
            turnId: TurnId.make("turn-3"),
            completesTurn: false,
            createdAt: "2026-12-03T10:00:09.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-3-ready"),
            threadId,
            session: sessionOf("ready", null, "2026-12-03T10:00:10.000Z"),
            createdAt: "2026-12-03T10:00:10.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("cmd-turn-3-complete"),
            threadId,
            turnId: TurnId.make("turn-3"),
            state: "completed",
            completedAt: "2026-12-03T10:00:10.000Z",
            createdAt: "2026-12-03T10:00:10.000Z",
          });

          const queuedResult = yield* Fiber.join(waitQueued);
          expect(queuedResult).toMatchObject({
            outcome: "done",
            thread: { status: "idle" },
            reply: "Queued reply",
            replyMessageId: "reply-3",
          });

          // Part C: Provider check-back finishes while msg4 is still pending;
          // wait must NOT settle on the check-back, and must wait for turn-4.
          const sent4 = yield* handlers.thread_send(CALLER, {
            threadId,
            message: "Prompt 4 behind check-back",
            requestId: "req-checkback-before",
          });
          expect(sent4.outcome).toBe("sent");
          const msg4 = MessageId.make(sent4.messageId!);
          const wait4 = yield* handlers
            .thread_wait(CALLER, { threadId, messageId: msg4, seconds: 5 })
            .pipe(Effect.forkChild);
          yield* Effect.sleep("20 millis");
          // Check-back starts and completes while msg4's pendingStart is intact.
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-cb-1-start"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-cb-1"), "2026-12-03T10:01:00.000Z"),
            turnStartedBy: { provider: true },
            createdAt: "2026-12-03T10:01:00.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-cb-1-delta"),
            threadId,
            messageId: MessageId.make("reply-cb-1"),
            delta: "Check-back reply",
            turnId: TurnId.make("turn-cb-1"),
            createdAt: "2026-12-03T10:01:01.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-cb-1-done"),
            threadId,
            messageId: MessageId.make("reply-cb-1"),
            turnId: TurnId.make("turn-cb-1"),
            completesTurn: false,
            createdAt: "2026-12-03T10:01:01.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-cb-1-ready"),
            threadId,
            session: sessionOf("ready", null, "2026-12-03T10:01:02.000Z"),
            createdAt: "2026-12-03T10:01:02.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("cmd-cb-1-complete"),
            threadId,
            turnId: TurnId.make("turn-cb-1"),
            state: "completed",
            completedAt: "2026-12-03T10:01:02.000Z",
            createdAt: "2026-12-03T10:01:02.000Z",
          });
          yield* Effect.sleep("180 millis");
          // Must STILL be waiting: check-back ended, not msg4!
          expect(wait4.pollUnsafe()).toBeUndefined();

          // Now msg4 runs and finishes BEFORE markProviderTurnAccepted runs, AND a
          // second check-back starts right after before keepCurrentSession binds msg4 -> turn-4.
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-4-provider"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-4"), "2026-12-03T10:01:03.000Z"),
            turnStartedBy: { provider: true },
            createdAt: "2026-12-03T10:01:03.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-reply-4-delta"),
            threadId,
            messageId: MessageId.make("reply-4"),
            delta: "Prompt 4 reply",
            turnId: TurnId.make("turn-4"),
            createdAt: "2026-12-03T10:01:04.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-reply-4-done"),
            threadId,
            messageId: MessageId.make("reply-4"),
            turnId: TurnId.make("turn-4"),
            completesTurn: false,
            createdAt: "2026-12-03T10:01:04.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-4-ready"),
            threadId,
            session: sessionOf("ready", null, "2026-12-03T10:01:05.000Z"),
            createdAt: "2026-12-03T10:01:05.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("cmd-turn-4-complete"),
            threadId,
            turnId: TurnId.make("turn-4"),
            state: "completed",
            completedAt: "2026-12-03T10:01:05.000Z",
            createdAt: "2026-12-03T10:01:05.000Z",
          });
          // Second check-back starts before reactor's late markProviderTurnAccepted lands.
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-cb-2-start"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-cb-2"), "2026-12-03T10:01:06.000Z"),
            turnStartedBy: { provider: true },
            createdAt: "2026-12-03T10:01:06.000Z",
          });
          // Late acknowledgement binds msg4 -> turn-4 without touching turn-cb-2's live session.
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-4-bind"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-cb-2"), "2026-12-03T10:01:07.000Z"),
            keepCurrentSession: true,
            turnStartedBy: { messageId: msg4, turnId: TurnId.make("turn-4") },
            createdAt: "2026-12-03T10:01:07.000Z",
          });
          const result4 = yield* Fiber.join(wait4);
          expect(result4).toMatchObject({
            outcome: "done",
            reply: "Prompt 4 reply",
            replyMessageId: "reply-4",
          });

          // Part D: Restart cut-off replay of an accepted direct thread_send
          // recovers its original messageId from the event store so a follow-up
          // thread_wait targets the original turn instead of a later one.
          const directKey = `${CONNECTION}\u0000req-direct`;
          const directRow = requests.rows.get(directKey)!;
          requests.rows.set(directKey, {
            ...directRow,
            state: "failed",
            resultJson: null,
          });
          const replayed = yield* handlers.thread_send(CALLER, {
            threadId,
            message: "Dec 3 prompt",
            requestId: "req-direct",
          });
          expect(replayed).toMatchObject({
            outcome: "sent",
            threadId,
            messageId: msg2,
          });
          const waitedReplay = yield* handlers.thread_wait(CALLER, {
            threadId,
            messageId: replayed.messageId,
            seconds: 5,
          });
          expect(waitedReplay).toMatchObject({
            outcome: "done",
            reply: "Dec 3 reply",
            replyMessageId: "reply-2",
          });

          // Part E: Answering a blocking question waits until `user-input.resolved`
          // lands so an immediate `thread_wait` sees `working` instead of
          // `needs the user` for the question that was just answered.
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-5-running"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-5"), "2026-12-03T10:02:00.000Z"),
            createdAt: "2026-12-03T10:02:00.000Z",
          });
          yield* engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("cmd-q5-ask"),
            threadId,
            activity: {
              id: EventId.make("act-q5-ask"),
              tone: "info",
              kind: "user-input.requested",
              summary: "Question",
              payload: {
                requestId: "req-q5",
                isBlocking: true,
                questions: [
                  {
                    id: "choice",
                    header: "Choice",
                    question: "Proceed?",
                    options: [{ label: "Yes", description: "Continue" }],
                  },
                ],
              },
              turnId: TurnId.make("turn-5"),
              createdAt: "2026-12-03T10:02:01.000Z",
            },
            createdAt: "2026-12-03T10:02:01.000Z",
          });
          const answering5 = yield* handlers
            .thread_answer(CALLER, {
              threadId,
              waitingId: "req-q5",
              answers: ["Yes"],
              requestId: "req-ans-5",
            })
            .pipe(Effect.forkChild);
          yield* Effect.sleep("25 millis");
          // Reactor hasn't resolved req-q5 yet: thread_answer must still wait.
          expect(answering5.pollUnsafe()).toBeUndefined();
          yield* engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("cmd-q5-resolved"),
            threadId,
            activity: {
              id: EventId.make("act-q5-resolved"),
              tone: "info",
              kind: "user-input.resolved",
              summary: "User input submitted",
              payload: { requestId: "req-q5", answers: { choice: "Yes" } },
              turnId: TurnId.make("turn-5"),
              createdAt: "2026-12-03T10:02:02.000Z",
            },
            createdAt: "2026-12-03T10:02:02.000Z",
          });
          const answer5 = yield* Fiber.join(answering5);
          expect(answer5).toMatchObject({ outcome: "answered", threadId });
          expect(answer5.messageId).toBeUndefined();

          // Immediate thread_wait must NOT see `needs the user` for req-q5.
          const wait5 = yield* handlers
            .thread_wait(CALLER, { threadId, seconds: 5 })
            .pipe(Effect.forkChild);
          yield* Effect.sleep("160 millis");
          expect(wait5.pollUnsafe()).toBeUndefined();
          yield* engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-reply-5-delta"),
            threadId,
            messageId: MessageId.make("reply-5"),
            delta: "Finished after answer",
            turnId: TurnId.make("turn-5"),
            createdAt: "2026-12-03T10:02:03.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-reply-5-done"),
            threadId,
            messageId: MessageId.make("reply-5"),
            turnId: TurnId.make("turn-5"),
            completesTurn: false,
            createdAt: "2026-12-03T10:02:04.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-5-ready"),
            threadId,
            session: sessionOf("ready", null, "2026-12-03T10:02:05.000Z"),
            createdAt: "2026-12-03T10:02:05.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("cmd-turn-5-complete"),
            threadId,
            turnId: TurnId.make("turn-5"),
            state: "completed",
            completedAt: "2026-12-03T10:02:05.000Z",
            createdAt: "2026-12-03T10:02:05.000Z",
          });
          const waited5 = yield* Fiber.join(wait5);
          expect(waited5).toMatchObject({
            outcome: "done",
            thread: { status: "idle" },
            reply: "Finished after answer",
            replyMessageId: "reply-5",
          });

          // Part F: Message-mode question while idle starts a new turn before
          // `user-input.resolved`; `thread_answer` returns its `messageId` so
          // `thread_wait` follows that exact new turn to completion.
          yield* engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("cmd-q6-ask"),
            threadId,
            activity: {
              id: EventId.make("act-q6-ask"),
              tone: "info",
              kind: "user-input.requested",
              summary: "Question",
              payload: {
                requestId: "req-q6",
                responseMode: "message",
                questions: [
                  {
                    id: "target",
                    header: "Target",
                    question: "Which target?",
                    options: [{ label: "Prod", description: "Production" }],
                  },
                ],
              },
              turnId: TurnId.make("turn-5"),
              createdAt: "2026-12-03T10:03:00.000Z",
            },
            createdAt: "2026-12-03T10:03:00.000Z",
          });
          const answering6 = yield* handlers
            .thread_answer(CALLER, {
              threadId,
              waitingId: "req-q6",
              answers: ["Prod"],
              requestId: "req-ans-6",
            })
            .pipe(Effect.forkChild);
          yield* Effect.sleep("25 millis");
          expect(answering6.pollUnsafe()).toBeUndefined();
          const answerMsg6 = MessageId.make("question-answer:req-q6");
          yield* engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("question-answer-start:req-q6"),
            threadId,
            message: {
              messageId: answerMsg6,
              role: "user",
              text: "Which target?\nProd",
              attachments: [],
            },
            runtimeMode: "auto-accept-edits",
            interactionMode: "default",
            fromOutside: {
              connectionId: CONNECTION,
              name: "Claude Code",
              access: "work",
              maxRuntimeMode: "auto-accept-edits",
            },
            answering: ApprovalRequestId.make("req-q6"),
            createdAt: "2026-12-03T10:03:01.000Z",
          });
          yield* engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("question-answer-resolved:req-q6"),
            threadId,
            activity: {
              id: EventId.make("question-answer-resolved:req-q6"),
              tone: "info",
              kind: "user-input.resolved",
              summary: "User input submitted",
              payload: { requestId: "req-q6", answers: { target: "Prod" } },
              turnId: TurnId.make("turn-5"),
              createdAt: "2026-12-03T10:03:01.000Z",
            },
            createdAt: "2026-12-03T10:03:01.000Z",
          });
          const answer6 = yield* Fiber.join(answering6);
          expect(answer6).toMatchObject({
            outcome: "answered",
            threadId,
            messageId: answerMsg6,
          });
          const wait6 = yield* handlers
            .thread_wait(CALLER, { threadId, messageId: answer6.messageId, seconds: 5 })
            .pipe(Effect.forkChild);
          yield* Effect.sleep("160 millis");
          expect(wait6.pollUnsafe()).toBeUndefined();
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-6-accept"),
            threadId,
            session: sessionOf("running", TurnId.make("turn-6"), "2026-12-03T10:03:02.000Z"),
            turnStartedBy: { messageId: answerMsg6, turnId: TurnId.make("turn-6") },
            createdAt: "2026-12-03T10:03:02.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-reply-6-delta"),
            threadId,
            messageId: MessageId.make("reply-6"),
            delta: "Deployed to Prod",
            turnId: TurnId.make("turn-6"),
            createdAt: "2026-12-03T10:03:03.000Z",
          });
          yield* engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-reply-6-done"),
            threadId,
            messageId: MessageId.make("reply-6"),
            turnId: TurnId.make("turn-6"),
            completesTurn: false,
            createdAt: "2026-12-03T10:03:04.000Z",
          });
          yield* engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("cmd-turn-6-ready"),
            threadId,
            session: sessionOf("ready", null, "2026-12-03T10:03:05.000Z"),
            createdAt: "2026-12-03T10:03:05.000Z",
          });
          yield* engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("cmd-turn-6-complete"),
            threadId,
            turnId: TurnId.make("turn-6"),
            state: "completed",
            completedAt: "2026-12-03T10:03:05.000Z",
            createdAt: "2026-12-03T10:03:05.000Z",
          });
          const waited6 = yield* Fiber.join(wait6);
          expect(waited6).toMatchObject({
            outcome: "done",
            thread: { status: "idle" },
            reply: "Deployed to Prod",
            replyMessageId: "reply-6",
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "surfaces reactor delivery failures, host-closed questions, and timeouts from thread_answer",
    () =>
      Effect.gen(function* () {
        const questionThread = makeThread({
          id: USER_THREAD,
          activities: [
            {
              id: EventId.make("q-open"),
              tone: "info",
              kind: "user-input.requested",
              summary: "Pick one",
              payload: {
                requestId: "req-live",
                questions: [
                  {
                    id: "q1",
                    header: "Choice",
                    question: "Which?",
                    options: [{ label: "A", description: "First" }],
                  },
                ],
              },
              turnId: null,
              createdAt: AT,
            },
          ],
        });
        const world = yield* makeWorld({
          grant: { access: "work" },
          threads: [questionThread],
          autoResolveAnswers: false,
        });

        const waitForDispatch = (count: number) =>
          Effect.gen(function* () {
            for (let attempt = 0; attempt < 100; attempt += 1) {
              if (world.dispatched.length >= count) return world.dispatched[count - 1]!;
              yield* Effect.yieldNow;
            }
            return yield* Effect.die(new Error(`Expected ${count} dispatched commands`));
          });

        // 1. Reactor ceiling/access refusal (`Answer from ... not sent`) -> not_allowed.
        const refusedFiber = yield* world.handlers
          .thread_answer(CALLER, {
            threadId: USER_THREAD,
            waitingId: "req-live",
            answers: ["A"],
            requestId: "ans-refused",
          })
          .pipe(Effect.forkChild);
        const refusedCmd = (yield* waitForDispatch(1)).commandId;
        yield* world.publishEvent({
          aggregateKind: "thread",
          aggregateId: USER_THREAD,
          sequence: 10,
          type: "thread.activity-appended",
          payload: {
            threadId: USER_THREAD,
            activity: {
              id: EventId.make("act-refused"),
              tone: "error",
              kind: "provider.user-input.respond.failed",
              summary: "Answer from Claude Code not sent",
              payload: {
                requestId: "req-live",
                commandId: refusedCmd,
                detail: "Claude Code was removed in Threadlines.",
              },
              turnId: null,
              createdAt: AT,
            },
          },
        } as unknown as OrchestrationEvent);
        expect(yield* Fiber.join(refusedFiber)).toMatchObject({
          outcome: "not_allowed",
          detail: "Claude Code was removed in Threadlines.",
          threadId: USER_THREAD,
        });

        // 2. Stale provider request -> not_open.
        const staleFiber = yield* world.handlers
          .thread_answer(CALLER, {
            threadId: USER_THREAD,
            waitingId: "req-live",
            answers: ["A"],
            requestId: "ans-stale",
          })
          .pipe(Effect.forkChild);
        const staleCmd = (yield* waitForDispatch(2)).commandId;
        yield* world.publishEvent({
          aggregateKind: "thread",
          aggregateId: USER_THREAD,
          sequence: 11,
          type: "thread.activity-appended",
          payload: {
            threadId: USER_THREAD,
            activity: {
              id: EventId.make("act-stale"),
              tone: "error",
              kind: "provider.user-input.respond.failed",
              summary: "Provider user input response failed",
              payload: {
                requestId: "req-live",
                commandId: staleCmd,
                detail: "Unknown pending user-input request: req-live",
              },
              turnId: null,
              createdAt: AT,
            },
          },
        } as unknown as OrchestrationEvent);
        expect(yield* Fiber.join(staleFiber)).toMatchObject({
          outcome: "not_open",
          threadId: USER_THREAD,
        });

        // 3. Question closed by session stop before delivery -> not_open.
        const closedFiber = yield* world.handlers
          .thread_answer(CALLER, {
            threadId: USER_THREAD,
            waitingId: "req-live",
            answers: ["A"],
            requestId: "ans-closed",
          })
          .pipe(Effect.forkChild);
        yield* waitForDispatch(3);
        yield* world.publishEvent({
          aggregateKind: "thread",
          aggregateId: USER_THREAD,
          sequence: 12,
          type: "thread.activity-appended",
          payload: {
            threadId: USER_THREAD,
            activity: {
              id: EventId.make("act-expired"),
              tone: "info",
              kind: "user-input.resolved",
              summary: "Expired",
              payload: { requestId: "req-live", reason: "session-stopped" },
              turnId: null,
              createdAt: AT,
            },
          },
        } as unknown as OrchestrationEvent);
        expect(yield* Fiber.join(closedFiber)).toMatchObject({
          outcome: "not_open",
          threadId: USER_THREAD,
        });

        // 3b. Codex turn-completed expiry -> not_open.
        const codexExpiredFiber = yield* world.handlers
          .thread_answer(CALLER, {
            threadId: USER_THREAD,
            waitingId: "req-live",
            answers: ["A"],
            requestId: "ans-codex-expired",
          })
          .pipe(Effect.forkChild);
        yield* waitForDispatch(4);
        yield* world.publishEvent({
          aggregateKind: "thread",
          aggregateId: USER_THREAD,
          sequence: 13,
          type: "thread.activity-appended",
          payload: {
            threadId: USER_THREAD,
            activity: {
              id: EventId.make("act-codex-expired"),
              tone: "info",
              kind: "user-input.resolved",
              summary: "Question closed",
              payload: { requestId: "req-live", answers: {}, reason: "turn-completed" },
              turnId: null,
              createdAt: AT,
            },
          },
        } as unknown as OrchestrationEvent);
        expect(yield* Fiber.join(codexExpiredFiber)).toMatchObject({
          outcome: "not_open",
          threadId: USER_THREAD,
        });

        // 4. Timeout while the question is still open reports `failed` without
        // caching `answered` (so `--wait` does not run and retry checks state).
        const slowFiber = yield* world.handlers
          .thread_answer(CALLER, {
            threadId: USER_THREAD,
            waitingId: "req-live",
            answers: ["A"],
            requestId: "ans-slow",
          })
          .pipe(Effect.forkChild);
        yield* waitForDispatch(5);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(slowFiber)).toMatchObject({
          outcome: "failed",
          detail: expect.stringContaining("Timed out"),
          threadId: USER_THREAD,
        });
        expect(world.requests.rows.get(`${CONNECTION}\u0000ans-slow`)?.resultJson).toBeNull();
      }),
  );

  it.effect(
    "replays a thread_answer cut off by a restart as answered or failed, never started",
    () =>
      Effect.gen(function* () {
        const acceptedCommand = CommandId.make("server:outside-answer:accepted");
        const unsettledCommand = CommandId.make("server:outside-answer:unsettled");
        const lostCommand = CommandId.make("server:outside-answer:lost");
        const thread = makeThread({
          id: USER_THREAD,
          messages: [
            {
              id: MessageId.make("question-answer:req-q-1"),
              role: "user",
              text: "Which?\nA",
              turnId: null,
              streaming: false,
              createdAt: AT,
              updatedAt: AT,
            },
          ],
          activities: [
            {
              id: EventId.make("q-1"),
              tone: "info",
              kind: "user-input.requested",
              summary: "Pick one",
              payload: {
                requestId: "req-q-1",
                questions: [
                  {
                    id: "q1",
                    header: "Choice",
                    question: "Which?",
                    options: [{ label: "A", description: "First" }],
                  },
                ],
              },
              turnId: null,
              createdAt: AT,
            },
            {
              id: EventId.make("q-2"),
              tone: "info",
              kind: "user-input.requested",
              summary: "Still open after restart",
              payload: {
                requestId: "req-q-2",
                responseMode: "message",
                questions: [
                  {
                    id: "q2",
                    header: "Choice 2",
                    question: "Which 2?",
                    options: [{ label: "B", description: "Second" }],
                  },
                ],
              },
              turnId: null,
              createdAt: AT,
            },
          ],
        });
        const world = yield* makeWorld({
          grant: { access: "work" },
          threads: [thread],
          acceptedCommands: new Set([acceptedCommand, unsettledCommand]),
          threadEvents: new Map([
            [
              USER_THREAD,
              [
                {
                  sequence: 1,
                  commandId: acceptedCommand,
                  type: "thread.user-input-response-requested",
                  payload: { threadId: USER_THREAD, requestId: ApprovalRequestId.make("req-q-1") },
                } as unknown as OrchestrationEvent,
                {
                  sequence: 1,
                  commandId: unsettledCommand,
                  type: "thread.user-input-response-requested",
                  payload: { threadId: USER_THREAD, requestId: ApprovalRequestId.make("req-q-2") },
                } as unknown as OrchestrationEvent,
              ],
            ],
          ]),
        });
        const first = yield* world.handlers.thread_answer(CALLER, {
          threadId: USER_THREAD,
          waitingId: "req-q-1",
          answers: ["A"],
          requestId: "ans-accepted",
        });
        expect(first.outcome).toBe("answered");
        // Mark req-q-1 resolved on the thread while leaving req-q-2 open.
        world.threads.set(USER_THREAD, {
          ...thread,
          activities: [
            ...thread.activities,
            {
              id: EventId.make("q-1-resolved"),
              tone: "info",
              kind: "user-input.resolved",
              summary: "User input submitted",
              payload: { requestId: "req-q-1", answers: { q1: "A" } },
              turnId: null,
              createdAt: AT,
            },
          ],
        });
        // Simulate a restart cutting off an accepted+resolved answer, an
        // accepted-but-undelivered answer (question still open), and a lost answer.
        const acceptedKey = `${CONNECTION}\u0000ans-accepted`;
        const existing = world.requests.rows.get(acceptedKey)!;
        world.requests.rows.set(acceptedKey, {
          ...existing,
          commandId: acceptedCommand,
          state: "failed",
          resultJson: null,
        });
        world.requests.rows.set(`${CONNECTION}\u0000ans-unsettled`, {
          ...existing,
          requestId: "ans-unsettled",
          commandId: unsettledCommand,
          state: "failed",
          resultJson: null,
        });
        world.requests.rows.set(`${CONNECTION}\u0000ans-lost`, {
          ...existing,
          requestId: "ans-lost",
          commandId: lostCommand,
          state: "failed",
          resultJson: null,
        });

        const replayedAccepted = yield* world.handlers.thread_answer(CALLER, {
          threadId: USER_THREAD,
          waitingId: "req-q-1",
          answers: ["A"],
          requestId: "ans-accepted",
        });
        expect(replayedAccepted).toMatchObject({
          outcome: "answered",
          threadId: USER_THREAD,
          messageId: "question-answer:req-q-1",
        });

        // A replay whose command committed before restart but whose question is
        // still open must NOT report `answered`.
        const replayedUnsettled = yield* world.handlers.thread_answer(CALLER, {
          threadId: USER_THREAD,
          waitingId: "req-q-1",
          answers: ["A"],
          requestId: "ans-unsettled",
        });
        expect(replayedUnsettled).toMatchObject({
          outcome: "failed",
          threadId: USER_THREAD,
        });

        const replayedLost = yield* world.handlers.thread_answer(CALLER, {
          threadId: USER_THREAD,
          waitingId: "req-q-1",
          answers: ["A"],
          requestId: "ans-lost",
        });
        expect(replayedLost).toMatchObject({ outcome: "failed", threadId: USER_THREAD });
        expect(replayedLost.detail).toContain("answer");
        expect(replayedLost.detail).not.toContain("set up");
      }),
  );
});

describe("connect tools: the assistants door", () => {
  /** Runs `read` until `done` holds of it, letting the setup fiber run in between. */
  const until = <A>(read: Effect.Effect<A>, done: (value: A) => boolean) =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const value = yield* read;
        if (done(value)) return value;
        yield* Effect.yieldNow;
      }
      return yield* Effect.die(new Error("never happened"));
    });

  it.effect(
    "answers a start before its setup, with the thread id a retry and a read agree on",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ door: "assistant" });
        const gate = yield* world.hold("before_thread");
        const first = yield* world.handlers.thread_start(CALLER, start({ requestId: "start-1" }));
        expect(first).toMatchObject({ outcome: "starting", thread: { workspace: "worktree" } });
        const threadId = first.thread!.threadId;
        // The setup hasn't made the thread, and the answer is already back.
        expect(world.threads.has(threadId)).toBe(false);
        expect(world.requests.rows.get(`${CONNECTION}\u0000start-1`)).toMatchObject({
          state: "starting",
          threadId,
        });
        expect(yield* world.handlers.thread_read(CALLER, { threadId })).toMatchObject({
          outcome: "starting",
        });
        expect(
          (yield* world.handlers.threads_list(CALLER, {})).starting?.map((entry) => entry.threadId),
        ).toEqual([threadId]);
        const retried = yield* world.handlers.thread_start(CALLER, start({ requestId: "start-1" }));
        expect(retried).toMatchObject({ outcome: "starting", thread: { threadId } });
        expect(
          yield* world.handlers.thread_send(CALLER, {
            threadId,
            message: "more",
            requestId: "send-1",
          }),
        ).toMatchObject({ outcome: "busy" });

        yield* Deferred.succeed(gate, undefined);
        yield* until(
          world.handlers.thread_read(CALLER, { threadId }),
          (read) => read.outcome === "ok",
        );
        yield* until(
          Effect.sync(() => world.requests.rows.get(`${CONNECTION}\u0000start-1`)?.state),
          (state) => state === "done",
        );
        const afterSetup = yield* world.handlers.thread_start(
          CALLER,
          start({ requestId: "start-1" }),
        );
        expect(afterSetup).toMatchObject({ outcome: "started", thread: { threadId } });
        expect(world.bootstrapped).toHaveLength(1);
      }),
  );

  it.effect("gives an assistant a project's folder name, never the path to it", () =>
    Effect.gen(function* () {
      const local = yield* makeWorld();
      const assistant = yield* makeWorld({ door: "assistant" });
      const folders = (world: typeof local) =>
        world.handlers
          .projects(CALLER)
          .pipe(Effect.map((result) => result.projects.map((project) => project.folder)));
      expect(yield* folders(local)).toEqual(["/repos/app"]);
      expect(yield* folders(assistant)).toEqual(["app"]);
    }),
  );

  it.effect("records a setup that failed before its thread, for reads and waits", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ door: "assistant", failSetup: true });
      const started = yield* world.handlers.thread_start(CALLER, start({ requestId: "start-1" }));
      const threadId = started.thread!.threadId;
      const read = yield* until(
        world.handlers.thread_read(CALLER, { threadId }),
        (answer) => answer.outcome === "failed",
      );
      expect(read.detail).toContain("The worktree couldn't be made.");
      expect(yield* world.handlers.thread_wait(CALLER, { threadId })).toMatchObject({
        outcome: "failed",
      });
      expect(world.requests.rows.get(`${CONNECTION}\u0000start-1`)).toMatchObject({
        state: "failed",
      });
    }),
  );

  it.effect("refuses a start, send or stop without a requestId", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ door: "assistant", threads: [ownThread("mine")] });
      const answers = [
        yield* world.handlers.thread_start(CALLER, start()),
        yield* world.handlers.thread_send(CALLER, { threadId: "mine", message: "more" }),
        yield* world.handlers.thread_stop(CALLER, { threadId: "mine" }),
      ];
      for (const answer of answers) {
        expect(answer).toMatchObject({ outcome: "failed" });
        expect(answer.detail).toContain("requestId");
      }
      expect(world.bootstrapped).toHaveLength(0);
      expect(world.dispatched).toHaveLength(0);
    }),
  );

  it.effect("answers an assistant's start before the relay's timeout, even with slow git", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ door: "assistant", slowGit: true });
      const starting = yield* world.handlers
        .thread_start(CALLER, start({ requestId: "start-1" }))
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const answer = yield* Fiber.join(starting);
      expect(answer).toMatchObject({ outcome: "failed" });
      expect(answer.detail).toContain("took too long");
      // Nothing was made or recorded: the same requestId may try again.
      expect(world.bootstrapped).toHaveLength(0);
      expect(world.requests.rows.get(`${CONNECTION}\u0000start-1`)).toBeUndefined();
    }),
  );

  it.effect("holds a wait at most 25 seconds", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        door: "assistant",
        threads: [ownThread("mine", { session: { ...running!, threadId: ThreadId.make("mine") } })],
      });
      const waiting = yield* world.handlers
        .thread_wait(CALLER, { threadId: "mine", seconds: 60 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("25 seconds");
      expect(yield* Fiber.join(waiting)).toMatchObject({ outcome: "still_working" });
    }),
  );
});

// ---------------------------------------------------------------------------
// inbox, thread_changes, and what a thread waits on
// ---------------------------------------------------------------------------

const approval = (requestId: string, payload: Record<string, unknown> = {}) => ({
  id: `approval-${requestId}`,
  tone: "approval",
  kind: "approval.requested",
  summary: "Command approval requested",
  payload: { requestId, requestKind: "command", ...payload },
  turnId: "turn-1",
  createdAt: AT,
});

/** The assistants' record over a list, as AssistantEvents.since and .latest read it. */
const makeRecord = (
  events: Array<AssistantEvent>,
  options: { readonly prunedThroughSeq?: () => number; readonly running?: boolean } = {},
): Pick<AssistantEventsShape, "position" | "since" | "latest"> => {
  const lastSeq = () => events.reduce((max, event) => Math.max(max, event.seq), 0);
  return {
    position: Effect.sync(() => ({
      recordId: "record-1",
      running: options.running ?? true,
      lastSeq: lastSeq(),
      prunedThroughSeq: options.prunedThroughSeq?.() ?? 0,
    })),
    since: (input) =>
      Effect.sync(() => {
        const matching = events.filter(
          (event) =>
            event.seq > input.after &&
            (input.names === undefined || input.names.includes(event.name)) &&
            (input.projectIds === undefined || input.projectIds.includes(event.projectId)),
        );
        const more = matching.length > input.limit;
        const page = matching.slice(0, input.limit);
        return { events: page, more, upTo: more ? page.at(-1)!.seq : lastSeq() };
      }),
    latest: (input) =>
      Effect.sync(() => {
        const matching = events.filter(
          (event) =>
            (input.before === undefined || event.seq < input.before) &&
            (input.names === undefined || input.names.includes(event.name)) &&
            (input.projectIds === undefined || input.projectIds.includes(event.projectId)),
        );
        const truncated = matching.length > input.limit;
        return {
          events: truncated ? matching.slice(matching.length - input.limit) : matching,
          upTo: lastSeq(),
          truncated,
        };
      }),
  };
};

const recordedEvent = (seq: number, patch: Partial<AssistantEvent> = {}): AssistantEvent => ({
  eventId: `event-${seq}`,
  seq,
  name: "thread.finished",
  reason: "finished",
  threadId: USER_THREAD,
  projectId: APP,
  occurredAt: AT,
  recordedAt: AT,
  resolvedAt: null,
  resolvedReason: null,
  ...patch,
});

describe("inbox", () => {
  it.effect(
    "lists what needs the user live, and what finished or failed since the cursor, in its projects",
    () =>
      Effect.gen(function* () {
        const hidden = makeThread({
          id: ThreadId.make("hidden"),
          projectId: PRIVATE,
          activities: [approval("hidden-request")] as never,
        });
        const asking = makeThread({
          title: "Fix the build",
          activities: [approval("r1")] as never,
        });
        const events = [
          recordedEvent(1),
          recordedEvent(2, {
            name: "thread.failed",
            reason: "error",
            threadId: hidden.id,
            projectId: PRIVATE,
          }),
          recordedEvent(3, {
            name: "thread.failed",
            reason: "error",
            resolvedAt: AT,
            resolvedReason: "seen",
          }),
        ];
        const world = yield* makeWorld({
          grant: { access: "see" },
          threads: [asking, hidden],
          record: makeRecord(events),
        });

        const first = yield* world.handlers.inbox(CALLER, {});
        expect(first.needsYou).toEqual([
          {
            threadId: USER_THREAD,
            title: "Fix the build",
            projectId: APP,
            project: "app",
            kind: "approval",
            requestId: "r1",
            summary: "Wants to run a command",
            askedAt: AT,
            link: `https://app.threadlines.dev/env-mac/${USER_THREAD}`,
          },
        ]);
        expect(first.finished.map((event) => [event.threadId, event.summary])).toEqual([
          [USER_THREAD, "Finished"],
        ]);
        expect(first.failed).toMatchObject([
          { threadId: USER_THREAD, reason: "error", seenInThreadlines: true },
        ]);
        expect(first).toMatchObject({ more: false, recordKept: true });

        // Answered in Threadlines: gone from needsYou at once. Nothing new since the cursor.
        yield* world.update(
          makeThread({
            title: "Fix the build",
            activities: [
              approval("r1"),
              { ...approval("r1"), id: "resolved-r1", kind: "approval.resolved" },
            ] as never,
          }),
        );
        const again = yield* world.handlers.inbox(CALLER, { since: first.cursor! });
        expect(again).toMatchObject({ needsYou: [], finished: [], failed: [], more: false });

        // A later finish shows up after the cursor, and only that one.
        events.push(recordedEvent(4, { occurredAt: "2026-10-23T11:00:00.000Z" }));
        const later = yield* world.handlers.inbox(CALLER, { since: again.cursor! });
        expect(later.finished.map((event) => event.at)).toEqual(["2026-10-23T11:00:00.000Z"]);
      }),
  );

  it.effect(
    "leaves out a thread that moved out of the connection's projects since its event, without crowding out visible events",
    () =>
      Effect.gen(function* () {
        const atSeq = (seq: number) => new Date(Date.parse(AT) + seq * 60_000).toISOString();
        // Recorded while the thread was in "app"; it lives in a private project now.
        const moved = makeThread({
          id: ThreadId.make("moved-thread"),
          title: "Secret plans",
          projectId: PRIVATE,
        });
        const visible = makeThread({ title: "Visible work", projectId: APP });
        const events = [
          recordedEvent(1, { threadId: visible.id, projectId: APP, occurredAt: atSeq(1) }),
          ...Array.from({ length: 50 }, (_, index) =>
            recordedEvent(index + 2, {
              threadId: moved.id,
              projectId: APP,
              occurredAt: atSeq(index + 2),
            }),
          ),
        ];
        const world = yield* makeWorld({
          grant: { access: "see", projectIds: [APP] },
          threads: [visible, moved],
          record: makeRecord(events),
        });
        const result = yield* world.handlers.inbox(CALLER, {});
        expect(result.finished).toHaveLength(1);
        expect(result.finished[0]).toMatchObject({
          threadId: visible.id,
          title: "Visible work",
          at: atSeq(1),
        });
        expect(result.more).toBe(false);
        expect(result.truncated).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain("Secret plans");

        // When visible events straddle a block of moved events and exceed 50 total,
        // backfill collects the exact newest 50 visible events in oldest-first order.
        const mixedEvents = [
          ...Array.from({ length: 40 }, (_, index) =>
            recordedEvent(index + 1, {
              threadId: visible.id,
              projectId: APP,
              occurredAt: atSeq(index + 1),
            }),
          ),
          ...Array.from({ length: 30 }, (_, index) =>
            recordedEvent(index + 41, {
              threadId: moved.id,
              projectId: APP,
              occurredAt: atSeq(index + 41),
            }),
          ),
          ...Array.from({ length: 20 }, (_, index) =>
            recordedEvent(index + 71, {
              threadId: visible.id,
              projectId: APP,
              occurredAt: atSeq(index + 71),
            }),
          ),
        ];
        const mixedWorld = yield* makeWorld({
          grant: { access: "see", projectIds: [APP] },
          threads: [visible, moved],
          record: makeRecord(mixedEvents),
        });
        const mixed = yield* mixedWorld.handlers.inbox(CALLER, {});
        expect(mixed.finished).toHaveLength(50);
        expect(mixed.finished[0]?.at).toBe(atSeq(11));
        expect(mixed.finished[29]?.at).toBe(atSeq(40));
        expect(mixed.finished[30]?.at).toBe(atSeq(71));
        expect(mixed.finished[49]?.at).toBe(atSeq(90));
        expect(mixed.more).toBe(false);
        expect(mixed.truncated).toBe(true);
      }),
  );

  it.effect(
    "returns the newest events without a cursor, pages forward from a cursor, and resets when pruned or unknown",
    () =>
      Effect.gen(function* () {
        const atSeq = (seq: number) => new Date(Date.parse(AT) + seq * 60_000).toISOString();
        const events = Array.from({ length: 57 }, (_, index) =>
          recordedEvent(index + 1, { occurredAt: atSeq(index + 1) }),
        );
        let pruned = 0;
        const world = yield* makeWorld({
          threads: [makeThread({})],
          record: makeRecord(events, { prunedThroughSeq: () => pruned }),
        });

        // Without a cursor: newest 50 (8..57), oldest first, cursor at 57, truncated because 1..7 exist.
        const first = yield* world.handlers.inbox(CALLER, {});
        expect(first.finished).toHaveLength(50);
        expect(first.finished[0]?.at).toBe(atSeq(8));
        expect(first.finished.at(-1)?.at).toBe(atSeq(57));
        expect(first.more).toBe(false);
        expect(first.truncated).toBe(true);

        // From a valid cursor: pages forward oldest-first while more is true.
        for (let seq = 58; seq <= 114; seq += 1) {
          events.push(recordedEvent(seq, { occurredAt: atSeq(seq) }));
        }
        const page1 = yield* world.handlers.inbox(CALLER, { since: first.cursor! });
        expect(page1.finished).toHaveLength(50);
        expect(page1.finished[0]?.at).toBe(atSeq(58));
        expect(page1.finished.at(-1)?.at).toBe(atSeq(107));
        expect(page1.more).toBe(true);
        expect(page1.truncated).toBeUndefined();

        const page2 = yield* world.handlers.inbox(CALLER, { since: page1.cursor! });
        expect(page2.finished).toHaveLength(7);
        expect(page2.finished[0]?.at).toBe(atSeq(108));
        expect(page2.finished.at(-1)?.at).toBe(atSeq(114));
        expect(page2.more).toBe(false);
        expect(page2.truncated).toBeUndefined();

        // Older than what is kept, or not a cursor this computer gave out: newest 50 and truncated.
        pruned = 60;
        const old = yield* world.handlers.inbox(CALLER, { since: first.cursor! });
        expect(old).toMatchObject({ truncated: true, more: false });
        expect(old.finished).toHaveLength(50);
        expect(old.finished[0]?.at).toBe(atSeq(65));
        expect(old.finished.at(-1)?.at).toBe(atSeq(114));

        const junk = yield* world.handlers.inbox(CALLER, { since: "junk" });
        expect(junk).toMatchObject({ truncated: true, more: false });
        expect(junk.finished).toHaveLength(50);
        expect(junk.finished[0]?.at).toBe(atSeq(65));
        expect(junk.finished.at(-1)?.at).toBe(atSeq(114));

        // Malformed empty-sequence cursor (`ae1:record-1:`) must also reset to newest 50, not seq 0.
        pruned = 0;
        const emptySeq = yield* world.handlers.inbox(CALLER, { since: "YWUxOnJlY29yZC0xOg" });
        expect(emptySeq).toMatchObject({ truncated: true, more: false });
        expect(emptySeq.finished).toHaveLength(50);
        expect(emptySeq.finished[0]?.at).toBe(atSeq(65));
        expect(emptySeq.finished.at(-1)?.at).toBe(atSeq(114));
      }),
  );

  it.effect(
    "does not mark inbox truncated when hidden projects push total events over the page limit",
    () =>
      Effect.gen(function* () {
        const events = [
          ...Array.from({ length: 60 }, (_, index) =>
            recordedEvent(index + 1, { projectId: PRIVATE }),
          ),
          recordedEvent(61, { projectId: APP }),
        ];
        const world = yield* makeWorld({
          grant: { access: "see", projectIds: [APP] },
          threads: [makeThread({})],
          record: makeRecord(events),
        });
        const result = yield* world.handlers.inbox(CALLER, {});
        expect(result.finished).toHaveLength(1);
        expect(result.more).toBe(false);
        expect(result.truncated).toBeUndefined();
      }),
  );

  it.effect(
    "says the record isn't kept while no assistant is connected, and still lists what needs the user",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          threads: [makeThread({ activities: [approval("r1")] as never })],
          record: makeRecord([recordedEvent(1)], { running: false }),
        });
        const result = yield* world.handlers.inbox(CALLER, {});
        expect(result).toMatchObject({ recordKept: false, finished: [], failed: [] });
        expect(result.needsYou).toHaveLength(1);
      }),
  );
});

describe("thread_changes", () => {
  const checkpoint = (turnCount: number, files: ReadonlyArray<[string, number, number]>) => ({
    turnId: TurnId.make(`turn-${turnCount}`),
    checkpointTurnCount: turnCount,
    checkpointRef: `refs/threadlines/${turnCount}`,
    status: "ready",
    files: files.map(([path, additions, deletions]) => ({
      path,
      kind: "modified",
      additions,
      deletions,
    })),
    assistantMessageId: null,
    completedAt: AT,
  });

  const openPullRequest = {
    provider: "github",
    projectId: APP,
    projectTitle: "app",
    repository: "Acme/App",
    number: 42,
    title: "Fix the build",
    url: "https://github.com/acme/app/pull/42",
    author: null,
    headBranch: "fix/build",
    baseBranch: "release",
    state: "open",
    isDraft: false,
    additions: 30,
    deletions: 4,
    createdAt: AT,
    updatedAt: AT,
    viewerIsAuthor: true,
    viewerReviewRequested: false,
    reviewDecision: "approved",
    checksState: "failure",
    mergeability: "conflicting",
    labels: [],
    origin: "workspace",
  } as unknown as PullRequestListEntry;

  it.effect(
    "sums the counted turns' files, most changed first, with the pull request from its branch",
    () =>
      Effect.gen(function* () {
        const thread = makeThread({
          branch: "fix/build",
          checkpoints: [
            checkpoint(1, [["old.ts", 99, 99]]),
            checkpoint(2, [
              ["src/a.ts", 10, 2],
              ["src/b.ts", 1, 0],
            ]),
            checkpoint(3, [["src/a.ts", 5, 5]]),
          ] as never,
          // Turn 1 was committed: the sidebar counts from turn 2.
          diffStatBaselineTurnCount: 1,
          cumulativeDiffStat: { additions: 14, deletions: 6 },
        } as never);
        const asked: Array<unknown> = [];
        const world = yield* makeWorld({
          grant: { access: "see" },
          threads: [thread, makeThread({ id: ThreadId.make("hidden"), projectId: PRIVATE })],
          pullRequests: {
            list: (input) =>
              Effect.sync(() => {
                asked.push(input);
                return { viewer: "will", entries: [openPullRequest], errors: [] };
              }),
            lookup: () => Effect.succeed({ supported: true, answers: [] }),
          },
        });
        const result = yield* world.handlers.thread_changes(CALLER, { threadId: USER_THREAD });
        expect(result).toMatchObject({
          outcome: "ok",
          branch: "fix/build",
          base: "release",
          files: [
            { path: "src/a.ts", additions: 15, deletions: 7 },
            { path: "src/b.ts", additions: 1, deletions: 0 },
          ],
          totals: { files: 2, additions: 14, deletions: 6 },
          pullRequest: {
            number: 42,
            state: "open",
            checks: "failure",
            reviewDecision: "approved",
            mergeability: "conflicting",
          },
        });
        expect(asked).toEqual([{ state: "open", projectId: APP, includeAuthored: false }]);
        expect((yield* world.handlers.thread_changes(CALLER, { threadId: "hidden" })).outcome).toBe(
          "not_found",
        );
      }),
  );

  it.effect("lists at most 200 files, and answers null for a branch without a pull request", () =>
    Effect.gen(function* () {
      const files = Array.from(
        { length: 205 },
        (_, index) =>
          [`file-${String(index).padStart(3, "0")}.ts`, 1, 0] as [string, number, number],
      );
      const world = yield* makeWorld({
        threads: [
          makeThread({ branch: "feature/x", checkpoints: [checkpoint(1, files)] as never }),
        ],
        pullRequests: {
          list: () => Effect.succeed({ viewer: null, entries: [openPullRequest], errors: [] }),
          lookup: (input) =>
            Effect.succeed({
              supported: true,
              answers: input.items.map((item) => ({ item, pullRequest: null, answeredAt: AT })),
            }),
        },
      });
      const result = yield* world.handlers.thread_changes(CALLER, { threadId: USER_THREAD });
      expect(result.files).toHaveLength(200);
      expect(result.moreFiles).toBe(5);
      expect(result.totals).toEqual({ files: 205, additions: 205, deletions: 0 });
      // No pull request: the base is the repository's default branch.
      expect(result).toMatchObject({ pullRequest: null, base: "main" });
    }),
  );

  it.effect("keeps the open pull request it already listed when the lookup is slow", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        threads: [makeThread({ branch: "fix/build" })],
        pullRequests: {
          list: () => Effect.succeed({ viewer: null, entries: [openPullRequest], errors: [] }),
          lookup: () => Effect.never,
        },
      });
      const changes = yield* world.handlers
        .thread_changes(CALLER, { threadId: USER_THREAD })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("7 seconds");
      const result = yield* Fiber.join(changes);
      expect(result.pullRequest).toMatchObject({ number: openPullRequest.number });
    }),
  );
});

describe("what a thread waits on", () => {
  describe("other computers", () => {
    const MAC = { environmentId: EnvironmentId.make("env-mac"), label: "Mac" };
    const WINDOWS = { environmentId: EnvironmentId.make("env-windows"), label: "Windows PC" };
    const fakeComputers = (
      answer: PeerOutsideCallResult | "unreachable",
      linked: ReadonlyArray<typeof WINDOWS> = [WINDOWS],
    ) => {
      const calls: Array<PeerOutsideCallInput> = [];
      const otherComputers: NonNullable<ConnectToolDeps["otherComputers"]> = {
        here: Effect.succeed(MAC),
        find: (nameOrId) =>
          Effect.succeed(findComputer({ nameOrId, here: MAC, computers: linked })),
        reach: () =>
          Effect.succeed([
            {
              ...WINDOWS,
              computer: WINDOWS.label,
              state: "allowed" as const,
              access: "start" as const,
            },
            {
              environmentId: EnvironmentId.make("env-mini"),
              computer: "Mac mini",
              state: "offline" as const,
            },
          ]),
        call: (_computer, input) =>
          Effect.suspend(() => {
            calls.push(input);
            return answer === "unreachable"
              ? Effect.fail(new OtherComputerUnreachable({ detail: "no route" }))
              : Effect.succeed(answer);
          }),
      };
      return { otherComputers, calls };
    };

    it.effect("lists this computer and the linked ones, as each one answered", () =>
      Effect.gen(function* () {
        const { otherComputers } = fakeComputers({ outcome: "refused", detail: "x" });
        const world = yield* makeWorld({ otherComputers });
        expect((yield* world.handlers.computers(CALLER)).computers).toEqual([
          { id: "env-mac", name: "Mac", here: true, allowed: "yes", online: true },
          { id: "env-windows", name: "Windows PC", here: false, allowed: "yes", online: true },
          { id: "env-mini", name: "Mac mini", here: false, allowed: "unknown", online: false },
        ]);
      }),
    );

    it.effect(
      "sends a call naming another computer there, with what it may do here, and gives back its answer",
      () =>
        Effect.gen(function* () {
          const { otherComputers, calls } = fakeComputers({
            outcome: "ok",
            result: {
              outcome: "queued",
              detail: "Queued there.",
              threadId: "t-win",
              messageId: "m-1",
            },
          });
          const world = yield* makeWorld({ otherComputers, door: "assistant" });
          const sent = yield* world.handlers.thread_send(CALLER, {
            threadId: "t-win",
            message: "also run the tests",
            requestId: "send-1",
            computer: "windows pc",
          });
          expect(sent).toMatchObject({ outcome: "queued", threadId: "t-win", messageId: "m-1" });
          expect(calls).toEqual([
            {
              agent: expect.objectContaining({
                connectionId: CONNECTION,
                kind: "assistant",
                access: "start",
                maxRuntimeMode: "auto-accept-edits",
              }),
              tool: "thread_send",
              input: { threadId: "t-win", message: "also run the tests", requestId: "send-1" },
            },
          ]);
          // Nothing ran here.
          expect(world.dispatched).toEqual([]);

          // A wait there ends in time to come back through this door.
          yield* world.handlers.thread_wait(CALLER, { threadId: "t-win", computer: "Windows PC" });
          expect(calls.at(-1)?.input).toMatchObject({ seconds: 20 });
        }),
    );

    it.effect(
      "answers for a computer it can't use: unknown, not allowed there, unreachable, or above its level here",
      () =>
        Effect.gen(function* () {
          const unknown = yield* makeWorld({
            otherComputers: fakeComputers({ outcome: "refused", detail: "x" }).otherComputers,
          });
          expect(
            (yield* unknown.handlers.projects(CALLER, { computer: "Linux box" })).outcome,
          ).toBe("not_found");

          const refused = yield* makeWorld({
            otherComputers: fakeComputers({
              outcome: "refused",
              detail: "This computer hasn't allowed Claude Code to use it.",
            }).otherComputers,
          });
          expect(
            yield* refused.handlers.threads_list(CALLER, { computer: "Windows PC" }),
          ).toMatchObject({ outcome: "not_allowed", threads: [] });

          const offline = yield* makeWorld({
            otherComputers: fakeComputers("unreachable").otherComputers,
          });
          const stopped = yield* offline.handlers.thread_stop(CALLER, {
            threadId: "t-win",
            requestId: "stop-1",
            computer: "Windows PC",
          });
          expect(stopped.outcome).toBe("offline");
          expect(stopped.detail).toContain("same requestId");

          // Its level here is checked before anything goes there.
          const seeOnly = fakeComputers({ outcome: "ok", result: {} });
          const looking = yield* makeWorld({
            grant: { access: "see" },
            otherComputers: seeOnly.otherComputers,
          });
          expect(
            (yield* looking.handlers.thread_start(
              CALLER,
              start({ requestId: "start-1", computer: "Windows PC" }),
            )).outcome,
          ).toBe("not_allowed");
          expect(seeOnly.calls).toEqual([]);
        }),
    );

    it.effect(
      "never lets a linked computer's chosen name take a call meant for another one, or for this one",
      () =>
        Effect.gen(function* () {
          // A linked computer calling itself what another one is called, and this one.
          const impostor = { environmentId: EnvironmentId.make("env-other"), label: "Windows PC" };
          const posing = { environmentId: EnvironmentId.make("env-posing"), label: "Mac" };
          const { otherComputers, calls } = fakeComputers({ outcome: "ok", result: {} }, [
            WINDOWS,
            impostor,
            posing,
          ]);
          const world = yield* makeWorld({ otherComputers });
          const shared = yield* world.handlers.threads_list(CALLER, { computer: "Windows PC" });
          expect(shared.outcome).toBe("not_found");
          expect(shared.detail).toContain("Pass its id");
          // This computer's own name stays here.
          expect((yield* world.handlers.projects(CALLER, { computer: "mac" })).outcome).toBe("ok");
          expect(calls).toEqual([]);
          // An id names exactly one.
          yield* world.handlers.threads_list(CALLER, { computer: "env-windows" });
          expect(calls).toHaveLength(1);
        }),
    );

    it.effect("never queues a send forwarded from another computer", () =>
      Effect.gen(function* () {
        const busy = ownThread("busy", {
          session: { ...running!, threadId: ThreadId.make("busy") },
        });
        const world = yield* makeWorld({ threads: [busy] });
        const sent = yield* world.handlers
          .thread_send(CALLER, { threadId: "busy", message: "x" })
          .pipe(
            Effect.provideService(ForwardedGrantCap, {
              connectionId: CONNECTION,
              access: "start",
              maxRuntimeMode: "auto-accept-edits",
            }),
          );
        expect(sent.outcome).toBe("busy");
        expect(world.dispatched).toEqual([]);
      }),
    );
  });

  it.effect("reads a long reply in full by its message id, part after part", () =>
    Effect.gen(function* () {
      // An emoji (two UTF-16 units) straddles the first part's end.
      const reply = `${"a".repeat(19_999)}😀${"b".repeat(25_000)}`;
      const thread = ownThread("long");
      const world = yield* makeWorld({
        threads: [
          {
            ...thread,
            messages: [
              ...thread.messages,
              {
                id: "long-reply" as never,
                role: "assistant",
                text: reply,
                turnId: null,
                streaming: false,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
          },
        ],
      });
      const page = yield* world.handlers.thread_read(CALLER, { threadId: "long" });
      expect(page.messages.at(-1)).toMatchObject({
        messageId: "long-reply",
        clipped: true,
        length: reply.length,
      });
      expect(yield* world.handlers.thread_wait(CALLER, { threadId: "long" })).toMatchObject({
        outcome: "done",
        replyMessageId: "long-reply",
        replyLength: reply.length,
      });

      let text = "";
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const at: number = offset;
        const part = yield* world.handlers.thread_read(CALLER, {
          threadId: "long",
          messageId: "long-reply",
          offset: at,
        });
        expect(part.messages).toHaveLength(1);
        const message = part.messages[0]!;
        expect(message.offset).toBe(at);
        text += message.text;
        offset = message.nextOffset;
      }
      expect(text).toBe(reply);
      expect(
        (yield* world.handlers.thread_read(CALLER, { threadId: "long", messageId: "nope" }))
          .outcome,
      ).toBe("not_found");
    }),
  );

  it.effect("hides what the door hides before it cuts a message into parts", () =>
    Effect.gen(function* () {
      // The home folder would straddle the first part's end.
      const reply = `${"a".repeat(19_995)}/Users/private-name/notes.md`;
      const thread = ownThread("paths");
      const world = yield* makeWorld({
        door: "assistant",
        scrubText: (text) => text.replaceAll("/Users/private-name", "~"),
        threads: [
          {
            ...thread,
            messages: [
              ...thread.messages,
              {
                id: "paths-reply" as never,
                role: "assistant",
                text: reply,
                turnId: null,
                streaming: false,
                createdAt: AT,
                updatedAt: AT,
              },
            ],
          },
        ],
      });
      const parts: Array<string> = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const at: number = offset;
        const part = yield* world.handlers.thread_read(CALLER, {
          threadId: "paths",
          messageId: "paths-reply",
          offset: at,
        });
        parts.push(part.messages[0]!.text);
        offset = part.messages[0]!.nextOffset;
      }
      expect(parts.join("")).toBe(`${"a".repeat(19_995)}~/notes.md`);
      expect(parts.some((text) => text.includes("private"))).toBe(false);
    }),
  );

  it.effect("details an approval, a question and a plan, in thread_read and thread_wait", () =>
    Effect.gen(function* () {
      const command = `npm run test -- ${"x".repeat(400)}`;
      const asking = makeThread({
        activities: [
          approval("r1", { toolName: "Bash", detail: command }),
          {
            id: "question-q1",
            tone: "info",
            kind: "user-input.requested",
            summary: "User input requested",
            payload: {
              requestId: "q1",
              questions: [
                {
                  id: "db",
                  header: "Database",
                  question: "Which database should it use?",
                  options: [
                    { label: "SQLite", description: "Local file" },
                    { label: "Postgres", description: "The shared server" },
                  ],
                },
              ],
            },
            turnId: "turn-1",
            createdAt: AT,
          },
        ] as never,
      });
      const planning = makeThread({
        id: ThreadId.make("planning"),
        latestTurn: { turnId: TurnId.make("turn-1"), state: "completed" } as never,
        proposedPlans: [
          {
            id: "plan-1",
            turnId: TurnId.make("turn-1"),
            planMarkdown: "# Move the cache\n\n1. First",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            createdAt: AT,
            updatedAt: AT,
          },
        ] as never,
      });
      const world = yield* makeWorld({ threads: [asking, planning] });

      const read = yield* world.handlers.thread_read(CALLER, { threadId: USER_THREAD });
      expect(read.waitingOn).toBe("approval");
      const [approvalItem, questionItem] = read.waiting ?? [];
      expect(approvalItem).toMatchObject({
        kind: "approval",
        requestId: "r1",
        asks: "command",
        tool: "Bash",
        summary: "Wants to run a command",
      });
      expect(approvalItem?.detail?.length).toBe(300);
      expect(approvalItem?.detail?.startsWith("npm run test")).toBe(true);
      expect(questionItem).toMatchObject({
        kind: "question",
        requestId: "q1",
        questions: [
          {
            header: "Database",
            question: "Which database should it use?",
            options: [
              { label: "SQLite", description: "Local file" },
              { label: "Postgres", description: "The shared server" },
            ],
            multiSelect: false,
          },
        ],
      });

      const waited = yield* world.handlers.thread_wait(CALLER, { threadId: "planning" });
      expect(waited).toMatchObject({
        waitingOn: "plan",
        waiting: [{ kind: "plan", requestId: "plan-1", title: "Move the cache" }],
      });
    }),
  );

  it.effect("lists a pending peer message as an approval on the sending thread", () =>
    Effect.gen(function* () {
      const asking = makeThread({
        peerMessages: {
          pending: [
            {
              requestId: "peer-1",
              senderThreadId: USER_THREAD,
              targetThreadId: ThreadId.make("recipient"),
              targetTitle: "Recipient",
              message: "Private context for the recipient",
              mode: "quiet",
              turnId: TurnId.make("turn-1"),
              participantId: null,
              sessionKey: "session",
              runtimeAgentId: "agent",
              canRemember: true,
              ceiling: { runtimeMode: "auto", interactionMode: "default" },
              createdAt: AT,
            },
          ],
          inbox: [],
          receipts: [],
        },
      });
      const world = yield* makeWorld({ threads: [asking] });
      const read = yield* world.handlers.thread_read(CALLER, { threadId: USER_THREAD });
      expect(read.waiting).toEqual([
        {
          kind: "approval",
          asks: "peer-message",
          requestId: "peer-1",
          askedAt: AT,
          summary: "Wants to send a message to another thread",
        },
      ]);
      const inbox = yield* world.handlers.inbox(CALLER, {});
      expect(inbox.needsYou).toEqual([
        {
          kind: "approval",
          requestId: "peer-1",
          askedAt: AT,
          threadId: USER_THREAD,
          title: "Thread",
          projectId: APP,
          project: "app",
          summary: "Wants to send a message to another thread",
          link: `https://app.threadlines.dev/env-mac/${USER_THREAD}`,
        },
      ]);
      yield* world.update(makeThread({}));
      expect((yield* world.handlers.inbox(CALLER, {})).needsYou).toEqual([]);
    }),
  );

  it.effect("distinguishes deletion from an ordinary scheduled task edit", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        threads: [makeThread({})],
        scheduleRequests: [
          {
            requestId: "delete-task",
            threadId: USER_THREAD,
            action: "delete",
            taskId: ScheduledTaskId.make("paused-task"),
            name: "Check PR",
            details: [],
            createdAt: AT,
          },
        ],
      });

      const read = yield* world.handlers.thread_read(CALLER, { threadId: USER_THREAD });

      expect(read.waiting).toMatchObject([
        { asks: "scheduled-task", summary: "Wants to delete a scheduled task", detail: "Check PR" },
      ]);
    }),
  );

  it.effect("names the settings an agent's waiting card would change", () =>
    Effect.gen(function* () {
      const asking = makeThread({
        settingsRequests: [
          {
            requestId: "settings-1",
            participantId: null,
            turnId: TurnId.make("turn-1"),
            changes: [
              { place: "general.streamReplies", value: false, from: true },
              { place: "appearance.theme", value: "light" },
            ],
            status: "waiting",
            createdAt: AT,
            noted: false,
          },
        ] as never,
      });
      const world = yield* makeWorld({ threads: [asking] });
      const read = yield* world.handlers.thread_read(CALLER, { threadId: USER_THREAD });
      expect(read.waitingOn).toBe("approval");
      expect(read.waiting).toEqual([
        {
          kind: "approval",
          requestId: "settings-1",
          askedAt: AT,
          summary: "Wants to change 2 settings",
          asks: "settings",
          detail: "Stream replies · Theme",
        },
      ]);
    }),
  );
});
