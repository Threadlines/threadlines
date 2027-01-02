import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  AuthSessionId,
  ProviderInstanceId,
  RELAY_DEVICE_SESSION_SUBJECT,
  ThreadId,
  ThreadMoveId,
  ThreadMoveRequestId,
  type OrchestrationThreadMove,
  type ThreadPendingMove,
} from "@threadlines/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { activeSqlWork, restartHistory, updateAccess, restartBlockers } from "./fleetUpdates.ts";
import { RestartAdmission } from "./restartAdmission.ts";

it.layer(NodeSqliteClient.layerMemory())("Fleet update rights and receipts", (it) => {
  it.effect("binds permission to one live paired session, including a relay phone", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const owner = AuthSessionId.make("owner");
      const client = AuthSessionId.make("phone");
      const next = AuthSessionId.make("replacement");
      const peer = AuthSessionId.make("peer");
      for (const [id, role, subject] of [
        [owner, "owner", "desktop"],
        [client, "client", RELAY_DEVICE_SESSION_SUBJECT],
        [next, "client", "one-time-token"],
        [peer, "peer", "peer"],
      ] as const) {
        yield* sql`INSERT INTO auth_sessions(session_id,role,subject,method,issued_at,expires_at)
        VALUES (${id},${role},${subject},'bearer-session-token','1970-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z')`;
      }
      const primary = updateAccess(sql, { sessionId: owner, role: "owner" });
      const phone = updateAccess(sql, { sessionId: client, role: "client" });
      assert.isFalse((yield* phone.read).allowed);
      assert.isFalse((yield* phone.read).forceAllowed);
      yield* Effect.flip(phone.set(next, true));
      yield* Effect.flip(primary.set(peer, true));
      yield* Effect.flip(primary.set(client, false, true));
      yield* Effect.flip(updateAccess(sql, { sessionId: peer, role: "client" }).read);
      yield* primary.set(client, true);
      assert.deepStrictEqual(yield* primary.read, {
        allowed: true,
        forceAllowed: true,
        grants: [client],
        forceGrants: [client],
      });
      assert.deepStrictEqual(yield* phone.read, { allowed: true, forceAllowed: true });
      // Existing grants with allow_force_app_updates = 0 also allow force restarts.
      yield* sql`UPDATE auth_sessions SET allow_force_app_updates = 0 WHERE session_id = ${client}`;
      assert.deepStrictEqual(yield* phone.read, { allowed: true, forceAllowed: true });
      assert.deepStrictEqual(yield* primary.read, {
        allowed: true,
        forceAllowed: true,
        grants: [client],
        forceGrants: [client],
      });
      // Legacy force-only toggle calls keep allow_app_updates intact.
      yield* primary.set(client, undefined, false);
      assert.deepStrictEqual(yield* phone.read, { allowed: true, forceAllowed: true });
      yield* primary.set(client, undefined, true);
      assert.deepStrictEqual(yield* phone.read, { allowed: true, forceAllowed: true });
      yield* primary.set(client, false);
      assert.deepStrictEqual(yield* phone.read, { allowed: false, forceAllowed: false });
      // Stale force-toggle requests never re-grant revoked app updates.
      yield* primary.set(client, undefined, false);
      assert.deepStrictEqual(yield* phone.read, { allowed: false, forceAllowed: false });
      yield* Effect.flip(primary.set(client, undefined, true));
      assert.deepStrictEqual(yield* phone.read, { allowed: false, forceAllowed: false });
      yield* primary.set(client, true);
      assert.deepStrictEqual(yield* phone.read, { allowed: true, forceAllowed: true });
      yield* sql`UPDATE auth_sessions SET revoked_at = '2026-01-01T00:00:00.000Z' WHERE session_id=${client}`;
      yield* Effect.flip(phone.read);
      yield* Effect.flip(primary.set(client, true));
      assert.isFalse((yield* updateAccess(sql, { sessionId: next, role: "client" }).read).allowed);
      yield* primary.set(next, true);
      yield* sql`UPDATE auth_sessions SET expires_at = '1969-12-31T00:00:00.000Z' WHERE session_id=${owner}`;
      yield* Effect.flip(primary.set(next, false));
    }),
  );

  it.effect("consumes a request once and verifies the first new backend's actual version", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const first = restartHistory(sql, "first");
      const settled: string[] = [];
      const second = restartHistory(sql, "second", (outcome) =>
        Effect.sync(() => void settled.push(outcome)),
      );
      yield* first.record("A", "2");
      assert.equal((yield* first.read("2"))?.outcome, "restarting");
      yield* Effect.flip(first.record("A", "2"));
      assert.equal((yield* second.read("1"))?.outcome, "unconfirmed");
      assert.equal((yield* second.read("2"))?.outcome, "unconfirmed");
      assert.deepStrictEqual(settled, ["unconfirmed"]);
      yield* second.record("B", "2");
      assert.deepStrictEqual(yield* restartHistory(sql, "third").read("2"), {
        requestId: "B",
        version: "2",
        outcome: "verified",
      });
      yield* Effect.flip(second.record("A", "2"));
    }),
  );

  it.effect("checks SQL transfer blockers only for unfinished moves", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      const before = "2026-12-18T09:50:00.000Z";
      const downloadedAt = "2026-12-18T10:00:00.000Z";
      const after = "2026-12-18T10:05:00.000Z";
      assert.deepStrictEqual(yield* activeSqlWork(sql, downloadedAt), {
        scheduled: false,
        incoming: false,
        archivedMoves: [],
      });

      const insertThread = (input: {
        id: string;
        title?: string;
        archivedAt?: string | null;
        deletedAt?: string | null;
        moveJson?: string | null;
        pendingMoveJson?: string | null;
        lastMoveOutcomeJson?: string | null;
      }) =>
        sql`INSERT INTO projection_threads(
          thread_id, project_id, title, model_selection_json, created_at, updated_at,
          archived_at, deleted_at, move_json, pending_move_json, last_move_outcome_json
        ) VALUES (
          ${input.id}, 'proj-1', ${input.title ?? input.id}, '{"provider":"codex","model":"gpt-5"}', ${downloadedAt}, ${downloadedAt},
          ${input.archivedAt ?? null}, ${input.deletedAt ?? null},
          ${input.moveJson ?? null}, ${input.pendingMoveJson ?? null}, ${input.lastMoveOutcomeJson ?? null}
        )`;

      const completedMove = JSON.stringify({
        transferId: "move-done",
        movedAway: { threadId: "remote-1", movedAt: downloadedAt },
      });
      const inFlightMove = JSON.stringify({
        transferId: "move-active",
        phase: "sending",
      });

      yield* insertThread({ id: "t-unarchived-done", moveJson: completedMove });
      yield* insertThread({
        id: "t-archived-done",
        archivedAt: downloadedAt,
        moveJson: completedMove,
      });
      yield* insertThread({
        id: "t-deleted-active",
        deletedAt: downloadedAt,
        moveJson: inFlightMove,
      });
      yield* insertThread({
        id: "t-archived-old-denied",
        archivedAt: downloadedAt,
        lastMoveOutcomeJson: JSON.stringify({ result: "not_moved", reason: "denied", at: before }),
      });
      assert.deepStrictEqual(yield* activeSqlWork(sql, downloadedAt), {
        scheduled: false,
        incoming: false,
        archivedMoves: [],
      });

      yield* insertThread({
        id: "t-archived-active",
        title: "Archived transfer",
        archivedAt: downloadedAt,
        moveJson: inFlightMove,
      });
      const activeArchived = yield* activeSqlWork(sql, downloadedAt);
      assert.deepStrictEqual(
        restartBlockers({
          threads: [],
          archivedMoves: activeArchived.archivedMoves,
          sessions: [],
          downloadedAt,
          scheduled: activeArchived.scheduled,
          incoming: activeArchived.incoming,
          terminals: 0,
          updating: false,
        }),
        {
          blockers: ["unfinished transfers (Archived transfer)"],
          hardBlockers: ["unfinished transfers (Archived transfer)"],
          failedMoves: [],
        },
      );

      yield* sql`UPDATE projection_threads SET move_json = ${completedMove} WHERE thread_id = 't-archived-active'`;
      assert.deepStrictEqual(yield* activeSqlWork(sql, downloadedAt), {
        scheduled: false,
        incoming: false,
        archivedMoves: [],
      });

      yield* insertThread({
        id: "t-archived-denied",
        title: "Denied move",
        archivedAt: downloadedAt,
        lastMoveOutcomeJson: JSON.stringify({ result: "not_moved", reason: "denied", at: after }),
      });
      yield* insertThread({
        id: "t-archived-cancelled",
        title: "Cancelled move",
        archivedAt: downloadedAt,
        lastMoveOutcomeJson: JSON.stringify({
          result: "not_moved",
          reason: "cancelled",
          at: after,
        }),
      });
      const deniedArchived = yield* activeSqlWork(sql, downloadedAt);
      assert.deepStrictEqual(
        restartBlockers({
          threads: [],
          archivedMoves: deniedArchived.archivedMoves,
          sessions: [],
          downloadedAt,
          scheduled: deniedArchived.scheduled,
          incoming: deniedArchived.incoming,
          terminals: 0,
          updating: false,
        }),
        {
          blockers: [],
          hardBlockers: [],
          failedMoves: [{ key: `t-archived-denied:${after}`, title: "Denied move" }],
        },
      );

      yield* sql`DELETE FROM projection_threads WHERE thread_id IN ('t-archived-denied', 't-archived-cancelled')`;
      yield* insertThread({
        id: "t-archived-pending",
        title: "Queued move",
        archivedAt: downloadedAt,
        pendingMoveJson: JSON.stringify({ requestId: "req-1" }),
      });
      const pendingArchived = yield* activeSqlWork(sql, downloadedAt);
      assert.deepStrictEqual(
        restartBlockers({
          threads: [],
          archivedMoves: pendingArchived.archivedMoves,
          sessions: [],
          downloadedAt,
          scheduled: pendingArchived.scheduled,
          incoming: pendingArchived.incoming,
          terminals: 0,
          updating: false,
        }),
        {
          blockers: ["unfinished transfers (Queued move)"],
          hardBlockers: ["unfinished transfers (Queued move)"],
          failedMoves: [],
        },
      );

      yield* sql`UPDATE projection_threads SET pending_move_json = NULL WHERE thread_id = 't-archived-pending'`;
      yield* sql`INSERT INTO link_moves(
        link_device_id, transfer_id, transfer_key, status, stage, manifest_json,
        bytes_received, thread_id, created_at, updated_at
      ) VALUES ('dev-1', 'tx-1', 'key-1', 'committed', 'arrived', '{}', 0, 't-1', ${downloadedAt}, ${downloadedAt})`;
      assert.deepStrictEqual(yield* activeSqlWork(sql, downloadedAt), {
        scheduled: false,
        incoming: false,
        archivedMoves: [],
      });

      yield* sql`UPDATE link_moves SET stage = 'applied' WHERE transfer_id = 'tx-1'`;
      assert.deepStrictEqual(yield* activeSqlWork(sql, downloadedAt), {
        scheduled: false,
        incoming: true,
        archivedMoves: [],
      });
    }),
  );
});

