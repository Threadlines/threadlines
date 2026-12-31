import {
  AnalyticsService,
  type AnalyticsServiceShape,
} from "./telemetry/Services/AnalyticsService.ts";
import { restoreSharedPayloadValues } from "@threadlines/shared/activityPayloadRefs";
import { storeToolPictures } from "@threadlines/shared/chatMedia";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import { SERVER_ADDED_VARIABLE } from "@threadlines/shared/windowsCommandLookup";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeServices from "@effect/platform-node/NodeServices";

import {
  AuthSessionId,
  AgentPageReadError,
  ApprovalRequestId,
  CHAT_READS_WS_METHODS,
  ChatReadRequestId,
  CommandRunError,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  GitCommandError,
  KeybindingRule,
  MessageId,
  ExternalLauncherError,
  type OrchestrationThreadActivity,
  type OrchestrationThreadShell,
  TerminalNotRunningError,
  type ClientOrchestrationCommand,
  type OrchestrationCommand,
  type OrchestrationQueuedFollowUp,
  type OrchestrationEvent,
  ORCHESTRATION_WS_METHODS,
  PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL,
  ProjectId,
  DESKTOP_LAUNCH_ID_HEADER,
  DESKTOP_STARTUP_STEPS_HEADER,
  ProviderDriverKind,
  ProviderInstanceId,
  ResolvedKeybindingRule,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  WS_METHODS,
  WsRpcGroup,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  RelayHostId,
  RelayInviteId,
  RELAY_DEVICE_SESSION_SUBJECT,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import { assertFailure, assertInclude, assertTrue } from "@effect/vitest/utils";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PtyAdapter } from "./terminal/Services/PTY.ts";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import { vi } from "vite-plus/test";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

import type { ServerConfigShape } from "./config.ts";
import { deriveServerPaths, ServerConfig } from "./config.ts";
import {
  ProviderAuthSessions,
  type ProviderAuthSessionsShape,
} from "./provider/auth/ProviderAuthSessions.ts";
import {
  ProviderAccounts,
  type ProviderAccountsShape,
} from "./provider/accounts/ProviderAccounts.ts";
import {
  AcpRegistryAgents,
  type AcpRegistryAgentsShape,
} from "./provider/acpRegistry/AcpRegistryAgents.ts";
import { DictationLive } from "./dictation/DictationService.ts";
import { ProviderCommandReactor } from "./orchestration/Services/ProviderCommandReactor.ts";
import { OutsideAgentConnections } from "./outsideAgents/OutsideAgentConnections.ts";
import { OutsideAgentRequests } from "./outsideAgents/OutsideAgentRequests.ts";
import { loopbackHttpServerLayerTest } from "./loopbackHttpServer.test-helper.ts";
import {
  answerRequestsWhileStarting,
  disableLoopbackWebsocketCompression,
  HttpServerLive,
  makeRoutesLayer,
} from "./server.ts";
import { suggestionRetryPresence } from "./provider/suggestionRetryPresence.ts";
import { PushAlerts, type PushAlertsShape } from "./pushAlerts/PushAlerts.ts";
import { relayDirectRouteLayer } from "./relay/directRoute.ts";
import { RelayHost, type RelayHostShape } from "./relay/RelayHost.ts";
import { OutsideAgentSignIn } from "./outsideAgents/OutsideAgentSignIn.ts";
import { AssistantAlerts } from "./assistants/AssistantAlerts.ts";
import { Assistants } from "./assistants/Assistants.ts";
import {
  RelayDeviceRepository,
  type RelayDeviceRepositoryShape,
} from "./relay/RelayDeviceRepository.ts";
import { ComputerLinkClient } from "./links/ComputerLinkClient.ts";
import { ComputerLinks, type ComputerLinksShape } from "./links/ComputerLinks.ts";
import { ScheduledTasks, type ScheduledTasksShape } from "./scheduled/ScheduledTasks.ts";
import { ThemeLibrary, type ThemeLibraryShape } from "./themes/ThemeLibrary.ts";
import { ThemeShowcase } from "./themes/ThemeShowcase.ts";
import { ThemeVsCode } from "./themes/ThemeVsCode.ts";
import { LinkMoves } from "./links/LinkMoves.ts";
import { LinkRequests, type LinkRequestsShape } from "./links/LinkRequests.ts";
import { ChatReadAnswers } from "./chatReads/ChatReadAnswers.ts";
import { ChatReadGate, type ChatReadGateShape } from "./chatReads/ChatReadGate.ts";
import { ALLOW_FROM_ANOTHER_APP } from "./chatReads/trustedReadClient.ts";
import { MoveQueue } from "./moves/MoveQueue.ts";
import { ThreadMoves } from "./moves/ThreadMoves.ts";
import { ProjectSetups } from "./projectSetup/ProjectSetups.ts";
import { ProjectContext } from "./projectContext/ProjectContext.ts";
import { ProjectSetupSource } from "./projectSetup/ProjectSetupSource.ts";
import { resolveAttachmentRelativePath } from "./attachmentPaths.ts";
import {
  CheckpointDiffQuery,
  type CheckpointDiffQueryShape,
} from "./checkpointing/Services/CheckpointDiffQuery.ts";
import { ProjectMedia, type ProjectMediaShape } from "./media/ProjectMedia.ts";
import {
  CheckpointRevert,
  type CheckpointRevertShape,
} from "./checkpointing/Services/CheckpointRevert.ts";
import { GitManager, type GitManagerShape } from "./git/GitManager.ts";
import { Keybindings, type KeybindingsShape } from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "./orchestration/Services/OrchestrationEngine.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationListenerCallbackError,
} from "./orchestration/Errors.ts";
import { firstSendWorktreeBranch } from "./orchestration/childRequestIds.ts";
import { choiceActivityId } from "./orchestration/userInput.ts";
import { PullRequestAutomationWatcher } from "./orchestration/Services/PullRequestAutomationWatcher.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionTurnRepository } from "./persistence/Services/ProjectionTurns.ts";
import { ThreadSearch, type ThreadSearchShape } from "./orchestration/Services/ThreadSearch.ts";
import { UsageService } from "./usage/UsageService.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { PersistenceSqlError } from "./persistence/Errors.ts";
import {
  ProviderRegistry,
  type ProviderRegistryShape,
} from "./provider/Services/ProviderRegistry.ts";
import { ProviderService, type ProviderServiceShape } from "./provider/Services/ProviderService.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "./provider/providerMaintenance.ts";
import { ServerLifecycleEvents, type ServerLifecycleEventsShape } from "./serverLifecycleEvents.ts";
import { ServerRuntimeStartup, type ServerRuntimeStartupShape } from "./serverRuntimeStartup.ts";
import { ServerSettingsService, type ServerSettingsShape } from "./serverSettings.ts";
import { TerminalManager, type TerminalManagerShape } from "./terminal/Services/Manager.ts";
import {
  BrowserTraceCollector,
  type BrowserTraceCollectorShape,
} from "./observability/Services/BrowserTraceCollector.ts";
import { ProjectFaviconResolverLive } from "./project/Layers/ProjectFaviconResolver.ts";
import {
  ProjectSetupScriptRunner,
  ProjectSetupScriptRunnerError,
  type ProjectSetupScriptRunnerShape,
} from "./project/Services/ProjectSetupScriptRunner.ts";
import {
  RepositoryIdentityResolver,
  type RepositoryIdentityResolverShape,
} from "./project/Services/RepositoryIdentityResolver.ts";
import {
  ServerEnvironment,
  type ServerEnvironmentShape,
} from "./environment/Services/ServerEnvironment.ts";
import { WorkspaceEntriesLive } from "./workspace/Layers/WorkspaceEntries.ts";
import { WorkspaceFileSystemLive } from "./workspace/Layers/WorkspaceFileSystem.ts";
import { WorkspacePathsLive } from "./workspace/Layers/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriver from "./vcs/VcsDriver.ts";
import * as LocalServers from "./preview/LocalServers.ts";
import * as PreviewAutomationBroker from "./preview/PreviewAutomationBroker.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";
import { AgentPages } from "./pages/AgentPages.ts";
import { pictureToStore, writePictureFile } from "./pictures/pictureFiles.ts";
import { PictureStoreLive } from "./pictures/PictureStore.ts";
import { screenshotPayload, testPng, toolStep } from "./testUtils/pictures.ts";
import { McpApps } from "./mcpApps/McpApps.ts";
import { CommandRuns } from "./commandRuns/CommandRuns.ts";
import { ComputerControlService } from "./computerUse/ComputerControlService.ts";
import { DeviceChannels } from "./device/DeviceChannels.ts";
import { DeviceService } from "./device/DeviceService.ts";
import { AgentSettingsChanges } from "./settingsChanges/AgentSettingsChanges.ts";
import { AgentSecretRequests } from "./secrets/AgentSecretRequests.ts";
import { layer as SecretScrubberLive } from "./secrets/SecretScrubber.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as GitAuthRemediationService from "./git/GitAuthRemediationService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { CiFailureAlerts } from "./ci/CiFailureAlerts.ts";
import { CiInsights } from "./ci/CiInsights.ts";
import { CiService } from "./ci/CiService.ts";
import { IssueService } from "./issue/IssueService.ts";
import { StorageInsights } from "./storage/StorageInsights.ts";
import { CheckReceipts } from "./verification/CheckReceipts.ts";
import { WorktreeCleanupScripts } from "./vcs/WorktreeCleanupScripts.ts";
import { WorktreePorts } from "./worktreePorts/WorktreePorts.ts";
import {
  PullRequestService,
  type PullRequestServiceShape,
} from "./pullRequest/PullRequestService.ts";
import * as PullRequestObservations from "./pullRequest/PullRequestObservations.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import { ServerSecretStoreLive } from "./auth/Layers/ServerSecretStore.ts";
import { ServerAuthLive } from "./auth/Layers/ServerAuth.ts";
import { SessionCredentialService } from "./auth/Services/SessionCredentialService.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ThreadCpuUsage from "./diagnostics/ThreadCpuUsage.ts";
import * as StallMonitor from "./observability/StallMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as Data from "effect/Data";
import type * as NetAddress from "effect/net/NetAddress";

const defaultProjectId = ProjectId.make("project-default");
const defaultThreadId = ThreadId.make("thread-default");
const defaultDesktopBootstrapToken = "test-desktop-bootstrap-token";
const bootstrapAgent = {
  id: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
  handle: "GPT-6-Astra",
  modelSelection: {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-6-astra",
  },
};
const defaultModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
} as const;
const testEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment-test"),
  label: "Test environment",
  platform: {
    os: "darwin" as const,
    arch: "arm64" as const,
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};
const makeDefaultOrchestrationReadModel = () => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    snapshotSequence: 0,
    updatedAt: now,
    projects: [
      {
        id: defaultProjectId,
        kind: "workspace" as const,
        title: "Default Project",
        workspaceRoot: "/tmp/default-project",
        defaultModelSelection,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads: [
      {
        id: defaultThreadId,
        projectId: defaultProjectId,
        title: "Default Thread",
        modelSelection: defaultModelSelection,
        interactionMode: "default" as const,
        runtimeMode: "full-access" as const,
        branch: null,
        worktreePath: null,
        effectiveCwd: null,
        goal: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        pinnedAt: null,
        pullRequestAutoFix: false,
        pullRequestAutoMerge: null,
        linkedPullRequests: [],
        agentRequests: EMPTY_AGENT_REQUEST_STATE,
        parentThreadId: null,
        parentTurnId: null,
        attachedToParent: false,
        parentAttachmentEpoch: 0,
        handedBackAt: null,
        handedBackTurnId: null,
        archivedWithParentAt: null,
        childRequests: EMPTY_CHILD_REQUEST_STATE,
        participants: [],
        doneOverride: null,
        lastSeenAt: null,
        latestTurn: null,
        messages: [],
        session: null,
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        diffStatBaselineTurnCount: 0,
        deletedAt: null,
      },
    ],
  };
};

const makeDefaultProjectCatalog = () => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    snapshotSequence: 0,
    updatedAt: now,
    projects: [
      {
        id: defaultProjectId,
        kind: "workspace" as const,
        title: "Default Project",
        workspaceRoot: "/tmp/default-project",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
  };
};

const makeDefaultOrchestrationThreadShell = (
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: defaultThreadId,
    projectId: defaultProjectId,
    title: "Default Thread",
    modelSelection: defaultModelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    handedBackAt: null,
    handedBackTurnId: null,
    awaitedChildThreadCount: 0,
    pendingChildApproval: false,
    pendingSettingsChange: false,
    pendingSecretRequest: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    diffStatBaselineTurnCount: 0,
    ...overrides,
  };
};

const makeThreadMessageEvent = (
  sequence: number,
  threadId: ThreadId = defaultThreadId,
): Extract<OrchestrationEvent, { type: "thread.message-sent" }> => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    sequence,
    eventId: EventId.make(`event-thread-message-${sequence}`),
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.message-sent",
    payload: {
      threadId,
      messageId: MessageId.make(`message-${sequence}`),
      role: "assistant",
      text: `message ${sequence}`,
      turnId: null,
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  };
};

const makeThreadActivityEvent = (
  sequence: number,
): Extract<OrchestrationEvent, { type: "thread.activity-appended" }> => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    sequence,
    eventId: EventId.make(`event-thread-activity-${sequence}`),
    aggregateKind: "thread",
    aggregateId: defaultThreadId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.activity-appended",
    payload: {
      threadId: defaultThreadId,
      activity: {
        id: EventId.make(`activity-${sequence}`),
        tone: "tool",
        kind: "tool.completed",
        summary: "Ran a command",
        payload: {},
        turnId: null,
        createdAt: now,
      },
    },
  };
};

const browserOtlpTracingLayer = Layer.mergeAll(
  FetchHttpClient.layer,
  OtlpSerialization.layerJson,
  Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
);

const makeAuthTestLayer = () =>
  ServerAuthLive.pipe(
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStoreLive),
  );

const makeBrowserOtlpPayload = (spanName: string) =>
  Effect.gen(function* () {
    const collector = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const NodeHttp = await import("node:http");

        return await new Promise<{
          readonly close: () => Promise<void>;
          readonly firstRequest: Promise<{
            readonly body: string;
            readonly contentType: string | null;
          }>;
          readonly url: string;
        }>((resolve, reject) => {
          let resolveFirstRequest:
            | ((request: { readonly body: string; readonly contentType: string | null }) => void)
            | undefined;
          const firstRequest = new Promise<{
            readonly body: string;
            readonly contentType: string | null;
          }>((resolveRequest) => {
            resolveFirstRequest = resolveRequest;
          });

          const server = NodeHttp.createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            request.on("end", () => {
              resolveFirstRequest?.({
                body: Buffer.concat(chunks).toString("utf8"),
                contentType: request.headers["content-type"] ?? null,
              });
              resolveFirstRequest = undefined;
              response.statusCode = 204;
              response.end();
            });
          });

          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
              reject(new Error("Expected TCP collector address"));
              return;
            }

            resolve({
              url: `http://127.0.0.1:${address.port}/v1/traces`,
              firstRequest,
              close: () =>
                new Promise<void>((resolveClose, rejectClose) => {
                  server.close((error) => {
                    if (error) {
                      rejectClose(error);
                      return;
                    }
                    resolveClose();
                  });
                }),
            });
          });
        });
      }),
      ({ close }) => Effect.promise(close),
    );

    const runtime = ManagedRuntime.make(
      OtlpTracer.layer({
        url: collector.url,
        exportInterval: "10 millis",
        resource: {
          serviceName: "threadlines-web",
          attributes: {
            "service.runtime": "threadlines-web",
            "service.mode": "browser",
            "service.version": "test",
          },
        },
      }).pipe(Layer.provide(browserOtlpTracingLayer)),
    );

    try {
      yield* Effect.promise(() => runtime.runPromise(Effect.void.pipe(Effect.withSpan(spanName))));
    } finally {
      yield* Effect.promise(() => runtime.dispose());
    }

    const request = yield* Effect.raceFirst(
      Effect.promise(() => collector.firstRequest).pipe(Effect.orDie),
      Effect.sleep(Duration.seconds(1)).pipe(
        Effect.andThen(Effect.die(new Error("Timed out waiting for OTLP trace export"))),
      ),
    );
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    return JSON.parse(request.body) as OtlpTracer.TraceData;
  });

