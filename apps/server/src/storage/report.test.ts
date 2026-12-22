import type { StorageDrive, StorageItem, StorageReport } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";

import type { Described, SourceLine } from "./catalog/source.ts";
import {
  afterClearing,
  composeReport,
  fillRest,
  replaceSource,
  withoutOverlaps,
} from "./report.ts";

const GB = 1e9;
const drive: StorageDrive = {
  id: "/",
  name: "Macintosh HD",
  totalBytes: 1_000 * GB,
  freeBytes: 400 * GB,
  main: true,
};
const line = (id: string, category: SourceLine["category"], gb: number | null): SourceLine => ({
  id,
  category,
  title: id,
  bytes: gb === null ? null : gb * GB,
});
const item = (id: string, gb: number, parts: ReadonlyArray<[string, number | null]> = []) =>
  ({
    id,
    group: "safe",
    title: id,
    detail: "",
    bytes: gb * GB,
    parts: parts.map(([part, size]) => ({
      id: part,
      title: part,
      bytes: size === null ? null : size * GB,
      selectable: true,
    })),
  }) satisfies StorageItem;

const compose = (
  described: ReadonlyArray<Described>,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly elsewhere?: ReadonlyArray<string>;
    readonly drive?: StorageDrive;
  },
) =>
  composeReport({
    scanId: "scan",
    scannedAt: "2026-12-22T10:00:00.000Z",
    drive: options?.drive ?? drive,
    platform: options?.platform ?? "darwin",
    described,
    elsewhere: new Set(options?.elsewhere),
  });

/** Every report must satisfy this, or the bar lies. */
const adding = (report: StorageReport) => {
  for (const category of report.categories) {
    assert.strictEqual(
      category.lines.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0),
      category.bytes,
      category.id,
    );
  }
  assert.strictEqual(
    report.categories.reduce((sum, category) => sum + category.bytes, 0),
    report.drive.totalBytes - report.drive.freeBytes,
  );
  return report;
};
const category = (report: StorageReport, id: string) =>
  report.categories.find((entry) => entry.id === id);

const report = () =>
  compose([
    {
      lines: [line("used", "worktrees", 60), line("idle", "worktrees", 100)],
      items: [
        {
          item: item("build", 90, [
            ["packages", 60],
            ["output", 30],
          ]),
          lineIds: ["idle"],
        },
        { item: item("idle", 40, [["tree", 40]]), lineIds: ["idle"] },
      ],
    },
    {
      lines: [line("npm", "caches", 5), line("pip", "caches", null)],
      items: [{ item: item("npm", 5), lineIds: ["npm"] }],
    },
  ]);

describe("the bar", () => {
  it("adds up to the used space, and says what the rest is", () => {
    const made = adding(report());
    assert.deepStrictEqual(
      made.categories.map(({ id, bytes }) => [id, bytes / GB]),
      [
        ["worktrees", 160],
        ["caches", 5],
        ["other", 435],
      ],
    );
    assert.deepStrictEqual(
      category(made, "worktrees")?.lines.map(({ id }) => id),
      ["idle", "used"],
    );
    assert.strictEqual(category(made, "other")?.lines.at(-1)?.title, "Not measured");
    assert.include(category(made, "other")?.note, "Threadlines doesn't read those");
    // Nothing only the server knows goes to a client.
    assert.isFalse(JSON.stringify(made).includes('"category"'));
  });

  it("leaves out what is on another drive, and mentions it", () => {
    const made = adding(
      compose(
        [
          {
            lines: [line("npm", "caches", 5), { ...line("gradle", "caches", 20), path: "D:\\g" }],
            items: [{ item: item("gradle", 20), lineIds: ["gradle"] }],
          },
        ],
        { platform: "win32", elsewhere: ["gradle"] },
      ),
    );
    assert.strictEqual(category(made, "caches")?.bytes, 5 * GB);
    assert.strictEqual(
      category(made, "caches")?.note,
      "On another drive and not counted here: gradle, 20.0 GB.",
    );
    assert.strictEqual(made.items.length, 1);
    assert.strictEqual(
      category(made, "other")?.lines.at(-1)?.title,
      "Windows, other apps and files",
    );
  });

  it("never shows less than nothing for the rest", () => {
    const made = compose([{ lines: [line("npm", "caches", 700)], items: [] }]);
    assert.strictEqual(category(made, "other")?.bytes, 0);
    const again = fillRest(made.categories, { ...drive, freeBytes: 100 * GB }, "darwin");
    assert.strictEqual(again.find(({ id }) => id === "other")?.bytes, 200 * GB);
    assert.strictEqual(again.find(({ id }) => id === "other")?.lines.length, 1);
  });
});

