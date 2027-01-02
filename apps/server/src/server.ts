import type { Server as NodeHttpServerInstance } from "node:http";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";

import { ServerConfig, shouldEnableTransferCompression } from "./config.ts";
import {
  attachmentsRouteLayer,
  otlpTracesProxyRouteLayer,
  pluginIconRouteLayer,
  projectFaviconRouteLayer,
  serverEnvironmentRouteLayer,
  legacyServerEnvironmentRouteLayer,
  staticAndDevRouteLayer,
  browserApiCorsLayer,
} from "./http.ts";
import { scheduleServerCompileCacheFlush } from "./compileCache.ts";
import { fixPath } from "./os-jank.ts";
import { websocketRpcRouteLayer } from "./ws.ts";
import { relayDirectRouteLayer } from "./relay/directRoute.ts";
import { ProjectionThreadRepositoryLive } from "./persistence/Layers/ProjectionThreads.ts";
import { ProjectionProjectRepositoryLive } from "./persistence/Layers/ProjectionProjects.ts";
import { ProjectBriefRepositoryLive } from "./projectContext/ProjectBriefRepository.ts";
import { ProjectContextLive } from "./projectContext/ProjectContext.ts";
import { ProjectNoteRepositoryLive } from "./projectContext/ProjectNoteRepository.ts";
import { ProjectNotesUndoLive } from "./projectContext/ProjectNotesUndo.ts";
import { ProjectInstructionsLive } from "./projectContext/ProjectInstructionsLive.ts";
import { ProjectionTurnRepositoryLive } from "./persistence/Layers/ProjectionTurns.ts";
import { ChatFinderLive } from "./chatReads/ChatFinder.ts";
import { ChatReadAnswersLive } from "./chatReads/ChatReadAnswers.ts";
import { ChatReadGateLive } from "./chatReads/ChatReadGate.ts";
import { ComputerLinkClientLive } from "./links/ComputerLinkClient.ts";
import { ComputerLinkRepositoryLive } from "./links/ComputerLinkRepository.ts";
import { ComputerLinksLive } from "./links/ComputerLinks.ts";
import { LinkMoveRepositoryLive } from "./links/LinkMoveRepository.ts";
import { LinkMovesLive } from "./links/LinkMoves.ts";
import { MoveQueueLive } from "./moves/MoveQueue.ts";
import { ThreadMoveBatchRepositoryLive } from "./moves/ThreadMoveBatchRepository.ts";
import { ThreadActionGateLive } from "./moves/ThreadActionGate.ts";
import { ThreadMovesLive } from "./moves/ThreadMoves.ts";
import { layer as ProcessRunnerLive } from "./processRunner.ts";
import { ProjectSetupRepositoryLive } from "./projectSetup/ProjectSetupRepository.ts";
import { ProjectSetupsLive } from "./projectSetup/ProjectSetups.ts";
import { ProjectSetupSourceLive } from "./projectSetup/ProjectSetupSource.ts";
import { LinkRequestRepositoryLive } from "./links/LinkRequestRepository.ts";
import {
  LinkRequestsLive,
  RemoteRequestGateLive,
  RemoteRequestTurnEndsLive,
} from "./links/LinkRequests.ts";
import { peerRpcRouteLayer } from "./links/peerRoute.ts";
import { RemoteChildReactorLive } from "./links/RemoteChildReactor.ts";
import { ComputerLinkReactorsLive } from "./links/ComputerLinkReactors.ts";
import { ScheduledTaskRepositoryLive } from "./scheduled/ScheduledTaskRepository.ts";
import {
  ScheduledRunTurnEndsLive,
  ScheduledTaskNotesLive,
  ScheduledTasksLive,
} from "./scheduled/ScheduledTasks.ts";
import { localHookRouteLayer } from "./scheduled/webhookRoute.ts";
import { requestPrivacy, requestTracingLayer } from "./httpRequestPrivacy.ts";
import { WebhookTaskRepositoryLive } from "./scheduled/WebhookTaskRepository.ts";
import * as ChildEnvironment from "./process/childEnvironment.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { ProjectionThreadPageRepositoryLive } from "./persistence/Layers/ProjectionThreadPages.ts";
import { layerConfig as SqlitePersistenceLayerLive } from "./persistence/Layers/Sqlite.ts";
import { ServerLifecycleEventsLive } from "./serverLifecycleEvents.ts";
import { AnalyticsServiceLayerLive } from "./telemetry/Layers/AnalyticsService.ts";
import { ProviderReadinessTelemetryLive } from "./telemetry/Layers/ProviderReadinessTelemetry.ts";
import { TokenUsageTelemetryLive } from "./telemetry/TokenUsageTelemetry.ts";
import { ProviderSessionDirectoryLive } from "./provider/Layers/ProviderSessionDirectory.ts";
import { ProviderSessionRuntimeRepositoryLive } from "./persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderAdapterRegistryLive } from "./provider/Layers/ProviderAdapterRegistry.ts";
import { ProviderEventLoggersLive } from "./provider/Layers/ProviderEventLoggers.ts";
import { ProviderServiceLive } from "./provider/Layers/ProviderService.ts";
import { ThreadSessionAdmissionLive } from "./provider/Layers/ThreadSessionAdmission.ts";
import { ProviderSessionReaperLive } from "./provider/Layers/ProviderSessionReaper.ts";
import { ThreadAutoArchiveSweeperLive } from "./orchestration/Layers/ThreadAutoArchiveSweeper.ts";
import { ContinueAtResetSweeperLive } from "./orchestration/Layers/ContinueAtResetSweeper.ts";
import { PullRequestAutomationWatcherLive } from "./orchestration/Layers/PullRequestAutomationWatcher.ts";
import { ThreadPullRequestLinkerLive } from "./orchestration/Layers/ThreadPullRequestLinker.ts";
import { ThreadBootstrapLive } from "./orchestration/Layers/ThreadBootstrap.ts";
import { StandbyWorktreeRepositoryLive } from "./persistence/Layers/StandbyWorktrees.ts";
import { StandbyWorktreePoolLive } from "./vcs/StandbyWorktreePool.ts";
import { WorktreeAutoCleanupSweeperLive } from "./vcs/WorktreeAutoCleanupSweeper.ts";
import { WorktreeBuildFilesLive } from "./vcs/WorktreeBuildFilesLive.ts";
import { BuildFilesLimitLive } from "./storage/BuildFilesLimit.ts";
import { LowSpaceWatchLive } from "./storage/LowSpaceWatch.ts";
import { StorageInsightsLive } from "./storage/StorageInsightsLive.ts";
import { StorageMeasureLive } from "./storage/StorageMeasureLive.ts";
import { WorktreeCleanupScriptsLive } from "./vcs/WorktreeCleanupScripts.ts";
import { CheckpointDiffQueryLive } from "./checkpointing/Layers/CheckpointDiffQuery.ts";
import { ProjectMediaLive } from "./media/ProjectMedia.ts";
import { CheckpointRevertLive } from "./checkpointing/Layers/CheckpointRevert.ts";
import { CheckpointStoreLive } from "./checkpointing/Layers/CheckpointStore.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GiteaApi from "./sourceControl/GiteaApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import { ProviderInstanceRegistryHydrationLive } from "./provider/Layers/ProviderInstanceRegistryHydration.ts";
import { TerminalManagerLive } from "./terminal/Layers/Manager.ts";
import * as GitManager from "./git/GitManager.ts";
import { KeybindingsLive } from "./keybindings.ts";
import { ServerRuntimeStartup, ServerRuntimeStartupLive } from "./serverRuntimeStartup.ts";
import { OrchestrationReactorLive } from "./orchestration/Layers/OrchestrationReactor.ts";
import { RuntimeReceiptBusLive } from "./orchestration/Layers/RuntimeReceiptBus.ts";
import { ProviderRuntimeIngestionLive } from "./orchestration/Layers/ProviderRuntimeIngestion.ts";
import { RealtimeVoiceDevicesLive } from "./orchestration/Layers/RealtimeVoiceDevices.ts";
import { ProviderCommandReactorLive } from "./orchestration/Layers/ProviderCommandReactor.ts";
import { ChildThreadReactorLive } from "./orchestration/Layers/ChildThreadReactor.ts";
import { GoalWaitReactorLive } from "./orchestration/Layers/GoalWaitReactor.ts";
import { VerificationReactorLive } from "./orchestration/Layers/VerificationReactor.ts";
import { CheckReceiptsLive } from "./verification/CheckReceipts.ts";
import { CodeSnapshotsLive } from "./verification/CodeSnapshots.ts";
import { PullRequestReceiptRepositoryLive } from "./verification/PullRequestReceiptRepository.ts";
import { VerificationRunnerLive } from "./verification/VerificationRunner.ts";
import { WorktreePortsLive } from "./worktreePorts/WorktreePorts.ts";
import { ThreadContextSeedBuilderLive } from "./provider/contextSeed/ThreadContextSeedBuilder.ts";
import { CheckpointReactorLive } from "./orchestration/Layers/CheckpointReactor.ts";
import { ThreadDeletionReactorLive } from "./orchestration/Layers/ThreadDeletionReactor.ts";
import { ThreadStorageEstimatorLive } from "./orchestration/Layers/ThreadStorageEstimator.ts";
import { ThreadDiffStatBaselineReactorLive } from "./orchestration/Layers/ThreadDiffStatBaselineReactor.ts";
import { SleepInhibitorLive } from "./power/Layers/SleepInhibitor.ts";
import { SystemWakeLive } from "./power/Layers/SystemWake.ts";
import { StorageMaintenanceDaemonLive } from "./persistence/Layers/StorageMaintenance.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as McpRoomServer from "./mcp/McpRoomServer.ts";
import * as McpPagesServer from "./mcp/McpPagesServer.ts";
import * as McpCommandsServer from "./mcp/McpCommandsServer.ts";
import * as McpComputerServer from "./mcp/McpComputerServer.ts";
import * as McpDeviceServer from "./mcp/McpDeviceServer.ts";
import { mcpElicitationRouteLayer } from "./mcp/McpElicitationBroker.ts";
import * as ComputerControlService from "./computerUse/ComputerControlService.ts";
import * as DeviceChannels from "./device/DeviceChannels.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DeviceThreadReactor from "./device/DeviceThreadReactor.ts";
import * as McpConnectServer from "./outsideAgents/McpConnectServer.ts";
import { AssistantMcpServerLive } from "./assistants/AssistantMcpServer.ts";
import { OtherComputersLive } from "./outsideAgents/OtherComputers.ts";
import { OutsideToolRunnerLive } from "./outsideAgents/OutsideToolRunner.ts";
import { AssistantRelayLive } from "./assistants/AssistantRelayLive.ts";
import { AssistantAlertRepositoryLive } from "./assistants/AssistantAlertRepository.ts";
import { AssistantAlertsLive } from "./assistants/AssistantAlertsLive.ts";
import { AssistantEventsLive } from "./assistants/AssistantEventsLive.ts";
import { AssistantsLive } from "./assistants/AssistantsLive.ts";
import { OutsideAgentConnectionRepositoryLive } from "./outsideAgents/OutsideAgentConnectionRepository.ts";
import { OutsideAgentRequestsLive } from "./outsideAgents/OutsideAgentRequests.ts";
import * as AgentPages from "./pages/AgentPages.ts";
import * as McpApps from "./mcpApps/McpApps.ts";
import { McpAppCallRepositoryLive } from "./persistence/Layers/McpAppCalls.ts";
import * as CommandRuns from "./commandRuns/CommandRuns.ts";
import * as AgentSettingsChanges from "./settingsChanges/AgentSettingsChanges.ts";
import * as AgentSecretRequests from "./secrets/AgentSecretRequests.ts";
import * as SecretScrubber from "./secrets/SecretScrubber.ts";
import { PageFileSweepLive } from "./pages/PageFileSweep.ts";
import { compactDatabaseAtStart } from "./pictures/compactAtStart.ts";
import { PictureFileSweepLive } from "./pictures/PictureFileSweep.ts";
import * as PagePreview from "./pages/preview/PagePreview.ts";
import { ThemeLibraryLive } from "./themes/ThemeLibrary.ts";
import { ThemeLibraryRepositoryLive } from "./themes/ThemeLibraryRepository.ts";
import { ThemeShowcaseLive } from "./themes/ThemeShowcase.ts";
import { ThemeVsCodeLive } from "./themes/ThemeVsCode.ts";
import { ThemeShowcaseRepositoryLive } from "./themes/ThemeShowcaseRepository.ts";
import { ThemeWorkshopLive } from "./themes/ThemeWorkshop.ts";
import { DictationLive } from "./dictation/DictationService.ts";
import * as LocalServers from "./preview/LocalServers.ts";
import * as PreviewAutomationBroker from "./preview/PreviewAutomationBroker.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";
import { ProviderAccountsLive } from "./provider/accounts/ProviderAccounts.ts";
import { AcpRegistryAgentsLive } from "./provider/acpRegistry/AcpRegistryAgents.ts";
import { ProviderAuthSessionsLive } from "./provider/auth/ProviderAuthSessions.ts";
import { ProviderRegistryLive } from "./provider/Layers/ProviderRegistry.ts";
import { OutsideWorkLookupLive } from "./orchestration/Layers/OutsideWorkLookupLive.ts";
import { AgentGitGuardLookupLive } from "./orchestration/Layers/AgentGitGuardLookupLive.ts";
import { agentGitGuardRouteLayer } from "./provider/agentGitGuardRoute.ts";
import { agentZsh } from "./provider/agentZsh.ts";
import { ServerSettingsLive } from "./serverSettings.ts";
import { ProjectFaviconResolverLive } from "./project/Layers/ProjectFaviconResolver.ts";
import { RepositoryIdentityResolverLive } from "./project/Layers/RepositoryIdentityResolver.ts";
import { RepositoryIdentityResolver } from "./project/Services/RepositoryIdentityResolver.ts";
import { WorkspaceEntriesLive } from "./workspace/Layers/WorkspaceEntries.ts";
import { WorkspaceFileSystemLive } from "./workspace/Layers/WorkspaceFileSystem.ts";
import { WorkspacePathsLive } from "./workspace/Layers/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as JjVcsWorkflow from "./vcs/JjVcsWorkflow.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as SourceControlToolMaintenance from "./sourceControl/SourceControlToolMaintenance.ts";
import * as AzureDevOpsAuth from "./sourceControl/AzureDevOpsAuth.ts";
import * as GitHubAuth from "./sourceControl/GitHubAuth.ts";
import * as GitLabAuth from "./sourceControl/GitLabAuth.ts";
import * as SourceControlAuthEvents from "./sourceControl/SourceControlAuthEvents.ts";
import * as ProblemReports from "./sourceControl/ProblemReports.ts";
import * as RepositoryStars from "./sourceControl/RepositoryStars.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import { AutomaticGitFetchSupervisorLive } from "./vcs/AutomaticGitFetchSupervisor.ts";
import * as GitAuthRemediationService from "./git/GitAuthRemediationService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as IssueProviderRegistry from "./issue/IssueProviderRegistry.ts";
import * as IssuesSeenStore from "./issue/IssuesSeenStore.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as JiraApi from "./issue/JiraApi.ts";
import * as CiFailureAlerts from "./ci/CiFailureAlerts.ts";
import * as CiInsights from "./ci/CiInsights.ts";
import * as CiRequestBudget from "./ci/ciRequestBudget.ts";
import * as CiService from "./ci/CiService.ts";
import * as CiProviderRegistry from "./ci/CiProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestViewedFilesStore from "./pullRequest/PullRequestViewedFilesStore.ts";
import * as PullRequestObservations from "./pullRequest/PullRequestObservations.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import { ProjectSetupScriptRunnerLive } from "./project/Layers/ProjectSetupScriptRunner.ts";
import { ObservabilityLive } from "./observability/Layers/Observability.ts";
import { ServerEnvironmentLive } from "./environment/Layers/ServerEnvironment.ts";
import {
  authBearerBootstrapRouteLayer,
  authBootstrapRouteLayer,
  authClientsRevokeOthersRouteLayer,
  authClientsRenameRouteLayer,
  authClientsRevokeRouteLayer,
  authClientsRouteLayer,
  authPairingLinksRevokeRouteLayer,
  authPairingLinksRouteLayer,
  authPairingCredentialRouteLayer,
  authSessionRouteLayer,
  authWebSocketTokenRouteLayer,
} from "./auth/http.ts";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { outsideAgentSignInRouteLayer } from "./outsideAgents/oauthHttp.ts";
import { OutsideAgentConnectionsLive } from "./outsideAgents/OutsideAgentConnectionsLive.ts";
import { PushAlertsLive } from "./pushAlerts/PushAlerts.ts";
import { RelayHost, RelayHostLive } from "./relay/RelayHost.ts";
import { RelayDeviceRepositoryLive } from "./relay/RelayDeviceRepository.ts";
import { formatHostForUrl, isWildcardHost } from "./startupAccess.ts";
import { ServerAuthLive } from "./auth/Layers/ServerAuth.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ThreadCpuUsage from "./diagnostics/ThreadCpuUsage.ts";
import * as StallMonitor from "./observability/StallMonitor.ts";
import { timeStartupLayer } from "./observability/startupStepTimers.ts";
import { databaseUntouchedSinceReboot, serverStartupSteps } from "./startupSteps.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import { OrchestrationLayerLive } from "./orchestration/runtimeLayer.ts";
import { ThreadSearchLive } from "./orchestration/Layers/ThreadSearch.ts";
import { UsageCarriedSessionsLive } from "./usage/UsageCarriedSessions.ts";
import { UsageProjectsLive } from "./usage/UsageProjects.ts";
import { UsageServiceLive } from "./usage/UsageService.ts";
import {
  clearOwnPersistedServerRuntimeState,
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";
import {
  orchestrationDispatchRouteLayer,
  orchestrationProjectCatalogRouteLayer,
} from "./orchestration/http.ts";
import * as NetService from "@threadlines/shared/Net";
import { disableTailscaleServe, ensureTailscaleServe } from "@threadlines/tailscale";

// Effect's default preemptive shutdown waits 20s before finalizing request scopes.
// Threadlines' primary transport is long-lived WebSocket RPC, whose Effect scope
// finalizer already closes the websocket gracefully. Do not add an artificial
// drain before those finalizers get a chance to run.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const NODE_WEBSOCKET_COMPRESSION_OPTIONS = {
  perMessageDeflate: {
    concurrencyLimit: 4,
    zlibDeflateOptions: {
      level: 3,
      memLevel: 7,
    },
    zlibInflateOptions: {
      chunkSize: 10 * 1024,
    },
  },
} as const;

