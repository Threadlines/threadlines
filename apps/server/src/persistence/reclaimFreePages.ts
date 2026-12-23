/**
 * Gives freed pages back to the disk while the database is in use. Only a
 * database with `auto_vacuum = INCREMENTAL` can: new ones have it since Dec
 * 2026, and older ones from their first `compact-db` on.
 *
 * @module reclaimFreePages
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { isIncompleteWalCheckpoint, SqliteWalCheckpointer } from "./walCheckpointer.ts";

/** `pragma_auto_vacuum` of a database that can. */
export const INCREMENTAL_AUTO_VACUUM = 2;

/** Pages reclaimed per yielded `PRAGMA incremental_vacuum` call (~1 MiB). */
const INCREMENTAL_VACUUM_PAGES_PER_BATCH = 256;
/** Cap on incremental vacuum batches per call (~64 MiB). */
const INCREMENTAL_VACUUM_MAX_BATCHES = 64;

export const makeReclaimFreePages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const walCheckpointer = yield* Effect.serviceOption(SqliteWalCheckpointer);

  const readFreePages = sql<{ readonly pages: number }>`
    SELECT freelist_count AS "pages" FROM pragma_freelist_count
  `.pipe(
    Effect.map((rows) => rows[0]?.pages ?? 0),
    Effect.orElseSucceed(() => 0),
  );

  /**
   * Returns freed pages to the OS in bounded yielded steps when the database
   * uses `auto_vacuum = INCREMENTAL` (mode 2). Mode-0 databases skip this
   * silently so live maintenance never stalls on a full VACUUM.
   *
   * When a `SqliteWalCheckpointer` is present, suspends `mmap_size` across the
   * incremental vacuum and trailing PASSIVE checkpoint so Windows `winTruncate`
   * can physically shrink the database file without hitting
   * `ERROR_USER_MAPPED_FILE`.
   */
  return (autoVacuumMode: number | null, deadlineMillis: number) =>
    Effect.gen(function* () {
      if (autoVacuumMode !== INCREMENTAL_AUTO_VACUUM) {
        return {
          reclaimedPages: 0,
          checkpointed: false,
          hitBudget: false,
          embeddedCheckpointDurationMillis: 0,
        };
      }
      const initialFreePages = yield* readFreePages;
      if (initialFreePages <= 0) {
        return {
          reclaimedPages: 0,
          checkpointed: false,
          hitBudget: false,
          embeddedCheckpointDurationMillis: 0,
        };
      }

      let hitBudget = false;
      const runVacuumBatches = Effect.gen(function* () {
        let reclaimed = 0;
        for (let batch = 0; batch < INCREMENTAL_VACUUM_MAX_BATCHES; batch += 1) {
          const before = yield* readFreePages;
          if (before <= 0) {
            break;
          }
          yield* sql.unsafe(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES_PER_BATCH});`);
          const after = yield* readFreePages;
          const delta = Math.max(0, before - after);
          reclaimed += delta;
          yield* Effect.yieldNow;
          if (delta === 0) {
            break;
          }
          if (
            batch + 1 < INCREMENTAL_VACUUM_MAX_BATCHES &&
            (yield* Clock.currentTimeMillis) >= deadlineMillis
          ) {
            hitBudget = true;
            break;
          }
        }
        return reclaimed;
      });

      if (Option.isSome(walCheckpointer)) {
        let checkpointed = false;
        let embeddedCheckpointDurationMillis = 0;
        const reclaimedPages = yield* walCheckpointer.value.withMmapSuspended(runVacuumBatches, {
          onCheckpoint: (result, durationMillis) => {
            checkpointed = result !== null && !isIncompleteWalCheckpoint(result);
            embeddedCheckpointDurationMillis += Math.max(0, durationMillis);
          },
        });
        return { reclaimedPages, checkpointed, hitBudget, embeddedCheckpointDurationMillis };
      }
      const reclaimedPages = yield* runVacuumBatches;
      return {
        reclaimedPages,
        checkpointed: false,
        hitBudget,
        embeddedCheckpointDurationMillis: 0,
      };
    });
});
