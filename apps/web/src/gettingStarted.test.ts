import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  followUpFor,
  isFirstLaunchOfLaterDay,
  isGettingStartedActive,
  stepsDoneByThreads,
} from "./gettingStarted";

const record = {
  startedDay: "2026-12-23",
  lastDay: "2026-12-23",
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  done: [],
  closed: [],
};

describe("gettingStarted", () => {
  it("lasts 14 days, the first one included", () => {
    expect(isGettingStartedActive(record, "2026-12-23")).toBe(true);
    expect(isGettingStartedActive(record, "2027-01-05")).toBe(true);
    expect(isGettingStartedActive(record, "2027-01-06")).toBe(false);
  });

  it("picks out the first launch of a later day", () => {
    expect(isFirstLaunchOfLaterDay(undefined, "2026-12-24")).toBe(false);
    expect(isFirstLaunchOfLaterDay(record, "2026-12-23")).toBe(false);
    expect(isFirstLaunchOfLaterDay(record, "2026-12-24")).toBe(true);
    expect(isFirstLaunchOfLaterDay({ ...record, lastDay: "2026-12-24" }, "2026-12-24")).toBe(false);
    expect(isFirstLaunchOfLaterDay(record, "2027-02-01")).toBe(false);
  });

  it("follows up on a suggestion, and on its changes first, but not on the user's own words", () => {
    expect(followUpFor({ suggestion: null, changedFiles: true })).toBeNull();
    expect(followUpFor({ suggestion: "find_small_bug", changedFiles: false })?.label).toBe(
      "Apply the fix",
    );
    expect(followUpFor({ suggestion: "find_small_bug", changedFiles: true })?.label).toBe(
      "Test the change",
    );
  });

  it("ticks a second agent off only once it finished a turn, not when it joins", () => {
    const thread = {
      latestUserMessageAt: "2026-12-23T10:00:00.000Z",
      latestTurn: { state: "completed" },
      session: {},
    } as unknown as Parameters<typeof stepsDoneByThreads>[0][number];
    const child = { ...thread, parentThreadId: ThreadId.make("thread") };
    expect(stepsDoneByThreads([thread, child])).toEqual(["answer"]);
    const checked = { ...thread, session: { participantId: "agent" } } as unknown as typeof thread;
    expect(stepsDoneByThreads([checked])).toEqual(["answer", "second_agent"]);
    expect(stepsDoneByThreads([thread, thread])).toEqual(["answer", "another_thread"]);
  });
});
