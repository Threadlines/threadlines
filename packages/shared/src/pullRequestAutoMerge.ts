/**
 * Whether a thread's "Merge when checks pass" should merge its pull request
 * now, keep waiting, or give up, for a host that cannot hold that instruction
 * itself and leaves the server to carry it out.
 *
 * Pure so the watcher's behaviour is testable without a host, and shared so the
 * composer says what the merge is waiting on in the same words the server
 * decides by.
 *
 * @module pullRequestAutoMerge
 */
import type { PullRequestDetail } from "@threadlines/contracts";

import { pullRequestChecksWait } from "./pullRequestPolling.ts";
import {
  resolveChangeRequestPresentationForKind,
  resolvePullRequestWriteAccess,
} from "./sourceControl.ts";

/**
 * How long after the pull request last changed the server holds off. A push
 * leaves a moment where the host has the commit but has not yet listed every
 * check it will run, and a rollup read then looks finished when it is not.
 */
export const PULL_REQUEST_AUTO_MERGE_SETTLE_MS = 60_000;

/**
 * How every timeline line about the server's own merge work begins: merging,
 * handing over to a merge queue, putting a pull request back in one, or giving
 * up. A client that sees one reads its pull requests again, since some of that
 * work moves no switch it could have watched instead.
 */
export const PULL_REQUEST_AUTO_MERGE_ACTIVITY_KIND_PREFIX = "pull-request.auto-merge.";

/** The queue tests against the latest base even when a direct merge would need an update. */
export function pullRequestRequiresBranchUpdate(
  detail: Partial<
    Pick<
      PullRequestDetail,
      "mergeQueue" | "mergeGate" | "requiresUpToDateBranch" | "baseComparison"
    >
  >,
): boolean {
  return (
    detail.mergeQueue === undefined &&
    (detail.mergeGate === "behind" ||
      (detail.requiresUpToDateBranch === true && detail.baseComparison === "behind"))
  );
}

export type PullRequestAutoMergeStep =
  | { readonly kind: "merge" }
  /** Nothing is wrong yet; `reason` is what it is waiting on. */
  | { readonly kind: "wait"; readonly reason: string }
  /** Waiting would never end on its own; `reason` says why it stopped. */
  | { readonly kind: "stop"; readonly reason: string };

export interface PullRequestAutoMergeInput {
  readonly detail: Pick<
    PullRequestDetail,
    | "state"
    | "isDraft"
    | "mergeability"
    | "mergeGate"
    | "mergeQueue"
    | "checks"
    | "checksState"
    | "headSha"
    | "updatedAt"
    | "viewer"
    | "capabilities"
  > &
    Partial<
      Pick<
        PullRequestDetail,
        | "provider"
        | "reviewDecision"
        | "baseComparison"
        | "requiresUpToDateBranch"
        | "requiresConversationResolution"
        | "unresolvedThreadCount"
      >
    >;
  /**
   * The thread also fixes failing checks on its own, so a failure is something
   * to wait out rather than a reason to stop.
   */
  readonly autoFix: boolean;
  /** Commits on the thread's branch that have not reached the host yet. */
  readonly unpushedCommits: number;
  /**
   * The commit the thread's checkout has its branch at on the host (what it
   * last pushed or fetched), or null where there is nothing to hold the read
   * to: no upstream, a pull request on another branch, or a checkout whose
   * view the caller has stopped trusting.
   */
  readonly pushedHead: string | null;
  readonly now: number;
}

/**
 * What about a thread holds the server's pull request work back, its merge and
 * any turn of its own: the agent waiting on the user, who may ask for more
 * first, or the agent mid-turn, which may be about to push. Background work
 * the agent left running is not one: it can be a wait for that very merge.
 */
export type PullRequestAutomationHold = "approval" | "question" | "turn" | "plan";

export interface PullRequestAutomationHoldInput {
  /** The latest turn is running, or the session is starting one or in one. */
  readonly turnInProgress: boolean;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  /** A proposed plan neither implemented nor dismissed. */
  readonly hasActionableProposedPlan: boolean;
}

/**
 * The thread's hold, or null where nothing holds. What the user has to act on
 * now first, then the turn, then a plan left from a turn that has ended.
 */
export function resolvePullRequestAutomationHold(
  input: PullRequestAutomationHoldInput,
): PullRequestAutomationHold | null {
  if (input.hasPendingApprovals) {
    return "approval";
  }
  if (input.hasPendingUserInput) {
    return "question";
  }
  if (input.turnInProgress) {
    return "turn";
  }
  return input.hasActionableProposedPlan ? "plan" : null;
}

