import {
  EnvironmentId,
  ProjectId,
  type PullRequestEntryRelease,
  type PullRequestListEntry,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_PULL_REQUEST_FILTERS,
  type PullRequestEntry,
  type PullRequestReleaseTrack,
} from "./pullRequests.logic";
import {
  buildPullRequestReleaseSections,
  describeEmptyPullRequestReleaseBucket,
  effectivePullRequestReleaseFilter,
  isPullRequestReleaseTimelineSort,
  pullRequestReleaseBuckets,
  pullRequestReleaseWord,
  resolveActivePullRequestReleaseTrack,
  shortPrereleaseTag,
} from "./pullRequestsReleases.logic";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-threadlines");
const OTHER_PROJECT_ID = ProjectId.make("project-docs");
const PROJECT_KEY = `${ENVIRONMENT_ID}:${PROJECT_ID}`;
const NIGHTLY_NEW = "v0.14.0-nightly.20261208.437";
const NIGHTLY_OLD = "v0.13.3-nightly.20261207.435";

function row(
  number: number,
  release: PullRequestEntryRelease | undefined,
  overrides: Partial<PullRequestListEntry> = {},
): PullRequestEntry {
  return {
    provider: "github",
    projectId: PROJECT_ID,
    projectTitle: "Threadlines",
    repository: "threadlines/threadlines",
    number,
    title: `Change ${number}`,
    url: `https://github.com/threadlines/threadlines/pull/${number}`,
    author: null,
    headBranch: `feature/${number}`,
    baseBranch: "main",
    state: "merged",
    isDraft: false,
    additions: 1,
    deletions: 1,
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-01T12:00:00.000Z",
    settledAt: "2026-09-01T12:00:00.000Z",
    viewerIsAuthor: false,
    viewerReviewRequested: false,
    labels: [],
    origin: "workspace",
    ...(release ? { release } : {}),
    ...overrides,
    environmentId: ENVIRONMENT_ID,
    environmentLabel: "This device",
  };
}

function track(overrides: Partial<PullRequestReleaseTrack> = {}): PullRequestReleaseTrack {
  return {
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    defaultBranch: "main",
    headSha: "a".repeat(40),
    unreleasedCommitCount: 3,
    prereleaseCommitCount: 4,
    latestStable: {
      tag: "v0.13.2",
      sha: "b".repeat(40),
      taggedAt: "2026-08-28T12:00:00.000Z",
      commitIndex: 7,
    },
    prereleases: [
      {
        tag: NIGHTLY_NEW,
        sha: "c".repeat(40),
        taggedAt: "2026-08-31T12:00:00.000Z",
        commitIndex: 3,
        commitCount: 2,
      },
      {
        tag: NIGHTLY_OLD,
        sha: "d".repeat(40),
        taggedAt: "2026-08-30T12:00:00.000Z",
        commitIndex: 5,
        commitCount: 2,
      },
    ],
    isShallow: false,
    ...overrides,
  };
}

const ROWS = [
  row(1240, { channel: "unreleased", commitIndex: 0 }),
  // Touched last, landed second: the commit order wins.
  row(1237, { channel: "unreleased", commitIndex: 2 }, { updatedAt: "2026-09-05T12:00:00.000Z" }),
  row(1238, { channel: "unreleased", commitIndex: 1 }),
  row(1235, { channel: "prerelease", tag: NIGHTLY_NEW, commitIndex: 3 }),
  row(1231, { channel: "prerelease", tag: NIGHTLY_OLD, commitIndex: 5 }),
  row(1226, { channel: "stable", tag: "v0.13.2", commitIndex: 9 }),
  row(1228, { channel: "stable", tag: "v0.13.2", commitIndex: 7 }),
  row(1230, undefined, { baseBranch: "release/0.13" }),
];

/** Each section as its heading and row numbers, for a readable expectation. */
function outline(sections: ReturnType<typeof buildPullRequestReleaseSections>) {
  return sections.map((section) => ({
    heading:
      section.heading === null
        ? null
        : section.heading.kind === "tag"
          ? section.heading.tag
          : section.heading.label,
    note: section.note,
    rows: section.entries.map((entry) => entry.number),
  }));
}

