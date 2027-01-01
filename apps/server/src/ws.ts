// @effect-diagnostics nodeBuiltinImport:off
import NodePath from "node:path";

import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  BROWSER_CLIP_CHUNK_BYTES,
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  type AuthAccessStreamEvent,
  AuthSessionId,
  type ServerAuthSessionMethod,
  type ExecutionEnvironmentDescriptor,
  type MessageSentFrom,
  type ClientOrchestrationCommand,
  CommandId,
  type OrchestrationCommand,
  type GitActionProgressEvent,
  type PullRequestListProgress,
  type PullRequestServiceError,
  type GitManagerServiceError,
  OrchestrationDispatchCommandError,
  OrchestrationEstimateThreadStorageError,
  PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL,
  type OrchestrationEvent,
  type OrchestrationShellStreamEvent,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  type ServerSettings,
  ServerSettingsError,
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetTurnFileError,
  OrchestrationListProjectMediaError,
  GitCommandError,
  OrchestrationGetRevertPlanError,
  OrchestrationGetSnapshotError,
  OrchestrationGetTurnActivitiesError,
  OrchestrationGetTurnDiffError,
  OrchestrationThreadSearchError,
  ORCHESTRATION_WS_METHODS,
  ChatAttachmentReadError,
  CodexInlineVisualizationReadError,
  CodexSettings,
  ProviderDriverKind,
  ProjectFaviconError,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectSearchEntriesError,
  ProjectRestoreOriginalError,
  ProjectWriteFileError,
  OrchestrationReplayEventsError,
  FilesystemBrowseError,
  type ProviderAuthEvent,
  ProviderExtensionsError,
  ProviderExternalThreadError,
  type ProviderInstanceId,
  ProviderRealtimeError,
  ProviderStartReviewError,
  ProviderSubagentInputError,
  ProviderSubagentTranscriptError,
  ThreadId,
  type TerminalStreamEvent,
  type SourceControlDiscoveryResult,
  SourceControlToolUpdateError,
  SwarmRequestError,
  WS_METHODS,
  WsCoreRpcGroup,
  WsPresenceRpcGroup,
  WsEventTasksRpcGroup,
  WsCheckReceiptsRpcGroup,
  WsCiRpcGroup,
  WsIssuesRpcGroup,
  WsProjectChecksRpcGroup,
  WsPullRequestsRpcGroup,
  WsStorageRpcGroup,
  WsProviderExtensionsRpcGroup,
  WsOutsideAgentsRpcGroup,
  WsRpcGroup,
  WsMovesRpcGroup,
  WsLinkedThreadsRpcGroup,
  WsSwarmRpcGroup,
  WsProjectSetupsRpcGroup,
  WsThemeShowcaseRpcGroup,
  WsThemeVsCodeRpcGroup,
  WsDeviceRpcGroup,
  WsComputerRpcGroup,
  WsThemesRpcGroup,
  WsOwnerRequiredError,
  OutsideAgentError,
} from "@threadlines/contracts";
import { CHAT_READS_WS_METHODS, ChatReadError, WsChatReadsRpcGroup } from "@threadlines/contracts";
import type { AuthClientMetadata, ChatReadAccess } from "@threadlines/contracts";
import { clamp } from "effect/Number";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";

import { CheckpointDiffQuery } from "./checkpointing/Services/CheckpointDiffQuery.ts";
import { ProjectMedia } from "./media/ProjectMedia.ts";
import { CheckpointRevert } from "./checkpointing/Services/CheckpointRevert.ts";
import {
  windowsLaunchAvailable,
  windowsForegroundAvailable,
  windowsInteractionAvailable,
  windowsInspectionAvailable,
} from "./computerUse/platform.ts";
import { ServerConfig } from "./config.ts";
import { suggestionRetryPresence } from "./provider/suggestionRetryPresence.ts";
import { makeIdleUpdates, type IdleUpdates } from "./fleet/idleUpdates.ts";
import { makeFleetUpdates } from "./fleet/fleetUpdates.ts";
import { fileAttachmentMimeTypeForExtension } from "@threadlines/shared/fileAttachments";
import {
  IMAGE_MIME_TYPE_BY_EXTENSION,
  PLAYABLE_MEDIA_MIME_TYPE_BY_EXTENSION,
} from "./imageMime.ts";
import { Keybindings, keybindingsForClients } from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { allowRefusal, mayAllowRequests, reviewRefusal } from "./orchestration/approvalClient.ts";
import { normalizeDispatchCommand, toDispatchCommandError } from "./orchestration/Normalizer.ts";
import {
  type DeviceSession,
  messageSentFromSession,
  sessionDeviceKind,
  sessionIsComputer,
  sessionDevicePlace,
  withMessageSentFrom,
  writesUserMessage,
} from "./orchestration/messageSentFrom.ts";
import { RealtimeVoiceDevices } from "./orchestration/Services/RealtimeVoiceDevices.ts";
import {
  coalesceLatestAggregateEvents,
  isShellStreamRelevantEvent,
} from "./orchestration/shellStreamCoalescing.ts";
import { threadsArchivedWith } from "./orchestration/archivedWithParent.ts";
import { hasBackgroundWork } from "./orchestration/sessionBackgroundTasks.ts";
import {
  OrchestrationEngineService,
  type OrchestrationDispatchResult,
} from "./orchestration/Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "./orchestration/Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { readThreadDetailSnapshot } from "./orchestration/threadDetailSnapshot.ts";
import { makeChoiceDrafts, type ChoiceDrafts } from "./orchestration/choiceDrafts.ts";
import { ComputerLinkClient } from "./links/ComputerLinkClient.ts";
import { makeLinkedThreadRead } from "./links/linkedThreadRead.ts";
import { AgentPages } from "./pages/AgentPages.ts";
import { findAttachmentFile } from "./pictures/pictureFiles.ts";
import { PictureStore } from "./pictures/PictureStore.ts";
import { McpApps } from "./mcpApps/McpApps.ts";
import { CommandRuns } from "./commandRuns/CommandRuns.ts";
import { AgentSettingsChanges } from "./settingsChanges/AgentSettingsChanges.ts";
import { AgentSecretRequests } from "./secrets/AgentSecretRequests.ts";
import { ThreadBootstrap } from "./orchestration/Services/ThreadBootstrap.ts";
import { ThreadSearch } from "./orchestration/Services/ThreadSearch.ts";
import { ThreadStorageEstimator } from "./orchestration/Services/ThreadStorageEstimator.ts";
import { UsageService } from "./usage/UsageService.ts";
import {
  observeRpcEffect,
  observeRpcStream,
  observeRpcStreamEffect,
} from "./observability/RpcInstrumentation.ts";
import { LocalServers, resolveLocalServerScanContext } from "./preview/LocalServers.ts";
import { PreviewAutomationExecutionError } from "@threadlines/contracts";
import {
  PreviewAutomationBroker,
  type PreviewAutomationHostDevice,
} from "./preview/PreviewAutomationBroker.ts";
import { mapPreviewRemoteCommand } from "./preview/previewRemoteCommand.ts";
import { PreviewTunnel } from "./preview/PreviewTunnel.ts";
import { DeviceChannels } from "./device/DeviceChannels.ts";
import { DeviceService } from "./device/DeviceService.ts";
import { ComputerControlService } from "./computerUse/ComputerControlService.ts";
import {
  isBrowserBundle,
  isBundleHardBlocked,
  isTrustedComputerApprovalClient,
  patchTouchesComputerControlSettings,
} from "./computerUse/trustedApprovalClient.ts";
import { ChatReadAnswers } from "./chatReads/ChatReadAnswers.ts";
import { ChatReadGate } from "./chatReads/ChatReadGate.ts";
import {
  ALLOW_FROM_ANOTHER_APP,
  loosensChatReads,
  mayAllowChatReads,
  type ReadClientSession,
} from "./chatReads/trustedReadClient.ts";
import { ProjectFaviconResolver } from "./project/Services/ProjectFaviconResolver.ts";
import { CiFailureAlerts } from "./ci/CiFailureAlerts.ts";
import { CiInsights } from "./ci/CiInsights.ts";
import { CiService } from "./ci/CiService.ts";
import { IssueService } from "./issue/IssueService.ts";
import { PullRequestService } from "./pullRequest/PullRequestService.ts";
import { PullRequestObservations } from "./pullRequest/PullRequestObservations.ts";
import { ProviderRegistry } from "./provider/Services/ProviderRegistry.ts";
import { ProviderService } from "./provider/Services/ProviderService.ts";
import { ProviderSessionReaper } from "./provider/Services/ProviderSessionReaper.ts";
import { readCodexInlineVisualization } from "./provider/CodexInlineVisualization.ts";
import { resolveCodexHomeLayout } from "./provider/Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "./provider/Layers/ProviderInstanceRegistryHydration.ts";
import { startProviderReviewForThread } from "./provider/ProviderReviewCoordinator.ts";
import { importExternalProviderThread } from "./provider/ExternalThreadImport.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import {
  addProviderExtensionMarketplace,
  callProviderExtensionMcpTool,
  createProviderExtensionSkill,
  deleteProviderExtensionSkill,
  getProviderExtensionOperationStatus,
  installProviderExtensionPlugin,
  readProviderInstructionFiles,
  readProviderExtensionsInventory,
  readProviderExtensionMcpResource,
  readProviderExtensionPlugin,
  readProviderExtensionSkill,
  refreshProviderExtensionPluginMarketplaces,
  removeProviderExtensionMarketplace,
  removeProviderExtensionMcpServer,
  reloadProviderExtensionMcpServers,
  saveProviderExtensionMcpServer,
  setProviderExtensionMcpServerEnabled,
  setProviderExtensionMcpServerPreload,
  setProviderExtensionMcpToolPolicy,
  setProviderExtensionPluginEnabled,
  setProviderExtensionSkillEnabled,
  startProviderExtensionMcpOAuth,
  uninstallProviderExtensionPlugin,
  updateProviderExtensionPlugin,
  writeInstructionFile,
} from "./provider/providerExtensions.ts";
import { ServerLifecycleEvents } from "./serverLifecycleEvents.ts";
import { ServerRuntimeStartup } from "./serverRuntimeStartup.ts";
import { redactServerSettingsForClient, ServerSettingsService } from "./serverSettings.ts";
import { ProviderAccounts } from "./provider/accounts/ProviderAccounts.ts";
import { AcpRegistryAgents } from "./provider/acpRegistry/AcpRegistryAgents.ts";
import { ProviderAuthSessions } from "./provider/auth/ProviderAuthSessions.ts";
import { TerminalManager } from "./terminal/Services/Manager.ts";
import { makeThreadStreamDelivery } from "./terminal/threadStreamDelivery.ts";
import { randomUUIDv4Sync } from "@threadlines/shared/uuid";
import { realtimeAudioHub } from "./realtime/RealtimeAudioHub.ts";
import { DictationService } from "./dictation/DictationService.ts";
import { WorkspaceEntries } from "./workspace/Services/WorkspaceEntries.ts";
import { WorkspaceFileSystem } from "./workspace/Services/WorkspaceFileSystem.ts";
import { WorkspacePathOutsideRootError } from "./workspace/Services/WorkspacePaths.ts";
import { CheckReceipts } from "./verification/CheckReceipts.ts";
import { VcsStatusBroadcaster } from "./vcs/VcsStatusBroadcaster.ts";
import { makeProjectChecks } from "./verification/projectChecks.ts";
import { StorageInsights } from "./storage/StorageInsights.ts";
import { VerificationRunnerLive } from "./verification/VerificationRunner.ts";
import { makeInspectWorktreePorts } from "./worktreePorts/inspectWorktreePorts.ts";
import { ensureCheckoutHandoffSafe, ensureWorktreeRemovable } from "./vcs/WorktreeRemovalGuard.ts";
import { VcsProvisioningService } from "./vcs/VcsProvisioningService.ts";
import { GitAuthRemediationService } from "./git/GitAuthRemediationService.ts";
import { GitWorkflowService } from "./git/GitWorkflowService.ts";
import { StandbyWorktreePool } from "./vcs/StandbyWorktreePool.ts";
import { WorktreeAutoCleanupSweeper } from "./vcs/WorktreeAutoCleanupSweeper.ts";
import { WorktreeCleanupScripts } from "./vcs/WorktreeCleanupScripts.ts";
import { RepositoryIdentityResolver } from "./project/Services/RepositoryIdentityResolver.ts";
import { PushAlerts } from "./pushAlerts/PushAlerts.ts";
import { AssistantAlerts } from "./assistants/AssistantAlerts.ts";
import { RelayHost } from "./relay/RelayHost.ts";
import { OtherComputers } from "./outsideAgents/OtherComputers.ts";
import { OutsideAgentSignIn } from "./outsideAgents/OutsideAgentSignIn.ts";
import { ComputerLinks } from "./links/ComputerLinks.ts";
import { ProjectContext } from "./projectContext/ProjectContext.ts";
import { ScheduledTasks, snapshotForClient } from "./scheduled/ScheduledTasks.ts";
import { ThemeLibrary } from "./themes/ThemeLibrary.ts";
import { ThemeShowcase } from "./themes/ThemeShowcase.ts";
import { LinkMoves } from "./links/LinkMoves.ts";
import { MoveQueue } from "./moves/MoveQueue.ts";
import { ThemeVsCode } from "./themes/ThemeVsCode.ts";
import { ThreadMoves } from "./moves/ThreadMoves.ts";
import { ProjectSetups } from "./projectSetup/ProjectSetups.ts";
import { ProjectSetupSource } from "./projectSetup/ProjectSetupSource.ts";
import { ServerEnvironment } from "./environment/Services/ServerEnvironment.ts";
import { ServerAuth } from "./auth/Services/ServerAuth.ts";
import { makeBackgroundRunOutputReader } from "./diagnostics/BackgroundRunOutput.ts";
import {
  scrubExternalThreadList,
  scrubSwarmSnapshot,
  scrubTranscript,
  scrubWorkflowRunFile,
} from "./secrets/readBackScrubbing.ts";
import { SecretScrubber } from "./secrets/SecretScrubber.ts";
import { makeWorkflowRunRequests } from "./orchestration/workflowRunRequests.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import { ThreadCpuUsage } from "./diagnostics/ThreadCpuUsage.ts";
import * as StallMonitor from "./observability/StallMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as SourceControlDiscoveryLayer from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlToolMaintenance from "./sourceControl/SourceControlToolMaintenance.ts";
import * as AzureDevOpsAuth from "./sourceControl/AzureDevOpsAuth.ts";
import * as GitHubAuth from "./sourceControl/GitHubAuth.ts";
import * as GitLabAuth from "./sourceControl/GitLabAuth.ts";
import { SourceControlAuthEvents } from "./sourceControl/SourceControlAuthEvents.ts";
import * as ProblemReports from "./sourceControl/ProblemReports.ts";
import { AnalyticsService } from "./telemetry/Services/AnalyticsService.ts";
import { recordSetupEvent } from "./telemetry/SetupTelemetry.ts";
import { recordWhatsNewEvent } from "./telemetry/WhatsNewTelemetry.ts";
import { resolveAgentHistoryDirs } from "./workspace/agentHistoryDirs.ts";
import { listRecentAgentFolders } from "./workspace/RecentAgentFolders.ts";
import * as RepositoryStars from "./sourceControl/RepositoryStars.ts";
import { refreshWindowsPath } from "@threadlines/shared/shell";
import { sessionKeyThreadId } from "@threadlines/shared/threadParticipants";
import { agentThreadsMode } from "@threadlines/shared/serverSettings";
import { isAutoArchiveProtectedThread } from "@threadlines/shared/threadAutoArchive";
import { pendingThreadActionRequest } from "@threadlines/shared/threadActionRequest";
import { SourceControlRepositoryService } from "./sourceControl/SourceControlRepositoryService.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GiteaApi from "./sourceControl/GiteaApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import {
  BootstrapCredentialService,
  type BootstrapCredentialChange,
} from "./auth/Services/BootstrapCredentialService.ts";
import { ServerSecretStore } from "./auth/Services/ServerSecretStore.ts";
import {
  SessionCredentialService,
  type SessionCredentialChange,
  type SessionCredentialServiceShape,
} from "./auth/Services/SessionCredentialService.ts";
import { respondToAuthError } from "./auth/http.ts";
import { shareRepeatedPayloadValues } from "@threadlines/shared/activityPayloadRefs";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import {
  isInternalClientSession,
  isLoopbackAddress,
  requestRemoteAddress,
  webSocketRemoteAddress,
} from "./auth/utils.ts";

const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isWorkspacePathOutsideRootError = Schema.is(WorkspacePathOutsideRootError);
const isPreviewAutomationExecutionError = Schema.is(PreviewAutomationExecutionError);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * Events only the server reads (its own bookkeeping, like a child's dropped
 * report). They are never sent to a client in any form: a client decodes
 * events against a closed union, and one built before such an event would
 * fail the whole batch it came in.
 */
export const isServerOnlyEvent = (event: OrchestrationEvent): boolean =>
  event.type === "thread.child-report-dropped";

export function isThreadDetailEvent(event: OrchestrationEvent): event is Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.message-sent"
      | "thread.follow-up-submitted"
      | "thread.follow-up-accepted"
      | "thread.follow-up-queued"
      | "thread.follow-up-unqueued"
      | "thread.proposed-plan-upserted"
      | "thread.page-published"
      | "thread.command-requested"
      | "thread.command-request-dismissed"
      | "thread.command-run-started"
      | "thread.command-run-updated"
      | "thread.activity-appended"
      | "thread.workflow-run-recorded"
      | "thread.turn-diff-completed"
      | "thread.turn-completed"
      | "thread.turn-diff-summary-updated"
      | "thread.reverted"
      | "thread.session-set"
      | "thread.error-dismissed"
      | "thread.continue-at-reset-set"
      | "thread.continue-at-reset-skipped"
      | "thread.message-picture-removed"
      | "thread.realtime-start-requested"
      | "thread.realtime-stop-requested"
      | "thread.realtime-state-set"
      | "thread.participant-added"
      | "thread.participant-updated"
      | "thread.participant-removed"
      | "thread.side-turn-started"
      | "thread.side-turn-interrupt-requested"
      | "thread.side-turn-running"
      | "thread.side-turn-settled"
      | "thread.agent-request-submitted"
      | "thread.agent-request-updated"
      | "thread.agent-request-settled"
      | "thread.agent-requests-held"
      | "thread.agent-requests-reset"
      | "thread.child-request-submitted"
      | "thread.child-request-updated"
      | "thread.child-request-settled"
      | "thread.child-notes-delivered"
      | "thread.child-deliveries-cancelled"
      | "thread.child-requests-reset"
      | "thread.remote-child-updated"
      | "thread.remote-cancel-queued"
      | "thread.remote-cancels-delivered"
      | "thread.settings-change-requested"
      | "thread.settings-change-claimed"
      | "thread.settings-change-settled"
      | "thread.settings-change-device-reported"
      | "thread.settings-change-notes-delivered"
      | "thread.peer-message-proposed"
      | "thread.peer-message-resolved"
      | "thread.peer-message-received"
      | "thread.peer-message-notes-delivered"
      | "thread.secret-request-created"
      | "thread.secret-request-claimed"
      | "thread.secret-request-settled"
      | "thread.secret-request-removed"
      | "thread.secret-request-notes-delivered"
      | "thread.verification-started"
      | "thread.verification-finished"
      | "thread.verification-skipped"
      | "thread.verification-cancelled"
      | "thread.verification-retry-failed"
      | "thread.verification-pause-set"
      | "thread.handed-back"
      | "thread.parent-attachment-set"
      | "thread.pull-request-dismissed";
  }
> {
  return (
    // Room roster and live side answers ride on the detail snapshot too: one
    // read before a room change and delivered after it would undo that change
    // unless the event follows the snapshot on the detail stream and on resume.
    event.type === "thread.participant-added" ||
    event.type === "thread.participant-updated" ||
    event.type === "thread.participant-removed" ||
    event.type === "thread.side-turn-started" ||
    event.type === "thread.side-turn-interrupt-requested" ||
    event.type === "thread.side-turn-running" ||
    event.type === "thread.side-turn-settled" ||
    // Agent requests live only on the thread's detail, never on its shell,
    // so their events have to come this way for an open thread to see them.
    event.type === "thread.agent-request-submitted" ||
    event.type === "thread.agent-request-updated" ||
    event.type === "thread.agent-request-settled" ||
    event.type === "thread.agent-requests-held" ||
    event.type === "thread.agent-requests-reset" ||
    // Likewise a parent's child requests and notes (child threads), and a
    // child's lineage changes, which an open chat shows as they happen.
    event.type === "thread.child-request-submitted" ||
    event.type === "thread.child-request-updated" ||
    event.type === "thread.child-request-settled" ||
    event.type === "thread.child-notes-delivered" ||
    event.type === "thread.child-deliveries-cancelled" ||
    event.type === "thread.child-requests-reset" ||
    event.type === "thread.remote-child-updated" ||
    event.type === "thread.remote-cancel-queued" ||
    event.type === "thread.remote-cancels-delivered" ||
    event.type === "thread.handed-back" ||
    event.type === "thread.parent-attachment-set" ||
    // Agents' settings changes: the card an open chat shows (its shell only
    // carries pendingSettingsChange).
    event.type === "thread.settings-change-requested" ||
    event.type === "thread.settings-change-claimed" ||
    event.type === "thread.settings-change-settled" ||
    event.type === "thread.settings-change-device-reported" ||
    event.type === "thread.settings-change-notes-delivered" ||
    event.type === "thread.peer-message-proposed" ||
    event.type === "thread.peer-message-resolved" ||
    event.type === "thread.peer-message-received" ||
    event.type === "thread.peer-message-notes-delivered" ||
    // Keys agents asked for: the card and the saved rows (its shell only
    // carries pendingSecretRequest).
    event.type === "thread.secret-request-created" ||
    event.type === "thread.secret-request-claimed" ||
    event.type === "thread.secret-request-settled" ||
    event.type === "thread.secret-request-removed" ||
    event.type === "thread.secret-request-notes-delivered" ||
    event.type === "thread.verification-started" ||
    event.type === "thread.verification-finished" ||
    event.type === "thread.verification-skipped" ||
    event.type === "thread.verification-cancelled" ||
    event.type === "thread.verification-retry-failed" ||
    event.type === "thread.verification-pause-set" ||
    // Which pull request rows are closed lives on the shell, but a detail
    // snapshot writes the shell too: one read before a close and delivered
    // after it would undo the close, so the change follows the snapshot here.
    event.type === "thread.pull-request-dismissed" ||
    event.type === "thread.message-sent" ||
    event.type === "thread.follow-up-submitted" ||
    event.type === "thread.follow-up-accepted" ||
    event.type === "thread.follow-up-queued" ||
    event.type === "thread.follow-up-unqueued" ||
    event.type === "thread.proposed-plan-upserted" ||
    event.type === "thread.page-published" ||
    // Suggested commands; a run's output (command-run-output-recorded) stays
    // on the server and is never sent to clients.
    event.type === "thread.command-requested" ||
    event.type === "thread.command-request-dismissed" ||
    event.type === "thread.command-run-started" ||
    event.type === "thread.command-run-updated" ||
    event.type === "thread.activity-appended" ||
    event.type === "thread.workflow-run-recorded" ||
    event.type === "thread.turn-diff-completed" ||
    event.type === "thread.turn-completed" ||
    event.type === "thread.turn-diff-summary-updated" ||
    event.type === "thread.reverted" ||
    event.type === "thread.session-set" ||
    event.type === "thread.error-dismissed" ||
    event.type === "thread.continue-at-reset-set" ||
    event.type === "thread.continue-at-reset-skipped" ||
    event.type === "thread.message-picture-removed" ||
    event.type === "thread.realtime-start-requested" ||
    event.type === "thread.realtime-stop-requested" ||
    event.type === "thread.realtime-state-set"
  );
}

const PROVIDER_STATUS_DEBOUNCE_MS = 200;
/**
 * The most events a thread may have missed and still resume by replay rather
 * than a fresh snapshot, counted in that thread's own events.
 */
export const ORCHESTRATION_THREAD_RESUME_MAX_EVENTS = 500;