const PtyAdapterLive = Layer.unwrap(
  Effect.gen(function* () {
    if (typeof Bun !== "undefined") {
      const BunPTY = yield* Effect.promise(() => import("./terminal/Layers/BunPTY.ts"));
      return BunPTY.layer;
    } else {
      const NodePTY = yield* Effect.promise(() => import("./terminal/Layers/NodePTY.ts"));
      return NodePTY.layer;
    }
  }),
);

/**
 * Answers 503 on a `node:http` server until the router attaches.
 *
 * {@link HttpServerLive} opens the port when it builds, but `HttpRouter.serve`
 * attaches its `request` listener only after every runtime service has
 * started. Node never answers a request that arrives with no listener (it
 * waits out its 5-minute request timeout), and the desktop's readiness poll
 * lands in that window on every launch, stalling for its full per-request
 * timeout before retrying.
 */
export function answerRequestsWhileStarting(
  server: NodeHttpServerInstance,
): NodeHttpServerInstance {
  server.on("request", (_request, response) => {
    // The router's listener is attached and owns the response.
    if (server.listenerCount("request") > 1) return;
    response.writeHead(503, { "content-type": "text/plain", "retry-after": "1" });
    response.end("Threadlines is starting.\n");
  });
  return server;
}

function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === "::1" ||
    address === "127.0.0.1" ||
    address.startsWith("127.") ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("::ffff:127.")
  );
}

