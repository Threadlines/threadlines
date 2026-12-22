// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { fakeRun, GB, makeHome } from "./catalog/testKit.ts";
import { isFitForWorktrees, offerFor, prepareFolder, roomierDrives } from "./driveOffer.ts";
import { onBattery } from "./onBattery.ts";

describe("a roomier drive", () => {
  const drive = (id: string, total: number, free: number, main = false) => ({
    id,
    name: id.slice(0, 2),
    totalBytes: total * GB,
    freeBytes: free * GB,
    main,
  });
  const WORKTREES = "C:\\Users\\me\\.threadlines\\worktrees";

  it("is offered only when this one is low and that one has twice the room", () => {
    const low = drive("C:\\", 2000, 100, true);
    const roomy = drive("D:\\", 1000, 600);
    const ids = (drives: ReadonlyArray<ReturnType<typeof drive>>, worktrees = WORKTREES) =>
      roomierDrives(drives, worktrees).map(({ id }) => id);
    // The roomiest one can turn out to be a USB drive, so the next one counts too.
    assert.deepStrictEqual(ids([low, drive("E:\\", 500, 300), roomy]), ["D:\\", "E:\\"]);
    assert.deepStrictEqual(ids([low, drive("D:\\", 1000, 150)]), []);
    assert.deepStrictEqual(ids([drive("C:\\", 2000, 900, true), roomy]), []);
    // Already there.
    assert.deepStrictEqual(ids([low, roomy], "D:\\Threadlines worktrees"), []);
    assert.strictEqual(offerFor(roomy).directory, "D:\\Threadlines worktrees");
  });

  it.effect("has to be a fixed one that can hold links", () =>
    Effect.gen(function* () {
      const fits = (answer: string | null) =>
        isFitForWorktrees(() => Effect.succeed(answer), "D:\\");
      assert.isTrue(yield* fits("Fixed NTFS\r\n"));
      assert.isTrue(yield* fits("Fixed ReFS"));
      assert.isFalse(yield* fits("Fixed exFAT"));
      assert.isFalse(yield* fits("Removable NTFS"));
      assert.isFalse(yield* fits(null));
    }),
  );

  it.effect("has to take a new folder", () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      assert.isTrue(yield* prepareFolder(NodePath.join(home, "Threadlines worktrees")));
      assert.isFalse(yield* prepareFolder(NodePath.join(process.execPath, "no")));
    }),
  );
});

describe("onBattery", () => {
  it.effect("reads what each system says", () =>
    Effect.gen(function* () {
      const mac = (text: string) =>
        onBattery({
          platform: "darwin",
          run: fakeRun({ "/usr/bin/pmset": text }).run,
          ask: () => assert.fail("asked"),
        });
      assert.isTrue(yield* mac("Now drawing from 'Battery Power'\n"));
      assert.isFalse(yield* mac("Now drawing from 'AC Power'\n"));
      const windows = (answer: string | null) =>
        onBattery({
          platform: "win32",
          run: fakeRun({}).run,
          ask: () => Effect.succeed(answer),
        });
      assert.isTrue(yield* windows("1\r\n"));
      assert.isFalse(yield* windows("2\r\n"));
      assert.isFalse(yield* windows(""));
      assert.isFalse(yield* windows(null));
    }),
  );
});
