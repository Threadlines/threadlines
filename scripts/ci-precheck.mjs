import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Keep in step with DEFAULT_REQUIRED_CHECKS in scripts/verify-release-ci.ts
// (enforced by scripts/ci-precheck.test.ts).
export const REQUIRED_CI_CHECKS = [
  "Format and Lint",
  "Checks and Build",
  "Typecheck Web",
  "Typecheck Server",
  "Typecheck Packages",
  "Web Unit Test",
  "Unit Test",
  "Server Test (1/5)",
  "Server Test (2/5)",
  "Server Test (3/5)",
  "Server Test (4/5)",
  "Server Test (5/5)",
  "Windows Test (desktop)",
  "Windows Test (browsers)",
  "Windows Test (native)",
  "Windows Test (packages)",
  "Windows Test (server-git)",
  "Windows Test (providers-cleanup)",
  "Windows Test (builds)",
  "Windows Test (index)",
  "Windows Test (git-driver)",
  "Browser Test (1/6)",
  "Browser Test (2/6)",
  "Browser Test (3/6)",
  "Browser Test (4/6)",
  "Browser Test (5/6)",
  "Browser Test (6/6)",
  "Release Smoke",
];

// Any PR that changes these files must run full CI in merge_group so workflow
// or precheck edits cannot alter the semantics of a reused pull_request verdict.
export const TRUSTED_CI_FILES = [
  ".github/workflows/ci.yml",
  ".github/actions/setup-vp/action.yml",
  "scripts/ci-precheck.mjs",
];

export const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
export const REFERENCED_DEPLOY_WORKFLOW_PATH = ".github/workflows/deploy-web.yml";
export const MAX_PR_VERDICT_AGE_MS = 24 * 60 * 60 * 1000;

const CLOCK_SKEW_MARGIN_MS = 60_000;
const MERGE_QUEUE_MAIN_PREFIX = "gh-readonly-queue/main/";
const MERGE_QUEUE_SINGLE_PR_RE = /^gh-readonly-queue\/main\/pr-(\d+)-/;
const HEX_SHA_RE = /^[0-9a-f]{40}$/u;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/u;
const ZERO_SHA = "0000000000000000000000000000000000000000";

function stripRefsHeads(ref) {
  return typeof ref === "string" ? ref.replace(/^refs\/heads\//, "") : "";
}

function encodeRepoPath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function getNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/u.exec(part);
    if (match?.[1]) return match[1];
  }
  return null;
}

function sanitizeRunUrl(url, repository) {
  if (typeof url !== "string") return "";
  const prefix = `https://github.com/${repository}/actions/runs/`;
  if (!url.startsWith(prefix)) return "";
  return url.replace(/[\r\n]/g, "");
}

/**
 * Creates a GitHub REST API client using native fetch.
 * @param {{ token: string; fetchImpl?: typeof fetch }} options
 */
export function createGitHubApi({ token, fetchImpl = fetch }) {
  const authHeaders = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "threadlines-ci-precheck",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  const request = async (url) => {
    const response = await fetchImpl(url, { headers: authHeaders });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`GitHub API ${response.status} for ${url}: ${body.slice(0, 200)}`);
    }
    return {
      json: await response.json(),
      nextUrl: getNextLink(response.headers.get("link")),
    };
  };

  return {
    async get(path) {
      const url = path.startsWith("https://")
        ? path
        : `https://api.github.com/${path.replace(/^\//, "")}`;
      return (await request(url)).json;
    },
    async paginate(path, extractItems) {
      let nextUrl = path.startsWith("https://")
        ? path
        : `https://api.github.com/${path.replace(/^\//, "")}`;
      const items = [];
      while (nextUrl) {
        const page = await request(nextUrl);
        items.push(...extractItems(page.json));
        nextUrl = page.nextUrl;
      }
      return items;
    },
  };
}