/**
 * Strips `permessage-deflate` from WebSocket upgrade requests originating on
 * loopback so local desktop/browser connections skip zlib overhead even when
 * the server enables compression for LAN/Tailscale peers.
 */
export function disableLoopbackWebsocketCompression(
  server: NodeHttpServerInstance,
): NodeHttpServerInstance {
  server.on("upgrade", (request) => {
    if (!isLoopbackRemoteAddress(request.socket.remoteAddress)) return;
    // Keep compression for remote peers arriving via a local reverse proxy
    // such as Tailscale Serve.
    if (
      request.headers["x-forwarded-for"] !== undefined ||
      request.headers.forwarded !== undefined ||
      request.headers["tailscale-user-login"] !== undefined
    ) {
      return;
    }
    const raw = request.headers["sec-websocket-extensions"];
    if (raw === undefined) return;
    const values = (Array.isArray(raw) ? raw : [raw])
      .flatMap((entry) => entry.split(","))
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && !entry.toLowerCase().startsWith("permessage-deflate"));
    if (values.length === 0) {
      delete request.headers["sec-websocket-extensions"];
    } else {
      request.headers["sec-websocket-extensions"] = values.join(", ");
    }
  });
  return server;
}

const PlatformHttpServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const compressTransfers = shouldEnableTransferCompression(config);
    if (typeof Bun !== "undefined") {
      const BunHttpServer = yield* Effect.promise(
        () => import("@effect/platform-bun/BunHttpServer"),
      );
      return BunHttpServer.layer({
        port: config.port,
        gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
        ...(compressTransfers ? { websocket: { perMessageDeflate: true } } : {}),
        ...(config.host ? { hostname: config.host } : {}),
      });
    } else {
      const [NodeHttpServer, NodeHttp] = yield* Effect.all([
        Effect.promise(() => import("@effect/platform-node/NodeHttpServer")),
        Effect.promise(() => import("node:http")),
      ]);
      return NodeHttpServer.layer(
        () => {
          const httpServer = answerRequestsWhileStarting(NodeHttp.createServer());
          return compressTransfers ? disableLoopbackWebsocketCompression(httpServer) : httpServer;
        },
        {
          host: config.host,
          port: config.port,
          gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
          ...(compressTransfers ? { websocket: NODE_WEBSOCKET_COMPRESSION_OPTIONS } : {}),
        },
      );
    }
  }),
);

const PlatformServicesLive = ChildEnvironment.layer.pipe(
  Layer.provideMerge(
    Layer.unwrap(
      Effect.gen(function* () {
        if (typeof Bun !== "undefined") {
          const { layer } = yield* Effect.promise(() => import("@effect/platform-bun/BunServices"));
          return layer;
        } else {
          const { layer } = yield* Effect.promise(
            () => import("@effect/platform-node/NodeServices"),
          );
          return layer;
        }
      }),
    ),
  ),
);

/**
 * Node's and Bun's HTTP server layers bring plain platform services of their
 * own, which would hide {@link PlatformServicesLive} from every layer above.
 * So it goes on top again: git and the agents must start through its spawner.
 */
export const HttpServerLive = PlatformServicesLive.pipe(Layer.provideMerge(PlatformHttpServerLive));

