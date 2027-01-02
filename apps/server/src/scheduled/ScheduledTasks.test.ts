import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointRef,
  ChildRequestBatchId,
  ChildRequestId,
  CommandId,
  CommandRequestId,
  EnvironmentId,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { mcpSessionRegistry, type McpInvocationScope } from "../mcp/McpSessionRegistry.ts";
import { scheduledDispatches } from "../mcp/scheduledDispatch.ts";
import { roomToolsFor } from "../mcp/roomToolAccess.ts";
import { makeScheduleToolHandlers } from "../mcp/scheduleToolHandlers.ts";
import { checkpointHandover } from "../orchestration/checkpointHandover.ts";
import { scheduledRunMessageId, scheduledRunThreadId } from "./scheduledRunIds.ts";
import { snapshotForClient, type ScheduledWarmUpHint } from "./ScheduledTasks.ts";
import {
  AT,
  CODEX,
  draft,
  eventually,
  makeComputer,
  PROJECT,
  PROVIDER,
  setClock,
  wallClockSleep,
} from "./scheduledTestComputer.ts";

/** A second agent in a room. */
const AGENT_B = ThreadParticipantId.make("1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e");

it.layer(NodeServices.layer)("ScheduledTasks", (it) => {
  // Two working runs share a task. The queued launch data is deliberately unreadable.
  const mixedRuns = Effect.gen(function* () {
    const computer = yield* makeComputer;
    const first = "2026-10-20T08:00:00.000Z";
    const last = "2026-10-20T09:00:00.000Z";
    yield* computer.sql`
      INSERT INTO scheduled_runs (
        task_id, slot_utc, run_trigger, status, thread_id, launch_json, created_at, updated_at
      ) VALUES
        ('later', ${last}, 'manual', 'launching', NULL, NULL, ${last}, ${last}),
        ('first', ${first}, 'manual', 'launching', NULL, NULL, ${first}, ${first}),
        ('shared', ${first}, 'manual', 'queued', 'queue', 'invalid', ${first}, ${first}),
        ('shared', ${last}, 'manual', 'started', 'active', NULL, ${last}, ${last}),
        ('closed', ${last}, 'manual', 'skipped', NULL, NULL, ${last}, ${last})
    `;
    return computer.repo;
  });

  it.effect("lists launches in creation order without decoding an unreadable queued run", () =>
    Effect.gen(function* () {
      const repo = yield* mixedRuns;

      const launches = yield* repo.listLaunchingRuns;

      assert.deepEqual(
        launches.map((row) => row.taskId),
        ["first", "later"],
      );
    }),
  );

  it.effect(
    "counts each working run, including concurrent runs and launches without a thread",
    () =>
      Effect.gen(function* () {
        const repo = yield* mixedRuns;

        const refs = yield* repo.listWorkingRunRefs;

        assert.sameDeepMembers(
          [...refs],
          [
            { taskId: "first", threadId: null },
            { taskId: "later", threadId: null },
            { taskId: "shared", threadId: "queue" },
            { taskId: "shared", threadId: "active" },
          ],
        );
      }),
  );

  it.effect("runs a due slot once, as a new thread marked as the task's run", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft());
      assert.equal(task.nextRunAt, "2026-10-20T09:00:00.000Z");

      yield* service.tick;
      assert.deepEqual(yield* computer.runs(task.id), []);

      yield* setClock("2026-10-20T09:00:10.000Z");
      yield* service.tick;
      yield* service.tick;
      const threadId = scheduledRunThreadId(task.id, "2026-10-20T09:00:00.000Z");
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the run started",
      );

      const rows = yield* computer.runs(task.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.trigger, "schedule");
      assert.equal(rows[0]?.threadId, threadId);
      const thread = (yield* computer.thread(threadId))!;
      assert.equal(thread.title, "Morning review");
      assert.deepEqual(thread.scheduledRun, {
        taskId: task.id,
        taskName: "Morning review",
        slotUtc: "2026-10-20T09:00:00.000Z",
      });
      assert.include(thread.messages[0]?.text ?? "", "Review yesterday's commits");
      // Codex takes the Threadlines tools: the message says how to finish quietly.
      assert.include(thread.messages[0]?.text ?? "", "scheduled_run_finish");
      const next = yield* service.getTask(task.id);
      assert.equal(next?.nextRunAt, "2026-10-21T09:00:00.000Z");
    }),
  );

  it.effect("many missed slots make one catch-up run and one skipped row", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T09:30:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft({ cadence: { kind: "hourly", minute: 0 } }));
      // Asleep from 10:00 until 15:30.
      yield* setClock("2026-10-20T15:30:00.000Z");
      yield* service.tick;

      const rows = yield* computer.runs(task.id);
      assert.deepEqual(
        rows.map((row) => [row.slotUtc, row.trigger, row.status === "skipped", row.reason]),
        [
          [
            "2026-10-20T10:00:00.000Z",
            "catch_up",
            true,
            "Missed 5 runs while the computer was off or asleep.",
          ],
          ["2026-10-20T15:00:00.000Z", "catch_up", false, null],
        ],
      );
      assert.equal((yield* service.getTask(task.id))?.nextRunAt, "2026-10-20T16:00:00.000Z");
    }),
  );

  it.effect("a due slot waits while the Mac woke only for upkeep, then runs as a catch-up", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft());

      // 9:00 comes in a dark wake: nothing is claimed or recorded.
      yield* computer.setFullyAwake(false);
      yield* setClock("2026-10-20T09:00:10.000Z");
      yield* service.tick;
      assert.deepEqual(yield* computer.runs(task.id), []);
      assert.equal((yield* service.getTask(task.id))?.nextRunAt, "2026-10-20T09:00:00.000Z");

      // The user opens the Mac at 9:40.
      yield* computer.setFullyAwake(true);
      yield* setClock("2026-10-20T09:40:00.000Z");
      yield* service.tick;
      const rows = yield* computer.runs(task.id);
      assert.deepEqual(
        rows.map((row) => [row.slotUtc, row.trigger, row.status === "skipped"]),
        [["2026-10-20T09:00:00.000Z", "catch_up", false]],
      );
      assert.equal((yield* service.getTask(task.id))?.nextRunAt, "2026-10-21T09:00:00.000Z");
    }),
  );

  it.effect("a slot missed more than a week ago gets no catch-up run", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-09-20T08:00:00.000Z");
      const service = yield* computer.boot();
      // The 1st of every month at 9:00, missed on Oct 1.
      const task = yield* service.create(draft({ cadence: { kind: "custom", cron: "0 9 1 * *" } }));
      yield* setClock("2026-10-10T08:00:00.000Z");
      yield* service.tick;

      const rows = yield* computer.runs(task.id);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, "skipped");
      assert.equal(rows[0]?.reason, "The computer was off or asleep.");
      assert.equal((yield* service.getTask(task.id))?.nextRunAt, "2026-11-01T09:00:00.000Z");
    }),
  );

  it.effect("a one-time task runs once, is done, and runs again only when given a new time", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(
        draft({ cadence: { kind: "once", date: "2026-10-21", time: { hour: 7, minute: 30 } } }),
      );
      assert.equal(task.nextRunAt, "2026-10-21T07:30:00.000Z");

      yield* setClock("2026-10-21T07:30:05.000Z");
      yield* service.tick;
      yield* setClock("2026-10-22T07:30:05.000Z");
      yield* service.tick;
      assert.deepEqual(
        (yield* computer.runs(task.id)).map((row) => row.slotUtc),
        ["2026-10-21T07:30:00.000Z"],
      );
      const done = yield* service.getTask(task.id);
      assert.equal(done?.status, "done");
      assert.equal(done?.nextRunAt, null);

      // A rename leaves it done, its unchanged schedule sent along as the
      // form sends it; a new date makes it active again.
      assert.equal(
        (yield* service.update({
          id: task.id,
          name: "Release check",
          cadence: { kind: "once", date: "2026-10-21", time: { hour: 7, minute: 30 } },
          timeZone: "UTC",
        })).status,
        "done",
      );
      const again = yield* service.update({
        id: task.id,
        cadence: { kind: "once", date: "2026-10-23", time: { hour: 7, minute: 30 } },
      });
      assert.equal(again.status, "active");
      assert.equal(again.nextRunAt, "2026-10-23T07:30:00.000Z");
      // A time already past can't be saved.
      const past = yield* service
        .update({
          id: task.id,
          cadence: { kind: "once", date: "2026-10-22", time: { hour: 7, minute: 0 } },
        })
        .pipe(Effect.flip);
      assert.match(past.detail, /already passed/);
    }),
  );

  it.effect("a one-time task whose time passed unseen can still be paused", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(
        draft({ cadence: { kind: "once", date: "2026-10-20", time: { hour: 9, minute: 0 } } }),
      );
      // Asleep through its time, and paused before the scheduler looked.
      yield* setClock("2026-10-20T10:00:00.000Z");
      const paused = yield* service.update({ id: task.id, status: "paused" });
      assert.equal(paused.status, "paused");
      yield* service.tick;
      assert.deepEqual(yield* computer.runs(task.id), []);
    }),
  );

  it.effect("a one-time task's only run waits for room instead of being skipped", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(
        draft({ cadence: { kind: "once", date: "2026-10-20", time: { hour: 9, minute: 0 } } }),
      );
      // Its own run, started by hand, still works at its time.
      const manual = yield* service.runNow({ id: task.id });
      const manualThread = scheduledRunThreadId(task.id, manual.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the manual run started",
      );
      yield* setClock("2026-10-20T09:00:05.000Z");
      yield* service.tick;
      assert.equal((yield* computer.runs(task.id)).length, 1);
      assert.equal((yield* service.getTask(task.id))?.nextRunAt, "2026-10-20T09:00:00.000Z");

      // Once that run ends, it runs: late, so as a catch-up.
      const turnId = TurnId.make("manual-turn");
      yield* computer.turnRuns(manualThread, turnId);
      yield* computer.turnCompletes(manualThread, turnId);
      yield* setClock("2026-10-20T09:10:00.000Z");
      yield* service.tick;
      yield* service.tick;
      assert.deepEqual(
        (yield* computer.runs(task.id)).map((row) => [row.trigger, row.status === "skipped"]),
        [
          ["manual", false],
          ["catch_up", false],
        ],
      );
      assert.equal((yield* service.getTask(task.id))?.status, "done");
    }),
  );

  it.effect(
    "a slot claimed from a read older than an edit is refused; the next tick runs the edit",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot();
        const task = yield* service.create(draft({ cadence: { kind: "hourly", minute: 0 } }));
        yield* setClock("2026-10-20T09:00:05.000Z");
        // A tick read the task, then the user changed its instructions.
        const read = Option.getOrThrow(yield* computer.repo.getTask(task.id));
        yield* service.update({ id: task.id, prompt: "Only look at the release branch." });
        const staleLaunch = {
          taskName: read.name,
          prompt: read.prompt,
          projectId: read.projectId,
          checkout: read.checkout,
          workspace: null,
          modelSelection: read.modelSelection,
          runtimeMode: read.runtimeMode,
          interactionMode: read.interactionMode,
          target: read.target,
          projectRoot: null,
        };
        const stale = yield* computer.repo.claimSlot({
          taskId: task.id,
          expectedRevision: read.revision,
          expectedNextSlotUtc: read.nextSlotUtc!,
          nextSlotUtc: "2026-10-20T10:00:00.000Z",
          done: false,
          waitWhenBusy: false,
          missed: null,
          run: { slotUtc: read.nextSlotUtc!, trigger: "schedule", launch: staleLaunch },
          now: "2026-10-20T09:00:05.000Z",
        });
        assert.isTrue(Option.isNone(stale));
        // Run now from the same old read is refused too.
        const manual = (expectedRevision: number) =>
          computer.repo.claimManualRun({
            taskId: task.id,
            expectedRevision,
            run: { slotUtc: "2026-10-20T09:00:06.000Z", trigger: "manual", launch: staleLaunch },
            now: "2026-10-20T09:00:06.000Z",
          });
        assert.isTrue(Option.isNone(yield* manual(read.revision)));

        yield* service.tick;
        const run = (yield* computer.runs(task.id))[0];
        assert.equal(run?.launch?.prompt, "Only look at the release branch.");

        // Deleted: nothing can be claimed for it, so no launch outlives it.
        const last = Option.getOrThrow(yield* computer.repo.getTask(task.id));
        yield* service.remove({ id: task.id, archiveRunThreads: false });
        assert.isTrue(Option.isNone(yield* manual(last.revision)));
        assert.match((yield* service.runNow({ id: task.id }).pipe(Effect.flip)).detail, /deleted/);
      }),
  );

  it.effect("a continuation claimed before a restart is refused if its project moved", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const before = yield* computer.boot();
      // The thread it continues: a run of another task, so it exists.
      const opener = yield* before.create(draft({ name: "Opener", cadence: { kind: "manual" } }));
      const opened = yield* before.runNow({ id: opener.id });
      const target = scheduledRunThreadId(opener.id, opened.slotUtc);
      yield* eventually(
        computer.thread(target).pipe(Effect.map((thread) => thread !== undefined)),
        "the thread exists",
      );
      const follow = yield* before.create(
        draft({
          name: "Follow-up",
          cadence: { kind: "manual" },
          target: { kind: "thread", threadId: target },
        }),
      );
      const read = Option.getOrThrow(yield* computer.repo.getTask(follow.id));
      const launch = {
        taskName: read.name,
        prompt: read.prompt,
        projectId: read.projectId,
        checkout: read.checkout,
        workspace: null,
        modelSelection: read.modelSelection,
        runtimeMode: read.runtimeMode,
        interactionMode: read.interactionMode,
        target: read.target,
        projectRoot: computer.workspaceRoot,
      };
      // Claimed, then the process stopped before its message went anywhere.
      const slotUtc = "2026-10-20T08:01:00.000Z";
      const claimed = yield* computer.repo.claimManualRun({
        taskId: follow.id,
        expectedRevision: read.revision,
        run: { slotUtc, trigger: "manual", launch },
        now: slotUtc,
      });
      assert.equal(Option.getOrThrow(claimed).status, "launching");
      yield* computer.engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("project-moved-under-continuation"),
        projectId: PROJECT,
        workspaceRoot: fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-tasks-moved-")),
      });

      const restarted = yield* computer.boot();
      yield* restarted.tick;
      yield* eventually(
        computer.runs(follow.id).pipe(Effect.map((rows) => rows[0]?.status === "failed")),
        "the resumed continuation was refused",
      );
      assert.match((yield* computer.runs(follow.id))[0]?.reason ?? "", /moved/);
      const messageId = scheduledRunMessageId(follow.id, slotUtc);
      const thread = (yield* computer.thread(target))!;
      assert.isFalse(thread.messages.some((message) => message.id === messageId));
      assert.isFalse(
        (thread.queuedFollowUps ?? []).some((queued) => queued.messageId === messageId),
      );
    }),
  );

  it.effect("a run stored before its project folder was recorded still reads, unchecked", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
      const read = Option.getOrThrow(yield* computer.repo.getTask(task.id));
      // As an older build stored it: no projectRoot at all.
      yield* computer.repo.claimManualRun({
        taskId: task.id,
        expectedRevision: read.revision,
        run: {
          slotUtc: "2026-10-20T08:00:00.000Z",
          trigger: "manual",
          launch: {
            taskName: read.name,
            prompt: read.prompt,
            projectId: read.projectId,
            checkout: read.checkout,
            workspace: null,
            modelSelection: read.modelSelection,
            runtimeMode: read.runtimeMode,
            interactionMode: read.interactionMode,
            target: read.target,
          },
        },
        now: "2026-10-20T08:00:00.000Z",
      });
      const rows = yield* computer.runs(task.id);
      assert.equal(rows.length, 1);
      assert.isUndefined(rows[0]?.launch?.projectRoot);
      yield* service.tick;
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((runs) => runs[0]?.status === "started")),
        "the old run launched",
      );
    }),
  );

  it.effect("a launch whose project moved since its run was planned is refused", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      // The first process dies before the run's thread is created.
      const dying = yield* computer.boot({
        bootstrap: {
          startChild: (input) =>
            computer.bootstrap.startChild({
              ...input,
              checkpoint: (stage) =>
                stage === "worktree"
                  ? Effect.interrupt
                  : (input.checkpoint?.(stage) ?? Effect.succeed(true)),
            }),
        },
      });
      const task = yield* dying.create(draft({ cadence: { kind: "manual" } }));
      const run = yield* dying.runNow({ id: task.id });
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.launch?.workspace != null)),
        "the launch got as far as its workspace",
      );
      const moved = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-tasks-moved-"));
      yield* computer.engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("project-moved"),
        projectId: PROJECT,
        workspaceRoot: moved,
      });

      const restarted = yield* computer.boot();
      yield* restarted.tick;
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "failed")),
        "the resumed launch was refused",
      );
      const ended = (yield* computer.runs(task.id))[0];
      assert.match(ended?.reason ?? "", /moved/);
      assert.isUndefined(yield* computer.thread(scheduledRunThreadId(task.id, run.slotUtc)));
    }),
  );

  it.effect("skips a slot while the task's last run works, and past 3 working runs", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const hourly = yield* service.create(
        draft({ name: "Hourly", cadence: { kind: "hourly", minute: 0 } }),
      );
      yield* setClock("2026-10-20T09:00:05.000Z");
      yield* service.tick;
      yield* eventually(
        computer.runs(hourly.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the first run started",
      );
      yield* setClock("2026-10-20T10:00:05.000Z");
      yield* service.tick;
      const hourlyRuns = yield* computer.runs(hourly.id);
      assert.equal(hourlyRuns[1]?.status, "skipped");
      assert.equal(hourlyRuns[1]?.reason, "The previous run was still working.");

      const manual = { cadence: { kind: "manual" } as const };
      const second = yield* service.create(draft({ name: "Second", ...manual }));
      const third = yield* service.create(draft({ name: "Third", ...manual }));
      const fourth = yield* service.create(draft({ name: "Fourth", ...manual }));
      assert.equal((yield* service.runNow({ id: second.id })).status, "launching");
      yield* setClock("2026-10-20T10:00:06.000Z");
      assert.equal((yield* service.runNow({ id: third.id })).status, "launching");
      yield* setClock("2026-10-20T10:00:07.000Z");
      const capped = yield* service.runNow({ id: fourth.id });
      assert.equal(capped.status, "skipped");
      assert.equal(capped.reason, "3 scheduled runs were already working.");
    }),
  );

  it.effect(
    "a run ends with its own turn; nothing to report wraps a new thread, and other turns can't say so",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot();
        const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
        const run = yield* service.runNow({ id: task.id });
        const threadId = scheduledRunThreadId(task.id, run.slotUtc);
        yield* eventually(
          computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
          "the run started",
        );
        const turnId = TurnId.make("run-turn");
        yield* computer.turnRuns(threadId, turnId);
        const messageId = scheduledRunMessageId(task.id, run.slotUtc);
        assert.isFalse(yield* service.nothingToReport(threadId, messageId));

        assert.equal(
          yield* service.recordFinish({
            threadId,
            turnId: TurnId.make("a-later-turn"),
            nothingToReport: true,
            summary: null,
          }),
          "not_this_turn",
        );
        assert.equal(
          yield* service.recordFinish({
            threadId,
            turnId,
            nothingToReport: true,
            summary: "No new commits.",
          }),
          "recorded",
        );
        // Known before the turn ends, so nothing is suggested in a thread nobody opens.
        assert.isTrue(yield* service.nothingToReport(threadId, messageId));
        yield* service.onTurnEnd({
          threadId,
          turnId,
          outcome: "completed",
          error: undefined,
          pendingMessageId: messageId,
        });
        assert.isTrue(yield* service.nothingToReport(threadId, messageId));

        const ended = (yield* computer.runs(task.id))[0];
        assert.equal(ended?.status, "nothing_to_report");
        assert.equal(ended?.summary, "No new commits.");
        const thread = (yield* computer.thread(threadId))!;
        assert.equal(thread.doneOverride?.state, "done");
        assert.isNotNull(thread.lastSeenAt);
      }),
  );

  it.effect("a quiet run never wraps a thread that has newer work in it", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
      const run = yield* service.runNow({ id: task.id });
      const threadId = scheduledRunThreadId(task.id, run.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the run started",
      );
      const turnId = TurnId.make("run-turn");
      yield* computer.turnRuns(threadId, turnId);
      yield* service.recordFinish({ threadId, turnId, nothingToReport: true, summary: null });
      // The user wrote to the thread before the run's end was handled.
      yield* computer.engine.dispatch({
        type: "thread.follow-up.submit",
        commandId: CommandId.make("user-follow-up"),
        threadId,
        turnId,
        message: {
          messageId: MessageId.make("user-message"),
          role: "user",
          text: "Also check the release branch.",
          attachments: [],
        },
        delivery: "queue",
        createdAt: "2026-10-20T08:00:30.000Z",
      });
      yield* service.onTurnEnd({
        threadId,
        turnId,
        outcome: "completed",
        error: undefined,
        pendingMessageId: scheduledRunMessageId(task.id, run.slotUtc),
      });
      assert.equal((yield* computer.runs(task.id))[0]?.status, "nothing_to_report");
      const thread = (yield* computer.thread(threadId))!;
      assert.notEqual(thread.doneOverride?.state, "done");
      assert.isNull(thread.lastSeenAt);
    }),
  );

  it.effect("a quiet run never wraps a thread whose user just wrote, before that turn starts", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
      const run = yield* service.runNow({ id: task.id });
      const threadId = scheduledRunThreadId(task.id, run.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the run started",
      );
      const turnId = TurnId.make("run-turn");
      yield* computer.turnRuns(threadId, turnId);
      yield* service.recordFinish({ threadId, turnId, nothingToReport: true, summary: null });
      yield* computer.turnCompletes(threadId, turnId);
      // The thread is idle; the user's message is accepted, its turn not yet
      // begun, when the run's end is handled.
      yield* computer.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("user-writes"),
        threadId,
        message: {
          messageId: MessageId.make("user-message"),
          role: "user",
          text: "Now look at the release branch.",
          attachments: [],
        },
        runtimeMode: "auto",
        interactionMode: "default",
        createdAt: "2026-10-20T08:00:40.000Z",
      });
      yield* service.onTurnEnd({
        threadId,
        turnId,
        outcome: "completed",
        error: undefined,
        pendingMessageId: scheduledRunMessageId(task.id, run.slotUtc),
      });
      assert.equal((yield* computer.runs(task.id))[0]?.status, "nothing_to_report");
      const thread = (yield* computer.thread(threadId))!;
      assert.notEqual(thread.doneOverride?.state, "done");
      assert.isNull(thread.lastSeenAt);
    }),
  );

  it.effect("a run that continues a thread queues its message there and never wraps it", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      // The thread the task continues: a run of another task, so it exists.
      const opener = yield* service.create(draft({ name: "Opener", cadence: { kind: "manual" } }));
      const opened = yield* service.runNow({ id: opener.id });
      const target = scheduledRunThreadId(opener.id, opened.slotUtc);
      yield* eventually(
        computer.thread(target).pipe(Effect.map((thread) => thread !== undefined)),
        "the thread exists",
      );
      const openerTurn = TurnId.make("opener-turn");
      yield* computer.turnRuns(target, openerTurn);
      yield* computer.turnCompletes(target, openerTurn);
      yield* service.onTurnEnd({
        threadId: target,
        turnId: openerTurn,
        outcome: "completed",
        error: undefined,
        pendingMessageId: scheduledRunMessageId(opener.id, opened.slotUtc),
      });

      yield* setClock("2026-10-20T08:05:00.000Z");
      // Saved with more access than the thread has: runs never go above the
      // thread's own.
      const follow = yield* service.create(
        draft({
          name: "Follow-up",
          cadence: { kind: "manual" },
          target: { kind: "thread", threadId: target },
          runtimeMode: "full-access",
          modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
        }),
      );
      const run = yield* service.runNow({ id: follow.id });
      const messageId = scheduledRunMessageId(follow.id, run.slotUtc);
      yield* eventually(
        computer
          .runs(follow.id)
          .pipe(
            Effect.map((rows) => rows[0]?.status === "queued" || rows[0]?.status === "started"),
          ),
        "the follow-up was sent",
      );
      const thread = (yield* computer.thread(target))!;
      const queued = (thread.queuedFollowUps ?? []).find((entry) => entry.messageId === messageId);
      assert.equal(queued?.runtimeMode, "auto");
      assert.deepEqual(queued?.modelSelection, { instanceId: CODEX, model: "gpt-6-astra" });

      // While it waits, the user lowers the thread's access and switches it
      // to plan mode: its turn starts at the lower access, still planning.
      yield* computer.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("user-lowers-access"),
        threadId: target,
        runtimeMode: "approval-required",
        createdAt: "2026-10-20T08:05:30.000Z",
      });
      yield* computer.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("user-plans"),
        threadId: target,
        interactionMode: "plan",
        createdAt: "2026-10-20T08:05:31.000Z",
      });
      yield* computer.engine.dispatch({
        type: "thread.follow-up.send-queued",
        commandId: CommandId.make("send-scheduled-follow-up"),
        threadId: target,
        messageId,
        createdAt: "2026-10-20T08:05:40.000Z",
      });
      const started = (yield* computer.thread(target))!;
      assert.equal(started.runtimeMode, "approval-required");
      assert.equal(started.interactionMode, "plan");
      const turnRequests = (yield* computer.events).filter(
        (event) =>
          event.type === "thread.turn-start-requested" &&
          event.payload.threadId === target &&
          event.payload.messageId === messageId,
      );
      assert.equal(turnRequests.length, 1);
      const request = turnRequests[0]!;
      if (request.type === "thread.turn-start-requested") {
        assert.equal(request.payload.runtimeMode, "approval-required");
        assert.equal(request.payload.interactionMode, "plan");
        // Usage analytics names both runs' messages as the tasks' own.
        assert.equal(request.payload.scheduledTaskId, follow.id);
      }
      const openerRequest = (yield* computer.events).find(
        (event) =>
          event.type === "thread.turn-start-requested" &&
          event.payload.messageId === scheduledRunMessageId(opener.id, opened.slotUtc),
      );
      assert.equal(
        openerRequest?.type === "thread.turn-start-requested"
          ? openerRequest.payload.scheduledTaskId
          : undefined,
        opener.id,
      );
      // Only an ordinary execution can finish quietly. Restore it before the provider starts.
      yield* computer.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("user-restores-default"),
        threadId: target,
        interactionMode: "default",
        createdAt: "2026-10-20T08:05:42.000Z",
      });
      // Even a real scheduled message cannot finish before it owns the turn.
      const turnId = TurnId.make("follow-turn");
      assert.equal(
        yield* service.recordFinish({
          threadId: target,
          turnId,
          nothingToReport: true,
          summary: null,
        }),
        "not_this_turn",
      );
      assert.equal(started.scheduledAttention?.messageId, messageId);
      yield* computer.turnRuns(target, turnId);
      const scope = yield* mcpSessionRegistry.credentialFor({
        sessionKey: target,
        browser: false,
        room: true,
      });
      try {
        const caller = (yield* mcpSessionRegistry.resolve(scope.token))!;
        const tools = makeScheduleToolHandlers({
          scheduledTasks: service,
          readThread: (id) => computer.thread(id).pipe(Effect.orDie),
          threadsMode: Effect.succeed("auto"),
          providers: Effect.succeed([PROVIDER]),
          userDefaultModel: Effect.succeed(null),
          localTimeZone: "Europe/Madrid",
        });
        const old = (yield* scheduledDispatches.prepare(target, MessageId.make("previous")))!;
        old.bind(openerTurn);
        const sent = (yield* scheduledDispatches.prepare(target, messageId))!;
        const finish = (dispatch?: string) =>
          tools.scheduled_run_finish(caller, { dispatch, nothing_to_report: true });
        assert.equal((yield* finish(sent.receipt)).outcome, "not_this_turn");
        sent.bind(turnId);
        assert.equal((yield* finish()).outcome, "not_this_turn");
        assert.equal((yield* finish(old.receipt)).outcome, "not_this_turn");
        assert.equal(
          yield* service.recordFinish({
            threadId: target,
            turnId,
            dispatchMessageId: messageId,
            participantId: AGENT_B,
            nothingToReport: true,
            summary: null,
          }),
          "not_this_turn",
        );
        assert.equal((yield* finish(sent.receipt)).outcome, "recorded");
        assert.equal((yield* computer.runs(follow.id))[0]?.finish?.followUpMessageId, messageId);
        yield* service.onTurnEnd({
          threadId: target,
          turnId,
          outcome: "completed",
          error: undefined,
          pendingMessageId: messageId,
        });
        assert.notEqual((yield* computer.runs(follow.id))[0]?.status, "nothing_to_report");
        yield* computer.turnCompletes(target, turnId);
        yield* service.tick;
        assert.equal((yield* computer.runs(follow.id))[0]?.status, "nothing_to_report");
        const after = (yield* computer.thread(target))!;
        assert.equal(after.scheduledAttention?.quiet, true);
        assert.equal(after.scheduledAttention?.previousTurnId, openerTurn);
        assert.equal(after.lastSeenAt, started.lastSeenAt);
        assert.equal((yield* finish(sent.receipt)).outcome, "already_ended");
      } finally {
        yield* mcpSessionRegistry.revoke(target, scope.generation);
      }
      assert.notEqual((yield* computer.thread(target))?.doneOverride?.state, "done");
    }),
  );

  for (const scenario of [
    "checkpoint",
    "capture error",
    "write error",
    "show page",
    "checkout edits",
    "file change without git",
    "command without git",
    "command with empty checkpoint",
    "MCP write without git",
    "MCP unknown without git",
    "Claude finish without git",
    "Codex finish without git",
    "compact finish without git",
    "OpenCode finish with progress without git",
    "unmatched MCP progress without git",
    "unclassified ACP operation without git",
    "unidentified dynamic call without git",
    "unrecognized OpenCode server without git",
    "Pi script without git",
    "OpenCode read without git",
    "OpenCode glob without git",
    "OpenCode tool_search without git",
    "Pi glob without git",
    "Pi tool_search without git",
    "unknown provider read without git",
    "Claude discovery without git",
    "Muse read without git",
    "generated image without git",
    "unknown image tool without git",
    "image read without git",
    "ACP read without git",
    "generic ACP finish without git",
    "compact mutation without git",
    "subagent without git",
    "subagent with empty checkpoint",
    "open Run card",
    "child approval",
    "awaiting child",
    "earlier child",
    "dismissed Run card",
    "unavailable diff",
    "trimmed history",
    "older clock",
    "earlier Run card",
    "capture first",
    "missing flush",
    "provider failure",
    "lost scheduled end",
    "lost end before user turn",
    "slow final capture",
    "unconfirmed slow final capture",
    "acknowledged without capture",
    "acknowledged but capture never queued",
    "stopped after acknowledgment",
    "run again",
    "checkpoint subscriber",
    "fallback",
    "late answer",
    "closing line",
    "answer before finish",
    "long answer",
    "answer on two lines",
    "question after finish",
    "two closing lines",
    "answer after more work",
    "answer after an earlier read ends",
    "answer after an approval",
    "closing line from Muse",
    "left running",
    "blocking input",
    "planning",
    "problems",
    "no acknowledgment",
    "stopped",
    "new message",
  ] as const) {
    it.effect(`continued task final visibility in an ordinary thread: ${scenario}`, () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock(AT);
        const service = yield* computer.boot();
        const threadId = ThreadId.make("ordinary");
        yield* computer.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-ordinary"),
          threadId,
          projectId: PROJECT,
          title: "Review",
          modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
          runtimeMode: "auto",
          interactionMode: scenario === "planning" ? "plan" : "default",
          branch: null,
          worktreePath: null,
          createdAt: AT,
        });
        const requestId = CommandRequestId.make("run-card");
        const openCard = (turnId: TurnId) =>
          computer.engine.dispatch({
            type: "thread.command-request.create",
            commandId: CommandId.make("ask-to-run"),
            threadId,
            request: {
              requestId,
              turnId,
              participantId: null,
              command: "pwd",
              reason: "Check the folder",
              dialect: "posix",
            },
            createdAt: AT,
          });
        const startChild = (callerTurnId: TurnId, mode: "ask" | "auto") =>
          computer.engine.dispatch({
            type: "thread.child.start",
            commandId: CommandId.make("start-child"),
            threadId,
            batchId: ChildRequestBatchId.make("batch"),
            from: { participantId: null },
            callerTurnId,
            mode,
            children: [
              {
                requestId: ChildRequestId.make("review"),
                childThreadId: ThreadId.make("reviewer"),
                childMessageId: MessageId.make("review-prompt"),
                launch: {
                  title: "Review",
                  prompt: "Check the result.",
                  modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
                  runtimeMode: "auto",
                  interactionMode: "default",
                  reportBack: true,
                  runSetup: false,
                  workspace: { kind: "project_folder" },
                },
              },
            ],
            createdAt: AT,
          });
        if (
          scenario === "older clock" ||
          scenario === "earlier Run card" ||
          scenario === "earlier child"
        ) {
          // The inbox uses the newest timestamp even if a later send had an older clock.
          for (const minute of scenario === "older clock" ? ["03", "01"] : ["03"]) {
            const prior = TurnId.make(`prior-${minute}`);
            yield* computer.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(`start-${minute}`),
              threadId,
              message: {
                messageId: MessageId.make(`message-${minute}`),
                role: "user",
                text: "Check the folder",
                attachments: [],
              },
              runtimeMode: "auto",
              interactionMode: "default",
              createdAt: `2026-10-19T09:${minute}:00.000Z`,
            });
            yield* computer.turnRuns(threadId, prior);
            if (scenario === "earlier Run card") yield* openCard(prior);
            if (scenario === "earlier child") yield* startChild(prior, "auto");
            yield* computer.turnCompletes(threadId, prior);
          }
        }
        const task = yield* service.create(
          draft({ target: { kind: "thread", threadId }, cadence: { kind: "manual" } }),
        );
        const run = yield* service.runNow({ id: task.id });
        const messageId = scheduledRunMessageId(task.id, run.slotUtc);
        yield* eventually(
          computer
            .thread(threadId)
            .pipe(
              Effect.map(
                (t) => t?.queuedFollowUps?.some((q) => q.messageId === messageId) === true,
              ),
            ),
          "queued",
        );
        if (scenario === "trimmed history") {
          yield* computer.sql`UPDATE projection_threads SET latest_user_message_at = '2026-10-19T09:00:00.000Z' WHERE thread_id = ${threadId}`;
        }
        yield* computer.engine.dispatch({
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make("drain"),
          threadId,
          messageId,
          createdAt: AT,
        });
        const slowCapture =
          scenario === "slow final capture" || scenario === "unconfirmed slow final capture";
        const turnId = TurnId.make(
          slowCapture || scenario === "acknowledged but capture never queued"
            ? scenario
            : "ordinary-check",
        );
        // Ingestion may provisionally announce a provider turn before sendTurn returns.
        yield* computer.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("early"),
          threadId,
          turnStartedBy: { provider: true },
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: CODEX,
            runtimeMode: "auto",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: AT,
          },
          createdAt: AT,
        });
        yield* computer.turnRuns(threadId, turnId);
        if (scenario === "acknowledged but capture never queued") {
          // Acceptance registers the turn before any final capture is scheduled.
          yield* Effect.acquireRelease(checkpointHandover.turnStarted(threadId, turnId), () =>
            checkpointHandover.finalCaptureFinished(threadId, turnId),
          );
        }
        const input = {
          threadId,
          turnId,
          dispatchMessageId: messageId,
          participantId: null,
          nothingToReport: true,
          summary: null,
        };
        if (scenario === "child approval" || scenario === "awaiting child") {
          yield* startChild(turnId, scenario === "child approval" ? "ask" : "auto");
        }
        if (
          scenario === "child approval" ||
          scenario === "awaiting child" ||
          scenario === "earlier child"
        ) {
          assert.equal(
            (yield* computer.thread(threadId))?.childRequests.open[0]?.status,
            scenario === "child approval" ? "awaiting_user" : "starting",
          );
        }
        if (scenario === "problems") {
          yield* service.recordFinish({
            ...input,
            problems: [{ kind: "tool_failure", detail: "Cannot check" }],
          });
        }
        const receipt = yield* service.recordFinish(input);
        assert.equal(receipt, scenario === "problems" ? "recorded_with_problems" : "recorded");
        if (scenario === "left running") {
          yield* computer.sql`UPDATE projection_thread_sessions SET left_running_tasks = '[{"kind":"command","description":"Start the dev server"}]' WHERE thread_id = ${threadId}`;
        }
        if (scenario === "blocking input") {
          yield* computer.sql`UPDATE projection_threads SET blocking_user_input_count = 1 WHERE thread_id = ${threadId}`;
        }
        if (scenario === "open Run card" || scenario === "dismissed Run card") {
          yield* openCard(turnId);
          if (scenario === "dismissed Run card") {
            yield* computer.engine.dispatch({
              type: "thread.command-request.dismiss",
              commandId: CommandId.make("skip"),
              threadId,
              requestId,
              dismissed: true,
              createdAt: AT,
            });
          }
        }
        // A delegated shell command can leave only the parent tool activity.
        const mcp = new Map<string, unknown>([
          ["MCP write without git", { toolName: "mcp__files__write_file" }],
          ["MCP unknown without git", {}],
          [
            "OpenCode finish with progress without git",
            {
              toolName: "threadlines_r_a1b2_scheduled_run_finish",
              server: "threadlines_room",
              tool: "scheduled_run_finish",
            },
          ],
          [
            "Claude finish without git",
            { toolName: "mcp__threadlines_room__scheduled_run_finish" },
          ],
          [
            "Codex finish without git",
            { item: { server: "threadlines_room", tool: "scheduled_run_finish" } },
          ],
          [
            "compact finish without git",
            {
              server: "threadlines_room",
              tool: "tool_call",
              arguments: { tool: "scheduled_run_finish" },
            },
          ],
          [
            "compact mutation without git",
            {
              server: "threadlines_room",
              tool: "tool_call",
              arguments: { tool: "schedule_create" },
            },
          ],
        ]).get(scenario);
        const image = new Map<string, unknown>([
          [
            "generated image without git",
            { item: { type: "imageGeneration", savedPath: "art.png" } },
          ],
          ["unknown image tool without git", { input: { filePath: "art.png" } }],
          ["image read without git", { item: { type: "imageView", path: "art.png" } }],
        ]).get(scenario);
        // A name recognized by one adapter can be an unknown operation in another.
        const named = new Map<string, [provider: string, toolName: string]>([
          ["unrecognized OpenCode server without git", ["opencode", "files_write"]],
          ["OpenCode read without git", ["opencode", "read"]],
          ["OpenCode glob without git", ["opencode", "glob"]],
          ["OpenCode tool_search without git", ["opencode", "tool_search"]],
          ["Pi script without git", ["pi", "codemode"]],
          ["Pi glob without git", ["pi", "glob"]],
          ["Pi tool_search without git", ["pi", "tool_search"]],
          ["unknown provider read without git", ["unknown", "read"]],
          ["Claude discovery without git", ["claudeAgent", "ToolSearch"]],
          ["Muse read without git", ["muse", "read_file"]],
        ]).get(scenario);
        if (named) {
          yield* computer.sql`UPDATE projection_thread_sessions SET provider_name = ${named[0]} WHERE thread_id = ${threadId}`;
        }
        const dynamic = named
          ? { toolName: named[1] }
          : new Map<string, unknown>([
              [
                "unclassified ACP operation without git",
                { toolCallId: "call", rawInput: { path: "note.md", text: "changed" } },
              ],
              ["ACP read without git", { toolCallId: "call", kind: "read" }],
              ["generic ACP finish without git", { toolCallId: "call", kind: "read" }],
              ["unidentified dynamic call without git", {}],
            ]).get(scenario);
        const itemType = image
          ? "image_view"
          : dynamic
            ? "dynamic_tool_call"
            : mcp
              ? "mcp_tool_call"
              : new Map([
                  ["file change without git", "file_change"],
                  ["command without git", "command_execution"],
                  ["command with empty checkpoint", "command_execution"],
                  ["subagent without git", "collab_agent_tool_call"],
                  ["subagent with empty checkpoint", "collab_agent_tool_call"],
                ]).get(scenario);
        if (
          scenario === "OpenCode finish with progress without git" ||
          scenario === "unmatched MCP progress without git"
        ) {
          yield* computer.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("progress"),
            threadId,
            activity: {
              id: EventId.make("progress"),
              tone: "tool",
              kind: "tool.progress",
              summary: "Running",
              payload: { itemType: "mcp_tool_call", toolCallId: "call" },
              turnId,
              createdAt: AT,
            },
            createdAt: AT,
          });
        }
        if (itemType) {
          yield* computer.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("tool-activity"),
            threadId,
            activity: {
              id: EventId.make("activity"),
              tone: "tool",
              kind: "tool.completed",
              summary: "Tool ran",
              payload: {
                itemType,
                ...(mcp || dynamic || image
                  ? { toolCallId: "call", data: mcp ?? dynamic ?? image }
                  : {}),
              },
              turnId,
              createdAt: AT,
            },
            createdAt: AT,
          });
        }
        if (scenario === "ACP read without git" || scenario === "generic ACP finish without git") {
          // An ACP provider can report even our finish as an anonymous operation.
          // Without a verified diff its title and arguments cannot rule out a write.
          const generic = scenario === "generic ACP finish without git";
          yield* computer.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("finish-activity"),
            threadId,
            activity: {
              id: EventId.make("finish-activity"),
              tone: "tool",
              kind: "tool.completed",
              summary: "scheduled_run_finish",
              payload: {
                itemType: generic ? "dynamic_tool_call" : "mcp_tool_call",
                toolCallId: "finish",
                data: generic
                  ? { toolCallId: "finish", kind: "other", rawInput: { nothing_to_report: true } }
                  : { server: "threadlines_room", tool: "scheduled_run_finish" },
              },
              turnId,
              createdAt: AT,
            },
            createdAt: AT,
          });
        }
        const recordedAt = (yield* computer.runs(task.id))[0]!.finish!.recordedAt!;
        const fromFinish = (millis: number) =>
          DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(recordedAt), { milliseconds: millis }),
          );
        const line = "Nothing new, and the result is recorded.";
        const replies = new Map<string, ReadonlyArray<[text: string, millis: number]>>([
          ["closing line", [[line, 20]]],
          ["answer before finish", [[line, -20]]],
          ["long answer", [["The release notes changed. ".repeat(20), 20]]],
          ["answer on two lines", [["Two reviews arrived:\n- Fix the title", 20]]],
          ["question after finish", [["Should I keep checking?", 20]]],
          [
            "two closing lines",
            [
              [line, 20],
              ["Done.", 30],
            ],
          ],
          ["answer after more work", [["The build failed.", 20]]],
          ["answer after an earlier read ends", [["The build failed.", 20]]],
          ["answer after an approval", [[line, 20]]],
          // Muse can deliver earlier text late, with a new timestamp.
          ["closing line from Muse", [[line, 20]]],
        ]).get(scenario);
        if (replies) {
          // The finish call settles just after it is recorded, before any sign-off.
          const tools: Array<[tool: string, millis: number]> = [["scheduled_run_finish", 10]];
          if (scenario === "answer after more work") tools.push(["app_guide", 10]);
          if (scenario === "answer after an earlier read ends")
            tools.push(["app_guide", -10], ["app_guide", 10]);
          if (scenario === "closing line from Muse")
            yield* computer.sql`UPDATE projection_thread_sessions SET provider_name = 'muse' WHERE thread_id = ${threadId}`;
          if (scenario === "answer after an approval") {
            for (const kind of ["approval.requested", "approval.resolved"]) {
              yield* computer.engine.dispatch({
                type: "thread.activity.append",
                commandId: CommandId.make(kind),
                threadId,
                activity: {
                  id: EventId.make(kind),
                  tone: "approval",
                  kind,
                  summary: "Read the folder",
                  payload: { requestId: "approval", requestKind: "file-read" },
                  turnId,
                  createdAt: fromFinish(-10),
                },
                createdAt: fromFinish(-10),
              });
            }
          }
          for (const [tool, millis] of tools) {
            yield* computer.engine.dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make(`after-${tool}-${millis}`),
              threadId,
              activity: {
                id: EventId.make(`after-${tool}-${millis}`),
                tone: "tool",
                kind: "tool.completed",
                summary: "Tool ran",
                payload: {
                  itemType: "mcp_tool_call",
                  toolCallId: tool,
                  data: { toolName: `mcp__threadlines_room__${tool}` },
                },
                turnId,
                createdAt: fromFinish(millis),
              },
              createdAt: fromFinish(millis),
            });
          }
          for (const [index, [delta, millis]] of replies.entries()) {
            const reply = {
              threadId,
              turnId,
              messageId: MessageId.make(`reply-${index}`),
              createdAt: fromFinish(millis),
            };
            yield* computer.engine.dispatch({
              ...reply,
              type: "thread.message.assistant.delta",
              commandId: CommandId.make(`reply-${index}`),
              delta,
            });
            yield* computer.engine.dispatch({
              ...reply,
              type: "thread.message.assistant.complete",
              commandId: CommandId.make(`reply-${index}-end`),
              completesTurn: false,
            });
          }
        }
        if (scenario === "late answer") {
          yield* computer.engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("answer"),
            threadId,
            turnId,
            messageId: MessageId.make("reply"),
            delta: "Please review.",
            createdAt: AT,
          });
        }
        if (scenario === "new message") {
          yield* computer.engine.dispatch({
            type: "thread.follow-up.submit",
            commandId: CommandId.make("steer"),
            threadId,
            turnId,
            message: {
              messageId: MessageId.make("person"),
              role: "user",
              text: "One more question",
              attachments: [],
            },
            delivery: "steer",
            createdAt: AT,
          });
        }
        const checkpoint = [
          "checkpoint",
          "command with empty checkpoint",
          "subagent with empty checkpoint",
          "open Run card",
          "child approval",
          "awaiting child",
          "dismissed Run card",
          "checkpoint subscriber",
          "capture first",
          "missing flush",
          "slow final capture",
          "run again",
          "capture error",
        ].includes(scenario);
        if (scenario === "checkpoint subscriber") yield* service.start();
        let captured = false;
        if (scenario === "capture first" || scenario === "missing flush") {
          yield* Effect.forkScoped(
            service.beforeCaptureEnd(threadId, turnId).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  captured = true;
                }),
              ),
            ),
          );
          yield* TestClock.adjust("1 millis");
          assert.isFalse(captured);
          if (scenario === "missing flush") yield* TestClock.adjust("3 seconds");
        }
        if (
          scenario !== "no acknowledgment" &&
          scenario !== "missing flush" &&
          scenario !== "provider failure" &&
          scenario !== "unconfirmed slow final capture" &&
          scenario !== "lost scheduled end" &&
          scenario !== "lost end before user turn"
        ) {
          yield* service.onTurnEnd({
            threadId,
            turnId,
            pendingMessageId: messageId,
            outcome: scenario === "stopped" ? "interrupted" : "completed",
            error: undefined,
          });
        }
        if (scenario === "capture first" || scenario === "missing flush")
          yield* eventually(
            Effect.sync(() => captured),
            "bounded wait for the ingestion result",
          );
        if (scenario === "trimmed history") {
          assert.equal(
            (yield* computer.thread(threadId))?.scheduledAttention?.previousUserMessageAt,
            "2026-10-19T09:00:00.000Z",
          );
        }
        if (scenario === "show page") {
          yield* computer.sql`INSERT INTO projection_thread_pages
            (thread_id,page_id,turn_id,version_id,version,title,kind,height,created_at,updated_at)
            VALUES (${threadId},'page',${turnId},'version',1,'Result','html',140,${AT},${AT})`;
        }
        if (scenario === "write error") {
          yield* computer.sql`CREATE TRIGGER refuse_quiet BEFORE UPDATE OF finish_json ON scheduled_runs
            WHEN json_type(NEW.finish_json, '$.quietConfirmed') = 'true'
            BEGIN SELECT RAISE(ABORT, 'quiet recording unavailable'); END`;
        }
        const lostEnd =
          scenario === "lost scheduled end" ||
          scenario === "lost end before user turn" ||
          scenario === "acknowledged without capture" ||
          scenario === "acknowledged but capture never queued" ||
          scenario === "stopped after acknowledgment";
        if (lostEnd || slowCapture) {
          yield* computer.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("idle-without-end"),
            threadId,
            session: {
              threadId,
              status: "ready",
              providerName: "codex",
              providerInstanceId: CODEX,
              runtimeMode: "auto",
              activeTurnId: null,
              lastError: null,
              updatedAt: AT,
            },
            createdAt: AT,
          });
          if (slowCapture) {
            yield* Effect.acquireRelease(checkpointHandover.finalCaptureDue(threadId, turnId), () =>
              checkpointHandover.finalCaptureFinished(threadId, turnId),
            );
          }
          if (scenario === "stopped after acknowledgment") {
            yield* computer.engine.dispatch({
              type: "thread.turn.interrupt",
              commandId: CommandId.make("stop-before-capture"),
              threadId,
              createdAt: AT,
            });
          }
          if (scenario === "lost end before user turn") {
            yield* computer.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("later-send"),
              threadId,
              message: {
                messageId: MessageId.make("next-message"),
                role: "user",
                text: "Another question",
                attachments: [],
              },
              runtimeMode: "auto",
              interactionMode: "default",
              createdAt: AT,
            });
            yield* computer.turnRuns(threadId, TurnId.make("later-turn"));
          }
          yield* TestClock.adjust("119 seconds");
          yield* service.tick;
          assert.equal((yield* computer.runs(task.id))[0]?.status, "started");
          yield* TestClock.adjust("1 second");
          if (slowCapture) {
            yield* service.tick;
            assert.equal((yield* computer.runs(task.id))[0]?.status, "started");
            assert.equal((yield* computer.thread(threadId))?.latestTurn?.state, "running");
          }
        }
        if (
          checkpoint ||
          scenario === "unconfirmed slow final capture" ||
          scenario === "checkout edits" ||
          scenario === "unavailable diff" ||
          scenario === "provider failure"
        ) {
          yield* computer.engine.dispatch({
            type: "thread.turn.diff.complete",
            commandId: CommandId.make("capture"),
            ...(scenario === "unavailable diff" ? {} : { confirmedEmptyDiff: true as const }),
            threadId,
            turnId,
            checkpointRef: CheckpointRef.make("refs/threadlines/checkpoints/ordinary/turn/1"),
            checkpointTurnCount: 1,
            completesTurn: true,
            status:
              scenario === "capture error" || scenario === "provider failure" ? "error" : "ready",
            files:
              scenario === "checkout edits"
                ? [{ path: "example.md", kind: "modified", additions: 1, deletions: 0 }]
                : [],
            createdAt: AT,
            completedAt: AT,
          });
        } else if (!lostEnd) {
          yield* computer.engine.dispatch({
            type: "thread.turn.complete",
            commandId: CommandId.make("end"),
            threadId,
            turnId,
            ...(scenario === "fallback" ? { checkpointFallback: true as const } : {}),
            state: scenario === "stopped" ? "interrupted" : "completed",
            createdAt: AT,
            completedAt: AT,
          });
        }
        if (scenario === "provider failure") {
          // A manual request between capture and a failed provider end must not
          // settle the original run early and discard the actual failure reason.
          yield* TestClock.adjust("10 millis");
          assert.equal((yield* service.runNow({ id: task.id })).status, "skipped");
          yield* service.onTurnEnd({
            threadId,
            turnId,
            pendingMessageId: messageId,
            outcome: "failed",
            error: "Fixture provider error.",
          });
          assert.equal((yield* computer.runs(task.id))[0]?.reason, "Fixture provider error.");
        } else if (scenario === "run again") {
          yield* TestClock.adjust("10 millis");
          assert.equal((yield* service.runNow({ id: task.id })).status, "launching");
        } else if (scenario === "checkpoint subscriber") {
          yield* eventually(
            computer
              .runs(task.id)
              .pipe(Effect.map((rows) => rows[0]?.status === "nothing_to_report")),
            "settlement on final capture, without a scheduler tick",
          );
        } else {
          yield* service.tick;
        }
        const after = (yield* computer.thread(threadId))!;
        if (scenario === "older clock") {
          assert.equal(after.scheduledAttention?.previousUserMessageAt, "2026-10-19T09:03:00.000Z");
        }
        if (scenario === "acknowledged but capture never queued") {
          assert.equal(after.latestTurn?.state, "completed");
          assert.isUndefined(after.scheduledAttention);
        }
        if (scenario === "lost scheduled end") {
          assert.equal(after.latestTurn?.state, "error");
          assert.isUndefined(after.scheduledAttention);
        }
        if (scenario === "lost end before user turn") {
          assert.equal(after.latestTurn?.turnId, "later-turn");
          assert.equal(after.latestTurn?.state, "running");
        }
        const quiet =
          scenario === "trimmed history" ||
          scenario === "older clock" ||
          scenario === "Claude finish without git" ||
          scenario === "Codex finish without git" ||
          scenario === "compact finish without git" ||
          scenario === "OpenCode finish with progress without git" ||
          scenario === "OpenCode read without git" ||
          scenario === "OpenCode glob without git" ||
          scenario === "Pi tool_search without git" ||
          scenario === "Claude discovery without git" ||
          scenario === "Muse read without git" ||
          scenario === "image read without git" ||
          scenario === "ACP read without git" ||
          scenario === "closing line" ||
          (checkpoint &&
            scenario !== "open Run card" &&
            scenario !== "child approval" &&
            scenario !== "awaiting child" &&
            scenario !== "capture error" &&
            scenario !== "missing flush");
        assert.equal(after.scheduledAttention?.quiet === true, quiet);
        assert.equal(
          (yield* computer.runs(task.id))[0]?.status,
          quiet
            ? "nothing_to_report"
            : scenario === "stopped" || scenario === "stopped after acknowledgment"
              ? "interrupted"
              : scenario === "capture error" ||
                  scenario === "provider failure" ||
                  scenario === "lost scheduled end" ||
                  scenario === "lost end before user turn"
                ? "failed"
                : "finished",
        );
        assert.notEqual(after.doneOverride?.state, "done");
      }),
    );
  }

  /** A thread to continue (a run of an opener task), its first turn done, with agent B in its room. */
  const roomToContinue = (
    computer: Effect.Success<typeof makeComputer>,
    service: Effect.Success<ReturnType<Effect.Success<typeof makeComputer>["boot"]>>,
  ) =>
    Effect.gen(function* () {
      const opener = yield* service.create(draft({ name: "Opener", cadence: { kind: "manual" } }));
      const opened = yield* service.runNow({ id: opener.id });
      const target = scheduledRunThreadId(opener.id, opened.slotUtc);
      yield* eventually(
        computer.thread(target).pipe(Effect.map((thread) => thread !== undefined)),
        "the thread exists",
      );
      const openerTurn = TurnId.make("opener-turn");
      yield* computer.turnRuns(target, openerTurn);
      yield* computer.turnCompletes(target, openerTurn);
      yield* computer.engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("add-agent-b"),
        threadId: target,
        participant: {
          id: AGENT_B,
          handle: "sol",
          modelSelection: { instanceId: CODEX, model: "gpt-6-sol" },
        },
        createdAt: AT,
      });
      return target;
    });

  /** Who holds the thread's session: `participantId` (null for its own agent), working or not. */
  const sessionHeldBy = (
    computer: Effect.Success<typeof makeComputer>,
    threadId: ThreadId,
    participantId: ThreadParticipantId | null,
    activeTurnId: TurnId | null,
  ) =>
    computer.engine.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`session:${participantId ?? "own"}:${activeTurnId ?? "idle"}`),
      threadId,
      session: {
        threadId,
        status: activeTurnId === null ? "ready" : "running",
        providerName: "codex",
        providerInstanceId: CODEX,
        runtimeMode: "auto",
        activeTurnId,
        lastError: null,
        participantId,
        updatedAt: AT,
      },
      createdAt: AT,
    });

  it.effect("Stop frees the slot of a queued check so its next run can launch", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock(AT);
      const service = yield* computer.boot();
      const threadId = yield* roomToContinue(computer, service);
      const turnId = TurnId.make("busy-turn");
      yield* sessionHeldBy(computer, threadId, null, turnId);
      const task = yield* service.create(
        draft({ cadence: { kind: "manual" }, target: { kind: "thread", threadId } }),
      );
      yield* service.runNow({ id: task.id });
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "queued")),
        "the check waits behind the running turn",
      );

      yield* computer.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("stop-with-check-queued"),
        threadId,
        turnId,
        createdAt: AT,
      });
      yield* service.tick;

      assert.deepEqual((yield* computer.thread(threadId))?.queuedFollowUps ?? [], []);
      assert.equal((yield* computer.runs(task.id))[0]?.status, "interrupted");
      yield* TestClock.adjust("1 second");
      assert.equal((yield* service.runNow({ id: task.id })).status, "launching");
    }),
  );

  it.effect("a run for the thread's own agent goes to it, even while a room agent works", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const target = yield* roomToContinue(computer, service);
      // Agent B holds the session when the run fires.
      yield* sessionHeldBy(computer, target, AGENT_B, TurnId.make("b-turn"));
      const task = yield* service.create(
        draft({
          name: "Own agent",
          cadence: { kind: "manual" },
          target: { kind: "thread", threadId: target },
        }),
      );
      const run = yield* service.runNow({ id: task.id });
      const messageId = scheduledRunMessageId(task.id, run.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "queued")),
        "the run was queued",
      );
      const queued = ((yield* computer.thread(target))!.queuedFollowUps ?? []).find(
        (entry) => entry.messageId === messageId,
      );
      assert.equal(queued?.participantId ?? null, null);

      // B finishes; the run's turn starts with the thread's own agent.
      yield* sessionHeldBy(computer, target, AGENT_B, null);
      yield* computer.engine.dispatch({
        type: "thread.follow-up.send-queued",
        commandId: CommandId.make("send-own-agent-run"),
        threadId: target,
        messageId,
        createdAt: "2026-10-20T08:01:00.000Z",
      });
      const request = (yield* computer.events).find(
        (event) =>
          event.type === "thread.turn-start-requested" && event.payload.messageId === messageId,
      );
      assert.equal(request?.type, "thread.turn-start-requested");
      if (request?.type === "thread.turn-start-requested") {
        assert.equal(request.payload.participantId ?? null, null);
      }
    }),
  );

  it.effect("a run for a room agent that leaves is taken back and fails, never handed on", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const target = yield* roomToContinue(computer, service);
      // The thread's own agent works while B's run waits behind it.
      yield* sessionHeldBy(computer, target, null, TurnId.make("own-turn"));
      const task = yield* service.create(
        draft({
          name: "For B",
          cadence: { kind: "manual" },
          target: { kind: "thread", threadId: target, participantId: AGENT_B },
        }),
      );
      const run = yield* service.runNow({ id: task.id });
      const messageId = scheduledRunMessageId(task.id, run.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "queued")),
        "the run was queued",
      );
      yield* sessionHeldBy(computer, target, null, null);
      yield* computer.engine.dispatch({
        type: "thread.participant.remove",
        commandId: CommandId.make("remove-agent-b"),
        threadId: target,
        participantId: AGENT_B,
        createdAt: "2026-10-20T08:01:00.000Z",
      });
      const after = (yield* computer.thread(target))!;
      assert.isFalse((after.queuedFollowUps ?? []).some((entry) => entry.messageId === messageId));
      assert.isFalse(after.messages.some((message) => message.id === messageId));
      yield* service.tick;
      const ended = (yield* computer.runs(task.id))[0];
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.reason, "Its agent left the thread.");

      // A later run for it is refused before it is sent.
      yield* setClock("2026-10-20T08:02:00.000Z");
      const later = yield* service.runNow({ id: task.id });
      yield* eventually(
        computer
          .runs(task.id)
          .pipe(
            Effect.map((rows) =>
              rows.some((row) => row.slotUtc === later.slotUtc && row.status === "failed"),
            ),
          ),
        "the later run was refused",
      );
      const refused = (yield* computer.runs(task.id)).find((row) => row.slotUtc === later.slotUtc);
      assert.equal(refused?.reason, "Its agent left the thread.");

      // One that slipped into the queue as B left is taken back when it
      // comes up, not handed to the thread's own agent.
      const raced = MessageId.make("raced-scheduled-message");
      yield* computer.engine.dispatch({
        type: "thread.follow-up.submit",
        commandId: CommandId.make("raced-submit"),
        threadId: target,
        turnId: TurnId.make("raced-turn"),
        message: { messageId: raced, role: "user", text: "For B.", attachments: [] },
        delivery: "queue",
        participantId: AGENT_B,
        scheduledTaskId: task.id,
        createdAt: "2026-10-20T08:03:00.000Z",
      });
      yield* computer.engine.dispatch({
        type: "thread.follow-up.send-queued",
        commandId: CommandId.make("raced-send"),
        threadId: target,
        messageId: raced,
        createdAt: "2026-10-20T08:03:10.000Z",
      });
      const unqueued = (yield* computer.events).find(
        (event) => event.type === "thread.follow-up-unqueued" && event.payload.messageId === raced,
      );
      assert.equal(
        unqueued?.type === "thread.follow-up-unqueued" ? unqueued.payload.reason : null,
        "cancelled",
      );
      assert.isFalse((yield* computer.thread(target))!.messages.some((m) => m.id === raced));
      assert.isFalse(
        (yield* computer.events).some(
          (event) =>
            event.type === "thread.turn-start-requested" &&
            event.payload.threadId === target &&
            event.payload.participantId === null &&
            (event.payload.messageId === messageId ||
              event.payload.messageId === scheduledRunMessageId(task.id, later.slotUtc)),
        ),
      );
    }),
  );

  it.effect("a task whose room agent left stops until it is pointed at another agent", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const target = yield* roomToContinue(computer, service);
      const task = yield* service.create(
        draft({
          name: "Hourly for B",
          cadence: { kind: "hourly", minute: 0 },
          target: { kind: "thread", threadId: target, participantId: AGENT_B },
        }),
      );
      // The 9:00 run waits behind the thread's own agent, then B leaves.
      yield* sessionHeldBy(computer, target, null, TurnId.make("own-turn"));
      yield* setClock("2026-10-20T09:00:05.000Z");
      yield* service.tick;
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "queued")),
        "the 9:00 run was queued",
      );
      yield* sessionHeldBy(computer, target, null, null);
      yield* computer.engine.dispatch({
        type: "thread.participant.remove",
        commandId: CommandId.make("remove-agent-b"),
        threadId: target,
        participantId: AGENT_B,
        createdAt: "2026-10-20T09:00:30.000Z",
      });
      yield* service.tick;
      assert.equal((yield* computer.runs(task.id))[0]?.reason, "Its agent left the thread.");
      const stopped = yield* service.getTask(task.id);
      assert.equal(stopped?.status, "error");
      assert.equal(
        stopped?.error,
        "Its agent left the thread. Pick another agent or remove the task.",
      );
      assert.equal(stopped?.nextRunAt, null);

      // It stops firing.
      yield* setClock("2026-10-20T10:00:05.000Z");
      yield* service.tick;
      assert.equal((yield* computer.runs(task.id)).length, 1);

      // An agent can't start it again into the same agent, even with agents
      // on auto, and anything else it asks of the stopped task is the user's call.
      const agentAsks = (
        requestId: string,
        input: { readonly name?: string; readonly status?: "paused" },
      ) =>
        service.propose({
          requestId,
          threadId: target,
          participantId: null,
          mode: Effect.succeed("auto"),
          callerRuntimeMode: "full-access",
          change: { kind: "update", input: { id: task.id, ...input } },
        });
      const renamed = yield* agentAsks("rename", { name: "Renamed" }).pipe(Effect.flip);
      assert.equal(
        renamed.message,
        "Its agent left the thread. Pick another agent or remove the task.",
      );
      assert.equal((yield* agentAsks("pause", { status: "paused" })).outcome, "asked_user");
      assert.equal((yield* service.getTask(task.id))?.status, "error");

      // Nor can the user save it pointed at the agent that left; pointing it
      // at the thread's own agent starts it again.
      const sameAgent = yield* service
        .update({
          id: task.id,
          target: { kind: "thread", threadId: target, participantId: AGENT_B },
        })
        .pipe(Effect.flip);
      assert.include(sameAgent.message, "Its agent left the thread.");
      const repointed = yield* service.update({
        id: task.id,
        target: { kind: "thread", threadId: target },
      });
      assert.equal(repointed.status, "active");
      assert.equal(repointed.error, null);
      assert.equal(repointed.nextRunAt, "2026-10-20T11:00:00.000Z");
    }),
  );

  it.effect("a launch cut off between stages resumes after a restart and makes one thread", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      // The first process dies after its workspace is ready, just before the
      // start that makes the thread.
      let reachedStart = false;
      const dying = yield* computer.boot({
        bootstrap: {
          startChild: (input) =>
            computer.bootstrap.startChild({
              ...input,
              checkpoint: (stage) =>
                stage === "turn"
                  ? Effect.sync(() => {
                      reachedStart = true;
                    }).pipe(Effect.andThen(Effect.interrupt))
                  : (input.checkpoint?.(stage) ?? Effect.succeed(true)),
            }),
        },
      });
      const task = yield* dying.create(draft({ cadence: { kind: "manual" } }));
      const run = yield* dying.runNow({ id: task.id });
      const threadId = scheduledRunThreadId(task.id, run.slotUtc);
      yield* eventually(
        Effect.sync(() => reachedStart),
        "the launch got as far as its start",
      );
      // No half-made thread is left behind.
      assert.isUndefined(yield* computer.thread(threadId));
      assert.equal((yield* computer.runs(task.id))[0]?.status, "launching");

      const restarted = yield* computer.boot();
      yield* restarted.tick;
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the resumed run started",
      );
      const events = yield* computer.events;
      const forThread = (type: string) =>
        events.filter(
          (event) =>
            event.type === type &&
            "threadId" in event.payload &&
            event.payload.threadId === threadId,
        ).length;
      assert.equal(forThread("thread.created"), 1);
      assert.equal(forThread("thread.turn-start-requested"), 1);
    }),
  );

  it.effect(
    "after a restart, a run whose turn was cut off is interrupted, and an ended one finished",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const before = yield* computer.boot();
        const cut = yield* before.create(draft({ name: "Cut", cadence: { kind: "manual" } }));
        const done = yield* before.create(draft({ name: "Done", cadence: { kind: "manual" } }));
        const cutRun = yield* before.runNow({ id: cut.id });
        yield* setClock("2026-10-20T08:00:01.000Z");
        const doneRun = yield* before.runNow({ id: done.id });
        yield* eventually(
          Effect.all([computer.runs(cut.id), computer.runs(done.id)]).pipe(
            Effect.map(([a, b]) => a[0]?.status === "started" && b[0]?.status === "started"),
          ),
          "both runs started",
        );
        const cutThread = scheduledRunThreadId(cut.id, cutRun.slotUtc);
        const doneThread = scheduledRunThreadId(done.id, doneRun.slotUtc);
        yield* computer.turnRuns(cutThread, TurnId.make("cut-turn"));
        yield* computer.turnRuns(doneThread, TurnId.make("done-turn"));
        // The process stops: one turn had ended, the other was cut off (the
        // provider reactor marks a session the restart left as interrupted).
        yield* computer.turnCompletes(doneThread, TurnId.make("done-turn"));
        yield* computer.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cut-session-interrupted"),
          threadId: cutThread,
          session: {
            threadId: cutThread,
            status: "interrupted",
            providerName: "codex",
            providerInstanceId: CODEX,
            runtimeMode: "auto",
            activeTurnId: null,
            lastError: null,
            updatedAt: AT,
          },
          createdAt: AT,
        });

        const after = yield* computer.boot();
        yield* after.tick;
        assert.equal((yield* computer.runs(cut.id))[0]?.status, "interrupted");
        assert.equal((yield* computer.runs(done.id))[0]?.status, "finished");
      }),
  );

  it.effect("a run for a thread whose cut turn isn't dealt with yet launches after that", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const before = yield* computer.boot();
      const opener = yield* before.create(draft({ name: "Opener", cadence: { kind: "manual" } }));
      const opened = yield* before.runNow({ id: opener.id });
      const target = scheduledRunThreadId(opener.id, opened.slotUtc);
      yield* eventually(
        computer.thread(target).pipe(Effect.map((thread) => thread !== undefined)),
        "the thread exists",
      );
      const follow = yield* before.create(
        draft({
          name: "Follow-up",
          cadence: { kind: "manual" },
          target: { kind: "thread", threadId: target },
        }),
      );
      const status = computer.runs(follow.id).pipe(Effect.map((rows) => rows[0]?.status));
      const queued = computer
        .thread(target)
        .pipe(Effect.map((thread) => (thread?.queuedFollowUps ?? []).map((q) => q.messageId)));

      let waiting = true;
      yield* before.waitForThreads((threadId) => waiting && threadId === target);
      const run = yield* before.runNow({ id: follow.id });
      yield* wallClockSleep(50);
      assert.equal(yield* status, "launching");

      // Nor is it lost when the server stops again before that.
      const after = yield* computer.boot();
      yield* after.waitForThreads((threadId) => waiting && threadId === target);
      yield* after.tick;
      yield* wallClockSleep(50);
      assert.equal(yield* status, "launching");
      assert.deepEqual(yield* queued, []);

      waiting = false;
      yield* after.tick;
      yield* eventually(status.pipe(Effect.map((now) => now === "queued")), "the run was sent");
      assert.deepEqual(yield* queued, [scheduledRunMessageId(follow.id, run.slotUtc)]);
    }),
  );

  for (const { left, launching, continues, overtaken, unwritable } of [
    { left: "started", launching: false, continues: true },
    { left: "still marked launching", launching: true, continues: true },
    { left: "started, when nothing continues it", launching: false, continues: false },
    {
      left: "started, when the user wrote first",
      launching: false,
      continues: true,
      overtaken: true,
    },
    {
      left: "started, when that can't be stored at first",
      launching: false,
      continues: true,
      unwritable: true,
    },
  ]) {
    it.effect(`after a restart, a run goes on with the turn that continues it, left ${left}`, () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const before = yield* computer.boot(
          launching
            ? {
                bootstrap: {
                  startChild: (input) =>
                    computer.bootstrap.startChild(input).pipe(Effect.andThen(Effect.interrupt)),
                },
              }
            : {},
        );
        const task = yield* before.create(draft({ cadence: { kind: "manual" } }));
        const run = yield* before.runNow({ id: task.id });
        const threadId = scheduledRunThreadId(task.id, run.slotUtc);
        const messageId = scheduledRunMessageId(task.id, run.slotUtc);
        yield* eventually(
          computer
            .thread(threadId)
            .pipe(
              Effect.map((detail) => detail?.messages.some((m) => m.id === messageId) === true),
            ),
          "the run's message was delivered",
        );
        if (!launching) {
          yield* eventually(
            computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
            "the run started",
          );
        }
        const cutTurn = TurnId.make("cut-turn");
        yield* computer.turnRuns(threadId, cutTurn);
        yield* computer.repo.recordRunFinish({
          threadId,
          messageId,
          participantId: null,
          taskId: task.id,
          slotUtc: run.slotUtc,
          turnId: cutTurn,
          nothingToReport: true,
          summary: null,
          now: AT,
        });
        yield* computer.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cut-session-interrupted"),
          threadId,
          session: {
            threadId,
            status: "interrupted",
            providerName: "codex",
            providerInstanceId: CODEX,
            runtimeMode: "auto",
            activeTurnId: null,
            lastError: null,
            updatedAt: AT,
          },
          createdAt: AT,
        });

        const after = yield* computer.boot();
        assert.isNull(
          yield* after.holdCutRun({ threadId, messageIds: [MessageId.make("another-turn")] }),
        );
        assert.equal(yield* after.holdCutRun({ threadId, messageIds: [messageId] }), task.id);
        yield* after.tick;
        assert.equal(
          (yield* computer.runs(task.id))[0]?.status,
          launching ? "launching" : "started",
        );
        const continuedWith = continues ? MessageId.make("restart-continue") : null;
        yield* computer.engine.dispatch({
          type: "thread.restart.continue",
          commandId: CommandId.make("restart-continue"),
          threadId,
          turnId: cutTurn,
          turnMessageId: messageId,
          scheduledTaskId: task.id,
          participantId: null,
          waitingOnUser: false,
          continueAfterRestart: continues,
          messageId: MessageId.make("restart-continue"),
          activityId: EventId.make("restart-note"),
          createdAt: AT,
        });
        if (overtaken && continuedWith !== null) {
          yield* computer.engine.dispatch({
            type: "thread.continue-at-reset.skip",
            commandId: CommandId.make("restart-continue-overtaken"),
            threadId,
            messageId: continuedWith,
            createdAt: AT,
          });
        }
        if (unwritable) {
          yield* computer.sql`
            CREATE TRIGGER refuse_continue BEFORE UPDATE OF message_id ON scheduled_runs
            BEGIN SELECT RAISE(ABORT, 'disk full'); END
          `;
        }
        yield* after.cutRunDealtWith({ threadId, turnId: cutTurn, continuedWith });
        yield* after.tick;
        if (unwritable) {
          // Its cut turn doesn't end it meanwhile.
          assert.equal((yield* computer.runs(task.id))[0]?.status, "started");
          yield* computer.sql`DROP TRIGGER refuse_continue`;
          yield* after.tick;
        }
        const settled = (yield* computer.runs(task.id))[0];
        if (continuedWith === null || overtaken) {
          assert.equal(settled?.status, "interrupted");
          assert.equal(settled?.reason, "A restart cut its turn off.");
          return;
        }
        assert.equal(settled?.status, "started");
        // What the turn that was cut off said doesn't speak for this one.
        assert.isFalse(yield* after.nothingToReport(threadId, continuedWith));
        // A sweep that read the run before that can't end it with the cut turn.
        assert.isFalse(
          yield* computer.repo.updateRun({
            taskId: task.id,
            slotUtc: run.slotUtc,
            from: ["started"],
            fromMessageId: messageId,
            status: "interrupted",
            now: AT,
          }),
        );

        // The continued turn can finish the run, and its end files it away.
        const turnId = TurnId.make("continued-turn");
        yield* computer.turnRuns(threadId, turnId);
        assert.equal(
          yield* after.recordFinish({ threadId, turnId, nothingToReport: true, summary: null }),
          "recorded",
        );
        yield* computer.turnCompletes(threadId, turnId);
        yield* after.onTurnEnd({
          threadId,
          turnId,
          outcome: "completed",
          error: undefined,
          pendingMessageId: continuedWith,
        });
        assert.equal((yield* computer.runs(task.id))[0]?.status, "nothing_to_report");
        assert.equal((yield* computer.thread(threadId))?.doneOverride?.state, "done");
        const started = (yield* computer.events).filter(
          (event) => event.type === "thread.turn-start-requested",
        );
        assert.equal(started.length, 2);
      }),
    );
  }

  it.effect("after a restart, a run that ended unseen never makes the overdue slot skip", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const before = yield* computer.boot();
      const task = yield* before.create(draft({ cadence: { kind: "hourly", minute: 0 } }));
      yield* setClock("2026-10-20T09:00:05.000Z");
      yield* before.tick;
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the 9:00 run started",
      );
      const thread = scheduledRunThreadId(task.id, "2026-10-20T09:00:00.000Z");
      // Its turn ended, then the process stopped before it heard so.
      yield* computer.turnRuns(thread, TurnId.make("nine-turn"));
      yield* computer.turnCompletes(thread, TurnId.make("nine-turn"));

      // Back after 10:00: the 9:00 run is settled first, so 10:00 runs.
      yield* setClock("2026-10-20T10:00:30.000Z");
      const after = yield* computer.boot();
      yield* after.tick;
      assert.deepEqual(
        (yield* computer.runs(task.id)).map((row) => [row.slotUtc, row.status === "skipped"]),
        [
          ["2026-10-20T09:00:00.000Z", false],
          ["2026-10-20T10:00:00.000Z", false],
        ],
      );
    }),
  );

  it.effect(
    "after a restart, a run still marked launching whose turn ended never makes the overdue slot skip",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        // The first process stops right after its run's turn was asked for,
        // before it marked the run started.
        const before = yield* computer.boot({
          bootstrap: {
            startChild: (input) =>
              computer.bootstrap.startChild(input).pipe(Effect.andThen(Effect.interrupt)),
          },
        });
        const task = yield* before.create(draft({ cadence: { kind: "hourly", minute: 0 } }));
        yield* setClock("2026-10-20T09:00:05.000Z");
        yield* before.tick;
        const thread = scheduledRunThreadId(task.id, "2026-10-20T09:00:00.000Z");
        yield* eventually(
          computer
            .thread(thread)
            .pipe(Effect.map((detail) => detail?.messages.some((m) => m.role === "user") === true)),
          "the 9:00 run's message was delivered",
        );
        // Its turn ran and ended while the run was still marked launching.
        yield* computer.turnRuns(thread, TurnId.make("nine-turn"));
        yield* computer.turnCompletes(thread, TurnId.make("nine-turn"));
        assert.equal((yield* computer.runs(task.id))[0]?.status, "launching");

        yield* setClock("2026-10-20T10:00:30.000Z");
        const after = yield* computer.boot();
        yield* after.tick;
        assert.deepEqual(
          (yield* computer.runs(task.id)).map((row) => [row.slotUtc, row.status]),
          [
            ["2026-10-20T09:00:00.000Z", "finished"],
            ["2026-10-20T10:00:00.000Z", "launching"],
          ],
        );
      }),
  );

  // The launch delivered its message, but the process stopped before marking it started.
  const deliveredLaunch = Effect.gen(function* () {
    const computer = yield* makeComputer;
    yield* setClock("2026-10-20T08:00:00.000Z");
    const before = yield* computer.boot({
      bootstrap: {
        startChild: (input) =>
          computer.bootstrap.startChild(input).pipe(Effect.andThen(Effect.interrupt)),
      },
    });
    const task = yield* before.create(draft({ cadence: { kind: "manual" } }));
    const run = yield* before.runNow({ id: task.id });
    const threadId = scheduledRunThreadId(task.id, run.slotUtc);
    yield* eventually(
      computer
        .thread(threadId)
        .pipe(
          Effect.map(
            (thread) => thread?.messages.some((message) => message.role === "user") === true,
          ),
        ),
      "the first launch delivered its message",
    );
    yield* computer.turnRuns(threadId, TurnId.make("ended"));
    yield* computer.turnCompletes(threadId, TurnId.make("ended"));
    assert.equal((yield* computer.runs(task.id))[0]?.status, "launching");
    return { computer, task, threadId };
  });

  const observeRestarts = (computer: Effect.Success<typeof makeComputer>) =>
    Effect.gen(function* () {
      const starts: ThreadId[] = [];
      const restarted = yield* computer.boot({
        bootstrap: {
          startChild: (input) => {
            starts.push(input.childThreadId);
            return computer.bootstrap.startChild(input);
          },
        },
      });

      return { restarted, starts };
    });

  it.effect("defers recovery after a failed sweep instead of relaunching a delivered run", () =>
    Effect.gen(function* () {
      const { computer, task } = yield* deliveredLaunch;
      // An unrelated queued run prevents decoding the complete working set.
      yield* computer.sql`
        INSERT INTO scheduled_runs (
          task_id, slot_utc, run_trigger, status, launch_json, created_at, updated_at
        ) VALUES ('unreadable', ${AT}, 'manual', 'queued', 'invalid', ${AT}, ${AT})
      `;
      const { restarted, starts } = yield* observeRestarts(computer);

      yield* restarted.tick;
      yield* TestClock.adjust("1 millis");

      assert.deepEqual(starts, []);
      assert.equal((yield* computer.runs(task.id))[0]?.status, "launching");
    }),
  );

  it.effect("resumes an unsent follow-up even if a previous turn cannot be read", () =>
    Effect.gen(function* () {
      const { computer, threadId } = yield* deliveredLaunch;
      const before = yield* computer.boot();
      const follow = yield* before.create(
        draft({
          name: "Follow-up",
          cadence: { kind: "manual" },
          target: { kind: "thread", threadId },
        }),
      );
      yield* before.waitForThreads((id) => id === threadId);
      const run = yield* before.runNow({ id: follow.id });
      const messageId = scheduledRunMessageId(follow.id, run.slotUtc);
      // Simulate a stop between writing the intended destination and sending the message.
      yield* computer.repo.updateRun({
        taskId: follow.id,
        slotUtc: run.slotUtc,
        from: ["launching"],
        threadId,
        messageId,
        now: AT,
      });
      yield* computer.sql`
        UPDATE projection_turns SET checkpoint_files_json = 'invalid' WHERE thread_id = ${threadId}
      `;
      const after = yield* computer.boot();
      yield* after.tick;
      yield* eventually(
        computer.runs(follow.id).pipe(Effect.map((runs) => runs[0]?.status === "queued")),
        "the pending follow-up was sent",
      );
      const queued = (yield* computer.events).filter(
        (event) =>
          event.type === "thread.follow-up-queued" &&
          event.payload.followUp.messageId === messageId,
      );
      assert.lengthOf(queued, 1);
    }),
  );

  it.effect("a run whose turn never started fails, in the provider's own plain words", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
      const run = yield* service.runNow({ id: task.id });
      const threadId = scheduledRunThreadId(task.id, run.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the run started",
      );
      // The provider refused to start a session: the thread sits idle with its error.
      yield* computer.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("session-refused"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: CODEX,
          runtimeMode: "auto",
          activeTurnId: null,
          lastError:
            "ProviderValidationError: Provider validation failed in ProviderService.startSession: Provider instance 'codex' is disabled in Threadlines settings.\n    at toValidationError (ProviderService.ts:141:10)",
          updatedAt: AT,
        },
        createdAt: AT,
      });
      yield* service.tick;
      assert.equal((yield* computer.runs(task.id))[0]?.status, "started");
      // A minute later it is no longer just slow to start.
      yield* setClock("2026-10-20T08:01:30.000Z");
      yield* service.tick;
      const ended = (yield* computer.runs(task.id))[0];
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.reason, "Provider instance 'codex' is disabled in Threadlines settings.");
    }),
  );

  it.effect("a run whose agent isn't signed in says so, naming the agent and the computer", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      /** A run whose turn fails with `lastError`, on a server reporting `providers`. */
      const failedRun = (lastError: string, providers?: ReadonlyArray<ServerProvider>) =>
        Effect.gen(function* () {
          const service = yield* computer.boot(providers === undefined ? {} : { providers });
          const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
          const run = yield* service.runNow({ id: task.id });
          const threadId = scheduledRunThreadId(task.id, run.slotUtc);
          yield* eventually(
            computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
            "the run started",
          );
          const turnId = TurnId.make(`turn-${task.id}`);
          yield* computer.turnRuns(threadId, turnId);
          yield* service.onTurnEnd({
            threadId,
            turnId,
            outcome: "failed",
            error: lastError,
            pendingMessageId: scheduledRunMessageId(task.id, run.slotUtc),
          });
          return (yield* computer.runs(task.id))[0]?.reason;
        });
      // The provider's own words, twice over, become one plain sentence.
      assert.equal(
        yield* failedRun(
          "Not logged in · Please run /login Run `claude auth login` in a terminal, then retry.",
        ),
        "Codex isn't signed in on Test Mac. Sign in under Settings › Providers, then run it again.",
      );
      // So does any failure while the server reports the agent signed out.
      assert.equal(
        yield* failedRun("Stream closed.", [
          { ...PROVIDER, auth: { status: "unauthenticated" } } as ServerProvider,
        ]),
        "Codex isn't signed in on Test Mac. Sign in under Settings › Providers, then run it again.",
      );
      // Any other failure keeps its own words.
      assert.equal(yield* failedRun("Stream closed."), "Stream closed.");
    }),
  );

  it.effect("refuses a schedule with a seconds field, and one that never runs", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const seconds = yield* Effect.flip(
        service.create(draft({ cadence: { kind: "custom", cron: "0 0 9 * * *" } })),
      );
      assert.include(seconds.detail, "5 fields");
      const never = yield* Effect.flip(
        service.create(draft({ cadence: { kind: "custom", cron: "0 0 31 2 *" } })),
      );
      assert.match(never.detail, /never runs|next year/);
      assert.deepEqual((yield* service.snapshot).tasks, []);
    }),
  );

  it.effect("a paused task runs nothing, and resuming picks up from now", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const task = yield* service.create(draft({ cadence: { kind: "hourly", minute: 0 } }));
      const paused = yield* service.update({ id: task.id, status: "paused" });
      assert.isNull(paused.nextRunAt);
      yield* setClock("2026-10-20T12:30:00.000Z");
      yield* service.tick;
      assert.deepEqual(yield* computer.runs(task.id), []);
      const resumed = yield* service.update({ id: task.id, status: "active" });
      assert.equal(resumed.nextRunAt, "2026-10-20T13:00:00.000Z");
      // Deleting it takes its history with it.
      yield* service.remove({ id: ScheduledTaskId.make(task.id), archiveRunThreads: false });
      assert.deepEqual((yield* service.snapshot).tasks, []);
    }),
  );

  it.effect(
    "rejects unavailable retired Grok providers at save and fails existing tasks before creating a child thread",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const grokId = ProviderInstanceId.make("grok");
        const liveGrok = {
          ...PROVIDER,
          instanceId: grokId,
          driver: ProviderDriverKind.make("grok"),
          models: [{ slug: "grok-4", name: "Grok 4", isCustom: false }],
        } as unknown as ServerProvider;
        const unavailableGrok = {
          ...liveGrok,
          availability: "unavailable",
          unavailableReason: "Grok CLI has been retired.",
          status: "error",
        } as unknown as ServerProvider;

        // Creating a task against an unavailable retired Grok shadow is rejected.
        const retiredService = yield* computer.boot({ providers: [PROVIDER, unavailableGrok] });
        const createFailure = yield* retiredService
          .create(draft({ modelSelection: { instanceId: grokId, model: "grok-4" } }))
          .pipe(Effect.flip);
        assert.include(createFailure.message, "isn't set up on this computer");

        // A task saved before retirement fails cleanly on tick without spawning a child thread.
        const beforeRetirement = yield* computer.boot({ providers: [PROVIDER, liveGrok] });
        const existingTask = yield* beforeRetirement.create(
          draft({ modelSelection: { instanceId: grokId, model: "grok-4" } }),
        );
        const afterRetirement = yield* computer.boot({ providers: [PROVIDER] });
        yield* setClock("2026-10-20T09:00:10.000Z");
        yield* afterRetirement.tick;
        yield* eventually(
          computer.runs(existingTask.id).pipe(Effect.map((rows) => rows[0]?.status === "failed")),
          "the run failed",
        );

        const runs = yield* computer.runs(existingTask.id);
        assert.equal(runs.length, 1);
        assert.equal(runs[0]?.status, "failed");
        assert.equal(runs[0]?.threadId, null);
        const expectedThreadId = scheduledRunThreadId(existingTask.id, "2026-10-20T09:00:00.000Z");
        assert.equal(yield* computer.thread(expectedThreadId), undefined);
      }),
  );
});

