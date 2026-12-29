// @effect-diagnostics globalConsole:off nodeBuiltinImport:off
/**
 * Runs the Windows CI guardrail tests. CI gives each suite its own runner:
 * The native suite builds the inspection helper and runs its live tests.
 * Desktop covers the desktop unit tests; browsers covers live Chrome and Edge
 * tab control. Packages runs the other workspace unit tests. The server files
 * run in groups sized by their Windows timings, where Git process startup
 * dominates. The curated `@threadlines/server` files cover every OS-sensitive
 * subsystem (CLI spawning, Git/JJ launch & batch reads, NTFS watching &
 * workspace scanning, process trees & diagnostics, SQLite, logging, secrets,
 * device host, media paths, ACP/Antigravity/OpenCode, worktree cleanup, storage
 * estimator, and PTY).
 *
 * `node scripts/windows-ci-tests.ts [suite ...]` runs the named suites, or all
 * of them when none is named.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverRoot = resolve(repoRoot, "apps/server");
const desktopRoot = resolve(repoRoot, "apps/desktop");

// Keep in step with the `windows_test` matrix in .github/workflows/ci.yml.
export const WINDOWS_CI_SUITES = [
  "desktop",
  "browsers",
  "native",
  "packages",
  "server-git",
  "providers-cleanup",
  "builds",
  "index",
  "git-driver",
] as const;

export const WINDOWS_UNIT_TEST_EXCLUDED_PACKAGES = [
  "@threadlines/server",
  "@threadlines/web",
  "@threadlines/desktop",
  "@threadlines/monorepo",
] as const;

// Keep the slowest files on their own runners. `builds` and `index` each take
// up to 80 seconds, about as long as all the smaller Git tests together.
// `git-driver` is one file with almost five minutes of tests (gitDriverParts).
const serverSuites = {
  server: [
    "src/auth/Layers/ServerSecretStore.test.ts",
    "src/cliSpawn.test.ts",
    "src/confinedFiles.test.ts",
    "src/device/LocalDeviceHost.test.ts",
    "src/diagnostics/ProcessDiagnostics.test.ts",
    "src/media/ProjectMedia.test.ts",
    "src/observability/StallMonitor.test.ts",
    "src/orchestration/Layers/ProjectionSnapshotQuery.offThread.test.ts",
    "src/orchestration/Layers/ThreadStorageEstimator.test.ts",
    "src/pages/preview/headlessChrome.test.ts",
    "src/pages/preview/spawnPreview.test.ts",
    "src/persistence/Layers/StorageMaintenance.test.ts",
    "src/persistence/NodeSqliteClient.test.ts",
    "src/persistence/readWorker.test.ts",
    "src/preview/parseListeningPorts.test.ts",
    "src/process/externalLauncher.test.ts",
    "src/process/windowsTreeKill.test.ts",
    "src/secrets/AgentSecretRequests.test.ts",
    "src/secrets/ownerOnlyFolder.test.ts",
    "src/secrets/secretDestinations.test.ts",
    "src/sourceControl/SourceControlDiscovery.test.ts",
    "src/stopOnStdinEnd.test.ts",
    "src/storage/folderClearing.test.ts",
    "src/storage/storageJobs.test.ts",
    "src/storage/StorageMeasureLive.test.ts",
    "src/storage/measure/drives.test.ts",
    "src/storage/measure/walk.test.ts",
    "src/terminal/Layers/NodePTY.test.ts",
    "src/terminal/portInUse.test.ts",
    "src/verification/VerificationRunner.test.ts",
    "src/watchConfigFile.test.ts",
    "src/workspace/Layers/WorkspaceEntries.test.ts",
    "src/workspace/Layers/WorkspaceFileSystem.test.ts",
    "src/workspace/Layers/WorkspacePaths.test.ts",
  ],
  providers: [
    "src/mcp/browserToolHandlers.test.ts",
    "src/mcp/McpComputerServer.test.ts",
    "src/provider/Drivers/ClaudeDriver.test.ts",
    "src/provider/Layers/EventNdjsonLogger.test.ts",
    "src/provider/Layers/MuseAdapter.test.ts",
    "src/provider/acp/AcpPromptAttachments.test.ts",
    "src/provider/acp/AcpSessionApprovals.test.ts",
    "src/provider/antigravity/AntigravityChildRecords.test.ts",
    "src/provider/antigravity/AntigravityExtensions.test.ts",
    "src/provider/antigravity/AntigravitySkills.test.ts",
    "src/provider/antigravity/AntigravitySwarmBoard.test.ts",
    "src/provider/antigravity/AntigravityUsage.test.ts",
    "src/provider/antigravity/AntigravityUserConfig.test.ts",
    "src/provider/opencode/OpenCodeBinary.test.ts",
    "src/provider/opencode/OpenCodeDownload.test.ts",
    "src/provider/opencode/OpenCodeReadOnlyPowerShell.test.ts",
  ],
  git: [
    "src/vcs/JjVcsDriver.test.ts",
    "src/vcs/VcsProcess.test.ts",
    "src/vcs/VcsProjectConfig.test.ts",
    "src/vcs/VcsStatusBroadcaster.test.ts",
    "src/vcs/clearableFolders.test.ts",
    "src/vcs/clearedWorktrees.test.ts",
    "src/vcs/gitBatchReader.test.ts",
    "src/vcs/gitFastRefs.test.ts",
    "src/vcs/gitLaunch.test.ts",
    "src/vcs/plainFs.test.ts",
    "src/vcs/removeFolderTree.test.ts",
    "src/vcs/worktreeGate.test.ts",
    "src/vcs/worktreeRemovalLinks.test.ts",
  ],
  builds: [
    "src/vcs/WorktreeBuildFiles.test.ts",
    "src/vcs/WorktreeBuildFiles.concurrency.test.ts",
    "src/vcs/WorktreeBuildFiles.recovery.test.ts",
  ],
  index: ["src/vcs/scratchIndex.test.ts"],
  "git-driver": ["src/vcs/GitVcsDriverCore.test.ts"],
  cleanup: ["src/vcs/WorktreeAutoCleanupSweeper.test.ts", "src/vcs/WorktreeCleanupScripts.test.ts"],
} as const;

export const WINDOWS_SERVER_TEST_FILES = Object.values(serverSuites).flat();

function resolveVpInvocation(): {
  readonly command: string;
  readonly prefixArgs: ReadonlyArray<string>;
} {
  const localVpEntry = resolve(repoRoot, "node_modules/vite-plus/bin/vp");
  if (existsSync(localVpEntry)) {
    return { command: process.execPath, prefixArgs: [localVpEntry] };
  }
  return { command: "vp", prefixArgs: [] };
}

function runStep(label: string, args: ReadonlyArray<string>, cwd: string, env = process.env): void {
  const startedAt = performance.now();
  const { command, prefixArgs } = resolveVpInvocation();
  console.log(`\n==> [windows-ci] ${label}`);

  const result = spawnSync(command, [...prefixArgs, ...args], {
    cwd,
    env,
    stdio: "inherit",
  });

  const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `[windows-ci] "${label}" failed with exit code ${result.status ?? "unknown"} after ${elapsedSeconds}s.`,
    );
  }
  console.log(`==> [windows-ci] ${label} passed in ${elapsedSeconds}s`);
}

function runServerTests(label: string, files: ReadonlyArray<string>): void {
  // Each curated Windows server test creates its own isolated temp directory;
  // passing 3 forked workers explicitly keeps CPU utilization healthy on
  // 4-core Windows runners (including local runs) without starving git.exe.
  runStep(
    `${label} (${files.length} files)`,
    ["exec", "vp", "test", "run", "--fileParallelism=true", "--maxWorkers=3", ...files],
    serverRoot,
  );
}

// Vitest runs the tests of one file in turn, so this file runs in parts side by
// side, about equally long on Windows. A test belongs to the first part whose
// text its name contains. The last part takes all the others, so a renamed or
// new test still runs.
const gitDriverParts = [
  "batches 30 rotating active worktrees",
  "repository status",
  "GitVcsDriver core integration",
  "",
] as const;

async function runGitDriverTests(): Promise<void> {
  const startedAt = performance.now();
  const { command, prefixArgs } = resolveVpInvocation();
  const results = await Promise.all(
    gitDriverParts.map((part, index) => {
      const earlier = gitDriverParts.slice(0, index).map((text) => `(?!.*${text})`);
      const args = ["test", "run", ...serverSuites["git-driver"], "-t"];
      return new Promise<{ output: string; status: number | null }>((done, fail) => {
        const child = spawn(command, [...prefixArgs, ...args, `^${earlier.join("")}.*${part}`], {
          cwd: serverRoot,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        const collect = (chunk: string) => (output += chunk);
        child.stdout.setEncoding("utf8").on("data", collect);
        child.stderr.setEncoding("utf8").on("data", collect);
        child.on("error", fail).on("close", (status) => done({ output, status }));
      });
    }),
  );
  // Printed one after another: the parts' lines would mix while they run.
  for (const [index, { output }] of results.entries()) {
    console.log(`\n==> [windows-ci] Git driver tests, part ${index + 1} of ${results.length}`);
    console.log(output);
  }
  const failed = results.flatMap(({ status }, index) => (status === 0 ? [] : [index + 1]));
  const elapsedSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  if (failed.length > 0) {
    throw new Error(
      `[windows-ci] Git driver tests failed in part ${failed.join(", ")} after ${elapsedSeconds}s.`,
    );
  }
  console.log(`==> [windows-ci] Git driver tests passed in ${elapsedSeconds}s`);
}

const helperTest = "src/computerUse/WindowsComputerUseHelper.test.ts";

function runNativeSuite(): void {
  if (process.platform === "win32" && process.arch === "x64") {
    runStep(
      "Windows app inspection helper",
      ["exec", "node", "scripts/build-windows-computer-use.mjs", "--test"],
      desktopRoot,
    );
  }
  // Without the binary, the tests of the real helper skip themselves.
  runStep("Windows helper tests", ["exec", "vp", "test", "run", helperTest], desktopRoot);
}

const liveBrowserTest = "src/liveChrome/DesktopLiveChrome.e2e.test.ts";

function runBrowsersSuite(): void {
  const runLiveBrowser = process.platform === "win32" && process.env.GITHUB_ACTIONS === "true";
  if (!runLiveBrowser) {
    runStep(
      "Desktop live browser tests",
      ["exec", "vp", "test", "run", liveBrowserTest],
      desktopRoot,
    );
    return;
  }
  const programFiles = process.env.ProgramFiles ?? "C:/Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)";
  const chrome = [
    process.env.CHROME_FOR_TESTING_BIN,
    resolve(programFiles, "Google/Chrome/Application/chrome.exe"),
    resolve(programFilesX86, "Google/Chrome/Application/chrome.exe"),
  ].find((candidate) => candidate && existsSync(candidate));
  const edge = [
    resolve(programFilesX86, "Microsoft/Edge/Application/msedge.exe"),
    resolve(programFiles, "Microsoft/Edge/Application/msedge.exe"),
  ].find((candidate) => existsSync(candidate));
  if (!chrome && !edge) throw new Error("Windows browser control tests require Chrome or Edge.");
  for (const browser of new Set([chrome, edge])) {
    if (!browser) continue;
    runStep(
      `Live tab control with ${browser}`,
      ["exec", "vp", "test", "run", liveBrowserTest, "--reporter=verbose"],
      desktopRoot,
      { ...process.env, CHROME_FOR_TESTING_BIN: browser },
    );
  }
}

function runDesktopSuite(): void {
  runStep(
    "Desktop unit tests",
    ["exec", "vp", "test", "run", "--exclude", helperTest, "--exclude", liveBrowserTest],
    desktopRoot,
  );
}

function runPackagesSuite(): void {
  const filterArgs = WINDOWS_UNIT_TEST_EXCLUDED_PACKAGES.flatMap((pkg) => ["--filter", `!${pkg}`]);
  runStep(
    "Workspace package unit tests",
    ["exec", "vp", "run", "--parallel", "--concurrency-limit", "4", ...filterArgs, "test"],
    repoRoot,
  );
}

// Share checkout and installation for the shorter suites. Give Vitest a
// single file list so a failure in one suite still runs the other tests.
// Keep the individual names available for local runs.
const serverGroups = {
  ...serverSuites,
  "server-git": [...serverSuites.server, ...serverSuites.git],
  "providers-cleanup": [...serverSuites.providers, ...serverSuites.cleanup],
} as const;

function isServerSuite(name: string): name is keyof typeof serverGroups {
  return Object.hasOwn(serverGroups, name);
}

export function windowsServerFiles(suite: string): ReadonlyArray<string> {
  return isServerSuite(suite) ? serverGroups[suite] : [];
}

const otherSuites = {
  desktop: runDesktopSuite,
  browsers: runBrowsersSuite,
  native: runNativeSuite,
  packages: runPackagesSuite,
};
type WindowsSuite = keyof typeof serverGroups | keyof typeof otherSuites;

async function main(): Promise<void> {
  const startedAt = performance.now();
  const named = process.argv.slice(2);
  const available = [...Object.keys(otherSuites), ...Object.keys(serverGroups)] as WindowsSuite[];
  const suites =
    named.length === 0 ? WINDOWS_CI_SUITES : available.filter((suite) => named.includes(suite));
  // A misspelled suite must fail, not pass without running anything.
  const unknown = named.filter((name) => !suites.some((suite) => suite === name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown Windows CI suite: ${unknown.join(", ")}. Use ${available.join(", ")}.`,
    );
  }
  for (const suite of suites) {
    if (suite === "git-driver") {
      await runGitDriverTests();
    } else if (isServerSuite(suite)) {
      runServerTests(`Windows server tests (${suite})`, serverGroups[suite]);
    } else {
      otherSuites[suite]();
    }
  }

  const totalSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n==> [windows-ci] Passed ${suites.join(", ")} in ${totalSeconds}s`);
}

if (import.meta.main) {
  await main();
}