// Computer links: this server's links to other
// computers and what it does for computers linked to it. Each side's reactor
// starts with the orchestration reactor; runtime ingestion hands turns that
// end in a linked computer's thread to the ledger (RemoteRequestTurnEnds).
const ComputerLinksLayerLive = ComputerLinkReactorsLive.pipe(
  // Moves that wait for their thread watch the links too.
  Layer.provideMerge(MoveQueueLive),
  // Agents finding and reading chats, here and there. The links end what a
  // removed one was allowed to read, so the gate is below them.
  Layer.provideMerge(ChatFinderLive),
  Layer.provideMerge(ChatReadAnswersLive),
  Layer.provideMerge(ComputerLinksLive),
  Layer.provideMerge(RemoteChildReactorLive),
  Layer.provideMerge(ThreadMovesLive),
  Layer.provideMerge(LinkMovesLive),
  Layer.provideMerge(LinkRequestsLive),
  Layer.provideMerge(ComputerLinkClientLive),
  Layer.provideMerge(
    Layer.mergeAll(
      ComputerLinkRepositoryLive,
      LinkRequestRepositoryLive,
      LinkMoveRepositoryLive,
      ThreadMoveBatchRepositoryLive,
      ChatReadGateLive,
    ),
  ),
  Layer.provide(Layer.mergeAll(ProjectionTurnRepositoryLive, ProjectionThreadRepositoryLive)),
  Layer.provide(ServerSecretStoreLive),
);

// Whether a Mac woke only for upkeep (a dark wake): scheduled runs, event
// tasks and continuing at a usage reset start nothing then. One instance,
// shared by both layers below.
const SystemWakeLayerLive = SystemWakeLive.pipe(Layer.provide(ProcessRunnerLive));

// Scheduled tasks: this computer's tasks and
// the scheduler that starts their runs, started with the other reactors;
// runtime ingestion hands every turn's end to it (ScheduledRunTurnEnds), and
// the provider command reactor reads agents' answers from it
// (ScheduledTaskNotes).
//
// Event tasks ride on it: their storage, the
// secret store for signing secrets and `gh` for "Add to GitHub". Their relay
// hooks (RelayHooks) come from the relay layer, which RelayHostLive builds.
const ScheduledTasksLayerLive = Layer.mergeAll(
  ScheduledRunTurnEndsLive,
  ScheduledTaskNotesLive,
).pipe(
  Layer.provideMerge(ScheduledTasksLive),
  Layer.provideMerge(ScheduledTaskRepositoryLive),
  Layer.provide(
    Layer.mergeAll(
      ProjectionProjectRepositoryLive,
      ProjectionTurnRepositoryLive,
      WebhookTaskRepositoryLive,
      ServerSecretStoreLive,
      GitHubCli.layer,
      SystemWakeLayerLive,
    ),
  ),
);

// Setting up a project copied from another computer:
// the reads for a copy of this computer's projects, and the jobs
// that make copies here. Jobs a restart cut short are finished or undone
// as the layer starts.
// A project's brief and notes: the
// app's `projectContext.*` RPCs, the project_note_* tools, and the copy "Set
// up on another computer" carries. An undone turn's note suggestions go.
const ProjectContextLayerLive = ProjectNotesUndoLive.pipe(
  Layer.provide(ProjectionTurnRepositoryLive),
  Layer.provideMerge(ProjectContextLive),
  Layer.provideMerge(Layer.mergeAll(ProjectBriefRepositoryLive, ProjectNoteRepositoryLive)),
  Layer.provide(ProjectionProjectRepositoryLive),
);

const ProjectSetupsLayerLive = Layer.mergeAll(ProjectSetupsLive, ProjectSetupSourceLive).pipe(
  Layer.provideMerge(ProjectSetupRepositoryLive),
  Layer.provideMerge(ProjectContextLayerLive),
  Layer.provide(ProcessRunnerLive),
);

// The Storage page asks the sweeper what is idle, and has it put those away.
// Both clear build files, which first asks the scheduler, links and sessions
// who uses a worktree.
const WorktreeStorageLayerLive = StorageInsightsLive.pipe(
  Layer.provideMerge(LowSpaceWatchLive),
  Layer.provideMerge(WorktreeAutoCleanupSweeperLive),
  Layer.provide(BuildFilesLimitLive),
  Layer.provide(StorageMeasureLive),
  Layer.provideMerge(WorktreeBuildFilesLive),
  Layer.provide(SystemWakeLayerLive),
);

const ReactorLayerLive = Layer.empty.pipe(
  // Phone alerts read the event log, threads and
  // the scheduler's waiting changes from the layers below, and send through
  // the relay; started with the other reactors. The assistants' event record
  // (docs/design/assistants.md) reads the same log with the same checks, from
  // its own cursor, while an assistant connection or an alert target that's
  // on exists. The CI watcher sends a failed main or release run the same way.
  Layer.provideMerge(
    CiFailureAlerts.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(PushAlertsLive, AssistantEventsLive)),
    ),
  ),
  Layer.provideMerge(OrchestrationReactorLive),
  Layer.provideMerge(
    CheckReceiptsLive.pipe(
      Layer.provide(CodeSnapshotsLive),
      Layer.provide(PullRequestReceiptRepositoryLive),
    ),
  ),
  Layer.provideMerge(ProviderCommandReactorLive),
  // Both subscribers need the scheduler below. Capture may need to wait
  // until ingestion has flushed the last words of a scheduled follow-up.
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderRuntimeIngestionLive,
      CheckpointReactorLive.pipe(Layer.provide(ProjectionTurnRepositoryLive)),
    ),
  ),
  // Both reactors above take the remote request layers (optionally), so they
  // come after them. The goal wait reactor (started by the orchestration
  // reactor) and auto-archive sweeper read the scheduler's waiting cards, so
  // they come before it.
  Layer.provideMerge(
    Layer.mergeAll(
      GoalWaitReactorLive,
      ThreadAutoArchiveSweeperLive,
      WorktreeStorageLayerLive,
      RemoteRequestTurnEndsLive,
      RemoteRequestGateLive,
    ),
  ),
  // Ingestion reads who spoke; the WebSocket route notes it.
  Layer.provideMerge(RealtimeVoiceDevicesLive),
  Layer.provideMerge(ScheduledTasksLayerLive),
  Layer.provideMerge(ProjectSetupsLayerLive),
  Layer.provideMerge(ComputerLinksLayerLive),
  Layer.provideMerge(ChildThreadReactorLive),
  Layer.provideMerge(
    Layer.mergeAll(
      ThreadStorageEstimatorLive,
      VerificationReactorLive.pipe(
        Layer.provide(VerificationRunnerLive),
        Layer.provide(CodeSnapshotsLive),
      ),
    ).pipe(Layer.provideMerge(ThreadDeletionReactorLive)),
  ),
  Layer.provideMerge(ThreadDiffStatBaselineReactorLive),
  Layer.provideMerge(SleepInhibitorLive),
  Layer.provideMerge(StorageMaintenanceDaemonLive),
  Layer.provideMerge(Layer.mergeAll(PageFileSweepLive, PictureFileSweepLive)),
  Layer.provideMerge(RuntimeReceiptBusLive),
  Layer.provideMerge(AutomaticGitFetchSupervisorLive),
  Layer.provideMerge(PullRequestAutomationWatcherLive),
  Layer.provideMerge(
    // Adapters ask it before the provider's own scheduling tools (step 3 of
    // docs/design/assistants.md). The pull request watcher and the move share
    // the action gate: no act for a thread lands across its freeze.
    Layer.mergeAll(
      ThreadPullRequestLinkerLive,
      OutsideWorkLookupLive,
      AgentGitGuardLookupLive,
      ThreadActionGateLive,
    ),
  ),
);

const ProviderSessionDirectoryLayerLive = ProviderSessionDirectoryLive.pipe(
  Layer.provide(ProviderSessionRuntimeRepositoryLive),
);

