import { visiblePluginMentions } from "~/composerMentionPath";
import {
  type EnvironmentId,
  type MessageAgentModel,
  type MessageSentFrom,
  type MessageTrigger,
  type MessageId,
  type OrchestrationAgentRequest,
  type OrchestrationAwaitedBackgroundTask,
  type OrchestrationCheckBack,
  type OrchestrationLatestTurnState,
  type OrchestrationThreadVerificationState,
  type OrchestrationVerificationRun,
  type ProjectNoteSuggestion,
  type ProviderDriverKind,
  PROVIDER_DISPLAY_NAMES,
  type RemoteChildThread,
  type RoomAgentRequestId,
  type ServerProviderSkill,
  type SideTurnId,
  type ThreadId,
  type ThreadParticipantId,
  type TurnId,
} from "@threadlines/contracts";
import { isAttachmentOnlyBootstrapPrompt } from "@threadlines/shared/fileAttachments";
import type { StoredPictureRef } from "@threadlines/shared/storedPictures";
import { WorkflowRunCard, type WorkflowRunActions } from "./WorkflowRunCard";
import { type AgentCheck, checksToTurnOn } from "./agentChecks.logic";
import { AgentChecksCard } from "./AgentChecks";
import { ChecksToTurnOnCard } from "./ChecksToTurnOn";
import { ConversationSkeleton } from "./ConversationSkeleton";
import {
  VerificationCheckCard,
  VerificationPausedNotice,
  type VerificationActions,
} from "./VerificationCheckCard";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { SideRow, WorkingTimer, formatWorkingDuration } from "./SideBox";
import {
  createContext,
  Fragment,
  lazy,
  memo,
  Suspense,
  use,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  LegendList,
  type LegendListRef,
  type OnViewableItemsChangedInfo,
} from "@legendapp/list/react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import {
  deriveTimelineEntries,
  formatSubagentListName,
  isActiveSubagentStatus,
  type McpAuthReconnectAction,
  type ProviderAuthReconnectAction,
  type SubagentProgressItem,
  type ThreadSubagentHistoryEntry,
} from "../../session-logic";
import { AgentFace } from "./AgentFace";
import {
  AgentLineClock,
  AgentLineFace,
  AgentLineGoArrow,
  LiveAgentLines,
  RAIL_HEAD_ICON_VIEWBOX,
  TurnAgentCount,
  useAgentLineEntrances,
} from "./AgentLines";
import {
  formatLiveAgentStatusRows,
  formatSubagentReceiptOutcome,
  formatSubagentReceiptSummary,
  liveAgentTrackerSignature,
  mergeSubagentLists,
  parseLiveAgentTrackerSignature,
  resolveSubagentProvider,
  selectTurnAgents,
  summarizeTurnAgents,
  type AgentBranchStatus,
  type LiveAgentStatusRoster,
  type TurnAgentSummary,
} from "./agentsPanel.logic";
import {
  createUpwardScrollDetector,
  DEFAULT_SCROLL_END_TOLERANCE_PX,
  isScrollMetricsAtEnd,
} from "../ChatView.logic";
import { agentPageHookMiddlePx } from "./agentPageRow.logic";
import { MCP_APP_TITLE_MIDDLE_PX } from "./mcpAppClient";
import { LazyAgentPageRow, LazyMcpAppCard } from "./chatLazyParts";
import { isSecretAnswerMessage, SecretAnswerRow } from "./SecretAnswerRow";
import { QuestionReplyItems } from "./QuestionReply";
import { questionReplyOpens, questionReplyText } from "../../questionReply";
import {
  CodeBlockRunScopeContext,
  CommandOutputMessage,
  CommandRequestRow,
  commandRequestTitleMiddlePx,
  isCommandOutputMessage,
  type CodeBlockRunScope,
} from "./CommandRuns";
import {
  type ChatAttachment,
  type ChatMessage,
  type SidebarThreadSummary,
  type TurnDiffSummary,
} from "../../types";
import { chatAttachmentPreviewQueryOptions } from "../../lib/attachmentPreviewQuery";
import { environmentRequiresRpcAssetTransport } from "../../environments/runtime";
import { summarizeTurnDiffStats } from "../../lib/turnDiffTree";
import { useWsConnectionStatus } from "../../rpc/wsConnectionState";
import ChatMarkdown from "../ChatMarkdown";
import {
  agentMessagePreview,
  setAgentMessageOpened,
  useAgentMessageOpened,
} from "./agentMessageFolds";
import { ScheduledRunIcon } from "../scheduled/ScheduledRunIcon";
import {
  ArrowDownIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  Clock3Icon,
  FileIcon,
  FileTextIcon,
  GitForkIcon,
  ImageIcon,
  KeyRoundIcon,
  LoaderIcon,
  LogInIcon,
  MessageCircleQuestionMarkIcon,
  MonitorDownIcon,
  NotebookPenIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ReplyIcon,
  PencilIcon,
  SplitIcon,
  SmartphoneIcon,
  SquarePenIcon,
  TabletIcon,
  TerminalIcon,
  Undo2Icon,
} from "lucide-react";
import { Button } from "../ui/button";
import { StickyGroupHeader } from "../ui/StickyGroupHeader";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { buildExpandedImagePreview, ExpandedImagePreview } from "./ExpandedImagePreview";
import { usePinchToExpand } from "./usePinchToExpand";
import { scopeThreadRef } from "@threadlines/client-runtime";
import { useLoadingReveal } from "../../lib/loadingReveal";
import { pictureDragProps } from "../../lib/pictureDrag";
import { sentPictureRemoval } from "./sentPictureRemoval";
import { PICTURE_TOUCH_CLASS_NAME, usePictureMenu } from "./usePictureMenu";
import type { FilePreviewRequest } from "./FilePreviewDialog";
import { loadChatAttachmentBlob } from "../../lib/attachmentPreviewQuery";
import {
  PLAN_TITLE_MIDDLE_PX,
  ProposedPlanCard,
  type ProposedPlanCardStatus,
} from "./ProposedPlanCard";
import { ChangedFilesTree } from "./ChangedFilesTree";
import { DiffStatLabel, hasNonZeroStat } from "./DiffStatLabel";
import { MessageCopyButton } from "./MessageCopyButton";
import { ActivityGroup } from "./ActivityGroup";
import { capitalize } from "./activityWording";
import {
  activityStepFromWorkLogEntry,
  newestThoughtSentence,
  stretchDurationMs,
  threadlinesRoomToolOf,
  type ActivityStep,
} from "./activitySteps";
import { useLiveCommandsStatus } from "./backgroundRunOutput";
import {
  describeThreadStartCall,
  parseThreadStartResult,
  threadStartCallHasRecord,
  useChildRequestState,
  useChildThreadsStartedIn,
  useRemoteChildren,
  unnamedThreadOrigin,
  useThreadMessageSource,
  type ThreadStartCall,
} from "../../childThreads";
import { selectEnvironmentState, useStore } from "../../store";
import {
  anchorFromListPlace,
  forgetThreadScroll,
  type InitialScroll,
  initialScrollForThread,
  readThreadScroll,
  rememberThreadScroll,
} from "../../threadScrollMemory";
import {
  remoteChildStanding,
  remoteChildStatusText,
  resolveThreadStatusPill,
  type ThreadStatusPill,
} from "../Sidebar.logic";
import { useComputerLabel } from "../sidebar/linkedComputers";
import { useConnectedComputerCapability } from "../../environments/computerCapabilities";
import { ThreadStatusText, threadWorkingClockStartedAt } from "../sidebar/InboxRows";
import { resolveSessionProviderRef } from "./providerIconUtils";
import {
  computeStableMessagesTimelineRows,
  NO_STABLE_TIMELINE_ROWS,
  deriveFindTimelineRows,
  type deriveMessagesTimelineRows,
  deriveRememberedMessagesTimelineRows,
  estimateTimelineRowHeight,
  hasAnswerFooter,
  resolveAssistantMessageCopyState,
  foldsAgentMessage,
  movedInBroughtLine,
  restartLine,
  scheduledRunMessageId,
  shouldCollapseUserMessage,
  timelineMessageView,
  timelineRowTurnIds,
  type StableMessagesTimelineRowsState,
  type TimelineWorkEntry,
  type TurnSummary,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { isSettledThreadStartEntry, threadStartTurnKey } from "./timelineRowsShared";
import { TerminalContextInlineChip } from "./TerminalContextInlineChip";
import {
  PickedElementContextChip,
  PickedElementContextGroupChip,
} from "./ComposerPendingPickedElementContexts";
import {
  TRANSCRIPT_HIGHLIGHT_CARD_LABEL_CLASS_NAME,
  TranscriptHighlightContextCard,
} from "./TranscriptHighlightContextCard";
import { TooltipProvider, TooltipWrapper } from "../ui/tooltip";
import {
  describeCheckBack,
  formatCheckBackTime,
  liveCheckBacks,
  nextCheckBack,
} from "./checkBacks";
import { useLocalDayStartMs } from "../../hooks/useLocalDayStartMs";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import {
  deriveDisplayedUserMessageState,
  type ParsedTerminalContextEntry,
} from "~/lib/terminalContext";
import {
  groupPickedElementContexts,
  type PickedElementContext,
  type PickedElementContextDraft,
} from "~/lib/pickedElementContext";
import {
  formatDrawingSource,
  formatParsedDrawingDescriptor,
  type ParsedDrawingContextEntry,
} from "~/lib/drawingContext";
import { cn, pluralize } from "~/lib/utils";
import { useUiStateStore } from "~/uiStateStore";
import { type TimestampFormat } from "@threadlines/contracts/settings";
import {
  formatDateAndTime,
  formatShortTimestamp,
  formatTimestamp,
  uses12HourClock,
} from "../../timestampFormat";
import { useSettings } from "../../hooks/useSettings";
import { useStreamingHeightFloor } from "../../hooks/useStreamingHeightFloor";
import {
  StreamingRevealSyncContext,
  useStreamingTextReveal,
} from "../../hooks/useStreamingTextReveal";
import { findSearchTextHighlightSpans } from "../../lib/searchTextHighlight";

import {
  buildInlineTerminalContextText,
  splitUserMessageText,
} from "./userMessageTerminalContexts";
import { renderPeerDestinations } from "./PeerDestination";
import { SkillInlineText } from "./SkillInlineText";
import { createEndFollower, type EndFollower } from "./followEnd";
import {
  finiteScrollMetric,
  holdTimelineRow,
  REVEAL_VIEW_POSITION,
  revealTimelineRow,
  scrollRectIntoTimelineView,
} from "./timelineReveal";
import {
  clickedFoldToggle,
  findSectionToggle,
  findTimelineRow,
  foldClosingFromBelow,
  openTimelineSections,
  type OpenSection,
  onceFoldDrawn,
} from "./openFolds";
import { isAnswerPanel, userWrote } from "./timelineRowKinds";
import { ShowLessButton } from "./ShowLessButton";
import {
  WorkingAnchorDots,
  isWaitingOnUserState,
  workingDotsStateForLabel,
} from "./WorkingAnchorDots";
import { WorkingShimmer } from "./WorkingShimmer";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { useLocalImagePreview } from "~/hooks/useLocalImagePreview";
import { loadStoredPicture, useStoredPicture } from "~/hooks/useStoredPicture";
import type {
  ParsedTranscriptHighlightContextEntry,
  TranscriptHighlightContextSelection,
  TranscriptHighlightSourceRole,
} from "~/lib/transcriptHighlightContext";
import {
  formatTranscriptHighlightContextPreview,
  transcriptHighlightRoleWord,
} from "~/lib/transcriptHighlightContext";

import {
  type AgentModelLabeler,
  describeRoomAgentMessage,
  describeRoomInvite,
  messageAgentLabels,
  type OwnAgentLabels,
  type RoomAgentLabel,
  type RoomAgentNames,
  roomAgentKey,
  sameRoomAgentLabels,
  useRoomAgentNames,
} from "../../rooms";
import { useKept, useStableHandlers } from "../../hooks/useStableIdentity";
import { shallow } from "zustand/vanilla/shallow";
import { RoomReviewTag } from "./RoomReviewTag";
import {
  CaptionAgentName,
  CaptionName,
  CaptionSeparator,
  CHAT_CAPTION_TEXT_CLASS,
  ChatCaption,
} from "./ChatCaption";
import {
  foldedSideExchanges,
  sideLive,
  cutByRestart,
  sideResult,
  sideRowId,
  sideStatus,
  type SideAnswerView,
} from "./sideAnswers";
import { ChatFind } from "./chatFind/ChatFind";
import { TranscriptSelectionLayer } from "./TranscriptSelectionPopover";
import type { ChatFindRowContext } from "./chatFind/chatFindRows";
import {
  useAllowedAzureDevOpsHosts,
  useAllowedBitbucketHosts,
  useAllowedGiteaHosts,
  useAllowedGitHubHosts,
  useAllowedGitLabHosts,
} from "../pull-requests/PullRequestHoverCard";
import { useChatFindStore } from "../../chatFindStore";
import { feedTailSteps, isFeedList, isRecordedCall } from "./feed";
import {
  FeedBars,
  type FeedBarGroup,
  FeedFiles,
  FeedUpdate,
  FeedWords,
  COMPACT_FEED_PX,
  useFeedWidth,
} from "./FeedRow";
import { feedStep, isCheckpointFileList, isRestartStop, readFeedFacts } from "./feedSteps";
import {
  feedPartId,
  type FeedView,
  type HeldFeed,
  newestFeedEvent,
  nextHeldFeed,
  readOpenedFeeds,
  rememberOpenedFeeds,
  useReaderHoldsChat,
  withFeedOpen,
} from "./feedView";
import { detailEntranceRef, rowEntranceRef } from "./timelineEntrance";

// ---------------------------------------------------------------------------
// Context — shared state consumed by every row component via Context.
// Propagates through LegendList's memo boundaries for shared callbacks and
// non-row-scoped state. `nowIso` is intentionally excluded — self-ticking
// components (WorkingTimer, LiveElapsed) handle it.
// ---------------------------------------------------------------------------

/** Opens another thread; see MessagesTimelineProps.onOpenThread. */
export type OpenThread = (
  threadId: ThreadId,
  environmentId?: EnvironmentId,
  how?: "linked",
) => void;

interface TimelineRowSharedState {
  formatTimestamp: (iso: string) => string;
  timestampFormat: TimestampFormat;
  /** Room agents by `roomAgentKey`; null outside rooms. */
  roomAgents: ReadonlyMap<string, RoomAgentLabel> | null;
  /** Their names alone, unchanged until one changes: what steps are worded from. */
  roomAgentNames: RoomAgentNames | null;
  /** Names an agent the way a message recorded it; null when unavailable. */
  agentModelLabeler: AgentModelLabeler | null;
  /** Agent messages that start a new speaker's stretch and carry an author line. */
  authorLineMessageIds: ReadonlySet<MessageId>;
  /** Room requests still open, by their request message. */
  openAgentRequestByMessageId: ReadonlyMap<MessageId, OrchestrationAgentRequest>;
  queuedFollowUpIds: ReadonlySet<string>;
  /**
   * Request messages of requests answered on the side (invites, and asks and
   * reviews), by request: a reply to one reads as one line.
   */
  sideAnswerRequests: ReadonlyMap<RoomAgentRequestId, ChatMessage>;
  routeThreadKey: string;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  workspaceRoot: string | undefined;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  turnDiffSummaryByTurnId: ReadonlyMap<TurnId, TurnDiffSummary>;
  resolvedProviderAuthReconnectIds: ReadonlySet<string>;
  mcpAuthReconnectStatusByServerName: ReadonlyMap<string, McpAuthReconnectStatus>;
  failedTurnRetry: FailedTurnRetryAction | null;
  onRevertUserMessage: (messageId: MessageId) => void;
  onContinueInNewThread?: (messageId: MessageId) => void;
  /** Stops a side answer; absent where side answers cannot be asked. */
  onStopSideAnswer?: ((sideTurnId: SideTurnId) => void) | undefined;
  /** Interrupts the active turn; used by the foreground shell stall nudge. */
  onInterrupt?: (() => void) | undefined;
  /** Cancels an agent's check-backs (ChatView.cancelCheckBack). */
  onCancelCheckBack?: ((checkBack: OrchestrationCheckBack) => void) | undefined;
  /** Keeps or discards a suggested note; rejects with what went wrong. */
  onResolveNoteSuggestion?: NoteSuggestionResolver | undefined;
  /** Puts a message an MCP app asked to send into the composer. */
  onPutMcpAppMessage?: ((text: string) => void) | undefined;
  /** Adds a note on selected text to the composer; a page's full-size view offers it too. */
  onAddTranscriptHighlightContext?:
    | ((selection: TranscriptHighlightContextSelection) => void)
    | undefined;
  /** Opens or folds a side exchange's row in the chat. */
  onSetSideAnswerOpen: (sideTurnId: SideTurnId, open: boolean) => void;
  /** Opens or folds a Feed's list or one part of it (feedPartId), in place. */
  onToggleFeed: (id: string, open: boolean) => void;
  /** Scrolls to a message, or to a side exchange's row by its id. */
  onRevealMessage: (messageId: MessageId) => void;
  /** Shows a sent message's picked element again in the preview; absent
   *  outside the desktop app. */
  onRevealPickedElement?: ((context: PickedElementContextDraft) => void) | undefined;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onPreviewFile: (request: FilePreviewRequest) => void;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  onRunProviderAuthReconnect?: (action: ProviderAuthReconnectAction) => void;
  onRunMcpAuthReconnect?: (action: McpAuthReconnectAction) => void;
  searchTargetMessageId: MessageId | null;
  searchTargetQuery: string;
  /** Times find in chat asked each folded row to open, to show a match. */
  findOpenRequests: ReadonlyMap<string, number>;
  activeSearchTargetMessageId: MessageId | null;
  proposedPlanState: TimelineProposedPlanState | null;
  onOpenAgentsPanel: ((agentThreadId: string | null) => void) | null;
  /** See MessagesTimelineProps.workflowRunActions. */
  workflowRunActions: WorkflowRunActions | null;
  /** See MessagesTimelineProps.onOpenThread. */
  onOpenThread: OpenThread | null;
  /** Every finished `thread_start` call, by turn: a call's record reads its turn's. */
  threadStartCallsByTurn: ReadonlyMap<string, ReadonlyArray<ThreadStartCall>>;
  /** A run thread's own first message and the line it folds to (MessagesTimelineProps.scheduledRunLabel). */
  runMessage: RunMessageFoldState | null;
  /** True while the working anchor at the tail is mounted. The per-agent live
   *  status rows render there and only there; a receipt keeps its compact
   *  tracker chip but must not repeat those rows above the exchange. */
  anchorOwnsLiveAgents: boolean;
  /** Visible verification runs grouped onto the terminal assistant message of each turn. */
  verificationRunsByAssistantMessageId: ReadonlyMap<
    MessageId,
    ReadonlyArray<OrchestrationVerificationRun>
  >;
  /** Id of the newest visible verification run on the thread. */
  latestVisibleVerificationRunId: string | null;
  /** The newest answer, until it is known whether its turn gets a receipt. */
  awaitingReceiptMessageId: MessageId | null;
  /** Handlers and state for verification check cards. */
  verificationActions: VerificationActions | null;
  formatCheckTime: (iso: string) => string;
}

/** The turn's spawned agents, summarized on the turn's activity row. */
export interface TimelineTurnAgentsState {
  /** Live state for the turn in flight; empty for every settled turn. */
  readonly subagents: ReadonlyArray<SubagentProgressItem>;
  /** The thread's durable agent history — the same records the agents panel
   *  lists — so a settled turn's tracker survives the turn ending and a reload. */
  readonly history?: ReadonlyArray<ThreadSubagentHistoryEntry> | undefined;
}

/** Lifecycle context for proposed-plan rows: which plan is still actionable,
 *  and the implement/navigate handlers the active card should expose. */
export interface TimelineProposedPlanState {
  readonly activePlanId: string | null;
  readonly activeThreadId: ThreadId | null;
  readonly onImplement?: (() => void) | undefined;
  readonly onImplementInNewThread?: (() => void) | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly onOpenThread: (threadId: ThreadId) => void;
}

interface FailedTurnRetryAction {
  readonly messageId: MessageId;
  readonly isRetrying: boolean;
  readonly onRetry: () => void;
}

interface TimelineRowActivityState {
  isWorking: boolean;
  isRevertingCheckpoint: boolean;
}

interface RunMessageFoldState {
  readonly messageId: MessageId;
  readonly label: string;
  readonly event: boolean;
}

const TimelineRowCtx = createContext<TimelineRowSharedState>(null!);
const TimelineRowActivityCtx = createContext<TimelineRowActivityState>(null!);
/** The turn's spawned agents. A context of its own: they report progress
 *  often, and only the rows that show agents read them. */
const TimelineTurnAgentsCtx = createContext<TimelineTurnAgentsState | null>(null);

/**
 * The name an author line gives an agent: `agent` is a room agent, or null for
 * the thread's own; `turnId` is the turn the stretch belongs to, null for the
 * live one; `asWritten` is how the agent was when it wrote there (AgentLine),
 * which wins when known. Its own context, since labels follow every model the
 * thread's agent is sent with, and only author lines need to hear about it.
 */
type AgentLabelResolver = (
  agent: ThreadParticipantId | null,
  turnId: TurnId | null,
  asWritten: MessageAgentModel | null,
) => RoomAgentLabel | undefined;
const TimelineAgentLabelCtx = createContext<AgentLabelResolver>(() => undefined);
const TIMELINE_LIST_HEADER = <div className="h-3 sm:h-4" />;
const TIMELINE_LIST_FOOTER = <div className="h-3 sm:h-4" />;
const EMPTY_TIMELINE_SKILLS: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> = [];
type McpAuthReconnectStatus = "running" | "completed";
// What holds the list: a finger (until its glide settles) or a mouse button.
// A device with both can hold with each at once, and each lets go on its own.
type ListHolder = "touch" | "pointer";
const EMPTY_MCP_AUTH_RECONNECT_STATUS: ReadonlyMap<string, McpAuthReconnectStatus> = new Map();
const INITIAL_STICK_TO_BOTTOM_FRAME_COUNT = 3;
// The on-screen keyboard resizes the layout over an animation, so the observer
// can fire while the container is still growing. Keep re-sticking a little
// longer than the mount/request paths do.
const VIEWPORT_RESIZE_STICK_TO_BOTTOM_FRAME_COUNT = 6;
const THREAD_SEARCH_TARGET_HIGHLIGHT_MS = 2_200;
const THREAD_SEARCH_TARGET_HIGHLIGHT_NAME = "threadlines-thread-search-match";
const THREAD_SEARCH_TARGET_MAX_TEXT_RANGES = 128;
const THREAD_SEARCH_TARGET_SCROLL_ATTEMPTS = 4;
const THREAD_SEARCH_TARGET_RENDER_ATTEMPTS = 60;
const THREAD_SEARCH_TARGET_VIEWPORT_MARGIN_PX = 24;
const THREAD_SEARCH_TARGET_VIEWPORT_POSITION = 0.28;
const USER_SCROLL_STICK_LOCK_MS = 450;
const TIMELINE_MAINTAIN_END_THRESHOLD_RATIO = 0.01;
const TIMELINE_DRAW_DISTANCE_PX = 600;
const SCROLLBAR_POINTER_GUTTER_PX = 18;
const TOUCH_SCROLL_INTENT_THRESHOLD_PX = 4;
// After a finger lifts, the browser can keep the list moving: momentum, or the
// bounce at either end. The gesture owns the scroll until that motion has been
// quiet this long and the list says it is over, and never longer than the cap
// after the finger lifted.
const TOUCH_SCROLL_SETTLE_MS = 150;
const TOUCH_SCROLL_SETTLE_RECHECK_MS = 30;
const TOUCH_SCROLL_SETTLE_MAX_MS = 10_000;
const MAINTAIN_SCROLL_AT_END = { animated: false } as const;
// While the reader is above the tail, the working row never anchors: holding it
// still would push the text they are reading up as the response grows. After a
// short scroll LegendList can still count the row as on screen, because it only
// re-measures what is in view once the scroll crosses a row boundary.
//
// Nor does anything below a row the reader just opened or closed: when that row
// starts above the view, holding what follows it would push its text up instead.
//
// What an agent made stays where it is while its turn ends: the steps after it
// move above it then (settledPanelInView), and the reader may be using it.
const holdReadingPosition = (
  toggledRowId: () => string | null,
  settledPanelId: (rows: ReadonlyArray<MessagesTimelineRow>) => string | null,
) => ({
  data: true,
  size: true,
  shouldRestorePosition: (
    row: MessagesTimelineRow,
    index: number,
    rows: ReadonlyArray<MessagesTimelineRow>,
  ) => {
    if (row.kind === "working") return false;
    const panelId = settledPanelId(rows);
    if (panelId !== null) return row.id === panelId;
    const rowId = toggledRowId();
    const toggled = rowId === null ? -1 : rows.findIndex((candidate) => candidate.id === rowId);
    return toggled < 0 || index <= toggled;
  },
});
/** The first panel in view that was among its agent's steps and in `next`
 *  opens the answer instead. */
function settledPanelInView(
  shown: ReadonlyArray<MessagesTimelineRow>,
  next: ReadonlyArray<MessagesTimelineRow>,
  container: HTMLElement | null,
): string | null {
  if (shown === next || container === null) return null;
  const view = container.getBoundingClientRect();
  const settled = shown.find((row) => {
    const before = row.agentLine?.placement;
    if (!isAnswerPanel(row) || (before !== "start" && before !== "through")) return false;
    const placement = next.find(({ id }) => id === row.id)?.agentLine?.placement;
    if (placement !== "end" && placement !== "past") return false;
    const box = findTimelineRow(container, row.id)?.getBoundingClientRect();
    return box !== undefined && box.bottom > view.top && box.top < view.bottom;
  });
  return settled?.id ?? null;
}

type TimelineScrollEvent = {
  readonly nativeEvent?: {
    readonly contentOffset?: {
      readonly y?: number | null;
    };
    readonly contentSize?: {
      readonly height?: number | null;
    };
    readonly layoutMeasurement?: {
      readonly height?: number | null;
    };
    readonly contentInset?: {
      readonly bottom?: number | null;
    };
  };
};

function getTimelineScrollMetrics(event: TimelineScrollEvent) {
  const nativeEvent = event.nativeEvent;
  const viewportLength = finiteScrollMetric(nativeEvent?.layoutMeasurement?.height);
  const contentLength = finiteScrollMetric(nativeEvent?.contentSize?.height);
  if (viewportLength === null || contentLength === null) {
    return null;
  }

  return {
    scrollOffset: finiteScrollMetric(nativeEvent?.contentOffset?.y) ?? 0,
    viewportLength,
    contentLength,
    contentInsetEnd: finiteScrollMetric(nativeEvent?.contentInset?.bottom) ?? 0,
  };
}

function isTimelineScrollEventAtEnd(event: TimelineScrollEvent): boolean | null {
  const metrics = getTimelineScrollMetrics(event);
  if (metrics === null) {
    return null;
  }
  return isScrollMetricsAtEnd({
    ...metrics,
    tolerancePx: DEFAULT_SCROLL_END_TOLERANCE_PX,
  });
}

/** The list's scroll position, read from its scroll node. */
function readTimelineListMetrics(list: LegendListRef | null) {
  const scrollableNode = list?.getScrollableNode?.();
  if (!scrollableNode || typeof scrollableNode !== "object") {
    return null;
  }

  const metrics = scrollableNode as {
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

function isTimelineListAtEnd(
  list: LegendListRef | null,
  tolerancePx = DEFAULT_SCROLL_END_TOLERANCE_PX,
): boolean {
  const metrics = readTimelineListMetrics(list);
  if (metrics === null) {
    return Boolean(list?.getState?.().isAtEnd);
  }
  return isScrollMetricsAtEnd({ ...metrics, tolerancePx });
}

function readTimelineScrollAdjust(list: LegendListRef | null): number {
  const value = (list?.getState?.() as { readonly scrollAdjust?: number } | undefined)
    ?.scrollAdjust;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function findFirstVisibleTimelineRow(
  node: HTMLElement,
): { readonly rowKey: string; readonly viewTopBelowRowTop: number } | null {
  const viewTop = node.getBoundingClientRect().top;
  let best: { rowKey: string; top: number } | null = null;
  for (const element of node.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
    const rowKey = element.dataset.timelineRowId;
    if (!rowKey) {
      continue;
    }
    const rect = element.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= viewTop + 0.5) {
      continue;
    }
    if (best === null || rect.top < best.top) {
      best = { rowKey, top: rect.top };
    }
  }
  return best === null ? null : { rowKey: best.rowKey, viewTopBelowRowTop: viewTop - best.top };
}

interface SearchHighlightRegistry {
  readonly set: (name: string, highlight: object) => void;
  readonly get: (name: string) => object | undefined;
  readonly delete: (name: string) => boolean;
}

interface SearchHighlightConstructor {
  new (...ranges: Range[]): object;
}

// Search and links name stored messages. A group draws its shared request
// once, and the review header can carry its delivery receipt.
function timelineMessageIndex(rows: ReadonlyArray<TimelineRow>, id: MessageId) {
  const message = rows.findIndex((row) =>
    row.kind === "review-group"
      ? row.members.some(({ view }) => view.question.id === id)
      : row.kind === "message" && row.message.id === id,
  );
  if (message >= 0) return message;
  return rows.findIndex(
    (row) =>
      (row.kind === "feed" && (row.noteIds.includes(id) || row.foldedAskIds.includes(id))) ||
      (row.kind === "review-arrival" &&
        (row.id === id ||
          row.view.question.id === id ||
          row.delivery?.id === id ||
          row.view.answer?.id === id)),
  );
}

function renderedMessageId(row: TimelineRow | undefined) {
  if (row?.kind === "review-arrival") return row.id as MessageId;
  if (row?.kind === "review-group") return row.members[0]!.view.question.id;
  return row?.kind === "message" ? row.message.id : undefined;
}

function findRenderedTimelineMessageRow(
  container: HTMLElement,
  messageId: MessageId,
): HTMLElement | null {
  return (
    [...container.querySelectorAll<HTMLElement>("[data-message-id]")].find(
      (element) => element.dataset.messageId === messageId,
    ) ?? null
  );
}

/**
 * Highlights every match of `query` in a message row and keeps the highlight
 * on its text while the row re-renders (a code block's syntax highlighting
 * swaps its text nodes). Changes are taken up once a frame, with
 * `onHighlightApplied` (which reads layout) after each. A change that takes
 * text out from under the highlight rebuilds it at once instead: the highlight
 * lasts a set time, and a tab that draws late would otherwise see it end
 * before it came back.
 * Returns the cleanup, or null when the row has no text body or the query is
 * blank (and when the browser has no highlight API, after the reveal).
 */
function applyTimelineSearchTextHighlight(
  messageRow: HTMLElement,
  query: string,
  onHighlightApplied: () => void,
): (() => void) | null {
  const messageBody = messageRow.querySelector<HTMLElement>(
    "[data-transcript-message-body='true']",
  );
  const css = Reflect.get(globalThis, "CSS") as
    | { readonly highlights?: SearchHighlightRegistry }
    | undefined;
  const registry = css?.highlights;
  const HighlightConstructor = Reflect.get(globalThis, "Highlight") as
    | SearchHighlightConstructor
    | undefined;
  if (!messageBody || query.trim().length === 0) {
    return null;
  }
  if (!registry || !HighlightConstructor) {
    onHighlightApplied();
    return null;
  }

  let activeHighlight: object | null = null;
  let activeRanges: Range[] = [];
  let rangesStale = false;
  let scheduledFrameId: number | null = null;
  const clearActiveHighlight = () => {
    if (activeHighlight && registry.get(THREAD_SEARCH_TARGET_HIGHLIGHT_NAME) === activeHighlight) {
      registry.delete(THREAD_SEARCH_TARGET_HIGHLIGHT_NAME);
    }
    activeHighlight = null;
    activeRanges = [];
  };
  const highlightRanges = () => {
    clearActiveHighlight();
    rangesStale = false;

    const ranges: Range[] = [];
    const walker = document.createTreeWalker(messageBody, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        return parent?.closest(
          "button, script, style, [aria-hidden='true'], .thread-search-inline-match",
        )
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const textNode = node as Text;
      for (const span of findSearchTextHighlightSpans(textNode.data, query)) {
        const range = document.createRange();
        range.setStart(textNode, span.start);
        range.setEnd(textNode, span.end);
        ranges.push(range);
        if (ranges.length >= THREAD_SEARCH_TARGET_MAX_TEXT_RANGES) {
          break;
        }
      }
      if (ranges.length >= THREAD_SEARCH_TARGET_MAX_TEXT_RANGES) {
        break;
      }
    }
    if (ranges.length > 0) {
      activeHighlight = new HighlightConstructor(...ranges);
      activeRanges = ranges;
      registry.set(THREAD_SEARCH_TARGET_HIGHLIGHT_NAME, activeHighlight);
    }
  };
  const observer = new MutationObserver(() => {
    // A range whose text was replaced or cut collapses (or leaves the page).
    if (activeRanges.some((range) => range.collapsed || !range.startContainer.isConnected)) {
      highlightRanges();
    } else {
      rangesStale = true;
    }
    if (scheduledFrameId !== null) {
      return;
    }
    scheduledFrameId = window.requestAnimationFrame(() => {
      scheduledFrameId = null;
      if (rangesStale) {
        highlightRanges();
      }
      onHighlightApplied();
    });
  });
  observer.observe(messageBody, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  highlightRanges();
  onHighlightApplied();

  return () => {
    observer.disconnect();
    if (scheduledFrameId !== null) {
      window.cancelAnimationFrame(scheduledFrameId);
      scheduledFrameId = null;
    }
    clearActiveHighlight();
  };
}

function findFirstTimelineSearchMatchRect(messageRow: HTMLElement, query: string): DOMRect | null {
  const messageBody = messageRow.querySelector<HTMLElement>(
    "[data-transcript-message-body='true']",
  );
  if (!messageBody || query.trim().length === 0) {
    return null;
  }

  const walker = document.createTreeWalker(messageBody, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("button, script, style, [aria-hidden='true']")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const textNode = node as Text;
    const firstSpan = findSearchTextHighlightSpans(textNode.data, query)[0];
    if (!firstSpan) {
      continue;
    }
    const range = document.createRange();
    range.setStart(textNode, firstSpan.start);
    range.setEnd(textNode, firstSpan.end);
    const rects = range.getClientRects();
    for (let index = 0; index < rects.length; index += 1) {
      const rect = rects[index];
      if (rect && rect.width > 0 && rect.height > 0) {
        return rect;
      }
    }
  }
  return null;
}

/** Tries to reach a followed link's row while the list moves under it. */
const REVEAL_ATTEMPTS = 3;
/** How long a followed link's row is held in place after it lands, at most. */
const REVEAL_HOLD_MS = 1_000;

/** Puts a drawn row at REVEAL_VIEW_POSITION, correcting a scroll that aimed by
 *  guessed row heights. */
function settleRevealedRow(list: LegendListRef | null, row: HTMLElement): void {
  scrollRectIntoTimelineView(list, row.getBoundingClientRect(), {
    viewPosition: REVEAL_VIEW_POSITION,
    topInsetPx: 0,
    bottomInsetPx: 0,
    always: true,
  });
}

/** Whether a drawn row is at REVEAL_VIEW_POSITION, or as near as the list can scroll. */
function isRevealedRowPlaced(list: LegendListRef | null, row: HTMLElement): boolean {
  const scrollableNode = list?.getScrollableNode?.();
  if (!scrollableNode) return true;
  const viewport = scrollableNode.getBoundingClientRect();
  const off =
    row.getBoundingClientRect().top - (viewport.top + viewport.height * REVEAL_VIEW_POSITION);
  if (Math.abs(off) < 4) return true;
  const top = finiteScrollMetric(scrollableNode.scrollTop) ?? 0;
  const atEnd = top + scrollableNode.clientHeight >= scrollableNode.scrollHeight - 1;
  return (off > 0 && atEnd) || (off < 0 && top <= 0);
}

function revealTimelineSearchMatch(
  list: LegendListRef | null,
  messageRow: HTMLElement,
  query: string,
): void {
  const matchRect = findFirstTimelineSearchMatchRect(messageRow, query);
  if (!matchRect) {
    return;
  }
  scrollRectIntoTimelineView(list, matchRect, {
    viewPosition: THREAD_SEARCH_TARGET_VIEWPORT_POSITION,
    topInsetPx: THREAD_SEARCH_TARGET_VIEWPORT_MARGIN_PX,
    bottomInsetPx: THREAD_SEARCH_TARGET_VIEWPORT_MARGIN_PX,
  });
}

// ---------------------------------------------------------------------------
// Props (public API)
// ---------------------------------------------------------------------------

const EMPTY_SIDE_ANSWERS: ReadonlyArray<SideAnswerView> = [];
const EMPTY_NOTE_SUGGESTIONS: ReadonlyArray<ProjectNoteSuggestion> = [];

/** Keeps or discards one suggested note on the thread's computer. */
export type NoteSuggestionResolver = (
  suggestion: ProjectNoteSuggestion,
  decision: "keep" | "discard",
) => Promise<void>;
const NO_OPENED_SIDE_TURNS: ReadonlyMap<SideTurnId, boolean> = new Map();
const NO_FIND_OPEN_REQUESTS: ReadonlyMap<string, number> = new Map();
/** Keys that scroll the list when it has focus. */
const SCROLL_KEYS: ReadonlySet<string> = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);
const EMPTY_QUEUED_IDS: ReadonlySet<string> = new Set();
const EMPTY_AGENT_REQUESTS: ReadonlyArray<OrchestrationAgentRequest> = [];
const NO_AGENT_CHECKS: ReadonlyArray<AgentCheck> = [];
/** Rows past either edge of the screen whose turns count as in view, so an
 *  older turn's steps are on their way before the reader reaches it. */
const VISIBLE_TURN_MARGIN_ROWS = 8;
/** How long the list rests before its visible turns are reported. Opening a
 *  thread passes its top on the way to the end, and a fast scroll passes turns
 *  the reader never stops on; neither should fetch steps. */
const VISIBLE_TURN_SETTLE_MS = 150;

interface MessagesTimelineProps {
  emptyState?: ReactNode;
  /** The thread's detail has not landed yet: an empty list means "not
   *  loaded", not "nothing said" (PendingThreadDetailState). */
  detailPending?: boolean | undefined;
  /** For a thread on a saved (remote) environment, whether that connection is
   *  up; undefined for this app's own server, whose connection the app tracks. */
  savedEnvironmentConnected?: boolean | undefined;
  isWorking: boolean;
  /** The turn settled but provider background work (a command, an agent)
   *  will wake it again; the anchor stays up as "Waiting" until then. */
  isWaitingOnBackgroundTasks?: boolean | undefined;
  /** What that work is, when the server described it. Keep it referentially
   *  stable: it feeds the rows memo. */
  awaitedTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | null | undefined;
  /** Times the thread's agents set themselves to come back (Thread.checkBacks). */
  checkBacks?: ReadonlyArray<OrchestrationCheckBack> | undefined;
  onCancelCheckBack?: ((checkBack: OrchestrationCheckBack) => void) | undefined;
  /**
   * Notes the thread's agents suggested, still waiting for the user, from the
   * project context of the thread's computer (not the thread's own state).
   * Each shows as a row after its turn's content. Stable while unchanged.
   */
  noteSuggestions?: ReadonlyArray<ProjectNoteSuggestion> | undefined;
  /** Turns whose older steps are still to come. */
  incompleteTurnIds?: ReadonlySet<TurnId> | undefined;
  /** Keeps or discards a suggested note; rejects with what went wrong. */
  onResolveNoteSuggestion?: NoteSuggestionResolver | undefined;
  /** Puts a message an MCP app card asked to send into the composer. */
  onPutMcpAppMessage?: ((text: string) => void) | undefined;
  activeStatusLabel?: string | undefined;
  activeTurnInProgress: boolean;
  activeTurnId?: TurnId | null;
  activeTurnStartedAt: string | null;
  listRef: React.RefObject<LegendListRef | null>;
  stickToBottomRequestKey?: number;
  layoutStickRef?: React.Ref<() => void>;
  timelineEntries: ReturnType<typeof deriveTimelineEntries>;
  /** Side answers, placed among the working turn's rows; see sideAnswers.ts. */
  sideAnswers?: ReadonlyArray<SideAnswerView>;
  pendingSideTurnIds?: ReadonlySet<SideTurnId>;
  onSideFollowingChange?: (value: boolean) => void;
  onStopSideAnswer?: (sideTurnId: SideTurnId) => void;
  /** Interrupts the active turn (wired to the foreground shell stall nudge). */
  onInterrupt?: () => void;
  turnDiffSummaryByAssistantMessageId: Map<MessageId, TurnDiffSummary>;
  routeThreadKey: string;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  revertTurnCountByUserMessageId: Map<MessageId, number>;
  /** Room agents by `roomAgentKey`; null or absent outside rooms. */
  roomAgents?: ReadonlyMap<string, RoomAgentLabel> | null;
  /** Names an agent the way a message recorded it (OrchestrationMessage.agentModels).
   *  Absent: every line names agents as they are now. */
  agentModelLabeler?: AgentModelLabeler | null;
  /** Outside a room, what the thread's own agent is called, turn by turn.
   *  Absent: its stretches carry no name. */
  ownAgentLabels?: OwnAgentLabels | null;
  /** The agent holding the thread: whose turn the working row is. */
  workingParticipantId?: ThreadParticipantId | null;
  /** Requests room agents made of each other that are not over yet. */
  openAgentRequests?: ReadonlyArray<OrchestrationAgentRequest>;
  queuedFollowUpIds?: ReadonlySet<string>;
  onRevertUserMessage: (messageId: MessageId) => void;
  onContinueInNewThread?: (messageId: MessageId) => void;
  onRevealPickedElement?: ((context: PickedElementContextDraft) => void) | undefined;
  onAddTranscriptHighlightContext?: (selection: TranscriptHighlightContextSelection) => void;
  isRevertingCheckpoint: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  onPreviewFile: (request: FilePreviewRequest) => void;
  activeThreadEnvironmentId: EnvironmentId;
  /** Server thread id backing this timeline; null for views without one
   *  (drafts, previews) — the subagent transcript fetch disables itself. */
  activeThreadId?: ThreadId | null;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  failedTurnRetry?: FailedTurnRetryAction | null;
  onRunProviderAuthReconnect?: (action: ProviderAuthReconnectAction) => void;
  mcpAuthReconnectStatusByServerName?: ReadonlyMap<string, McpAuthReconnectStatus>;
  onRunMcpAuthReconnect?: (action: McpAuthReconnectAction) => void;
  onIsAtEndChange: (isAtEnd: boolean) => void;
  /** Called when the reader takes over scrolling (touch, wheel, scrollbar, key, or upward scroll). */
  onReaderScrollInput?: (() => void) | undefined;
  /**
   * Remember where this chat was left and open it there next time
   * (threadScrollMemory). `hasNews`: the thread has something new to show
   * the user, so it opens at the end and its place is dropped. Absent: no
   * memory (drafts).
   */
  scrollMemory?: { readonly threadKey: string; readonly hasNews: boolean } | null | undefined;
  /** The turns on screen and a few rows past either edge, reported as the
   *  reader scrolls; the chat fetches older turns' steps from it. */
  onVisibleTurnIdsChange?: ((turnIds: ReadonlyArray<TurnId>) => void) | undefined;
  searchTarget?:
    | {
        readonly messageId: MessageId;
        readonly query: string;
        readonly requestKey: string;
      }
    | null
    | undefined;
  planScrollTarget?:
    | {
        readonly planId: string;
        readonly requestKey: number;
      }
    | null
    | undefined;
  proposedPlanState?: TimelineProposedPlanState | null | undefined;
  turnAgents?: TimelineTurnAgentsState | null | undefined;
  /**
   * Opens the rail's Agents tab, optionally drilled into one agent. Passed in
   * separately from `turnAgents` on purpose: a finished agent's receipt has to
   * stay clickable after the live progress state for the turn has emptied.
   */
  onOpenAgentsPanel?: ((agentThreadId: string | null) => void) | null | undefined;
  /** What a workflow run's card can do: open it, stop it, save its script. */
  workflowRunActions?: WorkflowRunActions | null | undefined;
  /**
   * Opens another thread: the one that started this thread, or one this
   * thread's agent started (child threads). `environmentId` names the
   * computer it lives on when that is another one; absent, this thread's.
   * `"linked"`: a child on a computer this app can't see, read through the
   * link (LinkedThreadView).
   */
  onOpenThread?: OpenThread | null | undefined;
  /**
   * The thread was started by a scheduled task's run: its first message, the
   * run's own, folds to this line ("Event · <task>", "Scheduled · <task>")
   * until the reader opens it. Absent or null: not a run thread.
   */
  scheduledRunLabel?: string | null | undefined;
  /** The run was an event task's (a webhook glyph on the line, not a clock). */
  scheduledRunEvent?: boolean | undefined;
  /** Project verification check runs and pause state for this thread. */
  verification?: OrchestrationThreadVerificationState | null | undefined;
  /** Actions for stopping, re-running, pausing, or asking the agent to fix verification checks. */
  verificationActions?: VerificationActions | null | undefined;
}

// ---------------------------------------------------------------------------
// MessagesTimeline — list owner
// ---------------------------------------------------------------------------

/**
 * Hover labels in the conversation wait a moment. The pointer crosses message
 * actions on its way down a long chat, and instant ones would flash the whole way.
 */
const CHAT_TOOLTIP_DELAY_MS = 400;

export const MessagesTimeline = memo(function MessagesTimeline({
  emptyState,
  detailPending = false,
  savedEnvironmentConnected,
  isWorking,
  isWaitingOnBackgroundTasks = false,
  awaitedTasks = null,
  checkBacks,
  onCancelCheckBack: onCancelCheckBackProp,
  noteSuggestions = EMPTY_NOTE_SUGGESTIONS,
  incompleteTurnIds,
  onResolveNoteSuggestion: onResolveNoteSuggestionProp,
  onPutMcpAppMessage: onPutMcpAppMessageProp,
  activeStatusLabel,
  activeTurnInProgress,
  activeTurnId,
  activeTurnStartedAt,
  listRef,
  stickToBottomRequestKey = 0,
  layoutStickRef,
  timelineEntries,
  sideAnswers = EMPTY_SIDE_ANSWERS,
  pendingSideTurnIds,
  onSideFollowingChange,
  onStopSideAnswer: onStopSideAnswerProp,
  onInterrupt: onInterruptProp,
  turnDiffSummaryByAssistantMessageId: turnDiffSummaryByAssistantMessageIdProp,
  routeThreadKey,
  onOpenTurnDiff: onOpenTurnDiffProp,
  revertTurnCountByUserMessageId,
  roomAgents: roomAgentsProp = null,
  agentModelLabeler = null,
  ownAgentLabels = null,
  workingParticipantId = null,
  openAgentRequests = EMPTY_AGENT_REQUESTS,
  queuedFollowUpIds = EMPTY_QUEUED_IDS,
  onRevertUserMessage: onRevertUserMessageProp,
  onContinueInNewThread: onContinueInNewThreadProp,
  onRevealPickedElement: onRevealPickedElementProp,
  onAddTranscriptHighlightContext,
  isRevertingCheckpoint,
  onImageExpand: onImageExpandProp,
  onPreviewFile: onPreviewFileProp,
  activeThreadEnvironmentId,
  activeThreadId = null,
  markdownCwd,
  resolvedTheme,
  timestampFormat,
  workspaceRoot,
  skills = EMPTY_TIMELINE_SKILLS,
  failedTurnRetry: failedTurnRetryProp = null,
  onRunProviderAuthReconnect: onRunProviderAuthReconnectProp,
  mcpAuthReconnectStatusByServerName = EMPTY_MCP_AUTH_RECONNECT_STATUS,
  onRunMcpAuthReconnect: onRunMcpAuthReconnectProp,
  onIsAtEndChange,
  onReaderScrollInput: onReaderScrollInputProp,
  scrollMemory = null,
  onVisibleTurnIdsChange,
  searchTarget = null,
  planScrollTarget = null,
  proposedPlanState: proposedPlanStateProp = null,
  turnAgents = null,
  onOpenAgentsPanel: onOpenAgentsPanelProp = null,
  workflowRunActions: workflowRunActionsProp = null,
  onOpenThread: onOpenThreadProp = null,
  scheduledRunLabel = null,
  scheduledRunEvent = false,
  verification = null,
  verificationActions = null,
}: MessagesTimelineProps) {
  // What every row reads changes only when something rows show changes: the
  // chat rebuilds its callbacks and some of its lookups on every update to
  // the thread, and a new context value would redraw every row on screen.
  const {
    onCancelCheckBack,
    onResolveNoteSuggestion,
    onPutMcpAppMessage,
    onStopSideAnswer,
    onInterrupt,
    onOpenTurnDiff,
    onRevertUserMessage,
    onContinueInNewThread,
    onRevealPickedElement,
    onImageExpand,
    onPreviewFile,
    onRunProviderAuthReconnect,
    onRunMcpAuthReconnect,
    onOpenAgentsPanel,
    onOpenThread,
    onReaderScrollInput: notifyReaderScrollInput,
  } = useStableHandlers({
    onCancelCheckBack: onCancelCheckBackProp,
    onResolveNoteSuggestion: onResolveNoteSuggestionProp,
    onPutMcpAppMessage: onPutMcpAppMessageProp,
    onStopSideAnswer: onStopSideAnswerProp,
    onInterrupt: onInterruptProp,
    onOpenTurnDiff: onOpenTurnDiffProp,
    onRevertUserMessage: onRevertUserMessageProp,
    onContinueInNewThread: onContinueInNewThreadProp,
    onRevealPickedElement: onRevealPickedElementProp,
    onImageExpand: onImageExpandProp,
    onPreviewFile: onPreviewFileProp,
    onRunProviderAuthReconnect: onRunProviderAuthReconnectProp,
    onRunMcpAuthReconnect: onRunMcpAuthReconnectProp,
    onOpenAgentsPanel: onOpenAgentsPanelProp,
    onOpenThread: onOpenThreadProp,
    onReaderScrollInput: onReaderScrollInputProp,
  });
  const proposedPlanState = useStableHandlers(proposedPlanStateProp);
  const workflowRunActions = useStableHandlers(workflowRunActionsProp);
  const failedTurnRetry = useStableHandlers(failedTurnRetryProp);
  const turnDiffSummaryByAssistantMessageId = useKept(
    turnDiffSummaryByAssistantMessageIdProp,
    shallow,
  );
  const roomAgents = useKept(roomAgentsProp, sameRoomAgentLabels);
  const liveAgentCount = useMemo(
    () =>
      (turnAgents?.subagents ?? []).filter((item) => isActiveSubagentStatus(item.status)).length,
    [turnAgents?.subagents],
  );
  const liveAgentKeysSignature = useMemo(
    () => liveAgentTrackerSignature(turnAgents?.subagents ?? []),
    [turnAgents?.subagents],
  );
  // Side exchange rows the reader opened or folded. Each keeps its default
  // until then (sideOpensByDefault). Kept here, so a row the list remounts
  // keeps its fold.
  const [openedSideTurns, setOpenedSideTurns] =
    useState<ReadonlyMap<SideTurnId, boolean>>(NO_OPENED_SIDE_TURNS);
  const onSetSideAnswerOpen = useCallback((sideTurnId: SideTurnId, open: boolean) => {
    setOpenedSideTurns((current) =>
      current.get(sideTurnId) === open ? current : new Map(current).set(sideTurnId, open),
    );
  }, []);
  // Where this chat opens (threadScrollMemory), decided as it mounts, before
  // opening it marks the thread seen. Something new to show drops the place.
  const [rememberedPlace] = useState(() => {
    if (scrollMemory === null) return null;
    if (scrollMemory.hasNews) {
      forgetThreadScroll(scrollMemory.threadKey);
      return null;
    }
    return readThreadScroll(scrollMemory.threadKey);
  });
  const opensAtRememberedPlace = rememberedPlace !== null;
  // How this chat's Feeds stand (feedView.ts).
  const showsFeed = useSettings((settings) => settings.foldProgressNotes);
  const [heldFeed, setHeldFeed] = useState<HeldFeed | null>(() =>
    rememberedPlace?.feedHeldAt === undefined
      ? null
      : { at: rememberedPlace.feedHeldAt, newestId: null },
  );
  const [openedFeeds, setOpenedFeeds] = useState(() => readOpenedFeeds(routeThreadKey));
  useEffect(() => {
    rememberOpenedFeeds(routeThreadKey, openedFeeds);
  }, [openedFeeds, routeThreadKey]);
  const feedHeldAt = heldFeed?.at ?? null;
  const feed = useMemo<FeedView | null>(
    () => (showsFeed ? { heldAt: feedHeldAt, opened: openedFeeds } : null),
    [feedHeldAt, openedFeeds, showsFeed],
  );
  const onToggleFeed = useCallback(
    (id: string, open: boolean) => setOpenedFeeds((opened) => withFeedOpen(opened, id, open)),
    [],
  );
  /** Opens the update a note went into. */
  const openFeedNote = useCallback(
    (feedId: string, messageId: MessageId) => onToggleFeed(feedPartId(feedId, messageId), true),
    [onToggleFeed],
  );
  const roomAgentNames = useRoomAgentNames(roomAgents);
  // In a room with teammates each agent goes by its name there. Anywhere else
  // (a guest brought in for one review included), the thread's own agent goes
  // by the model each of its turns ran on.
  const hasTeammates = useMemo(
    () =>
      roomAgents !== null &&
      [...roomAgents].some(([key, label]) => key !== roomAgentKey(null) && !label.guest),
    [roomAgents],
  );
  const resolveAgentLabel = useCallback<AgentLabelResolver>(
    (agent, turnId, asWritten) =>
      asWritten !== null && agentModelLabeler !== null
        ? agentModelLabeler(agent, asWritten)
        : agent === null && !hasTeammates && ownAgentLabels !== null
          ? turnId === null
            ? ownAgentLabels.latest
            : (ownAgentLabels.byTurn.get(turnId) ?? ownAgentLabels.unrecorded)
          : roomAgents?.get(roomAgentKey(agent)),
    [agentModelLabeler, hasTeammates, ownAgentLabels, roomAgents],
  );
  const openAgentRequestByMessageId = useMemo(
    () => new Map(openAgentRequests.map((request) => [request.requestMessageId, request] as const)),
    [openAgentRequests],
  );
  const rowsInput = useMemo<Parameters<typeof deriveMessagesTimelineRows>[0]>(
    () => ({
      timelineEntries,
      isWorking,
      liveAgentCount,
      liveAgentTrackerKeys: parseLiveAgentTrackerSignature(liveAgentKeysSignature),
      isWaitingOnBackgroundTasks,
      awaitedTasks,
      checkBacks,
      activeStatusLabel,
      activeTurnInProgress,
      activeTurnId: activeTurnId ?? null,
      activeTurnStartedAt,
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId,
      sideAnswers,
      pendingSideTurnIds,
      openedSideTurns,
      openAgentRequestByMessageId,
      workingParticipantId,
      roomAgentNames,
      noteSuggestions,
      feed,
      incompleteTurnIds,
      workspaceRoot,
    }),
    [
      feed,
      incompleteTurnIds,
      workspaceRoot,
      noteSuggestions,
      workingParticipantId,
      roomAgentNames,
      sideAnswers,
      pendingSideTurnIds,
      openAgentRequestByMessageId,
      openedSideTurns,
      timelineEntries,
      isWorking,
      liveAgentCount,
      liveAgentKeysSignature,
      isWaitingOnBackgroundTasks,
      awaitedTasks,
      checkBacks,
      activeStatusLabel,
      activeTurnInProgress,
      activeTurnId,
      activeTurnStartedAt,
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId,
    ],
  );
  const rawRows = useMemo(
    () => deriveRememberedMessagesTimelineRows(routeThreadKey, rowsInput),
    [routeThreadKey, rowsInput],
  );
  const { result: rows, shared: rowsShared } = useStableRows(rawRows);
  // Kept as stable as the rows, so a live update to one row does not hand
  // every row a new context.
  const {
    anchorOwnsLiveAgents,
    authorLineMessageIds,
    sideAnswerRequests,
    threadStartCallsByTurn,
    resolvedProviderAuthReconnectIds,
  } = rowsShared;
  // Index the full text of folded side exchanges and of every update.
  const findOpen = useChatFindStore((state) => state.open);
  const findRows = useMemo(() => {
    if (!findOpen) return rows;
    const folded = foldedSideExchanges(sideAnswers, openedSideTurns);
    const feeds = rows.flatMap((row) => (row.kind === "feed" && !row.open ? [row.id] : []));
    if (folded.length === 0 && feeds.length === 0) return rows;
    const opened = new Map(openedSideTurns);
    for (const sideTurnId of folded) opened.set(sideTurnId, true);
    return deriveFindTimelineRows({
      ...rowsInput,
      openedSideTurns: opened,
      feed: feed && { ...feed, opened: new Set([...feed.opened, ...feeds]) },
    });
  }, [feed, findOpen, openedSideTurns, rows, rowsInput, sideAnswers]);
  // How many times find asked each folded row to open: each ask opens it,
  // even after the reader folded it again.
  const [findOpenRequests, setFindOpenRequests] =
    useState<ReadonlyMap<string, number>>(NO_FIND_OPEN_REQUESTS);
  const onFindOpenRow = useCallback(
    (rowId: string) => {
      setFindOpenRequests((current) => new Map(current).set(rowId, (current.get(rowId) ?? 0) + 1));
      // A message agents sent each other keeps its fold outside the row.
      setAgentMessageOpened(routeThreadKey, rowId, true);
    },
    [routeThreadKey],
  );
  const onFindOpenSideExchange = useCallback(
    (sideTurnId: SideTurnId) => onSetSideAnswerOpen(sideTurnId, true),
    [onSetSideAnswerOpen],
  );
  // Read by the list's viewability callback, which the list keeps across renders.
  const visibleTurnReportRef = useRef({ rows, onVisibleTurnIdsChange });
  useEffect(() => {
    visibleTurnReportRef.current = { rows, onVisibleTurnIdsChange };
  }, [onVisibleTurnIdsChange, rows]);
  const visibleTurnTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (visibleTurnTimerRef.current !== null) {
        window.clearTimeout(visibleTurnTimerRef.current);
      }
    },
    [],
  );
  const handleViewableItemsChanged = useCallback(
    ({ viewableItems }: OnViewableItemsChangedInfo<MessagesTimelineRow>) => {
      if (viewableItems.length === 0) {
        return;
      }
      const indexes = viewableItems.map((item) => item.index);
      const start = Math.min(...indexes) - VISIBLE_TURN_MARGIN_ROWS;
      const end = Math.max(...indexes) + VISIBLE_TURN_MARGIN_ROWS;
      if (visibleTurnTimerRef.current !== null) {
        window.clearTimeout(visibleTurnTimerRef.current);
      }
      visibleTurnTimerRef.current = window.setTimeout(() => {
        visibleTurnTimerRef.current = null;
        const { rows: currentRows, onVisibleTurnIdsChange: report } = visibleTurnReportRef.current;
        report?.(timelineRowTurnIds(currentRows, start, end));
      }, VISIBLE_TURN_SETTLE_MS);
    },
    [],
  );
  const turnDiffSummaryByTurnId = useMemo(() => {
    const next = new Map<TurnId, TurnDiffSummary>();
    for (const summary of turnDiffSummaryByAssistantMessageId.values()) {
      next.set(summary.turnId, summary);
    }
    return next;
  }, [turnDiffSummaryByAssistantMessageId]);
  const searchTargetRowIndex = useMemo(
    () => (searchTarget ? timelineMessageIndex(rows, searchTarget.messageId) : -1),
    [rows, searchTarget],
  );
  const searchRow = rows[searchTargetRowIndex];
  // Resolve each jump once, before committing the list. Folding the review
  // later changes the matched row without creating another jump.
  const [openedReviewJump, setOpenedReviewJump] = useState<string | null>(null);
  if (!searchTarget && openedReviewJump !== null) setOpenedReviewJump(null);
  if (searchTarget && searchRow && searchTarget.requestKey !== openedReviewJump) {
    setOpenedReviewJump(searchTarget.requestKey);
    if (searchRow.kind === "review-arrival") onFindOpenSideExchange(searchRow.view.sideTurnId);
    if (searchRow.kind === "feed") openFeedNote(searchRow.id, searchTarget.messageId);
  }
  // Wait for the answer body before scrolling. If the reader folds it again
  // the header must not become a second scroll target for the same jump.
  const searchMessageId =
    searchRow?.kind === "review-arrival" && searchRow.view.answer?.id === searchTarget?.messageId
      ? undefined
      : renderedMessageId(searchRow);
  // The remembered row, found once the rows are here; only the list's first
  // mount opens there (a later remount is the end following itself).
  // Wait for detail to finish loading before looking up the anchor: shell-only
  // rows (such as a scheduled check-back) can render before history arrives and
  // would otherwise miss the remembered message and erase its saved scroll spot.
  const [rememberedScroll, setRememberedScroll] = useState<InitialScroll | null>(null);
  if (!detailPending && opensAtRememberedPlace && rememberedScroll === null && rows.length > 0) {
    setRememberedScroll(
      initialScrollForThread({
        threadKey: scrollMemory!.threadKey,
        hasNews: false,
        indexOfRowKey: (rowKey) => rows.findIndex((row) => row.id === rowKey),
      }),
    );
  }
  const initialAnchor =
    searchTargetRowIndex < 0 && rememberedScroll?.kind === "anchor" ? rememberedScroll : null;
  const initialAutoStickToBottom = searchTargetRowIndex < 0 && !opensAtRememberedPlace;
  const [autoStickToBottom, setAutoStickToBottom] = useState(initialAutoStickToBottom);
  const autoStickToBottomRef = useRef(initialAutoStickToBottom);
  const upwardScrollDetectorRef = useRef(createUpwardScrollDetector());
  const [legendListReady, setLegendListReady] = useState(false);
  const [activeSearchTargetMessageId, setActiveSearchTargetMessageId] = useState<MessageId | null>(
    null,
  );
  // Where the list opens on this mount: a remembered row, or (null) the end
  // or a find target.
  const openingAnchor = initialAnchor;
  const opensAtAnchor = openingAnchor !== null;
  const lastHandledStickToBottomRequestKeyRef = useRef(stickToBottomRequestKey);
  const previousActiveTurnInProgressRef = useRef(activeTurnInProgress);
  const pendingSettledLayoutResetRef = useRef(false);
  const pendingStickRef = useRef<{ frame: number; remaining: number; force: boolean } | null>(null);
  const userScrollLockTimerRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const touchMinYRef = useRef<number | null>(null);
  // Set while the reader holds the list: from touchstart until the list stops
  // moving after the finger lifts, or while a mouse button is down on it.
  // Passive following pauses then: a programmatic scroll mid-glide fights the
  // browser's own momentum and edge bounce, which iOS shows as the chat
  // jumping near the bottom, and one mid-drag fights the scroll a selection
  // makes past the list's edge and moves the text under the pointer.
  const listHoldersRef = useRef(new Set<ListHolder>());
  const listHeldRef = useRef(false);
  const [listHeld, setListHeld] = useState(false);
  const touchReleasedAtRef = useRef<number | null>(null);
  const touchSettleTimerRef = useRef<number | null>(null);
  // Whether the hold's latest move left the list at the bottom. Streamed
  // content grows the list without moving it, so this still reads true for a
  // glide that stopped at the bottom while new lines kept arriving below it.
  const holdEndedAtBottomRef = useRef(false);
  // Where the hold last moved the list, how long the list was then, and the
  // cumulative MVCP adjustment so row growth above the viewport never looks
  // like a swipe down to the bottom.
  const holdLastMoveRef = useRef<{
    scrollOffset: number;
    contentLength: number;
    scrollAdjust: number;
  } | null>(null);
  const touchLiftListenersRef = useRef<AbortController | null>(null);
  const pointerReleaseListenersRef = useRef<AbortController | null>(null);
  const timelineContainerRef = useRef<HTMLDivElement | null>(null);
  // Updates shorten as a step or your message lands, while the reader follows
  // the end and has nothing in the chat under their hands.
  const newestEvent = useMemo(() => newestFeedEvent(timelineEntries), [timelineEntries]);
  const readerHoldsChat = useReaderHoldsChat(
    timelineContainerRef,
    newestEvent?.id ?? null,
    autoStickToBottom,
  );
  if (!detailPending) {
    const nextHeld = nextHeldFeed(heldFeed, {
      following: autoStickToBottom && !listHeld && !readerHoldsChat,
      newest: newestEvent,
    });
    if (nextHeld !== heldFeed) setHeldFeed(nextHeld);
  }
  const feedHeldAtRef = useRef(feedHeldAt);
  feedHeldAtRef.current = feedHeldAt;
  // The timeline's width, for guessing how tall an undrawn row is. Read on
  // first use, then kept current by the resize observer.
  const timelineWidthRef = useRef(0);

  const setAutoStickToBottomState = useCallback((next: boolean) => {
    if (autoStickToBottomRef.current === next) {
      return;
    }
    autoStickToBottomRef.current = next;
    setAutoStickToBottom(next);
  }, []);

  const getEstimatedItemSize = useCallback(
    (row: MessagesTimelineRow) => {
      if (timelineWidthRef.current === 0) {
        timelineWidthRef.current = timelineContainerRef.current?.clientWidth || window.innerWidth;
      }
      let hasAuthorLine = false;
      if (row.kind === "message" && row.message.role === "assistant") {
        if (authorLineMessageIds.has(row.message.id)) {
          const agent = row.message.participantId ?? null;
          const turnId = row.agentLine?.turnId ?? row.message.turnId ?? null;
          const asWritten =
            row.agentLine?.asWritten ??
            row.message.agentModels?.[roomAgentKey(row.message.participantId)] ??
            null;
          hasAuthorLine =
            agent !== null || resolveAgentLabel(agent, turnId, asWritten) !== undefined;
        }
      } else if (
        (row.kind === "work" || row.kind === "feed" || row.kind === "review-group") &&
        row.agentLine?.heads
      ) {
        hasAuthorLine =
          row.agentLine.agent !== null ||
          resolveAgentLabel(row.agentLine.agent, row.agentLine.turnId, row.agentLine.asWritten) !==
            undefined;
      }
      return estimateTimelineRowHeight(row, timelineWidthRef.current, { hasAuthorLine });
    },
    [authorLineMessageIds, resolveAgentLabel],
  );

  // The remembered row was gone: the chat opens at the end, following it.
  useLayoutEffect(() => {
    if (rememberedScroll?.kind === "end" && searchTargetRowIndex < 0) {
      setAutoStickToBottomState(true);
    }
  }, [rememberedScroll, searchTargetRowIndex, setAutoStickToBottomState]);

  // Where the chat was when it is left, read once from the list then: the
  // anchor, or nothing at the end. Nothing is written while scrolling.
  const scrollMemoryKey = scrollMemory?.threadKey ?? null;
  const detailPendingRef = useRef(detailPending);
  detailPendingRef.current = detailPending;
  useLayoutEffect(() => {
    if (scrollMemoryKey === null) return;
    return () => {
      // Leaving before an evicted thread's detail finishes loading has either
      // no list yet or only shell-derived rows; keep the saved scroll anchor
      // intact for the next visit.
      if (detailPendingRef.current) {
        return;
      }
      // Runs once, when the timeline is left. The list is read then, not
      // when this ran: a pinned list is rebuilt when a turn settles, and an
      // emptied chat has none. Layout cleanups run before the list leaves
      // the page, so its rows are still drawn. The offset is read from the
      // screen, not from the list's positions, which leave out its header
      // and padding.
      const list = listRef.current;
      const state = list?.getState?.();
      const node = list?.getScrollableNode?.();
      if (!state || !(node instanceof HTMLElement)) {
        forgetThreadScroll(scrollMemoryKey);
        return;
      }
      // Read the physical scroll position and first visible DOM row directly so
      // leaving mid-glide (before coalesced scroll state flushes) never loses
      // or mis-anchors the remembered spot.
      const visibleRow = findFirstVisibleTimelineRow(node);
      const fallbackRowKey = (state.data[state.start] as MessagesTimelineRow | undefined)?.id;
      const fallbackRowElement =
        visibleRow !== null || fallbackRowKey === undefined
          ? null
          : node.querySelector<HTMLElement>(
              `[data-timeline-row-id="${CSS.escape(fallbackRowKey)}"]`,
            );
      const firstRowKey = visibleRow?.rowKey ?? fallbackRowKey;
      const viewTopBelowRowTop =
        visibleRow?.viewTopBelowRowTop ??
        (fallbackRowElement === null
          ? undefined
          : node.getBoundingClientRect().top - fallbackRowElement.getBoundingClientRect().top);
      const anchor = anchorFromListPlace({
        isAtEnd: isTimelineListAtEnd(list),
        firstRowKey,
        viewTopBelowRowTop,
      });
      rememberThreadScroll(
        scrollMemoryKey,
        anchor && { ...anchor, feedHeldAt: feedHeldAtRef.current ?? undefined },
      );
    };
  }, [listRef, scrollMemoryKey]);

  const assignLegendListRef = useCallback(
    (instance: LegendListRef | null) => {
      listRef.current = instance;
      setLegendListReady(instance !== null);
    },
    [listRef],
  );

  const clearUserScrollLockTimer = useCallback(() => {
    if (userScrollLockTimerRef.current === null) {
      return;
    }
    window.clearTimeout(userScrollLockTimerRef.current);
    userScrollLockTimerRef.current = null;
  }, []);

  // A jump lands once: rows opened above its message later, or its own Progress
  // folded and opened again, must not pull the reader back to it.
  const searchTargetRowIndexRef = useRef(searchTargetRowIndex);
  searchTargetRowIndexRef.current = searchTargetRowIndex;
  const landedSearchJumpRef = useRef<{ requestKey: string; list: LegendListRef | null } | null>(
    null,
  );
  useEffect(() => {
    setActiveSearchTargetMessageId(null);
    if (!searchTarget || !searchMessageId) {
      return;
    }
    const landed = landedSearchJumpRef.current;
    if (landed?.requestKey === searchTarget.requestKey && landed.list === listRef.current) {
      return;
    }

    clearUserScrollLockTimer();
    setAutoStickToBottomState(false);
    onIsAtEndChange(false);
    if (!legendListReady) {
      return;
    }
    setActiveSearchTargetMessageId(searchMessageId);

    let highlightCleanup: (() => void) | null = null;
    let highlightTimerId: number | null = null;
    const stopHighlight = () => {
      highlightCleanup?.();
      highlightCleanup = null;
      setActiveSearchTargetMessageId((current) => (current === searchMessageId ? null : current));
    };
    const scheduleStopHighlight = () => {
      if (highlightTimerId === null) {
        highlightTimerId = window.setTimeout(stopHighlight, THREAD_SEARCH_TARGET_HIGHLIGHT_MS);
      }
    };
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const cancelReveal = revealTimelineRow({
      getList: () => listRef.current,
      resolveIndex: () => searchTargetRowIndexRef.current,
      findRow: () => {
        const container = timelineContainerRef.current;
        return container ? findRenderedTimelineMessageRow(container, searchMessageId) : null;
      },
      viewPosition: 0.35,
      animated: () => !prefersReducedMotion,
      scrollAttempts: THREAD_SEARCH_TARGET_SCROLL_ATTEMPTS,
      renderAttempts: THREAD_SEARCH_TARGET_RENDER_ATTEMPTS,
      onRow: (messageRow) => {
        landedSearchJumpRef.current = {
          requestKey: searchTarget.requestKey,
          list: listRef.current,
        };
        highlightCleanup = applyTimelineSearchTextHighlight(messageRow, searchTarget.query, () => {
          revealTimelineSearchMatch(listRef.current, messageRow, searchTarget.query);
        });
        scheduleStopHighlight();
      },
      onGiveUp: scheduleStopHighlight,
    });

    return () => {
      cancelReveal();
      if (highlightTimerId !== null) {
        window.clearTimeout(highlightTimerId);
      }
      highlightCleanup?.();
    };
  }, [
    clearUserScrollLockTimer,
    legendListReady,
    listRef,
    onIsAtEndChange,
    searchTarget,
    searchMessageId,
    setAutoStickToBottomState,
  ]);

  // A jump from search opens a folded message agents sent each other, before
  // the list draws it, so its match is there to find.
  const searchTargetRowId = rows[searchTargetRowIndex]?.id ?? null;
  useLayoutEffect(() => {
    if (searchTarget && searchTargetRowId !== null) {
      setAgentMessageOpened(routeThreadKey, searchTargetRowId, true);
    }
  }, [routeThreadKey, searchTarget, searchTargetRowId]);

  // A command-palette jump takes the reader somewhere else: an open find bar
  // would describe matches they are no longer looking at.
  useEffect(() => {
    if (searchTarget) useChatFindStore.getState().close();
  }, [searchTarget]);

  // A find jump holds the reader where it put them: a match on the last row
  // leaves the list at its end, and the scroll that gets there must not turn
  // following back on and carry the match away with new output. Held until
  // the bar closes or the reader scrolls (any wheel, scroll key, scrollbar
  // drag or touch), after which following works as it always does.
  const findHoldsPositionRef = useRef(false);
  const cancelMessageRevealRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!findOpen) findHoldsPositionRef.current = false;
  }, [findOpen]);
  const onFindStopFollowing = useCallback(() => {
    findHoldsPositionRef.current = true;
    clearUserScrollLockTimer();
    setAutoStickToBottomState(false);
    onIsAtEndChange(false);
  }, [clearUserScrollLockTimer, onIsAtEndChange, setAutoStickToBottomState]);

  const allowedGitHubHosts = useAllowedGitHubHosts();
  const allowedGitLabHosts = useAllowedGitLabHosts();
  const allowedBitbucketHosts = useAllowedBitbucketHosts();
  const allowedAzureDevOpsHosts = useAllowedAzureDevOpsHosts();
  const allowedGiteaHosts = useAllowedGiteaHosts();
  const findRowContext = useMemo<ChatFindRowContext>(
    () => ({
      cwd: markdownCwd,
      skills,
      visualizations: activeThreadId !== null,
      sideAnswerRequests,
      ...(allowedGitHubHosts ? { allowedPullRequestHosts: allowedGitHubHosts } : {}),
      ...(allowedGitLabHosts ? { allowedGitLabHosts } : {}),
      ...(allowedBitbucketHosts ? { allowedBitbucketHosts } : {}),
      ...(allowedAzureDevOpsHosts ? { allowedAzureDevOpsHosts } : {}),
      ...(allowedGiteaHosts ? { allowedGiteaHosts } : {}),
    }),
    [
      activeThreadId,
      allowedAzureDevOpsHosts,
      allowedBitbucketHosts,
      allowedGiteaHosts,
      allowedGitHubHosts,
      allowedGitLabHosts,
      markdownCwd,
      sideAnswerRequests,
      skills,
    ],
  );

  // What the reader just clicked open or closed, until a moment after the list
  // has drawn it: its row, and whether the end of the chat is in view with it.
  const toggledRef = useRef<{
    readonly rowId: string | null;
    drawn: boolean;
    showsEnd: boolean;
  } | null>(null);
  const endFollowerRef = useRef<EndFollower | null>(null);
  // The rows on screen, for the list to compare as it takes in the next ones.
  const shownRowsRef = useRef(rows);
  useLayoutEffect(() => {
    shownRowsRef.current = rows;
  }, [rows]);
  const [readingPosition] = useState(() =>
    holdReadingPosition(
      () => toggledRef.current?.rowId ?? null,
      (next) => settledPanelInView(shownRowsRef.current, next, timelineContainerRef.current),
    ),
  );

  const enableAutoStickIfAtEnd = useCallback(() => {
    // A hold owns the list until it ends: a finger that pauses is still
    // mid-gesture, a glide that passes the bottom is still moving, and so is a
    // selection drag. Re-arming then would yank the list under the reader;
    // `settleListHold` re-checks once the hold ends.
    if (
      touchStartYRef.current !== null ||
      listHeldRef.current ||
      !isTimelineListAtEnd(listRef.current)
    ) {
      return;
    }
    setAutoStickToBottomState(true);
    onIsAtEndChange(true);
  }, [listRef, onIsAtEndChange, setAutoStickToBottomState]);

  const followEndAgain = useCallback(() => {
    findHoldsPositionRef.current = false;
    clearUserScrollLockTimer();
    setAutoStickToBottomState(true);
    onIsAtEndChange(true);
  }, [clearUserScrollLockTimer, onIsAtEndChange, setAutoStickToBottomState]);

  const scheduleStickReArmCheck = useCallback(() => {
    clearUserScrollLockTimer();
    const check = () => {
      const toggled = toggledRef.current;
      // A slow computer is still drawing it: following stays off until it has.
      if (toggled?.drawn === false) {
        userScrollLockTimerRef.current = window.setTimeout(check, USER_SCROLL_STICK_LOCK_MS);
        return;
      }
      userScrollLockTimerRef.current = null;
      toggledRef.current = null;
      // A click is not a scroll: a find jump goes on holding the reader.
      if (toggled !== null && findHoldsPositionRef.current) return;
      // Following goes on past something short, whatever arrived meanwhile.
      if (toggled?.showsEnd) {
        if (listHeldRef.current) holdEndedAtBottomRef.current = true;
        else followEndAgain();
        return;
      }
      enableAutoStickIfAtEnd();
      // Something opened at the end pushes the end out of sight without a
      // scroll that would say so.
      if (!autoStickToBottomRef.current && !isTimelineListAtEnd(listRef.current)) {
        onIsAtEndChange(false);
      }
    };
    userScrollLockTimerRef.current = window.setTimeout(check, USER_SCROLL_STICK_LOCK_MS);
  }, [clearUserScrollLockTimer, enableAutoStickIfAtEnd, followEndAgain, listRef, onIsAtEndChange]);

  const markUserScrollIntent = useCallback(
    (options?: { notifyAwayFromEnd?: boolean }) => {
      toggledRef.current = null;
      setAutoStickToBottomState(false);
      if (options?.notifyAwayFromEnd) {
        onIsAtEndChange(false);
      }
      scheduleStickReArmCheck();
    },
    [onIsAtEndChange, scheduleStickReArmCheck, setAutoStickToBottomState],
  );

  const planScrollTargetRowIndex = useMemo(
    () =>
      planScrollTarget
        ? rows.findIndex(
            (row) =>
              row.kind === "proposed-plan" && row.proposedPlan.id === planScrollTarget.planId,
          )
        : -1,
    [planScrollTarget, rows],
  );

  useEffect(() => {
    if (!planScrollTarget || planScrollTargetRowIndex < 0 || !legendListReady) {
      return;
    }
    markUserScrollIntent({ notifyAwayFromEnd: true });
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    void listRef.current?.scrollToIndex({
      index: planScrollTargetRowIndex,
      animated: !prefersReducedMotion,
      viewPosition: 0.2,
    });
  }, [legendListReady, listRef, markUserScrollIntent, planScrollTarget, planScrollTargetRowIndex]);

  // Read when a link is followed, so following one does not redraw every row
  // whenever the rows change.
  const rowsForRevealRef = useRef(rows);
  useEffect(() => {
    rowsForRevealRef.current = rows;
  }, [rows]);
  const onRevealMessage = useCallback(
    (messageId: MessageId) => {
      // Like the reader's own scroll: the first steps of the scroll can still
      // be near the end, and must not turn following back on under it.
      markUserScrollIntent({ notifyAwayFromEnd: true });
      const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      // The list aims by guessed heights for rows it has not drawn, and older
      // steps loading on the way can move the row: once there, the row is put
      // where it was meant to go, or found again and aimed at anew.
      cancelMessageRevealRef.current?.();
      const arrival =
        rowsForRevealRef.current[timelineMessageIndex(rowsForRevealRef.current, messageId)];
      if (arrival?.kind === "review-arrival") onFindOpenSideExchange(arrival.view.sideTurnId);
      if (arrival?.kind === "feed") openFeedNote(arrival.id, messageId);
      let targetId = messageId;
      cancelMessageRevealRef.current = revealTimelineRow({
        getList: () => listRef.current,
        resolveIndex: () => {
          const rows = rowsForRevealRef.current;
          const index = timelineMessageIndex(rows, messageId);
          targetId = renderedMessageId(rows[index]) ?? messageId;
          return index;
        },
        findRow: () => {
          const container = timelineContainerRef.current;
          return container ? findRenderedTimelineMessageRow(container, targetId) : null;
        },
        viewPosition: REVEAL_VIEW_POSITION,
        animated: (attemptsLeft) => !prefersReducedMotion && attemptsLeft === REVEAL_ATTEMPTS,
        scrollAttempts: REVEAL_ATTEMPTS,
        renderAttempts: 1,
        onRow: (row) => settleRevealedRow(listRef.current, row),
        // The rows drawn on the way are measured a frame or two after it
        // lands and can push it off its place; it is put back until they stop.
        hold: {
          durationMs: REVEAL_HOLD_MS,
          isPlaced: (row) => isRevealedRowPlaced(listRef.current, row),
        },
      });
    },
    [listRef, markUserScrollIntent, onFindOpenSideExchange, openFeedNote],
  );

  // A message jump still on its way ends when the reader takes the list
  // (scrolling, or pressing on it to select): its next attempt would pull
  // them back.
  const cancelMessageReveal = useCallback(() => {
    cancelMessageRevealRef.current?.();
    cancelMessageRevealRef.current = null;
  }, []);

  /** Where a hold's next move is measured from. */
  const rememberHeldPosition = useCallback(() => {
    const metrics = readTimelineListMetrics(listRef.current);
    holdLastMoveRef.current =
      metrics === null
        ? null
        : {
            scrollOffset: metrics.scrollOffset,
            contentLength: metrics.contentLength,
            scrollAdjust: readTimelineScrollAdjust(listRef.current),
          };
  }, [listRef]);

  // Back to where something open inside one row starts, before its own toggle
  // closes it. The list first measures some of the rows above it on the way.
  const onScrollToFold = useCallback(
    (fold: HTMLElement) => {
      cancelMessageReveal();
      cancelMessageRevealRef.current = holdTimelineRow({
        getList: () => listRef.current,
        findRow: () => (fold.isConnected ? fold : null),
        onRow: (row) => settleRevealedRow(listRef.current, row),
        hold: {
          durationMs: REVEAL_HOLD_MS,
          isPlaced: (row) => isRevealedRowPlaced(listRef.current, row),
        },
      });
    },
    [cancelMessageReveal, listRef],
  );

  // Whatever the reader opens or closes stays in view: at the end of the chat,
  // following would scroll it away as the chat grows.
  const handleClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      const toggle = clickedFoldToggle(event.target, event.currentTarget);
      if (toggle === null) return;
      // The click's own release may have sent the list back to its end, and a
      // finger's settles only after the click.
      listRef.current?.cancelScroll();
      holdEndedAtBottomRef.current = false;
      markUserScrollIntent();
      const toggled = {
        rowId: toggle.closest<HTMLElement>("[data-timeline-row-id]")?.dataset.timelineRowId ?? null,
        drawn: false,
        showsEnd: false,
      };
      toggledRef.current = toggled;
      const scroller = event.currentTarget;
      const fold = foldClosingFromBelow(toggle, scroller);
      if (fold !== null) onScrollToFold(fold);
      onceFoldDrawn(toggle, scroller, ({ distance, animated, showsEnd }) => {
        // The reader has scrolled, or opened something else, by now.
        if (toggledRef.current !== toggled) return;
        toggled.drawn = true;
        toggled.showsEnd = showsEnd;
        scheduleStickReArmCheck();
        if (distance === 0) return;
        // A finger's hold tells its glide from text streaming in by the length
        // the chat had: what just opened is part of that length.
        if (listHeldRef.current) rememberHeldPosition();
        void listRef.current?.scrollToOffset({ offset: scroller.scrollTop + distance, animated });
      });
    },
    [listRef, markUserScrollIntent, onScrollToFold, rememberHeldPosition, scheduleStickReArmCheck],
  );

  // "Show less" on a review or a list of updates: back to the row that opened
  // them, which the list may have dropped by now.
  const openSections = useMemo(
    () => openTimelineSections(rows, { feeds: openedFeeds, sideTurns: openedSideTurns }),
    [openedFeeds, openedSideTurns, rows],
  );
  const onCloseSection = useCallback(
    ({ headId }: OpenSection) => {
      const resolveIndex = () => rowsForRevealRef.current.findIndex((row) => row.id === headId);
      const index = resolveIndex();
      const head = rowsForRevealRef.current[index];
      if (head === undefined) return;
      cancelMessageReveal();
      listRef.current?.cancelScroll();
      markUserScrollIntent();
      void listRef.current?.scrollToIndex({
        index,
        animated: false,
        viewPosition: REVEAL_VIEW_POSITION,
      });
      if (head.kind === "feed") onToggleFeed(headId, false);
      if (head.kind === "review-arrival") onSetSideAnswerOpen(head.view.sideTurnId, false);
      let focused = false;
      cancelMessageRevealRef.current = revealTimelineRow({
        getList: () => listRef.current,
        resolveIndex,
        findRow: () => {
          const container = timelineContainerRef.current;
          return container ? findTimelineRow(container, headId) : null;
        },
        viewPosition: REVEAL_VIEW_POSITION,
        animated: () => false,
        scrollAttempts: REVEAL_ATTEMPTS,
        renderAttempts: 1,
        onRow: (row) => {
          settleRevealedRow(listRef.current, row);
          // The keyboard goes on from the row that opens it again.
          if (!focused) findSectionToggle(row)?.focus({ preventScroll: true });
          focused = true;
        },
        hold: {
          durationMs: REVEAL_HOLD_MS,
          isPlaced: (row) => isRevealedRowPlaced(listRef.current, row),
        },
      });
    },
    [cancelMessageReveal, listRef, markUserScrollIntent, onSetSideAnswerOpen, onToggleFeed],
  );
  const getTimelineScroller = useCallback(
    () => listRef.current?.getScrollableNode?.() ?? null,
    [listRef],
  );

  const cancelStickFrames = useCallback(() => {
    const pending = pendingStickRef.current;
    if (pending) window.cancelAnimationFrame(pending.frame);
    pendingStickRef.current = null;
  }, []);

  // The reader scrolling themselves also ends a jump's hold on their position
  // and invalidates any queued stick-to-bottom settling frames.
  const onReaderScrollInput = useCallback(() => {
    toggledRef.current = null;
    cancelStickFrames();
    findHoldsPositionRef.current = false;
    cancelMessageReveal();
    notifyReaderScrollInput?.();
  }, [cancelMessageReveal, cancelStickFrames, notifyReaderScrollInput]);

  const stickToBottomNow = useCallback(() => {
    followEndAgain();
    void listRef.current?.scrollToEnd?.({ animated: false });
  }, [followEndAgain, listRef]);

  // LegendList measures rows over several frames. Opening, sending, resetting
  // sizes and resizing can overlap. Extend one run so each frame scrolls once.
  const scheduleStickFrames = useCallback(
    (count: number, force = false) => {
      // Send and Scroll to bottom override an existing hold. New reader input
      // cancels the whole run, including any explicit request it picked up.
      const canFollow = (explicit: boolean) =>
        autoStickToBottomRef.current &&
        (explicit || (touchStartYRef.current === null && !listHeldRef.current));
      if (!canFollow(force)) return;
      const pending = pendingStickRef.current;
      if (pending) {
        pending.remaining = Math.max(pending.remaining, count);
        pending.force ||= force;
        return;
      }
      const run = { frame: 0, remaining: count, force };
      pendingStickRef.current = run;
      const step = () => {
        if (!canFollow(run.force)) {
          pendingStickRef.current = null;
          return;
        }
        run.remaining -= 1;
        stickToBottomNow();
        if (run.remaining > 0) {
          run.frame = window.requestAnimationFrame(step);
        } else {
          pendingStickRef.current = null;
        }
      };
      run.frame = window.requestAnimationFrame(step);
    },
    [stickToBottomNow],
  );

  useImperativeHandle(
    layoutStickRef,
    () => () => scheduleStickFrames(INITIAL_STICK_TO_BOTTOM_FRAME_COUNT),
    [scheduleStickFrames],
  );

  useLayoutEffect(
    () => cancelStickFrames,
    [cancelStickFrames, routeThreadKey, legendListReady, searchTargetRowIndex],
  );

  const clearTouchSettleTimer = useCallback(() => {
    if (touchSettleTimerRef.current === null) {
      return;
    }
    window.clearTimeout(touchSettleTimerRef.current);
    touchSettleTimerRef.current = null;
  }, []);

  const beginListHold = useCallback(
    (holder: ListHolder) => {
      holdEndedAtBottomRef.current = isTimelineListAtEnd(listRef.current);
      rememberHeldPosition();
      listHoldersRef.current.add(holder);
      if (!listHeldRef.current) {
        listHeldRef.current = true;
        setListHeld(true);
      }
    },
    [listRef, rememberHeldPosition],
  );

  const settleListHold = useCallback(
    (holder: ListHolder, options?: { readonly allowEpochReset?: boolean }) => {
      if (holder === "touch") {
        clearTouchSettleTimer();
        touchReleasedAtRef.current = null;
      }
      const holders = listHoldersRef.current;
      if (!holders.delete(holder) || holders.size > 0) {
        return;
      }
      listHeldRef.current = false;
      setListHeld(false);
      const shouldResetSettledLayout =
        pendingSettledLayoutResetRef.current && options?.allowEpochReset !== false;
      pendingSettledLayoutResetRef.current = false;
      // A hold that ends at the bottom follows again, and catches up with
      // whatever streamed in meanwhile. A click is not a scroll, so a find
      // jump keeps holding the reader where it put them.
      if (
        !findHoldsPositionRef.current &&
        (autoStickToBottomRef.current || holdEndedAtBottomRef.current)
      ) {
        followEndAgain();
        if (shouldResetSettledLayout && searchTargetRowIndex < 0) {
          listRef.current?.clearCaches?.({ mode: "sizes" });
          scheduleStickFrames(INITIAL_STICK_TO_BOTTOM_FRAME_COUNT);
        }
      }
    },
    [clearTouchSettleTimer, followEndAgain, listRef, scheduleStickFrames, searchTargetRowIndex],
  );

  // Following comes back on (a hold that ended at the bottom, a scroll back
  // down) in a render that turns maintainScrollAtEnd back on. The list keeps
  // up with growing content only after a scroll to the end it took while that
  // was on, so catch up in this render: the scroll lands where the reader
  // already is, or brings in what streamed during a hold.
  const followsEnd = autoStickToBottom && !listHeld;
  useLayoutEffect(() => {
    onSideFollowingChange?.(followsEnd && !findHoldsPositionRef.current);
  });
  const followedEndRef = useRef(followsEnd);
  useLayoutEffect(() => {
    const turnedOn = followsEnd && !followedEndRef.current;
    followedEndRef.current = followsEnd;
    if (turnedOn && searchTargetRowIndex < 0) {
      void listRef.current?.scrollToEnd?.({ animated: false });
    }
  }, [followsEnd, listRef, searchTargetRowIndex]);

  // Catch-up frames scheduled before a hold began skip the frames that land
  // during it; `settleListHold` catches up once it ends.
  const stickToBottomUnlessHeld = useCallback(() => {
    if (touchStartYRef.current === null && !listHeldRef.current) {
      stickToBottomNow();
    }
  }, [stickToBottomNow]);

  // Called when the finger lifts and on every user scroll move after it, so
  // the gesture settles once the glide has been quiet for a moment.
  const scheduleTouchScrollSettle = useCallback(() => {
    const releasedAt = touchReleasedAtRef.current;
    if (releasedAt === null) {
      return;
    }
    clearTouchSettleTimer();
    const settleAfter = (waitMs: number) => {
      const untilCap = releasedAt + TOUCH_SCROLL_SETTLE_MAX_MS - performance.now();
      const hitCap = untilCap <= waitMs;
      touchSettleTimerRef.current = window.setTimeout(
        () => {
          // A stalled page hears late where a glide has got to, so quiet alone
          // can mean a flick that has only just left the bottom. Following
          // again then would pull the reader back down.
          if (!hitCap && listRef.current?.getState?.().isTouchScrolling) {
            settleAfter(TOUCH_SCROLL_SETTLE_RECHECK_MS);
          } else {
            settleListHold("touch", { allowEpochReset: !hitCap });
          }
        },
        Math.max(0, Math.min(waitMs, untilCap)),
      );
    };
    settleAfter(TOUCH_SCROLL_SETTLE_MS);
  }, [clearTouchSettleTimer, listRef, settleListHold]);

  const stickToBottomRequestPending =
    stickToBottomRequestKey !== lastHandledStickToBottomRequestKeyRef.current;

  const handleScroll = useCallback(
    (event: TimelineScrollEvent) => {
      const eventAtEnd = isTimelineScrollEventAtEnd(event);
      const nextIsAtEnd =
        eventAtEnd !== null ? eventAtEnd : Boolean(listRef.current?.getState?.().isAtEnd);
      // Only a report where the reader moved the list speaks for the gesture.
      // The list repeats reports, and sends them up to a frame late, measured
      // after any lines that streamed in meanwhile. Subtract MVCP's scrollAdjust
      // delta so a row expanding above the viewport never looks like a swipe
      // down to the bottom.
      const metrics = getTimelineScrollMetrics(event);
      const lastMove = holdLastMoveRef.current;
      let userMovedDuringHold = metrics === null;
      if (listHeldRef.current && metrics !== null) {
        const scrollAdjust = readTimelineScrollAdjust(listRef.current);
        const adjustDelta = lastMove === null ? 0 : scrollAdjust - lastMove.scrollAdjust;
        const userScrollOffset = metrics.scrollOffset - adjustDelta;
        const userMoved =
          lastMove === null || Math.abs(userScrollOffset - lastMove.scrollOffset) >= 1;
        userMovedDuringHold = userMoved;
        if (userMoved) {
          holdEndedAtBottomRef.current = isScrollMetricsAtEnd({
            ...metrics,
            scrollOffset: userScrollOffset,
            contentLength: Math.min(
              metrics.contentLength - adjustDelta,
              lastMove?.contentLength ?? Infinity,
            ),
            tolerancePx: DEFAULT_SCROLL_END_TOLERANCE_PX,
          });
          holdLastMoveRef.current = {
            scrollOffset: metrics.scrollOffset,
            contentLength: metrics.contentLength,
            scrollAdjust,
          };
        } else if (Math.abs(adjustDelta) >= 1) {
          holdLastMoveRef.current = {
            scrollOffset: metrics.scrollOffset,
            contentLength: lastMove.contentLength + adjustDelta,
            scrollAdjust,
          };
        }
      }
      if (userMovedDuringHold) {
        scheduleTouchScrollSettle();
      }
      // A wheel or touch over an agent page scrolls the list with none of its
      // own listeners hearing it; the scroll itself says the reader left.
      if (
        metrics !== null &&
        upwardScrollDetectorRef.current.observe(metrics) &&
        autoStickToBottomRef.current &&
        !stickToBottomRequestPending
      ) {
        onReaderScrollInput();
        markUserScrollIntent({ notifyAwayFromEnd: true });
        return;
      }
      if (!nextIsAtEnd && (autoStickToBottomRef.current || stickToBottomRequestPending)) {
        onIsAtEndChange(true);
        return;
      }
      // Only re-arm from a scroll event once the user-scroll lock has expired.
      // A touch drag clears the intent threshold (a few px) long before it
      // clears the at-end tolerance (24px), so re-arming here would stick the
      // list back to the bottom under the moving finger, report at-end on the
      // next frame, and stick again — the list flickers instead of scrolling.
      // A wheel never hits this because one notch clears the tolerance
      // outright. The lock timer re-checks once scrolling settles, and a hold
      // re-checks once it ends.
      if (
        nextIsAtEnd &&
        userScrollLockTimerRef.current === null &&
        !listHeldRef.current &&
        !findHoldsPositionRef.current
      ) {
        setAutoStickToBottomState(true);
      }
      onIsAtEndChange(nextIsAtEnd);
    },
    [
      listRef,
      markUserScrollIntent,
      onIsAtEndChange,
      onReaderScrollInput,
      scheduleTouchScrollSettle,
      setAutoStickToBottomState,
      stickToBottomRequestPending,
    ],
  );

  const handleWheelCapture = useCallback(
    (event: ReactWheelEvent) => {
      onReaderScrollInput();
      if (event.deltaY < 0 && Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
        markUserScrollIntent({ notifyAwayFromEnd: true });
      }
    },
    [markUserScrollIntent, onReaderScrollInput],
  );

  const handlePointerDownCapture = useCallback(
    (event: ReactPointerEvent) => {
      const targetBounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX >= targetBounds.right - SCROLLBAR_POINTER_GUTTER_PX) {
        onReaderScrollInput();
        markUserScrollIntent();
      }
      // A mouse button down on the list holds it, as a finger does: a
      // selection dragged past the list's edge scrolls it, often a few pixels
      // at a time, and following would pull it back down under the pointer.
      // Touches hold the list through their own events.
      if (event.pointerType === "touch" || event.button !== 0) {
        return;
      }
      cancelStickFrames();
      notifyReaderScrollInput?.();
      cancelMessageReveal();
      beginListHold("pointer");
      pointerReleaseListenersRef.current?.abort();
      const listeners = new AbortController();
      pointerReleaseListenersRef.current = listeners;
      const { pointerId } = event;
      const release = () => {
        listeners.abort();
        settleListHold("pointer");
      };
      const releaseForPointer = (releaseEvent: PointerEvent) => {
        if (releaseEvent.pointerId === pointerId) {
          release();
        }
      };
      // The button often comes up outside the list. A context menu, or the
      // window losing focus, can swallow the release. The blur listener is
      // not a capturing one: the press itself blurs the composer.
      const options = { capture: true, signal: listeners.signal };
      window.addEventListener("pointerup", releaseForPointer, options);
      window.addEventListener("pointercancel", releaseForPointer, options);
      window.addEventListener("contextmenu", release, options);
      window.addEventListener("blur", release, { signal: listeners.signal });
    },
    [
      beginListHold,
      cancelMessageReveal,
      cancelStickFrames,
      markUserScrollIntent,
      notifyReaderScrollInput,
      onReaderScrollInput,
      settleListHold,
    ],
  );

  const releaseTouch = useCallback(
    (remainingTouches: number) => {
      if (remainingTouches > 0 || touchStartYRef.current === null) {
        return;
      }
      touchStartYRef.current = null;
      touchMinYRef.current = null;
      touchReleasedAtRef.current = performance.now();
      scheduleTouchScrollSettle();
      if (!autoStickToBottomRef.current) {
        scheduleStickReArmCheck();
      }
    },
    [scheduleStickReArmCheck, scheduleTouchScrollSettle],
  );

  const handleTouchStartCapture = useCallback(
    (event: ReactTouchEvent) => {
      onReaderScrollInput();
      const startY = event.touches[0]?.clientY ?? null;
      touchStartYRef.current = startY;
      touchMinYRef.current = startY;
      touchReleasedAtRef.current = null;
      clearTouchSettleTimer();
      beginListHold("touch");
      // A touch keeps targeting the element it started on. If a streamed
      // update replaces that element mid-gesture, its touchend no longer
      // reaches the list, so also hear the lift on the target itself.
      touchLiftListenersRef.current?.abort();
      const target = event.nativeEvent.target;
      if (target instanceof Node) {
        const listeners = new AbortController();
        touchLiftListenersRef.current = listeners;
        const onLift = (lift: Event) => {
          listeners.abort();
          releaseTouch((lift as TouchEvent).touches.length);
        };
        const options = { passive: true, signal: listeners.signal };
        target.addEventListener("touchend", onLift, options);
        target.addEventListener("touchcancel", onLift, options);
      }
    },
    [beginListHold, clearTouchSettleTimer, onReaderScrollInput, releaseTouch],
  );

  const handleTouchMoveCapture = useCallback(
    (event: ReactTouchEvent) => {
      const touchStartY = touchStartYRef.current;
      const currentY = event.touches[0]?.clientY;
      if (touchStartY === null || currentY === undefined) {
        return;
      }
      // Track the highest point reached during this touch so a finger that
      // nudges down/bounces at the bottom and then reverses upward still
      // disarms bottom-following immediately.
      const minY =
        touchMinYRef.current === null ? currentY : Math.min(touchMinYRef.current, currentY);
      touchMinYRef.current = minY;
      if (currentY - minY > TOUCH_SCROLL_INTENT_THRESHOLD_PX) {
        markUserScrollIntent({ notifyAwayFromEnd: true });
      }
    },
    [markUserScrollIntent],
  );

  const handleTouchEndCapture = useCallback(
    (event: ReactTouchEvent) => {
      releaseTouch(event.touches.length);
    },
    [releaseTouch],
  );

  const handleKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent) => {
      if (SCROLL_KEYS.has(event.key)) {
        onReaderScrollInput();
      }
      if (
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey)
      ) {
        markUserScrollIntent({ notifyAwayFromEnd: true });
      }
    },
    [markUserScrollIntent, onReaderScrollInput],
  );

  const hasRows = rows.length > 0;

  // LegendList can retain the live tail's old total size when the working row
  // disappears, leaving scrollable space below the settled response. Clear its
  // measurement caches in place on a pinned active-to-settled transition so
  // stale end space collapses without unmounting rows, expanded plans, open
  // dialogs, or embedded pages.
  useEffect(() => {
    const wasActiveTurnInProgress = previousActiveTurnInProgressRef.current;
    previousActiveTurnInProgressRef.current = activeTurnInProgress;
    if (activeTurnInProgress) {
      pendingSettledLayoutResetRef.current = false;
      return;
    }
    if (
      !wasActiveTurnInProgress ||
      !hasRows ||
      searchTargetRowIndex >= 0 ||
      findHoldsPositionRef.current
    ) {
      return;
    }
    if (touchStartYRef.current !== null || listHeldRef.current) {
      // Never clear caches under a finger or active momentum glide;
      // settleListHold runs the reset if the hold ends at the bottom.
      pendingSettledLayoutResetRef.current = true;
      return;
    }
    if (!autoStickToBottomRef.current && !isTimelineListAtEnd(listRef.current)) {
      return;
    }

    clearUserScrollLockTimer();
    setAutoStickToBottomState(true);
    onIsAtEndChange(true);
    listRef.current?.clearCaches?.({ mode: "sizes" });
    scheduleStickFrames(INITIAL_STICK_TO_BOTTOM_FRAME_COUNT);
  }, [
    activeTurnInProgress,
    clearUserScrollLockTimer,
    hasRows,
    listRef,
    onIsAtEndChange,
    scheduleStickFrames,
    searchTargetRowIndex,
    setAutoStickToBottomState,
  ]);

  const lastRowId = rows.at(-1)?.id;
  useEffect(() => {
    if (!legendListReady || !hasRows) return;
    const explicit = stickToBottomRequestKey !== lastHandledStickToBottomRequestKeyRef.current;
    if (explicit) {
      lastHandledStickToBottomRequestKeyRef.current = stickToBottomRequestKey;
      followEndAgain();
    }
    // Saved positions and search targets start with following off. Only a
    // reader returning to the end or an explicit request turns it back on.
    // LegendList follows size changes within a row, including streamed text.
    scheduleStickFrames(INITIAL_STICK_TO_BOTTOM_FRAME_COUNT, explicit);
  }, [
    activeTurnInProgress,
    followEndAgain,
    hasRows,
    lastRowId,
    legendListReady,
    routeThreadKey,
    rows.length,
    scheduleStickFrames,
    stickToBottomRequestKey,
  ]);

  // A mobile send blurs the composer, and the on-screen keyboard closing
  // resizes the timeline long after the send-time stick frames have run.
  // LegendList restores its anchored offset across that resize, which parks a
  // pinned thread slightly above the message that was just sent. Re-stick on
  // any viewport change while sticking is armed — this also covers rotation,
  // drawer toggles and a growing composer.
  useEffect(() => {
    const container = timelineContainerRef.current;
    if (!container || !legendListReady) {
      return;
    }

    // Terminal and composer notice changes resize this same container.
    const restickIfArmed = () => scheduleStickFrames(VIEWPORT_RESIZE_STICK_TO_BOTTOM_FRAME_COUNT);

    // Browsers that resize the layout for the keyboard (Android Chrome, via
    // `interactive-widget=resizes-content`) change the container's box…
    let lastHeight: number | null = null;
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(([entry]) => {
            if (!entry) return;
            timelineWidthRef.current = entry.contentRect.width;
            const nextHeight = entry.contentRect.height;
            if (lastHeight === null) {
              lastHeight = nextHeight;
              return;
            }
            const lostHeight = lastHeight - nextHeight;
            if (Math.abs(lostHeight) < 1) {
              return;
            }
            lastHeight = nextHeight;
            // A reader who just scrolled back down follows again once the
            // scroll lock runs out. Typing before then grows the composer and
            // moves the end away first, so count them as still there.
            if (
              lostHeight > 0 &&
              !autoStickToBottomRef.current &&
              userScrollLockTimerRef.current !== null &&
              touchStartYRef.current === null &&
              !listHeldRef.current &&
              !findHoldsPositionRef.current &&
              isTimelineListAtEnd(listRef.current, DEFAULT_SCROLL_END_TOLERANCE_PX + lostHeight)
            ) {
              followEndAgain();
            }
            restickIfArmed();
          });
    resizeObserver?.observe(container);

    // …while browsers that overlay it (iOS Safari) leave the layout alone and
    // only shrink the visual viewport. Pinch zoom resizes it too, so ignore
    // anything that isn't at a 1:1 scale.
    const viewport = window.visualViewport;
    const handleVisualViewportResize = () => {
      if (viewport && Math.abs(viewport.scale - 1) > 0.01) {
        return;
      }
      restickIfArmed();
    };
    viewport?.addEventListener("resize", handleVisualViewportResize);

    return () => {
      resizeObserver?.disconnect();
      viewport?.removeEventListener("resize", handleVisualViewportResize);
    };
  }, [followEndAgain, legendListReady, listRef, scheduleStickFrames]);

  // A sideways swipe with a little vertical drift can interrupt LegendList
  // while the reader is still within our bottom tolerance. Resume on the
  // next update if the reader stayed there. Listening avoids a layout read
  // on every chunk and lets the scroll handler process the gesture first.
  const interruptedFollowThreadKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!legendListReady) {
      return;
    }
    const state = listRef.current?.getState?.();
    interruptedFollowThreadKeyRef.current = state?.isFollowingEnd === false ? routeThreadKey : null;
    return state?.listen?.("isFollowingEnd", (following) => {
      interruptedFollowThreadKeyRef.current = following ? null : routeThreadKey;
    });
  }, [legendListReady, listRef, routeThreadKey]);

  useEffect(() => {
    if (
      rows.length > 0 &&
      interruptedFollowThreadKeyRef.current === routeThreadKey &&
      pendingStickRef.current === null &&
      autoStickToBottomRef.current
    ) {
      stickToBottomUnlessHeld();
    }
  }, [routeThreadKey, rows, stickToBottomUnlessHeld]);

  // While following, pin the bottom in the same frame the list moves its rows.
  // A row that grows measures after layout; the list then moves the rows below
  // it at once but only scrolls to the end on the next frame. When the row
  // that grew sits above the tail (another agent's answer in a room, a step
  // finishing above the reply), the text under it would drop a line for one
  // frame and snap back. The list's position writes are DOM mutations, and
  // their observer runs before that frame paints. The scroll is written
  // directly: the list's scrollToEnd queues a render and lands after paint.
  const feedWorksRef = useRef(false);
  useLayoutEffect(() => {
    feedWorksRef.current = showsFeed && isWorking;
  }, [isWorking, showsFeed]);
  useEffect(() => {
    const content = timelineContainerRef.current?.querySelector<HTMLElement>(
      ".legend-list-content-container",
    );
    const scroller = listRef.current?.getScrollableNode?.();
    if (
      !legendListReady ||
      !content ||
      !(scroller instanceof HTMLElement) ||
      searchTargetRowIndex >= 0
    ) {
      return;
    }
    const endFollower = createEndFollower(scroller, content);
    endFollowerRef.current = endFollower;
    const observer = new MutationObserver((records) => {
      if (!autoStickToBottomRef.current || touchStartYRef.current !== null || listHeldRef.current) {
        endFollower.release();
        return;
      }
      // The list sizes its container and positions the rows directly inside
      // it. Styles deeper in a row (such as revealing text) can wait for the
      // list to measure it. Even getState reads scrollTop and forces layout.
      if (
        !records.some(
          ({ target }) =>
            target.parentNode === content || target.parentNode?.parentNode === content,
        )
      ) {
        return;
      }
      // Like the list's own follow, only while its last scroll left it at the
      // end; anything else that moved it (a followed link, find in page) wins.
      if (!listRef.current?.getState?.().isWithinMaintainScrollAtEndThreshold) {
        endFollower.release();
        return;
      }
      endFollower.follow({ glide: feedWorksRef.current });
    });
    observer.observe(content, { attributes: true, attributeFilter: ["style"], subtree: true });
    return () => {
      observer.disconnect();
      endFollower.release();
      endFollowerRef.current = null;
    };
  }, [legendListReady, listRef, routeThreadKey, searchTargetRowIndex]);

  // Your next message folds the last Feed away: the chat starts over at its end.
  const exchangeId = useMemo(
    () => rows.findLast((row) => row.kind === "message" && userWrote(row.message))?.id,
    [rows],
  );
  useLayoutEffect(() => endFollowerRef.current?.release(), [exchangeId]);

  useEffect(() => {
    return () => {
      clearUserScrollLockTimer();
      clearTouchSettleTimer();
      touchLiftListenersRef.current?.abort();
      pointerReleaseListenersRef.current?.abort();
      cancelMessageRevealRef.current?.();
    };
  }, [clearTouchSettleTimer, clearUserScrollLockTimer]);

  const runMessageId = useMemo(
    () => (scheduledRunLabel === null ? null : scheduledRunMessageId(timelineEntries)),
    [scheduledRunLabel, timelineEntries],
  );
  const runMessage = useMemo<RunMessageFoldState | null>(
    () =>
      scheduledRunLabel === null || runMessageId === null
        ? null
        : { messageId: runMessageId, label: scheduledRunLabel, event: scheduledRunEvent },
    [runMessageId, scheduledRunEvent, scheduledRunLabel],
  );
  const {
    verificationRunsByAssistantMessageId,
    standaloneVerificationRuns,
    latestVisibleVerificationRunId,
  } = useMemo(() => {
    // One card per turn: a check that ran again takes the older run's place.
    const visibleRuns = (verification?.runs ?? []).filter(
      (run, index, runs) =>
        run.status !== "skipped" &&
        !runs.some(
          (later, laterIndex) =>
            laterIndex > index && later.status !== "skipped" && later.turnId === run.turnId,
        ),
    );
    if (visibleRuns.length === 0) {
      return {
        verificationRunsByAssistantMessageId: new Map<
          MessageId,
          ReadonlyArray<OrchestrationVerificationRun>
        >(),
        standaloneVerificationRuns: [] as ReadonlyArray<OrchestrationVerificationRun>,
        latestVisibleVerificationRunId: null as string | null,
      };
    }
    const lastAssistantByTurnId = new Map<TurnId, MessageId>();
    for (const row of rows) {
      if (
        row.kind === "message" &&
        row.message.role === "assistant" &&
        row.message.sideTurnId === undefined &&
        row.message.turnId
      ) {
        lastAssistantByTurnId.set(row.message.turnId, row.message.id);
      }
    }
    const byMessageId = new Map<MessageId, Array<OrchestrationVerificationRun>>();
    const standalone: Array<OrchestrationVerificationRun> = [];
    for (const run of visibleRuns) {
      const targetMessageId =
        run.turnId !== null ? lastAssistantByTurnId.get(run.turnId) : undefined;
      if (targetMessageId !== undefined) {
        const list = byMessageId.get(targetMessageId);
        if (list) {
          list.push(run);
        } else {
          byMessageId.set(targetMessageId, [run]);
        }
      } else {
        standalone.push(run);
      }
    }
    return {
      verificationRunsByAssistantMessageId: byMessageId,
      standaloneVerificationRuns: standalone,
      latestVisibleVerificationRunId: visibleRuns.at(-1)?.runId ?? null,
    };
  }, [rows, verification?.runs]);
  const checksRunAfterTurns =
    verificationActions?.hasVerifyScript === true && !verificationActions.paused;
  const verificationRuns = verification?.runs;
  const awaitingReceiptMessageId = useMemo(() => {
    if (!checksRunAfterTurns) return null;
    const answer = rows.findLast(
      (row) => row.kind === "message" && row.message.sideTurnId === undefined,
    );
    return answer?.kind === "message" &&
      // Every turn gets a run, if only to say that its checks were skipped. Until
      // then nobody knows whether a receipt is coming.
      !verificationRuns?.some((run) => run.turnId === answer.message.turnId)
      ? answer.message.id
      : null;
  }, [checksRunAfterTurns, rows, verificationRuns]);

  const todayStartMs = useLocalDayStartMs();
  const formatCheckTime = useCallback(
    (iso: string) =>
      Date.parse(iso) >= todayStartMs
        ? formatShortTimestamp(iso, timestampFormat)
        : formatDateAndTime(iso, timestampFormat),
    [timestampFormat, todayStartMs],
  );
  const showPausedVerificationNotice = Boolean(
    verificationActions?.hasVerifyScript && verificationActions.paused,
  );
  const listFooter = useMemo(() => {
    if (standaloneVerificationRuns.length === 0 && !showPausedVerificationNotice) {
      return TIMELINE_LIST_FOOTER;
    }
    return (
      <div className="mx-auto w-full min-w-0 max-w-4xl px-2 pb-3 sm:pb-4">
        <div className="px-1">
          {standaloneVerificationRuns.map((run) => (
            <VerificationCheckCard
              key={run.runId}
              run={run}
              isLatestRun={run.runId === latestVisibleVerificationRunId}
              actions={verificationActions}
              formatTime={formatCheckTime}
              agentChecks={NO_AGENT_CHECKS}
              agentName={null}
            />
          ))}
          {showPausedVerificationNotice && verificationActions ? (
            <VerificationPausedNotice onResume={() => verificationActions.onTogglePaused(false)} />
          ) : null}
        </div>
      </div>
    );
  }, [
    formatCheckTime,
    latestVisibleVerificationRunId,
    showPausedVerificationNotice,
    standaloneVerificationRuns,
    verificationActions,
  ]);

  const sharedState = useMemo<TimelineRowSharedState>(
    () => ({
      formatTimestamp: (iso) => formatTimestamp(iso, timestampFormat, todayStartMs),
      timestampFormat,
      roomAgents,
      roomAgentNames,
      agentModelLabeler,
      authorLineMessageIds,
      openAgentRequestByMessageId,
      queuedFollowUpIds,
      sideAnswerRequests,
      routeThreadKey,
      markdownCwd,
      resolvedTheme,
      workspaceRoot,
      skills,
      activeThreadEnvironmentId,
      activeThreadId,
      turnDiffSummaryByTurnId,
      resolvedProviderAuthReconnectIds,
      mcpAuthReconnectStatusByServerName,
      failedTurnRetry,
      onRevertUserMessage,
      ...(onContinueInNewThread ? { onContinueInNewThread } : {}),
      ...(onStopSideAnswer ? { onStopSideAnswer } : {}),
      ...(onInterrupt ? { onInterrupt } : {}),
      onSetSideAnswerOpen,
      onToggleFeed,
      onRevealMessage,
      ...(onRevealPickedElement ? { onRevealPickedElement } : {}),
      onImageExpand,
      onPreviewFile,
      onOpenTurnDiff,
      ...(onRunProviderAuthReconnect ? { onRunProviderAuthReconnect } : {}),
      ...(onRunMcpAuthReconnect ? { onRunMcpAuthReconnect } : {}),
      searchTargetMessageId: searchTarget?.messageId ?? null,
      searchTargetQuery: searchTarget?.query ?? "",
      findOpenRequests,
      activeSearchTargetMessageId,
      proposedPlanState,
      onOpenAgentsPanel,
      workflowRunActions,
      onOpenThread,
      onCancelCheckBack,
      onResolveNoteSuggestion,
      onPutMcpAppMessage,
      onAddTranscriptHighlightContext,
      threadStartCallsByTurn,
      runMessage,
      anchorOwnsLiveAgents,
      verificationRunsByAssistantMessageId,
      latestVisibleVerificationRunId,
      awaitingReceiptMessageId,
      verificationActions,
      formatCheckTime,
    }),
    [
      todayStartMs,
      timestampFormat,
      roomAgents,
      roomAgentNames,
      agentModelLabeler,
      authorLineMessageIds,
      openAgentRequestByMessageId,
      queuedFollowUpIds,
      sideAnswerRequests,
      routeThreadKey,
      markdownCwd,
      resolvedTheme,
      workspaceRoot,
      skills,
      activeThreadEnvironmentId,
      activeThreadId,
      turnDiffSummaryByTurnId,
      resolvedProviderAuthReconnectIds,
      mcpAuthReconnectStatusByServerName,
      failedTurnRetry,
      onRevertUserMessage,
      onContinueInNewThread,
      onStopSideAnswer,
      onInterrupt,
      onSetSideAnswerOpen,
      onToggleFeed,
      onRevealMessage,
      onRevealPickedElement,
      onImageExpand,
      onPreviewFile,
      onOpenTurnDiff,
      onRunProviderAuthReconnect,
      onRunMcpAuthReconnect,
      searchTarget?.messageId,
      searchTarget?.query,
      findOpenRequests,
      activeSearchTargetMessageId,
      proposedPlanState,
      onOpenAgentsPanel,
      workflowRunActions,
      onOpenThread,
      onCancelCheckBack,
      onResolveNoteSuggestion,
      onPutMcpAppMessage,
      onAddTranscriptHighlightContext,
      threadStartCallsByTurn,
      runMessage,
      anchorOwnsLiveAgents,
      verificationRunsByAssistantMessageId,
      latestVisibleVerificationRunId,
      awaitingReceiptMessageId,
      verificationActions,
      formatCheckTime,
    ],
  );
  const activityState = useMemo<TimelineRowActivityState>(
    () => ({
      isWorking,
      isRevertingCheckpoint,
    }),
    [isRevertingCheckpoint, isWorking],
  );

  // Stable renderItem — no closure deps. Row components read shared state
  // from TimelineRowCtx, which propagates through LegendList's memo.
  const renderItem = useCallback(
    ({ item }: { item: MessagesTimelineRow }) => (
      <div
        className="mx-auto w-full min-w-0 max-w-4xl overflow-x-clip px-2"
        data-timeline-root="true"
      >
        {/* Reuse the container, but keep folds, previews and other local state with the row. */}
        <TimelineRowContent key={item.id} row={item} />
      </div>
    ),
    [],
  );

  if (rows.length === 0 && !isWorking && standaloneVerificationRuns.length === 0) {
    if (detailPending) {
      return <PendingThreadDetailState savedEnvironmentConnected={savedEnvironmentConnected} />;
    }
    if (emptyState) {
      return (
        // DraftEmptyState (`data-draft-stacked`) owns its inner scroll area so
        // its project question stays pinned directly above the composer on
        // short viewports. Keeping outer `overflow-y-auto` lets the pane still
        // scroll if the viewport shrinks shorter than the pinned footer.
        <div className="h-full overflow-x-hidden overflow-y-auto overscroll-y-contain">
          <div className="flex min-h-full flex-col items-center justify-center not-has-[[data-draft-stacked]]:page-gutters not-has-[[data-draft-stacked]]:py-8 not-has-[[data-draft-stacked]]:[--side-gutter:--spacing(4)] has-[[data-draft-stacked]]:h-full has-[[data-draft-stacked]]:min-h-0 has-[[data-draft-stacked]]:justify-start">
            {emptyState}
          </div>
        </div>
      );
    }
    return (
      <div className="page-gutters flex h-full items-center justify-center [--side-gutter:--spacing(4)]">
        <p className="text-sm text-muted-foreground/30">
          Send a message to start the conversation.
        </p>
      </div>
    );
  }

  return (
    <TooltipProvider delay={CHAT_TOOLTIP_DELAY_MS}>
      <TimelineRowCtx value={sharedState}>
        <TimelineAgentLabelCtx value={resolveAgentLabel}>
          <TimelineRowActivityCtx value={activityState}>
            <TimelineTurnAgentsCtx value={turnAgents}>
              <div className="relative h-full" data-chat-timeline="">
                <div ref={timelineContainerRef} className="relative h-full">
                  <LegendList<MessagesTimelineRow>
                    key={routeThreadKey}
                    ref={assignLegendListRef}
                    data={rows}
                    keyExtractor={keyExtractor}
                    renderItem={renderItem}
                    recycleItems
                    getItemType={getTimelineItemType}
                    estimatedItemSize={90}
                    getEstimatedItemSize={getEstimatedItemSize}
                    drawDistance={TIMELINE_DRAW_DISTANCE_PX}
                    initialScrollAtEnd={searchTargetRowIndex < 0 && !opensAtAnchor}
                    {...(searchTargetRowIndex >= 0
                      ? { initialScrollIndex: { index: searchTargetRowIndex, viewPosition: 0.35 } }
                      : openingAnchor !== null
                        ? {
                            initialScrollIndex: {
                              index: openingAnchor.index,
                              viewOffset: -openingAnchor.offsetPx,
                            },
                          }
                        : {})}
                    maintainScrollAtEnd={
                      searchTargetRowIndex < 0 &&
                      ((autoStickToBottom && !listHeld) || stickToBottomRequestPending)
                        ? MAINTAIN_SCROLL_AT_END
                        : false
                    }
                    maintainScrollAtEndThreshold={TIMELINE_MAINTAIN_END_THRESHOLD_RATIO}
                    // Anchoring and bottom-following both adjust for streamed line wraps.
                    // Use anchoring only while reading above the tail to avoid overshoot.
                    maintainVisibleContentPosition={
                      !autoStickToBottom && !stickToBottomRequestPending ? readingPosition : false
                    }
                    onScroll={handleScroll}
                    {...(onVisibleTurnIdsChange
                      ? { onViewableItemsChanged: handleViewableItemsChanged }
                      : {})}
                    onWheelCapture={handleWheelCapture}
                    onPointerDownCapture={handlePointerDownCapture}
                    onTouchStartCapture={handleTouchStartCapture}
                    onTouchMoveCapture={handleTouchMoveCapture}
                    onTouchEndCapture={handleTouchEndCapture}
                    onTouchCancelCapture={handleTouchEndCapture}
                    onKeyDownCapture={handleKeyDownCapture}
                    onClickCapture={handleClickCapture}
                    data-chat-messages-list="true"
                    className="page-gutters h-full overflow-x-hidden overscroll-y-contain [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)] [scrollbar-gutter:stable_both-edges]"
                    ListHeaderComponent={TIMELINE_LIST_HEADER}
                    ListFooterComponent={listFooter}
                  />
                  {/* Dissolve rows into the background at the viewport's bottom edge so
              scrolled-under content fades out instead of hard-clipping right
              above the composer. */}
                  <div
                    aria-hidden="true"
                    className="glass-fade pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-linear-to-t from-background to-transparent"
                  />
                  {onAddTranscriptHighlightContext ? (
                    <TranscriptSelectionLayer
                      containerRef={timelineContainerRef}
                      onAddHighlight={onAddTranscriptHighlightContext}
                    />
                  ) : null}
                </div>
                {/* index.css moves it aside for the scroll-to-bottom button. */}
                <div className="pointer-events-none absolute inset-x-0 bottom-2 z-30 flex justify-center py-1.5">
                  <ShowLessButton
                    containerRef={timelineContainerRef}
                    getScroller={getTimelineScroller}
                    sections={openSections}
                    onScrollToFold={onScrollToFold}
                    onCloseSection={onCloseSection}
                  />
                </div>
                {/* Beside the list rather than in it: the bar's own keys and its count
              changing are not the transcript's. */}
                <ChatFind
                  rows={rows}
                  findRows={findRows}
                  rowContext={findRowContext}
                  listRef={listRef}
                  containerRef={timelineContainerRef}
                  onOpenRow={onFindOpenRow}
                  onOpenSideExchange={onFindOpenSideExchange}
                  onOpenFeedNote={openFeedNote}
                  onStopFollowing={onFindStopFollowing}
                />
              </div>
            </TimelineTurnAgentsCtx>
          </TimelineRowActivityCtx>
        </TimelineAgentLabelCtx>
      </TimelineRowCtx>
    </TooltipProvider>
  );
});

