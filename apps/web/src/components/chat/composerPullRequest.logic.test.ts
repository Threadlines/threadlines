import {
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestMergeMethod,
} from "@threadlines/contracts";
import type { PullRequestAutomationHold } from "@threadlines/shared/pullRequestAutoMerge";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadPullRequest } from "../pull-requests/pullRequests.logic";
import {
  composerAutoMergeControl,
  composerPullRequestChip,
  composerPullRequestRow,
  type ComposerPendingAutoMergeAction,
} from "./composerPullRequest.logic";

const THREAD_PULL_REQUEST: ThreadPullRequest = {
  number: 234,
  state: "open",
  isDraft: false,
  title: "fix(server): migration 050 no longer stalls startup",
  url: "https://github.com/Threadlines/threadlines/pull/234",
  repository: "Threadlines/threadlines",
  settledAt: null,
  autoMergeEnabled: false,
  headBranch: null,
  diffStat: null,
  observedAt: null,
};

function check(status: PullRequestCheck["status"], name: string): PullRequestCheck {
  return { name, status, description: null, url: null } as PullRequestCheck;
}

function detail(overrides: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    provider: "github",
    projectId: "project-1",
    projectTitle: "threadlines",
    workspaceRoot: "/repo/project",
    repository: "Threadlines/threadlines",
    number: 234,
    title: "fix(server): migration 050 no longer stalls startup on large databases",
    body: "",
    url: "https://github.com/Threadlines/threadlines/pull/234",
    author: { login: "badcuban", isBot: false, avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 26,
    deletions: 25,
    changedFiles: 2,
    headBranch: "fix/migration-050-backfill-speed",
    baseBranch: "main",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T01:00:00.000Z",
    mergedAt: null,
    closedAt: null,
    viewerIsAuthor: true,
    reviewers: [],
    labels: [],
    checks: [],
    viewer: { canWrite: true, canReview: false, canManage: true },
    mergeMethods: ["squash"],
    capabilities: {
      diff: true,
      comment: true,
      actions: ["merge", "close", "enable-auto-merge", "disable-auto-merge"],
      mergeMethods: ["squash"],
      updateMethods: ["merge"],
      reactions: true,
      review: {
        inlineComment: true,
        reply: true,
        resolve: true,
        verdicts: ["approve", "comment"],
      },
      reviewers: { request: true, listCandidates: true },
      edit: { pullRequest: true, comment: true },
    },
    baseComparison: "up-to-date",
    behindBy: 0,
    autoMergeEnabled: false,
    isStacked: false,
    defaultBranch: "main",
    ...overrides,
  } as PullRequestDetail;
}

describe("composerPullRequestRow", () => {
  it("does not let a remembered read undo a merge the listing has seen since", () => {
    const remembered = detail({ state: "open" });
    const row = (state: "merged" | "closed", detailCurrent: boolean) =>
      composerPullRequestRow({
        pullRequest: { ...THREAD_PULL_REQUEST, state },
        projectTitle: null,
        detail: remembered,
        threadAutoMerge: false,
        waitingFor: null,
        detailCurrent,
      });
    expect(row("merged", false).state).toBe("merged");
    expect(row("merged", false).chip).toEqual({
      label: "Merged",
      tone: "merged",
      interactive: false,
    });
    expect(row("closed", false).state).toBe("closed");
    // A read of its own is the fresher word on what can change back: a closed
    // pull request can be reopened. A merge never is, so nothing undoes it.
    expect(row("closed", true).state).toBe("open");
    expect(row("merged", true).state).toBe("merged");
  });
});

describe("composerPullRequestChip", () => {
  it("says the merge queue gave it back, until something is set to queue it again", () => {
    const givenBack = detail({
      checksState: "success",
      mergeQueue: {
        position: null,
        removal: {
          id: "RFMQE_1",
          removedAt: "2026-09-22T23:16:04Z",
          failedChecks: [check("failure", "Browser Test")],
        },
      },
    });
    // Its own checks are green, which is exactly why the chip must not say only that.
    expect(
      composerPullRequestChip({ state: "open", detail: givenBack, armed: false, waitingFor: null }),
    ).toEqual({
      label: "Queue failed",
      tone: "failure",
      interactive: true,
    });
    expect(
      composerPullRequestChip({ state: "open", detail: givenBack, armed: true, waitingFor: null }),
    ).toEqual({
      label: "CI",
      tone: "success",
      interactive: true,
    });
  });

  it("says nothing about checks the host has yet to bring up to the latest push", () => {
    // The last commit's green, or no checks queued yet, is not this commit's verdict.
    for (const waitingFor of ["push", "checks"] as const) {
      expect(
        composerPullRequestChip({
          state: "open",
          detail: detail({ checksState: "success" }),
          armed: false,
          waitingFor,
        }),
      ).toEqual({ label: "CI", tone: "unknown", interactive: true });
    }
  });
});

