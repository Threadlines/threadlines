import type { CiRun } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  arrangeCiChanges,
  ciChangePlace,
  ciFailureText,
  ciMainRun,
  ciTimeLeft,
  ciUsualMs,
  toCiChanges,
  type CiChange,
} from "./ciChanges.logic";
import { ciRowFixture as row, ciRunFixture as run } from "./ciRun.fixture";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 23, 10, minute)).toISOString();
/** When a run began and how many minutes it took. */
const ran = (minute: number, took = 5) => ({
  createdAt: at(minute),
  startedAt: at(minute),
  updatedAt: at(minute + took),
});

const check = (overrides: Partial<CiRun>) =>
  run({
    kind: "pull-request",
    event: "pull_request",
    branch: "fix/x",
    headRepository: "Acme/App",
    commitSha: "a1",
    title: "fix: the thing",
    ...overrides,
  });
const merged = (overrides: Partial<CiRun>) =>
  run({ title: "fix: the thing (#7)", commitSha: "m1", ...overrides });

const idsOf = (changes: readonly CiChange[]) =>
  changes.map((change) => change.runs.map(({ id }) => id));
const changesOf = (...runs: readonly CiRun[]) => toCiChanges(runs.map((of) => row(of)));

describe("runs as changes", () => {
  it("follows a pull request from its first check to main in one row", () => {
    const [change, ...others] = changesOf(
      check({ id: "old", commitSha: "a0", pullRequestNumber: 7, status: "failure", ...ran(0) }),
      check({ id: "ci", pullRequestNumber: 7, ...ran(10) }),
      check({ id: "size", pullRequestNumber: 7, workflowId: "11", workflowName: "PR Size" }),
      merged({
        id: "queue",
        kind: "merge-queue",
        event: "merge_group",
        pullRequestNumber: 7,
        ...ran(20),
      }),
      merged({ id: "main", ...ran(30) }),
    );
    expect(others).toEqual([]);
    expect(change).toMatchObject({
      title: "fix: the thing",
      pullRequestNumber: 7,
      // The failure was replaced by a newer run of the same workflow.
      status: "success",
      at: at(35),
    });
    expect(change!.runs.map(({ id }) => id)).toEqual(["ci", "size", "queue", "main"]);
    expect(change!.earlier.map(({ id }) => id)).toEqual(["old"]);
    expect(ciChangePlace(change!)).toEqual(["#7", "on main"]);
  });

  // GitHub drops the number from a pull request's own runs once it is merged.
  it.each([
    ["its title", { title: "fix: the thing (#7)" }, ["#7", "on main"]],
    [
      "the branch a merge commit names, whatever its title was",
      { title: "Merge pull request #7 from acme/fix/x" },
      ["#7", "on main"],
    ],
    // A rebase merge puts the commit on main as it was.
    ["its title without a number", { title: "fix: the thing" }, ["fix/x", "on main"]],
  ])("finds a merged pull request's checks by %s", (_by, landing, place) => {
    const changes = changesOf(
      check({ id: "older", commitSha: "a0", title: "wip", ...ran(0) }),
      check({ id: "ci", ...ran(10) }),
      merged({ id: "main", ...landing, ...ran(30) }),
    );
    expect(idsOf(changes)).toEqual([["ci", "main"]]);
    expect(changes[0]!.earlier.map(({ id }) => id)).toEqual(["older"]);
    expect(changes[0]!.title).toBe("fix: the thing");
    expect(ciChangePlace(changes[0]!)).toEqual(place);
  });

  it("gives each pull request from a branch that is used again its own checks", () => {
    const changes = changesOf(
      check({ id: "ci-1", commitSha: "a1", ...ran(0) }),
      merged({ id: "main-1", commitSha: "m1", ...ran(10) }),
      check({ id: "ci-2", commitSha: "a2", ...ran(20) }),
      merged({ id: "main-2", commitSha: "m2", title: "fix: the thing (#8)", ...ran(30) }),
    );
    expect(idsOf(changes)).toEqual([
      ["ci-1", "main-1"],
      ["ci-2", "main-2"],
    ]);
  });

  it("takes the fix a pull request got between two rounds in the merge queue", () => {
    const queue = { kind: "merge-queue", event: "merge_group", pullRequestNumber: 7 } as const;
    const changes = changesOf(
      check({ id: "failed", commitSha: "a0", status: "failure", ...ran(0) }),
      merged({ id: "queue-1", ...queue, commitSha: "q1", status: "failure", ...ran(10) }),
      check({ id: "fixed", ...ran(20) }),
      merged({ id: "queue-2", ...queue, commitSha: "q2", ...ran(30) }),
      merged({ id: "main", ...ran(40) }),
    );
    expect(idsOf(changes)).toEqual([["fixed", "queue-2", "main"]]);
    expect(changes[0]!.status).toBe("success");
  });

  it("takes the later of two runs made in the same second", () => {
    const [change] = changesOf(
      check({ id: "second", number: 102, pullRequestNumber: 7, status: "failure" }),
      check({ id: "first", number: 101, pullRequestNumber: 7 }),
    );
    expect(change!.runs.map(({ id }) => id)).toEqual(["second"]);
  });

  describe("two forks with a branch of one name", () => {
    const fork = (owner: string, overrides: Partial<CiRun> = {}) =>
      check({
        id: owner,
        commitSha: owner,
        headRepository: `${owner}/app`,
        branch: "patch-1",
        title: "Update README.md",
        ...overrides,
      });

    it("stay two changes, so one can't hide the other's failure", () => {
      const forks = [fork("ada", { status: "failure", ...ran(0) }), fork("bob", ran(5))];
      expect(idsOf(changesOf(...forks))).toEqual([["ada"], ["bob"]]);
      const numbered = forks.map((run, index) => ({ ...run, pullRequestNumber: index + 1 }));
      expect(idsOf(changesOf(...numbered))).toEqual([["ada"], ["bob"]]);
    });

    it("go to the merge that names their owner, and to none that could be either's", () => {
      const forks = [fork("ada", ran(0)), fork("bob", ran(5))];
      const landing = (title: string) => merged({ id: "main", title, ...ran(30) });
      expect(
        idsOf(changesOf(...forks, landing("Merge pull request #7 from ada/patch-1"))),
      ).toContainEqual(["ada", "main"]);
      expect(idsOf(changesOf(...forks, landing("Update README.md (#7)")))).toHaveLength(3);
      // Nor do they go to what lands from the same branch after that.
      const next = { title: "Fix typo", commitSha: "next", ...ran(40) };
      expect(
        idsOf(
          changesOf(
            ...forks,
            landing("Update README.md (#7)"),
            fork("ada", { ...next, id: "ada-2" }),
            merged({ id: "main-2", title: "Fix typo (#8)", commitSha: "m2", ...ran(50) }),
          ),
        ),
      ).toEqual(expect.arrayContaining([["ada"], ["bob"], ["main"], ["ada-2", "main-2"]]));
      // A direct push with the same words is not a fork's pull request.
      expect(idsOf(changesOf(forks[0]!, landing("Update README.md")))).toHaveLength(2);
    });
  });

  it("keeps apart what only looks alike", () => {
    const release = { kind: "release", branch: "release/2.x" } as const;
    const changes = changesOf(
      check({ id: "same-title-1", pullRequestNumber: 8, title: "Bump", commitSha: "b1" }),
      check({ id: "same-title-2", pullRequestNumber: 9, title: "Bump", commitSha: "b2" }),
      // Main's newest commit is only where these were started from.
      merged({ id: "main" }),
      merged({ id: "nightly", event: "workflow_dispatch", title: "Desktop Release nightly" }),
      merged({ id: "cron", event: "schedule", title: "Nightly Release Cron" }),
      // One release branch, two commits and a start by hand.
      run({ id: "release-1", ...release, commitSha: "r1", status: "failure" }),
      run({ id: "release-2", ...release, commitSha: "r2" }),
      run({ id: "release-3", ...release, commitSha: "r2", event: "workflow_dispatch" }),
    );
    expect(idsOf(changes)).toHaveLength(8);
    // A tag on main's own commit is another row than that commit.
    const tag = merged({ id: "tag", kind: "release", branch: "v2.0.0" });
    expect(new Set(changesOf(merged({}), tag).map(({ key }) => key)).size).toBe(2);
    // Another repository's pull request with the same number is another one.
    const seven = check({ pullRequestNumber: 7 });
    expect(toCiChanges([row(seven), row(seven, "github.com/acme/docs")])).toHaveLength(2);
  });

  it("goes by the newest commit, also when an older one's run is started again", () => {
    const [change] = changesOf(
      check({ id: "old", pullRequestNumber: 7, commitSha: "a0", ...ran(0), startedAt: at(40) }),
      check({ id: "new", pullRequestNumber: 7, status: "failure", ...ran(20) }),
    );
    expect(change!.status).toBe("failure");
    expect(change!.runs.map(({ id }) => id)).toEqual(["new"]);
  });

  it("opens the run that needs a look first", () => {
    const failed = check({ id: "failed", status: "failure", workflowId: "11" });
    const live = check({ id: "live", status: "running", workflowId: "12" });
    const long = check({ id: "long", workflowId: "13", ...ran(0, 20) });
    const short = check({ id: "short", workflowId: "14" });
    const opened = (...runs: readonly CiRun[]) => ciMainRun(changesOf(...runs)[0]!).id;
    expect(opened(short, long, live, failed)).toBe("failed");
    expect(opened(short, long, live)).toBe("live");
    expect(opened(short, long)).toBe("long");
  });

  it("says where a failed run stopped, and in which stage when it has company", () => {
    const failed = check({ status: "failure", failure: { job: "Checks", step: "Typecheck" } });
    expect(ciFailureText(failed)).toBe("CI failed at Typecheck");
    expect(ciFailureText(failed, true)).toBe("Failed at Typecheck");
    const onMain = merged({ status: "timed-out", failure: { job: "CI", step: null } });
    expect(ciFailureText(onMain)).toBe("CI on main timed out");
    // Its other jobs go on, and may take a while.
    expect(ciFailureText({ ...failed, status: "running" })).toBe("CI is failing at Typecheck");
  });
});

