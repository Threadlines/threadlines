import { CiRun } from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  countsForAlerts,
  failureNoticeText,
  type FailureStream,
  followRuns,
  type OpenFailure,
  streamKey,
} from "./ciFailureRules.ts";

const decodeRun = Schema.decodeUnknownSync(CiRun);

const NOW = Date.parse("2026-12-23T12:00:00Z");
const minutes = (ago: number) => new Date(NOW - ago * 60_000).toISOString();

/** A run of Desktop Release on main that was created and ended `ago` minutes ago. */
function run(
  id: number,
  ago: number,
  status: CiRun["status"],
  overrides: Partial<CiRun> = {},
): CiRun {
  return decodeRun({
    id: String(id),
    attempt: 1,
    number: id,
    title: "Desktop Release nightly / auto",
    workflowId: "7",
    workflowName: "Desktop Release",
    workflowPath: ".github/workflows/release.yml",
    event: "workflow_dispatch",
    kind: "main",
    status,
    branch: "main",
    commitSha: "abc",
    actor: null,
    pullRequestNumber: null,
    createdAt: minutes(ago),
    startedAt: minutes(ago),
    updatedAt: minutes(ago),
    url: `https://github.com/owner/repo/actions/runs/${id}`,
    ...overrides,
  });
}

const follow = (
  known: ReadonlyMap<string, FailureStream>,
  runs: ReadonlyArray<CiRun>,
  { now = NOW, firstLook = false } = {},
) => followRuns(known, runs, { host: "GitHub.com", repository: "Owner/Repo", now, firstLook });

const failures = (streams: ReadonlyMap<string, FailureStream>): ReadonlyArray<OpenFailure> =>
  [...streams.values()].flatMap(({ failure }) => (failure === null ? [] : [failure]));

const NOTHING = new Map<string, FailureStream>();