// `ProviderAdapterRegistryLive` is now a facade that resolves kind → adapter
// by looking up the default `ProviderInstance` per driver in the instance
// registry. Adapter construction itself moved inside each driver's
// `create()`; `ProviderEventLoggersLive` owns the shared native/canonical
// NDJSON writers and is provided at the outer runtime layer so both
// `ProviderService` and the per-instance drivers read the same logger pair.
const ProviderLayerLive = ProviderServiceLive.pipe(
  Layer.provide(ProviderAdapterRegistryLive),
  // Watched keys, read back from their files before any provider event
  // passes the hook in ProviderService.
  // The registry itself sits at the bottom of the runtime, for every door.
  Layer.provide(SecretScrubber.loadSavedKeys),
  Layer.provideMerge(ProviderSessionDirectoryLayerLive),
  // The session fence reads the thread's row.
  Layer.provide(ThreadSessionAdmissionLive.pipe(Layer.provide(ProjectionThreadRepositoryLive))),
  // Every session starts with its project's brief, read as it starts.
  Layer.provide(
    ProjectInstructionsLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          ProjectionThreadRepositoryLive,
          ProjectionProjectRepositoryLive,
          ProjectBriefRepositoryLive,
          ProjectNoteRepositoryLive,
        ),
      ),
    ),
  ),
);

/** One resolver, and so one cache, for everything that asks which repository a folder is in. */
const RepositoryIdentityLayerLive = RepositoryIdentityResolverLive.pipe(
  Layer.provide(ServerSecretStoreLive),
);

const PersistenceLayerLive = SqlitePersistenceLayerLive.pipe(timeStartupLayer("databaseMs"));

const VcsDriverRegistryLayerLive = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
);

const SourceControlProviderRegistryLayerLive = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AzureDevOpsCli.layer.pipe(Layer.provide(ServerSecretStoreLive)),
      BitbucketApi.layer.pipe(Layer.provide(ServerSecretStoreLive)),
      GiteaApi.layer.pipe(Layer.provide(ServerSecretStoreLive)),
      GitHubCli.layer,
      GitLabCli.layer,
    ),
  ),
  Layer.provide(ServerSecretStoreLive),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const JjVcsWorkflowLayerLive = JjVcsWorkflow.layer;

const GitManagerLayerLive = GitManager.layer.pipe(
  Layer.provideMerge(ProjectSetupScriptRunnerLive),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(JjVcsWorkflowLayerLive),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
  Layer.provideMerge(TextGeneration.layer),
);

const GitLayerLive = Layer.empty.pipe(
  Layer.provideMerge(GitManagerLayerLive),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(JjVcsWorkflowLayerLive),
);

const GitWorkflowLayerLive = GitWorkflowService.layer.pipe(
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(GitLayerLive),
);

const GitAuthRemediationLayerLive = GitAuthRemediationService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
);

const SourceControlRepositoryServiceLayerLive = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(JjVcsWorkflowLayerLive),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
);

// One provider per host, each owning its own tool. Bitbucket reads over HTTP
// and needs the git driver its client resolves remotes with.
// `ProjectionSnapshotQuery` comes from the orchestration layer merged in below
// the service.
const PullRequestProviderRegistryLayerLive = PullRequestProviderRegistry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AzureDevOpsCli.layer,
      BitbucketApi.layer.pipe(Layer.provide(ServerSecretStoreLive)),
      GiteaApi.layer.pipe(Layer.provide(ServerSecretStoreLive)),
      GitHubCli.layer,
      GitLabCli.layer,
    ).pipe(Layer.provide(GitVcsDriver.layer), Layer.provide(VcsDriverRegistryLayerLive)),
  ),
);

const PullRequestServiceLayerLive = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistryLayerLive),
  Layer.provide(PullRequestViewedFilesStore.layer),
);

const JiraApiLayerLive = JiraApi.layer.pipe(Layer.provide(ServerSecretStoreLive));

const IssueProviderRegistryLayerLive = IssueProviderRegistry.layer.pipe(
  Layer.provide(JiraApiLayerLive),
  Layer.provide(
    Layer.mergeAll(
      AzureDevOpsCli.layer,
      GiteaApi.layer.pipe(Layer.provide(ServerSecretStoreLive)),
      GitHubCli.layer,
      GitLabCli.layer,
    ).pipe(Layer.provide(GitVcsDriver.layer), Layer.provide(VcsDriverRegistryLayerLive)),
  ),
);

const IssueServiceLayerLive = IssueService.layer.pipe(
  Layer.provide(IssueProviderRegistryLayerLive),
  Layer.provide(IssuesSeenStore.layer),
  Layer.provide(JiraApiLayerLive),
  Layer.provide(
    BitbucketApi.layer.pipe(
      Layer.provide(ServerSecretStoreLive),
      Layer.provide(GitVcsDriver.layer),
      Layer.provide(VcsDriverRegistryLayerLive),
    ),
  ),
);

const CiServiceLayerLive = CiService.layer.pipe(
  Layer.provide(
    CiProviderRegistry.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          AzureDevOpsCli.layer,
          BitbucketApi.layer.pipe(Layer.provide(ServerSecretStoreLive)),
          GiteaApi.layer.pipe(Layer.provide(ServerSecretStoreLive)),
          GitHubCli.layer,
          GitLabCli.layer,
        ).pipe(Layer.provide(GitVcsDriver.layer), Layer.provide(VcsDriverRegistryLayerLive)),
      ),
    ),
  ),
  Layer.provide(CiRequestBudget.layer),
);

const VcsLayerLive = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(VcsDriverRegistryLayerLive))),
  Layer.provideMerge(GitWorkflowLayerLive),
  Layer.provideMerge(GitAuthRemediationLayerLive),
  Layer.provideMerge(SourceControlRepositoryServiceLayerLive),
  Layer.provideMerge(VcsStatusBroadcaster.layer.pipe(Layer.provide(GitWorkflowLayerLive))),
);

const CheckpointingLayerLive = Layer.empty.pipe(
  Layer.provideMerge(CheckpointRevertLive),
  // The Media tab's listing and the Diff tab's uncommitted picture sides.
  Layer.provideMerge(ProjectMediaLive),
  Layer.provideMerge(CheckpointDiffQueryLive),
  Layer.provideMerge(CheckpointStoreLive.pipe(Layer.provide(VcsDriverRegistryLayerLive))),
);

// provideMerge rather than provide: the PTY is also how Claude's `mcp login` gets a terminal, which
// it refuses to run without, so the adapter has to stay visible to the RPC handlers.
const ProcessSnapshotLayerLive = ProcessDiagnostics.processSnapshotLayer;
const TerminalLayerLive = TerminalManagerLive.pipe(
  Layer.provideMerge(PtyAdapterLive),
  Layer.provideMerge(ProcessSnapshotLayerLive),
);
const ProcessDiagnosticsLayerLive = Layer.mergeAll(
  ProcessDiagnostics.layer,
  ProcessResourceMonitor.layer,
  StallMonitor.layer,
).pipe(Layer.provideMerge(ProcessSnapshotLayerLive));

