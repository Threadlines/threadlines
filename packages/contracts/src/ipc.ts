import type { RecentAgentFoldersResult } from "./recentAgentFolders.ts";
import type { SetupTelemetryEvent } from "./setupTelemetry.ts";
import type { WhatsNewTelemetryEvent } from "./whatsNewTelemetry.ts";
import type { FleetUpdateRequest, FleetUpdateStatus } from "./fleetUpdates.ts";
import type {
  VcsSwitchRefInput,
  VcsSwitchRefResult,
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
  VcsWorkingTreeDiffInput,
  VcsWorkingTreeDiffResult,
  VcsReadRepositoryFileInput,
  VcsReadRepositoryFileResult,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateTagInput,
  VcsCreateTagResult,
  VcsDeleteBranchInput,
  VcsDeleteBranchResult,
  GitApplyAuthRemediationInput,
  GitApplyAuthRemediationResult,
  GitAuthRemediationPlan,
  GitAuthRemediationPlanInput,
  GitGenerateCommitMessageInput,
  GitGenerateCommitMessageResult,
  GitGeneratePullRequestDraftInput,
  GitGeneratePullRequestDraftResult,
  GitInspectForcePushInput,
  GitInspectForcePushResult,
  GitPreparePullRequestDraftInput,
  GitPreparePullRequestDraftResult,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  VcsApplyStashInput,
  VcsApplyStashResult,
  VcsCreateStashInput,
  VcsCreateStashResult,
  VcsDropStashInput,
  VcsDropStashResult,
  VcsListStashesInput,
  VcsListStashesResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsListWorktreesInput,
  VcsListWorktreesResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsMergeRefInput,
  VcsMergeRefResult,
  VcsPullInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  VcsPreviewWorktreeCleanupInput,
  VcsPreviewWorktreeCleanupResult,
  VcsRunWorktreeCleanupInput,
  VcsRunWorktreeCleanupResult,
  VcsListWorktreeSnapshotsInput,
  VcsListWorktreeSnapshotsResult,
  VcsRestoreWorktreeSnapshotInput,
  VcsRestoreWorktreeSnapshotResult,
  VcsDeleteWorktreeSnapshotInput,
  VcsHandoffCheckoutInput,
  VcsHandoffCheckoutResult,
  GitResolvePullRequestResult,
  VcsRefreshRemoteStatusInput,
  VcsStatusInput,
  VcsStatusLocalResult,
  VcsStatusResult,
} from "./git.ts";
import type {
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
  IssueSetStateInput,
  IssueSetStateResult,
  IssueUpdateCommentInput,
  IssueUpdateInput,
  JiraAuthStatusResult,
  JiraCredentialsClearInput,
  JiraCredentialsSaveInput,
} from "./issue.ts";
import type {
  CiAlertsSnapshot,
  CiAlertsUpdateInput,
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
  CiRefsInput,
  CiRefsResult,
  CiWorkflowsInput,
  CiWorkflowsResult,
} from "./ci.ts";
import type {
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
  PullRequestLookupInput,
  PullRequestLookupResult,
  PullRequestReactionInput,
  PullRequestRef,
  PullRequestReviewerCandidateList,
  PullRequestReviewerRequestInput,
  PullRequestReviewInput,
  PullRequestReviewResult,
  PullRequestSetFileViewedInput,
  PullRequestSetFileViewedResult,
  PullRequestThreadReplyInput,
  PullRequestThreadResolutionInput,
  PullRequestUpdateInput,
} from "./pullRequest.ts";
import type { FilesystemBrowseInput, FilesystemBrowseResult } from "./filesystem.ts";
import type { UsageSummary, UsageSummaryInput } from "./usage.ts";
import type {
  ProjectFaviconInput,
  ProjectFaviconResult,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectReadMediaChunkInput,
  ProjectReadMediaChunkResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectRestoreOriginalInput,
  ProjectRestoreOriginalResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";
import type { ProviderInstanceId } from "./providerInstance.ts";
import type {
  DictationModelRequest,
  DictationStatus,
  DictationTranscribeInput,
  DictationTranscribeResult,
} from "./dictation.ts";
import type {
  ProviderCommandOutputInput,
  ProviderCommandOutputResult,
  ProviderRealtimeAppendAudioInput,
  ProviderRealtimeAudioChunk,
  ProviderRealtimeStartInput,
} from "./provider.ts";
import type {
  McpAppCallToolInput,
  McpAppLoadInput,
  McpAppLoadResult,
  McpAppToolResult,
} from "./mcpApps.ts";
import type {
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
  ProviderExtensionOperationStatusInput,
  ProviderExtensionOperationStatusResult,
  ProviderExtensionPluginInstallInput,
  ProviderExtensionPluginInstallResult,
  ProviderExtensionMarketplaceAddInput,
  ProviderExtensionMarketplaceAddResult,
  ProviderExtensionMarketplaceRemoveInput,
  ProviderExtensionMarketplaceRemoveResult,
  ProviderExtensionPluginMarketplaceRefreshInput,
  ProviderExtensionPluginMarketplaceRefreshResult,
  ProviderExtensionPluginReadInput,
  ProviderExtensionPluginReadResult,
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
  ProviderExtensionsInventoryInput,
  ProviderExtensionsInventoryResult,
  ProviderInstructionFilesInput,
  ProviderInstructionFilesResult,
  ProviderInstructionWriteInput,
  ProviderInstructionWriteResult,
} from "./providerExtensions.ts";
import type {
  ServerConfig,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerThreadCpuUsageResult,
  ServerProviderDataSharingSetInput,
  ServerProviderDataSharingSetResult,
  ServerProviderRateLimitResetCreditConsumeInput,
  ServerProviderRateLimitResetCreditConsumeResult,
  ServerProviderUpdateBlockerResolutionResult,
  ServerProviderUpdateInput,
  ServerProviderUpdatedPayload,
  ServerRemoveKeybindingResult,
  ServerResolveBackgroundRunsInput,
  ServerResolveBackgroundRunsResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerStopBackgroundRunInput,
  ServerReadBackgroundRunOutputInput,
  ServerReadBackgroundRunOutputResult,
  ServerTraceDiagnosticsResult,
  ServerUpsertKeybindingResult,
} from "./server.ts";
import type {
  TerminalClearInput,
  TerminalCloseInput,
  TerminalResolveInterruptedInput,
  TerminalResolvePortInUseInput,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalSessionSnapshot,
  TerminalStreamEvent,
  TerminalSubscribeInput,
  TerminalWriteInput,
} from "./terminal.ts";
import type { ServerRemoveKeybindingInput, ServerUpsertKeybindingInput } from "./server.ts";
import type {
  AcpRegistryAddInput,
  AcpRegistryAddResult,
  AcpRegistryCatalog,
  AcpRegistryListInput,
  AcpRegistryRemoveInput,
} from "./acpRegistry.ts";
import type {
  ProviderAccountAddInput,
  ProviderAccountAddResult,
  ProviderAccountRemoveInput,
} from "./providerAccounts.ts";
import * as Schema from "effect/Schema";

import type {
  PreviewAutomationHost,
  PreviewAutomationHostMessage,
  PreviewAutomationProgress,
  PreviewAutomationActivity,
  PreviewAutomationClaim,
  PreviewAutomationClientHost,
  PreviewAutomationResponse,
  PreviewRemoteCommandInput,
  PreviewRemoteStatusInput,
  PreviewRemoteStatusResult,
} from "./previewAutomation.ts";
import type {
  DeviceActionInput,
  DeviceChannelCredit,
  DeviceChannelEvent,
  DeviceChannelOpen,
  DeviceChannelSend,
  DeviceCloseInput,
  DeviceDetail,
  DeviceDetailInput,
  DeviceListInput,
  DeviceLogsInput,
  DeviceLogsResult,
  DeviceOpenInput,
  DeviceServiceState,
  DeviceSession,
  DeviceShutdownInput,
  DeviceUpdateToolInput,
} from "./device.ts";
import type {
  ComputerControlStatus,
  ComputerDisconnectChromeInput,
  ComputerDisconnectChromeResult,
  ComputerRefreshApprovalTabsInput,
  ComputerRefreshApprovalTabsResult,
  ComputerGetStateInput,
  ComputerPauseGrantInput,
  ComputerRespondApprovalInput,
  ComputerRespondApprovalResult,
  ComputerStopAllInput,
  ComputerStopAllResult,
  ComputerStopGrantInput,
  ComputerUpdateAppListInput,
  ComputerUpdateAppListResult,
} from "./computerUse.ts";
import type {
  PreviewLocalServer,
  PreviewTunnelCredit,
  PreviewTunnelEvent,
  PreviewTunnelOpen,
  PreviewTunnelWrite,
} from "./previewTunnel.ts";
import type {
  ChatAttachmentReadInput,
  ChatAttachmentReadResult,
  CodexInlineVisualizationReadInput,
  CodexInlineVisualizationReadResult,
  AgentPageReadInput,
  AgentPageReadResult,
  AgentPageViewerThemeInput,
  CommandRunSendOutputInput,
  CommandRunSendOutputResult,
  CommandRunStartInput,
  CommandRunStartResult,
  ClientOrchestrationCommand,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationEstimateThreadStorageInput,
  OrchestrationEstimateThreadStorageResult,
  OrchestrationGetFullThreadDiffResult,
  OrchestrationGetTurnFileInput,
  OrchestrationGetTurnFileResult,
  OrchestrationListProjectMediaInput,
  OrchestrationListProjectMediaResult,
  OrchestrationMeasureDeletedThreadRecoveryInput,
  OrchestrationMeasureDeletedThreadRecoveryResult,
  OrchestrationReadChatMediaInput,
  OrchestrationReadChatMediaResult,
  OrchestrationGetRevertPlanInput,
  OrchestrationGetRevertPlanResult,
  OrchestrationGetTurnActivitiesInput,
  OrchestrationGetTurnActivitiesResult,
  OrchestrationReadArchivedThreadInput,
  OrchestrationReadArchivedThreadResult,
  OrchestrationThreadSearchInput,
  OrchestrationThreadSearchResult,
  OrchestrationGetTurnDiffInput,
  OrchestrationWarmUpTurnInput,
  ChoiceDraftKey,
  ChoiceDraftSnapshot,
  SetChoiceDraftInput,
  OrchestrationGetTurnDiffResult,
  OrchestrationShellSnapshot,
  OrchestrationShellStreamItem,
  OrchestrationSubscribeThreadInput,
  OrchestrationThreadStreamItem,
} from "./orchestration.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { AuthBearerBootstrapResult, AuthSessionState, AuthWebSocketTokenResult } from "./auth.ts";
import { AdvertisedEndpoint } from "./remoteAccess.ts";
import { ChromeBrowserId } from "./computerUse.ts";
import { EditorId } from "./editor.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import {
  PreviewAutomationDialogTypeSchema,
  PreviewAutomationTargetSchema,
} from "./previewAutomation.ts";
import type {
  ClientSettings,
  ClientSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "./settings.ts";
import type {
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
  SourceControlDiscoveryResult,
  SourceControlListRepositoriesInput,
  SourceControlListRepositoriesResult,
  SourceControlPublishRepositoryInput,
  SourceControlPublishRepositoryResult,
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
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
} from "./sourceControl.ts";
import type {
  ReportProblemAccount,
  ReportProblemInput,
  ReportProblemResult,
} from "./reportProblem.ts";
import type {
  GitHubStarTelemetryEvent,
  RepositoryStarStatus,
  StarRepositoryInput,
  StarRepositoryResult,
} from "./repositoryStar.ts";

export interface ContextMenuItem<T extends string = string> {
  id: T;
  label: string;
  /** A short second line under the label (a native menu shows it on macOS only). */
  sublabel?: string;
  destructive?: boolean;
  disabled?: boolean;
  /** Starts a new group: a divider above it (none at the top of the menu). */
  separatorBefore?: boolean;
  children?: readonly ContextMenuItem<T>[];
}

export interface ContextMenuItemSchemaType {
  readonly id: string;
  readonly label: string;
  readonly sublabel?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
  readonly children?: readonly ContextMenuItemSchemaType[];
}

export const ContextMenuItemSchema: Schema.Codec<ContextMenuItemSchemaType> = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  sublabel: Schema.optionalKey(Schema.String),
  destructive: Schema.optionalKey(Schema.Boolean),
  disabled: Schema.optionalKey(Schema.Boolean),
  separatorBefore: Schema.optionalKey(Schema.Boolean),
  children: Schema.optionalKey(
    Schema.Array(
      Schema.suspend((): Schema.Codec<ContextMenuItemSchemaType> => ContextMenuItemSchema),
    ),
  ),
});

export type DesktopUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export type DesktopRuntimeArch = "arm64" | "x64" | "other";
export type DesktopTheme = "light" | "dark" | "system";
export type DesktopUpdateChannel = "latest" | "nightly";
export type DesktopAppStageLabel = "Alpha" | "Dev" | "Nightly";
export type DesktopTaskbarStatus = "idle" | "working" | "completed";
export type DesktopCaptureScreenshotMode = "interactive";
export type DesktopCapturedScreenshotSource =
  | "macos-screencapture"
  | "windows-snipping-tool-clipboard";

export const DesktopUpdateStatusSchema = Schema.Literals([
  "disabled",
  "idle",
  "checking",
  "up-to-date",
  "available",
  "downloading",
  "downloaded",
  "error",
]);
export const DesktopRuntimeArchSchema = Schema.Literals(["arm64", "x64", "other"]);
export const DesktopThemeSchema = Schema.Literals(["light", "dark", "system"]);

/** An opaque `#rrggbb` color for the window itself. */
const DesktopWindowColorSchema = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));

/**
 * The window's own colors under a custom theme:
 * what shows before the page paints, and the Windows and Linux
 * title bar buttons.
 */
export const DesktopThemeColorsSchema = Schema.Struct({
  windowBackground: DesktopWindowColorSchema,
  titleBarSymbol: DesktopWindowColorSchema,
});
export type DesktopThemeColors = typeof DesktopThemeColorsSchema.Type;

/**
 * What the app tells the desktop about its theme. The native preference
 * stays apart from colors: built-in System is `system`, so the OS keeps
 * driving it; a custom theme sets its base and its colors.
 */
export const DesktopThemeAppearanceSchema = Schema.Struct({
  nativeSource: DesktopThemeSchema,
  colors: Schema.optional(DesktopThemeColorsSchema),
});
export type DesktopThemeAppearance = typeof DesktopThemeAppearanceSchema.Type;

/**
 * Power and heat, for a theme's live art:
 * on battery it slows, and a `serious` or `critical` thermal
 * state or a lowered CPU speed limit makes it still.
 */
export const DesktopPowerStateSchema = Schema.Struct({
  power: Schema.Literals(["ac", "battery", "unknown"]),
  thermal: Schema.Literals(["nominal", "fair", "serious", "critical", "unknown"]),
  /** The OS lowered the CPU speed limit below 100%. */
  speedLimited: Schema.Boolean,
});
export type DesktopPowerState = typeof DesktopPowerStateSchema.Type;
export const DesktopUpdateChannelSchema = Schema.Literals(["latest", "nightly"]);
export const DesktopAppStageLabelSchema = Schema.Literals(["Alpha", "Dev", "Nightly"]);
export const DesktopTaskbarStatusSchema = Schema.Literals(["idle", "working", "completed"]);
export const DesktopCaptureScreenshotModeSchema = Schema.Literals(["interactive"]);
export const DesktopCapturedScreenshotSourceSchema = Schema.Literals([
  "macos-screencapture",
  "windows-snipping-tool-clipboard",
]);

export interface DesktopAppBranding {
  baseName: string;
  stageLabel: DesktopAppStageLabel;
  displayName: string;
  version: string;
}

export const DesktopAppBrandingSchema = Schema.Struct({
  baseName: Schema.String,
  stageLabel: DesktopAppStageLabelSchema,
  displayName: Schema.String,
  version: TrimmedNonEmptyString,
});

export interface DesktopRuntimeInfo {
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
}

export const DesktopRuntimeInfoSchema = Schema.Struct({
  hostArch: DesktopRuntimeArchSchema,
  appArch: DesktopRuntimeArchSchema,
  runningUnderArm64Translation: Schema.Boolean,
});

