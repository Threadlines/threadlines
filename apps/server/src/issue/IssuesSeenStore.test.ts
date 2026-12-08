import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  IssuesSeenStore,
  issuesSeenContainerKey,
  layer as IssuesSeenStoreLayer,
  make,
  makeMemoryIssuesSeenStore,
} from "./IssuesSeenStore.ts";

describe("IssuesSeenStore", () => {
  it("merges concurrent equal-timestamp updates monotonically without losing numbers", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryIssuesSeenStore();
        const initial = yield* store.snapshot;
        expect(initial.authEpoch).toBe(0);
        expect(initial.version).toBe(0);

        yield* Effect.all(
          [
            store.update({
              authEpoch: 0,
              upserts: [
                {
                  provider: "github",
                  host: "github.com",
                  container: "Threadlines/threadlines",
                  at: "2026-12-08T10:00:00Z",
                  numbers: [101, 102],
                },
              ],
            }),
            store.update({
              authEpoch: 0,
              upserts: [
                {
                  provider: "github",
                  host: "GITHUB.COM",
                  container: "threadlines/threadlines",
                  at: "2026-12-08T10:00:00Z",
                  numbers: [102, 103, 104],
                },
              ],
            }),
          ],
          { concurrency: "unbounded" },
        );

        // Older timestamp must never regress the stored watermark.
        yield* store.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "threadlines/threadlines",
              at: "2026-12-08T09:00:00Z",
              numbers: [99],
            },
          ],
        });

        return yield* store.snapshot;
      }),
    );

    expect(result.watermarks).toEqual([
      {
        provider: "github",
        host: "github.com",
        container: "threadlines/threadlines",
        at: "2026-12-08T10:00:00Z",
        numbers: [101, 102, 103, 104],
      },
    ]);
  });

  it("keeps more than 50 tied-timestamp issue numbers without dropping any", async () => {
    const tiedNumbers = Array.from({ length: 65 }, (_, index) => index + 1);
    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryIssuesSeenStore();
        return yield* store.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "org/repo",
              at: "2026-12-08T10:00:00Z",
              numbers: tiedNumbers,
            },
          ],
        });
      }),
    );

    expect(snapshot.watermarks[0]?.numbers).toEqual(tiedNumbers);
  });

  it("rejects stale pre-reset writes after clearAllAndBumpAuthEpoch", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryIssuesSeenStore();
        yield* store.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "org/repo",
              at: "2026-12-08T10:00:00Z",
              numbers: [1],
            },
          ],
        });

        const cleared = yield* store.clearAllAndBumpAuthEpoch;
        expect(cleared.authEpoch).toBe(1);
        expect(cleared.watermarks).toEqual([]);

        // Offline device replays an update stamped with authEpoch 0.
        const rejected = yield* store.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "org/repo",
              at: "2026-12-08T11:00:00Z",
              numbers: [2],
            },
          ],
        });

        return rejected;
      }),
    );

    expect(result.authEpoch).toBe(1);
    expect(result.watermarks).toEqual([]);
  });

  it("prunes removed workspace containers atomically using server-authoritative keys", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryIssuesSeenStore();
        yield* store.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "org/kept",
              at: "2026-12-08T10:00:00Z",
              numbers: [1],
            },
            {
              provider: "github",
              host: "github.com",
              container: "org/removed",
              at: "2026-12-08T10:00:00Z",
              numbers: [2],
            },
          ],
        });

        return yield* store.update({
          authEpoch: 0,
          upserts: [],
          authoritativeContainerKeys: new Set([
            issuesSeenContainerKey({
              provider: "github",
              host: "github.com",
              container: "org/kept",
            }),
          ]),
        });
      }),
    );

    expect(result.watermarks.map((entry) => entry.container)).toEqual(["org/kept"]);
  });

  it("streams initial snapshot and subsequent updates without gaps", async () => {
    const snapshots = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryIssuesSeenStore();
        const collector = yield* store.changes.pipe(
          Stream.take(3),
          Stream.runCollect,
          Effect.forkChild,
        );

        yield* Effect.yieldNow;
        yield* store.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "gitlab",
              host: "gitlab.com",
              container: "group/app",
              at: "2026-12-08T12:00:00Z",
              numbers: [7],
            },
          ],
        });
        yield* store.clearAllAndBumpAuthEpoch;

        return [...(yield* Fiber.join(collector))];
      }),
    );

    expect(snapshots).toHaveLength(3);
    expect(snapshots[0]?.version).toBe(0);
    expect(snapshots[1]?.watermarks).toHaveLength(1);
    expect(snapshots[2]?.authEpoch).toBe(1);
    expect(snapshots[2]?.watermarks).toEqual([]);
  });

  it("persists watermarks and authEpoch in SQLite across store reloads", async () => {
    const reloaded = await Effect.runPromise(
      Effect.gen(function* () {
        const store1 = yield* IssuesSeenStore;
        yield* store1.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "org/repo",
              at: "2026-12-08T10:00:00Z",
              numbers: [5, 8],
            },
          ],
        });
        yield* store1.clearAllAndBumpAuthEpoch;
        yield* store1.update({
          authEpoch: 1,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "org/repo",
              at: "2026-12-08T13:00:00Z",
              numbers: [9],
            },
          ],
        });

        // Reconstruct a fresh store instance against the same SQLite database.
        const store2 = yield* make;
        return yield* store2.snapshot;
      }).pipe(
        Effect.provide(IssuesSeenStoreLayer.pipe(Layer.provideMerge(SqlitePersistenceMemory))),
      ),
    );

    expect(reloaded.authEpoch).toBe(1);
    expect(reloaded.watermarks).toEqual([
      {
        provider: "github",
        host: "github.com",
        container: "org/repo",
        at: "2026-12-08T13:00:00Z",
        numbers: [9],
      },
    ]);
  });

  it("does not advance memory or publish snapshot when SQLite transaction fails", async () => {
    const SqlClient = await import("effect/sql/SqlClient");
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* IssuesSeenStore;
        // Seed one valid row first.
        yield* store.update({
          authEpoch: 0,
          upserts: [
            {
              provider: "github",
              host: "github.com",
              container: "org/repo",
              at: "2026-12-08T10:00:00Z",
              numbers: [1],
            },
          ],
        });
        // Drop the table to force the next transaction to fail.
        yield* sql`DROP TABLE issues_seen_watermarks`;

        const failedUpdate = yield* store
          .update({
            authEpoch: 0,
            upserts: [
              {
                provider: "github",
                host: "github.com",
                container: "org/repo",
                at: "2026-12-08T12:00:00Z",
                numbers: [2],
              },
            ],
          })
          .pipe(Effect.result);

        const failedReset = yield* store.clearAllAndBumpAuthEpoch.pipe(Effect.result);
        const after = yield* store.snapshot;
        return { failedUpdate, failedReset, after };
      }).pipe(
        Effect.provide(IssuesSeenStoreLayer.pipe(Layer.provideMerge(SqlitePersistenceMemory))),
      ),
    );

    expect(result.failedUpdate._tag).toBe("Failure");
    expect(result.failedReset._tag).toBe("Failure");
    expect(result.after.authEpoch).toBe(0);
    expect(result.after.version).toBe(1);
    expect(result.after.watermarks[0]?.numbers).toEqual([1]);
  });
});
