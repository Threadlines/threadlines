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
    type ThreadForSteps = Parameters<typeof stepsDoneByThreads>[0][number];
    const thread = {
      latestUserMessageAt: "2026-12-23T10:00:00.000Z",
      latestTurn: { state: "completed", requestedAt: "2026-12-23T10:00:00.000Z" },
      session: { orchestrationStatus: "ready" },
    } as unknown as ThreadForSteps;
    const child = { ...thread, parentThreadId: ThreadId.make("thread") };
    expect(stepsDoneByThreads([thread, child])).toEqual(["answer"]);
    expect(stepsDoneByThreads([thread, thread])).toEqual(["answer", "another_thread"]);

    /** The thread once the agent has it, by its session and when the last turn was asked for. */
    const withAgent = (orchestrationStatus: string, requestedAt: string, lastError?: string) =>
      ({
        ...thread,
        latestTurn: { state: "completed", requestedAt },
        participants: [{ id: "agent", joinedAt: "2026-12-23T10:05:00.000Z" }],
        session: { orchestrationStatus, participantId: "agent", lastError },
      }) as unknown as ThreadForSteps;
    // The finished turn is still the first agent's: from before the other one
    // joined, or from after, while the other one starts or fails to.
    for (const waiting of [
      withAgent("ready", "2026-12-23T10:00:00.000Z"),
      withAgent("starting", "2026-12-23T10:06:00.000Z"),
      withAgent("ready", "2026-12-23T10:06:00.000Z", "Could not start"),
    ]) {
      expect(stepsDoneByThreads([waiting])).toEqual(["answer"]);
    }
    expect(stepsDoneByThreads([withAgent("ready", "2026-12-23T10:06:00.000Z")])).toEqual([
      "answer",
      "second_agent",
    ]);
  });
});
