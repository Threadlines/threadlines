import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "vite-plus/test";
import { parse } from "yaml";

import {
  CI_WORKFLOW_PATH,
  evaluatePrecheck,
  MAX_PR_VERDICT_AGE_MS,
  REFERENCED_DEPLOY_WORKFLOW_PATH,
  REQUIRED_CI_CHECKS,
  TEST_APPS,
  // @ts-expect-error plain ESM script executed directly by system node on ubuntu-latest
} from "./ci-precheck.mjs";
import { DEFAULT_REQUIRED_CHECKS } from "./verify-release-ci.ts";

const REPO = "Threadlines/threadlines";
const BASE_SHA = "044eea76562aacf22c319ef351077d9d73ed33a8";
const PR_HEAD_SHA = "a4129678cb41cd6f299b798e5c8a79a337b694cc";
const QUEUED_SHA = "cca7ef3ac2c11992ce07266aa21a34763227afe4";
const PR_MERGE_SHA = "07ce5ffd1f3a2e27ab75321f184af8ef402319e2";
const TREE_SHA = "f28b14bd34121b043a50969206c7b38350b0fb67";
const CI_YML_BLOB_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SETUP_VP_ACTION_BLOB_SHA = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const PRECHECK_BLOB_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PNPM_CACHE_KEY_PREFIX = "pnpm-store-v1-Linux-X64-";
const PNPM_LOCK_HASH = "75d1d6651e645ef41e83e2923d444e12735d7ac327f9d75ec84d59ac42d3b96a";
const NOW_MS = Date.parse("2026-12-04T08:00:00Z");

const passingJobs = () =>
  REQUIRED_CI_CHECKS.map((name: string) => ({
    name,
    status: "completed",
    conclusion: "success",
  }));

const healthyReferencedWorkflows = (
  prNumber = 1202,
  mergeSha = PR_MERGE_SHA,
  path = `${REPO}/${REFERENCED_DEPLOY_WORKFLOW_PATH}@${mergeSha}`,
) => [{ ref: `refs/pull/${prNumber}/merge`, sha: mergeSha, path }];

function makeStubApi(routes: Record<string, unknown>) {
  return {
    async get(path: string) {
      if (!(path in routes)) {
        throw new Error(`Unexpected GET ${path}`);
      }
      const value = routes[path];
      if (value instanceof Error) throw value;
      return value;
    },
    async paginate(path: string, extract: (page: unknown) => unknown[]) {
      const value = await this.get(path);
      return extract(value);
    },
  };
}

function makeHealthyMergeGroupRoutes(overrides: Record<string, unknown> = {}) {
  return {
    [`repos/${REPO}/pulls/1202`]: {
      created_at: "2026-12-04T07:39:10Z",
      base: { ref: "main" },
      head: { ref: "chore/agent-guidance-audit", sha: PR_HEAD_SHA, repo: { full_name: REPO } },
    },
    [`repos/${REPO}/contents/.github/workflows/ci.yml?ref=${BASE_SHA}`]: {
      type: "file",
      sha: CI_YML_BLOB_SHA,
    },
    [`repos/${REPO}/contents/.github/workflows/ci.yml?ref=${QUEUED_SHA}`]: {
      type: "file",
      sha: CI_YML_BLOB_SHA,
    },
    [`repos/${REPO}/contents/.github/actions/setup-vp/action.yml?ref=${BASE_SHA}`]: {
      type: "file",
      sha: SETUP_VP_ACTION_BLOB_SHA,
    },
    [`repos/${REPO}/contents/.github/actions/setup-vp/action.yml?ref=${QUEUED_SHA}`]: {
      type: "file",
      sha: SETUP_VP_ACTION_BLOB_SHA,
    },
    [`repos/${REPO}/contents/scripts/ci-precheck.mjs?ref=${BASE_SHA}`]: {
      type: "file",
      sha: PRECHECK_BLOB_SHA,
    },
    [`repos/${REPO}/contents/scripts/ci-precheck.mjs?ref=${QUEUED_SHA}`]: {
      type: "file",
      sha: PRECHECK_BLOB_SHA,
    },
    [`repos/${REPO}/git/commits/${QUEUED_SHA}`]: { tree: { sha: TREE_SHA } },
    [`repos/${REPO}/commits/${PR_HEAD_SHA}/pulls?per_page=100`]: [
      { number: 1202, base: { ref: "main" } },
    ],
    [`repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${PR_HEAD_SHA}&per_page=20`]:
      {
        workflow_runs: [
          {
            id: 47290946433,
            path: CI_WORKFLOW_PATH,
            status: "completed",
            conclusion: "success",
            head_branch: "chore/agent-guidance-audit",
            head_repository: { full_name: REPO },
            created_at: "2026-12-04T07:40:00Z",
            run_started_at: "2026-12-04T07:40:00Z",
            html_url: "https://github.com/Threadlines/threadlines/actions/runs/47290946433",
            referenced_workflows: healthyReferencedWorkflows(),
          },
        ],
      },
    [`repos/${REPO}/issues/1202/events?per_page=100`]: [],
    [`repos/${REPO}/git/commits/${PR_MERGE_SHA}`]: {
      sha: PR_MERGE_SHA,
      tree: { sha: TREE_SHA },
      parents: [{ sha: BASE_SHA }, { sha: PR_HEAD_SHA }],
    },
    [`repos/${REPO}/actions/runs/47290946433/jobs?filter=latest&per_page=100`]: {
      jobs: passingJobs(),
    },
    ...overrides,
  };
}