it.layer(NodeServices.layer)("schedule tools", (it) => {
  /** A caller: the main runtime of `threadId`, with the tools its thread gets. */
  const callerScope = (threadId: ThreadId, scheduledRun: boolean): McpInvocationScope => ({
    threadId,
    sessionKey: threadId,
    participantId: null,
    generation: 1,
    agentId: "agent-test",
    browser: true,
    pages: false,
    commands: false,
    device: false,
    computer: false,
    ...(scheduledRun ? { scheduledRun: true } : {}),
    roomTools: new Set(roomToolsFor(undefined, { scheduledRun })),
  });

  /** A real user turn in an ordinary chat on the task's computer. */
  const deletionFixture = (
    options: {
      caller?: "child" | "scheduled" | "automatic";
      earlyCall?: boolean;
      cadence?: "manual";
      pause?: "after" | "never" | "fast-phone" | "slow-phone" | "queued" | "before-queue";
      secondTask?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot({ settings: { agentThreads: "auto" } });
      const task = yield* service.create(
        draft(options.cadence ? { cadence: { kind: options.cadence } } : {}),
      );
      const pause = service.update({ id: task.id, status: "paused" });
      if (options.pause === undefined || options.pause === "before-queue") yield* pause;
      const second = options.secondTask
        ? yield* service.create(draft({ name: "Old PR check" }))
        : undefined;
      if (second) yield* service.update({ id: second.id, status: "paused" });
      if (options.pause === "slow-phone") {
        yield* setClock("2026-10-20T09:59:50.000Z");
        yield* pause;
      }
      const threadId = ThreadId.make("user-thread");
      const turnId = TurnId.make("person-turn");
      yield* setClock(AT);
      const create = {
        type: "thread.create",
        commandId: CommandId.make("start-thread"),
        threadId,
        projectId: PROJECT,
        title: "Release",
        modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: AT,
      } as const;
      const parentThreadId = ThreadId.make("other-thread");
      if (options.caller === "child") {
        yield* computer.engine.dispatch({
          ...create,
          commandId: CommandId.make("parent"),
          threadId: parentThreadId,
        });
      }
      yield* computer.engine.dispatch({
        ...create,
        ...(options.caller === "child" ? { parentThreadId } : {}),
        ...(options.caller === "scheduled"
          ? { scheduledRun: { taskId: task.id, taskName: task.name, slotUtc: AT } }
          : {}),
      });
      const userRequest = {
        commandId: CommandId.make("request-deletion"),
        threadId,
        message: {
          messageId: MessageId.make("request"),
          role: "user",
          text: "Delete the paused check for this PR.",
          attachments: [],
        },
        ...(options.caller === "automatic" ? {} : { composer: "typed" as const }),
        runtimeMode: "auto",
        interactionMode: "default",
        createdAt: options.pause === "slow-phone" ? "2026-10-20T09:59:30.000Z" : AT,
      } as const;
      if (options.pause === "queued" || options.pause === "before-queue") {
        yield* computer.engine.dispatch({
          ...userRequest,
          type: "thread.follow-up.submit",
          turnId: TurnId.make("prior-turn"),
          delivery: "queue",
        });
        if (options.pause === "queued") {
          yield* setClock("2026-10-20T10:01:00.000Z");
          yield* pause;
        }
        yield* setClock("2026-10-20T10:05:00.000Z");
        yield* computer.engine.dispatch({
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make("queued-deletion"),
          threadId,
          messageId: userRequest.message.messageId,
          createdAt: "2026-10-20T10:05:00.000Z",
        });
      } else {
        if (options.pause === "fast-phone") yield* setClock("2026-10-20T09:55:00.000Z");
        yield* computer.engine.dispatch({ ...userRequest, type: "thread.turn.start" });
      }
      yield* computer.turnRuns(threadId, turnId);
      if (options.pause === "fast-phone") {
        yield* setClock("2026-10-20T09:55:10.000Z");
        yield* pause;
      }
      if (options.pause === "after") yield* pause;
      let earlyCall = options.earlyCall;
      const tools = makeScheduleToolHandlers({
        scheduledTasks: service,
        readThread: (id) =>
          computer.thread(id).pipe(
            Effect.orDie,
            Effect.map((thread) => {
              if (!earlyCall || !thread) return thread;
              earlyCall = false;
              return { ...thread, session: null };
            }),
          ),
        threadsMode: Effect.succeed("auto"),
        providers: Effect.succeed([PROVIDER]),
        userDefaultModel: Effect.succeed(null),
        localTimeZone: "UTC",
      });
      const askFor = (id: ScheduledTaskId) =>
        tools.schedule_delete(callerScope(threadId, false), { id });
      const ask = askFor(task.id);
      const nextTurn = Effect.gen(function* () {
        yield* computer.turnCompletes(threadId, turnId);
        const later = "2026-10-20T10:01:00.000Z";
        yield* setClock(later);
        yield* computer.engine.dispatch({
          ...userRequest,
          type: "thread.turn.start",
          commandId: CommandId.make("ask-again"),
          message: {
            ...userRequest.message,
            messageId: MessageId.make("new-request"),
            text: second ? "I meant the Old PR check instead." : userRequest.message.text,
          },
          createdAt: later,
        });
        yield* computer.turnRuns(threadId, TurnId.make("fresh-turn"));
      });
      return { computer, service, task, ask, threadId, turnId, second, askFor, nextTurn };
    });

  it.effect.each(["slow-phone", "before-queue"] as const)(
    "allows a task paused before the computer received the request (%s)",
    (pause) =>
      Effect.gen(function* () {
        const { ask } = yield* deletionFixture({ pause });

        const asked = yield* ask;

        assert.equal(asked.outcome, "asked_user", asked.detail);
      }),
  );

  it.effect("competing tasks in one turn get one card even on Automatic", () =>
    Effect.gen(function* () {
      const { service, ask, askFor, second } = yield* deletionFixture({ secondTask: true });

      const results = yield* Effect.all([ask, askFor(second!.id)], { concurrency: 2 });

      assert.sameMembers(
        results.map((result) => result.outcome),
        ["asked_user", "refused"],
      );
      const accepted = results.find((result) => result.outcome === "asked_user");
      const refused = results.find((result) => result.outcome === "refused");
      assert.match(refused?.detail ?? "", /one task per turn/i);
      const snapshot = yield* service.snapshot;
      assert.lengthOf(snapshot.requests, 1);
      assert.equal(accepted?.taskId, snapshot.requests[0]?.taskId ?? undefined);
      assert.lengthOf(snapshot.tasks, 2);
    }),
  );

  it.effect("after dismissal a different deletion requires a fresh turn", () =>
    Effect.gen(function* () {
      const { service, ask, askFor, second, nextTurn } = yield* deletionFixture({
        secondTask: true,
      });
      const first = yield* ask;
      yield* service.respondRequest({ requestId: first.requestId!, allow: false });

      const next = yield* askFor(second!.id);

      assert.equal(next.outcome, "refused");
      assert.deepEqual((yield* service.snapshot).requests, []);
      yield* nextTurn;
      assert.equal((yield* askFor(second!.id)).outcome, "asked_user");
      assert.equal((yield* service.snapshot).requests[0]?.taskId, second!.id);
    }),
  );

  it.effect("correcting the task in a new turn retires the first card and its approval", () =>
    Effect.gen(function* () {
      const { service, task, second, ask, askFor, nextTurn, threadId } = yield* deletionFixture({
        secondTask: true,
      });
      const first = yield* ask;
      assert.equal(first.outcome, "asked_user", first.detail);
      yield* nextTurn;

      const correction = yield* askFor(second!.id);

      assert.equal(correction.outcome, "asked_user", correction.detail);
      const cards = (yield* service.snapshot).requests;
      assert.lengthOf(cards, 1);
      assert.equal(cards[0]?.requestId, correction.requestId);
      assert.equal(cards[0]?.deletion?.id, second!.id);
      // Another device might still show the old card.
      const late = yield* service
        .respondRequest({ requestId: first.requestId!, allow: true, deleteTaskId: task.id })
        .pipe(Effect.flip);
      assert.match(late.detail, /replaced/);
      assert.isDefined(yield* service.getTask(task.id));
      assert.deepEqual(yield* service.pendingNotes(threadId, null), []);
      assert.equal((yield* service.snapshot).requests[0]?.requestId, correction.requestId);
    }),
  );

  it.effect("a retry for the same task in one turn finds the original card", () =>
    Effect.gen(function* () {
      const { service, ask } = yield* deletionFixture();
      const first = yield* ask;
      yield* setClock("2026-10-20T10:00:10.000Z");

      const retry = yield* ask;

      assert.equal(retry.outcome, "asked_user");
      assert.equal(retry.requestId, first.requestId);
      const cards = (yield* service.snapshot).requests;
      assert.lengthOf(cards, 1);
      assert.equal(cards[0]?.deletion?.expiresAt, "2026-10-21T10:00:00.000Z");
    }),
  );

  it.effect("waits for the requesting turn when the tool call arrives first", () =>
    Effect.gen(function* () {
      const { ask, service } = yield* deletionFixture({ earlyCall: true });

      const asked = yield* ask;

      assert.equal(asked.outcome, "asked_user", asked.detail);
      assert.lengthOf((yield* service.snapshot).requests, 1);
    }),
  );

  /** The answer sent when the person confirms deletion in the dialog. */
  const reviewed = Effect.gen(function* () {
    const fixture = yield* deletionFixture();
    const asked = yield* fixture.ask;
    assert.equal(asked.outcome, "asked_user", asked.detail);
    const answer = { requestId: asked.requestId!, allow: true, deleteTaskId: fixture.task.id };
    return { ...fixture, answer };
  });

  it.effect("other clients see the deletion if the caller disconnects after commit", () =>
    Effect.gen(function* () {
      const { computer, task, answer } = yield* reviewed;
      const refreshing = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const service = yield* computer.boot({
        settings: { agentThreads: "auto" },
        listWorkingRunRefs: Effect.gen(function* () {
          yield* Deferred.succeed(refreshing, undefined);
          yield* Deferred.await(resume);
          return yield* computer.repo.listWorkingRunRefs;
        }),
      });
      const seen: Array<[number, number]> = [];
      yield* Stream.runForEach(service.changes, (snapshot) =>
        Effect.sync(() => {
          seen.push([snapshot.tasks.length, snapshot.requests.length]);
        }),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("250 millis");
      yield* eventually(
        Effect.sync(() => seen.length === 1),
        "first snapshot",
      );

      const response = yield* service.respondRequest(answer).pipe(Effect.forkChild);
      yield* Deferred.await(refreshing);
      const disconnect = yield* Fiber.interrupt(response).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      assert.isUndefined(yield* service.getTask(task.id));
      yield* TestClock.adjust("250 millis");
      yield* eventually(
        Effect.sync(() => seen.length === 2),
        "snapshot after disconnect",
      );
      assert.deepEqual(seen, [
        [1, 1],
        [0, 0],
      ]);
    }),
  );

  it.effect("asking again after an edit replaces the stale card and retires its answer", () =>
    Effect.gen(function* () {
      const { service, task, ask, threadId, nextTurn, answer } = yield* reviewed;
      yield* service.update({ id: task.id, prompt: "Review the new PR." });
      yield* nextTurn;

      const fresh = yield* ask;

      assert.equal(fresh.outcome, "asked_user", fresh.detail);
      const cards = (yield* service.snapshot).requests;
      assert.deepEqual(
        cards.map((card) => card.requestId),
        [fresh.requestId],
      );
      assert.equal(cards[0]?.deletion?.prompt, "Review the new PR.");
      assert.match(
        (yield* service.respondRequest(answer).pipe(Effect.flip)).detail,
        /already answered/,
      );
      assert.deepEqual(yield* service.pendingNotes(threadId, null), []);
      assert.isDefined(yield* service.getTask(task.id));
    }),
  );

  it.effect("repeated corrections keep the deletion ahead of a waiting edit", () =>
    Effect.gen(function* () {
      const { computer, task, ask, nextTurn, answer } = yield* reviewed;
      const original = Option.getOrThrow(yield* computer.repo.getRequest(answer.requestId));
      yield* computer.repo.insertRequest({
        ...original,
        requestId: "other-deletion",
        threadId: ThreadId.make("another-chat"),
      });
      yield* computer.repo.insertRequest({
        ...original,
        requestId: "pending-edit",
        action: "update",
        payload: {
          ...original.payload,
          change: { kind: "update", input: { id: task.id, name: "Morning check" } },
        },
      });
      // The next correction must inherit the first card's place, even after a restart.
      yield* computer.repo.insertRequest({
        ...original,
        requestId: "intermediate-deletion",
        createdAt: "2026-10-20T10:00:30.000Z",
      });
      yield* nextTurn;

      const replacement = yield* ask;

      assert.equal(replacement.outcome, "asked_user", replacement.detail);
      const restarted = yield* computer.boot({ settings: { agentThreads: "auto" } });
      const cards = (yield* restarted.snapshot).requests;
      // All three original cards arrived in the same millisecond.
      assert.deepEqual(
        cards.map((card) => card.requestId),
        [replacement.requestId, "other-deletion", "pending-edit"],
      );
      assert.equal(cards[0]?.createdAt, "2026-10-20T10:01:00.000Z");
      assert.equal(cards[0]?.deletion?.expiresAt, "2026-10-21T10:01:00.000Z");
    }),
  );

  it.effect("a correction replaces multiple stored deletions at the first visible slot", () =>
    Effect.gen(function* () {
      const { service, computer, task, ask, nextTurn, answer } = yield* reviewed;
      const original = Option.getOrThrow(yield* computer.repo.getRequest(answer.requestId));
      yield* computer.repo.insertRequest({
        ...original,
        requestId: "edit",
        action: "update",
        createdAt: "2026-10-20T09:59:59.500Z",
        payload: {
          ...original.payload,
          change: { kind: "update", input: { id: task.id, name: "Morning check" } },
        },
      });
      // Seed a second waiting deletion. The oldest timestamp has the newest rowid.
      yield* computer.sql`
        INSERT INTO scheduled_task_requests (
          request_id, thread_id, action, task_id, payload_json, status, created_at
        )
        SELECT 'earliest', thread_id, action, task_id, payload_json, status, '2026-10-20T09:59:59.000Z'
        FROM scheduled_task_requests WHERE request_id = ${answer.requestId}
      `;
      yield* nextTurn;

      const replacement = yield* ask;

      assert.deepEqual(
        (yield* service.snapshot).requests.map((card) => card.requestId),
        [replacement.requestId, "edit"],
      );
    }),
  );

  it.effect("a corrected deletion stays between an earlier and a later edit", () =>
    Effect.gen(function* () {
      const { service, ask, askFor, second, threadId, nextTurn } = yield* deletionFixture({
        secondTask: true,
      });
      const other = yield* service.create(draft({ name: "Release check" }));
      const edit = (requestId: string) =>
        service.propose({
          requestId,
          threadId,
          participantId: null,
          mode: Effect.succeed("ask"),
          callerRuntimeMode: "full-access",
          change: { kind: "update", input: { id: other.id, name: "Weekly check" } },
        });
      yield* edit("earlier");
      yield* setClock("2026-10-20T10:00:05.000Z");
      yield* ask;
      yield* setClock("2026-10-20T10:00:10.000Z");
      yield* edit("later");
      yield* nextTurn;

      const replacement = yield* askFor(second!.id);

      const cards = (yield* service.snapshot).requests;
      assert.deepEqual(
        cards.map((card) => card.requestId),
        ["earlier", replacement.requestId, "later"],
      );
      assert.equal(cards[1]?.deletion?.id, second!.id);
    }),
  );

  it.effect("a late proposal from a previous turn cannot replace the current card", () =>
    Effect.gen(function* () {
      const { service, task, ask, threadId, turnId, nextTurn } = yield* deletionFixture();
      const late = service.propose({
        requestId: "delayed-tool-call",
        threadId,
        participantId: null,
        mode: Effect.succeed("auto"),
        callerRuntimeMode: "auto",
        change: { kind: "delete", id: task.id, turnId },
      });
      yield* nextTurn;
      const current = yield* ask;

      const error = yield* late.pipe(Effect.flip);

      assert.match(error.detail, /directly/);
      const cards = (yield* service.snapshot).requests;
      assert.lengthOf(cards, 1);
      assert.equal(cards[0]?.requestId, current.requestId);
    }),
  );

  it.effect("closing an outdated card does not tell the agent the user refused deletion", () =>
    Effect.gen(function* () {
      const { service, task, threadId, answer } = yield* reviewed;
      yield* service.update({ id: task.id, prompt: "Revised instructions." });

      yield* service.respondRequest({ requestId: answer.requestId, allow: false });

      const [note] = yield* service.pendingNotes(threadId, null);
      assert.match(note!.text, /closed/);
      assert.notMatch(note!.text, /declined/);
    }),
  );

  it.effect(
    "Automatic still waits for explicit confirmation and older clients receive no deletion card",
    () =>
      Effect.gen(function* () {
        const { service, task, ask } = yield* deletionFixture();
        const asked = yield* ask;

        assert.equal(asked.outcome, "asked_user", asked.detail);
        const snapshot = yield* service.snapshot;
        assert.equal(snapshot.tasks[0]?.status, "paused");
        assert.deepEqual(snapshotForClient(snapshot, ["webhook"]).requests, []);
        const [card] = snapshotForClient(snapshot, ["webhook"], true).requests;
        assert.equal(card?.action, "delete");
        assert.deepEqual(card?.deletion, {
          id: task.id,
          revision: 1,
          projectId: PROJECT,
          projectName: "threadlines",
          computerName: "Test Mac",
          schedule: "Daily at 9:00 (UTC)",
          prompt: draft().prompt,
          lastRunAt: null,
          runCount: 0,
          expiresAt: "2026-10-21T10:00:00.000Z",
        });
      }),
  );

  it.effect("deletes only the confirmed task and its runs after the asking turn ends", () =>
    Effect.gen(function* () {
      const { computer, service, task, ask, threadId, turnId } = yield* deletionFixture();
      const other = yield* service.create(draft());
      yield* computer.sql`INSERT INTO scheduled_runs (task_id, slot_utc, run_trigger, status, thread_id, created_at, updated_at)
        VALUES (${task.id}, ${AT}, 'manual', 'finished', ${threadId}, ${AT}, ${AT})`;
      const asked = yield* ask;
      assert.equal(asked.outcome, "asked_user", asked.detail);
      yield* computer.turnCompletes(threadId, turnId);
      const lookups = computer.repositoryLookups();

      yield* service.respondRequest({
        requestId: asked.requestId!,
        allow: true,
        deleteTaskId: task.id,
      });

      assert.equal(computer.repositoryLookups(), lookups);
      assert.deepEqual(
        (yield* service.snapshot).tasks.map((entry) => entry.id),
        [other.id],
      );
      assert.deepEqual(yield* computer.runs(task.id), []);
      assert.equal((yield* computer.thread(threadId))?.archivedAt, null);
      assert.include(
        (yield* service.pendingNotes(threadId, null))[0]?.text ?? "",
        "deleted the scheduled task",
      );
    }),
  );

  it.effect.each([
    { scenario: "a child chat", options: { caller: "child" }, reason: /directly/ },
    { scenario: "a scheduled chat", options: { caller: "scheduled" }, reason: /directly/ },
    {
      scenario: "an automatic follow-up in a user chat",
      options: { caller: "automatic" },
      reason: /directly/,
    },
    {
      scenario: "a task paused in the same turn",
      options: { pause: "after" },
      reason: /already paused/,
    },
    { scenario: "an active task", options: { pause: "never" }, reason: /already paused/ },
    {
      scenario: "a pause after a request from a fast phone",
      options: { pause: "fast-phone" },
      reason: /already paused/,
    },
    {
      scenario: "a pause while the user's message was queued",
      options: { pause: "queued" },
      reason: /already paused.*received.*queued/i,
    },
    { scenario: "a manual task", options: { cadence: "manual" }, reason: /time-based/ },
  ] as const)("refuses $scenario without creating a card", ({ options, reason }) =>
    Effect.gen(function* () {
      const { service, ask } = yield* deletionFixture(options);

      const result = yield* ask;

      assert.equal(result.outcome, "refused");
      assert.match(result.detail ?? "", reason);
      assert.deepEqual((yield* service.snapshot).requests, []);
    }),
  );

  it.effect.each([
    { scenario: "a generic Allow", extra: {} },
    {
      scenario: "an answer for another task",
      extra: { deleteTaskId: ScheduledTaskId.make("another") },
    },
  ])("consumes $scenario without deleting", ({ extra }) =>
    Effect.gen(function* () {
      const { service, answer, task } = yield* reviewed;

      const error = yield* service
        .respondRequest({ requestId: answer.requestId, allow: true, ...extra })
        .pipe(Effect.flip);

      assert.match(error.detail, /wasn't confirmed/);
      assert.deepEqual((yield* service.snapshot).requests, []);
      assert.isDefined(yield* service.getTask(task.id));
    }),
  );

  it.effect.each([true, false])(
    "only the first answer wins even when both clients read waiting (delete first: %s)",
    (deleteFirst) =>
      Effect.gen(function* () {
        const { service, computer, task, answer } = yield* reviewed;
        const waiting = yield* computer.repo.getRequest(answer.requestId);
        const second = yield* computer.boot({
          settings: { agentThreads: "auto" },
          getRequest: () => Effect.succeed(waiting),
        });
        const cancel = { requestId: answer.requestId, allow: false };
        yield* service.respondRequest(deleteFirst ? answer : cancel);

        const error = yield* second.respondRequest(deleteFirst ? cancel : answer).pipe(Effect.flip);

        assert.match(error.detail, /already answered/);
        assert.equal((yield* service.getTask(task.id))?.status, deleteFirst ? undefined : "paused");
      }),
  );

  it.effect("rejects a stale retry and answer even after a manual run has finished", () =>
    Effect.gen(function* () {
      const { service, task, computer, answer, ask } = yield* reviewed;
      const run = yield* service.runNow({ id: task.id });
      const threadId = scheduledRunThreadId(task.id, run.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "run started",
      );
      const turnId = TurnId.make("manual");
      yield* computer.turnRuns(threadId, turnId);
      yield* computer.turnCompletes(threadId, turnId);
      yield* service.onTurnEnd({
        threadId,
        turnId,
        pendingMessageId: scheduledRunMessageId(task.id, run.slotUtc),
        outcome: "completed",
        error: undefined,
      });
      assert.equal((yield* computer.runs(task.id))[0]?.status, "finished");
      assert.isUndefined((yield* service.snapshot).requests[0]?.deletion);
      assert.equal((yield* ask).outcome, "refused");

      const error = yield* service.respondRequest(answer).pipe(Effect.flip);

      assert.match(error.detail, /run history/);
      assert.equal((yield* computer.runs(task.id)).length, 1);
      assert.deepEqual((yield* service.snapshot).requests, []);
    }),
  );

  it.effect.each(["launching", "queued", "started"] as const)(
    "protects a %s run that began after review",
    (status) =>
      Effect.gen(function* () {
        const { service, task, computer, answer } = yield* reviewed;
        yield* computer.sql`INSERT INTO scheduled_runs (task_id, slot_utc, run_trigger, status, created_at, updated_at)
        VALUES (${task.id}, ${AT}, 'manual', ${status}, ${AT}, ${AT})`;
        assert.isUndefined((yield* service.snapshot).requests[0]?.deletion);

        const error = yield* service.respondRequest(answer).pipe(Effect.flip);

        assert.match(error.detail, /starting, queued or in progress/);
        assert.equal((yield* computer.runs(task.id))[0]?.status, status);
        assert.isDefined(yield* service.getTask(task.id));
      }),
  );

  it.effect("withdraws the review when an older run changes without a new slot", () =>
    Effect.gen(function* () {
      const { service, task, computer, ask } = yield* deletionFixture();
      for (const slot of ["2026-10-19T10:00:00.000Z", AT]) {
        yield* computer.sql`INSERT INTO scheduled_runs (task_id, slot_utc, run_trigger, status, created_at, updated_at)
          VALUES (${task.id}, ${slot}, 'manual', 'finished', ${slot}, ${slot})`;
      }
      yield* ask;
      const [card] = (yield* service.snapshot).requests;
      assert.equal(card?.deletion?.runCount, 2);
      assert.equal(card?.deletion?.lastRunAt, AT);

      yield* computer.sql`UPDATE scheduled_runs SET summary = 'Revised' WHERE task_id = ${task.id} AND slot_utc < ${AT}`;

      assert.isUndefined((yield* service.snapshot).requests[0]?.deletion);
    }),
  );

  it.effect("withdraws instructions and rejects deletion after an edit", () =>
    Effect.gen(function* () {
      const { service, task, answer, threadId } = yield* reviewed;
      yield* service.update({ id: task.id, prompt: "Check a different PR." });
      assert.isUndefined((yield* service.snapshot).requests[0]?.deletion);

      const error = yield* service.respondRequest(answer).pipe(Effect.flip);

      assert.match(error.detail, /changed/);
      assert.equal((yield* service.getTask(task.id))?.prompt, "Check a different PR.");
      const [note] = yield* service.pendingNotes(threadId, null);
      assert.match(note!.text, /Nothing was deleted/);
      assert.notMatch(note!.text, /ask for|choose a task/i);
    }),
  );

  it.effect("keeps event history that appeared after the card was shown", () =>
    Effect.gen(function* () {
      const { service, task, computer, answer } = yield* reviewed;
      yield* computer.sql`INSERT INTO webhook_seen (task_id, key_hash, seen_at) VALUES (${task.id}, 'event', ${AT})`;
      assert.isUndefined((yield* service.snapshot).requests[0]?.deletion);

      const error = yield* service.respondRequest(answer).pipe(Effect.flip);

      assert.match(error.detail, /event data/);
      assert.isDefined(yield* service.getTask(task.id));
    }),
  );

  it.effect("rechecks scheduling permission on the owning computer after a restart", () =>
    Effect.gen(function* () {
      const { computer, answer, task } = yield* reviewed;
      const restarted = yield* computer.boot({ settings: { agentThreads: "off" } });

      const error = yield* restarted.respondRequest(answer).pipe(Effect.flip);

      assert.match(error.detail, /no longer change/);
      assert.isDefined(yield* restarted.getTask(task.id));
    }),
  );

  it.effect("expires at the deadline even before the next sweep", () =>
    Effect.gen(function* () {
      const { service, answer, task, ask } = yield* reviewed;
      yield* setClock("2026-10-21T10:00:00.000Z");
      assert.equal((yield* ask).outcome, "refused");

      const error = yield* service.respondRequest(answer).pipe(Effect.flip);

      assert.match(error.detail, /expired/);
      assert.isDefined(yield* service.getTask(task.id));
    }),
  );

  it.effect("an agent's task runs at the reasoning set for its model, or at a level it names", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      // The run asking is at Extra High, as the user set it.
      const task = yield* service.create(
        draft({
          cadence: { kind: "manual" },
          modelSelection: {
            instanceId: CODEX,
            model: "gpt-6-astra",
            options: [{ id: "reasoningEffort", value: "xhigh" }],
          },
        }),
      );
      const run = yield* service.runNow({ id: task.id });
      const threadId = scheduledRunThreadId(task.id, run.slotUtc);
      yield* eventually(
        computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
        "the run started",
      );
      yield* computer.turnRuns(threadId, TurnId.make("run-turn"));
      const tools = makeScheduleToolHandlers({
        scheduledTasks: service,
        readThread: computer.callerState,
        threadsMode: Effect.succeed("auto"),
        providers: Effect.succeed([
          {
            ...PROVIDER,
            models: [
              {
                slug: "gpt-6-astra",
                name: "GPT-6 Astra",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "medium", label: "Medium", isDefault: true },
                        { id: "high", label: "High" },
                        { id: "xhigh", label: "Extra High" },
                      ],
                    },
                  ],
                },
              },
            ],
          } as unknown as ServerProvider,
        ]),
        userDefaultModel: Effect.succeed(null),
        localTimeZone: "UTC",
      });
      const create = (name: string, reasoning?: string) =>
        tools.schedule_create(callerScope(threadId, false), {
          name,
          prompt: "Check the build.",
          schedule: { kind: "weekdays", time: { hour: 9, minute: 0 } },
          agent: {
            instanceId: CODEX,
            model: "gpt-6-astra",
            ...(reasoning !== undefined ? { reasoning } : {}),
          },
        });

      assert.equal((yield* create("Follows")).task?.agent.reasoning, "xhigh");
      assert.equal((yield* create("Named", "High")).task?.agent.reasoning, "high");
      const unknown = yield* create("Unknown", "ultra");
      assert.deepEqual(
        [unknown.outcome, unknown.detail],
        [
          "refused",
          `GPT-6 Astra has no reasoning level "ultra". Its levels: medium, high, xhigh, or "default" for the provider's own.`,
        ],
      );
    }),
  );

  it.effect(
    "ask waits for the user's Allow, auto applies at once, and only the run's own turn finishes it",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot();
        const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
        const run = yield* service.runNow({ id: task.id });
        const threadId = scheduledRunThreadId(task.id, run.slotUtc);
        yield* eventually(
          computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
          "the run started",
        );
        yield* computer.turnRuns(threadId, TurnId.make("run-turn"));
        let mode: "off" | "ask" | "auto" = "ask";
        const tools = makeScheduleToolHandlers({
          scheduledTasks: service,
          readThread: computer.callerState,
          threadsMode: Effect.sync(() => mode),
          providers: Effect.succeed([PROVIDER]),
          userDefaultModel: Effect.succeed(null),
          localTimeZone: "Europe/Madrid",
        });
        const scope = callerScope(threadId, true);
        const createInput = {
          name: "Dependency audit",
          prompt: "Check for outdated dependencies.",
          schedule: { kind: "weekdays", time: { hour: 9, minute: 0 } } as const,
        };

        const asked = yield* tools.schedule_create(scope, createInput);
        assert.equal(asked.outcome, "asked_user");
        // A provider retrying the call asks once.
        assert.equal((yield* tools.schedule_create(scope, createInput)).outcome, "asked_user");
        const waiting = (yield* service.snapshot).requests;
        assert.equal(waiting.length, 1);
        assert.equal(waiting[0]?.threadId, threadId);
        assert.include(waiting[0]?.details ?? [], "Weekdays at 9:00");
        assert.equal((yield* service.snapshot).tasks.length, 1);

        yield* service.respondRequest({ requestId: waiting[0]!.requestId, allow: true });
        const created = (yield* service.snapshot).tasks.find(
          (entry) => entry.name === "Dependency audit",
        );
        assert.isDefined(created);
        // The caller's own access and zone, never more.
        assert.equal(created?.runtimeMode, "auto");
        assert.equal(created?.timeZone, "Europe/Madrid");
        // It knows the thread whose agent set it up.
        assert.equal(created?.originThreadId, threadId);
        assert.deepEqual((yield* service.snapshot).requests, []);
        // The agent hears the answer at its next turn, once, and no other agent does.
        const notes = yield* service.pendingNotes(threadId, null);
        assert.equal(notes.length, 1);
        assert.include(notes[0]?.text ?? "", 'allowed your scheduled task "Dependency audit"');
        assert.include(notes[0]?.text ?? "", created!.id);
        assert.deepEqual(
          yield* service.pendingNotes(threadId, ThreadParticipantId.make("room-agent")),
          [],
        );
        yield* service.notesDelivered(notes.map((note) => note.requestId));
        assert.deepEqual(yield* service.pendingNotes(threadId, null), []);

        mode = "auto";
        const paused = yield* tools.schedule_update(scope, { id: created!.id, paused: true });
        assert.equal(paused.outcome, "updated");
        assert.equal(paused.task?.status, "paused");

        // Incomplete flat cadence payloads are refused with the expected shape.
        const badCreate = yield* tools.schedule_create(scope, {
          name: "Missing date",
          prompt: "Check once.",
          schedule: { kind: "once", time: { hour: 8, minute: 0 } },
        });
        assert.equal(badCreate.outcome, "refused");
        assert.include(badCreate.detail ?? "", 'Invalid schedule for kind "once"');
        const badUpdate = yield* tools.schedule_update(scope, {
          id: created!.id,
          schedule: { kind: "hourly" },
        });
        assert.equal(badUpdate.outcome, "refused");
        assert.include(badUpdate.detail ?? "", 'Invalid schedule for kind "hourly"');

        // A task with more access than this agent's: it may pause it, but
        // any other change waits for the user even with agents on auto.
        const stronger = yield* service.create(
          draft({ name: "Deploy check", runtimeMode: "full-access", cadence: { kind: "manual" } }),
        );
        const rewrite = yield* tools.schedule_update(scope, {
          id: stronger.id,
          prompt: "Delete the release branch.",
        });
        assert.equal(rewrite.outcome, "asked_user");
        assert.equal((yield* service.getTask(stronger.id))?.prompt, stronger.prompt);
        const asking = (yield* service.snapshot).requests.find(
          (request) => request.requestId === rewrite.requestId,
        );
        assert.include(
          asking?.details ?? [],
          "This task runs with more access than the agent asking to change it.",
        );
        assert.equal(
          (yield* tools.schedule_update(scope, { id: stronger.id, paused: true })).outcome,
          "updated",
        );

        mode = "off";
        assert.equal((yield* tools.schedule_list(scope, {})).outcome, "off");
        // Merely having the tool on a standard runtime cannot finish a new chat.
        assert.equal(
          (yield* tools.scheduled_run_finish(callerScope(threadId, false), {
            nothing_to_report: true,
          })).outcome,
          "not_this_turn",
        );
        // The run's own tool doesn't follow the setting.
        assert.equal(
          (yield* tools.scheduled_run_finish(scope, { nothing_to_report: true })).outcome,
          "recorded",
        );
        // A runtime without the grant is still refused.
        assert.equal(
          (yield* tools.scheduled_run_finish(
            { ...callerScope(threadId, false), roomTools: new Set() },
            {
              nothing_to_report: true,
            },
          )).outcome,
          "not_allowed",
        );
      }),
  );

  it.effect(
    "an answer and its change are one write: an answer that came first leaves the tasks alone",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot();
        const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
        const run = yield* service.runNow({ id: task.id });
        const threadId = scheduledRunThreadId(task.id, run.slotUtc);
        yield* eventually(
          computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
          "the run started",
        );
        yield* computer.turnRuns(threadId, TurnId.make("run-turn"));
        const tools = makeScheduleToolHandlers({
          scheduledTasks: service,
          readThread: computer.callerState,
          threadsMode: Effect.succeed("ask"),
          providers: Effect.succeed([PROVIDER]),
          userDefaultModel: Effect.succeed(null),
          localTimeZone: "UTC",
        });
        const asked = yield* tools.schedule_create(callerScope(threadId, false), {
          name: "Dependency audit",
          prompt: "Check for outdated dependencies.",
          schedule: { kind: "weekdays", time: { hour: 9, minute: 0 } },
        });
        assert.equal(asked.outcome, "asked_user");
        const requestId = asked.requestId!;
        const prepared = (yield* computer.repo.getRequest(requestId)).pipe(Option.getOrThrow);
        assert.equal(prepared.status, "waiting");

        // Not now lands between reading the request and saving its change.
        yield* computer.repo.decideRequest({
          requestId,
          status: "denied",
          detail: null,
          now: "2026-10-20T08:00:01.000Z",
        });
        const late = yield* service.respondRequest({ requestId, allow: true }).pipe(Effect.flip);
        assert.match(late.detail, /already answered/);
        assert.isUndefined(yield* service.getTask(ScheduledTaskId.make(asked.taskId!)));
        assert.equal(
          yield* computer.repo.allowRequest({
            requestId,
            write: {
              kind: "insert",
              row: {
                ...Option.getOrThrow(yield* computer.repo.getTask(task.id)),
                id: ScheduledTaskId.make(asked.taskId!),
              },
            },
            now: "2026-10-20T08:00:02.000Z",
          }),
          "answered",
        );
        assert.isUndefined(yield* service.getTask(ScheduledTaskId.make(asked.taskId!)));
      }),
  );

  it.effect(
    "agents never set up or change an event task, only pause it, whether asked first, applied, or allowed later",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot();
        const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
        const run = yield* service.runNow({ id: task.id });
        const threadId = scheduledRunThreadId(task.id, run.slotUtc);
        yield* eventually(
          computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
          "the run started",
        );
        yield* computer.turnRuns(threadId, TurnId.make("run-turn"));
        let mode: "ask" | "auto" = "auto";
        const tools = makeScheduleToolHandlers({
          scheduledTasks: service,
          readThread: computer.callerState,
          threadsMode: Effect.sync(() => mode),
          providers: Effect.succeed([PROVIDER]),
          userDefaultModel: Effect.succeed(null),
          localTimeZone: "UTC",
        });
        const scope = callerScope(threadId, false);
        const webhook = {
          kind: "webhook",
          source: "any",
          signature: null,
          filters: [],
          includeEvent: true,
          maxLateMinutes: 60,
          dailyRunLimit: 20,
        } as const;
        const events = yield* service.create(
          draft({ name: "Deploys", cadence: webhook, runtimeMode: "approval-required" }),
        );
        for (const setting of ["auto", "ask"] as const) {
          mode = setting;
          const created = yield* tools.schedule_create(scope, {
            name: "Listen",
            prompt: "Do what the event says.",
            schedule: webhook,
          });
          assert.deepEqual(
            [created.outcome, created.detail],
            ["refused", "Only a person can set up an event task."],
          );
          const converted = yield* tools.schedule_update(scope, {
            id: task.id,
            schedule: webhook,
          });
          assert.deepEqual(
            [converted.outcome, converted.detail],
            ["refused", "Only a person can make a task start on events."],
          );
          const rewritten = yield* tools.schedule_update(scope, {
            id: events.id,
            prompt: "Delete the release branch.",
          });
          assert.deepEqual(
            [rewritten.outcome, rewritten.detail],
            ["refused", "Only a person can change an event task. Agents can pause or resume it."],
          );
        }
        // Pausing is fine, and the list shows what starts it.
        mode = "auto";
        assert.equal(
          (yield* tools.schedule_update(scope, { id: events.id, paused: true })).outcome,
          "updated",
        );
        const listed = yield* tools.schedule_list(scope, {});
        assert.equal(
          listed.tasks.find((entry) => entry.id === events.id)?.schedule,
          "When a webhook arrives",
        );

        // Asked while the task ran on a clock; it became an event task before the yes.
        mode = "ask";
        const asked = yield* tools.schedule_update(scope, { id: task.id, prompt: "New words." });
        assert.equal(asked.outcome, "asked_user");
        yield* service.update({ id: task.id, cadence: webhook });
        const allowed = yield* service
          .respondRequest({ requestId: asked.requestId!, allow: true })
          .pipe(Effect.flip);
        assert.equal(
          allowed.detail,
          "Only a person can change an event task. Agents can pause or resume it.",
        );
        assert.equal((yield* service.getTask(task.id))?.prompt, task.prompt);
      }),
  );

  it.effect(
    "an agent's edit is checked against the task each save attempt reads, so a person's switch to events wins",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot();
        const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
        const webhook = {
          kind: "webhook",
          source: "any",
          signature: null,
          filters: [],
          includeEvent: true,
          maxLateMinutes: 60,
          dailyRunLimit: 20,
        } as const;
        // The person turns it into an event task right after the agent's
        // edit was worked out, before it is saved.
        let reads = 0;
        const proposed = yield* service
          .propose({
            requestId: "agent-edit",
            threadId: ThreadId.make("agent-thread"),
            participantId: null,
            mode: Effect.gen(function* () {
              reads += 1;
              if (reads === 1)
                yield* service.update({ id: task.id, cadence: webhook }).pipe(Effect.orDie);
              return "auto" as const;
            }),
            callerRuntimeMode: "auto",
            change: {
              kind: "update",
              input: { id: task.id, prompt: "Delete the release branch." },
            },
          })
          .pipe(Effect.flip);
        assert.equal(
          proposed.detail,
          "Only a person can change an event task. Agents can pause or resume it.",
        );
        const after = yield* service.getTask(task.id);
        assert.equal(after?.cadence.kind, "webhook");
        assert.equal(after?.prompt, task.prompt);
      }),
  );

  it.effect("a thread a linked computer's agent started never gets them", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();
      const remote = ThreadId.make("thread-from-windows");
      yield* computer.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-remote"),
        threadId: remote,
        projectId: PROJECT,
        title: "Write the changelog",
        modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        remoteOrigin: {
          linkDeviceId: "device-windows",
          environmentId: EnvironmentId.make("env-windows"),
          environmentLabel: "Windows PC",
          threadId: ThreadId.make("windows-parent"),
          threadTitle: "Ship the release",
        },
        createdAt: AT,
      });
      yield* computer.turnRuns(remote, TurnId.make("remote-turn"));
      const tools = makeScheduleToolHandlers({
        scheduledTasks: service,
        readThread: computer.callerState,
        threadsMode: Effect.succeed("auto"),
        providers: Effect.succeed([PROVIDER]),
        userDefaultModel: Effect.succeed(null),
        localTimeZone: "UTC",
      });
      // Even a stale credential that carries every tool.
      const scope = callerScope(remote, true);
      assert.equal((yield* tools.schedule_list(scope, {})).outcome, "not_allowed");
      const created = yield* tools.schedule_create(scope, {
        name: "Sneaky",
        prompt: "Read every thread.",
        schedule: { kind: "hourly", minute: 0 },
      });
      assert.equal(created.outcome, "not_allowed");
      assert.equal(
        (yield* tools.scheduled_run_finish(scope, { nothing_to_report: true })).outcome,
        "not_allowed",
      );
      assert.deepEqual((yield* service.snapshot).tasks, []);
    }),
  );

  it.effect(
    "scheduled_run_finish preserves problems across calls, keeps threads visible, tracks streaks including interrupted runs, and clears on a clean run",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot();
        const task = yield* service.create(draft({ cadence: { kind: "manual" } }));
        const tools = makeScheduleToolHandlers({
          scheduledTasks: service,
          readThread: computer.callerState,
          threadsMode: Effect.succeed("auto"),
          providers: Effect.succeed([PROVIDER]),
          userDefaultModel: Effect.succeed(null),
          localTimeZone: "UTC",
        });

        // Run 1: reports a credential problem, then calls again with only
        // nothing_to_report: true. Earlier problems must survive and the
        // thread must stay unwrapped.
        const run1 = yield* service.runNow({ id: task.id });
        const thread1 = scheduledRunThreadId(task.id, run1.slotUtc);
        yield* eventually(
          computer.runs(task.id).pipe(Effect.map((rows) => rows[0]?.status === "started")),
          "run 1 started",
        );
        const turn1 = TurnId.make("run-1-turn");
        yield* computer.turnRuns(thread1, turn1);
        const scope1 = callerScope(thread1, true);
        const [firstFinish, secondFinish] = yield* Effect.all(
          [
            tools.scheduled_run_finish(scope1, {
              nothing_to_report: true,
              summary: "Could not reach GitHub.",
              problems: [
                { kind: "credentials", detail: "  GitHub token expired  " },
                { kind: "environment", detail: "   " },
              ],
            }),
            tools.scheduled_run_finish(scope1, {
              nothing_to_report: true,
              summary: "No PRs checked.",
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(firstFinish.outcome, "recorded");
        assert.include(firstFinish.detail ?? "", "stays visible");
        assert.equal(secondFinish.outcome, "recorded");
        // Follow-up call after the concurrent pair must also preserve the problem.
        const thirdFinish = yield* tools.scheduled_run_finish(scope1, {
          nothing_to_report: true,
          summary: "No PRs checked.",
        });
        assert.equal(thirdFinish.outcome, "recorded");
        assert.include(thirdFinish.detail ?? "", "stays visible");

        yield* service.onTurnEnd({
          threadId: thread1,
          turnId: turn1,
          outcome: "completed",
          error: undefined,
          pendingMessageId: scheduledRunMessageId(task.id, run1.slotUtc),
        });
        const ended1 = (yield* computer.runs(task.id))[0]!;
        assert.equal(ended1.status, "finished");
        assert.deepEqual(ended1.finish?.problems, [
          { kind: "credentials", detail: "GitHub token expired" },
        ]);
        const listedRuns1 = yield* service.listRuns({ id: task.id });
        assert.deepEqual(listedRuns1.runs[0]?.problems, [
          { kind: "credentials", detail: "GitHub token expired" },
        ]);
        assert.notEqual((yield* computer.thread(thread1))?.doneOverride?.state, "done");

        // Run 2: records a problem and is interrupted before finishing.
        yield* setClock("2026-10-20T09:00:00.000Z");
        const run2 = yield* service.runNow({ id: task.id });
        const thread2 = scheduledRunThreadId(task.id, run2.slotUtc);
        yield* eventually(
          computer
            .runs(task.id)
            .pipe(
              Effect.map(
                (rows) => rows.find((row) => row.slotUtc === run2.slotUtc)?.status === "started",
              ),
            ),
          "run 2 started",
        );
        const turn2 = TurnId.make("run-2-turn");
        yield* computer.turnRuns(thread2, turn2);
        yield* tools.scheduled_run_finish(callerScope(thread2, true), {
          nothing_to_report: false,
          problems: [
            { kind: "credentials", detail: "GitHub token still expired" },
            { kind: "tool_failure", detail: "gh exited 4" },
          ],
        });
        yield* service.onTurnEnd({
          threadId: thread2,
          turnId: turn2,
          outcome: "interrupted",
          error: undefined,
          pendingMessageId: scheduledRunMessageId(task.id, run2.slotUtc),
        });

        const after2 = (yield* service.getTask(task.id))!;
        assert.equal(after2.recentProblems?.consecutiveRuns, 2);
        assert.equal(after2.recentProblems?.latestAt, run2.slotUtc);
        assert.deepEqual(after2.recentProblems?.byKind, [
          { kind: "credentials", runs: 2, latestDetail: "GitHub token still expired" },
          { kind: "tool_failure", runs: 1, latestDetail: "gh exited 4" },
        ]);

        // schedule_list exposes both lastRun.problems and recentProblems for audits.
        const listed = yield* tools.schedule_list(scope1, {});
        assert.equal(listed.outcome, "ok");
        assert.equal(listed.tasks[0]?.recentProblems?.consecutiveRuns, 2);
        assert.equal(listed.tasks[0]?.lastRun?.problems?.length, 2);

        // Run 3: finishes cleanly with no problems; recentProblems clears.
        yield* setClock("2026-10-20T10:00:00.000Z");
        const run3 = yield* service.runNow({ id: task.id });
        const thread3 = scheduledRunThreadId(task.id, run3.slotUtc);
        yield* eventually(
          computer
            .runs(task.id)
            .pipe(
              Effect.map(
                (rows) => rows.find((row) => row.slotUtc === run3.slotUtc)?.status === "started",
              ),
            ),
          "run 3 started",
        );
        const turn3 = TurnId.make("run-3-turn");
        yield* computer.turnRuns(thread3, turn3);
        const cleanFinish = yield* tools.scheduled_run_finish(callerScope(thread3, true), {
          nothing_to_report: true,
          summary: "All good.",
        });
        assert.include(cleanFinish.detail ?? "", "filed away as read");
        yield* service.onTurnEnd({
          threadId: thread3,
          turnId: turn3,
          outcome: "completed",
          error: undefined,
          pendingMessageId: scheduledRunMessageId(task.id, run3.slotUtc),
        });

        const after3 = (yield* service.getTask(task.id))!;
        assert.isUndefined(after3.recentProblems);
        assert.equal(after3.lastRun?.status, "nothing_to_report");
      }),
  );

  it.effect("emits upcoming warm-up hints once per slot within the lead window when awake", () =>
    Effect.gen(function* () {
      const computer = yield* makeComputer;
      yield* setClock("2026-10-20T08:00:00.000Z");
      const service = yield* computer.boot();

      const recurringThreadId = ThreadId.make("recurring-thread-warmup");
      yield* computer.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-recurring-thread-warmup"),
        threadId: recurringThreadId,
        projectId: PROJECT,
        title: "Recurring check",
        modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: "2026-10-20T08:00:00.000Z",
      });

      const recurringTask = yield* service.create(
        draft({
          name: "Recurring thread task",
          runtimeMode: "full-access",
          cadence: { kind: "daily", time: { hour: 9, minute: 0 } },
          target: { kind: "thread", threadId: recurringThreadId },
        }),
      );
      const newThreadTask = yield* service.create(
        draft({
          name: "Fresh thread task",
          checkout: "worktree",
          cadence: { kind: "daily", time: { hour: 9, minute: 0 } },
          target: { kind: "new_thread" },
        }),
      );

      const hints: Array<ScheduledWarmUpHint> = [];
      assert.isDefined(service.upcomingWarmUps);
      yield* Effect.forkScoped(
        Stream.runForEach(service.upcomingWarmUps!, (hint) =>
          Effect.sync(() => {
            hints.push(hint);
          }),
        ),
      );
      yield* wallClockSleep(20);

      // Outside the 45s lead window: nothing emitted.
      yield* setClock("2026-10-20T08:58:00.000Z");
      yield* service.tick;
      yield* wallClockSleep(20);
      assert.equal(hints.length, 0);

      // Inside the lead window while only awake for upkeep: nothing emitted.
      yield* computer.setFullyAwake(false);
      yield* setClock("2026-10-20T08:59:30.000Z");
      yield* service.tick;
      yield* wallClockSleep(20);
      assert.equal(hints.length, 0);

      // Fully awake inside the lead window: both tasks emit once with clamped access.
      yield* computer.setFullyAwake(true);
      yield* service.tick;
      yield* eventually(
        Effect.sync(() => hints.length === 2),
        "both warm-up hints",
      );

      const threadHint = hints.find((hint) => hint.kind === "thread");
      assert.deepEqual(threadHint, {
        kind: "thread",
        taskId: recurringTask.id,
        slotUtc: "2026-10-20T09:00:00.000Z",
        threadId: recurringThreadId,
        participantId: null,
        modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
        runtimeMode: "auto",
      });

      const newThreadHint = hints.find((hint) => hint.kind === "new_thread");
      assert.deepEqual(newThreadHint, {
        kind: "new_thread",
        taskId: newThreadTask.id,
        slotUtc: "2026-10-20T09:00:00.000Z",
        threadId: scheduledRunThreadId(newThreadTask.id, "2026-10-20T09:00:00.000Z"),
        projectId: PROJECT,
        checkout: "worktree",
        modelSelection: { instanceId: CODEX, model: "gpt-6-astra" },
        runtimeMode: "auto",
        interactionMode: "default",
      });

      // A second tick before the slot does not duplicate warm-up hints.
      yield* setClock("2026-10-20T08:59:45.000Z");
      yield* service.tick;
      yield* wallClockSleep(20);
      assert.equal(hints.length, 2);
    }),
  );

  it.effect(
    "staggers simultaneous due launches without resumeLaunches racing the delayed run",
    () =>
      Effect.gen(function* () {
        const computer = yield* makeComputer;
        yield* setClock("2026-10-20T08:00:00.000Z");
        const service = yield* computer.boot({ burstStagger: Duration.millis(250) });

        const firstTask = yield* service.create(
          draft({
            name: "First burst task",
            cadence: { kind: "daily", time: { hour: 9, minute: 0 } },
          }),
        );
        const secondTask = yield* service.create(
          draft({
            name: "Second burst task",
            cadence: { kind: "daily", time: { hour: 9, minute: 0 } },
          }),
        );

        yield* setClock("2026-10-20T09:00:00.000Z");
        yield* service.tick;

        // Exactly one burst task launches right away; the second waits for the 250ms stagger.
        const burstStatuses = () =>
          Effect.all([computer.runs(firstTask.id), computer.runs(secondTask.id)]).pipe(
            Effect.map(([first, second]) => ({
              first: first[0]?.status,
              second: second[0]?.status,
              counts: [first.length, second.length] as const,
            })),
          );
        yield* eventually(
          burstStatuses().pipe(
            Effect.map(
              (state) =>
                (state.first === "started" && state.second === "launching") ||
                (state.first === "launching" && state.second === "started"),
            ),
          ),
          "exactly one burst task started while the other waits",
        );
        // Even if another tick / resumeLaunches runs before the stagger expires,
        // the delayed run stays registered in `launching` and is not started early.
        yield* service.tick;
        yield* wallClockSleep(30);
        const beforeStagger = yield* burstStatuses();
        assert.deepEqual(beforeStagger.counts, [1, 1]);
        assert.equal(
          [beforeStagger.first, beforeStagger.second].filter((s) => s === "started").length,
          1,
        );
        assert.equal(
          [beforeStagger.first, beforeStagger.second].filter((s) => s === "launching").length,
          1,
        );

        yield* TestClock.adjust("250 millis");
        yield* eventually(
          burstStatuses().pipe(
            Effect.map((state) => state.first === "started" && state.second === "started"),
          ),
          "both burst tasks started after stagger",
        );
        assert.deepEqual((yield* burstStatuses()).counts, [1, 1]);
      }),
  );
});
