import type { CiRun } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { ciTracks, pickCiTracks } from "./ciOverview.logic";
import { ciRowFixture as row, ciRunFixture as run } from "./ciRun.fixture";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const tracksOf = (...runs: readonly CiRun[]) =>
  ciTracks(
    runs.map((of) => row(of)),
    NOW,
  );

describe("the workflows' lines", () => {
  const dispatched = { event: "workflow_dispatch", workflowId: "20", workflowName: "Release" };
  const quick = { startedAt: "2026-12-23T11:00:00Z", updatedAt: "2026-12-23T11:00:09Z" };

  it("keeps a workflow's kinds of run apart, and one kind together through its versions", () => {
    const tracks = tracksOf(
      run({ id: "1", title: "feat: one" }),
      run({ id: "2", title: "fix: two", createdAt: "2026-12-23T11:00:00Z" }),
      run({ id: "3", ...dispatched, title: "Release nightly 2.0.1-nightly.4" }),
      run({ id: "4", ...dispatched, title: "Release nightly 2.0.1-nightly.3" }),
      run({ id: "5", ...dispatched, title: "Release stable 2.0.0" }),
    );
    expect(tracks.map(({ name, canStart, runs }) => [name, canStart, runs.length])).toEqual([
      ["CI on main", false, 2],
      ["Release nightly 2.0.1-nightly.4", true, 2],
      ["Release stable 2.0.0", true, 1],
    ]);
    expect(tracks[0]!.runs[0]!.id).toBe("2");
  });

  it("is one line for a workflow whose runs all have titles of their own", () => {
    const titles = ["Deploy a", "Deploy b", "Deploy c", "Deploy d"];
    const tracks = tracksOf(
      ...titles.map((title, index) => run({ id: String(index), ...dispatched, title })),
    );
    expect(tracks.map(({ name, runs }) => [name, runs.length])).toEqual([["Release", 4]]);
  });

  it("leaves out pull requests, quick scheduled looks and what stopped running", () => {
    const cron = { event: "schedule", workflowId: "30", ...quick };
    expect(
      tracksOf(
        run({ id: "1", kind: "pull-request", event: "pull_request" }),
        run({ id: "2", ...cron }),
        run({ id: "3", workflowId: "40", updatedAt: "2026-11-01T10:00:00Z" }),
      ),
    ).toEqual([]);
    // A look that fails is worth its line.
    expect(
      tracksOf(run({ id: "2", ...cron }), run({ id: "4", ...cron, status: "failure" })),
    ).toHaveLength(1);
  });

  it("never hides a broken workflow behind the ones that ran later", () => {
    const tracks = tracksOf(
      ...Array.from({ length: 7 }, (_, index) =>
        run({
          id: String(index),
          workflowId: String(index),
          workflowName: `Workflow ${index}`,
          startedAt: `2026-12-23T10:0${index}:00Z`,
          status: index === 0 ? "failure" : "success",
        }),
      ),
    );
    expect(pickCiTracks(tracks).map(({ workflowId }) => workflowId)).toEqual(["0", "4", "5", "6"]);
    // One line that hides one workflow would save nothing.
    expect(pickCiTracks(tracks.slice(0, 5))).toHaveLength(5);
  });
});
