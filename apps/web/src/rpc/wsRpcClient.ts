import {
  type CancelGitHubAuthInput,
  CHAT_READS_WS_METHODS,
  type GitActionProgressEvent,
  type StartGitHubAuthInput,
  type GitGenerateCommitMessageInput,
  type GitGenerateCommitMessageResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
  type LocalApi,
  type EnvironmentApi,
  type PullRequestListResult,
  ORCHESTRATION_WS_METHODS,
  type ProviderStartReviewInput,
  type ProviderExternalThreadImportInput,
  type ProviderExternalThreadImportResult,
  type ProviderExternalThreadListInput,
  type ProviderExternalThreadListResult,
  type ProviderSubagentInputRequest,
  type ProviderSubagentInputResult,
  type ProviderSubagentTranscriptInput,
  type ProviderSubagentTranscriptResult,
  type ProviderStartReviewResult,
  type ScheduledTaskClientSupport,
  type ServerSettingsPatch,
  WS_METHODS,
} from "@threadlines/contracts";
import { applyGitStatusStreamEvent } from "@threadlines/shared/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { type WsRpcProtocolClient } from "./protocol";
import { resetWsReconnectBackoff } from "./wsConnectionState";
import { WsTransport } from "./wsTransport";

type RpcTag = keyof WsRpcProtocolClient & string;
type RpcMethod<TTag extends RpcTag> = WsRpcProtocolClient[TTag];
type RpcInput<TTag extends RpcTag> = Parameters<RpcMethod<TTag>>[0];

interface StreamSubscriptionOptions {
  readonly onResubscribe?: () => void;
  /**
   * Fires when a non-resubscribing stream ends for any reason other than
   * unsubscribe, with what it failed with when it failed.
   */
  readonly onComplete?: (failure?: unknown) => void;
  /** Fires when a stream attempt failed and the transport is about to retry. */
  readonly onRetry?: (error: unknown, attempt: number) => void;
}

/** How long a polled read of a command's output may take. */
const LIST_REQUEST_TIMEOUT = Option.some("40 seconds" as const);
const OUTPUT_READ_TIMEOUT = Option.some("5 seconds" as const);
/** An MCP app card's load or tool call (see loadMcpApp). */
const MCP_APP_REQUEST_TIMEOUT = Option.some("2 minutes" as const);
/**
 * The scheduled-task kinds this app can show: a server leaves event tasks and
 * their runs out for a client that doesn't name `webhook`.
 */
const SCHEDULED_TASK_CLIENT_SUPPORT: ScheduledTaskClientSupport = ["webhook"];

type RpcUnaryMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer TSuccess, any, any>
    ? (input: RpcInput<TTag>) => Promise<TSuccess>
    : never;

type RpcUnaryNoArgMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer TSuccess, any, any>
    ? () => Promise<TSuccess>
    : never;

type RpcStreamMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer TEvent, any, any>
    ? (listener: (event: TEvent) => void, options?: StreamSubscriptionOptions) => () => void
    : never;

type RpcInputStreamMethod<TTag extends RpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer TEvent, any, any>
    ? (
        input: RpcInput<TTag>,
        listener: (event: TEvent) => void,
        options?: StreamSubscriptionOptions,
      ) => () => void
    : never;

interface GitRunStackedActionOptions {
  readonly onProgress?: (event: GitActionProgressEvent) => void;
}

