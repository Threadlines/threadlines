import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AssistantAlertTargetId,
  CommandId,
  EventId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationThread,
  ProjectId,
  ThreadId,
  TurnId,
  type ScheduledTasksSnapshot,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OutsideAgentConnectionRepository } from "../outsideAgents/OutsideAgentConnectionRepository.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { FINISHED_HOLD_MS } from "../pushAlerts/pushAlertRules.ts";
import { AssistantEventRepositoryLive } from "./AssistantEventRepository.ts";
import { ScheduledTasks } from "../scheduled/ScheduledTasks.ts";
import {
  type AssistantEventName,
  assistantEventActionsForEvent,
  AssistantEvents,
  decodeEventCursor,
  encodeEventCursor,
} from "./AssistantEvents.ts";
import {
  AssistantAlertRepository,
  AssistantAlertRepositoryLive,
} from "./AssistantAlertRepository.ts";
import { AssistantEventsLayer } from "./AssistantEventsLive.ts";

const THREAD = ThreadId.make("thread-1");
const OTHER_THREAD = ThreadId.make("thread-2");
const PROJECT = ProjectId.make("project-app");

function makeThread(overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id: THREAD,
    projectId: PROJECT,
    title: "Fix the build",
    activities: [],
    proposedPlans: [],
    latestTurn: null,
    session: null,
    queuedFollowUps: [],
    sideTurn: null,
    childRequests: {
      open: [],
      deliveryEpoch: 0,
      startsSinceUser: 0,
      sendsSinceUser: 0,
      pendingNotes: [],
    },
    ...overrides,
  } as unknown as OrchestrationThread;
}

/**
 * A computer with an assistant connected: the thread as the projections read
 * it is a fake the test drives; the record's storage and the event log's
 * table are real SQLite, kept across `restart`s. The engine reads the same
 * events from memory, after `readDelayMs`.
 */
const makeHarness = Effect.gen(function* () {
  const testScope = yield* Effect.scope;
  const events: OrchestrationEvent[] = [];
  const published = yield* PubSub.unbounded<OrchestrationEvent>();
  /** `readDelayMs`: how long reading the event log takes (to make the settle loop win a race). */
  const state = {
    thread: makeThread(),
    assistants: 1,
    readDelayMs: 0,
    readEventsCalls: 0,
    /** What the project lookup says; "fails": it can't be read. */
    project: { title: "app", kind: "project" } as
      | { readonly title: string; readonly kind: string }
      | "fails",
  };
  const storage = yield* Layer.build(SqlitePersistenceMemory);
  const sql = Context.get(storage, SqlClient.SqlClient);
  /** The scheduled tasks' snapshots, as ScheduledTasks.changes sends them. */
  const schedules = yield* PubSub.unbounded<ScheduledTasksSnapshot>();
  const layer = AssistantEventsLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        AssistantEventRepositoryLive,
        AssistantAlertRepositoryLive,
        Layer.mock(OutsideAgentConnectionRepository)({
          countLive: () => Effect.sync(() => state.assistants),
        }),
        Layer.mock(OrchestrationEngineService)({
          readEvents: (after) => {
            state.readEventsCalls += 1;
            return Stream.fromEffect(Effect.sleep(Duration.millis(state.readDelayMs))).pipe(
              Stream.flatMap(() => Stream.fromIterable(events.filter((e) => e.sequence > after))),
            );
          },
          streamDomainEvents: Stream.fromPubSub(published),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadDetailById: () => Effect.sync(() => Option.some(state.thread)),
          getProjectShellById: () =>
            state.project === "fails"
              ? Effect.fail("the test's lookup" as never)
              : Effect.succeed(Option.some(state.project as never)),
        }),
        Layer.mock(ScheduledTasks)({ changes: Stream.fromPubSub(schedules) }),
      ),
    ),
    Layer.provide(Layer.succeedContext(storage)),
  );
  /** Starts the record in a child scope; closing it is the process stopping, and the test scope cleans up any running boot when the test ends. */
  const boot = Effect.gen(function* () {
    const scope = yield* Scope.fork(testScope);
    const context = yield* Layer.buildWithScope(layer, scope);
    const record = yield* AssistantEvents.pipe(Effect.provide(context));
    yield* record.start().pipe(Scope.provide(scope));
    return { record, stop: Scope.close(scope, Exit.void) };
  });
  return { events, published, state, boot, schedules, sql, storage };
});

