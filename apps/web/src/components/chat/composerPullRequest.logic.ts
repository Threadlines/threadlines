/**
 * What the composer's pull request row says, derived from the two reads that
 * feed it: the thread's own pull request (which the sidebar badge and the tab
 * already resolve) and, once it arrives, the detail the Pull request tab reads.
 *
 * The row renders whole from the first: the listing behind it already knows
 * the branch and the size, and the project is the thread's own. The detail
 * only sharpens what is there and adds the check rollup.
 *
 * @module composerPullRequest.logic
 */
import type {
  PullRequestCheck,
  PullRequestDetail,
  PullRequestMergeMethod,
  PullRequestState,
  SourceControlProviderKind,
} from "@threadlines/contracts";
import {
  resolvePullRequestAutoMergeStep,
  resolvePullRequestAutomationHold,
  type PullRequestAutoMergeStep,
  type PullRequestAutomationHold,
} from "@threadlines/shared/pullRequestAutoMerge";
import {
  pullRequestArmedToMerge,
  type PullRequestChecksWait,
} from "@threadlines/shared/pullRequestPolling";
import {
  canAttemptPullRequestWrite,
  canonicalHostFromUrl,
  hasConfirmedPullRequestWriteAccess,
  parseAzureDevOpsPullRequestUrl,
  parseBitbucketPullRequestUrl,
  parseGiteaPullRequestUrl,
  parseGitLabMergeRequestUrl,
} from "@threadlines/shared/sourceControl";

import { getThreadInFlightStatus } from "../../lib/threadSort";
import type { SidebarThreadSummary } from "../../types";
import {
  pullRequestDetailOutranksListing,
  summarizePullRequestChecks,
  resolveMergeWhenReadyBlock,
  resolvePullRequestAutoMergeBlock,
  resolvePullRequestMergeBlock,
  type ThreadPullRequest,
} from "../pull-requests/pullRequests.logic";

/**
 * How the check chip reads. `pending`, `success` and `failure` are the host's
 * own rollup, and `failure` is also the merge queue's own run failing;
 * `queued` is a merge queue, which moves on its own and outranks whatever the
 * checks say; `none` is a pull request with no checks at all, and `unknown` is
 * the moment before the detail arrives, or before the host has caught up with
 * a push. `merged` and `closed` state a fact about the pull request rather
 * than its checks.
 */
export type ComposerPullRequestChipTone =
  | "unknown"
  | "pending"
  | "success"
  | "failure"
  | "none"
  | "queued"
  | "merged"
  | "closed";

export interface ComposerPullRequestChip {
  readonly label: string;
  readonly tone: ComposerPullRequestChipTone;
  /**
   * Whether the chip opens the checks popover. A settled pull request has
   * nothing left to arm or wait for, so its chip is a word, not a button.
   */
  readonly interactive: boolean;
}

/** One status bucket of a check run, as the popover lists it. */
export interface ComposerPullRequestCheckBucket {
  readonly id: "pending" | "expected" | "failure" | "success" | "skipped";
  readonly label: string;
  readonly count: number;
}

/** Everything the row draws, in the order it draws it. */
export interface ComposerPullRequestRowModel {
  readonly number: number;
  readonly state: PullRequestState;
  readonly isDraft: boolean;
  /** It lands on its own: armed on the host or by this thread, or already queued. */
  readonly autoMergeEnabled: boolean;
  readonly title: string;
  readonly url: string;
  readonly projectTitle: string | null;
  readonly headBranch: string | null;
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
  readonly chip: ComposerPullRequestChip;
  /** When the read its state came from began (milliseconds); null where that read did not say. */
  readonly observedAt: number | null;
}

/**
 * What the checks popover says in place of the counts while it has none it can
 * stand behind: the first read on its way or failed, or a read the host has yet
 * to bring up to the latest push. Null when the counts can be shown.
 */
export function composerPullRequestChecksNotice(input: {
  readonly detail: PullRequestDetail | undefined;
  readonly failed: boolean;
  readonly waitingFor: PullRequestChecksWait | null;
  /** The host by name, as "Waiting for GitHub" reads it. */
  readonly hostName: string;
}): string | null {
  if (input.detail === undefined) {
    return input.failed ? "Couldn't load checks. Trying again shortly." : "Loading checks…";
  }
  switch (input.waitingFor) {
    case "push":
      return `Waiting for ${input.hostName} to see the latest push`;
    case "checks":
      return "Waiting for checks to start";
    case null:
      return null;
  }
}

/**
 * The line under the checks while what the popover shows is the last known
 * state rather than a current one. Null while it is current.
 */
