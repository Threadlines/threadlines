import { DEFAULT_NEW_THREAD_RUNTIME_MODE } from "@threadlines/contracts";
import type { QuestionReply } from "./questionReply";
import type {
  MessagePastedRanges,
  MessageSentFrom,
  MessageTrigger,
  OrchestrationContinueAtReset,
  OrchestrationSessionUsageLimit,
  OrchestrationAgentPage,
  OrchestrationCheckBack,
  OrchestrationCommandRequest,
  OrchestrationCommandRun,
  OrchestrationSecretRequest,
  PeerMessageState,
  OrchestrationSettingsChangeRequest,
  PullRequestMergeMethod,
  ChatFileAttachmentKind,
  ChatSkillReference,
  EnvironmentId,
  ModelSelection,
  OrchestrationAwaitedBackgroundTask,
  OrchestrationLatestTurn,
  OrchestrationProposedPlanId,
  RepositoryIdentity,
  OrchestrationSessionStatus,
  OrchestrationThreadActivity,
  OrchestrationSubagent,
  OrchestrationWorkflowRun,
  OrchestrationThreadDiffStat,
  OrchestrationThreadDoneOverride,
  OrchestrationQueuedFollowUp,
  OrchestrationThreadLinkedPullRequest,
  OrchestrationThreadGoal,
  ThreadGoalStatus,
  OrchestrationAgentRequestState,
  OrchestrationChildRequestState,
  OrchestrationSideTurn,
  OrchestrationThreadParticipant,
  RemoteChildStart,
  LocalChildStart,
  FamilyRemoteChild,
  ThreadRemoteOrigin,
  OrchestrationThreadMove,
  ThreadMovedFrom,
  ThreadPendingMove,
  ThreadMoveOutcome,
  ProjectKind,
  ProjectScript as ContractProjectScript,
  ThreadId,
  ThreadScheduledRun,
  ScheduledAttention,
  ThreadWorktreeOrigin,
  SideTurnId,
  ThreadParticipantId,
  ProjectId,
  TurnId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  CheckpointRef,
  ProviderInteractionMode,
  RoomAgentMessageKind,
  RoomAgentRef,
  RoomAgentRequestId,
  RoomAgentRequestOutcome,
  MessageAgentModel,
  RoomAgentInvite,
  RoomReviewInput,
  RuntimeMode,
  ThreadMessageOrigin,
  OutsideAgentRef,
  OrchestrationOutsideWork,
  OrchestrationThreadVerificationState,
  SidebarVerificationStatus,
  WorktreeVariable,
} from "@threadlines/contracts";

export type SessionPhase = "disconnected" | "connecting" | "ready" | "running";
/** Composer default; historical wire payloads keep their contract-level fallback. */
export const DEFAULT_COMPOSER_RUNTIME_MODE: RuntimeMode = DEFAULT_NEW_THREAD_RUNTIME_MODE;

export const DEFAULT_INTERACTION_MODE: ProviderInteractionMode = "default";
export const DEFAULT_THREAD_TERMINAL_HEIGHT = 180;
export const DEFAULT_THREAD_TERMINAL_ID = "default";
export const MAX_TERMINALS_PER_GROUP = 4;
export type ProjectScript = ContractProjectScript;

export interface ThreadTerminalGroup {
  id: string;
  terminalIds: string[];
}

export interface ChatImageAttachment {
  type: "image";
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl?: string;
}

export interface ChatFileAttachment {
  type: "file";
  kind: ChatFileAttachmentKind;
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** Its bytes, while the message is on its way and the server has no copy yet. */
  localFile?: Blob;
}

export type ChatAttachment = ChatImageAttachment | ChatFileAttachment;

/** How an agent was when it wrote a message. */
export interface MessageAgentStamp extends MessageAgentModel {
  /**
   * It came with a chat moved from another computer (ChatMessage.imported).
   * Instance ids are per computer, so the account this one knows by that id
   * can be another.
   */
  readonly elsewhere?: true | undefined;
}