export interface DesktopUpdateState {
  enabled: boolean;
  status: DesktopUpdateStatus;
  channel: DesktopUpdateChannel;
  currentVersion: string;
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
  availableVersion: string | null;
  downloadedVersion: string | null;
  downloadPercent: number | null;
  checkedAt: string | null;
  message: string | null;
  errorContext: "check" | "download" | "install" | null;
  canRetry: boolean;
}

export const DesktopUpdateStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  status: DesktopUpdateStatusSchema,
  channel: DesktopUpdateChannelSchema,
  currentVersion: Schema.String,
  hostArch: DesktopRuntimeArchSchema,
  appArch: DesktopRuntimeArchSchema,
  runningUnderArm64Translation: Schema.Boolean,
  availableVersion: Schema.NullOr(Schema.String),
  downloadedVersion: Schema.NullOr(Schema.String),
  downloadPercent: Schema.NullOr(Schema.Number),
  checkedAt: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  errorContext: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
  canRetry: Schema.Boolean,
});

export interface DesktopUpdateActionResult {
  accepted: boolean;
  completed: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateActionResultSchema = Schema.Struct({
  accepted: Schema.Boolean,
  completed: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export interface DesktopUpdateCheckResult {
  checked: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateCheckResultSchema = Schema.Struct({
  checked: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

/** "waiting": the turn settled but background provider tasks keep the thread live. */
export type DesktopTaskbarThreadState = "running" | "waiting" | "completed";

export const DesktopTaskbarThreadStateSchema = Schema.Literals(["running", "waiting", "completed"]);

/** A thread surfaced in the desktop status item menu (click-to-open). */
export interface DesktopTaskbarThreadSummary {
  threadId: string;
  environmentId: string;
  title: string;
  state: DesktopTaskbarThreadState;
  /** For a waiting thread, what it waits on ("2 agents"), when known. */
  waitingOn?: string;
}

export const DesktopTaskbarThreadSummarySchema = Schema.Struct({
  threadId: Schema.String,
  environmentId: Schema.String,
  title: Schema.String,
  state: DesktopTaskbarThreadStateSchema,
  waitingOn: Schema.optionalKey(Schema.String),
});

/** The macOS privacy panes Settings › Computer & Chrome links to. */
export const DesktopComputerPrivacyPaneSchema = Schema.Literals([
  "accessibility",
  "screen_recording",
  "files_and_folders",
]);
export type DesktopComputerPrivacyPane = typeof DesktopComputerPrivacyPaneSchema.Type;

export interface DesktopTaskbarStatusInput {
  /**
   * `working` while any thread runs, `completed` when nothing runs and
   * finished threads wait unopened, `idle` otherwise.
   */
  status: DesktopTaskbarStatus;
  /** Override the usual working-to-completed alert when a scheduled check settles. */
  notifyCompletion?: boolean;
  /** Every running thread is checking for news, so a previous unread alert can continue. */
  checkingOnly?: boolean;
  description?: string;
  runningThreadCount?: number;
  /**
   * How many of the running threads run on this computer's own server. Only
   * these stop when the app quits, so they alone decide whether quitting asks
   * first; threads on other computers keep running there.
   */
  localRunningThreadCount?: number;
  /**
   * Terminals on this computer's own server running a command. Quitting
   * stops those too, so they also make quitting ask first.
   */
  localBusyTerminalCount?: number;
  /**
   * Finished threads the user has not opened yet, the inbox's unread finished
   * work. Sent with every status: the macOS Dock badge shows it throughout,
   * the Windows taskbar once nothing runs.
   */
  completedThreadCount?: number;
  /** Unseen-completed and running threads, in display order for the status item menu. */
  threads?: readonly DesktopTaskbarThreadSummary[];
  /**
   * Active scheduled tasks that run again on their own on this computer's own
   * server: they keep it awake when the user asked for that, and quitting
   * stops them until Threadlines runs again.
   */
  activeScheduledTaskCount?: number;
  /**
   * Scheduled runs still working on this computer's own server: they keep it
   * awake too, a one-time task's last run included.
   */
  workingScheduledRunCount?: number;
}

export interface DesktopQuitConfirmationRequest {
  /** Names one asking; the page reports it back once it has the question. */
  requestId: string;
  /** Threads running on this computer, the work quitting would stop. */
  runningThreadCount: number;
  /** This computer's active scheduled tasks, which don't run while Threadlines is closed. */
  activeScheduledTaskCount?: number;
  /** Terminals on this computer running a command, which quitting stops too. */
  busyTerminalCount?: number;
  /**
   * The quit already waits for these moves (`desktop:quit-after-moves`): a
   * page that loaded since (a reload, a crash) shows their progress, and
   * answers once they're done, instead of asking again.
   */
  quitAfterMoves?: DesktopQuitAfterMovesInput;
}

export const DesktopQuitConfirmationRequestSchema = Schema.Struct({
  requestId: Schema.String,
  runningThreadCount: Schema.Number,
  activeScheduledTaskCount: Schema.optionalKey(Schema.Number),
  busyTerminalCount: Schema.optionalKey(Schema.Number),
  quitAfterMoves: Schema.optionalKey(Schema.Struct({ batchId: Schema.String })),
});

/**
 * "Move them to <computer> and quit": the
 * page queued the working threads as batch `batchId` (`moves.queueMany`) and
 * hands the quit's wait to the main process (`desktop:quit-after-moves`).
 * From then on hiding or closing the window doesn't answer the quit with no,
 * a second quit shows the same progress, and the app quits once
 * `moves.batchStatus` is final for every member with none not moved. If the
 * page goes away, the main process asks `moves.batchStatus` itself.
 */
export interface DesktopQuitAfterMovesInput {
  batchId: string;
}

export const DesktopQuitAfterMovesInputSchema = Schema.Struct({
  batchId: Schema.String,
});

/**
 * How the desktop app keeps working in the background for scheduled tasks:
 * keep this computer awake while it has an active schedule, and (Windows and
 * Linux, where closing the window quits) keep running in the tray when the
 * window closes.
 */
export const DesktopBackgroundOptionsSchema = Schema.Struct({
  keepAwakeForScheduledTasks: Schema.Boolean,
  runInBackground: Schema.Boolean,
  /** False on macOS, which always keeps running when the window closes. */
  runInBackgroundSupported: Schema.Boolean,
});
export type DesktopBackgroundOptions = typeof DesktopBackgroundOptionsSchema.Type;

export const DesktopBackgroundOptionsPatchSchema = Schema.Struct({
  keepAwakeForScheduledTasks: Schema.optionalKey(Schema.Boolean),
  runInBackground: Schema.optionalKey(Schema.Boolean),
});
export type DesktopBackgroundOptionsPatch = typeof DesktopBackgroundOptionsPatchSchema.Type;

/**
 * One of the user's own commands that start when the desktop app opens and
 * stop when it quits, with how it is doing.
 */
export const DesktopLaunchScriptSchema = Schema.Struct({
  id: Schema.String,
  command: Schema.String,
  /** `finished` ended with exit code 0. `failed` is any other end, or no start. */
  state: Schema.Literals(["starting", "running", "finished", "failed"]),
  /** Null until it ends, and when it never started or something stopped it. */
  exitCode: Schema.NullOr(Schema.Number),
  /** The last lines it printed, or why it never started. */
  output: Schema.String,
});
export type DesktopLaunchScript = typeof DesktopLaunchScriptSchema.Type;

export const DesktopLaunchScriptInputSchema = Schema.Struct({
  /** The script to replace, or null to add one. */
  id: Schema.NullOr(Schema.String),
  /** Windows runs no longer command line than this. */
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(8_000)),
});
export type DesktopLaunchScriptInput = typeof DesktopLaunchScriptInputSchema.Type;

/**
 * The `threadlines` command on this computer's PATH, as the desktop app put
 * it there; Settings ›
 * Connections › Agents shows it.
 */
export const DesktopCliCommandStatusSchema = Schema.Struct({
  /**
   * `installed`: this copy of the app's command is at `path`. `other_copy`:
   * something else is there (another copy of Threadlines). `unavailable`:
   * this build doesn't install it (`reason`, or `devCommand` in a dev build).
   */
  state: Schema.Literals(["not_installed", "installed", "other_copy", "unavailable"]),
  /** Where Install puts the command. */
  path: Schema.String,
  /** False when the command's folder isn't on PATH, so typing `threadlines` won't find it. */
  folderOnPath: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  /** Dev builds: how to run the command from the repo instead. */
  devCommand: Schema.NullOr(Schema.String),
});
export type DesktopCliCommandStatus = typeof DesktopCliCommandStatusSchema.Type;

export const DesktopCliCommandResultSchema = Schema.Struct({
  /** `cancelled`: the user said no to the system's administrator prompt; nothing changed. */
  outcome: Schema.Literals(["done", "cancelled", "failed"]),
  detail: Schema.NullOr(Schema.String),
  status: DesktopCliCommandStatusSchema,
});
export type DesktopCliCommandResult = typeof DesktopCliCommandResultSchema.Type;

export const DesktopTaskbarStatusInputSchema = Schema.Struct({
  status: DesktopTaskbarStatusSchema,
  notifyCompletion: Schema.optionalKey(Schema.Boolean),
  checkingOnly: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
  runningThreadCount: Schema.optionalKey(Schema.Number),
  localRunningThreadCount: Schema.optionalKey(Schema.Number),
  localBusyTerminalCount: Schema.optionalKey(Schema.Number),
  completedThreadCount: Schema.optionalKey(Schema.Number),
  threads: Schema.optionalKey(Schema.Array(DesktopTaskbarThreadSummarySchema)),
  activeScheduledTaskCount: Schema.optionalKey(Schema.Number),
  workingScheduledRunCount: Schema.optionalKey(Schema.Number),
});

/** Optional structured payload accompanying a desktop menu action. */
export interface DesktopMenuActionPayload {
  environmentId?: string;
  threadId?: string;
}

/**
 * Preview automation, the surface the agent will eventually drive.
 *
 * Keyed by the guest's webContents id rather than a thread: the renderer owns
 * the <webview> and is the only side that knows which element belongs to which
 * thread, so it registers the pairing and the main process stays a dumb
 * executor that cannot act on a tab nobody claimed.
 */
export const DesktopPreviewClipSchema = Schema.Struct({
  webContentsId: Schema.Int,
  token: Schema.String,
  action: Schema.Literals(["start", "frame", "stop"]),
  controlEpoch: Schema.optionalKey(Schema.Int),
});
export type DesktopPreviewClip = typeof DesktopPreviewClipSchema.Type;

export const DesktopPreviewTargetSchema = Schema.Struct({
  webContentsId: Schema.Number,
});
export type DesktopPreviewTarget = typeof DesktopPreviewTargetSchema.Type;

export const DesktopPreviewAttachInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** Whether the guest is currently visible to the user on screen. Defaults to false. */
  visible: Schema.optionalKey(Schema.Boolean),
  /** True when the tab was opened by an agent, so initial page loads intercept dialogs. */
  agentControlled: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPreviewAttachInput = typeof DesktopPreviewAttachInputSchema.Type;

export const DesktopPreviewSetVisibilityInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  visible: Schema.Boolean,
});
export type DesktopPreviewSetVisibilityInput = typeof DesktopPreviewSetVisibilityInputSchema.Type;

export const DesktopPreviewSetDialogResponseInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  accept: Schema.Boolean,
  promptText: Schema.optionalKey(Schema.String),
  /** True clears any currently armed dialog response without arming a new one. */
  clear: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPreviewSetDialogResponseInput =
  typeof DesktopPreviewSetDialogResponseInputSchema.Type;

export const DesktopPreviewNavigationScopeInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  active: Schema.Boolean,
});
export type DesktopPreviewNavigationScopeInput =
  typeof DesktopPreviewNavigationScopeInputSchema.Type;

export const DesktopPreviewDialogEventSchema = Schema.Struct({
  seq: Schema.Number,
  type: PreviewAutomationDialogTypeSchema,
  message: Schema.String,
  defaultPrompt: Schema.optionalKey(Schema.String),
  accepted: Schema.Boolean,
  promptText: Schema.optionalKey(Schema.String),
});
export type DesktopPreviewDialogEvent = typeof DesktopPreviewDialogEventSchema.Type;

/**
 * Which sites a preview guest may navigate itself to.
 *
 * Pushed per guest rather than read from settings in the main process: the
 * renderer is the only side that knows which project a tab belongs to, and the
 * main process stays a dumb enforcer. A guest with no policy yet is treated as
 * private-network-only, so the gap between attaching and the first push fails
 * closed rather than open.
 */
export const DesktopPreviewNavigationPolicyInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** Approval keys, as produced by `browserApprovalKey` in shared/preview. */
  approvedDomains: Schema.Array(Schema.String),
  /** The project lets agents go to any site; the list above is then unused. */
  allowAll: Schema.optionalKey(Schema.Boolean),
  /**
   * Certificates the user trusts for the project's pages on their own machine
   * or network. Absent from older clients, which trust none.
   */
  trustedCertificates: Schema.optionalKey(
    Schema.Array(Schema.Struct({ host: Schema.String, fingerprint: Schema.String })),
  ),
});
export type DesktopPreviewNavigationPolicyInput =
  typeof DesktopPreviewNavigationPolicyInputSchema.Type;

/** A page-initiated navigation the main process refused, so the panel can ask. */
export const DesktopPreviewNavigationBlockedSchema = Schema.Struct({
  webContentsId: Schema.Number,
  host: Schema.String,
  url: Schema.String,
  /**
   * The site whose page tried to go there, or null when the guest had no
   * committed page. The prompt names it so the block is pinned on the page
   * that navigated, not on the agent.
   */
  fromHost: Schema.NullOr(Schema.String),
});
export type DesktopPreviewNavigationBlocked = typeof DesktopPreviewNavigationBlockedSchema.Type;

/**
 * A page on the user's own machine or network was refused because its
 * certificate is not trusted (a dev server's self-made one, usually), so the
 * panel can offer to trust it. Not sent for public sites: there a bad
 * certificate means something is wrong, and nothing offers a way past it.
 */
export const DesktopPreviewCertificateUntrustedSchema = Schema.Struct({
  webContentsId: Schema.Number,
  host: Schema.String,
  url: Schema.String,
  /** As Electron reports it: `sha256/` and the base64 digest. */
  fingerprint: Schema.String,
  /** Chromium's reason, such as `net::ERR_CERT_AUTHORITY_INVALID`. */
  error: Schema.String,
});
export type DesktopPreviewCertificateUntrusted =
  typeof DesktopPreviewCertificateUntrustedSchema.Type;

/**
 * A page asked for a new tab or window: a `target="_blank"` link, a
 * `window.open`, a Cmd-click or middle click, or "Open Link in New Tab" from
 * its menu. The desktop never opens a window for a page; it hands the address
 * here, and the panel opens it as a tab beside the page that asked.
 */
export const DesktopPreviewOpenTabSchema = Schema.Struct({
  /** The page that asked. */
  webContentsId: Schema.Number,
  /** Always http or https; the desktop drops anything else. */
  url: Schema.String,
  /** Opened behind the current tab, as a Cmd-click or middle click asks. */
  background: Schema.Boolean,
});
export type DesktopPreviewOpenTab = typeof DesktopPreviewOpenTabSchema.Type;

/**
 * A sign-in pop-up a page opened, or one that closed. These get a real window
 * outside the panel, so the page can hear back from it; the panel learns of
 * them here, since the page that opened one is waiting on the user.
 */
export const DesktopPreviewPopupSchema = Schema.Struct({
  /** The page that opened it. */
  webContentsId: Schema.Number,
  popupId: Schema.Number,
  /** The address the page asked for: `about:blank` when it sets one later. */
  url: Schema.String,
  open: Schema.Boolean,
});
export type DesktopPreviewPopup = typeof DesktopPreviewPopupSchema.Type;

/**
 * A site the user allowed from a sign-in pop-up's own question. The pop-up has
 * already gone there; the panel records the answer for the page's project, as
 * if it had come from the approval bar.
 */
export const DesktopPreviewSiteAllowedSchema = Schema.Struct({
  /** The page in the panel that opened the pop-up. */
  webContentsId: Schema.Number,
  host: Schema.String,
  /** "Allow All Sites": the project now lets pages and agents visit any site. */
  allowAll: Schema.Boolean,
});
export type DesktopPreviewSiteAllowed = typeof DesktopPreviewSiteAllowedSchema.Type;