/** An hour after the fixture's last update, so nothing reads as a fresh push. */
const NOW = Date.parse("2026-09-01T02:00:00.000Z");

function control(
  value: PullRequestDetail | undefined,
  thread: {
    readonly threadAutoMerge?: PullRequestMergeMethod | null;
    readonly autoFix?: boolean;
    readonly threadHold?: PullRequestAutomationHold | null;
    readonly unpushedCommits?: number;
    readonly pushedHead?: string | null;
    readonly pendingAction?: ComposerPendingAutoMergeAction | null;
  } = {},
) {
  return composerAutoMergeControl({
    detail: value,
    threadAutoMerge: thread.threadAutoMerge ?? null,
    autoFix: thread.autoFix ?? false,
    threadHold: thread.threadHold ?? null,
    unpushedCommits: thread.unpushedCommits ?? 0,
    pushedHead: thread.pushedHead ?? null,
    ...(thread.pendingAction === undefined ? {} : { pendingAction: thread.pendingAction }),
    now: NOW,
  });
}

describe("composerAutoMergeControl", () => {
  it("is hidden where the host does not say whether the pull request is armed", () => {
    expect(control(detail({ provider: "gitlab", autoMergeEnabled: null }))).toEqual({
      kind: "hidden",
    });
    expect(control(undefined)).toEqual({ kind: "hidden" });
  });

  it("explains when a host other than GitHub does not offer auto-merge", () => {
    expect(
      control(
        detail({
          provider: "gitlab",
          capabilities: { ...detail().capabilities, actions: ["merge", "close"] },
        }),
      ),
    ).toEqual({ kind: "unavailable", reason: "Auto-merge is not available for this repository" });
  });

  it("is a switch carrying the standing instruction where the host offers the next action", () => {
    expect(control(detail())).toEqual({ kind: "toggle", checked: false });
    expect(control(detail({ autoMergeEnabled: true }))).toEqual({
      kind: "toggle",
      checked: true,
    });
  });

  it("does not mistake permission to cancel for permission to enable auto-merge", () => {
    const capabilities = { ...detail().capabilities, actions: ["disable-auto-merge"] as const };
    expect(control(detail({ capabilities }))).toEqual({
      kind: "unavailable",
      reason: "Auto-merge is not available for this repository",
    });
    expect(control(detail({ capabilities, autoMergeEnabled: true }))).toEqual({
      kind: "toggle",
      checked: true,
    });
  });

  it("hands a ready GitHub PR to the server to merge at once, but still lets it join a queue", () => {
    const passed = [check("success", "build")];
    // GitHub's own switch would merge on the spot instead of arming.
    expect(control(detail({ mergeGate: "clear", checks: passed }))).toEqual({
      kind: "server",
      checked: false,
      status: "Nothing left to wait for, so it merges right away",
    });
    expect(control(detail({ mergeGate: "clear", mergeQueue: { position: null } }))).toEqual({
      kind: "toggle",
      checked: false,
    });
    expect(control(detail({ mergeGate: "blocked" }))).toEqual({
      kind: "toggle",
      checked: false,
    });
  });

  it("does not promise a merge the server would hold back for the thread", () => {
    const ready = detail({ mergeGate: "clear", checks: [check("success", "build")] });
    // The agent may be about to push, so the server waits for its turn to end.
    expect(control(ready, { threadHold: "turn" })).toEqual({
      kind: "server",
      checked: false,
      status: null,
    });
    expect(control(ready, { threadHold: "turn", threadAutoMerge: "squash" })).toEqual({
      kind: "server",
      checked: true,
      status: "Waiting for the agent to finish",
    });
    // Or the agent waits on the user, who may ask for more first.
    expect(control(ready, { threadHold: "question", threadAutoMerge: "squash" })).toEqual({
      kind: "server",
      checked: true,
      status: "Waiting for your answer",
    });
    expect(control(ready, { threadHold: "plan", threadAutoMerge: "squash" })).toEqual({
      kind: "server",
      checked: true,
      status: "Waiting for you to review the plan",
    });
    expect(control(ready, { unpushedCommits: 1, threadAutoMerge: "squash" })).toEqual({
      kind: "server",
      checked: true,
      status: "Waiting for local commits to be pushed",
    });
    // Pushed, but this read is still of the commit before.
    expect(
      control({ ...ready, headSha: "before" }, { pushedHead: "pushed", threadAutoMerge: "squash" }),
    ).toEqual({
      kind: "server",
      checked: true,
      status: "Waiting for GitHub to see the latest push",
    });
  });

  it("falls back to the server where GitHub cannot hold the merge itself", () => {
    const running = [check("pending", "build")];
    // Auto-merge switched off on the repository.
    const noAutoMerge = { ...detail().capabilities, actions: ["merge", "close"] as const };
    expect(control(detail({ capabilities: noAutoMerge, checks: running }))).toEqual({
      kind: "server",
      checked: false,
      status: null,
    });
    // No required checks: GitHub would merge at once, so it cannot be asked to wait.
    expect(control(detail({ mergeGate: "clear", checks: running }))).toEqual({
      kind: "server",
      checked: false,
      status: null,
    });
  });

  it("hands the server anything but a failing check nobody is fixing", () => {
    const noAutoMerge = { ...detail().capabilities, actions: ["merge", "close"] as const };
    // No checks at all is nothing to wait for, once GitHub says it would merge.
    expect(control(detail({ capabilities: noAutoMerge, mergeGate: "clear" }))).toEqual({
      kind: "server",
      checked: false,
      status: "Nothing left to wait for, so it merges right away",
    });
    const failed = detail({ capabilities: noAutoMerge, checks: [check("failure", "build")] });
    expect(control(failed)).toEqual({
      kind: "unavailable",
      reason: "A check failed. Turn on fixing below to wait for a fix.",
    });
    // With fixing on, a failure is something the server waits out.
    expect(control(failed, { autoFix: true })).toEqual({
      kind: "server",
      checked: false,
      status: null,
    });
  });

  it("keeps a thread's own request in view, saying what it waits on", () => {
    const running = detail({ mergeGate: "clear", checks: [check("pending", "build")] });
    expect(control(running, { threadAutoMerge: "squash" })).toEqual({
      kind: "server",
      checked: true,
      status: "Waiting for checks",
    });
    // Even where the viewer has since lost the right to merge, so it can be taken back.
    expect(
      control(detail({ viewer: { canWrite: false, canManage: true, canReview: false } }), {
        threadAutoMerge: "squash",
      }),
    ).toEqual({ kind: "server", checked: true, status: "Write access is needed to merge" });
  });

  it.each([
    [{ isDraft: true }, "Mark as ready first"],
    [{ mergeability: "conflicting" }, "Resolve the conflicts first"],
    [
      { viewer: { canWrite: false, canManage: true, canReview: false } },
      "Write access is needed to merge",
    ],
  ] as const)("explains why arming is unavailable: %s", (overrides, reason) => {
    expect(control(detail(overrides))).toEqual({ kind: "unavailable", reason });
  });

  it("keeps host-side auto-merge usable when write access is unknown, while blocking server auto-merge", () => {
    const unknownViewer = {
      canWrite: false,
      writeAccess: "unknown" as const,
      canManage: false,
      canReview: false,
    };
    expect(
      control(
        detail({
          provider: "azure-devops",
          viewer: unknownViewer,
          autoMergeEnabled: false,
        }),
      ),
    ).toEqual({ kind: "toggle", checked: false });
    expect(
      control(
        detail({
          provider: "github",
          viewer: unknownViewer,
          autoMergeEnabled: false,
          capabilities: {
            ...detail().capabilities,
            actions: ["merge"],
          },
        }),
      ),
    ).toEqual({ kind: "unavailable", reason: "Write access could not be confirmed" });
  });

  it("still lets an armed draft or conflicting PR cancel auto-merge and explains why it is waiting", () => {
    expect(control(detail({ autoMergeEnabled: true, isDraft: true }))).toEqual({
      kind: "toggle",
      checked: true,
      status: "Mark as ready first",
    });
    expect(control(detail({ autoMergeEnabled: true, mergeability: "conflicting" }))).toEqual({
      kind: "toggle",
      checked: true,
      status: "Resolve the conflicts first",
    });
    expect(
      control(
        detail({
          autoMergeEnabled: true,
          mergeQueue: { position: null },
          mergeGate: "blocked",
          requiresUpToDateBranch: true,
          baseComparison: "behind",
          behindBy: 4,
        }),
      ),
    ).toEqual({
      kind: "toggle",
      checked: true,
      status: "Blocked by branch rules",
    });
  });

  it.each(["merged", "closed"] as const)("offers no merge action for a %s PR", (state) => {
    expect(control(detail({ state }))).toEqual({ kind: "hidden" });
    expect(control(detail({ state }), { threadAutoMerge: "merge" })).toEqual({ kind: "hidden" });
  });

  it("stops being a switch once the host has taken the pull request into its queue", () => {
    // GitHub drops the instruction on entry to the queue, so a switch would
    // read as off while the merge is in motion, and flipping it would re-arm
    // and disarm an entry that no longer needs it.
    expect(control(detail({ autoMergeEnabled: false, mergeQueue: { position: 1 } }))).toEqual({
      kind: "queued",
    });
  });

  it("holds the toggle in its target state while a host write is in flight, even on a draft", () => {
    expect(
      control(detail({ autoMergeEnabled: false }), { pendingAction: "enable-auto-merge" }),
    ).toEqual({
      kind: "toggle",
      checked: true,
    });
    expect(
      control(detail({ autoMergeEnabled: true, isDraft: true }), {
        pendingAction: "disable-auto-merge",
      }),
    ).toEqual({
      kind: "toggle",
      checked: false,
    });
  });
});

