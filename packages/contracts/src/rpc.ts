import {
  CheckReceipt,
  CheckReceiptAddInput,
  CheckReceiptError,
  CheckReceiptInput,
} from "./checkReceipts.ts";
import { RecentAgentFoldersResult } from "./recentAgentFolders.ts";
import { SetupTelemetryEvent } from "./setupTelemetry.ts";
import { WhatsNewTelemetryEvent } from "./whatsNewTelemetry.ts";
import { FleetUpdateRequest, FleetUpdateStatus, FleetUpdateError } from "./fleetUpdates.ts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { ExternalLauncherError, LaunchEditorInput } from "./editor.ts";
import {
  IssueCandidates,
  IssueCandidatesInput,
  IssueCommentInput,
  IssueCommentResult,
  IssueCommentsInput,
  IssueCommentsPage,
  IssueCreateInput,
  IssueCreateResult,
  IssueDetail,
  IssueDetailInput,
  IssueListInput,
  IssueListResult,
  IssueReactionInput,
  IssueSeenSnapshot,
  IssueSeenUpdateInput,
  IssueServiceError,
  IssueSetStateInput,
  IssueSetStateResult,
  IssueUpdateCommentInput,
  IssueUpdateInput,
  JiraAuthStatusResult,
  JiraCredentialsClearInput,
  JiraCredentialsSaveInput,
} from "./issue.ts";
import {
  CiAlertsSnapshot,
  CiAlertsUpdateInput,
  CiClientInput,
  CiDispatchInput,
  CiDispatchResult,
  CiInsightJobsInput,
  CiInsightJobsResult,
  CiInsightsInput,
  CiInsightsResult,
  CiJobLog,
  CiJobLogInput,
  CiRepositoriesResult,
  CiRunActionInput,
  CiRunDetail,
  CiRunInput,
  CiRunsInput,
  CiRunsResult,
  CiServiceError,
  CiRefsInput,
  CiRefsResult,
  CiWorkflowsInput,
  CiWorkflowsResult,
} from "./ci.ts";
import { ThreadId, TurnId } from "./baseSchemas.ts";
import { AuthAccessStreamEvent } from "./auth.ts";
import {
  OutsideAgentApproveInput,
  OutsideAgentConnection,
  OutsideAgentConnectionInput,
  OutsideAgentCreateKeyInput,
  OutsideAgentCreateKeyResult,
  AssistantAlertTargetCreateInput,
  AssistantAlertTargetInput,
  AssistantAlertTargetSecretResult,
  AssistantAlertTargetSetOnInput,
  AssistantAlertTargetTestResult,
  AssistantAlertTargetUpdateInput,
  OutsideAgentError,
  OutsideAgentReach,
  OutsideAgentReachInput,
  OutsideAgentReachList,
  OutsideAgentRequestInput,
  OutsideAgentsSnapshot,
  OutsideAgentUpdateInput,
} from "./outsideAgents.ts";
import { WsChatReadsRpcGroup } from "./chatReads.ts";
import { AgentThreadReadResult } from "./peerRpc.ts";
import { RelayAssistantCodeResult } from "./relayAssistants.ts";
import {
  ComputerLinkError,
  ComputerLinkInvite,
  ComputerLinksSnapshot,
  InboundComputerLink,
  LinksAcceptInput,
  LinksCreateInviteInput,
  LinksRemoveInput,
  LinksRemoveResult,
  LinksReadThreadInput,
  LinksRespondRequestInput,
  LinksSetAccessInput,
  OutboundComputerLink,
} from "./links.ts";
import {
  ScheduledRun,
  ScheduledTask,
  ScheduledTaskCreateInput,
  ScheduledTaskDeleteInput,
  ScheduledTaskError,
  ScheduledTaskListRunsInput,
  ScheduledTaskListRunsResult,
  ScheduledTaskRespondRequestInput,
  ScheduledTaskRunNowInput,
  ScheduledTasksSnapshot,
  ScheduledTasksSubscribeInput,
  ScheduledTaskIdInput,
  ScheduledTaskWebhookAddress,
  ScheduledTaskSetSigningSecretInput,
  ScheduledTaskSigningSecret,
  ScheduledTaskGitHubContext,
  ScheduledTaskGitHubContextInput,
  ScheduledTaskListWebhookEventsInput,
  ScheduledTaskListWebhookEventsResult,
  ScheduledTaskWebhookEventInput,
  WebhookEventDetail,
  WebhookEventRecord,
  ScheduledTaskTestWebhookInput,
  ScheduledTaskUpdateInput,
} from "./scheduledTasks.ts";
import {
  ProjectBriefSetInput,
  ProjectBriefSetResult,
  ProjectContextError,
  ProjectContextSnapshot,
  ProjectContextSubscribeInput,
  ProjectNote,
  ProjectNoteChange,
  ProjectNoteChangeResult,
  ProjectNoteReadInput,
} from "./projectContext.ts";
import {
  ThemeContent,
  ThemeEntryIdInput,
  ThemeEntrySummary,
  ThemeError,
  ThemeLibrarySnapshot,
  ThemeMergeInput,
  ThemeMergePickInput,
  ThemePick,
  ThemePickInput,
  ThemeReadInput,
  ThemeRenameInput,
  ThemeReplaceInput,
  ThemeSaveInput,
  ThemesSubscribeInput,
} from "./themes.ts";
import {
  ThemeShowcaseError,
  ThemeShowcaseIdInput,
  ThemeShowcaseListInput,
  ThemeShowcaseListing,
  ThemeShowcasePicture,
  ThemeShowcasePreparation,
  ThemeShowcaseShareInput,
  ThemeShowcaseSubmission,
  ThemeShowcaseSubmissions,
  ThemeShowcaseSubmissionsInput,
  ThemeShowcaseSubmitInput,
  ThemeShowcaseTakeBackInput,
  ThemeShowcaseTheme,
} from "./themeShowcase.ts";
import {
  ThemeVsCodeError,
  ThemeVsCodePackage,
  ThemeVsCodeReadInput,
  ThemeVsCodeSearchInput,
  ThemeVsCodeSearchResult,
} from "./themeVsCode.ts";
import {
  SettingsChangeAnswer,
  SettingsChangeError,
  SettingsChangeReportDeviceInput,
  SettingsChangeRespondInput,
} from "./settingsChanges.ts";
import {
  SecretRequestAnswer,
  SecretRequestError,
  SecretRequestRemoveInput,
  SecretRequestRespondInput,
} from "./secretRequests.ts";
import {
  ThreadMoveBatchStatus,
  ThreadMoveBatchStatusInput,
  ThreadMoveCancelInput,
  ThreadMoveError,
  ThreadMovePreview,
  ThreadMovePreviewInput,
  ThreadMovePreviewMany,
  ThreadMovePreviewManyInput,
  ThreadMoveQueueInput,
  ThreadMoveQueueManyInput,
  ThreadMoveQueueManyResult,
  ThreadMoveQueueResult,
  ThreadMoveRespondManyInput,
  ThreadMoveRespondManyResult,
  ThreadMoveRetryInput,
  ThreadMoveSetModeInput,
  ThreadMoveStartInput,
  ThreadMoveStartResult,
  ThreadMoveUnqueueInput,
} from "./moves.ts";
import {
  ProjectSetupDestination,
  ProjectSetupError,
  ProjectSetupInspectDestinationInput,
  ProjectSetupJob,
  ProjectSetupJobInput,
  ProjectSetupReadFilesInput,
  ProjectSetupReadFilesResult,
  ProjectSetupSource,
  ProjectSetupSourceInput,
  ProjectSetupStartInput,
  ProjectSetupsSnapshot,
} from "./projectSetup.ts";
import {
  ProjectChecksError,
  ProjectChecksInspectInput,
  ProjectChecksInspectResult,
  ProjectChecksTryInput,
  ProjectChecksTryResult,
} from "./projectChecks.ts";
import {
  StorageCancelScanInput,
  StorageError,
  StorageJob,
  StorageLowSpaceState,
  StorageMarkLowSpaceSeenInput,
  StorageMovePicturesInput,
  StorageReadSpaceInput,
  StorageRunInput,
  StorageScanInput,
  StorageSnapshot,
  StorageSpace,
  StorageSubscribeInput,
  StorageUseDriveInput,
} from "./storage.ts";
import {
  WorktreePortsError,
  WorktreePortsInspectInput,
  WorktreePortsInspectResult,
} from "./worktreePorts.ts";
import {
  RelayAccessError,
  RelayAccessSnapshot,
  RelayCancelInviteInput,
  RelayDirectRoutesResult,
  RelayOpenInvite,
  RelayRespondToJoinRequestInput,
  RelayRespondToJoinRequestResult,
  RelaySubmitJoinInput,
  RelaySubmitJoinResult,
  WsOwnerRequiredError,
} from "./relayAccess.ts";
import {
  PresenceNoteActiveInput,
  PresenceSetViewingInput,
  PushAlertsError,
  PushRegisterInput,
  PushSendTestResult,
} from "./pushAlerts.ts";
import {
  PreviewAutomationHostSchema,
  PreviewAutomationHostMessageSchema,
  PreviewAutomationProgressSchema,
  PreviewAutomationClaimSchema,
  PreviewAutomationClientHostSchema,
  PreviewAutomationErrorSchema,
  PreviewAutomationResponseSchema,
  PreviewAutomationActivitySchema,
  PreviewRemoteCommandInputSchema,
  PreviewRemoteStatusInputSchema,
  PreviewRemoteStatusResultSchema,
} from "./previewAutomation.ts";
import {
  PreviewLocalServerSchema,
  PreviewTunnelCreditSchema,
  PreviewTunnelError,
  PreviewTunnelEventSchema,
  PreviewTunnelOpenSchema,
  PreviewTunnelWriteSchema,
} from "./previewTunnel.ts";
import {
  ComputerControlError,
  ComputerControlStatus,
  ComputerDisconnectChromeInput,
  ComputerDisconnectChromeResult,
  ComputerGetStateInput,
  ComputerPauseGrantInput,
  ComputerRefreshApprovalTabsInput,
  ComputerRefreshApprovalTabsResult,
  ComputerRespondApprovalInput,
  ComputerRespondApprovalResult,
  ComputerStopAllInput,
  ComputerStopAllResult,
  ComputerStopGrantInput,
  ComputerUpdateAppListInput,
  ComputerUpdateAppListResult,
} from "./computerUse.ts";
import {
  DeviceActionInput,
  DeviceChannelCredit,
  DeviceChannelError,
  DeviceChannelEvent,
  DeviceChannelOpen,
  DeviceChannelSend,
  DeviceCloseInput,
  DeviceDetail,
  DeviceDetailInput,
  DeviceError,
  DeviceListInput,
  DeviceLogsInput,
  DeviceLogsResult,
  DeviceOpenInput,
  DeviceServiceState,
  DeviceSession,
  DeviceShutdownInput,
  DeviceUpdateToolInput,
} from "./device.ts";
import {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemBrowseError,
} from "./filesystem.ts";
import {
  DictationError,
  DictationModelRequest,
  DictationStatus,
  DictationTranscribeInput,
  DictationTranscribeResult,
} from "./dictation.ts";
import { UsageReadError, UsageSummary, UsageSummaryInput } from "./usage.ts";
import {
  McpAppCallToolInput,
  McpAppError,
  McpAppLoadInput,
  McpAppLoadResult,
  McpAppToolResult,
} from "./mcpApps.ts";
import {
  GitActionProgressEvent,
  VcsCommitDetailsInput,
  VcsCommitDetailsResult,
  VcsCommitGraphInput,
  VcsCommitGraphResult,
  VcsDiscardChangesInput,
  VcsDiscardChangesResult,
  VcsStageChangesInput,
  VcsStageChangesResult,
  VcsUnstageChangesInput,
  VcsUnstageChangesResult,
  VcsReadRepositoryFileInput,
  VcsReadRepositoryFileResult,
  VcsWorkingTreeDiffInput,
  VcsWorkingTreeDiffResult,
  VcsMergeRefInput,
  VcsMergeRefResult,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
  GitCommandError,
  VcsWorktreeInUseError,
  GitGenerateCommitMessageInput,
  GitGenerateCommitMessageResult,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateTagInput,
  VcsCreateTagResult,
  VcsDeleteBranchInput,
  VcsDeleteBranchResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsListWorktreesInput,
  VcsListWorktreesResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  GitManagerServiceError,
  GitApplyAuthRemediationInput,
  GitApplyAuthRemediationResult,
  GitAuthRemediationPlan,
  GitAuthRemediationPlanInput,
  GitGeneratePullRequestDraftInput,
  GitGeneratePullRequestDraftResult,
  GitInspectForcePushInput,
  GitInspectForcePushResult,
  GitPreparePullRequestDraftInput,
  GitPreparePullRequestDraftResult,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  VcsApplyStashInput,
  VcsApplyStashResult,
  VcsCreateStashInput,
  VcsCreateStashResult,
  VcsDropStashInput,
  VcsDropStashResult,
  VcsListStashesInput,
  VcsListStashesResult,
  VcsPullInput,
  GitPullRequestRefInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  VcsListWorktreeSnapshotsInput,
  VcsPreviewWorktreeCleanupInput,
  VcsPreviewWorktreeCleanupResult,
  VcsRunWorktreeCleanupInput,
  VcsRunWorktreeCleanupResult,
  VcsListWorktreeSnapshotsResult,
  VcsRestoreWorktreeSnapshotInput,
  VcsRestoreWorktreeSnapshotResult,
  VcsDeleteWorktreeSnapshotInput,
  VcsHandoffCheckoutInput,
  VcsHandoffCheckoutResult,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  VcsRefreshRemoteStatusInput,
  VcsStatusInput,
  VcsStatusLocalResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "./git.ts";
import {
  PullRequestActionInput,
  PullRequestActionResult,
  PullRequestActivity,
  PullRequestActivityInput,
  PullRequestCommentInput,
  PullRequestCommentResult,
  PullRequestCommentUpdateInput,
  PullRequestDetail,
  PullRequestDetailInput,
  PullRequestDiffInput,
  PullRequestDiffResult,
  PullRequestListInput,
  PullRequestListResult,
  PullRequestListProgress,
  PullRequestLookupInput,
  PullRequestLookupResult,
  PullRequestObservation,
  PullRequestReactionInput,
  PullRequestRef,
  PullRequestReviewerCandidateList,
  PullRequestReviewerRequestInput,
  PullRequestReviewInput,
  PullRequestReviewResult,
  PullRequestServiceError,
  PullRequestSetFileViewedInput,
  PullRequestSetFileViewedResult,
  PullRequestThreadReplyInput,
  PullRequestThreadResolutionInput,
  PullRequestUpdateInput,
} from "./pullRequest.ts";
import { KeybindingsConfigError } from "./keybindings.ts";
import {
  ChatAttachmentReadError,
  ChatAttachmentReadInput,
  ChatAttachmentReadResult,
  CodexInlineVisualizationReadError,
  CodexInlineVisualizationReadInput,
  CodexInlineVisualizationReadResult,
  AgentPageReadError,
  AgentPageReadInput,
  AgentPageViewerThemeInput,
  CommandRunError,
  CommandRunSendOutputInput,
  CommandRunSendOutputResult,
  CommandRunStartInput,
  CommandRunStartResult,
  AgentPageReadResult,
  ClientOrchestrationCommand,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  OrchestrationEstimateThreadStorageError,
  OrchestrationEstimateThreadStorageInput,
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetTurnFileError,
  OrchestrationGetTurnFileInput,
  OrchestrationListProjectMediaError,
  OrchestrationListProjectMediaInput,
  OrchestrationMeasureDeletedThreadRecoveryInput,
  OrchestrationReadChatMediaInput,
  OrchestrationGetRevertPlanError,
  OrchestrationGetRevertPlanInput,
  OrchestrationGetSnapshotError,
  OrchestrationGetTurnActivitiesError,
  OrchestrationGetTurnActivitiesInput,
  OrchestrationThreadSearchError,
  OrchestrationThreadSearchInput,
  OrchestrationGetTurnDiffError,
  OrchestrationGetTurnDiffInput,
  OrchestrationReplayEventsError,
  OrchestrationReplayEventsInput,
  OrchestrationWarmUpTurnInput,
  ChoiceDraftKey,
  ChoiceDraftSnapshot,
  SetChoiceDraftInput,
  OrchestrationRpcSchemas,
} from "./orchestration.ts";
import {
  ProviderExternalThreadError,
  ProviderExternalThreadImportInput,
  ProviderExternalThreadImportResult,
  ProviderExternalThreadListInput,
  ProviderExternalThreadListResult,
  ProviderStartReviewError,
  ProviderStartReviewInput,
  ProviderStartReviewResult,
  ProviderRealtimeAppendAudioInput,
  ProviderRealtimeAudioChunk,
  ProviderRealtimeError,
  ProviderRealtimeStartInput,
  ProviderCommandOutputInput,
  ProviderCommandOutputResult,
  ProviderSubagentInputError,
  ProviderSubagentInputRequest,
  ProviderSubagentInputResult,
  ProviderSubagentTranscriptError,
  ProviderSubagentTranscriptInput,
  ProviderSubagentTranscriptResult,
} from "./provider.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  ProviderExtensionMcpOAuthStartInput,
  ProviderExtensionMcpOAuthStartResult,
  ProviderExtensionMcpReloadInput,
  ProviderExtensionMcpReloadResult,
  ProviderExtensionMcpServerRemoveInput,
  ProviderExtensionMcpServerRemoveResult,
  ProviderExtensionMcpServerSaveInput,
  ProviderExtensionMcpServerSaveResult,
  ProviderExtensionMcpServerToggleInput,
  ProviderExtensionMcpServerToggleResult,
  ProviderExtensionMcpToolPolicyInput,
  ProviderExtensionMcpToolPolicyResult,
  ProviderExtensionMcpServerPreloadInput,
  ProviderExtensionMcpServerPreloadResult,
  ProviderExtensionMcpResourceReadInput,
  ProviderExtensionMcpResourceReadResult,
  ProviderExtensionMcpToolCallInput,
  ProviderExtensionMcpToolCallResult,
  ProviderExtensionMarketplaceAddInput,
  ProviderExtensionMarketplaceAddResult,
  ProviderExtensionMarketplaceRemoveInput,
  ProviderExtensionMarketplaceRemoveResult,
  ProviderExtensionOperationStatusInput,
  ProviderExtensionOperationStatusResult,
  ProviderExtensionPluginInstallInput,
  ProviderExtensionPluginInstallResult,
  ProviderExtensionPluginReadInput,
  ProviderExtensionPluginReadResult,
  ProviderExtensionPluginMarketplaceRefreshInput,
  ProviderExtensionPluginMarketplaceRefreshResult,
  ProviderExtensionPluginToggleInput,
  ProviderExtensionPluginToggleResult,
  ProviderExtensionPluginUninstallInput,
  ProviderExtensionPluginUninstallResult,
  ProviderExtensionPluginUpdateInput,
  ProviderExtensionPluginUpdateResult,
  ProviderExtensionSkillCreateInput,
  ProviderExtensionSkillCreateResult,
  ProviderExtensionSkillDeleteInput,
  ProviderExtensionSkillDeleteResult,
  ProviderExtensionSkillReadInput,
  ProviderExtensionSkillReadResult,
  ProviderExtensionSkillToggleInput,
  ProviderExtensionSkillToggleResult,
  ProviderExtensionsError,
  ProviderExtensionsInventoryInput,
  ProviderExtensionsInventoryResult,
  ProviderInstructionFilesInput,
  ProviderInstructionFilesResult,
  ProviderInstructionWriteInput,
  ProviderInstructionWriteResult,
} from "./providerExtensions.ts";
import {
  ProjectFaviconError,
  ProjectFaviconInput,
  ProjectFaviconResult,
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectReadMediaChunkInput,
  ProjectReadMediaChunkResult,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectRestoreOriginalError,
  ProjectRestoreOriginalInput,
  ProjectRestoreOriginalResult,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";
import {
  AcpRegistryAddInput,
  AcpRegistryAddResult,
  AcpRegistryCatalog,
  AcpRegistryError,
  AcpRegistryListInput,
  AcpRegistryRemoveInput,
} from "./acpRegistry.ts";
import {
  ProviderAuthError,
  ProviderAuthEvent,
  ProviderAuthResizeInput,
  ProviderAuthRespondInput,
  ProviderAuthStartInput,
  ProviderAuthStopInput,
  ProviderAuthSubscribeInput,
  ProviderAuthWriteInput,
} from "./providerAuth.ts";
import {
  ProviderAccountAddInput,
  ProviderAccountAddResult,
  ProviderAccountError,
  ProviderAccountRemoveInput,
} from "./providerAccounts.ts";
import {
  TerminalClearInput,
  TerminalCloseInput,
  TerminalResolveInterruptedInput,
  TerminalResolvePortInUseInput,
  TerminalError,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalStreamEvent,
  TerminalSubscribeInput,
  TerminalWriteInput,
} from "./terminal.ts";
import {
  ServerConfigStreamEvent,
  ServerConfig,
  ServerStall,
  ServerProviderDataSharingError,
  ServerProviderDataSharingSetInput,
  ServerProviderDataSharingSetResult,
  ServerProviderRateLimitResetCreditConsumeInput,
  ServerProviderRateLimitResetCreditConsumeResult,
  ServerProviderRateLimitResetCreditError,
  ServerProviderUpdateBlockerResolutionResult,
  ServerProviderUpdateError,
  ServerProviderUpdateInput,
  ServerLifecycleStreamEvent,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerProviderUpdatedPayload,
  ServerTraceDiagnosticsResult,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerThreadCpuUsageResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerResolveBackgroundRunsInput,
  ServerResolveBackgroundRunsResult,
  ServerStopBackgroundRunInput,
  ServerReadBackgroundRunOutputInput,
  ServerReadBackgroundRunOutputResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import { ServerSettings, ServerSettingsError, ServerSettingsPatch } from "./settings.ts";
import {
  WorkflowReadAgentTranscriptInput,
  WorkflowReadRunFileInput,
  WorkflowReadRunFileResult,
  WorkflowRequestError,
  WorkflowSaveCommandInput,
  WorkflowSaveCommandResult,
} from "./workflow.ts";
import {
  SwarmReadMemberTranscriptInput,
  SwarmReadStateInput,
  SwarmReadStateResult,
  SwarmRequestError,
} from "./swarm.ts";
import {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlDiscoveryResult,
  SourceControlListRepositoriesInput,
  SourceControlListRepositoriesResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryError,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
  SourceControlToolUpdateError,
  SourceControlToolUpdateInput,
  SourceControlToolUpdateResult,
  SourceControlSetupState,
  GitHubAuthState,
  StartGitHubAuthInput,
  CancelGitHubAuthInput,
  GitHubAccountSwitchInput,
  AzureDevOpsAuthState,
  AzureDevOpsPatSignInInput,
  AzureDevOpsSignOutInput,
  SourceControlTokenSignInInput,
  SourceControlHostSignOutInput,
  SourceControlHostAuthResult,
  BitbucketCredentialsSaveInput,
  SourceControlProviderAuth,
  SourceControlProviderError,
} from "./sourceControl.ts";
import { VcsError } from "./vcs.ts";
import {
  ReportProblemAccount,
  ReportProblemError,
  ReportProblemInput,
  ReportProblemResult,
} from "./reportProblem.ts";
import {
  GitHubStarTelemetryEvent,
  RepositoryStarStatus,
  StarRepositoryInput,
  StarRepositoryResult,
} from "./repositoryStar.ts";

export const WS_METHODS = {
  // Project registry methods
  projectsList: "projects.list",
  projectsAdd: "projects.add",
  projectsRemove: "projects.remove",
  projectsSearchEntries: "projects.searchEntries",
  projectsWriteFile: "projects.writeFile",
  projectsRestoreOriginal: "projects.restoreOriginal",
  projectsListEntries: "projects.listEntries",
  projectsReadFile: "projects.readFile",
  projectsReadMediaChunk: "projects.readMediaChunk",
  projectsFavicon: "projects.favicon",

  // Chat attachment methods
  attachmentsRead: "attachments.read",

  // Codex inline visualization methods
  visualizationsRead: "visualizations.read",

  // Agent page methods
  pagesRead: "pages.read",
  pagesReportViewerTheme: "pages.reportViewerTheme",

  // Suggested commands run from the chat
  commandRunsStart: "commandRuns.start",
  commandRunsSendOutput: "commandRuns.sendOutput",

  // Shell methods
  shellOpenInEditor: "shell.openInEditor",

  // Filesystem methods
  filesystemBrowse: "filesystem.browse",

  // VCS methods
  vcsPull: "vcs.pull",
  vcsListStashes: "vcs.listStashes",
  vcsCreateStash: "vcs.createStash",
  vcsApplyStash: "vcs.applyStash",
  vcsDropStash: "vcs.dropStash",
  vcsRefreshLocalStatus: "vcs.refreshLocalStatus",
  vcsRefreshStatus: "vcs.refreshStatus",
  vcsRefreshRemoteStatus: "vcs.refreshRemoteStatus",
  vcsListRefs: "vcs.listRefs",
  vcsCommitGraph: "vcs.commitGraph",
  vcsCommitDetails: "vcs.commitDetails",
  vcsWorkingTreeDiff: "vcs.workingTreeDiff",
  vcsReadRepositoryFile: "vcs.readRepositoryFile",
  vcsDiscardChanges: "vcs.discardChanges",
  vcsStageChanges: "vcs.stageChanges",
  vcsUnstageChanges: "vcs.unstageChanges",
  vcsCreateWorktree: "vcs.createWorktree",
  vcsListWorktrees: "vcs.listWorktrees",
  vcsRemoveWorktree: "vcs.removeWorktree",
  vcsPreviewWorktreeCleanup: "vcs.previewWorktreeCleanup",
  vcsRunWorktreeCleanup: "vcs.runWorktreeCleanup",
  vcsListWorktreeSnapshots: "vcs.listWorktreeSnapshots",
  vcsRestoreWorktreeSnapshot: "vcs.restoreWorktreeSnapshot",
  vcsDeleteWorktreeSnapshot: "vcs.deleteWorktreeSnapshot",
  vcsHandoffCheckout: "vcs.handoffCheckout",
  vcsCreateRef: "vcs.createRef",
  vcsCreateTag: "vcs.createTag",
  vcsDeleteBranch: "vcs.deleteBranch",
  vcsSwitchRef: "vcs.switchRef",
  vcsMergeRef: "vcs.mergeRef",
  vcsInit: "vcs.init",

  // Git workflow methods
  gitRunStackedAction: "git.runStackedAction",
  gitInspectForcePush: "git.inspectForcePush",
  gitGenerateCommitMessage: "git.generateCommitMessage",
  gitPreparePullRequestDraft: "git.preparePullRequestDraft",
  gitGeneratePullRequestDraft: "git.generatePullRequestDraft",
  gitResolvePullRequest: "git.resolvePullRequest",
  gitPreparePullRequestThread: "git.preparePullRequestThread",
  gitAuthRemediationPlan: "git.authRemediationPlan",
  gitApplyAuthRemediation: "git.applyAuthRemediation",

  // Pull request methods
  pullRequestsList: "pullRequests.list",
  pullRequestsStreamList: "pullRequests.streamList",
  pullRequestsLookup: "pullRequests.lookup",
  pullRequestsSubscribeObservations: "pullRequests.subscribeObservations",
  pullRequestsDetail: "pullRequests.detail",
  pullRequestsActivity: "pullRequests.activity",
  pullRequestsDiff: "pullRequests.diff",
  pullRequestsSetFileViewed: "pullRequests.setFileViewed",
  pullRequestsComment: "pullRequests.comment",
  pullRequestsRunAction: "pullRequests.runAction",
  pullRequestsSubmitReview: "pullRequests.submitReview",
  pullRequestsReplyToThread: "pullRequests.replyToThread",
  pullRequestsSetThreadResolution: "pullRequests.setThreadResolution",
  pullRequestsSetReaction: "pullRequests.setReaction",
  pullRequestsUpdate: "pullRequests.update",
  pullRequestsUpdateComment: "pullRequests.updateComment",
  pullRequestsReviewerCandidates: "pullRequests.reviewerCandidates",
  pullRequestsRequestReviewers: "pullRequests.requestReviewers",

  // Issue methods
  issuesList: "issues.list",
  issuesDetail: "issues.detail",
  issuesComments: "issues.comments",
  issuesCandidates: "issues.candidates",
  issuesCreate: "issues.create",
  issuesComment: "issues.comment",
  issuesUpdate: "issues.update",
  issuesUpdateComment: "issues.updateComment",
  issuesSetState: "issues.setState",
  issuesSetReaction: "issues.setReaction",
  issuesSubscribeSeen: "issues.subscribeSeen",
  issuesUpdateSeen: "issues.updateSeen",
  issuesJiraStatus: "issues.jiraStatus",
  issuesJiraSaveCredentials: "issues.jiraSaveCredentials",
  issuesJiraClearCredentials: "issues.jiraClearCredentials",
  ciRepositories: "ci.repositories",
  ciRuns: "ci.runs",
  ciRun: "ci.run",
  ciJobLog: "ci.jobLog",
  ciWorkflows: "ci.workflows",
  ciRefs: "ci.refs",
  ciDispatch: "ci.dispatch",
  ciRunAction: "ci.runAction",
  ciInsights: "ci.insights",
  ciInsightJobs: "ci.insightJobs",
  ciSubscribeAlerts: "ci.subscribeAlerts",
  ciUpdateAlerts: "ci.updateAlerts",

  // Terminal methods
  terminalOpen: "terminal.open",
  terminalWrite: "terminal.write",
  terminalResize: "terminal.resize",
  terminalClear: "terminal.clear",
  terminalRestart: "terminal.restart",
  terminalClose: "terminal.close",
  terminalResolveInterrupted: "terminal.resolveInterrupted",
  terminalResolvePortInUse: "terminal.resolvePortInUse",

  // Provider sign-in methods (settings-owned, ephemeral PTY)
  providerAuthStart: "providerAuth.start",
  providerAuthWrite: "providerAuth.write",
  providerAuthResize: "providerAuth.resize",
  providerAuthStop: "providerAuth.stop",
  providerAuthRespond: "providerAuth.respond",
  providerAuthSubscribe: "providerAuth.subscribe",

  // Realtime audio methods
  realtimeAppendAudio: "realtime.appendAudio",
  realtimeSubscribeAudio: "realtime.subscribeAudio",

  // Composer dictation (local speech-to-text)
  dictationSubscribeStatus: "dictation.subscribeStatus",
  dictationDownloadModel: "dictation.downloadModel",
  dictationCancelDownload: "dictation.cancelDownload",
  dictationRemoveModel: "dictation.removeModel",
  dictationWarmUp: "dictation.warmUp",
  dictationTranscribe: "dictation.transcribe",

  // Server meta
  serverGetConfig: "server.getConfig",
  serverRefreshProviders: "server.refreshProviders",
  serverStartProviderReview: "server.startProviderReview",
  serverReadSubagentTranscript: "server.readSubagentTranscript",
  serverSendSubagentInput: "server.sendSubagentInput",
  serverListExternalProviderThreads: "server.listExternalProviderThreads",
  serverImportExternalProviderThread: "server.importExternalProviderThread",
  serverConsumeProviderRateLimitResetCredit: "server.consumeProviderRateLimitResetCredit",
  serverSetProviderDataSharing: "server.setProviderDataSharing",
  serverFleetUpdate: "server.fleetUpdate",
  serverUpdateProvider: "server.updateProvider",
  serverResolveProviderUpdateBlockers: "server.resolveProviderUpdateBlockers",
  serverUpsertKeybinding: "server.upsertKeybinding",
  serverRemoveKeybinding: "server.removeKeybinding",
  serverGetSettings: "server.getSettings",
  serverUpdateSettings: "server.updateSettings",
  serverAddProviderAccount: "server.addProviderAccount",
  serverRemoveProviderAccount: "server.removeProviderAccount",
  serverListAcpRegistryAgents: "server.listAcpRegistryAgents",
  serverAddAcpRegistryAgent: "server.addAcpRegistryAgent",
  serverRemoveAcpRegistryAgent: "server.removeAcpRegistryAgent",
  serverDiscoverSourceControl: "server.discoverSourceControl",
  serverUpdateSourceControlTool: "server.updateSourceControlTool",
  serverGetSourceControlSetup: "server.getSourceControlSetup",
  serverStartGitHubAuth: "server.startGitHubAuth",
  serverCancelGitHubAuth: "server.cancelGitHubAuth",
  serverSwitchGitHubAccount: "server.switchGitHubAccount",
  serverStartAzureDevOpsAuth: "server.startAzureDevOpsAuth",
  serverCancelAzureDevOpsAuth: "server.cancelAzureDevOpsAuth",
  serverSignInAzureDevOpsPat: "server.signInAzureDevOpsPat",
  serverSignOutAzureDevOps: "server.signOutAzureDevOps",
  serverSignInSourceControlToken: "server.signInSourceControlToken",
  serverSignOutSourceControlHost: "server.signOutSourceControlHost",
  serverSaveBitbucketCredentials: "server.saveBitbucketCredentials",
  serverClearBitbucketCredentials: "server.clearBitbucketCredentials",
  serverGetReportProblemAccount: "server.getReportProblemAccount",
  serverReportProblem: "server.reportProblem",
  serverGetRepositoryStarStatus: "server.getRepositoryStarStatus",
  serverStarRepository: "server.starRepository",
  serverRecordSetupEvent: "server.recordSetupEvent",
  serverRecordWhatsNewEvent: "server.recordWhatsNewEvent",
  serverListRecentAgentFolders: "server.listRecentAgentFolders",
  serverRecordGitHubStarEvent: "server.recordGitHubStarEvent",
  serverGetTraceDiagnostics: "server.getTraceDiagnostics",
  serverGetProcessDiagnostics: "server.getProcessDiagnostics",
  serverGetProcessResourceHistory: "server.getProcessResourceHistory",
  serverGetThreadCpuUsage: "server.getThreadCpuUsage",
  serverSignalProcess: "server.signalProcess",
  serverResolveBackgroundRuns: "server.resolveBackgroundRuns",
  serverStopBackgroundRun: "server.stopBackgroundRun",
  serverReadBackgroundRunOutput: "server.readBackgroundRunOutput",
  serverReadCommandOutput: "server.readCommandOutput",
  serverLoadMcpApp: "server.loadMcpApp",
  serverCallMcpAppTool: "server.callMcpAppTool",
  serverReadWorkflowRunFile: "server.readWorkflowRunFile",
  serverReadWorkflowAgentTranscript: "server.readWorkflowAgentTranscript",
  serverSaveWorkflowCommand: "server.saveWorkflowCommand",
  serverReadSwarmState: "server.readSwarmState",
  serverReadSwarmMemberTranscript: "server.readSwarmMemberTranscript",
  serverGetProviderExtensions: "server.getProviderExtensions",
  serverStartProviderExtensionMcpOAuth: "server.startProviderExtensionMcpOAuth",
  serverGetProviderExtensionOperationStatus: "server.getProviderExtensionOperationStatus",
  serverReloadProviderExtensionMcpServers: "server.reloadProviderExtensionMcpServers",
  serverSaveProviderExtensionMcpServer: "server.saveProviderExtensionMcpServer",
  serverRemoveProviderExtensionMcpServer: "server.removeProviderExtensionMcpServer",
  serverSetProviderExtensionMcpServerEnabled: "server.setProviderExtensionMcpServerEnabled",
  serverSetProviderExtensionMcpToolPolicy: "server.setProviderExtensionMcpToolPolicy",
  serverSetProviderExtensionMcpServerPreload: "server.setProviderExtensionMcpServerPreload",
  serverSetProviderExtensionSkillEnabled: "server.setProviderExtensionSkillEnabled",
  serverReadProviderExtensionSkill: "server.readProviderExtensionSkill",
  serverCreateProviderExtensionSkill: "server.createProviderExtensionSkill",
  serverDeleteProviderExtensionSkill: "server.deleteProviderExtensionSkill",
  serverReadProviderExtensionPlugin: "server.readProviderExtensionPlugin",
  serverInstallProviderExtensionPlugin: "server.installProviderExtensionPlugin",
  serverUninstallProviderExtensionPlugin: "server.uninstallProviderExtensionPlugin",
  serverSetProviderExtensionPluginEnabled: "server.setProviderExtensionPluginEnabled",
  serverUpdateProviderExtensionPlugin: "server.updateProviderExtensionPlugin",
  serverRefreshProviderExtensionPluginMarketplaces:
    "server.refreshProviderExtensionPluginMarketplaces",
  serverAddProviderExtensionMarketplace: "server.addProviderExtensionMarketplace",
  serverRemoveProviderExtensionMarketplace: "server.removeProviderExtensionMarketplace",
  serverCallProviderExtensionMcpTool: "server.callProviderExtensionMcpTool",
  serverReadProviderExtensionMcpResource: "server.readProviderExtensionMcpResource",
  serverGetProviderInstructionFiles: "server.getProviderInstructionFiles",
  serverWriteProviderInstructionFile: "server.writeProviderInstructionFile",

  // Usage reporting methods
  usageSummary: "usage.summary",

  // Source control methods
  sourceControlLookupRepository: "sourceControl.lookupRepository",
  sourceControlListRepositories: "sourceControl.listRepositories",
  sourceControlCloneRepository: "sourceControl.cloneRepository",
  sourceControlPublishRepository: "sourceControl.publishRepository",

  // Streaming subscriptions
  previewAutomationConnect: "previewAutomationConnect",
  previewAutomationRespond: "previewAutomationRespond",
  previewAutomationProgress: "previewAutomationProgress",
  previewAutomationConnectClient: "previewAutomationConnectClient",
  previewAutomationClaim: "previewAutomationClaim",
  previewAutomationActive: "previewAutomationActive",
  previewRemoteStatus: "previewRemoteStatus",
  previewRemoteCommand: "previewRemoteCommand",
  previewTunnelOpen: "previewTunnelOpen",
  previewTunnelWrite: "previewTunnelWrite",
  previewTunnelCredit: "previewTunnelCredit",
  previewLocalServers: "previewLocalServers",
  deviceList: "device.list",
  deviceUpdateTool: "device.updateTool",
  deviceOpen: "device.open",
  deviceClose: "device.close",
  deviceShutdown: "device.shutdown",
  deviceDetail: "device.detail",
  deviceAction: "device.action",
  deviceLogs: "device.logs",
  subscribeDeviceState: "subscribeDeviceState",
  deviceChannelOpen: "device.channelOpen",
  deviceChannelSend: "device.channelSend",
  deviceChannelCredit: "device.channelCredit",
  computerGetState: "computer.getState",
  subscribeComputerState: "subscribeComputerState",
  computerRespondApproval: "computer.respondApproval",
  computerRefreshApprovalTabs: "computer.refreshApprovalTabs",
  computerPauseGrant: "computer.pauseGrant",
  computerStopGrant: "computer.stopGrant",
  computerStopAll: "computer.stopAll",
  computerUpdateAppList: "computer.updateAppList",
  computerDisconnectChrome: "computer.disconnectChrome",
  subscribeVcsStatus: "subscribeVcsStatus",
  subscribeTerminalEvents: "subscribeTerminalEvents",
  subscribeServerConfig: "subscribeServerConfig",
  subscribeServerStalls: "subscribeServerStalls",
  subscribeServerLifecycle: "subscribeServerLifecycle",
  subscribeAuthAccess: "subscribeAuthAccess",
  subscribeRelayAccess: "subscribeRelayAccess",

  // Connect a device (relay v2). Host-side methods are owner-only.
  relayCreateInvite: "relay.createInvite",
  relayCancelInvite: "relay.cancelInvite",
  relayRespondToJoinRequest: "relay.respondToJoinRequest",
  relaySubmitJoin: "relay.submitJoin",
  relayDirectRoutes: "relay.directRoutes",

  // Phone alerts. A paired phone's own session.
  pushRegister: "push.register",
  pushUnregister: "push.unregister",
  pushSendTest: "push.sendTest",
  /** Every client: the thread on screen, so it gets no alerts meanwhile. */
  presenceSetViewing: "presence.setViewing",
  presenceSuggestionRetry: "presence.suggestionRetry",
  /** Every client: this window is in use, so phones that asked to can stay quiet. */
  presenceNoteActive: "presence.noteActive",

  // A thread's check results against its code and pull request. Owner and client sessions alike.
  checkReceiptsSubscribe: "checkReceipts.subscribe",
  checkReceiptsRefresh: "checkReceipts.refresh",
  checkReceiptsAddToPullRequest: "checkReceipts.addToPullRequest",

  // Computer links. Owner and client sessions alike.
  linksList: "links.list",
  linksSubscribe: "links.subscribe",
  linksCreateInvite: "links.createInvite",
  linksAccept: "links.accept",
  linksSetAccess: "links.setAccess",
  linksRemove: "links.remove",
  linksRespondRequest: "links.respondRequest",
  linksReadThread: "links.readThread",
  linksNoteFleetViewed: "links.noteFleetViewed",

  // Scheduled tasks. Owner and client sessions alike.
  projectContextSubscribe: "projectContext.subscribe",
  projectContextSetBrief: "projectContext.setBrief",
  projectContextReadNote: "projectContext.readNote",
  projectContextChangeNote: "projectContext.changeNote",
  scheduledTasksSubscribe: "scheduledTasks.subscribe",
  scheduledTasksListRuns: "scheduledTasks.listRuns",
  scheduledTasksCreate: "scheduledTasks.create",
  scheduledTasksUpdate: "scheduledTasks.update",
  scheduledTasksDelete: "scheduledTasks.delete",
  scheduledTasksRunNow: "scheduledTasks.runNow",
  scheduledTasksRespondRequest: "scheduledTasks.respondRequest",
  settingsChangeRespond: "settingsChange.respond",
  settingsChangeReportDevice: "settingsChange.reportDevice",
  secretRequestRespond: "secretRequest.respond",
  secretRequestRemove: "secretRequest.remove",
  scheduledTasksWebhookAddress: "scheduledTasks.webhookAddress",
  scheduledTasksRotateWebhookAddress: "scheduledTasks.rotateWebhookAddress",
  scheduledTasksSetWebhookSigningSecret: "scheduledTasks.setWebhookSigningSecret",
  scheduledTasksRevealWebhookSigningSecret: "scheduledTasks.revealWebhookSigningSecret",
  scheduledTasksGitHubContext: "scheduledTasks.gitHubContext",
  scheduledTasksConnectGitHub: "scheduledTasks.connectGitHub",
  scheduledTasksDisconnectGitHub: "scheduledTasks.disconnectGitHub",
  scheduledTasksListWebhookEvents: "scheduledTasks.listWebhookEvents",
  scheduledTasksWebhookEvent: "scheduledTasks.webhookEvent",
  scheduledTasksTestWebhook: "scheduledTasks.testWebhook",
  scheduledTasksRunWithWebhookEvent: "scheduledTasks.runWithWebhookEvent",
  scheduledTasksDismissWebhookAddressChange: "scheduledTasks.dismissWebhookAddressChange",
  // Custom themes: this computer's theme library.
  themesSubscribe: "themes.subscribe",
  themesRead: "themes.read",
  themesSave: "themes.save",
  themesRename: "themes.rename",
  themesReplace: "themes.replace",
  themesDelete: "themes.delete",
  themesRestore: "themes.restore",
  themesMerge: "themes.merge",
  themesPick: "themes.pick",
  themesMergePick: "themes.mergePick",
  // The Showcase: themes people shared, in the public Threadlines/themes repository.
  themeShowcaseList: "themeShowcase.list",
  themeShowcasePicture: "themeShowcase.picture",
  themeShowcaseRead: "themeShowcase.read",
  themeShowcasePrepare: "themeShowcase.prepare",
  themeShowcaseSubmit: "themeShowcase.submit",
  themeShowcaseSubmissions: "themeShowcase.submissions",
  themeShowcaseTakeBack: "themeShowcase.takeBack",
  themeVsCodeSearch: "themeVsCode.search",
  themeVsCodeRead: "themeVsCode.read",
  // Moving a thread to a linked computer.
  movesPreview: "moves.preview",
  movesStart: "moves.start",
  movesCancel: "moves.cancel",
  movesQueue: "moves.queue",
  movesUnqueue: "moves.unqueue",
  movesRetry: "moves.retry",
  // Several threads at once.
  movesPreviewMany: "moves.previewMany",
  movesQueueMany: "moves.queueMany",
  movesSetMode: "moves.setMode",
  movesBatchStatus: "moves.batchStatus",
  movesRespondMany: "moves.respondMany",

  // Setting up a project on another computer
  projectSetupsSource: "projectSetups.source",
  projectSetupsReadFiles: "projectSetups.readFiles",
  projectSetupsInspectDestination: "projectSetups.inspectDestination",
  projectSetupsStart: "projectSetups.start",
  projectSetupsCancel: "projectSetups.cancel",
  projectSetupsDismiss: "projectSetups.dismiss",
  projectSetupsSubscribe: "projectSetups.subscribe",
  projectChecksInspect: "projectChecks.inspect",
  projectChecksTry: "projectChecks.try",
  worktreePortsInspect: "worktreePorts.inspect",

  // What fills this computer's disk
  storageReadSpace: "storage.readSpace",
  storageSubscribe: "storage.subscribe",
  storageScan: "storage.scan",
  storageCancelScan: "storage.cancelScan",
  storageRun: "storage.run",
  storageUseDrive: "storage.useDrive",
  storageMovePictures: "storage.movePictures",
  storageSubscribeLowSpace: "storage.subscribeLowSpace",
  storageMarkLowSpaceSeen: "storage.markLowSpaceSeen",

  // Agents outside Threadlines; owner only.
  outsideAgentsSubscribe: "outsideAgents.subscribe",
  outsideAgentsApprove: "outsideAgents.approve",
  outsideAgentsDeny: "outsideAgents.deny",
  outsideAgentsDenyAll: "outsideAgents.denyAll",
  outsideAgentsResumeRequests: "outsideAgents.resumeRequests",
  outsideAgentsUpdate: "outsideAgents.update",
  outsideAgentsRemove: "outsideAgents.remove",
  outsideAgentsReach: "outsideAgents.reach",
  outsideAgentsReachAsk: "outsideAgents.reachAsk",
  outsideAgentsReachRemove: "outsideAgents.reachRemove",
  outsideAgentsAssistantCode: "outsideAgents.assistantCode",
  outsideAgentsAssistantCodeCancel: "outsideAgents.assistantCodeCancel",
  outsideAgentsCreateKey: "outsideAgents.createKey",
  outsideAgentsAlertTargetCreate: "outsideAgents.alertTargetCreate",
  outsideAgentsAlertTargetUpdate: "outsideAgents.alertTargetUpdate",
  outsideAgentsAlertTargetSetOn: "outsideAgents.alertTargetSetOn",
  outsideAgentsAlertTargetRemove: "outsideAgents.alertTargetRemove",
  outsideAgentsAlertTargetTest: "outsideAgents.alertTargetTest",
  outsideAgentsAlertTargetSecret: "outsideAgents.alertTargetSecret",
} as const;

export const WsServerUpsertKeybindingRpc = Rpc.make(WS_METHODS.serverUpsertKeybinding, {
  payload: ServerUpsertKeybindingInput,
  success: ServerUpsertKeybindingResult,
  error: KeybindingsConfigError,
});

export const WsServerRemoveKeybindingRpc = Rpc.make(WS_METHODS.serverRemoveKeybinding, {
  payload: ServerRemoveKeybindingInput,
  success: ServerRemoveKeybindingResult,
  error: KeybindingsConfigError,
});

export const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError]),
});