/**
 * What a chat whose detail has not landed shows in place of its messages:
 * the outline of a conversation while its connection is up, and while it is
 * down (the connection notices say why) that it loads once the connection is
 * back, so it never claims to be loading forever. Held back a beat so a fast
 * load never flashes it.
 */
function PendingThreadDetailState(props: { savedEnvironmentConnected: boolean | undefined }) {
  const appConnection = useWsConnectionStatus();
  const connected = props.savedEnvironmentConnected ?? appConnection.phase === "connected";
  const reveal = useLoadingReveal();
  if (!connected) {
    return (
      <div className="page-gutters flex h-full items-center justify-center [--side-gutter:--spacing(4)]">
        <p className="loading-reveal text-center text-sm text-muted-foreground" role="status">
          This conversation loads when the connection is back.
        </p>
      </div>
    );
  }
  return <ConversationSkeleton className="loading-reveal" style={reveal} />;
}

function getTimelineItemType(row: MessagesTimelineRow) {
  return row.kind === "message" ? row.message.role : row.kind;
}

function keyExtractor(item: MessagesTimelineRow) {
  return item.id;
}

// ---------------------------------------------------------------------------
// TimelineRowContent — the actual row component
// ---------------------------------------------------------------------------

const LazyScheduleCallRecordLine = lazy(() => import("./ScheduleCallRecordLine"));
type TimelineRow = MessagesTimelineRow;
type TimelineImagePreviewItem = {
  id: string;
  name: string;
  previewUrl?: string;
  /** Set instead of `previewUrl` when the provider only named the file; the
   *  grid loads it over the workspace RPC. */
  path?: string;
  /** Set instead of `previewUrl` when the server keeps the picture as a file. */
  stored?: StoredPictureRef;
};