const serveFleetDesktop = Effect.gen(function* () {
  const state = {
    stage: "available",
    release: "2",
    deferCheck: null as string | null,
    unavailable: false,
  };
  const actions: string[] = [];
  const desktop = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const NodeHttp = await import("node:http");
      const server = NodeHttp.createServer((req, res) => {
        if (req.headers.authorization !== "Bearer private-secret" || req.url !== "/v1/updates") {
          res.writeHead(403).end();
          return;
        }
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          const {
            command: { action },
          } = JSON.parse(body) as { command: { action: string } };
          const deferred = state.deferCheck === action;
          if (deferred) state.deferCheck = null;
          else actions.push(action);
          if (state.unavailable) {
            res.writeHead(503).end();
            return;
          }
          // Refuse the install so the test backend remains alive.
          if (action === "restart" && !deferred) {
            res.writeHead(400).end();
            return;
          }
          res.end(
            JSON.stringify({
              ok: true,
              result: {
                currentVersion: "1",
                channel: "latest",
                offerId: "offer",
                version: state.release,
                ...(deferred ? { deferredByCheck: true, checking: true } : {}),
                stage: state.stage,
                percent: 100,
                downloadedAt: "2026-01-01T00:00:00.000Z",
                error: null,
              },
            }),
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return server;
    }),
    (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  const address = desktop.address();
  if (!address || typeof address === "string") return yield* Effect.die("No loopback server");
  return {
    actions,
    state,
    config: {
      desktopControlUrl: `http://127.0.0.1:${address.port}`,
      desktopControlToken: "private-secret",
    },
  };
});

const buildAppUnderTest = (options?: {
  config?: Partial<ServerConfigShape>;
  layers?: {
    analytics?: AnalyticsServiceShape;
    keybindings?: Partial<KeybindingsShape>;
    providerRegistry?: Partial<ProviderRegistryShape>;
    providerService?: Partial<ProviderServiceShape>;
    serverSettings?: Partial<ServerSettingsShape>;
    externalLauncher?: Partial<ExternalLauncher.ExternalLauncherShape>;
    vcsDriver?: Partial<VcsDriver.VcsDriverShape>;
    vcsDriverRegistry?: Partial<VcsDriverRegistry.VcsDriverRegistryShape>;
    gitVcsDriver?: Partial<GitVcsDriver.GitVcsDriverShape>;
    gitManager?: Partial<GitManagerShape>;
    gitAuthRemediation?: Partial<GitAuthRemediationService.GitAuthRemediationServiceShape>;
    sourceControlRepositoryService?: Partial<SourceControlRepositoryService.SourceControlRepositoryServiceShape>;
    vcsStatusBroadcaster?: Partial<VcsStatusBroadcaster.VcsStatusBroadcasterShape>;
    projectSetupScriptRunner?: Partial<ProjectSetupScriptRunnerShape>;
    terminalManager?: Partial<TerminalManagerShape>;
    providerAuthSessions?: Partial<ProviderAuthSessionsShape>;
    providerAccounts?: Partial<ProviderAccountsShape>;
    acpRegistryAgents?: Partial<AcpRegistryAgentsShape>;
    orchestrationEngine?: Partial<OrchestrationEngineShape>;
    projectionSnapshotQuery?: Partial<ProjectionSnapshotQueryShape>;
    threadSearch?: Partial<ThreadSearchShape>;
    relayHost?: Partial<RelayHostShape>;
    pushAlerts?: Partial<PushAlertsShape>;
    relayDeviceRepository?: Partial<RelayDeviceRepositoryShape>;
    computerLinks?: Partial<ComputerLinksShape>;
    scheduledTasks?: Partial<ScheduledTasksShape>;
    themeLibrary?: Partial<ThemeLibraryShape>;
    pullRequests?: Partial<PullRequestServiceShape>;
    linkRequests?: Partial<LinkRequestsShape>;
    chatReadGate?: Partial<ChatReadGateShape>;
    checkpointDiffQuery?: Partial<CheckpointDiffQueryShape>;
    projectMedia?: Partial<ProjectMediaShape>;
    checkpointRevert?: Partial<CheckpointRevertShape>;
    browserTraceCollector?: Partial<BrowserTraceCollectorShape>;
    serverLifecycleEvents?: Partial<ServerLifecycleEventsShape>;
    serverRuntimeStartup?: Partial<ServerRuntimeStartupShape>;
    serverEnvironment?: Partial<ServerEnvironmentShape>;
    repositoryIdentityResolver?: Partial<RepositoryIdentityResolverShape>;
  };
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const tempBaseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "threadlines-router-test-",
    });
    const baseDir = options?.config?.baseDir ?? tempBaseDir;
    const devUrl = options?.config?.devUrl;
    const derivedPaths = yield* deriveServerPaths(baseDir, devUrl);
    const config: ServerConfigShape = {
      appVersion: "0.0.0-test",
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpExportIntervalMs: 10_000,
      otlpServiceName: "threadlines-server",
      mode: "desktop",
      port: 0,
      host: "127.0.0.1",
      advertisedHost: undefined,
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl,
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: defaultDesktopBootstrapToken,
      desktopLaunchId: undefined,
      shellEnvironmentPrepared: false,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      ...options?.config,
    };
    const layerConfig = Layer.succeed(ServerConfig, config);
    const defaultVcsDriver: VcsDriver.VcsDriverShape = {
      capabilities: {
        kind: "git",
        supportsWorktrees: true,
        supportsBookmarks: false,
        supportsAtomicSnapshot: false,
        supportsPushDefaultRemote: true,
        ignoreClassifier: "native",
      },
      execute: () =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      detectRepository: () => Effect.succeed(null),
      isInsideWorkTree: () => Effect.succeed(false),
      listWorkspaceFiles: () =>
        Effect.succeed({
          paths: [],
          truncated: false,
          freshness: {
            source: "live-local",
            observedAt: TEST_EPOCH,
            expiresAt: Option.none(),
          },
        }),
      listRemotes: () =>
        Effect.succeed({
          remotes: [],
          freshness: {
            source: "live-local",
            observedAt: TEST_EPOCH,
            expiresAt: Option.none(),
          },
        }),
      filterIgnoredPaths: (_cwd, relativePaths) => Effect.succeed(relativePaths),
      initRepository: () => Effect.void,
      ...options?.layers?.vcsDriver,
    };
    const vcsDriverRegistryLayer = Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
      get: () => Effect.succeed(defaultVcsDriver),
      detect: (input) =>
        defaultVcsDriver.detectRepository(input.cwd).pipe(
          Effect.flatMap((repository) =>
            repository
              ? Effect.succeed(repository)
              : defaultVcsDriver.isInsideWorkTree(input.cwd).pipe(
                  Effect.map((isInsideWorkTree) =>
                    isInsideWorkTree
                      ? {
                          kind: "git" as const,
                          rootPath: input.cwd,
                          metadataPath: null,
                          freshness: {
                            source: "live-local" as const,
                            observedAt: TEST_EPOCH,
                            expiresAt: Option.none(),
                          },
                        }
                      : null,
                  ),
                ),
          ),
          Effect.map((repository) =>
            repository
              ? ({
                  kind: repository.kind,
                  repository,
                  driver: defaultVcsDriver,
                } satisfies VcsDriverRegistry.VcsDriverHandle)
              : null,
          ),
        ),
      resolve: (input) =>
        Effect.succeed({
          kind:
            input.requestedKind === "auto" || !input.requestedKind ? "git" : input.requestedKind,
          repository: {
            kind:
              input.requestedKind === "auto" || !input.requestedKind ? "git" : input.requestedKind,
            rootPath: input.cwd,
            metadataPath: null,
            freshness: {
              source: "live-local",
              observedAt: TEST_EPOCH,
              expiresAt: Option.none(),
            },
          },
          driver: defaultVcsDriver,
        }),
      ...options?.layers?.vcsDriverRegistry,
    });
    const gitVcsDriverLayer = Layer.mock(GitVcsDriver.GitVcsDriver)({
      ...options?.layers?.gitVcsDriver,
    });
    const gitManagerLayer = Layer.mock(GitManager)({
      ...options?.layers?.gitManager,
    });
    const workspaceEntriesLayer = WorkspaceEntriesLive.pipe(
      Layer.provide(WorkspacePathsLive),
      Layer.provideMerge(vcsDriverRegistryLayer),
    );
    const workspaceAndProjectServicesLayer = Layer.mergeAll(
      WorkspacePathsLive,
      workspaceEntriesLayer,
      WorkspaceFileSystemLive.pipe(
        Layer.provide(WorkspacePathsLive),
        Layer.provide(workspaceEntriesLayer),
      ),
      ProjectFaviconResolverLive,
    );
    const gitWorkflowLayer = GitWorkflowService.layer.pipe(
      Layer.provideMerge(vcsDriverRegistryLayer),
      Layer.provideMerge(gitVcsDriverLayer),
      Layer.provideMerge(gitManagerLayer),
    );
    const gitAuthRemediationLayer = Layer.mock(GitAuthRemediationService.GitAuthRemediationService)(
      {
        ...options?.layers?.gitAuthRemediation,
      },
    );
    const vcsProvisioningLayer = VcsProvisioningService.layer.pipe(
      Layer.provide(vcsDriverRegistryLayer),
    );
    const vcsStatusBroadcasterLayer = options?.layers?.vcsStatusBroadcaster
      ? Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          ...options.layers.vcsStatusBroadcaster,
        })
      : VcsStatusBroadcaster.layer.pipe(Layer.provide(gitWorkflowLayer));

    const servedRoutesLayer = HttpRouter.serve(makeRoutesLayer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          options?.layers?.analytics
            ? Layer.succeed(AnalyticsService, options.layers.analytics)
            : AnalyticsService.layerTest,
          // Claude's `mcp login` RPC spawns through the PTY adapter; this seam never runs it.
          Layer.succeed(PtyAdapter, {
            spawn: () =>
              Effect.succeed({
                pid: 0,
                write: () => {},
                resize: () => {},
                kill: () => {},
                onData: () => () => {},
                onExit: () => () => {},
              }),
          }),
          Layer.mock(Keybindings)({
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
            ...options?.layers?.keybindings,
          }),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          // Real rather than mocked: it holds no resources and its whole
          // behaviour is the rendezvous, so a mock would only assert wiring.
          PreviewAutomationBroker.layer,
          // Real too: a tunnel holds a socket only while one is open, and the
          // scan only runs when asked.
          PreviewTunnel.layer,
          LocalServers.layer,
          // Pages are tested on their own (AgentPages.test.ts); here only the
          // endpoint and the read route need something to call.
          Layer.mock(AgentPages)({
            show: () => Effect.succeed({ outcome: "off" as const, detail: "off in this test" }),
            preview: () => Effect.succeed({ outcome: "off" as const, detail: "off in this test" }),
            read: () => Effect.fail(new AgentPageReadError({ message: "No pages in this test." })),
            pendingVersionIds: Effect.succeed(new Set<string>()),
            assetsDirOf: () => null,
          }),
          // Real: it only reads files a step names.
          PictureStoreLive,
          // MCP app cards are tested on their own (McpApps.test.ts); here
          // only the routes need something to call.
          Layer.mock(McpApps)({}),
          // Outside agents' tools are tested on their own (connectToolHandlers.test.ts).
          Layer.mock(OutsideAgentRequests)({}),
          Layer.mock(OutsideAgentConnections)({}),
          // Suggested commands are tested on their own; here only the routes
          // and the tool endpoint need something to call.
          // Agents' settings changes are tested on their own (AgentSettingsChanges.test.ts).
          Layer.mock(AgentSettingsChanges)({}),
          // So are agents' requests for keys (AgentSecretRequests.test.ts).
          Layer.mock(AgentSecretRequests)({ destinations: {} as never }),
          // Devices are tested on their own (device/*.test.ts); the routes only need them built.
          Layer.mock(DeviceService)({}),
          Layer.mock(DeviceChannels)({ releaseConnection: () => Effect.void }),
          // Computer and Chrome control are tested on their own (McpComputerServer.test.ts).
          Layer.mock(ComputerControlService)({ supportsNativeApps: false }),
          // The watched keys' registry, empty: the routes' doors read it.
          SecretScrubberLive,
          Layer.mock(CommandRuns)({
            request: () => Effect.succeed({ outcome: "off" as const, detail: "off in this test" }),
            start: () => Effect.fail(new CommandRunError({ message: "No runs in this test." })),
            sendOutput: () =>
              Effect.fail(new CommandRunError({ message: "No runs in this test." })),
          }),
          // Real too: with no models on disk it only reports "missing" and
          // never starts the worker, so a mock would assert nothing.
          DictationLive,
          Layer.mock(ProviderRegistry)({
            getProviders: Effect.succeed([]),
            refresh: () => Effect.succeed([]),
            refreshInstance: () => Effect.succeed([]),
            consumeRateLimitResetCredit: () =>
              Effect.succeed({ outcome: "nothingToReset", providers: [] }),
            getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
              ),
            setProviderMaintenanceActionState: () => Effect.succeed([]),
            streamChanges: Stream.empty,
            ...options?.layers?.providerRegistry,
          }),
          Layer.mock(ProviderService)({
            startSession: () => Effect.die(new Error("Unsupported provider call in test")),
            sendTurn: () => Effect.die(new Error("Unsupported provider call in test")),
            steerTurn: () => Effect.die(new Error("Unsupported provider call in test")),
            startReview: () => Effect.die(new Error("Unsupported provider call in test")),
            interruptTurn: () => Effect.die(new Error("Unsupported provider call in test")),
            compactContext: () => Effect.die(new Error("Unsupported provider call in test")),
            respondToRequest: () => Effect.die(new Error("Unsupported provider call in test")),
            respondToUserInput: () => Effect.die(new Error("Unsupported provider call in test")),
            stopSession: () => Effect.die(new Error("Unsupported provider call in test")),
            listSessions: () => Effect.succeed([]),
            getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
            getInstanceInfo: (instanceId) =>
              Effect.succeed({
                instanceId,
                driverKind: ProviderDriverKind.make("codex"),
                displayName: undefined,
                enabled: true,
                continuationIdentity: {
                  driverKind: ProviderDriverKind.make("codex"),
                  continuationKey: `codex:instance:${instanceId}`,
                },
              }),
            rollbackConversation: () => Effect.die(new Error("Unsupported provider call in test")),
            deleteThread: () => Effect.die(new Error("Unsupported provider call in test")),
            streamEvents: Stream.empty,
            ...options?.layers?.providerService,
          }),
          Layer.mock(ProviderCommandReactor)({
            warmUp: () => Effect.void,
            warmUpStandby: () => Effect.void,
          }),
          Layer.mock(RelayHost)({
            snapshots: Stream.empty,
            admitDirect: () => null,
            acceptDirect: () => Effect.succeed(null),
            directRoutes: () => Effect.succeed([]),
            isRevokedDevice: () => Effect.succeed(false),
            ...options?.layers?.relayHost,
          }),
          Layer.mock(PushAlerts)({
            setViewing: () => Effect.void,
            releaseViewer: () => Effect.void,
            ...options?.layers?.pushAlerts,
          }),
          Layer.mock(RelayDeviceRepository)({
            getDevice: () => Effect.succeed(Option.none()),
            getDeviceBySession: () => Effect.succeed(Option.none()),
            listDevices: Effect.succeed([]),
            ...options?.layers?.relayDeviceRepository,
          }),
          Layer.mock(ComputerLinks)({
            snapshot: Effect.succeed({ outbound: [], inbound: [], pending: [] }),
            changes: Stream.make({ outbound: [], inbound: [], pending: [] }),
            ...options?.layers?.computerLinks,
          }),
          Layer.mock(ScheduledTasks)({
            snapshot: Effect.succeed({ tasks: [], requests: [], timeZone: "UTC" }),
            changes: Stream.make({ tasks: [], requests: [], timeZone: "UTC" }),
            ...options?.layers?.scheduledTasks,
          }),
          Layer.mock(ThemeLibrary)({
            changes: Stream.make({ entries: [] }),
            ...options?.layers?.themeLibrary,
          }),
          Layer.mock(ThemeShowcase)({}),
          Layer.mock(ThemeVsCode)({}),
          Layer.mock(LinkRequests)({
            pending: Effect.succeed([]),
            pendingChanges: Stream.empty,
            ...options?.layers?.linkRequests,
          }),
          Layer.mock(LinkMoves)({
            pending: Effect.succeed([]),
            pendingChanges: Stream.empty,
          }),
          Layer.mock(ThreadMoves)({}),
          Layer.mock(MoveQueue)({}),
          Layer.mock(ChatReadGate)({ ...options?.layers?.chatReadGate }),
          Layer.mock(ChatReadAnswers)({}),
          Layer.mock(ComputerLinkClient)({
            cachedDescribe: () => null,
            noteRemoteLabel: () => undefined,
            remoteLabelChanges: Stream.empty,
          }),
          Layer.mock(ProjectSetups)({}),
          Layer.mock(ProjectContext)({
            changes: Stream.make({ briefs: [], notes: [], suggestions: [] }),
          }),
          Layer.mock(ProjectSetupSource)({}),
          Layer.mock(OutsideAgentSignIn)({ bootId: "test-boot" }),
          Layer.mock(AssistantAlerts)({ targets: Stream.make([]) }),
          Layer.mock(Assistants)({ serveMcp: () => Effect.void }),
          Layer.mock(ThreadSearch)({
            search: () => Effect.succeed({ matches: [], truncated: false }),
            ...options?.layers?.threadSearch,
          }),
          // Usage scans real provider transcript directories; the empty summary
          // keeps the RPC surface resolvable without touching the host's files.
          UsageService.layerTest,
        ),
      ),
      Layer.provide(
        Layer.mock(ServerSettingsService)({
          start: Effect.void,
          ready: Effect.void,
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          readStored: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          updateSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.succeed(Stream.empty),
          ...options?.layers?.serverSettings,
        }),
      ),
      Layer.provide(
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          ...options?.layers?.externalLauncher,
        }),
      ),
      Layer.provide(
        Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({
          read: Effect.succeed({
            serverPid: process.pid,
            readAt: TEST_EPOCH,
            processCount: 0,
            totalRssBytes: 0,
            totalCpuPercent: 0,
            processes: [],
            error: Option.none(),
          }),
          signal: (input) =>
            Effect.succeed({
              pid: input.pid,
              signal: input.signal,
              signaled: true,
              message: Option.none(),
            }),
        }),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(StallMonitor.StallMonitor)({ stalls: Stream.empty }),
          Layer.mock(ThreadCpuUsage.ThreadCpuUsage)({
            read: Effect.succeed({
              readAt: TEST_EPOCH,
              windowMs: 60_000,
              coreCount: 1,
              machineCpuPercent: null,
              groups: [],
              error: Option.none(),
            }),
          }),
          Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({
            readCurrent: Effect.succeed({
              serverPid: process.pid,
              readAt: TEST_EPOCH,
              processCount: 0,
              totalRssBytes: 0,
              totalCpuPercent: 0,
              processes: [],
              error: Option.none(),
            }),
            readHistory: (input) =>
              Effect.succeed({
                readAt: TEST_EPOCH,
                windowMs: input.windowMs,
                bucketMs: input.bucketMs,
                sampleIntervalMs: 5_000,
                retainedSampleCount: 0,
                totalCpuSecondsApprox: 0,
                buckets: [],
                topProcesses: [],
                error: Option.none(),
              }),
          }),
        ),
      ),
      Layer.provide(
        Layer.mock(TraceDiagnostics.TraceDiagnostics)({
          read: () =>
            Effect.succeed({
              traceFilePath: "",
              scannedFilePaths: [],
              readAt: TEST_EPOCH,
              recordCount: 0,
              parseErrorCount: 0,
              firstSpanAt: Option.none(),
              lastSpanAt: Option.none(),
              failureCount: 0,
              interruptionCount: 0,
              slowSpanThresholdMs: 1_000,
              slowSpanCount: 0,
              logLevelCounts: {},
              topSpansByCount: [],
              slowestSpans: [],
              commonFailures: [],
              latestFailures: [],
              latestWarningAndErrorLogs: [],
              partialFailure: Option.none(),
              error: Option.none(),
            }),
        }),
      ),
      Layer.provide(gitManagerLayer),
      Layer.provide(gitVcsDriverLayer),
      Layer.provide(gitWorkflowLayer),
      Layer.provide(gitAuthRemediationLayer),
      Layer.provide(vcsProvisioningLayer),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
            ...options?.layers?.sourceControlRepositoryService,
          }),
          Layer.mock(PullRequestAutomationWatcher)({}),
          Layer.mock(PullRequestService)({ ...options?.layers?.pullRequests }),
          Layer.mock(CheckReceipts)({}),
          Layer.mock(WorktreePorts)({}),
          Layer.mock(WorktreeCleanupScripts)({
            remove: ({ removeWorktree }) => removeWorktree({}),
          }),
          Layer.mock(IssueService)({}),
          Layer.mock(CiService)({}),
          Layer.mock(CiFailureAlerts)({}),
          Layer.mock(CiInsights)({}),
          Layer.mock(StorageInsights)({}),
          PullRequestObservations.layer,
        ),
      ),
      Layer.provideMerge(vcsStatusBroadcasterLayer),
      Layer.provide(
        Layer.mock(ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
          ...options?.layers?.projectSetupScriptRunner,
        }),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(TerminalManager)({
            ...options?.layers?.terminalManager,
          }),
          Layer.mock(ProviderAuthSessions)({
            ...options?.layers?.providerAuthSessions,
          }),
          Layer.mock(ProviderAccounts)({
            ...options?.layers?.providerAccounts,
          }),
          Layer.mock(AcpRegistryAgents)({
            ...options?.layers?.acpRegistryAgents,
          }),
        ),
      ),
      Layer.provide(
        Layer.mock(OrchestrationEngineService)({
          readEvents: () => Stream.empty,
          readThreadEvents: () => Effect.succeed([]),
          dispatch: () => Effect.succeed({ sequence: 0 }),
          getCommandReceipt: () => Effect.succeed(Option.none()),
          streamDomainEvents: Stream.empty,
          subscribeDomainEvents: Effect.succeed(Stream.empty),
          ...options?.layers?.orchestrationEngine,
        }),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionSnapshotQuery)({
            getProjectCatalog: () => Effect.succeed(makeDefaultProjectCatalog()),
            getCommandReadModel: () => Effect.succeed(makeDefaultOrchestrationReadModel()),
            getSnapshot: () => Effect.succeed(makeDefaultOrchestrationReadModel()),
            getShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 0,
                projects: [],
                threads: [],
                updatedAt: "1970-01-01T00:00:00.000Z",
              }),
            getArchivedShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 0,
                projects: [],
                threads: [],
                updatedAt: "1970-01-01T00:00:00.000Z",
              }),
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 0 }),
            getProjectShellById: () => Effect.succeed(Option.none()),
            getThreadShellById: () => Effect.succeed(Option.none()),
            getTurnActivities: () => Effect.succeed([]),
            getThreadMessage: () => Effect.succeed(Option.none()),
            hasAssistantMessageForTurn: () => Effect.succeed(false),
            getThreadIngestionContext: () => Effect.succeed(Option.none()),
            listThreadsWithMove: () => Effect.succeed([]),
            isThreadWorkspacePathInUse: () => Effect.succeed(false),
            getThreadDetailById: () => Effect.succeed(Option.none()),
            getCounts: () => Effect.succeed({ projectCount: 0, threadCount: 0 }),
            getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
            getThreadCheckpointContext: () => Effect.succeed(Option.none()),
            ...options?.layers?.projectionSnapshotQuery,
          }),
          Layer.mock(ProjectionTurnRepository)({
            listByThreadId: () => Effect.succeed([]),
          }),
        ),
      ),
      Layer.provide(
        Layer.mock(CheckpointDiffQuery)({
          getTurnDiff: () =>
            Effect.succeed({
              threadId: defaultThreadId,
              fromTurnCount: 0,
              toTurnCount: 0,
              diff: "",
            }),
          getFullThreadDiff: () =>
            Effect.succeed({
              threadId: defaultThreadId,
              fromTurnCount: 0,
              toTurnCount: 0,
              diff: "",
            }),
          ...options?.layers?.checkpointDiffQuery,
        }).pipe(Layer.merge(Layer.mock(ProjectMedia)({ ...options?.layers?.projectMedia }))),
      ),
      Layer.provide(
        Layer.mock(CheckpointRevert)({
          resolveContext: () =>
            Effect.succeed({
              kind: "unavailable" as const,
              detail: "Revert is unavailable in this test harness.",
            }),
          getRevertPlan: (input) =>
            Effect.succeed({
              threadId: input.threadId,
              turnCount: input.turnCount,
              currentTurnCount: input.turnCount,
              mode: "selective" as const,
              revertPaths: [],
              revertFileCount: 0,
              conflicts: [],
              conflictCount: 0,
              unattributedPathCount: 0,
              hasProviderSession: true,
            }),
          ...options?.layers?.checkpointRevert,
        }),
      ),
    );

    const appLayer = servedRoutesLayer.pipe(
      Layer.provide(
        Layer.mock(BrowserTraceCollector)({
          record: () => Effect.void,
          ...options?.layers?.browserTraceCollector,
        }),
      ),
      Layer.provide(
        Layer.mock(ServerLifecycleEvents)({
          publish: (event) => Effect.succeed({ ...(event as any), sequence: 1 }),
          snapshot: Effect.succeed({ sequence: 0, events: [] }),
          stream: Stream.empty,
          ...options?.layers?.serverLifecycleEvents,
        }),
      ),
      Layer.provide(
        Layer.mock(ServerRuntimeStartup)({
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
          ...options?.layers?.serverRuntimeStartup,
        }),
      ),
      Layer.provide(
        Layer.mock(ServerEnvironment)({
          getEnvironmentId: Effect.succeed(testEnvironmentDescriptor.environmentId),
          getDescriptor: Effect.succeed(testEnvironmentDescriptor),
          currentLabel: () => testEnvironmentDescriptor.label,
          describe: (computerName) => ({
            ...testEnvironmentDescriptor,
            label: computerName ?? testEnvironmentDescriptor.label,
          }),
          labelChanges: Stream.never,
          ...options?.layers?.serverEnvironment,
        }),
      ),
      Layer.provide(
        Layer.mock(RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(null),
          ...options?.layers?.repositoryIdentityResolver,
        }),
      ),
      Layer.provideMerge(makeAuthTestLayer()),
      Layer.provide(workspaceAndProjectServicesLayer),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provide(layerConfig),
    );

    const app = yield* Layer.build(appLayer);
    // The app's own sign-ins, for a case that needs one no HTTP route makes
    // (a relay device's).
    return {
      ...config,
      sessions: Context.get(app, SessionCredentialService),
      retryPresence: suggestionRetryPresence(config),
    };
  });

const parseSessionCookieFromWsUrl = (
  wsUrl: string,
): { readonly cookie: string | null; readonly url: string } => {
  const next = new URL(wsUrl);
  const cookie = next.hash.startsWith("#cookie=")
    ? decodeURIComponent(next.hash.slice("#cookie=".length))
    : null;
  next.hash = "";
  return {
    cookie,
    url: next.toString(),
  };
};

const wsRpcProtocolLayer = (wsUrl: string) => {
  const { cookie, url } = parseSessionCookieFromWsUrl(wsUrl);

  return RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(url, cookie ? { headers: { cookie } } : undefined).pipe(
        Layer.provide(NodeWS.layerWebSocketConstructor),
      ),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
};

const makeWsRpcClient = RpcClient.make(WsRpcGroup);
type WsRpcClient =
  typeof makeWsRpcClient extends Effect.Effect<infer Client, any, any> ? Client : never;

const withWsRpcClient = <A, E, R>(
  wsUrl: string,
  f: (client: WsRpcClient) => Effect.Effect<A, E, R>,
) => makeWsRpcClient.pipe(Effect.flatMap(f), Effect.provide(wsRpcProtocolLayer(wsUrl)));

const appendSessionCookieToWsUrl = (url: string, sessionCookieHeader: string) => {
  const isAbsoluteUrl = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url);
  const next = new URL(url, "http://localhost");
  next.hash = `cookie=${encodeURIComponent(sessionCookieHeader)}`;
  return isAbsoluteUrl ? next.toString() : `${next.pathname}${next.search}${next.hash}`;
};

const getHttpServerUrl = (pathname = "") =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address as NetAddress.InetAddress;
    return `http://127.0.0.1:${address.port}${pathname}`;
  });

const bootstrapBrowserSession = (
  credential = defaultDesktopBootstrapToken,
  options?: {
    readonly headers?: Record<string, string>;
  },
) =>
  Effect.gen(function* () {
    const bootstrapUrl = yield* getHttpServerUrl("/api/auth/bootstrap");
    const response = yield* Effect.promise(() =>
      fetch(bootstrapUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...options?.headers,
        },
        body: JSON.stringify({
          credential,
        }),
      }),
    );
    const body = (yield* Effect.promise(() => response.json())) as {
      readonly authenticated: boolean;
      readonly sessionMethod: string;
      readonly expiresAt: string;
    };
    return {
      response,
      body,
      cookie: response.headers.get("set-cookie"),
    };
  });

const bootstrapBearerSession = (
  credential = defaultDesktopBootstrapToken,
  options?: {
    readonly headers?: Record<string, string>;
  },
) =>
  Effect.gen(function* () {
    const bootstrapUrl = yield* getHttpServerUrl("/api/auth/bootstrap/bearer");
    const response = yield* Effect.promise(() =>
      fetch(bootstrapUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...options?.headers,
        },
        body: JSON.stringify({
          credential,
        }),
      }),
    );
    const body = (yield* Effect.promise(() => response.json())) as {
      readonly authenticated: boolean;
      readonly sessionMethod: string;
      readonly expiresAt: string;
      readonly sessionToken?: string;
      readonly error?: string;
    };
    return {
      response,
      body,
    };
  });

class AuthenticationGetterError extends Data.TaggedError("AuthenticationGetterError")<{
  readonly message: string;
}> {}

const getAuthenticatedSessionCookieHeader = (credential = defaultDesktopBootstrapToken) =>
  Effect.gen(function* () {
    const { response, cookie } = yield* bootstrapBrowserSession(credential);
    if (!response.ok) {
      return yield* new AuthenticationGetterError({
        message: `Expected bootstrap session response to succeed, got ${response.status}`,
      });
    }

    if (!cookie) {
      return yield* new AuthenticationGetterError({
        message: "Expected bootstrap session response to set a cookie.",
      });
    }

    return cookie.split(";")[0] ?? cookie;
  });

const getAuthenticatedBearerSessionToken = (credential = defaultDesktopBootstrapToken) =>
  Effect.gen(function* () {
    const { response, body } = yield* bootstrapBearerSession(credential);
    if (!response.ok) {
      return yield* new AuthenticationGetterError({
        message: `Expected bearer bootstrap response to succeed, got ${response.status}`,
      });
    }

    if (!body.sessionToken) {
      return yield* new AuthenticationGetterError({
        message: "Expected bearer bootstrap response to include a session token.",
      });
    }

    return body.sessionToken;
  });

const extractSessionTokenFromSetCookie = (cookieHeader: string): string => {
  const [nameValue] = cookieHeader.split(";", 1);
  const token = nameValue?.split("=", 2)[1];
  if (!token) {
    throw new Error("Expected session cookie header to contain a token value.");
  }
  return token;
};

const splitHeaderTokens = (value: string | null) =>
  (value ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .toSorted();

const assertBrowserApiCorsHeaders = (headers: Headers) => {
  assert.equal(headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(splitHeaderTokens(headers.get("access-control-allow-methods")), [
    "GET",
    "OPTIONS",
    "POST",
  ]);
  assert.deepEqual(splitHeaderTokens(headers.get("access-control-allow-headers")), [
    "authorization",
    "b3",
    "content-type",
    "traceparent",
  ]);
};
const crossOriginClientOrigin = "http://remote-client.test:3773";

/**
 * Suites here run on the test clock, so `Effect.sleep`/`Effect.timeout` never
 * advance on their own. Assertions about real sockets closing need wall-clock
 * time instead.
 */
const wallClockSleep = (durationMs: number) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, durationMs);
      }),
  );

const getWsServerUrl = (
  pathname = "",
  options?: { authenticated?: boolean; credential?: string },
) =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address as NetAddress.InetAddress;
    const baseUrl = `ws://127.0.0.1:${address.port}${pathname}`;
    if (options?.authenticated === false) {
      return baseUrl;
    }
    return appendSessionCookieToWsUrl(
      baseUrl,
      yield* getAuthenticatedSessionCookieHeader(options?.credential),
    );
  });

