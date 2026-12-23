// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type { StorageDrive } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeLowSpaceWatch, makeRealPaths, type TellPhones } from "./LowSpaceWatch.ts";

const GB = 1_000_000_000;

/** Minutes go by, with real time in between for the file it writes. */
const pass = (minutes: number) =>
  Effect.gen(function* () {
    for (let minute = 0; minute < minutes; minute += 1) {
      yield* TestClock.adjust("1 minute");
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    }
  });

const setUp = (options?: { readonly file?: string; readonly platform?: NodeJS.Platform }) =>
  Effect.gen(function* () {
    const folder = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "low-space-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFs.rmSync(folder, { recursive: true, force: true })),
    );
    const file = options?.file ?? NodePath.join(folder, "low-space.json");
    const free: Record<string, number> = { "/": 200 * GB };
    const mac: { available: number | null } = { available: null };
    const folders: string[] = [];
    const drive = (id: string): StorageDrive => ({
      id,
      name: id,
      totalBytes: 1_000 * GB,
      freeBytes: free[id]!,
      main: id === "/" || id === "C:\\",
    });
    const read = Effect.sync(() => Object.keys(free).map(drive));
    const watch = yield* makeLowSpaceWatch({
      platform: options?.platform ?? "linux",
      drives: read,
      folders: Effect.sync(() => folders),
      available: () => Effect.sync(() => mac.available),
      file,
    });
    const warned = watch.changes.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map((states) =>
        states.flatMap(({ warnings }) =>
          warnings.map(({ level, drive: { id } }) => `${id} ${level}`),
        ),
      ),
    );
    /** The warnings once this much is free. */
    const at = (gigabytes: number, id = "/") =>
      Effect.gen(function* () {
        free[id] = gigabytes * GB;
        yield* read.pipe(Effect.flatMap(watch.take));
        return yield* warned;
      });
    const close = Effect.gen(function* () {
      const [state] = yield* watch.changes.pipe(Stream.take(1), Stream.runCollect);
      yield* watch.markSeen(state!.warnings.map(({ id }) => id));
    });
    return { watch, free, mac, folders, file, read, warned, at, close };
  });