export interface ChatMessage {
  id: MessageId;
  eventSequence?: number | undefined;
  role: "user" | "assistant" | "system";
  text: string;
  attachments?: ChatAttachment[];
  skills?: ChatSkillReference[];
  /** See OrchestrationMessage.participantId. Absent: the thread's own agent. */
  participantId?: ThreadParticipantId | undefined;
  /** See OrchestrationMessage.sideTurnId: part of a side answer. */
  sideTurnId?: SideTurnId | undefined;
  /** See OrchestrationMessage.fromAgent: a user-role message an agent wrote. */
  fromAgent?: RoomAgentRef | undefined;
  requestId?: RoomAgentRequestId | undefined;
  requestKind?: RoomAgentMessageKind | undefined;
  /** How the request this message made ended; absent while it is open. */
  requestOutcome?: RoomAgentRequestOutcome | undefined;
  /** Why a request that did not get its answer ended, when known. */
  requestError?: string | undefined;
  /** See OrchestrationMessage.reviewInput. */
  reviewInput?: RoomReviewInput | undefined;
  /** See OrchestrationMessage.invite. */
  invite?: RoomAgentInvite | undefined;
  /**
   * See OrchestrationMessage.fromThread: a user-role message another thread's
   * agent wrote (child threads). Never the user's.
   */
  fromThread?: ThreadMessageOrigin | undefined;
  /**
   * See OrchestrationMessage.fromOutside: a user-role message an agent
   * outside Threadlines wrote. Never the user's.
   */
  fromOutside?: OutsideAgentRef | undefined;
  /** See OrchestrationMessage.agentModels: the agents it names, as they were. */
  agentModels?: Readonly<Record<string, MessageAgentStamp>> | undefined;
  /** See OrchestrationMessage.sentFrom: the device the user sent it from. */
  sentFrom?: MessageSentFrom | undefined;
  /** See OrchestrationMessage.pastedRanges: the parts of `text` its sender brought in. */
  pastedRanges?: MessagePastedRanges | undefined;
  /** See OrchestrationMessage.headline: what a finished side answer came to. */
  headline?: string | undefined;
  /** See OrchestrationMessage.trigger: why Threadlines sent it for the user. */
  trigger?: MessageTrigger | undefined;
  /** See OrchestrationMessage.notSent: it never reached the agent (a continue the user overtook, a pass refused). */
  notSent?: true | undefined;
  /** See OrchestrationMessage.removedPictures: pictures the user took out after sending it. */
  removedPictures?: number | undefined;
  /** What it answers, for the user's answer to an agent's questions (questionReply.ts). */
  questionReply?: QuestionReply | undefined;
  /**
   * See OrchestrationMessage.imported: brought over when the thread moved
   * here from another computer. Outside this computer's turns, so it never
   * offers a revert.
   */
  imported?: true | undefined;
  /**
   * See OrchestrationMessage.afterMove: Threadlines wrote it for the agent
   * when the thread moved here, or when its move didn't happen. Shown as a
   * quiet system-written row, never as the user's.
   */
  afterMove?: true | undefined;
  pullRequestWatch?: true | undefined;
  turnId?: TurnId | null;
  createdAt: string;
  completedAt?: string | undefined;
  streaming: boolean;
}