export function composerPullRequestChecksFootnote(input: {
  readonly lastKnown: "refreshing" | "refresh-failed" | null;
  /** The counts are on screen, rather than a notice in their place. */
  readonly countsShown: boolean;
}): string | null {
  switch (input.lastKnown) {
    case "refreshing":
      return "Refreshing…";
    case "refresh-failed":
      return input.countsShown
        ? "Couldn't refresh. Showing the last result."
        : "Couldn't refresh. Trying again shortly.";
    case null:
      return null;
  }
}

/**
 * The buckets worth a row of their own, worst first: what is still running,
 * what failed, what passed, and what the host skipped. A bucket nobody is in
 * is left out rather than printed as a zero.
 */
export function composerPullRequestCheckBuckets(
  checks: readonly PullRequestCheck[],
): readonly ComposerPullRequestCheckBucket[] {
  const summary = summarizePullRequestChecks(checks);
  const running = summary.pending - summary.expected;
  return (
    [
      { id: "pending", label: "In progress", count: running },
      { id: "expected", label: "Expected", count: summary.expected },
      { id: "failure", label: "Failed", count: summary.failing },
      { id: "success", label: "Passed", count: summary.passing },
      { id: "skipped", label: "Skipped", count: summary.skipped },
    ] as const
  ).filter((bucket) => bucket.count > 0);
}

/**
 * The chip's word and colour. A settled pull request says so and stops there;
 * a queued one leads with the queue, since that is the part that moves without
 * anyone here asking. One the queue gave back after its own run failed says
 * so until something is set to queue it again: its own checks can all be
 * green while it goes nowhere. Otherwise it is the check rollup, which reads
 * as "CI" whichever way it is going -- the dot carries that -- and as "No
 * checks" only where the host reported none at all. While the host has yet to
 * catch up with a push, the checks it reports are an older commit's or not
 * queued yet, so the chip says nothing about them.
 */
export function composerPullRequestChip(input: {
  readonly state: PullRequestState;
  readonly detail: PullRequestDetail | undefined;
  /** It lands on its own: armed on the host or by this thread, or already queued. */
  readonly armed: boolean;
  /** What the detail's checks are still waiting on the host for; null when they can be believed. */
  readonly waitingFor: PullRequestChecksWait | null;
}): ComposerPullRequestChip {
  if (input.state === "merged") {
    return { label: "Merged", tone: "merged", interactive: false };
  }
  if (input.state === "closed") {
    return { label: "Closed", tone: "closed", interactive: false };
  }
  const detail = input.detail;
  if (detail === undefined) {
    return { label: "CI", tone: "unknown", interactive: true };
  }
  if (isInMergeQueue(detail)) {
    return { label: "Queued", tone: "queued", interactive: true };
  }
  if (detail.mergeQueue?.removal !== undefined && !input.armed) {
    return { label: "Queue failed", tone: "failure", interactive: true };
  }
  if (input.waitingFor !== null) {
    return { label: "CI", tone: "unknown", interactive: true };
  }
  if (detail.checksState === undefined && detail.checks.length === 0) {
    return { label: "No checks", tone: "none", interactive: true };
  }
  return {
    label: "CI",
    tone: detail.checksState ?? summarizePullRequestChecks(detail.checks).state,
    interactive: true,
  };
}

/**
 * The row for one thread's pull request. Everything the thread's own
 * resolution and its project know is drawn at once; the detail, which is a
 * slower read, replaces those figures with fresher ones when it lands rather
 * than being what the row waits for.
 */