/**
 * A private-network certificate the user trusted from a sign-in pop-up's own
 * sheet. The pop-up's request has already proceeded; the panel records the
 * trust for the page's project so future connections reuse it.
 */
export const DesktopPreviewCertificateTrustedSchema = Schema.Struct({
  /** The page in the panel that opened the pop-up. */
  webContentsId: Schema.Number,
  host: Schema.String,
  /** As Electron reports it: `sha256/` and the base64 digest. */
  fingerprint: Schema.String,
});
export type DesktopPreviewCertificateTrusted = typeof DesktopPreviewCertificateTrustedSchema.Type;

/**
 * An HTTP authentication challenge (401 WWW-Authenticate or 407 proxy auth)
 * from an in-app browser page or sign-in pop-up. Credentials are passed straight
 * to Chromium's login callback and are not saved by Threadlines.
 */
export const DesktopPreviewAuthPromptRequestSchema = Schema.Struct({
  requestId: Schema.String,
  /** The requesting preview page or pop-up's WebContents id. */
  webContentsId: Schema.Number,
  /** The panel tab's WebContents id when different from webContentsId (e.g. a pop-up's opener). */
  openerWebContentsId: Schema.optionalKey(Schema.Number),
  url: Schema.String,
  host: Schema.String,
  port: Schema.Number,
  realm: Schema.String,
  scheme: Schema.String,
  isProxy: Schema.Boolean,
  firstAuthAttempt: Schema.Boolean,
});
export type DesktopPreviewAuthPromptRequest = typeof DesktopPreviewAuthPromptRequestSchema.Type;

/** Dismisses a pending HTTP authentication prompt whose page went away or navigated. */
export const DesktopPreviewAuthPromptDismissSchema = Schema.Struct({
  requestId: Schema.String,
});
export type DesktopPreviewAuthPromptDismiss = typeof DesktopPreviewAuthPromptDismissSchema.Type;

export const DesktopPreviewAuthCredentialsSchema = Schema.Struct({
  username: Schema.String,
  password: Schema.String,
});
export type DesktopPreviewAuthCredentials = typeof DesktopPreviewAuthCredentialsSchema.Type;

export const DesktopPreviewAuthPromptResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  credentials: Schema.NullOr(DesktopPreviewAuthCredentialsSchema),
});
export type DesktopPreviewAuthPromptResolutionInput =
  typeof DesktopPreviewAuthPromptResolutionInputSchema.Type;

export const DesktopPreviewPromptablePermissionSchema = Schema.Literals([
  "media",
  "geolocation",
  "fullscreen",
]);
export type DesktopPreviewPromptablePermission =
  typeof DesktopPreviewPromptablePermissionSchema.Type;

/** A loopback-only permission request (camera/mic, location, fullscreen) awaiting user approval. */
export const DesktopPreviewPermissionPromptRequestSchema = Schema.Struct({
  requestId: Schema.String,
  webContentsId: Schema.Number,
  origin: Schema.String,
  permission: DesktopPreviewPromptablePermissionSchema,
  mediaTypes: Schema.optionalKey(Schema.Array(Schema.Literals(["audio", "video"]))),
});
export type DesktopPreviewPermissionPromptRequest =
  typeof DesktopPreviewPermissionPromptRequestSchema.Type;

export const DesktopPreviewPermissionPromptDismissSchema = Schema.Struct({
  requestId: Schema.String,
});
export type DesktopPreviewPermissionPromptDismiss =
  typeof DesktopPreviewPermissionPromptDismissSchema.Type;

export const DesktopPreviewPermissionDecisionSchema = Schema.Literals([
  "allow-once",
  "allow-site",
  "deny",
]);
export type DesktopPreviewPermissionDecision = typeof DesktopPreviewPermissionDecisionSchema.Type;

export const DesktopPreviewPermissionPromptResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  decision: DesktopPreviewPermissionDecisionSchema,
});
export type DesktopPreviewPermissionPromptResolutionInput =
  typeof DesktopPreviewPermissionPromptResolutionInputSchema.Type;

export const DesktopPreviewImportCookiesInputSchema = Schema.Struct({
  partition: Schema.String,
});
export type DesktopPreviewImportCookiesInput = typeof DesktopPreviewImportCookiesInputSchema.Type;

export const DesktopPreviewImportCookiesResultSchema = Schema.Struct({
  cancelled: Schema.Boolean,
  imported: Schema.Number,
  skipped: Schema.Number,
  failed: Schema.Number,
  hosts: Schema.Array(Schema.String),
});
export type DesktopPreviewImportCookiesResult = typeof DesktopPreviewImportCookiesResultSchema.Type;

/**
 * "Sign in with Chrome": the user signs in to the tab's site in their own
 * browser, and that site's cookies are copied into the tab. Started only from
 * the app's own window; no agent tool reaches it.
 */
export const DesktopPreviewChromeSignInStartResultSchema = Schema.Union([
  /** The page is open in the browser, and the user is signing in there. */
  Schema.Struct({
    status: Schema.Literal("waiting"),
    site: Schema.String,
    browserLabel: Schema.String,
  }),
  /** The browser's remote debugging switch is off, or Threadlines may not read its folder. */
  Schema.Struct({
    status: Schema.Literals(["debugging-off", "folder-blocked"]),
    browserId: ChromeBrowserId,
    browserLabel: Schema.String,
  }),
  /** The browser is closed, or the user did not allow the connection. */
  Schema.Struct({
    status: Schema.Literals(["not-running", "not-allowed"]),
    browserLabel: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literals(["no-browser", "unsupported", "cancelled"]) }),
]);
export type DesktopPreviewChromeSignInStartResult =
  typeof DesktopPreviewChromeSignInStartResultSchema.Type;

export const DesktopPreviewChromeSignInFinishInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** The other site the user agreed to copy, after an `other-site` answer. */
  confirmedSite: Schema.optionalKey(Schema.String),
});
export type DesktopPreviewChromeSignInFinishInput =
  typeof DesktopPreviewChromeSignInFinishInputSchema.Type;

export const DesktopPreviewChromeSignInFinishResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("copied"),
    site: Schema.String,
    browserLabel: Schema.String,
    /** Where the tab should go now. */
    url: Schema.String,
    /** Cookies the in-app browser could not take. */
    skipped: Schema.Number,
  }),
  /** The browser is on another site now. Nothing was copied. */
  Schema.Struct({
    status: Schema.Literal("other-site"),
    site: Schema.String,
    expectedSite: Schema.String,
  }),
  /** No cookies for the site, or a page that has none to copy. Still waiting. */
  Schema.Struct({
    status: Schema.Literals(["nothing-to-copy", "unsupported-page"]),
    site: Schema.String,
  }),
  /** The browser closed, the sign-in timed out, or another one replaced it. */
  Schema.Struct({ status: Schema.Literal("ended") }),
]);
export type DesktopPreviewChromeSignInFinishResult =
  typeof DesktopPreviewChromeSignInFinishResultSchema.Type;

/** A page's passkey request failed or is going unanswered in the in-app browser. */
export const DesktopPreviewPasskeyTroubleSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** The host the tab is showing, which a pop-up's request is reported against too. */
  host: Schema.String,
  /** The site "Sign in with Chrome" would open for the tab. */
  site: Schema.String,
  /** False once a request reported as unanswered went through after all. */
  stuck: Schema.Boolean,
});
export type DesktopPreviewPasskeyTrouble = typeof DesktopPreviewPasskeyTroubleSchema.Type;

/**
 * The in-app browser profile a project's tabs run in: the one its
 * environment's projects share, or the project's own (cookies, storage and
 * cache). The desktop names the partition; the renderer only asks for it.
 */
export const DesktopPreviewProfileInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  /** Sign-ins are shared: the environment's shared profile rather than the project's own. */
  shared: Schema.optionalKey(Schema.Boolean),
  /** Private in-memory session for one tab; never saved to disk or profile history. */
  ephemeral: Schema.optionalKey(Schema.Boolean),
  /**
   * The environment runs on another computer whose server carries loopback
   * tunnels: the profile's `localhost` traffic goes there, so the agent's
   * `http://localhost:5173` is its own dev server rather than this machine's.
   */
  loopbackTunnel: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPreviewProfileInput = typeof DesktopPreviewProfileInputSchema.Type;

export const DesktopPreviewStorageUsageSchema = Schema.Struct({
  httpCacheBytes: NonNegativeInt,
  codeCacheBytes: NonNegativeInt,
  siteCacheBytes: NonNegativeInt,
  otherBytes: NonNegativeInt,
  totalBytes: NonNegativeInt,
});
export type DesktopPreviewStorageUsage = typeof DesktopPreviewStorageUsageSchema.Type;

export const DesktopPreviewClearCachesResultSchema = Schema.Struct({
  usage: DesktopPreviewStorageUsageSchema,
  freedBytes: NonNegativeInt,
  failedSessions: NonNegativeInt,
});
export type DesktopPreviewClearCachesResult = typeof DesktopPreviewClearCachesResultSchema.Type;

/** A browser partition, as handed out by `previewProfilePartition`. */
export const DesktopPreviewPartitionSchema = Schema.Struct({
  partition: Schema.String,
});
export type DesktopPreviewPartition = typeof DesktopPreviewPartitionSchema.Type;

/**
 * Where a project's tabs run: the partition, and the scope its pages carry so
 * the desktop knows their project inside a shared one (set on the <webview>
 * under `PREVIEW_PROFILE_SCOPE_PREFERENCE`).
 */
export const DesktopPreviewProfileAssignmentSchema = Schema.Struct({
  partition: Schema.String,
  scope: Schema.String,
});
export type DesktopPreviewProfileAssignment = typeof DesktopPreviewProfileAssignmentSchema.Type;

/** A browser profile, as remembered by the desktop. */
export const DesktopPreviewProfileSchema = Schema.Struct({
  partition: Schema.String,
  environmentId: EnvironmentId,
  /** The project whose own profile this is; absent for an environment's shared one. */
  projectId: Schema.optionalKey(ProjectId),
  /** When a tab last asked for this profile. */
  lastUsedAt: IsoDateTime,
});
export type DesktopPreviewProfile = typeof DesktopPreviewProfileSchema.Type;

/**
 * Human input reached a guest page, so agent-owned cleanup must yield to the user.
 * `input` says which kind: only a pointer press can show the user chose the page
 * over the app, since keys and wheel turns reach it only once it already has focus.
 */
export const DesktopPreviewUserControlSchema = Schema.Struct({
  webContentsId: Schema.Number,
  input: Schema.Literals(["pointer", "keyboard", "wheel"]),
});
export type DesktopPreviewUserControl = typeof DesktopPreviewUserControlSchema.Type;

export const DesktopPreviewEvaluateInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  expression: Schema.String,
});
export type DesktopPreviewEvaluateInput = typeof DesktopPreviewEvaluateInputSchema.Type;

/** A browser gesture forwarded from the desktop process; see
 *  onPreviewBrowserCommand. */
export type DesktopPreviewBrowserCommand =
  | "back"
  | "forward"
  | "find"
  | "address"
  | "reload"
  | "hard-reload"
  | "close-tab"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset";

export const DesktopPreviewConsoleEntrySchema = Schema.Struct({
  level: Schema.String,
  text: Schema.String,
  at: Schema.String,
});
export type DesktopPreviewConsoleEntry = typeof DesktopPreviewConsoleEntrySchema.Type;

export const DesktopPreviewNetworkFailureSchema = Schema.Struct({
  url: Schema.String,
  status: Schema.NullOr(Schema.Number),
  errorText: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type DesktopPreviewNetworkFailure = typeof DesktopPreviewNetworkFailureSchema.Type;

export const DesktopPreviewFlowEventKindSchema = Schema.Literals([
  "click",
  "input",
  "submit",
  "navigate",
]);
export type DesktopPreviewFlowEventKind = typeof DesktopPreviewFlowEventKindSchema.Type;

export const DesktopPreviewFlowEventSchema = Schema.Struct({
  atMs: Schema.Number,
  kind: DesktopPreviewFlowEventKindSchema,
  url: Schema.String,
  selector: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  /** Redacted summary for inputs ("<N chars>", "[redacted]", "checked"); never raw secret input. */
  valueSummary: Schema.optionalKey(Schema.String),
});
export type DesktopPreviewFlowEvent = typeof DesktopPreviewFlowEventSchema.Type;

export const DesktopPreviewFlowRecordingResultSchema = Schema.Struct({
  startedAt: Schema.String,
  durationMs: Schema.Number,
  initialUrl: Schema.String,
  events: Schema.Array(DesktopPreviewFlowEventSchema),
  consoleErrors: Schema.Array(DesktopPreviewConsoleEntrySchema),
  networkFailures: Schema.Array(DesktopPreviewNetworkFailureSchema),
  truncated: Schema.Boolean,
});
export type DesktopPreviewFlowRecordingResult = typeof DesktopPreviewFlowRecordingResultSchema.Type;

/**
 * An element the agent can address, taken from the accessibility tree.
 *
 * `ref` is a backend node id: stable for the life of the document, and handed
 * back verbatim to act on the element. Targeting by ref rather than by a
 * selector string means there is nothing to parse and nothing ambiguous -- the
 * agent acts on something it was actually shown.
 */
export const DesktopPreviewElementSchema = Schema.Struct({
  ref: Schema.Number,
  role: Schema.String,
  name: Schema.String,
  value: Schema.NullOr(Schema.String),
  disabled: Schema.Boolean,
});
export type DesktopPreviewElement = typeof DesktopPreviewElementSchema.Type;

/**
 * How the user points at the page.
 *
 * "element" is one thing under the cursor. "region" is a dragged rectangle, for
 * when the thing worth talking about is a row of cards or a whole section
 * rather than any single node -- describing that one element at a time is the
 * work the rectangle exists to avoid.
 */
export const DesktopPreviewPickModeSchema = Schema.Literals(["element", "region"]);
export type DesktopPreviewPickMode = typeof DesktopPreviewPickModeSchema.Type;

export const DesktopPreviewPickInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** The app's resolved theme; the pick cursor is drawn to match it. */
  colorScheme: Schema.Literals(["light", "dark"]),
  mode: DesktopPreviewPickModeSchema,
});
export type DesktopPreviewPickInput = typeof DesktopPreviewPickInputSchema.Type;

/**
 * Marking up the page rather than pointing at it.
 *
 * "draw" leaves ink, "erase" takes a stroke back off, "idle" leaves the marks
 * alone but gives the pointer back to the page, and null clears the lot. The
 * marks are never reported anywhere: they exist so a screenshot can carry them,
 * which is why turning the mode off is also how you start over.
 */
export const DesktopPreviewAnnotationModeSchema = Schema.Literals(["draw", "erase", "idle"]);
export type DesktopPreviewAnnotationMode = typeof DesktopPreviewAnnotationModeSchema.Type;

export const DesktopPreviewAnnotateInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  mode: Schema.NullOr(DesktopPreviewAnnotationModeSchema),
});
export type DesktopPreviewAnnotateInput = typeof DesktopPreviewAnnotateInputSchema.Type;

/**
 * Where an agent's action landed on the page.
 *
 * Reported because an agent driving a browser the user is watching should be
 * visible doing it. The coordinates are already computed to dispatch the event;
 * throwing them away and then inventing a way to find them again would be the
 * long road to the same place.
 */
export const DesktopPreviewPointSchema = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
});
export type DesktopPreviewPoint = typeof DesktopPreviewPointSchema.Type;

export const DesktopPreviewContainerStepSchema = Schema.Struct({
  kind: Schema.Literals(["frame", "shadow"]),
  selector: Schema.String,
});
export type DesktopPreviewContainerStep = typeof DesktopPreviewContainerStepSchema.Type;

export const DesktopPreviewFrameworkHintSchema = Schema.Struct({
  name: Schema.Literals(["react", "vue", "svelte"]),
  component: Schema.String,
  source: Schema.optionalKey(Schema.NullOr(Schema.String)),
  provenance: Schema.Literal("dev-metadata"),
});
export type DesktopPreviewFrameworkHint = typeof DesktopPreviewFrameworkHintSchema.Type;

export const DesktopPreviewRevealInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  selector: Schema.String,
  containerPath: Schema.optionalKey(Schema.Array(DesktopPreviewContainerStepSchema)),
});
export type DesktopPreviewRevealInput = typeof DesktopPreviewRevealInputSchema.Type;