export const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    /**
     * When supplied, only refresh this specific provider instance. When
     * omitted, refresh all configured instances — the legacy `refresh()`
     * behaviour retained for transports that still dispatch untargeted
     * refreshes.
     */
    instanceId: Schema.optional(ProviderInstanceId),
  }),
  success: ServerProviderUpdatedPayload,
});

export const WsServerStartProviderReviewRpc = Rpc.make(WS_METHODS.serverStartProviderReview, {
  payload: ProviderStartReviewInput,
  success: ProviderStartReviewResult,
  error: ProviderStartReviewError,
});

export const WsServerReadSubagentTranscriptRpc = Rpc.make(WS_METHODS.serverReadSubagentTranscript, {
  payload: ProviderSubagentTranscriptInput,
  success: ProviderSubagentTranscriptResult,
  error: ProviderSubagentTranscriptError,
});

export const WsServerSendSubagentInputRpc = Rpc.make(WS_METHODS.serverSendSubagentInput, {
  payload: ProviderSubagentInputRequest,
  success: ProviderSubagentInputResult,
  error: ProviderSubagentInputError,
});

export const WsServerListExternalProviderThreadsRpc = Rpc.make(
  WS_METHODS.serverListExternalProviderThreads,
  {
    payload: ProviderExternalThreadListInput,
    success: ProviderExternalThreadListResult,
    error: ProviderExternalThreadError,
  },
);

