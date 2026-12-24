import { describe, expect, it } from "@effect/vitest";
import {
  ACP_REGISTRY_DRIVER_KIND,
  ChildRequestBatchId,
  ChildRequestId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  MessageId,
  type OrchestrationChildRequest,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { ProjectionThreadRepository } from "../../persistence/Services/ProjectionThreads.ts";
import {
  ProjectionTurnRepository,
  type ProjectionTurnRepositoryShape,
} from "../../persistence/Services/ProjectionTurns.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import type { ChildThreadReactorShape } from "../Services/ChildThreadReactor.ts";
import { ChildBootstrapError, ThreadBootstrap } from "../Services/ThreadBootstrap.ts";
import { makeChildThreadReactor } from "./ChildThreadReactor.ts";

const now = "2026-10-04T10:00:00.000Z";
const PARENT = ThreadId.make("parent");
const CHILD = ThreadId.make("child");
const REQUEST = ChildRequestId.make("request-1");
const CHILD_MESSAGE = MessageId.make("child-message-1");
const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-5-5" };

const provider = (patch: Partial<ServerProvider> = {}): ServerProvider =>
  ({
    instanceId: model.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "max", label: "Claude Max Subscription" },
    models: [],
    ...patch,
  }) as unknown as ServerProvider;

/** A provider whose first check after a restart hasn't finished. */
const uncheckedProvider = provider({
  installed: false,
  status: "warning",
  statusReason: "provider_probe_pending",
  auth: { status: "unknown" },
});

/** A provider being checked while an earlier sign-in still shows. */
const rememberedProvider = provider({ statusReason: "provider_probe_pending" });

function thread(id: ThreadId, overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id,
    projectId: ProjectId.make("project-1"),
    title: id === PARENT ? "Ship the release" : "Write the changelog",
    modelSelection: model,
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    agentRequests: EMPTY_AGENT_REQUEST_STATE,
    parentThreadId: id === CHILD ? PARENT : null,
    parentTurnId: null,
    attachedToParent: id === CHILD,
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
    checkpoints: [],
    diffStatBaselineTurnCount: 0,
    session: null,
    ...overrides,
  };
}

const request = (
  overrides: Partial<OrchestrationChildRequest> = {},
): OrchestrationChildRequest => ({
  requestId: REQUEST,
  batchId: ChildRequestBatchId.make("batch-1"),
  kind: "start",
  from: { participantId: null },
  callerTurnId: TurnId.make("parent-turn"),
  deliveryEpoch: 0,
  status: "running",
  childThreadId: CHILD,
  childMessageId: CHILD_MESSAGE,
  launch: {
    title: "Write the changelog",
    prompt: "Write it.",
    modelSelection: model,
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    reportBack: true,
    runSetup: false,
    workspace: { kind: "project_folder" },
  },
  createdAt: now,
  ...overrides,
});

const parentWith = (open: ReadonlyArray<OrchestrationChildRequest>) =>
  thread(PARENT, { childRequests: { ...EMPTY_CHILD_REQUEST_STATE, open } });

interface Harness {
  readonly threads: Map<ThreadId, OrchestrationThread>;
  readonly detailReads: ThreadId[];
  readonly dispatched: OrchestrationCommand[];
  readonly startChildCalls: ChildRequestId[];
  readonly startChildRuntimeModes: string[];
  readonly events: PubSub.PubSub<OrchestrationEvent>;
  readonly providerChecks: ProviderInstanceId[];
  readonly setProviders: (next: ReadonlyArray<ServerProvider>) => void;
  readonly publishProviders: (published: ReadonlyArray<ServerProvider>) => Effect.Effect<void>;
  readonly cutTurnDealtWith: ChildThreadReactorShape["cutTurnDealtWith"];
}