export const DesktopPreviewClickInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  target: PreviewAutomationTargetSchema,
  doubleClick: Schema.optionalKey(Schema.Boolean),
  /** The tab's controlEpoch when the action began; mouse release aborts if it moves. */
  controlEpoch: Schema.optionalKey(Schema.Number),
});
export type DesktopPreviewClickInput = typeof DesktopPreviewClickInputSchema.Type;

export const DesktopPreviewMoveInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  target: PreviewAutomationTargetSchema,
});
export type DesktopPreviewMoveInput = typeof DesktopPreviewMoveInputSchema.Type;

export const DesktopPreviewDragInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  from: PreviewAutomationTargetSchema,
  to: PreviewAutomationTargetSchema,
  /** The tab's controlEpoch when the action began; drag aborts if it moves. */
  controlEpoch: Schema.optionalKey(Schema.Number),
});
export type DesktopPreviewDragInput = typeof DesktopPreviewDragInputSchema.Type;

/** Both ends of a drag, so the UI can replay the gesture rather than the result. */
export const DesktopPreviewDragResultSchema = Schema.Struct({
  from: DesktopPreviewPointSchema,
  to: DesktopPreviewPointSchema,
});
export type DesktopPreviewDragResult = typeof DesktopPreviewDragResultSchema.Type;

/**
 * Text for the element that has focus inside the page. The caller clicks the
 * field first, and gives the page the keyboard while this runs: Chromium sends
 * a guest's keystrokes to whatever holds focus in the window, so the main
 * process refuses them unless the page does.
 */
export const DesktopPreviewTypeInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** The tab's controlEpoch when the action began; the keys stop if it moves. */
  controlEpoch: Schema.optionalKey(Schema.Number),
  text: Schema.String,
  /** Replace what is already in the field rather than appending to it. */
  clear: Schema.optional(Schema.Boolean),
  /** Press Enter after inserting the text. */
  submit: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPreviewTypeInput = typeof DesktopPreviewTypeInputSchema.Type;

export const DesktopPreviewPressInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** The tab's controlEpoch when the action began; the keys stop if it moves. */
  controlEpoch: Schema.optionalKey(Schema.Number),
  key: Schema.String,
  modifiers: Schema.optionalKey(Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"]))),
});
export type DesktopPreviewPressInput = typeof DesktopPreviewPressInputSchema.Type;

export const DesktopPreviewScrollInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  deltaX: Schema.optionalKey(Schema.Number),
  deltaY: Schema.optionalKey(Schema.Number),
  target: Schema.optionalKey(PreviewAutomationTargetSchema),
});
export type DesktopPreviewScrollInput = typeof DesktopPreviewScrollInputSchema.Type;

export const DesktopPreviewWaitForInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  target: Schema.optionalKey(PreviewAutomationTargetSchema),
  text: Schema.optionalKey(Schema.String),
  urlContains: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(Schema.Number),
});
export type DesktopPreviewWaitForInput = typeof DesktopPreviewWaitForInputSchema.Type;

export const DesktopPreviewStatusSchema = Schema.Struct({
  webContentsId: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  loading: Schema.Boolean,
  attached: Schema.Boolean,
  /** Increments whenever human input reaches this guest tab. */
  controlEpoch: Schema.Finite,
  /** Console output since the page last navigated, oldest first. */
  console: Schema.Array(DesktopPreviewConsoleEntrySchema),
  /** Requests that failed or returned >= 400 since the page last navigated. */
  networkFailures: Schema.Array(DesktopPreviewNetworkFailureSchema),
  /** Recent intercepted JavaScript dialogs, oldest first, non-consuming. */
  dialogs: Schema.optionalKey(Schema.Array(DesktopPreviewDialogEventSchema)),
});
export type DesktopPreviewStatus = typeof DesktopPreviewStatusSchema.Type;

export const DesktopPreviewViewportInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /** null clears the override and lets the page size itself to the element. */
  width: Schema.NullOr(Schema.Number),
  height: Schema.NullOr(Schema.Number),
  /** True enables mobile viewport metrics and touch emulation. */
  mobile: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPreviewViewportInput = typeof DesktopPreviewViewportInputSchema.Type;

export const DesktopPreviewSnapshotInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  selector: Schema.optionalKey(Schema.String),
  ref: Schema.optionalKey(Schema.String),
  maxChars: Schema.optionalKey(Schema.Number),
});
export type DesktopPreviewSnapshotInput = typeof DesktopPreviewSnapshotInputSchema.Type;

export const DesktopPreviewHistoryInfoSchema = Schema.Struct({
  backUrl: Schema.NullOr(Schema.String),
  forwardUrl: Schema.NullOr(Schema.String),
});
export type DesktopPreviewHistoryInfo = typeof DesktopPreviewHistoryInfoSchema.Type;

export const DesktopPreviewHistoryNavigateInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  action: Schema.Literals(["back", "forward", "reload"]),
  /** Expected destination URL for back/forward to prevent TOCTOU approval races. */
  expectedUrl: Schema.optionalKey(Schema.String),
  ignoreCache: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPreviewHistoryNavigateInput =
  typeof DesktopPreviewHistoryNavigateInputSchema.Type;

export const DesktopPreviewSelectInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  target: PreviewAutomationTargetSchema,
  values: Schema.Array(Schema.String),
  controlEpoch: Schema.optionalKey(Schema.Number),
});
export type DesktopPreviewSelectInput = typeof DesktopPreviewSelectInputSchema.Type;

export const DesktopPreviewUploadInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  target: PreviewAutomationTargetSchema,
  files: Schema.Array(Schema.String),
  controlEpoch: Schema.optionalKey(Schema.Number),
});
export type DesktopPreviewUploadInput = typeof DesktopPreviewUploadInputSchema.Type;

export const DesktopPreviewNetworkRequestSchema = Schema.Struct({
  requestId: Schema.String,
  method: Schema.String,
  url: Schema.String,
  resourceType: Schema.String,
  status: Schema.NullOr(Schema.Number),
  statusText: Schema.NullOr(Schema.String),
  mimeType: Schema.NullOr(Schema.String),
  durationMs: Schema.NullOr(Schema.Number),
  encodedBytes: Schema.NullOr(Schema.Number),
  errorText: Schema.NullOr(Schema.String),
  at: Schema.String,
  bodyAvailable: Schema.Boolean,
});
export type DesktopPreviewNetworkRequest = typeof DesktopPreviewNetworkRequestSchema.Type;

export const DesktopPreviewDiagnosticsSchema = Schema.Struct({
  attached: Schema.Boolean,
  capturingBodies: Schema.Boolean,
  console: Schema.Array(DesktopPreviewConsoleEntrySchema),
  requests: Schema.Array(DesktopPreviewNetworkRequestSchema),
});
export type DesktopPreviewDiagnostics = typeof DesktopPreviewDiagnosticsSchema.Type;

export const DesktopPreviewDiagnosticsControlInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  action: Schema.Literals(["clear", "clear-console", "enable-bodies", "disable-bodies"]),
});
export type DesktopPreviewDiagnosticsControlInput =
  typeof DesktopPreviewDiagnosticsControlInputSchema.Type;

export const DesktopPreviewNetworkBodyInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  requestId: Schema.String,
});
export type DesktopPreviewNetworkBodyInput = typeof DesktopPreviewNetworkBodyInputSchema.Type;

export const DesktopPreviewNetworkBodyResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    body: Schema.String,
    truncated: Schema.Boolean,
    mimeType: Schema.NullOr(Schema.String),
    bytes: Schema.Number,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    reason: Schema.String,
  }),
]);
export type DesktopPreviewNetworkBodyResult = typeof DesktopPreviewNetworkBodyResultSchema.Type;

export const DesktopPreviewColorSchemeInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  colorScheme: Schema.Literals(["light", "dark"]),
});
export type DesktopPreviewColorSchemeInput = typeof DesktopPreviewColorSchemeInputSchema.Type;

/**
 * How a page runs.
 *
 * - `working`: as `active`, and painted even while the window is hidden. For a
 *   page an agent is using: on Windows a window closed to the tray stops
 *   drawing its pages, and a page that is not drawn cannot be captured.
 * - `active`: normally, focus emulated (see the desktop's attach).
 * - `background`: without focus emulation, so Chromium slows a hidden page as
 *   it would a background tab. Focus emulation counts as being captured, and
 *   a captured page is never slowed.
 * - `frozen`: not at all -- no timers, no script, no painting -- while kept in
 *   memory exactly as it was.
 *
 * Only pages nobody can see leave `active`: the panel steps down tabs that sit
 * hidden and idle, and makes them active before anything touches them. Pages
 * an agent picks up are `working` until it has left them alone for a while.
 */
export const DesktopPreviewLifecycleState = Schema.Literals([
  "working",
  "active",
  "background",
  "frozen",
]);
export type DesktopPreviewLifecycleState = typeof DesktopPreviewLifecycleState.Type;

export const DesktopPreviewLifecycleInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  state: DesktopPreviewLifecycleState,
});
export type DesktopPreviewLifecycleInput = typeof DesktopPreviewLifecycleInputSchema.Type;

/**
 * Memory held by the browser's page processes. Per process rather than per
 * tab: Chromium may put several tabs in one process, and its memory cannot be
 * split between them honestly.
 */
export const DesktopPreviewMemorySchema = Schema.Struct({
  processes: Schema.Array(
    Schema.Struct({
      pid: Schema.Number,
      /** Resident memory, in kilobytes. */
      workingSetKb: Schema.Number,
      webContentsIds: Schema.Array(Schema.Number),
    }),
  ),
  /** Current desktop lifecycle state of each live webview, when known. */
  lifecycles: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        webContentsId: Schema.Number,
        state: DesktopPreviewLifecycleState,
      }),
    ),
  ),
});
export type DesktopPreviewMemory = typeof DesktopPreviewMemorySchema.Type;

export const DesktopPreviewScreenshotInputSchema = Schema.Struct({
  webContentsId: Schema.Number,
  /**
   * Sized for a model rather than a person: the page's CSS pixels instead of
   * the display's, re-encoded (JPEG, then fewer pixels) until it fits what a
   * conversation can carry. Without it the capture is a full-resolution PNG,
   * as the user's own screenshots and annotations want.
   */
  forAgent: Schema.optionalKey(Schema.Boolean),
  /**
   * An agent's picture may be a JPEG. Only when the server advertises
   * `browserScreenshotTypes`: an older one labels every screenshot PNG, and a
   * model refuses a JPEG called a PNG. Without it the picture stays PNG and
   * loses pixels instead when it is too big.
   */
  jpeg: Schema.optionalKey(Schema.Boolean),
  /** Capture the full scrollable page via bounded capturePage scroll stitching. */
  fullPage: Schema.optionalKey(Schema.Boolean),
  /** Crop the screenshot to one target element scrolled into view. */
  target: Schema.optionalKey(PreviewAutomationTargetSchema),
});
export type DesktopPreviewScreenshotInput = typeof DesktopPreviewScreenshotInputSchema.Type;

export const DesktopPreviewScreenshotSchema = Schema.Struct({
  /** PNG, or JPEG for an agent's picture that would not fit as PNG. */
  dataUrl: Schema.String,
  /** The captured region's size in CSS pixels. */
  width: Schema.Number,
  height: Schema.Number,
  /** Image pixels per CSS pixel, set only when an agent's picture was shrunk to fit. */
  scale: Schema.optionalKey(Schema.Number),
  /** Top-left CSS pixel origin of a cropped screenshot inside `coordinateSpace`. */
  originX: Schema.optionalKey(Schema.Number),
  originY: Schema.optionalKey(Schema.Number),
  /** Whether image coordinates map to the current viewport or the full scrollable document. */
  coordinateSpace: Schema.optionalKey(Schema.Literals(["viewport", "document"])),
});
export type DesktopPreviewScreenshot = typeof DesktopPreviewScreenshotSchema.Type;

/**
 * The desktop asking the window to carry a browser page's connection to
 * another computer's `localhost`.
 *
 * The desktop runs a small proxy for each such computer, and every connection
 * a page makes to a loopback address arrives there. It cannot reach the other
 * computer itself (the window holds that connection), so each one becomes a
 * tunnel the window opens on the environment's server:
 *
 * - `open`: a page connected to `host:port`; answer `opened` or `closed`.
 * - `write`: bytes from the page, in order; answer `written` once the server took them.
 * - `end`: the page finished sending; answer `finished` once the server has
 *   written everything before it and passed the end on.
 * - `credit`: the desktop handed this many bytes of `data` to the page.
 * - `close`: the page went; drop the tunnel.
 */
export type DesktopPreviewTunnelRequest =
  | {
      readonly type: "open";
      readonly tunnelId: string;
      readonly environmentId: EnvironmentId;
      readonly host: string;
      readonly port: number;
    }
  | { readonly type: "write"; readonly tunnelId: string; readonly data: Uint8Array }
  | { readonly type: "end"; readonly tunnelId: string }
  | { readonly type: "credit"; readonly tunnelId: string; readonly bytes: number }
  | { readonly type: "close"; readonly tunnelId: string };

/**
 * The window's side of a tunnel. `closed` is final: with `error`, a sentence
 * for whoever is looking at the page about why it could not connect.
 */
export type DesktopPreviewTunnelReply =
  | { readonly type: "opened"; readonly tunnelId: string }
  | { readonly type: "data"; readonly tunnelId: string; readonly data: Uint8Array }
  | { readonly type: "end"; readonly tunnelId: string }
  | { readonly type: "written"; readonly tunnelId: string; readonly bytes: number }
  | { readonly type: "finished"; readonly tunnelId: string }
  | { readonly type: "closed"; readonly tunnelId: string; readonly error?: string };

export interface DesktopPreviewTunnelService {
  readonly send: (reply: DesktopPreviewTunnelReply) => void;
  readonly stop: () => void;
}

/**
 * An element the user pointed at in the preview.
 *
 * Described rather than referenced: a backend node id is only valid for the
 * document that produced it, so handing one to an agent that will act minutes
 * later, possibly after a reload, would be a dangling pointer. Role and name
 * are what the agent looks elements up by anyway.
 */
export const DesktopPreviewPickedElementSchema = Schema.Struct({
  tagName: Schema.String,
  /** Accessible role and name, matching how snapshot elements are identified. */
  role: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
  /** A CSS path good enough to find the element again by hand. */
  selector: Schema.String,
  text: Schema.NullOr(Schema.String),
  /** What the user said about it while picking; the reason the element matters. */
  note: Schema.NullOr(Schema.String),
  /**
   * Style tweaks made on the page while annotating, as before-and-after pairs.
   * A proposal, not an edit: the page is a scratch pad and nothing here has
   * touched the source.
   */
  styleChanges: Schema.Array(
    Schema.Struct({
      property: Schema.String,
      from: Schema.String,
      to: Schema.String,
    }),
  ),
  rect: Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
  }),
  url: Schema.String,
  className: Schema.optionalKey(Schema.NullOr(Schema.String)),
  testId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  computedStyles: Schema.optionalKey(
    Schema.Array(Schema.Struct({ property: Schema.String, value: Schema.String })),
  ),
  framework: Schema.optionalKey(Schema.NullOr(DesktopPreviewFrameworkHintSchema)),
  frameUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  containerPath: Schema.optionalKey(Schema.Array(DesktopPreviewContainerStepSchema)),
});
export type DesktopPreviewPickedElement = typeof DesktopPreviewPickedElementSchema.Type;

/**
 * A drawing, once the user has said what it is about.
 *
 * Two kinds of evidence from one gesture, because circling something says both
 * how it looks and which thing it is: the caller photographs the page with the
 * ink still on it, and these are the elements the strokes went round, so the
 * agent can find them in the source rather than only look at them.
 */
export const DesktopPreviewDrawingSchema = Schema.Struct({
  note: Schema.NullOr(Schema.String),
  elements: Schema.Array(DesktopPreviewPickedElementSchema),
});
export type DesktopPreviewDrawing = typeof DesktopPreviewDrawingSchema.Type;

export const DesktopPreviewSnapshotSchema = Schema.Struct({
  ...DesktopPreviewStatusSchema.fields,
  /** The page as an aria tree: roles, names, text and a ref on everything. */
  page: Schema.String,
  truncated: Schema.optionalKey(Schema.Boolean),
});
export type DesktopPreviewSnapshot = typeof DesktopPreviewSnapshotSchema.Type;