// Always order workflow runs by original event creation time (created_at), not
// run_started_at, because GitHub reruns reset run_started_at while keeping the
// original event's refs/pull/N/merge commit.
function compareRunsNewestFirst(a, b) {
  const aTime = Date.parse(a.created_at ?? "1970-01-01T00:00:00Z");
  const bTime = Date.parse(b.created_at ?? "1970-01-01T00:00:00Z");
  if (bTime !== aTime) return bTime - aTime;
  return (b.id ?? 0) - (a.id ?? 0);
}

function pickNewestNonCancelledRun(runs) {
  const sorted = [...runs].sort(compareRunsNewestFirst);
  for (const run of sorted) {
    if (run.status === "completed" && run.conclusion === "cancelled") {
      continue;
    }
    return run;
  }
  return null;
}

function allRequiredJobsPassed(jobs) {
  return REQUIRED_CI_CHECKS.every((requiredName) => {
    const matching = jobs.filter((job) => job.name === requiredName);
    return (
      matching.length > 0 &&
      matching.every((job) => job.status === "completed" && job.conclusion === "success")
    );
  });
}

// Extracts the GitHub-authenticated refs/pull/<prNumber>/merge commit SHA from
// a CI workflow run's referenced_workflows metadata (populated directly by
// GitHub Actions from the local reusable workflow call in ci.yml).
function extractVerifiedPrMergeSha(run, repository, prNumber) {
  const refs = Array.isArray(run?.referenced_workflows) ? run.referenced_workflows : [];
  if (refs.length === 0) return null;

  const expectedRef = `refs/pull/${prNumber}/merge`;
  let mergeSha = null;
  for (const entry of refs) {
    if (entry?.ref !== expectedRef) return null;
    if (typeof entry.sha !== "string" || !HEX_SHA_RE.test(entry.sha)) return null;
    const expectedPath = `${repository}/${REFERENCED_DEPLOY_WORKFLOW_PATH}@${entry.sha}`;
    if (entry.path !== expectedPath) return null;
    if (mergeSha !== null && mergeSha !== entry.sha) return null;
    mergeSha = entry.sha;
  }
  return mergeSha;
}

async function areFilesIdenticalAtRefs({ api, repository, paths, baseRef, headRef }) {
  const checks = await Promise.all(
    paths.map(async (path) => {
      const encoded = encodeRepoPath(path);
      const [baseFile, headFile] = await Promise.all([
        api.get(`repos/${repository}/contents/${encoded}?ref=${encodeURIComponent(baseRef)}`),
        api.get(`repos/${repository}/contents/${encoded}?ref=${encodeURIComponent(headRef)}`),
      ]);
      return (
        baseFile?.type === "file" &&
        headFile?.type === "file" &&
        typeof baseFile.sha === "string" &&
        HEX_SHA_RE.test(baseFile.sha) &&
        baseFile.sha === headFile.sha
      );
    }),
  );
  return checks.every(Boolean);
}

export const TEST_APPS = ["web", "server", "desktop"];

// Compare complete, non-recursive Git trees. A changed file, mode, name or
// entry count at this level rules out reuse. Descend only into allowed trees.
async function changedDirectories(api, repository, [before, after], allowed) {
  const read = async (sha) => {
    const result = await api.get(`repos/${repository}/git/trees/${sha}`);
    if (
      result?.sha !== sha ||
      result.truncated !== false ||
      !Array.isArray(result.tree) ||
      result.tree.some(
        (entry) => !entry?.path || !entry.type || !entry.mode || !HEX_SHA_RE.test(entry.sha),
      ) ||
      new Set(result.tree.map((entry) => entry.path)).size !== result.tree.length
    ) {
      throw new Error(`Incomplete Git tree ${sha}`);
    }
    return result.tree;
  };
  const [left, right] = await Promise.all([read(before), read(after)]);
  if (left.length !== right.length) return null;

  const changes = new Map();
  for (const [i, a] of left.entries()) {
    const b = right[i];
    if (a.path !== b.path || a.mode !== b.mode || a.type !== b.type) return null;
    if (a.sha === b.sha) continue;
    if (a.type !== "tree" || a.mode !== "040000" || !allowed.includes(a.path)) {
      return null;
    }
    changes.set(a.path, [a.sha, b.sha]);
  }
  return changes.size > 0 ? changes : null;
}