const WorkspaceEntriesLayerLive = WorkspaceEntriesLive.pipe(
  Layer.provide(WorkspacePathsLive),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const WorkspaceFileSystemLayerLive = WorkspaceFileSystemLive.pipe(
  Layer.provide(WorkspacePathsLive),
  Layer.provide(WorkspaceEntriesLayerLive),
);

const WorkspaceLayerLive = Layer.mergeAll(
  WorkspacePathsLive,
  WorkspaceEntriesLayerLive,
  WorkspaceFileSystemLayerLive,
);

const AuthLayerLive = ServerAuthLive.pipe(
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provide(ServerSecretStoreLive),
);

// "Connect a device": the server's end of the relay. Needs persistence, the
// session service, and its own secret-store handle for the host secret.
const RelayLayerLive = RelayHostLive.pipe(
  Layer.provideMerge(RelayDeviceRepositoryLive),
  Layer.provide(ServerSecretStoreLive),
);

// Assistants (docs/design/assistants.md): the door always-on assistants
// reach through the relay. It rides on the relay layer's registration
// (RelayHostLink, the same RelayLayerLive, so built once) and the same
// connection rows as local agents.
const AssistantsLayerLive = AssistantsLive.pipe(
  Layer.provide(AssistantRelayLive),
  Layer.provide(RelayLayerLive),
  Layer.provideMerge(OutsideAgentConnectionRepositoryLive),
  Layer.provide(ServerSecretStoreLive),
);

// Agents outside Threadlines: their
// connections, which `/mcp/connect` checks every call against, and their
// sign-in, behind the OAuth routes and the owner's `outsideAgents.*` RPCs.
// Needs the outside_agent_connections table below and the signing key.
// Assistants' sign-ins, codes and keys come through it too; the door itself
// stays visible for its MCP endpoint (AssistantMcpServerLive).
const OutsideAgentsLayerLive = OutsideAgentConnectionsLive.pipe(
  Layer.provideMerge(AssistantsLayerLive),
  Layer.provide(ServerSecretStoreLive),
);

const ProviderRuntimeLayerLive = Layer.mergeAll(
  ProviderSessionReaperLive,
  ContinueAtResetSweeperLive.pipe(Layer.provide(SystemWakeLayerLive)),
).pipe(Layer.provideMerge(ProviderLayerLive), Layer.provideMerge(OrchestrationLayerLive));

const StandbyWorktreeLayerLive = StandbyWorktreePoolLive.pipe(
  Layer.provide(StandbyWorktreeRepositoryLive),
);

const CoreBootstrapAndCheckpointLayerLive = Layer.mergeAll(
  CheckpointingLayerLive,
  ThreadBootstrapLive,
  ThreadCpuUsage.layer,
).pipe(Layer.provideMerge(StandbyWorktreeLayerLive));

const RuntimeCoreDependenciesLive = ReactorLayerLive.pipe(
  // Core Services. ThreadBootstrap sets threads up: the reactor starts child
  // threads with it, and the WebSocket routes run first-send bootstraps
  // through the same instance. CPU by thread (Settings > Diagnostics) needs
  // the providers' and the terminals' processes, so it sits above both.
  Layer.provideMerge(CoreBootstrapAndCheckpointLayerLive),
  Layer.provideMerge(
    Layer.mergeAll(
      SourceControlProviderRegistryLayerLive,
      PullRequestServiceLayerLive,
      IssueServiceLayerLive,
      CiInsights.layer.pipe(Layer.provideMerge(CiServiceLayerLive)),
    ),
  ),
  Layer.provideMerge(GitLayerLive),
  Layer.provideMerge(VcsLayerLive),
  // Cross-provider handoff: builds a provider-agnostic context seed from the
  // orchestration transcript when a thread switches drivers. Provided *before*
  // `ProviderRuntimeLayerLive` so that layer's `ProjectionSnapshotQuery` output
  // satisfies the builder's dependency; consumed by `ProviderCommandReactorLive`.
  // Agent pages (what `show_page` does) sit here for the same reason: they
  // record pages through the engine and projections that layer supplies. So
  // do suggested commands (`ask_user_to_run` and the chat's Run buttons),
  // which also run in the terminal layer below. MCP app cards record their
  // calls from ingestion and reach agents through the provider layer.
  Layer.provideMerge(
    Layer.mergeAll(
      ThreadContextSeedBuilderLive,
      AgentPages.layer,
      CommandRuns.layer,
      // Answers to agents' requests for keys; it settles at startup what a
      // previous run left mid-save and sets saved files' expiry timers.
      AgentSecretRequests.layer.pipe(Layer.provide(ProcessRunnerLive)),
      // Simulators and emulators: the service, the
      // Device tab's channels to the hub, and the reactor that lets a thread
      // put away let go of its devices (and sweeps claims at startup).
      DeviceThreadReactor.layer.pipe(
        Layer.provideMerge(DeviceChannels.layer),
        Layer.provideMerge(DeviceService.layer),
        Layer.provide(ProcessRunnerLive),
      ),
      ComputerControlService.layer,
      // The calls' table also serves thread deletion's cleanup.
      McpApps.layer.pipe(Layer.provideMerge(McpAppCallRepositoryLive)),
      // Outside agents' starts and sends by request id (`/mcp/connect`);
      // building it marks the ones a restart cut off.
      OutsideAgentRequestsLive,
      // The theme library, over its own tables,
      // and the Showcase, which shares from it and tells it which saves came
      // from the Showcase. Sharing posts through `gh`, like Report a problem.
      // Settings cards use the same serialized library writes as the gallery.
      AgentSettingsChanges.layer.pipe(
        Layer.provideMerge(
          ThemeLibraryLive.pipe(
            Layer.provideMerge(
              ThemeShowcaseLive.pipe(
                Layer.provide(ThemeShowcaseRepositoryLive),
                Layer.provide(GitHubCli.layer.pipe(Layer.provide(VcsProcess.layer))),
              ),
            ),
            Layer.provide(ThemeLibraryRepositoryLive),
          ),
        ),
      ),
    ).pipe(
      // Getting themes ready, for the library and the theme tools: their
      // fonts, and specimens, stills and thumbnails in the preview browser.
      Layer.provideMerge(ThemeWorkshopLive),
      // VS Code themes from the Open VSX store, for the app and the agents' find_vscode_theme.
      Layer.provideMerge(ThemeVsCodeLive),
    ),
  ),
  Layer.provideMerge(ProviderRuntimeLayerLive),
  // Settings-owned provider sign-in. Listed before the terminal layer so it
  // receives that layer's PTY adapter, but it keeps its own ephemeral,
  // never-persisted sessions rather than going through TerminalManager.
  // One-click extra accounts sit on top: they create and remove instances
  // and their folders, and stop a removed account's sign-in run.
  // Community agents sit there too: the list, add, update and remove. Their
  // installs go through the maintenance runner the routes use (the same
  // layer, so it is built once).
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderAccountsLive,
      AcpRegistryAgentsLive.pipe(Layer.provide(ProviderMaintenanceRunner.layer)),
    ).pipe(Layer.provideMerge(ProviderAuthSessionsLive)),
  ),
  Layer.provideMerge(TerminalLayerLive),
  // The browser side of the agent's tools. Holds no resources of its own --
  // it is a rendezvous between a provider turn and whichever client is showing
  // the thread -- so it merges in flat, with nothing beneath it.
  // `DictationLive` sits alongside the broker: local speech-to-text, owning a
  // worker child process and the model downloads, reading the selected model
  // from the settings layer below.
  // `RelayLayerLive` ("Connect a device") rides along here: like the broker it
  // owns no project state, only sockets and the relay_devices table below.
  // So do outside agents' connections (OutsideAgentsLayerLive), over their
  // own table.
  Layer.provideMerge(
    Layer.mergeAll(
      PreviewAutomationBroker.layer,
      PreviewTunnel.layer,
      LocalServers.layer,
      PagePreview.layer,
      DictationLive,
      RelayLayerLive,
      OutsideAgentsLayerLive,
      AssistantAlertRepositoryLive,
      // The ports are asked for by the terminals, the checks and every agent
      // start above, the cleanup scripts by whatever deletes a worktree.
      WorktreeCleanupScriptsLive.pipe(
        Layer.provide(VerificationRunnerLive),
        Layer.provideMerge(WorktreePortsLive),
      ),
    ),
  ),
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provideMerge(KeybindingsLive),
  Layer.provideMerge(ProviderRegistryLive),
  // The instance registry is the new routing keystone — text generation,
  // adapter lookup, and runtime ingestion all resolve `ProviderInstanceId`
  // through this layer. Built-in drivers come from `BUILT_IN_DRIVERS`;
  // `providerInstances` hydration merges `settings.providers.<kind>`
  // with explicit `providerInstances` entries on boot.
  Layer.provideMerge(
    ProviderInstanceRegistryHydrationLive.pipe(
      Layer.provide(ProjectionThreadPageRepositoryLive.pipe(Layer.provide(PersistenceLayerLive))),
    ),
  ),
  // Shared native/canonical NDJSON writers used by both the per-instance
  // drivers (native stream, written from inside each `<X>Adapter`) and
  // `ProviderService` (canonical stream, written after event normalization).
  // Provided once at the runtime level so every consumer sees the same
  // logger instances.
  //
  // Under them, the watched keys: one
  // registry under every place that shows, stores or logs agent text, the
  // native log included. Filled by the provider layer's `loadSavedKeys` and
  // by Save.
  Layer.provideMerge(ProviderEventLoggersLive.pipe(Layer.provideMerge(SecretScrubber.layer))),
  Layer.provideMerge(ServerSettingsLive),
  Layer.provideMerge(WorkspaceLayerLive),
  Layer.provideMerge(ProjectFaviconResolverLive),
  Layer.provideMerge(RepositoryIdentityLayerLive),
  // Below the settings in this chain but follows the computer's name in them:
  // the same layer, so the one instance.
  Layer.provideMerge(ServerEnvironmentLive.pipe(Layer.provide(ServerSettingsLive))),
  Layer.provideMerge(AuthLayerLive),
);

