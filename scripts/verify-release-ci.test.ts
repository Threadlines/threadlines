import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { assert, it } from "@effect/vitest";
import { parse as parseYaml } from "yaml";

import { DEFAULT_REQUIRED_CHECKS, evaluateRequiredChecks } from "./verify-release-ci.ts";
import {
  WINDOWS_CI_SUITES,
  WINDOWS_SERVER_TEST_FILES,
  windowsServerFiles,
} from "./windows-ci-tests.ts";

const CHECK = "Format, Lint, Typecheck, Test, Build";

// A merge landing on main cancels the previous main CI run. The merge queue
// already passed the same checks on that exact commit, so the release gate
// must fall through to that verdict instead of failing on the cancellation.
it("a cancelled newer run yields to an older passing run of the same check", () => {
  const evaluation = evaluateRequiredChecks(
    [CHECK],
    [
      {
        name: CHECK,
        status: "completed",
        conclusion: "success",
        completed_at: "2026-09-06T09:11:40Z",
        html_url: "https://example.test/merge-queue",
      },
      {
        name: CHECK,
        status: "completed",
        conclusion: "cancelled",
        completed_at: "2026-09-06T09:14:50Z",
        html_url: "https://example.test/main-push",
      },
    ],
  );

  assert.deepEqual(evaluation.failures, []);
  assert.deepEqual(evaluation.pending, []);
  assert.equal(evaluation.checksByName.get(CHECK)?.html_url, "https://example.test/merge-queue");
});

it("a newer run still in progress is waited on even when an older run passed", () => {
  const evaluation = evaluateRequiredChecks(
    [CHECK],
    [
      {
        name: CHECK,
        status: "completed",
        conclusion: "success",
        completed_at: "2026-09-06T09:11:40Z",
      },
      {
        name: CHECK,
        status: "in_progress",
        conclusion: null,
        started_at: "2026-09-06T09:12:00Z",
      },
    ],
  );

  assert.deepEqual(evaluation.failures, []);
  assert.equal(evaluation.pending.length, 1);
});

it("a check whose only run was cancelled still fails the gate", () => {
  const evaluation = evaluateRequiredChecks(
    [CHECK],
    [
      {
        name: CHECK,
        status: "completed",
        conclusion: "cancelled",
        completed_at: "2026-09-06T09:14:50Z",
      },
    ],
  );

  assert.equal(evaluation.failures.length, 1);
  assert.deepEqual(evaluation.pending, []);
});

it("a skipped newer run yields to an older passing run of the same check", () => {
  const evaluation = evaluateRequiredChecks(
    [CHECK],
    [
      {
        name: CHECK,
        status: "completed",
        conclusion: "success",
        completed_at: "2026-09-06T09:11:40Z",
        html_url: "https://example.test/merge-queue",
      },
      {
        name: CHECK,
        status: "completed",
        conclusion: "skipped",
        completed_at: "2026-09-06T09:14:50Z",
        html_url: "https://example.test/main-push",
      },
    ],
  );

  assert.deepEqual(evaluation.failures, []);
  assert.deepEqual(evaluation.pending, []);
  assert.equal(evaluation.checksByName.get(CHECK)?.html_url, "https://example.test/merge-queue");
});

it("a check whose only run was skipped still fails the gate", () => {
  const evaluation = evaluateRequiredChecks(
    [CHECK],
    [
      {
        name: CHECK,
        status: "completed",
        conclusion: "skipped",
        completed_at: "2026-09-06T09:14:50Z",
      },
    ],
  );

  assert.equal(evaluation.failures.length, 1);
  assert.deepEqual(evaluation.pending, []);
});

it("a newer queued run with null timestamps is waited on even when an older run passed", () => {
  const evaluation = evaluateRequiredChecks(
    [CHECK],
    [
      {
        id: 100,
        name: CHECK,
        status: "completed",
        conclusion: "success",
        completed_at: "2026-09-06T09:11:40Z",
      },
      {
        id: 200,
        name: CHECK,
        status: "queued",
        started_at: null,
        completed_at: null,
      },
    ],
  );

  assert.deepEqual(evaluation.failures, []);
  assert.equal(evaluation.pending.length, 1);
});