it.layer(NodeServices.layer)("server router seam", (it) => {
  it.effect("carries a direct device connection both ways and reports when it ends", () =>
    Effect.gen(function* () {
      const received: Array<string> = [];
      const ended = yield* Deferred.make<void>();
      // An echo stands in for the encrypted pipe the relay host would open.
      yield* relayDirectRouteLayer.pipe(
        HttpRouter.serve,
        Layer.provide(
          Layer.mock(RelayHost)({
            admitDirect: () => ({ release: () => undefined }),
            acceptDirect: ({ duplex }) =>
              Effect.succeed({
                receive: (data) => {
                  const text = String(data);
                  received.push(text);
                  duplex.send(new TextEncoder().encode(`echo ${text}`));
                },
                closed: () => Effect.runSync(Deferred.succeed(ended, undefined)),
                close: () => undefined,
              }),
            isRevokedDevice: () => Effect.succeed(false),
          }),
        ),
        Layer.build,
      );

      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const socket = yield* Effect.callback<NodeWS.WebSocket, Error>((resume) => {
        const socket = new NodeWS.WebSocket(`ws://127.0.0.1:${address.port}/relay/direct/device-1`);
        socket.once("open", () => resume(Effect.succeed(socket)));
        socket.once("error", (error) => resume(Effect.fail(error)));
      });
      const reply = yield* Effect.callback<string>((resume) => {
        socket.once("message", (data) => resume(Effect.succeed(String(data))));
        socket.send("hello");
      });
      assert.strictEqual(reply, "echo hello");
      assert.deepStrictEqual(received, ["hello"]);

      socket.close();
      yield* Deferred.await(ended).pipe(Effect.timeout("5 seconds"));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.unwrap(
          Effect.promise(async () => {
            const NodeHttp = await import("node:http");
            return NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 });
          }),
        ),
      ),
    ),
  );

  it.effect("forwards WebSocket compression options through the Node HTTP server", () =>
    Effect.gen(function* () {
      yield* HttpRouter.add(
        "GET",
        "/compressed-ws",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const socket = yield* Effect.orDie(request.upgrade);
          const { pull } = yield* Effect.orDie(socket.reader);
          yield* Effect.forever(pull).pipe(Effect.ignore);
          return HttpServerResponse.empty();
        }),
      ).pipe(HttpRouter.serve, Layer.build);

      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const socket = yield* Effect.acquireRelease(
        Effect.callback<NodeWS.WebSocket, Error>((resume) => {
          const socket = new NodeWS.WebSocket(`ws://127.0.0.1:${address.port}/compressed-ws`, {
            perMessageDeflate: true,
          });
          socket.once("open", () => resume(Effect.succeed(socket)));
          socket.once("error", (error) => resume(Effect.fail(error)));
        }),
        (socket) => Effect.sync(() => socket.close()),
      );

      assert.include(socket.extensions, "permessage-deflate");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.unwrap(
          Effect.promise(async () => {
            const NodeHttp = await import("node:http");
            return NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate: true },
            });
          }),
        ),
      ),
    ),
  );

  it.effect(
    "skips direct handshake allocation on plain HTTP probes and keys proxied loopback upgrades by client IP",
    () =>
      Effect.gen(function* () {
        const admitted: Array<string | null> = [];
        let acceptCount = 0;
        yield* relayDirectRouteLayer.pipe(
          HttpRouter.serve,
          Layer.provide(
            Layer.mock(RelayHost)({
              admitDirect: (address) => {
                admitted.push(address);
                return { release: () => undefined };
              },
              acceptDirect: ({ duplex }) => {
                acceptCount += 1;
                return Effect.succeed({
                  receive: (data) => duplex.send(new TextEncoder().encode(String(data))),
                  closed: () => undefined,
                  close: () => undefined,
                });
              },
              isRevokedDevice: (deviceId) => Effect.succeed(deviceId === "revoked-1"),
            }),
          ),
          Layer.build,
        );

        const server = yield* HttpServer.HttpServer;
        const address = server.address as NetAddress.InetAddress;
        const unknownProbe = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${address.port}/relay/direct/device-1`),
        );
        assert.strictEqual(unknownProbe.status, 404);
        const revokedProbe = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${address.port}/relay/direct/revoked-1`),
        );
        assert.strictEqual(revokedProbe.status, 410);
        assert.deepStrictEqual(admitted, []);
        assert.strictEqual(acceptCount, 0);

        const socket = yield* Effect.acquireRelease(
          Effect.callback<NodeWS.WebSocket, Error>((resume) => {
            const ws = new NodeWS.WebSocket(
              `ws://127.0.0.1:${address.port}/relay/direct/device-1`,
              { headers: { "x-forwarded-for": "198.51.100.1, 100.64.0.9" } },
            );
            ws.once("open", () => resume(Effect.succeed(ws)));
            ws.once("error", (error) => resume(Effect.fail(error)));
          }),
          (ws) => Effect.sync(() => ws.close()),
        );
        assert.strictEqual(socket.readyState, NodeWS.WebSocket.OPEN);
        assert.deepStrictEqual(admitted, ["100.64.0.9"]);
        assert.strictEqual(acceptCount, 1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.unwrap(
            Effect.promise(async () => {
              const NodeHttp = await import("node:http");
              return NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 });
            }),
          ),
        ),
      ),
  );

  it.effect(
    "strips permessage-deflate on direct loopback upgrades while keeping it for Tailscale Serve proxied upgrades",
    () =>
      Effect.gen(function* () {
        yield* HttpRouter.add(
          "GET",
          "/ws-compression-check",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const socket = yield* Effect.orDie(request.upgrade);
            const { pull } = yield* Effect.orDie(socket.reader);
            yield* Effect.forever(pull).pipe(Effect.ignore);
            return HttpServerResponse.empty();
          }),
        ).pipe(HttpRouter.serve, Layer.build);

        const server = yield* HttpServer.HttpServer;
        const address = server.address as NetAddress.InetAddress;
        const directLoopback = yield* Effect.acquireRelease(
          Effect.callback<NodeWS.WebSocket, Error>((resume) => {
            const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${address.port}/ws-compression-check`, {
              perMessageDeflate: true,
            });
            ws.once("open", () => resume(Effect.succeed(ws)));
            ws.once("error", (error) => resume(Effect.fail(error)));
          }),
          (ws) => Effect.sync(() => ws.close()),
        );
        assert.strictEqual(directLoopback.extensions, "");

        const proxiedLoopback = yield* Effect.acquireRelease(
          Effect.callback<NodeWS.WebSocket, Error>((resume) => {
            const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${address.port}/ws-compression-check`, {
              perMessageDeflate: true,
              headers: { "x-forwarded-for": "100.64.0.9" },
            });
            ws.once("open", () => resume(Effect.succeed(ws)));
            ws.once("error", (error) => resume(Effect.fail(error)));
          }),
          (ws) => Effect.sync(() => ws.close()),
        );
        assert.include(proxiedLoopback.extensions, "permessage-deflate");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.unwrap(
            Effect.promise(async () => {
              const NodeHttp = await import("node:http");
              return NodeHttpServer.layer(
                () => disableLoopbackWebsocketCompression(NodeHttp.createServer()),
                {
                  host: "127.0.0.1",
                  port: 0,
                  websocket: { perMessageDeflate: true },
                },
              );
            }),
          ),
        ),
      ),
  );

  it.effect("answers 503 before the router attaches instead of leaving requests hanging", () =>
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const url = `http://127.0.0.1:${address.port}/.well-known/threadlines/environment`;
      const get = () => Effect.promise(() => fetch(url, { signal: AbortSignal.timeout(5_000) }));

      const starting = yield* get();
      assert.strictEqual(starting.status, 503);
      assert.strictEqual(starting.headers.get("retry-after"), "1");

      yield* HttpRouter.add(
        "GET",
        "/.well-known/threadlines/environment",
        HttpServerResponse.text("ready"),
      ).pipe(HttpRouter.serve, Layer.build);

      const ready = yield* get();
      assert.strictEqual(ready.status, 200);
      assert.strictEqual(yield* Effect.promise(() => ready.text()), "ready");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.unwrap(
          Effect.promise(async () => {
            const NodeHttp = await import("node:http");
            return NodeHttpServer.layer(
              () => answerRequestsWhileStarting(NodeHttp.createServer()),
              {
                host: "127.0.0.1",
                port: 0,
              },
            );
          }),
        ),
      ),
    ),
  );

  it.effect("gives everything above its HTTP server the server's own way to start programs", () =>
    Effect.gen(function* () {
      const before = process.env[SERVER_ADDED_VARIABLE];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (before === undefined) delete process.env[SERVER_ADDED_VARIABLE];
          else process.env[SERVER_ADDED_VARIABLE] = before;
        }),
      );
      // The server sets this on itself on Windows and keeps it from what it starts.
      process.env[SERVER_ADDED_VARIABLE] = "1";

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const seen = yield* spawner.string(
        ChildProcess.make(process.execPath, ["-p", `process.env.${SERVER_ADDED_VARIABLE}`]),
      );

      assert.equal(seen.trim(), "undefined");
    }).pipe(
      Effect.provide(
        HttpServerLive.pipe(
          Layer.updateService(ServerConfig, (config) => ({ ...config, host: "127.0.0.1" })),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-http-server-" }),
          ),
        ),
      ),
    ),
  );

  it.effect("serves static index content for GET / when staticDir is configured", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-router-static-",
      });
      const indexPath = path.join(staticDir, "index.html");
      yield* fileSystem.writeFileString(indexPath, "<html>router-static-ok</html>");

      yield* buildAppUnderTest({ config: { staticDir } });

      const response = yield* HttpClient.get("/");
      assert.equal(response.status, 200);
      assert.include(yield* response.text, "router-static-ok");
      assert.equal(response.headers["cache-control"], "no-cache");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("answers a missing build file with 404 rather than the app page", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-router-missing-asset-",
      });
      yield* fileSystem.writeFileString(path.join(staticDir, "index.html"), "<html>app</html>");

      yield* buildAppUnderTest({ config: { staticDir } });

      // A page from before an update asks for a chunk the new build renamed.
      // Given the app page instead, the browser rejects it as the wrong type.
      const staleChunk = yield* HttpClient.get("/assets/_chat-Ba9ttbgo.js");
      assert.equal(staleChunk.status, 404);
      const route = yield* HttpClient.get("/environment-1/thread-1");
      assert.equal(route.status, 200);
      assert.include(yield* route.text, "<html>app</html>");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("compresses and immutably caches hashed static assets for remote access", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-router-compressed-static-",
      });
      const assetsDir = path.join(staticDir, "assets");
      yield* fileSystem.makeDirectory(assetsDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(assetsDir, "app-abcdefgh.js"),
        `export const repeated = "${"threadlines-".repeat(1_000)}";`,
      );

      yield* buildAppUnderTest({
        config: { staticDir, host: "0.0.0.0" },
      });

      const url = yield* getHttpServerUrl("/assets/app-abcdefgh.js");
      const response = yield* Effect.promise(() =>
        fetch(url, { headers: { "Accept-Encoding": "br, gzip" } }),
      );

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), "br");
      assert.equal(response.headers.get("vary"), "Accept-Encoding");
      assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.include(yield* Effect.promise(() => response.text()), "threadlines-threadlines");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("keeps loopback static responses uncompressed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-router-loopback-static-",
      });
      yield* fileSystem.writeFileString(path.join(staticDir, "app.js"), "x".repeat(4_000));

      yield* buildAppUnderTest({ config: { staticDir, host: "127.0.0.1" } });

      const url = yield* getHttpServerUrl("/app.js");
      const response = yield* Effect.promise(() =>
        fetch(url, { headers: { "Accept-Encoding": "br, gzip" } }),
      );

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-encoding"), null);
      assert.equal(response.headers.get("cache-control"), "public, max-age=3600");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("redirects to dev URL when configured", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: { devUrl: new URL("http://127.0.0.1:5173") },
      });

      const url = yield* getHttpServerUrl("/foo/bar?token=test-token");
      const response = yield* Effect.promise(() => fetch(url, { redirect: "manual" }));

      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get("location"),
        "http://127.0.0.1:5173/foo/bar?token=test-token",
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves project favicon requests before the dev URL redirect", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-router-project-favicon-",
      });
      yield* fileSystem.writeFileString(
        path.join(projectDir, "favicon.svg"),
        "<svg>router-project-favicon</svg>",
      );

      yield* buildAppUnderTest({
        config: { devUrl: new URL("http://127.0.0.1:5173") },
      });

      const response = yield* HttpClient.get(
        `/api/project-favicon?cwd=${encodeURIComponent(projectDir)}`,
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
          },
        },
      );

      assert.equal(response.status, 200);
      assert.equal(yield* response.text, "<svg>router-project-favicon</svg>");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.equal(response.headers["content-security-policy"], "sandbox");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves the fallback project favicon when no icon exists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const projectDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-router-project-favicon-fallback-",
      });

      yield* buildAppUnderTest({
        config: { devUrl: new URL("http://127.0.0.1:5173") },
      });

      const response = yield* HttpClient.get(
        `/api/project-favicon?cwd=${encodeURIComponent(projectDir)}`,
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
          },
        },
      );

      assert.equal(response.status, 200);
      assert.include(yield* response.text, 'data-fallback="project-favicon"');
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.equal(response.headers["content-security-policy"], "sandbox");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("rejects plugin icon paths outside the current extension inventory", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outsideDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "threadlines-router-plugin-icon-outside-",
      });
      const outsideIconPath = path.join(outsideDir, "icon.png");
      yield* fileSystem.writeFile(outsideIconPath, new Uint8Array([137, 80, 78, 71]));

      yield* buildAppUnderTest();

      const response = yield* HttpClient.get(
        `/api/plugin-icon?path=${encodeURIComponent(outsideIconPath)}`,
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
          },
        },
      );

      assert.equal(response.status, 404);
      assert.equal(yield* response.text, "Not Found");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves the public environment descriptor without requiring auth", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/.well-known/threadlines/environment");
      const response = yield* Effect.promise(() => fetch(url));
      const body = (yield* Effect.promise(() =>
        response.json(),
      )) as typeof testEnvironmentDescriptor;

      assert.equal(response.status, 200);
      assert.deepEqual(body, testEnvironmentDescriptor);
      assert.isNull(response.headers.get(DESKTOP_LAUNCH_ID_HEADER));
      assert.isNull(response.headers.get(DESKTOP_STARTUP_STEPS_HEADER));
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("echoes the desktop launch id on the environment descriptor route", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({ config: { desktopLaunchId: "launch-under-test" } });

      const url = yield* getHttpServerUrl("/.well-known/threadlines/environment");
      const response = yield* Effect.promise(() => fetch(url));

      assert.equal(response.status, 200);
      assert.equal(response.headers.get(DESKTOP_LAUNCH_ID_HEADER), "launch-under-test");
      // And where its start went, which the desktop app reports.
      const steps = JSON.parse(response.headers.get(DESKTOP_STARTUP_STEPS_HEADER) ?? "{}");
      assert.containsAllKeys(steps, ["loadMs", "databaseMs", "chatsMs", "servicesMs"]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves the legacy T3 environment descriptor route for compatibility", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/.well-known/t3/environment");
      const response = yield* Effect.promise(() => fetch(url));
      const body = (yield* Effect.promise(() =>
        response.json(),
      )) as typeof testEnvironmentDescriptor;

      assert.equal(response.status, 200);
      assert.deepEqual(body, testEnvironmentDescriptor);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("includes CORS headers on public environment descriptor responses", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/.well-known/threadlines/environment");
      const response = yield* Effect.promise(() =>
        fetch(url, {
          headers: {
            origin: crossOriginClientOrigin,
          },
        }),
      );
      const body = (yield* Effect.promise(() =>
        response.json(),
      )) as typeof testEnvironmentDescriptor;

      assert.equal(response.status, 200);
      assertBrowserApiCorsHeaders(response.headers);
      assert.deepEqual(body, testEnvironmentDescriptor);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("reports unauthenticated session state without requiring auth", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/api/auth/session");
      const response = yield* Effect.promise(() => fetch(url));
      const body = (yield* Effect.promise(() => response.json())) as {
        readonly authenticated: boolean;
        readonly auth: {
          readonly policy: string;
          readonly bootstrapMethods: ReadonlyArray<string>;
          readonly sessionMethods: ReadonlyArray<string>;
          readonly sessionCookieName: string;
        };
      };

      assert.equal(response.status, 200);
      assert.equal(body.authenticated, false);
      assert.equal(body.auth.policy, "desktop-managed-local");
      assert.deepEqual(body.auth.bootstrapMethods, ["desktop-bootstrap"]);
      assert.deepEqual(body.auth.sessionMethods, [
        "browser-session-cookie",
        "bearer-session-token",
      ]);
      assert.isTrue(body.auth.sessionCookieName.startsWith("threadlines_session_"));
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("bootstraps a browser session and authenticates the session endpoint via cookie", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const {
        response: bootstrapResponse,
        body: bootstrapBody,
        cookie: setCookie,
      } = yield* bootstrapBrowserSession();

      assert.equal(bootstrapResponse.status, 200);
      assert.equal(bootstrapBody.authenticated, true);
      assert.equal(bootstrapBody.sessionMethod, "browser-session-cookie");
      assert.isUndefined((bootstrapBody as { readonly sessionToken?: string }).sessionToken);
      assert.isDefined(setCookie);

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* Effect.promise(() =>
        fetch(sessionUrl, {
          headers: {
            cookie: setCookie?.split(";")[0] ?? "",
          },
        }),
      );
      const sessionBody = (yield* Effect.promise(() => sessionResponse.json())) as {
        readonly authenticated: boolean;
        readonly sessionMethod?: string;
      };

      assert.equal(sessionResponse.status, 200);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.sessionMethod, "browser-session-cookie");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "bootstraps a bearer session and authenticates the session endpoint via authorization header",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const { response: bootstrapResponse, body: bootstrapBody } =
          yield* bootstrapBearerSession();

        assert.equal(bootstrapResponse.status, 200);
        assert.equal(bootstrapBody.authenticated, true);
        assert.equal(bootstrapBody.sessionMethod, "bearer-session-token");
        assert.equal(typeof bootstrapBody.sessionToken, "string");
        assert.isTrue((bootstrapBody.sessionToken?.length ?? 0) > 0);

        const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
        const sessionResponse = yield* Effect.promise(() =>
          fetch(sessionUrl, {
            headers: {
              authorization: `Bearer ${bootstrapBody.sessionToken ?? ""}`,
            },
          }),
        );
        const sessionBody = (yield* Effect.promise(() => sessionResponse.json())) as {
          readonly authenticated: boolean;
          readonly sessionMethod?: string;
        };

        assert.equal(sessionResponse.status, 200);
        assert.equal(sessionBody.authenticated, true);
        assert.equal(sessionBody.sessionMethod, "bearer-session-token");
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("issues short-lived websocket tokens for authenticated bearer sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const bearerToken = yield* getAuthenticatedBearerSessionToken();
      const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
      const wsTokenResponse = yield* Effect.promise(() =>
        fetch(wsTokenUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearerToken}`,
          },
        }),
      );
      const wsTokenBody = (yield* Effect.promise(() => wsTokenResponse.json())) as {
        readonly token: string;
        readonly expiresAt: string;
      };

      assert.equal(wsTokenResponse.status, 200);
      assert.equal(typeof wsTokenBody.token, "string");
      assert.isTrue(wsTokenBody.token.length > 0);
      assert.equal(typeof wsTokenBody.expiresAt, "string");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("keeps a client app's session off /peer, the linked computers' socket", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const bearerToken = yield* getAuthenticatedBearerSessionToken();
      const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
      const wsTokenBody = (yield* Effect.promise(() =>
        fetch(wsTokenUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${bearerToken}` },
        }).then((response) => response.json()),
      )) as { readonly token: string };
      const peerUrl = yield* getHttpServerUrl("/peer");

      const withOwnerToken = yield* Effect.promise(() =>
        fetch(`${peerUrl}?wsToken=${encodeURIComponent(wsTokenBody.token)}`),
      );
      const withoutToken = yield* Effect.promise(() => fetch(peerUrl));
      const viaProxy = yield* Effect.promise(() =>
        fetch(peerUrl, { headers: { "x-forwarded-for": "100.64.0.9" } }),
      );

      assert.equal(withOwnerToken.status, 403);
      assert.equal(withoutToken.status, 401);
      assert.equal(viaProxy.status, 403);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("includes CORS headers on remote auth success responses", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const origin = crossOriginClientOrigin;
      const { response: bootstrapResponse, body: bootstrapBody } = yield* bootstrapBearerSession(
        defaultDesktopBootstrapToken,
        {
          headers: { origin },
        },
      );

      assert.equal(bootstrapResponse.status, 200);
      assertBrowserApiCorsHeaders(bootstrapResponse.headers);
      assert.equal(bootstrapBody.authenticated, true);
      assert.equal(typeof bootstrapBody.sessionToken, "string");

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* Effect.promise(() =>
        fetch(sessionUrl, {
          headers: {
            authorization: `Bearer ${bootstrapBody.sessionToken ?? ""}`,
            origin,
          },
        }),
      );
      const sessionBody = (yield* Effect.promise(() => sessionResponse.json())) as {
        readonly authenticated: boolean;
        readonly sessionMethod?: string;
      };

      assert.equal(sessionResponse.status, 200);
      assertBrowserApiCorsHeaders(sessionResponse.headers);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.sessionMethod, "bearer-session-token");

      const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
      const wsTokenResponse = yield* Effect.promise(() =>
        fetch(wsTokenUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bootstrapBody.sessionToken ?? ""}`,
            origin,
          },
        }),
      );
      const wsTokenBody = (yield* Effect.promise(() => wsTokenResponse.json())) as {
        readonly token: string;
      };

      assert.equal(wsTokenResponse.status, 200);
      assertBrowserApiCorsHeaders(wsTokenResponse.headers);
      assert.equal(typeof wsTokenBody.token, "string");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "responds to remote auth websocket-token preflight requests with authorization CORS headers",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
        const response = yield* Effect.promise(() =>
          fetch(wsTokenUrl, {
            method: "OPTIONS",
            headers: {
              origin: crossOriginClientOrigin,
              "access-control-request-method": "POST",
              "access-control-request-headers": "authorization",
            },
          }),
        );

        assert.equal(response.status, 204);
        assertBrowserApiCorsHeaders(response.headers);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("includes CORS headers on remote websocket-token auth failures", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
      const response = yield* Effect.promise(() =>
        fetch(wsTokenUrl, {
          method: "POST",
          headers: {
            origin: crossOriginClientOrigin,
          },
        }),
      );
      const body = (yield* Effect.promise(() => response.json())) as {
        readonly error?: string;
      };

      assert.equal(response.status, 401);
      assertBrowserApiCorsHeaders(response.headers);
      assert.equal(body.error, "Authentication required.");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("issues authenticated one-time pairing credentials for additional clients", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      const body = (yield* response.json) as {
        readonly credential: string;
        readonly expiresAt: string;
      };

      assert.equal(response.status, 200);
      assert.equal(typeof body.credential, "string");
      assert.isTrue(body.credential.length > 0);
      assert.equal(typeof body.expiresAt, "string");

      const bootstrapResult = yield* bootstrapBrowserSession(body.credential);
      assert.equal(bootstrapResult.response.status, 200);

      const reusedResult = yield* bootstrapBrowserSession(body.credential);
      assert.equal(reusedResult.response.status, 401);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("rejects unauthenticated pairing credential requests", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/api/auth/pairing-token");
      assert.equal(response.status, 401);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("lists and revokes pairing links for owner sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const createdResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const createdBody = (yield* createdResponse.json) as {
        readonly id: string;
        readonly credential: string;
      };

      const listResponse = yield* HttpClient.get("/api/auth/pairing-links", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const listedLinks = (yield* listResponse.json) as ReadonlyArray<{
        readonly id: string;
        readonly credential: string;
      }>;

      const revokeUrl = yield* getHttpServerUrl("/api/auth/pairing-links/revoke");
      const revokeResponse = yield* Effect.promise(() =>
        fetch(revokeUrl, {
          method: "POST",
          headers: {
            cookie: ownerCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({ id: createdBody.id }),
        }),
      );
      const revokedBootstrap = yield* bootstrapBrowserSession(createdBody.credential);

      assert.equal(createdResponse.status, 200);
      assert.equal(listResponse.status, 200);
      assert.isTrue(listedLinks.some((entry) => entry.id === createdBody.id));
      assert.equal(revokeResponse.status, 200);
      assert.equal(revokedBootstrap.response.status, 401);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("rejects pairing credential requests from non-owner paired sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      const ownerBody = (yield* ownerResponse.json) as {
        readonly credential: string;
      };
      assert.equal(ownerResponse.status, 200);

      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(ownerBody.credential);
      const pairedResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookie,
        },
      });
      const pairedBody = (yield* pairedResponse.json) as {
        readonly error: string;
      };

      assert.equal(pairedResponse.status, 403);
      assert.equal(pairedBody.error, "Only owner sessions can create pairing credentials.");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("lists paired clients and revokes other sessions while keeping the owner", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingTokenUrl = yield* getHttpServerUrl("/api/auth/pairing-token");
      const ownerPairingResponse = yield* Effect.promise(() =>
        fetch(pairingTokenUrl, {
          method: "POST",
          headers: {
            cookie: ownerCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            label: "Julius iPhone",
          }),
        }),
      );
      const ownerPairingBody = (yield* Effect.promise(() => ownerPairingResponse.json())) as {
        readonly credential: string;
        readonly label?: string;
      };
      assert.equal(ownerPairingResponse.status, 200);
      const pairedSessionBootstrap = yield* bootstrapBrowserSession(ownerPairingBody.credential, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
        },
      });
      const pairedSessionCookie = pairedSessionBootstrap.cookie?.split(";")[0];
      assert.isDefined(pairedSessionCookie);

      const pairedSessionCookieHeader = pairedSessionCookie ?? "";
      const listClientsUrl = yield* getHttpServerUrl("/api/auth/clients");
      const listBeforeResponse = yield* Effect.promise(() =>
        fetch(listClientsUrl, {
          headers: {
            cookie: ownerCookie,
          },
        }),
      );
      const clientsBefore = (yield* Effect.promise(() =>
        listBeforeResponse.json(),
      )) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
        readonly client: {
          readonly label?: string;
          readonly deviceType: string;
          readonly ipAddress?: string;
          readonly os?: string;
          readonly browser?: string;
        };
      }>;
      const pairedClientBefore = clientsBefore.find((entry) => !entry.current);
      const pairedSessionId = clientsBefore.find((entry) => !entry.current)?.sessionId;

      const revokeOthersResponse = yield* HttpClient.post("/api/auth/clients/revoke-others", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const revokeOthersBody = (yield* revokeOthersResponse.json) as {
        readonly revokedCount: number;
      };

      const listAfterResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clientsAfter = (yield* listAfterResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
      }>;

      const pairedClientPairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookieHeader,
        },
      });
      const pairedClientPairingBody = (yield* pairedClientPairingResponse.json) as {
        readonly error: string;
      };

      assert.equal(listBeforeResponse.status, 200);
      assert.equal(ownerPairingBody.label, "Julius iPhone");
      assert.lengthOf(clientsBefore, 2);
      assert.isDefined(pairedSessionId);
      assert.isDefined(pairedClientBefore);
      assert.deepInclude(pairedClientBefore?.client, {
        label: "Julius iPhone",
        deviceType: "mobile",
        os: "iOS",
        browser: "Safari",
        ipAddress: "127.0.0.1",
      });
      assert.equal(revokeOthersResponse.status, 200);
      assert.equal(revokeOthersBody.revokedCount, 1);
      assert.equal(listAfterResponse.status, 200);
      assert.lengthOf(clientsAfter, 1);
      assert.equal(clientsAfter[0]?.current, true);
      assert.equal(pairedClientPairingResponse.status, 401);
      assert.equal(pairedClientPairingBody.error, "Unauthorized request.");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("revokes an individual paired client session", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const pairingBody = (yield* pairingResponse.json) as {
        readonly credential: string;
      };
      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(
        pairingBody.credential,
      );

      const clientsResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clients = (yield* clientsResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
      }>;
      const pairedSessionId = clients.find((entry) => !entry.current)?.sessionId;
      assert.isDefined(pairedSessionId);

      const revokeUrl = yield* getHttpServerUrl("/api/auth/clients/revoke");
      const revokeResponse = yield* Effect.promise(() =>
        fetch(revokeUrl, {
          method: "POST",
          headers: {
            cookie: ownerCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({ sessionId: pairedSessionId }),
        }),
      );
      const pairedClientPairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookie,
        },
      });

      assert.equal(revokeResponse.status, 200);
      assert.equal(pairedClientPairingResponse.status, 401);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("checks activity and the reviewed agent on a Fleet server without a desktop", () =>
    Effect.gen(function* () {
      const provider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-04-11T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
          canUpdate: true,
          canInstall: false,
          installCommand: null,
          updateCommand: "update",
          message: null,
          checkedAt: null,
        },
      } as const;
      let terminals = 0;
      let installs = 0;
      yield* buildAppUnderTest({
        layers: {
          terminalManager: { restartBlockerCount: Effect.sync(() => terminals) },
          providerRegistry: { getProviders: Effect.succeed([provider]) },
          acpRegistryAgents: {
            updateProvider: (input) =>
              Effect.sync(() => {
                assert.deepEqual(input, {
                  provider: provider.driver,
                  instanceId: provider.instanceId,
                });
                installs++;
                return {
                  providers: [
                    {
                      ...provider,
                      version: "1.1.0",
                      updateState: {
                        status: "succeeded" as const,
                        startedAt: null,
                        finishedAt: null,
                        message: null,
                        output: null,
                      },
                    },
                  ],
                };
              }),
          },
        },
      });
      const environmentId = testEnvironmentDescriptor.environmentId;
      const url = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(url, (client) =>
          Effect.gen(function* () {
            const call = client[WS_METHODS.serverFleetUpdate];
            const status = yield* call({ environmentId, command: { action: "inspect" } });
            assert.isNull(status?.desktop);
            assert.deepEqual(status?.blockers, []);
            const reviewId = status!.reviewId!;
            const command = {
              action: "agent",
              provider: provider.driver,
              instanceId: provider.instanceId,
              currentVersion: "1.0.0",
              version: "1.1.0",
            } as const;
            yield* Effect.flip(call({ environmentId, command }));
            yield* Effect.flip(call({ environmentId, reviewId: "different", command }));
            yield* Effect.flip(
              call({ environmentId, reviewId, command: { ...command, version: "1.2.0" } }),
            );
            terminals = 1;
            assert.include(yield* Effect.flip(call({ environmentId, reviewId, command })), {
              refused: true,
            });
            assert.equal(installs, 0);
            terminals = 0;
            const completed = yield* call({ environmentId, reviewId, command });
            assert.equal(completed?.agentVersion, "1.1.0");
            assert.equal(installs, 1);
          }),
        ),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "rechecks Fleet update access, offer and terminal activity before stopping a desktop",
    () =>
      Effect.gen(function* () {
        let terminals = 0;
        let working = false;
        const { actions, state, config } = yield* serveFleetDesktop;
        yield* buildAppUnderTest({
          config: { host: "0.0.0.0", ...config },
          layers: {
            terminalManager: { restartBlockerCount: Effect.sync(() => terminals) },
            providerService: {
              listSessions: () =>
                Effect.sync(() =>
                  working
                    ? [
                        {
                          provider: ProviderDriverKind.make("codex"),
                          status: "running" as const,
                          runtimeMode: "full-access" as const,
                          threadId: ThreadId.make("active-thread"),
                          createdAt: "2026-01-01T00:00:00.000Z",
                          updatedAt: "2026-01-01T00:00:00.000Z",
                        },
                      ]
                    : [],
                ),
            },
          },
        });
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const deviceCookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const clients = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: ownerCookie },
        });
        const rows = (yield* clients.json) as Array<{ current: boolean; sessionId: string }>;
        const sessionId = AuthSessionId.make(rows.find((row) => !row.current)!.sessionId);
        const url = yield* getWsServerUrl("/ws", { authenticated: false });
        const environmentId = testEnvironmentDescriptor.environmentId;
        const command = {
          action: "restart",
          offerId: "offer",
          version: "2",
          requestId: "install",
        } as const;
        yield* Effect.scoped(
          withWsRpcClient(appendSessionCookieToWsUrl(url, ownerCookie), (owner) =>
            withWsRpcClient(appendSessionCookieToWsUrl(url, deviceCookie), (device) =>
              Effect.gen(function* () {
                const call = device[WS_METHODS.serverFleetUpdate];
                const allow = (allowed: boolean) =>
                  owner[WS_METHODS.serverFleetUpdate]({
                    environmentId,
                    command: { action: "access", sessionId, allowed },
                  });
                assert.equal(
                  (yield* call({ environmentId, command: { action: "status" } }))?.allowed,
                  false,
                );
                yield* Effect.flip(call({ environmentId, command }));
                yield* Effect.flip(
                  call({ environmentId, command: { action: "access", sessionId, allowed: true } }),
                );
                const inspection = yield* call({ environmentId, command: { action: "inspect" } });
                assert.isFalse(inspection?.allowed);
                const reviewId = inspection!.reviewId!;
                assert.isString(reviewId);
                const download = { action: "download", offerId: "offer", version: "2" } as const;
                yield* Effect.flip(call({ environmentId, reviewId, command: download }));
                const schedule = {
                  action: "schedule",
                  hours: 1,
                  target: { kind: "app", offerId: "offer", version: "2", currentVersion: "1" },
                } as const;
                yield* Effect.flip(call({ environmentId, command: schedule }));
                yield* allow(true);
                const scheduled = yield* call({ environmentId, command: schedule });
                assert.equal(scheduled?.idleUpdate?.phase, "waiting");
                const id = scheduled!.idleUpdate!.requestId;
                const ownerCall = owner[WS_METHODS.serverFleetUpdate];
                yield* Effect.flip(ownerCall({ environmentId, command: schedule }));
                yield* Effect.flip(call({ environmentId, command: download, reviewId }));
                yield* Effect.flip(
                  call({ environmentId, command: { action: "cancelIdle", requestId: "old" } }),
                );
                const canceled = yield* ownerCall({
                  environmentId,
                  command: { action: "cancelIdle", requestId: id },
                });
                assert.isUndefined(canceled?.idleUpdate);
                yield* call({ environmentId, command: schedule });
                yield* allow(false);
                yield* allow(true);
                const read = () => call({ environmentId, command: { action: "status" } });
                assert.equal((yield* read())?.idleUpdate?.phase, "revoked");
                yield* Effect.flip(
                  owner[WS_METHODS.serverFleetUpdate]({
                    environmentId,
                    reviewId,
                    command: download,
                  }),
                );
                terminals = 1;
                const busy = yield* call({
                  environmentId,
                  reviewId,
                  command: { action: "inspect" },
                });
                assert.include(busy!.blockers.join(" "), "terminal");
                assert.include(
                  yield* Effect.flip(call({ environmentId, reviewId, command: download })),
                  { refused: true },
                );
                assert.isFalse(actions.includes("download"));
                terminals = 0;
                yield* call({ environmentId, reviewId, command: download });
                assert.equal(actions.filter((action) => action === "download").length, 1);
                state.stage = "downloaded";
                assert.deepEqual(
                  (yield* call({ environmentId, command: { action: "status" } }))?.blockers,
                  [],
                );
                yield* Effect.flip(call({ environmentId: EnvironmentId.make("other"), command }));
                yield* Effect.flip(
                  call({ environmentId, command: { ...command, offerId: "obsolete" } }),
                );
                terminals = 1;
                assert.include(
                  (yield* Effect.flip(call({ environmentId, command }))).message,
                  "terminal",
                );
                terminals = 0;
                state.unavailable = true;
                const agentsOnly = yield* call({
                  environmentId,
                  reviewId,
                  command: { action: "inspect" },
                });
                assert.isNull(agentsOnly?.desktop);
                assert.equal(agentsOnly?.reviewId, reviewId);
                assert.deepEqual(agentsOnly?.blockers, []);
                const down = yield* owner[WS_METHODS.serverFleetUpdate]({
                  environmentId,
                  command: { action: "status" },
                });
                assert.isNull(down?.desktop);
                assert.deepEqual(down?.grants, [sessionId]);
                assert.deepEqual((yield* allow(false))?.grants, []);
                state.unavailable = false;
                yield* Effect.flip(call({ environmentId, command }));
                assert.isFalse(actions.includes("restart"));
                yield* allow(true);
                yield* Effect.flip(call({ environmentId, command }));
                yield* Effect.flip(call({ environmentId, command }));
                assert.equal(actions.filter((action) => action === "restart").length, 1);
                const result = yield* call({ environmentId, command: { action: "status" } });
                assert.isNull(result?.lastRestart);

                // Let the host keep working after the scheduling socket has gone.
                const advance = (ticks: number) =>
                  Effect.gen(function* () {
                    for (let i = 0; i < ticks; i++) {
                      yield* TestClock.adjust("10 seconds");
                      // The desktop stub answers over real loopback HTTP.
                      yield* Effect.sleep("15 millis").pipe(TestClock.withLive);
                    }
                  });
                state.stage = "available";
                yield* call({ environmentId, command: schedule });
                state.release = "3";
                yield* advance(2);
                assert.equal((yield* read())?.idleUpdate?.phase, "changed");
                state.release = "2";
                terminals = 1;
                yield* Effect.scoped(
                  withWsRpcClient(appendSessionCookieToWsUrl(url, deviceCookie), (phone) =>
                    phone[WS_METHODS.serverFleetUpdate]({ environmentId, command: schedule }),
                  ),
                );
                actions.length = 0;
                yield* advance(5);
                assert.include((yield* read())?.idleUpdate?.waitingFor ?? "", "terminal");
                assert.isFalse(actions.includes("download"));
                terminals = 0;
                state.unavailable = true;
                yield* advance(1);
                state.unavailable = false;
                assert.equal((yield* read())?.idleUpdate?.phase, "waiting");
                state.deferCheck = "download";
                for (let i = 0; i < 14 && !actions.includes("download"); i++) yield* advance(1);
                assert.equal(actions.filter((action) => action === "download").length, 1);
                state.stage = "downloaded";
                terminals = 1;
                yield* advance(5);
                const staged = yield* read();
                assert.equal(staged?.idleUpdate?.phase, "waiting");
                assert.include(staged?.idleUpdate?.waitingFor ?? "", "terminal");
                assert.isFalse(actions.includes("restart"));
                terminals = 0;
                state.deferCheck = "restart";
                yield* advance(12);
                assert.equal(actions.filter((action) => action === "restart").length, 1);
                assert.equal((yield* read())?.idleUpdate?.phase, "failed");

                // "Restart when agents finish" waits for the agent, not for a terminal.
                terminals = 1;
                working = true;
                yield* call({ environmentId, command: { ...schedule, stopTerminals: true } });
                yield* advance(5);
                const waiting = (yield* read())?.idleUpdate;
                assert.include(waiting?.waitingFor ?? "", "active thread");
                assert.isTrue(waiting?.stopTerminals);
                assert.equal(actions.filter((action) => action === "restart").length, 1);
                working = false;
                yield* advance(5);
                assert.equal(actions.filter((action) => action === "restart").length, 2);
              }),
            ),
          ),
        );
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "covers force restarts under Allow app updates while enforcing hard blockers and continueAfterRestart checks",
    () =>
      Effect.gen(function* () {
        let terminals = 0;
        let continueAfterRestart = true;
        let updating = false;
        let installs = 0;
        const { actions, state, config } = yield* serveFleetDesktop;
        const provider = {
          driver: ProviderDriverKind.make("codex"),
          instanceId: ProviderInstanceId.make("codex"),
          enabled: true,
          installed: true,
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          version: "1.0.0",
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [],
          skills: [],
          slashCommands: [],
          versionAdvisory: {
            status: "behind_latest" as const,
            currentVersion: "1.0.0",
            latestVersion: "1.1.0",
            checkedAt: "2026-01-01T00:00:00.000Z",
            message: null,
            canUpdate: true,
            updateCommand: "npm i -g @openai/codex@latest",
            canInstall: false,
            installCommand: null,
          },
        } as const;
        const currentProviders = () =>
          updating
            ? [
                {
                  ...provider,
                  updateState: {
                    status: "running" as const,
                    startedAt: null,
                    finishedAt: null,
                    message: null,
                    output: null,
                  },
                },
              ]
            : [provider];
        yield* buildAppUnderTest({
          config: { host: "0.0.0.0", ...config },
          layers: {
            terminalManager: { restartBlockerCount: Effect.sync(() => terminals) },
            providerRegistry: { getProviders: Effect.sync(currentProviders) },
            providerService: {
              listSessions: () =>
                Effect.succeed([
                  {
                    provider: ProviderDriverKind.make("codex"),
                    status: "running" as const,
                    runtimeMode: "full-access" as const,
                    threadId: ThreadId.make("active-thread"),
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                ]),
            },
            acpRegistryAgents: {
              updateProvider: () => {
                installs += 1;
                return Effect.succeed({
                  providers: [
                    {
                      ...provider,
                      version: "1.1.0",
                      updateState: {
                        status: "succeeded" as const,
                        startedAt: null,
                        finishedAt: null,
                        message: null,
                        output: null,
                      },
                    },
                  ],
                });
              },
            },
            serverSettings: {
              readStored: Effect.sync(() => ({
                ...DEFAULT_SERVER_SETTINGS,
                continueAfterRestart,
              })),
            },
          },
        });
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const deviceCookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const clients = yield* HttpClient.get("/api/auth/clients", {
          headers: { cookie: ownerCookie },
        });
        const rows = (yield* clients.json) as Array<{ current: boolean; sessionId: string }>;
        const sessionId = AuthSessionId.make(rows.find((row) => !row.current)!.sessionId);
        const url = yield* getWsServerUrl("/ws", { authenticated: false });
        const environmentId = testEnvironmentDescriptor.environmentId;
        yield* Effect.scoped(
          withWsRpcClient(appendSessionCookieToWsUrl(url, ownerCookie), (owner) =>
            withWsRpcClient(appendSessionCookieToWsUrl(url, deviceCookie), (device) =>
              Effect.gen(function* () {
                const call = device[WS_METHODS.serverFleetUpdate];
                const ownerCall = owner[WS_METHODS.serverFleetUpdate];
                state.stage = "downloaded";
                const ungranted = yield* call({ environmentId, command: { action: "status" } });
                assert.isFalse(ungranted?.allowed);
                assert.isFalse(ungranted?.forceAllowed);

                // Paired device without app update permission is refused even with force: true.
                const noPerm = yield* Effect.flip(
                  call({
                    environmentId,
                    force: true,
                    command: { action: "restart", offerId: "offer", version: "2", requestId: "r1" },
                  }),
                );
                assert.include(noPerm, { refused: true });
                assert.include(noPerm.message, "permission to update");
                assert.equal(actions.filter((a) => a === "restart").length, 0);

                // Granting Allow app updates immediately covers force restarts too.
                const granted = yield* ownerCall({
                  environmentId,
                  command: { action: "access", sessionId, allowed: true },
                });
                assert.deepEqual(granted?.grants, [sessionId]);
                assert.deepEqual(granted?.forceGrants, [sessionId]);

                const status = yield* call({ environmentId, command: { action: "status" } });
                assert.isTrue(status?.allowed);
                assert.isTrue(status?.forceAllowed);
                assert.include(status?.blockers.join(" ") ?? "", "active thread");
                assert.deepEqual(status?.hardBlockers, []);
                assert.isTrue(status?.continueAfterRestart);

                // Non-forced restart is still blocked by the active thread.
                const blocked = yield* Effect.flip(
                  call({
                    environmentId,
                    command: { action: "restart", offerId: "offer", version: "2", requestId: "r2" },
                  }),
                );
                assert.include(blocked, { refused: true });
                assert.include(blocked.message, "active thread");
                assert.equal(actions.filter((a) => a === "restart").length, 0);

                // Turning off continueAfterRestart refuses expectContinueAfterRestart: true.
                continueAfterRestart = false;
                const staleSetting = yield* Effect.flip(
                  call({
                    environmentId,
                    force: true,
                    expectContinueAfterRestart: true,
                    command: { action: "restart", offerId: "offer", version: "2", requestId: "r3" },
                  }),
                );
                assert.include(staleSetting, { refused: true });
                assert.include(staleSetting.message, "Continue after a restart");
                assert.equal(actions.filter((a) => a === "restart").length, 0);

                // Hard blocker (an agent update) still refuses force: true.
                updating = true;
                const hardBlocked = yield* Effect.flip(
                  call({
                    environmentId,
                    force: true,
                    command: { action: "restart", offerId: "offer", version: "2", requestId: "r4" },
                  }),
                );
                assert.include(hardBlocked, { refused: true });
                assert.include(hardBlocked.message, "an agent update");
                assert.equal(actions.filter((a) => a === "restart").length, 0);
                updating = false;

                // Forced restart with matching settings reaches desktop bridge over active thread + busy terminal.
                continueAfterRestart = true;
                terminals = 1;
                yield* Effect.flip(
                  call({
                    environmentId,
                    force: true,
                    expectContinueAfterRestart: true,
                    command: { action: "restart", offerId: "offer", version: "2", requestId: "r5" },
                  }),
                );
                assert.equal(actions.filter((a) => a === "restart").length, 1);

                // Forced batch download + agent update proceed over active thread + busy terminal.
                state.stage = "available";
                const inspected = yield* call({ environmentId, command: { action: "inspect" } });
                assert.isTrue(inspected?.forceAllowed);
                assert.deepEqual(inspected?.hardBlockers, []);
                const reviewId = inspected!.reviewId!;
                const dlRefused = yield* Effect.flip(
                  call({
                    environmentId,
                    reviewId,
                    command: { action: "download", offerId: "offer", version: "2" },
                  }),
                );
                assert.include(dlRefused, { refused: true });
                yield* call({
                  environmentId,
                  reviewId,
                  force: true,
                  command: { action: "download", offerId: "offer", version: "2" },
                });
                assert.equal(actions.filter((a) => a === "download").length, 1);
                const updated = yield* call({
                  environmentId,
                  reviewId,
                  force: true,
                  command: {
                    action: "agent",
                    provider: provider.driver,
                    instanceId: provider.instanceId,
                    currentVersion: "1.0.0",
                    version: "1.1.0",
                  },
                });
                assert.equal(updated?.agentVersion, "1.1.0");
                assert.equal(installs, 1);

                // Revoking app updates clears force permission too.
                yield* ownerCall({
                  environmentId,
                  command: { action: "access", sessionId, allowed: false },
                });
                const revoked = yield* ownerCall({
                  environmentId,
                  command: { action: "status" },
                });
                assert.deepEqual(revoked?.grants, []);
                assert.deepEqual(revoked?.forceGrants, []);
              }),
            ),
          ),
        );
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("keeps device access management owner-only over the websocket", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
        layers: {
          relayHost: {
            createInvite: Effect.succeed({
              inviteId: RelayInviteId.make("invite-1"),
              hostId: RelayHostId.make("host-1"),
              relayOrigin: "https://relay.example.com",
              code: "482913",
              inviteSecret: "invite-secret",
              hostPublicKey: "host-public-key",
              expiresAt: "2026-10-03T00:10:00.000Z",
            }),
          },
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: ownerCookie },
      });
      const pairingBody = (yield* pairingResponse.json) as { readonly credential: string };
      const deviceCookie = yield* getAuthenticatedSessionCookieHeader(pairingBody.credential);
      const deviceWsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        deviceCookie,
      );

      const deviceResults = yield* Effect.scoped(
        withWsRpcClient(deviceWsUrl, (client) =>
          Effect.all({
            createInvite: Effect.exit(client[WS_METHODS.relayCreateInvite]({})),
            // Streams pairing-link secrets; a joined device must not see them.
            authAccess: Effect.exit(Stream.runHead(client[WS_METHODS.subscribeAuthAccess]({}))),
            // Who may use this computer from outside is the owner's call too.
            outsideAgents: Effect.exit(
              Stream.runHead(client[WS_METHODS.outsideAgentsSubscribe]({})),
            ),
            outsideAgentsDenyAll: Effect.exit(client[WS_METHODS.outsideAgentsDenyAll]({})),
            // Where the owner works with other agents is not a guest's business.
            recentAgentFolders: Effect.exit(client[WS_METHODS.serverListRecentAgentFolders]({})),
          }),
        ),
      );
      const assertOwnerRequired = (exit: Exit.Exit<unknown, unknown>) => {
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          assert.include(String(Cause.squash(exit.cause)), "owner");
        }
      };
      assertOwnerRequired(deviceResults.createInvite);
      assertOwnerRequired(deviceResults.authAccess);
      assertOwnerRequired(deviceResults.outsideAgents);
      assertOwnerRequired(deviceResults.outsideAgentsDenyAll);
      assertOwnerRequired(deviceResults.recentAgentFolders);

      const ownerInvite = yield* Effect.scoped(
        withWsRpcClient(yield* getWsServerUrl("/ws"), (client) =>
          client[WS_METHODS.relayCreateInvite]({}),
        ),
      );
      assert.equal(ownerInvite.code, "482913");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves the theme library to every paired device, phones included", () =>
    Effect.gen(function* () {
      const entry = {
        entryId: "entry-1",
        name: "Aurora",
        hash: "a".repeat(64),
        revision: 1,
        revisedBy: "env-test",
        deleted: false,
        createdAt: "2026-11-05T10:00:00.000Z",
        updatedAt: "2026-11-05T10:00:00.000Z",
        base: "dark",
        background: "#0a1029",
        foreground: "#e7ecff",
        accent: "#2fd6b0",
        backdropMode: null,
        thumbnail: null,
      } as const;
      yield* buildAppUnderTest({
        config: { host: "0.0.0.0" },
        layers: {
          themeLibrary: {
            changes: Stream.make({ entries: [entry] }),
            rename: (input) => Effect.succeed({ ...entry, name: input.name, revision: 2 }),
          },
        },
      });
      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: ownerCookie },
      });
      const pairingBody = (yield* pairingResponse.json) as { readonly credential: string };
      const deviceCookie = yield* getAuthenticatedSessionCookieHeader(pairingBody.credential);
      const deviceWsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        deviceCookie,
      );

      const { snapshot, renamed } = yield* Effect.scoped(
        withWsRpcClient(deviceWsUrl, (client) =>
          Effect.all({
            snapshot: Stream.runHead(client[WS_METHODS.themesSubscribe]({})),
            renamed: client[WS_METHODS.themesRename]({ entryId: "entry-1", name: "Borealis" }),
          }),
        ),
      );
      assert.deepEqual(Option.getOrUndefined(snapshot)?.entries, [entry]);
      assert.equal(renamed.name, "Borealis");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("sends each PR once over the list stream and includes all rows on a cache hit", () =>
    Effect.gen(function* () {
      const row = {
        provider: "github",
        projectId: defaultProjectId,
        projectTitle: "Example",
        repository: "octocat/example",
        number: 1,
        title: "Update docs",
        url: "https://github.com/octocat/example/pull/1",
        author: null,
        headBranch: "docs",
        baseBranch: "main",
        state: "open",
        isDraft: false,
        additions: 1,
        deletions: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        viewerIsAuthor: true,
        viewerReviewRequested: false,
        labels: [],
        origin: "workspace",
      } as const;
      const authored = {
        ...row,
        origin: "authored" as const,
        repository: "octocat/other",
        url: "https://github.com/octocat/other/pull/1",
      };
      const result = { viewer: "ada", entries: [row, authored], errors: [] };
      const received = yield* Deferred.make<void>();
      let cached = false;
      yield* buildAppUnderTest({
        layers: {
          pullRequests: {
            list: (_, publish) =>
              Effect.gen(function* () {
                if (!cached) {
                  publish?.({ kind: "project", index: 0, viewer: result.viewer, entries: [row] });
                  yield* Deferred.await(received);
                  cached = true;
                }
                return result;
              }),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const read = Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.pullRequestsStreamList]({ state: "open" }).pipe(
            Stream.tap((event) =>
              event.kind === "project" ? Deferred.succeed(received, undefined) : Effect.void,
            ),
            Stream.runCollect,
          ),
        ),
      );
      assert.deepEqual(yield* read, [
        { kind: "project", index: 0, viewer: "ada", entries: [row] },
        { kind: "complete", result: { ...result, entries: [authored] } },
      ]);
      assert.deepEqual(yield* read, [{ kind: "complete", result }]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("closes the live websocket of a revoked paired client session", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
        // The default lifecycle mock completes immediately, which would make the
        // subscription below end for reasons unrelated to revocation.
        layers: {
          serverLifecycleEvents: {
            stream: Stream.never,
          },
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const pairingBody = (yield* pairingResponse.json) as {
        readonly credential: string;
      };
      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(
        pairingBody.credential,
      );
      const pairedWsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        pairedSessionCookie,
      );

      const { exitBeforeRevoke, exitAfterRevoke } = yield* Effect.scoped(
        withWsRpcClient(pairedWsUrl, (client) =>
          Effect.gen(function* () {
            // One request first so the socket is actually open and registered as
            // connected before the owner revokes it.
            yield* client[WS_METHODS.serverGetConfig]({});
            // The lifecycle stream never completes on its own, so it only ends
            // here because the server dropped this session's socket.
            const lifecycle = yield* Effect.forkChild(
              Stream.runDrain(client[WS_METHODS.subscribeServerLifecycle]({})),
            );
            const clientsResponse = yield* HttpClient.get("/api/auth/clients", {
              headers: {
                cookie: ownerCookie,
              },
            });
            const clients = (yield* clientsResponse.json) as ReadonlyArray<{
              readonly sessionId: string;
              readonly current: boolean;
              readonly connected: boolean;
            }>;
            const pairedClient = clients.find((entry) => !entry.current);
            assert.isDefined(pairedClient);
            assert.isTrue(pairedClient?.connected);

            yield* wallClockSleep(500);
            const beforeRevoke = lifecycle.pollUnsafe();

            yield* HttpClient.post("/api/auth/clients/revoke", {
              headers: {
                cookie: ownerCookie,
                "content-type": "application/json",
              },
              body: HttpBody.text(
                JSON.stringify({ sessionId: pairedClient?.sessionId }),
                "application/json",
              ),
            });

            return {
              exitBeforeRevoke: beforeRevoke,
              exitAfterRevoke: yield* Effect.raceFirst(
                Fiber.await(lifecycle).pipe(Effect.as(true)),
                wallClockSleep(10_000).pipe(Effect.as(false)),
              ),
            };
          }),
        ),
      );

      assert.isUndefined(exitBeforeRevoke, "the paired session stream ended before it was revoked");
      assertTrue(exitAfterRevoke, "revoked session websocket stayed open");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("lets agents read chats only from an app they can't use, never a browser tab", () =>
    Effect.gen(function* () {
      const answers: Array<ReadonlyArray<string>> = [];
      let settings = DEFAULT_SERVER_SETTINGS;
      yield* buildAppUnderTest({
        layers: {
          chatReadGate: {
            respond: ({ allowedIds }) => Effect.sync(() => void answers.push(allowedIds)),
          },
          serverSettings: {
            updateSettingsWith: (makePatch) =>
              makePatch(settings).pipe(
                Effect.map((patch) => {
                  settings = { ...settings, ...patch } as typeof settings;
                  return settings;
                }),
              ),
          },
        },
      });
      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: ownerCookie },
      });
      const { credential } = (yield* pairing.json) as { credential: string };
      const tab = yield* bootstrapBrowserSession(credential, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
        },
      });
      const url = yield* getWsServerUrl("/ws", { authenticated: false });
      const threadId = ThreadId.make("chat-private");
      const request = { requestId: ChatReadRequestId.make("request-1"), seenIds: [threadId] };
      yield* Effect.scoped(
        withWsRpcClient(appendSessionCookieToWsUrl(url, ownerCookie), (window) =>
          withWsRpcClient(
            appendSessionCookieToWsUrl(url, tab.cookie?.split(";")[0] ?? ""),
            (browser) =>
              Effect.gen(function* () {
                const respond = CHAT_READS_WS_METHODS.respond;
                const refused = yield* Effect.flip(
                  browser[respond]({ ...request, allowedIds: [threadId] }),
                );
                assert.equal(refused.message, ALLOW_FROM_ANOTHER_APP);
                assert.deepEqual(answers, []);
                yield* browser[respond]({ ...request, allowedIds: [] });
                yield* window[respond]({ ...request, allowedIds: [threadId] });
                assert.deepEqual(answers, [[], [threadId]]);

                const allow = { patch: { agentChatReading: "allowed" as const } };
                const update = WS_METHODS.serverUpdateSettings;
                const kept = yield* Effect.flip(browser[update](allow));
                assert.include(kept.message, ALLOW_FROM_ANOTHER_APP);
                assert.equal(settings.agentChatReading, "ask");
                yield* window[update](allow);
                assert.equal(settings.agentChatReading, "allowed");
                yield* browser[update]({ patch: { agentChatReading: "off" } });
                assert.equal(settings.agentChatReading, "off");
              }),
          ),
        ),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("keeps the desktop bootstrap credential available after browser sign-in", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const browserSession = yield* bootstrapBrowserSession();
      const bearerSession = yield* bootstrapBearerSession();

      assert.equal(browserSession.response.status, 200);
      assert.equal(bearerSession.response.status, 200);
      assert.equal(bearerSession.body.sessionMethod, "bearer-session-token");
      assert.equal(typeof bearerSession.body.sessionToken, "string");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "does not accept session tokens via query parameters on authenticated HTTP routes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const projectDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "threadlines-router-project-favicon-query-token-",
        });

        yield* buildAppUnderTest();

        const { cookie } = yield* bootstrapBrowserSession();
        assert.isDefined(cookie);
        const sessionToken = extractSessionTokenFromSetCookie(cookie ?? "");

        const response = yield* HttpClient.get(
          `/api/project-favicon?cwd=${encodeURIComponent(projectDir)}&token=${encodeURIComponent(sessionToken)}`,
        );

        assert.equal(response.status, 401);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("records setup telemetry from the owner socket", () =>
    Effect.gen(function* () {
      const events: unknown[] = [];
      yield* buildAppUnderTest({
        layers: {
          analytics: {
            record: (name, properties) =>
              Effect.sync(() => {
                events.push({ name, properties });
              }),
            flush: Effect.void,
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverRecordSetupEvent]({
            kind: "finished",
            isFirstRun: true,
            destination: "general_chat",
            connectSkipped: true,
          }),
        ),
      );
      assert.deepEqual(events, [
        {
          name: "setup.finished",
          properties: { isFirstRun: true, destination: "general_chat", connectSkipped: true },
        },
      ]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("accepts websocket rpc handshake with a bootstrapped browser session cookie", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const { response: bootstrapResponse, cookie } = yield* bootstrapBrowserSession();

      assert.equal(bootstrapResponse.status, 200);
      assert.isDefined(cookie);

      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie?.split(";")[0] ?? "",
      );
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
      );

      assert.equal(response.environment.environmentId, testEnvironmentDescriptor.environmentId);
      assert.equal(response.auth.policy, "desktop-managed-local");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "rejects websocket rpc handshake when a session token is only provided via query string",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const { cookie } = yield* bootstrapBrowserSession();
        assert.isDefined(cookie);
        const sessionToken = extractSessionTokenFromSetCookie(cookie ?? "");
        const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?token=${encodeURIComponent(sessionToken)}`;

        const error = yield* Effect.flip(
          Effect.scoped(withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({}))),
        );

        assert.equal(error._tag, "RpcClientError");
        assertInclude(String(error), "SocketOpenError");
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "accepts websocket rpc handshake with a dedicated websocket token in the query string",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const bearerToken = yield* getAuthenticatedBearerSessionToken();
        const wsTokenUrl = yield* getHttpServerUrl("/api/auth/ws-token");
        const wsTokenResponse = yield* Effect.promise(() =>
          fetch(wsTokenUrl, {
            method: "POST",
            headers: {
              authorization: `Bearer ${bearerToken}`,
            },
          }),
        );
        const wsTokenBody = (yield* Effect.promise(() => wsTokenResponse.json())) as {
          readonly token: string;
        };
        const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?wsToken=${encodeURIComponent(wsTokenBody.token)}`;

        const response = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
        );

        assert.equal(response.environment.environmentId, testEnvironmentDescriptor.environmentId);
        assert.equal(response.auth.policy, "desktop-managed-local");
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves attachment files from state dir", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-11111111-1111-4111-8111-111111111111";

      const config = yield* buildAppUnderTest();
      const attachmentPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${attachmentId}.bin`,
      });
      assert.isNotNull(attachmentPath, "Attachment path should be resolvable");

      yield* fileSystem.makeDirectory(path.dirname(attachmentPath), { recursive: true });
      yield* fileSystem.writeFileString(attachmentPath, "attachment-ok");

      const response = yield* HttpClient.get(`/attachments/${attachmentId}`, {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      assert.equal(response.status, 200);
      assert.equal(yield* response.text, "attachment-ok");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves an attached page only as a download, and pictures sandboxed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const attachmentId = "thread-22222222-2222-4222-8222-222222222222";

      const config = yield* buildAppUnderTest();
      const attachmentPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${attachmentId}.html`,
      });
      assert.isNotNull(attachmentPath, "Attachment path should be resolvable");

      yield* fileSystem.makeDirectory(path.dirname(attachmentPath), { recursive: true });
      yield* fileSystem.writeFileString(attachmentPath, "<script>alert(1)</script>");

      const response = yield* HttpClient.get(`/attachments/${attachmentId}`, {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers["content-type"], "application/octet-stream");
      assert.equal(response.headers["content-disposition"], "attachment");
      assert.equal(yield* response.text, "<script>alert(1)</script>");

      // A picture shows as itself, but sandboxed: an SVG's scripts can't run.
      const svgId = "thread-33333333-3333-4333-8333-333333333333";
      const svgPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: `${svgId}.svg`,
      });
      assert.isNotNull(svgPath, "Attachment path should be resolvable");
      yield* fileSystem.writeFileString(svgPath, "<svg xmlns='http://www.w3.org/2000/svg'/>");
      const svgResponse = yield* HttpClient.get(`/attachments/${svgId}`, {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
      });
      assert.equal(svgResponse.status, 200);
      assert.equal(svgResponse.headers["content-type"], "image/svg+xml");
      assert.equal(svgResponse.headers["content-security-policy"], "sandbox");
      assert.isUndefined(svgResponse.headers["content-disposition"]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("serves attachment files for URL-encoded paths", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const config = yield* buildAppUnderTest();
      const attachmentPath = resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: "thread%20folder/message%20folder/file%20name.png",
      });
      assert.isNotNull(attachmentPath, "Attachment path should be resolvable");

      yield* fileSystem.makeDirectory(path.dirname(attachmentPath), { recursive: true });
      yield* fileSystem.writeFileString(attachmentPath, "attachment-encoded-ok");

      const response = yield* HttpClient.get(
        "/attachments/thread%20folder/message%20folder/file%20name.png",
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
          },
        },
      );
      assert.equal(response.status, 200);
      assert.equal(yield* response.text, "attachment-encoded-ok");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("proxies browser OTLP trace exports through the server", () =>
    Effect.gen(function* () {
      const upstreamRequests: Array<{
        readonly body: string;
        readonly contentType: string | null;
      }> = [];
      const localTraceRecords: Array<unknown> = [];
      const payload = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                {
                  key: "service.name",
                  value: { stringValue: "threadlines-web" },
                },
              ],
            },
            scopeSpans: [
              {
                scope: {
                  name: "effect",
                  version: "4.0.0-beta.43",
                },
                spans: [
                  {
                    traceId: "11111111111111111111111111111111",
                    spanId: "2222222222222222",
                    parentSpanId: "3333333333333333",
                    name: "RpcClient.server.getSettings",
                    kind: 3,
                    startTimeUnixNano: "1000000",
                    endTimeUnixNano: "2000000",
                    attributes: [
                      {
                        key: "rpc.method",
                        value: { stringValue: "server.getSettings" },
                      },
                    ],
                    events: [
                      {
                        name: "http.request",
                        timeUnixNano: "1500000",
                        attributes: [
                          {
                            key: "http.status_code",
                            value: { intValue: "200" },
                          },
                        ],
                      },
                    ],
                    links: [],
                    status: {
                      code: "STATUS_CODE_OK",
                    },
                    flags: 1,
                  },
                ],
              },
            ],
          },
        ],
      };

      const collector = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const NodeHttp = await import("node:http");

          return await new Promise<{
            readonly close: () => Promise<void>;
            readonly url: string;
          }>((resolve, reject) => {
            const server = NodeHttp.createServer((request, response) => {
              const chunks: Buffer[] = [];
              request.on("data", (chunk) => {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              });
              request.on("end", () => {
                upstreamRequests.push({
                  body: Buffer.concat(chunks).toString("utf8"),
                  contentType: request.headers["content-type"] ?? null,
                });
                response.statusCode = 204;
                response.end();
              });
            });

            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string") {
                reject(new Error("Expected TCP collector address"));
                return;
              }

              resolve({
                url: `http://127.0.0.1:${address.port}/v1/traces`,
                close: () =>
                  new Promise<void>((resolveClose, rejectClose) => {
                    server.close((error) => {
                      if (error) {
                        rejectClose(error);
                        return;
                      }
                      resolveClose();
                    });
                  }),
              });
            });
          });
        }),
        ({ close }) => Effect.promise(close),
      );

      yield* buildAppUnderTest({
        config: {
          otlpTracesUrl: collector.url,
        },
        layers: {
          browserTraceCollector: {
            record: (records) =>
              Effect.sync(() => {
                localTraceRecords.push(...records);
              }),
          },
        },
      });

      const response = yield* HttpClient.post("/api/observability/v1/traces", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
          "content-type": "application/json",
          origin: "http://localhost:5733",
        },
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        body: HttpBody.text(JSON.stringify(payload), "application/json"),
      });

      assert.equal(response.status, 204);
      assert.equal(response.headers["access-control-allow-origin"], "*");
      assert.deepEqual(localTraceRecords, [
        {
          type: "otlp-span",
          name: "RpcClient.server.getSettings",
          traceId: "11111111111111111111111111111111",
          spanId: "2222222222222222",
          parentSpanId: "3333333333333333",
          sampled: true,
          kind: "client",
          startTimeUnixNano: "1000000",
          endTimeUnixNano: "2000000",
          durationMs: 1,
          attributes: {
            "rpc.method": "server.getSettings",
          },
          resourceAttributes: {
            "service.name": "threadlines-web",
          },
          scope: {
            name: "effect",
            version: "4.0.0-beta.43",
            attributes: {},
          },
          events: [
            {
              name: "http.request",
              timeUnixNano: "1500000",
              attributes: {
                "http.status_code": "200",
              },
            },
          ],
          links: [],
          status: {
            code: "STATUS_CODE_OK",
          },
        },
      ]);
      assert.deepEqual(upstreamRequests, [
        {
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          body: JSON.stringify(payload),
          contentType: "application/json",
        },
      ]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("responds to browser OTLP trace preflight requests with CORS headers", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/api/observability/v1/traces");
      const response = yield* Effect.promise(() =>
        fetch(url, {
          method: "OPTIONS",
          headers: {
            origin: "http://localhost:5733",
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type",
          },
        }),
      );

      assert.equal(response.status, 204);
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.deepEqual(splitHeaderTokens(response.headers.get("access-control-allow-methods")), [
        "GET",
        "OPTIONS",
        "POST",
      ]);
      assert.deepEqual(splitHeaderTokens(response.headers.get("access-control-allow-headers")), [
        "authorization",
        "b3",
        "content-type",
        "traceparent",
      ]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "stores browser OTLP trace exports locally when no upstream collector is configured",
    () =>
      Effect.gen(function* () {
        const localTraceRecords: Array<unknown> = [];
        const payload = yield* makeBrowserOtlpPayload("client.test");
        const resourceSpan = payload.resourceSpans[0];
        const scopeSpan = resourceSpan?.scopeSpans[0];
        const span = scopeSpan?.spans[0];

        assert.notEqual(resourceSpan, undefined);
        assert.notEqual(scopeSpan, undefined);
        assert.notEqual(span, undefined);
        if (!resourceSpan || !scopeSpan || !span) {
          return;
        }

        yield* buildAppUnderTest({
          layers: {
            browserTraceCollector: {
              record: (records) =>
                Effect.sync(() => {
                  localTraceRecords.push(...records);
                }),
            },
          },
        });

        const response = yield* HttpClient.post("/api/observability/v1/traces", {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
            "content-type": "application/json",
          },
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          body: HttpBody.text(JSON.stringify(payload), "application/json"),
        });

        assert.equal(response.status, 204);
        assert.equal(localTraceRecords.length, 1);
        const record = localTraceRecords[0] as {
          readonly type: string;
          readonly name: string;
          readonly traceId: string;
          readonly spanId: string;
          readonly kind: string;
          readonly attributes: Readonly<Record<string, unknown>>;
          readonly events: ReadonlyArray<unknown>;
          readonly links: ReadonlyArray<unknown>;
          readonly scope: {
            readonly name?: string;
            readonly attributes: Readonly<Record<string, unknown>>;
          };
          readonly resourceAttributes: Readonly<Record<string, unknown>>;
          readonly status?: {
            readonly code?: string;
          };
        };

        assert.equal(record.type, "otlp-span");
        assert.equal(record.name, span.name);
        assert.equal(record.traceId, span.traceId);
        assert.equal(record.spanId, span.spanId);
        assert.equal(record.kind, "internal");
        assert.deepEqual(record.attributes, {});
        assert.deepEqual(record.events, []);
        assert.deepEqual(record.links, []);
        assert.equal(record.scope.name, scopeSpan.scope.name);
        assert.deepEqual(record.scope.attributes, {});
        assert.equal(record.resourceAttributes["service.name"], "threadlines-web");
        assert.equal(record.status?.code, String(span.status.code));
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("returns 404 for missing attachment id lookups", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.get(
        "/attachments/missing-11111111-1111-4111-8111-111111111111",
        {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
          },
        },
      );
      assert.equal(response.status, 404);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "routes websocket rpc server.upsertKeybinding, apart from rules older apps refuse",
    () =>
      Effect.gen(function* () {
        const rule: KeybindingRule = {
          command: "terminal.toggle",
          key: "ctrl+k",
        };
        const resolved: ResolvedKeybindingRule = {
          command: "terminal.toggle",
          shortcut: {
            key: "k",
            metaKey: false,
            ctrlKey: true,
            shiftKey: false,
            altKey: false,
            modKey: true,
          },
        };
        const newer: ResolvedKeybindingRule = { ...resolved, command: "composer.dictate" };

        yield* buildAppUnderTest({
          layers: {
            keybindings: {
              upsertKeybindingRule: () => Effect.succeed([newer, resolved]),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const response = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverUpsertKeybinding](rule)),
        );

        assert.deepEqual(response.issues, []);
        assert.deepEqual(response.keybindings, [resolved]);
        assert.deepEqual(response.allKeybindings, [newer, resolved]);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc server.removeKeybinding", () =>
    Effect.gen(function* () {
      const rule: KeybindingRule = {
        command: "terminal.toggle",
        key: "ctrl+k",
      };
      const resolved: ResolvedKeybindingRule = {
        command: "terminal.toggle",
        shortcut: {
          key: "j",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      };

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            removeKeybindingRule: () => Effect.succeed([resolved]),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverRemoveKeybinding](rule)),
      );

      assert.deepEqual(response.issues, []);
      assert.deepEqual(response.keybindings, [resolved]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("rejects websocket rpc handshake when session authentication is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-required-" });
      yield* fs.writeFileString(
        path.join(workspaceDir, "needle-file.ts"),
        "export const needle = 1;",
      );

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws", { authenticated: false });
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: workspaceDir,
            query: "needle",
            limit: 10,
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      const failureMessage = String(result.failure);
      assertTrue(
        failureMessage.includes("SocketOpenError") || failureMessage.includes("SocketCloseError"),
      );
      assertTrue(
        failureMessage.includes("Unauthorized") ||
          failureMessage.includes("An error occurred during Open"),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc subscribeServerConfig streams snapshot then update", () =>
    Effect.gen(function* () {
      let providerRefreshCalls = 0;
      const providers = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-04-11T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const;
      const changeEvent = {
        keybindings: [],
        issues: [],
      } as const;

      yield* buildAppUnderTest({
        config: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.succeed(changeEvent),
          },
          providerRegistry: {
            getProviders: Effect.succeed(providers),
            refresh: () =>
              Effect.sync(() => {
                providerRefreshCalls += 1;
                return providers;
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(events);
      assert.equal(first?.type, "snapshot");
      if (first?.type === "snapshot") {
        assert.equal(first.version, 1);
        assert.deepEqual(first.config.keybindings, []);
        assert.deepEqual(first.config.issues, []);
        assert.deepEqual(first.config.providers, providers);
        assert.equal(
          first.config.observability.logsDirectoryPath.replaceAll("\\", "/").endsWith("/logs"),
          true,
        );
        assert.equal(first.config.observability.localTracingEnabled, true);
        assert.equal(first.config.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
        assert.equal(first.config.observability.otlpTracesEnabled, true);
        assert.equal(first.config.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
        assert.equal(first.config.observability.otlpMetricsEnabled, true);
        assert.deepEqual(first.config.settings, DEFAULT_SERVER_SETTINGS);
      }
      assert.deepEqual(second, {
        version: 1,
        type: "keybindingsUpdated",
        payload: { keybindings: [], issues: [] },
      });
      assert.equal(providerRefreshCalls, 0);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc subscribeServerConfig emits provider status updates", () =>
    Effect.gen(function* () {
      const nextProviders = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-04-11T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const;

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
          },
          providerRegistry: {
            getProviders: Effect.succeed([]),
            streamChanges: Stream.succeed(nextProviders),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(events);
      assert.equal(first?.type, "snapshot");
      if (first?.type === "snapshot") {
        assert.deepEqual(first.config.providers, []);
      }
      assert.deepEqual(second, {
        version: 1,
        type: "providerStatuses",
        payload: { providers: nextProviders },
      });
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc subscribeServerConfig sends a rename as a new snapshot", () =>
    Effect.gen(function* () {
      const renamed = { ...DEFAULT_SERVER_SETTINGS, computerName: "Windows PC" };
      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({ keybindings: [], issues: [] }),
            streamChanges: Stream.empty,
          },
          providerRegistry: { getProviders: Effect.succeed([]), streamChanges: Stream.empty },
          serverSettings: {
            subscribeChanges: Effect.succeed(
              Stream.make(renamed, { ...renamed, enableRooms: false }),
            ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(3), Stream.runCollect),
        ),
      );

      const [first, second, third] = Array.from(events);
      assert.equal(
        first?.type === "snapshot" && first.config.environment.label,
        testEnvironmentDescriptor.label,
      );
      // Every client version takes the computer's name from a snapshot.
      assert.equal(second?.type, "snapshot");
      if (second?.type === "snapshot") {
        assert.equal(second.config.environment.label, "Windows PC");
        assert.equal(second.config.settings.computerName, "Windows PC");
      }
      // Other changes stay small.
      assert.equal(third?.type, "settingsUpdated");
      if (third?.type === "settingsUpdated") {
        assert.equal(third.payload.settings.enableRooms, false);
      }
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "routes websocket rpc subscribeServerLifecycle replays snapshot and streams updates",
    () =>
      Effect.gen(function* () {
        const lifecycleEvents = [
          {
            version: 1 as const,
            sequence: 1,
            type: "welcome" as const,
            payload: {
              // Published before a rename.
              environment: { ...testEnvironmentDescriptor, label: "Old name" },
              cwd: "/tmp/project",
              projectName: "project",
            },
          },
        ] as const;
        const liveEvents = Stream.make({
          version: 1 as const,
          sequence: 2,
          type: "ready" as const,
          payload: { at: "2026-01-01T00:00:00.000Z", environment: testEnvironmentDescriptor },
        });

        yield* buildAppUnderTest({
          layers: {
            serverLifecycleEvents: {
              snapshot: Effect.succeed({
                sequence: 1,
                events: lifecycleEvents,
              }),
              stream: liveEvents,
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const events = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.subscribeServerLifecycle]({}).pipe(Stream.take(2), Stream.runCollect),
          ),
        );

        const [first, second] = Array.from(events);
        assert.equal(first?.type, "welcome");
        assert.equal(first?.sequence, 1);
        // Replayed with the computer's name as it is now.
        assert.equal(first?.payload.environment.label, testEnvironmentDescriptor.label);
        assert.equal(second?.type, "ready");
        assert.equal(second?.sequence, 2);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc projects.searchEntries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-search-" });
      yield* fs.writeFileString(
        path.join(workspaceDir, "needle-file.ts"),
        "export const needle = 1;",
      );

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: workspaceDir,
            query: "needle",
            limit: 10,
          }),
        ),
      );

      assert.isAtLeast(response.entries.length, 1);
      assert.isTrue(response.entries.some((entry) => entry.path === "needle-file.ts"));
      assert.equal(response.truncated, false);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc projects.searchEntries excludes gitignored files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-ws-project-search-gitignored-",
      });
      yield* fs.writeFileString(path.join(workspaceDir, ".gitignore"), ".venv/\n");
      yield* fs.makeDirectory(path.join(workspaceDir, ".venv", "lib"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceDir, ".venv", "lib", "ignored-search-target.ts"),
        "export const ignored = true;",
      );
      yield* fs.makeDirectory(path.join(workspaceDir, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceDir, "src", "tracked.ts"),
        "export const ok = 1;",
      );

      yield* buildAppUnderTest({
        layers: {
          vcsDriver: {
            isInsideWorkTree: () => Effect.succeed(true),
            listWorkspaceFiles: () =>
              Effect.succeed({
                paths: ["src/tracked.ts"],
                truncated: false,
                freshness: {
                  source: "live-local",
                  observedAt: TEST_EPOCH,
                  expiresAt: Option.none(),
                },
              }),
            filterIgnoredPaths: (_cwd, relativePaths) =>
              Effect.succeed(
                relativePaths.filter((relativePath) => !relativePath.startsWith(".venv/")),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: workspaceDir,
            query: "ignored-search-target",
            limit: 10,
          }),
        ),
      );

      assert.equal(response.entries.length, 0);
      assert.equal(response.truncated, false);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc projects.searchEntries errors", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-ws-project-search-error-",
      });
      const missingWorkspaceRoot = path.join(parentDir, "definitely", "not-real");

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: missingWorkspaceRoot,
            query: "needle",
            limit: 10,
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      assertTrue(result.failure._tag === "ProjectSearchEntriesError");
      assertInclude(result.failure.message, `The folder ${missingWorkspaceRoot} doesn't exist.`);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc projects.writeFile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-write-" });

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsWriteFile]({
            cwd: workspaceDir,
            relativePath: "nested/created.txt",
            contents: "written-by-rpc",
          }),
        ),
      );

      assert.equal(response.relativePath, "nested/created.txt");
      const persisted = yield* fs.readFileString(path.join(workspaceDir, "nested", "created.txt"));
      assert.equal(persisted, "written-by-rpc");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("creates a missing workspace root during websocket project.create dispatch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-create-" });
      const missingWorkspaceRoot = path.join(parentDir, "nested", "new-project");

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "project.create",
            commandId: CommandId.make("cmd-project-create-missing-root"),
            projectId: ProjectId.make("project-create-missing-root"),
            title: "New Project",
            workspaceRoot: missingWorkspaceRoot,
            createWorkspaceRootIfMissing: true,
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        ),
      );
      const stat = yield* fs.stat(missingWorkspaceRoot);

      assert.isAtLeast(response.sequence, 0);
      assert.equal(stat.type, "Directory");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("initializes git on project.create only when it creates a fresh workspace root", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-ws-project-create-git-",
      });
      const freshRoot = path.join(parentDir, "fresh-project");
      const existingRoot = path.join(parentDir, "existing-project");
      yield* fs.makeDirectory(existingRoot, { recursive: true });
      const initializedCwds: string[] = [];

      yield* buildAppUnderTest({
        layers: {
          vcsDriver: {
            initRepository: (input) =>
              Effect.sync(() => {
                initializedCwds.push(input.cwd);
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "project.create",
              commandId: CommandId.make("cmd-project-create-fresh-git"),
              projectId: ProjectId.make("project-create-fresh-git"),
              title: "Fresh Project",
              workspaceRoot: freshRoot,
              createWorkspaceRootIfMissing: true,
              initializeGit: true,
              defaultModelSelection: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            });
            yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "project.create",
              commandId: CommandId.make("cmd-project-create-existing-git"),
              projectId: ProjectId.make("project-create-existing-git"),
              title: "Existing Project",
              workspaceRoot: existingRoot,
              createWorkspaceRootIfMissing: true,
              initializeGit: true,
              defaultModelSelection: null,
              createdAt: "2026-01-01T00:00:00.000Z",
            });
          }),
        ),
      );

      assert.deepEqual(initializedCwds, [freshRoot]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("says why the http dispatch route refused a first send that needs setup", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.fail(
                new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: "Setting up a new thread needs the app's connection.",
                }),
              ),
          },
        },
      });

      const cookie = yield* getAuthenticatedSessionCookieHeader();
      const url = yield* getHttpServerUrl("/api/orchestration/dispatch");
      const response = yield* Effect.promise(() =>
        fetch(url, {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            type: "thread.turn.start",
            commandId: "cmd-http-bootstrap",
            threadId: "thread-http-bootstrap",
            message: { messageId: "msg-http-bootstrap", role: "user", text: "hi", attachments: [] },
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: { prepareWorktree: { projectCwd: "/repo", baseBranch: "main" } },
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        }),
      );
      const body = (yield* Effect.promise(() => response.json())) as { error: string };

      assert.equal(response.status, 400);
      assert.include(body.error, "needs the app's connection");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "accepts peer decisions from the desktop and refuses raw HTTP and local browser approvals",
    () =>
      Effect.gen(function* () {
        const commands: string[] = [];
        yield* buildAppUnderTest({
          layers: {
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command.type);
                  return { sequence: commands.length };
                }),
            },
          },
        });
        const decision = {
          type: "thread.peer-message.respond" as const,
          requestId: "test-request",
          decision: "allowOnce" as const,
          commandId: CommandId.make("test-answer"),
          threadId: ThreadId.make("sender"),
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const raw = yield* HttpClient.post("/api/orchestration/dispatch", {
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: HttpBody.text(JSON.stringify(decision), "application/json"),
        });
        assert.equal(raw.status, 403);
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const send = (url: string) =>
          Effect.scoped(
            withWsRpcClient(url, (client) =>
              client[ORCHESTRATION_WS_METHODS.dispatchCommand](decision),
            ),
          );
        const localBrowser = yield* getWsServerUrl("/ws", { credential });
        const rejected = yield* Effect.result(send(localBrowser));
        assertTrue(rejected._tag === "Failure");
        assert.include(rejected.failure.message, PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL);
        // Deny clears a request from anywhere.
        yield* Effect.scoped(
          withWsRpcClient(localBrowser, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              ...decision,
              decision: "deny",
              commandId: CommandId.make("test-deny"),
            }),
          ),
        );
        yield* send(yield* getWsServerUrl("/ws"));
        assert.deepEqual(commands, [decision.type, decision.type]);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "lets a browser on the desktop app's computer decline and lower access, not approve or raise it",
    () =>
      Effect.gen(function* () {
        const accepted: Array<OrchestrationCommand> = [];
        // Queued while the chat still had full access.
        const waiting = (id: string, sent: Partial<OrchestrationQueuedFollowUp> = {}) => ({
          messageId: MessageId.make(`waiting-${id}`),
          text: "carry on",
          attachments: [],
          ...sent,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        const { sessions } = yield* buildAppUnderTest({
          layers: {
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  accepted.push(command);
                  return { sequence: accepted.length };
                }),
            },
            projectionSnapshotQuery: {
              // An archived chat: skipping those would let one be raised and brought back.
              getThreadStateById: (id, options) =>
                Effect.succeed(
                  options?.includeArchived === true && id === defaultThreadId
                    ? Option.some({
                        ...makeDefaultOrchestrationReadModel().threads[0]!,
                        id,
                        runtimeMode: "auto-accept-edits" as const,
                        archivedAt: "2026-01-01T00:00:00.000Z",
                        queuedFollowUps: [
                          waiting("app"),
                          waiting("browser", { mayRaiseAccess: false }),
                        ],
                      })
                    : Option.none(),
                ),
            },
          },
        });
        const base = {
          threadId: defaultThreadId,
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        const message = {
          messageId: MessageId.make("message-access"),
          role: "user" as const,
          text: "hi",
          attachments: [],
        };
        const approve = (decision: "accept" | "acceptForSession" | "decline" | "cancel") => ({
          ...base,
          type: "thread.approval.respond" as const,
          commandId: CommandId.make(`approve-${decision}`),
          requestId: ApprovalRequestId.make("request"),
          decision,
        });
        const access = (runtimeMode: "approval-required" | "auto-accept-edits" | "full-access") => [
          {
            ...base,
            type: "thread.runtime-mode.set" as const,
            commandId: CommandId.make(`set-${runtimeMode}`),
            runtimeMode,
          },
          {
            ...base,
            type: "thread.turn.start" as const,
            commandId: CommandId.make(`start-${runtimeMode}`),
            message,
            runtimeMode,
            interactionMode: "default" as const,
          },
          {
            ...base,
            type: "thread.follow-up.submit" as const,
            commandId: CommandId.make(`follow-${runtimeMode}`),
            turnId: TurnId.make("turn"),
            message,
            delivery: "queue" as const,
            runtimeMode,
          },
        ];
        const sendNow = (id: string) => ({
          ...base,
          type: "thread.follow-up.send-now" as const,
          commandId: CommandId.make(`send-now-${id}`),
          messageId: MessageId.make(`waiting-${id}`),
        });
        const refused = [
          approve("accept"),
          approve("acceptForSession"),
          ...access("full-access"),
          sendNow("app"),
        ];
        const allowed = [
          // It can't raise the chat when it goes.
          sendNow("browser"),
          approve("decline"),
          approve("cancel"),
          ...access("auto-accept-edits"),
          ...access("approval-required"),
        ];

        // A review sets the chat to the access of the session it runs in.
        const review = (url: string, threadId: ThreadId) =>
          Effect.scoped(
            withWsRpcClient(url, (client) =>
              client[WS_METHODS.serverStartProviderReview]({
                threadId,
                target: { type: "uncommittedChanges" },
              }),
            ),
          ).pipe(
            Effect.flip,
            Effect.map((error) => error.message.includes("a browser on the same computer")),
          );

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairing = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
        });
        const { credential } = (yield* pairing.json) as { credential: string };
        const browserCookie = yield* getAuthenticatedSessionCookieHeader(credential);
        const browser = appendSessionCookieToWsUrl(
          (yield* getHttpServerUrl("/ws")).replace("http", "ws"),
          browserCookie,
        );

        yield* Effect.scoped(
          withWsRpcClient(browser, (client) =>
            Effect.gen(function* () {
              const config = yield* client[WS_METHODS.serverGetConfig]({});
              assert.equal(config.mayAllowRequests, false);
              for (const command of refused) {
                const result = yield* Effect.result(
                  client[ORCHESTRATION_WS_METHODS.dispatchCommand](command),
                );
                assertTrue(result._tag === "Failure");
                assert.include(result.failure.message, "a browser on the same computer");
              }
              assert.deepEqual(accepted, []);
              for (const command of allowed) {
                yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](command);
              }
              assert.lengthOf(accepted, allowed.length);
              for (const command of accepted) {
                if (
                  command.type !== "thread.turn.start" &&
                  command.type !== "thread.follow-up.submit"
                ) {
                  continue;
                }
                assert.isFalse(command.mayRaiseAccess);
              }
            }),
          ),
        );

        // A command line token is no device, and its message can't raise the chat either.
        const cliToken = yield* sessions.issue({
          method: "bearer-session-token",
          role: "owner",
          client: { deviceType: "bot" },
        });
        const fromCli = yield* HttpClient.post("/api/orchestration/dispatch", {
          headers: {
            authorization: `Bearer ${cliToken.token}`,
            "content-type": "application/json",
          },
          body: HttpBody.text(JSON.stringify(access("auto-accept-edits")[2]), "application/json"),
        });
        assert.equal(fromCli.status, 200);
        const queuedByCli = accepted.pop();
        assertTrue(queuedByCli?.type === "thread.follow-up.submit");
        assert.isUndefined(queuedByCli.sentFrom);
        assert.isFalse(queuedByCli.mayRaiseAccess);

        assert.isTrue(yield* review(browser, defaultThreadId));
        // A new chat has no access to raise, and the app may raise any.
        assert.isFalse(yield* review(browser, ThreadId.make("thread-new-review")));
        assert.isFalse(yield* review(yield* getWsServerUrl("/ws"), defaultThreadId));

        // A page's scripts can name any address here, so a proxy's word doesn't count.
        const ownerBrowser = yield* sessions.issue({
          subject: "one-time-token",
          method: "bearer-session-token",
          role: "owner",
          client: {
            deviceType: "desktop",
            ipAddress: "127.0.0.1",
            userAgent: "Mozilla/5.0 (Macintosh) Chrome/142.0.0.0",
          },
        });
        for (const command of refused) {
          const raw = yield* HttpClient.post("/api/orchestration/dispatch", {
            headers: {
              authorization: `Bearer ${ownerBrowser.token}`,
              "content-type": "application/json",
              "x-forwarded-for": "100.64.0.7",
            },
            body: HttpBody.text(JSON.stringify(command), "application/json"),
          });
          assert.equal(raw.status, 403);
        }
        assert.lengthOf(accepted, allowed.length);

        yield* Effect.scoped(
          withWsRpcClient(yield* getWsServerUrl("/ws"), (client) =>
            Effect.gen(function* () {
              const config = yield* client[WS_METHODS.serverGetConfig]({});
              assert.isUndefined(config.mayAllowRequests);
              for (const command of refused) {
                yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](command);
              }
            }),
          ),
        );
        assert.lengthOf(accepted, allowed.length + refused.length);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc projects.writeFile errors", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-write-" });

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsWriteFile]({
            cwd: workspaceDir,
            relativePath: "../escape.txt",
            contents: "nope",
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      assertTrue(result.failure._tag === "ProjectWriteFileError");
      // Outside the project, only an existing file can be saved over.
      assert.equal(
        result.failure.message,
        "Files outside the project can be saved only if they already exist.",
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc shell.openInEditor errors", () =>
    Effect.gen(function* () {
      const externalLauncherError = new ExternalLauncherError({
        message: "Editor command not found: cursor",
      });
      yield* buildAppUnderTest({
        layers: {
          externalLauncher: {
            launchEditor: () => Effect.fail(externalLauncherError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.shellOpenInEditor]({
            cwd: "/tmp/project",
            editor: "cursor",
          }),
        ).pipe(Effect.result),
      );

      assertFailure(result, externalLauncherError);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc git methods", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        layers: {
          gitManager: {
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Effect.succeed({
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              }),
            status: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              }),
            runStackedAction: (input, options) =>
              Effect.gen(function* () {
                const result = {
                  action: "commit" as const,
                  branch: { status: "skipped_not_requested" as const },
                  commit: {
                    status: "created" as const,
                    commitSha: "abc123",
                    subject: "feat: demo",
                  },
                  push: { status: "skipped_not_requested" as const },
                  pr: { status: "skipped_not_requested" as const },
                  toast: {
                    title: "Committed abc123",
                    description: "feat: demo",
                    cta: {
                      kind: "run_action" as const,
                      label: "Push",
                      action: {
                        kind: "push" as const,
                      },
                    },
                  },
                };

                yield* (
                  options?.progressReporter?.publish({
                    actionId: options.actionId ?? input.actionId,
                    cwd: input.cwd,
                    action: input.action,
                    kind: "phase_started",
                    phase: "commit",
                    label: "Committing...",
                  }) ?? Effect.void
                );

                yield* (
                  options?.progressReporter?.publish({
                    actionId: options.actionId ?? input.actionId,
                    cwd: input.cwd,
                    action: input.action,
                    kind: "action_finished",
                    result,
                  }) ?? Effect.void
                );

                return result;
              }),
            resolvePullRequest: () =>
              Effect.succeed({
                pullRequest: {
                  number: 1,
                  title: "Demo PR",
                  url: "https://example.com/pr/1",
                  baseBranch: "main",
                  headBranch: "feature/demo",
                  state: "open",
                },
              }),
            preparePullRequestThread: () =>
              Effect.succeed({
                pullRequest: {
                  number: 1,
                  title: "Demo PR",
                  url: "https://example.com/pr/1",
                  baseBranch: "main",
                  headBranch: "feature/demo",
                  state: "open",
                },
                branch: "feature/demo",
                worktreePath: null,
                effectiveCwd: null,
                goal: null,
              }),
          },
          gitVcsDriver: {
            pullCurrentBranch: () =>
              Effect.succeed({
                status: "pulled",
                refName: "main",
                upstreamRef: "origin/main",
              }),
            listRefs: () =>
              Effect.succeed({
                refs: [
                  {
                    name: "main",
                    current: true,
                    isDefault: true,
                    worktreePath: null,
                    effectiveCwd: null,
                    goal: null,
                  },
                ],
                isRepo: true,
                hasPrimaryRemote: true,
                nextCursor: null,
                totalCount: 1,
              }),
            createWorktree: () =>
              Effect.succeed({
                worktree: { path: "/tmp/wt", refName: "feature/demo" },
              }),
            resolveFreshWorktreeBase: (input) =>
              Effect.succeed({ refName: input.branch, isRemote: false }),
            workingTreeDiff: () => Effect.succeed({ diff: "" }),
            discardChanges: (input) => Effect.succeed({ discardedPaths: [...input.filePaths] }),
            stageChanges: (input) => Effect.succeed({ stagedPaths: [...input.filePaths] }),
            unstageChanges: (input) => Effect.succeed({ unstagedPaths: [...input.filePaths] }),
            removeWorktree: () => Effect.void,
            createRef: (input) => Effect.succeed({ refName: input.refName }),
            createTag: (input) =>
              Effect.succeed({ tagName: input.tagName, targetSha: input.targetSha }),
            deleteBranch: (input) => Effect.succeed({ branchName: input.branchName }),
            switchRef: (input) => Effect.succeed({ refName: input.refName }),
            mergeRef: (input) => Effect.succeed({ refName: input.refName }),
          },
          vcsDriver: {
            isInsideWorkTree: () => Effect.succeed(true),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");

      const pull = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsPull]({ cwd: "/tmp/repo" })),
      );
      assert.equal(pull.status, "pulled");

      const refreshedStatus = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsRefreshStatus]({ cwd: "/tmp/repo" }),
        ),
      );
      assert.equal(refreshedStatus.isRepo, true);

      const stackedEvents = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitRunStackedAction]({
            actionId: "action-1",
            cwd: "/tmp/repo",
            action: "commit",
          }).pipe(
            Stream.runCollect,
            Effect.map((events) => Array.from(events)),
          ),
        ),
      );
      const lastStackedEvent = stackedEvents.at(-1);
      assert.equal(lastStackedEvent?.kind, "action_finished");
      if (lastStackedEvent?.kind === "action_finished") {
        assert.equal(lastStackedEvent.result.action, "commit");
      }

      const resolvedPr = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitResolvePullRequest]({
            cwd: "/tmp/repo",
            reference: "1",
          }),
        ),
      );
      assert.equal(resolvedPr.pullRequest.number, 1);

      const prepared = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitPreparePullRequestThread]({
            cwd: "/tmp/repo",
            reference: "1",
            mode: "local",
          }),
        ),
      );
      assert.equal(prepared.branch, "feature/demo");

      const refs = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsListRefs]({ cwd: "/tmp/repo" })),
      );
      assert.equal(refs.refs[0]?.name, "main");

      const worktree = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsCreateWorktree]({
            cwd: "/tmp/repo",
            refName: "main",
            path: null,
          }),
        ),
      );
      assert.equal(worktree.worktree.refName, "feature/demo");

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsRemoveWorktree]({
            cwd: "/tmp/repo",
            path: "/tmp/wt",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsCreateRef]({
            cwd: "/tmp/repo",
            refName: "feature/new",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsSwitchRef]({
            cwd: "/tmp/repo",
            refName: "main",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsInit]({
            cwd: "/tmp/repo",
          }),
        ),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc git.pull errors after starting a status refresh", () =>
    Effect.gen(function* () {
      const gitError = new GitCommandError({
        operation: "pull",
        command: "git pull --ff-only",
        cwd: "/tmp/repo",
        detail: "upstream missing",
      });
      let refreshCalls = 0;
      let invalidationCalls = 0;
      let statusCalls = 0;
      yield* buildAppUnderTest({
        layers: {
          vcsStatusBroadcaster: {
            refreshStatus: () => {
              refreshCalls += 1;
              return Effect.never;
            },
          },
          gitVcsDriver: {
            pullCurrentBranch: () => Effect.fail(gitError),
          },
          gitManager: {
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: true,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
            status: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: true,
                  refName: "main",
                  hasWorkingTreeChanges: true,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsPull]({ cwd: "/tmp/repo" })).pipe(
          Effect.result,
        ),
      );

      assertFailure(result, gitError);
      assert.equal(refreshCalls, 1);
      assert.equal(invalidationCalls, 0);
      assert.equal(statusCalls, 0);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc git.runStackedAction errors after refreshing git status", () =>
    Effect.gen(function* () {
      const gitError = new GitCommandError({
        operation: "commit",
        command: "git commit",
        cwd: "/tmp/repo",
        detail: "nothing to commit",
      });
      let invalidationCalls = 0;
      let statusCalls = 0;
      yield* buildAppUnderTest({
        layers: {
          gitManager: {
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: false,
                refName: "feature/demo",
                hasWorkingTreeChanges: true,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
            status: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: "feature/demo",
                  hasWorkingTreeChanges: true,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
            runStackedAction: () => Effect.fail(gitError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitRunStackedAction]({
            actionId: "action-1",
            cwd: "/tmp/repo",
            action: "commit",
          }).pipe(Stream.runCollect, Effect.result),
        ),
      );

      assertFailure(result, gitError);
      assert.equal(invalidationCalls, 0);
      assert.equal(statusCalls, 0);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  // The refresh stays held for the whole call. A call that waits for it fails
  // at the timeout (on the real clock) instead of hanging the suite.
  it.effect("completes websocket rpc git.pull before background git status refresh finishes", () =>
    Effect.gen(function* () {
      const releaseRefresh = yield* Deferred.make<void>();
      yield* buildAppUnderTest({
        layers: {
          // A repository, so the refresh after the pull reaches remoteStatus.
          vcsDriver: {
            isInsideWorkTree: () => Effect.succeed(true),
          },
          gitVcsDriver: {
            pullCurrentBranch: () =>
              Effect.succeed({
                status: "pulled" as const,
                refName: "main",
                upstreamRef: "origin/main",
              }),
          },
          gitManager: {
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Deferred.await(releaseRefresh).pipe(
                Effect.as({
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                }),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsPull]({ cwd: "/tmp/repo" })),
      ).pipe(Effect.timeoutOption("5 seconds"), TestClock.withLive);
      yield* Deferred.succeed(releaseRefresh, undefined);

      assertTrue(Option.isSome(result), "git.pull waited for the background status refresh");
      assert.equal(result.value.status, "pulled");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "completes websocket rpc git.runStackedAction before background git status refresh finishes",
    () =>
      Effect.gen(function* () {
        const releaseRefresh = yield* Deferred.make<void>();
        yield* buildAppUnderTest({
          layers: {
            vcsDriver: {
              isInsideWorkTree: () => Effect.succeed(true),
            },
            gitManager: {
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
              localStatus: () =>
                Effect.succeed({
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: "feature/demo",
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                }),
              remoteStatus: () =>
                Deferred.await(releaseRefresh).pipe(
                  Effect.as({
                    hasUpstream: true,
                    aheadCount: 0,
                    behindCount: 0,
                    pr: null,
                  }),
                ),
              runStackedAction: () =>
                Effect.succeed({
                  action: "commit" as const,
                  branch: { status: "skipped_not_requested" as const },
                  commit: {
                    status: "created" as const,
                    commitSha: "abc123",
                    subject: "feat: demo",
                  },
                  push: { status: "skipped_not_requested" as const },
                  pr: { status: "skipped_not_requested" as const },
                  toast: {
                    title: "Committed abc123",
                    description: "feat: demo",
                    cta: {
                      kind: "run_action" as const,
                      label: "Push",
                      action: {
                        kind: "push" as const,
                      },
                    },
                  },
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const events = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.gitRunStackedAction]({
              actionId: "action-1",
              cwd: "/tmp/repo",
              action: "commit",
            }).pipe(Stream.runCollect),
          ),
        ).pipe(Effect.timeoutOption("5 seconds"), TestClock.withLive);
        yield* Deferred.succeed(releaseRefresh, undefined);

        assertTrue(
          Option.isSome(events),
          "git.runStackedAction waited for the background status refresh",
        );
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "starts a background local git status refresh after a successful git.runStackedAction",
    () =>
      Effect.gen(function* () {
        const localRefreshStarted = yield* Deferred.make<void>();

        yield* buildAppUnderTest({
          layers: {
            vcsDriver: {
              isInsideWorkTree: () => Effect.succeed(true),
            },
            gitManager: {
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
              localStatus: () =>
                Deferred.succeed(localRefreshStarted, undefined).pipe(
                  Effect.ignore,
                  Effect.andThen(
                    Effect.succeed({
                      isRepo: true,
                      hasPrimaryRemote: true,
                      isDefaultRef: false,
                      refName: "feature/demo",
                      hasWorkingTreeChanges: false,
                      workingTree: { files: [], insertions: 0, deletions: 0 },
                    }),
                  ),
                ),
              remoteStatus: () =>
                Effect.sleep(Duration.seconds(2)).pipe(
                  Effect.as({
                    hasUpstream: true,
                    aheadCount: 0,
                    behindCount: 0,
                    pr: null,
                  }),
                ),
              runStackedAction: () =>
                Effect.succeed({
                  action: "commit" as const,
                  branch: { status: "skipped_not_requested" as const },
                  commit: {
                    status: "created" as const,
                    commitSha: "abc123",
                    subject: "feat: demo",
                  },
                  push: { status: "skipped_not_requested" as const },
                  pr: { status: "skipped_not_requested" as const },
                  toast: {
                    title: "Committed abc123",
                    description: "feat: demo",
                    cta: {
                      kind: "run_action" as const,
                      label: "Push",
                      action: {
                        kind: "push" as const,
                      },
                    },
                  },
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.gitRunStackedAction]({
              actionId: "action-1",
              cwd: "/tmp/repo",
              action: "commit",
            }).pipe(Stream.runCollect),
          ),
        );

        yield* Deferred.await(localRefreshStarted);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc orchestration methods", () =>
    Effect.gen(function* () {
      const now = "2026-01-01T00:00:00.000Z";
      const snapshot = {
        snapshotSequence: 1,
        updatedAt: now,
        projects: [
          {
            id: ProjectId.make("project-a"),
            kind: "workspace" as const,
            title: "Project A",
            workspaceRoot: "/tmp/project-a",
            defaultModelSelection,
            scripts: [],
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          },
        ],
        threads: [
          {
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-a"),
            title: "Thread A",
            modelSelection: defaultModelSelection,
            interactionMode: "default" as const,
            runtimeMode: "full-access" as const,
            branch: null,
            worktreePath: null,
            effectiveCwd: null,
            goal: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            pinnedAt: null,
            pullRequestAutoFix: false,
            pullRequestAutoMerge: null,
            linkedPullRequests: [],
            agentRequests: EMPTY_AGENT_REQUEST_STATE,
            parentThreadId: null,
            parentTurnId: null,
            attachedToParent: false,
            parentAttachmentEpoch: 0,
            handedBackAt: null,
            handedBackTurnId: null,
            archivedWithParentAt: null,
            childRequests: EMPTY_CHILD_REQUEST_STATE,
            participants: [],
            doneOverride: null,
            lastSeenAt: null,
            latestTurn: null,
            messages: [],
            session: null,
            activities: [],
            proposedPlans: [],
            checkpoints: [],
            diffStatBaselineTurnCount: 0,
            deletedAt: null,
          },
        ],
      };

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getSnapshot: () => Effect.succeed(snapshot),
          },
          orchestrationEngine: {
            dispatch: () => Effect.succeed({ sequence: 7 }),
            readEvents: () => Stream.empty,
          },
          checkpointDiffQuery: {
            getTurnDiff: () =>
              Effect.succeed({
                threadId: ThreadId.make("thread-1"),
                fromTurnCount: 0,
                toTurnCount: 1,
                diff: "turn-diff",
              }),
            getFullThreadDiff: () =>
              Effect.succeed({
                threadId: ThreadId.make("thread-1"),
                fromTurnCount: 0,
                toTurnCount: 1,
                diff: "full-diff",
              }),
          },
          threadSearch: {
            search: (input) =>
              Effect.succeed({
                matches: [
                  {
                    threadId: ThreadId.make("thread-1"),
                    messageId: MessageId.make("message-1"),
                    role: "assistant" as const,
                    snippet: `Matched ${input.query}`,
                    score: 0,
                  },
                ],
                truncated: false,
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.session.stop",
            commandId: CommandId.make("cmd-1"),
            threadId: ThreadId.make("thread-1"),
            createdAt: now,
          }),
        ),
      );
      assert.equal(dispatchResult.sequence, 7);

      const turnDiffResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.getTurnDiff]({
            threadId: ThreadId.make("thread-1"),
            fromTurnCount: 0,
            toTurnCount: 1,
          }),
        ),
      );
      assert.equal(turnDiffResult.diff, "turn-diff");

      const fullDiffResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.getFullThreadDiff]({
            threadId: ThreadId.make("thread-1"),
            toTurnCount: 1,
          }),
        ),
      );
      assert.equal(fullDiffResult.diff, "full-diff");

      const searchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.searchThreads]({
            query: "navbar",
            limit: 10,
          }),
        ),
      );
      assert.deepEqual(searchResult, {
        matches: [
          {
            threadId: ThreadId.make("thread-1"),
            messageId: MessageId.make("message-1"),
            role: "assistant",
            snippet: "Matched navbar",
            score: 0,
          },
        ],
        truncated: false,
      });

      const replayResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.replayEvents]({
            fromSequenceExclusive: 0,
          }),
        ),
      );
      assert.deepEqual(replayResult, []);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc orchestration shell snapshot errors", () =>
    Effect.gen(function* () {
      const projectionError = new PersistenceSqlError({
        operation: "ProjectionSnapshotQuery.getShellSnapshot:test",
        detail: "failed to read projection shell snapshot",
      });
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getShellSnapshot: () => Effect.fail(projectionError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({}).pipe(Stream.runCollect),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      assertTrue(result.failure._tag === "OrchestrationGetSnapshotError");
      assertTrue(result.failure.cause instanceof Error);
      assert.include(result.failure.cause.message, projectionError.message);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("reads only messages from an archived thread and refuses a stale archive result", () =>
    Effect.gen(function* () {
      const thread = makeDefaultOrchestrationReadModel().threads[0]!;
      const archivedAt = "2026-01-01T00:00:00.000Z";
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getThreadDetailById: (id, options) =>
              Effect.succeed(
                Option.some({
                  ...thread,
                  archivedAt: id === thread.id && options?.includeArchived ? archivedAt : null,
                }),
              ),
          },
        },
      });
      const url = yield* getWsServerUrl("/ws");
      const read = (threadId: ThreadId) =>
        Effect.scoped(
          withWsRpcClient(url, (client) =>
            client[ORCHESTRATION_WS_METHODS.readArchivedThread]({ threadId }),
          ),
        );
      assert.deepStrictEqual(yield* read(thread.id), { messages: thread.messages });
      const stale = yield* read(ThreadId.make("already-active")).pipe(Effect.result);
      assert.equal(stale._tag, "Failure");
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("releases suggestion retry eligibility when the empty composer leaves", () =>
    Effect.gen(function* () {
      const { retryPresence } = yield* buildAppUnderTest();
      const turnId = TurnId.make("empty-composer-turn");
      const eligible = () => retryPresence.hasEmptyComposer(defaultThreadId, turnId);
      assert.isFalse(eligible());
      yield* Effect.scoped(
        withWsRpcClient(yield* getWsServerUrl("/ws"), (client) =>
          Effect.gen(function* () {
            const stream = client[WS_METHODS.presenceSuggestionRetry]({
              threadId: defaultThreadId,
              turnId,
            });
            const subscription = yield* Stream.runDrain(stream).pipe(Effect.forkScoped);
            yield* Effect.promise(() => vi.waitFor(() => assert.isTrue(eligible())));
            assert.isFalse(retryPresence.hasEmptyComposer(defaultThreadId, TurnId.make("other")));
            yield* Fiber.interrupt(subscription);
            yield* Effect.promise(() => vi.waitFor(() => assert.isFalse(eligible())));
          }),
        ),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("hands an open Choice draft to a paired device and clears it on resolution", () =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<OrchestrationEvent>();
      const requestId = ApprovalRequestId.make("layout");
      const card = { threadId: defaultThreadId, requestId };
      const thread = makeDefaultOrchestrationReadModel().threads[0]!;
      const requested = {
        id: choiceActivityId(requestId),
        tone: "info",
        kind: "user-input.requested",
        summary: "User input requested",
        turnId: TurnId.make("layout-turn"),
        createdAt: thread.createdAt,
        payload: {
          requestId,
          isBlocking: false,
          responseMode: "message",
          canLeaveUnanswered: true,
          questions: [
            { id: "choice-1", header: "Title", question: "Which title?", options: [] },
            {
              id: "choice-2",
              header: "Layout",
              question: "Which layout?",
              options: ["Portrait", "Landscape"].map((label) => ({ label, description: label })),
            },
          ],
        },
      } satisfies OrchestrationThreadActivity;
      const activities: OrchestrationThreadActivity[] = [requested];
      yield* buildAppUnderTest({
        config: { host: "0.0.0.0" },
        layers: {
          orchestrationEngine: {
            subscribeDomainEvents: Effect.map(PubSub.subscribe(events), Stream.fromSubscription),
            streamDomainEvents: Stream.fromPubSub(events),
          },
          projectionSnapshotQuery: {
            getThreadDetailById: () =>
              Effect.succeed(Option.some({ ...thread, activities: [...activities] })),
          },
        },
      });
      const cookie = yield* getAuthenticatedSessionCookieHeader();
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", { headers: { cookie } });
      const { credential } = (yield* pairing.json) as { credential: string };
      const url = yield* getWsServerUrl("/ws", { authenticated: false });
      const pairedUrl = yield* getWsServerUrl("/ws", { credential });
      const { subscribeChoiceDraft: subscribe, setChoiceDraft: edit } = ORCHESTRATION_WS_METHODS;
      const title = { ...card, questionId: "choice-1", answer: { customAnswer: "Draft " } };
      const layout = {
        ...card,
        questionId: "choice-2",
        answer: { selectedOptionLabels: ["Landscape"] },
      };

      yield* Effect.scoped(
        withWsRpcClient(appendSessionCookieToWsUrl(url, cookie), (desktop) =>
          withWsRpcClient(pairedUrl, (phone) =>
            Effect.gen(function* () {
              const feed = yield* Stream.toQueue(desktop[subscribe](card).pipe(Stream.take(5)), {
                capacity: 8,
              });
              const next = Queue.take(feed);
              const snapshot = () =>
                Stream.runHead(phone[subscribe](card)).pipe(Effect.map(Option.getOrUndefined));
              assert.deepEqual(yield* next, { revision: 0, answers: {} });
              assert.isNull(yield* phone[edit]({ ...title, questionId: "unknown" }));
              assert.isNull(
                yield* phone[edit]({ ...layout, answer: { selectedOptionLabels: ["Unknown"] } }),
              );
              assert.equal(yield* desktop[edit](title), 1);
              const first = { revision: 1, answers: { "choice-1": title.answer } };
              assert.deepEqual(yield* next, first);
              assert.deepEqual(yield* snapshot(), first);

              // A rewind can remove a later question but keep this one open.
              const later = { ...card, requestId: ApprovalRequestId.make("later") };
              activities.push({
                ...requested,
                id: choiceActivityId(later.requestId),
                turnId: TurnId.make("later-turn"),
                payload: { ...requested.payload, requestId: later.requestId },
              });
              assert.equal(
                yield* phone[edit]({ ...title, ...later, answer: { skipped: true } }),
                1,
              );
              const laterFeed = yield* Stream.toQueue(
                phone[subscribe](later).pipe(Stream.take(2)),
                { capacity: 2 },
              );
              assert.deepEqual((yield* Queue.take(laterFeed)).answers, {
                "choice-1": { skipped: true },
              });
              activities.pop();
              yield* PubSub.publish(events, {
                ...makeThreadActivityEvent(1),
                type: "thread.reverted",
                payload: { threadId: defaultThreadId, turnCount: 1 },
              });
              assert.deepEqual((yield* Queue.take(laterFeed)).answers, {});
              assert.deepEqual(yield* snapshot(), first);

              assert.equal(yield* phone[edit](layout), 2);
              assert.deepEqual(yield* next, {
                revision: 2,
                answers: { ...first.answers, "choice-2": layout.answer },
              });
              // The 30,000 character chat-reply limit does not apply to card text.
              const answer = { customAnswer: ` ${"x".repeat(30_001)} ` };
              assert.equal(yield* phone[edit]({ ...title, answer }), 3);
              const latest = {
                revision: 3,
                answers: { "choice-1": answer, "choice-2": layout.answer },
              };
              assert.deepEqual(yield* next, latest);
              assert.deepEqual(yield* snapshot(), latest);

              const event = makeThreadActivityEvent(2);
              const activity = {
                ...event.payload.activity,
                kind: "user-input.resolved",
                payload: { requestId },
              };
              activities.push(activity);
              yield* PubSub.publish(events, { ...event, payload: { ...event.payload, activity } });
              assert.deepEqual((yield* next).answers, {});
              assert.isNull(yield* phone[edit](title));
              assert.deepEqual(yield* snapshot(), { revision: 0, answers: {} });
            }).pipe(Effect.timeout("10 seconds"), Effect.scoped),
          ),
        ),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest), TestClock.withLive),
  );

  it.effect("sends repeated payload values once, only to clients that restore them", () =>
    Effect.gen(function* () {
      const screenshot = "iVBORw0KGgo".padEnd(4096, "A");
      const baseThread = makeDefaultOrchestrationReadModel().threads[0]!;
      const toolActivity = (id: string, kind: string) => ({
        id: EventId.make(id),
        tone: "tool" as const,
        kind,
        summary: kind,
        payload: { toolCallId: "call-1", data: { result: { content: [{ data: screenshot }] } } },
        turnId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      const threadDetail = {
        ...baseThread,
        activities: [toolActivity("a1", "tool.updated"), toolActivity("a2", "tool.completed")],
      };

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: { subscribeDomainEvents: Effect.succeed(Stream.empty) },
          projectionSnapshotQuery: {
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 10 }),
            getThreadDetailById: () => Effect.succeed(Option.some(threadDetail)),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const snapshotFor = (acceptsPayloadRefs: boolean | undefined) =>
        Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeThread]({
              threadId: defaultThreadId,
              ...(acceptsPayloadRefs === undefined ? {} : { acceptsPayloadRefs }),
            }).pipe(Stream.take(1), Stream.runCollect),
          ),
        ).pipe(
          Effect.map((items) => {
            const first = Array.from(items)[0];
            assert.equal(first?.kind, "snapshot");
            return first?.kind === "snapshot" ? first.snapshot : undefined;
          }),
        );

      const sharedSnapshot = yield* snapshotFor(true);
      assert.equal(sharedSnapshot?.sharedPayloadValues, true);
      const shared = sharedSnapshot?.thread.activities ?? [];
      assert.deepEqual(shared[1]?.payload, {
        toolCallId: "call-1",
        data: {
          result: {
            content: [
              { data: { $threadlinesPayloadRef: ["a1", "data", "result", "content", 0, "data"] } },
            ],
          },
        },
      });
      assert.deepEqual(
        restoreSharedPayloadValues(shared).map((activity) => activity.payload),
        threadDetail.activities.map((activity) => activity.payload),
      );

      // A client that predates refs gets every value as stored.
      const wholeSnapshot = yield* snapshotFor(undefined);
      assert.equal(wholeSnapshot?.sharedPayloadValues, undefined);
      assert.deepEqual(
        (wholeSnapshot?.thread.activities ?? []).map((activity) => activity.payload),
        threadDetail.activities.map((activity) => activity.payload),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "sends pictures kept as files by reference, or as bytes to clients that need them",
    () =>
      Effect.gen(function* () {
        const bytes = testPng(1);
        const whole = screenshotPayload(bytes);
        const picture = pictureToStore("thread-a", bytes.toString("base64"))!;
        const stored = storeToolPictures(whole, () => picture.ref);
        const step = toolStep("step-1", stored);
        const event = (sequence: number) => {
          const made = makeThreadActivityEvent(sequence);
          return { ...made, payload: { ...made.payload, activity: step } };
        };
        const config = yield* buildAppUnderTest({
          layers: {
            orchestrationEngine: {
              subscribeDomainEvents: Effect.succeed(Stream.make(event(11))),
              readEvents: () => Stream.make(event(1)),
            },
            projectionSnapshotQuery: {
              getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 10 }),
              getThreadDetailById: () =>
                Effect.succeed(
                  Option.some({
                    ...makeDefaultOrchestrationReadModel().threads[0]!,
                    activities: [step],
                  }),
                ),
              getTurnActivities: () => Effect.succeed([step]),
            },
          },
        });
        yield* Effect.promise(() => writePictureFile(config.attachmentsDir, picture));

        const wsUrl = yield* getWsServerUrl("/ws");
        const received = (accepts: { acceptsStoredPictures?: true; acceptsPayloadRefs?: true }) =>
          Effect.scoped(
            withWsRpcClient(wsUrl, (client) =>
              Effect.gen(function* () {
                const items = Array.from(
                  yield* client[ORCHESTRATION_WS_METHODS.subscribeThread]({
                    threadId: defaultThreadId,
                    ...accepts,
                  }).pipe(Stream.take(2), Stream.runCollect),
                );
                const turn = yield* client[ORCHESTRATION_WS_METHODS.getTurnActivities]({
                  threadId: defaultThreadId,
                  turnId: TurnId.make("turn-1"),
                  ...accepts,
                });
                return [
                  ...items.flatMap((item) =>
                    item.kind === "snapshot"
                      ? item.snapshot.thread.activities
                      : item.kind === "event" && item.event.type === "thread.activity-appended"
                        ? [item.event.payload.activity]
                        : [],
                  ),
                  ...turn.activities,
                ].map((activity) => activity.payload);
              }),
            ),
          );

        assert.deepEqual(yield* received({ acceptsStoredPictures: true }), [
          stored,
          stored,
          stored,
        ]);
        assert.deepEqual(yield* received({}), [whole, whole, whole]);
        assert.deepEqual(yield* received({ acceptsPayloadRefs: true }), [whole, whole, whole]);

        const replayed = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.replayEvents]({ fromSequenceExclusive: 0 }),
          ),
        );
        assert.deepEqual(
          replayed.map((entry) =>
            entry.type === "thread.activity-appended" ? entry.payload.activity.payload : null,
          ),
          [whole],
        );

        // The app then loads the picture by its reference, here or through a link.
        const response = yield* HttpClient.get(`/attachments/${picture.ref.id}`, {
          headers: { cookie: yield* getAuthenticatedSessionCookieHeader() },
        });
        assert.equal(response.headers["content-type"], "image/png");
        assert.deepEqual(Buffer.from(yield* response.arrayBuffer), bytes);
        const read = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.attachmentsRead]({ attachmentId: picture.ref.id }),
          ),
        );
        assert.equal(read.mimeType, "image/png");
        assert.equal(read.base64, bytes.toString("base64"));
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("tells only the apps that know about removed pictures that one was removed", () =>
    Effect.gen(function* () {
      const removed: OrchestrationEvent = {
        ...makeThreadMessageEvent(11),
        type: "thread.message-picture-removed",
        payload: {
          threadId: defaultThreadId,
          messageId: MessageId.make("message-with-picture"),
          attachmentId: "picture-1",
          at: "2026-01-01T00:00:00.000Z",
        },
      };
      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            subscribeDomainEvents: Effect.succeed(Stream.make(removed, makeThreadMessageEvent(12))),
          },
          projectionSnapshotQuery: {
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 10 }),
            getThreadDetailById: () =>
              Effect.succeed(Option.some(makeDefaultOrchestrationReadModel().threads[0]!)),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const firstEvent = (accepts: { acceptsPictureRemovals?: true }) =>
        Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeThread]({
              threadId: defaultThreadId,
              ...accepts,
            }).pipe(
              Stream.take(2),
              Stream.runCollect,
              Effect.map((items) =>
                Array.from(items).flatMap((item) =>
                  item.kind === "event" ? [item.event.type] : [],
                ),
              ),
            ),
          ),
        );

      assert.deepEqual(yield* firstEvent({ acceptsPictureRemovals: true }), [
        "thread.message-picture-removed",
      ]);
      // One it can't read would end an older app's whole stream.
      assert.deepEqual(yield* firstEvent({}), ["thread.message-sent"]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("resumes threads that missed few events and snapshots ones that missed many", () =>
    Effect.gen(function* () {
      const replayedEvent = makeThreadMessageEvent(595);
      const readEventCursors: number[] = [];
      let threadDetailReads = 0;
      const threadDetail = makeDefaultOrchestrationReadModel().threads[0]!;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            // The thread missed one event since 590 or 99, however busy other
            // threads were; since 50 it missed more than a replay may carry.
            // Since 70 what is stored is a full activity window, which storage
            // maintenance may have trimmed from a longer run. Since 80 only the
            // tombstone of the deleted thread is left.
            readThreadEvents: (input) =>
              Effect.sync(() => {
                readEventCursors.push(input.fromSequenceExclusive);
                // Counted with no upper bound: a prune can keep events newer
                // than the snapshot boundary in place of older missed ones.
                assert.equal(input.toSequenceInclusive, Number.MAX_SAFE_INTEGER);
                // Since 95 one missed event plus one committed after the
                // snapshot boundary, which the live stream delivers instead.
                if (input.fromSequenceExclusive === 95) {
                  return [makeThreadMessageEvent(597), makeThreadMessageEvent(650)];
                }
                if (input.fromSequenceExclusive === 80) {
                  return [
                    {
                      ...makeThreadMessageEvent(599),
                      type: "thread.deleted",
                      payload: { threadId: defaultThreadId, deletedAt: "2026-01-01T00:00:00.000Z" },
                    } as OrchestrationEvent,
                  ];
                }
                if (input.fromSequenceExclusive === 50) {
                  return Array.from({ length: input.limit }, (_, index) =>
                    makeThreadMessageEvent(51 + index),
                  );
                }
                if (input.fromSequenceExclusive === 70) {
                  return Array.from({ length: MAX_THREAD_ACTIVITIES }, (_, index) =>
                    makeThreadActivityEvent(100 + index),
                  );
                }
                return [replayedEvent];
              }),
            subscribeDomainEvents: Effect.succeed(Stream.make(makeThreadMessageEvent(650))),
          },
          projectionSnapshotQuery: {
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 600 }),
            getTurnActivities: () => Effect.succeed([]),
            getThreadMessage: () => Effect.succeed(Option.none()),
            hasAssistantMessageForTurn: () => Effect.succeed(false),
            getThreadIngestionContext: () => Effect.succeed(Option.none()),
            listThreadsWithMove: () => Effect.succeed([]),
            isThreadWorkspacePathInUse: () => Effect.succeed(false),
            getThreadDetailById: () =>
              Effect.sync(() => {
                threadDetailReads += 1;
                return Option.some(threadDetail);
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const recentItems = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            fromSequenceExclusive: 590,
          }).pipe(Stream.take(1), Stream.runCollect),
        ),
      );
      assert.equal(recentItems[0]?.kind, "event");
      assert.equal(recentItems[0]?.kind === "event" ? recentItems[0].event.sequence : null, 595);
      assert.equal(threadDetailReads, 0);

      // 500 events were committed elsewhere since 99, but only one in this thread.
      const idleItems = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            fromSequenceExclusive: 99,
          }).pipe(Stream.take(1), Stream.runCollect),
        ),
      );
      assert.equal(idleItems[0]?.kind, "event");
      assert.equal(idleItems[0]?.kind === "event" ? idleItems[0].event.sequence : null, 595);
      assert.equal(threadDetailReads, 0);

      const staleItems = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            fromSequenceExclusive: 50,
          }).pipe(Stream.take(1), Stream.runCollect),
        ),
      );
      assert.equal(staleItems[0]?.kind, "snapshot");
      assert.equal(
        staleItems[0]?.kind === "snapshot" ? staleItems[0].snapshot.snapshotSequence : null,
        600,
      );
      const prunedItems = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            fromSequenceExclusive: 70,
          }).pipe(Stream.take(1), Stream.runCollect),
        ),
      );
      assert.equal(prunedItems[0]?.kind, "snapshot");

      const deletedItems = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            fromSequenceExclusive: 80,
          }).pipe(Stream.take(1), Stream.runCollect),
        ),
      );
      assert.equal(deletedItems[0]?.kind, "snapshot");
      const boundaryItems = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            fromSequenceExclusive: 95,
          }).pipe(Stream.runCollect),
        ),
      );
      assert.deepEqual(
        Array.from(boundaryItems, (item) => (item.kind === "event" ? item.event.sequence : null)),
        [597, 650],
      );
      assert.deepEqual(readEventCursors, [590, 99, 50, 70, 80, 95]);
      assert.equal(threadDetailReads, 3);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "follows a chat's snapshot with only the events after the sequence it was read at",
    () =>
      Effect.gen(function* () {
        let sequenceReads = 0;
        const events = yield* PubSub.unbounded<OrchestrationEvent>();
        const makeStreamingMessageEvent = (sequence: number) => {
          const event = makeThreadMessageEvent(sequence);
          return {
            ...event,
            payload: { ...event.payload, messageId: MessageId.make("reply"), streaming: true },
          };
        };
        const first = makeStreamingMessageEvent(12);
        const duringRead = [
          makeThreadMessageEvent(11),
          first,
          makeStreamingMessageEvent(13),
          makeThreadActivityEvent(14),
          makeStreamingMessageEvent(15),
          {
            ...makeThreadActivityEvent(16),
            type: "thread.workflow-run-recorded" as const,
            payload: {
              threadId: defaultThreadId,
              patch: { taskId: "task-1", status: "running" as const },
              createdAt: first.occurredAt,
            },
          },
          {
            ...makeThreadActivityEvent(17),
            type: "thread.turn-diff-summary-updated" as const,
            payload: {
              threadId: defaultThreadId,
              turnId: TurnId.make("turn-1"),
              files: [],
              updatedAt: first.occurredAt,
            },
          },
        ];
        yield* buildAppUnderTest({
          layers: {
            orchestrationEngine: {
              subscribeDomainEvents: Effect.map(PubSub.subscribe(events), (subscription) =>
                Stream.fromSubscription(subscription).pipe(Stream.take(duringRead.length)),
              ),
            },
            projectionSnapshotQuery: {
              getSnapshotSequence: () =>
                Effect.sync(() => {
                  sequenceReads += 1;
                  return { snapshotSequence: 10 };
                }),
              getThreadDetailSnapshot: () =>
                Effect.gen(function* () {
                  // The subscription must already be listening. Only the first
                  // part of this reply is visible to the snapshot transaction.
                  yield* PubSub.publishAll(events, duringRead);
                  return Option.some({
                    snapshotSequence: first.sequence,
                    thread: {
                      ...makeDefaultOrchestrationReadModel().threads[0]!,
                      messages: [{ ...first.payload, id: first.payload.messageId }],
                    },
                  });
                }),
            },
          },
        });

        const items = yield* Effect.scoped(
          withWsRpcClient(yield* getWsServerUrl("/ws"), (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeThread]({ threadId: defaultThreadId }).pipe(
              Stream.runCollect,
            ),
          ),
        );

        assert.deepEqual(
          Array.from(items, (item) =>
            item.kind === "snapshot"
              ? [item.snapshot.snapshotSequence, item.snapshot.thread.messages[0]?.text]
              : item.event.sequence,
          ),
          [[12, "message 12"], 13, 14, 15, 16, 17],
        );
        assert.equal(sequenceReads, 0, "opening without a cursor needs no separate sequence read");
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("answers a turn's steps with the read that may leave the server's thread", () =>
    Effect.gen(function* () {
      const { activity } = makeThreadActivityEvent(1).payload;
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            // The step it answers with says which read the handler asked for.
            getTurnActivities: (_input, options) =>
              Effect.succeed([
                {
                  ...activity,
                  summary: options?.offThread === true ? "off the thread" : "on the thread",
                },
              ]),
          },
        },
      });

      const reply = yield* Effect.scoped(
        withWsRpcClient(yield* getWsServerUrl("/ws"), (client) =>
          client[ORCHESTRATION_WS_METHODS.getTurnActivities]({
            threadId: defaultThreadId,
            turnId: TurnId.make("turn-1"),
          }),
        ),
      );

      assert.deepEqual(
        reply.activities.map((step) => step.summary),
        ["off the thread"],
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("enriches replayed project events with repository identity metadata", () =>
    Effect.gen(function* () {
      const repositoryIdentity = {
        canonicalKey: "github.com/t3tools/t3code",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "git@github.com:T3Tools/t3code.git",
        },
        displayName: "T3Tools/t3code",
        provider: "github",
        owner: "T3Tools",
        name: "t3code",
      };

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            readEvents: (_fromSequenceExclusive) =>
              Stream.make({
                sequence: 1,
                eventId: EventId.make("event-1"),
                aggregateKind: "project",
                aggregateId: defaultProjectId,
                occurredAt: "2026-04-05T00:00:00.000Z",
                commandId: null,
                causationEventId: null,
                correlationId: null,
                metadata: {},
                type: "project.created",
                payload: {
                  projectId: defaultProjectId,
                  kind: "workspace" as const,
                  title: "Default Project",
                  workspaceRoot: "/tmp/default-project",
                  defaultModelSelection,
                  scripts: [],
                  createdAt: "2026-04-05T00:00:00.000Z",
                  updatedAt: "2026-04-05T00:00:00.000Z",
                },
              } satisfies Extract<OrchestrationEvent, { type: "project.created" }>),
          },
          repositoryIdentityResolver: {
            resolve: () => Effect.succeed(repositoryIdentity),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const replayResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.replayEvents]({
            fromSequenceExclusive: 0,
          }),
        ),
      );

      const replayedEvent = replayResult[0];
      assert.equal(replayedEvent?.type, "project.created");
      assert.deepEqual(
        replayedEvent && replayedEvent.type === "project.created"
          ? replayedEvent.payload.repositoryIdentity
          : null,
        repositoryIdentity,
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("rechecks a thread action before closing only the approved session", () =>
    Effect.gen(function* () {
      const target = ThreadId.make("review-target");
      const child = ThreadId.make("saved-child");
      const turnId = TurnId.make("review-turn");
      const activityId = EventId.make("proposal");
      const now = "2026-01-01T00:00:00.000Z";
      const effects: string[] = [];
      let action: "archive" | "unarchive" | "delete" = "archive";
      let archivedAt: string | null = null;
      let childArchivedAt: string | null = now;
      let held = false;
      let busy = true;
      let waiting = false;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "thread.action.respond") {
                  assert.equal(held, command.action === "archive" || command.action === "delete");
                  if (command.commandId === "replayed") return { sequence: 1, replayed: true };
                }
                effects.push(command.type);
                return { sequence: effects.length };
              }),
          },
          projectionSnapshotQuery: {
            listThreadShells: ({ threadIds, includeArchived }) =>
              Effect.succeed(
                [
                  makeDefaultOrchestrationThreadShell({
                    id: target,
                    archivedAt,
                    hasPendingUserInput: waiting,
                  }),
                  makeDefaultOrchestrationThreadShell({ id: child, archivedAt: childArchivedAt }),
                ].filter(
                  (shell) =>
                    threadIds?.includes(shell.id) && (shell.archivedAt === null || includeArchived),
                ),
              ),
            getThreadShellById: (id) =>
              Effect.succeed(
                id === target && archivedAt !== null
                  ? Option.none()
                  : Option.some(
                      makeDefaultOrchestrationThreadShell({
                        id,
                        archivedAt: id === target ? archivedAt : null,
                        latestTurn: {
                          turnId,
                          state: "completed",
                          requestedAt: now,
                          startedAt: now,
                          completedAt: now,
                          assistantMessageId: MessageId.make("answer"),
                        },
                        hasPendingUserInput: waiting && id === target,
                        session: {
                          threadId: id,
                          status: "ready",
                          providerName: "codex",
                          runtimeMode: "full-access",
                          activeTurnId: null,
                          lastError: null,
                          updatedAt: now,
                        },
                      }),
                    ),
              ),
            getTurnActivities: () =>
              Effect.succeed([
                {
                  id: activityId,
                  turnId,
                  createdAt: now,
                  tone: "info",
                  kind: "thread.action-requested",
                  summary: "Review the target",
                  payload: {
                    targetThreadId: target,
                    targetTitle: "Test",
                    projectTitle: "Example",
                    action,
                    ...(action === "delete" ? { targetArchivedAt: now } : {}),
                    guard: "recorded",
                    children:
                      action === "archive"
                        ? [{ threadId: child, title: "Saved", archived: true }]
                        : [],
                  },
                },
              ]),
          },
          terminalManager: {
            reserveForThreadAction: (ids, deletion) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  assert.equal(held, false);
                  assert.deepEqual(ids, new Set([target]));
                  assert.equal(deletion?.threadId, action === "delete" ? target : undefined);
                  held = !busy;
                  return held;
                }),
                () =>
                  Effect.sync(() => {
                    held = false;
                  }),
              ),
            close: ({ threadId }) =>
              Effect.sync(() => {
                assert.equal(held, true);
                effects.push("closed " + threadId);
              }),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const decision = (choice: "archive" | "unarchive" | "delete" | "dismiss", id: string) => ({
        type: "thread.action.respond" as const,
        threadId: target,
        sourceThreadId: defaultThreadId,
        commandId: CommandId.make(id),
        activityId,
        action: choice,
      });
      const send = (
        choice: "archive" | "unarchive" | "delete" | "dismiss",
        id: string,
        url = wsUrl,
      ) =>
        Effect.scoped(
          withWsRpcClient(url, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand](decision(choice, id)),
          ),
        );

      const cookie = yield* getAuthenticatedSessionCookieHeader();
      const raw = yield* HttpClient.post("/api/orchestration/dispatch", {
        headers: { cookie, "content-type": "application/json" },
        body: HttpBody.text(JSON.stringify(decision("delete", "raw")), "application/json"),
      });
      assert.equal(raw.status, 403);
      const pairing = yield* HttpClient.post("/api/auth/pairing-token", { headers: { cookie } });
      const { credential } = (yield* pairing.json) as { credential: string };
      const localBrowser = yield* getWsServerUrl("/ws", { credential });
      for (const choice of ["archive", "unarchive", "delete"] as const) {
        const rejected = yield* Effect.flip(send(choice, "local-" + choice, localBrowser));
        assert.match(rejected.message, /desktop app/);
      }
      assert.deepEqual(effects, []);
      yield* send("dismiss", "decline", localBrowser);
      assert.deepEqual(effects, ["thread.action.respond"]);
      effects.length = 0;

      // The terminal started working, then a question appeared while the card was open.
      const terminalError = yield* Effect.flip(send("archive", "terminal"));
      assert.match(terminalError.message, /terminals/);
      busy = false;
      waiting = true;
      const waitError = yield* Effect.flip(send("archive", "question"));
      assert.match(waitError.message, /pending/);
      waiting = false;
      const mismatch = yield* Effect.flip(send("unarchive", "wrong-action"));
      assert.match(mismatch.message, /no longer current/);
      childArchivedAt = null;
      const changedChild = yield* Effect.flip(send("archive", "child-restored"));
      assert.match(changedChild.message, /no longer current/);
      childArchivedAt = now;
      const replayed = yield* Effect.flip(send("archive", "replayed"));
      assert.match(replayed.message, /no longer current/);
      assert.equal(held, false);
      assert.deepEqual(effects, []);
      yield* send("archive", "ok");
      assert.equal(held, false);
      assert.deepEqual(effects, [
        "thread.action.respond",
        "thread.session.stop",
        "closed " + target,
      ]);
      // Neither restoring nor dismissing has any runtime cleanup.
      action = "unarchive";
      effects.length = 0;
      yield* send("unarchive", "bring-back");
      yield* send("dismiss", "leave-alone");
      assert.deepEqual(effects, ["thread.action.respond", "thread.action.respond"]);
      // An archived target still needs its original timestamp, an idle terminal
      // and no pending question. Deletion cleanup belongs to the event reactor.
      action = "delete";
      effects.length = 0;
      const restored = yield* Effect.flip(send("delete", "already-restored"));
      assert.match(restored.message, /no longer current/);
      archivedAt = now;
      busy = true;
      const working = yield* Effect.flip(send("delete", "busy-archive"));
      assert.match(working.message, /terminals/);
      busy = false;
      waiting = true;
      const pending = yield* Effect.flip(send("delete", "waiting-archive"));
      assert.match(pending.message, /pending/);
      waiting = false;
      assert.deepEqual(effects, []);
      yield* send("delete", "confirmed");
      assert.deepEqual(effects, ["thread.action.respond"]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("stops the provider session and closes thread terminals after archive", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-archive");
      const effects: string[] = [];
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const now = "2026-01-01T00:00:00.000Z";

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            close: (input) =>
              Effect.sync(() => {
                effects.push(`terminal.close:${input.threadId}`);
              }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                effects.push(`dispatch:${command.type}`);
                return { sequence: dispatchedCommands.length };
              }),
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.succeed(
                Option.some(
                  makeDefaultOrchestrationThreadShell({
                    id: threadId,
                    updatedAt: now,
                    session: {
                      threadId,
                      status: "ready",
                      providerName: "claudeAgent",
                      runtimeMode: "full-access",
                      activeTurnId: null,
                      lastError: null,
                      updatedAt: now,
                    },
                  }),
                ),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.archive",
            commandId: CommandId.make("cmd-thread-archive"),
            threadId,
          }),
        ),
      );

      assert.equal(dispatchResult.sequence, 1);
      assert.deepEqual(effects, [
        "dispatch:thread.archive",
        "dispatch:thread.session.stop",
        `terminal.close:${threadId}`,
      ]);
      const sessionStopCommand = dispatchedCommands[1];
      assert.equal(sessionStopCommand?.type, "thread.session.stop");
      if (sessionStopCommand?.type === "thread.session.stop") {
        assert.equal(sessionStopCommand.threadId, threadId);
      }
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("checks session status before archiving removes the thread from active lookups", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-archive-precheck");
      const effects: string[] = [];
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const now = "2026-01-01T00:00:00.000Z";
      let archived = false;

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            close: (input) =>
              Effect.sync(() => {
                effects.push(`terminal.close:${input.threadId}`);
              }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                effects.push(`dispatch:${command.type}`);
                if (command.type === "thread.archive") {
                  archived = true;
                }
                return { sequence: dispatchedCommands.length };
              }),
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.sync(() => {
                effects.push(`query:thread-shell:${archived ? "archived" : "active"}`);
                return archived
                  ? Option.none()
                  : Option.some(
                      makeDefaultOrchestrationThreadShell({
                        id: threadId,
                        updatedAt: now,
                        session: {
                          threadId,
                          status: "ready",
                          providerName: "claudeAgent",
                          runtimeMode: "full-access",
                          activeTurnId: null,
                          lastError: null,
                          updatedAt: now,
                        },
                      }),
                    );
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.archive",
            commandId: CommandId.make("cmd-thread-archive-precheck"),
            threadId,
          }),
        ),
      );

      assert.equal(dispatchResult.sequence, 1);
      assert.deepEqual(effects, [
        "query:thread-shell:active",
        "dispatch:thread.archive",
        "dispatch:thread.session.stop",
        `terminal.close:${threadId}`,
      ]);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.archive", "thread.session.stop"],
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("archives without dispatching session stop when the thread has no session", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-archive-no-session");
      const effects: string[] = [];
      const dispatchedCommands: Array<OrchestrationCommand> = [];

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            close: (input) =>
              Effect.sync(() => {
                effects.push(`terminal.close:${input.threadId}`);
              }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                effects.push(`dispatch:${command.type}`);
                return { sequence: dispatchedCommands.length };
              }),
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.succeed(
                Option.some(makeDefaultOrchestrationThreadShell({ id: threadId, session: null })),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.archive",
            commandId: CommandId.make("cmd-thread-archive-no-session"),
            threadId,
          }),
        ),
      );

      assert.equal(dispatchResult.sequence, 1);
      assert.deepEqual(effects, ["dispatch:thread.archive", `terminal.close:${threadId}`]);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.archive"],
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect.each([
    { otherAgents: "nothing", tasks: undefined, stops: [] },
    {
      otherAgents: "a command",
      tasks: [{ kind: "command" as const, participantId: null }],
      stops: ["thread.session.stop"],
    },
  ])(
    "archives a thread whose session is already stopped, another agent having left $otherAgents running",
    ({ tasks, stops }) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-archive-stopped-session");
        const effects: string[] = [];
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        const now = "2026-01-01T00:00:00.000Z";

        yield* buildAppUnderTest({
          layers: {
            terminalManager: {
              close: (input) =>
                Effect.sync(() => {
                  effects.push(`terminal.close:${input.threadId}`);
                }),
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  effects.push(`dispatch:${command.type}`);
                  return { sequence: dispatchedCommands.length };
                }),
            },
            projectionSnapshotQuery: {
              getThreadShellById: () =>
                Effect.succeed(
                  Option.some(
                    makeDefaultOrchestrationThreadShell({
                      id: threadId,
                      updatedAt: now,
                      session: {
                        threadId,
                        status: "stopped",
                        providerName: "claudeAgent",
                        runtimeMode: "full-access",
                        activeTurnId: null,
                        lastError: null,
                        ...(tasks !== undefined ? { otherAgentsLeftRunningTasks: tasks } : {}),
                        updatedAt: now,
                      },
                    }),
                  ),
                ),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const dispatchResult = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.archive",
              commandId: CommandId.make("cmd-thread-archive-stopped-session"),
              threadId,
            }),
          ),
        );

        assert.equal(dispatchResult.sequence, 1);
        assert.deepEqual(effects, [
          "dispatch:thread.archive",
          ...stops.map((type) => `dispatch:${type}`),
          `terminal.close:${threadId}`,
        ]);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          ["thread.archive", ...stops],
        );
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("archives and still closes terminals when session stop fails", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-archive-stop-failure");
      const effects: string[] = [];
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const now = "2026-01-01T00:00:00.000Z";

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            close: (input) =>
              Effect.sync(() => {
                effects.push(`terminal.close:${input.threadId}`);
              }),
          },
          orchestrationEngine: {
            dispatch: (command) => {
              dispatchedCommands.push(command);
              effects.push(`dispatch:${command.type}`);
              if (command.type === "thread.session.stop") {
                return Effect.fail(
                  new OrchestrationListenerCallbackError({
                    listener: "domain-event",
                    detail: "simulated archive stop failure",
                  }),
                );
              }
              return Effect.succeed({ sequence: dispatchedCommands.length });
            },
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.succeed(
                Option.some(
                  makeDefaultOrchestrationThreadShell({
                    id: threadId,
                    updatedAt: now,
                    session: {
                      threadId,
                      status: "ready",
                      providerName: "claudeAgent",
                      runtimeMode: "full-access",
                      activeTurnId: null,
                      lastError: null,
                      updatedAt: now,
                    },
                  }),
                ),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.archive",
            commandId: CommandId.make("cmd-thread-archive-stop-failure"),
            threadId,
          }),
        ),
      );

      assert.equal(dispatchResult.sequence, 1);
      assert.deepEqual(effects, [
        "dispatch:thread.archive",
        "dispatch:thread.session.stop",
        `terminal.close:${threadId}`,
      ]);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.archive", "thread.session.stop"],
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("archives and still closes terminals when session stop defects", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-archive-stop-defect");
      const effects: string[] = [];
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const now = "2026-01-01T00:00:00.000Z";

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            close: (input) =>
              Effect.sync(() => {
                effects.push(`terminal.close:${input.threadId}`);
              }),
          },
          orchestrationEngine: {
            dispatch: (command) => {
              dispatchedCommands.push(command);
              effects.push(`dispatch:${command.type}`);
              if (command.type === "thread.session.stop") {
                return Effect.die(new Error("simulated archive stop defect"));
              }
              return Effect.succeed({ sequence: dispatchedCommands.length });
            },
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.succeed(
                Option.some(
                  makeDefaultOrchestrationThreadShell({
                    id: threadId,
                    updatedAt: now,
                    session: {
                      threadId,
                      status: "ready",
                      providerName: "claudeAgent",
                      runtimeMode: "full-access",
                      activeTurnId: null,
                      lastError: null,
                      updatedAt: now,
                    },
                  }),
                ),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.archive",
            commandId: CommandId.make("cmd-thread-archive-stop-defect"),
            threadId,
          }),
        ),
      );

      assert.equal(dispatchResult.sequence, 1);
      assert.deepEqual(effects, [
        "dispatch:thread.archive",
        "dispatch:thread.session.stop",
        `terminal.close:${threadId}`,
      ]);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.archive", "thread.session.stop"],
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("cleans up every thread an archive took with it, not only the one named", () =>
    Effect.gen(function* () {
      const parentId = ThreadId.make("thread-archive-parent");
      const liveChildId = ThreadId.make("thread-archive-live-child");
      const idleChildId = ThreadId.make("thread-archive-idle-child");
      const archiveCommandId = CommandId.make("cmd-thread-archive-family");
      const effects: string[] = [];
      const now = "2026-01-01T00:00:00.000Z";
      // What the archive wrote (the decider took two settled children with
      // it), between another command's events.
      const archived = (sequence: number, threadId: ThreadId, commandId: CommandId) =>
        ({
          sequence,
          eventId: EventId.make(`event-${sequence}`),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: now,
          commandId,
          causationEventId: null,
          correlationId: commandId,
          metadata: {},
          type: "thread.archived",
          payload: { threadId, archivedAt: now, updatedAt: now },
        }) as unknown as OrchestrationEvent;
      const log = [
        archived(11, ThreadId.make("thread-elsewhere"), CommandId.make("cmd-other")),
        archived(12, liveChildId, archiveCommandId),
        archived(13, idleChildId, archiveCommandId),
        archived(14, parentId, archiveCommandId),
      ];

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            close: (input) =>
              Effect.sync(() => {
                effects.push(`terminal.close:${input.threadId}`);
              }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                effects.push(
                  `dispatch:${command.type}:${"threadId" in command ? command.threadId : ""}`,
                );
                return { sequence: command.type === "thread.archive" ? 14 : 15 };
              }),
            readEvents: (fromSequenceExclusive) =>
              Stream.fromIterable(log.filter((event) => event.sequence > fromSequenceExclusive)),
          },
          providerService: {
            listSessions: () =>
              Effect.succeed([
                {
                  provider: ProviderDriverKind.make("codex"),
                  status: "ready",
                  runtimeMode: "full-access",
                  threadId: liveChildId,
                  createdAt: now,
                  updatedAt: now,
                },
              ]),
          },
          projectionSnapshotQuery: {
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 10 }),
            getThreadShellById: () =>
              Effect.succeed(
                Option.some(
                  makeDefaultOrchestrationThreadShell({
                    id: parentId,
                    updatedAt: now,
                    session: {
                      threadId: parentId,
                      status: "ready",
                      providerName: "claudeAgent",
                      runtimeMode: "full-access",
                      activeTurnId: null,
                      lastError: null,
                      updatedAt: now,
                    },
                  }),
                ),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.archive",
            commandId: archiveCommandId,
            threadId: parentId,
          }),
        ),
      );

      assert.deepEqual(effects, [
        `dispatch:thread.archive:${parentId}`,
        `dispatch:thread.session.stop:${parentId}`,
        `terminal.close:${parentId}`,
        // Only the child with a live runtime has a session to stop.
        `dispatch:thread.session.stop:${liveChildId}`,
        `terminal.close:${liveChildId}`,
        `terminal.close:${idleChildId}`,
      ]);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  /** A project whose setup script runs on every new worktree. */
  const withSetupScript = {
    getProjectShellById: () =>
      Effect.succeed(
        Option.some({
          scripts: [
            {
              id: "setup",
              name: "Setup",
              command: "bun install",
              icon: "configure",
              runOnWorktreeCreate: true,
            },
          ],
        } as never),
      ),
  } satisfies Partial<ProjectionSnapshotQueryShape>;

  it.effect(
    "makes a first send's thread once its worktree is cut, with its agents, setup claim and first turn in one start",
    () =>
      Effect.gen(function* () {
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        const refreshStatus = vi.fn((_: string) =>
          Effect.succeed({
            isRepo: true,
            hasPrimaryRemote: true,
            isDefaultRef: false,
            refName: "threadlines/bootstrap-refName",
            hasWorkingTreeChanges: false,
            workingTree: {
              files: [],
              insertions: 0,
              deletions: 0,
            },
            hasUpstream: true,
            aheadCount: 0,
            behindCount: 0,
            pr: null,
          }),
        );
        const createWorktree = vi.fn(
          (_: Parameters<GitVcsDriver.GitVcsDriverShape["createWorktree"]>[0]) =>
            Effect.succeed({
              worktree: {
                refName: "threadlines/bootstrap-refName",
                path: "/tmp/bootstrap-worktree",
              },
            }),
        );
        const runForThread = vi.fn(
          (_: Parameters<ProjectSetupScriptRunnerShape["runForThread"]>[0]) =>
            Effect.succeed({
              status: "started" as const,
              scriptId: "setup",
              scriptName: "Setup",
              terminalId: "setup-setup",
              cwd: "/tmp/bootstrap-worktree",
            }),
        );

        yield* buildAppUnderTest({
          layers: {
            gitVcsDriver: {
              createWorktree,
              resolveFreshWorktreeBase: (input) =>
                Effect.succeed({ refName: input.branch, isRemote: false }),
            },
            vcsStatusBroadcaster: {
              refreshStatus,
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  return { sequence: dispatchedCommands.length };
                }),
              readEvents: () => Stream.empty,
            },
            projectSetupScriptRunner: {
              runForThread,
            },
            projectionSnapshotQuery: withSetupScript,
          },
        });

        const createdAt = "2026-01-01T00:00:00.000Z";
        const wsUrl = yield* getWsServerUrl("/ws");
        const response = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-bootstrap-turn-start"),
              threadId: ThreadId.make("thread-bootstrap"),
              message: {
                messageId: MessageId.make("msg-bootstrap"),
                role: "user",
                text: "hello",
                attachments: [],
              },
              modelSelection: defaultModelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              bootstrap: {
                createThread: {
                  projectId: defaultProjectId,
                  title: "Bootstrap Thread",
                  modelSelection: defaultModelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: "main",
                  worktreePath: null,
                  // Set up as a room before its first message.
                  participants: [bootstrapAgent],
                  agentRole: "Builder",
                  createdAt,
                },
                prepareWorktree: {
                  projectCwd: "/tmp/project",
                  baseBranch: "main",
                  branch: "threadlines/bootstrap-refName",
                },
                runSetupScript: true,
              },
              composer: "typed",
              createdAt,
            }),
          ),
        );

        // The start's receipt is the client's command's.
        assert.equal(response.sequence, 1);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          ["thread.start", "thread.activity.append"],
        );
        const start = dispatchedCommands[0];
        assertTrue(start?.type === "thread.start");
        if (start?.type === "thread.start") {
          assert.equal(start.commandId, CommandId.make("cmd-bootstrap-turn-start"));
          // The thread is made with its agents and its worktree.
          assert.deepEqual(start.create?.participants, [bootstrapAgent]);
          assert.equal(start.create?.agentRole, "Builder");
          assert.equal(start.create?.branch, "threadlines/bootstrap-refName");
          assert.equal(start.create?.worktreePath, "/tmp/bootstrap-worktree");
          assert.equal(start.setupScriptClaim?.kind, "setup-script.requested");
          assertTrue(start.first.type === "thread.turn.start");
          assert.equal(start.first.bootstrap, undefined);
          // The first message of a new thread is the user's own too.
          if (start.first.type === "thread.turn.start") {
            assert.equal(start.first.composer, "typed");
          }
        }
        assert.deepEqual(createWorktree.mock.calls[0]?.[0], {
          cwd: "/tmp/project",
          projectId: defaultProjectId,
          refName: "main",
          newRefName: firstSendWorktreeBranch("cmd-bootstrap-turn-start"),
          path: null,
        });
        assert.deepEqual(runForThread.mock.calls[0]?.[0], {
          threadId: ThreadId.make("thread-bootstrap"),
          projectId: defaultProjectId,
          projectCwd: "/tmp/project",
          worktreePath: "/tmp/bootstrap-worktree",
        });
        assert.deepEqual(refreshStatus.mock.calls[0]?.[0], "/tmp/bootstrap-worktree");
        const started = dispatchedCommands[1];
        assertTrue(
          started?.type === "thread.activity.append" &&
            started.activity.kind === "setup-script.started",
        );
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("passes on what the client says the user typed, and claims nothing for it", () =>
    Effect.gen(function* () {
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              }),
            readEvents: () => Stream.empty,
          },
        },
      });

      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-composer");
      const message = (id: string) => ({
        messageId: MessageId.make(id),
        role: "user" as const,
        text: "ultracode the refactor",
        attachments: [],
      });
      const turnStart = (id: string, composer?: "typed" | "plain") => ({
        type: "thread.turn.start" as const,
        commandId: CommandId.make(`cmd-${id}`),
        threadId,
        message: message(`message-${id}`),
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        ...(composer ? { composer } : {}),
        createdAt,
      });
      const followUp = (id: string, composer?: "typed" | "plain") => ({
        type: "thread.follow-up.submit" as const,
        commandId: CommandId.make(`cmd-${id}`),
        threadId,
        turnId: TurnId.make("turn-composer"),
        message: message(`message-${id}`),
        ...(composer ? { composer } : {}),
        createdAt,
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            for (const command of [
              turnStart("typed", "typed"),
              turnStart("plain", "plain"),
              // A plan the user chose to implement: not their words.
              turnStart("unmarked"),
              followUp("follow-up-plain", "plain"),
              followUp("follow-up-unmarked"),
            ]) {
              yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](command);
            }
          }),
        ),
      );

      assert.deepEqual(
        dispatchedCommands.map((command) => [
          command.type,
          "composer" in command ? command.composer : undefined,
        ]),
        [
          ["thread.turn.start", "typed"],
          ["thread.turn.start", "plain"],
          ["thread.turn.start", undefined],
          ["thread.follow-up.submit", "plain"],
          ["thread.follow-up.submit", undefined],
        ],
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("captures one checkout diff for a user review with multiple reviewers", () =>
    Effect.gen(function* () {
      const createdAt = "2026-01-01T00:00:00.000Z";
      const snapshotModel = { instanceId: ProviderInstanceId.make("cursor"), model: "composer" };
      const thread = {
        ...makeDefaultOrchestrationReadModel().threads[0]!,
        effectiveCwd: "/room/checkout",
        participants: [
          { ...bootstrapAgent, modelSelection: snapshotModel, joinedAt: createdAt, leftAt: null },
        ],
      };
      const codex = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-04-11T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      } as const;
      const cursor = {
        ...codex,
        instanceId: snapshotModel.instanceId,
        driver: ProviderDriverKind.make("cursor"),
      };
      let supportsSnapshot = false;
      let probePending = false;
      const commands: Array<OrchestrationCommand> = [];
      const captures: string[] = [];
      const diff = "diff --git a/retry.ts b/retry.ts\n+const backoff = 2;";
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getThreadDetailById: () => Effect.succeed(Option.some(thread)),
            getProjectShellById: () => Effect.succeed(Option.none()),
          },
          providerRegistry: {
            getProviders: Effect.sync(() => [
              probePending
                ? {
                    ...codex,
                    installed: false,
                    status: "warning" as const,
                    statusReason: "provider_probe_pending" as const,
                    auth: { status: "unknown" as const },
                  }
                : codex,
              supportsSnapshot ? { ...cursor, roomReviewAccess: "snapshot" as const } : cursor,
            ]),
          },
          gitVcsDriver: {
            execute: () =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "a".repeat(40) + "\n",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
            workingTreeDiff: ({ cwd }) =>
              Effect.sync(() => {
                captures.push(cwd);
                return { diff };
              }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
            readEvents: () => Stream.empty,
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const commandId = CommandId.make("cmd-review");
      const start = Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.review.start",
            commandId,
            threadId: thread.id,
            createdAt,
            request: "Review the retry logic.",
            reviewers: [
              {
                participantId: null,
                modelSelection: defaultModelSelection,
                messageId: MessageId.make("question-1"),
                sideTurnId: SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f71"),
              },
              {
                participantId: bootstrapAgent.id,
                modelSelection: snapshotModel,
                messageId: MessageId.make("question-2"),
                sideTurnId: SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f72"),
              },
            ],
          }),
        ),
      );
      // A provider without isolated reviews must not start the rest of the batch.
      const refusal = yield* Effect.flip(start);
      assert.match(refusal.message, /cannot review independently/);
      assert.deepEqual(captures, []);
      assert.strictEqual(commands.length, 0);
      supportsSnapshot = true;
      probePending = true;
      yield* start;
      assert.deepEqual(captures, [thread.effectiveCwd]);
      assert.strictEqual(commands.length, 1);
      const [command] = commands;
      assert.ok(command?.type === "thread.review.start");
      assert.strictEqual(command.reviewInput.diff, diff);
      assert.strictEqual(command.reviewInput.batchId, commandId);
      assert.strictEqual(command.reviewers.length, 2);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "stamps a message with the device its connection signed in as, never one it claims",
    () =>
      Effect.gen(function* () {
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        yield* buildAppUnderTest({
          config: { host: "0.0.0.0" },
          layers: {
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  return { sequence: dispatchedCommands.length };
                }),
              readEvents: () => Stream.empty,
            },
          },
        });

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: HttpBody.text(JSON.stringify({ label: "Julius iPhone" }), "application/json"),
        });
        const pairing = (yield* pairingResponse.json) as { readonly credential: string };
        const phoneBootstrap = yield* bootstrapBrowserSession(pairing.credential, {
          headers: {
            "user-agent":
              "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
          },
        });
        const phoneCookie = phoneBootstrap.cookie?.split(";")[0] ?? "";

        const createdAt = "2026-01-01T00:00:00.000Z";
        const threadId = ThreadId.make("thread-sent-from");
        const message = (id: string) => ({
          messageId: MessageId.make(`message-${id}`),
          role: "user" as const,
          text: "how is it going?",
          attachments: [],
        });
        // What a client might try to say about itself: dropped.
        const claimed = { sentFrom: { kind: "phone", name: "Not a phone" } };
        const baseUrl = yield* getWsServerUrl("/ws", { authenticated: false });
        const dispatchAs = (cookie: string, commands: ReadonlyArray<unknown>) =>
          Effect.scoped(
            withWsRpcClient(appendSessionCookieToWsUrl(baseUrl, cookie), (client) =>
              Effect.forEach(
                commands,
                (command) =>
                  client[ORCHESTRATION_WS_METHODS.dispatchCommand](
                    command as ClientOrchestrationCommand,
                  ),
                { discard: true },
              ),
            ),
          );

        yield* dispatchAs(ownerCookie, [
          {
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-desk-start"),
            threadId,
            message: message("desk-start"),
            runtimeMode: "full-access",
            interactionMode: "default",
            ...claimed,
            createdAt,
          },
        ]);
        yield* dispatchAs(phoneCookie, [
          {
            type: "thread.follow-up.submit",
            commandId: CommandId.make("cmd-phone-steer"),
            threadId,
            turnId: TurnId.make("turn-sent-from"),
            message: message("phone-steer"),
            createdAt,
          },
          {
            type: "thread.side-turn.start",
            commandId: CommandId.make("cmd-phone-side"),
            threadId,
            sideTurnId: SideTurnId.make("side-sent-from"),
            participantId: null,
            message: { messageId: MessageId.make("message-phone-side"), role: "user", text: "?" },
            createdAt,
          },
          // An answer to the agent's question, sent back as a message.
          {
            type: "thread.user-input.respond",
            commandId: CommandId.make("cmd-phone-answer"),
            threadId,
            requestId: ApprovalRequestId.make("request-sent-from"),
            answers: { scope: "Just the docs" },
            createdAt,
          },
          // Writes no message: nothing to stamp.
          {
            type: "thread.turn.interrupt",
            commandId: CommandId.make("cmd-phone-stop"),
            threadId,
            createdAt,
          },
        ]);

        const phone = { kind: "phone", name: "Julius iPhone", os: "iOS" };
        assert.deepEqual(
          dispatchedCommands.map((command): [string, unknown] => [
            command.type,
            "sentFrom" in command ? command.sentFrom : undefined,
          ]),
          [
            // The test client's user agent is no browser: a computer with no name,
            // signed in with the desktop's own credential, so this computer.
            ["thread.turn.start", { kind: "computer", place: "here" }],
            ["thread.follow-up.submit", phone],
            ["thread.side-turn.start", phone],
            ["thread.user-input.respond", phone],
            ["thread.turn.interrupt", undefined],
          ],
        );
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("moves a thread's browser to the desktop socket that sends a chat message", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            dispatch: () => Effect.succeed({ sequence: 1 }),
            readEvents: () => Stream.empty,
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const threadId = ThreadId.make("thread-browser-message-handoff");
      const createdAt = "2026-01-01T00:00:00.000Z";

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (macClient) =>
          withWsRpcClient(wsUrl, (windowsClient) =>
            Effect.gen(function* () {
              const macStream = macClient[WS_METHODS.previewAutomationConnectClient]({
                hostId: "client:mac",
                operations: ["tabs", "snapshot"],
                features: ["cancel"],
                machineLocal: true,
              });
              const windowsStream = windowsClient[WS_METHODS.previewAutomationConnectClient]({
                hostId: "client:windows",
                operations: ["tabs", "snapshot"],
                features: ["cancel", "loopbackTunnel"],
                machineLocal: false,
              });

              const macFiber = yield* Stream.runDrain(macStream).pipe(Effect.forkScoped);
              const windowsRelease = yield* Stream.runHead(windowsStream).pipe(Effect.forkScoped);
              yield* Effect.yieldNow;

              // Ensure both subscriptions have reached the server, then claim on Windows.
              yield* windowsClient[WS_METHODS.previewAutomationClaim]({
                hostId: "client:windows",
                threadId,
                idleMs: 0,
              });
              yield* macClient[WS_METHODS.previewAutomationActive]({
                hostId: "client:mac",
                idleMs: 0,
              });

              // Sending a user message from the Mac socket hands the browser back immediately.
              yield* macClient[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.start",
                commandId: CommandId.make("cmd-mac-handoff"),
                threadId,
                message: {
                  messageId: MessageId.make("msg-mac-handoff"),
                  role: "user",
                  text: "open that tab here on the mac",
                  attachments: [],
                },
                runtimeMode: "approval-required",
                interactionMode: "default",
                createdAt,
              });

              const released = yield* Fiber.join(windowsRelease);
              assert.isTrue(Option.isSome(released));
              assert.deepEqual(Option.getOrUndefined(released), {
                _tag: "release",
                threadId,
              });
              yield* Fiber.interrupt(macFiber);
            }),
          ),
        ),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "stamps a browser paired through the relay as a computer, and no sign-in a script made",
    () =>
      Effect.gen(function* () {
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        const { sessions } = yield* buildAppUnderTest({
          config: { host: "0.0.0.0" },
          layers: {
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  return { sequence: dispatchedCommands.length };
                }),
              readEvents: () => Stream.empty,
            },
          },
        });
        const baseUrl = yield* getWsServerUrl("/ws", { authenticated: false });
        const withToken = (client: Parameters<typeof sessions.issue>[0]) =>
          sessions.issue(client).pipe(
            Effect.flatMap((issued) => sessions.issueWebSocketToken(issued.sessionId)),
            Effect.map(({ token }) => `${baseUrl}?wsToken=${encodeURIComponent(token)}`),
          );
        // As RelayHost signs in a browser whose pairing the user approved.
        const relayBrowserUrl = yield* withToken({
          subject: RELAY_DEVICE_SESSION_SUBJECT,
          method: "bearer-session-token",
          role: "client",
          client: { label: "Chrome on macOS", deviceType: "unknown", os: "macOS" },
        });
        // As `threadlines auth session issue` makes a token for a script or an agent.
        const cliTokenUrl = yield* withToken({
          subject: "cli-issued-session",
          method: "bearer-session-token",
          role: "owner",
          client: { label: "deploy", deviceType: "bot" },
        });
        // A pairing link spent from curl.
        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: HttpBody.text("{}", "application/json"),
        });
        const pairing = (yield* pairingResponse.json) as { readonly credential: string };
        const curlBootstrap = yield* bootstrapBrowserSession(pairing.credential, {
          headers: { "user-agent": "curl/8.7.1" },
        });
        const curlUrl = appendSessionCookieToWsUrl(
          baseUrl,
          curlBootstrap.cookie?.split(";")[0] ?? "",
        );

        for (const [index, url] of [relayBrowserUrl, cliTokenUrl, curlUrl].entries()) {
          yield* Effect.scoped(
            withWsRpcClient(url, (client) =>
              client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.start",
                commandId: CommandId.make(`cmd-signed-in-${index}`),
                threadId: ThreadId.make("thread-signed-in"),
                message: {
                  messageId: MessageId.make(`message-signed-in-${index}`),
                  role: "user",
                  text: "Carry on",
                  attachments: [],
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                createdAt: "2026-01-01T00:00:00.000Z",
              }),
            ),
          );
        }

        assert.deepEqual(
          dispatchedCommands.map((command) =>
            "sentFrom" in command ? command.sentFrom : undefined,
          ),
          [
            { kind: "computer", name: "Chrome on macOS", os: "macOS", place: "elsewhere" },
            undefined,
            undefined,
          ],
        );
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("stamps a phone's messages with the name it was just given, without reconnecting", () =>
    Effect.gen(function* () {
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      yield* buildAppUnderTest({
        config: { host: "0.0.0.0" },
        layers: {
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              }),
            readEvents: () => Stream.empty,
          },
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: HttpBody.text(JSON.stringify({ label: "iPhone" }), "application/json"),
      });
      const pairing = (yield* pairingResponse.json) as { readonly credential: string };
      const phoneBootstrap = yield* bootstrapBrowserSession(pairing.credential, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
        },
      });
      const phoneCookie = phoneBootstrap.cookie?.split(";")[0] ?? "";
      const clientsResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: { cookie: ownerCookie },
      });
      const clients = (yield* clientsResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
      }>;
      const phoneSessionId = clients.find((entry) => !entry.current)?.sessionId;
      assert.isDefined(phoneSessionId);
      const renameUrl = yield* getHttpServerUrl("/api/auth/clients/rename");
      const rename = (name: string | null) =>
        Effect.promise(() =>
          fetch(renameUrl, {
            method: "POST",
            headers: { cookie: ownerCookie, "content-type": "application/json" },
            body: JSON.stringify({ sessionId: phoneSessionId, name }),
          }),
        );

      const threadId = ThreadId.make("thread-renamed-phone");
      const steer = (id: string) =>
        ({
          type: "thread.follow-up.submit",
          commandId: CommandId.make(`cmd-${id}`),
          threadId,
          turnId: TurnId.make("turn-renamed-phone"),
          message: {
            messageId: MessageId.make(`message-${id}`),
            role: "user",
            text: "still there?",
            attachments: [],
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        }) as ClientOrchestrationCommand;
      const baseUrl = yield* getWsServerUrl("/ws", { authenticated: false });
      const statuses = yield* Effect.scoped(
        withWsRpcClient(appendSessionCookieToWsUrl(baseUrl, phoneCookie), (client) =>
          Effect.gen(function* () {
            yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](steer("before"));
            const named = yield* rename("Kitchen phone");
            yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](steer("named"));
            const cleared = yield* rename(null);
            yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](steer("cleared"));
            return [named.status, cleared.status];
          }),
        ),
      );

      assert.deepEqual(statuses, [200, 200]);
      assert.deepEqual(
        dispatchedCommands.map((command) =>
          "sentFrom" in command ? command.sentFrom?.name : undefined,
        ),
        ["iPhone", "Kitchen phone", "iPhone"],
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("records setup-script failures without aborting bootstrap turn start", () =>
    Effect.gen(function* () {
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const createWorktree = vi.fn(
        (_: Parameters<GitVcsDriver.GitVcsDriverShape["createWorktree"]>[0]) =>
          Effect.succeed({
            worktree: {
              refName: "threadlines/bootstrap-refName",
              path: "/tmp/bootstrap-worktree",
            },
          }),
      );
      const runForThread = vi.fn(
        (_: Parameters<ProjectSetupScriptRunnerShape["runForThread"]>[0]) =>
          Effect.fail(new ProjectSetupScriptRunnerError({ message: "pty unavailable" })),
      );

      yield* buildAppUnderTest({
        layers: {
          gitVcsDriver: {
            createWorktree,
            resolveFreshWorktreeBase: (input) =>
              Effect.succeed({ refName: input.branch, isRemote: false }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              }),
            readEvents: () => Stream.empty,
          },
          projectSetupScriptRunner: {
            runForThread,
          },
          projectionSnapshotQuery: withSetupScript,
        },
      });

      const createdAt = "2026-01-01T00:00:00.000Z";
      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-bootstrap-turn-start-setup-failure"),
            threadId: ThreadId.make("thread-bootstrap-setup-failure"),
            message: {
              messageId: MessageId.make("msg-bootstrap-setup-failure"),
              role: "user",
              text: "hello",
              attachments: [],
            },
            modelSelection: defaultModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: defaultProjectId,
                title: "Bootstrap Thread",
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "main",
                worktreePath: null,
                createdAt,
              },
              prepareWorktree: {
                projectCwd: "/tmp/project",
                baseBranch: "main",
                branch: "threadlines/bootstrap-refName",
              },
              runSetupScript: true,
            },
            createdAt,
          }),
        ),
      );

      assert.equal(response.sequence, 1);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.start", "thread.activity.append"],
      );
      const setupFailureActivity = dispatchedCommands.find(
        (command): command is Extract<OrchestrationCommand, { type: "thread.activity.append" }> =>
          command.type === "thread.activity.append",
      );
      assert.equal(setupFailureActivity?.activity.kind, "setup-script.failed");
      assert.deepEqual(setupFailureActivity?.activity.payload, {
        detail: "pty unavailable",
        worktreePath: "/tmp/bootstrap-worktree",
      });
      assertTrue(dispatchedCommands.every((command) => command.type !== "thread.delete"));
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect(
    "a disconnected first send blocks Fleet restarts and retries share the worktree and receipt",
    () =>
      Effect.gen(function* () {
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        const receiptSequences = new Map<CommandId, number>();
        const worktreeRequested = yield* Deferred.make<void>();
        const worktreeGate = yield* Deferred.make<void>();
        const createWorktree = vi.fn(
          (_: Parameters<GitVcsDriver.GitVcsDriverShape["createWorktree"]>[0]) =>
            Deferred.succeed(worktreeRequested, undefined).pipe(
              Effect.andThen(Deferred.await(worktreeGate)),
              Effect.as({
                worktree: {
                  refName: "threadlines/bootstrap-refName",
                  path: "/tmp/bootstrap-worktree",
                },
              }),
            ),
        );
        const createdAt = "2026-01-01T00:00:00.000Z";
        const threadId = ThreadId.make("thread-bootstrap-retry");
        const desktop = yield* serveFleetDesktop;
        desktop.state.stage = "downloaded";

        yield* buildAppUnderTest({
          config: desktop.config,
          layers: {
            terminalManager: { restartBlockerCount: Effect.succeed(0) },
            gitVcsDriver: {
              createWorktree,
              resolveFreshWorktreeBase: (input) =>
                Effect.succeed({ refName: input.branch, isRemote: false }),
            },
            orchestrationEngine: {
              // Like the real engine, every dispatch leaves a receipt under
              // its command id, so the final turn start receipts the client's.
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  receiptSequences.set(command.commandId, dispatchedCommands.length);
                  return { sequence: dispatchedCommands.length };
                }),
              getCommandReceipt: (commandId) =>
                Effect.sync(() => {
                  const resultSequence = receiptSequences.get(commandId);
                  return resultSequence === undefined
                    ? Option.none()
                    : Option.some({
                        commandId,
                        aggregateKind: "thread" as const,
                        aggregateId: threadId,
                        acceptedAt: createdAt,
                        resultSequence,
                        status: "accepted" as const,
                        error: null,
                      });
                }),
              readEvents: () => Stream.empty,
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const dispatch = () =>
          Effect.scoped(
            withWsRpcClient(wsUrl, (client) =>
              client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.turn.start",
                commandId: CommandId.make("cmd-bootstrap-turn-start-retry"),
                threadId,
                message: {
                  messageId: MessageId.make("msg-bootstrap-retry"),
                  role: "user",
                  text: "hello",
                  attachments: [],
                },
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                bootstrap: {
                  createThread: {
                    projectId: defaultProjectId,
                    title: "Bootstrap Thread",
                    modelSelection: defaultModelSelection,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: "main",
                    worktreePath: null,
                    createdAt,
                  },
                  prepareWorktree: {
                    projectCwd: "/tmp/project",
                    baseBranch: "main",
                    branch: "threadlines/bootstrap-refName",
                  },
                },
                createdAt,
              }),
            ),
          );

        const disconnected = yield* Effect.forkChild(dispatch());
        yield* Deferred.await(worktreeRequested);
        yield* Fiber.interrupt(disconnected);

        // The worktree belongs to the server even after the first socket closes.
        // A second client must see it and a previously reviewed restart must fail.
        assert.isEmpty(dispatchedCommands);
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const call = client[WS_METHODS.serverFleetUpdate];
              const environmentId = testEnvironmentDescriptor.environmentId;
              const status = yield* call({ environmentId, command: { action: "status" } });
              assert.include(status!.blockers, "new work on this computer");
              const refusal = yield* Effect.flip(
                call({
                  environmentId,
                  command: {
                    action: "restart",
                    offerId: "offer",
                    version: "2",
                    requestId: "during-setup",
                  },
                }),
              );
              assert.include(refusal, { refused: true });
              assert.include(refusal.message, "Work started");
              assert.notInclude(desktop.actions, "restart");
            }),
          ),
        );

        const first = yield* Effect.forkChild(dispatch());
        // The client re-sends after a reconnect, so the retry lands on a new
        // socket while the first run is still cutting the worktree.
        const retry = yield* Effect.forkChild(dispatch());
        yield* wallClockSleep(200);
        yield* Deferred.succeed(worktreeGate, undefined);
        const [firstResponse, retryResponse] = yield* Effect.all([
          Fiber.join(first),
          Fiber.join(retry),
        ]);

        assert.equal(firstResponse.sequence, 1);
        assert.equal(retryResponse.sequence, 1);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          ["thread.start"],
        );
        assert.equal(createWorktree.mock.calls.length, 1);

        // A retry after the run finished is answered from the receipt without
        // touching the thread again.
        const lateResponse = yield* dispatch();
        assert.equal(lateResponse.sequence, 1);
        assert.equal(dispatchedCommands.length, 1);
        assert.equal(createWorktree.mock.calls.length, 1);
        const status = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.serverFleetUpdate]({
              environmentId: testEnvironmentDescriptor.environmentId,
              command: { action: "status" },
            }),
          ),
        );
        assert.deepEqual(status?.blockers, []);
      }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("does not misattribute setup activity dispatch failures as setup launch failures", () =>
    Effect.gen(function* () {
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const createWorktree = vi.fn(
        (_: Parameters<GitVcsDriver.GitVcsDriverShape["createWorktree"]>[0]) =>
          Effect.succeed({
            worktree: {
              refName: "threadlines/bootstrap-refName",
              path: "/tmp/bootstrap-worktree",
            },
          }),
      );
      const runForThread = vi.fn(
        (_: Parameters<ProjectSetupScriptRunnerShape["runForThread"]>[0]) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "setup",
            scriptName: "Setup",
            terminalId: "setup-setup",
            cwd: "/tmp/bootstrap-worktree",
          }),
      );
      let setupActivityAppendAttempt = 0;

      yield* buildAppUnderTest({
        layers: {
          gitVcsDriver: {
            createWorktree,
            resolveFreshWorktreeBase: (input) =>
              Effect.succeed({ refName: input.branch, isRemote: false }),
          },
          orchestrationEngine: {
            dispatch: (command) => {
              if (
                command.type === "thread.activity.append" &&
                command.activity.kind.startsWith("setup-script.")
              ) {
                setupActivityAppendAttempt += 1;
                if (setupActivityAppendAttempt === 1) {
                  return Effect.fail(
                    new OrchestrationListenerCallbackError({
                      listener: "domain-event",
                      detail: "failed to append setup-script.started activity",
                    }),
                  );
                }
              }

              return Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              });
            },
            readEvents: () => Stream.empty,
          },
          projectSetupScriptRunner: {
            runForThread,
          },
          projectionSnapshotQuery: withSetupScript,
        },
      });

      const createdAt = "2026-01-01T00:00:00.000Z";
      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-bootstrap-turn-start-setup-activity-failure"),
            threadId: ThreadId.make("thread-bootstrap-setup-activity-failure"),
            message: {
              messageId: MessageId.make("msg-bootstrap-setup-activity-failure"),
              role: "user",
              text: "hello",
              attachments: [],
            },
            modelSelection: defaultModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: defaultProjectId,
                title: "Bootstrap Thread",
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "main",
                worktreePath: null,
                createdAt,
              },
              prepareWorktree: {
                projectCwd: "/tmp/project",
                baseBranch: "main",
                branch: "threadlines/bootstrap-refName",
              },
              runSetupScript: true,
            },
            createdAt,
          }),
        ),
      );

      // Recording the launch failed after the script started: the start
      // stands, and nothing claims the launch itself failed.
      assert.equal(response.sequence, 1);
      assert.equal(runForThread.mock.calls.length, 1);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.start"],
      );
      assertTrue(dispatchedCommands.every((command) => command.type !== "thread.delete"));
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("makes no thread when cutting its worktree fails, and says why", () =>
    Effect.gen(function* () {
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const createWorktree = vi.fn(
        (_: Parameters<GitVcsDriver.GitVcsDriverShape["createWorktree"]>[0]) =>
          Effect.die(new Error("worktree exploded")),
      );

      yield* buildAppUnderTest({
        layers: {
          gitVcsDriver: {
            createWorktree,
            resolveFreshWorktreeBase: (input) =>
              Effect.succeed({ refName: input.branch, isRemote: false }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              }),
            readEvents: () => Stream.empty,
          },
        },
      });

      const createdAt = "2026-01-01T00:00:00.000Z";
      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-bootstrap-turn-start-defect"),
            threadId: ThreadId.make("thread-bootstrap-defect"),
            message: {
              messageId: MessageId.make("msg-bootstrap-defect"),
              role: "user",
              text: "hello",
              attachments: [],
            },
            modelSelection: defaultModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: defaultProjectId,
                title: "Bootstrap Thread",
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "main",
                worktreePath: null,
                createdAt,
              },
              prepareWorktree: {
                projectCwd: "/tmp/project",
                baseBranch: "main",
                branch: "threadlines/bootstrap-refName",
              },
              runSetupScript: false,
            },
            createdAt,
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      assertTrue(result.failure._tag === "OrchestrationDispatchCommandError");
      assert.include(result.failure.message, "worktree exploded");
      // Nothing was made: no half-made thread for the user to clean up.
      assert.deepEqual(dispatchedCommands, []);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc terminal methods", () =>
    Effect.gen(function* () {
      const snapshot = {
        threadId: "thread-1",
        terminalId: "default",
        cwd: "/tmp/project",
        worktreePath: null,
        effectiveCwd: null,
        goal: null,
        status: "running" as const,
        pid: 1234,
        history: "",
        exitCode: null,
        exitSignal: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            open: () => Effect.succeed(snapshot),
            write: () => Effect.void,
            resize: () => Effect.void,
            clear: () => Effect.void,
            restart: () => Effect.succeed(snapshot),
            close: () => Effect.void,
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");

      const opened = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalOpen]({
            threadId: "thread-1",
            terminalId: "default",
            cwd: "/tmp/project",
          }),
        ),
      );
      assert.equal(opened.terminalId, "default");

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalWrite]({
            threadId: "thread-1",
            terminalId: "default",
            data: "echo hi\n",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalResize]({
            threadId: "thread-1",
            terminalId: "default",
            cols: 120,
            rows: 40,
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalClear]({
            threadId: "thread-1",
            terminalId: "default",
          }),
        ),
      );

      const restarted = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalRestart]({
            threadId: "thread-1",
            terminalId: "default",
            cwd: "/tmp/project",
            cols: 120,
            rows: 40,
          }),
        ),
      );
      assert.equal(restarted.terminalId, "default");

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalClose]({
            threadId: "thread-1",
            terminalId: "default",
          }),
        ),
      );
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );

  it.effect("routes websocket rpc terminal.write errors", () =>
    Effect.gen(function* () {
      const terminalError = new TerminalNotRunningError({
        threadId: "thread-1",
        terminalId: "default",
      });
      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            write: () => Effect.fail(terminalError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalWrite]({
            threadId: "thread-1",
            terminalId: "default",
            data: "echo fail\n",
          }),
        ).pipe(Effect.result),
      );

      assertFailure(result, terminalError);
    }).pipe(Effect.provide(loopbackHttpServerLayerTest)),
  );
});