export function composerPullRequestRow(input: {
  readonly pullRequest: ThreadPullRequest;
  /** The thread's project, which is the pull request's too. */
  readonly projectTitle: string | null;
  readonly detail: PullRequestDetail | undefined;
  /** This thread asked the server to merge it once its checks pass. */
  readonly threadAutoMerge: boolean;
  /** A host-side auto-merge write still in flight from this row. */
  readonly pendingAction?: ComposerPendingAutoMergeAction | null;
  /** What the detail's checks are still waiting on the host for; null when they can be believed. */
  readonly waitingFor: PullRequestChecksWait | null;
  /** The detail is a current read, not one remembered from earlier or left by a failed re-read. */
  readonly detailCurrent: boolean;
}): ComposerPullRequestRowModel {
  const { pullRequest, detail } = input;
  // Whichever was read last says what state it is in: the detail, or the
  // thread's resolution, which already carries the computer's shared record
  // of every other read of this pull request.
  const stateSource = pullRequestDetailOutranksListing({
    listed: pullRequest,
    detail,
    detailCurrent: input.detailCurrent,
  })
    ? detail
    : undefined;
  const state = stateSource?.state ?? pullRequest.state;
  const hostAutoMergeEnabled =
    input.pendingAction != null && (detail === undefined || !isInMergeQueue(detail))
      ? input.pendingAction === "enable-auto-merge"
      : stateSource
        ? pullRequestArmedToMerge(stateSource)
        : pullRequest.autoMergeEnabled;
  const autoMergeEnabled = input.threadAutoMerge || hostAutoMergeEnabled;
  return {
    number: pullRequest.number,
    state,
    isDraft: stateSource?.isDraft ?? pullRequest.isDraft,
    autoMergeEnabled,
    title: detail?.title ?? pullRequest.title,
    url: detail?.url ?? pullRequest.url,
    projectTitle: input.projectTitle ?? detail?.projectTitle ?? null,
    headBranch: detail?.headBranch ?? pullRequest.headBranch,
    diffStat: detail
      ? { additions: detail.additions, deletions: detail.deletions }
      : pullRequest.diffStat,
    chip: composerPullRequestChip({
      state,
      detail,
      armed: autoMergeEnabled,
      waitingFor: input.waitingFor,
    }),
    observedAt:
      stateSource?.observedAt === undefined
        ? pullRequest.observedAt
        : Date.parse(stateSource.observedAt),
  };
}

function isInMergeQueue(detail: Pick<PullRequestDetail, "mergeQueue">): boolean {
  return detail.mergeQueue !== undefined && detail.mergeQueue.position !== null;
}

/** An in-flight host-side auto-merge write started from the composer popover. */
export type ComposerPendingAutoMergeAction = "enable-auto-merge" | "disable-auto-merge";

/**
 * The quiet status word shown on the right edge of the "Merge when checks
 * pass" row while the host processes the click, or null at rest.
 */
export function composerAutoMergePendingLabel(input: {
  readonly detail: PullRequestDetail;
  readonly pendingAction: ComposerPendingAutoMergeAction | null;
}): string | null {
  if (input.pendingAction === null || isInMergeQueue(input.detail)) {
    return null;
  }
  if (input.pendingAction === "enable-auto-merge") {
    return input.detail.mergeQueue !== undefined && input.detail.mergeGate === "clear"
      ? "Queuing…"
      : "Enabling…";
  }
  return "Cancelling…";
}

/**
 * What the popover shows in place of "Merge when checks pass".
 *
 * `toggle` is the ordinary case: the switch arms or disarms the host's standing
 * instruction. `server` is the same switch held by this thread instead, for a
 * GitHub repository that cannot hold it (auto-merge off, no required checks so
 * GitHub would merge at once, or checks that have already passed); `status`
 * says what the server is waiting on, or that it has nothing to wait for.
 * `queued` is a pull request the host has already taken into its merge queue:
 * GitHub drops the instruction at that point, so a switch would read as off
 * while the merge is in motion. Unavailable actions explain why and lead to
 * the full merge controls instead.
 */
export type ComposerAutoMergeControl =
  | { readonly kind: "hidden" }
  | { readonly kind: "queued" }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "toggle"; readonly checked: boolean; readonly status?: string | null }
  | { readonly kind: "server"; readonly checked: boolean; readonly status: string | null };

/** Whether the branch must be updated before merging (and is not already queued or conflicting). */
export function composerNeedsBranchUpdate(
  detail: Pick<
    PullRequestDetail,
    | "state"
    | "mergeability"
    | "mergeGate"
    | "baseComparison"
    | "requiresUpToDateBranch"
    | "mergeQueue"
  >,
): boolean {
  if (detail.state !== "open" || detail.mergeability === "conflicting" || isInMergeQueue(detail)) {
    return false;
  }
  return (
    detail.mergeGate === "behind" ||
    (detail.requiresUpToDateBranch === true && detail.baseComparison === "behind")
  );
}

/** Whether the composer popover can offer an inline Update branch button for this pull request. */
export function composerCanUpdateBranch(detail: PullRequestDetail): boolean {
  return (
    composerNeedsBranchUpdate(detail) &&
    (detail.viewer.canUpdateBranch ?? canAttemptPullRequestWrite(detail.viewer)) &&
    detail.capabilities.actions.includes("update-branch")
  );
}

/** What the server weighs, besides the pull request itself, before it merges. */
interface ServerAutoMergeContext {
  /** The thread's auto-fix watch, which turns a failing check into one to wait out. */
  readonly autoFix: boolean;
  /** What about the thread the server waits on before it merges; see `composerPullRequestThreadHold`. */
  readonly threadHold: PullRequestAutomationHold | null;
  /** Commits on the thread's branch that the host has not seen yet. */
  readonly unpushedCommits: number;
  /** Where the checkout has its branch on the host, or null where it cannot say. */
  readonly pushedHead: string | null;
  readonly now: number;
}

