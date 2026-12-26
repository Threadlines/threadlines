import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  findCarriedUsage,
  UsageCarriedSessions,
  UsageCarriedSessionsLive,
  type CarriedSession,
  type UsageFile,
} from "./UsageCarriedSessions.ts";
import { EMPTY_TOTALS, type UsageRecord } from "./usageTranscripts.ts";

const id = (digit: number) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`;
const at = (minute: number) => `2026-08-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

it.effect("finds the sessions of the chats that landed, room agents included", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const claude = (digit: number) => ({ driver: "claudeAgent", cursor: { resume: id(digit) } });
    const codex = (digit: number) => ({
      driver: "codex",
      cursor: { threadId: id(digit).toUpperCase() },
    });
    const pi = (digit: number) => ({
      driver: "pi",
      cursor: { sessionFile: `sessions/--work--/2026-08-01T00-00-00-000Z_${id(digit)}.jsonl` },
    });
    type Session = { readonly driver: string; readonly cursor: object };
    const landed = (input: {
      readonly as: string;
      readonly from: string;
      readonly minute: number;
      readonly session?: Session;
      readonly participants?: ReadonlyArray<{ readonly session?: Session }>;
      readonly status?: string;
      readonly updated?: number;
    }) => sql`
      INSERT INTO link_moves (
        link_device_id, transfer_id, transfer_key, status, manifest_json, thread_id,
        created_at, updated_at
      )
      VALUES ('device', ${input.as}, ${input.as}, ${input.status ?? "committed"},
        ${JSON.stringify({
          source: { threadId: input.from },
          session: input.session,
          thread: { room: { participants: input.participants } },
        })},
        ${input.as}, ${at(input.minute - 1)}, ${at(input.updated ?? input.minute)})
    `;
    const thread = (threadId: string, movedFrom: object | null, move: object | null) => sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        pending_approval_count, pending_user_input_count, has_actionable_proposed_plan,
        created_at, updated_at, moved_from_json, move_json
      )
      VALUES (${threadId}, 'project', 'Chat', '{}', 'full-access', 'default', 0, 0, 0,
        ${at(0)}, ${at(0)}, ${movedFrom && JSON.stringify(movedFrom)},
        ${move && JSON.stringify(move)})
    `;
    const leftFor = (threadId: string, minute: number) => ({
      startedAt: at(minute),
      movedAway: { threadId, movedAt: at(minute + 1) },
    });
    const runs = (key: string, session: Session) => sql`
      INSERT INTO provider_session_runtime (
        thread_id, provider_name, adapter_key, status, last_seen_at, resume_cursor_json
      )
      VALUES (${key}, ${session.driver}, ${session.driver}, 'stopped', ${at(0)},
        ${JSON.stringify(session.cursor)})
    `;

    // A room that had left this computer before, and came straight back. Its
    // agents have gone on since, and its move was updated when they did.
    const room = "aaaaaaaa-1111-4111-8111-111111111111";
    yield* thread("room before", null, leftFor("room there", 10));
    yield* landed({
      as: room,
      from: "room there",
      minute: 20,
      updated: 25,
      session: claude(1),
      participants: [{}, { session: codex(2) }, { session: pi(3) }],
    });
    yield* thread(room, { movedAt: at(20) }, null);
    yield* runs(room, claude(4));
    yield* runs(`${room}__agent__${id(9)}`, codex(2));
    // A chat that came back by way of a third computer, and left again since.
    yield* thread("chat before", null, leftFor("second computer", 12));
    yield* runs("chat before", codex(5));
    yield* landed({ as: "chat", from: "third computer", minute: 22, session: codex(5) });
    yield* thread("chat", { movedAt: at(22) }, leftFor("fourth computer", 30));
    yield* runs("chat", codex(5));
    // None of these brought a session that counts here.
    yield* landed({ as: "early", from: "a", minute: 5, session: claude(6) });
    yield* landed({ as: "dropped", from: "b", minute: 21, session: pi(6), status: "aborted" });
    yield* landed({ as: "summary", from: "c", minute: 23 });
    yield* runs("summary", claude(7));
    yield* landed({
      as: "unknown",
      from: "d",
      minute: 24,
      session: { driver: "fx", cursor: { sessionId: id(6) } },
    });

    const carried = yield* Effect.flatMap(UsageCarriedSessions, (sessions) =>
      sessions.landedSince(Date.parse(at(15))),
    );

    const times = (landedAt: number, leftAt: number) => ({
      offeredAtMs: Date.parse(at(landedAt - 1)),
      landedAtMs: Date.parse(at(landedAt)),
      leftAtMs: Date.parse(at(leftAt)),
    });
    assert.sameDeepMembers(
      [...carried],
      [
        { provider: "claude", sessionId: id(1), ...times(20, 10) },
        { provider: "codex", sessionId: id(2), ...times(20, 10) },
        { provider: "pi", sessionId: id(3), ...times(20, 10) },
        { provider: "claude", sessionId: id(4), ...times(20, 10) },
        { provider: "codex", sessionId: id(5), ...times(22, 12) },
      ],
    );
  }).pipe(
    Effect.provide(
      UsageCarriedSessionsLive.pipe(
        Layer.provideMerge(SqlitePersistenceMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it("keeps counting what was spent here before the move", () => {
  type Provider = CarriedSession["provider"];
  const session = (
    provider: Provider,
    digit: number,
    leftAtMs: number | null = null,
  ): CarriedSession => ({
    provider,
    sessionId: id(digit),
    offeredAtMs: 100,
    landedAtMs: 200,
    leftAtMs,
  });
  const record = (
    provider: Provider,
    timestampMs: number,
    dedupeKey: string | null,
  ): UsageRecord => ({
    provider,
    timestampMs,
    model: "model",
    sessionId: "",
    totals: EMPTY_TOTALS,
    cacheCreation1hTokens: 0,
    reportedCostUsd: null,
    dedupeKey,
  });
  const file = (path: string, birthtimeMs: number, records: UsageRecord[]): UsageFile => ({
    path,
    birthtimeMs,
    provider: records[0]!.provider,
    records,
  });
  /** Which records of each file came with a move. */
  const carriedIn = (
    files: ReadonlyArray<UsageFile>,
    sessions: ReadonlyArray<CarriedSession>,
    platform: NodeJS.Platform = "darwin",
  ) => {
    const isCarried = findCarriedUsage(files, sessions, platform);
    return files.map(({ path, records }) => records.map((entry) => isCarried(path, entry)));
  };

  // Claude, back by way of a third computer: only the file it left behind says
  // which part was spent here. It goes on in a new file that repeats it all.
  const here = record("claude", 40, "here");
  const there = record("claude", 60, "there");
  const since = record("claude", 210, "since");
  const leftBehind = file("/claude/left-behind.jsonl", 40, [here]);
  const cameBack = file(`/claude/${id(1)}.jsonl`, 150, [here, there]);
  const goesOn = file(`/claude/${id(2)}.jsonl`, 205, [here, there, since]);
  const claude = [session("claude", 1), session("claude", 2)];
  assert.deepEqual(carriedIn([leftBehind, cameBack, goesOn], claude), [
    [false],
    [false, true],
    [false, true, false],
  ]);
  // Claude deletes the file that came with the move once it is old enough.
  assert.deepEqual(carriedIn([leftBehind, goesOn], claude), [[false], [false, true, false]]);

  // Codex goes on in the same file, and its records have no key.
  const rollout = (folder: string, birthtimeMs: number, times: ReadonlyArray<number>) =>
    file(
      `/${folder}/rollout-${id(3)}.jsonl`,
      birthtimeMs,
      times.map((time) => record("codex", time, null)),
    );
  const first = [session("codex", 3)];
  const back = [session("codex", 3, 50)];
  assert.deepEqual(carriedIn([rollout("codex", 150, [40, 60, 210])], first), [[true, true, false]]);
  assert.deepEqual(carriedIn([rollout("codex", 150, [40, 60, 210])], back), [[false, true, false]]);
  // Two servers sharing one folder: the move wrote nothing, there or back.
  const shared = [rollout("codex", 30, [40, 60, 210])];
  assert.deepEqual(carriedIn(shared, first), [[false, false, false]]);
  assert.deepEqual(carriedIn(shared, back), [[false, false, false]]);
  // On Windows the file that replaced the one left behind can have its age.
  assert.deepEqual(carriedIn(shared, back, "win32"), [[false, true, false]]);
  // Back in another Codex folder, next to the file it left behind.
  assert.deepEqual(
    carriedIn([rollout("codex", 30, [40]), rollout("codex-work", 150, [40, 60, 210])], back),
    [[false], [true, true, false]],
  );
});