describe("resolveActivePullRequestReleaseTrack", () => {
  const tracks = [track()];

  it("finds the one tagged project the Merged tab is about", () => {
    expect(
      resolveActivePullRequestReleaseTrack({
        state: "merged",
        filters: EMPTY_PULL_REQUEST_FILTERS,
        entries: ROWS,
        tracks,
      })?.projectId,
    ).toBe(PROJECT_ID);
    // Rows the viewer authored elsewhere do not make it two projects.
    expect(
      resolveActivePullRequestReleaseTrack({
        state: "merged",
        filters: EMPTY_PULL_REQUEST_FILTERS,
        entries: [...ROWS, row(9, undefined, { origin: "authored", projectId: OTHER_PROJECT_ID })],
        tracks,
      }),
    ).not.toBeNull();
  });

  it("stays out of other tabs, several projects, and untagged projects", () => {
    const input = { filters: EMPTY_PULL_REQUEST_FILTERS, entries: ROWS, tracks };
    expect(resolveActivePullRequestReleaseTrack({ ...input, state: "open" })).toBeNull();
    expect(
      resolveActivePullRequestReleaseTrack({
        ...input,
        state: "merged",
        entries: [...ROWS, row(77, undefined, { projectId: OTHER_PROJECT_ID })],
      }),
    ).toBeNull();
    expect(
      resolveActivePullRequestReleaseTrack({ ...input, state: "merged", tracks: [] }),
    ).toBeNull();
  });

  it("follows the project picked under Filters, even with other projects listed", () => {
    const entries = [...ROWS, row(77, undefined, { projectId: OTHER_PROJECT_ID })];
    expect(
      resolveActivePullRequestReleaseTrack({
        state: "merged",
        filters: { ...EMPTY_PULL_REQUEST_FILTERS, project: PROJECT_KEY },
        entries,
        tracks,
      })?.projectId,
    ).toBe(PROJECT_ID);
    expect(
      resolveActivePullRequestReleaseTrack({
        state: "merged",
        filters: {
          ...EMPTY_PULL_REQUEST_FILTERS,
          project: `${ENVIRONMENT_ID}:${OTHER_PROJECT_ID}`,
        },
        entries,
        tracks,
      }),
    ).toBeNull();
  });
});

describe("pullRequestReleaseBuckets", () => {
  it("offers three buckets when prereleases sit ahead of the latest stable", () => {
    expect(
      pullRequestReleaseBuckets(track(), ROWS).map((bucket) => [
        bucket.channel,
        bucket.count,
        bucket.tag,
      ]),
    ).toEqual([
      ["unreleased", 3, undefined],
      ["prerelease", 2, NIGHTLY_NEW],
      ["stable", 2, "v0.13.2"],
    ]);
  });

  it("offers two for a stable-only or prerelease-only repository", () => {
    expect(
      pullRequestReleaseBuckets(track({ prereleases: [] }), ROWS).map((bucket) => bucket.channel),
    ).toEqual(["unreleased", "stable"]);
    const { latestStable: _latestStable, ...noStable } = track();
    expect(pullRequestReleaseBuckets(noStable, ROWS).map((bucket) => bucket.channel)).toEqual([
      "unreleased",
      "prerelease",
    ]);
  });

  it("warns once five pull requests wait unreleased", () => {
    const four = [0, 1, 2, 3].map((index) => row(index + 1, { channel: "unreleased" }));
    expect(pullRequestReleaseBuckets(track(), four)[0]?.warn).toBe(false);
    expect(
      pullRequestReleaseBuckets(track(), [...four, row(5, { channel: "unreleased" })])[0]?.warn,
    ).toBe(true);
  });

  it("honours a bucket only while the summary offers it", () => {
    const buckets = pullRequestReleaseBuckets(track({ prereleases: [] }), ROWS);
    const filters = { ...EMPTY_PULL_REQUEST_FILTERS, release: "prerelease" as const };
    expect(effectivePullRequestReleaseFilter(filters, buckets)).toBeUndefined();
    expect(effectivePullRequestReleaseFilter(filters, null)).toBeUndefined();
    expect(effectivePullRequestReleaseFilter({ ...filters, release: "stable" }, buckets)).toBe(
      "stable",
    );
  });
});

