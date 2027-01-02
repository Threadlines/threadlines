// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import {
  StorageError,
  type StorageDrive,
  type StorageDriveOffer,
  type StorageItem,
  type StorageSnapshot,
} from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { ClearInput, ClearOutcome, StorageSource } from "./catalog/source.ts";
import { makeSavedState } from "./savedState.ts";
import { makeStorageJobs, type StorageClearSummary, type StorageJobsDeps } from "./storageJobs.ts";
import { type Measured, StorageMeasureError } from "./StorageMeasure.ts";

const MB = 1_000_000;

interface FakeSource {
  readonly id: string;
  readonly mb: number;
  readonly parts?: Readonly<Record<string, number>>;
  readonly clear?: (input: ClearInput) => Effect.Effect<ClearOutcome>;
}

/** One folder, one line and one row, all under the same id. */
const source = (fake: FakeSource): StorageSource => ({
  id: `source-${fake.id}`,
  collect: Effect.succeed({
    requests: [{ key: fake.id, path: `/caches/${fake.id}`, count: "allocated" }],
    describe: (sizes) => {
      const bytes = sizes.get(fake.id)?.bytes ?? null;
      const item: StorageItem = {
        id: fake.id,
        group: "safe",
        title: fake.id,
        detail: "",
        bytes,
        parts: Object.entries(fake.parts ?? {}).map(([id, mb]) => ({
          id,
          title: id,
          bytes: mb * MB,
          selectable: true,
        })),
      };
      return {
        lines: [{ id: fake.id, category: "caches", title: fake.id, bytes }],
        items: [{ item, lineIds: [fake.id] }],
      };
    },
    clear: (input) =>
      input.itemId === fake.id
        ? (fake.clear?.(input) ?? Effect.succeed({ status: "done", freedBytes: fake.mb * MB }))
        : null,
  }),
});

const setUp = (
  fakes: ReadonlyArray<FakeSource>,
  overrides?: Partial<StorageJobsDeps> & { readonly folder?: string },
) =>
  Effect.gen(function* () {
    const folder =
      overrides?.folder ??
      NodeFs.realpathSync.native(
        NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "storage-jobs-")),
      );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFs.rmSync(folder, { recursive: true, force: true })),
    );
    const disk = { free: 400 * MB, scans: 0 };
    const jobs = yield* makeStorageJobs({
      platform: "darwin",
      measure: {
        drives: Effect.sync((): StorageDrive[] => [
          { id: "/", name: "Disk", totalBytes: 1_000 * MB, freeBytes: disk.free, main: true },
        ]),
        measure: (requests) =>
          Effect.sync(() => {
            disk.scans += 1;
            return new Map(
              requests.map(({ key, path }): [string, Measured] => [
                key,
                {
                  key,
                  path,
                  bytes: fakes.find(({ id }) => id === key)!.mb * MB,
                  files: 1,
                  unreadable: 0,
                  exact: true,
                  missing: false,
                  children: [],
                  folders: [],
                },
              ]),
            );
          }),
      },
      sources: fakes.map(source),
      saved: makeSavedState(folder),
      onBattery: Effect.succeed(false),
      onMainDrive: () => Effect.succeed(true),
      offerDrive: () => Effect.succeed(null),
      useDrive: () => Effect.void,
      recover: Effect.void,
      ...overrides,
    });
    const until = (test: (snapshot: StorageSnapshot) => boolean) =>
      jobs.subscribe({}).pipe(
        Stream.filter(test),
        Stream.runHead,
        Effect.map((found) => (found._tag === "Some" ? found.value : assert.fail("no snapshot"))),
      );
    const scanned = Effect.gen(function* () {
      yield* jobs.scan;
      const { report } = yield* until(({ scan }) => scan === null);
      return report ?? assert.fail("no report");
    });
    const finished = until(({ job }) => job !== null && job.finishedAt !== null);
    return { jobs, disk, folder, until, scanned, finished };
  });

const refused = <A>(effect: Effect.Effect<A, StorageError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map(({ code }) => code),
  );