/**
 * Room below a row. A note sits right on top of its steps. The agent's work
 * and the panels of what it made (isAnswerPanel) leave half a gap and the row
 * after it adds the other half. Your messages keep a full gap.
 */
function rowBottomPadding(row: TimelineRow): string {
  if (row.kind === "review-arrival") return "";
  switch (row.kind) {
    case "message":
      if (row.message.role !== "assistant") {
        // Your side question's link or note sits 6px under the bubble.
        if (row.noteBelow) return "pb-1.5";
        // An agent's side question has its reply's row right under it.
        if (row.message.fromAgent !== undefined && row.message.sideTurnId !== undefined) return "";
        // A question one agent asks another inside its own stretch keeps its
        // answer close under it.
        return row.message.fromAgent !== undefined && row.agentLine?.placement === "through"
          ? "pb-1"
          : "pb-4";
      }
      return hasAnswerFooter(row) ? "pb-2" : "pb-1";
    case "feed":
      // The words' own margin, unless a list is open under them.
      return "";
    case "feed-update":
      return "pb-[9px]";
    case "side-status":
    case "work":
    case "subagent-result":
    case "workflow-run":
    case "mcp-app":
    case "working":
    case "page":
    case "proposed-plan":
    case "command-request":
      return "pb-2";
    default:
      return "pb-4";
  }
}