const baseMergeGroupInput = () => ({
  eventName: "merge_group",
  repository: REPO,
  githubSha: QUEUED_SHA,
  mergeGroupHeadRef: `refs/heads/gh-readonly-queue/main/pr-1202-${BASE_SHA}`,
  mergeGroupBaseRef: "refs/heads/main",
  mergeGroupBaseSha: BASE_SHA,
  nowMs: NOW_MS,
});

// Model a PR that ran before main advanced. Give both trees identical configs
// and shared code, but different src trees for the named apps.
const previousBase = "1".repeat(40);
const priorTree = "2".repeat(40);
const treeRoute = (sha: string) => `repos/${REPO}/git/trees/${sha}`;
const ancestryRoute = `repos/${REPO}/compare/${previousBase}...${BASE_SHA}?per_page=1`;
const treeId = (name: string) => Buffer.from(name).toString("hex").padEnd(40, "0");
const directory = (path: string, sha: string) => ({ path, sha, type: "tree", mode: "040000" });
const manifest = { path: "package.json", sha: "f".repeat(40), type: "blob", mode: "100644" };

function advancedMainRoutes(changed: readonly string[], overrides: Record<string, unknown> = {}) {
  const trees: Record<string, unknown> = {};
  const tree = (sha: string, entries: ReturnType<typeof directory>[]) => {
    trees[treeRoute(sha)] = { sha, tree: entries, truncated: false };
    return sha;
  };
  for (const [version, root] of [priorTree, TREE_SHA].entries()) {
    const apps = ["desktop", "server", "web"].map((app) => {
      const id = changed.includes(app) && version ? `${app}-new` : app;
      return directory(app, tree(treeId(id), [manifest, directory("src", treeId(`${id}/src`))]));
    });
    tree(root, [directory("apps", tree(treeId(`apps-${version}`), apps)), manifest]);
  }
  return makeHealthyMergeGroupRoutes({
    [`repos/${REPO}/git/commits/${PR_MERGE_SHA}`]: {
      sha: PR_MERGE_SHA,
      tree: { sha: priorTree },
      parents: [{ sha: previousBase }, { sha: PR_HEAD_SHA }],
    },
    [ancestryRoute]: { status: "ahead", merge_base_commit: { sha: previousBase } },
    ...trees,
    ...overrides,
  });
}