describe("clearing", () => {
  it.effect("does the rows in order and leaves a report that says what came free", () =>
    Effect.gen(function* () {
      const cleared: string[] = [];
      const seen: Array<ReadonlySet<string> | null> = [];
      const summary = yield* Deferred.make<StorageClearSummary>();
      const { jobs, disk, scanned, finished } = yield* setUp(
        [
          {
            id: "npm",
            mb: 100,
            clear: () =>
              Effect.sync(() => {
                cleared.push("npm");
                disk.free += 100 * MB;
                return { status: "done", freedBytes: 100 * MB };
              }),
          },
          {
            id: "trees",
            mb: 60,
            parts: { a: 40, b: 20 },
            clear: ({ partIds }) =>
              Effect.sync(() => {
                cleared.push("trees");
                seen.push(partIds);
                disk.free += 40 * MB;
                return { status: "done", freedBytes: 40 * MB, clearedPartIds: ["a"] };
              }),
          },
          {
            id: "pip",
            mb: 5,
            clear: () =>
              Effect.succeed({ status: "skipped", freedBytes: null, message: "pip is running." }),
          },
          { id: "broken", mb: 5, clear: () => Effect.die(new Error("no")) },
        ],
        { cleared: (done) => Effect.asVoid(Deferred.succeed(summary, done)) },
      );
      const { scanId } = yield* scanned;
      yield* jobs.run({
        scanId,
        requestId: "one",
        items: [
          { itemId: "npm" },
          { itemId: "trees", partIds: ["a", "not offered"] },
          { itemId: "pip" },
          { itemId: "broken" },
        ],
      });
      const { job, report } = yield* finished;

      assert.deepStrictEqual(cleared, ["npm", "trees"]);
      assert.deepStrictEqual(seen, [new Set(["a"])]);
      assert.deepStrictEqual(
        job?.items.map(({ itemId, status, freedBytes }) => [itemId, status, freedBytes]),
        [
          ["npm", "done", 100 * MB],
          ["trees", "done", 40 * MB],
          ["pip", "skipped", null],
          ["broken", "failed", null],
        ],
      );
      assert.strictEqual(job?.items[2]?.message, "pip is running.");
      assert.deepStrictEqual(yield* Deferred.await(summary), {
        sources: ["source-broken", "source-npm", "source-pip", "source-trees"],
        doneCount: 2,
        skippedCount: 1,
        failedCount: 1,
        freedBytes: 140 * MB,
      });
      const rows = new Map(report?.items.map((item) => [item.id, item]));
      assert.deepStrictEqual(rows.get("npm")?.cleared, { freedBytes: 100 * MB });
      assert.deepStrictEqual(
        rows.get("trees")?.parts.map(({ id }) => id),
        ["b"],
      );
      assert.isUndefined(rows.get("pip")?.cleared);
      assert.isUndefined(rows.get("broken")?.cleared);
      assert.strictEqual(report?.drive.freeBytes, 540 * MB);
      assert.strictEqual(
        report?.categories.reduce((sum, category) => sum + category.bytes, 0),
        460 * MB,
      );
    }),
  );

  it.effect("lets a source whose rows share files describe itself again", () =>
    Effect.gen(function* () {
      let incomplete = false;
      const seen: Array<ReadonlyArray<string>> = [];
      const row = (id: string, mb: number, paths: ReadonlyArray<string>) => ({
        item: { id, group: "safe", title: id, detail: "", bytes: mb * MB, parts: [] } as const,
        lineIds: [],
        paths,
      });
      const trees: StorageSource = {
        id: "worktrees",
        collect: Effect.succeed({
          requests: ["packages", "files"].map((key) => ({ key, path: `/${key}`, count: "freed" })),
          describe: (sizes) => {
            const left = [...sizes].map(([id, { bytes }]) => ({ id, bytes: bytes ?? 0 }));
            const sum = left.reduce((total, { bytes }) => total + bytes, 0);
            return {
              incomplete,
              lines: left.map(({ id, bytes }) => ({ id, category: "worktrees", title: id, bytes })),
              items: [
                ...(sizes.has("packages") ? [row("build", 40, ["/a", "/b"])] : []),
                ...(sizes.has("files")
                  ? [row("idle", sum / MB, sizes.has("packages") ? ["/a"] : [])]
                  : []),
              ],
              notes: { worktrees: `${left.length} on another drive.` },
            };
          },
          clear: ({ itemId, sizes, paths }) =>
            Effect.sync((): ClearOutcome => {
              seen.push(paths);
              const left = new Map(sizes);
              left.delete("packages");
              if (itemId === "idle") left.delete("files");
              return { status: "done", freedBytes: 40 * MB, message: "One stays.", sizes: left };
            }),
        }),
      };
      const run = (cut: boolean, ...itemIds: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          incomplete = false;
          const { jobs, disk, scanned, finished, until } = yield* setUp(
            [
              { id: "packages", mb: 40 },
              { id: "files", mb: 20 },
            ],
            { sources: [trees] },
          );
          const { scanId } = yield* scanned;
          incomplete = cut;
          const items = itemIds.map((itemId) => ({ itemId }));
          yield* jobs.run({ scanId, requestId: "one", items });
          const { report, job } = yield* finished;
          yield* jobs.subscribe({ scanIfStale: true }).pipe(Stream.runHead);
          yield* until(({ scan }) => scan === null);
          return {
            scans: disk.scans,
            rows: report?.items.map((item) => [
              item.id,
              item.bytes! / MB,
              item.cleared !== undefined,
            ]),
            lines: report?.categories[0]?.lines.map(({ id }) => id),
            note: report?.categories[0]?.note,
            message: job?.items[0]?.message,
          };
        });
      assert.deepStrictEqual(yield* run(false, "build"), {
        scans: 1,
        rows: [
          ["idle", 20, false],
          ["build", 40, true],
        ],
        lines: ["files"],
        note: "1 on another drive.",
        message: "One stays.",
      });
      // Git's list can't be read just now, which is no sign that a row is gone.
      assert.deepStrictEqual(yield* run(true, "build"), {
        scans: 2,
        rows: [
          ["idle", 60, false],
          ["build", 40, true],
        ],
        lines: ["packages", "files"],
        note: "2 on another drive.",
        message: "One stays. Scan again to see what is left.",
      });
      // Each row hears what it counted at the start, not after the one before it.
      seen.length = 0;
      yield* run(false, "build", "idle");
      assert.deepStrictEqual(seen, [["/a", "/b"], ["/a"]]);
    }),
  );

  it.effect("says when all it freed was on another drive", () =>
    Effect.gen(function* () {
      const freed = (id: string): FakeSource => ({
        id,
        mb: 10,
        clear: () => Effect.succeed({ status: "done", freedBytes: 10 * MB, lineIds: [id] }),
      });
      const { jobs, scanned, finished } = yield* setUp(
        [
          freed("npm"),
          freed("gradle"),
          {
            ...freed("build"),
            clear: ({ sizes }) =>
              Effect.succeed({
                status: "done",
                freedBytes: 10 * MB,
                sizes: new Map([...sizes].filter(([key]) => key !== "build")),
              }),
          },
        ],
        { onMainDrive: (path) => Effect.succeed(path === "/caches/npm") },
      );
      const { scanId } = yield* scanned;
      const items = ["npm", "gradle", "build"].map((itemId) => ({ itemId }));
      yield* jobs.run({ scanId, requestId: "one", items });
      const { job } = yield* finished;
      assert.deepStrictEqual(
        job?.items.map(({ itemId, onOtherDrive }) => [itemId, onOtherDrive]),
        [
          ["npm", undefined],
          ["gradle", true],
          ["build", true],
        ],
      );
    }),
  );

  it.effect("runs a request once, however often it is sent", () =>
    Effect.gen(function* () {
      let runs = 0;
      const { jobs, scanned, finished, folder } = yield* setUp([
        {
          id: "npm",
          mb: 100,
          clear: () =>
            Effect.sync(() => {
              runs += 1;
              return { status: "done", freedBytes: 100 * MB };
            }),
        },
      ]);
      const { scanId } = yield* scanned;
      const request = { scanId, requestId: "one", items: [{ itemId: "npm" }] };
      yield* Effect.all([jobs.run(request), jobs.run(request)], { concurrency: 2 });
      yield* finished;
      const again = yield* jobs.run(request);
      assert.isNotNull(again.finishedAt);
      assert.strictEqual(runs, 1);

      // The same phone, after the server restarted.
      const later = yield* setUp([{ id: "npm", mb: 100, clear: () => assert.fail("ran again") }], {
        folder,
      });
      assert.strictEqual((yield* later.jobs.run(request)).items[0]?.status, "done");
    }),
  );

  it.effect("keeps the next request on record while the last save is still under way", () =>
    Effect.gen(function* () {
      const folder = NodeFs.realpathSync.native(
        NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "storage-jobs-")),
      );
      const state = makeSavedState(folder);
      const hold = yield* Deferred.make<void>();
      let held = false;
      const inClear = yield* Deferred.make<void>();
      const settled = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 100)));
      const { jobs, scanned, finished } = yield* setUp(
        [
          { id: "npm", mb: 100 },
          {
            id: "pip",
            mb: 50,
            clear: () => Deferred.succeed(inClear, undefined).pipe(Effect.andThen(Effect.never)),
          },
        ],
        {
          folder,
          saved: {
            ...state,
            writeJobs: (list) => {
              if (held || !list[0]?.finishedAt) return state.writeJobs(list);
              held = true;
              return Deferred.await(hold).pipe(Effect.andThen(state.writeJobs(list)));
            },
          },
        },
      );
      const { scanId } = yield* scanned;
      yield* jobs.run({ scanId, requestId: "one", items: [{ itemId: "npm" }] });
      yield* finished;
      const next = yield* jobs
        .run({ scanId, requestId: "two", items: [{ itemId: "pip" }] })
        .pipe(Effect.forkChild);
      yield* settled;
      yield* Deferred.succeed(hold, undefined);
      yield* Fiber.join(next);
      yield* Deferred.await(inClear);
      yield* settled;
      const kept = yield* state.readJobs;
      assert.deepStrictEqual(
        kept.map(({ requestId }) => requestId),
        ["two", "one"],
      );
    }),
  );

  it.effect("refuses an old list, a cleared row, and a second job", () =>
    Effect.gen(function* () {
      const hold = yield* Deferred.make<void>();
      const { jobs, scanned, finished } = yield* setUp([
        {
          id: "npm",
          mb: 100,
          clear: () =>
            Deferred.await(hold).pipe(Effect.as({ status: "done", freedBytes: 100 * MB })),
        },
        { id: "trees", mb: 60, parts: { a: 40 } },
      ]);
      const run = (requestId: string, scanId: string, itemId: string, partIds?: string[]) =>
        jobs.run({ requestId, scanId, items: [{ itemId, ...(partIds ? { partIds } : {}) }] });

      assert.strictEqual(yield* refused(run("none", "x", "npm")), "stale");
      const old = yield* scanned;
      const { scanId } = yield* scanned;
      assert.strictEqual(yield* refused(run("old", old.scanId, "npm")), "stale");
      assert.strictEqual(yield* refused(run("unknown", scanId, "docker")), "stale");
      assert.strictEqual(yield* refused(run("parts", scanId, "trees", ["gone"])), "stale");
      // It has to say which: there can be one more than that client saw.
      assert.strictEqual(yield* refused(run("all", scanId, "trees")), "stale");

      yield* run("one", scanId, "npm");
      assert.strictEqual(yield* refused(run("two", scanId, "trees", ["a"])), "busy");
      assert.strictEqual(yield* refused(jobs.scan), "busy");
      yield* Deferred.succeed(hold, undefined);
      yield* finished;
      assert.strictEqual(yield* refused(run("three", scanId, "npm")), "stale");
      assert.strictEqual((yield* run("four", scanId, "trees", ["a"])).items[0]?.itemId, "trees");
    }),
  );

  it.effect("goes on when the client that asked is gone", () =>
    Effect.gen(function* () {
      const hold = yield* Deferred.make<void>();
      const { jobs, scanned, finished } = yield* setUp([
        {
          id: "npm",
          mb: 100,
          clear: () =>
            Deferred.await(hold).pipe(Effect.as({ status: "done", freedBytes: 100 * MB })),
        },
      ]);
      const { scanId } = yield* scanned;
      const client = yield* jobs
        .run({ scanId, requestId: "one", items: [{ itemId: "npm" }] })
        .pipe(Effect.andThen(Effect.never), Effect.forkChild);
      yield* jobs.subscribe({}).pipe(
        Stream.filter(({ job }) => job?.items[0]?.status === "running"),
        Stream.runHead,
      );
      yield* Fiber.interrupt(client);
      yield* Deferred.succeed(hold, undefined);
      assert.strictEqual((yield* finished).job?.items[0]?.status, "done");
    }),
  );

  it.effect("clears nothing when the job can't be written down first", () =>
    Effect.gen(function* () {
      const { jobs, scanned, folder } = yield* setUp([
        { id: "npm", mb: 100, clear: () => assert.fail("cleared") },
      ]);
      const { scanId } = yield* scanned;
      NodeFs.rmSync(folder, { recursive: true });
      NodeFs.writeFileSync(folder, "not a folder");
      const request = { scanId, requestId: "one", items: [{ itemId: "npm" }] };
      assert.strictEqual(yield* refused(jobs.run(request)), "failed");
      assert.strictEqual(yield* refused(jobs.run(request)), "failed");
    }),
  );
});