export const WsServerImportExternalProviderThreadRpc = Rpc.make(
  WS_METHODS.serverImportExternalProviderThread,
  {
    payload: ProviderExternalThreadImportInput,
    success: ProviderExternalThreadImportResult,
    error: ProviderExternalThreadError,
  },
);

export const WsServerConsumeProviderRateLimitResetCreditRpc = Rpc.make(
  WS_METHODS.serverConsumeProviderRateLimitResetCredit,
  {
    payload: ServerProviderRateLimitResetCreditConsumeInput,
    success: ServerProviderRateLimitResetCreditConsumeResult,
    error: ServerProviderRateLimitResetCreditError,
  },
);

export const WsServerSetProviderDataSharingRpc = Rpc.make(WS_METHODS.serverSetProviderDataSharing, {
  payload: ServerProviderDataSharingSetInput,
  success: ServerProviderDataSharingSetResult,
  error: ServerProviderDataSharingError,
});

export const WsServerFleetUpdateRpc = Rpc.make(WS_METHODS.serverFleetUpdate, {
  payload: FleetUpdateRequest,
  success: Schema.NullOr(FleetUpdateStatus),
  error: FleetUpdateError,
});

export const WsServerUpdateProviderRpc = Rpc.make(WS_METHODS.serverUpdateProvider, {
  payload: ServerProviderUpdateInput,
  success: ServerProviderUpdatedPayload,
  error: ServerProviderUpdateError,
});

export const WsServerResolveProviderUpdateBlockersRpc = Rpc.make(
  WS_METHODS.serverResolveProviderUpdateBlockers,
  {
    payload: ServerProviderUpdateInput,
    success: ServerProviderUpdateBlockerResolutionResult,
    error: ServerProviderUpdateError,
  },
);

export const WsServerGetSettingsRpc = Rpc.make(WS_METHODS.serverGetSettings, {
  payload: Schema.Struct({}),
  success: ServerSettings,
  error: ServerSettingsError,
});

export const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({ patch: ServerSettingsPatch }),
  success: ServerSettings,
  error: ServerSettingsError,
});

export const WsServerAddProviderAccountRpc = Rpc.make(WS_METHODS.serverAddProviderAccount, {
  payload: ProviderAccountAddInput,
  success: ProviderAccountAddResult,
  error: ProviderAccountError,
});

export const WsServerRemoveProviderAccountRpc = Rpc.make(WS_METHODS.serverRemoveProviderAccount, {
  payload: ProviderAccountRemoveInput,
  success: Schema.Void,
  error: ProviderAccountError,
});

export const WsServerListAcpRegistryAgentsRpc = Rpc.make(WS_METHODS.serverListAcpRegistryAgents, {
  payload: AcpRegistryListInput,
  success: AcpRegistryCatalog,
  error: AcpRegistryError,
});

export const WsServerAddAcpRegistryAgentRpc = Rpc.make(WS_METHODS.serverAddAcpRegistryAgent, {
  payload: AcpRegistryAddInput,
  success: AcpRegistryAddResult,
  error: AcpRegistryError,
});

export const WsServerRemoveAcpRegistryAgentRpc = Rpc.make(WS_METHODS.serverRemoveAcpRegistryAgent, {
  payload: AcpRegistryRemoveInput,
  success: Schema.Void,
  error: AcpRegistryError,
});

export const WsServerDiscoverSourceControlRpc = Rpc.make(WS_METHODS.serverDiscoverSourceControl, {
  payload: Schema.Struct({}),
  success: SourceControlDiscoveryResult,
});

export const WsServerUpdateSourceControlToolRpc = Rpc.make(
  WS_METHODS.serverUpdateSourceControlTool,
  {
    payload: SourceControlToolUpdateInput,
    success: SourceControlToolUpdateResult,
    error: SourceControlToolUpdateError,
  },
);

export const WsServerGetTraceDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerTraceDiagnosticsResult,
});

export const WsServerGetSourceControlSetupRpc = Rpc.make(WS_METHODS.serverGetSourceControlSetup, {
  payload: Schema.Struct({}),
  success: SourceControlSetupState,
});
export const WsServerStartGitHubAuthRpc = Rpc.make(WS_METHODS.serverStartGitHubAuth, {
  payload: StartGitHubAuthInput,
  success: GitHubAuthState,
  error: SourceControlProviderError,
});
export const WsServerCancelGitHubAuthRpc = Rpc.make(WS_METHODS.serverCancelGitHubAuth, {
  payload: CancelGitHubAuthInput,
  success: Schema.Void,
});
export const WsServerSwitchGitHubAccountRpc = Rpc.make(WS_METHODS.serverSwitchGitHubAccount, {
  payload: GitHubAccountSwitchInput,
  success: SourceControlHostAuthResult,
  error: SourceControlProviderError,
});
export const WsServerStartAzureDevOpsAuthRpc = Rpc.make(WS_METHODS.serverStartAzureDevOpsAuth, {
  payload: Schema.Struct({}),
  success: AzureDevOpsAuthState,
  error: SourceControlProviderError,
});
export const WsServerCancelAzureDevOpsAuthRpc = Rpc.make(WS_METHODS.serverCancelAzureDevOpsAuth, {
  payload: Schema.Struct({}),
  success: Schema.Void,
});
export const WsServerSignInAzureDevOpsPatRpc = Rpc.make(WS_METHODS.serverSignInAzureDevOpsPat, {
  payload: AzureDevOpsPatSignInInput,
  success: SourceControlHostAuthResult,
  error: SourceControlProviderError,
});
export const WsServerSignOutAzureDevOpsRpc = Rpc.make(WS_METHODS.serverSignOutAzureDevOps, {
  payload: AzureDevOpsSignOutInput,
  success: SourceControlHostAuthResult,
  error: SourceControlProviderError,
});
export const WsServerSignInSourceControlTokenRpc = Rpc.make(
  WS_METHODS.serverSignInSourceControlToken,
  {
    payload: SourceControlTokenSignInInput,
    success: SourceControlHostAuthResult,
    error: SourceControlProviderError,
  },
);
export const WsServerSignOutSourceControlHostRpc = Rpc.make(
  WS_METHODS.serverSignOutSourceControlHost,
  {
    payload: SourceControlHostSignOutInput,
    success: SourceControlHostAuthResult,
    error: SourceControlProviderError,
  },
);
export const WsServerSaveBitbucketCredentialsRpc = Rpc.make(
  WS_METHODS.serverSaveBitbucketCredentials,
  {
    payload: BitbucketCredentialsSaveInput,
    success: SourceControlProviderAuth,
    error: SourceControlProviderError,
  },
);
export const WsServerClearBitbucketCredentialsRpc = Rpc.make(
  WS_METHODS.serverClearBitbucketCredentials,
  {
    payload: Schema.Struct({}),
    success: SourceControlProviderAuth,
    error: SourceControlProviderError,
  },
);

/** Who "Report a problem" would post as on this computer. */
export const WsServerGetReportProblemAccountRpc = Rpc.make(
  WS_METHODS.serverGetReportProblemAccount,
  {
    payload: Schema.Struct({}),
    success: ReportProblemAccount,
  },
);
/** Posts a bug report to GitHub from this computer's GitHub account. */
export const WsServerReportProblemRpc = Rpc.make(WS_METHODS.serverReportProblem, {
  payload: ReportProblemInput,
  success: ReportProblemResult,
  error: ReportProblemError,
});
/** Whether the owner's GitHub account on this computer has starred Threadlines. */
export const WsServerGetRepositoryStarStatusRpc = Rpc.make(
  WS_METHODS.serverGetRepositoryStarStatus,
  {
    payload: Schema.Struct({}),
    success: RepositoryStarStatus,
    error: WsOwnerRequiredError,
  },
);
/** Stars Threadlines on GitHub from the owner's verified GitHub account. */
export const WsServerStarRepositoryRpc = Rpc.make(WS_METHODS.serverStarRepository, {
  payload: StarRepositoryInput,
  success: StarRepositoryResult,
  error: WsOwnerRequiredError,
});
export const WsServerRecordSetupEventRpc = Rpc.make(WS_METHODS.serverRecordSetupEvent, {
  payload: SetupTelemetryEvent,
});
export const WsServerRecordWhatsNewEventRpc = Rpc.make(WS_METHODS.serverRecordWhatsNewEvent, {
  payload: WhatsNewTelemetryEvent,
});
/** Folders the owner has worked in with Claude and Codex on this computer. */
export const WsServerListRecentAgentFoldersRpc = Rpc.make(WS_METHODS.serverListRecentAgentFolders, {
  payload: Schema.Struct({}),
  success: RecentAgentFoldersResult,
  error: WsOwnerRequiredError,
});
/** Records an anonymous GitHub star prompt or external support link click. */
export const WsServerRecordGitHubStarEventRpc = Rpc.make(WS_METHODS.serverRecordGitHubStarEvent, {
  payload: GitHubStarTelemetryEvent,
});

export const WsServerGetProcessDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerProcessDiagnosticsResult,
});

export const WsServerGetProcessResourceHistoryRpc = Rpc.make(
  WS_METHODS.serverGetProcessResourceHistory,
  {
    payload: ServerProcessResourceHistoryInput,
    success: ServerProcessResourceHistoryResult,
  },
);

export const WsServerGetThreadCpuUsageRpc = Rpc.make(WS_METHODS.serverGetThreadCpuUsage, {
  payload: Schema.Struct({}),
  success: ServerThreadCpuUsageResult,
});

export const WsServerSignalProcessRpc = Rpc.make(WS_METHODS.serverSignalProcess, {
  payload: ServerSignalProcessInput,
  success: ServerSignalProcessResult,
});

export const WsServerResolveBackgroundRunsRpc = Rpc.make(WS_METHODS.serverResolveBackgroundRuns, {
  payload: ServerResolveBackgroundRunsInput,
  success: ServerResolveBackgroundRunsResult,
});

export const WsServerStopBackgroundRunRpc = Rpc.make(WS_METHODS.serverStopBackgroundRun, {
  payload: ServerStopBackgroundRunInput,
  success: ServerSignalProcessResult,
});

export const WsServerReadBackgroundRunOutputRpc = Rpc.make(
  WS_METHODS.serverReadBackgroundRunOutput,
  {
    payload: ServerReadBackgroundRunOutputInput,
    success: ServerReadBackgroundRunOutputResult,
  },
);

export const WsServerReadCommandOutputRpc = Rpc.make(WS_METHODS.serverReadCommandOutput, {
  payload: ProviderCommandOutputInput,
  success: ProviderCommandOutputResult,
});

/** Open an MCP app card. */
export const WsServerLoadMcpAppRpc = Rpc.make(WS_METHODS.serverLoadMcpApp, {
  payload: McpAppLoadInput,
  success: McpAppLoadResult,
  error: McpAppError,
});

/** A tool an MCP app card's view calls on its own server. */
export const WsServerCallMcpAppToolRpc = Rpc.make(WS_METHODS.serverCallMcpAppTool, {
  payload: McpAppCallToolInput,
  success: McpAppToolResult,
  error: McpAppError,
});

export const WsServerReadWorkflowRunFileRpc = Rpc.make(WS_METHODS.serverReadWorkflowRunFile, {
  payload: WorkflowReadRunFileInput,
  success: WorkflowReadRunFileResult,
  error: WorkflowRequestError,
});

export const WsServerReadWorkflowAgentTranscriptRpc = Rpc.make(
  WS_METHODS.serverReadWorkflowAgentTranscript,
  {
    payload: WorkflowReadAgentTranscriptInput,
    success: ProviderSubagentTranscriptResult,
    error: ProviderSubagentTranscriptError,
  },
);

export const WsServerSaveWorkflowCommandRpc = Rpc.make(WS_METHODS.serverSaveWorkflowCommand, {
  payload: WorkflowSaveCommandInput,
  success: WorkflowSaveCommandResult,
  error: WorkflowRequestError,
});

export const WsServerGetProviderExtensionsRpc = Rpc.make(WS_METHODS.serverGetProviderExtensions, {
  payload: ProviderExtensionsInventoryInput,
  success: ProviderExtensionsInventoryResult,
  error: ProviderExtensionsError,
});