export interface WsRpcClient {
  readonly dispose: () => Promise<void>;
  readonly reconnect: () => Promise<void>;
  readonly isHeartbeatFresh: () => boolean;
  readonly probeHostLiveness?: (minQuietMs?: number) => void;
  readonly terminal: {
    readonly open: RpcUnaryMethod<typeof WS_METHODS.terminalOpen>;
    readonly write: RpcUnaryMethod<typeof WS_METHODS.terminalWrite>;
    readonly resize: RpcUnaryMethod<typeof WS_METHODS.terminalResize>;
    readonly clear: RpcUnaryMethod<typeof WS_METHODS.terminalClear>;
    readonly restart: RpcUnaryMethod<typeof WS_METHODS.terminalRestart>;
    readonly close: RpcUnaryMethod<typeof WS_METHODS.terminalClose>;
    readonly resolveInterrupted: RpcUnaryMethod<typeof WS_METHODS.terminalResolveInterrupted>;
    readonly resolvePortInUse: RpcUnaryMethod<typeof WS_METHODS.terminalResolvePortInUse>;
    readonly onEvent: RpcInputStreamMethod<typeof WS_METHODS.subscribeTerminalEvents>;
  };
  /** Settings-owned provider sign-in, run in an ephemeral server-side PTY. */
  readonly providerAuth: {
    readonly start: RpcUnaryMethod<typeof WS_METHODS.providerAuthStart>;
    readonly write: RpcUnaryMethod<typeof WS_METHODS.providerAuthWrite>;
    readonly resize: RpcUnaryMethod<typeof WS_METHODS.providerAuthResize>;
    readonly stop: RpcUnaryMethod<typeof WS_METHODS.providerAuthStop>;
    readonly respond: RpcUnaryMethod<typeof WS_METHODS.providerAuthRespond>;
    readonly subscribe: RpcInputStreamMethod<typeof WS_METHODS.providerAuthSubscribe>;
  };
  readonly realtime: {
    readonly appendAudio: RpcUnaryMethod<typeof WS_METHODS.realtimeAppendAudio>;
    readonly subscribeAudio: RpcInputStreamMethod<typeof WS_METHODS.realtimeSubscribeAudio>;
  };
  /** Composer dictation: model downloads and server-side speech-to-text. */
  readonly dictation: {
    readonly subscribeStatus: RpcStreamMethod<typeof WS_METHODS.dictationSubscribeStatus>;
    readonly downloadModel: RpcUnaryMethod<typeof WS_METHODS.dictationDownloadModel>;
    readonly cancelDownload: RpcUnaryMethod<typeof WS_METHODS.dictationCancelDownload>;
    readonly removeModel: RpcUnaryMethod<typeof WS_METHODS.dictationRemoveModel>;
    readonly warmUp: RpcUnaryNoArgMethod<typeof WS_METHODS.dictationWarmUp>;
    readonly transcribe: RpcUnaryMethod<typeof WS_METHODS.dictationTranscribe>;
  };
  /** Offering this client's browser panel as the page the agent acts on. */
  readonly previewAutomation: {
    readonly connect: RpcInputStreamMethod<typeof WS_METHODS.previewAutomationConnect>;
    readonly respond: RpcUnaryMethod<typeof WS_METHODS.previewAutomationRespond>;
    readonly progress: RpcUnaryMethod<typeof WS_METHODS.previewAutomationProgress>;
    readonly connectClient: RpcInputStreamMethod<typeof WS_METHODS.previewAutomationConnectClient>;
    readonly claim: RpcUnaryMethod<typeof WS_METHODS.previewAutomationClaim>;
    readonly active: RpcUnaryMethod<typeof WS_METHODS.previewAutomationActive>;
  };
  /** The browser's way to the environment's own `localhost`, from another computer. */
  readonly previewLoopback: {
    readonly open: RpcInputStreamMethod<typeof WS_METHODS.previewTunnelOpen>;
    readonly write: RpcUnaryMethod<typeof WS_METHODS.previewTunnelWrite>;
    readonly credit: RpcUnaryMethod<typeof WS_METHODS.previewTunnelCredit>;
    readonly localServers: (
      input?: RpcInput<typeof WS_METHODS.previewLocalServers>,
    ) => ReturnType<RpcUnaryNoArgMethod<typeof WS_METHODS.previewLocalServers>>;
  };
  /** Live remote browser preview over the authenticated environment WebSocket. */
  readonly previewRemote: {
    readonly status: RpcUnaryMethod<typeof WS_METHODS.previewRemoteStatus>;
    readonly command: RpcUnaryMethod<typeof WS_METHODS.previewRemoteCommand>;
  };
  readonly projects: {
    readonly searchEntries: RpcUnaryMethod<typeof WS_METHODS.projectsSearchEntries>;
    readonly writeFile: RpcUnaryMethod<typeof WS_METHODS.projectsWriteFile>;
    readonly restoreOriginal: RpcUnaryMethod<typeof WS_METHODS.projectsRestoreOriginal>;
    readonly listEntries: RpcUnaryMethod<typeof WS_METHODS.projectsListEntries>;
    readonly readFile: RpcUnaryMethod<typeof WS_METHODS.projectsReadFile>;
    readonly readMediaChunk: RpcUnaryMethod<typeof WS_METHODS.projectsReadMediaChunk>;
    readonly favicon: RpcUnaryMethod<typeof WS_METHODS.projectsFavicon>;
  };
  readonly attachments: {
    readonly read: RpcUnaryMethod<typeof WS_METHODS.attachmentsRead>;
  };
  readonly visualizations: {
    readonly read: RpcUnaryMethod<typeof WS_METHODS.visualizationsRead>;
  };
  readonly pages: {
    readonly read: RpcUnaryMethod<typeof WS_METHODS.pagesRead>;
    readonly reportViewerTheme: RpcUnaryMethod<typeof WS_METHODS.pagesReportViewerTheme>;
  };
  readonly commandRuns: {
    readonly start: RpcUnaryMethod<typeof WS_METHODS.commandRunsStart>;
    readonly sendOutput: RpcUnaryMethod<typeof WS_METHODS.commandRunsSendOutput>;
  };
  readonly filesystem: {
    readonly browse: RpcUnaryMethod<typeof WS_METHODS.filesystemBrowse>;
  };
  readonly usage: {
    readonly summary: RpcUnaryMethod<typeof WS_METHODS.usageSummary>;
  };
  readonly sourceControl: {
    readonly lookupRepository: RpcUnaryMethod<typeof WS_METHODS.sourceControlLookupRepository>;
    readonly listRepositories: RpcUnaryMethod<typeof WS_METHODS.sourceControlListRepositories>;
    readonly cloneRepository: (
      input: RpcInput<typeof WS_METHODS.sourceControlCloneRepository>,
      options?: { readonly signal?: AbortSignal },
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.sourceControlCloneRepository>>;
    readonly publishRepository: RpcUnaryMethod<typeof WS_METHODS.sourceControlPublishRepository>;
  };
  readonly shell: {
    readonly openInEditor: (input: {
      readonly cwd: Parameters<LocalApi["shell"]["openInEditor"]>[0];
      readonly editor: Parameters<LocalApi["shell"]["openInEditor"]>[1];
      readonly workspaceRoot?: Parameters<LocalApi["shell"]["openInEditor"]>[2];
    }) => ReturnType<LocalApi["shell"]["openInEditor"]>;
  };
  readonly vcs: {
    readonly pull: RpcUnaryMethod<typeof WS_METHODS.vcsPull>;
    readonly listStashes: RpcUnaryMethod<typeof WS_METHODS.vcsListStashes>;
    readonly createStash: RpcUnaryMethod<typeof WS_METHODS.vcsCreateStash>;
    readonly applyStash: RpcUnaryMethod<typeof WS_METHODS.vcsApplyStash>;
    readonly dropStash: RpcUnaryMethod<typeof WS_METHODS.vcsDropStash>;
    readonly refreshLocalStatus: RpcUnaryMethod<typeof WS_METHODS.vcsRefreshLocalStatus>;
    readonly refreshStatus: RpcUnaryMethod<typeof WS_METHODS.vcsRefreshStatus>;
    /** Only on servers reporting the `remoteStatusRefresh` capability. */
    readonly refreshRemoteStatus: RpcUnaryMethod<typeof WS_METHODS.vcsRefreshRemoteStatus>;
    readonly onStatus: (
      input: RpcInput<typeof WS_METHODS.subscribeVcsStatus>,
      listener: (status: VcsStatusResult) => void,
      options?: StreamSubscriptionOptions,
    ) => () => void;
    readonly listRefs: RpcUnaryMethod<typeof WS_METHODS.vcsListRefs>;
    readonly commitGraph: RpcUnaryMethod<typeof WS_METHODS.vcsCommitGraph>;
    readonly commitDetails: RpcUnaryMethod<typeof WS_METHODS.vcsCommitDetails>;
    readonly workingTreeDiff: RpcUnaryMethod<typeof WS_METHODS.vcsWorkingTreeDiff>;
    readonly readRepositoryFile: RpcUnaryMethod<typeof WS_METHODS.vcsReadRepositoryFile>;
    readonly discardChanges: RpcUnaryMethod<typeof WS_METHODS.vcsDiscardChanges>;
    readonly stageChanges: RpcUnaryMethod<typeof WS_METHODS.vcsStageChanges>;
    readonly unstageChanges: RpcUnaryMethod<typeof WS_METHODS.vcsUnstageChanges>;
    readonly createWorktree: RpcUnaryMethod<typeof WS_METHODS.vcsCreateWorktree>;
    readonly listWorktrees: RpcUnaryMethod<typeof WS_METHODS.vcsListWorktrees>;
    readonly removeWorktree: RpcUnaryMethod<typeof WS_METHODS.vcsRemoveWorktree>;
    readonly previewWorktreeCleanup: RpcUnaryMethod<typeof WS_METHODS.vcsPreviewWorktreeCleanup>;
    readonly runWorktreeCleanup: RpcUnaryMethod<typeof WS_METHODS.vcsRunWorktreeCleanup>;
    readonly listWorktreeSnapshots: RpcUnaryMethod<typeof WS_METHODS.vcsListWorktreeSnapshots>;
    readonly restoreWorktreeSnapshot: RpcUnaryMethod<typeof WS_METHODS.vcsRestoreWorktreeSnapshot>;
    readonly deleteWorktreeSnapshot: RpcUnaryMethod<typeof WS_METHODS.vcsDeleteWorktreeSnapshot>;
    readonly handoffCheckout: RpcUnaryMethod<typeof WS_METHODS.vcsHandoffCheckout>;
    readonly createRef: RpcUnaryMethod<typeof WS_METHODS.vcsCreateRef>;
    readonly createTag: RpcUnaryMethod<typeof WS_METHODS.vcsCreateTag>;
    readonly deleteBranch: RpcUnaryMethod<typeof WS_METHODS.vcsDeleteBranch>;
    readonly switchRef: RpcUnaryMethod<typeof WS_METHODS.vcsSwitchRef>;
    readonly mergeRef: RpcUnaryMethod<typeof WS_METHODS.vcsMergeRef>;
    readonly init: RpcUnaryMethod<typeof WS_METHODS.vcsInit>;
  };
  /**
   * Git-specific workflows. Local repository mechanics live under `vcs`.
   */
  readonly git: {
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitRunStackedActionOptions,
    ) => Promise<GitRunStackedActionResult>;
    readonly inspectForcePush: RpcUnaryMethod<typeof WS_METHODS.gitInspectForcePush>;
    readonly generateCommitMessage: (
      input: GitGenerateCommitMessageInput,
    ) => Promise<GitGenerateCommitMessageResult>;
    readonly preparePullRequestDraft: RpcUnaryMethod<typeof WS_METHODS.gitPreparePullRequestDraft>;
    readonly generatePullRequestDraft: RpcUnaryMethod<
      typeof WS_METHODS.gitGeneratePullRequestDraft
    >;
    readonly resolvePullRequest: RpcUnaryMethod<typeof WS_METHODS.gitResolvePullRequest>;
    readonly preparePullRequestThread: RpcUnaryMethod<
      typeof WS_METHODS.gitPreparePullRequestThread
    >;
    readonly authRemediationPlan: RpcUnaryMethod<typeof WS_METHODS.gitAuthRemediationPlan>;
    readonly applyAuthRemediation: RpcUnaryMethod<typeof WS_METHODS.gitApplyAuthRemediation>;
  };
  /**
   * Pull requests read from the hosting provider through the server. One call
   * covers every eligible project in the environment.
   */
  readonly pullRequests: {
    readonly list: RpcUnaryMethod<typeof WS_METHODS.pullRequestsList>;
    readonly streamList: NonNullable<EnvironmentApi["pullRequests"]["streamList"]>;
    readonly lookup: RpcUnaryMethod<typeof WS_METHODS.pullRequestsLookup>;
    readonly detail: RpcUnaryMethod<typeof WS_METHODS.pullRequestsDetail>;
    readonly activity: RpcUnaryMethod<typeof WS_METHODS.pullRequestsActivity>;
    readonly diff: RpcUnaryMethod<typeof WS_METHODS.pullRequestsDiff>;
    readonly setFileViewed: RpcUnaryMethod<typeof WS_METHODS.pullRequestsSetFileViewed>;
    readonly comment: RpcUnaryMethod<typeof WS_METHODS.pullRequestsComment>;
    readonly runAction: RpcUnaryMethod<typeof WS_METHODS.pullRequestsRunAction>;
    readonly submitReview: RpcUnaryMethod<typeof WS_METHODS.pullRequestsSubmitReview>;
    readonly replyToThread: RpcUnaryMethod<typeof WS_METHODS.pullRequestsReplyToThread>;
    readonly setThreadResolution: RpcUnaryMethod<typeof WS_METHODS.pullRequestsSetThreadResolution>;
    readonly setReaction: RpcUnaryMethod<typeof WS_METHODS.pullRequestsSetReaction>;
    readonly update: RpcUnaryMethod<typeof WS_METHODS.pullRequestsUpdate>;
    readonly updateComment: RpcUnaryMethod<typeof WS_METHODS.pullRequestsUpdateComment>;
    readonly reviewerCandidates: RpcUnaryMethod<typeof WS_METHODS.pullRequestsReviewerCandidates>;
    readonly requestReviewers: RpcUnaryMethod<typeof WS_METHODS.pullRequestsRequestReviewers>;
    /** Only on servers reporting the `pullRequestObservations` capability. */
    readonly subscribeObservations: RpcStreamMethod<
      typeof WS_METHODS.pullRequestsSubscribeObservations
    >;
  };
  /** Issues read across GitHub, GitLab, Azure DevOps, and Jira Cloud through the server. */
  readonly issues: {
    readonly list: RpcUnaryMethod<typeof WS_METHODS.issuesList>;
    readonly detail: RpcUnaryMethod<typeof WS_METHODS.issuesDetail>;
    readonly comments: RpcUnaryMethod<typeof WS_METHODS.issuesComments>;
    readonly candidates: RpcUnaryMethod<typeof WS_METHODS.issuesCandidates>;
    readonly create: RpcUnaryMethod<typeof WS_METHODS.issuesCreate>;
    readonly comment: RpcUnaryMethod<typeof WS_METHODS.issuesComment>;
    readonly update: RpcUnaryMethod<typeof WS_METHODS.issuesUpdate>;
    readonly updateComment: RpcUnaryMethod<typeof WS_METHODS.issuesUpdateComment>;
    readonly setState: RpcUnaryMethod<typeof WS_METHODS.issuesSetState>;
    readonly setReaction: RpcUnaryMethod<typeof WS_METHODS.issuesSetReaction>;
    /** Only on servers reporting the `issuesSeenSync` capability. */
    readonly subscribeSeen: RpcStreamMethod<typeof WS_METHODS.issuesSubscribeSeen>;
    readonly updateSeen: RpcUnaryMethod<typeof WS_METHODS.issuesUpdateSeen>;
    /** Only on servers reporting the `issuesJira` capability. */
    readonly jiraStatus: RpcUnaryNoArgMethod<typeof WS_METHODS.issuesJiraStatus>;
    readonly jiraSaveCredentials: RpcUnaryMethod<typeof WS_METHODS.issuesJiraSaveCredentials>;
    readonly jiraClearCredentials: RpcUnaryMethod<typeof WS_METHODS.issuesJiraClearCredentials>;
  };
  /** Only on servers reporting the `ci` capability. */
  readonly ci: {
    readonly repositories: RpcUnaryNoArgMethod<typeof WS_METHODS.ciRepositories>;
    readonly runs: RpcUnaryMethod<typeof WS_METHODS.ciRuns>;
    readonly run: RpcUnaryMethod<typeof WS_METHODS.ciRun>;
    readonly jobLog: RpcUnaryMethod<typeof WS_METHODS.ciJobLog>;
    readonly workflows: RpcUnaryMethod<typeof WS_METHODS.ciWorkflows>;
    readonly refs: RpcUnaryMethod<typeof WS_METHODS.ciRefs>;
    readonly dispatch: RpcUnaryMethod<typeof WS_METHODS.ciDispatch>;
    readonly runAction: RpcUnaryMethod<typeof WS_METHODS.ciRunAction>;
    readonly insights: RpcUnaryMethod<typeof WS_METHODS.ciInsights>;
    readonly insightJobs: RpcUnaryMethod<typeof WS_METHODS.ciInsightJobs>;
    readonly subscribeAlerts: RpcStreamMethod<typeof WS_METHODS.ciSubscribeAlerts>;
    readonly updateAlerts: RpcUnaryMethod<typeof WS_METHODS.ciUpdateAlerts>;
  };
  readonly server: {
    readonly getConfig: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetConfig>;
    /**
     * Refresh provider snapshots. Pass `{ instanceId }` to refresh a single
     * configured instance; pass no argument (or `{}`) to refresh all.
     */
    readonly refreshProviders: (
      input?: RpcInput<typeof WS_METHODS.serverRefreshProviders>,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverRefreshProviders>>;
    readonly startProviderReview: (
      input: ProviderStartReviewInput,
    ) => Promise<ProviderStartReviewResult>;
    readonly readSubagentTranscript: (
      input: ProviderSubagentTranscriptInput,
    ) => Promise<ProviderSubagentTranscriptResult>;
    readonly readWorkflowRunFile: RpcUnaryMethod<typeof WS_METHODS.serverReadWorkflowRunFile>;
    readonly readWorkflowAgentTranscript: RpcUnaryMethod<
      typeof WS_METHODS.serverReadWorkflowAgentTranscript
    >;
    readonly saveWorkflowCommand: RpcUnaryMethod<typeof WS_METHODS.serverSaveWorkflowCommand>;
    readonly readSwarmState: RpcUnaryMethod<typeof WS_METHODS.serverReadSwarmState>;
    readonly readSwarmMemberTranscript: RpcUnaryMethod<
      typeof WS_METHODS.serverReadSwarmMemberTranscript
    >;
    readonly sendSubagentInput: (
      input: ProviderSubagentInputRequest,
    ) => Promise<ProviderSubagentInputResult>;
    readonly listExternalProviderThreads: (
      input: ProviderExternalThreadListInput,
    ) => Promise<ProviderExternalThreadListResult>;
    readonly importExternalProviderThread: (
      input: ProviderExternalThreadImportInput,
    ) => Promise<ProviderExternalThreadImportResult>;
    readonly consumeProviderRateLimitResetCredit: RpcUnaryMethod<
      typeof WS_METHODS.serverConsumeProviderRateLimitResetCredit
    >;
    readonly setProviderDataSharing: RpcUnaryMethod<typeof WS_METHODS.serverSetProviderDataSharing>;
    readonly fleetUpdate: RpcUnaryMethod<typeof WS_METHODS.serverFleetUpdate>;
    readonly updateProvider: RpcUnaryMethod<typeof WS_METHODS.serverUpdateProvider>;
    readonly addProviderAccount: RpcUnaryMethod<typeof WS_METHODS.serverAddProviderAccount>;
    readonly removeProviderAccount: RpcUnaryMethod<typeof WS_METHODS.serverRemoveProviderAccount>;
    readonly listAcpRegistryAgents: RpcUnaryMethod<typeof WS_METHODS.serverListAcpRegistryAgents>;
    readonly addAcpRegistryAgent: RpcUnaryMethod<typeof WS_METHODS.serverAddAcpRegistryAgent>;
    readonly removeAcpRegistryAgent: RpcUnaryMethod<typeof WS_METHODS.serverRemoveAcpRegistryAgent>;
    readonly resolveProviderUpdateBlockers: RpcUnaryMethod<
      typeof WS_METHODS.serverResolveProviderUpdateBlockers
    >;
    readonly upsertKeybinding: RpcUnaryMethod<typeof WS_METHODS.serverUpsertKeybinding>;
    readonly removeKeybinding: RpcUnaryMethod<typeof WS_METHODS.serverRemoveKeybinding>;
    readonly getSettings: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetSettings>;
    readonly updateSettings: (
      patch: ServerSettingsPatch,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverUpdateSettings>>;
    readonly discoverSourceControl: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverDiscoverSourceControl
    >;
    readonly updateSourceControlTool: RpcUnaryMethod<
      typeof WS_METHODS.serverUpdateSourceControlTool
    >;
    readonly getSourceControlSetup: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverGetSourceControlSetup
    >;
    readonly startGitHubAuth: (
      input?: StartGitHubAuthInput,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverStartGitHubAuth>>;
    readonly cancelGitHubAuth: (
      input?: CancelGitHubAuthInput,
    ) => ReturnType<RpcUnaryMethod<typeof WS_METHODS.serverCancelGitHubAuth>>;
    readonly switchGitHubAccount: RpcUnaryMethod<typeof WS_METHODS.serverSwitchGitHubAccount>;
    readonly startAzureDevOpsAuth: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverStartAzureDevOpsAuth
    >;
    readonly cancelAzureDevOpsAuth: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverCancelAzureDevOpsAuth
    >;
    readonly signInAzureDevOpsPat: RpcUnaryMethod<typeof WS_METHODS.serverSignInAzureDevOpsPat>;
    readonly signOutAzureDevOps: RpcUnaryMethod<typeof WS_METHODS.serverSignOutAzureDevOps>;
    readonly signInSourceControlToken: RpcUnaryMethod<
      typeof WS_METHODS.serverSignInSourceControlToken
    >;
    readonly signOutSourceControlHost: RpcUnaryMethod<
      typeof WS_METHODS.serverSignOutSourceControlHost
    >;
    readonly saveBitbucketCredentials: RpcUnaryMethod<
      typeof WS_METHODS.serverSaveBitbucketCredentials
    >;
    readonly clearBitbucketCredentials: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverClearBitbucketCredentials
    >;
    readonly getReportProblemAccount: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverGetReportProblemAccount
    >;
    readonly reportProblem: RpcUnaryMethod<typeof WS_METHODS.serverReportProblem>;
    readonly getRepositoryStarStatus: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverGetRepositoryStarStatus
    >;
    readonly starRepository: RpcUnaryMethod<typeof WS_METHODS.serverStarRepository>;
    readonly recordSetupEvent: RpcUnaryMethod<typeof WS_METHODS.serverRecordSetupEvent>;
    readonly recordWhatsNewEvent: RpcUnaryMethod<typeof WS_METHODS.serverRecordWhatsNewEvent>;
    readonly listRecentAgentFolders: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverListRecentAgentFolders
    >;
    readonly recordGitHubStarEvent: RpcUnaryMethod<typeof WS_METHODS.serverRecordGitHubStarEvent>;
    readonly getTraceDiagnostics: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetTraceDiagnostics>;
    readonly getProcessDiagnostics: RpcUnaryNoArgMethod<
      typeof WS_METHODS.serverGetProcessDiagnostics
    >;
    readonly getProcessResourceHistory: RpcUnaryMethod<
      typeof WS_METHODS.serverGetProcessResourceHistory
    >;
    readonly getThreadCpuUsage: RpcUnaryNoArgMethod<typeof WS_METHODS.serverGetThreadCpuUsage>;
    readonly signalProcess: RpcUnaryMethod<typeof WS_METHODS.serverSignalProcess>;
    readonly resolveBackgroundRuns: RpcUnaryMethod<typeof WS_METHODS.serverResolveBackgroundRuns>;
    readonly readBackgroundRunOutput: RpcUnaryMethod<
      typeof WS_METHODS.serverReadBackgroundRunOutput
    >;
    readonly readCommandOutput: RpcUnaryMethod<typeof WS_METHODS.serverReadCommandOutput>;
    readonly loadMcpApp: RpcUnaryMethod<typeof WS_METHODS.serverLoadMcpApp>;
    readonly callMcpAppTool: RpcUnaryMethod<typeof WS_METHODS.serverCallMcpAppTool>;
    readonly stopBackgroundRun: RpcUnaryMethod<typeof WS_METHODS.serverStopBackgroundRun>;
    readonly getProviderExtensions: RpcUnaryMethod<typeof WS_METHODS.serverGetProviderExtensions>;
    readonly startProviderExtensionMcpOAuth: RpcUnaryMethod<
      typeof WS_METHODS.serverStartProviderExtensionMcpOAuth
    >;
    readonly getProviderExtensionOperationStatus: RpcUnaryMethod<
      typeof WS_METHODS.serverGetProviderExtensionOperationStatus
    >;
    readonly reloadProviderExtensionMcpServers: RpcUnaryMethod<
      typeof WS_METHODS.serverReloadProviderExtensionMcpServers
    >;
    readonly saveProviderExtensionMcpServer: RpcUnaryMethod<
      typeof WS_METHODS.serverSaveProviderExtensionMcpServer
    >;
    readonly removeProviderExtensionMcpServer: RpcUnaryMethod<
      typeof WS_METHODS.serverRemoveProviderExtensionMcpServer
    >;
    readonly setProviderExtensionMcpServerEnabled: RpcUnaryMethod<
      typeof WS_METHODS.serverSetProviderExtensionMcpServerEnabled
    >;
    readonly setProviderExtensionMcpToolPolicy: RpcUnaryMethod<
      typeof WS_METHODS.serverSetProviderExtensionMcpToolPolicy
    >;
    readonly setProviderExtensionMcpServerPreload: RpcUnaryMethod<
      typeof WS_METHODS.serverSetProviderExtensionMcpServerPreload
    >;
    readonly setProviderExtensionSkillEnabled: RpcUnaryMethod<
      typeof WS_METHODS.serverSetProviderExtensionSkillEnabled
    >;
    readonly readProviderExtensionSkill: RpcUnaryMethod<
      typeof WS_METHODS.serverReadProviderExtensionSkill
    >;
    readonly createProviderExtensionSkill: RpcUnaryMethod<
      typeof WS_METHODS.serverCreateProviderExtensionSkill
    >;
    readonly deleteProviderExtensionSkill: RpcUnaryMethod<
      typeof WS_METHODS.serverDeleteProviderExtensionSkill
    >;
    readonly readProviderExtensionPlugin: RpcUnaryMethod<
      typeof WS_METHODS.serverReadProviderExtensionPlugin
    >;
    readonly installProviderExtensionPlugin: RpcUnaryMethod<
      typeof WS_METHODS.serverInstallProviderExtensionPlugin
    >;
    readonly uninstallProviderExtensionPlugin: RpcUnaryMethod<
      typeof WS_METHODS.serverUninstallProviderExtensionPlugin
    >;
    readonly setProviderExtensionPluginEnabled: RpcUnaryMethod<
      typeof WS_METHODS.serverSetProviderExtensionPluginEnabled
    >;
    readonly updateProviderExtensionPlugin: RpcUnaryMethod<
      typeof WS_METHODS.serverUpdateProviderExtensionPlugin
    >;
    readonly refreshProviderExtensionPluginMarketplaces: RpcUnaryMethod<
      typeof WS_METHODS.serverRefreshProviderExtensionPluginMarketplaces
    >;
    readonly addProviderExtensionMarketplace: RpcUnaryMethod<
      typeof WS_METHODS.serverAddProviderExtensionMarketplace
    >;
    readonly removeProviderExtensionMarketplace: RpcUnaryMethod<
      typeof WS_METHODS.serverRemoveProviderExtensionMarketplace
    >;
    readonly callProviderExtensionMcpTool: RpcUnaryMethod<
      typeof WS_METHODS.serverCallProviderExtensionMcpTool
    >;
    readonly readProviderExtensionMcpResource: RpcUnaryMethod<
      typeof WS_METHODS.serverReadProviderExtensionMcpResource
    >;
    readonly getProviderInstructionFiles: RpcUnaryMethod<
      typeof WS_METHODS.serverGetProviderInstructionFiles
    >;
    readonly writeProviderInstructionFile: RpcUnaryMethod<
      typeof WS_METHODS.serverWriteProviderInstructionFile
    >;
    readonly subscribeConfig: RpcStreamMethod<typeof WS_METHODS.subscribeServerConfig>;
    readonly subscribeLifecycle: RpcStreamMethod<typeof WS_METHODS.subscribeServerLifecycle>;
    /** Only on servers reporting the `stallReports` capability. */
    readonly subscribeStalls: RpcStreamMethod<typeof WS_METHODS.subscribeServerStalls>;
    readonly subscribeAuthAccess: RpcStreamMethod<typeof WS_METHODS.subscribeAuthAccess>;
  };
  /** "Connect a device". Host methods are owner-only on the server. */
  readonly relay: {
    readonly subscribeAccess: RpcStreamMethod<typeof WS_METHODS.subscribeRelayAccess>;
    readonly createInvite: RpcUnaryNoArgMethod<typeof WS_METHODS.relayCreateInvite>;
    readonly cancelInvite: RpcUnaryMethod<typeof WS_METHODS.relayCancelInvite>;
    readonly respondToJoinRequest: RpcUnaryMethod<typeof WS_METHODS.relayRespondToJoinRequest>;
    readonly submitJoin: RpcUnaryMethod<typeof WS_METHODS.relaySubmitJoin>;
    readonly directRoutes: RpcUnaryNoArgMethod<typeof WS_METHODS.relayDirectRoutes>;
  };
  /** Phone alerts: this phone's registration with the computer. */
  readonly push: {
    readonly register: RpcUnaryMethod<typeof WS_METHODS.pushRegister>;
    readonly unregister: RpcUnaryNoArgMethod<typeof WS_METHODS.pushUnregister>;
    readonly sendTest: RpcUnaryNoArgMethod<typeof WS_METHODS.pushSendTest>;
  };
  /** The thread this connection shows, so the computer keeps it quiet. */
  readonly presence: {
    readonly suggestionRetry: RpcInputStreamMethod<typeof WS_METHODS.presenceSuggestionRetry>;
    readonly setViewing: RpcUnaryMethod<typeof WS_METHODS.presenceSetViewing>;
    readonly noteActive: RpcUnaryMethod<typeof WS_METHODS.presenceNoteActive>;
  };
  /** Where a thread's check results stand, on servers reporting `checkReceipts`. */
  readonly checkReceipts: {
    readonly subscribe: RpcInputStreamMethod<typeof WS_METHODS.checkReceiptsSubscribe>;
    readonly refresh: RpcUnaryMethod<typeof WS_METHODS.checkReceiptsRefresh>;
    readonly addToPullRequest: RpcUnaryMethod<typeof WS_METHODS.checkReceiptsAddToPullRequest>;
  };
  /** This computer's theme library, on servers reporting `themes`. */
  readonly themes: {
    readonly subscribe: RpcStreamMethod<typeof WS_METHODS.themesSubscribe>;
    readonly read: RpcUnaryMethod<typeof WS_METHODS.themesRead>;
    readonly save: RpcUnaryMethod<typeof WS_METHODS.themesSave>;
    readonly rename: RpcUnaryMethod<typeof WS_METHODS.themesRename>;
    readonly replace: RpcUnaryMethod<typeof WS_METHODS.themesReplace>;
    readonly remove: RpcUnaryMethod<typeof WS_METHODS.themesDelete>;
    readonly restore: RpcUnaryMethod<typeof WS_METHODS.themesRestore>;
    readonly merge: RpcUnaryMethod<typeof WS_METHODS.themesMerge>;
    /** The shared pick; only on servers whose snapshot carries `pick`. */
    readonly pick: RpcUnaryMethod<typeof WS_METHODS.themesPick>;
    readonly mergePick: RpcUnaryMethod<typeof WS_METHODS.themesMergePick>;
  };
  /** The Showcase, on servers reporting `themeShowcase`. */
  readonly themeShowcase: {
    readonly list: RpcUnaryMethod<typeof WS_METHODS.themeShowcaseList>;
    readonly picture: RpcUnaryMethod<typeof WS_METHODS.themeShowcasePicture>;
    readonly read: RpcUnaryMethod<typeof WS_METHODS.themeShowcaseRead>;
    readonly prepare: RpcUnaryMethod<typeof WS_METHODS.themeShowcasePrepare>;
    readonly submit: RpcUnaryMethod<typeof WS_METHODS.themeShowcaseSubmit>;
    readonly submissions: RpcUnaryMethod<typeof WS_METHODS.themeShowcaseSubmissions>;
    readonly takeBack: RpcUnaryMethod<typeof WS_METHODS.themeShowcaseTakeBack>;
  };
  /** VS Code themes from the Open VSX store, on servers reporting `themeVsCode`. */
  readonly themeVsCode: {
    readonly search: RpcUnaryMethod<typeof WS_METHODS.themeVsCodeSearch>;
    readonly read: RpcUnaryMethod<typeof WS_METHODS.themeVsCodeRead>;
  };
  /** Mac app and real Chrome control (docs/design/native-computer-use-and-chrome.md), on servers reporting `computerControl`. */
  readonly computer: {
    readonly getState: RpcUnaryMethod<typeof WS_METHODS.computerGetState>;
    readonly subscribeState: RpcStreamMethod<typeof WS_METHODS.subscribeComputerState>;
    readonly respondApproval: RpcUnaryMethod<typeof WS_METHODS.computerRespondApproval>;
    readonly refreshApprovalTabs: RpcUnaryMethod<typeof WS_METHODS.computerRefreshApprovalTabs>;
    readonly pauseGrant: RpcUnaryMethod<typeof WS_METHODS.computerPauseGrant>;
    readonly stopGrant: RpcUnaryMethod<typeof WS_METHODS.computerStopGrant>;
    readonly stopAll: RpcUnaryMethod<typeof WS_METHODS.computerStopAll>;
    readonly updateAppList: RpcUnaryMethod<typeof WS_METHODS.computerUpdateAppList>;
    readonly disconnectChrome: RpcUnaryMethod<typeof WS_METHODS.computerDisconnectChrome>;
  };
  /** Simulators and emulators, on servers reporting `devices`. */
  readonly device: {
    readonly list: RpcUnaryMethod<typeof WS_METHODS.deviceList>;
    readonly updateTool: RpcUnaryMethod<typeof WS_METHODS.deviceUpdateTool>;
    readonly open: RpcUnaryMethod<typeof WS_METHODS.deviceOpen>;
    readonly close: RpcUnaryMethod<typeof WS_METHODS.deviceClose>;
    readonly shutdown: RpcUnaryMethod<typeof WS_METHODS.deviceShutdown>;
    readonly detail: RpcUnaryMethod<typeof WS_METHODS.deviceDetail>;
    readonly action: RpcUnaryMethod<typeof WS_METHODS.deviceAction>;
    readonly logs: RpcUnaryMethod<typeof WS_METHODS.deviceLogs>;
    readonly subscribeState: RpcStreamMethod<typeof WS_METHODS.subscribeDeviceState>;
    readonly channelOpen: RpcInputStreamMethod<typeof WS_METHODS.deviceChannelOpen>;
    readonly channelSend: RpcUnaryMethod<typeof WS_METHODS.deviceChannelSend>;
    readonly channelCredit: RpcUnaryMethod<typeof WS_METHODS.deviceChannelCredit>;
  };
  /** This computer's project briefs and notes, on servers reporting `projectContext`. */
  readonly projectContext: {
    readonly subscribe: RpcStreamMethod<typeof WS_METHODS.projectContextSubscribe>;
    readonly setBrief: RpcUnaryMethod<typeof WS_METHODS.projectContextSetBrief>;
    readonly readNote: RpcUnaryMethod<typeof WS_METHODS.projectContextReadNote>;
    readonly changeNote: RpcUnaryMethod<typeof WS_METHODS.projectContextChangeNote>;
  };
  /** This computer's scheduled tasks. */
  readonly scheduledTasks: {
    readonly subscribe: RpcStreamMethod<typeof WS_METHODS.scheduledTasksSubscribe>;
    readonly listRuns: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksListRuns>;
    readonly create: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksCreate>;
    readonly update: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksUpdate>;
    readonly remove: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksDelete>;
    readonly runNow: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksRunNow>;
    readonly respondRequest: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksRespondRequest>;
    /** Event tasks, on servers reporting `eventTasks`. */
    readonly webhookAddress: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksWebhookAddress>;
    readonly rotateWebhookAddress: RpcUnaryMethod<
      typeof WS_METHODS.scheduledTasksRotateWebhookAddress
    >;
    readonly setWebhookSigningSecret: RpcUnaryMethod<
      typeof WS_METHODS.scheduledTasksSetWebhookSigningSecret
    >;
    readonly revealWebhookSigningSecret: RpcUnaryMethod<
      typeof WS_METHODS.scheduledTasksRevealWebhookSigningSecret
    >;
    readonly gitHubContext: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksGitHubContext>;
    readonly connectGitHub: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksConnectGitHub>;
    readonly disconnectGitHub: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksDisconnectGitHub>;
    readonly listWebhookEvents: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksListWebhookEvents>;
    readonly webhookEvent: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksWebhookEvent>;
    readonly testWebhook: RpcUnaryMethod<typeof WS_METHODS.scheduledTasksTestWebhook>;
    readonly runWithWebhookEvent: RpcUnaryMethod<
      typeof WS_METHODS.scheduledTasksRunWithWebhookEvent
    >;
    readonly dismissWebhookAddressChange: RpcUnaryMethod<
      typeof WS_METHODS.scheduledTasksDismissWebhookAddressChange
    >;
  };
  /**
   * Agents' settings changes, answered
   * on the thread's own computer: the card's answer, and the claiming app's
   * report of the device changes it made.
   */
  readonly settingsChange: {
    readonly respond: RpcUnaryMethod<typeof WS_METHODS.settingsChangeRespond>;
    readonly reportDevice: RpcUnaryMethod<typeof WS_METHODS.settingsChangeReportDevice>;
  };
  /**
   * Agents' requests for keys, answered on
   * the thread's own computer: the card's Save or Not now (the value goes
   * wrapped in Redacted, never logged), and Remove now on a saved row.
   */
  readonly secretRequest: {
    readonly respond: RpcUnaryMethod<typeof WS_METHODS.secretRequestRespond>;
    readonly remove: RpcUnaryMethod<typeof WS_METHODS.secretRequestRemove>;
  };
  /**
   * Agents outside Threadlines: owner only,
   * on servers whose descriptor reports `outsideAgents`.
   */
  readonly outsideAgents: {
    readonly subscribe: RpcStreamMethod<typeof WS_METHODS.outsideAgentsSubscribe>;
    readonly approve: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsApprove>;
    readonly deny: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsDeny>;
    readonly denyAll: RpcUnaryNoArgMethod<typeof WS_METHODS.outsideAgentsDenyAll>;
    readonly resumeRequests: RpcUnaryNoArgMethod<typeof WS_METHODS.outsideAgentsResumeRequests>;
    readonly update: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsUpdate>;
    readonly remove: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsRemove>;
    /** A connection's linked computers (docs/design/assistants.md, "Other computers"): asked live. */
    readonly reach: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsReach>;
    readonly reachAsk: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsReachAsk>;
    readonly reachRemove: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsReachRemove>;
    /** Assistants (docs/design/assistants.md): a sign-in code to show, and a key-signed connection. */
    readonly assistantCode: RpcUnaryNoArgMethod<typeof WS_METHODS.outsideAgentsAssistantCode>;
    readonly assistantCodeCancel: RpcUnaryNoArgMethod<
      typeof WS_METHODS.outsideAgentsAssistantCodeCancel
    >;
    readonly createKey: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsCreateKey>;
    /** Web addresses assistants' alerts go to (docs/design/assistants.md, step 4). */
    readonly alertTargetCreate: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsAlertTargetCreate>;
    readonly alertTargetUpdate: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsAlertTargetUpdate>;
    readonly alertTargetSetOn: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsAlertTargetSetOn>;
    readonly alertTargetRemove: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsAlertTargetRemove>;
    readonly alertTargetTest: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsAlertTargetTest>;
    readonly alertTargetSecret: RpcUnaryMethod<typeof WS_METHODS.outsideAgentsAlertTargetSecret>;
  };
  /**
   * Computer links: owner and client sessions alike,
   * on servers whose descriptor reports `computerLinks`.
   */
  readonly links: {
    readonly subscribe: RpcStreamMethod<typeof WS_METHODS.linksSubscribe>;
    readonly createInvite: RpcUnaryMethod<typeof WS_METHODS.linksCreateInvite>;
    readonly accept: RpcUnaryMethod<typeof WS_METHODS.linksAccept>;
    readonly setAccess: RpcUnaryMethod<typeof WS_METHODS.linksSetAccess>;
    readonly remove: RpcUnaryMethod<typeof WS_METHODS.linksRemove>;
    readonly respondRequest: RpcUnaryMethod<typeof WS_METHODS.linksRespondRequest>;
    /** A parent's child on a linked computer, read through the link, where the descriptor reports `linkedThreadRead`. */
    readonly readThread: RpcUnaryMethod<typeof WS_METHODS.linksReadThread>;
    /** Records an anonymous Fleet screen visit when the descriptor reports `fleetViewTelemetry`. */
    readonly noteFleetViewed: RpcUnaryNoArgMethod<typeof WS_METHODS.linksNoteFleetViewed>;
  };
  /**
   * Agents asking to read the user's other chats, on servers whose descriptor
   * reports `chatReads`.
   */
  readonly chatReads: {
    readonly subscribe: RpcStreamMethod<typeof CHAT_READS_WS_METHODS.subscribe>;
    readonly chats: RpcUnaryMethod<typeof CHAT_READS_WS_METHODS.chats>;
    readonly respond: RpcUnaryMethod<typeof CHAT_READS_WS_METHODS.respond>;
    readonly revoke: RpcUnaryMethod<typeof CHAT_READS_WS_METHODS.revoke>;
    readonly nudge: RpcUnaryMethod<typeof CHAT_READS_WS_METHODS.nudge>;
  };
  /**
   * Moving a thread to a linked computer, on
   * servers whose descriptor reports `threadMove`.
   */
  readonly moves: {
    readonly preview: RpcUnaryMethod<typeof WS_METHODS.movesPreview>;
    readonly start: RpcUnaryMethod<typeof WS_METHODS.movesStart>;
    readonly cancel: RpcUnaryMethod<typeof WS_METHODS.movesCancel>;
    /**
     * A move that waits for the thread to be free (Part 3b). Only servers
     * whose preview can say `waitsFor` or an `unreachable` target serve these.
     */
    readonly queue: RpcUnaryMethod<typeof WS_METHODS.movesQueue>;
    readonly unqueue: RpcUnaryMethod<typeof WS_METHODS.movesUnqueue>;
    readonly retry: RpcUnaryMethod<typeof WS_METHODS.movesRetry>;
    /**
     * Several threads at once (Part 3c), on servers whose descriptor reports
     * `threadMoveBatch`; `respondMany` where it reports `threadMoveStagedApproval`.
     */
    readonly previewMany: RpcUnaryMethod<typeof WS_METHODS.movesPreviewMany>;
    readonly queueMany: RpcUnaryMethod<typeof WS_METHODS.movesQueueMany>;
    readonly setMode: RpcUnaryMethod<typeof WS_METHODS.movesSetMode>;
    readonly batchStatus: RpcUnaryMethod<typeof WS_METHODS.movesBatchStatus>;
    readonly respondMany: RpcUnaryMethod<typeof WS_METHODS.movesRespondMany>;
  };
  /** Finding and trying a project's check command, on servers reporting `projectChecks`. */
  readonly projectChecks: {
    readonly inspect: RpcUnaryMethod<typeof WS_METHODS.projectChecksInspect>;
    /** Unsubscribing stops the command. It never runs again by itself. */
    readonly tryCommand: RpcInputStreamMethod<typeof WS_METHODS.projectChecksTry>;
  };
  /** What fills the computer's disk, on servers reporting `storageReport`. */
  readonly storage: {
    readonly readSpace: RpcUnaryMethod<typeof WS_METHODS.storageReadSpace>;
    readonly subscribe: RpcInputStreamMethod<typeof WS_METHODS.storageSubscribe>;
    readonly scan: RpcUnaryMethod<typeof WS_METHODS.storageScan>;
    readonly cancelScan: RpcUnaryMethod<typeof WS_METHODS.storageCancelScan>;
    /** Safe to send again with the same `requestId`. */
    readonly run: RpcUnaryMethod<typeof WS_METHODS.storageRun>;
    readonly useDrive: RpcUnaryMethod<typeof WS_METHODS.storageUseDrive>;
    readonly movePictures: RpcUnaryMethod<typeof WS_METHODS.storageMovePictures>;
    /** Drives that ran low, on servers reporting `lowSpaceWarnings`. */
    readonly subscribeLowSpace: RpcStreamMethod<typeof WS_METHODS.storageSubscribeLowSpace>;
    readonly markLowSpaceSeen: RpcUnaryMethod<typeof WS_METHODS.storageMarkLowSpaceSeen>;
  };
  /** A project's own ports in each worktree, on servers reporting `worktreePorts`. */
  readonly worktreePorts: {
    readonly inspect: RpcUnaryMethod<typeof WS_METHODS.worktreePortsInspect>;
  };
  /**
   * Setting up a project on another computer,
   * on servers whose descriptor reports `projectSetup`: `source` and
   * `readFiles` on the computer that has the project, the rest on the one
   * that gets a copy.
   */
  readonly projectSetups: {
    readonly source: RpcUnaryMethod<typeof WS_METHODS.projectSetupsSource>;
    readonly readFiles: RpcUnaryMethod<typeof WS_METHODS.projectSetupsReadFiles>;
    readonly inspectDestination: RpcUnaryMethod<typeof WS_METHODS.projectSetupsInspectDestination>;
    readonly start: RpcUnaryMethod<typeof WS_METHODS.projectSetupsStart>;
    readonly cancel: RpcUnaryMethod<typeof WS_METHODS.projectSetupsCancel>;
    readonly dismiss: RpcUnaryMethod<typeof WS_METHODS.projectSetupsDismiss>;
    readonly subscribe: RpcStreamMethod<typeof WS_METHODS.projectSetupsSubscribe>;
  };
  readonly orchestration: {
    readonly dispatchCommand: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.dispatchCommand>;
    readonly warmUpTurn: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.warmUpTurn>;
    readonly setChoiceDraft: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.setChoiceDraft>;
    readonly subscribeChoiceDraft: RpcInputStreamMethod<
      typeof ORCHESTRATION_WS_METHODS.subscribeChoiceDraft
    >;
    readonly warmUpStandby: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.warmUpStandby>;
    readonly getTurnDiff: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.getTurnDiff>;
    readonly getFullThreadDiff: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.getFullThreadDiff>;
    readonly getTurnFile: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.getTurnFile>;
    readonly listProjectMedia: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.listProjectMedia>;
    readonly readChatMedia: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.readChatMedia>;
    readonly getRevertPlan: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.getRevertPlan>;
    readonly readArchivedThread: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.readArchivedThread>;
    readonly searchThreads: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.searchThreads>;
    readonly getTurnActivities: RpcUnaryMethod<typeof ORCHESTRATION_WS_METHODS.getTurnActivities>;
    readonly getArchivedShellSnapshot: RpcUnaryNoArgMethod<
      typeof ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot
    >;
    readonly estimateThreadStorage: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.estimateThreadStorage
    >;
    readonly measureDeletedThreadRecovery: RpcUnaryMethod<
      typeof ORCHESTRATION_WS_METHODS.measureDeletedThreadRecovery
    >;
    readonly subscribeShell: RpcStreamMethod<typeof ORCHESTRATION_WS_METHODS.subscribeShell>;
    readonly subscribeThread: RpcInputStreamMethod<typeof ORCHESTRATION_WS_METHODS.subscribeThread>;
  };
}

const DISPATCH_ATTEMPT_TIMEOUT_BASE_MS = 25_000;
// Image attachments travel inline as data URLs inside the command payload,
// so a turn.start can be tens of megabytes on a slow mobile uplink. Scale
// the per-attempt timeout with payload size so a legitimately slow upload
// is not killed and pointlessly re-sent from scratch.
const DISPATCH_ATTEMPT_TIMEOUT_PER_UPLOAD_MB_MS = 20_000;
const DISPATCH_ATTEMPT_TIMEOUT_MAX_MS = 180_000;

export function estimateCommandUploadChars(command: unknown): number {
  if (typeof command !== "object" || command === null || !("message" in command)) {
    return 0;
  }
  const message = (command as { readonly message?: unknown }).message;
  if (typeof message !== "object" || message === null || !("attachments" in message)) {
    return 0;
  }
  const attachments = (message as { readonly attachments?: unknown }).attachments;
  if (!Array.isArray(attachments)) {
    return 0;
  }
  let totalChars = 0;
  for (const attachment of attachments) {
    if (typeof attachment !== "object" || attachment === null || !("dataUrl" in attachment)) {
      continue;
    }
    const dataUrl = (attachment as { readonly dataUrl?: unknown }).dataUrl;
    if (typeof dataUrl === "string") {
      totalChars += dataUrl.length;
    }
  }
  return totalChars;
}

export function dispatchCommandRetryOptions(command: unknown): {
  readonly label: string;
  readonly attemptTimeoutMs: number;
  readonly totalBudgetMs: number;
} {
  const uploadChars = estimateCommandUploadChars(command);
  const attemptTimeoutMs = Math.min(
    DISPATCH_ATTEMPT_TIMEOUT_MAX_MS,
    DISPATCH_ATTEMPT_TIMEOUT_BASE_MS +
      Math.ceil(uploadChars / 1_000_000) * DISPATCH_ATTEMPT_TIMEOUT_PER_UPLOAD_MB_MS,
  );
  return {
    label: ORCHESTRATION_WS_METHODS.dispatchCommand,
    attemptTimeoutMs,
    totalBudgetMs: attemptTimeoutMs * 3 + 15_000,
  };
}

function isRealtimeStartCommand(command: unknown): boolean {
  return (
    typeof command === "object" &&
    command !== null &&
    "type" in command &&
    command.type === "thread.realtime.start"
  );
}

export function createWsRpcClient(transport: WsTransport): WsRpcClient {
  return {
    dispose: () => transport.dispose(),
    reconnect: async () => {
      // Another computer's reconnect leaves this computer's backoff alone.
      if (transport.reportsAppConnection !== false) resetWsReconnectBackoff();
      await transport.reconnect();
    },
    isHeartbeatFresh: () => transport.isHeartbeatFresh(),
    probeHostLiveness: (minQuietMs?: number) => transport.probeHostLiveness(minQuietMs),
    terminal: {
      open: (input) => transport.request((client) => client[WS_METHODS.terminalOpen](input)),
      write: (input) => transport.request((client) => client[WS_METHODS.terminalWrite](input)),
      resize: (input) => transport.request((client) => client[WS_METHODS.terminalResize](input)),
      clear: (input) => transport.request((client) => client[WS_METHODS.terminalClear](input)),
      restart: (input) => transport.request((client) => client[WS_METHODS.terminalRestart](input)),
      close: (input) => transport.request((client) => client[WS_METHODS.terminalClose](input)),
      resolveInterrupted: (input) =>
        transport.request((client) => client[WS_METHODS.terminalResolveInterrupted](input)),
      resolvePortInUse: (input) =>
        transport.request((client) => client[WS_METHODS.terminalResolvePortInUse](input)),
      onEvent: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.subscribeTerminalEvents](input),
          listener,
          {
            ...options,
            tag: WS_METHODS.subscribeTerminalEvents,
          },
        ),
    },
    providerAuth: {
      start: (input) => transport.request((client) => client[WS_METHODS.providerAuthStart](input)),
      write: (input) => transport.request((client) => client[WS_METHODS.providerAuthWrite](input)),
      resize: (input) =>
        transport.request((client) => client[WS_METHODS.providerAuthResize](input)),
      stop: (input) => transport.request((client) => client[WS_METHODS.providerAuthStop](input)),
      respond: (input) =>
        transport.request((client) => client[WS_METHODS.providerAuthRespond](input)),
      subscribe: (input, listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.providerAuthSubscribe](input), listener, {
          tag: WS_METHODS.providerAuthSubscribe,
          ...options,
        }),
    },
    realtime: {
      appendAudio: (input) =>
        transport.request((client) => client[WS_METHODS.realtimeAppendAudio](input)),
      subscribeAudio: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.realtimeSubscribeAudio](input),
          listener,
          {
            tag: WS_METHODS.realtimeSubscribeAudio,
            resubscribe: false,
            ...(options?.onComplete ? { onComplete: options.onComplete } : {}),
          },
        ),
    },
    dictation: {
      // Status drives whether the mic records or opens the setup popover, so
      // it has to survive a reconnect without the composer being remounted.
      subscribeStatus: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.dictationSubscribeStatus]({}), listener, {
          ...options,
          tag: WS_METHODS.dictationSubscribeStatus,
          resubscribe: true,
        }),
      downloadModel: (input) =>
        transport.request((client) => client[WS_METHODS.dictationDownloadModel](input)),
      cancelDownload: (input) =>
        transport.request((client) => client[WS_METHODS.dictationCancelDownload](input)),
      removeModel: (input) =>
        transport.request((client) => client[WS_METHODS.dictationRemoveModel](input)),
      warmUp: () => transport.request((client) => client[WS_METHODS.dictationWarmUp]({})),
      transcribe: (input) =>
        transport.request((client) => client[WS_METHODS.dictationTranscribe](input)),
    },
    previewAutomation: {
      connect: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.previewAutomationConnect](input),
          listener,
          {
            tag: WS_METHODS.previewAutomationConnect,
            ...options,
          },
        ),
      respond: (input) =>
        transport.request((client) => client[WS_METHODS.previewAutomationRespond](input)),
      progress: (input) =>
        transport.request((client) => client[WS_METHODS.previewAutomationProgress](input)),
      connectClient: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.previewAutomationConnectClient](input),
          listener,
          {
            tag: WS_METHODS.previewAutomationConnectClient,
            ...options,
          },
        ),
      claim: (input) =>
        transport.request((client) => client[WS_METHODS.previewAutomationClaim](input)),
      active: (input) =>
        transport.request((client) => client[WS_METHODS.previewAutomationActive](input)),
    },
    previewLoopback: {
      // A byte stream cannot pick up where it left off: when the connection
      // drops, the tunnel ends and the page sees its connection close.
      open: (input, listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.previewTunnelOpen](input), listener, {
          tag: WS_METHODS.previewTunnelOpen,
          resubscribe: false,
          ...(options?.onComplete ? { onComplete: options.onComplete } : {}),
        }),
      write: (input) => transport.request((client) => client[WS_METHODS.previewTunnelWrite](input)),
      credit: (input) =>
        transport.request((client) => client[WS_METHODS.previewTunnelCredit](input)),
      localServers: (input) =>
        transport.request((client) =>
          client[WS_METHODS.previewLocalServers](
            input?.threadId === undefined ? {} : { threadId: input.threadId },
          ),
        ),
    },
    previewRemote: {
      status: (input) =>
        transport.request((client) => client[WS_METHODS.previewRemoteStatus](input)),
      command: (input) =>
        transport.request((client) => client[WS_METHODS.previewRemoteCommand](input)),
    },
    projects: {
      searchEntries: (input) =>
        transport.request((client) => client[WS_METHODS.projectsSearchEntries](input)),
      writeFile: (input) =>
        transport.request((client) => client[WS_METHODS.projectsWriteFile](input)),
      restoreOriginal: (input) =>
        transport.request((client) => client[WS_METHODS.projectsRestoreOriginal](input)),
      listEntries: (input) =>
        transport.request((client) => client[WS_METHODS.projectsListEntries](input)),
      readFile: (input) =>
        transport.request((client) => client[WS_METHODS.projectsReadFile](input)),
      readMediaChunk: (input) =>
        transport.request((client) => client[WS_METHODS.projectsReadMediaChunk](input)),
      favicon: (input) => transport.request((client) => client[WS_METHODS.projectsFavicon](input)),
    },
    attachments: {
      // Pure read, so retrying across relay churn is safe; phones fetch
      // previews this way and their sockets drop constantly.
      read: (input) =>
        transport.requestWithReconnectRetry((client) => client[WS_METHODS.attachmentsRead](input), {
          label: WS_METHODS.attachmentsRead,
        }),
    },
    visualizations: {
      read: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.visualizationsRead](input),
          { label: WS_METHODS.visualizationsRead },
        ),
    },
    pages: {
      read: (input) =>
        transport.requestWithReconnectRetry((client) => client[WS_METHODS.pagesRead](input), {
          label: WS_METHODS.pagesRead,
        }),
      reportViewerTheme: (input) =>
        transport.request((client) => client[WS_METHODS.pagesReportViewerTheme](input)),
    },
    // Not retried on reconnect: a start opens a terminal, a send sends a message.
    commandRuns: {
      start: (input) => transport.request((client) => client[WS_METHODS.commandRunsStart](input)),
      sendOutput: (input) =>
        transport.request((client) => client[WS_METHODS.commandRunsSendOutput](input)),
    },
    filesystem: {
      browse: (input) => transport.request((client) => client[WS_METHODS.filesystemBrowse](input)),
    },
    usage: {
      // Pure read that lands in the busiest seconds after launch, when a missed
      // heartbeat drops the socket; a plain request would just fail there. A
      // cold transcript scan can take a minute on a slow disk, so one attempt
      // gets two. An interrupted scan keeps the files it already parsed.
      summary: (input) =>
        transport.requestWithReconnectRetry((client) => client[WS_METHODS.usageSummary](input), {
          label: WS_METHODS.usageSummary,
          attemptTimeoutMs: 120_000,
          totalBudgetMs: 180_000,
        }),
    },
    sourceControl: {
      lookupRepository: (input) =>
        transport.request((client) => client[WS_METHODS.sourceControlLookupRepository](input)),
      listRepositories: (input) =>
        transport.request((client) => client[WS_METHODS.sourceControlListRepositories](input)),
      cloneRepository: (input, options) =>
        transport.request(
          (client) => client[WS_METHODS.sourceControlCloneRepository](input),
          options,
        ),
      publishRepository: (input) =>
        transport.request((client) => client[WS_METHODS.sourceControlPublishRepository](input)),
    },
    shell: {
      openInEditor: (input) =>
        transport.request((client) => client[WS_METHODS.shellOpenInEditor](input)),
    },
    vcs: {
      pull: (input) => transport.request((client) => client[WS_METHODS.vcsPull](input)),
      listStashes: (input) =>
        transport.request((client) => client[WS_METHODS.vcsListStashes](input)),
      createStash: (input) =>
        transport.request((client) => client[WS_METHODS.vcsCreateStash](input)),
      applyStash: (input) => transport.request((client) => client[WS_METHODS.vcsApplyStash](input)),
      dropStash: (input) => transport.request((client) => client[WS_METHODS.vcsDropStash](input)),
      refreshLocalStatus: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRefreshLocalStatus](input)),
      refreshStatus: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRefreshStatus](input)),
      refreshRemoteStatus: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRefreshRemoteStatus](input)),
      onStatus: (input, listener, options) => {
        let current: VcsStatusResult | null = null;
        return transport.subscribe(
          (client) => client[WS_METHODS.subscribeVcsStatus](input),
          (event: VcsStatusStreamEvent) => {
            current = applyGitStatusStreamEvent(current, event);
            listener(current);
          },
          { ...options, tag: WS_METHODS.subscribeVcsStatus },
        );
      },
      listRefs: (input) => transport.request((client) => client[WS_METHODS.vcsListRefs](input)),
      commitGraph: (input) =>
        transport.request((client) => client[WS_METHODS.vcsCommitGraph](input)),
      commitDetails: (input) =>
        transport.request((client) => client[WS_METHODS.vcsCommitDetails](input)),
      workingTreeDiff: (input) =>
        transport.request((client) => client[WS_METHODS.vcsWorkingTreeDiff](input)),
      readRepositoryFile: (input) =>
        transport.request((client) => client[WS_METHODS.vcsReadRepositoryFile](input)),
      discardChanges: (input) =>
        transport.request((client) => client[WS_METHODS.vcsDiscardChanges](input)),
      stageChanges: (input) =>
        transport.request((client) => client[WS_METHODS.vcsStageChanges](input)),
      unstageChanges: (input) =>
        transport.request((client) => client[WS_METHODS.vcsUnstageChanges](input)),
      createWorktree: (input) =>
        transport.request((client) => client[WS_METHODS.vcsCreateWorktree](input)),
      listWorktrees: (input) =>
        transport.request((client) => client[WS_METHODS.vcsListWorktrees](input)),
      removeWorktree: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRemoveWorktree](input)),
      previewWorktreeCleanup: (input) =>
        transport.request((client) => client[WS_METHODS.vcsPreviewWorktreeCleanup](input)),
      runWorktreeCleanup: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRunWorktreeCleanup](input)),
      listWorktreeSnapshots: (input) =>
        transport.request((client) => client[WS_METHODS.vcsListWorktreeSnapshots](input)),
      restoreWorktreeSnapshot: (input) =>
        transport.request((client) => client[WS_METHODS.vcsRestoreWorktreeSnapshot](input)),
      deleteWorktreeSnapshot: (input) =>
        transport.request((client) => client[WS_METHODS.vcsDeleteWorktreeSnapshot](input)),
      handoffCheckout: (input) =>
        transport.request((client) => client[WS_METHODS.vcsHandoffCheckout](input)),
      createRef: (input) => transport.request((client) => client[WS_METHODS.vcsCreateRef](input)),
      createTag: (input) => transport.request((client) => client[WS_METHODS.vcsCreateTag](input)),
      deleteBranch: (input) =>
        transport.request((client) => client[WS_METHODS.vcsDeleteBranch](input)),
      switchRef: (input) => transport.request((client) => client[WS_METHODS.vcsSwitchRef](input)),
      mergeRef: (input) => transport.request((client) => client[WS_METHODS.vcsMergeRef](input)),
      init: (input) => transport.request((client) => client[WS_METHODS.vcsInit](input)),
    },
    git: {
      runStackedAction: async (input, options) => {
        let result: GitRunStackedActionResult | null = null;

        await transport.requestStream(
          (client) => client[WS_METHODS.gitRunStackedAction](input),
          (event) => {
            options?.onProgress?.(event);
            if (event.kind === "action_finished") {
              result = event.result;
            }
          },
        );

        if (result) {
          return result;
        }

        throw new Error("Git action stream completed without a final result.");
      },
      inspectForcePush: (input) =>
        transport.request((client) => client[WS_METHODS.gitInspectForcePush](input)),
      generateCommitMessage: (input) =>
        transport.request((client) => client[WS_METHODS.gitGenerateCommitMessage](input)),
      preparePullRequestDraft: (input) =>
        transport.request((client) => client[WS_METHODS.gitPreparePullRequestDraft](input)),
      generatePullRequestDraft: (input) =>
        transport.request((client) => client[WS_METHODS.gitGeneratePullRequestDraft](input)),
      resolvePullRequest: (input) =>
        transport.request((client) => client[WS_METHODS.gitResolvePullRequest](input)),
      preparePullRequestThread: (input) =>
        transport.request((client) => client[WS_METHODS.gitPreparePullRequestThread](input)),
      authRemediationPlan: (input) =>
        transport.request((client) => client[WS_METHODS.gitAuthRemediationPlan](input)),
      applyAuthRemediation: (input) =>
        transport.request((client) => client[WS_METHODS.gitApplyAuthRemediation](input)),
    },
    pullRequests: {
      list: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsList](input), {
          timeout: LIST_REQUEST_TIMEOUT,
        }),
      streamList: async (input, onProgress) => {
        const projects: Array<PullRequestListResult["entries"]> = [];
        let result: PullRequestListResult | undefined;
        await transport.requestStream(
          (client) => client[WS_METHODS.pullRequestsStreamList](input),
          (event) => {
            if (event.kind === "project") {
              projects[event.index] = event.entries;
              onProgress({ viewer: event.viewer, entries: projects.flat(), errors: [] });
            } else {
              result =
                projects.length === 0
                  ? event.result
                  : {
                      ...event.result,
                      entries: [...projects.flat(), ...event.result.entries],
                    };
            }
          },
        );
        if (!result) throw new Error("Pull request stream ended without a final result.");
        return result;
      },
      lookup: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsLookup](input)),
      subscribeObservations: (listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.pullRequestsSubscribeObservations]({}),
          listener,
          { ...options, tag: WS_METHODS.pullRequestsSubscribeObservations },
        ),
      detail: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsDetail](input)),
      activity: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsActivity](input)),
      diff: (input) => transport.request((client) => client[WS_METHODS.pullRequestsDiff](input)),
      setFileViewed: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsSetFileViewed](input)),
      comment: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsComment](input)),
      runAction: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsRunAction](input)),
      submitReview: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsSubmitReview](input)),
      replyToThread: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsReplyToThread](input)),
      setThreadResolution: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsSetThreadResolution](input)),
      setReaction: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsSetReaction](input)),
      update: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsUpdate](input)),
      updateComment: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsUpdateComment](input)),
      reviewerCandidates: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsReviewerCandidates](input)),
      requestReviewers: (input) =>
        transport.request((client) => client[WS_METHODS.pullRequestsRequestReviewers](input)),
    },
    issues: {
      list: (input) =>
        transport.request((client) => client[WS_METHODS.issuesList](input), {
          timeout: LIST_REQUEST_TIMEOUT,
        }),
      detail: (input) => transport.request((client) => client[WS_METHODS.issuesDetail](input)),
      comments: (input) => transport.request((client) => client[WS_METHODS.issuesComments](input)),
      candidates: (input) =>
        transport.request((client) => client[WS_METHODS.issuesCandidates](input)),
      create: (input) => transport.request((client) => client[WS_METHODS.issuesCreate](input)),
      comment: (input) => transport.request((client) => client[WS_METHODS.issuesComment](input)),
      update: (input) => transport.request((client) => client[WS_METHODS.issuesUpdate](input)),
      updateComment: (input) =>
        transport.request((client) => client[WS_METHODS.issuesUpdateComment](input)),
      setState: (input) => transport.request((client) => client[WS_METHODS.issuesSetState](input)),
      setReaction: (input) =>
        transport.request((client) => client[WS_METHODS.issuesSetReaction](input)),
      subscribeSeen: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.issuesSubscribeSeen]({}), listener, {
          ...options,
          tag: WS_METHODS.issuesSubscribeSeen,
        }),
      updateSeen: (input) =>
        transport.request((client) => client[WS_METHODS.issuesUpdateSeen](input)),
      jiraStatus: () => transport.request((client) => client[WS_METHODS.issuesJiraStatus]({})),
      jiraSaveCredentials: (input) =>
        transport.request((client) => client[WS_METHODS.issuesJiraSaveCredentials](input)),
      jiraClearCredentials: (input) =>
        transport.request((client) => client[WS_METHODS.issuesJiraClearCredentials](input)),
    },
    ci: {
      repositories: () =>
        transport.request((client) => client[WS_METHODS.ciRepositories]({ allHosts: true })),
      runs: (input) =>
        transport.request((client) => client[WS_METHODS.ciRuns](input), {
          timeout: LIST_REQUEST_TIMEOUT,
        }),
      run: (input) => transport.request((client) => client[WS_METHODS.ciRun](input)),
      jobLog: (input) =>
        transport.request((client) => client[WS_METHODS.ciJobLog](input), {
          timeout: LIST_REQUEST_TIMEOUT,
        }),
      workflows: (input) => transport.request((client) => client[WS_METHODS.ciWorkflows](input)),
      refs: (input) => transport.request((client) => client[WS_METHODS.ciRefs](input)),
      dispatch: (input) => transport.request((client) => client[WS_METHODS.ciDispatch](input)),
      runAction: (input) => transport.request((client) => client[WS_METHODS.ciRunAction](input)),
      insights: (input) =>
        transport.request((client) => client[WS_METHODS.ciInsights](input), {
          timeout: LIST_REQUEST_TIMEOUT,
        }),
      insightJobs: (input) =>
        transport.request((client) => client[WS_METHODS.ciInsightJobs](input), {
          timeout: LIST_REQUEST_TIMEOUT,
        }),
      subscribeAlerts: (listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.ciSubscribeAlerts]({ allHosts: true }),
          listener,
          { ...options, tag: WS_METHODS.ciSubscribeAlerts },
        ),
      updateAlerts: (input) =>
        transport.request((client) => client[WS_METHODS.ciUpdateAlerts](input)),
    },
    server: {
      // Pure read, and the only thing standing between adding a computer and a
      // closed dialog. A plain request is pinned to the transport session it
      // started on, so a socket drop or session swap mid-pairing left it
      // pending forever and the dialog stuck on "Adding...".
      getConfig: () =>
        transport.requestWithReconnectRetry((client) => client[WS_METHODS.serverGetConfig]({}), {
          label: WS_METHODS.serverGetConfig,
          // Tighter than the shared default: this is a small read that gates a
          // modal, so failing loudly beats spinning.
          attemptTimeoutMs: 10_000,
          totalBudgetMs: 30_000,
        }),
      refreshProviders: (input) =>
        transport.request((client) => client[WS_METHODS.serverRefreshProviders](input ?? {})),
      startProviderReview: (input) =>
        transport.request((client) => client[WS_METHODS.serverStartProviderReview](input)),
      readSubagentTranscript: (input) =>
        transport.request((client) => client[WS_METHODS.serverReadSubagentTranscript](input)),
      readWorkflowRunFile: (input) =>
        transport.request((client) => client[WS_METHODS.serverReadWorkflowRunFile](input)),
      readWorkflowAgentTranscript: (input) =>
        transport.request((client) => client[WS_METHODS.serverReadWorkflowAgentTranscript](input)),
      saveWorkflowCommand: (input) =>
        transport.request((client) => client[WS_METHODS.serverSaveWorkflowCommand](input)),
      readSwarmState: (input) =>
        transport.request((client) => client[WS_METHODS.serverReadSwarmState](input)),
      readSwarmMemberTranscript: (input) =>
        transport.request((client) => client[WS_METHODS.serverReadSwarmMemberTranscript](input)),
      sendSubagentInput: (input) =>
        transport.request((client) => client[WS_METHODS.serverSendSubagentInput](input)),
      listExternalProviderThreads: (input) =>
        transport.request((client) => client[WS_METHODS.serverListExternalProviderThreads](input)),
      importExternalProviderThread: (input) =>
        transport.request((client) => client[WS_METHODS.serverImportExternalProviderThread](input)),
      consumeProviderRateLimitResetCredit: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverConsumeProviderRateLimitResetCredit](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      setProviderDataSharing: (input) =>
        transport.request((client) => client[WS_METHODS.serverSetProviderDataSharing](input)),
      fleetUpdate: (input) =>
        transport.request((client) => client[WS_METHODS.serverFleetUpdate](input)),
      updateProvider: (input) =>
        transport.request((client) => client[WS_METHODS.serverUpdateProvider](input)),
      addProviderAccount: (input) =>
        transport.request((client) => client[WS_METHODS.serverAddProviderAccount](input)),
      removeProviderAccount: (input) =>
        transport.request((client) => client[WS_METHODS.serverRemoveProviderAccount](input)),
      listAcpRegistryAgents: (input) =>
        transport.request((client) => client[WS_METHODS.serverListAcpRegistryAgents](input)),
      addAcpRegistryAgent: (input) =>
        transport.request((client) => client[WS_METHODS.serverAddAcpRegistryAgent](input)),
      removeAcpRegistryAgent: (input) =>
        transport.request((client) => client[WS_METHODS.serverRemoveAcpRegistryAgent](input)),
      resolveProviderUpdateBlockers: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverResolveProviderUpdateBlockers](input),
        ),
      upsertKeybinding: (input) =>
        transport.request((client) => client[WS_METHODS.serverUpsertKeybinding](input)),
      removeKeybinding: (input) =>
        transport.request((client) => client[WS_METHODS.serverRemoveKeybinding](input)),
      getSettings: () => transport.request((client) => client[WS_METHODS.serverGetSettings]({})),
      updateSettings: (patch) =>
        transport.request((client) => client[WS_METHODS.serverUpdateSettings]({ patch })),
      discoverSourceControl: () =>
        transport.request((client) => client[WS_METHODS.serverDiscoverSourceControl]({})),
      updateSourceControlTool: (input) =>
        transport.request((client) => client[WS_METHODS.serverUpdateSourceControlTool](input)),
      getSourceControlSetup: () =>
        transport.request((client) => client[WS_METHODS.serverGetSourceControlSetup]({})),
      startGitHubAuth: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverStartGitHubAuth](input?.host ? { host: input.host } : {}),
        ),
      cancelGitHubAuth: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverCancelGitHubAuth](input?.host ? { host: input.host } : {}),
        ),
      switchGitHubAccount: (input) =>
        transport.request((client) => client[WS_METHODS.serverSwitchGitHubAccount](input)),
      startAzureDevOpsAuth: () =>
        transport.request((client) => client[WS_METHODS.serverStartAzureDevOpsAuth]({})),
      cancelAzureDevOpsAuth: () =>
        transport.request((client) => client[WS_METHODS.serverCancelAzureDevOpsAuth]({})),
      signInAzureDevOpsPat: (input) =>
        transport.request((client) => client[WS_METHODS.serverSignInAzureDevOpsPat](input)),
      signOutAzureDevOps: (input) =>
        transport.request((client) => client[WS_METHODS.serverSignOutAzureDevOps](input)),
      signInSourceControlToken: (input) =>
        transport.request((client) => client[WS_METHODS.serverSignInSourceControlToken](input)),
      signOutSourceControlHost: (input) =>
        transport.request((client) => client[WS_METHODS.serverSignOutSourceControlHost](input)),
      saveBitbucketCredentials: (input) =>
        transport.request((client) => client[WS_METHODS.serverSaveBitbucketCredentials](input)),
      clearBitbucketCredentials: () =>
        transport.request((client) => client[WS_METHODS.serverClearBitbucketCredentials]({})),
      getReportProblemAccount: () =>
        transport.request((client) => client[WS_METHODS.serverGetReportProblemAccount]({})),
      reportProblem: (input) =>
        transport.request((client) => client[WS_METHODS.serverReportProblem](input)),
      getRepositoryStarStatus: () =>
        transport.request((client) => client[WS_METHODS.serverGetRepositoryStarStatus]({})),
      starRepository: (input) =>
        transport.request((client) => client[WS_METHODS.serverStarRepository](input)),
      recordSetupEvent: (input) =>
        transport.request((client) => client[WS_METHODS.serverRecordSetupEvent](input)),
      recordWhatsNewEvent: (input) =>
        transport.request((client) => client[WS_METHODS.serverRecordWhatsNewEvent](input)),
      listRecentAgentFolders: () =>
        transport.request((client) => client[WS_METHODS.serverListRecentAgentFolders]({})),
      recordGitHubStarEvent: (input) =>
        transport.request((client) => client[WS_METHODS.serverRecordGitHubStarEvent](input)),
      getTraceDiagnostics: () =>
        transport.request((client) =>
          client[WS_METHODS.serverGetTraceDiagnostics]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      getProcessDiagnostics: () =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProcessDiagnostics]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      getProcessResourceHistory: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProcessResourceHistory](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      getThreadCpuUsage: () =>
        transport.request((client) =>
          client[WS_METHODS.serverGetThreadCpuUsage]({}).pipe(Effect.withTracerEnabled(false)),
        ),
      signalProcess: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSignalProcess](input).pipe(Effect.withTracerEnabled(false)),
        ),
      resolveBackgroundRuns: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverResolveBackgroundRuns](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      stopBackgroundRun: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverStopBackgroundRun](input).pipe(Effect.withTracerEnabled(false)),
        ),
      // Polled while a row is on screen: a read that hangs is cancelled
      // rather than left waiting, so polls never pile up behind it.
      readBackgroundRunOutput: (input) =>
        transport.request(
          (client) =>
            client[WS_METHODS.serverReadBackgroundRunOutput](input).pipe(
              Effect.withTracerEnabled(false),
            ),
          { timeout: OUTPUT_READ_TIMEOUT },
        ),
      readCommandOutput: (input) =>
        transport.request(
          (client) =>
            client[WS_METHODS.serverReadCommandOutput](input).pipe(Effect.withTracerEnabled(false)),
          { timeout: OUTPUT_READ_TIMEOUT },
        ),
      // A card's view may load through an agent session started for it, and a
      // tool call an app makes runs as long as the tool does.
      loadMcpApp: (input) =>
        transport.request((client) => client[WS_METHODS.serverLoadMcpApp](input), {
          timeout: MCP_APP_REQUEST_TIMEOUT,
        }),
      callMcpAppTool: (input) =>
        transport.request((client) => client[WS_METHODS.serverCallMcpAppTool](input), {
          timeout: MCP_APP_REQUEST_TIMEOUT,
        }),
      // Pure read. A plain request lost to a dropped socket left the plugins page empty with no
      // error until it remounted. With MCP and apps included the server may legitimately take
      // most of a minute, so one attempt gets that long.
      getProviderExtensions: (input) =>
        transport.requestWithReconnectRetry(
          (client) =>
            client[WS_METHODS.serverGetProviderExtensions](input).pipe(
              Effect.withTracerEnabled(false),
            ),
          {
            label: WS_METHODS.serverGetProviderExtensions,
            attemptTimeoutMs: 60_000,
            totalBudgetMs: 120_000,
          },
        ),
      startProviderExtensionMcpOAuth: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverStartProviderExtensionMcpOAuth](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      getProviderExtensionOperationStatus: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProviderExtensionOperationStatus](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      reloadProviderExtensionMcpServers: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverReloadProviderExtensionMcpServers](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      saveProviderExtensionMcpServer: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSaveProviderExtensionMcpServer](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      removeProviderExtensionMcpServer: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverRemoveProviderExtensionMcpServer](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      setProviderExtensionMcpServerEnabled: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSetProviderExtensionMcpServerEnabled](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      setProviderExtensionMcpToolPolicy: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSetProviderExtensionMcpToolPolicy](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      setProviderExtensionMcpServerPreload: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSetProviderExtensionMcpServerPreload](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      setProviderExtensionSkillEnabled: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSetProviderExtensionSkillEnabled](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      readProviderExtensionSkill: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverReadProviderExtensionSkill](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      createProviderExtensionSkill: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverCreateProviderExtensionSkill](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      deleteProviderExtensionSkill: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverDeleteProviderExtensionSkill](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      readProviderExtensionPlugin: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverReadProviderExtensionPlugin](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      installProviderExtensionPlugin: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverInstallProviderExtensionPlugin](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      uninstallProviderExtensionPlugin: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverUninstallProviderExtensionPlugin](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      setProviderExtensionPluginEnabled: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverSetProviderExtensionPluginEnabled](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      updateProviderExtensionPlugin: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverUpdateProviderExtensionPlugin](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      refreshProviderExtensionPluginMarketplaces: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverRefreshProviderExtensionPluginMarketplaces](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      addProviderExtensionMarketplace: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverAddProviderExtensionMarketplace](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      removeProviderExtensionMarketplace: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverRemoveProviderExtensionMarketplace](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      callProviderExtensionMcpTool: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverCallProviderExtensionMcpTool](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      readProviderExtensionMcpResource: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverReadProviderExtensionMcpResource](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      getProviderInstructionFiles: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverGetProviderInstructionFiles](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      writeProviderInstructionFile: (input) =>
        transport.request((client) =>
          client[WS_METHODS.serverWriteProviderInstructionFile](input).pipe(
            Effect.withTracerEnabled(false),
          ),
        ),
      subscribeConfig: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeServerConfig]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeServerConfig,
        }),
      subscribeLifecycle: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeServerLifecycle]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeServerLifecycle,
        }),
      subscribeStalls: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeServerStalls]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeServerStalls,
        }),
      subscribeAuthAccess: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeAuthAccess]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeAuthAccess,
        }),
    },
    relay: {
      subscribeAccess: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeRelayAccess]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeRelayAccess,
        }),
      createInvite: () => transport.request((client) => client[WS_METHODS.relayCreateInvite]({})),
      cancelInvite: (input) =>
        transport.request((client) => client[WS_METHODS.relayCancelInvite](input)),
      respondToJoinRequest: (input) =>
        transport.request((client) => client[WS_METHODS.relayRespondToJoinRequest](input)),
      submitJoin: (input) =>
        transport.request((client) => client[WS_METHODS.relaySubmitJoin](input)),
      directRoutes: () => transport.request((client) => client[WS_METHODS.relayDirectRoutes]({})),
    },
    push: {
      register: (input) => transport.request((client) => client[WS_METHODS.pushRegister](input)),
      unregister: () => transport.request((client) => client[WS_METHODS.pushUnregister]({})),
      sendTest: () => transport.request((client) => client[WS_METHODS.pushSendTest]({})),
    },
    presence: {
      suggestionRetry: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.presenceSuggestionRetry](input),
          listener,
          { ...options, tag: WS_METHODS.presenceSuggestionRetry },
        ),
      setViewing: (input) =>
        transport.request((client) => client[WS_METHODS.presenceSetViewing](input)),
      noteActive: (input) =>
        transport.request((client) => client[WS_METHODS.presenceNoteActive](input)),
    },
    checkReceipts: {
      subscribe: (input, listener, options) =>
        transport.subscribe(
          (client) => client[WS_METHODS.checkReceiptsSubscribe](input),
          listener,
          { ...options, tag: WS_METHODS.checkReceiptsSubscribe },
        ),
      refresh: (input) =>
        transport.request((client) => client[WS_METHODS.checkReceiptsRefresh](input)),
      addToPullRequest: (input) =>
        transport.request((client) => client[WS_METHODS.checkReceiptsAddToPullRequest](input)),
    },
    themes: {
      subscribe: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.themesSubscribe]({}), listener, {
          ...options,
          tag: WS_METHODS.themesSubscribe,
        }),
      read: (input) => transport.request((client) => client[WS_METHODS.themesRead](input)),
      save: (input) => transport.request((client) => client[WS_METHODS.themesSave](input)),
      rename: (input) => transport.request((client) => client[WS_METHODS.themesRename](input)),
      replace: (input) => transport.request((client) => client[WS_METHODS.themesReplace](input)),
      remove: (input) => transport.request((client) => client[WS_METHODS.themesDelete](input)),
      restore: (input) => transport.request((client) => client[WS_METHODS.themesRestore](input)),
      merge: (input) => transport.request((client) => client[WS_METHODS.themesMerge](input)),
      pick: (input) => transport.request((client) => client[WS_METHODS.themesPick](input)),
      mergePick: (input) =>
        transport.request((client) => client[WS_METHODS.themesMergePick](input)),
    },
    themeShowcase: {
      list: (input) => transport.request((client) => client[WS_METHODS.themeShowcaseList](input)),
      picture: (input) =>
        transport.request((client) => client[WS_METHODS.themeShowcasePicture](input)),
      read: (input) => transport.request((client) => client[WS_METHODS.themeShowcaseRead](input)),
      prepare: (input) =>
        transport.request((client) => client[WS_METHODS.themeShowcasePrepare](input)),
      submit: (input) =>
        transport.request((client) => client[WS_METHODS.themeShowcaseSubmit](input)),
      submissions: (input) =>
        transport.request((client) => client[WS_METHODS.themeShowcaseSubmissions](input)),
      takeBack: (input) =>
        transport.request((client) => client[WS_METHODS.themeShowcaseTakeBack](input)),
    },
    themeVsCode: {
      search: (input) => transport.request((client) => client[WS_METHODS.themeVsCodeSearch](input)),
      read: (input) => transport.request((client) => client[WS_METHODS.themeVsCodeRead](input)),
    },
    computer: {
      getState: (input) =>
        transport.request((client) => client[WS_METHODS.computerGetState](input)),
      subscribeState: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeComputerState]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeComputerState,
        }),
      respondApproval: (input) =>
        transport.request((client) => client[WS_METHODS.computerRespondApproval](input)),
      refreshApprovalTabs: (input) =>
        transport.request((client) => client[WS_METHODS.computerRefreshApprovalTabs](input)),
      pauseGrant: (input) =>
        transport.request((client) => client[WS_METHODS.computerPauseGrant](input)),
      stopGrant: (input) =>
        transport.request((client) => client[WS_METHODS.computerStopGrant](input)),
      stopAll: (input) => transport.request((client) => client[WS_METHODS.computerStopAll](input)),
      updateAppList: (input) =>
        transport.request((client) => client[WS_METHODS.computerUpdateAppList](input)),
      disconnectChrome: (input) =>
        transport.request((client) => client[WS_METHODS.computerDisconnectChrome](input)),
    },
    device: {
      list: (input) => transport.request((client) => client[WS_METHODS.deviceList](input)),
      updateTool: (input) =>
        transport.request((client) => client[WS_METHODS.deviceUpdateTool](input)),
      open: (input) => transport.request((client) => client[WS_METHODS.deviceOpen](input)),
      close: (input) => transport.request((client) => client[WS_METHODS.deviceClose](input)),
      shutdown: (input) => transport.request((client) => client[WS_METHODS.deviceShutdown](input)),
      detail: (input) => transport.request((client) => client[WS_METHODS.deviceDetail](input)),
      action: (input) => transport.request((client) => client[WS_METHODS.deviceAction](input)),
      logs: (input) => transport.request((client) => client[WS_METHODS.deviceLogs](input)),
      subscribeState: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.subscribeDeviceState]({}), listener, {
          ...options,
          tag: WS_METHODS.subscribeDeviceState,
        }),
      // A channel carries one request or socket to the hub and cannot pick up
      // where it left off: when the connection drops it ends, and the Device
      // tab opens a fresh one with a decoder waiting for a keyframe.
      channelOpen: (input, listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.deviceChannelOpen](input), listener, {
          tag: WS_METHODS.deviceChannelOpen,
          resubscribe: false,
          ...(options?.onComplete ? { onComplete: options.onComplete } : {}),
        }),
      channelSend: (input) =>
        transport.request((client) => client[WS_METHODS.deviceChannelSend](input)),
      channelCredit: (input) =>
        transport.request((client) => client[WS_METHODS.deviceChannelCredit](input)),
    },
    projectContext: {
      subscribe: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.projectContextSubscribe]({}), listener, {
          ...options,
          tag: WS_METHODS.projectContextSubscribe,
        }),
      setBrief: (input) =>
        transport.request((client) => client[WS_METHODS.projectContextSetBrief](input)),
      readNote: (input) =>
        transport.request((client) => client[WS_METHODS.projectContextReadNote](input)),
      changeNote: (input) =>
        transport.request((client) => client[WS_METHODS.projectContextChangeNote](input)),
    },
    scheduledTasks: {
      subscribe: (listener, options) =>
        transport.subscribe(
          (client) =>
            client[WS_METHODS.scheduledTasksSubscribe]({
              supports: SCHEDULED_TASK_CLIENT_SUPPORT,
              deleteRequests: true,
            }),
          listener,
          { ...options, tag: WS_METHODS.scheduledTasksSubscribe },
        ),
      listRuns: (input) =>
        transport.request((client) =>
          client[WS_METHODS.scheduledTasksListRuns]({
            ...input,
            supports: SCHEDULED_TASK_CLIENT_SUPPORT,
          }),
        ),
      create: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksCreate](input)),
      update: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksUpdate](input)),
      remove: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksDelete](input)),
      runNow: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksRunNow](input)),
      respondRequest: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksRespondRequest](input)),
      webhookAddress: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksWebhookAddress](input)),
      rotateWebhookAddress: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksRotateWebhookAddress](input)),
      setWebhookSigningSecret: (input) =>
        transport.request((client) =>
          client[WS_METHODS.scheduledTasksSetWebhookSigningSecret](input),
        ),
      revealWebhookSigningSecret: (input) =>
        transport.request((client) =>
          client[WS_METHODS.scheduledTasksRevealWebhookSigningSecret](input),
        ),
      gitHubContext: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksGitHubContext](input)),
      connectGitHub: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksConnectGitHub](input)),
      disconnectGitHub: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksDisconnectGitHub](input)),
      listWebhookEvents: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksListWebhookEvents](input)),
      webhookEvent: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksWebhookEvent](input)),
      testWebhook: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksTestWebhook](input)),
      runWithWebhookEvent: (input) =>
        transport.request((client) => client[WS_METHODS.scheduledTasksRunWithWebhookEvent](input)),
      dismissWebhookAddressChange: (input) =>
        transport.request((client) =>
          client[WS_METHODS.scheduledTasksDismissWebhookAddressChange](input),
        ),
    },
    settingsChange: {
      respond: (input) =>
        transport.request((client) => client[WS_METHODS.settingsChangeRespond](input)),
      reportDevice: (input) =>
        transport.request((client) => client[WS_METHODS.settingsChangeReportDevice](input)),
    },
    secretRequest: {
      respond: (input) =>
        transport.request((client) => client[WS_METHODS.secretRequestRespond](input)),
      remove: (input) =>
        transport.request((client) => client[WS_METHODS.secretRequestRemove](input)),
    },
    links: {
      subscribe: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.linksSubscribe]({}), listener, {
          ...options,
          tag: WS_METHODS.linksSubscribe,
        }),
      createInvite: (input) =>
        transport.request((client) => client[WS_METHODS.linksCreateInvite](input)),
      accept: (input) => transport.request((client) => client[WS_METHODS.linksAccept](input)),
      setAccess: (input) => transport.request((client) => client[WS_METHODS.linksSetAccess](input)),
      remove: (input) => transport.request((client) => client[WS_METHODS.linksRemove](input)),
      respondRequest: (input) =>
        transport.request((client) => client[WS_METHODS.linksRespondRequest](input)),
      readThread: (input) =>
        transport.request((client) => client[WS_METHODS.linksReadThread](input)),
      noteFleetViewed: () =>
        transport.request((client) => client[WS_METHODS.linksNoteFleetViewed]({})),
    },
    chatReads: {
      subscribe: (listener, options) =>
        transport.subscribe((client) => client[CHAT_READS_WS_METHODS.subscribe]({}), listener, {
          ...options,
          tag: CHAT_READS_WS_METHODS.subscribe,
        }),
      chats: (input) => transport.request((client) => client[CHAT_READS_WS_METHODS.chats](input)),
      respond: (input) =>
        transport.request((client) => client[CHAT_READS_WS_METHODS.respond](input)),
      revoke: (input) => transport.request((client) => client[CHAT_READS_WS_METHODS.revoke](input)),
      nudge: (input) => transport.request((client) => client[CHAT_READS_WS_METHODS.nudge](input)),
    },
    // Never replayed on a new socket: the user answers what is on screen, and
    // after a reconnect the fresh snapshot says what still waits.
    outsideAgents: {
      subscribe: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.outsideAgentsSubscribe]({}), listener, {
          ...options,
          tag: WS_METHODS.outsideAgentsSubscribe,
        }),
      approve: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsApprove](input)),
      deny: (input) => transport.request((client) => client[WS_METHODS.outsideAgentsDeny](input)),
      denyAll: () => transport.request((client) => client[WS_METHODS.outsideAgentsDenyAll]({})),
      resumeRequests: () =>
        transport.request((client) => client[WS_METHODS.outsideAgentsResumeRequests]({})),
      update: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsUpdate](input)),
      remove: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsRemove](input)),
      reach: (input) => transport.request((client) => client[WS_METHODS.outsideAgentsReach](input)),
      reachAsk: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsReachAsk](input)),
      reachRemove: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsReachRemove](input)),
      assistantCode: () =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAssistantCode]({})),
      assistantCodeCancel: () =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAssistantCodeCancel]({})),
      createKey: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsCreateKey](input)),
      alertTargetCreate: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAlertTargetCreate](input)),
      alertTargetUpdate: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAlertTargetUpdate](input)),
      alertTargetSetOn: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAlertTargetSetOn](input)),
      alertTargetRemove: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAlertTargetRemove](input)),
      alertTargetTest: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAlertTargetTest](input)),
      alertTargetSecret: (input) =>
        transport.request((client) => client[WS_METHODS.outsideAgentsAlertTargetSecret](input)),
    },
    // Never replayed on a new socket: a start that may have landed is told by
    // the thread's own `move`, and a second one would only be refused.
    moves: {
      preview: (input) => transport.request((client) => client[WS_METHODS.movesPreview](input)),
      start: (input) => transport.request((client) => client[WS_METHODS.movesStart](input)),
      cancel: (input) => transport.request((client) => client[WS_METHODS.movesCancel](input)),
      queue: (input) => transport.request((client) => client[WS_METHODS.movesQueue](input)),
      unqueue: (input) => transport.request((client) => client[WS_METHODS.movesUnqueue](input)),
      retry: (input) => transport.request((client) => client[WS_METHODS.movesRetry](input)),
      previewMany: (input) =>
        transport.request((client) => client[WS_METHODS.movesPreviewMany](input)),
      queueMany: (input) => transport.request((client) => client[WS_METHODS.movesQueueMany](input)),
      setMode: (input) => transport.request((client) => client[WS_METHODS.movesSetMode](input)),
      batchStatus: (input) =>
        transport.request((client) => client[WS_METHODS.movesBatchStatus](input)),
      respondMany: (input) =>
        transport.request((client) => client[WS_METHODS.movesRespondMany](input)),
    },
    projectChecks: {
      inspect: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.projectChecksInspect](input),
          { label: WS_METHODS.projectChecksInspect },
        ),
      tryCommand: (input, listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.projectChecksTry](input), listener, {
          tag: WS_METHODS.projectChecksTry,
          resubscribe: false,
          ...(options?.onComplete ? { onComplete: options.onComplete } : {}),
        }),
    },
    storage: {
      readSpace: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.storageReadSpace](input),
          { label: WS_METHODS.storageReadSpace },
        ),
      subscribe: (input, listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.storageSubscribe](input), listener, {
          ...options,
          tag: WS_METHODS.storageSubscribe,
        }),
      scan: (input) =>
        transport.requestWithReconnectRetry((client) => client[WS_METHODS.storageScan](input), {
          label: WS_METHODS.storageScan,
        }),
      cancelScan: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.storageCancelScan](input),
          { label: WS_METHODS.storageCancelScan },
        ),
      run: (input) =>
        transport.requestWithReconnectRetry((client) => client[WS_METHODS.storageRun](input), {
          label: WS_METHODS.storageRun,
        }),
      useDrive: (input) =>
        transport.requestWithReconnectRetry((client) => client[WS_METHODS.storageUseDrive](input), {
          label: WS_METHODS.storageUseDrive,
        }),
      movePictures: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.storageMovePictures](input),
          { label: WS_METHODS.storageMovePictures },
        ),
      subscribeLowSpace: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.storageSubscribeLowSpace]({}), listener, {
          ...options,
          tag: WS_METHODS.storageSubscribeLowSpace,
        }),
      markLowSpaceSeen: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.storageMarkLowSpaceSeen](input),
          { label: WS_METHODS.storageMarkLowSpaceSeen },
        ),
    },
    worktreePorts: {
      inspect: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.worktreePortsInspect](input),
          { label: WS_METHODS.worktreePortsInspect },
        ),
    },
    // Every call here is safe to send again: the reads are pure, a start is
    // the same job for the same setupId, and cancel and dismiss repeat as
    // no-ops. The files travel in readFiles and start (up to 8 MiB), so those
    // get the time a slow relay needs.
    projectSetups: {
      source: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.projectSetupsSource](input),
          { label: WS_METHODS.projectSetupsSource },
        ),
      readFiles: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.projectSetupsReadFiles](input),
          {
            label: WS_METHODS.projectSetupsReadFiles,
            attemptTimeoutMs: 120_000,
            totalBudgetMs: 180_000,
          },
        ),
      inspectDestination: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.projectSetupsInspectDestination](input),
          { label: WS_METHODS.projectSetupsInspectDestination },
        ),
      start: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.projectSetupsStart](input),
          {
            label: WS_METHODS.projectSetupsStart,
            attemptTimeoutMs: 120_000,
            totalBudgetMs: 180_000,
          },
        ),
      cancel: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.projectSetupsCancel](input),
          { label: WS_METHODS.projectSetupsCancel },
        ),
      dismiss: (input) =>
        transport.requestWithReconnectRetry(
          (client) => client[WS_METHODS.projectSetupsDismiss](input),
          { label: WS_METHODS.projectSetupsDismiss },
        ),
      subscribe: (listener, options) =>
        transport.subscribe((client) => client[WS_METHODS.projectSetupsSubscribe]({}), listener, {
          ...options,
          tag: WS_METHODS.projectSetupsSubscribe,
        }),
    },
    orchestration: {
      // Commands are deduped server-side by commandId receipts, so re-sending
      // through socket drops and session swaps cannot double-apply. Without
      // this, a send racing a phone-link reconnect was simply lost.
      dispatchCommand: (input) => {
        const execute = (client: WsRpcProtocolClient) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand](input);
        // Starting voice is intentionally connection-bound. Replaying it on
        // a replacement socket would resurrect a microphone session after
        // the UI has already torn capture down.
        return isRealtimeStartCommand(input)
          ? transport.request(execute)
          : transport.requestWithReconnectRetry(execute, dispatchCommandRetryOptions(input));
      },
      // A hint while typing: never replayed on a new socket, since a stale
      // one would only start an agent nobody is typing to anymore.
      warmUpTurn: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.warmUpTurn](input)),
      setChoiceDraft: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.setChoiceDraft](input)),
      subscribeChoiceDraft: (input, listener, options) =>
        transport.subscribe(
          (client) => client[ORCHESTRATION_WS_METHODS.subscribeChoiceDraft](input),
          listener,
          { ...options, tag: ORCHESTRATION_WS_METHODS.subscribeChoiceDraft },
        ),
      warmUpStandby: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.warmUpStandby](input)),
      getTurnDiff: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.getTurnDiff](input)),
      getFullThreadDiff: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.getFullThreadDiff](input)),
      getTurnFile: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.getTurnFile](input)),
      listProjectMedia: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.listProjectMedia](input)),
      readChatMedia: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.readChatMedia](input)),
      getRevertPlan: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.getRevertPlan](input)),
      readArchivedThread: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.readArchivedThread](input)),
      searchThreads: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.searchThreads](input)),
      getTurnActivities: (input) =>
        transport.request((client) => client[ORCHESTRATION_WS_METHODS.getTurnActivities](input)),
      getArchivedShellSnapshot: () =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]({}),
        ),
      estimateThreadStorage: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.estimateThreadStorage](input),
        ),
      measureDeletedThreadRecovery: (input) =>
        transport.request((client) =>
          client[ORCHESTRATION_WS_METHODS.measureDeletedThreadRecovery](input),
        ),
      subscribeShell: (listener, options) =>
        transport.subscribe(
          (client) => client[ORCHESTRATION_WS_METHODS.subscribeShell]({}),
          listener,
          { ...options, tag: ORCHESTRATION_WS_METHODS.subscribeShell },
        ),
      subscribeThread: (input, listener, options) =>
        transport.subscribe(
          (client) => client[ORCHESTRATION_WS_METHODS.subscribeThread](input),
          listener,
          { ...options, tag: ORCHESTRATION_WS_METHODS.subscribeThread },
        ),
    },
  };
}
