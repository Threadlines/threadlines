import type {
  ApprovalRequestId,
  ChatSkillReference,
  EnvironmentId,
  FollowUpDelivery,
  ModelSelection,
  OrchestrationThreadActivity,
  OrchestrationThreadGoal,
  ProjectEntry,
  ProjectId,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderOptionSelection,
  ResolvedKeybindingsConfig,
  RuntimeMode,
  ScopedThreadRef,
  ServerProvider,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { resolveFollowUpDelivery, useFollowUpDeliveryStore } from "../../followUpDeliveryStore";
import { composerAttachmentsFromFiles } from "./composerAttachmentFiles";
import { publishComposerImageSupport } from "./composerImageSupport";
import { draftKeyOf } from "./threadDraftFiles";
import { PICTURE_TOUCH_CLASS_NAME, usePictureMenu } from "./usePictureMenu";
import {
  dragBringsFiles,
  loadDroppedFiles,
  pictureDragProps,
  readDroppedFiles,
} from "~/lib/pictureDrag";
import {
  type PendingPicture,
  type PictureDrawing,
  registerPictureDrawingTarget,
} from "../markup/pictureDrawingTarget";
import {
  type PromptRecall,
  recallablePrompts,
  recalledPromptPastes,
  stepPromptRecall,
} from "./composerPromptRecall";
import { containsWorkflowKeyword } from "@threadlines/shared/workflowRuns";
import { ComposerWorkflowKeywordHint } from "./ComposerWorkflowKeywordHint";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@threadlines/contracts";
import { createModelSelection, normalizeModelSlug } from "@threadlines/shared/model";
import {
  Suspense,
  lazy,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { serializeComposerMentionPath } from "~/composerMentionPath";
import type { FileSelectionContextDraft } from "~/lib/fileSelectionContext";
import type { DrawingContext, DrawingContextDraft } from "~/lib/drawingContext";
import {
  pickedElementContextDedupKey,
  type PickedElementContext,
  type PickedElementContextDraft,
} from "~/lib/pickedElementContext";
import { projectSearchEntriesQueryOptions } from "~/lib/projectReactQuery";
import { providerSkillsQueryOptions } from "~/lib/providerSkillsReactQuery";
import { ComposerPendingFileSelectionContexts } from "./ComposerPendingFileSelectionContexts";
import {
  clampCollapsedComposerCursor,
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  replaceTextRange,
} from "../../composer-logic";
import { enterSends, plainEnterSends } from "../../composerSendShortcuts";
import {
  deriveComposerSendState,
  desktopCapturedScreenshotToFile,
  settledSession,
} from "../ChatView.logic";
import {
  type ComposerAttachment,
  type DraftId,
  composerDraftAttachmentCount,
  useComposerDraftStore,
  useComposerThreadDraft,
  useEffectiveComposerModelState,
} from "../../composerDraftStore";
import {
  deleteStashEntryBlobs,
  trackPendingStashRestore,
  usePromptStashStore,
  type PromptStashEntry,
} from "../../promptStashStore";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../../keybindings";
import { isTerminalFocused } from "../../lib/terminalFocus";
import { isKeyboardOwnedByDialog } from "../../commands/shortcutBlock";
import {
  type TerminalContextDraft,
  type TerminalContextSelection,
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  removeInlineTerminalContextPlaceholder,
} from "../../lib/terminalContext";
import type {
  TranscriptHighlightContextDraft,
  TranscriptHighlightContextSelection,
} from "../../lib/transcriptHighlightContext";
import {
  COMPOSER_FOOTER_RESERVE_ATTRIBUTE,
  measureComposerFooterReserve,
  shouldUseCompactComposerPrimaryActions,
} from "../composerFooterLayout";
import {
  type ComposerCommandKey,
  type ComposerPromptEditorHandle,
  type ComposerSkillAvailability,
  ComposerPromptEditor,
} from "../ComposerPromptEditor";
import { type ComposerPromptSuggestionDisplay } from "./ComposerPromptSuggestion";
import { COMPOSER_SURFACE_CLASS_NAME } from "./composerSurface";
import { ProviderModelPicker } from "./ProviderModelPicker";
import {
  LazyComposerSettingsChangePanel,
  LazyComputerApprovalCard,
  LazyModelPickerSettings,
  LazyRoomRemovalDialog,
} from "./chatLazyParts";
import type { ModelPickerTraitsTarget } from "./ModelPickerSettings";
import {
  ComposerRunControls,
  type ComposerAccessControl,
  type ComposerModeControl,
} from "./ComposerRunControls";
import { type ComposerCommandItem, ComposerCommandMenu } from "./ComposerCommandMenu";
import { useComposerMenuRoom } from "./useComposerMenuRoom";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { hasPeerDestination, peerDestinationToken } from "@threadlines/shared/peerDestination";
import { PeerDraftEnvironment } from "./PeerDestination";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { useCommandHandlers } from "../../commands/commandHandlers";
import {
  type ComposerRoomDelivery,
  type ComposerSendOptions,
  ComposerDeclineAndSendButton,
  ComposerPrimaryActions,
  ComposerRoomSendButton,
  ComposerStopButton,
  FOLLOW_UP_DELIVERY_LABELS,
  roomDeliveryLabels,
} from "./ComposerPrimaryActions";
import { useConnectedComputerCapability } from "../../environments/computerCapabilities";
import { useEnvironmentServerSetting } from "../../hooks/useEnvironmentServerSetting";
import { useMayAllowRequests } from "../../hooks/useMayAllowRequests";
import { useSettings } from "../../hooks/useSettings";
import { useStableHandlers } from "../../hooks/useStableIdentity";
import { useAgentWarmUp } from "../../hooks/useAgentWarmUp";
import { getThreadInFlightStatus } from "../../lib/threadSort";
import { ComposerAgentInvitePanel } from "./ComposerAgentInvitePanel";
import { ComposerChildThreadsPanel } from "./ComposerChildThreadsPanel";
import {
  ComposerPeerMessageApproval,
  PeerMessageReceiptLine,
  QuietPeerMessageInbox,
} from "./ComposerPeerMessages";
import { ComposerScheduleRequestPanel } from "./ComposerScheduleRequestPanel";
import { ComposerSecretRequestPanel } from "./ComposerSecretRequestPanel";
import { dockedSecretRequest } from "./secretRequestCard.logic";
import { useScheduledTasksStore } from "../../lib/scheduledTasksState";
import { ComposerRemoteStartPanel } from "./ComposerRemoteStartPanel";
import { useHasChatReadCard } from "../../environments/chatReads/chatReads";
import { usePendingLinkRequests } from "../sidebar/linkedComputers";
import { pendingChildThreads } from "../../childThreads";
import { ComposerPendingApprovalPanel } from "./ComposerPendingApprovalPanel";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import {
  ComposerGoalBar,
  type ComposerGoalSetInput,
  type GoalEditorFocusField,
  type ThreadGoalControls,
} from "./ComposerGoalBar";
import { ComposerPlanFollowUpBanner } from "./ComposerPlanFollowUpBanner";
import { NEW_THEME_PROMPT, NewThemeHint } from "../theme/ui/NewThemeHint";

const PeerChatPicker = lazy(() => import("./PeerChatPicker"));
const LazyChatReadCard = lazy(() => import("../chatReads/ChatReadCard"));

const LazyThemePickerStrip = lazy(() =>
  import("../theme/ui/ThemePickerStrip").then((module) => ({
    default: module.ThemePickerStrip,
  })),
);
import { type ComposerNotice, selectComposerNotices } from "./composerNotices";
import { useModelRetirementNotice } from "./modelRetirementNotice";
import { ComposerDock, hasComposerDockContent } from "./ComposerDock";
import {
  ComputerLiveControlRows,
  hasComputerLiveControlRows,
} from "../computer/ComputerLiveControlRows";
import { useThreadComputerControl } from "../computer/computerState";
import { NO_COMPOSER_PULL_REQUESTS, type ComposerPullRequest } from "./ComposerPullRequestRow";
import { ComposerPendingDrawingContexts } from "./ComposerPendingDrawingContexts";
import { ComposerPendingPickedElementContexts } from "./ComposerPendingPickedElementContexts";
import { ComposerPendingTranscriptHighlightContexts } from "./ComposerPendingTranscriptHighlightContexts";
import { ComposerPendingTerminalContexts } from "./ComposerPendingTerminalContexts";
import { resolveComposerMenuActiveItemId } from "./composerMenuHighlight";
import { isPluginSkillCommandName, searchSlashCommandItems } from "./composerSlashCommandSearch";
import {
  buildComposerCapabilityHint,
  buildDefaultComposerPlaceholder,
} from "./composerPlaceholder";
import { getComposerProviderState } from "./composerProviderState";
import {
  usePrimaryEnvironmentId,
  subscribePrimaryEnvironmentDescriptor,
} from "../../environments/primary";
import { isAppBackendEnvironment } from "../../environments/providerComputer";
import { ContextWindowMeter } from "./ContextWindowMeter";
import { ProviderUsageSignIn } from "./providerSignIn";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { usePinchToExpand } from "./usePinchToExpand";
import { ComposerPdfThumbnail } from "./ComposerPdfThumbnail";
import type { FilePreviewRequest } from "./FilePreviewDialog";
import { SuspenseEscapeTrap } from "../SuspenseEscapeTrap";
import { basenameOfPath } from "../../lib/vscodeIconPath";
import { cn, randomUUID } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { failureNotice, toastManager } from "../ui/toast";
import { useRoomAgents } from "./useRoomAgents";
import type { PendingRoomRemoval } from "./RoomRemovalDialog";
import { RoomReviewAction } from "./RoomReviewAction";
import { scopedThreadKey } from "@threadlines/client-runtime";
import {
  buildRoomAgentLabels,
  canAnswerOnTheSide,
  hasRoomHistory,
  isRoom,
  isRoomWaitChosen,
  matchRoomAgents,
  pendingRoomInvite,
  resolveRoomDelivery,
  resolveRoomRecipient,
  resolveRoomSend,
  roomActivityAgent,
  roomAgentKey,
  roomModelName,
  roomTurnOwners,
  useRoomAgentOptions,
  useRoomRecipientStore,
} from "../../rooms";
import { isUnavailableOrRetiredInstanceId } from "../../retiredProviders";
import { getPickerModelName } from "./providerIconUtils";
import {
  composerProviderSlashList,
  composerSlashAgent,
  sessionSlashCommands,
} from "./composerAgentCommands";
import { awaitingInvite } from "@threadlines/shared/roomAgentRequests";
import { shownSettingsChange } from "@threadlines/shared/settingsChangeState";
import { hasAgentRecords } from "@threadlines/shared/threadParticipants";
import { modelPickerTriggerSummary, shouldRenderTraitsControls } from "./traitControls";
import {
  canViewProviderRateLimitResetCredits,
  useProviderRateLimitResetCredit,
} from "../ProviderRateLimitResetCredit";
import { CircleAlertIcon, FileIcon, FileTextIcon, XIcon } from "lucide-react";
import { proposedPlanTitle } from "../../proposedPlan";
import {
  getProviderDisplayName,
  getProviderInteractionModeToggle,
  providerModelAcceptsImages,
  providerModelSupportsInputModality,
} from "../../providerModels";
import { deriveAccessLevel } from "../../runtimeModeOptions";
import {
  deriveDisplayProviderInstanceEntries,
  resolveComposerProviderSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import type { UnifiedSettings } from "@threadlines/contracts/settings";
import type { SessionPhase, Thread } from "../../types";
import type { PendingUserInputDraftAnswer } from "../../pendingUserInput";
import {
  deriveActiveModelFallbackState,
  isWaitingOnBackgroundTasks,
  type PendingApproval,
  type PendingUserInput,
} from "../../session-logic";
import {
  readEnvironmentConnection,
  readEnvironmentDescriptor,
  subscribeEnvironmentConnections,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { DICTATION_IN_USE_REASON, useDictationHost } from "./dictationHost";
import { SurfaceShownContext, useSurfaceAttended } from "../../lib/pageAttention";
import { isComposerEmpty } from "./sendRetry";
import { deriveLatestContextWindowSnapshot } from "../../lib/contextWindow";
import {
  promptSuggestionTarget,
  suggestionSettingKey,
  resolvePromptSuggestionView,
  resolveRoomFallbackSuggestionTurnId,
  selectPromptSuggestion,
} from "../../lib/promptSuggestions";
import {
  deriveProviderAccountUsagePresentationForProvider,
  type ProviderAccountUsagePresentation,
} from "../../lib/providerUsage";
import { formatProviderSkillDisplayName } from "../../providerSkillPresentation";
import { goalWaitPauseLabel, hasWaitingCommandCard } from "@threadlines/shared/goalWaitPause";
import { scopeThreadRef } from "@threadlines/client-runtime";
import { searchProviderSkills } from "../../providerSkillSearch";
import { resolveComposerReferences } from "../../providerSkillReferences";
import { useIsPhoneViewport } from "../../hooks/useMediaQuery";
import { ComposerDictationControl, useDictationGestures } from "./ComposerDictationControl";
import { dictationControlFor, spaceDictatedText, useDictation } from "../../dictation/useDictation";
import { selectSidebarThreadSummaryByRef, useStore } from "../../store";
import { readLeadProjectName } from "../../leadChat";

const COMPOSER_PATH_QUERY_DEBOUNCE_MS = 120;
const CODEX_AGENT_PROVIDER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_PROVIDER = ProviderDriverKind.make("claudeAgent");
const EMPTY_PROJECT_ENTRIES: ProjectEntry[] = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
/** The `/` commands Threadlines answers itself; an agent's own of the same name stays out of the list. */
const THREADLINES_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "model",
  "plan",
  "theme",
  "default",
]);
const THREADLINES_SLASH_COMMANDS_WITH_GOAL: ReadonlySet<string> = new Set([
  ...THREADLINES_SLASH_COMMANDS,
  "goal",
]);
/** A thread with no agents besides its own, while there is no thread yet. */
const NO_ROOM_THREAD = {};
const COMPOSER_FLOATING_LAYER_SELECTOR = [
  '[data-slot="popover-popup"]',
  '[data-slot="menu-popup"]',
  '[data-slot="select-popup"]',
  '[data-slot="combobox-popup"]',
  '[data-slot="autocomplete-popup"]',
].join(",");

/** Menu rows for provider skills, shared by the `$` trigger and the `/` menu's
 *  Skills section. Both insert the same `$skill-name` token on select, except
 *  for an agent that runs skills as `/skill-name` (`invocation: "slash"`). */
function buildComposerSkillItems(
  skills: ServerProvider["skills"],
  provider: ProviderDriverKind,
  invocation?: "slash",
): Array<Extract<ComposerCommandItem, { type: "skill" }>> {
  return skills.map((skill) => ({
    id: `skill:${provider}:${skill.name}`,
    type: "skill" as const,
    provider,
    skill,
    ...(invocation ? { invocation } : {}),
    label: invocation === "slash" ? `/${skill.name}` : formatProviderSkillDisplayName(skill),
    description:
      skill.shortDescription ??
      skill.description ??
      (skill.scope ? `${skill.scope} skill` : "Run provider skill"),
  }));
}

const extendReplacementRangeForTrailingSpace = (
  text: string,
  rangeEnd: number,
  replacement: string,
): number => {
  if (!replacement.endsWith(" ")) {
    return rangeEnd;
  }
  return text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
};

const syncTerminalContextsByIds = (
  contexts: ReadonlyArray<TerminalContextDraft>,
  ids: ReadonlyArray<string>,
): TerminalContextDraft[] => {
  const contextsById = new Map(contexts.map((context) => [context.id, context]));
  return ids.flatMap((id) => {
    const context = contextsById.get(id);
    return context ? [context] : [];
  });
};

const terminalContextIdListsEqual = (
  contexts: ReadonlyArray<TerminalContextDraft>,
  ids: ReadonlyArray<string>,
): boolean =>
  contexts.length === ids.length && contexts.every((context, index) => context.id === ids[index]);

function isInsideComposerFloatingLayer(element: Element): boolean {
  return element.closest(COMPOSER_FLOATING_LAYER_SELECTOR) !== null;
}

function unknownErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function formatModelDisplayName(modelId: string, options: ReadonlyArray<AppModelOption>): string {
  const option = options.find((candidate) => candidate.slug === modelId);
  return option?.shortName ?? option?.name ?? modelId;
}

const ComposerContextMeter = memo(function ComposerContextMeter(props: {
  activeContextWindow: ReturnType<typeof deriveLatestContextWindowSnapshot>;
  providerAccountUsage: ProviderAccountUsagePresentation | null;
  providerUsageInstanceId: ProviderInstanceId | null;
  contextWindowLabel: string | null;
  onResetAccountUsage?: (() => void) | undefined;
  accountUsageResetInFlight?: boolean | undefined;
  onCompactContext?: (() => void) | undefined;
  contextCompactDisabled?: boolean | undefined;
  contextCompactInFlight?: boolean | undefined;
  contextCompactDisabledReason?: string | null | undefined;
  modelNames: ReadonlyArray<string>;
  modelLabel: string | null;
}) {
  const navigate = useNavigate();
  const openUsage = useCallback(() => void navigate({ to: "/usage" }), [navigate]);
  return (
    <ContextWindowMeter
      usage={props.activeContextWindow}
      accountUsage={props.providerAccountUsage}
      accountUsageSignIn={
        props.providerAccountUsage?.notice?.signIn && props.providerUsageInstanceId ? (
          <ProviderUsageSignIn
            instanceId={props.providerUsageInstanceId}
            className="h-5 shrink-0 px-1.5 text-[10px] sm:h-5 sm:text-[10px]"
          />
        ) : undefined
      }
      contextWindowLabel={props.contextWindowLabel}
      onResetAccountUsage={props.onResetAccountUsage}
      accountUsageResetInFlight={props.accountUsageResetInFlight}
      onOpenUsage={openUsage}
      onCompactContext={props.onCompactContext}
      contextCompactDisabled={props.contextCompactDisabled}
      contextCompactInFlight={props.contextCompactInFlight}
      contextCompactDisabledReason={props.contextCompactDisabledReason}
      modelNames={props.modelNames}
      modelLabel={props.modelLabel}
    />
  );
});

// --------------------------------------------------------------------------
// Handle exposed to ChatView
// --------------------------------------------------------------------------

export interface ChatComposerHandle {
  focusAtEnd: () => void;
  focusAt: (cursor: number) => void;
  openModelPicker: () => void;
  openGoalEditor: (focus?: GoalEditorFocusField) => void;
  openRoomReview: (threadRef: ScopedThreadRef) => void;
  /** Adds an agent to the thread and aims the next message at it. Null: not now. */
  addRoomAgent: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => Promise<ThreadParticipantId | null>;
  toggleModelPicker: () => void;
  isModelPickerOpen: () => boolean;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  };
  /** Reset composer cursor/trigger/highlight after external prompt mutations (e.g. onSend). */
  resetCursorState: (options?: {
    cursor?: number;
    prompt?: string;
    detectTrigger?: boolean;
  }) => void;
  /** Insert a terminal context from the terminal drawer. */
  addTerminalContext: (selection: TerminalContextSelection) => void;
  /** Add a note attached to selected transcript text. */
  addTranscriptHighlightContext: (selection: TranscriptHighlightContextSelection) => void;
  /** Attach an element picked in the browser preview. */
  addPickedElementContext: (
    context: PickedElementContext,
    options?: { readonly focus?: boolean },
  ) => void;
  /** Attach a screenshot captured from the browser preview. Returns whether
   *  it actually attached, so the capture surface can confirm honestly. */
  addScreenshotAttachment: (input: { dataUrl: string; name: string }) => boolean;
  /** Attach a small generated text file (the page's reported errors, say).
   *  Returns whether it actually attached. */
  addTextFileAttachment: (input: { name: string; text: string }) => boolean;
  /** Attach a drawing made on the page: one chip carrying the picture, the
   *  note and whatever the closed strokes went round. */
  addDrawingContext: (context: DrawingContext) => void;
  /** Get the current prompt/effort/model state for use in send. */
  getSendContext: () => {
    prompt: string;
    images: ComposerAttachment[];
    terminalContexts: TerminalContextDraft[];
    transcriptHighlightContexts: TranscriptHighlightContextDraft[];
    fileSelectionContexts: FileSelectionContextDraft[];
    pickedElementContexts: PickedElementContextDraft[];
    drawingContexts: DrawingContextDraft[];
    selectedPromptEffort: string | null;
    selectedModelOptionsForDispatch: unknown;
    selectedModelSelection: ModelSelection;
    selectedProvider: ProviderDriverKind;
    selectedModel: string;
    selectedModelSupportsImages: boolean;
    selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
    resolveReferences: (value: string) => { text: string; references: ChatSkillReference[] };
  };
}

// --------------------------------------------------------------------------
// Props
// --------------------------------------------------------------------------

export interface ChatComposerProps {
  composerDraftTarget: ScopedThreadRef | DraftId;
  environmentId: EnvironmentId;
  routeKind: "server" | "draft";
  routeThreadRef: ScopedThreadRef;
  draftId: DraftId | null;

  // Thread context
  activeThreadId: ThreadId | null;
  activeThreadEnvironmentId: EnvironmentId | undefined;
  activeThread: Thread | undefined;
  isLocalDraftThread: boolean;
  /** The thread exists on the server, even while its route is still the draft's. */
  serverThreadExists: boolean;
  /** Draft metadata for brand-new local drafts (worktree fetch prefetch and standby pre-warm). */
  draftWarmUp?:
    | {
        readonly projectId: ProjectId;
        readonly worktreeBaseBranch?: string | null;
      }
    | undefined;

  // Session phase
  phase: SessionPhase;
  isConnecting: boolean;
  isSendBusy: boolean;
  isPreparingWorktree: boolean;
  environmentUnavailable: {
    readonly label: string;
    readonly connectionState: "connecting" | "disconnected" | "error";
  } | null;
  /**
   * The thread takes no messages here: it is moving, or moved, to another
   * computer. `reason` is the placeholder.
   */
  threadLocked?: { readonly reason: string } | null;
  /**
   * Nothing that starts new work can be sent: a move waits for the thread to
   * be free (Part 3b). Typing, approvals and stopping still work; `reason`
   * is what the send button says.
   */
  sendBlocked?: { readonly reason: string } | null;

  // Pending approvals / inputs
  activePendingApproval: PendingApproval | null;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInput[];
  activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
  activePendingQuestionIndex: number;
  respondingRequestIds: ApprovalRequestId[];
  respondingUserInputRequestIds: ApprovalRequestId[];
  /** True while the timeline is scrolled away from the bottom; auto-collapses the questions panel. */
  isTimelineScrolledAway: boolean;

  // Plan
  showPlanFollowUpPrompt: boolean;
  activeProposedPlan: Thread["proposedPlans"][number] | null;

  // Mode
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;

  // Provider / model
  lockedProvider: ProviderDriverKind | null;
  providerStatuses: ServerProvider[];
  activeThreadModelSelection: ModelSelection | null | undefined;
  /** A new chat's agent until one is picked (fallbackNewThreadInstanceId); null once it is a thread. */
  newThreadInstanceId?: ProviderInstanceId | null;

  // Context window
  activeThreadActivities: Thread["activities"] | undefined;

  /**
   * Active send-blocking notices, worst first. The dock renders the first one
   * attached to the composer's top edge, so a non-empty list also squares the
   * composer's top corners.
   */
  notices: ReadonlyArray<ComposerNotice>;

  /**
   * The thread's pull requests, docked above the notices: the one on its own
   * branch first, then the ones its agent opened elsewhere. Empty where the
   * thread has none, or where the surface has no route to resolve them (a
   * draft, a general chat).
   */
  pullRequests: ReadonlyArray<ComposerPullRequest>;

  /**
   * Lines that sit on top of the message box, such as queued messages. They
   * render inside the composer form, above the input.
   */
  stackedAbove?: ReactNode;
  /** The lines above already suggest a reply, so the box doesn't suggest another. */
  promptSuggestionHidden?: boolean;
  sideBoxHost?: (node: HTMLDivElement | null) => void;

  // Misc
  resolvedTheme: "light" | "dark";
  settings: UnifiedSettings;
  /** Rooms for the computer this thread lives on (useRoomsEnabled). */
  roomsEnabled: boolean;
  keybindings: ResolvedKeybindingsConfig;
  terminalOpen: boolean;
  gitCwd: string | null;
  canReferenceWorkspaceFiles: boolean;

  // Refs the parent needs kept in sync
  promptRef: React.RefObject<string>;
  composerAttachmentsRef: React.RefObject<ComposerAttachment[]>;
  composerTerminalContextsRef: React.RefObject<TerminalContextDraft[]>;
  composerTranscriptHighlightContextsRef: React.RefObject<TranscriptHighlightContextDraft[]>;
  composerFileSelectionContextsRef: React.RefObject<FileSelectionContextDraft[]>;
  composerPickedElementContextsRef: React.RefObject<PickedElementContextDraft[]>;
  /** Shows a picked element again in the preview; absent outside the desktop app. */
  onRevealPickedElement?: ((context: PickedElementContextDraft) => void) | undefined;
  composerRef: React.RefObject<ChatComposerHandle | null>;

  // Scroll
  shouldAutoScrollRef: React.RefObject<boolean>;
  scheduleStickToBottom: () => void;

  // Callbacks
  onSend: (e?: { preventDefault: () => void }, options?: ComposerSendOptions) => void;
  onInterrupt: () => void;
  onStopSideAnswer: (id: SideTurnId) => void;
  /** The user chose to send a message holding "ultracode" as plain text. */
  workflowKeywordSuppressed?: boolean | undefined;
  onToggleWorkflowKeyword?: (() => void) | undefined;
  /** Ends the background work a settled turn left the thread waiting on. */
  onStopBackgroundWork: () => void;
  // Goal (Codex and Claude goal mode)
  /** What goals offer on the displayed goal's owner (or addressed agent); null when it has none. */
  goalControls?: ThreadGoalControls | null | undefined;
  /** Whether `/goal` is offered in the `/` menu for the currently addressed agent. */
  canCreateGoal?: boolean | undefined;
  goalDispatching?: boolean | undefined;
  /** Freshly dispatched goal state not yet confirmed by the projection —
   *  `undefined` means no override, `null` means optimistically cleared. */
  optimisticGoal?: OrchestrationThreadGoal | null | undefined;
  onSetThreadGoal?: ((input: ComposerGoalSetInput) => void) | undefined;
  onClearThreadGoal?: (() => void) | undefined;
  onCompactContext?: (() => void) | undefined;
  contextCompactDisabled?: boolean | undefined;
  contextCompactInFlight?: boolean | undefined;
  contextCompactDisabledReason?: string | null | undefined;
  onImplementPlanInNewThread: () => void;
  onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<void>;
  onSelectActivePendingUserInputOption: (questionId: string, optionLabel: string) => void;
  onAdvanceActivePendingUserInput: () => void;
  onRespondToUserInput?: (requestId: ApprovalRequestId, answers: Record<string, unknown>) => void;
  /** Skip the question on screen, close the card, or answer in the chat (`canLeaveUnanswered`). */
  onSkipActivePendingUserInput?: () => void;
  onCloseActivePendingUserInput?: () => void;
  onReplyInChatToActivePendingUserInput?: () => void;
  onPreviousActivePendingUserInputQuestion: () => void;
  onChangeActivePendingUserInputCustomAnswer: (questionId: string, value: string) => void;

  onProviderModelSelect: (instanceId: ProviderInstanceId, model: string) => void;
  toggleInteractionMode: () => void;
  /** `focusComposer: false` from the settings panel, which keeps focus while open. */
  handleRuntimeModeChange: (mode: RuntimeMode, options?: { focusComposer?: boolean }) => void;
  handleInteractionModeChange: (
    mode: ProviderInteractionMode,
    options?: { focusComposer?: boolean },
  ) => void;

  focusComposer: () => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
  onPreviewFile: (request: FilePreviewRequest) => void;
}

// --------------------------------------------------------------------------
// Component
// --------------------------------------------------------------------------

/** A picture attached to the draft; clicking or pinching it opens the viewer. */
function ComposerImageAttachmentButton(props: {
  readonly name: string;
  readonly previewUrl: string;
  readonly draftKey: string;
  readonly onExpand: () => void;
}) {
  const { name, previewUrl, draftKey } = props;
  const pinchRef = usePinchToExpand(props.onExpand);
  // Its corner holds Remove, so its menu is on a right-click or a hold alone.
  const { frameProps } = usePictureMenu<HTMLButtonElement>({
    picture: { src: previewUrl, name },
    fromThreadKey: draftKey,
  });
  return (
    <button
      ref={pinchRef}
      type="button"
      className="h-full w-full cursor-zoom-in"
      aria-label={`Preview ${name}`}
      onClick={props.onExpand}
      {...frameProps}
    >
      <img
        {...pictureDragProps({ src: previewUrl, name, draftKey })}
        src={previewUrl}
        alt={name}
        className={cn(PICTURE_TOUCH_CLASS_NAME, "h-full w-full object-cover")}
      />
    </button>
  );
}

/** Quick but not instant: hover labels on the composer's left-hand buttons. */
const COMPOSER_ROW_TOOLTIP_DELAY_MS = 250;

export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const {
    composerDraftTarget,
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    activeThreadId,
    activeThreadEnvironmentId: _activeThreadEnvironmentId,
    activeThread,
    isLocalDraftThread,
    serverThreadExists,
    draftWarmUp,
    phase,
    isConnecting,
    isSendBusy,
    isPreparingWorktree,
    environmentUnavailable,
    threadLocked = null,
    sendBlocked = null,
    activePendingApproval,
    pendingApprovals,
    pendingUserInputs,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    respondingRequestIds,
    respondingUserInputRequestIds,
    isTimelineScrolledAway,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    runtimeMode,
    interactionMode,
    lockedProvider,
    providerStatuses,
    activeThreadModelSelection,
    newThreadInstanceId = null,
    activeThreadActivities,
    notices,
    pullRequests,
    stackedAbove,
    promptSuggestionHidden = false,
    sideBoxHost,
    resolvedTheme,
    settings,
    roomsEnabled,
    keybindings,
    terminalOpen,
    gitCwd,
    canReferenceWorkspaceFiles,
    promptRef,
    composerRef,
    composerAttachmentsRef,
    composerTerminalContextsRef,
    composerTranscriptHighlightContextsRef,
    composerFileSelectionContextsRef,
    composerPickedElementContextsRef,
    onRevealPickedElement,
    shouldAutoScrollRef,
    scheduleStickToBottom,
    onSend,
    workflowKeywordSuppressed,
    onToggleWorkflowKeyword,
    onInterrupt,
    onStopBackgroundWork,
    goalControls,
    canCreateGoal,
    goalDispatching,
    optimisticGoal,
    onSetThreadGoal,
    onClearThreadGoal,
    onCompactContext,
    contextCompactDisabled,
    contextCompactInFlight,
    contextCompactDisabledReason,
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
    toggleInteractionMode,
    handleRuntimeModeChange,
    handleInteractionModeChange,
    focusComposer,
    onExpandImage,
    onPreviewFile,
  } = props;

  // ------------------------------------------------------------------
  // Store subscriptions (prompt / images / terminal contexts)
  // ------------------------------------------------------------------
  const composerDraft = useComposerThreadDraft(composerDraftTarget);
  const prompt = composerDraft.prompt;
  const composerAttachments = composerDraft.attachments;
  const composerTerminalContexts = composerDraft.terminalContexts;
  const composerTranscriptHighlightContexts = composerDraft.transcriptHighlightContexts;
  const composerFileSelectionContexts = composerDraft.fileSelectionContexts;
  const composerPickedElementContexts = composerDraft.pickedElementContexts;
  const composerDrawingContexts = composerDraft.drawingContexts;
  const nonPersistedComposerImageIds = composerDraft.nonPersistedAttachmentIds;

  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const addComposerDraftAttachments = useComposerDraftStore((store) => store.addAttachments);
  const removeComposerDraftAttachment = useComposerDraftStore((store) => store.removeAttachment);
  const removeComposerDraftDrawingContext = useComposerDraftStore(
    (store) => store.removeDrawingContext,
  );
  const addComposerDraftTerminalContext = useComposerDraftStore(
    (store) => store.addTerminalContext,
  );
  const removeComposerDraftTerminalContext = useComposerDraftStore(
    (store) => store.removeTerminalContext,
  );
  const setComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.setTerminalContexts,
  );
  const removeComposerDraftFileSelectionContext = useComposerDraftStore(
    (store) => store.removeFileSelectionContext,
  );
  const addComposerDraftTranscriptHighlightContext = useComposerDraftStore(
    (store) => store.addTranscriptHighlightContext,
  );
  const setComposerDraftPickedElementContexts = useComposerDraftStore(
    (store) => store.setPickedElementContexts,
  );
  /**
   * Writes the list to the store and through to the ref that reads it back.
   *
   * The ref is refreshed by an effect, so it still holds the pre-call value
   * until the next render. Two of these in one tick would each build on that
   * same stale list and the second would overwrite the first -- which is
   * exactly what a region pick does, arriving as several elements at once.
   */
  const commitPickedElementContexts = useCallback(
    (next: PickedElementContextDraft[]) => {
      composerPickedElementContextsRef.current = next;
      setComposerDraftPickedElementContexts(composerDraftTarget, next);
    },
    [composerDraftTarget, composerPickedElementContextsRef, setComposerDraftPickedElementContexts],
  );
  const setComposerDraftDrawingContexts = useComposerDraftStore(
    (store) => store.setDrawingContexts,
  );
  const drawingContextsRef = useRef(composerDrawingContexts);
  drawingContextsRef.current = composerDrawingContexts;
  const commitDrawingContexts = useCallback(
    (next: DrawingContextDraft[]) => {
      drawingContextsRef.current = next;
      setComposerDraftDrawingContexts(composerDraftTarget, next);
    },
    [composerDraftTarget, setComposerDraftDrawingContexts],
  );
  const updateDrawingNote = useCallback(
    (contextId: string, note: string) => {
      commitDrawingContexts(
        drawingContextsRef.current.map((context) =>
          context.id === contextId ? { ...context, note: note === "" ? null : note } : context,
        ),
      );
    },
    [commitDrawingContexts],
  );
  const removeDrawingContext = useCallback(
    (contextId: string) => {
      commitDrawingContexts(
        drawingContextsRef.current.filter((context) => context.id !== contextId),
      );
    },
    [commitDrawingContexts],
  );

  const updatePickedElementNote = useCallback(
    (contextId: string, note: string) => {
      commitPickedElementContexts(
        composerPickedElementContextsRef.current.map((context) =>
          context.id === contextId ? { ...context, note: note === "" ? null : note } : context,
        ),
      );
    },
    [commitPickedElementContexts, composerPickedElementContextsRef],
  );
  const removePickedElementContext = useCallback(
    (contextId: string) => {
      commitPickedElementContexts(
        composerPickedElementContextsRef.current.filter((context) => context.id !== contextId),
      );
    },
    [commitPickedElementContexts, composerPickedElementContextsRef],
  );
  const removeComposerDraftTranscriptHighlightContext = useComposerDraftStore(
    (store) => store.removeTranscriptHighlightContext,
  );
  const updateComposerDraftTranscriptHighlightContextNote = useComposerDraftStore(
    (store) => store.updateTranscriptHighlightContextNote,
  );

  // ------------------------------------------------------------------
  // Model state
  // ------------------------------------------------------------------
  // Instance-aware projection of the wire provider list. One entry per
  // configured instance (default built-in + any custom `providerInstances.*`),
  // sorted default-first per driver kind for a stable picker order.
  const providerInstanceEntries = useMemo<ReadonlyArray<ProviderInstanceEntry>>(
    () => deriveDisplayProviderInstanceEntries(providerStatuses),
    [providerStatuses],
  );
  // The model controls belong to the thread's own agent; in a room the session
  // slot may hold another agent's runtime.
  const ownSession = settledSession(activeThread);
  const sessionInstanceId = ownSession?.providerInstanceId;
  // The instance the composer targets and its agent, from one rule: the
  // user's unsaved pick, then the session's instance, then the thread's
  // saved one, each only while enabled (resolveComposerProviderSelection).
  const providerSelection = useMemo(
    () =>
      resolveComposerProviderSelection({
        entries: providerInstanceEntries,
        candidates: [
          composerDraft.activeProvider,
          sessionInstanceId,
          activeThreadModelSelection?.instanceId,
          // Only with nothing picked: a pick that is off gives way to the same
          // agent's other account first.
          composerDraft.activeProvider ? null : newThreadInstanceId,
        ],
        lockedProvider,
        fallbackDriverKind: ownSession?.provider ?? ProviderDriverKind.make("codex"),
      }),
    [
      activeThreadModelSelection?.instanceId,
      composerDraft.activeProvider,
      lockedProvider,
      newThreadInstanceId,
      ownSession?.provider,
      sessionInstanceId,
      providerInstanceEntries,
    ],
  );
  const selectedProvider: ProviderDriverKind = lockedProvider ?? providerSelection.driverKind;
  const threadGoal = optimisticGoal !== undefined ? optimisticGoal : (activeThread?.goal ?? null);
  const hasPendingCommandWait = activeThread ? hasWaitingCommandCard(activeThread) : false;
  // A goal Threadlines paused while the thread waits says what for, in the
  // words the sidebar's facts give (a card, or threads at work).
  const goalWaitLabel = useStore((store) =>
    (threadGoal?.waitPause === "paused" || threadGoal?.waitPause === "resuming") &&
    threadGoal.status === "paused" &&
    activeThread
      ? goalWaitPauseLabel({
          ...(selectSidebarThreadSummaryByRef(
            store,
            scopeThreadRef(activeThread.environmentId, activeThread.id),
          ) ?? {}),
          pendingCommandRequest: hasPendingCommandWait,
        })
      : null,
  );
  const goalBarSupported =
    goalControls != null &&
    activeThreadId !== null &&
    onSetThreadGoal !== undefined &&
    onClearThreadGoal !== undefined;
  const goalSupported =
    (canCreateGoal ?? goalControls != null) &&
    activeThreadId !== null &&
    onSetThreadGoal !== undefined &&
    onClearThreadGoal !== undefined;

  const selectedInstanceId = providerSelection.instanceId;

  const { modelOptions: composerModelOptions, selectedModel } = useEffectiveComposerModelState({
    threadRef: composerDraftTarget,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    threadModelSelection: activeThreadModelSelection,
    settings,
  });

  // Resolve the active instance's snapshot by `instanceId` so a custom
  // instance gets its own slash commands, skills, and model list — not
  // the first snapshot for the same driver kind.
  const selectedProviderEntry = useMemo(
    () => providerInstanceEntries.find((entry) => entry.instanceId === selectedInstanceId),
    [providerInstanceEntries, selectedInstanceId],
  );
  const selectedProviderStatus = useMemo(
    () => selectedProviderEntry?.snapshot ?? null,
    [selectedProviderEntry],
  );
  // Heading for the provider section of the `/` menu — the instance's own name
  // when it has one, so custom instances read as themselves.
  const selectedProviderDisplayName = useMemo(
    () =>
      selectedProviderStatus?.displayName?.trim() ||
      getProviderDisplayName(providerStatuses, selectedProvider),
    [providerStatuses, selectedProvider, selectedProviderStatus],
  );
  const {
    isConsumingRateLimitResetCredit,
    requestRateLimitResetCredit,
    rateLimitResetCreditDialog,
  } = useProviderRateLimitResetCredit();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const selectedProviderModels = useMemo<ReadonlyArray<ServerProvider["models"][number]>>(
    () => selectedProviderEntry?.models ?? [],
    [selectedProviderEntry],
  );

  const composerProviderState = useMemo(
    () =>
      getComposerProviderState({
        provider: selectedProvider,
        model: selectedModel,
        models: selectedProviderModels,
        prompt,
        modelOptions: composerModelOptions?.[selectedInstanceId],
      }),
    [
      composerModelOptions,
      prompt,
      selectedInstanceId,
      selectedModel,
      selectedProvider,
      selectedProviderModels,
    ],
  );

  const selectedPromptEffort = composerProviderState.promptEffort;
  const selectedModelOptionsForDispatch = composerProviderState.modelOptionsForDispatch;
  const selectedModelSelection = useMemo<ModelSelection>(
    () => createModelSelection(selectedInstanceId, selectedModel, selectedModelOptionsForDispatch),
    [selectedInstanceId, selectedModel, selectedModelOptionsForDispatch],
  );
  const selectedModelForPicker = selectedModel;
  // Instance-keyed option list so the picker can show each configured
  // instance (built-in + custom) as a first-class sidebar entry. The
  // options are server-reported models plus that exact instance's
  // configured custom models; selected slugs are not injected into lists.
  const modelOptionsByInstance = useMemo<
    ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>
  >(() => {
    const out = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>();
    for (const entry of providerInstanceEntries) {
      out.set(entry.instanceId, getAppModelOptionsForInstance(settings, entry));
    }
    return out;
  }, [providerInstanceEntries, settings]);
  const selectedModelForPickerWithCustomFallback = useMemo(() => {
    const currentOptions = modelOptionsByInstance.get(selectedInstanceId) ?? [];
    return currentOptions.some((option) => option.slug === selectedModelForPicker)
      ? selectedModelForPicker
      : (normalizeModelSlug(selectedModelForPicker, selectedProvider) ?? selectedModelForPicker);
  }, [modelOptionsByInstance, selectedInstanceId, selectedModelForPicker, selectedProvider]);
  const activeModelFallback = useMemo(
    () => deriveActiveModelFallbackState(activeThreadActivities ?? [], activeThread?.latestTurn),
    [activeThread?.latestTurn, activeThreadActivities],
  );

  // Rooms: which agent the next message goes to, picked in the model picker.
  // A new thread can take agents too; its first message brings them along.
  const roomsShown = roomsEnabled && activeThread !== undefined;
  const chosenRoomRecipientId = useRoomRecipientStore(
    (state) => state.chosen[scopedThreadKey(routeThreadRef)],
  );
  const isUnavailableRoomInstanceId = useCallback(
    (instanceId: ProviderInstanceId) =>
      isUnavailableOrRetiredInstanceId(instanceId, providerInstanceEntries),
    [providerInstanceEntries],
  );
  const roomRecipientId =
    activeThread !== undefined
      ? resolveRoomRecipient(activeThread, chosenRoomRecipientId, {
          isUnavailableInstanceId: isUnavailableRoomInstanceId,
          ownModelSelection: selectedModelSelection,
        })
      : null;
  // Start the agent this message is for while it's being written, so it's
  // ready when sent. Picked the way sending
  // picks it, Rooms switch included.
  const warmUpRoute =
    activeThread !== undefined
      ? resolveRoomSend({
          enabled: roomsEnabled,
          thread: activeThread,
          threadRef: routeThreadRef,
          isUnavailableInstanceId: isUnavailableRoomInstanceId,
          ownModelSelection: selectedModelSelection,
        })
      : null;
  const [composerFocusState, setComposerFocusState] = useState<{
    readonly focused: boolean;
    readonly epoch: number;
  }>({ focused: false, epoch: 0 });
  const handleComposerEditorFocusCapture = useCallback(() => {
    setComposerFocusState((prev) => ({ focused: true, epoch: prev.epoch + 1 }));
  }, []);
  const handleComposerEditorBlurCapture = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setComposerFocusState((prev) =>
        prev.focused ? { focused: false, epoch: prev.epoch } : prev,
      );
    }
  }, []);
  const warmUpModelSelection = warmUpRoute?.modelSelection ?? selectedModelSelection;
  useAgentWarmUp(
    environmentId,
    {
      enabled:
        settings.startAgentsWhileTyping !== false &&
        threadLocked === null &&
        !isUnavailableRoomInstanceId(warmUpModelSelection.instanceId),
      threadId: activeThread?.id ?? null,
      serverThreadExists,
      ...(draftWarmUp !== undefined ? { draft: draftWarmUp } : {}),
      // Background work counts: a message to another agent then goes on the
      // side, not to that agent's own session.
      turnActive:
        phase === "running" ||
        (activeThread !== undefined && getThreadInFlightStatus(activeThread) !== null) ||
        isWaitingOnBackgroundTasks(activeThread?.latestTurn ?? null, activeThread?.session ?? null),
      participantId: warmUpRoute?.recipient?.id ?? null,
      modelSelection: warmUpModelSelection,
      runtimeMode,
      interactionMode,
    },
    prompt,
    composerFocusState,
  );
  // "Send when done" picked for the message being written; asking now is the
  // default for each new one.
  const roomTurnId = activeThread?.latestTurn?.turnId;
  const roomWaitChosen = useRoomRecipientStore((state) =>
    isRoomWaitChosen(state.waitChosen, routeThreadRef, roomTurnId),
  );
  const handleRoomDeliveryChange = useCallback(
    (delivery: FollowUpDelivery) =>
      useRoomRecipientStore.getState().chooseWait(routeThreadRef, roomTurnId, delivery === "queue"),
    [routeThreadRef, roomTurnId],
  );
  // An added agent keeps the model and reasoning it joined with; the model and
  // reasoning controls belong to the thread's own agent. Capabilities that
  // apply to the outgoing message (images, Build/Plan, Codex `$` skills, and
  // Claude's `ultracode` hint) follow the addressed agent in a room.
  const addressingRoomAgent = roomsShown && roomRecipientId !== null;
  const addressedRoomAgent =
    addressingRoomAgent && activeThread
      ? (activeThread.participants ?? []).find((entry) => entry.id === roomRecipientId)
      : undefined;
  const addressedRoomAgentEntry = addressedRoomAgent
    ? providerInstanceEntries.find(
        (entry) => entry.instanceId === addressedRoomAgent.modelSelection.instanceId,
      )
    : undefined;
  const targetProvider: ProviderDriverKind =
    addressedRoomAgentEntry?.driverKind ?? selectedProvider;
  const targetInstanceId: ProviderInstanceId =
    addressedRoomAgentEntry?.instanceId ?? selectedInstanceId;
  const targetProviderModels: ReadonlyArray<ServerProvider["models"][number]> =
    addressedRoomAgentEntry?.models ?? selectedProviderModels;
  const targetModel: string = addressedRoomAgent?.modelSelection.model ?? selectedModel;
  // Claude runs a message holding "ultracode" as a workflow; the composer says
  // so as it is typed (and offers to send it as plain text instead).
  const workflowKeywordActive =
    targetProvider === CLAUDE_AGENT_PROVIDER && containsWorkflowKeyword(prompt);
  const projectSkillsQuery = useQuery(
    providerSkillsQueryOptions({
      environmentId,
      cwd: gitCwd,
      providerInstanceId: targetInstanceId,
      enabled: targetProvider === CODEX_AGENT_PROVIDER,
    }),
  );
  // Gate on Codex even when reading the query result: React Query still serves
  // cached data for a disabled query when another query (such as Antigravity's
  // slash-skills query) populates the same instance/workspace key.
  const composerSkills =
    targetProvider === CODEX_AGENT_PROVIDER
      ? (projectSkillsQuery.data?.skills ?? EMPTY_PROVIDER_SKILLS)
      : EMPTY_PROVIDER_SKILLS;
  const composerPlugins =
    targetProvider === CODEX_AGENT_PROVIDER ? projectSkillsQuery.data?.plugins : undefined;
  // `$skill` is Codex-native, so a draft carried to another provider sends its
  // chips as literal words. Chips read this to warn; the list only counts as
  // authoritative once Codex's skills have actually loaded.
  const composerSkillAvailability = useMemo<ComposerSkillAvailability>(
    () => ({
      pluginLabels: new Map(
        composerPlugins?.map((plugin) => [plugin.id, plugin.displayName ?? plugin.name]),
      ),
      knownSkillNames: new Set(
        composerSkills.filter((skill) => skill.enabled).map((skill) => skill.name),
      ),
      authoritative:
        targetProvider !== CODEX_AGENT_PROVIDER || projectSkillsQuery.data !== undefined,
      staleReason:
        targetProvider === CODEX_AGENT_PROVIDER
          ? "Skill not found in this workspace"
          : "Not available with the selected provider",
    }),
    [composerSkills, composerPlugins, projectSkillsQuery.data, targetProvider],
  );
  const selectedModelSupportsImages = useMemo(
    () => providerModelAcceptsImages(targetProviderModels, targetModel, targetProvider),
    [targetProvider, targetProviderModels, targetModel],
  );
  const holdsUnseenPicture =
    (composerDrawingContexts.length > 0 ||
      composerAttachments.some((attachment) => attachment.type === "image")) &&
    !providerModelSupportsInputModality(targetProviderModels, targetModel, targetProvider, "image");
  // A device recording asks before it attaches screenshots to this thread.
  useEffect(() => {
    publishComposerImageSupport(scopedThreadKey(routeThreadRef), selectedModelSupportsImages);
  }, [routeThreadRef, selectedModelSupportsImages]);
  const composerProviderControls = useMemo(
    () => ({
      showInteractionModeToggle: getProviderInteractionModeToggle(providerStatuses, targetProvider),
    }),
    [providerStatuses, targetProvider],
  );
  const roomWorkingId =
    activeThread?.session?.orchestrationStatus === "running" ||
    activeThread?.session?.orchestrationStatus === "starting"
      ? (activeThread.session.participantId ?? null)
      : undefined;
  // Every agent in a room by the name the model picker shows; null outside
  // rooms. The thread's own agent is named by the model its next message will
  // use: the one picked here, which the thread takes on when it is sent.
  const roomAgentLabels = useMemo(
    () =>
      roomsShown && activeThread && hasRoomHistory(activeThread)
        ? buildRoomAgentLabels(
            {
              modelSelection: selectedModelSelection,
              participants: activeThread.participants,
              agentRole: activeThread.agentRole,
            },
            providerInstanceEntries,
            (model, entry) => getPickerModelName(model, entry.driverKind),
          )
        : null,
    [
      selectedModelSelection,
      activeThread?.participants,
      activeThread?.agentRole,
      providerInstanceEntries,
      roomsShown,
    ],
  );
  const [reviewThreadKey, setReviewThreadKey] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<PendingRoomRemoval | null>(null);
  const [isComposerModelPickerOpen, setIsComposerModelPickerOpen] = useState(false);
  const roomAgents = useRoomAgents({
    onRemoveWithQueue: (row, messages) => {
      setIsComposerModelPickerOpen(false);
      setPendingRemoval({ threadKey: scopedThreadKey(routeThreadRef), row, messages });
    },
    threadRef: routeThreadRef,
    // Until the thread exists on the server, its agents live in its draft;
    // while its first message is on its way, they wait.
    draftTarget: isLocalDraftThread && !serverThreadExists ? composerDraftTarget : null,
    frozen: isLocalDraftThread && isSendBusy,
    thread: activeThread ?? NO_ROOM_THREAD,
    primaryModelSelection: selectedModelSelection,
    instanceEntries: providerInstanceEntries,
    workingId: roomWorkingId,
    sideTurns: activeThread?.sideTurns,
  });
  const { addRoomAgent } = useStableHandlers({ addRoomAgent: roomAgents.add });
  // An agent's invite waiting for the user, with every agent it names. Shown
  // whether or not this device shows rooms: the thread waits on it either way.
  const pendingInvite = useMemo(
    () =>
      activeThread?.agentRequests && awaitingInvite(activeThread.agentRequests) !== undefined
        ? pendingRoomInvite(
            activeThread,
            buildRoomAgentLabels(
              {
                modelSelection: activeThread.modelSelection,
                participants: activeThread.participants,
                agentRole: activeThread.agentRole,
              },
              providerInstanceEntries,
              (model, entry) => getPickerModelName(model, entry.driverKind),
            ),
          )
        : null,
    [activeThread, providerInstanceEntries],
  );
  // Threads the agent asked to start, waiting for the user's yes (child
  // threads, "Ask me first"). The thread waits on it like on an invite.
  const pendingChildThreadStarts = useMemo(
    () =>
      activeThread
        ? pendingChildThreads(activeThread, providerInstanceEntries, (model, entry) =>
            getPickerModelName(model, entry.driverKind),
          )
        : null,
    [activeThread, providerInstanceEntries],
  );
  // Keep the scheduler's queue order. Deletion needs a decision even on Automatic.
  const pendingScheduleRequest = useScheduledTasksStore((state) =>
    state.byEnvironment[routeThreadRef.environmentId]?.requests?.find(
      (request) => request.threadId === routeThreadRef.threadId,
    ),
  );
  // Settings the agent asked to change (`settings_change`): on its card until
  // the user answers, and while the change is being made.
  const pendingSettingsChange = useMemo(
    () => shownSettingsChange(activeThread?.settingsRequests),
    [activeThread?.settingsRequests],
  );
  const peerMessages = activeThread?.peerMessages;
  const pendingPeerMessage = peerMessages?.pending[0];
  const latestPeerReceipt = peerMessages?.receipts.at(-1);
  const peerSenderAgent = pendingPeerMessage
    ? roomAgentLabels?.get(roomAgentKey(pendingPeerMessage.participantId))?.name
    : undefined;
  // Keys the agent asked for (`secret_request`): one card at a time, the
  // oldest first, named for the agent that asked as the room names it.
  const pendingSecretRequest = useMemo(() => {
    const docked = dockedSecretRequest(activeThread?.secretRequests);
    if (docked === null || activeThread === undefined) return null;
    const modelDisplayName: Parameters<typeof roomModelName>[2] = (model, entry) =>
      getPickerModelName(model, entry.driverKind);
    const labels = buildRoomAgentLabels(
      {
        modelSelection: activeThread.modelSelection,
        participants: activeThread.participants,
        agentRole: activeThread.agentRole,
      },
      providerInstanceEntries,
      modelDisplayName,
    );
    const agentName =
      labels?.get(roomAgentKey(docked.request.participantId))?.name ??
      roomModelName(activeThread.modelSelection, providerInstanceEntries, modelDisplayName);
    return { ...docked, agentName };
  }, [activeThread, providerInstanceEntries]);
  // A thread the agent asked another computer to start, waiting for that
  // computer's user: the card that decides it sits here, in the thread that
  // asked, where the conversation says why.
  const pendingLinkRequests = usePendingLinkRequests();
  const pendingRemoteStart = useMemo(
    () =>
      activeThread
        ? (pendingLinkRequests.find(
            ({ request }) =>
              request.parentEnvironmentId === activeThread.environmentId &&
              request.parentThreadId === activeThread.id,
          ) ?? null)
        : null,
    [activeThread, pendingLinkRequests],
  );
  const hasChatReadCard = useHasChatReadCard(routeThreadRef);
  // The agents "@" offers in a room, first in the menu above files. Picking
  // one sends the message to it, like the agent picker.
  const roomMentionAgents = useMemo(() => {
    // Only while another agent is in the thread: with all of them gone, "@"
    // is for files again.
    if (roomAgentLabels === null || activeThread === undefined || !isRoom(activeThread)) {
      return [];
    }
    return roomAgents.rows
      .filter((row) => !isUnavailableRoomInstanceId(row.modelSelection.instanceId))
      .map((row) => ({
        participantId: row.id,
        name: row.name,
        entry: row.entry,
        status: row.status ?? (row.isMain ? "main" : ""),
      }));
  }, [activeThread, isUnavailableRoomInstanceId, roomAgentLabels, roomAgents.rows]);
  const activeFallbackModelDisplayName = useMemo(() => {
    if (!activeModelFallback) {
      return null;
    }
    return formatModelDisplayName(
      activeModelFallback.activeModel,
      modelOptionsByInstance.get(selectedInstanceId) ?? [],
    );
  }, [activeModelFallback, modelOptionsByInstance, selectedInstanceId]);

  // ------------------------------------------------------------------
  // Context window
  // ------------------------------------------------------------------
  // See recipientAgentId below: in a room it follows the agent being addressed.

  // ------------------------------------------------------------------
  // Composer-local state
  // ------------------------------------------------------------------
  const [composerCursor, setComposerCursor] = useState(() =>
    collapseExpandedComposerCursor(prompt, prompt.length),
  );
  const [composerTrigger, setComposerTrigger] = useState<ComposerTrigger | null>(() =>
    detectComposerTrigger(prompt, prompt.length),
  );
  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const [composerHighlightedSearchKey, setComposerHighlightedSearchKey] = useState<string | null>(
    null,
  );
  const [isDragOverComposer, setIsDragOverComposer] = useState(false);
  const [isComposerPrimaryActionsCompact, setIsComposerPrimaryActionsCompact] = useState(false);
  const [isGoalEditorOpen, setIsGoalEditorOpen] = useState(false);
  const [goalEditorFocusField, setGoalEditorFocusField] =
    useState<GoalEditorFocusField>("objective");
  const [isThemePickerOpen, setIsThemePickerOpen] = useState(false);
  // The new-theme hint shows while the draft starts with its sentence (New
  // theme in /theme or in Settings put it there), until its ✕; it goes once
  // the sentence is sent or cleared, and a new sentence brings it back.
  const [newThemeHintDismissed, setNewThemeHintDismissed] = useState(false);
  const draftAsksForTheme = prompt.startsWith(NEW_THEME_PROMPT.trimEnd());
  const showNewThemeHint = draftAsksForTheme && !newThemeHintDismissed;
  if (newThemeHintDismissed && !draftAsksForTheme) setNewThemeHintDismissed(false);
  const goalBarVisible = goalBarSupported && (threadGoal !== null || isGoalEditorOpen);
  // Commands this thread will act on: the built-ins plus whatever the selected
  // provider reports. The editor tints the leading token so typed-past-the-menu
  // commands still read as commands.
  // The provider's part of the `/` list describes the agent the next message
  // goes to: in a room, an added agent's own provider, its skills and, for an
  // agent that lists its own commands per session (Antigravity), the list its
  // running session put on that provider's status.
  const slashRecipientId = addressingRoomAgent ? roomRecipientId : null;
  const slashRecipientInstanceId =
    slashRecipientId === null
      ? undefined
      : (activeThread?.participants ?? []).find((entry) => entry.id === slashRecipientId)
          ?.modelSelection.instanceId;
  const slashAgent = composerSlashAgent({
    threadId: activeThread?.id ?? null,
    recipient:
      slashRecipientId !== null && slashRecipientInstanceId !== undefined
        ? { id: slashRecipientId, instanceId: slashRecipientInstanceId }
        : null,
    entries: providerInstanceEntries,
    selected: {
      status: selectedProviderStatus,
      driverKind: selectedProvider,
      label: selectedProviderDisplayName,
    },
  });
  const slashProviderStatus = slashAgent.status;
  const slashProvider = slashAgent.driverKind;
  const slashProviderLabel = slashAgent.label;
  const slashProjectSkillsQuery = useQuery(
    providerSkillsQueryOptions({
      environmentId,
      cwd: gitCwd,
      providerInstanceId: slashProviderStatus?.instanceId ?? null,
      enabled: slashProviderStatus?.slashSkills === true,
    }),
  );
  const sessionCommands = sessionSlashCommands(slashProviderStatus, slashAgent.sessionKey);
  const providerSlashList = useMemo(
    () =>
      composerProviderSlashList({
        provider: slashProviderStatus,
        sessionCommands,
        projectSkills: slashProjectSkillsQuery.data?.skills,
        threadlinesCommands: goalSupported
          ? THREADLINES_SLASH_COMMANDS_WITH_GOAL
          : THREADLINES_SLASH_COMMANDS,
      }),
    [goalSupported, sessionCommands, slashProjectSkillsQuery.data, slashProviderStatus],
  );
  // Codex's `$` skills follow the addressed agent (empty for non-Codex agents).
  const slashListCodexSkills = composerSkills;
  const recognizedSlashCommands = useMemo(
    () => [
      "plan",
      "default",
      ...(goalSupported ? ["goal"] : []),
      ...providerSlashList.commands.map((command) => command.name),
      ...providerSlashList.slashSkills.map((skill) => skill.name),
    ],
    [goalSupported, providerSlashList],
  );

  useEffect(() => {
    setIsGoalEditorOpen(false);
  }, [activeThreadId]);
  const [, setIsComposerFocused] = useState(false);
  const [isCapturingScreenshot, setIsCapturingScreenshot] = useState(false);
  const isMobileViewport = useIsPhoneViewport();
  // Keep the real editor mounted on phones; the one-line proxy is fragile with mobile browser focus.
  const isComposerCollapsedMobile = false;

  // ------------------------------------------------------------------
  // Refs
  // ------------------------------------------------------------------
  const composerEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const imageFileInputRef = useRef<HTMLInputElement>(null);
  const attachmentFileInputRef = useRef<HTMLInputElement>(null);
  const cameraFileInputRef = useRef<HTMLInputElement>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const composerFormHeightRef = useRef(0);
  const composerSelectLockRef = useRef(false);
  const composerMenuOpenRef = useRef(false);
  const composerMenuItemsRef = useRef<ComposerCommandItem[]>([]);
  const activeComposerMenuItemRef = useRef<ComposerCommandItem | null>(null);
  const composerBlurFrameRef = useRef<number | null>(null);
  const mobileComposerExpandFrameRef = useRef<number | null>(null);
  const mobileComposerExpandReleaseFrameRef = useRef<number | null>(null);
  const mobileComposerExpandInFlightRef = useRef(false);

  // ------------------------------------------------------------------
  // Derived: composer send state
  // ------------------------------------------------------------------
  const composerAttachmentSlotCount = composerDraftAttachmentCount(composerDraft);
  const composerSendState = useMemo(
    () =>
      deriveComposerSendState({
        prompt,
        attachmentCount: composerAttachmentSlotCount,
        terminalContexts: composerTerminalContexts,
        transcriptHighlightContexts: composerTranscriptHighlightContexts,
        fileSelectionContextCount: composerFileSelectionContexts.length,
        pickedElementContextCount: composerPickedElementContexts.length,
        drawingContextCount: composerDrawingContexts.length,
      }),
    [
      composerAttachmentSlotCount,
      composerTerminalContexts,
      composerTranscriptHighlightContexts,
      composerFileSelectionContexts.length,
      composerPickedElementContexts.length,
      composerDrawingContexts.length,
      prompt,
    ],
  );

  // ------------------------------------------------------------------
  // Derived: composer trigger / menu
  // ------------------------------------------------------------------
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const pathTriggerQuery = composerTrigger?.kind === "path" ? composerTrigger.query : "";
  const isPathTrigger = composerTriggerKind === "path" && canReferenceWorkspaceFiles;
  const [debouncedPathQuery, composerPathQueryDebouncer] = useDebouncedValue(
    pathTriggerQuery,
    { wait: COMPOSER_PATH_QUERY_DEBOUNCE_MS },
    (debouncerState) => ({ isPending: debouncerState.isPending }),
  );
  const effectivePathQuery = pathTriggerQuery.length > 0 ? debouncedPathQuery : "";
  const workspaceEntriesQuery = useQuery(
    projectSearchEntriesQueryOptions({
      environmentId,
      cwd: gitCwd,
      query: effectivePathQuery,
      enabled: isPathTrigger,
      allowEmptyQuery: true,
      limit: 80,
    }),
  );
  const workspaceEntries = workspaceEntriesQuery.data?.entries ?? EMPTY_PROJECT_ENTRIES;

  const composerMenuItems = useMemo<ComposerCommandItem[]>(() => {
    if (!composerTrigger) return [];
    if (composerTrigger.kind === "path") {
      const agentItems = matchRoomAgents(roomMentionAgents, composerTrigger.query).map(
        (agent): ComposerCommandItem => ({
          id: `agent:${roomAgentKey(agent.participantId)}`,
          type: "room-agent",
          participantId: agent.participantId,
          entry: agent.entry,
          label: agent.name,
          description: agent.status,
        }),
      );
      const pathItems = workspaceEntries.map((entry): ComposerCommandItem => ({
        id: `path:${entry.kind}:${entry.path}`,
        type: "path",
        path: entry.path,
        pathKind: entry.kind,
        label: basenameOfPath(entry.path),
        description: entry.parentPath ?? "",
      }));
      const query = composerTrigger.query.toLowerCase();
      // Leave the first files visible when @ opens without a search.
      const plugins = (composerPlugins ?? [])
        .filter(
          (plugin) =>
            plugin.name.toLowerCase().includes(query) ||
            plugin.displayName?.toLowerCase().includes(query),
        )
        .slice(0, query ? undefined : 3)
        .map((plugin): ComposerCommandItem => ({
          type: "plugin",
          id: "plugin:" + plugin.id,
          path: "plugin://" + plugin.id,
          label: plugin.displayName ?? plugin.name,
          description: plugin.marketplaceName ?? plugin.id,
        }));
      return [...agentItems, ...plugins, ...pathItems];
    }
    if (composerTrigger.kind === "slash-command") {
      const builtInSlashCommandItems = [
        {
          id: "slash:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: "Switch response model for this thread",
        },
        ...(goalSupported
          ? [
              {
                id: "slash:goal",
                type: "slash-command",
                command: "goal",
                label: "/goal",
                description: threadGoal
                  ? "Edit this thread's long-running goal"
                  : "Set a long-running goal for this thread",
              } satisfies Extract<ComposerCommandItem, { type: "slash-command" }>,
            ]
          : []),
        {
          id: "slash:plan",
          type: "slash-command",
          command: "plan",
          label: "/plan",
          description: "Switch this thread into plan mode",
        },
        {
          id: "slash:theme",
          type: "slash-command",
          command: "theme",
          label: "/theme",
          description: "Change how Threadlines looks",
        },
        {
          id: "slash:default",
          type: "slash-command",
          command: "default",
          label: "/default",
          description: "Switch this thread back to normal build mode",
        },
      ] satisfies ReadonlyArray<Extract<ComposerCommandItem, { type: "slash-command" }>>;
      const providerSlashCommandItems = providerSlashList.commands
        // Claude lists its own /goal; the goal bar's stands in for it.
        .filter((command) => !(goalSupported && command.name === "goal"))
        .map((command) => ({
          id: `provider-slash-command:${slashProvider}:${command.name}`,
          type: "provider-slash-command" as const,
          provider: slashProvider,
          command,
          label: `/${command.name}`,
          description: command.description ?? command.input?.hint ?? "Run provider command",
        }));
      const query = composerTrigger.query.trim().toLowerCase();
      const slashCommandItems = [...builtInSlashCommandItems, ...providerSlashCommandItems];
      const rankedCommandItems = query
        ? searchSlashCommandItems(slashCommandItems, query)
        : slashCommandItems;
      // Skills are ranked in their own list and appended after the commands —
      // the two kinds score on different scales, so a shared ranker would
      // interleave them arbitrarily.
      const skillItems = [
        ...buildComposerSkillItems(
          searchProviderSkills(slashListCodexSkills, query),
          targetProvider,
        ),
        ...buildComposerSkillItems(
          searchProviderSkills(providerSlashList.slashSkills, query),
          slashProvider,
          "slash",
        ),
      ];
      // The menu shows labeled sections even while filtering, so keyboard
      // order must match section order: built-ins, provider commands, plugin
      // skills, skills. Ranking is preserved within each section.
      return [
        ...rankedCommandItems.filter((item) => item.type === "slash-command"),
        ...rankedCommandItems.filter(
          (item) =>
            item.type === "provider-slash-command" && !isPluginSkillCommandName(item.command.name),
        ),
        ...rankedCommandItems.filter(
          (item) =>
            item.type === "provider-slash-command" && isPluginSkillCommandName(item.command.name),
        ),
        ...skillItems,
      ];
    }
    if (composerTrigger.kind === "skill") {
      return buildComposerSkillItems(
        searchProviderSkills(composerSkills, composerTrigger.query),
        targetProvider,
      );
    }
    return [];
  }, [
    composerSkills,
    composerPlugins,
    composerTrigger,
    goalSupported,
    providerSlashList,
    roomMentionAgents,
    slashListCodexSkills,
    slashProvider,
    targetProvider,
    threadGoal,
    workspaceEntries,
  ]);

  const composerMenuOpen = Boolean(composerTrigger);
  const composerMenuAnchorRef = useRef<HTMLDivElement>(null);
  const composerMenuRoom = useComposerMenuRoom(composerMenuAnchorRef, composerMenuOpen);
  const composerMenuSearchKey = composerTrigger
    ? `${composerTrigger.kind}:${composerTrigger.query.trim().toLowerCase()}`
    : null;
  const activeComposerMenuItem = useMemo(() => {
    const activeItemId = resolveComposerMenuActiveItemId({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
    });
    return composerMenuItems.find((item) => item.id === activeItemId) ?? null;
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuSearchKey,
  ]);

  composerMenuOpenRef.current = composerMenuOpen;
  composerMenuItemsRef.current = composerMenuItems;
  activeComposerMenuItemRef.current = activeComposerMenuItem;

  const nonPersistedComposerImageIdSet = useMemo(
    () => new Set(nonPersistedComposerImageIds),
    [nonPersistedComposerImageIds],
  );
  const failedHydrationAttachments = useMemo(() => {
    if (composerDraft.failedHydrationAttachmentIds.length === 0) return [];
    const failedIds = new Set(composerDraft.failedHydrationAttachmentIds);
    return composerDraft.persistedAttachments.filter((attachment) => failedIds.has(attachment.id));
  }, [composerDraft.failedHydrationAttachmentIds, composerDraft.persistedAttachments]);
  const failedHydrationDrawings = useMemo(() => {
    if (composerDraft.failedHydrationDrawingContextIds.length === 0) return [];
    const failedIds = new Set(composerDraft.failedHydrationDrawingContextIds);
    return composerDraft.persistedDrawingContexts.filter((drawing) => failedIds.has(drawing.id));
  }, [composerDraft.failedHydrationDrawingContextIds, composerDraft.persistedDrawingContexts]);

  const isComposerApprovalState = activePendingApproval !== null;
  const hasBlockingQuestion = pendingUserInputs.some((input) => input.isBlocking !== false);
  // A blocking question owns the composer: the editor and toolbar give way to a
  // thin row that keeps the saved draft visible and Stop reachable.
  const isComposerBlockedByQuestion = hasBlockingQuestion && !isComposerApprovalState;
  const hasActiveTurn =
    phase === "running" ||
    activeThread?.session?.activeTurnId != null ||
    activeThread?.latestTurn?.state === "running";
  // A settled turn can leave the thread live: it waits on a command or an
  // agent. Stop must still reach that, or a thread whose agent can't answer
  // (a usage limit, an error) stays live with no way to end it.
  const isWaitingOnBackgroundWork =
    !hasActiveTurn &&
    isWaitingOnBackgroundTasks(activeThread?.latestTurn ?? null, activeThread?.session ?? null);
  const hasComposerHeader =
    isComposerApprovalState ||
    pendingUserInputs.length > 0 ||
    (showPlanFollowUpPrompt && activeProposedPlan !== null);
  const showCollapsedMobilePromptRow =
    isComposerCollapsedMobile && !isComposerApprovalState && pendingUserInputs.length === 0;
  // Turns whose suggestions the user already acted on (by sending a follow-up
  // or pressing Escape). Kept as a set so dismissing a second room agent's
  // suggestion does not bring back an earlier agent's dismissed suggestion, and
  // suppresses post-submit flash until a newer turn registers.
  const [dismissedSuggestionTurnIds, setDismissedSuggestionTurnIds] = useState<ReadonlySet<TurnId>>(
    () => new Set(),
  );
  const dismissSuggestionTurn = useCallback((turnId: TurnId | null | undefined) => {
    if (turnId == null) {
      return;
    }
    setDismissedSuggestionTurnIds((previous) => {
      if (previous.has(turnId)) {
        return previous;
      }
      const next = new Set(previous);
      next.add(turnId);
      return next;
    });
  }, []);
  const queuedFollowUpCount = activeThread?.queuedFollowUps?.length ?? 0;

  const composerFooterHasWideActions = showPlanFollowUpPrompt;
  const composerFooterActionLayoutKey = useMemo(() => {
    if (phase === "running") {
      return `running:${composerSendState.hasSendableContent}:${isSendBusy}:${isConnecting}`;
    }
    if (showPlanFollowUpPrompt) {
      return prompt.trim().length > 0 || composerSendState.hasSendableContent
        ? "plan:refine"
        : `plan:implement:${isWaitingOnBackgroundWork}`;
    }
    return `idle:${composerSendState.hasSendableContent}:${isSendBusy}:${isConnecting}:${isPreparingWorktree}`;
  }, [
    composerSendState.hasSendableContent,
    isConnecting,
    isPreparingWorktree,
    isSendBusy,
    isWaitingOnBackgroundWork,
    phase,
    prompt,
    showPlanFollowUpPrompt,
  ]);

  const isComposerMenuLoading =
    (isPathTrigger &&
      ((pathTriggerQuery.length > 0 && composerPathQueryDebouncer.state.isPending) ||
        (targetProvider === CODEX_AGENT_PROVIDER && projectSkillsQuery.isLoading) ||
        workspaceEntriesQuery.isLoading ||
        workspaceEntriesQuery.isFetching)) ||
    (composerTriggerKind === "skill" &&
      (projectSkillsQuery.isLoading || projectSkillsQuery.isFetching));
  const composerMenuEmptyState = useMemo(() => {
    if (composerTriggerKind === "skill") {
      if (projectSkillsQuery.isError) {
        return "Could not load skills for this project and provider.";
      }
      return "No skills found. Try / to browse provider commands.";
    }
    if (composerTriggerKind === "path") {
      if (!canReferenceWorkspaceFiles) {
        return "Continue this chat in a project to reference workspace files.";
      }
      if (workspaceEntriesQuery.isError) {
        return "Could not load files and folders from this workspace.";
      }
      return pathTriggerQuery.trim().length === 0
        ? "No files or folders are available in this workspace."
        : composerPlugins?.length
          ? "No matching files, folders or plugins."
          : "No matching files or folders.";
    }
    return "No matching command.";
  }, [
    composerTriggerKind,
    composerPlugins,
    canReferenceWorkspaceFiles,
    pathTriggerQuery,
    projectSkillsQuery.isError,
    workspaceEntriesQuery.isError,
  ]);
  const composerCapabilityHint = useMemo(
    () =>
      buildComposerCapabilityHint({
        canReferenceFiles: canReferenceWorkspaceFiles,
        canInvokeSkills: composerSkills.some((skill) => skill.enabled),
        canMentionAgents: roomMentionAgents.length > 0,
      }),
    [canReferenceWorkspaceFiles, composerSkills, roomMentionAgents.length],
  );
  // The project's lead chat invites work by name.
  const leadProjectName = useStore((state) => readLeadProjectName(state, routeThreadRef));
  const defaultComposerPlaceholder = useMemo(
    () =>
      buildDefaultComposerPlaceholder({
        canReferenceFiles: canReferenceWorkspaceFiles,
        canInvokeSkills: composerSkills.some((skill) => skill.enabled),
        canMentionAgents: roomMentionAgents.length > 0,
        recipientName: roomsShown && roomAgents.inRoom ? roomAgents.recipient.name : undefined,
        leadProjectName: leadProjectName ?? undefined,
      }),
    [
      leadProjectName,
      canReferenceWorkspaceFiles,
      composerSkills,
      roomAgents.inRoom,
      roomAgents.recipient.name,
      roomMentionAgents.length,
      roomsShown,
    ],
  );

  // ------------------------------------------------------------------
  // Provider traits UI
  // ------------------------------------------------------------------
  const ownWorkflowRunning = (activeThread?.workflowRuns ?? []).some(
    (run) => run.status === "running" && run.owner.participantId === null,
  );
  // The thread's own agent keeps its options in the composer draft, sticky
  // for its next turn.
  const ownTraitsTarget: ModelPickerTraitsTarget | null =
    routeKind === "server"
      ? {
          provider: selectedProvider,
          instanceId: selectedInstanceId,
          models: selectedProviderModels,
          model: selectedModel,
          modelOptions: composerModelOptions?.[selectedInstanceId],
          threadRef: routeThreadRef,
        }
      : routeKind === "draft" && draftId
        ? {
            provider: selectedProvider,
            instanceId: selectedInstanceId,
            models: selectedProviderModels,
            model: selectedModel,
            modelOptions: composerModelOptions?.[selectedInstanceId],
            draftId,
          }
        : null;
  // In a room, only while the thread's own agent is the one working; and
  // while a workflow the thread's own agent started is still going, since
  // that is Ultracode's work too after the turn has ended.
  const ownTraitsWorking = (hasActiveTurn && roomWorkingId == null) || ownWorkflowRunning;
  // An added agent keeps its own reasoning and the like. Picking them here
  // holds them until the next turn for that agent, which carries them.
  const pendingRoomAgentOptions = useRoomAgentOptions(routeThreadRef, roomRecipientId);
  const roomAgentTraitsProps =
    addressedRoomAgent && addressedRoomAgentEntry
      ? {
          provider: addressedRoomAgentEntry.driverKind,
          instanceId: addressedRoomAgent.modelSelection.instanceId,
          models: addressedRoomAgentEntry.models,
          model: addressedRoomAgent.modelSelection.model,
          modelOptions: pendingRoomAgentOptions ?? addressedRoomAgent.modelSelection.options,
          working: roomWorkingId != null && roomWorkingId === addressedRoomAgent.id,
          onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) =>
            roomAgents.pickOptions(addressedRoomAgent.id, next ?? []),
        }
      : null;
  const showRoomAgentTraits =
    roomAgentTraitsProps !== null && shouldRenderTraitsControls(roomAgentTraitsProps);
  // The settings panel and its button describe the agent the next message
  // goes to: an addressed room agent, else the thread's own.
  const settingsTraitsTarget: ModelPickerTraitsTarget | null = addressingRoomAgent
    ? showRoomAgentTraits
      ? roomAgentTraitsProps
      : null
    : ownTraitsTarget !== null && shouldRenderTraitsControls(ownTraitsTarget)
      ? ownTraitsTarget
      : null;
  const settingsTraitsWorking = addressingRoomAgent
    ? (roomAgentTraitsProps?.working ?? false)
    : ownTraitsWorking;

  // The access level is the thread's, and each agent runs it at what its own
  // agent and model offer, so the controls describe the agent the next message
  // goes to: an addressed room agent, else the thread's own.
  const accessAgentInstanceId =
    addressedRoomAgent && addressedRoomAgentEntry ? addressedRoomAgentEntry.instanceId : null;
  const accessAgentModel = addressedRoomAgent?.modelSelection.model ?? null;
  const mayAllowRequests = useMayAllowRequests(environmentId);
  // A chat that hasn't started has no access to raise.
  const accessCeiling =
    mayAllowRequests || routeKind !== "server" ? null : (activeThread?.runtimeMode ?? null);
  const accessLevel = useMemo(() => {
    const entry =
      accessAgentInstanceId === null
        ? undefined
        : providerInstanceEntries.find(
            (candidate) => candidate.instanceId === accessAgentInstanceId,
          );
    return deriveAccessLevel({
      providers: providerStatuses,
      provider: entry?.driverKind ?? selectedProvider,
      snapshot: entry ? entry.snapshot : selectedProviderStatus,
      models: entry?.models ?? selectedProviderModels,
      model: entry ? accessAgentModel : selectedModel,
      mode: runtimeMode,
      ceiling: accessCeiling,
    });
  }, [
    accessAgentInstanceId,
    accessAgentModel,
    accessCeiling,
    providerInstanceEntries,
    providerStatuses,
    runtimeMode,
    selectedModel,
    selectedProvider,
    selectedProviderModels,
    selectedProviderStatus,
  ]);

  // Build/Plan and the access level get buttons of their own beside the model
  // button on desktop; on phones they live in the model button's panel, and
  // Plan shows as the composer's blue ring.
  const runControlsOnRow = !isMobileViewport;

  // What the settings button says besides the model: the effort and Fast Mode.
  const settingsTriggerSummary = modelPickerTriggerSummary(
    settingsTraitsTarget,
    settingsTraitsWorking,
  );

  // Build/Plan and access, on the row's own buttons or in the panel. The
  // panel's rows keep focus there, so several settings can change in one
  // visit; the row's buttons put the cursor back in the prompt.
  // Kept while their values hold, so the row's buttons skip the composer's
  // redraws while a reply streams.
  const modeControl = useStableHandlers<ComposerModeControl | null>(
    composerProviderControls.showInteractionModeToggle
      ? {
          value: interactionMode,
          onChange: (mode) =>
            handleInteractionModeChange(mode, { focusComposer: runControlsOnRow }),
        }
      : null,
  );
  const accessControl = useStableHandlers<ComposerAccessControl>({
    value: accessLevel.shown,
    options: accessLevel.options,
    // The row's menu returns the cursor itself once it has closed.
    onChange: (mode) => handleRuntimeModeChange(mode, { focusComposer: false }),
    planning: composerProviderControls.showInteractionModeToggle && interactionMode === "plan",
  });
  const settingsModeControl = runControlsOnRow ? null : modeControl;
  const settingsAccessControl = runControlsOnRow ? null : accessControl;

  // The context window meter, its usage card, and the prompt suggestion
  // describe the agent the next message goes to: in a room, an added agent's
  // own context, its window, its provider's plan usage, and its suggestion.
  const recipientAgentId = addressedRoomAgent?.id ?? null;
  // Any other agent that took part, a guest brought in for one review
  // included, leaves records of its own that are not this agent's.
  const threadHasOtherAgents = hasAgentRecords({
    participants: activeThread?.participants ?? [],
  });
  const threadMessages = activeThread?.messages;
  const roomTurnOwnersByTurnId = useMemo(
    () => (threadHasOtherAgents ? roomTurnOwners(threadMessages ?? []) : undefined),
    [threadHasOtherAgents, threadMessages],
  );
  // Undefined while the thread's own agent is the only one: every record is its own.
  const isFromRecipientAgent = useMemo(() => {
    if (!roomTurnOwnersByTurnId) {
      return undefined;
    }
    return (activity: OrchestrationThreadActivity) =>
      roomActivityAgent(activity, roomTurnOwnersByTurnId) === recipientAgentId;
  }, [recipientAgentId, roomTurnOwnersByTurnId]);
  const fallbackSuggestionTurnId = useMemo(() => {
    const latestTurn = activeThread?.latestTurn ?? null;
    if (!roomTurnOwnersByTurnId || !latestTurn || latestTurn.state === "running") {
      return null;
    }
    return resolveRoomFallbackSuggestionTurnId({
      messages: threadMessages ?? [],
      recipientAgentId,
      turnOwners: roomTurnOwnersByTurnId,
      latestTurnId: latestTurn.turnId,
      sessionParticipantId: activeThread?.session?.participantId ?? null,
    });
  }, [
    activeThread?.latestTurn,
    activeThread?.session?.participantId,
    recipientAgentId,
    roomTurnOwnersByTurnId,
    threadMessages,
  ]);
  const activeContextWindow = useMemo(
    () => deriveLatestContextWindowSnapshot(activeThreadActivities ?? [], isFromRecipientAgent),
    [activeThreadActivities, isFromRecipientAgent],
  );
  const sideAnswerInProgress = (activeThread?.sideTurns?.length ?? 0) > 0;
  const recipientDriverKind = addressedRoomAgent
    ? addressedRoomAgentEntry?.driverKind
    : selectedProvider;
  const suggestionKey = suggestionSettingKey(recipientDriverKind);
  const suggestionsOn = useEnvironmentServerSetting(
    environmentId,
    suggestionKey ?? "codexSuggestions",
  );
  const recipientSuggestionsOff =
    promptSuggestionHidden || suggestionKey === undefined || !suggestionsOn;
  const suggestionInput = useMemo(
    () => ({
      recipientDriverKind,
      recipientSuggestionsOff,
      isFromRecipient: isFromRecipientAgent,
      phase,
      sideAnswerInProgress,
      isSendBusy,
      hasComposerApproval: isComposerApprovalState,
      pendingUserInputCount: pendingUserInputs.length,
      showPlanFollowUpPrompt,
      queuedMessageCount: queuedFollowUpCount,
      latestTurn: activeThread?.latestTurn ?? null,
      fallbackTurnId: fallbackSuggestionTurnId,
      dismissedTurnId: null,
      dismissedTurnIds: dismissedSuggestionTurnIds,
      activities: activeThreadActivities ?? [],
    }),
    [
      activeThread?.latestTurn,
      activeThreadActivities,
      dismissedSuggestionTurnIds,
      fallbackSuggestionTurnId,
      isComposerApprovalState,
      isFromRecipientAgent,
      isSendBusy,
      pendingUserInputs.length,
      phase,
      recipientSuggestionsOff,
      queuedFollowUpCount,
      recipientDriverKind,
      showPlanFollowUpPrompt,
      sideAnswerInProgress,
    ],
  );
  const promptSuggestion = useMemo(
    () => selectPromptSuggestion(suggestionInput),
    [suggestionInput],
  );
  const attended = useSurfaceAttended();
  const latestTurnId = activeThread?.latestTurn?.turnId;
  const latestOwner =
    latestTurnId && roomTurnOwnersByTurnId?.has(latestTurnId)
      ? roomTurnOwnersByTurnId.get(latestTurnId)
      : (activeThread?.session?.participantId ?? null);
  const retryTurnId =
    attended &&
    recipientDriverKind === "antigravity" &&
    !promptSuggestion &&
    isComposerEmpty(composerDraft) &&
    composerDraft.persistedAttachments.length === 0 &&
    composerDraft.persistedDrawingContexts.length === 0 &&
    activeThread?.latestTurn?.state === "completed" &&
    latestOwner === recipientAgentId &&
    promptSuggestionTarget(suggestionInput) === activeThread.latestTurn.turnId
      ? activeThread.latestTurn.turnId
      : null;
  const retryThreadId = activeThread?.id;
  useEffect(() => {
    if (!retryTurnId || !retryThreadId) return;
    // A saved computer can finish connecting after its thread is already on screen.
    let subscribed: ReturnType<typeof readEnvironmentConnection> = null;
    let stop: (() => void) | undefined;
    const sync = () => {
      const connection = readEnvironmentDescriptor(environmentId)?.capabilities.suggestionRetry
        ? readEnvironmentConnection(environmentId)
        : null;
      if (connection === subscribed) return;
      stop?.();
      subscribed = connection;
      stop = connection?.client.presence.suggestionRetry(
        { threadId: retryThreadId, turnId: retryTurnId },
        () => {},
      );
    };
    const stopConnections = subscribeEnvironmentConnections(sync);
    const stopDescriptor =
      environmentId === primaryEnvironmentId
        ? subscribePrimaryEnvironmentDescriptor(sync)
        : useSavedEnvironmentRuntimeStore.subscribe(sync);
    sync();
    return () => {
      stopConnections();
      stopDescriptor();
      stop?.();
    };
  }, [environmentId, primaryEnvironmentId, retryThreadId, retryTurnId]);

  const promptSuggestionView = useMemo(
    () =>
      promptSuggestion
        ? resolvePromptSuggestionView({
            prompt,
            cursor: composerCursor,
            suggestion: promptSuggestion.text,
          })
        : null,
    [composerCursor, prompt, promptSuggestion],
  );
  const meterContextWindowLabel = roomAgentTraitsProps
    ? getComposerProviderState({
        provider: roomAgentTraitsProps.provider,
        model: roomAgentTraitsProps.model,
        models: roomAgentTraitsProps.models,
        prompt,
        modelOptions: roomAgentTraitsProps.modelOptions,
      }).contextWindowLabel
    : composerProviderState.contextWindowLabel;
  // A room agent whose provider isn't listed here shows no account usage,
  // never the thread agent's.
  const meterProviderStatus = addressedRoomAgent
    ? (addressedRoomAgentEntry?.snapshot ?? null)
    : selectedProviderStatus;
  // The model the next message goes to: only limits that count for it become
  // the meter's rings.
  const meterModel = useMemo(
    () =>
      targetProviderModels.find((candidate) => candidate.slug === targetModel) ??
      targetProviderModels.find((candidate) => candidate.aliases?.includes(targetModel)) ??
      null,
    [targetModel, targetProviderModels],
  );
  const meterModelNames = useMemo(
    () =>
      meterModel
        ? [
            meterModel.name,
            ...(meterModel.shortName ? [meterModel.shortName] : []),
            meterModel.slug,
            ...(meterModel.aliases ?? []),
          ]
        : [targetModel],
    [meterModel, targetModel],
  );
  const meterModelLabel = meterModel?.shortName ?? meterModel?.name ?? targetModel;
  const meterInstanceId = addressedRoomAgent?.modelSelection.instanceId ?? selectedInstanceId;
  const meterProviderLabel = addressedRoomAgentEntry?.displayName ?? selectedProviderDisplayName;
  // Account-level usage (5h/weekly windows) for that agent's provider.
  const meterProviderAccountUsage = useMemo(
    () => deriveProviderAccountUsagePresentationForProvider(meterProviderStatus),
    [meterProviderStatus],
  );
  const meterProviderResetCredits =
    meterProviderStatus?.accountUsage?.rateLimitResetCredits ?? null;
  const canResetMeterProviderUsage = canViewProviderRateLimitResetCredits(
    meterProviderStatus,
    meterProviderResetCredits,
  );
  const requestMeterProviderUsageReset = useCallback(() => {
    if (!canResetMeterProviderUsage || !meterProviderResetCredits) return;
    requestRateLimitResetCredit({
      instanceId: meterInstanceId,
      environmentId,
      accountId: meterProviderStatus?.auth.accountId,
      providerLabel: meterProviderLabel,
      resetCredits: meterProviderResetCredits,
    });
  }, [
    canResetMeterProviderUsage,
    environmentId,
    meterInstanceId,
    meterProviderLabel,
    meterProviderResetCredits,
    meterProviderStatus?.auth.accountId,
    requestRateLimitResetCredit,
  ]);
  // Compacting works on the agent holding the thread; the meter offers it
  // only while it shows that agent.
  const meterShowsSlotHolder = recipientAgentId === (activeThread?.session?.participantId ?? null);
  const collapsedComposerPrimaryActionDisabled =
    isSendBusy || isConnecting || !composerSendState.hasSendableContent;
  const defaultFollowUpDelivery = useSettings((settings) => settings.followUpDelivery);
  const continueNumberedLists = useSettings((settings) => settings.composerContinueNumberedLists);
  const followUpDelivery = useFollowUpDeliveryStore((state) =>
    resolveFollowUpDelivery(state.overridesByThreadKey, routeThreadRef, defaultFollowUpDelivery),
  );
  const handleFollowUpDeliveryChange = useCallback(
    (delivery: FollowUpDelivery) =>
      useFollowUpDeliveryStore
        .getState()
        .setOverride(routeThreadRef, delivery, defaultFollowUpDelivery),
    [defaultFollowUpDelivery, routeThreadRef],
  );
  // Rooms: while another agent works, a message for this one is asked now
  // (answered read-only on the side) or, when picked for this message, waits
  // until the other finishes. The send path reads the same rule
  // (resolveRoomDelivery).
  const roomHolderId = activeThread?.session?.participantId ?? null;
  const roomRecipientDriverKind = addressedRoomAgent
    ? addressedRoomAgentEntry?.driverKind
    : selectedProviderEntry?.driverKind;
  const grokAnswersOnTheSide = useConnectedComputerCapability(
    environmentId,
    "grokAnswersOnTheSide",
  );
  const includesDestination = hasPeerDestination(prompt);
  const roomDeliveryMode =
    roomAgentLabels !== null
      ? resolveRoomDelivery({
          recipientId: roomRecipientId,
          holderId: roomHolderId,
          holderBusy:
            hasActiveTurn ||
            isWaitingOnBackgroundTasks(
              activeThread?.latestTurn ?? null,
              activeThread?.session ?? null,
            ),
          recipientDriverKind: roomRecipientDriverKind,
          grokAnswersOnTheSide,
          waitChosen: roomWaitChosen || includesDestination,
        })
      : "direct";
  const roomDelivery = useMemo<ComposerRoomDelivery | null>(
    () =>
      roomAgentLabels === null || roomDeliveryMode === "direct"
        ? null
        : {
            mode: roomDeliveryMode,
            canAsk:
              !includesDestination &&
              canAnswerOnTheSide(roomRecipientDriverKind, grokAnswersOnTheSide),
            hasDestination: includesDestination,
            recipientName: roomAgentLabels.get(roomAgentKey(roomRecipientId))?.name ?? "this agent",
            holderName:
              roomAgentLabels.get(roomAgentKey(roomHolderId))?.name ?? "the agent at work",
          },
    [
      grokAnswersOnTheSide,
      includesDestination,
      roomAgentLabels,
      roomDeliveryMode,
      roomHolderId,
      roomRecipientDriverKind,
      roomRecipientId,
    ],
  );
  const collapsedComposerPrimaryActionLabel = roomDelivery
    ? roomDeliveryLabels(roomDelivery).action
    : phase === "running"
      ? FOLLOW_UP_DELIVERY_LABELS[followUpDelivery].action
      : "Send message";
  // Shared gate for every "Add" action (upload + screenshot). The in-flight
  // capture only blocks the screenshot item, not uploading images, so it is
  // handled inside the menu rather than here. Models without image input
  // still accept document attachments, so modality no longer disables the
  // whole menu — image files are rejected per-file during ingest instead.
  const attachmentsDisabled = hasBlockingQuestion;
  const attachmentsDisabledReason = attachmentsDisabled
    ? "Finish the pending prompt before adding attachments"
    : null;
  // Nothing can be sent from here: the thread's computer is out of reach, or
  // the thread is moving or moved away.
  const composerUnavailable = environmentUnavailable !== null || threadLocked !== null;
  // Dictation writes into the prompt, so it is blocked by everything that
  // blocks typing, named the way the placeholder names it.
  const unreachableDictationReason = environmentUnavailable
    ? `${environmentUnavailable.label} is ${
        environmentUnavailable.connectionState === "connecting" ? "connecting" : "disconnected"
      }`
    : (threadLocked?.reason ?? null);
  const dictationDisabledReason = hasBlockingQuestion
    ? isComposerApprovalState
      ? "Resolve the approval first"
      : "Answer the question first"
    : unreachableDictationReason;

  // ------------------------------------------------------------------
  // Prompt helpers
  // ------------------------------------------------------------------
  const setPrompt = useCallback(
    (nextPrompt: string) => {
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    },
    [composerDraftTarget, setComposerDraftPrompt],
  );

  /**
   * Puts the cursor at `cursor` (or the end) after a write to the message box,
   * a frame later, once the write has rendered. A busy page draws that frame
   * late, after the user's next keys: when the box no longer holds what was
   * written, or the user has selected words in it since, it is left as is
   * (moving the cursor then would undo the typing or collapse the selection).
   */
  const focusAfterWrite = useCallback(
    (writtenPrompt: string, cursor: number | "end") => {
      window.requestAnimationFrame(() => {
        const editor = composerEditorRef.current;
        if (!editor || promptRef.current !== writtenPrompt || editor.hasSelectedText()) return;
        if (cursor === "end") editor.focusAtEnd();
        else editor.focusAt(cursor);
      });
    },
    [promptRef],
  );

  /** Replaces what the message box holds and puts the cursor at its end. */
  const fillComposerPrompt = useCallback(
    (nextPrompt: string) => {
      promptRef.current = nextPrompt;
      setPrompt(nextPrompt);
      const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
      setComposerCursor(nextCursor);
      setComposerTrigger(null);
      focusAfterWrite(nextPrompt, nextCursor);
    },
    [focusAfterWrite, promptRef, setPrompt],
  );

  const addComposerAttachmentsToDraft = useCallback(
    (images: ComposerAttachment[]) => {
      addComposerDraftAttachments(composerDraftTarget, images);
    },
    [composerDraftTarget, addComposerDraftAttachments],
  );

  const removeComposerAttachmentFromDraft = useCallback(
    (imageId: string) => {
      removeComposerDraftAttachment(composerDraftTarget, imageId);
    },
    [composerDraftTarget, removeComposerDraftAttachment],
  );

  // ------------------------------------------------------------------
  // Prompt stash
  // ------------------------------------------------------------------
  // One global queue. A stashed prompt carries text, attachments and the
  // context chips that survive a move, so "stash here, restore there" works
  // across threads and providers. Deliberately no model or provider: the
  // composer keeps whatever is selected right now.
  const stashEntries = usePromptStashStore((state) => state.entries);
  const takeStashEntry = usePromptStashStore((state) => state.takeEntry);
  // The "+" menu, and its Stashed prompts list (opened on its own by the stash
  // shortcut with nothing typed, the way the stash button used to open).
  const [pickerSender, setPickerSender] = useState<string | null>(null);
  const agentThreads = useEnvironmentServerSetting(environmentId, "agentThreads");
  const canPickChat =
    canReferenceWorkspaceFiles &&
    agentThreads !== "off" &&
    activeThread &&
    !activeThread.attachedToParent &&
    !activeThread.remoteOrigin &&
    !activeThread.movedFrom?.fenced &&
    !activeThread.outsideOrigin &&
    !activeThread.move &&
    !activeThread.pendingMove &&
    !activeThread.archivedAt &&
    !activeThread.outsideWork?.some(
      (work) => work.participantId === (activeThread.session?.participantId ?? null),
    );
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);
  const [isStashListOpen, setIsStashListOpen] = useState(false);
  const closeAddMenu = useCallback(() => {
    setIsAddMenuOpen(false);
    setIsStashListOpen(false);
  }, []);
  const stashInFlightRef = useRef<Set<string>>(new Set());
  const restoringStashIdsRef = useRef<Set<string>>(new Set());
  const activeDraftTargetKey =
    typeof composerDraftTarget === "string"
      ? composerDraftTarget
      : scopedThreadKey(composerDraftTarget);
  const activeDraftTargetKeyRef = useRef(activeDraftTargetKey);
  useLayoutEffect(() => {
    activeDraftTargetKeyRef.current = activeDraftTargetKey;
  }, [activeDraftTargetKey]);
  const stashShortcutLabel = useMemo(
    () =>
      shortcutLabelForCommand(keybindings, "composer.stash", {
        context: { terminalFocus: false },
      }),
    [keybindings],
  );

  // Chips alone are worth stashing: a set of picked elements and file
  // selections is as much work to reassemble as the sentence about them.
  const composerHasStashableContent =
    prompt.trim().length > 0 ||
    composerAttachmentSlotCount > 0 ||
    composerTerminalContexts.length > 0 ||
    composerTranscriptHighlightContexts.length > 0 ||
    composerFileSelectionContexts.length > 0 ||
    composerPickedElementContexts.length > 0;

  const restoreStashEntry = useCallback(
    (entry: PromptStashEntry) => {
      // Guard before any async work so a double activation (click + Enter)
      // cannot restore the same entry twice.
      if (restoringStashIdsRef.current.has(entry.id)) return;
      restoringStashIdsRef.current.add(entry.id);
      closeAddMenu();

      const restoreTarget = composerDraftTarget;
      const restoreTargetKey =
        typeof restoreTarget === "string" ? restoreTarget : scopedThreadKey(restoreTarget);

      const restorePromise = import("./composerStashActions")
        .then(({ runRestoreStashEntry }) =>
          runRestoreStashEntry({
            entry,
            restoreTarget,
            restoreTargetKey,
            getActiveDraftTargetKey: () => activeDraftTargetKeyRef.current,
            getLivePrompt: () => promptRef.current,
            applyPromptOnActiveTarget: (nextPrompt, collapsedCursor) => {
              promptRef.current = nextPrompt;
              setPrompt(nextPrompt);
              setComposerCursor(collapsedCursor);
              setComposerTrigger(null);
            },
            commitPickedElementsOnActiveTarget: commitPickedElementContexts,
            focusAfterWrite,
          }),
        )
        .finally(() => {
          restoringStashIdsRef.current.delete(entry.id);
        });

      trackPendingStashRestore(restoreTargetKey, restorePromise);
    },
    [
      closeAddMenu,
      commitPickedElementContexts,
      composerDraftTarget,
      focusAfterWrite,
      promptRef,
      setPrompt,
    ],
  );

  const deleteStashEntry = useCallback(
    (entry: PromptStashEntry) => {
      const { entry: removed, durable } = takeStashEntry(entry.id);
      if (removed && durable) {
        void deleteStashEntryBlobs(removed);
      }
      if (!durable) {
        toastManager.add({
          type: "warning",
          title: "Stash entry may come back",
          description:
            "Browser storage rejected the delete, so this prompt could reappear after a reload.",
          data: { hideCopyButton: true },
        });
      }
    },
    [takeStashEntry],
  );

  const stashCurrentPrompt = useCallback(async () => {
    const stashTarget = composerDraftTarget;
    const stashTargetKey =
      typeof stashTarget === "string" ? stashTarget : scopedThreadKey(stashTarget);
    if (stashInFlightRef.current.has(stashTargetKey)) return;
    stashInFlightRef.current.add(stashTargetKey);
    try {
      const { runStashCurrentPrompt } = await import("./composerStashActions");
      await runStashCurrentPrompt({
        stashTarget,
        getActiveDraftTargetKey: () => activeDraftTargetKeyRef.current,
        getLivePrompt: () => promptRef.current,
        isAddMenuOpen,
        closeAddMenu,
        openStashList: () => {
          setIsAddMenuOpen(true);
          setIsStashListOpen(true);
        },
        clearPromptUiOnActiveTarget: (capturedRawPrompt) => {
          if (promptRef.current === capturedRawPrompt) {
            promptRef.current = "";
            setComposerCursor(0);
            setComposerTrigger(null);
          }
        },
      });
    } finally {
      stashInFlightRef.current.delete(stashTargetKey);
    }
  }, [closeAddMenu, composerDraftTarget, isAddMenuOpen, promptRef]);

  const stashProps = useMemo(
    () => ({
      entries: stashEntries,
      canStash: composerHasStashableContent && !attachmentsDisabled,
      stashShortcutLabel,
      onStash: () => {
        void stashCurrentPrompt();
      },
      onRestore: restoreStashEntry,
      onDelete: deleteStashEntry,
    }),
    [
      attachmentsDisabled,
      composerHasStashableContent,
      deleteStashEntry,
      restoreStashEntry,
      stashCurrentPrompt,
      stashEntries,
      stashShortcutLabel,
    ],
  );

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      const command = resolveShortcutCommand(event, keybindings, {
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen,
          modelPickerOpen: isComposerModelPickerOpen,
        },
      });
      if (command !== "composer.stash") return;
      // Always claim the shortcut so the browser's save dialog never opens,
      // even when the composer is in a state that cannot stash.
      event.preventDefault();
      event.stopPropagation();
      if (isKeyboardOwnedByDialog() || attachmentsDisabled) {
        return;
      }
      void stashCurrentPrompt();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    attachmentsDisabled,
    isComposerModelPickerOpen,
    keybindings,
    stashCurrentPrompt,
    terminalOpen,
  ]);

  // The stash popup is a transient picker, not a panel: close it when the
  // trigger-driven command menu takes over the same layer, and when the user
  // resumes typing.
  useEffect(() => {
    if (composerMenuOpen) {
      closeAddMenu();
    }
  }, [closeAddMenu, composerMenuOpen]);
  useEffect(() => {
    closeAddMenu();
  }, [closeAddMenu, prompt]);

  const removeComposerTerminalContextFromDraft = useCallback(
    (contextId: string) => {
      const contextIndex = composerTerminalContexts.findIndex(
        (context) => context.id === contextId,
      );
      if (contextIndex < 0) return;
      const removal = removeInlineTerminalContextPlaceholder(promptRef.current, contextIndex);
      removeComposerDraftTerminalContext(composerDraftTarget, contextId);
      if (removal.prompt !== promptRef.current) {
        promptRef.current = removal.prompt;
        setPrompt(removal.prompt);
        const nextCursor = collapseExpandedComposerCursor(removal.prompt, removal.cursor);
        setComposerCursor(nextCursor);
        setComposerTrigger(detectComposerTrigger(removal.prompt, removal.cursor));
      }
    },
    [
      composerDraftTarget,
      composerTerminalContexts,
      promptRef,
      removeComposerDraftTerminalContext,
      setPrompt,
    ],
  );

  const removeComposerFileSelectionContextFromDraft = useCallback(
    (contextId: string) => {
      removeComposerDraftFileSelectionContext(composerDraftTarget, contextId);
    },
    [composerDraftTarget, removeComposerDraftFileSelectionContext],
  );

  const removeComposerTranscriptHighlightContextFromDraft = useCallback(
    (contextId: string) => {
      removeComposerDraftTranscriptHighlightContext(composerDraftTarget, contextId);
    },
    [composerDraftTarget, removeComposerDraftTranscriptHighlightContext],
  );

  const updateComposerTranscriptHighlightContextNote = useCallback(
    (contextId: string, note: string) => {
      updateComposerDraftTranscriptHighlightContextNote(composerDraftTarget, contextId, note);
    },
    [composerDraftTarget, updateComposerDraftTranscriptHighlightContextNote],
  );

  // ------------------------------------------------------------------
  // Sync refs back to parent
  // ------------------------------------------------------------------
  useEffect(() => {
    const typed = promptRef.current;
    promptRef.current = prompt;
    // An interrupted message goes back in ahead of what is being typed.
    const added =
      typed && prompt.endsWith(`\n\n${typed}`)
        ? collapseExpandedComposerCursor(prompt, prompt.length - typed.length)
        : 0;
    setComposerCursor((existing) => clampCollapsedComposerCursor(prompt, existing + added));
  }, [prompt, promptRef]);

  useEffect(() => {
    composerAttachmentsRef.current = composerAttachments;
  }, [composerAttachments, composerAttachmentsRef]);

  useEffect(() => {
    composerTerminalContextsRef.current = composerTerminalContexts;
  }, [composerTerminalContexts, composerTerminalContextsRef]);

  useEffect(() => {
    composerTranscriptHighlightContextsRef.current = composerTranscriptHighlightContexts;
  }, [composerTranscriptHighlightContexts, composerTranscriptHighlightContextsRef]);
  useEffect(() => {
    composerFileSelectionContextsRef.current = composerFileSelectionContexts;
  }, [composerFileSelectionContexts, composerFileSelectionContextsRef]);

  useEffect(() => {
    composerPickedElementContextsRef.current = composerPickedElementContexts;
  }, [composerPickedElementContexts, composerPickedElementContextsRef]);

  // ------------------------------------------------------------------
  // Composer menu highlight sync
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!composerMenuOpen) {
      setComposerHighlightedItemId(null);
      setComposerHighlightedSearchKey(null);
      return;
    }
    const nextActiveItemId = resolveComposerMenuActiveItemId({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
    });
    setComposerHighlightedItemId((existing) =>
      existing === nextActiveItemId ? existing : nextActiveItemId,
    );
    setComposerHighlightedSearchKey((existing) =>
      existing === composerMenuSearchKey ? existing : composerMenuSearchKey,
    );
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuOpen,
    composerMenuSearchKey,
  ]);

  // ------------------------------------------------------------------
  // Reset compositor state on thread/draft change
  // ------------------------------------------------------------------
  useEffect(() => {
    setComposerHighlightedItemId(null);
    setComposerCursor(collapseExpandedComposerCursor(promptRef.current, promptRef.current.length));
    setComposerTrigger(detectComposerTrigger(promptRef.current, promptRef.current.length));
    setIsDragOverComposer(false);
  }, [draftId, activeThreadId, promptRef]);

  // ------------------------------------------------------------------
  // Footer layout observation
  // ------------------------------------------------------------------
  // Keeps the footer's reserve stamped on the form while the footer shows,
  // whenever its right-hand buttons change width (send/stop, dictation, a
  // plan's Implement pair). The right panel's drag limit reads it while a
  // question or an approval replaces the footer.
  const observeComposerFooterReserve = useCallback((rightActions: HTMLDivElement | null) => {
    if (!rightActions || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const footer = rightActions.parentElement;
      const composerForm = composerFormRef.current;
      if (!footer || !composerForm || rightActions.clientWidth === 0) return;
      composerForm.setAttribute(
        COMPOSER_FOOTER_RESERVE_ATTRIBUTE,
        String(Math.ceil(measureComposerFooterReserve(footer))),
      );
    });
    observer.observe(rightActions);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measurePrimaryActionsCompact = () =>
      shouldUseCompactComposerPrimaryActions(composerForm.clientWidth, {
        hasWideActions: composerFooterHasWideActions,
      });

    // Side arrivals trade height with the list. Only an editor resize requests a scroll.
    const boxHeight = () =>
      composerForm.querySelector("[data-side-slot]")?.getBoundingClientRect().height ?? 0;
    composerFormHeightRef.current = composerForm.getBoundingClientRect().height - boxHeight();
    setIsComposerPrimaryActionsCompact(measurePrimaryActionsCompact());
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver((entries) => {
      const [entry] = entries;
      if (!entry) return;
      setIsComposerPrimaryActionsCompact(measurePrimaryActionsCompact());
      const nextHeight = entry.contentRect.height - boxHeight();
      const previousHeight = composerFormHeightRef.current;
      composerFormHeightRef.current = nextHeight;
      if (previousHeight > 0 && Math.abs(nextHeight - previousHeight) < 0.5) return;
      if (!shouldAutoScrollRef.current) return;
      scheduleStickToBottom();
    });

    observer.observe(composerForm);
    return () => {
      observer.disconnect();
    };
  }, [
    activeThreadId,
    composerFooterActionLayoutKey,
    composerFooterHasWideActions,
    scheduleStickToBottom,
    shouldAutoScrollRef,
  ]);

  // ------------------------------------------------------------------
  // Image persist effect
  // ------------------------------------------------------------------
  // Saves the attachments whenever they change. A run is never cancelled: when
  // the user switches threads mid-read it still finishes for the thread it
  // started in (its composer is gone, so nothing else would), and a run whose
  // list a newer change replaced finds that out itself and writes nothing.
  const hasPersistedComposerAttachments = composerDraft.persistedAttachments.length > 0;
  useEffect(() => {
    if (composerAttachments.length === 0 && !hasPersistedComposerAttachments) {
      return;
    }
    void import("../../composerDraftAttachmentSave").then(({ saveComposerDraftAttachments }) =>
      saveComposerDraftAttachments(composerDraftTarget, { attachments: composerAttachments }),
    );
  }, [composerDraftTarget, composerAttachments, hasPersistedComposerAttachments]);

  const hasPersistedComposerDrawings = composerDraft.persistedDrawingContexts.length > 0;
  useEffect(() => {
    if (composerDrawingContexts.length === 0 && !hasPersistedComposerDrawings) {
      return;
    }
    void import("../../composerDraftAttachmentSave").then(({ saveComposerDraftDrawings }) =>
      saveComposerDraftDrawings(composerDraftTarget, { drawings: composerDrawingContexts }),
    );
  }, [composerDraftTarget, composerDrawingContexts, hasPersistedComposerDrawings]);

  // ------------------------------------------------------------------
  // Callbacks: prompt change
  // ------------------------------------------------------------------
  const onPromptChange = useCallback(
    (
      nextPrompt: string,
      nextCursor: number,
      expandedCursor: number,
      cursorAdjacentToMention: boolean,
      terminalContextIds: string[],
    ) => {
      const previousPrompt = promptRef.current;
      promptRef.current = nextPrompt;
      setPrompt(nextPrompt);
      const shouldSyncInlineTerminalContexts =
        previousPrompt.includes(INLINE_TERMINAL_CONTEXT_PLACEHOLDER) ||
        nextPrompt.includes(INLINE_TERMINAL_CONTEXT_PLACEHOLDER) ||
        terminalContextIds.length > 0;
      if (
        shouldSyncInlineTerminalContexts &&
        !terminalContextIdListsEqual(composerTerminalContexts, terminalContextIds)
      ) {
        setComposerDraftTerminalContexts(
          composerDraftTarget,
          syncTerminalContextsByIds(composerTerminalContexts, terminalContextIds),
        );
      }
      setComposerCursor(nextCursor);
      setComposerTrigger(
        cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
      );
    },
    [
      promptRef,
      setPrompt,
      composerDraftTarget,
      composerTerminalContexts,
      setComposerDraftTerminalContexts,
    ],
  );

  // ------------------------------------------------------------------
  // Callbacks: prompt replacement / menu
  // ------------------------------------------------------------------
  const applyPromptReplacement = useCallback(
    (
      rangeStart: number,
      rangeEnd: number,
      replacement: string,
      options?: { expectedText?: string; focusEditorAfterReplace?: boolean },
    ): boolean => {
      const currentText = promptRef.current;
      const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
      const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
      if (
        options?.expectedText !== undefined &&
        currentText.slice(safeStart, safeEnd) !== options.expectedText
      ) {
        return false;
      }
      const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
      const nextCursor = collapseExpandedComposerCursor(next.text, next.cursor);
      const nextExpandedCursor = expandCollapsedComposerCursor(next.text, nextCursor);
      promptRef.current = next.text;
      setPrompt(next.text);
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(next.text, nextExpandedCursor));
      if (options?.focusEditorAfterReplace !== false) {
        focusAfterWrite(next.text, nextCursor);
      }
      return true;
    },
    [focusAfterWrite, promptRef, setPrompt],
  );

  // Dictation adds to what is typed instead of replacing it, so it lands at
  // the caret through the same replacement path the command menu uses, with a
  // space added on either side only where the neighbouring character needs one.
  // Words spoken in a chat the user has left go to the end of its draft.
  const dictationHost = useDictationHost();
  const insertDictatedText = useCallback(
    (text: string, leftChat: ScopedThreadRef | null) => {
      if (leftChat) {
        const draft = useComposerDraftStore.getState().getComposerDraft(leftChat)?.prompt ?? "";
        const separator = draft === "" || /\s$/.test(draft) ? "" : " ";
        setComposerDraftPrompt(leftChat, `${draft}${separator}${text}`);
        return;
      }
      const currentText = promptRef.current;
      const cursor = Math.max(0, Math.min(currentText.length, composerCursor));
      applyPromptReplacement(cursor, cursor, spaceDictatedText(currentText, cursor, text), {
        // Someone typing in a note keeps their place.
        focusEditorAfterReplace: !dictationHost?.noteHasFocus(),
      });
    },
    [applyPromptReplacement, composerCursor, dictationHost, promptRef, setComposerDraftPrompt],
  );

  const dictationSession = useDictation({
    environmentId,
    chat: routeThreadRef,
    onText: insertDictatedText,
  });
  const dictation = dictationControlFor(dictationSession, null);
  const noteIsDictating = dictationSession.owner !== null && dictationSession.status !== "idle";
  // An approval or a question takes the mic's place, and the expanded browser covers it.
  const micShown =
    useContext(SurfaceShownContext) && !isComposerApprovalState && !hasBlockingQuestion;
  const dictationGestures = useDictationGestures({
    environmentId,
    disabled: dictationDisabledReason !== null || noteIsDictating,
    micShown,
    dictation,
    keybindings,
    terminalOpen,
    modelPickerOpen: isComposerModelPickerOpen,
    takesShortcut: () =>
      dictationSession.isBusy() ? dictationSession.isOwner(null) : !dictationHost?.noteHasFocus(),
  });
  // Note fields are not blocked by an approval or a question, only by a thread
  // nothing can be done in.
  useLayoutEffect(() => {
    dictationHost?.publish({
      session: dictationSession,
      environmentId,
      disabledReason: unreachableDictationReason,
      keybindings,
      terminalOpen,
      modelPickerOpen: isComposerModelPickerOpen,
    });
  }, [
    dictationHost,
    dictationSession,
    environmentId,
    unreachableDictationReason,
    keybindings,
    terminalOpen,
    isComposerModelPickerOpen,
  ]);
  const dictationNotice: ComposerNotice | null = dictation.error
    ? {
        id: "dictation",
        severity: "error",
        lead: "Dictation failed.",
        detail: dictation.error,
        dismissLabel: "Dismiss",
        onDismiss: dictation.clearError,
      }
    : null;
  const modelRetirementNotice = useModelRetirementNotice({
    // A room message to another agent isn't sent with this model, and the
    // picker that could change it is hidden, so neither is the notice.
    model: addressingRoomAgent
      ? null
      : (selectedProviderModels.find((candidate) => candidate.slug === selectedModel) ?? null),
    pickable: modelOptionsByInstance.get(selectedInstanceId) ?? [],
    onSwitch: (slug) => onProviderModelSelect(selectedInstanceId, slug),
  });
  const dockedNotices = selectComposerNotices([...notices, dictationNotice, modelRetirementNotice]);
  // Agents asking for, or holding, control of Mac apps and Chrome tabs on the thread's computer.
  const computerControl = useThreadComputerControl(
    routeThreadRef.environmentId,
    routeThreadRef.threadId,
  );
  const pendingComputerApproval = computerControl?.approvals[0] ?? null;
  const showsComputerLiveControl = hasComputerLiveControlRows(computerControl);
  const computerApprovalCard =
    pendingComputerApproval !== null && computerControl !== null ? (
      <LazyComputerApprovalCard
        // A new request gets a fresh card: a pick or focus left on one answer
        // must not carry over to the next request.
        key={pendingComputerApproval.requestId}
        environmentId={routeThreadRef.environmentId}
        request={pendingComputerApproval}
        localDesktopClient={computerControl.state.localDesktopClient === true}
        position={1}
        count={computerControl.approvals.length}
      />
    ) : null;

  const readComposerSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  } => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    return {
      value: promptRef.current,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(promptRef.current, composerCursor),
      terminalContextIds: composerTerminalContexts.map((context) => context.id),
    };
  }, [composerCursor, composerTerminalContexts, promptRef]);

  // Tab, Right Arrow, or a click on its key takes the suggestion: all of it
  // into an empty box, or the rest of it after the words typed so far.
  const acceptPromptSuggestion = useCallback((): boolean => {
    if (
      !promptSuggestion ||
      promptSuggestionView === null ||
      isConnecting ||
      isComposerApprovalState ||
      hasBlockingQuestion ||
      composerUnavailable
    ) {
      return false;
    }
    const snapshot = readComposerSnapshot();
    const view = resolvePromptSuggestionView({
      prompt: snapshot.value,
      cursor: snapshot.cursor,
      suggestion: promptSuggestion.text,
    });
    // Only the rest that is on screen: not with words selected or the editor scrolled.
    if (
      !view ||
      (view.kind === "completion" && composerEditorRef.current?.canShowCompletion() === false)
    ) {
      return false;
    }
    const nextPrompt =
      view.kind === "placeholder" ? promptSuggestion.text : snapshot.value + view.remainder;
    promptRef.current = nextPrompt;
    setPrompt(nextPrompt);
    const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
    setComposerCursor(nextCursor);
    setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
    focusAfterWrite(nextPrompt, nextCursor);
    return true;
  }, [
    composerUnavailable,
    focusAfterWrite,
    hasBlockingQuestion,
    isComposerApprovalState,
    isConnecting,
    promptRef,
    promptSuggestion,
    promptSuggestionView,
    readComposerSnapshot,
    setPrompt,
  ]);
  // Up and Down bring back what the user wrote here before (shell style):
  // see stepPromptRecall. The recalled text is remembered so an edit hands
  // the arrows back to the caret.
  const promptRecallRef = useRef<PromptRecall | null>(null);
  const stepRecall = useCallback(
    (key: "ArrowUp" | "ArrowDown"): boolean => {
      const step = stepPromptRecall({
        key,
        value: readComposerSnapshot().value,
        recall: promptRecallRef.current,
        prompts: recallablePrompts(threadMessages ?? []),
      });
      if (step === null) {
        promptRecallRef.current = null;
        return false;
      }
      promptRecallRef.current = step.recall;
      promptRef.current = step.value;
      setComposerDraftPrompt(
        composerDraftTarget,
        step.value,
        step.value.length > 0 ? recalledPromptPastes(threadMessages ?? [], step.value) : [],
      );
      const nextCursor = collapseExpandedComposerCursor(step.value, step.value.length);
      setComposerCursor(nextCursor);
      setComposerTrigger(null);
      focusAfterWrite(step.value, nextCursor);
      return true;
    },
    [
      composerDraftTarget,
      focusAfterWrite,
      promptRef,
      readComposerSnapshot,
      setComposerDraftPrompt,
      threadMessages,
    ],
  );
  // Stays set while the box fills and empties again, so the editor keeps the
  // suggestion mounted and its fade-in plays once.
  const promptSuggestionDisplay = useMemo<ComposerPromptSuggestionDisplay | null>(() => {
    if (
      !promptSuggestion ||
      isConnecting ||
      isComposerApprovalState ||
      hasBlockingQuestion ||
      composerUnavailable
    ) {
      return null;
    }
    return {
      id: promptSuggestion.id,
      text: promptSuggestion.text,
      remainder:
        promptSuggestionView?.kind === "completion" ? promptSuggestionView.remainder : null,
      hint: composerCapabilityHint,
      onAccept: () => {
        acceptPromptSuggestion();
      },
    };
  }, [
    acceptPromptSuggestion,
    composerCapabilityHint,
    composerUnavailable,
    hasBlockingQuestion,
    isComposerApprovalState,
    isConnecting,
    promptSuggestion,
    promptSuggestionView,
  ]);

  const resolveActiveComposerTrigger = useCallback((): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    return {
      snapshot,
      trigger: detectComposerTrigger(snapshot.value, snapshot.expandedCursor),
    };
  }, [readComposerSnapshot]);

  const onSelectComposerItem = useCallback(
    (item: ComposerCommandItem) => {
      if (composerSelectLockRef.current) return;
      composerSelectLockRef.current = true;
      window.requestAnimationFrame(() => {
        composerSelectLockRef.current = false;
      });
      const { snapshot, trigger } = resolveActiveComposerTrigger();
      if (!trigger) return;
      if (item.type === "room-agent") {
        // The "@name" goes; the message now goes to that agent.
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (applied) {
          setComposerHighlightedItemId(null);
          useRoomRecipientStore.getState().choose(routeThreadRef, item.participantId);
        }
        return;
      }
      if (item.type === "path" || item.type === "plugin") {
        const replacement = `@${serializeComposerMentionPath(item.path)} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "slash-command") {
        if (item.command === "model") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            focusEditorAfterReplace: false,
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            setIsComposerModelPickerOpen(true);
          }
          return;
        }
        if (item.command === "goal") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            focusEditorAfterReplace: false,
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            setIsGoalEditorOpen(true);
          }
          return;
        }
        if (item.command === "theme") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            focusEditorAfterReplace: false,
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            setIsThemePickerOpen(true);
          }
          return;
        }
        void handleInteractionModeChange(item.command === "plan" ? "plan" : "default");
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "provider-slash-command") {
        const replacement = `/${item.command.name} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "skill") {
        const replacement =
          item.invocation === "slash" ? `/${item.skill.name} ` : `$${item.skill.name} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
    },
    [
      applyPromptReplacement,
      handleInteractionModeChange,
      resolveActiveComposerTrigger,
      routeThreadRef,
    ],
  );

  const onComposerMenuItemHighlighted = useCallback(
    (itemId: string | null) => {
      setComposerHighlightedItemId(itemId);
      setComposerHighlightedSearchKey(composerMenuSearchKey);
    },
    [composerMenuSearchKey],
  );

  const nudgeComposerMenuHighlight = useCallback(
    (key: "ArrowDown" | "ArrowUp") => {
      if (composerMenuItems.length === 0) return;
      const highlightedIndex = composerMenuItems.findIndex(
        (item) => item.id === composerHighlightedItemId,
      );
      const normalizedIndex =
        highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
      const offset = key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
      const nextItem = composerMenuItems[nextIndex];
      setComposerHighlightedItemId(nextItem?.id ?? null);
    },
    [composerHighlightedItemId, composerMenuItems],
  );

  const blurMobileComposerAfterSend = useCallback(() => {
    if (!isMobileViewport) return;
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
    }
    setIsComposerFocused(false);
  }, [isMobileViewport]);

  const shouldBlurMobileComposerOnSubmit = useCallback(() => {
    if (!isMobileViewport) return false;
    if (isSendBusy || isConnecting || phase === "running") return false;
    return showPlanFollowUpPrompt || composerSendState.hasSendableContent;
  }, [
    composerSendState.hasSendableContent,
    isConnecting,
    isMobileViewport,
    isSendBusy,
    phase,
    showPlanFollowUpPrompt,
  ]);

  const submitComposer = useCallback(
    (event?: { preventDefault: () => void }, options?: ComposerSendOptions) => {
      if (hasBlockingQuestion) {
        event?.preventDefault();
        return;
      }
      if (includesDestination && !composerSendState.hasSendableContent) {
        event?.preventDefault();
        toastManager.add({ type: "info", title: "Add what you want to send." });
        return;
      }
      const hasImageAttachment =
        composerAttachments.some((attachment) => attachment.type === "image") ||
        composerDraft.persistedAttachments.some((attachment) =>
          attachment.mimeType.startsWith("image/"),
        );
      if (hasImageAttachment && !selectedModelSupportsImages) {
        event?.preventDefault();
        toastManager.add({
          type: "error",
          title: "Selected model doesn't accept images",
        });
        return;
      }
      // Sending a follow-up to a completed turn consumes that turn's suggestion;
      // keep it hidden until a newer turn produces its own.
      const latestTurn = activeThread?.latestTurn ?? null;
      const turnToDismiss =
        fallbackSuggestionTurnId ?? (latestTurn?.state === "completed" ? latestTurn.turnId : null);
      if (composerSendState.hasSendableContent && turnToDismiss !== null) {
        dismissSuggestionTurn(turnToDismiss);
      }
      onSend(event, options);
      if (shouldBlurMobileComposerOnSubmit()) {
        blurMobileComposerAfterSend();
      }
    },
    [
      activeThread?.latestTurn,
      dismissSuggestionTurn,
      fallbackSuggestionTurnId,
      hasBlockingQuestion,
      includesDestination,
      blurMobileComposerAfterSend,
      composerAttachments,
      composerDraft.persistedAttachments,
      composerSendState.hasSendableContent,
      onSend,
      selectedModelSupportsImages,
      shouldBlurMobileComposerOnSubmit,
    ],
  );
  const expandMobileComposer = useCallback(() => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileComposerExpandFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
    }
    if (mobileComposerExpandReleaseFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
    }
    mobileComposerExpandInFlightRef.current = true;
    setIsComposerFocused(true);
    mobileComposerExpandFrameRef.current = window.requestAnimationFrame(() => {
      mobileComposerExpandFrameRef.current = null;
      composerEditorRef.current?.focusAtEnd();
      mobileComposerExpandReleaseFrameRef.current = window.requestAnimationFrame(() => {
        mobileComposerExpandReleaseFrameRef.current = null;
        mobileComposerExpandInFlightRef.current = false;
      });
    });
  }, []);

  // ------------------------------------------------------------------
  // Callbacks: command key
  // ------------------------------------------------------------------
  const onComposerCommandKey = (key: ComposerCommandKey, event: KeyboardEvent) => {
    if (key === "Tab" && event.shiftKey) {
      toggleInteractionMode();
      return true;
    }
    const { trigger } = resolveActiveComposerTrigger();
    const menuIsActive = composerMenuOpenRef.current || trigger !== null;
    if (menuIsActive) {
      const currentItems = composerMenuItemsRef.current;
      const selectedItem = activeComposerMenuItemRef.current ?? currentItems[0];
      if (key === "ArrowDown" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowDown");
        return true;
      }
      if (key === "ArrowUp" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowUp");
        return true;
      }
      if ((key === "Enter" || key === "Tab") && selectedItem) {
        onSelectComposerItem(selectedItem);
        return true;
      }
    }
    // Up and Down walk the user's earlier prompts while the box is empty or
    // still holds one unedited; an open menu above keeps the arrows.
    if (
      (key === "ArrowUp" || key === "ArrowDown") &&
      !menuIsActive &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      stepRecall(key)
    ) {
      return true;
    }
    // Tab or Right Arrow takes the agent's suggestion in the box: all of it
    // when the box is empty, or the rest when the typed words start it, so it
    // never clobbers other text. The menu branch above already claimed Tab
    // when a slash or mention menu is open; Right Arrow also stays out of open
    // menus, modifier chords, and IME composition.
    if (
      (key === "Tab" ||
        (key === "ArrowRight" &&
          !menuIsActive &&
          !event.shiftKey &&
          !event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.isComposing &&
          event.keyCode !== 229)) &&
      acceptPromptSuggestion()
    ) {
      return true;
    }
    // Escape puts the usual hint back until a newer turn leaves a suggestion.
    if (
      key === "Escape" &&
      !menuIsActive &&
      promptSuggestionView !== null &&
      !(
        promptSuggestionView.kind === "completion" &&
        composerEditorRef.current?.canShowCompletion() === false
      )
    ) {
      dismissSuggestionTurn(fallbackSuggestionTurnId ?? activeThread?.latestTurn?.turnId ?? null);
      return true;
    }
    // Cmd/Ctrl+Enter sends this one message the other way from the send
    // button's menu, without changing the menu. On a phone it is the only key
    // that sends, so it sends as the button does, and Enter adds a line.
    if (key === "Enter" && enterSends(event)) {
      submitComposer(undefined, {
        oppositeDelivery: plainEnterSends() && (event.metaKey || event.ctrlKey),
      });
      return true;
    }
    return false;
  };

  // ------------------------------------------------------------------
  // Callbacks: images
  // ------------------------------------------------------------------
  /** Returns whether at least one file made it into the draft, so callers can
   *  confirm the attachment rather than the attempt. */
  const addComposerFiles = (files: File[]): boolean => {
    if (!activeThreadId || files.length === 0) return false;
    if (hasBlockingQuestion) {
      toastManager.add({
        type: "error",
        title: "Attach files after answering plan questions",
      });
      return false;
    }
    const { attachments, problems } = composerAttachmentsFromFiles(files, {
      attachmentCount: composerDraftAttachmentCount(
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
      ),
      acceptsImages: selectedModelSupportsImages,
    });
    addComposerAttachmentsToDraft(attachments);
    // Said in passing, like the other refusals here: the notice above the
    // composer holds the thread's failed turn or usage limit, which attaching
    // a file must neither replace nor close.
    for (const title of problems) toastManager.add({ type: "error", title });
    return attachments.length > 0;
  };

  const openImageFilePicker = () => {
    if (attachmentsDisabled) return;
    imageFileInputRef.current?.click();
  };

  const openAttachmentFilePicker = () => {
    if (attachmentsDisabled) return;
    attachmentFileInputRef.current?.click();
  };

  const openCameraPicker = () => {
    if (attachmentsDisabled) return;
    cameraFileInputRef.current?.click();
  };

  // "Project file" in the "+" menu: types "@" at the caret so the file search
  // opens, with a space before it where the caret sits right after a word
  // (an "@" only starts a mention at the start of a word). Waits for the
  // closing menu to hand focus back, then focuses the prompt itself.
  const referenceProjectFile = () => {
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => {
        const currentText = promptRef.current;
        // The caret counts each chip as one character; the text spells it out.
        const cursor = expandCollapsedComposerCursor(currentText, composerCursor);
        const before = currentText.slice(0, cursor).slice(-1);
        const prefix = before !== "" && !/\s/.test(before) ? " " : "";
        applyPromptReplacement(cursor, cursor, `${prefix}@`, { focusEditorAfterReplace: true });
      }),
    );
  };
  // The add menu is memoized; these are rebuilt on every composer redraw.
  const addMenuHandlers = useStableHandlers({
    onAttachFiles: openAttachmentFilePicker,
    onAddPhotos: openImageFilePicker,
    onTakePhoto: openCameraPicker,
    onReferenceProjectFile: referenceProjectFile,
    onPickChat: () => setPickerSender(scopedThreadKey(routeThreadRef)),
  });

  const onAttachmentFileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Reset so selecting the same file again still fires a change event.
    event.target.value = "";
    if (files.length === 0) return;
    addComposerFiles(files);
    focusComposer();
  };

  const onCaptureScreenshot = () => {
    const captureScreenshot = window.desktopBridge?.captureScreenshot;
    if (!captureScreenshot || isCapturingScreenshot) return;
    if (attachmentsDisabled) return;

    setIsCapturingScreenshot(true);
    // "cancelled" when the user backed out, for the palette's usage count.
    return captureScreenshot({ mode: "interactive" })
      .then((result) => {
        if (result.status === "cancelled") {
          return "cancelled" as const;
        }
        if (result.status === "unsupported" || result.status === "failed") {
          toastManager.add(
            result.status === "unsupported"
              ? {
                  type: "error",
                  title: "Can't take screenshots here",
                  description: result.message,
                }
              : failureNotice({
                  title: "Couldn't take the screenshot",
                  reason: result.message,
                }),
          );
          return;
        }

        const file = desktopCapturedScreenshotToFile(result.image);
        if (!file) {
          toastManager.add(
            failureNotice({
              title: "Couldn't take the screenshot",
              reason: "The captured image couldn't be read.",
            }),
          );
          return;
        }

        addComposerFiles([file]);
        focusComposer();
      })
      .catch((error: unknown) => {
        toastManager.add(
          failureNotice({
            title: "Couldn't take the screenshot",
            reason: unknownErrorMessage(error, "The desktop capture request failed."),
          }),
        );
      })
      .finally(() => {
        setIsCapturingScreenshot(false);
      });
  };

  // The composer's commands in the palette, each the path its own control or
  // shortcut takes, offered only while that control would act.
  const runCaptureScreenshot = useEffectEvent(() => onCaptureScreenshot());
  useCommandHandlers({
    // A screenshot of a window or part of the screen, added to the message
    // being written. The desktop app only; it used to sit in the "+" menu.
    // As the capture itself: not while a question holds the composer.
    "composer.screenshot": typeof window.desktopBridge?.captureScreenshot === "function" &&
      !attachmentsDisabled && {
        // After the palette has closed and handed focus back to the composer.
        afterFocusReturns: true,
        run: () => runCaptureScreenshot(),
      },
    // As the stash shortcut, which stands down while a question holds the composer.
    "composer.stash": !attachmentsDisabled && {
      afterFocusReturns: true,
      run: () => {
        void stashCurrentPrompt();
      },
    },
    // The model picker sits in the toolbar an approval replaces.
    "modelPicker.toggle": activePendingApproval === null && {
      afterFocusReturns: true,
      run: () => setIsComposerModelPickerOpen((open) => !open),
    },
    "composer.planMode": interactionMode !== "plan" && {
      run: () => handleInteractionModeChange("plan"),
    },
    "composer.defaultMode": interactionMode === "plan" && {
      run: () => handleInteractionModeChange("default"),
    },
    // Where the model picker lists agents: rooms on, and no approval holding
    // the toolbar. It opens the picker ready to add one, as its "Add agent" row.
    "room.addAgent": roomsEnabled &&
      pendingApprovals.length === 0 && {
        run: () => useRoomRecipientStore.getState().requestAddAgent(routeThreadRef),
      },
  });

  const removeComposerAttachment = (imageId: string) => {
    removeComposerAttachmentFromDraft(imageId);
  };

  // ------------------------------------------------------------------
  // Callbacks: paste / drag
  // ------------------------------------------------------------------
  const onComposerPaste = (event: React.ClipboardEvent<HTMLElement>) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    event.preventDefault();
    addComposerFiles(files);
  };

  const onComposerDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    if (!dragBringsFiles(event.dataTransfer)) return;
    event.preventDefault();
    setIsDragOverComposer(true);
  };

  const onComposerDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!dragBringsFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsDragOverComposer(true);
  };

  const onComposerDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (!dragBringsFiles(event.dataTransfer)) return;
    event.preventDefault();
    // Moving on to something inside the box is no way out of it.
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsDragOverComposer(false);
  };

  const onComposerDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!dragBringsFiles(event.dataTransfer)) return;
    event.preventDefault();
    setIsDragOverComposer(false);
    const dropped = readDroppedFiles(event.dataTransfer);
    focusComposer();
    // One of this draft's own pictures, let go over the box it is in.
    if (dropped.picture?.draftKey === draftKeyOf(composerDraftTarget)) return;
    if (dropped.picture === null) {
      addComposerFiles([...dropped.files]);
      return;
    }
    void loadDroppedFiles(dropped).then(
      (files) => {
        if (!addComposerFiles([...files])) return;
        // The user may be in another thread by now, and the message box that
        // would have saved it is gone.
        void import("../../composerDraftAttachmentSave").then(({ saveComposerDraftAttachments }) =>
          saveComposerDraftAttachments(composerDraftTarget),
        );
      },
      (error: unknown) =>
        toastManager.add(failureNotice({ title: "Couldn't read the picture", error })),
    );
  };
  const handleInterruptPrimaryAction = useCallback(() => {
    void onInterrupt();
  }, [onInterrupt]);
  const handleStopBackgroundWorkPrimaryAction = useCallback(() => {
    void onStopBackgroundWork();
  }, [onStopBackgroundWork]);
  // Stop beside approval decisions and blocking questions, which take the
  // footer's place. A background agent can ask after the turn settled, so the
  // wait needs its Stop here too.
  const sideStopButton = hasActiveTurn ? (
    <ComposerStopButton
      onInterrupt={handleInterruptPrimaryAction}
      preserveComposerFocus={isMobileViewport}
    />
  ) : isWaitingOnBackgroundWork ? (
    <ComposerStopButton
      onInterrupt={handleStopBackgroundWorkPrimaryAction}
      preserveComposerFocus={isMobileViewport}
      stops="background-work"
    />
  ) : null;
  // Typing while an approval waits: a message for the agent that asked
  // declines it and tells that agent what to do instead. In a room, a message
  // for another agent is asked or queued as usual and leaves the approval be.
  const approvalRedirectPlaceholder =
    isComposerApprovalState && !hasBlockingQuestion && roomDelivery === null
      ? `Type to decline and tell ${roomAgentLabels?.get(roomAgentKey(roomHolderId))?.name ?? "the agent"} what to do instead`
      : null;
  const approvalSendDisabled =
    isSendBusy ||
    isConnecting ||
    composerUnavailable ||
    sendBlocked !== null ||
    (activePendingApproval !== null &&
      respondingRequestIds.includes(activePendingApproval.requestId));
  const approvalSendButton =
    !isComposerApprovalState ||
    hasBlockingQuestion ||
    !composerSendState.hasSendableContent ? null : roomDelivery !== null ? (
      <ComposerRoomSendButton
        roomDelivery={roomDelivery}
        onRoomDeliveryChange={handleRoomDeliveryChange}
        disabled={approvalSendDisabled}
        preserveComposerFocus={isMobileViewport}
      />
    ) : (
      <ComposerDeclineAndSendButton
        disabled={approvalSendDisabled}
        preserveComposerFocus={isMobileViewport}
      />
    );
  const handleImplementPlanInNewThreadPrimaryAction = useCallback(() => {
    void onImplementPlanInNewThread();
  }, [onImplementPlanInNewThread]);
  const scheduleComposerCollapseCheck = useCallback(() => {
    if (!isMobileViewport) {
      return;
    }
    if (mobileComposerExpandInFlightRef.current) {
      return;
    }
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
    }
    composerBlurFrameRef.current = window.requestAnimationFrame(() => {
      composerBlurFrameRef.current = null;
      if (mobileComposerExpandInFlightRef.current) {
        return;
      }
      const composerSurface = composerSurfaceRef.current;
      const activeElement = document.activeElement;
      if (activeElement instanceof Element && isInsideComposerFloatingLayer(activeElement)) {
        return;
      }
      if (
        composerSurface &&
        activeElement instanceof Node &&
        composerSurface.contains(activeElement)
      ) {
        return;
      }
      setIsComposerFocused(false);
    });
  }, [isMobileViewport]);

  useEffect(() => {
    return () => {
      if (composerBlurFrameRef.current !== null) {
        window.cancelAnimationFrame(composerBlurFrameRef.current);
      }
      if (mobileComposerExpandFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
      }
      if (mobileComposerExpandReleaseFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
      }
    };
  }, []);

  // ------------------------------------------------------------------
  // Imperative handle
  // ------------------------------------------------------------------
  /** Whether the draft can take one more drawing, or one in place of a picture it holds. */
  const canAttachDrawing = useCallback(
    (replaces: PendingPicture | undefined) => {
      if (!selectedModelSupportsImages) {
        toastManager.add({
          type: "error",
          title: "Selected model doesn't accept images",
        });
        return false;
      }
      const draftNow = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      const kept = composerDraftAttachmentCount(draftNow) - (replaces ? 1 : 0);
      if (kept >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        toastManager.add({
          type: "error",
          title: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} items per message.`,
        });
        return false;
      }
      return true;
    },
    [composerDraftTarget, selectedModelSupportsImages],
  );

  // A drawing made in the picture viewer, which opens from anywhere.
  const attachPictureDrawing = useEffectEvent((drawing: PictureDrawing) => {
    const { imageDataUrl, note, url, replaces } = drawing;
    if (!activeThread || !canAttachDrawing(replaces)) return false;
    const stamp = {
      id: randomUUID(),
      threadId: activeThread.id,
      createdAt: new Date().toISOString(),
    };
    const drawings = drawingContextsRef.current;
    const redrawn =
      replaces?.kind === "drawing" ? drawings.find((entry) => entry.id === replaces.id) : undefined;
    commitDrawingContexts(
      redrawn
        ? drawings.map((entry) =>
            entry === redrawn ? { ...entry, ...stamp, imageDataUrl, note } : entry,
          )
        : [...drawings, { ...stamp, imageDataUrl, note, url, elements: [] }],
    );
    if (replaces?.kind === "attachment") {
      removeComposerAttachmentFromDraft(replaces.id);
    }
    focusComposer();
    return true;
  });
  const canAttachPictureDrawing = useEffectEvent(canAttachDrawing);
  useEffect(
    () =>
      registerPictureDrawingTarget({
        canAttach: (replaces) => canAttachPictureDrawing(replaces),
        attach: (drawing) => attachPictureDrawing(drawing),
      }),
    [],
  );

  useImperativeHandle(
    composerRef,
    () => ({
      focusAtEnd: () => {
        composerEditorRef.current?.focusAtEnd();
      },
      focusAt: (cursor: number) => {
        composerEditorRef.current?.focusAt(cursor);
      },
      openModelPicker: () => {
        setIsComposerModelPickerOpen(true);
      },
      openGoalEditor: (focus: GoalEditorFocusField = "objective") => {
        setGoalEditorFocusField(focus);
        setIsGoalEditorOpen(true);
      },
      openRoomReview: (threadRef) => {
        if (scopedThreadKey(threadRef) === scopedThreadKey(routeThreadRef)) {
          setReviewThreadKey(scopedThreadKey(threadRef));
        }
      },
      addRoomAgent: (instanceId, model) => addRoomAgent(instanceId, model),
      toggleModelPicker: () => {
        setIsComposerModelPickerOpen((open) => !open);
      },
      isModelPickerOpen: () => isComposerModelPickerOpen,
      readSnapshot: () => {
        return readComposerSnapshot();
      },
      resetCursorState: (options?: {
        cursor?: number;
        prompt?: string;
        detectTrigger?: boolean;
      }) => {
        const promptForState = options?.prompt ?? promptRef.current;
        const cursor = clampCollapsedComposerCursor(promptForState, options?.cursor ?? 0);
        setComposerHighlightedItemId(null);
        setComposerCursor(cursor);
        setComposerTrigger(
          options?.detectTrigger
            ? detectComposerTrigger(
                promptForState,
                expandCollapsedComposerCursor(promptForState, cursor),
              )
            : null,
        );
      },
      addTerminalContext: (selection: TerminalContextSelection) => {
        if (!activeThread) return;
        addComposerDraftTerminalContext(composerDraftTarget, {
          id: randomUUID(),
          threadId: activeThread.id,
          createdAt: new Date().toISOString(),
          ...selection,
        });
        window.requestAnimationFrame(() => {
          composerEditorRef.current?.focusAtEnd();
        });
      },
      addTranscriptHighlightContext: (selection: TranscriptHighlightContextSelection) => {
        if (!activeThread) return;
        addComposerDraftTranscriptHighlightContext(composerDraftTarget, {
          ...selection,
          id: randomUUID(),
          threadId: activeThread.id,
          createdAt: new Date().toISOString(),
        });
        window.requestAnimationFrame(() => {
          composerEditorRef.current?.focusAtEnd();
        });
      },
      addPickedElementContext: (
        context: PickedElementContext,
        options?: { readonly focus?: boolean },
      ) => {
        if (!activeThread) return;
        const existing = composerPickedElementContextsRef.current;
        // A re-pick that says nothing new -- same element, same note, same
        // grouping -- is a miss-click or a re-check, and one context is
        // enough. One that carries a new note or joins a new group is a new
        // statement about the element and gets its own chip.
        const key = pickedElementContextDedupKey(context);
        if (existing.some((entry) => pickedElementContextDedupKey(entry) === key)) {
          return;
        }
        commitPickedElementContexts([
          ...existing,
          {
            ...context,
            id: randomUUID(),
            threadId: activeThread.id,
            createdAt: new Date().toISOString(),
          },
        ]);
        if (options?.focus !== false) {
          window.requestAnimationFrame(() => {
            composerEditorRef.current?.focusAtEnd();
          });
        }
      },
      addDrawingContext: (context: DrawingContext) => {
        if (!activeThread || !canAttachDrawing(undefined)) return;
        commitDrawingContexts([
          ...drawingContextsRef.current,
          {
            ...context,
            id: randomUUID(),
            threadId: activeThread.id,
            createdAt: new Date().toISOString(),
          },
        ]);
        focusComposer();
      },
      addScreenshotAttachment: ({ dataUrl, name }) => {
        // The same two steps the desktop screen capture takes, for the same
        // reasons: the converter rejects anything that is not a PNG data URL,
        // and addComposerFiles applies the model-accepts-images check, the size
        // limits and the dedupe that this would otherwise have to restate.
        const file = desktopCapturedScreenshotToFile({ dataUrl, name, mimeType: "image/png" });
        if (file === null) {
          toastManager.add(
            failureNotice({
              title: "Couldn't take the screenshot",
              reason: "The captured image couldn't be read.",
            }),
          );
          return false;
        }
        const attached = addComposerFiles([file]);
        if (attached) {
          focusComposer();
        }
        return attached;
      },
      addTextFileAttachment: ({ name, text }) => {
        // Through addComposerFiles for the same reason the screenshot goes
        // there: the size limits, the attachment cap and the dedupe all live
        // in one place.
        const attached = addComposerFiles([new File([text], name, { type: "text/plain" })]);
        if (attached) {
          focusComposer();
        }
        return attached;
      },
      getSendContext: () => ({
        prompt: promptRef.current,
        images: composerAttachmentsRef.current,
        terminalContexts: composerTerminalContextsRef.current,
        transcriptHighlightContexts: composerTranscriptHighlightContextsRef.current,
        fileSelectionContexts: composerFileSelectionContextsRef.current,
        pickedElementContexts: composerPickedElementContextsRef.current,
        drawingContexts: drawingContextsRef.current,
        selectedPromptEffort,
        selectedModelOptionsForDispatch,
        selectedModelSelection,
        selectedProvider,
        selectedModel,
        selectedModelSupportsImages,
        selectedProviderModels,
        resolveReferences: (value) =>
          resolveComposerReferences(
            value,
            composerSkills,
            targetProvider === CODEX_AGENT_PROVIDER ? composerPlugins : [],
          ),
      }),
    }),
    [
      activeThread,
      addRoomAgent,
      canAttachDrawing,
      routeThreadRef,
      addComposerDraftTerminalContext,
      addComposerDraftTranscriptHighlightContext,
      composerDraftTarget,
      promptRef,
      composerAttachmentsRef,
      composerTerminalContextsRef,
      composerTranscriptHighlightContextsRef,
      composerFileSelectionContextsRef,
      isComposerModelPickerOpen,
      readComposerSnapshot,
      selectedModel,
      selectedModelOptionsForDispatch,
      selectedModelSelection,
      selectedModelSupportsImages,
      selectedPromptEffort,
      selectedProvider,
      selectedProviderModels,
      composerSkills,
      composerPlugins,
      targetProvider,
    ],
  );

  // Keep the same agent's usage and actions in both layouts. On phones
  // the meter sits beside the prompt, outside the row of send controls.
  const showMeterByPrompt =
    isMobileViewport && !isComposerApprovalState && !isComposerCollapsedMobile;
  const contextMeter = (
    <ComposerContextMeter
      activeContextWindow={activeContextWindow}
      providerAccountUsage={meterProviderAccountUsage}
      providerUsageInstanceId={
        // Sign-in runs on this computer. A thread that lives on
        // another one gets the notice without the offer.
        environmentId === primaryEnvironmentId ? meterInstanceId : null
      }
      contextWindowLabel={meterContextWindowLabel}
      onResetAccountUsage={canResetMeterProviderUsage ? requestMeterProviderUsageReset : undefined}
      accountUsageResetInFlight={isConsumingRateLimitResetCredit}
      onCompactContext={meterShowsSlotHolder ? onCompactContext : undefined}
      contextCompactDisabled={meterShowsSlotHolder ? contextCompactDisabled : undefined}
      contextCompactInFlight={meterShowsSlotHolder ? contextCompactInFlight : false}
      contextCompactDisabledReason={meterShowsSlotHolder ? contextCompactDisabledReason : undefined}
      modelNames={meterModelNames}
      modelLabel={meterModelLabel}
    />
  );

  // Render
  // ------------------------------------------------------------------
  return (
    <form
      ref={composerFormRef}
      onSubmit={submitComposer}
      className="relative mx-auto w-full min-w-0 max-w-4xl"
      data-chat-composer-form="true"
    >
      {reviewThreadKey === scopedThreadKey(routeThreadRef) &&
      roomsShown &&
      serverThreadExists &&
      hasRoomHistory(activeThread) ? (
        <RoomReviewAction
          onClose={() => setReviewThreadKey(null)}
          agents={roomAgents}
          cwd={gitCwd}
          sideTurns={activeThread?.sideTurns}
          voiceActive={activeThread?.voiceActive === true}
          onStop={props.onStopSideAnswer}
        />
      ) : null}
      {pendingRemoval?.threadKey === scopedThreadKey(routeThreadRef) ? (
        <LazyRoomRemovalDialog
          pending={pendingRemoval}
          agents={roomAgents}
          labels={
            activeThread
              ? buildRoomAgentLabels(
                  {
                    modelSelection: activeThread.modelSelection,
                    participants: activeThread.participants,
                    agentRole: activeThread.agentRole,
                  },
                  providerInstanceEntries,
                  (model, entry) => getPickerModelName(model, entry.driverKind),
                )
              : null
          }
          onClose={() => setPendingRemoval(null)}
        />
      ) : null}
      {/* Clipped sideways so a long line never widens the form, whose scroll
          width the right panel's resize check reads. */}
      <div className="min-w-0 overflow-x-clip">{stackedAbove}</div>
      {!isComposerCollapsedMobile && isThemePickerOpen ? (
        <div
          data-glass-surface="theme-picker"
          className="mx-auto mb-1.5 w-full overflow-hidden rounded-[var(--app-radius-xlarge)] border border-border bg-card"
        >
          <Suspense
            fallback={
              <SuspenseEscapeTrap
                onClose={() => {
                  setIsThemePickerOpen(false);
                  composerEditorRef.current?.focusAtEnd();
                }}
              />
            }
          >
            <LazyThemePickerStrip
              onClose={() => {
                setIsThemePickerOpen(false);
                composerEditorRef.current?.focusAtEnd();
              }}
              onNewTheme={() => {
                fillComposerPrompt(NEW_THEME_PROMPT);
                setNewThemeHintDismissed(false);
              }}
            />
          </Suspense>
        </div>
      ) : null}
      {!isComposerCollapsedMobile && !isThemePickerOpen && showNewThemeHint ? (
        <div
          data-glass-surface="new-theme"
          className="mx-auto mb-1.5 w-full overflow-hidden rounded-[var(--app-radius-xlarge)] border border-border bg-card"
        >
          <NewThemeHint
            onPickIdea={fillComposerPrompt}
            onClose={() => {
              setNewThemeHintDismissed(true);
              composerEditorRef.current?.focusAtEnd();
            }}
          />
        </div>
      ) : null}
      <div ref={sideBoxHost} data-side-slot="" className="peer/side flow-root" />
      {!isComposerCollapsedMobile && goalBarVisible && goalControls ? (
        <div
          data-glass-surface="goal"
          className={cn(
            "mx-auto w-[calc(100%-1.5rem)] overflow-hidden border border-b-0 border-border bg-card",
            "peer-empty/side:rounded-t-xl",
          )}
        >
          <ComposerGoalBar
            goal={threadGoal}
            waitLabel={goalWaitLabel}
            controls={goalControls}
            isRunning={hasActiveTurn}
            editorOpen={isGoalEditorOpen}
            editorFocusField={goalEditorFocusField}
            isDispatching={goalDispatching === true}
            onOpenEditor={(focus = "objective") => {
              setGoalEditorFocusField(focus);
              setIsGoalEditorOpen(true);
            }}
            onCloseEditor={() => setIsGoalEditorOpen(false)}
            onSetGoal={(input) => {
              onSetThreadGoal?.(input);
              setIsGoalEditorOpen(false);
            }}
            onClearGoal={() => {
              onClearThreadGoal?.();
              setIsGoalEditorOpen(false);
            }}
          />
        </div>
      ) : null}
      {/* The composer's outline: the theme art's frosted patch follows it (backdropZones.ts). */}
      <div
        data-glass-surface="composer"
        className={cn(
          "group rounded-[13px] p-px transition-[background-color,box-shadow] duration-200",
          composerProviderControls.showInteractionModeToggle &&
            interactionMode === "plan" &&
            "plan-mode-frame",
          composerProviderState.composerFrameClassName,
        )}
        onDragEnter={onComposerDragEnter}
        onDragOver={onComposerDragOver}
        onDragLeave={onComposerDragLeave}
        onDrop={onComposerDrop}
      >
        {/* A collapsed composer drops the standing context, never a notice
            about sending: those stay in front of the send button. */}
        <ComposerDock
          pullRequests={isComposerCollapsedMobile ? NO_COMPOSER_PULL_REQUESTS : pullRequests}
          notices={dockedNotices}
          liveControl={
            showsComputerLiveControl ? (
              <ComputerLiveControlRows
                environmentId={routeThreadRef.environmentId}
                control={computerControl}
              />
            ) : null
          }
        />
        <div
          ref={composerSurfaceRef}
          data-chat-composer-mobile-collapsed={isComposerCollapsedMobile ? "true" : "false"}
          className={cn(
            COMPOSER_SURFACE_CLASS_NAME,
            !isComposerCollapsedMobile &&
              hasComposerDockContent({
                pullRequests,
                notices: dockedNotices,
                liveControl: showsComputerLiveControl,
              }) &&
              "rounded-t-none",
            isDragOverComposer ? "border-primary/70 bg-accent/30" : "border-border",
            composerUnavailable ? "opacity-75" : null,
            composerProviderState.composerSurfaceClassName,
          )}
          onFocusCapture={(event) => {
            const activeElement = event.target;
            if (
              isComposerCollapsedMobile &&
              activeElement instanceof HTMLElement &&
              activeElement.closest('[data-chat-composer-collapsed-controls="true"]')
            ) {
              return;
            }
            if (composerBlurFrameRef.current !== null) {
              window.cancelAnimationFrame(composerBlurFrameRef.current);
              composerBlurFrameRef.current = null;
            }
            setIsComposerFocused(true);
          }}
          onBlurCapture={() => {
            scheduleComposerCollapseCheck();
          }}
        >
          {latestPeerReceipt && (
            <PeerMessageReceiptLine
              key={scopedThreadKey(routeThreadRef)}
              threadKey={scopedThreadKey(routeThreadRef)}
              receipt={latestPeerReceipt}
            />
          )}
          {peerMessages && (
            <QuietPeerMessageInbox
              key={routeThreadRef.threadId}
              notes={peerMessages.inbox}
              threadRef={routeThreadRef}
            />
          )}
          {!isComposerCollapsedMobile &&
            (activePendingApproval ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerPendingApprovalPanel
                  approval={activePendingApproval}
                  pendingCount={pendingApprovals.length}
                  mayAllow={mayAllowRequests}
                />
              </div>
            ) : computerApprovalCard !== null ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                {computerApprovalCard}
              </div>
            ) : pendingUserInputs.length > 0 ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerPendingUserInputPanel
                  pendingUserInputs={pendingUserInputs}
                  respondingRequestIds={respondingUserInputRequestIds}
                  answers={activePendingDraftAnswers}
                  questionIndex={activePendingQuestionIndex}
                  isTimelineScrolledAway={isTimelineScrolledAway}
                  onToggleOption={onSelectActivePendingUserInputOption}
                  onAdvance={onAdvanceActivePendingUserInput}
                  {...(onRespondToUserInput ? { onRespond: onRespondToUserInput } : {})}
                  onPrevious={onPreviousActivePendingUserInputQuestion}
                  onCustomAnswerChange={onChangeActivePendingUserInputCustomAnswer}
                  isUnavailable={composerUnavailable}
                  isAgentRunning={hasActiveTurn}
                  threadRef={routeThreadRef}
                  {...(onSkipActivePendingUserInput
                    ? { onSkip: onSkipActivePendingUserInput }
                    : {})}
                  {...(onCloseActivePendingUserInput
                    ? { onClose: onCloseActivePendingUserInput }
                    : {})}
                  {...(onReplyInChatToActivePendingUserInput
                    ? { onReplyInChat: onReplyInChatToActivePendingUserInput }
                    : {})}
                />
              </div>
            ) : pendingInvite !== null ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerAgentInvitePanel
                  key={pendingInvite.requestId}
                  threadRef={routeThreadRef}
                  invite={pendingInvite}
                />
              </div>
            ) : pendingChildThreadStarts !== null ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerChildThreadsPanel
                  key={pendingChildThreadStarts.batchId}
                  threadRef={routeThreadRef}
                  request={pendingChildThreadStarts}
                />
              </div>
            ) : pendingScheduleRequest !== undefined ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerScheduleRequestPanel
                  key={pendingScheduleRequest.requestId}
                  threadRef={routeThreadRef}
                  request={pendingScheduleRequest}
                />
              </div>
            ) : pendingSettingsChange !== null ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <LazyComposerSettingsChangePanel
                  key={pendingSettingsChange.requestId}
                  threadRef={routeThreadRef}
                  request={pendingSettingsChange}
                />
              </div>
            ) : pendingSecretRequest !== null ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerSecretRequestPanel
                  // Its typed text belongs to this computer, thread and
                  // request: a new key starts an empty card.
                  key={`${routeThreadRef.environmentId}:${routeThreadRef.threadId}:${pendingSecretRequest.request.requestId}`}
                  threadRef={routeThreadRef}
                  request={pendingSecretRequest.request}
                  agentName={pendingSecretRequest.agentName}
                  position={pendingSecretRequest.position}
                  count={pendingSecretRequest.count}
                />
              </div>
            ) : pendingPeerMessage && activeThread ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerPeerMessageApproval
                  key={`${routeThreadRef.environmentId}:${routeThreadRef.threadId}:${pendingPeerMessage.requestId}`}
                  senderTitle={
                    peerSenderAgent
                      ? `${activeThread.title} · ${peerSenderAgent}`
                      : activeThread.title
                  }
                  threadRef={routeThreadRef}
                  request={pendingPeerMessage}
                  trustedClient={computerControl?.state.trustedClient}
                  count={peerMessages.pending.length}
                />
              </div>
            ) : pendingRemoteStart !== null ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerRemoteStartPanel
                  key={`${pendingRemoteStart.environmentId}:${pendingRemoteStart.request.requestId}`}
                  pending={pendingRemoteStart}
                />
              </div>
            ) : hasChatReadCard ? (
              <Suspense fallback={null}>
                <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                  <LazyChatReadCard key={scopedThreadKey(routeThreadRef)} chat={routeThreadRef} />
                </div>
              </Suspense>
            ) : showPlanFollowUpPrompt && activeProposedPlan ? (
              <div className="rounded-t-[11px] border-b border-border/65 bg-muted/20">
                <ComposerPlanFollowUpBanner
                  key={activeProposedPlan.id}
                  planTitle={proposedPlanTitle(activeProposedPlan.planMarkdown) ?? null}
                />
              </div>
            ) : null)}

          {isComposerCollapsedMobile && activePendingApproval ? (
            <div
              className="rounded-t-[11px] border-b border-border/65 bg-muted/20"
              data-chat-composer-collapsed-controls="true"
            >
              <ComposerPendingApprovalPanel
                approval={activePendingApproval}
                pendingCount={pendingApprovals.length}
                mayAllow={mayAllowRequests}
              />
              <div
                data-slot="approval-actions"
                className="flex flex-wrap items-center justify-end gap-2 px-3 pb-3 select-none sm:px-4"
              >
                <ComposerPendingApprovalActions
                  // A new request gets new buttons: focus left on one answer
                  // must not let Enter give it to the next request.
                  key={activePendingApproval.requestId}
                  requestId={activePendingApproval.requestId}
                  availableDecisions={activePendingApproval.availableDecisions}
                  decisionWarnings={activePendingApproval.decisionWarnings}
                  defaultToNo={activePendingApproval.defaultToNo}
                  mayAllow={mayAllowRequests}
                  isResponding={respondingRequestIds.includes(activePendingApproval.requestId)}
                  onRespondToApproval={onRespondToApproval}
                />
                {sideStopButton}
              </div>
            </div>
          ) : null}

          {isComposerCollapsedMobile && !activePendingApproval && computerApprovalCard !== null ? (
            <div
              className="rounded-t-[11px] border-b border-border/65 bg-muted/20"
              data-chat-composer-collapsed-controls="true"
            >
              {computerApprovalCard}
            </div>
          ) : null}

          {showCollapsedMobilePromptRow ? (
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <button
                type="button"
                className={cn(
                  "min-w-0 flex-1 truncate bg-transparent p-0 text-left text-[14px] focus:outline-none",
                  prompt.trim() ? "text-foreground" : "text-muted-foreground/35",
                )}
                onPointerDown={(event) => event.preventDefault()}
                onClick={expandMobileComposer}
                aria-label="Expand composer"
              >
                {prompt.trim() || "Ask anything..."}
              </button>
              <button
                type="button"
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-30"
                disabled={collapsedComposerPrimaryActionDisabled}
                aria-label={collapsedComposerPrimaryActionLabel}
                onPointerDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  event.stopPropagation();
                  submitComposer();
                }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M8 3L8 13M8 3L4 7M8 3L12 7"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          ) : null}

          {isComposerBlockedByQuestion ? (
            <div
              data-chat-composer-blocked-by-question="true"
              className="flex items-center justify-between gap-3 px-3 py-2 sm:px-4"
            >
              <p
                className={cn(
                  "min-w-0 flex-1 truncate text-[14px] leading-6",
                  prompt.trim() ? "text-muted-foreground/70" : "text-muted-foreground/40",
                )}
              >
                {prompt.trim() || "Answer the question above, or stop the turn"}
              </p>
              {sideStopButton}
            </div>
          ) : (
            <>
              <div
                ref={composerMenuAnchorRef}
                className={cn(
                  "relative px-3 pb-2 sm:px-4",
                  hasComposerHeader ? "pt-2.5 sm:pt-3" : "pt-3.5 sm:pt-4",
                  isComposerCollapsedMobile && "hidden",
                )}
              >
                {composerMenuOpen && (
                  <div className="absolute inset-x-0 bottom-full z-20 mb-2 px-1">
                    <ComposerCommandMenu
                      maxListHeightPx={composerMenuRoom}
                      items={composerMenuItems}
                      resolvedTheme={resolvedTheme}
                      isLoading={isComposerMenuLoading}
                      triggerKind={composerTriggerKind}
                      providerGroupLabel={slashProviderLabel}
                      emptyStateText={composerMenuEmptyState}
                      activeItemId={activeComposerMenuItem?.id ?? null}
                      onHighlightedItemChange={onComposerMenuItemHighlighted}
                      onSelect={onSelectComposerItem}
                    />
                  </div>
                )}

                {!isComposerCollapsedMobile &&
                  !hasBlockingQuestion &&
                  (composerAttachments.length > 0 ||
                    failedHydrationAttachments.length > 0 ||
                    failedHydrationDrawings.length > 0) && (
                    <div className="mb-3 flex flex-wrap gap-2">
                      {composerAttachments.map((attachment) => (
                        <div
                          key={attachment.id}
                          className="relative h-16 w-16 overflow-hidden rounded-lg border border-border/80 bg-background"
                          title={attachment.name}
                        >
                          {attachment.previewUrl ? (
                            <ComposerImageAttachmentButton
                              name={attachment.name}
                              previewUrl={attachment.previewUrl}
                              draftKey={draftKeyOf(composerDraftTarget)}
                              onExpand={() => {
                                const preview = buildExpandedImagePreview(
                                  composerAttachments.map((entry) => ({
                                    ...entry,
                                    pending: { kind: "attachment" as const, id: entry.id },
                                  })),
                                  attachment.id,
                                );
                                if (!preview) return;
                                onExpandImage(preview);
                              }}
                            />
                          ) : attachment.type === "file" && attachment.kind === "other" ? (
                            // Nothing to preview here: the agent opens it from disk.
                            <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 text-center">
                              <FileIcon className="size-5 text-muted-foreground" />
                              <span className="w-full truncate text-[9px] leading-tight text-muted-foreground/80">
                                {attachment.name}
                              </span>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className={cn(
                                "flex h-full w-full cursor-zoom-in flex-col items-center justify-center gap-1 text-center",
                                // A PDF's page fills the tile; a name needs a margin.
                                attachment.type === "file" && attachment.kind === "pdf"
                                  ? undefined
                                  : "px-1",
                              )}
                              aria-label={`Preview ${attachment.name}`}
                              onClick={() => {
                                if (attachment.type !== "file" || attachment.kind === "other") {
                                  return;
                                }
                                onPreviewFile({
                                  name: attachment.name,
                                  kind: attachment.kind,
                                  // Slice re-labels the blob with the resolved canonical
                                  // MIME type (browsers report none for e.g. .md files).
                                  loadBlob: () =>
                                    Promise.resolve(
                                      attachment.file.slice(
                                        0,
                                        attachment.file.size,
                                        attachment.mimeType,
                                      ),
                                    ),
                                });
                              }}
                            >
                              {attachment.type === "file" && attachment.kind === "pdf" ? (
                                <ComposerPdfThumbnail
                                  file={attachment.file}
                                  name={attachment.name}
                                />
                              ) : (
                                <>
                                  <FileTextIcon className="size-5 text-muted-foreground" />
                                  <span className="w-full truncate text-[9px] leading-tight text-muted-foreground/80">
                                    {attachment.name}
                                  </span>
                                </>
                              )}
                            </button>
                          )}
                          {nonPersistedComposerImageIdSet.has(attachment.id) && (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span
                                    role="img"
                                    aria-label="Draft attachment may not persist"
                                    className="absolute left-1 top-1 inline-flex items-center justify-center rounded bg-background/85 p-0.5 text-amber-600"
                                  >
                                    <CircleAlertIcon className="size-3" />
                                  </span>
                                }
                              />
                              <TooltipPopup
                                side="top"
                                className="max-w-64 whitespace-normal leading-tight"
                              >
                                Draft attachment could not be saved locally and may be lost on
                                reload.
                              </TooltipPopup>
                            </Tooltip>
                          )}
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="absolute right-1 top-1 bg-background/80 hover:bg-background/90"
                            onClick={() => removeComposerAttachment(attachment.id)}
                            aria-label={`Remove ${attachment.name}`}
                          >
                            <XIcon />
                          </Button>
                        </div>
                      ))}
                      {failedHydrationAttachments.map((attachment) => (
                        <div
                          key={attachment.id}
                          className="relative h-16 w-16 overflow-hidden rounded-lg border border-border/80 bg-muted/40"
                          title={attachment.name}
                        >
                          <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 text-center">
                            <FileIcon className="size-5 text-muted-foreground" />
                            <span className="w-full truncate text-[9px] leading-tight text-muted-foreground/80">
                              {attachment.name}
                            </span>
                          </div>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <span
                                  role="img"
                                  aria-label="Draft attachment failed to load"
                                  className="absolute left-1 top-1 inline-flex items-center justify-center rounded bg-background/85 p-0.5 text-amber-600"
                                >
                                  <CircleAlertIcon className="size-3" />
                                </span>
                              }
                            />
                            <TooltipPopup
                              side="top"
                              className="max-w-64 whitespace-normal leading-tight"
                            >
                              Could not load attachment from browser storage. Reload or remove it.
                            </TooltipPopup>
                          </Tooltip>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            className="absolute right-1 top-1 bg-background/80 hover:bg-background/90"
                            onClick={() => removeComposerAttachment(attachment.id)}
                            aria-label={`Remove ${attachment.name}`}
                          >
                            <XIcon />
                          </Button>
                        </div>
                      ))}
                      {failedHydrationDrawings.map((drawing) => {
                        const label = drawing.note?.trim() || "Marked-up screenshot";
                        return (
                          <div
                            key={drawing.id}
                            className="relative h-16 w-16 overflow-hidden rounded-lg border border-border/80 bg-muted/40"
                            title={label}
                          >
                            <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 text-center">
                              <FileIcon className="size-5 text-muted-foreground" />
                              <span className="w-full truncate text-[9px] leading-tight text-muted-foreground/80">
                                {label}
                              </span>
                            </div>
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span
                                    role="img"
                                    aria-label="Draft drawing failed to load"
                                    className="absolute left-1 top-1 inline-flex items-center justify-center rounded bg-background/85 p-0.5 text-amber-600"
                                  >
                                    <CircleAlertIcon className="size-3" />
                                  </span>
                                }
                              />
                              <TooltipPopup
                                side="top"
                                className="max-w-64 whitespace-normal leading-tight"
                              >
                                Could not load drawing from browser storage. Reload or remove it.
                              </TooltipPopup>
                            </Tooltip>
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              className="absolute right-1 top-1 bg-background/80 hover:bg-background/90"
                              onClick={() =>
                                removeComposerDraftDrawingContext(composerDraftTarget, drawing.id)
                              }
                              aria-label={`Remove ${label}`}
                            >
                              <XIcon />
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                {!isComposerCollapsedMobile && !hasBlockingQuestion && holdsUnseenPicture && (
                  <p
                    className="mb-2 text-[12px] leading-5 text-muted-foreground"
                    data-composer-unseen-picture="true"
                  >
                    {meterModelLabel} can't see images. To use them, pick another model.
                  </p>
                )}

                {!isComposerCollapsedMobile &&
                  !hasBlockingQuestion &&
                  composerTerminalContexts.length > 0 && (
                    <ComposerPendingTerminalContexts
                      contexts={composerTerminalContexts}
                      onRemove={removeComposerTerminalContextFromDraft}
                      className="mb-2"
                    />
                  )}

                {!isComposerCollapsedMobile &&
                  !hasBlockingQuestion &&
                  composerPickedElementContexts.length > 0 && (
                    <ComposerPendingPickedElementContexts
                      contexts={composerPickedElementContexts}
                      onRemove={removePickedElementContext}
                      onUpdateNote={updatePickedElementNote}
                      onReveal={onRevealPickedElement}
                      className="mb-2"
                    />
                  )}

                {!isComposerCollapsedMobile &&
                  !hasBlockingQuestion &&
                  composerDrawingContexts.length > 0 && (
                    <ComposerPendingDrawingContexts
                      contexts={composerDrawingContexts}
                      onRemove={removeDrawingContext}
                      onUpdateNote={updateDrawingNote}
                      className="mb-2"
                    />
                  )}

                {!isComposerCollapsedMobile &&
                  !hasBlockingQuestion &&
                  composerTranscriptHighlightContexts.length > 0 && (
                    <ComposerPendingTranscriptHighlightContexts
                      contexts={composerTranscriptHighlightContexts}
                      onRemove={removeComposerTranscriptHighlightContextFromDraft}
                      onUpdateNote={updateComposerTranscriptHighlightContextNote}
                      className="mb-2"
                    />
                  )}

                {!isComposerCollapsedMobile &&
                  !hasBlockingQuestion &&
                  composerFileSelectionContexts.length > 0 && (
                    <ComposerPendingFileSelectionContexts
                      contexts={composerFileSelectionContexts}
                      onRemove={removeComposerFileSelectionContextFromDraft}
                      className="mb-2"
                    />
                  )}

                <div className={showMeterByPrompt ? "flex items-start gap-1.5" : "contents"}>
                  <div
                    className="relative min-w-0 flex-1"
                    onFocusCapture={handleComposerEditorFocusCapture}
                    onBlurCapture={handleComposerEditorBlurCapture}
                  >
                    <PeerDraftEnvironment value={environmentId}>
                      <ComposerPromptEditor
                        editorRef={composerEditorRef}
                        value={prompt}
                        cursor={composerCursor}
                        terminalContexts={[]}
                        skills={composerSkills}
                        recognizedSlashCommands={recognizedSlashCommands}
                        highlightWorkflowKeyword={
                          workflowKeywordActive && !workflowKeywordSuppressed
                        }
                        skillAvailability={composerSkillAvailability}
                        threadRef={routeThreadRef}
                        linkPillContainerRef={composerMenuAnchorRef}
                        onRemoveTerminalContext={removeComposerTerminalContextFromDraft}
                        onChange={onPromptChange}
                        onCommandKeyDown={onComposerCommandKey}
                        // An open menu keeps Shift+Enter as it was.
                        continueNumberedLists={continueNumberedLists && !composerMenuOpen}
                        onPaste={onComposerPaste}
                        suggestion={promptSuggestionDisplay}
                        placeholder={
                          threadLocked
                            ? threadLocked.reason
                            : isComposerApprovalState && hasBlockingQuestion
                              ? "Resolve this approval request to continue"
                              : approvalRedirectPlaceholder !== null
                                ? approvalRedirectPlaceholder
                                : hasBlockingQuestion
                                  ? "Answer the question above, or stop the turn"
                                  : showPlanFollowUpPrompt && activeProposedPlan
                                    ? "Add feedback to refine the plan, or leave this blank to implement it"
                                    : environmentUnavailable
                                      ? `${environmentUnavailable.label} is ${
                                          environmentUnavailable.connectionState === "connecting"
                                            ? "connecting"
                                            : "disconnected"
                                        }`
                                      : defaultComposerPlaceholder
                        }
                        disabled={isConnecting || hasBlockingQuestion || composerUnavailable}
                      />
                    </PeerDraftEnvironment>
                  </div>
                  {showMeterByPrompt && (
                    <div className="-mt-2 -me-1.5 mb-0.5 flex shrink-0">{contextMeter}</div>
                  )}
                </div>
                {workflowKeywordActive ? (
                  <ComposerWorkflowKeywordHint
                    suppressed={workflowKeywordSuppressed === true}
                    onToggle={onToggleWorkflowKeyword}
                  />
                ) : null}
              </div>

              {/* Bottom toolbar */}
              {isComposerCollapsedMobile ? null : activePendingApproval ? (
                <div
                  data-slot="approval-actions"
                  className="flex flex-wrap items-center justify-end gap-2 px-2.5 pb-2.5 select-none sm:px-3 sm:pb-3"
                >
                  <ComposerPendingApprovalActions
                    // A new request gets new buttons: focus left on one answer
                    // must not let Enter give it to the next request.
                    key={activePendingApproval.requestId}
                    requestId={activePendingApproval.requestId}
                    availableDecisions={activePendingApproval.availableDecisions}
                    decisionWarnings={activePendingApproval.decisionWarnings}
                    defaultToNo={activePendingApproval.defaultToNo}
                    mayAllow={mayAllowRequests}
                    isResponding={respondingRequestIds.includes(activePendingApproval.requestId)}
                    onRespondToApproval={onRespondToApproval}
                  />
                  {approvalSendButton ?? sideStopButton}
                </div>
              ) : (
                <div
                  data-chat-composer-footer="true"
                  className={cn(
                    "flex min-w-0 flex-nowrap items-center justify-between gap-x-1.5 overflow-visible px-2.5 pb-2.5 sm:px-3 sm:pb-3",
                    isMobileViewport && "pb-1.5",
                  )}
                >
                  <div
                    data-chat-composer-actions="left"
                    data-model-fallback-chip={
                      activeModelFallback && activeFallbackModelDisplayName ? "true" : undefined
                    }
                    // The settings button's effort, and a room's faded agent
                    // icons, drop out when this row leaves too little room for
                    // the model name (container queries in ProviderModelPicker).
                    className="group/composer-left @container/composer-left -m-1 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                  >
                    {/* Hover labels here wait a moment: the pointer crosses the model,
                        mode and access buttons on its way along the row. */}
                    <TooltipProvider delay={COMPOSER_ROW_TOOLTIP_DELAY_MS}>
                      <input
                        ref={imageFileInputRef}
                        type="file"
                        accept="image/*"
                        multiple
                        className="sr-only"
                        tabIndex={-1}
                        aria-hidden="true"
                        onChange={onAttachmentFileInputChange}
                      />
                      <input
                        ref={cameraFileInputRef}
                        type="file"
                        accept="image/*"
                        capture="environment"
                        className="sr-only"
                        tabIndex={-1}
                        aria-hidden="true"
                        onChange={onAttachmentFileInputChange}
                      />
                      {/* Any file: agents open what they can't take directly from disk. */}
                      <input
                        ref={attachmentFileInputRef}
                        type="file"
                        multiple
                        className="sr-only"
                        tabIndex={-1}
                        aria-hidden="true"
                        onChange={onAttachmentFileInputChange}
                      />
                      <ComposerAddMenu
                        isMobileViewport={isMobileViewport}
                        disabled={attachmentsDisabled}
                        disabledReason={attachmentsDisabledReason}
                        canReferenceProjectFiles={canReferenceWorkspaceFiles}
                        onAttachFiles={addMenuHandlers.onAttachFiles}
                        onAddPhotos={addMenuHandlers.onAddPhotos}
                        onTakePhoto={addMenuHandlers.onTakePhoto}
                        onReferenceProjectFile={addMenuHandlers.onReferenceProjectFile}
                        onPickChat={canPickChat ? addMenuHandlers.onPickChat : undefined}
                        stash={stashProps}
                        open={isAddMenuOpen}
                        onOpenChange={setIsAddMenuOpen}
                        stashListOpen={isStashListOpen}
                        onStashListOpenChange={setIsStashListOpen}
                      />
                      {canPickChat &&
                        !attachmentsDisabled &&
                        pickerSender === scopedThreadKey(routeThreadRef) && (
                          <Suspense fallback={null}>
                            <PeerChatPicker
                              sender={routeThreadRef}
                              projectId={activeThread.projectId}
                              prompt={prompt}
                              ceiling={{ runtimeMode, interactionMode }}
                              onClose={() => {
                                setPickerSender(null);
                                focusComposer();
                              }}
                              onSelect={(destination) => {
                                setPickerSender(null);
                                const text = promptRef.current;
                                const cursor = expandCollapsedComposerCursor(text, composerCursor);
                                const space =
                                  cursor > 0 && !/\s/.test(text[cursor - 1]!) ? " " : "";
                                applyPromptReplacement(
                                  cursor,
                                  cursor,
                                  space + peerDestinationToken(destination) + " ",
                                );
                              }}
                            />
                          </Suspense>
                        )}
                      <ProviderModelPicker
                        compact={isMobileViewport}
                        // In a room the button names who the message goes to,
                        // and the card lists the agents above the models.
                        room={roomsShown ? roomAgents : null}
                        activeInstanceId={selectedInstanceId}
                        model={selectedModelForPickerWithCustomFallback}
                        lockedProvider={lockedProvider}
                        instanceEntries={providerInstanceEntries}
                        keybindings={keybindings}
                        modelOptionsByInstance={modelOptionsByInstance}
                        terminalOpen={terminalOpen}
                        providerSettingsShown={isAppBackendEnvironment(environmentId)}
                        side="top"
                        open={isComposerModelPickerOpen}
                        summary={settingsTriggerSummary}
                        settings={
                          <LazyModelPickerSettings
                            traits={settingsTraitsTarget}
                            mode={settingsModeControl}
                            access={settingsAccessControl}
                          />
                        }
                        settingsWhileAdding={
                          <LazyModelPickerSettings
                            traits={null}
                            traitsNote="The new agent starts at its model's usual effort. Change it once it joins."
                            mode={settingsModeControl}
                            access={settingsAccessControl}
                          />
                        }
                        {...(composerProviderState.modelPickerIconClassName
                          ? {
                              activeProviderIconClassName:
                                composerProviderState.modelPickerIconClassName,
                            }
                          : {})}
                        onOpenChange={(open) => {
                          setIsComposerModelPickerOpen(open);
                        }}
                        onInstanceModelChange={onProviderModelSelect}
                      />
                      {runControlsOnRow ? (
                        <ComposerRunControls
                          mode={modeControl}
                          access={accessControl}
                          focusComposer={focusComposer}
                        />
                      ) : null}
                      {activeModelFallback && activeFallbackModelDisplayName ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                data-chat-model-fallback-chip="true"
                                className={cn(
                                  "inline-flex h-7 shrink-0 cursor-help items-center gap-1.5 rounded-full border border-warning/25 bg-warning/8 px-2 text-[11px] font-medium text-warning-foreground sm:h-6",
                                  isMobileViewport ? "max-w-36" : "max-w-52",
                                )}
                              />
                            }
                          >
                            <CircleAlertIcon aria-hidden="true" className="size-3 shrink-0" />
                            <span className="min-w-0 truncate">
                              {isMobileViewport
                                ? activeFallbackModelDisplayName
                                : `Fallback: ${activeFallbackModelDisplayName}`}
                            </span>
                          </TooltipTrigger>
                          <TooltipPopup
                            side="top"
                            className="max-w-72 whitespace-normal leading-tight"
                          >
                            {activeModelFallback.detail ??
                              `Using ${activeModelFallback.activeModel} instead of ${activeModelFallback.requestedModel}.`}
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                    </TooltipProvider>
                  </div>

                  {/* The desktop meter stays between dictation and Send. */}
                  <div
                    ref={observeComposerFooterReserve}
                    data-chat-composer-actions="right"
                    data-chat-composer-primary-actions-compact={
                      isComposerPrimaryActionsCompact ? "true" : "false"
                    }
                    className={cn(
                      "ml-auto flex shrink-0 flex-nowrap items-center justify-end",
                      isMobileViewport ? "min-h-11 gap-4" : "gap-1.5 sm:gap-2",
                    )}
                  >
                    <ComposerDictationControl
                      environmentId={environmentId}
                      disabledReason={
                        dictationDisabledReason ??
                        (noteIsDictating ? DICTATION_IN_USE_REASON : null)
                      }
                      isMobileViewport={isMobileViewport}
                      dictation={dictation}
                      gestures={dictationGestures}
                    />

                    {!isMobileViewport && contextMeter}
                    <ComposerPrimaryActions
                      compact={isComposerPrimaryActionsCompact}
                      isRunning={hasActiveTurn}
                      showPlanFollowUpPrompt={
                        pendingUserInputs.length === 0 && showPlanFollowUpPrompt
                      }
                      promptHasText={prompt.trim().length > 0}
                      isSendBusy={isSendBusy}
                      isConnecting={isConnecting}
                      isEnvironmentUnavailable={composerUnavailable}
                      sendBlockedReason={sendBlocked?.reason ?? null}
                      isPreparingWorktree={isPreparingWorktree}
                      hasSendableContent={
                        !hasBlockingQuestion && composerSendState.hasSendableContent
                      }
                      preserveComposerFocus={isMobileViewport}
                      runtimeMode={accessLevel.shown}
                      runtimeModeOptions={accessLevel.options}
                      onRuntimeModeChange={handleRuntimeModeChange}
                      followUpDelivery={followUpDelivery}
                      onFollowUpDeliveryChange={handleFollowUpDeliveryChange}
                      roomDelivery={roomDelivery}
                      onRoomDeliveryChange={handleRoomDeliveryChange}
                      onStopBackgroundWork={
                        isWaitingOnBackgroundWork
                          ? handleStopBackgroundWorkPrimaryAction
                          : undefined
                      }
                      onInterrupt={handleInterruptPrimaryAction}
                      onImplementPlanInNewThread={handleImplementPlanInNewThreadPrimaryAction}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {rateLimitResetCreditDialog}
    </form>
  );
});
