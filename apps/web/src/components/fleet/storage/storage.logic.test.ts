import { describe, expect, it } from "vite-plus/test";

import {
  clearButtonLabel,
  countChosenParts,
  describeItemSize,
  describeSafeToClear,
  describeStorageSum,
  drivePercentFull,
  EMPTY_STORAGE_SELECTION,
  formatFreeSpace,
  formatStorageSize,
  isStorageJobRunning,
  itemTick,
  jobItemsOnReport,
  nothingChosen,
  runItemFor,
  STORAGE_OTHER_COLOR,
  storageCategoryColor,
  storageRowState,
  summarizeStorageJob,
  sumStorageItems,
  toggleItem,
  togglePart,
  toggleParts,
} from "./storage.logic";
import {
  TEST_CHECK_ITEMS,
  TEST_DRIVE,
  TEST_RECENT_ITEM,
  TEST_SAFE_ITEMS,
  testItem,
  testJob,
  testReport,
} from "./storageTestFixtures";

const GB = 1e9;
const emulators = TEST_CHECK_ITEMS.find((item) => item.id === "emulators")!;

describe("sizes", () => {
  it("picks the unit a size rounds into", () => {
    expect(formatStorageSize(0)).toBe("0 B");
    expect(formatStorageSize(4_200)).toBe("4 KB");
    expect(formatStorageSize(640e6)).toBe("640 MB");
    expect(formatStorageSize(999.7e6)).toBe("1.0 GB");
    expect(formatStorageSize(34.54 * GB)).toBe("34.5 GB");
    expect(formatStorageSize(999.96 * GB)).toBe("1.00 TB");
    expect(formatStorageSize(1870 * GB)).toBe("1.87 TB");
  });

  it("rounds free space in a list, and keeps the decimal when little is left", () => {
    expect(formatFreeSpace(203.6 * GB)).toBe("204 GB");
    expect(formatFreeSpace(3.42 * GB)).toBe("3.4 GB");
    expect(formatFreeSpace(1870 * GB)).toBe("1.87 TB");
  });

  it("never calls a drive with room left full", () => {
    expect(drivePercentFull(TEST_DRIVE)).toBe(79);
    expect(drivePercentFull({ totalBytes: 1000 * GB, freeBytes: GB })).toBe(99);
    expect(drivePercentFull({ totalBytes: 1000 * GB, freeBytes: 0 })).toBe(100);
    expect(drivePercentFull({ totalBytes: 0, freeBytes: 0 })).toBe(0);
  });
});

describe("sums", () => {
  it("adds only known sizes and says which way it can be off", () => {
    const known = testItem({ id: "a" });
    const unread = testItem({ id: "b", bytes: null });
    const shared = testItem({ id: "c", upTo: true });
    expect(describeStorageSum(sumStorageItems([known]))).toBe("10.0 GB");
    expect(describeStorageSum(sumStorageItems([known, unread]))).toBe("at least 10.0 GB");
    expect(describeStorageSum(sumStorageItems([known, shared]))).toBe("up to 20.0 GB");
    expect(describeStorageSum(sumStorageItems([known, unread, shared]))).toBe("about 20.0 GB");
    expect(describeStorageSum(sumStorageItems([unread]))).toBeNull();
  });

  it("counts only the parts that stay ticked", () => {
    const selection = togglePart(EMPTY_STORAGE_SELECTION, emulators, "tablet");
    expect(describeStorageSum(sumStorageItems([emulators], selection))).toBe("9.5 GB");
    const unreadPart = testItem({
      id: "x",
      bytes: null,
      parts: [
        { id: "1", title: "1", bytes: GB, selectable: true },
        { id: "2", title: "2", bytes: null, selectable: true },
      ],
    });
    const without = togglePart(EMPTY_STORAGE_SELECTION, unreadPart, "2");
    expect(describeStorageSum(sumStorageItems([unreadPart], without))).toBe("1.0 GB");
  });

  it("words the button and the section line", () => {
    const sum = sumStorageItems([testItem({ id: "a", bytes: null }), testItem({ id: "b" })]);
    const label = (input: Partial<Parameters<typeof clearButtonLabel>[0]>) =>
      clearButtonLabel({ running: false, allCleared: false, chosen: sum, ...input });
    expect(label({})).toBe("Clear at least 10.0 GB");
    expect(label({ chosen: sumStorageItems([]) })).toBe("Nothing selected");
    expect(label({ chosen: sumStorageItems([testItem({ id: "a", bytes: null })]) })).toBe(
      "Clear selected",
    );
    expect(label({ allCleared: true })).toBe("All cleared");
    expect(label({ running: true })).toBe("Clearing...");

    // Gradle is running, so its cache does not count.
    expect(describeSafeToClear(testReport())).toBe("61.2 GB is safe to clear");
    expect(describeSafeToClear(testReport({ items: [testItem({ id: "a", upTo: true })] }))).toBe(
      "Up to 10.0 GB is safe to clear",
    );
    expect(
      describeSafeToClear(
        testReport({ items: [testItem({ id: "a", cleared: { freedBytes: GB } })] }),
      ),
    ).toBe("Nothing to clear right now");
    // Empty folders hold nothing, and can still go.
    const empty = testItem({ id: "a", bytes: 0 });
    expect(label({ chosen: sumStorageItems([empty]) })).toBe("Clear selected");
    expect(describeSafeToClear(testReport({ items: [empty] }))).toBe(
      "Some files are safe to clear",
    );
  });
});

