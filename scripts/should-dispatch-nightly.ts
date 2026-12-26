// @effect-diagnostics globalConsole:off globalDate:off nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

import {
  evaluateRequiredChecks,
  fetchRequiredGithubActionCheckRuns,
  readRequiredChecks,
} from "./verify-release-ci.ts";

export interface NightlyDispatchThresholds {
  readonly quietThreshold: number;
  readonly quietMinutes: number;
  readonly immediateThreshold: number;
  readonly dailyHours: number;
  readonly dailyHardHours: number;
}

export const DEFAULT_NIGHTLY_THRESHOLDS: NightlyDispatchThresholds = {
  quietThreshold: 6,
  quietMinutes: 30,
  immediateThreshold: 8,
  dailyHours: 20,
  dailyHardHours: 24,
};

export interface NightlyWorkflowRun {
  readonly id: number;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly head_sha: string | null;
  readonly display_title?: string | null;
  readonly created_at?: string | null;
}

export interface NightlyDispatchEvaluationInput {
  readonly headSha: string;
  readonly originMainSha: string;
  readonly triggerWorkflow: string | null;
  readonly triggerHeadSha: string | null;
  readonly baselineTag: string | null;
  readonly unreleasedCommits: number;
  readonly minutesSinceLastCommit: number;
  readonly hoursSinceLastRelease: number | null;
  readonly hasActiveReleaseRun: boolean;
  readonly latestNightlyRunForHeadFailed: boolean;
  readonly ciStatus: "passed" | "pending" | "failed";
  readonly force: boolean;
  readonly thresholds?: NightlyDispatchThresholds;
}

export interface NightlyDispatchDecision {
  readonly shouldDispatch: boolean;
  readonly reason: string;
  readonly rule:
    | "stale-head"
    | "stale-ci-trigger"
    | "no-new-commits"
    | "release-in-progress"
    | "prior-failed-head"
    | "ci-failed"
    | "ci-pending"
    | "force"
    | "immediate-threshold"
    | "quiet-threshold"
    | "daily-catchup"
    | "waiting";
}

const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
const FAILED_RUN_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out"]);

export function hasActiveReleaseWorkflowRun(runs: ReadonlyArray<NightlyWorkflowRun>): boolean {
  return runs.some((run) => run.status !== null && ACTIVE_RUN_STATUSES.has(run.status));
}

/**
 * True when the newest completed nightly run for `headSha` failed or was
 * cancelled. Stable runs (for example, a missing changelog preflight) do not
 * block automatic nightlies.
 */
export function hasLatestNightlyRunFailedForHead(
  runs: ReadonlyArray<NightlyWorkflowRun>,
  headSha: string,
): boolean {
  const normalizedHead = headSha.toLowerCase();
  const matching = runs
    .filter((run) => (run.head_sha ?? "").toLowerCase() === normalizedHead)
    .filter((run) => run.status === "completed")
    .filter((run) => !(run.display_title ?? "").toLowerCase().includes(" stable "))
    .toSorted((left, right) => {
      const timeDiff =
        Date.parse(right.created_at ?? "1970-01-01T00:00:00Z") -
        Date.parse(left.created_at ?? "1970-01-01T00:00:00Z");
      if (timeDiff !== 0) return timeDiff;
      return right.id - left.id;
    });

  const newest = matching[0];
  if (!newest || newest.conclusion === null) {
    return false;
  }
  return FAILED_RUN_CONCLUSIONS.has(newest.conclusion);
}