type Harness = Effect.Success<typeof makeHarness>;

let sequence = 0;
const appended = (
  harness: Harness,
  type: OrchestrationEvent["type"],
  payload: object,
  threadId: ThreadId = THREAD,
) =>
  Effect.gen(function* () {
    sequence += 1;
    const event = {
      sequence,
      eventId: EventId.make(`event-${sequence}`),
      type,
      aggregateKind: "thread",
      aggregateId: threadId,
      occurredAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      commandId: CommandId.make(`command-${sequence}`),
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload,
    } as OrchestrationEvent;
    harness.events.push(event);
    yield* harness.sql`
      INSERT INTO orchestration_events (
        sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, actor_kind, payload_json, metadata_json
      ) VALUES (
        ${sequence}, ${event.eventId}, 'thread', ${threadId}, ${sequence}, ${type},
        ${event.occurredAt}, ${event.commandId}, 'server', ${JSON.stringify(payload)}, '{}'
      )
    `.pipe(Effect.orDie);
    yield* PubSub.publish(harness.published, event);
    return event;
  });

/** Lets the record's loops run: time moves on in small steps. */
const settle = (ms = 500) =>
  Effect.gen(function* () {
    for (let elapsed = 0; elapsed < ms; elapsed += 50) {
      yield* TestClock.adjust("50 millis");
      yield* Effect.yieldNow;
    }
  });

const approvalRequested = (requestId: string) => ({
  threadId: THREAD,
  activity: {
    id: `activity-${requestId}`,
    tone: "approval",
    kind: "approval.requested",
    summary: "Command approval requested",
    payload: { requestId, requestKind: "command" },
    turnId: "turn-1",
    createdAt: "2026-10-23T12:00:00.000Z",
  },
});

const turnCompleted = (turnId: string, state: "completed" | "error" = "completed") => ({
  threadId: THREAD,
  turnId,
  state,
  completedAt: "2026-10-23T12:00:00.000Z",
});

const recorded = (record: Effect.Success<Harness["boot"]>["record"]) =>
  record.since({ after: 0, limit: 100 }).pipe(Effect.map((page) => page.events));