// The app test checkouts in ci.yml omit the other two apps' src directories.
// Compare the actual merge trees, including shared code, manifests and CI.
// A merge-base diff or a capped list of changed files cannot prove equality.
export async function unchangedTestApps(api, repository, testedTree, queuedTree) {
  const root = await changedDirectories(api, repository, [testedTree, queuedTree], ["apps"]);
  if (!root) return [];
  const apps = await changedDirectories(api, repository, root.get("apps"), TEST_APPS);
  if (!apps || apps.size === TEST_APPS.length) return [];
  for (const trees of apps.values()) {
    if (!(await changedDirectories(api, repository, trees, ["src"]))) return [];
  }
  return TEST_APPS.filter((app) => !apps.has(app));
}

async function evaluatePush({
  api,
  repository,
  githubRef,
  githubSha,
  pushBefore,
  pnpmCacheKeyPrefix = "",
  pnpmLockHash = "",
  windowsNativeCacheKeyPrefix = "",
  webCacheKeys = [],
}) {
  if (githubRef !== "refs/heads/main") {
    return {
      skipPushCi: false,
      reusePrVerdict: false,
      warmCache: false,
      warmWindowsNativeCache: false,
      warmWebCaches: false,
      reusedRunUrl: "",
      reason: `Push ref ${githubRef} is not refs/heads/main; running full CI.`,
    };
  }

  const runsPayload = await api.get(
    `repos/${repository}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${encodeURIComponent(githubSha)}&per_page=20`,
  );
  const queueRuns = (runsPayload.workflow_runs ?? []).filter(
    (run) =>
      typeof run.head_branch === "string" && run.head_branch.startsWith(MERGE_QUEUE_MAIN_PREFIX),
  );
  const newestRun = pickNewestNonCancelledRun(queueRuns);
  if (!newestRun || newestRun.status !== "completed" || newestRun.conclusion !== "success") {
    return {
      skipPushCi: false,
      reusePrVerdict: false,
      warmCache: false,
      warmWindowsNativeCache: false,
      warmWebCaches: false,
      reusedRunUrl: "",
      reason: `Commit ${githubSha} has no passing main merge_group CI run; running full CI.`,
    };
  }

  const jobs = await api.paginate(
    `repos/${repository}/actions/runs/${newestRun.id}/jobs?filter=latest&per_page=100`,
    (page) => page.jobs ?? [],
  );
  if (!allRequiredJobsPassed(jobs)) {
    return {
      skipPushCi: false,
      reusePrVerdict: false,
      warmCache: false,
      warmWindowsNativeCache: false,
      warmWebCaches: false,
      reusedRunUrl: "",
      reason: `merge_group run ${newestRun.id} did not pass every required check on ${githubSha}; running full CI.`,
    };
  }

  // Keep the main-scoped pnpm store cache warm whenever the exact main cache
  // key is missing (lockfile change, cache key rollout, or cache eviction).
  // Fall back to comparing pnpm-lock.yaml blob SHAs if the cache key was not
  // provided or the caches API fails.
  let warmCache = true;
  let checkedMainCache = false;
  if (pnpmCacheKeyPrefix && HEX_SHA256_RE.test(pnpmLockHash)) {
    const expectedKey = `${pnpmCacheKeyPrefix}${pnpmLockHash}`;
    try {
      const cachesPayload = await api.get(
        `repos/${repository}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(expectedKey)}&per_page=100`,
      );
      if (Array.isArray(cachesPayload?.actions_caches)) {
        const hasMainCache = cachesPayload.actions_caches.some(
          (entry) => entry?.key === expectedKey,
        );
        warmCache = !hasMainCache;
        checkedMainCache = true;
      }
    } catch {
      checkedMainCache = false;
    }
  }
  if (!checkedMainCache && pushBefore && pushBefore !== ZERO_SHA) {
    try {
      const [beforeFile, afterFile] = await Promise.all([
        api.get(
          `repos/${repository}/contents/pnpm-lock.yaml?ref=${encodeURIComponent(pushBefore)}`,
        ),
        api.get(`repos/${repository}/contents/pnpm-lock.yaml?ref=${encodeURIComponent(githubSha)}`),
      ]);
      if (beforeFile?.sha && afterFile?.sha && beforeFile.sha === afterFile.sha) {
        warmCache = false;
      }
    } catch {
      warmCache = true;
    }
  }

  // Independently keep the main-scoped Windows computer-use native helper
  // cache warm whenever no cache matching the current source-hash prefix exists
  // on main (first rollout, C++ source changes, or cache eviction).
  let warmWindowsNativeCache = false;
  if (windowsNativeCacheKeyPrefix) {
    try {
      const nativeCachesPayload = await api.get(
        `repos/${repository}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(windowsNativeCacheKeyPrefix)}&per_page=100`,
      );
      if (Array.isArray(nativeCachesPayload?.actions_caches)) {
        const hasMainNativeCache = nativeCachesPayload.actions_caches.some(
          (entry) =>
            typeof entry?.key === "string" && entry.key.startsWith(windowsNativeCacheKeyPrefix),
        );
        warmWindowsNativeCache = !hasMainNativeCache;
      } else {
        warmWindowsNativeCache = true;
      }
    } catch {
      warmWindowsNativeCache = true;
    }
  }

  // One web install warms both caches. Either can be evicted independently.
  let warmWebCaches = false;
  for (const key of webCacheKeys) {
    try {
      const payload = await api.get(
        `repos/${repository}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(key)}&per_page=100`,
      );
      if (payload?.actions_caches?.some((entry) => entry?.key === key)) continue;
    } catch {
      // Let the job check for an exact hit if the caches API is unavailable.
    }
    warmWebCaches = true;
    break;
  }

  return {
    skipPushCi: true,
    reusePrVerdict: false,
    warmCache,
    warmWindowsNativeCache,
    warmWebCaches,
    reusedRunUrl: sanitizeRunUrl(newestRun.html_url, repository),
    reason: `merge_group run ${newestRun.id} already passed every required check on ${githubSha}; skipping duplicate push CI.`,
  };
}

