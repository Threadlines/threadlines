import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  AuthSessionId,
  RELAY_DEVICE_SESSION_SUBJECT,
  ThreadId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { restartHistory, updateAccess, restartBlockers } from "./fleetUpdates.ts";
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
      yield* Effect.flip(phone.set(next, true));
      yield* Effect.flip(primary.set(peer, true));
      yield* Effect.flip(updateAccess(sql, { sessionId: peer, role: "client" }).read);
      yield* primary.set(client, true);
      assert.deepStrictEqual(yield* primary.read, { allowed: true, grants: [client] });
      assert.deepStrictEqual(yield* phone.read, { allowed: true });
      yield* primary.set(client, false);
      assert.isFalse((yield* phone.read).allowed);
      yield* primary.set(client, true);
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
      const second = restartHistory(sql, "second");
      yield* first.record("A", "2");
      assert.equal((yield* first.read("2"))?.outcome, "restarting");
      yield* Effect.flip(first.record("A", "2"));
      assert.equal((yield* second.read("1"))?.outcome, "unconfirmed");
      assert.equal((yield* second.read("2"))?.outcome, "unconfirmed");
      yield* second.record("B", "2");
      assert.deepStrictEqual(yield* restartHistory(sql, "third").read("2"), {
        requestId: "B",
        version: "2",
        outcome: "verified",
      });
      yield* Effect.flip(second.record("A", "2"));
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
  assert.deepStrictEqual(
    restartBlockers({
      ...input,
      terminals: 1,
      scheduled: true,
      incoming: true,
      updating: true,
      sessions: [
        { threadId: ThreadId.make("a"), status: "running" },
        { threadId: ThreadId.make("a"), status: "ready", pendingBackgroundTaskCount: 1 },
      ],
    }).blockers,
    [
      "1 active thread",
      "background tasks",
      "scheduled work",
      "unfinished transfers",
      "1 terminal that may be busy",
      "an agent update",
    ],
  );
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