it.layer(NodeServices.layer)("AssistantEvents", (it) => {
  it.effect(
    "marks expired peer approval cards as closed without attributing a decision to the user",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        for (const expired of [false, true]) {
          const event = yield* appended(harness, "thread.peer-message-resolved", {
            threadId: THREAD,
            receipt: {
              proposal: { requestId: "peer-1" },
              decision: "deny",
              ...(expired ? { expired } : {}),
            },
          });
          assert.deepStrictEqual(assistantEventActionsForEvent(event), [
            {
              type: "cancel",
              subjectKey: "peer-message:peer-1",
              why: expired ? "closed" : "answered",
            },
          ]);
        }
      }),
  );
  it.effect(
    "records with no phone at all, for a thread being looked at, and for an event read late",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness;
          yield* TestClock.adjust("1 hour");
          const { record } = yield* harness.boot;
          yield* settle();

          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-1", state: "completed" } as never,
          });
          const completed = yield* appended(
            harness,
            "thread.turn-completed",
            turnCompleted("turn-1"),
          );
          // Opened right away (the app stamps the visit with the turn's
          // completion): phones would stay quiet; the record still gets it, as seen.
          yield* appended(harness, "thread.seen-set", {
            threadId: THREAD,
            at: completed.occurredAt,
          });
          yield* settle(FINISHED_HOLD_MS + 1_000);
          const [finished] = yield* recorded(record);
          assert.strictEqual(finished?.name, "thread.finished");
          assert.strictEqual(finished?.projectId, PROJECT);
          assert.strictEqual(finished?.resolvedReason, "seen");

          // "Mark unread" stamps a moment before the completion: not seen.
          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-2", state: "completed" } as never,
          });
          const second = yield* appended(harness, "thread.turn-completed", turnCompleted("turn-2"));
          yield* appended(harness, "thread.seen-set", {
            threadId: THREAD,
            at: new Date(Date.parse(second.occurredAt) - 1).toISOString(),
          });
          yield* settle(FINISHED_HOLD_MS + 1_000);
          assert.strictEqual((yield* recorded(record))[1]?.resolvedReason, null);

          // Read an hour late (the computer slept): still recorded.
          const late = yield* appended(
            harness,
            "thread.activity-appended",
            approvalRequested("r1"),
          );
          harness.events[harness.events.indexOf(late)] = {
            ...late,
            occurredAt: new Date((yield* Clock.currentTimeMillis) - 3_600_000).toISOString(),
          };
          harness.state.thread = makeThread({
            activities: [approvalRequested("r1").activity] as never,
          });
          yield* settle();
          const names = (yield* recorded(record)).map((event) => event.name);
          assert.deepStrictEqual(names, ["thread.finished", "thread.finished", "thread.needs_you"]);
        }),
      ),
  );

  it.effect("finishes a settle a restart cut short, with nothing lost or recorded twice", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const first = yield* harness.boot;
        yield* settle();
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
        });
        yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1"));
        yield* settle(2_000);
        yield* first.stop;
        assert.deepStrictEqual(yield* recorded(first.record), []);

        const second = yield* harness.boot;
        yield* settle(FINISHED_HOLD_MS);
        // The same event delivered again after the restart changes nothing.
        yield* PubSub.publish(harness.published, harness.events.at(-1)!);
        yield* settle(FINISHED_HOLD_MS);
        const events = yield* recorded(second.record);
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0]?.seq, 1);
      }),
    ),
  );

  it.effect("isn't held up by another thread's events while it settles", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
        });
        yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1"));
        yield* settle();
        // Another family is busy faster than the record reads: it never
        // catches up with the log while this turn settles.
        harness.state.readDelayMs = 3_600_000;
        yield* appended(harness, "thread.message-sent", { threadId: OTHER_THREAD }, OTHER_THREAD);
        yield* appended(
          harness,
          "thread.child-request-settled",
          { threadId: OTHER_THREAD, requestId: "request-1", childThreadId: "thread-3" },
          OTHER_THREAD,
        );
        yield* settle(FINISHED_HOLD_MS + 1_000);
        const names = (yield* recorded(record)).map((event) => event.name);
        assert.deepStrictEqual(names, ["thread.finished"]);
      }),
    ),
  );

  it.effect("drops a turn the user stopped while it settled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "error" } as never,
        });
        yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1", "error"));
        yield* settle(1_000);
        yield* appended(harness, "thread.turn-interrupt-requested", {
          threadId: THREAD,
          turnId: "turn-1",
        });
        yield* settle(5_000);
        assert.deepStrictEqual(yield* recorded(record), []);
      }),
    ),
  );

  it.effect(
    "reads an interrupt already in the log before a restart's overdue failure is final",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness;
          yield* TestClock.adjust("1 hour");
          const first = yield* harness.boot;
          yield* settle();
          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-1", state: "error" } as never,
          });
          yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1", "error"));
          yield* settle(1_000);
          yield* first.stop;
          // While the process is down the user's stop is written, and the
          // failure's settle runs out.
          yield* appended(harness, "thread.turn-interrupt-requested", {
            threadId: THREAD,
            turnId: "turn-1",
          });
          yield* TestClock.adjust("10 seconds");
          // Reading the log is slow after the restart: settling must still wait for it.
          harness.state.readDelayMs = 2_000;
          const second = yield* harness.boot;
          yield* settle(5_000);
          assert.deepStrictEqual(yield* recorded(second.record), []);
        }),
      ),
  );

  it.effect(
    "drops what was settling when the last assistant goes, and records none of it later",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness;
          yield* TestClock.adjust("1 hour");
          const { record } = yield* harness.boot;
          yield* settle();
          harness.state.thread = makeThread({
            latestTurn: { turnId: "turn-1", state: "error" } as never,
          });
          yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1", "error"));
          yield* settle(1_000);
          // The last connection goes; in the app, its removal wakes the record at once.
          harness.state.assistants = 0;
          yield* PubSub.publish(harness.published, harness.events.at(-1)!);
          yield* settle(31_000);
          assert.strictEqual((yield* record.position).running, false);
          harness.state.assistants = 1;
          yield* settle(31_000);
          assert.strictEqual((yield* record.position).running, true);
          assert.deepStrictEqual(yield* recorded(record), []);
        }),
      ),
  );

  it.effect("an alert target that's on keeps the record, from the moment it's added", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        harness.state.assistants = 0;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();
        assert.strictEqual((yield* record.position).running, false);

        // Adding a target starts the record before it's saved: nothing between is lost.
        const targets = yield* AssistantAlertRepository.pipe(
          Effect.provide(
            AssistantAlertRepositoryLive.pipe(Layer.provide(Layer.succeedContext(harness.storage))),
          ),
        );
        yield* record.keep((position) =>
          targets.insert({
            targetId: AssistantAlertTargetId.make("target-1"),
            url: "https://alerts.example/hook",
            names: ["thread.needs_you"],
            projectIds: null,
            skipViewed: true,
            finishedWhenAsked: false,
            authorizationSecret: null,
            startSeq: position.lastSeq,
            now: "2026-10-31T10:00:00.000Z",
          }),
        );
        harness.state.thread = makeThread({
          activities: [approvalRequested("r1").activity] as never,
        });
        yield* appended(harness, "thread.activity-appended", approvalRequested("r1"));
        yield* settle();
        assert.strictEqual((yield* record.position).running, true);
        assert.deepStrictEqual(
          (yield* recorded(record)).map((event) => event.name),
          ["thread.needs_you"],
        );

        // Off again with no assistant connected: the record stops.
        yield* targets.setState({
          targetId: AssistantAlertTargetId.make("target-1"),
          state: "off",
          now: "2026-10-31T10:01:00.000Z",
        });
        yield* settle(31_000);
        assert.strictEqual((yield* record.position).running, false);
      }),
    ),
  );

  it.effect("resolves a scheduled-task card answered while it was off, once it's on again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();
        const snapshot = (requests: ReadonlyArray<{ requestId: string; createdAt: string }>) =>
          ({
            tasks: [],
            requests: requests.map((request) => ({ ...request, threadId: THREAD })),
          }) as unknown as ScheduledTasksSnapshot;
        // A card waits for the user (made after the record turned on).
        yield* TestClock.adjust("2 minutes");
        const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* PubSub.publish(harness.schedules, snapshot([{ requestId: "card-1", createdAt }]));
        yield* settle(1_000);
        const [card] = yield* recorded(record);
        assert.strictEqual(card?.name, "thread.needs_you");
        assert.strictEqual(card?.resolvedAt, null);

        // The last assistant goes; the user answers the card while the record is off.
        harness.state.assistants = 0;
        yield* settle(31_000);
        yield* PubSub.publish(harness.schedules, snapshot([]));
        yield* settle(1_000);
        assert.strictEqual((yield* recorded(record))[0]?.resolvedAt, null);

        // On again: the snapshot it missed resolves the card.
        harness.state.assistants = 1;
        yield* settle(31_000);
        assert.notStrictEqual((yield* recorded(record))[0]?.resolvedAt, null);
      }),
    ),
  );

  it.effect("numbers events in the order they became final", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();
        const asked = approvalRequested("r1");
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
          activities: [asked.activity] as never,
        });
        yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1"));
        yield* settle(2_000);
        // Asked while the finished turn still settles: final first, so numbered first.
        yield* appended(harness, "thread.activity-appended", asked);
        yield* settle(1_000);
        // Answered: the finished turn has nothing left going, and the request stops standing.
        const answered = {
          ...asked.activity,
          id: "activity-r1-resolved",
          kind: "approval.resolved",
          payload: { requestId: "r1", decision: "accept" },
        };
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
          activities: [asked.activity, answered] as never,
        });
        yield* appended(harness, "thread.activity-appended", {
          threadId: THREAD,
          activity: answered,
        });
        yield* settle(FINISHED_HOLD_MS);
        const events = yield* recorded(record);
        assert.deepStrictEqual(
          events.map((event) => [event.seq, event.name, event.resolvedReason]),
          [
            [1, "thread.needs_you", "answered"],
            [2, "thread.finished", null],
          ],
        );
        // And the cursor reads only what came after it.
        const after = yield* record.since({ after: 1, limit: 10 });
        assert.deepStrictEqual(
          after.events.map((event) => event.seq),
          [2],
        );
        assert.strictEqual(after.upTo, 2);
      }),
    ),
  );

  it.effect("records a plan left to review as needs-you, resolved once it's dismissed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();
        const plan = {
          id: "plan-1",
          turnId: "turn-1",
          planMarkdown: "# Move the cache",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt: null,
          createdAt: "2026-10-23T12:00:00.000Z",
          updatedAt: "2026-10-23T12:00:00.000Z",
        };
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
          proposedPlans: [plan] as never,
        });
        yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1"));
        yield* settle(FINISHED_HOLD_MS + 1_000);
        const [needsYou] = yield* recorded(record);
        assert.strictEqual(needsYou?.name, "thread.needs_you");
        assert.strictEqual(needsYou?.reason, "plan");
        assert.strictEqual(needsYou?.resolvedAt, null);

        const check = TurnId.make("check");
        harness.state.thread = {
          ...harness.state.thread,
          latestTurn: { ...harness.state.thread.latestTurn!, turnId: check, state: "running" },
          scheduledAttention: {
            messageId: MessageId.make("watch"),
            turnId: check,
            previousTurnId: TurnId.make(plan.turnId),
            previousCompletedAt: plan.createdAt,
            previousStartedAt: plan.createdAt,
            previousUserMessageAt: null,
            previousActivityAt: plan.createdAt,
            previousFailedAt: null,
            quiet: false,
          },
        };
        assert.strictEqual((yield* record.current(1))?.stands, true);

        yield* appended(harness, "thread.proposed-plan-upserted", {
          threadId: THREAD,
          proposedPlan: { ...plan, dismissedAt: "2026-10-23T12:05:00.000Z" },
        });
        yield* settle();
        const [after] = yield* recorded(record);
        assert.strictEqual(after?.resolvedReason, "plan_closed");
      }),
    ),
  );

  it.effect("keeps nothing from before it turned on, and forgets events after 7 days", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        harness.state.assistants = 0;
        yield* TestClock.adjust("1 hour");
        const first = yield* harness.boot;
        let record = first.record;
        harness.state.thread = makeThread({
          activities: [approvalRequested("before").activity] as never,
        });
        yield* appended(harness, "thread.activity-appended", approvalRequested("before"));
        yield* settle();
        assert.isFalse((yield* record.position).running);

        // An assistant connects: the record starts from the newest event.
        harness.state.assistants = 1;
        yield* PubSub.publish(harness.published, harness.events.at(-1)!);
        yield* settle();
        assert.isTrue((yield* record.position).running);
        harness.state.thread = makeThread({
          activities: [
            approvalRequested("before").activity,
            approvalRequested("after").activity,
          ] as never,
        });
        yield* appended(harness, "thread.activity-appended", approvalRequested("after"));
        yield* settle();
        assert.strictEqual((yield* recorded(record)).length, 1);

        // Skip most of the 7-day retention window with the 30s idle loops
        // stopped (avoiding ~46k TestClock ticks), then step past one live
        // prune interval while running to prove scheduled pruning still fires.
        yield* first.stop;
        yield* TestClock.adjust("164 hours");
        ({ record } = yield* harness.boot);
        yield* settle();
        assert.strictEqual((yield* recorded(record)).length, 1);

        yield* TestClock.adjust("7 hours");
        yield* settle();
        assert.deepStrictEqual(yield* recorded(record), []);
        const position = yield* record.position;
        assert.strictEqual(position.prunedThroughSeq, 1);
        assert.strictEqual(position.lastSeq, 1);
      }),
    ),
  );
  it.effect("a resume says where it starts, and when that's later than asked", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const first = yield* harness.boot;
        let record = first.record;
        yield* settle();
        const activities: Array<unknown> = [];
        const ask = (requestId: string) =>
          Effect.gen(function* () {
            const asked = approvalRequested(requestId);
            activities.push(asked.activity);
            harness.state.thread = makeThread({ activities: activities as never });
            yield* appended(harness, "thread.activity-appended", asked);
            yield* settle();
          });
        yield* ask("r1");
        yield* ask("r2");
        yield* TestClock.adjust("1 hour");
        const between = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* TestClock.adjust("1 hour");
        yield* ask("r3");
        // Nothing left waiting by the time the turn's hold is over, so it counts as finished.
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
        });
        yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1"));
        yield* settle(FINISHED_HOLD_MS + 500);
        assert.strictEqual((yield* record.position).lastSeq, 4);

        const longAgo = new Date(0).toISOString();
        const resume = (
          after: number | null | "foreign",
          options: {
            readonly notBefore?: string;
            readonly limit?: number;
            readonly names?: ReadonlyArray<AssistantEventName>;
            readonly ownWatermark?: boolean;
          } = {},
        ) => record.resumeAfter({ after, notBefore: longAgo, limit: 100, ...options });

        // No cursor: now, with nothing missing. Not this record's: as far back as it may
        // reach, and it says so.
        assert.deepStrictEqual(yield* resume(null), { start: 4, truncated: false });
        assert.deepStrictEqual(yield* resume("foreign"), { start: 0, truncated: true });
        assert.deepStrictEqual(yield* resume("foreign", { limit: 1 }), {
          start: 3,
          truncated: true,
        });
        assert.deepStrictEqual(yield* resume(99), { start: 4, truncated: true });
        assert.deepStrictEqual(yield* resume(1), { start: 1, truncated: false });
        // No further back than the newest few, counting only what it takes.
        assert.deepStrictEqual(yield* resume(0, { limit: 1 }), { start: 3, truncated: true });
        assert.deepStrictEqual(yield* resume(0, { limit: 1, names: ["thread.needs_you"] }), {
          start: 2,
          truncated: true,
        });
        assert.deepStrictEqual(yield* resume(0, { limit: 4 }), { start: 0, truncated: false });
        // No further back than the time it may reach.
        assert.deepStrictEqual(yield* resume(0, { notBefore: between }), {
          start: 2,
          truncated: true,
        });
        assert.deepStrictEqual(yield* resume(3, { notBefore: between }), {
          start: 3,
          truncated: false,
        });

        // Turned off and on: what happened between was never recorded.
        harness.state.assistants = 0;
        yield* PubSub.publish(harness.published, harness.events.at(-1)!);
        yield* settle();
        assert.isFalse((yield* record.position).running);
        harness.state.assistants = 1;
        yield* PubSub.publish(harness.published, harness.events.at(-1)!);
        yield* settle();
        assert.isTrue((yield* record.position).running);
        assert.deepStrictEqual(yield* resume(2), { start: 2, truncated: true });
        // A cursor saved right before it stopped looks the same as one saved just after it
        // started, and what happened between isn't known. A subscription's own kept it on.
        assert.deepStrictEqual(yield* resume(4), { start: 4, truncated: true });
        assert.deepStrictEqual(yield* resume(4, { ownWatermark: true }), {
          start: 4,
          truncated: false,
        });

        // Pruned: it can't start before what's still kept. Stop the 30s loops
        // across the 8-day jump so TestClock doesn't execute ~46k idle ticks.
        yield* first.stop;
        yield* TestClock.adjust("8 days");
        ({ record } = yield* harness.boot);
        yield* settle();
        assert.strictEqual((yield* record.position).prunedThroughSeq, 4);
        assert.deepStrictEqual(yield* resume(1), { start: 4, truncated: true });
      }),
    ),
  );
  it.effect("says whether an event is in General Chats, and holds it when it can't tell", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();
        const asked = approvalRequested("r1");
        harness.state.thread = makeThread({ activities: [asked.activity] as never });
        yield* appended(harness, "thread.activity-appended", asked);
        yield* settle();

        assert.strictEqual((yield* record.current(1))?.generalChat, false);
        harness.state.project = { title: "General Chats", kind: "general-chat" };
        assert.strictEqual((yield* record.current(1))?.generalChat, true);
        harness.state.project = "fails";
        assert.strictEqual((yield* record.current(1))?.stands, "unknown");
      }),
    ),
  );

  it.effect("ignores non-actionable domain events until a stale settlement nudges discovery", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* TestClock.adjust("1 hour");
        const { record } = yield* harness.boot;
        yield* settle();

        const callsBeforeStreaming = harness.state.readEventsCalls;
        yield* appended(harness, "thread.message-sent", {
          threadId: THREAD,
          messageId: "assistant-stream-1",
          role: "assistant",
          text: "hello",
          turnId: "turn-1",
          streaming: true,
          createdAt: "2026-10-23T12:00:00.000Z",
          updatedAt: "2026-10-23T12:00:00.000Z",
        });
        yield* settle();
        assert.strictEqual(harness.state.readEventsCalls, callsBeforeStreaming);

        // A turn finishes and begins its hold; then a non-actionable message
        // lands afterward so the record cursor lags behind the thread's latest
        // sequence. Settlement hits `stale`, wakes discovery, and still settles
        // promptly instead of waiting 30s for the idle timer.
        harness.state.thread = makeThread({
          latestTurn: { turnId: "turn-1", state: "completed" } as never,
        });
        yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1"));
        yield* settle();
        yield* appended(harness, "thread.message-sent", {
          threadId: THREAD,
          messageId: "assistant-stream-1",
          role: "assistant",
          text: " final",
          turnId: "turn-1",
          streaming: false,
          createdAt: "2026-10-23T12:00:00.000Z",
          updatedAt: "2026-10-23T12:00:01.000Z",
        });

        yield* settle(FINISHED_HOLD_MS + 1_000);
        const events = yield* recorded(record);
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0]?.name, "thread.finished");
      }),
    ),
  );

  it.effect(
    "reads the newest matching events oldest-first with upTo at lastSeq and filters cleanly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeHarness;
          const otherProject = ProjectId.make("project-other");
          yield* TestClock.adjust("1 hour");
          const { record } = yield* harness.boot;
          yield* settle();

          // seq 1: finished in PROJECT
          harness.state.thread = makeThread({
            projectId: PROJECT,
            latestTurn: { turnId: "turn-1", state: "completed" } as never,
          });
          yield* appended(harness, "thread.turn-completed", turnCompleted("turn-1"));
          yield* settle(FINISHED_HOLD_MS + 500);

          // seq 2: failed in otherProject
          harness.state.thread = makeThread({
            id: OTHER_THREAD,
            projectId: otherProject,
            latestTurn: { turnId: "turn-2", state: "error" } as never,
          });
          yield* appended(
            harness,
            "thread.turn-completed",
            { ...turnCompleted("turn-2", "error"), threadId: OTHER_THREAD },
            OTHER_THREAD,
          );
          yield* settle(FINISHED_HOLD_MS + 500);

          // seq 3: finished in PROJECT
          harness.state.thread = makeThread({
            projectId: PROJECT,
            latestTurn: { turnId: "turn-3", state: "completed" } as never,
          });
          yield* appended(harness, "thread.turn-completed", turnCompleted("turn-3"));
          yield* settle(FINISHED_HOLD_MS + 500);

          // seq 4: needs_you in PROJECT (so lastSeq is 4 even when querying finished/failed)
          const asked = approvalRequested("r-latest");
          harness.state.thread = makeThread({
            projectId: PROJECT,
            activities: [asked.activity] as never,
          });
          yield* appended(harness, "thread.activity-appended", asked);
          yield* settle();

          assert.strictEqual((yield* record.position).lastSeq, 4);

          // Newest 2 across all events: [3, 4], oldest first, truncated.
          const newestTwo = yield* record.latest({ limit: 2 });
          assert.deepStrictEqual(
            newestTwo.events.map((event) => event.seq),
            [3, 4],
          );
          assert.strictEqual(newestTwo.upTo, 4);
          assert.strictEqual(newestTwo.truncated, true);

          // Exact fit is not truncated.
          const allFour = yield* record.latest({ limit: 4 });
          assert.deepStrictEqual(
            allFour.events.map((event) => event.seq),
            [1, 2, 3, 4],
          );
          assert.strictEqual(allFour.truncated, false);

          // Filtered by name and project: only [1, 3] match, limit 1 returns [3] with truncated true and upTo 4.
          const projectFinishedOne = yield* record.latest({
            limit: 1,
            names: ["thread.finished", "thread.failed"],
            projectIds: [PROJECT],
          });
          assert.deepStrictEqual(
            projectFinishedOne.events.map((event) => event.seq),
            [3],
          );
          assert.strictEqual(projectFinishedOne.upTo, 4);
          assert.strictEqual(projectFinishedOne.truncated, true);

          // Limit 2 fits both matching events in PROJECT without truncation.
          const projectFinishedTwo = yield* record.latest({
            limit: 2,
            names: ["thread.finished", "thread.failed"],
            projectIds: [PROJECT],
          });
          assert.deepStrictEqual(
            projectFinishedTwo.events.map((event) => event.seq),
            [1, 3],
          );
          assert.strictEqual(projectFinishedTwo.upTo, 4);
          assert.strictEqual(projectFinishedTwo.truncated, false);

          // `before` reads older matching events strictly before a seq while keeping upTo at lastSeq.
          const beforeThree = yield* record.latest({ limit: 10, before: 3 });
          assert.deepStrictEqual(
            beforeThree.events.map((event) => event.seq),
            [1, 2],
          );
          assert.strictEqual(beforeThree.upTo, 4);
          assert.strictEqual(beforeThree.truncated, false);
          const beforeOne = yield* record.latest({ limit: 10, before: 1 });
          assert.deepStrictEqual(beforeOne, { events: [], upTo: 4, truncated: false });

          // Empty filters return no events without SQL errors and still carry upTo.
          const noProjects = yield* record.latest({ limit: 10, projectIds: [] });
          assert.deepStrictEqual(noProjects, { events: [], upTo: 4, truncated: false });
          const noNames = yield* record.latest({ limit: 10, names: [] });
          assert.deepStrictEqual(noNames, { events: [], upTo: 4, truncated: false });

          // Cursor decoding accepts canonical non-negative integers and rejects empty or malformed sequences.
          assert.deepStrictEqual(decodeEventCursor(encodeEventCursor("record-1", 0)), {
            recordId: "record-1",
            seq: 0,
          });
          assert.deepStrictEqual(decodeEventCursor(encodeEventCursor("record-1", 42)), {
            recordId: "record-1",
            seq: 42,
          });
          assert.strictEqual(decodeEventCursor("YWUxOnJlY29yZC0xOg"), null);
          assert.strictEqual(decodeEventCursor(btoa("ae1:record-1: ")), null);
          assert.strictEqual(decodeEventCursor(btoa("ae1:record-1:01")), null);
          assert.strictEqual(decodeEventCursor(btoa("ae1:record-1:-1")), null);
          assert.strictEqual(decodeEventCursor(btoa("ae1:record-1:1e2")), null);

          // Subsequent event after upTo is returned by since without repeating seq 1..4.
          harness.state.thread = makeThread({
            projectId: PROJECT,
            latestTurn: { turnId: "turn-5", state: "completed" } as never,
          });
          yield* appended(harness, "thread.turn-completed", turnCompleted("turn-5"));
          yield* settle(FINISHED_HOLD_MS + 500);

          const next = yield* record.since({
            after: projectFinishedTwo.upTo,
            limit: 10,
            names: ["thread.finished", "thread.failed"],
            projectIds: [PROJECT],
          });
          assert.deepStrictEqual(
            next.events.map((event) => event.seq),
            [5],
          );
          assert.strictEqual(next.more, false);
          assert.strictEqual(next.upTo, 5);
        }),
      ),
  );
});
