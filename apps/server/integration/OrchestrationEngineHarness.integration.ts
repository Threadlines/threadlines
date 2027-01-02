// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ApprovalRequestId,
  CodexSettings,
  ProviderDriverKind,
  type OrchestrationEvent,
  type OrchestrationThread,
  ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { CheckpointRevertLive } from "../src/checkpointing/Layers/CheckpointRevert.ts";
import { CheckpointRevert } from "../src/checkpointing/Services/CheckpointRevert.ts";
import { CheckpointStoreLive } from "../src/checkpointing/Layers/CheckpointStore.ts";
import { CheckpointStore } from "../src/checkpointing/Services/CheckpointStore.ts";
import { TextGeneration, type TextGenerationShape } from "../src/textGeneration/TextGeneration.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../src/persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../src/persistence/Layers/OrchestrationEventStore.ts";
import { McpAppCallRepositoryLive } from "../src/persistence/Layers/McpAppCalls.ts";
import { ProjectionCheckpointRepositoryLive } from "../src/persistence/Layers/ProjectionCheckpoints.ts";
import { ProjectionPendingApprovalRepositoryLive } from "../src/persistence/Layers/ProjectionPendingApprovals.ts";
import { ProjectionTurnRepositoryLive } from "../src/persistence/Layers/ProjectionTurns.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../src/persistence/Layers/ProviderSessionRuntime.ts";
import { makeSqlitePersistenceLive } from "../src/persistence/Layers/Sqlite.ts";
import { ProjectionCheckpointRepository } from "../src/persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionPendingApprovalRepository } from "../src/persistence/Services/ProjectionPendingApprovals.ts";
import { makeAdapterRegistryMock } from "../src/provider/testUtils/providerAdapterRegistryMock.ts";
import { ProviderAdapterRegistry } from "../src/provider/Services/ProviderAdapterRegistry.ts";
import type { ProviderAdapterShape } from "../src/provider/Services/ProviderAdapter.ts";
import type { ProviderAdapterError } from "../src/provider/Errors.ts";
import type { ProviderSessionDirectory } from "../src/provider/Services/ProviderSessionDirectory.ts";
import { ProviderSessionDirectoryLive } from "../src/provider/Layers/ProviderSessionDirectory.ts";
import { ServerSettingsService } from "../src/serverSettings.ts";
import { AgentPages } from "../src/pages/AgentPages.ts";
import { McpApps } from "../src/mcpApps/McpApps.ts";
import { makeProviderServiceLive } from "../src/provider/Layers/ProviderService.ts";
import { makeCodexAdapter } from "../src/provider/Layers/CodexAdapter.ts";
import {
  NoOpProviderEventLoggers,
  ProviderEventLoggers,
} from "../src/provider/Layers/ProviderEventLoggers.ts";
import { ProviderService } from "../src/provider/Services/ProviderService.ts";
import { AnalyticsService } from "../src/telemetry/Services/AnalyticsService.ts";
import { ScheduledRunTurnEnds } from "../src/orchestration/Services/ScheduledRunTurnEnds.ts";
import { CheckpointReactorLive } from "../src/orchestration/Layers/CheckpointReactor.ts";
import { ProjectSetupScriptRunner } from "../src/project/Services/ProjectSetupScriptRunner.ts";
import { RepositoryIdentityResolverLive } from "../src/project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "../src/orchestration/Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../src/orchestration/Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../src/orchestration/Layers/ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBusTest } from "../src/orchestration/Layers/RuntimeReceiptBus.ts";
import { OrchestrationReactorLive } from "../src/orchestration/Layers/OrchestrationReactor.ts";
import { ChildThreadReactor } from "../src/orchestration/Services/ChildThreadReactor.ts";
import { GoalWaitReactor } from "../src/orchestration/Services/GoalWaitReactor.ts";
import { ProviderCommandReactorLive } from "../src/orchestration/Layers/ProviderCommandReactor.ts";
import { ThreadContextSeedBuilderLive } from "../src/provider/contextSeed/ThreadContextSeedBuilder.ts";
import { ProviderRuntimeIngestionLive } from "../src/orchestration/Layers/ProviderRuntimeIngestion.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../src/orchestration/Services/OrchestrationEngine.ts";
import { ThreadBootstrapLive } from "../src/orchestration/Layers/ThreadBootstrap.ts";
import { ThreadDeletionReactorLive } from "../src/orchestration/Layers/ThreadDeletionReactor.ts";
import { ThreadBootstrap } from "../src/orchestration/Services/ThreadBootstrap.ts";
import { ThreadDeletionReactor } from "../src/orchestration/Services/ThreadDeletionReactor.ts";
import { ThreadDiffStatBaselineReactor } from "../src/orchestration/Services/ThreadDiffStatBaselineReactor.ts";
import { VerificationReactor } from "../src/orchestration/Services/VerificationReactor.ts";
import { OrchestrationReactor } from "../src/orchestration/Services/OrchestrationReactor.ts";
import { ProjectionSnapshotQuery } from "../src/orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  RuntimeReceiptBus,
  type OrchestrationRuntimeReceipt,
} from "../src/orchestration/Services/RuntimeReceiptBus.ts";