describe("after clearing", () => {
  it("shrinks the lines and says what the row freed", () => {
    const before = report();
    const next = afterClearing(before, {
      itemId: "npm",
      freedBytes: 5 * GB,
      clearedPartIds: null,
      lineIds: ["npm"],
    });
    assert.strictEqual(category(next, "caches")?.bytes, 0);
    assert.deepStrictEqual(next.items.find(({ id }) => id === "npm")?.cleared, {
      freedBytes: 5 * GB,
    });
    const settled = { ...drive, freeBytes: drive.freeBytes + 5 * GB };
    adding({
      ...next,
      drive: settled,
      categories: fillRest(next.categories, settled, "darwin"),
    });
  });

  it("keeps the row for the parts that stay", () => {
    const next = afterClearing(report(), {
      itemId: "build",
      freedBytes: 60 * GB,
      clearedPartIds: new Set(["packages"]),
      lineIds: ["idle"],
    });
    const build = next.items.find(({ id }) => id === "build");
    assert.isUndefined(build?.cleared);
    assert.strictEqual(build?.bytes, 30 * GB);
    assert.deepStrictEqual(
      build?.parts.map(({ id }) => id),
      ["output"],
    );
    assert.strictEqual(
      category(next, "worktrees")?.lines.find(({ id }) => id === "idle")?.bytes,
      40 * GB,
    );
  });

  it("takes a source's new lines and rows", () => {
    const next = replaceSource(report(), {
      itemIds: new Set(["npm"]),
      lineIds: new Set(["npm"]),
      described: {
        lines: [line("npm", "caches", 3)],
        items: [{ item: item("npm-new", 3), lineIds: ["npm"] }],
      },
    });
    assert.deepStrictEqual(
      category(next, "caches")?.lines.map(({ id, bytes }) => [id, bytes]),
      [
        ["npm", 3 * GB],
        ["pip", null],
      ],
    );
    assert.deepStrictEqual(
      next.items.map(({ id }) => id),
      ["build", "idle", "npm-new"],
    );
  });

  it("keeps a cleared row in its place, and drops lines with nothing left", () => {
    const next = replaceSource(report(), {
      itemIds: new Set(["build", "idle"]),
      lineIds: new Set(["used", "idle"]),
      described: {
        lines: [line("used", "worktrees", 60)],
        items: [{ item: item("idle", 10, [["tree", 10]]), lineIds: ["idle"] }],
      },
      cleared: { itemId: "build", freedBytes: 90 * GB },
    });
    assert.deepStrictEqual(
      next.items.map(({ id, bytes, cleared }) => [id, bytes, cleared]),
      [
        ["build", 90 * GB, { freedBytes: 90 * GB }],
        ["idle", 10 * GB, undefined],
        ["npm", 5 * GB, undefined],
      ],
    );
    assert.deepStrictEqual(
      category(next, "worktrees")?.lines.map(({ id }) => id),
      ["used"],
    );
    assert.strictEqual(category(next, "worktrees")?.bytes, 60 * GB);
  });
});

describe("withoutOverlaps", () => {
  it("counts a folder inside another once", () => {
    const requests = withoutOverlaps([
      { key: "documents", path: "/Users/me/Documents", count: "allocated" },
      { key: "tree", path: "/Users/me/Documents/trees/a", count: "freed" },
      { key: "like", path: "/Users/me/Documents-old", count: "allocated", skip: ["/x"] },
    ]);
    assert.deepStrictEqual(
      requests.map(({ skip }) => skip),
      [["/Users/me/Documents/trees/a"], undefined, ["/x"]],
    );
  });
});