/**
 * Whether a thread's stored events after a client's cursor, every one up to
 * now, are all it missed: then replaying them resumes the thread exactly.
 *
 * Storage maintenance deletes events of deleted threads, keeping the
 * `thread.deleted` tombstone, and a thread's activity events older than its
 * newest MAX_THREAD_ACTIVITIES. A prune that reaches past the cursor leaves at
 * least MAX_THREAD_ACTIVITIES activity events after it (the ones it kept, all
 * newer), and later prunes only trade those for newer ones; so fewer than
 * that, counted with no upper bound, means nothing after the cursor is gone.
 */
function isCompleteThreadReplay(eventsAfterCursor: ReadonlyArray<OrchestrationEvent>): boolean {
  if (eventsAfterCursor.length > ORCHESTRATION_THREAD_RESUME_MAX_EVENTS) {
    return false;
  }
  let activityEvents = 0;
  for (const event of eventsAfterCursor) {
    if (event.type === "thread.deleted") {
      return false;
    }
    if (event.type === "thread.activity-appended") {
      activityEvents += 1;
    }
  }
  return activityEvents < MAX_THREAD_ACTIVITIES;
}

function toAuthAccessStreamEvent(
  change: BootstrapCredentialChange | SessionCredentialChange,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: change.pairingLink,
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

/**
 * Keeps `sentFromRef` on the device a socket signed in as, renamed or not,
 * for as long as the socket is open: subscribed before it reads the device,
 * so a rename landing in between still arrives. Never completes; a failure
 * only stops following.
 */
const followDeviceName = (
  sessions: SessionCredentialServiceShape,
  session: DeviceSession & { readonly sessionId: AuthSessionId },
  sentFromRef: Ref.Ref<MessageSentFrom | undefined>,
  /** Where the device is (sessionDevicePlace): fixed for the session. */
  place: MessageSentFrom["place"],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sessionId } = session;
      const changes = yield* sessions.subscribeChanges;
      const current = yield* sessions.clientOf(sessionId);
      if (Option.isSome(current)) {
        yield* Ref.set(
          sentFromRef,
          messageSentFromSession({ ...session, client: current.value }, place),
        );
      }
      yield* changes.pipe(
        Stream.runForEach((change) =>
          change.type === "clientUpserted" && change.clientSession.sessionId === sessionId
            ? Ref.set(
                sentFromRef,
                messageSentFromSession({ ...session, client: change.clientSession.client }, place),
              )
            : Effect.void,
        ),
      );
    }),
  ).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning("ws.device-name.follow-failed", {
            sessionId: session.sessionId,
            cause,
          }),
    ),
    Effect.andThen(Effect.never),
  );

/** A lifecycle event as replayed now: with the computer's current name. */
function withCurrentEnvironment(
  event: ServerLifecycleStreamEvent,
  environment: ExecutionEnvironmentDescriptor,
): ServerLifecycleStreamEvent {
  return event.type === "welcome"
    ? { ...event, payload: { ...event.payload, environment } }
    : { ...event, payload: { ...event.payload, environment } };
}

/** Access management is owner-only; everything else stays open to paired devices. */
const ownerOnly = (role: "owner" | "client") => (method: string) =>
  role === "owner" ? Effect.void : Effect.fail(new WsOwnerRequiredError({ method }));

/**
 * Managing outside agents and assistants, owner only: its own RPC
 * group and layer (WsOutsideAgentsRpcGroup), merged with the rest in
 * makeWsRpcLayer, which keeps the main group's handler types inside
 * TypeScript's per-statement cap.
 */
