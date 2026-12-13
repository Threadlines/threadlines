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
  "src/terminal/Layers/NodePTY.test.ts",
  "src/terminal/portInUse.test.ts",
  "src/vcs/JjVcsDriver.test.ts",
  "src/vcs/VcsProcess.test.ts",
  "src/vcs/VcsProjectConfig.test.ts",
  "src/vcs/VcsStatusBroadcaster.test.ts",
  "src/vcs/WorktreeAutoCleanupSweeper.test.ts",
  "src/vcs/gitBatchReader.test.ts",
  "src/vcs/gitFastRefs.test.ts",
  "src/vcs/gitLaunch.test.ts",
  "src/vcs/scratchIndex.test.ts",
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

function runStep(label: string, args: ReadonlyArray<string>, cwd: string): void {
  const startedAt = performance.now();
  const { command, prefixArgs } = resolveVpInvocation();
  console.log(`\n==> [windows-ci] ${label}`);

  const result = spawnSync(command, [...prefixArgs, ...args], {
    cwd,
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
  const filterArgs = WINDOWS_UNIT_TEST_EXCLUDED_PACKAGES.flatMap((pkg) => ["--filter", `!${pkg}`]);

  runStep(
    "Workspace package unit tests",
    ["exec", "vp", "run", "--parallel", "--concurrency-limit", "4", ...filterArgs, "test"],
    repoRoot,
  );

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
