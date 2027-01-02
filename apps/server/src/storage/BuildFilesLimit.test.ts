// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import type { ClearWorktreeInput, WorktreeBuildFilesSurvey } from "../vcs/WorktreeBuildFiles.ts";
import { makeBuildFilesLimit } from "./BuildFilesLimit.ts";
import type { Measured } from "./StorageMeasure.ts";

const GB = 1e9;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = 1_800_000_000_000;

interface Tree {
  gb: number;
  usedMs: number;
  keptFor: WorktreeBuildFilesSurvey["keptFor"];
  /** How a clear answers in place of taking the folder, and what it took all the same. */
  answer?: "skipped" | "failed";
  tookGb?: number;
  exact?: boolean;
}

/** Worktrees by name, last used this many hours before the start. */
const setUp = (trees: Readonly<Record<string, Partial<Tree> & { readonly hours: number }>>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const folder = NodeFs.realpathSync.native(
      NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "build-files-limit-")),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFs.rmSync(folder, { recursive: true, force: true })),
    );
    const all = new Map<string, Tree>(
      Object.entries(trees).map(([name, { hours, ...more }]) => [
        name,
        { gb: 10, usedMs: START - hours * HOUR, keptFor: "recent", ...more },
      ]),
    );
    const survey = (kept: boolean, only?: ReadonlySet<string>) =>
      [...all].flatMap(([path, tree]): WorktreeBuildFilesSurvey[] =>
        only?.has(path) === false
          ? []
          : [
              {
                path,
                projectTitle: "App",
                branch: path,
                lastUsedMs: tree.usedMs,
                folders: kept && tree.gb > 0 ? [{ path: `${path}/target`, kind: "build" }] : [],
                blocked: tree.keptFor && "It stays.",
                keptFor: tree.keptFor,
              },
            ],
      );
    const looked: string[][] = [];
    const counted: Array<{ readonly worktreeCount: number; readonly freedBytes: number }> = [];
    const asked: ClearWorktreeInput[] = [];
    const state = { limitGb: 30 as number | null, battery: false, onClear: () => {} };
    const make = () =>
      makeBuildFilesLimit({
        buildFiles: {
          survey: ({ kept, only }) =>
            Effect.sync(() => {
              looked.push([...(only ?? [])]);
              return survey(kept, only);
            }),
          clear: (input) =>
            Effect.sync(() => {
              asked.push(input);
              state.onClear();
              const tree = all.get(input.path)!;
              if (tree.answer) {
                tree.gb -= tree.tookGb ?? 0;
                return { status: tree.answer, path: input.path, reason: "No." };
              }
              tree.gb = 0;
              return { status: "cleared", path: input.path, folders: [`${input.path}/target`] };
            }),
        },
        measure: (requests) =>
          Effect.sync(
            () =>
              new Map(
                requests.map(({ key, path }): [string, Measured] => {
                  const tree = all.get(path.split("/")[0]!)!;
                  return [
                    key,
                    {
                      key,
                      path,
                      bytes: tree.gb * GB,
                      files: 1,
                      unreadable: 0,
                      exact: tree.exact !== false,
                      missing: false,
                      children: [],
                      folders: [],
                    },
                  ];
                }),
              ),
          ),
        onBattery: Effect.sync(() => state.battery),
        exists: (path) => Effect.sync(() => all.get(path.split("/")[0]!)!.gb > 0),
        restingFile: NodePath.join(folder, "storage", "limit.json"),
        onCleared: (cleared) => Effect.sync(() => void counted.push(cleared)),
      });
    let limit = make();
    return {
      all,
      state,
      looked,
      /** What each round that cleared something freed. */
      counted,
      /** One round of the hourly sweep. Returns what it tried to clear. */
      round: Effect.gen(function* () {
        asked.length = 0;
        looked.length = 0;
        yield* limit.apply({
          listed: survey(false),
          cleared: new Set(),
          limitBytes: Effect.sync(() => (state.limitGb === null ? null : state.limitGb * GB)),
        });
        return asked.map(({ path }) => path);
      }),
      asked,
      restart: () => {
        limit = make();
      },
    };
  });