describe("low disk warnings", () => {
  it.effect("warns once at each level, and again after there was room", () =>
    Effect.gen(function* () {
      const { at, close, warned } = yield* setUp();
      assert.deepStrictEqual(yield* at(26), []);
      assert.deepStrictEqual(yield* at(24), ["/ low"]);
      yield* close;
      assert.deepStrictEqual(yield* warned, []);
      // Around the limit, and a little above it.
      assert.deepStrictEqual(yield* at(30), []);
      assert.deepStrictEqual(yield* at(20), []);
      assert.deepStrictEqual(yield* at(4), ["/ full"]);
      yield* close;
      // Clearing a little doesn't bring up the lower level.
      assert.deepStrictEqual(yield* at(9), []);
      assert.deepStrictEqual(yield* at(40), []);
      assert.deepStrictEqual(yield* at(24), ["/ low"]);
    }),
  );

  it.effect("goes away by itself when there is room, and stays away after a restart", () =>
    Effect.gen(function* () {
      const first = yield* setUp();
      assert.deepStrictEqual(yield* first.at(3), ["/ full"]);
      assert.deepStrictEqual(yield* first.at(60), []);
      assert.deepStrictEqual(yield* first.at(24), ["/ low"]);
      yield* first.close;
      const second = yield* setUp({ file: first.file });
      assert.deepStrictEqual(yield* second.at(20), []);
    }),
  );

  it.effect("marks a low drive that agents write to, and leaves other drives alone", () =>
    Effect.gen(function* () {
      const { free, folders, read, watch, warned } = yield* setUp({ platform: "win32" });
      delete free["/"];
      Object.assign(free, { "C:\\": 200 * GB, "D:\\": 9 * GB, "E:\\": 1 * GB });
      folders.push("d:\\code\\app", "\\\\nas\\share\\app");
      const drives = yield* read.pipe(Effect.flatMap(watch.take));
      assert.deepStrictEqual(
        drives.map(({ low }) => low),
        [undefined, "low", undefined],
      );
      assert.deepStrictEqual(yield* warned, ["D:\\ low"]);
    }),
  );

  it.effect("trusts macOS about space it can free itself, also for having room again", () =>
    Effect.gen(function* () {
      const { at, close, mac } = yield* setUp();
      mac.available = 90 * GB;
      assert.deepStrictEqual(yield* at(12), []);
      mac.available = 20 * GB;
      assert.deepStrictEqual(yield* at(12), ["/ low"]);
      yield* close;
      mac.available = 50 * GB;
      assert.deepStrictEqual(yield* at(30), []);
      mac.available = 18 * GB;
      assert.deepStrictEqual(yield* at(18), ["/ low"]);
    }),
  );

  it.effect("tells each phone once, tries again, and stops once someone has seen it", () =>
    Effect.gen(function* () {
      const { free, folders, watch, close } = yield* setUp();
      free["/data"] = 200 * GB;
      folders.push("/data/app");
      const phones = { reachable: false, asked: 0 };
      const sent: string[] = [];
      const tell: TellPhones = (warnings, told) =>
        Effect.sync(() => {
          phones.asked += 1;
          if (!phones.reachable || told.has("phone")) return [];
          sent.push(warnings.map(({ drive }) => drive.id).join());
          return ["phone"];
        });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* watch.start(tell);
          free["/"] = 20 * GB;
          yield* pass(1);
          assert.deepStrictEqual(sent, []);
          // The next try is at the next look, not right away.
          assert.strictEqual(phones.asked, 1);
          phones.reachable = true;
          yield* pass(20);
          assert.deepStrictEqual(sent, ["/"]);
          // Another drive is news, and the alert that replaces the first names both.
          free["/data"] = 20 * GB;
          yield* pass(20);
          assert.deepStrictEqual(sent, ["/", "/,/data"]);
          yield* close;
          phones.reachable = false;
          free["/"] = 2 * GB;
          yield* pass(5);
          yield* close;
          phones.reachable = true;
          yield* pass(20);
          assert.lengthOf(sent, 2);
        }),
      );
    }),
  );

  it.effect("tries again to save a dismissal that a full disk refused", () =>
    Effect.gen(function* () {
      const first = yield* setUp();
      assert.deepStrictEqual(yield* first.at(20), ["/ low"]);
      // Nothing can be written while a folder is in the way.
      NodeFs.rmSync(first.file);
      NodeFs.mkdirSync(NodePath.join(first.file, "in-the-way"), { recursive: true });
      yield* first.close;
      NodeFs.rmSync(first.file, { recursive: true });
      assert.deepStrictEqual(yield* first.at(21), []);
      const second = yield* setUp({ file: first.file });
      assert.deepStrictEqual(yield* second.at(20), []);
    }),
  );

  it.effect("asks a folder that never answers once, and still follows the others", () =>
    Effect.promise(async () => {
      const asked: string[] = [];
      const realPaths = makeRealPaths((path) => {
        asked.push(path);
        return path.startsWith("/nas/") ? new Promise(() => {}) : Promise.resolve(`/ssd${path}`);
      }, 10);
      const paths = ["/nas/app", "/code/app"];
      assert.deepStrictEqual(await realPaths(paths), ["/nas/app", "/ssd/code/app"]);
      assert.deepStrictEqual(await realPaths(paths), ["/nas/app", "/ssd/code/app"]);
      assert.deepStrictEqual(asked, paths);
      // A second one that hangs is the last it asks.
      await realPaths(["/nas/other", "/code/other"]);
      assert.deepStrictEqual(asked, [...paths, "/nas/other"]);
    }),
  );
});