describe("ciFailureRules", () => {
  it("follows a nightly and a stable release of one workflow apart", () => {
    const stable = { title: "Desktop Release stable / auto" };
    const broken = follow(NOTHING, [run(1, 30, "failure"), run(2, 20, "failure", stable)]);
    expect(failures(broken).map(({ id }) => id)).toEqual([
      "github.com/owner/repo/1/1",
      "github.com/owner/repo/2/1",
    ]);
    expect(failures(follow(broken, [run(3, 10, "success", stable)])).map(({ id }) => id)).toEqual([
      "github.com/owner/repo/1/1",
    ]);
  });

  it("takes versions and dates, release tags and commit messages as one stream", () => {
    const key = (overrides: Partial<CiRun>) => streamKey("r", run(1, 0, "failure", overrides));
    expect(key({ title: "WinGet 0.2.5" })).toBe(key({ title: "WinGet 0.3.0-rc.1" }));
    expect(key({ kind: "release", branch: "v1.0.0" })).toBe(
      key({ kind: "release", branch: "v1.1.0" }),
    );
    expect(key({ event: "push", title: "fix a bug" })).toBe(
      key({ event: "push", title: "add a feature" }),
    );
    expect(key({ workflowId: "8" })).not.toBe(key({}));
  });

  it("counts only what a person or a schedule started on main or in a release", () => {
    expect(countsForAlerts({ kind: "main", event: "schedule" })).toBe(true);
    expect(countsForAlerts({ kind: "release", event: "release" })).toBe(true);
    expect(countsForAlerts({ kind: "pull-request", event: "pull_request" })).toBe(false);
    expect(countsForAlerts({ kind: "other", event: "push" })).toBe(false);
    expect(countsForAlerts({ kind: "main", event: "issue_comment" })).toBe(false);
    expect(countsForAlerts({ kind: "main", event: "dynamic" })).toBe(false);
  });

  it("goes by when a run was created, and lets unfinished and cancelled ones decide nothing", () => {
    // The newer run passed while the older one was still failing slowly.
    const slow = run(1, 60, "failure", { updatedAt: minutes(1) });
    expect(failures(follow(NOTHING, [slow, run(2, 30, "success")]))).toEqual([]);

    const broken = follow(NOTHING, [run(1, 60, "timed-out")]);
    const undecided = [run(2, 50, "cancelled"), run(3, 40, "skipped"), run(4, 5, "running")];
    expect(failures(follow(broken, undecided))).toEqual(failures(broken));
  });

  it("tells attempts of one run apart by their end where the host doesn't count them", () => {
    const ended = (status: CiRun["status"], ago: number) =>
      run(1, 60, status, { endedAt: minutes(ago) });
    const broken = follow(NOTHING, [ended("failure", 50)]);
    const passed = follow(broken, [ended("success", 40)]);
    expect(failures(passed)).toEqual([]);
    // An older answer arriving late changes nothing.
    expect(failures(follow(passed, [ended("failure", 50)]))).toEqual([]);
    const again = failures(follow(passed, [ended("failure", 30)]));
    expect(again.map(({ id }) => id)).not.toEqual(failures(broken).map(({ id }) => id));
    expect(again).toHaveLength(1);
  });

  it("is quiet about a break it announced until 12 hours later", () => {
    const broken = follow(NOTHING, [run(1, 0, "failure")]);
    expect(failures(broken)[0]).toMatchObject({ announce: true, notice: { settled: [] } });

    const later = (hours: number, id: number) =>
      follow(broken, [run(id, -hours * 60, "failure")], { now: NOW + hours * 60 * 60_000 });
    expect(failures(later(11, 2))).toEqual(failures(broken));
    expect(failures(later(13, 3))[0]).toMatchObject({ runId: "3", announce: true, seen: false });

    // Asleep for both, the user hears of the one that is news now.
    const both = follow(NOTHING, [run(1, 13 * 60, "failure"), run(2, 5, "failure")]);
    expect(failures(both)[0]).toMatchObject({
      runId: "2",
      announce: true,
      notice: { settled: [] },
    });

    // Fixed in between, it is news again at once.
    const again = follow(broken, [run(2, -10, "success"), run(3, -20, "failure")], {
      now: NOW + 30 * 60_000,
    });
    expect(failures(again)[0]).toMatchObject({ runId: "3", announce: true });
  });

  it("takes a run that stops at a manual step for a pass, until it goes on and fails", () => {
    const broken = follow(NOTHING, [run(1, 60, "failure")]);
    const paused = run(2, 30, "waiting", { passedSoFar: true });
    expect(failures(follow(broken, [run(2, 30, "waiting")]))).toEqual(failures(broken));
    const fixed = follow(broken, [paused]);
    expect(failures(fixed)).toEqual([]);

    const wentOn = run(2, 30, "failure", { endedAt: minutes(1), updatedAt: minutes(1) });
    expect(failures(follow(fixed, [wentOn]))[0]).toMatchObject({ runId: "2", announce: true });
    // The same one, started again after it failed, on a host that doesn't count attempts.
    const again = run(2, 30, "waiting", { passedSoFar: true, updatedAt: minutes(0) });
    expect(failures(follow(follow(fixed, [wentOn]), [again]))).toEqual([]);
  });

  it("lists an old failure without announcing it, and spares the phone one over two hours old", () => {
    expect(failures(follow(NOTHING, [run(1, 25 * 60, "failure")]))[0]).toMatchObject({
      announce: false,
      notice: null,
    });
    expect(failures(follow(NOTHING, [run(1, 3 * 60, "failure")]))[0]).toMatchObject({
      announce: true,
      notice: null,
    });
  });

  it("cuts and cleans the names a host sends", () => {
    const [failure] = failures(
      follow(NOTHING, [
        run(1, 0, "failure", {
          title: `Desktop Release \u202e\u0007${"x".repeat(500)}`,
          kind: "release",
          branch: "v1.2.3",
        }),
      ]),
    );
    const text = failureNoticeText({ ...failure!, job: "Build\nWindows x64" });
    expect(text.title).toMatch(/^Desktop Release x+… failed$/);
    expect(text.title.length).toBeLessThan(100);
    expect(text.body).toBe("Owner/Repo: Build Windows x64 (v1.2.3)");
    // A title that doesn't start with the workflow's name is often a commit message.
    const pushed = { ...failure!, title: "fix: count again", kind: "main" as const };
    expect(failureNoticeText(pushed)).toEqual({
      title: "Desktop Release failed",
      body: "Owner/Repo",
    });
  });
});