import {
  makeTestProviderAdapterHarness,
  type TestProviderAdapterHarness,
} from "./TestProviderAdapter.integration.ts";
import { deriveServerPaths, ServerConfig, type ServerConfigShape } from "../src/config.ts";
import { WorkspaceEntriesLive } from "../src/workspace/Layers/WorkspaceEntries.ts";
import { WorkspacePathsLive } from "../src/workspace/Layers/WorkspacePaths.ts";
import { makeTerminalManagerWithOptions } from "../src/terminal/Layers/Manager.ts";
import { layer as NodePtyLive } from "../src/terminal/Layers/NodePTY.ts";
import { TerminalManager } from "../src/terminal/Services/Manager.ts";
import { PtyAdapter } from "../src/terminal/Services/PTY.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import { VcsStatusBroadcaster } from "../src/vcs/VcsStatusBroadcaster.ts";
import { GitManager } from "../src/git/GitManager.ts";
import {
  GitWorkflowService,
  layer as GitWorkflowServiceLive,
} from "../src/git/GitWorkflowService.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import { ThreadSessionAdmissionPermissive } from "../src/provider/Services/ThreadSessionAdmission.ts";
import {
  SecretScrubber,
  type SecretScrubberShape,
  makeSecretScrubber,
} from "../src/secrets/SecretScrubber.ts";

const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

function runGit(cwd: string, args: ReadonlyArray<string>) {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
}

const initializeGitWorkspace = Effect.fn(function* (cwd: string) {
  runGit(cwd, ["init", "--initial-branch=main"]);
  runGit(cwd, ["config", "user.email", "test@example.com"]);
  runGit(cwd, ["config", "user.name", "Test User"]);
  const fileSystem = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  yield* fileSystem.writeFileString(join(cwd, "README.md"), "v1\n");
  runGit(cwd, ["add", "."]);
  runGit(cwd, ["commit", "-m", "Initial"]);
});

