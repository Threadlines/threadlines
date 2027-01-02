import { createPortal } from "react-dom";
import { hasPeerDestination, peerDestinationPreview } from "@threadlines/shared/peerDestination";
import { visiblePluginMentions } from "~/composerMentionPath";
import {
  readConnectedComputerCapability,
  useConnectedComputerCapability,
} from "../environments/computerCapabilities";
import {
  MAX_LIVE_SIDE_TURNS,
  type ClientOrchestrationCommand,
  type OrchestrationAgentPage,
  type OrchestrationCheckBack,
  type OrchestrationWorkflowRun,
  type OrchestrationCommandRequest,
  type ApprovalRequestId,
  type CommandId,
  type ChatSkillReference,
  DEFAULT_MODEL,
  MAX_TERMINAL_REUSE_IDS,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type MessageId,
  type MessageComposer,
  type ModelHandoffSource,
  type ModelSelection,
  type ProjectScript,
  type ProjectId,
  type ProviderApprovalDecision,
  type UserInputChatReply,
  type UserInputUnanswered,
  USER_INPUT_CHAT_REPLY_MAX_CHARS,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderInstanceId,
  type ServerProvider,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
  SideTurnId,
  type ThreadId,
  type ThreadParticipantId,
  type TurnId,
  type KeybindingCommand,
  type OrchestrationQueuedFollowUp,
  type OrchestrationThreadGoal,
  type OrchestrationVerificationRun,
  OrchestrationThreadActivity,
  ProviderInteractionMode,
  ProviderDriverKind,
  RuntimeMode,
  RuntimeTaskId,
} from "@threadlines/contracts";
import { isChatReadAnswerMessage } from "@threadlines/shared/chatReads";
import { liveSideTurns, sideAnswerBlocksTurn } from "@threadlines/shared/sideTurns";
import {
  findPastedRanges,
  opensWithPastedCommand,
  pastedTextsIn,
  pastesCarriedInto,
} from "@threadlines/shared/pastedText";
import { composerForTypedMessage } from "@threadlines/shared/workflowRuns";
import { providerNotReady } from "@threadlines/shared/providerAuth";
import { CONTINUE_AT_RESET_MESSAGE, usageContinuation } from "@threadlines/shared/usageLimits";
import {
  compatibleUsageModel,
  selectUsageAccount,
  sharesUsageHistory,
  wasOutWhenLastRead,
} from "@threadlines/shared/usageAccountSelection";
import {
  hasOtherSwitchLogin,
  needsDirectHandoff,
  turnSinceSwitch,
  usagePool,
} from "@threadlines/shared/usageBackupSelection";
import { isAttachmentOnlyBootstrapPrompt } from "@threadlines/shared/fileAttachments";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import { isAcpRegistryInstanceId } from "@threadlines/shared/acpRegistry";
import { createModelSelection, normalizeModelSlug } from "@threadlines/shared/model";
import { normalizeTerminalActivityCommand } from "@threadlines/shared/terminalCommandTracker";
import {
  projectScriptRuntimeEnv,
  verifyMaxRetriesOf,
  verifyProjectScripts,
  verifyTimeoutSecondsOf,
} from "@threadlines/shared/projectScripts";
import {
  buildCheckTrialFixPrompt,
  buildManualVerificationFixPrompt,
  checkTrialFixPastes,
  manualVerificationFixPastes,
  isVerificationRunning,
  verificationFixMessageId,
} from "@threadlines/shared/threadVerification";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { attentionCompletionAt, attentionFailureAt } from "@threadlines/shared/threadFiling";
import { formatForkSourceExcerpt, truncate } from "@threadlines/shared/String";
import { isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import { saferRuntimeMode } from "@threadlines/shared/runtimeMode";
import { Debouncer } from "@tanstack/react-pacer";
import { useQueryClient } from "@tanstack/react-query";
import * as Option from "effect/Option";
import {
  type ComponentType,
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { useShallow } from "zustand/react/shallow";
import { useGitStatus } from "~/lib/gitStatusState";
import { shouldShowCheckoutPicker } from "~/lib/checkoutRecovery";
import { useCheckoutRecovery } from "../hooks/useCheckoutRecovery";
import { useMayAllowRequests } from "../hooks/useMayAllowRequests";
import { fetchNewWorktreeBaseBranch, useHasNoCommits } from "../hooks/useNewWorktreeBaseBranch";
import { buildCheckoutMissingNotice } from "./chat/checkoutMissingNotice";
import { openAddProject } from "./addProject/addProjectStore";
import { usePrimaryEnvironmentDescriptor, usePrimaryEnvironmentId } from "../environments/primary";
import { isLoopbackHostname } from "../environments/primary/target";
import { readEnvironmentApi, useEnvironmentApiAvailable } from "../environmentApi";
import { cancelCheckBack } from "./chat/cancelCheckBack";
import { getPickerModelName } from "./chat/providerIconUtils";
import { workflowRunsAsShown } from "./chat/workflowRunView";
import { awaitingInvite } from "@threadlines/shared/roomAgentRequests";
import { pendingThreadActionRequest } from "@threadlines/shared/threadActionRequest";
import { goalEndedByLimit } from "@threadlines/shared/threadGoal";
import { hasAgentRecords } from "@threadlines/shared/threadParticipants";
import {
  buildOwnAgentLabels,
  buildRoomAgentLabels,
  createAgentModelLabeler,
  hasRoomHistory,
  isRoom,
  isRoomWaitChosen,
  resolveRoomDelivery,
  resolveRoomRecipient,
  resolveRoomSend,
  roomAgentKey,
  roomTurnOwners,
  useRoomAgentNames,
  useRoomRecipientStore,
} from "../rooms";
import {
  isRetiredLegacyGrokThread,
  isUnavailableOrRetiredInstanceId,
  resolveRetiredGrokHandoffOptions,
} from "../retiredProviders";
import {
  buildRetiredGrokLockedNotice,
  buildRetiredGrokUnlockedNotice,
} from "./chat/retiredGrokNotice";
import { resolveFollowUpDelivery, useFollowUpDeliveryStore } from "../followUpDeliveryStore";
import { ELECTRON_HEADER_HEIGHT_CLASS } from "../desktopChrome";
import { useDevicesSupported } from "./device/deviceState";
import { isElectron } from "../env";
import { ensureLocalApi, readLocalApi } from "../localApi";
import { parseDiffRouteSearch } from "../diffRouteSearch";
import {
  availableRightPanelTabs,
  focusRightPanelTab,
  hideRightPanel,
  retargetRightPanelDiff,
  rightPanelTabSearchParams,
  showRightPanel,
  useRightPanelTabs,
  type RightPanelDiffTarget,
  type RightPanelTab,
} from "../rightPanelTabs";
import {
  collapseExpandedComposerCursor,
  parseComposerGoalCommand,
  parseStandaloneComposerSlashCommand,
} from "../composer-logic";
import {
  approvalDeclineDecision,
  derivePendingApprovals,
  derivePendingUserInputs,
  isBlockingUserInput,
  derivePhase,
  deriveActiveStatusLabel,
  deriveThreadComputerName,
  describeLaunchingAgent,
  deriveActiveWorkStartedAt,
  deriveActivePlanState,
  findLatestProposedPlan,
  deriveTurnDispatchedModelSelections,
  hasActionableProposedPlan,
  isLatestTurnSettled,
  describedAwaitedTasks,
  isWaitingOnBackgroundTasks,
  lastSentModel,
  type McpAuthReconnectAction,
  type PendingApproval,
  type PendingUserInput,
  type ProviderAuthReconnectAction,
  type SubagentProgressItem,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import {
  buildPendingUserInputResponse,
  chatReplyResponse,
  derivePendingUserInputProgress,
  SKIPPED_PENDING_USER_INPUT_DRAFT,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../pendingUserInput";
import { usePendingUserInputDraft } from "../hooks/usePendingUserInputDraft";
import { queuedQuestionReplies, questionReplyText, sameQueuedReplies } from "../questionReply";
import {
  selectEnvironmentState,
  selectProjectsAcrossEnvironments,
  selectSidebarThreadSummaryByRef,
  selectThreadDetailLoaded,
  selectThreadByRef,
  selectThreadExistsByRef,
  selectThreadListedByRef,
  selectWorkspaceProjectsAcrossEnvironments,
  useStore,
} from "../store";
import { readLeadProjectName } from "../leadChat";
import { threadHasNewsForUser } from "./Sidebar.logic";
import { FamilyTabs, useFamilyTabsShown } from "./chat/FamilyTabs";
import {
  createProjectSelectorByRef,
  createThreadCheckoutSelectorByRef,
  createThreadSelectorByRef,
} from "../storeSelectors";
import { useUiStateStore } from "../uiStateStore";
import {
  buildPlanImplementationThreadTitle,
  buildPlanImplementationPrompt,
  resolvePlanFollowUpSubmission,
} from "../proposedPlan";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_COMPOSER_RUNTIME_MODE,
  MAX_TERMINALS_PER_GROUP,
  type ChatMessage,
  type ProposedPlan,
  type ChatAttachment,
  type Thread,
} from "../types";
import { useTheme } from "../hooks/useTheme";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { useIsMobile, useMediaQuery } from "../hooks/useMediaQuery";
import { useKept, useStableHandlers } from "../hooks/useStableIdentity";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { isKeyboardOwnedByDialog } from "../commands/shortcutBlock";
import { useChatFindStore } from "../chatFindStore";
import { installFindRegionTracking, resolveFindShortcutOwner } from "../lib/findShortcutOwner";
import { selectedChatText } from "./chat/chatFind/chatFindSelection";
import { MIN_CHAT_WIDTH_BESIDE_BROWSER_PX, usePublishBrowserBesideChat } from "../mainAreaLayout";
import {
  RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY,
  draftRightPanelStateKey,
  useChatHeaderBottomVarRef,
} from "../rightPanelLayout";
import {
  publishAgentsPanelActivitySource,
  publishAgentsPanelSource,
  selectAgentsPanelAgent,
  selectAgentsPanelWorkflow,
} from "../agentsPanelStore";
import { getModelSelectionBooleanOptionValue } from "@threadlines/shared/model";
import type { WorkflowRunActions, WorkflowRunViewTab } from "./chat/WorkflowRunCard";
import { summarizeLiveAgents } from "./chat/agentsPanel.logic";
import { BranchToolbar } from "./BranchToolbar";
import { GeneralChatRunsOn } from "./chat/GeneralChatRunsOn";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import { ComposerFollowUpQueue } from "./chat/ComposerFollowUpQueue";
import { oppositeFollowUpDelivery, type ComposerSendOptions } from "./chat/ComposerPrimaryActions";
import {
  chatAttachmentPreviewQueryOptions,
  loadChatAttachmentBlob,
} from "~/lib/attachmentPreviewQuery";
import { isEditableEventTarget } from "~/lib/editableTarget";
import { cn, randomUUID } from "~/lib/utils";
import { CommandRunActionsContext } from "./chat/CommandRuns";
import { useCommandRunActions } from "./chat/useCommandRunActions";
import { markThreadSeen, selectThreadSeenAt } from "~/lib/threadInboxSync";
import { DictationHostProvider } from "./chat/dictationHost";
import { isPageInUse, onPageUseChange, SurfaceShownContext } from "~/lib/pageAttention";
import {
  keepThreadTurnRows,
  mergeTurnStepHistory,
  readCutTurns,
  turnsToFetch,
  turnsWithCutSteps,
  useFetchedTurns,
} from "~/lib/turnStepHistory";
import { failureNotice, stackedThreadToast, toastManager } from "./ui/toast";
import { addComputerNotConnectedNotice, reconnectComputer } from "./computerConnectionNotices";
import { useFirstSend, useLocalDispatchState, useLocalDispatchStore } from "./chat/localDispatch";
import {
  composerContentsKey,
  forgetFailedSend,
  recordFailedSend,
  retryFailedSend,
  type FailedSend,
} from "./chat/sendRetry";
import { beginGoalThreadSetup, isGoalSettingUpThread } from "./chat/goalThreadSetups";
import { decodeProjectScriptKeybindingRule } from "~/lib/projectScriptKeybindings";
import { type NewProjectScriptInput } from "./ProjectScriptsControl";
import {
  asksForChecks,
  buildChecksRequest,
  commandForProjectScript,
  nextProjectScriptId,
  projectScriptIdFromCommand,
  withProjectChecks,
  type ProjectChecksSetup,
} from "~/projectScripts";
import { newCommandId, newMessageId, newThreadId } from "~/lib/utils";
import { formatProviderDriverKindLabel } from "../providerModels";
import { CHECK_ANSWER_PROMPT, startGettingStarted } from "../gettingStarted";
import { getClientSettings, useSettings, useUpdateSettings } from "../hooks/useSettings";
import { roomsEnabledFor } from "../hooks/useRoomsEnabled";
import { useNewThreadComposerFocus } from "../newThreadComposerFocus";
import { useNewThreadSend } from "../newThreadSend";
import {
  applyMovedDraftDefaults,
  buildNewThreadParticipants,
  defaultModelSelectionFor,
  moveDraftToSetUpProject,
  canRunOnComputer,
  resolveNewThreadDefaults,
} from "../newThreadDefaults";
import { useDraftFallbackInstanceId } from "./chat/useDraftFallbackInstanceId";
import {
  type AppModelOption,
  getAppModelOptionsForInstance,
  resolveAppModelSelectionForInstance,
  resolveListedModelForInstance,
} from "../modelSelection";
import { useScheduledRunLabel } from "../lib/scheduledTasksState";
import { isTerminalFocused } from "../lib/terminalFocus";
import { stopThreadSession } from "../lib/threadSessionCommands";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "../logicalProject";
import {
  environmentRequiresRpcAssetTransport,
  readEnvironmentConnection,
  readEnvironmentDescriptor,
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "../environments/runtime";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import { clearComposerContent } from "../composerDraftContent";
import {
  type ComposerAttachment,
  composerAttachmentFromFile,
  composerDraftActiveModelSelection,
  type DraftThreadEnvMode,
  ensureDraftAttachmentsHydrated,
  composerDraftHasUserContent,
  unchangedDraftSend,
  useComposerDraftStore,
  type DraftId,
} from "../composerDraftStore";
import { finishDraftSend, holdDraftSend, keepDraftSendShown } from "../draftSend";
import {
  saveComposerDraftAttachments,
  saveComposerDraftDrawings,
} from "../composerDraftAttachmentSave";
import { hasPendingStashRestore, waitForPendingStashRestore } from "../promptStashStore";
import {
  appendTerminalContextBlockToPrompt,
  buildTerminalContextBlock,
  deriveDisplayedUserMessageState,
  formatTerminalContextLabel,
  materializeInlineTerminalContextPrompt,
  type TerminalContextDraft,
  type TerminalContextSelection,
} from "../lib/terminalContext";
import {
  appendTranscriptHighlightContextsToPrompt,
  formatTranscriptHighlightContextLabel,
  transcriptHighlightContextPastes,
  type TranscriptHighlightContextDraft,
  type TranscriptHighlightContextSelection,
} from "../lib/transcriptHighlightContext";
import {
  appendFileSelectionContextsToPrompt,
  fileSelectionContextPastes,
  type FileSelectionContextDraft,
} from "../lib/fileSelectionContext";
import {
  selectTerminalActivityCommand,
  selectTerminalActivityStartedAt,
  selectTerminalTabs,
  noteTerminalMadeOnServer,
  terminalTabNumbers,
  selectThreadTerminalState,
  useTerminalStateStore,
} from "../terminalStateStore";
import { dropTerminalBuffer } from "../terminalStreams";
import { killTerminalTab } from "./terminal/terminalTabActions";
import {
  TerminalStopConfirmDialog,
  terminalStopNeedsConfirm,
} from "./terminal/TerminalStopConfirmDialog";
import {
  ManagedTerminalDrawer,
  type ManagedTerminalDrawerProps,
} from "./terminal/ManagedTerminalDrawer";
import { useCommandHandlers } from "../commands/commandHandlers";
import { openActiveFileViewer } from "../fileViewerStore";
import { SideBox, ScrollToBottomButton } from "./chat/SideBox";
import { scheduledRunMessageId, waitsOnReview } from "./chat/MessagesTimeline.logic";
import { useSideRise } from "./chat/useSideRise";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import {
  LazyAddSecondAgentDialog,
  LazyDraftEmptyState,
  LazyMcpAppSidePanel,
  LazyNoActiveThreadBody,
  LazyProjectChecksDialog,
  LazyThreadActionRequestCard,
} from "./chat/chatLazyParts";
import { NO_COMPOSER_PULL_REQUESTS, type ComposerPullRequest } from "./chat/ComposerPullRequestRow";
import { type ComposerGoalSetInput, threadGoalControls } from "./chat/ComposerGoalBar";
import { getComposerProviderState } from "./chat/composerProviderState";
import { useProjectBriefSupport } from "../projectBrief";
import { linkedThreadRouteParams } from "../environments/links/linkedThreads";
import { changeProjectNote, useThreadNoteSuggestions } from "../projectContext";
import { sortByName } from "../lib/nameSort";
import {
  MessagesTimeline,
  type NoteSuggestionResolver,
  type OpenThread,
  type TimelineProposedPlanState,
  type TimelineTurnAgentsState,
} from "./chat/MessagesTimeline";
import { capitalize } from "./chat/activityWording";
import { useCheckReceipt } from "./chat/useCheckReceipt";
import type { VerificationActions } from "./chat/VerificationCheckCard";
import { isProviderReady, thisComputerLabel } from "./settings/agentStatus";
import type { DraftEmptyStateProps, DraftWorktreePickup } from "./chat/DraftEmptyState";
import { isInstallsFirstMessage, recordFirstChatStep, useFirstChatSteps } from "./chat/firstChat";
import { hasJoined, NextSteps, useNextSteps } from "./chat/NextSteps";
import { useSecondAgentDialogStore } from "./chat/secondAgentDialogStore";
import { useHomeDraftSurface } from "./chat/draftSurface";
import { addWorktreeThreads } from "../worktreePickup";
import { ExistingWorktreeThreadEmptyState } from "./chat/WorktreePickup";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
import { currentRetryPick, forgetRetryPick, saveRetryPick } from "./chat/retryPicks";
import {
  ChatHeader,
  type ForkHeaderContext,
  type ParentThreadHeaderContext,
} from "./chat/ChatHeader";
import { useThreadTitle } from "../childThreads";
import type { DesktopPreviewPickedElement } from "@threadlines/contracts";
import { appendDrawingContextsToPrompt, drawingContextPastes } from "../lib/drawingContext";
import {
  appendPickedElementContextsToPrompt,
  pickedElementContextPastes,
  pickedElementFromPreview,
  type PickedElementContextDraft,
} from "../lib/pickedElementContext";
import {
  processStartedAt,
  sameBackgroundRuns,
  type ThreadBackgroundRunItem,
} from "./chat/threadActivity";
import { currentWorkLine } from "./chat/activitySteps";
import {
  closeExpandedImagePreview,
  openExpandedImagePreview,
  useExpandedImageUsesBlobUrl,
} from "./chat/ExpandedImagePreview";
import type { FilePreviewRequest } from "./chat/FilePreviewDialog";
import { SuspenseEscapeTrap } from "./SuspenseEscapeTrap";

// Track what each thread's composer draft last followed, so an automatic
// switch never overwrites an account picked since then.
const syncedAutoSwitchByThread = new Map<string, FollowedSwitches>();
const MAX_SYNCED_AUTO_SWITCH_THREADS = 500;

/** What the message Retry sends again last went out on. An earlier Retry may have changed it. */
function lastAttemptModel(thread: Thread, messageId: MessageId | null): ModelSelection {
  return (
    (hasRoomHistory(thread) ? null : lastSentModel(thread.activities)) ??
    thread.messages.find((message) => message.id === messageId)?.agentModels?.primary
      ?.modelSelection ??
    thread.modelSelection
  );
}

const LazyPullRequestThreadDialog = lazy(() =>
  import("./PullRequestThreadDialog").then((module) => ({
    default: module.PullRequestThreadDialog,
  })),
);
const LazyFilePreviewDialog = lazy(() =>
  import("./chat/FilePreviewDialog").then((module) => ({
    default: module.FilePreviewDialog,
  })),
);
const LazyBrowserPanel = lazy(() =>
  import("./browser/BrowserPanel").then((module) => ({
    default: module.BrowserPanel,
  })),
);
const LazyBrowserSplitHandle = lazy(() =>
  import("./browser/BrowserSplitHandle").then((module) => ({
    default: module.BrowserSplitHandle,
  })),
);
import { resolveEffectiveEnvMode, resolveEnvironmentOptionLabel } from "./BranchToolbar.logic";
import {
  shouldShowProviderStatusNotice,
  useProviderStatusNotice,
} from "./chat/providerStatusNotice";
import { useProviderSignInEndsNotice } from "./chat/providerSignInEndsNotice";
import { useSessionStartupNotice } from "./chat/sessionStartupNotice";
import { buildProviderSendPreflightNotice } from "./chat/providerReadinessNotice";
import { useNoAgentReady } from "./setup/firstRunGateState";
import { useThreadProviderSignIn } from "./chat/useThreadProviderSignIn";
import {
  buildThreadErrorNotice,
  type UsageLimitAccountSwitch,
  type UsageLimitNoticeState,
} from "./chat/threadErrorNotice";
import { type ComposerNotice, selectComposerNotices } from "./chat/composerNotices";
import {
  useMoveNotStartedNotice,
  useMovedPullRequestSwitchesNotice,
  usePendingMoveNotice,
  useThreadMoveNotice,
} from "./chat/threadMoveNotice";
import { useOutsideWorkNotice } from "./chat/outsideWorkNotice";
import type { ChecksHelpRequest, ChecksToStartWith } from "./ProjectChecksDialog";
import { openProjectSetupDialog } from "./ProjectSetupDialog";
import { useProjectSetupTargets } from "../environments/projectSetups/projectSetupTargets";
import { useComputerLabel } from "./sidebar/linkedComputers";
import { pendingMoveSendBlockReason, threadMoveLockReason } from "../threadMove";
import {
  MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  DEFAULT_SCROLL_END_TOLERANCE_PX,
  buildExpiredTerminalContextToastCopy,
  buildLocalDraftThread,
  createLocalDispatchSnapshot,
  deriveDetectedBackgroundRunLabel,
  deriveFailedTurnRetryMessageId,
  deriveComposerSendState,
  deriveProviderAuthReconnectPrompt,
  deriveProviderSendPreflight,
  type ProviderSendPreflightPrompt,
  filterUnresolvedProviderBackgroundRuns,
  type ProviderBackgroundRunState,
  isRetryableThreadError,
  shouldShowThreadErrorNotice,
  countApprovalAnswerFailures,
  scrollMetricsDistanceFromEnd,
  deriveTimelineScrolledFarFromEnd,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LEGACY_LAST_INVOKED_SCRIPT_BY_PROJECT_KEYS,
  LastInvokedScriptByProjectSchema,
  PullRequestDialogState,
  buildModelHandoffConfirmCopy,
  classifyModelSwitch,
  settledSession,
  threadHasStarted,
  cloneComposerAttachmentForRetry,
  deriveLockedProvider,
  appendRestoredFollowUpText,
  readComposerAttachment,
  reconcileSteeringHandoffStatuses,
  resolveQueuedFollowUpSendNowMode,
  type QueuedFollowUpSendNowMode,
  reconcileMountedTerminalThreadIds,
  resolveSendEnvMode,
  withMatchedProviderRuns,
  revokeUserMessagePreviewUrls,
  shouldRefreshThreadDetailAfterEventLoopStall,
  shouldOfferFailedTurnRetry,
  shouldWriteThreadErrorToCurrentServerThread,
  THREAD_DETAIL_STALL_PROBE_INTERVAL_MS,
  waitForStartedServerThread,
  mergeLocalDraftThreadWithServerThread,
  buildRevertConfirmView,
  resolveRemoteBehindCount,
  resolveWorkingTreeChanges,
  type RevertConfirmView,
  resolveThreadBranchToRecord,
  deriveOwnThreadActivities,
  deriveSubagentSpawnCallIds,
  deriveThreadForkContextEntries,
  deriveThreadMovedInEntries,
  deriveThreadProviderBackgroundRuns,
  deriveThreadSideAnswers,
  deriveThreadSubagentActivityState,
  deriveThreadTimelineEntries,
  deriveThreadWorkLogEntries,
  deriveThreadRevertTurnCountByUserMessageId,
  deriveTurnDiffSummaryByAssistantMessageId,
  deriveThreadContextCompactionInProgress,
  requestSetupTerminalReveal,
  settleSetupTerminalReveal,
  buildThreadStartBootstrap,
  existingWorktreeCreateFields,
  firstWorkNeedsWorktree,
  goalSavesModelPick,
  followAutomaticSwitches,
  type FollowedSwitches,
} from "./ChatView.logic";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { selectThreadBrowserState, useBrowserPanelStore } from "../browserPanelStore";
import { useComposerHandleContext } from "../composerHandleContext";
import {
  useServerAvailableEditors,
  useServerConfig,
  useServerKeybindings,
} from "~/rpc/serverState";
import { isAppBackendEnvironment } from "../environments/providerComputer";
import { refreshProviderStatus } from "../environments/providerStatusRefresh";
import {
  collectUserMessageBlobPreviewSlots,
  retainAttachmentPreviewHandoffs,
  selectAttachmentPreviewHandoffs,
  selectOptimisticThreadMessages,
  useOptimisticThreadMessagesStore,
} from "../optimisticThreadMessages";
import {
  describeDispatchFailure,
  isUncertainDispatchFailure,
  sanitizeThreadErrorMessage,
} from "~/rpc/transportError";
import {
  refreshThreadDetailSubscription,
  retainThreadDetailSubscription,
} from "../environments/runtime/service";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Checkbox } from "./ui/checkbox";
import { HeaderEdgeFade } from "./HeaderEdgeFade";
import { TitleBarContent, useTitleBarRowPresent } from "./sidebar/titleBarSlot";
import {
  canRequestProviderRateLimitResetCredit,
  hasClaimableResetCreditForModel,
  isProviderUsageLimitErrorMessage,
  useProviderRateLimitResetCredit,
} from "./ProviderRateLimitResetCredit";
import { providerExternalResetsLink } from "~/lib/providerUsage";
import {
  buildVersionMismatchDismissalKey,
  dismissVersionMismatch,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
} from "../versionSkew";
import { derivePlanTaskBadge } from "../planPanelState";
import {
  deriveDisplayProviderInstanceEntries,
  getProviderInstanceEntry,
  type ProviderInstanceEntry,
  resolveComposerProviderSelection,
} from "../providerInstances";

/** The terminal actions the command palette runs for the thread on screen. */
type TerminalCommandKind = "toggle" | "new" | "split" | "find" | "clear" | "restart" | "kill";

const EMPTY_WORKFLOW_RUNS: ReadonlyArray<OrchestrationWorkflowRun> = [];
const EMPTY_AGENT_PAGES: ReadonlyArray<OrchestrationAgentPage> = [];
const EMPTY_COMMAND_REQUESTS: ReadonlyArray<OrchestrationCommandRequest> = [];
const EMPTY_PROPOSED_PLANS: ProposedPlan[] = [];
const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
const EMPTY_MESSAGES: ChatMessage[] = [];
const NO_THREAD_DERIVATION_KEY = "";
// The room the window's title row keeps for a thread's title (and its
// project's name) beside the header's chips and buttons. Narrower than that,
// the header moves to a row of its own.
const CHAT_HEADER_TITLE_MIN_WIDTH_PX = 160;
const EMPTY_TURN_IDS: ReadonlyArray<TurnId> = [];
const NO_SEEN_TURNS = { threadId: null, turnIds: EMPTY_TURN_IDS } as const;
const EMPTY_QUEUED_FOLLOW_UPS: ReadonlyArray<OrchestrationQueuedFollowUp> = [];
const EMPTY_PROVIDERS: ServerProvider[] = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};
const EMPTY_PENDING_USER_INPUTS: PendingUserInput[] = [];
const EMPTY_SUBAGENT_ITEMS: ReadonlyArray<SubagentProgressItem> = [];
const EMPTY_DETECTED_BACKGROUND_RUNS: ThreadBackgroundRunItem[] = [];
const EMPTY_COMPOSER_NOTICES: ReadonlyArray<ComposerNotice> = [];

function sameBackgroundRunMap(
  left: ReadonlyMap<string, ThreadBackgroundRunItem>,
  right: ReadonlyMap<string, ThreadBackgroundRunItem>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [key, leftRun] of left) {
    const rightRun = right.get(key);
    if (!rightRun || JSON.stringify(leftRun) !== JSON.stringify(rightRun)) {
      return false;
    }
  }
  return true;
}

function sameRoomTurnOwners(
  keptMessages: ReadonlyArray<ChatMessage>,
  nextMessages: ReadonlyArray<ChatMessage>,
): boolean {
  if (keptMessages === nextMessages) return true;
  if (keptMessages.length === nextMessages.length) {
    let allSameOwner = true;
    for (let index = 0; index < nextMessages.length; index += 1) {
      const kept = keptMessages[index]!;
      const next = nextMessages[index]!;
      if (kept === next) continue;
      if (
        kept.role !== next.role ||
        kept.turnId !== next.turnId ||
        (kept.participantId ?? null) !== (next.participantId ?? null)
      ) {
        allSameOwner = false;
        break;
      }
    }
    if (allSameOwner) return true;
  }
  const keptOwners = roomTurnOwners(keptMessages);
  const nextOwners = roomTurnOwners(nextMessages);
  if (keptOwners.size !== nextOwners.size) return false;
  for (const [turnId, owner] of nextOwners) {
    if (keptOwners.get(turnId) !== owner) return false;
  }
  return true;
}

/**
 * Keeps ChatComposer's `activeThread` reference stable across streaming text
 * deltas: every non-message field (besides `updatedAt`) must match, plus any
 * awaiting invite message and room turn-owner map.
 */
function sameComposerThread(kept: Thread | undefined, next: Thread | undefined): boolean {
  if (kept === next) return true;
  if (!kept || !next) return false;
  const keptRecord = kept as unknown as Record<string, unknown>;
  const nextRecord = next as unknown as Record<string, unknown>;
  const keptKeys = Object.keys(keptRecord);
  const nextKeys = Object.keys(nextRecord);
  if (keptKeys.length !== nextKeys.length) return false;
  for (const key of nextKeys) {
    if (key === "messages" || key === "updatedAt") continue;
    if (!Object.is(keptRecord[key], nextRecord[key])) return false;
  }
  // The messages say whether a move to a backup was called off, and so whose session this is.
  if (settledSession(kept) !== settledSession(next)) return false;
  const invite = next.agentRequests ? awaitingInvite(next.agentRequests) : undefined;
  if (invite !== undefined) {
    const keptInviteMessage = kept.messages.find((entry) => entry.id === invite.requestMessageId);
    const nextInviteMessage = next.messages.find((entry) => entry.id === invite.requestMessageId);
    if (keptInviteMessage !== nextInviteMessage) return false;
  }
  if (
    hasAgentRecords({ participants: next.participants ?? [] }) &&
    !sameRoomTurnOwners(kept.messages, next.messages)
  ) {
    return false;
  }
  return true;
}
/** A provider-tracked run as the run list renders it. The provider never gives
 *  us a pid or a terminal for one, so stopping it goes through the agent when
 *  its driver can stop the task, else the command and URL hints — which is
 *  also what decides whether it can be stopped at all. */
function toThreadBackgroundRunItem<Run extends ProviderBackgroundRunState>(
  run: Run,
): Run & {
  terminalId: null;
  pid: null;
  port: null;
  elapsed: null;
  canStop: boolean;
  cwd: null;
} {
  return {
    ...run,
    terminalId: null,
    pid: null,
    port: null,
    elapsed: null,
    canStop:
      run.providerTaskId !== undefined ||
      run.command !== null ||
      run.commandHints.length > 0 ||
      run.urls.length > 0 ||
      run.pids.length > 0,
    cwd: null,
  };
}
const CODEX_PROVIDER_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_PROVIDER_DRIVER = ProviderDriverKind.make("claudeAgent");
const PROGRAMMATIC_STICK_TO_BOTTOM_SUPPRESS_MS = 600;
const INTERRUPT_RETRY_DELAY_MS = 12_000;
type McpAuthReconnectStatus = "running" | "completed";

function finiteScrollMetric(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function scrollableNodeMetrics(node: unknown): {
  readonly scrollOffset: number;
  readonly viewportLength: number;
  readonly contentLength: number;
} | null {
  if (!node || typeof node !== "object") {
    return null;
  }

  const metrics = node as {
    readonly scrollTop?: number | null;
    readonly scrollHeight?: number | null;
    readonly clientHeight?: number | null;
  };
  const viewportLength = finiteScrollMetric(metrics.clientHeight);
  const contentLength = finiteScrollMetric(metrics.scrollHeight);
  if (viewportLength === null || contentLength === null) {
    return null;
  }

  return {
    scrollOffset: finiteScrollMetric(metrics.scrollTop) ?? 0,
    viewportLength,
    contentLength,
  };
}

function readLegendListEnd(list: LegendListRef | null) {
  const metrics = scrollableNodeMetrics(list?.getScrollableNode());
  if (metrics === null) {
    return { isAtEnd: list?.getState().isAtEnd ?? false, distanceFromEnd: null };
  }
  const distanceFromEnd = scrollMetricsDistanceFromEnd(metrics);
  return { isAtEnd: distanceFromEnd <= DEFAULT_SCROLL_END_TOLERANCE_PX, distanceFromEnd };
}

// Collapsing the questions panel frees (expanded height − collapsed bar height) of
// timeline space. Auto-collapse is only safe once the user has scrolled past that
// amount plus the at-end tolerance — any earlier and the reveal shifts their view
// or flips the at-end signal back on (see deriveTimelineScrolledFarFromEnd).
const QUESTIONS_COLLAPSED_BAR_PX = 44;
const QUESTIONS_COLLAPSE_GUARD_PX = 36;

function questionsPanelCollapseThresholdPx(): number | null {
  const node = document.querySelector('[data-composer-questions-expanded="true"]');
  if (!(node instanceof HTMLElement)) {
    return null;
  }
  return Math.max(
    QUESTIONS_COLLAPSE_GUARD_PX + DEFAULT_SCROLL_END_TOLERANCE_PX,
    node.offsetHeight -
      QUESTIONS_COLLAPSED_BAR_PX +
      DEFAULT_SCROLL_END_TOLERANCE_PX +
      QUESTIONS_COLLAPSE_GUARD_PX,
  );
}

function providerSupportsManualContextCompaction(
  provider: ServerProvider | null,
  driver: ProviderDriverKind,
): boolean {
  if (driver === CODEX_PROVIDER_DRIVER) {
    return true;
  }
  if (driver !== CLAUDE_PROVIDER_DRIVER) {
    return false;
  }
  return (
    provider?.slashCommands.some((command) => command.name.trim().toLowerCase() === "compact") ??
    false
  );
}

function mcpAuthReconnectStateKey(providerInstanceId: ProviderInstanceId, serverName: string) {
  return `${providerInstanceId}\u001f${serverName}`;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

const BACKGROUND_RUN_DETECTION_RETRY_DELAYS_MS = [250, 750, 2_000, 4_000] as const;

function backgroundRunCommandFingerprint(command: string | null | undefined): string | null {
  if (!command) return null;
  const normalized =
    normalizeTerminalActivityCommand(command) ?? command.replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized.toLowerCase() : null;
}

type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connectionState: "connecting" | "disconnected" | "error";
};

type SteeringMessageHandoff = {
  readonly id: MessageId;
  readonly threadKey: string;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  /** See ChatMessage.pastedRanges. */
  readonly pastedRanges?: ChatMessage["pastedRanges"];
  readonly createdAt: string;
  readonly status: "queued" | "read";
  readonly fromQueue?: boolean | undefined;
  readonly sendCommandId?: string | undefined;
  readonly queuedEntryBeforeSend?: OrchestrationQueuedFollowUp | undefined;
};

function formatOutgoingPrompt(text: string): string {
  return text.trim();
}

const FORK_SOURCE_EXCERPT_CHARS = 1_200;
const DEFAULT_FORK_THREAD_INSTRUCTION =
  "Continue from this fork point. Use the carried context for background, inspect the current files for ground truth, and take the next best step.";
const DEFAULT_CONTINUE_IN_PROJECT_INSTRUCTION =
  "Continue this conversation in the project. Use the carried context for background and apply it to this repository.";

type ForkThreadDialogState = {
  readonly threadRef: ScopedThreadRef;
  readonly sourceMessageId: MessageId;
  readonly sourceMessageRole: ChatMessage["role"];
  readonly sourceMessageText: string;
  readonly sourceAttachmentCount: number;
  readonly instruction: string;
  readonly preservedInstructionSuffix: string;
  /** What the edited message's sender brought into it: see OrchestrationMessage.pastedRanges. */
  readonly instructionPastes: ReadonlyArray<string>;
  readonly replacementAttachments: ReadonlyArray<ChatAttachment>;
  readonly replacementSkills: ReadonlyArray<ChatSkillReference>;
  readonly modelSelection: ModelSelection;
  /** Present for "Continue in project" from a General Chat. */
  readonly targetProject?: { readonly projectId: ProjectId; readonly name: string };
};

function buildForkSourceExcerpt(message: ChatMessage): string {
  const sourceText =
    message.role === "user"
      ? deriveDisplayedUserMessageState(message.text, {
          hasAttachments: (message.attachments?.length ?? 0) > 0,
        }).visibleText
      : message.text;
  return formatForkSourceExcerpt(sourceText, FORK_SOURCE_EXCERPT_CHARS);
}

/** A message an agent wrote (another room agent, another thread) is an agent's words, not the user's. */
const forkSourceRole = (
  message: Pick<ChatMessage, "role" | "fromAgent" | "fromThread">,
): ChatMessage["role"] => (isAgentOrigin(message) ? "assistant" : message.role);

function roleLabelForForkSource(role: ChatMessage["role"]): string {
  switch (role) {
    case "assistant":
      return "Assistant";
    case "system":
      return "System";
    case "user":
    default:
      return "User";
  }
}

function ForkThreadDialog(props: {
  readonly state: ForkThreadDialogState | null;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly keybindings?: ResolvedKeybindingsConfig;
  readonly terminalOpen: boolean;
  /** Settings shows the computer the thread runs on. */
  readonly providerSettingsShown: boolean;
  readonly disabled: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onInstructionChange: (instruction: string) => void;
  readonly onModelChange: (instanceId: ProviderInstanceId, model: string) => void;
  readonly onConfirm: () => void;
}) {
  const state = props.state;
  if (!state) {
    return null;
  }

  const sourceRoleLabel = roleLabelForForkSource(state.sourceMessageRole);
  const editsUserPrompt = state.sourceMessageRole === "user" && !state.targetProject;
  const instruction = state.instruction.trim();
  const canConfirm =
    instruction.length > 0 ||
    (editsUserPrompt &&
      (state.replacementAttachments.length > 0 ||
        state.preservedInstructionSuffix.trim().length > 0));
  const sourceText =
    state.sourceMessageText.length > 0 ? state.sourceMessageText : "No text in the source message.";

  return (
    <AlertDialog open onOpenChange={props.onOpenChange}>
      <AlertDialogPopup className="max-w-2xl">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {state.targetProject
              ? `Continue in ${state.targetProject.name}?`
              : editsUserPrompt
                ? "Edit this prompt in a new thread?"
                : "Continue in a new thread?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {state.targetProject
              ? `This starts a new thread in ${state.targetProject.name} immediately, seeded with a context snapshot of this chat up to the selected message. This chat stays unchanged.`
              : editsUserPrompt
                ? "This branches immediately before the selected prompt and sends your edited version. The original thread and current files stay unchanged."
                : "This starts a separate thread immediately. It uses your current files, does not checkout or revert the worktree, and carries a server-built context snapshot up to the selected message."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto px-6 pb-5">
          <div className="rounded-lg border border-border/70 bg-muted/35 px-3 py-2.5">
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/55">
              Source {sourceRoleLabel} message
            </div>
            <p className="line-clamp-4 text-sm text-muted-foreground/85">{sourceText}</p>
          </div>

          <div className="grid gap-2 rounded-lg border border-border/70 bg-background/50 px-3 py-2.5 text-xs text-muted-foreground/80 sm:grid-cols-3">
            <p>
              <span className="font-medium text-foreground/80">Files:</span>{" "}
              {state.targetProject ? `${state.targetProject.name} workspace` : "current worktree"}
            </p>
            <p>
              <span className="font-medium text-foreground/80">Revert:</span> none
            </p>
            <p>
              <span className="font-medium text-foreground/80">Images:</span>{" "}
              {state.sourceAttachmentCount > 0
                ? editsUserPrompt
                  ? "preserved with edited prompt"
                  : "copied only if carried in context"
                : "none on source message"}
            </p>
          </div>

          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-muted-foreground">
              {editsUserPrompt ? "Edited prompt" : "First message"}
            </span>
            <Textarea
              value={state.instruction}
              onChange={(event) => props.onInstructionChange(event.currentTarget.value)}
              placeholder={DEFAULT_FORK_THREAD_INSTRUCTION}
              size="lg"
            />
          </label>

          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Model for the fork</span>
            <ProviderModelPicker
              activeInstanceId={state.modelSelection.instanceId}
              model={state.modelSelection.model}
              lockedProvider={null}
              lockedContinuationGroupKey={null}
              instanceEntries={props.providerInstanceEntries}
              {...(props.keybindings ? { keybindings: props.keybindings } : {})}
              modelOptionsByInstance={props.modelOptionsByInstance}
              terminalOpen={props.terminalOpen}
              providerSettingsShown={props.providerSettingsShown}
              side="top"
              triggerVariant="outline"
              triggerClassName="w-full max-w-none"
              disabled={props.disabled}
              onInstanceModelChange={props.onModelChange}
            />
          </div>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={props.disabled} />}>
            Cancel
          </AlertDialogClose>
          <Button disabled={props.disabled || !canConfirm} onClick={props.onConfirm}>
            {state.targetProject ? "Continue in project" : "Start branch"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
/** The message a revert takes back, for the composer to edit. */
interface RevertedMessage {
  readonly text: string;
  readonly pastes: ReadonlyArray<string>;
}

interface RevertThreadDialogState {
  /** One per preview, so a newer one starts with its own boxes checked. */
  readonly commandId: CommandId;
  readonly threadRef: ScopedThreadRef;
  readonly turnCount: number;
  readonly expectedTurnId: TurnId | null | undefined;
  readonly expectedCheckpoint: string | null | undefined;
  readonly workspaceRestoreConfirmed: boolean;
  readonly revertedMessage: RevertedMessage | undefined;
  readonly view: RevertConfirmView;
}

function RevertFileList(props: {
  readonly label: string;
  readonly files: ReadonlyArray<ReadonlyArray<string>>;
  readonly checked: ReadonlySet<ReadonlyArray<string>>;
  readonly disabled: boolean;
  readonly onCheck: (files: ReadonlyArray<ReadonlyArray<string>>, on: boolean) => void;
}) {
  const { files, checked, disabled, onCheck } = props;
  const labelId = useId();
  if (files.length === 0) {
    return null;
  }

  const checkedCount = files.filter((file) => checked.has(file)).length;
  const rowClassName = cn(
    "flex min-w-0 items-start gap-2.5 px-3 py-1.5 text-xs leading-4.5 pointer-coarse:py-2",
    disabled ? "cursor-default" : "cursor-pointer hover:bg-foreground/[0.04]",
  );
  return (
    <div role="group" aria-labelledby={labelId} className="space-y-2">
      <p id={labelId}>{props.label}</p>
      <div className="overflow-hidden rounded-lg border border-border/70 bg-muted/35 py-1">
        {files.length > 1 && (
          <label className={rowClassName}>
            <Checkbox
              checked={checkedCount === files.length}
              indeterminate={checkedCount > 0 && checkedCount < files.length}
              disabled={disabled}
              onCheckedChange={(on) => onCheck(files, on)}
            />
            <span className="tabular-nums">All {files.length} files</span>
          </label>
        )}
        {files.map((file) => (
          <label key={file[0]} className={rowClassName}>
            <Checkbox
              checked={checked.has(file)}
              disabled={disabled}
              onCheckedChange={(on) => onCheck([file], on)}
            />
            <code className="min-w-0 font-mono break-all text-foreground/90">
              {file.join(" → ")}
            </code>
          </label>
        ))}
      </div>
    </div>
  );
}

function RevertThreadDialog(props: {
  readonly state: RevertThreadDialogState;
  readonly disabled: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onConfirm: (paths: ReadonlyArray<string>) => void;
}) {
  const view = props.state.view;
  const [checked, setChecked] = useState<ReadonlySet<ReadonlyArray<string>>>(
    () => new Set(view.reportedFiles),
  );
  const choices = {
    checked,
    disabled: props.disabled,
    onCheck: (changed: ReadonlyArray<ReadonlyArray<string>>, on: boolean) => {
      setChecked(
        (current) =>
          new Set(
            on ? [...current, ...changed] : [...current].filter((file) => !changed.includes(file)),
          ),
      );
    },
  };
  return (
    <AlertDialog open onOpenChange={props.onOpenChange}>
      <AlertDialogPopup className="max-w-lg">
        <AlertDialogHeader className="pb-3">
          <AlertDialogTitle>{view.title}</AlertDialogTitle>
          <AlertDialogDescription>{view.summary}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="min-h-0 space-y-2.5 overflow-y-auto px-6 pb-5 text-sm text-muted-foreground/85">
          {view.notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
          <RevertFileList {...choices} label="Edited by the agent:" files={view.reportedFiles} />
          <RevertFileList
            {...choices}
            label="The agent didn't report editing these. They may be your own changes, or come from a command it ran:"
            files={view.otherFiles}
          />
          {view.conflictsLabel !== null && <p>{view.conflictsLabel}</p>}
          {view.conflicts.length > 0 && (
            <ul className="space-y-1 rounded-lg border border-border/70 bg-muted/35 px-3 py-2.5">
              {view.conflicts.map((conflict) => (
                <li key={conflict.path} className="flex min-w-0 items-baseline gap-2">
                  <code className="shrink-0 rounded bg-background/60 px-1 py-0.5 font-mono text-xs text-foreground/90">
                    {conflict.path}
                  </code>
                  <span className="truncate text-xs text-muted-foreground/70">
                    {conflict.reason}
                  </span>
                </li>
              ))}
              {view.conflictOverflowCount > 0 && (
                <li className="text-xs text-muted-foreground/70">
                  and {view.conflictOverflowCount} more
                </li>
              )}
            </ul>
          )}
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={props.disabled} />}>
            Cancel
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={props.disabled}
            onClick={() => props.onConfirm([...checked].flat())}
          >
            Revert
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

const SCRIPT_TERMINAL_COLS = 120;

const SCRIPT_TERMINAL_ROWS = 30;

type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      composerFocusRequest?: number;
      /**
       * The thread's pull requests, resolved by the route that owns the Pull
       * request tab. The composer docks a row for each; a draft has none.
       */
      composerPullRequests?: ReadonlyArray<ComposerPullRequest>;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      composerFocusRequest?: number;
      routeKind: "draft";
      draftId: DraftId;
      /**
       * The new-thread screen (DraftEmptyState), brought by the pages that open
       * on it: the thread page has no use for it until a draft shows there.
       */
      newThreadScreen: ComponentType<DraftEmptyStateProps>;
    };

/** The same items in the same order: a draft list nobody touched. */
function sameItems<T>(left: ReadonlyArray<T>, right: ReadonlyArray<T>): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/** Everything in the message box, kept to tell later whether it was changed. */
type DraftContents = Pick<
  ReturnType<ChatComposerHandle["getSendContext"]>,
  | "prompt"
  | "images"
  | "terminalContexts"
  | "transcriptHighlightContexts"
  | "fileSelectionContexts"
  | "pickedElementContexts"
  | "drawingContexts"
>;

function sameDraft(left: DraftContents, right: DraftContents): boolean {
  return (
    left.prompt === right.prompt &&
    sameItems(left.images, right.images) &&
    sameItems(left.terminalContexts, right.terminalContexts) &&
    sameItems(left.transcriptHighlightContexts, right.transcriptHighlightContexts) &&
    sameItems(left.fileSelectionContexts, right.fileSelectionContexts) &&
    sameItems(left.pickedElementContexts, right.pickedElementContexts) &&
    sameItems(left.drawingContexts, right.drawingContexts)
  );
}

interface PersistentThreadTerminalDrawerProps extends Omit<
  ManagedTerminalDrawerProps,
  | "layout"
  | "cwd"
  | "worktreePath"
  | "runtimeEnv"
  | "onCloseTerminal"
  | "onRestartTerminal"
  | "onAddTerminalContext"
> {
  onAddTerminalContext: (selection: TerminalContextSelection) => void;
  onCloseTerminal: (
    threadRef: { environmentId: EnvironmentId; threadId: ThreadId },
    threadId: ThreadId,
    terminalId: string,
    options?: { sessionExited?: boolean },
  ) => void;
  onRestartTerminal: (
    threadRef: { environmentId: EnvironmentId; threadId: ThreadId },
    threadId: ThreadId,
    terminalId: string,
  ) => void;
}

/** A thread's terminal drawer: new tabs start in the thread's folder now. */
const PersistentThreadTerminalDrawer = memo(function PersistentThreadTerminalDrawer({
  onCloseTerminal,
  onRestartTerminal,
  ...props
}: PersistentThreadTerminalDrawerProps) {
  const { threadRef } = props;
  const serverThread = useStore(
    useMemo(() => createThreadCheckoutSelectorByRef(threadRef), [threadRef]),
  );
  const draftThread = useComposerDraftStore((store) => store.getDraftThreadByRef(threadRef));
  const projectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const project = useStore(useMemo(() => createProjectSelectorByRef(projectRef), [projectRef]));
  const worktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const threadEffectiveCwd = serverThread?.effectiveCwd ?? null;
  // Where a new tab starts: the thread's folder now. A tab that exists stays
  // in the folder its shell started in.
  const cwd = useMemo(
    () =>
      project
        ? resolveThreadWorkingCwd({
            projectCwd: project.cwd,
            projectKind: project.kind,
            threadId: serverThread?.id ?? null,
            worktreePath,
            effectiveCwd: threadEffectiveCwd,
          })
        : null,
    [project, serverThread, threadEffectiveCwd, worktreePath],
  );
  const runtimeEnv = useMemo(
    () =>
      project && project.kind !== "general-chat"
        ? projectScriptRuntimeEnv({
            project: { cwd: project.cwd },
            worktreePath,
          })
        : {},
    [project, worktreePath],
  );
  const closeTerminal = useCallback(
    (targetThreadRef: ScopedThreadRef, terminalId: string, options?: { sessionExited?: boolean }) =>
      onCloseTerminal(targetThreadRef, targetThreadRef.threadId, terminalId, options),
    [onCloseTerminal],
  );
  const restartTerminal = useCallback(
    (targetThreadRef: ScopedThreadRef, terminalId: string) =>
      onRestartTerminal(targetThreadRef, targetThreadRef.threadId, terminalId),
    [onRestartTerminal],
  );

  if (!project || !cwd) {
    return null;
  }

  return (
    <ManagedTerminalDrawer
      {...props}
      layout="drawer"
      cwd={cwd}
      worktreePath={worktreePath}
      runtimeEnv={runtimeEnv}
      onCloseTerminal={closeTerminal}
      onRestartTerminal={restartTerminal}
    />
  );
});

/** How recent a fetch of a new thread's checkout has to be before its ↓N counts. */
const NEW_THREAD_UPSTREAM_MAX_AGE_MS = 30_000;

export default function ChatView(props: ChatViewProps) {
  // Above the composer and the timeline, so their note fields share its dictation.
  return (
    <DictationHostProvider>
      <ChatViewContent {...props} />
    </DictationHostProvider>
  );
}

function ChatViewContent(props: ChatViewProps) {
  const { environmentId, threadId, routeKind, onDiffPanelOpen, composerFocusRequest = 0 } = props;
  const composerPullRequests =
    routeKind === "server"
      ? (props.composerPullRequests ?? NO_COMPOSER_PULL_REQUESTS)
      : NO_COMPOSER_PULL_REQUESTS;
  const draftId = routeKind === "draft" ? props.draftId : null;
  const NewThreadScreen = routeKind === "draft" ? props.newThreadScreen : LazyDraftEmptyState;
  const routeThreadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const routeThreadKey = useMemo(() => scopedThreadKey(routeThreadRef), [routeThreadRef]);
  const composerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const serverThread = useStore(
    useMemo(() => createThreadSelectorByRef(routeThreadRef), [routeThreadRef]),
  );
  const setStoreThreadError = useStore((store) => store.setError);
  const queryClient = useQueryClient();
  // Set when this chat view is Home's composer (HomeDraftView).
  const homeSurface = useHomeDraftSurface();
  const activeThreadSeenAt = useUiStateStore((store) =>
    routeKind === "server"
      ? selectThreadSeenAt(store, routeThreadKey, serverThread?.lastSeenAt)
      : undefined,
  );
  // Something new to show in this thread, read before opening it marks it
  // seen: then its chat opens at the end, not where it was left.
  const activeThreadHasNews = useStore((store) => {
    if (routeKind !== "server") return false;
    const summary = selectSidebarThreadSummaryByRef(store, routeThreadRef);
    return summary !== undefined && threadHasNewsForUser(summary, activeThreadSeenAt);
  });
  // Held stable: the timeline is memoized, and reads this only when it mounts.
  const timelineScrollMemory = useMemo(
    () =>
      routeKind === "server" ? { threadKey: routeThreadKey, hasNews: activeThreadHasNews } : null,
    [activeThreadHasNews, routeKind, routeThreadKey],
  );
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const suppressCrossProviderWarning = settings.suppressCrossProviderSwitchWarning ?? false;
  // A restored draft can show another provider without a pick in this chat.
  const pickedHandoff = useRef<{
    threadKey: string;
    from: ModelHandoffSource;
    to: ModelSelection;
  } | null>(null);
  // Kept after closing (`open: false`) so the dialog's text holds while it
  // animates out.
  const [pendingModelHandoff, setPendingModelHandoff] = useState<{
    open: boolean;
    from: ModelHandoffSource;
    instanceId: ProviderInstanceId;
    model: string;
    copy: ReturnType<typeof buildModelHandoffConfirmCopy>;
  } | null>(null);
  const closeModelHandoffDialog = useCallback(
    () => setPendingModelHandoff((current) => (current ? { ...current, open: false } : null)),
    [],
  );
  const [crossProviderDontAskAgain, setCrossProviderDontAskAgain] = useState(false);
  const [forkDialogState, setForkDialogState] = useState<ForkThreadDialogState | null>(null);
  const [revertDialogState, setRevertDialogState] = useState<RevertThreadDialogState | null>(null);
  // A command an agent ran, in "Add a check". It stays while the dialog closes.
  const [checksToAdd, setChecksToAdd] = useState<ChecksToStartWith | null>(null);
  const [addCheckOpen, setAddCheckOpen] = useState(false);
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const timestampFormat = settings.timestampFormat;
  const navigate = useNavigate();
  const { handleNewThread } = useNewThreadHandler();
  const rawSearch = useSearch({
    strict: false,
    select: (params) => parseDiffRouteSearch(params),
  });
  const timelineSearchTarget = useMemo(
    () =>
      rawSearch.focusMessageId
        ? {
            messageId: rawSearch.focusMessageId,
            query: rawSearch.focusQuery ?? "",
            requestKey: rawSearch.focusRequest ?? "initial",
          }
        : null,
    [rawSearch.focusMessageId, rawSearch.focusQuery, rawSearch.focusRequest],
  );
  const timelineSearchTargetRef = useRef(timelineSearchTarget);
  timelineSearchTargetRef.current = timelineSearchTarget;
  const shouldUseRightPanelSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  // With a title row the header's own row (a window too narrow for the header
  // up there) is the desktop one; without, it's a phone's.
  const titleRowPresent = useTitleBarRowPresent();
  // Auto-focusing the composer on touch devices pops the on-screen keyboard
  // over the conversation, so thread-entry focus is desktop-only.
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const { resolvedTheme } = useTheme();
  // Granular store selectors — avoid subscribing to prompt changes.
  const composerRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.runtimeMode ?? null,
  );
  const composerInteractionMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.interactionMode ?? null,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const composerActiveModelSelection = useComposerDraftStore((store) =>
    composerDraftActiveModelSelection(store.getComposerDraft(composerDraftTarget)),
  );
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const prefillComposerDraftPrompt = useComposerDraftStore((store) => store.prefillEmptyPrompt);
  const addComposerDraftAttachments = useComposerDraftStore((store) => store.addAttachments);
  const setComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.setTerminalContexts,
  );
  const setComposerDraftTranscriptHighlightContexts = useComposerDraftStore(
    (store) => store.setTranscriptHighlightContexts,
  );
  const addComposerDraftFileSelectionContext = useComposerDraftStore(
    (store) => store.addFileSelectionContext,
  );
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setComposerDraftRuntimeMode = useComposerDraftStore((store) => store.setRuntimeMode);
  const setComposerDraftInteractionMode = useComposerDraftStore(
    (store) => store.setInteractionMode,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const promptRef = useRef("");
  const activeComposerDraftTargetKey =
    typeof composerDraftTarget === "string"
      ? composerDraftTarget
      : scopedThreadKey(composerDraftTarget);
  const activeComposerDraftTargetKeyRef = useRef(activeComposerDraftTargetKey);
  useLayoutEffect(() => {
    activeComposerDraftTargetKeyRef.current = activeComposerDraftTargetKey;
  }, [activeComposerDraftTargetKey]);
  const composerAttachmentsRef = useRef<ComposerAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const composerTranscriptHighlightContextsRef = useRef<TranscriptHighlightContextDraft[]>([]);
  const composerFileSelectionContextsRef = useRef<FileSelectionContextDraft[]>([]);
  const composerPickedElementContextsRef = useRef<PickedElementContextDraft[]>([]);
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  // "Send as plain text" for a message holding Claude's workflow keyword.
  // Belongs to the message being written: cleared as it is sent and when the
  // thread changes.
  const [workflowKeywordSuppressed, setWorkflowKeywordSuppressed] = useState(false);
  const toggleWorkflowKeyword = useCallback(
    () => setWorkflowKeywordSuppressed((current) => !current),
    [],
  );
  const composerRef = useComposerHandleContext() ?? localComposerRef;
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // Hysteresis-gated "far from bottom" signal for the composer questions panel —
  // see deriveTimelineScrolledFarFromEnd for why plain at-end would oscillate.
  const [isTimelineScrolledFarFromEnd, setIsTimelineScrolledFarFromEnd] = useState(false);
  const [stickToBottomRequestKey, setStickToBottomRequestKey] = useState(0);
  const [previewedFile, setPreviewedFile] = useState<FilePreviewRequest | null>(null);
  const [steeringMessagesById, setSteeringMessagesById] = useState<
    Record<string, SteeringMessageHandoff>
  >({});
  const [sendingQueuedFollowUpIds, setSendingQueuedFollowUpIds] = useState<ReadonlySet<MessageId>>(
    () => new Set(),
  );
  const sendingQueuedFollowUpIdsRef = useRef(new Set<MessageId>());
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, string | null>
  >({});
  const [isConnecting, _setIsConnecting] = useState(false);
  const [revertingCheckpointThreadKeys, setRevertingCheckpointThreadKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const revertingCheckpointThreadKeysRef = useRef<Set<string>>(new Set());
  const [contextCompactDispatchingThreadId, setContextCompactDispatchingThreadId] =
    useState<ThreadId | null>(null);
  const [turnRetryDispatchingThreadId, setTurnRetryDispatchingThreadId] = useState<ThreadId | null>(
    null,
  );
  const [respondingRequestIds, setRespondingRequestIds] = useState<ApprovalRequestId[]>([]);
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    ApprovalRequestId[]
  >([]);
  const interruptInFlightTurnByThreadRef = useRef(new Map<ThreadId, TurnId | null>());
  const backgroundWorkStopInFlightRef = useRef(new Set<ThreadId>());
  const [terminalFocusRequestId, setTerminalFocusRequestId] = useState(0);
  const [pullRequestDialogState, setPullRequestDialogState] =
    useState<PullRequestDialogState | null>(null);
  // Find in the terminal was asked for; the drawer opens it in the active tab.
  const [terminalFindRequested, setTerminalFindRequested] = useState(false);
  const [pendingServerThreadEnvMode, setPendingServerThreadEnvMode] =
    useState<DraftThreadEnvMode | null>(null);
  // The base an empty server thread's new worktree starts from, before it is
  // sent; `fromSetting` while it is the one "New worktrees from" gave.
  const [pendingServerThreadBase, setPendingServerThreadBase] = useState<{
    readonly branch: string | null;
    readonly fromSetting: boolean;
  }>();
  const onPendingServerThreadBaseChange = useCallback(
    (branch: string | null, options?: { readonly fromSetting?: boolean }) =>
      setPendingServerThreadBase({ branch, fromSetting: options?.fromSetting === true }),
    [],
  );
  const [lastInvokedScriptByProjectId, setLastInvokedScriptByProjectId] = useLocalStorage(
    LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
    {},
    LastInvokedScriptByProjectSchema,
    { legacyKeys: LEGACY_LAST_INVOKED_SCRIPT_BY_PROJECT_KEYS },
  );
  const legendListRef = useRef<LegendListRef | null>(null);
  const isAtEndRef = useRef(true);
  // Scoped per thread key so an in-flight send on one thread never blocks
  // sending in another thread while ChatView stays mounted across switches.
  const sendInFlightKeysRef = useRef(new Set<string>());
  const isSendInFlight = useCallback((key: string) => sendInFlightKeysRef.current.has(key), []);
  const beginSendInFlight = useCallback((key: string) => {
    sendInFlightKeysRef.current.add(key);
  }, []);
  const endSendInFlight = useCallback((key: string) => {
    sendInFlightKeysRef.current.delete(key);
  }, []);
  const terminalOpenByThreadRef = useRef<Record<string, boolean>>({});
  const programmaticStickToBottomSuppressUntilRef = useRef(0);

  const terminalState = useTerminalStateStore((state) =>
    selectThreadTerminalState(state.terminalStateByThreadKey, routeThreadRef),
  );
  const terminalCommandPendingByKey = useTerminalStateStore(
    (state) => state.terminalCommandPendingByKey,
  );
  const activeTerminalTabs = useTerminalStateStore((state) =>
    selectTerminalTabs(state.terminalTabsByThreadKey, routeThreadRef),
  );
  const terminalActivityStartedAtByKey = useTerminalStateStore(
    (state) => state.terminalActivityStartedAtByKey,
  );
  const terminalActivityCommandByKey = useTerminalStateStore(
    (state) => state.terminalActivityCommandByKey,
  );
  const openTerminalThreadKeys = useTerminalStateStore(
    useShallow((state) =>
      Object.entries(state.terminalStateByThreadKey).flatMap(([nextThreadKey, nextTerminalState]) =>
        nextTerminalState.terminalOpen ? [nextThreadKey] : [],
      ),
    ),
  );
  const storeSetTerminalOpen = useTerminalStateStore((s) => s.setTerminalOpen);
  const storeSplitTerminal = useTerminalStateStore((s) => s.splitTerminal);
  const storeNewTerminal = useTerminalStateStore((s) => s.newTerminal);
  const storeSetActiveTerminal = useTerminalStateStore((s) => s.setActiveTerminal);
  const removeComposerDraftTerminalContextsForTerminal = useComposerDraftStore(
    (store) => store.removeTerminalContextsForTerminal,
  );
  // Of the threads with a terminal open, the ones the store still lists. Only
  // those few keys are looked up, so a store update (every streamed delta)
  // never builds the whole thread list.
  const openTerminalServerThreadKeys = useStore(
    useShallow((state) =>
      openTerminalThreadKeys.filter((nextThreadKey) =>
        selectThreadListedByRef(state, parseScopedThreadKey(nextThreadKey)),
      ),
    ),
  );
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const optimisticUserMessages = useOptimisticThreadMessagesStore(
    useShallow((store) => selectOptimisticThreadMessages(store, routeThreadRef)),
  );
  const attachmentPreviewHandoffByMessageId = useOptimisticThreadMessagesStore((store) =>
    selectAttachmentPreviewHandoffs(store, routeThreadRef),
  );
  const addOptimisticThreadMessage = useOptimisticThreadMessagesStore((store) => store.addMessage);
  const removeOptimisticThreadMessages = useOptimisticThreadMessagesStore(
    (store) => store.removeMessages,
  );
  const acknowledgeOptimisticThreadMessages = useOptimisticThreadMessagesStore(
    (store) => store.acknowledgeMessages,
  );
  const clearAttachmentPreviewHandoff = useOptimisticThreadMessagesStore(
    (store) => store.clearPreviewHandoff,
  );
  const draftThreadKeys = useMemo(
    () =>
      Object.values(draftThreadsByThreadKey).map((draftThread) =>
        scopedThreadKey(scopeThreadRef(draftThread.environmentId, draftThread.threadId)),
      ),
    [draftThreadsByThreadKey],
  );
  const [mountedTerminalThreadKeys, setMountedTerminalThreadKeys] = useState<string[]>([]);
  const mountedTerminalThreadRefs = useMemo(
    () =>
      mountedTerminalThreadKeys.flatMap((mountedThreadKey) => {
        const mountedThreadRef = parseScopedThreadKey(mountedThreadKey);
        return mountedThreadRef ? [{ key: mountedThreadKey, threadRef: mountedThreadRef }] : [];
      }),
    [mountedTerminalThreadKeys],
  );

  const localDraftError =
    routeKind === "server" && serverThread
      ? null
      : ((draftId ? localDraftErrorsByDraftId[draftId] : null) ?? null);
  // A new thread's first message on its way: the chat names the agent at
  // work by it until the server has the thread.
  const pendingFirstSend = useFirstSend(routeThreadKey);
  const sentModelSelection = pendingFirstSend?.modelSelection ?? null;
  const fallbackInstanceId = useDraftFallbackInstanceId(
    draftId,
    draftThread?.environmentId ?? null,
  );
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread(
            threadId,
            draftThread,
            // What its first message went out with, else the model picked in
            // its composer. Deliberately not the project's persisted
            // `defaultModelSelection`: nothing writes that field anymore, so
            // old projects carry pins from whenever they were created (e.g. a
            // long-retired model). A draft with nothing picked gets this
            // placeholder; the composer resolves the agent's own default model.
            sentModelSelection ??
              composerActiveModelSelection ?? {
                instanceId: fallbackInstanceId,
                model: DEFAULT_MODEL,
              },
            localDraftError,
          )
        : undefined,
    [
      composerActiveModelSelection,
      draftThread,
      fallbackInstanceId,
      localDraftError,
      sentModelSelection,
      threadId,
    ],
  );
  const isServerThread = routeKind === "server" && serverThread !== undefined;
  const activeThread = useMemo(
    () =>
      isServerThread
        ? serverThread
        : mergeLocalDraftThreadWithServerThread(localDraftThread, serverThread),
    [isServerThread, localDraftThread, serverThread],
  );
  // A scheduled task's run thread: its first message folds to this line.
  const scheduledRunLabel = useScheduledRunLabel(
    activeThread?.environmentId,
    activeThread?.scheduledRun,
  );
  const pickedRuntimeMode =
    composerRuntimeMode ?? activeThread?.runtimeMode ?? DEFAULT_COMPOSER_RUNTIME_MODE;
  // The chat may have been lowered from another device since that pick. An app
  // that can't raise it would have every message refused.
  const mayAllowRequests = useMayAllowRequests(environmentId);
  const accessCeiling = isServerThread && !mayAllowRequests ? serverThread.runtimeMode : null;
  const runtimeMode =
    accessCeiling === null ? pickedRuntimeMode : saferRuntimeMode(pickedRuntimeMode, accessCeiling);
  const interactionMode =
    composerInteractionMode ?? activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = isLocalDraftThread;
  const rightPanelStateKey =
    routeKind === "draft" && draftId ? draftRightPanelStateKey(draftId) : routeThreadKey;
  // The sidebar's tab strip is owned by the route that renders it; the header
  // reads the same store so its panel button agrees with what is on screen.
  // The button reflects the sidebar as a whole: it stays pressed on any tab,
  // and on the launcher.
  const rightPanelTabs = useRightPanelTabs(rightPanelStateKey);
  const rightPanelEngaged = rightPanelTabs.visible;
  // A hidden sidebar keeps its active tab for when it comes back, so the
  // Agents tab only counts as open while the sidebar is showing.
  const agentsPanelOpen = rightPanelTabs.visible && rightPanelTabs.activeTab === "agents";
  const activeThreadId = activeThread?.id ?? null;
  // Keyed on the ids, not the thread: the thread changes on every streamed
  // word, and about forty callbacks and the code blocks' Run buttons hang off
  // this ref.
  const activeThreadEnvironmentId = activeThread?.environmentId ?? null;
  const activeThreadRef = useMemo(
    () =>
      activeThreadEnvironmentId !== null && activeThreadId !== null
        ? scopeThreadRef(activeThreadEnvironmentId, activeThreadId)
        : null,
    [activeThreadEnvironmentId, activeThreadId],
  );
  const activeThreadKey = activeThreadRef ? scopedThreadKey(activeThreadRef) : null;
  const isRevertingCheckpoint =
    activeThreadKey !== null && revertingCheckpointThreadKeys.has(activeThreadKey);
  // Lets async work started on one thread tell whether the user is still on it.
  const activeThreadKeyRef = useRef(activeThreadKey);
  // Increments on every thread or draft switch so async callbacks started on an
  // earlier visit to thread A still bail out if the user switches A -> B -> A.
  const threadVisitStateRef = useRef<{ key: string; seq: number }>({
    key: "",
    seq: 0,
  });
  useLayoutEffect(() => {
    const nextKey = `${activeThreadKey ?? ""}\0${activeComposerDraftTargetKey}`;
    if (threadVisitStateRef.current.key !== nextKey) {
      threadVisitStateRef.current = {
        key: nextKey,
        seq: threadVisitStateRef.current.seq + 1,
      };
    }
  }, [activeThreadKey, activeComposerDraftTargetKey]);
  useEffect(() => {
    setWorkflowKeywordSuppressed(false);
  }, [activeThreadKey]);
  activeThreadKeyRef.current = activeThreadKey;
  const existingOpenTerminalThreadKeys = useMemo(() => {
    const existingThreadKeys = new Set<string>([
      ...openTerminalServerThreadKeys,
      ...draftThreadKeys,
    ]);
    return openTerminalThreadKeys.filter((nextThreadKey) => existingThreadKeys.has(nextThreadKey));
  }, [draftThreadKeys, openTerminalServerThreadKeys, openTerminalThreadKeys]);
  const activeLatestTurn = activeThread?.latestTurn ?? null;
  useEffect(() => {
    setMountedTerminalThreadKeys((currentThreadIds) => {
      const nextThreadIds = reconcileMountedTerminalThreadIds({
        currentThreadIds,
        openThreadIds: existingOpenTerminalThreadKeys,
        activeThreadId: activeThreadKey,
        activeThreadTerminalOpen: Boolean(activeThreadKey && terminalState.terminalOpen),
        maxHiddenThreadCount: MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
      });
      return currentThreadIds.length === nextThreadIds.length &&
        currentThreadIds.every((nextThreadId, index) => nextThreadId === nextThreadIds[index])
        ? currentThreadIds
        : nextThreadIds;
    });
  }, [activeThreadKey, existingOpenTerminalThreadKeys, terminalState.terminalOpen]);
  const latestTurnSettled = isLatestTurnSettled(activeLatestTurn, activeThread?.session ?? null);
  // Same rule as the sidebar's "Waiting" pill: settled, but a provider
  // task will start the thread back up on its own.
  const waitingOnBackgroundTasks = isWaitingOnBackgroundTasks(
    activeLatestTurn,
    activeThread?.session ?? null,
  );
  // What it waits on, for the timeline's anchor. Memoized on the session so
  // the timeline's rows only rebuild when the wait itself changes.
  const activeSession = activeThread?.session ?? null;
  const awaitedTasks = useMemo(
    () => (waitingOnBackgroundTasks ? describedAwaitedTasks(activeSession) : null),
    [activeSession, waitingOnBackgroundTasks],
  );
  const activeProjectRef = activeThread
    ? scopeProjectRef(activeThread.environmentId, activeThread.projectId)
    : null;
  const activeProject = useStore(
    useMemo(() => createProjectSelectorByRef(activeProjectRef), [activeProjectRef]),
  );
  // General Chat threads run in a per-thread scratch workspace: source-control
  // and project scripts stay hidden, while the scratch folder, browser panel,
  // Media tab, and plans stay available.
  const isGeneralChatThread = activeProject?.kind === "general-chat";
  // Which surfaces this thread's sidebar offers. Resolved from the same inputs
  // the route uses, so the header's entry points can never land on a tab the
  // strip would refuse to show.
  const devicesSupported = useDevicesSupported(environmentId);
  const rightPanelAvailableTabs = useMemo(
    () =>
      availableRightPanelTabs({
        isGeneralChat: isGeneralChatThread,
        isDraft: routeKind === "draft" || !isServerThread,
        devicesSupported,
      }),
    [devicesSupported, isGeneralChatThread, isServerThread, routeKind],
  );
  /**
   * A picked element becomes a context attached to the message, not text in it.
   * It is the same shape as a terminal excerpt or a highlighted quote: evidence
   * carried alongside what you are asking, removable before you send, and left
   * out of the prompt you are still writing.
   */
  const appendPickedElementToComposer = useCallback(
    (
      element: DesktopPreviewPickedElement,
      groupId: string | null,
      originThreadKey?: string,
      options?: { readonly focus?: boolean },
    ) => {
      if (originThreadKey !== undefined && activeThreadKeyRef.current !== originThreadKey) {
        return;
      }
      composerRef.current?.addPickedElementContext(
        pickedElementFromPreview(element, groupId ?? undefined),
        options,
      );
    },
    [composerRef],
  );

  // The preview's reported errors travel as a small text attachment: a chip
  // like any other file, rather than a wall of pasted text.
  const appendPageErrorsToComposer = useCallback(
    (attachment: { name: string; text: string }, originThreadKey?: string) => {
      if (originThreadKey !== undefined && activeThreadKeyRef.current !== originThreadKey) {
        return;
      }
      composerRef.current?.addTextFileAttachment(attachment);
    },
    [composerRef],
  );

  // The project's worktrees made outside Threadlines, offered under the
  // composer: a row points this draft at
  // one, and the list makes threads with the composer's model and access.
  const draftProjectId = draftThread?.projectId ?? null;
  const draftWorktreePath = draftThread?.worktreePath ?? null;
  const pickupProjectCwd = activeProject?.cwd ?? null;
  const worktreePickup = useMemo<DraftWorktreePickup | null>(() => {
    if (
      !isLocalDraftThread ||
      draftProjectId === null ||
      pickupProjectCwd === null ||
      isGeneralChatThread
    ) {
      return null;
    }
    return {
      projectRef: scopeProjectRef(environmentId, draftProjectId),
      projectCwd: pickupProjectCwd,
      draftWorktreePath,
      onWorkHere: (worktree) => {
        setDraftThreadContext(composerDraftTarget, {
          branch: worktree.refName,
          worktreePath: worktree.path,
          existingWorktree: true,
          envMode: "worktree",
        });
        // The next thing is the message: whoever picked the folder types it.
        window.requestAnimationFrame(() => composerRef.current?.focusAtEnd());
      },
      onAddThreads: async (worktrees) => {
        try {
          const sendCtx = composerRef.current?.getSendContext();
          if (!sendCtx) {
            throw new Error("The message box isn't ready yet. Try again.");
          }
          await addWorktreeThreads({
            environmentId,
            projectId: draftProjectId,
            worktrees,
            modelSelection: createModelSelection(
              sendCtx.selectedModelSelection.instanceId,
              sendCtx.selectedModel || DEFAULT_MODEL,
              sendCtx.selectedModelSelection.options,
            ),
            runtimeMode,
            interactionMode,
          });
        } catch (error) {
          toastManager.add(failureNotice({ title: "Couldn't add the threads", error }));
          throw error;
        }
      },
    };
  }, [
    composerDraftTarget,
    composerRef,
    draftProjectId,
    draftWorktreePath,
    environmentId,
    interactionMode,
    isGeneralChatThread,
    isLocalDraftThread,
    pickupProjectCwd,
    runtimeMode,
    setDraftThreadContext,
  ]);

  const { sendStarter } = useStableHandlers({
    sendStarter: (prompt: string) => {
      const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (
        !isLocalDraftThread ||
        promptRef.current ||
        composerDraftHasUserContent(draft) ||
        hasPendingStashRestore(activeComposerDraftTargetKey)
      )
        return;
      promptRef.current = prompt;
      setComposerDraftPrompt(composerDraftTarget, prompt);
      void onSend();
    },
  });

  const draftTimelineEmptyState = useMemo(
    () =>
      isLocalDraftThread && draftThread ? (
        <NewThreadScreen
          currentProjectRef={scopeProjectRef(draftThread.environmentId, draftThread.projectId)}
          currentProjectName={activeProject?.name ?? null}
          isGeneralChat={isGeneralChatThread}
          composerTarget={composerDraftTarget}
          onStarter={sendStarter}
          worktreePickup={worktreePickup}
        />
      ) : undefined,
    [
      activeProject?.name,
      draftThread?.environmentId,
      draftThread?.projectId,
      isGeneralChatThread,
      isLocalDraftThread,
      composerDraftTarget,
      NewThreadScreen,
      sendStarter,
      worktreePickup,
    ],
  );

  // A thread added for a worktree made outside Threadlines has no draft
  // screen to open on: before its first message it says where it works.
  const pickedUpWorktreePath =
    isServerThread && activeThread?.worktreeOrigin?.kind === "existing"
      ? activeThread.worktreePath
      : null;
  const pickedUpBranch = activeThread?.branch ?? null;
  const existingWorktreeEmptyState = useMemo(
    () =>
      pickedUpWorktreePath !== null ? (
        <ExistingWorktreeThreadEmptyState
          branch={pickedUpBranch}
          projectCwd={pickupProjectCwd}
          worktreePath={pickedUpWorktreePath}
        />
      ) : undefined,
    [pickedUpBranch, pickedUpWorktreePath, pickupProjectCwd],
  );

  const shouldRetainThreadDetailSubscription = routeKind === "server" || serverThread !== undefined;
  useEffect(() => {
    if (!shouldRetainThreadDetailSubscription) {
      return;
    }
    return retainThreadDetailSubscription(environmentId, threadId);
  }, [environmentId, shouldRetainThreadDetailSubscription, threadId]);

  // Compute the list of environments this logical project spans, used to
  // drive the environment picker in BranchToolbar.
  const allProjects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const savedEnvironmentRegistry = useSavedEnvironmentRegistryStore((s) => s.byId);
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((s) => s.byId);
  const activeSavedEnvironmentRecord =
    activeThread && activeThread.environmentId !== primaryEnvironmentId
      ? (savedEnvironmentRegistry[activeThread.environmentId] ?? null)
      : null;
  const activeSavedEnvironmentRuntime = activeSavedEnvironmentRecord
    ? (savedEnvironmentRuntimeById[activeSavedEnvironmentRecord.environmentId] ?? null)
    : null;
  const activeSavedEnvironmentConnectionState = activeSavedEnvironmentRecord
    ? (activeSavedEnvironmentRuntime?.connectionState ?? "disconnected")
    : "connected";
  const activeEnvironmentUnavailable =
    activeSavedEnvironmentRecord !== null && activeSavedEnvironmentConnectionState !== "connected";
  const activeSavedEnvironmentId = activeSavedEnvironmentRecord?.environmentId ?? null;
  const activeEnvironmentUnavailableLabel = activeSavedEnvironmentRecord
    ? resolveEnvironmentOptionLabel({
        isPrimary: false,
        environmentId: activeSavedEnvironmentRecord.environmentId,
        runtimeLabel: activeSavedEnvironmentRuntime?.descriptor?.label ?? null,
        savedLabel: activeSavedEnvironmentRecord.label,
      })
    : null;
  const activeEnvironmentUnavailableState = useMemo<EnvironmentUnavailableState | null>(() => {
    if (
      !activeEnvironmentUnavailable ||
      !activeEnvironmentUnavailableLabel ||
      !activeSavedEnvironmentId
    ) {
      return null;
    }

    return {
      environmentId: activeSavedEnvironmentId,
      label: activeEnvironmentUnavailableLabel,
      connectionState:
        activeSavedEnvironmentConnectionState === "connecting" ||
        activeSavedEnvironmentConnectionState === "error"
          ? activeSavedEnvironmentConnectionState
          : "disconnected",
    };
  }, [
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    activeSavedEnvironmentConnectionState,
    activeSavedEnvironmentId,
  ]);
  const [reconnectingEnvironmentId, setReconnectingEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const handleReconnectActiveEnvironment = useCallback(
    async (environmentId: EnvironmentId, label: string) => {
      setReconnectingEnvironmentId(environmentId);
      try {
        await reconnectComputer(environmentId, label);
      } finally {
        setReconnectingEnvironmentId(null);
      }
    },
    [],
  );
  const projectGroupingSettings = useSettings(selectProjectGroupingSettings);
  const logicalProjectEnvironments = useMemo(() => {
    if (!activeProject) return [];
    // Each computer's General Chats is its own project; a general chat can
    // run on any of them.
    const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
    const memberProjects =
      activeProject.kind === "general-chat"
        ? allProjects.filter((p) => p.kind === "general-chat")
        : allProjects.filter(
            (p) => deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) === logicalKey,
          );
    const seen = new Set<string>();
    const envs: Array<{
      environmentId: EnvironmentId;
      projectId: ProjectId;
      label: string;
      isPrimary: boolean;
    }> = [];
    for (const p of memberProjects) {
      if (seen.has(p.environmentId)) continue;
      seen.add(p.environmentId);
      const isPrimary = p.environmentId === primaryEnvironmentId;
      const savedRecord = savedEnvironmentRegistry[p.environmentId];
      const runtimeState = savedEnvironmentRuntimeById[p.environmentId];
      const label = resolveEnvironmentOptionLabel({
        isPrimary,
        environmentId: p.environmentId,
        runtimeLabel: runtimeState?.descriptor?.label ?? null,
        savedLabel: savedRecord?.label ?? null,
      });
      envs.push({
        environmentId: p.environmentId,
        projectId: p.id,
        label,
        isPrimary,
      });
    }
    // Sort: primary first, then alphabetical
    envs.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return envs;
  }, [
    activeProject,
    allProjects,
    projectGroupingSettings,
    primaryEnvironmentId,
    savedEnvironmentRegistry,
    savedEnvironmentRuntimeById,
  ]);
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;
  // A general chat names its computer when there is a choice, or when it is
  // on a computer other than this one. With one computer there's nothing to say.
  const showGeneralChatRunsOn =
    hasMultipleEnvironments ||
    (primaryEnvironmentId !== null &&
      activeProject !== undefined &&
      activeProject.environmentId !== primaryEnvironmentId);

  const openPullRequestDialog = useCallback(
    (reference?: string) => {
      if (!canCheckoutPullRequestIntoThread) {
        return;
      }
      setPullRequestDialogState({
        initialReference: reference ?? null,
        key: Date.now(),
        threadId: newThreadId(),
      });
    },
    [canCheckoutPullRequestIntoThread],
  );

  const closePullRequestDialog = useCallback(() => {
    setPullRequestDialogState(null);
  }, []);

  const handlePreparedPullRequestThread = useCallback(
    async (input: { branch: string; worktreePath: string | null }) => {
      if (!activeProject || !pullRequestDialogState) {
        throw new Error("No active project is available for this pull request.");
      }
      await handleNewThread(scopeProjectRef(activeProject.environmentId, activeProject.id), {
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.worktreePath ? "worktree" : "local",
        threadId: pullRequestDialogState.threadId,
      });
    },
    [activeProject, handleNewThread, pullRequestDialogState],
  );

  // A scheduled check leaves the earlier reply available to read, even during capture.
  const completedAt =
    serverThread && (latestTurnSettled || serverThread.scheduledAttention)
      ? attentionCompletionAt(serverThread)
      : null;
  // A failed start can be newer than the last reply, or have no reply at all.
  const failedAt = serverThread ? attentionFailureAt(serverThread) : null;
  const resultAt =
    failedAt && (!completedAt || Date.parse(failedAt) > Date.parse(completedAt))
      ? failedAt
      : completedAt;
  useEffect(() => {
    if (!serverThread?.id || !resultAt) return;
    const turnCompletedAt = Date.parse(resultAt);
    if (Number.isNaN(turnCompletedAt)) return;
    const seenAt = activeThreadSeenAt ? Date.parse(activeThreadSeenAt) : NaN;
    if (!Number.isNaN(seenAt) && seenAt >= turnCompletedAt) return;

    // Open is not seen: a turn that finishes while the user is in another app,
    // or away from the computer, stays unread, so the Dock and taskbar count it
    // and their phone can say so, until they come back.
    const threadRef = scopeThreadRef(serverThread.environmentId, serverThread.id);
    const markSeenWhenInUse = () => {
      if (isPageInUse()) markThreadSeen(threadRef, resultAt);
    };
    markSeenWhenInUse();
    return onPageUseChange(markSeenWhenInUse);
  }, [activeThreadSeenAt, resultAt, serverThread?.environmentId, serverThread?.id]);

  const selectedProviderByThreadId = composerActiveProvider ?? null;
  const threadProvider = activeThread?.modelSelection.instanceId ?? null;
  const primaryServerConfig = useServerConfig();
  const activeEnvRuntimeState = useSavedEnvironmentRuntimeStore((s) =>
    activeThread?.environmentId ? s.byId[activeThread.environmentId] : null,
  );
  // Use the server config for the thread's environment.  For the primary
  // environment fall back to the global atom; for remote environments use
  // the runtime state stored by the environment manager.
  const serverConfig =
    primaryEnvironmentId && activeThread?.environmentId === primaryEnvironmentId
      ? primaryServerConfig
      : (activeEnvRuntimeState?.serverConfig ?? primaryServerConfig);
  // The computer the thread runs on, which a provider refresh asks, also
  // while its config hasn't arrived and the one above stands in; null is the
  // app's own backend.
  const threadComputerEnvironmentId =
    activeThread !== undefined && activeThread.environmentId !== primaryEnvironmentId
      ? activeThread.environmentId
      : null;
  // Rooms follows the computer the thread lives on.
  const roomsEnabled = roomsEnabledFor(serverConfig?.settings);
  // Agents added before the first message: the thread is created with them.
  const draftRoom = draftThread?.room;
  const computerProviders = serverConfig?.providers;
  const draftRoomCreateFields = useMemo(() => {
    if (!roomsEnabled || !draftRoom) return {};
    // An agent whose provider is gone or turned off would join for good and
    // never answer: it is left out.
    const agents = draftRoom.agents.filter((agent) =>
      canRunOnComputer(computerProviders ?? [], agent.modelSelection.instanceId),
    );
    return {
      ...(agents.length > 0 ? { participants: agents } : {}),
      ...(draftRoom.agentRole !== undefined ? { agentRole: draftRoom.agentRole } : {}),
    };
  }, [computerProviders, draftRoom, roomsEnabled]);
  const versionMismatch = useMemo(
    () => resolveServerConfigVersionMismatch(serverConfig),
    [serverConfig],
  );
  const versionMismatchDismissKey =
    versionMismatch && activeThread
      ? buildVersionMismatchDismissalKey(activeThread.environmentId, versionMismatch)
      : null;
  const [dismissedVersionMismatchKey, setDismissedVersionMismatchKey] = useState<string | null>(
    null,
  );
  const versionMismatchDismissed =
    versionMismatchDismissKey === dismissedVersionMismatchKey ||
    isVersionMismatchDismissed(versionMismatchDismissKey);
  const showVersionMismatchBanner =
    versionMismatch !== null && versionMismatchDismissKey !== null && !versionMismatchDismissed;
  const hasMultipleRegisteredEnvironments = Object.keys(savedEnvironmentRegistry).length > 0;
  const versionMismatchServerLabel = useMemo(() => {
    if (!hasMultipleRegisteredEnvironments || !activeThreadEnvironmentId) {
      return "server";
    }

    const isPrimary = activeThreadEnvironmentId === primaryEnvironmentId;
    const savedRecord = savedEnvironmentRegistry[activeThreadEnvironmentId];
    const runtimeState = savedEnvironmentRuntimeById[activeThreadEnvironmentId];
    return `${resolveEnvironmentOptionLabel({
      isPrimary,
      environmentId: activeThreadEnvironmentId,
      runtimeLabel: runtimeState?.descriptor?.label ?? serverConfig?.environment.label ?? null,
      savedLabel: savedRecord?.label ?? null,
    })} server`;
  }, [
    activeThreadEnvironmentId,
    hasMultipleRegisteredEnvironments,
    primaryEnvironmentId,
    savedEnvironmentRegistry,
    savedEnvironmentRuntimeById,
    serverConfig?.environment.label,
  ]);
  const infrastructureComposerNotices = useMemo<ReadonlyArray<ComposerNotice>>(() => {
    if (
      !activeEnvironmentUnavailableState &&
      !(showVersionMismatchBanner && versionMismatch && versionMismatchDismissKey)
    ) {
      return EMPTY_COMPOSER_NOTICES;
    }
    const items: ComposerNotice[] = [];
    if (activeEnvironmentUnavailableState) {
      const isConnecting = activeEnvironmentUnavailableState.connectionState === "connecting";
      const isReconnecting =
        isConnecting ||
        reconnectingEnvironmentId === activeEnvironmentUnavailableState.environmentId;
      items.push({
        id: `environment-unavailable:${activeEnvironmentUnavailableState.environmentId}`,
        severity:
          activeEnvironmentUnavailableState.connectionState === "error" ? "error" : "warning",
        lead: `${activeEnvironmentUnavailableState.label} is ${isConnecting ? "connecting" : "disconnected"}.`,
        detail: isReconnecting
          ? "Wait for the connection before sending messages or running actions."
          : "Reconnect before sending messages or running actions.",
        actions: (
          <Button
            size="xs"
            disabled={isReconnecting}
            onClick={() =>
              void handleReconnectActiveEnvironment(
                activeEnvironmentUnavailableState.environmentId,
                activeEnvironmentUnavailableState.label,
              )
            }
          >
            {isReconnecting ? "Reconnecting..." : "Reconnect"}
          </Button>
        ),
      });
    }
    if (showVersionMismatchBanner && versionMismatch && versionMismatchDismissKey) {
      items.push({
        id: `version-mismatch:${versionMismatchDismissKey}`,
        severity: "info",
        lead: "Client and server versions differ.",
        detail: (
          <>
            Client {versionMismatch.clientVersion} is connected to {versionMismatchServerLabel}{" "}
            {versionMismatch.serverVersion}. Sync them if RPC calls or reconnects fail.
          </>
        ),
        dismissLabel: "Dismiss version mismatch warning",
        onDismiss: () => {
          dismissVersionMismatch(versionMismatchDismissKey);
          setDismissedVersionMismatchKey(versionMismatchDismissKey);
        },
      });
    }
    return items;
  }, [
    activeEnvironmentUnavailableState,
    handleReconnectActiveEnvironment,
    reconnectingEnvironmentId,
    showVersionMismatchBanner,
    versionMismatch,
    versionMismatchDismissKey,
    versionMismatchServerLabel,
  ]);
  const providerStatuses = serverConfig?.providers ?? EMPTY_PROVIDERS;
  // A send preflight has to read the freshest snapshot we hold, including one
  // a recheck wrote moments ago inside the same event, before React has
  // re-rendered with it.
  const providerStatusesRef = useRef(providerStatuses);
  providerStatusesRef.current = providerStatuses;
  useFirstChatSteps({
    environmentId,
    isEmptyChat: activeThread?.messages.length === 0,
    isGeneralChat: isGeneralChatThread,
    composerTarget: composerDraftTarget,
    providers: providerStatuses,
  });
  const providerInstanceEntries = useMemo<ReadonlyArray<ProviderInstanceEntry>>(
    () => deriveDisplayProviderInstanceEntries(providerStatuses),
    [providerStatuses],
  );
  const activeThreadModelSelectionForLabels = activeThread?.modelSelection;
  const activeThreadParticipantsForLabels = activeThread?.participants;
  const activeThreadAgentRoleForLabels = activeThread?.agentRole;
  const roomAgentLabels = useMemo(
    () =>
      activeThreadModelSelectionForLabels
        ? buildRoomAgentLabels(
            {
              modelSelection: activeThreadModelSelectionForLabels,
              participants: activeThreadParticipantsForLabels,
              agentRole: activeThreadAgentRoleForLabels,
            },
            providerInstanceEntries,
            (model, entry) => getPickerModelName(model, entry.driverKind),
          )
        : null,
    [
      activeThreadAgentRoleForLabels,
      activeThreadModelSelectionForLabels,
      activeThreadParticipantsForLabels,
      providerInstanceEntries,
    ],
  );
  const roomAgentNames = useRoomAgentNames(roomAgentLabels);
  // Names each agent on a message the way the message recorded it. Kept across
  // streamed words: only the agents' names and the providers change it.
  const labelParticipants = activeThread?.participants;
  const labelAgentRole = activeThread?.agentRole;
  const agentModelLabeler = useMemo(
    () =>
      createAgentModelLabeler(
        { participants: labelParticipants, agentRole: labelAgentRole },
        providerInstanceEntries,
        (model, entry) => getPickerModelName(model, entry.driverKind),
      ),
    [labelAgentRole, labelParticipants, providerInstanceEntries],
  );
  const modelOptionsByInstance = useMemo(() => {
    const out = new Map<ProviderInstanceId, ReturnType<typeof getAppModelOptionsForInstance>>();
    for (const entry of providerInstanceEntries) {
      out.set(entry.instanceId, getAppModelOptionsForInstance(settings, entry));
    }
    return out;
  }, [providerInstanceEntries, settings]);
  const selectedProviderDriver =
    providerStatuses.find((status) => status.instanceId === selectedProviderByThreadId)?.driver ??
    null;
  const threadProviderDriver =
    providerStatuses.find((status) => status.instanceId === threadProvider)?.driver ?? null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderDriver,
    threadProvider: threadProviderDriver,
  });
  // The agent the next message goes to, by the composer's own rule and
  // inputs, so the goal command and the composer agree. Like the composer it
  // takes no lock: the lock above only decides when switching agents needs
  // the handoff confirmation (classifyModelSwitch).
  const ownSession = settledSession(activeThread);
  const ownSessionInstanceId = ownSession?.providerInstanceId;
  const ownSessionProvider = ownSession?.provider;
  const selectedProviderSelection = useMemo(
    () =>
      resolveComposerProviderSelection({
        entries: providerInstanceEntries,
        candidates: [selectedProviderByThreadId, ownSessionInstanceId, threadProvider],
        lockedProvider: null,
        fallbackDriverKind: ownSessionProvider ?? ProviderDriverKind.make("codex"),
      }),
    [
      ownSessionInstanceId,
      ownSessionProvider,
      providerInstanceEntries,
      selectedProviderByThreadId,
      threadProvider,
    ],
  );
  const selectedProvider: ProviderDriverKind = selectedProviderSelection.driverKind;
  const selectedProviderEntry = useMemo(
    () =>
      providerInstanceEntries.find(
        (entry) => entry.instanceId === selectedProviderSelection.instanceId,
      ),
    [providerInstanceEntries, selectedProviderSelection.instanceId],
  );
  const activeThreadRefKey = activeThread
    ? scopedThreadKey(scopeThreadRef(environmentId, activeThread.id))
    : null;
  const chosenRoomRecipientId = useRoomRecipientStore((state) =>
    activeThreadRefKey !== null ? state.chosen[activeThreadRefKey] : undefined,
  );
  const isUnavailableRoomInstanceId = useCallback(
    (instanceId: ProviderInstanceId) =>
      isUnavailableOrRetiredInstanceId(instanceId, providerInstanceEntries),
    [providerInstanceEntries],
  );
  // In a room, a new `/goal` targets the agent the user is addressing; an
  // existing goal's bar and actions always follow the agent that owns that goal
  // (so switching the model picker or addressing another room agent never hides
  // or misroutes an active goal).
  const addressedGoalParticipantId =
    roomsEnabled && activeThread !== undefined && isRoom(activeThread)
      ? resolveRoomRecipient(activeThread, chosenRoomRecipientId, {
          isUnavailableInstanceId: isUnavailableRoomInstanceId,
          ownModelSelection: selectedProviderSelection,
        })
      : null;
  const addressedGoalEntry =
    addressedGoalParticipantId === null
      ? selectedProviderEntry
      : providerInstanceEntries.find(
          (entry) =>
            entry.instanceId ===
            activeThread?.participants?.find((p) => p.id === addressedGoalParticipantId)
              ?.modelSelection.instanceId,
        );
  const addressedGoalDriver =
    addressedGoalParticipantId === null ? selectedProvider : addressedGoalEntry?.driverKind;
  const createGoalControls = threadGoalControls(addressedGoalDriver, addressedGoalEntry?.snapshot);
  const canCreateGoal = createGoalControls !== null;

  const existingGoal = activeThread?.goal ?? null;
  const existingGoalOwnerId =
    existingGoal?.participantId !== undefined
      ? existingGoal.participantId
      : (activeThread?.session?.participantId ?? null);
  const existingGoalOwnerInstanceId =
    existingGoal?.providerInstanceId ??
    (existingGoalOwnerId === null
      ? (ownSessionInstanceId ?? activeThread?.modelSelection.instanceId)
      : activeThread?.participants?.find((entry) => entry.id === existingGoalOwnerId)
          ?.modelSelection.instanceId);
  const existingGoalEntry =
    existingGoalOwnerInstanceId !== undefined
      ? providerInstanceEntries.find((entry) => entry.instanceId === existingGoalOwnerInstanceId)
      : undefined;
  const existingGoalDriver =
    existingGoal?.provider ??
    existingGoalEntry?.driverKind ??
    (existingGoalOwnerId === null ? (ownSessionProvider ?? selectedProvider) : undefined);
  const existingGoalControls =
    existingGoal !== null
      ? threadGoalControls(existingGoalDriver, existingGoalEntry?.snapshot)
      : null;
  const goalControls =
    existingGoal !== null ? (existingGoalControls ?? createGoalControls) : createGoalControls;
  const phase = derivePhase(activeThread?.session ?? null);
  useEffect(() => {
    if (!shouldRetainThreadDetailSubscription || phase !== "running") {
      return;
    }

    let expectedProbeAt = performance.now() + THREAD_DETAIL_STALL_PROBE_INTERVAL_MS;
    let lastRefreshAt = Number.NEGATIVE_INFINITY;
    const intervalId = globalThis.setInterval(() => {
      const observedAt = performance.now();
      const eventLoopDelayMs = Math.max(0, observedAt - expectedProbeAt);
      expectedProbeAt = observedAt + THREAD_DETAIL_STALL_PROBE_INTERVAL_MS;
      if (
        !shouldRefreshThreadDetailAfterEventLoopStall({
          eventLoopDelayMs,
          elapsedSinceRefreshMs: observedAt - lastRefreshAt,
          isDocumentVisible: document.visibilityState === "visible",
        })
      ) {
        return;
      }

      lastRefreshAt = observedAt;
      refreshThreadDetailSubscription(environmentId, threadId);
    }, THREAD_DETAIL_STALL_PROBE_INTERVAL_MS);

    return () => {
      globalThis.clearInterval(intervalId);
    };
  }, [environmentId, phase, shouldRetainThreadDetailSubscription, threadId]);
  const isSessionStarting = activeThread?.session?.orchestrationStatus === "starting";
  // Which thread's remembered derivations (ChatView.logic, threadMemo) to use.
  const derivationThreadKey = activeThreadKey ?? NO_THREAD_DERIVATION_KEY;
  const allThreadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  // A side answer's steps are its own: only its block reads them. Everything
  // else here (the working turn's steps, prompts, plans, the context meter)
  // describes the agent at work.
  const threadActivities = useMemo(
    () => deriveOwnThreadActivities(derivationThreadKey, allThreadActivities),
    [allThreadActivities, derivationThreadKey],
  );
  // What the chat calls the thread's own agent, turn by turn: the model each
  // turn was sent with.
  const activeModelSelection = activeThread?.modelSelection;
  const activeAgentRole = activeThread?.agentRole;
  const activeMovedHere = activeThread?.movedFrom != null;
  const ownAgentLabels = useMemo(
    () =>
      activeModelSelection
        ? buildOwnAgentLabels(
            {
              modelSelection: activeModelSelection,
              agentRole: activeAgentRole,
              movedHere: activeMovedHere,
            },
            deriveTurnDispatchedModelSelections(threadActivities),
            providerInstanceEntries,
            (model, entry) => getPickerModelName(model, entry.driverKind),
          )
        : null,
    [
      activeAgentRole,
      activeModelSelection,
      activeMovedHere,
      providerInstanceEntries,
      threadActivities,
    ],
  );
  const activeTurnId = activeThread?.session?.activeTurnId ?? null;
  const workLogEntries = useMemo(
    () => deriveThreadWorkLogEntries(derivationThreadKey, threadActivities, activeTurnId),
    [activeTurnId, derivationThreadKey, threadActivities],
  );
  const forkContextEntries = useMemo(
    () => deriveThreadForkContextEntries(derivationThreadKey, threadActivities),
    [derivationThreadKey, threadActivities],
  );
  const movedInEntries = useMemo(
    () => deriveThreadMovedInEntries(derivationThreadKey, threadActivities),
    [derivationThreadKey, threadActivities],
  );
  const forkHeaderContext = useMemo<ForkHeaderContext | null>(() => {
    const payload = forkContextEntries[0]?.payload;
    if (!payload) {
      return null;
    }
    return {
      sourceThreadId: payload.sourceThreadId,
      sourceThreadTitle: payload.sourceThreadTitle,
    };
  }, [forkContextEntries]);
  // Child threads: the thread whose agent started this one, while this
  // device knows it. "Started by" stays true after the thread is separated.
  // One an agent on another computer started names that computer, from what
  // the thread was told when it started, and opens its parent only while the
  // app has that computer's threads.
  const remoteOrigin = activeThread?.remoteOrigin ?? null;
  const parentEnvironmentId = remoteOrigin?.environmentId ?? environmentId;
  const parentThreadId = remoteOrigin?.threadId ?? activeThread?.parentThreadId ?? null;
  const knownParentTitle = useThreadTitle(parentEnvironmentId, parentThreadId);
  const familyTabsShown = useFamilyTabsShown(activeThreadKey);
  const isLeadChat = useStore(
    (state) => activeThreadRef !== null && readLeadProjectName(state, activeThreadRef) !== null,
  );
  const parentHeaderContext = useMemo<ParentThreadHeaderContext | null>(() => {
    if (parentThreadId === null) return null;
    const parentThreadRef = scopeThreadRef(parentEnvironmentId, parentThreadId);
    if (remoteOrigin === null) {
      return knownParentTitle === null
        ? null
        : {
            parentThreadRef,
            parentThreadTitle: knownParentTitle,
            parentComputer: null,
            canOpen: true,
          };
    }
    return {
      parentThreadRef,
      parentThreadTitle: knownParentTitle ?? remoteOrigin.threadTitle,
      parentComputer: {
        environmentId: remoteOrigin.environmentId,
        lastKnownLabel: remoteOrigin.environmentLabel,
      },
      canOpen: knownParentTitle !== null,
    };
  }, [knownParentTitle, parentEnvironmentId, parentThreadId, remoteOrigin]);
  const onOpenParentThread = useCallback(
    (parentThreadRef: ScopedThreadRef) => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: parentThreadRef.environmentId,
          threadId: parentThreadRef.threadId,
        },
      });
    },
    [navigate],
  );
  const pendingApprovals = useMemo(
    () => derivePendingApprovals(threadActivities),
    [threadActivities],
  );
  const pendingUserInputs = useMemo(
    () => derivePendingUserInputs(threadActivities),
    [threadActivities],
  );
  // Reply in chat: the card steps aside and the message box answers the
  // questions. Tied to this thread and request: when the question closes some
  // other way meanwhile, the draft stays and the next Send only says so.
  const [replyInChat, setReplyInChat] = useState<{
    readonly threadKey: string;
    readonly requestId: ApprovalRequestId;
  } | null>(null);
  const replyingInChatTo = useMemo(
    () =>
      replyInChat !== null && replyInChat.threadKey === activeThreadKey
        ? (pendingUserInputs.find((input) => input.requestId === replyInChat.requestId) ?? null)
        : null,
    [activeThreadKey, pendingUserInputs, replyInChat],
  );
  const replyInChatClosedMeanwhile =
    replyInChat !== null && replyInChat.threadKey === activeThreadKey && replyingInChatTo === null;
  // While replying, every card steps aside: the box is for the reply, and
  // the other questions come back once it has gone.
  const composerPendingUserInputs = useMemo(
    () => (replyingInChatTo === null ? pendingUserInputs : EMPTY_PENDING_USER_INPUTS),
    [pendingUserInputs, replyingInChatTo],
  );
  const activePendingUserInput = composerPendingUserInputs[0] ?? null;
  const {
    answers: activePendingDraftAnswers,
    questionIndex: activePendingQuestionIndex,
    setQuestionIndex: setActivePendingUserInputQuestionIndex,
    editAnswer: editPendingAnswer,
  } = usePendingUserInputDraft(
    activeThreadRef,
    replyingInChatTo ?? activePendingUserInput,
    pendingUserInputs,
  );
  const activePendingProgress = useMemo(
    () =>
      activePendingUserInput
        ? derivePendingUserInputProgress(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
            activePendingQuestionIndex,
          )
        : null,
    [activePendingDraftAnswers, activePendingQuestionIndex, activePendingUserInput],
  );
  const activePendingResponse = useMemo(
    () =>
      activePendingUserInput
        ? buildPendingUserInputResponse(activePendingUserInput.questions, activePendingDraftAnswers)
        : null,
    [activePendingDraftAnswers, activePendingUserInput],
  );

  const activeProposedPlan = useMemo(() => {
    if (!latestTurnSettled) {
      return null;
    }
    return findLatestProposedPlan(
      activeThread?.proposedPlans ?? [],
      activeLatestTurn?.turnId ?? null,
    );
  }, [activeLatestTurn?.turnId, activeThread?.proposedPlans, latestTurnSettled]);
  const activePlan = useMemo(
    () => deriveActivePlanState(threadActivities, activeLatestTurn?.turnId ?? undefined),
    [activeLatestTurn?.turnId, threadActivities],
  );
  // Keep the activity popover anchored to this thread's settled, actionable
  // plan so View, Implement, and Dismiss always target the same plan.
  const taskProgressProposedPlan = hasActionableProposedPlan(activeProposedPlan)
    ? activeProposedPlan
    : null;
  // A task list is live while the turn that wrote it is still running: only
  // then do its clocks tick and its current step say what the agent is on.
  const taskPlanLive =
    phase === "running" &&
    activePlan !== null &&
    activeTurnId !== null &&
    activePlan.turnId === activeTurnId;
  // A settled actionable plan takes priority over carried-over task progress
  // so an older task list cannot hide the Plan badge or its Dismiss/Implement
  // actions. While a turn is running, live tasks win (`activeProposedPlan` is
  // null until the turn settles).
  const displayedTaskPlan = taskProgressProposedPlan !== null && !taskPlanLive ? null : activePlan;
  const taskProgressBadge = useMemo(
    () =>
      derivePlanTaskBadge({
        activePlan: displayedTaskPlan,
        activeProposedPlan: taskProgressProposedPlan,
        live: taskPlanLive,
      }),
    [displayedTaskPlan, taskPlanLive, taskProgressProposedPlan],
  );
  const sessionStopped = activeThread?.session?.orchestrationStatus === "stopped";
  const subagentActivityState = useMemo(
    () =>
      deriveThreadSubagentActivityState(
        derivationThreadKey,
        threadActivities,
        activeThread?.subagents,
        activeLatestTurn?.turnId ?? null,
        latestTurnSettled,
        sessionStopped,
      ),
    [
      activeLatestTurn?.turnId,
      activeThread?.subagents,
      derivationThreadKey,
      latestTurnSettled,
      sessionStopped,
      threadActivities,
    ],
  );
  const subagentProgress = subagentActivityState.progress;
  // The turn-scoped progress above empties when the turn settles. The panel's
  // history section and the conversation's receipts both need the thread's whole
  // roster, which the same activities answer without the turn filter.
  const subagentHistory = subagentActivityState.history;
  const showPlanFollowUpPrompt =
    pendingUserInputs.length === 0 &&
    interactionMode === "plan" &&
    latestTurnSettled &&
    hasActionableProposedPlan(activeProposedPlan);
  const activePendingApproval = pendingApprovals[0] ?? null;
  // What a send that awaited a decline reads afterwards: the requests now.
  const pendingApprovalsRef = useRef(pendingApprovals);
  pendingApprovalsRef.current = pendingApprovals;
  const pendingUserInputsRef = useRef(pendingUserInputs);
  pendingUserInputsRef.current = pendingUserInputs;
  const {
    beginLocalDispatch,
    markLocalDispatchAccepted,
    resetLocalDispatch,
    localDispatchStartedAt,
    preparingWorktreeFrom: preparingWorktreeFromDispatch,
    isSendBusy,
  } = useLocalDispatchState({
    environmentId: activeThread?.environmentId,
    threadId: activeThread?.id,
    activeThread,
    activeLatestTurn,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: pendingUserInputs.find(isBlockingUserInput)?.requestId ?? null,
    threadError: activeThread?.error,
  });
  // Raised for the whole bootstrap request; dropped as soon as the thread
  // reports its worktree so the label never outlives the work it describes.
  const isPreparingWorktree = preparingWorktreeFromDispatch !== null && !activeThread?.worktreePath;
  const isWorking =
    phase === "running" ||
    phase === "connecting" ||
    isSessionStarting ||
    isSendBusy ||
    isConnecting ||
    isRevertingCheckpoint;
  const activeTurnInProgress = isWorking || (activeLatestTurn !== null && !latestTurnSettled);
  const continueInProjectDisabledReason = useMemo(() => {
    if (activeEnvironmentUnavailable) {
      return "Reconnect this environment before continuing into a project.";
    }
    if (phase === "connecting" || isSessionStarting || isConnecting) {
      return "Wait for this thread to reconnect before continuing into a project.";
    }
    if (isRevertingCheckpoint) {
      return "Wait for the checkpoint revert to finish before continuing into a project.";
    }
    if (phase === "running" || isSendBusy || (activeLatestTurn !== null && !latestTurnSettled)) {
      return "Wait for the current response to finish before continuing into a project.";
    }
    return null;
  }, [
    activeEnvironmentUnavailable,
    activeLatestTurn,
    isConnecting,
    isRevertingCheckpoint,
    isSendBusy,
    isSessionStarting,
    latestTurnSettled,
    phase,
  ]);
  // While the agent's own program starts, the working row and the slow-start
  // notice name it, and its computer when the app is connected to more than
  // one. During a hand-over the instance starting is not yet the session's.
  const launchingInstanceId = isSessionStarting
    ? (activeThread?.session?.launchingInstanceId ?? null)
    : null;
  const launchingAgentName = useMemo(
    () =>
      launchingInstanceId === null
        ? null
        : (getProviderInstanceEntry(providerStatuses, launchingInstanceId)?.displayName ?? null),
    [launchingInstanceId, providerStatuses],
  );
  const launchingComputerName = useMemo(() => {
    if (launchingInstanceId === null || !activeThread) return null;
    const environmentId = activeThread.environmentId;
    return deriveThreadComputerName({
      threadEnvironmentId: environmentId,
      primaryEnvironmentId,
      connectedEnvironmentIds: Object.entries(savedEnvironmentRuntimeById).flatMap(
        ([savedEnvironmentId, runtime]) =>
          runtime?.connectionState === "connected" ? [savedEnvironmentId] : [],
      ),
      computerLabel:
        savedEnvironmentRuntimeById[environmentId]?.descriptor?.label ??
        savedEnvironmentRegistry[environmentId]?.label ??
        serverConfig?.environment.label,
    });
  }, [
    activeThread,
    launchingInstanceId,
    primaryEnvironmentId,
    savedEnvironmentRegistry,
    savedEnvironmentRuntimeById,
    serverConfig?.environment.label,
  ]);
  // A new object only when the name changes, so the notice keeps its memo.
  const launchingStartupNotice = useMemo(
    () => (launchingInstanceId === null ? null : { agentName: launchingAgentName }),
    [launchingAgentName, launchingInstanceId],
  );
  const activeStatusLabel = deriveActiveStatusLabel({
    phase,
    workLogEntries,
    latestTurnId: activeLatestTurn?.turnId ?? null,
    isConnecting,
    isSendBusy,
    isPreparingWorktree,
    isSessionStarting,
    launchingAgent:
      launchingInstanceId === null
        ? null
        : describeLaunchingAgent({
            agentName: launchingAgentName,
            computerName: launchingComputerName,
          }),
    isRevertingCheckpoint,
    pendingApprovalCount: pendingApprovals.length,
    // A non-blocking question does not hold the turn, so it must not read as
    // "Waiting for input" while the agent is still working.
    pendingUserInputCount: pendingUserInputs.filter(isBlockingUserInput).length,
  });
  const activeWorkStartedAt = deriveActiveWorkStartedAt(
    activeLatestTurn,
    activeThread?.session ?? null,
    localDispatchStartedAt,
  );
  useEffect(() => retainAttachmentPreviewHandoffs(routeThreadRef), [routeThreadRef]);
  const serverMessages = activeThread?.messages;
  const activeThreadSteeringMessages = useMemo(
    () =>
      Object.values(steeringMessagesById).filter(
        (message) => message.threadKey === activeThreadKey,
      ),
    [activeThreadKey, steeringMessagesById],
  );
  const queuedSteeringMessages = useMemo(
    () => activeThreadSteeringMessages.filter((message) => message.status === "queued"),
    [activeThreadSteeringMessages],
  );
  const queuedSteeringMessageIds = useMemo(
    () => new Set(queuedSteeringMessages.map((message) => message.id)),
    [queuedSteeringMessages],
  );
  const failedSteeringMessageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const activity of threadActivities) {
      if (activity.kind !== "provider.follow-up.failed") {
        continue;
      }
      const payload = activity.payload;
      if (
        typeof payload === "object" &&
        payload !== null &&
        "requestId" in payload &&
        typeof payload.requestId === "string"
      ) {
        ids.add(payload.requestId);
      }
    }
    return ids;
  }, [threadActivities]);

  const queuedFollowUps = activeThread?.queuedFollowUps ?? EMPTY_QUEUED_FOLLOW_UPS;
  const queuedFollowUpIds = useMemo(
    () => new Set<string>(queuedFollowUps.map((followUp) => followUp.messageId)),
    [queuedFollowUps],
  );
  const queuedFollowUpsById = useMemo(
    () =>
      new Map<string, OrchestrationQueuedFollowUp>(
        queuedFollowUps.map((followUp) => [followUp.messageId, followUp]),
      ),
    [queuedFollowUps],
  );
  const visibleQueuedFollowUps = useMemo(
    () =>
      queuedFollowUps.filter((followUp) => {
        const handoff = steeringMessagesById[followUp.messageId];
        return !(
          handoff &&
          handoff.threadKey === activeThreadKey &&
          handoff.status === "queued" &&
          handoff.queuedEntryBeforeSend === followUp
        );
      }),
    [activeThreadKey, queuedFollowUps, steeringMessagesById],
  );
  // Runs as each steer is queued too: one the server already has (a Retry of
  // a steer that did arrive) is read at once, with no later change to wait for.
  useEffect(() => {
    if (!activeThreadKey || queuedSteeringMessageIds.size === 0) {
      return;
    }

    const serverMessageIds = new Set((serverMessages ?? []).map((message) => message.id));
    setSteeringMessagesById((existing) => {
      return reconcileSteeringHandoffStatuses({
        messagesById: existing,
        activeThreadKey,
        latestTurn: activeThread?.latestTurn,
        serverMessageIds,
        failedMessageIds: failedSteeringMessageIds,
        queuedMessageIds: queuedFollowUpIds,
        queuedEntriesById: queuedFollowUpsById,
      });
    });
  }, [
    activeThread?.latestTurn,
    activeThreadKey,
    failedSteeringMessageIds,
    queuedFollowUpIds,
    queuedFollowUpsById,
    queuedSteeringMessageIds,
    serverMessages,
  ]);
  // A steer the provider refused outright (one that merely missed its turn is
  // queued by the server instead) must not take the typed text with it.
  const restoredFailedSteerIdsRef = useRef(new Set<string>());
  useEffect(() => {
    for (const message of activeThreadSteeringMessages) {
      if (
        message.status !== "queued" ||
        message.fromQueue === true ||
        !failedSteeringMessageIds.has(message.id) ||
        restoredFailedSteerIdsRef.current.has(message.id)
      ) {
        continue;
      }
      restoredFailedSteerIdsRef.current.add(message.id);
      const nextPrompt = appendRestoredFollowUpText(promptRef.current, [message.text]);
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(
        composerDraftTarget,
        nextPrompt,
        pastedTextsIn(message.text, message.pastedRanges),
      );
      composerRef.current?.resetCursorState({
        cursor: collapseExpandedComposerCursor(nextPrompt, nextPrompt.length),
        prompt: nextPrompt,
      });
    }
  }, [
    activeThreadSteeringMessages,
    composerDraftTarget,
    composerRef,
    failedSteeringMessageIds,
    setComposerDraftPrompt,
  ]);
  const requiresRpcAssetTransport = environmentRequiresRpcAssetTransport(environmentId);
  const expandedImageUsesBlobUrl = useExpandedImageUsesBlobUrl();
  const attachmentPreviewPromotionPlanJson = useMemo(() => {
    const handoffEntries = Object.entries(attachmentPreviewHandoffByMessageId);
    if (!serverMessages || serverMessages.length === 0 || handoffEntries.length === 0) {
      return "";
    }
    const targets: Array<{
      readonly messageId: MessageId;
      readonly attachments: ReadonlyArray<{
        readonly id: string;
        readonly previewUrl: string | undefined;
      }>;
    }> = [];
    for (const [messageId, handoffPreviewSlots] of handoffEntries) {
      const serverMessage = serverMessages.find(
        (message) => message.id === messageId && message.role === "user",
      );
      if (!serverMessage) {
        continue;
      }
      const serverImages = (serverMessage.attachments ?? []).filter(
        (attachment) => attachment.type === "image",
      );
      const attachments: Array<{
        readonly id: string;
        readonly previewUrl: string | undefined;
      }> = [];
      for (
        let index = 0;
        index < serverImages.length && index < handoffPreviewSlots.length;
        index += 1
      ) {
        if (handoffPreviewSlots[index] === undefined) {
          continue;
        }
        const attachment = serverImages[index]!;
        attachments.push({
          id: attachment.id,
          previewUrl: attachment.previewUrl,
        });
      }
      targets.push({
        messageId: messageId as MessageId,
        attachments,
      });
    }
    return targets.length === 0 ? "" : JSON.stringify(targets);
  }, [attachmentPreviewHandoffByMessageId, serverMessages]);
  useEffect(() => {
    if (attachmentPreviewPromotionPlanJson.length === 0) {
      return;
    }

    const targets = JSON.parse(attachmentPreviewPromotionPlanJson) as ReadonlyArray<{
      readonly messageId: MessageId;
      readonly attachments: ReadonlyArray<{
        readonly id: string;
        readonly previewUrl: string | undefined;
      }>;
    }>;
    const cleanups: Array<() => void> = [];

    for (const target of targets) {
      if (target.attachments.length === 0) {
        if (!expandedImageUsesBlobUrl) {
          clearAttachmentPreviewHandoff(routeThreadRef, target.messageId);
        }
        continue;
      }

      if (requiresRpcAssetTransport) {
        if (activeSavedEnvironmentConnectionState !== "connected") {
          continue;
        }
        let cancelled = false;
        // Saved environments cannot load `/attachments` over `<img>`, so warm
        // the React Query RPC cache before dropping the local blob preview.
        void Promise.all(
          target.attachments.map((attachment) =>
            queryClient.ensureQueryData(
              chatAttachmentPreviewQueryOptions({
                environmentId,
                attachmentId: attachment.id,
              }),
            ),
          ),
        )
          .then(() => {
            if (cancelled || expandedImageUsesBlobUrl) {
              return;
            }
            clearAttachmentPreviewHandoff(routeThreadRef, target.messageId);
          })
          .catch(() => {
            // Keep the live blob preview in place if the RPC read failed;
            // reconnecting re-runs this effect to retry promotion.
          });
        cleanups.push(() => {
          cancelled = true;
        });
        continue;
      }

      if (typeof Image === "undefined") {
        continue;
      }
      const serverPreviewUrls = target.attachments.flatMap((attachment) =>
        attachment.previewUrl && !attachment.previewUrl.startsWith("blob:")
          ? [attachment.previewUrl]
          : [],
      );
      if (serverPreviewUrls.length !== target.attachments.length) {
        continue;
      }

      let cancelled = false;
      const imageInstances: HTMLImageElement[] = [];

      const preloadServerPreviews = Promise.all(
        serverPreviewUrls.map(
          (previewUrl) =>
            new Promise<void>((resolve, reject) => {
              const image = new Image();
              imageInstances.push(image);
              const handleLoad = () => resolve();
              const handleError = () =>
                reject(new Error(`Failed to load server preview for ${target.messageId}.`));
              image.addEventListener("load", handleLoad, { once: true });
              image.addEventListener("error", handleError, { once: true });
              image.src = previewUrl;
            }),
        ),
      );

      void preloadServerPreviews
        .then(() => {
          if (cancelled || expandedImageUsesBlobUrl) {
            return;
          }
          clearAttachmentPreviewHandoff(routeThreadRef, target.messageId);
        })
        .catch(() => {
          // Keep the live blob preview in place if preloading failed.
        });

      cleanups.push(() => {
        cancelled = true;
        for (const image of imageInstances) {
          image.src = "";
        }
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [
    activeSavedEnvironmentConnectionState,
    attachmentPreviewPromotionPlanJson,
    clearAttachmentPreviewHandoff,
    environmentId,
    expandedImageUsesBlobUrl,
    queryClient,
    requiresRpcAssetTransport,
    routeThreadRef,
  ]);
  const timelineMessages = useMemo(() => {
    const messages =
      queuedSteeringMessageIds.size === 0
        ? (serverMessages ?? [])
        : (serverMessages ?? []).filter((message) => !queuedSteeringMessageIds.has(message.id));
    const optimisticBlobPreviewSlotsByMessageId =
      optimisticUserMessages.length === 0
        ? null
        : new Map(
            optimisticUserMessages.flatMap((message) => {
              const slots = collectUserMessageBlobPreviewSlots(message);
              return slots.length > 0 ? [[message.id, slots] as const] : [];
            }),
          );
    const hasPreviewHandoffs =
      Object.keys(attachmentPreviewHandoffByMessageId).length > 0 ||
      (optimisticBlobPreviewSlotsByMessageId?.size ?? 0) > 0;
    const serverMessagesWithPreviewHandoff = !hasPreviewHandoffs
      ? messages
      : // Spread only fires for the few messages that actually changed;
        // unchanged ones early-return their original reference.
        // In-place mutation would break React's immutable state contract.
        messages.map((message) => {
          if (message.role !== "user" || !message.attachments || message.attachments.length === 0) {
            return message;
          }
          const handoffPreviewSlots =
            attachmentPreviewHandoffByMessageId[message.id] ??
            optimisticBlobPreviewSlotsByMessageId?.get(message.id);
          // The previews go by place, and a picture taken out moves the rest up.
          if (!handoffPreviewSlots?.length || message.removedPictures) {
            return message;
          }

          let changed = false;
          let imageIndex = 0;
          const attachments = message.attachments.map((attachment) => {
            if (attachment.type !== "image") {
              return attachment;
            }
            const handoffPreviewUrl = handoffPreviewSlots[imageIndex];
            imageIndex += 1;
            if (!handoffPreviewUrl || attachment.previewUrl === handoffPreviewUrl) {
              return attachment;
            }
            changed = true;
            return {
              ...attachment,
              previewUrl: handoffPreviewUrl,
            };
          });

          return changed ? { ...message, attachments } : message;
        });

    if (optimisticUserMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    const serverIds = new Set(serverMessagesWithPreviewHandoff.map((message) => message.id));
    const pendingMessages = optimisticUserMessages.filter((message) => !serverIds.has(message.id));
    if (pendingMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    // Pending rows have no server event yet. Keep their submission order at
    // the end until the server replaces them with acknowledged messages.
    return [
      ...serverMessagesWithPreviewHandoff,
      ...pendingMessages.map((message, index) => ({
        ...message,
        eventSequence: Number.MAX_SAFE_INTEGER - pendingMessages.length + index,
      })),
    ];
  }, [
    serverMessages,
    queuedSteeringMessageIds,
    attachmentPreviewHandoffByMessageId,
    optimisticUserMessages,
  ]);
  const sideAnswers = useMemo(
    () =>
      deriveThreadSideAnswers(
        derivationThreadKey,
        timelineMessages,
        allThreadActivities,
        activeThread?.sideTurns,
      ),
    [activeThread?.sideTurns, allThreadActivities, derivationThreadKey, timelineMessages],
  );
  // Every turn that has come near the screen in this thread. Those whose steps
  // the live feed cut are fetched, and stay fetched while the thread is open.
  const [seenTurns, setSeenTurns] = useState<{
    readonly threadId: ThreadId | null;
    readonly turnIds: ReadonlyArray<TurnId>;
  }>(NO_SEEN_TURNS);
  const handleVisibleTurnIdsChange = useCallback(
    (turnIds: ReadonlyArray<TurnId>) => {
      setSeenTurns((current) => {
        const seen = current.threadId === activeThreadId ? current.turnIds : EMPTY_TURN_IDS;
        const added = turnIds.filter((turnId) => !seen.includes(turnId));
        if (added.length === 0 && current.threadId === activeThreadId) {
          return current;
        }
        return { threadId: activeThreadId, turnIds: [...seen, ...added] };
      });
    },
    [activeThreadId],
  );
  const cutTurnIds = useMemo(
    () => turnsWithCutSteps({ activities: allThreadActivities, messages: timelineMessages }),
    [allThreadActivities, timelineMessages],
  );
  const seenRows = useMemo(
    () =>
      keepThreadTurnRows(derivationThreadKey, {
        activities: allThreadActivities,
        ownActivities: threadActivities,
        activeTurnId,
        cutTurnIds,
      }),
    [activeTurnId, allThreadActivities, cutTurnIds, derivationThreadKey, threadActivities],
  );
  const turnsAskedFor = useMemo(
    () =>
      turnsToFetch({
        turnIds: seenTurns.threadId === activeThreadId ? seenTurns.turnIds : EMPTY_TURN_IDS,
        cutTurnIds,
        seen: seenRows,
      }),
    [activeThreadId, cutTurnIds, seenRows, seenTurns],
  );
  const fetchedTurns = useFetchedTurns({
    environmentId,
    threadId: activeThreadId,
    turns: turnsAskedFor,
  });
  const { history: turnStepHistory, incompleteTurnIds } = useMemo(
    () =>
      readCutTurns({
        cutTurnIds,
        seen: seenRows,
        fetched: fetchedTurns,
        live: workLogEntries,
        activeTurnId,
      }),
    [activeTurnId, cutTurnIds, fetchedTurns, seenRows, workLogEntries],
  );
  const timelineWorkEntries = useMemo(
    () => mergeTurnStepHistory(workLogEntries, turnStepHistory),
    [turnStepHistory, workLogEntries],
  );
  const shownWorkflowRuns = useMemo(
    () => workflowRunsAsShown(activeThread?.workflowRuns ?? EMPTY_WORKFLOW_RUNS),
    [activeThread?.workflowRuns],
  );
  const timelineEntries = useMemo(
    () =>
      deriveThreadTimelineEntries(
        derivationThreadKey,
        timelineMessages,
        activeThread?.proposedPlans ?? EMPTY_PROPOSED_PLANS,
        timelineWorkEntries,
        subagentActivityState.resultEntries,
        forkContextEntries,
        subagentActivityState.liveEntries,
        activeThread?.pages ?? EMPTY_AGENT_PAGES,
        activeThread?.commandRequests ?? EMPTY_COMMAND_REQUESTS,
        shownWorkflowRuns,
        movedInEntries,
      ),
    [
      activeThread?.commandRequests,
      activeThread?.pages,
      shownWorkflowRuns,
      activeThread?.proposedPlans,
      forkContextEntries,
      movedInEntries,
      subagentActivityState.liveEntries,
      subagentActivityState.resultEntries,
      timelineMessages,
      timelineWorkEntries,
      derivationThreadKey,
    ],
  );
  const queuedReplies = useKept(
    useMemo(
      () => queuedQuestionReplies(queuedFollowUps, timelineWorkEntries),
      [queuedFollowUps, timelineWorkEntries],
    ),
    sameQueuedReplies,
  );
  const timelineEntriesRef = useRef(timelineEntries);
  timelineEntriesRef.current = timelineEntries;
  const [sideBoxHost, setSideBoxHost] = useState<HTMLDivElement | null>(null);
  const rise = useSideRise(activeThreadId, sideAnswers, timelineEntries, legendListRef);
  const sideBoxShown = sideBoxHost !== null && rise.visible.size > 0;
  // Nothing else goes on in the chat, so the box can say more.
  const chatWaitsOnReview = useMemo(
    () =>
      sideBoxShown &&
      (!isWorking ||
        waitsOnReview({
          timelineEntries,
          turnId: activeTurnId,
          sideAnswers,
          openAgentRequests: activeThread?.agentRequests?.open,
        })),
    [
      activeThread?.agentRequests?.open,
      activeTurnId,
      isWorking,
      sideAnswers,
      sideBoxShown,
      timelineEntries,
    ],
  );
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  const turnDiffSummaryByAssistantMessageId = useMemo(
    () =>
      deriveTurnDiffSummaryByAssistantMessageId(
        derivationThreadKey,
        activeThread?.messages ?? EMPTY_MESSAGES,
        turnDiffSummaries,
      ),
    [activeThread?.messages, derivationThreadKey, turnDiffSummaries],
  );
  const threadHasRoomHistory = hasRoomHistory(activeThread);
  // An agent's invite still open, or its review on the way back, would land
  // after a revert and talk about work that is gone; the server refuses it.
  // The same holds for threads it started (their answers would land on a
  // rewound chat) and for a parent's request waiting in this thread.
  const agentRequestsInFlight =
    (activeThread?.agentRequests?.open.length ?? 0) > 0 ||
    (activeThread?.childRequests?.open.length ?? 0) > 0 ||
    (activeThread?.queuedFollowUps ?? []).some(isAgentOrigin);
  // Moving or moved to another computer: read-only here, so nothing to revert.
  const activeThreadMove = activeThread?.move ?? null;
  const threadMoveLocked = activeThreadMove !== null;
  const threadMoveLockText = activeThreadMove ? threadMoveLockReason(activeThreadMove) : null;
  const threadMoveComposerLock = useMemo(
    () => (threadMoveLockText === null ? null : { reason: threadMoveLockText }),
    [threadMoveLockText],
  );
  const isRetiredGrokThread = useMemo(
    () =>
      isServerThread &&
      isRetiredLegacyGrokThread({
        thread: activeThread,
        providers: providerStatuses,
        roomsEnabled,
      }),
    [activeThread, isServerThread, providerStatuses, roomsEnabled],
  );
  const [retiredGrokHandoffTargetByThreadKey, setRetiredGrokHandoffTargetByThreadKey] = useState<
    Readonly<Record<string, ProviderInstanceId>>
  >({});
  const retiredGrokHandoffTarget =
    isRetiredGrokThread && routeThreadKey
      ? (retiredGrokHandoffTargetByThreadKey[routeThreadKey] ?? null)
      : null;
  const isRetiredGrokThreadLocked = isRetiredGrokThread && retiredGrokHandoffTarget === null;
  const retiredGrokComposerLock = useMemo(
    () =>
      isRetiredGrokThreadLocked
        ? {
            reason: "This thread is read-only. Pick an option above to continue.",
          }
        : null,
    [isRetiredGrokThreadLocked],
  );
  const composerThreadLock = threadMoveComposerLock ?? retiredGrokComposerLock;
  const retiredGrokHandoffOptions = useMemo(
    () => resolveRetiredGrokHandoffOptions(providerInstanceEntries),
    [providerInstanceEntries],
  );
  // A move waiting for the thread to be free (Part 3b): the box still takes
  // typing and answers, but nothing that starts new work goes.
  const pendingMoveSendBlockText = activeThread?.pendingMove
    ? pendingMoveSendBlockReason(activeThread.pendingMove)
    : null;
  const pendingMoveSendBlock = useMemo(
    () =>
      // A reply that answers the agent's questions still goes: the turn needs it.
      pendingMoveSendBlockText === null || replyingInChatTo !== null
        ? null
        : { reason: pendingMoveSendBlockText },
    [pendingMoveSendBlockText, replyingInChatTo],
  );
  const revertTurnCountByUserMessageId = useMemo(
    () =>
      deriveThreadRevertTurnCountByUserMessageId(
        derivationThreadKey,
        timelineEntries,
        turnDiffSummaryByAssistantMessageId,
        inferredCheckpointTurnCountByTurnId,
        threadHasRoomHistory ||
          agentRequestsInFlight ||
          threadMoveLocked ||
          isRetiredGrokThreadLocked,
      ),
    [
      inferredCheckpointTurnCountByTurnId,
      timelineEntries,
      turnDiffSummaryByAssistantMessageId,
      threadHasRoomHistory,
      agentRequestsInFlight,
      threadMoveLocked,
      isRetiredGrokThreadLocked,
      derivationThreadKey,
    ],
  );

  const gitCwd = activeProject
    ? isGeneralChatThread && !isServerThread
      ? null
      : resolveThreadWorkingCwd({
          projectCwd: activeProject.cwd,
          projectKind: activeProject.kind,
          threadId: activeThread?.id,
          worktreePath: activeThread?.worktreePath ?? null,
          effectiveCwd: activeThread?.effectiveCwd ?? null,
        })
    : null;
  const gitStatusQuery = useGitStatus({
    environmentId,
    cwd: isGeneralChatThread ? null : gitCwd,
  });
  // A new thread is about to start on this checkout: its upstream is fetched
  // unless that happened in the last half minute, so the header's ↓N says how
  // far behind the remote it really is before the first message goes. Again
  // whenever the checkout it would start on changes, and for each draft opened,
  // which can reuse this view on the same checkout. Right after the app starts
  // the computer's server may not have said yet that it takes the request, or
  // its connection may not be up: the ask waits for both rather than being
  // skipped until the next automatic fetch.
  const freshensNewThreadCheckout =
    !isServerThread && gitCwd !== null && activeProject?.kind !== "general-chat";
  const refreshesRemoteStatus = useConnectedComputerCapability(
    environmentId,
    "remoteStatusRefresh",
  );
  // A busy room's message to Grok is asked on the side where the thread's
  // computer can lock Grok down (resolveRoomDelivery).
  const grokAnswersOnTheSide = useConnectedComputerCapability(
    environmentId,
    "grokAnswersOnTheSide",
  );
  const environmentApiAvailable = useEnvironmentApiAvailable(environmentId);
  useEffect(() => {
    if (!freshensNewThreadCheckout || gitCwd === null || draftId === null) return;
    if (!refreshesRemoteStatus || !environmentApiAvailable) return;
    void readEnvironmentApi(environmentId)
      ?.vcs.refreshRemoteStatus({ cwd: gitCwd, upstreamMaxAgeMs: NEW_THREAD_UPSTREAM_MAX_AGE_MS })
      .catch(() => undefined);
  }, [
    draftId,
    environmentApiAvailable,
    environmentId,
    freshensNewThreadCheckout,
    gitCwd,
    refreshesRemoteStatus,
  ]);
  // A thread that owns its worktree follows the branch that worktree is on: a
  // checkout switched from the shell or by the agent must not leave the record,
  // and with it the pull request badge, on the branch the thread began with.
  const branchToRecord = resolveThreadBranchToRecord({
    thread: isServerThread ? serverThread : undefined,
    cwd: gitCwd,
    checkoutRef: gitStatusQuery.data?.refName ?? null,
  });
  const recordedBranchKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (branchToRecord === null || !serverThread) return;
    const key = `${routeThreadKey}:${branchToRecord}`;
    if (recordedBranchKeyRef.current === key) return;
    recordedBranchKeyRef.current = key;
    const api = readEnvironmentApi(environmentId);
    if (!api) return;
    api.orchestration
      .dispatchCommand({
        type: "thread.meta.update",
        commandId: newCommandId(),
        threadId: serverThread.id,
        branch: branchToRecord,
      })
      .catch((error: unknown) => {
        console.warn("[chat] failed to record the worktree branch", error);
      });
  }, [branchToRecord, environmentId, routeThreadKey, serverThread]);
  // Watched separately from the thread's own checkout: when that checkout is
  // gone, the project root's status is what tells us whether there is still a
  // repository to fall back to. Same key as every other subscriber of this
  // path, so it costs a ref-count rather than a second subscription.
  const projectRootStatusQuery = useGitStatus({
    environmentId,
    cwd: isGeneralChatThread ? null : (activeProject?.cwd ?? null),
  });
  const keybindings = useServerKeybindings();
  const availableEditors = useServerAvailableEditors();
  // Prefer an instance-id match so a custom Codex instance (e.g.
  // `codex_personal`) surfaces its own status/message in the banner rather
  // than the default Codex's. Falls back to first-match-by-kind when no
  // saved instance id is available or the instance no longer exists.
  // A room agent's session is its own. The chat's may sit on a backup that was called off.
  const shownSession = activeThread?.session?.participantId ? activeThread.session : ownSession;
  const activeProviderInstanceId =
    shownSession?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null;
  const activeProviderStatus = useMemo(() => {
    if (activeProviderInstanceId) {
      return (
        providerStatuses.find((status) => status.instanceId === activeProviderInstanceId) ?? null
      );
    }
    const defaultInstanceId = defaultInstanceIdForDriver(selectedProvider);
    return providerStatuses.find((status) => status.instanceId === defaultInstanceId) ?? null;
  }, [activeProviderInstanceId, providerStatuses, selectedProvider]);
  const activeProviderDriver =
    activeProviderStatus?.driver ?? shownSession?.provider ?? selectedProvider;
  const activeProviderLabel =
    activeProviderStatus?.displayName?.trim() ||
    formatProviderDriverKindLabel(activeProviderDriver);
  const {
    isConsumingRateLimitResetCredit: isConsumingThreadErrorRateLimitResetCredit,
    requestRateLimitResetCredit: requestThreadErrorRateLimitResetCredit,
    rateLimitResetCreditDialog: threadErrorRateLimitResetCreditDialog,
  } = useProviderRateLimitResetCredit();
  const activeProviderResetCredits =
    activeProviderStatus?.accountUsage?.rateLimitResetCredits ?? null;
  const activeThreadModelSlug = activeModelSelection?.model ?? null;
  const activeThreadModelName = useMemo(() => {
    if (!activeThreadModelSlug) return null;
    return (
      activeProviderStatus?.models.find((model) => model.slug === activeThreadModelSlug)?.name ??
      activeThreadModelSlug
    );
  }, [activeProviderStatus?.models, activeThreadModelSlug]);
  const canResetActiveProviderUsage =
    canRequestProviderRateLimitResetCredit(
      activeProviderStatus,
      activeProviderResetCredits?.availableCount,
    ) && hasClaimableResetCreditForModel(activeProviderResetCredits, activeThreadModelName);
  const requestActiveProviderUsageReset = useCallback(() => {
    if (!canResetActiveProviderUsage || !activeProviderStatus || !activeProviderResetCredits) {
      return;
    }
    requestThreadErrorRateLimitResetCredit({
      instanceId: activeProviderStatus.instanceId,
      environmentId: threadComputerEnvironmentId,
      accountId: activeProviderStatus.auth.accountId,
      modelName: activeThreadModelName,
      providerLabel: activeProviderLabel,
      resetCredits: activeProviderResetCredits,
    });
  }, [
    activeProviderLabel,
    activeProviderResetCredits,
    activeProviderStatus,
    activeThreadModelName,
    canResetActiveProviderUsage,
    requestThreadErrorRateLimitResetCredit,
    threadComputerEnvironmentId,
  ]);
  const threadErrorIsUsageLimit =
    activeThread?.session?.lastErrorUsageLimit != null ||
    isProviderUsageLimitErrorMessage(activeThread?.error);
  const threadErrorUsageResetAction = useMemo(() => {
    if (!canResetActiveProviderUsage || !activeProviderResetCredits || !threadErrorIsUsageLimit) {
      return null;
    }
    return {
      availableCount: activeProviderResetCredits.availableCount,
      scoped: (activeProviderResetCredits.credits ?? []).some(
        (credit) => credit.scopeModels !== undefined,
      ),
      isResetting: isConsumingThreadErrorRateLimitResetCredit,
      onReset: requestActiveProviderUsageReset,
    };
  }, [
    activeProviderResetCredits,
    threadErrorIsUsageLimit,
    canResetActiveProviderUsage,
    isConsumingThreadErrorRateLimitResetCredit,
    requestActiveProviderUsageReset,
  ]);
  const threadErrorUsageResetLink = useMemo(
    () =>
      threadErrorIsUsageLimit
        ? (providerExternalResetsLink(activeProviderStatus?.accountUsage) ?? null)
        : null,
    [activeProviderStatus?.accountUsage, threadErrorIsUsageLimit],
  );
  const activeProviderSupportsManualContextCompaction = providerSupportsManualContextCompaction(
    activeProviderStatus,
    activeProviderDriver,
  );
  const activeSessionParticipantId = activeThread?.session?.participantId ?? null;
  const activeSessionStatus = activeThread?.session?.status ?? null;
  const activeSessionTurnId = activeThread?.session?.activeTurnId ?? null;
  const contextCompactActivityInProgress = useMemo(
    () =>
      deriveThreadContextCompactionInProgress(
        derivationThreadKey,
        threadActivities,
        activeSessionParticipantId,
        activeSessionStatus,
        activeSessionTurnId,
      ),
    [
      derivationThreadKey,
      threadActivities,
      activeSessionParticipantId,
      activeSessionStatus,
      activeSessionTurnId,
    ],
  );
  const contextCompactInFlight =
    contextCompactActivityInProgress || contextCompactDispatchingThreadId === activeThread?.id;
  const contextCompactDisabledReason =
    activeThread === undefined || !isServerThread
      ? "Open a saved thread before compacting context."
      : !activeProviderSupportsManualContextCompaction
        ? `${activeProviderLabel} does not expose manual context compaction.`
        : phase === "running"
          ? "Context cannot be compacted while a response is running."
          : contextCompactInFlight
            ? "Context compaction is already running."
            : null;
  const contextCompactDisabled = contextCompactDisabledReason !== null;
  const contextCompactControlVisible = activeThread !== undefined && isServerThread;
  const providerAuthReconnectPrompt = useMemo(
    () =>
      deriveProviderAuthReconnectPrompt({
        provider: activeProviderDriver,
        providerStatus: activeProviderStatus,
        threadError: activeThread?.error ?? activeThread?.session?.lastError ?? null,
        activities: threadActivities,
      }),
    [
      activeProviderDriver,
      activeProviderStatus,
      activeThread?.error,
      activeThread?.session?.lastError,
      threadActivities,
    ],
  );
  // The in-chat card runs the provider's terminal sign-in. A provider
  // Threadlines signs in itself has none: the composer notice's Sign in is its way.
  const providerAuthReconnectAction = useMemo<ProviderAuthReconnectAction | null>(
    () =>
      providerAuthReconnectPrompt?.command
        ? {
            provider: providerAuthReconnectPrompt.provider,
            command: providerAuthReconnectPrompt.command,
            message: providerAuthReconnectPrompt.message,
          }
        : null,
    [providerAuthReconnectPrompt],
  );
  // Set when a send was held back because the selected provider instance is
  // already known to be unusable. Cleared by dismissing the notice, by a clean
  // recheck, and by any later send that preflights clean.
  const [providerSendPreflightState, setProviderSendPreflightState] = useState<{
    readonly threadKey: string | null;
    readonly targetKey: string;
    readonly prompt: ProviderSendPreflightPrompt;
  } | null>(null);
  const providerSendPreflight =
    providerSendPreflightState !== null &&
    providerSendPreflightState.threadKey === activeThreadKey &&
    providerSendPreflightState.targetKey === activeComposerDraftTargetKey
      ? providerSendPreflightState.prompt
      : null;
  const [providerSendPreflightRecheckFailed, setProviderSendPreflightRecheckFailed] =
    useState(false);
  const [isRecheckingProviderSendPreflight, setIsRecheckingProviderSendPreflight] = useState(false);
  const preflightRecheckEpochRef = useRef(0);
  const clearProviderSendPreflight = useCallback(() => {
    preflightRecheckEpochRef.current += 1;
    setProviderSendPreflightState(null);
    setProviderSendPreflightRecheckFailed(false);
    setIsRecheckingProviderSendPreflight(false);
    heldSendRef.current = null;
  }, []);
  // How the held message was sent (Cmd/Ctrl+Enter), for when "I've signed in"
  // sends it, and what the send menu said then. With two ways to send, a menu
  // changed since then already says the way that message was going. `draft` is
  // what was in the box: only that message sends by itself after a sign-in.
  const heldSendRef = useRef<{
    readonly threadKey: string | null;
    readonly targetKey: string;
    readonly options: ComposerSendOptions | undefined;
    readonly menuChoice: string;
    readonly draft: DraftContents;
  } | null>(null);
  // The recheck runs the ordinary send path, which is rebuilt every render.
  // Holding it behind a ref keeps the notice itself stable.
  const confirmProviderSignedInRef = useRef<() => void>(() => {});
  // One sign-in flow serves every composer notice: the held-send row and the
  // provider-status row are mutually suppressed, and both speak about the
  // instance the composer would send to.
  const composerSignInInstanceId =
    providerSendPreflight?.instanceId ?? activeProviderStatus?.instanceId ?? null;
  const hasHeldSendRef = useRef(false);
  hasHeldSendRef.current = providerSendPreflight !== null;
  const composerSignInView = useThreadProviderSignIn({
    instanceId: composerSignInInstanceId,
    // The thread's agent signs in on the computer the thread runs on.
    environmentId: threadComputerEnvironmentId,
    providerLabel: providerSendPreflight?.providerLabel ?? activeProviderLabel,
    // A held message is waiting on exactly this: re-probe and, if the provider
    // agrees, send it. Without this the user would sign in and then still have
    // to click "I've signed in".
    onSucceeded: () => {
      if (hasHeldSendRef.current) {
        confirmProviderSignedInRef.current();
      }
    },
  });
  const lastPreflightRouteRef = useRef<string | null>(null);
  useEffect(() => {
    const nextKey = `${activeThreadKey ?? ""}\0${activeComposerDraftTargetKey}`;
    if (lastPreflightRouteRef.current !== null && lastPreflightRouteRef.current !== nextKey) {
      // The notice belongs to the send it interrupted, so it must not follow the
      // user into another thread.
      clearProviderSendPreflight();
    }
    lastPreflightRouteRef.current = nextKey;
  }, [activeComposerDraftTargetKey, activeThreadKey, clearProviderSendPreflight]);
  const providerStatusNoticeVisible = shouldShowProviderStatusNotice(activeProviderStatus, {
    activeTurnInProgress,
  });
  const hasInlineProviderAuthError = useMemo(
    () =>
      providerAuthReconnectAction !== null &&
      workLogEntries.some((entry) => entry.authReconnect !== undefined),
    [providerAuthReconnectAction, workLogEntries],
  );
  const threadErrorNoticeVisible = shouldShowThreadErrorNotice({
    threadError: activeThread?.error,
    hasInlineProviderAuthError,
    signInPromptMessage: providerAuthReconnectPrompt?.message,
  });
  const activeProjectCwd = activeProject?.cwd ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot =
    gitCwd ??
    activeThread?.effectiveCwd ??
    activeThreadWorktreePath ??
    activeProjectCwd ??
    undefined;
  const taskCurrentStepStartedAt =
    taskPlanLive && displayedTaskPlan
      ? (displayedTaskPlan.steps.find((step) => step.status === "inProgress")?.startedAt ?? null)
      : null;
  const taskCurrentWork = useMemo(
    () =>
      taskPlanLive && displayedTaskPlan
        ? currentWorkLine(workLogEntries, {
            workspaceRoot: activeWorkspaceRoot,
            roomAgentNames,
            sinceMs: taskCurrentStepStartedAt ? Date.parse(taskCurrentStepStartedAt) : null,
          })
        : null,
    [
      activeWorkspaceRoot,
      displayedTaskPlan,
      roomAgentNames,
      taskCurrentStepStartedAt,
      taskPlanLive,
      workLogEntries,
    ],
  );
  const taskProgress = useMemo(
    () =>
      displayedTaskPlan || taskProgressProposedPlan || taskProgressBadge
        ? {
            activePlan: displayedTaskPlan,
            activeProposedPlan: taskProgressProposedPlan,
            badge: taskProgressBadge,
            label: "Tasks",
            live: taskPlanLive,
            currentWork: taskCurrentWork,
          }
        : null,
    [displayedTaskPlan, taskCurrentWork, taskPlanLive, taskProgressBadge, taskProgressProposedPlan],
  );
  const activeMcpAuthProviderInstanceId =
    activeProviderInstanceId ??
    (activeProviderDriver === CODEX_PROVIDER_DRIVER
      ? defaultInstanceIdForDriver(CODEX_PROVIDER_DRIVER)
      : null);
  const [mcpAuthReconnectStatusByKey, setMcpAuthReconnectStatusByKey] = useState<
    Record<string, McpAuthReconnectStatus>
  >({});
  const inFlightMcpAuthKeysRef = useRef<Set<string>>(new Set());
  const activeMcpAuthReconnectStatusByServerName = useMemo(() => {
    const statuses = new Map<string, McpAuthReconnectStatus>();
    if (!activeMcpAuthProviderInstanceId) {
      return statuses;
    }
    const keyPrefix = `${activeMcpAuthProviderInstanceId}\u001f`;
    for (const [key, status] of Object.entries(mcpAuthReconnectStatusByKey)) {
      if (key.startsWith(keyPrefix)) {
        statuses.set(key.slice(keyPrefix.length), status);
      }
    }
    return statuses;
  }, [activeMcpAuthProviderInstanceId, mcpAuthReconnectStatusByKey]);
  // Stays true for a checkout that was deleted, as long as the project root is
  // still a repository: hiding the picker there would remove the only way back
  // to a working checkout at exactly the moment the user needs it.
  const isGitRepo = shouldShowCheckoutPicker({
    selectedStatus: gitStatusQuery.data,
    projectRootStatus: projectRootStatusQuery.data,
  });
  const browserPanelState = useBrowserPanelStore((store) =>
    selectThreadBrowserState(store.browserStateByThreadKey, routeThreadRef),
  );
  const toggleBrowserOpen = useBrowserPanelStore((store) => store.toggleBrowserOpen);
  const setBrowserOpen = useBrowserPanelStore((store) => store.setBrowserOpen);

  /**
   * Showing a picked element again is a request, not a call: the panel may be
   * closed, in which case it has to open and mount a webview before anything
   * can be highlighted. Handing it a pending request lets it act when it is
   * ready rather than making the caller guess at the timing.
   */
  const [pendingElementReveal, setPendingElementReveal] =
    useState<PickedElementContextDraft | null>(null);
  const revealPickedElement = useCallback(
    (context: PickedElementContextDraft) => {
      setBrowserOpen(routeThreadRef, true);
      setPendingElementReveal(context);
    },
    [routeThreadRef, setBrowserOpen],
  );
  const splitChatFraction = useBrowserPanelStore((store) => store.splitChatFraction);
  const setSplitChatFraction = useBrowserPanelStore((store) => store.setSplitChatFraction);
  const browserExpanded = useBrowserPanelStore((store) => store.expanded);
  const primaryEnvironmentDescriptor = usePrimaryEnvironmentDescriptor();
  const activeEnvironmentDescriptor =
    primaryEnvironmentDescriptor?.environmentId === routeThreadRef.environmentId
      ? primaryEnvironmentDescriptor
      : (activeEnvRuntimeState?.descriptor ?? null);
  // Desktop hosts the local Chromium webview; web and phone clients connect to
  // the thread's desktop browser remotely when the server supports it.
  const remoteBrowserAvailable =
    !isElectron && activeEnvironmentDescriptor?.capabilities.browserRemotePreview === true;
  const browserAvailable = isElectron || remoteBrowserAvailable;
  const browserOpen = browserAvailable && browserPanelState.open;
  // Find in chat opens for a saved chat whose column is on screen, on any
  // screen but a phone's (a small touch screen); narrow desktop windows keep it.
  const isPhoneLayout = useIsMobile() && isCoarsePointer;
  const browserFullWidth = browserExpanded || isPhoneLayout;
  usePublishBrowserBesideChat(browserOpen && !browserFullWidth);
  const canFindInChat = isServerThread && !(browserOpen && browserFullWidth) && !isPhoneLayout;
  useEffect(() => {
    useChatFindStore.getState().setAvailable(canFindInChat);
  }, [canFindInChat]);
  useEffect(() => () => useChatFindStore.getState().setAvailable(false), []);
  useEffect(() => installFindRegionTracking(), []);

  const handleToggleBrowser = useCallback(() => {
    if (routeThreadRef !== null) {
      toggleBrowserOpen(routeThreadRef);
    }
  }, [routeThreadRef, toggleBrowserOpen]);
  const handleCloseBrowser = useCallback(() => {
    if (routeThreadRef !== null) {
      setBrowserOpen(routeThreadRef, false);
    }
  }, [routeThreadRef, setBrowserOpen]);
  const workingTreeChanges = useMemo(
    () => resolveWorkingTreeChanges(gitStatusQuery.data ?? null),
    [gitStatusQuery.data],
  );
  const remoteBehindCount = useMemo(
    () => resolveRemoteBehindCount(gitStatusQuery.data ?? null),
    [gitStatusQuery.data],
  );
  const terminalShortcutLabelOptions = useMemo(
    () => ({
      context: {
        terminalFocus: true,
        terminalOpen: Boolean(terminalState.terminalOpen),
      },
    }),
    [terminalState.terminalOpen],
  );
  const nonTerminalShortcutLabelOptions = useMemo(
    () => ({
      context: {
        terminalFocus: false,
        terminalOpen: Boolean(terminalState.terminalOpen),
      },
    }),
    [terminalState.terminalOpen],
  );
  const terminalToggleShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.toggle"),
    [keybindings],
  );
  const splitTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.split", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const newTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.new", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const closeTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.close", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const findTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.find", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const sourceControlPanelShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "diff.toggle", nonTerminalShortcutLabelOptions),
    [keybindings, nonTerminalShortcutLabelOptions],
  );
  /**
   * Writes the sidebar's active tab into the URL for whichever route this chat
   * column is rendered by. A null tab is the sidebar hidden or sitting on the
   * launcher; the strip state itself lives in the shared tab store, which the
   * route reads back on the next render.
   */
  const hasActiveThread = activeThread !== undefined;
  // On Home a panel opens on the draft's own route, as a step Back undoes.
  const replaceOnPanelNavigation = homeSurface === null;
  const navigateToRightPanelTab = useCallback(
    (tab: RightPanelTab | null, diffTarget?: RightPanelDiffTarget | null) => {
      if (!hasActiveThread) {
        return;
      }
      const nextSearch = (previous: Record<string, unknown>) =>
        rightPanelTabSearchParams(previous, tab, diffTarget);
      if (routeKind === "draft" && draftId) {
        void navigate({
          to: "/draft/$draftId",
          params: buildDraftThreadRouteParams(draftId),
          replace: replaceOnPanelNavigation,
          search: nextSearch,
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId,
          threadId,
        },
        replace: true,
        search: nextSearch,
      });
    },
    [
      draftId,
      environmentId,
      hasActiveThread,
      navigate,
      replaceOnPanelNavigation,
      routeKind,
      threadId,
    ],
  );

  const openRightPanelTab = useCallback(
    (tab: RightPanelTab, diffTarget?: RightPanelDiffTarget | null) => {
      if (!hasActiveThread || !rightPanelAvailableTabs.includes(tab)) {
        return;
      }
      focusRightPanelTab(rightPanelStateKey, tab);
      navigateToRightPanelTab(tab, diffTarget);
    },
    [hasActiveThread, navigateToRightPanelTab, rightPanelAvailableTabs, rightPanelStateKey],
  );

  /**
   * The header's one sidebar entry point: it shows and hides the sidebar
   * itself. Showing lands on the tab this thread was left on, and on the
   * launcher when nothing is open — never on a bare panel.
   */
  const onToggleRail = useCallback(() => {
    if (!activeThread) {
      return;
    }
    if (rightPanelEngaged) {
      hideRightPanel(rightPanelStateKey);
      navigateToRightPanelTab(null);
      return;
    }
    const { activeTab, diffTarget } = showRightPanel(rightPanelStateKey, rightPanelAvailableTabs);
    if (activeTab !== null) {
      navigateToRightPanelTab(activeTab, activeTab === "diff" ? diffTarget : null);
    }
  }, [
    activeThread,
    navigateToRightPanelTab,
    rightPanelAvailableTabs,
    rightPanelEngaged,
    rightPanelStateKey,
  ]);

  // Whether the thread's messages are its history yet, or only what events and
  // this client wrote before its detail snapshot landed (threadDetailLoadedById).
  const threadDetailLoaded = useStore((state) => selectThreadDetailLoaded(state, activeThreadRef));

  const envLocked = Boolean(
    activeThread &&
    (activeThread.messages.length > 0 ||
      (isServerThread && !threadDetailLoaded) ||
      (activeThread.session !== null && activeThread.session.status !== "closed")),
  );

  // Handle environment change for draft threads.  When the user picks a
  // different environment we update the draft context to point at the physical
  // project in that environment while keeping the same logical project.
  const onEnvironmentChange = useCallback(
    (nextEnvironmentId: EnvironmentId) => {
      if (envLocked || isSendBusy || !draftId) return;
      const target = logicalProjectEnvironments.find(
        (env) => env.environmentId === nextEnvironmentId,
      );
      if (!target) return;
      setDraftThreadContext(draftId, {
        projectRef: scopeProjectRef(target.environmentId, target.projectId),
      });
      // The move drops the draft's agents: they were the old computer's.
      void applyMovedDraftDefaults(draftId, target.environmentId, {
        generalChat: isGeneralChatThread,
      });
    },
    [
      draftId,
      envLocked,
      isGeneralChatThread,
      isSendBusy,
      logicalProjectEnvironments,
      setDraftThreadContext,
    ],
  );

  // A new thread can also go to a computer that hasn't got the project yet:
  // the picker offers to set it up there, and once that's done the draft
  // moves to the new copy if it is still on this project.
  const setupTargets = useProjectSetupTargets(
    !envLocked && draftId && activeProject
      ? scopeProjectRef(activeProject.environmentId, activeProject.id)
      : null,
  );
  // Which draft is on screen now: a setup that ends later moves only that one.
  const openDraftIdRef = useRef(draftId);
  openDraftIdRef.current = draftId;
  useEffect(
    () => () => {
      openDraftIdRef.current = null;
    },
    [],
  );
  const onSetUpElsewhere = useCallback(() => {
    if (!draftId || !activeProject) return;
    if (!useComposerDraftStore.getState().getDraftSession(draftId)) return;
    const from = scopeProjectRef(activeProject.environmentId, activeProject.id);
    openProjectSetupDialog({
      project: from,
      onDone: (result) =>
        void moveDraftToSetUpProject({
          draftId,
          from,
          to: scopeProjectRef(result.environmentId, result.projectId),
          isOpen: () => openDraftIdRef.current === draftId,
        }),
    });
  }, [activeProject, draftId]);

  const activeTerminalGroup =
    terminalState.terminalGroups.find(
      (group) => group.id === terminalState.activeTerminalGroupId,
    ) ??
    terminalState.terminalGroups.find((group) =>
      group.terminalIds.includes(terminalState.activeTerminalId),
    ) ??
    null;
  const hasReachedSplitLimit =
    (activeTerminalGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP;
  const serverThreadIdForError = serverThread?.id ?? null;
  const serverThreadEnvironmentIdForError = serverThread?.environmentId ?? null;
  const setThreadError = useCallback(
    (targetThreadId: ThreadId | null, error: string | null) => {
      if (!targetThreadId) return;
      const nextError = sanitizeThreadErrorMessage(error);
      const isCurrentServerThread = shouldWriteThreadErrorToCurrentServerThread({
        serverThread:
          serverThreadIdForError !== null && serverThreadEnvironmentIdForError !== null
            ? { id: serverThreadIdForError, environmentId: serverThreadEnvironmentIdForError }
            : null,
        routeThreadRef,
        targetThreadId,
      });
      if (isCurrentServerThread) {
        setStoreThreadError(targetThreadId, nextError);
        return;
      }
      const localDraftErrorKey = draftId ?? targetThreadId;
      setLocalDraftErrorsByDraftId((existing) => {
        if ((existing[localDraftErrorKey] ?? null) === nextError) {
          return existing;
        }
        return {
          ...existing,
          [localDraftErrorKey]: nextError,
        };
      });
    },
    [
      draftId,
      routeThreadRef,
      serverThreadEnvironmentIdForError,
      serverThreadIdForError,
      setStoreThreadError,
    ],
  );

  const focusComposer = useCallback(() => {
    composerRef.current?.focusAtEnd();
  }, []);
  const scheduleComposerFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  }, [focusComposer]);
  useEffect(() => {
    if (composerFocusRequest > 0) {
      scheduleComposerFocus();
    }
  }, [composerFocusRequest, scheduleComposerFocus]);
  const addTerminalContextToDraft = useCallback((selection: TerminalContextSelection) => {
    composerRef.current?.addTerminalContext(selection);
  }, []);
  const addTranscriptHighlightContextToDraft = useCallback(
    (selection: TranscriptHighlightContextSelection) => {
      composerRef.current?.addTranscriptHighlightContext(selection);
    },
    [],
  );
  const setTerminalOpen = useCallback(
    (open: boolean) => {
      if (!activeThreadRef) return;
      storeSetTerminalOpen(activeThreadRef, open);
    },
    [activeThreadRef, storeSetTerminalOpen],
  );
  const terminalAvailable = activeProject !== undefined && (!isGeneralChatThread || isServerThread);
  const toggleTerminalVisibility = useCallback(() => {
    if (!activeThreadRef || !terminalAvailable) return;
    const opening = !terminalState.terminalOpen;
    // In sheet mode the right panel covers the chat column the drawer lives
    // in, so a terminal opened behind it would be invisible — close the
    // panel and let the drawer take the stage.
    if (opening && shouldUseRightPanelSheet && rightPanelEngaged) {
      hideRightPanel(rightPanelStateKey);
      navigateToRightPanelTab(null);
    }
    setTerminalOpen(opening);
  }, [
    activeThreadRef,
    navigateToRightPanelTab,
    rightPanelEngaged,
    rightPanelStateKey,
    setTerminalOpen,
    shouldUseRightPanelSheet,
    terminalAvailable,
    terminalState.terminalOpen,
  ]);
  const splitTerminal = useCallback(() => {
    if (!activeThreadRef || hasReachedSplitLimit) return;
    const terminalId = `terminal-${randomUUID()}`;
    storeSplitTerminal(activeThreadRef, terminalId);
    setTerminalFocusRequestId((value) => value + 1);
  }, [activeThreadRef, hasReachedSplitLimit, storeSplitTerminal]);
  const createNewTerminal = useCallback(() => {
    if (!activeThreadRef) return;
    const terminalId = `terminal-${randomUUID()}`;
    storeNewTerminal(activeThreadRef, terminalId);
    setTerminalFocusRequestId((value) => value + 1);
  }, [activeThreadRef, storeNewTerminal]);
  // A tab the server picked for a suggested command or a script,
  // brought forward with the keyboard in it.
  // A tab it just opened may not have reached the tab list yet: it is added
  // here, and kept until the server's list has it.
  const showTerminalTab = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef) return;
      // In sheet mode the right panel covers the chat column the drawer lives
      // in, so a terminal opened behind it would be invisible — close the
      // panel and let the drawer take the stage.
      if (shouldUseRightPanelSheet && rightPanelEngaged) {
        hideRightPanel(rightPanelStateKey);
        navigateToRightPanelTab(null);
      }
      const store = useTerminalStateStore.getState();
      const currentTerminalState = selectThreadTerminalState(
        store.terminalStateByThreadKey,
        activeThreadRef,
      );
      const listed = selectTerminalTabs(store.terminalTabsByThreadKey, activeThreadRef).some(
        (tab) => tab.terminalId === terminalId,
      );
      if (!listed) {
        noteTerminalMadeOnServer(activeThreadRef, terminalId);
      }
      if (currentTerminalState.terminalIds.includes(terminalId)) {
        storeSetActiveTerminal(activeThreadRef, terminalId);
      } else {
        storeNewTerminal(activeThreadRef, terminalId);
      }
      setTerminalOpen(true);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [
      activeThreadRef,
      navigateToRightPanelTab,
      rightPanelEngaged,
      rightPanelStateKey,
      setTerminalOpen,
      shouldUseRightPanelSheet,
      storeNewTerminal,
      storeSetActiveTerminal,
    ],
  );
  // The setup script of a new worktree this device made runs in the
  // background, and its terminal comes forward if it fails. Nobody asked for
  // it right then, so the keyboard stays where it is, a panel over the chat
  // stays open, and a terminal being typed in keeps its place.
  useEffect(() => {
    if (activeThreadKey === null || !activeThreadRef) return;
    const terminalId = settleSetupTerminalReveal(activeThreadKey, threadActivities);
    if (terminalId === null || isTerminalFocused()) return;
    const store = useTerminalStateStore.getState();
    const listed = selectTerminalTabs(store.terminalTabsByThreadKey, activeThreadRef).some(
      (tab) => tab.terminalId === terminalId,
    );
    if (!listed) {
      noteTerminalMadeOnServer(activeThreadRef, terminalId);
    }
    store.ensureTerminal(activeThreadRef, terminalId, { open: true, active: true, quietly: true });
  }, [activeThreadKey, activeThreadRef, threadActivities]);
  const commandRunAgentLabel = useCallback(
    (participantId: ThreadParticipantId | null) =>
      roomAgentLabels?.get(roomAgentKey(participantId))?.name ?? activeProviderLabel,
    [activeProviderLabel, roomAgentLabels],
  );
  const chatViewRef = useRef<HTMLDivElement>(null);
  const { terminalFontSize, terminalScreenReaderMode } = settings;
  // The drawer spans this view, open or not. Loaded on demand with the rest
  // of the terminal code.
  const measureDrawerCols = useCallback(async () => {
    const { measureTerminalCols } = await import("./terminal/measureTerminalCols");
    const view = chatViewRef.current;
    return view === null
      ? null
      : measureTerminalCols(view, {
          fontSize: terminalFontSize,
          screenReaderMode: terminalScreenReaderMode,
        });
  }, [terminalFontSize, terminalScreenReaderMode]);
  const commandRunActions = useCommandRunActions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThread?.id ?? null,
    runs: activeThread?.commandRuns,
    cwd: gitCwd,
    projectCwd: isGeneralChatThread ? gitCwd : (activeProject?.cwd ?? null),
    worktreePath: activeThread?.worktreePath ?? null,
    terminalIds: terminalState.terminalIds,
    terminalGroups: terminalState.terminalGroups,
    measureTerminalCols: measureDrawerCols,
    focusTerminal: showTerminalTab,
    agentLabel: commandRunAgentLabel,
  });
  const performCloseTerminal = useCallback(
    (
      targetThreadRef: { environmentId: EnvironmentId; threadId: ThreadId },
      targetThreadId: ThreadId,
      terminalId: string,
    ) => {
      if (!killTerminalTab(targetThreadRef, terminalId)) return;
      removeComposerDraftTerminalContextsForTerminal(targetThreadRef, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [removeComposerDraftTerminalContextsForTerminal],
  );
  // A new shell in the thread's folder now, below the old one's output.
  const performRestartTerminal = useCallback(
    (
      targetThreadRef: { environmentId: EnvironmentId; threadId: ThreadId },
      targetThreadId: ThreadId,
      terminalId: string,
    ) => {
      const api = readEnvironmentApi(targetThreadRef.environmentId);
      const state = useStore.getState();
      const thread = createThreadSelectorByRef(targetThreadRef)(state);
      const project = thread
        ? createProjectSelectorByRef(scopeProjectRef(thread.environmentId, thread.projectId))(state)
        : null;
      if (!api || !thread || !project) return;
      const worktreePath = thread.worktreePath ?? null;
      void api.terminal
        .restart({
          threadId: targetThreadId,
          terminalId,
          cwd: resolveThreadWorkingCwd({
            projectCwd: project.cwd,
            worktreePath,
            effectiveCwd: thread.effectiveCwd ?? null,
          }),
          ...(worktreePath !== null ? { worktreePath } : {}),
          cols: SCRIPT_TERMINAL_COLS,
          rows: SCRIPT_TERMINAL_ROWS,
          env: projectScriptRuntimeEnv({ project: { cwd: project.cwd }, worktreePath }),
        })
        .catch((error: unknown) => {
          setThreadError(
            targetThreadId,
            error instanceof Error ? error.message : "Couldn't restart the terminal.",
          );
        });
      setTerminalFocusRequestId((value) => value + 1);
    },
    [setThreadError],
  );
  const [pendingTerminalAction, setPendingTerminalAction] = useState<{
    kind: "kill" | "restart";
    threadRef: { environmentId: EnvironmentId; threadId: ThreadId };
    threadId: ThreadId;
    terminalId: string;
  } | null>(null);
  const requestRestartTerminal = useCallback(
    (
      targetThreadRef: { environmentId: EnvironmentId; threadId: ThreadId },
      targetThreadId: ThreadId,
      terminalId: string,
    ) => {
      if (terminalStopNeedsConfirm(targetThreadRef, terminalId)) {
        setPendingTerminalAction({
          kind: "restart",
          threadRef: targetThreadRef,
          threadId: targetThreadId,
          terminalId,
        });
        return;
      }
      performRestartTerminal(targetThreadRef, targetThreadId, terminalId);
    },
    [performRestartTerminal],
  );
  const requestCloseTerminal = useCallback(
    (
      targetThreadRef: { environmentId: EnvironmentId; threadId: ThreadId },
      targetThreadId: ThreadId,
      terminalId: string,
      options?: { sessionExited?: boolean },
    ) => {
      if (
        options?.sessionExited !== true &&
        terminalStopNeedsConfirm(targetThreadRef, terminalId)
      ) {
        setPendingTerminalAction({
          kind: "kill",
          threadRef: targetThreadRef,
          threadId: targetThreadId,
          terminalId,
        });
        return;
      }
      performCloseTerminal(targetThreadRef, targetThreadId, terminalId);
    },
    [performCloseTerminal],
  );
  // A tool call the thread already tracks as an agent is not a separate
  // background run. History is consulted alongside the live turn so a promoted
  // agent stays promoted after its spawning turn settles.
  const subagentSpawnCallIds = useMemo(
    () => deriveSubagentSpawnCallIds(derivationThreadKey, subagentHistory, subagentProgress?.items),
    [derivationThreadKey, subagentHistory, subagentProgress?.items],
  );
  // Every task the session lists, a room's other agents' included, so a command left running keeps
  // its name and Stop once its start is too far back to be among the recent activities.
  const awaitedBackgroundTasks = activeThread?.session?.awaitedBackgroundTasks;
  const leftRunningTasks = activeThread?.session?.leftRunningTasks;
  const otherAgentsTasks = activeThread?.session?.otherAgentsLeftRunningTasks;
  const listedBackgroundTasks = useMemo(
    () =>
      leftRunningTasks?.length || otherAgentsTasks?.length
        ? [
            ...(awaitedBackgroundTasks ?? []),
            ...(leftRunningTasks ?? []),
            ...(otherAgentsTasks ?? []),
          ]
        : awaitedBackgroundTasks,
    [awaitedBackgroundTasks, leftRunningTasks, otherAgentsTasks],
  );
  const providerBackgroundSnapshot = useMemo(
    () =>
      deriveThreadProviderBackgroundRuns(
        derivationThreadKey,
        threadActivities,
        timelineMessages,
        activeThread?.session?.pendingBackgroundTaskCount ?? 0,
        subagentProgress?.activeCount ?? 0,
        activeTurnInProgress
          ? (activeThread?.session?.activeTurnId ?? activeLatestTurn?.turnId ?? null)
          : null,
        subagentSpawnCallIds,
        listedBackgroundTasks,
        activeThread?.workflowRuns,
      ),
    [
      activeLatestTurn?.turnId,
      listedBackgroundTasks,
      activeThread?.workflowRuns,
      activeThread?.session?.pendingBackgroundTaskCount,
      activeThread?.session?.activeTurnId,
      activeTurnInProgress,
      subagentProgress?.activeCount,
      subagentSpawnCallIds,
      threadActivities,
      timelineMessages,
      derivationThreadKey,
    ],
  );
  const providerBackgroundRuns = useMemo(
    () => providerBackgroundSnapshot.runs.map(toThreadBackgroundRunItem),
    [providerBackgroundSnapshot],
  );
  // Each live agent row's Stop, keyed by the call that launched the agent: a
  // `codex exec` run's process, or the agent's own task when its driver can
  // stop one task at a time.
  const promotedSubagentRunsNow = useMemo(() => {
    const runs = new Map<string, ThreadBackgroundRunItem>(
      [...providerBackgroundSnapshot.promotedSubagentRuns].map(([spawnCallId, run]) => [
        spawnCallId,
        toThreadBackgroundRunItem(run),
      ]),
    );
    const stoppable = providerBackgroundSnapshot.stoppableSubagentTasks;
    for (const item of subagentProgress?.items ?? EMPTY_SUBAGENT_ITEMS) {
      const spawnCallId = item.spawnCallId;
      if (!spawnCallId || runs.has(spawnCallId)) continue;
      const taskId =
        (item.transcriptAgentId !== null && stoppable.has(item.transcriptAgentId)
          ? item.transcriptAgentId
          : null) ??
        [...stoppable].find(([, toolUseId]) => toolUseId === spawnCallId)?.[0] ??
        null;
      if (taskId === null) continue;
      runs.set(spawnCallId, {
        id: `provider:${taskId}`,
        source: "provider",
        providerKind: "task",
        label: "the agent",
        detail: null,
        cwd: null,
        statusLabel: "Running",
        urls: [],
        terminalId: null,
        pid: null,
        port: null,
        elapsed: null,
        canStop: true,
        providerTaskId: taskId,
      });
    }
    return runs;
  }, [
    providerBackgroundSnapshot.promotedSubagentRuns,
    providerBackgroundSnapshot.stoppableSubagentTasks,
    subagentProgress?.items,
  ]);
  const promotedSubagentRuns = useKept(promotedSubagentRunsNow, sameBackgroundRunMap);
  const backgroundRunDetectionUrls = useMemo(
    () => [...providerBackgroundSnapshot.detectionSeeds.urls].sort(),
    [providerBackgroundSnapshot],
  );
  const backgroundRunDetectionPids = useMemo(
    () => [...providerBackgroundSnapshot.detectionSeeds.pids].sort((left, right) => left - right),
    [providerBackgroundSnapshot],
  );
  const backgroundRunCommandHints = useMemo(
    () => providerBackgroundSnapshot.detectionSeeds.commandHints.slice(0, 12),
    [providerBackgroundSnapshot],
  );
  const [stoppedBackgroundRunPids, setStoppedBackgroundRunPids] = useState<number[]>([]);
  useEffect(() => {
    setStoppedBackgroundRunPids([]);
  }, [activeThreadId]);
  const stoppedBackgroundRunPidSet = useMemo(
    () => new Set(stoppedBackgroundRunPids),
    [stoppedBackgroundRunPids],
  );
  const unresolvedBackgroundRunDetectionPids = useMemo(
    () => backgroundRunDetectionPids.filter((pid) => !stoppedBackgroundRunPidSet.has(pid)),
    [backgroundRunDetectionPids, stoppedBackgroundRunPidSet],
  );
  const [detectedBackgroundRuns, setDetectedBackgroundRuns] = useState<ThreadBackgroundRunItem[]>(
    () => EMPTY_DETECTED_BACKGROUND_RUNS,
  );
  const backgroundRunResolutionTailRef = useRef<Promise<void>>(Promise.resolve());
  const backgroundRunTurnRefreshKey = `${activeThread?.latestTurn?.turnId ?? ""}:${activeThread?.latestTurn?.state ?? ""}:${activeThread?.latestTurn?.completedAt ?? ""}`;
  const providerBackgroundRunRefreshKey = useMemo(
    () => providerBackgroundSnapshot.runs.map((run) => `${run.id}:${run.statusLabel}`).join(","),
    [providerBackgroundSnapshot.runs],
  );
  const backgroundRunDetectionKey = useMemo(() => {
    if (
      !activeThreadId ||
      (backgroundRunDetectionUrls.length === 0 &&
        unresolvedBackgroundRunDetectionPids.length === 0 &&
        backgroundRunCommandHints.length === 0)
    ) {
      return "";
    }
    return JSON.stringify([
      activeThreadId,
      backgroundRunTurnRefreshKey,
      providerBackgroundRunRefreshKey,
      backgroundRunDetectionUrls,
      unresolvedBackgroundRunDetectionPids,
      backgroundRunCommandHints,
    ]);
  }, [
    activeThreadId,
    backgroundRunCommandHints,
    backgroundRunDetectionUrls,
    backgroundRunTurnRefreshKey,
    providerBackgroundRunRefreshKey,
    unresolvedBackgroundRunDetectionPids,
  ]);
  const backgroundRunDetectionSeedsRef = useRef({
    urls: backgroundRunDetectionUrls,
    pids: unresolvedBackgroundRunDetectionPids,
    commandHints: backgroundRunCommandHints,
  });
  backgroundRunDetectionSeedsRef.current = {
    urls: backgroundRunDetectionUrls,
    pids: unresolvedBackgroundRunDetectionPids,
    commandHints: backgroundRunCommandHints,
  };

  useEffect(() => {
    if (backgroundRunDetectionKey.length === 0) {
      setDetectedBackgroundRuns((current) =>
        current.length === 0 ? current : EMPTY_DETECTED_BACKGROUND_RUNS,
      );
      return;
    }

    let localApi: ReturnType<typeof ensureLocalApi>;
    try {
      localApi = ensureLocalApi();
    } catch {
      setDetectedBackgroundRuns((current) =>
        current.length === 0 ? current : EMPTY_DETECTED_BACKGROUND_RUNS,
      );
      return;
    }

    const { urls, pids, commandHints } = backgroundRunDetectionSeedsRef.current;
    let cancelled = false;
    const retryTimers: number[] = [];
    function scheduleRetry(attemptIndex: number) {
      const delay = BACKGROUND_RUN_DETECTION_RETRY_DELAYS_MS[attemptIndex];
      if (delay === undefined) {
        return;
      }
      const timer = window.setTimeout(() => {
        const timerIndex = retryTimers.indexOf(timer);
        if (timerIndex >= 0) {
          retryTimers.splice(timerIndex, 1);
        }
        void resolveAttempt(attemptIndex);
      }, delay);
      retryTimers.push(timer);
    }
    function resolveAttempt(attemptIndex: number) {
      const queued = backgroundRunResolutionTailRef.current.then(async () => {
        if (cancelled) return;
        try {
          const result = await localApi.server.resolveBackgroundRuns({
            urls,
            pids,
            commandHints,
          });
          if (cancelled) return;
          const resolvedAtMs = Date.now();
          if (result.runs.length === 0) {
            setDetectedBackgroundRuns((current) =>
              current.length === 0 ? current : EMPTY_DETECTED_BACKGROUND_RUNS,
            );
          } else {
            setDetectedBackgroundRuns(
              result.runs.map((run) => ({
                id: run.id,
                source: "detected",
                terminalId: null,
                pid: run.pid,
                port: run.port,
                elapsed: run.elapsed ?? null,
                startedAt: processStartedAt(run.elapsed, resolvedAtMs),
                canStop: run.canStop,
                label: deriveDetectedBackgroundRunLabel({
                  command: run.command,
                  port: run.port,
                  providerBackgroundRuns: [],
                }),
                command: run.command,
                startedByCommands: run.startedByCommands,
                detail: run.detail,
                cwd: null,
                statusLabel: run.statusLabel,
                urls: run.urls,
                pids: [run.pid],
                outputFile: null,
              })),
            );
          }
          const detectedUrlSet = new Set(result.runs.flatMap((run) => run.urls));
          const detectedPidSet = new Set(result.runs.map((run) => run.pid));
          const hasUndetectedUrl = urls.some((url) => !detectedUrlSet.has(url));
          const hasUndetectedPid = pids.some((pid) => !detectedPidSet.has(pid));
          if ((result.runs.length === 0 || hasUndetectedUrl || hasUndetectedPid) && !cancelled) {
            scheduleRetry(attemptIndex + 1);
          }
        } catch {
          if (cancelled) return;
          setDetectedBackgroundRuns((current) =>
            current.length === 0 ? current : EMPTY_DETECTED_BACKGROUND_RUNS,
          );
          scheduleRetry(attemptIndex + 1);
        }
      });
      backgroundRunResolutionTailRef.current = queued.catch(() => undefined);
      return queued;
    }
    scheduleRetry(0);

    return () => {
      cancelled = true;
      for (const timer of retryTimers) {
        window.clearTimeout(timer);
      }
    };
  }, [backgroundRunDetectionKey]);

  const enrichedDetectedBackgroundRuns = useMemo(() => {
    if (detectedBackgroundRuns.length === 0 || providerBackgroundSnapshot.runs.length === 0) {
      return detectedBackgroundRuns;
    }
    return withMatchedProviderRuns(detectedBackgroundRuns, providerBackgroundSnapshot.runs);
  }, [detectedBackgroundRuns, providerBackgroundSnapshot.runs]);

  const backgroundRuns = useMemo(() => {
    const terminalNumbers = terminalTabNumbers(terminalState.terminalIds, activeTerminalTabs);
    const terminalCwdById = new Map(activeTerminalTabs.map((tab) => [tab.terminalId, tab.cwd]));
    const threadCwd = gitCwd ?? activeProject?.cwd ?? null;
    const terminalRuns = terminalState.runningTerminalIds.map((terminalId) => {
      const terminalLabel = `Terminal ${terminalNumbers.get(terminalId) ?? 1}`;
      const cwd = terminalCwdById.get(terminalId) ?? threadCwd;
      // The server's name for what runs: typed text only from a prompt,
      // else the process (a password typed into a program is never one).
      const command = selectTerminalActivityCommand(
        terminalActivityCommandByKey,
        activeThreadRef,
        terminalId,
      );
      return {
        id: `terminal:${terminalId}`,
        source: "terminal" as const,
        terminalId,
        pid: null,
        port: null,
        elapsed: null,
        startedAt: selectTerminalActivityStartedAt(
          terminalActivityStartedAtByKey,
          activeThreadRef,
          terminalId,
        ),
        canStop: true,
        label: command ?? terminalLabel,
        command,
        detail: command ? (cwd ? `${terminalLabel} - ${cwd}` : terminalLabel) : cwd,
        cwd,
        terminalVisible:
          terminalState.terminalOpen && terminalState.activeTerminalId === terminalId,
        statusLabel: "Running",
        urls: [],
      };
    });
    const unresolvedProviderRuns = filterUnresolvedProviderBackgroundRuns({
      providerBackgroundRuns,
      detectedBackgroundRuns: [
        ...enrichedDetectedBackgroundRuns,
        ...stoppedBackgroundRunPids.map((pid) => ({ urls: [], pids: [pid] })),
      ],
    });

    return [...terminalRuns, ...enrichedDetectedBackgroundRuns, ...unresolvedProviderRuns];
  }, [
    activeProject?.cwd,
    activeTerminalTabs,
    enrichedDetectedBackgroundRuns,
    gitCwd,
    providerBackgroundRuns,
    stoppedBackgroundRunPids,
    activeThreadRef,
    terminalActivityCommandByKey,
    terminalActivityStartedAtByKey,
    terminalState.activeTerminalId,
    terminalState.runningTerminalIds,
    terminalState.terminalOpen,
    terminalState.terminalIds,
  ]);
  const toggleBackgroundRunTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef) return;
      if (terminalState.terminalOpen && terminalState.activeTerminalId === terminalId) {
        setTerminalOpen(false);
        return;
      }
      storeSetActiveTerminal(activeThreadRef, terminalId);
      setTerminalOpen(true);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [
      activeThreadRef,
      setTerminalOpen,
      storeSetActiveTerminal,
      terminalState.activeTerminalId,
      terminalState.terminalOpen,
    ],
  );
  /** A message an MCP app card asked to send: it goes into the composer,
   *  after anything already typed, for the user to send. */
  const putMcpAppMessage = useCallback(
    (text: string) => {
      const nextPrompt = appendRestoredFollowUpText(promptRef.current, [text]);
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt, [text]);
      const composer = composerRef.current;
      composer?.resetCursorState({
        cursor: collapseExpandedComposerCursor(nextPrompt, nextPrompt.length),
        prompt: nextPrompt,
      });
      // After the editor has taken the new text: focusing reports what it
      // holds, and before then that is still the old prompt.
      window.requestAnimationFrame(() => composer?.focusAtEnd());
    },
    [composerDraftTarget, composerRef, setComposerDraftPrompt],
  );

  /** Cancels an agent's check-backs (cancelCheckBack.ts); a refusal shows on the thread. */
  const cancelThreadCheckBack = useCallback(
    async (checkBack: OrchestrationCheckBack) => {
      if (!activeThreadId) return;
      await cancelCheckBack({
        environmentId,
        threadId: activeThreadId,
        session: activeThread?.session,
        checkBack,
      }).catch((error: unknown) => {
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : "Could not cancel the check-back.",
        );
      });
    },
    [activeThread?.session, activeThreadId, environmentId, setThreadError],
  );

  // Notes this thread's agents suggested, from its computer's project
  // context. Shown as rows only: nothing that decides the thread needs the
  // user reads them.
  const keepsProjectNotes = useProjectBriefSupport()(environmentId);
  const noteSuggestions = useThreadNoteSuggestions(
    environmentId,
    isServerThread ? activeThreadId : null,
    keepsProjectNotes,
  );
  const resolveThreadNoteSuggestion = useCallback<NoteSuggestionResolver>(
    async (suggestion, decision) => {
      await changeProjectNote(environmentId, {
        kind: "resolveSuggestion",
        projectId: suggestion.projectId,
        suggestionId: suggestion.id,
        decision,
      });
    },
    [environmentId],
  );

  /** Stops one workflow run; the reactor finds the runtime that holds it. */
  const stopWorkflowRun = useCallback(
    (taskId: string) => {
      if (!activeThreadId) return;
      const api = readEnvironmentApi(environmentId);
      if (!api) return;
      void api.orchestration
        .dispatchCommand({
          type: "thread.background-task.stop",
          commandId: newCommandId(),
          threadId: activeThreadId,
          taskId: RuntimeTaskId.make(taskId),
          createdAt: new Date().toISOString(),
        })
        .catch((error: unknown) => {
          setThreadError(
            activeThreadId,
            error instanceof Error ? error.message : "Could not stop the workflow.",
          );
        });
    },
    [activeThreadId, environmentId, setThreadError],
  );

  const stopBackgroundRun = useCallback(
    (run: ThreadBackgroundRunItem) => {
      if (!activeThreadRef || !activeThreadId) return;
      if (run.terminalId) {
        requestCloseTerminal(activeThreadRef, activeThreadId, run.terminalId);
        return;
      }
      // The agent stops its own task: it learns the task ended, and the wait
      // and counts settle from its answer. A pid would only kill the process.
      if (run.providerTaskId) {
        const api = readEnvironmentApi(activeThreadRef.environmentId);
        if (!api) return;
        void api.orchestration
          .dispatchCommand({
            type: "thread.background-task.stop",
            commandId: newCommandId(),
            threadId: activeThreadId,
            taskId: RuntimeTaskId.make(run.providerTaskId),
            createdAt: new Date().toISOString(),
          })
          .catch((error: unknown) => {
            setThreadError(
              activeThreadId,
              error instanceof Error ? error.message : `Could not stop ${run.label}.`,
            );
          });
        return;
      }

      let localApi: ReturnType<typeof ensureLocalApi>;
      try {
        localApi = ensureLocalApi();
      } catch (error) {
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : `Could not stop ${run.label}.`,
        );
        return;
      }

      const stopResolvedRun = (pid: number, port: number | null, id: string) =>
        localApi.server.stopBackgroundRun({ pid, port, signal: "SIGINT" }).then((result) => {
          if (result.signaled) {
            setStoppedBackgroundRunPids((current) =>
              current.includes(pid) ? current : [...current, pid],
            );
            setDetectedBackgroundRuns((current) => current.filter((item) => item.id !== id));
            return;
          }
          const message = Option.getOrUndefined(result.message);
          setThreadError(activeThreadId, message ?? `Could not stop ${run.label}.`);
        });

      if (run.pid !== null) {
        void stopResolvedRun(run.pid, run.port, run.id).catch((error: unknown) => {
          setThreadError(
            activeThreadId,
            error instanceof Error ? error.message : `Could not stop ${run.label}.`,
          );
        });
        return;
      }

      const commandHints = [
        ...new Set(
          [run.command, ...(run.commandHints ?? [])].filter((hint): hint is string =>
            Boolean(hint && hint.trim().length > 0),
          ),
        ),
      ];
      if (commandHints.length === 0 && run.urls.length === 0 && (run.pids ?? []).length === 0) {
        setThreadError(activeThreadId, `Could not find a live process for ${run.label}.`);
        return;
      }

      void localApi.server
        .resolveBackgroundRuns({
          urls: [...run.urls],
          pids: [...(run.pids ?? [])],
          commandHints,
        })
        .then((result) => {
          const expectedCommand = backgroundRunCommandFingerprint(run.command);
          const resolvedRun =
            result.runs.find(
              (item) =>
                expectedCommand !== null &&
                backgroundRunCommandFingerprint(item.command) === expectedCommand,
            ) ??
            result.runs.find((item) => item.canStop) ??
            result.runs[0] ??
            null;
          if (!resolvedRun) {
            setThreadError(activeThreadId, `Could not find a live process for ${run.label}.`);
            return undefined;
          }
          if (!resolvedRun.canStop) {
            setThreadError(activeThreadId, `${run.label} is protected and cannot be stopped.`);
            return undefined;
          }
          return stopResolvedRun(resolvedRun.pid, resolvedRun.port, resolvedRun.id);
        })
        .catch((error: unknown) => {
          setThreadError(
            activeThreadId,
            error instanceof Error ? error.message : `Could not stop ${run.label}.`,
          );
        });
    },
    [activeThreadId, activeThreadRef, requestCloseTerminal, setThreadError],
  );

  // The detail-only activity slice exists in the store (even empty) exactly
  // from the thread's first detail snapshot, which is the honest "the agent
  // state below reflects loaded data" signal for consumers of the publish.
  const threadDetailHydrated = useStore((state) =>
    activeThreadRef
      ? selectEnvironmentState(state, activeThreadRef.environmentId).activitiesByThreadId[
          activeThreadRef.threadId
        ] !== undefined
      : false,
  );
  // The agents panel mounts in the route's right-panel slot, beside the chat
  // column, so the live turn state it renders has to be published out of here.
  useEffect(() => {
    if (!activeThreadId) {
      publishAgentsPanelSource(null);
      return;
    }
    publishAgentsPanelSource({
      environmentId,
      threadId: activeThreadId,
      subagents: subagentProgress?.items ?? EMPTY_SUBAGENT_ITEMS,
      subagentRuns: promotedSubagentRuns,
      history: subagentHistory,
      providerInstanceId: activeProviderInstanceId,
      providerLabel: activeProviderDriver,
      turnInFlight: activeTurnInProgress,
      activeTurnId: activeLatestTurn?.turnId ?? null,
      turnStartedAt: activeLatestTurn
        ? (activeLatestTurn.startedAt ?? activeLatestTurn.requestedAt)
        : null,
      hydrated: threadDetailHydrated,
      threadCwd: gitCwd,
      workflowRuns: shownWorkflowRuns,
      onStopBackgroundRun: stopBackgroundRun,
      onStopWorkflowRun: stopWorkflowRun,
    });
  }, [
    shownWorkflowRuns,
    stopWorkflowRun,
    activeLatestTurn,
    activeProviderDriver,
    activeProviderInstanceId,
    activeThreadId,
    activeTurnInProgress,
    environmentId,
    gitCwd,
    promotedSubagentRuns,
    stopBackgroundRun,
    subagentHistory,
    subagentProgress?.items,
    threadDetailHydrated,
  ]);
  useEffect(() => {
    if (!activeThreadId) {
      publishAgentsPanelActivitySource(null);
      return;
    }
    publishAgentsPanelActivitySource({
      environmentId,
      threadId: activeThreadId,
      workEntries: workLogEntries,
    });
  }, [activeThreadId, environmentId, workLogEntries]);
  useEffect(
    () => () => {
      publishAgentsPanelSource(null);
      publishAgentsPanelActivitySource(null);
    },
    [],
  );

  // A Restart or Kill from the palette waits here for the confirmation's
  // answer, so a "Cancel" isn't counted as using the command.
  const terminalConfirmationRef = useRef<((confirmed: boolean) => void) | null>(null);
  const settleTerminalConfirmation = (confirmed: boolean) => {
    const settle = terminalConfirmationRef.current;
    terminalConfirmationRef.current = null;
    settle?.(confirmed);
  };
  const awaitTerminalConfirmation = () =>
    new Promise<"cancelled" | undefined>((resolve) => {
      settleTerminalConfirmation(false);
      terminalConfirmationRef.current = (confirmed) => resolve(confirmed ? undefined : "cancelled");
    });
  const confirmPendingTerminalAction = useCallback(() => {
    if (!pendingTerminalAction) return;
    settleTerminalConfirmation(true);
    const perform =
      pendingTerminalAction.kind === "kill" ? performCloseTerminal : performRestartTerminal;
    perform(
      pendingTerminalAction.threadRef,
      pendingTerminalAction.threadId,
      pendingTerminalAction.terminalId,
    );
    setPendingTerminalAction(null);
  }, [pendingTerminalAction, performCloseTerminal, performRestartTerminal]);
  const runProjectScript = useCallback(
    async (
      script: ProjectScript,
      options?: {
        cwd?: string;
        env?: Record<string, string>;
        worktreePath?: string | null;
        rememberAsLastInvoked?: boolean;
      },
    ) => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThreadId || !activeProject || !activeThread) return;
      if (options?.rememberAsLastInvoked !== false) {
        setLastInvokedScriptByProjectId((current) => {
          if (current[activeProject.id] === script.id) return current;
          return { ...current, [activeProject.id]: script.id };
        });
      }
      const targetCwd = options?.cwd ?? gitCwd ?? activeProject.cwd;
      const targetWorktreePath = options?.worktreePath ?? activeThread.worktreePath ?? null;

      const runtimeEnv = projectScriptRuntimeEnv({
        project: {
          cwd: activeProject.cwd,
        },
        worktreePath: targetWorktreePath,
        ...(options?.env ? { extraEnv: options.env } : {}),
      });

      try {
        // The server picks the first free tab (nothing typed or running in
        // it, same folder) and holds it for this script, or opens this new one.
        const opened = await api.terminal.open({
          threadId: activeThreadId,
          terminalId: `terminal-${randomUUID()}`,
          reuseTerminalIds: terminalState.terminalIds.slice(0, MAX_TERMINAL_REUSE_IDS),
          cwd: targetCwd,
          ...(targetWorktreePath !== null ? { worktreePath: targetWorktreePath } : {}),
          env: runtimeEnv,
          cols: SCRIPT_TERMINAL_COLS,
          rows: SCRIPT_TERMINAL_ROWS,
        });
        showTerminalTab(opened.terminalId);
        await api.terminal.write({
          threadId: activeThreadId,
          terminalId: opened.terminalId,
          data: `${script.command}\r`,
          origin: "script",
        });
      } catch (error) {
        setThreadError(
          activeThreadId,
          error instanceof Error ? error.message : `Failed to run script "${script.name}".`,
        );
      }
    },
    [
      activeProject,
      activeThread,
      activeThreadId,
      gitCwd,
      setThreadError,
      setLastInvokedScriptByProjectId,
      showTerminalTab,
      environmentId,
      terminalState.terminalIds,
    ],
  );
  const runProviderAuthReconnect = useCallback(
    async (action?: ProviderAuthReconnectAction) => {
      const reconnectAction = action ?? providerAuthReconnectAction;
      if (!reconnectAction) {
        return;
      }
      const providerLabel =
        reconnectAction.provider === activeProviderDriver
          ? activeProviderLabel
          : formatProviderDriverKindLabel(reconnectAction.provider);
      await runProjectScript(
        {
          id: `provider-auth:${reconnectAction.provider}`,
          name: `${providerLabel} login`,
          command: reconnectAction.command,
          icon: "configure",
          runOnWorktreeCreate: false,
        },
        {
          rememberAsLastInvoked: false,
        },
      );
    },
    [activeProviderDriver, activeProviderLabel, providerAuthReconnectAction, runProjectScript],
  );

  const runMcpAuthReconnect = useCallback(
    async (action: McpAuthReconnectAction) => {
      if (action.provider !== CODEX_PROVIDER_DRIVER) {
        const providerLabel =
          action.provider === activeProviderDriver
            ? activeProviderLabel
            : formatProviderDriverKindLabel(action.provider);
        await runProjectScript(
          {
            id: `mcp-auth:${action.provider}:${action.serverName}`,
            name: `${providerLabel} ${action.serverLabel} MCP login`,
            command: action.terminalCommand,
            icon: "configure",
            runOnWorktreeCreate: false,
          },
          {
            rememberAsLastInvoked: false,
          },
        );
        return;
      }

      // The OAuth flow runs on the machine that owns this thread's provider; only
      // the browser prompt opens locally, where the user is sitting.
      const providersApi = readEnvironmentApi(environmentId)?.providers;
      if (!providersApi) {
        addComputerNotConnectedNotice({
          environmentId,
          failure: "Couldn't start MCP sign-in",
          fallbackLabel: "This thread's computer",
        });
        return;
      }

      const providerInstanceId =
        action.providerInstanceId ??
        (activeProviderDriver === action.provider && activeProviderInstanceId
          ? activeProviderInstanceId
          : defaultInstanceIdForDriver(action.provider));
      const statusKey = mcpAuthReconnectStateKey(providerInstanceId, action.serverName);
      if (inFlightMcpAuthKeysRef.current.has(statusKey)) {
        return;
      }
      inFlightMcpAuthKeysRef.current.add(statusKey);
      let fallbackCommand = action.terminalCommand;

      setMcpAuthReconnectStatusByKey((current) => ({
        ...current,
        [statusKey]: "running",
      }));

      try {
        const baseInput = {
          providerInstanceId,
          ...(activeWorkspaceRoot ? { cwd: activeWorkspaceRoot } : {}),
        };
        const result = await providersApi.startExtensionMcpOAuth({
          ...baseInput,
          serverName: action.serverName,
          timeoutSecs: 300,
        });
        fallbackCommand = result.terminalCommand || fallbackCommand;
        let openedAuthorizationUrl = result.authorizationUrl ?? null;
        if (openedAuthorizationUrl) {
          await ensureLocalApi().shell.openExternal(openedAuthorizationUrl);
        }

        const expiresAtMs = Date.parse(result.expiresAt);
        const deadlineMs =
          Number.isFinite(expiresAtMs) && expiresAtMs > 0
            ? expiresAtMs + 15_000
            : Date.now() + 315_000;

        while (Date.now() < deadlineMs) {
          await wait(1_500);
          const status = await providersApi.getExtensionOperationStatus({
            operationId: result.operationId,
          });

          if (!openedAuthorizationUrl && status.authorizationUrl) {
            openedAuthorizationUrl = status.authorizationUrl;
            await ensureLocalApi().shell.openExternal(openedAuthorizationUrl);
          }

          if (status.status === "running") {
            continue;
          }

          if (status.status === "completed") {
            setMcpAuthReconnectStatusByKey((current) => ({
              ...current,
              [statusKey]: "completed",
            }));
            try {
              await providersApi.reloadExtensionMcpServers(baseInput);
              toastManager.add({
                type: "success",
                title: `Signed in to ${action.serverLabel}`,
                description: "MCP servers reloaded.",
              });
            } catch (reloadError) {
              console.warn("Failed to reload MCP servers after OAuth completion.", reloadError);
              toastManager.add(
                stackedThreadToast({
                  type: "warning",
                  title: `Signed in to ${action.serverLabel}`,
                  description:
                    reloadError instanceof Error
                      ? `Signed in, but couldn't reload the MCP servers: ${reloadError.message}`
                      : "Signed in, but couldn't reload the MCP servers.",
                }),
              );
            }
            return;
          }

          throw new Error(
            status.error
              ? `${status.message ?? status.status}\n\n${status.error}`
              : (status.message ?? status.status),
          );
        }

        throw new Error("OAuth timed out.");
      } catch (error) {
        setMcpAuthReconnectStatusByKey((current) => {
          const next = { ...current };
          delete next[statusKey];
          return next;
        });
        const message = error instanceof Error ? error.message : "MCP authorization failed.";
        toastManager.add(
          failureNotice({
            title: `Couldn't sign in to ${action.serverLabel}`,
            reason: `${message}\n\nFallback: ${fallbackCommand}`,
          }),
        );
      } finally {
        inFlightMcpAuthKeysRef.current.delete(statusKey);
      }
    },
    [
      activeProviderDriver,
      activeProviderInstanceId,
      activeProviderLabel,
      activeWorkspaceRoot,
      environmentId,
      runProjectScript,
    ],
  );

  // Up to 0.15.2 a computer takes one check per project.
  const severalChecks = activeEnvironmentDescriptor?.capabilities.checkReceipts === true;
  const persistProjectScripts = useCallback(
    async (input: {
      projectId: ProjectId;
      projectCwd: string;
      previousScripts: ProjectScript[];
      nextScripts: ProjectScript[];
      keybinding?: string | null;
      keybindingCommand: KeybindingCommand;
    }) => {
      const api = readEnvironmentApi(environmentId);
      if (!api) return;

      await api.orchestration.dispatchCommand({
        type: "project.meta.update",
        commandId: newCommandId(),
        projectId: input.projectId,
        scripts: input.nextScripts,
      });

      const keybindingRule = decodeProjectScriptKeybindingRule({
        keybinding: input.keybinding,
        command: input.keybindingCommand,
      });

      if (isElectron && keybindingRule) {
        const localApi = readLocalApi();
        if (!localApi) {
          throw new Error("Local API unavailable.");
        }
        await localApi.server.upsertKeybinding(keybindingRule);
      }
    },
    [environmentId],
  );
  const saveProjectScript = useCallback(
    async (input: NewProjectScriptInput) => {
      if (!activeProject) return;
      const nextId = nextProjectScriptId(
        input.name,
        activeProject.scripts.map((script) => script.id),
      );
      const enableVerify = input.verifyOnTurnEnd === true;
      const nextScript: ProjectScript = {
        id: nextId,
        name: input.name,
        command: input.command,
        icon: input.icon,
        runOnWorktreeCreate: input.runOnWorktreeCreate,
        // Said either way: a server keeps the cleanup script when an app leaves it out.
        runOnWorktreeDelete: input.runOnWorktreeDelete === true,
        ...(enableVerify
          ? {
              verifyOnTurnEnd: true,
              ...(input.verifyMaxRetries !== undefined
                ? { verifyMaxRetries: input.verifyMaxRetries }
                : {}),
              ...(input.verifyTimeoutSeconds !== undefined
                ? { verifyTimeoutSeconds: input.verifyTimeoutSeconds }
                : {}),
            }
          : {}),
      };
      const nextScripts = [
        ...activeProject.scripts.map((script) => {
          let next = script;
          if (input.runOnWorktreeCreate && next.runOnWorktreeCreate) {
            next = { ...next, runOnWorktreeCreate: false };
          }
          if (input.runOnWorktreeDelete && next.runOnWorktreeDelete) {
            next = { ...next, runOnWorktreeDelete: false };
          }
          if (enableVerify && !severalChecks && next.verifyOnTurnEnd) {
            const { verifyOnTurnEnd: _cleared, ...rest } = next;
            next = rest;
          }
          return next;
        }),
        nextScript,
      ];

      await persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.cwd,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: input.keybinding,
        keybindingCommand: commandForProjectScript(nextId),
      });
    },
    [activeProject, persistProjectScripts, severalChecks],
  );
  const saveProjectChecks = useCallback(
    async (setup: ProjectChecksSetup) => {
      if (!activeProject) return;
      const isFirst = verifyProjectScripts(activeProject.scripts).length === 0;
      const [only, ...others] = setup.checks;
      const nextScripts = withProjectChecks(activeProject.scripts, setup);
      await persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.cwd,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: null,
        keybindingCommand: commandForProjectScript(verifyProjectScripts(nextScripts)[0]!.id),
      });
      toastManager.add({
        type: "success",
        title: isFirst ? "Checks are on" : others.length === 0 ? "Check added" : "Checks added",
        description:
          only !== undefined && others.length === 0
            ? `${only.command} runs after every turn with edits.`
            : `${isFirst ? `${setup.checks.length} commands` : "They"} run after every turn with edits.`,
      });
    },
    [activeProject, persistProjectScripts],
  );
  const askAgentForChecks = useCallback(
    ({ failed, found, on }: ChecksHelpRequest) => {
      if (!activeProject) return;
      void handleNewThread(scopeProjectRef(activeProject.environmentId, activeProject.id), {
        initialPrompt:
          failed.length > 0
            ? buildCheckTrialFixPrompt({ failed, folder: activeProject.cwd })
            : buildChecksRequest({ found, on }),
        initialPromptPastes: checkTrialFixPastes(failed),
        // What these two need is in the project folder. A new worktree can't fix it.
        ...(failed.some(
          ({ result: { outcome } }) =>
            outcome === "could_not_start" || outcome === "packages_missing",
        )
          ? { branch: null, worktreePath: null, envMode: "local" as const }
          : {}),
      });
    },
    [activeProject, handleNewThread],
  );
  const updateProjectScript = useCallback(
    async (scriptId: string, input: NewProjectScriptInput) => {
      if (!activeProject) return;
      const existingScript = activeProject.scripts.find((script) => script.id === scriptId);
      if (!existingScript) {
        throw new Error("Script not found.");
      }

      const enableVerify = input.verifyOnTurnEnd === true;
      const {
        verifyOnTurnEnd: _oldVerify,
        verifyMaxRetries: _oldRetries,
        verifyTimeoutSeconds: _oldTimeout,
        ...existingBase
      } = existingScript;
      const updatedScript: ProjectScript = {
        ...existingBase,
        name: input.name,
        command: input.command,
        icon: input.icon,
        runOnWorktreeCreate: input.runOnWorktreeCreate,
        // Said either way: a server keeps the cleanup script when an app leaves it out.
        runOnWorktreeDelete: input.runOnWorktreeDelete === true,
        ...(enableVerify
          ? {
              verifyOnTurnEnd: true,
              ...(input.verifyMaxRetries !== undefined
                ? { verifyMaxRetries: input.verifyMaxRetries }
                : {}),
              ...(input.verifyTimeoutSeconds !== undefined
                ? { verifyTimeoutSeconds: input.verifyTimeoutSeconds }
                : {}),
            }
          : {}),
      };
      const nextScripts = activeProject.scripts.map((script) => {
        if (script.id === scriptId) {
          return updatedScript;
        }
        let next = script;
        if (input.runOnWorktreeCreate && next.runOnWorktreeCreate) {
          next = { ...next, runOnWorktreeCreate: false };
        }
        if (input.runOnWorktreeDelete && next.runOnWorktreeDelete) {
          next = { ...next, runOnWorktreeDelete: false };
        }
        if (enableVerify && !severalChecks && next.verifyOnTurnEnd) {
          const { verifyOnTurnEnd: _cleared, ...rest } = next;
          next = rest;
        }
        return next;
      });

      await persistProjectScripts({
        projectId: activeProject.id,
        projectCwd: activeProject.cwd,
        previousScripts: activeProject.scripts,
        nextScripts,
        keybinding: input.keybinding,
        keybindingCommand: commandForProjectScript(scriptId),
      });
    },
    [activeProject, persistProjectScripts, severalChecks],
  );
  const setProjectChecks = useCallback(
    async (scriptIds: ReadonlySet<string>) => {
      const api = readEnvironmentApi(environmentId);
      if (!activeProject || !api) return;
      await api.orchestration.dispatchCommand({
        type: "project.meta.update",
        commandId: newCommandId(),
        projectId: activeProject.id,
        // One that is turned off keeps its retries and timeout for the next time.
        // One that is on spells them out: restoreClearedChecks goes by them.
        scripts: activeProject.scripts.map((script) =>
          scriptIds.has(script.id)
            ? {
                ...script,
                verifyOnTurnEnd: true,
                verifyMaxRetries: verifyMaxRetriesOf(script),
                verifyTimeoutSeconds: verifyTimeoutSecondsOf(script),
              }
            : script.verifyOnTurnEnd === true
              ? { ...script, verifyOnTurnEnd: false }
              : script,
        ),
      });
    },
    [activeProject, environmentId],
  );
  const deleteProjectScript = useCallback(
    async (scriptId: string) => {
      if (!activeProject) return;
      const nextScripts = activeProject.scripts.filter((script) => script.id !== scriptId);

      const deletedName = activeProject.scripts.find((s) => s.id === scriptId)?.name;

      try {
        await persistProjectScripts({
          projectId: activeProject.id,
          projectCwd: activeProject.cwd,
          previousScripts: activeProject.scripts,
          nextScripts,
          keybinding: null,
          keybindingCommand: commandForProjectScript(scriptId),
        });
        toastManager.add({
          type: "success",
          title: `Deleted action "${deletedName ?? "Unknown"}"`,
        });
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: "Couldn't delete the action",
            error,
          }),
        );
      }
    },
    [activeProject, persistProjectScripts],
  );

  // The composer's settings panel passes `focusComposer: false`: it stays open
  // for more changes, and focus moving to the prompt would close it.
  const handleRuntimeModeChange = useCallback(
    (mode: RuntimeMode, options?: { focusComposer?: boolean }) => {
      if (mode === runtimeMode && (!isLocalDraftThread || composerRuntimeMode === mode)) return;
      setComposerDraftRuntimeMode(composerDraftTarget, mode);
      if (isLocalDraftThread && mode !== runtimeMode) {
        setDraftThreadContext(composerDraftTarget, { runtimeMode: mode });
      }
      if (options?.focusComposer !== false) scheduleComposerFocus();
    },
    [
      composerRuntimeMode,
      isLocalDraftThread,
      runtimeMode,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftRuntimeMode,
      setDraftThreadContext,
    ],
  );

  const handleInteractionModeChange = useCallback(
    (mode: ProviderInteractionMode, options?: { focusComposer?: boolean }) => {
      if (mode === interactionMode && (!isLocalDraftThread || composerInteractionMode === mode)) {
        return;
      }
      setComposerDraftInteractionMode(composerDraftTarget, mode);
      if (isLocalDraftThread && mode !== interactionMode) {
        setDraftThreadContext(composerDraftTarget, { interactionMode: mode });
      }
      if (options?.focusComposer !== false) scheduleComposerFocus();
    },
    [
      composerInteractionMode,
      interactionMode,
      isLocalDraftThread,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftInteractionMode,
      setDraftThreadContext,
    ],
  );
  const toggleInteractionMode = useCallback(() => {
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  }, [handleInteractionModeChange, interactionMode]);
  const persistThreadSettingsForNextTurn = useCallback(
    async (input: {
      threadId: ThreadId;
      createdAt: string;
      modelSelection?: ModelSelection;
      /** The message `modelSelection` went out with, which may have moved to a backup. */
      sentWith?: MessageId;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
    }) => {
      if (!serverThread) {
        return;
      }
      const api = readEnvironmentApi(environmentId);
      if (!api) {
        return;
      }

      const pending: Array<Promise<unknown>> = [];
      if (
        input.modelSelection !== undefined &&
        (input.modelSelection.model !== serverThread.modelSelection.model ||
          input.modelSelection.instanceId !== serverThread.modelSelection.instanceId ||
          JSON.stringify(input.modelSelection.options ?? null) !==
            JSON.stringify(serverThread.modelSelection.options ?? null))
      ) {
        pending.push(
          api.orchestration.dispatchCommand({
            type: "thread.meta.update",
            commandId: newCommandId(),
            threadId: input.threadId,
            modelSelection: input.modelSelection,
            ...(input.sentWith ? { sentWith: input.sentWith } : {}),
          }),
        );
      }

      if (input.runtimeMode !== undefined && input.runtimeMode !== serverThread.runtimeMode) {
        pending.push(
          api.orchestration.dispatchCommand({
            type: "thread.runtime-mode.set",
            commandId: newCommandId(),
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            createdAt: input.createdAt,
          }),
        );
      }

      if (
        input.interactionMode !== undefined &&
        input.interactionMode !== serverThread.interactionMode
      ) {
        pending.push(
          api.orchestration.dispatchCommand({
            type: "thread.interaction-mode.set",
            commandId: newCommandId(),
            threadId: input.threadId,
            interactionMode: input.interactionMode,
            createdAt: input.createdAt,
          }),
        );
      }
      if (pending.length > 0) {
        await Promise.all(pending);
      }
    },
    [environmentId, serverThread],
  );

  // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
  // thread switches.  LegendList fires scroll events with isAtEnd=false while
  // initialScrollAtEnd is settling; hiding is always immediate.
  const showScrollDebouncer = useRef(
    new Debouncer(
      () => {
        if (readLegendListEnd(legendListRef.current).isAtEnd) {
          isAtEndRef.current = true;
          setShowScrollToBottom(false);
          return;
        }
        setShowScrollToBottom(true);
      },
      { wait: 150 },
    ),
  );

  const handleTimelineReaderScrollInput = useCallback(() => {
    programmaticStickToBottomSuppressUntilRef.current = 0;
  }, []);

  const requestTimelineStickToBottom = useCallback(async (animated = false) => {
    programmaticStickToBottomSuppressUntilRef.current =
      window.performance.now() + PROGRAMMATIC_STICK_TO_BOTTOM_SUPPRESS_MS;
    // Scroll immediately for the send. The timeline settles the request with
    // its new rows and any change in the space above the composer.
    setStickToBottomRequestKey((current) => current + 1);
    isAtEndRef.current = true;
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(false);
    setIsTimelineScrolledFarFromEnd(false);
    await legendListRef.current?.scrollToEnd?.({ animated });
  }, []);
  // Composer resizes share the timeline's pending frames and respect a held list.
  const layoutStickRef = useRef<(() => void) | null>(null);
  const scheduleTimelineStickToBottom = useCallback(() => {
    layoutStickRef.current?.();
  }, []);

  const onIsAtEndChange = useCallback((isAtEnd: boolean) => {
    const end = isAtEnd ? null : readLegendListEnd(legendListRef.current);
    const nextIsAtEnd = end?.isAtEnd ?? true;
    if (nextIsAtEnd) {
      setIsTimelineScrolledFarFromEnd(false);
    } else if (end && end.distanceFromEnd !== null) {
      const farThresholdPx = questionsPanelCollapseThresholdPx();
      setIsTimelineScrolledFarFromEnd((current) =>
        deriveTimelineScrolledFarFromEnd({
          current,
          isAtEnd: false,
          distanceFromEnd: end.distanceFromEnd,
          ...(farThresholdPx !== null ? { farThresholdPx } : {}),
        }),
      );
    }
    if (isAtEndRef.current === nextIsAtEnd) return;
    if (
      !nextIsAtEnd &&
      window.performance.now() < programmaticStickToBottomSuppressUntilRef.current
    ) {
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
      return;
    }
    isAtEndRef.current = nextIsAtEnd;
    if (nextIsAtEnd) {
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
    } else {
      showScrollDebouncer.current.maybeExecute();
    }
  }, []);

  useEffect(() => {
    setPullRequestDialogState(null);
    // It would try this thread's commands in the next one's project.
    setChecksToAdd(null);
    setAddCheckOpen(false);
    programmaticStickToBottomSuppressUntilRef.current = 0;
    isAtEndRef.current = true;
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(false);
    setIsTimelineScrolledFarFromEnd(false);
  }, [activeThread?.id]);

  // Pristine drafts (the home surface) open without stealing focus; the
  // composer takes focus once a conversation exists or via an explicit action.
  // Asking for a new thread is one: useNewThreadHandler requests focus for it.
  const skipEntryComposerFocus = isLocalDraftThread && (activeThread?.messages.length ?? 0) === 0;
  useNewThreadComposerFocus({
    draftId,
    enabled: !isCoarsePointer,
    focus: scheduleComposerFocus,
  });
  // The app opened on this thread, with its frame already working while the
  // chat's code downloaded: a rename or a search may be under way by now.
  const router = useRouter();
  const threadOpenedWithAppRef = useRef(
    router.state.resolvedLocation === undefined ? activeThread?.id : undefined,
  );
  useEffect(() => {
    if (activeThread?.id !== threadOpenedWithAppRef.current) {
      threadOpenedWithAppRef.current = undefined;
    }
    if (
      !activeThread?.id ||
      skipEntryComposerFocus ||
      timelineSearchTargetRef.current ||
      terminalState.terminalOpen ||
      isCoarsePointer
    ) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      if (
        threadOpenedWithAppRef.current !== undefined &&
        isEditableEventTarget(document.activeElement)
      ) {
        return;
      }
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [
    activeThread?.id,
    focusComposer,
    isCoarsePointer,
    skipEntryComposerFocus,
    terminalState.terminalOpen,
  ]);

  useEffect(() => {
    if (!activeThread?.id) return;
    if (activeThread.messages.length === 0) {
      return;
    }
    const serverIds = new Set(activeThread.messages.map((message) => message.id));
    if (!optimisticUserMessages.some((message) => serverIds.has(message.id))) {
      return;
    }
    acknowledgeOptimisticThreadMessages(routeThreadRef, serverIds);
  }, [
    acknowledgeOptimisticThreadMessages,
    activeThread?.id,
    activeThread?.messages,
    optimisticUserMessages,
    routeThreadRef,
  ]);

  useEffect(() => {
    closeExpandedImagePreview();
    setPreviewedFile(null);
    setRevertDialogState(null);
    setForkDialogState(null);
    setPendingModelHandoff(null);
    pickedHandoff.current = null;
    setPullRequestDialogState(null);
  }, [draftId, environmentId, threadId]);

  const closePreviewedFile = useCallback(() => {
    setPreviewedFile(null);
  }, []);

  const onPreviewFile = useCallback((request: FilePreviewRequest) => {
    setPreviewedFile(request);
  }, []);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeThread.messages.length === 0 &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  // The server records the thread a beat before it cuts the worktree, so the
  // merged thread briefly carries the project root and its branch. Hold the
  // requested mode until the worktree path lands instead of flashing "Current
  // checkout" at the user who just picked "New worktree".
  const envMode: DraftThreadEnvMode = isPreparingWorktree
    ? "worktree"
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
      : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBase !== undefined
      ? pendingServerThreadBase.branch
      : (activeThread?.branch ?? null);
  const hasNoCommits = useHasNoCommits({
    environmentId,
    cwd: activeProject?.cwd ?? null,
    status: projectRootStatusQuery.data,
  });
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
    hasNoCommits,
  });
  useNewThreadSend({
    draftId,
    // Before the first git status every folder counts as a repository, and a
    // new worktree of one that isn't fails.
    ready:
      isLocalDraftThread &&
      activeProject !== undefined &&
      !activeEnvironmentUnavailable &&
      (envMode !== "worktree" || gitStatusQuery.data !== null || gitStatusQuery.error !== null),
    send: (prompt) => {
      promptRef.current = prompt;
      void onSend();
    },
  });

  useEffect(() => {
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBase(undefined);
  }, [activeThread?.id]);

  useEffect(() => {
    if (canOverrideServerThreadEnvMode) {
      return;
    }
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBase(undefined);
  }, [canOverrideServerThreadEnvMode]);

  useEffect(() => {
    if (!activeThreadKey) return;
    const previous = terminalOpenByThreadRef.current[activeThreadKey] ?? false;
    const current = Boolean(terminalState.terminalOpen);

    if (!previous && current) {
      terminalOpenByThreadRef.current[activeThreadKey] = current;
      setTerminalFocusRequestId((value) => value + 1);
      return;
    } else if (previous && !current) {
      terminalOpenByThreadRef.current[activeThreadKey] = current;
      if (isCoarsePointer) return;
      const frame = window.requestAnimationFrame(() => {
        focusComposer();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    terminalOpenByThreadRef.current[activeThreadKey] = current;
  }, [activeThreadKey, focusComposer, isCoarsePointer, terminalState.terminalOpen]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (!activeThreadId || isKeyboardOwnedByDialog() || event.defaultPrevented) {
        return;
      }
      const shortcutContext = {
        terminalFocus: isTerminalFocused(),
        terminalOpen: Boolean(terminalState.terminalOpen),
        modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
      };

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (!command) return;

      if (command === "chat.find") {
        // The browser panel answers the same key; whichever region the
        // reader is in owns it (findShortcutOwner).
        if (resolveFindShortcutOwner() !== "chat") return;
        event.preventDefault();
        event.stopPropagation();
        useChatFindStore
          .getState()
          .requestOpen(selectedChatText(document.querySelector("[data-chat-messages-list]")));
        return;
      }

      if (command === "terminal.toggle") {
        event.preventDefault();
        event.stopPropagation();
        toggleTerminalVisibility();
        return;
      }

      if (command === "terminal.split") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalState.terminalOpen) {
          setTerminalOpen(true);
        }
        splitTerminal();
        return;
      }

      if (command === "terminal.close") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalState.terminalOpen) return;
        if (activeThreadRef && activeThreadId) {
          requestCloseTerminal(activeThreadRef, activeThreadId, terminalState.activeTerminalId);
        }
        return;
      }

      if (command === "terminal.new") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalState.terminalOpen) {
          setTerminalOpen(true);
        }
        createNewTerminal();
        return;
      }

      if (command === "terminal.find") {
        if (!terminalState.terminalOpen) return;
        event.preventDefault();
        event.stopPropagation();
        setTerminalFindRequested(true);
        return;
      }

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        onToggleRail();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        composerRef.current?.toggleModelPicker();
        return;
      }

      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject) return;
      const script = activeProject.scripts.find((entry) => entry.id === scriptId);
      if (!script) return;
      event.preventDefault();
      event.stopPropagation();
      void runProjectScript(script);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    activeProject,
    terminalState.terminalOpen,
    terminalState.activeTerminalId,
    activeThreadId,
    activeThreadRef,
    requestCloseTerminal,
    createNewTerminal,
    setTerminalOpen,
    runProjectScript,
    splitTerminal,
    keybindings,
    onToggleRail,
    toggleTerminalVisibility,
  ]);

  // The terminal's actions as the command palette runs them: a closed drawer
  // opens for Find, and Restart and Kill ask first like the drawer's buttons.
  const runTerminalCommand = useEffectEvent((kind: TerminalCommandKind) => {
    if (!activeThreadRef || !activeThreadId || !terminalAvailable) return;
    const terminalId = terminalState.activeTerminalId;
    switch (kind) {
      case "toggle":
        toggleTerminalVisibility();
        return;
      case "new":
        setTerminalOpen(true);
        createNewTerminal();
        return;
      case "split":
        setTerminalOpen(true);
        splitTerminal();
        return;
      case "find":
        setTerminalOpen(true);
        setTerminalFindRequested(true);
        return;
      case "clear":
        void readEnvironmentApi(activeThreadRef.environmentId)
          ?.terminal.clear({ threadId: activeThreadId, terminalId })
          .catch(() => undefined);
        return;
      case "restart": {
        setTerminalOpen(true);
        const asks = terminalStopNeedsConfirm(activeThreadRef, terminalId);
        requestRestartTerminal(activeThreadRef, activeThreadId, terminalId);
        return asks ? awaitTerminalConfirmation() : undefined;
      }
      case "kill": {
        const asks = terminalStopNeedsConfirm(activeThreadRef, terminalId);
        requestCloseTerminal(activeThreadRef, activeThreadId, terminalId);
        return asks ? awaitTerminalConfirmation() : undefined;
      }
    }
  });
  // This thread's commands in the palette. Each registers what its button or
  // shortcut ends in, and only while that path would act.
  const projectScripts = activeProject?.scripts;
  const scriptCommandItems = useMemo(
    () =>
      (projectScripts ?? []).map((script) => ({
        id: script.id,
        title: script.name,
        keywords: [script.command],
        run: () => {
          void runProjectScript(script);
        },
      })),
    [projectScripts, runProjectScript],
  );
  const terminalHandler = (kind: TerminalCommandKind) =>
    terminalAvailable && {
      // After the palette has closed and handed focus back.
      afterFocusReturns: true,
      run: () => runTerminalCommand(kind),
    };
  useCommandHandlers({
    "terminal.toggle": terminalHandler("toggle"),
    "terminal.new": terminalHandler("new"),
    "terminal.split": terminalHandler("split"),
    "terminal.find": terminalHandler("find"),
    "terminal.restart": terminalHandler("restart"),
    "terminal.clear": terminalHandler("clear"),
    "terminal.close": terminalHandler("kill"),
    // Where find in chat can open: a saved chat on screen, off phones.
    "chat.find": canFindInChat && {
      // After the palette has closed and handed focus back, so the bar's
      // field keeps it.
      afterFocusReturns: true,
      run: () => useChatFindStore.getState().requestOpen(null),
    },
    // The header's panel toggle, for a thread the panel can show.
    "diff.toggle": activeThread !== undefined && { run: onToggleRail },
    "project.runScript": scriptCommandItems.length > 0 && {
      items: scriptCommandItems,
      placeholder: "Run a script...",
    },
    // As the header's button: a project thread or saved general chat with a folder to browse.
    "files.browse": (!isGeneralChatThread || isServerThread) &&
      activeProject !== undefined && {
        run: () => {
          openActiveFileViewer();
        },
      },
    "browser.toggle": browserAvailable && { run: handleToggleBrowser },
  });

  const onRevertToTurnCount = useCallback(
    async (turnCount: number, keepsEarlierMessages: boolean, revertedMessage?: RevertedMessage) => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThread || isRevertingCheckpoint) return;

      const targetThreadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
      const targetThreadKey = scopedThreadKey(targetThreadRef);
      const visitSeq = threadVisitStateRef.current.seq;

      if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
        setThreadError(
          targetThreadRef.threadId,
          `Reconnect ${activeEnvironmentUnavailableLabel} before reverting checkpoints.`,
        );
        return;
      }
      if (phase === "running" || isSendBusy || isConnecting) {
        setThreadError(
          targetThreadRef.threadId,
          "Interrupt the current turn before reverting checkpoints.",
        );
        return;
      }
      // Nothing is reverted that the confirmation didn't show, so no preview
      // means no revert.
      const plan = await api.orchestration
        .getRevertPlan({ threadId: targetThreadRef.threadId, turnCount })
        .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
      if (
        activeThreadKeyRef.current !== targetThreadKey ||
        threadVisitStateRef.current.seq !== visitSeq
      ) {
        return;
      }
      if (plan instanceof Error || (plan.mode === "selective" && plan.files === undefined)) {
        setThreadError(
          targetThreadRef.threadId,
          `Couldn't check which files this would change, so nothing was reverted. ${
            plan instanceof Error
              ? plan.message
              : "Update Threadlines on the computer running this chat."
          }`,
        );
        return;
      }
      setRevertDialogState({
        commandId: newCommandId(),
        threadRef: targetThreadRef,
        turnCount,
        expectedTurnId: plan.expectedTurnId,
        expectedCheckpoint: plan.expectedCheckpoint,
        workspaceRestoreConfirmed: plan.mode === "workspace",
        revertedMessage,
        view: buildRevertConfirmView({ turnCount, keepsEarlierMessages, plan }),
      });
    },
    [
      activeThread,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      environmentId,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      phase,
      setThreadError,
    ],
  );

  const confirmRevertThread = async (
    state: RevertThreadDialogState,
    paths: ReadonlyArray<string>,
  ) => {
    const targetThreadRef = state.threadRef;
    const targetThreadKey = scopedThreadKey(targetThreadRef);
    if (activeThreadKeyRef.current !== targetThreadKey) {
      setRevertDialogState((current) => (current === state ? null : current));
      return;
    }
    const api = readEnvironmentApi(targetThreadRef.environmentId);
    if (!api || revertingCheckpointThreadKeysRef.current.has(targetThreadKey)) return;

    revertingCheckpointThreadKeysRef.current.add(targetThreadKey);
    setRevertingCheckpointThreadKeys((current) => {
      if (current.has(targetThreadKey)) return current;
      const next = new Set(current);
      next.add(targetThreadKey);
      return next;
    });
    setThreadError(targetThreadRef.threadId, null);
    try {
      await api.orchestration.dispatchCommand({
        type: state.workspaceRestoreConfirmed
          ? "thread.checkpoint.revert"
          : "thread.checkpoint.revert-files",
        commandId: state.commandId,
        threadId: targetThreadRef.threadId,
        turnCount: state.turnCount,
        workspaceRestoreConfirmed: state.workspaceRestoreConfirmed,
        ...(state.workspaceRestoreConfirmed
          ? {}
          : {
              files: paths,
              expectedTurnId: state.expectedTurnId,
              expectedCheckpoint: state.expectedCheckpoint,
            }),
        createdAt: new Date().toISOString(),
      });
      // Restore the reverted-away message for editing so rewinding a thread
      // never loses the prompt the user wants to iterate on.
      if (state.revertedMessage !== undefined) {
        const { text, pastes } = state.revertedMessage;
        prefillComposerDraftPrompt(targetThreadRef, text, pastes);
      }
    } catch (err) {
      setThreadError(
        targetThreadRef.threadId,
        err instanceof Error ? err.message : "Failed to revert thread state.",
      );
    } finally {
      revertingCheckpointThreadKeysRef.current.delete(targetThreadKey);
      setRevertingCheckpointThreadKeys((current) => {
        if (!current.has(targetThreadKey)) return current;
        const next = new Set(current);
        next.delete(targetThreadKey);
        return next;
      });
      setRevertDialogState((current) => (current === state ? null : current));
    }
  };

  /**
   * Declines the approvals waiting in this thread for a message the user typed
   * meanwhile, so the agent reads the message as what to do instead. One that
   * arrives while the first are declined is declined too. False, with the
   * reason shown where there is one, when the message must not go out: an
   * approval can't be declined, a decline could not be sent, approvals keep
   * coming, the user moved to another thread, or a question now holds the
   * turn.
   */
  const declineApprovalsBeforeSend = async (
    api: NonNullable<ReturnType<typeof readEnvironmentApi>>,
    threadId: ThreadId,
    approvals: ReadonlyArray<PendingApproval>,
  ): Promise<boolean> => {
    const threadKeyAtSend = activeThreadKeyRef.current;
    const declined = new Set<ApprovalRequestId>();
    let waiting = approvals;
    for (let round = 0; round < 3 && waiting.length > 0; round += 1) {
      if (waiting.some((approval) => approvalDeclineDecision(approval) === null)) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "Answer the approval first",
            description: "This agent can't be told no here. Approve it, or stop the turn.",
          }),
        );
        return false;
      }
      const requestIds = waiting.map((approval) => approval.requestId);
      setRespondingRequestIds((existing) => [
        ...existing,
        ...requestIds.filter((requestId) => !existing.includes(requestId)),
      ]);
      try {
        const createdAt = new Date().toISOString();
        await Promise.all(
          waiting.map((approval) =>
            api.orchestration.dispatchCommand({
              type: "thread.approval.respond",
              commandId: newCommandId(),
              threadId,
              requestId: approval.requestId,
              decision: approvalDeclineDecision(approval) ?? "decline",
              createdAt,
            }),
          ),
        );
      } catch (err) {
        toastManager.add(
          failureNotice({
            title: "Couldn't send the message",
            reason: describeDispatchFailure(err, "The approval couldn't be declined."),
          }),
        );
        return false;
      } finally {
        setRespondingRequestIds((existing) =>
          existing.filter((requestId) => !requestIds.includes(requestId)),
        );
      }
      // The refs follow the thread on screen; another thread's requests are
      // not this message's to answer.
      if (activeThreadKeyRef.current !== threadKeyAtSend) return false;
      for (const requestId of requestIds) declined.add(requestId);
      waiting = pendingApprovalsRef.current.filter((approval) => !declined.has(approval.requestId));
    }
    return waiting.length === 0 && !pendingUserInputsRef.current.some(isBlockingUserInput);
  };

  const readEffectiveFollowUpDelivery = (threadRef: ScopedThreadRef | null) => {
    const globalDefault = getClientSettings().followUpDelivery;
    return threadRef === null
      ? globalDefault
      : resolveFollowUpDelivery(
          useFollowUpDeliveryStore.getState().overridesByThreadKey,
          threadRef,
          globalDefault,
        );
  };

  const readSendMenuChoice = () => {
    const threadRef =
      activeThread !== undefined ? scopeThreadRef(environmentId, activeThread.id) : null;
    return `${readEffectiveFollowUpDelivery(threadRef)}:${
      activeThread !== undefined &&
      threadRef !== null &&
      isRoomWaitChosen(
        useRoomRecipientStore.getState().waitChosen,
        threadRef,
        activeThread.latestTurn?.turnId,
      )
    }`;
  };

  // Match the server's slot checks for both Send and Retry. A room stays a room after agents leave.
  const ownsUsageSlot =
    activeThread?.archivedAt === null &&
    !threadHasRoomHistory &&
    activeSessionParticipantId === null &&
    !activeThread.pendingMove &&
    !activeThread.move &&
    !activeThread.remoteOrigin &&
    activeThread.goal?.status !== "active" &&
    activeThread.goal?.status !== "usageLimited";

  const onSend = async (e?: { preventDefault: () => void }, options?: ComposerSendOptions) => {
    e?.preventDefault();
    const oppositeDelivery = options?.oppositeDelivery === true;
    const api = readEnvironmentApi(environmentId);
    const activeSteerTurnId =
      activeThread?.session?.status === "running" && activeThread.session.activeTurnId != null
        ? activeThread.session.activeTurnId
        : activeThread?.latestTurn?.state === "running"
          ? activeThread.latestTurn.turnId
          : null;
    const canSubmitSteeringFollowUp =
      phase === "running" &&
      isServerThread &&
      activeThreadKey !== null &&
      activeSteerTurnId !== null;
    const sendTargetKey = activeComposerDraftTargetKey;
    const sendThreadKey = activeThreadKey;
    const sendGuardKey = sendThreadKey ?? sendTargetKey;
    const isStillOnSendComposer = () =>
      activeComposerDraftTargetKeyRef.current === sendTargetKey ||
      (sendThreadKey !== null && activeThreadKeyRef.current === sendThreadKey);
    if (
      !api ||
      !activeThread ||
      (isSendBusy && !canSubmitSteeringFollowUp) ||
      isConnecting ||
      activeEnvironmentUnavailable ||
      activeThread.move ||
      isRetiredGrokThreadLocked ||
      isSendInFlight(sendGuardKey) ||
      isGoalSettingUpThread(scopedThreadKey(scopeThreadRef(environmentId, activeThread.id)))
    )
      return;
    if (replyInChatClosedMeanwhile) {
      // The questions closed some other way while the reply was being
      // written. Say so once; the draft stays for an ordinary send.
      setReplyInChat(null);
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "Those questions were already closed",
          description: "Your reply is still in the box. Send it again to send it as a message.",
        }),
      );
      return;
    }
    if (replyingInChatTo === null && pendingUserInputs.some(isBlockingUserInput)) return;

    const preSendDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    const needsPreSendHydration =
      hasPendingStashRestore(sendTargetKey) ||
      (preSendDraft?.hydratingAttachmentIds.length ?? 0) > 0 ||
      (preSendDraft?.failedHydrationAttachmentIds.length ?? 0) > 0 ||
      (preSendDraft?.hydratingDrawingContextIds.length ?? 0) > 0 ||
      (preSendDraft?.failedHydrationDrawingContextIds.length ?? 0) > 0;
    if (needsPreSendHydration) {
      // Hold the send guard across the wait so a rapid second Enter press
      // cannot start a duplicate send while IndexedDB blobs finish loading.
      beginSendInFlight(sendGuardKey);
      const readDraftFiles = () => {
        const draft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
        return [...(draft?.persistedAttachments ?? []), ...(draft?.attachments ?? [])];
      };
      let filesToSend: ReturnType<typeof readDraftFiles>;
      try {
        await waitForPendingStashRestore(sendTargetKey);
        filesToSend = readDraftFiles();
        await ensureDraftAttachmentsHydrated(composerDraftTarget, { retryFailed: true });
      } finally {
        endSendInFlight(sendGuardKey);
      }
      if (!isStillOnSendComposer()) {
        return;
      }
      // Dropped on the thread's row, or in another window, after Send was pressed.
      if (readDraftFiles().some(({ id }) => !filesToSend.some((file) => file.id === id))) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "A file was just added to this draft",
            description: "Nothing was sent. Check the message, then send it again.",
          }),
        );
        return;
      }
    }

    const hydratedDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
    if (
      hydratedDraft &&
      (hydratedDraft.failedHydrationAttachmentIds.length > 0 ||
        hydratedDraft.failedHydrationDrawingContextIds.length > 0)
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Couldn't load attached files",
          description:
            "Browser storage could not load one or more attached files. Re-attach them or try again before sending.",
        }),
      );
      return;
    }

    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx) return;
    // When we waited for async hydration or stash restore, read the live draft
    // directly from the store so refs updated by React effects cannot lag behind.
    const composerAttachments = needsPreSendHydration
      ? (hydratedDraft?.attachments ?? [])
      : sendCtx.images;
    const composerTerminalContexts = needsPreSendHydration
      ? (hydratedDraft?.terminalContexts ?? sendCtx.terminalContexts)
      : sendCtx.terminalContexts;
    const composerTranscriptHighlightContexts = needsPreSendHydration
      ? (hydratedDraft?.transcriptHighlightContexts ?? sendCtx.transcriptHighlightContexts)
      : sendCtx.transcriptHighlightContexts;
    const composerFileSelectionContexts = needsPreSendHydration
      ? (hydratedDraft?.fileSelectionContexts ?? sendCtx.fileSelectionContexts)
      : sendCtx.fileSelectionContexts;
    const composerPickedElementContexts = needsPreSendHydration
      ? (hydratedDraft?.pickedElementContexts ?? sendCtx.pickedElementContexts)
      : sendCtx.pickedElementContexts;
    const composerDrawingContexts = needsPreSendHydration
      ? (hydratedDraft?.drawingContexts ?? sendCtx.drawingContexts)
      : sendCtx.drawingContexts;
    const ctxSelectedModel = sendCtx.selectedModel;
    const ctxSelectedModelSelection = sendCtx.selectedModelSelection;
    if (
      (composerAttachments.some((attachment) => attachment.type === "image") ||
        composerDrawingContexts.length > 0) &&
      !sendCtx.selectedModelSupportsImages
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Selected model doesn't accept images",
        }),
      );
      return;
    }
    if (
      composerAttachments.length + composerDrawingContexts.length >
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} items per message.`,
        }),
      );
      return;
    }
    const promptForSend =
      needsPreSendHydration && hydratedDraft ? hydratedDraft.prompt : promptRef.current;
    const draftForSend: DraftContents = {
      prompt: promptForSend,
      images: composerAttachments,
      terminalContexts: composerTerminalContexts,
      transcriptHighlightContexts: composerTranscriptHighlightContexts,
      fileSelectionContexts: composerFileSelectionContexts,
      pickedElementContexts: composerPickedElementContexts,
      drawingContexts: composerDrawingContexts,
    };
    const { text: resolvedPrompt, references: composerSkillReferences } =
      sendCtx.resolveReferences(promptForSend);
    // The words in the box that came from elsewhere, also as they go out: a
    // plugin named in them is written differently there.
    const draftPastedTexts =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.pastedTexts ?? [];
    const sentPastedTexts = draftPastedTexts.flatMap((paste) => [
      paste,
      sendCtx.resolveReferences(paste).text,
    ]);
    const opensWithOthersCommand = opensWithPastedCommand(resolvedPrompt, sentPastedTexts);
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      sendableTranscriptHighlightContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: resolvedPrompt,
      attachmentCount: composerAttachments.length,
      terminalContexts: composerTerminalContexts,
      transcriptHighlightContexts: composerTranscriptHighlightContexts,
      fileSelectionContextCount: composerFileSelectionContexts.length,
      pickedElementContextCount: composerPickedElementContexts.length,
      drawingContextCount: composerDrawingContexts.length,
    });
    if (!hasSendableContent && hasPeerDestination(promptForSend)) return;
    if (replyingInChatTo !== null) {
      // The message answers the questions instead of going as a message. It
      // reaches the agent inside its answer, so it can only be text.
      const hasMoreThanText =
        composerAttachments.length > 0 ||
        sendableComposerTerminalContexts.length > 0 ||
        sendableTranscriptHighlightContexts.length > 0 ||
        composerFileSelectionContexts.length > 0 ||
        composerPickedElementContexts.length > 0 ||
        composerDrawingContexts.length > 0;
      const replyText = visiblePluginMentions(trimmed);
      if (hasMoreThanText || replyText.length > USER_INPUT_CHAT_REPLY_MAX_CHARS) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: hasMoreThanText
              ? "A reply to the questions can only be text"
              : "That reply is too long to answer the questions",
            description: hasMoreThanText
              ? "Remove what's attached, or go back to the questions."
              : `Keep it under ${USER_INPUT_CHAT_REPLY_MAX_CHARS.toLocaleString()} characters, or go back to the questions.`,
          }),
        );
        return;
      }
      if (trimmed.length === 0) return;
      const response = chatReplyResponse(replyingInChatTo.questions, activePendingDraftAnswers);
      if (!response) return;
      // Watched from before it goes: the agent may refuse it before the send
      // returns, and then the reply comes back to the box (sentChatRepliesRef).
      const replyCommandId = newCommandId();
      sentChatRepliesRef.current.set(replyCommandId, {
        text: promptForSend.trim(),
        pastes: draftPastedTexts,
        failed: false,
      });
      const pastedRanges = findPastedRanges(replyText, [
        ...sentPastedTexts,
        ...sentPastedTexts.map(visiblePluginMentions),
      ]);
      beginSendInFlight(sendGuardKey);
      let sent = false;
      try {
        sent = await onRespondToUserInput(replyingInChatTo.requestId, response.answers, {
          unanswered: response.unanswered,
          reply: { text: replyText, ...(pastedRanges.length > 0 ? { pastedRanges } : {}) },
          commandId: replyCommandId,
        });
      } finally {
        endSendInFlight(sendGuardKey);
      }
      const refusedMeanwhile = sentChatRepliesRef.current.get(replyCommandId)?.failed === true;
      if (!sent || refusedMeanwhile) {
        // Refused (closed meanwhile, or the server said no): the draft stays.
        sentChatRepliesRef.current.delete(replyCommandId);
        return;
      }
      setReplyInChat((current) =>
        current?.requestId === replyingInChatTo.requestId ? null : current,
      );
      // Only the text that went: anything typed while it was on its way stays.
      const stillOnSendComposer = isStillOnSendComposer();
      const currentPrompt = stillOnSendComposer
        ? promptRef.current
        : (useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "");
      if (currentPrompt === promptForSend) {
        // Only text was sent as the chat reply; keep any attachment or context
        // added meanwhile intact.
        setComposerDraftPrompt(composerDraftTarget, "", []);
        if (stillOnSendComposer) {
          promptRef.current = "";
          composerRef.current?.resetCursorState();
        }
      }
      return;
    }
    // A move waits for the thread to be free (Part 3b): nothing that starts
    // work goes, and the draft stays. The send button says why; Enter too.
    if (activeThread.pendingMove) {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "This thread is waiting to move",
          description: pendingMoveSendBlockReason(activeThread.pendingMove),
        }),
      );
      return;
    }
    // A message for the agent whose turn waits on approvals answers them
    // first. Only the draft that was sent goes out afterwards, to the agent it
    // was for: one edited, or readdressed, meanwhile stays in the box, and its
    // next send goes as usual.
    const roomRecipientNow = () =>
      resolveRoomSend({
        enabled: roomsEnabled,
        thread: activeThread,
        threadRef: scopeThreadRef(environmentId, activeThread.id),
        isUnavailableInstanceId: isUnavailableRoomInstanceId,
        ownModelSelection: ctxSelectedModelSelection,
      }).recipient?.id ?? null;
    const declineBeforeSend = async (approvals: ReadonlyArray<PendingApproval>) => {
      const recipientAtSend = roomRecipientNow();
      if (!(await declineApprovalsBeforeSend(api, activeThread.id, approvals))) return false;
      if (!isStillOnSendComposer()) return false;
      const draftNow = composerRef.current?.getSendContext();
      return (
        roomRecipientNow() === recipientAtSend &&
        draftNow !== undefined &&
        sameDraft(draftNow, draftForSend)
      );
    };
    // An empty composer with the plan follow-up banner open accepts and
    // implements the plan. Any typed feedback, attachment, or context stays in
    // plan mode and goes through the full send pipeline below so attachments,
    // preflight checks, and failure recovery all work the same way.
    if (
      showPlanFollowUpPrompt &&
      activeProposedPlan &&
      !hasSendableContent &&
      expiredTerminalContextCount === 0
    ) {
      // While an approval waits, an empty box implements nothing: Enter there
      // is not the go-ahead for the plan.
      if (pendingApprovals.length > 0) return;
      // In a room, implementing a plan for another agent carries the plan with
      // it, so it can not wait in the queue while the agent holding the thread
      // is still waiting on background work. It stays in the box instead.
      const planRoomSend = resolveRoomSend({
        enabled: roomsEnabled,
        thread: activeThread,
        threadRef: scopeThreadRef(environmentId, activeThread.id),
        isUnavailableInstanceId: isUnavailableRoomInstanceId,
        ownModelSelection: ctxSelectedModelSelection,
      });
      if (
        planRoomSend.active &&
        waitingOnBackgroundTasks &&
        (planRoomSend.recipient?.id ?? null) !== (activeThread.session?.participantId ?? null)
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: `${roomAgentLabels?.get(roomAgentKey(activeThread.session?.participantId))?.name ?? "The agent"} is still waiting on background work`,
            description: "Send this once it finishes.",
          }),
        );
        return;
      }
      const followUp = resolvePlanFollowUpSubmission({
        draftText: trimmed,
        planMarkdown: activeProposedPlan.planMarkdown,
        hasNonTextContent: false,
      });
      await onSubmitPlanFollowUp({
        text: followUp.text,
        interactionMode: followUp.interactionMode,
      });
      return;
    }
    const standaloneSlashCommand =
      composerAttachments.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      sendableTranscriptHighlightContexts.length === 0 &&
      composerFileSelectionContexts.length === 0 &&
      composerPickedElementContexts.length === 0 &&
      composerDrawingContexts.length === 0 &&
      !opensWithOthersCommand
        ? parseStandaloneComposerSlashCommand(trimmed)
        : null;
    if (standaloneSlashCommand) {
      handleInteractionModeChange(standaloneSlashCommand);
      promptRef.current = "";
      clearComposerContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      return;
    }
    // `/goal [objective]` submitted as text (the command menu only fires on
    // Enter-selection; typing past it with space must still work). Bare
    // `/goal` opens the editor; trailing text becomes the objective directly.
    const parsedGoalCommand =
      composerAttachments.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      sendableTranscriptHighlightContexts.length === 0 &&
      composerFileSelectionContexts.length === 0 &&
      composerPickedElementContexts.length === 0 &&
      composerDrawingContexts.length === 0 &&
      // An app card's "/goal" is not the user setting one.
      !opensWithOthersCommand
        ? parseComposerGoalCommand(trimmed)
        : null;
    const goalCommand =
      parsedGoalCommand !== null &&
      (canCreateGoal ||
        (parsedGoalCommand.action === "clear" && activeThread.goal !== null) ||
        (parsedGoalCommand.action === "edit" && goalControls !== null))
        ? parsedGoalCommand
        : null;
    if (goalCommand) {
      if (goalCommand.action === "set") {
        const goalNeedsWorktree = firstWorkNeedsWorktree({
          isFirstWork: !isServerThread || activeThread.messages.length === 0,
          envMode: sendEnvMode,
          worktreePath: activeThread.worktreePath,
        });
        const goalThreadKey = scopedThreadKey(scopeThreadRef(environmentId, activeThread.id));
        if (
          (!isServerThread || goalNeedsWorktree) &&
          (isSendBusy || isSendInFlight(goalThreadKey) || isGoalSettingUpThread(goalThreadKey))
        ) {
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: "Finish starting this thread first",
              description: "Wait for thread setup to finish, then send your /goal command again.",
            }),
          );
          return;
        }
      }
      promptRef.current = "";
      clearComposerContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      if (goalCommand.action === "set") {
        void onSetThreadGoal({ objective: goalCommand.objective });
      } else if (goalCommand.action === "clear") {
        void onClearThreadGoal();
      } else {
        composerRef.current?.openGoalEditor();
      }
      return;
    }
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      return;
    }
    // Rooms: the message goes to the agent picked in the composer, which
    // defaults to whoever worked last. Only one agent works at a time. While
    // one has a turn in flight, or has finished but is still waiting on
    // background work it will wake up for, a message for another agent is
    // either asked now and answered read-only on the side, or waits in the
    // queue (resolveRoomDelivery).
    const roomThreadRef = scopeThreadRef(environmentId, activeThread.id);
    const roomSend = resolveRoomSend({
      enabled: roomsEnabled,
      thread: activeThread,
      threadRef: roomThreadRef,
      isUnavailableInstanceId: isUnavailableRoomInstanceId,
      ownModelSelection: ctxSelectedModelSelection,
    });
    const roomsActive = roomSend.active;
    const roomRecipient = roomSend.recipient;
    const roomRecipientId = roomRecipient?.id ?? null;
    // The thread's own agent uses the composer's pick, which can differ
    // from its last saved model even while another agent works.
    const sendModelSelection = roomSend.modelSelection ?? ctxSelectedModelSelection;
    const pendingPick =
      pickedHandoff.current?.threadKey === sendThreadKey ? pickedHandoff.current : null;
    // Choosing an added agent supplies its own model. The original agent still uses the
    // composer's stale model. Keep the pick until a send succeeds, including after a refusal.
    const handoff =
      roomsActive && roomRecipientId !== null && chosenRoomRecipientId === roomRecipientId
        ? null
        : pendingPick;
    // Follow-ups go to the running turn without a handoff check on the server.
    // Only use that path if the user picked during this same turn on this account.
    if (
      handoff &&
      (roomsActive ||
        (canSubmitSteeringFollowUp &&
          (handoff.from.turnId !== activeSteerTurnId ||
            handoff.from.instanceId !==
              (ownSessionInstanceId ?? activeThread.modelSelection.instanceId))) ||
        // A disabled account can leave a fallback in the composer.
        handoff.to.instanceId !== sendModelSelection.instanceId ||
        handoff.to.model !== sendModelSelection.model ||
        !providerStatusesRef.current.some(
          (p) => p.instanceId === handoff.to.instanceId && p.enabled,
        ))
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Pick the provider again",
          description: "The chat or selected account changed. Your message is still here.",
        }),
      );
      return;
    }
    // Steering would reach the old agent. A queued message cannot carry this permission.
    if (
      handoff &&
      canSubmitSteeringFollowUp &&
      ownsUsageSlot &&
      serverConfig &&
      needsDirectHandoff({
        current: handoff.from.instanceId,
        selection: sendModelSelection,
        accounts: serverConfig.settings.usageSwitchAccounts,
        backups: serverConfig.settings.usageSwitchBackups,
        providers: providerStatusesRef.current,
        runtimeMode: activeThread.runtimeMode,
        nowMs: Date.now(),
      })
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Wait for this turn to finish",
          description:
            "Your message and provider choice are still here. Press Send again when the turn ends.",
        }),
      );
      return;
    }
    const roomHolderId = activeThread.session?.participantId ?? null;
    const roomDelivery = roomsActive
      ? resolveRoomDelivery({
          recipientId: roomRecipientId,
          holderId: roomHolderId,
          holderBusy: canSubmitSteeringFollowUp || waitingOnBackgroundTasks,
          recipientDriverKind: providerInstanceEntries.find(
            (entry) => entry.instanceId === sendModelSelection.instanceId,
          )?.driverKind,
          grokAnswersOnTheSide,
          // The other way for this message: ask now if it would wait, wait if
          // it would ask. An agent that can't answer on the side still waits.
          waitChosen:
            hasPeerDestination(promptForSend) ||
            isRoomWaitChosen(
              useRoomRecipientStore.getState().waitChosen,
              roomThreadRef,
              activeThread.latestTurn?.turnId,
            ) !== oppositeDelivery,
        })
      : "direct";
    const askOnTheSide = roomDelivery === "ask";
    const queueBehindTurnId =
      roomDelivery === "queue"
        ? canSubmitSteeringFollowUp
          ? activeSteerTurnId
          : (activeThread.latestTurn?.turnId ?? null)
        : null;
    const queueForAnotherAgent = queueBehindTurnId !== null;
    // After a send: carrying on with the same agent stays one keystroke, and
    // the next message is asked now again. Only a send that carried the model
    // selection (a turn or a queued message) took the picked reasoning with
    // it; a steer did not, so it is kept.
    const rememberRoomSend = (threadRef: ScopedThreadRef, carriedModelSelection: boolean) => {
      const store = useRoomRecipientStore.getState();
      store.choose(threadRef, roomRecipientId);
      store.chooseWait(threadRef, null, false);
      if (roomRecipientId !== null && carriedModelSelection) {
        store.setAgentOptions(threadRef, roomRecipientId, undefined);
      }
    };
    // Hold the turn back when the snapshot already says this instance cannot
    // serve it. The draft is untouched, so dismissing or fixing the provider
    // returns the user to exactly what they typed. The ref, not the render
    // value, is what a recheck-then-send has just written to.
    const preflight = deriveProviderSendPreflight({
      instanceId: sendModelSelection.instanceId,
      providers: providerStatusesRef.current,
    });
    if (preflight) {
      recordFirstChatStep(environmentId, {
        kind: "first_chat_message_held",
        reason: preflight.reason,
        otherAgentReady: providerStatusesRef.current.some(isProviderReady),
      });
      preflightRecheckEpochRef.current += 1;
      setIsRecheckingProviderSendPreflight(false);
      setProviderSendPreflightRecheckFailed(false);
      heldSendRef.current = {
        threadKey: sendThreadKey,
        targetKey: sendTargetKey,
        options,
        menuChoice: readSendMenuChoice(),
        draft: draftForSend,
      };
      setProviderSendPreflightState({
        threadKey: sendThreadKey,
        targetKey: sendTargetKey,
        prompt: preflight,
      });
      return;
    }
    clearProviderSendPreflight();
    if (!activeProject) return;
    // An agent answers one side question at a time, up to three answer at
    // once, a side question is text only, and an agent answering on the side
    // cannot take the thread until it is done. Each way the draft stays, so
    // nothing is lost and a read-only question never quietly becomes a queued
    // editing turn.
    const liveOnTheSide = roomsActive ? liveSideTurns(activeThread) : [];
    const recipientAnswering = liveOnTheSide.some(
      (sideTurn) => sideTurn.participantId === roomRecipientId,
    );
    if (
      askOnTheSide ||
      (roomsActive &&
        roomDelivery === "direct" &&
        sideAnswerBlocksTurn(activeThread, roomRecipientId))
    ) {
      const nameOf = (participantId: ThreadParticipantId | null) =>
        roomAgentLabels?.get(roomAgentKey(participantId))?.name ?? "The agent";
      const refusal =
        recipientAnswering && !askOnTheSide
          ? {
              title: `${nameOf(roomRecipientId)} is answering on the side`,
              description: "Send this once it finishes, or stop its answer.",
            }
          : recipientAnswering
            ? {
                title: `${nameOf(roomRecipientId)} is already answering on the side`,
                description: `Wait for it to finish, or pick "After ${nameOf(roomHolderId)}" in the send menu.`,
              }
            : liveOnTheSide.length >= MAX_LIVE_SIDE_TURNS
              ? {
                  title: `${MAX_LIVE_SIDE_TURNS} agents are already answering on the side`,
                  description: `Wait for one to finish, or pick "After ${nameOf(roomHolderId)}" in the send menu.`,
                }
              : composerAttachments.length > 0 || composerDrawingContexts.length > 0
                ? {
                    title: "Pictures and files can't go with a side question",
                    description: `Pick "After ${nameOf(roomHolderId)}" in the send menu to send them then.`,
                  }
                : null;
      if (refusal) {
        toastManager.add(stackedThreadToast({ type: "warning", ...refusal }));
        return;
      }
    }
    const threadIdForSend = activeThread.id;
    const isFirstMessage =
      !isServerThread || (threadDetailLoaded && activeThread.messages.length === 0);
    const steeringThreadKey = activeThreadKey;
    const isSteeringFollowUp =
      !askOnTheSide &&
      (canSubmitSteeringFollowUp || queueForAnotherAgent) &&
      steeringThreadKey !== null;
    // An approval holds the agent's turn. A message for that agent answers
    // it: every waiting approval is declined and the message steers the turn,
    // whatever "Send when done" says. A side question, or a message waiting
    // for another agent, leaves the approvals alone.
    const approvalDeclines = askOnTheSide || queueForAnotherAgent ? [] : pendingApprovals;
    // "Send when done" holds the message on the server until the turn ends;
    // the queue list shows it from there, so it gets no steering row.
    const configuredFollowUpDelivery = readEffectiveFollowUpDelivery(
      scopeThreadRef(environmentId, threadIdForSend),
    );
    const followUpDelivery = queueForAnotherAgent
      ? "queue"
      : approvalDeclines.length > 0
        ? "steer"
        : oppositeDelivery
          ? oppositeFollowUpDelivery(configuredFollowUpDelivery)
          : configuredFollowUpDelivery;
    const shouldCreateWorktree = firstWorkNeedsWorktree({
      isFirstWork: isFirstMessage,
      envMode: sendEnvMode,
      worktreePath: activeThread.worktreePath,
    });
    if (shouldCreateWorktree && gitStatusQuery.data?.gitMissing === true) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "A new worktree needs Git",
          description:
            "Install Git, or choose Current checkout below the message box to work in the project's folder.",
        }),
      );
      return;
    }
    // A new worktree's base is the branch picked below the composer, or the
    // "New worktrees from" setting's branch, which the picker fills in once
    // the branch list loads. A send before then waits for that list (seconds
    // on a busy repository) instead of failing while the picker already
    // names the branch.
    let baseBranchForWorktree = shouldCreateWorktree ? activeThreadBranch : null;
    const worktreeBaseLookup =
      shouldCreateWorktree && !activeThreadBranch
        ? fetchNewWorktreeBaseBranch({
            queryClient,
            environmentId,
            cwd: activeProject.cwd,
            projectId: activeProject.id,
          })
        : null;
    // Awaited where the send needs it; until then a send that stops early
    // leaves no unhandled failure behind.
    worktreeBaseLookup?.catch(() => undefined);

    beginSendInFlight(sendGuardKey);
    // Sending again by hand retires an older failure's Retry.
    forgetFailedSend(scopedThreadKey(scopeThreadRef(environmentId, threadIdForSend)));
    if (approvalDeclines.length > 0) {
      let declined = false;
      try {
        declined = await declineBeforeSend(approvalDeclines);
      } catch (err) {
        endSendInFlight(sendGuardKey);
        throw err;
      }
      if (!declined) {
        endSendInFlight(sendGuardKey);
        return;
      }
    }
    const threadCreateModelSelection = createModelSelection(
      ctxSelectedModelSelection.instanceId,
      ctxSelectedModel || DEFAULT_MODEL,
      ctxSelectedModelSelection.options,
    );
    const threadRefForSend = scopeThreadRef(environmentId, threadIdForSend);
    const threadKeyForSend = scopedThreadKey(threadRefForSend);
    const savedSend = unchangedDraftSend(hydratedDraft);
    // The server keeps a receipt for a steer the agent never got, so sending that
    // command again would drop the message. It goes as a new one instead.
    const send =
      savedSend?.threadKey === threadKeyForSend &&
      !failedSteeringMessageIds.has(savedSend.messageId)
        ? savedSend
        : {
            threadKey: threadKeyForSend,
            commandId: newCommandId(),
            messageId: newMessageId(),
            ...(shouldCreateWorktree ? { creatingWorktree: true as const } : {}),
          };
    const messageIdForSend = send.messageId;
    // The thread as it is before the send, which the server's answer changes.
    const dispatchSnapshotForSend = createLocalDispatchSnapshot(activeThread, {
      worktreeBase: baseBranchForWorktree,
    });
    // The work the send starts, as its thread shows it while it goes
    // ("Sending" or "Preparing worktree", and for a new thread what it went
    // out with), in whichever view shows that thread: a Retry can start it
    // again from anywhere. An older failure's error goes first: the working
    // state takes an error as the answer.
    const showSendStarted = () => {
      setThreadError(threadIdForSend, null);
      if (isSteeringFollowUp || askOnTheSide) return;
      useLocalDispatchStore.getState().begin({
        threadRef: threadRefForSend,
        sendId: messageIdForSend,
        snapshot: { ...dispatchSnapshotForSend, worktreeBase: baseBranchForWorktree },
        firstSend: isLocalDraftThread
          ? { modelSelection: threadCreateModelSelection, participantId: roomRecipientId }
          : null,
      });
    };
    // Nothing is on its way any more: a draft goes back to its composer's pick.
    const clearSendStarted = () => {
      if (isSteeringFollowUp || askOnTheSide) return;
      useLocalDispatchStore.getState().clear(threadRefForSend, messageIdForSend);
    };
    showSendStarted();

    const composerAttachmentsSnapshot = [...composerAttachments];
    const composerTerminalContextsSnapshot = [...sendableComposerTerminalContexts];
    const composerTranscriptHighlightContextsSnapshot = [...sendableTranscriptHighlightContexts];
    const composerFileSelectionContextsSnapshot = [...composerFileSelectionContexts];
    const composerPickedElementContextsSnapshot = [...composerPickedElementContexts];
    const composerDrawingContextsSnapshot = [...composerDrawingContexts];
    // Materialize inline terminal placeholders on typed text first, then
    // append visible file selections, then append the structured XML blocks
    // that deriveDisplayedUserMessageState peels from the end in reverse order.
    const materializedPromptForSend = materializeInlineTerminalContextPrompt(
      resolvedPrompt,
      composerTerminalContextsSnapshot,
    );
    const messageTextWithFileSelections = appendFileSelectionContextsToPrompt(
      materializedPromptForSend,
      composerFileSelectionContextsSnapshot,
    );
    const messageTextWithTerminalContexts = appendTerminalContextBlockToPrompt(
      messageTextWithFileSelections,
      composerTerminalContextsSnapshot,
    );
    const messageTextWithHighlights = appendTranscriptHighlightContextsToPrompt(
      messageTextWithTerminalContexts,
      composerTranscriptHighlightContextsSnapshot,
    );
    const messageTextWithPickedElements = appendPickedElementContextsToPrompt(
      messageTextWithHighlights,
      composerPickedElementContextsSnapshot,
    );
    const messageTextForSend = appendDrawingContextsToPrompt(
      messageTextWithPickedElements,
      composerDrawingContextsSnapshot,
    );
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText = formatOutgoingPrompt(messageTextForSend);
    // What the user brought into the message rather than wrote: words already
    // in the box that came from elsewhere, and what the chips carry.
    const pastedRanges = findPastedRanges(outgoingMessageText, [
      ...sentPastedTexts,
      ...fileSelectionContextPastes(composerFileSelectionContextsSnapshot),
      buildTerminalContextBlock(composerTerminalContextsSnapshot),
      ...transcriptHighlightContextPastes(composerTranscriptHighlightContextsSnapshot),
      ...pickedElementContextPastes(composerPickedElementContextsSnapshot),
      ...drawingContextPastes(composerDrawingContextsSnapshot),
    ]);
    const pastedFields = pastedRanges.length > 0 ? { pastedRanges } : {};
    // The user wrote these words; Claude may act on "ultracode" in them.
    const composer = composerForTypedMessage({
      typedText: resolvedPrompt,
      sentText: outgoingMessageText,
      pastes: sentPastedTexts,
      plain: workflowKeywordSuppressed,
    });
    setWorkflowKeywordSuppressed(false);
    // A drawing's picture is not shown in the composer as its own thumbnail --
    // it lives behind the chip -- but it still has to reach the model as an
    // image, because the marks are the half of the message a sentence cannot
    // carry.
    const drawingAttachments = composerDrawingContextsSnapshot.map((context, index) => {
      const comma = context.imageDataUrl.indexOf(",");
      const header = comma >= 0 ? context.imageDataUrl.slice(0, comma) : "";
      const payload = comma >= 0 ? context.imageDataUrl.slice(comma + 1) : context.imageDataUrl;
      const mimeType = /^data:(image\/jpeg);base64$/i.test(header) ? "image/jpeg" : "image/png";
      const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
      return {
        type: "image" as const,
        name: `drawing-${index + 1}.${mimeType === "image/jpeg" ? "jpg" : "png"}`,
        mimeType,
        sizeBytes: Math.max(0, Math.floor((payload.length * 3) / 4) - padding),
        dataUrl: context.imageDataUrl,
      };
    });
    const turnAttachmentsPromise = Promise.all(
      composerAttachmentsSnapshot.map(readComposerAttachment),
    ).then((attachments) => [...attachments, ...drawingAttachments]);
    // The message in the chat shows the composer's attachments, previews and all.
    const toOptimisticAttachment = (attachment: ComposerAttachment): ChatAttachment =>
      attachment.type === "image"
        ? {
            type: "image",
            id: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            previewUrl: attachment.previewUrl,
          }
        : {
            type: "file",
            kind: attachment.kind,
            id: attachment.id,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            localFile: attachment.file.slice(0, attachment.file.size, attachment.mimeType),
          };
    const optimisticAttachments = composerAttachmentsSnapshot.map(toOptimisticAttachment);
    const draftIdForSend = draftId;
    const threadTitleForSend =
      isGeneralChatThread && isLocalDraftThread ? "New chat" : activeThread.title;
    const optimisticMessage: ChatMessage = {
      id: messageIdForSend,
      role: "user",
      text: outgoingMessageText,
      ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
      ...(composerSkillReferences.length > 0 ? { skills: composerSkillReferences } : {}),
      ...(isSteeringFollowUp && activeSteerTurnId !== null ? { turnId: activeSteerTurnId } : {}),
      ...(roomRecipientId !== null ? { participantId: roomRecipientId } : {}),
      ...pastedFields,
      createdAt: messageCreatedAt,
      streaming: false,
    };
    // Scroll to the current end *before* adding the outgoing message.
    // This sets LegendList's internal isAtEnd=true and tells the timeline to
    // re-arm maintainScrollAtEnd before the new item lands. Steering
    // follow-ups need this too: they queue near the composer first, and
    // without re-arming here the timeline stays parked wherever the user had
    // scrolled when the queued message (and the rest of the turn) lands.
    const showOutgoingMessage = async (message: ChatMessage) => {
      // Only the send's own thread: a Retry may go while another is open.
      if (activeThreadKeyRef.current === threadKeyForSend) {
        await requestTimelineStickToBottom(false);
      }
      if (isSteeringFollowUp) {
        if (followUpDelivery === "steer") {
          setSteeringMessagesById((existing) => ({
            ...existing,
            [message.id]: {
              id: message.id,
              threadKey: steeringThreadKey,
              text: message.text,
              attachments: [
                ...(message.attachments ?? []),
                ...drawingAttachments.map(({ dataUrl, ...drawing }, index) => ({
                  ...drawing,
                  id: `${message.id}:drawing:${index}`,
                  previewUrl: dataUrl,
                })),
              ],
              ...pastedFields,
              createdAt: message.createdAt,
              status: "queued",
            },
          }));
        }
      } else if (!askOnTheSide) {
        // A side question shows once the server has it: until then it has no
        // answer state to draw.
        addOptimisticThreadMessage(threadRefForSend, message);
      }
    };
    const hideOutgoingMessage = (message: ChatMessage) => {
      if (isSteeringFollowUp) {
        setSteeringMessagesById((existing) => {
          if (!(message.id in existing)) {
            return existing;
          }
          const next = { ...existing };
          delete next[message.id];
          return next;
        });
      } else {
        removeOptimisticThreadMessages(threadRefForSend, new Set([message.id]));
      }
    };
    const takeBackOutgoingMessage = (message: ChatMessage) => {
      hideOutgoingMessage(message);
      // A message the server got after all hands its previews on to the
      // server's copy (in whichever view shows the thread now).
      const delivered = selectThreadByRef(useStore.getState(), threadRefForSend)?.messages.some(
        (serverMessage) => serverMessage.id === message.id,
      );
      if (!delivered) {
        revokeUserMessagePreviewUrls(message);
      }
    };
    // Clear the submitted draft synchronously before awaiting the timeline
    // scroll so typing or attaching during that frame is never erased.
    const releaseSend = holdDraftSend(send);
    if (composerAttachmentsSnapshot.length) void saveComposerDraftAttachments(composerDraftTarget);
    if (composerDrawingContextsSnapshot.length) void saveComposerDraftDrawings(composerDraftTarget);
    clearComposerContent(composerDraftTarget, send);
    if (isStillOnSendComposer()) {
      promptRef.current = "";
      composerRef.current?.resetCursorState();
    }

    let dispatchSucceeded = false;
    // Exactly what went out, and what follows once the server takes it, for
    // a Retry after a failure in transit.
    let dispatchedSend: {
      readonly command: ClientOrchestrationCommand;
      readonly onAccepted: () => Promise<void> | void;
    } | null = null;
    // Read before the message is in the thread, which is what makes it false.
    const startsInstall = isInstallsFirstMessage(environmentId);
    const dispatchForSend = async (
      command: ClientOrchestrationCommand,
      onAccepted: () => Promise<void> | void,
    ) => {
      const accepted = () => {
        finishDraftSend(send, "accepted");
        if (pickedHandoff.current === pendingPick) pickedHandoff.current = null;
        if (startsInstall) void startGettingStarted(threadRefForSend);
        toastManager.closeFailure("Couldn't send the message", threadRefForSend);
        return onAccepted();
      };
      dispatchedSend = { command, onAccepted: accepted };
      await api.orchestration.dispatchCommand(command);
      dispatchSucceeded = true;
      await accepted();
    };
    const sendRun = (async () => {
      await showOutgoingMessage(optimisticMessage);
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "omitted",
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      let firstComposerImageName: string | null = null;
      if (composerAttachmentsSnapshot.length > 0) {
        const firstComposerImage = composerAttachmentsSnapshot[0];
        if (firstComposerImage) {
          firstComposerImageName = firstComposerImage.name;
        }
      }
      let titleSeed = peerDestinationPreview(trimmed);
      if (!titleSeed) {
        if (firstComposerImageName) {
          titleSeed = `Image: ${firstComposerImageName}`;
        } else if (composerTerminalContextsSnapshot.length > 0) {
          titleSeed = formatTerminalContextLabel(composerTerminalContextsSnapshot[0]!);
        } else if (composerTranscriptHighlightContextsSnapshot.length > 0) {
          titleSeed = formatTranscriptHighlightContextLabel(
            composerTranscriptHighlightContextsSnapshot[0]!,
          );
        } else {
          titleSeed = "New thread";
        }
      }
      const title = truncate(titleSeed);

      if (askOnTheSide) {
        await dispatchForSend(
          {
            type: "thread.side-turn.start",
            commandId: send.commandId,
            threadId: threadIdForSend,
            sideTurnId: SideTurnId.make(randomUUID()),
            participantId: roomRecipientId,
            message: {
              messageId: messageIdForSend,
              role: "user",
              text: outgoingMessageText,
              ...(composerSkillReferences.length > 0 ? { skills: composerSkillReferences } : {}),
            },
            // Reasoning picked for the agent rides along; it stays picked for
            // the agent's next real turn.
            modelSelection: sendModelSelection,
            ...pastedFields,
            createdAt: messageCreatedAt,
          },
          () => rememberRoomSend(threadRefForSend, false),
        );
        return;
      }

      if (isSteeringFollowUp) {
        const steerTurnId = queueBehindTurnId ?? activeSteerTurnId;
        if (steerTurnId == null) {
          throw new Error("No active provider turn is available for a follow-up.");
        }
        const turnAttachments = await turnAttachmentsPromise;
        await dispatchForSend(
          {
            type: "thread.follow-up.submit",
            commandId: send.commandId,
            threadId: threadIdForSend,
            turnId: steerTurnId,
            message: {
              messageId: messageIdForSend,
              role: "user",
              text: outgoingMessageText,
              attachments: turnAttachments,
              ...(composerSkillReferences.length > 0 ? { skills: composerSkillReferences } : {}),
            },
            delivery: followUpDelivery,
            composer,
            ...pastedFields,
            // What a queued message runs with, like a normal send would. So does a
            // steer that misses its turn; one that makes it turns Fast Mode off in
            // the running reply when it is off here.
            modelSelection: sendModelSelection,
            runtimeMode,
            interactionMode,
            ...(roomsActive ? { participantId: roomRecipientId } : {}),
            createdAt: messageCreatedAt,
          },
          () => {
            if (roomsActive) rememberRoomSend(threadRefForSend, followUpDelivery === "queue");
          },
        );
        return;
      }

      const persistSettingsPromise = isServerThread
        ? persistThreadSettingsForNextTurn({
            threadId: threadIdForSend,
            createdAt: messageCreatedAt,
            runtimeMode,
            interactionMode,
          })
        : Promise.resolve();

      const [turnAttachments] = await Promise.all([turnAttachmentsPromise, persistSettingsPromise]);
      if (worktreeBaseLookup !== null) {
        baseBranchForWorktree = await worktreeBaseLookup;
        if (baseBranchForWorktree === null) {
          throw new Error(
            "Couldn't find a branch to start the new worktree from. Pick one below the message box.",
          );
        }
      }
      if (baseBranchForWorktree) {
        requestSetupTerminalReveal(scopedThreadKey(threadRefForSend), new Date().toISOString());
      }
      const bootstrap = buildThreadStartBootstrap({
        createThread: isLocalDraftThread
          ? {
              projectId: activeProject.id,
              title,
              modelSelection: threadCreateModelSelection,
              runtimeMode,
              interactionMode,
              branch: baseBranchForWorktree ?? activeThreadBranch,
              worktreePath: activeThread.worktreePath,
              ...existingWorktreeCreateFields({
                thread: activeThread,
                supported: readConnectedComputerCapability(environmentId, "worktreePickup"),
              }),
              ...draftRoomCreateFields,
              createdAt: activeThread.createdAt,
            }
          : null,
        worktree: baseBranchForWorktree
          ? { projectCwd: activeProject.cwd, baseBranch: baseBranchForWorktree }
          : null,
      });
      // The worktree is cut inside this request; the flag stays up until the
      // thread reports its worktree path.
      showSendStarted();
      await dispatchForSend(
        {
          type: "thread.turn.start",
          commandId: send.commandId,
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            attachments: turnAttachments,
            ...(composerSkillReferences.length > 0 ? { skills: composerSkillReferences } : {}),
          },
          modelSelection: sendModelSelection,
          ...(roomRecipientId !== null ? { participantId: roomRecipientId } : {}),
          ...(handoff ? { handoffFrom: handoff.from } : {}),
          composer,
          ...pastedFields,
          titleSeed: title,
          runtimeMode,
          interactionMode,
          // A default-mode turn on a thread holding an unimplemented plan is the
          // implementation turn, even when the user typed their own prompt or
          // switched modes manually — otherwise the plan stays "ready" forever.
          ...(interactionMode === "default" &&
          activeThread.id === threadIdForSend &&
          hasActionableProposedPlan(activeProposedPlan) &&
          activeProposedPlan
            ? {
                sourceProposedPlan: {
                  threadId: activeThread.id,
                  planId: activeProposedPlan.id,
                },
              }
            : {}),
          ...(bootstrap ? { bootstrap } : {}),
          createdAt: messageCreatedAt,
        },
        async () => {
          markLocalDispatchAccepted(threadRefForSend, messageIdForSend);
          if (roomsActive) rememberRoomSend(threadRefForSend, true);
          // A turn for an added agent says nothing about the thread's own model.
          if (isServerThread && ctxSelectedModel && roomRecipientId === null) {
            await persistThreadSettingsForNextTurn({
              threadId: threadIdForSend,
              createdAt: messageCreatedAt,
              modelSelection: ctxSelectedModelSelection,
              sentWith: messageIdForSend,
            });
          }
        },
      );
    })().catch(async (err: unknown) => {
      if (!dispatchSucceeded) {
        clearSendStarted();
        recordFirstChatStep(environmentId, { kind: "first_chat_message_failed" });
      }
      // Retry can only resend a message the composer got back, as it came back.
      let retryContents: string | null = null;
      const stillOnSendComposer = isStillOnSendComposer();
      const draftStore = useComposerDraftStore.getState();
      // A first send can now belong to the server thread, after its local draft was retired.
      const composerDraftTarget = threadRefForSend;
      const storedTargetDraft = draftStore.getComposerDraft(composerDraftTarget);
      const currentPrompt = stillOnSendComposer
        ? promptRef.current
        : (storedTargetDraft?.prompt ?? "");
      const currentAttachments = stillOnSendComposer
        ? composerAttachmentsRef.current
        : (storedTargetDraft?.attachments ?? []);
      const currentTerminalContexts = stillOnSendComposer
        ? composerTerminalContextsRef.current
        : (storedTargetDraft?.terminalContexts ?? []);
      const currentTranscriptHighlightContexts = stillOnSendComposer
        ? composerTranscriptHighlightContextsRef.current
        : (storedTargetDraft?.transcriptHighlightContexts ?? []);
      const currentFileSelectionContexts = stillOnSendComposer
        ? composerFileSelectionContextsRef.current
        : (storedTargetDraft?.fileSelectionContexts ?? []);
      const currentPickedElementContexts = stillOnSendComposer
        ? composerPickedElementContextsRef.current
        : (storedTargetDraft?.pickedElementContexts ?? []);
      const currentDrawingContexts = storedTargetDraft?.drawingContexts ?? [];
      const composerEmpty =
        currentPrompt.length === 0 &&
        currentAttachments.length === 0 &&
        currentTerminalContexts.length === 0 &&
        currentTranscriptHighlightContexts.length === 0 &&
        currentFileSelectionContexts.length === 0 &&
        currentPickedElementContexts.length === 0 &&
        currentDrawingContexts.length === 0;
      // A send that failed before anything went out (a new worktree's branch
      // not found, an attachment that can't be read) never reached the
      // server: it leaves the chat whatever the user wrote meanwhile, and
      // goes back in the box ahead of that. One that failed in transit may
      // have arrived, so it comes back only to an empty box.
      if (!dispatchSucceeded && (composerEmpty || dispatchedSend === null)) {
        takeBackOutgoingMessage(optimisticMessage);
        const restoredPrompt =
          currentPrompt.length > 0 ? `${promptForSend}\n\n${currentPrompt}` : promptForSend;
        const retryComposerAttachments = composerAttachmentsSnapshot.map(
          cloneComposerAttachmentForRetry,
        );
        const terminalContexts = [...composerTerminalContextsSnapshot, ...currentTerminalContexts];
        const transcriptHighlightContexts = [
          ...composerTranscriptHighlightContextsSnapshot,
          ...currentTranscriptHighlightContexts,
        ];
        const pickedElementContexts = [
          ...composerPickedElementContextsSnapshot,
          ...currentPickedElementContexts,
        ];
        setComposerDraftPrompt(composerDraftTarget, restoredPrompt, draftPastedTexts);
        addComposerDraftAttachments(composerDraftTarget, retryComposerAttachments);
        setComposerDraftTerminalContexts(composerDraftTarget, terminalContexts);
        setComposerDraftTranscriptHighlightContexts(
          composerDraftTarget,
          transcriptHighlightContexts,
        );
        for (const context of composerFileSelectionContextsSnapshot) {
          addComposerDraftFileSelectionContext(composerDraftTarget, context);
        }
        draftStore.setPickedElementContexts(composerDraftTarget, pickedElementContexts);
        draftStore.setDrawingContexts(composerDraftTarget, [
          ...composerDrawingContextsSnapshot,
          ...currentDrawingContexts,
        ]);
        if (stillOnSendComposer) {
          promptRef.current = restoredPrompt;
          composerAttachmentsRef.current = [...currentAttachments, ...retryComposerAttachments];
          composerTerminalContextsRef.current = terminalContexts;
          composerTranscriptHighlightContextsRef.current = transcriptHighlightContexts;
          // Added after what is there, as the store adds them below.
          composerFileSelectionContextsRef.current = [
            ...currentFileSelectionContexts,
            ...composerFileSelectionContextsSnapshot,
          ];
          composerPickedElementContextsRef.current = pickedElementContexts;
          composerRef.current?.resetCursorState({
            cursor: collapseExpandedComposerCursor(restoredPrompt, promptForSend.length),
            prompt: restoredPrompt,
            detectTrigger: true,
          });
        }
        if (composerEmpty) {
          retryContents = composerContentsKey(
            useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
          );
        }
      }
      if (!dispatchSucceeded) {
        if (dispatchedSend && isUncertainDispatchFailure(err)) {
          if (composerEmpty) finishDraftSend(send, "missing", true);
          else {
            keepDraftSendShown(send, () => hideOutgoingMessage(optimisticMessage));
            refreshThreadDetailSubscription(environmentId, threadIdForSend);
          }
        } else finishDraftSend(send, "refused", composerEmpty || dispatchedSend === null);
      }
      // Resolved on click: a draft that has since become a real thread opens
      // as that thread.
      const openFailedThread = () => {
        const draftStillOpen =
          draftIdForSend !== null &&
          !selectThreadExistsByRef(useStore.getState(), threadRefForSend) &&
          useComposerDraftStore.getState().getDraftSession(draftIdForSend) !== null;
        void (draftStillOpen
          ? navigate({
              to: "/draft/$draftId",
              params: buildDraftThreadRouteParams(draftIdForSend),
            })
          : navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRefForSend),
            }));
      };
      const failed = dispatchedSend;
      // A Retry shows the message going out again, as the send did, with the
      // attachments the composer held, whose previews the message takes over.
      const showRetrySending = async (attachments: ReadonlyArray<ComposerAttachment>) => {
        const { attachments: _sentAttachments, ...rest } = optimisticMessage;
        const message: ChatMessage =
          attachments.length > 0
            ? { ...rest, attachments: attachments.map(toOptimisticAttachment) }
            : rest;
        showSendStarted();
        await showOutgoingMessage(message);
        return () => {
          takeBackOutgoingMessage(message);
          clearSendStarted();
        };
      };
      // The thread error banner only helps if the user is still looking at
      // this thread when the retry budget runs out (large uploads can take
      // minutes to exhaust it); the toast makes the failure visible anywhere,
      // and names the thread with a way back while another one is open.
      const showSendFailure = (error: unknown, offerRetry = true) => {
        const failureMessage = describeDispatchFailure(error, "Failed to send message.");
        setThreadError(threadIdForSend, failureMessage);
        // Retry only after a failure in transit, for a message the composer
        // got back: it resends the very command, and the server knows a
        // repeat. A refusal is an answer; the message waits in the box.
        const threadKey = scopedThreadKey(threadRefForSend);
        const failedSend: FailedSend | null =
          offerRetry &&
          retryContents !== null &&
          failed !== null &&
          isUncertainDispatchFailure(error)
            ? {
                failureId: recordFailedSend(threadKey),
                threadKey,
                environmentId: threadRefForSend.environmentId,
                command: failed.command,
                draftTarget: composerDraftTarget,
                contents: retryContents,
                showSending: showRetrySending,
                onAccepted: failed.onAccepted,
              }
            : null;
        let noticeId: string | null = null;
        noticeId = toastManager.add(
          failureNotice({
            title: "Couldn't send the message",
            reason: failureMessage,
            ...(failedSend
              ? {
                  actionProps: {
                    children: "Retry",
                    onClick: () => {
                      if (noticeId !== null) toastManager.close(noticeId);
                      void retryFailedSend(failedSend).then((result) => {
                        if (result.outcome === "skipped") openFailedThread();
                        else if (result.outcome === "sent") setThreadError(threadIdForSend, null);
                        // Overtaken by a newer send meanwhile: no Retry for this one.
                        else showSendFailure(result.error, result.latest);
                      });
                    },
                  },
                }
              : {}),
            data: {
              aboutThread: {
                threadRef: threadRefForSend,
                title: threadTitleForSend,
                open: openFailedThread,
              },
            },
          }),
        );
      };
      showSendFailure(err);
    });
    try {
      await sendRun;
    } finally {
      releaseSend();
      endSendInFlight(sendGuardKey);
    }
  };

  /**
   * "I've signed in" is a claim we can check. It re-probes the provider, folds
   * the answer into the app's snapshot, and — when the answer agrees — sends
   * the held message down the ordinary path, gate and all. Nothing bypasses
   * the preflight, so a user who guessed wrong gets told rather than dropped
   * into the reconnect noise the gate exists to prevent.
   *
   * Only the message the user sent goes out. If they changed it while it was
   * held, the box keeps their text for them to send, so nothing half-written
   * leaves.
   */
  const onConfirmProviderSignedIn = async (): Promise<void> => {
    const prompt = providerSendPreflight;
    if (!prompt || isRecheckingProviderSendPreflight) {
      return;
    }
    const threadKeyAtStart = activeThreadKey;
    const targetKeyAtStart = activeComposerDraftTargetKey;
    const visitSeqAtStart = threadVisitStateRef.current.seq;
    const recheckEpochAtStart = preflightRecheckEpochRef.current;
    const isStillCurrentRecheck = () =>
      threadVisitStateRef.current.seq === visitSeqAtStart &&
      preflightRecheckEpochRef.current === recheckEpochAtStart &&
      activeThreadKeyRef.current === threadKeyAtStart &&
      activeComposerDraftTargetKeyRef.current === targetKeyAtStart;
    setIsRecheckingProviderSendPreflight(true);
    try {
      const payload = await refreshProviderStatus({
        environmentId: threadComputerEnvironmentId,
        instanceId: prompt.instanceId,
      });
      if (!isStillCurrentRecheck()) {
        return;
      }
      providerStatusesRef.current = payload.providers;
      const stillUnusable = deriveProviderSendPreflight({
        instanceId: prompt.instanceId,
        providers: payload.providers,
      });
      if (stillUnusable) {
        setProviderSendPreflightState({
          threadKey: threadKeyAtStart,
          targetKey: targetKeyAtStart,
          prompt: stillUnusable,
        });
        setProviderSendPreflightRecheckFailed(true);
        return;
      }
      const held = heldSendRef.current;
      clearProviderSendPreflight();
      const draftNow = composerRef.current?.getSendContext();
      if (!held || !draftNow || !sameDraft(draftNow, held.draft)) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: `Signed in to ${prompt.providerLabel}`,
            description: "You changed your message, so it wasn't sent.",
          }),
        );
        return;
      }
      const heldMatches =
        held.threadKey === threadKeyAtStart &&
        held.targetKey === targetKeyAtStart &&
        held.menuChoice === readSendMenuChoice();
      await onSend(undefined, heldMatches ? held.options : undefined);
    } catch {
      if (isStillCurrentRecheck()) {
        setProviderSendPreflightRecheckFailed(true);
      }
    } finally {
      if (isStillCurrentRecheck()) {
        setIsRecheckingProviderSendPreflight(false);
      }
    }
  };
  confirmProviderSignedInRef.current = () => {
    void onConfirmProviderSignedIn();
  };

  /** Rebuilds composer attachments from a queued message's stored files. */
  const loadQueuedAttachmentsForComposer = async (
    attachments: OrchestrationQueuedFollowUp["attachments"],
  ): Promise<{ restored: ComposerAttachment[]; failedCount: number }> => {
    const loaded = await Promise.all(
      attachments.map(async (attachment) => {
        try {
          const blob = await loadChatAttachmentBlob({
            environmentId,
            attachmentId: attachment.id,
          });
          const file = new File([blob], attachment.name, { type: attachment.mimeType });
          return composerAttachmentFromFile({
            id: crypto.randomUUID(),
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            file,
          });
        } catch {
          return null;
        }
      }),
    );
    const restored = loaded.filter((entry): entry is ComposerAttachment => entry !== null);
    return {
      restored,
      failedCount: attachments.length - restored.length,
    };
  };

  /**
   * Takes queued messages out of the queue and back into the message box:
   * their text after whatever is typed there, their attachments beside it. A
   * message the server sent in the meantime stays sent and is left out.
   */
  const returnQueuedFollowUpsToComposer = async (
    followUps: ReadonlyArray<OrchestrationQueuedFollowUp>,
    reason: "stop" | "edit",
  ) => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread || followUps.length === 0) return;
    const threadId = activeThread.id;
    const target = composerDraftTarget;
    const threadKeyAtStart = activeThreadKey;
    // The box holds one message for one agent. In a room, only the messages
    // for the first one's agent come back; the rest stay queued for theirs.
    // What an agent queued (a hand-off, a reply, another thread's request or
    // answer), or Threadlines wrote for the agent, is never the user's to edit.
    const usersOwn = followUps.filter(
      (followUp) =>
        !isAgentOrigin(followUp) &&
        (reason === "edit" || followUp.scheduledTaskId === undefined) &&
        followUp.afterMove !== true &&
        !isChatReadAnswerMessage(followUp.messageId),
    );
    const firstAgentId = usersOwn[0]?.participantId ?? null;
    const returning = isRoom(activeThread)
      ? usersOwn.filter((followUp) => (followUp.participantId ?? null) === firstAgentId)
      : usersOwn;
    const taken: OrchestrationQueuedFollowUp[] = [];
    for (const followUp of returning) {
      const removed = await api.orchestration
        .dispatchCommand({
          type: "thread.follow-up.unqueue",
          commandId: newCommandId(),
          threadId,
          messageId: followUp.messageId,
          createdAt: new Date().toISOString(),
        })
        .then(
          () => true,
          () => false,
        );
      if (removed) {
        taken.push(followUp);
      }
    }
    if (taken.length === 0) return;
    // In a room, the message goes back to the agent it was waiting for.
    const lastTaken = taken.at(-1);
    if (isRoom(activeThread) && lastTaken !== undefined) {
      useRoomRecipientStore
        .getState()
        .choose(scopeThreadRef(environmentId, threadId), lastTaken.participantId ?? null);
    }

    // An answer comes back in the user's words, without what was only for the agent.
    const restoredText = (followUp: OrchestrationQueuedFollowUp) => {
      const reply = queuedReplies.get(followUp.messageId);
      return reply ? questionReplyText(reply) : followUp.text;
    };
    const nextPrompt = appendRestoredFollowUpText(
      useComposerDraftStore.getState().getComposerDraft(target)?.prompt ?? "",
      taken
        .filter(
          (followUp) =>
            !(followUp.attachments.length > 0 && isAttachmentOnlyBootstrapPrompt(followUp.text)),
        )
        .map(restoredText),
    );
    setComposerDraftPrompt(
      target,
      nextPrompt,
      taken.flatMap((followUp) => pastedTextsIn(followUp.text, followUp.pastedRanges)),
    );
    if (activeThreadKeyRef.current === threadKeyAtStart) {
      promptRef.current = nextPrompt;
      composerRef.current?.resetCursorState({
        cursor: collapseExpandedComposerCursor(nextPrompt, nextPrompt.length),
        prompt: nextPrompt,
      });
    }
    const { restored, failedCount } = await loadQueuedAttachmentsForComposer(
      taken.flatMap((followUp) => followUp.attachments),
    );
    if (restored.length > 0) {
      addComposerDraftAttachments(target, restored);
      // The composer that normally saves the files may have unmounted while they loaded.
      void import("../composerDraftAttachmentSave").then(({ saveComposerDraftAttachments }) =>
        saveComposerDraftAttachments(target),
      );
    }
    if (failedCount > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title:
            failedCount === 1
              ? "An attachment couldn't be restored"
              : `${failedCount} attachments couldn't be restored`,
          description: "Attach them again before sending.",
        }),
      );
    }
  };

  const removeQueuedFollowUp = (followUp: OrchestrationQueuedFollowUp) => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread) return;
    // Losing to the server sending it first is fine: it is already sent.
    void api.orchestration
      .dispatchCommand({
        type: "thread.follow-up.unqueue",
        commandId: newCommandId(),
        threadId: activeThread.id,
        messageId: followUp.messageId,
        createdAt: new Date().toISOString(),
      })
      .catch(() => undefined);
  };

  const canSendQueuedFollowUpNow = useConnectedComputerCapability(
    environmentId,
    "sendQueuedFollowUpNow",
  );
  const canSendQueuedThreadMessageNow = useConnectedComputerCapability(
    environmentId,
    "sendQueuedThreadMessageNow",
  );
  const hasBlockingPendingUserInput = pendingUserInputs.some(isBlockingUserInput);
  const queuedSendNowBlocked =
    !activeThread ||
    !isServerThread ||
    activeEnvironmentUnavailable ||
    isConnecting ||
    isRetiredGrokThreadLocked ||
    isRevertingCheckpoint ||
    activeThread.move != null ||
    activeThread.pendingMove != null ||
    pendingApprovals.length > 0 ||
    hasBlockingPendingUserInput;

  const getQueuedFollowUpSendNowMode = useCallback(
    (followUp: OrchestrationQueuedFollowUp): QueuedFollowUpSendNowMode | null =>
      resolveQueuedFollowUpSendNowMode({
        followUp,
        supported: canSendQueuedFollowUpNow,
        threadMessagesSupported: canSendQueuedThreadMessageNow,
        blocked: queuedSendNowBlocked,
        sessionStatus: activeThread?.session?.orchestrationStatus,
        activeTurnId: activeThread?.session?.activeTurnId,
        sessionParticipantId: activeThread?.session?.participantId,
        isWorking,
        waitingOnBackgroundTasks,
        voiceActive: activeThread?.voiceActive === true,
        sideAnswerBlocksFollowUpAgent:
          activeThread !== undefined &&
          sideAnswerBlocksTurn(activeThread, followUp.participantId ?? null),
      }),
    [
      activeThread,
      canSendQueuedFollowUpNow,
      canSendQueuedThreadMessageNow,
      isWorking,
      queuedSendNowBlocked,
      waitingOnBackgroundTasks,
    ],
  );

  const sendQueuedFollowUpNow = async (
    followUp: OrchestrationQueuedFollowUp,
    mode: QueuedFollowUpSendNowMode,
  ) => {
    const api = readEnvironmentApi(environmentId);
    if (
      !api ||
      !activeThread ||
      !activeThreadKey ||
      !canSendQueuedFollowUpNow ||
      queuedSendNowBlocked ||
      sendingQueuedFollowUpIdsRef.current.has(followUp.messageId) ||
      (mode === "send" && sendingQueuedFollowUpIdsRef.current.size > 0)
    ) {
      return;
    }
    const threadId = activeThread.id;
    const threadKeyAtStart = activeThreadKey;
    const commandId = newCommandId();
    const createdAt = new Date().toISOString();
    sendingQueuedFollowUpIdsRef.current.add(followUp.messageId);
    setSendingQueuedFollowUpIds(new Set(sendingQueuedFollowUpIdsRef.current));
    if (activeThreadKeyRef.current === threadKeyAtStart) {
      void requestTimelineStickToBottom(false);
    }
    // Another thread's message stays on its own line until the turn has it.
    if (mode === "steer" && !isAgentOrigin(followUp)) {
      setSteeringMessagesById((existing) => ({
        ...existing,
        [followUp.messageId]: {
          id: followUp.messageId,
          threadKey: threadKeyAtStart,
          text: followUp.text,
          attachments: followUp.attachments,
          createdAt,
          status: "queued",
          fromQueue: true,
          sendCommandId: commandId,
          queuedEntryBeforeSend: followUp,
        },
      }));
    }
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.follow-up.send-now",
        commandId,
        threadId,
        messageId: followUp.messageId,
        createdAt,
      });
    } catch (error) {
      if (mode === "steer") {
        setSteeringMessagesById((existing) => {
          const current = existing[followUp.messageId];
          if (!current || current.sendCommandId !== commandId) {
            return existing;
          }
          const next = { ...existing };
          delete next[followUp.messageId];
          return next;
        });
      }
      const detail = error instanceof Error ? error.message : String(error);
      // Losing a race with the server sending it first is fine: it is already sent.
      if (!detail.includes("is not queued on thread")) {
        toastManager.add(
          failureNotice({
            title:
              mode === "steer" ? "Couldn't steer queued message" : "Couldn't send queued message",
            error,
          }),
        );
      }
    } finally {
      sendingQueuedFollowUpIdsRef.current.delete(followUp.messageId);
      setSendingQueuedFollowUpIds(new Set(sendingQueuedFollowUpIdsRef.current));
    }
  };

  /** Stop a side answer; one that already ended is left alone, quietly. */
  const stopSideAnswer = useCallback(
    (sideTurnId: SideTurnId) => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThread) return;
      void api.orchestration
        .dispatchCommand({
          type: "thread.side-turn.interrupt",
          commandId: newCommandId(),
          threadId: activeThread.id,
          sideTurnId,
          createdAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    },
    [activeThread, environmentId],
  );

  // Older linked servers leave scheduled messages queued on Stop. Always
  // let the server record the interrupt before taking back a pending check.
  const removeChecksAfterStop = () => {
    for (const followUp of activeThread?.queuedFollowUps ?? []) {
      if (followUp.scheduledTaskId !== undefined) removeQueuedFollowUp(followUp);
    }
  };

  const onInterrupt = async () => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread || isRetiredGrokThreadLocked) return;
    const threadId = activeThread.id;
    const turnId = activeThread.session?.activeTurnId ?? activeThread.latestTurn?.turnId ?? null;
    if (interruptInFlightTurnByThreadRef.current.get(threadId) === turnId) {
      return;
    }
    interruptInFlightTurnByThreadRef.current.set(threadId, turnId);
    // Return the user's own words. The interrupt cancels scheduled checks on the server.
    void returnQueuedFollowUpsToComposer(activeThread.queuedFollowUps ?? [], "stop");
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.turn.interrupt",
        commandId: newCommandId(),
        threadId,
        ...(turnId ? { turnId } : {}),
        createdAt: new Date().toISOString(),
      });
      removeChecksAfterStop();
      window.setTimeout(() => {
        if (interruptInFlightTurnByThreadRef.current.get(threadId) === turnId) {
          interruptInFlightTurnByThreadRef.current.delete(threadId);
        }
      }, INTERRUPT_RETRY_DELAY_MS);
    } catch (error) {
      interruptInFlightTurnByThreadRef.current.delete(threadId);
      throw error;
    }
  };

  /**
   * Stop for a thread whose turn settled but which still waits on background
   * work. There is no turn to interrupt, so this stops the session, which
   * ends the commands and agents running in it. It is the only way out when
   * the agent can't be asked to stop them (a usage limit, an error).
   */
  const stopBackgroundWork = async () => {
    if (!activeThread || isRetiredGrokThreadLocked) return;
    const threadId = activeThread.id;
    if (backgroundWorkStopInFlightRef.current.has(threadId)) return;
    backgroundWorkStopInFlightRef.current.add(threadId);
    // As with Stop on a turn, nothing queued goes out afterwards.
    void returnQueuedFollowUpsToComposer(activeThread.queuedFollowUps ?? [], "stop");
    try {
      await stopThreadSession(scopeThreadRef(environmentId, threadId));
      removeChecksAfterStop();
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't stop the background work",
          error,
        }),
      );
    } finally {
      backgroundWorkStopInFlightRef.current.delete(threadId);
    }
  };

  const [goalDispatchingThreadId, setGoalDispatchingThreadId] = useState<ThreadId | null>(null);
  const placementBusy =
    isSendBusy || (activeThread !== undefined && goalDispatchingThreadId === activeThread.id);
  // Bridges the gap between dispatching a goal mutation (set, edit, pause,
  // resume, or clear) and its authoritative state arriving through the
  // projection stream. Clears once the server goal advances (including to
  // `null` on clear), when a matching `provider.goal.failed` activity lands,
  // or after a backstop timeout so a rejected goal never sticks on screen.
  const [optimisticGoals, setOptimisticGoals] = useState<
    ReadonlyMap<
      ThreadId,
      {
        readonly goal: OrchestrationThreadGoal | null;
        readonly baselineUpdatedAt: string | null;
        readonly dispatchedAtMs: number;
        readonly commandId: string;
      }
    >
  >(new Map());
  const seenGoalFailureActivityIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const threadId = activeThread?.id;
    if (threadId === undefined) {
      return;
    }
    const entry = optimisticGoals.get(threadId);
    if (!entry) {
      return;
    }
    const failedActivity = (activeThread?.activities ?? []).findLast((activity) => {
      if (activity.kind !== "provider.goal.failed") {
        return false;
      }
      const payload =
        typeof activity.payload === "object" && activity.payload !== null
          ? (activity.payload as { commandId?: unknown; detail?: unknown })
          : null;
      if (typeof payload?.commandId === "string") {
        return payload.commandId === entry.commandId;
      }
      const createdAtMs = Date.parse(activity.createdAt);
      return Number.isFinite(createdAtMs) && createdAtMs >= entry.dispatchedAtMs - 1_000;
    });
    if (failedActivity) {
      if (!seenGoalFailureActivityIdsRef.current.has(failedActivity.id)) {
        seenGoalFailureActivityIdsRef.current.add(failedActivity.id);
        const detail =
          typeof failedActivity.payload === "object" &&
          failedActivity.payload !== null &&
          typeof (failedActivity.payload as { detail?: unknown }).detail === "string"
            ? (failedActivity.payload as { detail: string }).detail
            : undefined;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: entry.goal === null ? "Couldn't clear the goal" : "Couldn't update the goal",
            ...(detail ? { description: detail } : {}),
          }),
        );
      }
      setOptimisticGoals((current) => {
        if (current.get(threadId)?.commandId !== entry.commandId) {
          return current;
        }
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
      return;
    }

    const serverGoal = activeThread?.goal ?? null;
    const serverConfirmed =
      entry.goal === null
        ? serverGoal === null
        : serverGoal === null
          ? entry.baselineUpdatedAt !== null
          : (entry.baselineUpdatedAt === null ||
              serverGoal.updatedAt !== entry.baselineUpdatedAt) &&
            serverGoal.status === entry.goal.status &&
            serverGoal.objective === entry.goal.objective &&
            serverGoal.tokenBudget === entry.goal.tokenBudget;
    if (serverConfirmed) {
      setOptimisticGoals((current) => {
        if (current.get(threadId)?.commandId !== entry.commandId) {
          return current;
        }
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
      return;
    }

    const remainingMs = Math.max(0, entry.dispatchedAtMs + 35_000 - Date.now());
    const timeoutId = window.setTimeout(() => {
      setOptimisticGoals((current) => {
        if (current.get(threadId)?.commandId !== entry.commandId) {
          return current;
        }
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
    }, remainingMs);
    return () => window.clearTimeout(timeoutId);
  }, [activeThread?.activities, activeThread?.goal, activeThread?.id, optimisticGoals]);

  const onSetThreadGoal = useCallback(
    async (input: ComposerGoalSetInput) => {
      if (!activeThread || !activeProject) {
        return;
      }
      const api = readEnvironmentApi(environmentId);
      if (!api) {
        addComputerNotConnectedNotice({ environmentId, failure: "Couldn't update the goal" });
        return;
      }
      const threadId = activeThread.id;
      if (!isServerThread && input.objective === undefined) {
        return;
      }
      // An agent starts on an active goal at once, so a goal that is the
      // thread's first work goes like a first send: in New worktree mode the
      // server cuts the worktree before the agent can start anywhere.
      const goalNeedsWorktree = firstWorkNeedsWorktree({
        isFirstWork: !isServerThread || activeThread.messages.length === 0,
        envMode: sendEnvMode,
        worktreePath: activeThread.worktreePath,
      });
      // A first send (or another goal) already setting this thread up makes
      // it, or its worktree; the goal can go once that is done.
      const goalThreadKey = scopedThreadKey(scopeThreadRef(environmentId, threadId));
      const goalSetsThreadUp = !isServerThread || goalNeedsWorktree;
      if (
        goalSetsThreadUp &&
        (isSendBusy || isSendInFlight(goalThreadKey) || isGoalSettingUpThread(goalThreadKey))
      ) {
        return;
      }
      const currentGoal = activeThread.goal ?? null;
      // Editing/pausing/resuming an existing goal targets the agent that owns
      // it; creating a new goal targets the agent the user is addressing.
      const targetParticipantId =
        currentGoal !== null
          ? currentGoal.participantId !== undefined
            ? currentGoal.participantId
            : (activeThread.session?.participantId ?? null)
          : addressedGoalParticipantId;
      const goalCommandId = newCommandId();
      // The composer picker's selection lives in composer state until a send;
      // goals on the thread's own agent must honor it the same way the send
      // path does, or the goal's session starts on the thread's stale model.
      const goalModelSelection =
        composerRef.current?.getSendContext().selectedModelSelection ?? activeThread.modelSelection;
      const handoff = pickedHandoff.current;
      const optimisticObjective = input.objective ?? currentGoal?.objective;
      if (optimisticObjective !== undefined) {
        const nowIso = new Date().toISOString();
        const dispatchedAtMs = Date.now();
        setOptimisticGoals((current) => {
          const next = new Map(current);
          next.set(threadId, {
            baselineUpdatedAt: currentGoal?.updatedAt ?? null,
            dispatchedAtMs,
            commandId: goalCommandId,
            goal: {
              threadId,
              objective: optimisticObjective,
              // Setting a goal that stopped at its limit starts it again.
              status:
                input.status ??
                (goalEndedByLimit(currentGoal) ? "active" : (currentGoal?.status ?? "active")),
              tokenBudget:
                input.tokenBudget !== undefined
                  ? input.tokenBudget
                  : (currentGoal?.tokenBudget ?? null),
              tokensUsed: currentGoal?.tokensUsed ?? 0,
              timeUsedSeconds: currentGoal?.timeUsedSeconds ?? 0,
              createdAt: currentGoal?.createdAt ?? nowIso,
              updatedAt: nowIso,
              ...(currentGoal?.checks !== undefined ? { checks: currentGoal.checks } : {}),
              ...(currentGoal?.lastCheck !== undefined ? { lastCheck: currentGoal.lastCheck } : {}),
              participantId: targetParticipantId,
              ...(currentGoal?.providerInstanceId !== undefined
                ? { providerInstanceId: currentGoal.providerInstanceId }
                : targetParticipantId === null
                  ? { providerInstanceId: goalModelSelection.instanceId }
                  : {}),
              ...(currentGoal?.provider !== undefined
                ? { provider: currentGoal.provider }
                : addressedGoalDriver !== undefined
                  ? { provider: addressedGoalDriver }
                  : {}),
            },
          });
          return next;
        });
      }
      const dropOptimisticGoal = () =>
        setOptimisticGoals((current) => {
          if (current.get(threadId)?.commandId !== goalCommandId) {
            return current;
          }
          const next = new Map(current);
          next.delete(threadId);
          return next;
        });
      setGoalDispatchingThreadId(threadId);
      const endGoalSetup = goalSetsThreadUp ? beginGoalThreadSetup(goalThreadKey) : () => {};
      try {
        // Its worktree starts where a first send's would (see onSend).
        const goalWorktreeBase = goalNeedsWorktree
          ? (activeThreadBranch ??
            (await fetchNewWorktreeBaseBranch({
              queryClient,
              environmentId,
              cwd: activeProject.cwd,
              projectId: activeProject.id,
            })))
          : null;
        if (goalNeedsWorktree && goalWorktreeBase === null) {
          throw new Error(
            "Couldn't find a branch to start the new worktree from. Pick one below the message box.",
          );
        }
        // A goal on a draft makes its thread with it, so the session spins up
        // and the goal's work begins without waiting for a user message.
        const createThread =
          !isServerThread && input.objective !== undefined
            ? {
                projectId: activeProject.id,
                title: truncate(input.objective),
                modelSelection: goalModelSelection,
                runtimeMode,
                interactionMode: "default" as const,
                branch: goalWorktreeBase ?? activeThreadBranch,
                worktreePath: activeThread.worktreePath,
                ...existingWorktreeCreateFields({
                  thread: activeThread,
                  supported: readConnectedComputerCapability(environmentId, "worktreePickup"),
                }),
                ...draftRoomCreateFields,
                createdAt: new Date().toISOString(),
              }
            : null;
        // A computer still on an older version can't set a draft's thread
        // up with its goal: the thread is made first there, as it always
        // was, and the goal set after (no worktree is cut for it).
        const setsUpWithGoal =
          readEnvironmentDescriptor(environmentId)?.capabilities.draftGoalSetup === true;
        if (!setsUpWithGoal && createThread !== null) {
          await api.orchestration.dispatchCommand({
            type: "thread.create",
            commandId: newCommandId(),
            threadId,
            ...createThread,
          });
        }
        const bootstrap = setsUpWithGoal
          ? buildThreadStartBootstrap({
              createThread,
              worktree:
                goalWorktreeBase !== null
                  ? { projectCwd: activeProject.cwd, baseBranch: goalWorktreeBase }
                  : null,
            })
          : undefined;
        // The thread's own agent takes the composer's pick when it is saved; an
        // added agent's was saved as it was picked.
        const savesModelPick =
          isServerThread &&
          targetParticipantId === null &&
          goalSavesModelPick({
            hasGoal: currentGoal !== null,
            status: input.status,
            pickedInstanceId: goalModelSelection.instanceId,
            goalInstanceId:
              ownSessionInstanceId ??
              currentGoal?.providerInstanceId ??
              activeThread.modelSelection.instanceId,
          });
        if (savesModelPick) {
          await persistThreadSettingsForNextTurn({
            threadId,
            createdAt: new Date().toISOString(),
            modelSelection: goalModelSelection,
          });
        }
        if (bootstrap?.prepareWorktree !== undefined) {
          requestSetupTerminalReveal(goalThreadKey, new Date().toISOString());
        }
        await api.orchestration.dispatchCommand({
          type: "thread.goal.set",
          commandId: goalCommandId,
          threadId,
          ...(input.objective !== undefined ? { objective: input.objective } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
          ...(roomsEnabled && isRoom(activeThread) ? { participantId: targetParticipantId } : {}),
          ...(bootstrap !== undefined ? { bootstrap } : {}),
          createdAt: new Date().toISOString(),
        });
        if (
          savesModelPick &&
          pickedHandoff.current === handoff &&
          handoff?.to.instanceId === goalModelSelection.instanceId
        ) {
          pickedHandoff.current = null;
        }
      } catch (error) {
        dropOptimisticGoal();
        toastManager.add(
          failureNotice({
            title: "Couldn't update the goal",
            error,
          }),
        );
      } finally {
        setGoalDispatchingThreadId((current) => (current === threadId ? null : current));
        endGoalSetup();
      }
    },
    [
      activeThread,
      activeProject,
      activeThreadBranch,
      addressedGoalDriver,
      addressedGoalParticipantId,
      draftRoomCreateFields,
      environmentId,
      isSendBusy,
      isServerThread,
      ownSessionInstanceId,
      persistThreadSettingsForNextTurn,
      queryClient,
      roomsEnabled,
      runtimeMode,
      sendEnvMode,
    ],
  );

  const onClearThreadGoal = useCallback(async () => {
    // Goals only exist on server threads now that setting one materializes
    // the thread immediately. Still drop any pending optimistic goal if cleared
    // while a draft setup is in flight.
    if (!activeThread) {
      return;
    }
    const threadId = activeThread.id;
    if (!isServerThread) {
      setOptimisticGoals((current) => {
        if (!current.has(threadId)) return current;
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
      return;
    }
    const api = readEnvironmentApi(environmentId);
    if (!api) {
      addComputerNotConnectedNotice({ environmentId, failure: "Couldn't clear the goal" });
      return;
    }
    const clearCommandId = newCommandId();
    const currentGoal = activeThread.goal ?? null;
    setOptimisticGoals((current) => {
      const next = new Map(current);
      next.set(threadId, {
        baselineUpdatedAt: currentGoal?.updatedAt ?? null,
        dispatchedAtMs: Date.now(),
        commandId: clearCommandId,
        goal: null,
      });
      return next;
    });
    setGoalDispatchingThreadId(threadId);
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.goal.clear",
        commandId: clearCommandId,
        threadId,
        ...(currentGoal?.participantId !== undefined
          ? { participantId: currentGoal.participantId }
          : {}),
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      setOptimisticGoals((current) => {
        if (current.get(threadId)?.commandId !== clearCommandId) {
          return current;
        }
        const next = new Map(current);
        next.delete(threadId);
        return next;
      });
      toastManager.add(
        failureNotice({
          title: "Couldn't clear the goal",
          error,
        }),
      );
    } finally {
      setGoalDispatchingThreadId((current) => (current === threadId ? null : current));
    }
  }, [activeThread, environmentId, isServerThread]);

  const activeOptimisticGoalEntry =
    activeThread !== undefined ? optimisticGoals.get(activeThread.id) : undefined;
  const effectiveThreadGoal =
    activeOptimisticGoalEntry !== undefined
      ? activeOptimisticGoalEntry.goal
      : (activeThread?.goal ?? null);
  const canToggleGoalPause =
    effectiveThreadGoal !== null &&
    goalControls?.pause === true &&
    (effectiveThreadGoal.status === "active" ||
      effectiveThreadGoal.status === "paused" ||
      effectiveThreadGoal.status === "blocked" ||
      effectiveThreadGoal.status === "usageLimited");
  useCommandHandlers({
    "thread.goal.edit": activeThread !== undefined &&
      (canCreateGoal || goalControls !== null) && {
        title: effectiveThreadGoal !== null ? "Edit goal" : "Set goal",
        afterFocusReturns: true,
        run: () => {
          composerRef.current?.openGoalEditor("objective");
        },
      },
    "thread.goal.togglePause": canToggleGoalPause && {
      title: effectiveThreadGoal.status === "active" ? "Pause goal" : "Resume goal",
      run: () => {
        void onSetThreadGoal({
          status: effectiveThreadGoal.status === "active" ? "paused" : "active",
        });
      },
    },
    "thread.goal.clear": effectiveThreadGoal !== null &&
      isServerThread && {
        run: () => {
          const threadKeyAtStart = activeThreadKey;
          const visitSeqAtStart = threadVisitStateRef.current.seq;
          void (async () => {
            if (effectiveThreadGoal.status !== "complete") {
              const localApi = readLocalApi();
              if (localApi) {
                const confirmed = await localApi.dialogs.confirm(
                  `Clear goal "${effectiveThreadGoal.objective}"?`,
                );
                if (
                  !confirmed ||
                  activeThreadKeyRef.current !== threadKeyAtStart ||
                  threadVisitStateRef.current.seq !== visitSeqAtStart
                ) {
                  return;
                }
              }
            }
            await onClearThreadGoal();
          })();
        },
      },
  });

  const onCompactContext = useCallback(async () => {
    if (!activeThread || contextCompactDisabledReason !== null) {
      return;
    }
    const api = readEnvironmentApi(environmentId);
    if (!api) {
      addComputerNotConnectedNotice({ environmentId, failure: "Couldn't compact the context" });
      return;
    }

    const threadId = activeThread.id;
    setContextCompactDispatchingThreadId(threadId);
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.context-compact.request",
        commandId: newCommandId(),
        threadId,
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't compact the context",
          error,
        }),
      );
    } finally {
      setContextCompactDispatchingThreadId((current) => (current === threadId ? null : current));
    }
  }, [activeThread, contextCompactDisabledReason, environmentId]);

  const [usageLimitSwitchingThreadId, setUsageLimitSwitchingThreadId] = useState<ThreadId | null>(
    null,
  );
  /** Carries the stopped work on with `modelSelection`. Resolves to whether it was sent. */
  const continueAfterLimit = useCallback(
    async (
      modelSelection: ModelSelection,
      failure: `Couldn't ${string}`,
      limitSwitchFrom?: ProviderInstanceId,
    ): Promise<boolean> => {
      if (!activeThread) return false;
      const api = readEnvironmentApi(environmentId);
      if (!api) {
        addComputerNotConnectedNotice({ environmentId, failure });
        return false;
      }
      const threadId = activeThread.id;
      const messageId = newMessageId();
      const handoff = pickedHandoff.current;
      setUsageLimitSwitchingThreadId(threadId);
      try {
        const createdAt = new Date().toISOString();
        // What the message box shows now, as for any send: the user may have
        // lowered the access since the turn that stopped.
        await persistThreadSettingsForNextTurn({
          threadId,
          createdAt,
          runtimeMode,
          interactionMode,
        });
        await api.orchestration.dispatchCommand({
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId,
          message: {
            messageId,
            role: "user",
            text: CONTINUE_AT_RESET_MESSAGE,
            attachments: [],
          },
          modelSelection,
          ...(activeSessionParticipantId !== null
            ? { participantId: activeSessionParticipantId }
            : {}),
          runtimeMode,
          interactionMode,
          trigger: "accountSwitch",
          ...(limitSwitchFrom && activeSessionParticipantId === null ? { limitSwitchFrom } : {}),
          createdAt,
        });
        if (pickedHandoff.current === handoff) pickedHandoff.current = null;
        // A room turn saves the participant's selection itself. The draft and
        // the thread's saved agent belong to the thread's original agent.
        if (activeSessionParticipantId === null) {
          const ref = scopeThreadRef(activeThread.environmentId, threadId);
          // Keep a newer pick made while the limit switch was in flight.
          const current = useComposerDraftStore.getState().getComposerDraft(ref);
          if (
            !limitSwitchFrom ||
            composerDraftActiveModelSelection(current) === composerActiveModelSelection
          ) {
            setComposerDraftModelSelection(ref, modelSelection);
          }
          // Older servers still need this save.
          await persistThreadSettingsForNextTurn({
            threadId,
            createdAt,
            modelSelection,
            sentWith: messageId,
          }).catch(() => undefined);
        }
        return true;
      } catch (err) {
        toastManager.add(failureNotice({ title: failure, error: err }));
        return false;
      } finally {
        setUsageLimitSwitchingThreadId((current) => (current === threadId ? null : current));
      }
    },
    [
      activeSessionParticipantId,
      activeThread,
      composerActiveModelSelection,
      environmentId,
      interactionMode,
      persistThreadSettingsForNextTurn,
      runtimeMode,
      setComposerDraftModelSelection,
    ],
  );

  const canPickRetryAccount = ownsUsageSlot && !activeThread.latestTurn?.providerInitiated;
  const retryThreadId = activeThread?.id ?? null;
  const retryMessages = activeThread?.messages;
  const retryQueuedFollowUps = activeThread?.queuedFollowUps;
  const retryParticipants = activeThread?.participants;
  const retryHasSession = activeThread?.session != null;
  const retrySessionLastError = activeThread?.session?.lastError;
  const retrySessionOrchestrationStatus = activeThread?.session?.orchestrationStatus;
  const retrySessionParticipantId = activeThread?.session?.participantId;
  const retryLatestTurnState = activeThread ? (activeThread.latestTurn?.state ?? null) : undefined;
  const retryLatestTurnProviderInitiated = activeThread?.latestTurn?.providerInitiated;
  const failedTurnMessageId = useMemo(() => {
    if (retryThreadId === null || retryMessages === undefined || isRetiredGrokThreadLocked) {
      return null;
    }
    const failedMessageId = deriveFailedTurnRetryMessageId({
      messages: retryMessages,
      queuedMessageIds: retryQueuedFollowUps?.map((queued) => queued.messageId),
      sessionLastError: retrySessionLastError,
      latestTurnState: retryLatestTurnState,
      latestTurnProviderInitiated: retryLatestTurnProviderInitiated,
      orchestrationStatus: retrySessionOrchestrationStatus,
      hasSession: retryHasSession,
      sessionParticipantId: retrySessionParticipantId,
      participants: retryParticipants,
    });
    return failedMessageId !== null &&
      shouldOfferFailedTurnRetry({
        isServerThread,
        failedMessageId,
        orchestrationStatus: retrySessionOrchestrationStatus,
      })
      ? failedMessageId
      : null;
  }, [
    isRetiredGrokThreadLocked,
    isServerThread,
    retryHasSession,
    retryLatestTurnProviderInitiated,
    retryLatestTurnState,
    retryMessages,
    retryParticipants,
    retryQueuedFollowUps,
    retrySessionLastError,
    retrySessionOrchestrationStatus,
    retrySessionParticipantId,
    retryThreadId,
  ]);
  const onRetryFailedTurn = useCallback(async () => {
    if (!activeThread || isRetiredGrokThreadLocked) {
      return;
    }
    const api = readEnvironmentApi(environmentId);
    if (!api) {
      addComputerNotConnectedNotice({ environmentId, failure: "Couldn't retry" });
      return;
    }

    const threadId = activeThread.id;
    // Retry follows the message box, as a send does. Undefined until it is up.
    const shown = composerRef.current?.getSendContext().selectedModelSelection;
    // A catalog refresh can leave only the replacement for an alias. An unrelated
    // fallback must not turn a picked Retry into a new message on another model.
    const replacedAlias =
      shown &&
      shown.instanceId === composerActiveModelSelection?.instanceId &&
      shown.instanceId === selectedProviderEntry?.instanceId &&
      shown.model !== composerActiveModelSelection.model &&
      shown.model ===
        resolveListedModelForInstance(
          settings,
          selectedProviderEntry,
          composerActiveModelSelection.model,
        );
    // Check the model here, since a replacement can also bring a pick back
    // to the same model as the failed attempt.
    const sent = lastAttemptModel(activeThread, failedTurnMessageId);
    const currentPick =
      activeThreadKey && canPickRetryAccount
        ? currentRetryPick(
            activeThreadKey,
            composerActiveModelSelection,
            activeThread.session,
            failedTurnMessageId,
          )
        : null;
    const retryAccount =
      currentPick && (replacedAlias ? shown.model : currentPick.model) === sent.model
        ? { ...currentPick, model: sent.model }
        : null;
    const handoff = pickedHandoff.current;
    const retryingReport = activeThread.queuedFollowUps?.some((queued) => queued.putBack);
    setTurnRetryDispatchingThreadId(threadId);
    try {
      // The composer can show a fallback if the user disabled the pick in Settings.
      // Retry must not go to the account the message was sent to instead.
      const pickedAccount =
        currentPick ??
        (canPickRetryAccount && !retryingReport && shown && shown.instanceId !== sent.instanceId
          ? composerActiveModelSelection
          : null);
      if (
        pickedAccount &&
        (selectedProviderEntry?.instanceId !== pickedAccount.instanceId ||
          !selectedProviderEntry.enabled)
      ) {
        throw new Error("That account is off or missing. Pick an available account to retry.");
      }
      // The failed message can't go again as it was to another agent, or to another
      // model on another account. The work goes on there, as it does after a limit.
      // So it does when a switch never started: the chat's history is still on the
      // agent it was leaving, and an account beside the one that failed has none of it.
      if (
        shown &&
        retryAccount === null &&
        canPickRetryAccount &&
        // Retry sends a report that is waiting again, so it isn't left behind.
        !retryingReport &&
        shown.instanceId !== sent.instanceId &&
        shown.instanceId === composerActiveModelSelection?.instanceId
      ) {
        const statusOf = (id: ProviderInstanceId) =>
          providerStatuses.find((status) => status.instanceId === id);
        const target = statusOf(shown.instanceId);
        const boundInstanceId = ownSessionInstanceId ?? activeThread.modelSelection.instanceId;
        if (
          target &&
          (shown.model !== sent.model ||
            !sharesUsageHistory(statusOf(sent.instanceId), target) ||
            !sharesUsageHistory(statusOf(boundInstanceId), target))
        ) {
          await continueAfterLimit(
            shown,
            `Couldn't retry with ${selectedProviderEntry?.displayName ?? "that agent"}`,
          );
          return;
        }
      }
      // Retry can't move a chat with an active goal, for one. Repeating the message where it
      // was sent would ignore the switch the user just confirmed.
      if (
        !retryingReport &&
        shown &&
        shown.instanceId !== sent.instanceId &&
        handoff?.threadKey === activeThreadKey &&
        handoff?.to.instanceId === shown.instanceId
      ) {
        throw new Error(
          `Retry can't move this chat to ${selectedProviderEntry?.displayName ?? "that agent"}. Send a new message to go on there.`,
        );
      }
      // An older server could ignore the pick and retry on the wrong account, or refuse it.
      if (
        retryAccount &&
        !readConnectedComputerCapability(
          environmentId,
          "stoppedMessageId" in retryAccount ? "retryAccountAfterStop" : "retryAccount",
        )
      ) {
        throw new Error(
          "Update Threadlines on the computer running this chat to retry on another account.",
        );
      }
      // An older server would ignore a picked model too.
      if (
        !retryAccount &&
        activeSessionParticipantId === null &&
        shown?.instanceId === sent.instanceId &&
        shown.model !== sent.model &&
        (shown.model === composerActiveModelSelection?.model ||
          (replacedAlias && composerActiveModelSelection?.model !== sent.model)) &&
        !readConnectedComputerCapability(environmentId, "retryModel")
      ) {
        throw new Error(
          "Update Threadlines on the computer running this chat to retry on another model.",
        );
      }
      await api.orchestration.dispatchCommand({
        type: "thread.turn.retry",
        commandId: newCommandId(),
        threadId,
        ...(retryAccount ? { retryAccount } : shown ? { retryModel: shown } : {}),
        createdAt: new Date().toISOString(),
      });
      // A failed start can leave the old session in place. Retry used the repeated pick.
      if (
        !retryingReport &&
        activeSessionParticipantId === null &&
        shown?.instanceId === sent.instanceId &&
        handoff?.to.instanceId === sent.instanceId &&
        pickedHandoff.current === handoff
      ) {
        pickedHandoff.current = null;
      }
      if (activeThreadKey && currentPick) forgetRetryPick(activeThreadKey, currentPick);
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't retry",
          error,
        }),
      );
    } finally {
      setTurnRetryDispatchingThreadId((current) => (current === threadId ? null : current));
    }
  }, [
    activeSessionParticipantId,
    activeThread,
    activeThreadKey,
    canPickRetryAccount,
    composerActiveModelSelection,
    continueAfterLimit,
    environmentId,
    failedTurnMessageId,
    isRetiredGrokThreadLocked,
    ownSessionInstanceId,
    providerStatuses,
    selectedProviderEntry,
    settings,
  ]);

  const failedTurnRetryAction = useMemo(
    () =>
      failedTurnMessageId === null
        ? null
        : {
            messageId: failedTurnMessageId,
            isRetrying: turnRetryDispatchingThreadId === retryThreadId,
            onRetry: () => {
              void onRetryFailedTurn();
            },
          },
    [failedTurnMessageId, onRetryFailedTurn, retryThreadId, turnRetryDispatchingThreadId],
  );

  const threadErrorRetryAction = useMemo(() => {
    if (
      !isServerThread ||
      providerAuthReconnectPrompt !== null ||
      threadErrorUsageResetAction !== null ||
      activeTurnInProgress ||
      activeThread?.session?.orchestrationStatus === "starting" ||
      activeThread?.session?.orchestrationStatus === "running" ||
      !isRetryableThreadError({
        threadError: activeThread?.error,
        activities: threadActivities,
      })
    ) {
      return null;
    }
    return {
      isRetrying: turnRetryDispatchingThreadId === activeThread?.id,
      onRetry: () => {
        void onRetryFailedTurn();
      },
    };
  }, [
    activeThread?.error,
    activeThread?.id,
    activeThread?.session?.orchestrationStatus,
    activeTurnInProgress,
    isServerThread,
    onRetryFailedTurn,
    providerAuthReconnectPrompt,
    threadActivities,
    threadErrorUsageResetAction,
    turnRetryDispatchingThreadId,
  ]);

  // The thread's folder can vanish underneath it (an agent removing its own
  // worktree after a merge, or the user deleting it in a terminal). The hook
  // owns the detection and both ways out; this surface only renders them.
  const checkoutRecoveryView = useCheckoutRecovery({
    environmentId,
    projectId: activeProject?.id ?? null,
    threadId: activeThread?.id ?? null,
    cwd: isGeneralChatThread ? null : gitCwd,
    projectCwd: activeProject?.cwd ?? null,
    branch: activeThread?.branch ?? null,
    status: gitStatusQuery.data,
  });
  const checkoutRecovery = checkoutRecoveryView.recovery;
  const checkoutMissingNotice = useMemo(
    () =>
      checkoutRecovery
        ? buildCheckoutMissingNotice({
            recovery: checkoutRecovery,
            actions: {
              isBusy: checkoutRecoveryView.isBusy,
              onSwitchToProjectRoot: checkoutRecoveryView.onSwitchToProjectRoot,
              onRecreateWorktree: checkoutRecoveryView.onRecreateWorktree,
              onRestoreSnapshot: checkoutRecoveryView.onRestoreSnapshot,
            },
          })
        : null,
    [checkoutRecovery, checkoutRecoveryView],
  );

  const providerStatusNotice = useProviderStatusNotice({
    status: activeProviderStatus,
    environmentId: threadComputerEnvironmentId,
    activeTurnInProgress,
    signIn: composerSignInView,
    // The held-send notice already states this provider's problem with the
    // actions that fix it; a second ambient row saying it again is the
    // stacking noise the dock exists to end.
    suppressed:
      providerSendPreflight !== null &&
      providerSendPreflight.instanceId === activeProviderStatus?.instanceId,
  });
  const signInEndsNotice = useProviderSignInEndsNotice({
    status: activeProviderStatus,
    signIn: composerSignInView,
  });
  const sessionStartupNotice = useSessionStartupNotice({
    isSessionStarting,
    startedAt: activeWorkStartedAt,
    suppressed: providerStatusNoticeVisible || threadErrorNoticeVisible,
    providerStatus:
      (launchingInstanceId !== null
        ? providerStatuses.find((status) => status.instanceId === launchingInstanceId)
        : undefined) ?? activeProviderStatus,
    launching: launchingStartupNotice,
    environmentId: threadComputerEnvironmentId,
  });
  // An error the server holds is closed there too, so it stays closed through
  // later session updates, a reload and on other devices. One this screen set
  // itself only lives here.
  const activeThreadIdForError = activeThread?.id ?? null;
  const activeThreadShownError = activeThread?.error ?? null;
  const activeSessionLastError = activeThread?.session?.lastError;
  const activeSessionLastErrorAt = activeThread?.session?.lastErrorAt ?? null;
  const onDismissThreadError = useCallback(async () => {
    if (!activeThreadIdForError) return;
    const threadId = activeThreadIdForError;
    const lastError = activeSessionLastError;
    setThreadError(threadId, null);
    if (
      !isServerThread ||
      !lastError ||
      sanitizeThreadErrorMessage(lastError) !== activeThreadShownError
    ) {
      return;
    }
    const api = readEnvironmentApi(environmentId);
    if (!api) return;
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.error.dismiss",
        commandId: newCommandId(),
        threadId,
        lastError,
        lastErrorAt: activeSessionLastErrorAt,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      toastManager.add(failureNotice({ title: "Couldn't close the error", error: err }));
    }
  }, [
    activeSessionLastError,
    activeSessionLastErrorAt,
    activeThreadIdForError,
    activeThreadShownError,
    environmentId,
    isServerThread,
    setThreadError,
  ]);
  // A usage limit stopped the thread's agent: the switch that continues the
  // thread once the limit resets, and the user's other accounts of the same
  // agent that can pick the conversation up as it is.
  const activeSessionUsageLimit = activeThread?.session?.lastErrorUsageLimit ?? null;
  const continuation = usageContinuation(activeThread?.session);
  const activeSessionContinueAt = continuation?.at ?? null;
  const switchingOnLimit = continuation?.accountSwitch !== undefined;
  const usageSwitchAccounts = serverConfig?.settings.usageSwitchAccounts;
  const heldSwitchLimit = activeSessionUsageLimit?.switchAfterWork ? activeSessionUsageLimit : null;
  const [usageClock, setUsageClock] = useState(() => Date.now());
  useEffect(() => {
    if (
      !activeSessionUsageLimit ||
      switchingOnLimit ||
      (heldSwitchLimit === null && (!usageSwitchAccounts?.length || providerStatuses.length < 2))
    ) {
      return;
    }
    // A new reading could be newer than the last tick. Recheck it immediately.
    const refresh = () => setUsageClock(Date.now());
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
  }, [
    activeSessionUsageLimit,
    heldSwitchLimit,
    switchingOnLimit,
    usageSwitchAccounts,
    providerStatuses,
  ]);
  // Once the work ends, the server drops the switch if the limit has reset or
  // the user closed the notice (an older app still lets them).
  const switchAfterWork =
    Date.parse(heldSwitchLimit?.resetsAt ?? "") > usageClock &&
    activeThread?.session?.lastErrorDismissedAt == null;
  // The notice then offers Cancel in place of the Continue at reset switch.
  const cancelsSwitch = switchingOnLimit || switchAfterWork;
  const [continueAtResetSavingThreadId, setContinueAtResetSavingThreadId] =
    useState<ThreadId | null>(null);
  const onContinueAtResetChange = useCallback(
    async (enabled: boolean) => {
      if (!activeThreadIdForError || !activeSessionLastErrorAt) return;
      const api = readEnvironmentApi(environmentId);
      if (!api) {
        addComputerNotConnectedNotice({
          environmentId,
          failure: cancelsSwitch
            ? "Couldn't cancel the automatic switch"
            : "Couldn't change Continue at reset",
        });
        return;
      }
      const threadId = activeThreadIdForError;
      setContinueAtResetSavingThreadId(threadId);
      try {
        await api.orchestration.dispatchCommand({
          type: "thread.continue-at-reset.set",
          commandId: newCommandId(),
          threadId,
          lastErrorAt: activeSessionLastErrorAt,
          enabled,
          createdAt: new Date().toISOString(),
        });
      } catch (err) {
        toastManager.add(
          failureNotice({
            title: cancelsSwitch
              ? "Couldn't cancel the automatic switch"
              : enabled
                ? "Couldn't turn on Continue at reset"
                : "Couldn't turn off Continue at reset",
            error: err,
          }),
        );
      } finally {
        setContinueAtResetSavingThreadId((current) => (current === threadId ? null : current));
      }
    },
    [activeSessionLastErrorAt, activeThreadIdForError, cancelsSwitch, environmentId],
  );
  // Installing, signing in and choosing automatic accounts act on this computer only.
  const canContinueOnAnotherAgent =
    isServerThread && canPickRetryAccount && environmentId === primaryEnvironmentId;
  // An unsent switch can leave the reset on the previous account.
  const limitedAccount = activeSessionUsageLimit?.retryInstanceId ?? activeProviderInstanceId;
  let switchSetup: UsageLimitNoticeState["switchSetup"] = null;
  if (
    activeSessionUsageLimit?.resetsAt &&
    !activeSessionUsageLimit.free &&
    canContinueOnAnotherAgent &&
    !activeThread.scheduledRun &&
    limitedAccount &&
    serverConfig &&
    // With no other account, the settings have nothing to switch to.
    hasOtherSwitchLogin(providerStatuses, limitedAccount)
  ) {
    // A backup-only account can switch too. Describe the lists as they are now.
    const { usageSwitchAccounts: accounts, usageSwitchBackups: backups } = serverConfig.settings;
    const pool = usagePool({ accounts, backups }, limitedAccount);
    if (accounts.length === 0 && backups.length === 0) switchSetup = "off";
    else if (!pool.some(({ instanceId }) => instanceId === limitedAccount))
      switchSetup = "unlisted";
  }
  const threadUsageLimitNotice = useMemo<UsageLimitNoticeState | null>(
    () =>
      activeSessionUsageLimit === null || activeSessionLastErrorAt === null
        ? null
        : {
            window: activeSessionUsageLimit.window,
            resetsAt: activeSessionUsageLimit.resetsAt,
            ...(activeSessionUsageLimit.free ? { free: true } : {}),
            continueAt: activeSessionContinueAt,
            switchingOnLimit,
            switchAfterWork,
            switchSetup,
            canContinue: activeSessionUsageLimit.resetsAt !== null,
            isSaving:
              continueAtResetSavingThreadId !== null &&
              continueAtResetSavingThreadId === activeThreadIdForError,
            onContinueChange: (enabled) => void onContinueAtResetChange(enabled),
          },
    [
      activeSessionContinueAt,
      switchingOnLimit,
      switchAfterWork,
      switchSetup,
      activeSessionLastErrorAt,
      activeSessionUsageLimit,
      activeThreadIdForError,
      continueAtResetSavingThreadId,
      onContinueAtResetChange,
    ],
  );
  // Use the stopped agent's current settings, even if the composer now
  // addresses someone else. A departed agent must never fall back to the original.
  const usageLimitModel =
    activeSessionUsageLimit === null
      ? undefined
      : activeSessionParticipantId === null
        ? activeThread?.modelSelection
        : activeThread?.participants?.find(
            (agent) => agent.id === activeSessionParticipantId && agent.leftAt === null,
          )?.modelSelection;
  const usageLimitAccounts = useMemo(() => {
    if (!activeThread || !usageLimitModel || switchingOnLimit) return [];
    const sessionInstanceId =
      activeSessionParticipantId === null
        ? ownSessionInstanceId
        : activeThread.session?.providerInstanceId;
    const boundInstanceId = sessionInstanceId ?? usageLimitModel.instanceId;
    // The agent may have moved accounts or started other work since the failure.
    if (
      activeSessionParticipantId !== null &&
      (!roomsEnabled ||
        sanitizeThreadErrorMessage(activeThread.session?.lastError) !== activeThread.error ||
        usageLimitModel.instanceId !== boundInstanceId ||
        activeTurnInProgress ||
        // Replacing the runtime would stop even a service the agent left running.
        (activeThread.session?.pendingBackgroundTaskCount ?? 0) > 0 ||
        (activeThread.session?.awaitedBackgroundTaskCount ?? 0) > 0 ||
        sideAnswerBlocksTurn(activeThread, activeSessionParticipantId))
    ) {
      return [];
    }
    // A separate history needs a handoff through the model picker.
    const bound = providerStatuses.find((snapshot) => snapshot.instanceId === boundInstanceId);
    return providerStatuses.flatMap((candidate) => {
      if (
        candidate.instanceId === boundInstanceId ||
        !sharesUsageHistory(bound, candidate) ||
        providerNotReady(candidate) !== null ||
        // Backups outside the automatic pool also need to support this agent's settings.
        (activeSessionParticipantId !== null &&
          !compatibleUsageModel(candidate, usageLimitModel, activeThread.runtimeMode)) ||
        // Hide enrolled options that the server would refuse at their cap.
        (usageSwitchAccounts?.length &&
          selectUsageAccount({
            accounts: usageSwitchAccounts,
            providers: providerStatuses,
            selection: { ...usageLimitModel, instanceId: candidate.instanceId },
            runtimeMode: activeThread.runtimeMode,
            nowMs: usageClock,
            onlyCurrent: true,
          }).kind === "unavailable") ||
        // A newer reading shows it again.
        wasOutWhenLastRead(candidate, usageLimitModel.model)
      ) {
        return [];
      }
      const label =
        providerInstanceEntries.find((entry) => entry.instanceId === candidate.instanceId)
          ?.displayName ??
        candidate.displayName ??
        formatProviderDriverKindLabel(candidate.driver);
      return [{ instanceId: String(candidate.instanceId), label }];
    });
  }, [
    activeSessionParticipantId,
    activeThread,
    activeTurnInProgress,
    ownSessionInstanceId,
    providerInstanceEntries,
    providerStatuses,
    roomsEnabled,
    usageLimitModel,
    usageSwitchAccounts,
    switchingOnLimit,
    usageClock,
  ]);
  const onUsageLimitAccountSwitch = useCallback(
    async (instanceId: string) => {
      if (!usageLimitModel) return;
      await continueAfterLimit(
        { ...usageLimitModel, instanceId: ProviderInstanceId.make(instanceId) },
        "Couldn't switch accounts",
        usageLimitModel.instanceId,
      );
    },
    [continueAfterLimit, usageLimitModel],
  );
  useEffect(() => {
    if (!activeThread || activeThread.session?.participantId) return;
    // Messages still loading say nothing about what the draft should follow.
    if (activeThread.messages.length === 0) return;
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const threadKey = `${threadRef.environmentId}:${threadRef.threadId}`;
    const draft = useComposerDraftStore.getState().getComposerDraft(threadRef);
    const before = syncedAutoSwitchByThread.get(threadKey);
    const followed = followAutomaticSwitches(
      activeThread,
      composerDraftActiveModelSelection(draft),
      before,
    );
    if (!followed) return;
    if (syncedAutoSwitchByThread.size >= MAX_SYNCED_AUTO_SWITCH_THREADS) {
      const oldestKey = syncedAutoSwitchByThread.keys().next().value;
      if (oldestKey !== undefined) syncedAutoSwitchByThread.delete(oldestKey);
    }
    syncedAutoSwitchByThread.set(threadKey, followed.follows);
    if (!followed.moved) return;
    // Retry reuses the original message and its automatic switch stamp. On reload,
    // trust the saved pick even if the new session is still starting or failed to start.
    if (
      !before &&
      !followed.follows.calledOffId &&
      activeThread.latestTurn &&
      draft?.activeProvider === activeThread.modelSelection.instanceId &&
      (activeThread.session?.providerInstanceId === draft.activeProvider ||
        activeThread.session?.status === "connecting" ||
        activeThread.session?.lastError)
    ) {
      return;
    }
    // A reload also keeps an account picked for Retry, even the one the automatic switch left.
    if (
      !before &&
      currentRetryPick(
        threadKey,
        composerDraftActiveModelSelection(draft),
        activeThread.session,
        followed.follows.calledOffId ?? followed.follows.latestId ?? null,
      )
    ) {
      return;
    }
    setComposerDraftModelSelection(threadRef, followed.moved);
  }, [activeThread, setComposerDraftModelSelection]);
  const usageLimitAccountSwitch = useMemo<UsageLimitAccountSwitch | null>(
    () =>
      usageLimitAccounts.length === 0
        ? null
        : {
            accounts: usageLimitAccounts,
            isSwitching:
              usageLimitSwitchingThreadId !== null &&
              usageLimitSwitchingThreadId === activeThreadIdForError,
            onSwitch: (instanceId) => void onUsageLimitAccountSwitch(instanceId),
          },
    [
      activeThreadIdForError,
      onUsageLimitAccountSwitch,
      usageLimitAccounts,
      usageLimitSwitchingThreadId,
    ],
  );
  const threadErrorNotice = useMemo(
    () =>
      buildThreadErrorNotice({
        // A missing checkout has its own notice with actions that can actually
        // work; showing "Turn failed … Retry" beside it would only offer the
        // user the one button guaranteed to fail again.
        error:
          threadErrorNoticeVisible && (checkoutRecovery === null || checkoutRecovery.restoresOnSend)
            ? (activeThread?.error ?? null)
            : null,
        authReconnect: providerAuthReconnectPrompt,
        usageReset: threadErrorUsageResetAction,
        usageResetLink: threadErrorUsageResetLink,
        retry: threadErrorRetryAction,
        providerLabel: activeProviderLabel,
        agentLabel:
          (activeSessionParticipantId !== null
            ? roomAgentLabels?.get(roomAgentKey(activeSessionParticipantId))?.name
            : undefined) ?? formatProviderDriverKindLabel(activeProviderDriver),
        usageLimit: threadUsageLimitNotice,
        accountSwitch: usageLimitAccountSwitch,
        anotherAgent:
          activeThreadKey && canContinueOnAnotherAgent
            ? {
                onOpen: () =>
                  useSecondAgentDialogStore.getState().open(activeThreadKey, "continue"),
              }
            : null,
        planUpgradeUrl: activeProviderStatus?.planUpgradeUrl ?? null,
        signIn: composerSignInView,
        threadRef: routeThreadRef,
        onDismiss: () => void onDismissThreadError(),
      }),
    [
      activeProviderDriver,
      activeProviderLabel,
      activeProviderStatus?.planUpgradeUrl,
      activeSessionParticipantId,
      activeThread?.error,
      activeThreadKey,
      canContinueOnAnotherAgent,
      checkoutRecovery,
      composerSignInView,
      onDismissThreadError,
      providerAuthReconnectPrompt,
      roomAgentLabels,
      routeThreadRef,
      threadErrorNoticeVisible,
      threadErrorRetryAction,
      threadErrorUsageResetAction,
      threadErrorUsageResetLink,
      threadUsageLimitNotice,
      usageLimitAccountSwitch,
    ],
  );
  const noAgentReady = useNoAgentReady();
  const sendPreflightNotice = useMemo(
    () =>
      providerSendPreflight
        ? buildProviderSendPreflightNotice({
            prompt: providerSendPreflight,
            recheckFailed: providerSendPreflightRecheckFailed,
            isRechecking: isRecheckingProviderSendPreflight,
            signIn: composerSignInView,
            offerSetup: noAgentReady,
            onConfirmSignedIn: () => confirmProviderSignedInRef.current(),
            onDismiss: clearProviderSendPreflight,
          })
        : null,
    [
      clearProviderSendPreflight,
      composerSignInView,
      isRecheckingProviderSendPreflight,
      noAgentReady,
      providerSendPreflight,
      providerSendPreflightRecheckFailed,
    ],
  );
  // A thread whose account was removed continues on whichever instance the
  // composer falls back to; say so before the next message goes out, since
  // that instance only gets a recap of the conversation.
  const removedAccountNotice = useMemo<ComposerNotice | null>(() => {
    if (!activeThread || !threadHasStarted(activeThread) || providerStatuses.length === 0) {
      return null;
    }
    const boundInstanceId = ownSessionInstanceId ?? activeThread.modelSelection.instanceId;
    if (providerStatuses.some((snapshot) => snapshot.instanceId === boundInstanceId)) return null;
    return {
      id: `removed-instance:${String(boundInstanceId)}`,
      severity: "info",
      // An extra account, or a community agent that was removed.
      lead: isAcpRegistryInstanceId(String(boundInstanceId))
        ? "The agent this chat used was removed."
        : "The account this chat used was removed.",
      detail:
        "Your next message continues it on the agent picked below, which picks up from a recap of the conversation.",
    };
  }, [activeThread, ownSessionInstanceId, providerStatuses]);
  // An assistant's or outside agent's work reached this thread: the agents
  // it reached keep read-only Threadlines tools until they start fresh. A
  // room names them; a thread with only its own agent says "this agent".
  const outsideWorkAgentName = useMemo(
    () =>
      roomAgentLabels === null
        ? null
        : (participantId: ThreadParticipantId | null) =>
            roomAgentLabels.get(roomAgentKey(participantId))?.name ?? "this agent",
    [roomAgentLabels],
  );
  const outsideWorkNotice = useOutsideWorkNotice({
    thread: activeThread,
    agentName: outsideWorkAgentName,
  });
  // A queued move that ended without starting says why until dismissed.
  const moveNotStartedNotice = useMoveNotStartedNotice({ thread: activeThread });
  // Pull request switches that were on before the move arrive off: Turn on.
  const movedSwitchesNotice = useMovedPullRequestSwitchesNotice({ thread: activeThread });
  // While a reply in chat answers the questions, the box says so, with the
  // way back to the card.
  const replyInChatNotice = useMemo<ComposerNotice | null>(
    () =>
      replyingInChatTo === null
        ? null
        : {
            id: `reply-in-chat:${replyingInChatTo.requestId}`,
            severity: "info",
            lead: "Replying in chat",
            detail: "Your next message answers the questions. Text only.",
            actions: (
              <Button
                size="xs"
                variant="ghost"
                className="h-6 px-1.5"
                onClick={() => setReplyInChat(null)}
              >
                Back to questions
              </Button>
            ),
          },
    [replyingInChatTo],
  );
  const composerNotices = useMemo(
    () =>
      selectComposerNotices([
        replyInChatNotice,
        checkoutMissingNotice,
        threadErrorNotice,
        sendPreflightNotice,
        providerStatusNotice,
        signInEndsNotice,
        sessionStartupNotice,
        removedAccountNotice,
        outsideWorkNotice,
        moveNotStartedNotice,
        movedSwitchesNotice,
        ...infrastructureComposerNotices,
      ]),
    [
      checkoutMissingNotice,
      infrastructureComposerNotices,
      moveNotStartedNotice,
      movedSwitchesNotice,
      outsideWorkNotice,
      providerStatusNotice,
      removedAccountNotice,
      replyInChatNotice,
      sendPreflightNotice,
      sessionStartupNotice,
      signInEndsNotice,
      threadErrorNotice,
    ],
  );

  // An answered approval stays on screen until its agent closes it. Its buttons
  // stay off until then, or until the agent refuses the answer, so a second
  // click can't answer it again. By request: the refusals there were before.
  const answeredApprovalsRef = useRef(new Map<ApprovalRequestId, number>());
  const threadActivitiesRef = useRef(threadActivities);
  threadActivitiesRef.current = threadActivities;
  useEffect(() => {
    const answered = answeredApprovalsRef.current;
    for (const [requestId, failuresBefore] of answered) {
      const isWaiting =
        pendingApprovals.some((approval) => approval.requestId === requestId) &&
        countApprovalAnswerFailures(threadActivities, requestId) === failuresBefore;
      if (isWaiting) continue;
      answered.delete(requestId);
      setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
    }
  }, [pendingApprovals, threadActivities]);

  const onRespondToApproval = useCallback(
    async (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThreadId) return;

      answeredApprovalsRef.current.set(
        requestId,
        countApprovalAnswerFailures(threadActivitiesRef.current, requestId),
      );
      setRespondingRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      await api.orchestration
        .dispatchCommand({
          type: "thread.approval.respond",
          commandId: newCommandId(),
          threadId: activeThreadId,
          requestId,
          decision,
          createdAt: new Date().toISOString(),
        })
        .catch((err: unknown) => {
          setThreadError(
            activeThreadId,
            err instanceof Error ? err.message : "Failed to submit approval decision.",
          );
          answeredApprovalsRef.current.delete(requestId);
          setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
        });
    },
    [activeThreadId, environmentId, setThreadError],
  );

  // Chat replies sent from here, by the command that sent each. The server
  // names that command in the failure it records when the agent refuses a
  // reply (its question was answered elsewhere first), so only a reply this
  // device sent, and only the attempt that failed, comes back to the box.
  const sentChatRepliesRef = useRef(
    new Map<string, { text: string; pastes: ReadonlyArray<string>; failed: boolean }>(),
  );
  useEffect(() => {
    const sent = sentChatRepliesRef.current;
    if (sent.size === 0) return;
    for (const activity of threadActivities) {
      if (activity.kind !== "provider.user-input.respond.failed") continue;
      const commandId = (activity.payload as { commandId?: unknown } | null)?.commandId;
      const entry = typeof commandId === "string" ? sent.get(commandId) : undefined;
      if (commandId === undefined || entry === undefined || entry.failed) continue;
      if (promptRef.current.trim() === entry.text) {
        // Refused before the send even returned: the reply is still in the
        // box, and the send leaves it there.
        entry.failed = true;
        continue;
      }
      sent.delete(commandId as string);
      const nextPrompt = appendRestoredFollowUpText(promptRef.current, [entry.text]);
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt, entry.pastes);
      composerRef.current?.resetCursorState({
        cursor: collapseExpandedComposerCursor(nextPrompt, nextPrompt.length),
        prompt: nextPrompt,
      });
    }
  }, [
    composerDraftTarget,
    composerRef,
    sentChatRepliesRef,
    setComposerDraftPrompt,
    threadActivities,
  ]);

  /** Sends a response; true once the server took it, so a reply's draft can go. */
  const onRespondToUserInput = useCallback(
    async (
      requestId: ApprovalRequestId,
      answers: Record<string, unknown>,
      leftUnanswered?: {
        readonly unanswered: UserInputUnanswered;
        readonly reply?: UserInputChatReply;
        /** The command id to send it under, known before it goes. */
        readonly commandId?: ReturnType<typeof newCommandId>;
      },
    ): Promise<boolean> => {
      const api = readEnvironmentApi(environmentId);
      if (!api || !activeThreadId) return false;

      setRespondingUserInputRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      const sent = await api.orchestration
        .dispatchCommand({
          type: "thread.user-input.respond",
          commandId: leftUnanswered?.commandId ?? newCommandId(),
          threadId: activeThreadId,
          requestId,
          answers,
          ...(leftUnanswered !== undefined && Object.keys(leftUnanswered.unanswered).length > 0
            ? { unanswered: leftUnanswered.unanswered }
            : {}),
          ...(leftUnanswered?.reply !== undefined ? { reply: leftUnanswered.reply } : {}),
          createdAt: new Date().toISOString(),
        })
        .then(
          () => true,
          (err: unknown) => {
            setThreadError(
              activeThreadId,
              err instanceof Error ? err.message : "Failed to submit user input.",
            );
            return false;
          },
        );
      setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
      return sent;
    },
    [activeThreadId, environmentId, setThreadError],
  );

  const onSelectActivePendingUserInputOption = useCallback(
    (questionId: string, optionLabel: string) => {
      const question = activePendingUserInput?.questions.find((entry) => entry.id === questionId);
      if (!question) return;
      editPendingAnswer(questionId, (previous) =>
        togglePendingUserInputOptionSelection(question, previous, optionLabel),
      );
    },
    [activePendingUserInput, editPendingAnswer],
  );

  const onChangeActivePendingUserInputCustomAnswer = useCallback(
    (questionId: string, value: string) => {
      if (!activePendingUserInput) return;
      editPendingAnswer(
        questionId,
        (previous) => setPendingUserInputCustomAnswer(previous, value),
        true,
      );
    },
    [activePendingUserInput, editPendingAnswer],
  );

  const onAdvanceActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput || activePendingUserInput.elicitation || !activePendingProgress) {
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      if (activePendingResponse) {
        void onRespondToUserInput(activePendingUserInput.requestId, activePendingResponse.answers, {
          unanswered: activePendingResponse.unanswered,
        });
      }
      return;
    }
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  }, [
    activePendingProgress,
    activePendingResponse,
    activePendingUserInput,
    onRespondToUserInput,
    setActivePendingUserInputQuestionIndex,
  ]);

  // Skip the question on screen: the next one comes up, or the last sends
  // the answers given so far with the skipped ones marked.
  const onSkipActivePendingUserInput = useCallback(() => {
    const question = activePendingProgress?.activeQuestion;
    if (!activePendingUserInput || !activePendingProgress || !question) return;
    const drafts = {
      ...activePendingDraftAnswers,
      [question.id]: SKIPPED_PENDING_USER_INPUT_DRAFT,
    };
    editPendingAnswer(question.id, () => SKIPPED_PENDING_USER_INPUT_DRAFT);
    if (!activePendingProgress.isLastQuestion) {
      setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
      return;
    }
    const response = buildPendingUserInputResponse(activePendingUserInput.questions, drafts);
    if (response) {
      void onRespondToUserInput(activePendingUserInput.requestId, response.answers, {
        unanswered: response.unanswered,
      });
    } else {
      // An earlier question still waits: go back to it.
      const firstOpen = activePendingUserInput.questions.findIndex(
        (entry) => buildPendingUserInputResponse([entry], drafts) === null,
      );
      if (firstOpen >= 0) setActivePendingUserInputQuestionIndex(firstOpen);
    }
  }, [
    activePendingDraftAnswers,
    activePendingProgress,
    activePendingUserInput,
    editPendingAnswer,
    onRespondToUserInput,
    setActivePendingUserInputQuestionIndex,
  ]);

  // Close dismisses the whole card, including drafts on previously visited questions.
  const onCloseActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput) return;
    const response = buildPendingUserInputResponse(
      activePendingUserInput.questions,
      EMPTY_PENDING_USER_INPUT_ANSWERS,
      "dismissed",
    );
    if (!response) return;
    void onRespondToUserInput(activePendingUserInput.requestId, response.answers, {
      unanswered: response.unanswered,
    });
  }, [activePendingUserInput, onRespondToUserInput]);

  const onReplyInChatToActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput || activeThreadKey === null) return;
    setReplyInChat({ threadKey: activeThreadKey, requestId: activePendingUserInput.requestId });
    composerRef.current?.focusAtEnd();
  }, [activePendingUserInput, activeThreadKey]);

  const onPreviousActivePendingUserInputQuestion = useCallback(() => {
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  }, [activePendingProgress, setActivePendingUserInputQuestionIndex]);

  const onSubmitPlanFollowUp = useCallback(
    async ({
      text,
      interactionMode: nextInteractionMode,
      composer,
    }: {
      text: string;
      interactionMode: "default" | "plan";
      /** Set only when the user wrote the text. See MessageComposer. */
      composer?: MessageComposer;
    }) => {
      const api = readEnvironmentApi(environmentId);
      const threadRefForSend = activeThread
        ? scopeThreadRef(activeThread.environmentId, activeThread.id)
        : null;
      const threadKeyForSend = threadRefForSend ? scopedThreadKey(threadRefForSend) : null;
      if (
        !api ||
        !activeThread ||
        !threadRefForSend ||
        !threadKeyForSend ||
        !isServerThread ||
        isRetiredGrokThreadLocked ||
        isSendBusy ||
        isConnecting ||
        isSendInFlight(threadKeyForSend)
      ) {
        return;
      }

      const trimmed = text.trim();
      if (!trimmed) {
        return;
      }

      const sendCtx = composerRef.current?.getSendContext();
      if (!sendCtx) {
        return;
      }
      const { selectedModel: ctxSelectedModel, selectedModelSelection: ctxSelectedModelSelection } =
        sendCtx;
      // In a room, plan feedback and implementation go where a typed message
      // would: usually the agent that wrote the plan, since it worked last.
      const roomSend = resolveRoomSend({
        enabled: roomsEnabled,
        thread: activeThread,
        threadRef: threadRefForSend,
        isUnavailableInstanceId: isUnavailableRoomInstanceId,
        ownModelSelection: ctxSelectedModelSelection,
      });
      const roomRecipientId = roomSend.recipient?.id ?? null;
      const handoff = pickedHandoff.current;

      const threadIdForSend = activeThread.id;
      const messageIdForSend = newMessageId();
      const messageCreatedAt = new Date().toISOString();
      const outgoingMessageText = formatOutgoingPrompt(trimmed);

      beginSendInFlight(threadKeyForSend);
      const sendId = beginLocalDispatch();
      setThreadError(threadIdForSend, null);

      const optimisticMessage: ChatMessage = {
        id: messageIdForSend,
        role: "user",
        text: outgoingMessageText,
        ...(roomRecipientId !== null ? { participantId: roomRecipientId } : {}),
        createdAt: messageCreatedAt,
        streaming: false,
      };
      try {
        // Scroll to the current end *before* adding the optimistic message.
        if (activeThreadKeyRef.current === threadKeyForSend) {
          await requestTimelineStickToBottom(false);
        }
        addOptimisticThreadMessage(threadRefForSend, optimisticMessage);

        await persistThreadSettingsForNextTurn({
          threadId: threadIdForSend,
          createdAt: messageCreatedAt,
          runtimeMode,
          interactionMode: nextInteractionMode,
        });

        // Keep the mode toggle and plan-follow-up banner in sync immediately
        // while the same-thread implementation turn is starting.
        setComposerDraftInteractionMode(threadRefForSend, nextInteractionMode);

        await api.orchestration.dispatchCommand({
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            attachments: [],
          },
          modelSelection: roomSend.modelSelection ?? ctxSelectedModelSelection,
          ...(roomRecipientId !== null ? { participantId: roomRecipientId } : {}),
          titleSeed: activeThread.title,
          runtimeMode,
          interactionMode: nextInteractionMode,
          ...(composer ? { composer } : {}),
          ...(nextInteractionMode === "default" && activeProposedPlan
            ? {
                sourceProposedPlan: {
                  threadId: activeThread.id,
                  planId: activeProposedPlan.id,
                },
              }
            : {}),
          createdAt: messageCreatedAt,
        });
        if (pickedHandoff.current === handoff) pickedHandoff.current = null;
        markLocalDispatchAccepted(threadRefForSend, sendId);
        if (roomSend.active) {
          const store = useRoomRecipientStore.getState();
          store.choose(threadRefForSend, roomRecipientId);
          if (roomRecipientId !== null) {
            store.setAgentOptions(threadRefForSend, roomRecipientId, undefined);
          }
        }
        // A turn for an added agent says nothing about the thread's own model.
        if (ctxSelectedModel && roomRecipientId === null) {
          await persistThreadSettingsForNextTurn({
            threadId: threadIdForSend,
            createdAt: messageCreatedAt,
            modelSelection: ctxSelectedModelSelection,
            sentWith: messageIdForSend,
          });
        }
      } catch (err) {
        removeOptimisticThreadMessages(threadRefForSend, new Set([messageIdForSend]));
        revokeUserMessagePreviewUrls(optimisticMessage);
        setThreadError(
          threadIdForSend,
          err instanceof Error ? err.message : "Failed to send plan follow-up.",
        );
        resetLocalDispatch(sendId);
      } finally {
        endSendInFlight(threadKeyForSend);
      }
    },
    [
      activeThread,
      activeProposedPlan,
      addOptimisticThreadMessage,
      beginLocalDispatch,
      beginSendInFlight,
      endSendInFlight,
      isConnecting,
      isRetiredGrokThreadLocked,
      isSendBusy,
      isSendInFlight,
      isServerThread,
      isUnavailableRoomInstanceId,
      markLocalDispatchAccepted,
      persistThreadSettingsForNextTurn,
      resetLocalDispatch,
      removeOptimisticThreadMessages,
      runtimeMode,
      setComposerDraftInteractionMode,
      setThreadError,
      environmentId,
      roomsEnabled,
    ],
  );

  const buildForkModelSelection = useCallback(
    (
      instanceId: ProviderInstanceId,
      model: string,
      options: ModelSelection["options"] | undefined = undefined,
    ): ModelSelection | null => {
      const entry = providerInstanceEntries.find(
        (candidate) => candidate.instanceId === instanceId,
      );
      if (!entry || !entry.enabled || !entry.isAvailable) {
        return null;
      }
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        return null;
      }
      const normalizedModel = normalizeModelSlug(resolvedModel, entry.driverKind) ?? resolvedModel;
      const providerState = getComposerProviderState({
        provider: entry.driverKind,
        model: normalizedModel,
        models: entry.models,
        prompt: "",
        modelOptions: options,
      });
      return createModelSelection(
        instanceId,
        normalizedModel,
        providerState.modelOptionsForDispatch,
      );
    },
    [providerInstanceEntries, providerStatuses, settings],
  );

  const resolveInitialForkModelSelection = useCallback((): ModelSelection => {
    if (isRetiredGrokThread && retiredGrokHandoffOptions.preferredEntry) {
      const preferred = retiredGrokHandoffOptions.preferredEntry;
      const resolved = buildForkModelSelection(
        preferred.instanceId,
        preferred.models[0]?.slug ?? DEFAULT_MODEL,
      );
      if (resolved) {
        return resolved;
      }
    }
    const sendCtx = composerRef.current?.getSendContext();
    if (sendCtx && !isUnavailableRoomInstanceId(sendCtx.selectedModelSelection.instanceId)) {
      return sendCtx.selectedModelSelection;
    }
    const persistedSelection = activeThread?.modelSelection ?? null;
    if (persistedSelection && !isUnavailableRoomInstanceId(persistedSelection.instanceId)) {
      const resolved = buildForkModelSelection(
        persistedSelection.instanceId,
        persistedSelection.model,
        persistedSelection.options,
      );
      if (resolved) {
        return resolved;
      }
    }
    const fallbackEntry =
      retiredGrokHandoffOptions.preferredEntry ??
      providerInstanceEntries.find((entry) => entry.enabled && entry.isAvailable) ??
      providerInstanceEntries[0];
    if (fallbackEntry) {
      const resolved = buildForkModelSelection(
        fallbackEntry.instanceId,
        fallbackEntry.models[0]?.slug ?? DEFAULT_MODEL,
      );
      if (resolved) {
        return resolved;
      }
    }
    return createModelSelection(defaultInstanceIdForDriver(CODEX_PROVIDER_DRIVER), DEFAULT_MODEL);
  }, [
    activeThread?.modelSelection,
    buildForkModelSelection,
    isRetiredGrokThread,
    isUnavailableRoomInstanceId,
    providerInstanceEntries,
    retiredGrokHandoffOptions.preferredEntry,
  ]);

  const onContinueMessageInNewThread = useCallback(
    (messageId: MessageId) => {
      const sourceThreadRef = activeThread
        ? scopeThreadRef(activeThread.environmentId, activeThread.id)
        : null;
      const sourceThreadKey = sourceThreadRef ? scopedThreadKey(sourceThreadRef) : null;
      if (
        !activeThread ||
        !sourceThreadRef ||
        !sourceThreadKey ||
        !isServerThread ||
        isWorking ||
        isSendBusy ||
        isConnecting ||
        activeEnvironmentUnavailable ||
        isSendInFlight(sourceThreadKey)
      ) {
        return;
      }

      const storedMessage = activeThread.messages.find((message) => message.id === messageId);
      if (!storedMessage) {
        return;
      }
      // An answer to an agent's questions reads as the chat shows it, without
      // the words written for the agent.
      const reply = timelineEntriesRef.current.flatMap((entry) =>
        entry.kind === "message" && entry.message.id === messageId && entry.message.questionReply
          ? [entry.message.questionReply]
          : [],
      )[0];
      const selectedMessage = reply
        ? { ...storedMessage, text: questionReplyText(reply) }
        : storedMessage;

      const editsUserPrompt = selectedMessage.role === "user";
      const displayedUserMessage = editsUserPrompt
        ? deriveDisplayedUserMessageState(selectedMessage.text, {
            hasAttachments: (selectedMessage.attachments?.length ?? 0) > 0,
          })
        : null;
      const editableInstruction =
        displayedUserMessage?.visibleText ?? DEFAULT_FORK_THREAD_INSTRUCTION;
      const preservedInstructionSuffix =
        editsUserPrompt && displayedUserMessage && displayedUserMessage.copyText.length > 0
          ? displayedUserMessage.copyText.slice(editableInstruction.length)
          : "";

      setForkDialogState({
        threadRef: sourceThreadRef,
        sourceMessageId: selectedMessage.id,
        sourceMessageRole: selectedMessage.role,
        sourceMessageText: buildForkSourceExcerpt(selectedMessage),
        sourceAttachmentCount: selectedMessage.attachments?.length ?? 0,
        instruction: editableInstruction,
        preservedInstructionSuffix,
        // A message from before the server kept those has at least its
        // attached blocks after the user's words.
        instructionPastes:
          storedMessage.pastedRanges !== undefined
            ? pastedTextsIn(storedMessage.text, storedMessage.pastedRanges)
            : [preservedInstructionSuffix],
        replacementAttachments: editsUserPrompt ? (selectedMessage.attachments ?? []) : [],
        replacementSkills: editsUserPrompt ? (selectedMessage.skills ?? []) : [],
        modelSelection: resolveInitialForkModelSelection(),
      });
    },
    [
      activeEnvironmentUnavailable,
      activeThread,
      isConnecting,
      isSendBusy,
      isSendInFlight,
      isServerThread,
      isWorking,
      resolveInitialForkModelSelection,
    ],
  );

  const onContinueInProject = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      const sourceThreadRef = activeThread
        ? scopeThreadRef(activeThread.environmentId, activeThread.id)
        : null;
      const sourceThreadKey = sourceThreadRef ? scopedThreadKey(sourceThreadRef) : null;
      if (
        !activeThread ||
        !sourceThreadRef ||
        !sourceThreadKey ||
        !isServerThread ||
        activeTurnInProgress ||
        isSendBusy ||
        isConnecting ||
        activeEnvironmentUnavailable ||
        isSendInFlight(sourceThreadKey)
      ) {
        return;
      }
      const lastMessage = activeThread.messages.at(-1);
      if (!lastMessage) {
        return;
      }
      const visitSeqAtStart = threadVisitStateRef.current.seq;
      const openForkForTarget = (targetProject: {
        readonly id: ProjectId;
        readonly name: string;
      }) => {
        if (
          activeThreadKeyRef.current !== sourceThreadKey ||
          threadVisitStateRef.current.seq !== visitSeqAtStart
        ) {
          return;
        }
        setForkDialogState({
          threadRef: sourceThreadRef,
          sourceMessageId: lastMessage.id,
          sourceMessageRole: forkSourceRole(lastMessage),
          sourceMessageText: buildForkSourceExcerpt(lastMessage),
          sourceAttachmentCount: lastMessage.attachments?.length ?? 0,
          instruction: DEFAULT_CONTINUE_IN_PROJECT_INSTRUCTION,
          preservedInstructionSuffix: "",
          instructionPastes: [],
          replacementAttachments: [],
          replacementSkills: [],
          modelSelection: resolveInitialForkModelSelection(),
          targetProject: { projectId: targetProject.id, name: targetProject.name },
        });
      };
      const openNewProjectForContinue = (returnFocus: HTMLElement | null) => {
        openAddProject({
          initialStep: "create",
          selection: {
            environmentId: activeThread.environmentId,
            onProjectSelected: (selected, details) => {
              const created = selectWorkspaceProjectsAcrossEnvironments(useStore.getState()).find(
                (project) =>
                  project.environmentId === selected.environmentId &&
                  project.id === selected.projectId,
              );
              openForkForTarget({
                id: selected.projectId,
                name: created?.name ?? details?.title ?? "New project",
              });
            },
          },
          ...(returnFocus ? { returnFocus } : {}),
        });
      };

      const candidateProjects = selectWorkspaceProjectsAcrossEnvironments(
        useStore.getState(),
      ).filter((project) => project.environmentId === activeThread.environmentId);
      if (candidateProjects.length === 0) {
        openNewProjectForContinue(event.currentTarget);
        return;
      }
      const api = readLocalApi();
      if (!api) {
        return;
      }
      const CONTINUE_IN_NEW_PROJECT_ID = "__continue-in-new-project__";
      const position = { x: event.clientX, y: event.clientY };
      const opener = event.currentTarget;
      void (async () => {
        const clicked = await api.contextMenu.show(
          [
            ...sortByName(candidateProjects).map((project) => ({
              id: String(project.id),
              label: project.name,
            })),
            {
              id: CONTINUE_IN_NEW_PROJECT_ID,
              label: "New project…",
              separatorBefore: true,
            },
          ],
          position,
        );
        if (!clicked) {
          return;
        }
        if (clicked === CONTINUE_IN_NEW_PROJECT_ID) {
          openNewProjectForContinue(opener);
          return;
        }
        const targetProject = candidateProjects.find((project) => String(project.id) === clicked);
        if (!targetProject) {
          return;
        }
        openForkForTarget(targetProject);
      })();
    },
    [
      activeEnvironmentUnavailable,
      activeThread,
      activeTurnInProgress,
      isConnecting,
      isSendBusy,
      isSendInFlight,
      isServerThread,
      resolveInitialForkModelSelection,
    ],
  );

  // Moving to a linked computer. From the
  // move's start the thread is frozen here: its notice is the dock's only
  // one, and a move that can't go on offers a fork to keep working here.
  const resolveComputerLabel = useComputerLabel();
  const activeThreadComputerLabel = resolveComputerLabel(environmentId, environmentId);
  const continueHereAsNewThread = useCallback(() => {
    const lastMessage = activeThread?.messages.at(-1);
    if (lastMessage) onContinueMessageInNewThread(lastMessage.id);
  }, [activeThread?.messages, onContinueMessageInNewThread]);
  const threadMoveNotice = useThreadMoveNotice({
    thread: activeThread,
    computerLabel: activeThreadComputerLabel,
    onContinueHere: continueHereAsNewThread,
  });
  // A move that waits for the thread to be free (Part 3b) leads the dock: it
  // is why nothing new can be sent. A reply to questions, which can still
  // go, keeps its own notice in front.
  const pendingMoveNotice = usePendingMoveNotice({
    thread: activeThread,
    computerLabel: activeThreadComputerLabel,
  });
  const onBeginRetiredGrokHandoff = useCallback(
    (entry: ProviderInstanceEntry) => {
      if (!activeThread || !routeThreadKey) return;
      const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
      const resolvedModel =
        resolveAppModelSelectionForInstance(entry.instanceId, settings, providerStatuses, null) ??
        entry.models[0]?.slug ??
        DEFAULT_MODEL;
      setComposerDraftModelSelection(
        threadRef,
        createModelSelection(entry.instanceId, resolvedModel),
      );
      useRoomRecipientStore.getState().choose(threadRef, null);
      setRetiredGrokHandoffTargetByThreadKey((prev) => ({
        ...prev,
        [routeThreadKey]: entry.instanceId,
      }));
      scheduleComposerFocus();
    },
    [
      activeThread,
      providerStatuses,
      routeThreadKey,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      settings,
    ],
  );
  const onKeepRetiredGrokReadOnly = useCallback(() => {
    if (!routeThreadKey) return;
    setRetiredGrokHandoffTargetByThreadKey((prev) => {
      if (!(routeThreadKey in prev)) return prev;
      const { [routeThreadKey]: _removed, ...rest } = prev;
      return rest;
    });
  }, [routeThreadKey]);
  const retiredGrokNotice = useMemo(
    () =>
      isRetiredGrokThreadLocked
        ? buildRetiredGrokLockedNotice({
            options: retiredGrokHandoffOptions,
            canContinueInNewThread: (activeThread?.messages.length ?? 0) > 0,
            providerSettingsShown:
              threadComputerEnvironmentId === null ||
              isAppBackendEnvironment(threadComputerEnvironmentId),
            onContinueInPlace: onBeginRetiredGrokHandoff,
            onContinueInNewThread: continueHereAsNewThread,
          })
        : isRetiredGrokThread && retiredGrokHandoffTarget !== null
          ? buildRetiredGrokUnlockedNotice({
              targetLabel: selectedProviderEntry?.displayName ?? "your selected agent",
              onKeepReadOnly: onKeepRetiredGrokReadOnly,
            })
          : null,
    [
      activeThread?.messages.length,
      continueHereAsNewThread,
      isRetiredGrokThread,
      isRetiredGrokThreadLocked,
      onBeginRetiredGrokHandoff,
      onKeepRetiredGrokReadOnly,
      retiredGrokHandoffOptions,
      retiredGrokHandoffTarget,
      selectedProviderEntry?.displayName,
      threadComputerEnvironmentId,
    ],
  );
  const dockedComposerNotices = useMemo(
    () =>
      threadMoveNotice
        ? [threadMoveNotice]
        : retiredGrokNotice && isRetiredGrokThreadLocked
          ? [retiredGrokNotice]
          : pendingMoveNotice === null
            ? retiredGrokNotice
              ? [retiredGrokNotice, ...composerNotices]
              : composerNotices
            : replyingInChatTo !== null
              ? [...composerNotices, pendingMoveNotice]
              : [pendingMoveNotice, ...composerNotices],
    [
      composerNotices,
      isRetiredGrokThreadLocked,
      pendingMoveNotice,
      replyingInChatTo,
      retiredGrokNotice,
      threadMoveNotice,
    ],
  );

  const updateForkDialogInstruction = useCallback((instruction: string) => {
    setForkDialogState((current) => (current ? { ...current, instruction } : current));
  }, []);

  const updateForkDialogModel = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      const modelSelection = buildForkModelSelection(instanceId, model);
      if (!modelSelection) {
        return;
      }
      setForkDialogState((current) => (current ? { ...current, modelSelection } : current));
    },
    [buildForkModelSelection],
  );

  const confirmForkThread = useCallback(async () => {
    const state = forkDialogState;
    if (!state) return;
    const sourceThreadRef = state.threadRef;
    const sourceThreadKey = scopedThreadKey(sourceThreadRef);
    if (activeThreadKeyRef.current !== sourceThreadKey) {
      setForkDialogState((current) => (current === state ? null : current));
      return;
    }
    const api = readEnvironmentApi(sourceThreadRef.environmentId);
    if (
      !api ||
      !activeThread ||
      !isServerThread ||
      phase === "running" ||
      isSendBusy ||
      isConnecting ||
      activeEnvironmentUnavailable ||
      isSendInFlight(sourceThreadKey)
    ) {
      return;
    }
    const visibleInstruction = formatOutgoingPrompt(state.instruction);
    const preservedSuffix = state.preservedInstructionSuffix.trimStart();
    const instruction =
      preservedSuffix.length > 0
        ? visibleInstruction.length > 0
          ? `${visibleInstruction}\n\n${preservedSuffix}`
          : preservedSuffix
        : visibleInstruction;
    const editsUserPrompt = state.sourceMessageRole === "user" && !state.targetProject;
    const hasSendableForkMessage =
      visibleInstruction.length > 0 ||
      (editsUserPrompt && (preservedSuffix.length > 0 || state.replacementAttachments.length > 0));
    if (!hasSendableForkMessage) {
      return;
    }
    if (!activeThread.messages.some((message) => message.id === state.sourceMessageId)) {
      setForkDialogState(null);
      return;
    }

    const createdAt = new Date().toISOString();
    const nextThreadId = newThreadId();
    const pastedRanges = findPastedRanges(instruction, state.instructionPastes);

    beginSendInFlight(sourceThreadKey);
    const sendId = beginLocalDispatch();
    setForkDialogState(null);
    const finish = () => {
      endSendInFlight(sourceThreadKey);
      resetLocalDispatch(sendId);
    };

    await api.orchestration
      .dispatchCommand({
        type: "thread.fork",
        commandId: newCommandId(),
        threadId: nextThreadId,
        sourceThreadId: sourceThreadRef.threadId,
        sourceMessageId: state.sourceMessageId,
        ...(state.targetProject ? { targetProjectId: state.targetProject.projectId } : {}),
        message: {
          messageId: newMessageId(),
          role: "user",
          text: instruction,
          ...(state.replacementAttachments.length > 0
            ? { attachments: [...state.replacementAttachments] }
            : {}),
          ...(state.replacementSkills.length > 0 ? { skills: [...state.replacementSkills] } : {}),
        },
        composer: composerForTypedMessage({
          typedText: visibleInstruction,
          sentText: instruction,
          pastes: state.instructionPastes,
          plain: false,
        }),
        ...(pastedRanges.length > 0 ? { pastedRanges } : {}),
        modelSelection: state.modelSelection,
        runtimeMode,
        interactionMode,
        workspaceMode: "current",
        includeAttachments: true,
        createdAt,
      })
      .then(() => {
        return waitForStartedServerThread(
          scopeThreadRef(sourceThreadRef.environmentId, nextThreadId),
        );
      })
      .then(() => {
        return navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: sourceThreadRef.environmentId,
            threadId: nextThreadId,
          },
        });
      })
      .catch(async (err: unknown) => {
        await api.orchestration
          .dispatchCommand({
            type: "thread.delete",
            commandId: newCommandId(),
            threadId: nextThreadId,
          })
          .catch(() => undefined);
        toastManager.add(
          failureNotice({
            title: "Couldn't start the forked thread",
            error: err,
          }),
        );
      })
      .then(finish, finish);
  }, [
    activeEnvironmentUnavailable,
    activeThread,
    beginLocalDispatch,
    beginSendInFlight,
    endSendInFlight,
    forkDialogState,
    interactionMode,
    isConnecting,
    isSendBusy,
    isSendInFlight,
    isServerThread,
    navigate,
    phase,
    resetLocalDispatch,
    runtimeMode,
  ]);

  const onImplementPlanInNewThread = useCallback(async () => {
    const api = readEnvironmentApi(environmentId);
    const sourceThreadRef = activeThread
      ? scopeThreadRef(activeThread.environmentId, activeThread.id)
      : null;
    const sourceThreadKey = sourceThreadRef ? scopedThreadKey(sourceThreadRef) : null;
    if (
      !api ||
      !activeThread ||
      !sourceThreadRef ||
      !sourceThreadKey ||
      !activeProject ||
      !activeProposedPlan ||
      !isServerThread ||
      isSendBusy ||
      isConnecting ||
      activeEnvironmentUnavailable ||
      isSendInFlight(sourceThreadKey)
    ) {
      return;
    }

    const sendCtx = composerRef.current?.getSendContext();
    if (!sendCtx) {
      return;
    }
    const { selectedModelSelection: ctxSelectedModelSelection } = sendCtx;
    // Match same-thread plan implementation: in a room, carry on with the
    // addressed agent (which defaults to the agent that wrote the plan).
    const roomSend = resolveRoomSend({
      enabled: roomsEnabled,
      thread: activeThread,
      threadRef: sourceThreadRef,
      isUnavailableInstanceId: isUnavailableRoomInstanceId,
      ownModelSelection: ctxSelectedModelSelection,
    });

    const createdAt = new Date().toISOString();
    const nextThreadId = newThreadId();
    const planMarkdown = activeProposedPlan.planMarkdown;
    const implementationPrompt = buildPlanImplementationPrompt(planMarkdown);
    const outgoingImplementationPrompt = formatOutgoingPrompt(implementationPrompt);
    const nextThreadTitle = truncate(buildPlanImplementationThreadTitle(planMarkdown));
    const nextThreadModelSelection: ModelSelection =
      roomSend.modelSelection ?? ctxSelectedModelSelection;
    // The plan's agent carries on; the computer's default agents join it.
    const startingAgents = serverConfig
      ? buildNewThreadParticipants({
          agents: resolveNewThreadDefaults(serverConfig).roomAgents,
          primaryModelSelection: nextThreadModelSelection,
          instanceEntries: providerInstanceEntries,
        })
      : [];

    beginSendInFlight(sourceThreadKey);
    const sendId = beginLocalDispatch();
    const finish = () => {
      endSendInFlight(sourceThreadKey);
      resetLocalDispatch(sendId);
    };

    // The thread is made with its first turn in one step on the server, so a
    // failure leaves nothing behind.
    await api.orchestration
      .dispatchCommand({
        type: "thread.turn.start",
        commandId: newCommandId(),
        threadId: nextThreadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: outgoingImplementationPrompt,
          attachments: [],
        },
        modelSelection: nextThreadModelSelection,
        titleSeed: nextThreadTitle,
        runtimeMode,
        interactionMode: "default",
        sourceProposedPlan: {
          threadId: activeThread.id,
          planId: activeProposedPlan.id,
        },
        bootstrap: {
          createThread: {
            projectId: activeProject.id,
            title: nextThreadTitle,
            modelSelection: nextThreadModelSelection,
            ...(startingAgents.length > 0 ? { participants: startingAgents } : {}),
            runtimeMode,
            interactionMode: "default",
            branch: activeThreadBranch,
            worktreePath: activeThread.worktreePath,
            ...existingWorktreeCreateFields({
              thread: activeThread,
              supported: readConnectedComputerCapability(environmentId, "worktreePickup"),
            }),
            createdAt,
          },
        },
        createdAt,
      })
      .then(() => {
        return waitForStartedServerThread(
          scopeThreadRef(sourceThreadRef.environmentId, nextThreadId),
        );
      })
      .then(() => {
        return navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: sourceThreadRef.environmentId,
            threadId: nextThreadId,
          },
        });
      })
      .catch((err: unknown) => {
        toastManager.add(
          failureNotice({
            title: "Couldn't start the implementation thread",
            error: err,
          }),
        );
      })
      .then(finish, finish);
  }, [
    activeProject,
    activeProposedPlan,
    activeThreadBranch,
    activeThread,
    beginLocalDispatch,
    beginSendInFlight,
    endSendInFlight,
    activeEnvironmentUnavailable,
    isConnecting,
    isSendBusy,
    isSendInFlight,
    isServerThread,
    isUnavailableRoomInstanceId,
    navigate,
    providerInstanceEntries,
    resetLocalDispatch,
    roomsEnabled,
    runtimeMode,
    environmentId,
    serverConfig,
  ]);

  const [planScrollTarget, setPlanScrollTarget] = useState<{
    planId: string;
    requestKey: number;
  } | null>(null);

  useEffect(() => {
    setPlanScrollTarget(null);
  }, [activeThread?.id]);

  const onViewProposedPlan = useCallback(() => {
    if (!taskProgressProposedPlan) {
      return;
    }
    const planId = taskProgressProposedPlan.id;
    setPlanScrollTarget((current) => ({
      planId,
      requestKey: (current?.requestKey ?? 0) + 1,
    }));
  }, [taskProgressProposedPlan]);

  const onImplementProposedPlanInThread = useCallback(() => {
    if (!activeProposedPlan) {
      return;
    }
    void onSubmitPlanFollowUp({
      text: buildPlanImplementationPrompt(activeProposedPlan.planMarkdown),
      interactionMode: "default",
    });
  }, [activeProposedPlan, onSubmitPlanFollowUp]);

  const canImplementProposedPlan =
    isServerThread &&
    !isRetiredGrokThreadLocked &&
    !isSendBusy &&
    !isConnecting &&
    !activeEnvironmentUnavailable &&
    latestTurnSettled &&
    hasActionableProposedPlan(activeProposedPlan);

  const onDismissProposedPlan = useCallback(async () => {
    const api = readEnvironmentApi(environmentId);
    if (!api || !activeThread || !activeProposedPlan) {
      return;
    }
    try {
      await api.orchestration.dispatchCommand({
        type: "thread.proposed-plan.dismiss",
        commandId: newCommandId(),
        threadId: activeThread.id,
        planId: activeProposedPlan.id,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      toastManager.add(
        failureNotice({
          title: "Couldn't dismiss the plan",
          error: err,
        }),
      );
    }
  }, [activeProposedPlan, activeThread, environmentId]);

  const applyModelSelection = useCallback(
    (
      instanceId: ProviderInstanceId,
      model: string,
      switchingAccount = false,
      from?: ModelHandoffSource,
    ) => {
      if (!activeThread) return;
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        scheduleComposerFocus();
        return;
      }
      const nextModelSelection: ModelSelection = {
        instanceId,
        model: resolvedModel,
      };
      pickedHandoff.current =
        activeThreadKey && from && !hasRoomHistory(activeThread)
          ? { threadKey: activeThreadKey, from, to: nextModelSelection }
          : null;
      setComposerDraftModelSelection(
        scopeThreadRef(activeThread.environmentId, activeThread.id),
        nextModelSelection,
      );
      setStickyComposerModelSelection(nextModelSelection);
      // Keep room agents, automatic continuations and unfinished handoffs on their existing
      // retry paths. The server owns the original model options.
      if (activeThreadKey) forgetRetryPick(activeThreadKey);
      // Stop marks the turn interrupted before its session ends. A pick in between is for its Retry.
      const { latestTurn } = activeThread;
      const isStopping =
        latestTurn?.state === "interrupted" &&
        latestTurn.turnId === activeThread.session?.activeTurnId;
      const retryMessageId =
        failedTurnRetryAction?.messageId ??
        (isStopping
          ? deriveFailedTurnRetryMessageId({
              messages: activeThread.messages,
              queuedMessageIds: activeThread.queuedFollowUps?.map((queued) => queued.messageId),
              sessionLastError: null,
              latestTurnState: latestTurn.state,
            })
          : null);
      if (
        switchingAccount &&
        canPickRetryAccount &&
        activeThreadKey &&
        retryMessageId &&
        (!activeSessionLastError || activeSessionLastErrorAt)
      ) {
        const message = activeThread.messages.findLast((entry) => entry.id === retryMessageId);
        const sent = message?.agentModels?.primary;
        if (
          message &&
          !message.participantId &&
          !message.trigger &&
          !message.imported &&
          (!activeThread.scheduledRun || scheduledRunMessageId(timelineEntries) !== message.id) &&
          (!sent?.automaticSwitchFromModel ||
            (turnSinceSwitch(sent, activeThread.latestTurn) &&
              activeThread.session?.providerInstanceId !==
                sent.automaticSwitchFromModel.instanceId))
        ) {
          saveRetryPick(activeThreadKey, {
            instanceId,
            model: resolvedModel,
            // The end of a Stop clears the session's error, so an earlier pick names the message.
            ...(failedTurnRetryAction && activeSessionLastError && activeSessionLastErrorAt
              ? { lastErrorAt: activeSessionLastErrorAt }
              : { stoppedMessageId: retryMessageId }),
          });
        }
      }
      scheduleComposerFocus();
    },
    [
      activeSessionLastError,
      activeSessionLastErrorAt,
      activeThread,
      activeThreadKey,
      canPickRetryAccount,
      failedTurnRetryAction,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      setStickyComposerModelSelection,
      providerStatuses,
      settings,
      timelineEntries,
    ],
  );

  const onProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (!activeThread) return;
      // Look up the configured instance so model normalization and custom
      // model lookup stay scoped to that exact instance. Unknown instance ids
      // are rejected by returning early; the server remains authoritative too.
      const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
      const pickedDriverKind = entry?.driver ?? null;
      // The instance the chat's history is on: the own agent's runtime, or the
      // thread's saved selection when it has none (as the reactor does).
      const boundInstanceId = ownSessionInstanceId ?? activeThread.modelSelection.instanceId;
      const currentEntry = providerStatuses.find(
        (snapshot) => snapshot.instanceId === boundInstanceId,
      );
      const classification = classifyModelSwitch({
        boundProvider: lockedProvider,
        pickedDriverKind,
        boundContinuationGroupKey: currentEntry?.continuation?.groupKey ?? null,
        pickedContinuationGroupKey: entry?.continuation?.groupKey ?? null,
        // Only once providers have loaded: before that every instance looks missing.
        boundInstanceMissing:
          providerStatuses.length > 0 &&
          currentEntry === undefined &&
          instanceId !== boundInstanceId,
      });
      // Another agent, or another account with its own history, is a
      // deliberate, lossy handoff (the new instance gets a recap + the working
      // tree, not the outgoing model's full state): confirm once unless the
      // user has opted out.
      const from = {
        instanceId: boundInstanceId,
        turnId: activeThread.latestTurn?.turnId ?? null,
      };
      if (
        classification === "confirm-handoff" &&
        !suppressCrossProviderWarning &&
        !(isRetiredGrokThread && !isRetiredGrokThreadLocked)
      ) {
        // Name both sides the way the model picker does.
        const pickerLabel = (id: ProviderInstanceId | undefined) =>
          providerInstanceEntries.find((candidate) => candidate.instanceId === id)?.displayName;
        const toLabel =
          pickerLabel(instanceId) ??
          entry?.displayName ??
          (pickedDriverKind ? String(pickedDriverKind) : model);
        const fromLabel =
          pickerLabel(currentEntry?.instanceId) ??
          currentEntry?.displayName ??
          (lockedProvider ? String(lockedProvider) : "the current provider");
        setCrossProviderDontAskAgain(false);
        setPendingModelHandoff({
          open: true,
          from,
          instanceId,
          model,
          copy: buildModelHandoffConfirmCopy({
            fromLabel,
            toLabel,
            sameAgent: pickedDriverKind === lockedProvider,
          }),
        });
        return;
      }
      applyModelSelection(
        instanceId,
        model,
        (instanceId !== boundInstanceId || instanceId !== activeThread.modelSelection.instanceId) &&
          sharesUsageHistory(currentEntry, entry),
        classification === "confirm-handoff" ? from : undefined,
      );
    },
    [
      activeThread,
      isRetiredGrokThread,
      isRetiredGrokThreadLocked,
      lockedProvider,
      ownSessionInstanceId,
      providerInstanceEntries,
      providerStatuses,
      suppressCrossProviderWarning,
      applyModelSelection,
    ],
  );

  const confirmModelHandoff = useCallback(() => {
    if (!pendingModelHandoff?.open) return;
    if (crossProviderDontAskAgain) {
      updateSettings({ suppressCrossProviderSwitchWarning: true });
    }
    applyModelSelection(
      pendingModelHandoff.instanceId,
      pendingModelHandoff.model,
      false,
      pendingModelHandoff.from,
    );
    closeModelHandoffDialog();
  }, [
    pendingModelHandoff,
    crossProviderDontAskAgain,
    updateSettings,
    applyModelSelection,
    closeModelHandoffDialog,
  ]);
  const onEnvModeChange = useCallback(
    (mode: DraftThreadEnvMode) => {
      // A new worktree starts from the computer's "New worktrees from"
      // branch, which the branch selector fills in, not from the branch of
      // the checkout the thread was on (for a worktree, often a throwaway
      // `threadlines/...` name). Going back to the checkout drops that base.
      if (canOverrideServerThreadEnvMode) {
        setPendingServerThreadEnvMode(mode);
        setPendingServerThreadBase(
          mode === "worktree" ? { branch: null, fromSetting: false } : undefined,
        );
        scheduleComposerFocus();
        return;
      }
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, {
          envMode: mode,
          branch: null,
          ...(mode === "worktree" ? { worktreePath: null } : {}),
        });
      }
      scheduleComposerFocus();
    },
    [
      canOverrideServerThreadEnvMode,
      composerDraftTarget,
      isLocalDraftThread,
      setPendingServerThreadEnvMode,
      scheduleComposerFocus,
      setDraftThreadContext,
    ],
  );

  /** A "view diff" link in the conversation opens or retargets the one Diff
   *  tab, leaving the rest of the strip alone. */
  const onOpenTurnDiff = useCallback(
    (turnId: TurnId, filePath?: string) => {
      if (!isServerThread) {
        return;
      }
      onDiffPanelOpen?.();
      const target: RightPanelDiffTarget = {
        diffTurnId: turnId,
        ...(filePath ? { diffFilePath: filePath } : {}),
      };
      retargetRightPanelDiff(rightPanelStateKey, target);
      navigateToRightPanelTab("diff", target);
    },
    [isServerThread, navigateToRightPanelTab, onDiffPanelOpen, rightPanelStateKey],
  );
  // Both the Map and the revert handler are read from refs at call-time so
  // the callback reference is fully stable and never busts context identity.
  const revertTurnCountRef = useRef(revertTurnCountByUserMessageId);
  revertTurnCountRef.current = revertTurnCountByUserMessageId;
  const onRevertToTurnCountRef = useRef(onRevertToTurnCount);
  onRevertToTurnCountRef.current = onRevertToTurnCount;
  const activeThreadMessagesRef = useRef(activeThread?.messages);
  activeThreadMessagesRef.current = activeThread?.messages;
  const onRevertUserMessage = useCallback((messageId: MessageId) => {
    const targetTurnCount = revertTurnCountRef.current.get(messageId);
    if (typeof targetTurnCount !== "number") {
      return;
    }
    const revertedMessage = activeThreadMessagesRef.current?.find(
      (message) => message.id === messageId,
    );
    const revertedMessageText = revertedMessage
      ? deriveDisplayedUserMessageState(revertedMessage.text, {
          hasAttachments: (revertedMessage.attachments?.length ?? 0) > 0,
        }).visibleText
      : undefined;
    void onRevertToTurnCountRef.current(
      targetTurnCount,
      activeThreadMessagesRef.current?.find(
        (message) => message.role === "user" && !isTurnAside(message),
      )?.id !== messageId,
      revertedMessage && revertedMessageText && revertedMessageText.trim().length > 0
        ? {
            text: revertedMessageText,
            pastes: pastesCarriedInto(revertedMessageText, revertedMessage),
          }
        : undefined,
    );
  }, []);
  const onOpenForkSourceThread = useCallback<OpenThread>(
    (sourceThreadId, environmentId, how) => {
      if (!activeThread) {
        return;
      }
      if (how === "linked" && environmentId !== undefined) {
        void navigate({
          to: "/linked/$computerId/$linkedThreadId",
          params: linkedThreadRouteParams(scopeThreadRef(environmentId, sourceThreadId)),
        });
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: environmentId ?? activeThread.environmentId,
          threadId: sourceThreadId,
        },
      });
    },
    [activeThread, navigate],
  );

  /** The closed panel button's live-agent node. */
  const headerLiveAgents = useMemo(
    () => summarizeLiveAgents({ subagents: subagentProgress?.items ?? EMPTY_SUBAGENT_ITEMS }),
    [subagentProgress?.items],
  );

  /**
   * The turn activity row's agent summary. The live items only cover the turn in
   * flight, so the thread's durable agent history rides along: it is what every
   * settled turn's tracker is drawn from, and the only source at all after a
   * reload.
   */
  const timelineTurnAgents = useMemo<TimelineTurnAgentsState | null>(() => {
    const subagents = subagentProgress?.items ?? [];
    if (subagents.length === 0 && subagentHistory.length === 0) {
      return null;
    }
    return { subagents, history: subagentHistory };
  }, [subagentHistory, subagentProgress?.items]);

  /**
   * The conversation's way into the sidebar: the turn activity row opens or
   * focuses the Agents tab, a finished agent's receipt opens it drilled into
   * that agent. Selecting before navigating keeps a second receipt press
   * working while the tab is already showing.
   */
  const onOpenAgentsPanel = useCallback(
    (agentThreadId: string | null) => {
      selectAgentsPanelAgent(agentThreadId);
      if (!agentsPanelOpen) {
        openRightPanelTab("agents");
      }
    },
    [agentsPanelOpen, openRightPanelTab],
  );
  /** A workflow run's card: the Agents tab drilled into the run. */
  const workflowRunActions = useMemo<WorkflowRunActions>(() => {
    const open = (
      taskId: string,
      target?: { tab?: WorkflowRunViewTab; agentId?: string; saving?: boolean },
    ) => {
      selectAgentsPanelWorkflow({
        taskId,
        tab: target?.tab ?? "agents",
        agentId: target?.agentId ?? null,
        saving: target?.saving === true,
      });
      if (!agentsPanelOpen) {
        openRightPanelTab("agents");
      }
    };
    return {
      open,
      stop: stopWorkflowRun,
      save: (taskId) => open(taskId, { tab: "script", saving: true }),
      ultracode:
        getModelSelectionBooleanOptionValue(activeThread?.modelSelection, "ultracode") === true,
      sizeGuideline: settings.claudeWorkflowSize === "default" ? null : settings.claudeWorkflowSize,
    };
  }, [
    activeThread?.modelSelection,
    agentsPanelOpen,
    openRightPanelTab,
    settings.claudeWorkflowSize,
    stopWorkflowRun,
  ]);
  const openWorkflowRun = useCallback(
    (taskId: string) => workflowRunActions.open(taskId),
    [workflowRunActions],
  );
  const runningWorkflowRuns = useMemo(
    () =>
      (activeThread?.workflowRuns ?? EMPTY_WORKFLOW_RUNS).filter((run) => run.status === "running"),
    [activeThread?.workflowRuns],
  );
  /** The header's agent faces: the Agents tab on its list, not on one agent. */
  const onOpenHeaderAgentsTab = useCallback(() => onOpenAgentsPanel(null), [onOpenAgentsPanel]);
  const onOpenHeaderSourceTab = useCallback(
    () => openRightPanelTab("sourceControl"),
    [openRightPanelTab],
  );

  const timelineProposedPlanState = useMemo<TimelineProposedPlanState>(
    () => ({
      activePlanId: hasActionableProposedPlan(activeProposedPlan)
        ? (activeProposedPlan?.id ?? null)
        : null,
      activeThreadId: activeThread?.id ?? null,
      onImplement: canImplementProposedPlan ? onImplementProposedPlanInThread : undefined,
      onImplementInNewThread: canImplementProposedPlan
        ? () => void onImplementPlanInNewThread()
        : undefined,
      onDismiss: canImplementProposedPlan ? () => void onDismissProposedPlan() : undefined,
      onOpenThread: onOpenForkSourceThread,
    }),
    [
      activeProposedPlan,
      activeThread?.id,
      canImplementProposedPlan,
      onDismissProposedPlan,
      onImplementPlanInNewThread,
      onImplementProposedPlanInThread,
      onOpenForkSourceThread,
    ],
  );

  const hasProjectChecks = useMemo(
    () =>
      activeProject !== undefined &&
      !isGeneralChatThread &&
      verifyProjectScripts(activeProject.scripts).length > 0,
    [activeProject, isGeneralChatThread],
  );
  const verificationRunning =
    isVerificationRunning(activeThread?.verification) ||
    activeThread?.verificationStatus === "running";
  const verificationPaused =
    activeThread?.verification?.paused ?? activeThread?.verificationPaused ?? false;

  const requestThreadVerification = useCallback(
    (undoTestsOf?: OrchestrationVerificationRun) => {
      if (
        !activeThread ||
        !isServerThread ||
        activeThread.archivedAt !== null ||
        !hasProjectChecks
      ) {
        return;
      }
      const api = readEnvironmentApi(environmentId);
      if (!api) return;
      void api.orchestration
        .dispatchCommand({
          type: "thread.verification.run",
          commandId: newCommandId(),
          threadId: activeThread.id,
          ...(undoTestsOf !== undefined ? { undoTestsOfRunId: undoTestsOf.runId } : {}),
          createdAt: new Date().toISOString(),
        })
        .catch((error) => {
          toastManager.add(
            failureNotice({
              title:
                undoTestsOf !== undefined
                  ? "Couldn't undo the test changes"
                  : "Couldn't run checks",
              error,
            }),
          );
        });
    },
    [activeThread, environmentId, hasProjectChecks, isServerThread],
  );
  const runThreadVerification = useCallback(
    () => requestThreadVerification(),
    [requestThreadVerification],
  );

  const keepVerificationTests = useCallback(
    (run: OrchestrationVerificationRun) => {
      if (!activeThread || !isServerThread || activeThread.archivedAt !== null) return;
      const api = readEnvironmentApi(environmentId);
      if (!api) return;
      void api.orchestration
        .dispatchCommand({
          type: "thread.verification.tests.keep",
          commandId: newCommandId(),
          threadId: activeThread.id,
          runId: run.runId,
          createdAt: new Date().toISOString(),
        })
        .catch((error) => {
          toastManager.add(
            failureNotice({
              title: "Couldn't keep the test changes",
              error,
            }),
          );
        });
    },
    [activeThread, environmentId, isServerThread],
  );

  const cancelThreadVerification = useCallback(() => {
    if (!activeThread || !isServerThread) return;
    const api = readEnvironmentApi(environmentId);
    if (!api) return;
    void api.orchestration
      .dispatchCommand({
        type: "thread.verification.cancel",
        commandId: newCommandId(),
        threadId: activeThread.id,
        reason: "cancelled",
        createdAt: new Date().toISOString(),
      })
      .catch((error) => {
        toastManager.add(
          failureNotice({
            title: "Couldn't stop checks",
            error,
          }),
        );
      });
  }, [activeThread, environmentId, isServerThread]);

  const toggleThreadVerificationPaused = useCallback(
    (paused: boolean) => {
      if (!activeThread || !isServerThread || activeThread.archivedAt !== null) return;
      const api = readEnvironmentApi(environmentId);
      if (!api) return;
      void api.orchestration
        .dispatchCommand({
          type: "thread.verification.pause.set",
          commandId: newCommandId(),
          threadId: activeThread.id,
          paused,
          createdAt: new Date().toISOString(),
        })
        .catch((error) => {
          toastManager.add(
            failureNotice({
              title: paused ? "Couldn't pause checks" : "Couldn't resume checks",
              error,
            }),
          );
        });
    },
    [activeThread, environmentId, isServerThread],
  );

  const askAgentToFixVerification = useCallback(
    (run: OrchestrationVerificationRun) => {
      if (!activeThread || !isServerThread || activeThread.archivedAt !== null) return;
      const api = readEnvironmentApi(environmentId);
      if (!api) return;
      const modelSelection =
        composerRef.current?.getSendContext().selectedModelSelection ?? activeThread.modelSelection;
      const createdAt = new Date().toISOString();
      const handoff = pickedHandoff.current;
      const text = buildManualVerificationFixPrompt(run);
      const pastedRanges = findPastedRanges(text, manualVerificationFixPastes(run));
      void api.orchestration
        .dispatchCommand({
          type: "thread.turn.start",
          commandId: newCommandId(),
          threadId: activeThread.id,
          message: {
            messageId: verificationFixMessageId(run.runId, newMessageId()),
            role: "user",
            text,
            attachments: [],
          },
          ...(pastedRanges.length > 0 ? { pastedRanges } : {}),
          modelSelection,
          titleSeed: activeThread.title,
          runtimeMode,
          interactionMode: "default",
          createdAt,
        })
        .then(() => {
          if (pickedHandoff.current === handoff) pickedHandoff.current = null;
        })
        .catch((error) => {
          toastManager.add(
            failureNotice({
              title: "Couldn't ask the agent to fix",
              error,
            }),
          );
        });
    },
    [activeThread, environmentId, isServerThread, runtimeMode],
  );

  const canControlVerification =
    isServerThread && activeThread !== undefined && activeThread.archivedAt === null;
  const checkReceipt = useCheckReceipt(
    environmentId,
    canControlVerification &&
      activeThread.verification?.runs.some(
        (run) => run.status === "passed" || run.status === "failed",
      )
      ? activeThread.id
      : null,
  );
  const addCheckResultsToPullRequest = useCallback<VerificationActions["onAddToPullRequest"]>(
    (run, pullRequest) => {
      if (!activeThreadId) return;
      readEnvironmentConnection(environmentId)
        ?.client.checkReceipts.addToPullRequest({
          threadId: activeThreadId,
          runId: run.runId,
          pullRequestUrl: pullRequest.url,
        })
        .catch((error) => {
          toastManager.add(
            failureNotice({
              title: `Couldn't add results to PR #${pullRequest.number}`,
              error,
            }),
          );
        });
    },
    [activeThreadId, environmentId],
  );
  const fixingAgentName =
    roomAgentLabels?.get(roomAgentKey(null))?.name ?? activeProviderLabel ?? null;
  // "This Mac" where the agent runs on the computer in front of the user;
  // from a phone or another computer, that computer's name.
  const checksComputerLabel =
    environmentId === primaryEnvironmentId &&
    (window.desktopBridge !== undefined || isLoopbackHostname(window.location.hostname))
      ? capitalize(thisComputerLabel(activeEnvironmentDescriptor?.platform.os))
      : activeThreadComputerLabel;
  const findsProjectChecks = useConnectedComputerCapability(environmentId, "projectChecks");
  const checksProjectId = findsProjectChecks && severalChecks ? (activeProject?.id ?? null) : null;
  const saveCheck = useMemo<VerificationActions["saveCheck"]>(
    () =>
      checksProjectId === null || projectScripts === undefined
        ? null
        : {
            saved: verifyProjectScripts(projectScripts).map((script) => script.command),
            root: activeWorkspaceRoot,
            onSave: (check) => {
              setChecksToAdd({ checks: [check], tryNow: false, branch: null });
              setAddCheckOpen(true);
            },
          },
    [activeWorkspaceRoot, checksProjectId, projectScripts],
  );
  const threadAsksForChecks = asksForChecks(
    activeThread?.messages.find((message) => message.role === "user")?.text ?? "",
  );
  // Checks are tried in the project folder. What this thread changed in a
  // worktree gets there with its branch.
  const checksBranch =
    activeThread?.worktreePath == null || !turnDiffSummaries.some(({ files }) => files.length > 0)
      ? null
      : gitStatusQuery.data?.pr?.state === "merged"
        ? "merged"
        : "unmerged";
  const turnOnChecks = useMemo<VerificationActions["turnOnChecks"]>(
    () =>
      saveCheck === null || !threadAsksForChecks
        ? null
        : {
            saved: saveCheck.saved,
            root: saveCheck.root,
            branch: checksBranch,
            onTurnOn: (checks) => {
              setChecksToAdd({ checks, tryNow: true, branch: checksBranch });
              setAddCheckOpen(true);
            },
          },
    [checksBranch, saveCheck, threadAsksForChecks],
  );
  const verificationActions = useMemo<VerificationActions | null>(
    () =>
      canControlVerification
        ? {
            hasVerifyScript: hasProjectChecks,
            paused: verificationPaused,
            isRunning: verificationRunning,
            isWorking,
            receipt: checkReceipt,
            agentName: fixingAgentName,
            computerLabel: checksComputerLabel,
            saveCheck,
            turnOnChecks,
            onRun: runThreadVerification,
            onCancel: cancelThreadVerification,
            onTogglePaused: toggleThreadVerificationPaused,
            onAskAgentToFix: askAgentToFixVerification,
            onUndoTests: requestThreadVerification,
            onKeepTests: keepVerificationTests,
            onAddToPullRequest: addCheckResultsToPullRequest,
          }
        : null,
    [
      addCheckResultsToPullRequest,
      askAgentToFixVerification,
      canControlVerification,
      cancelThreadVerification,
      checkReceipt,
      checksComputerLabel,
      fixingAgentName,
      hasProjectChecks,
      isWorking,
      keepVerificationTests,
      requestThreadVerification,
      runThreadVerification,
      saveCheck,
      toggleThreadVerificationPaused,
      turnOnChecks,
      verificationPaused,
      verificationRunning,
    ],
  );

  const chatHeaderBottomVarRef = useChatHeaderBottomVarRef();

  // The header is memoized, but this view redraws on every streamed word and
  // rebuilds some of its handlers each time. Stand-ins that keep their
  // identity and call the newest function let the header skip those redraws;
  // it calls them only from clicks and keys.
  const headerHandlers = useStableHandlers({
    onToggleBrowser: handleToggleBrowser,
    onOpenParentThread: onOpenParentThread,
    onRunProjectScript: runProjectScript,
    onAddProjectScript: saveProjectScript,
    onUpdateProjectScript: updateProjectScript,
    onDeleteProjectScript: deleteProjectScript,
    onSaveChecks: saveProjectChecks,
    onAskAgentForChecks: askAgentForChecks,
    onSetProjectChecks: severalChecks ? setProjectChecks : undefined,
    onRunVerification:
      canControlVerification && hasProjectChecks ? runThreadVerification : undefined,
    onToggleVerificationPaused:
      canControlVerification && hasProjectChecks ? toggleThreadVerificationPaused : undefined,
    onToggleBackgroundRunTerminal: toggleBackgroundRunTerminal,
    onStopBackgroundRun: stopBackgroundRun,
    onOpenWorkflowRun: openWorkflowRun,
    onStopWorkflowRun: stopWorkflowRun,
    onOpenForkSourceThread: onOpenForkSourceThread,
    onToggleTerminal: toggleTerminalVisibility,
    onToggleRail: onToggleRail,
    onOpenSourceTab: onOpenHeaderSourceTab,
    onOpenAgentsTab: onOpenHeaderAgentsTab,
    onViewProposedPlan: taskProgressProposedPlan !== null ? onViewProposedPlan : undefined,
    onImplementProposedPlan: canImplementProposedPlan ? onImplementProposedPlanInThread : undefined,
    onDismissProposedPlan: canImplementProposedPlan
      ? () => void onDismissProposedPlan()
      : undefined,
    onContinueInProject:
      isGeneralChatThread && isServerThread && (activeThread?.messages.length ?? 0) > 0
        ? onContinueInProject
        : undefined,
  });
  const headerBackgroundRuns = useKept(backgroundRuns, sameBackgroundRuns);
  const checksSetup = useMemo(
    () =>
      checksProjectId === null
        ? undefined
        : {
            projectRef: scopeProjectRef(environmentId, checksProjectId),
            onSave: headerHandlers.onSaveChecks,
            onAskAgent: headerHandlers.onAskAgentForChecks,
          },
    [checksProjectId, environmentId, headerHandlers],
  );
  const givesWorktreePorts = useConnectedComputerCapability(environmentId, "worktreePorts");
  const portsProjectId = givesWorktreePorts && isGitRepo ? (activeProject?.id ?? null) : null;
  const worktreeVariables = activeProject?.worktreeVariables;
  const worktreePorts = useMemo(
    () =>
      portsProjectId === null
        ? undefined
        : {
            projectRef: scopeProjectRef(environmentId, portsProjectId),
            variables: worktreeVariables ?? [],
            cwd: gitCwd,
          },
    [environmentId, gitCwd, portsProjectId, worktreeVariables],
  );

  const chatHeader = activeThread ? (
    <ChatHeader
      activeThreadEnvironmentId={activeThread.environmentId}
      activeThreadTitle={
        homeSurface !== null
          ? "Home"
          : isGeneralChatThread && isLocalDraftThread
            ? "New chat"
            : activeThread.title
      }
      // "General Chats" is the backing project, not a place the user chose
      // to be. Chats present as their own mode, so the crumb says so. Home
      // spans every project, so it names none.
      activeProjectName={
        homeSurface !== null
          ? undefined
          : isGeneralChatThread
            ? "General chats"
            : activeProject?.name
      }
      isGeneralChat={isGeneralChatThread}
      isGitRepo={isGitRepo}
      gitMissing={gitStatusQuery.data?.gitMissing === true}
      gitUntrusted={gitStatusQuery.data?.untrustedRepository !== undefined}
      openInCwd={isGeneralChatThread ? (isServerThread ? gitCwd : null) : gitCwd}
      projectCwd={
        isGeneralChatThread ? (isServerThread ? gitCwd : null) : (activeProject?.cwd ?? null)
      }
      checkoutBranch={gitStatusQuery.data?.refName ?? activeThread.branch ?? null}
      activeProjectScripts={isGeneralChatThread ? undefined : activeProject?.scripts}
      preferredScriptId={
        activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
      }
      keybindings={keybindings}
      availableEditors={availableEditors}
      terminalAvailable={terminalAvailable}
      terminalOpen={terminalState.terminalOpen}
      terminalToggleShortcutLabel={terminalToggleShortcutLabel}
      railToggleShortcutLabel={sourceControlPanelShortcutLabel}
      railOpen={rightPanelEngaged}
      sourceControlAvailable={activeProject !== undefined && !isGeneralChatThread}
      browserAvailable={browserAvailable}
      browserOpen={browserOpen}
      onToggleBrowser={headerHandlers.onToggleBrowser}
      workingTreeChanges={workingTreeChanges}
      remoteBehindCount={remoteBehindCount}
      liveAgents={headerLiveAgents}
      agentProviderInstanceId={activeProviderInstanceId}
      agentProviderDriverKind={activeProviderDriver}
      fileBrowserAvailable={!isGeneralChatThread || isServerThread}
      taskProgress={taskProgress}
      forkContext={forkHeaderContext}
      // The family row under the header says both while it shows.
      parentContext={familyTabsShown ? null : parentHeaderContext}
      isLeadChat={isLeadChat && !familyTabsShown}
      outsideOrigin={activeThread.outsideOrigin ?? null}
      onOpenParentThread={headerHandlers.onOpenParentThread}
      backgroundRuns={headerBackgroundRuns}
      activeThreadRef={activeThreadRef}
      // The title opens the menu the thread's sidebar row opens: only where
      // a row offers one (a saved, unarchived project thread).
      threadMenuRef={
        isServerThread && !isGeneralChatThread && activeThread.archivedAt === null
          ? activeThreadRef
          : null
      }
      onRunProjectScript={headerHandlers.onRunProjectScript}
      onAddProjectScript={headerHandlers.onAddProjectScript}
      onUpdateProjectScript={headerHandlers.onUpdateProjectScript}
      onDeleteProjectScript={headerHandlers.onDeleteProjectScript}
      checksSetup={checksSetup}
      onSetProjectChecks={headerHandlers.onSetProjectChecks}
      worktreePorts={worktreePorts}
      verificationPaused={verificationPaused}
      verificationRunning={verificationRunning || isWorking}
      onRunVerification={headerHandlers.onRunVerification}
      onToggleVerificationPaused={headerHandlers.onToggleVerificationPaused}
      onToggleBackgroundRunTerminal={headerHandlers.onToggleBackgroundRunTerminal}
      onStopBackgroundRun={headerHandlers.onStopBackgroundRun}
      workflowRuns={runningWorkflowRuns}
      onOpenWorkflowRun={headerHandlers.onOpenWorkflowRun}
      onStopWorkflowRun={headerHandlers.onStopWorkflowRun}
      onViewProposedPlan={headerHandlers.onViewProposedPlan}
      onImplementProposedPlan={headerHandlers.onImplementProposedPlan}
      onDismissProposedPlan={headerHandlers.onDismissProposedPlan}
      onOpenForkSourceThread={headerHandlers.onOpenForkSourceThread}
      onToggleTerminal={headerHandlers.onToggleTerminal}
      onToggleRail={headerHandlers.onToggleRail}
      onOpenSourceTab={headerHandlers.onOpenSourceTab}
      onOpenAgentsTab={headerHandlers.onOpenAgentsTab}
      onContinueInProject={headerHandlers.onContinueInProject}
      continueInProjectDisabledReason={continueInProjectDisabledReason}
    />
  ) : null;

  // The composer is memoized, but this view redraws on every streamed word and
  // rebuilds some of these each time. Stand-ins that keep their identity and
  // call the newest function let the composer skip those redraws; it calls
  // them only from clicks and keys.
  const composerHandlers = useStableHandlers({
    onSend,
    onInterrupt,
    onStopBackgroundWork: stopBackgroundWork,
    onSetThreadGoal,
    onClearThreadGoal,
    onImplementPlanInNewThread,
    onRespondToApproval,
    onSelectActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    onRespondToUserInput,
    onSkipActivePendingUserInput,
    onCloseActivePendingUserInput,
    onReplyInChatToActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
    onChangeActivePendingUserInputCustomAnswer,
    onProviderModelSelect,
    onCompactContext: contextCompactControlVisible ? onCompactContext : undefined,
    onSendQueuedFollowUpNow: (
      followUp: OrchestrationQueuedFollowUp,
      mode: QueuedFollowUpSendNowMode,
    ) => void sendQueuedFollowUpNow(followUp, mode),
    onEditQueuedFollowUp: (followUp: OrchestrationQueuedFollowUp) =>
      void returnQueuedFollowUpsToComposer([followUp], "edit"),
    onRemoveQueuedFollowUp: removeQueuedFollowUp,
  });
  const composerFollowUpQueueChat = useMemo(
    () => ({
      environmentId,
      threadRef: activeThreadRef,
      cwd: gitCwd ?? undefined,
      skills: activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS,
      onPreviewFile,
    }),
    [activeProviderStatus?.skills, activeThreadRef, environmentId, gitCwd, onPreviewFile],
  );
  const composerFollowUpQueue = useMemo(
    () => (
      <ComposerFollowUpQueue
        steering={queuedSteeringMessages}
        queued={visibleQueuedFollowUps}
        questionReplies={queuedReplies}
        modelLabeler={agentModelLabeler}
        paused={!isWorking && !waitingOnBackgroundTasks}
        roomAgents={roomAgentLabels}
        chat={composerFollowUpQueueChat}
        sendNowMode={getQueuedFollowUpSendNowMode}
        accessCeiling={accessCeiling}
        sendingMessageIds={sendingQueuedFollowUpIds}
        onSendNow={composerHandlers.onSendQueuedFollowUpNow}
        onEdit={composerHandlers.onEditQueuedFollowUp}
        onRemove={composerHandlers.onRemoveQueuedFollowUp}
      />
    ),
    [
      composerFollowUpQueueChat,
      composerHandlers,
      getQueuedFollowUpSendNowMode,
      accessCeiling,
      isWorking,
      visibleQueuedFollowUps,
      queuedReplies,
      queuedSteeringMessages,
      sendingQueuedFollowUpIds,
      agentModelLabeler,
      roomAgentLabels,
      waitingOnBackgroundTasks,
    ],
  );

  const composerThread = useKept(activeThread, sameComposerThread);
  // A tool can request an action during a turn. Only its completed reply may
  // show the control, and an answer or follow-up always takes precedence.
  const actionRequest = useMemo(
    () => pendingThreadActionRequest(threadActivities, activeLatestTurn),
    [threadActivities, activeLatestTurn],
  );
  const showThreadActionReview =
    isServerThread &&
    threadDetailLoaded &&
    !activeTurnInProgress &&
    !waitingOnBackgroundTasks &&
    !activeEnvironmentUnavailable &&
    !showPlanFollowUpPrompt &&
    !activePendingApproval &&
    pendingUserInputs.length === 0 &&
    queuedSteeringMessages.length === 0 &&
    queuedFollowUps.length === 0 &&
    optimisticUserMessages.length === 0;
  // Nothing else takes the thread's next message: not a turn, a question or a
  // plan, which a message sent now would answer or start building.
  const isThreadQuiet =
    showThreadActionReview &&
    !actionRequest &&
    !isSendBusy &&
    !isConnecting &&
    !hasActionableProposedPlan(activeProposedPlan);
  const nextSteps = useNextSteps({
    environmentId,
    thread: activeThread,
    isQuiet: isThreadQuiet,
    // Without git there are no diffs, only the edits the agent reported.
    changedFiles:
      turnDiffSummaries.some((summary) => summary.files.length > 0) ||
      workLogEntries.some(
        (entry) =>
          entry.changedFiles?.length && entry.executionState !== "failed" && !entry.blocked,
      ),
    roomsEnabled,
    instanceEntries: providerInstanceEntries,
    composerTarget: composerDraftTarget,
  });
  const isAddingSecondAgent = useSecondAgentDialogStore(
    (state) => activeThreadKey !== null && state.threadKey === activeThreadKey,
  );
  const secondAgentPurpose = useSecondAgentDialogStore((state) => state.purpose);
  const closeSecondAgentDialog = useSecondAgentDialogStore((state) => state.close);
  // The agent the thread runs on, even once the picker shows another.
  const threadAgentInstanceId = ownSessionInstanceId ?? activeThread?.modelSelection.instanceId;
  const threadAgentDriver = providerInstanceEntries.find(
    (entry) => entry.instanceId === threadAgentInstanceId,
  )?.driverKind;
  // The agent asked to check the answer, from the click until it has joined.
  // Its message waits for that: sent earlier, it would go to the first agent.
  const [joiningAgent, setJoiningAgent] = useState<{
    readonly threadKey: string;
    readonly id: ThreadParticipantId | null;
    readonly name: string;
  } | null>(null);
  const nextStepHandlers = useStableHandlers({
    /**
     * Sends `prompt` as the user would, to `recipientId` when given. Returns
     * why nothing was sent, or null when it went.
     */
    sendNextStep: (prompt: string, recipientId?: ThreadParticipantId): string | null => {
      if (!activeThread || !isThreadQuiet) return "The thread was busy, so nothing was sent.";
      // Anything the user put in the box since stays theirs.
      if (
        promptRef.current ||
        composerDraftHasUserContent(
          useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
        ) ||
        hasPendingStashRestore(activeComposerDraftTargetKey)
      ) {
        return "Your message box wasn't empty, so nothing was sent.";
      }
      if (recipientId !== undefined) {
        const threadRef = scopeThreadRef(environmentId, activeThread.id);
        useRoomRecipientStore.getState().choose(threadRef, recipientId);
        const { recipient } = resolveRoomSend({
          enabled: roomsEnabled,
          thread: activeThread,
          threadRef,
          isUnavailableInstanceId: isUnavailableRoomInstanceId,
        });
        // A held message would go to whoever is picked once it is let go.
        if (
          recipient?.id !== recipientId ||
          deriveProviderSendPreflight({
            instanceId: recipient.modelSelection.instanceId,
            providers: providerStatusesRef.current,
          })
        ) {
          return "It isn't ready, so nothing was sent.";
        }
      }
      promptRef.current = prompt;
      setComposerDraftPrompt(composerDraftTarget, prompt);
      void onSend();
      return null;
    },
    askToCheck: async (instanceId: ProviderInstanceId) => {
      if (joiningAgent || !activeThreadKey || !serverConfig) return;
      const name =
        providerInstanceEntries.find((entry) => entry.instanceId === instanceId)?.displayName ??
        "the agent";
      const threadKey = activeThreadKey;
      closeSecondAgentDialog();
      if (!isThreadQuiet) {
        toastManager.add({
          type: "info",
          title: "The thread is busy",
          description: `Ask ${name} again when this thread is ready.`,
        });
        return;
      }
      // Already in the thread, from the room's own menu: it isn't added twice.
      const present = activeThread?.participants?.find(
        (agent) => agent.modelSelection.instanceId === instanceId && agent.leftAt === null,
      );
      if (present) {
        setJoiningAgent({ threadKey, id: present.id, name });
        return;
      }
      setJoiningAgent({ threadKey, id: null, name });
      try {
        const { model } = defaultModelSelectionFor(serverConfig, instanceId);
        const id = (await composerRef.current?.addRoomAgent(instanceId, model)) ?? null;
        if (id === null) throw new Error("The message box isn't ready yet. Try again.");
        setJoiningAgent({ threadKey, id, name });
      } catch (error) {
        setJoiningAgent(null);
        toastManager.add(failureNotice({ title: `Couldn't add ${name}`, error }));
      }
    },
    /** Carries the thread on with another agent, after its own can't go on. */
    continueWith: async (instanceId: ProviderInstanceId) => {
      if (!activeThread || !serverConfig) return;
      const name =
        providerInstanceEntries.find((entry) => entry.instanceId === instanceId)?.displayName ??
        "the agent";
      closeSecondAgentDialog();
      // It became a room or began to move while the dialog was open.
      if (!canContinueOnAnotherAgent) {
        toastManager.add({
          type: "info",
          title: "The thread changed, so nothing was sent",
          description: `Pick ${name} in the message box to use it.`,
        });
        return;
      }
      if (!isThreadQuiet) {
        toastManager.add({
          type: "info",
          title: "The thread is busy",
          description: `Pick ${name} in the message box when this thread is ready.`,
        });
        return;
      }
      const modelSelection = defaultModelSelectionFor(serverConfig, instanceId);
      if (await continueAfterLimit(modelSelection, `Couldn't continue with ${name}`)) {
        setStickyComposerModelSelection(modelSelection);
      }
    },
    addSecondAgent: () => {
      if (activeThreadKey) useSecondAgentDialogStore.getState().open(activeThreadKey);
    },
  });
  useEffect(() => {
    if (joiningAgent === null || joiningAgent.id === null) return;
    if (joiningAgent.threadKey !== activeThreadKey) {
      setJoiningAgent(null);
      return;
    }
    if (!hasJoined(activeThread?.participants, joiningAgent.id)) return;
    setJoiningAgent(null);
    const notSent = nextStepHandlers.sendNextStep(CHECK_ANSWER_PROMPT, joiningAgent.id);
    if (notSent !== null) {
      toastManager.add({
        type: "info",
        title: `Added ${joiningAgent.name} to the thread`,
        description: notSent,
      });
    }
  }, [activeThread?.participants, activeThreadKey, joiningAgent, nextStepHandlers]);
  const nextStepsRow = useMemo(
    () =>
      nextSteps ? (
        <NextSteps
          offer={nextSteps}
          addingAgent={joiningAgent !== null}
          onFollowUp={nextStepHandlers.sendNextStep}
          onAsk={(instanceId) => void nextStepHandlers.askToCheck(instanceId)}
          onAdd={nextStepHandlers.addSecondAgent}
        />
      ) : null,
    [joiningAgent, nextStepHandlers, nextSteps],
  );
  const composerDraftWarmUp = useMemo(
    () =>
      !serverThread && isLocalDraftThread && activeProject !== undefined
        ? {
            projectId: activeProject.id,
            ...(sendEnvMode === "worktree" &&
            !composerThread?.worktreePath &&
            composerThread?.branch
              ? { worktreeBaseBranch: composerThread.branch }
              : {}),
          }
        : undefined,
    [
      activeProject,
      composerThread?.branch,
      composerThread?.worktreePath,
      isLocalDraftThread,
      sendEnvMode,
      serverThread,
    ],
  );
  const handleTerminalFindRequestHandled = useCallback(() => {
    setTerminalFindRequested(false);
  }, []);
  const handleBrowserScreenshot = useCallback(
    (
      shot: Parameters<ChatComposerHandle["addScreenshotAttachment"]>[0],
      originThreadKey?: string,
    ) => {
      if (originThreadKey !== undefined && activeThreadKeyRef.current !== originThreadKey) {
        return false;
      }
      return composerRef.current?.addScreenshotAttachment(shot) ?? false;
    },
    [composerRef],
  );
  const handleBrowserDrawing = useCallback(
    (drawing: Parameters<ChatComposerHandle["addDrawingContext"]>[0], originThreadKey?: string) => {
      if (originThreadKey !== undefined && activeThreadKeyRef.current !== originThreadKey) {
        return;
      }
      composerRef.current?.addDrawingContext(drawing);
    },
    [composerRef],
  );
  const handleBrowserRevealHandled = useCallback(() => {
    setPendingElementReveal(null);
  }, []);

  // Empty state: no active thread. The body alone: this view already sits in
  // its route's SidebarInset.
  if (!activeThread) {
    return <LazyNoActiveThreadBody />;
  }

  return (
    <div
      ref={chatViewRef}
      data-chat-view=""
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
    >
      {/* Top bar: up in the window's title row while there is one, else here. */}
      <TitleBarContent
        measureRef={chatHeaderBottomVarRef}
        findRegion="chat"
        flexibleMinWidth={CHAT_HEADER_TITLE_MIN_WIDTH_PX}
        fallback={
          <header
            ref={chatHeaderBottomVarRef}
            data-find-region="chat"
            className={cn(
              "page-gutters relative transition-[padding-left] duration-200 ease-linear motion-reduce:transition-none [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)]",
              isElectron || titleRowPresent
                ? cn("drag-region flex items-center", ELECTRON_HEADER_HEIGHT_CLASS)
                : "py-2 sm:py-3",
            )}
          >
            {chatHeader}
          </header>
        }
      >
        {chatHeader}
      </TitleBarContent>
      {/* The open thread's family: its parent and the threads it started. */}
      {activeThreadKey !== null && routeKind === "server" ? (
        <FamilyTabs openKey={activeThreadKey} />
      ) : null}

      {threadErrorRateLimitResetCreditDialog}
      <ForkThreadDialog
        state={forkDialogState}
        providerInstanceEntries={providerInstanceEntries}
        modelOptionsByInstance={modelOptionsByInstance}
        keybindings={keybindings}
        terminalOpen={Boolean(terminalState.terminalOpen)}
        providerSettingsShown={
          threadComputerEnvironmentId === null ||
          isAppBackendEnvironment(threadComputerEnvironmentId)
        }
        disabled={isSendBusy || isConnecting || activeEnvironmentUnavailable}
        onOpenChange={(open) => {
          if (!open) {
            setForkDialogState(null);
          }
        }}
        onInstructionChange={updateForkDialogInstruction}
        onModelChange={updateForkDialogModel}
        onConfirm={confirmForkThread}
      />
      {revertDialogState !== null && (
        <RevertThreadDialog
          key={revertDialogState.commandId}
          state={revertDialogState}
          disabled={isRevertingCheckpoint}
          onOpenChange={(open) => {
            if (!open) {
              setRevertDialogState(null);
            }
          }}
          onConfirm={(paths) => {
            void confirmRevertThread(revertDialogState, paths);
          }}
        />
      )}
      {checksSetup && checksToAdd && activeProject ? (
        <LazyProjectChecksDialog
          {...checksSetup}
          scripts={activeProject.scripts}
          startWith={checksToAdd}
          open={addCheckOpen}
          onOpenChange={setAddCheckOpen}
        />
      ) : null}
      {/* Main content area. The browser splits the centre beside the chat; the
          bottom edge belongs to the terminal. Expanding hides the chat. */}
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* Chat column. Relative so a draft's live line (DraftLiveLine) can
            draw across the timeline and down to the composer. */}
        {/* The expanded browser covers the chat; what it shows stops polling. */}
        <SurfaceShownContext value={!(browserOpen && browserFullWidth)}>
          <div
            ref={rise.column}
            data-chat-column=""
            data-find-region="chat"
            className={cn(
              "@container/side-chat relative flex min-h-0 min-w-0 flex-col",
              browserOpen && browserFullWidth && "hidden",
            )}
            style={
              browserOpen
                ? {
                    flex: `${splitChatFraction} 1 0%`,
                    minWidth: `min(${MIN_CHAT_WIDTH_BESIDE_BROWSER_PX}px, 60%)`,
                  }
                : { flex: "1 1 0%" }
            }
          >
            {/* Messages Wrapper */}
            <div className="relative flex min-h-0 flex-1 flex-col">
              <HeaderEdgeFade at="top" />
              {/* Messages — LegendList handles virtualization and scrolling internally */}
              <CommandRunActionsContext value={commandRunActions}>
                <MessagesTimeline
                  key={activeThread.id}
                  emptyState={draftTimelineEmptyState ?? existingWorktreeEmptyState}
                  detailPending={isServerThread && !threadDetailLoaded}
                  savedEnvironmentConnected={
                    activeSavedEnvironmentRecord === null
                      ? undefined
                      : !activeEnvironmentUnavailable
                  }
                  isWorking={isWorking}
                  isWaitingOnBackgroundTasks={waitingOnBackgroundTasks}
                  awaitedTasks={awaitedTasks}
                  checkBacks={activeThread.checkBacks}
                  onCancelCheckBack={cancelThreadCheckBack}
                  noteSuggestions={noteSuggestions}
                  incompleteTurnIds={incompleteTurnIds}
                  onResolveNoteSuggestion={resolveThreadNoteSuggestion}
                  onPutMcpAppMessage={putMcpAppMessage}
                  activeStatusLabel={activeStatusLabel}
                  activeTurnInProgress={isWorking || !latestTurnSettled}
                  activeTurnId={activeLatestTurn?.turnId ?? null}
                  activeTurnStartedAt={activeWorkStartedAt}
                  listRef={legendListRef}
                  stickToBottomRequestKey={stickToBottomRequestKey}
                  layoutStickRef={layoutStickRef}
                  timelineEntries={timelineEntries}
                  sideAnswers={sideAnswers}
                  pendingSideTurnIds={rise.pending}
                  onSideFollowingChange={rise.setFollowing}
                  queuedFollowUpIds={queuedFollowUpIds}
                  onStopSideAnswer={stopSideAnswer}
                  onInterrupt={onInterrupt}
                  turnDiffSummaryByAssistantMessageId={turnDiffSummaryByAssistantMessageId}
                  activeThreadEnvironmentId={activeThread.environmentId}
                  activeThreadId={activeThread.id}
                  routeThreadKey={routeThreadKey}
                  onOpenTurnDiff={onOpenTurnDiff}
                  revertTurnCountByUserMessageId={revertTurnCountByUserMessageId}
                  roomAgents={roomAgentLabels}
                  agentModelLabeler={agentModelLabeler}
                  ownAgentLabels={ownAgentLabels}
                  workingParticipantId={
                    activeThread.session
                      ? (activeThread.session.participantId ?? null)
                      : isLocalDraftThread
                        ? (pendingFirstSend?.participantId ?? null)
                        : null
                  }
                  {...(activeThread.agentRequests
                    ? { openAgentRequests: activeThread.agentRequests.open }
                    : {})}
                  onRevertUserMessage={onRevertUserMessage}
                  onContinueInNewThread={onContinueMessageInNewThread}
                  onRevealPickedElement={isElectron ? revealPickedElement : undefined}
                  onAddTranscriptHighlightContext={addTranscriptHighlightContextToDraft}
                  isRevertingCheckpoint={isRevertingCheckpoint}
                  onImageExpand={openExpandedImagePreview}
                  onPreviewFile={onPreviewFile}
                  markdownCwd={gitCwd ?? undefined}
                  resolvedTheme={resolvedTheme}
                  timestampFormat={timestampFormat}
                  workspaceRoot={activeWorkspaceRoot}
                  skills={activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS}
                  failedTurnRetry={failedTurnRetryAction}
                  onRunProviderAuthReconnect={runProviderAuthReconnect}
                  mcpAuthReconnectStatusByServerName={activeMcpAuthReconnectStatusByServerName}
                  onRunMcpAuthReconnect={runMcpAuthReconnect}
                  onIsAtEndChange={onIsAtEndChange}
                  onReaderScrollInput={handleTimelineReaderScrollInput}
                  scrollMemory={timelineScrollMemory}
                  onVisibleTurnIdsChange={handleVisibleTurnIdsChange}
                  searchTarget={timelineSearchTarget}
                  planScrollTarget={planScrollTarget}
                  proposedPlanState={timelineProposedPlanState}
                  turnAgents={timelineTurnAgents}
                  onOpenAgentsPanel={onOpenAgentsPanel}
                  workflowRunActions={workflowRunActions}
                  onOpenThread={onOpenForkSourceThread}
                  scheduledRunLabel={scheduledRunLabel}
                  scheduledRunEvent={activeThread.scheduledRun?.event === true}
                  verification={activeThread.verification}
                  verificationActions={verificationActions}
                />
              </CommandRunActionsContext>
              {/* An MCP app open beside the chat: outside the timeline, so it keeps
                  running when its card scrolls away. */}
              <LazyMcpAppSidePanel
                environmentId={environmentId}
                threadId={activeThreadId ?? null}
                onPutMessage={putMcpAppMessage}
              />

              {/* scroll to bottom button — shown when user has scrolled away from the bottom. */}
              {(showScrollToBottom || rise.unseen.length > 0) && (
                <ScrollToBottomButton
                  views={rise.unseen}
                  agents={roomAgentLabels}
                  onClick={() => void requestTimelineStickToBottom(true)}
                />
              )}
            </div>

            {isServerThread && isAddingSecondAgent ? (
              <LazyAddSecondAgentDialog
                open
                onOpenChange={(open) => {
                  if (!open) closeSecondAgentDialog();
                }}
                ownDriver={
                  secondAgentPurpose === "continue"
                    ? threadAgentDriver
                    : selectedProviderEntry?.driverKind
                }
                purpose={secondAgentPurpose}
                stopsCommands={(activeThread?.session?.pendingBackgroundTaskCount ?? 0) > 0}
                onAsk={(instanceId) =>
                  void (secondAgentPurpose === "continue"
                    ? nextStepHandlers.continueWith(instanceId)
                    : nextStepHandlers.askToCheck(instanceId))
                }
              />
            ) : null}
            {/* Input bar. On a phone with the keyboard open, a row under the message box
                sits right on the keyboard. */}
            <div className="page-gutters max-sm:in-data-on-screen-keyboard:has-[>:nth-child(2)]:pb-0 pb-[max(var(--safe-area-bottom),0.75rem)] sm:pb-[max(var(--safe-area-bottom),1rem)] [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)]">
              <div className="relative isolate mx-auto w-full">
                <div className="relative z-10">
                  {sideBoxShown
                    ? createPortal(
                        <SideBox
                          key={activeThreadId}
                          views={sideAnswers}
                          visible={rise.visible}
                          agents={roomAgentLabels}
                          names={roomAgentNames}
                          timestampFormat={timestampFormat}
                          stop={stopSideAnswer}
                          waiting={chatWaitsOnReview}
                          changed={rise.changed}
                        />,
                        sideBoxHost,
                      )
                    : null}
                  <ChatComposer
                    sideBoxHost={setSideBoxHost}
                    composerRef={composerRef}
                    composerDraftTarget={composerDraftTarget}
                    environmentId={environmentId}
                    routeKind={routeKind}
                    routeThreadRef={routeThreadRef}
                    draftId={draftId}
                    activeThreadId={activeThreadId}
                    activeThreadEnvironmentId={composerThread?.environmentId}
                    activeThread={composerThread}
                    isLocalDraftThread={isLocalDraftThread}
                    serverThreadExists={serverThread !== undefined}
                    draftWarmUp={composerDraftWarmUp}
                    phase={phase}
                    isConnecting={isConnecting}
                    isSendBusy={isSendBusy}
                    isPreparingWorktree={isPreparingWorktree}
                    environmentUnavailable={activeEnvironmentUnavailableState}
                    threadLocked={composerThreadLock}
                    sendBlocked={pendingMoveSendBlock}
                    activePendingApproval={activePendingApproval}
                    pendingApprovals={pendingApprovals}
                    pendingUserInputs={composerPendingUserInputs}
                    activePendingDraftAnswers={activePendingDraftAnswers}
                    activePendingQuestionIndex={activePendingQuestionIndex}
                    respondingRequestIds={respondingRequestIds}
                    respondingUserInputRequestIds={respondingUserInputRequestIds}
                    isTimelineScrolledAway={isTimelineScrolledFarFromEnd}
                    showPlanFollowUpPrompt={showPlanFollowUpPrompt}
                    activeProposedPlan={activeProposedPlan}
                    runtimeMode={runtimeMode}
                    interactionMode={interactionMode}
                    // Unlocked so every instance's models are selectable;
                    // `onProviderModelSelect` gates a switch the thread can't
                    // resume natively (another agent or account) behind the
                    // handoff confirmation.
                    lockedProvider={null}
                    providerStatuses={providerStatuses as ServerProvider[]}
                    // A local draft's Thread value is its composer's own pick,
                    // or a placeholder when it has none. The composer reads the
                    // draft itself, so it can resolve the active provider
                    // instance's live `isDefault` model instead.
                    activeThreadModelSelection={
                      isLocalDraftThread ? null : activeThread?.modelSelection
                    }
                    newThreadInstanceId={isLocalDraftThread ? fallbackInstanceId : null}
                    activeThreadActivities={activeThread ? threadActivities : undefined}
                    notices={dockedComposerNotices}
                    pullRequests={composerPullRequests}
                    stackedAbove={
                      actionRequest && showThreadActionReview ? (
                        <LazyThreadActionRequestCard
                          key={`${routeThreadKey}:${actionRequest.activityId}:${actionRequest.guard}`}
                          source={routeThreadRef}
                          computerLabel={activeThreadComputerLabel}
                          projectId={activeThread.projectId}
                          request={actionRequest}
                        />
                      ) : (
                        (nextStepsRow ?? composerFollowUpQueue)
                      )
                    }
                    promptSuggestionHidden={nextSteps?.followUp != null}
                    resolvedTheme={resolvedTheme}
                    settings={settings}
                    roomsEnabled={roomsEnabled}
                    keybindings={keybindings}
                    terminalOpen={Boolean(terminalState.terminalOpen)}
                    gitCwd={gitCwd}
                    canReferenceWorkspaceFiles={
                      gitCwd !== null && (!isGeneralChatThread || isServerThread)
                    }
                    promptRef={promptRef}
                    composerAttachmentsRef={composerAttachmentsRef}
                    composerTerminalContextsRef={composerTerminalContextsRef}
                    composerTranscriptHighlightContextsRef={composerTranscriptHighlightContextsRef}
                    composerFileSelectionContextsRef={composerFileSelectionContextsRef}
                    composerPickedElementContextsRef={composerPickedElementContextsRef}
                    onRevealPickedElement={isElectron ? revealPickedElement : undefined}
                    shouldAutoScrollRef={isAtEndRef}
                    scheduleStickToBottom={scheduleTimelineStickToBottom}
                    onSend={composerHandlers.onSend}
                    workflowKeywordSuppressed={workflowKeywordSuppressed}
                    onToggleWorkflowKeyword={toggleWorkflowKeyword}
                    onInterrupt={composerHandlers.onInterrupt}
                    onStopSideAnswer={stopSideAnswer}
                    onStopBackgroundWork={composerHandlers.onStopBackgroundWork}
                    onCompactContext={composerHandlers.onCompactContext}
                    goalControls={goalControls}
                    canCreateGoal={canCreateGoal}
                    goalDispatching={
                      activeThread !== undefined && goalDispatchingThreadId === activeThread.id
                    }
                    optimisticGoal={
                      activeOptimisticGoalEntry !== undefined
                        ? activeOptimisticGoalEntry.goal
                        : undefined
                    }
                    onSetThreadGoal={composerHandlers.onSetThreadGoal}
                    onClearThreadGoal={composerHandlers.onClearThreadGoal}
                    contextCompactDisabled={
                      contextCompactControlVisible ? contextCompactDisabled : undefined
                    }
                    contextCompactInFlight={
                      contextCompactControlVisible ? contextCompactInFlight : undefined
                    }
                    contextCompactDisabledReason={
                      contextCompactControlVisible ? contextCompactDisabledReason : undefined
                    }
                    onImplementPlanInNewThread={composerHandlers.onImplementPlanInNewThread}
                    onRespondToApproval={composerHandlers.onRespondToApproval}
                    onSelectActivePendingUserInputOption={
                      composerHandlers.onSelectActivePendingUserInputOption
                    }
                    onAdvanceActivePendingUserInput={
                      composerHandlers.onAdvanceActivePendingUserInput
                    }
                    onRespondToUserInput={composerHandlers.onRespondToUserInput}
                    onSkipActivePendingUserInput={composerHandlers.onSkipActivePendingUserInput}
                    onCloseActivePendingUserInput={composerHandlers.onCloseActivePendingUserInput}
                    onReplyInChatToActivePendingUserInput={
                      composerHandlers.onReplyInChatToActivePendingUserInput
                    }
                    onPreviousActivePendingUserInputQuestion={
                      composerHandlers.onPreviousActivePendingUserInputQuestion
                    }
                    onChangeActivePendingUserInputCustomAnswer={
                      composerHandlers.onChangeActivePendingUserInputCustomAnswer
                    }
                    onProviderModelSelect={composerHandlers.onProviderModelSelect}
                    toggleInteractionMode={toggleInteractionMode}
                    handleRuntimeModeChange={handleRuntimeModeChange}
                    handleInteractionModeChange={handleInteractionModeChange}
                    focusComposer={focusComposer}
                    onExpandImage={openExpandedImagePreview}
                    onPreviewFile={onPreviewFile}
                  />
                  <AlertDialog
                    open={pendingModelHandoff?.open === true}
                    onOpenChange={(open) => {
                      if (!open) closeModelHandoffDialog();
                    }}
                  >
                    <AlertDialogPopup>
                      <AlertDialogHeader>
                        <AlertDialogTitle>{pendingModelHandoff?.copy.title}</AlertDialogTitle>
                        <AlertDialogDescription>
                          {pendingModelHandoff?.copy.description}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <label className="flex cursor-pointer items-center gap-2 px-6 pb-4 text-muted-foreground text-sm">
                        <Checkbox
                          checked={crossProviderDontAskAgain}
                          onCheckedChange={(checked) =>
                            setCrossProviderDontAskAgain(checked === true)
                          }
                        />
                        Don't ask again
                      </label>
                      <AlertDialogFooter>
                        <AlertDialogClose render={<Button variant="outline" />}>
                          Cancel
                        </AlertDialogClose>
                        <Button onClick={confirmModelHandoff}>
                          {pendingModelHandoff?.copy.confirmLabel}
                        </Button>
                      </AlertDialogFooter>
                    </AlertDialogPopup>
                  </AlertDialog>
                </div>
              </div>
              {isGeneralChatThread && showGeneralChatRunsOn ? (
                <GeneralChatRunsOn
                  environmentId={activeThread.environmentId}
                  availableEnvironments={logicalProjectEnvironments}
                  isDraft={!isServerThread}
                  envLocked={envLocked || placementBusy}
                  onEnvironmentChange={onEnvironmentChange}
                />
              ) : null}
              {isGitRepo && !isGeneralChatThread && (
                <BranchToolbar
                  environmentId={activeThread.environmentId}
                  threadId={activeThread.id}
                  hasBranches={gitStatusQuery.data?.gitMissing !== true}
                  {...(routeKind === "draft" && draftId ? { draftId } : {})}
                  onEnvModeChange={onEnvModeChange}
                  {...(isPreparingWorktree
                    ? { effectiveEnvModeOverride: envMode }
                    : canOverrideServerThreadEnvMode || hasNoCommits
                      ? { effectiveEnvModeOverride: sendEnvMode }
                      : {})}
                  worktreeNeedsCommit={hasNoCommits}
                  {...(canOverrideServerThreadEnvMode
                    ? {
                        activeThreadBranchOverride: activeThreadBranch,
                        activeThreadBranchOverrideFromSetting:
                          pendingServerThreadBase?.fromSetting === true,
                        onActiveThreadBranchOverrideChange: onPendingServerThreadBaseChange,
                      }
                    : {})}
                  // A message or goal on its way has its place: the computer,
                  // workspace and branch stay put until it lands or fails
                  // (a first send can wait seconds for its worktree's branch).
                  envLocked={envLocked || placementBusy}
                  branchLocked={placementBusy}
                  onComposerFocusRequest={scheduleComposerFocus}
                  {...(canCheckoutPullRequestIntoThread
                    ? { onCheckoutPullRequestRequest: openPullRequestDialog }
                    : {})}
                  {...(hasMultipleEnvironments || setupTargets.length > 0
                    ? { onEnvironmentChange }
                    : {})}
                  {...(setupTargets.length > 0 ? { onSetUpElsewhere } : {})}
                  availableEnvironments={logicalProjectEnvironments}
                  preparingWorktreeFrom={isPreparingWorktree ? preparingWorktreeFromDispatch : null}
                />
              )}
            </div>

            {pullRequestDialogState ? (
              <Suspense fallback={<SuspenseEscapeTrap onClose={closePullRequestDialog} />}>
                <LazyPullRequestThreadDialog
                  key={pullRequestDialogState.key}
                  open
                  environmentId={activeThread.environmentId}
                  projectId={activeProject?.id ?? null}
                  threadId={pullRequestDialogState.threadId}
                  cwd={activeProject?.cwd ?? null}
                  initialReference={pullRequestDialogState.initialReference}
                  onOpenChange={(open) => {
                    if (!open) {
                      closePullRequestDialog();
                    }
                  }}
                  onPrepared={handlePreparedPullRequestThread}
                />
              </Suspense>
            ) : null}
          </div>
        </SurfaceShownContext>
        {/* end chat column */}
        {browserOpen && routeThreadRef !== null ? (
          <Suspense fallback={null}>
            {browserFullWidth ? null : (
              <LazyBrowserSplitHandle
                chatFraction={splitChatFraction}
                onChange={setSplitChatFraction}
              />
            )}
            <LazyBrowserPanel
              key={scopedThreadKey(routeThreadRef)}
              threadRef={routeThreadRef}
              projectId={activeThread?.projectId ?? null}
              flexGrow={browserFullWidth ? 1 : 1 - splitChatFraction}
              onClose={handleCloseBrowser}
              onPickElement={appendPickedElementToComposer}
              onScreenshot={handleBrowserScreenshot}
              onDrawing={handleBrowserDrawing}
              onAttachPageErrors={appendPageErrorsToComposer}
              pendingReveal={pendingElementReveal}
              onRevealHandled={handleBrowserRevealHandled}
            />
          </Suspense>
        ) : null}
      </div>
      {/* end horizontal flex container */}

      {mountedTerminalThreadRefs.map(({ key: mountedThreadKey, threadRef: mountedThreadRef }) => (
        <PersistentThreadTerminalDrawer
          key={mountedThreadKey}
          threadRef={mountedThreadRef}
          visible={mountedThreadKey === activeThreadKey && terminalState.terminalOpen}
          focusRequestId={mountedThreadKey === activeThreadKey ? terminalFocusRequestId : 0}
          findRequested={mountedThreadKey === activeThreadKey && terminalFindRequested}
          onFindRequestHandled={handleTerminalFindRequestHandled}
          splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
          newShortcutLabel={newTerminalShortcutLabel ?? undefined}
          closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
          hideShortcutLabel={terminalToggleShortcutLabel ?? undefined}
          findShortcutLabel={findTerminalShortcutLabel ?? undefined}
          keybindings={keybindings}
          onAddTerminalContext={addTerminalContextToDraft}
          onCloseTerminal={requestCloseTerminal}
          onRestartTerminal={requestRestartTerminal}
          onHideTerminal={toggleTerminalVisibility}
        />
      ))}
      <TerminalStopConfirmDialog
        action={pendingTerminalAction}
        host="thread"
        onConfirm={confirmPendingTerminalAction}
        onCancel={() => {
          settleTerminalConfirmation(false);
          setPendingTerminalAction(null);
        }}
      />
      {previewedFile ? (
        <Suspense fallback={<SuspenseEscapeTrap onClose={closePreviewedFile} />}>
          <LazyFilePreviewDialog request={previewedFile} onClose={closePreviewedFile} />
        </Suspense>
      ) : null}
    </div>
  );
}
