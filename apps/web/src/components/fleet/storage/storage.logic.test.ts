import { describe, expect, it } from "vite-plus/test";

import {
  countChosenParts,
  describeItemSize,
  describeStorageSum,
  EMPTY_STORAGE_SELECTION,
  isStorageJobRunning,
  itemTick,
  jobItemsOnReport,
  nothingChosen,
  runItemFor,
  storageRowState,
  sumStorageItems,
  toggleItem,
  togglePart,
  toggleParts,
} from "./storage.logic";
import {
  TEST_CHECK_ITEMS,
  TEST_RECENT_ITEM,
  TEST_SAFE_ITEMS,
  testItem,
  testJob,
  testReport,
} from "./storageTestFixtures";

const GB = 1e9;
const emulators = TEST_CHECK_ITEMS.find((item) => item.id === "emulators")!;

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
});
