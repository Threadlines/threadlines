import { describe, expect, it } from "vite-plus/test";

import { pickUpAction, type PickUpCandidate, selectPickUps } from "./pickUp.logic";

const DAY_START = new Date(2026, 11, 23).getTime();
const hoursBefore = (hours: number) => new Date(DAY_START - hours * 3_600_000).toISOString();

function candidate(
  threadKey: string,
  thread: Partial<PickUpCandidate["thread"]> = {},
  rest: Partial<PickUpCandidate> = {},
): PickUpCandidate {
  return {
    threadKey,
    thread: {
      archivedAt: null,
      latestUserMessageAt: hoursBefore(5),
      ...thread,
    } as PickUpCandidate["thread"],
    statusLabel: null,
    projectLabel: null,
    isOut: false,
    ...rest,
  };
}

describe("selectPickUps", () => {
  it("lists the user's own open threads from before today, the ones waiting for them first", () => {
    const picked = selectPickUps(
      [
        candidate("recent", { latestUserMessageAt: hoursBefore(1) }),
        candidate("today", { latestUserMessageAt: hoursBefore(-1) }),
        candidate("wrapped", {}, { isOut: true }),
        candidate("child", { parentThreadId: "parent" as never }),
        candidate("scheduled", { scheduledRun: {} as never }),
        candidate("empty", { latestUserMessageAt: null }),
        candidate(
          "asks",
          { latestUserMessageAt: hoursBefore(40) },
          { statusLabel: "Awaiting Input" },
        ),
        candidate("older", { latestUserMessageAt: hoursBefore(20) }),
        candidate("oldest", { latestUserMessageAt: hoursBefore(30) }),
      ],
      DAY_START,
    );
    expect(picked.map(({ threadKey }) => threadKey)).toEqual(["asks", "recent", "older"]);
  });
});

describe("pickUpAction", () => {
  it.each([
    ["a question", { statusLabel: "Awaiting Input" }, true, 3, "Reply", "Waiting for your answer"],
    ["a failure", { statusLabel: "Failed" }, true, 3, "Open", "Stopped with an error"],
    ["an unsent message", {}, true, 3, "Continue", "You have an unsent message"],
    ["one changed file", {}, false, 1, "Review", "1 file changed, not committed"],
    ["work in progress", { statusLabel: "Working" }, false, 0, "Open", "Still working"],
    ["nothing left", {}, false, null, "Open", "Last message yesterday"],
  ] as const)("says what to do about %s", (_, status, hasDraft, changedFiles, label, caption) => {
    expect(
      pickUpAction({
        candidate: candidate("thread", {}, status),
        hasDraft,
        changedFiles,
        dayStartMs: DAY_START,
      }),
    ).toMatchObject({ label, caption });
  });

  it("gives the date of a message older than yesterday", () => {
    const old = candidate("thread", { latestUserMessageAt: hoursBefore(60) });
    expect(
      pickUpAction({ candidate: old, hasDraft: false, changedFiles: null, dayStartMs: DAY_START })
        .caption,
    ).toBe("Last message December 20");
  });
});