export function composerAutoMergeControl(
  input: ServerAutoMergeContext & {
    readonly detail: PullRequestDetail | undefined;
    /** The thread's own request that the server merge it, or null. */
    readonly threadAutoMerge: PullRequestMergeMethod | null;
    /** A host-side auto-merge write still in flight from this row. */
    readonly pendingAction?: ComposerPendingAutoMergeAction | null;
    /** Whether the connected server supports GitLab PR/MR automation. */
    readonly gitLabPullRequestAutomation?: boolean;
  },
): ComposerAutoMergeControl {
  const { detail } = input;
  if (detail === undefined || detail.state !== "open") {
    return { kind: "hidden" };
  }
  if (isInMergeQueue(detail)) {
    return { kind: "queued" };
  }
  // Whatever the host now says, a request the thread already made stays in
  // view, so it can always be taken back.
  if (input.threadAutoMerge !== null) {
    const step = serverAutoMergeStep(detail, input);
    return {
      kind: "server",
      checked: true,
      status: step.kind === "merge" ? "Merging shortly" : step.reason,
    };
  }
  if (detail.provider === "bitbucket" || detail.provider === "gitea") {
    return { kind: "hidden" };
  }
  if (!canAttemptPullRequestWrite(detail.viewer)) {
    return { kind: "unavailable", reason: "Write access is needed to merge" };
  }
  // Keep the switch in place in its target state while the host confirms the
  // click, even on a draft or conflicting PR where cancelling would otherwise
  // flip to "unavailable" mid-flight.
  if (input.pendingAction && detail.autoMergeEnabled !== null) {
    return { kind: "toggle", checked: input.pendingAction === "enable-auto-merge" };
  }
  const hostCanArm =
    detail.autoMergeEnabled !== null &&
    detail.capabilities.actions.includes(
      detail.autoMergeEnabled ? "disable-auto-merge" : "enable-auto-merge",
    );
  if (hostCanArm && detail.autoMergeEnabled) {
    const status = resolvePullRequestMergeBlock(detail);
    return status === null
      ? { kind: "toggle", checked: true }
      : { kind: "toggle", checked: true, status };
  }
  const hostBlock = hostCanArm ? resolvePullRequestAutoMergeBlock(detail) : null;
  if (hostCanArm && hostBlock === null) {
    return { kind: "toggle", checked: false };
  }
  const supportsServerAutoMerge =
    detail.provider === "github" ||
    (detail.provider === "gitlab" && input.gitLabPullRequestAutomation === true);
  if (supportsServerAutoMerge && detail.capabilities.actions.includes("merge")) {
    if (!hasConfirmedPullRequestWriteAccess(detail.viewer)) {
      return { kind: "unavailable", reason: "Write access could not be confirmed" };
    }
    return serverAutoMergeOffer(detail, input);
  }
  if (hostBlock !== null) {
    return { kind: "unavailable", reason: hostBlock };
  }
  if (detail.autoMergeEnabled === null) {
    return { kind: "hidden" };
  }
  return { kind: "unavailable", reason: "Auto-merge is not available for this repository" };
}

/**
 * Whether the server can take the merge on. Anything it would not give up on
 * at once can be handed over: a pull request with nothing left to wait for is
 * merged as soon as the server looks, which is as soon as the switch comes on,
 * and the switch says so before it is clicked. A draft or a conflict needs
 * someone to act first, and a failing check with nobody fixing it would only
 * end the wait at once.
 */
function serverAutoMergeOffer(
  detail: PullRequestDetail,
  context: ServerAutoMergeContext,
): ComposerAutoMergeControl {
  const block = resolveMergeWhenReadyBlock(detail);
  if (block !== null) {
    return { kind: "unavailable", reason: block };
  }
  const failing =
    detail.checksState === "failure" || summarizePullRequestChecks(detail.checks).failing > 0;
  if (failing && !context.autoFix) {
    return {
      kind: "unavailable",
      reason: "A check failed. Turn on fixing below to wait for a fix.",
    };
  }
  return {
    kind: "server",
    checked: false,
    status:
      serverAutoMergeStep(detail, context).kind === "merge"
        ? "Nothing left to wait for, so it merges right away"
        : null,
  };
}

/** What the merge switch says it waits on, for each of the thread's holds. */
const THREAD_HOLD_REASONS: Readonly<Record<PullRequestAutomationHold, string>> = {
  approval: "Waiting for your approval",
  question: "Waiting for your answer",
  turn: "Waiting for the agent to finish",
  plan: "Waiting for you to review the plan",
};