describe("category colors", () => {
  it("go by id, with grey for other and for ids from a newer server", () => {
    const known = ["worktrees", "virtual", "caches", "trash", "agents"].map(storageCategoryColor);
    expect(new Set(known).size).toBe(5);
    expect(known).not.toContain(STORAGE_OTHER_COLOR);
    for (const id of ["other", "something-new", "toString", "__proto__"]) {
      expect(storageCategoryColor(id)).toBe(STORAGE_OTHER_COLOR);
    }
  });
});

describe("selection", () => {
  it("starts with everything ticked, and names every part", () => {
    expect(itemTick(TEST_SAFE_ITEMS[0]!, EMPTY_STORAGE_SELECTION)).toBe("on");
    expect(itemTick(emulators, EMPTY_STORAGE_SELECTION)).toBe("on");
    expect(runItemFor(emulators, EMPTY_STORAGE_SELECTION)).toEqual({
      itemId: "emulators",
      partIds: ["phone", "tablet", "old"],
    });
  });

  it("sends the chosen parts once one is left out", () => {
    const some = togglePart(EMPTY_STORAGE_SELECTION, emulators, "phone");
    expect(itemTick(emulators, some)).toBe("some");
    expect(runItemFor(emulators, some)).toEqual({
      itemId: "emulators",
      partIds: ["tablet", "old"],
    });
    expect(itemTick(emulators, toggleItem(some, emulators))).toBe("on");
  });

  it("counts a row with every part left out as off", () => {
    const none = ["phone", "tablet", "old"].reduce(
      (selection, id) => togglePart(selection, emulators, id),
      EMPTY_STORAGE_SELECTION,
    );
    expect(nothingChosen(emulators, none)).toBe(true);
    expect(itemTick(emulators, none)).toBe("off");
    expect(itemTick(emulators, toggleItem(none, emulators))).toBe("on");
  });

  it("can still take the last part of a row to check, left out while the others went", () => {
    const some = togglePart(EMPTY_STORAGE_SELECTION, emulators, "tablet");
    const last = { ...emulators, parts: emulators.parts.filter((part) => part.id === "tablet") };
    expect(nothingChosen(last, some)).toBe(false);
    expect(runItemFor(last, some)).toEqual({ itemId: "emulators", partIds: ["tablet"] });
  });

  it("leaves out what the server wants asked for, also when a new scan adds one", () => {
    const row = TEST_RECENT_ITEM;
    expect(describeItemSize(row, EMPTY_STORAGE_SELECTION)).toBe("67.0 GB");
    expect(runItemFor(row, EMPTY_STORAGE_SELECTION).partIds).not.toContain("tree-2");
    const all = toggleParts(EMPTY_STORAGE_SELECTION, row);
    expect(countChosenParts(row, all)).toBe(12);
    const none = toggleParts(all, row);
    expect(nothingChosen(row, none)).toBe(true);
    expect(describeItemSize(row, none)).toBe("78.0 GB");

    // Also when it is the only one left.
    const last = { ...row, parts: row.parts.slice(1, 2) };
    expect(nothingChosen(last, EMPTY_STORAGE_SELECTION)).toBe(true);

    // Used again since: nobody ticked it knowing that.
    const parts = row.parts.map((part) =>
      part.id === "tree-3" ? { ...part, startsOff: true } : part,
    );
    const today = togglePart(EMPTY_STORAGE_SELECTION, row, "tree-2");
    expect(runItemFor({ ...row, parts }, today).partIds).toContain("tree-2");
    expect(runItemFor({ ...row, parts }, today).partIds).not.toContain("tree-3");
  });

  it("takes one part alone from a row that was off", () => {
    const off = toggleItem(EMPTY_STORAGE_SELECTION, emulators);
    expect(itemTick(emulators, off)).toBe("off");
    const one = togglePart(off, emulators, "tablet");
    expect(runItemFor(emulators, one)).toEqual({ itemId: "emulators", partIds: ["tablet"] });
  });
});

