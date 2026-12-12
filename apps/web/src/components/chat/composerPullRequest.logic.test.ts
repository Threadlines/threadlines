import {
  ProviderDriverKind,
  TurnId,
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestMergeMethod,
} from "@threadlines/contracts";
import type { PullRequestAutomationHold } from "@threadlines/shared/pullRequestAutoMerge";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadPullRequest } from "../pull-requests/pullRequests.logic";
import {
  composerAutoFixOffered,
  composerAutoMergeControl,
  composerAutoMergePendingLabel,
  composerCanUpdateBranch,
  composerNeedsBranchUpdate,
  composerPullRequestCheckBuckets,
  composerPullRequestChecksFootnote,
  composerPullRequestChecksNotice,
  composerPullRequestChip,
  composerPullRequestRow,
  composerPullRequestThreadHold,
  pullRequestChecksUrl,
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
  it("renders whole from the thread's own pull request before the detail arrives", () => {
    const row = composerPullRequestRow({
      pullRequest: {
        ...THREAD_PULL_REQUEST,
        headBranch: "fix/migration-050-backfill-speed",
        diffStat: { additions: 26, deletions: 25 },
      },
      projectTitle: "threadlines",
      detail: undefined,
      threadAutoMerge: false,
      waitingFor: null,
      detailCurrent: true,
    });

    expect(row.number).toBe(234);
    expect(row.state).toBe("open");
    expect(row.title).toBe(THREAD_PULL_REQUEST.title);
    // The listing and the project already know these, so the row does not
    // fill in a beat after it appears.
    expect(row.headBranch).toBe("fix/migration-050-backfill-speed");
    expect(row.projectTitle).toBe("threadlines");
    expect(row.diffStat).toEqual({ additions: 26, deletions: 25 });
    // Only the detail knows how the checks are going.
    expect(row.chip).toEqual({ label: "CI", tone: "unknown", interactive: true });
  });

  it("leaves blank what no source has said rather than guessing", () => {
    const row = composerPullRequestRow({
      pullRequest: THREAD_PULL_REQUEST,
      projectTitle: null,
      detail: undefined,
      threadAutoMerge: false,
      waitingFor: null,
      detailCurrent: true,
    });
    expect(row.headBranch).toBeNull();
    expect(row.projectTitle).toBeNull();
    expect(row.diffStat).toBeNull();
  });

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

  it("takes its state from whichever read was newer, the detail or the shared record", () => {
    const row = (input: { readonly detailAt: string; readonly recordedAt: number }) =>
      composerPullRequestRow({
        // The thread's resolution, already weighed against the computer's
        // shared record: some other read saw it close.
        pullRequest: { ...THREAD_PULL_REQUEST, state: "closed", observedAt: input.recordedAt },
        projectTitle: null,
        detail: { ...detail({ state: "open" }), observedAt: input.detailAt },
        threadAutoMerge: false,
        waitingFor: null,
        // Even a detail read since the row opened loses to a newer read elsewhere.
        detailCurrent: true,
      });
    const close = Date.parse("2026-10-26T10:00:00.000Z");
    expect(row({ detailAt: "2026-10-26T09:59:00.000Z", recordedAt: close }).state).toBe("closed");
    // Reopened since.
    expect(row({ detailAt: "2026-10-26T10:01:00.000Z", recordedAt: close }).state).toBe("open");
  });

  it("takes the branch, project, size and state from the detail once it lands", () => {
    const row = composerPullRequestRow({
      pullRequest: THREAD_PULL_REQUEST,
      projectTitle: null,
      // The listing behind the thread's resolution polls slowly, so a merge
      // shows up on the detail first and the row has to follow it.
      detail: detail({ state: "merged", checks: [check("success", "build")] }),
      threadAutoMerge: false,
      waitingFor: null,
      detailCurrent: true,
    });

    expect(row.state).toBe("merged");
    expect(row.headBranch).toBe("fix/migration-050-backfill-speed");
    expect(row.projectTitle).toBe("threadlines");
    expect(row.diffStat).toEqual({ additions: 26, deletions: 25 });
    expect(row.chip).toEqual({ label: "Merged", tone: "merged", interactive: false });
  });
});