describe("the order of the rows", () => {
  const quick = { status: "success", startedAt: at(0), updatedAt: at(0) } as const;
  const label = { ...quick, event: "issues", workflowId: "11" } as const;

  it("puts live changes first and folds quick passing runs that check no code", () => {
    const { live, finished, background } = arrangeCiChanges(
      changesOf(
        check({ id: "older", commitSha: "c1", title: "one", branch: "one", ...ran(0) }),
        check({ id: "newer", commitSha: "c2", title: "two", branch: "two", ...ran(10) }),
        run({ id: "label", ...label }),
        run({ id: "failed-label", ...label, status: "failure" }),
        run({ id: "by-hand", ...quick, event: "workflow_dispatch" }),
        run({ id: "live", status: "running", commitSha: "c3" }),
      ),
    );
    expect(idsOf(live)).toEqual([["live"]]);
    expect(idsOf(finished)).toEqual([["newer"], ["older"], ["failed-label"], ["by-hand"]]);
    expect(idsOf(background)).toEqual([["label"]]);
  });

  it("does not fold quick runs that are all there is", () => {
    const all = arrangeCiChanges(changesOf(run({ ...label }), run({ id: "2", ...label })));
    expect(all.finished).toHaveLength(2);
    expect(all.background).toEqual([]);
  });
});