export interface ProposedPlan {
  id: OrchestrationProposedPlanId;
  eventSequence?: number | undefined;
  turnId: TurnId | null;
  planMarkdown: string;
  implementedAt: string | null;
  implementationThreadId: ThreadId | null;
  dismissedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TurnDiffFileChange {
  path: string;
  kind?: string | undefined;
  additions?: number | undefined;
  deletions?: number | undefined;
}

export interface TurnDiffSummary {
  turnId: TurnId;
  completedAt: string;
  status?: string | undefined;
  files: TurnDiffFileChange[];
  checkpointRef?: CheckpointRef | undefined;
  assistantMessageId?: MessageId | undefined;
  checkpointTurnCount?: number | undefined;
  /** See OrchestrationCheckpointSummary.threadDiffStat. */
  threadDiffStat?: OrchestrationThreadDiffStat | undefined;
}

export interface Project {
  id: ProjectId;
  environmentId: EnvironmentId;
  kind: ProjectKind;
  name: string;
  cwd: string;
  repositoryIdentity?: RepositoryIdentity | null;
  defaultModelSelection: ModelSelection | null;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  scripts: ProjectScript[];
  /** Set for every command in the project's worktrees, with their own ports filled in. */
  worktreeVariables?: ReadonlyArray<WorktreeVariable> | undefined;
  /** This project's threads send no phone alerts. */
  phoneAlertsMuted?: boolean | undefined;
  /**
   * The project's lead chat. Read it through
   * `projectLeadThreadId`, which ignores a pointer at an archived thread.
   */
  leadThreadId?: ThreadId | null | undefined;
}

export interface Thread {
  id: ThreadId;
  environmentId: EnvironmentId;
  codexThreadId: string | null;
  projectId: ProjectId;
  title: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  session: ThreadSession | null;
  messages: ChatMessage[];
  proposedPlans: ProposedPlan[];
  /** Agent pages (OrchestrationAgentPage), in thread order. Absent until the detail loads. */
  pages?: ReadonlyArray<OrchestrationAgentPage>;
  /** Commands agents asked the user to run. Absent until the detail loads. */
  commandRequests?: ReadonlyArray<OrchestrationCommandRequest>;
  /** Runs the user started from a request card or a code block. Absent until the detail loads. */
  commandRuns?: ReadonlyArray<OrchestrationCommandRun>;
  error: string | null;
  createdAt: string;
  archivedAt: string | null;
  pinnedAt: string | null;
  /** See ThreadShell.pullRequestAutoFix. */
  pullRequestAutoFix?: boolean;
  /** See ThreadShell.pullRequestAutoMerge. */
  pullRequestAutoMerge?: PullRequestMergeMethod | null;
  /** See ThreadShell.linkedPullRequests. */
  linkedPullRequests?: readonly OrchestrationThreadLinkedPullRequest[];
  /** See ThreadShell.dismissedPullRequests. */
  dismissedPullRequests?: readonly number[];
  /** See ThreadShell.queuedFollowUps. */
  queuedFollowUps?: readonly OrchestrationQueuedFollowUp[];
  /** See ThreadShell.participants. */
  participants?: readonly OrchestrationThreadParticipant[];
  /** See OrchestrationThreadShell.sideTurns: the side answers in progress, oldest first. */
  sideTurns?: ReadonlyArray<OrchestrationSideTurn>;
  /** See OrchestrationThreadShell.agentRole: the user's name for the thread's own agent. */
  agentRole?: string | undefined;
  /** See OrchestrationThreadShell.mainParticipantId: added agent promoted to main. */
  mainParticipantId?: ThreadParticipantId | undefined;
  /**
   * See OrchestrationThread.agentRequests: requests agents made of each other.
   * Carried by the thread's detail stream only.
   */
  agentRequests?: OrchestrationAgentRequestState;
  /**
   * See OrchestrationThread.childRequests: what this thread's agent asked of
   * the threads it started. Carried by the thread's detail stream only, so
   * absent until it loads.
   */
  childRequests?: OrchestrationChildRequestState;
  /**
   * See OrchestrationThread.settingsRequests: settings changes its agents
   * asked for. Carried by the thread's
   * detail stream only, so absent until it loads.
   */
  settingsRequests?: ReadonlyArray<OrchestrationSettingsChangeRequest>;
  /**
   * See OrchestrationThread.secretRequests: keys its agents asked the user
   * for. Carried by the thread's detail
   * stream only, so absent until it loads. Never holds a value.
   */
  secretRequests?: ReadonlyArray<OrchestrationSecretRequest>;
  peerMessages?: PeerMessageState;
  /**
   * Child threads: the thread whose agent
   * started this one, kept after it is separated. Absent or null: none.
   */
  parentThreadId?: ThreadId | null;
  /** The parent's turn whose agent started it. */
  parentTurnId?: TurnId | null;
  /** Still part of its parent's family. Absent means separated or no parent. */
  attachedToParent?: boolean;
  /** See OrchestrationThreadShell.stopsWithParent: under its parent's Stop though never attached. */
  stopsWithParent?: true;
  /** The thread the user put this one under in the sidebar. Only where its row sits. */
  placedUnderThreadId?: ThreadId | null;
  /** The order the user gave the threads under this one. Absent: oldest first. */
  childOrder?: ReadonlyArray<ThreadId>;
  /** When its last answer went back to its parent, and from which turn. */
  handedBackAt?: string | null;
  handedBackTurnId?: TurnId | null;
  /** Started by a scheduled task's run: "Scheduled · <task>" on its inbox row. */
  scheduledRun?: ThreadScheduledRun | null;
  scheduledAttention?: ScheduledAttention | undefined;
  /** Its worktree is another thread's (ThreadWorktreeOrigin): a guest there, not its owner. */
  worktreeOrigin?: ThreadWorktreeOrigin | null;
  /** See ThreadShell.outsideOrigin. */
  outsideOrigin?: OutsideAgentRef | null;
  /** See ThreadShell.outsideWork. */
  outsideWork?: ReadonlyArray<OrchestrationOutsideWork>;
  /** On a parent: answers its threads still owe it. Absent means none. */
  awaitedChildThreadCount?: number;
  /** On a parent: threads its agent asked to start wait for the user's yes. */
  pendingChildApproval?: boolean;
  /** A settings change its agent asked for is on its card, or being made. */
  pendingSettingsChange?: boolean;
  /** A key its agent asked for is on its card, or being saved. */
  pendingSecretRequest?: boolean;
  pendingPeerMessage?: boolean;
  /** See ThreadShell.remoteOrigin. */
  remoteOrigin?: ThreadRemoteOrigin | null;
  /** See ThreadShell.move. */
  move?: OrchestrationThreadMove | null;
  /** See ThreadShell.pendingMove. */
  pendingMove?: ThreadPendingMove | null;
  /** See ThreadShell.lastMoveOutcome. */
  lastMoveOutcome?: ThreadMoveOutcome | null;
  /** See ThreadShell.movedFrom. */
  movedFrom?: ThreadMovedFrom | null;
  /** See ThreadShell.doneOverride. */
  doneOverride: OrchestrationThreadDoneOverride | null;
  /** See ThreadShell.lastSeenAt. */
  lastSeenAt: string | null;
  updatedAt?: string | undefined;
  latestTurn: OrchestrationLatestTurn | null;
  pendingSourceProposedPlan?: OrchestrationLatestTurn["sourceProposedPlan"];
  branch: string | null;
  worktreePath: string | null;
  /**
   * The provider session's observed working directory when it differs from
   * the configured checkout (agent entered a worktree mid-session); null
   * while the session works where the thread was configured to.
   */
  effectiveCwd: string | null;
  /** Long-horizon provider goal attached to this thread (Codex goal mode). */
  goal: OrchestrationThreadGoal | null;
  /** Times the thread's agents set themselves to come back, soonest first. */
  checkBacks?: ReadonlyArray<OrchestrationCheckBack>;
  /** Projected Codex realtime voice-session state. */
  voiceActive?: boolean;
  /**
   * Turn count this thread's cumulative diff starts *after*. Advanced when its
   * checkout is seen with nothing uncommitted, so `turnDiffSummaries` at or
   * below it are already committed away and must not be summed. Absent means 0
   * (count everything).
   */
  diffStatBaselineTurnCount?: number;
  turnDiffSummaries: TurnDiffSummary[];
  activities: OrchestrationThreadActivity[];
  /** Durable identity/settings roster, independent of the rolling activity window. */
  subagents?: ReadonlyArray<OrchestrationSubagent>;
  /** Workflow runs the thread's agents started. Never capped. */
  workflowRuns?: ReadonlyArray<OrchestrationWorkflowRun>;
  /** Project verification check runs and pause state. Carried by the detail stream. */
  verification?: OrchestrationThreadVerificationState | null;
  /** Latest verification status for sidebar pills (mirrors ThreadShell.verificationStatus). */
  verificationStatus?: SidebarVerificationStatus | null;
  /** Whether automatic verification checks are paused on this thread. */
  verificationPaused?: boolean;
}

export interface ThreadShell {
  id: ThreadId;
  environmentId: EnvironmentId;
  codexThreadId: string | null;
  projectId: ProjectId;
  title: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;
  error: string | null;
  createdAt: string;
  archivedAt: string | null;
  pinnedAt: string | null;
  /**
   * While on, the server watches this thread's pull request and starts a turn
   * when a check fails or a review comment arrives. Absent means off.
   */
  pullRequestAutoFix?: boolean;
  /**
   * How the server merges this thread's pull request once its checks pass,
   * where the host cannot arm that itself. Absent or null means off.
   */
  pullRequestAutoMerge?: PullRequestMergeMethod | null;
  /**
   * Pull requests the agent opened on other branches and linked in this
   * thread, each with its own merge switch. Absent means none.
   */
  linkedPullRequests?: readonly OrchestrationThreadLinkedPullRequest[];
  /**
   * Numbers of the pull requests whose row the user closed above the
   * composer. Absent means none.
   */
  dismissedPullRequests?: readonly number[];
  /**
   * Messages waiting for the running turn to finish, oldest first. The
   * server sends them one turn at a time. Absent means none.
   */
  queuedFollowUps?: readonly OrchestrationQueuedFollowUp[];
  /**
   * Agents added next to the thread's own agent; one or more makes the thread
   * a room. Absent means none.
   */
  participants?: readonly OrchestrationThreadParticipant[];
  /** See OrchestrationThreadShell.sideTurns: the side answers in progress, oldest first. */
  sideTurns?: ReadonlyArray<OrchestrationSideTurn>;
  /** See OrchestrationThreadShell.agentRole: the user's name for the thread's own agent. */
  agentRole?: string | undefined;
  /** See OrchestrationThreadShell.mainParticipantId: added agent promoted to main. */
  mainParticipantId?: ThreadParticipantId | undefined;
  /**
   * Child threads: the thread whose agent
   * started this one, kept after it is separated. Absent or null: none.
   */
  parentThreadId?: ThreadId | null;
  /** The parent's turn whose agent started it. */
  parentTurnId?: TurnId | null;
  /** Still part of its parent's family. Absent means separated or no parent. */
  attachedToParent?: boolean;
  /** See OrchestrationThreadShell.stopsWithParent: under its parent's Stop though never attached. */
  stopsWithParent?: true;
  /** The thread the user put this one under in the sidebar. Only where its row sits. */
  placedUnderThreadId?: ThreadId | null;
  /** The order the user gave the threads under this one. Absent: oldest first. */
  childOrder?: ReadonlyArray<ThreadId>;
  /** When its last answer went back to its parent, and from which turn. */
  handedBackAt?: string | null;
  handedBackTurnId?: TurnId | null;
  /** Started by a scheduled task's run: "Scheduled · <task>" on its inbox row. */
  scheduledRun?: ThreadScheduledRun | null;
  scheduledAttention?: ScheduledAttention | undefined;
  /** Its worktree is another thread's (ThreadWorktreeOrigin): a guest there, not its owner. */
  worktreeOrigin?: ThreadWorktreeOrigin | null;
  /**
   * Started by an agent outside Threadlines:
   * labelled with its name. Absent or null: started in Threadlines.
   */
  outsideOrigin?: OutsideAgentRef | null;
  /**
   * The agents outside text reached, whose Threadlines tools only read until
   * they start fresh (OrchestrationOutsideWork). Absent means none.
   */
  outsideWork?: ReadonlyArray<OrchestrationOutsideWork>;
  /** On a parent: answers its threads still owe it. Absent means none. */
  awaitedChildThreadCount?: number;
  /** On a parent: threads its agent asked to start wait for the user's yes. */
  pendingChildApproval?: boolean;
  /** A settings change its agent asked for is on its card, or being made. */
  pendingSettingsChange?: boolean;
  /** A key its agent asked for is on its card, or being saved. */
  pendingSecretRequest?: boolean;
  pendingPeerMessage?: boolean;
  /**
   * Started by an agent on a linked computer: which computer and thread.
   * Absent or null: started on this thread's own computer.
   */
  remoteOrigin?: ThreadRemoteOrigin | null;
  /** On a parent: its children on linked computers, with their last known status. */
  remoteChildren?: ReadonlyArray<FamilyRemoteChild>;
  /** On a parent: starts asked of linked computers with no thread there yet. */
  remoteChildStarts?: ReadonlyArray<RemoteChildStart>;
  /** On a parent: children started here still at work or being set up. */
  localChildStarts?: ReadonlyArray<LocalChildStart>;
  /**
   * Moving, or moved, to a linked computer (OrchestrationThreadMove): frozen
   * here from the start, and read-only once `movedAway` is set. Absent or
   * null: neither.
   */
  move?: OrchestrationThreadMove | null;
  /**
   * A move waiting for the thread to be free (ThreadPendingMove, Part 3b):
   * the thread takes no new work until it starts or is cancelled. Absent or
   * null: none. A thread has this or `move`, never both.
   */
  pendingMove?: ThreadPendingMove | null;
  /**
   * How its last move went (ThreadMoveOutcome, Part 3c): moved, didn't move
   * (with why), or sent and waiting for the other computer's Allow. Outlives
   * `pendingMove` and `move`, so a batch can read every thread's answer.
   * Absent or null: it never tried to move.
   */
  lastMoveOutcome?: ThreadMoveOutcome | null;
  /** Moved here from another computer (ThreadMovedFrom). Absent or null: started here. */
  movedFrom?: ThreadMovedFrom | null;
  /**
   * The user's last explicit Mark done / Reopen, held on the server so every
   * device agrees on the inbox's Active/Wrapped split. Null when never filed.
   */
  doneOverride: OrchestrationThreadDoneOverride | null;
  /** When the user last saw this thread, server-held. Null until first seen. */
  lastSeenAt: string | null;
  updatedAt?: string | undefined;
  branch: string | null;
  worktreePath: string | null;
  /** See Thread.effectiveCwd. */
  effectiveCwd: string | null;
  /** See Thread.goal. */
  goal: OrchestrationThreadGoal | null;
  /** See Thread.checkBacks. */
  checkBacks?: ReadonlyArray<OrchestrationCheckBack>;
  /** See Thread.voiceActive. */
  voiceActive?: boolean;
  /** See Thread.diffStatBaselineTurnCount. */
  diffStatBaselineTurnCount?: number;
  /** See Thread.verificationStatus. */
  verificationStatus?: SidebarVerificationStatus | null;
  /** See Thread.verificationPaused. */
  verificationPaused?: boolean;
}

export interface ThreadTurnState {
  latestTurn: OrchestrationLatestTurn | null;
  pendingSourceProposedPlan?: OrchestrationLatestTurn["sourceProposedPlan"];
}

/**
 * A thread whose move waits for it to be free (ThreadShell.pendingMove), or
 * moving to a linked computer (`waiting` while that computer finishes other
 * moves, `sent` once it has every byte and waits for its user's Allow), or
 * moved there (ThreadShell.move).
 */
export type ThreadMoveStatus = "queued" | "waiting" | "moving" | "sent" | "moved";

export interface SidebarThreadSummary {
  id: ThreadId;
  environmentId: EnvironmentId;
  projectId: ProjectId;
  title: string;
  interactionMode: ProviderInteractionMode;
  session: ThreadSession | null;
  createdAt: string;
  archivedAt: string | null;
  pinnedAt: string | null;
  /** See ThreadShell.doneOverride. */
  doneOverride: OrchestrationThreadDoneOverride | null;
  /** See ThreadShell.lastSeenAt. */
  lastSeenAt: string | null;
  updatedAt?: string | undefined;
  latestTurn: OrchestrationLatestTurn | null;
  branch: string | null;
  worktreePath: string | null;
  /** See Thread.effectiveCwd. */
  effectiveCwd: string | null;
  latestUserMessageAt: string | null;
  hasPendingApprovals: boolean;
  hasPendingUserInput: boolean;
  hasBlockingUserInput?: boolean;
  hasActionableProposedPlan: boolean;
  /**
   * What this thread changed, summed over its own turns. Null until a turn has
   * reported files. Not the checkout's working tree: threads sharing a checkout
   * each get their own number.
   */
  cumulativeDiffStat: OrchestrationThreadDiffStat | null;
  /** See ThreadShell.linkedPullRequests; wrap-up waits on these too. */
  linkedPullRequests?: readonly OrchestrationThreadLinkedPullRequest[];
  /** See ThreadShell.participants; the inbox marks rooms and names who is working. */
  participants?: readonly OrchestrationThreadParticipant[];
  /** See OrchestrationThreadShell.sideTurns: the side answers in progress, oldest first. */
  sideTurns?: ReadonlyArray<OrchestrationSideTurn>;
  /** See OrchestrationThreadShell.agentRole: the user's name for the thread's own agent. */
  agentRole?: string | undefined;
  /** See OrchestrationThreadShell.mainParticipantId: added agent promoted to main. */
  mainParticipantId?: ThreadParticipantId | undefined;
  /** In a room, the model of the agent working or last at work; null otherwise. */
  roomSlotModelSelection?: ModelSelection | null;
  /** The user's name for that agent, if any. */
  roomSlotRole?: string | null;
  /** The model of the agent answering on the side; null when nobody is. */
  roomSideModelSelection?: ModelSelection | null;
  /** The user's name for the agent answering on the side, if any. */
  roomSideRole?: string | null;
  /** See ThreadShell.parentThreadId. */
  parentThreadId?: ThreadId | null;
  /** See ThreadShell.parentTurnId. */
  parentTurnId?: TurnId | null;
  /** See ThreadShell.attachedToParent: nested under its parent in the inbox. */
  attachedToParent?: boolean;
  /** See ThreadShell.stopsWithParent: under its parent's Stop though never attached. */
  stopsWithParent?: true;
  /** See ThreadShell.placedUnderThreadId. */
  placedUnderThreadId?: ThreadId | null;
  /** See ThreadShell.childOrder. */
  childOrder?: ReadonlyArray<ThreadId>;
  /** See ThreadShell.scheduledRun. */
  scheduledRun?: ThreadScheduledRun | null;
  scheduledAttention?: ScheduledAttention | undefined;
  /** Its worktree is another thread's (ThreadWorktreeOrigin): a guest there, not its owner. */
  worktreeOrigin?: ThreadWorktreeOrigin | null;
  /** See ThreadShell.outsideOrigin. */
  outsideOrigin?: OutsideAgentRef | null;
  /** See ThreadShell.handedBackTurnId: drives "wrap up finished child threads". */
  handedBackTurnId?: TurnId | null;
  /** See ThreadShell.handedBackAt: when a finished child may leave its parent's family. */
  handedBackAt?: string | null;
  /** See ThreadShell.awaitedChildThreadCount. */
  awaitedChildThreadCount?: number;
  /** See ThreadShell.pendingChildApproval. */
  pendingChildApproval?: boolean;
  /** See ThreadShell.pendingSettingsChange. */
  pendingSettingsChange?: boolean;
  /** See ThreadShell.pendingSecretRequest. */
  pendingSecretRequest?: boolean;
  pendingPeerMessage?: boolean;
  /** Current status of the thread's long-running goal, if any. */
  goalStatus?: ThreadGoalStatus | null;
  /** The goal's own limit ended it before it was met (OrchestrationThreadGoal.endedByLimit). */
  goalEndedByLimit?: boolean;
  /**
   * The thread's agent asked to create or change a scheduled task and a card
   * waits for the user's answer (from that computer's scheduled tasks feed,
   * not the shell; see setScheduleApprovalThreads).
   */
  pendingScheduleApproval?: boolean;
  /** See ThreadShell.remoteOrigin: nested under its parent on the other computer. */
  remoteOrigin?: ThreadRemoteOrigin | null;
  /** See ThreadShell.remoteChildren. */
  remoteChildren?: ReadonlyArray<FamilyRemoteChild>;
  /** See ThreadShell.remoteChildStarts. */
  remoteChildStarts?: ReadonlyArray<RemoteChildStart>;
  /** See ThreadShell.localChildStarts. */
  localChildStarts?: ReadonlyArray<LocalChildStart>;
  /** Messages queued behind the running turn; a child with any is not finished. */
  queuedFollowUpCount?: number;
  hasQueuedUserFollowUp?: boolean;
  /** See ThreadShell.move and .pendingMove: only how far it got, for the row's status word. Absent: none. */
  moveStatus?: ThreadMoveStatus;
  /** See Thread.checkBacks. */
  checkBacks?: ReadonlyArray<OrchestrationCheckBack>;
  /** See Thread.verificationStatus. */
  verificationStatus?: SidebarVerificationStatus | null;
  /** See Thread.verificationPaused. */
  verificationPaused?: boolean;
}

export interface ThreadSession {
  /** Null while a new session is starting and no provider runtime has bound yet. */
  provider: ProviderDriverKind | null;
  providerInstanceId?: ProviderInstanceId | undefined;
  providerSessionId?: string | undefined;
  providerThreadId?: string | undefined;
  status: SessionPhase | "error" | "closed";
  /**
   * Checkout the live runtime was started in. Differs from the thread's
   * `worktreePath` while a checkout switch is queued for the next turn; unlike
   * `Thread.effectiveCwd` it never reflects a cwd the agent moved itself to.
   */
  checkoutCwd?: string | undefined;
  /** In a room, the agent holding the session slot. Absent: the thread's own agent. */
  participantId?: ThreadParticipantId | undefined;
  activeTurnId?: TurnId | undefined;
  /** Background tasks still running, dev servers included. */
  pendingBackgroundTaskCount?: number | undefined;
  /** The pending tasks the agent will wake up for. What the UI shows as waiting. */
  awaitedBackgroundTaskCount?: number | undefined;
  /** What those tasks are, when the provider said; see describedAwaitedTasks. */
  awaitedBackgroundTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined;
  /** The other pending tasks, when the server named them; see leftRunningCommands. */
  leftRunningTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined;
  /** In a room, what the agents without the session slot left running; in neither count. */
  otherAgentsLeftRunningTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined;
  /**
   * While the agent's own program is starting (OrchestrationSession.startup),
   * the instance being started. During a hand-over it is not yet
   * `providerInstanceId`.
   */
  launchingInstanceId?: ProviderInstanceId | undefined;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  /** Which failure `lastError` is; see OrchestrationSession.lastErrorAt. */
  lastErrorAt?: string;
  /** The user closed `lastError`'s notice; see OrchestrationSession.lastErrorDismissedAt. */
  lastErrorDismissedAt?: string;
  /** The plan limit that stopped the thread, including any pending automatic account switch. */
  lastErrorUsageLimit?: OrchestrationSessionUsageLimit;
  /** Waiting for the reset. Absent while an automatic switch is pending. */
  continueAtReset?: OrchestrationContinueAtReset;
  orchestrationStatus: OrchestrationSessionStatus;
}