/** The reactor over fakes: threads in a map, dispatches recorded, setup scripted. */
function withReactor<A, E>(
  threads: ReadonlyArray<OrchestrationThread>,
  options: {
    readonly setupFails?: boolean;
    readonly completedTurnFor?: MessageId;
    /** The child's turn rows, in the repository's order; overrides `completedTurnFor`. */
    readonly turns?: ReadonlyArray<{
      readonly turnId: TurnId;
      readonly pendingMessageId: MessageId | null;
      readonly state: string;
      readonly requestedAt: string;
    }>;
    /** "Threads can share a checkout" (default off, as the setting is). */
    readonly shareWorktrees?: boolean;
    /** The providers at startup (default: the launch's own, signed in to a plan). */
    readonly providers?: ReadonlyArray<ServerProvider>;
    /** What a check asked for finds, after 30 seconds (default: it never ends). */
    readonly checkedProviders?: ReadonlyArray<ServerProvider>;
    /** What an in-flight startup probe publishes after 30 seconds (defaults to `checkedProviders`). */
    readonly startupCheckedProviders?: ReadonlyArray<ServerProvider>;
    /** Threads whose cut turn may still continue (ProviderCommandReactor). */
    readonly cutByRestart?: ReadonlyArray<ThreadId>;
    /** Optional override for `getThreadDetailById` to simulate a transient read error. */
    readonly failReadThreadId?: ThreadId;
  },
  body: (harness: Harness) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    const initialProviders = options.providers ?? [provider()];
    let currentProviders: ReadonlyArray<ServerProvider> = initialProviders;
    const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
    const publishAfter = (next: ReadonlyArray<ServerProvider> | undefined) =>
      next === undefined
        ? Effect.never
        : Effect.sleep("30 seconds").pipe(
            Effect.andThen(
              Effect.gen(function* () {
                currentProviders = next;
                yield* PubSub.publish(providerChanges, currentProviders);
                return currentProviders;
              }),
            ),
          );
    const harness: Omit<Harness, "cutTurnDealtWith"> = {
      threads: new Map(threads.map((entry) => [entry.id, entry])),
      detailReads: [],
      dispatched: [],
      startChildCalls: [],
      startChildRuntimeModes: [],
      events: yield* PubSub.unbounded<OrchestrationEvent>(),
      providerChecks: [],
      setProviders: (next) => {
        currentProviders = next;
      },
      publishProviders: (published) =>
        PubSub.publish(providerChanges, published).pipe(Effect.asVoid),
    };
    const layers = Layer.mergeAll(
      Layer.succeed(OrchestrationEngineService, {
        dispatch: (command: OrchestrationCommand) =>
          Effect.sync(() => {
            harness.dispatched.push(command);
            return { sequence: harness.dispatched.length };
          }),
        subscribeDomainEvents: Effect.map(PubSub.subscribe(harness.events), (subscription) =>
          Stream.fromSubscription(subscription),
        ),
      } as unknown as OrchestrationEngineShape),
      Layer.succeed(ProjectionSnapshotQuery, {
        getThreadDetailById: (id: ThreadId) =>
          options.failReadThreadId === id
            ? Effect.fail(
                new PersistenceSqlError({
                  operation: "getThreadDetailById",
                  detail: "transient read failure",
                }),
              )
            : Effect.sync(() => {
                harness.detailReads.push(id);
                return Option.fromNullishOr(harness.threads.get(id));
              }),
        listThreadShells: () =>
          Effect.succeed(
            [...harness.threads.values()].map((entry) => ({
              id: entry.id,
              parentThreadId: entry.parentThreadId,
              attachedToParent: entry.attachedToParent,
              queuedFollowUps: entry.queuedFollowUps ?? [],
              session: entry.session,
              awaitedChildThreadCount: entry.childRequests.open.filter(
                (open) => open.status !== "awaiting_user",
              ).length,
              pendingChildApproval: entry.childRequests.open.some(
                (open) => open.status === "awaiting_user",
              ),
            })),
          ),
      } as unknown as ProjectionSnapshotQueryShape),
      Layer.succeed(ThreadBootstrap, {
        runTurnStart: () => Effect.die("not used"),
        runGoalStart: () => Effect.die("not used"),
        startChild: (input) =>
          Effect.suspend(() => {
            harness.startChildCalls.push(input.requestId);
            harness.startChildRuntimeModes.push(input.launch.runtimeMode);
            return options.setupFails === true
              ? Effect.fail(
                  new ChildBootstrapError({
                    stage: "worktree",
                    detail: "Couldn't set up its worktree: disk full",
                  }),
                )
              : Effect.succeed({ sequence: 1 });
          }),
      }),
      Layer.mock(ProjectionThreadRepository)({
        listChildIdsWithOwedReports: () =>
          Effect.succeed(
            [...harness.threads.values()]
              .filter((entry) => entry.attachedToParent && entry.childRequests.owedReports?.length)
              .map((entry) => entry.id),
          ),
      }),
      Layer.succeed(ProjectionTurnRepository, {
        listByThreadId: () =>
          Effect.succeed(
            options.turns !== undefined
              ? options.turns.map((turn) => ({ threadId: CHILD, ...turn }))
              : options.completedTurnFor === undefined
                ? []
                : [
                    {
                      threadId: CHILD,
                      turnId: TurnId.make("child-turn-1"),
                      pendingMessageId: options.completedTurnFor,
                      state: "completed",
                      requestedAt: now,
                    },
                  ],
          ),
      } as unknown as ProjectionTurnRepositoryShape),
      Layer.mock(ProviderRegistry)({
        getProviders: Effect.sync(() => currentProviders),
        streamChanges: Stream.fromPubSub(providerChanges),
        refreshInstance: (instanceId) =>
          Effect.suspend(() => {
            harness.providerChecks.push(instanceId);
            return publishAfter(options.checkedProviders);
          }),
      }),
      ServerSettingsService.layerTest(
        options.shareWorktrees === true ? { agentThreadsShareWorktrees: true } : {},
      ),
    );
    // This process starts after everything the fixtures wrote.
    yield* TestClock.setTime(Date.parse(now) + 60_000);
    return yield* Effect.gen(function* () {
      const startupNext = options.startupCheckedProviders ?? options.checkedProviders;
      if (
        startupNext !== undefined &&
        initialProviders.some((entry) => entry.statusReason === "provider_probe_pending")
      ) {
        yield* Effect.forkScoped(publishAfter(startupNext));
      }
      const reactor = yield* makeChildThreadReactor;
      yield* reactor.start(
        options.cutByRestart ? { cutByRestart: new Set(options.cutByRestart) } : undefined,
      );
      return yield* body({ ...harness, cutTurnDealtWith: reactor.cutTurnDealtWith });
    }).pipe(Effect.provide(layers), Effect.scoped);
  });
}

const settles = (harness: Harness) =>
  harness.dispatched.filter(
    (command): command is Extract<OrchestrationCommand, { type: "thread.child-request.settle" }> =>
      command.type === "thread.child-request.settle",
  );

/** Let forked work run. */
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, {
  discard: true,
});