describe("composerPullRequestChip", () => {
  it("reads the check rollup while the pull request is open", () => {
    expect(
      composerPullRequestChip({
        state: "open",
        detail: detail({ checksState: "failure" }),
        armed: false,
        waitingFor: null,
      }),
    ).toEqual({ label: "CI", tone: "failure", interactive: true });
  });

  it("leads with the merge queue, which moves without anyone asking", () => {
    expect(
      composerPullRequestChip({
        state: "open",
        detail: detail({ checksState: "success", mergeQueue: { position: 2 } }),
        armed: true,
        waitingFor: null,
      }),
    ).toEqual({ label: "Queued", tone: "queued", interactive: true });
  });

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

  it("says so when the host reported no checks at all", () => {
    expect(
      composerPullRequestChip({ state: "open", detail: detail(), armed: false, waitingFor: null }),
    ).toEqual({
      label: "No checks",
      tone: "none",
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

  it("states the outcome for a settled pull request and stops being a control", () => {
    expect(
      composerPullRequestChip({
        state: "closed",
        detail: detail({ state: "closed" }),
        armed: false,
        waitingFor: null,
      }),
    ).toEqual({ label: "Closed", tone: "closed", interactive: false });
  });
});

describe("composerPullRequestChecksNotice", () => {
  const notice = (input: Partial<Parameters<typeof composerPullRequestChecksNotice>[0]>) =>
    composerPullRequestChecksNotice({
      detail: detail(),
      failed: false,
      waitingFor: null,
      hostName: "GitHub",
      ...input,
    });

  it("never claims there are no checks before it has read any", () => {
    expect(notice({ detail: undefined })).toBe("Loading checks…");
    expect(notice({ detail: undefined, failed: true })).toBe(
      "Couldn't load checks. Trying again shortly.",
    );
  });

  it("says what the host has yet to catch up with, and steps aside once it has", () => {
    expect(notice({ waitingFor: "push" })).toBe("Waiting for GitHub to see the latest push");
    expect(notice({ waitingFor: "checks" })).toBe("Waiting for checks to start");
    expect(notice({})).toBeNull();
    // A later read failing leaves the counts it had on screen.
    expect(notice({ failed: true })).toBeNull();
  });
});

describe("composerPullRequestChecksFootnote", () => {
  it("says when what is shown is the last known state, and says nothing once it is current", () => {
    expect(composerPullRequestChecksFootnote({ lastKnown: "refreshing", countsShown: true })).toBe(
      "Refreshing…",
    );
    expect(
      composerPullRequestChecksFootnote({ lastKnown: "refresh-failed", countsShown: true }),
    ).toBe("Couldn't refresh. Showing the last result.");
    // With a notice in place of the counts there is no result on screen to point at.
    expect(
      composerPullRequestChecksFootnote({ lastKnown: "refresh-failed", countsShown: false }),
    ).toBe("Couldn't refresh. Trying again shortly.");
    expect(composerPullRequestChecksFootnote({ lastKnown: null, countsShown: true })).toBeNull();
  });
});

describe("composerPullRequestCheckBuckets", () => {
  it("counts each status once, worst first, and drops the empty buckets", () => {
    expect(
      composerPullRequestCheckBuckets([
        check("success", "lint"),
        check("failure", "test"),
        check("pending", "build"),
        check("success", "typecheck"),
        check("pending", "e2e"),
      ]),
    ).toEqual([
      { id: "pending", label: "In progress", count: 2 },
      { id: "failure", label: "Failed", count: 1 },
      { id: "success", label: "Passed", count: 2 },
    ]);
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

describe("composerPullRequestRow pendingAction and composerAutoMergePendingLabel", () => {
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

  it("names queuing for a clear merge-queue PR, enabling otherwise, and cancelling when turning off", () => {
    expect(
      composerAutoMergePendingLabel({
        detail: detail({ mergeQueue: { position: null }, mergeGate: "clear" }),
        pendingAction: "enable-auto-merge",
      }),
    ).toBe("Queuing…");
    expect(
      composerAutoMergePendingLabel({
        detail: detail({ mergeQueue: { position: null }, mergeGate: "blocked" }),
        pendingAction: "enable-auto-merge",
      }),
    ).toBe("Enabling…");
    expect(
      composerAutoMergePendingLabel({
        detail: detail({ mergeGate: "blocked" }),
        pendingAction: "enable-auto-merge",
      }),
    ).toBe("Enabling…");
    expect(
      composerAutoMergePendingLabel({
        detail: detail({ autoMergeEnabled: true }),
        pendingAction: "disable-auto-merge",
      }),
    ).toBe("Cancelling…");
    expect(
      composerAutoMergePendingLabel({
        detail: detail({ mergeQueue: { position: 1 } }),
        pendingAction: "disable-auto-merge",
      }),
    ).toBeNull();
    expect(composerAutoMergePendingLabel({ detail: detail(), pendingAction: null })).toBeNull();
  });
});

describe("composerPullRequestThreadHold", () => {
  function holdOf(thread: {
    readonly turn: "running" | "completed";
    readonly question?: boolean;
    readonly plan?: boolean;
    readonly childApproval?: boolean;
    /** The session still names a turn, as one that failed can. */
    readonly sessionTurn?: boolean;
  }) {
    return composerPullRequestThreadHold({
      session: thread.sessionTurn
        ? {
            provider: ProviderDriverKind.make("claudeAgent"),
            status: "error",
            orchestrationStatus: "error",
            activeTurnId: TurnId.make("turn-1"),
            createdAt: "2026-09-01T01:00:00.000Z",
            updatedAt: "2026-09-01T01:05:00.000Z",
          }
        : null,
      latestTurn: {
        turnId: TurnId.make("turn-1"),
        state: thread.turn,
        requestedAt: "2026-09-01T01:00:00.000Z",
        startedAt: "2026-09-01T01:00:00.000Z",
        completedAt: thread.turn === "running" ? null : "2026-09-01T01:05:00.000Z",
        assistantMessageId: null,
      },
      hasPendingApprovals: false,
      pendingChildApproval: thread.childApproval ?? false,
      hasPendingUserInput: thread.question ?? false,
      hasActionableProposedPlan: thread.plan ?? false,
    });
  }

  it("holds for what the user has to answer, mid-turn or after it, and for a plan once the turn is over", () => {
    expect(holdOf({ turn: "completed" })).toBeNull();
    expect(holdOf({ turn: "completed", question: true })).toBe("question");
    expect(holdOf({ turn: "running", question: true })).toBe("question");
    expect(holdOf({ turn: "completed", plan: true })).toBe("plan");
    expect(holdOf({ turn: "running", plan: true })).toBe("turn");
    // The server counts these the same way, though the open thread keeps them apart.
    expect(holdOf({ turn: "completed", childApproval: true })).toBe("approval");
    expect(holdOf({ turn: "completed", sessionTurn: true })).toBe("turn");
  });
});

describe("composerAutoFixOffered", () => {
  it("is offered on GitHub always, on GitLab only when server advertises gitLabPullRequestAutomation, and never before detail loads", () => {
    expect(composerAutoFixOffered(detail())).toBe(true);
    expect(composerAutoFixOffered(detail({ provider: "gitlab" }))).toBe(false);
    expect(
      composerAutoFixOffered(detail({ provider: "gitlab" }), {
        gitLabPullRequestAutomation: true,
      }),
    ).toBe(true);
    expect(
      composerAutoFixOffered(detail({ provider: "bitbucket" }), {
        gitLabPullRequestAutomation: true,
      }),
    ).toBe(false);
    expect(
      composerAutoFixOffered(detail({ provider: "bitbucket" }), {
        bitbucketPullRequestAutomation: true,
      }),
    ).toBe(true);
    expect(composerAutoFixOffered(undefined)).toBe(false);
  });
});

describe("GitLab composerAutoMergeControl and pullRequestChecksUrl", () => {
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

  it("links GitLab merge requests to /pipelines, Bitbucket PRs to the PR URL, and GitHub PRs to /checks", () => {
    expect(pullRequestChecksUrl("https://github.com/acme/app/pull/42", "github")).toBe(
      "https://github.com/acme/app/pull/42/checks",
    );
    expect(
      pullRequestChecksUrl("https://gitlab.com/acme/sub/app/-/merge_requests/42", "gitlab"),
    ).toBe("https://gitlab.com/acme/sub/app/-/merge_requests/42/pipelines");
    expect(pullRequestChecksUrl("https://gitlab.com/acme/sub/app/-/merge_requests/42")).toBe(
      "https://gitlab.com/acme/sub/app/-/merge_requests/42/pipelines",
    );
    expect(
      pullRequestChecksUrl("https://bitbucket.org/acme/app/pull-requests/42/", "bitbucket"),
    ).toBe("https://bitbucket.org/acme/app/pull-requests/42");
    expect(pullRequestChecksUrl("https://bitbucket.org/acme/app/pull-requests/42")).toBe(
      "https://bitbucket.org/acme/app/pull-requests/42",
    );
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

  it("buckets expected checks separately from running checks and offers inline Update branch when allowed", () => {
    expect(
      composerPullRequestCheckBuckets([
        check("success", "Vercel"),
        {
          name: "Browser Test",
          status: "pending",
          description: "Waiting for status to be reported",
          url: null,
          required: true,
          expected: true,
        },
        check("pending", "Lint"),
      ]),
    ).toEqual([
      { id: "pending", label: "In progress", count: 1 },
      { id: "expected", label: "Expected", count: 1 },
      { id: "success", label: "Passed", count: 1 },
    ]);

    const strictBehind = detail({
      mergeGate: "blocked",
      requiresUpToDateBranch: true,
      baseComparison: "behind",
      behindBy: 4,
      viewer: { canWrite: false, canUpdateBranch: true, canReview: false, canManage: true },
      capabilities: {
        ...detail().capabilities,
        actions: ["update-branch"],
      },
    });
    expect(composerNeedsBranchUpdate(strictBehind)).toBe(true);
    expect(composerNeedsBranchUpdate({ ...strictBehind, mergeQueue: { position: null } })).toBe(
      false,
    );
    expect(composerCanUpdateBranch(strictBehind)).toBe(true);
    expect(composerCanUpdateBranch({ ...strictBehind, mergeQueue: { position: 1 } })).toBe(false);
    expect(
      composerCanUpdateBranch({
        ...strictBehind,
        viewer: { canWrite: false, canUpdateBranch: false, canReview: false, canManage: true },
      }),
    ).toBe(false);
  });

  it("wires Azure DevOps checks URL, capability-gated auto-fix, and native auto-complete without server-side auto-merge", () => {
    const azureUrl = "https://dev.azure.com/acme/Platform/_git/tools/pullrequest/42";
    expect(pullRequestChecksUrl(azureUrl, "azure-devops")).toBe(azureUrl);
    expect(pullRequestChecksUrl(`${azureUrl}/`)).toBe(azureUrl);
    expect(
      pullRequestChecksUrl("https://acme.visualstudio.com/Platform/_git/tools/pullrequest/42"),
    ).toBe("https://acme.visualstudio.com/Platform/_git/tools/pullrequest/42");

    const azureDetail = detail({
      provider: "azure-devops",
      url: azureUrl,
      repository: "acme/Platform/tools",
      host: "dev.azure.com",
      autoMergeEnabled: false,
      viewer: { canWrite: false, writeAccess: "unknown", canReview: false, canManage: true },
      capabilities: {
        ...detail().capabilities,
        actions: [
          "merge",
          "close",
          "reopen",
          "ready",
          "draft",
          "enable-auto-merge",
          "disable-auto-merge",
        ],
        mergeMethods: ["merge", "squash"],
      },
    });
    expect(composerAutoFixOffered(azureDetail)).toBe(false);
    expect(composerAutoFixOffered(azureDetail, { azureDevOpsPullRequestAutomation: true })).toBe(
      true,
    );
    expect(
      composerAutoMergeControl({
        detail: azureDetail,
        threadAutoMerge: null,
        autoFix: true,
        threadHold: null,
        unpushedCommits: 0,
        pushedHead: null,
        gitLabPullRequestAutomation: true,
        now: Date.parse("2026-10-26T10:10:00.000Z"),
      }),
    ).toEqual({ kind: "toggle", checked: false });
  });

  it("wires Gitea/Forgejo checks URL, capability-gated auto-fix, and hidden unattended auto-merge", () => {
    const codebergUrl = "https://codeberg.org/alice/widget/pulls/14";
    const customPortUrl = "https://git.corp.internal:8443/team/app/pulls/9";
    expect(pullRequestChecksUrl(codebergUrl, "gitea")).toBe(codebergUrl);
    expect(pullRequestChecksUrl(`${codebergUrl}/`)).toBe(codebergUrl);
    expect(pullRequestChecksUrl(`${customPortUrl}/`, "gitea")).toBe(customPortUrl);
    expect(pullRequestChecksUrl(`${customPortUrl}/`)).toBe(customPortUrl);

    const giteaDetail = detail({
      provider: "gitea",
      url: customPortUrl,
      repository: "team/app",
      host: "git.corp.internal:8443",
      autoMergeEnabled: null,
      capabilities: {
        ...detail().capabilities,
        actions: ["merge", "close", "reopen", "update-branch"],
        mergeMethods: ["merge", "squash", "rebase"],
      },
    });
    expect(composerAutoFixOffered(giteaDetail)).toBe(false);
    expect(composerAutoFixOffered(giteaDetail, { giteaPullRequestAutomation: true })).toBe(true);
    expect(
      composerAutoMergeControl({
        detail: giteaDetail,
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
