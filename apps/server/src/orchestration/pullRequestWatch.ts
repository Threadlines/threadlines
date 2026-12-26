import {
  LeadPassCeiling,
  PositiveInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
  type TurnId,
} from "@threadlines/contracts";
import { PULL_REQUEST_AUTO_MERGE_SETTLE_MS } from "@threadlines/shared/pullRequestAutoMerge";
import { parseChangeRequestUrl } from "@threadlines/shared/sourceControl";
import * as Schema from "effect/Schema";

import type { ObservedPullRequestDetail } from "../pullRequest/PullRequestService.ts";

export const PullRequestWatchInput = Schema.Struct({
  number: PositiveInt,
  until: Schema.Literals(["checks", "merge", "cancel"]),
  headSha: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/iu))),
});
export type PullRequestWatchInput = typeof PullRequestWatchInput.Type;

export const PullRequestWatchResult = Schema.Struct({
  outcome: Schema.Literals(["watching", "finished", "cancelled", "refused"]),
  detail: Schema.String,
});
export type PullRequestWatchResult = typeof PullRequestWatchResult.Type;

export interface WatchCaller {
  readonly threadId: ThreadId;
  readonly participantId: ThreadParticipantId | null;
  readonly turnId: TurnId;
}

const WatchOutcome = Schema.Literals([
  "passed",
  "failed",
  "merged",
  "mergedAfterPush",
  "closed",
  "removed",
  "queueFailed",
  "changed",
  "expired",
]);
type WatchOutcome = typeof WatchOutcome.Type;

export const PullRequestWatch = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  epoch: Schema.Number,
  ceiling: LeadPassCeiling,
  instanceId: ProviderInstanceId,
  providerSessionId: Schema.NullOr(Schema.String),
  providerThreadId: Schema.NullOr(Schema.String),
  projectId: ProjectId,
  host: Schema.String,
  repository: Schema.String,
  number: PositiveInt,
  headSha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/iu)),
  until: Schema.Literals(["checks", "merge"]),
  armedAt: Schema.Number,
  previousExitId: Schema.NullOr(Schema.String),
  confirming: Schema.NullOr(Schema.Literals(["passed", "failed"])),
  result: Schema.NullOr(WatchOutcome),
});
export type PullRequestWatch = typeof PullRequestWatch.Type;
export const WATCH_DURATION_MS = 24 * 60 * 60_000;

export function matchesWatchTarget(
  target: Pick<PullRequestWatch, "host" | "repository" | "projectId" | "number">,
  detail: ObservedPullRequestDetail,
): detail is ObservedPullRequestDetail & { readonly headSha: string } {
  const parsed = parseChangeRequestUrl(detail.url, {
    provider: "github",
    allowedHosts: new Set([target.host]),
  });
  return (
    detail.provider === "github" &&
    detail.projectId === target.projectId &&
    detail.number === target.number &&
    parsed?.number === target.number &&
    parsed.host === target.host &&
    parsed.repository.toLowerCase() === target.repository.toLowerCase() &&
    detail.headSha !== undefined &&
    /^[0-9a-f]{40}$/iu.test(detail.headSha)
  );
}

/** A result can change during a busy turn, even on the same commit. */
export function needsWatchRecheck({ result }: PullRequestWatch) {
  return (
    result === "passed" || result === "failed" || result === "removed" || result === "queueFailed"
  );
}

/**
 * A passing head never means a queue commit landed. A check can also be cancelled
 * and rerun, or appear before its siblings. Confirm the verdict on a second read.
 */
export function observePullRequest(
  watch: PullRequestWatch,
  detail: ObservedPullRequestDetail | null,
  now: number,
): PullRequestWatch {
  if (watch.result !== null && !needsWatchRecheck(watch)) return watch;
  const finish = (result: WatchOutcome): PullRequestWatch => ({
    ...watch,
    confirming: null,
    result,
  });
  // The deadline limits how long we wait for a result. Delivery may come later.
  if (!watch.result && now - watch.armedAt >= WATCH_DURATION_MS) return finish("expired");
  if (!detail || !matchesWatchTarget(watch, detail)) return watch;
  const sameHead = detail.headSha.toLowerCase() === watch.headSha;
  if (detail.state === "merged") return finish(sameHead ? "merged" : "mergedAfterPush");
  if (detail.state === "closed") return finish("closed");
  if (!sameHead) return finish("changed");

  const observation = detail.gitHubObservation;
  const waiting =
    watch.confirming || watch.result ? { ...watch, confirming: null, result: null } : watch;
  if (watch.until === "merge") {
    if (!observation?.queueKnown || detail.mergeQueue?.position != null) return waiting;
    if (observation.queueExitId !== null && observation.queueExitId !== watch.previousExitId) {
      return finish(
        detail.mergeQueue?.removal?.id === observation.queueExitId ? "queueFailed" : "removed",
      );
    }
  }
  const failing = detail.checks.some(
    (check) => check.status === "failure" && (watch.until === "checks" || check.required === true),
  );
  const passed =
    watch.until === "checks" &&
    observation?.rulesKnown === true &&
    detail.checksState === "success" &&
    detail.checks.some((check) => check.status === "success") &&
    detail.checks.every(
      (check) => !check.expected && (check.status === "success" || check.status === "skipped"),
    ) &&
    now - Date.parse(detail.updatedAt) >= PULL_REQUEST_AUTO_MERGE_SETTLE_MS;
  const verdict = failing ? "failed" : passed ? "passed" : null;
  if (!verdict) return waiting;
  return watch.confirming === verdict || watch.result === verdict
    ? finish(verdict)
    : { ...waiting, confirming: verdict };
}

/** No branch names, titles, check names, links or other text from a pull request. */
export function watchMessage(watch: PullRequestWatch, result: WatchOutcome) {
  const pr = `PR #${watch.number}`;
  const sha = watch.headSha.slice(0, 7);
  switch (result) {
    case "passed":
      return `Checks passed for ${pr} at ${sha}.`;
    case "failed":
      return `A ${watch.until === "merge" ? "required " : ""}check failed for ${pr} at ${sha}.`;
    case "merged":
      return `GitHub merged ${pr}. Its last commit was ${sha}.`;
    case "mergedAfterPush":
      return `${pr} merged after a new commit replaced ${sha}.`;
    case "closed":
      return `${pr} closed without merging.`;
    case "removed":
      return `GitHub removed ${pr} from the merge queue without merging it.`;
    case "queueFailed":
      return `GitHub removed ${pr} from the merge queue after a check failed.`;
    case "changed":
      return `${pr} now points to a different commit. Threadlines stopped watching ${sha}.`;
    case "expired":
      return `Threadlines watched ${pr} at ${sha} for 24 hours without a final result.`;
  }
}