describe("buildPullRequestReleaseSections", () => {
  it("cuts the list by tag, newest first, rows in the order they landed", () => {
    expect(
      outline(
        buildPullRequestReleaseSections({ track: track(), entries: ROWS, projectEntries: ROWS }),
      ),
    ).toEqual([
      { heading: null, note: null, rows: [1240, 1238, 1237] },
      { heading: NIGHTLY_NEW, note: null, rows: [1235] },
      { heading: NIGHTLY_OLD, note: null, rows: [1231] },
      { heading: "v0.13.2", note: null, rows: [1228, 1226] },
      { heading: "Other branches", note: null, rows: [1230] },
    ]);
  });

  it("falls back to when a row merged for rows the commit walk did not reach", () => {
    const rows = [
      row(1, { channel: "stable", tag: "v0.13.2" }, { settledAt: "2026-08-01T00:00:00.000Z" }),
      row(2, { channel: "stable", tag: "v0.13.2" }, { settledAt: "2026-08-05T00:00:00.000Z" }),
      row(3, { channel: "stable", tag: "v0.13.2", commitIndex: 8 }),
    ];
    const stable = buildPullRequestReleaseSections({
      track: track(),
      entries: rows,
      projectEntries: rows,
    }).find((section) => section.id === "stable");
    expect(stable?.entries.map((entry) => entry.number)).toEqual([3, 2, 1]);
  });

  it("notes direct commits when no unreleased pull request accounts for them", () => {
    const rows = ROWS.filter((entry) => entry.release?.channel !== "unreleased");
    const [first] = outline(
      buildPullRequestReleaseSections({
        track: track({ unreleasedCommitCount: 2 }),
        entries: rows,
        projectEntries: rows,
      }),
    );
    expect(first).toEqual({ heading: null, note: "2 direct commits on main", rows: [] });

    // When the 30-PR cap is full (e.g. 30 merges into another branch), do not
    // claim all unreleased commits are direct commits.
    const cappedOtherBranchRows = Array.from({ length: 30 }, (_, index) =>
      row(index + 1, undefined, { baseBranch: "release/0.12" }),
    );
    const [cappedFirst] = outline(
      buildPullRequestReleaseSections({
        track: track({ unreleasedCommitCount: 2 }),
        entries: cappedOtherBranchRows,
        projectEntries: cappedOtherBranchRows,
      }),
    );
    expect(cappedFirst).toEqual({
      heading: null,
      note: "2 commits on main since the last tag · none in the 30 most recent merged pull requests",
      rows: [],
    });
  });

  it("stands the latest stable tag alone when it is older than every loaded row", () => {
    const rows = Array.from({ length: 30 }, (_, index) =>
      row(index + 1, { channel: "prerelease", tag: NIGHTLY_NEW, commitIndex: index + 3 }),
    );
    const stableTrack = track({
      latestStable: {
        tag: "v0.13.2",
        sha: "b".repeat(40),
        taggedAt: "2026-08-20T12:00:00.000Z",
        commitIndex: 48,
      },
    });
    const sections = buildPullRequestReleaseSections({
      track: stableTrack,
      entries: rows,
      projectEntries: rows,
    });
    expect(outline(sections).at(-1)).toEqual({
      heading: "v0.13.2",
      note: "48 commits since v0.13.2 · showing the 30 most recent merged pull requests",
      rows: [],
    });
    // A search that hides the stable rows says nothing of the kind.
    const withStable = [...rows, row(99, { channel: "stable", tag: "v0.13.2" })];
    expect(
      outline(
        buildPullRequestReleaseSections({
          track: stableTrack,
          entries: rows,
          projectEntries: withStable,
        }),
      ).some((section) => section.heading === "v0.13.2"),
    ).toBe(false);
  });

  it("keeps notes about other buckets out of a narrowed list", () => {
    const rows = ROWS.filter((entry) => entry.release?.channel === "prerelease");
    expect(
      outline(
        buildPullRequestReleaseSections({
          track: track({ unreleasedCommitCount: 2 }),
          entries: rows,
          projectEntries: rows,
          release: "prerelease",
        }),
      ).map((section) => section.heading),
    ).toEqual([NIGHTLY_NEW, NIGHTLY_OLD]);
  });
});