it.effect("refuses overlapping restarts and releases new work after a blocked restart", () =>
  Effect.gen(function* () {
    const gate = new RestartAdmission();
    const before = gate.idleRevision();
    const release = gate.reserve()!;
    assert.isNull(gate.idleRevision());
    assert.equal(gate.reserve(), null);
    let started = false;
    const work = yield* gate
      .admit(
        Effect.sync(() => {
          started = true;
          assert.isNull(gate.idleRevision());
          assert.equal(gate.reserve(), null);
        }),
      )
      .pipe(Effect.forkChild({ startImmediately: true }));
    assert.isFalse(started);
    release();
    yield* Fiber.join(work);
    assert.isTrue(started);
    assert.isNumber(gate.idleRevision());
    assert.notEqual(gate.idleRevision(), before);
    assert.isFunction(gate.reserve());
  }),
);

it.effect(
  "waits briefly for transient work in reserveWhenClear while rejecting critical work",
  () =>
    Effect.gen(function* () {
      const gate = new RestartAdmission();
      const initialCritical = gate.criticalIdleRevision();
      const transientDone = yield* Deferred.make<void>();
      const transient = yield* gate
        .admit(Deferred.await(transientDone))
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isNull(gate.idleRevision());
      assert.equal(gate.criticalIdleRevision(), initialCritical);
      assert.equal(gate.reserve(), null);

      const waiter = yield* gate
        .reserveWhenClear(1_000)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(transientDone, undefined);
      yield* Fiber.join(transient);
      const release = yield* Fiber.join(waiter);
      assert.isFunction(release);
      assert.isTrue(gate.restarting);
      assert.isNull(yield* gate.reserveWhenClear(1_000));
      release!();

      // Critical work rejects immediately and bumps criticalIdleRevision.
      const criticalDone = yield* Deferred.make<void>();
      const critical = yield* gate
        .admitCritical(Deferred.await(criticalDone))
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isNull(gate.criticalIdleRevision());
      assert.isNull(yield* gate.reserveWhenClear(1_000));
      yield* Deferred.succeed(criticalDone, undefined);
      yield* Fiber.join(critical);
      assert.notEqual(gate.criticalIdleRevision(), initialCritical);

      // Waiting for a transient task fails immediately if critical work starts.
      const slowDone = yield* Deferred.make<void>();
      const slow = yield* gate
        .admit(Deferred.await(slowDone))
        .pipe(Effect.forkChild({ startImmediately: true }));
      const waiting = yield* gate
        .reserveWhenClear(1_000)
        .pipe(Effect.forkChild({ startImmediately: true }));
      const critical2Done = yield* Deferred.make<void>();
      const critical2 = yield* gate
        .admitCritical(Deferred.await(critical2Done))
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isNull(yield* Fiber.join(waiting));
      yield* Deferred.succeed(critical2Done, undefined);
      yield* Deferred.succeed(slowDone, undefined);
      yield* Fiber.join(critical2);
      yield* Fiber.join(slow);

      // Timing out does not leave the gate held.
      const stuckDone = yield* Deferred.make<void>();
      const stuck = yield* gate
        .admit(Deferred.await(stuckDone))
        .pipe(Effect.forkChild({ startImmediately: true }));
      const timedOut = yield* gate
        .reserveWhenClear(500)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("500 millis");
      assert.isNull(yield* Fiber.join(timedOut));
      yield* Deferred.succeed(stuckDone, undefined);
      yield* Fiber.join(stuck);
      assert.isFalse(gate.restarting);
      const after = gate.reserve();
      assert.isFunction(after);
      after!();
    }),
);