export const DesktopCaptureScreenshotInputSchema = Schema.Struct({
  mode: DesktopCaptureScreenshotModeSchema,
});
export type DesktopCaptureScreenshotInput = typeof DesktopCaptureScreenshotInputSchema.Type;

export const DesktopCapturedScreenshotSchema = Schema.Struct({
  name: Schema.String,
  mimeType: Schema.Literal("image/png"),
  sizeBytes: Schema.Number,
  dataUrl: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
  capturedAt: Schema.String,
  source: DesktopCapturedScreenshotSourceSchema,
});
export type DesktopCapturedScreenshot = typeof DesktopCapturedScreenshotSchema.Type;

export const DesktopCaptureScreenshotResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("captured"),
    image: DesktopCapturedScreenshotSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("cancelled"),
    message: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("unsupported"),
    message: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    message: Schema.String,
  }),
]);
export type DesktopCaptureScreenshotResult = typeof DesktopCaptureScreenshotResultSchema.Type;

export interface DesktopEnvironmentBootstrap {
  label: string;
  httpBaseUrl: string | null;
  wsBaseUrl: string | null;
  bootstrapToken?: string;
}

export const DesktopEnvironmentBootstrapSchema = Schema.Struct({
  label: Schema.String,
  httpBaseUrl: Schema.NullOr(Schema.String),
  wsBaseUrl: Schema.NullOr(Schema.String),
  bootstrapToken: Schema.optionalKey(Schema.String),
});

export const DesktopSshEnvironmentTargetSchema = Schema.Struct({
  alias: Schema.String,
  hostname: Schema.String,
  username: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
});
export type DesktopSshEnvironmentTarget = typeof DesktopSshEnvironmentTargetSchema.Type;

export type DesktopSshHostSource = "ssh-config" | "known-hosts";
export const DesktopSshHostSourceSchema = Schema.Literals(["ssh-config", "known-hosts"]);

export interface DesktopDiscoveredSshHost extends DesktopSshEnvironmentTarget {
  source: DesktopSshHostSource;
}

export const DesktopDiscoveredSshHostSchema = Schema.Struct({
  alias: Schema.String,
  hostname: Schema.String,
  username: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  source: DesktopSshHostSourceSchema,
});

export interface DesktopSshEnvironmentBootstrap {
  target: DesktopSshEnvironmentTarget;
  httpBaseUrl: string;
  wsBaseUrl: string;
  pairingToken: string | null;
  remotePort?: number;
  remoteServerKind?: "external" | "managed";
}

export const DesktopSshEnvironmentBootstrapSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  pairingToken: Schema.NullOr(Schema.String),
  remotePort: Schema.optionalKey(Schema.Number),
  remoteServerKind: Schema.optionalKey(Schema.Literals(["external", "managed"])),
});

/**
 * What came of opening the SSH tunnel again to a Threadlines already running
 * there. "unreachable" and "server-stopped" can clear up on their own, so the
 * app tries again later; "sign-in-needed" and "failed" take the user.
 */
export const DesktopSshResumeResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    environment: DesktopSshEnvironmentBootstrapSchema,
  }),
  Schema.Struct({
    status: Schema.Literals(["unreachable", "server-stopped", "sign-in-needed", "failed"]),
    message: Schema.String,
  }),
]);
export type DesktopSshResumeResult = typeof DesktopSshResumeResultSchema.Type;

export interface DesktopSshPasswordPromptRequest {
  requestId: string;
  destination: string;
  username: string | null;
  prompt: string;
  expiresAt: string;
}

export const DesktopSshPasswordPromptRequestSchema = Schema.Struct({
  requestId: Schema.String,
  destination: Schema.String,
  username: Schema.NullOr(Schema.String),
  prompt: Schema.String,
  expiresAt: Schema.String,
});

export const DesktopSshPasswordPromptCancelledType = "ssh-password-prompt-cancelled" as const;

export const DesktopSshPasswordPromptCancelledResultSchema = Schema.Struct({
  type: Schema.Literal(DesktopSshPasswordPromptCancelledType),
  message: Schema.String,
});

export const DesktopSshEnvironmentEnsureOptionsSchema = Schema.Struct({
  issuePairingToken: Schema.optionalKey(Schema.Boolean),
});

export const DesktopSshEnvironmentEnsureInputSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  options: Schema.optionalKey(DesktopSshEnvironmentEnsureOptionsSchema),
});

export const DesktopSshEnvironmentEnsureResultSchema = Schema.Union([
  DesktopSshEnvironmentBootstrapSchema,
  DesktopSshPasswordPromptCancelledResultSchema,
]);

export const DesktopSshHttpBaseUrlInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
});

export const DesktopSshBearerRequestInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  bearerToken: Schema.String,
});

export const DesktopSshBearerBootstrapInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  credential: Schema.String,
});

export const DesktopSshPasswordPromptResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  password: Schema.NullOr(Schema.String),
});

/** A computer saved through an old (v1) phone link: one shared relay session. */
export const PersistedRelayLinkV1Schema = Schema.Struct({
  relayOrigin: Schema.String,
  sessionId: Schema.String,
});
export type PersistedRelayLinkV1 = typeof PersistedRelayLinkV1Schema.Type;

/**
 * A computer saved through "Connect a device" (relay v2). The device secret
 * lives in the saved-environment secret store; `pendingRequest` is present
 * until the host allows (or refuses) this device, so a restart can resume
 * waiting. `requestSecret` only lets this client poll or cancel its own
 * request.
 */
/**
 * A computer joined with "Connect a device". `hostPublicKey` is the host's
 * end-to-end key, pinned at pairing (from the QR code, or from the code join
 * once its numbers were compared); connections are only made to whoever holds
 * it. `directRoutes` are the host's own addresses for skipping the relay.
 */
