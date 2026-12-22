import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type PullRequestCheck,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestListResult,
  type PullRequestObservation,
  type VcsStatusResult,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pullRequestRecordKey } from "../../environments/pullRequests/pullRequestRecordsStore";
import type { Project, SidebarThreadSummary } from "../../types";
import {
  DEFAULT_PULL_REQUEST_SORT,
  EMPTY_PULL_REQUEST_FILTERS,
  appendHandoffToDraft,
  applyPendingPullRequestReactions,
  buildPullRequestTimeline,
  buildReviewCommentHandoff,
  countNeedsYou,
  formatPullRequestBaseFreshness,
  formatPullRequestBehindLabel,
  formatPullRequestSelection,
  formatPullRequestChecksHeadline,
  formatPullRequestChecksSummary,
  groupPullRequests,
  groupTimelineRows,
  isLinkToPullRequest,
  linkThreadsToPullRequests,
  matchesPullRequestQuery,
  matchesPullRequestSelection,
  mergePullRequestListResults,
  narrowPullRequests,
  withPullRequestRecord,
  withPullRequestRecordOnEntry,
  withPullRequestRecordOnDetail,
  parsePullRequestSelection,
  parsePullRequestsSearch,
  pullRequestEntryKey,
  pullRequestsOnProjectRepositories,
  pullRequestFilterChips,
  pullRequestProjectFacets,
  pullRequestFiltersForState,
  pullRequestFiltersFromSearch,
  pullRequestFromGitStatus,
  pullRequestBlockedLabel,
  pullRequestBadgeTone,
  pullRequestDetailOutranksListing,
  pullRequestFiltersToSearch,
  pullRequestLabelColor,
  pullRequestMergeQueueLabel,
  pullRequestMergeAlert,
  reconcilePullRequestFilters,
  resolveDefaultMergeMethod,
  resolveMergeWhenReadyBlock,
  resolveNeedsYouReason,
  resolvePullRequestMergeBlock,
  resolvePullRequestReviewPosition,
  sortPullRequests,
  summarizePullRequestChecks,
  leadThreadPullRequest,
  resolveLinkedThreadPullRequests,
  resolveThreadPullRequest,
  resolveThreadPullRequestsSettledAt,
  threadPullRequestLookupRequests,
  threadViewBranch,
  withListedLanding,
  type PullRequestDiffFile,
  type PullRequestEntry,
  type PullRequestLookupAnswers,
  type ThreadPullRequest,
  type PullRequestFilters,
  type PullRequestSort,
} from "./pullRequests.logic";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const OTHER_ENVIRONMENT_ID = EnvironmentId.make("environment-remote");
const PROJECT_ID = ProjectId.make("project-threadlines");
const OTHER_PROJECT_ID = ProjectId.make("project-other");
const WORKTREE_PROJECT_ID = ProjectId.make("project-threadlines-worktree");

/** A workspace project whose remote resolved to `repository`, or to nothing. */
function project(input: {
  readonly id: ProjectId;
  readonly repository: string | null;
  readonly environmentId?: EnvironmentId;
}): Project {
  const [owner = "", name = ""] = (input.repository ?? "/").split("/");
  return {
    id: input.id,
    environmentId: input.environmentId ?? ENVIRONMENT_ID,
    kind: "workspace",
    name: input.id,
    cwd: `/workspaces/${input.id}`,
    repositoryIdentity:
      input.repository === null
        ? null
        : {
            canonicalKey: `github:${input.repository}`,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: `https://github.com/${input.repository}.git`,
            },
            provider: "github",
            owner,
            name,
          },
    defaultModelSelection: null,
    scripts: [],
  };
}

const PROJECTS = [
  project({ id: PROJECT_ID, repository: "threadlines/threadlines" }),
  // A worktree checkout of the same remote, spelled the way GitHub also accepts.
  project({ id: WORKTREE_PROJECT_ID, repository: "Threadlines/Threadlines" }),
  project({ id: OTHER_PROJECT_ID, repository: "other/repo" }),
  project({
    id: OTHER_PROJECT_ID,
    repository: "threadlines/threadlines",
    environmentId: OTHER_ENVIRONMENT_ID,
  }),
];

function entry(overrides: Partial<PullRequestEntry> = {}): PullRequestEntry {
  const base: PullRequestListEntry = {
    provider: "github",
    projectId: PROJECT_ID,
    projectTitle: "Threadlines",
    repository: "threadlines/threadlines",
    number: 1,
    title: "Add the pull requests page",
    url: "https://github.com/threadlines/threadlines/pull/1",
    author: { login: "ada", isBot: false, avatarUrl: null },
    headBranch: "feature/pull-requests",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    additions: 10,
    deletions: 2,
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-01T12:00:00.000Z",
    viewerIsAuthor: false,
    viewerReviewRequested: false,
    labels: [],
    origin: "workspace",
  };
  return {
    ...base,
    environmentId: ENVIRONMENT_ID,
    environmentLabel: "This device",
    ...overrides,
  };
}

function thread(overrides: Partial<SidebarThreadSummary> = {}): SidebarThreadSummary {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
    title: "Build the page",
    interactionMode: "default",
    session: null,
    createdAt: "2026-09-01T09:00:00.000Z",
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    updatedAt: "2026-09-01T11:00:00.000Z",
    latestTurn: null,
    branch: "feature/pull-requests",
    worktreePath: null,
    effectiveCwd: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    ...overrides,
  };
}

describe("resolveNeedsYouReason", () => {
  it("puts a review request ahead of every author signal", () => {
    expect(
      resolveNeedsYouReason(
        entry({
          viewerReviewRequested: true,
          viewerIsAuthor: true,
          reviewDecision: "changes-requested",
          checksState: "failure",
        }),
      ),
    ).toBe("Review required");
  });

  it("reports changes before failing checks for the author's own row", () => {
    expect(
      resolveNeedsYouReason(
        entry({
          viewerIsAuthor: true,
          reviewDecision: "changes-requested",
          checksState: "failure",
        }),
      ),
    ).toBe("Changes requested");
  });

  it("stays quiet for a draft the viewer already had approved", () => {
    expect(
      resolveNeedsYouReason(
        entry({
          viewerIsAuthor: true,
          viewerCanWrite: true,
          reviewDecision: "approved",
          isDraft: true,
        }),
      ),
    ).toBeNull();
    expect(
      resolveNeedsYouReason(
        entry({ viewerIsAuthor: true, viewerCanWrite: true, reviewDecision: "approved" }),
      ),
    ).toBe("Approved");
  });

  it("requires confirmed write access for approved merge grouping while keeping review requests", () => {
    const approvedAzure = entry({
      provider: "azure-devops",
      number: 11,
      viewerIsAuthor: true,
      reviewDecision: "approved",
    });
    const approvedExplicitUnknown = entry({
      provider: "bitbucket",
      number: 12,
      viewerIsAuthor: true,
      viewerWriteAccess: "unknown",
      reviewDecision: "approved",
    });
    const reviewRequestedAzure = entry({
      provider: "azure-devops",
      number: 13,
      viewerReviewRequested: true,
      viewerWriteAccess: "unknown",
    });

    expect(resolveNeedsYouReason(approvedAzure)).toBeNull();
    expect(resolveNeedsYouReason(approvedExplicitUnknown)).toBeNull();
    expect(resolveNeedsYouReason(reviewRequestedAzure)).toBe("Review required");

    const groups = groupPullRequests({
      entries: [approvedAzure, approvedExplicitUnknown, reviewRequestedAzure],
      viewer: "ada",
      state: "open",
    });
    expect(groups.map((group) => [group.label, group.entries.map((row) => row.number)])).toEqual([
      ["Needs you", [13]],
      ["Yours", [11, 12]],
    ]);
    expect(countNeedsYou([approvedAzure, approvedExplicitUnknown])).toBe(0);
    expect(countNeedsYou([approvedAzure, approvedExplicitUnknown, reviewRequestedAzure])).toBe(1);
  });

  it("leaves the author's own row alone where they cannot push", () => {
    // A contribution to someone else's repository: the approval is news, not
    // something the author can act on, so it is not put in front of them.
    expect(
      resolveNeedsYouReason(
        entry({ viewerIsAuthor: true, viewerCanWrite: false, reviewDecision: "approved" }),
      ),
    ).toBeNull();
    expect(
      resolveNeedsYouReason(
        entry({ viewerIsAuthor: true, viewerCanWrite: false, checksState: "failure" }),
      ),
    ).toBeNull();
    // Reviewing takes no rights over the repository at all.
    expect(
      resolveNeedsYouReason(entry({ viewerCanWrite: false, viewerReviewRequested: true })),
    ).toBe("Review required");
  });

  it("says nothing about a merged or closed row", () => {
    expect(
      resolveNeedsYouReason(entry({ state: "merged", viewerReviewRequested: true })),
    ).toBeNull();
  });

  it("ignores another author's failing checks", () => {
    expect(resolveNeedsYouReason(entry({ checksState: "failure" }))).toBeNull();
  });
});