export function evaluateNightlyDispatch(
  input: NightlyDispatchEvaluationInput,
): NightlyDispatchDecision {
  const thresholds = input.thresholds ?? DEFAULT_NIGHTLY_THRESHOLDS;

  if (input.headSha.toLowerCase() !== input.originMainSha.toLowerCase()) {
    return {
      shouldDispatch: false,
      rule: "stale-head",
      reason: `Checked-out HEAD (${input.headSha.slice(0, 12)}) differs from origin/main (${input.originMainSha.slice(0, 12)}).`,
    };
  }

  if (
    input.triggerWorkflow === "CI" &&
    input.triggerHeadSha &&
    input.triggerHeadSha.toLowerCase() !== input.originMainSha.toLowerCase()
  ) {
    return {
      shouldDispatch: false,
      rule: "stale-ci-trigger",
      reason: `CI completion was for ${input.triggerHeadSha.slice(0, 12)}, but origin/main is already at ${input.originMainSha.slice(0, 12)}.`,
    };
  }

  if (input.unreleasedCommits <= 0) {
    return {
      shouldDispatch: false,
      rule: "no-new-commits",
      reason: `main has no new commits since ${input.baselineTag ?? "the last release"}.`,
    };
  }

  if (input.hasActiveReleaseRun) {
    return {
      shouldDispatch: false,
      rule: "release-in-progress",
      reason: "A Desktop Release run is already queued or in progress on main.",
    };
  }

  if (input.ciStatus === "failed") {
    return {
      shouldDispatch: false,
      rule: "ci-failed",
      reason: `Required CI checks failed on ${input.headSha.slice(0, 12)}.`,
    };
  }

  if (input.force) {
    return {
      shouldDispatch: true,
      rule: "force",
      reason: `Forced nightly dispatch for ${input.headSha.slice(0, 12)} (${input.unreleasedCommits} commits since ${input.baselineTag ?? "start"}).`,
    };
  }

  if (input.latestNightlyRunForHeadFailed) {
    return {
      shouldDispatch: false,
      rule: "prior-failed-head",
      reason: `A nightly release already failed for ${input.headSha.slice(0, 12)}; waiting for a new commit or manual force dispatch.`,
    };
  }

  if (input.ciStatus === "pending") {
    return {
      shouldDispatch: false,
      rule: "ci-pending",
      reason: `Required CI checks are still pending on ${input.headSha.slice(0, 12)}.`,
    };
  }

  if (input.unreleasedCommits >= thresholds.immediateThreshold) {
    return {
      shouldDispatch: true,
      rule: "immediate-threshold",
      reason: `Dispatching nightly: ${input.unreleasedCommits} commits since ${input.baselineTag ?? "start"} reached the immediate threshold (${thresholds.immediateThreshold}).`,
    };
  }

  if (
    input.unreleasedCommits >= thresholds.quietThreshold &&
    input.minutesSinceLastCommit >= thresholds.quietMinutes
  ) {
    return {
      shouldDispatch: true,
      rule: "quiet-threshold",
      reason: `Dispatching nightly: ${input.unreleasedCommits} commits since ${input.baselineTag ?? "start"} and main has been quiet for ${Math.floor(input.minutesSinceLastCommit)}m (threshold ${thresholds.quietThreshold} commits, ${thresholds.quietMinutes}m quiet).`,
    };
  }

  if (
    input.hoursSinceLastRelease !== null &&
    input.hoursSinceLastRelease >= thresholds.dailyHours &&
    (input.minutesSinceLastCommit >= thresholds.quietMinutes ||
      input.hoursSinceLastRelease >= thresholds.dailyHardHours)
  ) {
    return {
      shouldDispatch: true,
      rule: "daily-catchup",
      reason: `Dispatching daily catch-up nightly: ${input.unreleasedCommits} commits since ${input.baselineTag ?? "start"} (${input.hoursSinceLastRelease.toFixed(1)}h since last release).`,
    };
  }

  const releaseAgeNote =
    input.hoursSinceLastRelease === null
      ? "no prior release timestamp"
      : `${input.hoursSinceLastRelease.toFixed(1)}h since ${input.baselineTag ?? "last release"}`;
  return {
    shouldDispatch: false,
    rule: "waiting",
    reason: `Skipping nightly: ${input.unreleasedCommits} commits unreleased, ${Math.floor(input.minutesSinceLastCommit)}m since last commit, ${releaseAgeNote}.`,
  };
}

function readRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function readPositiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }
  return parsed;
}