/**
 * What about the thread the server's merge waits on, read from what the
 * client has: the same shared rule the server decides by, so the switch never
 * promises a merge the server is holding back. The turn is the chat's own
 * reading of it, which also covers a message just sent, plus a turn the
 * session still names. The server's approvals take in a thread its agent
 * asked to start and a settings change, which the open thread keeps apart.
 */
export function composerPullRequestThreadHold(
  thread: Pick<
    SidebarThreadSummary,
    | "session"
    | "latestTurn"
    | "hasPendingApprovals"
    | "pendingChildApproval"
    | "pendingSettingsChange"
    | "pendingPeerMessage"
    | "pendingSecretRequest"
    | "hasPendingUserInput"
    | "hasActionableProposedPlan"
  >,
): PullRequestAutomationHold | null {
  return resolvePullRequestAutomationHold({
    turnInProgress:
      getThreadInFlightStatus(thread) !== null ||
      thread.latestTurn?.state === "running" ||
      thread.session?.activeTurnId !== undefined,
    hasPendingApprovals:
      thread.hasPendingApprovals ||
      thread.pendingChildApproval === true ||
      thread.pendingSettingsChange === true ||
      thread.pendingPeerMessage === true ||
      thread.pendingSecretRequest === true,
    hasPendingUserInput: thread.hasPendingUserInput,
    hasActionableProposedPlan: thread.hasActionableProposedPlan,
  });
}

/**
 * The server's next step, in its own words: the shared rule, and before it the
 * watcher's own hold on a thread whose agent is mid-turn or waiting on the
 * user, which it passes over until that is done.
 */
function serverAutoMergeStep(
  detail: PullRequestDetail,
  context: ServerAutoMergeContext,
): PullRequestAutoMergeStep {
  const step = resolvePullRequestAutoMergeStep({
    detail,
    autoFix: context.autoFix,
    unpushedCommits: context.unpushedCommits,
    pushedHead: context.pushedHead,
    now: context.now,
  });
  return step.kind !== "stop" && context.threadHold !== null
    ? { kind: "wait", reason: THREAD_HOLD_REASONS[context.threadHold] }
    : step;
}

/**
 * Whether the popover offers "Fix failing checks and review comments". GitHub
 * is always watched, and GitLab, Bitbucket Cloud, Azure DevOps, and
 * Gitea/Forgejo are watched when the connected server advertises the matching
 * capability. Until the detail lands there is nothing to say the host is one
 * the server can read, so the switch waits rather than appearing and then
 * vanishing.
 */
export function composerAutoFixOffered(
  detail: PullRequestDetail | undefined,
  options?: {
    readonly gitLabPullRequestAutomation?: boolean;
    readonly bitbucketPullRequestAutomation?: boolean;
    readonly azureDevOpsPullRequestAutomation?: boolean;
    readonly giteaPullRequestAutomation?: boolean;
  },
): boolean {
  if (detail?.provider === "github") {
    return true;
  }
  if (detail?.provider === "gitlab") {
    return options?.gitLabPullRequestAutomation === true;
  }
  if (detail?.provider === "bitbucket") {
    return options?.bitbucketPullRequestAutomation === true;
  }
  if (detail?.provider === "azure-devops") {
    return options?.azureDevOpsPullRequestAutomation === true;
  }
  return detail?.provider === "gitea" && options?.giteaPullRequestAutomation === true;
}

/** The host's own checks or pipelines page for a change request. */
export function pullRequestChecksUrl(url: string, provider?: SourceControlProviderKind): string {
  const normalized = url.replace(/\/+$/u, "");
  if (
    provider === "gitlab" ||
    (provider === undefined && parseGitLabMergeRequestUrl(normalized) !== null)
  ) {
    return `${normalized}/pipelines`;
  }
  if (
    provider === "bitbucket" ||
    (provider === undefined && parseBitbucketPullRequestUrl(normalized) !== null)
  ) {
    return normalized;
  }
  if (
    provider === "azure-devops" ||
    (provider === undefined && parseAzureDevOpsPullRequestUrl(normalized) !== null)
  ) {
    return normalized;
  }
  if (provider === "gitea") {
    return normalized;
  }
  if (provider === undefined) {
    const urlHost = canonicalHostFromUrl(normalized);
    if (
      parseGiteaPullRequestUrl(
        normalized,
        urlHost !== null ? { allowedHosts: new Set([urlHost]) } : undefined,
      ) !== null
    ) {
      return normalized;
    }
  }
  return `${normalized}/checks`;
}
