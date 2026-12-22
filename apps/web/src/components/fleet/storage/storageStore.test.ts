import { EnvironmentId } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { forgetComputerStorage, readSavedStorage, useStorageStore } from "./storageStore";
import { testJob, testSnapshot } from "./storageTestFixtures";

const STUDIO = EnvironmentId.make("env-studio");
const LAPTOP = EnvironmentId.make("env-laptop");

describe("the storage kept in this browser", () => {
  const kept = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => void kept.set(key, value));

  beforeEach(() => {
    kept.clear();
    setItem.mockClear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem,
      removeItem: (key: string) => void kept.delete(key),
    });
  });
  afterEach(() => {
    forgetComputerStorage(STUDIO);
    forgetComputerStorage(LAPTOP);
    vi.unstubAllGlobals();
  });

  it("keeps the last report per computer and drops it with the computer", () => {
    const snapshot = testSnapshot();
    const { put } = useStorageStore.getState();
    put(STUDIO, snapshot);
    expect(readSavedStorage(STUDIO)).toEqual({
      report: snapshot.report,
      drives: snapshot.space.drives,
    });
    expect(readSavedStorage(LAPTOP)).toBeNull();

    // A computer that has no report any more keeps the one from last time.
    put(STUDIO, testSnapshot({ report: null }));
    expect(readSavedStorage(STUDIO)?.report.scanId).toBe("scan-1");

    forgetComputerStorage(STUDIO);
    expect(readSavedStorage(STUDIO)).toBeNull();
    expect(useStorageStore.getState().byEnvironmentId[STUDIO]).toBeUndefined();
  });

  it("writes the report once while a scan reports its progress", () => {
    const { put } = useStorageStore.getState();
    const snapshot = testSnapshot();
    const startedAt = new Date().toISOString();
    for (const filesSeen of [1, 2, 3]) put(STUDIO, { ...snapshot, scan: { startedAt, filesSeen } });
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("ignores a saved copy it can't read", () => {
    kept.set("fleet-storage:env-studio", '{"report":{"scanId":"x"}}');
    expect(readSavedStorage(STUDIO)).toBeNull();
    kept.set("fleet-storage:env-studio", "not json");
    expect(readSavedStorage(STUDIO)).toBeNull();
  });

  it("shows an accepted job at once, and never over a newer copy of it", () => {
    const { put, putJob } = useStorageStore.getState();
    put(STUDIO, testSnapshot());
    putJob(STUDIO, testJob([{ itemId: "npm" }]));
    expect(
      useStorageStore.getState().byEnvironmentId[STUDIO]?.snapshot?.job?.finishedAt,
    ).toBeNull();
    const done = testJob([{ itemId: "npm", status: "done" }], {
      finishedAt: "2026-01-02T03:04:05Z",
    });
    put(STUDIO, testSnapshot({ job: done }));
    putJob(STUDIO, testJob([{ itemId: "npm" }]));
    expect(useStorageStore.getState().byEnvironmentId[STUDIO]?.snapshot?.job).toEqual(done);
  });
});