export function gitRefExists(cwd: string, ref: string): boolean {
  try {
    runGit(cwd, ["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

export function gitShowFileAtRef(cwd: string, ref: string, filePath: string): string {
  return runGit(cwd, ["show", `${ref}:${filePath}`]);
}

class WaitForTimeoutError extends Schema.TaggedError<WaitForTimeoutError>()("WaitForTimeoutError", {
  description: Schema.String,
}) {}

function waitFor<A, E>(
  read: Effect.Effect<A, E>,
  predicate: (value: A) => boolean,
  description: string,
  timeoutMs?: number,
): Effect.Effect<A, never>;
function waitFor<A, B extends A, E>(
  read: Effect.Effect<A, E>,
  predicate: (value: A) => value is B,
  description: string,
  timeoutMs?: number,
): Effect.Effect<B, never>;
function waitFor<A, E>(
  read: Effect.Effect<A, E>,
  predicate: (value: A) => boolean,
  description: string,
  timeoutMs = 40_000,
): Effect.Effect<A, never> {
  const RETRY_SIGNAL = "wait_for_retry";
  const retryIntervalMs = 10;
  const maxRetries = Math.max(0, Math.floor(timeoutMs / retryIntervalMs));
  const retrySchedule = Schedule.spaced(`${retryIntervalMs} millis`);

  return read.pipe(
    Effect.filterOrFail(predicate, () => RETRY_SIGNAL),
    Effect.retry({
      schedule: retrySchedule,
      times: maxRetries,
      while: (error) => error === RETRY_SIGNAL,
    }),
    Effect.mapError((error) =>
      error === RETRY_SIGNAL ? new WaitForTimeoutError({ description }) : error,
    ),
    Effect.orDie,
  );
}

class OrchestrationHarnessRuntimeError extends Schema.TaggedError<OrchestrationHarnessRuntimeError>()(
  "OrchestrationHarnessRuntimeError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const tryRuntimePromise = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new OrchestrationHarnessRuntimeError({ operation, cause }),
  });

export interface OrchestrationIntegrationHarness {
  readonly rootDir: string;
  readonly workspaceDir: string;
  readonly dbPath: string;
  readonly adapterHarness: TestProviderAdapterHarness | null;
  readonly engine: OrchestrationEngineShape;
  readonly snapshotQuery: ProjectionSnapshotQuery["Service"];
  readonly providerService: ProviderService["Service"];
  readonly checkpointStore: CheckpointStore["Service"];
  readonly checkpointRepository: ProjectionCheckpointRepository["Service"];
  readonly pendingApprovalRepository: ProjectionPendingApprovalRepository["Service"];
  /** Starts threads in worktrees of their own; only with `realGit`. */
  readonly bootstrap: ThreadBootstrap["Service"] | null;
  /** Real shells; only with `realTerminals`. */
  readonly terminals: TerminalManager["Service"] | null;
  /** What the revert dialog sends with every file checked. */
  readonly selectAllFiles: (
    threadId: ThreadId,
    turnCount: number,
  ) => Effect.Effect<
    {
      readonly type: "thread.checkpoint.revert-files";
      readonly turnCount: number;
      readonly files: ReadonlyArray<string>;
      readonly expectedTurnId: TurnId | null | undefined;
      readonly expectedCheckpoint: string | null | undefined;
    },
    never
  >;
  readonly waitForThread: (
    threadId: string,
    predicate: (thread: OrchestrationThread) => boolean,
    timeoutMs?: number,
  ) => Effect.Effect<OrchestrationThread, never>;
  readonly waitForDomainEvent: (
    predicate: (event: OrchestrationEvent) => boolean,
    timeoutMs?: number,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEvent>, never>;
  readonly waitForPendingApproval: (
    requestId: string,
    predicate: (row: {
      readonly status: "pending" | "resolved";
      readonly decision: "accept" | "acceptForSession" | "decline" | "cancel" | null;
      readonly resolvedAt: string | null;
    }) => boolean,
    timeoutMs?: number,
  ) => Effect.Effect<
    {
      readonly status: "pending" | "resolved";
      readonly decision: "accept" | "acceptForSession" | "decline" | "cancel" | null;
      readonly resolvedAt: string | null;
    },
    never
  >;
  readonly waitForReceipt: {
    (
      predicate: (receipt: OrchestrationRuntimeReceipt) => boolean,
      timeoutMs?: number,
    ): Effect.Effect<OrchestrationRuntimeReceipt, never>;
    <Receipt extends OrchestrationRuntimeReceipt>(
      predicate: (receipt: OrchestrationRuntimeReceipt) => receipt is Receipt,
      timeoutMs?: number,
    ): Effect.Effect<Receipt, never>;
  };
  readonly dispose: Effect.Effect<void, never>;
}

/**
 * A real provider adapter to run instead of the scripted test adapter: the
 * real Codex binary (`realCodex`), or an adapter built on a recorded
 * transport (replay tests, integration/replay/).
 */
export interface RealProviderAdapter {
  readonly kind: ProviderDriverKind;
  readonly make: Effect.Effect<
    ProviderAdapterShape<ProviderAdapterError>,
    never,
    Layer.Success<typeof NodeServices.layer> | ServerConfig | ProviderSessionDirectory | Scope.Scope
  >;
}

interface MakeOrchestrationIntegrationHarnessOptions {
  readonly provider?: ProviderDriverKind;
  readonly realCodex?: boolean;
  readonly realAdapter?: (paths: {
    readonly rootDir: string;
    readonly workspaceDir: string;
  }) => RealProviderAdapter;
  readonly serverSettings?: Parameters<typeof ServerSettingsService.layerTest>[0];
  readonly serverConfigPatch?: Partial<ServerConfigShape>;
  /** One registry of watched keys shared by the provider hook and ingestion. Absent: an empty one. */
  readonly secretScrubber?: SecretScrubberShape;
  /**
   * Opens the app on the data already in this folder, as a relaunch does: an
   * earlier harness's `rootDir`, or one a test filled. Absent: a new folder.
   */
  readonly rootDir?: string;
  /**
   * Turns are `<prefix>-1`, `<prefix>-2`… Which turns still owe a snapshot is
   * remembered per process, so a test about that needs ids no other test used.
   */
  readonly turnIdPrefix?: string;
  /** Start a new test folder with a private copy of the empty, migrated database. */
  readonly reuseEmptyDatabase?: boolean;
  /** Worktrees and branches are made by git itself, and `bootstrap` is there to ask for them. */
  readonly realGit?: boolean;
  /** Terminals run real shells, and deleting a thread cleans up after it. */
  readonly realTerminals?: boolean;
}

/** Terminals as the app runs them, in a plain shell that reads none of the user's own setup. */
const terminalManagerLayer = Layer.effect(
  TerminalManager,
  Effect.gen(function* () {
    const { terminalLogsDir, baseDir } = yield* ServerConfig;
    return yield* makeTerminalManagerWithOptions({
      logsDir: terminalLogsDir,
      ptyAdapter: yield* PtyAdapter,
      shellResolver: () => "/bin/sh",
      env: { PATH: process.env.PATH, HOME: baseDir },
      processKillGraceMs: 100,
    });
  }),
).pipe(Layer.provide(NodePtyLive));

const realCodexAdapter: RealProviderAdapter = {
  kind: ProviderDriverKind.make("codex"),
  make: Effect.gen(function* () {
    const codexSettings = yield* decodeCodexSettings({});
    return yield* makeCodexAdapter(codexSettings);
  }).pipe(Effect.orDie),
};

// Each test file migrates one empty database. Only its bytes survive between cases.
let emptyDatabase: Uint8Array | undefined;

export const makeOrchestrationIntegrationHarness = (
  options?: MakeOrchestrationIntegrationHarnessOptions,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;

    const provider = options?.provider ?? ProviderDriverKind.make("codex");
    const secretScrubberLayer = Layer.succeed(
      SecretScrubber,
      options?.secretScrubber ?? makeSecretScrubber(),
    );
    const makeProviderServiceWithScrubber = () =>
      makeProviderServiceLive().pipe(Layer.provide(secretScrubberLayer));
    const useRealAdapter = options?.realCodex === true || options?.realAdapter !== undefined;
    const adapterHarness = useRealAdapter
      ? null
      : yield* makeTestProviderAdapterHarness({
          provider,
          // A real agent never repeats a turn id the saved threads already have.
          ...(options?.turnIdPrefix !== undefined
            ? { turnIdPrefix: options.turnIdPrefix }
            : options?.rootDir !== undefined
              ? { turnIdPrefix: "reopened-turn" }
              : {}),
        });
    const fakeRegistry = adapterHarness
      ? Layer.succeed(
          ProviderAdapterRegistry,
          makeAdapterRegistryMock({ [adapterHarness.provider]: adapterHarness.adapter }),
        )
      : null;
    const rootDir =
      options?.rootDir ??
      (yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-orchestration-integration-",
      }));
    const workspaceDir = path.join(rootDir, "workspace");
    const { stateDir, dbPath } = yield* deriveServerPaths(rootDir, undefined).pipe(
      Effect.provideService(Path.Path, path),
    );
    yield* fileSystem.makeDirectory(workspaceDir, { recursive: true });
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    if (!(yield* fileSystem.exists(path.join(workspaceDir, ".git")))) {
      yield* initializeGitWorkspace(workspaceDir);
    }

    const serverConfigLayer = options?.serverConfigPatch
      ? Layer.effect(
          ServerConfig,
          Effect.map(ServerConfig, (base) => ({ ...base, ...options.serverConfigPatch })),
        ).pipe(Layer.provide(ServerConfig.layerTest(workspaceDir, rootDir)))
      : ServerConfig.layerTest(workspaceDir, rootDir);
    if (options?.reuseEmptyDatabase && options.rootDir === undefined && !options.realCodex) {
      if (emptyDatabase) {
        yield* fileSystem.writeFile(dbPath, emptyDatabase, { flag: "wx" });
      } else {
        // Close the last connection so SQLite checkpoints the WAL before we
        // read the file. No application service has written to it yet.
        yield* Layer.build(
          makeSqlitePersistenceLive(dbPath, { backgroundWalCheckpoint: false }),
        ).pipe(Effect.scoped);
        emptyDatabase = yield* fileSystem.readFile(dbPath);
      }
    }
    const persistenceLayer = makeSqlitePersistenceLive(dbPath);
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    );
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(ProviderSessionRuntimeRepositoryLive),
    );
    const realAdapter =
      options?.realAdapter?.({ rootDir, workspaceDir }) ??
      (options?.realCodex === true ? realCodexAdapter : null);
    const realAdapterRegistry = Layer.effect(
      ProviderAdapterRegistry,
      Effect.gen(function* () {
        const adapter = yield* realAdapter!.make;
        return makeAdapterRegistryMock({ [realAdapter!.kind]: adapter });
      }),
    ).pipe(
      Layer.provideMerge(serverConfigLayer),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(providerSessionDirectoryLayer),
    );
    const providerEventLoggersLayer = Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers);
    const providerLayer = useRealAdapter
      ? makeProviderServiceWithScrubber().pipe(
          Layer.provide(ThreadSessionAdmissionPermissive),
          Layer.provide(providerSessionDirectoryLayer),
          Layer.provide(realAdapterRegistry),
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(providerEventLoggersLayer),
        )
      : makeProviderServiceWithScrubber().pipe(
          Layer.provide(ThreadSessionAdmissionPermissive),
          Layer.provide(providerSessionDirectoryLayer),
          Layer.provide(fakeRegistry!),
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(providerEventLoggersLayer),
        );

    const checkpointStoreLayer = CheckpointStoreLive.pipe(Layer.provide(VcsDriverRegistry.layer));
    const projectionSnapshotQueryLayer = OrchestrationProjectionSnapshotQueryLive;
    const runtimeServicesLayer = Layer.mergeAll(
      projectionSnapshotQueryLayer,
      orchestrationLayer.pipe(Layer.provide(projectionSnapshotQueryLayer)),
      ProjectionCheckpointRepositoryLive,
      ProjectionPendingApprovalRepositoryLive,
      checkpointStoreLayer,
      providerLayer,
      RuntimeReceiptBusTest,
    );
    const serverSettingsLayer = ServerSettingsService.layerTest(options?.serverSettings);
    const runtimeIngestionLayer = ProviderRuntimeIngestionLive.pipe(
      Layer.provide(secretScrubberLayer),
      // No provider publishes a page in these tests.
      Layer.provideMerge(Layer.mock(AgentPages)({ assetsDirOf: () => null })),
      Layer.provideMerge(Layer.mock(McpApps)({ recordCall: () => Effect.void })),
      Layer.provideMerge(runtimeServicesLayer),
      Layer.provideMerge(serverSettingsLayer),
    );
    const gitWorkflowLayer = options?.realGit
      ? GitWorkflowServiceLive.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provide(GitVcsDriver.layer),
          Layer.provide(VcsProcess.layer),
          // Commits, pushes and pull requests, which no harness test makes.
          Layer.provide(Layer.mock(GitManager)({})),
        )
      : Layer.mock(GitWorkflowService)({
          renameBranch: (input: {
            readonly cwd: string;
            readonly oldBranch: string;
            readonly newBranch: string;
          }) => Effect.succeed({ branch: input.newBranch }),
        });
    const textGenerationLayer = Layer.succeed(TextGeneration, {
      generateBranchName: () => Effect.succeed({ branch: "update" }),
      generateThreadTitle: () => Effect.succeed({ title: "New thread" }),
    } as unknown as TextGenerationShape);
    const providerCommandReactorLayer = ProviderCommandReactorLive.pipe(
      // Provided before `runtimeServicesLayer` so that layer's
      // `ProjectionSnapshotQuery` feeds the seed builder's dependency.
      Layer.provideMerge(ThreadContextSeedBuilderLive),
      Layer.provideMerge(runtimeServicesLayer),
      Layer.provideMerge(gitWorkflowLayer),
      Layer.provideMerge(textGenerationLayer),
      Layer.provideMerge(serverSettingsLayer),
    );
    const checkpointReactorLayer = CheckpointReactorLive.pipe(
      // This harness runs no scheduler.
      Layer.provide(
        Layer.succeed(ScheduledRunTurnEnds, {
          beforeCaptureEnd: () => Effect.void,
          onTurnEnd: () => Effect.void,
        }),
      ),
      Layer.provideMerge(CheckpointRevertLive.pipe(Layer.provide(runtimeServicesLayer))),
      Layer.provide(ProjectionTurnRepositoryLive),
      Layer.provideMerge(runtimeServicesLayer),
      Layer.provideMerge(
        Layer.succeed(VcsStatusBroadcaster, {
          getStatus: () => Effect.die("getStatus should not be called in this test"),
          refreshLocalStatus: () =>
            Effect.succeed({
              isRepo: true,
              hasPrimaryRemote: false,
              isDefaultRef: true,
              refName: "main",
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
            }),
          refreshStatus: () => Effect.die("refreshStatus should not be called in this test"),
          refreshRemoteStatus: () => Effect.void,
          streamStatus: () => Stream.empty,
          observeLocalStatus: () => Stream.empty,
          observeMissingCheckouts: () => Stream.empty,
        }),
      ),
      Layer.provideMerge(
        WorkspaceEntriesLive.pipe(
          Layer.provide(WorkspacePathsLive),
          Layer.provideMerge(VcsDriverRegistry.layer),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provideMerge(WorkspacePathsLive),
      Layer.provideMerge(VcsProcess.layer),
    );
    const orchestrationReactorLayer = OrchestrationReactorLive.pipe(
      Layer.provideMerge(runtimeIngestionLayer),
      Layer.provideMerge(providerCommandReactorLayer),
      Layer.provideMerge(checkpointReactorLayer),
      Layer.provideMerge(
        options?.realTerminals
          ? ThreadDeletionReactorLive.pipe(
              Layer.provide(McpAppCallRepositoryLive),
              Layer.provideMerge(terminalManagerLayer),
              Layer.provideMerge(runtimeServicesLayer),
              Layer.provide(VcsProcess.layer),
            )
          : Layer.succeed(ThreadDeletionReactor, {
              start: () => Effect.void,
              drain: Effect.void,
            }),
      ),
      Layer.provideMerge(
        Layer.succeed(ChildThreadReactor, {
          start: () => Effect.void,
          cutTurnDealtWith: () => Effect.void,
          drain: Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(GoalWaitReactor, {
          start: () => Effect.void,
          drain: Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(ThreadDiffStatBaselineReactor, {
          start: () => Effect.void,
          drain: Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(VerificationReactor, {
          start: () => Effect.void,
          ensureTurnVerified: () => Effect.void,
          drain: Effect.void,
        }),
      ),
    );
    const threadBootstrapLayer = options?.realGit
      ? ThreadBootstrapLive.pipe(
          Layer.provide(gitWorkflowLayer),
          Layer.provide(
            Layer.mock(VcsStatusBroadcaster)({
              refreshStatus: () => Effect.succeed({} as never),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectSetupScriptRunner)({
              runForThread: () => Effect.succeed({ status: "no-script" }),
            }),
          ),
        )
      : Layer.empty;
    const layer = threadBootstrapLayer.pipe(
      Layer.provideMerge(runtimeServicesLayer),
      Layer.provideMerge(orchestrationReactorLayer),
      Layer.provide(persistenceLayer),
      Layer.provideMerge(RepositoryIdentityResolverLive),
      Layer.provideMerge(serverSettingsLayer),
      Layer.provideMerge(secretScrubberLayer),
      Layer.provideMerge(serverConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    const runtime = ManagedRuntime.make(layer);
    const engine = yield* tryRuntimePromise("load OrchestrationEngine service", () =>
      runtime.runPromise(Effect.service(OrchestrationEngineService)),
    ).pipe(Effect.orDie);
    const reactor = yield* tryRuntimePromise("load OrchestrationReactor service", () =>
      runtime.runPromise(Effect.service(OrchestrationReactor)),
    ).pipe(Effect.orDie);
    const snapshotQuery = yield* tryRuntimePromise("load ProjectionSnapshotQuery service", () =>
      runtime.runPromise(Effect.service(ProjectionSnapshotQuery)),
    ).pipe(Effect.orDie);
    const providerService = yield* tryRuntimePromise("load ProviderService service", () =>
      runtime.runPromise(Effect.service(ProviderService)),
    ).pipe(Effect.orDie);
    const checkpointStore = yield* tryRuntimePromise("load CheckpointStore service", () =>
      runtime.runPromise(Effect.service(CheckpointStore)),
    ).pipe(Effect.orDie);
    const checkpointRepository = yield* tryRuntimePromise(
      "load ProjectionCheckpointRepository service",
      () => runtime.runPromise(Effect.service(ProjectionCheckpointRepository)),
    ).pipe(Effect.orDie);
    const pendingApprovalRepository = yield* tryRuntimePromise(
      "load ProjectionPendingApprovalRepository service",
      () => runtime.runPromise(Effect.service(ProjectionPendingApprovalRepository)),
    ).pipe(Effect.orDie);
    const runtimeReceiptBus = yield* tryRuntimePromise("load RuntimeReceiptBus service", () =>
      runtime.runPromise(Effect.service(RuntimeReceiptBus)),
    ).pipe(Effect.orDie);

    const { bootstrap, terminals } = yield* tryRuntimePromise("load optional services", () =>
      runtime.runPromise(
        Effect.all({
          bootstrap: Effect.serviceOption(ThreadBootstrap),
          terminals: Effect.serviceOption(TerminalManager),
        }),
      ),
    ).pipe(Effect.orDie);

    const scope = yield* Scope.make("sequential");
    // The order the server starts them in (serverRuntimeStartup.ts).
    yield* tryRuntimePromise("start OrchestrationReactor", () =>
      runtime.runPromise(
        reactor
          .start()
          .pipe(Effect.andThen(reactor.continueTurnsCutByRestart), Scope.provide(scope)),
      ),
    ).pipe(Effect.orDie);
    const receiptHistory = yield* Ref.make<ReadonlyArray<OrchestrationRuntimeReceipt>>([]);
    yield* Stream.runForEach(runtimeReceiptBus.streamEventsForTest, (receipt) =>
      Ref.update(receiptHistory, (history) => [...history, receipt]).pipe(Effect.asVoid),
    ).pipe(Effect.forkIn(scope));
    yield* Effect.sleep(10);

    const selectAllFiles: OrchestrationIntegrationHarness["selectAllFiles"] = (
      threadId,
      turnCount,
    ) =>
      tryRuntimePromise("plan a revert", () =>
        runtime.runPromise(
          Effect.flatMap(Effect.service(CheckpointRevert), (revert) =>
            revert.getRevertPlan({ threadId, turnCount }),
          ),
        ),
      ).pipe(
        Effect.map(({ expectedTurnId, expectedCheckpoint, files = [] }) => ({
          type: "thread.checkpoint.revert-files" as const,
          turnCount,
          files: files.flat(),
          expectedTurnId,
          expectedCheckpoint,
        })),
        Effect.orDie,
      );

    const waitForThread: OrchestrationIntegrationHarness["waitForThread"] = (
      threadId,
      predicate,
      timeoutMs,
    ) =>
      waitFor(
        snapshotQuery
          .getSnapshot()
          .pipe(
            Effect.map(
              (snapshot) => snapshot.threads.find((thread) => thread.id === threadId) ?? null,
            ),
          ),
        (thread): thread is OrchestrationThread => thread !== null && predicate(thread),
        `projected thread '${threadId}'`,
        timeoutMs,
      ) as Effect.Effect<OrchestrationThread, never>;

    const waitForDomainEvent: OrchestrationIntegrationHarness["waitForDomainEvent"] = (
      predicate,
      timeoutMs,
    ) =>
      waitFor(
        Stream.runCollect(engine.readEvents(0)).pipe(
          Effect.map((chunk): ReadonlyArray<OrchestrationEvent> => Array.from(chunk)),
        ),
        (events) => events.some(predicate),
        "domain event",
        timeoutMs,
      );

    const waitForPendingApproval: OrchestrationIntegrationHarness["waitForPendingApproval"] = (
      requestId,
      predicate,
      timeoutMs,
    ) =>
      waitFor(
        pendingApprovalRepository
          .getByRequestId({ requestId: ApprovalRequestId.make(requestId) })
          .pipe(
            Effect.map((row) =>
              Option.match(row, {
                onNone: () => null,
                onSome: (value) => ({
                  status: value.status,
                  decision: value.decision,
                  resolvedAt: value.resolvedAt,
                }),
              }),
            ),
          ),
        (
          row,
        ): row is {
          readonly status: "pending" | "resolved";
          readonly decision: "accept" | "acceptForSession" | "decline" | "cancel" | null;
          readonly resolvedAt: string | null;
        } => row !== null && predicate(row),
        `pending approval '${requestId}'`,
        timeoutMs,
      ) as Effect.Effect<
        {
          readonly status: "pending" | "resolved";
          readonly decision: "accept" | "acceptForSession" | "decline" | "cancel" | null;
          readonly resolvedAt: string | null;
        },
        never
      >;

    function waitForReceipt(
      predicate: (receipt: OrchestrationRuntimeReceipt) => boolean,
      timeoutMs?: number,
    ): Effect.Effect<OrchestrationRuntimeReceipt, never>;
    function waitForReceipt<Receipt extends OrchestrationRuntimeReceipt>(
      predicate: (receipt: OrchestrationRuntimeReceipt) => receipt is Receipt,
      timeoutMs?: number,
    ): Effect.Effect<Receipt, never>;
    function waitForReceipt(
      predicate: (receipt: OrchestrationRuntimeReceipt) => boolean,
      timeoutMs?: number,
    ) {
      const readMatchingReceipt = Ref.get(receiptHistory).pipe(
        Effect.map((history) => history.find(predicate)),
      );

      return waitFor(
        readMatchingReceipt,
        (receipt): receipt is OrchestrationRuntimeReceipt => receipt !== undefined,
        "runtime receipt",
        timeoutMs,
      );
    }

    let disposed = false;
    const dispose = Effect.gen(function* () {
      if (disposed) {
        return;
      }
      disposed = true;

      const shutdown = Effect.gen(function* () {
        const closeScopeExit = yield* Effect.exit(Scope.close(scope, Exit.void));
        const disposeRuntimeExit = yield* Effect.exit(Effect.promise(() => runtime.dispose()));

        const failureCause = Exit.isFailure(closeScopeExit)
          ? closeScopeExit.cause
          : Exit.isFailure(disposeRuntimeExit)
            ? disposeRuntimeExit.cause
            : null;

        if (failureCause) {
          return yield* Effect.failCause(failureCause);
        }
      });

      yield* shutdown;
    });

    return {
      rootDir,
      workspaceDir,
      dbPath,
      adapterHarness,
      engine,
      snapshotQuery,
      providerService,
      checkpointStore,
      checkpointRepository,
      pendingApprovalRepository,
      bootstrap: Option.getOrNull(bootstrap),
      terminals: Option.getOrNull(terminals),
      selectAllFiles,
      waitForThread,
      waitForDomainEvent,
      waitForPendingApproval,
      waitForReceipt,
      dispose,
    } satisfies OrchestrationIntegrationHarness;
  });