const RuntimeDependenciesLive = RuntimeCoreDependenciesLive.pipe(
  // What the host last said about each pull request, recorded by the git
  // manager's branch searches and the pull request service alike.
  Layer.provideMerge(PullRequestObservations.layer),
  // Misc.
  Layer.provideMerge(ProcessDiagnosticsLayerLive),
  Layer.provideMerge(TraceDiagnostics.layer),
  // Same ServerSettingsLive instance as RuntimeCoreDependenciesLive: Effect memoizes it.
  // TokenUsageTelemetry sits above AnalyticsService so shutdown flushes daily token buckets
  // into AnalyticsService before AnalyticsService flushes batches to PostHog.
  Layer.provideMerge(
    TokenUsageTelemetryLive.pipe(
      Layer.provideMerge(AnalyticsServiceLayerLive.pipe(Layer.provide(ServerSettingsLive))),
    ),
  ),
  Layer.provideMerge(ExternalLauncher.layer),
  Layer.provideMerge(ServerLifecycleEventsLive),
  Layer.provide(NetService.layer),
);

// Alerts to a web address (docs/design/assistants.md, step 4) send from the
// assistants' event record, and ask the phones' presence who is looking at a
// thread. Startup starts them; the routes manage them.
const AssistantAlertsLayerLive = AssistantAlertsLive.pipe(
  Layer.provide(ServerSecretStoreLive),
  Layer.provideMerge(RuntimeDependenciesLive),
);

const UsageLayerLive = UsageServiceLive.pipe(
  Layer.provide(
    UsageProjectsLive.pipe(
      Layer.provide(PersistenceLayerLive),
      Layer.provide(RepositoryIdentityLayerLive),
    ),
  ),
  Layer.provide(UsageCarriedSessionsLive.pipe(Layer.provide(PersistenceLayerLive))),
  Layer.provide(ServerSettingsLive),
);

const ThreadSearchLayerLive = ThreadSearchLive.pipe(Layer.provide(PersistenceLayerLive));

const RuntimeServicesLive = Layer.mergeAll(
  Layer.mergeAll(ServerRuntimeStartupLive, ProviderReadinessTelemetryLive).pipe(
    Layer.provideMerge(AssistantAlertsLayerLive),
  ),
  ThreadSearchLayerLive,
  // Outside agents across computers (docs/design/assistants.md, "Other
  // computers"): the computers this one's agents may also work on (the doors
  // forward to them, Settings asks them), and one set of handlers for the
  // server that runs, through `/peer`, the tools of agents connected on a
  // linked computer, whichever connection a call came over.
  OtherComputersLive.pipe(Layer.provide(AssistantAlertsLayerLive)),
  OutsideToolRunnerLive.pipe(
    Layer.provide(ThreadSearchLayerLive),
    Layer.provide(AssistantAlertsLayerLive),
  ),
  // Usage reads provider transcripts straight off disk, so it needs only
  // settings (for the resolved provider homes) and the projects its folders
  // belong to, plus the platform services and HTTP client provided further out.
  UsageLayerLive,
);

const makeSourceControlAuthInvalidation = Effect.gen(function* () {
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const issues = yield* Effect.serviceOption(IssueService.IssueService);
  const ci = yield* Effect.serviceOption(CiService.CiService);
  const ciAlerts = yield* Effect.serviceOption(CiFailureAlerts.CiFailureAlerts);
  const identityResolver = yield* Effect.serviceOption(RepositoryIdentityResolver);
  const providerRegistry = yield* Effect.serviceOption(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
  );
  const gitManager = yield* Effect.serviceOption(GitManager.GitManager);
  return Effect.gen(function* () {
    if (Option.isSome(pullRequests) && pullRequests.value.invalidateAuthCaches) {
      yield* pullRequests.value.invalidateAuthCaches;
    }
    if (Option.isSome(issues)) {
      yield* issues.value.invalidateAuthCaches;
    }
    if (Option.isSome(ci)) {
      yield* ci.value.invalidateAuthCaches;
    }
    if (Option.isSome(ciAlerts)) {
      yield* ciAlerts.value.invalidateAuthCaches;
    }
    if (Option.isSome(identityResolver) && identityResolver.value.invalidateAuthCache) {
      yield* identityResolver.value.invalidateAuthCache;
    }
    if (Option.isSome(providerRegistry) && providerRegistry.value.invalidateCache) {
      yield* providerRegistry.value.invalidateCache;
    }
    if (Option.isSome(gitManager) && gitManager.value.invalidateAuthCaches) {
      yield* gitManager.value.invalidateAuthCaches;
    }
  }).pipe(Effect.ignore);
});

const SourceControlAuthEventsLayerLive = Layer.effect(
  SourceControlAuthEvents.SourceControlAuthEvents,
  makeSourceControlAuthInvalidation.pipe(
    Effect.flatMap((onBeforePublish) => SourceControlAuthEvents.make({ onBeforePublish })),
  ),
);

const GitHubAuthLayerLive = Layer.effect(
  GitHubAuth.GitHubAuth,
  SourceControlAuthEvents.SourceControlAuthEvents.pipe(
    Effect.flatMap((authEvents) =>
      GitHubAuth.make({ onAuthChanged: authEvents.notifyChanged.pipe(Effect.asVoid) }),
    ),
  ),
);

const GitLabAuthLayerLive = Layer.effect(
  GitLabAuth.GitLabAuth,
  SourceControlAuthEvents.SourceControlAuthEvents.pipe(
    Effect.flatMap((authEvents) =>
      GitLabAuth.make({ onAuthChanged: authEvents.notifyChanged.pipe(Effect.asVoid) }),
    ),
  ),
);

const AzureDevOpsAuthLayerLive = Layer.effect(
  AzureDevOpsAuth.AzureDevOpsAuth,
  SourceControlAuthEvents.SourceControlAuthEvents.pipe(
    Effect.flatMap((authEvents) =>
      AzureDevOpsAuth.make({ onAuthChanged: authEvents.notifyChanged.pipe(Effect.asVoid) }),
    ),
  ),
);

const SourceControlAuthLayerLive = Layer.mergeAll(
  GitHubAuthLayerLive,
  GitLabAuthLayerLive,
  AzureDevOpsAuthLayerLive,
).pipe(Layer.provide(ServerSecretStoreLive), Layer.provideMerge(SourceControlAuthEventsLayerLive));

