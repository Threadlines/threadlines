import {
  EnvironmentId,
  ProjectId,
  type PullRequestEntryRelease,
  type PullRequestListEntry,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_PULL_REQUEST_FILTERS,
  mergePullRequestListResults,
  narrowPullRequests,
  type PullRequestEntry,
  type PullRequestReleaseTrack,
} from "./pullRequests.logic";
import {
  buildPullRequestReleaseSections,
  isPullRequestReleaseBucketIncomplete,
  pullRequestReleaseSummaryBuckets,
  resolveActivePullRequestReleaseTrack,
  resolvePullRequestReleaseSummaryScope,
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
    // Suppresses single-project strip in unfiltered multi-project workspace even
    // when only one project currently has merged PRs.
    expect(
      resolveActivePullRequestReleaseTrack({
        ...input,
        state: "merged",
        workspaceRepositoryCount: 2,
      }),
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

describe("buildPullRequestReleaseSections", () => {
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

  it("puts work from before the latest release under its own tag, out of the latest's count", () => {
    const stableTrack = track({
      latestStable: { ...track().latestStable!, commitCount: 28 },
    });
    const rows = [
      row(1226, { channel: "stable", tag: "v0.13.1", commitIndex: 35, superseded: true }),
      row(1225, { channel: "stable", commitIndex: 40, superseded: true }),
      row(1228, { channel: "stable", tag: "v0.13.2", commitIndex: 7 }),
    ];
    expect(
      outline(
        buildPullRequestReleaseSections({
          track: stableTrack,
          entries: rows,
          projectEntries: rows,
        }),
      ).slice(1),
    ).toEqual([
      { heading: "v0.13.2", note: null, rows: [1228] },
      { heading: "v0.13.1", note: null, rows: [1226] },
      { heading: "Earlier releases", note: null, rows: [1225] },
    ]);
    expect(
      pullRequestReleaseSummaryBuckets({
        mode: "single",
        track: stableTrack,
        entries: rows,
      }).map(({ channel, count, loadedCount }) => [channel, count, loadedCount]),
    ).toEqual([
      ["unreleased", 3, 0],
      ["prerelease", 4, 0],
      ["stable", 28, 1],
    ]);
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
});

describe("All projects release summary", () => {
  const CLI_PROJECT_ID = ProjectId.make("project-cli");
  const REMOTE_ENV_ID = EnvironmentId.make("environment-remote");

  function cliTrack(overrides: Partial<PullRequestReleaseTrack> = {}): PullRequestReleaseTrack {
    return track({
      projectId: CLI_PROJECT_ID,
      unreleasedCommitCount: 2,
      prereleaseCommitCount: 1,
      latestStable: {
        tag: "v1.4.0",
        sha: "e".repeat(40),
        taggedAt: "2026-08-25T12:00:00.000Z",
        commitIndex: 4,
      },
      prereleases: [
        {
          tag: "v1.5.0-rc.2",
          sha: "f".repeat(40),
          taggedAt: "2026-08-31T10:00:00.000Z",
          commitIndex: 2,
          commitCount: 2,
        },
      ],
      ...overrides,
    });
  }

  function cliRow(
    number: number,
    release: PullRequestEntryRelease | undefined,
    overrides: Partial<PullRequestListEntry> = {},
  ): PullRequestEntry {
    return row(number, release, {
      projectId: CLI_PROJECT_ID,
      projectTitle: "CLI",
      repository: "threadlines/cli",
      url: `https://github.com/threadlines/cli/pull/${number}`,
      ...overrides,
    });
  }

  it("keeps the exact prerelease tag when only one of several tagged repos publishes prereleases", () => {
    const scope = resolvePullRequestReleaseSummaryScope({
      state: "merged",
      filters: EMPTY_PULL_REQUEST_FILTERS,
      entries: [...ROWS, cliRow(205, { channel: "stable", tag: "v1.4.0", commitIndex: 4 })],
      tracks: [track(), cliTrack({ prereleases: [] })],
      workspaceRepositoryCount: 2,
    });
    expect(scope?.mode).toBe("aggregate");
    if (scope?.mode !== "aggregate") return;

    const buckets = pullRequestReleaseSummaryBuckets(scope);
    const prerelease = buckets.find((bucket) => bucket.channel === "prerelease");
    const stable = buckets.find((bucket) => bucket.channel === "stable");
    expect(prerelease?.tag).toBe(NIGHTLY_NEW);
    expect(prerelease?.projectLabel).toBe("Threadlines");
    expect(prerelease?.projectCount).toBeUndefined();
    expect(stable?.tag).toBeUndefined();
    expect(stable?.projectCount).toBe(2);
  });

  it("gives no total, and reads the rest, when one project's release could not be counted", () => {
    const counted = track({ latestStable: { ...track().latestStable!, commitCount: 1 } });
    const scope = resolvePullRequestReleaseSummaryScope({
      state: "merged",
      filters: EMPTY_PULL_REQUEST_FILTERS,
      // The uncounted project's one row must not stand in for the counted one's.
      entries: [
        row(1240, { channel: "unreleased", commitIndex: 0 }),
        cliRow(205, { channel: "stable", tag: "v1.4.0", commitIndex: 4 }),
      ],
      tracks: [counted, cliTrack()],
      workspaceRepositoryCount: 2,
    })!;
    const stable = pullRequestReleaseSummaryBuckets(scope).find(
      (bucket) => bucket.channel === "stable",
    )!;
    expect(stable.count).toBeUndefined();
    expect(isPullRequestReleaseBucketIncomplete(stable)).toBe(true);
  });

  it("deduplicates shared repositories across Fleet environments without double-counting commits", () => {
    const remoteProject = ProjectId.make("project-threadlines-remote");
    const scope = resolvePullRequestReleaseSummaryScope({
      state: "merged",
      filters: EMPTY_PULL_REQUEST_FILTERS,
      entries: ROWS,
      tracks: [
        track({ unreleasedCommitCount: 3 }),
        track({ environmentId: REMOTE_ENV_ID, projectId: remoteProject, unreleasedCommitCount: 3 }),
      ],
      projects: [
        {
          id: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
          kind: "workspace",
          name: "Threadlines",
          cwd: "/local/threadlines",
          repositoryIdentity: {
            canonicalKey: "github.com/threadlines/threadlines",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/threadlines/threadlines.git",
            },
            displayName: "threadlines/threadlines",
            provider: "github",
            owner: "threadlines",
            name: "threadlines",
          },
        } as never,
        {
          id: remoteProject,
          environmentId: REMOTE_ENV_ID,
          kind: "workspace",
          name: "Threadlines",
          cwd: "/remote/threadlines",
          repositoryIdentity: {
            canonicalKey: "github.com/threadlines/threadlines",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/threadlines/threadlines.git",
            },
            displayName: "threadlines/threadlines",
            provider: "github",
            owner: "threadlines",
            name: "threadlines",
          },
        } as never,
      ],
      workspaceRepositoryCount: 1,
    });
    expect(scope?.mode).toBe("single");
    if (scope?.mode !== "single") return;
    expect(scope.projectLabel).toBeUndefined();
    expect(pullRequestReleaseSummaryBuckets(scope)[0]?.count).toBe(3);
  });

  it("adopts release metadata from a secondary Fleet environment when the local checkout lacks tags", () => {
    const remoteProject = ProjectId.make("project-threadlines-remote");
    const merged = mergePullRequestListResults({
      state: "merged",
      results: [
        {
          environmentId: ENVIRONMENT_ID,
          environmentLabel: "This device",
          data: {
            viewer: "ada",
            entries: [
              row(1228, undefined),
              row(77, undefined, {
                projectId: OTHER_PROJECT_ID,
                projectTitle: "Docs",
                repository: "threadlines/docs",
                url: "https://github.com/threadlines/docs/pull/77",
              }),
            ],
            errors: [],
          },
        },
        {
          environmentId: REMOTE_ENV_ID,
          environmentLabel: "Build box",
          data: {
            viewer: "ada",
            entries: [
              row(
                1228,
                { channel: "stable", tag: "v1.0.0", commitIndex: 2 },
                { projectId: remoteProject, mergeCommitSha: "b".repeat(40) },
              ),
            ],
            errors: [],
            projectReleases: [
              track({
                projectId: remoteProject,
                unreleasedCommitCount: 0,
                prereleases: [],
                latestStable: {
                  tag: "v1.0.0",
                  sha: "b".repeat(40),
                  taggedAt: "2026-08-28T12:00:00.000Z",
                  commitIndex: 2,
                },
              }),
            ],
          },
        },
      ],
    });

    // Local seat stays primary while adopting the remote release placement.
    const seated = merged.entries.find((entry) => entry.number === 1228);
    expect(seated?.environmentId).toBe(ENVIRONMENT_ID);
    expect(seated?.release).toEqual({ channel: "stable", tag: "v1.0.0", commitIndex: 2 });

    const scope = resolvePullRequestReleaseSummaryScope({
      state: "merged",
      filters: EMPTY_PULL_REQUEST_FILTERS,
      entries: merged.entries,
      tracks: merged.releaseTracks,
      projects: [
        {
          id: PROJECT_ID,
          environmentId: ENVIRONMENT_ID,
          kind: "workspace",
          name: "Threadlines",
          cwd: "/local/threadlines",
          repositoryIdentity: {
            canonicalKey: "github.com/threadlines/threadlines",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/threadlines/threadlines.git",
            },
            displayName: "threadlines/threadlines",
            provider: "github",
            owner: "threadlines",
            name: "threadlines",
          },
        } as never,
        {
          id: remoteProject,
          environmentId: REMOTE_ENV_ID,
          kind: "workspace",
          name: "Threadlines",
          cwd: "/remote/threadlines",
          repositoryIdentity: {
            canonicalKey: "github.com/threadlines/threadlines",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/threadlines/threadlines.git",
            },
            displayName: "threadlines/threadlines",
            provider: "github",
            owner: "threadlines",
            name: "threadlines",
          },
        } as never,
      ],
      workspaceRepositoryCount: 2,
    });
    expect(scope?.mode).toBe("single");
    if (!scope) return;
    const stableBucket = pullRequestReleaseSummaryBuckets(scope).find(
      (bucket) => bucket.channel === "stable",
    );
    expect(stableBucket?.loadedCount).toBe(1);
    // A server from before stable counts gives none, rather than the rows it listed.
    expect(stableBucket?.count).toBeUndefined();
    const narrowed = narrowPullRequests(
      merged.entries,
      { ...EMPTY_PULL_REQUEST_FILTERS, release: "stable" },
      { applyRelease: true },
    );
    expect(narrowed.map((entry) => entry.number)).toEqual([1228]);
  });
});