async function evaluateMergeGroup({
  api,
  repository,
  githubSha,
  mergeGroupHeadRef,
  mergeGroupBaseRef,
  mergeGroupBaseSha,
  nowMs,
}) {
  const failOpen = (reason) => ({
    skipPushCi: false,
    reusePrVerdict: false,
    warmCache: false,
    reusedRunUrl: "",
    reason,
  });

  if (mergeGroupBaseRef !== "refs/heads/main") {
    return failOpen(
      `merge_group base ref ${mergeGroupBaseRef} is not refs/heads/main; running full CI.`,
    );
  }
  if (!mergeGroupBaseSha || !HEX_SHA_RE.test(mergeGroupBaseSha)) {
    return failOpen("merge_group base SHA missing or invalid; running full CI.");
  }

  const headBranch = stripRefsHeads(mergeGroupHeadRef);
  const prMatch = MERGE_QUEUE_SINGLE_PR_RE.exec(headBranch);
  if (!prMatch?.[1]) {
    return failOpen(
      `merge_group head ref ${headBranch} is not a single-PR main queue branch; running full CI.`,
    );
  }
  const prNumber = Number(prMatch[1]);

  const pr = await api.get(`repos/${repository}/pulls/${prNumber}`);
  if (pr?.base?.ref !== "main") {
    return failOpen(`PR #${prNumber} does not target main; running full CI.`);
  }
  if (pr?.head?.repo?.full_name !== repository) {
    return failOpen(`PR #${prNumber} is from a fork; running full CI in merge_group.`);
  }
  const prHeadSha = pr?.head?.sha;
  const prHeadRef = pr?.head?.ref;
  const prCreatedMs = Date.parse(pr?.created_at ?? "");
  if (!prHeadSha || !HEX_SHA_RE.test(prHeadSha) || !prHeadRef || !Number.isFinite(prCreatedMs)) {
    return failOpen(`PR #${prNumber} metadata is incomplete; running full CI.`);
  }

  // 1. Refuse reuse if the queued commit modifies the CI workflow or precheck
  //    script relative to the trusted queue base.
  const trustedFilesUnchanged = await areFilesIdenticalAtRefs({
    api,
    repository,
    paths: TRUSTED_CI_FILES,
    baseRef: mergeGroupBaseSha,
    headRef: githubSha,
  });
  if (!trustedFilesUnchanged) {
    return failOpen(
      `PR #${prNumber} modifies trusted CI files (${TRUSTED_CI_FILES.join(", ")}); running full CI.`,
    );
  }

  // 2. Compare with the PR's tested merge tree. The branch alone may lack
  //    changes that were already on main when the PR ran.
  const queuedCommit = await api.get(
    `repos/${repository}/git/commits/${encodeURIComponent(githubSha)}`,
  );
  const queuedTree = queuedCommit?.tree?.sha;
  if (typeof queuedTree !== "string" || !HEX_SHA_RE.test(queuedTree)) {
    return failOpen(`Queued commit ${githubSha} has no readable tree; running full CI.`);
  }

  // 3. Require prHeadSha to be associated with only this main-targeting PR so a
  //    concurrent PR against another base branch cannot introduce ambiguity.
  const pullsForHead = await api.paginate(
    `repos/${repository}/commits/${encodeURIComponent(prHeadSha)}/pulls?per_page=100`,
    (page) => (Array.isArray(page) ? page : []),
  );
  if (
    pullsForHead.length !== 1 ||
    pullsForHead[0]?.number !== prNumber ||
    pullsForHead[0]?.base?.ref !== "main"
  ) {
    return failOpen(
      `PR #${prNumber} head ${prHeadSha} is not uniquely associated with PR #${prNumber} targeting main; running full CI.`,
    );
  }

  // 4. Find the newest non-cancelled pull_request CI run for this PR head SHA,
  //    ordered strictly by original created_at (never run_started_at).
  const runsPayload = await api.get(
    `repos/${repository}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${encodeURIComponent(prHeadSha)}&per_page=20`,
  );
  const matchingPrRuns = (runsPayload.workflow_runs ?? []).filter(
    (run) =>
      run.path === CI_WORKFLOW_PATH &&
      run.head_branch === prHeadRef &&
      run.head_repository?.full_name === repository,
  );
  const newestRun = pickNewestNonCancelledRun(matchingPrRuns);
  if (!newestRun || newestRun.status !== "completed" || newestRun.conclusion !== "success") {
    return failOpen(
      `PR #${prNumber} (${prHeadSha}) has no newest passing pull_request CI run; running full CI.`,
    );
  }

  // 5. Require the reused PR run's original creation time to be within 24 hours
  //    and not earlier than PR creation.
  const runCreatedMs = Date.parse(newestRun.created_at ?? "");
  if (
    !Number.isFinite(runCreatedMs) ||
    nowMs - runCreatedMs > MAX_PR_VERDICT_AGE_MS ||
    runCreatedMs > nowMs + CLOCK_SKEW_MARGIN_MS ||
    runCreatedMs < prCreatedMs - CLOCK_SKEW_MARGIN_MS
  ) {
    return failOpen(
      `PR #${prNumber} run ${newestRun.id} is outside the valid freshness window; running full CI.`,
    );
  }

  // 6. Reject if the PR's base branch was retargeted at or after original run creation.
  const events = await api.paginate(
    `repos/${repository}/issues/${prNumber}/events?per_page=100`,
    (page) => (Array.isArray(page) ? page : []),
  );
  const retargetedAfterRun = events.some((event) => {
    if (event.event !== "base_ref_changed") return false;
    const eventMs = Date.parse(event.created_at ?? "");
    return !Number.isFinite(eventMs) || eventMs >= runCreatedMs - CLOCK_SKEW_MARGIN_MS;
  });
  if (retargetedAfterRun) {
    return failOpen(
      `PR #${prNumber} changed its base branch after run ${newestRun.id} was created; running full CI.`,
    );
  }

  // 7. Bind the PR run to its GitHub-provided refs/pull/<N>/merge commit.
  //    Only an exact match of both parents and the tree can reuse all jobs.
  const testedMergeSha = extractVerifiedPrMergeSha(newestRun, repository, prNumber);
  if (!testedMergeSha) {
    return failOpen(
      `PR #${prNumber} run ${newestRun.id} lacks verified refs/pull/${prNumber}/merge provenance; running full CI.`,
    );
  }
  const testedMergeCommit = await api.get(
    `repos/${repository}/git/commits/${encodeURIComponent(testedMergeSha)}`,
  );
  const testedMergeTree = testedMergeCommit?.tree?.sha;
  const testedParents = Array.isArray(testedMergeCommit?.parents) ? testedMergeCommit.parents : [];
  const testedBase = testedParents[0]?.sha;
  if (
    testedParents.length !== 2 ||
    !HEX_SHA_RE.test(testedBase) ||
    !HEX_SHA_RE.test(testedMergeTree) ||
    testedParents[1]?.sha !== prHeadSha
  ) {
    return failOpen(
      `PR #${prNumber} run ${newestRun.id} has an invalid merge commit. Running full CI.`,
    );
  }
  const mergeMatches = testedBase === mergeGroupBaseSha && testedMergeTree === queuedTree;
  let reusedApps = [];
  if (!mergeMatches) {
    if (testedBase !== mergeGroupBaseSha && testedMergeTree !== queuedTree) {
      reusedApps = await unchangedTestApps(api, repository, testedMergeTree, queuedTree);
    }
    if (reusedApps.length === 0) {
      return failOpen(
        `PR #${prNumber} run ${newestRun.id} merge commit ${testedMergeSha} does not match base ${mergeGroupBaseSha}, head ${prHeadSha}, and tree ${queuedTree}; running full CI.`,
      );
    }
    // Only accept advancement of main. Use compare for ancestry alone.
    const comparison = await api.get(
      `repos/${repository}/compare/${testedBase}...${mergeGroupBaseSha}?per_page=1`,
    );
    if (comparison.status !== "ahead" || comparison.merge_base_commit?.sha !== testedBase) {
      return failOpen(`PR #${prNumber} tested a different base history. Running full CI.`);
    }
  }

  // 8. Verify every required check job completed with conclusion=success in the latest attempt.
  const jobs = await api.paginate(
    `repos/${repository}/actions/runs/${newestRun.id}/jobs?filter=latest&per_page=100`,
    (page) => page.jobs ?? [],
  );
  if (!allRequiredJobsPassed(jobs)) {
    return failOpen(
      `PR #${prNumber} run ${newestRun.id} did not pass every required check; running full CI.`,
    );
  }

  const reusedRunUrl = sanitizeRunUrl(newestRun.html_url, repository);
  if (!reusedRunUrl) {
    return failOpen(`PR #${prNumber} run ${newestRun.id} has no valid run URL. Running full CI.`);
  }
  return {
    skipPushCi: false,
    reusePrVerdict: mergeMatches,
    reusedApps,
    warmCache: false,
    reusedRunUrl,
    reason: mergeMatches
      ? `Reusing passing pull_request run ${newestRun.id} for PR #${prNumber} (verified merge ${testedMergeSha}, tree ${queuedTree} on base ${mergeGroupBaseSha}).`
      : `Reusing only ${reusedApps.join(", ")} tests from PR #${prNumber} run ${newestRun.id}. Merge ${testedMergeSha} and queue ${githubSha} have identical inputs for these tests.`,
  };
}