function runGit(args: ReadonlyArray<string>): string {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function isAncestor(ancestorRef: string, descendantRef: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestorRef, descendantRef], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

async function fetchGitHubJson<T>(url: string, token: string): Promise<T> {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "threadlines-nightly-evaluator",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API request failed (${response.status}) for ${url}: ${body}`);
  }
  return (await response.json()) as T;
}

interface GitHubReleaseRecord {
  readonly tag_name?: string | null;
  readonly target_commitish?: string | null;
  readonly draft?: boolean;
  readonly published_at?: string | null;
  readonly created_at?: string | null;
}

interface GitHubWorkflowRunsResponse {
  readonly workflow_runs?: ReadonlyArray<NightlyWorkflowRun>;
}

function writeGitHubOutputs(entries: ReadonlyArray<readonly [string, string]>): void {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) {
    return;
  }
  const body = entries.map(([key, value]) => `${key}=${value.replace(/\r?\n/gu, " ")}\n`).join("");
  appendFileSync(outputPath, body);
}

function writeStepSummary(lines: ReadonlyArray<string>): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    return;
  }
  appendFileSync(summaryPath, `${lines.join("\n")}\n`);
}

function hasLocalRef(ref: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function tryFetchRemoteTag(tagName: string): void {
  try {
    execFileSync(
      "git",
      ["fetch", "--quiet", "--no-tags", "origin", `refs/tags/${tagName}:refs/tags/${tagName}`],
      { stdio: "ignore" },
    );
  } catch {
    // Non-fatal: tag may belong to another branch or already be deleted.
  }
}

// On the first-parent chain a tag's zero-based position is exactly the
// rev-list count from that tag to HEAD. Resolve annotated and lightweight
// tags together, then walk the history once for all recent releases.
function firstParentDistances(tags: readonly string[], headSha: string): Map<string, number> {
  const distances = new Map<string, number>();
  if (tags.length === 0) return distances;

  const commits = execFileSync("git", ["cat-file", "--batch-check=%(objectname)"], {
    encoding: "utf8",
    input: tags.map((tag) => `refs/tags/${tag}^{commit}\n`).join(""),
  }).split(/\r?\n/u);
  // Bound the walk and output buffer even as history grows. Older releases
  // and tags on merged branches still use the exact range query below.
  const history = runGit(["rev-list", "--first-parent", "--max-count=4096", headSha]);
  const positions = new Map(history.split(/\r?\n/u).map((sha, index) => [sha, index]));
  for (const [index, tag] of tags.entries()) {
    const distance = positions.get(commits[index] ?? "");
    if (distance !== undefined) distances.set(tag, distance);
  }
  return distances;
}

async function resolveBaselineRelease(
  repository: string,
  token: string,
  headSha: string,
): Promise<{
  readonly tag: string | null;
  readonly publishedAtMs: number | null;
  readonly unreleasedCommits: number;
}> {
  const releases = await fetchGitHubJson<ReadonlyArray<GitHubReleaseRecord>>(
    `https://api.github.com/repos/${repository}/releases?per_page=100`,
    token,
  );

  let best: {
    readonly tag: string;
    readonly publishedAtMs: number | null;
    readonly unreleasedCommits: number;
  } | null = null;
  const normalizedHead = headSha.toLowerCase();
  const candidates = releases.flatMap((release) => {
    if (release.draft || !release.tag_name) return [];
    const time = Date.parse(release.published_at ?? release.created_at ?? "");
    return [
      {
        tag: release.tag_name,
        target: release.target_commitish?.trim().toLowerCase(),
        publishedAtMs: Number.isFinite(time) ? time : null,
      },
    ];
  });
  // A release can appear between the workflow's fetch and the API read.
  const direct = candidates.find((release) => release.target === normalizedHead);
  if (direct) {
    return { tag: direct.tag, publishedAtMs: direct.publishedAtMs, unreleasedCommits: 0 };
  }

  const distances = firstParentDistances(
    candidates.map(({ tag }) => tag),
    headSha,
  );
  for (const release of candidates) {
    const tagRef = `refs/tags/${release.tag}^{commit}`;
    let unreleasedCommits = distances.get(release.tag);
    if (unreleasedCommits === undefined) {
      if (!hasLocalRef(tagRef)) tryFetchRemoteTag(release.tag);
      if (!isAncestor(tagRef, headSha)) continue;
      unreleasedCommits = Number(
        runGit(["rev-list", "--first-parent", "--count", `${tagRef}..${headSha}`]),
      );
    }
    let publishedAtMs = release.publishedAtMs;
    if (publishedAtMs === null) {
      const commitSec = Number(runGit(["show", "-s", "--format=%ct", tagRef]));
      if (Number.isFinite(commitSec)) publishedAtMs = commitSec * 1000;
    }

    if (
      best === null ||
      unreleasedCommits < best.unreleasedCommits ||
      (unreleasedCommits === best.unreleasedCommits &&
        (publishedAtMs ?? 0) > (best.publishedAtMs ?? 0))
    ) {
      best = {
        tag: release.tag,
        publishedAtMs,
        unreleasedCommits,
      };
    }
  }

  if (best !== null) {
    return best;
  }

  // Fallback when >100 newer releases sit on other branches: use nearest local
  // semver tag reachable from HEAD.
  try {
    const nearestTag = runGit(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", headSha]);
    if (nearestTag.length > 0) {
      const tagRef = `refs/tags/${nearestTag}^{commit}`;
      const unreleasedCommits = Number(
        runGit(["rev-list", "--first-parent", "--count", `${tagRef}..${headSha}`]),
      );
      const commitSec = Number(runGit(["show", "-s", "--format=%ct", tagRef]));
      return {
        tag: nearestTag,
        publishedAtMs: Number.isFinite(commitSec) ? commitSec * 1000 : null,
        unreleasedCommits,
      };
    }
  } catch {
    // Repository has no reachable semver tags yet.
  }

  return {
    tag: null,
    publishedAtMs: null,
    unreleasedCommits: Number(runGit(["rev-list", "--first-parent", "--count", headSha])),
  };
}

async function main(): Promise<void> {
  const repository = readRequiredEnv("GITHUB_REPOSITORY");
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!token) {
    throw new Error("Missing GITHUB_TOKEN or GH_TOKEN.");
  }

  const thresholds: NightlyDispatchThresholds = {
    quietThreshold: readPositiveNumberEnv(
      "NIGHTLY_QUIET_THRESHOLD",
      DEFAULT_NIGHTLY_THRESHOLDS.quietThreshold,
    ),
    quietMinutes: readPositiveNumberEnv(
      "NIGHTLY_QUIET_MINUTES",
      DEFAULT_NIGHTLY_THRESHOLDS.quietMinutes,
    ),
    immediateThreshold: readPositiveNumberEnv(
      "NIGHTLY_IMMEDIATE_THRESHOLD",
      DEFAULT_NIGHTLY_THRESHOLDS.immediateThreshold,
    ),
    dailyHours: readPositiveNumberEnv("NIGHTLY_DAILY_HOURS", DEFAULT_NIGHTLY_THRESHOLDS.dailyHours),
    dailyHardHours: readPositiveNumberEnv(
      "NIGHTLY_DAILY_HARD_HOURS",
      DEFAULT_NIGHTLY_THRESHOLDS.dailyHardHours,
    ),
  };

  const force = process.env.NIGHTLY_FORCE === "true";
  const dryRun = process.env.NIGHTLY_DRY_RUN === "true";
  const triggerWorkflow = process.env.NIGHTLY_TRIGGER_WORKFLOW?.trim() || null;
  const triggerHeadSha = process.env.NIGHTLY_TRIGGER_HEAD_SHA?.trim() || null;

  const headSha = runGit(["rev-parse", "HEAD"]);
  const originMainSha = runGit(["rev-parse", "refs/remotes/origin/main"]);
  const nowMs = Date.now();

  const [baseline, runsResponse, checkRuns] = await Promise.all([
    resolveBaselineRelease(repository, token, headSha),
    fetchGitHubJson<GitHubWorkflowRunsResponse>(
      `https://api.github.com/repos/${repository}/actions/workflows/release.yml/runs?branch=main&per_page=100`,
      token,
    ),
    fetchRequiredGithubActionCheckRuns({
      repository,
      ref: headSha,
      requiredChecks: readRequiredChecks(),
      token,
    }),
  ]);

  const unreleasedCommits = baseline.unreleasedCommits;

  const headCommitSeconds = Number(runGit(["show", "-s", "--format=%ct", headSha]));
  const minutesSinceLastCommit = Math.max(0, (nowMs - headCommitSeconds * 1000) / 60_000);
  const hoursSinceLastRelease =
    baseline.publishedAtMs === null
      ? null
      : Math.max(0, (nowMs - baseline.publishedAtMs) / 3_600_000);

  const runs = runsResponse.workflow_runs ?? [];
  const ciEvaluation = evaluateRequiredChecks(readRequiredChecks(), checkRuns);
  const ciStatus =
    ciEvaluation.failures.length > 0
      ? "failed"
      : ciEvaluation.pending.length > 0
        ? "pending"
        : "passed";

  const decision = evaluateNightlyDispatch({
    headSha,
    originMainSha,
    triggerWorkflow,
    triggerHeadSha,
    baselineTag: baseline.tag,
    unreleasedCommits,
    minutesSinceLastCommit,
    hoursSinceLastRelease,
    hasActiveReleaseRun: hasActiveReleaseWorkflowRun(runs),
    latestNightlyRunForHeadFailed: hasLatestNightlyRunFailedForHead(runs, headSha),
    ciStatus,
    force,
    thresholds,
  });

  const shouldDispatch = decision.shouldDispatch && !dryRun;
  const summaryLine =
    dryRun && decision.shouldDispatch ? `[dry-run] ${decision.reason}` : decision.reason;

  console.log(summaryLine);
  writeGitHubOutputs([
    ["should_dispatch", shouldDispatch ? "true" : "false"],
    ["would_dispatch", decision.shouldDispatch ? "true" : "false"],
    ["head_sha", headSha],
    ["baseline_tag", baseline.tag ?? ""],
    ["unreleased_commits", String(unreleasedCommits)],
    ["rule", decision.rule],
    ["reason", summaryLine],
  ]);
  writeStepSummary([
    "### Nightly release evaluation",
    "",
    `- Decision: ${shouldDispatch ? "dispatch" : dryRun && decision.shouldDispatch ? "dry-run (would dispatch)" : "skip"} (${decision.rule})`,
    `- Commit: \`${headSha.slice(0, 12)}\``,
    `- Baseline tag: \`${baseline.tag ?? "none"}\``,
    `- Unreleased commits: ${unreleasedCommits}`,
    `- Quiet time: ${Math.floor(minutesSinceLastCommit)}m`,
    `- Hours since last release: ${hoursSinceLastRelease === null ? "unknown" : hoursSinceLastRelease.toFixed(1)}`,
    `- Reason: ${summaryLine}`,
  ]);
}

if (import.meta.main) {
  await main();
}
