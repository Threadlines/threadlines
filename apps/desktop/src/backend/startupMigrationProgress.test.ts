import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  StartupMigrationTracker,
  parseMigrationDurationMillis,
} from "./startupMigrationProgress.ts";

describe("parseMigrationDurationMillis", () => {
  it("reads explicit millisecond totals and human-formatted durations", () => {
    assert.equal(parseMigrationDurationMillis("6s 474ms (6474ms, CPU 841ms)"), 6474);
    assert.equal(parseMigrationDurationMillis("under 1ms (0ms, CPU under 1ms)"), 0);
    assert.equal(parseMigrationDurationMillis("8s 144ms"), 8144);
    assert.equal(parseMigrationDurationMillis("1m 12s 50ms"), 72050);
    assert.equal(parseMigrationDurationMillis("under 1ms"), 0);
    assert.equal(parseMigrationDurationMillis("250ms"), 250);
  });
});

describe("StartupMigrationTracker", () => {
  it("tracks split chunks, step progress, and slowest migration across attempts", () => {
    const tracker = new StartupMigrationTracker();

    // Split a single log line across two chunks with ANSI escapes.
    assert.isFalse(
      tracker.pushChunk(
        "stdout",
        "\u001b[32m[10:00:01.000] INFO (#34): Running migration 126_DropRedundantIndexes ",
      ),
    );
    assert.isTrue(tracker.pushChunk("stdout", "(126 of 127) [step 1 of 2]\u001b[0m\n"));

    const running126 = tracker.snapshot();
    assert.isTrue(Option.isSome(running126.running));
    assert.deepEqual(Option.getOrUndefined(running126.running), {
      id: 126,
      name: "DropRedundantIndexes",
      total: 127,
      step: 1,
      pendingTotal: 2,
    });

    assert.isTrue(
      tracker.pushChunk(
        "stdout",
        "[10:00:07.474] INFO (#34): Finished migration 126_DropRedundantIndexes in 6s 474ms (6474ms, CPU 841ms)\n",
      ),
    );

    // Process exits before 127 finishes; next attempt runs only 127.
    tracker.beginAttempt();
    assert.isTrue(
      tracker.pushChunk(
        "stdout",
        "[10:00:09.000] INFO (#34): Running migration 127_ProjectionRoomMainParticipant (127 of 127) [step 1 of 1]\n" +
          "[10:00:09.003] INFO (#34): Finished migration 127_ProjectionRoomMainParticipant in 3ms (3ms, CPU 2ms)\n" +
          "[10:00:09.004] INFO (#34): Migrations ran successfully in 3ms\n",
      ),
    );

    const finalSnap = tracker.snapshot();
    assert.isTrue(Option.isNone(finalSnap.running));
    assert.isTrue(finalSnap.allFinishedInCurrentRun);
    assert.deepEqual(finalSnap.telemetry, {
      migrationsRun: 2,
      migrationDurationMs: 6477,
      slowestMigrationId: 126,
      slowestMigrationMs: 6474,
    });
  });

  it("does not double-count an already-applied migration skipped on retry", () => {
    const tracker = new StartupMigrationTracker();
    tracker.pushChunk(
      "stdout",
      "[10:00:01.000] INFO (#34): Finished migration 126_DropRedundantIndexes in 5s (5000ms, CPU 500ms)\n",
    );
    tracker.beginAttempt();
    tracker.pushChunk(
      "stdout",
      "[10:00:02.000] INFO (#34): Finished migration 126_DropRedundantIndexes in 1ms (1ms, CPU 1ms) (already applied)\n",
    );
    assert.deepEqual(tracker.snapshot().telemetry, {
      migrationsRun: 1,
      migrationDurationMs: 5000,
      slowestMigrationId: 126,
      slowestMigrationMs: 5000,
    });
  });

  it("follows a compaction without counting it as a migration", () => {
    const tracker = new StartupMigrationTracker();
    assert.isFalse(tracker.snapshot().compacting);
    assert.isTrue(tracker.pushChunk("stdout", "Compacting the database before opening it\n"));
    assert.isTrue(tracker.snapshot().compacting);

    // The line of a compaction that failed ends the wait too.
    assert.isTrue(
      tracker.pushChunk(
        "stdout",
        "Finished compacting the database in 2m 51s (171000ms), which failed: The drive needed 3.2 GB more free space to finish shrinking.\n",
      ),
    );
    const finished = tracker.snapshot();
    assert.isFalse(finished.compacting);
    assert.equal(finished.compactionMs, 171_000);
    assert.equal(finished.telemetry.migrationsRun, 0);

    // A process that dies while compacting must not leave the next one waiting.
    tracker.pushChunk("stdout", "Compacting the database before opening it\n");
    tracker.beginAttempt();
    assert.isFalse(tracker.snapshot().compacting);
    assert.equal(tracker.snapshot().compactionMs, 0);
  });
});