describe("composerPullRequestRow pendingAction", () => {
  it("reflects an in-flight enable even when a newer listing says auto-merge is off", () => {
    const newerListing = Date.parse("2026-10-26T10:05:00.000Z");
    const row = composerPullRequestRow({
      pullRequest: {
        ...THREAD_PULL_REQUEST,
        autoMergeEnabled: false,
        observedAt: newerListing,
      },
      projectTitle: null,
      detail: {
        ...detail({
          checksState: "success",
          autoMergeEnabled: false,
          mergeQueue: {
            position: null,
            removal: {
              id: "RFMQE_1",
              removedAt: "2026-10-26T10:00:00.000Z",
              failedChecks: [check("failure", "Browser Test")],
            },
          },
        }),
        observedAt: "2026-10-26T10:00:00.000Z",
      },
      threadAutoMerge: false,
      pendingAction: "enable-auto-merge",
      waitingFor: null,
      detailCurrent: true,
    });
    expect(row.autoMergeEnabled).toBe(true);
    expect(row.chip).toEqual({ label: "CI", tone: "success", interactive: true });
  });
});

describe("GitLab and Bitbucket composerAutoMergeControl", () => {
  it("gates GitLab server-side auto-merge fallback on gitLabPullRequestAutomation", () => {
    const clearGitLabDetail = detail({
      provider: "gitlab",
      headSha: "abc123",
      mergeGate: "clear",
      autoMergeEnabled: false,
      capabilities: {
        ...detail().capabilities,
        actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
      },
    });
    expect(
      composerAutoMergeControl({
        detail: clearGitLabDetail,
        threadAutoMerge: null,
        autoFix: false,
        threadHold: null,
        unpushedCommits: 0,
        pushedHead: null,
        now: Date.parse("2026-10-26T10:10:00.000Z"),
      }),
    ).toEqual({
      kind: "unavailable",
      reason: "This merge request can merge right now. Use Merge instead.",
    });
    expect(
      composerAutoMergeControl({
        detail: clearGitLabDetail,
        threadAutoMerge: null,
        autoFix: false,
        threadHold: null,
        unpushedCommits: 0,
        pushedHead: null,
        gitLabPullRequestAutomation: true,
        now: Date.parse("2026-10-26T10:10:00.000Z"),
      }),
    ).toEqual({
      kind: "server",
      checked: false,
      status: "Nothing left to wait for, so it merges right away",
    });
  });

  it("keeps unattended auto-merge hidden on Bitbucket Cloud", () => {
    const bitbucketDetail = detail({
      provider: "bitbucket",
      headSha: "9e0b7a1f3c4d",
      autoMergeEnabled: null,
      capabilities: {
        ...detail().capabilities,
        actions: ["merge", "close"],
      },
    });
    expect(
      composerAutoMergeControl({
        detail: bitbucketDetail,
        threadAutoMerge: null,
        autoFix: true,
        threadHold: null,
        unpushedCommits: 0,
        pushedHead: null,
        gitLabPullRequestAutomation: true,
        now: Date.parse("2026-10-26T10:10:00.000Z"),
      }),
    ).toEqual({ kind: "hidden" });
    expect(
      composerAutoMergeControl({
        detail: {
          ...bitbucketDetail,
          viewer: { canWrite: false, writeAccess: "denied", canReview: true, canManage: false },
        },
        threadAutoMerge: null,
        autoFix: true,
        threadHold: null,
        unpushedCommits: 0,
        pushedHead: null,
        gitLabPullRequestAutomation: true,
        now: Date.parse("2026-10-26T10:10:00.000Z"),
      }),
    ).toEqual({ kind: "hidden" });
  });
});