const makeOutsideAgentsRpcLayer = (role: "owner" | "client") =>
  WsOutsideAgentsRpcGroup.toLayer(
    Effect.gen(function* () {
      const requireOwner = ownerOnly(role);
      const outsideAgents = yield* OutsideAgentSignIn;
      const assistantAlerts = yield* AssistantAlerts;
      // Other computers its agents may use (docs/design/assistants.md, "Other computers").
      const otherComputers = yield* Effect.serviceOption(OtherComputers);
      const noOtherComputers = new OutsideAgentError({
        detail: "This computer has no linked computers.",
      });
      return WsOutsideAgentsRpcGroup.of({
        // Outside agents: managing who may
        // use this computer is owner only, like the device list.
        [WS_METHODS.outsideAgentsSubscribe]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.outsideAgentsSubscribe,
            requireOwner(WS_METHODS.outsideAgentsSubscribe).pipe(
              // The alert targets are AssistantAlerts', joined in here.
              Effect.as(
                Stream.zipLatestWith(
                  outsideAgents.changes,
                  assistantAlerts.targets,
                  (snapshot, alertTargets) => ({
                    ...snapshot,
                    assistants: { ...snapshot.assistants, alertTargets },
                  }),
                ),
              ),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsApprove]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsApprove,
            requireOwner(WS_METHODS.outsideAgentsApprove).pipe(
              Effect.andThen(outsideAgents.approve(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsDeny]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsDeny,
            requireOwner(WS_METHODS.outsideAgentsDeny).pipe(
              Effect.andThen(outsideAgents.deny(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsDenyAll]: (_input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsDenyAll,
            requireOwner(WS_METHODS.outsideAgentsDenyAll).pipe(
              Effect.andThen(outsideAgents.denyAll),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsResumeRequests]: (_input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsResumeRequests,
            requireOwner(WS_METHODS.outsideAgentsResumeRequests).pipe(
              Effect.andThen(outsideAgents.resumeRequests),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsUpdate]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsUpdate,
            requireOwner(WS_METHODS.outsideAgentsUpdate).pipe(
              Effect.andThen(outsideAgents.update(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsRemove]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsRemove,
            requireOwner(WS_METHODS.outsideAgentsRemove).pipe(
              Effect.andThen(outsideAgents.remove(input)),
              // Its linked computers forget it too, as far as they can be told now.
              Effect.tap(() =>
                Option.isSome(otherComputers)
                  ? otherComputers.value
                      .forgetEverywhere(input.connectionId)
                      .pipe(Effect.forkDetach)
                  : Effect.void,
              ),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsReach]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsReach,
            requireOwner(WS_METHODS.outsideAgentsReach).pipe(
              Effect.andThen(
                Option.isSome(otherComputers)
                  ? Effect.map(otherComputers.value.reach(input.connectionId), (computers) => ({
                      computers,
                    }))
                  : Effect.succeed({ computers: [] }),
              ),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsReachAsk]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsReachAsk,
            requireOwner(WS_METHODS.outsideAgentsReachAsk).pipe(
              Effect.andThen(
                Option.isSome(otherComputers)
                  ? otherComputers.value.ask(input.connectionId, input.environmentId)
                  : Effect.fail(noOtherComputers),
              ),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsReachRemove]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsReachRemove,
            requireOwner(WS_METHODS.outsideAgentsReachRemove).pipe(
              Effect.andThen(
                Option.isSome(otherComputers)
                  ? otherComputers.value.remove(input.connectionId, input.environmentId)
                  : Effect.fail(noOtherComputers),
              ),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        // Assistants (docs/design/assistants.md): codes and keys, owner only too.
        [WS_METHODS.outsideAgentsAssistantCode]: (_input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAssistantCode,
            requireOwner(WS_METHODS.outsideAgentsAssistantCode).pipe(
              Effect.andThen(outsideAgents.assistantCode),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsAssistantCodeCancel]: (_input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAssistantCodeCancel,
            requireOwner(WS_METHODS.outsideAgentsAssistantCodeCancel).pipe(
              Effect.andThen(outsideAgents.assistantCodeCancel),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsCreateKey]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsCreateKey,
            requireOwner(WS_METHODS.outsideAgentsCreateKey).pipe(
              Effect.andThen(outsideAgents.createKey(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        // Alerts to a web address (AssistantAlerts), owner only too.
        [WS_METHODS.outsideAgentsAlertTargetCreate]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAlertTargetCreate,
            requireOwner(WS_METHODS.outsideAgentsAlertTargetCreate).pipe(
              Effect.andThen(assistantAlerts.create(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsAlertTargetUpdate]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAlertTargetUpdate,
            requireOwner(WS_METHODS.outsideAgentsAlertTargetUpdate).pipe(
              Effect.andThen(assistantAlerts.update(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsAlertTargetSetOn]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAlertTargetSetOn,
            requireOwner(WS_METHODS.outsideAgentsAlertTargetSetOn).pipe(
              Effect.andThen(assistantAlerts.setOn(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsAlertTargetRemove]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAlertTargetRemove,
            requireOwner(WS_METHODS.outsideAgentsAlertTargetRemove).pipe(
              Effect.andThen(assistantAlerts.remove(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsAlertTargetTest]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAlertTargetTest,
            requireOwner(WS_METHODS.outsideAgentsAlertTargetTest).pipe(
              Effect.andThen(assistantAlerts.test(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
        [WS_METHODS.outsideAgentsAlertTargetSecret]: (input) =>
          observeRpcEffect(
            WS_METHODS.outsideAgentsAlertTargetSecret,
            requireOwner(WS_METHODS.outsideAgentsAlertTargetSecret).pipe(
              Effect.andThen(assistantAlerts.secret(input)),
            ),
            { "rpc.aggregate": "outsideAgents" },
          ),
      });
    }),
  );

/**
 * The theme library: its own RPC group and
 * layer (WsThemesRpcGroup), like the outside agents', merged in
 * makeWsRpcLayer. Open to every paired device, as scheduled tasks are: each
 * device picks its own theme from this computer's library.
 */
const ThemesRpcLayer = WsThemesRpcGroup.toLayer(
  Effect.gen(function* () {
    const themes = yield* ThemeLibrary;
    const aggregate = { "rpc.aggregate": "themes" } as const;
    return WsThemesRpcGroup.of({
      [WS_METHODS.themesSubscribe]: (_input) =>
        observeRpcStream(WS_METHODS.themesSubscribe, themes.changes, aggregate),
      [WS_METHODS.themesRead]: (input) =>
        observeRpcEffect(WS_METHODS.themesRead, themes.read(input), aggregate),
      [WS_METHODS.themesSave]: (input) =>
        observeRpcEffect(WS_METHODS.themesSave, themes.save(input), aggregate),
      [WS_METHODS.themesRename]: (input) =>
        observeRpcEffect(WS_METHODS.themesRename, themes.rename(input), aggregate),
      [WS_METHODS.themesReplace]: (input) =>
        observeRpcEffect(WS_METHODS.themesReplace, themes.replace(input), aggregate),
      [WS_METHODS.themesDelete]: (input) =>
        observeRpcEffect(WS_METHODS.themesDelete, themes.delete(input), aggregate),
      [WS_METHODS.themesRestore]: (input) =>
        observeRpcEffect(WS_METHODS.themesRestore, themes.restore(input), aggregate),
      [WS_METHODS.themesMerge]: (input) =>
        observeRpcEffect(WS_METHODS.themesMerge, themes.merge(input), aggregate),
      [WS_METHODS.themesPick]: (input) =>
        observeRpcEffect(WS_METHODS.themesPick, themes.pick(input), aggregate),
      [WS_METHODS.themesMergePick]: (input) =>
        observeRpcEffect(WS_METHODS.themesMergePick, themes.mergePick(input), aggregate),
    });
  }),
);

/**
 * The Showcase: browsing it, and
 * sharing to it from the GitHub account `gh` uses on this computer. Open to
 * every paired device, like the library.
 */
const ThemeShowcaseRpcLayer = WsThemeShowcaseRpcGroup.toLayer(
  Effect.gen(function* () {
    const showcase = yield* ThemeShowcase;
    const aggregate = { "rpc.aggregate": "themeShowcase" } as const;
    return WsThemeShowcaseRpcGroup.of({
      [WS_METHODS.themeShowcaseList]: (input) =>
        observeRpcEffect(WS_METHODS.themeShowcaseList, showcase.list(input), aggregate),
      [WS_METHODS.themeShowcasePicture]: (input) =>
        observeRpcEffect(WS_METHODS.themeShowcasePicture, showcase.picture(input), aggregate),
      [WS_METHODS.themeShowcaseRead]: (input) =>
        observeRpcEffect(WS_METHODS.themeShowcaseRead, showcase.read(input), aggregate),
      [WS_METHODS.themeShowcasePrepare]: (input) =>
        observeRpcEffect(WS_METHODS.themeShowcasePrepare, showcase.prepare(input), aggregate),
      [WS_METHODS.themeShowcaseSubmit]: (input) =>
        observeRpcEffect(WS_METHODS.themeShowcaseSubmit, showcase.submit(input), aggregate),
      [WS_METHODS.themeShowcaseSubmissions]: (_input) =>
        observeRpcEffect(WS_METHODS.themeShowcaseSubmissions, showcase.submissions, aggregate),
      [WS_METHODS.themeShowcaseTakeBack]: (input) =>
        observeRpcEffect(WS_METHODS.themeShowcaseTakeBack, showcase.takeBack(input), aggregate),
    });
  }),
);

/**
 * Moving a thread to a linked computer:
 * its own RPC group and layer (WsMovesRpcGroup), merged in
 * makeWsRpcLayer. Open to every paired device, as the thread's other
 * commands are.
 */
const MovesRpcLayer = WsMovesRpcGroup.toLayer(
  Effect.gen(function* () {
    const threadMoves = yield* ThreadMoves;
    const moveQueue = yield* MoveQueue;
    const linkMoves = yield* LinkMoves;
    const aggregate = { "rpc.aggregate": "moves" } as const;
    return WsMovesRpcGroup.of({
      [WS_METHODS.movesPreview]: (input) =>
        observeRpcEffect(WS_METHODS.movesPreview, threadMoves.preview(input.threadId), aggregate),
      [WS_METHODS.movesStart]: (input) =>
        observeRpcEffect(WS_METHODS.movesStart, threadMoves.start(input), aggregate),
      [WS_METHODS.movesCancel]: (input) =>
        observeRpcEffect(WS_METHODS.movesCancel, threadMoves.cancel(input.threadId), aggregate),
      [WS_METHODS.movesQueue]: (input) =>
        observeRpcEffect(WS_METHODS.movesQueue, moveQueue.queue(input), aggregate),
      [WS_METHODS.movesUnqueue]: (input) =>
        observeRpcEffect(WS_METHODS.movesUnqueue, moveQueue.unqueue(input), aggregate),
      [WS_METHODS.movesRetry]: (input) =>
        observeRpcEffect(WS_METHODS.movesRetry, moveQueue.retry(input), aggregate),
      [WS_METHODS.movesPreviewMany]: (input) =>
        observeRpcEffect(
          WS_METHODS.movesPreviewMany,
          threadMoves.previewMany(input.threadIds),
          aggregate,
        ),
      [WS_METHODS.movesQueueMany]: (input) =>
        observeRpcEffect(WS_METHODS.movesQueueMany, moveQueue.queueMany(input), aggregate),
      [WS_METHODS.movesSetMode]: (input) =>
        observeRpcEffect(WS_METHODS.movesSetMode, moveQueue.setMode(input), aggregate),
      [WS_METHODS.movesBatchStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.movesBatchStatus,
          moveQueue.batchStatus(input.batchId),
          aggregate,
        ),
      [WS_METHODS.movesRespondMany]: (input) =>
        observeRpcEffect(WS_METHODS.movesRespondMany, linkMoves.respondMany(input), aggregate),
    });
  }),
);

/**
 * Reading a parent's child on a linked computer through the link
 * (linkedThreadRead.ts): its own RPC group and layer
 * (WsLinkedThreadsRpcGroup), merged in makeWsRpcLayer. Open to every paired
 * device, as the parent's own thread is.
 */
const LinkedThreadsRpcLayer = WsLinkedThreadsRpcGroup.toLayer(
  Effect.gen(function* () {
    const readThread = makeLinkedThreadRead({
      client: yield* ComputerLinkClient,
      snapshots: yield* ProjectionSnapshotQuery,
    });
    return WsLinkedThreadsRpcGroup.of({
      [WS_METHODS.linksReadThread]: (input) =>
        observeRpcEffect(WS_METHODS.linksReadThread, readThread(input), {
          "rpc.aggregate": "links",
        }),
    });
  }),
);

/**
 * What agents ask to read of the chats here, and the user's answers
 * (docs/design/reading-chats.md). Every paired device sees them and may
 * decline or take a permission back; allowing needs an app no agent can drive
 * (mayAllowChatReads).
 */
const makeChatReadsRpcLayer = (currentSession: ReadClientSession) =>
  WsChatReadsRpcGroup.toLayer(
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const gate = yield* ChatReadGate;
      const answers = yield* ChatReadAnswers;
      const aggregate = { "rpc.aggregate": "chatReads" };
      return WsChatReadsRpcGroup.of({
        [CHAT_READS_WS_METHODS.subscribe]: () =>
          observeRpcStream(
            CHAT_READS_WS_METHODS.subscribe,
            Stream.zipLatestWith(gate.changes, answers.waiting, (held, waiting) => ({
              ...held,
              waiting,
            })),
            aggregate,
          ),
        [CHAT_READS_WS_METHODS.chats]: ({ requestId }) =>
          observeRpcEffect(
            CHAT_READS_WS_METHODS.chats,
            Effect.map(gate.requestChats(requestId), (chats) => ({ chats })),
            aggregate,
          ),
        [CHAT_READS_WS_METHODS.respond]: (input) =>
          observeRpcEffect(
            CHAT_READS_WS_METHODS.respond,
            input.allowedIds.length > 0 && !mayAllowChatReads(currentSession, config.mode)
              ? Effect.fail(new ChatReadError({ detail: ALLOW_FROM_ANOTHER_APP }))
              : gate.respond(input),
            aggregate,
          ),
        [CHAT_READS_WS_METHODS.revoke]: ({ grantId }) =>
          observeRpcEffect(CHAT_READS_WS_METHODS.revoke, gate.revoke(grantId), aggregate),
        [CHAT_READS_WS_METHODS.nudge]: () =>
          observeRpcEffect(CHAT_READS_WS_METHODS.nudge, answers.nudge, aggregate),
      });
    }),
  );

/** Native swarm snapshots and per-member transcript reads (Antigravity `/swarm`). */
const SwarmRpcLayer = WsSwarmRpcGroup.toLayer(
  Effect.gen(function* () {
    const providerService = yield* ProviderService;
    const secretScrubber = yield* SecretScrubber;
    return WsSwarmRpcGroup.of({
      [WS_METHODS.serverReadSwarmState]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReadSwarmState,
          providerService.readSwarmState(input).pipe(
            Effect.map((result) => ({
              swarms: result.swarms.map((snapshot) => scrubSwarmSnapshot(secretScrubber, snapshot)),
            })),
            Effect.mapError(
              (error) =>
                new SwarmRequestError({
                  message:
                    error.message.trim().length > 0 ? error.message : "Failed to read swarm state.",
                }),
            ),
          ),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverReadSwarmMemberTranscript]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReadSwarmMemberTranscript,
          providerService.readSwarmMemberTranscript(input).pipe(
            Effect.map((result) => scrubTranscript(secretScrubber, result)),
            Effect.mapError(
              (error) =>
                new ProviderSubagentTranscriptError({
                  message:
                    error.message.trim().length > 0
                      ? error.message
                      : "Failed to read the swarm member transcript.",
                }),
            ),
          ),
          { "rpc.aggregate": "server" },
        ),
    });
  }),
);

/**
 * Setting up a project on another computer: the app reads from the computer
 * that has it and starts the job on the one that gets the copy. Served by its
 * own RPC group and layer (WsProjectSetupsRpcGroup), merged in makeWsRpcLayer.
 */
const ProjectSetupsRpcLayer = WsProjectSetupsRpcGroup.toLayer(
  Effect.gen(function* () {
    const projectSetups = yield* ProjectSetups;
    const projectSetupSource = yield* ProjectSetupSource;
    return WsProjectSetupsRpcGroup.of({
      [WS_METHODS.projectSetupsSource]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectSetupsSource,
          projectSetupSource.source(input.projectId),
          { "rpc.aggregate": "projectSetups" },
        ),
      [WS_METHODS.projectSetupsReadFiles]: (input) =>
        observeRpcEffect(WS_METHODS.projectSetupsReadFiles, projectSetupSource.readFiles(input), {
          "rpc.aggregate": "projectSetups",
        }),
      [WS_METHODS.projectSetupsInspectDestination]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectSetupsInspectDestination,
          projectSetups.inspectDestination(input),
          { "rpc.aggregate": "projectSetups" },
        ),
      [WS_METHODS.projectSetupsStart]: (input) =>
        observeRpcEffect(WS_METHODS.projectSetupsStart, projectSetups.start(input), {
          "rpc.aggregate": "projectSetups",
        }),
      [WS_METHODS.projectSetupsCancel]: (input) =>
        observeRpcEffect(WS_METHODS.projectSetupsCancel, projectSetups.cancel(input.setupId), {
          "rpc.aggregate": "projectSetups",
        }),
      [WS_METHODS.projectSetupsDismiss]: (input) =>
        observeRpcEffect(WS_METHODS.projectSetupsDismiss, projectSetups.dismiss(input.setupId), {
          "rpc.aggregate": "projectSetups",
        }),
      [WS_METHODS.projectSetupsSubscribe]: (_input) =>
        observeRpcStream(WS_METHODS.projectSetupsSubscribe, projectSetups.changes, {
          "rpc.aggregate": "projectSetups",
        }),
    });
  }),
);

/** VS Code themes from the Open VSX store. */
const ThemeVsCodeRpcLayer = WsThemeVsCodeRpcGroup.toLayer(
  Effect.gen(function* () {
    const vscode = yield* ThemeVsCode;
    const aggregate = { "rpc.aggregate": "themeVsCode" } as const;
    return WsThemeVsCodeRpcGroup.of({
      [WS_METHODS.themeVsCodeSearch]: (input) =>
        observeRpcEffect(WS_METHODS.themeVsCodeSearch, vscode.search(input), aggregate),
      [WS_METHODS.themeVsCodeRead]: (input) =>
        observeRpcEffect(WS_METHODS.themeVsCodeRead, vscode.read(input), aggregate),
    });
  }),
);

/**
 * Devices: its own RPC group and layer
 * (WsDeviceRpcGroup), merged in makeWsRpcLayer. Open to every paired device,
 * as terminals are. Channels belong to this connection (`viewerId`) and close
 * with it.
 */
const makeDeviceRpcLayer = (viewerId: string) =>
  WsDeviceRpcGroup.toLayer(
    Effect.gen(function* () {
      const devices = yield* DeviceService;
      const channels = yield* DeviceChannels;
      const aggregate = { "rpc.aggregate": "devices" } as const;
      return WsDeviceRpcGroup.of({
        [WS_METHODS.deviceList]: (input) =>
          observeRpcEffect(WS_METHODS.deviceList, devices.list(input), aggregate),
        [WS_METHODS.deviceUpdateTool]: (input) =>
          observeRpcEffect(WS_METHODS.deviceUpdateTool, devices.updateTool(input.tool), aggregate),
        [WS_METHODS.deviceOpen]: (input) =>
          observeRpcEffect(WS_METHODS.deviceOpen, devices.open(input, "user"), aggregate),
        [WS_METHODS.deviceClose]: (input) =>
          observeRpcEffect(WS_METHODS.deviceClose, devices.close(input), aggregate),
        [WS_METHODS.deviceShutdown]: (input) =>
          observeRpcEffect(WS_METHODS.deviceShutdown, devices.shutdown(input), aggregate),
        [WS_METHODS.deviceDetail]: (input) =>
          observeRpcEffect(WS_METHODS.deviceDetail, devices.detail(input), aggregate),
        [WS_METHODS.deviceAction]: (input) =>
          observeRpcEffect(WS_METHODS.deviceAction, devices.action(input), aggregate),
        [WS_METHODS.deviceLogs]: (input) =>
          observeRpcEffect(WS_METHODS.deviceLogs, devices.logs(input), aggregate),
        [WS_METHODS.subscribeDeviceState]: (_input) =>
          observeRpcStream(WS_METHODS.subscribeDeviceState, devices.stream, aggregate),
        [WS_METHODS.deviceChannelOpen]: (input) =>
          // Scoped to the subscription: the client letting go, or its socket
          // dropping, closes the request or socket to the hub too.
          observeRpcStreamEffect(
            WS_METHODS.deviceChannelOpen,
            channels.open(viewerId, input),
            aggregate,
          ),
        // A channel's messages and credits are its traffic itself: left out of
        // the RPC metrics and traces they would drown.
        [WS_METHODS.deviceChannelSend]: (input) => channels.send(viewerId, input),
        [WS_METHODS.deviceChannelCredit]: (input) => channels.credit(viewerId, input),
      });
    }),
  );

/**
 * Native macOS computer-use and zero-extension real Chrome RPCs
 * (docs/design/native-computer-use-and-chrome.md). Approval responses and
 * grant resumes enforce `isTrustedComputerApprovalClient(currentSession)` so a
 * browser tab on this computer cannot self-approve control.
 */
const makeComputerRpcLayer = (currentSession: {
  readonly localDesktopRenderer: boolean;
  readonly sessionId: AuthSessionId;
  readonly role: "owner" | "client";
  readonly subject: string;
  readonly client: AuthClientMetadata;
}) =>
  WsComputerRpcGroup.toLayer(
    Effect.gen(function* () {
      const computer = yield* ComputerControlService;
      const aggregate = { "rpc.aggregate": "computer" } as const;
      return WsComputerRpcGroup.of({
        [WS_METHODS.computerGetState]: (input) =>
          observeRpcEffect(
            WS_METHODS.computerGetState,
            computer.getState(currentSession, input),
            aggregate,
          ),
        [WS_METHODS.subscribeComputerState]: (_input) =>
          observeRpcStream(
            WS_METHODS.subscribeComputerState,
            computer.streamFor(currentSession),
            aggregate,
          ),
        [WS_METHODS.computerRespondApproval]: (input) =>
          observeRpcEffect(
            WS_METHODS.computerRespondApproval,
            computer.respondApproval(currentSession, input),
            aggregate,
          ),
        [WS_METHODS.computerRefreshApprovalTabs]: (input) =>
          observeRpcEffect(
            WS_METHODS.computerRefreshApprovalTabs,
            computer.refreshApprovalTabs(currentSession, input),
            aggregate,
          ),
        [WS_METHODS.computerPauseGrant]: (input) =>
          observeRpcEffect(
            WS_METHODS.computerPauseGrant,
            computer.pauseGrant(currentSession, input),
            aggregate,
          ),
        [WS_METHODS.computerStopGrant]: (input) =>
          observeRpcEffect(WS_METHODS.computerStopGrant, computer.stopGrant(input), aggregate),
        [WS_METHODS.computerStopAll]: (input) =>
          observeRpcEffect(WS_METHODS.computerStopAll, computer.stopAll(input), aggregate),
        [WS_METHODS.computerUpdateAppList]: (input) =>
          observeRpcEffect(
            WS_METHODS.computerUpdateAppList,
            computer.updateAppList(currentSession, input),
            aggregate,
          ),
        [WS_METHODS.computerDisconnectChrome]: (input) =>
          observeRpcEffect(
            WS_METHODS.computerDisconnectChrome,
            computer.disconnectChrome(input),
            aggregate,
          ),
      });
    }),
  );

const SHELL_SUBSCRIBER_QUEUE_CAPACITY = 256;
const THREAD_SUBSCRIBER_QUEUE_CAPACITY = 512;

type SharedShellSubscribe = () => Stream.Stream<
  | {
      readonly kind: "snapshot";
      readonly snapshot: Effect.Success<
        ReturnType<(typeof ProjectionSnapshotQuery.Service)["getShellSnapshot"]>
      >;
    }
  | OrchestrationShellStreamEvent,
  OrchestrationGetSnapshotError
>;

const makeToShellStreamEvent =
  (projectionSnapshotQuery: {
    readonly getProjectShellById: (
      projectId: Parameters<(typeof ProjectionSnapshotQuery.Service)["getProjectShellById"]>[0],
    ) => ReturnType<(typeof ProjectionSnapshotQuery.Service)["getProjectShellById"]>;
    readonly getThreadShellById: (
      threadId: ThreadId,
    ) => ReturnType<(typeof ProjectionSnapshotQuery.Service)["getThreadShellById"]>;
  }) =>
  (
    event: OrchestrationEvent,
  ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> => {
    switch (event.type) {
      case "project.created":
      case "project.meta-updated":
        return projectionSnapshotQuery.getProjectShellById(event.payload.projectId).pipe(
          Effect.map((project) =>
            Option.map(project, (nextProject) => ({
              kind: "project-upserted" as const,
              sequence: event.sequence,
              project: nextProject,
            })),
          ),
          Effect.catch(() => Effect.succeed(Option.none())),
        );
      case "project.deleted":
        return Effect.succeed(
          Option.some({
            kind: "project-removed" as const,
            sequence: event.sequence,
            projectId: event.payload.projectId,
          }),
        );
      case "thread.deleted":
      case "thread.archived":
        return Effect.succeed(
          Option.some({
            kind: "thread-removed" as const,
            sequence: event.sequence,
            threadId: event.payload.threadId,
          }),
        );
      case "thread.unarchived":
        return projectionSnapshotQuery.getThreadShellById(event.payload.threadId).pipe(
          Effect.map((thread) =>
            Option.map(thread, (nextThread) => ({
              kind: "thread-upserted" as const,
              sequence: event.sequence,
              thread: nextThread,
            })),
          ),
          Effect.catch(() => Effect.succeed(Option.none())),
        );
      default:
        if (event.aggregateKind !== "thread") {
          return Effect.succeed(Option.none());
        }
        return projectionSnapshotQuery.getThreadShellById(ThreadId.make(event.aggregateId)).pipe(
          Effect.map((thread) =>
            Option.map(thread, (nextThread) => ({
              kind: "thread-upserted" as const,
              sequence: event.sequence,
              thread: nextThread,
            })),
          ),
          Effect.catch(() => Effect.succeed(Option.none())),
        );
    }
  };

/**
 * Provider extensions (plugins, skills, MCP connections, marketplaces): its own
 * RPC group and layer (WsProviderExtensionsRpcGroup), merged in makeWsRpcLayer.
 */
const ProviderExtensionsRpcLayer = WsProviderExtensionsRpcGroup.toLayer(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const serverSettings = yield* ServerSettingsService;
    const providerRegistry = yield* ProviderRegistry;
    const providerService = yield* ProviderService;

    const loadProviderExtensionSettings = serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderExtensionsError({
            message: cause.message,
            cause,
          }),
      ),
    );
    // Settings changed a provider's plugins, MCP servers, or skills. Its open sessions pick that up
    // before their next turn (see ProviderAdapter.noteExtensionsChanged).
    const noteExtensionsChanged = (input: { readonly providerInstanceId: ProviderInstanceId }) =>
      providerService.noteExtensionsChanged({ providerInstanceId: input.providerInstanceId });

    return WsProviderExtensionsRpcGroup.of({
      [WS_METHODS.serverGetProviderExtensions]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverGetProviderExtensions,
          Effect.gen(function* () {
            const [settings, providers] = yield* Effect.all(
              [serverSettings.getSettings, providerRegistry.getProviders],
              { concurrency: "unbounded" },
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderExtensionsError({
                    message: cause.message,
                    cause,
                  }),
              ),
            );
            return yield* readProviderExtensionsInventory({
              request: input,
              settings,
              providers,
              stateDir: config.stateDir,
            });
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverStartProviderExtensionMcpOAuth]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverStartProviderExtensionMcpOAuth,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* startProviderExtensionMcpOAuth({
              request: input,
              settings,
              stateDir: config.stateDir,
              onCompleted: () => noteExtensionsChanged(input),
            });
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverGetProviderExtensionOperationStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverGetProviderExtensionOperationStatus,
          getProviderExtensionOperationStatus(input),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverReloadProviderExtensionMcpServers]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReloadProviderExtensionMcpServers,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* reloadProviderExtensionMcpServers({ request: input, settings }).pipe(
              Effect.tap(() => noteExtensionsChanged(input)),
            );
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverSaveProviderExtensionMcpServer]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverSaveProviderExtensionMcpServer,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* saveProviderExtensionMcpServer({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverRemoveProviderExtensionMcpServer]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverRemoveProviderExtensionMcpServer,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* removeProviderExtensionMcpServer({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverSetProviderExtensionMcpServerEnabled]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverSetProviderExtensionMcpServerEnabled,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* setProviderExtensionMcpServerEnabled({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverSetProviderExtensionMcpToolPolicy]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverSetProviderExtensionMcpToolPolicy,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* setProviderExtensionMcpToolPolicy({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverSetProviderExtensionMcpServerPreload]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverSetProviderExtensionMcpServerPreload,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* setProviderExtensionMcpServerPreload({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverSetProviderExtensionSkillEnabled]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverSetProviderExtensionSkillEnabled,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* setProviderExtensionSkillEnabled({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverReadProviderExtensionSkill]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReadProviderExtensionSkill,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* readProviderExtensionSkill({ request: input, settings });
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverCreateProviderExtensionSkill]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverCreateProviderExtensionSkill,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* createProviderExtensionSkill({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverDeleteProviderExtensionSkill]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverDeleteProviderExtensionSkill,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* deleteProviderExtensionSkill({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverReadProviderExtensionPlugin]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReadProviderExtensionPlugin,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* readProviderExtensionPlugin({
              request: input,
              settings,
              stateDir: config.stateDir,
            });
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverInstallProviderExtensionPlugin]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverInstallProviderExtensionPlugin,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* installProviderExtensionPlugin({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverUninstallProviderExtensionPlugin]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverUninstallProviderExtensionPlugin,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* uninstallProviderExtensionPlugin({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverSetProviderExtensionPluginEnabled]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverSetProviderExtensionPluginEnabled,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* setProviderExtensionPluginEnabled({
              request: input,
              settings,
              stateDir: config.stateDir,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverUpdateProviderExtensionPlugin]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverUpdateProviderExtensionPlugin,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* updateProviderExtensionPlugin({ request: input, settings }).pipe(
              Effect.tap(() => noteExtensionsChanged(input)),
            );
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverRefreshProviderExtensionPluginMarketplaces]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverRefreshProviderExtensionPluginMarketplaces,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* refreshProviderExtensionPluginMarketplaces({
              request: input,
              settings,
            }).pipe(Effect.tap(() => noteExtensionsChanged(input)));
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverAddProviderExtensionMarketplace]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverAddProviderExtensionMarketplace,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* addProviderExtensionMarketplace({ request: input, settings });
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverRemoveProviderExtensionMarketplace]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverRemoveProviderExtensionMarketplace,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* removeProviderExtensionMarketplace({ request: input, settings }).pipe(
              Effect.tap(() => noteExtensionsChanged(input)),
            );
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverCallProviderExtensionMcpTool]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverCallProviderExtensionMcpTool,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* callProviderExtensionMcpTool({ request: input, settings });
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverReadProviderExtensionMcpResource]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReadProviderExtensionMcpResource,
          Effect.gen(function* () {
            const settings = yield* loadProviderExtensionSettings;
            return yield* readProviderExtensionMcpResource({ request: input, settings });
          }),
          { "rpc.aggregate": "server" },
        ),
    });
  }),
);

const PullRequestsRpcLayer = WsPullRequestsRpcGroup.toLayer(
  Effect.gen(function* () {
    const pullRequests = yield* PullRequestService;
    const pullRequestObservations = yield* PullRequestObservations;
    return WsPullRequestsRpcGroup.of({
      [WS_METHODS.pullRequestsList]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsList, pullRequests.list(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsStreamList]: (input) =>
        observeRpcStream(
          WS_METHODS.pullRequestsStreamList,
          Stream.callback<PullRequestListProgress, PullRequestServiceError>((queue) => {
            let sentProjects = false;
            return pullRequests
              .list(input, (project) => {
                sentProjects = true;
                Queue.offerUnsafe(queue, project);
              })
              .pipe(
                Effect.matchCauseEffect({
                  onFailure: (cause) => Queue.failCause(queue, cause),
                  onSuccess: (result) =>
                    Queue.offer(queue, {
                      kind: "complete",
                      result: sentProjects
                        ? {
                            ...result,
                            entries: result.entries.filter((entry) => entry.origin !== "workspace"),
                          }
                        : result,
                    }).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid),
                }),
              );
          }),
          { "rpc.aggregate": "pullRequests" },
        ),
      [WS_METHODS.pullRequestsLookup]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsLookup, pullRequests.lookup(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsSubscribeObservations]: (_input) =>
        observeRpcStreamEffect(
          WS_METHODS.pullRequestsSubscribeObservations,
          Effect.succeed(pullRequestObservations.stream),
          { "rpc.aggregate": "pullRequests" },
        ),
      [WS_METHODS.pullRequestsDetail]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsDetail, pullRequests.detail(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsActivity]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsActivity, pullRequests.activity(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsDiff]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsDiff, pullRequests.diff(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsSetFileViewed]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsSetFileViewed, pullRequests.setFileViewed(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsComment]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsComment, pullRequests.comment(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsRunAction]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsRunAction, pullRequests.runAction(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsSubmitReview]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsSubmitReview, pullRequests.submitReview(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsReplyToThread]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsReplyToThread, pullRequests.replyToThread(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsSetThreadResolution]: (input) =>
        observeRpcEffect(
          WS_METHODS.pullRequestsSetThreadResolution,
          pullRequests.setThreadResolution(input),
          { "rpc.aggregate": "pullRequests" },
        ),
      [WS_METHODS.pullRequestsSetReaction]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsSetReaction, pullRequests.setReaction(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsUpdate]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsUpdate, pullRequests.update(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsUpdateComment]: (input) =>
        observeRpcEffect(WS_METHODS.pullRequestsUpdateComment, pullRequests.updateComment(input), {
          "rpc.aggregate": "pullRequests",
        }),
      [WS_METHODS.pullRequestsReviewerCandidates]: (input) =>
        observeRpcEffect(
          WS_METHODS.pullRequestsReviewerCandidates,
          pullRequests.reviewerCandidates(input),
          { "rpc.aggregate": "pullRequests" },
        ),
      [WS_METHODS.pullRequestsRequestReviewers]: (input) =>
        observeRpcEffect(
          WS_METHODS.pullRequestsRequestReviewers,
          pullRequests.requestReviewers(input),
          { "rpc.aggregate": "pullRequests" },
        ),
    });
  }),
);

/** Open to every paired device, as project actions and the terminal are. */
const ProjectChecksRpcLayer = WsProjectChecksRpcGroup.toLayer(
  Effect.gen(function* () {
    const checks = yield* makeProjectChecks;
    const inspectWorktreePorts = yield* makeInspectWorktreePorts;
    const aggregate = { "rpc.aggregate": "projectChecks" } as const;
    return WsProjectChecksRpcGroup.of({
      [WS_METHODS.projectChecksInspect]: (input) =>
        observeRpcEffect(WS_METHODS.projectChecksInspect, checks.inspect(input), aggregate),
      [WS_METHODS.projectChecksTry]: (input) =>
        observeRpcStream(
          WS_METHODS.projectChecksTry,
          Stream.fromEffect(checks.tryCommand(input)),
          aggregate,
        ),
      [WS_METHODS.worktreePortsInspect]: (input) =>
        observeRpcEffect(WS_METHODS.worktreePortsInspect, inspectWorktreePorts(input), {
          "rpc.aggregate": "worktreePorts",
        }),
    });
  }),
).pipe(Layer.provide(VerificationRunnerLive));

/** Open to every paired device: one can already remove worktrees and open a terminal. */
const StorageRpcLayer = WsStorageRpcGroup.toLayer(
  Effect.gen(function* () {
    const storage = yield* StorageInsights;
    const aggregate = { "rpc.aggregate": "storage" } as const;
    return WsStorageRpcGroup.of({
      [WS_METHODS.storageReadSpace]: () =>
        observeRpcEffect(WS_METHODS.storageReadSpace, storage.readSpace, aggregate),
      [WS_METHODS.storageSubscribe]: (input) =>
        observeRpcStream(WS_METHODS.storageSubscribe, storage.subscribe(input), aggregate),
      [WS_METHODS.storageScan]: () =>
        observeRpcEffect(WS_METHODS.storageScan, storage.scan, aggregate),
      [WS_METHODS.storageCancelScan]: () =>
        observeRpcEffect(WS_METHODS.storageCancelScan, storage.cancelScan, aggregate),
      [WS_METHODS.storageRun]: (input) =>
        observeRpcEffect(WS_METHODS.storageRun, storage.run(input), aggregate),
      [WS_METHODS.storageUseDrive]: (input) =>
        observeRpcEffect(WS_METHODS.storageUseDrive, storage.useDrive(input), aggregate),
      [WS_METHODS.storageMovePictures]: (input) =>
        observeRpcEffect(WS_METHODS.storageMovePictures, storage.movePictures(input), aggregate),
      [WS_METHODS.storageSubscribeLowSpace]: () =>
        observeRpcStream(WS_METHODS.storageSubscribeLowSpace, storage.lowSpace, aggregate),
      [WS_METHODS.storageMarkLowSpaceSeen]: ({ ids }) =>
        observeRpcEffect(
          WS_METHODS.storageMarkLowSpaceSeen,
          storage.markLowSpaceSeen(ids),
          aggregate,
        ),
    });
  }),
);

const IssuesRpcLayer = WsIssuesRpcGroup.toLayer(
  Effect.gen(function* () {
    const issues = yield* IssueService;
    const sourceControlAuthEvents = yield* Effect.serviceOption(SourceControlAuthEvents);
    const notifyAuthChanged = Option.isSome(sourceControlAuthEvents)
      ? sourceControlAuthEvents.value.notifyChanged.pipe(Effect.asVoid, Effect.ignore)
      : Effect.void;
    return WsIssuesRpcGroup.of({
      [WS_METHODS.issuesList]: (input) =>
        observeRpcEffect(WS_METHODS.issuesList, issues.list(input), { "rpc.aggregate": "issues" }),
      [WS_METHODS.issuesDetail]: (input) =>
        observeRpcEffect(WS_METHODS.issuesDetail, issues.detail(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesComments]: (input) =>
        observeRpcEffect(WS_METHODS.issuesComments, issues.comments(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesCandidates]: (input) =>
        observeRpcEffect(WS_METHODS.issuesCandidates, issues.candidates(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesCreate]: (input) =>
        observeRpcEffect(WS_METHODS.issuesCreate, issues.create(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesComment]: (input) =>
        observeRpcEffect(WS_METHODS.issuesComment, issues.comment(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesUpdate]: (input) =>
        observeRpcEffect(WS_METHODS.issuesUpdate, issues.update(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesUpdateComment]: (input) =>
        observeRpcEffect(WS_METHODS.issuesUpdateComment, issues.updateComment(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesSetState]: (input) =>
        observeRpcEffect(WS_METHODS.issuesSetState, issues.setState(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesSetReaction]: (input) =>
        observeRpcEffect(WS_METHODS.issuesSetReaction, issues.setReaction(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesSubscribeSeen]: () =>
        observeRpcStream(WS_METHODS.issuesSubscribeSeen, issues.subscribeSeen, {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesUpdateSeen]: (input) =>
        observeRpcEffect(WS_METHODS.issuesUpdateSeen, issues.updateSeen(input), {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesJiraStatus]: () =>
        observeRpcEffect(WS_METHODS.issuesJiraStatus, issues.jiraStatus, {
          "rpc.aggregate": "issues",
        }),
      [WS_METHODS.issuesJiraSaveCredentials]: (input) =>
        observeRpcEffect(
          WS_METHODS.issuesJiraSaveCredentials,
          issues.jiraSaveCredentials(input).pipe(Effect.tap(() => notifyAuthChanged)),
          { "rpc.aggregate": "issues" },
        ),
      [WS_METHODS.issuesJiraClearCredentials]: (input) =>
        observeRpcEffect(
          WS_METHODS.issuesJiraClearCredentials,
          issues.jiraClearCredentials(input).pipe(Effect.tap(() => notifyAuthChanged)),
          { "rpc.aggregate": "issues" },
        ),
    });
  }),
);

const CiRpcLayer = WsCiRpcGroup.toLayer(
  Effect.gen(function* () {
    const ci = yield* CiService;
    const alerts = yield* CiFailureAlerts;
    const insights = yield* CiInsights;
    const aggregate = { "rpc.aggregate": "ci" };
    return WsCiRpcGroup.of({
      [WS_METHODS.ciRepositories]: (input) =>
        observeRpcEffect(WS_METHODS.ciRepositories, ci.repositories(input), aggregate),
      [WS_METHODS.ciRuns]: (input) =>
        observeRpcEffect(WS_METHODS.ciRuns, ci.runs(input), aggregate),
      [WS_METHODS.ciRun]: (input) => observeRpcEffect(WS_METHODS.ciRun, ci.run(input), aggregate),
      [WS_METHODS.ciJobLog]: (input) =>
        observeRpcEffect(WS_METHODS.ciJobLog, ci.jobLog(input), aggregate),
      [WS_METHODS.ciWorkflows]: (input) =>
        observeRpcEffect(WS_METHODS.ciWorkflows, ci.workflows(input), aggregate),
      [WS_METHODS.ciRefs]: (input) =>
        observeRpcEffect(WS_METHODS.ciRefs, ci.refs(input), aggregate),
      [WS_METHODS.ciDispatch]: (input) =>
        observeRpcEffect(WS_METHODS.ciDispatch, ci.dispatch(input), aggregate),
      [WS_METHODS.ciRunAction]: (input) =>
        observeRpcEffect(WS_METHODS.ciRunAction, ci.runAction(input), aggregate),
      [WS_METHODS.ciInsights]: (input) =>
        observeRpcEffect(WS_METHODS.ciInsights, insights.insights(input), aggregate),
      [WS_METHODS.ciInsightJobs]: (input) =>
        observeRpcEffect(WS_METHODS.ciInsightJobs, insights.insightJobs(input), aggregate),
      [WS_METHODS.ciSubscribeAlerts]: (input) =>
        observeRpcStream(WS_METHODS.ciSubscribeAlerts, alerts.snapshots(input), aggregate),
      [WS_METHODS.ciUpdateAlerts]: (input) =>
        observeRpcEffect(WS_METHODS.ciUpdateAlerts, alerts.updateAlerts(input), aggregate),
    });
  }),
);

const EventTasksRpcLayer = WsEventTasksRpcGroup.toLayer(
  Effect.gen(function* () {
    const scheduledTasks = yield* ScheduledTasks;
    return WsEventTasksRpcGroup.of({
      // Event tasks: the same callers as the
      // scheduled-task calls above, paired phones included.
      [WS_METHODS.scheduledTasksWebhookAddress]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksWebhookAddress,
          scheduledTasks.webhookAddress(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksRotateWebhookAddress]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksRotateWebhookAddress,
          scheduledTasks.rotateWebhookAddress(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksSetWebhookSigningSecret]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksSetWebhookSigningSecret,
          scheduledTasks.setWebhookSigningSecret(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksRevealWebhookSigningSecret]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksRevealWebhookSigningSecret,
          scheduledTasks.revealWebhookSigningSecret(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksGitHubContext]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksGitHubContext,
          scheduledTasks.gitHubContext(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksConnectGitHub]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksConnectGitHub,
          scheduledTasks.connectGitHub(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksDisconnectGitHub]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksDisconnectGitHub,
          scheduledTasks.disconnectGitHub(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksDismissWebhookAddressChange]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksDismissWebhookAddressChange,
          scheduledTasks.dismissWebhookAddressChange(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksListWebhookEvents]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksListWebhookEvents,
          scheduledTasks.listWebhookEvents(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksWebhookEvent]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksWebhookEvent,
          scheduledTasks.webhookEvent(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
      [WS_METHODS.scheduledTasksTestWebhook]: (input) =>
        observeRpcEffect(WS_METHODS.scheduledTasksTestWebhook, scheduledTasks.testWebhook(input), {
          "rpc.aggregate": "scheduledTasks",
        }),
      [WS_METHODS.scheduledTasksRunWithWebhookEvent]: (input) =>
        observeRpcEffect(
          WS_METHODS.scheduledTasksRunWithWebhookEvent,
          scheduledTasks.runWithWebhookEvent(input),
          { "rpc.aggregate": "scheduledTasks" },
        ),
    });
  }),
);

/** Every RPC the WebSocket serves, for one connection. */
const makeWsRpcLayer = (
  currentSession: {
    readonly connectedFrom?: string | undefined;
    readonly localDesktopRenderer: boolean;
    readonly sessionId: AuthSessionId;
    readonly role: "owner" | "client";
    readonly method: ServerAuthSessionMethod;
    readonly subject: string;
    readonly client: AuthClientMetadata;
  },
  viewerId: string,
  sentFromRef: Ref.Ref<MessageSentFrom | undefined>,
  devicePlace: MessageSentFrom["place"],
  subscribeShell: SharedShellSubscribe,
  choiceDrafts: ChoiceDrafts,
  idleUpdates: IdleUpdates,
) =>
  Layer.mergeAll(
    makeCoreRpcLayer(
      currentSession,
      viewerId,
      sentFromRef,
      devicePlace,
      subscribeShell,
      choiceDrafts,
      idleUpdates,
    ),
    ProviderExtensionsRpcLayer,
    makeOutsideAgentsRpcLayer(currentSession.role),
    ThemesRpcLayer,
    ThemeShowcaseRpcLayer,
    MovesRpcLayer,
    ThemeVsCodeRpcLayer,
    makeDeviceRpcLayer(viewerId),
    makePresenceRpcLayer(viewerId, sessionIsComputer(currentSession)),
    CheckReceiptsRpcLayer,
    makeComputerRpcLayer(currentSession),
    LinkedThreadsRpcLayer,
    makeChatReadsRpcLayer(currentSession),
    SwarmRpcLayer,
    ProjectSetupsRpcLayer,
    PullRequestsRpcLayer,
    IssuesRpcLayer,
    CiRpcLayer,
    ProjectChecksRpcLayer,
    StorageRpcLayer,
    EventTasksRpcLayer,
  );

/** A thread's check results against its code and pull request. Open to every paired device. */
const CheckReceiptsRpcLayer = WsCheckReceiptsRpcGroup.toLayer(
  Effect.gen(function* () {
    const checkReceipts = yield* CheckReceipts;
    return WsCheckReceiptsRpcGroup.of({
      [WS_METHODS.checkReceiptsSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.checkReceiptsSubscribe,
          checkReceipts.subscribe(input.threadId),
          { "rpc.aggregate": "checkReceipts" },
        ),
      [WS_METHODS.checkReceiptsRefresh]: (input) =>
        observeRpcEffect(WS_METHODS.checkReceiptsRefresh, checkReceipts.refresh(input.threadId), {
          "rpc.aggregate": "checkReceipts",
        }),
      [WS_METHODS.checkReceiptsAddToPullRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.checkReceiptsAddToPullRequest,
          checkReceipts.addToPullRequest(input),
          { "rpc.aggregate": "checkReceipts" },
        ),
    });
  }),
);

const makePresenceRpcLayer = (viewerId: string, computer: boolean) =>
  WsPresenceRpcGroup.toLayer(
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const pushAlerts = yield* PushAlerts;
      return WsPresenceRpcGroup.of({
        [WS_METHODS.presenceSuggestionRetry]: (input) =>
          suggestionRetryPresence(config).subscribe(input.threadId, input.turnId),
        [WS_METHODS.presenceSetViewing]: (input) =>
          pushAlerts.setViewing(viewerId, input.threadId, computer),
        // Only a computer's use says the user is at one, whatever a client asks.
        [WS_METHODS.presenceNoteActive]: (input) =>
          computer ? pushAlerts.noteComputerActive(input.idleMs) : Effect.void,
      });
    }),
  );

const makeCoreRpcLayer = (
  currentSession: {
    readonly connectedFrom?: string | undefined;
    readonly sessionId: AuthSessionId;
    readonly role: "owner" | "client";
    readonly method: ServerAuthSessionMethod;
    readonly subject: string;
    readonly client: AuthClientMetadata;
  },
  /** This connection, as a terminal viewer (who controls a tab's size and replies). */
  viewerId: string,
  /** The device this connection signs in as, kept current (followDeviceName). */
  sentFromRef: Ref.Ref<MessageSentFrom | undefined>,
  /** Where that device is (sessionDevicePlace), worked out once per connection. */
  devicePlace: MessageSentFrom["place"],
  /** Server-shared coalesced shell stream fanout. */
  subscribeShell: SharedShellSubscribe,
  choiceDrafts: ChoiceDrafts,
  idleUpdates: IdleUpdates,
) =>
  WsCoreRpcGroup.toLayer(
    Effect.gen(function* () {
      const currentSessionId = currentSession.sessionId;
      const fleetUpdates = yield* makeFleetUpdates(currentSession, idleUpdates);
      const realtimeVoiceDevices = yield* Effect.serviceOption(RealtimeVoiceDevices);
      // Access management is owner-only. Everything else stays open to client
      // sessions: a paired device is meant to use projects, turns, terminals.
      const requireOwner = ownerOnly(currentSession.role);
      const relayHost = yield* RelayHost;
      const pushAlerts = yield* PushAlerts;
      const computerLinks = yield* ComputerLinks;
      const scheduledTasks = yield* ScheduledTasks;
      const projectContext = yield* ProjectContext;
      const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
      const secretScrubber = yield* SecretScrubber;
      const agentPages = yield* AgentPages;
      const mcpApps = yield* McpApps;
      const commandRuns = yield* CommandRuns;
      const agentSettingsChanges = yield* AgentSettingsChanges;
      const agentSecretRequests = yield* AgentSecretRequests;
      const threadSearch = yield* ThreadSearch;
      const threadStorageEstimatorOption = yield* Effect.serviceOption(ThreadStorageEstimator);
      const usage = yield* UsageService;
      const orchestrationEngine = yield* OrchestrationEngineService;
      const pictureStore = yield* PictureStore;
      const threadBootstrap = yield* ThreadBootstrap;
      const checkpointDiffQuery = yield* CheckpointDiffQuery;
      const projectMedia = yield* ProjectMedia;
      const checkpointRevert = yield* CheckpointRevert;
      const keybindings = yield* Keybindings;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const gitWorkflow = yield* GitWorkflowService;
      const standbyWorktreePool = yield* Effect.serviceOption(StandbyWorktreePool);
      const worktreeAutoCleanupSweeper = yield* Effect.serviceOption(WorktreeAutoCleanupSweeper);
      const worktreeCleanupScripts = yield* WorktreeCleanupScripts;
      const gitAuthRemediation = yield* GitAuthRemediationService;
      const pullRequests = yield* PullRequestService;
      const vcsProvisioning = yield* VcsProvisioningService;
      const previewAutomationBroker = yield* PreviewAutomationBroker;
      const previewTunnel = yield* PreviewTunnel;
      const localServers = yield* LocalServers;
      const vcsStatusBroadcaster = yield* VcsStatusBroadcaster;
      const terminalManager = yield* TerminalManager;
      const providerAuthSessions = yield* ProviderAuthSessions;
      const providerAccounts = yield* ProviderAccounts;
      const acpRegistryAgents = yield* AcpRegistryAgents;
      const dictation = yield* DictationService;
      const providerCommandReactor = yield* ProviderCommandReactor;
      const providerRegistry = yield* ProviderRegistry;
      const providerService = yield* ProviderService;
      const providerSessionReaper = Option.getOrUndefined(
        yield* Effect.serviceOption(ProviderSessionReaper),
      );
      const noteThreadFocused = (threadId: ThreadId) =>
        providerSessionReaper?.noteThreadFocused !== undefined
          ? providerSessionReaper.noteThreadFocused(threadId).pipe(Effect.ignore)
          : Effect.void;
      const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
      const config = yield* ServerConfig;
      const mayAllow = mayAllowRequests(currentSession, config.mode);
      const fileSystem = yield* FileSystem.FileSystem;
      const lifecycleEvents = yield* ServerLifecycleEvents;
      const serverSettings = yield* ServerSettingsService;
      const startup = yield* ServerRuntimeStartup;
      const workspaceEntries = yield* WorkspaceEntries;
      const workspaceFileSystem = yield* WorkspaceFileSystem;
      const projectFaviconResolver = yield* ProjectFaviconResolver;
      const repositoryIdentityResolver = yield* RepositoryIdentityResolver;
      const serverEnvironment = yield* ServerEnvironment;
      const serverAuth = yield* ServerAuth;
      const sourceControlDiscovery = yield* SourceControlDiscoveryLayer.SourceControlDiscovery;
      const sourceControlToolMaintenance =
        yield* SourceControlToolMaintenance.SourceControlToolMaintenance;
      const githubAuth = yield* GitHubAuth.GitHubAuth;
      const gitlabAuth = yield* GitLabAuth.GitLabAuth;
      const azureDevOpsAuth = yield* AzureDevOpsAuth.AzureDevOpsAuth;
      const bitbucketApi = yield* BitbucketApi.BitbucketApi;
      const giteaApi = yield* GiteaApi.GiteaApi;
      const sourceControlAuthEvents = yield* Effect.serviceOption(SourceControlAuthEvents);
      const issueService = yield* Effect.serviceOption(IssueService);
      const ciService = yield* Effect.serviceOption(CiService);
      const ciFailureAlerts = yield* Effect.serviceOption(CiFailureAlerts);
      const sourceControlProviderRegistry = yield* Effect.serviceOption(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
      );
      const invalidateSocketSourceControlProviderCache =
        Option.isSome(sourceControlProviderRegistry) &&
        sourceControlProviderRegistry.value.invalidateCache
          ? sourceControlProviderRegistry.value.invalidateCache.pipe(Effect.ignore)
          : Effect.void;
      const invalidateSourceControlAuthCaches = Effect.gen(function* () {
        yield* invalidateSocketSourceControlProviderCache;
        if (Option.isSome(sourceControlAuthEvents)) {
          yield* sourceControlAuthEvents.value.notifyChanged;
        } else {
          if (pullRequests.invalidateAuthCaches) {
            yield* pullRequests.invalidateAuthCaches;
          }
          if (Option.isSome(issueService)) {
            yield* issueService.value.invalidateAuthCaches;
          }
          if (Option.isSome(ciService)) {
            yield* ciService.value.invalidateAuthCaches;
          }
          if (Option.isSome(ciFailureAlerts)) {
            yield* ciFailureAlerts.value.invalidateAuthCaches;
          }
          if (repositoryIdentityResolver.invalidateAuthCache) {
            yield* repositoryIdentityResolver.invalidateAuthCache;
          }
        }
      }).pipe(Effect.ignore);
      const problemReports = yield* ProblemReports.ProblemReports;
      const analytics = yield* AnalyticsService;
      const repositoryStars = yield* RepositoryStars.RepositoryStars;
      const automaticGitFetchInterval = serverSettings.getSettings.pipe(
        Effect.map((settings) => settings.automaticGitFetchInterval),
        Effect.catch((cause) =>
          Effect.logWarning("Failed to read automatic Git fetch interval setting", {
            detail: cause.message,
          }).pipe(Effect.as(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
        ),
      );
      const sourceControlRepositories = yield* SourceControlRepositoryService;
      const bootstrapCredentials = yield* BootstrapCredentialService;
      const sessions = yield* SessionCredentialService;
      // The device as it is named now: a rename applies from its next
      // message, without reconnecting. Messages read it as they're sent (a
      // rename that answered is always seen); voice, whose audio comes too
      // often for that, reads `sentFromRef`, which the socket keeps current.
      const currentSentFrom = sessions.clientOf(currentSessionId).pipe(
        Effect.flatMap((client) =>
          Option.isSome(client)
            ? Ref.setAndGet(
                sentFromRef,
                messageSentFromSession({ ...currentSession, client: client.value }, devicePlace),
              )
            : Ref.get(sentFromRef),
        ),
        Effect.catch(() => Ref.get(sentFromRef)),
      );
      const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
      const readBackgroundRunOutput = makeBackgroundRunOutputReader(
        projectionSnapshotQuery,
        secretScrubber,
      );
      const workflowRunRequests = makeWorkflowRunRequests({
        projectionSnapshotQuery,
        providerService,
      });
      const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
      const threadCpuUsage = yield* ThreadCpuUsage;
      const stallMonitor = yield* StallMonitor.StallMonitor;

      const loadAuthAccessSnapshot = () =>
        Effect.all({
          pairingLinks: serverAuth.listPairingLinks().pipe(Effect.orDie),
          clientSessions: serverAuth.listClientSessions(currentSessionId).pipe(Effect.orDie),
        });

      /**
       * The device list, then its changes. Subscribed before the list is
       * read, so a change landing in between (a rename, a removal) follows
       * it instead of being lost.
       */
      const authAccessStream = Effect.gen(function* () {
        const bootstrapChanges = yield* bootstrapCredentials.subscribeChanges;
        const sessionChanges = yield* sessions.subscribeChanges;
        const initialSnapshot = yield* loadAuthAccessSnapshot();
        const revisionRef = yield* Ref.make(1);
        const accessChanges: Stream.Stream<BootstrapCredentialChange | SessionCredentialChange> =
          Stream.merge(bootstrapChanges, sessionChanges).pipe(
            // Same visibility rule as ServerAuth.listClientSessions: internal
            // machine-to-machine sessions never reach device-list subscribers.
            Stream.filter(
              (change) =>
                change.type !== "clientUpserted" ||
                change.clientSession.sessionId === currentSessionId ||
                !isInternalClientSession(change.clientSession),
            ),
          );
        const liveEvents: Stream.Stream<AuthAccessStreamEvent> = accessChanges.pipe(
          Stream.mapEffect((change) =>
            Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
              Effect.map((revision) => toAuthAccessStreamEvent(change, revision, currentSessionId)),
            ),
          ),
        );
        return Stream.concat(
          Stream.make({
            version: 1 as const,
            revision: 1,
            type: "snapshot" as const,
            payload: initialSnapshot,
          }),
          liveEvents,
        );
      });

      const enrichProjectEvent = (
        event: OrchestrationEvent,
      ): Effect.Effect<OrchestrationEvent, never, never> => {
        switch (event.type) {
          case "project.created":
            return repositoryIdentityResolver.resolve(event.payload.workspaceRoot).pipe(
              Effect.map((repositoryIdentity) => ({
                ...event,
                payload: {
                  ...event.payload,
                  repositoryIdentity,
                },
              })),
            );
          case "project.meta-updated":
            return Effect.gen(function* () {
              const workspaceRoot =
                event.payload.workspaceRoot ??
                Option.match(
                  yield* projectionSnapshotQuery.getProjectShellById(event.payload.projectId),
                  {
                    onNone: () => null,
                    onSome: (project) => project.workspaceRoot,
                  },
                ) ??
                null;
              if (workspaceRoot === null) {
                return event;
              }

              const repositoryIdentity = yield* repositoryIdentityResolver.resolve(workspaceRoot);
              return {
                ...event,
                payload: {
                  ...event.payload,
                  repositoryIdentity,
                },
              } satisfies OrchestrationEvent;
            }).pipe(Effect.catch(() => Effect.succeed(event)));
          default:
            return Effect.succeed(event);
        }
      };

      const enrichOrchestrationEvents = (events: ReadonlyArray<OrchestrationEvent>) =>
        Effect.forEach(events, enrichProjectEvent, { concurrency: 4 });

      // A first send, or a goal set on a draft, that also creates the thread,
      // cuts its worktree and launches its setup script (see ThreadBootstrap).
      const dispatchNormalizedCommand = (
        normalizedCommand: OrchestrationCommand,
      ): Effect.Effect<OrchestrationDispatchResult, OrchestrationDispatchCommandError> => {
        const dispatchEffect =
          normalizedCommand.type === "thread.turn.start" && normalizedCommand.bootstrap
            ? threadBootstrap.runTurnStart(normalizedCommand)
            : normalizedCommand.type === "thread.goal.set" && normalizedCommand.bootstrap
              ? threadBootstrap.runGoalStart(normalizedCommand)
              : orchestrationEngine
                  .dispatch(normalizedCommand)
                  .pipe(
                    Effect.mapError((cause) =>
                      toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
                    ),
                  );

        return startup
          .enqueueCommand(dispatchEffect)
          .pipe(
            Effect.mapError((cause) =>
              toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
            ),
          );
      };

      /**
       * The config as of `rawSettings` (read now when not given). The
       * descriptor is made from the same settings value, so the computer's
       * name always matches the settings sent with it.
       */
      const loadServerConfigWith = Effect.fn("loadServerConfigWith")(function* (
        given?: ServerSettings,
      ) {
        const rawSettings = given ?? (yield* serverSettings.getSettings);
        const keybindingsConfig = yield* keybindings.loadConfigState;
        const providers = yield* providerRegistry.getProviders;
        const settings = redactServerSettingsForClient(rawSettings);
        const environment = serverEnvironment.describe(rawSettings.computerName);
        const auth = yield* serverAuth.getDescriptor();
        const sourceControlAuthRevision = Option.isSome(sourceControlAuthEvents)
          ? yield* sourceControlAuthEvents.value.currentRevision
          : undefined;

        return {
          environment,
          auth,
          fleetIdleUpdates: true,
          fleetBatchUpdates: true,
          ...(fleetUpdates.supported ? { fleetUpdateProtocol: 1 as const } : {}),
          cwd: config.cwd,
          keybindingsConfigPath: config.keybindingsConfigPath,
          ...keybindingsForClients(keybindingsConfig.keybindings),
          issues: keybindingsConfig.issues,
          providers,
          availableEditors: ExternalLauncher.resolveAvailableEditors(
            process.platform,
            process.env,
            ExternalLauncher.macApplicationDirs(),
          ),
          observability: {
            logsDirectoryPath: config.logsDir,
            localTracingEnabled: true,
            ...(config.otlpTracesUrl !== undefined ? { otlpTracesUrl: config.otlpTracesUrl } : {}),
            otlpTracesEnabled: config.otlpTracesUrl !== undefined,
            ...(config.otlpMetricsUrl !== undefined
              ? { otlpMetricsUrl: config.otlpMetricsUrl }
              : {}),
            otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
          },
          settings,
          ...(sourceControlAuthRevision !== undefined ? { sourceControlAuthRevision } : {}),
          ...(mayAllow ? {} : { mayAllowRequests: false }),
        };
      });
      const loadServerConfig = loadServerConfigWith();

      /** Keybinding and provider changes, as the config stream sends them. */
      const liveConfigUpdates: Stream.Stream<ServerConfigStreamEvent> = Stream.merge(
        keybindings.streamChanges.pipe(
          Stream.map((event) => ({
            version: 1 as const,
            type: "keybindingsUpdated" as const,
            payload: {
              ...keybindingsForClients(event.keybindings),
              issues: event.issues,
            },
          })),
        ),
        providerRegistry.streamChanges.pipe(
          Stream.map((providers) => ({
            version: 1 as const,
            type: "providerStatuses" as const,
            payload: { providers },
          })),
          Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
        ),
      );

      /**
       * Settings changes after a snapshot whose computer was named
       * `initialName`. A rename goes out as a whole new snapshot: every
       * client version takes the computer's name from one, while older ones
       * would only store a `settingsUpdated` and keep the old name.
       */
      const configSettingsUpdates = (
        changes: Stream.Stream<ServerSettings>,
        initialName: string | null,
      ): Stream.Stream<ServerConfigStreamEvent> =>
        changes.pipe(
          Stream.mapAccumEffect(
            () => initialName,
            (
              previousName,
              settings,
            ): Effect.Effect<readonly [string | null, ReadonlyArray<ServerConfigStreamEvent>]> => {
              const settingsUpdated: ServerConfigStreamEvent = {
                version: 1,
                type: "settingsUpdated",
                payload: { settings: redactServerSettingsForClient(settings) },
              };
              if (settings.computerName === previousName) {
                return Effect.succeed([previousName, [settingsUpdated]]);
              }
              return loadServerConfigWith(settings).pipe(
                Effect.map(
                  (config) =>
                    [
                      settings.computerName,
                      [{ version: 1, type: "snapshot", config } satisfies ServerConfigStreamEvent],
                    ] as const,
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("couldn't send the renamed computer's config", {
                    cause: Cause.pretty(cause),
                  }).pipe(Effect.as([previousName, [settingsUpdated]] as const)),
                ),
              );
            },
          ),
        );

      const refreshGitStatus = (cwd: string) =>
        vcsStatusBroadcaster
          .refreshStatus(cwd)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

      /**
       * Child threads: archiving a parent archives its settled children in
       * the same command (the decider decides which). Each of them gets the
       * cleanup the named thread gets: its live runtimes stopped, its
       * terminals closed. Found in the events this command wrote; a retried
       * command that wrote none finds none.
       */
      const cleanUpArchivedWith = (input: {
        readonly commandId: CommandId;
        readonly threadId: ThreadId;
        readonly fromSequenceExclusive: number;
        readonly throughSequence: number;
      }) =>
        Effect.gen(function* () {
          const archived = yield* threadsArchivedWith(orchestrationEngine, input);
          if (archived.length === 0) {
            return;
          }
          const liveThreads = new Set(
            (yield* providerService.listSessions())
              .filter((session) => session.status !== "closed")
              .map((session) => sessionKeyThreadId(session.threadId)),
          );
          yield* Effect.forEach(
            archived,
            (threadId) =>
              Effect.gen(function* () {
                if (liveThreads.has(threadId)) {
                  yield* Effect.gen(function* () {
                    const stopCommand = yield* normalizeDispatchCommand({
                      type: "thread.session.stop",
                      commandId: CommandId.make(
                        `session-stop-for-archive:${input.commandId}:${threadId}`,
                      ),
                      threadId,
                      createdAt: yield* nowIso,
                    });
                    // Cleanup: an archive's stop leaves no Stop hold.
                    yield* dispatchNormalizedCommand(
                      stopCommand.type === "thread.session.stop"
                        ? { ...stopCommand, cause: "cleanup" as const }
                        : stopCommand,
                    );
                  }).pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("failed to stop provider session during archive", {
                        threadId,
                        cause,
                      }),
                    ),
                  );
                }
                yield* terminalManager.close({ threadId }).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("failed to close thread terminals after archive", {
                      threadId,
                      error: error.message,
                    }),
                  ),
                );
              }),
            { discard: true },
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to clean up threads archived with their parent", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );

      /**
       * Recheck work that lives outside command state (for example a busy
       * terminal or an unanswered schedule). The queued decision separately
       * binds the answer to the saved turn, target and exact family.
       */
      const checkThreadActionReview = Effect.fn("checkThreadActionReview")(function* (
        input: Extract<OrchestrationCommand, { type: "thread.action.respond" }>,
      ) {
        if (input.action === "dismiss") return;
        if (agentThreadsMode(yield* serverSettings.getSettings) === "off") {
          return yield* new OrchestrationDispatchCommandError({
            message: "Agent thread tools are off.",
          });
        }
        const source = Option.getOrNull(
          yield* projectionSnapshotQuery.getThreadShellById(input.sourceThreadId),
        );
        const changed = new OrchestrationDispatchCommandError({
          message: "This request is no longer current. Check the thread and ask again.",
        });
        if (!source?.latestTurn || source.latestTurn.state !== "completed") return yield* changed;
        const activities = yield* projectionSnapshotQuery.getTurnActivities({
          threadId: source.id,
          turnId: source.latestTurn.turnId,
        });
        const request = pendingThreadActionRequest(activities, source.latestTurn);
        if (
          !request ||
          request.activityId !== input.activityId ||
          request.action !== input.action ||
          request.targetThreadId !== input.threadId
        )
          return yield* changed;
        const ids = new Set([source.id]);
        if (input.action !== "unarchive") {
          ids.add(request.targetThreadId);
          for (const child of request.children) ids.add(child.threadId);
        }
        const busy = new OrchestrationDispatchCommandError({
          message: "Work or a question is still pending. Review the thread before continuing.",
        });
        // Archiving a parent also detaches children archived independently.
        // Only allow archived peers shown as such in this exact request.
        const archivedIds = new Set(
          request.children.filter((child) => child.archived).map((child) => child.threadId),
        );
        if (request.targetArchivedAt !== undefined) archivedIds.add(request.targetThreadId);
        const peers = [...ids].filter((id) => id !== source.id);
        const shells = peers.length
          ? yield* projectionSnapshotQuery.listThreadShells({
              threadIds: peers,
              projectIds: [source.projectId],
              includeArchived: archivedIds.size > 0,
            })
          : [];
        const byId = new Map([source, ...shells].map((shell) => [shell.id, shell]));
        for (const id of ids) {
          const shell = byId.get(id);
          if (!shell || (shell.archivedAt !== null) !== archivedIds.has(id)) return yield* changed;
          if (
            input.action === "delete" &&
            id === input.threadId &&
            shell.archivedAt !== (request.targetArchivedAt ?? null)
          ) {
            return yield* changed;
          }
          if (
            isAutoArchiveProtectedThread({
              ...shell,
              archivedAt: null,
              pinnedAt: id === source.id && id !== input.threadId ? null : shell.pinnedAt,
            })
          )
            return yield* busy;
        }
        const { requests } = yield* scheduledTasks.snapshot;
        if (requests.some((request) => ids.has(request.threadId))) return yield* busy;
        if (input.action !== "unarchive") {
          const terminalIds = new Set([
            request.targetThreadId,
            ...(input.action === "archive"
              ? request.children.filter((child) => !child.archived).map((child) => child.threadId)
              : []),
          ]);
          const held = yield* terminalManager.reserveForThreadAction(
            terminalIds,
            input.action === "delete"
              ? { threadId: input.threadId, commandId: input.commandId }
              : undefined,
          );
          if (!held) {
            return yield* new OrchestrationDispatchCommandError({
              message:
                "Finish or close running terminals in the affected thread before continuing.",
            });
          }
        }
      });

      /**
       * A command as a client sends it, with what an archive brings along
       * (its session stopped, its terminals closed, the children it took with
       * it cleaned up). Scheduled tasks' "Also archive its run threads"
       * archives through here too.
       */
      const dispatchClientCommand = (command: ClientOrchestrationCommand) =>
        Effect.gen(function* () {
          // A request can be declined anywhere. Approval needs a trusted
          // user surface so a locally controlled browser cannot accept it.
          if (
            ((command.type === "thread.peer-message.respond" && command.decision !== "deny") ||
              (command.type === "thread.action.respond" && command.action !== "dismiss")) &&
            !isTrustedComputerApprovalClient(currentSession)
          ) {
            return yield* new OrchestrationDispatchCommandError({
              message: PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL,
            });
          }
          const refusal = mayAllow
            ? undefined
            : yield* allowRefusal(command, projectionSnapshotQuery);
          if (refusal !== undefined) {
            return yield* new OrchestrationDispatchCommandError({ message: refusal });
          }
          const dispatched = yield* normalizeDispatchCommand(command);
          const normalizedCommand = writesUserMessage(dispatched)
            ? withMessageSentFrom(dispatched, yield* currentSentFrom, mayAllow)
            : dispatched;
          if (
            writesUserMessage(normalizedCommand) ||
            normalizedCommand.type === "thread.follow-up.send-now"
          ) {
            yield* previewAutomationBroker.noteUserMessage(normalizedCommand.threadId, viewerId);
          }
          const archiving =
            normalizedCommand.type === "thread.archive" ||
            (normalizedCommand.type === "thread.action.respond" &&
              normalizedCommand.action === "archive");
          // Where the event log stood before an archive, so the threads
          // that archive took with it (a parent's settled children) can
          // be read back from what it wrote.
          const archiveCursor = archiving
            ? yield* projectionSnapshotQuery.getSnapshotSequence().pipe(
                Effect.map(({ snapshotSequence }) => snapshotSequence),
                Effect.catch(() => Effect.succeed(null)),
              )
            : null;
          const shouldStopSessionAfterArchive = archiving
            ? yield* projectionSnapshotQuery.getThreadShellById(normalizedCommand.threadId).pipe(
                Effect.map(
                  Option.match({
                    onNone: () => false,
                    // In a room, the agent that had the last turn can have stopped
                    // while a command another one left keeps that one's runtime up.
                    onSome: ({ session }) =>
                      session !== null &&
                      (session.status !== "stopped" || hasBackgroundWork(session, "room")),
                  }),
                ),
                Effect.catch(() => Effect.succeed(false)),
              )
            : false;
          if (normalizedCommand.type === "thread.action.respond") {
            yield* checkThreadActionReview(normalizedCommand);
          }
          const result = yield* dispatchNormalizedCommand(normalizedCommand);
          // Catch duplicates in the serialized command queue. A replay writes
          // no new events, so it must release the hold without stopping a tab.
          if (result.replayed) {
            return yield* new OrchestrationDispatchCommandError({
              message: "This request is no longer current. Check the thread and ask again.",
            });
          }
          if (archiving) {
            if (shouldStopSessionAfterArchive) {
              yield* Effect.gen(function* () {
                const stopCommand = yield* normalizeDispatchCommand({
                  type: "thread.session.stop",
                  commandId: CommandId.make(
                    `session-stop-for-archive:${normalizedCommand.commandId}`,
                  ),
                  threadId: normalizedCommand.threadId,
                  createdAt: yield* nowIso,
                });

                // Cleanup: an archive's stop leaves no Stop hold.
                yield* dispatchNormalizedCommand(
                  stopCommand.type === "thread.session.stop"
                    ? { ...stopCommand, cause: "cleanup" as const }
                    : stopCommand,
                );
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("failed to stop provider session during archive", {
                    threadId: normalizedCommand.threadId,
                    cause,
                  }),
                ),
              );
            }

            yield* terminalManager.close({ threadId: normalizedCommand.threadId }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to close thread terminals after archive", {
                  threadId: normalizedCommand.threadId,
                  error: error.message,
                }),
              ),
            );

            if (archiveCursor !== null) {
              yield* cleanUpArchivedWith({
                commandId: normalizedCommand.commandId,
                threadId: normalizedCommand.threadId,
                fromSequenceExclusive: archiveCursor,
                throughSequence: result.sequence,
              });
            }
          }
          return result;
        }).pipe(
          Effect.scoped,
          // A disconnect cannot take a queued command back. Keep the hold
          // until its outcome and the associated cleanup are known.
          (work) =>
            command.type === "thread.action.respond" &&
            (command.action === "archive" || command.action === "delete")
              ? Effect.uninterruptible(work)
              : work,
          Effect.mapError((cause) =>
            isOrchestrationDispatchCommandError(cause)
              ? cause
              : new OrchestrationDispatchCommandError({
                  message: "Failed to dispatch orchestration command",
                  cause,
                }),
          ),
        );

      return WsCoreRpcGroup.of({
        [ORCHESTRATION_WS_METHODS.setChoiceDraft]: (input) =>
          observeRpcEffect(ORCHESTRATION_WS_METHODS.setChoiceDraft, choiceDrafts.set(input), {
            "rpc.aggregate": "orchestration",
          }),
        [ORCHESTRATION_WS_METHODS.subscribeChoiceDraft]: (input) =>
          observeRpcStream(
            ORCHESTRATION_WS_METHODS.subscribeChoiceDraft,
            choiceDrafts.subscribe(input),
            { "rpc.aggregate": "orchestration" },
          ),
        // A hint while the user types; open to paired devices, like sending.
        [ORCHESTRATION_WS_METHODS.warmUpTurn]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.warmUpTurn,
            noteThreadFocused(input.threadId).pipe(
              Effect.andThen(providerCommandReactor.warmUp(input)),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        // Zero-session standby hint on empty composer focus.
        [ORCHESTRATION_WS_METHODS.warmUpStandby]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.warmUpStandby,
            noteThreadFocused(input.threadId).pipe(
              Effect.andThen(providerCommandReactor.warmUpStandby(input)),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.dispatchCommand,
            dispatchClientCommand(command),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getTurnDiff]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getTurnDiff,
            checkpointDiffQuery.getTurnDiff(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetTurnDiffError({
                    message: "Failed to load turn diff",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getFullThreadDiff]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getFullThreadDiff,
            checkpointDiffQuery.getFullThreadDiff(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetFullThreadDiffError({
                    message: "Failed to load full thread diff",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getTurnFile]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getTurnFile,
            checkpointDiffQuery.getTurnFile(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetTurnFileError({
                    message: "Failed to read the file at that turn",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.listProjectMedia]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.listProjectMedia,
            projectMedia.listProjectMedia(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationListProjectMediaError({
                    message: "Failed to list this project's media",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.readChatMedia]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.readChatMedia,
            projectMedia.readChatMedia(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationListProjectMediaError({
                    message: "Failed to read this picture",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getRevertPlan]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getRevertPlan,
            checkpointRevert.getRevertPlan(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetRevertPlanError({
                    message:
                      cause._tag === "CheckpointUnavailableError"
                        ? cause.message
                        : "Failed to compute revert plan",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.readArchivedThread]: ({ threadId }) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.readArchivedThread,
            Effect.gen(function* () {
              const detail = yield* projectionSnapshotQuery
                .getThreadDetailById(threadId, { includeArchived: true })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationGetSnapshotError({
                        message: "Failed to read archived thread",
                        cause,
                      }),
                  ),
                );
              if (Option.isNone(detail) || detail.value.archivedAt === null) {
                return yield* new OrchestrationGetSnapshotError({
                  message: "This thread is no longer in the archive.",
                  cause: threadId,
                });
              }
              return { messages: detail.value.messages };
            }),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.searchThreads]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.searchThreads,
            threadSearch.search(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationThreadSearchError({
                    message: "Failed to search thread messages",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.getTurnActivities]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getTurnActivities,
            projectionSnapshotQuery.getTurnActivities(input, { offThread: true }).pipe(
              Effect.flatMap((activities) =>
                input.acceptsStoredPictures
                  ? Effect.succeed(activities)
                  : pictureStore.withBytes(activities),
              ),
              Effect.map((activities) => {
                const sent = input.acceptsPayloadRefs
                  ? shareRepeatedPayloadValues(activities)
                  : activities;
                return sent === activities
                  ? { activities }
                  : { activities: sent, sharedPayloadValues: true as const };
              }),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetTurnActivitiesError({
                    message: "Failed to read the turn's activity",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.replayEvents]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.replayEvents,
            Stream.runCollect(
              orchestrationEngine.readEvents(
                clamp(input.fromSequenceExclusive, {
                  maximum: Number.MAX_SAFE_INTEGER,
                  minimum: 0,
                }),
              ),
            ).pipe(
              Effect.map((events) =>
                Array.from(events).filter((event) => !isServerOnlyEvent(event)),
              ),
              Effect.flatMap(Effect.forEach(pictureStore.eventWithBytes)),
              Effect.flatMap(enrichOrchestrationEvents),
              Effect.mapError(
                (cause) =>
                  new OrchestrationReplayEventsError({
                    message: "Failed to replay orchestration events",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.subscribeShell]: (_input) =>
          observeRpcStream(ORCHESTRATION_WS_METHODS.subscribeShell, subscribeShell(), {
            "rpc.aggregate": "orchestration",
          }),
        [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: (_input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
            projectionSnapshotQuery.getArchivedShellSnapshot().pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration archived shell snapshot load failed", { cause }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to load archived orchestration shell snapshot",
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.estimateThreadStorage]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.estimateThreadStorage,
            Option.isSome(threadStorageEstimatorOption)
              ? threadStorageEstimatorOption.value
                  .estimateThreadStorage(input)
                  .pipe(
                    Effect.tapError((cause) =>
                      Effect.logError("orchestration thread storage estimate failed", { cause }),
                    ),
                  )
              : Effect.fail(
                  new OrchestrationEstimateThreadStorageError({
                    message: "Thread storage estimation is not available on this server",
                  }),
                ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.measureDeletedThreadRecovery]: (input) =>
          observeRpcEffect(
            ORCHESTRATION_WS_METHODS.measureDeletedThreadRecovery,
            Option.isSome(threadStorageEstimatorOption)
              ? threadStorageEstimatorOption.value.measureDeletedThreadRecovery(input).pipe(
                  Effect.tapError((cause) =>
                    Effect.logError("orchestration deleted thread recovery check failed", {
                      cause,
                    }),
                  ),
                )
              : Effect.fail(
                  new OrchestrationEstimateThreadStorageError({
                    message: "Thread storage recovery measurement is not available on this server",
                  }),
                ),
            { "rpc.aggregate": "orchestration" },
          ),
        [ORCHESTRATION_WS_METHODS.subscribeThread]: (input) =>
          observeRpcStreamEffect(
            ORCHESTRATION_WS_METHODS.subscribeThread,
            Effect.succeed(
              Stream.unwrap(
                Effect.gen(function* () {
                  // Subscribe before reading: every event newer than the
                  // sequence a read returns is then guaranteed to reach the
                  // live stream, which drops the ones up to that sequence.
                  const upstreamScope = yield* Scope.make();
                  yield* Effect.addFinalizer(() => Scope.close(upstreamScope, Exit.void));
                  const domainEvents = yield* Scope.provide(
                    orchestrationEngine.subscribeDomainEvents,
                    upstreamScope,
                  );
                  const isThreadEvent = (event: OrchestrationEvent) =>
                    event.aggregateKind === "thread" &&
                    event.aggregateId === input.threadId &&
                    isThreadDetailEvent(event) &&
                    (event.type !== "thread.message-picture-removed" ||
                      input.acceptsPictureRemovals === true);
                  // One at a time: an event must not overtake the one before it.
                  const sentEvents = <E, R>(events: Stream.Stream<OrchestrationEvent, E, R>) =>
                    (input.acceptsStoredPictures
                      ? events
                      : Stream.mapEffect(events, pictureStore.eventWithBytes)
                    ).pipe(Stream.map((event) => ({ kind: "event" as const, event })));
                  // Drain this subscriber's domain-event feed into a bounded
                  // per-thread queue so unrelated threads' events are dropped
                  // right away and a stalled client disconnects to resync
                  // instead of accumulating unbounded events in memory. Closing
                  // `upstreamScope` on overflow immediately releases the PubSub
                  // subscription even if the client stops reading.
                  const liveQueue = yield* Queue.bounded<
                    OrchestrationEvent,
                    OrchestrationGetSnapshotError | Cause.Done
                  >(THREAD_SUBSCRIBER_QUEUE_CAPACITY);
                  yield* Stream.runForEach(domainEvents, (event) => {
                    if (!isThreadEvent(event)) {
                      return Effect.void;
                    }
                    if (!Queue.offerUnsafe(liveQueue, event)) {
                      Queue.failCauseUnsafe(
                        liveQueue,
                        Cause.fail(
                          new OrchestrationGetSnapshotError({
                            message:
                              "Thread subscription fell behind; reconnecting for a fresh snapshot.",
                          }),
                        ),
                      );
                      return Effect.interrupt;
                    }
                    return Effect.void;
                  }).pipe(
                    Effect.ensuring(
                      Effect.sync(() => {
                        Queue.endUnsafe(liveQueue);
                      }).pipe(Effect.andThen(Scope.close(upstreamScope, Exit.void))),
                    ),
                    Effect.forkScoped,
                  );

                  // The buffered and coming events after `sequence`.
                  const liveAfter = (sequence: number) =>
                    Stream.fromQueue(liveQueue).pipe(
                      Stream.filter((event) => event.sequence > sequence),
                      sentEvents,
                    );

                  // Resume from the client's cursor when this thread missed few
                  // events. The gap is counted in this thread's own events: a
                  // cached chat that sat idle while other chats worked replays
                  // a handful of events after a reconnect, instead of
                  // downloading its whole snapshot again.
                  const resumeSequence = input.fromSequenceExclusive;
                  if (resumeSequence !== undefined) {
                    const snapshotSequence = yield* projectionSnapshotQuery
                      .getSnapshotSequence()
                      .pipe(
                        Effect.map(({ snapshotSequence }) => snapshotSequence),
                        Effect.mapError(
                          (cause) =>
                            new OrchestrationGetSnapshotError({
                              message: "Failed to load orchestration snapshot sequence",
                              cause,
                            }),
                        ),
                      );
                    if (resumeSequence <= snapshotSequence) {
                      // Read past snapshotSequence too: the completeness check
                      // must count every stored event after the cursor (see
                      // isCompleteThreadReplay), even ones committed since.
                      const eventsAfterCursor = yield* orchestrationEngine
                        .readThreadEvents({
                          threadId: input.threadId,
                          fromSequenceExclusive: resumeSequence,
                          toSequenceInclusive: Number.MAX_SAFE_INTEGER,
                          limit: ORCHESTRATION_THREAD_RESUME_MAX_EVENTS + 1,
                        })
                        .pipe(
                          Effect.mapError(
                            (cause) =>
                              new OrchestrationGetSnapshotError({
                                message: `Failed to resume thread ${input.threadId}`,
                                cause,
                              }),
                          ),
                        );
                      if (isCompleteThreadReplay(eventsAfterCursor)) {
                        // The hot subscription already buffers everything after
                        // snapshotSequence, so the replay stops there.
                        return Stream.concat(
                          sentEvents(
                            Stream.fromIterable(
                              eventsAfterCursor.filter(
                                (event) =>
                                  event.sequence <= snapshotSequence && isThreadEvent(event),
                              ),
                            ),
                          ),
                          liveAfter(snapshotSequence),
                        );
                      }
                    }
                  }

                  // The thread with the sequence its history was read at, which
                  // can advance during a reconnect. With a read worker the history
                  // is read as of that one commit and off the server's thread:
                  // on a long chat this read can wait seconds for the drive.
                  // The main connection uses the same transaction boundary.
                  // Older services without this method read the sequence first.
                  const snapshot = yield* readThreadDetailSnapshot(
                    projectionSnapshotQuery,
                    input.threadId,
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new OrchestrationGetSnapshotError({
                          message: `Failed to load thread ${input.threadId}`,
                          cause,
                        }),
                    ),
                  );

                  if (Option.isNone(snapshot)) {
                    return yield* new OrchestrationGetSnapshotError({
                      message: `Thread ${input.threadId} was not found`,
                      cause: input.threadId,
                    });
                  }
                  const { snapshotSequence: readAtSequence, thread: threadDetail } = snapshot.value;

                  // Screenshots and outputs ride on a tool call's progress
                  // and completion rows alike; a client that restores shared
                  // values gets each one once.
                  const activities = threadDetail.activities;
                  const wholeActivities = input.acceptsStoredPictures
                    ? activities
                    : yield* pictureStore.withBytes(activities);
                  const sentActivities = input.acceptsPayloadRefs
                    ? shareRepeatedPayloadValues(wholeActivities)
                    : wholeActivities;
                  const sharesValues = sentActivities !== wholeActivities;
                  return Stream.concat(
                    Stream.make({
                      kind: "snapshot" as const,
                      snapshot:
                        sentActivities === activities
                          ? { snapshotSequence: readAtSequence, thread: threadDetail }
                          : {
                              snapshotSequence: readAtSequence,
                              thread: { ...threadDetail, activities: sentActivities },
                              ...(sharesValues ? { sharedPayloadValues: true as const } : {}),
                            },
                    }),
                    liveAfter(readAtSequence),
                  );
                }),
              ),
            ),
            { "rpc.aggregate": "orchestration" },
          ),
        [WS_METHODS.serverGetConfig]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetConfig, loadServerConfig, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverRefreshProviders]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRefreshProviders,
            Effect.promise(() => refreshWindowsPath()).pipe(
              Effect.andThen(
                input.instanceId !== undefined
                  ? // "Check again" on a community agent starts it, whatever it last found.
                    acpRegistryAgents
                      .requestCheck(input.instanceId)
                      .pipe(Effect.andThen(providerRegistry.refreshInstance(input.instanceId)))
                  : providerRegistry.refresh(),
              ),
              Effect.map((providers) => ({ providers })),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverStartProviderReview]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverStartProviderReview,
            Effect.gen(function* () {
              const refusal = mayAllow
                ? undefined
                : yield* reviewRefusal(input.threadId, projectionSnapshotQuery).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderStartReviewError({
                          message: "Failed to read the chat's access level.",
                          cause,
                        }),
                    ),
                  );
              if (refusal !== undefined) {
                return yield* new ProviderStartReviewError({ message: refusal });
              }
              return yield* startProviderReviewForThread(input, {
                providerService,
                projectionSnapshotQuery,
                orchestrationEngine,
                prepareWorktree: providerCommandReactor.prepareWorktree,
              });
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverReadSubagentTranscript]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverReadSubagentTranscript,
            providerService.readSubagentTranscript(input).pipe(
              // Read straight from the provider's files: hide saved keys,
              // as for the next three.
              Effect.map((result) => scrubTranscript(secretScrubber, result)),
              Effect.mapError(
                (error) =>
                  new ProviderSubagentTranscriptError({
                    message:
                      error.message.trim().length > 0
                        ? error.message
                        : "Failed to read the subagent transcript.",
                  }),
              ),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverSendSubagentInput]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSendSubagentInput,
            providerService.sendSubagentInput(input).pipe(
              Effect.mapError((error) => {
                const reason =
                  error._tag === "ProviderAdapterRequestError" &&
                  error.code === "subagent_input_parent_only"
                    ? "parentOnly"
                    : error._tag === "ProviderAdapterRequestError" &&
                        error.code === "subagent_input_invalid_target"
                      ? "invalidTarget"
                      : error._tag === "ProviderValidationError" &&
                          error.code === "subagent_input_unsupported_provider"
                        ? "unsupportedProvider"
                        : error._tag === "ProviderSessionNotFoundError" ||
                            error._tag === "ProviderAdapterSessionNotFoundError" ||
                            error._tag === "ProviderAdapterSessionClosedError"
                          ? "unavailable"
                          : "unknown";
                const message =
                  reason === "parentOnly"
                    ? "Not sent. This agent only accepts messages from its parent."
                    : reason === "unsupportedProvider"
                      ? "Not sent. This provider does not support direct agent messages."
                      : reason === "invalidTarget"
                        ? "Not sent. This agent does not belong to the current conversation."
                        : reason === "unavailable"
                          ? "Not sent. This agent is no longer available."
                          : "Not sent. Could not send this message to the agent.";
                return new ProviderSubagentInputError({ message, reason });
              }),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverListExternalProviderThreads]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverListExternalProviderThreads,
            providerService.listExternalThreads(input).pipe(
              Effect.map((result) => scrubExternalThreadList(secretScrubber, result)),
              Effect.mapError(
                (error) =>
                  new ProviderExternalThreadError({
                    message:
                      error.message.trim().length > 0
                        ? error.message
                        : "Failed to list external sessions.",
                    cause: error,
                  }),
              ),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverImportExternalProviderThread]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverImportExternalProviderThread,
            importExternalProviderThread(input, {
              providerService,
              projectionSnapshotQuery,
              orchestrationEngine,
              secretScrubber,
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverConsumeProviderRateLimitResetCredit]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverConsumeProviderRateLimitResetCredit,
            providerRegistry.consumeRateLimitResetCredit(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverSetProviderDataSharing]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSetProviderDataSharing,
            providerRegistry.setDataSharing(input),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverFleetUpdate]: (input) =>
          observeRpcEffect(WS_METHODS.serverFleetUpdate, fleetUpdates.run(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverUpdateProvider]: (input) =>
          // Through the community agents service: it sends everything but a
          // community agent straight on, and gives a community agent only
          // the recipe the user was shown.
          observeRpcEffect(
            WS_METHODS.serverUpdateProvider,
            acpRegistryAgents.updateProvider(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverResolveProviderUpdateBlockers]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverResolveProviderUpdateBlockers,
            providerMaintenanceRunner.resolveUpdateBlockers(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverUpsertKeybinding]: (rule) =>
          observeRpcEffect(
            WS_METHODS.serverUpsertKeybinding,
            Effect.gen(function* () {
              const keybindingsConfig = yield* keybindings.upsertKeybindingRule(rule);
              return { ...keybindingsForClients(keybindingsConfig), issues: [] };
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverRemoveKeybinding]: (rule) =>
          observeRpcEffect(
            WS_METHODS.serverRemoveKeybinding,
            Effect.gen(function* () {
              const keybindingsConfig = yield* keybindings.removeKeybindingRule(rule);
              return { ...keybindingsForClients(keybindingsConfig), issues: [] };
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverGetSettings]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetSettings,
            serverSettings.getSettings.pipe(Effect.map(redactServerSettingsForClient)),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverUpdateSettings]: ({ patch }) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateSettings,
            Effect.gen(function* () {
              // Every way this patch can be saved below goes through it.
              const refuseReading = (current: { readonly agentChatReading: ChatReadAccess }) =>
                loosensChatReads(current.agentChatReading, patch.agentChatReading) &&
                !mayAllowChatReads(currentSession, config.mode)
                  ? new ServerSettingsError({
                      settingsPath: "<policy>",
                      detail: ALLOW_FROM_ANOTHER_APP,
                    })
                  : undefined;
              if (patchTouchesComputerControlSettings(patch)) {
                if (!isTrustedComputerApprovalClient(currentSession)) {
                  return yield* new ServerSettingsError({
                    settingsPath: "<policy>",
                    detail:
                      "Computer and Chrome control settings can only be changed from the Threadlines desktop app or a paired remote device.",
                  });
                }
                if (
                  (patch.computerAppApprovalMode === "always" &&
                    process.platform !== "darwin" &&
                    !windowsInspectionAvailable(config)) ||
                  (process.platform !== "darwin" && patch.enableComputerUse === true) ||
                  (patch.enableWindowsAppInspection === true &&
                    !windowsInspectionAvailable(config)) ||
                  (patch.enableWindowsAppLaunch === true &&
                    (!windowsLaunchAvailable(config) ||
                      !(
                        patch.enableWindowsAppInspection ??
                        (yield* serverSettings.getSettings).enableWindowsAppInspection
                      ))) ||
                  (patch.enableWindowsForegroundControl === true &&
                    (!windowsForegroundAvailable(config) ||
                      !(
                        patch.enableWindowsAppInspection ??
                        (yield* serverSettings.getSettings).enableWindowsAppInspection
                      ) ||
                      !(
                        patch.enableWindowsAppInteraction ??
                        (yield* serverSettings.getSettings).enableWindowsAppInteraction
                      ))) ||
                  (patch.enableWindowsAppInteraction === true &&
                    (!windowsInteractionAvailable(config) ||
                      !(
                        patch.enableWindowsAppInspection ??
                        (yield* serverSettings.getSettings).enableWindowsAppInspection
                      )))
                ) {
                  return yield* new ServerSettingsError({
                    settingsPath: "<policy>",
                    detail: "This desktop does not support the requested native app access.",
                  });
                }
                if (patch.computerAlwaysAllowedApps !== undefined) {
                  const forbidden = patch.computerAlwaysAllowedApps.find(
                    (bundleId) => isBundleHardBlocked(bundleId) || isBrowserBundle(bundleId),
                  );
                  if (forbidden !== undefined) {
                    return yield* new ServerSettingsError({
                      settingsPath: "<policy>",
                      detail: `Application '${forbidden}' cannot be added to always-allowed apps.`,
                    });
                  }
                }
                // Settings may remove a saved approval. Only the native window picker
                // can attest to a publisher or expand the approved capabilities.
                if (patch.windowsAllowedApps !== undefined) {
                  const requested = patch.windowsAllowedApps;
                  return yield* serverSettings
                    .updateSettingsWith((current) => {
                      if (
                        requested.some(
                          (row) =>
                            !current.windowsAllowedApps.some(
                              (saved) =>
                                saved.bundleId === row.bundleId &&
                                saved.appName === row.appName &&
                                saved.publisher === row.publisher &&
                                saved.access === row.access,
                            ),
                        )
                      )
                        return Effect.fail(
                          new ServerSettingsError({
                            settingsPath: "<policy>",
                            detail: "Approve signed Windows apps from the window picker.",
                          }),
                        );
                      const refused = refuseReading(current);
                      return refused === undefined ? Effect.succeed(patch) : Effect.fail(refused);
                    })
                    .pipe(Effect.map(redactServerSettingsForClient));
                }
              }
              if (patch.agentChatReading !== undefined) {
                return yield* serverSettings
                  .updateSettingsWith((current) => {
                    const refused = refuseReading(current);
                    return refused === undefined ? Effect.succeed(patch) : Effect.fail(refused);
                  })
                  .pipe(Effect.map(redactServerSettingsForClient));
              }
              return yield* serverSettings
                .updateSettings(patch)
                .pipe(Effect.map(redactServerSettingsForClient));
            }),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverAddProviderAccount]: (input) =>
          observeRpcEffect(WS_METHODS.serverAddProviderAccount, providerAccounts.add(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverRemoveProviderAccount]: (input) =>
          observeRpcEffect(WS_METHODS.serverRemoveProviderAccount, providerAccounts.remove(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverListAcpRegistryAgents]: (input) =>
          observeRpcEffect(WS_METHODS.serverListAcpRegistryAgents, acpRegistryAgents.list(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverAddAcpRegistryAgent]: (input) =>
          observeRpcEffect(WS_METHODS.serverAddAcpRegistryAgent, acpRegistryAgents.add(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverRemoveAcpRegistryAgent]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRemoveAcpRegistryAgent,
            acpRegistryAgents.remove(input),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverDiscoverSourceControl]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverDiscoverSourceControl,
            Effect.promise(() => refreshWindowsPath()).pipe(
              Effect.andThen(sourceControlDiscovery.discover),
            ),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetSourceControlSetup]: () =>
          Effect.all({
            tools: sourceControlToolMaintenance.getState,
            githubAuth: githubAuth.getState,
            azureAuth: azureDevOpsAuth.getState,
          }),
        [WS_METHODS.serverStartGitHubAuth]: (input) => githubAuth.start(input),
        [WS_METHODS.serverCancelGitHubAuth]: (input) => githubAuth.cancel(input),
        [WS_METHODS.serverSwitchGitHubAccount]: (input) =>
          observeRpcEffect(WS_METHODS.serverSwitchGitHubAccount, githubAuth.switchAccount(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverStartAzureDevOpsAuth]: () =>
          observeRpcEffect(WS_METHODS.serverStartAzureDevOpsAuth, azureDevOpsAuth.start, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverCancelAzureDevOpsAuth]: () =>
          observeRpcEffect(WS_METHODS.serverCancelAzureDevOpsAuth, azureDevOpsAuth.cancel, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverSignInAzureDevOpsPat]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSignInAzureDevOpsPat,
            azureDevOpsAuth.signInWithPat(input),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverSignOutAzureDevOps]: (input) =>
          observeRpcEffect(WS_METHODS.serverSignOutAzureDevOps, azureDevOpsAuth.signOut(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverSignInSourceControlToken]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSignInSourceControlToken,
            input.provider === "github"
              ? githubAuth.signInWithToken({
                  ...(input.host !== undefined ? { host: input.host } : {}),
                  token: input.token,
                })
              : input.provider === "gitlab"
                ? gitlabAuth.signInWithToken({
                    ...(input.host !== undefined ? { host: input.host } : {}),
                    token: input.token,
                  })
                : giteaApi
                    .signInWithToken({
                      ...(input.host !== undefined ? { host: input.host } : {}),
                      token: input.token,
                    })
                    .pipe(Effect.tap(() => invalidateSourceControlAuthCaches)),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverSignOutSourceControlHost]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSignOutSourceControlHost,
            input.provider === "github"
              ? githubAuth.signOut({
                  host: input.host,
                  ...(input.account !== undefined ? { account: input.account } : {}),
                })
              : input.provider === "gitlab"
                ? gitlabAuth.signOut({
                    host: input.host,
                  })
                : giteaApi
                    .signOut({
                      host: input.host,
                    })
                    .pipe(Effect.tap(() => invalidateSourceControlAuthCaches)),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverSaveBitbucketCredentials]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSaveBitbucketCredentials,
            bitbucketApi
              .saveCredentials(input)
              .pipe(Effect.tap(() => invalidateSourceControlAuthCaches)),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverClearBitbucketCredentials]: () =>
          observeRpcEffect(
            WS_METHODS.serverClearBitbucketCredentials,
            bitbucketApi.clearCredentials.pipe(Effect.tap(() => invalidateSourceControlAuthCaches)),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverGetReportProblemAccount]: () =>
          observeRpcEffect(WS_METHODS.serverGetReportProblemAccount, problemReports.account, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverReportProblem]: (input) =>
          observeRpcEffect(WS_METHODS.serverReportProblem, problemReports.submit(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverGetRepositoryStarStatus]: () =>
          observeRpcEffect(
            WS_METHODS.serverGetRepositoryStarStatus,
            requireOwner(WS_METHODS.serverGetRepositoryStarStatus).pipe(
              Effect.andThen(repositoryStars.getStatus),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverStarRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverStarRepository,
            requireOwner(WS_METHODS.serverStarRepository).pipe(
              Effect.andThen(repositoryStars.star(input)),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverRecordSetupEvent]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRecordSetupEvent,
            currentSession.role === "owner" ? recordSetupEvent(analytics, input) : Effect.void,
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverRecordWhatsNewEvent]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRecordWhatsNewEvent,
            recordWhatsNewEvent(analytics, input),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverListRecentAgentFolders]: () =>
          observeRpcEffect(
            WS_METHODS.serverListRecentAgentFolders,
            requireOwner(WS_METHODS.serverListRecentAgentFolders).pipe(
              Effect.andThen(
                serverSettings.getSettings.pipe(
                  Effect.flatMap((settings) => resolveAgentHistoryDirs(settings)),
                  Effect.flatMap(listRecentAgentFolders),
                  // Settings that can't be read mean no list, never an error on the start screen.
                  Effect.orElseSucceed(() => []),
                  Effect.map((folders) => ({ folders })),
                ),
              ),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverRecordGitHubStarEvent]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverRecordGitHubStarEvent,
            input.kind === "link_clicked" || currentSession.role === "owner"
              ? repositoryStars.recordEvent(input)
              : Effect.void,
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverUpdateSourceControlTool]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverUpdateSourceControlTool,
            Effect.gen(function* () {
              const operation = input.operation ?? "update";
              const before = yield* Deferred.make<SourceControlDiscoveryResult>();

              const maintenanceResult = yield* sourceControlToolMaintenance.update(
                {
                  ...input,
                  operation,
                },
                {
                  // Discovery runs with the job already queued, so setup polls
                  // in the meantime never read the tool as idle.
                  preflight: sourceControlDiscovery.discover.pipe(
                    Effect.flatMap((discovery) =>
                      SourceControlToolMaintenance.hasVerifiedSourceControlToolUpdateAction(
                        discovery,
                        input.target,
                        operation,
                      )
                        ? Deferred.succeed(before, discovery)
                        : Effect.fail(
                            new SourceControlToolUpdateError({
                              target: input.target,
                              reason:
                                "Threadlines could not verify an available install or update action for this tool. Rescan the server environment and try again.",
                            }),
                          ),
                    ),
                    Effect.asVoid,
                  ),
                  verify: () =>
                    sourceControlDiscovery.discover.pipe(
                      Effect.flatMap((after) =>
                        SourceControlToolMaintenance.currentSourceControlToolVersion(
                          after,
                          input.target,
                        ) !== null
                          ? Effect.void
                          : Effect.fail(
                              new SourceControlToolUpdateError({
                                target: input.target,
                                reason:
                                  "The installer finished, but the tool could not be found. Check the installer, then rescan or retry.",
                              }),
                            ),
                      ),
                      Effect.andThen(() =>
                        input.target === "git" && operation === "install"
                          ? githubAuth.configureGit.pipe(
                              Effect.mapError(
                                (error) =>
                                  new SourceControlToolUpdateError({
                                    target: input.target,
                                    reason: error.detail,
                                  }),
                              ),
                            )
                          : Effect.void,
                      ),
                    ),
                },
              );
              const previousVersion = SourceControlToolMaintenance.currentSourceControlToolVersion(
                yield* Deferred.await(before),
                input.target,
              );

              const discovery = yield* sourceControlDiscovery.discover;
              const currentVersion = SourceControlToolMaintenance.currentSourceControlToolVersion(
                discovery,
                input.target,
              );
              if (currentVersion === null) {
                return yield* new SourceControlToolUpdateError({
                  target: input.target,
                  reason:
                    "The installer finished, but the tool could not be found. Check the installer, then rescan or retry.",
                });
              }

              return {
                target: input.target,
                operation,
                status:
                  previousVersion !== currentVersion
                    ? "succeeded"
                    : maintenanceResult.status === "started"
                      ? "started"
                      : "unchanged",
                previousVersion,
                currentVersion,
                discovery,
              } as const;
            }),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetTraceDiagnostics,
            TraceDiagnostics.readTraceDiagnostics({
              traceFilePath: config.serverTracePath,
              maxFiles: config.traceMaxFiles,
            }),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetProcessDiagnostics]: (_input) =>
          observeRpcEffect(
            WS_METHODS.serverGetProcessDiagnostics,
            processResourceMonitor.readCurrent,
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverGetProcessResourceHistory,
            processResourceMonitor.readHistory(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverGetThreadCpuUsage]: (_input) =>
          observeRpcEffect(WS_METHODS.serverGetThreadCpuUsage, threadCpuUsage.read, {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverSignalProcess]: (input) =>
          observeRpcEffect(WS_METHODS.serverSignalProcess, processDiagnostics.signal(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverResolveBackgroundRuns]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverResolveBackgroundRuns,
            processDiagnostics.resolveBackgroundRuns(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverStopBackgroundRun]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverStopBackgroundRun,
            processDiagnostics.stopBackgroundRun(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverReadBackgroundRunOutput]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverReadBackgroundRunOutput,
            readBackgroundRunOutput(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.serverReadCommandOutput]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverReadCommandOutput,
            // A read that can't be made is an answer the line can stop on.
            providerService
              .readCommandOutput(input)
              .pipe(Effect.orElseSucceed(() => ({ status: "unavailable" }) as const)),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverLoadMcpApp]: (input) =>
          observeRpcEffect(WS_METHODS.serverLoadMcpApp, mcpApps.load(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverCallMcpAppTool]: (input) =>
          observeRpcEffect(WS_METHODS.serverCallMcpAppTool, mcpApps.callTool(input), {
            "rpc.aggregate": "server",
          }),
        [WS_METHODS.serverReadWorkflowRunFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverReadWorkflowRunFile,
            workflowRunRequests
              .readRunFile(input)
              .pipe(Effect.map((result) => scrubWorkflowRunFile(secretScrubber, result))),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverReadWorkflowAgentTranscript]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverReadWorkflowAgentTranscript,
            workflowRunRequests
              .readAgentTranscript(input)
              .pipe(Effect.map((result) => scrubTranscript(secretScrubber, result))),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverSaveWorkflowCommand]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverSaveWorkflowCommand,
            workflowRunRequests.saveCommand(input),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverGetProviderInstructionFiles]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverGetProviderInstructionFiles,
            readProviderInstructionFiles(input),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.serverWriteProviderInstructionFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.serverWriteProviderInstructionFile,
            writeInstructionFile(input),
            {
              "rpc.aggregate": "server",
            },
          ),
        [WS_METHODS.usageSummary]: (input) =>
          observeRpcEffect(WS_METHODS.usageSummary, usage.readSummary(input), {
            "rpc.aggregate": "usage",
          }),
        [WS_METHODS.sourceControlLookupRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlLookupRepository,
            sourceControlRepositories.lookupRepository(input),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.sourceControlListRepositories]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlListRepositories,
            sourceControlRepositories.listRepositories(input),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.sourceControlCloneRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlCloneRepository,
            sourceControlRepositories.cloneRepository(input),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.sourceControlPublishRepository]: (input) =>
          observeRpcEffect(
            WS_METHODS.sourceControlPublishRepository,
            sourceControlRepositories
              .publishRepository(input)
              // After a failed push too: the repository and its remote may exist by then.
              .pipe(Effect.ensuring(refreshGitStatus(input.cwd))),
            {
              "rpc.aggregate": "source-control",
            },
          ),
        [WS_METHODS.projectsSearchEntries]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsSearchEntries,
            workspaceEntries.search(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectSearchEntriesError({
                    message: `Failed to search workspace entries: ${cause.detail}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.projectsWriteFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsWriteFile,
            workspaceFileSystem.writeFile(input).pipe(
              Effect.mapError((cause) => {
                const message = isWorkspacePathOutsideRootError(cause)
                  ? "Files outside the project can be saved only if they already exist."
                  : `Failed to write workspace file: ${cause.detail}`;
                return new ProjectWriteFileError({
                  message,
                  cause,
                });
              }),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.projectsRestoreOriginal]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsRestoreOriginal,
            workspaceFileSystem.restoreOriginal(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectRestoreOriginalError({
                    message: isWorkspacePathOutsideRootError(cause)
                      ? "There is no original to restore for this file."
                      : `Failed to restore the original: ${cause.detail}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.projectsListEntries]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsListEntries,
            workspaceEntries.list(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectListEntriesError({
                    message: `Failed to list workspace entries: ${cause.detail}`,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.projectsReadFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsReadFile,
            workspaceFileSystem.readFile(input).pipe(
              Effect.mapError((cause) => {
                const message = isWorkspacePathOutsideRootError(cause)
                  ? "Workspace file path must stay within the project root."
                  : `Failed to read workspace file: ${cause.detail}`;
                return new ProjectReadFileError({
                  message,
                  cause,
                });
              }),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        // Relay-paired clients (phonelink) have no HTTP path to this server,
        // so the `/api/project-favicon` route is unreachable for them; this
        // RPC is their favicon transport. A null favicon means "no icon
        // found" — the client renders its own fallback glyph.
        [WS_METHODS.projectsReadMediaChunk]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsReadMediaChunk,
            workspaceFileSystem.readMediaChunk(input).pipe(
              Effect.mapError((cause) => {
                const message = isWorkspacePathOutsideRootError(cause)
                  ? "Workspace file path must stay within the project root."
                  : `Failed to read workspace file: ${cause.detail}`;
                return new ProjectReadFileError({
                  message,
                  cause,
                });
              }),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        // Relay-paired clients (phonelink) have no HTTP path to this server,
        // so the `/api/project-favicon` route is unreachable for them; this
        // RPC is their favicon transport. A null favicon means "no icon
        // found" — the client renders its own fallback glyph.
        [WS_METHODS.projectsFavicon]: (input) =>
          observeRpcEffect(
            WS_METHODS.projectsFavicon,
            Effect.gen(function* () {
              const faviconFilePath = yield* projectFaviconResolver.resolvePath(input.cwd);
              if (!faviconFilePath) {
                return { favicon: null };
              }
              const bytes = yield* fileSystem.readFile(faviconFilePath).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProjectFaviconError({
                      message: `Failed to read project favicon for ${input.cwd}.`,
                      cause,
                    }),
                ),
              );
              const extension = NodePath.extname(faviconFilePath).toLowerCase();
              return {
                favicon: {
                  mimeType: IMAGE_MIME_TYPE_BY_EXTENSION[extension] ?? "application/octet-stream",
                  base64: Buffer.from(bytes).toString("base64"),
                },
              };
            }),
            { "rpc.aggregate": "workspace" },
          ),
        // Relay-paired clients (phonelink) have no HTTP path to this server,
        // so the `/attachments` route is unreachable for them; this RPC is
        // their transport for stored attachment bytes.
        [WS_METHODS.attachmentsRead]: (input) =>
          observeRpcEffect(
            WS_METHODS.attachmentsRead,
            Effect.gen(function* () {
              const filePath = yield* Effect.promise(() =>
                findAttachmentFile(config.attachmentsDir, input.attachmentId),
              );
              if (!filePath) {
                return yield* new ChatAttachmentReadError({
                  message: `Attachment ${input.attachmentId} was not found.`,
                });
              }
              const offset = input.offset;
              const { bytes, sizeBytes } = yield* Effect.scoped(
                Effect.gen(function* () {
                  if (offset === undefined) {
                    const bytes = yield* fileSystem.readFile(filePath);
                    return { bytes, sizeBytes: bytes.byteLength };
                  }
                  const file = yield* fileSystem.open(filePath);
                  const stat = yield* file.stat;
                  const chunk = yield* file.readAlloc(BROWSER_CLIP_CHUNK_BYTES, {
                    position: BigInt(offset),
                  });
                  return {
                    bytes: Option.getOrElse(chunk, () => new Uint8Array()),
                    sizeBytes: Number(stat.size),
                  };
                }),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new ChatAttachmentReadError({
                      message: `Failed to read attachment ${input.attachmentId}.`,
                      cause,
                    }),
                ),
              );
              const extension = NodePath.extname(filePath).toLowerCase();
              return {
                attachmentId: input.attachmentId,
                mimeType:
                  PLAYABLE_MEDIA_MIME_TYPE_BY_EXTENSION[extension] ??
                  IMAGE_MIME_TYPE_BY_EXTENSION[extension] ??
                  fileAttachmentMimeTypeForExtension(extension) ??
                  "application/octet-stream",
                base64: Buffer.from(bytes).toString("base64"),
                sizeBytes,
              };
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.pagesRead]: (input) =>
          observeRpcEffect(WS_METHODS.pagesRead, agentPages.read(input), {
            "rpc.aggregate": "pages",
          }),
        [WS_METHODS.pagesReportViewerTheme]: (input) =>
          observeRpcEffect(
            WS_METHODS.pagesReportViewerTheme,
            agentPages.reportViewerTheme(viewerId, input),
            { "rpc.aggregate": "pages" },
          ),
        [WS_METHODS.commandRunsStart]: (input) =>
          observeRpcEffect(WS_METHODS.commandRunsStart, commandRuns.start(input, viewerId), {
            "rpc.aggregate": "commandRuns",
          }),
        [WS_METHODS.commandRunsSendOutput]: (input) =>
          observeRpcEffect(WS_METHODS.commandRunsSendOutput, commandRuns.sendOutput(input), {
            "rpc.aggregate": "commandRuns",
          }),
        [WS_METHODS.visualizationsRead]: (input) =>
          observeRpcEffect(
            WS_METHODS.visualizationsRead,
            Effect.gen(function* () {
              const threadOption = yield* projectionSnapshotQuery
                .getThreadShellById(input.threadId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new CodexInlineVisualizationReadError({
                        message: "The visualization thread could not be loaded.",
                        cause,
                      }),
                  ),
                );
              if (Option.isNone(threadOption)) {
                return yield* new CodexInlineVisualizationReadError({
                  message: "The visualization thread was not found.",
                });
              }

              const thread = threadOption.value;
              const providerThreadId = thread.session?.providerThreadId;
              if (!providerThreadId) {
                return yield* new CodexInlineVisualizationReadError({
                  message: "This thread does not have a native Codex session.",
                });
              }

              const providerInstanceId =
                thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
              const settings = yield* serverSettings.getSettings.pipe(
                Effect.mapError(
                  (cause) =>
                    new CodexInlineVisualizationReadError({
                      message: "The Codex provider settings could not be loaded.",
                      cause,
                    }),
                ),
              );
              const providerConfig = deriveProviderInstanceConfigMap(settings)[providerInstanceId];
              if (!providerConfig || providerConfig.driver !== ProviderDriverKind.make("codex")) {
                return yield* new CodexInlineVisualizationReadError({
                  message: "This thread is not backed by a configured Codex provider.",
                });
              }

              const codexSettings = yield* decodeCodexSettings(providerConfig.config ?? {}).pipe(
                Effect.mapError(
                  (cause) =>
                    new CodexInlineVisualizationReadError({
                      message: "The Codex provider settings are invalid.",
                      cause,
                    }),
                ),
              );
              const homeLayout = yield* resolveCodexHomeLayout(codexSettings);
              return yield* readCodexInlineVisualization({
                codexHomePath: homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath,
                providerThreadId,
                file: input.file,
              });
            }),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.shellOpenInEditor]: (input) =>
          observeRpcEffect(WS_METHODS.shellOpenInEditor, externalLauncher.launchEditor(input), {
            "rpc.aggregate": "workspace",
          }),
        [WS_METHODS.filesystemBrowse]: (input) =>
          observeRpcEffect(
            WS_METHODS.filesystemBrowse,
            workspaceEntries.browse(input).pipe(
              Effect.mapError(
                (cause) =>
                  new FilesystemBrowseError({
                    message: cause.detail,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "workspace" },
          ),
        [WS_METHODS.previewAutomationConnect]: (input) =>
          // Scoped to the subscription: when the client goes -- panel closed,
          // tab gone, socket dropped -- the scope closes, the broker forgets
          // the host, and anything still waiting on it stops waiting.
          observeRpcStreamEffect(
            WS_METHODS.previewAutomationConnect,
            previewAutomationBroker.connect(input),
            { "rpc.aggregate": "preview" },
          ),
        [WS_METHODS.previewAutomationRespond]: (input) =>
          observeRpcEffect(
            WS_METHODS.previewAutomationRespond,
            previewAutomationBroker.respond(input),
            { "rpc.aggregate": "preview" },
          ),
        [WS_METHODS.previewAutomationConnectClient]: (input) =>
          // Scoped like the per-thread host: the socket going is the client going.
          observeRpcStreamEffect(
            WS_METHODS.previewAutomationConnectClient,
            previewAutomationBroker.connectClient(input, {
              connectionKey: viewerId,
              readDevice: Effect.gen(function* () {
                const sentFrom = yield* currentSentFrom;
                const os =
                  sentFrom?.os ??
                  (input.machineLocal
                    ? process.platform === "darwin"
                      ? "macOS"
                      : process.platform === "win32"
                        ? "Windows"
                        : process.platform === "linux"
                          ? "Linux"
                          : undefined
                    : undefined);
                const localName =
                  input.machineLocal && sentFrom?.name === undefined
                    ? yield* serverSettings.getSettings.pipe(
                        Effect.map((settings) => {
                          const label = serverEnvironment
                            .describe(settings.computerName)
                            .label.trim();
                          return label.length > 0 ? label : undefined;
                        }),
                        Effect.catch(() => Effect.succeed(undefined)),
                      )
                    : undefined;
                const name = sentFrom?.name ?? localName;
                const device: PreviewAutomationHostDevice = {
                  ...(name === undefined ? {} : { name }),
                  ...(os === undefined ? {} : { os }),
                };
                return device;
              }),
            }),
            { "rpc.aggregate": "preview" },
          ),
        [WS_METHODS.previewAutomationClaim]: (input) =>
          observeRpcEffect(
            WS_METHODS.previewAutomationClaim,
            previewAutomationBroker.claim(input),
            { "rpc.aggregate": "preview" },
          ),
        [WS_METHODS.previewAutomationProgress]: (input) =>
          observeRpcEffect(
            WS_METHODS.previewAutomationProgress,
            previewAutomationBroker.progress(input),
            { "rpc.aggregate": "preview" },
          ),
        [WS_METHODS.previewAutomationActive]: (input) => previewAutomationBroker.active(input),
        [WS_METHODS.previewRemoteStatus]: (input) =>
          observeRpcEffect(
            WS_METHODS.previewRemoteStatus,
            Effect.gen(function* () {
              const threadOption = yield* projectionSnapshotQuery
                .getThreadShellById(input.threadId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isNone(threadOption)) {
                return { connected: false };
              }
              const connected = yield* previewAutomationBroker.hasRemoteHost(input.threadId);
              return { connected };
            }),
            { "rpc.aggregate": "preview" },
          ),
        [WS_METHODS.previewRemoteCommand]: (input) =>
          observeRpcEffect(
            WS_METHODS.previewRemoteCommand,
            Effect.gen(function* () {
              const mapped = yield* Effect.try({
                try: () => mapPreviewRemoteCommand(input.command),
                catch: (cause) =>
                  isPreviewAutomationExecutionError(cause)
                    ? cause
                    : new PreviewAutomationExecutionError({
                        operation: input.command._tag,
                        detail: cause instanceof Error ? cause.message : String(cause),
                      }),
              });
              const threadOption = yield* projectionSnapshotQuery
                .getThreadShellById(input.threadId)
                .pipe(
                  Effect.mapError(
                    () =>
                      new PreviewAutomationExecutionError({
                        operation: mapped.operation,
                        detail: "Could not look up thread.",
                      }),
                  ),
                );
              if (Option.isNone(threadOption)) {
                return yield* new PreviewAutomationExecutionError({
                  operation: mapped.operation,
                  detail: "Thread not found.",
                });
              }
              return yield* previewAutomationBroker.invoke({
                threadId: input.threadId,
                agentId: `remote-viewer:${currentSessionId}`,
                agentLabel: "Remote",
                operation: mapped.operation,
                input: mapped.input,
                requiredFeature: "remotePreview",
              });
            }),
            { "rpc.aggregate": "preview" },
          ),
        [WS_METHODS.previewTunnelOpen]: (input) =>
          // Scoped to the subscription: the client letting go, or its socket
          // dropping, closes the connection on this machine too.
          observeRpcStreamEffect(
            WS_METHODS.previewTunnelOpen,
            previewTunnel.open(currentSessionId, input),
            { "rpc.aggregate": "preview" },
          ),
        // Bytes and credits are the tunnel's traffic itself, hundreds a page
        // load: left out of the RPC metrics and traces they would drown.
        [WS_METHODS.previewTunnelWrite]: (input) => previewTunnel.write(currentSessionId, input),
        [WS_METHODS.previewTunnelCredit]: (input) => previewTunnel.credit(currentSessionId, input),
        [WS_METHODS.previewLocalServers]: (input) =>
          observeRpcEffect(
            WS_METHODS.previewLocalServers,
            Effect.gen(function* () {
              const context =
                input.threadId === undefined
                  ? undefined
                  : yield* resolveLocalServerScanContext({
                      threadId: input.threadId,
                      snapshots: Option.some(projectionSnapshotQuery),
                      terminalManager: Option.some(terminalManager),
                    });
              return yield* localServers.scan(context);
            }),
            {
              "rpc.aggregate": "preview",
            },
          ),
        [WS_METHODS.subscribeVcsStatus]: (input) =>
          observeRpcStream(
            WS_METHODS.subscribeVcsStatus,
            vcsStatusBroadcaster.streamStatus(input, {
              automaticRemoteRefreshInterval: automaticGitFetchInterval,
            }),
            {
              "rpc.aggregate": "vcs",
            },
          ),
        [WS_METHODS.vcsRefreshStatus]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRefreshStatus,
            vcsStatusBroadcaster.refreshStatus(input.cwd),
            {
              "rpc.aggregate": "vcs",
            },
          ),
        [WS_METHODS.vcsRefreshRemoteStatus]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRefreshRemoteStatus,
            Effect.gen(function* () {
              // Automatic fetching turned off means git reaches the remote only
              // when the user asks it to, so this reads nothing new either.
              const interval = yield* automaticGitFetchInterval;
              if (Duration.isZero(interval)) return;
              yield* vcsStatusBroadcaster.refreshRemoteStatus(input.cwd, {
                upstreamMaxAgeMs: input.upstreamMaxAgeMs,
              });
            }),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsRefreshLocalStatus]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRefreshLocalStatus,
            vcsStatusBroadcaster.refreshLocalStatus(input.cwd),
            {
              "rpc.aggregate": "vcs",
            },
          ),
        [WS_METHODS.vcsPull]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsPull,
            gitWorkflow.pullCurrentBranch(input).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) =>
                  refreshGitStatus(input.cwd).pipe(
                    Effect.ignore({ log: true }),
                    Effect.andThen(Effect.failCause(cause)),
                  ),
                onSuccess: (result) =>
                  refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true }), Effect.as(result)),
              }),
            ),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.vcsListStashes]: (input) =>
          observeRpcEffect(WS_METHODS.vcsListStashes, gitWorkflow.listStashes(input), {
            "rpc.aggregate": "git",
          }),
        [WS_METHODS.vcsCreateStash]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsCreateStash,
            gitWorkflow.createStash(input).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) =>
                  refreshGitStatus(input.cwd).pipe(
                    Effect.ignore({ log: true }),
                    Effect.andThen(Effect.failCause(cause)),
                  ),
                onSuccess: (result) =>
                  refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true }), Effect.as(result)),
              }),
            ),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.vcsApplyStash]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsApplyStash,
            gitWorkflow.applyStash(input).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) =>
                  refreshGitStatus(input.cwd).pipe(
                    Effect.ignore({ log: true }),
                    Effect.andThen(Effect.failCause(cause)),
                  ),
                onSuccess: (result) =>
                  refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true }), Effect.as(result)),
              }),
            ),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.vcsDropStash]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsDropStash,
            gitWorkflow.dropStash(input).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) =>
                  refreshGitStatus(input.cwd).pipe(
                    Effect.ignore({ log: true }),
                    Effect.andThen(Effect.failCause(cause)),
                  ),
                onSuccess: (result) =>
                  refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true }), Effect.as(result)),
              }),
            ),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.gitRunStackedAction]: (input) =>
          observeRpcStream(
            WS_METHODS.gitRunStackedAction,
            Stream.callback<GitActionProgressEvent, GitManagerServiceError>((queue) =>
              gitWorkflow
                .runStackedAction(input, {
                  actionId: input.actionId,
                  progressReporter: {
                    publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
                  },
                })
                .pipe(
                  Effect.matchCauseEffect({
                    onFailure: (cause) =>
                      refreshGitStatus(input.cwd).pipe(
                        Effect.andThen(Queue.failCause(queue, cause)),
                      ),
                    onSuccess: () =>
                      refreshGitStatus(input.cwd).pipe(
                        Effect.andThen(Queue.end(queue).pipe(Effect.asVoid)),
                      ),
                  }),
                ),
            ),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.gitInspectForcePush]: (input) =>
          observeRpcEffect(WS_METHODS.gitInspectForcePush, gitWorkflow.inspectForcePush(input), {
            "rpc.aggregate": "git",
          }),
        [WS_METHODS.gitGenerateCommitMessage]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitGenerateCommitMessage,
            gitWorkflow.generateCommitMessage(input),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.gitPreparePullRequestDraft]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitPreparePullRequestDraft,
            gitWorkflow.preparePullRequestDraft(input),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.gitGeneratePullRequestDraft]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitGeneratePullRequestDraft,
            gitWorkflow.generatePullRequestDraft(input),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.gitResolvePullRequest]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitResolvePullRequest,
            gitWorkflow.resolvePullRequest(input),
            {
              "rpc.aggregate": "git",
            },
          ),
        [WS_METHODS.gitPreparePullRequestThread]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitPreparePullRequestThread,
            gitWorkflow
              .preparePullRequestThread(input)
              .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.gitAuthRemediationPlan]: (input) =>
          observeRpcEffect(WS_METHODS.gitAuthRemediationPlan, gitAuthRemediation.plan(input), {
            "rpc.aggregate": "git",
          }),
        [WS_METHODS.gitApplyAuthRemediation]: (input) =>
          observeRpcEffect(
            WS_METHODS.gitApplyAuthRemediation,
            gitAuthRemediation.apply(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "git" },
          ),
        [WS_METHODS.vcsListRefs]: (input) =>
          observeRpcEffect(WS_METHODS.vcsListRefs, gitWorkflow.listRefs(input), {
            "rpc.aggregate": "vcs",
          }),
        [WS_METHODS.vcsCommitGraph]: (input) =>
          observeRpcEffect(WS_METHODS.vcsCommitGraph, gitWorkflow.commitGraph(input), {
            "rpc.aggregate": "vcs",
          }),
        [WS_METHODS.vcsCommitDetails]: (input) =>
          observeRpcEffect(WS_METHODS.vcsCommitDetails, gitWorkflow.commitDetails(input), {
            "rpc.aggregate": "vcs",
          }),
        [WS_METHODS.vcsWorkingTreeDiff]: (input) =>
          observeRpcEffect(WS_METHODS.vcsWorkingTreeDiff, gitWorkflow.workingTreeDiff(input), {
            "rpc.aggregate": "vcs",
          }),
        [WS_METHODS.vcsReadRepositoryFile]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsReadRepositoryFile,
            projectMedia.readRepositoryFile(input).pipe(
              Effect.mapError(
                (cause) =>
                  new GitCommandError({
                    operation: "vcs.readRepositoryFile",
                    command: "git cat-file",
                    cwd: input.cwd,
                    detail: cause.detail,
                    cause,
                  }),
              ),
            ),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsDiscardChanges]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsDiscardChanges,
            gitWorkflow.discardChanges(input).pipe(Effect.ensuring(refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsStageChanges]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsStageChanges,
            gitWorkflow.stageChanges(input).pipe(Effect.ensuring(refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsUnstageChanges]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsUnstageChanges,
            gitWorkflow.unstageChanges(input).pipe(Effect.ensuring(refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsCreateWorktree]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsCreateWorktree,
            gitWorkflow.createWorktree(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsListWorktrees]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsListWorktrees,
            Effect.gen(function* () {
              const excludeRealPaths = Option.isSome(standbyWorktreePool)
                ? yield* standbyWorktreePool.value.activeStandbyPaths()
                : undefined;
              return yield* gitWorkflow.listWorktreeStatuses(
                excludeRealPaths !== undefined && excludeRealPaths.size > 0
                  ? { ...input, excludeRealPaths }
                  : input,
              );
            }),
            {
              "rpc.aggregate": "vcs",
            },
          ),
        [WS_METHODS.vcsRemoveWorktree]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRemoveWorktree,
            worktreeCleanupScripts
              .remove({
                worktreePath: input.path,
                projectRoot: input.cwd,
                skipScript: input.skipCleanupScript === true,
                removeWorktree: ({ beforeDelete }) =>
                  // Guarded before the git call, not after: once the directory is
                  // gone the thread that lived in it has no way back.
                  ensureWorktreeRemovable({
                    worktreePath: input.path,
                    failClosed: input.onlyIfUnreferenced === true,
                    readThreads:
                      input.onlyIfUnreferenced === true
                        ? Effect.all([
                            projectionSnapshotQuery.getShellSnapshot(),
                            projectionSnapshotQuery.getArchivedShellSnapshot(),
                          ]).pipe(
                            Effect.map(([live, archived]) => {
                              const projectById = new Map<
                                string,
                                { readonly title: string; readonly workspaceRoot: string }
                              >();
                              for (const project of [...live.projects, ...archived.projects]) {
                                projectById.set(project.id, {
                                  title: project.title,
                                  workspaceRoot: project.workspaceRoot,
                                });
                              }
                              const survivingThreads = [...live.threads, ...archived.threads].map(
                                (thread) => ({
                                  ...thread,
                                  worktreePath:
                                    thread.worktreePath ??
                                    projectById.get(thread.projectId)?.workspaceRoot ??
                                    null,
                                }),
                              );
                              const projectRootGuards = [...projectById.entries()].map(
                                ([projectId, project]) => ({
                                  id: `project:${projectId}`,
                                  title: project.title,
                                  worktreePath: project.workspaceRoot,
                                }),
                              );
                              return [...survivingThreads, ...projectRootGuards];
                            }),
                          )
                        : projectionSnapshotQuery
                            .getShellSnapshot()
                            .pipe(Effect.map((snapshot) => snapshot.threads)),
                  }).pipe(
                    Effect.andThen(
                      gitWorkflow.removeWorktree({
                        ...input,
                        ...(beforeDelete !== undefined ? { beforeDelete } : {}),
                      }),
                    ),
                  ),
              })
              .pipe(
                Effect.tap(() => refreshGitStatus(input.cwd)),
                // The client shows a one-line summary; the log keeps the rest.
                Effect.tapError((error) =>
                  Effect.logWarning("worktree removal failed", {
                    cwd: input.cwd,
                    worktreePath: input.path,
                    detail: error.message,
                  }),
                ),
              ),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsPreviewWorktreeCleanup]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsPreviewWorktreeCleanup,
            Option.match(worktreeAutoCleanupSweeper, {
              onNone: () =>
                Effect.fail(
                  new GitCommandError({
                    operation: WS_METHODS.vcsPreviewWorktreeCleanup,
                    command: "worktree cleanup",
                    cwd: ".",
                    detail: "Automatic worktree cleanup is not available on this server.",
                  }),
                ),
              onSome: (sweeper) => sweeper.previewCleanup(input),
            }),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsRunWorktreeCleanup]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRunWorktreeCleanup,
            Option.match(worktreeAutoCleanupSweeper, {
              onNone: () =>
                Effect.fail(
                  new GitCommandError({
                    operation: WS_METHODS.vcsRunWorktreeCleanup,
                    command: "worktree cleanup",
                    cwd: ".",
                    detail: "Automatic worktree cleanup is not available on this server.",
                  }),
                ),
              onSome: (sweeper) => sweeper.runCleanup(input),
            }),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsListWorktreeSnapshots]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsListWorktreeSnapshots,
            gitWorkflow.listWorktreeSnapshots(input),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsRestoreWorktreeSnapshot]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsRestoreWorktreeSnapshot,
            gitWorkflow
              .restoreWorktreeSnapshot(input)
              .pipe(
                Effect.tap((result) =>
                  Effect.all(
                    [refreshGitStatus(input.cwd), refreshGitStatus(result.worktree.path)],
                    { concurrency: "unbounded" },
                  ),
                ),
              ),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsDeleteWorktreeSnapshot]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsDeleteWorktreeSnapshot,
            gitWorkflow.deleteWorktreeSnapshot(input),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsHandoffCheckout]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsHandoffCheckout,
            Effect.gen(function* () {
              const protectedPaths: string[] = [];
              if (input.mode === "move") {
                protectedPaths.push(input.cwd);
              }
              if (input.direction === "worktree-to-local") {
                protectedPaths.push(input.projectCwd);
              }
              // Resolve repo checkout roots so subdirectory projects protect the full checkout.
              const resolvedProtectedPaths = yield* Effect.forEach(protectedPaths, (candidate) =>
                gitWorkflow.localStatus({ cwd: candidate }).pipe(
                  Effect.map((status) => status.repositoryRoot ?? candidate),
                  Effect.catch(() => Effect.succeed(candidate)),
                ),
              );
              yield* ensureCheckoutHandoffSafe({
                protectedPaths: [...protectedPaths, ...resolvedProtectedPaths],
                readThreads: projectionSnapshotQuery
                  .getShellSnapshot()
                  .pipe(Effect.map((snapshot) => snapshot.threads)),
              });
              const result = yield* gitWorkflow.handoffCheckout(input);
              yield* Effect.all(
                [
                  refreshGitStatus(input.cwd),
                  refreshGitStatus(input.projectCwd),
                  refreshGitStatus(result.targetPath),
                ],
                { concurrency: "unbounded" },
              );
              return result;
            }),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsCreateRef]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsCreateRef,
            gitWorkflow.createRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsCreateTag]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsCreateTag,
            gitWorkflow.createTag(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsDeleteBranch]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsDeleteBranch,
            gitWorkflow.deleteBranch(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsSwitchRef]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsSwitchRef,
            gitWorkflow.switchRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsMergeRef]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsMergeRef,
            gitWorkflow.mergeRef(input).pipe(Effect.ensuring(refreshGitStatus(input.cwd))),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.vcsInit]: (input) =>
          observeRpcEffect(
            WS_METHODS.vcsInit,
            // Answers once the panel has the new repository, so its button doesn't
            // offer to make it again in between.
            vcsProvisioning
              .initRepository(input)
              .pipe(
                Effect.tap(() =>
                  vcsStatusBroadcaster
                    .refreshStatus(input.cwd)
                    .pipe(Effect.ignoreCause({ log: true })),
                ),
              ),
            { "rpc.aggregate": "vcs" },
          ),
        [WS_METHODS.terminalOpen]: (input) =>
          observeRpcEffect(WS_METHODS.terminalOpen, terminalManager.open(input), {
            "rpc.aggregate": "terminal",
          }),
        [WS_METHODS.terminalWrite]: (input) =>
          observeRpcEffect(WS_METHODS.terminalWrite, terminalManager.write(input, viewerId), {
            "rpc.aggregate": "terminal",
          }),
        [WS_METHODS.terminalResize]: (input) =>
          observeRpcEffect(WS_METHODS.terminalResize, terminalManager.resize(input, viewerId), {
            "rpc.aggregate": "terminal",
          }),
        [WS_METHODS.terminalClear]: (input) =>
          observeRpcEffect(WS_METHODS.terminalClear, terminalManager.clear(input), {
            "rpc.aggregate": "terminal",
          }),
        [WS_METHODS.terminalRestart]: (input) =>
          observeRpcEffect(WS_METHODS.terminalRestart, terminalManager.restart(input), {
            "rpc.aggregate": "terminal",
          }),
        [WS_METHODS.terminalClose]: (input) =>
          observeRpcEffect(WS_METHODS.terminalClose, terminalManager.close(input), {
            "rpc.aggregate": "terminal",
          }),
        [WS_METHODS.terminalResolveInterrupted]: (input) =>
          observeRpcEffect(
            WS_METHODS.terminalResolveInterrupted,
            terminalManager.resolveInterrupted(input, viewerId),
            { "rpc.aggregate": "terminal" },
          ),
        [WS_METHODS.terminalResolvePortInUse]: (input) =>
          observeRpcEffect(
            WS_METHODS.terminalResolvePortInUse,
            terminalManager.resolvePortInUse(input),
            { "rpc.aggregate": "terminal" },
          ),
        [WS_METHODS.subscribeTerminalEvents]: (input) =>
          observeRpcStream(
            WS_METHODS.subscribeTerminalEvents,
            Stream.callback<TerminalStreamEvent>((queue) => {
              // One thread's output, bounded for a connection that falls
              // behind.
              if (input.mode === "thread" && input.threadId !== undefined) {
                const threadId = input.threadId;
                return Effect.gen(function* () {
                  const deliver = yield* makeThreadStreamDelivery(queue, threadId);
                  yield* Effect.acquireRelease(
                    terminalManager.subscribeThread(threadId, deliver),
                    (unsubscribe) => Effect.sync(unsubscribe),
                  );
                });
              }
              // Tab lists and activity, or (no mode: older clients) everything.
              return Effect.acquireRelease(
                input.mode === "metadata"
                  ? terminalManager.subscribeMetadata((event) => Queue.offer(queue, event))
                  : terminalManager.subscribe((event) => Queue.offer(queue, event)),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
            }),
            { "rpc.aggregate": "terminal" },
          ),
        [WS_METHODS.providerAuthStart]: (input) =>
          observeRpcEffect(WS_METHODS.providerAuthStart, providerAuthSessions.start(input), {
            "rpc.aggregate": "providerAuth",
          }),
        [WS_METHODS.providerAuthWrite]: (input) =>
          observeRpcEffect(WS_METHODS.providerAuthWrite, providerAuthSessions.write(input), {
            "rpc.aggregate": "providerAuth",
          }),
        [WS_METHODS.providerAuthResize]: (input) =>
          observeRpcEffect(WS_METHODS.providerAuthResize, providerAuthSessions.resize(input), {
            "rpc.aggregate": "providerAuth",
          }),
        [WS_METHODS.providerAuthStop]: (input) =>
          observeRpcEffect(WS_METHODS.providerAuthStop, providerAuthSessions.stop(input), {
            "rpc.aggregate": "providerAuth",
          }),
        [WS_METHODS.providerAuthRespond]: (input) =>
          observeRpcEffect(WS_METHODS.providerAuthRespond, providerAuthSessions.respond(input), {
            "rpc.aggregate": "providerAuth",
          }),
        [WS_METHODS.providerAuthSubscribe]: (input) =>
          observeRpcStream(
            WS_METHODS.providerAuthSubscribe,
            Stream.callback<ProviderAuthEvent>((queue) =>
              Effect.acquireRelease(
                providerAuthSessions.subscribe(input.instanceId, (event) =>
                  Queue.offer(queue, event),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              ),
            ),
            { "rpc.aggregate": "providerAuth" },
          ),
        [WS_METHODS.realtimeAppendAudio]: (input) =>
          observeRpcEffect(
            WS_METHODS.realtimeAppendAudio,
            // Who is speaking, for the transcript of it (RealtimeVoiceDevices).
            (Option.isSome(realtimeVoiceDevices)
              ? Ref.get(sentFromRef).pipe(
                  Effect.flatMap((sentFrom) =>
                    realtimeVoiceDevices.value.noteSpeaker(input.threadId, sentFrom),
                  ),
                )
              : Effect.void
            ).pipe(
              Effect.andThen(providerService.realtimeAppendAudio!(input)),
              Effect.mapError(
                (error) =>
                  new ProviderRealtimeError({
                    message:
                      error.message.trim().length > 0
                        ? error.message
                        : "Failed to append realtime audio.",
                  }),
              ),
            ),
            { "rpc.aggregate": "realtime" },
          ),
        [WS_METHODS.realtimeSubscribeAudio]: (input) =>
          observeRpcStream(
            WS_METHODS.realtimeSubscribeAudio,
            realtimeAudioHub.subscribe(input.threadId),
            { "rpc.aggregate": "realtime" },
          ),
        [WS_METHODS.dictationSubscribeStatus]: (_input) =>
          observeRpcStream(WS_METHODS.dictationSubscribeStatus, dictation.streamChanges, {
            "rpc.aggregate": "dictation",
          }),
        [WS_METHODS.dictationDownloadModel]: (input) =>
          observeRpcEffect(
            WS_METHODS.dictationDownloadModel,
            dictation.downloadModel(input.model),
            {
              "rpc.aggregate": "dictation",
            },
          ),
        [WS_METHODS.dictationCancelDownload]: (input) =>
          observeRpcEffect(
            WS_METHODS.dictationCancelDownload,
            dictation.cancelDownload(input.model),
            { "rpc.aggregate": "dictation" },
          ),
        [WS_METHODS.dictationRemoveModel]: (input) =>
          observeRpcEffect(WS_METHODS.dictationRemoveModel, dictation.removeModel(input.model), {
            "rpc.aggregate": "dictation",
          }),
        [WS_METHODS.dictationWarmUp]: (_input) =>
          observeRpcEffect(WS_METHODS.dictationWarmUp, dictation.warmUp, {
            "rpc.aggregate": "dictation",
          }),
        [WS_METHODS.dictationTranscribe]: (input) =>
          observeRpcEffect(WS_METHODS.dictationTranscribe, dictation.transcribe(input), {
            "rpc.aggregate": "dictation",
          }),
        [WS_METHODS.subscribeServerConfig]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeServerConfig,
            Effect.succeed(
              Stream.unwrap(
                Effect.gen(function* () {
                  // Subscribed before the snapshot is read, so a change
                  // landing in between follows it instead of being lost.
                  const settingsChanges = yield* serverSettings.subscribeChanges;
                  const sourceControlAuthChanges = Option.isSome(sourceControlAuthEvents)
                    ? yield* sourceControlAuthEvents.value.subscribeChanges
                    : Stream.empty;
                  const snapshot = yield* loadServerConfig;
                  const snapshotAuthRevision = snapshot.sourceControlAuthRevision ?? 0;
                  const authConfigUpdates: Stream.Stream<ServerConfigStreamEvent> =
                    sourceControlAuthChanges.pipe(
                      Stream.filter((revision) => revision > snapshotAuthRevision),
                      Stream.mapEffect(() =>
                        invalidateSocketSourceControlProviderCache.pipe(
                          Effect.andThen(loadServerConfig),
                          Effect.map((config): ServerConfigStreamEvent => ({
                            version: 1,
                            type: "snapshot",
                            config,
                          })),
                          Effect.catchCause((cause) =>
                            Effect.logWarning(
                              "couldn't send config snapshot after source control auth change",
                              { cause: Cause.pretty(cause) },
                            ).pipe(Effect.as(null)),
                          ),
                        ),
                      ),
                      Stream.filter((event): event is ServerConfigStreamEvent => event !== null),
                    );
                  return Stream.concat(
                    Stream.make({
                      version: 1 as const,
                      type: "snapshot" as const,
                      config: snapshot,
                    }),
                    Stream.merge(
                      Stream.merge(
                        liveConfigUpdates,
                        configSettingsUpdates(settingsChanges, snapshot.settings.computerName),
                      ),
                      authConfigUpdates,
                    ),
                  );
                }),
              ),
            ),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.subscribeServerStalls]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeServerStalls,
            Effect.succeed(stallMonitor.stalls),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeServerLifecycle,
            Effect.gen(function* () {
              const snapshot = yield* lifecycleEvents.snapshot;
              const snapshotEvents = Array.from(snapshot.events).toSorted(
                (left, right) => left.sequence - right.sequence,
              );
              // Replayed events carry the computer as it is now: the one they
              // were published with predates any rename since.
              const environment = yield* serverEnvironment.getDescriptor;
              const liveEvents = lifecycleEvents.stream.pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              );
              return Stream.concat(
                Stream.fromIterable(
                  snapshotEvents.map((event) => withCurrentEnvironment(event, environment)),
                ),
                liveEvents,
              );
            }),
            { "rpc.aggregate": "server" },
          ),
        [WS_METHODS.subscribeRelayAccess]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeRelayAccess,
            requireOwner(WS_METHODS.subscribeRelayAccess).pipe(Effect.as(relayHost.snapshots)),
            { "rpc.aggregate": "auth" },
          ),
        [WS_METHODS.relayCreateInvite]: (_input) =>
          observeRpcEffect(
            WS_METHODS.relayCreateInvite,
            requireOwner(WS_METHODS.relayCreateInvite).pipe(Effect.andThen(relayHost.createInvite)),
            { "rpc.aggregate": "auth" },
          ),
        [WS_METHODS.relayCancelInvite]: (input) =>
          observeRpcEffect(
            WS_METHODS.relayCancelInvite,
            requireOwner(WS_METHODS.relayCancelInvite).pipe(
              Effect.andThen(relayHost.cancelInvite(input.inviteId)),
            ),
            { "rpc.aggregate": "auth" },
          ),
        [WS_METHODS.relayRespondToJoinRequest]: (input) =>
          observeRpcEffect(
            WS_METHODS.relayRespondToJoinRequest,
            requireOwner(WS_METHODS.relayRespondToJoinRequest).pipe(
              Effect.andThen(relayHost.respondToJoinRequest(input)),
            ),
            { "rpc.aggregate": "auth" },
          ),
        [WS_METHODS.relaySubmitJoin]: (input) =>
          observeRpcEffect(WS_METHODS.relaySubmitJoin, relayHost.submitJoin(input), {
            "rpc.aggregate": "auth",
          }),
        // Phone alerts: the calling phone's own registration; any client's view.
        [WS_METHODS.pushRegister]: (input) =>
          observeRpcEffect(WS_METHODS.pushRegister, pushAlerts.register(currentSessionId, input), {
            "rpc.aggregate": "push",
          }),
        [WS_METHODS.pushUnregister]: (_input) =>
          observeRpcEffect(WS_METHODS.pushUnregister, pushAlerts.unregister(currentSessionId), {
            "rpc.aggregate": "push",
          }),
        [WS_METHODS.pushSendTest]: (_input) =>
          observeRpcEffect(WS_METHODS.pushSendTest, pushAlerts.sendTest(currentSessionId), {
            "rpc.aggregate": "push",
          }),
        [WS_METHODS.relayDirectRoutes]: (_input) =>
          observeRpcEffect(
            WS_METHODS.relayDirectRoutes,
            relayHost.directRoutes(currentSessionId).pipe(Effect.map((routes) => ({ routes }))),
            { "rpc.aggregate": "auth" },
          ),
        // Computer links: open to owner and client
        // sessions alike. A remote client links the computer it is on to
        // another one in one click, and it can already run commands here; a
        // linked computer's own session is narrower still and never reaches /ws.
        [WS_METHODS.linksList]: (_input) =>
          observeRpcEffect(WS_METHODS.linksList, computerLinks.snapshot, {
            "rpc.aggregate": "links",
          }),
        [WS_METHODS.linksSubscribe]: (_input) =>
          observeRpcStream(WS_METHODS.linksSubscribe, computerLinks.changes, {
            "rpc.aggregate": "links",
          }),
        [WS_METHODS.linksCreateInvite]: (input) =>
          observeRpcEffect(WS_METHODS.linksCreateInvite, computerLinks.createInvite(input), {
            "rpc.aggregate": "links",
          }),
        [WS_METHODS.linksAccept]: (input) =>
          observeRpcEffect(WS_METHODS.linksAccept, computerLinks.accept(input.invite), {
            "rpc.aggregate": "links",
          }),
        [WS_METHODS.linksSetAccess]: (input) =>
          observeRpcEffect(
            WS_METHODS.linksSetAccess,
            computerLinks.setAccess(input, {
              mayLoosenReading: mayAllowChatReads(currentSession, config.mode),
            }),
            { "rpc.aggregate": "links" },
          ),
        [WS_METHODS.linksRemove]: (input) =>
          observeRpcEffect(WS_METHODS.linksRemove, computerLinks.remove(input), {
            "rpc.aggregate": "links",
          }),
        [WS_METHODS.linksRespondRequest]: (input) =>
          observeRpcEffect(WS_METHODS.linksRespondRequest, computerLinks.respondRequest(input), {
            "rpc.aggregate": "links",
          }),
        [WS_METHODS.linksNoteFleetViewed]: (_input) => {
          const clientKind = sessionDeviceKind(currentSession) ?? "unknown";
          const clientPlace =
            clientKind === "computer"
              ? (devicePlace ?? "unknown")
              : clientKind === "unknown"
                ? "unknown"
                : "elsewhere";
          return computerLinks.noteFleetViewed({ clientKind, clientPlace });
        },
        // Scheduled tasks: open to paired
        // devices, which can already start threads here.
        // A client that can't show event tasks (no "webhook" in `supports`)
        // never gets them.
        // The app's own: no agent tool server offers these, so no agent can
        // set a brief.
        [WS_METHODS.projectContextSubscribe]: () =>
          observeRpcStream(WS_METHODS.projectContextSubscribe, projectContext.changes, {
            "rpc.aggregate": "projectContext",
          }),
        [WS_METHODS.projectContextSetBrief]: (input) =>
          observeRpcEffect(WS_METHODS.projectContextSetBrief, projectContext.setBrief(input), {
            "rpc.aggregate": "projectContext",
          }),
        [WS_METHODS.projectContextReadNote]: (input) =>
          observeRpcEffect(WS_METHODS.projectContextReadNote, projectContext.readNote(input), {
            "rpc.aggregate": "projectContext",
          }),
        [WS_METHODS.projectContextChangeNote]: (input) =>
          observeRpcEffect(WS_METHODS.projectContextChangeNote, projectContext.changeNote(input), {
            "rpc.aggregate": "projectContext",
          }),
        [WS_METHODS.scheduledTasksSubscribe]: (input) =>
          observeRpcStream(
            WS_METHODS.scheduledTasksSubscribe,
            scheduledTasks.changes.pipe(
              Stream.map((snapshot) =>
                snapshotForClient(snapshot, input.supports, input.deleteRequests),
              ),
            ),
            { "rpc.aggregate": "scheduledTasks" },
          ),
        [WS_METHODS.scheduledTasksListRuns]: (input) =>
          observeRpcEffect(WS_METHODS.scheduledTasksListRuns, scheduledTasks.listRuns(input), {
            "rpc.aggregate": "scheduledTasks",
          }),
        [WS_METHODS.scheduledTasksCreate]: (input) =>
          observeRpcEffect(WS_METHODS.scheduledTasksCreate, scheduledTasks.create(input), {
            "rpc.aggregate": "scheduledTasks",
          }),
        [WS_METHODS.scheduledTasksUpdate]: (input) =>
          observeRpcEffect(WS_METHODS.scheduledTasksUpdate, scheduledTasks.update(input), {
            "rpc.aggregate": "scheduledTasks",
          }),
        [WS_METHODS.scheduledTasksDelete]: (input) =>
          observeRpcEffect(
            WS_METHODS.scheduledTasksDelete,
            Effect.gen(function* () {
              const runThreads = yield* scheduledTasks.remove(input);
              if (!input.archiveRunThreads) return;
              // Archived as the user would archive each: its session stops too.
              for (const threadId of runThreads) {
                yield* dispatchClientCommand({
                  type: "thread.archive",
                  commandId: CommandId.make(`scheduled-task-delete:${input.id}:${threadId}`),
                  threadId,
                }).pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("could not archive a deleted task's run thread", {
                      threadId,
                      detail: error.message,
                    }),
                  ),
                );
              }
            }),
            { "rpc.aggregate": "scheduledTasks" },
          ),
        [WS_METHODS.scheduledTasksRunNow]: (input) =>
          observeRpcEffect(WS_METHODS.scheduledTasksRunNow, scheduledTasks.runNow(input), {
            "rpc.aggregate": "scheduledTasks",
          }),
        [WS_METHODS.scheduledTasksRespondRequest]: (input) =>
          observeRpcEffect(
            WS_METHODS.scheduledTasksRespondRequest,
            scheduledTasks.respondRequest(input),
            { "rpc.aggregate": "scheduledTasks" },
          ),
        // Agents' settings changes, answered from their card by any app that
        // can use this computer.
        [WS_METHODS.settingsChangeRespond]: (input) =>
          observeRpcEffect(WS_METHODS.settingsChangeRespond, agentSettingsChanges.respond(input), {
            "rpc.aggregate": "settingsChange",
          }),
        // The value never reaches a span attribute: only the method and aggregate do.
        [WS_METHODS.secretRequestRespond]: (input) =>
          observeRpcEffect(WS_METHODS.secretRequestRespond, agentSecretRequests.respond(input), {
            "rpc.aggregate": "secretRequest",
          }),
        [WS_METHODS.secretRequestRemove]: (input) =>
          observeRpcEffect(WS_METHODS.secretRequestRemove, agentSecretRequests.remove(input), {
            "rpc.aggregate": "secretRequest",
          }),
        [WS_METHODS.settingsChangeReportDevice]: (input) =>
          observeRpcEffect(
            WS_METHODS.settingsChangeReportDevice,
            agentSettingsChanges.reportDevice(input),
            { "rpc.aggregate": "settingsChange" },
          ),
        [WS_METHODS.subscribeAuthAccess]: (_input) =>
          observeRpcStreamEffect(
            WS_METHODS.subscribeAuthAccess,
            requireOwner(WS_METHODS.subscribeAuthAccess).pipe(
              Effect.as(Stream.unwrap(authAccessStream)),
            ),
            { "rpc.aggregate": "auth" },
          ),
      });
    }),
  );

