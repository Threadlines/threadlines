import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { writeFileStringAtomically } from "./atomicWrite.ts";
import { watchConfigFile } from "./watchConfigFile.ts";

const CONFIG_PATH = "/state/settings.json";

const accessDenied = PlatformError.systemError({
  _tag: "PermissionDenied",
  module: "FileSystem",
  method: "watch",
});

/** Starts a Windows watch on a pretend disk, and returns what it attached to and how often it reported. */
const watchOnWindows = Effect.fnUntraced(function* (disk: {
  readonly exists: Effect.Effect<boolean>;
  readonly attach: Effect.Effect<void, PlatformError.PlatformError>;
}) {
  const attachedTo: string[] = [];
  const reports = yield* Ref.make(0);
  yield* watchConfigFile(
    CONFIG_PATH,
    Ref.update(reports, (count) => count + 1),
    "win32",
  ).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => disk.exists,
        watch: (path, options) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* disk.attach;
              attachedTo.push(path);
              options?.onReady?.();
              return Stream.never;
            }),
          ),
      }),
    ),
    Effect.forkScoped,
  );
  return { attachedTo, reports };
});

describe("watchConfigFile", () => {
  it.effect("on Windows never watches the directory that also holds the database", () =>
    Effect.gen(function* () {
      const { attachedTo, reports } = yield* watchOnWindows({
        exists: Effect.succeed(true),
        attach: Effect.void,
      });

      yield* TestClock.adjust("10 seconds");

      assert.deepStrictEqual(attachedTo, [CONFIG_PATH]);
      assert.strictEqual(yield* Ref.get(reports), 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("on Windows reports a config file that is created after the watch starts", () =>
    Effect.gen(function* () {
      const exists = yield* Ref.make(false);
      const { reports } = yield* watchOnWindows({ exists: Ref.get(exists), attach: Effect.void });
      yield* TestClock.adjust("10 seconds");
      const before = yield* Ref.get(reports);

      yield* Ref.set(exists, true);
      yield* TestClock.adjust("10 seconds");

      assert.deepStrictEqual([before, yield* Ref.get(reports)], [0, 1]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a change it may have missed while the watch could not attach", () =>
    Effect.gen(function* () {
      const attach = yield* Ref.make<Effect.Effect<void, PlatformError.PlatformError>>(
        Effect.fail(accessDenied),
      );
      const { reports } = yield* watchOnWindows({
        exists: Effect.succeed(true),
        attach: Effect.flatten(Ref.get(attach)),
      });
      yield* TestClock.adjust("10 seconds");
      const before = yield* Ref.get(reports);

      yield* Ref.set(attach, Effect.void);
      yield* TestClock.adjust("10 seconds");

      assert.deepStrictEqual([before, yield* Ref.get(reports)], [0, 1]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("on Windows reports a config file that was removed while no watch was attached", () =>
    Effect.gen(function* () {
      const exists = yield* Ref.make(true);
      const { reports } = yield* watchOnWindows({
        exists: Ref.get(exists),
        attach: Effect.fail(accessDenied),
      });
      yield* TestClock.adjust("10 seconds");
      const before = yield* Ref.get(reports);

      yield* Ref.set(exists, false);
      yield* TestClock.adjust("10 seconds");

      assert.deepStrictEqual([before, yield* Ref.get(reports)], [0, 1]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for the watch to attach before it reports a change it may have missed", () =>
    Effect.gen(function* () {
      const exists = yield* Ref.make(false);
      const { reports } = yield* watchOnWindows({
        exists: Ref.get(exists),
        attach: Effect.sleep("1 minute"),
      });
      yield* TestClock.adjust("10 seconds");
      yield* Ref.set(exists, true);

      yield* TestClock.adjust("30 seconds");
      const whileAttaching = yield* Ref.get(reports);
      yield* TestClock.adjust("1 minute");

      assert.deepStrictEqual([whileAttaching, yield* Ref.get(reports)], [0, 1]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("still notices an edit after the config file has been replaced", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-config-watch-" });
      const filePath = path.join(directory, "settings.json");
      yield* fs.writeFileString(filePath, "{}");
      const reports = yield* Queue.unbounded<void>();
      yield* watchConfigFile(filePath, Queue.offer(reports, undefined)).pipe(Effect.forkScoped);
      // The first replacement may come before the watch is attached, so it is repeated until noticed.
      yield* writeFileStringAtomically({ filePath, contents: '{"replaced":true}' }).pipe(
        Effect.andThen(Queue.take(reports).pipe(Effect.timeout("1 second"))),
        Effect.retry({ times: 8, schedule: Schedule.spaced("100 millis") }),
      );
      // Reports still on their way belong to the replacement, so wait until they stop coming.
      yield* Queue.take(reports).pipe(Effect.timeout("700 millis"), Effect.forever, Effect.ignore);

      yield* fs.writeFileString(filePath, '{"edited":true}');

      yield* Queue.take(reports).pipe(Effect.timeout("20 seconds"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
