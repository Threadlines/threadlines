/**
 * Windows performance and reliability benchmark suite for Threadlines.
 *
 * Benchmarks real Windows hot paths (NTFS syscalls, command lookup, CLI spawn
 * planning, startup PATH resolution, Git for Windows launch & plumbings,
 * cold scratch-index staging under core.autocrlf=true, VCS driver detection,
 * atomic file writes, preview device-tool port scanning, favicon/repo-identity
 * lookups) plus key Windows reliability checks.
 *
 * Usage:
 *   node apps/server/scripts/bench-windows.ts [--json out.json] [--compare baseline.json]
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import {
  listDescendantProcessIdsAsync,
  listProcessTreesAsync,
} from "@threadlines/shared/processTree";
import { readEnvironmentFromWindowsShell, resolveCommandPath } from "@threadlines/shared/shell";
import { teardownWindowsPowerShellWorker } from "@threadlines/shared/windowsPowerShellWorker";

import { writeFileStringAtomically } from "../src/atomicWrite.ts";
import { planCliSpawn } from "../src/cliSpawn.ts";
import * as ProcessDiagnostics from "../src/diagnostics/ProcessDiagnostics.ts";
import { currentDeviceToolPorts } from "../src/preview/deviceToolPorts.ts";
import { readListeningPorts } from "../src/preview/parseListeningPorts.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import {
  setAntigravitySkillDisabled,
  shareAntigravityUserConfigNow,
} from "../src/provider/antigravity/AntigravityUserConfig.ts";
import { ProjectFaviconResolverLive } from "../src/project/Layers/ProjectFaviconResolver.ts";
import { RepositoryIdentityResolverLive } from "../src/project/Layers/RepositoryIdentityResolver.ts";
import { ProjectFaviconResolver } from "../src/project/Services/ProjectFaviconResolver.ts";
import { RepositoryIdentityResolver } from "../src/project/Services/RepositoryIdentityResolver.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { StorageMaintenanceLive } from "../src/persistence/Layers/StorageMaintenance.ts";
import { StorageMaintenance } from "../src/persistence/Services/StorageMaintenance.ts";
import { disposeGitBatchReaders } from "../src/vcs/gitBatchReader.ts";
import { GitInstallProbe, probeGitInstall } from "../src/vcs/gitLaunch.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import { makeScratchIndexes, SCRATCH_INDEX_CACHE_PREFIX } from "../src/vcs/scratchIndex.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../src/vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import { WorkspaceEntriesLive } from "../src/workspace/Layers/WorkspaceEntries.ts";
import { WorkspacePathsLive } from "../src/workspace/Layers/WorkspacePaths.ts";
import { WorkspaceEntries } from "../src/workspace/Services/WorkspaceEntries.ts";

interface BenchResult {
  readonly id: string;
  readonly label: string;
  readonly iterations: number;
  readonly totalMs: number;
  readonly medianMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly unitLabel?: string;
}

interface ReliabilityCheck {
  readonly id: string;
  readonly label: string;
  readonly pass: boolean;
  readonly detail: string;
}

interface BenchReport {
  readonly timestamp: string;
  readonly platform: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly cpuModel: string;
  readonly cpuCount: number;
  readonly benchmarks: ReadonlyArray<BenchResult>;
  readonly checks: ReadonlyArray<ReliabilityCheck>;
}

function median(values: ReadonlyArray<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
    : (sorted[mid] ?? 0);
}

async function bench(
  id: string,
  label: string,
  iterations: number,
  fn: (iteration: number) => Promise<void> | void,
  options?: { readonly warmup?: number; readonly unitLabel?: string },
): Promise<BenchResult> {
  const warmup = options?.warmup ?? 0;
  for (let i = 0; i < warmup; i += 1) {
    await fn(-1 - i);
  }
  const samples: number[] = [];
  const totalStart = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    await fn(i);
    samples.push(performance.now() - start);
  }
  const totalMs = performance.now() - totalStart;
  return {
    id,
    label,
    iterations,
    totalMs,
    medianMs: median(samples),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
    ...(options?.unitLabel ? { unitLabel: options.unitLabel } : {}),
  };
}

function createTempRepo(rootDir: string, fileCount: number, autocrlf: boolean): string {
  const repoDir = path.join(rootDir, `repo-${autocrlf ? "crlf" : "lf"}-${fileCount}`);
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (args: ReadonlyArray<string>) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "Bench User"]);
  git(["config", "user.email", "bench@example.com"]);
  git(["config", "core.autocrlf", autocrlf ? "true" : "false"]);

  const dirCount = 20;
  for (let d = 0; d < dirCount; d += 1) {
    fs.mkdirSync(path.join(repoDir, "src", `mod-${d}`), { recursive: true });
  }
  for (let i = 0; i < fileCount; i += 1) {
    const file = path.join(repoDir, "src", `mod-${i % dirCount}`, `file-${i}.ts`);
    fs.writeFileSync(
      file,
      `export const item_${i} = {\n  id: ${i},\n  name: "item-${i}",\n  value: ${i * 17},\n};\n`,
      "utf8",
    );
  }
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "initial commit"]);
  return repoDir;
}

function parseCliFlags(argv: ReadonlyArray<string>): {
  readonly jsonOut: string | null;
  readonly compareWith: string | null;
} {
  let jsonOut: string | null = null;
  let compareWith: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json" && argv[i + 1]) {
      jsonOut = argv[i + 1]!;
      i += 1;
    } else if (argv[i] === "--compare" && argv[i + 1]) {
      compareWith = argv[i + 1]!;
      i += 1;
    }
  }
  return { jsonOut, compareWith };
}

async function main() {
  const { jsonOut, compareWith } = parseCliFlags(process.argv.slice(2));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "threadlines-win-bench-"));
  const results: BenchResult[] = [];
  const checks: ReliabilityCheck[] = [];

  try {
    // Prepare real fixture repos on NTFS
    const repoCrlf = createTempRepo(tempRoot, 400, true);
    const repoHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoCrlf,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const repoTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: repoCrlf,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const emptyProjectDir = path.join(tempRoot, "no-favicon-project", "deep", "nested", "dir");
    fs.mkdirSync(emptyProjectDir, { recursive: true });
    const atomicDir = path.join(tempRoot, "atomic");
    fs.mkdirSync(atomicDir, { recursive: true });

    // 1. Command lookup — cold missing CLI (each iter uses distinct name to force miss scan)
    results.push(
      await bench("cmd_lookup_missing_cold", "resolveCommandPath (cold missing CLI)", 10, (i) => {
        resolveCommandPath(`__tl_bench_missing_cold_${i}__`);
      }),
    );

    // 2. Command lookup — repeated missing CLI (same name, tests negative cache)
    results.push(
      await bench(
        "cmd_lookup_missing_repeat",
        "resolveCommandPath (repeated missing CLI, 10x)",
        5,
        () => {
          for (let j = 0; j < 10; j += 1) {
            resolveCommandPath("__tl_bench_missing_repeat__");
          }
        },
        { warmup: 1, unitLabel: "10 calls" },
      ),
    );

    // 3. Command lookup — repeated cache hit (late PATH binary, tests earlierDirs stat storm)
    const lateCmd = resolveCommandPath("pnpm") ? "pnpm" : "git";
    results.push(
      await bench(
        "cmd_lookup_hit_repeat",
        `resolveCommandPath("${lateCmd}", 50x hit)`,
        5,
        () => {
          for (let j = 0; j < 50; j += 1) {
            resolveCommandPath(lateCmd);
          }
        },
        { warmup: 1, unitLabel: "50 calls" },
      ),
    );

    // 4. planCliSpawn — repeated hit & repeated miss
    results.push(
      await bench(
        "plan_cli_spawn_hit",
        'planCliSpawn("git", 50x hit)',
        5,
        () => {
          for (let j = 0; j < 50; j += 1) {
            planCliSpawn("git", ["status"]);
          }
        },
        { warmup: 1, unitLabel: "50 calls" },
      ),
    );
    results.push(
      await bench(
        "plan_cli_spawn_missing",
        "planCliSpawn (repeated missing CLI, 10x)",
        5,
        () => {
          for (let j = 0; j < 10; j += 1) {
            planCliSpawn("__tl_bench_missing_spawn__", ["--version"]);
          }
        },
        { warmup: 1, unitLabel: "10 calls" },
      ),
    );

    // 5. Standalone Windows startup PATH read (sync)
    results.push(
      await bench("win_shell_env_sync", 'readEnvironmentFromWindowsShell(["PATH"])', 3, () => {
        readEnvironmentFromWindowsShell(["PATH"]);
      }),
    );

    // 6. Git install probe (cold)
    const defaultProbe = Effect.runSync(Effect.map(GitInstallProbe, (probe) => probe));
    results.push(
      await bench("git_install_probe", "probeGitInstall (cold PATH + exec-path)", 3, async () => {
        await probeGitInstall(process.env, defaultProbe);
      }),
    );

    // 7. Git read-only plumbings batch via resolveGitLaunch + ProcessRunner
    const processRunnerLayer = ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer));
    const baseRuntimeLayer = Layer.mergeAll(
      NodeServices.layer,
      processRunnerLayer,
      VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)),
      VcsProjectConfig.layer.pipe(Layer.provide(NodeServices.layer)),
    );
    const gitPlumbingCommands: ReadonlyArray<ReadonlyArray<string>> = [
      ["--no-lazy-fetch", "rev-parse", "HEAD^{tree}"],
      ["rev-parse", "--abbrev-ref", "HEAD"],
      ["--no-lazy-fetch", "ls-tree", "-r", "-z", "--full-tree", repoTree],
      ["--no-lazy-fetch", "cat-file", "-t", repoHead],
      ["--no-lazy-fetch", "merge-base", repoHead, repoHead],
      ["worktree", "list", "--porcelain"],
      ["ls-files", "-s", "-z"],
      [
        "--no-lazy-fetch",
        "diff-tree",
        "--no-ext-diff",
        "--no-textconv",
        "--no-commit-id",
        "--name-only",
        "-r",
        repoHead,
      ],
    ];
    results.push(
      await bench(
        "git_read_plumbings_batch",
        "Git read plumbings (8 cmds via ProcessRunner/gitLaunch)",
        5,
        async () => {
          await Effect.runPromise(
            Effect.gen(function* () {
              const runner = yield* ProcessRunner.ProcessRunner;
              for (const args of gitPlumbingCommands) {
                yield* runner.run({
                  command: "git",
                  args,
                  cwd: repoCrlf,
                  env: { GIT_OPTIONAL_LOCKS: "0" },
                });
              }
            }).pipe(Effect.provide(baseRuntimeLayer)),
          );
        },
        { warmup: 1, unitLabel: "8 cmds" },
      ),
    );

    // 8. Cold scratchIndex on 400-file Windows repo with core.autocrlf=true
    const gitDir = path.join(repoCrlf, ".git");
    const runGitForScratch = (
      args: ReadonlyArray<string>,
      env: NodeJS.ProcessEnv,
      options?: { readonly maxOutputBytes?: number },
    ) =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        return yield* runner.run({
          command: "git",
          args,
          cwd: repoCrlf,
          env: { ...env, GIT_OPTIONAL_LOCKS: "0" },
          ...(options?.maxOutputBytes !== undefined
            ? { maxOutputBytes: options.maxOutputBytes }
            : {}),
        });
      }).pipe(Effect.provide(baseRuntimeLayer));

    results.push(
      await bench(
        "scratch_index_cold_crlf",
        "scratchIndex cold stage (400 files, autocrlf=true)",
        3,
        async () => {
          // Clear cached scratch index files and in-memory tree cache between iterations
          for (const entry of fs.readdirSync(gitDir)) {
            if (entry.startsWith(SCRATCH_INDEX_CACHE_PREFIX)) {
              fs.rmSync(path.join(gitDir, entry), { force: true });
            }
          }
          const scratchIndexes = Effect.runSync(
            makeScratchIndexes.pipe(Effect.provide(NodeServices.layer)),
          );
          await Effect.runPromise(
            scratchIndexes
              .withScratchIndex({
                cwd: repoCrlf,
                purpose: "checkpoint",
                tree: repoHead,
                treeIsHead: true,
                stageCheckout: true,
                precomputedDirs: {
                  toplevel: repoCrlf,
                  gitDir,
                  gitCommonDir: gitDir,
                  showPrefix: "",
                  treeId: repoTree,
                },
                git: runGitForScratch,
                onCleanTree: () => Effect.succeed(repoTree),
                use: (indexEnv) =>
                  runGitForScratch(["write-tree"], indexEnv).pipe(
                    Effect.map((r) => r.stdout.trim()),
                  ),
              })
              .pipe(Effect.provide(baseRuntimeLayer)),
          );
        },
      ),
    );

    // 9. VcsDriverRegistry.detect repeated (50x on Git repo)
    const fullVcsLayer = VcsDriverRegistry.layer.pipe(Layer.provide(baseRuntimeLayer));
    const registry = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* VcsDriverRegistry.VcsDriverRegistry;
      }).pipe(Effect.provide(fullVcsLayer)),
    );
    results.push(
      await bench(
        "vcs_driver_detect_50x",
        "VcsDriverRegistry.detect (50x cached Git repo)",
        5,
        async () => {
          await Effect.runPromise(
            Effect.gen(function* () {
              for (let j = 0; j < 50; j += 1) {
                yield* registry.detect({ cwd: repoCrlf });
              }
            }),
          );
        },
        { warmup: 1, unitLabel: "50 calls" },
      ),
    );

    // 10. Atomic file write (50 sequential writes on NTFS)
    const atomicFile = path.join(atomicDir, "settings.json");
    const samplePayload = JSON.stringify({ theme: "dark", updated: Date.now(), items: [1, 2, 3] });
    results.push(
      await bench(
        "atomic_write_50x",
        "writeFileStringAtomically (50 NTFS writes)",
        5,
        async () => {
          await Effect.runPromise(
            Effect.gen(function* () {
              for (let j = 0; j < 50; j += 1) {
                yield* writeFileStringAtomically({
                  filePath: atomicFile,
                  contents: `${samplePayload}\n// ${j}`,
                });
              }
            }).pipe(Effect.provide(NodeServices.layer)),
          );
        },
        { warmup: 1, unitLabel: "50 writes" },
      ),
    );

    // 11. Preview device-tool port scan (Windows PowerShell+WMI vs fast lookup)
    results.push(
      await bench(
        "preview_device_tool_ports",
        "currentDeviceToolPorts() (preview port check)",
        3,
        async () => {
          await currentDeviceToolPorts();
        },
      ),
    );

    // 12. Listening ports scan
    results.push(
      await bench(
        "listening_ports_scan",
        "readListeningPorts() (local server discovery)",
        3,
        async () => {
          await readListeningPorts();
        },
      ),
    );

    // 13. ProjectFaviconResolver miss (40 NTFS probes)
    const faviconResolver = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* ProjectFaviconResolver;
      }).pipe(Effect.provide(ProjectFaviconResolverLive.pipe(Layer.provide(NodeServices.layer)))),
    );
    results.push(
      await bench(
        "favicon_resolver_miss",
        "ProjectFaviconResolver (cold miss dir)",
        5,
        async (i) => {
          const dir = path.join(tempRoot, `no-favicon-${i}`);
          fs.mkdirSync(dir, { recursive: true });
          await Effect.runPromise(faviconResolver.resolvePath(dir));
        },
      ),
    );

    // 14. RepositoryIdentityResolver repeated hits on nested non-git dir
    const repoIdentityResolver = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* RepositoryIdentityResolver;
      }).pipe(Effect.provide(RepositoryIdentityResolverLive.pipe(Layer.provide(baseRuntimeLayer)))),
    );
    await Effect.runPromise(repoIdentityResolver.resolve(emptyProjectDir));
    results.push(
      await bench(
        "repo_identity_hits_50x",
        "RepositoryIdentityResolver.resolve (50x hit)",
        5,
        async () => {
          await Effect.runPromise(
            Effect.gen(function* () {
              for (let j = 0; j < 50; j += 1) {
                yield* repoIdentityResolver.resolve(emptyProjectDir);
              }
            }),
          );
        },
        { warmup: 1, unitLabel: "50 calls" },
      ),
    );

    // 15. Windows ProcessDiagnostics tree query (readProcessRows)
    results.push(
      await bench(
        "process_diagnostics_tree",
        "ProcessDiagnostics.readProcessRows (tree query)",
        3,
        async () => {
          await Effect.runPromise(
            ProcessDiagnostics.readProcessRows("win32").pipe(Effect.provide(NodeServices.layer)),
          );
        },
        { warmup: 1 },
      ),
    );

    // 16. Windows ProcessDiagnostics single-PID name lookup
    results.push(
      await bench(
        "process_diagnostics_name",
        "ProcessDiagnostics.readWindowsProcessName(pid)",
        3,
        async () => {
          await Effect.runPromise(
            ProcessDiagnostics.readWindowsProcessName(process.pid).pipe(
              Effect.provide(NodeServices.layer),
            ),
          );
        },
        { warmup: 1 },
      ),
    );

    // 17. Windows process tree expansion (listProcessTreesAsync)
    results.push(
      await bench(
        "process_tree_async",
        "listProcessTreesAsync([process.pid])",
        5,
        async () => {
          await listProcessTreesAsync([process.pid], 2_000);
        },
        { warmup: 1 },
      ),
    );

    // 18. Git for-each-ref + cat-file batch via ProcessRunner/gitLaunch (6 cmds)
    const gitRefReadCommands: ReadonlyArray<ReadonlyArray<string>> = [
      [
        "--no-lazy-fetch",
        "for-each-ref",
        "--format=%(refname)%09%(committerdate:unix)%09%(symref)",
        "refs/heads",
        "refs/remotes",
      ],
      ["--no-lazy-fetch", "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"],
      ["--no-lazy-fetch", "for-each-ref", "--count=1", "--format=%(refname)", "refs/heads/main"],
      ["--no-lazy-fetch", "cat-file", "commit", `${repoHead}^{commit}`],
      ["--no-lazy-fetch", "cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
      [
        "--no-lazy-fetch",
        "for-each-ref",
        "--format=%(refname:short)\t%(upstream:short)",
        "refs/heads",
      ],
    ];
    results.push(
      await bench(
        "git_for_each_ref_cat_file_6x",
        "Git for-each-ref + cat-file (6 cmds via gitLaunch)",
        5,
        async () => {
          await Effect.runPromise(
            Effect.gen(function* () {
              const runner = yield* ProcessRunner.ProcessRunner;
              for (const args of gitRefReadCommands) {
                yield* runner.run({
                  command: "git",
                  args,
                  cwd: repoCrlf,
                  env: { GIT_OPTIONAL_LOCKS: "0" },
                  ...(args.includes("--batch-check=%(objectname) %(objecttype) %(objectsize)")
                    ? { stdin: `${repoHead}:src/mod-0/file-0.ts\n` }
                    : {}),
                });
              }
            }).pipe(Effect.provide(baseRuntimeLayer)),
          );
        },
        { warmup: 1, unitLabel: "6 cmds" },
      ),
    );

    // 19. GitVcsDriver.checkpoints.checkpointCheckouts (10 refs)
    const benchGitDriver = await Effect.runPromise(
      GitVcsDriver.makeVcsDriverShape().pipe(Effect.provide(baseRuntimeLayer)),
    );
    const checkpointRefs10: CheckpointRef[] = [];
    for (let k = 0; k < 10; k += 1) {
      const ref = CheckpointRef.make(`refs/threadlines/checkpoints/bench-thread/turn/${k}`);
      checkpointRefs10.push(ref);
      execFileSync("git", ["update-ref", ref, repoHead], {
        cwd: repoCrlf,
        windowsHide: true,
      });
    }
    if (benchGitDriver.checkpoints) {
      const driverCheckpoints = benchGitDriver.checkpoints;
      results.push(
        await bench(
          "git_checkpoint_checkouts_10x",
          "GitVcsDriver.checkpointCheckouts (10 refs)",
          5,
          async () => {
            await Effect.runPromise(
              driverCheckpoints.checkpointCheckouts({
                cwd: repoCrlf,
                checkpointRefs: checkpointRefs10,
              }),
            );
          },
          { warmup: 1, unitLabel: "10 refs" },
        ),
      );

      // 20. GitVcsDriver.checkpoints.readRevisionFile (10 files)
      const samplePaths10 = Array.from({ length: 10 }, (_, idx) => `src/mod-${idx}/file-${idx}.ts`);
      results.push(
        await bench(
          "git_read_revision_file_10x",
          "GitVcsDriver.readRevisionFile (10 files)",
          5,
          async () => {
            await Effect.runPromise(
              Effect.forEach(
                samplePaths10,
                (relPath) =>
                  driverCheckpoints.readRevisionFile({
                    cwd: repoCrlf,
                    revision: "HEAD",
                    path: relPath,
                    maxBytes: 1024 * 1024,
                  }),
                { discard: true },
              ),
            );
          },
          { warmup: 1, unitLabel: "10 files" },
        ),
      );
    }

    // 21. WorkspaceEntries re-index on live monorepo after invalidation
    const workspaceLayer = WorkspaceEntriesLive.pipe(
      Layer.provide(WorkspacePathsLive),
      Layer.provide(fullVcsLayer),
      Layer.provide(baseRuntimeLayer),
    );
    const workspaceEntries = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* WorkspaceEntries;
      }).pipe(Effect.provide(workspaceLayer)),
    );
    const liveMonorepoCwd = process.cwd();
    results.push(
      await bench(
        "workspace_index_monorepo_refresh",
        "WorkspaceEntries.list (monorepo refresh)",
        3,
        async () => {
          await Effect.runPromise(
            workspaceEntries
              .invalidate(liveMonorepoCwd)
              .pipe(Effect.andThen(workspaceEntries.list({ cwd: liveMonorepoCwd }))),
          );
        },
        { warmup: 1 },
      ),
    );

    // 22. WorkspaceEntries.browse Windows home directory (known folders)
    results.push(
      await bench(
        "workspace_browse_home",
        'WorkspaceEntries.browse("~\\") (home dir)',
        5,
        async () => {
          await Effect.runPromise(workspaceEntries.browse({ partialPath: "~\\" }));
        },
        { warmup: 1 },
      ),
    );

    // 23. Git ls-files workspace scan pair (tracked+others + ignored-tracked via gitLaunch)
    const gitWorkspaceScanCommands: ReadonlyArray<ReadonlyArray<string>> = [
      [
        "--no-lazy-fetch",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      [
        "--no-lazy-fetch",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--cached",
        "--ignored",
        "--exclude-standard",
        "-z",
      ],
    ];
    results.push(
      await bench(
        "git_ls_files_workspace_pair",
        "Git ls-files workspace scan (2 cmds, 400-file repo)",
        5,
        async () => {
          await Effect.runPromise(
            Effect.gen(function* () {
              const runner = yield* ProcessRunner.ProcessRunner;
              for (const args of gitWorkspaceScanCommands) {
                yield* runner.run({
                  command: "git",
                  args,
                  cwd: repoCrlf,
                  env: { GIT_OPTIONAL_LOCKS: "0" },
                });
              }
            }).pipe(Effect.provide(baseRuntimeLayer)),
          );
        },
        { warmup: 1, unitLabel: "2 cmds" },
      ),
    );

    // 24 & 25. SQLite prepared SELECT throughput + working-set reads on a reopened 40 MiB DB
    const quietSqliteRuntimeLayer = Layer.merge(
      NodeServices.layer,
      Layer.succeed(References.MinimumLogLevel, "Error"),
    );
    const sqliteBenchDbPath = path.join(tempRoot, "sqlite-bench.sqlite");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            CREATE TABLE IF NOT EXISTS bench_kv (
              id TEXT PRIMARY KEY,
              thread_id TEXT NOT NULL,
              seq INTEGER NOT NULL,
              payload TEXT NOT NULL
            )
          `;
          yield* sql`CREATE INDEX IF NOT EXISTS idx_bench_kv_thread ON bench_kv(thread_id, seq)`;
          const pad = "x".repeat(1800);
          yield* sql.withTransaction(
            Effect.gen(function* () {
              for (let i = 0; i < 20_000; i += 1) {
                yield* sql`
                  INSERT INTO bench_kv (id, thread_id, seq, payload)
                  VALUES (${`kv-${i}`}, ${`t-${i % 100}`}, ${i}, ${pad})
                `;
              }
            }),
          );
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
        }).pipe(
          Effect.provide(
            makeSqlitePersistenceLive(sqliteBenchDbPath).pipe(
              Layer.provide(quietSqliteRuntimeLayer),
            ),
          ),
        ),
      ),
    );
    // Re-open the existing 40 MiB database (matching real server startup on an existing install).
    const sqliteBenchLayer = makeSqlitePersistenceLive(sqliteBenchDbPath).pipe(
      Layer.provide(quietSqliteRuntimeLayer),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          results.push(
            yield* Effect.promise(() =>
              bench(
                "sqlite_prepared_select_5000x",
                "NodeSqliteClient prepared SELECT (5,000x)",
                3,
                async () => {
                  await Effect.runPromise(
                    Effect.gen(function* () {
                      for (let i = 0; i < 5_000; i += 1) {
                        yield* sql`SELECT id, seq FROM bench_kv WHERE id = ${`kv-${i % 1000}`}`;
                      }
                    }),
                  );
                },
                { warmup: 1, unitLabel: "5,000 queries" },
              ),
            ),
          );

          // 25. Working-set reads exceeding SQLite page cache (40 MiB DB vs 2 MiB cache -> tests mmap vs ReadFile)
          yield* sql`PRAGMA cache_size = -2048;`;
          results.push(
            yield* Effect.promise(() =>
              bench(
                "sqlite_working_set_reads",
                "SQLite working-set reads (> cache, 200 thread scans)",
                3,
                async () => {
                  await Effect.runPromise(
                    Effect.gen(function* () {
                      for (let pass = 0; pass < 2; pass += 1) {
                        for (let t = 0; t < 100; t += 1) {
                          yield* sql`
                            SELECT id, payload FROM bench_kv
                            WHERE thread_id = ${`t-${t}`}
                            ORDER BY seq ASC
                          `;
                        }
                      }
                    }),
                  );
                },
                { warmup: 1, unitLabel: "200 scans" },
              ),
            ),
          );
        }).pipe(Effect.provide(sqliteBenchLayer)),
      ),
    );

    // 26. StorageMaintenance superseded activity pruning (1,200 activities across 30 threads)
    const maintTemplatePath = path.join(tempRoot, "maint-template.sqlite");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const nowIso = "2026-07-03T00:00:00.000Z";
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
                VALUES ('bench-projector', 100000, ${nowIso})
                ON CONFLICT (projector) DO UPDATE SET last_applied_sequence = excluded.last_applied_sequence
              `;
              yield* sql`
                INSERT INTO projection_projects (
                  project_id, title, workspace_root, default_model_selection_json,
                  scripts_json, created_at, updated_at
                ) VALUES ('proj-bench', 'Bench', 'C:\\bench', NULL, '[]', ${nowIso}, ${nowIso})
              `;
              let seq = 1;
              for (let t = 0; t < 30; t += 1) {
                const threadId = `thread-maint-${t}`;
                const turnId = `turn-maint-${t}`;
                yield* sql`
                  INSERT INTO projection_threads (
                    thread_id, project_id, title, model_selection_json,
                    runtime_mode, interaction_mode, branch, worktree_path,
                    latest_turn_id, created_at, updated_at, deleted_at
                  ) VALUES (
                    ${threadId}, 'proj-bench', ${threadId}, '{}',
                    'full-access', 'default', NULL, NULL,
                    ${turnId}, ${nowIso}, ${nowIso}, NULL
                  )
                `;
                for (let tc = 0; tc < 10; tc += 1) {
                  const callId = `tc-${t}-${tc}`;
                  const payload = JSON.stringify({
                    toolCallId: callId,
                    itemType: "command_execution",
                    command: `echo ${tc}`,
                  });
                  yield* sql`
                    INSERT INTO projection_thread_activities (
                      activity_id, event_sequence, thread_id, turn_id,
                      tone, kind, summary, payload_json, sequence, created_at
                    ) VALUES (
                      ${`act-s-${t}-${tc}`}, ${seq++}, ${threadId}, ${turnId},
                      'info', 'tool.started', 'start', ${payload}, ${seq}, ${nowIso}
                    )
                  `;
                  for (let u = 0; u < 2; u += 1) {
                    yield* sql`
                      INSERT INTO projection_thread_activities (
                        activity_id, event_sequence, thread_id, turn_id,
                        tone, kind, summary, payload_json, sequence, created_at
                      ) VALUES (
                        ${`act-u-${t}-${tc}-${u}`}, ${seq++}, ${threadId}, ${turnId},
                        'info', 'tool.updated', 'update', ${payload}, ${seq}, ${nowIso}
                      )
                    `;
                  }
                  yield* sql`
                    INSERT INTO projection_thread_activities (
                      activity_id, event_sequence, thread_id, turn_id,
                      tone, kind, summary, payload_json, sequence, created_at
                    ) VALUES (
                      ${`act-c-${t}-${tc}`}, ${seq++}, ${threadId}, ${turnId},
                      'info', 'tool.completed', 'done', ${payload}, ${seq}, ${nowIso}
                    )
                  `;
                }
              }
            }),
          );
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
        }).pipe(
          Effect.provide(
            makeSqlitePersistenceLive(maintTemplatePath).pipe(
              Layer.provide(quietSqliteRuntimeLayer),
            ),
          ),
        ),
      ),
    );
    const maintRuns = 3;
    const maintCopies = Array.from({ length: maintRuns + 1 }, (_, idx) => {
      const copyPath = path.join(tempRoot, `maint-run-${idx}.sqlite`);
      fs.copyFileSync(maintTemplatePath, copyPath);
      return copyPath;
    });
    // Measure pure `StorageMaintenance.runOnce` with each copy opened outside the timer.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const services: Array<typeof StorageMaintenance.Service> = [];
          for (const copyPath of maintCopies) {
            const maintLayer = StorageMaintenanceLive.pipe(
              Layer.provideMerge(makeSqlitePersistenceLive(copyPath)),
              Layer.provide(quietSqliteRuntimeLayer),
            );
            const built = yield* Layer.build(maintLayer);
            services.push(Context.get(built, StorageMaintenance));
          }
          let maintRunIdx = 0;
          results.push(
            yield* Effect.promise(() =>
              bench(
                "sqlite_storage_maintenance_prune",
                "StorageMaintenance.runOnce (1,200 superseded rows)",
                maintRuns,
                async () => {
                  await Effect.runPromise(
                    services[maintRunIdx++]!.runOnce.pipe(
                      Effect.provideService(References.MinimumLogLevel, "Error"),
                    ),
                  );
                },
                { warmup: 1 },
              ),
            ),
          );
        }),
      ),
    );

    // === Reliability checks ===

    // Check 1: IPv6-only loopback server detected by readListeningPorts()
    const ipv6Server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      ipv6Server.once("error", reject);
      ipv6Server.listen(0, "::1", () => resolve());
    });
    const ipv6Addr = ipv6Server.address();
    const ipv6Port = typeof ipv6Addr === "object" && ipv6Addr ? ipv6Addr.port : 0;
    try {
      const ports = await readListeningPorts();
      const found = ports?.some((p) => p.port === ipv6Port) ?? false;
      checks.push({
        id: "ipv6_listening_port_detection",
        label: "readListeningPorts detects IPv6 [::1] listener",
        pass: found,
        detail: found
          ? `detected [::1]:${ipv6Port}`
          : `MISSED [::1]:${ipv6Port} (found ${ports?.length ?? 0} ports)`,
      });
    } finally {
      await new Promise<void>((resolve) => ipv6Server.close(() => resolve()));
    }

    // Check 2: Selective checkpoint line-region revert on Windows CRLF file
    try {
      const crlfRevertRepo = createTempRepo(tempRoot, 5, true);
      const targetFile = path.join(crlfRevertRepo, "src", "mod-0", "file-0.ts");
      const git = (args: ReadonlyArray<string>) =>
        execFileSync("git", args, {
          cwd: crlfRevertRepo,
          encoding: "utf8",
          windowsHide: true,
        }).trim();
      // Force checkout so working copy has CRLF under core.autocrlf=true
      fs.rmSync(targetFile);
      git(["checkout", "--", "src/mod-0/file-0.ts"]);
      const beforeCommit = git(["rev-parse", "HEAD"]);
      const originalDisk = fs.readFileSync(targetFile, "utf8");
      const editedDisk = originalDisk.replace("item-0", "item-0-edited");
      fs.writeFileSync(targetFile, editedDisk, "utf8");
      git(["add", "src/mod-0/file-0.ts"]);
      git(["commit", "-q", "-m", "edit file-0"]);
      const afterCommit = git(["rev-parse", "HEAD"]);
      const gitDriver = await Effect.runPromise(
        GitVcsDriver.makeVcsDriverShape().pipe(Effect.provide(baseRuntimeLayer)),
      );
      if (!gitDriver.checkpoints) {
        throw new Error("GitVcsDriver checkpoints capability unavailable");
      }
      const reverted = await Effect.runPromise(
        gitDriver.checkpoints.restoreCheckpointFileEdits({
          cwd: crlfRevertRepo,
          path: "src/mod-0/file-0.ts",
          steps: [{ fromCommit: afterCommit, toCommit: beforeCommit }],
        }),
      );
      const afterDisk = fs.readFileSync(targetFile, "utf8");
      const restoredCleanly = reverted && afterDisk === originalDisk;
      checks.push({
        id: "crlf_selective_checkpoint_revert",
        label: "restoreCheckpointFileEdits works on Windows CRLF file",
        pass: restoredCleanly,
        detail: restoredCleanly
          ? "reverted cleanly preserving CRLF"
          : `reverted=${reverted}, matchesOriginal=${afterDisk === originalDisk}`,
      });
    } catch (error) {
      checks.push({
        id: "crlf_selective_checkpoint_revert",
        label: "restoreCheckpointFileEdits works on Windows CRLF file",
        pass: false,
        detail: `threw: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // Check 3: pnpm-style .cmd shim unwrapped directly to node.exe (no cmd.exe shell)
    const pnpmShimDir = path.join(tempRoot, "pnpm-shims");
    const pnpmScript = path.join(pnpmShimDir, "global", "5", "node_modules", "demo", "cli.js");
    fs.mkdirSync(path.dirname(pnpmScript), { recursive: true });
    fs.writeFileSync(pnpmScript, "console.log('ok');\n", "utf8");
    const pnpmShim = path.join(pnpmShimDir, "demo-pnpm.cmd");
    fs.writeFileSync(
      pnpmShim,
      [
        "@ECHO off",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\global\\5\\node_modules\\demo\\cli.js" %*',
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
      ].join("\r\n") + "\r\n",
      "utf8",
    );
    const pnpmPlan = planCliSpawn("demo-pnpm", ["--help"], {
      ...process.env,
      PATH: `${pnpmShimDir};${process.env.PATH ?? ""}`,
    });
    const pnpmDirect =
      pnpmPlan.options.shell !== true && pnpmPlan.command.toLowerCase().endsWith("node.exe");
    checks.push({
      id: "pnpm_cmd_shim_direct_node",
      label: "planCliSpawn unwraps pnpm .cmd shim directly to node.exe",
      pass: pnpmDirect,
      detail: pnpmDirect
        ? `direct node (${pnpmPlan.command})`
        : `fell back to shell=${String(pnpmPlan.options.shell)} cmd=${pnpmPlan.command}`,
    });

    // Check 4: ProcessRunner executes .cmd CLI (like Azure CLI az.cmd) without ENOENT
    const azShim = path.join(pnpmShimDir, "fake-az.cmd");
    fs.writeFileSync(azShim, "@echo off\r\necho az-ok %1\r\n", "utf8");
    try {
      const azRes = await Effect.runPromise(
        Effect.gen(function* () {
          const runner = yield* ProcessRunner.ProcessRunner;
          return yield* runner.run({
            command: "fake-az",
            args: ["version"],
            cwd: tempRoot,
            env: { ...process.env, PATH: `${pnpmShimDir};${process.env.PATH ?? ""}` },
          });
        }).pipe(Effect.provide(baseRuntimeLayer)),
      );
      const azPass = azRes.code === 0 && azRes.stdout.includes("az-ok");
      checks.push({
        id: "process_runner_cmd_shim",
        label: "ProcessRunner runs Windows .cmd CLI (like az.cmd)",
        pass: azPass,
        detail: azPass ? `exit 0: ${azRes.stdout.trim()}` : `exit ${azRes.code}`,
      });
    } catch (error) {
      checks.push({
        id: "process_runner_cmd_shim",
        label: "ProcessRunner runs Windows .cmd CLI (like az.cmd)",
        pass: false,
        detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // Check 5: listProcessTreesAsync / listDescendantProcessIdsAsync find Windows child + grandchild PIDs
    let parentProc: ReturnType<typeof spawn> | null = null;
    let grandchildPid: number | null = null;
    try {
      const childScript = `
        const { spawn } = require("node:child_process");
        const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
        process.stdout.write(String(gc.pid) + "\\n");
        setInterval(() => {}, 1000);
      `;
      parentProc = spawn(process.execPath, ["-e", childScript], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      const parentPid = parentProc.pid!;
      grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out waiting for grandchild pid")),
          5_000,
        );
        parentProc!.stdout!.once("data", (chunk: Buffer) => {
          clearTimeout(timer);
          resolve(Number(chunk.toString("utf8").trim()));
        });
      });
      const descendants = await listDescendantProcessIdsAsync(parentPid, 3_000);
      const tree = await listProcessTreesAsync([parentPid], 3_000);
      const foundDescendant = Boolean(descendants?.includes(grandchildPid));
      const foundTree = Boolean(tree?.includes(parentPid) && tree?.includes(grandchildPid));
      checks.push({
        id: "windows_process_tree_descendants",
        label: "listProcessTreesAsync finds Windows child + grandchild PIDs",
        pass: foundDescendant && foundTree,
        detail:
          foundDescendant && foundTree
            ? `found parent=${parentPid}, grandchild=${grandchildPid}`
            : `descendants=${JSON.stringify(descendants)}, tree=${JSON.stringify(tree)} (expected ${grandchildPid})`,
      });
    } catch (error) {
      checks.push({
        id: "windows_process_tree_descendants",
        label: "listProcessTreesAsync finds Windows child + grandchild PIDs",
        pass: false,
        detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      if (grandchildPid) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      if (parentProc?.pid) {
        try {
          process.kill(parentProc.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }

    // Check 6: AntigravityUserConfig Windows directory junctions + split-skill toggle + drive-case match
    try {
      const agyRoot = path.join(tempRoot, "agy-junction-check");
      const userHome = path.join(agyRoot, "home");
      const profileDir = path.join(agyRoot, "profile");
      fs.mkdirSync(path.join(userHome, ".gemini", "config", "skills", "alpha"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(userHome, ".gemini", "config", "skills", "beta"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(userHome, ".gemini", "config", "skills", "alpha", "SKILL.md"),
        "---\nname: alpha\n---\n",
      );
      fs.writeFileSync(
        path.join(userHome, ".gemini", "config", "skills", "beta", "SKILL.md"),
        "---\nname: beta\n---\n",
      );
      fs.writeFileSync(path.join(userHome, ".gemini", "GEMINI.md"), "rule\n");
      const flippedHome = /^[A-Z]:/u.test(userHome)
        ? `${userHome[0]!.toLowerCase()}${userHome.slice(1)}`
        : userHome;
      const p1 = await shareAntigravityUserConfigNow({
        profileDir,
        userHome: flippedHome,
        platform: "win32",
      });
      // Re-run with canonical drive-letter casing after initial junction used lowercase drive.
      const p2 = await setAntigravitySkillDisabled({
        profileDir,
        userHome,
        platform: "win32",
        sharedDir: "config/skills",
        entryName: "beta",
        disabled: true,
      });
      const alphaSplitExists = fs.existsSync(
        path.join(profileDir, "config", "skills", "alpha", "SKILL.md"),
      );
      const betaHidden = !fs.existsSync(path.join(profileDir, "config", "skills", "beta"));
      const p3 = await setAntigravitySkillDisabled({
        profileDir,
        userHome,
        platform: "win32",
        sharedDir: "config/skills",
        entryName: "beta",
        disabled: false,
      });
      const collapsedIsLink = fs
        .lstatSync(path.join(profileDir, "config", "skills"))
        .isSymbolicLink();
      const ok =
        p1.length === 0 &&
        p2.length === 0 &&
        p3.length === 0 &&
        alphaSplitExists &&
        betaHidden &&
        collapsedIsLink;
      checks.push({
        id: "windows_antigravity_junction_split",
        label: "AntigravityUserConfig junctions + split-skill + drive-case match",
        pass: ok,
        detail: ok
          ? "junction share, drive-case split disable, and collapse succeeded"
          : `p1=${JSON.stringify(p1)} p2=${JSON.stringify(p2)} p3=${JSON.stringify(p3)} alpha=${alphaSplitExists} betaHidden=${betaHidden} collapsed=${collapsedIsLink}`,
      });
    } catch (error) {
      checks.push({
        id: "windows_antigravity_junction_split",
        label: "AntigravityUserConfig junctions + split-skill + drive-case match",
        pass: false,
        detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // Check 7: VcsStatusBroadcaster detects deeply nested refs/heads/team/feat/* updates on Windows
    try {
      const watchRepo = path.join(tempRoot, "vcs-watch-nested");
      const nestedDir = path.join(watchRepo, ".git", "refs", "heads", "team", "feat");
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(path.join(watchRepo, ".git", "HEAD"), "ref: refs/heads/team/feat/nested\n");
      fs.writeFileSync(path.join(nestedDir, "nested"), `${"0".repeat(40)}\n`);
      let localStatusCalls = 0;
      const watchLayer = VcsStatusBroadcaster.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(
          Layer.mock(GitWorkflowService.GitWorkflowService)({
            localStatus: () =>
              Effect.sync(() => {
                localStatusCalls += 1;
                return {
                  isRepo: true,
                  hasPrimaryRemote: false,
                  isDefaultRef: false,
                  refName: `feat/nested-${localStatusCalls}`,
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                };
              }),
            remoteStatus: () =>
              Effect.succeed({
                hasUpstream: false,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              }),
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
          }),
        ),
      );
      const detected = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
            const snapshotReady = yield* Deferred.make<void>();
            const updatedReady = yield* Deferred.make<void>();
            yield* Stream.runForEach(
              broadcaster.streamStatus(
                { cwd: watchRepo },
                { automaticRemoteRefreshInterval: Effect.succeed(Duration.zero) },
              ),
              (event) => {
                if (event._tag === "snapshot") {
                  return Deferred.succeed(snapshotReady, undefined).pipe(Effect.ignore);
                }
                if (event._tag === "localUpdated") {
                  return Deferred.succeed(updatedReady, undefined).pipe(Effect.ignore);
                }
                return Effect.void;
              },
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(snapshotReady);
            yield* Effect.sleep(Duration.millis(250));
            for (let attempt = 1; attempt <= 6; attempt += 1) {
              if (Option.isSome(yield* Deferred.poll(updatedReady))) {
                return true;
              }
              fs.writeFileSync(
                path.join(nestedDir, "nested"),
                `${String(attempt).padStart(40, "0")}\n`,
              );
              yield* Effect.sleep(Duration.millis(450));
            }
            return Option.isSome(yield* Deferred.poll(updatedReady));
          }),
        ).pipe(Effect.provide(watchLayer)),
      );
      checks.push({
        id: "windows_vcs_watcher_nested_ref",
        label: "VcsStatusBroadcaster detects slash-nested refs/heads/feat/* update",
        pass: detected,
        detail: detected
          ? `detected nested branch ref update (refreshes=${localStatusCalls})`
          : "MISSED nested branch ref update under .git/refs/heads/feat/",
      });
    } catch (error) {
      checks.push({
        id: "windows_vcs_watcher_nested_ref",
        label: "VcsStatusBroadcaster detects slash-nested refs/heads/feat/* update",
        pass: false,
        detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // Check 8: SQLite configures analysis_limit, steady-state mmap_size on 64-bit Windows, and unmaps cleanly on close
    try {
      const pragmaDbPath = path.join(tempRoot, "pragma-check.sqlite");
      const pragmaLayer = makeSqlitePersistenceLive(pragmaDbPath).pipe(
        Layer.provide(quietSqliteRuntimeLayer),
      );
      const pragmas = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const [mmapRow] = yield* sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
            const [limitRow] = yield* sql<{ readonly analysis_limit: number }>`
              PRAGMA analysis_limit
            `;
            return {
              mmapSize: mmapRow?.mmap_size ?? 0,
              analysisLimit: limitRow?.analysis_limit ?? 0,
            };
          }).pipe(Effect.provide(pragmaLayer)),
        ),
      );
      // Verify file handle & mapped view are completely released on close so Windows unlink succeeds immediately.
      fs.unlinkSync(pragmaDbPath);
      const ok = pragmas.mmapSize > 0 && pragmas.analysisLimit > 0;
      checks.push({
        id: "windows_sqlite_pragmas_and_unmap",
        label: "SQLite sets steady-state mmap_size + analysis_limit and unmaps cleanly",
        pass: ok,
        detail: `mmap_size=${Math.round(pragmas.mmapSize / (1024 * 1024))}MiB, analysis_limit=${pragmas.analysisLimit}, unlink=ok`,
      });
    } catch (error) {
      checks.push({
        id: "windows_sqlite_pragmas_and_unmap",
        label: "SQLite sets steady-state mmap_size + analysis_limit and unmaps cleanly",
        pass: false,
        detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    // Check 9: windowsPowerShellWorker does not block short-lived Windows Node exit for 30s
    try {
      const workerModuleUrl = new URL(
        "../../../packages/shared/src/windowsPowerShellWorker.ts",
        import.meta.url,
      ).href;
      const tStart = performance.now();
      const exitInfo = await new Promise<{
        readonly code: number | null;
        readonly timedOut: boolean;
      }>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { runWindowsPowerShellQuery } from ${JSON.stringify(workerModuleUrl)}; const out = await runWindowsPowerShellQuery("Write-Output 'ping'", 4000); if (!out || !out.includes("ping")) process.exit(2);`,
          ],
          { stdio: "ignore", windowsHide: true },
        );
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          resolve({ code: null, timedOut: true });
        }, 5_000);
        child.once("exit", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ code, timedOut: false });
        });
      });
      const elapsedMs = Math.round(performance.now() - tStart);
      const ok = !exitInfo.timedOut && exitInfo.code === 0;
      checks.push({
        id: "windows_ps_worker_clean_exit",
        label: "windowsPowerShellWorker allows clean Node exit without 30s hang",
        pass: ok,
        detail: ok
          ? `exited cleanly in ${elapsedMs}ms`
          : exitInfo.timedOut
            ? `HUNG >5000ms waiting on idle PowerShell worker stdio pipes`
            : `exited with code ${String(exitInfo.code)} in ${elapsedMs}ms`,
      });
    } catch (error) {
      checks.push({
        id: "windows_ps_worker_clean_exit",
        label: "windowsPowerShellWorker allows clean Node exit without 30s hang",
        pass: false,
        detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    const cpus = os.cpus();
    const report: BenchReport = {
      timestamp: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model ?? "unknown",
      cpuCount: cpus.length,
      benchmarks: results,
      checks,
    };

    if (jsonOut) {
      fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
      fs.writeFileSync(jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    let baselineMap: Map<string, BenchResult> | null = null;
    if (compareWith && fs.existsSync(compareWith)) {
      const baseline = JSON.parse(fs.readFileSync(compareWith, "utf8")) as BenchReport;
      baselineMap = new Map(baseline.benchmarks.map((b) => [b.id, b]));
    }

    console.log(
      `\nThreadlines Windows Benchmark — ${report.platform}/${report.arch}, Node ${report.nodeVersion}, ${report.cpuModel} (${report.cpuCount} threads)\n`,
    );
    console.log(
      baselineMap
        ? `${"Benchmark".padEnd(50)} ${"Before".padStart(10)} ${"After".padStart(10)} ${"Speedup".padStart(10)}`
        : `${"Benchmark".padEnd(50)} ${"Median".padStart(10)} ${"Min".padStart(10)} ${"Max".padStart(10)}`,
    );
    console.log("-".repeat(84));
    for (const r of results) {
      const before = baselineMap?.get(r.id);
      if (before) {
        const ratio = r.medianMs > 0 ? before.medianMs / r.medianMs : Number.POSITIVE_INFINITY;
        const speedup =
          ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`;
        console.log(
          `${r.label.padEnd(50)} ${`${before.medianMs.toFixed(1)}ms`.padStart(10)} ${`${r.medianMs.toFixed(1)}ms`.padStart(10)} ${speedup.padStart(14)}`,
        );
      } else {
        console.log(
          `${r.label.padEnd(50)} ${`${r.medianMs.toFixed(1)}ms`.padStart(10)} ${`${r.minMs.toFixed(1)}ms`.padStart(10)} ${`${r.maxMs.toFixed(1)}ms`.padStart(10)}`,
        );
      }
    }

    console.log("\nWindows Reliability Checks:");
    console.log("-".repeat(84));
    for (const check of checks) {
      console.log(`[${check.pass ? "PASS" : "FAIL"}] ${check.label} — ${check.detail}`);
    }
    console.log("");
  } finally {
    disposeGitBatchReaders();
    teardownWindowsPowerShellWorker();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

void main();