describe("groupPullRequests", () => {
  it("places each open row in exactly one group, newest first", () => {
    const needsYou = entry({ number: 1, viewerReviewRequested: true });
    const yoursOlder = entry({
      number: 2,
      viewerIsAuthor: true,
      updatedAt: "2026-09-01T08:00:00.000Z",
    });
    const yoursNewer = entry({
      number: 3,
      viewerIsAuthor: true,
      updatedAt: "2026-09-01T13:00:00.000Z",
    });
    const incoming = entry({ number: 4 });

    const groups = groupPullRequests({
      entries: [incoming, yoursOlder, needsYou, yoursNewer],
      viewer: "ada",
      state: "open",
    });

    expect(groups.map((group) => group.label)).toEqual(["Needs you", "Yours", "Incoming"]);
    expect(groups[0]?.entries.map((row) => row.number)).toEqual([1]);
    expect(groups[1]?.entries.map((row) => row.number)).toEqual([3, 2]);
    expect(groups[2]?.entries.map((row) => row.number)).toEqual([4]);
  });

  it("drops empty groups instead of heading an absent list", () => {
    const groups = groupPullRequests({
      entries: [entry({ number: 1 }), entry({ number: 2 })],
      viewer: "ada",
      state: "open",
    });
    expect(groups.map((group) => group.label)).toEqual(["Incoming"]);
  });

  it("falls back to one unlabelled list without a viewer or outside the open tab", () => {
    const withoutViewer = groupPullRequests({
      entries: [entry({ number: 1, viewerReviewRequested: true })],
      viewer: null,
      state: "open",
    });
    expect(withoutViewer).toHaveLength(1);
    expect(withoutViewer[0]?.label).toBeNull();

    const merged = groupPullRequests({
      entries: [entry({ number: 1, state: "merged", viewerIsAuthor: true })],
      viewer: "ada",
      state: "merged",
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]?.label).toBeNull();
  });

  it("drops the headings once the list is narrowed to one involvement", () => {
    const groups = groupPullRequests({
      entries: [entry({ number: 1, viewerIsAuthor: true })],
      viewer: "ada",
      state: "open",
      involvement: "yours",
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.label).toBeNull();
  });

  it("ranks what the viewer can land above what is out of their hands", () => {
    const upstream = entry({
      number: 1,
      viewerIsAuthor: true,
      viewerCanWrite: false,
      reviewDecision: "approved",
    });
    const asked = entry({ number: 2, viewerCanWrite: false, viewerReviewRequested: true });
    const followed = entry({ number: 3, viewerCanWrite: false });
    const onMine = entry({ number: 4, viewerCanWrite: true });
    // A host that never said is taken as if the viewer may push.
    const unsaid = entry({ number: 5, viewerIsAuthor: true });

    const groups = groupPullRequests({
      entries: [followed, upstream, onMine, asked, unsaid],
      viewer: "ada",
      state: "open",
    });

    expect(groups.map((group) => [group.label, group.entries.map((row) => row.number)])).toEqual([
      ["Needs you", [2]],
      ["Yours", [5]],
      ["Incoming", [4]],
      ["Contributions", [1]],
      ["Elsewhere", [3]],
    ]);
    // The sidebar count reads the same rows the page groups.
    expect(countNeedsYou([upstream, asked, followed, onMine, unsaid])).toBe(1);
  });

  it("counts only the rows that need the viewer", () => {
    expect(
      countNeedsYou([
        entry({ number: 1, viewerReviewRequested: true }),
        entry({ number: 2, viewerIsAuthor: true }),
        entry({ number: 3 }),
      ]),
    ).toBe(1);
  });
});

describe("pullRequestsOnProjectRepositories", () => {
  it("scopes by repository, not by the project a row happens to name", () => {
    // One pull request listed from another checkout of the same repository,
    // one on a different repository, and one authored row that only borrowed
    // this project's id from the checkout its host tool ran in.
    const fromSibling = entry({ number: 1, projectId: WORKTREE_PROJECT_ID });
    const elsewhere = entry({ number: 2, projectId: PROJECT_ID, repository: "other/repo" });
    const authored = entry({
      number: 3,
      projectId: PROJECT_ID,
      repository: "someone/else",
      origin: "authored",
    });

    const scoped = pullRequestsOnProjectRepositories(
      [fromSibling, elsewhere, authored],
      [project({ id: PROJECT_ID, repository: "threadlines/threadlines" })],
    );

    expect(scoped.map((row) => row.number)).toEqual([1]);
  });

  it("offers nothing for a project with no readable remote", () => {
    expect(
      pullRequestsOnProjectRepositories([entry()], [project({ id: PROJECT_ID, repository: null })]),
    ).toEqual([]);
  });
});

describe("linkThreadsToPullRequests", () => {
  it("links live threads on the same branch, most recently updated first", () => {
    const row = entry();
    const older = thread({
      id: ThreadId.make("thread-old"),
      updatedAt: "2026-09-01T09:00:00.000Z",
    });
    const newer = thread({
      id: ThreadId.make("thread-new"),
      updatedAt: "2026-09-01T14:00:00.000Z",
    });

    const linked = linkThreadsToPullRequests([row], [older, newer], PROJECTS);

    expect(linked.get(pullRequestEntryKey(row))?.map((match) => match.id)).toEqual([
      "thread-new",
      "thread-old",
    ]);
  });

  it("links a thread from a sibling project on the same repository", () => {
    const row = entry();
    const linked = linkThreadsToPullRequests(
      [row],
      [thread({ id: ThreadId.make("worktree-thread"), projectId: WORKTREE_PROJECT_ID })],
      PROJECTS,
    );

    expect(linked.get(pullRequestEntryKey(row))?.map((match) => match.id)).toEqual([
      "worktree-thread",
    ]);
  });

  it("leaves an authored row alone, whatever repository the listing says it is on", () => {
    // The row's project is only the checkout its host tool ran in, so a thread
    // in that project is not working it even where the names line up.
    const row = entry({ origin: "authored" });
    const linked = linkThreadsToPullRequests([row], [thread()], PROJECTS);

    expect(linked.has(pullRequestEntryKey(row))).toBe(false);
  });

  it("links a thread on another computer whose project points at the same repository", () => {
    // The merged list keeps one row per pull request, so the row this device
    // listed stands for the work a thread on the laptop is doing on it.
    const row = entry();
    const linked = linkThreadsToPullRequests(
      [row],
      [
        thread({
          id: ThreadId.make("laptop-thread"),
          environmentId: OTHER_ENVIRONMENT_ID,
          projectId: OTHER_PROJECT_ID,
        }),
      ],
      PROJECTS,
    );

    expect(linked.get(pullRequestEntryKey(row))?.map((match) => match.id)).toEqual([
      "laptop-thread",
    ]);
  });

  it("ignores archived threads, other branches, and other repositories", () => {
    const row = entry();
    const linked = linkThreadsToPullRequests(
      [row],
      [
        thread({ id: ThreadId.make("archived"), archivedAt: "2026-09-01T10:00:00.000Z" }),
        thread({ id: ThreadId.make("other-branch"), branch: "main" }),
        thread({ id: ThreadId.make("no-branch"), branch: null }),
        thread({ id: ThreadId.make("other-repository"), projectId: OTHER_PROJECT_ID }),
      ],
      PROJECTS,
    );

    expect(linked.has(pullRequestEntryKey(row))).toBe(false);
  });
});

describe("mergePullRequestListResults", () => {
  const listing = (
    environmentId: EnvironmentId,
    entries: readonly PullRequestListEntry[],
  ): { environmentId: EnvironmentId; environmentLabel: string; data: PullRequestListResult } => ({
    environmentId,
    environmentLabel: environmentId === ENVIRONMENT_ID ? "This device" : "Laptop",
    data: { viewer: "ada", entries, errors: [] },
  });

  it("keeps one row for a pull request two environments both list, seated with the first", () => {
    const local = entry({ number: 214 });
    const remote = entry({ number: 214, projectId: OTHER_PROJECT_ID });
    const laptopOnly = entry({
      number: 9,
      repository: "someone/else",
      projectId: OTHER_PROJECT_ID,
    });

    const merged = mergePullRequestListResults({
      state: "open",
      results: [
        listing(ENVIRONMENT_ID, [local]),
        listing(OTHER_ENVIRONMENT_ID, [remote, laptopOnly]),
      ],
    });

    expect(merged.entries.map((row) => [row.number, row.environmentId])).toEqual([
      [214, ENVIRONMENT_ID],
      [9, OTHER_ENVIRONMENT_ID],
    ]);
  });

  it("keeps each project's release tags, scoped and seated with the first environment", () => {
    const track = {
      projectId: PROJECT_ID,
      defaultBranch: "main",
      headSha: "a".repeat(40),
      unreleasedCommitCount: 2,
      prereleaseCommitCount: 0,
      prereleases: [],
      isShallow: false,
    };
    const merged = mergePullRequestListResults({
      state: "merged",
      results: [
        {
          ...listing(ENVIRONMENT_ID, []),
          data: { viewer: "ada", entries: [], errors: [], projectReleases: [track] },
        },
        {
          ...listing(OTHER_ENVIRONMENT_ID, []),
          data: {
            viewer: "ada",
            entries: [],
            errors: [],
            projectReleases: [{ ...track, projectId: OTHER_PROJECT_ID }],
          },
        },
        // An older server says nothing about tags.
        listing(ENVIRONMENT_ID, []),
      ],
    });

    expect(merged.releaseTracks.map((row) => [row.environmentId, row.projectId])).toEqual([
      [ENVIRONMENT_ID, PROJECT_ID],
      [OTHER_ENVIRONMENT_ID, OTHER_PROJECT_ID],
    ]);
  });

  it("lets a listing that holds the repository take a row this device only found by search", () => {
    const searched = entry({ number: 538, repository: "someone/else", origin: "authored" });
    const checkedOut = entry({
      number: 538,
      repository: "Someone/Else",
      projectId: OTHER_PROJECT_ID,
    });

    const merged = mergePullRequestListResults({
      state: "open",
      results: [listing(ENVIRONMENT_ID, [searched]), listing(OTHER_ENVIRONMENT_ID, [checkedOut])],
    });

    expect(merged.entries).toHaveLength(1);
    expect(merged.entries[0]).toMatchObject({
      origin: "workspace",
      environmentId: OTHER_ENVIRONMENT_ID,
      projectId: OTHER_PROJECT_ID,
    });
  });
});

function gitStatus(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/pull-requests",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

const MERGED_STATUS_PR = {
  number: 7,
  title: "Merged already",
  url: "https://github.com/threadlines/threadlines/pull/7",
  baseRef: "main",
  headRef: "feature/pull-requests",
  state: "merged",
} as const;

describe("resolveThreadPullRequest", () => {
  it("prefers the checkout's own status, which is the only source that sees a merge", () => {
    const resolved = resolveThreadPullRequest({
      thread: thread(),
      gitStatus: gitStatus({ pr: MERGED_STATUS_PR }),
      openEntries: [entry({ number: 412 })],
      projects: PROJECTS,
    });

    expect(resolved).toEqual({
      number: 7,
      state: "merged",
      isDraft: false,
      title: "Merged already",
      url: "https://github.com/threadlines/threadlines/pull/7",
      host: "github.com",
      repository: "threadlines/threadlines",
      settledAt: null,
      autoMergeEnabled: false,
      headBranch: "feature/pull-requests",
      diffStat: null,
      observedAt: null,
    });
  });

  it("carries the standing merge instruction from whichever source it reads", () => {
    const openStatusPr = { ...MERGED_STATUS_PR, state: "open", autoMergeEnabled: true } as const;
    expect(
      resolveThreadPullRequest({
        thread: thread(),
        gitStatus: gitStatus({ pr: openStatusPr }),
        openEntries: [],
        projects: PROJECTS,
      }),
    ).toMatchObject({ number: 7, autoMergeEnabled: true });

    expect(
      resolveThreadPullRequest({
        thread: thread(),
        gitStatus: null,
        openEntries: [entry({ number: 412, autoMergeEnabled: true })],
        projects: PROJECTS,
      }),
    ).toMatchObject({ number: 412, autoMergeEnabled: true });
  });

  it("falls back to the open listing when the checkout stands on another branch", () => {
    const resolved = resolveThreadPullRequest({
      thread: thread(),
      gitStatus: gitStatus({ refName: "main", pr: MERGED_STATUS_PR }),
      openEntries: [entry({ number: 412, isDraft: true })],
      projects: PROJECTS,
    });

    expect(resolved).toMatchObject({ number: 412, state: "open", isDraft: true });
  });

  it("learns a branch landed from the merged listing when the open one has dropped it", () => {
    const resolved = resolveThreadPullRequest({
      thread: thread(),
      gitStatus: gitStatus({ refName: "main" }),
      openEntries: [],
      settledEntries: [entry({ number: 412, state: "merged" })],
      projects: PROJECTS,
    });

    expect(resolved).toMatchObject({ number: 412, state: "merged" });
  });

  it("reads a branch that fell off the listings from its lookup", () => {
    const subject = thread();
    const [request] = threadPullRequestLookupRequests({
      threads: [subject],
      projects: PROJECTS,
      openEntries: [],
    });
    const answer = (pullRequest: ThreadPullRequest | null, answeredAt: string) =>
      new Map([
        [
          request!.key,
          {
            pullRequest,
            updatedAt: pullRequest === null ? null : Date.parse("2026-10-01T10:00:00.000Z"),
            answeredAt: Date.parse(answeredAt),
          },
        ],
      ]);
    const merged: ThreadPullRequest = {
      number: 412,
      state: "merged",
      isDraft: false,
      title: "Add the pull requests page",
      url: "https://github.com/threadlines/threadlines/pull/412",
      repository: "threadlines/threadlines",
      settledAt: "2026-10-01T10:00:00.000Z",
      autoMergeEnabled: false,
      headBranch: "feature/pull-requests",
      diffStat: { additions: 10, deletions: 2 },
      observedAt: null,
    };
    const resolve = (lookups: PullRequestLookupAnswers, settled = entry({ number: 9 })) =>
      resolveThreadPullRequest({
        thread: subject,
        gitStatus: null,
        openEntries: [],
        settledEntries: [settled],
        lookups,
        projects: PROJECTS,
      });
    // A row opened long ago on a branch of the same name: an earlier use of
    // the branch, or a fork's. A comment on it yesterday does not make it the
    // branch's pull request.
    const oldRow = entry({ number: 9, state: "merged", updatedAt: "2026-10-21T09:00:00.000Z" });

    expect(resolve(answer(merged, "2026-10-22T09:00:00.000Z"), oldRow)).toMatchObject({
      number: 412,
      state: "merged",
    });
    // The host saying there is none outranks it the same way.
    expect(resolve(answer(null, "2026-10-22T09:00:00.000Z"), oldRow)).toBeNull();
    // One opened since the lookup answered is news the lookup has not seen.
    expect(
      resolve(
        answer(null, "2026-10-22T09:00:00.000Z"),
        entry({ number: 413, state: "merged", createdAt: "2026-10-22T09:05:00.000Z" }),
      ),
    ).toMatchObject({ number: 413 });
  });

  it("files a fork's pull request under the repository its address names", () => {
    // The project is the fork; its branch's pull request went to upstream.
    const upstream = {
      ...MERGED_STATUS_PR,
      state: "open",
      url: "https://github.com/upstream/threadlines/pull/7",
    } as const;
    // The fork's own #7, which the shared records know is merged.
    const forkRecord = {
      provider: "github",
      repository: "threadlines/threadlines",
      number: 7,
      sequence: 1,
      observedAt: "2026-10-26T10:00:00.000Z",
      title: "Another pull request",
      url: "https://github.com/threadlines/threadlines/pull/7",
      headBranch: "other",
      state: "merged",
    } satisfies PullRequestObservation;
    const resolved = resolveThreadPullRequest({
      thread: thread(),
      gitStatus: gitStatus({ pr: upstream }),
      openEntries: [],
      projects: PROJECTS,
      records: (subject) =>
        pullRequestRecordKey(subject) === pullRequestRecordKey(forkRecord) ? forkRecord : undefined,
    });
    expect(resolved).toMatchObject({ repository: "upstream/threadlines", state: "open" });
  });

  it("weighs another computer's listing on no clock but the thread computer's", () => {
    // The other computer lists it open, by a clock running ahead of this one.
    const foreign = entry({
      number: 7,
      environmentId: OTHER_ENVIRONMENT_ID,
      observedAt: "2026-10-26T11:00:00.000Z",
    });
    const merged = {
      provider: "github",
      repository: "threadlines/threadlines",
      number: 7,
      sequence: 1,
      observedAt: "2026-10-26T10:30:00.000Z",
      title: "Add the pull requests page",
      url: "https://github.com/threadlines/threadlines/pull/7",
      headBranch: "feature/pull-requests",
      state: "merged",
    } satisfies PullRequestObservation;
    const resolved = resolveThreadPullRequest({
      thread: thread(),
      gitStatus: null,
      openEntries: [foreign],
      projects: PROJECTS,
      records: (subject) =>
        pullRequestRecordKey(subject) === pullRequestRecordKey(merged) ? merged : undefined,
    });
    expect(resolved).toMatchObject({ number: 7, state: "merged" });
  });

  it("never reads an authored row as a thread's own work", () => {
    expect(
      resolveThreadPullRequest({
        thread: thread(),
        gitStatus: null,
        openEntries: [entry({ number: 412, origin: "authored" })],
        projects: PROJECTS,
      }),
    ).toBeNull();
  });

  it("has nothing to say about a thread with no branch, an archived one, or an unlisted branch", () => {
    const openEntries = [entry({ number: 412 })];
    for (const subject of [
      thread({ branch: null }),
      thread({ archivedAt: "2026-09-01T13:00:00.000Z" }),
      thread({ branch: "feature/something-else" }),
      thread({ projectId: OTHER_PROJECT_ID }),
    ]) {
      expect(
        resolveThreadPullRequest({
          thread: subject,
          gitStatus: null,
          openEntries,
          projects: PROJECTS,
        }),
      ).toBeNull();
    }
  });
});

describe("resolveLinkedThreadPullRequests", () => {
  const linked = [
    { number: 7, url: "https://github.com/threadlines/threadlines/pull/7" },
    { number: 294, url: "https://github.com/threadlines/threadlines/pull/294" },
    { number: 295, url: "https://github.com/threadlines/threadlines/pull/295" },
  ];

  it("still looks up linked pull requests when the thread has no branch", () => {
    const requests = threadPullRequestLookupRequests({
      threads: [{ ...thread({ branch: null }), linkedPullRequests: linked }],
      projects: PROJECTS,
      openEntries: [entry({ number: 294 })],
    });

    expect(requests.map((request) => request.item)).toEqual([{ number: 7 }, { number: 295 }]);
  });

  it("draws each from the open listing, or as the thread recorded it, and never the thread's own", () => {
    const resolved = resolveLinkedThreadPullRequests({
      thread: thread({
        linkedPullRequests: linked.map((pr) => ({ ...pr, autoFix: false, autoMerge: null })),
      }),
      ownNumber: 7,
      projects: PROJECTS,
      openEntries: [
        entry({ number: 294, headBranch: "docs/lighter-pr-rules", url: linked[1]!.url }),
        // The same number on a repository this project does not point at.
        entry({ number: 295, repository: "other/repo", headBranch: "elsewhere" }),
      ],
    });

    expect(resolved).toEqual([
      expect.objectContaining({ number: 294, state: "open", headBranch: "docs/lighter-pr-rules" }),
      {
        number: 295,
        state: "open",
        isDraft: false,
        title: "#295",
        url: linked[2]!.url,
        host: "github.com",
        repository: "threadlines/threadlines",
        settledAt: null,
        autoMergeEnabled: false,
        headBranch: null,
        diffStat: null,
        observedAt: null,
      },
    ]);
  });

  it("reads one that has landed from the merged or closed listing", () => {
    const resolved = resolveLinkedThreadPullRequests({
      thread: thread({
        linkedPullRequests: linked.map((pr) => ({ ...pr, autoFix: false, autoMerge: null })),
      }),
      ownNumber: 7,
      projects: PROJECTS,
      openEntries: [entry({ number: 294, url: linked[1]!.url })],
      settledEntries: [
        entry({ number: 295, state: "merged", settledAt: "2026-09-24T10:30:00.000Z" }),
      ],
    });

    expect(resolved.map(({ number, state, settledAt }) => ({ number, state, settledAt }))).toEqual([
      { number: 294, state: "open", settledAt: null },
      { number: 295, state: "merged", settledAt: "2026-09-24T10:30:00.000Z" },
    ]);
  });

  it("looks up what the open listing does not carry, and believes whichever read is newer", () => {
    const subject = thread({
      linkedPullRequests: linked.map((pr) => ({ ...pr, autoFix: false, autoMerge: null })),
    });
    const openEntries = [
      entry({ number: 294, headBranch: "docs/lighter-pr-rules", url: linked[1]!.url }),
    ];
    const requests = threadPullRequestLookupRequests({
      threads: [subject],
      projects: PROJECTS,
      openEntries,
    });
    // The thread's own branch and the two linked ones the open listing lacks.
    expect(requests.map((request) => request.item)).toEqual([
      { branch: "feature/pull-requests" },
      { number: 7 },
      { number: 295 },
    ]);
    const lookup295 = requests.find(
      (request) => "number" in request.item && request.item.number === 295,
    )!;
    const mergedAt = "2026-10-21T16:46:35.000Z";
    const lookups: PullRequestLookupAnswers = new Map([
      [
        lookup295.key,
        {
          pullRequest: {
            number: 295,
            state: "merged",
            isDraft: false,
            title: "Fell off the merged listing",
            url: linked[2]!.url,
            repository: "threadlines/threadlines",
            settledAt: mergedAt,
            autoMergeEnabled: false,
            headBranch: "fix/elsewhere",
            diffStat: { additions: 3, deletions: 1 },
            observedAt: null,
          },
          updatedAt: Date.parse(mergedAt),
          answeredAt: Date.parse("2026-10-22T08:00:00.000Z"),
        },
      ],
    ]);
    const resolve = (settledEntries: readonly PullRequestEntry[]) =>
      resolveLinkedThreadPullRequests({
        thread: subject,
        ownNumber: 7,
        projects: PROJECTS,
        openEntries,
        settledEntries,
        lookups,
      }).find((pullRequest) => pullRequest.number === 295);

    // No listing carries it any more: the lookup's merge, not "open".
    expect(resolve([])).toMatchObject({ state: "merged", settledAt: mergedAt });
    // A settled row read after the lookup answered outranks it.
    expect(
      resolve([
        entry({
          number: 295,
          state: "closed",
          updatedAt: "2026-10-22T09:00:00.000Z",
          settledAt: "2026-10-22T09:00:00.000Z",
        }),
      ]),
    ).toMatchObject({ state: "closed" });
  });
});

describe("leadThreadPullRequest", () => {
  const pr = (
    number: number,
    state: ThreadPullRequest["state"],
    settledAt: string | null = null,
  ) => ({
    number,
    state,
    settledAt,
  });

  it("names the first one still open, and otherwise the last to land", () => {
    const ownMerged = pr(7, "merged", "2026-09-24T09:00:00.000Z");
    expect(leadThreadPullRequest([ownMerged, pr(294, "open"), pr(295, "open")])?.number).toBe(294);
    expect(
      leadThreadPullRequest([ownMerged, pr(294, "closed", "2026-09-24T10:30:00.000Z")])?.number,
    ).toBe(294);
    // The checkout's own status dates nothing, so its landing counts as just now.
    expect(
      leadThreadPullRequest([pr(7, "merged"), pr(294, "merged", "2026-09-24T10:30:00.000Z")])
        ?.number,
    ).toBe(7);
    expect(leadThreadPullRequest([])).toBeNull();
  });
});

describe("withPullRequestRecord", () => {
  const RECORD = {
    provider: "github",
    repository: "threadlines/threadlines",
    number: 7,
    sequence: 3,
    observedAt: "2026-10-26T10:00:00.000Z",
    title: "Merged elsewhere",
    url: "https://github.com/threadlines/threadlines/pull/7",
    headBranch: "feature/pull-requests",
    state: "merged",
    settledAt: "2026-10-26T09:59:30.000Z",
  } satisfies PullRequestObservation;
  const open = (observedAt: number | null): ThreadPullRequest => ({
    number: 7,
    state: "open",
    isDraft: true,
    title: "Open here",
    url: RECORD.url,
    repository: "threadlines/threadlines",
    settledAt: null,
    autoMergeEnabled: true,
    headBranch: "feature/pull-requests",
    diffStat: null,
    observedAt,
  });

  it("shows what a newer read anywhere saw, and keeps a read newer than the record", () => {
    // A checkout's status cannot say when it read, so the record is newer.
    expect(withPullRequestRecord(open(null), RECORD)).toMatchObject({
      state: "merged",
      isDraft: false,
      autoMergeEnabled: false,
      settledAt: "2026-10-26T09:59:30.000Z",
    });
    expect(withPullRequestRecord(open(Date.parse("2026-10-26T09:00:00.000Z")), RECORD).state).toBe(
      "merged",
    );
    expect(withPullRequestRecord(open(Date.parse("2026-10-26T11:00:00.000Z")), RECORD).state).toBe(
      "open",
    );
    // Another pull request's record says nothing about this one.
    expect(withPullRequestRecord(open(null), { ...RECORD, number: 8 }).state).toBe("open");
  });

  it("moves a listing row to the newer state and checks, and leaves an older record alone", () => {
    const row = entry({
      number: 7,
      state: "open",
      checksState: "pending",
      observedAt: "2026-10-26T09:00:00.000Z",
    });
    const recorded = withPullRequestRecordOnEntry(row, {
      ...RECORD,
      checks: { headSha: "abc123", state: "success", observedAt: RECORD.observedAt },
    });
    expect(recorded).toMatchObject({ state: "merged", checksState: "success" });
    expect(
      withPullRequestRecordOnEntry(row, { ...RECORD, observedAt: "2026-10-26T08:00:00.000Z" }),
    ).toBe(row);
  });

  it("tells a full read what a newer read saw, and asks for it to be read again", () => {
    // The fields the panel's header and actions read; the rest stays the read's own.
    const read = {
      number: 7,
      title: "Open here",
      state: "open",
      isDraft: false,
      autoMergeEnabled: true,
      headSha: "abc123",
      checksState: "success",
      mergedAt: null,
      closedAt: null,
      observedAt: "2026-10-26T09:00:00.000Z",
    } as unknown as PullRequestDetail;

    const merged = withPullRequestRecordOnDetail(read, RECORD);
    expect(merged.behind).toBe(true);
    expect(merged.detail).toMatchObject({
      state: "merged",
      autoMergeEnabled: false,
      mergedAt: "2026-10-26T09:59:30.000Z",
    });
    // A newer read that saw nothing new, or an older one, leaves it alone.
    const same = { ...RECORD, state: "open", autoMergeEnabled: true } as const;
    expect(withPullRequestRecordOnDetail(read, same)).toEqual({ detail: read, behind: false });
    expect(
      withPullRequestRecordOnDetail(read, { ...RECORD, observedAt: "2026-10-26T08:00:00.000Z" }),
    ).toEqual({ detail: read, behind: false });
  });
});

describe("pullRequestDetailOutranksListing", () => {
  it("lets whichever has seen a merge say so, whatever the clocks", () => {
    const read = (state: "open" | "merged", observedAt?: string) => ({
      state,
      ...(observedAt === undefined ? {} : { observedAt }),
    });
    // Another computer's chip saw the merge and has no time to compare.
    expect(
      pullRequestDetailOutranksListing({
        listed: { state: "merged", observedAt: null },
        detail: read("open"),
        detailCurrent: true,
      }),
    ).toBe(false);
    // An open answer that reads as newer still cannot undo a merge.
    expect(
      pullRequestDetailOutranksListing({
        listed: { state: "open", observedAt: Date.parse("2026-10-26T11:00:00.000Z") },
        detail: read("merged", "2026-10-26T10:00:00.000Z"),
        detailCurrent: false,
      }),
    ).toBe(true);
  });
});

describe("withListedLanding", () => {
  const fromStatus: ThreadPullRequest = {
    number: 7,
    state: "merged",
    isDraft: false,
    title: "Own",
    url: "https://github.com/threadlines/threadlines/pull/7",
    repository: "threadlines/threadlines",
    settledAt: null,
    autoMergeEnabled: false,
    headBranch: "feature/pull-requests",
    diffStat: null,
    observedAt: null,
  };
  const listed: ThreadPullRequest = { ...fromStatus, settledAt: "2026-09-17T09:00:00.000Z" };

  it("dates the checkout's read of a landing from the listing's row for it", () => {
    const dated = withListedLanding(fromStatus, listed);
    expect(dated.settledAt).toBe("2026-09-17T09:00:00.000Z");
    // Landed a week before a linked one, so the linked one is the latest news.
    expect(
      leadThreadPullRequest([
        dated,
        { number: 294, state: "merged", settledAt: "2026-09-24T10:30:00.000Z" },
      ])?.number,
    ).toBe(294);
    // Another pull request's row, or one the status still reads as open, dates nothing.
    expect(withListedLanding(fromStatus, { ...listed, number: 8 }).settledAt).toBeNull();
    expect(
      withListedLanding({ ...fromStatus, state: "open" }, { ...listed, state: "closed" }).settledAt,
    ).toBeNull();
    expect(withListedLanding(fromStatus, null)).toBe(fromStatus);
  });

  it("takes the listing's merge over a status still calling it open", () => {
    const staleOpen = { ...fromStatus, state: "open" as const };
    expect(withListedLanding(staleOpen, { ...listed, state: "merged" })).toMatchObject({
      number: 7,
      state: "merged",
      settledAt: "2026-09-17T09:00:00.000Z",
    });
    // A close can be undone, so only a merge outranks the status.
    expect(withListedLanding(staleOpen, { ...listed, state: "closed" }).state).toBe("open");
  });
});

describe("resolveThreadPullRequestsSettledAt", () => {
  const now = "2026-09-24T12:00:00.000Z";
  const own: ThreadPullRequest = {
    number: 7,
    state: "merged",
    isDraft: false,
    title: "Own",
    url: "https://github.com/threadlines/threadlines/pull/7",
    repository: "threadlines/threadlines",
    settledAt: "2026-09-24T09:00:00.000Z",
    autoMergeEnabled: false,
    headBranch: "feature/pull-requests",
    diffStat: null,
    observedAt: null,
  };
  const linkedThread = thread({
    linkedPullRequests: [
      {
        number: 294,
        url: "https://github.com/threadlines/threadlines/pull/294",
        autoFix: false,
        autoMerge: null,
      },
    ],
  });
  const settledAt = (input: {
    readonly own?: ThreadPullRequest;
    readonly settledEntries?: readonly PullRequestEntry[];
    readonly lookups?: PullRequestLookupAnswers;
  }) =>
    resolveThreadPullRequestsSettledAt({
      own: input.own,
      linked: resolveLinkedThreadPullRequests({
        thread: linkedThread,
        ownNumber: input.own?.number ?? null,
        projects: PROJECTS,
        openEntries: [],
        settledEntries: input.settledEntries ?? [],
        ...(input.lookups ? { lookups: input.lookups } : {}),
      }),
      now,
    });

  it("waits for every pull request the thread has, then takes the last landing", () => {
    // The linked one has not landed.
    expect(settledAt({ own })).toBeNull();
    // Both landed: the later of the two.
    expect(
      settledAt({
        own,
        settledEntries: [
          entry({ number: 294, state: "merged", settledAt: "2026-09-24T10:30:00.000Z" }),
        ],
      }),
    ).toBe("2026-09-24T10:30:00.000Z");
    // A thread whose only pull request was opened elsewhere wraps up on its own.
    expect(
      settledAt({
        settledEntries: [
          entry({ number: 294, state: "closed", settledAt: "2026-09-24T10:30:00.000Z" }),
        ],
      }),
    ).toBe("2026-09-24T10:30:00.000Z");
    // Nothing settled yet is nothing to wrap up.
    expect(settledAt({ own: { ...own, state: "open", settledAt: null } })).toBeNull();
  });

  it("stays wrapped up once the linked one falls off the settled listings", () => {
    // The listings keep only the newest few; a lookup still knows it landed.
    const request = threadPullRequestLookupRequests({
      threads: [linkedThread],
      projects: PROJECTS,
      openEntries: [],
    }).find((candidate) => "number" in candidate.item);
    const lookups: PullRequestLookupAnswers = new Map([
      [
        request!.key,
        {
          pullRequest: {
            ...own,
            number: 294,
            url: "https://github.com/threadlines/threadlines/pull/294",
            settledAt: "2026-09-24T10:30:00.000Z",
          },
          updatedAt: Date.parse("2026-09-24T10:30:00.000Z"),
          answeredAt: Date.parse("2026-09-24T11:00:00.000Z"),
        },
      ],
    ]);
    expect(settledAt({ own, lookups })).toBe("2026-09-24T10:30:00.000Z");
  });
});

describe("pullRequestBadgeTone", () => {
  it("wears the armed glyph only while open and not a draft", () => {
    expect(pullRequestBadgeTone("open", false, true).label).toBe("Auto-merge");
    expect(pullRequestBadgeTone("open", false, false).label).toBe("Open");
    // A draft cannot be armed, and a settled row has nothing left to land.
    expect(pullRequestBadgeTone("open", true, true).label).toBe("Draft");
    expect(pullRequestBadgeTone("merged", false, true).label).toBe("Merged");
  });
});

describe("matchesPullRequestQuery", () => {
  const row = entry({
    number: 412,
    title: "Add the pull requests page",
    author: { login: "ada", isBot: false, avatarUrl: null },
    headBranch: "feature/pull-requests",
    repository: "threadlines/threadlines",
    labels: [{ name: "needs-design", color: "d73a4a" }],
  });

  it("matches the title, number, author, branch, repository, and labels", () => {
    for (const query of [
      "PULL requests",
      "#412",
      "412",
      "ada",
      "feature/pull",
      "threadlines/threadlines",
      "needs-design",
    ]) {
      expect(matchesPullRequestQuery(row, query)).toBe(true);
    }
  });

  it("ANDs the words, so more typing narrows", () => {
    expect(matchesPullRequestQuery(row, "ada page")).toBe(true);
    expect(matchesPullRequestQuery(row, "ada terminal")).toBe(false);
  });

  it("keeps everything for an empty query", () => {
    expect(matchesPullRequestQuery(row, "   ")).toBe(true);
  });
});

describe("release bucket filter", () => {
  const rows = [
    entry({ number: 1, state: "merged", release: { channel: "unreleased", commitIndex: 0 } }),
    entry({
      number: 2,
      state: "merged",
      release: { channel: "prerelease", tag: "v1.1.0-nightly.3", commitIndex: 2 },
    }),
    entry({ number: 3, state: "merged", release: { channel: "stable", tag: "v1.0.0" } }),
    entry({ number: 4, state: "merged", baseBranch: "release/1.0" }),
  ];
  const stable = { ...EMPTY_PULL_REQUEST_FILTERS, release: "stable" as const };

  it("narrows to one bucket only while the summary that set it is on screen", () => {
    expect(
      narrowPullRequests(rows, stable, { applyRelease: true }).map((row) => row.number),
    ).toEqual([3]);
    // No summary to clear it, so it hides nothing.
    expect(narrowPullRequests(rows, stable)).toBe(rows);
  });

  it("reads and writes the bucket as a URL param, dropping anything else", () => {
    expect(parsePullRequestsSearch({ state: "merged", release: "prerelease" })).toEqual({
      state: "merged",
      release: "prerelease",
    });
    expect(parsePullRequestsSearch({ state: "merged", release: "nightly" })).toEqual({
      state: "merged",
    });
    const filters = pullRequestFiltersFromSearch({ state: "merged", release: "stable" });
    expect(filters.release).toBe("stable");
    expect(pullRequestFiltersToSearch(filters, "updated")).toEqual({ release: "stable" });
    expect(pullRequestFiltersToSearch(EMPTY_PULL_REQUEST_FILTERS, "updated")).toEqual({});
  });

  it("stays on the Merged tab and goes on any other", () => {
    expect(pullRequestFiltersForState(stable, "merged")).toBe(stable);
    expect(pullRequestFiltersForState(stable, "open")).toEqual(EMPTY_PULL_REQUEST_FILTERS);
    expect(pullRequestFiltersForState(stable, "closed").release).toBeUndefined();
  });

  it("lets the bucket go when the project changes or clears, and keeps it otherwise", () => {
    const scoped = { ...stable, project: "environment-local:project-threadlines" };
    expect(reconcilePullRequestFilters(scoped, { ...scoped, author: "ada" }).release).toBe(
      "stable",
    );
    expect(reconcilePullRequestFilters(scoped, { ...scoped, project: "" }).release).toBeUndefined();
    expect(
      reconcilePullRequestFilters(scoped, { ...scoped, project: "environment-local:project-other" })
        .release,
    ).toBeUndefined();
  });
});

describe("pullRequestProjectFacets", () => {
  it("orders project labels naturally and keeps each count with its project", () => {
    const facets = pullRequestProjectFacets([
      entry({ projectTitle: "Studio 10" }),
      entry({ projectId: OTHER_PROJECT_ID, projectTitle: "studio 2" }),
      entry({ number: 2, projectTitle: "Studio 10" }),
    ]);
    expect(facets).toEqual([
      { key: `${ENVIRONMENT_ID}:${OTHER_PROJECT_ID}`, label: "studio 2", count: 1 },
      { key: `${ENVIRONMENT_ID}:${PROJECT_ID}`, label: "Studio 10", count: 2 },
    ]);
  });
});

describe("narrowPullRequests", () => {
  const rows = [
    entry({
      number: 1,
      author: { login: "ada", isBot: false, avatarUrl: null },
      labels: [{ name: "bug", color: null }],
      reviewDecision: "approved",
      checksState: "success",
    }),
    entry({
      number: 2,
      author: { login: "Grace", isBot: false, avatarUrl: null },
      labels: [
        { name: "bug", color: null },
        { name: "wip", color: null },
      ],
      isDraft: true,
      checksState: "failure",
    }),
    entry({ number: 3, author: null, labels: [], checksState: "pending" }),
  ];
  const numbersFor = (filters: Partial<PullRequestFilters>) =>
    narrowPullRequests(rows, { ...EMPTY_PULL_REQUEST_FILTERS, ...filters }).map(
      (row) => row.number,
    );

  it("keeps every row when nothing is asked of it", () => {
    expect(narrowPullRequests(rows, EMPTY_PULL_REQUEST_FILTERS)).toBe(rows);
  });

  it("matches an author whatever the case, and drops the rows with none", () => {
    expect(numbersFor({ author: " grace " })).toEqual([2]);
  });

  it("requires every included label", () => {
    expect(numbersFor({ labels: "bug" })).toEqual([1, 2]);
    expect(numbersFor({ labels: "bug, wip" })).toEqual([2]);
  });

  it("splits the drafts, the verdicts and the checks", () => {
    expect(numbersFor({ draft: "only" })).toEqual([2]);
    expect(numbersFor({ draft: "hide" })).toEqual([1, 3]);
    expect(numbersFor({ review: "approved" })).toEqual([1]);
    // A row nobody has reviewed carries no verdict at all, which is a state of
    // its own rather than one of the host's words.
    expect(numbersFor({ review: "none" })).toEqual([2, 3]);
    expect(numbersFor({ checks: "failing" })).toEqual([2]);
    expect(numbersFor({ checks: "passing" })).toEqual([1]);
    expect(numbersFor({ checks: "running" })).toEqual([3]);
  });

  it("keeps one involvement, and one project", () => {
    const grouped = [
      entry({ number: 1, viewerReviewRequested: true }),
      entry({ number: 2, viewerIsAuthor: true }),
      entry({ number: 3, projectId: OTHER_PROJECT_ID }),
      entry({ number: 4, viewerIsAuthor: true, viewerCanWrite: false }),
      entry({ number: 5, viewerCanWrite: false }),
    ];
    const involved = (filters: Partial<PullRequestFilters>) =>
      narrowPullRequests(grouped, { ...EMPTY_PULL_REQUEST_FILTERS, ...filters }).map(
        (row) => row.number,
      );

    expect(involved({ involvement: "needs-you" })).toEqual([1]);
    expect(involved({ involvement: "yours" })).toEqual([2]);
    expect(involved({ involvement: "incoming" })).toEqual([3]);
    expect(involved({ involvement: "contributions" })).toEqual([4]);
    expect(involved({ involvement: "elsewhere" })).toEqual([5]);
    expect(involved({ project: `${ENVIRONMENT_ID}:${OTHER_PROJECT_ID}` })).toEqual([3]);
  });

  it("leaves a row authored outside the workspace out of every project", () => {
    const authored = entry({
      number: 4,
      origin: "authored",
      repository: "someone/else",
      projectId: OTHER_PROJECT_ID,
    });
    const mixed = [entry({ number: 3, projectId: OTHER_PROJECT_ID }), authored];

    // The project on an authored row is only the checkout whose host answered
    // the search, so it neither offers that project nor hides behind it.
    expect(pullRequestProjectFacets(mixed).map((facet) => facet.key)).toEqual([
      `${ENVIRONMENT_ID}:${OTHER_PROJECT_ID}`,
    ]);
    expect(
      narrowPullRequests(mixed, {
        ...EMPTY_PULL_REQUEST_FILTERS,
        project: `${ENVIRONMENT_ID}:${OTHER_PROJECT_ID}`,
      }).map((row) => row.number),
    ).toEqual([3]);
  });

  it("narrows on everything at once", () => {
    expect(numbersFor({ author: "ada", labels: "bug", checks: "passing" })).toEqual([1]);
    expect(numbersFor({ author: "ada", labels: "bug", checks: "failing" })).toEqual([]);
  });
});

describe("sortPullRequests", () => {
  const rows = [
    entry({
      number: 1,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-09-03T00:00:00.000Z",
      additions: 1,
      deletions: 1,
    }),
    entry({
      number: 2,
      createdAt: "2026-08-30T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
      additions: 400,
      deletions: 0,
    }),
    entry({
      number: 3,
      createdAt: "2026-08-15T00:00:00.000Z",
      updatedAt: "2026-09-02T00:00:00.000Z",
      additions: 10,
      deletions: 5,
    }),
  ];
  const numbersFor = (sort: PullRequestSort) =>
    sortPullRequests(rows, sort).map((row) => row.number);

  it("orders by the last update, the opening, or the size of the change", () => {
    expect(numbersFor("updated")).toEqual([1, 3, 2]);
    expect(numbersFor("newest")).toEqual([2, 3, 1]);
    expect(numbersFor("oldest")).toEqual([1, 3, 2]);
    expect(numbersFor("largest")).toEqual([2, 3, 1]);
    expect(numbersFor("smallest")).toEqual([1, 3, 2]);
  });

  it("puts the rows closest to merging first, drafts last", () => {
    const ready = [
      entry({ number: 1, reviewDecision: "approved", checksState: "success" }),
      entry({ number: 2, reviewDecision: "review-required" }),
      entry({ number: 3, checksState: "pending" }),
      entry({ number: 4, reviewDecision: "changes-requested" }),
      entry({ number: 5, checksState: "failure" }),
      entry({ number: 6, mergeability: "conflicting" }),
      entry({ number: 7, isDraft: true, reviewDecision: "approved", checksState: "success" }),
    ];

    expect(sortPullRequests(ready.toReversed(), "readiness").map((row) => row.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
  });

  it("carries the sort into the groups", () => {
    const groups = groupPullRequests({
      entries: rows,
      viewer: null,
      state: "open",
      sort: "largest",
    });
    expect(groups[0]?.entries.map((row) => row.number)).toEqual([2, 3, 1]);
  });
});

describe("the filter chips and the route's params", () => {
  it("names each narrowing and gives back the filters without it", () => {
    const filters: PullRequestFilters = {
      ...EMPTY_PULL_REQUEST_FILTERS,
      involvement: "needs-you",
      author: "ada",
      labels: "bug, wip",
      project: `${ENVIRONMENT_ID}:${PROJECT_ID}`,
      checks: "failing",
    };
    const chips = pullRequestFilterChips(filters, "Threadlines");

    expect(chips.map((chip) => chip.label)).toEqual([
      "Needs you",
      "Author: ada",
      "Label: bug",
      "Label: wip",
      "Project: Threadlines",
      "Checks failing",
    ]);
    // Removing one label leaves the other, and the rest of the filters stand.
    expect(chips[2]?.next).toEqual({ ...filters, labels: "wip" });
    expect(chips[4]?.next.project).toBe("");
    expect(chips[5]?.next.checks).toBe("any");
  });

  it("reads the filters off a link and writes only what is not resting", () => {
    const search = parsePullRequestsSearch({
      state: "closed",
      involvement: "yours",
      author: " ada ",
      labels: "bug",
      draft: "hide",
      review: "nonsense",
      checks: "running",
      sort: "smallest",
    });

    expect(search).toEqual({
      state: "closed",
      involvement: "yours",
      author: "ada",
      labels: "bug",
      draft: "hide",
      checks: "running",
      sort: "smallest",
    });
    expect(pullRequestFiltersToSearch(pullRequestFiltersFromSearch(search), "smallest")).toEqual({
      involvement: "yours",
      author: "ada",
      labels: "bug",
      draft: "hide",
      checks: "running",
      sort: "smallest",
    });
    expect(
      pullRequestFiltersToSearch(EMPTY_PULL_REQUEST_FILTERS, DEFAULT_PULL_REQUEST_SORT),
    ).toEqual({});
  });

  it("reads the sorts this page used to spell differently", () => {
    expect(parsePullRequestsSearch({ sort: "created" }).sort).toBe("newest");
    expect(parsePullRequestsSearch({ sort: "size" }).sort).toBe("largest");
    expect(parsePullRequestsSearch({ sort: "nonsense" }).sort).toBeUndefined();
  });
});

describe("the pull request a link names", () => {
  it("carries the repository through a round trip, separators and all", () => {
    const selection = {
      // Both the environment id and the repository hold the separator the
      // param is spelled with, which is what the encoding is there for.
      environmentId: EnvironmentId.make("environment:remote"),
      projectId: PROJECT_ID,
      repository: "group/sub:group/threadlines",
      number: 214,
    };

    const written = formatPullRequestSelection(selection);
    expect(written).toBe(`environment:remote:${PROJECT_ID}:214:group%2Fsub%3Agroup%2Fthreadlines`);
    expect(parsePullRequestSelection(written)).toEqual(selection);
  });

  it("still reads a link written before the param carried a repository", () => {
    expect(parsePullRequestSelection(`${ENVIRONMENT_ID}:${PROJECT_ID}:7`)).toEqual({
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      repository: null,
      number: 7,
    });
    // With no repository the row is matched on what the link does carry.
    expect(
      matchesPullRequestSelection(
        { environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID, repository: null, number: 7 },
        entry({ number: 7 }),
      ),
    ).toBe(true);
  });

  it("tells two pull requests with one number apart by their repository", () => {
    const selection = {
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      repository: "Threadlines/Threadlines",
      number: 7,
    };

    // Repository names are case-insensitive on every host here.
    expect(matchesPullRequestSelection(selection, entry({ number: 7 }))).toBe(true);
    expect(
      matchesPullRequestSelection(selection, entry({ number: 7, repository: "someone/else" })),
    ).toBe(false);
  });

  it("still marks the row after another environment takes over listing it", () => {
    const selection = {
      environmentId: OTHER_ENVIRONMENT_ID,
      projectId: OTHER_PROJECT_ID,
      repository: "threadlines/threadlines",
      number: 7,
    };

    expect(matchesPullRequestSelection(selection, entry({ number: 7 }))).toBe(true);
  });

  it("drops a value that names no pull request", () => {
    expect(parsePullRequestSelection("")).toBeNull();
    expect(parsePullRequestSelection(`${ENVIRONMENT_ID}:${PROJECT_ID}`)).toBeNull();
    expect(parsePullRequestSelection(`${ENVIRONMENT_ID}:${PROJECT_ID}:0`)).toBeNull();
    expect(parsePullRequestSelection(`${ENVIRONMENT_ID}:${PROJECT_ID}:none:repo`)).toBeNull();
  });
});

describe("pullRequestLabelColor", () => {
  it("takes a hex triplet with or without its hash and refuses anything else", () => {
    expect(pullRequestLabelColor("d73a4a")).toBe("#d73a4a");
    expect(pullRequestLabelColor("#D73A4A")).toBe("#D73A4A");
    expect(pullRequestLabelColor("red")).toBeNull();
    expect(pullRequestLabelColor("#abc")).toBeNull();
    expect(pullRequestLabelColor(null)).toBeNull();
  });
});

describe("summarizePullRequestChecks", () => {
  const check = (name: string, status: "pending" | "success" | "failure" | "skipped") => ({
    name,
    status,
    description: null,
    url: null,
  });

  it("lists only what is failing or still running, failures first", () => {
    const summary = summarizePullRequestChecks([
      check("build", "success"),
      check("deploy", "pending"),
      check("lint", "failure"),
      check("docs", "skipped"),
    ]);

    expect(summary.state).toBe("failure");
    expect(summary.attention.map((entry) => entry.name)).toEqual(["lint", "deploy"]);
    expect(formatPullRequestChecksSummary(summary)).toBe(
      "1 failing, 1 running, 1 passed, 1 skipped",
    );
  });

  it("reads all-green as one line with nothing to list", () => {
    const summary = summarizePullRequestChecks([
      check("build", "success"),
      check("e2e", "skipped"),
    ]);

    expect(summary.state).toBe("success");
    expect(summary.attention).toEqual([]);
    expect(formatPullRequestChecksSummary(summary)).toBe("1 passed, 1 skipped");
  });

  it("has nothing to say without checks", () => {
    const summary = summarizePullRequestChecks([]);

    expect(summary.state).toBe("none");
    expect(formatPullRequestChecksSummary(summary)).toBe("No checks reported.");
  });

  it("reads the rollup as one phrase for the header", () => {
    const headline = (statuses: readonly ("pending" | "success" | "failure" | "skipped")[]) =>
      formatPullRequestChecksHeadline(
        summarizePullRequestChecks(
          statuses.map((status, index) => check(`check-${index}`, status)),
        ),
      );
    const times = <Value>(count: number, value: Value) =>
      Array.from({ length: count }, () => value);

    expect(headline([])).toBe("No checks reported");
    expect(headline(times(16, "success" as const))).toBe("All checks passed");
    // Skipped checks count towards the total but are never what it is about.
    expect(headline([...times(13, "success" as const), ...times(3, "skipped" as const)])).toBe(
      "13 of 16 passing",
    );
    expect(
      headline([
        ...times(3, "failure" as const),
        ...times(4, "pending" as const),
        ...times(9, "success" as const),
      ]),
    ).toBe("3 of 16 failing");
    expect(headline([...times(9, "pending" as const), ...times(2, "success" as const)])).toBe(
      "9 of 11 running",
    );
  });
});

describe("resolvePullRequestMergeBlock", () => {
  it("names what is in the way, draft before conflicts, and nothing when clear", () => {
    expect(resolvePullRequestMergeBlock({ mergeability: "conflicting", isDraft: true })).toBe(
      "Mark as ready first",
    );
    expect(resolvePullRequestMergeBlock({ mergeability: "conflicting", isDraft: false })).toBe(
      "Resolve the conflicts first",
    );
    expect(resolvePullRequestMergeBlock({ mergeability: "unknown", isDraft: false })).toBeNull();
  });

  it("says what the host's own rules are waiting on", () => {
    const check = (status: PullRequestCheck["status"]) => ({
      name: status,
      status,
      description: null,
      url: null,
    });
    const blocked = {
      mergeability: "mergeable" as const,
      isDraft: false,
      mergeGate: "blocked" as const,
    };

    expect(
      resolvePullRequestMergeBlock({
        ...blocked,
        checks: [check("pending"), check("pending"), check("failure")],
      }),
    ).toBe("Waiting on 2 checks");
    expect(resolvePullRequestMergeBlock({ ...blocked, checks: [check("pending")] })).toBe(
      "Waiting on 1 check",
    );
    expect(
      resolvePullRequestMergeBlock({ ...blocked, checks: [check("failure"), check("success")] }),
    ).toBe("A check failed");
    expect(
      resolvePullRequestMergeBlock({
        ...blocked,
        checks: [check("success")],
        reviewDecision: "review-required",
      }),
    ).toBe("Needs an approving review");
    expect(resolvePullRequestMergeBlock({ ...blocked, checks: [] })).toBe(
      "Blocked by branch rules",
    );
    expect(resolvePullRequestMergeBlock({ ...blocked, mergeGate: "behind" })).toBe(
      "Update the branch first",
    );
    const queue = {
      ...blocked,
      mergeGate: "behind" as const,
      mergeQueue: { position: null },
      requiresUpToDateBranch: true,
      baseComparison: "behind" as const,
    };
    expect(resolvePullRequestMergeBlock(queue)).toBeNull();
    expect(resolvePullRequestMergeBlock({ ...queue, checks: [check("failure")] })).toBe(
      "A check failed",
    );
    // A running check on its own is not a block: without a rule requiring it,
    // the host merges anyway.
    expect(
      resolvePullRequestMergeBlock({ ...blocked, mergeGate: "clear", checks: [check("pending")] }),
    ).toBeNull();
  });
});

describe("resolveMergeWhenReadyBlock", () => {
  it("stops only for what a merge queue cannot fix for itself", () => {
    expect(resolveMergeWhenReadyBlock({ mergeability: "mergeable", isDraft: true })).toBe(
      "Mark as ready first",
    );
    expect(resolveMergeWhenReadyBlock({ mergeability: "conflicting", isDraft: false })).toBe(
      "Resolve the conflicts first",
    );
    // A stale base and a rule still waiting are the queue's own work: it
    // builds its merge on the latest base and waits the checks out there.
    expect(resolveMergeWhenReadyBlock({ mergeability: "mergeable", isDraft: false })).toBeNull();
  });
});

describe("pullRequestMergeQueueLabel", () => {
  const base = { baseBranch: "main", autoMergeEnabled: false };

  it("says nothing where the base runs no queue", () => {
    expect(pullRequestMergeQueueLabel({ ...base, autoMergeEnabled: true })).toBeNull();
  });

  it("counts a place in the queue in English, and leaves first place bare", () => {
    const at = (position: number) =>
      pullRequestMergeQueueLabel({ ...base, mergeQueue: { position } })?.label;
    expect(at(1)).toBe("Queued");
    expect(at(2)).toBe("Queued, 2nd");
    expect(at(3)).toBe("Queued, 3rd");
    expect(at(4)).toBe("Queued, 4th");
    expect(at(11)).toBe("Queued, 11th");
    expect(at(21)).toBe("Queued, 21st");
    expect(pullRequestMergeQueueLabel({ ...base, mergeQueue: { position: 2 } })?.tooltip).toBe(
      "In the merge queue for main",
    );
  });

  it("says what an armed pull request is waiting to do, and nothing when it is not armed", () => {
    expect(
      pullRequestMergeQueueLabel({
        ...base,
        autoMergeEnabled: true,
        mergeQueue: { position: null },
      })?.label,
    ).toBe("Merge when ready");
    expect(pullRequestMergeQueueLabel({ ...base, mergeQueue: { position: null } })).toBeNull();
  });

  it("says the queue gave it back after its own run failed, naming what failed", () => {
    const removal = {
      id: "RFMQE_1",
      removedAt: "2026-09-22T23:16:04Z",
      failedChecks: [{ name: "Browser Test", status: "failure", description: null, url: null }],
    } as const;
    expect(
      pullRequestMergeQueueLabel({ ...base, mergeQueue: { position: null, removal } }),
    ).toEqual({
      label: "Queue failed",
      tooltip: "The merge queue took it out after Browser Test failed",
      failed: true,
    });
    // Armed again, it is on its way back, and that is what the header says.
    expect(
      pullRequestMergeQueueLabel({
        ...base,
        autoMergeEnabled: true,
        mergeQueue: { position: null, removal },
      })?.label,
    ).toBe("Merge when ready");
  });
});

describe("handing a review comment to a thread", () => {
  it("quotes the comment line by line and lands under what the user was typing", () => {
    const handoff = buildReviewCommentHandoff({
      number: 42,
      author: "grace",
      body: "Rename this.\n\nIt shadows the outer one.\n",
    });

    expect(handoff).toBe(
      "Address this review comment on pull request #42.\n\nReview comment by grace:\n" +
        "> Rename this.\n>\n> It shadows the outer one.",
    );
    expect(appendHandoffToDraft("", handoff)).toBe(handoff);
    expect(appendHandoffToDraft("Half a thought\n", handoff)).toBe(`Half a thought\n\n${handoff}`);
  });

  it("replaces the last hand-off and nothing else", () => {
    const first = "Fix this.";
    const second = "Fix that.";

    // The user's words survive on both sides of the hand-off that leaves.
    expect(appendHandoffToDraft(`Mine\n\n${first}`, second, first)).toBe(`Mine\n\n${second}`);
    expect(appendHandoffToDraft(`${first}\n\nMine after`, second, first)).toBe(
      `Mine after\n\n${second}`,
    );
    // A hand-off the user has since edited away is left alone.
    expect(appendHandoffToDraft("Mine only", second, first)).toBe(`Mine only\n\n${second}`);
  });
});

/**
 * One hunk covering old lines 1-3 and new lines 1-4: a context line, then one
 * line replaced by two, then a context line.
 */
const REVIEW_FILE: PullRequestDiffFile = {
  hunks: [
    {
      deletionStart: 1,
      additionStart: 1,
      hunkContent: [
        { type: "context", lines: 1 },
        { type: "change", deletions: 1, additions: 2 },
        { type: "context", lines: 1 },
      ],
    },
  ],
};

describe("resolvePullRequestReviewPosition", () => {
  it("reads a marked line as added, deleted, or context on the marked side", () => {
    expect(resolvePullRequestReviewPosition(REVIEW_FILE, 2, "right")).toEqual({
      kind: "added",
      newLine: 2,
    });
    expect(resolvePullRequestReviewPosition(REVIEW_FILE, 2, "left")).toEqual({
      kind: "deleted",
      oldLine: 2,
    });
    // A context line exists in both files, so it is the only kind with a side.
    expect(resolvePullRequestReviewPosition(REVIEW_FILE, 4, "right")).toEqual({
      kind: "context",
      oldLine: 3,
      newLine: 4,
      side: "right",
    });
  });

  it("refuses a line the diff does not draw", () => {
    expect(resolvePullRequestReviewPosition(REVIEW_FILE, 4, "left")).toBeNull();
    expect(resolvePullRequestReviewPosition(REVIEW_FILE, 99, "right")).toBeNull();
  });
});

const TIMELINE_DETAIL = {
  createdAt: "2026-09-01T09:00:00.000Z",
  author: { login: "ada", isBot: false, avatarUrl: null },
  mergedAt: null,
  closedAt: null,
  url: "https://github.com/threadlines/threadlines/pull/42",
} satisfies Parameters<typeof buildPullRequestTimeline>[0];

function timelineComment(
  id: string,
  createdAt: string,
  overrides: Partial<PullRequestComment> = {},
): PullRequestComment {
  return {
    id,
    kind: "issue-comment",
    author: { login: "grace", isBot: false, avatarUrl: null },
    body: `body ${id}`,
    createdAt,
    url: null,
    reviewState: null,
    reactions: [],
    viewerIsAuthor: false,
    ...overrides,
  };
}

describe("buildPullRequestTimeline", () => {
  it("lists everything newest first and links a commit to its page on the host", () => {
    const events = buildPullRequestTimeline(TIMELINE_DETAIL, {
      comments: [timelineComment("c1", "2026-09-01T10:00:00.000Z")],
      commits: [
        {
          oid: "abc1234def",
          messageHeadline: "Add the review bar",
          committedDate: "2026-09-01T09:30:00.000Z",
          authorLogin: "ada",
        },
      ],
      reviewThreads: [],
    });

    expect(events.map((event) => event.id)).toEqual(["c1", "abc1234def", "opened"]);
    expect(events[1]?.url).toBe(
      "https://github.com/threadlines/threadlines/pull/42/commits/abc1234def",
    );
  });

  it("reports a merge rather than the close the host records alongside it", () => {
    const events = buildPullRequestTimeline(
      {
        ...TIMELINE_DETAIL,
        mergedAt: "2026-09-02T09:00:00.000Z",
        closedAt: "2026-09-02T09:00:00.000Z",
      },
      { comments: [], commits: [], reviewThreads: [] },
    );

    expect(events.map((event) => event.kind)).toEqual(["merged", "opened"]);
  });

  it("carries each remark written on a diff line, with the line it was written on", () => {
    const events = buildPullRequestTimeline(TIMELINE_DETAIL, {
      comments: [],
      commits: [],
      reviewThreads: [
        {
          id: "thread-1",
          path: "src/app.ts",
          line: 12,
          side: "right",
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "line-1",
              author: { login: "grace", isBot: false, avatarUrl: null },
              body: "Name this something else.",
              createdAt: "2026-09-01T10:20:00.000Z",
              url: "https://github.com/threadlines/threadlines/pull/42#discussion_r1",
              reactions: [],
              viewerIsAuthor: false,
            },
            {
              id: "line-2",
              author: { login: "ada", isBot: false, avatarUrl: null },
              body: "Done.",
              createdAt: "2026-09-01T10:30:00.000Z",
              url: null,
              reactions: [],
              viewerIsAuthor: true,
            },
          ],
        },
      ],
    });

    expect(events.map((event) => event.id)).toEqual(["line-2", "line-1", "opened"]);
    expect(events[1]).toMatchObject({
      kind: "comment",
      body: "Name this something else.",
      actor: { login: "grace" },
      url: "https://github.com/threadlines/threadlines/pull/42#discussion_r1",
      path: "src/app.ts",
      line: 12,
    });
  });
});

describe("formatPullRequestBaseFreshness", () => {
  it("states the count when the host gave one and drops it when it did not", () => {
    const behind = { baseComparison: "behind", baseBranch: "main" } as const;

    expect(formatPullRequestBaseFreshness({ ...behind, behindBy: 3 })).toBe(
      "Behind main by 3 commits",
    );
    expect(formatPullRequestBaseFreshness({ ...behind, behindBy: 1 })).toBe(
      "Behind main by 1 commit",
    );
    expect(formatPullRequestBaseFreshness({ ...behind, behindBy: null })).toBe("Behind main");
    expect(
      formatPullRequestBaseFreshness({
        baseComparison: "up-to-date",
        baseBranch: "main",
        behindBy: null,
      }),
    ).toBeNull();
  });
});

describe("groupTimelineRows", () => {
  it("folds consecutive remarks and leaves a verdict and a commit standing", () => {
    const events = buildPullRequestTimeline(TIMELINE_DETAIL, {
      comments: [
        timelineComment("c1", "2026-09-01T10:00:00.000Z"),
        timelineComment("c2", "2026-09-01T10:05:00.000Z"),
        timelineComment("c3", "2026-09-01T10:10:00.000Z"),
        timelineComment("approval", "2026-09-01T10:15:00.000Z", {
          kind: "review",
          reviewState: "approved",
        }),
      ],
      commits: [
        {
          oid: "abc1234def",
          messageHeadline: "Add the review bar",
          committedDate: "2026-09-01T09:30:00.000Z",
          authorLogin: "ada",
        },
      ],
      reviewThreads: [],
    });

    const rows = groupTimelineRows(events);

    expect(
      rows.map((row) => (row.kind === "comments" ? `comments:${row.events.length}` : row.event.id)),
    ).toEqual(["approval", "comments:3", "abc1234def", "opened"]);
  });
});

describe("applyPendingPullRequestReactions", () => {
  it("moves the count while a press is in flight and drops a chip that empties", () => {
    const reactions = [
      { content: "thumbs-up" as const, count: 2, viewerReacted: false },
      { content: "heart" as const, count: 1, viewerReacted: true },
    ];

    expect(
      applyPendingPullRequestReactions(
        reactions,
        new Map([
          ["thumbs-up" as const, true],
          ["heart" as const, false],
        ]),
      ),
    ).toEqual([{ content: "thumbs-up", count: 3, viewerReacted: true }]);
  });
});

describe("isLinkToPullRequest", () => {
  const pullRequestUrl = "https://github.com/Threadlines/threadlines/pull/223";

  it("matches the bare address, ignoring host casing and a trailing slash", () => {
    expect(isLinkToPullRequest(pullRequestUrl, pullRequestUrl)).toBe(true);
    expect(
      isLinkToPullRequest("https://GitHub.com/Threadlines/threadlines/pull/223/", pullRequestUrl),
    ).toBe(true);
  });

  it("leaves links into a part of the pull request the tab cannot show", () => {
    expect(
      isLinkToPullRequest(
        "https://github.com/Threadlines/threadlines/pull/223/files",
        pullRequestUrl,
      ),
    ).toBe(false);
    expect(
      isLinkToPullRequest(
        "https://github.com/Threadlines/threadlines/pull/223#issuecomment-1",
        pullRequestUrl,
      ),
    ).toBe(false);
    expect(
      isLinkToPullRequest(
        "https://github.com/Threadlines/threadlines/pull/223?diff=split",
        pullRequestUrl,
      ),
    ).toBe(false);
  });

  it("leaves other pull requests and unreadable addresses alone", () => {
    expect(
      isLinkToPullRequest("https://github.com/Threadlines/threadlines/pull/224", pullRequestUrl),
    ).toBe(false);
    expect(
      isLinkToPullRequest("https://github.com/Other/threadlines/pull/223", pullRequestUrl),
    ).toBe(false);
    expect(isLinkToPullRequest("not a url", pullRequestUrl)).toBe(false);
  });
});

describe("resolveDefaultMergeMethod", () => {
  it("runs the method last used on the repository while it is still allowed", () => {
    expect(resolveDefaultMergeMethod(["merge", "squash", "rebase"], "squash")).toBe("squash");
  });

  it("falls back to the repository's first method when nothing is remembered or it is off", () => {
    expect(resolveDefaultMergeMethod(["squash", "rebase"], "merge")).toBe("squash");
    expect(resolveDefaultMergeMethod(["squash", "rebase"])).toBe("squash");
    expect(resolveDefaultMergeMethod([], "squash")).toBe("merge");
  });
});

describe("threadViewBranch", () => {
  const status = (refName: string | null) => ({ isRepo: true, refName });

  it("follows the live checkout for a thread on a shared checkout", () => {
    expect(threadViewBranch({ branch: "main", worktreePath: null }, status("feat/opus-5-5"))).toBe(
      "feat/opus-5-5",
    );
  });

  it("keeps the recorded branch for a thread that owns a worktree", () => {
    expect(threadViewBranch({ branch: "feat/a", worktreePath: "/wt/a" }, status("feat/b"))).toBe(
      "feat/a",
    );
  });

  // One session that opened two pull requests on two branches, from a shared
  // checkout still recorded on `main`: the view follows whichever branch the
  // checkout stands on, so it shows that branch's pull request.
  it("finds each pull request as a shared-checkout session moves between branches", () => {
    const sessionThread = thread({ branch: "main", worktreePath: null });
    const openEntries = [
      entry({ number: 280, headBranch: "feat/first" }),
      entry({ number: 281, headBranch: "feat/second" }),
    ];
    const resolveOn = (refName: string) => {
      const status = gitStatus({ refName, pr: null });
      return resolveThreadPullRequest({
        thread: { ...sessionThread, branch: threadViewBranch(sessionThread, status) },
        gitStatus: status,
        openEntries,
        projects: PROJECTS,
      })?.number;
    };

    expect(resolveOn("feat/first")).toBe(280);
    expect(resolveOn("feat/second")).toBe(281);
    expect(resolveOn("main")).toBeUndefined();
  });

  it("falls back to the recorded branch without a readable checkout ref", () => {
    expect(threadViewBranch({ branch: "main", worktreePath: null }, null)).toBe("main");
    expect(threadViewBranch({ branch: "main", worktreePath: null }, status(null))).toBe("main");
    expect(
      threadViewBranch({ branch: "main", worktreePath: null }, { isRepo: false, refName: "x" }),
    ).toBe("main");
  });
});

describe("host-scoped pull request identity", () => {
  const PUBLIC_PROJECT_ID = ProjectId.make("project-public-acme");
  const GHES_PROJECT_ID = ProjectId.make("project-ghes-acme");
  const AZURE_A_PROJECT_ID = ProjectId.make("project-azure-a");
  const AZURE_B_PROJECT_ID = ProjectId.make("project-azure-b");

  const publicProject: Project = {
    id: PUBLIC_PROJECT_ID,
    environmentId: ENVIRONMENT_ID,
    kind: "workspace",
    name: "acme-public",
    cwd: "/repos/acme-public",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      host: "github.com",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/app.git",
      },
      displayName: "acme/app",
      provider: "github",
      owner: "acme",
      name: "app",
    },
    defaultModelSelection: null,
    scripts: [],
  };

  const ghesProject: Project = {
    id: GHES_PROJECT_ID,
    environmentId: ENVIRONMENT_ID,
    kind: "workspace",
    name: "acme-ghes",
    cwd: "/repos/acme-ghes",
    repositoryIdentity: {
      canonicalKey: "github.acme.internal/acme/app",
      host: "github.acme.internal",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.acme.internal/acme/app.git",
      },
      displayName: "acme/app",
      provider: "github",
      owner: "acme",
      name: "app",
    },
    defaultModelSelection: null,
    scripts: [],
  };

  const azureProjectA: Project = {
    id: AZURE_A_PROJECT_ID,
    environmentId: ENVIRONMENT_ID,
    kind: "workspace",
    name: "tools-a",
    cwd: "/repos/tools-a",
    repositoryIdentity: {
      canonicalKey: "dev.azure.com/orga/proj1/tools",
      host: "dev.azure.com",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://dev.azure.com/orgA/proj1/_git/tools",
      },
      displayName: "orgA/proj1/tools",
      provider: "azure-devops",
      owner: "orgA/proj1",
      name: "tools",
    },
    defaultModelSelection: null,
    scripts: [],
  };

  const azureProjectB: Project = {
    id: AZURE_B_PROJECT_ID,
    environmentId: ENVIRONMENT_ID,
    kind: "workspace",
    name: "tools-b",
    cwd: "/repos/tools-b",
    repositoryIdentity: {
      canonicalKey: "dev.azure.com/orgb/proj2/tools",
      host: "dev.azure.com",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://dev.azure.com/orgB/proj2/_git/tools",
      },
      displayName: "orgB/proj2/tools",
      provider: "azure-devops",
      owner: "orgB/proj2",
      name: "tools",
    },
    defaultModelSelection: null,
    scripts: [],
  };

  it("keeps acme/app#42 on github.com and github.acme.internal separate across merge, selection, linking, and lookups", () => {
    const publicRow = entry({
      projectId: PUBLIC_PROJECT_ID,
      provider: "github",
      host: "github.com",
      repository: "acme/app",
      number: 42,
      headBranch: "feat/shared",
      url: "https://github.com/acme/app/pull/42",
    });
    const ghesRow = entry({
      projectId: GHES_PROJECT_ID,
      provider: "github",
      host: "github.acme.internal",
      repository: "acme/app",
      number: 42,
      headBranch: "feat/shared",
      url: "https://github.acme.internal/acme/app/pull/42",
    });

    const merged = mergePullRequestListResults({
      state: "open",
      results: [
        {
          environmentId: ENVIRONMENT_ID,
          environmentLabel: "Local",
          data: {
            entries: [publicRow, ghesRow],
            errors: [],
            viewer: "will",
          },
        },
      ],
    });
    expect(merged.entries).toHaveLength(2);
    expect(pullRequestEntryKey(publicRow)).not.toBe(pullRequestEntryKey(ghesRow));

    const ghesSelection = {
      environmentId: ENVIRONMENT_ID,
      projectId: GHES_PROJECT_ID,
      host: "github.acme.internal",
      repository: "acme/app",
      number: 42,
    };
    const encoded = formatPullRequestSelection(ghesSelection);
    expect(parsePullRequestSelection(encoded)).toEqual(ghesSelection);
    expect(matchesPullRequestSelection(ghesSelection, ghesRow)).toBe(true);
    expect(matchesPullRequestSelection(ghesSelection, publicRow)).toBe(false);

    const ghesThread = thread({
      id: ThreadId.make("thread-ghes"),
      projectId: GHES_PROJECT_ID,
      branch: "feat/shared",
    });
    const linked = linkThreadsToPullRequests(
      [publicRow, ghesRow],
      [ghesThread],
      [publicProject, ghesProject],
    );
    expect(linked.get(pullRequestEntryKey(ghesRow))).toEqual([ghesThread]);
    expect(linked.get(pullRequestEntryKey(publicRow))).toBeUndefined();

    const lookups = threadPullRequestLookupRequests({
      threads: [
        thread({
          id: ThreadId.make("thread-pub-lookup"),
          projectId: PUBLIC_PROJECT_ID,
          branch: "feat/settled",
        }),
        thread({
          id: ThreadId.make("thread-ghes-lookup"),
          projectId: GHES_PROJECT_ID,
          branch: "feat/settled",
        }),
      ],
      projects: [publicProject, ghesProject],
      openEntries: [],
    });
    expect(lookups).toHaveLength(2);
    expect(lookups.map((item) => item.host).toSorted()).toEqual([
      "github.acme.internal",
      "github.com",
    ]);
  });

  it("keeps two Azure DevOps repos named tools separate even when an older server sends bare repo names", () => {
    const legacyRowA = entry({
      projectId: AZURE_A_PROJECT_ID,
      provider: "azure-devops",
      repository: "tools",
      number: 7,
      headBranch: "feat/a",
      url: "https://dev.azure.com/orgA/proj1/_git/tools/pullrequest/7",
    });
    const legacyRowB = entry({
      projectId: AZURE_B_PROJECT_ID,
      provider: "azure-devops",
      repository: "tools",
      number: 7,
      headBranch: "feat/a",
      url: "https://dev.azure.com/orgB/proj2/_git/tools/pullrequest/7",
    });

    const merged = mergePullRequestListResults({
      state: "open",
      results: [
        {
          environmentId: ENVIRONMENT_ID,
          environmentLabel: "Local",
          data: {
            entries: [legacyRowA, legacyRowB],
            errors: [],
            viewer: null,
          },
        },
      ],
    });
    expect(merged.entries).toHaveLength(2);
    expect(pullRequestEntryKey(legacyRowA)).not.toBe(pullRequestEntryKey(legacyRowB));

    const threadA = thread({
      id: ThreadId.make("thread-az-a"),
      projectId: AZURE_A_PROJECT_ID,
      branch: "feat/a",
    });
    const linked = linkThreadsToPullRequests(
      [legacyRowA, legacyRowB],
      [threadA],
      [azureProjectA, azureProjectB],
    );
    expect(linked.get(pullRequestEntryKey(legacyRowA))).toEqual([threadA]);
    expect(linked.get(pullRequestEntryKey(legacyRowB))).toBeUndefined();
  });

  it("extracts repository and host for a custom-domain GHES pull request from git status", () => {
    const resolved = pullRequestFromGitStatus(
      "feat/enterprise",
      gitStatus({
        refName: "feat/enterprise",
        sourceControlProvider: {
          kind: "github",
          name: "GitHub",
          baseUrl: "https://git.corp.internal",
        },
        pr: {
          number: 18,
          title: "Enterprise change",
          url: "https://git.corp.internal/acme/app/pull/18",
          baseRef: "main",
          headRef: "feat/enterprise",
          state: "open",
        },
      }),
      "acme/app",
      "git.corp.internal",
    );
    expect(resolved).toMatchObject({
      number: 18,
      host: "git.corp.internal",
      repository: "acme/app",
    });
  });

  it("does not cross-match a legacy bare Azure DevOps selection onto another project", () => {
    const legacyRowA = entry({
      projectId: AZURE_A_PROJECT_ID,
      provider: "azure-devops",
      repository: "tools",
      number: 7,
      url: "https://dev.azure.com/orgA/proj1/_git/tools/pullrequest/7",
    });
    const legacyRowB = entry({
      projectId: AZURE_B_PROJECT_ID,
      provider: "azure-devops",
      repository: "tools",
      number: 7,
      url: "https://dev.azure.com/orgB/proj2/_git/tools/pullrequest/7",
    });
    const selectionForB = {
      environmentId: ENVIRONMENT_ID,
      projectId: AZURE_B_PROJECT_ID,
      host: "dev.azure.com",
      repository: "tools",
      number: 7,
    };
    expect(matchesPullRequestSelection(selectionForB, legacyRowB)).toBe(true);
    expect(matchesPullRequestSelection(selectionForB, legacyRowA)).toBe(false);
  });

  it("does not resolve or look up a saved github.com link after a project moves to GHES", () => {
    const ghesRow = entry({
      projectId: GHES_PROJECT_ID,
      provider: "github",
      host: "github.acme.internal",
      repository: "acme/app",
      number: 42,
      url: "https://github.acme.internal/acme/app/pull/42",
    });
    const savedLink = { number: 42, url: "https://github.com/acme/app/pull/42" };
    const resolved = resolveLinkedThreadPullRequests({
      thread: {
        environmentId: ENVIRONMENT_ID,
        projectId: GHES_PROJECT_ID,
        linkedPullRequests: [savedLink],
      },
      ownNumber: null,
      projects: [ghesProject],
      openEntries: [ghesRow],
    });
    expect(resolved).toEqual([
      expect.objectContaining({
        number: 42,
        url: "https://github.com/acme/app/pull/42",
        host: "github.com",
        repository: null,
      }),
    ]);

    const lookups = threadPullRequestLookupRequests({
      threads: [
        {
          environmentId: ENVIRONMENT_ID,
          projectId: GHES_PROJECT_ID,
          branch: null,
          archivedAt: null,
          linkedPullRequests: [savedLink],
        },
      ],
      projects: [ghesProject],
      openEntries: [],
    });
    expect(lookups).toEqual([]);
  });

  it("does not let withListedLanding replace a checkout PR with a merged PR from another host or repo", () => {
    const checkoutPr = {
      number: 42,
      state: "open" as const,
      isDraft: false,
      title: "Open upstream PR",
      url: "https://github.com/upstream/app/pull/42",
      host: "github.com",
      repository: "upstream/app",
      settledAt: null,
      autoMergeEnabled: false,
      headBranch: "feat/shared",
      diffStat: null,
      observedAt: null,
    };
    const mergedForkPr = {
      ...checkoutPr,
      state: "merged" as const,
      title: "Merged fork PR",
      url: "https://github.com/fork/app/pull/42",
      repository: "fork/app",
      settledAt: "2026-09-01T00:00:00.000Z",
    };
    const mergedOtherHostPr = {
      ...checkoutPr,
      state: "merged" as const,
      title: "Merged GHES PR",
      url: "https://github.acme.internal/upstream/app/pull/42",
      host: "github.acme.internal",
      settledAt: "2026-09-01T00:00:00.000Z",
    };
    expect(withListedLanding(checkoutPr, mergedForkPr)).toBe(checkoutPr);
    expect(withListedLanding(checkoutPr, mergedOtherHostPr)).toBe(checkoutPr);
  });
});