/**
 * Where a row's piece of its agent's line starts and bends, measured from the
 * row's top: the line leaves from under the logo in the row's author line, and
 * bends into the row's first line of text. Each follows the row's own top
 * padding (pt-2 for padTop, then its section's).
 */
function agentLineOffsets(row: TimelineRow): CSSProperties {
  const padTop = row.padTop ? 8 : 0;
  // The section's top padding, then the middle of its first line.
  const [sectionTop, firstLine] =
    row.kind === "working"
      ? [4, 8]
      : row.kind === "side-status"
        ? row.state === "failed" || row.state === "stopped"
          ? [0, 8]
          : [4, 8]
        : row.kind === "message"
          ? [row.divided ? 10 : 2, 13]
          : row.kind === "subagent-result"
            ? // The block's middle, where its face sits.
              [0, 23]
            : row.kind === "page"
              ? // Borderless HTML starts near the top; paneled Markdown/theme align on their title.
                [0, agentPageHookMiddlePx(row.page)]
              : row.kind === "command-request"
                ? [0, commandRequestTitleMiddlePx(row.request)]
                : row.kind === "mcp-app"
                  ? [0, MCP_APP_TITLE_MIDDLE_PX]
                  : row.kind === "proposed-plan"
                    ? [0, PLAN_TITLE_MIDDLE_PX]
                    : [2, 10];
  return {
    // Below the logo: the author line's 16px, less the logo's 1px inset.
    ["--agent-line-top" as string]: `${padTop + sectionTop + 18}px`,
    // The bend's 7px box ends on the first line's middle.
    ["--agent-hook-top" as string]: `${padTop + sectionTop + firstLine - 6}px`,
  };
}

const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const ctx = use(TimelineRowCtx);
  const messageId = renderedMessageId(row);
  const isActiveSearchTarget = messageId === ctx.activeSearchTargetMessageId;
  const agentLine = row.agentLine;
  return (
    <div
      // A row whose section renders nothing (e.g. an all-anchor work group
      // with no resolvable tracker) must not leave a phantom padded gap.
      // Every row keeps the lane at the left, where agents' logos and lines
      // are drawn (index.css, [data-agent-line]); a row set in under a side
      // question keeps a second lane for its answering agent's own line.
      className={cn(
        rowBottomPadding(row),
        row.padTop && "pt-2",
        agentLine?.nested
          ? (row.kind === "work" || row.kind === "message") && row.sideDetail
            ? "pl-14"
            : "pl-10"
          : "pl-5",
        "[&:not(:has(*))]:p-0",
        isActiveSearchTarget && "thread-search-target-pulse",
      )}
      data-review-detail={
        (row.kind === "work" || row.kind === "message") && row.sideDetail ? "" : undefined
      }
      data-agent-line={agentLine?.placement}
      data-agent-nested-line={agentLine?.nested ?? undefined}
      style={agentLine ? agentLineOffsets(row) : undefined}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-message-id={messageId}
      data-message-role={row.kind === "message" ? row.message.role : undefined}
      data-thread-search-target={isActiveSearchTarget ? "true" : undefined}
    >
      {row.kind === "work" ? (
        row.feedTail ? (
          <FeedTail row={row} />
        ) : (
          <WorkGroupSection row={row} />
        )
      ) : null}
      {row.kind === "feed" ? <FeedTimelineRow row={row} /> : null}
      {row.kind === "feed-update" ? <FeedUpdateTimelineRow row={row} /> : null}
      {row.kind === "message" && row.divided ? (
        <div className="mx-1 mb-[7px] border-t border-border" />
      ) : null}
      {row.kind === "message" ? <MessageTimelineRow row={row} /> : null}
      {row.kind === "fork-context" ? <ForkContextTimelineRow row={row} /> : null}
      {row.kind === "moved-in" ? <MovedInTimelineRow row={row} /> : null}
      {row.kind === "proposed-plan" ? <ProposedPlanTimelineRow row={row} /> : null}
      {row.kind === "page" ? <PageTimelineRow row={row} /> : null}
      {row.kind === "command-request" ? <CommandRequestTimelineRow row={row} /> : null}
      {row.kind === "subagent-result" ? <SubagentReceiptTimelineRow row={row} /> : null}
      {row.kind === "workflow-run" ? <WorkflowRunTimelineRow row={row} /> : null}
      {row.kind === "mcp-app" ? <McpAppTimelineRow row={row} /> : null}
      {row.kind === "working" ? <WorkingTimelineRow row={row} /> : null}
      {row.kind === "check-back" ? <CheckBackTimelineRow row={row} /> : null}
      {row.kind === "note-suggestion" ? <NoteSuggestionTimelineRow row={row} /> : null}
      {row.kind === "review-arrival" ? <ReviewArrival row={row} /> : null}
      {row.kind === "review-group" ? <ReviewGroupTimelineRow row={row} /> : null}
      {row.kind === "side-status" ? <SideStatusTimelineRow row={row} /> : null}
    </div>
  );
});

function MessageTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  switch (timelineMessageView(row.message, ctx.sideAnswerRequests)) {
    case "assistant":
      return <AssistantTimelineRow row={row} />;
    case "thread-message":
      return row.message.fromThread !== undefined ? (
        <ThreadMessageTimelineRow row={row} origin={row.message.fromThread} />
      ) : null;
    case "outside-message":
      return row.message.fromOutside !== undefined ? (
        <OutsideAgentMessageTimelineRow row={row} origin={row.message.fromOutside} />
      ) : null;
    case "threadlines-message":
      return <ThreadlinesMessageTimelineRow row={row} />;
    case "restart":
      return <RestartTimelineRow row={row} />;
    case "user":
      return <UserTimelineRow row={row} />;
    case "invite":
      return <InviteMessageTimelineRow row={row} />;
    case "side-answer-reply":
      return <SideAnswerReplyTimelineRow row={row} />;
    case "agent-message":
      return <AgentMessageTimelineRow row={row} />;
    case null:
      return null;
  }
}

function ForkContextTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "fork-context" }> }) {
  const ctx = use(TimelineRowCtx);
  const payload = row.forkContext.payload;
  const isNativeFork = row.forkContext.seedMode === "provider-native";
  const sourceRole = payload.sourceMessageRole === "assistant" ? "assistant" : "user";
  const contextCounts = [
    `${payload.includedMessageCount} message${payload.includedMessageCount === 1 ? "" : "s"}`,
    payload.includedToolSummaryCount > 0
      ? `${payload.includedToolSummaryCount} tool summar${
          payload.includedToolSummaryCount === 1 ? "y" : "ies"
        }`
      : null,
    payload.includedAttachmentCount > 0
      ? `${payload.includedAttachmentCount} image${payload.includedAttachmentCount === 1 ? "" : "s"}`
      : null,
  ].filter((part): part is string => part !== null);
  const attachmentNames = payload.attachments.map((attachment) => attachment.name).join(", ");

  return (
    <div className="mx-auto max-w-4xl px-1">
      <div className="surface-group px-3.5 py-3 text-sm">
        <div className="flex min-w-0 items-start gap-2.5">
          <SplitIcon className="mt-0.5 size-4 shrink-0 rotate-90 text-muted-foreground/70" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <p className="font-medium text-foreground/90">Fork context</p>
              <p className="text-xs text-muted-foreground/60">
                {ctx.formatTimestamp(payload.createdAt)}
              </p>
            </div>
            <p className="mt-1 text-xs text-muted-foreground/75">
              {isNativeFork
                ? "Current files were used. Full conversation history carried over (native provider fork)."
                : `Current files were used. Context carried over: ${contextCounts.join(", ") || "none"}.`}
            </p>
            <div className="mt-2 rounded-lg border border-group-divider px-3 py-2">
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/55">
                Source {sourceRole} message
              </p>
              <p className="line-clamp-3 text-xs text-muted-foreground/85">
                {(payload.sourceMessageRole === "user"
                  ? deriveDisplayedUserMessageState(payload.sourceMessageText, {
                      hasAttachments:
                        payload.includedAttachmentCount > 0 ||
                        isAttachmentOnlyBootstrapPrompt(payload.sourceMessageText),
                    }).visibleText
                  : payload.sourceMessageText) || "No text in the source message."}
              </p>
            </div>
            {attachmentNames || payload.omittedAttachmentCount > 0 ? (
              <p className="mt-2 text-xs text-muted-foreground/70">
                {attachmentNames ? `Images: ${attachmentNames}.` : null}
                {payload.omittedAttachmentCount > 0
                  ? ` ${payload.omittedAttachmentCount} image${
                      payload.omittedAttachmentCount === 1 ? " was" : "s were"
                    } omitted.`
                  : null}
              </p>
            ) : null}
            {isNativeFork ? null : (
              <details className="mt-2 group/fork-context">
                <summary className="cursor-pointer select-none text-xs text-muted-foreground/75 transition-colors hover:text-foreground">
                  Carried context
                </summary>
                <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-border/60 bg-background/55 p-3 text-[11px] leading-relaxed text-muted-foreground/85">
                  {payload.contextText}
                </pre>
              </details>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Where a thread that moved here from another computer starts being this
 * computer's: a quiet rule across the conversation with one line in it,
 * saying whether its agent kept its memory or got a summary. Under it, what
 * came along ("Its goal · 2 queued messages"), then each thing that didn't,
 * with why. The history above came with the move, and revert stops at this
 * line. A carried session that couldn't be resumed here gets a line of its
 * own, later.
 */
function MovedInTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "moved-in" }> }) {
  const ctx = use(TimelineRowCtx);
  const { movedIn } = row;
  const fellBack = movedIn.agentGot === "fell_back";
  const brought = movedInBroughtLine(movedIn.brought);
  return (
    <div className="mx-auto max-w-4xl px-1">
      <div
        className="flex min-w-0 items-center gap-3 text-xs leading-[18px] text-muted-foreground"
        data-testid={fellBack ? "native-session-fell-back" : "moved-in-boundary"}
      >
        <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-border" />
        <span className="flex min-w-0 items-center gap-1.5">
          <MonitorDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            {fellBack ? (
              "Couldn't resume the agent's session here, so it got a summary instead."
            ) : (
              <>
                Moved here from {movedIn.fromLabel}{" "}
                {movedIn.agentGot === "memory"
                  ? "with its agent's memory"
                  : "with a summary of the conversation"}{" "}
                · {formatDateAndTime(movedIn.movedAt, ctx.timestampFormat)}
              </>
            )}
          </span>
        </span>
        <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-border" />
      </div>
      {brought !== null || movedIn.left.length > 0 ? (
        <div className="mt-0.5 px-6 text-center text-xs leading-[18px] text-muted-foreground">
          {brought !== null ? <p data-testid="moved-in-brought">{brought}</p> : null}
          {movedIn.left.map((sentence) => (
            <p key={sentence} data-testid="moved-in-left">
              {sentence}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Where Threadlines restarted under the agent: a quiet rule across the
 * conversation that says when the work was picked back up, or why it wasn't.
 * It opens to the message Threadlines sent the agent, and keeps as the reader
 * left it (agentMessageFolds.ts). Find and a jump from search open it too.
 */
function RestartTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  const opened = useAgentMessageOpened(ctx.routeThreadKey, row.id);
  const failed = ctx.failedTurnRetry?.messageId === message.id;
  return (
    <div
      className="mx-auto max-w-4xl px-1"
      data-restart-line=""
      data-open-fold={opened ? "header" : undefined}
    >
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          aria-expanded={opened}
          data-scroll-anchor-ignore
          // All of the message is counted (chatFindRows): a match in it opens it.
          data-chat-find-folded={opened ? undefined : ""}
          className="relative flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-sm text-xs leading-[18px] text-muted-foreground transition-colors outline-none focus-ring hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3"
          onClick={() => setAgentMessageOpened(ctx.routeThreadKey, row.id, !opened)}
        >
          <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-border" />
          {/* The icons sit in the text, so they stay beside it when a phone wraps it. */}
          <span className="min-w-0 text-center text-balance">
            <RotateCwIcon aria-hidden="true" className="mr-1.5 inline size-3.5 align-[-2.5px]" />
            <span data-chat-find-ignore="">
              {restartLine(
                message,
                formatShortTimestamp(message.createdAt, ctx.timestampFormat),
                failed,
              )}
            </span>
            <ChevronRightIcon
              aria-hidden="true"
              className={cn(
                "ml-1.5 inline size-3 align-[-2px] transition-transform",
                opened && "rotate-90",
              )}
            />
          </span>
          <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-border" />
        </button>
        {failed ? <RetryUserMessageButton /> : null}
      </div>
      {opened ? (
        <div className="mt-2" data-restart-message="">
          <ChatCaption>
            <span className="min-w-0 truncate">
              {message.notSent ? "Not sent to the agent" : "Message to the agent"}
            </span>
            <CaptionSeparator />
            <span className="shrink-0">
              {formatDateAndTime(message.createdAt, ctx.timestampFormat)}
            </span>
          </ChatCaption>
          <div className="border-l border-border pl-3">
            <div data-chat-find-body="">
              <ChatMarkdown
                text={message.text}
                cwd={ctx.markdownCwd}
                environmentId={ctx.activeThreadEnvironmentId}
                skills={ctx.skills}
                searchHighlightQuery={
                  ctx.activeSearchTargetMessageId === message.id ? ctx.searchTargetQuery : undefined
                }
                className="text-muted-foreground"
              />
            </div>
            <div className="mt-1.5 -ml-1.5 flex items-center gap-1.5">
              <MessageCopyButton
                text={message.text}
                ariaLabel="Copy message"
                className="text-muted-foreground hover:text-foreground"
              />
              <ContinueInNewThreadButton messageId={message.id} />
              {typeof row.revertTurnCount === "number" ? (
                <RevertUserMessageButton messageId={message.id} />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const EMPTY_IMAGE_PREVIEW_ITEMS: ReadonlyArray<TimelineImagePreviewItem> = [];

/**
 * Message attachments carry HTTP preview URLs against the environment's base
 * URL. A saved environment's route is cross-origin and authenticated over its
 * WebSocket, which the browser cannot attach to an `<img>` request, so swap
 * those previews for data URLs fetched over the RPC channel. Locally-echoed
 * blob/data previews (composer handoff) pass through untouched. Only chat
 * attachments belong here: work entry images may carry foreign http URLs that
 * are not stored attachments.
 */
function useResolvedAttachmentPreviews(
  images: ReadonlyArray<TimelineImagePreviewItem>,
): ReadonlyArray<TimelineImagePreviewItem> {
  const ctx = use(TimelineRowCtx);
  const environmentId = ctx.activeThreadEnvironmentId;
  const rpcImages =
    images.length > 0 && environmentRequiresRpcAssetTransport(environmentId)
      ? images.filter((image) => image.previewUrl && /^https?:/i.test(image.previewUrl))
      : EMPTY_IMAGE_PREVIEW_ITEMS;
  const previewQueries = useQueries({
    queries: rpcImages.map((image) =>
      chatAttachmentPreviewQueryOptions({ environmentId, attachmentId: image.id }),
    ),
  });
  if (rpcImages.length === 0) {
    return images;
  }

  const dataUrlById = new Map<string, string | undefined>();
  rpcImages.forEach((image, index) => {
    dataUrlById.set(image.id, previewQueries[index]?.data);
  });
  return images.map((image) => {
    if (!dataUrlById.has(image.id)) {
      return image;
    }
    const dataUrl = dataUrlById.get(image.id);
    // While the RPC fetch is pending (or failed), drop the unreachable HTTP
    // URL so the grid shows its name placeholder instead of a broken image.
    return dataUrl ? { ...image, previewUrl: dataUrl } : { id: image.id, name: image.name };
  });
}

function TimelineFileAttachmentChips(props: {
  attachments: ReadonlyArray<ChatAttachment>;
  className?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const files = props.attachments.filter((attachment) => attachment.type === "file");
  if (files.length === 0) {
    return null;
  }
  const environmentId = ctx.activeThreadEnvironmentId;
  return (
    <div className={cn("flex flex-wrap gap-1.5", props.className)}>
      {files.map((file) => {
        const kind = file.kind;
        // Nothing to preview for any other file: the agent opens it from disk.
        if (kind === "other") {
          return (
            <span
              key={file.id}
              title={file.name}
              className="inline-flex max-w-[260px] items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-1 text-xs text-muted-foreground"
            >
              <FileIcon className="size-3.5 shrink-0" />
              <span className="truncate">{file.name}</span>
            </span>
          );
        }
        return (
          <button
            key={file.id}
            type="button"
            title={file.name}
            aria-label={`Preview ${file.name}`}
            className="inline-flex max-w-[260px] cursor-zoom-in items-center gap-1.5 rounded-md border border-border/80 bg-background/70 px-2 py-1 text-xs text-muted-foreground hover:text-foreground/80"
            onClick={() =>
              ctx.onPreviewFile({
                name: file.name,
                kind,
                loadBlob: () => loadChatAttachmentBlob({ environmentId, attachmentId: file.id }),
              })
            }
          >
            <FileTextIcon className="size-3.5 shrink-0" />
            <span className="truncate">{file.name}</span>
          </button>
        );
      })}
    </div>
  );
}

function UserTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  if (isCommandOutputMessage(row.message.id)) {
    return <CommandOutputTimelineRow row={row} />;
  }
  if (isSecretAnswerMessage(row.message.id)) {
    return <SecretAnswerTimelineRow row={row} />;
  }
  return <UserMessageTimelineRow row={row} />;
}

/**
 * How an agent's request for a key ended, sent to it as your message: a quiet
 * row ("You saved STRIPE_SECRET_KEY to .env.local"), not a bubble.
 */
function SecretAnswerTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const canRetryFailedTurn = ctx.failedTurnRetry?.messageId === row.message.id;
  const answer = (
    <SecretAnswerRow
      messageId={row.message.id}
      messageText={row.message.text}
      environmentId={ctx.activeThreadEnvironmentId}
      threadId={ctx.activeThreadId}
      timestampFormat={ctx.timestampFormat}
    />
  );
  if (!canRetryFailedTurn) {
    return answer;
  }
  return (
    <div className="flex items-center justify-end gap-2">
      <RetryUserMessageButton />
      {answer}
    </div>
  );
}

/**
 * The output of a suggested command, sent to its agent as your message: one
 * line in your bubble, the full text a click away.
 */
function CommandOutputTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const canRevertAgentWork = typeof row.revertTurnCount === "number";
  const canRetryFailedTurn = ctx.failedTurnRetry?.messageId === row.message.id;
  return (
    <div className="flex flex-col items-end">
      <div className="flex w-full justify-end">
        <div className="group relative max-w-[80%] min-w-0 rounded-4xl bg-secondary px-3.5 py-2.5">
          <CommandOutputMessage
            messageId={row.message.id}
            text={row.message.text}
            renderText={(text) => (
              <ChatMarkdown
                text={text}
                cwd={ctx.markdownCwd}
                environmentId={ctx.activeThreadEnvironmentId}
                threadId={ctx.activeThreadId ?? undefined}
              />
            )}
            footer={
              <div className="flex flex-wrap items-center justify-end gap-x-1.5">
                <div className={USER_MESSAGE_ACTIONS_CLASS}>
                  <MessageCopyButton
                    text={row.message.text}
                    className="text-muted-foreground hover:text-foreground"
                  />
                  {canRevertAgentWork && <RevertUserMessageButton messageId={row.message.id} />}
                </div>
                {canRetryFailedTurn && <RetryUserMessageButton />}
                <p className={USER_MESSAGE_TIME_CLASS}>
                  <MessageTimestamp createdAt={row.message.createdAt} />
                </p>
              </div>
            }
          />
        </div>
      </div>
    </div>
  );
}

/**
 * A run's first message folds and opens the way a message agents send each
 * other does (agentMessageFolds.ts): kept per thread and row, opened by find
 * in chat and by a jump from search. The control pressed goes away either
 * way, so focus moves to what replaced it: the message's start, or the line
 * that opens it again.
 */
function useRunMessageFold(rowId: string, foldable: boolean) {
  const ctx = use(TimelineRowCtx);
  const threadKey = ctx.routeThreadKey;
  const opened = useAgentMessageOpened(threadKey, rowId);
  const folded = foldable && !opened;
  const focusAfterToggleRef = useRef<"message" | "fold" | null>(null);
  const foldRef = useRef<HTMLButtonElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  // After the toggle's render (no dependencies: it waits on the ref, not a value).
  useLayoutEffect(() => {
    const target = focusAfterToggleRef.current;
    if (target === null) return;
    focusAfterToggleRef.current = null;
    const element = target === "message" ? messageRef.current : foldRef.current;
    element?.focus({ preventScroll: true });
  });
  const setOpened = useCallback(
    (next: boolean) => {
      focusAfterToggleRef.current = next ? "message" : "fold";
      setAgentMessageOpened(threadKey, rowId, next);
    },
    [rowId, threadKey],
  );
  return { folded, setOpened, foldRef, messageRef };
}

/**
 * A message's actions (copy, branch, revert): plain until the message, its
 * `group`, is hovered. A touch screen has no hover, so there they always show;
 * hidden, they would still take taps the user can't see.
 */
const MESSAGE_ACTIONS_REVEAL_CLASS =
  "opacity-0 transition-opacity duration-200 focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100";

/** The actions under the user's own message. */
const USER_MESSAGE_ACTIONS_CLASS = `flex items-center gap-1.5 ${MESSAGE_ACTIONS_REVEAL_CLASS}`;

/** Copy, at the end of the line that names who wrote an agent's message. */
const AGENT_MESSAGE_COPY_CLASS = `ml-auto ${MESSAGE_ACTIONS_REVEAL_CLASS}`;

/**
 * The actions under an answer (AssistantTurnFooter), shown the same way for
 * the answer's own group. Branch also takes no clicks while it is hidden.
 */
const ANSWER_ACTION_REVEAL_CLASS =
  "opacity-0 transition-opacity duration-200 group-hover/assistant-message:opacity-100 group-focus-within/assistant-message:opacity-100 pointer-coarse:opacity-100";
const ANSWER_BRANCH_CLASS = `pointer-events-none group-hover/assistant-message:pointer-events-auto group-focus-within/assistant-message:pointer-events-auto pointer-coarse:pointer-events-auto ${ANSWER_ACTION_REVEAL_CLASS}`;
const ANSWER_COPY_CLASS = `flex items-center ${ANSWER_ACTION_REVEAL_CLASS}`;

/**
 * The time under the user's own message, after its actions. Positioned so it
 * sits above the last action's touch target (Button's 44px `after:`, wider
 * than the button), and a tap on the time or the device glyph stays there.
 */
const USER_MESSAGE_TIME_CLASS =
  "relative flex flex-wrap items-center justify-end gap-x-1 text-right text-xs tracking-tight tabular-nums text-muted-foreground";

function MessageTimestamp({ createdAt }: { createdAt: string }) {
  const ctx = use(TimelineRowCtx);
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={CHAT_TOOLTIP_DELAY_MS}
        className="cursor-pointer text-balance [text-align:inherit] hover:text-foreground focus-ring"
      >
        <time dateTime={createdAt}>{ctx.formatTimestamp(createdAt)}</time>
      </PopoverTrigger>
      <PopoverPopup side="top" tooltipStyle>
        <FullMessageTimestamp createdAt={createdAt} />
      </PopoverPopup>
    </Popover>
  );
}

function FullMessageTimestamp({ createdAt }: { createdAt: string }) {
  const { timestampFormat } = use(TimelineRowCtx);
  return new Date(createdAt).toLocaleString(undefined, {
    dateStyle: "full",
    timeStyle: "medium",
    hour12: uses12HourClock(timestampFormat),
  });
}

/**
 * Beside the time on a message the user sent from a phone or a tablet, the
 * device it came from (see MessageSentFrom). Computers show nothing: they are
 * where most messages come from.
 */
function MessageSentFromGlyph({ sentFrom }: { sentFrom: MessageSentFrom | undefined }) {
  if (sentFrom === undefined || sentFrom.kind === "computer") {
    return null;
  }
  const label = `Sent from ${sentFrom.name ?? (sentFrom.kind === "phone" ? "a phone" : "a tablet")}`;
  const Icon = sentFrom.kind === "phone" ? SmartphoneIcon : TabletIcon;
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex">
      <Icon aria-hidden className="size-3" />
    </span>
  );
}

/**
 * Why Threadlines sent a message the user didn't type (OrchestrationMessage.trigger).
 * A restart's has a line of its own instead (RestartTimelineRow).
 */
const MESSAGE_TRIGGER_LABELS: Record<Exclude<MessageTrigger, "serverRestart">, string> = {
  usageLimitReset: "Sent at reset",
  // To another account, or to another agent.
  accountSwitch: "Sent when you switched",
  verificationRetry: "Automatic verification retry",
};

function MessageTriggerLabel({ message }: { message: ChatMessage }) {
  const { trigger, notSent } = message;
  if (notSent) {
    if (trigger === undefined) return null;
    // A switch with a reset fallback may have failed during preparation.
    const skipped = message.agentModels?.primary?.resetAfterSwitch !== undefined;
    return <span>{skipped ? "Automatic switch skipped" : "Not sent: you wrote first"} ·</span>;
  }
  const primary = message.agentModels?.primary;
  if (primary?.automaticSwitchFrom !== undefined) {
    // Preparation can still fail. Report the choice without claiming the turn ran.
    // A backup can be another login of the same provider, with a history of its own.
    const switched =
      primary.automaticSwitchFromModel === undefined
        ? "Automatic account switch"
        : "Automatic switch to a backup";
    return <span>{switched} ·</span>;
  }
  if (trigger === undefined || trigger === "serverRestart") return null;
  return <span>{MESSAGE_TRIGGER_LABELS[trigger]} ·</span>;
}

function UserMessageTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const messageAttachments = row.message.attachments ?? [];
  const userImages = useResolvedAttachmentPreviews(
    messageAttachments.filter((attachment) => attachment.type === "image"),
  );
  // A scheduled task's run started the thread with this message: it folds
  // to the line naming the task, kept as the reader left it.
  const runMessage = ctx.runMessage?.messageId === row.message.id ? ctx.runMessage : null;
  const {
    folded: runFolded,
    setOpened: setRunOpened,
    foldRef: runFoldRef,
    messageRef: runMessageRef,
  } = useRunMessageFold(row.id, runMessage !== null);
  // An answer to an agent's questions shows them over it; the message's own
  // text is only what the user wrote in the chat instead of choosing.
  const reply = row.message.questionReply;
  const replyOpened = useAgentMessageOpened(ctx.routeThreadKey, row.id);
  const displayedUserMessage = deriveDisplayedUserMessageState(
    reply ? (reply.chatReply ?? "") : row.message.text,
    { hasAttachments: messageAttachments.length > 0 },
  );
  const copyText = reply ? questionReplyText(reply) : displayedUserMessage.copyText;
  const threadRef = useMemo(
    () =>
      ctx.activeThreadId === null
        ? null
        : { environmentId: ctx.activeThreadEnvironmentId, threadId: ctx.activeThreadId },
    [ctx.activeThreadEnvironmentId, ctx.activeThreadId],
  );
  const terminalContexts = displayedUserMessage.contexts;
  const transcriptHighlights = displayedUserMessage.transcriptHighlights;
  const pickedElements = displayedUserMessage.pickedElements.map((context, index) => ({
    // Stable enough to key a chip and name a reveal request: the blocks in a
    // sent message no longer move.
    id: `${row.message.id}:element:${index}`,
    createdAt: row.message.createdAt,
    context,
  }));
  const drawings = displayedUserMessage.drawings.map((entry, index) => ({
    id: `${row.message.id}:drawing:${index}`,
    entry,
  }));
  const canRevertAgentWork = typeof row.revertTurnCount === "number";
  const canRetryFailedTurn = ctx.failedTurnRetry?.messageId === row.message.id;

  if (runMessage !== null && runFolded && ctx.searchTargetMessageId !== row.message.id) {
    return (
      <div className="flex flex-col items-end">
        <div className="flex w-full justify-end">
          <div className="relative max-w-[80%] min-w-0 rounded-4xl bg-secondary px-3.5 py-2.5">
            <button
              ref={runFoldRef}
              type="button"
              aria-expanded={false}
              data-scroll-anchor-ignore
              // All of the message is counted (chatFindRows): a match in it opens it.
              data-chat-find-folded=""
              data-run-message-fold=""
              className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-sm leading-relaxed text-muted-foreground transition-colors hover:text-foreground"
              onClick={() => setRunOpened(true)}
            >
              <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
              <ScheduledRunIcon event={runMessage.event} className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate" data-chat-find-ignore="">
                {runMessage.label}
              </span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const onTheSide = row.message.sideTurnId !== undefined;
  const addressee =
    ctx.roomAgents !== null && (row.message.participantId || onTheSide)
      ? messageAgentLabels(ctx.roomAgents, row.message, ctx.agentModelLabeler)?.get(
          roomAgentKey(row.message.participantId),
        )
      : undefined;

  return (
    <div className="flex flex-col items-end">
      {addressee ? (
        <div
          className={cn("mb-1 pr-1 select-none", CHAT_CAPTION_TEXT_CLASS)}
          data-message-addressee=""
          data-chat-caption=""
        >
          to <CaptionAgentName agent={addressee} />
          {onTheSide ? " · on the side" : null}
        </div>
      ) : null}
      <div className="flex w-full justify-end">
        <div
          ref={runMessageRef}
          // A run's message, just opened, takes focus from the line that opened it.
          tabIndex={runMessage !== null ? -1 : undefined}
          data-open-fold={reply && replyOpened ? "footer" : undefined}
          className="group relative max-w-[80%] rounded-4xl bg-secondary px-3.5 py-2.5 outline-none"
        >
          <TimelineFileAttachmentChips attachments={messageAttachments} className="mb-2" />
          <TimelineImagePreviewGrid
            images={userImages}
            sentWith={row.message}
            className="mb-2 max-w-[420px]"
            imageClassName="max-h-[220px] object-cover"
          />
          {row.message.removedPictures ? (
            <div className="mb-2 text-xs text-muted-foreground/70 select-none last:mb-0">
              {row.message.removedPictures === 1
                ? "Picture removed"
                : `${row.message.removedPictures} pictures removed`}
            </div>
          ) : null}
          {reply ? (
            <div className={cn(reply.chatReply !== null && "mb-1.5")}>
              <QuestionReplyItems
                reply={reply}
                opened={replyOpened || !questionReplyOpens(reply)}
                // A message has one body to quote from: a chat reply's own words.
                transcriptMessageId={
                  reply.standIn || reply.chatReply !== null ? undefined : row.message.id
                }
                skills={ctx.skills}
                threadRef={threadRef}
                searchHighlightQuery={
                  ctx.activeSearchTargetMessageId === row.message.id
                    ? ctx.searchTargetQuery
                    : undefined
                }
              />
            </div>
          ) : null}
          <CollapsibleUserMessageBody
            text={visiblePluginMentions(displayedUserMessage.visibleText)}
            terminalContexts={terminalContexts}
            transcriptHighlights={transcriptHighlights}
            pickedElements={pickedElements}
            drawings={drawings}
            transcriptMessage={{
              id: row.message.id,
              role: "user",
            }}
            skills={ctx.skills}
            onFold={runMessage !== null ? () => setRunOpened(false) : undefined}
            forceExpanded={ctx.searchTargetMessageId === row.message.id}
            findOpenRequest={ctx.findOpenRequests.get(row.id) ?? 0}
            searchHighlightQuery={
              ctx.activeSearchTargetMessageId === row.message.id ? ctx.searchTargetQuery : undefined
            }
            footerStart={
              reply && questionReplyOpens(reply) ? (
                <MessageFoldButton
                  expanded={replyOpened}
                  label={
                    reply.items.some((item) => item.choices.length > 0)
                      ? "Show all choices"
                      : reply.items.length > 1
                        ? "Show full questions"
                        : "Show full question"
                  }
                  onToggle={() => setAgentMessageOpened(ctx.routeThreadKey, row.id, !replyOpened)}
                />
              ) : undefined
            }
            footer={
              <>
                <div className="flex items-center gap-1.5">
                  <div className={USER_MESSAGE_ACTIONS_CLASS}>
                    {copyText && (
                      <MessageCopyButton
                        text={copyText}
                        className="text-muted-foreground hover:text-foreground"
                      />
                    )}
                    {(copyText || messageAttachments.length > 0) && reply?.standIn !== true && (
                      <ContinueInNewThreadButton messageId={row.message.id} />
                    )}
                    {canRevertAgentWork && <RevertUserMessageButton messageId={row.message.id} />}
                  </div>
                  {canRetryFailedTurn && <RetryUserMessageButton />}
                </div>
                <p className={USER_MESSAGE_TIME_CLASS}>
                  <MessageTriggerLabel message={row.message} />
                  <MessageSentFromGlyph sentFrom={row.message.sentFrom} />
                  <MessageTimestamp createdAt={row.message.createdAt} />
                </p>
              </>
            }
          />
        </div>
      </div>
    </div>
  );
}

interface AgentMessageFold {
  /** Shows folded until the reader opens it; false for one that shows whole. */
  readonly foldable: boolean;
  readonly folded: boolean;
  /** Its first line of text, or null when it has none to show. */
  readonly preview: string | null;
  readonly setOpened: (opened: boolean) => void;
}

/**
 * How a message agents sent each other draws: folded to its first line until
 * the reader opens it, and kept as they left it (agentMessageFolds.ts). One
 * whose first line is all of it shows whole; one with no line of text to show
 * (only a picture or a diagram) folds under the words that open it. `cwd`
 * reads its file links.
 */
function useAgentMessageFold(
  row: Extract<TimelineRow, { kind: "message" }>,
  cwd: string | undefined,
): AgentMessageFold {
  const ctx = use(TimelineRowCtx);
  const threadKey = ctx.routeThreadKey;
  const rowId = row.id;
  const opened = useAgentMessageOpened(threadKey, rowId);
  const foldable = foldsAgentMessage(row.message.text);
  const preview = foldable ? agentMessagePreview(row.message, cwd, ctx.skills) || null : null;
  const setOpened = useCallback(
    (next: boolean) => setAgentMessageOpened(threadKey, rowId, next),
    [rowId, threadKey],
  );
  return { foldable, folded: foldable && !opened, preview, setOpened };
}

/**
 * The text of a message agents sent each other, drawn as markdown like any
 * answer. Folded, its first line opens it; open, "Show less" folds it again.
 * The control pressed goes away either way, so focus moves to what replaced
 * it: the message's start, or the line that opens it again.
 */
function AgentMessageBody(props: {
  text: string;
  fold: AgentMessageFold;
  cwd: string | undefined;
  /** The thread's computer, which file chips look names up and open files on. */
  environmentId: EnvironmentId | undefined;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  /** The text's color. */
  className: string;
  searchHighlightQuery: string | undefined;
}) {
  const { fold } = props;
  const focusAfterToggleRef = useRef<"message" | "fold" | null>(null);
  const foldRef = useRef<HTMLButtonElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = focusAfterToggleRef.current;
    focusAfterToggleRef.current = null;
    const element =
      target === "message" ? messageRef.current : target === "fold" ? foldRef.current : null;
    element?.focus({ preventScroll: true });
  }, [fold.folded]);
  if (props.text.trim().length === 0) {
    return null;
  }
  if (fold.folded) {
    return (
      <button
        ref={foldRef}
        type="button"
        aria-expanded={false}
        data-scroll-anchor-ignore
        data-agent-message-fold=""
        className="flex w-full min-w-0 cursor-pointer items-center gap-1 text-left text-sm leading-relaxed text-muted-foreground transition-colors hover:text-foreground"
        onClick={() => {
          focusAfterToggleRef.current = "message";
          fold.setOpened(true);
        }}
      >
        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
        {fold.preview === null ? (
          <span className="min-w-0 truncate" data-chat-find-ignore="">
            Show full message
          </span>
        ) : (
          // All of the text is counted (chatFindRows): a match past this line opens it.
          <span className="min-w-0 truncate" data-chat-find-body="" data-chat-find-folded="">
            {fold.preview}
          </span>
        )}
      </button>
    );
  }
  return (
    <div data-open-fold={fold.foldable ? "footer" : undefined}>
      <div ref={messageRef} tabIndex={-1} className="outline-none" data-chat-find-body="">
        <ChatMarkdown
          text={props.text}
          cwd={props.cwd}
          environmentId={props.environmentId}
          skills={props.skills}
          searchHighlightQuery={props.searchHighlightQuery}
          className={props.className}
        />
      </div>
      {fold.foldable ? (
        <div className="mt-1.5 flex items-center" data-user-message-footer="true">
          <MessageFoldButton
            expanded
            onToggle={() => {
              focusAfterToggleRef.current = "fold";
              fold.setOpened(false);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * A message one room agent wrote to another through a room tool: a question,
 * an independent review, a hand-off or a hand-off's reply. Quieter than the
 * user's own messages, and never read as the user speaking.
 */
function AgentMessageTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  // Written in this thread's own checkout.
  const fold = useAgentMessageFold(row, ctx.markdownCwd);
  const description = describeRoomAgentMessage({
    message,
    labels: messageAgentLabels(ctx.roomAgents, message, ctx.agentModelLabeler),
    openStatus: ctx.openAgentRequestByMessageId.get(message.id)?.status ?? null,
  });
  if (description === null) {
    return null;
  }
  const agentLine = row.agentLine;
  // Asked from inside the asking agent's own stretch: its line says who asked.
  const fromOwnStretch =
    agentLine !== undefined && agentLine.agent === message.fromAgent?.participantId;
  if (message.sideTurnId !== undefined) {
    return (
      <SideQuestionStep
        row={row}
        asked={
          fromOwnStretch ? `Asked ${description.to}` : `${description.from} asked ${description.to}`
        }
      />
    );
  }
  // How the request ended, under its text: indented with the text when it
  // is quoted. A side request's ending shows on its reply's row instead.
  const outcome = (quoted: boolean) =>
    description.outcomeNote !== null && message.sideTurnId === undefined ? (
      <p
        className={cn("mt-1 text-xs leading-4 text-muted-foreground", quoted && "pl-3")}
        data-room-request-outcome={message.requestOutcome}
      >
        {description.outcomeNote}
      </p>
    ) : null;
  // A hand-off's reply is the answer right above it: one line says where
  // it went instead of the same words again.
  if (agentLine?.echoesAnswer) {
    return (
      <div
        className="min-w-0 px-1"
        data-room-agent-message="reply-echo"
        title={ctx.formatTimestamp(message.createdAt)}
      >
        <p className="flex min-w-0 items-center gap-1 text-xs leading-5 text-muted-foreground">
          <ReplyIcon aria-hidden className="size-3 shrink-0" />
          <span className="min-w-0 truncate">Sent to {description.to} as its reply</span>
        </p>
        {outcome(false)}
      </div>
    );
  }
  const body = (
    <AgentMessageBody
      text={message.text}
      fold={fold}
      cwd={ctx.markdownCwd}
      environmentId={ctx.activeThreadEnvironmentId}
      skills={ctx.skills}
      // Spoken to another agent, a hand-off reads close to an answer; a
      // question asked on the side reads like the asker's notes.
      className={agentLine?.placement === "single" ? "text-foreground/80" : "text-muted-foreground"}
      searchHighlightQuery={
        ctx.activeSearchTargetMessageId === message.id ? ctx.searchTargetQuery : undefined
      }
    />
  );
  // In a room, a hand-off or a reply is its writer speaking: its logo and
  // name head it, like any stretch of that agent's.
  if (agentLine?.placement === "single") {
    return (
      <div
        className="group min-w-0 px-1 py-0.5"
        data-room-agent-message={message.requestKind ?? "message"}
        title={ctx.formatTimestamp(message.createdAt)}
      >
        <AgentAuthorLine
          agent={agentLine.agent}
          turnId={agentLine.turnId}
          asWritten={agentLine.asWritten}
        >
          <span
            className="min-w-0 truncate text-muted-foreground"
            data-room-agent-message-to=""
            data-chat-caption=""
          >
            to <CaptionAgentName agent={{ name: description.to, entry: description.toEntry }} />
          </span>
          {description.kind ? (
            <>
              <span className="shrink-0 text-muted-foreground/50">·</span>
              <span className="shrink-0 text-muted-foreground">{description.kind}</span>
            </>
          ) : null}
        </AgentAuthorLine>
        {body}
        {outcome(false)}
      </div>
    );
  }
  return (
    <div
      className="group min-w-0 px-1 py-0.5"
      data-room-agent-message={message.requestKind ?? "message"}
      title={ctx.formatTimestamp(message.createdAt)}
    >
      <ChatCaption>
        <span className="min-w-0 truncate">
          {fromOwnStretch ? null : (
            <>
              <CaptionAgentName
                agent={{ name: description.from, entry: description.fromEntry }}
              />{" "}
            </>
          )}
          to <CaptionAgentName agent={{ name: description.to, entry: description.toEntry }} />
        </span>
        {description.kind ? (
          <>
            <CaptionSeparator />
            <span className="shrink-0">{description.kind}</span>
          </>
        ) : null}
        {description.review ? (
          <>
            <CaptionSeparator />
            <RoomReviewTag request={message} timestampFormat={ctx.timestampFormat} />
          </>
        ) : null}
        {message.text.length > 0 && !fold.folded ? (
          <div className={cn(AGENT_MESSAGE_COPY_CLASS, "pl-1.5")}>
            <MessageCopyButton
              text={message.text}
              ariaLabel="Copy message"
              size="icon-xs"
              variant="ghost"
              className="-my-1.5 text-muted-foreground hover:text-foreground"
            />
          </div>
        ) : null}
      </ChatCaption>
      {/* Inside the asker's stretch its line already sets the question off. */}
      {fromOwnStretch ? body : <div className="border-l border-border pl-3">{body}</div>}
      {outcome(!fromOwnStretch)}
    </div>
  );
}

/**
 * An agent's question on the side, as a step in its line: "Asked Opus 5.5",
 * then the question, at most three lines until it is opened. The row for the
 * reply follows right under it. Opened, it stays open across remounts and
 * find opens it for a match (agentMessageFolds.ts).
 */
function SideQuestionStep({
  row,
  asked,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  /** "Asked Opus 5.5", or "Neon asked Opus 5.5" outside the asker's line. */
  asked: string;
}) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  const text = message.text.trim();
  const opened = useAgentMessageOpened(ctx.routeThreadKey, row.id);
  // Kept in state: the text remounts when the step becomes a button.
  const [textElement, setTextElement] = useState<HTMLSpanElement | null>(null);
  // Whether three lines hide part of it, so there is more to open.
  const [clamped, setClamped] = useState(false);
  useLayoutEffect(() => {
    const element = textElement;
    // Measured again for new text, which can fill the same three lines.
    if (!element || opened || text.length === 0) return;
    const measure = () => {
      if (element.isConnected) setClamped(element.scrollHeight > element.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [opened, text, textElement]);
  const opens = opened || clamped;
  const content = (
    <>
      <MessageCircleQuestionMarkIcon aria-hidden className="mt-[3px] size-3.5 shrink-0" />
      <span
        ref={setTextElement}
        className={cn("min-w-0 whitespace-pre-line wrap-anywhere", !opened && "line-clamp-3")}
      >
        <span className="font-medium text-foreground/80">{asked}</span>
        {" · "}
        {/* All of it is counted (chatFindRows): a match it hides opens it. */}
        <span data-chat-find-body="" data-chat-find-folded={!opened && clamped ? "" : undefined}>
          {text}
        </span>
      </span>
    </>
  );
  const stepClass = "flex min-w-0 flex-1 items-start gap-[7px] text-left text-xs leading-5";
  return (
    <div
      className="group flex min-w-0 items-start gap-1 px-1 py-0.5 text-muted-foreground"
      data-room-agent-message="ask"
      data-side-question=""
      data-open-fold={opened ? "header" : undefined}
      title={ctx.formatTimestamp(message.createdAt)}
    >
      {opens ? (
        <button
          type="button"
          aria-expanded={opened}
          data-scroll-anchor-ignore
          className={cn(stepClass, "cursor-pointer transition-colors hover:text-foreground")}
          onClick={() => setAgentMessageOpened(ctx.routeThreadKey, row.id, !opened)}
        >
          {content}
        </button>
      ) : (
        <div className={stepClass}>{content}</div>
      )}
      {text.length > 0 ? (
        <div className={AGENT_MESSAGE_COPY_CLASS}>
          <MessageCopyButton
            text={message.text}
            ariaLabel="Copy question"
            size="icon-xs"
            variant="ghost"
            className="-my-0.5 text-muted-foreground hover:text-foreground"
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * A message another thread's agent wrote (child threads): a request the
 * thread that started this one sent it, or the answer a thread this one
 * started sent back. Its author is that thread, named and one click away,
 * never the user.
 */
function ThreadMessageTimelineRow({
  row,
  origin,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  origin: NonNullable<ChatMessage["fromThread"]>;
}) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  // Written in another thread's checkout: its paths aren't this one's.
  const fold = useAgentMessageFold(row, undefined);
  const source = useThreadMessageSource(ctx.activeThreadEnvironmentId, ctx.activeThreadId, origin);
  const computerLabel = useComputerLabel();
  const isReport = origin.kind === "report";
  // A linked parent is named by this thread's own record. A request from a
  // computer without one can be a lead chat's, on a thread that moved here.
  const unnamed =
    source.computer !== null && !isReport ? "another thread" : unnamedThreadOrigin(origin);
  const threadTitle = source.title ?? capitalize(unnamed);
  const author = origin.crossProject
    ? `${origin.crossProject.senderProjectTitle} / ${threadTitle}`
    : threadTitle;
  const computer = source.computer
    ? computerLabel(source.computer.environmentId, source.computer.lastKnown)
    : "";
  const kindWord = isReport ? "reply" : "request";
  return (
    <div
      className="group min-w-0 px-1 py-0.5"
      data-thread-message={origin.kind}
      title={ctx.formatTimestamp(message.createdAt)}
    >
      <ChatCaption>
        {ctx.onOpenThread && (source.openable || source.linked) ? (
          <button
            type="button"
            className="min-w-0 cursor-pointer truncate font-medium text-foreground underline-offset-2 hover:underline"
            data-thread-message-author={origin.threadId}
            onClick={() =>
              ctx.onOpenThread?.(
                origin.threadId,
                source.computer ? source.computer.environmentId : undefined,
                source.openable ? undefined : "linked",
              )
            }
          >
            {author}
          </button>
        ) : (
          <CaptionName className="min-w-0 truncate" data-thread-message-author={origin.threadId}>
            {author}
          </CaptionName>
        )}
        <CaptionSeparator />
        <span className="min-w-0 truncate" data-thread-message-kind>
          {computer.length > 0 ? `${kindWord} from ${computer}` : kindWord}
        </span>
        {message.text.length > 0 && !fold.folded ? (
          <div className={cn(AGENT_MESSAGE_COPY_CLASS, "pl-1.5")}>
            <MessageCopyButton
              text={message.text}
              ariaLabel="Copy message"
              size="icon-xs"
              variant="ghost"
              className="-my-1.5 text-muted-foreground hover:text-foreground"
            />
          </div>
        ) : null}
      </ChatCaption>
      <div className="border-l border-border pl-3">
        <AgentMessageBody
          text={message.text}
          fold={fold}
          // Another thread's words: its paths are not this thread's files.
          cwd={undefined}
          environmentId={undefined}
          skills={ctx.skills}
          className="text-foreground/80"
          searchHighlightQuery={
            ctx.activeSearchTargetMessageId === message.id ? ctx.searchTargetQuery : undefined
          }
        />
      </div>
      {message.notSent === true ? (
        // A lead chat's pass that never reached the agent; the line in the
        // thread below says why.
        <MessageNotSentNote />
      ) : message.requestOutcome === "cancelled" ? (
        <p
          className="mt-1 pl-3 text-xs leading-4 text-muted-foreground"
          data-thread-message-outcome="cancelled"
        >
          {isReport ? "Not read: its delivery was cancelled first" : "Taken back before it ran"}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A message an agent outside Threadlines sent this thread (its first prompt
 * or a follow-up). Folded like the messages
 * agents send each other, under the agent's name, never read as the user's.
 * The name is the one the agent gave when it signed in.
 */
function OutsideAgentMessageTimelineRow({
  row,
  origin,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  origin: NonNullable<ChatMessage["fromOutside"]>;
}) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  // Sent to this thread's agent, which reads its paths in this checkout.
  const fold = useAgentMessageFold(row, ctx.markdownCwd);
  return (
    <div
      className="group min-w-0 px-1 py-0.5"
      data-outside-agent-message={origin.connectionId}
      title={ctx.formatTimestamp(message.createdAt)}
    >
      <ChatCaption>
        <CaptionName className="min-w-0 truncate" data-outside-agent-message-author="">
          {origin.name}
        </CaptionName>
        <CaptionSeparator />
        <span className="min-w-0 truncate">outside Threadlines</span>
        {message.text.length > 0 && !fold.folded ? (
          <div className={cn(AGENT_MESSAGE_COPY_CLASS, "pl-1.5")}>
            <MessageCopyButton
              text={message.text}
              ariaLabel="Copy message"
              size="icon-xs"
              variant="ghost"
              className="-my-1.5 text-muted-foreground hover:text-foreground"
            />
          </div>
        ) : null}
      </ChatCaption>
      <div className="border-l border-border pl-3">
        <AgentMessageBody
          text={message.text}
          fold={fold}
          cwd={ctx.markdownCwd}
          environmentId={ctx.activeThreadEnvironmentId}
          skills={ctx.skills}
          className="text-foreground/80"
          searchHighlightQuery={
            ctx.activeSearchTargetMessageId === message.id ? ctx.searchTargetQuery : undefined
          }
        />
      </div>
      {/* Refused or taken back before it reached the agent; the line in the
          thread below says why. */}
      {message.notSent === true ? <MessageNotSentNote /> : null}
    </div>
  );
}

/** Under a message another agent sent that never reached this thread's agent. */
function MessageNotSentNote() {
  return (
    <p
      className="mt-1 pl-3 text-xs leading-4 text-muted-foreground"
      data-thread-message-outcome="not-sent"
    >
      Not sent
    </p>
  );
}

/**
 * What Threadlines wrote for the agent about a move or a pull request. Folded like the
 * messages agents send each other, under Threadlines' name, never read as
 * the user's.
 */
function ThreadlinesMessageTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  // Written for this thread's agent, which reads its paths in this checkout.
  const fold = useAgentMessageFold(row, ctx.markdownCwd);
  return (
    <div
      className="group min-w-0 px-1 py-0.5"
      data-after-move-message={message.afterMove ? message.id : undefined}
      data-pull-request-watch={message.pullRequestWatch ? message.id : undefined}
      title={ctx.formatTimestamp(message.createdAt)}
    >
      <ChatCaption>
        <CaptionName className="min-w-0 truncate">Threadlines</CaptionName>
        <CaptionSeparator />
        <span className="min-w-0 truncate">
          {message.pullRequestWatch ? "pull request update" : "to the agent, about the move"}
        </span>
        {message.text.length > 0 && !fold.folded ? (
          <div className={cn(AGENT_MESSAGE_COPY_CLASS, "pl-1.5")}>
            <MessageCopyButton
              text={message.text}
              ariaLabel="Copy message"
              size="icon-xs"
              variant="ghost"
              className="-my-1.5 text-muted-foreground hover:text-foreground"
            />
          </div>
        ) : null}
      </ChatCaption>
      <div className="border-l border-border pl-3">
        <AgentMessageBody
          text={message.text}
          fold={fold}
          cwd={ctx.markdownCwd}
          environmentId={ctx.activeThreadEnvironmentId}
          skills={ctx.skills}
          className="text-muted-foreground"
          searchHighlightQuery={
            ctx.activeSearchTargetMessageId === message.id ? ctx.searchTargetQuery : undefined
          }
        />
      </div>
    </div>
  );
}

/**
 * An agent asked the user to bring in another agent for a review. The card
 * above the message box is where the user answers; this line records the
 * ask and how it went. What the reviewer was asked shows with its review.
 */
function InviteMessageTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  const [showRequest, setShowRequest] = useState(false);
  const description = describeRoomInvite({
    message,
    labels: messageAgentLabels(ctx.roomAgents, message, ctx.agentModelLabeler),
    openStatus: ctx.openAgentRequestByMessageId.get(message.id)?.status ?? null,
  });
  return (
    <div
      className="min-w-0 px-1 py-0.5"
      data-room-agent-message="invite"
      data-open-fold={showRequest ? "header" : undefined}
      title={ctx.formatTimestamp(message.createdAt)}
    >
      <ChatCaption>
        <span className="min-w-0 truncate">
          <CaptionAgentName agent={{ name: description.from, entry: description.fromEntry }} /> to{" "}
          <CaptionAgentName agent={{ name: description.to, entry: description.toEntry }} />
        </span>
        <CaptionSeparator />
        <span className="shrink-0" data-room-invite-status>
          {description.status}
        </span>
      </ChatCaption>
      {message.invite !== undefined ? (
        <div className="border-l border-border pl-3">
          <p className="text-sm text-muted-foreground" data-chat-find-body="">
            {message.invite.reason}
          </p>
          <div
            className={cn("mt-0.5 flex min-w-0 items-center", CHAT_CAPTION_TEXT_CLASS)}
            data-chat-caption=""
          >
            <span className="min-w-0 truncate">
              {message.invite.billing.label}
              {message.invite.billing.perUse ? " · billed per use" : ""}
            </span>
            <CaptionSeparator />
            <button
              type="button"
              className="shrink-0 cursor-pointer transition-colors hover:text-foreground"
              aria-expanded={showRequest}
              onClick={() => setShowRequest((shown) => !shown)}
            >
              {showRequest ? "hide the request" : "the request"}
            </button>
          </div>
          {showRequest ? (
            <p className="mt-1 text-sm whitespace-pre-wrap break-words text-muted-foreground">
              {message.text}
            </p>
          ) : null}
        </div>
      ) : null}
      {description.outcomeNote !== null ? (
        <p
          className="mt-1 pl-3 text-xs leading-4 text-muted-foreground"
          data-room-request-outcome={message.requestOutcome}
        >
          {description.outcomeNote}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A side answer on its way to the agent that asked for it: an invited
 * agent's review, or an answer that outran its call. The answer itself is in
 * the chat already, so this is one line.
 */
function SideAnswerReplyTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const { message } = row;
  const labels = messageAgentLabels(ctx.roomAgents, message, ctx.agentModelLabeler);
  const agentOf = (participantId: ThreadParticipantId | null | undefined) => {
    const label = labels?.get(roomAgentKey(participantId));
    return label ? <CaptionAgentName agent={label} /> : "an agent";
  };
  const from = agentOf(message.fromAgent?.participantId);
  const to = agentOf(message.participantId);
  const request =
    message.requestId !== undefined ? ctx.sideAnswerRequests.get(message.requestId) : undefined;
  const what = request?.requestKind === "ask" ? "answer" : "review";
  return (
    <p
      className={cn("min-w-0 truncate px-1", CHAT_CAPTION_TEXT_CLASS)}
      data-room-agent-message="side-answer-reply"
      data-chat-caption=""
      title={ctx.formatTimestamp(message.createdAt)}
    >
      {message.requestOutcome === "cancelled" || message.notSent ? (
        <>
          {from}'s {what} was not sent to {to}: stopped first
        </>
      ) : ctx.queuedFollowUpIds.has(message.id) ? (
        <>Reply queued for {to}</>
      ) : request?.requestOutcome === "failed" ? (
        <>
          Told {to} that no {what} came
        </>
      ) : (
        <>
          Sent {from}'s {what} to {to}
        </>
      )}
    </p>
  );
}

const TimelineImagePreviewGrid = memo(function TimelineImagePreviewGrid(props: {
  images: ReadonlyArray<TimelineImagePreviewItem>;
  /** The message these were sent with, whose sender can take one out again. */
  sentWith?: ChatMessage | undefined;
  className?: string | undefined;
  imageClassName?: string | undefined;
}) {
  if (props.images.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "grid gap-2",
        props.images.length === 1 ? "grid-cols-1" : "grid-cols-2",
        props.className,
      )}
    >
      {props.images.map((image) => (
        <TimelineImagePreviewTile
          key={image.id}
          image={image}
          images={props.images}
          sentWith={props.sentWith}
          imageClassName={props.imageClassName}
        />
      ))}
    </div>
  );
});

/**
 * One tile in the grid. A row that only named its image (a Codex `view_image`,
 * a Claude `Read` of a screenshot) loads the bytes here, on mount — the
 * timeline is virtualized, so only rows the reader has actually reached ask for
 * anything. Until they arrive, and forever if they never do, the tile shows the
 * file name exactly as it did before. A picture the server keeps as a file
 * loads here too. When its size is known, the tile is as tall from the start
 * as the picture will be.
 */
function TimelineImagePreviewTile(props: {
  image: TimelineImagePreviewItem;
  images: ReadonlyArray<TimelineImagePreviewItem>;
  sentWith?: ChatMessage | undefined;
  imageClassName?: string | undefined;
  /** Its size as a thumbnail: cropped to it, and without the options button. */
  thumbnailClassName?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const loaded = useLocalImagePreview({
    environmentId: ctx.activeThreadEnvironmentId,
    cwd: ctx.markdownCwd,
    path: props.image.previewUrl ? undefined : props.image.path,
  });
  const queryClient = useQueryClient();
  const { stored } = props.image;
  const storedPicture = useStoredPicture({
    environmentId: ctx.activeThreadEnvironmentId,
    picture: stored,
  });
  const previewUrl = props.image.previewUrl ?? storedPicture.src ?? loaded.dataUrl;
  const picture = previewUrl ? { src: previewUrl, name: props.image.name } : null;
  const { isWorking } = use(TimelineRowActivityCtx);
  const { sentWith } = props;
  const { activeThreadId } = ctx;
  const menu = usePictureMenu<HTMLDivElement>({
    picture,
    fromThreadKey: ctx.routeThreadKey,
    readRemoval:
      sentWith === undefined || activeThreadId === null
        ? undefined
        : () =>
            sentPictureRemoval({
              threadRef: scopeThreadRef(ctx.activeThreadEnvironmentId, activeThreadId),
              message: sentWith,
              attachmentId: props.image.id,
              inRoom: ctx.roomAgents !== null,
              isWorking,
              isQueued: ctx.queuedFollowUpIds.has(sentWith.id),
            }),
  });
  const expand = previewUrl
    ? () => {
        const preview = buildExpandedImagePreview(
          props.images.map((candidate) => {
            if (candidate.id === props.image.id) return { ...candidate, previewUrl };
            const picture = candidate.stored;
            if (!picture) return candidate;
            return {
              ...candidate,
              load: () =>
                loadStoredPicture({
                  queryClient,
                  environmentId: ctx.activeThreadEnvironmentId,
                  picture,
                }),
            };
          }),
          props.image.id,
        );
        if (!preview) return;
        ctx.onImageExpand(preview);
      }
    : undefined;
  const pinchRef = usePinchToExpand(expand);
  const heldRatio =
    storedPicture.status === "loading" && stored?.width && stored.height
      ? `${stored.width} / ${stored.height}`
      : null;
  const { thumbnailClassName } = props;
  if (thumbnailClassName !== undefined) {
    const className = cn(
      "block shrink-0 overflow-hidden rounded-[5px] border border-border bg-muted",
      thumbnailClassName,
    );
    return previewUrl ? (
      <div {...menu.frameProps} className={className}>
        <button
          ref={pinchRef}
          type="button"
          className="block h-full w-full cursor-zoom-in"
          aria-label={`Preview ${props.image.name}`}
          onClick={expand}
        >
          <img
            {...pictureDragProps({ src: previewUrl, name: props.image.name })}
            src={previewUrl}
            alt={props.image.name}
            className="block h-full w-full object-cover object-top"
            onError={stored ? storedPicture.onError : undefined}
          />
        </button>
      </div>
    ) : (
      <span className={cn(className, "flex items-center justify-center text-muted-foreground")}>
        <ImageIcon className="size-3.5" aria-label={props.image.name} />
      </span>
    );
  }
  const nameTile = (
    <div
      className={cn(
        "flex items-center justify-center px-2 text-center text-[11px] text-muted-foreground/70",
        heldRatio ? cn("w-full overflow-hidden", props.imageClassName) : "min-h-[72px] py-3",
      )}
      style={heldRatio ? { aspectRatio: heldRatio } : undefined}
    >
      {props.image.name}
    </div>
  );

  return (
    <div
      {...menu.frameProps}
      className="group/picture relative overflow-hidden rounded-lg border border-border/80 bg-background/70"
    >
      {previewUrl ? (
        <button
          ref={pinchRef}
          type="button"
          className="h-full w-full cursor-zoom-in"
          aria-label={`Preview ${props.image.name}`}
          onClick={expand}
        >
          <img
            {...pictureDragProps({ src: previewUrl, name: props.image.name })}
            src={previewUrl}
            alt={props.image.name}
            width={stored?.width}
            height={stored?.height}
            className={cn(
              PICTURE_TOUCH_CLASS_NAME,
              "block h-auto w-full",
              // Nothing holds a place for one of unknown size but this.
              stored && !stored.width && "min-h-[72px]",
              props.imageClassName,
            )}
            onError={stored ? storedPicture.onError : undefined}
          />
        </button>
      ) : heldRatio ? (
        // Inline, as the button above is, so the line under both is as tall.
        <div className="inline-block w-full overflow-hidden">{nameTile}</div>
      ) : (
        nameTile
      )}
      {menu.button}
    </div>
  );
}

function RevertUserMessageButton({ messageId }: { messageId: MessageId }) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);

  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      className="text-muted-foreground hover:text-foreground"
      disabled={activity.isRevertingCheckpoint || activity.isWorking}
      onClick={() => ctx.onRevertUserMessage(messageId)}
      aria-label="Revert to this message"
      tooltip="Revert to this message"
    >
      <Undo2Icon className="size-3" />
    </Button>
  );
}

function RetryUserMessageButton() {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const retry = ctx.failedTurnRetry;
  if (!retry) {
    return null;
  }

  return (
    <Button
      type="button"
      size="xs"
      // Shown at rest under a failed or stopped message, so it is solid; the
      // hover-only actions beside it are plain.
      variant="outline"
      disabled={retry.isRetrying || activity.isWorking}
      onClick={retry.onRetry}
      aria-label="Retry this message"
      tooltip="Retry this message"
      className="gap-1 px-2 enabled:cursor-pointer"
    >
      <RefreshCwIcon className={cn("size-3", retry.isRetrying && "animate-spin")} />
      {retry.isRetrying ? "Retrying" : "Retry"}
    </Button>
  );
}

function ContinueInNewThreadButton({
  messageId,
  className,
}: {
  messageId: MessageId;
  className?: string;
}) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  if (!ctx.onContinueInNewThread || activity.isWorking) {
    return null;
  }

  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      onClick={() => ctx.onContinueInNewThread?.(messageId)}
      aria-label="Branch from here"
      tooltip="Branch from here"
      className={cn(
        "text-muted-foreground hover:text-foreground enabled:cursor-pointer",
        className,
      )}
    >
      <SplitIcon className="size-3 rotate-90" />
    </Button>
  );
}

function titleCaseModelPart(value: string): string {
  return value.length > 0 ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : value;
}

function formatFallbackModelName(modelId: string): string {
  const parts = modelId.trim().split(/[-_]+/u).filter(Boolean);
  if (parts.length === 0) {
    return modelId;
  }
  if (parts[0]?.toLowerCase() !== "claude") {
    return modelId;
  }

  const tailNumbers: string[] = [];
  while (parts.length > 1) {
    const tail = parts[parts.length - 1];
    if (!tail || !/^\d+$/u.test(tail)) {
      break;
    }
    tailNumbers.unshift(tail);
    parts.pop();
  }

  const family = parts
    .slice(1)
    .map((part) => titleCaseModelPart(part.toLowerCase()))
    .join(" ");
  const version =
    tailNumbers.length >= 2
      ? `${tailNumbers[tailNumbers.length - 2]}.${tailNumbers[tailNumbers.length - 1]}`
      : tailNumbers[0];
  return ["Claude", family, version].filter(Boolean).join(" ");
}

function FallbackAssistantResponseContainer({
  row,
  children,
}: {
  row: Extract<TimelineRow, { kind: "message" }>;
  children: ReactNode;
}) {
  const fallback = row.assistantModelFallback;
  if (!fallback) {
    return children;
  }

  const requestedModel = formatFallbackModelName(fallback.requestedModel);
  const activeModel = formatFallbackModelName(fallback.activeModel);

  return (
    <div
      data-assistant-fallback-response="true"
      className="max-w-full rounded-3xl border border-warning/30 bg-warning/6 px-3 py-2.5"
    >
      <div className="mb-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-tight">
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/12 px-2 py-0.5 font-medium text-warning-foreground">
          <CircleAlertIcon aria-hidden="true" className="size-3" />
          Fallback response
        </span>
        <span className="min-w-0 text-muted-foreground">
          Requested <span className="font-medium text-foreground/80">{requestedModel}</span>,
          answered by <span className="font-medium text-foreground/80">{activeModel}</span>.
        </span>
      </div>
      {children}
    </div>
  );
}

function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const messageText = row.message.text || (row.message.streaming ? "" : "(empty response)");
  const { isWorking } = use(TimelineRowActivityCtx);
  const streaming = Boolean(row.message.streaming);
  const revealRef = useRef<HTMLDivElement>(null);
  const { revealing, sync: syncReveal } = useStreamingTextReveal(revealRef, streaming);
  // Still being written, or its last characters still landing. A main-turn
  // message left marked streaming by an agent that stopped mid-reply is not
  // being written; a side answer settles its own message when it ends.
  const writing = streaming && (isWorking || row.message.sideTurnId !== undefined);
  useStreamingHeightFloor(revealRef, writing || (!streaming && revealing));
  // Notes carry the story while the agent works, on its line. A finished
  // turn's last message is its answer: the line bends into it, it reads at
  // full strength and carries the turn's footer, while the notes before it
  // fade to the steps' grey. A note's time stays one hover away.
  const summary = row.turnSummary;
  const showFooter = hasAnswerFooter(row);
  // A settled reply of a main turn: its shell code blocks get a Run button.
  const runScope = useMemo<CodeBlockRunScope | null>(
    () =>
      streaming || row.message.sideTurnId !== undefined || row.message.turnId == null
        ? null
        : {
            messageId: row.message.id,
            participantId: row.message.participantId ?? null,
            text: row.message.text,
          },
    [
      streaming,
      row.message.id,
      row.message.participantId,
      row.message.sideTurnId,
      row.message.turnId,
      row.message.text,
    ],
  );

  return (
    <>
      {/* Mid-turn responses settle in with the same fade the activity rows use,
          so a non-streamed message doesn't pop in fully formed. Settled rows
          skip it: it replays when virtualization remounts a row. */}
      <div
        ref={row.assistantTurnInProgress ? rowEntranceRef : undefined}
        className="min-w-0 px-1 py-0.5"
      >
        <div
          className={cn(
            "group/assistant-message block w-full max-w-full align-top [&_.chat-markdown]:transition-colors [&_.chat-markdown]:duration-300",
            row.settledNote && "[&_.chat-markdown]:text-muted-foreground",
            summary && "[&_.chat-markdown]:text-foreground",
          )}
          data-assistant-message-section="true"
          data-settled-note={row.settledNote ? "true" : undefined}
          title={showFooter ? undefined : ctx.formatTimestamp(row.message.createdAt)}
        >
          {ctx.authorLineMessageIds.has(row.message.id) ? (
            <AgentAuthorLine
              agent={row.message.participantId ?? null}
              turnId={row.agentLine?.turnId ?? row.message.turnId ?? null}
              asWritten={
                row.agentLine?.asWritten ??
                row.message.agentModels?.[roomAgentKey(row.message.participantId)] ??
                null
              }
            />
          ) : null}
          {row.sideReview && (
            <RoomReviewTag request={row.sideReview} timestampFormat={ctx.timestampFormat} />
          )}
          <FallbackAssistantResponseContainer row={row}>
            <div
              ref={revealRef}
              data-agent-response-body="true"
              data-assistant-message-body="true"
              data-transcript-message-body="true"
              data-transcript-message-id={row.message.id}
              data-transcript-message-role="assistant"
              data-transcript-message-streaming={row.message.streaming ? "true" : undefined}
              data-chat-find-body=""
            >
              <CodeBlockRunScopeContext value={runScope}>
                <StreamingRevealSyncContext value={streaming || revealing ? syncReveal : null}>
                  <ChatMarkdown
                    text={messageText}
                    cwd={ctx.markdownCwd}
                    environmentId={ctx.activeThreadEnvironmentId}
                    threadId={ctx.activeThreadId ?? undefined}
                    isStreaming={Boolean(row.message.streaming)}
                    skills={ctx.skills}
                    searchHighlightQuery={
                      ctx.activeSearchTargetMessageId === row.message.id
                        ? ctx.searchTargetQuery
                        : undefined
                    }
                  />
                </StreamingRevealSyncContext>
              </CodeBlockRunScopeContext>
            </div>
          </FallbackAssistantResponseContainer>
          {/* The footer comes first so the turn's changes, which land a beat
              later, open below it instead of pushing it down. */}
          {showFooter ? <AssistantTurnFooter row={row} /> : null}
          <AssistantChangedFilesSection
            turnSummary={row.assistantTurnDiffSummary}
            isTurnInProgress={row.assistantTurnInProgress}
            routeThreadKey={ctx.routeThreadKey}
            resolvedTheme={ctx.resolvedTheme}
            onOpenTurnDiff={ctx.onOpenTurnDiff}
          />
          <TurnChecks row={row} />
          <SuggestedChecks row={row} />
        </div>
      </div>
    </>
  );
}

/**
 * The checks of a turn, under its answer: a receipt for those Threadlines ran,
 * which ends in what the agent ran itself. Without a receipt, that part gets a
 * card of its own in projects that have checks.
 */
function TurnChecks({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const agent = use(TimelineAgentLabelCtx)(
    row.message.participantId ?? null,
    row.agentLine?.turnId ?? row.message.turnId ?? null,
    row.agentLine?.asWritten ??
      row.message.agentModels?.[roomAgentKey(row.message.participantId)] ??
      null,
  );
  const actions = ctx.verificationActions;
  const agentName = agent?.name ?? actions?.agentName ?? null;
  const agentChecks =
    row.message.sideTurnId === undefined
      ? (row.turnSummary?.agentChecks ?? NO_AGENT_CHECKS)
      : NO_AGENT_CHECKS;
  const runs = ctx.verificationRunsByAssistantMessageId.get(row.message.id);
  if (runs === undefined) {
    // The receipt is about to take the card's place.
    const awaitsReceipt = ctx.awaitingReceiptMessageId === row.message.id;
    return agentChecks.length > 0 && actions?.hasVerifyScript && !awaitsReceipt ? (
      <AgentChecksCard checks={agentChecks} agentName={agentName} save={actions.saveCheck} />
    ) : null;
  }
  return runs.map((run) => (
    <VerificationCheckCard
      key={run.runId}
      run={run}
      isLatestRun={run.runId === ctx.latestVisibleVerificationRunId}
      actions={actions}
      formatTime={ctx.formatCheckTime}
      agentChecks={agentChecks}
      agentName={agentName}
    />
  ));
}

/** The checks a finished answer suggests, in a thread that was asked for some. */
function SuggestedChecks({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const actions = use(TimelineRowCtx).verificationActions?.turnOnChecks ?? null;
  const answer = row.message.text;
  const ran =
    row.message.sideTurnId === undefined && !row.message.streaming
      ? row.turnSummary?.agentChecks
      : undefined;
  const checks = useMemo(
    () =>
      actions === null || ran === undefined
        ? []
        : checksToTurnOn({ answer, ran, root: actions.root, saved: actions.saved }),
    [actions, answer, ran],
  );
  return actions !== null && checks.length > 0 ? (
    <ChecksToTurnOnCard checks={checks} actions={actions} />
  ) : null;
}

/**
 * A finished turn's footer under its answer: how long the agent worked, what
 * it changed, how its checks ended, the agents it ran, and when it answered.
 * It takes the working row's place at the tail, so a turn ending moves
 * nothing above it.
 */
function AssistantTurnFooter({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  return (
    <div
      className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs leading-5 text-muted-foreground tabular-nums"
      data-turn-footer="true"
    >
      {row.turnSummary && (
        <TurnSummaryDetails summary={row.turnSummary} underFeed={row.underFeed === true} />
      )}
      <div className="flex items-center gap-1.5">
        <MessageTimestamp createdAt={row.message.createdAt} />
        <span className="ml-1 flex shrink-0 items-center gap-2">
          {row.message.text.trim().length > 0 ? (
            <ContinueInNewThreadButton messageId={row.message.id} className={ANSWER_BRANCH_CLASS} />
          ) : null}
          <AssistantCopyButton row={row} />
        </span>
      </div>
    </div>
  );
}

function TurnSummaryDetails({
  summary,
  underFeed,
}: {
  summary: TurnSummary;
  /** Its Feed says what changed and how the checks ended. */
  underFeed: boolean;
}) {
  const { onOpenAgentsPanel } = use(TimelineRowCtx);
  const tracker = useTurnAgentTracker(summary.trackerTurnIds, summary.trackerAgentSpawnIds);
  const parts: Array<{ key: string; node: ReactNode }> = [];
  if (summary.workedMs !== null && summary.workedMs >= 1_000) {
    parts.push({
      key: "worked",
      node: <span className="shrink-0">Worked for {formatWorkingDuration(summary.workedMs)}</span>,
    });
  }
  if (summary.editedFileCount > 0 && !underFeed) {
    parts.push({
      key: "edited",
      node: <span className="shrink-0">edited {pluralize(summary.editedFileCount, "file")}</span>,
    });
  }
  if (summary.checks && !underFeed) {
    const failed = summary.checks.failed > 0;
    parts.push({
      key: "checks",
      node: (
        <span
          className={cn(
            "shrink-0",
            failed ? "text-destructive-foreground/85" : "text-success-foreground/75",
          )}
          data-turn-footer-checks={failed ? "failed" : "passed"}
        >
          {failed ? `${pluralize(summary.checks.failed, "check")} failed` : "checks passed"}
        </span>
      ),
    });
  }
  if (tracker.summary && onOpenAgentsPanel) {
    parts.push({
      key: "agents",
      node: (
        <TurnAgentCount
          summary={tracker.summary}
          onOpen={() => onOpenAgentsPanel(null)}
          className="hover:text-foreground/75"
        />
      ),
    });
  }
  return parts.map((part) => (
    <span key={part.key} className="inline-flex items-center gap-1.5">
      {part.node}
      <span aria-hidden="true" className="shrink-0 text-muted-foreground/35">
        ·
      </span>
    </span>
  ));
}

function AssistantCopyButton({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: row.message.text ?? null,
    showCopyButton: row.showAssistantCopyButton,
    streaming: row.assistantCopyStreaming,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  return (
    <div className={ANSWER_COPY_CLASS}>
      <MessageCopyButton
        text={assistantCopyState.text ?? ""}
        size="icon-xs"
        className="text-muted-foreground hover:text-foreground"
      />
    </div>
  );
}

function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const planState = ctx.proposedPlanState;
  const proposedPlan = row.proposedPlan;
  const status: ProposedPlanCardStatus =
    proposedPlan.implementedAt !== null
      ? "implemented"
      : (proposedPlan.dismissedAt ?? null) !== null
        ? "dismissed"
        : planState === null || proposedPlan.id === planState.activePlanId
          ? "actionable"
          : "superseded";
  const implementationThreadId =
    status === "implemented" &&
    proposedPlan.implementationThreadId !== null &&
    proposedPlan.implementationThreadId !== planState?.activeThreadId
      ? proposedPlan.implementationThreadId
      : null;
  const isActionable = status === "actionable" && planState !== null;

  return (
    <div className="min-w-0 px-1">
      {row.agentLine?.heads ? (
        <AgentAuthorLine
          agent={row.agentLine.agent}
          turnId={row.agentLine.turnId}
          asWritten={row.agentLine.asWritten}
        />
      ) : null}
      <ProposedPlanCard
        planMarkdown={proposedPlan.planMarkdown}
        findOpenRequest={ctx.findOpenRequests.get(row.id) ?? 0}
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={ctx.activeThreadId ?? undefined}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
        status={status}
        onImplement={isActionable ? planState.onImplement : undefined}
        onImplementInNewThread={isActionable ? planState.onImplementInNewThread : undefined}
        onDismiss={isActionable ? planState.onDismiss : undefined}
        onOpenImplementationThread={
          implementationThreadId && planState
            ? () => planState.onOpenThread(implementationThreadId)
            : undefined
        }
      />
    </div>
  );
}

const COLLAPSED_MESSAGE_FADE_HEIGHT_REM = 1.75;
const COLLAPSED_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;
const COLLAPSED_MESSAGE_FADE_STYLE: CSSProperties = {
  WebkitMaskImage: COLLAPSED_MESSAGE_FADE_MASK,
  maskImage: COLLAPSED_MESSAGE_FADE_MASK,
};

/**
 * A finished agent's receipt in the conversation: its face, its name and when
 * it landed, then how the run ended and the first line of what it reported.
 * The full report is not inlined: the rail's Agents tab owns the transcript,
 * and this row says it happened and takes you there.
 */
function SubagentReceiptTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "subagent-result" }>;
}) {
  const ctx = use(TimelineRowCtx);
  // The agent whose turn spawned this one lends its mark when nothing on
  // record says who ran it.
  const spawner = use(TimelineAgentLabelCtx)(
    row.agentLine?.agent ?? null,
    row.result.turnId,
    row.agentLine?.asWritten ?? null,
  )?.entry;
  // Named as its live line named it, so the agent keeps one name as it lands.
  const displayName = formatSubagentListName(row.result);
  const summary = formatSubagentReceiptSummary(row.result.body);
  const outcome = formatSubagentReceiptOutcome(row.result);
  const agentThreadId = row.result.agentThreadId;
  // A provider that serves no transcript for this agent has nothing to drill
  // into, so the receipt is just a line of the record.
  const onOpenAgentsPanel = ctx.onOpenAgentsPanel;
  const interactive = onOpenAgentsPanel !== null && agentThreadId.length > 0;

  const body = (
    <>
      {/* The face the header drew while the agent ran, a size up, its ring now
          saying how the run ended (the resting grey when nothing says). */}
      <AgentFace
        size="md"
        status={outcome.status ?? "stopped"}
        provider={resolveSubagentProvider(row.result)}
        threadInstanceId={spawner?.instanceId}
        threadDriverKind={spawner?.driverKind}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <span className="min-w-0 grow basis-28 truncate text-[13px] leading-[18px] font-medium text-foreground">
            {displayName}
          </span>
          {/* Shorter than the name's line, so sitting on its baseline never
              makes the line taller. */}
          <span className="flex max-w-full items-baseline gap-1.5 font-mono text-[10.5px] leading-[14px] text-muted-foreground tabular-nums">
            {/* The face already says whose agent it was; a narrow row keeps
                the time and gives the model's room to the name. */}
            {row.result.model ? (
              <span className="@max-md/subagent-receipt:hidden">{row.result.model} ·</span>
            ) : null}
            <span>{ctx.formatTimestamp(row.createdAt)}</span>
          </span>
        </span>
        <span className="truncate text-[12px] leading-4 text-muted-foreground">
          <span
            className={cn(
              "font-medium",
              outcome.status === "failed" ? "text-destructive" : "text-foreground/80",
            )}
            data-subagent-receipt-outcome={outcome.status ?? "unknown"}
          >
            {outcome.label}
          </span>
          {summary ? ` · ${summary}` : null}
        </span>
      </span>
    </>
  );

  // On narrow screens a long date wraps below the name.
  const rowClassName =
    "flex w-full min-w-0 items-center gap-2.5 surface-group px-2.5 py-1.5 text-left";

  return (
    // The receipt lands mid-turn the moment its agent finishes; the fade makes
    // that arrival read as an event rather than a row that was always there.
    <div
      ref={rowEntranceRef}
      className="@container/subagent-receipt min-w-0"
      data-subagent-receipt-row="true"
    >
      {/* Heading its agent's stretch (a turn that delegated before it wrote),
          the receipt names the agent; px-1 lines the name up with the text. */}
      {row.agentLine?.heads ? (
        <div className="px-1">
          <AgentAuthorLine
            agent={row.agentLine.agent}
            turnId={row.agentLine.turnId}
            asWritten={row.agentLine.asWritten}
          />
        </div>
      ) : null}
      {interactive ? (
        <button
          type="button"
          className={cn(
            rowClassName,
            "group/subagent-receipt cursor-pointer transition-colors hover:bg-foreground/[0.07] focus-ring",
          )}
          aria-label={`Open ${displayName} transcript`}
          data-subagent-receipt-open="true"
          onClick={() => onOpenAgentsPanel(agentThreadId)}
        >
          {body}
          {/* The drill-in affordance: quiet at rest, named on hover. */}
          <ChevronRightIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-colors duration-150 group-hover/subagent-receipt:text-foreground"
          />
        </button>
      ) : (
        <div className={rowClassName}>{body}</div>
      )}
    </div>
  );
}

/** An agent page; it carries its agent's name when its stretch starts there. */
function PageTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "page" }> }) {
  const ctx = use(TimelineRowCtx);
  if (ctx.activeThreadId === null) {
    return null;
  }
  return (
    <>
      {row.agentLine?.heads ? (
        <div className="px-1">
          <AgentAuthorLine
            agent={row.agentLine.agent}
            turnId={row.agentLine.turnId}
            asWritten={row.agentLine.asWritten}
          />
        </div>
      ) : null}
      <LazyAgentPageRow
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={ctx.activeThreadId}
        page={row.page}
        updated={row.updated}
        onAddHighlight={ctx.onAddTranscriptHighlightContext}
      />
    </>
  );
}

/** A command card; it carries its agent's name when its stretch starts there. */
function CommandRequestTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "command-request" }>;
}) {
  return (
    <div className="mx-auto max-w-4xl px-1">
      {row.agentLine?.heads ? (
        <AgentAuthorLine
          agent={row.agentLine.agent}
          turnId={row.agentLine.turnId}
          asWritten={row.agentLine.asWritten}
        />
      ) : null}
      <CommandRequestRow request={row.request} />
    </div>
  );
}

function WorkflowRunTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "workflow-run" }> }) {
  const ctx = use(TimelineRowCtx);
  return (
    <div className="min-w-0 px-1">
      {row.agentLine?.heads ? (
        <AgentAuthorLine
          agent={row.agentLine.agent}
          turnId={row.agentLine.turnId}
          asWritten={row.agentLine.asWritten}
        />
      ) : null}
      <WorkflowRunCard run={row.run} actions={ctx.workflowRunActions} />
    </div>
  );
}

/** An MCP app a tool shipped (McpAppCard). */
function McpAppTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "mcp-app" }> }) {
  const ctx = use(TimelineRowCtx);
  if (ctx.activeThreadId === null) {
    return null;
  }
  return (
    <div className="min-w-0 px-1">
      {row.agentLine?.heads ? (
        <AgentAuthorLine
          agent={row.agentLine.agent}
          turnId={row.agentLine.turnId}
          asWritten={row.agentLine.asWritten}
        />
      ) : null}
      <LazyMcpAppCard
        environmentId={ctx.activeThreadEnvironmentId}
        threadId={ctx.activeThreadId}
        app={row.app}
        onPutMessage={ctx.onPutMcpAppMessage}
      />
    </div>
  );
}

/** The turn's fixed anchor at the timeline tail: the surface's one live node,
 *  the turn timer, and the agent tracker live here from the first token to the
 *  last, whatever the rows above are doing — so nothing about "now" teleports
 *  mid-turn. Its word is the step running right now ("Reading service.ts"), or
 *  the state the turn is in ("Thinking", "Waiting for approval"). While the
 *  agent thinks out loud, its newest thought sits under the word. */
function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const { onOpenAgentsPanel, activeThreadEnvironmentId, activeThreadId, onInterrupt } =
    use(TimelineRowCtx);
  const turnAgents = use(TimelineTurnAgentsCtx);
  const { isWorking } = use(TimelineRowActivityCtx);
  const liveSubagents = turnAgents?.subagents ?? [];
  const takenAgents = useTurnAgents(row.trackerTurnIds, row.trackerAgentSpawnIds);
  // Its count covers the turns whose trackers it took over, plus what the live
  // state holds: every agent of the running turn, or once the turn settled,
  // only the ones still working. A finished turn's settled agents keep their
  // count on its footer.
  const agentSummary = summarizeTurnAgents(
    mergeSubagentLists(
      isWorking
        ? liveSubagents
        : liveSubagents.filter((item) => isActiveSubagentStatus(item.status)),
      takenAgents,
    ),
  );
  // Every live agent: the lines cap themselves after holding their order.
  const liveAgentRoster = formatLiveAgentStatusRows(liveSubagents, Number.POSITIVE_INFINITY);
  // With live lines the count heads them on its own line; without, it stays
  // on this row.
  const countHeadsLines = onOpenAgentsPanel !== null && liveAgentRoster.rows.length > 0;
  const spawner = use(TimelineAgentLabelCtx)(
    row.agentLine?.agent ?? null,
    row.agentLine?.turnId ?? null,
    row.agentLine?.asWritten ?? null,
  )?.entry;
  const liveAgentCount = liveSubagents.filter((item) => isActiveSubagentStatus(item.status)).length;
  const dotsState = workingDotsStateForLabel(row.label, liveAgentCount);
  const waitingOnUser = isWaitingOnUserState(dotsState);
  const { outputLine: commandOutputLine, stalled: stalledCommand } = useLiveCommandsStatus(
    activeThreadEnvironmentId,
    activeThreadId,
    row.commands,
    { active: isWorking && !waitingOnUser },
  );
  const stalledNamed =
    stalledCommand !== null &&
    (stalledCommand.hasSiblings || row.label !== stalledCommand.command.label);

  return (
    // The three dots are the anchor's whole "alive" signal. They sit in the
    // activity lines' icon column, so the word lines up with the steps above.
    // Amber means the agent stopped and needs the user. Even room above and
    // below keeps the word centered on the line's bend.
    <div className="py-1" data-turn-working-anchor="true">
      <div className="min-w-0 pl-1">
        {row.agentLine?.heads ? (
          <AgentAuthorLine
            agent={row.agentLine.agent}
            turnId={row.agentLine.turnId}
            asWritten={row.agentLine.asWritten}
          />
        ) : null}
        <p className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground/70">
          <span className="flex min-w-0 items-center gap-1 tabular-nums">
            <span
              className={cn(
                "flex min-w-0 items-center gap-1.5",
                waitingOnUser && "text-warning-foreground",
              )}
            >
              {/* -top-px: the 12px box centers half a pixel low against the
                  type's caps, and dots read best a hair above middle. */}
              <WorkingAnchorDots state={dotsState} className="relative -top-px -mr-0.5 shrink-0" />
              <WorkingShimmer
                text={row.createdAt ? row.label : `${row.label}...`}
                className="min-w-0 truncate"
                data-tone={waitingOnUser ? "warning" : undefined}
                data-turn-working-label="true"
              />
            </span>
            {row.createdAt ? (
              <>
                <span className="shrink-0 text-muted-foreground/40">·</span>
                <span className="shrink-0">
                  <WorkingTimer createdAt={row.createdAt} />
                </span>
              </>
            ) : null}
          </span>
          {agentSummary && onOpenAgentsPanel && !countHeadsLines ? (
            <>
              <span className="shrink-0 text-muted-foreground/35">·</span>
              <TurnAgentCount
                summary={agentSummary}
                onOpen={() => onOpenAgentsPanel(null)}
                className="hover:text-foreground/75"
              />
            </>
          ) : null}
        </p>
        {/* What the agent is thinking, in its own summary's words, under the
            word it explains. Indented to the word, past the dots. One line,
            the newest sentence, so the row never grows while a thought streams;
            the whole thought is a hover away. */}
        {row.thought ? (
          <p
            ref={detailEntranceRef}
            className="truncate pl-[19px] text-[11px] leading-4 text-muted-foreground/55"
            title={row.thought}
            data-turn-working-thought="true"
          >
            {newestThoughtSentence(row.thought)}
          </p>
        ) : commandOutputLine ? (
          // The newest line the running command printed, in the same place.
          <p
            ref={detailEntranceRef}
            className="truncate pl-[19px] font-mono text-[11px] leading-4 text-muted-foreground/55"
            title={commandOutputLine}
            data-turn-working-output="true"
          >
            {commandOutputLine}
          </p>
        ) : null}
        {/* A long silence is normal (a CI wait, output sent to a file), so it
            reads as a plain fact. Amber is kept for a command whose last line
            asks for something, since the agent can't answer it. */}
        {stalledCommand ? (
          <p
            ref={detailEntranceRef}
            className={cn(
              "flex min-w-0 items-center gap-1.5 pl-[19px] text-[11px] leading-4",
              stalledCommand.awaitingInput ? "text-warning-foreground" : "text-muted-foreground",
            )}
            data-turn-working-stall={stalledCommand.awaitingInput ? "input" : "quiet"}
          >
            {stalledNamed ? (
              <span className="min-w-0 truncate" title={stalledCommand.command.label}>
                {stalledCommand.command.label}
              </span>
            ) : stalledCommand.awaitingInput ? null : (
              <span className="min-w-0 truncate">Still running</span>
            )}
            {stalledNamed || !stalledCommand.awaitingInput ? (
              <span className="shrink-0 text-muted-foreground/35 select-none">·</span>
            ) : null}
            {stalledCommand.awaitingInput ? (
              <span className="shrink-0">{stalledNamed ? "may" : "May"} be waiting for input</span>
            ) : (
              <span className="shrink-0">
                no output for <span className="tabular-nums">{stalledCommand.silentMinutes}m</span>
              </span>
            )}
            {onInterrupt ? (
              <>
                <span className="shrink-0 text-muted-foreground/35 select-none">·</span>
                <TooltipWrapper tooltip="Stops the agent's whole turn, not just this command.">
                  <button
                    type="button"
                    className="-mx-1 shrink-0 rounded px-1 text-muted-foreground transition-colors duration-150 select-none hover:bg-muted hover:text-foreground focus-ring"
                    onClick={() => onInterrupt()}
                  >
                    Cancel turn
                  </button>
                </TooltipWrapper>
              </>
            ) : null}
          </p>
        ) : null}
        {/* Each live agent keeps its own line, so concurrent updates change the
            step in place instead of replacing another agent's status. The
            count heads them, on a line of its own. */}
        {onOpenAgentsPanel ? (
          <LiveAgentLines
            roster={liveAgentRoster}
            summary={agentSummary}
            headingClassName="mt-1"
            threadInstanceId={spawner?.instanceId}
            threadDriverKind={spawner?.driverKind}
            onOpenAgentsPanel={onOpenAgentsPanel}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * When the thread's agents will come back by themselves (checkBacks.ts): the
 * soonest, how long until then and why, with the rest on hover. Cancel stops
 * that agent's runtime, the only way to drop a check-back, so it ends every
 * check-back that agent set; one saved to the project outlives the runtime
 * and has no Cancel.
 */
/**
 * A note an agent suggested here: its title and one line, with Keep and
 * Discard, plain until hover. The title opens its text, so the user reads
 * what they keep. It leaves when the computer's snapshot drops it.
 */
function NoteSuggestionTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "note-suggestion" }>;
}) {
  const { onResolveNoteSuggestion } = use(TimelineRowCtx);
  const { suggestion } = row;
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<"keep" | "discard" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const resolve = (decision: "keep" | "discard") => {
    if (!onResolveNoteSuggestion || pending !== null) return;
    setPending(decision);
    setError(null);
    onResolveNoteSuggestion(suggestion, decision).then(
      () => setPending(null),
      (cause: unknown) => {
        setPending(null);
        setError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : "That did not work. Try again.",
        );
      },
    );
  };
  const action =
    "shrink-0 rounded px-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-64";
  return (
    <div className="py-1" data-note-suggestion-row={suggestion.id}>
      <div className="flex min-w-0 items-center gap-1.5 pl-1 text-xs leading-4">
        <NotebookPenIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
          className="flex min-w-0 items-center gap-1.5 rounded-sm text-left focus-ring"
        >
          <span className="shrink-0 text-muted-foreground">Suggested note</span>
          <span className="min-w-0 truncate font-medium text-foreground">{suggestion.title}</span>
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
          />
        </button>
        {onResolveNoteSuggestion ? (
          <span className="ms-1 flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              className={action}
              aria-label={`Keep ${suggestion.title}`}
              disabled={pending !== null}
              onClick={() => resolve("keep")}
            >
              Keep
            </button>
            <button
              type="button"
              className={action}
              aria-label={`Discard ${suggestion.title}`}
              disabled={pending !== null}
              onClick={() => resolve("discard")}
            >
              Discard
            </button>
          </span>
        ) : null}
      </div>
      <p className="truncate pl-[22px] text-[11px] leading-4 text-muted-foreground">
        {suggestion.summary}
      </p>
      {open ? (
        <p className="mt-1 ml-[22px] max-h-60 overflow-y-auto text-xs leading-[18px] whitespace-pre-wrap text-foreground">
          {suggestion.text}
        </p>
      ) : null}
      {error !== null ? (
        <p role="alert" className="pl-[22px] text-[11px] leading-4 text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CheckBackTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "check-back" }> }) {
  const { roomAgents, onCancelCheckBack } = use(TimelineRowCtx);
  const nowMs = useRelativeTimeTick(30_000);
  const soonest = nextCheckBack(row.checkBacks);
  if (soonest === null) return null;
  const { label, when } = describeCheckBack(soonest, nowMs);
  // In a room, the line says which agent will come back.
  const agentName = roomAgents?.get(roomAgentKey(soonest.participantId))?.name ?? null;
  const others = liveCheckBacks(row.checkBacks).filter((checkBack) => checkBack !== soonest);
  return (
    <div className="py-1" data-check-back-row="true">
      <p className="flex min-w-0 items-center gap-1.5 pl-1 text-xs leading-4 text-muted-foreground">
        <Clock3Icon aria-hidden className="size-3 shrink-0" />
        <span className="min-w-0 truncate" data-check-back-label="true">
          {agentName ? `${agentName}: ${label}` : label}
        </span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums">· {when}</span>
        {others.length > 0 ? (
          <TooltipWrapper
            tooltip={
              <div className="flex flex-col gap-0.5">
                {others.map((checkBack) => (
                  <span key={`${checkBack.participantId ?? "own"}:${checkBack.id}`}>
                    {formatCheckBackTime(checkBack.scheduledFor, nowMs)}
                    {checkBack.description ? `: ${checkBack.description}` : ""}
                  </span>
                ))}
              </div>
            }
          >
            <span className="shrink-0 underline decoration-dotted underline-offset-[3px]">
              and {others.length} more
            </span>
          </TooltipWrapper>
        ) : null}
        {onCancelCheckBack && !soonest.durable ? (
          <TooltipWrapper tooltip="Stops this agent's session, which ends every check-back it set. It starts again when you send a message.">
            <button
              type="button"
              className="ms-1 shrink-0 rounded px-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              data-check-back-cancel="true"
              onClick={() => onCancelCheckBack(soonest)}
            >
              Cancel
            </button>
          </TooltipWrapper>
        ) : null}
      </p>
      {soonest.description ? (
        <p className="truncate pl-[19px] text-[11px] leading-4 text-muted-foreground">
          {soonest.description}
        </p>
      ) : null}
      {soonest.durable ? (
        <p className="truncate pl-[19px] text-[11px] leading-4 text-muted-foreground">
          Saved to this project, so it outlives this chat's session.
        </p>
      ) : null}
    </div>
  );
}

type ReviewGroupRow = Extract<TimelineRow, { kind: "review-group" }>;

function ReviewGroupTimelineRow({ row }: { row: ReviewGroupRow }) {
  const { timestampFormat, roomAgents, agentModelLabeler, routeThreadKey } = use(TimelineRowCtx);
  const open = useAgentMessageOpened(routeThreadKey, row.id);
  const question = row.members[0]!.view.question;
  const agents = row.members.map(
    ({ view }) =>
      messageAgentLabels(roomAgents, view.question, agentModelLabeler)?.get(
        roomAgentKey(view.participantId),
      ) ?? { name: "Former agent", entry: undefined },
  );
  // "A, B and C", each name with its mark: the list's own words between them.
  const joins = new Intl.ListFormat("en-GB")
    .formatToParts(agents.map((agent) => agent.name))
    .filter((part) => part.type === "literal")
    .map((part) => part.value);
  const names = agents.map((agent, index) => (
    <Fragment key={row.members[index]!.view.sideTurnId}>
      {index > 0 ? joins[index - 1] : null}
      <CaptionAgentName agent={agent} />
    </Fragment>
  ));
  const toggle = () => setAgentMessageOpened(routeThreadKey, row.id, !open);
  // An agent writes the reviewer a long brief. It is a step in the agent's
  // line, and the brief waits inside. What you wrote yourself stays in view.
  if (question.fromAgent) {
    const input = question.reviewInput;
    const about = [
      input?.title,
      input && input.basis.files > 0
        ? `${input.basis.files} ${input.basis.files === 1 ? "file" : "files"}`
        : null,
    ].filter((part) => part != null);
    return (
      <div
        data-review-group=""
        data-open-fold={open ? "header" : undefined}
        className="px-1 pt-1 text-[13px] leading-5 text-muted-foreground"
      >
        {row.agentLine?.heads ? (
          <AgentAuthorLine
            agent={row.agentLine.agent}
            turnId={row.agentLine.turnId}
            asWritten={row.agentLine.asWritten}
          />
        ) : null}
        <button
          type="button"
          aria-expanded={open}
          onClick={toggle}
          className="block w-full cursor-pointer text-left transition-colors hover:text-foreground"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate">
              Asked{" "}
              {agents.length === 1 ? (
                <>{names} for a review</>
              ) : (
                <>
                  <span className="review-names">{names}</span>
                  <span className="review-count hidden">
                    {agents.map((agent, index) =>
                      agent.entry ? (
                        <ProviderInstanceIcon
                          key={row.members[index]!.view.sideTurnId}
                          account={agent.entry}
                          className="mr-1 size-3 align-[-2px]"
                        />
                      ) : null,
                    )}
                    <CaptionName>{agents.length} agents</CaptionName>
                  </span>{" "}
                  for reviews
                </>
              )}
            </span>
            <ChevronRightIcon
              aria-hidden
              className={cn("size-3 shrink-0 text-muted-foreground", open && "rotate-90")}
            />
          </span>
          {about.length > 0 && (
            <span className="flex min-w-0 text-xs leading-[18px]" data-review-about="">
              <span className="min-w-0 truncate">{about[0]}</span>
              {about.length > 1 && <span className="shrink-0 whitespace-pre"> · {about[1]}</span>}
            </span>
          )}
        </button>
        {open ? (
          <>
            <p
              className="mt-2 whitespace-pre-wrap wrap-anywhere"
              data-chat-find-body=""
              data-transcript-message-body="true"
            >
              {question.text}
            </p>
            <div className="mt-1.5">
              <RoomReviewTag
                request={question}
                timestampFormat={timestampFormat}
                label="What the reviewer got"
              />
            </div>
          </>
        ) : (
          // Find counts the brief, and opens the row for a match in it.
          <span hidden data-chat-find-folded="" />
        )}
      </div>
    );
  }
  return (
    <div
      data-review-group=""
      data-open-fold={open ? "header" : undefined}
      className="px-1 pt-1 text-right text-muted-foreground"
    >
      <ChatCaption className="mb-0 flex-nowrap justify-end">
        <span className="min-w-0 truncate">to {names}</span>
        <CaptionSeparator />
        <RoomReviewTag
          request={question}
          timestampFormat={timestampFormat}
          label="independent review"
        />
      </ChatCaption>
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="block w-full cursor-pointer text-right text-[13px] leading-5 whitespace-pre-wrap wrap-anywhere hover:text-foreground"
        data-chat-find-body=""
        data-transcript-message-body="true"
      >
        {/* Not on the button: Safari doesn't cut a button's own text to lines. */}
        <span className={cn("block", !open && "line-clamp-2")}>{question.text}</span>
      </button>
      {!open && <span hidden data-chat-find-folded="" />}
    </div>
  );
}

function ReviewArrival({ row }: { row: Extract<TimelineRow, { kind: "review-arrival" }> }) {
  const ctx = use(TimelineRowCtx);
  const view = row.view;
  const agents = messageAgentLabels(ctx.roomAgents, view.question, ctx.agentModelLabeler);
  const live = sideLive(view);
  const askerName = view.askedBy
    ? (agents?.get(roomAgentKey(view.askedBy.participantId))?.name ?? null)
    : null;
  // Open, a question's row says who it answered: the answer is right below.
  // One that ended any other way says how.
  const tail =
    view.kind === "review" || !row.expanded || live
      ? undefined
      : view.state === "answered"
        ? `Answered ${view.askedBy ? (askerName ?? "the agent") : "you"}`
        : (sideStatus(view) ?? sideResult(view));
  const note =
    row.delivery && ctx.queuedFollowUpIds.has(row.delivery.id)
      ? `queued for ${askerName ?? "the caller"}`
      : // Not while stopping: a cancelled answer is not delivered.
        view.state === "answering" &&
          askerName &&
          ctx.openAgentRequestByMessageId.get(view.question.id)?.replyAsMessage
        ? `goes to ${askerName} when done`
        : null;
  // An agent's request says why it ended (a timeout, the agent leaving). A
  // failure keeps the answer's own error.
  const outcomeNote =
    view.kind === "ask" && view.askedBy && view.question.requestOutcome !== "failed"
      ? (describeRoomAgentMessage({
          message: view.question,
          labels: agents ?? null,
          openStatus: null,
        })?.outcomeNote ?? null)
      : null;
  return (
    <div className={row.agentLine ? "pl-4" : "-ml-5"}>
      {row.expanded && (view.answer || view.steps.length > 0) && (
        <span data-review-stem="" className={row.agentLine ? "left-[43px]" : "left-[7px]"} />
      )}
      {row.agentLine && <span data-side-branch="" aria-hidden />}
      <SideRow
        view={view}
        agents={agents ?? null}
        names={ctx.roomAgentNames}
        open={row.expanded}
        note={note}
        {...(tail !== undefined ? { tail } : {})}
        {...(live && ctx.onStopSideAnswer ? { stop: ctx.onStopSideAnswer } : {})}
        toggle={() => ctx.onSetSideAnswerOpen(view.sideTurnId, !row.expanded)}
      />
      {/* Why it ended, above any steps and partial answer. */}
      {row.expanded && !live && (outcomeNote !== null || !view.answer) && (
        <p className="pb-2 pl-6 text-xs wrap-anywhere text-muted-foreground" data-side-outcome="">
          {outcomeNote ?? sideResult(view)}
        </p>
      )}
    </div>
  );
}

function SideStatusTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "side-status" }> }) {
  const { roomAgents, agentModelLabeler, onRevealMessage } = use(TimelineRowCtx);
  // The question names its answerer as it was asked.
  const labels = messageAgentLabels(roomAgents, row.question, agentModelLabeler);
  const name = labels?.get(roomAgentKey(row.participantId))?.name;
  if (row.state === "answered-below") {
    // The main agent went on while this was answered: the answer landed where
    // the chat had got to, and this link leads down to its row.
    return (
      <div className="flex justify-end" data-side-answer-status={row.state}>
        <button
          type="button"
          className="inline-flex max-w-full cursor-pointer items-center gap-1 pr-1 text-xs leading-4 text-muted-foreground transition-colors select-none hover:text-foreground"
          onClick={() => onRevealMessage(row.rowId as MessageId)}
        >
          <ArrowDownIcon aria-hidden className="size-3 shrink-0" />
          Answered below
        </button>
      </div>
    );
  }
  return (
    <p
      className={cn(
        "pr-1 text-right text-xs leading-4",
        row.state === "failed" && !cutByRestart(row.error)
          ? "text-destructive-foreground"
          : "text-muted-foreground",
      )}
      data-side-answer-status={row.state}
    >
      {row.state !== "failed"
        ? `Stopped before ${name ?? "the agent"} finished.`
        : cutByRestart(row.error)
          ? `Threadlines restarted before ${name ?? "the agent"} finished.`
          : `${name ?? "The agent"} couldn't answer${row.error ? `: ${row.error}` : "."}`}
    </p>
  );
}

/**
 * One stretch of the agent's steps between two things it said: the looking
 * around folded into one grey line, the steps worth noticing on lines of their
 * own. The stretch the agent is still on shows its newest steps as they land
 * instead. Steps still running are left to the working row's live line. A turn's
 * agents ride on its answer's footer; a turn that ended without an answer shows
 * them on its first group instead.
 */
const WorkGroupSection = memo(function WorkGroupSection({
  row,
}: {
  row: Extract<MessagesTimelineRow, { kind: "work" }>;
}) {
  const {
    activeThreadEnvironmentId,
    activeThreadId,
    workspaceRoot,
    roomAgentNames,
    turnDiffSummaryByTurnId,
    onOpenAgentsPanel,
    anchorOwnsLiveAgents,
    threadStartCallsByTurn,
    resolvedProviderAuthReconnectIds,
  } = use(TimelineRowCtx);
  const { isWorking } = use(TimelineRowActivityCtx);
  // A sign-in still to do keeps its button in sight: the composer's own
  // sign-in notice stands aside for this step.
  const waitsOnSignIn = row.groupedEntries.some(
    (entry) => entry.authReconnect && !resolvedProviderAuthReconnectIds.has(entry.id),
  );
  const groupedEntries = useMemo(
    () =>
      coalesceFileChangeWorkEntries(
        row.groupedEntries,
        turnDiffSummaryByTurnId,
        workspaceRoot,
        // The stretch the agent is on shows its newest steps: a file it just
        // edited again is one of them.
        row.folded ? "first" : "latest",
      ),
    [row.folded, row.groupedEntries, turnDiffSummaryByTurnId, workspaceRoot],
  );
  // Where the agent started threads of its own: shown as its own record with
  // each thread's live status, outside the steps so a folded group never
  // hides them.
  const threadStartEntries = useMemo(
    () => groupedEntries.filter(isSettledThreadStartEntry),
    [groupedEntries],
  );
  // The ones that leave a record here; a call another call of its turn speaks
  // for leaves none.
  const recordedThreadStartEntries = useMemo(
    () =>
      threadStartEntries.filter((entry) => {
        const turnCalls = threadStartCallsByTurn.get(threadStartTurnKey(entry)) ?? [];
        const call = turnCalls.find((candidate) => candidate.id === entry.id);
        return call === undefined || threadStartCallHasRecord(call, turnCalls);
      }),
    [threadStartCallsByTurn, threadStartEntries],
  );
  // Where the agent created or changed a scheduled task: its own record too.
  const scheduleCallEntries = useMemo(
    () => groupedEntries.filter(isSettledScheduleChangeEntry),
    [groupedEntries],
  );
  const steps = useMemo(
    () =>
      groupedEntries.flatMap((entry) => {
        if (threadStartEntries.includes(entry) || scheduleCallEntries.includes(entry)) return [];
        const step = activityStepFromWorkLogEntry(entry, {
          threadRef:
            activeThreadEnvironmentId && activeThreadId
              ? { environmentId: activeThreadEnvironmentId, threadId: activeThreadId }
              : null,
          workspaceRoot,
          roomAgentNames,
          ...(isFileChangeWorkEntry(entry)
            ? { diff: summarizeWorkEntryDiffStat(entry, turnDiffSummaryByTurnId) }
            : {}),
        });
        return step ? [step] : [];
      }),
    [
      groupedEntries,
      activeThreadId,
      activeThreadEnvironmentId,
      roomAgentNames,
      scheduleCallEntries,
      threadStartEntries,
      turnDiffSummaryByTurnId,
      workspaceRoot,
    ],
  );
  const entriesById = useMemo(
    () => new Map(groupedEntries.map((entry) => [entry.id, entry] as const)),
    [groupedEntries],
  );
  const renderExtras = useCallback(
    (step: ActivityStep) => {
      const entry = entriesById.get(step.id);
      return entry && hasWorkEntryExtras(entry) ? <WorkEntryExtras entry={entry} /> : null;
    },
    [entriesById],
  );
  const turnAgentTracker = useTurnAgentTracker(row.trackerTurnIds, row.trackerAgentSpawnIds);
  const groupSpawner = use(TimelineAgentLabelCtx)(
    row.agentLine?.agent ?? null,
    row.agentLine?.turnId ?? null,
    row.agentLine?.asWritten ?? null,
  )?.entry;
  // While the turn is live, the working row at the tail carries its agents.
  const showTracker =
    turnAgentTracker.summary !== null &&
    onOpenAgentsPanel !== null &&
    !(isWorking && row.inActiveExchange);
  const hasSettledSteps = steps.some((step) => !step.running);

  if (
    !hasSettledSteps &&
    !showTracker &&
    recordedThreadStartEntries.length === 0 &&
    scheduleCallEntries.length === 0
  ) {
    return null;
  }

  return (
    <div className="min-w-0 px-1 pt-0.5" data-work-group="true">
      {/* Heading its agent's stretch, the group names the agent. */}
      {row.agentLine?.heads ? (
        <AgentAuthorLine
          agent={row.agentLine.agent}
          turnId={row.agentLine.turnId}
          asWritten={row.agentLine.asWritten}
        />
      ) : null}
      {showTracker && onOpenAgentsPanel ? (
        <LiveAgentLines
          roster={anchorOwnsLiveAgents ? NO_LIVE_AGENT_LINES : turnAgentTracker.liveRoster}
          summary={turnAgentTracker.summary}
          headingWithoutLines
          threadInstanceId={groupSpawner?.instanceId}
          threadDriverKind={groupSpawner?.driverKind}
          onOpenAgentsPanel={onOpenAgentsPanel}
        />
      ) : null}
      {hasSettledSteps ? (
        <ActivityGroup
          steps={steps}
          renderExtras={renderExtras}
          folded={row.folded && !waitsOnSignIn}
          live={!row.folded}
          listed={row.kept}
          durationMs={row.folded ? stretchDurationMs(row.groupedEntries) : null}
        />
      ) : null}
      {recordedThreadStartEntries.map((entry) => (
        <StartedThreadsRecord key={entry.id} entry={entry} />
      ))}
      {scheduleCallEntries.length > 0 ? (
        <Suspense
          fallback={scheduleCallEntries.map((entry) => (
            <div key={entry.id} aria-hidden="true" className="h-5" />
          ))}
        >
          {scheduleCallEntries.map((entry) => (
            <LazyScheduleCallRecordLine
              key={entry.id}
              activeThreadEnvironmentId={activeThreadEnvironmentId}
              entry={entry}
            />
          ))}
        </Suspense>
      ) : null}
    </div>
  );
});

/** An agent's work on one turn: who it is, a bar per step, and what they add
 *  up to. Its updates are rows of their own (feed.ts). */
function FeedTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "feed" }> }) {
  const { onToggleFeed, onRevealMessage, onOpenTurnDiff, workspaceRoot } = use(TimelineRowCtx);
  const labelOf = use(TimelineAgentLabelCtx);
  const boxRef = useRef<HTMLDivElement>(null);
  const width = useFeedWidth(boxRef);
  const compact = width !== null && width < COMPACT_FEED_PX;
  const facts = useMemo(
    () =>
      readFeedFacts(
        row.groups.flatMap(({ entries, review }) => (review === null ? [entries] : [])),
        { diff: row.wholeTurn ? row.diff : undefined, workspaceRoot },
      ),
    [row.diff, row.groups, row.wholeTurn, workspaceRoot],
  );
  const own = row.groups.filter(({ review }) => review === null);
  const logoOf = (label: RoomAgentLabel | undefined) =>
    label?.entry ? <ProviderInstanceIcon account={label.entry} className="size-[13px]" /> : null;
  const ownLabel = labelOf(
    row.participantId,
    row.agentLine?.turnId ?? row.turnId,
    row.agentLine?.asWritten ?? row.asWritten,
  );
  let updateNumber = 0;
  const groups = row.groups.map(({ id, entries, review }): FeedBarGroup => {
    if (review !== null) {
      const label = labelOf(
        review.participantId,
        null,
        review.answer?.agentModels?.[roomAgentKey(review.participantId)] ?? null,
      );
      return {
        id,
        label: label ? `${label.name}'s answer` : "Another agent's answer",
        agentKey: roomAgentKey(review.participantId),
        logo: logoOf(label),
        entries,
        review: true,
        running: sideLive(review),
        open: false,
      };
    }
    updateNumber += 1;
    return {
      id,
      label: `Update ${updateNumber}, ${pluralize(entries.filter((entry) => feedStep(entry) !== null).length, "step")}`,
      agentKey: roomAgentKey(row.participantId),
      logo: logoOf(ownLabel),
      entries,
      review: false,
      running: row.runningGroupId === id,
      open: row.part === id,
    };
  });
  // One update is all there is to list, so the line opens its steps.
  const only = own.length === 1 && row.updateCount === 1 ? own[0]! : null;
  const listId = only === null ? row.id : feedPartId(row.id, only.id);
  const listOpen = only === null ? row.open : row.part === only.id;
  const steps = only?.entries.filter((entry) => feedStep(entry) !== null).length ?? 0;
  const list = isFeedList(row.part) ? row.part : null;
  const { turnId, diff } = row;
  return (
    <div className="min-w-0 px-1 pt-0.5" data-feed={row.id}>
      <AgentAuthorLine
        agent={row.participantId}
        turnId={row.agentLine?.turnId ?? turnId}
        asWritten={row.agentLine?.asWritten ?? row.asWritten}
        named={row.agentLine?.heads ?? false}
        end={
          <button
            type="button"
            className="relative ml-auto flex shrink-0 items-center gap-[5px] pl-2 text-xs leading-5 text-muted-foreground tabular-nums transition-colors duration-150 select-none hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-y-2 pointer-coarse:after:inset-x-0"
            aria-expanded={listOpen}
            onClick={() => onToggleFeed(listId, !listOpen)}
            data-feed-toggle="true"
          >
            {only === null ? pluralize(row.updateCount, "update") : pluralize(steps, "step")}
            <ChevronRightIcon
              className={cn(
                "size-3 shrink-0 transition-transform duration-150",
                listOpen && "rotate-90",
              )}
              aria-hidden="true"
            />
          </button>
        }
      />
      <div ref={boxRef} className="min-w-0">
        {row.incomplete || groups.length === 0 ? null : (
          <>
            <FeedBars
              groups={groups}
              width={width}
              onOpenGroup={(id) => {
                const review = row.groups.find((group) => group.id === id)?.review;
                if (review) onRevealMessage(reviewTarget(review));
                else onToggleFeed(feedPartId(row.id, id), row.part !== id);
              }}
              onOpenList={() => onToggleFeed(listId, !listOpen)}
            />
            {own.length > 0 ? (
              <div data-open-fold={list === null ? undefined : "header"}>
                <FeedWords
                  facts={facts}
                  live={row.live}
                  endsChat={row.endsChat}
                  compact={compact}
                  open={list}
                  onOpen={(part) => onToggleFeed(feedPartId(row.id, part), list !== part)}
                />
                {list === null ? null : (
                  <div className="pb-2.5" data-feed-list={list}>
                    <div className="border-l border-border pl-3">
                      {list === "files" ? (
                        <FeedFiles
                          files={facts.files}
                          onOpenFile={
                            turnId !== null && diff !== undefined
                              ? (path) => onOpenTurnDiff(turnId, path)
                              : null
                          }
                        />
                      ) : (
                        <FeedSteps entries={list === "failed" ? facts.failed : facts.warnings} />
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** Its answer, or without one the line that says how it ended. */
function reviewTarget(review: SideAnswerView): MessageId {
  if (review.answer) return review.answer.id;
  return sideLive(review) ? review.question.id : (sideRowId(review.sideTurnId) as MessageId);
}

/** An update of a Feed that has left its place as the one its agent is on. */
function FeedUpdateTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "feed-update" }> }) {
  const { onToggleFeed, workspaceRoot } = use(TimelineRowCtx);
  const images = useMemo(() => feedImages(row.entries), [row.entries]);
  return (
    <div
      className="min-w-0 px-1"
      data-feed-update={row.partId}
      data-feed-update-of={row.under === "note" ? undefined : row.updateId}
    >
      <FeedUpdate
        noteText={row.note?.text ?? null}
        entries={row.entries}
        workspaceRoot={workspaceRoot}
        durationMs={row.durationMs}
        open={row.open}
        under={row.under}
        thumbnails={
          !row.open && images.length > 0
            ? images
                .slice(0, 2)
                .map((image) => (
                  <TimelineImagePreviewTile
                    key={image.id}
                    image={image}
                    images={images}
                    thumbnailClassName="h-[38px] w-[52px]"
                  />
                ))
            : null
        }
        onToggle={() => onToggleFeed(row.partId, !row.open)}
      >
        <FeedPictures images={images} />
        <FeedSteps entries={row.entries} />
      </FeedUpdate>
    </div>
  );
}

/** Steps of the update an agent is on, under what they showed. */
function FeedTail({ row }: { row: Extract<TimelineRow, { kind: "work" }> }) {
  const { onToggleFeed } = use(TimelineRowCtx);
  const { listed, behind, pictured } = useMemo(
    () => (row.feedTail ? feedTailSteps(row.groupedEntries, row.feedTail) : NO_FEED_TAIL_STEPS),
    [row.feedTail, row.groupedEntries],
  );
  const images = useMemo(() => feedImages(pictured), [pictured]);
  if (listed.length === 0) return null;
  const open = row.feedTail?.open === true;
  return (
    <div className="min-w-0 px-1 pt-0.5" data-work-group="true" data-feed-tail="true">
      <FeedPictures images={images} />
      <FeedSteps
        entries={listed}
        behind={behind}
        pictured={pictured}
        behindOpen={open}
        onToggleBehind={() => onToggleFeed(row.id, !open)}
      />
    </div>
  );
}

const NO_FEED_TAIL_STEPS: ReturnType<typeof feedTailSteps> = {
  listed: [],
  behind: [],
  pictured: [],
};
const NO_ENTRIES: ReadonlyArray<TimelineWorkEntry> = [];

/** Every step on a line of its own, which opens into the exact call. An edit
 *  whose agent counted no lines takes them from the turn's diff, unless the
 *  same file is edited again here: each line would then claim them all. The
 *  ones `behind` come after them, on one line that opens. With `pictured`, a
 *  step that is not among those shows its pictures under its line. */
function FeedSteps({
  entries,
  behind = NO_ENTRIES,
  pictured,
  behindOpen = false,
  onToggleBehind,
}: {
  entries: ReadonlyArray<TimelineWorkEntry>;
  behind?: ReadonlyArray<TimelineWorkEntry>;
  pictured?: ReadonlyArray<TimelineWorkEntry>;
  behindOpen?: boolean;
  onToggleBehind?: () => void;
}) {
  const {
    activeThreadEnvironmentId,
    activeThreadId,
    workspaceRoot,
    roomAgentNames,
    turnDiffSummaryByTurnId,
  } = use(TimelineRowCtx);
  const { steps, stepsBehind, imagesByStep } = useMemo(() => {
    const imagesByStep = new Map<string, ReadonlyArray<TimelineImagePreviewItem>>();
    const drawn = (from: ReadonlyArray<TimelineWorkEntry>) =>
      from
        .filter(
          (entry) =>
            !isCheckpointFileList(entry) && !isRecordedCall(entry) && !isRestartStop(entry),
        )
        .map((entry) => withInferredFileChangePaths(entry, turnDiffSummaryByTurnId));
    const listed = drawn(entries);
    const held = drawn(behind);
    const editsByPath = new Map<string, number>();
    for (const entry of [...listed, ...held]) {
      if (!isFileChangeWorkEntry(entry)) continue;
      for (const path of dedupeChangedFilePaths(entry.changedFiles)) {
        const key = normalizeDiffMatchPath(path);
        editsByPath.set(key, (editsByPath.get(key) ?? 0) + 1);
      }
    }
    const toSteps = (entry: TimelineWorkEntry) => {
      const editedOnce = (entry.changedFiles ?? []).every(
        (path) => editsByPath.get(normalizeDiffMatchPath(path)) === 1,
      );
      const step = activityStepFromWorkLogEntry(entry, {
        threadRef: activeThreadId
          ? { environmentId: activeThreadEnvironmentId, threadId: activeThreadId }
          : null,
        workspaceRoot,
        roomAgentNames,
        ...(isFileChangeWorkEntry(entry) && editedOnce
          ? { diff: summarizeWorkEntryDiffStat(entry, turnDiffSummaryByTurnId) }
          : {}),
      });
      if (step === null) return [];
      if (pictured && entry.images?.length && !pictured.some(({ id }) => id === entry.id)) {
        imagesByStep.set(step.id, feedImages([entry]));
      }
      return [step];
    };
    return { steps: listed.flatMap(toSteps), stepsBehind: held.flatMap(toSteps), imagesByStep };
  }, [
    activeThreadEnvironmentId,
    activeThreadId,
    behind,
    entries,
    pictured,
    roomAgentNames,
    turnDiffSummaryByTurnId,
    workspaceRoot,
  ]);
  const renderExtras = useCallback(
    (step: ActivityStep) => {
      const images = imagesByStep.get(step.id);
      return images ? <FeedPictures images={images} /> : null;
    },
    [imagesByStep],
  );
  return (
    <ActivityGroup
      steps={steps}
      listed
      renderExtras={renderExtras}
      behind={
        onToggleBehind === undefined
          ? undefined
          : { steps: stepsBehind, open: behindOpen, onToggle: onToggleBehind }
      }
    />
  );
}

function FeedPictures({ images }: { images: ReadonlyArray<TimelineImagePreviewItem> }) {
  return images.length === 0 ? null : (
    <div className="flex gap-1.5 overflow-x-auto pb-[7px] [scrollbar-width:none]">
      {images.map((image) => (
        <TimelineImagePreviewTile
          key={image.id}
          image={image}
          images={images}
          thumbnailClassName="h-[52px] max-w-[132px] min-w-9"
        />
      ))}
    </div>
  );
}

function feedImages(
  entries: ReadonlyArray<TimelineWorkEntry>,
): ReadonlyArray<TimelineImagePreviewItem> {
  return [
    ...new Map(
      entries.flatMap((entry) => (entry.images ?? []).map((image) => [image.id, image] as const)),
    ).values(),
  ];
}

/** A finished `schedule_create` or `schedule_update` call: the steps leave it to its own record. */
function isSettledScheduleChangeEntry(entry: TimelineWorkEntry): boolean {
  if (entry.executionState === "running") return false;
  const tool = threadlinesRoomToolOf(entry);
  return tool === "schedule_create" || tool === "schedule_update";
}

/**
 * Where the agent started threads of its own (child threads): one line for
 * the call, then each thread with its live status, a click from its chat. In
 * "Ask me first", the line also says how the user answered. When the calls'
 * results do not say which threads are whose, the turn's last call speaks
 * for all of them (describeThreadStartCall).
 */
function StartedThreadsRecord({ entry }: { entry: TimelineWorkEntry }) {
  const ctx = use(TimelineRowCtx);
  const turnId = entry.turnId ?? null;
  const startedInTurn = useChildThreadsStartedIn(
    ctx.activeThreadEnvironmentId,
    ctx.activeThreadId,
    turnId,
  );
  const requests = useChildRequestState(ctx.activeThreadEnvironmentId, ctx.activeThreadId);
  const remoteChildren = useRemoteChildren(ctx.activeThreadEnvironmentId, ctx.activeThreadId);
  const computerLabel = useComputerLabel();
  const listRef = useRef<HTMLUListElement>(null);
  const record = useMemo(() => {
    const turnCalls = ctx.threadStartCallsByTurn.get(threadStartTurnKey(entry)) ?? [];
    const call = turnCalls.find((candidate) => candidate.id === entry.id) ?? {
      id: entry.id,
      turnId,
      result: parseThreadStartResult(entry.toolResult ?? entry.outputPreview),
    };
    return describeThreadStartCall({
      call,
      turnCalls: turnCalls.length > 0 ? turnCalls : [call],
      startedInTurn,
      openRequests: requests?.open ?? [],
      remoteChildren,
      computerLabel,
    });
  }, [
    computerLabel,
    ctx.threadStartCallsByTurn,
    entry,
    remoteChildren,
    requests,
    startedInTurn,
    turnId,
  ]);
  // A thread started after the record is on screen draws in; the rest don't.
  useAgentLineEntrances(listRef, [
    ...(record?.threads.map((thread) => thread.id) ?? []),
    ...(record?.remoteThreads.map((child) => child.threadId) ?? []),
  ]);
  if (record === null) {
    return null;
  }
  const { heading, outcome, threads, remoteThreads } = record;
  const lineCount = threads.length + remoteThreads.length;
  return (
    // A container, so a narrow record drops each line's "on {computer}".
    <div className="@container/started-threads min-w-0" data-started-threads={entry.id}>
      <div
        className="flex h-5 min-w-0 items-center gap-[7px] text-xs leading-5 text-foreground/80"
        data-agent-rail-head={lineCount > 0 ? "true" : undefined}
      >
        <GitForkIcon
          aria-hidden
          viewBox={RAIL_HEAD_ICON_VIEWBOX}
          className="size-3 shrink-0 text-muted-foreground/60"
        />
        <span className="min-w-0 truncate" data-started-threads-heading>
          {heading}
        </span>
        {outcome !== null ? (
          <>
            <span className="shrink-0 text-muted-foreground/50">·</span>
            <span className="shrink-0 text-muted-foreground" data-started-threads-outcome>
              {outcome}
            </span>
          </>
        ) : null}
      </div>
      {lineCount > 0 ? (
        <ul ref={listRef}>
          {threads.map((thread, index) => (
            <StartedThreadLine key={thread.id} thread={thread} last={index === lineCount - 1} />
          ))}
          {remoteThreads.map((child, index) => (
            <RemoteStartedThreadLine
              key={`${child.environmentId}:${child.threadId}`}
              child={child}
              last={threads.length + index === lineCount - 1}
            />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** A started thread's line, local or on a linked computer. */
const STARTED_THREAD_LINE_CLASS =
  "group/started-thread flex h-[22px] w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-xs leading-[22px] text-foreground/85 outline-none transition-colors duration-150 hover:text-foreground focus-ring disabled:cursor-default disabled:hover:text-foreground/85";

/** A started thread's face ring: how the thread stands, in the colors a
 *  subagent's face uses. */
function startedThreadFaceStatus(
  status: ThreadStatusPill | null,
  latestTurnState: OrchestrationLatestTurnState | undefined,
): AgentBranchStatus {
  switch (status?.label) {
    case "Working":
    case "Starting":
    case "Answering":
    case "Switching accounts":
    case "Waiting":
      return "running";
    case "Pending Approval":
    case "Awaiting Input":
    case "Plan Ready":
    case "Goal Blocked":
    case "Goal Budget":
    case "Goal Stopped":
      return "waiting";
    case "Failed":
      return "failed";
    case "Checking back":
    case "Continues at reset":
      return "stopped";
    default:
      // At rest: how its last turn ended. One that has not run a turn yet
      // rests in the muted ring rather than claiming a finish.
      return latestTurnState === "completed"
        ? "completed"
        : latestTurnState === "error"
          ? "failed"
          : "stopped";
  }
}

/** A remote child's face ring, from the status word its parent last heard. */
function remoteChildFaceStatus(phase: string): AgentBranchStatus {
  switch (phase) {
    case "working":
    case "waiting":
    case "sending":
    case "accepted":
    case "setting_up":
      return "running";
    case "needs the user":
    case "awaiting_approval":
      return "waiting";
    case "failed":
      return "failed";
    default:
      return "completed";
  }
}

/** What a started thread's face shows, in words for a screen reader. */
function StartedThreadStatusLabel({ label }: { label: string | undefined }) {
  return (
    <span className="sr-only" data-started-thread-status-label="true">
      {label ?? "Finished"}
    </span>
  );
}

/** "on Studio PC": which computer a started thread runs on, dropped when the
 *  record is too narrow to give it room. */
function StartedThreadComputer({ computer }: { computer: string }) {
  return (
    <span className="min-w-0 shrink-[2] truncate text-muted-foreground transition-colors duration-150 group-hover/started-thread:text-foreground @max-[340px]/started-threads:hidden">
      on {computer}
    </span>
  );
}

/**
 * A thread the agent started on a linked computer: the real thread when the
 * app has that computer's threads, else the parent's record of it, with its
 * last known status, which opens it read through the link where this
 * thread's computer does that (LinkedThreadView). Either way it says which
 * computer.
 */
function RemoteStartedThreadLine({ child, last }: { child: RemoteChildThread; last: boolean }) {
  const { activeThreadEnvironmentId, onOpenThread } = use(TimelineRowCtx);
  const computerLabel = useComputerLabel();
  const readsLinked = useConnectedComputerCapability(activeThreadEnvironmentId, "linkedThreadRead");
  const thread = useStore(
    (state) =>
      selectEnvironmentState(state, child.environmentId).sidebarThreadSummaryById[child.threadId],
  );
  const computer = computerLabel(child.environmentId, child.label);
  if (thread !== undefined) {
    return <StartedThreadLine thread={thread} computer={computer} last={last} />;
  }
  const entry = { ...remoteChildStanding(child), computerLabel: computer };
  return (
    <li>
      <button
        type="button"
        className={STARTED_THREAD_LINE_CLASS}
        disabled={!readsLinked || onOpenThread === null}
        data-started-thread={child.threadId}
        data-agent-line-id={child.threadId}
        data-agent-rail-line={last ? "end" : "through"}
        onClick={() => onOpenThread?.(child.threadId, child.environmentId, "linked")}
      >
        <AgentLineFace
          status={entry.status ? remoteChildFaceStatus(entry.phase) : "completed"}
          provider={null}
          threadInstanceId={null}
          threadDriverKind={null}
        />
        <StartedThreadStatusLabel label={entry.status?.label} />
        <span className="min-w-0 truncate font-medium">{child.title}</span>
        <StartedThreadComputer computer={computer} />
        <AgentLineGoArrow groupClassName="group-hover/started-thread:opacity-100 group-disabled/started-thread:hidden" />
        {entry.status ? (
          <span className="ms-auto shrink-0 ps-1.5 text-muted-foreground transition-colors duration-150 group-hover/started-thread:text-foreground">
            {remoteChildStatusText(entry)}
          </span>
        ) : null}
      </button>
    </li>
  );
}

/**
 * One thread the agent started: its face, title and status, opening its
 * chat. `computer` names the linked computer it runs on, when it does. A
 * thread at work shows its clock alone; the face already says it works.
 */
function StartedThreadLine({
  thread,
  computer,
  last,
}: {
  thread: SidebarThreadSummary;
  computer?: string;
  last: boolean;
}) {
  const { onOpenThread, activeThreadEnvironmentId } = use(TimelineRowCtx);
  const status = resolveThreadStatusPill({
    thread: { ...thread, ...(thread.lastSeenAt ? { lastVisitedAt: thread.lastSeenAt } : {}) },
  });
  const resting =
    thread.latestTurn?.state === "completed"
      ? "finished"
      : thread.latestTurn?.state === "interrupted"
        ? "stopped"
        : undefined;
  const clockStartedAt = threadWorkingClockStartedAt(thread, status);
  const provider = resolveSessionProviderRef(thread.session);
  return (
    <li>
      <button
        type="button"
        className={STARTED_THREAD_LINE_CLASS}
        disabled={onOpenThread === null}
        data-started-thread={thread.id}
        data-agent-line-id={thread.id}
        data-agent-rail-line={last ? "end" : "through"}
        onClick={() =>
          onOpenThread?.(
            thread.id,
            thread.environmentId === activeThreadEnvironmentId ? undefined : thread.environmentId,
          )
        }
      >
        <AgentLineFace
          status={startedThreadFaceStatus(status, thread.latestTurn?.state)}
          provider={null}
          threadInstanceId={provider.instanceId}
          threadDriverKind={provider.driverKind}
          environmentId={thread.environmentId}
        />
        <StartedThreadStatusLabel label={status?.label} />
        <span className="min-w-0 truncate font-medium">{thread.title}</span>
        {computer !== undefined ? <StartedThreadComputer computer={computer} /> : null}
        <AgentLineGoArrow groupClassName="group-hover/started-thread:opacity-100 group-disabled/started-thread:hidden" />
        <span
          className="ms-auto flex shrink-0 items-center ps-1.5"
          data-started-thread-status="true"
        >
          {clockStartedAt !== null ? (
            <AgentLineClock
              startedAt={clockStartedAt}
              className="group-hover/started-thread:text-foreground"
            />
          ) : (
            <ThreadStatusText
              thread={thread}
              status={status?.label === "Completed" ? null : status}
              resting={resting}
              restingClassName="text-muted-foreground/50 transition-colors duration-150 group-hover/started-thread:text-foreground"
            />
          )}
        </span>
      </button>
    </li>
  );
}

function hasWorkEntryExtras(entry: TimelineWorkEntry): boolean {
  return Boolean(entry.authReconnect || entry.mcpAuthReconnect || (entry.images?.length ?? 0) > 0);
}

/** What a step shows beyond its line: a sign-in card to act on, or the
 *  images it produced. */
function WorkEntryExtras({ entry }: { entry: TimelineWorkEntry }) {
  const {
    onRunProviderAuthReconnect,
    resolvedProviderAuthReconnectIds,
    mcpAuthReconnectStatusByServerName,
    onRunMcpAuthReconnect,
  } = use(TimelineRowCtx);
  const images = entry.images ?? [];
  return (
    <>
      {entry.authReconnect ? (
        <ProviderAuthReconnectCard
          action={entry.authReconnect}
          resolved={resolvedProviderAuthReconnectIds.has(entry.id)}
          {...(onRunProviderAuthReconnect ? { onRun: onRunProviderAuthReconnect } : {})}
        />
      ) : null}
      {entry.mcpAuthReconnect ? (
        <McpAuthReconnectCard
          action={entry.mcpAuthReconnect}
          status={mcpAuthReconnectStatusByServerName.get(entry.mcpAuthReconnect.serverName)}
          {...(onRunMcpAuthReconnect ? { onRun: onRunMcpAuthReconnect } : {})}
        />
      ) : null}
      {images.length > 0 ? (
        <TimelineImagePreviewGrid
          images={images}
          className="max-w-[420px]"
          imageClassName="max-h-[260px] object-contain"
        />
      ) : null}
    </>
  );
}

/** No live lines: a group whose turn's working row draws them. */
const NO_LIVE_AGENT_LINES: LiveAgentStatusRoster = { rows: [], hiddenCount: 0 };

interface TurnAgentTracker {
  readonly summary: TurnAgentSummary | null;
  readonly liveRoster: LiveAgentStatusRoster;
}

/** The turn's agents, resolved from the turns this group owns the tracker for —
 *  which is only the turns that started in it, so a turn with several activity
 *  groups shows one tracker rather than the same one repeated down the turn.
 *  Derived once by the group so the receipt and the group's own render decision
 *  cannot disagree about whether there is a tracker to show. */
function useTurnAgentTracker(
  trackerTurnIds: ReadonlyArray<TurnId>,
  trackerAgentSpawnIds: ReadonlyArray<string> = [],
): TurnAgentTracker {
  const turnSubagents = useTurnAgents(trackerTurnIds, trackerAgentSpawnIds);
  return {
    // An empty selection summarizes to null on its own, so a turn that ran no
    // agents has no tracker whether or not the thread has agent state at all.
    summary: summarizeTurnAgents(turnSubagents),
    liveRoster: formatLiveAgentStatusRows(turnSubagents, Number.POSITIVE_INFINITY),
  };
}

/** The agents a tracker names: its turns' agents, or a turnless group's by
 *  spawn id, the live record first and the thread's history after it. */
function useTurnAgents(
  trackerTurnIds: ReadonlyArray<TurnId>,
  trackerAgentSpawnIds: ReadonlyArray<string> = [],
): ReadonlyArray<SubagentProgressItem> {
  const turnAgents = use(TimelineTurnAgentsCtx);
  const turnIds = useMemo(() => new Set(trackerTurnIds), [trackerTurnIds]);
  const spawnCallIds = useMemo(() => new Set(trackerAgentSpawnIds), [trackerAgentSpawnIds]);
  return useMemo(
    () =>
      turnAgents
        ? selectTurnAgents({
            live: turnAgents.subagents,
            history: turnAgents.history,
            turnIds,
            spawnCallIds,
          })
        : [],
    [turnAgents, turnIds, spawnCallIds],
  );
}

/**
 * Edits to the same file within a stretch read as one step. `placement` says
 * where that step sits: where the file was first edited, or where it was
 * edited last. Either way it keeps the first edit's id.
 */
function coalesceFileChangeWorkEntries(
  entries: ReadonlyArray<TimelineWorkEntry>,
  turnDiffSummaryByTurnId: ReadonlyMap<TurnId, TurnDiffSummary>,
  workspaceRoot: string | undefined,
  placement: "first" | "latest",
): TimelineWorkEntry[] {
  const coalesced: Array<TimelineWorkEntry | null> = [];
  const indexByKey = new Map<string, number>();

  for (const entry of entries) {
    const enrichedEntry = withInferredFileChangePaths(entry, turnDiffSummaryByTurnId);
    const key = fileChangeCoalesceKey(enrichedEntry, turnDiffSummaryByTurnId, workspaceRoot);
    if (!key) {
      coalesced.push(enrichedEntry);
      continue;
    }

    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, coalesced.length);
      coalesced.push(enrichedEntry);
      continue;
    }

    const previous = coalesced[existingIndex];
    if (!previous) {
      coalesced.push(enrichedEntry);
      continue;
    }
    const merged = mergeFileChangeWorkEntries(previous, enrichedEntry, workspaceRoot);
    if (placement === "first") {
      coalesced[existingIndex] = merged;
    } else {
      coalesced[existingIndex] = null;
      indexByKey.set(key, coalesced.length);
      coalesced.push(merged);
    }
  }

  return coalesced.filter((entry) => entry !== null);
}

function withInferredFileChangePaths(
  entry: TimelineWorkEntry,
  turnDiffSummaryByTurnId: ReadonlyMap<TurnId, TurnDiffSummary>,
): TimelineWorkEntry {
  if (!isFileChangeWorkEntry(entry) || (entry.changedFiles?.length ?? 0) > 0) {
    return entry;
  }
  // A running edit that hasn't revealed its target (tool input still
  // streaming) must not adopt the turn's accumulated file list: that pins
  // the previous edits' files — and their whole-turn +/- totals — onto an
  // unrelated in-flight row.
  if (entry.executionState === "running") {
    return entry;
  }

  const turnSummary = resolveWorkEntryTurnDiffSummary(entry, turnDiffSummaryByTurnId);
  if (!turnSummary || turnSummary.files.length === 0) {
    return entry;
  }

  return {
    ...entry,
    changedFiles: dedupeChangedFilePaths(turnSummary.files.map((file) => file.path)),
  };
}

function fileChangeCoalesceKey(
  entry: TimelineWorkEntry,
  turnDiffSummaryByTurnId: ReadonlyMap<TurnId, TurnDiffSummary>,
  workspaceRoot: string | undefined,
): string | null {
  if (!isFileChangeWorkEntry(entry)) {
    return null;
  }
  if (entry.executionState === "running" || entry.executionState === "failed") {
    return null;
  }

  const changedFiles = dedupeChangedFilePaths(entry.changedFiles, workspaceRoot);
  if (changedFiles.length === 0) {
    return null;
  }

  const turnSummary = resolveWorkEntryTurnDiffSummary(entry, turnDiffSummaryByTurnId);
  const turnKey = entry.turnId ?? turnSummary?.turnId ?? "unkeyed";
  const pathKey = changedFiles
    .map((filePath) => normalizeFileChangeCoalescePath(filePath, workspaceRoot))
    .filter((filePath) => filePath.length > 0)
    .toSorted()
    .join("\u001e");
  if (!pathKey) {
    return null;
  }

  return ["file-change", turnKey, pathKey].join("\u001f");
}

function normalizeFileChangeCoalescePath(
  filePath: string,
  workspaceRoot: string | undefined,
): string {
  return normalizeDiffMatchPath(formatWorkspaceRelativePath(filePath, workspaceRoot));
}

function mergeFileChangeWorkEntries(
  previous: TimelineWorkEntry,
  next: TimelineWorkEntry,
  workspaceRoot: string | undefined,
): TimelineWorkEntry {
  const changedFiles = dedupeChangedFilePaths(
    [...(previous.changedFiles ?? []), ...(next.changedFiles ?? [])],
    workspaceRoot,
  );
  const changedFileStats = sumChangedFileStats(previous.changedFileStats, next.changedFileStats);
  const executionState = next.executionState ?? previous.executionState;
  return {
    ...previous,
    ...next,
    id: previous.id,
    createdAt: previous.createdAt,
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(changedFileStats.length > 0 ? { changedFileStats } : {}),
    ...(executionState ? { executionState } : {}),
    ...(previous.turnId && !next.turnId ? { turnId: previous.turnId } : {}),
  };
}

/** Distinct edits coalesced into one row are separate diffs against the same
 *  file, so their +/- counts add up (unlike lifecycle updates of one call,
 *  which replace each other upstream). */
function sumChangedFileStats(
  previous: TimelineWorkEntry["changedFileStats"],
  next: TimelineWorkEntry["changedFileStats"],
): NonNullable<TimelineWorkEntry["changedFileStats"]>[number][] {
  const byPath = new Map<string, NonNullable<TimelineWorkEntry["changedFileStats"]>[number]>();
  for (const stat of previous ?? []) {
    byPath.set(normalizeDiffMatchPath(stat.path), stat);
  }
  for (const stat of next ?? []) {
    const key = normalizeDiffMatchPath(stat.path);
    const existing = byPath.get(key);
    byPath.set(
      key,
      existing
        ? {
            ...existing,
            additions: existing.additions + stat.additions,
            deletions: existing.deletions + stat.deletions,
          }
        : stat,
    );
  }
  return [...byPath.values()];
}

function isFileChangeWorkEntry(
  entry: Pick<TimelineWorkEntry, "changedFiles" | "itemType" | "requestKind">,
): boolean {
  return (
    entry.itemType === "file_change" ||
    entry.requestKind === "file-change" ||
    (entry.changedFiles?.length ?? 0) > 0
  );
}

function dedupeChangedFilePaths(
  paths: ReadonlyArray<string> | undefined,
  workspaceRoot?: string | undefined,
): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const path of paths ?? []) {
    const trimmedPath = path.trim();
    const key =
      workspaceRoot === undefined
        ? normalizeDiffMatchPath(trimmedPath)
        : normalizeFileChangeCoalescePath(trimmedPath, workspaceRoot);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(trimmedPath);
  }
  return deduped;
}

/** Subscribes directly to the UI state store for expand/collapse state,
 *  so toggling re-renders only this component — not the entire list. */
const AssistantChangedFilesSection = memo(function AssistantChangedFilesSection({
  turnSummary,
  isTurnInProgress,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  turnSummary: TurnDiffSummary | undefined;
  isTurnInProgress: boolean;
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
}) {
  if (!turnSummary) return null;
  if (isTurnInProgress) return null;
  const checkpointFiles = turnSummary.files;
  if (checkpointFiles.length === 0) return null;

  return (
    <AssistantChangedFilesSectionInner
      turnSummary={turnSummary}
      checkpointFiles={checkpointFiles}
      routeThreadKey={routeThreadKey}
      resolvedTheme={resolvedTheme}
      onOpenTurnDiff={onOpenTurnDiff}
    />
  );
});

/** Inner component that only mounts when there are actual changed files,
 *  so the store subscription is unconditional (no hooks after early return). */
function AssistantChangedFilesSectionInner({
  turnSummary,
  checkpointFiles,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  turnSummary: TurnDiffSummary;
  checkpointFiles: TurnDiffSummary["files"];
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
}) {
  const defaultTreeExpanded = useSettings((settings) => settings.chatChangedFilesDefaultExpanded);
  const allDirectoriesExpanded = useUiStateStore(
    (store) =>
      store.threadChangedFilesExpandedById[routeThreadKey]?.[turnSummary.turnId] ??
      defaultTreeExpanded,
  );
  const setExpanded = useUiStateStore((store) => store.setThreadChangedFilesExpanded);
  const summaryStat = summarizeTurnDiffStats(checkpointFiles);
  const changedFileCountLabel = String(checkpointFiles.length);

  return (
    <div className="mt-2 surface-group p-2.5">
      {/* Wraps rather than overflowing. With the browser and source control
          both open the chat column gets narrow, and a row that cannot wrap
          pushes its buttons out of the card instead of under the label. */}
      <StickyGroupHeader className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <p className="min-w-0 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
          <span>Turn changes ({changedFileCountLabel})</span>
          {hasNonZeroStat(summaryStat) && (
            <>
              <span className="mx-1">/</span>
              <span className="font-mono font-normal tabular-nums tracking-normal">
                <DiffStatLabel
                  additions={summaryStat.additions}
                  deletions={summaryStat.deletions}
                />
              </span>
            </>
          )}
        </p>
        <div className="ms-auto flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-scroll-anchor-ignore
            aria-expanded={allDirectoriesExpanded}
            onClick={() =>
              setExpanded(
                routeThreadKey,
                turnSummary.turnId,
                !allDirectoriesExpanded,
                defaultTreeExpanded,
              )
            }
          >
            {allDirectoriesExpanded ? "Collapse tree" : "Expand tree"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-scroll-anchor-ignore
            onClick={() => onOpenTurnDiff(turnSummary.turnId)}
          >
            View turn diff
          </Button>
        </div>
      </StickyGroupHeader>
      <ChangedFilesTree
        key={`changed-files-tree:${turnSummary.turnId}`}
        turnId={turnSummary.turnId}
        files={checkpointFiles}
        allDirectoriesExpanded={allDirectoriesExpanded}
        resolvedTheme={resolvedTheme}
        onOpenTurnDiff={onOpenTurnDiff}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Leaf components
// ---------------------------------------------------------------------------

const UserMessageTerminalContextInlineLabel = memo(
  function UserMessageTerminalContextInlineLabel(props: { context: ParsedTerminalContextEntry }) {
    const tooltipText =
      props.context.body.length > 0
        ? `${props.context.header}\n${props.context.body}`
        : props.context.header;

    return <TerminalContextInlineChip label={props.context.header} tooltipText={tooltipText} />;
  },
);

const UserMessageTranscriptHighlightInlineLabel = memo(
  function UserMessageTranscriptHighlightInlineLabel(props: {
    context: ParsedTranscriptHighlightContextEntry;
  }) {
    const preview = formatTranscriptHighlightContextPreview(props.context);
    const roleWord = transcriptHighlightRoleWord(props.context.sourceRole);

    return (
      <Popover>
        <PopoverTrigger
          openOnHover
          delay={200}
          closeDelay={0}
          render={
            <button
              type="button"
              aria-label={`View note on highlighted ${roleWord} text`}
              className="inline-flex max-w-56 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background/55 px-2 py-0.5 text-[11px] leading-5 text-muted-foreground/85 outline-none transition-colors hover:text-foreground focus-ring"
            >
              <SquarePenIcon className="size-3.5 shrink-0 opacity-70" />
              <span className="min-w-0 truncate">{`"${preview}"`}</span>
            </button>
          }
        />
        <PopoverPopup align="start" sideOffset={6} className="w-72 max-w-[calc(100vw-2rem)]">
          <TranscriptHighlightContextCard context={props.context}>
            <div className="flex flex-col gap-1.5">
              <span className={TRANSCRIPT_HIGHLIGHT_CARD_LABEL_CLASS_NAME}>Your note</span>
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-xs leading-snug text-foreground">
                {props.context.note}
              </p>
            </div>
          </TranscriptHighlightContextCard>
        </PopoverPopup>
      </Popover>
    );
  },
);

/** A picked element read back out of a sent message, keyed for rendering. */
interface SentPickedElementEntry {
  id: string;
  createdAt: string;
  context: PickedElementContext;
}

/**
 * The same chip the composer showed for this element, minus what no longer
 * applies: the message is sent, so the note reads as it was said and nothing
 * is removable. The way back to the element on the page stays.
 */
const UserMessagePickedElementChip = memo(function UserMessagePickedElementChip(props: {
  entry: SentPickedElementEntry;
}) {
  const ctx = use(TimelineRowCtx);
  const revealPickedElement = ctx.onRevealPickedElement;
  const threadId = ctx.activeThreadId;
  const { id, createdAt, context } = props.entry;
  const onReveal =
    revealPickedElement === undefined || threadId === null || context.url.startsWith("device://")
      ? undefined
      : () => revealPickedElement({ ...context, id, threadId, createdAt });
  return <PickedElementContextChip context={context} chipId={id} onReveal={onReveal} />;
});

/** The group chip on a sent message: read-only, but every member's way back
 *  to the page stays clickable. */
const UserMessagePickedElementGroupChip = memo(function UserMessagePickedElementGroupChip(props: {
  entries: SentPickedElementEntry[];
}) {
  const ctx = use(TimelineRowCtx);
  const revealPickedElement = ctx.onRevealPickedElement;
  const threadId = ctx.activeThreadId;
  const first = props.entries[0];
  if (first === undefined) {
    return null;
  }
  const onRevealMember =
    revealPickedElement === undefined ||
    threadId === null ||
    props.entries.every((entry) => entry.context.url.startsWith("device://"))
      ? undefined
      : (index: number) => {
          const entry = props.entries[index];
          if (entry === undefined || entry.context.url.startsWith("device://")) {
            return;
          }
          revealPickedElement({
            ...entry.context,
            id: entry.id,
            threadId,
            createdAt: entry.createdAt,
          });
        };
  return (
    <PickedElementContextGroupChip
      contexts={props.entries.map((entry) => entry.context)}
      chipId={first.id}
      onRevealMember={onRevealMember}
    />
  );
});

const UserMessageDrawingInlineLabel = memo(function UserMessageDrawingInlineLabel(props: {
  entry: ParsedDrawingContextEntry;
}) {
  const descriptor = formatParsedDrawingDescriptor(props.entry);
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={200}
        closeDelay={0}
        render={
          <button
            type="button"
            aria-label={`View ${descriptor}`}
            className="inline-flex max-w-56 cursor-pointer items-center gap-1.5 rounded-md border border-border/70 bg-accent/40 py-1 px-2 text-[12px] font-medium leading-tight text-foreground outline-none transition-colors hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring"
          >
            <PencilIcon className="size-3 shrink-0 text-muted-foreground/70" />
            <span className="min-w-0 truncate">{descriptor}</span>
            {props.entry.note === null ? null : (
              <span
                aria-label="Has a note"
                className="size-1 shrink-0 rounded-full bg-primary-readable"
              />
            )}
          </button>
        }
      />
      <PopoverPopup
        className="w-72"
        viewportClassName="p-2 [--viewport-inline-padding:--spacing(2)]"
        side="top"
        align="start"
      >
        <p className="truncate text-xs font-medium text-foreground">{descriptor}</p>
        {props.entry.url.length === 0 ? null : (
          <p className="mb-1.5 truncate font-mono text-[10px] text-muted-foreground/70">
            {formatDrawingSource(props.entry.url)}
          </p>
        )}
        {props.entry.circled.length === 0 ? null : (
          <ul className="mb-1.5 flex flex-col gap-0.5">
            {props.entry.circled.map((label) => (
              <li key={label} className="truncate font-mono text-[10px] text-muted-foreground">
                {label}
              </li>
            ))}
          </ul>
        )}
        {props.entry.note === null ? null : (
          <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-xs leading-snug text-foreground">
            {props.entry.note}
          </p>
        )}
      </PopoverPopup>
    </Popover>
  );
});

const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  text: string;
  terminalContexts: ParsedTerminalContextEntry[];
  transcriptHighlights: ParsedTranscriptHighlightContextEntry[];
  pickedElements: SentPickedElementEntry[];
  drawings: Array<{ id: string; entry: ParsedDrawingContextEntry }>;
  transcriptMessage?: { id: MessageId; role: TranscriptHighlightSourceRole } | undefined;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  forceExpanded?: boolean | undefined;
  /** Bumped each time find in chat opens it to show a match; it opens as a
   *  click would, and the reader can fold it again. */
  findOpenRequest?: number | undefined;
  searchHighlightQuery?: string | undefined;
  /** What stands at the start of the footer's line, before the message's own fold. */
  footerStart?: ReactNode;
  footer?: ReactNode;
  /**
   * A run's first message, opened from its one-line fold: drawn whole (no
   * fade of its own), with Show less folding it back to that line.
   */
  onFold?: (() => void) | undefined;
}) {
  const findOpenRequest = props.findOpenRequest ?? 0;
  const [expanded, setExpanded] = useState(findOpenRequest > 0);
  const [seenFindOpenRequest, setSeenFindOpenRequest] = useState(findOpenRequest);
  if (findOpenRequest !== seenFindOpenRequest) {
    setSeenFindOpenRequest(findOpenRequest);
    if (findOpenRequest > 0) setExpanded(true);
  }
  const hasVisibleBody =
    props.text.trim().length > 0 ||
    props.terminalContexts.length > 0 ||
    props.transcriptHighlights.length > 0;
  const hasAttachedContextChips = props.pickedElements.length > 0 || props.drawings.length > 0;
  const canCollapse =
    props.onFold === undefined && hasVisibleBody && shouldCollapseUserMessage(props.text);
  const isCollapsed = canCollapse && !expanded && !props.forceExpanded;
  const onFold = props.onFold;

  return (
    <div data-open-fold={(canCollapse && expanded) || onFold ? "footer" : undefined}>
      {hasVisibleBody ? (
        <div
          className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
          data-user-message-body="true"
          data-transcript-message-body={props.transcriptMessage ? "true" : undefined}
          data-transcript-message-id={props.transcriptMessage?.id}
          data-transcript-message-role={props.transcriptMessage?.role}
          data-user-message-collapsed={isCollapsed ? "true" : "false"}
          data-user-message-collapsible={canCollapse ? "true" : "false"}
          data-user-message-fade={isCollapsed ? "true" : "false"}
          data-chat-find-body=""
          data-chat-find-folded={isCollapsed ? "" : undefined}
          style={isCollapsed ? COLLAPSED_MESSAGE_FADE_STYLE : undefined}
        >
          <UserMessageBody
            text={props.text}
            terminalContexts={props.terminalContexts}
            transcriptHighlights={props.transcriptHighlights}
            skills={props.skills}
            searchHighlightQuery={props.searchHighlightQuery}
          />
        </div>
      ) : null}
      {hasAttachedContextChips ? (
        // Outside the collapsible region: the chips are the evidence attached
        // to the message, and folding the text should not hide them.
        <div
          className={cn("flex flex-wrap gap-1.5", hasVisibleBody && "mt-2")}
          data-testid="sent-context-chips"
        >
          {/* Elements that were attached as one annotation come back out of
              the message sharing a groupId, and show as the one chip they
              were sent as. */}
          {groupPickedElementContexts(
            props.pickedElements.map((entry) => ({ ...entry.context, entry })),
          ).map((cluster) => {
            const first = cluster[0];
            if (first === undefined) {
              return null;
            }
            return cluster.length === 1 ? (
              <UserMessagePickedElementChip key={first.entry.id} entry={first.entry} />
            ) : (
              <UserMessagePickedElementGroupChip
                key={first.entry.id}
                entries={cluster.map((member) => member.entry)}
              />
            );
          })}
          {props.drawings.map(({ id, entry }) => (
            <UserMessageDrawingInlineLabel key={id} entry={entry} />
          ))}
        </div>
      ) : null}
      {canCollapse || onFold || props.footer ? (
        <div
          className={cn(
            "mt-1.5 flex flex-wrap items-center gap-x-2",
            (canCollapse || onFold || props.footerStart) && props.footer
              ? "justify-between"
              : "justify-end",
          )}
          data-user-message-footer="true"
        >
          {props.footerStart}
          {canCollapse ? (
            <MessageFoldButton
              expanded={expanded}
              onToggle={() => setExpanded((value) => !value)}
            />
          ) : onFold ? (
            <MessageFoldButton expanded onToggle={onFold} />
          ) : null}
          {props.footer ? (
            <div className="ml-auto flex items-center gap-2">{props.footer}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/** Opens a folded message or folds it again, under its text. */
function MessageFoldButton(props: {
  expanded: boolean;
  onToggle: () => void;
  /** What it opens, when that is not the message itself. */
  label?: string | undefined;
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      aria-expanded={props.expanded}
      data-scroll-anchor-ignore
      onClick={props.onToggle}
      // Its words start where the message's do.
      className="-ml-[7px] h-6 rounded-md px-1.5 text-xs text-muted-foreground/72 hover:bg-muted/55 hover:text-foreground/85"
    >
      {props.expanded ? "Show less" : (props.label ?? "Show full message")}
    </Button>
  );
}

function UserMessageText(props: React.ComponentProps<typeof SkillInlineText>) {
  const { activeThreadEnvironmentId, activeThreadId } = use(TimelineRowCtx);
  const threadRef =
    props.threadRef !== undefined
      ? props.threadRef
      : activeThreadId !== null
        ? { environmentId: activeThreadEnvironmentId, threadId: activeThreadId }
        : null;
  if (!props.text.includes("@thread_peer_send(")) {
    return <SkillInlineText {...props} threadRef={threadRef} />;
  }
  return renderPeerDestinations(props.text, activeThreadEnvironmentId, (text, key) => (
    <SkillInlineText key={key} {...props} text={text} threadRef={threadRef} />
  ));
}

const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  terminalContexts: ParsedTerminalContextEntry[];
  transcriptHighlights: ParsedTranscriptHighlightContextEntry[];
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  searchHighlightQuery?: string | undefined;
}) {
  const textClassName =
    "whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground";
  // Quoted context the message carries, not the message's own words: find in
  // chat reads past it.
  const transcriptHighlightNodes =
    props.transcriptHighlights.length > 0 ? (
      <div className="mb-1.5 flex flex-wrap gap-1.5" data-chat-find-ignore>
        {props.transcriptHighlights.map((context) => (
          <UserMessageTranscriptHighlightInlineLabel
            key={`user-transcript-highlight:${context.sourceRole}:${context.sourceMessageId}:${context.selectedText}:${context.note}`}
            context={context}
          />
        ))}
      </div>
    ) : null;

  if (props.terminalContexts.length > 0) {
    const { embedded, pieces } = splitUserMessageText(props.text, props.terminalContexts);
    if (
      !embedded &&
      props.text.length === 0 &&
      buildInlineTerminalContextText(props.terminalContexts).length === 0
    ) {
      return null;
    }
    const inlineNodes = pieces.flatMap((piece): ReactNode[] =>
      piece.kind === "text"
        ? [
            <span key={`user-message-text:${piece.start}`}>
              <UserMessageText
                text={piece.text}
                skills={props.skills}
                searchHighlightQuery={props.searchHighlightQuery}
              />
            </span>,
          ]
        : [
            <UserMessageTerminalContextInlineLabel
              key={`user-terminal-context-inline:${piece.context.header}`}
              context={piece.context}
            />,
            ...(embedded
              ? []
              : [
                  <span
                    key={`user-terminal-context-inline-space:${piece.context.header}`}
                    aria-hidden="true"
                  >
                    {" "}
                  </span>,
                ]),
          ],
    );
    return (
      <>
        {transcriptHighlightNodes}
        <div className={textClassName}>{inlineNodes}</div>
      </>
    );
  }

  if (props.text.length === 0 && transcriptHighlightNodes === null) {
    return null;
  }

  return (
    <>
      {transcriptHighlightNodes}
      {props.text.length > 0 ? (
        <div className={textClassName}>
          <UserMessageText
            text={props.text}
            skills={props.skills}
            searchHighlightQuery={props.searchHighlightQuery}
          />
        </div>
      ) : null}
    </>
  );
});

// ---------------------------------------------------------------------------
// Structural sharing — reuse old row references when data hasn't changed
// so LegendList (and React) can skip re-rendering unchanged items.
// ---------------------------------------------------------------------------

/** Returns a structurally-shared copy of `rows`: for each row whose content
 *  hasn't changed since last call, the previous object reference is reused,
 *  and so is each part of what the rows share with every row. */
function useStableRows(rows: MessagesTimelineRow[]): StableMessagesTimelineRowsState {
  const prevState = useRef<StableMessagesTimelineRowsState>(NO_STABLE_TIMELINE_ROWS);

  return useMemo(() => {
    const nextState = computeStableMessagesTimelineRows(rows, prevState.current);
    prevState.current = nextState;
    return nextState;
  }, [rows]);
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** "45s", "3m 35s", "1h 12m". */
function normalizeDiffMatchPath(filePath: string): string {
  return filePath
    .replaceAll("\\", "/")
    .replace(/^\/([A-Za-z]:\/)/, "$1")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function diffPathsMatch(left: string, right: string): boolean {
  const normalizedLeft = normalizeDiffMatchPath(left);
  const normalizedRight = normalizeDiffMatchPath(right);
  if (!normalizedLeft || !normalizedRight) {
    return false;
  }
  return (
    normalizedLeft === normalizedRight ||
    normalizedLeft.endsWith(`/${normalizedRight}`) ||
    normalizedRight.endsWith(`/${normalizedLeft}`)
  );
}

function summarizeWorkEntryDiffStat(
  workEntry: Pick<TimelineWorkEntry, "changedFiles" | "changedFileStats" | "turnId">,
  turnDiffSummaryByTurnId: ReadonlyMap<TurnId, TurnDiffSummary>,
): { additions: number; deletions: number } | null {
  // Provider-reported stats are exact for the edits in this entry; the
  // checkpoint turn diff below is only a fallback (it can lag or be missing).
  const providerStats = workEntry.changedFileStats ?? [];
  if (providerStats.length > 0) {
    let additions = 0;
    let deletions = 0;
    for (const stat of providerStats) {
      additions += stat.additions;
      deletions += stat.deletions;
    }
    return { additions, deletions };
  }

  if ((workEntry.changedFiles?.length ?? 0) === 0) {
    return null;
  }
  const turnSummary = resolveWorkEntryTurnDiffSummary(workEntry, turnDiffSummaryByTurnId);
  if (!turnSummary) {
    return null;
  }

  const matchedDiffPaths = new Set<string>();
  let additions = 0;
  let deletions = 0;
  for (const diffFile of turnSummary.files) {
    if (
      !workEntry.changedFiles?.some((changedFile) => diffPathsMatch(changedFile, diffFile.path))
    ) {
      continue;
    }
    const matchKey = normalizeDiffMatchPath(diffFile.path);
    if (matchedDiffPaths.has(matchKey)) {
      continue;
    }
    matchedDiffPaths.add(matchKey);
    additions += diffFile.additions ?? 0;
    deletions += diffFile.deletions ?? 0;
  }

  return matchedDiffPaths.size > 0 ? { additions, deletions } : null;
}

function resolveWorkEntryTurnDiffSummary(
  workEntry: Pick<TimelineWorkEntry, "changedFiles" | "turnId">,
  turnDiffSummaryByTurnId: ReadonlyMap<TurnId, TurnDiffSummary>,
): TurnDiffSummary | null {
  if (workEntry.turnId) {
    return turnDiffSummaryByTurnId.get(workEntry.turnId) ?? null;
  }
  return null;
}

function providerAuthReconnectProviderLabel(provider: ProviderDriverKind): string {
  return PROVIDER_DISPLAY_NAMES[provider] ?? formatProviderDriverKindLabel(provider);
}

const ProviderAuthReconnectCard = memo(function ProviderAuthReconnectCard({
  action,
  onRun,
  resolved = false,
}: {
  action: ProviderAuthReconnectAction;
  onRun?: (action: ProviderAuthReconnectAction) => void;
  resolved?: boolean;
}) {
  const providerLabel = providerAuthReconnectProviderLabel(action.provider);

  return (
    <div
      className={cn(
        "rounded-md border px-2.5 py-2",
        resolved ? "border-success/25 bg-success/5" : "border-destructive/25 bg-destructive/5",
      )}
      data-provider-auth-reconnect="true"
      data-provider-auth-reconnect-resolved={resolved ? "true" : "false"}
    >
      <div className="flex min-w-0 items-start gap-2">
        <span
          className={cn(
            "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm",
            resolved ? "bg-success/10 text-success" : "bg-destructive/10 text-destructive",
          )}
        >
          {resolved ? (
            <CheckIcon className="size-3.5" aria-hidden />
          ) : (
            <LogInIcon className="size-3.5" aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs font-medium leading-5 text-foreground">
            {resolved ? `${providerLabel} sign-in refreshed` : `${providerLabel} needs sign in`}
          </p>
          <p className="text-[11px] leading-5 text-muted-foreground/80">
            {resolved ? (
              <>A later response succeeded. Retry the failed message if you still need it.</>
            ) : (
              <>
                Run <code className="font-mono text-foreground/85">{action.command}</code>, complete
                the browser sign-in, then retry this message.
              </>
            )}
          </p>
          <p className="line-clamp-2 text-[10px] leading-4 text-muted-foreground/55">
            Last error: {action.message}
          </p>
        </div>
        {resolved ? (
          <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-success/20 bg-success/5 px-2 text-xs font-medium text-success">
            <CheckIcon className="size-3" aria-hidden />
            Resolved
          </span>
        ) : (
          <Button
            type="button"
            size="xs"
            className="shrink-0"
            disabled={!onRun}
            onClick={(event) => {
              event.stopPropagation();
              onRun?.(action);
            }}
          >
            <TerminalIcon className="size-3" />
            Sign in in terminal
          </Button>
        )}
      </div>
    </div>
  );
});

const McpAuthReconnectCard = memo(function McpAuthReconnectCard({
  action,
  onRun,
  className,
  status,
}: {
  action: McpAuthReconnectAction;
  onRun?: (action: McpAuthReconnectAction) => void;
  className?: string;
  status?: McpAuthReconnectStatus | undefined;
}) {
  const resolved = status === "completed";
  const running = status === "running";

  return (
    <div
      className={cn(
        "rounded-md border px-2.5 py-2",
        resolved ? "border-success/25 bg-success/5" : "border-warning/25 bg-warning/5",
        className,
      )}
      data-mcp-auth-reconnect="true"
      data-mcp-auth-reconnect-status={status ?? "idle"}
    >
      <div className="flex min-w-0 items-start gap-2">
        <span
          className={cn(
            "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm",
            resolved ? "bg-success/10 text-success" : "bg-warning/10 text-warning",
          )}
        >
          {resolved ? (
            <CheckIcon className="size-3.5" aria-hidden />
          ) : running ? (
            <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
          ) : (
            <KeyRoundIcon className="size-3.5" aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs font-medium leading-5 text-foreground">
            {resolved
              ? `${action.serverLabel} MCP authorized`
              : `${action.serverLabel} MCP needs login`}
          </p>
          <p className="text-[11px] leading-5 text-muted-foreground/80">
            {resolved
              ? "Authorization completed. Retry the failed message if this turn needed the MCP server."
              : "This MCP server did not start for this thread. Authorize it, then retry if this turn needed it."}
          </p>
          <p className="line-clamp-2 text-[10px] leading-4 text-muted-foreground/55">
            Last error: {action.message}
          </p>
        </div>
        {resolved ? (
          <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-success/20 bg-success/5 px-2 text-xs font-medium text-success">
            <CheckIcon className="size-3" aria-hidden />
            Authorized
          </span>
        ) : (
          <Button
            type="button"
            size="xs"
            className="shrink-0"
            disabled={!onRun || running}
            onClick={(event) => {
              event.stopPropagation();
              onRun?.(action);
            }}
          >
            {running ? (
              <LoaderIcon className="size-3 animate-spin" />
            ) : (
              <KeyRoundIcon className="size-3" />
            )}
            {running ? "Authorizing..." : action.actionLabel}
          </Button>
        )}
      </div>
    </div>
  );
});

/**
 * Who did this stretch of the chat: provider logo, name, and how hard its
 * model reasons. The logo sits in the lane to the left, where its line starts,
 * and the name lines up with the text below.
 */
function AgentAuthorLine({
  agent,
  turnId,
  asWritten,
  named = true,
  children,
  end,
}: {
  /** A room agent, or null for the thread's own. */
  agent: ThreadParticipantId | null;
  /** The turn the stretch belongs to; null for the live one. */
  turnId: TurnId | null;
  /** How the agent was when it wrote here; null when nothing says. */
  asWritten: MessageAgentModel | null;
  /** False where the rows above already name it, and only `end` shows. */
  named?: boolean;
  /** More about the message after the name: who it went to, and why. */
  children?: ReactNode;
  /** What stands at the far end of the line, which then never wraps. */
  end?: ReactNode;
}) {
  const label = use(TimelineAgentLabelCtx)(agent, turnId, asWritten);
  if (end !== undefined) {
    return (
      <div className="relative mb-1 flex min-w-0 items-center gap-x-1.5 text-xs">
        {named && label?.entry ? (
          <ProviderInstanceIcon account={label.entry} className="absolute top-px -left-6" />
        ) : null}
        {named && (label || agent !== null) ? (
          <span className="min-w-0 truncate">
            <span className="font-medium text-foreground">
              {label?.name ?? "an agent that left"}
            </span>
            {label?.reasoning ? (
              <>
                <span className="mx-1.5 text-muted-foreground/50">·</span>
                <span className="text-muted-foreground" data-room-agent-reasoning>
                  {label.reasoning}
                </span>
              </>
            ) : null}
          </span>
        ) : null}
        {end}
      </div>
    );
  }
  if (!label) {
    // The thread's own agent with no name to give (MessagesTimeline's
    // ownAgentLabels absent) goes unnamed.
    return agent === null ? null : (
      <div className={cn("mb-1", CHAT_CAPTION_TEXT_CLASS)} data-chat-caption="">
        an agent that left
      </div>
    );
  }
  return (
    <div className="relative mb-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
      {label.entry ? (
        <ProviderInstanceIcon account={label.entry} className="absolute top-px -left-6" />
      ) : null}
      <span className="font-medium text-foreground">{label.name}</span>
      {label.reasoning ? (
        <>
          <span className="text-muted-foreground/50">·</span>
          <span className="text-muted-foreground" data-room-agent-reasoning>
            {label.reasoning}
          </span>
        </>
      ) : null}
      {children}
    </div>
  );
}