it("keeps deployment, service-worker, Linux runner pin, and CLAUDE.md shim invariants intact", () => {
  const repoFile = (relativePath: string) =>
    readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), "utf8");

  // Vercel SPA fallback must exclude /assets/ so missing hashed assets return 404, not HTML.
  const { routes } = JSON.parse(repoFile("vercel.json")) as {
    routes: ReadonlyArray<{
      handle?: string;
      src?: string;
      dest?: string;
      headers?: Record<string, string>;
    }>;
  };
  assert.isTrue(
    routes.some((rule) => rule.dest === "/index.html" && rule.src?.includes("(?!assets/)")),
    "vercel.json SPA rewrite must exclude /assets/",
  );

  // Long caching may cover only files that exist ("hit"). Anywhere earlier it also covers the
  // 404 for a missing one, which a browser would then keep instead of asking again.
  const foundFiles = routes.findIndex((rule) => rule.handle === "hit");
  const longCached = routes.findIndex((rule) =>
    rule.headers?.["Cache-Control"]?.includes("immutable"),
  );
  assert.isAbove(foundFiles, -1);
  assert.isAbove(longCached, foundFiles, 'vercel.json must cache /assets/ after "handle": "hit"');

  // Push service worker must never intercept fetch requests (would cache stale app bundles).
  const pushSw = repoFile("apps/web/public/push-sw.js");
  assert.notMatch(pushSw, /addEventListener\(\s*["']fetch["']/);

  // Linux desktop build jobs must stay pinned off ubuntu-latest so glibc floor stays predictable.
  for (const workflow of [".github/workflows/release.yml", ".github/workflows/desktop-smoke.yml"]) {
    let currentJob = "";
    let foundLinuxJob = false;
    for (const line of repoFile(workflow).split("\n")) {
      const jobMatch = /^  ([a-zA-Z0-9_-]+):/.exec(line);
      if (jobMatch?.[1]) currentJob = jobMatch[1];
      const runsOnMatch = /^\s+runs-on:\s*(\S+)/.exec(line);
      if (runsOnMatch?.[1] && /linux/i.test(currentJob)) {
        foundLinuxJob = true;
        assert.notEqual(
          runsOnMatch[1],
          "ubuntu-latest",
          `${workflow} job "${currentJob}" must pin a specific Ubuntu version, not ubuntu-latest`,
        );
      }
    }
    assert.isTrue(foundLinuxJob, `${workflow} should define a Linux build job`);
  }

  // Relay worker must keep Cloudflare invocation_logs off (prevents logging hook MAC URLs)
  // and workers_dev on (computers and phones connect via the worker's own address).
  const wranglerRaw = repoFile("apps/relay-worker/wrangler.jsonc");
  const wrangler = JSON.parse(
    wranglerRaw.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"),
  ) as {
    workers_dev?: boolean;
    observability?: { logs?: { invocation_logs?: boolean } };
  };
  assert.equal(wrangler.observability?.logs?.invocation_logs, false);
  assert.equal(wrangler.workers_dev, true);

  // Windows CI guardrails must stay active in ci.yml (gated by quality_gate),
  // desktop-smoke.yml must include a Windows build smoke job, and every curated
  // Windows server regression test path must exist on disk.
  type Step = { uses?: string; run?: string; if?: string };
  type ShardJob = { name: string; strategy: { matrix: { shard: number[] } } };
  const { jobs } = parseYaml(repoFile(".github/workflows/ci.yml")) as {
    jobs: {
      windows_test: {
        name: string;
        "runs-on": string;
        strategy: { matrix: { suite: string[]; include: { suite: string; scope: string }[] } };
        steps: Step[];
      };
      format_lint: { name: string };
      quality: { name: string };
      source_checks: { name: string; strategy: { matrix: { include: { name: string }[] } } };
      unit_test: { name: string };
      release_smoke: { name: string };
      server_test: ShardJob;
      browser: ShardJob;
      quality_gate: { needs: string[] };
      browser_gate: { needs: string[] };
    };
  };
  assert.equal(jobs.windows_test["runs-on"], "windows-latest");
  assert.includeMembers(jobs.quality_gate.needs, [
    "format_lint",
    "quality",
    "source_checks",
    "unit_test",
    "windows_test",
    "server_test",
  ]);
  assert.include(jobs.browser_gate.needs, "browser");

  // Releases and reused PR results look jobs up by name, so the required names
  // must be exactly the ones the matrices produce.
  const { suite, include } = jobs.windows_test.strategy.matrix;
  // An extra include row would add a job. A missing one would install the
  // whole workspace for a server suite. Desktop writes the full Windows cache.
  assert.sameDeepMembers(include, [
    { suite: "desktop", scope: "desktop" },
    { suite: "browsers", scope: "desktop" },
    { suite: "native", scope: "desktop" },
    ...suite
      .filter((name) => windowsServerFiles(name).length > 0)
      .map((name) => ({ suite: name, scope: "server" })),
  ]);
  assert.sameMembers(suite, [...WINDOWS_CI_SUITES]);
  const shardNames = ({ name, strategy: { matrix } }: ShardJob) =>
    matrix.shard.map((shard) =>
      name
        .replace("${{ matrix.shard }}", String(shard))
        .replace("${{ strategy.job-total }}", String(matrix.shard.length)),
    );
  assert.sameMembers(DEFAULT_REQUIRED_CHECKS, [
    jobs.format_lint.name,
    jobs.quality.name,
    ...jobs.source_checks.strategy.matrix.include.map(({ name }) =>
      jobs.source_checks.name.replace("${{ matrix.name }}", name),
    ),
    jobs.unit_test.name,
    jobs.release_smoke.name,
    ...suite.map((name) => jobs.windows_test.name.replace("${{ matrix.suite }}", name)),
    ...shardNames(jobs.server_test),
    ...shardNames(jobs.browser),
  ]);

  const { steps } = jobs.windows_test;
  const setup = steps.findIndex((step) => step.uses === "./.github/actions/setup-vp");
  const install = steps.findIndex((step) => step.run === "node scripts/ensure-electron-binary.ts");
  const browserSmoke = steps.findIndex(
    (step) => step.run === "vp run '@threadlines/desktop#smoke-test:browser'",
  );
  const tests = steps.findIndex(
    (step) => step.run === "node scripts/windows-ci-tests.ts ${{ matrix.suite }}",
  );
  assert.isAtLeast(setup, 0);
  assert.isAbove(install, setup, "Windows CI must install Electron after dependencies");
  assert.isAbove(
    browserSmoke,
    install,
    "Windows CI must run browser smoke after installing Electron",
  );
  assert.equal(
    steps[browserSmoke]?.if,
    steps[tests]?.if?.replace("${{ ", "${{ matrix.suite == 'desktop' && "),
    "Run browser smoke only on the desktop suite and skip when reusing PR checks",
  );
  assert.isAbove(tests, install, "Windows CI must install Electron before parallel tests");
  assert.equal(
    steps[install]?.if,
    steps[tests]?.if?.replace(
      "${{ ",
      "${{ (matrix.suite == 'desktop' || matrix.suite == 'browsers') && ",
    ),
    "Install Electron for desktop and browsers suites, and skip when reusing PR checks",
  );

  const desktopSmokeWorkflow = repoFile(".github/workflows/desktop-smoke.yml");
  assert.match(
    desktopSmokeWorkflow,
    /windows-build:[\s\S]*?runs-on:\s*windows-latest/,
    "desktop-smoke.yml must define a windows-build smoke job on windows-latest",
  );
  const scheduled = suite.flatMap(windowsServerFiles);
  assert.sameMembers(scheduled, WINDOWS_SERVER_TEST_FILES);
  assert.equal(new Set(scheduled).size, scheduled.length, "Run each Windows server test once");
  assert.isAbove(WINDOWS_SERVER_TEST_FILES.length, 0);
  for (const relativeTestPath of WINDOWS_SERVER_TEST_FILES) {
    const absoluteTestPath = fileURLToPath(
      new URL(`../apps/server/${relativeTestPath}`, import.meta.url),
    );
    assert.isTrue(
      existsSync(absoluteTestPath),
      `Windows CI server test file missing: apps/server/${relativeTestPath}`,
    );
  }

  // Claude Code loader shim stays pointed at AGENTS.md, and kept agent docs stay within byte budgets.
  assert.equal(repoFile("CLAUDE.md").trim(), "@AGENTS.md");
  assert.isAtMost(
    Buffer.byteLength(repoFile("AGENTS.md"), "utf8"),
    2_048,
    "Keep root AGENTS.md under 2 KB; move enforceable rules into lints, types, or tests",
  );
  assert.isAtMost(
    Buffer.byteLength(repoFile("docs/design/design-language.md"), "utf8"),
    8_192,
    "Keep docs/design/design-language.md under 8 KB; keep only visual taste rules lints cannot enforce",
  );
  assert.isAtMost(
    Buffer.byteLength(repoFile("docs/design/polish-checklist.md"), "utf8"),
    4_096,
    "Keep docs/design/polish-checklist.md under 4 KB",
  );
});

it("authenticates Windows release signing with Azure OIDC instead of a client secret", () => {
  const releaseWorkflowRaw = readFileSync(
    fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url)),
    "utf8",
  );
  assert.notInclude(
    releaseWorkflowRaw,
    "AZURE_CLIENT_SECRET",
    "release.yml must use Azure OIDC instead of an expiring AZURE_CLIENT_SECRET",
  );

  type ReleaseStep = {
    name?: string;
    uses?: string;
    with?: Record<string, unknown>;
    env?: Record<string, unknown>;
    run?: string;
  };
  const releaseWorkflow = parseYaml(releaseWorkflowRaw) as {
    jobs: {
      windows: {
        environment?: string;
        permissions?: Record<string, string>;
        steps: ReleaseStep[];
      };
    };
  };
  const { windows } = releaseWorkflow.jobs;

  assert.equal(
    windows.environment,
    "windows-signing",
    "windows job must use the windows-signing environment so main dispatches and v*.*.* tags share one OIDC subject",
  );
  assert.equal(windows.permissions?.contents, "write");
  assert.equal(windows.permissions?.["id-token"], "write");

  const loginIndex = windows.steps.findIndex((step) =>
    /^azure\/login@[0-9a-f]{40}$/.test(step.uses ?? ""),
  );
  assert.isAtLeast(loginIndex, 0, "windows job must pin azure/login to a full commit SHA");
  const loginStep = windows.steps[loginIndex];
  assert.equal(loginStep?.with?.["client-id"], "${{ secrets.AZURE_CLIENT_ID }}");
  assert.equal(loginStep?.with?.["tenant-id"], "${{ secrets.AZURE_TENANT_ID }}");
  assert.equal(loginStep?.with?.["allow-no-subscriptions"], true);

  const warmTokenIndex = windows.steps.findIndex((step) =>
    (step.run ?? "").includes(
      "az account get-access-token --resource https://codesigning.azure.net --output none",
    ),
  );
  const buildIndex = windows.steps.findIndex((step) =>
    (step.run ?? "").includes("dist:desktop:artifact"),
  );
  assert.isAbove(
    warmTokenIndex,
    loginIndex,
    "windows job must warm the signing access token after azure/login",
  );
  assert.isAbove(
    buildIndex,
    warmTokenIndex,
    "windows job must warm the signing access token before building the installer",
  );
});
