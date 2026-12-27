// @effect-diagnostics nodeBuiltinImport:off - a maintenance script with no Effect
// runtime; it shells out to gh and reads and writes files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

// @ts-expect-error The CI precheck also runs directly under Node without dependencies.
import { unchangedTestApps } from "./ci-precheck.mjs";

/**
 * Rewrites a sharded suite's weights (see scripts/lib/test-shards.ts) from the
 * per-file timings its CI shards uploaded. Reads the newest three green CI runs
 * on main (or the run ids given after the suite) and keeps each file's median,
 * since one file's time can swing by a third between runs; files missing from
 * the newest run are dropped. Local runs make poor weights: the server's
 * git-heavy files run several times slower on a Mac than on CI's Linux
 * runners. Needs a signed-in `gh`.
 *
 * Run with `node --run test:shard-weights -- <server|browser> [run-id ...]`.
 */

const SUITES = {
  server: { artifacts: "server-test-timings-*", weights: "apps/server/vitest.shard-weights.json" },
  browser: {
    artifacts: "browser-test-timings-*",
    weights: "apps/web/vitest.browser.shard-weights.json",
  },
} as const;
const TIMINGS_FILE = "test-timings.json";
const RUNS_TO_READ = 3;

const suiteName = process.argv[2];
if (suiteName !== "server" && suiteName !== "browser") {
  throw new Error("Usage: node --run test:shard-weights -- <server|browser> [run-id ...]");
}
const suite = SUITES[suiteName];
const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));

const gh = (args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("gh", args, { cwd: repoRoot, encoding: "utf8" }).trim();

const CANDIDATE_RUNS_PER_EVENT = 15;

type ListedRun = {
  readonly databaseId: number;
  readonly createdAt: string;
  readonly headSha: string;
  readonly headBranch: string;
};

type CommitPullRequest = {
  readonly number: number;
  readonly merged_at: string | null;
  readonly base?: { readonly ref?: string };
  readonly head?: { readonly sha?: string };
};

type WorkflowRunApiItem = {
  readonly id: number;
  readonly created_at: string;
  readonly referenced_workflows?: ReadonlyArray<{
    readonly ref?: string;
    readonly sha?: string;
  }>;
};

type CommitCandidate = {
  readonly sampleKey: string;
  timestampMs: number;
  readonly mainRuns: Array<ListedRun>;
};

const isOnOriginMain = (sha: string): boolean => {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["merge-base", "--is-ancestor", sha, "origin/main"],
    {
      cwd: repoRoot,
      stdio: "ignore",
    },
  );
  return result.status === 0;
};