describe("ChildThreadReactor", () => {
  it.effect(
    "after a restart, reports an answer that was cut off and takes back its queued message",
    () =>
      withReactor(
        [
          parentWith([request({ status: "queued" })]),
          thread(CHILD, {
            queuedFollowUps: [
              {
                messageId: CHILD_MESSAGE,
                text: "Write it.",
                attachments: [],
                fromThread: { threadId: PARENT, requestId: REQUEST, kind: "request" },
                runtimeMode: "auto-accept-edits",
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                createdAt: now,
              },
            ],
          }),
        ],
        {},
        (harness) =>
          Effect.sync(() => {
            expect(settles(harness)).toMatchObject([{ requestId: REQUEST, outcome: "failed" }]);
            expect(settles(harness)[0]?.reply?.text).toContain(
              "interrupted by a Threadlines restart",
            );
            expect(harness.dispatched.map((command) => command.type)).toContain(
              "thread.follow-up.unqueue",
            );
          }),
      ),
  );

  // The child's turn on REQUEST was cut off, with a second request in line.
  const LATER = ChildRequestId.make("request-later");
  const LATER_MESSAGE = MessageId.make("later-message");
  const cutFamily = () => [
    parentWith([
      request({ status: "running" }),
      request({ requestId: LATER, status: "queued", childMessageId: LATER_MESSAGE }),
    ]),
    thread(CHILD, {
      queuedFollowUps: [
        {
          messageId: LATER_MESSAGE,
          text: "Then the readme.",
          attachments: [],
          fromThread: { threadId: PARENT, requestId: LATER, kind: "request" },
          runtimeMode: "auto-accept-edits",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: now,
        },
      ],
    }),
  ];

  it.effect("leaves what a cut turn owes its parent open while the turn continues", () =>
    withReactor(cutFamily(), { cutByRestart: [CHILD] }, (harness) =>
      Effect.gen(function* () {
        expect(harness.dispatched).toEqual([]);
        // The continue took the running request over; the other stays in line.
        const continuedWith = MessageId.make("continue");
        const parent = harness.threads.get(PARENT)!;
        harness.threads.set(PARENT, {
          ...parent,
          childRequests: {
            ...parent.childRequests,
            open: parent.childRequests.open.map((open) =>
              open.requestId === REQUEST ? { ...open, childMessageId: continuedWith } : open,
            ),
          },
        });
        yield* harness.cutTurnDealtWith({ threadId: CHILD, continuedWith });
        expect(harness.dispatched).toEqual([]);
      }),
    ),
  );

  it.effect(
    "tells the parent when a cut turn is not continued, but only about older requests",
    () =>
      withReactor(cutFamily(), { cutByRestart: [CHILD] }, (harness) =>
        Effect.gen(function* () {
          // Asked while startup was still deciding: not the restart's to end.
          const parent = harness.threads.get(PARENT)!;
          const since = request({
            requestId: ChildRequestId.make("request-since"),
            childMessageId: MessageId.make("since-message"),
          });
          harness.threads.set(PARENT, {
            ...parent,
            childRequests: {
              ...parent.childRequests,
              open: [...parent.childRequests.open, since],
            },
          });
          yield* harness.cutTurnDealtWith({ threadId: CHILD, continuedWith: null });
          expect(settles(harness)).toMatchObject([
            { requestId: REQUEST, outcome: "failed" },
            { requestId: LATER, outcome: "failed" },
          ]);
          expect(
            harness.dispatched.filter((command) => command.type === "thread.follow-up.unqueue"),
          ).toMatchObject([{ messageId: LATER_MESSAGE }]);
        }),
      ),
  );

  it.effect("after a restart, delivers an answer whose turn finished before the crash", () =>
    withReactor(
      [
        parentWith([request({ status: "running" })]),
        thread(CHILD, {
          messages: [
            {
              id: MessageId.make("answer"),
              role: "assistant",
              text: "Changelog written.",
              turnId: TurnId.make("child-turn-1"),
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
        }),
      ],
      { completedTurnFor: CHILD_MESSAGE },
      (harness) =>
        Effect.sync(() => {
          expect(settles(harness)).toMatchObject([{ outcome: "answered" }]);
          expect(settles(harness)[0]?.reply?.text).toBe("Changelog written.");
        }),
    ),
  );

  it.effect("does not load child histories at startup when no reports are owed", () =>
    withReactor([parentWith([]), thread(CHILD)], {}, (harness) =>
      Effect.sync(() => {
        expect(harness.detailReads).toEqual([]);
      }),
    ),
  );

  it.effect("after a restart, settles each report a child still owed, once", () =>
    withReactor(
      [
        parentWith([]),
        thread(CHILD, {
          childRequests: {
            ...EMPTY_CHILD_REQUEST_STATE,
            owedReports: [
              // Its turn completed before the crash: delivered.
              {
                turnId: TurnId.make("child-turn-1"),
                deliveryEpoch: 0,
                attachmentEpoch: 0,
                createdAt: now,
              },
              // A check-back the restart cut off.
              {
                turnId: TurnId.make("child-turn-2"),
                deliveryEpoch: 0,
                attachmentEpoch: 0,
                createdAt: now,
              },
              // This process started the turn. Recovery must leave it alone.
              {
                turnId: TurnId.make("child-turn-3"),
                deliveryEpoch: 0,
                attachmentEpoch: 0,
                createdAt: "2026-10-04T10:01:00.000Z",
              },
            ],
          },
          messages: [
            {
              id: MessageId.make("answer"),
              role: "assistant",
              text: "Release notes checked again: nothing new.",
              turnId: TurnId.make("child-turn-1"),
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
        }),
      ],
      { completedTurnFor: CHILD_MESSAGE },
      (harness) =>
        Effect.sync(() => {
          const reports = harness.dispatched.filter(
            (command) => command.type === "thread.child-report.settle",
          );
          expect(reports).toMatchObject([
            {
              threadId: CHILD,
              owed: { turnId: TurnId.make("child-turn-1") },
              turnId: TurnId.make("child-turn-1"),
              text: "Release notes checked again: nothing new.",
            },
            {
              threadId: CHILD,
              owed: { turnId: TurnId.make("child-turn-2") },
              text: "'Write the changelog' was interrupted by a Threadlines restart. Send it a message with thread_send to continue.",
            },
          ]);
        }),
    ),
  );

  it.effect(
    "after a restart, settles nothing against a message's earlier run for a resend no turn claimed (finding 6)",
    () =>
      withReactor(
        [
          parentWith([]),
          thread(CHILD, {
            childRequests: {
              ...EMPTY_CHILD_REQUEST_STATE,
              // The resend's start, cut before any turn took it.
              owedReports: [
                {
                  messageId: CHILD_MESSAGE,
                  deliveryEpoch: 0,
                  attachmentEpoch: 0,
                  createdAt: "2026-10-04T10:00:30.000Z",
                },
              ],
            },
          }),
        ],
        // The message's first run finished and was reported long ago.
        { completedTurnFor: CHILD_MESSAGE },
        (harness) =>
          Effect.sync(() => {
            const settles = harness.dispatched.filter(
              (command) => command.type === "thread.child-report.settle",
            );
            expect(settles).toHaveLength(1);
            expect(settles[0]).toMatchObject({ owed: { messageId: CHILD_MESSAGE }, turnId: null });
            expect(settles[0]).not.toHaveProperty("text");
          }),
      ),
  );

  it.effect(
    "after a restart, sends nothing for a turn a Stop named before the process stopped (round 3, finding 4)",
    () =>
      withReactor(
        [
          parentWith([]),
          thread(CHILD, {
            session: {
              threadId: CHILD,
              status: "interrupted",
              providerName: "claudeAgent",
              runtimeMode: "auto-accept-edits",
              activeTurnId: null,
              lastError: null,
              stopRequestedTurnId: TurnId.make("stopped-turn"),
              updatedAt: now,
            },
            childRequests: {
              ...EMPTY_CHILD_REQUEST_STATE,
              owedReports: [
                {
                  turnId: TurnId.make("stopped-turn"),
                  deliveryEpoch: 0,
                  attachmentEpoch: 0,
                  createdAt: now,
                },
              ],
            },
          }),
        ],
        {},
        (harness) =>
          Effect.sync(() => {
            const settles = harness.dispatched.filter(
              (command) => command.type === "thread.child-report.settle",
            );
            expect(settles).toHaveLength(1);
            expect(settles[0]).not.toHaveProperty("text");
          }),
      ),
  );

  it.effect("resumes a setup the previous process left unfinished", () =>
    withReactor([parentWith([request({ status: "starting" })])], {}, (harness) =>
      Effect.gen(function* () {
        yield* settle;
        expect(harness.startChildCalls).toEqual([REQUEST]);
      }),
    ),
  );

  it.effect("tells the agent that asked when a child could not be set up", () =>
    withReactor(
      [parentWith([request({ status: "awaiting_user" })])],
      { setupFails: true },
      (harness) =>
        Effect.gen(function* () {
          harness.threads.set(PARENT, parentWith([request({ status: "starting" })]));
          yield* PubSub.publish(harness.events, {
            type: "thread.child-request-updated",
            payload: { threadId: PARENT, requestId: REQUEST, status: "starting", updatedAt: now },
          } as unknown as OrchestrationEvent);
          yield* settle;
          expect(settles(harness)).toMatchObject([{ outcome: "failed" }]);
          expect(settles(harness)[0]?.reply?.text).toContain("disk full");
        }),
    ),
  );

  it.effect("lets a quiet child's answer so far stand only after the grace period", () =>
    withReactor(
      [
        parentWith([]),
        thread(CHILD, {
          latestTurn: {
            turnId: TurnId.make("child-turn-1"),
            state: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            assistantMessageId: null,
          },
          session: {
            threadId: CHILD,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "auto-accept-edits",
            activeTurnId: null,
            awaitedBackgroundTaskCount: 0,
            lastError: null,
            updatedAt: now,
          },
          messages: [
            {
              id: MessageId.make("candidate"),
              role: "assistant",
              text: "Done; both helpers reported back.",
              turnId: TurnId.make("child-turn-1"),
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
        }),
      ],
      {},
      (harness) =>
        Effect.gen(function* () {
          // The answer started waiting on background work after startup.
          harness.threads.set(
            PARENT,
            parentWith([
              request({
                status: "awaiting_background",
                candidateTurnId: TurnId.make("child-turn-1"),
              }),
            ]),
          );
          yield* PubSub.publish(harness.events, {
            type: "thread.session-set",
            payload: { threadId: CHILD },
          } as unknown as OrchestrationEvent);
          yield* settle;
          expect(settles(harness)).toEqual([]);
          yield* TestClock.adjust(Duration.seconds(16));
          yield* settle;
          expect(settles(harness)).toMatchObject([{ outcome: "answered" }]);
          expect(settles(harness)[0]?.reply?.text).toBe("Done; both helpers reported back.");
        }),
    ),
  );

  it.effect(
    "keeps an answer waiting on background work when its runtime errors and then exits without a Stop (finding 9)",
    () => {
      const childWith = (status: "error" | "stopped") =>
        thread(CHILD, {
          latestTurn: {
            turnId: TurnId.make("child-turn-1"),
            state: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            assistantMessageId: null,
          },
          session: {
            threadId: CHILD,
            status,
            providerName: "claudeAgent",
            runtimeMode: "auto-accept-edits",
            activeTurnId: null,
            awaitedBackgroundTaskCount: 0,
            lastError: status === "error" ? "runtime crashed" : null,
            updatedAt: now,
          },
          messages: [
            {
              id: MessageId.make("candidate"),
              role: "assistant",
              text: "Done; tests still running.",
              turnId: TurnId.make("child-turn-1"),
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
        });
      return withReactor([parentWith([]), childWith("error")], {}, (harness) =>
        Effect.gen(function* () {
          harness.threads.set(
            PARENT,
            parentWith([
              request({
                status: "awaiting_background",
                candidateTurnId: TurnId.make("child-turn-1"),
              }),
            ]),
          );
          yield* PubSub.publish(harness.events, {
            type: "thread.session-set",
            payload: { threadId: CHILD },
          } as unknown as OrchestrationEvent);
          yield* settle;
          // The runtime exits before the error's grace is up.
          harness.threads.set(CHILD, childWith("stopped"));
          yield* TestClock.adjust(Duration.seconds(6));
          yield* settle;
          expect(settles(harness).filter((entry) => entry.outcome === "failed")).toEqual([]);
          yield* TestClock.adjust(Duration.seconds(10));
          yield* settle;
          expect(settles(harness)).toMatchObject([{ outcome: "answered" }]);
        }),
      );
    },
  );

  it.effect(
    "says the user stopped a retry when Stop named the retry's turn, whatever order the turns are listed in (finding 6)",
    () => {
      const stoppedChild = thread(CHILD, {
        session: {
          threadId: CHILD,
          status: "stopped",
          providerName: "claudeAgent",
          runtimeMode: "auto-accept-edits",
          activeTurnId: null,
          lastError: null,
          stopRequestedTurnId: TurnId.make("retry-turn"),
          updatedAt: now,
        },
      });
      return withReactor(
        [parentWith([]), stoppedChild],
        {
          // The first run (stopped on a usage limit) is listed first.
          turns: [
            {
              turnId: TurnId.make("first-turn"),
              pendingMessageId: CHILD_MESSAGE,
              state: "error",
              requestedAt: "2026-10-04T09:00:00.000Z",
            },
            {
              turnId: TurnId.make("retry-turn"),
              pendingMessageId: CHILD_MESSAGE,
              state: "interrupted",
              requestedAt: "2026-10-04T09:30:00.000Z",
            },
          ],
        },
        (harness) =>
          Effect.gen(function* () {
            harness.threads.set(
              PARENT,
              parentWith([
                request({ status: "running", answeringTurnId: TurnId.make("retry-turn") }),
              ]),
            );
            yield* PubSub.publish(harness.events, {
              type: "thread.session-set",
              payload: { threadId: CHILD },
            } as unknown as OrchestrationEvent);
            yield* settle;
            yield* TestClock.adjust(Duration.seconds(6));
            yield* settle;
            expect(settles(harness)).toMatchObject([
              {
                outcome: "stopped",
                reply: { text: "The user stopped 'Write the changelog' before it finished." },
              },
            ]);
          }),
      );
    },
  );

  describe("a child errored on a usage limit", () => {
    const erroredTurn = TurnId.make("child-turn-1");
    const asked = {
      id: CHILD_MESSAGE,
      role: "user" as const,
      text: "Write it.",
      fromThread: { threadId: PARENT, requestId: REQUEST, kind: "request" as const },
      turnId: null,
      streaming: false,
      createdAt: now,
      updatedAt: now,
    };
    const errored = (overrides: Partial<OrchestrationThread> = {}) =>
      thread(CHILD, {
        messages: [asked],
        latestTurn: {
          turnId: erroredTurn,
          state: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          assistantMessageId: null,
        },
        session: {
          threadId: CHILD,
          status: "error",
          providerName: "codex",
          runtimeMode: "auto-accept-edits",
          activeTurnId: null,
          lastError: "You've hit your usage limit",
          updatedAt: now,
        },
        ...overrides,
      });
    const sessionChanged = (harness: Harness) =>
      PubSub.publish(harness.events, {
        type: "thread.session-set",
        payload: { threadId: CHILD },
      } as unknown as OrchestrationEvent);

    it.effect("waits for a late turn end that arms the wait, and then holds the request", () =>
      withReactor([parentWith([]), errored()], {}, (harness) =>
        Effect.gen(function* () {
          // The request opens after startup, so no restart pass settles it.
          harness.threads.set(PARENT, parentWith([request()]));
          yield* sessionChanged(harness);
          yield* settle;
          // Past today's 5 s: its turn hasn't ended, so nothing settles yet.
          yield* TestClock.adjust(Duration.seconds(6));
          yield* settle;
          expect(settles(harness)).toEqual([]);
          // The turn's end arrives with the reset: the wait is armed.
          harness.threads.set(
            CHILD,
            errored({
              latestTurn: {
                turnId: erroredTurn,
                state: "error",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                assistantMessageId: null,
              },
              session: {
                threadId: CHILD,
                status: "error",
                providerName: "codex",
                runtimeMode: "auto-accept-edits",
                activeTurnId: null,
                lastError: "You've hit your usage limit",
                continueAtReset: { resetsAt: now, at: now },
                updatedAt: now,
              },
            }),
          );
          yield* TestClock.adjust(Duration.seconds(15));
          yield* settle;
          expect(settles(harness)).toEqual([]);
        }),
      ),
    );

    it.effect("settles the request failed at the bound when the turn's end never comes", () =>
      withReactor([parentWith([]), errored()], {}, (harness) =>
        Effect.gen(function* () {
          // The request opens after startup, so no restart pass settles it.
          harness.threads.set(PARENT, parentWith([request()]));
          yield* sessionChanged(harness);
          yield* settle;
          yield* TestClock.adjust(Duration.seconds(19));
          yield* settle;
          expect(settles(harness)).toEqual([]);
          yield* TestClock.adjust(Duration.seconds(2));
          yield* settle;
          expect(settles(harness)).toMatchObject([{ outcome: "failed" }]);
        }),
      ),
    );

    it.effect("keeps a held request across a restart", () =>
      withReactor(
        [
          parentWith([request()]),
          errored({
            latestTurn: {
              turnId: erroredTurn,
              state: "error",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              assistantMessageId: null,
            },
            session: {
              threadId: CHILD,
              status: "error",
              providerName: "codex",
              runtimeMode: "auto-accept-edits",
              activeTurnId: null,
              lastError: "You've hit your usage limit",
              continueAtReset: { resetsAt: now, at: now },
              updatedAt: now,
            },
          }),
        ],
        {},
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(settles(harness)).toEqual([]);
          }),
      ),
    );
  });

  it.effect("starts a child with no more access than its parent has now", () =>
    withReactor(
      [
        thread(PARENT, {
          runtimeMode: "approval-required",
          childRequests: {
            ...EMPTY_CHILD_REQUEST_STATE,
            open: [
              request({
                status: "starting",
                launch: { ...request().launch!, runtimeMode: "full-access" },
              }),
            ],
          },
        }),
      ],
      {},
      (harness) =>
        Effect.gen(function* () {
          yield* settle;
          expect(harness.startChildRuntimeModes).toEqual(["approval-required"]);
        }),
    ),
  );

  it.effect(
    "checks a lent checkout again when the child is set up: the setting, then its thread",
    () => {
      const CODER = ThreadId.make("coder");
      const inCoderCheckout = request({
        status: "starting",
        launch: {
          ...request().launch!,
          title: "Review the retry",
          // The project folder: nothing on disk to look for here.
          checkout: { threadId: CODER, title: "Build the retry", worktreePath: null, branch: null },
        },
      });
      const coder = (overrides: Partial<OrchestrationThread> = {}) =>
        thread(CODER, {
          title: "Build the retry",
          parentThreadId: PARENT,
          attachedToParent: true,
          ...overrides,
        });
      const run = (
        threads: ReadonlyArray<OrchestrationThread>,
        shareWorktrees: boolean,
        check: (harness: Harness) => void,
      ) =>
        withReactor(threads, { shareWorktrees }, (harness) =>
          Effect.gen(function* () {
            yield* settle;
            check(harness);
          }),
        );
      return Effect.gen(function* () {
        // Asked while it was allowed, approved after it was turned off.
        yield* run([parentWith([inCoderCheckout]), coder()], false, (harness) => {
          expect(harness.startChildCalls).toEqual([]);
          expect(settles(harness)).toMatchObject([{ outcome: "failed" }]);
          expect(settles(harness)[0]?.reply?.text).toContain("turned off in Settings");
        });
        // Its thread took up work again while the user decided.
        const working = coder({
          session: { status: "running", activeTurnId: TurnId.make("coder-turn") } as never,
        });
        yield* run([parentWith([inCoderCheckout]), working], true, (harness) => {
          expect(harness.startChildCalls).toEqual([]);
          expect(settles(harness)[0]?.reply?.text).toContain(
            "'Build the retry' is working in that checkout now",
          );
        });
        yield* run([parentWith([inCoderCheckout]), coder()], true, (harness) => {
          expect(harness.startChildCalls).toEqual([REQUEST]);
          expect(settles(harness)).toEqual([]);
        });
      });
    },
  );

  describe("checks the agent again when the child is set up", () => {
    const starting = () => parentWith([request({ status: "starting" })]);
    const apiKey = provider({ auth: { status: "authenticated", type: "apiKey" } });

    const refused: ReadonlyArray<
      readonly [string, ReadonlyArray<ServerProvider>, OrchestrationThread, string]
    > = [
      ["is billed per use now", [apiKey], starting(), "it is billed per use"],
      [
        "was signed out",
        [provider({ status: "error", auth: { status: "unauthenticated" } })],
        starting(),
        "signed out",
      ],
      ["was turned off", [provider({ enabled: false })], starting(), "turned off"],
      ["was removed", [], starting(), 'No provider called "claudeAgent" is set up'],
      [
        "can't plan, and its parent plans now",
        [provider({ driver: ProviderDriverKind.make("cursor") })],
        { ...starting(), interactionMode: "plan" },
        "it cannot work in plan mode",
      ],
    ];
    for (const [what, providers, parent, reason] of refused) {
      it.effect(`starts nothing on an agent that ${what}`, () =>
        withReactor([parent], { providers }, (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.startChildCalls).toEqual([]);
            expect(settles(harness)).toMatchObject([{ requestId: REQUEST, outcome: "failed" }]);
            expect(settles(harness)[0]?.reply?.text).toContain(
              "Couldn't start 'Write the changelog': ",
            );
            expect(settles(harness)[0]?.reply?.text).toContain(reason);
          }),
        ),
      );
    }

    it.effect("leaves a child that already exists alone", () =>
      withReactor([starting(), thread(CHILD)], { providers: [apiKey] }, (harness) =>
        Effect.gen(function* () {
          yield* settle;
          expect(harness.startChildCalls).toEqual([REQUEST]);
          expect(settles(harness)).toEqual([]);
        }),
      ),
    );

    it.effect("leaves a child that already exists alone on an unchecked agent", () =>
      withReactor([starting(), thread(CHILD)], { providers: [uncheckedProvider] }, (harness) =>
        Effect.gen(function* () {
          yield* settle;
          expect(harness.startChildCalls).toEqual([REQUEST]);
          expect(harness.providerChecks).toEqual([]);
        }),
      ),
    );

    it.effect("starts nothing on a ready agent nobody can verify, without another check", () =>
      withReactor(
        [starting()],
        {
          providers: [
            provider({
              driver: ACP_REGISTRY_DRIVER_KIND,
              status: "ready",
              auth: { status: "unknown" },
            }),
          ],
        },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.startChildCalls).toEqual([]);
            expect(harness.providerChecks).toEqual([]);
            expect(settles(harness)[0]?.reply?.text).toContain("can't verify its sign-in");
          }),
      ),
    );

    it.effect("checks a broken agent once more, then gives the usual reason", () =>
      withReactor(
        [starting()],
        { providers: [provider({ status: "error", auth: { status: "unknown" } })] },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.providerChecks).toEqual([model.instanceId]);
            yield* TestClock.adjust("2 minutes");
            yield* settle;
            expect(harness.startChildCalls).toEqual([]);
            expect(settles(harness)[0]?.reply?.text).toContain(
              "turned off, not installed or signed out",
            );
          }),
      ),
    );

    it.effect("starts at once on an agent that is already checked", () =>
      withReactor([starting()], {}, (harness) =>
        Effect.gen(function* () {
          yield* settle;
          expect(harness.startChildCalls).toEqual([REQUEST]);
          expect(harness.providerChecks).toEqual([]);
        }),
      ),
    );

    it.effect("refuses a signed-out agent immediately even when a pending reason still shows", () =>
      withReactor(
        [starting()],
        {
          providers: [
            provider({
              status: "warning",
              statusReason: "provider_probe_pending",
              auth: { status: "unauthenticated" },
            }),
          ],
          checkedProviders: [provider()],
        },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.providerChecks).toEqual([]);
            expect(harness.startChildCalls).toEqual([]);
            expect(settles(harness)[0]?.reply?.text).toContain(
              "turned off, not installed or signed out",
            );
          }),
      ),
    );

    it.effect("waits for an in-flight startup check without requesting a duplicate probe", () =>
      withReactor(
        [starting()],
        { providers: [uncheckedProvider], checkedProviders: [provider()] },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.providerChecks).toEqual([]);
            expect(harness.startChildCalls).toEqual([]);

            yield* TestClock.adjust("30 seconds");
            yield* settle;
            expect(harness.providerChecks).toEqual([]);
            expect(harness.startChildCalls).toEqual([REQUEST]);
            expect(settles(harness)).toEqual([]);
          }),
      ),
    );

    // Only the reason marks this one: an earlier sign-in still shows.
    const timedOutProvider = provider({ statusReason: "provider_probe_timeout" });
    // Not every provider says that its check timed out.
    const unmarkedError = provider({ status: "error", auth: { status: "unknown" } });
    const unmarkedWarning = provider({ status: "warning", auth: { status: "unknown" } });
    for (const [what, unchecked] of [
      ["timed out when it was checked", timedOutProvider],
      ["failed without saying it timed out", unmarkedError],
      ["has a warning and an unknown sign-in", unmarkedWarning],
    ] as const) {
      it.effect(`checks an agent that ${what}, and then starts`, () =>
        withReactor(
          [starting()],
          { providers: [unchecked], checkedProviders: [provider()] },
          (harness) =>
            Effect.gen(function* () {
              yield* settle;
              expect(harness.providerChecks).toEqual([model.instanceId]);
              expect(harness.startChildCalls).toEqual([]);

              yield* TestClock.adjust("30 seconds");
              yield* settle;
              expect(harness.startChildCalls).toEqual([REQUEST]);
              expect(settles(harness)).toEqual([]);
            }),
        ),
      );
    }

    it.effect("shares one refresh across parallel children waiting on a timed-out agent", () => {
      const request2 = ChildRequestId.make("request-2");
      const child2 = ThreadId.make("child-2");
      const childMessage2 = MessageId.make("child-message-2");
      const batchParent = parentWith([
        request({ status: "starting" }),
        request({
          requestId: request2,
          childThreadId: child2,
          childMessageId: childMessage2,
          status: "starting",
        }),
      ]);
      return withReactor(
        [batchParent],
        { providers: [timedOutProvider], checkedProviders: [provider()] },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.providerChecks).toEqual([model.instanceId]);
            expect(harness.startChildCalls).toEqual([]);

            yield* TestClock.adjust("30 seconds");
            yield* settle;
            expect(harness.providerChecks).toEqual([model.instanceId]);
            expect(harness.startChildCalls).toEqual([REQUEST, request2]);
            expect(settles(harness)).toEqual([]);
          }),
      );
    });

    it.effect("starts parallel children together when an in-flight startup check finishes", () => {
      const request2 = ChildRequestId.make("request-2");
      const child2 = ThreadId.make("child-2");
      const childMessage2 = MessageId.make("child-message-2");
      const batchParent = parentWith([
        request({ status: "starting" }),
        request({
          requestId: request2,
          childThreadId: child2,
          childMessageId: childMessage2,
          status: "starting",
        }),
      ]);
      return withReactor(
        [batchParent],
        { providers: [uncheckedProvider], checkedProviders: [provider()] },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.providerChecks).toEqual([]);
            expect(harness.startChildCalls).toEqual([]);

            yield* TestClock.adjust("30 seconds");
            yield* settle;
            expect(harness.providerChecks).toEqual([]);
            expect(harness.startChildCalls).toEqual([REQUEST, request2]);
            expect(settles(harness)).toEqual([]);
          }),
      );
    });

    it.effect("starts nothing when the check finds billing per use", () =>
      withReactor(
        [starting()],
        { providers: [rememberedProvider], checkedProviders: [apiKey] },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            yield* TestClock.adjust("30 seconds");
            yield* settle;
            expect(harness.startChildCalls).toEqual([]);
            expect(settles(harness)[0]?.reply?.text).toContain("it is billed per use");
          }),
      ),
    );

    // Both still show an earlier sign-in, which must not start the child.
    for (const [what, unfinished] of [
      ["is still running", rememberedProvider],
      ["timed out again", timedOutProvider],
    ] as const) {
      it.effect(`gives up on a check that ${what}, whatever sign-in still shows`, () =>
        withReactor([starting()], { providers: [unfinished] }, (harness) =>
          Effect.gen(function* () {
            yield* settle;
            yield* TestClock.adjust("2 minutes");
            yield* settle;
            expect(harness.startChildCalls).toEqual([]);
            expect(settles(harness)).toMatchObject([{ requestId: REQUEST, outcome: "failed" }]);
            expect(settles(harness)[0]?.reply?.text).toContain("could not be checked");
          }),
        ),
      );
    }

    it.effect("starts nothing when the request was stopped during the check", () =>
      withReactor(
        [starting()],
        { providers: [uncheckedProvider], checkedProviders: [provider()] },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            harness.threads.set(PARENT, parentWith([]));
            yield* TestClock.adjust("30 seconds");
            yield* settle;
            expect(harness.startChildCalls).toEqual([]);
            expect(settles(harness)).toEqual([]);
          }),
      ),
    );

    it.effect("re-reads current providers after a stale stream notification", () =>
      withReactor([starting()], { providers: [uncheckedProvider] }, (harness) =>
        Effect.gen(function* () {
          yield* settle;
          // Registry now holds an API key, while an older plan snapshot publishes late.
          harness.setProviders([apiKey]);
          yield* harness.publishProviders([provider()]);
          yield* settle;
          expect(harness.startChildCalls).toEqual([]);
          expect(settles(harness)[0]?.reply?.text).toContain("it is billed per use");
        }),
      ),
    );

    it.effect("retries once when an in-flight startup check finishes with a timeout", () =>
      withReactor(
        [starting()],
        {
          providers: [uncheckedProvider],
          startupCheckedProviders: [timedOutProvider],
          checkedProviders: [provider()],
        },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.providerChecks).toEqual([]);
            yield* TestClock.adjust("30 seconds");
            yield* settle;
            expect(harness.providerChecks).toEqual([model.instanceId]);
            expect(harness.startChildCalls).toEqual([]);
            yield* TestClock.adjust("30 seconds");
            yield* settle;
            expect(harness.startChildCalls).toEqual([REQUEST]);
            expect(settles(harness)).toEqual([]);
          }),
      ),
    );

    it.effect("does not fail a request when reading the child thread errors transiently", () =>
      withReactor(
        [starting(), thread(CHILD)],
        { providers: [apiKey], failReadThreadId: CHILD },
        (harness) =>
          Effect.gen(function* () {
            yield* settle;
            expect(harness.startChildCalls).toEqual([]);
            expect(settles(harness)).toEqual([]);
          }),
      ),
    );
  });

  it.effect("after a restart, sends a report that was queued but never sent", () =>
    withReactor(
      [
        thread(PARENT, {
          session: {
            threadId: PARENT,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "auto-accept-edits",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          queuedFollowUps: [
            {
              messageId: MessageId.make("child-report:request-1"),
              text: "Changelog written.",
              attachments: [],
              fromThread: { threadId: CHILD, requestId: REQUEST, kind: "report" },
              runtimeMode: "auto-accept-edits",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: now,
            },
          ],
        }),
      ],
      {},
      (harness) =>
        Effect.sync(() => {
          expect(
            harness.dispatched
              .filter((command) => command.type === "thread.follow-up.send-queued")
              .map((command) => (command as { messageId: string }).messageId),
          ).toEqual(["child-report:request-1"]);
        }),
    ),
  );
});