export const PersistedRelayLinkV2Schema = Schema.Struct({
  version: Schema.Literal(2),
  relayOrigin: Schema.String,
  hostId: Schema.String,
  deviceId: Schema.String,
  hostPublicKey: Schema.optionalKey(Schema.String),
  directRoutes: Schema.optionalKey(Schema.Array(Schema.String)),
  pendingRequest: Schema.optionalKey(
    Schema.Struct({
      requestId: Schema.String,
      requestSecret: Schema.String,
      expiresAt: Schema.String,
      /** Code joins: kept secret until the host's nonce arrives. */
      deviceNonce: Schema.optionalKey(Schema.String),
      /** Frozen when first received; a different one later aborts the join. */
      hostNonce: Schema.optionalKey(Schema.String),
      matchNumber: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type PersistedRelayLinkV2 = typeof PersistedRelayLinkV2Schema.Type;

export const PersistedSavedEnvironmentRecordSchema = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  wsBaseUrl: Schema.String,
  httpBaseUrl: Schema.String,
  createdAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  desktopSsh: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
  relay: Schema.optionalKey(Schema.Union([PersistedRelayLinkV2Schema, PersistedRelayLinkV1Schema])),
  /** The user disconnected it: this app leaves it alone until they connect it again. */
  disconnectedByUser: Schema.optionalKey(Schema.Boolean),
});
export type PersistedSavedEnvironmentRecord = typeof PersistedSavedEnvironmentRecordSchema.Type;

export type DesktopServerExposureMode = "local-only" | "network-accessible";

export const DesktopServerExposureModeSchema = Schema.Literals([
  "local-only",
  "network-accessible",
]);

export interface DesktopServerExposureState {
  mode: DesktopServerExposureMode;
  endpointUrl: string | null;
  advertisedHost: string | null;
  tailscaleServeEnabled: boolean;
  tailscaleServePort: number;
}

export const DesktopServerExposureStateSchema = Schema.Struct({
  mode: DesktopServerExposureModeSchema,
  endpointUrl: Schema.NullOr(Schema.String),
  advertisedHost: Schema.NullOr(Schema.String),
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: Schema.Number,
});

export interface PickFolderOptions {
  initialPath?: string | null;
}

export const PickFolderOptionsSchema = Schema.Struct({
  initialPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export interface DesktopBridge {
  getAppBranding: () => DesktopAppBranding | null;
  /** Present in desktop builds that can identify the isolated marketing capture runtime. */
  isMarketingCaptureMode?: () => boolean;
  getLocalEnvironmentBootstrap: () => DesktopEnvironmentBootstrap | null;
  /**
   * The app version that ran on this computer before this one, kept outside
   * the page (whose storage moves with the backend's port); null on a first
   * run. "What's new" lists the nightlies after it.
   */
  getPreviousAppVersion?: () => string | null;
  /**
   * True for the first window that asks, once per launch, when this launch
   * is the first of a version newer than any this computer ran before: the
   * one time "What's new" announces it.
   */
  claimUpdateNotice?: () => Promise<boolean>;
  getClientSettings: () => Promise<ClientSettings | null>;
  /**
   * Stores the settings in the patch over what is stored now, one save at a
   * time across every window, and returns the stored settings.
   */
  updateClientSettings: (patch: ClientSettingsPatch) => Promise<ClientSettings>;
  /** Calls the listener with the stored settings after each save, from any window. */
  onClientSettingsChanged: (listener: (settings: ClientSettings) => void) => () => void;
  getSavedEnvironmentRegistry: () => Promise<readonly PersistedSavedEnvironmentRecord[]>;
  setSavedEnvironmentRegistry: (
    records: readonly PersistedSavedEnvironmentRecord[],
  ) => Promise<void>;
  getSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<string | null>;
  setSavedEnvironmentSecret: (environmentId: EnvironmentId, secret: string) => Promise<boolean>;
  removeSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<void>;
  discoverSshHosts: () => Promise<readonly DesktopDiscoveredSshHost[]>;
  ensureSshEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: { issuePairingToken?: boolean },
  ) => Promise<DesktopSshEnvironmentBootstrap>;
  resumeSshEnvironment: (target: DesktopSshEnvironmentTarget) => Promise<DesktopSshResumeResult>;
  disconnectSshEnvironment: (target: DesktopSshEnvironmentTarget) => Promise<void>;
  fetchSshEnvironmentDescriptor: (httpBaseUrl: string) => Promise<ExecutionEnvironmentDescriptor>;
  bootstrapSshBearerSession: (
    httpBaseUrl: string,
    credential: string,
  ) => Promise<AuthBearerBootstrapResult>;
  fetchSshSessionState: (httpBaseUrl: string, bearerToken: string) => Promise<AuthSessionState>;
  issueSshWebSocketToken: (
    httpBaseUrl: string,
    bearerToken: string,
  ) => Promise<AuthWebSocketTokenResult>;
  onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => () => void;
  resolveSshPasswordPrompt: (requestId: string, password: string | null) => Promise<void>;
  getServerExposureState: () => Promise<DesktopServerExposureState>;
  setServerExposureMode: (mode: DesktopServerExposureMode) => Promise<DesktopServerExposureState>;
  setTailscaleServeEnabled: (input: {
    readonly enabled: boolean;
    readonly port?: number;
  }) => Promise<DesktopServerExposureState>;
  getAdvertisedEndpoints: () => Promise<readonly AdvertisedEndpoint[]>;
  /** Background running for scheduled tasks; absent in a desktop app that predates it. */
  getBackgroundOptions?: () => Promise<DesktopBackgroundOptions>;
  setBackgroundOptions?: (
    patch: DesktopBackgroundOptionsPatch,
  ) => Promise<DesktopBackgroundOptions>;
  /** Commands that run while the app is open; absent in a desktop app that predates them. */
  getLaunchScripts?: () => Promise<readonly DesktopLaunchScript[]>;
  saveLaunchScript?: (input: DesktopLaunchScriptInput) => Promise<readonly DesktopLaunchScript[]>;
  removeLaunchScript?: (id: string) => Promise<readonly DesktopLaunchScript[]>;
  onLaunchScriptsChanged?: (
    listener: (scripts: readonly DesktopLaunchScript[]) => void,
  ) => () => void;
  /** The `threadlines` command on PATH; absent in a desktop app that predates it. */
  getCliCommandStatus?: () => Promise<DesktopCliCommandStatus>;
  installCliCommand?: () => Promise<DesktopCliCommandResult>;
  removeCliCommand?: () => Promise<DesktopCliCommandResult>;
  /**
   * True once after an update retired this desktop's old (v1) phone link,
   * until dismissed. Phones paired that way need "Connect a device" again.
   */
  getRetiredPhoneLinkNotice: () => Promise<boolean>;
  dismissRetiredPhoneLinkNotice: () => Promise<void>;
  pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
  confirm: (message: string) => Promise<boolean>;
  captureScreenshot?: (
    input: DesktopCaptureScreenshotInput,
  ) => Promise<DesktopCaptureScreenshotResult>;
  previewAttach?: (input: DesktopPreviewAttachInput) => Promise<DesktopPreviewStatus>;
  previewDetach?: (input: DesktopPreviewTarget) => Promise<void>;
  previewStatus?: (input: DesktopPreviewTarget) => Promise<DesktopPreviewStatus>;
  previewEvaluate?: (input: DesktopPreviewEvaluateInput) => Promise<unknown>;
  previewSnapshot?: (input: DesktopPreviewSnapshotInput) => Promise<DesktopPreviewSnapshot>;
  previewHistoryInfo?: (input: DesktopPreviewTarget) => Promise<DesktopPreviewHistoryInfo>;
  previewHistoryNavigate?: (input: DesktopPreviewHistoryNavigateInput) => Promise<void>;
  previewSelect?: (input: DesktopPreviewSelectInput) => Promise<void>;
  previewUpload?: (input: DesktopPreviewUploadInput) => Promise<void>;
  previewDiagnostics?: (input: DesktopPreviewTarget) => Promise<DesktopPreviewDiagnostics>;
  previewDiagnosticsControl?: (input: DesktopPreviewDiagnosticsControlInput) => Promise<void>;
  previewNetworkBody?: (
    input: DesktopPreviewNetworkBodyInput,
  ) => Promise<DesktopPreviewNetworkBodyResult>;
  /** Resolve with the point the input landed on, so the UI can show it. */
  previewClick?: (input: DesktopPreviewClickInput) => Promise<DesktopPreviewPoint>;
  previewMove?: (input: DesktopPreviewMoveInput) => Promise<DesktopPreviewPoint>;
  previewDrag?: (input: DesktopPreviewDragInput) => Promise<DesktopPreviewDragResult>;
  /** Keyboard input; see `DesktopPreviewTypeInputSchema` for who must hold focus. */
  previewType?: (input: DesktopPreviewTypeInput) => Promise<void>;
  previewPress?: (input: DesktopPreviewPressInput) => Promise<void>;
  previewScroll?: (input: DesktopPreviewScrollInput) => Promise<void>;
  previewWaitFor?: (input: DesktopPreviewWaitForInput) => Promise<void>;
  previewScreenshot?: (input: DesktopPreviewScreenshotInput) => Promise<DesktopPreviewScreenshot>;
  previewOpenDevTools?: (input: DesktopPreviewTarget) => Promise<void>;
  previewSetColorScheme?: (input: DesktopPreviewColorSchemeInput) => Promise<void>;
  previewSetLifecycle?: (input: DesktopPreviewLifecycleInput) => Promise<void>;
  previewSetVisibility?: (input: DesktopPreviewSetVisibilityInput) => Promise<void>;
  previewSetDialogResponse?: (input: DesktopPreviewSetDialogResponseInput) => Promise<void>;
  previewSetNavigationScope?: (input: DesktopPreviewNavigationScopeInput) => Promise<void>;
  previewMemory?: () => Promise<DesktopPreviewMemory>;
  /** Resolves empty when picking is cancelled or times out. Region picks
   *  resolve many elements at once; element picks resolve at most one. */
  previewPickElement?: (
    input: DesktopPreviewPickInput,
  ) => Promise<readonly DesktopPreviewPickedElement[]>;
  previewCancelPick?: (input: DesktopPreviewTarget) => Promise<void>;
  /** Arms drawing or erasing on the page, or clears the marks when null. */
  previewSetAnnotationMode?: (input: DesktopPreviewAnnotateInput) => Promise<void>;
  /** Resolves when a drawing is attached, or null if it is discarded. */
  previewAwaitDrawing?: (input: DesktopPreviewTarget) => Promise<DesktopPreviewDrawing | null>;
  /** Resolves false when the element is no longer on the page. */
  previewRevealElement?: (input: DesktopPreviewRevealInput) => Promise<boolean>;
  previewSetViewport?: (input: DesktopPreviewViewportInput) => Promise<void>;
  /** Replaces the guest's allowlist. Until one is set, only private hosts load. */
  previewSetNavigationPolicy?: (input: DesktopPreviewNavigationPolicyInput) => Promise<void>;
  /** Fires when a page tried to navigate somewhere the guest is not allowed. */
  onPreviewNavigationBlocked?: (
    listener: (event: DesktopPreviewNavigationBlocked) => void,
  ) => () => void;
  /** Fires when a local page's certificate was refused; see `DesktopPreviewCertificateUntrustedSchema`. */
  onPreviewCertificateUntrusted?: (
    listener: (event: DesktopPreviewCertificateUntrusted) => void,
  ) => () => void;
  /** Fires when a page asked for a new tab or window; see `DesktopPreviewOpenTabSchema`. */
  onPreviewOpenTab?: (listener: (request: DesktopPreviewOpenTab) => void) => () => void;
  /** Fires when a page's sign-in pop-up opens or closes; see `DesktopPreviewPopupSchema`. */
  onPreviewPopup?: (listener: (event: DesktopPreviewPopup) => void) => () => void;
  /** Fires when the user allows a site from a sign-in pop-up's question. */
  onPreviewSiteAllowed?: (listener: (event: DesktopPreviewSiteAllowed) => void) => () => void;
  /** Fires when the user trusts a private-network certificate from a sign-in pop-up's sheet. */
  onPreviewCertificateTrusted?: (
    listener: (event: DesktopPreviewCertificateTrusted) => void,
  ) => () => void;
  /** Fires when an in-app browser page or sign-in pop-up needs HTTP auth credentials. */
  onPreviewAuthPrompt?: (
    listener: (request: DesktopPreviewAuthPromptRequest) => void,
  ) => () => void;
  /** Fires when a pending HTTP auth prompt is cancelled because the page moved on or closed. */
  onPreviewAuthPromptDismiss?: (
    listener: (event: DesktopPreviewAuthPromptDismiss) => void,
  ) => () => void;
  /** Answers or cancels a pending HTTP auth prompt. */
  resolvePreviewAuthPrompt?: (input: DesktopPreviewAuthPromptResolutionInput) => Promise<void>;
  /** Fires when a loopback page requests a gated hardware or fullscreen permission. */
  onPreviewPermissionPrompt?: (
    listener: (request: DesktopPreviewPermissionPromptRequest) => void,
  ) => () => void;
  /** Fires when a pending permission prompt is cancelled because the page navigated or closed. */
  onPreviewPermissionPromptDismiss?: (
    listener: (event: DesktopPreviewPermissionPromptDismiss) => void,
  ) => () => void;
  /** Answers a pending loopback permission prompt. */
  resolvePreviewPermissionPrompt?: (
    input: DesktopPreviewPermissionPromptResolutionInput,
  ) => Promise<void>;
  /** Imports cookies from a user-selected JSON or Netscape cookies.txt export into a preview partition. */
  previewImportCookies?: (
    input: DesktopPreviewImportCookiesInput,
  ) => Promise<DesktopPreviewImportCookiesResult>;
  /** Opens the tab's page in the user's own browser so they can sign in there. */
  previewStartChromeSignIn?: (
    input: DesktopPreviewTarget,
  ) => Promise<DesktopPreviewChromeSignInStartResult>;
  /** Copies the site's sign-in from that browser into the tab. */
  previewFinishChromeSignIn?: (
    input: DesktopPreviewChromeSignInFinishInput,
  ) => Promise<DesktopPreviewChromeSignInFinishResult>;
  previewCancelChromeSignIn?: (input: DesktopPreviewTarget) => Promise<void>;
  /** Fires when a page's passkey request fails; see `DesktopPreviewPasskeyTroubleSchema`. */
  onPreviewPasskeyTrouble?: (listener: (event: DesktopPreviewPasskeyTrouble) => void) => () => void;
  /** Starts passive isolated-world flow event recording on a preview tab. */
  previewClip?: (input: DesktopPreviewClip) => Promise<string>;
  previewStartFlowRecording?: (input: DesktopPreviewTarget) => Promise<void>;
  /** Stops flow recording on a preview tab and returns captured steps and errors. */
  previewStopFlowRecording?: (
    input: DesktopPreviewTarget,
  ) => Promise<DesktopPreviewFlowRecordingResult>;
  /** Fires for genuine keyboard, pointer, or wheel input inside a guest page. */
  onPreviewUserControl?: (listener: (event: DesktopPreviewUserControl) => void) => () => void;
  /** Fires when the frame that had a guest page's keyboard goes away and nothing
   *  in the page has it now. Only the app can hand it back. */
  onPreviewKeyboardLost?: (listener: (event: DesktopPreviewTarget) => void) => () => void;
  /** Whether any frame of a guest page has the keyboard right now. */
  previewHasKeyboard?: (input: DesktopPreviewTarget) => Promise<boolean>;
  /** Fires for browser gestures the renderer cannot see itself: the mouse's
   *  back/forward buttons (window-level app commands), and browser shortcuts
   *  pressed inside a guest page, which keeps its own keystrokes. */
  onPreviewBrowserCommand?: (
    listener: (command: DesktopPreviewBrowserCommand) => void,
  ) => () => void;
  /**
   * Carries the in-app browser's loopback tunnels (see
   * `DesktopPreviewTunnelRequest`): this window takes them over the
   * connections it holds. The latest window to call serves them; `stop`, or
   * the window going, hands back, and the tunnels it carried close.
   */
  servePreviewTunnels?: (
    listener: (request: DesktopPreviewTunnelRequest) => void,
  ) => DesktopPreviewTunnelService;
  /** Milliseconds since the last key or pointer input anywhere on this computer. */
  getSystemIdleMs?: () => Promise<number>;
  /** The browser partition for a project's tabs. Remembers the profile so it can be cleared later. */
  previewProfilePartition?: (
    input: DesktopPreviewProfileInput,
  ) => Promise<DesktopPreviewProfileAssignment>;
  previewListProfiles?: () => Promise<readonly DesktopPreviewProfile[]>;
  /** Clears everything a profile holds and stops remembering it. */
  previewForgetProfile?: (input: DesktopPreviewPartition) => Promise<void>;
  /** Clears cookies and site storage, then reloads the partition's open tabs. */
  previewClearBrowsingData?: (input: DesktopPreviewPartition) => Promise<void>;
  previewClearCache?: (input: DesktopPreviewPartition) => Promise<void>;
  previewStorageUsage?: () => Promise<DesktopPreviewStorageUsage>;
  /** Clears browser and offline caches across sessions, keeping cookies and site databases. */
  previewClearCaches?: () => Promise<DesktopPreviewClearCachesResult>;
  /** Clears every remembered profile, plus the profile all projects used to share. */
  previewClearAllBrowsingData?: () => Promise<void>;
  setTheme: (appearance: DesktopThemeAppearance) => Promise<void>;
  /** Power and thermal state now, for a theme's live art. */
  getPowerState?: () => Promise<DesktopPowerState>;
  onPowerStateChange?: (listener: (state: DesktopPowerState) => void) => () => void;
  /**
   * The window shows a theme's live art (or stops): while it does, the CPU
   * watchdog samples the backdrop frame's process.
   */
  setBackdropActive?: (active: boolean) => Promise<void>;
  /**
   * A press on a header control that is also a button (the project name,
   * the thread title) became a drag (true), or ended (false): the window
   * follows the cursor meanwhile. Absent on older desktop builds.
   */
  setWindowDragging?: (dragging: boolean) => Promise<void>;
  /**
   * Whether `setWindowDragging` can move the window here: false under
   * Wayland, where the app can't move its own window. Absent on older builds.
   */
  canMoveWindow?: () => boolean;
  /** The watchdog found the backdrop frame over its CPU budget; the app makes the art still. */
  onBackdropTooHeavy?: (listener: () => void) => () => void;
  /** View › Reset Theme: the app goes back to the built-in System theme. */
  onThemeReset?: (listener: () => void) => () => void;
  showContextMenu: <T extends string>(
    items: readonly ContextMenuItem<T>[],
    position?: { x: number; y: number },
  ) => Promise<T | null>;
  openExternal: (url: string) => Promise<boolean>;
  /**
   * Opens one macOS System Settings privacy pane for agent computer control
   * (docs/design/native-computer-use-and-chrome.md): Accessibility, Screen
   * Recording, or Files & Folders (Chrome's folder). Fixed panes only, never a
   * URL from the page. Absent on older desktop builds and outside macOS.
   */
  openComputerPrivacySettings?: (pane: DesktopComputerPrivacyPane) => Promise<void>;
  /**
   * Quits and reopens the app, for macOS permissions (Screen Recording) that
   * only take effect after a restart. Absent on older desktop builds.
   */
  relaunchApp?: () => Promise<void>;
  setTaskbarStatus?: (input: DesktopTaskbarStatusInput) => Promise<void>;
  /**
   * Whether the app window has focus, as the window itself knows it; null
   * until the page has loaded. Inside the page, focus moving into a browser
   * panel (a <webview>) reads the same as the user leaving the app.
   */
  isWindowFocused?: () => boolean | null;
  /** Fires when the app window gains or loses focus. */
  onWindowFocusChange?: (listener: (focused: boolean) => void) => () => void;
  /**
   * The quit question, or null when the app takes it back (it asked natively
   * instead, or the quit was settled elsewhere).
   */
  onQuitConfirmationRequested?: (
    listener: (request: DesktopQuitConfirmationRequest | null) => void,
  ) => () => void;
  resolveQuitConfirmation?: (confirmed: boolean) => Promise<void>;
  /**
   * `desktop:quit-after-moves`: quit once batch `batchId` has moved (see
   * DesktopQuitAfterMovesInput). Absent: an older desktop app.
   */
  quitAfterMoves?: (input: DesktopQuitAfterMovesInput) => Promise<void>;
  /**
   * `desktop:quit-after-moves-cancel`: stop waiting to quit after moves. The
   * moves themselves go on (or are cancelled by the page with `moves.unqueue`).
   */
  cancelQuitAfterMoves?: () => Promise<void>;
  /**
   * `desktop:quit-after-moves-show`: the moves a quit waits for need the
   * user (one didn't move, or one is held), so the window comes back, shown
   * and focused, even if it was hidden or minimized while it waited. Does
   * nothing unless the app waits to quit after moves.
   */
  showQuitAfterMoves?: () => Promise<void>;
  onMenuAction: (
    listener: (action: string, payload?: DesktopMenuActionPayload) => void,
  ) => () => void;
  getUpdateState: () => Promise<DesktopUpdateState>;
  setUpdateChannel: (channel: DesktopUpdateChannel) => Promise<DesktopUpdateState>;
  checkForUpdate: () => Promise<DesktopUpdateCheckResult>;
  downloadUpdate: () => Promise<DesktopUpdateActionResult>;
  installUpdate: () => Promise<DesktopUpdateActionResult>;
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => () => void;
}

/**
 * APIs bound to the local app shell, not to any particular backend environment.
 *
 * These capabilities describe the desktop/browser host that the user is
 * currently running: dialogs, editor/external-link opening, context menus, and
 * app-level settings/config access. They must not be used as a proxy for
 * "whatever environment the user is targeting", because in a multi-environment
 * world the local shell and a selected backend environment are distinct
 * concepts.
 */
export interface LocalApi {
  dialogs: {
    pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
    confirm: (message: string) => Promise<boolean>;
  };
  shell: {
    /**
     * Opens `target` (a folder, or a file with an optional `:line[:column]`)
     * in `editor`. Pass the project folder a file belongs to as
     * `workspaceRoot` so the editor shows it inside that project.
     */
    openInEditor: (target: string, editor: EditorId, workspaceRoot?: string) => Promise<void>;
    openExternal: (url: string) => Promise<void>;
  };
  contextMenu: {
    show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
    ) => Promise<T | null>;
  };
  persistence: {
    getClientSettings: () => Promise<ClientSettings | null>;
    /**
     * Whoever owns the storage merges the patch over what is stored now, so
     * another window's change survives, and returns the stored settings.
     */
    updateClientSettings: (patch: ClientSettingsPatch) => Promise<ClientSettings>;
    /** Calls the listener with the stored settings when another window has changed them. */
    subscribeClientSettings: (listener: (settings: ClientSettings) => void) => () => void;
    getSavedEnvironmentRegistry: () => Promise<readonly PersistedSavedEnvironmentRecord[]>;
    setSavedEnvironmentRegistry: (
      records: readonly PersistedSavedEnvironmentRecord[],
    ) => Promise<void>;
    getSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<string | null>;
    setSavedEnvironmentSecret: (environmentId: EnvironmentId, secret: string) => Promise<boolean>;
    removeSavedEnvironmentSecret: (environmentId: EnvironmentId) => Promise<void>;
  };
  server: {
    getConfig: () => Promise<ServerConfig>;
    /**
     * Refresh provider snapshots. When `input.instanceId` is supplied only that
     * configured instance is probed; otherwise every configured instance is
     * refreshed (legacy untargeted refresh).
     */
    refreshProviders: (input?: {
      readonly instanceId?: ProviderInstanceId;
    }) => Promise<ServerProviderUpdatedPayload>;
    consumeProviderRateLimitResetCredit: (
      input: ServerProviderRateLimitResetCreditConsumeInput,
    ) => Promise<ServerProviderRateLimitResetCreditConsumeResult>;
    /** Saves a provider's data-sharing choice (Muse Code's Contributor mode). */
    setProviderDataSharing: (
      input: ServerProviderDataSharingSetInput,
    ) => Promise<ServerProviderDataSharingSetResult>;
    updateProvider: (input: ServerProviderUpdateInput) => Promise<ServerProviderUpdatedPayload>;
    /** Creates an extra account (instance + private folder) on the server. */
    addProviderAccount: (input: ProviderAccountAddInput) => Promise<ProviderAccountAddResult>;
    /** Stops, signs out and removes an extra account. */
    removeProviderAccount: (input: ProviderAccountRemoveInput) => Promise<void>;
    /** The community agents that could be added, as the server would install them. */
    listAcpRegistryAgents: (input: AcpRegistryListInput) => Promise<AcpRegistryCatalog>;
    /** Adds a community agent and starts its install on the server. */
    addAcpRegistryAgent: (input: AcpRegistryAddInput) => Promise<AcpRegistryAddResult>;
    /** Stops a community agent, deletes its files and removes its row. */
    removeAcpRegistryAgent: (input: AcpRegistryRemoveInput) => Promise<void>;
    resolveProviderUpdateBlockers: (
      input: ServerProviderUpdateInput,
    ) => Promise<ServerProviderUpdateBlockerResolutionResult>;
    upsertKeybinding: (input: ServerUpsertKeybindingInput) => Promise<ServerUpsertKeybindingResult>;
    removeKeybinding: (input: ServerRemoveKeybindingInput) => Promise<ServerRemoveKeybindingResult>;
    getSettings: () => Promise<ServerSettings>;
    updateSettings: (patch: ServerSettingsPatch) => Promise<ServerSettings>;
    discoverSourceControl: () => Promise<SourceControlDiscoveryResult>;
    getSourceControlSetup: () => Promise<SourceControlSetupState>;
    startGitHubAuth: (input?: StartGitHubAuthInput) => Promise<GitHubAuthState>;
    cancelGitHubAuth: (input?: CancelGitHubAuthInput) => Promise<void>;
    switchGitHubAccount: (input: GitHubAccountSwitchInput) => Promise<SourceControlHostAuthResult>;
    startAzureDevOpsAuth: () => Promise<AzureDevOpsAuthState>;
    cancelAzureDevOpsAuth: () => Promise<void>;
    signInAzureDevOpsPat: (
      input: AzureDevOpsPatSignInInput,
    ) => Promise<SourceControlHostAuthResult>;
    signOutAzureDevOps: (input: AzureDevOpsSignOutInput) => Promise<SourceControlHostAuthResult>;
    signInSourceControlToken: (
      input: SourceControlTokenSignInInput,
    ) => Promise<SourceControlHostAuthResult>;
    signOutSourceControlHost: (
      input: SourceControlHostSignOutInput,
    ) => Promise<SourceControlHostAuthResult>;
    saveBitbucketCredentials: (
      input: BitbucketCredentialsSaveInput,
    ) => Promise<SourceControlProviderAuth>;
    clearBitbucketCredentials: () => Promise<SourceControlProviderAuth>;
    /** Who "Report a problem" would post as. */
    getReportProblemAccount: () => Promise<ReportProblemAccount>;
    /** Posts a bug report to GitHub from this computer's GitHub account. */
    reportProblem: (input: ReportProblemInput) => Promise<ReportProblemResult>;
    /** Whether the owner's GitHub account on this computer has starred Threadlines. */
    getRepositoryStarStatus: () => Promise<RepositoryStarStatus>;
    /** Stars Threadlines on GitHub from the owner's verified GitHub account. */
    starRepository: (input: StarRepositoryInput) => Promise<StarRepositoryResult>;
    recordSetupEvent: (input: SetupTelemetryEvent) => Promise<void>;
    recordWhatsNewEvent: (input: WhatsNewTelemetryEvent) => Promise<void>;
    /** Folders the owner has worked in with Claude and Codex on this computer, newest first. */
    listRecentAgentFolders: () => Promise<RecentAgentFoldersResult>;
    /** Records an anonymous GitHub star prompt or external support link click. */
    recordGitHubStarEvent: (input: GitHubStarTelemetryEvent) => Promise<void>;
    updateSourceControlTool: (
      input: SourceControlToolUpdateInput,
    ) => Promise<SourceControlToolUpdateResult>;
    getTraceDiagnostics: () => Promise<ServerTraceDiagnosticsResult>;
    getProcessDiagnostics: () => Promise<ServerProcessDiagnosticsResult>;
    getProcessResourceHistory: (
      input: ServerProcessResourceHistoryInput,
    ) => Promise<ServerProcessResourceHistoryResult>;
    /** CPU by thread over the last minute; keeps the server's sampler going. */
    getThreadCpuUsage: () => Promise<ServerThreadCpuUsageResult>;
    signalProcess: (input: ServerSignalProcessInput) => Promise<ServerSignalProcessResult>;
    resolveBackgroundRuns: (
      input: ServerResolveBackgroundRunsInput,
    ) => Promise<ServerResolveBackgroundRunsResult>;
    stopBackgroundRun: (input: ServerStopBackgroundRunInput) => Promise<ServerSignalProcessResult>;
    getProviderExtensions: (
      input: ProviderExtensionsInventoryInput,
    ) => Promise<ProviderExtensionsInventoryResult>;
    startProviderExtensionMcpOAuth: (
      input: ProviderExtensionMcpOAuthStartInput,
    ) => Promise<ProviderExtensionMcpOAuthStartResult>;
    getProviderExtensionOperationStatus: (
      input: ProviderExtensionOperationStatusInput,
    ) => Promise<ProviderExtensionOperationStatusResult>;
    reloadProviderExtensionMcpServers: (
      input: ProviderExtensionMcpReloadInput,
    ) => Promise<ProviderExtensionMcpReloadResult>;
    saveProviderExtensionMcpServer: (
      input: ProviderExtensionMcpServerSaveInput,
    ) => Promise<ProviderExtensionMcpServerSaveResult>;
    removeProviderExtensionMcpServer: (
      input: ProviderExtensionMcpServerRemoveInput,
    ) => Promise<ProviderExtensionMcpServerRemoveResult>;
    setProviderExtensionMcpServerEnabled: (
      input: ProviderExtensionMcpServerToggleInput,
    ) => Promise<ProviderExtensionMcpServerToggleResult>;
    setProviderExtensionMcpToolPolicy: (
      input: ProviderExtensionMcpToolPolicyInput,
    ) => Promise<ProviderExtensionMcpToolPolicyResult>;
    setProviderExtensionMcpServerPreload: (
      input: ProviderExtensionMcpServerPreloadInput,
    ) => Promise<ProviderExtensionMcpServerPreloadResult>;
    setProviderExtensionSkillEnabled: (
      input: ProviderExtensionSkillToggleInput,
    ) => Promise<ProviderExtensionSkillToggleResult>;
    readProviderExtensionSkill: (
      input: ProviderExtensionSkillReadInput,
    ) => Promise<ProviderExtensionSkillReadResult>;
    createProviderExtensionSkill: (
      input: ProviderExtensionSkillCreateInput,
    ) => Promise<ProviderExtensionSkillCreateResult>;
    deleteProviderExtensionSkill: (
      input: ProviderExtensionSkillDeleteInput,
    ) => Promise<ProviderExtensionSkillDeleteResult>;
    readProviderExtensionPlugin: (
      input: ProviderExtensionPluginReadInput,
    ) => Promise<ProviderExtensionPluginReadResult>;
    installProviderExtensionPlugin: (
      input: ProviderExtensionPluginInstallInput,
    ) => Promise<ProviderExtensionPluginInstallResult>;
    uninstallProviderExtensionPlugin: (
      input: ProviderExtensionPluginUninstallInput,
    ) => Promise<ProviderExtensionPluginUninstallResult>;
    setProviderExtensionPluginEnabled: (
      input: ProviderExtensionPluginToggleInput,
    ) => Promise<ProviderExtensionPluginToggleResult>;
    updateProviderExtensionPlugin: (
      input: ProviderExtensionPluginUpdateInput,
    ) => Promise<ProviderExtensionPluginUpdateResult>;
    refreshProviderExtensionPluginMarketplaces: (
      input: ProviderExtensionPluginMarketplaceRefreshInput,
    ) => Promise<ProviderExtensionPluginMarketplaceRefreshResult>;
    addProviderExtensionMarketplace: (
      input: ProviderExtensionMarketplaceAddInput,
    ) => Promise<ProviderExtensionMarketplaceAddResult>;
    removeProviderExtensionMarketplace: (
      input: ProviderExtensionMarketplaceRemoveInput,
    ) => Promise<ProviderExtensionMarketplaceRemoveResult>;
    callProviderExtensionMcpTool: (
      input: ProviderExtensionMcpToolCallInput,
    ) => Promise<ProviderExtensionMcpToolCallResult>;
    readProviderExtensionMcpResource: (
      input: ProviderExtensionMcpResourceReadInput,
    ) => Promise<ProviderExtensionMcpResourceReadResult>;
    getProviderInstructionFiles: (
      input: ProviderInstructionFilesInput,
    ) => Promise<ProviderInstructionFilesResult>;
    writeProviderInstructionFile: (
      input: ProviderInstructionWriteInput,
    ) => Promise<ProviderInstructionWriteResult>;
  };
}

/**
 * APIs bound to a specific backend environment connection.
 *
 * These operations must always be routed with explicit environment context.
 * They represent remote stateful capabilities such as orchestration, terminal,
 * project, VCS, and provider operations. In multi-environment mode, each environment gets
 * its own instance of this surface, and callers should resolve it by
 * `environmentId` rather than reaching through the local desktop bridge.
 */
export interface EnvironmentApi {
  fleetUpdate?: (input: FleetUpdateRequest) => Promise<FleetUpdateStatus | null>;
  /** Offers this client's browser panel as the page the agent acts on. */
  previewAutomation: {
    connect: (
      input: PreviewAutomationHost,
      listener: (message: PreviewAutomationHostMessage) => void,
      options?: {
        readonly onResubscribe?: () => void;
        readonly onRetry?: (error: unknown, attempt: number) => void;
      },
    ) => () => void;
    respond: (response: PreviewAutomationResponse) => Promise<void>;
    /** Only for servers that advertise `browserApprovalWait`. */
    progress: (progress: PreviewAutomationProgress) => Promise<void>;
    /** Only for servers that advertise `browserClientHosts`. */
    connectClient: (
      input: PreviewAutomationClientHost,
      listener: (message: PreviewAutomationHostMessage) => void,
      /** Called when the subscription fails or is made again after the connection dropped. */
      options?: {
        readonly onResubscribe?: () => void;
        readonly onRetry?: (error: unknown, attempt: number) => void;
      },
    ) => () => void;
    claim: (claim: PreviewAutomationClaim) => Promise<void>;
    /** Only for servers that advertise `browserLoopbackTunnel`. */
    active: (activity: PreviewAutomationActivity) => Promise<void>;
  };
  /**
   * Agent control of Mac apps and real Chrome tabs on the environment's
   * machine (docs/design/native-computer-use-and-chrome.md). Only for servers
   * that advertise `computerControl`. Answering approvals, resuming and
   * settings changes fail unless the connection is a trusted client.
   */
  computer: {
    getState: (input: ComputerGetStateInput) => Promise<ComputerControlStatus>;
    /** The state now and after every change, followed again after a reconnect. */
    subscribeState: (listener: (state: ComputerControlStatus) => void) => () => void;
    respondApproval: (
      input: ComputerRespondApprovalInput,
    ) => Promise<ComputerRespondApprovalResult>;
    refreshApprovalTabs: (
      input: ComputerRefreshApprovalTabsInput,
    ) => Promise<ComputerRefreshApprovalTabsResult>;
    pauseGrant: (
      input: ComputerPauseGrantInput,
    ) => Promise<{ readonly grantId: string; readonly paused: boolean }>;
    stopGrant: (input: ComputerStopGrantInput) => Promise<{ readonly revoked: boolean }>;
    stopAll: (input: ComputerStopAllInput) => Promise<ComputerStopAllResult>;
    updateAppList: (input: ComputerUpdateAppListInput) => Promise<ComputerUpdateAppListResult>;
    disconnectChrome: (
      input: ComputerDisconnectChromeInput,
    ) => Promise<ComputerDisconnectChromeResult>;
  };
  /**
   * Simulators and emulators on the environment's machine.
   * Only for servers that advertise `devices`.
   */
  device: {
    list: (input: DeviceListInput) => Promise<DeviceServiceState>;
    updateTool: (input: DeviceUpdateToolInput) => Promise<DeviceServiceState>;
    open: (input: DeviceOpenInput) => Promise<DeviceSession>;
    close: (input: DeviceCloseInput) => Promise<void>;
    shutdown: (input: DeviceShutdownInput) => Promise<void>;
    detail: (input: DeviceDetailInput) => Promise<DeviceDetail>;
    action: (input: DeviceActionInput) => Promise<DeviceDetail>;
    logs: (input: DeviceLogsInput) => Promise<DeviceLogsResult>;
    /** The state now and after every change, followed again after a reconnect. */
    subscribeState: (listener: (state: DeviceServiceState) => void) => () => void;
    /**
     * One request or socket to the device hub, open until the returned call.
     * Never resubscribed: `onClosed` comes once when it ends any other way,
     * with the failure when it failed.
     */
    channel: {
      open: (
        input: DeviceChannelOpen,
        listener: (event: DeviceChannelEvent) => void,
        onClosed: (failure?: unknown) => void,
      ) => () => void;
      send: (input: DeviceChannelSend) => Promise<void>;
      credit: (input: DeviceChannelCredit) => Promise<void>;
    };
  };
  /**
   * The browser's way to the environment's own `localhost` from another
   * computer (`previewTunnel.ts`). Only for servers that advertise
   * `browserLoopbackTunnel`.
   */
  previewLoopback: {
    /**
     * One connection, open until the returned call. `onClosed` comes once,
     * when it ends any other way: with the failure when it failed.
     */
    open: (
      input: PreviewTunnelOpen,
      listener: (event: PreviewTunnelEvent) => void,
      onClosed: (failure?: unknown) => void,
    ) => () => void;
    write: (input: PreviewTunnelWrite) => Promise<void>;
    credit: (input: PreviewTunnelCredit) => Promise<void>;
    /** Web servers listening on the environment's machine, optionally ranked for one thread. */
    localServers: (input?: {
      readonly threadId?: ThreadId;
    }) => Promise<readonly PreviewLocalServer[]>;
  };
  /** Live remote browser preview over the authenticated environment WebSocket. */
  previewRemote?: {
    status: (input: PreviewRemoteStatusInput) => Promise<PreviewRemoteStatusResult>;
    command: (input: PreviewRemoteCommandInput) => Promise<unknown>;
  };
  terminal: {
    open: (input: typeof TerminalOpenInput.Encoded) => Promise<TerminalSessionSnapshot>;
    write: (input: typeof TerminalWriteInput.Encoded) => Promise<void>;
    resize: (input: typeof TerminalResizeInput.Encoded) => Promise<void>;
    clear: (input: typeof TerminalClearInput.Encoded) => Promise<void>;
    restart: (input: typeof TerminalRestartInput.Encoded) => Promise<TerminalSessionSnapshot>;
    close: (input: typeof TerminalCloseInput.Encoded) => Promise<void>;
    resolveInterrupted: (input: typeof TerminalResolveInterruptedInput.Encoded) => Promise<void>;
    resolvePortInUse: (input: typeof TerminalResolvePortInUseInput.Encoded) => Promise<void>;
    onEvent: (
      input: TerminalSubscribeInput,
      callback: (event: TerminalStreamEvent) => void,
    ) => () => void;
  };
  realtime: {
    appendAudio: (input: ProviderRealtimeAppendAudioInput) => Promise<void>;
    subscribeAudio: (
      input: ProviderRealtimeStartInput,
      callback: (audio: ProviderRealtimeAudioChunk) => void,
    ) => () => void;
  };
  /**
   * Composer dictation. The runtime, the speech models and the transcription
   * all live on this environment's server, so every call is environment-scoped.
   */
  dictation: {
    subscribeStatus: (callback: (status: DictationStatus) => void) => () => void;
    downloadModel: (input: DictationModelRequest) => Promise<void>;
    cancelDownload: (input: DictationModelRequest) => Promise<void>;
    removeModel: (input: DictationModelRequest) => Promise<void>;
    warmUp: () => Promise<void>;
    transcribe: (input: DictationTranscribeInput) => Promise<DictationTranscribeResult>;
  };
  /** The computer's own settings: what every device connected to it shares. */
  settings: {
    update: (patch: ServerSettingsPatch) => Promise<ServerSettings>;
  };
  projects: {
    searchEntries: (input: ProjectSearchEntriesInput) => Promise<ProjectSearchEntriesResult>;
    writeFile: (input: ProjectWriteFileInput) => Promise<ProjectWriteFileResult>;
    /** Optional so newer clients can still connect to older Threadlines servers. */
    restoreOriginal?: (input: ProjectRestoreOriginalInput) => Promise<ProjectRestoreOriginalResult>;
    listEntries: (input: ProjectListEntriesInput) => Promise<ProjectListEntriesResult>;
    readFile: (input: ProjectReadFileInput) => Promise<ProjectReadFileResult>;
    readMediaChunk: (input: ProjectReadMediaChunkInput) => Promise<ProjectReadMediaChunkResult>;
    favicon: (input: ProjectFaviconInput) => Promise<ProjectFaviconResult>;
  };
  /** The commands agents run on this environment's machine.
   * Optional so newer clients can still connect to older Threadlines servers. */
  backgroundRuns?: {
    readOutput: (
      input: ServerReadBackgroundRunOutputInput,
    ) => Promise<ServerReadBackgroundRunOutputResult>;
    /** What a command an agent is running right now has printed. Optional
     *  for the same reason. */
    readCommandOutput?: (input: ProviderCommandOutputInput) => Promise<ProviderCommandOutputResult>;
  };
  /** MCP app cards. Optional so newer clients can still
   *  connect to older Threadlines servers. */
  mcpApps?: {
    load: (input: McpAppLoadInput) => Promise<McpAppLoadResult>;
    callTool: (input: McpAppCallToolInput) => Promise<McpAppToolResult>;
  };
  /** Provider capabilities scoped to this backend environment. Optional so
   * newer clients can still connect to older Threadlines servers. */
  providers?: {
    updateProvider?: (input: ServerProviderUpdateInput) => Promise<ServerProviderUpdatedPayload>;
    getExtensions: (
      input: ProviderExtensionsInventoryInput,
    ) => Promise<ProviderExtensionsInventoryResult>;
    startExtensionMcpOAuth: (
      input: ProviderExtensionMcpOAuthStartInput,
    ) => Promise<ProviderExtensionMcpOAuthStartResult>;
    getExtensionOperationStatus: (
      input: ProviderExtensionOperationStatusInput,
    ) => Promise<ProviderExtensionOperationStatusResult>;
    reloadExtensionMcpServers: (
      input: ProviderExtensionMcpReloadInput,
    ) => Promise<ProviderExtensionMcpReloadResult>;
    saveExtensionMcpServer?: (
      input: ProviderExtensionMcpServerSaveInput,
    ) => Promise<ProviderExtensionMcpServerSaveResult>;
    removeExtensionMcpServer?: (
      input: ProviderExtensionMcpServerRemoveInput,
    ) => Promise<ProviderExtensionMcpServerRemoveResult>;
    setExtensionMcpServerEnabled?: (
      input: ProviderExtensionMcpServerToggleInput,
    ) => Promise<ProviderExtensionMcpServerToggleResult>;
    setExtensionMcpToolPolicy?: (
      input: ProviderExtensionMcpToolPolicyInput,
    ) => Promise<ProviderExtensionMcpToolPolicyResult>;
    setExtensionMcpServerPreload?: (
      input: ProviderExtensionMcpServerPreloadInput,
    ) => Promise<ProviderExtensionMcpServerPreloadResult>;
    setExtensionSkillEnabled: (
      input: ProviderExtensionSkillToggleInput,
    ) => Promise<ProviderExtensionSkillToggleResult>;
    readExtensionSkill: (
      input: ProviderExtensionSkillReadInput,
    ) => Promise<ProviderExtensionSkillReadResult>;
    createExtensionSkill: (
      input: ProviderExtensionSkillCreateInput,
    ) => Promise<ProviderExtensionSkillCreateResult>;
    deleteExtensionSkill: (
      input: ProviderExtensionSkillDeleteInput,
    ) => Promise<ProviderExtensionSkillDeleteResult>;
    readExtensionPlugin: (
      input: ProviderExtensionPluginReadInput,
    ) => Promise<ProviderExtensionPluginReadResult>;
    installExtensionPlugin: (
      input: ProviderExtensionPluginInstallInput,
    ) => Promise<ProviderExtensionPluginInstallResult>;
    uninstallExtensionPlugin: (
      input: ProviderExtensionPluginUninstallInput,
    ) => Promise<ProviderExtensionPluginUninstallResult>;
    setExtensionPluginEnabled: (
      input: ProviderExtensionPluginToggleInput,
    ) => Promise<ProviderExtensionPluginToggleResult>;
    updateExtensionPlugin: (
      input: ProviderExtensionPluginUpdateInput,
    ) => Promise<ProviderExtensionPluginUpdateResult>;
    refreshExtensionPluginMarketplaces: (
      input: ProviderExtensionPluginMarketplaceRefreshInput,
    ) => Promise<ProviderExtensionPluginMarketplaceRefreshResult>;
    addExtensionMarketplace: (
      input: ProviderExtensionMarketplaceAddInput,
    ) => Promise<ProviderExtensionMarketplaceAddResult>;
    removeExtensionMarketplace: (
      input: ProviderExtensionMarketplaceRemoveInput,
    ) => Promise<ProviderExtensionMarketplaceRemoveResult>;
    callExtensionMcpTool: (
      input: ProviderExtensionMcpToolCallInput,
    ) => Promise<ProviderExtensionMcpToolCallResult>;
    readExtensionMcpResource: (
      input: ProviderExtensionMcpResourceReadInput,
    ) => Promise<ProviderExtensionMcpResourceReadResult>;
    getInstructionFiles: (
      input: ProviderInstructionFilesInput,
    ) => Promise<ProviderInstructionFilesResult>;
    writeInstructionFile: (
      input: ProviderInstructionWriteInput,
    ) => Promise<ProviderInstructionWriteResult>;
    consumeRateLimitResetCredit: (
      input: ServerProviderRateLimitResetCreditConsumeInput,
    ) => Promise<ServerProviderRateLimitResetCreditConsumeResult>;
  };
  attachments: {
    read: (input: ChatAttachmentReadInput) => Promise<ChatAttachmentReadResult>;
  };
  /** Optional so newer clients can still connect to older Threadlines servers. */
  visualizations?: {
    read: (input: CodexInlineVisualizationReadInput) => Promise<CodexInlineVisualizationReadResult>;
  };
  /** Optional so newer clients can still connect to older Threadlines servers. */
  pages?: {
    read: (input: AgentPageReadInput) => Promise<AgentPageReadResult>;
    reportViewerTheme?: (input: AgentPageViewerThemeInput) => Promise<void>;
  };
  /**
   * Suggested commands run from the chat.
   * Optional so newer clients can still connect to older servers; the
   * environment descriptor's `commandRuns` capability says it is there.
   */
  commandRuns?: {
    /** The tab it went into; undefined from older servers. */
    start: (input: CommandRunStartInput) => Promise<CommandRunStartResult | undefined>;
    sendOutput: (input: CommandRunSendOutputInput) => Promise<CommandRunSendOutputResult>;
  };
  filesystem: {
    browse: (input: FilesystemBrowseInput) => Promise<FilesystemBrowseResult>;
  };
  /**
   * Token/cost reporting for this environment's provider transcripts. Optional
   * so a client can still talk to a server predating the usage scan; callers
   * treat its absence the same way they treat an unreachable environment.
   */
  usage?: {
    summary: (input: UsageSummaryInput) => Promise<UsageSummary>;
  };
  sourceControl: {
    lookupRepository: (
      input: SourceControlRepositoryLookupInput,
    ) => Promise<SourceControlRepositoryInfo>;
    listRepositories: (
      input: SourceControlListRepositoriesInput,
    ) => Promise<SourceControlListRepositoriesResult>;
    cloneRepository: (
      input: SourceControlCloneRepositoryInput,
      /** Aborting ends the clone and removes what it had downloaded. */
      options?: { readonly signal?: AbortSignal },
    ) => Promise<SourceControlCloneRepositoryResult>;
    publishRepository: (
      input: SourceControlPublishRepositoryInput,
    ) => Promise<SourceControlPublishRepositoryResult>;
  };
  vcs: {
    listRefs: (input: VcsListRefsInput) => Promise<VcsListRefsResult>;
    commitGraph: (input: VcsCommitGraphInput) => Promise<VcsCommitGraphResult>;
    commitDetails: (input: VcsCommitDetailsInput) => Promise<VcsCommitDetailsResult>;
    workingTreeDiff: (input: VcsWorkingTreeDiffInput) => Promise<VcsWorkingTreeDiffResult>;
    readRepositoryFile: (input: VcsReadRepositoryFileInput) => Promise<VcsReadRepositoryFileResult>;
    discardChanges: (input: VcsDiscardChangesInput) => Promise<VcsDiscardChangesResult>;
    stageChanges: (input: VcsStageChangesInput) => Promise<VcsStageChangesResult>;
    unstageChanges: (input: VcsUnstageChangesInput) => Promise<VcsUnstageChangesResult>;
    createWorktree: (input: VcsCreateWorktreeInput) => Promise<VcsCreateWorktreeResult>;
    listWorktrees: (input: VcsListWorktreesInput) => Promise<VcsListWorktreesResult>;
    removeWorktree: (input: VcsRemoveWorktreeInput) => Promise<void>;
    previewWorktreeCleanup: (
      input: VcsPreviewWorktreeCleanupInput,
    ) => Promise<VcsPreviewWorktreeCleanupResult>;
    runWorktreeCleanup: (input: VcsRunWorktreeCleanupInput) => Promise<VcsRunWorktreeCleanupResult>;
    listWorktreeSnapshots: (
      input: VcsListWorktreeSnapshotsInput,
    ) => Promise<VcsListWorktreeSnapshotsResult>;
    restoreWorktreeSnapshot: (
      input: VcsRestoreWorktreeSnapshotInput,
    ) => Promise<VcsRestoreWorktreeSnapshotResult>;
    deleteWorktreeSnapshot: (input: VcsDeleteWorktreeSnapshotInput) => Promise<void>;
    handoffCheckout: (input: VcsHandoffCheckoutInput) => Promise<VcsHandoffCheckoutResult>;
    createRef: (input: VcsCreateRefInput) => Promise<VcsCreateRefResult>;
    createTag: (input: VcsCreateTagInput) => Promise<VcsCreateTagResult>;
    deleteBranch: (input: VcsDeleteBranchInput) => Promise<VcsDeleteBranchResult>;
    switchRef: (input: VcsSwitchRefInput) => Promise<VcsSwitchRefResult>;
    mergeRef: (input: VcsMergeRefInput) => Promise<VcsMergeRefResult>;
    init: (input: VcsInitInput) => Promise<void>;
    pull: (input: VcsPullInput) => Promise<VcsPullResult>;
    listStashes: (input: VcsListStashesInput) => Promise<VcsListStashesResult>;
    createStash: (input: VcsCreateStashInput) => Promise<VcsCreateStashResult>;
    applyStash: (input: VcsApplyStashInput) => Promise<VcsApplyStashResult>;
    dropStash: (input: VcsDropStashInput) => Promise<VcsDropStashResult>;
    refreshLocalStatus: (input: VcsStatusInput) => Promise<VcsStatusLocalResult>;
    /** Only on servers reporting the `remoteStatusRefresh` capability. */
    refreshRemoteStatus: (input: VcsRefreshRemoteStatusInput) => Promise<void>;
    refreshStatus: (input: VcsStatusInput) => Promise<VcsStatusResult>;
    onStatus: (
      input: VcsStatusInput,
      callback: (status: VcsStatusResult) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
  git: {
    inspectForcePush: (input: GitInspectForcePushInput) => Promise<GitInspectForcePushResult>;
    generateCommitMessage: (
      input: GitGenerateCommitMessageInput,
    ) => Promise<GitGenerateCommitMessageResult>;
    preparePullRequestDraft: (
      input: GitPreparePullRequestDraftInput,
    ) => Promise<GitPreparePullRequestDraftResult>;
    generatePullRequestDraft: (
      input: GitGeneratePullRequestDraftInput,
    ) => Promise<GitGeneratePullRequestDraftResult>;
    resolvePullRequest: (input: GitPullRequestRefInput) => Promise<GitResolvePullRequestResult>;
    preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Promise<GitPreparePullRequestThreadResult>;
    authRemediationPlan: (input: GitAuthRemediationPlanInput) => Promise<GitAuthRemediationPlan>;
    applyAuthRemediation: (
      input: GitApplyAuthRemediationInput,
    ) => Promise<GitApplyAuthRemediationResult>;
  };
  pullRequests: {
    list: (input: PullRequestListInput) => Promise<PullRequestListResult>;
    streamList?: (
      input: PullRequestListInput,
      onProgress: (partial: PullRequestListResult) => void,
    ) => Promise<PullRequestListResult>;
    lookup: (input: PullRequestLookupInput) => Promise<PullRequestLookupResult>;
    detail: (input: PullRequestDetailInput) => Promise<PullRequestDetail>;
    activity: (input: PullRequestActivityInput) => Promise<PullRequestActivity>;
    diff: (input: PullRequestDiffInput) => Promise<PullRequestDiffResult>;
    setFileViewed: (
      input: PullRequestSetFileViewedInput,
    ) => Promise<PullRequestSetFileViewedResult>;
    comment: (input: PullRequestCommentInput) => Promise<PullRequestCommentResult>;
    runAction: (input: PullRequestActionInput) => Promise<PullRequestActionResult>;
    submitReview: (input: PullRequestReviewInput) => Promise<PullRequestReviewResult>;
    replyToThread: (input: PullRequestThreadReplyInput) => Promise<void>;
    setThreadResolution: (input: PullRequestThreadResolutionInput) => Promise<void>;
    setReaction: (input: PullRequestReactionInput) => Promise<void>;
    update: (input: PullRequestUpdateInput) => Promise<void>;
    updateComment: (input: PullRequestCommentUpdateInput) => Promise<void>;
    reviewerCandidates: (input: PullRequestRef) => Promise<PullRequestReviewerCandidateList>;
    requestReviewers: (input: PullRequestReviewerRequestInput) => Promise<void>;
  };
  issues: {
    list: (input: IssueListInput) => Promise<IssueListResult>;
    detail: (input: IssueDetailInput) => Promise<IssueDetail>;
    comments: (input: IssueCommentsInput) => Promise<IssueCommentsPage>;
    candidates: (input: IssueCandidatesInput) => Promise<IssueCandidates>;
    create: (input: IssueCreateInput) => Promise<IssueCreateResult>;
    comment: (input: IssueCommentInput) => Promise<IssueCommentResult>;
    update: (input: IssueUpdateInput) => Promise<void>;
    updateComment: (input: IssueUpdateCommentInput) => Promise<void>;
    setState: (input: IssueSetStateInput) => Promise<IssueSetStateResult>;
    setReaction: (input: IssueReactionInput) => Promise<void>;
    updateSeen: (input: IssueSeenUpdateInput) => Promise<IssueSeenSnapshot>;
    jiraStatus: () => Promise<JiraAuthStatusResult>;
    jiraSaveCredentials: (input: JiraCredentialsSaveInput) => Promise<JiraAuthStatusResult>;
    jiraClearCredentials: (input: JiraCredentialsClearInput) => Promise<JiraAuthStatusResult>;
  };
  ci: {
    repositories: () => Promise<CiRepositoriesResult>;
    runs: (input: CiRunsInput) => Promise<CiRunsResult>;
    run: (input: CiRunInput) => Promise<CiRunDetail>;
    jobLog: (input: CiJobLogInput) => Promise<CiJobLog>;
    workflows: (input: CiWorkflowsInput) => Promise<CiWorkflowsResult>;
    refs: (input: CiRefsInput) => Promise<CiRefsResult>;
    dispatch: (input: CiDispatchInput) => Promise<CiDispatchResult>;
    runAction: (input: CiRunActionInput) => Promise<void>;
    insights: (input: CiInsightsInput) => Promise<CiInsightsResult>;
    insightJobs: (input: CiInsightJobsInput) => Promise<CiInsightJobsResult>;
    updateAlerts: (input: CiAlertsUpdateInput) => Promise<CiAlertsSnapshot>;
  };
  orchestration: {
    dispatchCommand: (command: ClientOrchestrationCommand) => Promise<{ sequence: number }>;
    /** Fire and forget: see `OrchestrationWarmUpTurnInput`. */
    warmUpTurn: (input: OrchestrationWarmUpTurnInput) => Promise<void>;
    /** A rejected update, for instance after another device submitted, returns null. */
    setChoiceDraft: (input: SetChoiceDraftInput) => Promise<number | null>;
    subscribeChoiceDraft: (
      input: ChoiceDraftKey,
      callback: (snapshot: ChoiceDraftSnapshot) => void,
      options?: { onResubscribe?: () => void },
    ) => () => void;
    /** Fire-and-forget zero-session standby warm-up on empty composer focus. */
    warmUpStandby?: (input: OrchestrationWarmUpTurnInput) => Promise<void>;
    getTurnDiff: (input: OrchestrationGetTurnDiffInput) => Promise<OrchestrationGetTurnDiffResult>;
    getFullThreadDiff: (
      input: OrchestrationGetFullThreadDiffInput,
    ) => Promise<OrchestrationGetFullThreadDiffResult>;
    getTurnFile: (input: OrchestrationGetTurnFileInput) => Promise<OrchestrationGetTurnFileResult>;
    listProjectMedia: (
      input: OrchestrationListProjectMediaInput,
    ) => Promise<OrchestrationListProjectMediaResult>;
    readChatMedia: (
      input: OrchestrationReadChatMediaInput,
    ) => Promise<OrchestrationReadChatMediaResult>;
    getRevertPlan: (
      input: OrchestrationGetRevertPlanInput,
    ) => Promise<OrchestrationGetRevertPlanResult>;
    readArchivedThread: (
      input: OrchestrationReadArchivedThreadInput,
    ) => Promise<OrchestrationReadArchivedThreadResult>;
    searchThreads: (
      input: OrchestrationThreadSearchInput,
    ) => Promise<OrchestrationThreadSearchResult>;
    getTurnActivities: (
      input: OrchestrationGetTurnActivitiesInput,
    ) => Promise<OrchestrationGetTurnActivitiesResult>;
    getArchivedShellSnapshot: () => Promise<OrchestrationShellSnapshot>;
    estimateThreadStorage?: (
      input: OrchestrationEstimateThreadStorageInput,
    ) => Promise<OrchestrationEstimateThreadStorageResult>;
    measureDeletedThreadRecovery?: (
      input: OrchestrationMeasureDeletedThreadRecoveryInput,
    ) => Promise<OrchestrationMeasureDeletedThreadRecoveryResult>;
    subscribeShell: (
      callback: (event: OrchestrationShellStreamItem) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
    subscribeThread: (
      input: OrchestrationSubscribeThreadInput,
      callback: (event: OrchestrationThreadStreamItem) => void,
      options?: {
        onResubscribe?: () => void;
      },
    ) => () => void;
  };
}