const getLocalTreeSha = (sha: string): string | null => {
  const result = NodeChildProcess.spawnSync("git", ["rev-parse", `${sha}^{tree}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : null;
};

const getRemoteTreeSha = (sha: string): string | null => {
  try {
    const commit = JSON.parse(gh(["api", `repos/:owner/:repo/git/commits/${sha}`])) as {
      readonly tree?: { readonly sha?: string };
    };
    return commit.tree?.sha ?? null;
  } catch {
    return null;
  }
};

async function matchesSuite(mergeSha: string, landedTree: string): Promise<boolean> {
  const testedTree = getRemoteTreeSha(mergeSha);
  if (!testedTree) return false;
  if (testedTree === landedTree) return true;
  try {
    const api = { get: (path: string) => JSON.parse(gh(["api", path])) as unknown };
    const apps: string[] = await unchangedTestApps(api, ":owner/:repo", testedTree, landedTree);
    return apps.includes(suiteName === "browser" ? "web" : "server");
  } catch {
    // If GitHub cannot verify the checkout, try the next sample.
    return false;
  }
}

const listRuns = (extraArgs: ReadonlyArray<string>, limit = CANDIDATE_RUNS_PER_EVENT) =>
  JSON.parse(
    gh([
      "run",
      "list",
      "--workflow=ci.yml",
      "--status=success",
      `--limit=${limit}`,
      "--json=databaseId,createdAt,headSha,headBranch",
      ...extraArgs,
    ]),
  ) as ReadonlyArray<ListedRun>;

const tryReadTimingsFromRun = (
  downloadDir: string,
  runId: string,
  strict: boolean,
): Map<string, number> | null => {
  const runDir = NodePath.join(downloadDir, runId);
  try {
    gh(["run", "download", runId, `--pattern=${suite.artifacts}`, `--dir=${runDir}`]);
  } catch (error) {
    // Skipped push/merge_group runs upload no timings artifacts; keep scanning
    // unless the caller explicitly asked for this run id.
    if (strict) {
      throw error;
    }
    return null;
  }
  const reports = NodeFS.readdirSync(runDir, { recursive: true, encoding: "utf8" }).filter(
    (entry) => NodePath.basename(entry) === TIMINGS_FILE,
  );
  if (reports.length === 0) {
    if (strict) {
      throw new Error(`CI run ${runId} has no ${suiteName} test timings.`);
    }
    return null;
  }
  const timings = new Map<string, number>();
  for (const entry of reports) {
    const report: Record<string, number> = JSON.parse(
      NodeFS.readFileSync(NodePath.join(runDir, entry), "utf8"),
    );
    for (const [file, seconds] of Object.entries(report)) timings.set(file, seconds);
  }
  console.log(`Read ${reports.length} shard reports from CI run ${runId}.`);
  return timings;
};

const givenRunIds = process.argv.slice(3);
const downloadDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "threadlines-shard-weights-"),
);
// One map of file -> seconds per run, newest run first.
const runs: Array<Map<string, number>> = [];
try {
  if (givenRunIds.length > 0) {
    for (const runId of givenRunIds) {
      const timings = tryReadTimingsFromRun(downloadDir, runId, true);
      if (timings) runs.push(timings);
    }
  } else {
    // Fetch origin/main so we only sample commits that actually landed on main
    // (ignoring green queue runs that were later dequeued).
    NodeChildProcess.execFileSync("git", ["fetch", "--quiet", "origin", "main"], { cwd: repoRoot });

    const byMainCommit = new Map<string, CommitCandidate>();
    const upsertCommit = (sampleKey: string, timestampMs: number): CommitCandidate => {
      const existing = byMainCommit.get(sampleKey);
      if (existing) {
        existing.timestampMs = Math.max(existing.timestampMs, timestampMs);
        return existing;
      }
      const created: CommitCandidate = { sampleKey, timestampMs, mainRuns: [] };
      byMainCommit.set(sampleKey, created);
      return created;
    };

    // Query merge_group and main push separately so PR runs never crowd them out.
    for (const run of listRuns(["--event=merge_group"])) {
      if (!run.headBranch.startsWith("gh-readonly-queue/main/") || !isOnOriginMain(run.headSha)) {
        continue;
      }
      upsertCommit(run.headSha, Date.parse(run.createdAt)).mainRuns.push(run);
    }
    for (const run of listRuns(["--branch=main", "--event=push"])) {
      upsertCommit(run.headSha, Date.parse(run.createdAt)).mainRuns.push(run);
    }

    const orderedCommits = [...byMainCommit.values()].toSorted(
      (a, b) => b.timestampMs - a.timestampMs,
    );
    if (orderedCommits.length === 0) {
      throw new Error(
        "Found no green CI run on main or landed merge_group to read test timings from.",
      );
    }

    for (const commit of orderedCommits) {
      if (runs.length >= RUNS_TO_READ) {
        break;
      }
      let timings: Map<string, number> | null = null;
      const orderedMainRuns = commit.mainRuns.toSorted(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
      );
      for (const run of orderedMainRuns) {
        timings = tryReadTimingsFromRun(downloadDir, String(run.databaseId), false);
        if (timings) break;
      }
      if (!timings) {
        // The queue can reuse all checks or just this suite. Read the merged
        // PR's timings only if its tested merge had the same suite inputs.
        const landedTreeSha = getLocalTreeSha(commit.sampleKey);
        const commitPulls = JSON.parse(
          gh(["api", `repos/:owner/:repo/commits/${commit.sampleKey}/pulls`]),
        ) as ReadonlyArray<CommitPullRequest>;
        const mergedMainPrs = commitPulls.filter(
          (pr) =>
            pr.merged_at !== null &&
            pr.base?.ref === "main" &&
            typeof pr.head?.sha === "string" &&
            pr.head.sha.length > 0,
        );
        for (const pr of mergedMainPrs) {
          const payload = JSON.parse(
            gh([
              "api",
              `repos/:owner/:repo/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${encodeURIComponent(pr.head!.sha!)}&status=success&per_page=10`,
            ]),
          ) as { readonly workflow_runs?: ReadonlyArray<WorkflowRunApiItem> };
          const expectedRef = `refs/pull/${pr.number}/merge`;
          const newestFirst = (payload.workflow_runs ?? []).toSorted(
            (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
          );
          for (const run of newestFirst) {
            const mergeSha = run.referenced_workflows?.find((w) => w.ref === expectedRef)?.sha;
            if (!mergeSha || !landedTreeSha || !(await matchesSuite(mergeSha, landedTreeSha)))
              continue;
            timings = tryReadTimingsFromRun(downloadDir, String(run.id), false);
            if (timings) break;
          }
          if (timings) break;
        }
      }
      if (timings) {
        runs.push(timings);
      }
    }
  }
} finally {
  NodeFS.rmSync(downloadDir, { recursive: true, force: true });
}
if (runs.length === 0) {
  throw new Error(`Found no green CI run with ${suiteName} test timings.`);
}

const median = (values: ReadonlyArray<number>): number => {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  const value =
    ordered.length % 2 === 1 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2;
  return Math.round(value * 10) / 10;
};
const [newest, ...older] = runs;
const sorted = [...newest!.keys()].toSorted().map((file) => {
  const samples = [newest!.get(file)!, ...older.flatMap((run) => run.get(file) ?? [])];
  return [file, median(samples)] as const;
});
NodeFS.writeFileSync(
  NodePath.join(repoRoot, suite.weights),
  `${JSON.stringify(Object.fromEntries(sorted), null, 2)}\n`,
);
console.log(`Recorded ${sorted.length} files in ${suite.weights}.`);