describe("the time a live run has left", () => {
  const release = (id: string, title: string, took: number, status: CiRun["status"] = "success") =>
    row(run({ id, event: "workflow_dispatch", title, status, ...ran(0, took) }));

  it("goes by the middle one of its own kind's passing runs", () => {
    const past = [
      release("1", "Desktop Release nightly", 14),
      release("2", "Desktop Release nightly", 16),
      release("3", "Desktop Release nightly", 50),
      release("4", "Desktop Release nightly", 1, "failure"),
      release("5", "Desktop Release stable", 25),
    ];
    const minutes = (title: string) => {
      const usual = ciUsualMs(past, release("live", title, 0, "running"));
      return usual === null ? null : usual / 60_000;
    };
    expect(minutes("Desktop Release nightly")).toBe(16);
    // One run is not a habit.
    expect(minutes("Desktop Release stable")).toBeNull();
  });

  it("stops guessing once a run takes longer than usual", () => {
    expect(ciTimeLeft(10 * 60_000, 3 * 60_000)).toBe("about 7m left");
    expect(ciTimeLeft(80 * 60_000, 5 * 60_000)).toBe("about 1h 15m left");
    expect(ciTimeLeft(10 * 60_000, 9.7 * 60_000)).toBe("under 1m left");
    expect(ciTimeLeft(10 * 60_000, 11 * 60_000)).toBeNull();
  });
});