describe("describeEmptyPullRequestReleaseBucket", () => {
  it("says why the latest stable bucket is empty past the listing's reach", () => {
    const rows = Array.from({ length: 30 }, (_, index) =>
      row(index + 1, { channel: "prerelease" }),
    );
    expect(
      describeEmptyPullRequestReleaseBucket({
        release: "stable",
        track: track({
          latestStable: {
            tag: "v0.13.2",
            sha: "b".repeat(40),
            taggedAt: "2026-08-20T12:00:00.000Z",
            commitIndex: 48,
          },
        }),
        projectEntries: rows,
      }),
    ).toBe(
      "v0.13.2 is older than the 30 most recent merged pull requests. 48 commits landed on main since.",
    );
  });

  it("counts direct commits for an empty unreleased bucket", () => {
    expect(
      describeEmptyPullRequestReleaseBucket({
        release: "unreleased",
        track: track({ unreleasedCommitCount: 1 }),
        projectEntries: [],
      }),
    ).toBe("No unreleased pull requests. 1 direct commit on main since the last tag.");
    expect(
      describeEmptyPullRequestReleaseBucket({
        release: "unreleased",
        track: track({ unreleasedCommitCount: 0 }),
        projectEntries: [],
      }),
    ).toBe("Everything merged is in a release.");

    // Suppresses single-project strip in unfiltered multi-project workspace even
    // when only one project currently has merged PRs.
    expect(
      resolveActivePullRequestReleaseTrack({
        state: "merged",
        filters: EMPTY_PULL_REQUEST_FILTERS,
        entries: ROWS,
        tracks: [track()],
        workspaceRepositoryCount: 2,
      }),
    ).toBeNull();
  });

  it("falls back to the usual line when the search emptied a bucket that has rows", () => {
    expect(
      describeEmptyPullRequestReleaseBucket({
        release: "stable",
        track: track(),
        projectEntries: ROWS,
      }),
    ).toBe("No pull requests match.");
  });
});

describe("release words", () => {
  it("shortens a prerelease tag to the part that changes", () => {
    expect(shortPrereleaseTag(NIGHTLY_NEW)).toBe("nightly.20261208.437");
    expect(shortPrereleaseTag("1.0.0-beta.2+build.5")).toBe("beta.2");
    expect(shortPrereleaseTag("nightly-2026")).toBe("nightly-2026");
  });

  it("says unreleased, the short prerelease, or the stable tag", () => {
    expect(pullRequestReleaseWord({ channel: "unreleased" }).word).toBe("unreleased");
    expect(pullRequestReleaseWord({ channel: "prerelease", tag: NIGHTLY_NEW })).toEqual({
      word: "nightly.20261208.437",
      description: `In ${NIGHTLY_NEW}`,
    });
    expect(pullRequestReleaseWord({ channel: "stable", tag: "v0.13.2" }).word).toBe("v0.13.2");
  });

  it("reads the timeline only under the sorts by activity", () => {
    expect(isPullRequestReleaseTimelineSort("updated")).toBe(true);
    expect(isPullRequestReleaseTimelineSort("newest")).toBe(true);
    expect(isPullRequestReleaseTimelineSort("oldest")).toBe(false);
    expect(isPullRequestReleaseTimelineSort("largest")).toBe(false);
    expect(isPullRequestReleaseTimelineSort("smallest")).toBe(false);
  });
});