/**
 * Evaluates whether push or merge_group CI can safely reuse a prior green verdict.
 * Always fails open (returns skipPushCi=false, reusePrVerdict=false) on any unexpected error.
 */
export async function evaluatePrecheck(input) {
  const {
    api,
    eventName,
    repository,
    githubRef = "",
    githubSha,
    pushBefore = "",
    pnpmCacheKeyPrefix = "",
    pnpmLockHash = "",
    windowsNativeCacheKeyPrefix = "",
    webCacheKeys = [],
    mergeGroupHeadRef = "",
    mergeGroupBaseRef = "",
    mergeGroupBaseSha = "",
    nowMs = Date.now(),
  } = input;

  try {
    if (eventName === "push") {
      return await evaluatePush({
        api,
        repository,
        githubRef,
        githubSha,
        pushBefore,
        pnpmCacheKeyPrefix,
        pnpmLockHash,
        windowsNativeCacheKeyPrefix,
        webCacheKeys,
      });
    }
    if (eventName === "merge_group") {
      return {
        warmWindowsNativeCache: false,
        warmWebCaches: false,
        ...(await evaluateMergeGroup({
          api,
          repository,
          githubSha,
          mergeGroupHeadRef,
          mergeGroupBaseRef,
          mergeGroupBaseSha,
          nowMs,
        })),
      };
    }
    return {
      skipPushCi: false,
      reusePrVerdict: false,
      warmCache: false,
      warmWindowsNativeCache: false,
      warmWebCaches: false,
      reusedRunUrl: "",
      reason: `Event ${eventName} runs full CI.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      skipPushCi: false,
      reusePrVerdict: false,
      warmCache: false,
      warmWindowsNativeCache: false,
      warmWebCaches: false,
      reusedRunUrl: "",
      reason: `Precheck failed open due to error (${message}); running full CI.`,
    };
  }
}

function writeOutputs(result) {
  const outputPath = process.env.GITHUB_OUTPUT;
  const safeUrl = String(result.reusedRunUrl ?? "").replace(/[\r\n]/g, "");
  const lines = [
    `skip_push_ci=${result.skipPushCi ? "true" : "false"}`,
    `reuse_pr_verdict=${result.reusePrVerdict ? "true" : "false"}`,
    ...TEST_APPS.map(
      (app) => `reuse_${app}_tests=${result.reusedApps?.includes(app) ? "true" : "false"}`,
    ),
    `warm_cache=${result.warmCache ? "true" : "false"}`,
    `warm_windows_native_cache=${result.warmWindowsNativeCache ? "true" : "false"}`,
    `warm_web_caches=${result.warmWebCaches ? "true" : "false"}`,
    `reused_run_url=${safeUrl}`,
  ];
  if (outputPath) {
    appendFileSync(outputPath, `${lines.join("\n")}\n`);
  }
}

async function main() {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? "";
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const githubRef = process.env.GITHUB_REF ?? "";
  const githubSha = process.env.GITHUB_SHA ?? "";
  const pushBefore = process.env.BEFORE ?? "";
  const pnpmCacheKeyPrefix = process.env.PNPM_CACHE_KEY_PREFIX ?? "";
  const pnpmLockHash = process.env.PNPM_LOCK_HASH ?? "";
  const windowsNativeCacheKeyPrefix = process.env.WINDOWS_NATIVE_CACHE_KEY_PREFIX ?? "";
  const webCacheKeys = [process.env.WEB_STORE_CACHE_KEY, process.env.WEB_RC_CACHE_KEY].filter(
    Boolean,
  );
  const mergeGroupHeadRef = process.env.MERGE_GROUP_HEAD_REF ?? "";
  const mergeGroupBaseRef = process.env.MERGE_GROUP_BASE_REF ?? "";
  const mergeGroupBaseSha = process.env.MERGE_GROUP_BASE_SHA ?? "";

  if (!token || !repository || !githubSha) {
    const fallback = {
      skipPushCi: false,
      reusePrVerdict: false,
      warmCache: false,
      warmWindowsNativeCache: false,
      warmWebCaches: false,
      reusedRunUrl: "",
      reason: "Missing GitHub environment context; failing open and running full CI.",
    };
    console.log(fallback.reason);
    writeOutputs(fallback);
    return;
  }

  const api = createGitHubApi({ token });
  const result = await evaluatePrecheck({
    api,
    eventName,
    repository,
    githubRef,
    githubSha,
    pushBefore,
    pnpmCacheKeyPrefix,
    pnpmLockHash,
    windowsNativeCacheKeyPrefix,
    webCacheKeys,
    mergeGroupHeadRef,
    mergeGroupBaseRef,
    mergeGroupBaseSha,
  });

  console.log(result.reason);
  writeOutputs(result);
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  await main();
}