export const WsServerStartProviderExtensionMcpOAuthRpc = Rpc.make(
  WS_METHODS.serverStartProviderExtensionMcpOAuth,
  {
    payload: ProviderExtensionMcpOAuthStartInput,
    success: ProviderExtensionMcpOAuthStartResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerGetProviderExtensionOperationStatusRpc = Rpc.make(
  WS_METHODS.serverGetProviderExtensionOperationStatus,
  {
    payload: ProviderExtensionOperationStatusInput,
    success: ProviderExtensionOperationStatusResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerReloadProviderExtensionMcpServersRpc = Rpc.make(
  WS_METHODS.serverReloadProviderExtensionMcpServers,
  {
    payload: ProviderExtensionMcpReloadInput,
    success: ProviderExtensionMcpReloadResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerSaveProviderExtensionMcpServerRpc = Rpc.make(
  WS_METHODS.serverSaveProviderExtensionMcpServer,
  {
    payload: ProviderExtensionMcpServerSaveInput,
    success: ProviderExtensionMcpServerSaveResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerRemoveProviderExtensionMcpServerRpc = Rpc.make(
  WS_METHODS.serverRemoveProviderExtensionMcpServer,
  {
    payload: ProviderExtensionMcpServerRemoveInput,
    success: ProviderExtensionMcpServerRemoveResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerSetProviderExtensionMcpServerEnabledRpc = Rpc.make(
  WS_METHODS.serverSetProviderExtensionMcpServerEnabled,
  {
    payload: ProviderExtensionMcpServerToggleInput,
    success: ProviderExtensionMcpServerToggleResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerSetProviderExtensionMcpToolPolicyRpc = Rpc.make(
  WS_METHODS.serverSetProviderExtensionMcpToolPolicy,
  {
    payload: ProviderExtensionMcpToolPolicyInput,
    success: ProviderExtensionMcpToolPolicyResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerSetProviderExtensionMcpServerPreloadRpc = Rpc.make(
  WS_METHODS.serverSetProviderExtensionMcpServerPreload,
  {
    payload: ProviderExtensionMcpServerPreloadInput,
    success: ProviderExtensionMcpServerPreloadResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerSetProviderExtensionSkillEnabledRpc = Rpc.make(
  WS_METHODS.serverSetProviderExtensionSkillEnabled,
  {
    payload: ProviderExtensionSkillToggleInput,
    success: ProviderExtensionSkillToggleResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerReadProviderExtensionSkillRpc = Rpc.make(
  WS_METHODS.serverReadProviderExtensionSkill,
  {
    payload: ProviderExtensionSkillReadInput,
    success: ProviderExtensionSkillReadResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerCreateProviderExtensionSkillRpc = Rpc.make(
  WS_METHODS.serverCreateProviderExtensionSkill,
  {
    payload: ProviderExtensionSkillCreateInput,
    success: ProviderExtensionSkillCreateResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerDeleteProviderExtensionSkillRpc = Rpc.make(
  WS_METHODS.serverDeleteProviderExtensionSkill,
  {
    payload: ProviderExtensionSkillDeleteInput,
    success: ProviderExtensionSkillDeleteResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerReadProviderExtensionPluginRpc = Rpc.make(
  WS_METHODS.serverReadProviderExtensionPlugin,
  {
    payload: ProviderExtensionPluginReadInput,
    success: ProviderExtensionPluginReadResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerInstallProviderExtensionPluginRpc = Rpc.make(
  WS_METHODS.serverInstallProviderExtensionPlugin,
  {
    payload: ProviderExtensionPluginInstallInput,
    success: ProviderExtensionPluginInstallResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerUninstallProviderExtensionPluginRpc = Rpc.make(
  WS_METHODS.serverUninstallProviderExtensionPlugin,
  {
    payload: ProviderExtensionPluginUninstallInput,
    success: ProviderExtensionPluginUninstallResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerSetProviderExtensionPluginEnabledRpc = Rpc.make(
  WS_METHODS.serverSetProviderExtensionPluginEnabled,
  {
    payload: ProviderExtensionPluginToggleInput,
    success: ProviderExtensionPluginToggleResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerUpdateProviderExtensionPluginRpc = Rpc.make(
  WS_METHODS.serverUpdateProviderExtensionPlugin,
  {
    payload: ProviderExtensionPluginUpdateInput,
    success: ProviderExtensionPluginUpdateResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerRefreshProviderExtensionPluginMarketplacesRpc = Rpc.make(
  WS_METHODS.serverRefreshProviderExtensionPluginMarketplaces,
  {
    payload: ProviderExtensionPluginMarketplaceRefreshInput,
    success: ProviderExtensionPluginMarketplaceRefreshResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerAddProviderExtensionMarketplaceRpc = Rpc.make(
  WS_METHODS.serverAddProviderExtensionMarketplace,
  {
    payload: ProviderExtensionMarketplaceAddInput,
    success: ProviderExtensionMarketplaceAddResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerRemoveProviderExtensionMarketplaceRpc = Rpc.make(
  WS_METHODS.serverRemoveProviderExtensionMarketplace,
  {
    payload: ProviderExtensionMarketplaceRemoveInput,
    success: ProviderExtensionMarketplaceRemoveResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerCallProviderExtensionMcpToolRpc = Rpc.make(
  WS_METHODS.serverCallProviderExtensionMcpTool,
  {
    payload: ProviderExtensionMcpToolCallInput,
    success: ProviderExtensionMcpToolCallResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerReadProviderExtensionMcpResourceRpc = Rpc.make(
  WS_METHODS.serverReadProviderExtensionMcpResource,
  {
    payload: ProviderExtensionMcpResourceReadInput,
    success: ProviderExtensionMcpResourceReadResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerGetProviderInstructionFilesRpc = Rpc.make(
  WS_METHODS.serverGetProviderInstructionFiles,
  {
    payload: ProviderInstructionFilesInput,
    success: ProviderInstructionFilesResult,
    error: ProviderExtensionsError,
  },
);

export const WsServerWriteProviderInstructionFileRpc = Rpc.make(
  WS_METHODS.serverWriteProviderInstructionFile,
  {
    payload: ProviderInstructionWriteInput,
    success: ProviderInstructionWriteResult,
    error: ProviderExtensionsError,
  },
);

export const WsSourceControlLookupRepositoryRpc = Rpc.make(
  WS_METHODS.sourceControlLookupRepository,
  {
    payload: SourceControlRepositoryLookupInput,
    success: SourceControlRepositoryInfo,
    error: SourceControlRepositoryError,
  },
);

export const WsSourceControlListRepositoriesRpc = Rpc.make(
  WS_METHODS.sourceControlListRepositories,
  {
    payload: SourceControlListRepositoriesInput,
    success: SourceControlListRepositoriesResult,
    error: SourceControlRepositoryError,
  },
);

export const WsSourceControlCloneRepositoryRpc = Rpc.make(WS_METHODS.sourceControlCloneRepository, {
  payload: SourceControlCloneRepositoryInput,
  success: SourceControlCloneRepositoryResult,
  error: SourceControlRepositoryError,
});

export const WsSourceControlPublishRepositoryRpc = Rpc.make(
  WS_METHODS.sourceControlPublishRepository,
  {
    payload: SourceControlPublishRepositoryInput,
    success: SourceControlPublishRepositoryResult,
    error: SourceControlRepositoryError,
  },
);

export const WsUsageSummaryRpc = Rpc.make(WS_METHODS.usageSummary, {
  payload: UsageSummaryInput,
  success: UsageSummary,
  error: UsageReadError,
});

export const WsProjectsSearchEntriesRpc = Rpc.make(WS_METHODS.projectsSearchEntries, {
  payload: ProjectSearchEntriesInput,
  success: ProjectSearchEntriesResult,
  error: ProjectSearchEntriesError,
});

export const WsProjectsWriteFileRpc = Rpc.make(WS_METHODS.projectsWriteFile, {
  payload: ProjectWriteFileInput,
  success: ProjectWriteFileResult,
  error: ProjectWriteFileError,
});

export const WsProjectsRestoreOriginalRpc = Rpc.make(WS_METHODS.projectsRestoreOriginal, {
  payload: ProjectRestoreOriginalInput,
  success: ProjectRestoreOriginalResult,
  error: ProjectRestoreOriginalError,
});

export const WsProjectsListEntriesRpc = Rpc.make(WS_METHODS.projectsListEntries, {
  payload: ProjectListEntriesInput,
  success: ProjectListEntriesResult,
  error: ProjectListEntriesError,
});

export const WsProjectsReadFileRpc = Rpc.make(WS_METHODS.projectsReadFile, {
  payload: ProjectReadFileInput,
  success: ProjectReadFileResult,
  error: ProjectReadFileError,
});

export const WsProjectsReadMediaChunkRpc = Rpc.make(WS_METHODS.projectsReadMediaChunk, {
  payload: ProjectReadMediaChunkInput,
  success: ProjectReadMediaChunkResult,
  error: ProjectReadFileError,
});

export const WsProjectsFaviconRpc = Rpc.make(WS_METHODS.projectsFavicon, {
  payload: ProjectFaviconInput,
  success: ProjectFaviconResult,
  error: ProjectFaviconError,
});

export const WsAttachmentsReadRpc = Rpc.make(WS_METHODS.attachmentsRead, {
  payload: ChatAttachmentReadInput,
  success: ChatAttachmentReadResult,
  error: ChatAttachmentReadError,
});

export const WsVisualizationsReadRpc = Rpc.make(WS_METHODS.visualizationsRead, {
  payload: CodexInlineVisualizationReadInput,
  success: CodexInlineVisualizationReadResult,
  error: CodexInlineVisualizationReadError,
});

export const WsPagesReadRpc = Rpc.make(WS_METHODS.pagesRead, {
  payload: AgentPageReadInput,
  success: AgentPageReadResult,
  error: AgentPageReadError,
});

export const WsPagesReportViewerThemeRpc = Rpc.make(WS_METHODS.pagesReportViewerTheme, {
  payload: AgentPageViewerThemeInput,
  success: Schema.Void,
});

export const WsCommandRunsStartRpc = Rpc.make(WS_METHODS.commandRunsStart, {
  payload: CommandRunStartInput,
  // Undefined from servers that predate tab reuse, and for starts without it.
  success: Schema.UndefinedOr(CommandRunStartResult),
  error: CommandRunError,
});

export const WsCommandRunsSendOutputRpc = Rpc.make(WS_METHODS.commandRunsSendOutput, {
  payload: CommandRunSendOutputInput,
  success: CommandRunSendOutputResult,
  error: CommandRunError,
});

export const WsShellOpenInEditorRpc = Rpc.make(WS_METHODS.shellOpenInEditor, {
  payload: LaunchEditorInput,
  error: ExternalLauncherError,
});

export const WsFilesystemBrowseRpc = Rpc.make(WS_METHODS.filesystemBrowse, {
  payload: FilesystemBrowseInput,
  success: FilesystemBrowseResult,
  error: FilesystemBrowseError,
});

/**
 * A client offering itself as the browser for one thread, and the requests it
 * is then sent.
 *
 * A subscription rather than polling because the server is the one with
 * something to say: a tool call arrives when the agent decides it does, and the
 * client cannot know to ask. Ending the subscription is how the browser panel
 * says it is gone -- closing it, navigating away, or the socket dropping all
 * arrive here as the same event, which is the point.
 */
export const WsPreviewAutomationConnectRpc = Rpc.make(WS_METHODS.previewAutomationConnect, {
  payload: PreviewAutomationHostSchema,
  success: PreviewAutomationHostMessageSchema,
  stream: true,
});

/** The answer to one of those requests. Fire and forget: the caller waiting on
 *  it is a provider turn on the other side of the broker, not this client. */
export const WsPreviewAutomationRespondRpc = Rpc.make(WS_METHODS.previewAutomationRespond, {
  payload: PreviewAutomationResponseSchema,
  success: Schema.Void,
});

/** One client offering to be the browser for every thread it is routed. */
export const WsPreviewAutomationConnectClientRpc = Rpc.make(
  WS_METHODS.previewAutomationConnectClient,
  {
    payload: PreviewAutomationClientHostSchema,
    success: PreviewAutomationHostMessageSchema,
    stream: true,
  },
);

/** The user opened a thread's browser on this client; its requests come here now. */
export const WsPreviewAutomationClaimRpc = Rpc.make(WS_METHODS.previewAutomationClaim, {
  payload: PreviewAutomationClaimSchema,
  success: Schema.Void,
});

/** A request is waiting on the user rather than the page. Fire and forget. */
export const WsPreviewAutomationProgressRpc = Rpc.make(WS_METHODS.previewAutomationProgress, {
  payload: PreviewAutomationProgressSchema,
  success: Schema.Void,
});

/** How recently this client's computer was used. Fire and forget. */
export const WsPreviewAutomationActiveRpc = Rpc.make(WS_METHODS.previewAutomationActive, {
  payload: PreviewAutomationActivitySchema,
  success: Schema.Void,
});

/** Whether a desktop browser host is currently connected to serve a thread remotely. */
export const WsPreviewRemoteStatusRpc = Rpc.make(WS_METHODS.previewRemoteStatus, {
  payload: PreviewRemoteStatusInputSchema,
  success: PreviewRemoteStatusResultSchema,
});

/** Executes a closed-schema interactive browser command from a remote web/phone client. */
export const WsPreviewRemoteCommandRpc = Rpc.make(WS_METHODS.previewRemoteCommand, {
  payload: PreviewRemoteCommandInputSchema,
  success: Schema.Unknown,
  error: PreviewAutomationErrorSchema,
});

/**
 * One TCP connection to the server machine's loopback, for a browser page on
 * another computer. Open while subscribed: unsubscribing, or the socket
 * dropping, closes it. Never resubscribed: a byte stream cannot resume.
 */
export const WsPreviewTunnelOpenRpc = Rpc.make(WS_METHODS.previewTunnelOpen, {
  payload: PreviewTunnelOpenSchema,
  success: PreviewTunnelEventSchema,
  error: PreviewTunnelError,
  stream: true,
});

/** Bytes for an open tunnel, answered once written out. */
export const WsPreviewTunnelWriteRpc = Rpc.make(WS_METHODS.previewTunnelWrite, {
  payload: PreviewTunnelWriteSchema,
  success: Schema.Void,
  error: PreviewTunnelError,
});

/** The client delivered more of a tunnel's bytes. Fire and forget. */
export const WsPreviewTunnelCreditRpc = Rpc.make(WS_METHODS.previewTunnelCredit, {
  payload: PreviewTunnelCreditSchema,
  success: Schema.Void,
});

/** Web servers listening on the environment's machine, for the browser's blank tab. */
export const WsPreviewLocalServersRpc = Rpc.make(WS_METHODS.previewLocalServers, {
  payload: Schema.Struct({
    threadId: Schema.optionalKey(ThreadId),
  }),
  success: Schema.Array(PreviewLocalServerSchema),
});

export const WsSubscribeVcsStatusRpc = Rpc.make(WS_METHODS.subscribeVcsStatus, {
  payload: VcsStatusInput,
  success: VcsStatusStreamEvent,
  error: GitManagerServiceError,
  stream: true,
});

export const WsVcsPullRpc = Rpc.make(WS_METHODS.vcsPull, {
  payload: VcsPullInput,
  success: VcsPullResult,
  error: GitCommandError,
});

export const WsVcsListStashesRpc = Rpc.make(WS_METHODS.vcsListStashes, {
  payload: VcsListStashesInput,
  success: VcsListStashesResult,
  error: GitCommandError,
});

export const WsVcsCreateStashRpc = Rpc.make(WS_METHODS.vcsCreateStash, {
  payload: VcsCreateStashInput,
  success: VcsCreateStashResult,
  error: GitCommandError,
});

export const WsVcsApplyStashRpc = Rpc.make(WS_METHODS.vcsApplyStash, {
  payload: VcsApplyStashInput,
  success: VcsApplyStashResult,
  error: GitCommandError,
});

export const WsVcsDropStashRpc = Rpc.make(WS_METHODS.vcsDropStash, {
  payload: VcsDropStashInput,
  success: VcsDropStashResult,
  error: GitCommandError,
});

export const WsVcsRefreshStatusRpc = Rpc.make(WS_METHODS.vcsRefreshStatus, {
  payload: VcsStatusInput,
  success: VcsStatusResult,
  error: GitManagerServiceError,
});

/** Only on servers reporting the `remoteStatusRefresh` capability. */
export const WsVcsRefreshRemoteStatusRpc = Rpc.make(WS_METHODS.vcsRefreshRemoteStatus, {
  payload: VcsRefreshRemoteStatusInput,
  error: GitManagerServiceError,
});

export const WsVcsRefreshLocalStatusRpc = Rpc.make(WS_METHODS.vcsRefreshLocalStatus, {
  payload: VcsStatusInput,
  success: VcsStatusLocalResult,
  error: GitManagerServiceError,
});

export const WsGitRunStackedActionRpc = Rpc.make(WS_METHODS.gitRunStackedAction, {
  payload: GitRunStackedActionInput,
  success: GitActionProgressEvent,
  error: GitManagerServiceError,
  stream: true,
});

/** Only on servers reporting the `gitPushForceWithLease` capability. */
export const WsGitInspectForcePushRpc = Rpc.make(WS_METHODS.gitInspectForcePush, {
  payload: GitInspectForcePushInput,
  success: GitInspectForcePushResult,
  error: GitManagerServiceError,
});

export const WsGitGenerateCommitMessageRpc = Rpc.make(WS_METHODS.gitGenerateCommitMessage, {
  payload: GitGenerateCommitMessageInput,
  success: GitGenerateCommitMessageResult,
  error: GitManagerServiceError,
});

export const WsGitPreparePullRequestDraftRpc = Rpc.make(WS_METHODS.gitPreparePullRequestDraft, {
  payload: GitPreparePullRequestDraftInput,
  success: GitPreparePullRequestDraftResult,
  error: GitManagerServiceError,
});

export const WsGitGeneratePullRequestDraftRpc = Rpc.make(WS_METHODS.gitGeneratePullRequestDraft, {
  payload: GitGeneratePullRequestDraftInput,
  success: GitGeneratePullRequestDraftResult,
  error: GitManagerServiceError,
});

export const WsGitResolvePullRequestRpc = Rpc.make(WS_METHODS.gitResolvePullRequest, {
  payload: GitPullRequestRefInput,
  success: GitResolvePullRequestResult,
  error: GitManagerServiceError,
});

export const WsGitPreparePullRequestThreadRpc = Rpc.make(WS_METHODS.gitPreparePullRequestThread, {
  payload: GitPreparePullRequestThreadInput,
  success: GitPreparePullRequestThreadResult,
  error: GitManagerServiceError,
});

export const WsGitAuthRemediationPlanRpc = Rpc.make(WS_METHODS.gitAuthRemediationPlan, {
  payload: GitAuthRemediationPlanInput,
  success: GitAuthRemediationPlan,
  error: GitManagerServiceError,
});

export const WsGitApplyAuthRemediationRpc = Rpc.make(WS_METHODS.gitApplyAuthRemediation, {
  payload: GitApplyAuthRemediationInput,
  success: GitApplyAuthRemediationResult,
  error: GitManagerServiceError,
});

export const WsPullRequestsListRpc = Rpc.make(WS_METHODS.pullRequestsList, {
  payload: PullRequestListInput,
  success: PullRequestListResult,
  error: PullRequestServiceError,
});

export const WsPullRequestsStreamListRpc = Rpc.make(WS_METHODS.pullRequestsStreamList, {
  payload: PullRequestListInput,
  success: PullRequestListProgress,
  stream: true,
  error: PullRequestServiceError,
});

export const WsPullRequestsLookupRpc = Rpc.make(WS_METHODS.pullRequestsLookup, {
  payload: PullRequestLookupInput,
  success: PullRequestLookupResult,
  error: PullRequestServiceError,
});

/**
 * The server's record of every pull request it has read recently, then each
 * change as a read lands. Only servers reporting the `pullRequestObservations`
 * capability answer it.
 */
export const WsPullRequestsSubscribeObservationsRpc = Rpc.make(
  WS_METHODS.pullRequestsSubscribeObservations,
  {
    payload: Schema.Struct({}),
    success: PullRequestObservation,
    stream: true,
  },
);

export const WsPullRequestsDetailRpc = Rpc.make(WS_METHODS.pullRequestsDetail, {
  payload: PullRequestDetailInput,
  success: PullRequestDetail,
  error: PullRequestServiceError,
});

export const WsPullRequestsActivityRpc = Rpc.make(WS_METHODS.pullRequestsActivity, {
  payload: PullRequestActivityInput,
  success: PullRequestActivity,
  error: PullRequestServiceError,
});

export const WsPullRequestsDiffRpc = Rpc.make(WS_METHODS.pullRequestsDiff, {
  payload: PullRequestDiffInput,
  success: PullRequestDiffResult,
  error: PullRequestServiceError,
});

export const WsPullRequestsSetFileViewedRpc = Rpc.make(WS_METHODS.pullRequestsSetFileViewed, {
  payload: PullRequestSetFileViewedInput,
  success: PullRequestSetFileViewedResult,
  error: PullRequestServiceError,
});

export const WsPullRequestsCommentRpc = Rpc.make(WS_METHODS.pullRequestsComment, {
  payload: PullRequestCommentInput,
  success: PullRequestCommentResult,
  error: PullRequestServiceError,
});

export const WsPullRequestsRunActionRpc = Rpc.make(WS_METHODS.pullRequestsRunAction, {
  payload: PullRequestActionInput,
  success: PullRequestActionResult,
  error: PullRequestServiceError,
});

export const WsPullRequestsSubmitReviewRpc = Rpc.make(WS_METHODS.pullRequestsSubmitReview, {
  payload: PullRequestReviewInput,
  success: PullRequestReviewResult,
  error: PullRequestServiceError,
});

export const WsPullRequestsReplyToThreadRpc = Rpc.make(WS_METHODS.pullRequestsReplyToThread, {
  payload: PullRequestThreadReplyInput,
  success: Schema.Void,
  error: PullRequestServiceError,
});

export const WsPullRequestsSetThreadResolutionRpc = Rpc.make(
  WS_METHODS.pullRequestsSetThreadResolution,
  {
    payload: PullRequestThreadResolutionInput,
    success: Schema.Void,
    error: PullRequestServiceError,
  },
);

export const WsPullRequestsSetReactionRpc = Rpc.make(WS_METHODS.pullRequestsSetReaction, {
  payload: PullRequestReactionInput,
  success: Schema.Void,
  error: PullRequestServiceError,
});

export const WsPullRequestsUpdateRpc = Rpc.make(WS_METHODS.pullRequestsUpdate, {
  payload: PullRequestUpdateInput,
  success: Schema.Void,
  error: PullRequestServiceError,
});

export const WsPullRequestsUpdateCommentRpc = Rpc.make(WS_METHODS.pullRequestsUpdateComment, {
  payload: PullRequestCommentUpdateInput,
  success: Schema.Void,
  error: PullRequestServiceError,
});

export const WsPullRequestsReviewerCandidatesRpc = Rpc.make(
  WS_METHODS.pullRequestsReviewerCandidates,
  {
    payload: PullRequestRef,
    success: PullRequestReviewerCandidateList,
    error: PullRequestServiceError,
  },
);

export const WsPullRequestsRequestReviewersRpc = Rpc.make(WS_METHODS.pullRequestsRequestReviewers, {
  payload: PullRequestReviewerRequestInput,
  success: Schema.Void,
  error: PullRequestServiceError,
});

export const WsIssuesListRpc = Rpc.make(WS_METHODS.issuesList, {
  payload: IssueListInput,
  success: IssueListResult,
  error: IssueServiceError,
});

export const WsIssuesDetailRpc = Rpc.make(WS_METHODS.issuesDetail, {
  payload: IssueDetailInput,
  success: IssueDetail,
  error: IssueServiceError,
});

export const WsIssuesCommentsRpc = Rpc.make(WS_METHODS.issuesComments, {
  payload: IssueCommentsInput,
  success: IssueCommentsPage,
  error: IssueServiceError,
});

export const WsIssuesCandidatesRpc = Rpc.make(WS_METHODS.issuesCandidates, {
  payload: IssueCandidatesInput,
  success: IssueCandidates,
  error: IssueServiceError,
});

export const WsIssuesCreateRpc = Rpc.make(WS_METHODS.issuesCreate, {
  payload: IssueCreateInput,
  success: IssueCreateResult,
  error: IssueServiceError,
});

export const WsIssuesCommentRpc = Rpc.make(WS_METHODS.issuesComment, {
  payload: IssueCommentInput,
  success: IssueCommentResult,
  error: IssueServiceError,
});

export const WsIssuesUpdateRpc = Rpc.make(WS_METHODS.issuesUpdate, {
  payload: IssueUpdateInput,
  success: Schema.Void,
  error: IssueServiceError,
});

export const WsIssuesUpdateCommentRpc = Rpc.make(WS_METHODS.issuesUpdateComment, {
  payload: IssueUpdateCommentInput,
  success: Schema.Void,
  error: IssueServiceError,
});

export const WsIssuesSetStateRpc = Rpc.make(WS_METHODS.issuesSetState, {
  payload: IssueSetStateInput,
  success: IssueSetStateResult,
  error: IssueServiceError,
});

export const WsIssuesSetReactionRpc = Rpc.make(WS_METHODS.issuesSetReaction, {
  payload: IssueReactionInput,
  success: Schema.Void,
  error: IssueServiceError,
});

export const WsIssuesSubscribeSeenRpc = Rpc.make(WS_METHODS.issuesSubscribeSeen, {
  payload: Schema.Struct({}),
  success: IssueSeenSnapshot,
  error: IssueServiceError,
  stream: true,
});

export const WsIssuesUpdateSeenRpc = Rpc.make(WS_METHODS.issuesUpdateSeen, {
  payload: IssueSeenUpdateInput,
  success: IssueSeenSnapshot,
  error: IssueServiceError,
});

export const WsIssuesJiraStatusRpc = Rpc.make(WS_METHODS.issuesJiraStatus, {
  payload: Schema.Struct({}),
  success: JiraAuthStatusResult,
  error: IssueServiceError,
});

export const WsIssuesJiraSaveCredentialsRpc = Rpc.make(WS_METHODS.issuesJiraSaveCredentials, {
  payload: JiraCredentialsSaveInput,
  success: JiraAuthStatusResult,
  error: IssueServiceError,
});

export const WsIssuesJiraClearCredentialsRpc = Rpc.make(WS_METHODS.issuesJiraClearCredentials, {
  payload: JiraCredentialsClearInput,
  success: JiraAuthStatusResult,
  error: IssueServiceError,
});

export const WsCiRepositoriesRpc = Rpc.make(WS_METHODS.ciRepositories, {
  payload: CiClientInput,
  success: CiRepositoriesResult,
  error: CiServiceError,
});

export const WsCiRunsRpc = Rpc.make(WS_METHODS.ciRuns, {
  payload: CiRunsInput,
  success: CiRunsResult,
  error: CiServiceError,
});

export const WsCiRunRpc = Rpc.make(WS_METHODS.ciRun, {
  payload: CiRunInput,
  success: CiRunDetail,
  error: CiServiceError,
});

export const WsCiJobLogRpc = Rpc.make(WS_METHODS.ciJobLog, {
  payload: CiJobLogInput,
  success: CiJobLog,
  error: CiServiceError,
});

export const WsCiWorkflowsRpc = Rpc.make(WS_METHODS.ciWorkflows, {
  payload: CiWorkflowsInput,
  success: CiWorkflowsResult,
  error: CiServiceError,
});

export const WsCiRefsRpc = Rpc.make(WS_METHODS.ciRefs, {
  payload: CiRefsInput,
  success: CiRefsResult,
  error: CiServiceError,
});

export const WsCiDispatchRpc = Rpc.make(WS_METHODS.ciDispatch, {
  payload: CiDispatchInput,
  success: CiDispatchResult,
  error: CiServiceError,
});

export const WsCiRunActionRpc = Rpc.make(WS_METHODS.ciRunAction, {
  payload: CiRunActionInput,
  success: Schema.Void,
  error: CiServiceError,
});

export const WsCiInsightsRpc = Rpc.make(WS_METHODS.ciInsights, {
  payload: CiInsightsInput,
  success: CiInsightsResult,
  error: CiServiceError,
});

export const WsCiInsightJobsRpc = Rpc.make(WS_METHODS.ciInsightJobs, {
  payload: CiInsightJobsInput,
  success: CiInsightJobsResult,
  error: CiServiceError,
});

export const WsCiSubscribeAlertsRpc = Rpc.make(WS_METHODS.ciSubscribeAlerts, {
  payload: CiClientInput,
  success: CiAlertsSnapshot,
  error: CiServiceError,
  stream: true,
});

export const WsCiUpdateAlertsRpc = Rpc.make(WS_METHODS.ciUpdateAlerts, {
  payload: CiAlertsUpdateInput,
  success: CiAlertsSnapshot,
  error: CiServiceError,
});

export const WsVcsListRefsRpc = Rpc.make(WS_METHODS.vcsListRefs, {
  payload: VcsListRefsInput,
  success: VcsListRefsResult,
  error: GitCommandError,
});

export const WsVcsCommitGraphRpc = Rpc.make(WS_METHODS.vcsCommitGraph, {
  payload: VcsCommitGraphInput,
  success: VcsCommitGraphResult,
  error: GitCommandError,
});

export const WsVcsCommitDetailsRpc = Rpc.make(WS_METHODS.vcsCommitDetails, {
  payload: VcsCommitDetailsInput,
  success: VcsCommitDetailsResult,
  error: GitCommandError,
});

export const WsVcsWorkingTreeDiffRpc = Rpc.make(WS_METHODS.vcsWorkingTreeDiff, {
  payload: VcsWorkingTreeDiffInput,
  success: VcsWorkingTreeDiffResult,
  error: GitCommandError,
});

export const WsVcsReadRepositoryFileRpc = Rpc.make(WS_METHODS.vcsReadRepositoryFile, {
  payload: VcsReadRepositoryFileInput,
  success: VcsReadRepositoryFileResult,
  error: GitCommandError,
});

export const WsVcsDiscardChangesRpc = Rpc.make(WS_METHODS.vcsDiscardChanges, {
  payload: VcsDiscardChangesInput,
  success: VcsDiscardChangesResult,
  error: GitCommandError,
});

export const WsVcsStageChangesRpc = Rpc.make(WS_METHODS.vcsStageChanges, {
  payload: VcsStageChangesInput,
  success: VcsStageChangesResult,
  error: GitCommandError,
});

export const WsVcsUnstageChangesRpc = Rpc.make(WS_METHODS.vcsUnstageChanges, {
  payload: VcsUnstageChangesInput,
  success: VcsUnstageChangesResult,
  error: GitCommandError,
});

export const WsVcsCreateWorktreeRpc = Rpc.make(WS_METHODS.vcsCreateWorktree, {
  payload: VcsCreateWorktreeInput,
  success: VcsCreateWorktreeResult,
  error: GitCommandError,
});

export const WsVcsListWorktreesRpc = Rpc.make(WS_METHODS.vcsListWorktrees, {
  payload: VcsListWorktreesInput,
  success: VcsListWorktreesResult,
  error: GitCommandError,
});

export const WsVcsRemoveWorktreeRpc = Rpc.make(WS_METHODS.vcsRemoveWorktree, {
  payload: VcsRemoveWorktreeInput,
  // Removal is refused outright while a thread still works in the folder, so
  // callers get a distinct error naming them rather than a git failure.
  error: Schema.Union([GitCommandError, VcsWorktreeInUseError]),
});

export const WsVcsPreviewWorktreeCleanupRpc = Rpc.make(WS_METHODS.vcsPreviewWorktreeCleanup, {
  payload: VcsPreviewWorktreeCleanupInput,
  success: VcsPreviewWorktreeCleanupResult,
  error: GitCommandError,
});

export const WsVcsRunWorktreeCleanupRpc = Rpc.make(WS_METHODS.vcsRunWorktreeCleanup, {
  payload: VcsRunWorktreeCleanupInput,
  success: VcsRunWorktreeCleanupResult,
  error: GitCommandError,
});

export const WsVcsListWorktreeSnapshotsRpc = Rpc.make(WS_METHODS.vcsListWorktreeSnapshots, {
  payload: VcsListWorktreeSnapshotsInput,
  success: VcsListWorktreeSnapshotsResult,
  error: GitCommandError,
});

export const WsVcsRestoreWorktreeSnapshotRpc = Rpc.make(WS_METHODS.vcsRestoreWorktreeSnapshot, {
  payload: VcsRestoreWorktreeSnapshotInput,
  success: VcsRestoreWorktreeSnapshotResult,
  error: GitCommandError,
});

export const WsVcsDeleteWorktreeSnapshotRpc = Rpc.make(WS_METHODS.vcsDeleteWorktreeSnapshot, {
  payload: VcsDeleteWorktreeSnapshotInput,
  error: GitCommandError,
});

export const WsVcsHandoffCheckoutRpc = Rpc.make(WS_METHODS.vcsHandoffCheckout, {
  payload: VcsHandoffCheckoutInput,
  success: VcsHandoffCheckoutResult,
  error: Schema.Union([GitCommandError, VcsWorktreeInUseError]),
});

export const WsVcsCreateRefRpc = Rpc.make(WS_METHODS.vcsCreateRef, {
  payload: VcsCreateRefInput,
  success: VcsCreateRefResult,
  error: GitCommandError,
});

export const WsVcsCreateTagRpc = Rpc.make(WS_METHODS.vcsCreateTag, {
  payload: VcsCreateTagInput,
  success: VcsCreateTagResult,
  error: GitCommandError,
});

export const WsVcsDeleteBranchRpc = Rpc.make(WS_METHODS.vcsDeleteBranch, {
  payload: VcsDeleteBranchInput,
  success: VcsDeleteBranchResult,
  error: GitCommandError,
});

export const WsVcsSwitchRefRpc = Rpc.make(WS_METHODS.vcsSwitchRef, {
  payload: VcsSwitchRefInput,
  success: VcsSwitchRefResult,
  error: GitCommandError,
});

export const WsVcsMergeRefRpc = Rpc.make(WS_METHODS.vcsMergeRef, {
  payload: VcsMergeRefInput,
  success: VcsMergeRefResult,
  error: GitCommandError,
});

export const WsVcsInitRpc = Rpc.make(WS_METHODS.vcsInit, {
  payload: VcsInitInput,
  error: VcsError,
});

export const WsTerminalOpenRpc = Rpc.make(WS_METHODS.terminalOpen, {
  payload: TerminalOpenInput,
  success: TerminalSessionSnapshot,
  error: TerminalError,
});

export const WsTerminalWriteRpc = Rpc.make(WS_METHODS.terminalWrite, {
  payload: TerminalWriteInput,
  error: TerminalError,
});

export const WsTerminalResizeRpc = Rpc.make(WS_METHODS.terminalResize, {
  payload: TerminalResizeInput,
  error: TerminalError,
});

export const WsTerminalClearRpc = Rpc.make(WS_METHODS.terminalClear, {
  payload: TerminalClearInput,
  error: TerminalError,
});

export const WsTerminalRestartRpc = Rpc.make(WS_METHODS.terminalRestart, {
  payload: TerminalRestartInput,
  success: TerminalSessionSnapshot,
  error: TerminalError,
});

export const WsTerminalCloseRpc = Rpc.make(WS_METHODS.terminalClose, {
  payload: TerminalCloseInput,
  error: TerminalError,
});

export const WsTerminalResolveInterruptedRpc = Rpc.make(WS_METHODS.terminalResolveInterrupted, {
  payload: TerminalResolveInterruptedInput,
  error: TerminalError,
});

export const WsTerminalResolvePortInUseRpc = Rpc.make(WS_METHODS.terminalResolvePortInUse, {
  payload: TerminalResolvePortInUseInput,
  error: TerminalError,
});

export const WsOrchestrationDispatchCommandRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.dispatchCommand,
  {
    payload: ClientOrchestrationCommand,
    success: OrchestrationRpcSchemas.dispatchCommand.output,
    error: OrchestrationDispatchCommandError,
  },
);

export const WsSubscribeChoiceDraftRpc = Rpc.make(ORCHESTRATION_WS_METHODS.subscribeChoiceDraft, {
  payload: ChoiceDraftKey,
  success: ChoiceDraftSnapshot,
  stream: true,
});

export const WsSetChoiceDraftRpc = Rpc.make(ORCHESTRATION_WS_METHODS.setChoiceDraft, {
  payload: SetChoiceDraftInput,
  success: Schema.NullOr(Schema.Int),
});

export const WsOrchestrationWarmUpTurnRpc = Rpc.make(ORCHESTRATION_WS_METHODS.warmUpTurn, {
  payload: OrchestrationWarmUpTurnInput,
  success: Schema.Void,
});

export const WsOrchestrationWarmUpStandbyRpc = Rpc.make(ORCHESTRATION_WS_METHODS.warmUpStandby, {
  payload: OrchestrationWarmUpTurnInput,
  success: Schema.Void,
});

export const WsOrchestrationGetTurnDiffRpc = Rpc.make(ORCHESTRATION_WS_METHODS.getTurnDiff, {
  payload: OrchestrationGetTurnDiffInput,
  success: OrchestrationRpcSchemas.getTurnDiff.output,
  error: OrchestrationGetTurnDiffError,
});

export const WsOrchestrationGetFullThreadDiffRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getFullThreadDiff,
  {
    payload: OrchestrationGetFullThreadDiffInput,
    success: OrchestrationRpcSchemas.getFullThreadDiff.output,
    error: OrchestrationGetFullThreadDiffError,
  },
);

export const WsOrchestrationGetTurnFileRpc = Rpc.make(ORCHESTRATION_WS_METHODS.getTurnFile, {
  payload: OrchestrationGetTurnFileInput,
  success: OrchestrationRpcSchemas.getTurnFile.output,
  error: OrchestrationGetTurnFileError,
});

export const WsOrchestrationListProjectMediaRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.listProjectMedia,
  {
    payload: OrchestrationListProjectMediaInput,
    success: OrchestrationRpcSchemas.listProjectMedia.output,
    error: OrchestrationListProjectMediaError,
  },
);

export const WsOrchestrationReadChatMediaRpc = Rpc.make(ORCHESTRATION_WS_METHODS.readChatMedia, {
  payload: OrchestrationReadChatMediaInput,
  success: OrchestrationRpcSchemas.readChatMedia.output,
  error: OrchestrationListProjectMediaError,
});

export const WsOrchestrationGetRevertPlanRpc = Rpc.make(ORCHESTRATION_WS_METHODS.getRevertPlan, {
  payload: OrchestrationGetRevertPlanInput,
  success: OrchestrationRpcSchemas.getRevertPlan.output,
  error: OrchestrationGetRevertPlanError,
});

export const WsOrchestrationReadArchivedThreadRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.readArchivedThread,
  {
    payload: OrchestrationRpcSchemas.readArchivedThread.input,
    success: OrchestrationRpcSchemas.readArchivedThread.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationSearchThreadsRpc = Rpc.make(ORCHESTRATION_WS_METHODS.searchThreads, {
  payload: OrchestrationThreadSearchInput,
  success: OrchestrationRpcSchemas.searchThreads.output,
  error: OrchestrationThreadSearchError,
});

export const WsOrchestrationGetTurnActivitiesRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getTurnActivities,
  {
    payload: OrchestrationGetTurnActivitiesInput,
    success: OrchestrationRpcSchemas.getTurnActivities.output,
    error: OrchestrationGetTurnActivitiesError,
  },
);

export const WsOrchestrationReplayEventsRpc = Rpc.make(ORCHESTRATION_WS_METHODS.replayEvents, {
  payload: OrchestrationReplayEventsInput,
  success: OrchestrationRpcSchemas.replayEvents.output,
  error: OrchestrationReplayEventsError,
});

export const WsOrchestrationGetArchivedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
  {
    payload: OrchestrationRpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationRpcSchemas.getArchivedShellSnapshot.output,
    error: OrchestrationGetSnapshotError,
  },
);

export const WsOrchestrationEstimateThreadStorageRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.estimateThreadStorage,
  {
    payload: OrchestrationEstimateThreadStorageInput,
    success: OrchestrationRpcSchemas.estimateThreadStorage.output,
    error: OrchestrationEstimateThreadStorageError,
  },
);

export const WsOrchestrationMeasureDeletedThreadRecoveryRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.measureDeletedThreadRecovery,
  {
    payload: OrchestrationMeasureDeletedThreadRecoveryInput,
    success: OrchestrationRpcSchemas.measureDeletedThreadRecovery.output,
    error: OrchestrationEstimateThreadStorageError,
  },
);

export const WsOrchestrationSubscribeShellRpc = Rpc.make(ORCHESTRATION_WS_METHODS.subscribeShell, {
  payload: OrchestrationRpcSchemas.subscribeShell.input,
  success: OrchestrationRpcSchemas.subscribeShell.output,
  error: OrchestrationGetSnapshotError,
  stream: true,
});

export const WsOrchestrationSubscribeThreadRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.subscribeThread,
  {
    payload: OrchestrationRpcSchemas.subscribeThread.input,
    success: OrchestrationRpcSchemas.subscribeThread.output,
    error: OrchestrationGetSnapshotError,
    stream: true,
  },
);

export const WsSubscribeTerminalEventsRpc = Rpc.make(WS_METHODS.subscribeTerminalEvents, {
  // Old servers take `{}` and ignore the mode: they send every event.
  payload: TerminalSubscribeInput,
  success: TerminalStreamEvent,
  stream: true,
});

export const WsProviderAuthStartRpc = Rpc.make(WS_METHODS.providerAuthStart, {
  payload: ProviderAuthStartInput,
  success: Schema.Void,
  error: ProviderAuthError,
});

export const WsProviderAuthWriteRpc = Rpc.make(WS_METHODS.providerAuthWrite, {
  payload: ProviderAuthWriteInput,
  success: Schema.Void,
  error: ProviderAuthError,
});

export const WsProviderAuthResizeRpc = Rpc.make(WS_METHODS.providerAuthResize, {
  payload: ProviderAuthResizeInput,
  success: Schema.Void,
  error: ProviderAuthError,
});

export const WsProviderAuthStopRpc = Rpc.make(WS_METHODS.providerAuthStop, {
  payload: ProviderAuthStopInput,
  success: Schema.Void,
  error: ProviderAuthError,
});

export const WsProviderAuthRespondRpc = Rpc.make(WS_METHODS.providerAuthRespond, {
  payload: ProviderAuthRespondInput,
  success: Schema.Void,
  error: ProviderAuthError,
});

export const WsProviderAuthSubscribeRpc = Rpc.make(WS_METHODS.providerAuthSubscribe, {
  payload: ProviderAuthSubscribeInput,
  success: ProviderAuthEvent,
  stream: true,
});

export const WsRealtimeAppendAudioRpc = Rpc.make(WS_METHODS.realtimeAppendAudio, {
  payload: ProviderRealtimeAppendAudioInput,
  success: Schema.Void,
  error: ProviderRealtimeError,
});

export const WsRealtimeSubscribeAudioRpc = Rpc.make(WS_METHODS.realtimeSubscribeAudio, {
  payload: ProviderRealtimeStartInput,
  success: ProviderRealtimeAudioChunk,
  stream: true,
});

export const WsDictationSubscribeStatusRpc = Rpc.make(WS_METHODS.dictationSubscribeStatus, {
  payload: Schema.Struct({}),
  success: DictationStatus,
  stream: true,
});

export const WsDictationDownloadModelRpc = Rpc.make(WS_METHODS.dictationDownloadModel, {
  payload: DictationModelRequest,
  success: Schema.Void,
  error: DictationError,
});

export const WsDictationCancelDownloadRpc = Rpc.make(WS_METHODS.dictationCancelDownload, {
  payload: DictationModelRequest,
  success: Schema.Void,
  error: DictationError,
});

export const WsDictationRemoveModelRpc = Rpc.make(WS_METHODS.dictationRemoveModel, {
  payload: DictationModelRequest,
  success: Schema.Void,
  error: DictationError,
});

export const WsDictationWarmUpRpc = Rpc.make(WS_METHODS.dictationWarmUp, {
  payload: Schema.Struct({}),
  success: Schema.Void,
  error: DictationError,
});

export const WsDictationTranscribeRpc = Rpc.make(WS_METHODS.dictationTranscribe, {
  payload: DictationTranscribeInput,
  success: DictationTranscribeResult,
  error: DictationError,
});

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  payload: Schema.Struct({}),
  success: ServerConfigStreamEvent,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError]),
  stream: true,
});

/**
 * The server's latest stall if it ended within ten minutes, then each new one.
 * Only servers reporting the `stallReports` capability answer it.
 */
export const WsSubscribeServerStallsRpc = Rpc.make(WS_METHODS.subscribeServerStalls, {
  payload: Schema.Struct({}),
  success: ServerStall,
  stream: true,
});

export const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  stream: true,
});

export const WsSubscribeAuthAccessRpc = Rpc.make(WS_METHODS.subscribeAuthAccess, {
  payload: Schema.Struct({}),
  success: AuthAccessStreamEvent,
  error: WsOwnerRequiredError,
  stream: true,
});

export const WsSubscribeRelayAccessRpc = Rpc.make(WS_METHODS.subscribeRelayAccess, {
  payload: Schema.Struct({}),
  success: RelayAccessSnapshot,
  error: WsOwnerRequiredError,
  stream: true,
});

export const WsRelayCreateInviteRpc = Rpc.make(WS_METHODS.relayCreateInvite, {
  payload: Schema.Struct({}),
  success: RelayOpenInvite,
  error: Schema.Union([WsOwnerRequiredError, RelayAccessError]),
});

export const WsRelayCancelInviteRpc = Rpc.make(WS_METHODS.relayCancelInvite, {
  payload: RelayCancelInviteInput,
  error: Schema.Union([WsOwnerRequiredError, RelayAccessError]),
});

export const WsRelayRespondToJoinRequestRpc = Rpc.make(WS_METHODS.relayRespondToJoinRequest, {
  payload: RelayRespondToJoinRequestInput,
  success: RelayRespondToJoinRequestResult,
  error: Schema.Union([WsOwnerRequiredError, RelayAccessError]),
});

export const WsRelaySubmitJoinRpc = Rpc.make(WS_METHODS.relaySubmitJoin, {
  payload: RelaySubmitJoinInput,
  success: RelaySubmitJoinResult,
  error: RelayAccessError,
});

export const WsPushRegisterRpc = Rpc.make(WS_METHODS.pushRegister, {
  payload: PushRegisterInput,
  error: PushAlertsError,
});

export const WsPushUnregisterRpc = Rpc.make(WS_METHODS.pushUnregister, {
  payload: Schema.Struct({}),
  error: PushAlertsError,
});

export const WsPushSendTestRpc = Rpc.make(WS_METHODS.pushSendTest, {
  payload: Schema.Struct({}),
  success: PushSendTestResult,
  error: PushAlertsError,
});

export const WsPresenceSetViewingRpc = Rpc.make(WS_METHODS.presenceSetViewing, {
  payload: PresenceSetViewingInput,
});

export const WsPresenceSuggestionRetryRpc = Rpc.make(WS_METHODS.presenceSuggestionRetry, {
  payload: Schema.Struct({ threadId: ThreadId, turnId: TurnId }),
  success: Schema.Void,
  stream: true,
});

export const WsPresenceNoteActiveRpc = Rpc.make(WS_METHODS.presenceNoteActive, {
  payload: PresenceNoteActiveInput,
});

export const WsLinksListRpc = Rpc.make(WS_METHODS.linksList, {
  payload: Schema.Struct({}),
  success: ComputerLinksSnapshot,
  error: ComputerLinkError,
});

export const WsLinksNoteFleetViewedRpc = Rpc.make(WS_METHODS.linksNoteFleetViewed, {
  payload: Schema.Struct({}),
});

/** Outbound links with their state, inbound links with access, and requests waiting here. */
export const WsLinksSubscribeRpc = Rpc.make(WS_METHODS.linksSubscribe, {
  payload: Schema.Struct({}),
  success: ComputerLinksSnapshot,
  error: ComputerLinkError,
  stream: true,
});

/** Owner or client: a remote client is how one click links two computers. */
export const WsLinksCreateInviteRpc = Rpc.make(WS_METHODS.linksCreateInvite, {
  payload: LinksCreateInviteInput,
  success: ComputerLinkInvite,
  error: ComputerLinkError,
});

export const WsLinksAcceptRpc = Rpc.make(WS_METHODS.linksAccept, {
  payload: LinksAcceptInput,
  success: OutboundComputerLink,
  error: ComputerLinkError,
});

export const WsLinksSetAccessRpc = Rpc.make(WS_METHODS.linksSetAccess, {
  payload: LinksSetAccessInput,
  success: InboundComputerLink,
  error: ComputerLinkError,
});

export const WsLinksRemoveRpc = Rpc.make(WS_METHODS.linksRemove, {
  payload: LinksRemoveInput,
  success: LinksRemoveResult,
  error: ComputerLinkError,
});

export const WsLinksRespondRequestRpc = Rpc.make(WS_METHODS.linksRespondRequest, {
  payload: LinksRespondRequestInput,
  error: ComputerLinkError,
});

/** Every project's brief on this computer, again whenever one changes. */
export const WsProjectContextSubscribeRpc = Rpc.make(WS_METHODS.projectContextSubscribe, {
  payload: ProjectContextSubscribeInput,
  success: ProjectContextSnapshot,
  error: ProjectContextError,
  stream: true,
});

/** Save a project's brief, refused as `stale` when another device saved since. */
export const WsProjectContextSetBriefRpc = Rpc.make(WS_METHODS.projectContextSetBrief, {
  payload: ProjectBriefSetInput,
  success: ProjectBriefSetResult,
  error: ProjectContextError,
});

/** A kept note with its text, for the page. */
export const WsProjectContextReadNoteRpc = Rpc.make(WS_METHODS.projectContextReadNote, {
  payload: ProjectNoteReadInput,
  success: ProjectNote,
  error: ProjectContextError,
});

/** The app's changes to notes and suggestions (ProjectNoteChange). */
export const WsProjectContextChangeNoteRpc = Rpc.make(WS_METHODS.projectContextChangeNote, {
  payload: ProjectNoteChange,
  success: ProjectNoteChangeResult,
  error: ProjectContextError,
});

/** This computer's scheduled tasks, each with its last run; again on every change. */
export const WsScheduledTasksSubscribeRpc = Rpc.make(WS_METHODS.scheduledTasksSubscribe, {
  payload: ScheduledTasksSubscribeInput,
  success: ScheduledTasksSnapshot,
  error: ScheduledTaskError,
  stream: true,
});

export const WsScheduledTasksListRunsRpc = Rpc.make(WS_METHODS.scheduledTasksListRuns, {
  payload: ScheduledTaskListRunsInput,
  success: ScheduledTaskListRunsResult,
  error: ScheduledTaskError,
});

export const WsScheduledTasksCreateRpc = Rpc.make(WS_METHODS.scheduledTasksCreate, {
  payload: ScheduledTaskCreateInput,
  success: ScheduledTask,
  error: ScheduledTaskError,
});

export const WsScheduledTasksUpdateRpc = Rpc.make(WS_METHODS.scheduledTasksUpdate, {
  payload: ScheduledTaskUpdateInput,
  success: ScheduledTask,
  error: ScheduledTaskError,
});

export const WsScheduledTasksDeleteRpc = Rpc.make(WS_METHODS.scheduledTasksDelete, {
  payload: ScheduledTaskDeleteInput,
  error: ScheduledTaskError,
});

/** Starts a run now, under the same rules as a scheduled one: it may come back skipped. */
export const WsScheduledTasksRunNowRpc = Rpc.make(WS_METHODS.scheduledTasksRunNow, {
  payload: ScheduledTaskRunNowInput,
  success: ScheduledRun,
  error: ScheduledTaskError,
});

/** Allows or denies an agent's change to the tasks (Agents can start threads: Ask first). */
export const WsScheduledTasksRespondRequestRpc = Rpc.make(WS_METHODS.scheduledTasksRespondRequest, {
  payload: ScheduledTaskRespondRequestInput,
  error: ScheduledTaskError,
});

/** Answers an agent's settings change on its card. */
export const WsSettingsChangeRespondRpc = Rpc.make(WS_METHODS.settingsChangeRespond, {
  payload: SettingsChangeRespondInput,
  success: SettingsChangeAnswer,
  error: SettingsChangeError,
});

/** The claiming app made its device changes: what each did, for the agent's note. */
export const WsSettingsChangeReportDeviceRpc = Rpc.make(WS_METHODS.settingsChangeReportDevice, {
  payload: SettingsChangeReportDeviceInput,
  error: SettingsChangeError,
});

/** Answers an agent's request for a key on its card. */
export const WsSecretRequestRespondRpc = Rpc.make(WS_METHODS.secretRequestRespond, {
  payload: SecretRequestRespondInput,
  success: SecretRequestAnswer,
  error: SecretRequestError,
});

/** Remove now: a saved `commands` key's file goes before its 24 hours are up. */
export const WsSecretRequestRemoveRpc = Rpc.make(WS_METHODS.secretRequestRemove, {
  payload: SecretRequestRemoveInput,
  error: SecretRequestError,
});

/** An event task's addresses. */
export const WsScheduledTasksWebhookAddressRpc = Rpc.make(WS_METHODS.scheduledTasksWebhookAddress, {
  payload: ScheduledTaskIdInput,
  success: ScheduledTaskWebhookAddress,
  error: ScheduledTaskError,
});

/** A new address for an event task; the old one stops taking events at once. */
export const WsScheduledTasksRotateWebhookAddressRpc = Rpc.make(
  WS_METHODS.scheduledTasksRotateWebhookAddress,
  {
    payload: ScheduledTaskIdInput,
    success: ScheduledTaskWebhookAddress,
    error: ScheduledTaskError,
  },
);

/** Sets an event task's signing secret; a generated one comes back once. */
export const WsScheduledTasksSetWebhookSigningSecretRpc = Rpc.make(
  WS_METHODS.scheduledTasksSetWebhookSigningSecret,
  {
    payload: ScheduledTaskSetSigningSecretInput,
    success: ScheduledTaskSigningSecret,
    error: ScheduledTaskError,
  },
);

/** Shows an event task's signing secret, when the user asks to see it. */
export const WsScheduledTasksRevealWebhookSigningSecretRpc = Rpc.make(
  WS_METHODS.scheduledTasksRevealWebhookSigningSecret,
  {
    payload: ScheduledTaskIdInput,
    success: ScheduledTaskSigningSecret,
    error: ScheduledTaskError,
  },
);

/** A project's GitHub repository and who `gh` is signed in as, for the form. */
export const WsScheduledTasksGitHubContextRpc = Rpc.make(WS_METHODS.scheduledTasksGitHubContext, {
  payload: ScheduledTaskGitHubContextInput,
  success: ScheduledTaskGitHubContext,
  error: ScheduledTaskError,
});

/** "Add to GitHub": sets the event task's webhook up on its repository. */
export const WsScheduledTasksConnectGitHubRpc = Rpc.make(WS_METHODS.scheduledTasksConnectGitHub, {
  payload: ScheduledTaskIdInput,
  success: ScheduledTask,
  error: ScheduledTaskError,
});

/** Removes the webhook Threadlines set up on GitHub; the task keeps its address. */
export const WsScheduledTasksDisconnectGitHubRpc = Rpc.make(
  WS_METHODS.scheduledTasksDisconnectGitHub,
  {
    payload: ScheduledTaskIdInput,
    success: ScheduledTask,
    error: ScheduledTaskError,
  },
);

/** An event task's events, newest first. */
export const WsScheduledTasksListWebhookEventsRpc = Rpc.make(
  WS_METHODS.scheduledTasksListWebhookEvents,
  {
    payload: ScheduledTaskListWebhookEventsInput,
    success: ScheduledTaskListWebhookEventsResult,
    error: ScheduledTaskError,
  },
);

/** One event opened up: its headers, body and the message it made. */
export const WsScheduledTasksWebhookEventRpc = Rpc.make(WS_METHODS.scheduledTasksWebhookEvent, {
  payload: ScheduledTaskWebhookEventInput,
  success: WebhookEventDetail,
  error: ScheduledTaskError,
});

/** "Send a test event": a sample event through every check; a dry run unless asked. */
export const WsScheduledTasksTestWebhookRpc = Rpc.make(WS_METHODS.scheduledTasksTestWebhook, {
  payload: ScheduledTaskTestWebhookInput,
  success: WebhookEventDetail,
  error: ScheduledTaskError,
});

/** "Got it" on "This task's address changed": the user has updated the sender. */
export const WsScheduledTasksDismissWebhookAddressChangeRpc = Rpc.make(
  WS_METHODS.scheduledTasksDismissWebhookAddressChange,
  {
    payload: ScheduledTaskIdInput,
    success: ScheduledTask,
    error: ScheduledTaskError,
  },
);

/** "Run with this event": the event again, as a new one past the duplicate check. */
export const WsScheduledTasksRunWithWebhookEventRpc = Rpc.make(
  WS_METHODS.scheduledTasksRunWithWebhookEvent,
  {
    payload: ScheduledTaskWebhookEventInput,
    success: WebhookEventRecord,
    error: ScheduledTaskError,
  },
);

/** Where this thread could move, and what would go with it. */
export const WsMovesPreviewRpc = Rpc.make(WS_METHODS.movesPreview, {
  payload: ThreadMovePreviewInput,
  success: ThreadMovePreview,
  error: ThreadMoveError,
});

/** Freeze the thread and move it; the move then runs on its own. */
export const WsMovesStartRpc = Rpc.make(WS_METHODS.movesStart, {
  payload: ThreadMoveStartInput,
  success: ThreadMoveStartResult,
  error: ThreadMoveError,
});

/** Ask to stop a move; the thread unfreezes once the other computer confirms. */
export const WsMovesCancelRpc = Rpc.make(WS_METHODS.movesCancel, {
  payload: ThreadMoveCancelInput,
  error: ThreadMoveError,
});

/** Queue a move that starts once the thread is free, or once its agent is stopped. */
export const WsMovesQueueRpc = Rpc.make(WS_METHODS.movesQueue, {
  payload: ThreadMoveQueueInput,
  success: ThreadMoveQueueResult,
  error: ThreadMoveError,
});

/** Cancel a queued move, or the transfer it already started. */
export const WsMovesUnqueueRpc = Rpc.make(WS_METHODS.movesUnqueue, {
  payload: ThreadMoveUnqueueInput,
  error: ThreadMoveError,
});

/** Try a held queued move again now. */
export const WsMovesRetryRpc = Rpc.make(WS_METHODS.movesRetry, {
  payload: ThreadMoveRetryInput,
  error: ThreadMoveError,
});

/** Where each of these threads could move, reading each linked computer once. */
export const WsMovesPreviewManyRpc = Rpc.make(WS_METHODS.movesPreviewMany, {
  payload: ThreadMovePreviewManyInput,
  success: ThreadMovePreviewMany,
  error: ThreadMoveError,
});

/** Queue a move for each thread to one computer, each decided on its own, as one batch. */
export const WsMovesQueueManyRpc = Rpc.make(WS_METHODS.movesQueueMany, {
  payload: ThreadMoveQueueManyInput,
  success: ThreadMoveQueueManyResult,
  error: ThreadMoveError,
});

/** Stop a waiting move's agent and move it now. */
export const WsMovesSetModeRpc = Rpc.make(WS_METHODS.movesSetMode, {
  payload: ThreadMoveSetModeInput,
  error: ThreadMoveError,
});

/** Where every thread of a batch stands, and whether each has its final answer. */
export const WsMovesBatchStatusRpc = Rpc.make(WS_METHODS.movesBatchStatus, {
  payload: ThreadMoveBatchStatusInput,
  success: ThreadMoveBatchStatus,
  error: ThreadMoveError,
});

/** On the computer moves arrive at: Allow all, or Don't allow, for one linked computer's moves. */
export const WsMovesRespondManyRpc = Rpc.make(WS_METHODS.movesRespondMany, {
  payload: ThreadMoveRespondManyInput,
  success: ThreadMoveRespondManyResult,
  error: ThreadMoveError,
});

/**
 * Moving threads to linked computers. A group of its own, merged into
 * WsRpcGroup, for the same reason as the outside agents' group: the main
 * group sits near TypeScript's cap on type work per statement.
 */
export const WsMovesRpcGroup = RpcGroup.make(
  WsMovesPreviewRpc,
  WsMovesStartRpc,
  WsMovesCancelRpc,
  WsMovesQueueRpc,
  WsMovesUnqueueRpc,
  WsMovesRetryRpc,
  WsMovesPreviewManyRpc,
  WsMovesQueueManyRpc,
  WsMovesSetModeRpc,
  WsMovesBatchStatusRpc,
  WsMovesRespondManyRpc,
);

/**
 * A page of a thread a parent here started on a linked computer, read through
 * the link for a client that can't see that computer (LinksReadThreadInput).
 * Fails with the reason when that computer can't be reached.
 */
export const WsLinksReadThreadRpc = Rpc.make(WS_METHODS.linksReadThread, {
  payload: LinksReadThreadInput,
  success: AgentThreadReadResult,
  error: ComputerLinkError,
});

/**
 * Reading threads on linked computers. A group of its own, merged into
 * WsRpcGroup, for the same reason as the outside agents' group: the main
 * group sits near TypeScript's cap on type work per statement.
 */
export const WsLinkedThreadsRpcGroup = RpcGroup.make(WsLinksReadThreadRpc);

/** On the source computer: what another computer needs to copy this project. */
export const WsProjectSetupsSourceRpc = Rpc.make(WS_METHODS.projectSetupsSource, {
  payload: ProjectSetupSourceInput,
  success: ProjectSetupSource,
  error: ProjectSetupError,
});

/** On the source computer: the ticked ignored files' bytes. */
export const WsProjectSetupsReadFilesRpc = Rpc.make(WS_METHODS.projectSetupsReadFiles, {
  payload: ProjectSetupReadFilesInput,
  success: ProjectSetupReadFilesResult,
  error: ProjectSetupError,
});

/** On the target computer: what a folder there would mean for the setup. */
export const WsProjectSetupsInspectDestinationRpc = Rpc.make(
  WS_METHODS.projectSetupsInspectDestination,
  {
    payload: ProjectSetupInspectDestinationInput,
    success: ProjectSetupDestination,
    error: ProjectSetupError,
  },
);

/** On the target computer: clone, copy the files and add the project; runs on its own. */
export const WsProjectSetupsStartRpc = Rpc.make(WS_METHODS.projectSetupsStart, {
  payload: ProjectSetupStartInput,
  success: ProjectSetupJob,
  error: ProjectSetupError,
});

export const WsProjectSetupsCancelRpc = Rpc.make(WS_METHODS.projectSetupsCancel, {
  payload: ProjectSetupJobInput,
  error: ProjectSetupError,
});

/** Forgets a finished job. */
export const WsProjectSetupsDismissRpc = Rpc.make(WS_METHODS.projectSetupsDismiss, {
  payload: ProjectSetupJobInput,
  error: ProjectSetupError,
});

/** This computer's setups, unfinished and recent; again on every change. */
export const WsProjectSetupsSubscribeRpc = Rpc.make(WS_METHODS.projectSetupsSubscribe, {
  payload: Schema.Struct({}),
  success: ProjectSetupsSnapshot,
  error: ProjectSetupError,
  stream: true,
});

/** Settings' Agents group: this computer's agent address, connections and waiting sign-ins. */
export const WsOutsideAgentsSubscribeRpc = Rpc.make(WS_METHODS.outsideAgentsSubscribe, {
  payload: Schema.Struct({}),
  success: OutsideAgentsSnapshot,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
  stream: true,
});

/** Allows a waiting sign-in with what the user picked; the agent's browser page then finishes it. */
export const WsOutsideAgentsApproveRpc = Rpc.make(WS_METHODS.outsideAgentsApprove, {
  payload: OutsideAgentApproveInput,
  success: OutsideAgentConnection,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

export const WsOutsideAgentsDenyRpc = Rpc.make(WS_METHODS.outsideAgentsDeny, {
  payload: OutsideAgentRequestInput,
  success: Schema.Void,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/** Denies every waiting sign-in and turns new ones away for a while (`quietUntil`). */
export const WsOutsideAgentsDenyAllRpc = Rpc.make(WS_METHODS.outsideAgentsDenyAll, {
  payload: Schema.Struct({}),
  success: Schema.Void,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/** Ends Deny all's quiet period early. */
export const WsOutsideAgentsResumeRequestsRpc = Rpc.make(WS_METHODS.outsideAgentsResumeRequests, {
  payload: Schema.Struct({}),
  success: Schema.Void,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/** Changes a connection's grant; its next call is checked against it. */
export const WsOutsideAgentsUpdateRpc = Rpc.make(WS_METHODS.outsideAgentsUpdate, {
  payload: OutsideAgentUpdateInput,
  success: OutsideAgentConnection,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/** Removes a connection: its next call is refused, and it has to sign in again. */
export const WsOutsideAgentsRemoveRpc = Rpc.make(WS_METHODS.outsideAgentsRemove, {
  payload: OutsideAgentConnectionInput,
  success: Schema.Void,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/**
 * The linked computers a connection here may use, or could be asked to
 * (docs/design/assistants.md, "Other computers"), each asked live.
 */
export const WsOutsideAgentsReachRpc = Rpc.make(WS_METHODS.outsideAgentsReach, {
  payload: OutsideAgentConnectionInput,
  success: OutsideAgentReachList,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/** Asks a linked computer's user to let a connection here use that computer too. */
export const WsOutsideAgentsReachAskRpc = Rpc.make(WS_METHODS.outsideAgentsReachAsk, {
  payload: OutsideAgentReachInput,
  success: OutsideAgentReach,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/** Takes a linked computer away from a connection here (and drops an ask still waiting there). */
export const WsOutsideAgentsReachRemoveRpc = Rpc.make(WS_METHODS.outsideAgentsReachRemove, {
  payload: OutsideAgentReachInput,
  success: OutsideAgentReach,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/**
 * Shows a sign-in code for an assistant (docs/design/assistants.md): the user
 * types it into the page the assistant opened. Replaces any code showing; the
 * snapshot's `assistants.code` carries it too.
 */
export const WsOutsideAgentsAssistantCodeRpc = Rpc.make(WS_METHODS.outsideAgentsAssistantCode, {
  payload: Schema.Struct({}),
  success: RelayAssistantCodeResult,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/** Forgets the code showing, if any. */
export const WsOutsideAgentsAssistantCodeCancelRpc = Rpc.make(
  WS_METHODS.outsideAgentsAssistantCodeCancel,
  {
    payload: Schema.Struct({}),
    success: Schema.Void,
    error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
  },
);

/** Makes a key-signed assistant connection. The key is shown once, from this result. */
export const WsOutsideAgentsCreateKeyRpc = Rpc.make(WS_METHODS.outsideAgentsCreateKey, {
  payload: OutsideAgentCreateKeyInput,
  success: OutsideAgentCreateKeyResult,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

/**
 * Web addresses assistants' alerts go to (docs/design/assistants.md, step 4).
 * Owner only. The targets themselves ride `outsideAgents.subscribe`, without
 * secrets; the signing secret comes only from `alertTargetSecret`.
 */
export const WsOutsideAgentsAlertTargetCreateRpc = Rpc.make(
  WS_METHODS.outsideAgentsAlertTargetCreate,
  {
    payload: AssistantAlertTargetCreateInput,
    success: AssistantAlertTargetInput,
    error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
  },
);

export const WsOutsideAgentsAlertTargetUpdateRpc = Rpc.make(
  WS_METHODS.outsideAgentsAlertTargetUpdate,
  {
    payload: AssistantAlertTargetUpdateInput,
    error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
  },
);

export const WsOutsideAgentsAlertTargetSetOnRpc = Rpc.make(
  WS_METHODS.outsideAgentsAlertTargetSetOn,
  {
    payload: AssistantAlertTargetSetOnInput,
    error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
  },
);

export const WsOutsideAgentsAlertTargetRemoveRpc = Rpc.make(
  WS_METHODS.outsideAgentsAlertTargetRemove,
  {
    payload: AssistantAlertTargetInput,
    error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
  },
);

/** Sends a `threadlines.test` alert now and says how it went. */
export const WsOutsideAgentsAlertTargetTestRpc = Rpc.make(WS_METHODS.outsideAgentsAlertTargetTest, {
  payload: AssistantAlertTargetInput,
  success: AssistantAlertTargetTestResult,
  error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
});

export const WsOutsideAgentsAlertTargetSecretRpc = Rpc.make(
  WS_METHODS.outsideAgentsAlertTargetSecret,
  {
    payload: AssistantAlertTargetInput,
    success: AssistantAlertTargetSecretResult,
    error: Schema.Union([WsOwnerRequiredError, OutsideAgentError]),
  },
);

/** Empty for anyone but a "Connect a device" device. */
export const WsRelayDirectRoutesRpc = Rpc.make(WS_METHODS.relayDirectRoutes, {
  payload: Schema.Struct({}),
  success: RelayDirectRoutesResult,
});

/**
 * Managing outside agents and assistants (owner only). A group of its own,
 * merged into WsRpcGroup below, so the server implements it apart: the
 * handler types of one group grow with the square of its size, and the main
 * group sits near TypeScript's cap on type work per statement.
 */
export const WsOutsideAgentsRpcGroup = RpcGroup.make(
  WsOutsideAgentsSubscribeRpc,
  WsOutsideAgentsApproveRpc,
  WsOutsideAgentsDenyRpc,
  WsOutsideAgentsDenyAllRpc,
  WsOutsideAgentsResumeRequestsRpc,
  WsOutsideAgentsUpdateRpc,
  WsOutsideAgentsRemoveRpc,
  WsOutsideAgentsReachRpc,
  WsOutsideAgentsReachAskRpc,
  WsOutsideAgentsReachRemoveRpc,
  WsOutsideAgentsAssistantCodeRpc,
  WsOutsideAgentsAssistantCodeCancelRpc,
  WsOutsideAgentsCreateKeyRpc,
  WsOutsideAgentsAlertTargetCreateRpc,
  WsOutsideAgentsAlertTargetUpdateRpc,
  WsOutsideAgentsAlertTargetSetOnRpc,
  WsOutsideAgentsAlertTargetRemoveRpc,
  WsOutsideAgentsAlertTargetTestRpc,
  WsOutsideAgentsAlertTargetSecretRpc,
);

/** This computer's theme library: snapshots of every entry, tombstones included. */
export const WsThemesSubscribeRpc = Rpc.make(WS_METHODS.themesSubscribe, {
  payload: ThemesSubscribeInput,
  success: ThemeLibrarySnapshot,
  error: ThemeError,
  stream: true,
});

/** One theme's content by hash, from any entry that holds it (tombstoned ones too). */
export const WsThemesReadRpc = Rpc.make(WS_METHODS.themesRead, {
  payload: ThemeReadInput,
  success: ThemeContent,
  error: ThemeError,
});

/** Saves a theme as a new entry: validated, fonts embedded, entry id minted by the server. */
export const WsThemesSaveRpc = Rpc.make(WS_METHODS.themesSave, {
  payload: ThemeSaveInput,
  success: ThemeEntrySummary,
  error: ThemeError,
});

export const WsThemesRenameRpc = Rpc.make(WS_METHODS.themesRename, {
  payload: ThemeRenameInput,
  success: ThemeEntrySummary,
  error: ThemeError,
});

/** A later version of the theme an entry holds: same entry, same name, new content. */
export const WsThemesReplaceRpc = Rpc.make(WS_METHODS.themesReplace, {
  payload: ThemeReplaceInput,
  success: ThemeEntrySummary,
  error: ThemeError,
});

/** Tombstones an entry; its content stays while any entry or device cache may need it. */
export const WsThemesDeleteRpc = Rpc.make(WS_METHODS.themesDelete, {
  payload: ThemeEntryIdInput,
  success: ThemeEntrySummary,
  error: ThemeError,
});

export const WsThemesRestoreRpc = Rpc.make(WS_METHODS.themesRestore, {
  payload: ThemeEntryIdInput,
  success: ThemeEntrySummary,
  error: ThemeError,
});

/** Reconciliation from another computer: keeps whichever copy wins the revision order. */
export const WsThemesMergeRpc = Rpc.make(WS_METHODS.themesMerge, {
  payload: ThemeMergeInput,
  success: ThemeEntrySummary,
  error: ThemeError,
});

/** Sets the theme every device with "Same theme on all my devices" on shows. */
export const WsThemesPickRpc = Rpc.make(WS_METHODS.themesPick, {
  payload: ThemePickInput,
  success: ThemePick,
  error: ThemeError,
});

/** The shared pick from another computer: keeps whichever wins the revision order. */
export const WsThemesMergePickRpc = Rpc.make(WS_METHODS.themesMergePick, {
  payload: ThemeMergePickInput,
  success: ThemePick,
  error: ThemeError,
});

/**
 * The theme library. A group of its own, merged into WsRpcGroup, for the same
 * reason as the outside agents' group: the main group sits near TypeScript's
 * cap on type work per statement.
 */
export const WsThemesRpcGroup = RpcGroup.make(
  WsThemesSubscribeRpc,
  WsThemesReadRpc,
  WsThemesSaveRpc,
  WsThemesRenameRpc,
  WsThemesReplaceRpc,
  WsThemesDeleteRpc,
  WsThemesRestoreRpc,
  WsThemesMergeRpc,
  WsThemesPickRpc,
  WsThemesMergePickRpc,
);

/** The Showcase's list, as fetched from the repository (or the last good copy). */
export const WsThemeShowcaseListRpc = Rpc.make(WS_METHODS.themeShowcaseList, {
  payload: ThemeShowcaseListInput,
  success: ThemeShowcaseListing,
  error: ThemeShowcaseError,
});

/** One listed theme's picture, checked against the list's digest. */
export const WsThemeShowcasePictureRpc = Rpc.make(WS_METHODS.themeShowcasePicture, {
  payload: ThemeShowcaseIdInput,
  success: ThemeShowcasePicture,
  error: ThemeShowcaseError,
});

/** One listed theme, checked and matched to its list entry, to try. */
export const WsThemeShowcaseReadRpc = Rpc.make(WS_METHODS.themeShowcaseRead, {
  payload: ThemeShowcaseIdInput,
  success: ThemeShowcaseTheme,
  error: ThemeShowcaseError,
});

/** What sharing a library theme would publish, and why it can't be shared yet, if it can't. */
export const WsThemeShowcasePrepareRpc = Rpc.make(WS_METHODS.themeShowcasePrepare, {
  payload: ThemeShowcaseShareInput,
  success: ThemeShowcasePreparation,
  error: ThemeShowcaseError,
});

/** Shares a library theme: a pull request to the repository from the person's own GitHub account. */
export const WsThemeShowcaseSubmitRpc = Rpc.make(WS_METHODS.themeShowcaseSubmit, {
  payload: ThemeShowcaseSubmitInput,
  success: ThemeShowcaseSubmission,
  error: ThemeShowcaseError,
});

/** The shares this computer made, each with how its pull request stands. */
export const WsThemeShowcaseSubmissionsRpc = Rpc.make(WS_METHODS.themeShowcaseSubmissions, {
  payload: ThemeShowcaseSubmissionsInput,
  success: ThemeShowcaseSubmissions,
  error: ThemeShowcaseError,
});

/** Takes a share back before it's added: closes its pull request and removes its branch. */
export const WsThemeShowcaseTakeBackRpc = Rpc.make(WS_METHODS.themeShowcaseTakeBack, {
  payload: ThemeShowcaseTakeBackInput,
  success: ThemeShowcaseSubmission,
  error: ThemeShowcaseError,
});

/** The Showcase, a group of its own for the same reason as the themes' group. */
export const WsThemeShowcaseRpcGroup = RpcGroup.make(
  WsThemeShowcaseListRpc,
  WsThemeShowcasePictureRpc,
  WsThemeShowcaseReadRpc,
  WsThemeShowcasePrepareRpc,
  WsThemeShowcaseSubmitRpc,
  WsThemeShowcaseSubmissionsRpc,
  WsThemeShowcaseTakeBackRpc,
);

export const WsThemeVsCodeSearchRpc = Rpc.make(WS_METHODS.themeVsCodeSearch, {
  payload: ThemeVsCodeSearchInput,
  success: ThemeVsCodeSearchResult,
  error: ThemeVsCodeError,
});

export const WsThemeVsCodeReadRpc = Rpc.make(WS_METHODS.themeVsCodeRead, {
  payload: ThemeVsCodeReadInput,
  success: ThemeVsCodePackage,
  error: ThemeVsCodeError,
});

/** VS Code themes from the Open VSX store, a group of their own like the Showcase's. */
export const WsThemeVsCodeRpcGroup = RpcGroup.make(WsThemeVsCodeSearchRpc, WsThemeVsCodeReadRpc);

/** Everything else the WebSocket serves; with the outside agents', themes', Showcase's, VS Code themes' and moves' groups, WsRpcGroup. */
export const WsCoreRpcGroup = RpcGroup.make(
  WsServerGetConfigRpc,
  WsServerRefreshProvidersRpc,
  WsServerStartProviderReviewRpc,
  WsServerReadSubagentTranscriptRpc,
  WsServerSendSubagentInputRpc,
  WsServerListExternalProviderThreadsRpc,
  WsServerImportExternalProviderThreadRpc,
  WsServerConsumeProviderRateLimitResetCreditRpc,
  WsServerSetProviderDataSharingRpc,
  WsServerFleetUpdateRpc,
  WsServerUpdateProviderRpc,
  WsServerResolveProviderUpdateBlockersRpc,
  WsServerUpsertKeybindingRpc,
  WsServerRemoveKeybindingRpc,
  WsServerGetSettingsRpc,
  WsServerUpdateSettingsRpc,
  WsServerAddProviderAccountRpc,
  WsServerRemoveProviderAccountRpc,
  WsServerListAcpRegistryAgentsRpc,
  WsServerAddAcpRegistryAgentRpc,
  WsServerRemoveAcpRegistryAgentRpc,
  WsServerDiscoverSourceControlRpc,
  WsServerUpdateSourceControlToolRpc,
  WsServerGetSourceControlSetupRpc,
  WsServerStartGitHubAuthRpc,
  WsServerCancelGitHubAuthRpc,
  WsServerSwitchGitHubAccountRpc,
  WsServerStartAzureDevOpsAuthRpc,
  WsServerCancelAzureDevOpsAuthRpc,
  WsServerSignInAzureDevOpsPatRpc,
  WsServerSignOutAzureDevOpsRpc,
  WsServerSignInSourceControlTokenRpc,
  WsServerSignOutSourceControlHostRpc,
  WsServerSaveBitbucketCredentialsRpc,
  WsServerClearBitbucketCredentialsRpc,
  WsServerGetReportProblemAccountRpc,
  WsServerReportProblemRpc,
  WsServerGetRepositoryStarStatusRpc,
  WsServerStarRepositoryRpc,
  WsServerRecordSetupEventRpc,
  WsServerRecordWhatsNewEventRpc,
  WsServerListRecentAgentFoldersRpc,
  WsServerRecordGitHubStarEventRpc,
  WsServerGetTraceDiagnosticsRpc,
  WsServerGetProcessDiagnosticsRpc,
  WsServerGetProcessResourceHistoryRpc,
  WsServerGetThreadCpuUsageRpc,
  WsServerSignalProcessRpc,
  WsServerResolveBackgroundRunsRpc,
  WsServerStopBackgroundRunRpc,
  WsServerReadBackgroundRunOutputRpc,
  WsServerReadCommandOutputRpc,
  WsServerLoadMcpAppRpc,
  WsServerCallMcpAppToolRpc,
  WsServerReadWorkflowRunFileRpc,
  WsServerReadWorkflowAgentTranscriptRpc,
  WsServerSaveWorkflowCommandRpc,
  WsServerGetProviderInstructionFilesRpc,
  WsServerWriteProviderInstructionFileRpc,
  WsUsageSummaryRpc,
  WsSourceControlLookupRepositoryRpc,
  WsSourceControlListRepositoriesRpc,
  WsSourceControlCloneRepositoryRpc,
  WsSourceControlPublishRepositoryRpc,
  WsProjectsSearchEntriesRpc,
  WsProjectsWriteFileRpc,
  WsProjectsRestoreOriginalRpc,
  WsProjectsListEntriesRpc,
  WsProjectsReadFileRpc,
  WsProjectsReadMediaChunkRpc,
  WsProjectsFaviconRpc,
  WsAttachmentsReadRpc,
  WsVisualizationsReadRpc,
  WsPagesReadRpc,
  WsPagesReportViewerThemeRpc,
  WsCommandRunsStartRpc,
  WsCommandRunsSendOutputRpc,
  WsShellOpenInEditorRpc,
  WsFilesystemBrowseRpc,
  WsPreviewAutomationConnectRpc,
  WsPreviewAutomationRespondRpc,
  WsPreviewAutomationProgressRpc,
  WsPreviewAutomationConnectClientRpc,
  WsPreviewAutomationClaimRpc,
  WsPreviewAutomationActiveRpc,
  WsPreviewRemoteStatusRpc,
  WsPreviewRemoteCommandRpc,
  WsPreviewTunnelOpenRpc,
  WsPreviewTunnelWriteRpc,
  WsPreviewTunnelCreditRpc,
  WsPreviewLocalServersRpc,
  WsSubscribeVcsStatusRpc,
  WsVcsPullRpc,
  WsVcsListStashesRpc,
  WsVcsCreateStashRpc,
  WsVcsApplyStashRpc,
  WsVcsDropStashRpc,
  WsVcsRefreshLocalStatusRpc,
  WsVcsRefreshRemoteStatusRpc,
  WsVcsRefreshStatusRpc,
  WsGitRunStackedActionRpc,
  WsGitInspectForcePushRpc,
  WsGitGenerateCommitMessageRpc,
  WsGitPreparePullRequestDraftRpc,
  WsGitGeneratePullRequestDraftRpc,
  WsGitResolvePullRequestRpc,
  WsGitPreparePullRequestThreadRpc,
  WsGitAuthRemediationPlanRpc,
  WsGitApplyAuthRemediationRpc,
  WsVcsListRefsRpc,
  WsVcsCommitGraphRpc,
  WsVcsCommitDetailsRpc,
  WsVcsWorkingTreeDiffRpc,
  WsVcsReadRepositoryFileRpc,
  WsVcsDiscardChangesRpc,
  WsVcsStageChangesRpc,
  WsVcsUnstageChangesRpc,
  WsVcsCreateWorktreeRpc,
  WsVcsListWorktreesRpc,
  WsVcsRemoveWorktreeRpc,
  WsVcsPreviewWorktreeCleanupRpc,
  WsVcsRunWorktreeCleanupRpc,
  WsVcsListWorktreeSnapshotsRpc,
  WsVcsRestoreWorktreeSnapshotRpc,
  WsVcsDeleteWorktreeSnapshotRpc,
  WsVcsHandoffCheckoutRpc,
  WsVcsCreateRefRpc,
  WsVcsCreateTagRpc,
  WsVcsDeleteBranchRpc,
  WsVcsSwitchRefRpc,
  WsVcsMergeRefRpc,
  WsVcsInitRpc,
  WsTerminalOpenRpc,
  WsTerminalWriteRpc,
  WsTerminalResizeRpc,
  WsTerminalClearRpc,
  WsTerminalRestartRpc,
  WsTerminalCloseRpc,
  WsTerminalResolveInterruptedRpc,
  WsTerminalResolvePortInUseRpc,
  WsSubscribeTerminalEventsRpc,
  WsProviderAuthStartRpc,
  WsProviderAuthWriteRpc,
  WsProviderAuthResizeRpc,
  WsProviderAuthStopRpc,
  WsProviderAuthRespondRpc,
  WsProviderAuthSubscribeRpc,
  WsRealtimeAppendAudioRpc,
  WsRealtimeSubscribeAudioRpc,
  WsDictationSubscribeStatusRpc,
  WsDictationDownloadModelRpc,
  WsDictationCancelDownloadRpc,
  WsDictationRemoveModelRpc,
  WsDictationWarmUpRpc,
  WsDictationTranscribeRpc,
  WsSubscribeServerConfigRpc,
  WsSubscribeServerLifecycleRpc,
  WsSubscribeServerStallsRpc,
  WsSubscribeAuthAccessRpc,
  WsSubscribeRelayAccessRpc,
  WsRelayCreateInviteRpc,
  WsRelayCancelInviteRpc,
  WsRelayRespondToJoinRequestRpc,
  WsRelaySubmitJoinRpc,
  WsPushRegisterRpc,
  WsPushUnregisterRpc,
  WsPushSendTestRpc,
  WsRelayDirectRoutesRpc,
  WsLinksListRpc,
  WsLinksSubscribeRpc,
  WsLinksCreateInviteRpc,
  WsLinksAcceptRpc,
  WsLinksSetAccessRpc,
  WsLinksRemoveRpc,
  WsLinksRespondRequestRpc,
  WsLinksNoteFleetViewedRpc,
  WsProjectContextSubscribeRpc,
  WsProjectContextSetBriefRpc,
  WsProjectContextReadNoteRpc,
  WsProjectContextChangeNoteRpc,
  WsScheduledTasksSubscribeRpc,
  WsScheduledTasksListRunsRpc,
  WsScheduledTasksCreateRpc,
  WsScheduledTasksUpdateRpc,
  WsScheduledTasksDeleteRpc,
  WsScheduledTasksRunNowRpc,
  WsScheduledTasksRespondRequestRpc,
  WsSettingsChangeRespondRpc,
  WsSettingsChangeReportDeviceRpc,
  WsSecretRequestRespondRpc,
  WsSecretRequestRemoveRpc,
  WsOrchestrationDispatchCommandRpc,
  WsOrchestrationWarmUpTurnRpc,
  WsSubscribeChoiceDraftRpc,
  WsSetChoiceDraftRpc,
  WsOrchestrationWarmUpStandbyRpc,
  WsOrchestrationGetTurnDiffRpc,
  WsOrchestrationGetFullThreadDiffRpc,
  WsOrchestrationGetTurnFileRpc,
  WsOrchestrationListProjectMediaRpc,
  WsOrchestrationReadChatMediaRpc,
  WsOrchestrationGetRevertPlanRpc,
  WsOrchestrationSearchThreadsRpc,
  WsOrchestrationReadArchivedThreadRpc,
  WsOrchestrationGetTurnActivitiesRpc,
  WsOrchestrationReplayEventsRpc,
  WsOrchestrationGetArchivedShellSnapshotRpc,
  WsOrchestrationEstimateThreadStorageRpc,
  WsOrchestrationMeasureDeletedThreadRecoveryRpc,
  WsOrchestrationSubscribeShellRpc,
  WsOrchestrationSubscribeThreadRpc,
);

/** The devices on this server's machine, and a refreshed listing. Starts the hub when asked to refresh. */
export const WsDeviceListRpc = Rpc.make(WS_METHODS.deviceList, {
  payload: DeviceListInput,
  success: DeviceServiceState,
  error: DeviceError,
});

/** Install the pinned version of a device tool and restart it. */
export const WsDeviceUpdateToolRpc = Rpc.make(WS_METHODS.deviceUpdateTool, {
  payload: DeviceUpdateToolInput,
  success: DeviceServiceState,
  error: DeviceError,
});

/** A thread starts watching a device, booting it unless `boot` is false. */
export const WsDeviceOpenRpc = Rpc.make(WS_METHODS.deviceOpen, {
  payload: DeviceOpenInput,
  success: DeviceSession,
  error: DeviceError,
});

/** A thread stops holding a device (or all of them), optionally shutting it down. */
export const WsDeviceCloseRpc = Rpc.make(WS_METHODS.deviceClose, {
  payload: DeviceCloseInput,
  error: DeviceError,
});

/** Power a device off, whoever holds it. */
export const WsDeviceShutdownRpc = Rpc.make(WS_METHODS.deviceShutdown, {
  payload: DeviceShutdownInput,
  error: DeviceError,
});

/** The Tools drawer's values, read from the device. */
export const WsDeviceDetailRpc = Rpc.make(WS_METHODS.deviceDetail, {
  payload: DeviceDetailInput,
  success: DeviceDetail,
  error: DeviceError,
});

/** One Tools drawer control; answers with the values read back after it. */
export const WsDeviceActionRpc = Rpc.make(WS_METHODS.deviceAction, {
  payload: DeviceActionInput,
  success: DeviceDetail,
  error: DeviceError,
});

/** Recent device logs (Android logcat or iOS simulator unified log), filtered and bounded. */
export const WsDeviceLogsRpc = Rpc.make(WS_METHODS.deviceLogs, {
  payload: DeviceLogsInput,
  success: DeviceLogsResult,
  error: DeviceError,
});

/** The device state now and after every change. */
export const WsSubscribeDeviceStateRpc = Rpc.make(WS_METHODS.subscribeDeviceState, {
  payload: Schema.Struct({}),
  success: DeviceServiceState,
  stream: true,
});

/**
 * One request or socket to the device hub, for the Device tab's stream and
 * input. Open while subscribed; never resubscribed (see device.ts).
 */
export const WsDeviceChannelOpenRpc = Rpc.make(WS_METHODS.deviceChannelOpen, {
  payload: DeviceChannelOpen,
  success: DeviceChannelEvent,
  error: DeviceChannelError,
  stream: true,
});

/** One ws message for an open channel, answered once written. */
export const WsDeviceChannelSendRpc = Rpc.make(WS_METHODS.deviceChannelSend, {
  payload: DeviceChannelSend,
  success: Schema.Void,
  error: DeviceChannelError,
});

/** The client took more of a channel's data. Fire and forget. */
export const WsDeviceChannelCreditRpc = Rpc.make(WS_METHODS.deviceChannelCredit, {
  payload: DeviceChannelCredit,
  success: Schema.Void,
});

/**
 * Devices. A group of its own, merged into
 * WsRpcGroup, because the main group sits near TypeScript's cap on type work
 * per statement.
 */
export const WsDeviceRpcGroup = RpcGroup.make(
  WsDeviceListRpc,
  WsDeviceUpdateToolRpc,
  WsDeviceOpenRpc,
  WsDeviceCloseRpc,
  WsDeviceShutdownRpc,
  WsDeviceDetailRpc,
  WsDeviceActionRpc,
  WsDeviceLogsRpc,
  WsSubscribeDeviceStateRpc,
  WsDeviceChannelOpenRpc,
  WsDeviceChannelSendRpc,
  WsDeviceChannelCreditRpc,
);

/** Native macOS computer-use and zero-extension real Chrome status, approvals, and stop controls. */
export const WsComputerGetStateRpc = Rpc.make(WS_METHODS.computerGetState, {
  payload: ComputerGetStateInput,
  success: ComputerControlStatus,
  error: ComputerControlError,
});

export const WsSubscribeComputerStateRpc = Rpc.make(WS_METHODS.subscribeComputerState, {
  payload: Schema.Struct({}),
  success: ComputerControlStatus,
  stream: true,
});

export const WsComputerRespondApprovalRpc = Rpc.make(WS_METHODS.computerRespondApproval, {
  payload: ComputerRespondApprovalInput,
  success: ComputerRespondApprovalResult,
  error: ComputerControlError,
});

export const WsComputerRefreshApprovalTabsRpc = Rpc.make(WS_METHODS.computerRefreshApprovalTabs, {
  payload: ComputerRefreshApprovalTabsInput,
  success: ComputerRefreshApprovalTabsResult,
  error: ComputerControlError,
});

export const WsComputerPauseGrantRpc = Rpc.make(WS_METHODS.computerPauseGrant, {
  payload: ComputerPauseGrantInput,
  success: Schema.Struct({ grantId: Schema.String, paused: Schema.Boolean }),
  error: ComputerControlError,
});

export const WsComputerStopGrantRpc = Rpc.make(WS_METHODS.computerStopGrant, {
  payload: ComputerStopGrantInput,
  success: Schema.Struct({ revoked: Schema.Boolean }),
  error: ComputerControlError,
});

export const WsComputerStopAllRpc = Rpc.make(WS_METHODS.computerStopAll, {
  payload: ComputerStopAllInput,
  success: ComputerStopAllResult,
  error: ComputerControlError,
});

export const WsComputerUpdateAppListRpc = Rpc.make(WS_METHODS.computerUpdateAppList, {
  payload: ComputerUpdateAppListInput,
  success: ComputerUpdateAppListResult,
  error: ComputerControlError,
});

export const WsComputerDisconnectChromeRpc = Rpc.make(WS_METHODS.computerDisconnectChrome, {
  payload: ComputerDisconnectChromeInput,
  success: ComputerDisconnectChromeResult,
  error: ComputerControlError,
});

export const WsComputerRpcGroup = RpcGroup.make(
  WsComputerGetStateRpc,
  WsSubscribeComputerStateRpc,
  WsComputerRespondApprovalRpc,
  WsComputerRefreshApprovalTabsRpc,
  WsComputerPauseGrantRpc,
  WsComputerStopGrantRpc,
  WsComputerStopAllRpc,
  WsComputerUpdateAppListRpc,
  WsComputerDisconnectChromeRpc,
);

/**
 * Provider extensions (plugins, skills, MCP connections, marketplaces). A group
 * of its own, merged into WsRpcGroup, so WsCoreRpcGroup stays well below
 * TypeScript's cap on type work per statement.
 */
export const WsProviderExtensionsRpcGroup = RpcGroup.make(
  WsServerGetProviderExtensionsRpc,
  WsServerStartProviderExtensionMcpOAuthRpc,
  WsServerGetProviderExtensionOperationStatusRpc,
  WsServerReloadProviderExtensionMcpServersRpc,
  WsServerSaveProviderExtensionMcpServerRpc,
  WsServerRemoveProviderExtensionMcpServerRpc,
  WsServerSetProviderExtensionMcpServerEnabledRpc,
  WsServerSetProviderExtensionMcpToolPolicyRpc,
  WsServerSetProviderExtensionMcpServerPreloadRpc,
  WsServerSetProviderExtensionSkillEnabledRpc,
  WsServerReadProviderExtensionSkillRpc,
  WsServerCreateProviderExtensionSkillRpc,
  WsServerDeleteProviderExtensionSkillRpc,
  WsServerReadProviderExtensionPluginRpc,
  WsServerInstallProviderExtensionPluginRpc,
  WsServerUninstallProviderExtensionPluginRpc,
  WsServerSetProviderExtensionPluginEnabledRpc,
  WsServerUpdateProviderExtensionPluginRpc,
  WsServerRefreshProviderExtensionPluginMarketplacesRpc,
  WsServerAddProviderExtensionMarketplaceRpc,
  WsServerRemoveProviderExtensionMarketplaceRpc,
  WsServerCallProviderExtensionMcpToolRpc,
  WsServerReadProviderExtensionMcpResourceRpc,
);

/** Native swarm board and roster snapshots, plus per-member transcript reads. */
export const WsServerReadSwarmStateRpc = Rpc.make(WS_METHODS.serverReadSwarmState, {
  payload: SwarmReadStateInput,
  success: SwarmReadStateResult,
  error: SwarmRequestError,
});

export const WsServerReadSwarmMemberTranscriptRpc = Rpc.make(
  WS_METHODS.serverReadSwarmMemberTranscript,
  {
    payload: SwarmReadMemberTranscriptInput,
    success: ProviderSubagentTranscriptResult,
    error: ProviderSubagentTranscriptError,
  },
);

export const WsSwarmRpcGroup = RpcGroup.make(
  WsServerReadSwarmStateRpc,
  WsServerReadSwarmMemberTranscriptRpc,
);

/**
 * Pull request reads, observations, and review actions. Split into its own
 * group merged into WsRpcGroup so WsCoreRpcGroup stays below TypeScript's cap
 * on type work per statement.
 */
export const WsPullRequestsRpcGroup = RpcGroup.make(
  WsPullRequestsListRpc,
  WsPullRequestsStreamListRpc,
  WsPullRequestsLookupRpc,
  WsPullRequestsSubscribeObservationsRpc,
  WsPullRequestsDetailRpc,
  WsPullRequestsActivityRpc,
  WsPullRequestsDiffRpc,
  WsPullRequestsSetFileViewedRpc,
  WsPullRequestsCommentRpc,
  WsPullRequestsRunActionRpc,
  WsPullRequestsSubmitReviewRpc,
  WsPullRequestsReplyToThreadRpc,
  WsPullRequestsSetThreadResolutionRpc,
  WsPullRequestsSetReactionRpc,
  WsPullRequestsUpdateRpc,
  WsPullRequestsUpdateCommentRpc,
  WsPullRequestsReviewerCandidatesRpc,
  WsPullRequestsRequestReviewersRpc,
);

export const WsProjectChecksInspectRpc = Rpc.make(WS_METHODS.projectChecksInspect, {
  payload: ProjectChecksInspectInput,
  success: ProjectChecksInspectResult,
  error: ProjectChecksError,
});

/** One value, when the command ends. A stream so that leaving it stops the command. */
export const WsProjectChecksTryRpc = Rpc.make(WS_METHODS.projectChecksTry, {
  payload: ProjectChecksTryInput,
  success: ProjectChecksTryResult,
  error: ProjectChecksError,
  stream: true,
});

export const WsWorktreePortsInspectRpc = Rpc.make(WS_METHODS.worktreePortsInspect, {
  payload: WorktreePortsInspectInput,
  success: WorktreePortsInspectResult,
  error: WorktreePortsError,
});

/**
 * Setting up a project's check and its worktree ports. Its own group, merged
 * into WsRpcGroup, so WsCoreRpcGroup stays below TypeScript's cap on type work
 * per statement.
 */
export const WsProjectChecksRpcGroup = RpcGroup.make(
  WsProjectChecksInspectRpc,
  WsProjectChecksTryRpc,
  WsWorktreePortsInspectRpc,
);

export const WsStorageReadSpaceRpc = Rpc.make(WS_METHODS.storageReadSpace, {
  payload: StorageReadSpaceInput,
  success: StorageSpace,
  error: StorageError,
});

export const WsStorageSubscribeRpc = Rpc.make(WS_METHODS.storageSubscribe, {
  payload: StorageSubscribeInput,
  success: StorageSnapshot,
  error: StorageError,
  stream: true,
});

/** Starts a scan. One already under way is kept. */
export const WsStorageScanRpc = Rpc.make(WS_METHODS.storageScan, {
  payload: StorageScanInput,
  error: StorageError,
});

export const WsStorageCancelScanRpc = Rpc.make(WS_METHODS.storageCancelScan, {
  payload: StorageCancelScanInput,
  error: StorageError,
});

/** Answers once the work is saved and under way. `storage.subscribe` follows it. */
export const WsStorageRunRpc = Rpc.make(WS_METHODS.storageRun, {
  payload: StorageRunInput,
  success: StorageJob,
  error: StorageError,
});

export const WsStorageUseDriveRpc = Rpc.make(WS_METHODS.storageUseDrive, {
  payload: StorageUseDriveInput,
  error: StorageError,
});

/** Starts or stops shrinking Threadlines' own database. `storage.subscribe` follows it. */
export const WsStorageMovePicturesRpc = Rpc.make(WS_METHODS.storageMovePictures, {
  payload: StorageMovePicturesInput,
  error: StorageError,
});

/** Drives that ran low, until someone has seen it. On servers reporting `lowSpaceWarnings`. */
export const WsStorageSubscribeLowSpaceRpc = Rpc.make(WS_METHODS.storageSubscribeLowSpace, {
  payload: Schema.Struct({}),
  success: StorageLowSpaceState,
  stream: true,
});

export const WsStorageMarkLowSpaceSeenRpc = Rpc.make(WS_METHODS.storageMarkLowSpaceSeen, {
  payload: StorageMarkLowSpaceSeenInput,
});

/** A computer's disk space. Its own group for the same reason as project checks. */
export const WsStorageRpcGroup = RpcGroup.make(
  WsStorageReadSpaceRpc,
  WsStorageSubscribeRpc,
  WsStorageScanRpc,
  WsStorageCancelScanRpc,
  WsStorageRunRpc,
  WsStorageUseDriveRpc,
  WsStorageMovePicturesRpc,
  WsStorageSubscribeLowSpaceRpc,
  WsStorageMarkLowSpaceSeenRpc,
);

export const WsIssuesRpcGroup = RpcGroup.make(
  WsIssuesListRpc,
  WsIssuesDetailRpc,
  WsIssuesCommentsRpc,
  WsIssuesCandidatesRpc,
  WsIssuesCreateRpc,
  WsIssuesCommentRpc,
  WsIssuesUpdateRpc,
  WsIssuesUpdateCommentRpc,
  WsIssuesSetStateRpc,
  WsIssuesSetReactionRpc,
  WsIssuesSubscribeSeenRpc,
  WsIssuesUpdateSeenRpc,
  WsIssuesJiraStatusRpc,
  WsIssuesJiraSaveCredentialsRpc,
  WsIssuesJiraClearCredentialsRpc,
);

/**
 * Event tasks: scheduled tasks another service starts. A group of its own for
 * the same reason as WsPullRequestsRpcGroup.
 */
export const WsEventTasksRpcGroup = RpcGroup.make(
  WsScheduledTasksWebhookAddressRpc,
  WsScheduledTasksRotateWebhookAddressRpc,
  WsScheduledTasksSetWebhookSigningSecretRpc,
  WsScheduledTasksRevealWebhookSigningSecretRpc,
  WsScheduledTasksGitHubContextRpc,
  WsScheduledTasksConnectGitHubRpc,
  WsScheduledTasksDisconnectGitHubRpc,
  WsScheduledTasksListWebhookEventsRpc,
  WsScheduledTasksWebhookEventRpc,
  WsScheduledTasksTestWebhookRpc,
  WsScheduledTasksRunWithWebhookEventRpc,
  WsScheduledTasksDismissWebhookAddressChangeRpc,
);

/** Where a thread's check results stand now, and again after each change. */
export const WsCheckReceiptsSubscribeRpc = Rpc.make(WS_METHODS.checkReceiptsSubscribe, {
  payload: CheckReceiptInput,
  success: CheckReceipt,
  stream: true,
});

/** Looks at the files again, for a window that came back into view. */
export const WsCheckReceiptsRefreshRpc = Rpc.make(WS_METHODS.checkReceiptsRefresh, {
  payload: CheckReceiptInput,
});

/** Comments the results on the pull request, and keeps that comment current from then on. */
export const WsCheckReceiptsAddToPullRequestRpc = Rpc.make(
  WS_METHODS.checkReceiptsAddToPullRequest,
  { payload: CheckReceiptAddInput, error: CheckReceiptError },
);

export const WsCheckReceiptsRpcGroup = RpcGroup.make(
  WsCheckReceiptsSubscribeRpc,
  WsCheckReceiptsRefreshRpc,
  WsCheckReceiptsAddToPullRequestRpc,
);

/**
 * The CI page and its failure alerts. A group of its own for the same reason
 * as WsPullRequestsRpcGroup.
 */
export const WsCiRpcGroup = RpcGroup.make(
  WsCiRepositoriesRpc,
  WsCiRunsRpc,
  WsCiRunRpc,
  WsCiJobLogRpc,
  WsCiWorkflowsRpc,
  WsCiRefsRpc,
  WsCiDispatchRpc,
  WsCiRunActionRpc,
  WsCiInsightsRpc,
  WsCiInsightJobsRpc,
  WsCiSubscribeAlertsRpc,
  WsCiUpdateAlertsRpc,
);

export const WsPresenceRpcGroup = RpcGroup.make(
  WsPresenceSetViewingRpc,
  WsPresenceSuggestionRetryRpc,
  WsPresenceNoteActiveRpc,
);

/**
 * Setting up a project on another computer. A group of its own, merged into
 * WsRpcGroup, so WsCoreRpcGroup stays below TypeScript's cap on type work per
 * statement.
 */
export const WsProjectSetupsRpcGroup = RpcGroup.make(
  WsProjectSetupsSourceRpc,
  WsProjectSetupsReadFilesRpc,
  WsProjectSetupsInspectDestinationRpc,
  WsProjectSetupsStartRpc,
  WsProjectSetupsCancelRpc,
  WsProjectSetupsDismissRpc,
  WsProjectSetupsSubscribeRpc,
);

export const WsRpcGroup = WsCoreRpcGroup.merge(
  WsPresenceRpcGroup,
  WsCheckReceiptsRpcGroup,
  WsProviderExtensionsRpcGroup,
  WsOutsideAgentsRpcGroup,
  WsThemesRpcGroup,
  WsThemeShowcaseRpcGroup,
  WsMovesRpcGroup,
  WsThemeVsCodeRpcGroup,
  WsDeviceRpcGroup,
  WsComputerRpcGroup,
  WsLinkedThreadsRpcGroup,
  WsChatReadsRpcGroup,
  WsSwarmRpcGroup,
  WsProjectSetupsRpcGroup,
  WsPullRequestsRpcGroup,
  WsIssuesRpcGroup,
  WsCiRpcGroup,
  WsProjectChecksRpcGroup,
  WsStorageRpcGroup,
  WsEventTasksRpcGroup,
);