export const websocketRpcRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const maintenance = yield* SourceControlToolMaintenance.SourceControlToolMaintenance;
    const providerMaintenance = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    const idleUpdates = yield* makeIdleUpdates;
    const githubSignIn = yield* GitHubAuth.GitHubAuth;
    const gitlabSignIn = yield* GitLabAuth.GitLabAuth;
    const azureDevOpsSignIn = yield* AzureDevOpsAuth.AzureDevOpsAuth;
    const sourceControlAuthEventsOption = yield* Effect.serviceOption(SourceControlAuthEvents);
    const secretStoreOption = yield* Effect.serviceOption(ServerSecretStore);
    const problemReports = yield* ProblemReports.ProblemReports;
    const analytics = yield* AnalyticsService;
    const repositoryStars = yield* RepositoryStars.RepositoryStars;
    const threadBootstrap = yield* ThreadBootstrap;
    const terminalManager = yield* TerminalManager;
    const pushAlerts = yield* PushAlerts;
    const agentPages = yield* AgentPages;
    const deviceChannels = yield* DeviceChannels;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const choiceDrafts = yield* makeChoiceDrafts;

    // One server-wide coalesced shell producer feeds every connected client's
    // bounded queue: shell projection queries run once per coalesced window
    // (and zero times when nobody is subscribed) instead of once per client.
    const toShellStreamEvent = makeToShellStreamEvent(projectionSnapshotQuery);
    const shellSubscribers = new Set<
      Queue.Queue<OrchestrationShellStreamEvent, OrchestrationGetSnapshotError | Cause.Done>
    >();
    let shellFanoutClosed = false;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        shellFanoutClosed = true;
        for (const queue of shellSubscribers) {
          Queue.endUnsafe(queue);
        }
        shellSubscribers.clear();
      }),
    );
    const runShellFanoutOnce = Stream.runForEach(
      coalesceLatestAggregateEvents(
        orchestrationEngine.streamDomainEvents.pipe(Stream.filter(isShellStreamRelevantEvent)),
      ),
      (event) =>
        Effect.gen(function* () {
          if (shellSubscribers.size === 0) {
            return;
          }
          const shellEvent = yield* toShellStreamEvent(event);
          if (Option.isNone(shellEvent)) {
            return;
          }
          for (const queue of shellSubscribers) {
            if (!Queue.offerUnsafe(queue, shellEvent.value)) {
              shellSubscribers.delete(queue);
              Queue.failCauseUnsafe(
                queue,
                Cause.fail(
                  new OrchestrationGetSnapshotError({
                    message: "Shell subscription fell behind; reconnecting for a fresh snapshot.",
                  }),
                ),
              );
            }
          }
        }),
    );
    yield* Effect.gen(function* () {
      while (true) {
        if (shellFanoutClosed) {
          return;
        }
        const exit = yield* Effect.exit(runShellFanoutOnce);
        if (shellFanoutClosed) {
          return;
        }
        if (exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)) {
          return;
        }
        if (exit._tag === "Failure") {
          yield* Effect.logError("shared orchestration shell fanout failed; restarting", {
            cause: exit.cause,
          });
        }
        // Fail every live subscriber so clients reconnect for a fresh snapshot
        // instead of sitting on a silently stale stream after a producer restart.
        for (const queue of shellSubscribers) {
          shellSubscribers.delete(queue);
          Queue.failCauseUnsafe(
            queue,
            Cause.fail(
              new OrchestrationGetSnapshotError({
                message: "Shell stream restarted; reconnecting for a fresh snapshot.",
              }),
            ),
          );
        }
        yield* Effect.sleep(Duration.millis(500));
      }
    }).pipe(Effect.forkScoped);

    const subscribeShell: SharedShellSubscribe = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Register before loading the snapshot so events committed while the
          // snapshot loads buffer in this queue instead of being missed.
          const queue = yield* Effect.acquireRelease(
            Queue.bounded<
              OrchestrationShellStreamEvent,
              OrchestrationGetSnapshotError | Cause.Done
            >(SHELL_SUBSCRIBER_QUEUE_CAPACITY).pipe(
              Effect.tap((nextQueue) =>
                Effect.sync(() => {
                  shellSubscribers.add(nextQueue);
                }),
              ),
            ),
            (nextQueue) =>
              Effect.sync(() => {
                shellSubscribers.delete(nextQueue);
                Queue.endUnsafe(nextQueue);
              }),
          );

          const snapshot = yield* projectionSnapshotQuery.getShellSnapshot().pipe(
            Effect.tapError((cause) =>
              Effect.logError("orchestration shell snapshot load failed", { cause }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationGetSnapshotError({
                  message: "Failed to load orchestration shell snapshot",
                  cause,
                }),
            ),
          );

          const liveStream = Stream.fromQueue(queue).pipe(
            Stream.filter((event) => event.sequence > snapshot.snapshotSequence),
          );

          return Stream.concat(
            Stream.make({
              kind: "snapshot" as const,
              snapshot,
            }),
            liveStream,
          );
        }),
      );

    return HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const serverAuth = yield* ServerAuth;
        const sessions = yield* SessionCredentialService;
        const serverSettings = yield* ServerSettingsService;
        const session = yield* serverAuth.authenticateWebSocketUpgrade(request);
        const viewerId = randomUUIDv4Sync();
        const devicePlace = sessionDevicePlace(session);
        const sentFromRef = yield* Ref.make(messageSentFromSession(session, devicePlace));
        const rpcWebSocketHttpEffect = yield* RpcServer.toHttpEffectWebsocket(WsRpcGroup, {
          disableTracing: true,
        }).pipe(
          Effect.provide(
            makeWsRpcLayer(
              {
                ...session,
                // The renderer uses a cookie. Internal relay bridges also have
                // the desktop subject, but use bearer credentials.
                localDesktopRenderer:
                  session.method === "browser-session-cookie" &&
                  isLoopbackAddress(requestRemoteAddress(request) ?? ""),
                connectedFrom: webSocketRemoteAddress(request, yield* ServerConfig),
              },
              viewerId,
              sentFromRef,
              devicePlace,
              subscribeShell,
              choiceDrafts,
              idleUpdates,
            ).pipe(
              Layer.provide(
                Layer.succeed(
                  SourceControlToolMaintenance.SourceControlToolMaintenance,
                  maintenance,
                ),
              ),
              Layer.provide(
                Layer.succeed(
                  ProviderMaintenanceRunner.ProviderMaintenanceRunner,
                  providerMaintenance,
                ),
              ),
              Layer.provide(Layer.succeed(GitHubAuth.GitHubAuth, githubSignIn)),
              Layer.provide(Layer.succeed(GitLabAuth.GitLabAuth, gitlabSignIn)),
              Layer.provide(Layer.succeed(AzureDevOpsAuth.AzureDevOpsAuth, azureDevOpsSignIn)),
              Layer.provide(
                Option.isSome(sourceControlAuthEventsOption)
                  ? Layer.succeed(SourceControlAuthEvents, sourceControlAuthEventsOption.value)
                  : Layer.empty,
              ),
              Layer.provide(Layer.succeed(ProblemReports.ProblemReports, problemReports)),
              Layer.provide(Layer.succeed(AnalyticsService, analytics)),
              Layer.provide(Layer.succeed(RepositoryStars.RepositoryStars, repositoryStars)),
              Layer.provide(Layer.succeed(ThreadBootstrap, threadBootstrap)),
              Layer.provideMerge(RpcSerialization.layerJson),
              Layer.provide(
                (() => {
                  const vcsLayer = Layer.mergeAll(
                    GitVcsDriver.layer,
                    VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
                  );
                  const bitbucketLayer = Option.isSome(secretStoreOption)
                    ? BitbucketApi.layer.pipe(
                        Layer.provide(vcsLayer),
                        Layer.provide(Layer.succeed(ServerSecretStore, secretStoreOption.value)),
                      )
                    : BitbucketApi.layer.pipe(Layer.provide(vcsLayer));
                  const giteaLayer = Option.isSome(secretStoreOption)
                    ? GiteaApi.layer.pipe(
                        Layer.provide(vcsLayer),
                        Layer.provide(Layer.succeed(ServerSecretStore, secretStoreOption.value)),
                      )
                    : GiteaApi.layer.pipe(Layer.provide(vcsLayer));
                  const azureDevOpsLayer = Option.isSome(secretStoreOption)
                    ? AzureDevOpsCli.layer.pipe(
                        Layer.provide(Layer.succeed(ServerSecretStore, secretStoreOption.value)),
                      )
                    : AzureDevOpsCli.layer;
                  const discoveryLayer = SourceControlDiscoveryLayer.layer.pipe(
                    Layer.provide(
                      SourceControlProviderRegistry.layer.pipe(
                        Layer.provide(
                          Layer.mergeAll(
                            azureDevOpsLayer,
                            bitbucketLayer,
                            giteaLayer,
                            GitHubCli.layer,
                            GitLabCli.layer,
                          ),
                        ),
                        Layer.provide(
                          Option.isSome(secretStoreOption)
                            ? Layer.succeed(ServerSecretStore, secretStoreOption.value)
                            : Layer.empty,
                        ),
                        Layer.provideMerge(GitVcsDriver.layer),
                        Layer.provide(
                          VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
                        ),
                      ),
                    ),
                    Layer.provide(VcsProcess.layer),
                    Layer.provide(Layer.succeed(ServerSettingsService, serverSettings)),
                  );
                  return Layer.mergeAll(discoveryLayer, bitbucketLayer, giteaLayer).pipe(
                    Layer.provide(VcsProcess.layer),
                  );
                })(),
              ),
            ),
          ),
        );
        // Revoking a device only rewrites persistence, so a phone that is
        // already connected would keep streaming live orchestration state on
        // its existing socket until it happened to reconnect. Racing the served
        // socket against the revocation watcher drops the connection the moment
        // access is taken away; `awaitRevoked` never resolves for a session that
        // stays valid, so a healthy socket is unaffected.
        const closeWhenRevoked = sessions.awaitRevoked(session.sessionId).pipe(
          Effect.tap(() =>
            Effect.logInfo("auth.session.revoked.closing-websocket", {
              sessionId: session.sessionId,
            }),
          ),
          Effect.as(HttpServerResponse.empty({ status: 401 })),
          // A failing watcher must never take down a socket the owner still
          // trusts, so log it and let the socket decide the outcome.
          Effect.catchCause((cause) =>
            Effect.logWarning("auth.session.revocation-watch-failed", {
              sessionId: session.sessionId,
              cause,
            }).pipe(Effect.andThen(Effect.never)),
          ),
        );

        return yield* Effect.acquireUseRelease(
          sessions.markConnected(session.sessionId),
          () =>
            Effect.raceFirst(
              rpcWebSocketHttpEffect,
              Effect.raceFirst(
                closeWhenRevoked,
                followDeviceName(sessions, session, sentFromRef, devicePlace),
              ),
            ),
          () =>
            sessions
              .markDisconnected(session.sessionId)
              .pipe(
                Effect.andThen(terminalManager.releaseViewer(viewerId)),
                Effect.andThen(pushAlerts.releaseViewer(viewerId)),
                Effect.andThen(agentPages.releaseViewer(viewerId)),
                Effect.andThen(deviceChannels.releaseConnection(viewerId)),
              ),
        );
      }).pipe(Effect.scoped, Effect.catchTag("AuthError", respondToAuthError)),
    );
  }),
);