it("checks all active provider sessions, scheduled work, transfers, terminals and agent updates", () => {
  const input: Parameters<typeof restartBlockers>[0] = {
    threads: [],
    sessions: [],
    downloadedAt: null,
    terminals: 0,
    scheduled: false,
    incoming: false,
    updating: false,
  };
  assert.deepStrictEqual(restartBlockers(input).blockers, []);
  assert.deepStrictEqual(restartBlockers(input).hardBlockers, []);
  const full = restartBlockers({
    ...input,
    terminals: 1,
    scheduled: true,
    incoming: true,
    updating: true,
    sessions: [
      { threadId: ThreadId.make("a"), status: "running" },
      { threadId: ThreadId.make("a"), status: "ready", pendingBackgroundTaskCount: 1 },
    ],
  });
  assert.deepStrictEqual(full.blockers, [
    "1 active thread",
    "background tasks",
    "scheduled work",
    "unfinished transfers",
    "1 terminal that may be busy",
    "an agent update",
  ]);
  assert.deepStrictEqual(full.hardBlockers, ["unfinished transfers", "an agent update"]);
});

it("requires approval and confirmation of a move started for a downloaded release", () => {
  const thread = {
    id: ThreadId.make("thread"),
    title: "Build",
    session: null,
    latestTurn: null,
    queuedFollowUps: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingChildApproval: false,
    pendingSecretRequest: false,
    pendingSettingsChange: false,
  };
  const input = {
    threads: [thread],
    sessions: [],
    incoming: false,
    scheduled: false,
    terminals: 0,
    updating: false,
    downloadedAt: "2026-12-11T14:00:00.000Z",
  };
  assert.deepStrictEqual(
    restartBlockers({ ...input, threads: [{ ...thread, hasPendingApprovals: true }] }).blockers,
    ["pending approvals or replies (Build)"],
  );
  assert.deepStrictEqual(
    restartBlockers({ ...input, threads: [{ ...thread, verificationStatus: "running" }] }).blockers,
    ["1 active thread (Build)"],
  );
  const outcome = {
    target: { environmentId: EnvironmentId.make("elsewhere"), label: "Laptop" },
    at: "2026-12-11T14:05:00.000Z",
  };
  for (const result of ["not_moved", "awaiting_approval", "moved"] as const) {
    const blockers = restartBlockers({
      ...input,
      threads: [{ ...thread, lastMoveOutcome: { ...outcome, result } }],
    });
    assert.equal(blockers.blockers.length, result === "awaiting_approval" ? 1 : 0);
    assert.equal(blockers.failedMoves.length, result === "not_moved" ? 1 : 0);
  }
});