describe("the size limit", () => {
  it.effect("takes the ones used longest ago first, and stops once the rest fits", () =>
    Effect.gen(function* () {
      const f = yield* setUp({
        new: { hours: 30 },
        old: { hours: 200, keptFor: null },
        middle: { hours: 90 },
        dirty: { hours: 900, keptFor: "changes" },
        used: { hours: 900, keptFor: "use" },
      });
      // 50 GB, of which 20 have to stay.
      assert.deepStrictEqual(yield* f.round, ["old", "middle"]);
      assert.deepInclude(f.asked[0], { idleDays: 1, kinds: ["packages", "build"] });
      assert.deepStrictEqual(yield* f.round, []);
      f.state.limitGb = 20;
      assert.deepStrictEqual(yield* f.round, ["new"]);
      f.state.limitGb = 10;
      assert.deepStrictEqual(yield* f.round, []);
      assert.deepStrictEqual(f.counted, [
        { worktreeCount: 2, freedBytes: 20 * GB },
        { worktreeCount: 1, freedBytes: 10 * GB },
      ]);
    }),
  );

  it.effect("never takes one used in the last 24 hours, however far over", () =>
    Effect.gen(function* () {
      const f = yield* setUp({ today: { hours: 23, gb: 500 } });
      assert.deepStrictEqual(yield* f.round, []);
      yield* TestClock.adjust(2 * HOUR);
      assert.deepStrictEqual(yield* f.round, ["today"]);
    }),
  );

  it.effect("stops when it is turned off or raised partway, and waits off the battery", () =>
    Effect.gen(function* () {
      const f = yield* setUp({ a: { hours: 90 }, b: { hours: 80 }, c: { hours: 70 } });
      f.state.limitGb = 5;
      f.state.battery = true;
      assert.deepStrictEqual(yield* f.round, []);
      f.state.battery = false;
      f.state.onClear = () => {
        f.state.limitGb = null;
      };
      assert.deepStrictEqual(yield* f.round, ["a"]);
      f.state.limitGb = 5;
      f.state.onClear = () => {
        f.state.limitGb = 100;
      };
      assert.deepStrictEqual(yield* f.round, ["b"]);
    }),
  );

  it.effect("stops when the computer goes on battery partway", () =>
    Effect.gen(function* () {
      const f = yield* setUp({ a: { hours: 90 }, b: { hours: 80 } });
      f.state.limitGb = 5;
      f.state.onClear = () => {
        f.state.battery = true;
      };
      assert.deepStrictEqual(yield* f.round, ["a"]);
    }),
  );

  it.effect("reads old sizes again before it acts on them", () =>
    Effect.gen(function* () {
      const f = yield* setUp({ a: { hours: 90, gb: 20 }, b: { hours: 80, gb: 20 } });
      f.state.limitGb = 50;
      assert.deepStrictEqual(yield* f.round, []);
      assert.deepStrictEqual(f.looked, [["a", "b"]]);
      // Someone emptied most of it by hand, which nothing here notices.
      f.all.get("a")!.gb = 1;
      f.state.limitGb = 30;
      yield* TestClock.adjust(7 * HOUR);
      assert.deepStrictEqual(yield* f.round, []);
      // The user cleared this one, a moment after its size was read.
      f.all.get("b")!.gb = 0;
      f.state.limitGb = 15;
      f.all.set("c", { gb: 10, usedMs: START - 95 * HOUR, keptFor: "recent" });
      assert.deepStrictEqual(yield* f.round, []);
    }),
  );

  it.effect("looks again only at what was used since, while everything fits", () =>
    Effect.gen(function* () {
      const f = yield* setUp({ a: { hours: 90 }, b: { hours: 80 } });
      yield* f.round;
      yield* f.round;
      assert.deepStrictEqual(f.looked, []);
      f.all.get("b")!.usedMs = START;
      yield* f.round;
      assert.deepStrictEqual(f.looked, [["b"]]);
      yield* TestClock.adjust(DAY);
      yield* f.round;
      assert.deepStrictEqual(f.looked, [["a", "b"]]);
    }),
  );

  it.effect("leaves one that was set up again alone for a week, also after a restart", () =>
    Effect.gen(function* () {
      const f = yield* setUp({ a: { hours: 90 }, stays: { hours: 1, gb: 100, keptFor: "use" } });
      assert.deepStrictEqual(yield* f.round, ["a"]);
      yield* TestClock.adjust(DAY);
      Object.assign(f.all.get("a")!, { gb: 10, usedMs: START + DAY });
      f.restart();
      yield* TestClock.adjust(2 * DAY);
      assert.deepStrictEqual(yield* f.round, []);
      yield* TestClock.adjust(4 * DAY);
      assert.deepStrictEqual(yield* f.round, ["a"]);

      // A stop partway: startup finishes the clear, and nobody hears of it.
      yield* TestClock.adjust(8 * DAY);
      Object.assign(f.all.get("a")!, { gb: 10, usedMs: START + 9 * DAY });
      f.state.onClear = () => {
        throw new Error("stopped");
      };
      yield* Effect.exit(f.round);
      f.state.onClear = () => {};
      f.restart();
      yield* TestClock.adjust(3 * DAY);
      assert.deepStrictEqual(yield* f.round, []);
    }),
  );

  it.effect("goes on past one that can't be cleared, and counts only what really went", () =>
    Effect.gen(function* () {
      const f = yield* setUp({
        stuck: { hours: 99, answer: "skipped" },
        broken: { hours: 95, answer: "failed" },
        half: { hours: 90, answer: "failed", tookGb: 6 },
        next: { hours: 80 },
        last: { hours: 70 },
      });
      f.state.limitGb = 34;
      // 50, then 44, then 34.
      assert.deepStrictEqual(yield* f.round, ["stuck", "broken", "half", "next"]);
      f.state.limitGb = 5;
      assert.deepStrictEqual(yield* f.round, ["last"]);
      // A day later those that kept everything get another try.
      yield* TestClock.adjust(DAY);
      assert.deepStrictEqual(yield* f.round, ["stuck", "broken"]);
    }),
  );

  it.effect("does nothing where sizes are only an upper bound", () =>
    Effect.gen(function* () {
      const f = yield* setUp({ a: { hours: 90, gb: 80, exact: false } });
      assert.deepStrictEqual(yield* f.round, []);
    }),
  );
});