describe("branch update status, expected checks, and merge block diagnostics", () => {
  it("surfaces update-branch and conflicts in Needs you, list badges, and readiness sort order", () => {
    const ready = entry({
      number: 1,
      viewerIsAuthor: true,
      reviewDecision: "approved",
      checksState: "success",
      mergeGate: "clear",
    });
    const behind = entry({
      number: 2,
      viewerIsAuthor: true,
      reviewDecision: "approved",
      checksState: "success",
      mergeGate: "behind",
      needsBranchUpdate: true,
    });
    const conflicting = entry({
      number: 3,
      viewerIsAuthor: true,
      mergeability: "conflicting",
    });
    const blocked = entry({
      number: 4,
      viewerIsAuthor: true,
      mergeGate: "blocked",
    });

    expect(resolveNeedsYouReason(behind)).toBe("Update branch");
    expect(resolveNeedsYouReason(conflicting)).toBe("Conflicts");
    expect(pullRequestMergeAlert(behind)).toBe("Update branch");
    expect(pullRequestBlockedLabel(blocked)).toBe("Blocked");
    expect(pullRequestBlockedLabel(behind)).toBeNull();

    // Readiness sort puts clear PRs ahead of blocked and behind PRs.
    expect(
      sortPullRequests([blocked, behind, ready], "readiness").map((row) => row.number),
    ).toEqual([1, 4, 2]);
  });

  it("counts only actionable queue problems and keeps strict branches without a queue actionable", () => {
    const behind = entry({
      viewerIsAuthor: true,
      viewerCanWrite: true,
      checksState: "success",
      mergeGate: "behind",
      needsBranchUpdate: true,
      autoMergeEnabled: true,
    });
    const waiting = { ...behind, mergeQueueStatus: "enabled" as const };
    const queued = {
      ...waiting,
      mergeQueueStatus: "queued" as const,
      reviewDecision: "approved" as const,
    };
    expect(countNeedsYou([waiting, queued, { ...waiting, mergeGate: "blocked" }])).toBe(0);
    expect(pullRequestMergeAlert(queued)).toBeNull();
    expect(resolveNeedsYouReason({ ...waiting, autoMergeEnabled: false })).toBeNull();
    expect(resolveNeedsYouReason({ ...waiting, checksState: "failure" })).toBe("Checks failing");
    expect(resolveNeedsYouReason({ ...waiting, mergeability: "conflicting" })).toBe("Conflicts");
    expect(resolveNeedsYouReason({ ...waiting, mergeQueueStatus: "missing-checks" })).toBe(
      "Missing checks",
    );
    expect(
      resolveNeedsYouReason({ ...waiting, mergeQueueStatus: "failed", autoMergeEnabled: false }),
    ).toBe("Queue failed");
    expect(resolveNeedsYouReason(behind)).toBe("Update branch");
    expect(resolveNeedsYouReason({ ...behind, mergeQueueStatus: "disabled" })).toBe(
      "Update branch",
    );
  });

  it("keeps a newer detail read from turning queue lag into a manual update", () => {
    const listed = entry({
      number: 1256,
      viewerIsAuthor: true,
      mergeGate: "behind",
      needsBranchUpdate: true,
    });
    const updated = withPullRequestRecordOnEntry(listed, {
      provider: "github",
      repository: listed.repository,
      number: listed.number,
      sequence: 2,
      observedAt: "2026-10-26T10:05:00.000Z",
      title: listed.title,
      url: listed.url,
      headBranch: listed.headBranch,
      state: "open",
      mergeGate: "behind",
      mergeQueueStatus: "enabled",
      needsBranchUpdate: false,
    });
    expect(countNeedsYou([updated])).toBe(0);
    expect(pullRequestMergeAlert(updated)).toBeNull();
  });

  it("syncs mergeGate and needsBranchUpdate from shared observations onto list entries", () => {
    const listed = entry({
      number: 1256,
      mergeGate: "blocked",
      observedAt: "2026-10-26T10:00:00.000Z",
    });
    const updated = withPullRequestRecordOnEntry(listed, {
      provider: "github",
      repository: "threadlines/threadlines",
      number: 1256,
      sequence: 2,
      observedAt: "2026-10-26T10:05:00.000Z",
      title: listed.title,
      url: listed.url,
      headBranch: listed.headBranch,
      state: "open",
      mergeGate: "blocked",
      needsBranchUpdate: true,
    });
    expect(updated.needsBranchUpdate).toBe(true);
    expect(pullRequestMergeAlert(updated)).toBe("Update branch");
  });

  it("counts expected required checks separately from running checks and diagnoses strict-behind and unresolved threads", () => {
    const checks: PullRequestCheck[] = [
      { name: "Vercel", status: "success", description: null, url: null },
      {
        name: "Release Smoke",
        status: "pending",
        description: "Waiting for status to be reported",
        url: null,
        required: true,
        expected: true,
      },
      {
        name: "Browser Test",
        status: "pending",
        description: "Waiting for status to be reported",
        url: null,
        required: true,
        expected: true,
      },
    ];
    const summary = summarizePullRequestChecks(checks);
    expect(summary).toMatchObject({
      total: 3,
      passing: 1,
      failing: 0,
      pending: 2,
      expected: 2,
      skipped: 0,
      state: "pending",
    });
    expect(formatPullRequestChecksHeadline(summary)).toBe("2 of 3 expected");
    expect(formatPullRequestChecksSummary(summary)).toBe("2 expected, 1 passed");

    const baseDetail = {
      state: "open" as const,
      isDraft: false,
      mergeability: "mergeable" as const,
      mergeGate: "blocked" as const,
      reviewDecision: "approved" as const,
      checks,
      checksState: "pending" as const,
      baseComparison: "behind" as const,
      behindBy: 4,
      requiresUpToDateBranch: true,
      requiresConversationResolution: true,
      unresolvedThreadCount: 2,
    };

    expect(resolvePullRequestMergeBlock(baseDetail)).toBe("Update the branch first");
    expect(
      resolvePullRequestMergeBlock({
        ...baseDetail,
        baseComparison: "up-to-date",
      }),
    ).toBe("Waiting on 2 required checks");
    expect(
      resolvePullRequestMergeBlock({
        ...baseDetail,
        baseComparison: "up-to-date",
        checks: [{ name: "Vercel", status: "success", description: null, url: null }],
      }),
    ).toBe("Resolve 2 review conversations first");
    expect(
      formatPullRequestBehindLabel({
        baseComparison: "unknown",
        behindBy: null,
        mergeGate: "behind",
      }),
    ).toBe("behind");
    expect(
      formatPullRequestBaseFreshness({
        baseBranch: "main",
        baseComparison: "unknown",
        behindBy: null,
        mergeGate: "behind",
      }),
    ).toBe("Behind main");
  });

  it("extracts Azure DevOps PRs from gitStatus and matches bare Azure DevOps URL aliases", () => {
    const fromStatus = pullRequestFromGitStatus(
      "feat/azure-checks",
      gitStatus({
        refName: "feat/azure-checks",
        sourceControlProvider: {
          kind: "azure-devops",
          name: "Azure DevOps",
          baseUrl: "https://dev.azure.com",
        },
        pr: {
          number: 74,
          title: "Wire Azure DevOps checks",
          url: "https://acme.visualstudio.com/Platform/_git/tools/pullrequest/74",
          baseRef: "main",
          headRef: "feat/azure-checks",
          state: "open",
          autoMergeEnabled: true,
        },
      }),
    );

    expect(fromStatus).toMatchObject({
      number: 74,
      host: "dev.azure.com",
      repository: "acme/Platform/tools",
      autoMergeEnabled: true,
    });

    const targetUrl = "https://dev.azure.com/acme/Platform/_git/Platform/pullrequest/74";
    expect(
      isLinkToPullRequest(
        "https://dev.azure.com/acme/Platform/_git/Platform/pullrequest/74",
        targetUrl,
      ),
    ).toBe(true);
    expect(
      isLinkToPullRequest("https://acme.visualstudio.com/_git/Platform/pullrequest/74", targetUrl),
    ).toBe(true);
    expect(
      isLinkToPullRequest(
        "https://dev.azure.com/acme/_git/Platform/pullrequest/74?_a=files",
        targetUrl,
      ),
    ).toBe(false);
    expect(
      isLinkToPullRequest(
        "https://dev.azure.com/acme/Platform/_git/Platform/pullrequest/74/files",
        targetUrl,
      ),
    ).toBe(false);
  });

  it("extracts Gitea/Forgejo PRs from gitStatus preserving custom HTTPS ports", () => {
    const fromCodeberg = pullRequestFromGitStatus(
      "feat/gitea",
      gitStatus({
        refName: "feat/gitea",
        sourceControlProvider: {
          kind: "gitea",
          name: "Codeberg",
          baseUrl: "https://codeberg.org",
        },
        pr: {
          number: 14,
          title: "Add Forgejo support",
          url: "https://codeberg.org/alice/widget/pulls/14",
          baseRef: "main",
          headRef: "feat/gitea",
          state: "open",
        },
      }),
    );
    expect(fromCodeberg).toMatchObject({
      number: 14,
      host: "codeberg.org",
      repository: "alice/widget",
    });

    const fromCustomPort = pullRequestFromGitStatus(
      "feat/custom",
      gitStatus({
        refName: "feat/custom",
        sourceControlProvider: {
          kind: "gitea",
          name: "Forgejo",
          baseUrl: "https://git.corp.internal:8443",
        },
        pr: {
          number: 9,
          title: "Custom port PR",
          url: "https://git.corp.internal:8443/team/app/pulls/9",
          baseRef: "main",
          headRef: "feat/custom",
          state: "open",
        },
      }),
      "team/app",
      "git.corp.internal:8443",
    );
    expect(fromCustomPort).toMatchObject({
      number: 9,
      host: "git.corp.internal:8443",
      repository: "team/app",
    });
  });
});