it("ignores completed moved-away threads while blocking in-flight and queued moves", () => {
  const baseThread = {
    id: ThreadId.make("thread-moved"),
    title: "Build",
    session: null,
    latestTurn: null,
    queuedFollowUps: [],
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingChildApproval: false,
    pendingSecretRequest: false,
    pendingSettingsChange: false,
  };
  const baseInput = {
    sessions: [],
    incoming: false,
    scheduled: false,
    terminals: 0,
    updating: false,
    downloadedAt: "2026-12-18T09:00:00.000Z",
  };
  const activeMove: OrchestrationThreadMove = {
    transferId: ThreadMoveId.make("move-1"),
    target: { environmentId: EnvironmentId.make("mac"), label: "MacBook" },
    agent: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    phase: "sending",
    cancelRequested: false,
    startedAt: "2026-12-18T09:05:00.000Z",
  };
  const completedMove: OrchestrationThreadMove = {
    ...activeMove,
    movedAway: {
      threadId: ThreadId.make("thread-on-mac"),
      movedAt: "2026-12-18T09:06:00.000Z",
    },
  };
  const pendingMove: ThreadPendingMove = {
    requestId: ThreadMoveRequestId.make("req-1"),
    target: activeMove.target,
    mode: "when-done",
    stage: "waiting",
    requestedAt: "2026-12-18T09:05:00.000Z",
    requestedBy: { kind: "user" },
  };

  assert.deepStrictEqual(
    restartBlockers({
      ...baseInput,
      threads: [
        {
          ...baseThread,
          move: completedMove,
          lastMoveOutcome: {
            result: "moved",
            target: activeMove.target,
            transferId: activeMove.transferId,
            at: "2026-12-18T09:06:00.000Z",
          },
        },
      ],
    }),
    { blockers: [], hardBlockers: [], failedMoves: [] },
  );

  assert.deepStrictEqual(
    restartBlockers({
      ...baseInput,
      threads: [{ ...baseThread, move: activeMove }],
    }),
    {
      blockers: ["unfinished transfers (Build)"],
      hardBlockers: ["unfinished transfers (Build)"],
      failedMoves: [],
    },
  );

  assert.deepStrictEqual(
    restartBlockers({
      ...baseInput,
      threads: [{ ...baseThread, pendingMove }],
    }),
    {
      blockers: ["unfinished transfers (Build)"],
      hardBlockers: ["unfinished transfers (Build)"],
      failedMoves: [],
    },
  );

  assert.deepStrictEqual(
    restartBlockers({
      ...baseInput,
      threads: [{ ...baseThread, move: completedMove }],
      sessions: [{ threadId: baseThread.id, status: "running" }],
    }),
    { blockers: ["1 active thread (Build)"], hardBlockers: [], failedMoves: [] },
  );
});