describe("ci-precheck", () => {
  it("keeps REQUIRED_CI_CHECKS synced with DEFAULT_REQUIRED_CHECKS in verify-release-ci.ts", () => {
    assert.deepEqual(REQUIRED_CI_CHECKS, DEFAULT_REQUIRED_CHECKS);
  });

  it("only reuses app tests that omit the other apps' source from both checkouts", () => {
    const workflow = new URL("../.github/workflows/ci.yml", import.meta.url);
    const { jobs } = parse(readFileSync(workflow, "utf8")) as {
      jobs: Record<
        string,
        {
          env?: { TEST_APP?: string };
          steps?: { id?: string; if?: string; with?: Record<string, string | boolean> }[];
        }
      >;
    };
    const appJobs = Object.entries(jobs).filter(([, job]) =>
      job.steps?.some((step) => step.if?.includes("reuse_{0}_tests")),
    );
    assert.deepEqual(Object.fromEntries(appJobs.map(([name, job]) => [name, job.env?.TEST_APP])), {
      server_test: "server",
      browser: "web",
      windows_test: "${{ matrix.scope }}",
    });
    for (const [, job] of appJobs) {
      const [reuse, checkout, ...steps] = job.steps!;
      assert.equal(reuse?.id, "reuse");
      assert.include(
        reuse?.if,
        "github.event_name == 'merge_group' && needs.precheck.result == 'success'",
      );
      assert.equal(checkout?.with?.["sparse-checkout-cone-mode"], false);
      const patterns = String(checkout?.with?.["sparse-checkout"]).trim().split("\n");
      const apps: string[] = TEST_APPS;
      assert.deepEqual(
        patterns.filter((line) => line.includes("/src/")),
        apps.map((app) => {
          const others = apps
            .filter((other) => other !== app)
            .map((other) => `env.TEST_APP == '${other}'`);
          return `\${{ (${others.join(" || ")}) && '!/apps/${app}/src/' || '' }}`;
        }),
      );
      for (const step of [checkout, ...steps]) {
        assert.match(
          step?.if ?? "",
          /steps\.reuse\.outcome != 'success'|github\.event_name != 'merge_group'/,
        );
      }
    }
  });

  it("reuses a fresh passing pull_request run on merge_group when workflow, tree, parents, and PR provenance match", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(makeHealthyMergeGroupRoutes()),
    });

    assert.equal(result.reusePrVerdict, true);
    assert.equal(result.skipPushCi, false);
    assert.equal(
      result.reusedRunUrl,
      "https://github.com/Threadlines/threadlines/actions/runs/47290946433",
    );
  });

  it("runs full CI on merge_group when .github/workflows/ci.yml changed", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/contents/.github/workflows/ci.yml?ref=${QUEUED_SHA}`]: {
            type: "file",
            sha: "cccccccccccccccccccccccccccccccccccccccc",
          },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("runs full CI on merge_group when scripts/ci-precheck.mjs changed", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/contents/scripts/ci-precheck.mjs?ref=${QUEUED_SHA}`]: {
            type: "file",
            sha: "dddddddddddddddddddddddddddddddddddddddd",
          },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("runs full CI on merge_group when .github/actions/setup-vp/action.yml changed", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/contents/.github/actions/setup-vp/action.yml?ref=${QUEUED_SHA}`]: {
            type: "file",
            sha: "ffffffffffffffffffffffffffffffffffffffff",
          },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("runs full CI on merge_group when the queued tree differs from the tree the PR run tested", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/git/commits/${QUEUED_SHA}`]: {
            tree: { sha: "9999999999999999999999999999999999999999" },
          },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("only reuses app tests whose entire checkout matches after main advances", async () => {
    for (const [changed, expected] of [
      [["web"], ["server", "desktop"]],
      [["server"], ["web", "desktop"]],
      [["web", "desktop"], ["server"]],
      [["web", "server", "desktop"], []],
    ] as const) {
      const result = await evaluatePrecheck({
        ...baseMergeGroupInput(),
        api: makeStubApi(advancedMainRoutes(changed)),
      });
      assert.isFalse(result.reusePrVerdict);
      assert.isFalse(result.skipPushCi);
      assert.deepEqual(result.reusedApps ?? [], expected);
    }
  });

  it("falls back to all checks on incomplete trees, changed inputs or missing PR proof", async () => {
    const jobs = passingJobs();
    const webTree = treeId("web-new");
    const src = directory("src", "d".repeat(40));
    const web = { sha: webTree, truncated: false, tree: [manifest, src] };
    for (const override of [
      { [treeRoute(webTree)]: { ...web, truncated: true } },
      { [treeRoute(webTree)]: { ...web, tree: [{ ...manifest, mode: "100755" }, src] } },
      {
        [treeRoute(webTree)]: {
          ...web,
          tree: [manifest, { ...src, type: "blob", mode: "120000" }],
        },
      },
      { [treeRoute(webTree)]: { ...web, tree: [manifest, src, directory("test", priorTree)] } },
      {
        [treeRoute(TREE_SHA)]: {
          sha: TREE_SHA,
          truncated: false,
          tree: [directory("apps", treeId("apps-1")), { ...manifest, sha: treeId("new-manifest") }],
        },
      },
      { [treeRoute(TREE_SHA)]: new Error("GitHub unavailable") },
      { [ancestryRoute]: { status: "diverged", merge_base_commit: { sha: previousBase } } },
      {
        [`repos/${REPO}/git/commits/${PR_MERGE_SHA}`]: {
          tree: { sha: priorTree },
          parents: [{ sha: previousBase }, { sha: BASE_SHA }],
        },
      },
      {
        [`repos/${REPO}/actions/runs/47290946433/jobs?filter=latest&per_page=100`]: {
          jobs: [
            ...jobs,
            { name: "Server Test (1/5)", status: "completed", conclusion: "failure" },
          ],
        },
      },
    ]) {
      const result = await evaluatePrecheck({
        ...baseMergeGroupInput(),
        api: makeStubApi(advancedMainRoutes(["web"], override)),
      });
      assert.isFalse(result.reusePrVerdict);
      assert.isEmpty(result.reusedApps ?? []);
      assert.isEmpty(result.reusedRunUrl);
    }
  });

  it("reuses the PR run when the PR branch is behind main but main has not moved since that run", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          // The branch alone lacks main's newer commits, so its own tree is not
          // the queued one. The merge commit its run tested is.
          [`repos/${REPO}/git/commits/${PR_HEAD_SHA}`]: {
            tree: { sha: "9999999999999999999999999999999999999999" },
          },
          [`repos/${REPO}/compare/${BASE_SHA}...${PR_HEAD_SHA}`]: {
            status: "diverged",
            behind_by: 1,
          },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, true);
  });

  it("runs full CI on merge_group when another PR shares the same head SHA", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/commits/${PR_HEAD_SHA}/pulls?per_page=100`]: [
            { number: 1202, base: { ref: "main" } },
            { number: 1203, base: { ref: "release/1.0" } },
          ],
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("runs full CI on merge_group for fork PRs", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/pulls/1202`]: {
            created_at: "2026-12-04T07:39:10Z",
            base: { ref: "main" },
            head: {
              ref: "chore/agent-guidance-audit",
              sha: PR_HEAD_SHA,
              repo: { full_name: "contributor/threadlines" },
            },
          },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("runs full CI on merge_group when a newer pull_request run failed even if an older passing run was rerun", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${PR_HEAD_SHA}&per_page=20`]:
            {
              workflow_runs: [
                {
                  id: 100,
                  path: CI_WORKFLOW_PATH,
                  status: "completed",
                  conclusion: "success",
                  head_branch: "chore/agent-guidance-audit",
                  head_repository: { full_name: REPO },
                  created_at: "2026-12-04T07:40:00Z",
                  run_started_at: "2026-12-04T07:55:00Z",
                  referenced_workflows: healthyReferencedWorkflows(),
                },
                {
                  id: 200,
                  path: CI_WORKFLOW_PATH,
                  status: "completed",
                  conclusion: "failure",
                  head_branch: "chore/agent-guidance-audit",
                  head_repository: { full_name: REPO },
                  created_at: "2026-12-04T07:45:00Z",
                  run_started_at: "2026-12-04T07:45:00Z",
                  referenced_workflows: healthyReferencedWorkflows(),
                },
              ],
            },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("ignores a newer cancelled pull_request run and reuses the passing run behind it", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${PR_HEAD_SHA}&per_page=20`]:
            {
              workflow_runs: [
                {
                  id: 47290946433,
                  path: CI_WORKFLOW_PATH,
                  status: "completed",
                  conclusion: "success",
                  head_branch: "chore/agent-guidance-audit",
                  head_repository: { full_name: REPO },
                  created_at: "2026-12-04T07:40:00Z",
                  run_started_at: "2026-12-04T07:40:00Z",
                  html_url: "https://github.com/Threadlines/threadlines/actions/runs/47290946433",
                  referenced_workflows: healthyReferencedWorkflows(),
                },
                {
                  id: 47290999999,
                  path: CI_WORKFLOW_PATH,
                  status: "completed",
                  conclusion: "cancelled",
                  head_branch: "chore/agent-guidance-audit",
                  head_repository: { full_name: REPO },
                  created_at: "2026-12-04T07:45:00Z",
                  run_started_at: "2026-12-04T07:45:00Z",
                  referenced_workflows: healthyReferencedWorkflows(),
                },
              ],
            },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, true);
  });

  it("runs full CI on merge_group when original run created_at is older than 24h even after a rerun", async () => {
    const staleCreatedAt = new Date(NOW_MS - MAX_PR_VERDICT_AGE_MS - 60_000).toISOString();
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/pulls/1202`]: {
            created_at: new Date(NOW_MS - MAX_PR_VERDICT_AGE_MS - 120_000).toISOString(),
            base: { ref: "main" },
            head: {
              ref: "chore/agent-guidance-audit",
              sha: PR_HEAD_SHA,
              repo: { full_name: REPO },
            },
          },
          [`repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${PR_HEAD_SHA}&per_page=20`]:
            {
              workflow_runs: [
                {
                  id: 47290946433,
                  path: CI_WORKFLOW_PATH,
                  status: "completed",
                  conclusion: "success",
                  head_branch: "chore/agent-guidance-audit",
                  head_repository: { full_name: REPO },
                  created_at: staleCreatedAt,
                  run_started_at: "2026-12-04T07:55:00Z",
                  referenced_workflows: healthyReferencedWorkflows(),
                },
              ],
            },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("runs full CI on merge_group when PR base branch changed after created_at even if rerun started later", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${PR_HEAD_SHA}&per_page=20`]:
            {
              workflow_runs: [
                {
                  id: 47290946433,
                  path: CI_WORKFLOW_PATH,
                  status: "completed",
                  conclusion: "success",
                  head_branch: "chore/agent-guidance-audit",
                  head_repository: { full_name: REPO },
                  created_at: "2026-12-04T07:40:00Z",
                  run_started_at: "2026-12-04T07:55:00Z",
                  html_url: "https://github.com/Threadlines/threadlines/actions/runs/47290946433",
                  referenced_workflows: healthyReferencedWorkflows(),
                },
              ],
            },
          [`repos/${REPO}/issues/1202/events?per_page=100`]: [
            { event: "base_ref_changed", created_at: "2026-12-04T07:45:00Z" },
          ],
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("rejects runs whose referenced_workflows provenance points to another PR, missing ref, or non-matching path", async () => {
    const cases = [
      [],
      healthyReferencedWorkflows(9999),
      healthyReferencedWorkflows(
        1202,
        PR_MERGE_SHA,
        `${REPO}/${REFERENCED_DEPLOY_WORKFLOW_PATH}@refs/pull/1202/merge`,
      ),
    ];

    for (const referencedWorkflows of cases) {
      const result = await evaluatePrecheck({
        ...baseMergeGroupInput(),
        api: makeStubApi(
          makeHealthyMergeGroupRoutes({
            [`repos/${REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${PR_HEAD_SHA}&per_page=20`]:
              {
                workflow_runs: [
                  {
                    id: 47290946433,
                    path: CI_WORKFLOW_PATH,
                    status: "completed",
                    conclusion: "success",
                    head_branch: "chore/agent-guidance-audit",
                    head_repository: { full_name: REPO },
                    created_at: "2026-12-04T07:40:00Z",
                    referenced_workflows: referencedWorkflows,
                  },
                ],
              },
          }),
        ),
      });
      assert.equal(result.reusePrVerdict, false);
    }
  });

  it("rejects runs whose verified merge commit had a different base parent or tree", async () => {
    const wrongBaseParent = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/git/commits/${PR_MERGE_SHA}`]: {
            sha: PR_MERGE_SHA,
            tree: { sha: TREE_SHA },
            parents: [{ sha: "1111111111111111111111111111111111111111" }, { sha: PR_HEAD_SHA }],
          },
        }),
      ),
    });
    assert.equal(wrongBaseParent.reusePrVerdict, false);

    const wrongTree = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/git/commits/${PR_MERGE_SHA}`]: {
            sha: PR_MERGE_SHA,
            tree: { sha: "8888888888888888888888888888888888888888" },
            parents: [{ sha: BASE_SHA }, { sha: PR_HEAD_SHA }],
          },
        }),
      ),
    });
    assert.equal(wrongTree.reusePrVerdict, false);
  });

  it("runs full CI on merge_group when any required job was skipped or missing", async () => {
    const missingSmoke = passingJobs().filter(
      (job: { name: string }) => job.name !== "Release Smoke",
    );
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi(
        makeHealthyMergeGroupRoutes({
          [`repos/${REPO}/actions/runs/47290946433/jobs?filter=latest&per_page=100`]: {
            jobs: missingSmoke,
          },
        }),
      ),
    });

    assert.equal(result.reusePrVerdict, false);
  });

  it("skips duplicate push CI on main when merge_group already passed every required check and tracks lockfile changes", async () => {
    const api = makeStubApi({
      [`repos/${REPO}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${QUEUED_SHA}&per_page=20`]:
        {
          workflow_runs: [
            {
              id: 47291728346,
              status: "completed",
              conclusion: "success",
              head_branch: `gh-readonly-queue/main/pr-1202-${BASE_SHA}`,
              created_at: "2026-12-04T07:45:00Z",
              html_url: "https://github.com/Threadlines/threadlines/actions/runs/47291728346",
            },
          ],
        },
      [`repos/${REPO}/actions/runs/47291728346/jobs?filter=latest&per_page=100`]: {
        jobs: passingJobs(),
      },
      [`repos/${REPO}/contents/pnpm-lock.yaml?ref=${BASE_SHA}`]: { sha: "lock-v1" },
      [`repos/${REPO}/contents/pnpm-lock.yaml?ref=${QUEUED_SHA}`]: { sha: "lock-v1" },
    });

    const unchanged = await evaluatePrecheck({
      api,
      eventName: "push",
      repository: REPO,
      githubRef: "refs/heads/main",
      githubSha: QUEUED_SHA,
      pushBefore: BASE_SHA,
      nowMs: NOW_MS,
    });
    assert.equal(unchanged.skipPushCi, true);
    assert.equal(unchanged.reusePrVerdict, false);
    assert.equal(unchanged.warmCache, false);

    const apiLockChanged = makeStubApi({
      [`repos/${REPO}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${QUEUED_SHA}&per_page=20`]:
        {
          workflow_runs: [
            {
              id: 47291728346,
              status: "completed",
              conclusion: "success",
              head_branch: `gh-readonly-queue/main/pr-1202-${BASE_SHA}`,
              created_at: "2026-12-04T07:45:00Z",
            },
          ],
        },
      [`repos/${REPO}/actions/runs/47291728346/jobs?filter=latest&per_page=100`]: {
        jobs: passingJobs(),
      },
      [`repos/${REPO}/contents/pnpm-lock.yaml?ref=${BASE_SHA}`]: { sha: "lock-v1" },
      [`repos/${REPO}/contents/pnpm-lock.yaml?ref=${QUEUED_SHA}`]: { sha: "lock-v2" },
    });
    const changed = await evaluatePrecheck({
      api: apiLockChanged,
      eventName: "push",
      repository: REPO,
      githubRef: "refs/heads/main",
      githubSha: QUEUED_SHA,
      pushBefore: BASE_SHA,
      nowMs: NOW_MS,
    });
    assert.equal(changed.skipPushCi, true);
    assert.equal(changed.warmCache, true);
  });

  it("checks whether the exact main pnpm cache key exists on skipped main pushes (handling rollout and eviction)", async () => {
    const expectedKey = `${PNPM_CACHE_KEY_PREFIX}${PNPM_LOCK_HASH}`;
    const basePushRoutes = {
      [`repos/${REPO}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${QUEUED_SHA}&per_page=20`]:
        {
          workflow_runs: [
            {
              id: 47291728346,
              status: "completed",
              conclusion: "success",
              head_branch: `gh-readonly-queue/main/pr-1202-${BASE_SHA}`,
              created_at: "2026-12-04T07:45:00Z",
              html_url: "https://github.com/Threadlines/threadlines/actions/runs/47291728346",
            },
          ],
        },
      [`repos/${REPO}/actions/runs/47291728346/jobs?filter=latest&per_page=100`]: {
        jobs: passingJobs(),
      },
    };

    const present = await evaluatePrecheck({
      api: makeStubApi({
        ...basePushRoutes,
        [`repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(expectedKey)}&per_page=100`]:
          {
            total_count: 1,
            actions_caches: [{ key: expectedKey }],
          },
      }),
      eventName: "push",
      repository: REPO,
      githubRef: "refs/heads/main",
      githubSha: QUEUED_SHA,
      pushBefore: BASE_SHA,
      pnpmCacheKeyPrefix: PNPM_CACHE_KEY_PREFIX,
      pnpmLockHash: PNPM_LOCK_HASH,
      nowMs: NOW_MS,
    });
    assert.equal(present.skipPushCi, true);
    assert.equal(present.warmCache, false);

    // Even if pnpm-lock.yaml did not change, a missing main cache (rollout or eviction) warms main.
    const missing = await evaluatePrecheck({
      api: makeStubApi({
        ...basePushRoutes,
        [`repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(expectedKey)}&per_page=100`]:
          {
            total_count: 0,
            actions_caches: [],
          },
      }),
      eventName: "push",
      repository: REPO,
      githubRef: "refs/heads/main",
      githubSha: QUEUED_SHA,
      pushBefore: BASE_SHA,
      pnpmCacheKeyPrefix: PNPM_CACHE_KEY_PREFIX,
      pnpmLockHash: PNPM_LOCK_HASH,
      nowMs: NOW_MS,
    });
    assert.equal(missing.skipPushCi, true);
    assert.equal(missing.warmCache, true);

    // If the caches API fails, fall back to the pnpm-lock.yaml blob SHA comparison.
    const apiFallback = await evaluatePrecheck({
      api: makeStubApi({
        ...basePushRoutes,
        [`repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(expectedKey)}&per_page=100`]:
          new Error("503 Service Unavailable"),
        [`repos/${REPO}/contents/pnpm-lock.yaml?ref=${BASE_SHA}`]: { sha: "lock-v1" },
        [`repos/${REPO}/contents/pnpm-lock.yaml?ref=${QUEUED_SHA}`]: { sha: "lock-v1" },
      }),
      eventName: "push",
      repository: REPO,
      githubRef: "refs/heads/main",
      githubSha: QUEUED_SHA,
      pushBefore: BASE_SHA,
      pnpmCacheKeyPrefix: PNPM_CACHE_KEY_PREFIX,
      pnpmLockHash: PNPM_LOCK_HASH,
      nowMs: NOW_MS,
    });
    assert.equal(apiFallback.skipPushCi, true);
    assert.equal(apiFallback.warmCache, false);
  });

  it("warms the Windows native helper cache independently of pnpm cache hits", async () => {
    const expectedPnpmKey = `${PNPM_CACHE_KEY_PREFIX}${PNPM_LOCK_HASH}`;
    const nativePrefix = "windows-computer-use-v1-0123456789abcdef-";
    const basePushRoutes = {
      [`repos/${REPO}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${QUEUED_SHA}&per_page=20`]:
        {
          workflow_runs: [
            {
              id: 47291728346,
              status: "completed",
              conclusion: "success",
              head_branch: `gh-readonly-queue/main/pr-1202-${BASE_SHA}`,
              created_at: "2026-12-04T07:45:00Z",
              html_url: "https://github.com/Threadlines/threadlines/actions/runs/47291728346",
            },
          ],
        },
      [`repos/${REPO}/actions/runs/47291728346/jobs?filter=latest&per_page=100`]: {
        jobs: passingJobs(),
      },
      [`repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(expectedPnpmKey)}&per_page=100`]:
        {
          total_count: 1,
          actions_caches: [{ key: expectedPnpmKey }],
        },
    };

    const missingNative = await evaluatePrecheck({
      api: makeStubApi({
        ...basePushRoutes,
        [`repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(nativePrefix)}&per_page=100`]:
          { total_count: 0, actions_caches: [] },
      }),
      eventName: "push",
      repository: REPO,
      githubRef: "refs/heads/main",
      githubSha: QUEUED_SHA,
      pushBefore: BASE_SHA,
      pnpmCacheKeyPrefix: PNPM_CACHE_KEY_PREFIX,
      pnpmLockHash: PNPM_LOCK_HASH,
      windowsNativeCacheKeyPrefix: nativePrefix,
      nowMs: NOW_MS,
    });
    assert.equal(missingNative.skipPushCi, true);
    assert.equal(missingNative.warmCache, false);
    assert.equal(missingNative.warmWindowsNativeCache, true);

    const presentNative = await evaluatePrecheck({
      api: makeStubApi({
        ...basePushRoutes,
        [`repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(nativePrefix)}&per_page=100`]:
          { total_count: 1, actions_caches: [{ key: `${nativePrefix}deadbeef` }] },
      }),
      eventName: "push",
      repository: REPO,
      githubRef: "refs/heads/main",
      githubSha: QUEUED_SHA,
      pushBefore: BASE_SHA,
      pnpmCacheKeyPrefix: PNPM_CACHE_KEY_PREFIX,
      pnpmLockHash: PNPM_LOCK_HASH,
      windowsNativeCacheKeyPrefix: nativePrefix,
      nowMs: NOW_MS,
    });
    assert.equal(presentNative.skipPushCi, true);
    assert.equal(presentNative.warmCache, false);
    assert.equal(presentNative.warmWindowsNativeCache, false);
  });

  // Web cache writes only run after a merge. Exercise the actual Bash step
  // on Unix so a partial store cannot claim the full key on the first push.
  it.skipIf(process.platform === "win32")(
    "keeps partial installs out of the full pnpm store",
    ({ onTestFinished }) => {
      const dir = mkdtempSync(join(tmpdir(), "ci-store-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const file = new URL("../.github/actions/setup-vp/action.yml", import.meta.url);
      const { runs } = parse(readFileSync(file, "utf8")) as {
        runs: { steps: { id?: string; run?: string; uses?: string; with?: { key?: string } }[] };
      };
      const selectStore = runs.steps.find((step) => step.id === "store")?.run;
      assert.isDefined(selectStore);
      const cacheSteps = runs.steps.filter((step) => step.uses?.startsWith("actions/cache/"));
      assert.lengthOf(cacheSteps, 3);
      for (const step of cacheSteps) assert.equal(step.with?.key, "${{ steps.store.outputs.key }}");

      const store = (scope: string, mode: "write" | "read") => {
        const output = join(dir, `${scope}-${mode}`);
        const result = spawnSync("bash", ["-c", selectStore], {
          env: {
            RUNNER_OS: "Linux",
            RUNNER_ARCH: "X64",
            LOCKFILE_HASH: PNPM_LOCK_HASH,
            CACHE_MODE: mode,
            INSTALL_SCOPE: scope,
            RUN_INSTALL: "true",
            IGNORE_SCRIPTS: "false",
            SKIP_ELECTRON_DOWNLOAD: "true",
            GITHUB_OUTPUT: output,
          },
          encoding: "utf8",
        });
        if (result.status !== 0) throw new Error(result.stderr || result.stdout);
        return readFileSync(output, "utf8").trim().split("\n");
      };

      const full = PNPM_CACHE_KEY_PREFIX + PNPM_LOCK_HASH;
      const workflow = new URL(`../${CI_WORKFLOW_PATH}`, import.meta.url);
      const { jobs } = parse(readFileSync(workflow, "utf8")) as {
        jobs: { precheck: { steps: { id?: string; env?: { WEB_STORE_CACHE_KEY?: string } }[] } };
      };
      const key = jobs.precheck.steps.find((step) => step.id === "check")?.env?.WEB_STORE_CACHE_KEY;
      assert.isDefined(key);
      const web = key
        .replace("${{ runner.os }}", "Linux")
        .replace("${{ runner.arch }}", "X64")
        .replace("${{ hashFiles('pnpm-lock.yaml') }}", PNPM_LOCK_HASH);
      assert.equal(store("all", "write")[0], `key=${full}`);
      assert.equal(store("web", "write")[0], `key=${web}`);
      assert.throws(() => store("oxlint-plugin-threadlines", "write"), /Only full and web/);
      assert.throws(() => store("server", "write"), /Only full and web/);
      const read = store("web", "read");
      assert.equal(read[0], `key=${web}`);
      assert.deepEqual(read.slice(2, -1), [
        full,
        "web-pnpm-store-v1-Linux-X64-",
        PNPM_CACHE_KEY_PREFIX,
      ]);
      assert.deepEqual(store("oxlint-plugin-threadlines", "read"), read);
      assert.notMatch(store("all", "read").join("\n"), /web-pnpm-store/);
    },
  );

  it("warms missing web caches even when the full pnpm store is available", async () => {
    const expectedPnpmKey = `${PNPM_CACHE_KEY_PREFIX}${PNPM_LOCK_HASH}`;
    const webRcKey = "web-rc-cache-v1-Linux-X64-abcdef0123456789";
    const basePushRoutes = {
      [`repos/${REPO}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${QUEUED_SHA}&per_page=20`]:
        {
          workflow_runs: [
            {
              id: 47291728346,
              status: "completed",
              conclusion: "success",
              head_branch: `gh-readonly-queue/main/pr-1202-${BASE_SHA}`,
              created_at: "2026-12-04T07:45:00Z",
              html_url: "https://github.com/Threadlines/threadlines/actions/runs/47291728346",
            },
          ],
        },
      [`repos/${REPO}/actions/runs/47291728346/jobs?filter=latest&per_page=100`]: {
        jobs: passingJobs(),
      },
      [`repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(expectedPnpmKey)}&per_page=100`]:
        {
          total_count: 1,
          actions_caches: [{ key: expectedPnpmKey }],
        },
    };

    const webStoreKey = `web-pnpm-store-v1-Linux-X64-${PNPM_LOCK_HASH}`;
    const webCacheKeys = [webStoreKey, webRcKey];
    for (const missing of [webStoreKey, webRcKey, undefined]) {
      const result = await evaluatePrecheck({
        api: makeStubApi({
          ...basePushRoutes,
          ...Object.fromEntries(
            webCacheKeys.map((key) => [
              `repos/${REPO}/actions/caches?ref=refs/heads/main&key=${encodeURIComponent(key)}&per_page=100`,
              { actions_caches: key === missing ? [] : [{ key }] },
            ]),
          ),
        }),
        eventName: "push",
        repository: REPO,
        githubRef: "refs/heads/main",
        githubSha: QUEUED_SHA,
        pushBefore: BASE_SHA,
        pnpmCacheKeyPrefix: PNPM_CACHE_KEY_PREFIX,
        pnpmLockHash: PNPM_LOCK_HASH,
        webCacheKeys,
        nowMs: NOW_MS,
      });
      assert.equal(result.skipPushCi, true);
      assert.equal(result.warmCache, false);
      assert.equal(result.warmWebCaches, missing !== undefined);
    }
  });

  it("fails open and runs full CI when the GitHub API throws", async () => {
    const result = await evaluatePrecheck({
      ...baseMergeGroupInput(),
      api: makeStubApi({
        [`repos/${REPO}/pulls/1202`]: new Error("502 Bad Gateway"),
      }),
    });

    assert.equal(result.reusePrVerdict, false);
    assert.equal(result.skipPushCi, false);
  });
});