describe("after a restart", () => {
  it.effect("reports what was cut short and does not run it again", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const started = yield* Deferred.make<void>();
      const first = yield* setUp([
        {
          id: "npm",
          mb: 100,
          clear: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        },
        { id: "pip", mb: 5 },
      ]).pipe(Scope.provide(scope));
      const { scanId } = yield* first.scanned;
      yield* first.jobs.run({
        scanId,
        requestId: "one",
        items: [{ itemId: "npm" }, { itemId: "pip" }],
      });
      yield* Deferred.await(started);
      const kept = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "storage-jobs-kept-"));
      NodeFs.cpSync(first.folder, kept, { recursive: true });
      yield* Scope.close(scope, Exit.void);

      const { until, jobs } = yield* setUp(
        [
          { id: "npm", mb: 100, clear: () => assert.fail("ran again") },
          { id: "pip", mb: 5, clear: () => assert.fail("ran again") },
        ],
        { folder: kept },
      );
      const { job, report } = yield* until(({ job }) => job !== null);
      assert.isTrue(job?.interrupted);
      assert.isNotNull(job?.finishedAt);
      assert.deepStrictEqual(
        job?.items.map(({ status }) => status),
        ["failed", "skipped"],
      );
      assert.strictEqual(report?.scanId, scanId);
      // Not held up by it.
      yield* jobs.scan;
    }),
  );
});