export const makeRoutesLayer = Layer.mergeAll(
  McpHttpServer.layer,
  McpRoomServer.layer,
  McpPagesServer.layer,
  McpCommandsServer.layer,
  McpDeviceServer.layer,
  McpComputerServer.layer,
  mcpElicitationRouteLayer,
  agentGitGuardRouteLayer,
  // Outside agents' tools.
  McpConnectServer.layer,
  // The same tools for assistants, over the relay (docs/design/assistants.md).
  AssistantMcpServerLive,
  authBearerBootstrapRouteLayer,
  authBootstrapRouteLayer,
  authClientsRevokeOthersRouteLayer,
  authClientsRenameRouteLayer,
  authClientsRevokeRouteLayer,
  authClientsRouteLayer,
  authPairingLinksRevokeRouteLayer,
  authPairingLinksRouteLayer,
  authPairingCredentialRouteLayer,
  authSessionRouteLayer,
  authWebSocketTokenRouteLayer,
  outsideAgentSignInRouteLayer,
  attachmentsRouteLayer,
  orchestrationDispatchRouteLayer,
  orchestrationProjectCatalogRouteLayer,
  otlpTracesProxyRouteLayer,
  pluginIconRouteLayer,
  projectFaviconRouteLayer,
  legacyServerEnvironmentRouteLayer,
  serverEnvironmentRouteLayer,
  staticAndDevRouteLayer,
  websocketRpcRouteLayer,
  peerRpcRouteLayer,
  relayDirectRouteLayer,
  localHookRouteLayer,
).pipe(
  Layer.provide(browserApiCorsLayer),
  // Build setup services once for the HTTP server, not once per WebSocket.
  Layer.provide(SourceControlToolMaintenance.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(SourceControlAuthLayerLive),
  Layer.provide(ServerSecretStoreLive),
  // One for the server: it remembers reports posted and posts GitHub may have taken.
  Layer.provide(
    ProblemReports.layer.pipe(Layer.provide(GitHubCli.layer), Layer.provide(VcsProcess.layer)),
  ),
  Layer.provide(
    RepositoryStars.layer.pipe(Layer.provide(GitHubCli.layer), Layer.provide(VcsProcess.layer)),
  ),
  Layer.provide(ProviderMaintenanceRunner.layer),
  // One registry for the whole server: a retried bootstrap turn start must
  // find the run in flight even when it arrives on a different socket. The
  // same layer the runtime builds above, so it is built once.
  Layer.provide(ThreadBootstrapLive),
);

export const makeServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;

    serverStartupSteps.markLoaded();
    serverStartupSteps.setFirstRunSinceReboot(databaseUntouchedSinceReboot(config.dbPath));

    // Before any layer below opens the database.
    yield* compactDatabaseAtStart(config);

    fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });
    // Before the providers are built: each works out its environment once.
    yield* agentZsh.provide(config.stateDir);

    const httpListeningLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup;
        yield* startup.markHttpListening;
        // Freezes count from here: the migrations before this are startup,
        // which the desktop already shows, not a freeze anyone was waiting on.
        yield* (yield* StallMonitor.StallMonitor).start;
        // Startup has compiled nearly every module by now.
        scheduleServerCompileCacheFlush();
      }),
    );
    const runtimeStateLayer = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (typeof address === "string" || !("port" in address)) {
            return;
          }

          const state = yield* makePersistedServerRuntimeState({
            config,
            port: address.port,
          });
          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state,
          });
          // Surviving `agent-device` launchers learn the actual bound loopback port
          // (including ephemeral ports) so they keep reporting live activity after restart.
          yield* (yield* DeviceService.DeviceService).bindActivityPort(address.port);
        }),
        () => clearOwnPersistedServerRuntimeState(config.serverRuntimeStatePath),
      ),
    );
    // Relay device pipes connect back to this server's own /ws, so the relay
    // link starts once the listener's real port is known.
    const relayStartLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) {
          return;
        }
        const hostname =
          config.host && !isWildcardHost(config.host) ? formatHostForUrl(config.host) : "127.0.0.1";
        const relay = yield* RelayHost;
        yield* relay.start(`http://${hostname}:${address.port}`);
      }),
    );
    const tailscaleServeLayer = config.tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return null;
              }

              const localPort = address.port;
              return yield* ensureTailscaleServe({
                localPort,
                servePort: config.tailscaleServePort,
                localHost: "127.0.0.1",
              }).pipe(
                Effect.as({ localPort, servePort: config.tailscaleServePort }),
                Effect.tap(() =>
                  Effect.logInfo("Tailscale Serve configured", {
                    localPort,
                    servePort: config.tailscaleServePort,
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("Failed to configure Tailscale Serve", {
                    cause,
                    localPort,
                    servePort: config.tailscaleServePort,
                  }).pipe(Effect.as(null)),
                ),
              );
            }),
            (configured) =>
              configured
                ? disableTailscaleServe({ servePort: configured.servePort }).pipe(
                    Effect.tap(() =>
                      Effect.logInfo("Tailscale Serve disabled", {
                        servePort: configured.servePort,
                      }),
                    ),
                    Effect.catch((cause) =>
                      Effect.logWarning("Failed to disable Tailscale Serve", {
                        cause,
                        servePort: configured.servePort,
                      }),
                    ),
                  )
                : Effect.void,
          ),
        )
      : Layer.empty;

    const serverApplicationLayer = Layer.mergeAll(
      HttpRouter.serve(makeRoutesLayer, {
        disableLogger: !config.logWebSocketEvents,
        // Paths that carry a credential (event tasks' local addresses) are
        // logged cut short and never traced, preflights included.
        middleware: requestPrivacy(config.logWebSocketEvents),
      }).pipe(Layer.provide(requestTracingLayer)),
      httpListeningLayer,
      runtimeStateLayer,
      relayStartLayer,
      tailscaleServeLayer,
    );

    return serverApplicationLayer.pipe(
      Layer.provideMerge(RuntimeServicesLive),
      Layer.provideMerge(HttpServerLive),
      Layer.provide(ObservabilityLive),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(VcsProcess.layer.pipe(Layer.provide(ServerSettingsLive))),
      Layer.provideMerge(ServerSettingsLive),
      Layer.provideMerge(PlatformServicesLive),
    );
  }),
);

/**
 * The desktop also reads this server's output. Once it is gone every write
 * fails, and unhandled that ends the process at the next line it logs, so
 * partway through its finalizers.
 */
const ignoreLostOutput = Effect.sync(() => {
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
});

/**
 * Resolves when stdin ends, which for a server the desktop started means the
 * desktop is gone or asks it to stop. `Effect.scoped` then runs every
 * finalizer (pausing active goals, stopping agents, saving terminal tabs,
 * closing the database, removing `server-runtime.json`).
 *
 * - After a desktop crash nothing else would stop this server: it would keep
 *   its agents running with no window, and the next launch would start a second
 *   server on the same data folder.
 * - On Windows it is also the clean stop: `child.kill("SIGTERM")` ends a
 *   process there at once, without its finalizers.
 */
const waitForStdinEnd: Effect.Effect<void> = Effect.callback<void>((resume) => {
  const onEnd = () => resume(Effect.void);
  process.stdin.once("end", onEnd);
  process.stdin.once("close", onEnd);
  process.stdin.once("error", onEnd);
  process.stdin.resume();
  return Effect.sync(() => {
    process.stdin.off("end", onEnd);
    process.stdin.off("close", onEnd);
    process.stdin.off("error", onEnd);
  });
});

// Important: Only `ServerConfig` should be provided by the CLI layer!!! Don't let other requirements leak into the launch layer.
export const runServer = Effect.scoped(
  Effect.gen(function* () {
    const { stopOnStdinEnd } = yield* ServerConfig;
    const serve = Layer.build(makeServerLayer).pipe(Effect.andThen(Effect.never));
    if (!stopOnStdinEnd) return yield* serve;
    yield* ignoreLostOutput;
    // From the start: a server still starting when the desktop dies must not go
    // on to take over from the one the next launch starts.
    return yield* Effect.raceFirst(serve, waitForStdinEnd);
  }),
);
