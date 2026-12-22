// @effect-diagnostics globalConsole:off nodeBuiltinImport:off
/**
 * Runs the Windows CI guardrail test suite:
 *   1. All non-server, non-web workspace package unit tests (contracts, shared,
 *      desktop, scripts, client-runtime, effect-acp, effect-codex-app-server,
 *      ssh, tailscale, oxlint-plugin-threadlines, relay-worker).
 *   2. Curated Windows-critical `@threadlines/server` test files covering every
 *      OS-sensitive subsystem (CLI spawning, Git/JJ launch & batch reads, NTFS
 *      watching & workspace scanning, process trees & diagnostics, SQLite,
 *      logging, secrets, device host, media paths, ACP/Antigravity/OpenCode,
 *      worktree cleanup, storage estimator, and PTY).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverRoot = resolve(repoRoot, "apps/server");

export const WINDOWS_UNIT_TEST_EXCLUDED_PACKAGES = [
  "@threadlines/server",
  "@threadlines/web",
  "@threadlines/monorepo",
] as const;

export const WINDOWS_SERVER_TEST_FILES = [
  "src/auth/Layers/ServerSecretStore.test.ts",
  "src/cliSpawn.test.ts",
  "src/confinedFiles.test.ts",
  "src/device/LocalDeviceHost.test.ts",
  "src/diagnostics/ProcessDiagnostics.test.ts",
  "src/mcp/browserToolHandlers.test.ts",
  "src/mcp/McpComputerServer.test.ts",
  "src/media/ProjectMedia.test.ts",
  "src/observability/StallMonitor.test.ts",
  "src/orchestration/Layers/ThreadStorageEstimator.test.ts",
  "src/persistence/Layers/StorageMaintenance.test.ts",
  "src/persistence/NodeSqliteClient.test.ts",
  "src/preview/parseListeningPorts.test.ts",
  "src/process/externalLauncher.test.ts",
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
  "src/secrets/AgentSecretRequests.test.ts",
  "src/secrets/ownerOnlyFolder.test.ts",
  "src/secrets/secretDestinations.test.ts",
  "src/sourceControl/SourceControlDiscovery.test.ts",
  "src/storage/folderClearing.test.ts",
  "src/storage/storageJobs.test.ts",
  "src/storage/StorageMeasureLive.test.ts",
  "src/storage/measure/drives.test.ts",
  "src/storage/measure/walk.test.ts",
  "src/terminal/Layers/NodePTY.test.ts",
  "src/terminal/portInUse.test.ts",
  "src/verification/VerificationRunner.test.ts",
  "src/vcs/JjVcsDriver.test.ts",
  "src/vcs/VcsProcess.test.ts",
  "src/vcs/VcsProjectConfig.test.ts",
  "src/vcs/VcsStatusBroadcaster.test.ts",
  "src/vcs/WorktreeAutoCleanupSweeper.test.ts",
  "src/vcs/WorktreeBuildFiles.test.ts",
  "src/vcs/clearableFolders.test.ts",
  "src/vcs/clearedWorktrees.test.ts",
  "src/vcs/WorktreeCleanupScripts.test.ts",
  "src/vcs/gitBatchReader.test.ts",
  "src/vcs/gitFastRefs.test.ts",
  "src/vcs/gitLaunch.test.ts",
  "src/vcs/plainFs.test.ts",
  "src/vcs/removeFolderTree.test.ts",
  "src/vcs/scratchIndex.test.ts",
  "src/vcs/worktreeGate.test.ts",
  "src/vcs/worktreeRemovalLinks.test.ts",
  "src/workspace/Layers/WorkspaceEntries.test.ts",
  "src/workspace/Layers/WorkspaceFileSystem.test.ts",
  "src/workspace/Layers/WorkspacePaths.test.ts",
] as const;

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

function main(): void {
  const startedAt = performance.now();
  const runLiveBrowser = process.platform === "win32" && process.env.GITHUB_ACTIONS === "true";
  const desktopRoot = resolve(repoRoot, "apps/desktop");
  if (process.platform === "win32" && process.arch === "x64") {
    runStep(
      "Windows app inspection helper",
      ["exec", "node", "scripts/build-windows-computer-use.mjs", "--test"],
      desktopRoot,
    );
  }
  const liveTest = "src/liveChrome/DesktopLiveChrome.e2e.test.ts";
  // Run the real browser on its own so the other suites do not compete with it for CPU.
  if (runLiveBrowser) {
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
        ["exec", "vp", "test", "run", liveTest, "--reporter=verbose"],
        desktopRoot,
        { ...process.env, CHROME_FOR_TESTING_BIN: browser },
      );
    }
  }

  const filterArgs = [
    ...WINDOWS_UNIT_TEST_EXCLUDED_PACKAGES,
    ...(runLiveBrowser ? ["@threadlines/desktop"] : []),
  ].flatMap((pkg) => ["--filter", `!${pkg}`]);

  runStep(
    "Workspace package unit tests",
    ["exec", "vp", "run", "--parallel", "--concurrency-limit", "4", ...filterArgs, "test"],
    repoRoot,
  );

  if (runLiveBrowser) {
    runStep(
      "Desktop unit tests",
      ["exec", "vp", "test", "run", "--exclude", liveTest],
      desktopRoot,
    );
  }

  runStep(
    `Windows server regression suite (${WINDOWS_SERVER_TEST_FILES.length} files)`,
    ["exec", "vp", "test", "run", ...WINDOWS_SERVER_TEST_FILES],
    serverRoot,
  );

  const totalSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n==> [windows-ci] All Windows guardrail suites passed in ${totalSeconds}s`);
}

if (import.meta.main) {
  main();
}