describe("scanning", () => {
  it.effect("keeps the last report when a scan fails, and says so", () =>
    Effect.gen(function* () {
      let fail = false;
      const base = yield* setUp([{ id: "npm", mb: 100 }]);
      const { jobs, scanned, until } = yield* setUp([{ id: "npm", mb: 100 }], {
        measure: {
          drives: Effect.succeed([
            { id: "/", name: "Disk", totalBytes: 1_000 * MB, freeBytes: 400 * MB, main: true },
          ]),
          measure: () =>
            fail
              ? Effect.fail(new StorageMeasureError({ message: "worker died" }))
              : Effect.succeed(new Map()),
        },
      });
      assert.isNotNull(base);
      const { scanId } = yield* scanned;
      fail = true;
      yield* jobs.scan;
      const after = yield* until(({ scanError }) => scanError !== null);
      assert.strictEqual(after.scanError, "worker died");
      assert.strictEqual(after.report?.scanId, scanId);
      fail = false;
      yield* jobs.scan;
      assert.isNull((yield* until(({ scan }) => scan === null)).scanError);
    }),
  );

  it.effect("can be stopped, and nothing is cleared while it runs", () =>
    Effect.gen(function* () {
      let stopped = 0;
      let wait = false;
      const drives = Effect.succeed([
        { id: "/", name: "Disk", totalBytes: 1_000 * MB, freeBytes: 400 * MB, main: true },
      ]);
      const { jobs, scanned, until } = yield* setUp([{ id: "npm", mb: 100 }], {
        measure: {
          drives,
          measure: () =>
            Effect.suspend(() => (wait ? Effect.never : Effect.succeed(new Map()))).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  stopped += 1;
                }),
              ),
            ),
        },
      });
      const { scanId } = yield* scanned;
      wait = true;
      yield* jobs.scan;
      yield* jobs.scan;
      yield* until(({ scan }) => scan !== null);
      assert.strictEqual(
        yield* refused(jobs.run({ scanId, requestId: "one", items: [{ itemId: "npm" }] })),
        "busy",
      );
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
      yield* jobs.cancelScan;
      const after = yield* until(() => true);
      assert.isNull(after.scan);
      assert.isNull(after.scanError);
      assert.strictEqual(after.report?.scanId, scanId);
      assert.strictEqual(stopped, 1);
      wait = false;
      yield* scanned;
    }),
  );

  it.effect("scans by itself when the report is a day old, but not on battery", () =>
    Effect.gen(function* () {
      let battery = true;
      const { jobs, disk, until } = yield* setUp([{ id: "npm", mb: 100 }], {
        onBattery: Effect.sync(() => battery),
      });
      const open = jobs.subscribe({ scanIfStale: true }).pipe(Stream.runHead);
      yield* open;
      assert.strictEqual(disk.scans, 0);
      battery = false;
      yield* open;
      yield* until(({ report }) => report !== null);
      yield* open;
      assert.strictEqual(disk.scans, 1);
      yield* TestClock.adjust("25 hours");
      yield* open;
      yield* until(({ scan }) => scan === null);
      assert.strictEqual(disk.scans, 2);
    }),
  );
});