/**
 * The next step for an open pull request. Worst first: what can never merge,
 * then what someone has to act on, then what only needs time.
 */
export function resolvePullRequestAutoMergeStep(
  input: PullRequestAutoMergeInput,
): PullRequestAutoMergeStep {
  const { detail } = input;
  const hostName =
    detail.provider === undefined
      ? "GitHub"
      : resolveChangeRequestPresentationForKind(detail.provider).providerName;
  if (detail.state !== "open") {
    return { kind: "stop", reason: `The pull request is ${detail.state}` };
  }
  if (detail.provider === "bitbucket") {
    return { kind: "stop", reason: "Bitbucket Cloud does not support automatic merge" };
  }
  if (detail.provider === "azure-devops") {
    return {
      kind: "stop",
      reason: "Azure DevOps uses native auto-complete instead of server-side auto-merge",
    };
  }
  if (detail.provider === "gitea") {
    return {
      kind: "stop",
      reason: "Gitea and Forgejo do not support automatic merge",
    };
  }
  const writeAccess = resolvePullRequestWriteAccess(detail.viewer);
  if (writeAccess === "unknown") {
    return { kind: "stop", reason: "Write access could not be confirmed" };
  }
  if (writeAccess !== "allowed" || !detail.capabilities.actions.includes("merge")) {
    return { kind: "stop", reason: "Write access is needed to merge" };
  }
  // Before the checks are weighed at all: a read of another commit than the
  // checkout's shows that other commit's checks, green or red.
  if (pullRequestChecksWait(detail, input.pushedHead, input.now) === "push") {
    return { kind: "wait", reason: `Waiting for ${hostName} to see the latest push` };
  }
  const failing =
    detail.checksState === "failure" || detail.checks.some((check) => check.status === "failure");
  if (failing && !input.autoFix) {
    return { kind: "stop", reason: "A check failed" };
  }
  if (detail.isDraft) {
    return { kind: "wait", reason: "Waiting for it to be marked ready" };
  }
  if (detail.mergeability === "conflicting") {
    return { kind: "wait", reason: "Waiting for the conflicts to be resolved" };
  }
  if (input.unpushedCommits > 0) {
    return { kind: "wait", reason: "Waiting for local commits to be pushed" };
  }
  if (failing) {
    return { kind: "wait", reason: "Waiting for the failing checks to be fixed" };
  }
  const updatedAt = Date.parse(detail.updatedAt);
  const settling =
    Number.isFinite(updatedAt) && input.now - updatedAt < PULL_REQUEST_AUTO_MERGE_SETTLE_MS;
  const hasRunningChecks = detail.checks.some(
    (check) => check.status === "pending" && check.expected !== true,
  );
  const hasExpectedChecks = detail.checks.some((check) => check.expected === true);
  if (settling || hasRunningChecks || (detail.checksState === "pending" && !hasExpectedChecks)) {
    return { kind: "wait", reason: "Waiting for checks" };
  }
  if (detail.mergeQueue?.position != null) {
    return { kind: "wait", reason: "Waiting in the merge queue" };
  }
  if (pullRequestRequiresBranchUpdate(detail)) {
    return { kind: "wait", reason: "Waiting for the branch to be updated" };
  }
  if (hasExpectedChecks) {
    return { kind: "wait", reason: "Waiting for required checks" };
  }
  if (detail.mergeGate === "blocked" || detail.mergeGate === "behind") {
    if (detail.requiresConversationResolution === true && (detail.unresolvedThreadCount ?? 0) > 0) {
      return { kind: "wait", reason: "Waiting for review conversations to be resolved" };
    }
    if (detail.reviewDecision === "changes-requested") {
      return { kind: "wait", reason: "Waiting for requested changes to be resolved" };
    }
    if (detail.reviewDecision === "review-required") {
      return { kind: "wait", reason: "Waiting for required reviews" };
    }
    if (detail.mergeGate === "blocked") return { kind: "wait", reason: "Blocked by branch rules" };
  }
  // The host has not decided yet whether its rules would take the merge.
  if (detail.mergeGate === undefined || detail.mergeability === "unknown") {
    return { kind: "wait", reason: `Waiting for ${hostName} to allow the merge` };
  }
  // GitLab server-side auto-merge requires a head commit SHA so the REST merge
  // request can enforce `sha` and refuse to merge an unchecked newer commit.
  if (detail.provider === "gitlab" && !detail.headSha) {
    return { kind: "wait", reason: "Waiting for GitLab to report the latest commit" };
  }
  return { kind: "merge" };
}