describe("a job on the rows", () => {
  const report = testReport();
  const item = TEST_SAFE_ITEMS[1]!;
  const stateOf = (
    jobItem: Parameters<typeof testJob>[0][number],
    overrides: Parameters<typeof testJob>[1] = {},
    of = item,
  ) => {
    const job = testJob([jobItem], overrides);
    return storageRowState(of, jobItemsOnReport(job, report).get(jobItem.itemId), job);
  };
  const finished = { finishedAt: new Date().toISOString() };

  it("follows each row, then says what came free or why it was left", () => {
    expect(stateOf({ itemId: "npm" }).status).toBe("waiting");
    expect(stateOf({ itemId: "npm", status: "running" }).status).toBe("running");
    expect(stateOf({ itemId: "npm", status: "running", message: "Worktree 3 of 40" }).message).toBe(
      "Worktree 3 of 40",
    );
    expect(
      stateOf(
        { itemId: "npm", status: "done", freedBytes: GB },
        {},
        { ...item, cleared: { freedBytes: GB } },
      ),
    ).toMatchObject({ status: "cleared", freedBytes: GB });
    expect(
      stateOf({ itemId: "npm", status: "skipped", message: "npm is running." }, finished),
    ).toMatchObject({ status: "idle", message: "npm is running.", failed: false });
    expect(stateOf({ itemId: "npm", status: "failed" }, finished)).toMatchObject({
      status: "idle",
      message: "Couldn't clear this.",
      failed: true,
    });
  });

  it("lets what is left of a row be cleared too", () => {
    const row = TEST_CHECK_ITEMS.find(({ id }) => id === "emulators");
    expect(
      stateOf(
        { itemId: "emulators", status: "done", freedBytes: GB, message: "Old phone is running." },
        finished,
        row,
      ),
    ).toMatchObject({ status: "idle", message: "Freed 1.0 GB. Old phone is running." });
  });

  it("does not call a started program cleared", () => {
    const docker = TEST_CHECK_ITEMS[0]!;
    expect(stateOf({ itemId: "docker", status: "done" }, finished, docker).status).toBe("idle");
  });

  it("frees the rows of a job the server lost in a restart", () => {
    const job = testJob([{ itemId: "npm", status: "running" }], { interrupted: true });
    expect(isStorageJobRunning(job)).toBe(false);
    const state = storageRowState(item, jobItemsOnReport(job, report).get("npm"), job);
    expect(state.status).toBe("idle");
    expect(state.message).toContain("restarted");
  });

  it("ignores a job from before the scan, whose ids may mean something else", () => {
    const job = testJob([{ itemId: "npm", status: "done", freedBytes: GB }], {
      startedAt: new Date(Date.parse(report.scannedAt) - 1000).toISOString(),
    });
    expect(jobItemsOnReport(job, report).size).toBe(0);
  });

  it("sums a finished job up in a notice", () => {
    const summary = (items: Parameters<typeof testJob>[0]) =>
      summarizeStorageJob(testJob(items, finished), "Studio PC", TEST_DRIVE);
    expect(summary([{ itemId: "npm", status: "done", freedBytes: 9.4 * GB }])).toEqual({
      title: "Freed 9.4 GB on Studio PC",
      description: "C: now has 212 GB free.",
      complete: true,
    });
    expect(
      summary([
        { itemId: "npm", status: "done", freedBytes: 9.4 * GB },
        { itemId: "build", status: "failed" },
      ]),
    ).toMatchObject({
      description: "C: now has 212 GB free. 1 item wasn't cleared. Its row says why.",
      complete: false,
    });
    // The report's drive gained nothing.
    const away = { itemId: "build", status: "done", freedBytes: GB, onOtherDrive: true } as const;
    expect(summary([away])).toMatchObject({
      title: "Freed 1.0 GB on Studio PC",
      description: null,
    });
    expect(summary([away, { itemId: "npm", status: "done", freedBytes: GB }])).toMatchObject({
      description: "C: now has 212 GB free.",
    });
    expect(summary([{ itemId: "npm", status: "skipped" }])).toMatchObject({
      title: "Nothing was cleared on Studio PC",
    });
    expect(summary([{ itemId: "docker", status: "done" }])).toBeNull();
    // One row alone gives its own words, with the rest under the first sentence.
    expect(
      summary([
        {
          itemId: "docker",
          status: "done",
          freedBytes: 0,
          message: "Cleared 3.1 GB inside Docker. Its disk file stays at 80.0 GB.",
        },
      ]),
    ).toEqual({
      title: "Cleared 3.1 GB inside Docker",
      description: "Its disk file stays at 80.0 GB.",
      complete: true,
    });
    expect(
      summary([
        {
          itemId: "docker",
          status: "failed",
          message: "Could not start Docker. Open it yourself.",
        },
      ]),
    ).toEqual({
      title: "Could not start Docker",
      description: "Open it yourself.",
      complete: false,
    });
  });
});