describe("opening the page", () => {
  it.effect("adds the bar up to today's free space, not the last scan's", () =>
    Effect.gen(function* () {
      const { disk, scanned, until } = yield* setUp([{ id: "npm", mb: 100 }]);
      yield* scanned;
      disk.free -= 250 * MB;
      const { report, space } = yield* until(() => true);
      assert.strictEqual(space.drives[0]?.freeBytes, 150 * MB);
      assert.strictEqual(
        report?.categories.reduce((sum, category) => sum + category.bytes, 0),
        850 * MB,
      );
    }),
  );

  it.effect("scans again after a restart cut a clear short", () =>
    Effect.gen(function* () {
      const first = yield* setUp([{ id: "npm", mb: 100, clear: () => Effect.never }]);
      const { scanId } = yield* first.scanned;
      yield* first.jobs.run({ scanId, requestId: "one", items: [{ itemId: "npm" }] });
      yield* TestClock.adjust("1 minute");

      const later = yield* setUp([{ id: "npm", mb: 100 }], { folder: first.folder });
      const open = later.jobs.subscribe({ scanIfStale: true }).pipe(Stream.runHead);
      yield* open;
      yield* later.until(({ report, scan }) => scan === null && report?.scanId !== scanId);
      assert.strictEqual(later.disk.scans, 1);
      yield* open;
      assert.strictEqual(later.disk.scans, 1);
    }),
  );

  it.effect("scans again after automatic cleanup took something", () =>
    Effect.gen(function* () {
      let sweptAtMs: number | null = null;
      const { jobs, disk, scanned, until } = yield* setUp([{ id: "npm", mb: 100 }], {
        sweptAtMs: Effect.sync(() => sweptAtMs),
      });
      const { scanId } = yield* scanned;
      const open = jobs.subscribe({ scanIfStale: true }).pipe(Stream.runHead);
      yield* open;
      assert.strictEqual(disk.scans, 1);
      yield* TestClock.adjust("1 minute");
      sweptAtMs = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust("1 minute");
      yield* open;
      yield* until(({ report, scan }) => scan === null && report?.scanId !== scanId);
      yield* open;
      assert.strictEqual(disk.scans, 2);
    }),
  );
});

describe("the other drive", () => {
  it.effect("is only used when it is the one that was offered", () =>
    Effect.gen(function* () {
      const used: string[] = [];
      const offer: StorageDriveOffer = {
        driveId: "D:\\",
        driveName: "D:",
        freeBytes: 900 * MB,
        directory: "D:\\Threadlines worktrees",
      };
      const { jobs, until } = yield* setUp([], {
        offerDrive: () => Effect.succeed(used.length === 0 ? offer : null),
        useDrive: ({ directory }) => Effect.sync(() => used.push(directory)),
      });
      assert.strictEqual(yield* refused(jobs.useDrive({ driveId: "D:\\" })), "stale");
      assert.deepStrictEqual((yield* until(() => true)).driveOffer, offer);
      assert.strictEqual(yield* refused(jobs.useDrive({ driveId: "E:\\" })), "stale");
      yield* jobs.useDrive({ driveId: "D:\\" });
      assert.deepStrictEqual(used, ["D:\\Threadlines worktrees"]);
      assert.isNull((yield* until(() => true)).driveOffer);
    }),
  );
});
