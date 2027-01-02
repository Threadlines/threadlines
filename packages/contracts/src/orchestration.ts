import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";
import { ProviderOptionSelection, ProviderOptionSelections } from "./model.ts";
import { RepositoryIdentity } from "./environment.ts";
import {
  AgentPageId,
  AgentPageVersionId,
  ApprovalRequestId,
  CheckpointRef,
  ChildRequestBatchId,
  ChildRequestId,
  ThreadMoveId,
  ThreadMoveBatchId,
  ThreadMoveFamilyId,
  ThreadMoveRequestId,
  CommandId,
  CommandRequestId,
  SecretRequestId,
  SettingsChangeRequestId,
  CommandRunId,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OutsideAgentConnectionId,
  PositiveInt,
  ProjectId,
  ProviderItemId,
  RoomAgentBatchId,
  RoomAgentRequestId,
  RuntimeTaskId,
  ScheduledTaskId,
  ThreadId,
  SideTurnId,
  ThreadParticipantId,
  TrimmedNonEmptyString,
  TurnId,
  VerificationRunId,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { PullRequestMergeMethod } from "./pullRequest.ts";
import { ProjectRevisionFileResult } from "./project.ts";
import { TerminalReuseIds } from "./terminal.ts";
import { ThemeBase, ThemeContentHash, ThemeEntryId } from "./themes.ts";
import {
  AwaitedWorkflowProgress,
  OrchestrationWorkflowRun,
  OrchestrationWorkflowRunPatch,
} from "./workflow.ts";

export const ORCHESTRATION_WS_METHODS = {
  dispatchCommand: "orchestration.dispatchCommand",
  getTurnDiff: "orchestration.getTurnDiff",
  getFullThreadDiff: "orchestration.getFullThreadDiff",
  getTurnFile: "orchestration.getTurnFile",
  listProjectMedia: "orchestration.listProjectMedia",
  readChatMedia: "orchestration.readChatMedia",
  getRevertPlan: "orchestration.getRevertPlan",
  searchThreads: "orchestration.searchThreads",
  readArchivedThread: "orchestration.readArchivedThread",
  getTurnActivities: "orchestration.getTurnActivities",
  replayEvents: "orchestration.replayEvents",
  getArchivedShellSnapshot: "orchestration.getArchivedShellSnapshot",
  estimateThreadStorage: "orchestration.estimateThreadStorage",
  measureDeletedThreadRecovery: "orchestration.measureDeletedThreadRecovery",
  subscribeShell: "orchestration.subscribeShell",
  subscribeThread: "orchestration.subscribeThread",
  subscribeChoiceDraft: "orchestration.subscribeChoiceDraft",
  setChoiceDraft: "orchestration.setChoiceDraft",
  warmUpTurn: "orchestration.warmUpTurn",
  warmUpStandby: "orchestration.warmUpStandby",
} as const;

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;
export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

/**
 * `ModelSelection` — selection of a model on a configured provider instance.
 *
 * The routing key is `instanceId` (a user-defined slug identifying one
 * configured provider instance). Drivers, credentials, working-directory
 * bindings, and any other per-instance state are recovered from the
 * runtime registry via the instance id.
 *
 * Wire legacy: persisted selections produced before the driver/instance
 * split carried a `provider: <driver-id>` field instead. The schema absorbs
 * that shape via a pre-decoding transform — `{provider, model}` is promoted
 * to `{instanceId: defaultInstanceIdForDriver(provider), model}`. No
 * post-decode compatibility code lives in the runtime; the transform is the
 * only compat surface.
 */
const ModelSelectionWire = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});

// Source shape for persisted legacy payloads. Fields are typed as
// `Schema.Unknown` so malformed drafts still make it into the transform and
// fail validation through the target schema (with proper error messages)
// rather than at the source-struct layer where the error is less actionable.
const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  options: Schema.optional(Schema.Unknown),
});

export const ModelSelection = ModelSelectionSource.pipe(
  Schema.decodeTo(
    ModelSelectionWire,
    SchemaTransformation.transformEffect({
      decode: (raw) => {
        // Resolve the routing key: prefer an explicit `instanceId`; fall
        // back to promoting the legacy `provider` slug (the canonical
        // `defaultInstanceIdForDriver` mapping) so persisted rollout-era
        // payloads decode without data loss. The target schema brands the
        // string as `ProviderInstanceId`.
        const instanceIdSource =
          raw.instanceId !== undefined
            ? raw.instanceId
            : typeof raw.provider === "string"
              ? raw.provider
              : undefined;
        const base: Record<string, unknown> = {
          instanceId: instanceIdSource,
          model: raw.model,
        };
        if (raw.options !== undefined) base.options = raw.options;
        return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
      },
      encode: (value) => {
        const base: Record<string, unknown> = {
          model: value.model,
          instanceId: value.instanceId,
        };
        if (value.options !== undefined) base.options = value.options;
        return Effect.succeed(base as typeof ModelSelectionSource.Encoded);
      },
    }),
  ),
);
export type ModelSelection = typeof ModelSelection.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
/** Historical wire fallback for events and commands that predate runtime modes. */
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";
/** Access level shown for a new composer until the user chooses another one. */
export const DEFAULT_NEW_THREAD_RUNTIME_MODE: RuntimeMode = "auto";
/** Every runtime mode, ordered from most supervised to most permissive. */
export const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
/**
 * Runtime modes every driver supported before per-provider gating existed.
 * Used as the fallback when a provider snapshot does not advertise
 * `supportedRuntimeModes` (older servers, drivers without native auto).
 */
/**
 * Id prefix of the activity that lists a turn's changed files from its
 * checkpoint (`checkpoint-files:<thread>:<turn>:<turn count>`).
 */
export const CHECKPOINT_FILES_ACTIVITY_ID_PREFIX = "checkpoint-files:";
export const LEGACY_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];
export const ProviderInteractionMode = Schema.Literals(["default", "plan"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";
export const ProviderRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "permissions",
  "terminal-input",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;
export const AssistantDeliveryMode = Schema.Literals(["buffered", "streaming"]);
export type AssistantDeliveryMode = typeof AssistantDeliveryMode.Type;
export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;
export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

/**
 * How a question was left without an answer: the user skipped it, closed the
 * card, or answered in the chat instead. Only for a question asked with
 * `canLeaveUnanswered` (UserInputRequestedPayload).
 */
export const UserInputUnansweredReason = Schema.Literals([
  "skipped",
  "dismissed",
  "replied_in_chat",
]);
export type UserInputUnansweredReason = typeof UserInputUnansweredReason.Type;
/** Question id to how it went unanswered. */
export const UserInputUnanswered = Schema.Record(Schema.String, UserInputUnansweredReason);
export type UserInputUnanswered = typeof UserInputUnanswered.Type;

/** A stretch of a message's `text`, counted as JavaScript strings are; `end` is past its last character. */
export const MessageTextRange = Schema.Struct({ start: NonNegativeInt, end: NonNegativeInt });
export type MessageTextRange = typeof MessageTextRange.Type;

/** As many as Claude Code reads on one message. */
export const MESSAGE_PASTED_RANGES_MAX = 100;

/**
 * The parts of a user message's `text` its sender brought in rather than
 * wrote, in order: attached terminal output, a file selection, a quoted review
 * comment, a check's output. A driver that can say so to its provider does
 * (ProviderSendTurnInput.pastes), so a line in there is never taken for the
 * user's own request or approval. Absent: nothing in it is known to be.
 */
export const MessagePastedRanges = Schema.Array(MessageTextRange).check(
  Schema.isMaxLength(MESSAGE_PASTED_RANGES_MAX),
);
export type MessagePastedRanges = typeof MessagePastedRanges.Type;

/**
 * A part of a text an agent is sent, word for word, and what the agent that
 * wrote it is called. No `from`: the user wrote it, so what they quote in there
 * isn't taken for the agent's. Whole lines, never the middle of one.
 */
export const AgentText = Schema.Struct({
  from: Schema.optional(Schema.String),
  text: Schema.String,
});
export type AgentText = typeof AgentText.Type;

/** Where an agent's part stands, for a text that is stored. */
export const AgentTextRange = Schema.Struct({ ...MessageTextRange.fields, from: Schema.String });
export type AgentTextRange = typeof AgentTextRange.Type;

/**
 * The longest chat reply that answers questions. Claude takes up to 32,768
 * characters per answer; this leaves room for the words around the reply.
 */
export const USER_INPUT_CHAT_REPLY_MAX_CHARS = 30_000;
/** What the user wrote in the chat instead of answering the questions. Text only. */
export const UserInputChatReply = Schema.Struct({
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(USER_INPUT_CHAT_REPLY_MAX_CHARS)),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
});
export type UserInputChatReply = typeof UserInputChatReply.Type;

export const PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000;
export const PROVIDER_SEND_TURN_MAX_ATTACHMENTS = 8;
export const PROVIDER_SEND_TURN_MAX_SKILLS = 32;
export const PROVIDER_SEND_TURN_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const PROVIDER_SEND_TURN_MAX_FILE_BYTES = 10 * 1024 * 1024;
const PROVIDER_SEND_TURN_MAX_ATTACHMENT_DATA_URL_CHARS = 14_000_000;
const CHAT_ATTACHMENT_ID_MAX_CHARS = 128;
// Correlation id is command id by design in this model.
export const CorrelationId = CommandId;
export type CorrelationId = typeof CorrelationId.Type;

const ChatAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_ATTACHMENT_ID_MAX_CHARS),
  Schema.isPattern(/^[a-z0-9_-]+$/i),
);
export type ChatAttachmentId = typeof ChatAttachmentId.Type;

export const ChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
});
export type ChatImageAttachment = typeof ChatImageAttachment.Type;

const UploadChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENT_DATA_URL_CHARS),
  ),
});
export type UploadChatImageAttachment = typeof UploadChatImageAttachment.Type;

/** Non-image attachment kinds. `pdf` maps to native provider document
 *  support where available; `text` covers text-shaped files (plain text,
 *  markdown, CSV, JSON, code, logs) that providers receive as text
 *  documents; `other` is any other file (a Word document, a spreadsheet, an
 *  archive), which agents read from its staged path with their own tools.
 *  The server derives the kind from the MIME type, the file name and the
 *  bytes; clients never choose it. */
export const ChatFileAttachmentKind = Schema.Literals(["pdf", "text", "other"]);
export type ChatFileAttachmentKind = typeof ChatFileAttachmentKind.Type;

export const ChatFileAttachment = Schema.Struct({
  type: Schema.Literal("file"),
  kind: ChatFileAttachmentKind,
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_FILE_BYTES)),
});
export type ChatFileAttachment = typeof ChatFileAttachment.Type;

const UploadChatFileAttachment = Schema.Struct({
  type: Schema.Literal("file"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_FILE_BYTES)),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENT_DATA_URL_CHARS),
  ),
});
export type UploadChatFileAttachment = typeof UploadChatFileAttachment.Type;

export const ChatAttachment = Schema.Union([ChatImageAttachment, ChatFileAttachment]);
export type ChatAttachment = typeof ChatAttachment.Type;
const UploadChatAttachment = Schema.Union([UploadChatImageAttachment, UploadChatFileAttachment]);
export type UploadChatAttachment = typeof UploadChatAttachment.Type;

/** A skill explicitly selected in the composer. The visible `$name` marker
 * remains in message text while this reference preserves the provider-native
 * path needed to load the exact skill without another discovery pass. */
export const ChatSkillReference = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
});
export type ChatSkillReference = typeof ChatSkillReference.Type;
export const ChatSkillReferenceList = Schema.Array(ChatSkillReference).check(
  Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_SKILLS),
);

const decodeChatAttachmentExit = Schema.decodeUnknownExit(ChatAttachment);

/**
 * Persistence-read variant of `Schema.Array(ChatAttachment)` that drops
 * entries the current build cannot decode instead of failing the whole row.
 * Stored attachments outlive the build that wrote them — a schema-diverged
 * instance sharing the same state directory (or a later release) may persist
 * attachment kinds this build does not know. Those must degrade to
 * "attachment not shown" on read paths, never fail the surrounding record.
 */
export const ChatAttachmentListLenient = Schema.Array(Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Array(ChatAttachment),
    SchemaTransformation.transformEffect({
      decode: (entries) =>
        Effect.succeed(
          entries.filter((entry) =>
            Exit.isSuccess(decodeChatAttachmentExit(entry)),
          ) as ReadonlyArray<typeof ChatAttachment.Encoded>,
        ),
      encode: (attachments) => Effect.succeed(attachments as ReadonlyArray<unknown>),
    }),
  ),
);

/**
 * Reads stored attachment bytes over the WebSocket RPC channel. Relay-paired
 * clients (phonelink) have no HTTP path to the server, so the `/attachments`
 * route is unreachable for them; this is their transport for previews.
 */
export const ChatAttachmentReadInput = Schema.Struct({
  offset: Schema.optionalKey(NonNegativeInt),
  attachmentId: ChatAttachmentId,
});
export type ChatAttachmentReadInput = typeof ChatAttachmentReadInput.Type;

export const ChatAttachmentReadResult = Schema.Struct({
  attachmentId: ChatAttachmentId,
  mimeType: TrimmedNonEmptyString,
  base64: Schema.String,
  sizeBytes: NonNegativeInt,
});
export type ChatAttachmentReadResult = typeof ChatAttachmentReadResult.Type;

export class ChatAttachmentReadError extends Schema.TaggedError<ChatAttachmentReadError>()(
  "ChatAttachmentReadError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Reads a Codex-owned inline visualization fragment for a thread. The client
 * supplies only the public Threadlines thread id and the filename emitted in
 * the assistant response; the server derives the provider session and Codex
 * home so arbitrary filesystem paths never cross the RPC boundary.
 */
export const CodexInlineVisualizationFileName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/),
);
export type CodexInlineVisualizationFileName = typeof CodexInlineVisualizationFileName.Type;

export const CodexInlineVisualizationReadInput = Schema.Struct({
  threadId: ThreadId,
  file: CodexInlineVisualizationFileName,
});
export type CodexInlineVisualizationReadInput = typeof CodexInlineVisualizationReadInput.Type;

export const CodexInlineVisualizationReadResult = Schema.Struct({
  file: CodexInlineVisualizationFileName,
  contents: Schema.String,
  sizeBytes: NonNegativeInt,
});
export type CodexInlineVisualizationReadResult = typeof CodexInlineVisualizationReadResult.Type;

export class CodexInlineVisualizationReadError extends Schema.TaggedError<CodexInlineVisualizationReadError>()(
  "CodexInlineVisualizationReadError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const ProjectScriptIcon = Schema.Literals([
  "play",
  "test",
  "lint",
  "configure",
  "build",
  "debug",
]);
export type ProjectScriptIcon = typeof ProjectScriptIcon.Type;

export const DEFAULT_VERIFY_MAX_RETRIES = 2;
export const MAX_VERIFY_MAX_RETRIES = 5;
export const DEFAULT_VERIFY_TIMEOUT_SECONDS = 120;
export const MIN_VERIFY_TIMEOUT_SECONDS = 10;
export const MAX_VERIFY_TIMEOUT_SECONDS = 600;

export const ProjectScript = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  icon: ProjectScriptIcon,
  runOnWorktreeCreate: Schema.Boolean,
  /**
   * Run this script in a worktree right before Threadlines deletes it. One
   * script per project. Absent: no. An older app leaves it out when it saves
   * the scripts, so clients that know it always send it.
   */
  runOnWorktreeDelete: Schema.optional(Schema.Boolean),
  /**
   * Run this script automatically after an agent turn edits files. The scripts
   * with this on run one after another, in list order.
   * Absent on older rows means false.
   */
  verifyOnTurnEnd: Schema.optional(Schema.Boolean),
  /**
   * Automatic fix-and-recheck retry cap after a failed verification
   * (0 reports without retrying, default 2, max 5).
   */
  verifyMaxRetries: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_VERIFY_MAX_RETRIES })),
  ),
  /**
   * Per-run timeout in seconds before terminating the process tree
   * (default 120, range 10..600).
   */
  verifyTimeoutSeconds: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({
        minimum: MIN_VERIFY_TIMEOUT_SECONDS,
        maximum: MAX_VERIFY_TIMEOUT_SECONDS,
      }),
    ),
  ),
});
export type ProjectScript = typeof ProjectScript.Type;

export const MAX_WORKTREE_VARIABLES = 40;
export const MAX_WORKTREE_VARIABLE_NAME_LENGTH = 128;
export const MAX_WORKTREE_VARIABLE_VALUE_LENGTH = 2_000;

/**
 * An environment variable every command in this project's worktrees gets. The
 * value can hold `{port}` and `{port+1}` to `{port+9}`: that worktree's own
 * ports (`@threadlines/shared/worktreeVariables`).
 */
export const WorktreeVariable = Schema.Struct({
  name: Schema.String.check(
    Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/),
    Schema.isMaxLength(MAX_WORKTREE_VARIABLE_NAME_LENGTH),
  ),
  value: Schema.String.check(Schema.isMaxLength(MAX_WORKTREE_VARIABLE_VALUE_LENGTH)),
});
export type WorktreeVariable = typeof WorktreeVariable.Type;

export const WorktreeVariables = Schema.Array(WorktreeVariable).check(
  Schema.isMaxLength(MAX_WORKTREE_VARIABLES),
);

/**
 * Project capability kind.
 *
 * - `workspace`: a normal user project rooted in a repository/workspace.
 * - `general-chat`: the hidden system project backing project-independent
 *   General Chat threads. Source-control, worktree, and project-script
 *   capabilities are disabled for this kind, and it is excluded from normal
 *   project listings.
 */
export const ProjectKind = Schema.Literals(["workspace", "general-chat"]);
export type ProjectKind = typeof ProjectKind.Type;
export const DEFAULT_PROJECT_KIND: ProjectKind = "workspace";
export const GENERAL_CHATS_PROJECT_ID = ProjectId.make("project-general-chats");

export const OrchestrationProject = Schema.Struct({
  id: ProjectId,
  kind: ProjectKind.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_KIND))),
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  /** This project's threads send no phone alerts. Absent means they do. */
  phoneAlertsMuted: Schema.optional(Schema.Boolean),
  /** Absent or empty: worktrees get only their first port, `THREADLINES_WORKTREE_PORT`. */
  worktreeVariables: Schema.optional(WorktreeVariables),
  /**
   * The project's lead chat. Absent or null: none.
   * Read it through `projectLeadThreadId` (@threadlines/shared/projectLead),
   * which treats a pointer at an archived or missing thread as none.
   */
  leadThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationProject = typeof OrchestrationProject.Type;

/**
 * Narrow project metadata used by administrative project commands.
 *
 * Keep this independent from the full project read model so command-line
 * project discovery never needs to hydrate thread bodies, scripts, model
 * configuration, or repository identity.
 */
export const OrchestrationProjectCatalogEntry = Schema.Struct({
  id: ProjectId,
  kind: ProjectKind.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_KIND))),
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  /** The project's lead chat, when it has an open one. */
  leadThreadId: Schema.optional(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestrationProjectCatalogEntry = typeof OrchestrationProjectCatalogEntry.Type;

export const OrchestrationProjectCatalogSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProjectCatalogEntry),
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectCatalogSnapshot = typeof OrchestrationProjectCatalogSnapshot.Type;

/**
 * Room tools: requests one room agent makes of another.
 * `ask` and `review` are answered read-only on the side; `hand_off`
 * gives the target the next working turn, and its reply comes back. `invite`
 * asks the user to bring in an agent the thread does not have, for a review;
 * its review's answer comes back as a
 * reply.
 */
export const RoomAgentRequestKind = Schema.Literals(["ask", "review", "hand_off", "invite"]);
export type RoomAgentRequestKind = typeof RoomAgentRequestKind.Type;

/**
 * What a message is in a room request: the request itself, or the routed
 * reply to a hand-off.
 */
export const RoomAgentMessageKind = Schema.Literals([
  "ask",
  "review",
  "hand_off",
  "invite",
  "reply",
]);
export type RoomAgentMessageKind = typeof RoomAgentMessageKind.Type;

/** How a room request ended. */
export const RoomAgentRequestOutcome = Schema.Literals([
  "answered",
  "failed",
  "stopped",
  "timeout",
  "cancelled",
  /** An invite the user said no to. */
  "declined",
]);
export type RoomAgentRequestOutcome = typeof RoomAgentRequestOutcome.Type;

/** An agent in a room, named by its participant id. Null: the thread's own agent. */
export const RoomAgentRef = Schema.Struct({
  participantId: Schema.NullOr(ThreadParticipantId),
});
export type RoomAgentRef = typeof RoomAgentRef.Type;

/**
 * An agent as it was when a message was written, so the chat keeps naming it
 * that way after its model or options change.
 */
export const MessageAgentModel = Schema.Struct({
  /** Its model, options (reasoning and the like) included. */
  modelSelection: ModelSelection,
  /** The start already decided whether to save this manual switch. Ignore its late settings save. */
  limitSwitchHandled: Schema.optionalKey(Schema.Literal(true)),
  /** The account whose failed or interrupted turn this automatic switch continues. */
  automaticSwitchFrom: Schema.optionalKey(ProviderInstanceId),
  /** The pick a switch to a backup left. A switch between accounts keeps its model. */
  automaticSwitchFromModel: Schema.optionalKey(ModelSelection),
  /** The chat's latest turn at that switch. A newer one means the backup took the message. */
  automaticSwitchAfterTurn: Schema.optionalKey(TurnId),
  /** Newer turns that hold none of it. See RefusedMove. */
  automaticSwitchRefusedTurns: Schema.optionalKey(Schema.Array(TurnId)),
  /** The user also chose to retry at reset. An unsent switch can still wait for it. */
  resetAfterSwitch: Schema.optionalKey(IsoDateTime),
  /** An added agent's handle at the time. Its number survives a model switch. */
  handle: Schema.optional(TrimmedNonEmptyString),
  /**
   * Its place among the agents then on that model, in the order they joined,
   * the thread's own agent first: 1 goes by the model's name alone, 2 is
   * "GPT-6 Astra 2".
   */
  nameIndex: PositiveInt,
});
export type MessageAgentModel = typeof MessageAgentModel.Type;

/** What an independent review was given besides its request. */
export const RoomReviewBasis = Schema.Struct({
  /** `uncommitted`: the checkout's changes; `range`: `base..head`. */
  kind: Schema.Literals(["uncommitted", "range"]),
  base: Schema.optional(TrimmedNonEmptyString),
  head: Schema.optional(TrimmedNonEmptyString),
  files: NonNegativeInt,
  /** The captured diff was cut to fit. */
  truncated: Schema.Boolean,
  capturedAt: IsoDateTime,
});
export type RoomReviewBasis = typeof RoomReviewBasis.Type;

/**
 * Everything an independent review received besides the fixed preamble and
 * its request text, kept on the request message so the chat can show it
 * after the review is over.
 */
export const RoomReviewInput = Schema.Struct({
  /** Reviews started together share this id, including after a reload. */
  batchId: Schema.optional(CommandId),
  /** What is under review, in the asking agent's few words, for the user.
   *  The reviewer isn't given it. */
  title: Schema.optional(TrimmedNonEmptyString),
  basis: RoomReviewBasis,
  /** The captured diff, bounded. */
  diff: Schema.String,
});
export type RoomReviewInput = typeof RoomReviewInput.Type;

/**
 * What the user can answer an agent's invite with: `review`, a one-off
 * independent review by a guest that never joins; `teammate`, the agent joins
 * the thread (it becomes a room) and does the review; `decline`, nothing runs
 * and the thread's agents cannot invite again until the user writes.
 */
export const RoomAgentInviteChoice = Schema.Literals(["review", "teammate", "decline"]);
export type RoomAgentInviteChoice = typeof RoomAgentInviteChoice.Type;

/** How an invited agent is paid for, as shown when the user was asked. */
export const RoomAgentInviteBilling = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** "Codex · ChatGPT Pro", "Claude · API key". */
  label: TrimmedNonEmptyString,
  /** Billed per use (an API key) rather than by a plan's limits. */
  perUse: Schema.Boolean,
});
export type RoomAgentInviteBilling = typeof RoomAgentInviteBilling.Type;

/**
 * An agent's invite, kept on its request message: why it asked, what it
 * suggested, who pays, and once decided, what was chosen and whether that
 * happened without asking the user (the "without asking" setting).
 */
export const RoomAgentInvite = Schema.Struct({
  reason: TrimmedNonEmptyString,
  suggestion: Schema.Literals(["review", "teammate"]),
  billing: RoomAgentInviteBilling,
  choice: Schema.optional(RoomAgentInviteChoice),
  automatic: Schema.optional(Schema.Boolean),
});
export type RoomAgentInvite = typeof RoomAgentInvite.Type;

/**
 * Whether the thread's agents may bring in other agents (see RoomAgentInvite):
 * `off`, `ask` the user each time, or `auto`, without asking. A server
 * setting: the tools and the approval live on the server.
 */
export const AgentInvitesMode = Schema.Literals(["off", "ask", "auto"]);
export type AgentInvitesMode = typeof AgentInvitesMode.Type;

/**
 * Whether the thread's agents may start threads of their own (child threads):
 * `off`, `ask` the user each time, or `auto`,
 * without asking. A server setting, like AgentInvitesMode.
 */
export const AgentThreadsMode = Schema.Literals(["off", "ask", "auto"]);
export type AgentThreadsMode = typeof AgentThreadsMode.Type;

/**
 * The most a lead chat's pass may run with:
 * the lead's access and interaction mode when it passed it.
 */
export const LeadPassCeiling = Schema.Struct({
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type LeadPassCeiling = typeof LeadPassCeiling.Type;

/**
 * The most a parent thread's work may run with in the thread it sent it to
 * (docs/design/agent-autonomy-no-limits.md, "Access"), kept on the message
 * that carries it and on what starts a turn from it. `requestCeiling`: the
 * sender's access when it sent, or its pass ceiling if that was narrower;
 * every decision that starts a turn from the message, and the reactor when it
 * prepares and starts that turn, refuse when the thread has more access by
 * then. A continue (a usage limit reset, a restart, an account switch) copies
 * it from the message that started the turn it continues. `passBlocked`: the
 * sender was working on a lead chat's pass, so the turn this starts blocks
 * the receiver from starting threads too.
 * Absent: no ceiling (the user's own messages, and work queued
 * before the ceiling existed, which gets one when its turn starts).
 */
export const MessageAccessFields = {
  requestCeiling: Schema.optional(LeadPassCeiling),
  passBlocked: Schema.optional(Schema.Literal(true)),
};

/** Project IDs bind the approval. Titles are labels captured for the two participants. */
export const PeerMessageCrossProject = Schema.Struct({
  senderProjectId: ProjectId,
  targetProjectId: ProjectId,
  senderProjectTitle: Schema.String,
  targetProjectTitle: Schema.String,
});
export type PeerMessageCrossProject = typeof PeerMessageCrossProject.Type;

/**
 * A message that crossed between a thread and one it started: a `request` its
 * parent's agent wrote into the child, or a `report`, the child's answer
 * delivered into the parent. An agent wrote it either way, never the user. A
 * report carries the stamps it was delivered under (the parent's delivery
 * epoch and the child's attachment epoch), so one cancelled meanwhile (Stop,
 * wrapping the parent, separating the child) is never sent.
 */
export const ThreadMessageOrigin = Schema.Struct({
  /** The sender started this thread without requesting a report. */
  noReport: Schema.optional(Schema.Literal(true)),
  threadId: ThreadId,
  requestId: ChildRequestId,
  kind: Schema.Literals(["request", "report"]),
  deliveryEpoch: Schema.optional(NonNegativeInt),
  attachmentEpoch: Schema.optional(NonNegativeInt),
  /**
   * The computer `threadId` lives on, when it is another one (a linked
   * computer). Absent: this computer.
   */
  environmentId: Schema.optional(EnvironmentId),
  /**
   * A report about a thread that was never made: its setup failed before the
   * thread existed (a thread is made last).
   * With no child to check, only Stop or a wrap (the delivery epoch) cancels it.
   */
  neverMade: Schema.optional(Schema.Boolean),
  /**
   * A pass: the project's lead chat passed this
   * message into a thread it did not start. The lead's access and interaction
   * mode when it passed it, kept on the message for good: every decision that
   * starts a turn from it refuses when the thread has more access by then.
   * Nothing is owed back for a pass: no request is recorded on the lead.
   * Only a pass carries it.
   */
  ceiling: Schema.optional(LeadPassCeiling),
  /** A user-approved message from a peer instead of an assignment from a project lead. */
  peer: Schema.optional(Schema.Literal(true)),
  crossProject: Schema.optional(PeerMessageCrossProject),
  /** Where an unsuccessful peer delivery may leave a status, even after its receipt ages out. */
  peerSender: Schema.optional(
    Schema.Struct({ sessionKey: TrimmedNonEmptyString, runtimeAgentId: TrimmedNonEmptyString }),
  ),
  /** A pass: the lead's agent that passed it (a room's agent), for its notes. Absent: its own. */
  passedBy: Schema.optional(ThreadParticipantId),
  /**
   * A report no request asked for: a turn the child took on its own after
   * its answer went back (a report from one of its own threads, a check-back,
   * a scheduled run, background work that finished). `requestId` is then
   * derived from the child's turn. Absent: an answer to a request.
   */
  followUp: Schema.optional(Schema.Literal(true)),
});
export type ThreadMessageOrigin = typeof ThreadMessageOrigin.Type;

/**
 * A thread another computer's agent started here over a computer link:
 * which link asked, and the asking thread on
 * that computer. Set at creation, and only by the server's link handler; such
 * a thread gets no Threadlines agent tools. Cleared in one case only, by this
 * computer: the asking thread moved here over that same link and took the
 * thread back as its own child (ThreadAdoptedFromLink).
 */
export const ThreadRemoteOrigin = Schema.Struct({
  /** The asking computer's device id on this server (its link). */
  linkDeviceId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  /**
   * `environmentId` is the computer the link was made for (pinned by the
   * invite this server made), not only what the asking computer said. False
   * or missing: unconfirmed.
   */
  environmentPinned: Schema.optional(Schema.Boolean),
  environmentLabel: TrimmedNonEmptyString,
  threadId: ThreadId,
  threadTitle: TrimmedNonEmptyString,
  /**
   * The access the link started the thread with. A request that arrives over
   * the link with no ceiling (an older sender) runs with no more than this
   * (docs/design/agent-autonomy-no-limits.md, "Access"). Absent: a thread
   * started before it was kept.
   */
  launchedAccess: Schema.optional(LeadPassCeiling),
});
export type ThreadRemoteOrigin = typeof ThreadRemoteOrigin.Type;

/**
 * A thread another computer's agent started here that became a child here
 * when that agent's thread moved here over the same link (docs/design/
 * fleet.md, Part 3f, (g), "Also when the child's computer is the target"):
 * the computer it was started from. `fenced`: it still works behind the link
 * fence (no Threadlines tools, and it moves only back to `environmentId`)
 * until a message the user sends here starts a turn in it. Written only by
 * this computer, in the decision that imports the parent.
 */
export const ThreadAdoptedFromLink = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  fenced: Schema.Boolean,
});
export type ThreadAdoptedFromLink = typeof ThreadAdoptedFromLink.Type;

/**
 * A thread a scheduled task's run started:
 * "Scheduled · <task>" on its inbox row. Set once, at creation, and only by
 * the server's scheduler. `taskName` is the name when the run started; the
 * task may be renamed or deleted since.
 */
export const ThreadScheduledRun = Schema.Struct({
  taskId: ScheduledTaskId,
  taskName: TrimmedNonEmptyString,
  slotUtc: IsoDateTime,
  /** An event task's run: "Event · <task>". */
  event: Schema.optionalKey(Schema.Boolean),
});
export type ThreadScheduledRun = typeof ThreadScheduledRun.Type;

/** Attention facts retained while a continued task runs or has finished quietly. */
export const ScheduledAttention = Schema.Struct({
  messageId: MessageId,
  turnId: Schema.NullOr(TurnId),
  previousTurnId: Schema.NullOr(TurnId),
  previousCompletedAt: Schema.NullOr(Schema.String),
  previousStartedAt: Schema.NullOr(Schema.String),
  previousUserMessageAt: Schema.NullOr(Schema.String),
  previousActivityAt: Schema.String,
  previousFailedAt: Schema.NullOr(Schema.String),
  retainedFailedCheckId: Schema.optional(Schema.String),
  quiet: Schema.Boolean,
});
export type ScheduledAttention = typeof ScheduledAttention.Type;

/**
 * Where a thread's worktree came from, when Threadlines did not make it for
 * that thread. The thread works there without owning it: its first turn
 * never renames the branch, the project's setup script is not run for it,
 * deleting it never offers to remove the folder, and a revert in it only
 * undoes its own edits. It describes the current `worktreePath`, and goes
 * when the thread moves to another checkout.
 *
 * - `thread`: another thread's, which the agent steering both pointed this
 *  one at (thread_start and thread_send `checkout`).
 * - `existing`: one the repository already had, made outside Threadlines,
 *  that the user picked up.
 */
export const ThreadWorktreeOrigin = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("thread"),
    /** The thread whose worktree it is. It may be archived or deleted since. */
    threadId: ThreadId,
  }),
  Schema.Struct({ kind: Schema.Literal("existing") }),
]);
export type ThreadWorktreeOrigin = typeof ThreadWorktreeOrigin.Type;

/**
 * Always-on assistants Threadlines knows by name and mark
 * (docs/design/assistants.md). Several sign in through someone else's
 * service (Grok Bot through Cursor's), so which one it is is a guess from
 * its sign-in until the user picks.
 */
export const KnownAssistant = Schema.Literals(["grok-bot", "chatgpt", "claude", "muse", "cursor"]);
export type KnownAssistant = typeof KnownAssistant.Type;

/**
 * An outside agent: a coding agent running
 * outside Threadlines that signed in to this computer's `/mcp/connect`. On a
 * thread it started (`outsideOrigin`, set once at creation) and on each
 * message it wrote (`fromOutside`); only the `/mcp/connect` handler sets
 * either. `name` is the one the agent gave when it signed in: shown as given,
 * never as verified. Such a thread gets no Threadlines agent tools.
 */
export const OutsideAgentRef = Schema.Struct({
  connectionId: OutsideAgentConnectionId,
  name: TrimmedNonEmptyString,
  /**
   * Which known assistant it was when this was written, for its mark (a
   * thread it started shows it in the sidebar and header). Absent for local
   * agents, for an assistant Threadlines couldn't place, and on refs written
   * before it was kept.
   */
  assistant: Schema.optionalKey(KnownAssistant),
});
export type OutsideAgentRef = typeof OutsideAgentRef.Type;

/**
 * What an outside connection may do. `see`: projects, agents, and every
 * thread's status and messages in its projects. `start`: that, plus start
 * threads and send to or stop the threads it started. `work`: that, plus
 * send to, stop and answer agents' questions in any thread in its projects,
 * never approvals. Only the user grants `work`; no sign-in asks for it.
 */
export const OutsideAgentAccess = Schema.Literals(["see", "start", "work"]);
export type OutsideAgentAccess = typeof OutsideAgentAccess.Type;

/**
 * A turn an outside agent started: who, its level when it asked, and the
 * highest access the thread may have for the turn to run (its connection's
 * ceiling then). The decider refuses the turn when the thread's access is
 * above it, and in a thread it didn't start unless the level is `work`.
 * Events written before levels were carried read as `start`.
 */
export const OutsideTurnOrigin = Schema.Struct({
  ...OutsideAgentRef.fields,
  access: OutsideAgentAccess.pipe(Schema.withDecodingDefault(Effect.succeed("start" as const))),
  maxRuntimeMode: RuntimeMode,
});
export type OutsideTurnOrigin = typeof OutsideTurnOrigin.Type;

/**
 * An agent of the thread (a room participant; null: the thread's own agent)
 * that outside text reached, and every connection that reached it
 * (docs/design/assistants.md, "Build plan: step 3"). While it's listed, that
 * agent's Threadlines agent tools only read, inside those connections'
 * grants, and the browser panel is off for it. It ends when the agent's
 * runtime starts fresh at a turn that isn't from outside.
 */
export const OrchestrationOutsideWork = Schema.Struct({
  participantId: Schema.NullOr(ThreadParticipantId),
  connections: Schema.Array(OutsideAgentRef),
  since: IsoDateTime,
  /**
   * Bumped each time outside text reaches the agent. A clear names the
   * version it saw, so outside text that arrived while the agent was being
   * started fresh keeps its mark.
   */
  version: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(1))),
});
export type OrchestrationOutsideWork = typeof OrchestrationOutsideWork.Type;
/**
 * Moving a thread to a linked computer: how far
 * it got. `awaiting_approval`: its user is asked first; when it took every
 * byte already (`sentBytes` equals `totalBytes`), only their Allow is left.
 *
 * Closed, and decoded by every client inside thread shells: a new phase here
 * would break an older client's whole shell stream. New states go in new
 * optional fields instead (OrchestrationThreadMove.waitingForTarget).
 */
export const ThreadMovePhase = Schema.Literals([
  "exporting",
  "awaiting_approval",
  "sending",
  "importing",
]);
export type ThreadMovePhase = typeof ThreadMovePhase.Type;

/** The computer a thread moves to, by the name it had when the move started. */
export const ThreadMoveTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
});
export type ThreadMoveTarget = typeof ThreadMoveTarget.Type;

/** A check-back's prompt is kept up to this many characters (OrchestrationCheckBack.prompt). */
export const CHECK_BACK_PROMPT_MAX_CHARS = 2_000;

/**
 * A time an agent set itself to come back to the thread (Claude's
 * ScheduleWakeup and CronCreate). It belongs to the agent that set it, not
 * to the session slot, and lives only as long as that agent's runtime unless
 * `durable`.
 */
export const OrchestrationCheckBack = Schema.Struct({
  /** The provider's id for the schedule. */
  id: TrimmedNonEmptyString,
  /** The room agent that set it; null for the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  /** When it fires next. */
  scheduledFor: IsoDateTime,
  /** True when the provider stated the time; false when it was worked out
   *  from the schedule, which the provider may run a little late. */
  exact: Schema.Boolean,
  recurring: Schema.Boolean,
  /** The provider's own wording of a repeating schedule ("every 5 minutes"). */
  schedule: Schema.optional(TrimmedNonEmptyString),
  /** Why the agent will come back, in its words, clipped. */
  description: Schema.optional(TrimmedNonEmptyString),
  /**
   * What the agent will be told when it comes back, as it wrote it, clipped
   * at CHECK_BACK_PROMPT_MAX_CHARS: what a moved thread's agent is told to
   * set again on the computer it moved to.
   */
  prompt: Schema.optional(TrimmedNonEmptyString),
  /** The schedule as a cron expression, when the agent gave one. */
  cron: Schema.optional(TrimmedNonEmptyString),
  /** Saved by the provider to outlive the runtime that set it. */
  durable: Schema.Boolean,
  /**
   * The runtime that could fire it has ended (any reason), so it can't fire
   * until that agent runs again, whose runtime then reports its list afresh
   * and clears this. A dormant check-back doesn't make a thread still going
   * (docs/design/agent-autonomy-no-limits.md, "Stop"). Set by the server.
   */
  dormant: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationCheckBack = typeof OrchestrationCheckBack.Type;

/**
 * What the other computer takes beyond a plain thread,
 * as it said when the move was checked: `threadState`, a goal,
 * check-backs, pull request switches, queued messages and plans;
 * `generalChats`, a thread with no git checkout. Absent fields: it doesn't.
 * The decider can't see links, so the answer travels on the move's commands.
 */
export const ThreadMoveTakes = Schema.Struct({
  threadState: Schema.optional(Schema.Literal(true)),
  generalChats: Schema.optional(Schema.Literal(true)),
  /**
   * A thread with more than one agent, its agents' sessions and records.
   */
  rooms: Schema.optional(Schema.Literal(true)),
  /**
   * The marks outside work left on the thread's agents
   * (OrchestrationOutsideWork), so an agent limited here is limited there.
   */
  outsideWork: Schema.optional(Schema.Literal(true)),
  /**
   * A thread that started threads: it
   * moves with the children picked to come, lands before them, and the rest
   * stay here as their own threads.
   */
  families: Schema.optional(Schema.Literal(true)),
  /**
   * A thread moving across the link its work came over:
   * a child without its parent, which stays its parent's child
   * there, and a thread another computer's agent started, going back home.
   */
  linkLineage: Schema.optional(Schema.Literal(true)),
  /** Keeps a peer wake's author in moved history without accepting it as a new request. */
  peerMessageHistory: Schema.optional(Schema.Literal(true)),
  /**
   * A thread that started threads on that computer:
   * those threads become its children there again
   * (PeerMoveManifest.startedThere).
   */
  adoptsChildren: Schema.optional(Schema.Literal(true)),
});
export type ThreadMoveTakes = typeof ThreadMoveTakes.Type;

/**
 * A parent and the children that move with it,
 * as each member's move records it: the family's id, and on a
 * child, its parent. A child's move is only ever queued while its parent
 * holds a move with the same id, and the other computer lands the parent
 * first. Absent on a move: it moves on its own.
 */
export const ThreadMoveFamily = Schema.Struct({
  id: ThreadMoveFamilyId,
  /** A child's: the parent it moves with. Absent: the parent. */
  parentThreadId: Schema.optional(ThreadId),
});
export type ThreadMoveFamily = typeof ThreadMoveFamily.Type;

/**
 * Which of the other computer's agents a room agent moves as:
 * one of its agents by its own
 * instance id, or null to leave the agent out (it arrives as having left).
 * An agent of the room not listed takes the agent that computer suggests.
 */
export const ThreadMoveRoomAgentChoice = Schema.Struct({
  participantId: ThreadParticipantId,
  agent: Schema.NullOr(ModelSelection),
});
export type ThreadMoveRoomAgentChoice = typeof ThreadMoveRoomAgentChoice.Type;

/**
 * What a move's stop took from the thread:
 * its goal was working (`goalActive`), and the
 * check-backs its agent had set, which end with its session. Recorded by the
 * decision that plans the stop, and only ever added to, so the thread gets
 * them back if the move doesn't happen and the other computer picks them up
 * if it does.
 */
export const ThreadMoveInterrupted = Schema.Struct({
  goalActive: Schema.optional(Schema.Literal(true)),
  checkBacks: Schema.optional(Schema.Array(OrchestrationCheckBack)),
  /**
   * "Stop and move now" ended the thread's waiting on this many threads it
   * started, as Stop does: the "Moved
   * here" line says so. Absent: none.
   */
  childRequestsStopped: Schema.optional(PositiveInt),
});
export type ThreadMoveInterrupted = typeof ThreadMoveInterrupted.Type;

/**
 * What a move that didn't happen owes the thread back:
 * what its stop took (`interrupted`), and a send of the
 * queued messages that waited for the move. Recorded by the decision that
 * ends the move without moving it, and cleared once the server paid it, so a
 * restart in between still pays it.
 */
export const ThreadMoveRestore = Schema.Struct({
  target: ThreadMoveTarget,
  interrupted: Schema.optional(ThreadMoveInterrupted),
  /** The queued messages it held back: the queue is sent again. */
  queued: Schema.optional(Schema.Literal(true)),
  /**
   * Paid, but not yet through: the message the agent was told (`told`, queued
   * ahead of the user's) and, once it and the queue are sent, the goal the
   * provider is given again (`goalOwed`). Set only with neither `interrupted`
   * nor `queued`; cleared once done, so a restart in between finishes it.
   */
  told: Schema.optional(MessageId),
  goalOwed: Schema.optional(Schema.Literal(true)),
  at: IsoDateTime,
});
export type ThreadMoveRestore = typeof ThreadMoveRestore.Type;

/**
 * A thread moving, or moved, to a linked computer. From the moment it starts
 * the thread is frozen here: the decider refuses everything but archiving,
 * deleting, pinning, reading and the move's own steps. It unfreezes only when
 * the other computer confirms the move was dropped; once `movedAway` is set
 * the thread lives there and this copy stays read-only.
 */
export const OrchestrationThreadMove = Schema.Struct({
  transferId: ThreadMoveId,
  target: ThreadMoveTarget,
  /** The agent the other computer will run it with (its own instance id). */
  agent: ModelSelection,
  phase: ThreadMovePhase,
  /**
   * The other computer is busy with other moves and takes this one once
   * they're done (Part 3c); the thread stays frozen, at the phase it had.
   * Absent: not waiting for it.
   */
  waitingForTarget: Schema.optional(Schema.Boolean),
  sentBytes: Schema.optional(NonNegativeInt),
  totalBytes: Schema.optional(NonNegativeInt),
  /** The user asked to stop it; it stops once the other computer confirms. */
  cancelRequested: Schema.Boolean,
  startedAt: IsoDateTime,
  /**
   * The queued move this one started from (ThreadPendingMove.requestId), so a
   * Cancel the user pressed on the queued move cancels the transfer instead.
   * Absent: started straight away.
   */
  queuedRequestId: Schema.optional(ThreadMoveRequestId),
  /** The batch its queued move was part of (`moves.queueMany`). Absent: moved on its own. */
  batchId: Schema.optional(ThreadMoveBatchId),
  /** What the move's stop took from the thread (ThreadMoveInterrupted). Absent: nothing. */
  interrupted: Schema.optional(ThreadMoveInterrupted),
  /** What the other computer said it takes (ThreadMoveTakes). Absent: nothing beyond v1. */
  targetTakes: Schema.optional(ThreadMoveTakes),
  /** A room: the agent each of its agents moves as (ThreadMoveRoomAgentChoice). */
  roomAgents: Schema.optional(Schema.Array(ThreadMoveRoomAgentChoice)),
  /** The family it moves with (ThreadMoveFamily). Absent: on its own. */
  family: Schema.optional(ThreadMoveFamily),
  /** The other computer took it: the thread there. */
  movedAway: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      movedAt: IsoDateTime,
    }),
  ),
});
export type OrchestrationThreadMove = typeof OrchestrationThreadMove.Type;

/**
 * What a queued move waits for. Each goes
 * away on its own: the turn ends, the user answers, the background work
 * finishes. `words` finish "Moves to <computer> …", e.g. "when this turn ends".
 */
export const ThreadMoveWaitCode = Schema.Literals([
  "turn",
  "approval",
  "question",
  "side_turn",
  "background",
  "command_run",
  "workflow_run",
  "voice",
  "shared_checkout",
]);
export type ThreadMoveWaitCode = typeof ThreadMoveWaitCode.Type;

export const ThreadMoveWait = Schema.Struct({
  code: ThreadMoveWaitCode,
  words: TrimmedNonEmptyString,
});
export type ThreadMoveWait = typeof ThreadMoveWait.Type;

/**
 * `when-done`: the move starts once the thread is free. `stop-now`: the
 * thread's agent session ends first (its turn and background work with it).
 */
export const ThreadPendingMoveMode = Schema.Literals(["when-done", "stop-now"]);
export type ThreadPendingMoveMode = typeof ThreadPendingMoveMode.Type;

/**
 * `waiting`: for the thread to be free. `quiescing`: free, and its agent
 * sessions are being ended and proven gone; no session of the thread may
 * start or recover from here (ThreadSessionAdmission on the server).
 */
export const ThreadPendingMoveStage = Schema.Literals(["waiting", "quiescing"]);
export type ThreadPendingMoveStage = typeof ThreadPendingMoveStage.Type;

/** Who queued the move: the user, or the thread's own agent (`thread_move`) in that turn. */
export const ThreadMoveRequester = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("agent"), turnId: TurnId }),
]);
export type ThreadMoveRequester = typeof ThreadMoveRequester.Type;

/**
 * Why a move that is ready doesn't start yet. `target_unreachable`: the
 * other computer can't be reached ("Waiting for Mac mini to connect.").
 * `stop_unconfirmed`: an agent's processes couldn't be proven gone ("Couldn't
 * confirm the agent stopped: …"); the move never goes ahead without that.
 */
export const ThreadMoveHold = Schema.Struct({
  kind: Schema.Literals(["target_unreachable", "stop_unconfirmed"]),
  words: TrimmedNonEmptyString,
});
export type ThreadMoveHold = typeof ThreadMoveHold.Type;

/**
 * A move waiting for the thread to be free.
 * While one waits the thread takes no new work (approvals and answers the
 * running turn needs still go through); once the thread is free the move
 * becomes an ordinary move (OrchestrationThreadMove) in the same decision.
 * A thread has a pending move or a move, never both.
 */
export const ThreadPendingMove = Schema.Struct({
  requestId: ThreadMoveRequestId,
  target: ThreadMoveTarget,
  /**
   * The agent the other computer will run it with (its own instance id).
   * Absent: the one that computer suggests when the move starts.
   */
  agent: Schema.optional(ModelSelection),
  mode: ThreadPendingMoveMode,
  stage: ThreadPendingMoveStage,
  requestedAt: IsoDateTime,
  requestedBy: ThreadMoveRequester,
  /** What it waits for now, as the server last saw it. Absent or empty: nothing. */
  waitsFor: Schema.optional(Schema.Array(ThreadMoveWait)),
  /** Why a move that is ready doesn't start yet. Absent or null: nothing holds it. */
  hold: Schema.optional(Schema.NullOr(ThreadMoveHold)),
  /** Queued with other threads (`moves.queueMany`): their batch. Absent: on its own. */
  batchId: Schema.optional(ThreadMoveBatchId),
  /** What the move's stop took from the thread (ThreadMoveInterrupted). Absent: nothing yet. */
  interrupted: Schema.optional(ThreadMoveInterrupted),
  /**
   * What the other computer takes (ThreadMoveTakes), as it said when the move
   * was queued; one that couldn't be reached then is taken to take
   * everything, and is asked again before the thread's agent is stopped.
   * Absent: nothing beyond v1.
   */
  targetTakes: Schema.optional(ThreadMoveTakes),
  /** A room: the agent each of its agents moves as (ThreadMoveRoomAgentChoice). */
  roomAgents: Schema.optional(Schema.Array(ThreadMoveRoomAgentChoice)),
  /** The family it moves with (ThreadMoveFamily). Absent: on its own. */
  family: Schema.optional(ThreadMoveFamily),
});
export type ThreadPendingMove = typeof ThreadPendingMove.Type;

/** How a queued move ended: it started, the user cancelled it, it can't go, or the thread is gone. */
export const ThreadPendingMoveEndReason = Schema.Literals([
  "started",
  "cancelled",
  "blocked",
  "gone",
]);
export type ThreadPendingMoveEndReason = typeof ThreadPendingMoveEndReason.Type;

/**
 * Activity appended when a queued move ends without starting (blocked, or
 * the thread archived or deleted): "Didn't move: <words>". Its payload is a
 * ThreadMoveNotStartedPayload.
 */
export const ThreadMoveNotStartedActivityKind = "thread.move-not-started";
export const ThreadMoveNotStartedPayload = Schema.Struct({
  requestId: ThreadMoveRequestId,
  targetLabel: TrimmedNonEmptyString,
  reason: Schema.Literals(["blocked", "gone"]),
  words: TrimmedNonEmptyString,
});
export type ThreadMoveNotStartedPayload = typeof ThreadMoveNotStartedPayload.Type;

/**
 * A moved thread's agent session, when the move carried it:
 * `carried`, it arrived with the thread and hasn't proven itself yet;
 * `resumed`, a turn succeeded on it; `fell_back`, it couldn't be used here,
 * so the agent got a summary of the conversation instead. Absent: the move
 * carried no session (the summary), or the thread didn't move here. Only
 * ever an optional field: an older app that doesn't know it never reads it.
 */
export const ThreadNativeSession = Schema.Literals(["carried", "resumed", "fell_back"]);
export type ThreadNativeSession = typeof ThreadNativeSession.Type;

/**
 * Activity appended when a moved thread's carried agent session couldn't be
 * used here and its agent got a summary instead: "Couldn't resume the agent's
 * session here, so it got a summary instead." Its payload is a
 * ThreadNativeSessionFellBackPayload.
 */
export const ThreadNativeSessionFellBackActivityKind = "thread.native-session-fell-back";
export const ThreadNativeSessionFellBackReason = Schema.Literals(["resume_failed", "turn_failed"]);
export const ThreadNativeSessionFellBackPayload = Schema.Struct({
  /** `resume_failed`: the session wouldn't open here; `turn_failed`: its first turn was refused. */
  reason: ThreadNativeSessionFellBackReason,
  /** `turn_failed`: the message the refused turn sent, sent again once on a seeded session. */
  resendMessageId: Schema.optional(MessageId),
  /** Stop count when the refused turn ran: a resend that arrives after a Stop is refused. */
  chainEpoch: Schema.optional(NonNegativeInt),
  /** A room agent's carried session (OrchestrationThreadParticipant.nativeSession). Absent: the thread's own agent's. */
  participantId: Schema.optional(ThreadParticipantId),
});
export type ThreadNativeSessionFellBackPayload = typeof ThreadNativeSessionFellBackPayload.Type;

/** A thread that moved here from another computer, and where it came from. */
export const ThreadMovedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  /**
   * `environmentId` is the computer the link it came over was made for
   * (pinned by the invite this server made), not only what the sending
   * computer said. Absent: unconfirmed, so while it is fenced it moves
   * nowhere.
   */
  environmentPinned: Schema.optional(Schema.Literal(true)),
  label: TrimmedNonEmptyString,
  threadId: ThreadId,
  movedAt: IsoDateTime,
  /**
   * What it carried came from another computer, so it works fenced, as a
   * thread another computer's agent started here does (ThreadRemoteOrigin):
   * no Threadlines tools, until a message the user sends here starts a turn.
   * Absent: not fenced (anymore).
   */
  fenced: Schema.optional(Schema.Literal(true)),
  /**
   * A moved room's: the last moved message the thread's own agent's carried
   * session saw (OrchestrationThreadParticipant.movedSeenThrough). Absent: none known.
   */
  seenThrough: Schema.optional(MessageId),
  /**
   * It moved with its family: the
   * family as this computer names it, from the link it came over. A child
   * that arrives later is put under its parent only when both carry the same
   * key. Absent: it moved on its own.
   */
  familyKey: Schema.optional(TrimmedNonEmptyString),
  /**
   * The pull request switches that were on there. They arrive off: a switch
   * acts with this computer's GitHub sign-in, so only this computer's user
   * turns it on (`thread.pull-request-automation.set`, which clears this).
   * Absent: none was on, or they were turned on here since.
   */
  pullRequestSwitches: Schema.optional(
    Schema.Struct({
      autoFix: Schema.Boolean,
      autoMerge: Schema.NullOr(PullRequestMergeMethod),
      linked: Schema.Array(
        Schema.Struct({
          number: PositiveInt,
          url: TrimmedNonEmptyString,
          autoFix: Schema.Boolean,
          autoMerge: Schema.NullOr(PullRequestMergeMethod),
        }),
      ),
    }),
  ),
});
export type ThreadMovedFrom = typeof ThreadMovedFrom.Type;

/**
 * How the thread's last move went, as far as this computer can tell.
 * `moved`: it lives on the other computer
 * now. `not_moved`: it stays here (cancelled, blocked, refused, dropped
 * there), with why in `words`. `awaiting_approval`: the other computer has
 * every byte and waits for its user's Allow; this copy stays frozen until it
 * hears the answer, so for quitting it counts as done.
 */
export const ThreadMoveOutcomeResult = Schema.Literals(["moved", "not_moved", "awaiting_approval"]);
export type ThreadMoveOutcomeResult = typeof ThreadMoveOutcomeResult.Type;

/**
 * Why a move didn't happen, as a code (`words` says it for the user).
 * `cancelled`: the user here cancelled it. `blocked`: something on the
 * thread came to block it while it waited. `gone`: the thread, the link or
 * the target's agent went away while it waited. `aborted`: the transfer was
 * dropped for another reason. `staging_full`: the other computer holds as
 * many moves waiting for Allow as it holds. `denied`: its user said Don't
 * allow. `expired`: nobody there allowed it in time.
 */
export const ThreadMoveOutcomeReason = Schema.Literals([
  "cancelled",
  "blocked",
  "gone",
  "aborted",
  "staging_full",
  "denied",
  "expired",
]);
export type ThreadMoveOutcomeReason = typeof ThreadMoveOutcomeReason.Type;

/** Why a move under way was dropped, as a code (ThreadMoveOutcomeReason's). */
export const ThreadMoveAbortCode = Schema.Literals([
  "cancelled",
  "aborted",
  "staging_full",
  "denied",
  "expired",
]);
export type ThreadMoveAbortCode = typeof ThreadMoveAbortCode.Type;

/**
 * Set by every decision that ends a queued move or settles a move, and kept
 * after the queued move and the move are cleared, so a batch (and the quit
 * that waits on it) can read each thread's answer.
 */
export const ThreadMoveOutcome = Schema.Struct({
  result: ThreadMoveOutcomeResult,
  target: ThreadMoveTarget,
  /** The queued move it answers. Absent: a move started straight away. */
  requestId: Schema.optional(ThreadMoveRequestId),
  /** The transfer it answers. Absent: the queued move ended before one started. */
  transferId: Schema.optional(ThreadMoveId),
  batchId: Schema.optional(ThreadMoveBatchId),
  /** Why, for `not_moved`. */
  words: Schema.optional(TrimmedNonEmptyString),
  /** Why, as a code, for `not_moved`. Absent: an older server, or an older move. */
  reason: Schema.optional(ThreadMoveOutcomeReason),
  at: IsoDateTime,
});
export type ThreadMoveOutcome = typeof ThreadMoveOutcome.Type;

export const OrchestrationMessageRole = Schema.Literals(["user", "assistant", "system"]);
export type OrchestrationMessageRole = typeof OrchestrationMessageRole.Type;

/**
 * A user message whose words the user wrote in their own composer, as opposed
 * to one an agent, another thread or the server's automation wrote. Set only
 * by a client, for what its user typed; server routes (rooms, child threads,
 * automation) never set it, and a client leaves it off words it did not get
 * from its user (a plan the user chose to implement).
 * `plain`: the user chose to send it as plain text, or the word that switches
 * on a provider feature (Claude's "ultracode") is only in what came along with
 * their words, so it is not acted on.
 */
export const MessageComposer = Schema.Literals(["typed", "plain"]);
export type MessageComposer = typeof MessageComposer.Type;

/**
 * Why Threadlines wrote a user message the user didn't type. After a usage
 * limit stopped the thread's agent: `usageLimitReset`, the server sent it once
 * the limit reset. `accountSwitch` moves the thread to another account of
 * the same agent, either from the limit notice or automatically (marked
 * `automaticSwitchFrom` on the primary model), automatically to a backup the
 * user listed (also `automaticSwitchFromModel`), or to another agent the user
 * picked from the notice. Older clients understand both triggers.
 * `serverRestart`: the server restarted while the agent worked, and sent it at
 * startup so the agent picks its turn back up (RESTART_CONTINUE_MESSAGE).
 * Absent on every other message.
 */
export const MessageTrigger = Schema.Literals([
  "usageLimitReset",
  "accountSwitch",
  "serverRestart",
  "verificationRetry",
]);
export type MessageTrigger = typeof MessageTrigger.Type;

export const MessageDeviceKind = Schema.Literals(["computer", "phone", "tablet"]);
export type MessageDeviceKind = typeof MessageDeviceKind.Type;

/**
 * The device a person sent a user message from: the session it came in on,
 * as this server recorded that session when it signed the device in (its
 * kind, name and OS are what the device's pairing request or browser said,
 * so they describe the device; they prove nothing). Set by the server on
 * messages a client app sends for its user, never taken from the message
 * itself; absent on messages an agent, another thread or automation wrote, on
 * messages from a device of unknown kind, and on messages recorded before it
 * was kept. The agent is told when it matters (messageSentFromNote).
 */
export const MessageSentFrom = Schema.Struct({
  kind: MessageDeviceKind,
  /** The device's name from its sign-in ("iPhone", "Will's Desktop"). */
  name: Schema.optional(TrimmedNonEmptyString),
  /** Its operating system, when its sign-in told ("iOS", "Windows"). */
  os: Schema.optional(TrimmedNonEmptyString),
  /**
   * For a computer: whether it is the one this server (and so the thread's
   * agent) runs on. `here` for its own app window, `elsewhere` for one
   * through the relay or connected straight from another address. Absent
   * when the session can't tell (a connection from this computer's own
   * address may be a proxy's), on phones and tablets, and on older messages.
   */
  place: Schema.optional(Schema.Literals(["here", "elsewhere"])),
});
export type MessageSentFrom = typeof MessageSentFrom.Type;

export const OrchestrationMessage = Schema.Struct({
  id: MessageId,
  eventSequence: Schema.optional(NonNegativeInt),
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  skills: Schema.optional(ChatSkillReferenceList),
  /**
   * In a room: the agent that wrote an assistant message, or the agent a user
   * message was addressed to. Null or absent means the thread's own agent.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /**
   * Set on the question and the answer of a side answer (see SideTurnId).
   * Those carry `turnId: null`: they are never part of a main turn.
   */
  sideTurnId: Schema.optional(SideTurnId),
  /**
   * Room tools: a user-role message written by an agent (a request, or a
   * routed hand-off reply). `participantId` stays the addressee.
   */
  fromAgent: Schema.optional(RoomAgentRef),
  requestId: Schema.optional(RoomAgentRequestId),
  requestKind: Schema.optional(RoomAgentMessageKind),
  /** Set on a request message once its request is over. */
  requestOutcome: Schema.optional(RoomAgentRequestOutcome),
  /** Why a request that did not get its answer ended, when known. */
  requestError: Schema.optional(TrimmedNonEmptyString),
  /** An independent review's captured input. See RoomReviewInput. */
  reviewInput: Schema.optional(RoomReviewInput),
  /** An invite request: see RoomAgentInvite. */
  invite: Schema.optional(RoomAgentInvite),
  /** Child threads: a message another thread's agent wrote. See ThreadMessageOrigin. */
  fromThread: Schema.optional(ThreadMessageOrigin),
  /** See MessageAccessFields. */
  ...MessageAccessFields,
  /** A user-role message an outside agent wrote. See OutsideAgentRef. */
  fromOutside: Schema.optional(OutsideAgentRef),
  /** See MessageComposer. Absent on every message an agent or automation wrote. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /**
   * What a finished side answer came to, as one line of plain words: the
   * first words of the last part it wrote. An agent that says what it is
   * about to do, works and then answers writes all of it into one message, so
   * the message's own first line is often a plan. Set when the answer
   * completes, and empty when its last part has no such line (only a table).
   * Absent on every other message, on an answer that didn't finish, and on
   * ones from before it was kept.
   */
  headline: Schema.optional(Schema.String),
  /** See MessageSentFrom. Written with the message and kept. */
  sentFrom: Schema.optional(MessageSentFrom),
  /**
   * See MessageTrigger. Written with the message and kept. On an `imported`
   * message it is history only: the server acts on `triggerHere`.
   */
  trigger: Schema.optional(MessageTrigger),
  /**
   * A message that never reached the agent, kept in the chat: a continue
   * Threadlines wrote for the user (`trigger`) that the user's own message
   * overtook, a lead chat's pass that was taken back or refused at its
   * ceiling, or an outside agent's message that was taken back or whose turn
   * never ran. Once set, kept. No history an agent is given includes it
   * (`reachedAgent`), and it is never retried.
   */
  notSent: Schema.optional(Schema.Literal(true)),
  /**
   * The agents the message names, as they were when it was written, keyed by
   * agent (`primary` or a participant id): an assistant message's author, the
   * agent a user message went to, and an agent's request's asker. Set by the
   * write that creates the message and never changed. Absent on messages
   * recorded before it was kept.
   */
  agentModels: Schema.optional(Schema.Record(Schema.String, MessageAgentModel)),
  /**
   * How many of its pictures the user took out of the chat after sending it
   * (`thread.message.picture.remove`). They are gone from `attachments`, and
   * the agent may still have them in its own history. Absent: none.
   */
  removedPictures: Schema.optional(PositiveInt),
  /**
   * The turn the message belongs to. A user message that starts a turn is
   * written before the turn exists and keeps null. One that carries a turn id
   * joined that turn while it ran (the user's steer, their answer to the
   * agent's question, a reply or a report steered in), or was imported with
   * its provider's turn: it never counts as a turn's first message (see
   * `isTurnAside` in `@threadlines/shared/transcriptRevert`).
   */
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  /**
   * Brought over when the thread moved here from another computer
   * (ThreadMovedFrom). Every revert keeps it and leaves it out of its turn
   * count: this computer's turns start after it.
   */
  imported: Schema.optional(Schema.Literal(true)),
  /**
   * Threadlines wrote it for the agent when the thread moved here, or when a
   * move didn't happen:
   * shown as a quiet system-written row. Not a MessageTrigger, a
   * closed list older clients decode; an older client shows it as the user's.
   */
  afterMove: Schema.optional(Schema.Literal(true)),
  /** Threadlines sent this result to the agent. Older clients decode a closed list of triggers. */
  pullRequestWatch: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationMessage = typeof OrchestrationMessage.Type;

export const ThreadForkWorkspaceMode = Schema.Literal("current");
export type ThreadForkWorkspaceMode = typeof ThreadForkWorkspaceMode.Type;

export const ThreadForkContextPayload = Schema.Struct({
  sourceThreadId: ThreadId,
  sourceThreadTitle: TrimmedNonEmptyString,
  sourceMessageId: MessageId,
  sourceMessageRole: OrchestrationMessageRole,
  sourceMessageText: Schema.String,
  sourceMessageCreatedAt: IsoDateTime,
  workspaceMode: ThreadForkWorkspaceMode,
  includedMessageCount: NonNegativeInt,
  includedToolSummaryCount: NonNegativeInt,
  includedAttachmentCount: NonNegativeInt,
  omittedAttachmentCount: NonNegativeInt,
  contextText: Schema.String,
  /** What in `contextText` the user did not write. Absent on forks made before it was kept. */
  contextAgentRanges: Schema.optional(Schema.Array(AgentTextRange)),
  attachments: Schema.Array(ChatAttachment),
  modelSelection: ModelSelection,
  createdAt: IsoDateTime,
});
export type ThreadForkContextPayload = typeof ThreadForkContextPayload.Type;

/**
 * Payload of the `thread.fork.seed-outcome` activity appended once the fork's
 * initial turn dispatch settles. Records how the forked session was actually
 * seeded: `provider-native` (provider-side history fork, full fidelity) or
 * `context-seed` (budgeted transcript preamble).
 */
export const ThreadForkSeedOutcomeActivityKind = "thread.fork.seed-outcome";
export const ThreadForkSeedOutcomePayload = Schema.Struct({
  seedMode: Schema.Literals(["provider-native", "context-seed"]),
  sourceProviderThreadId: Schema.optional(TrimmedNonEmptyString),
  beforeTurnId: Schema.optional(TrimmedNonEmptyString),
  lastTurnId: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadForkSeedOutcomePayload = typeof ThreadForkSeedOutcomePayload.Type;

/**
 * Payload of the `thread.checkout.switch-deferred` activity. A queued checkout
 * switch applies as soon as the provider session is idle, but the session's
 * background tasks (subagents, backgrounded commands) live inside that runtime
 * and would be killed. While any are still running, turns stay in the current
 * checkout and the switch remains queued until those tasks settle; this
 * activity records that once per deferral streak.
 */
export const ThreadCheckoutSwitchDeferredActivityKind = "thread.checkout.switch-deferred";
export const ThreadCheckoutSwitchDeferredPayload = Schema.Struct({
  /** Checkout the session keeps running in. */
  fromCwd: TrimmedNonEmptyString,
  /** Checkout the thread is queued to move into. */
  toCwd: TrimmedNonEmptyString,
  /** Background tasks that blocked the switch when it was first deferred. */
  pendingBackgroundTaskCount: NonNegativeInt,
});
export type ThreadCheckoutSwitchDeferredPayload = typeof ThreadCheckoutSwitchDeferredPayload.Type;

/**
 * Payload of the `thread.checkout.moved` activity: the agent that steers a
 * thread moved it into another thread's checkout with a message (thread_send
 * `checkout`). Its turns up to `turnCount` worked in the folder it left, so
 * their changes can't be undone from the new one: a revert to an earlier
 * turn is refused (CheckpointRevert).
 */
export const ThreadCheckoutMovedActivityKind = "thread.checkout.moved";

/**
 * A lead chat's pass that never ran here: its turn would have started with
 * more access than the lead had when it passed it.
 * Payload `{ messageId }`; the summary is the line the chat shows.
 */
export const LEAD_PASS_NOT_RUN_ACTIVITY_KIND = "lead-chat.pass-not-run";
export const ThreadCheckoutMovedPayload = Schema.Struct({
  /** The thread whose checkout it moved into, with its title then. */
  ownerThreadId: ThreadId,
  ownerTitle: TrimmedNonEmptyString,
  /** The checkout it left and the one it moved into; null is the project folder. */
  fromWorktreePath: Schema.NullOr(TrimmedNonEmptyString),
  toWorktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /** How many of its turns had a checkpoint when it moved. */
  turnCount: NonNegativeInt,
});
export type ThreadCheckoutMovedPayload = typeof ThreadCheckoutMovedPayload.Type;

/**
 * Payload of the `thread.access.raise-deferred` activity. A raise in the
 * thread's access restarts its runtime, which would kill the runtime's
 * background tasks. While any run, turns go on at the lower level the runtime
 * has (it only asks more often) and the raise applies on the first turn after
 * they settle; this activity records that once per deferral streak. A lowered
 * level never waits: a runtime above the thread's level never takes a turn.
 */
export const ThreadAccessRaiseDeferredActivityKind = "thread.access.raise-deferred";
export const ThreadAccessRaiseDeferredPayload = Schema.Struct({
  /** The level the runtime keeps running at. */
  fromRuntimeMode: RuntimeMode,
  /** The level the thread asks for. */
  toRuntimeMode: RuntimeMode,
  /** Background tasks that held the raise when it was first deferred. */
  pendingBackgroundTaskCount: NonNegativeInt,
});
export type ThreadAccessRaiseDeferredPayload = typeof ThreadAccessRaiseDeferredPayload.Type;

/**
 * Payload of the `thread.checkout.missing` activity: the folder this thread
 * works in is gone.
 *
 * Emitted from two directions — the pre-flight that refuses to start a provider
 * session in a directory that no longer exists, and the status watcher that
 * notices an out-of-band deletion between turns. Both carry the same payload so
 * the recovery affordance in the thread view reads one shape, and so the
 * watcher can surface it without waiting for a turn to fail.
 *
 * `branch` decides whether recreating the worktree is offered at all: with the
 * branch still in the repository the folder can be recreated exactly as it was;
 * without it the only way out is moving the thread to the project root.
 */
export const ThreadCheckoutMissingActivityKind = "thread.checkout.missing";
export const ThreadCheckoutMissingPayload = Schema.Struct({
  /** Absolute path of the checkout that is no longer on disk. */
  cwd: TrimmedNonEmptyString,
  /** Branch the missing checkout held, when the thread recorded one. */
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /** Project root to fall back to. Absent when the project could not be resolved. */
  projectCwd: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type ThreadCheckoutMissingPayload = typeof ThreadCheckoutMissingPayload.Type;

export const OrchestrationProposedPlanId = TrimmedNonEmptyString;
export type OrchestrationProposedPlanId = typeof OrchestrationProposedPlanId.Type;

export const OrchestrationProposedPlan = Schema.Struct({
  id: OrchestrationProposedPlanId,
  eventSequence: Schema.optional(NonNegativeInt),
  turnId: Schema.NullOr(TurnId),
  planMarkdown: TrimmedNonEmptyString,
  implementedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  implementationThreadId: Schema.NullOr(ThreadId).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  dismissedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProposedPlan = typeof OrchestrationProposedPlan.Type;

/**
 * What a page holds. `theme`: a theme an agent offered with `show_theme`;
 * its stored version is the theme file, and
 * the chat shows it as a theme row with Try it, not as a framed page.
 */
export const AgentPageKind = Schema.Literals(["html", "markdown", "theme"]);
export type AgentPageKind = typeof AgentPageKind.Type;

/** `[width, contentHeight]` pairs the server measured a page at, ascending by width. */
export const AgentPageHeights = Schema.Array(Schema.Tuple([PositiveInt, PositiveInt]));
export type AgentPageHeights = typeof AgentPageHeights.Type;

/**
 * What an agent published with `show_page`: one
 * version of a page, shown in the turn that published it. The content lives
 * on the server, read with `pages.read`.
 */
export const AgentPagePublication = Schema.Struct({
  pageId: AgentPageId,
  versionId: AgentPageVersionId,
  /** Counts up per page across the thread, so an older publish never replaces a newer one. */
  version: PositiveInt,
  turnId: TurnId,
  /** The agent that showed it. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  title: TrimmedNonEmptyString,
  kind: AgentPageKind,
  /** The agent's frame height in CSS px; caps the frame only when it is below the page's own. */
  height: PositiveInt,
  heights: Schema.optional(AgentPageHeights),
  icon: Schema.optional(TrimmedNonEmptyString),
  /**
   * Where the agent's provider also put this page online (a Claude artifact
   * on claude.ai): an https link. The version stored here is the copy the
   * chat shows; the online one is its provider's to keep and share.
   */
  shareUrl: Schema.optional(TrimmedNonEmptyString),
});
export type AgentPagePublication = typeof AgentPagePublication.Type;

/**
 * A page as one turn left it. Publishing the same page again in the same turn
 * replaces it in place (a live status board); a later turn that updates it
 * gets an entry of its own, so each turn keeps the version it showed.
 */
export const OrchestrationAgentPage = Schema.Struct({
  ...AgentPagePublication.fields,
  /** The event that first showed this page in its turn; later versions keep its place. */
  placementSequence: Schema.optional(NonNegativeInt),
  /** The event that published this version. */
  eventSequence: Schema.optional(NonNegativeInt),
  /** When this page first showed in its turn. */
  createdAt: IsoDateTime,
  /** When this version was published. */
  updatedAt: IsoDateTime,
});
export type OrchestrationAgentPage = typeof OrchestrationAgentPage.Type;

/**
 * Reads one stored version of an agent page. Ids only: the server finds the
 * file, so no filesystem path crosses the RPC boundary.
 */
export const AgentPageReadInput = Schema.Struct({
  threadId: ThreadId,
  pageId: AgentPageId,
  versionId: AgentPageVersionId,
});
export type AgentPageReadInput = typeof AgentPageReadInput.Type;

export const AgentPageReadResult = Schema.Struct({
  kind: AgentPageKind,
  content: Schema.String,
});
export type AgentPageReadResult = typeof AgentPageReadResult.Type;

export class AgentPageReadError extends Schema.TaggedError<AgentPageReadError>()(
  "AgentPageReadError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Reports the active client's resolved canvas theme for a thread so
 * `preview_page` renders in the light/dark mode and palette the reader sees.
 */
export const AgentPageViewerThemeInput = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  appearance: Schema.Literals(["light", "dark"]),
  variables: Schema.Record(Schema.String, Schema.String),
});
export type AgentPageViewerThemeInput = typeof AgentPageViewerThemeInput.Type;

/**
 * Suggested shell commands. The shell family a
 * command is written for: POSIX shells (zsh, bash, sh) or PowerShell.
 */
export const CommandDialect = Schema.Literals(["posix", "powershell"]);
export type CommandDialect = typeof CommandDialect.Type;

/** What an agent asked with `ask_user_to_run`: a command for the user to run, and why. */
export const CommandRequestPublication = Schema.Struct({
  requestId: CommandRequestId,
  turnId: TurnId,
  /** The agent that asked, and that gets the output. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  command: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
  dialect: CommandDialect,
});
export type CommandRequestPublication = typeof CommandRequestPublication.Type;

export const OrchestrationCommandRequest = Schema.Struct({
  ...CommandRequestPublication.fields,
  /** Set while the user has skipped it. */
  dismissedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** The event that showed the request, so the card keeps its place in the turn. */
  eventSequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationCommandRequest = typeof OrchestrationCommandRequest.Type;

/** A value an agent may set a setting to: a switch, a choice, or a whole number. */
export const SettingsChangeValue = Schema.Union([Schema.Boolean, Schema.String, Schema.Number]);
export type SettingsChangeValue = typeof SettingsChangeValue.Type;

/** Bind an approval to a saved copy and its exact revision, without copying art into chat. */
export const SettingsThemeEntry = Schema.Struct({
  kind: Schema.Literal("library"),
  entryId: ThemeEntryId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  hash: ThemeContentHash,
  revision: NonNegativeInt,
  revisedBy: TrimmedNonEmptyString,
  base: ThemeBase,
});
export type SettingsThemeEntry = typeof SettingsThemeEntry.Type;

/** A System slot can also use a theme shipped with the app. */
export const SettingsThemeSide = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("builtin"), id: ThemeBase }),
  Schema.Struct({ kind: Schema.Literal("starter"), id: TrimmedNonEmptyString }),
  SettingsThemeEntry,
]);
export type SettingsThemeSide = typeof SettingsThemeSide.Type;

/** A complete System pair or a single deletion, each confirmed on its own card. */
export const SettingsThemeAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pair"),
    light: SettingsThemeSide,
    dark: SettingsThemeSide,
  }),
  Schema.Struct({ kind: Schema.Literal("delete"), theme: SettingsThemeEntry }),
]);
export type SettingsThemeAction = typeof SettingsThemeAction.Type;

/** One setting on a card. */
export const SettingsChangeItem = Schema.Struct({
  /** A place id from the catalog (packages/shared/src/appPlaces.ts) agents may change. */
  place: TrimmedNonEmptyString,
  value: SettingsChangeValue,
  /** The server resolved these targets. The scalar value stays readable on older clients. */
  themeAction: Schema.optional(SettingsThemeAction),
  /** Computer settings only: the value when the agent asked, checked again on Change. */
  from: Schema.optional(SettingsChangeValue),
});
export type SettingsChangeItem = typeof SettingsChangeItem.Type;

/**
 * waiting: on the card. claimed: an app pressed Change and its computer is
 * making the change. The rest are endings: changed, declined (Not now),
 * failed, uncertain (Threadlines stopped mid-change and the settings are
 * partly as asked), replaced (the agent asked again), cancelled (archived,
 * moved or reverted away).
 */
export const SettingsChangeStatus = Schema.Literals([
  "waiting",
  "claimed",
  "changed",
  "declined",
  "failed",
  "uncertain",
  "replaced",
  "cancelled",
]);
export type SettingsChangeStatus = typeof SettingsChangeStatus.Type;

/** What the app that pressed Change did with the device settings, each on its own. */
export const SettingsChangeDeviceReport = Schema.Struct({
  applied: Schema.Array(TrimmedNonEmptyString),
  failed: Schema.Array(
    Schema.Struct({ place: TrimmedNonEmptyString, detail: TrimmedNonEmptyString }),
  ),
});
export type SettingsChangeDeviceReport = typeof SettingsChangeDeviceReport.Type;

/** The app that pressed Change: only it makes the device changes, once its claim wins. */
export const SettingsChangeClaim = Schema.Struct({
  claimId: TrimmedNonEmptyString,
  /** Only the dedicated Delete button confirms removal of this library entry. */
  deleteThemeEntryId: Schema.optional(ThemeEntryId),
  /** That app's device, read after "on" in the agent's note: "iPhone", "Chrome on macOS", a computer's name. */
  deviceLabel: TrimmedNonEmptyString,
});
export type SettingsChangeClaim = typeof SettingsChangeClaim.Type;

/** The exact request the user reviews on the sending thread. */
export const PeerMessageProposal = Schema.Struct({
  crossProject: Schema.optional(PeerMessageCrossProject),
  runtimeAgentId: TrimmedNonEmptyString,
  requestId: TrimmedNonEmptyString,
  senderThreadId: ThreadId,
  targetThreadId: ThreadId,
  targetTitle: Schema.String,
  message: TrimmedNonEmptyString,
  mode: Schema.Literals(["wake", "quiet"]),
  turnId: TurnId,
  participantId: Schema.NullOr(ThreadParticipantId),
  sessionKey: TrimmedNonEmptyString,
  canRemember: Schema.Boolean,
  ceiling: LeadPassCeiling,
  createdAt: IsoDateTime,
});
export type PeerMessageProposal = typeof PeerMessageProposal.Type;

export const PeerMessageReceipt = Schema.Struct({
  proposal: PeerMessageProposal,
  decision: Schema.Literals(["allowOnce", "allowSession", "deny", "remembered"]),
  /** A lifecycle change closed the request. Older clients correctly treat it as denied. */
  expired: Schema.optional(Schema.Literal(true)),
  /** Saved on an explicit session grant. Older receipts record only the access at proposal time. */
  approvedCeiling: Schema.optional(LeadPassCeiling),
  /** A grant for this sender session and this exact foreign chat. */
  destinationGrantCeiling: Schema.optional(LeadPassCeiling),
  createdAt: IsoDateTime,
});
export type PeerMessageReceipt = typeof PeerMessageReceipt.Type;

/** Visible in the recipient's inbox without starting a provider turn. */
export const PeerMessageIncoming = Schema.Struct({
  crossProject: Schema.optional(PeerMessageCrossProject),
  requestId: TrimmedNonEmptyString,
  senderThreadId: ThreadId,
  senderTitle: Schema.String,
  targetThreadId: ThreadId,
  message: TrimmedNonEmptyString,
  mode: Schema.Literal("quiet"),
  /**
   * The most access the sender approved for. A turn above it gets a withheld
   * notice instead. Absent on notes recorded before ceilings were kept: those
   * count as the least access there is.
   */
  ceiling: Schema.optional(LeadPassCeiling),
  createdAt: IsoDateTime,
});
export type PeerMessageIncoming = typeof PeerMessageIncoming.Type;

/** A delivery status for the originating agent. No message body or user-supplied title. */
export const PeerMessageFeedback = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  targetThreadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  sessionKey: TrimmedNonEmptyString,
  runtimeAgentId: TrimmedNonEmptyString,
  outcome: Schema.Literals(["denied", "expired", "cancelled", "failed", "ceiling"]),
});
export type PeerMessageFeedback = typeof PeerMessageFeedback.Type;
const PeerFeedbackAcknowledgement = Schema.Struct({
  sessionKey: TrimmedNonEmptyString,
  requestIds: Schema.Array(TrimmedNonEmptyString),
});

export const PeerMessageState = Schema.Struct({
  pending: Schema.Array(PeerMessageProposal),
  destinationGrants: Schema.optional(
    Schema.Array(
      Schema.Struct({
        sessionKey: TrimmedNonEmptyString,
        senderProjectId: ProjectId,
        targetProjectId: ProjectId,
        targetThreadId: ThreadId,
        ceiling: LeadPassCeiling,
      }),
    ),
  ),
  receipts: Schema.Array(PeerMessageReceipt),
  grants: Schema.optional(
    Schema.Array(
      Schema.Struct({
        sessionKey: TrimmedNonEmptyString,
        ceiling: LeadPassCeiling,
      }),
    ),
  ),
  /** Decisions whose full receipts aged out while their originating turn could still retry. */
  turnDecisions: Schema.optional(
    Schema.Struct({
      turnId: TurnId,
      outcomes: Schema.Record(Schema.String, Schema.Literals(["delivered", "denied", "expired"])),
    }),
  ),
  inbox: Schema.Array(PeerMessageIncoming),
  feedback: Schema.optional(Schema.Array(PeerMessageFeedback)),
  /** Number of entries from the front of the inbox already sent to its agent. */
  deliveredCount: Schema.optional(NonNegativeInt),
});
export type PeerMessageState = typeof PeerMessageState.Type;
export const EMPTY_PEER_MESSAGE_STATE: PeerMessageState = { pending: [], receipts: [], inbox: [] };

/** An agent's settings change on its thread, from the card to the note it gets back. */
export const OrchestrationSettingsChangeRequest = Schema.Struct({
  requestId: SettingsChangeRequestId,
  /** The agent that asked, and that gets the note. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  turnId: TurnId,
  changes: Schema.Array(SettingsChangeItem),
  status: SettingsChangeStatus,
  claim: Schema.optional(SettingsChangeClaim),
  device: Schema.optional(SettingsChangeDeviceReport),
  /** Why it ended as it did, for the note and the toast. */
  detail: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  settledAt: Schema.optional(IsoDateTime),
  /** The asking agent has been told how it ended. */
  noted: Schema.Boolean,
});
export type OrchestrationSettingsChangeRequest = typeof OrchestrationSettingsChangeRequest.Type;

/** How a card ends: by the answer, or by the thread moving on. */
export const SettingsChangeEnding = Schema.Literals([
  "changed",
  "declined",
  "failed",
  "uncertain",
  "cancelled",
]);
export type SettingsChangeEnding = typeof SettingsChangeEnding.Type;

/**
 * Where a key an agent asked for goes.
 * `env_file`: a `NAME=value` line in a git-ignored env file in the thread's
 * folder. `commands`: a private file for the agent's shell commands, removed
 * after 24 hours. Bound when asked; the value goes only there.
 */
export const SecretRequestUse = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("env_file"),
    /** Relative to the thread's folder, e.g. ".env.local". */
    path: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("commands"),
    /** A PEM key or JSON credentials: the card shows a text area. */
    multiline: Schema.optional(Schema.Boolean),
  }),
]);
export type SecretRequestUse = typeof SecretRequestUse.Type;

/**
 * waiting: on the card. claimed: an app pressed Save and the computer is
 * writing it. The rest are endings: saved, failed, uncertain (Threadlines
 * stopped mid-save), declined (Not now), replaced (asked again for the same
 * name and use), cancelled (archived, moved, reverted away, or the agent left).
 */
export const SecretRequestStatus = Schema.Literals([
  "waiting",
  "claimed",
  "saved",
  "failed",
  "uncertain",
  "declined",
  "replaced",
  "cancelled",
]);
export type SecretRequestStatus = typeof SecretRequestStatus.Type;

/** The app that answered: Save claims the card for it; Not now records it too. */
export const SecretRequestClaim = Schema.Struct({
  claimId: TrimmedNonEmptyString,
  /** That app's device, as "Answered on <deviceLabel>" reads. */
  deviceLabel: TrimmedNonEmptyString,
});
export type SecretRequestClaim = typeof SecretRequestClaim.Type;

/**
 * A key an agent asked the user for on its thread, from the card to the note
 * it gets back. Never holds the value, its length or a hash of it.
 */
export const OrchestrationSecretRequest = Schema.Struct({
  requestId: SecretRequestId,
  /** The agent that asked, and the only one told. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  turnId: TurnId,
  /** The variable name, e.g. STRIPE_SECRET_KEY. */
  name: TrimmedNonEmptyString,
  /** Why the agent wants it, in its own words. Shown behind "<agent> says:". */
  reason: TrimmedNonEmptyString,
  use: SecretRequestUse,
  /** env_file: the file already had this name when asked, so Save replaces it. */
  replaces: Schema.Boolean,
  /** env_file: the real path of the thread's folder when asked; the answer writes there or nowhere. */
  folder: Schema.optional(TrimmedNonEmptyString),
  /** env_file: the real path of the file's parent folder when asked. */
  parent: Schema.optional(TrimmedNonEmptyString),
  status: SecretRequestStatus,
  claim: Schema.optional(SecretRequestClaim),
  /** Why it ended as it did, for the note and the card. */
  detail: Schema.optional(TrimmedNonEmptyString),
  savedAt: Schema.optional(IsoDateTime),
  /** commands: when its file is removed. */
  expiresAt: Schema.optional(IsoDateTime),
  /** commands: when its file was removed (Remove now, expiry, thread cleanup). */
  removedAt: Schema.optional(IsoDateTime),
  createdAt: IsoDateTime,
  settledAt: Schema.optional(IsoDateTime),
  /** The asking agent has been told how it ended (or nobody is left to tell). */
  noted: Schema.Boolean,
});
export type OrchestrationSecretRequest = typeof OrchestrationSecretRequest.Type;

/** How a card ends: by the answer, or by the thread moving on. */
export const SecretRequestEnding = Schema.Literals([
  "saved",
  "failed",
  "uncertain",
  "declined",
  "cancelled",
]);
export type SecretRequestEnding = typeof SecretRequestEnding.Type;

/**
 * `run`: started as its own process, tracked to the end with its exit code.
 * `insert`: typed in, Enter left to the user; followed from there to the end
 * of the command it started, whose exit code the shell doesn't say.
 */
export const CommandRunMode = Schema.Literals(["run", "insert"]);
export type CommandRunMode = typeof CommandRunMode.Type;

/**
 * `starting`: the terminal is opening. `running`: a `run` is going, or the
 * command the user entered from an `insert`. `waiting`: an `insert` sits at
 * the prompt for the user's Enter. `submitted`: the user pressed Enter on an
 * insert its shell can't follow further (and on every insert, from older
 * servers). `finished`: it ended (see exitCode; null for an insert).
 * `cancelled`: the user cleared an insert. `interrupted`: its terminal
 * closed, restarted or the server stopped. `failed`: it could not start (see
 * error).
 */
export const CommandRunStatus = Schema.Literals([
  "starting",
  "running",
  "waiting",
  "submitted",
  "finished",
  "cancelled",
  "interrupted",
  "failed",
]);
export type CommandRunStatus = typeof CommandRunStatus.Type;

/** Where the command came from: an agent's request card, or a code block in its reply. */
export const CommandRunSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("request"), requestId: CommandRequestId }),
  Schema.Struct({ kind: Schema.Literal("message"), messageId: MessageId }),
]);
export type CommandRunSource = typeof CommandRunSource.Type;

/**
 * Why output that would have gone back to the agent by itself was held, or
 * (`undelivered`) why a send was taken back: the agent's provider refused it.
 */
export const CommandRunHoldReason = Schema.Literals([
  "stopped",
  "agent-left",
  "skipped",
  "undelivered",
]);
export type CommandRunHoldReason = typeof CommandRunHoldReason.Type;

/** A run as the user's click started it. */
export const CommandRunStart = Schema.Struct({
  runId: CommandRunId,
  terminalId: TrimmedNonEmptyString,
  mode: CommandRunMode,
  dialect: CommandDialect,
  command: TrimmedNonEmptyString,
  source: CommandRunSource,
  /** The turn of the request or message it came from; reverts keep or drop it with that turn. */
  turnId: TurnId,
  /** The agent its output goes to. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  cwd: TrimmedNonEmptyString,
  /**
   * The output goes to the agent by itself when the run finishes: a request
   * card's command, run or entered from the terminal (older servers: Run only).
   */
  autoSend: Schema.Boolean,
});
export type CommandRunStart = typeof CommandRunStart.Type;

/** A change to a run. Absent fields keep their value. */
export const CommandRunProgress = Schema.Struct({
  runId: CommandRunId,
  status: Schema.optional(CommandRunStatus),
  startedAt: Schema.optional(IsoDateTime),
  finishedAt: Schema.optional(IsoDateTime),
  exitCode: Schema.optional(Schema.NullOr(Schema.Int)),
  error: Schema.optional(TrimmedNonEmptyString),
  /** The server kept the run's output (a `run` that ended), so it can still be sent. */
  hasOutput: Schema.optional(Schema.Boolean),
  autoSend: Schema.optional(Schema.Boolean),
  heldReason: Schema.optional(CommandRunHoldReason),
  /** Null: a send that was taken back before it reached the agent. */
  outputSentAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  outputMessageId: Schema.optional(Schema.NullOr(MessageId)),
});
export type CommandRunProgress = typeof CommandRunProgress.Type;

export const OrchestrationCommandRun = Schema.Struct({
  ...CommandRunStart.fields,
  status: CommandRunStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  exitCode: Schema.NullOr(Schema.Int),
  error: Schema.NullOr(TrimmedNonEmptyString),
  hasOutput: Schema.Boolean,
  heldReason: Schema.NullOr(CommandRunHoldReason),
  /** When its output last went to the agent. */
  outputSentAt: Schema.NullOr(IsoDateTime),
  outputMessageId: Schema.NullOr(MessageId),
  /** The event that started it. */
  eventSequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationCommandRun = typeof OrchestrationCommandRun.Type;

/** Starts a run from a chat button. The server checks the command again before it runs. */
export const CommandRunStartInput = Schema.Struct({
  threadId: ThreadId,
  runId: CommandRunId,
  /**
   * A new terminal tab, used when none of `reuseTerminalIds` is free;
   * refused if a terminal with this id already exists.
   */
  terminalId: TrimmedNonEmptyString,
  /** The thread's tabs in drawer order; the run takes over the first free one. */
  reuseTerminalIds: Schema.optional(TerminalReuseIds),
  mode: CommandRunMode,
  dialect: CommandDialect,
  command: TrimmedNonEmptyString,
  source: CommandRunSource,
  cwd: TrimmedNonEmptyString,
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  cols: Schema.optional(PositiveInt),
  rows: Schema.optional(PositiveInt),
  /**
   * The open tabs this device shows `cols` wide: one an `insert` goes into
   * takes that width first. For any other, `cols` and `rows` only size a new shell.
   */
  colsFitTerminalIds: Schema.optional(TerminalReuseIds),
});
export type CommandRunStartInput = typeof CommandRunStartInput.Type;

/**
 * The tab the run went into. Sent only for a start that named
 * `reuseTerminalIds`: clients that don't know this result expect none.
 */
export const CommandRunStartResult = Schema.Struct({
  terminalId: TrimmedNonEmptyString,
});
export type CommandRunStartResult = typeof CommandRunStartResult.Type;

export const CommandRunSendOutputInput = Schema.Struct({
  threadId: ThreadId,
  runId: CommandRunId,
});
export type CommandRunSendOutputInput = typeof CommandRunSendOutputInput.Type;

export const CommandRunSendOutputResult = Schema.Struct({
  messageId: MessageId,
});
export type CommandRunSendOutputResult = typeof CommandRunSendOutputResult.Type;

export class CommandRunError extends Schema.TaggedError<CommandRunError>()("CommandRunError", {
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const SourceProposedPlanReference = Schema.Struct({
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
});
export type SourceProposedPlanReference = typeof SourceProposedPlanReference.Type;

export const OrchestrationSessionStatus = Schema.Literals([
  "idle",
  "starting",
  "running",
  "ready",
  "interrupted",
  "stopped",
  "error",
]);
export type OrchestrationSessionStatus = typeof OrchestrationSessionStatus.Type;

/**
 * What a background task is, as far as saying what a thread waits on goes.
 * The driver decides: only it knows that a shell command is really another
 * agent (Claude running `codex exec`).
 */
export const OrchestrationBackgroundTaskKind = Schema.Literals([
  "agent",
  "workflow",
  "command",
  "other",
]);
export type OrchestrationBackgroundTaskKind = typeof OrchestrationBackgroundTaskKind.Type;

/** One background task the agent is waiting on, or left running. */
export const OrchestrationAwaitedBackgroundTask = Schema.Struct({
  kind: OrchestrationBackgroundTaskKind,
  /** The agent's own short description of the task, clipped. */
  description: Schema.optional(TrimmedNonEmptyString),
  /** A workflow's progress, for surfaces that only see the thread list. */
  workflow: Schema.optional(AwaitedWorkflowProgress),
  /** The provider's id for the task, when it reports one. This list outlives
   *  the recent activity window, so a quiet task's row still knows it. */
  taskId: Schema.optional(RuntimeTaskId),
  /** The tool call that launched the task, when known: an agent's row is
   *  found by it. */
  toolUseId: Schema.optional(TrimmedNonEmptyString),
  /** The driver can stop this one task (`thread.background-task.stop`). */
  stoppable: Schema.optional(Schema.Boolean),
});
export type OrchestrationAwaitedBackgroundTask = typeof OrchestrationAwaitedBackgroundTask.Type;

/** A background task and the room agent whose runtime it lives in. */
export const OrchestrationRoomAgentTask = Schema.Struct({
  ...OrchestrationAwaitedBackgroundTask.fields,
  /** Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
});
export type OrchestrationRoomAgentTask = typeof OrchestrationRoomAgentTask.Type;

/**
 * What a starting session is busy with, when it is more than preparing the
 * turn. `launching`: the agent's own program is starting (a cold start, a
 * restart or a hand-over to another instance), with the instance being
 * started, which during a hand-over is not yet the session's.
 */
export const OrchestrationSessionStartup = Schema.Struct({
  phase: Schema.Literal("launching"),
  providerInstanceId: ProviderInstanceId,
});
export type OrchestrationSessionStartup = typeof OrchestrationSessionStartup.Type;

/**
 * Which plan limit stopped the turn: the short window (Claude's 5-hour
 * session, Codex's primary window) or the weekly one. `other` when the agent
 * didn't say.
 */
export const OrchestrationUsageLimitWindow = Schema.Literals(["session", "weekly", "other"]);
export type OrchestrationUsageLimitWindow = typeof OrchestrationUsageLimitWindow.Type;

/** Falling back to a reset requires separate consent to wait for it. */
export const UsageSwitchMode = Schema.Literals(["only", "orReset"]);
export type UsageSwitchMode = typeof UsageSwitchMode.Type;

/**
 * A failure that is the user's plan usage limit, as opposed to a brief rate
 * limit. `resetsAt` is when the agent said the limit resets, null when it
 * didn't say or named a time already past.
 */
export const OrchestrationSessionUsageLimit = Schema.Struct({
  window: OrchestrationUsageLimitWindow,
  resetsAt: Schema.NullOr(IsoDateTime),
  /** What an agent gives away without an account or a plan ran out (OpenCode's free models). */
  free: Schema.optionalKey(Schema.Literal(true)),
  /** Server-owned. Never put a switch in continueAtReset: older servers would retry the spent account. */
  pendingSwitch: Schema.optionalKey(UsageSwitchMode),
  /** Server-owned. Another account had room at the stop: the switch waits for background work to end. */
  switchAfterWork: Schema.optionalKey(Schema.Literal(true)),
  /** Server-owned. The reset can belong to the previous account after an unsent switch. */
  retryInstanceId: Schema.optionalKey(ProviderInstanceId),
});
export type OrchestrationSessionUsageLimit = typeof OrchestrationSessionUsageLimit.Type;

/**
 * "Continue at reset": the server sends "Continue where you left off." to the
 * agent that hit the limit at `at` (a minute after `resetsAt`), on the
 * computer the thread runs on. `resetsAt` moves later when the limit turns out
 * not to have reset yet.
 */
export const OrchestrationContinueAtReset = Schema.Struct({
  resetsAt: IsoDateTime,
  at: IsoDateTime,
});
export type OrchestrationContinueAtReset = typeof OrchestrationContinueAtReset.Type;

export const OrchestrationSession = Schema.Struct({
  threadId: ThreadId,
  status: OrchestrationSessionStatus,
  providerName: Schema.NullOr(TrimmedNonEmptyString),
  providerInstanceId: Schema.optional(ProviderInstanceId),
  providerSessionId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  providerThreadId: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  /**
   * Checkout the live runtime was started in. This is the session's
   * *configured* working directory (the thread's worktree, or the project
   * root), not `Thread.effectiveCwd` — that one records where the agent moved
   * itself mid-session. When it stops matching the thread's target checkout,
   * the thread has a checkout switch queued for its next turn.
   */
  checkoutCwd: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /**
   * In a room, the agent this session belongs to. A thread has one session
   * slot; it follows whichever agent the latest turn addressed. Null means the
   * thread's own agent. A session update that leaves it out keeps the current
   * holder, so only the code that hands over the slot has to name one.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  activeTurnId: Schema.NullOr(TurnId),
  // Provider-reported tasks (e.g. backgrounded shell commands) still running,
  // including long-lived ones like dev servers. They live inside the session's
  // runtime, so anything that would stop or replace it waits while this is
  // non-zero.
  pendingBackgroundTaskCount: Schema.optional(NonNegativeInt),
  // The pending tasks the agent is waiting on: it wakes up when they finish.
  // Non-zero after a turn settles is what the UI shows as waiting. Absent (an
  // older server) means every pending task is awaited.
  awaitedBackgroundTaskCount: Schema.optional(NonNegativeInt),
  // The awaited tasks themselves, so the UI can say what the thread is waiting
  // on. Only a provider that reports its full task list fills this, so it
  // describes the wait only when it holds as many tasks as the count above.
  awaitedBackgroundTasks: Schema.optional(Schema.Array(OrchestrationAwaitedBackgroundTask)),
  // The other pending tasks: commands left running on purpose, like a dev
  // server. Filled by the same providers, so it can hold fewer tasks than the
  // two counts leave.
  leftRunningTasks: Schema.optional(Schema.Array(OrchestrationAwaitedBackgroundTask)),
  /**
   * In a room, what the agents without the session slot left running. It lives
   * in their own runtimes, so the counts above leave it out and nothing about
   * this session waits for it. The decider owns it (see
   * `thread.other-agent-tasks.set`); a writer's copy is ignored.
   */
  otherAgentsLeftRunningTasks: Schema.optional(Schema.Array(OrchestrationRoomAgentTask)),
  /**
   * Set while the agent's program starts; see OrchestrationSessionStartup.
   * Only the provider command reactor sets and clears it. A session update
   * that leaves it out keeps the current value, so the provider's own
   * start-up events can't wipe it mid-launch; null clears it.
   */
  startup: Schema.optional(Schema.NullOr(OrchestrationSessionStartup)),
  lastError: Schema.NullOr(TrimmedNonEmptyString),
  /**
   * When the failure in `lastError` happened, so the same words failing again
   * count as a new failure. The decider stamps it when the error changes or
   * the session lands in `error`; a writer recording a failure the status
   * doesn't show (a turn that failed to start) stamps it itself. Absent on
   * sessions an older build recorded.
   */
  lastErrorAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * When the user closed that failure's notice above the composer
   * (`thread.error.dismiss`). The decider owns it and drops it as soon as
   * `lastErrorAt` moves, so the next failure always shows. The failed turn
   * keeps its Retry either way.
   */
  lastErrorDismissedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * Set when `lastError` is the user's plan usage limit. The decider owns it:
   * a writer names it with `thread.session.set`'s `usageLimit`, and it goes
   * when `lastErrorAt` moves or the error clears.
   */
  lastErrorUsageLimit: Schema.optional(Schema.NullOr(OrchestrationSessionUsageLimit)),
  /**
   * Set while the thread waits to continue after that usage limit resets. The
   * decider owns it: it goes with the failure, when a turn starts, and when
   * the thread is archived. See OrchestrationContinueAtReset.
   */
  continueAtReset: Schema.optional(Schema.NullOr(OrchestrationContinueAtReset)),
  /**
   * The turn the user asked to stop (`thread.turn.interrupt` or
   * `thread.session.stop` while it ran), kept until the next turn starts. A
   * usage limit failure that lands after Stop never arms "Continue at reset"
   * for it.
   * The projections own it; a writer's copy is ignored.
   */
  stopRequestedTurnId: Schema.optional(Schema.NullOr(TurnId)),
  updatedAt: IsoDateTime,
});
export type OrchestrationSession = typeof OrchestrationSession.Type;

/** Mirrors the Codex app-server ThreadGoal status values verbatim so no
 *  lossy mapping sits between the provider and the read model. Claude goals
 *  use active, complete and blocked. */
export const ThreadGoalStatus = Schema.Literals([
  "active",
  "paused",
  "blocked",
  "usageLimited",
  "budgetLimited",
  "complete",
]);
export type ThreadGoalStatus = typeof ThreadGoalStatus.Type;

/**
 * A long-horizon goal attached to a thread (Codex and Claude goal mode).
 * Authoritative state comes from provider `goal.updated` notifications;
 * commands only express intent.
 */
export const OrchestrationThreadGoal = Schema.Struct({
  threadId: ThreadId,
  objective: TrimmedNonEmptyString,
  status: ThreadGoalStatus,
  tokenBudget: Schema.NullOr(NonNegativeInt),
  tokensUsed: NonNegativeInt,
  timeUsedSeconds: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Claude: times its evaluator has checked the goal. */
  checks: Schema.optional(NonNegativeInt),
  /** Claude: the evaluator's latest reason (not met yet, or why it is done). */
  lastCheck: Schema.optional(TrimmedNonEmptyString),
  /**
   * Claude: with `complete`, a limit in the goal's own text ended it before it
   * was met. A field, not a status: older peers can't read a new status.
   */
  endedByLimit: Schema.optional(Schema.Literal(true)),
  /**
   * The room agent that owns this goal, or null for the thread's own agent.
   * Absent on goals persisted before owner tracking shipped.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** The provider instance holding this goal, when known. */
  providerInstanceId: Schema.optional(ProviderInstanceId),
  /** The provider driver kind holding this goal, when known. */
  provider: Schema.optional(ProviderDriverKind),
  /**
   * Threadlines pauses a goal while the thread waits on a card or on threads
   * it started, and resumes it when that wait ends.
   * `paused`: paused for the wait. `resuming`: the resume went out, not yet
   * confirmed. `user`: the user acted on it during the wait, so nothing
   * automatic happens until the wait is over.
   */
  waitPause: Schema.optional(Schema.Literals(["paused", "resuming", "user"])),
});
export type OrchestrationThreadGoal = typeof OrchestrationThreadGoal.Type;

export const ThreadDoneOverrideState = Schema.Literals(["done", "active"]);
export type ThreadDoneOverrideState = typeof ThreadDoneOverrideState.Type;

/**
 * The user's explicit word on where a thread belongs in the inbox, stamped
 * when given. Server-held so every device agrees on the Active/Wrapped split;
 * the freshness rule that weighs it against real activity stays client-side.
 */
export const OrchestrationThreadDoneOverride = Schema.Struct({
  state: ThreadDoneOverrideState,
  at: IsoDateTime,
});
export type OrchestrationThreadDoneOverride = typeof OrchestrationThreadDoneOverride.Type;

/**
 * A pull request of this thread's, in the project's repository, held by number
 * so its switches stay with it wherever the thread's checkout moves: one its
 * agent opened from another checkout and linked in the conversation, or any of
 * the thread's pull requests, its own branch's included, once a switch was set
 * on it. A pull request on the thread's own branch is otherwise found from the
 * branch and is not one of these.
 */
export const OrchestrationThreadLinkedPullRequest = Schema.Struct({
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  /** The same switch as `OrchestrationThreadShell.pullRequestAutoFix`, held for this pull request. */
  autoFix: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The same switch as `OrchestrationThreadShell.pullRequestAutoMerge`, held for this pull request. */
  autoMerge: Schema.NullOr(PullRequestMergeMethod).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type OrchestrationThreadLinkedPullRequest = typeof OrchestrationThreadLinkedPullRequest.Type;

export const OrchestrationCheckpointFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  /** `add`, `delete` or `modified`. Summaries from before new files were told
   *  apart say `modified` for every file. */
  kind: TrimmedNonEmptyString,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  /** A rename's old name, when the turn's patch detected one. */
  previousPath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type OrchestrationCheckpointFile = typeof OrchestrationCheckpointFile.Type;

/**
 * A thread's own line count: its newest measured share of the checkout's
 * uncommitted change, plus the file summaries of any turn after that
 * measurement (a running turn's live edits). Threads with no measurement yet
 * sum every turn's summary. Distinct from a checkout's working-tree diffstat,
 * which is shared by every thread pointing at the same checkout.
 */
export const OrchestrationThreadDiffStat = Schema.Struct({
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type OrchestrationThreadDiffStat = typeof OrchestrationThreadDiffStat.Type;

export const OrchestrationCheckpointStatus = Schema.Literals(["ready", "missing", "error"]);
export type OrchestrationCheckpointStatus = typeof OrchestrationCheckpointStatus.Type;

export const OrchestrationCheckpointSummary = Schema.Struct({
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  /**
   * The thread's share of what was uncommitted in its checkout when this turn
   * finished (see the server's estimateThreadUncommittedDiffStat). Set only on
   * a turn's final capture; the sidebar rollup starts from the newest one.
   */
  threadDiffStat: Schema.optional(OrchestrationThreadDiffStat),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type OrchestrationCheckpointSummary = typeof OrchestrationCheckpointSummary.Type;

export const VerificationRunTrigger = Schema.Literals(["auto", "manual"]);
export type VerificationRunTrigger = typeof VerificationRunTrigger.Type;

export const VerificationRunStatus = Schema.Literals([
  "running",
  "passed",
  "failed",
  "cancelled",
  "skipped",
]);
export type VerificationRunStatus = typeof VerificationRunStatus.Type;

export const VerificationExhaustedReason = Schema.Literals([
  "max_retries",
  "no_changes",
  "manual",
  "provider_failed",
  "timeout",
  "cancelled",
  "server_restart",
]);
export type VerificationExhaustedReason = typeof VerificationExhaustedReason.Type;

export const SidebarVerificationStatus = Schema.Literals(["running", "passed", "failed"]);
export type SidebarVerificationStatus = typeof SidebarVerificationStatus.Type;

/** What stands between a failed check and an automatic retry, when it isn't just failing code. */
export const VerificationFailureCause = Schema.Literals([
  /** The command isn't there or can't run. */
  "could_not_start",
  /** The checkout's packages aren't installed. */
  "packages_missing",
  /** The worktree's setup script failed or never finished. */
  "setup_incomplete",
  /** It has never passed in this checkout, and a retry found nothing of its own to fix. */
  "unresolved",
  /** The agent edited existing tests while fixing the check: the user decides what counts. */
  "tests_changed",
]);
export type VerificationFailureCause = typeof VerificationFailureCause.Type;

/** What the user did with test edits an agent made while fixing a check. */
export const VerificationTestsDecision = Schema.Literals(["kept", "undone"]);
export type VerificationTestsDecision = typeof VerificationTestsDecision.Type;

/** An existing test an agent edited while fixing a check. */
export const VerificationTestEdit = Schema.Struct({
  path: TrimmedNonEmptyString,
  /** A rename's old name. */
  previousPath: Schema.optional(TrimmedNonEmptyString),
  /** The turn that edited it. */
  turnId: TurnId,
});
export type VerificationTestEdit = typeof VerificationTestEdit.Type;

export const VerificationCheckStatus = Schema.Literals(["waiting", "running", "passed", "failed"]);
export type VerificationCheckStatus = typeof VerificationCheckStatus.Type;

/** One of the project's checks inside a run, with its own result. */
export const OrchestrationVerificationCheck = Schema.Struct({
  scriptId: TrimmedNonEmptyString,
  scriptName: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  status: VerificationCheckStatus,
  startedAt: Schema.optional(IsoDateTime),
  durationMs: Schema.optional(Schema.NullOr(NonNegativeInt)),
  exitCode: Schema.optional(Schema.NullOr(Schema.Int)),
  timedOut: Schema.optional(Schema.Boolean),
  /** Secret-scrubbed. The checks of a run share one 16 KB budget. */
  outputTail: Schema.optional(Schema.NullOr(Schema.String)),
  /** Why this check's failure isn't one for the agent to fix. */
  failureCause: Schema.optional(Schema.NullOr(VerificationFailureCause)),
});
export type OrchestrationVerificationCheck = typeof OrchestrationVerificationCheck.Type;

/** The files a run checked, taken when its first command started. */
export const VerificationCode = Schema.Struct({
  /** Git's id for the whole repository's files: tracked ones and new ones not ignored. */
  tree: TrimmedNonEmptyString,
  /** The commit the checkout was on, or null before its first. */
  headCommit: Schema.NullOr(TrimmedNonEmptyString),
  /** Why the result can't be held to `tree`: files changed while the checks ran, or another
   *  thread was working in the folder. */
  disturbedBy: Schema.optional(Schema.Literals(["changes", "other_thread"])),
});
export type VerificationCode = typeof VerificationCode.Type;

/**
 * The script fields and result fields here describe the run's only check. A run
 * of several keeps each one in `checks`, and these sum them up for apps that
 * don't know it: read runs through `verificationChecksOf`.
 */
export const OrchestrationVerificationRun = Schema.Struct({
  runId: VerificationRunId,
  /** The turn this run checked, or null for a manual run on an empty thread. */
  turnId: Schema.NullOr(TurnId),
  /** Root turn that started this retry chain (same as turnId on attempt 0). */
  rootTurnId: Schema.NullOr(TurnId),
  scriptId: TrimmedNonEmptyString,
  scriptName: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  trigger: VerificationRunTrigger,
  status: VerificationRunStatus,
  /** 0 for the initial check, 1..maxRetries for rechecks after retry turns. */
  attempt: NonNegativeInt,
  maxRetries: NonNegativeInt,
  /** The agent in a room that made the edit (target for retry turns). */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  startedAt: IsoDateTime,
  finishedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  durationMs: Schema.optional(Schema.NullOr(NonNegativeInt)),
  exitCode: Schema.optional(Schema.NullOr(Schema.Int)),
  timedOut: Schema.optional(Schema.Boolean),
  /** Secret-scrubbed tail of combined stdout/stderr (capped at 16 KB). */
  outputTail: Schema.optional(Schema.NullOr(Schema.String)),
  /** True while a failed check has an automatic retry turn in flight. */
  willRetry: Schema.optional(Schema.Boolean),
  /** The user-role messageId dispatched for the retry turn. */
  retryMessageId: Schema.optional(Schema.NullOr(MessageId)),
  /** Why no further retry will happen (when failed or cancelled). */
  exhaustedReason: Schema.optional(Schema.NullOr(VerificationExhaustedReason)),
  /** Why a turn-end check was skipped (e.g. "no_edits", "paused", "plan_mode"). */
  skipReason: Schema.optional(Schema.NullOr(Schema.String)),
  /** The folder the command ran in. */
  cwd: Schema.optional(TrimmedNonEmptyString),
  /** True while the command waits for the worktree's setup script. */
  waitingForSetup: Schema.optional(Schema.Boolean),
  failureCause: Schema.optional(Schema.NullOr(VerificationFailureCause)),
  /** Test edits this result rests on. They stay with later runs until the user decides. */
  changedTests: Schema.optional(Schema.Array(VerificationTestEdit)),
  /** Absent until the user decides about `changedTests`. */
  testsDecision: Schema.optional(VerificationTestsDecision),
  /** Why the last try at undoing `changedTests` left them as they were. */
  testsUndoFailed: Schema.optional(TrimmedNonEmptyString),
  /** Every check of a run of several, in the order they run. Absent on a run of one. */
  checks: Schema.optional(Schema.Array(OrchestrationVerificationCheck)),
  /** Absent outside Git, on older runs, and where the files couldn't be recorded. */
  code: Schema.optional(VerificationCode),
});
export type OrchestrationVerificationRun = typeof OrchestrationVerificationRun.Type;

/** What a check's history in one folder says about its next failure there. */
export const OrchestrationVerificationStanding = Schema.Struct({
  /** `passed` at least once, or `unresolved`: see VerificationFailureCause. */
  outcome: Schema.Literals(["passed", "unresolved"]),
  command: TrimmedNonEmptyString,
  cwd: TrimmedNonEmptyString,
  turnId: Schema.NullOr(TurnId),
  at: IsoDateTime,
});
export type OrchestrationVerificationStanding = typeof OrchestrationVerificationStanding.Type;

export const OrchestrationThreadVerificationState = Schema.Struct({
  /** When true, automatic turn-end verification is skipped on this thread. */
  paused: Schema.Boolean,
  /** Recent verification runs (capped at last 20), oldest first. */
  runs: Schema.Array(OrchestrationVerificationRun),
  /** One per command and folder. Kept apart from `runs`, which drop off after 20. */
  standings: Schema.optional(Schema.Array(OrchestrationVerificationStanding)),
  /** What 0.15.2 kept instead of `standings`. Read, never written. */
  standing: Schema.optional(OrchestrationVerificationStanding),
});
export type OrchestrationThreadVerificationState = typeof OrchestrationThreadVerificationState.Type;

export const OrchestrationThreadActivityTone = Schema.Literals([
  "info",
  "thinking",
  "tool",
  "approval",
  "warning",
  "error",
]);
export type OrchestrationThreadActivityTone = typeof OrchestrationThreadActivityTone.Type;

export const OrchestrationThreadActivity = Schema.Struct({
  id: EventId,
  eventSequence: Schema.optional(NonNegativeInt),
  tone: OrchestrationThreadActivityTone,
  kind: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  payload: Schema.Unknown,
  turnId: Schema.NullOr(TurnId),
  /** A step of a side answer; `turnId` is null. See OrchestrationMessage.sideTurnId. */
  sideTurnId: Schema.optional(SideTurnId),
  /** In a room, the agent that took the step. Absent: the one holding the thread. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  sequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});
export type OrchestrationThreadActivity = typeof OrchestrationThreadActivity.Type;

export const OrchestrationSubagentStatus = Schema.Literals([
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "interrupted",
]);
export type OrchestrationSubagentStatus = typeof OrchestrationSubagentStatus.Type;

export const OrchestrationSubagentSettingProvenance = Schema.Literals([
  "explicit",
  "inherited",
  "provider",
]);
export type OrchestrationSubagentSettingProvenance =
  typeof OrchestrationSubagentSettingProvenance.Type;

/** Durable identity and effective settings for one child agent. Unlike activity
 * history, this roster is not a rolling timeline and therefore is never capped. */
export const OrchestrationSubagent = Schema.Struct({
  id: TrimmedNonEmptyString,
  agentThreadId: Schema.NullOr(TrimmedNonEmptyString),
  parentAgentThreadId: Schema.NullOr(TrimmedNonEmptyString),
  spawnCallId: Schema.NullOr(TrimmedNonEmptyString),
  transcriptAgentId: Schema.NullOr(TrimmedNonEmptyString),
  turnId: Schema.NullOr(TurnId),
  agentPath: Schema.NullOr(TrimmedNonEmptyString),
  parentAgentPath: Schema.NullOr(TrimmedNonEmptyString),
  treeDepth: NonNegativeInt,
  /** The provider runs this agent in the background: its spawn returned at
   *  once instead of blocking the turn. Absent when the provider does not say
   *  (Codex agents always block their parent). */
  isBackgrounded: Schema.optional(Schema.Boolean),
  /** The provider that runs this agent, named by its launcher when it is not
   *  the launching session's own: a Claude session running `codex exec` names
   *  Codex. Absent for an agent its session's provider runs. */
  agentProvider: Schema.optional(ProviderDriverKind),
  /** The provider, and the exact instance of it (an account, a community
   *  agent), of the session that reported this agent. That is who runs the
   *  agent unless `agentProvider` names another. Recorded when the agent is
   *  reported, so it stays right after the thread moves to another provider.
   *  Absent on agents recorded before this was tracked; those ran on their
   *  thread's provider. */
  sessionProvider: Schema.optional(ProviderDriverKind),
  sessionProviderInstanceId: Schema.optional(ProviderInstanceId),
  nickname: Schema.NullOr(TrimmedNonEmptyString),
  role: Schema.NullOr(TrimmedNonEmptyString),
  objective: Schema.NullOr(TrimmedNonEmptyString),
  status: OrchestrationSubagentStatus,
  requestedModel: Schema.NullOr(TrimmedNonEmptyString),
  resolvedModel: Schema.NullOr(TrimmedNonEmptyString),
  reasoningEffort: Schema.NullOr(TrimmedNonEmptyString),
  modelProvenance: Schema.NullOr(OrchestrationSubagentSettingProvenance),
  reasoningEffortProvenance: Schema.NullOr(OrchestrationSubagentSettingProvenance),
  resultBody: Schema.NullOr(Schema.String),
  resultCreatedAt: Schema.NullOr(IsoDateTime),
  resultEventSequence: Schema.optional(NonNegativeInt),
  liveEventSequence: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationSubagent = typeof OrchestrationSubagent.Type;

const OrchestrationLatestTurnState = Schema.Literals([
  "running",
  "interrupted",
  "completed",
  "error",
]);
export type OrchestrationLatestTurnState = typeof OrchestrationLatestTurnState.Type;

/** How a finished turn ended: the states a turn can settle into. */
export const OrchestrationTurnEndState = Schema.Literals(["completed", "interrupted", "error"]);
export type OrchestrationTurnEndState = typeof OrchestrationTurnEndState.Type;

export const OrchestrationLatestTurn = Schema.Struct({
  turnId: TurnId,
  state: OrchestrationLatestTurnState,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  /**
   * True when the turn was started by the provider on its own (a check-back,
   * a goal, background work finishing) with no message bound to it.
   */
  providerInitiated: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationLatestTurn = typeof OrchestrationLatestTurn.Type;

/**
 * How a message sent while a turn runs reaches the agent. `steer` adds it to
 * the running turn; `queue` holds it until the turn finishes and then sends
 * it as the next turn.
 */
export const FollowUpDelivery = Schema.Literals(["steer", "queue"]);
export type FollowUpDelivery = typeof FollowUpDelivery.Type;

/**
 * A message waiting for the running turn to finish. It carries the composer
 * settings it was queued with, so the turn it starts runs the way the user
 * asked even if the thread's settings move in the meantime.
 */
export const OrchestrationQueuedFollowUp = Schema.Struct({
  messageId: MessageId,
  /** When the host first received a person's message, before it waited for a turn. */
  ingestedAt: Schema.optionalKey(IsoDateTime),
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  skills: Schema.optional(ChatSkillReferenceList),
  modelSelection: Schema.optional(ModelSelection),
  /** The user's own pick, kept while a switch to a backup has this message wait for the backup. */
  automaticSwitchFromModel: Schema.optionalKey(ModelSelection),
  /** In a room, the agent the message is for. Absent: the thread's own agent. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /**
   * Room tools: queued by an agent (a hand-off or a routed reply), not the
   * user. Its message already exists (`messageId`), so sending it starts the
   * turn without writing the message again.
   */
  fromAgent: Schema.optional(RoomAgentRef),
  requestId: Schema.optional(RoomAgentRequestId),
  /**
   * Child threads: queued by another thread's agent (a request into a child,
   * or a report into its parent). Like `fromAgent`, its message already
   * exists and it is never the user's.
   */
  fromThread: Schema.optional(ThreadMessageOrigin),
  /** See MessageAccessFields. */
  ...MessageAccessFields,
  /** See MessageComposer: kept so the message is written with it when sent. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See MessageSentFrom: kept so the message is written with it when sent. */
  sentFrom: Schema.optional(MessageSentFrom),
  /**
   * False when the app it was sent from may not raise a chat's access
   * (ServerConfig.mayAllowRequests), set by the server like `sentFrom`. If the
   * chat was lowered while the message waited, it runs with the lower access.
   * Absent when it may (see mayRaiseAccessWhenSent).
   */
  mayRaiseAccess: Schema.optional(Schema.Literal(false)),
  /**
   * Queued by a scheduled task's run. When it
   * starts its turn it may lower the thread's access but never raise it, and
   * it runs in the thread's own interaction mode.
   */
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /**
   * Sent by an outside agent while a turn ran.
   * Never the user's: it waits behind their queued messages,
   * is taken back by Stop or a turn that doesn't finish, and when it goes it
   * is checked again against the connection's grant as it is then, and runs
   * with the thread's own settings.
   */
  fromOutside: Schema.optional(OutsideAgentRef),
  /**
   * The user's message sent while the "Continue where you left off." message
   * named here was still starting its turn. The user wins: if that message
   * hasn't reached the agent yet it is not sent and this one goes instead;
   * if it has, this one is steered into its turn.
   */
  overtakes: Schema.optional(MessageId),
  /** See OrchestrationMessage.afterMove: kept so the message is written with it when sent. */
  afterMove: Schema.optional(Schema.Literal(true)),
  /**
   * A child's report whose turn start died before the provider took it, put
   * back (`thread.turn-start.take-back`): it goes ahead of every other
   * message an agent queued, behind an earlier one put back. The user's own
   * queued messages keep their place. Absent: queued in the usual order.
   */
  putBack: Schema.optional(Schema.Literal(true)),
  /**
   * Another thread's message that goes into the running turn as soon as the
   * provider can take it, instead of waiting for a turn of its own: the agent
   * that sent it asked for that (thread_send `steer`), or the user pressed
   * Steer now on it. It stays queued until the turn has it, and goes as its
   * own turn if that turn ends first. Absent: it waits.
   */
  steer: Schema.optional(Schema.Literal(true)),
  /** With `steer`: the turn it goes into. Absent: one that was still starting. */
  steerTurnId: Schema.optional(TurnId),
  /**
   * Carried from another computer by a move:
   * written by the user there, not here, so sending it doesn't lift the
   * thread's fence (ThreadMovedFrom.fenced).
   */
  imported: Schema.optional(Schema.Literal(true)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdAt: IsoDateTime,
});
export type OrchestrationQueuedFollowUp = typeof OrchestrationQueuedFollowUp.Type;
/**
 * An agent added to a thread alongside the thread's own agent. A thread with
 * at least one participant is a room. The thread's own agent is not listed:
 * it keeps `OrchestrationThread.modelSelection` and is addressed with a null
 * participant id.
 */
/**
 * A name the user gives a room agent ("Reviewer"). It is shown after the
 * model's name, "GPT-6 Astra 2 (Reviewer)", so the model stays visible.
 */
export const ROOM_AGENT_ROLE_MAX_LENGTH = 32;
export const RoomAgentRole = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ROOM_AGENT_ROLE_MAX_LENGTH),
);
export type RoomAgentRole = typeof RoomAgentRole.Type;

export const OrchestrationThreadParticipant = Schema.Struct({
  id: ThreadParticipantId,
  /**
   * The agent's name, as the room shows it (its model's name, numbered for
   * repeats). Unique per thread, case-insensitively.
   */
  handle: TrimmedNonEmptyString,
  /** See RoomAgentRole. Absent: none. */
  role: Schema.optional(RoomAgentRole),
  modelSelection: ModelSelection,
  /** A manual limit switch can prepare this runtime before the provider accepts the turn. */
  pendingUsageSwitch: Schema.optional(ProviderInstanceId),
  joinedAt: IsoDateTime,
  /**
   * Set when the agent was taken out of the thread. It stays listed so its
   * earlier messages keep their author; its handle is free to reuse.
   */
  leftAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * A guest: an agent brought in by an invite for one independent review,
   * never a member (`leftAt` is set when it is recorded). It keeps its
   * review's author, and never makes the thread a room.
   */
  guest: Schema.optional(Schema.Boolean),
  /**
   * It came with the thread when the thread moved here:
   * until its conversation is caught up here (a room context
   * cursor), its first send carries the whole conversation, unless it
   * reopened its carried session. Absent: it joined here.
   */
  movedIn: Schema.optional(Schema.Literal(true)),
  /** Its own carried agent session, as the thread's (OrchestrationThread.nativeSession). */
  nativeSession: Schema.optional(ThreadNativeSession),
  /**
   * Moved in with its carried session: the last moved message that session
   * saw, so its first turn here is caught up on everything after it.
   */
  movedSeenThrough: Schema.optional(MessageId),
});
export type OrchestrationThreadParticipant = typeof OrchestrationThreadParticipant.Type;

export const OrchestrationSideTurnStatus = Schema.Literals(["starting", "running", "cancelling"]);
export type OrchestrationSideTurnStatus = typeof OrchestrationSideTurnStatus.Type;

/**
 * A side answer in progress: a room agent answering read-only, in its own
 * locked-down runtime, while another agent holds the thread. A thread runs at
 * most MAX_LIVE_SIDE_TURNS at once, one per agent.
 */
export const OrchestrationSideTurn = Schema.Struct({
  sideTurnId: SideTurnId,
  /** The answering agent. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  /** The question it is answering. */
  messageId: MessageId,
  status: OrchestrationSideTurnStatus,
  startedAt: IsoDateTime,
  /**
   * `review`: an independent review, run fresh with no room context.
   * Absent: `ask`, the user's own side answers included.
   */
  kind: Schema.optional(Schema.Literals(["ask", "review"])),
  /** The agent that asked, when an agent did. Absent: the user. */
  askedBy: Schema.optional(RoomAgentRef),
  /** The room request this answers, when an agent asked. */
  requestId: Schema.optional(RoomAgentRequestId),
  /**
   * The model the answer runs with, options included, from
   * `thread.side-turn-started`. Absent on answers started before it was kept.
   */
  modelSelection: Schema.optional(ModelSelection),
});
export type OrchestrationSideTurn = typeof OrchestrationSideTurn.Type;

/** How many side answers a thread runs at once (a council of three reviewers). */
export const MAX_LIVE_SIDE_TURNS = 3;

/**
 * An open room request: made, not yet over. A hand-off is `pending` until
 * the turn that made it completes, `queued` once its turn for the target is
 * in the queue, and `running` once that turn is sent. Asks and reviews are
 * `running` from the start. An invite is `awaiting_user` until the user
 * answers it, then `running` while its review runs. A settled request leaves
 * the open set; its outcome stays on its request message.
 */
export const OrchestrationAgentRequestStatus = Schema.Literals([
  "pending",
  "queued",
  "running",
  "awaiting_user",
]);
export type OrchestrationAgentRequestStatus = typeof OrchestrationAgentRequestStatus.Type;

export const OrchestrationAgentRequest = Schema.Struct({
  requestId: RoomAgentRequestId,
  kind: RoomAgentRequestKind,
  from: RoomAgentRef,
  to: RoomAgentRef,
  /** The caller's turn when the request arrived. */
  callerTurnId: TurnId,
  /** The thread's chain epoch when the request arrived; Stop raises it. */
  chainEpoch: NonNegativeInt,
  status: OrchestrationAgentRequestStatus,
  requestMessageId: MessageId,
  /** Asks, reviews and invites: the side turn answering it. */
  sideTurnId: Schema.optional(SideTurnId),
  /** A review asked of several agents in one call: its requests share this. */
  batchId: Schema.optional(RoomAgentBatchId),
  /**
   * A background review, or a call that stopped waiting. Its answer comes
   * back to the caller as a reply message, like an invite's review.
   */
  replyAsMessage: Schema.optional(Schema.Boolean),
  /**
   * Blocking asks and reviews: when the caller's tool-call wait expires and
   * falls back to async message delivery.
   */
  waitDeadlineAt: Schema.optional(IsoDateTime),
  createdAt: IsoDateTime,
});
export type OrchestrationAgentRequest = typeof OrchestrationAgentRequest.Type;

/**
 * Room tools state on a thread. `hold` is set by Stop and cleared by the
 * user's next submission; `chainEpoch` is raised by Stop, and no request
 * from an older epoch survives it; `invitesPaused` is set when the user
 * declines an invite, and cleared, like `hold`, when the user next writes.
 * Agents make as many requests of each other as they like
 * (docs/design/agent-autonomy-no-limits.md): `requestsSinceUser` and
 * `batchesSinceUser` are no longer counted or read, and stay only so older
 * clients still decode a thread.
 */
export const OrchestrationAgentRequestState = Schema.Struct({
  open: Schema.Array(OrchestrationAgentRequest),
  hold: Schema.Boolean,
  chainEpoch: NonNegativeInt,
  requestsSinceUser: NonNegativeInt,
  invitesPaused: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** No longer counted; see above. */
  batchesSinceUser: Schema.Array(RoomAgentBatchId).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type OrchestrationAgentRequestState = typeof OrchestrationAgentRequestState.Type;

export const EMPTY_AGENT_REQUEST_STATE: OrchestrationAgentRequestState = {
  open: [],
  hold: false,
  chainEpoch: 0,
  requestsSinceUser: 0,
  invitesPaused: false,
  batchesSinceUser: [],
};

/**
 * Child threads. A child request is one piece
 * of work a thread's agent asked of a thread it started: its first task
 * (`start`) or a later message (`send`). The child turn its message starts
 * answers it, and the answer comes back to the agent that asked.
 *
 * `awaiting_user` until the user approves (ask mode); `starting` while the
 * child is set up; `queued` while its message waits in the child; `running`
 * while that turn runs; `awaiting_background` once the turn ended with the
 * child still waiting on its own background work, holding the answer so far
 * as `candidate`. A settled request leaves the open set.
 */
export const ChildRequestStatus = Schema.Literals([
  "awaiting_user",
  "starting",
  "queued",
  "running",
  "awaiting_background",
]);
export type ChildRequestStatus = typeof ChildRequestStatus.Type;

/** How a child request ended. */
export const ChildRequestOutcome = Schema.Literals([
  "answered",
  "failed",
  "stopped",
  "cancelled",
  /** The user said no to starting it. */
  "declined",
]);
export type ChildRequestOutcome = typeof ChildRequestOutcome.Type;

/**
 * Where a child works: its own new worktree off `baseRef`, resolved when it
 * was asked for, or the project folder itself when the project has no git
 * repository to isolate it in.
 */
export const ChildThreadWorkspace = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("worktree"),
    projectCwd: TrimmedNonEmptyString,
    baseRef: TrimmedNonEmptyString,
  }),
  Schema.Struct({ kind: Schema.Literal("project_folder") }),
  /**
   * A child on a linked computer (ChildThreadLaunch.target): that computer
   * finds the project by `projectKey` (RepositoryIdentity.canonicalKey) and
   * works in a new worktree, starting from `branch` when that computer can
   * fetch it, or in its project folder.
   */
  Schema.Struct({
    kind: Schema.Literal("remote"),
    projectKey: TrimmedNonEmptyString,
    /** The project's folder in the repository ("" at the root); absent on older records. */
    projectSubdirectory: Schema.optional(Schema.String),
    checkout: Schema.Literals(["worktree", "local"]),
    branch: Schema.optional(TrimmedNonEmptyString),
  }),
]);
export type ChildThreadWorkspace = typeof ChildThreadWorkspace.Type;

/**
 * An existing checkout a thread works in instead of a new worktree of its
 * own: another thread's, named by the agent that steers both (thread_start
 * and thread_send `checkout`) and resolved to a folder at that moment, so an
 * approval or a restart later puts the thread in the same place.
 */
export const ChildThreadCheckout = Schema.Struct({
  /** The thread whose checkout it is, with its title when it was asked for. */
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  /** Its folder: a worktree's, or null for the project folder. */
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /** The branch checked out there then; null when none is. */
  branch: Schema.NullOr(TrimmedNonEmptyString),
});
export type ChildThreadCheckout = typeof ChildThreadCheckout.Type;

/** The linked computer a child runs on. */
export const ChildThreadTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
});
export type ChildThreadTarget = typeof ChildThreadTarget.Type;

/**
 * Everything it takes to set up a child, saved with its request when it is
 * asked for, so approval and a restart rebuild it exactly. Its access is the
 * asking thread's at that moment, or a lower level the agent asked for,
 * never more.
 */
export const ChildThreadLaunch = Schema.Struct({
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  /** False: it starts separated, and nothing comes back. */
  reportBack: Schema.Boolean,
  runSetup: Schema.Boolean,
  workspace: ChildThreadWorkspace,
  /**
   * Another thread's checkout to work in (ChildThreadCheckout). `workspace`
   * is then `project_folder`, which here means only that no worktree is made:
   * an older client reads it as a shared folder, which it is.
   */
  checkout: Schema.optional(ChildThreadCheckout),
  /**
   * A linked computer to start it on, instead of this one. `modelSelection`
   * then names one of that computer's own agents (its instance id).
   */
  target: Schema.optional(ChildThreadTarget),
});
export type ChildThreadLaunch = typeof ChildThreadLaunch.Type;

/**
 * A request whose child is on a linked computer: how far that computer has
 * it. `sending` until it recorded the request (the outbox resends it until
 * then), `accepted` once it did, `awaiting_approval` while its user decides
 * (its link is set to ask first). Stop or a wrap settles the request here at
 * once; the cancel that computer is still owed waits in
 * OrchestrationChildRequestState.remoteCancels.
 */
export const RemoteChildRequestStatus = Schema.Literals([
  "sending",
  "accepted",
  "awaiting_approval",
]);
export type RemoteChildRequestStatus = typeof RemoteChildRequestStatus.Type;

export const RemoteChildRequest = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** The thread on that computer, once it said so (a send names it from the start). */
  threadId: Schema.NullOr(ThreadId),
  status: RemoteChildRequestStatus,
});
export type RemoteChildRequest = typeof RemoteChildRequest.Type;

/**
 * What a linked computer says about a thread it runs for a parent on another
 * computer: the facts its own sidebar files that thread by, so the parent's
 * computer files it the same way.
 * Sent with every change, and again whenever the parent's
 * computer starts listening.
 */
export const RemoteThreadFiling = Schema.Struct({
  /**
   * When its newest turn's answer reached the parent (`thread.handed-back`),
   * while that turn is still its newest and has ended. Null otherwise.
   */
  handedBackAt: Schema.NullOr(IsoDateTime),
  /** Pinned there: no automatic rule files it. */
  pinned: Schema.Boolean,
  /** The user's Wrap up or Reopen there, as stamped; how much it still counts is weighed by the reader. */
  override: Schema.NullOr(OrchestrationThreadDoneOverride),
  /** When its work last moved (its newest message or turn): what a wrap-up's timing reads. */
  lastActivityAt: IsoDateTime,
  /** When the user last saw it there. */
  seenAt: Schema.NullOr(IsoDateTime),
  /** It holds a finished turn or a failure the user hasn't opened there. */
  unseen: Schema.Boolean,
  /**
   * It starts again on its own: a usage reset continues it, or a message
   * waits to run. A check-back doesn't count (it may be wrapped meanwhile);
   * computers older than that still count one.
   */
  waiting: Schema.Boolean,
  /** Archived or deleted there: it left that computer's lists. */
  archived: Schema.Boolean,
  /**
   * A Stop there would end something, though the thread can read idle: a turn,
   * a command any of its agents left running (a dev server), a check-back or
   * a message an agent queued. It doesn't file the thread; it says whether a Stop here
   * is worth sending. Absent: an older computer, which doesn't say.
   */
  running: Schema.optional(Schema.Boolean),
  /**
   * The commands its agents left running there (a dev server), one entry each,
   * with the agent's own words for it when known. Absent: none, or an older
   * computer, which doesn't say.
   */
  leftRunning: Schema.optional(
    Schema.Array(Schema.Struct({ description: Schema.optional(TrimmedNonEmptyString) })),
  ),
});
export type RemoteThreadFiling = typeof RemoteThreadFiling.Type;

/**
 * A child on a linked computer, kept on its parent after its requests settle
 * (settling removes open requests): thread_read, thread_send, thread_stop and
 * report checks use it. `attachmentEpoch` moves when the parent stops it, so
 * an answer it gave before is never delivered. `cachedStatus` is the last
 * status that computer reported: this computer keeps listening while a live
 * parent holds the child, so it is current whenever that computer can be
 * reached.
 */
export const RemoteChildThread = Schema.Struct({
  environmentId: EnvironmentId,
  /** The computer's name, as last known. */
  label: TrimmedNonEmptyString,
  threadId: ThreadId,
  /** The asking agent's name, as that computer shows it ("Started by Codex"). */
  handle: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  attachmentEpoch: NonNegativeInt,
  cachedStatus: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
  /** What that computer last said about filing it. Absent: an older computer, or nothing heard yet. */
  filing: Schema.optional(RemoteThreadFiling),
  /**
   * The user's Wrap up or Reopen given here, stamped when given. It is sent on
   * to that computer, which keeps the same stamp, so both weigh one word.
   */
  override: Schema.optional(OrchestrationThreadDoneOverride),
});
export type RemoteChildThread = typeof RemoteChildThread.Type;

/**
 * A child on a linked computer as a parent's family shows it
 * (`remoteChildrenOf`): its record, and whether a request to it is open. A
 * computer that sends `filing` is filed by it; for an older one, which only
 * says how a child is doing while a request to it is open, a quiet child no
 * request is open to counts as finished.
 */
export const FamilyRemoteChild = Schema.Struct({
  ...RemoteChildThread.fields,
  /** A request to it is open. Absent (an older server): treated as followed. */
  followed: Schema.optional(Schema.Boolean),
});
export type FamilyRemoteChild = typeof FamilyRemoteChild.Type;

/**
 * A start a parent asked of a linked computer that has no thread there yet
 * (sending, or waiting for that computer's user to allow it), as the sidebar
 * shows it in the parent's family.
 */
export const RemoteChildStart = Schema.Struct({
  requestId: ChildRequestId,
  environmentId: EnvironmentId,
  /** The computer's name, as last known. */
  label: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  status: RemoteChildRequestStatus,
  createdAt: IsoDateTime,
});
export type RemoteChildStart = typeof RemoteChildStart.Type;

/**
 * A child a parent's agent started on this computer, while its start request
 * is open: being set up (its thread is made with its first turn, once its
 * worktree is ready) or at work. The
 * sidebar shows one whose thread it doesn't have yet in the parent's family.
 */
export const LocalChildStart = Schema.Struct({
  requestId: ChildRequestId,
  childThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});
export type LocalChildStart = typeof LocalChildStart.Type;

/**
 * Something still owed to a linked computer, in the parent's outbox: drop a
 * request (`cancelRequest`, Stop, a wrap, thread_stop), stop a child's
 * session there (`stopThread`), or both. Recorded in the same decision that
 * gave up on the request, removed once that computer confirmed it. A stop
 * with no request to cancel is keyed by a `stop:` id. With both, that
 * computer finds the thread from the request, so the stop holds even when
 * `threadId` is still null here (the start's answer never arrived).
 */
export const RemoteChildCancel = Schema.Struct({
  requestId: ChildRequestId,
  environmentId: EnvironmentId,
  threadId: Schema.NullOr(ThreadId),
  cancelRequest: Schema.Boolean,
  stopThread: Schema.Boolean,
  createdAt: IsoDateTime,
});
export type RemoteChildCancel = typeof RemoteChildCancel.Type;

export const OrchestrationChildRequest = Schema.Struct({
  requestId: ChildRequestId,
  batchId: ChildRequestBatchId,
  kind: Schema.Literals(["start", "send"]),
  /** The agent in this thread that asked, and that gets the answer. */
  from: RoomAgentRef,
  callerTurnId: TurnId,
  /** This thread's delivery epoch when it was asked; see OrchestrationChildRequestState. */
  deliveryEpoch: NonNegativeInt,
  /**
   * This thread's access when it asked, and its pass's block (see
   * MessageAccessFields): kept on the request so a send delivered later, or
   * retried over a link, carries the limit that was in force when the agent
   * sent it. Absent: a request from before it was kept.
   */
  ...MessageAccessFields,
  status: ChildRequestStatus,
  /** Reserved when it is asked for, before the child exists. */
  childThreadId: ThreadId,
  /** The child's message whose turn answers it. */
  childMessageId: MessageId,
  /** `start` only. */
  launch: Schema.optional(ChildThreadLaunch),
  /** `awaiting_background`: the finished turn whose last answer stands so far. */
  candidateTurnId: Schema.optional(TurnId),
  /**
   * The child's turn that took `childMessageId`, recorded when the turn
   * starts; a retry, resend or continue that runs the message again
   * overwrites it. Every reader matches the request's turn by this
   * (docs/design/agent-autonomy-no-limits.md, "Restart and turn binding",
   * rule B). Absent: not started yet, or a request from before it was kept.
   */
  answeringTurnId: Schema.optional(TurnId),
  /** The child is on a linked computer: see RemoteChildRequest. */
  remote: Schema.optional(RemoteChildRequest),
  /**
   * A `send` to a child on a linked computer: the message itself, kept so it
   * can go out again until that computer has it (a local send writes it
   * into the child instead).
   */
  text: Schema.optional(Schema.String),
  /** With `text`: into the child's running turn there, if it has one. */
  steer: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});
export type OrchestrationChildRequest = typeof OrchestrationChildRequest.Type;

/**
 * Something an agent should hear at its next turn, without being woken for
 * it: a request that ended without an answer (declined, stopped, separated).
 */
export const ChildRequestNote = Schema.Struct({
  requestId: ChildRequestId,
  /** The agent the note is for. */
  recipient: RoomAgentRef,
  text: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});
export type ChildRequestNote = typeof ChildRequestNote.Type;

/**
 * Child threads on the thread that started them. `deliveryEpoch` is raised by
 * Stop and by wrapping this thread: no answer asked for under an older epoch
 * comes back. Agents start and message as many threads as they like
 * (docs/design/agent-autonomy-no-limits.md): `startsSinceUser` and
 * `sendsSinceUser` are no longer counted or read, and stay only so older
 * clients still decode a thread.
 */
/**
 * The epochs a child's report is delivered under (docs/design/
 * agent-autonomy-no-limits.md, "Delivery rules", rule 7): its parent's
 * delivery epoch and its own attachment epoch when the turn that owes it
 * started. A report whose stamps no longer match is dropped.
 */
export const OwedReportStamps = Schema.Struct({
  deliveryEpoch: NonNegativeInt,
  attachmentEpoch: NonNegativeInt,
});
export type OwedReportStamps = typeof OwedReportStamps.Type;

/**
 * A report this thread owes its parent: a turn it takes on its own after its
 * answer went back (rule 2). Added by the decision that starts the turn,
 * keyed by the message that starts it or, for a turn the provider starts with
 * no message, by the turn. Removed when the report is settled, and the whole
 * list empties when the thread's attachment epoch moves.
 */
export const OwedChildReport = Schema.Union([
  Schema.Struct({ messageId: MessageId, ...OwedReportStamps.fields, createdAt: IsoDateTime }),
  Schema.Struct({ turnId: TurnId, ...OwedReportStamps.fields, createdAt: IsoDateTime }),
]);
export type OwedChildReport = typeof OwedChildReport.Type;

/**
 * What started a turn (docs/design/agent-autonomy-no-limits.md, "Restart and
 * turn binding"). Only the writer that sent a message names it: the reactor,
 * once the provider took the turn for it, with the turn's id (`turnId`, which
 * may have ended or been superseded by then). Every other turn start is
 * recorded as the provider's, provisionally: a report a provider-started turn
 * owes a parent is recorded, and the naming update corrects it. The turn
 * record is bound to the pending message only when a writer names it.
 * Absent: nothing to say about what started the turn.
 */
export const TurnStartedBy = Schema.Union([
  Schema.Struct({ messageId: MessageId, turnId: Schema.optional(TurnId) }),
  Schema.Struct({ provider: Schema.Literal(true) }),
]);
export type TurnStartedBy = typeof TurnStartedBy.Type;

/**
 * A turn that holds none of a move to a backup, which `messageId` made. The backup opened it and
 * refused its prompt, which can be another one, such as a goal's. Or another account ran it
 * before the session went to the backup.
 */
export const RefusedMove = Schema.Struct({ messageId: MessageId, turnId: TurnId });
export type RefusedMove = typeof RefusedMove.Type;

/** Which owed report: the one keyed by the message that starts its turn, or by the turn. */
export const OwedReportKey = Schema.Union([
  Schema.Struct({ messageId: MessageId }),
  Schema.Struct({ turnId: TurnId }),
]);
export type OwedReportKey = typeof OwedReportKey.Type;

export const OrchestrationChildRequestState = Schema.Struct({
  open: Schema.Array(OrchestrationChildRequest),
  deliveryEpoch: NonNegativeInt,
  startsSinceUser: NonNegativeInt,
  sendsSinceUser: NonNegativeInt,
  pendingNotes: Schema.Array(ChildRequestNote),
  /** Reports this thread owes its parent, oldest first. Absent: none. */
  owedReports: Schema.optional(Schema.Array(OwedChildReport)),
  /**
   * The agent of its parent whose request started this thread, kept for
   * good: its later reports go to that agent while it is in the room
   * (docs/design/agent-autonomy-no-limits.md, rule 8). Absent: a thread
   * started before it was kept, or put back under a parent.
   */
  reportsTo: Schema.optional(RoomAgentRef),
  /** Children on linked computers, kept after their requests settle. Absent: none. */
  remoteChildren: Schema.optional(Schema.Array(RemoteChildThread)),
  /** Cancels still owed to linked computers, oldest first. Absent: none. */
  remoteCancels: Schema.optional(Schema.Array(RemoteChildCancel)),
  /**
   * A message the lead chat passed on started a turn here since the user
   * last wrote: the narrowest
   * ceiling of those passes. Until the user writes here, this thread's agents
   * can't start threads, and message only their own threads that are within
   * it on this computer. Absent: no pass holds them.
   */
  passCeiling: Schema.optional(LeadPassCeiling),
});
export type OrchestrationChildRequestState = typeof OrchestrationChildRequestState.Type;

export const EMPTY_CHILD_REQUEST_STATE: OrchestrationChildRequestState = {
  open: [],
  deliveryEpoch: 0,
  startsSinceUser: 0,
  sendsSinceUser: 0,
  pendingNotes: [],
};

/** Threads one `thread_start` call may start. */
export const CHILD_THREADS_PER_CALL = 5;
/** Notes kept for an agent's next turn; the oldest give way. */
export const CHILD_REQUEST_NOTE_LIMIT = 20;

export const OrchestrationSideTurnOutcome = Schema.Literals(["completed", "failed", "interrupted"]);
export type OrchestrationSideTurnOutcome = typeof OrchestrationSideTurnOutcome.Type;

/**
 * The activity kind a side answer that ended without a finished reply leaves
 * behind (payload `{ outcome, error? }`), recorded with the settle itself.
 */
export const SIDE_ANSWER_OUTCOME_ACTIVITY_KIND = "side-answer.outcome";

/**
 * How much of the room one agent's own conversation has been told, so its
 * next catch-up note starts where the last one ended. It belongs to a
 * durable conversation: a new native conversation starts over, and a side
 * answer's disposable fork never moves it.
 */
export const OrchestrationRoomContextCursor = Schema.Struct({
  /** The native conversation it was delivered to. */
  conversationId: Schema.NullOr(TrimmedNonEmptyString),
  /** Room messages up to this event sequence have been delivered. */
  throughSequence: NonNegativeInt,
  /** Messages delivered while still streaming, owed again with final text. */
  partialMessageIds: Schema.Array(MessageId),
  /**
   * Messages at or before `throughSequence` that were not yet eligible when
   * this cursor was recorded (still queued or streaming without text yet), so
   * they are delivered once eligible instead of permanently skipped.
   */
  pendingMessageIds: Schema.optional(Schema.Array(MessageId)),
});
export type OrchestrationRoomContextCursor = typeof OrchestrationRoomContextCursor.Type;

/**
 * Where a thread's `effectiveCwd` came from. See OrchestrationThread.
 * `subagent` is legacy: servers before Oct 2026 inferred a checkout from an
 * isolated subagent. Current servers never write it and read it as no move;
 * it stays here so data from those servers still decodes.
 */
export const ThreadEffectiveCwdSource = Schema.Literals(["session", "subagent", "selection"]);
export type ThreadEffectiveCwdSource = typeof ThreadEffectiveCwdSource.Type;

export const OrchestrationThread = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /**
   * The provider session's observed working directory when it differs from
   * the configured checkout (worktreePath ?? project workspace root) — e.g.
   * the agent entered a git worktree mid-session. Null while the session
   * works where the thread was configured to.
   */
  effectiveCwd: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Why the effective-cwd state is authoritative. `session` means the provider
   * reported the divergent cwd; `selection` is a temporary marker that the user
   * chose the configured checkout while prior work was still active. That
   * marker has a null `effectiveCwd`, so configured and observed cwd remain
   * distinct. `subagent` is legacy (see ThreadEffectiveCwdSource). Clients do
   * not need to read it.
   */
  effectiveCwdSource: Schema.optional(Schema.NullOr(ThreadEffectiveCwdSource)),
  goal: Schema.NullOr(OrchestrationThreadGoal).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Times the thread's agents set themselves to come back. Absent: none. */
  checkBacks: Schema.optional(Schema.Array(OrchestrationCheckBack)),
  voiceActive: Schema.optional(Schema.Boolean),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  pinnedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** See OrchestrationThreadShell.pullRequestAutoFix. */
  pullRequestAutoFix: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** See OrchestrationThreadShell.pullRequestAutoMerge. */
  pullRequestAutoMerge: Schema.NullOr(PullRequestMergeMethod).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** See OrchestrationThreadShell.linkedPullRequests. */
  linkedPullRequests: Schema.Array(OrchestrationThreadLinkedPullRequest).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** See OrchestrationThreadShell.dismissedPullRequests. */
  dismissedPullRequests: Schema.optional(Schema.Array(PositiveInt)),
  /** See OrchestrationThreadShell.participants. */
  participants: Schema.Array(OrchestrationThreadParticipant).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** See OrchestrationThreadShell.sideTurn. */
  sideTurn: Schema.optional(Schema.NullOr(OrchestrationSideTurn)),
  /** See OrchestrationThreadShell.sideTurns. */
  sideTurns: Schema.optional(Schema.Array(OrchestrationSideTurn)),
  /** See OrchestrationThreadShell.agentRole. */
  agentRole: Schema.optional(RoomAgentRole),
  /** See OrchestrationThreadShell.mainParticipantId. */
  mainParticipantId: Schema.optional(ThreadParticipantId),
  /** Room tools: open agent requests and the Stop hold. */
  agentRequests: OrchestrationAgentRequestState.pipe(
    Schema.withDecodingDefault(Effect.succeed(EMPTY_AGENT_REQUEST_STATE)),
  ),
  /** See OrchestrationThreadShell.parentThreadId. */
  parentThreadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** See OrchestrationThreadShell.parentTurnId. */
  parentTurnId: Schema.NullOr(TurnId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** See OrchestrationThreadShell.attachedToParent. */
  attachedToParent: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** See OrchestrationThreadShell.stopsWithParent. */
  stopsWithParent: Schema.optional(Schema.Literal(true)),
  /** See OrchestrationThreadShell.placedUnderThreadId. */
  placedUnderThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  /** See OrchestrationThreadShell.childOrder. */
  childOrder: Schema.optional(Schema.Array(ThreadId)),
  /**
   * Raised each time this child's answers to its parent are cut off (it was
   * separated, put back, or stopped), so an answer delivered under an earlier
   * epoch is never sent.
   */
  parentAttachmentEpoch: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /** See OrchestrationThreadShell.handedBackTurnId. */
  handedBackAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  handedBackTurnId: Schema.NullOr(TurnId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * When its parent's archive archived it too, so unarchiving the parent
   * brings it back. Its own archive or unarchive clears it.
   */
  archivedWithParentAt: Schema.NullOr(IsoDateTime).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** See OrchestrationThreadShell.remoteOrigin. */
  remoteOrigin: Schema.optional(Schema.NullOr(ThreadRemoteOrigin)),
  /** See OrchestrationThreadShell.adoptedFromLink. */
  adoptedFromLink: Schema.optional(Schema.NullOr(ThreadAdoptedFromLink)),
  /** See OrchestrationThreadShell.scheduledRun. */
  scheduledRun: Schema.optional(Schema.NullOr(ThreadScheduledRun)),
  scheduledAttention: Schema.optional(ScheduledAttention),
  /** See OrchestrationThreadShell.worktreeOrigin. */
  worktreeOrigin: Schema.optional(Schema.NullOr(ThreadWorktreeOrigin)),
  /** See OrchestrationThreadShell.outsideOrigin. */
  outsideOrigin: Schema.optional(Schema.NullOr(OutsideAgentRef)),
  /** See OrchestrationThreadShell.outsideWork. */
  outsideWork: Schema.optional(Schema.Array(OrchestrationOutsideWork)),
  /** See OrchestrationThreadShell.move. */
  move: Schema.optional(Schema.NullOr(OrchestrationThreadMove)),
  /** See OrchestrationThreadShell.pendingMove. */
  pendingMove: Schema.optional(Schema.NullOr(ThreadPendingMove)),
  /** See OrchestrationThreadShell.movedFrom. */
  movedFrom: Schema.optional(Schema.NullOr(ThreadMovedFrom)),
  /** See OrchestrationThreadShell.lastMoveOutcome. */
  lastMoveOutcome: Schema.optional(Schema.NullOr(ThreadMoveOutcome)),
  /**
   * A move that didn't happen owes the thread what its stop took
   * (ThreadMoveRestore); cleared once the server put it back. Absent or null:
   * nothing owed.
   */
  moveRestoreOwed: Schema.optional(Schema.NullOr(ThreadMoveRestore)),
  /**
   * Moved here: the next turn's agent hasn't been given the conversation yet.
   * Its first send carries a seed built from the imported transcript; the
   * flag clears once the provider took that turn.
   */
  historySeedOwed: Schema.optional(Schema.Boolean),
  /**
   * The message whose send gave a moved thread's agent the conversation. A
   * revert that takes that message away owes the conversation again.
   */
  historySeedMessageId: Schema.optional(MessageId),
  /**
   * Moved here with its agent's own session (ThreadNativeSession). While
   * `carried`, `historySeedOwed` stays set but no seed is sent: the carried
   * session holds the conversation, and only a turn that succeeds on it
   * clears the debt (`resumed`). One that can't be used pays it (`fell_back`).
   */
  nativeSession: Schema.optional(ThreadNativeSession),
  /** Child threads this thread started: open requests and notes. */
  childRequests: OrchestrationChildRequestState.pipe(
    Schema.withDecodingDefault(Effect.succeed(EMPTY_CHILD_REQUEST_STATE)),
  ),
  /**
   * Per agent (`primary` or a participant id), what its conversation has been
   * told. Absent: nothing yet.
   */
  roomContext: Schema.optional(Schema.Record(Schema.String, OrchestrationRoomContextCursor)),
  /**
   * Per agent (`primary` or a participant id), the model its last turn was
   * sent with, options included, recorded as the turn is asked for: what the
   * reactor sends and what the turn's messages are stamped with (see
   * OrchestrationMessage.agentModels). Absent: nothing recorded yet.
   */
  sentModels: Schema.optional(Schema.Record(Schema.String, ModelSelection)),
  /** See OrchestrationThreadShell.doneOverride. */
  doneOverride: Schema.NullOr(OrchestrationThreadDoneOverride).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** See OrchestrationThreadShell.lastSeenAt. */
  lastSeenAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  deletedAt: Schema.NullOr(IsoDateTime),
  messages: Schema.Array(OrchestrationMessage),
  proposedPlans: Schema.Array(OrchestrationProposedPlan).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** See OrchestrationAgentPage. */
  pages: Schema.Array(OrchestrationAgentPage).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** See OrchestrationCommandRequest. */
  commandRequests: Schema.Array(OrchestrationCommandRequest).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** See OrchestrationCommandRun. */
  commandRuns: Schema.Array(OrchestrationCommandRun).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Project verification check state and recent runs for this thread. */
  verification: Schema.optional(Schema.NullOr(OrchestrationThreadVerificationState)),
  peerMessages: Schema.optional(PeerMessageState),
  /** Settings changes its agents asked for: see OrchestrationSettingsChangeRequest. */
  settingsRequests: Schema.Array(OrchestrationSettingsChangeRequest).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Keys its agents asked the user for: see OrchestrationSecretRequest. */
  secretRequests: Schema.Array(OrchestrationSecretRequest).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  activities: Schema.Array(OrchestrationThreadActivity),
  subagents: Schema.Array(OrchestrationSubagent).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Workflow runs the thread's agents started. See OrchestrationWorkflowRun. */
  workflowRuns: Schema.Array(OrchestrationWorkflowRun).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  checkpoints: Schema.Array(OrchestrationCheckpointSummary),
  session: Schema.NullOr(OrchestrationSession),
  /** See OrchestrationThreadShell.diffStatBaselineTurnCount. */
  diffStatBaselineTurnCount: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /** See OrchestrationThreadShell.queuedFollowUps. */
  queuedFollowUps: Schema.Array(OrchestrationQueuedFollowUp).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type OrchestrationThread = typeof OrchestrationThread.Type;

export const OrchestrationReadModel = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProject),
  threads: Schema.Array(OrchestrationThread),
  updatedAt: IsoDateTime,
});
export type OrchestrationReadModel = typeof OrchestrationReadModel.Type;

export const OrchestrationProjectShell = Schema.Struct({
  id: ProjectId,
  kind: ProjectKind.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_KIND))),
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  /** This project's threads send no phone alerts. Absent means they do. */
  phoneAlertsMuted: Schema.optional(Schema.Boolean),
  /** Absent or empty: worktrees get only their first port, `THREADLINES_WORKTREE_PORT`. */
  worktreeVariables: Schema.optional(WorktreeVariables),
  /**
   * The project's lead chat. Absent or null: none.
   * Read it through `projectLeadThreadId` (@threadlines/shared/projectLead),
   * which treats a pointer at an archived or missing thread as none.
   */
  leadThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type OrchestrationProjectShell = typeof OrchestrationProjectShell.Type;

export const OrchestrationThreadShell = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /** See OrchestrationThread.effectiveCwd. */
  effectiveCwd: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** See OrchestrationThread.effectiveCwdSource. */
  effectiveCwdSource: Schema.optional(Schema.NullOr(ThreadEffectiveCwdSource)),
  goal: Schema.NullOr(OrchestrationThreadGoal).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Times the thread's agents set themselves to come back. Absent: none. */
  checkBacks: Schema.optional(Schema.Array(OrchestrationCheckBack)),
  voiceActive: Schema.optional(Schema.Boolean),
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  pinnedAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * While true, the server watches the pull request on the branch this
   * thread's checkout is on and starts a turn asking the agent to fix a check
   * that has just failed or a review comment that has just arrived. It only
   * runs while the server does, so a closed desktop app watches nothing.
   *
   * Clients now set the switch on one pull request, in `linkedPullRequests`,
   * since the checkout can move to another branch; this one still holds what
   * a thread turned on before that, and is turned off along with it.
   */
  pullRequestAutoFix: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * How the server merges the pull request on the branch this thread's
   * checkout is on once its checks pass, or null while the thread has not
   * asked. This stands in for a host that cannot arm the merge itself (GitHub
   * with auto-merge off, or with no required checks), and like the auto-fix
   * watch it only runs while the server does. Held the way
   * `pullRequestAutoFix` is.
   */
  pullRequestAutoMerge: Schema.NullOr(PullRequestMergeMethod).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * The thread's pull requests held by number, in the order they were found:
   * the ones its agent opened on other branches and linked, and any other it
   * has set a switch on. Each holds its own "Fix failing checks" and "Merge
   * when checks pass".
   */
  linkedPullRequests: Schema.Array(OrchestrationThreadLinkedPullRequest).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * Numbers of the pull requests whose row the user closed above the composer,
   * the thread's own or a linked one. The pull request stays the thread's: its
   * tag, its tab and links to it are untouched. Absent: none.
   */
  dismissedPullRequests: Schema.optional(Schema.Array(PositiveInt)),
  /**
   * Agents added to this thread next to its own agent. Empty for an ordinary
   * thread; one or more makes the thread a room.
   */
  participants: Schema.Array(OrchestrationThreadParticipant).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * In a room, the side answers in progress, oldest first: up to
   * MAX_LIVE_SIDE_TURNS, one per agent. They count as live work everywhere
   * the app counts work, next to the session. Absent: an older server, whose
   * one side answer is `sideTurn`. Read both through `liveSideTurns`
   * (`@threadlines/shared/threadParticipants`).
   */
  sideTurns: Schema.optional(Schema.Array(OrchestrationSideTurn)),
  /**
   * The first of `sideTurns`, or null, for clients older than `sideTurns`:
   * they see one side answer at a time.
   */
  sideTurn: Schema.optional(Schema.NullOr(OrchestrationSideTurn)),
  /** In a room, the user's name for the thread's own agent (RoomAgentRole). */
  agentRole: Schema.optional(RoomAgentRole),
  /**
   * In a room, an added agent promoted to be the room's main agent. Absent:
   * the thread's own agent (`null`) is main.
   */
  mainParticipantId: Schema.optional(ThreadParticipantId),
  /**
   * Child threads: the thread whose agent started this one. Set once, kept
   * after the child is separated ("Started by" stays true). Null: none.
   */
  parentThreadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * The parent's turn whose agent started it, so the parent's chat can show
   * its threads where they were started. Null: none.
   */
  parentTurnId: Schema.NullOr(TurnId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * Part of its parent's family: the sidebar nests it under the parent and
   * the answers to the parent's requests go back to it. False once separated.
   */
  attachedToParent: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Started without report back (`thread_start` with `reportBack: false`),
   * and not yet the user's: it is under its parent's Stop though it was never
   * attached (docs/design/agent-autonomy-no-limits.md, "Stop"). Cleared for
   * good by the first message a person writes in it, or by putting it back
   * under its parent. Absent: the user's own (and every such thread started
   * before it was kept).
   */
  stopsWithParent: Schema.optional(Schema.Literal(true)),
  /**
   * The thread the user put this one under in the sidebar, whatever project
   * either is in. It only says where the row sits: unlike `parentThreadId`
   * and `attachedToParent`, it gives that thread's agent no say over this one,
   * and archiving, deleting or stopping that thread leaves this one alone
   * (@threadlines/shared/threadPlacement). It is kept while that thread is
   * archived, and counts again once it is back. Null or absent: not put
   * under any.
   */
  placedUnderThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  /**
   * The order the user gave the threads under this one, the ones its agent
   * started and the ones put there alike. A thread missing here comes after
   * the named ones, oldest first; an id that is under this thread no longer is
   * skipped. Absent: oldest first throughout.
   */
  childOrder: Schema.optional(Schema.Array(ThreadId)),
  /**
   * The turn whose answer last went back to the parent, and when: as a report,
   * as a late reply its agent was told of at its next turn, or a turn the
   * parent's agent cut off with thread_stop. The parent's agent has that
   * turn, so that exact completion may be filed without the user opening it
   * (the "wrap up finished child threads" setting). Like `doneOverride`, it
   * does not move `updatedAt`.
   */
  handedBackAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  handedBackTurnId: Schema.NullOr(TurnId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /**
   * On a parent: requests whose answers are still owed (started, queued,
   * running or finishing background work). Drives "Waiting · 3 threads".
   */
  awaitedChildThreadCount: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /** On a parent: threads its agent asked to start are waiting for the user's yes. */
  pendingChildApproval: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** A settings change its agent asked for is on its card, or being made. */
  pendingSettingsChange: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  pendingPeerMessage: Schema.optional(Schema.Boolean),
  /** A key its agent asked for is on its card, or being saved. */
  pendingSecretRequest: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Started by an agent on a linked computer (ThreadRemoteOrigin): "Started
   * by <thread> on <computer>". Absent or null: started here.
   */
  remoteOrigin: Schema.optional(Schema.NullOr(ThreadRemoteOrigin)),
  /**
   * Started over a link, then taken back as a child here by the thread that
   * started it, when that thread moved here (ThreadAdoptedFromLink). Absent
   * or null: neither.
   */
  adoptedFromLink: Schema.optional(Schema.NullOr(ThreadAdoptedFromLink)),
  /** Moving, or moved, to a linked computer: see OrchestrationThreadMove. Absent or null: neither. */
  move: Schema.optional(Schema.NullOr(OrchestrationThreadMove)),
  /** A move waiting for the thread to be free: see ThreadPendingMove. Absent or null: none. */
  pendingMove: Schema.optional(Schema.NullOr(ThreadPendingMove)),
  /** Moved here from another computer: see ThreadMovedFrom. Absent or null: started here. */
  movedFrom: Schema.optional(Schema.NullOr(ThreadMovedFrom)),
  /** How its last move went: see ThreadMoveOutcome. Absent or null: it never tried to move. */
  lastMoveOutcome: Schema.optional(Schema.NullOr(ThreadMoveOutcome)),
  /**
   * Started by a scheduled task's run (ThreadScheduledRun): "Scheduled ·
   * <task>". Absent or null: not a run thread.
   */
  scheduledRun: Schema.optional(Schema.NullOr(ThreadScheduledRun)),
  scheduledAttention: Schema.optional(ScheduledAttention),
  /**
   * Its worktree is another thread's (ThreadWorktreeOrigin): it works there
   * without owning it. Absent or null: its own, or the project folder.
   */
  worktreeOrigin: Schema.optional(Schema.NullOr(ThreadWorktreeOrigin)),
  /**
   * Started by an outside agent (OutsideAgentRef): labelled with its name.
   * Absent or null: started in Threadlines.
   */
  outsideOrigin: Schema.optional(Schema.NullOr(OutsideAgentRef)),
  /**
   * The agents outside text reached whose tools are limited: see
   * OrchestrationOutsideWork. Absent or empty: none.
   */
  outsideWork: Schema.optional(Schema.Array(OrchestrationOutsideWork)),
  /**
   * On a parent: its children on linked computers with their last known
   * status (OrchestrationChildRequestState.remoteChildren), so its family
   * shows them even where the app can't reach that computer. Absent: none.
   */
  remoteChildren: Schema.optional(Schema.Array(FamilyRemoteChild)),
  /** On a parent: starts asked of linked computers with no thread there yet. Absent: none. */
  remoteChildStarts: Schema.optional(Schema.Array(RemoteChildStart)),
  /** On a parent: children started here still at work or being set up. Absent: none. */
  localChildStarts: Schema.optional(Schema.Array(LocalChildStart)),
  /**
   * The user's last explicit Mark done / Reopen for this thread, or null if
   * they never gave one. Deliberately does not move `updatedAt`: the inbox
   * weighs this stamp against real work activity, so filing a thread must not
   * count as activity.
   */
  doneOverride: Schema.NullOr(OrchestrationThreadDoneOverride).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * When the user last saw this thread, last-write-wins across devices. Moves
   * backwards on purpose when a thread is marked unread. Null until the first
   * visit is recorded; also does not move `updatedAt`.
   */
  lastSeenAt: Schema.NullOr(IsoDateTime).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  session: Schema.NullOr(OrchestrationSession),
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasPendingApprovals: Schema.Boolean,
  hasPendingUserInput: Schema.Boolean,
  /** Older servers omit this; clients keep their existing pending-input status. */
  hasBlockingUserInput: Schema.optional(Schema.Boolean),
  hasActionableProposedPlan: Schema.Boolean,
  /**
   * Sum of the turn file summaries this thread has produced since its checkout
   * was last observed clean (see `diffStatBaselineTurnCount`). Null until a
   * counted turn produces one. Turn deltas are summed, so re-editing the same
   * lines across turns overstates the total -- accepted for a sidebar-sized
   * signal.
   */
  cumulativeDiffStat: Schema.NullOr(OrchestrationThreadDiffStat).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Turn count the thread's diff rollup starts *after*: only turns with a
   * greater `checkpointTurnCount` are summed. Advanced when the checkout this
   * thread works in is observed with no uncommitted changes, so committing (or
   * discarding) everything clears the badge instead of accumulating forever.
   * Zero means "count every turn", which is what pre-existing threads decode to.
   */
  diffStatBaselineTurnCount: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  /**
   * Messages waiting for the running turn to finish, oldest first. The server
   * sends the first one as a new turn when a turn completes normally; a turn
   * that was interrupted or failed leaves them waiting, so nothing is sent
   * behind the user's back after they stopped the agent.
   */
  queuedFollowUps: Schema.Array(OrchestrationQueuedFollowUp).pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Active or latest-turn verification status for sidebar display. */
  verificationStatus: Schema.optional(Schema.NullOr(SidebarVerificationStatus)),
  /** True when automatic verification checks are paused for this thread. */
  verificationPaused: Schema.optional(Schema.Boolean),
});
export type OrchestrationThreadShell = typeof OrchestrationThreadShell.Type;

export const OrchestrationShellSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  projects: Schema.Array(OrchestrationProjectShell),
  threads: Schema.Array(OrchestrationThreadShell),
  updatedAt: IsoDateTime,
});
export type OrchestrationShellSnapshot = typeof OrchestrationShellSnapshot.Type;

export const OrchestrationShellStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("project-upserted"),
    sequence: NonNegativeInt,
    project: OrchestrationProjectShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("project-removed"),
    sequence: NonNegativeInt,
    projectId: ProjectId,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-upserted"),
    sequence: NonNegativeInt,
    thread: OrchestrationThreadShell,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread-removed"),
    sequence: NonNegativeInt,
    threadId: ThreadId,
  }),
]);
export type OrchestrationShellStreamEvent = typeof OrchestrationShellStreamEvent.Type;

export const OrchestrationShellStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationShellSnapshot,
  }),
  OrchestrationShellStreamEvent,
]);
export type OrchestrationShellStreamItem = typeof OrchestrationShellStreamItem.Type;

/** Drafts live only on the host. They never enter the thread event log. */
export const ChoiceDraftKey = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
});
export type ChoiceDraftKey = typeof ChoiceDraftKey.Type;

export const ChoiceDraftAnswer = Schema.Struct({
  // Keep the full card text, including whitespace while the user is typing.
  customAnswer: Schema.optionalKey(Schema.String),
  selectedOptionLabels: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(12)),
  ),
  skipped: Schema.optionalKey(Schema.Boolean),
});
export type ChoiceDraftAnswer = typeof ChoiceDraftAnswer.Type;

export const SetChoiceDraftInput = Schema.Struct({
  ...ChoiceDraftKey.fields,
  questionId: TrimmedNonEmptyString,
  answer: ChoiceDraftAnswer,
});
export type SetChoiceDraftInput = typeof SetChoiceDraftInput.Type;

/** Each update replaces one question. Subscribers always receive the whole card. */
export const ChoiceDraftSnapshot = Schema.Struct({
  revision: NonNegativeInt,
  answers: Schema.Record(Schema.String, ChoiceDraftAnswer),
});
export type ChoiceDraftSnapshot = typeof ChoiceDraftSnapshot.Type;

export const OrchestrationSubscribeThreadInput = Schema.Struct({
  threadId: ThreadId,
  /**
   * Last thread-event sequence already applied by the client. The server may
   * resume with a bounded event replay; old or invalid cursors fall back to a
   * fresh detail snapshot.
   */
  fromSequenceExclusive: Schema.optionalKey(NonNegativeInt),
  /**
   * The client restores shared payload values (@threadlines/shared/
   * activityPayloadRefs), so the snapshot may send each repeated large value
   * once. Servers that predate it ignore the field and send activities whole.
   */
  acceptsPayloadRefs: Schema.optionalKey(Schema.Boolean),
  /**
   * The client loads a tool step's pictures by reference (@threadlines/shared/
   * storedPictures). Without it the server puts the bytes back into every step
   * it sends: the snapshot, a replay and live events.
   */
  acceptsStoredPictures: Schema.optionalKey(Schema.Boolean),
  /**
   * The client knows `thread.message-picture-removed`. One without it isn't
   * sent the event, which it could not decode, and shows the picture until it
   * next loads the thread.
   */
  acceptsPictureRemovals: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSubscribeThreadInput = typeof OrchestrationSubscribeThreadInput.Type;

export const OrchestrationThreadDetailSnapshot = Schema.Struct({
  snapshotSequence: NonNegativeInt,
  thread: OrchestrationThread,
  /**
   * Set only when the activities carry shared payload values the client must
   * restore (@threadlines/shared/activityPayloadRefs); see
   * OrchestrationSubscribeThreadInput.acceptsPayloadRefs.
   */
  sharedPayloadValues: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestrationThreadDetailSnapshot = typeof OrchestrationThreadDetailSnapshot.Type;

export const ProjectCreateCommand = Schema.Struct({
  type: Schema.Literal("project.create"),
  commandId: CommandId,
  projectId: ProjectId,
  kind: Schema.optional(ProjectKind),
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  createWorkspaceRootIfMissing: Schema.optional(Schema.Boolean),
  initializeGit: Schema.optional(Schema.Boolean),
  vcsKind: Schema.optional(Schema.Literals(["git", "jj"])),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  createdAt: IsoDateTime,
});

const ProjectMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("project.meta.update"),
  commandId: CommandId,
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  phoneAlertsMuted: Schema.optional(Schema.Boolean),
  /** Absent or empty: worktrees get only their first port, `THREADLINES_WORKTREE_PORT`. */
  worktreeVariables: Schema.optional(WorktreeVariables),
});

/**
 * Make a thread the project's lead chat, or (null) stop having one. A command
 * of its own rather than part of `project.meta.update`: it checks the thread
 * and replaces any other lead in the same decision.
 */
const ProjectLeadSetCommand = Schema.Struct({
  type: Schema.Literal("project.lead.set"),
  commandId: CommandId,
  projectId: ProjectId,
  threadId: Schema.NullOr(ThreadId),
});

const ProjectDeleteCommand = Schema.Struct({
  type: Schema.Literal("project.delete"),
  commandId: CommandId,
  projectId: ProjectId,
  force: Schema.optional(Schema.Boolean),
});

/**
 * An agent a new thread starts with besides its own: a thread set up as a
 * room before its first message.
 */
export const ThreadCreateParticipant = Schema.Struct({
  id: ThreadParticipantId,
  handle: TrimmedNonEmptyString,
  role: Schema.optional(RoomAgentRole),
  modelSelection: ModelSelection,
});
export type ThreadCreateParticipant = typeof ThreadCreateParticipant.Type;

/**
 * The room a new thread starts as, created with the thread in one step so a
 * failure can never leave half of it: its added agents, and the user's name
 * for its own agent.
 */
const ThreadCreateRoomFields = {
  participants: Schema.optional(Schema.Array(ThreadCreateParticipant)),
  agentRole: Schema.optional(RoomAgentRole),
};

/**
 * Child threads: the thread whose agent started the new one, and whether it
 * joins that thread's family. Only the server sets these; client command
 * schemas that spread them are re-checked by the decider.
 */
const ThreadCreateLineageFields = {
  parentThreadId: Schema.optional(ThreadId),
  /** The parent's turn whose agent started it. */
  parentTurnId: Schema.optional(TurnId),
  attachedToParent: Schema.optional(Schema.Boolean),
  /** Started without report back: see OrchestrationThreadShell.stopsWithParent. */
  stopsWithParent: Schema.optional(Schema.Literal(true)),
  /** Started over a computer link: see ThreadRemoteOrigin. Only the link handler sets it. */
  remoteOrigin: Schema.optional(ThreadRemoteOrigin),
  /** Started by a scheduled run: see ThreadScheduledRun. Only the scheduler sets it. */
  scheduledRun: Schema.optional(ThreadScheduledRun),
  /** Started by an outside agent: see OutsideAgentRef. Only `/mcp/connect` sets it. */
  outsideOrigin: Schema.optional(OutsideAgentRef),
  /**
   * Started in a worktree it does not own: see ThreadWorktreeOrigin. `thread`
   * is the server's alone (a child's setup); a client may say `existing`.
   */
  worktreeOrigin: Schema.optional(ThreadWorktreeOrigin),
};
// The normalizer refuses these on commands that arrive from a client.

const ThreadCreateCommand = Schema.Struct({
  type: Schema.Literal("thread.create"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  ...ThreadCreateRoomFields,
  ...ThreadCreateLineageFields,
  createdAt: IsoDateTime,
});

const ClientThreadForkCommand = Schema.Struct({
  type: Schema.Literal("thread.fork"),
  commandId: CommandId,
  threadId: ThreadId,
  sourceThreadId: ThreadId,
  sourceMessageId: MessageId,
  /**
   * Fork into a different project ("Continue in project" for General Chats).
   * When omitted the fork stays in the source thread's project. Cross-project
   * forks are only permitted from `general-chat` projects.
   */
  targetProjectId: Schema.optional(ProjectId),
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  /** Whether the user wrote the fork's instruction. See MessageComposer. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  workspaceMode: ThreadForkWorkspaceMode,
  includeAttachments: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  createdAt: IsoDateTime,
});

const ThreadForkCommand = Schema.Struct({
  type: Schema.Literal("thread.fork"),
  commandId: CommandId,
  threadId: ThreadId,
  sourceThreadId: ThreadId,
  sourceMessageId: MessageId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.optional(Schema.Array(ChatAttachment)),
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  workspaceMode: ThreadForkWorkspaceMode,
  includeAttachments: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See MessageSentFrom (server only: set from the connection's sign-in). */
  sentFrom: Schema.optional(MessageSentFrom),
  createdAt: IsoDateTime,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  forkContext: ThreadForkContextPayload,
  providerContext: Schema.String,
  providerAttachments: Schema.Array(ChatAttachment),
});

const ThreadDeleteCommand = Schema.Struct({
  type: Schema.Literal("thread.delete"),
  commandId: CommandId,
  threadId: ThreadId,
  /**
   * Child threads: also delete the threads in this one's family. Without it
   * they are separated and live on as threads of their own.
   */
  withChildren: Schema.optional(Schema.Boolean),
  /**
   * With `withChildren`: the threads the confirm dialog listed. The server
   * deletes exactly those that are still attached, unarchived threads under
   * this one, and separates any other. Absent (an older client): every
   * attached child, one level.
   */
  alsoDelete: Schema.optional(Schema.Array(ThreadId)),
  /**
   * Archive precondition for bulk cleanup: when set, the server refuses the
   * delete with `archive_changed` if the thread is no longer archived at this
   * exact timestamp.
   */
  expectedArchivedAt: Schema.optional(IsoDateTime),
});

const ThreadArchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.archive"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadUnarchiveCommand = Schema.Struct({
  type: Schema.Literal("thread.unarchive"),
  commandId: CommandId,
  threadId: ThreadId,
});

/** Server only. A room tool may propose an action, never approve one. */
const ThreadActionRequestCommand = Schema.Struct({
  type: Schema.Literal("thread.action.request"),
  commandId: CommandId,
  threadId: ThreadId,
  targetThreadId: ThreadId,
  action: Schema.Literals(["archive", "unarchive", "delete"]),
  callerTurnId: TurnId,
  from: RoomAgentRef,
  createdAt: IsoDateTime,
});

/** An app user's answer. The named target and action must match the saved card. */
const ThreadActionRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.action.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  sourceThreadId: ThreadId,
  activityId: EventId,
  action: Schema.Literals(["archive", "unarchive", "delete", "dismiss"]),
});

const ThreadPinCommand = Schema.Struct({
  type: Schema.Literal("thread.pin"),
  commandId: CommandId,
  threadId: ThreadId,
});

const ThreadUnpinCommand = Schema.Struct({
  type: Schema.Literal("thread.unpin"),
  commandId: CommandId,
  threadId: ThreadId,
});

/**
 * Arm or disarm the server's watches on this thread's pull requests. A switch
 * left out keeps the value it had.
 *
 * With `pullRequestNumber`, the switches are that pull request's (see
 * `linkedPullRequests`). One the thread does not hold by number yet is added
 * from `pullRequestUrl`, which must then name it. Without, they are the
 * thread's own (`OrchestrationThreadShell.pullRequestAutoFix` and
 * `pullRequestAutoMerge`), for whatever pull request its checkout's branch has.
 */
const ThreadPullRequestAutomationSetCommand = Schema.Struct({
  type: Schema.Literal("thread.pull-request-automation.set"),
  commandId: CommandId,
  threadId: ThreadId,
  pullRequestNumber: Schema.optional(PositiveInt),
  pullRequestUrl: Schema.optional(TrimmedNonEmptyString),
  autoFix: Schema.optional(Schema.Boolean),
  autoMerge: Schema.optional(Schema.NullOr(PullRequestMergeMethod)),
});

/**
 * Close a pull request's row above the composer, or bring it back. See
 * `OrchestrationThreadShell.dismissedPullRequests`.
 */
const ThreadPullRequestDismissCommand = Schema.Struct({
  type: Schema.Literal("thread.pull-request.dismiss"),
  commandId: CommandId,
  threadId: ThreadId,
  number: PositiveInt,
  dismissed: Schema.Boolean,
});

/**
 * Record the user's explicit inbox filing for a thread. `at` is the client's
 * stamp and is stored verbatim: the inbox compares it against the thread's
 * activity to decide whether the word still stands, so a server clock would
 * make an override look fresher than the work that preceded it.
 */
const ThreadDoneOverrideSetCommand = Schema.Struct({
  type: Schema.Literal("thread.done-override.set"),
  commandId: CommandId,
  threadId: ThreadId,
  state: ThreadDoneOverrideState,
  at: IsoDateTime,
  /**
   * Server only (a scheduled run with nothing to report): wrap only while
   * the run's turn is still the thread's latest, nothing else runs, starts
   * or waits, and the run's message is still the last one written to the
   * thread; and mark the thread seen as of `at` in the same step. Any newer
   * work leaves the thread as it is.
   */
  whileQuietAfter: Schema.optional(Schema.Struct({ turnId: TurnId, messageId: MessageId })),
  /**
   * Server only (a Wrap up or Reopen sent from the computer whose thread
   * started this one, `peer.thread.wrap`): skipped when the thread holds a
   * word at least as new, and a Wrap up also marks the thread seen as of
   * `at` unless it was seen later, in the same step.
   */
  fromLinkedComputer: Schema.optional(Schema.Boolean),
  /** See ThreadSessionStopCommand.byLink. */
  byLink: Schema.optional(TrimmedNonEmptyString),
  /**
   * Server only (the agent of the thread named here wrapped up a thread it
   * started, `thread_wrap`): a Wrap up only, refused unless the thread is
   * still that thread's attached child with nothing running, waiting on the
   * user or owed to it; and it marks the thread seen as of `at` unless it was
   * seen later, in the same step. Clients can't send it (Normalizer.ts).
   */
  byParentAgent: Schema.optional(ThreadId),
});

/**
 * The user's Wrap up or Reopen for a parent's child on a linked computer,
 * given here (`RemoteChildThread.override`). Recorded on the parent's record
 * of the child at once, then sent on to that computer with the same stamp.
 */
const ThreadRemoteChildDoneOverrideSetCommand = Schema.Struct({
  type: Schema.Literal("thread.remote-child.done-override.set"),
  commandId: CommandId,
  /** The parent. */
  threadId: ThreadId,
  environmentId: EnvironmentId,
  childThreadId: ThreadId,
  state: ThreadDoneOverrideState,
  at: IsoDateTime,
});

/**
 * Record when the user last saw a thread. Last-write-wins; backwards stamps
 * are legal because "mark unread" sets seen to just before the completion it
 * is un-seeing.
 */
const ThreadSeenSetCommand = Schema.Struct({
  type: Schema.Literal("thread.seen.set"),
  commandId: CommandId,
  threadId: ThreadId,
  at: IsoDateTime,
});

/**
 * Add an agent to a thread next to its own agent. The first one makes the
 * thread a room. The id and handle come from the client, like message ids.
 */
const ThreadParticipantAddCommand = Schema.Struct({
  type: Schema.Literal("thread.participant.add"),
  commandId: CommandId,
  threadId: ThreadId,
  participant: Schema.Struct({
    id: ThreadParticipantId,
    handle: TrimmedNonEmptyString,
    modelSelection: ModelSelection,
  }),
  createdAt: IsoDateTime,
});

/**
 * Change a room agent: its name (any agent, the thread's own included) or an
 * added agent's model options, saved as soon as they are picked. The thread's
 * own agent keeps its model options with the thread's settings.
 */
const ThreadParticipantUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.participant.update"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  /** Null clears the name. Absent: unchanged. */
  role: Schema.optional(Schema.NullOr(RoomAgentRole)),
  /** An added agent's options (reasoning and the like). Absent: unchanged. */
  modelOptions: Schema.optional(Schema.Array(ProviderOptionSelection)),
  /**
   * An added agent's new model, options included. Refused while that agent
   * is working or answering. Absent: unchanged.
   */
  modelSelection: Schema.optional(ModelSelection),
  /**
   * With a model change: the agent's name for its new model ("GPT-6 Sol 2"),
   * unique in the room like an added agent's. Absent: unchanged.
   */
  handle: Schema.optional(TrimmedNonEmptyString),
  /** Make this agent the room's main agent. Absent: unchanged. */
  makeMain: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});

export const RoomQueueDecision = Schema.Struct({
  messageIds: Schema.Array(MessageId),
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("cancel") }),
    Schema.Struct({
      type: Schema.Literal("redirect"),
      participantId: Schema.NullOr(ThreadParticipantId),
    }),
  ]),
});
export type RoomQueueDecision = typeof RoomQueueDecision.Type;

/** Take an added agent out of a thread. Its provider session is stopped. */
const ThreadParticipantRemoveCommand = Schema.Struct({
  type: Schema.Literal("thread.participant.remove"),
  commandId: CommandId,
  threadId: ThreadId,
  participantId: ThreadParticipantId,
  queue: Schema.optional(RoomQueueDecision),
  createdAt: IsoDateTime,
});

const ThreadMetaUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.meta.update"),
  commandId: CommandId,
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  /** The message the pick went out with. If it moved to a backup, the thread keeps the backup. */
  sentWith: Schema.optional(MessageId),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

/**
 * Select the checkout a thread should show and use for its next safe turn.
 * Kept separate from generic metadata updates so provider-driven branch/title
 * bookkeeping cannot accidentally override an explicit user selection.
 */
const ThreadCheckoutSelectCommand = Schema.Struct({
  type: Schema.Literal("thread.checkout.select"),
  commandId: CommandId,
  threadId: ThreadId,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /**
   * The worktree was made outside Threadlines (ThreadWorktreeOrigin
   * `existing`): the thread works there as a guest. Ignored for the project
   * folder, and by a server older than worktree pickup.
   */
  existingWorktree: Schema.optional(Schema.Boolean),
});

const ThreadRuntimeModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.runtime-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  createdAt: IsoDateTime,
});

const ThreadInteractionModeSetCommand = Schema.Struct({
  type: Schema.Literal("thread.interaction-mode.set"),
  commandId: CommandId,
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode,
  createdAt: IsoDateTime,
});

export const ThreadBootstrapCreateThread = Schema.Struct({
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  ...ThreadCreateRoomFields,
  ...ThreadCreateLineageFields,
  createdAt: IsoDateTime,
});
export type ThreadBootstrapCreateThread = typeof ThreadBootstrapCreateThread.Type;

const ThreadStartBootstrapPrepareWorktree = Schema.Struct({
  projectCwd: TrimmedNonEmptyString,
  baseBranch: TrimmedNonEmptyString,
  /**
   * The placeholder branch an older server names the worktree with. This
   * one names it from the command id instead, so a retry finds the worktree
   * an interrupted run made and no other setup can touch it.
   */
  branch: Schema.optional(TrimmedNonEmptyString),
});

/**
 * What a draft's first work brings: the thread to make, the worktree to cut
 * for it and whether to run the setup script there. The server makes them
 * before the work starts, in one decision with it (ThreadBootstrap), so
 * nothing runs in the project folder while the worktree is cut. A first send
 * and a goal set on a draft both carry it.
 */
const ThreadStartBootstrap = Schema.Struct({
  createThread: Schema.optional(ThreadBootstrapCreateThread),
  prepareWorktree: Schema.optional(ThreadStartBootstrapPrepareWorktree),
  runSetupScript: Schema.optional(Schema.Boolean),
});

export type ThreadStartBootstrap = typeof ThreadStartBootstrap.Type;

/**
 * The turn a server restart cut off, as its record names it. A parent's
 * request that turn was answering moves onto the turn that continues it, and
 * the report it owed is owed by that one instead.
 */
export const RestartedTurn = Schema.Struct({
  /** Null: the provider had not taken it yet. */
  turnId: Schema.NullOr(TurnId),
  /** The message its record says it was started with; null when none is recorded. */
  messageId: Schema.NullOr(MessageId),
});
export type RestartedTurn = typeof RestartedTurn.Type;

/** Where the user picked a new provider. A saved draft alone cannot authorize a handoff. */
const ModelHandoffSource = Schema.Struct({
  instanceId: ProviderInstanceId,
  turnId: Schema.NullOr(TurnId),
});
export type ModelHandoffSource = typeof ModelHandoffSource.Type;

export const ThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment),
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  modelSelection: Schema.optional(ModelSelection),
  /** The account shown when the user chose a different login in the limit notice. */
  limitSwitchFrom: Schema.optionalKey(ProviderInstanceId),
  /** The agent this turn is for, in a room. Null or absent: the thread's own agent. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  bootstrap: Schema.optional(ThreadStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  /**
   * Child threads: the message is the parent's request (server only; the
   * client turn-start schema has no such field). See ThreadMessageOrigin.
   */
  fromThread: Schema.optional(ThreadMessageOrigin),
  /** Only on the direct composer send that carries the user's choice. */
  handoffFrom: Schema.optional(ModelHandoffSource),
  /** Server only. See MessageAccessFields. */
  ...MessageAccessFields,
  /**
   * An outside agent's turn (server only, set by `/mcp/connect`). The decider
   * refuses it when the thread's access is above `maxRuntimeMode`.
   */
  fromOutside: Schema.optional(OutsideTurnOrigin),
  /**
   * Server only: this turn carries the answer to the open question
   * `answering` (a `responseMode: "message"` question), so the decider's
   * busy rule passes over that one question.
   */
  answering: Schema.optional(ApprovalRequestId),
  /**
   * Server only: this outside turn sends a message that waited in the queue
   * (OrchestrationQueuedFollowUp.fromOutside). The queue sends it only once
   * the turn before it ended, so that turn's record still reading running
   * (its checkpoint not yet taken) doesn't make it wait; a live session does.
   */
  fromOutsideQueue: Schema.optional(Schema.Literal(true)),
  /** See MessageComposer (server only: set from the client route). */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See MessageSentFrom (server only: set from the connection's sign-in). */
  sentFrom: Schema.optional(MessageSentFrom),
  /** Server only: see OrchestrationQueuedFollowUp.mayRaiseAccess. */
  mayRaiseAccess: Schema.optional(Schema.Literal(false)),
  /** See MessageTrigger. A client can only name `accountSwitch`. */
  trigger: Schema.optional(MessageTrigger),
  /** Server only. The turn consumes this watch in the same transaction as its message. */
  pullRequestWatchId: Schema.optional(TrimmedNonEmptyString),
  /** Server only. An auto-fix turn also answers a watch for the same failure. */
  pullRequestFailure: Schema.optional(
    Schema.Struct({
      number: PositiveInt,
      headSha: TrimmedNonEmptyString,
      checks: Schema.Boolean,
      required: Schema.Boolean,
      queueExitId: Schema.NullOr(Schema.String),
    }),
  ),
  /** Server only, with the `serverRestart` trigger: the turn this one picks back up. */
  continuesTurn: Schema.optional(RestartedTurn),
  /** Server only: a scheduled or event task's run sent it (see ThreadTurnStartRequestedPayload). */
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  createdAt: IsoDateTime,
});

/**
 * A message sent while `turnId` runs. `steer` (the default) adds it to that
 * turn; `queue` holds it for the next one. A steer that finds the turn already
 * over is queued instead, so it is sent as the next turn rather than lost. The
 * settings are what a queued message's turn runs with; the thread's own
 * settings fill in any that are missing.
 */
export const ThreadFollowUpSubmitCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.submit"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment),
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  delivery: Schema.optional(FollowUpDelivery),
  modelSelection: Schema.optional(ModelSelection),
  /** Server only: see OrchestrationQueuedFollowUp.automaticSwitchFromModel. */
  automaticSwitchFromModel: Schema.optionalKey(ModelSelection),
  /**
   * In a room, the agent the message is for. A message for an agent that is
   * not the one working can not steer; it waits in the queue for it.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  /** See MessageComposer (server only: set from the client route). */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See MessageSentFrom (server only: set from the connection's sign-in). */
  sentFrom: Schema.optional(MessageSentFrom),
  /** Server only: see OrchestrationQueuedFollowUp. */
  mayRaiseAccess: Schema.optional(Schema.Literal(false)),
  /** Server only: a scheduled task's run (see OrchestrationQueuedFollowUp). */
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /**
   * Server only: an outside agent's message for a thread at work, always
   * queued, never steered (see OrchestrationQueuedFollowUp.fromOutside).
   */
  fromOutside: Schema.optional(OutsideTurnOrigin),
  /**
   * Server only: a steer that could not reach its turn, queued for the next
   * one. The user already sent it, so it is not their newest word on the
   * thread (a question asked since stays open).
   */
  requeued: Schema.optional(Schema.Literal(true)),
  /** Server only: the original host receipt when a steer goes back into the queue. */
  requeuedIngestedAt: Schema.optional(IsoDateTime),
  createdAt: IsoDateTime,
});

/** Take a message out of the thread's queue before it is sent. */
const ThreadFollowUpUnqueueCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.unqueue"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

/**
 * Send a queued message immediately: steers it into the running turn of the
 * agent it is for, or starts its turn right away when nothing is running. For
 * the user's own messages, and another thread's (`isSteerableThreadMessage`).
 */
const ThreadFollowUpSendNowCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.send-now"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

const ClientThreadTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.start"),
  commandId: CommandId,
  threadId: ThreadId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(UploadChatAttachment),
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  modelSelection: Schema.optional(ModelSelection),
  limitSwitchFrom: Schema.optionalKey(ProviderInstanceId),
  handoffFrom: Schema.optional(ModelHandoffSource),
  /** The agent this turn is for, in a room. Null or absent: the thread's own agent. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  bootstrap: Schema.optional(ThreadStartBootstrap),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  /** Whether the user wrote these words. See MessageComposer. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** Sent from the usage limit notice's account or agent button. See MessageTrigger. */
  trigger: Schema.optional(Schema.Literal("accountSwitch")),
  createdAt: IsoDateTime,
});

const ClientThreadFollowUpSubmitCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.submit"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(UploadChatAttachment),
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  delivery: Schema.optional(FollowUpDelivery),
  modelSelection: Schema.optional(ModelSelection),
  /**
   * In a room, the agent the message is for. A message for an agent that is
   * not the one working can not steer; it waits in the queue for it.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  /** Whether the user wrote these words. See MessageComposer. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  createdAt: IsoDateTime,
});

const ClientThreadTurnInterruptCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.interrupt"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

const ThreadTurnInterruptCommand = Schema.Struct({
  ...ClientThreadTurnInterruptCommand.fields,
  /**
   * An outside agent's Stop (server only, set by `/mcp/connect`): refused,
   * like its turns, when the thread's access is above `maxRuntimeMode`.
   */
  fromOutside: Schema.optional(OutsideTurnOrigin),
});

/**
 * Ask a room agent something while another agent holds the thread. It
 * answers read-only, in its own locked-down runtime (a side answer).
 */
const ClientThreadSideTurnStartCommand = Schema.Struct({
  type: Schema.Literal("thread.side-turn.start"),
  commandId: CommandId,
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  /** The agent to ask. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  /** Reasoning or other options picked for this agent and not sent yet. */
  modelSelection: Schema.optional(ModelSelection),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  createdAt: IsoDateTime,
});

const ThreadSideTurnStartCommand = Schema.Struct({
  ...ClientThreadSideTurnStartCommand.fields,
  /** Only the server can supply a captured review. */
  reviewInput: Schema.optional(RoomReviewInput),
  /** See MessageSentFrom (server only: set from the connection's sign-in). */
  sentFrom: Schema.optional(MessageSentFrom),
});

const ClientRoomReviewStartCommand = Schema.Struct({
  type: Schema.Literal("thread.review.start"),
  commandId: CommandId,
  threadId: ThreadId,
  request: TrimmedNonEmptyString,
  /** Omit for uncommitted changes. */
  base: Schema.optional(TrimmedNonEmptyString),
  reviewers: Schema.Array(
    Schema.Struct({
      participantId: Schema.NullOr(ThreadParticipantId),
      modelSelection: ModelSelection,
      sideTurnId: SideTurnId,
      messageId: MessageId,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_LIVE_SIDE_TURNS)),
  createdAt: IsoDateTime,
});

const RoomReviewStartCommand = Schema.Struct({
  ...ClientRoomReviewStartCommand.fields,
  checkoutCwd: TrimmedNonEmptyString,
  reviewInput: RoomReviewInput,
  sentFrom: Schema.optional(MessageSentFrom),
});

/** Stop a side answer. A side answer that is no longer running is left alone. */
const ThreadSideTurnInterruptCommand = Schema.Struct({
  type: Schema.Literal("thread.side-turn.interrupt"),
  commandId: CommandId,
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  createdAt: IsoDateTime,
});

const ThreadRealtimeStartCommand = Schema.Struct({
  type: Schema.Literal("thread.realtime.start"),
  commandId: CommandId,
  threadId: ThreadId,
  outputModality: Schema.optional(Schema.Literals(["audio", "text"])),
  createdAt: IsoDateTime,
});

const ThreadRealtimeStopCommand = Schema.Struct({
  type: Schema.Literal("thread.realtime.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

/**
 * Stops one background task (a background agent, workflow or command) the
 * thread's agent started, leaving the session and its other tasks running.
 * Only offered for tasks the driver marked stoppable (`task.started`
 * payload `stoppable`).
 */
const ThreadBackgroundTaskStopCommand = Schema.Struct({
  type: Schema.Literal("thread.background-task.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  taskId: RuntimeTaskId,
  createdAt: IsoDateTime,
});

/**
 * Cancels an agent's check-backs. Nothing removes one schedule from a live
 * runtime, so this stops that one agent's runtime (never the room's other
 * agents); `stopBackgroundWork` says the user agreed to stop its running
 * background work too, and without it the server refuses when there is some.
 */
const ThreadCheckBackCancelCommand = Schema.Struct({
  type: Schema.Literal("thread.check-back.cancel"),
  commandId: CommandId,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  stopBackgroundWork: Schema.Boolean,
  createdAt: IsoDateTime,
});

const retryAccountFields = { instanceId: ProviderInstanceId, model: TrimmedNonEmptyString };

/** A same-model account picked for Retry, with the failure or stopped message it is for. */
export const RetryAccountPick = Schema.Union([
  Schema.Struct({ ...retryAccountFields, lastErrorAt: IsoDateTime }),
  // Stop usually leaves no error to name.
  Schema.Struct({ ...retryAccountFields, stoppedMessageId: MessageId }),
]);
export type RetryAccountPick = typeof RetryAccountPick.Type;

/** Re-requests the thread's last user message after a failed or stopped turn. The
 *  server recovers the message from the thread's history, so the client
 *  never rebuilds text or attachments. */
const ThreadTurnRetryCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.retry"),
  commandId: CommandId,
  threadId: ThreadId,
  /** The server keeps the sent options. */
  retryAccount: Schema.optionalKey(RetryAccountPick),
  /** The model the message box shows. The retry runs on it, on the account the
   *  message last went to. One on another account changes nothing. */
  retryModel: Schema.optionalKey(ModelSelection),
  createdAt: IsoDateTime,
});

const ThreadContextCompactRequestCommand = Schema.Struct({
  type: Schema.Literal("thread.context-compact.request"),
  commandId: CommandId,
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

const ThreadApprovalRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.approval.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

const ClientThreadUserInputRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.user-input.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  /** The questions the user answered; any left out are in `unanswered`. */
  answers: ProviderUserInputAnswers,
  /** Questions left without an answer, and how. */
  unanswered: Schema.optional(UserInputUnanswered),
  /** With `replied_in_chat`: the message that answers them. */
  reply: Schema.optional(UserInputChatReply),
  createdAt: IsoDateTime,
});

const ThreadUserInputRespondCommand = Schema.Struct({
  ...ClientThreadUserInputRespondCommand.fields,
  /**
   * See MessageSentFrom (server only: set from the connection's sign-in). An
   * answer sent back as a message (`responseMode: "message"`) is written with it.
   */
  sentFrom: Schema.optional(MessageSentFrom),
  /**
   * An outside agent's answer (server only, set by `/mcp/connect`). The
   * decider refuses an approval, a question that isn't open, one whose agent
   * no longer holds the thread, a thread the level doesn't reach, and one
   * above `maxRuntimeMode`.
   */
  fromOutside: Schema.optional(OutsideTurnOrigin),
});

/**
 * The user's answer to an agent's invite (RoomAgentInviteChoice). The server
 * checks the invited agent's provider is still signed in and paid for the
 * way the user was shown before it is applied.
 */
const ThreadAgentInviteRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.agent-invite.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: RoomAgentRequestId,
  choice: RoomAgentInviteChoice,
  createdAt: IsoDateTime,
});

/**
 * Child threads: the user's answer to an agent asking to start threads (ask
 * mode). The server re-checks the setting and the agents before it starts.
 */
const ThreadChildRequestRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.child-request.respond"),
  commandId: CommandId,
  threadId: ThreadId,
  batchId: ChildRequestBatchId,
  choice: Schema.Literals(["start", "decline"]),
  /**
   * With `start`: only these of the batch start, and the rest are declined in
   * the same answer (capability `childStartSelection`). Absent: the whole
   * batch.
   */
  requestIds: Schema.optional(Schema.Array(ChildRequestId)),
  createdAt: IsoDateTime,
});

/** The signed-in app answers the exact proposal already recorded on this sending thread. */
const ThreadPeerMessageRespondCommand = Schema.Struct({
  type: Schema.Literal("thread.peer-message.respond"),
  confirmedTargetProjectId: Schema.optional(ProjectId),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: TrimmedNonEmptyString,
  decision: Schema.Literals(["allowOnce", "allowSession", "deny"]),
  createdAt: IsoDateTime,
});

/**
 * Child threads: separate a thread from its parent's family ("Make it its own
 * thread"), or put it back. Anything its parent was still owed from it is
 * cancelled on the way out.
 */
const ThreadParentAttachmentSetCommand = Schema.Struct({
  type: Schema.Literal("thread.parent-attachment.set"),
  commandId: CommandId,
  threadId: ThreadId,
  attached: Schema.Boolean,
  createdAt: IsoDateTime,
});

/** A thread's children in the user's order name at most this many; the rest follow by age. */
export const THREAD_CHILD_ORDER_MAX = 1_000;

const ThreadChildOrderInput = Schema.Array(ThreadId).check(
  Schema.isMaxLength(THREAD_CHILD_ORDER_MAX),
);

/**
 * The user puts a thread under another one in the sidebar, or takes it out
 * (`underThreadId` null). It only moves the row
 * (`OrchestrationThreadShell.placedUnderThreadId`). `childOrder` is the new
 * parent's order with this thread in its place; absent, it goes last.
 *
 * A thread its parent's agent started leaves that family on the way, as "Make
 * it its own thread" does, but only while that agent is owed nothing from it.
 */
const ThreadPlaceCommand = Schema.Struct({
  type: Schema.Literal("thread.place"),
  commandId: CommandId,
  threadId: ThreadId,
  underThreadId: Schema.NullOr(ThreadId),
  childOrder: Schema.optional(ThreadChildOrderInput),
  createdAt: IsoDateTime,
});

/**
 * The user takes one picture out of a message they already sent. It leaves
 * the chat and this computer's disk; the agent keeps what it has already read
 * in its own history. Refused while the thread is working, when the picture
 * may still be on its way to the agent.
 */
const ThreadMessagePictureRemoveCommand = Schema.Struct({
  type: Schema.Literal("thread.message.picture.remove"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: ChatAttachmentId,
  createdAt: IsoDateTime,
});

/** The user reorders the threads under this one (`OrchestrationThreadShell.childOrder`). */
const ThreadChildOrderSetCommand = Schema.Struct({
  type: Schema.Literal("thread.child-order.set"),
  commandId: CommandId,
  threadId: ThreadId,
  childOrder: ThreadChildOrderInput,
  createdAt: IsoDateTime,
});

/**
 * Child threads: stop threads in this thread's family, whole sessions with
 * their background work. Their answers no longer come back, and this
 * thread's agent is told at its next turn rather than woken. Absent ids:
 * every attached child with work in flight.
 */
const ThreadChildrenStopCommand = Schema.Struct({
  type: Schema.Literal("thread.children.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  childThreadIds: Schema.optional(Schema.Array(ThreadId)),
  createdAt: IsoDateTime,
});

const ThreadCheckpointRevertCommand = Schema.Struct({
  /** The second restores only `files`. Older servers refuse its name; a field they would ignore. */
  type: Schema.Literals(["thread.checkpoint.revert", "thread.checkpoint.revert-files"]),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  workspaceRestoreConfirmed: Schema.optionalKey(Schema.Boolean),
  /** The paths left checked in the preview, and what the preview says it was made from. */
  files: Schema.optional(Schema.Array(Schema.String)),
  expectedTurnId: Schema.optional(Schema.NullOr(TurnId)),
  expectedCheckpoint: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: IsoDateTime,
});

const ThreadSessionStopCommand = Schema.Struct({
  type: Schema.Literal("thread.session.stop"),
  commandId: CommandId,
  threadId: ThreadId,
  /**
   * Server only: a linked computer asked for it over its link (this device
   * id). It does nothing unless the thread is still that link's
   * (`remoteOrigin`), decided atomically with the stop, so a thread its
   * asker took back as a child here (ThreadAdoptedFromLink) is never stopped
   * by a request that was read before that.
   */
  byLink: Schema.optional(TrimmedNonEmptyString),
  /**
   * Server only: the turn it means to stop (null: no turn has started yet).
   * Refused when the thread is at another turn by then, so a stop decided
   * for one turn never ends the next one, which may be the user's.
   */
  expectedTurnId: Schema.optional(Schema.NullOr(TurnId)),
  /**
   * Server only: the message the newest turn was asked for with as it decided
   * (null: none). A turn still starting has no id for `expectedTurnId` to
   * miss, so a stop is refused once another message has asked for one.
   */
  expectedStartMessageId: Schema.optional(Schema.NullOr(MessageId)),
  /**
   * Server only: why the session stops, which decides whether it leaves the
   * Stop hold (docs/design/agent-autonomy-no-limits.md, "Stop"). `family`:
   * stopped with a thread above it (its starter's Stop, "Stop N working
   * threads", an agent's thread_stop); no new hold, and it takes its
   * parent's next message. `cleanup`: archive, delete, the sweeper, a move,
   * a link; no new hold and no cascade. Absent: the thread's own Stop.
   */
  cause: Schema.optional(Schema.Literals(["family", "cleanup"])),
  createdAt: IsoDateTime,
});

/** Intent: attach or update a goal on the thread's provider session. Partial —
 *  omitted fields keep their current provider-side values (pause/resume send
 *  only `status`). Authoritative state flows back via `goal.updated`. */
const ThreadGoalSetCommand = Schema.Struct({
  type: Schema.Literal("thread.goal.set"),
  commandId: CommandId,
  threadId: ThreadId,
  objective: Schema.optional(TrimmedNonEmptyString),
  status: Schema.optional(ThreadGoalStatus),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  /** In a room, which agent this goal targets; null for the thread's own agent. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** A goal set on a draft: the thread it starts, as a first send's. */
  bootstrap: Schema.optional(ThreadStartBootstrap),
  createdAt: IsoDateTime,
});

/** Intent: detach the thread's goal. */
const ThreadGoalClearCommand = Schema.Struct({
  type: Schema.Literal("thread.goal.clear"),
  commandId: CommandId,
  threadId: ThreadId,
  /** In a room, which agent's goal to clear; absent targets the goal's owner or slot holder. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  createdAt: IsoDateTime,
});

/** Provider-internal: what a room agent without the session slot has left
 *  running, as its runtime reports it; replaces that agent's part of
 *  OrchestrationSession.otherAgentsLeftRunningTasks. */
const ThreadOtherAgentTasksSetCommand = Schema.Struct({
  type: Schema.Literal("thread.other-agent-tasks.set"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Null: the thread's own agent. Absent: every agent, to clear the list after a restart. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  tasks: Schema.Array(OrchestrationAwaitedBackgroundTask),
  createdAt: IsoDateTime,
});

/** Provider-internal: an agent's pending check-backs, as its runtime reports
 *  them; replaces that agent's list. Emitted by runtime ingestion off
 *  `session.check-backs.updated`. */
const ThreadCheckBacksSetCommand = Schema.Struct({
  type: Schema.Literal("thread.check-backs.set"),
  commandId: CommandId,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  checkBacks: Schema.Array(OrchestrationCheckBack),
  createdAt: IsoDateTime,
});

/**
 * Server-internal: bring the thread's goal in line with what the thread waits
 * on. The decider pauses an active goal while
 * the thread waits, and resumes one it paused when the wait is over; anything
 * else is a no-op. `scheduleAnswerWaiting`: a card asks the user about its
 * agent's scheduled-task change, which the scheduler holds, not the thread.
 */
const ThreadGoalWaitSyncCommand = Schema.Struct({
  type: Schema.Literal("thread.goal.wait.sync"),
  commandId: CommandId,
  threadId: ThreadId,
  scheduleAnswerWaiting: Schema.Boolean,
  /** The user acted on the goal (pause, resume, edit, clear, Stop) since the last look. */
  userActed: Schema.optional(Schema.Boolean),
  /** Send a pause not yet confirmed again (after a restart or retryable failure). */
  retryPause: Schema.optional(Schema.Boolean),
  /** Send a resume not yet confirmed again (after a restart or retryable failure). */
  retryResume: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

/** Provider-internal: record provider-reported goal state (null when the
 *  provider cleared it). Emitted by runtime ingestion off `goal.updated` /
 *  `goal.cleared` events. */
const ThreadGoalStateSetCommand = Schema.Struct({
  type: Schema.Literal("thread.goal.state.set"),
  commandId: CommandId,
  threadId: ThreadId,
  goal: Schema.NullOr(OrchestrationThreadGoal),
  createdAt: IsoDateTime,
});

const ThreadProposedPlanDismissCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.dismiss"),
  commandId: CommandId,
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
  createdAt: IsoDateTime,
});

/**
 * Close a failed turn's notice above the composer. `lastError` and
 * `lastErrorAt` name the failure the user saw: a newer one is left showing.
 * See `OrchestrationSession.lastErrorDismissedAt`.
 */
const ThreadErrorDismissCommand = Schema.Struct({
  type: Schema.Literal("thread.error.dismiss"),
  commandId: CommandId,
  threadId: ThreadId,
  lastError: TrimmedNonEmptyString,
  lastErrorAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
});

/**
 * The "Continue at reset" switch on a usage limit's notice. `lastErrorAt` names
 * the failure the user saw; the decider refuses a newer one, and turning it on
 * needs a known reset time. See OrchestrationSession.continueAtReset.
 */
const ThreadContinueAtResetSetCommand = Schema.Struct({
  type: Schema.Literal("thread.continue-at-reset.set"),
  commandId: CommandId,
  threadId: ThreadId,
  lastErrorAt: IsoDateTime,
  enabled: Schema.Boolean,
  createdAt: IsoDateTime,
});

/** Skip a command an agent asked the user to run, or bring it back. */
const ThreadCommandRequestDismissCommand = Schema.Struct({
  type: Schema.Literal("thread.command-request.dismiss"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: CommandRequestId,
  dismissed: Schema.Boolean,
  createdAt: IsoDateTime,
});

/** User-triggered manual verification run on the thread's checkout. */
const ThreadVerificationRunCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.run"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Run only this script. Absent runs every check of the project. */
  scriptId: Schema.optional(TrimmedNonEmptyString),
  /** First put back this run's `changedTests`, then check again. */
  undoTestsOfRunId: Schema.optional(VerificationRunId),
  createdAt: IsoDateTime,
});

/** The user accepts the test edits of a run, so its own result counts. */
const ThreadVerificationTestsKeepCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.tests.keep"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: VerificationRunId,
  createdAt: IsoDateTime,
});

/** Stop an in-flight verification check (and cancel any pending auto-retry). */
const ThreadVerificationCancelCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.cancel"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: Schema.optional(VerificationRunId),
  reason: Schema.optional(Schema.Literals(["cancelled", "server_restart"])),
  createdAt: IsoDateTime,
});

/** Pause or resume automatic turn-end verification on this thread. */
const ThreadVerificationPauseSetCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.pause.set"),
  commandId: CommandId,
  threadId: ThreadId,
  paused: Schema.Boolean,
  createdAt: IsoDateTime,
});

const DispatchableClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectLeadSetCommand,
  ProjectDeleteCommand,
  ThreadCreateCommand,
  ThreadDeleteCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadActionRespondCommand,
  ThreadPinCommand,
  ThreadUnpinCommand,
  ThreadPullRequestAutomationSetCommand,
  ThreadPullRequestDismissCommand,
  ThreadDoneOverrideSetCommand,
  ThreadRemoteChildDoneOverrideSetCommand,
  ThreadSeenSetCommand,
  ThreadParticipantAddCommand,
  ThreadParticipantUpdateCommand,
  ThreadParticipantRemoveCommand,
  ThreadMetaUpdateCommand,
  ThreadCheckoutSelectCommand,
  ThreadForkCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ThreadTurnStartCommand,
  ThreadFollowUpSubmitCommand,
  ThreadFollowUpUnqueueCommand,
  ThreadFollowUpSendNowCommand,
  ThreadTurnInterruptCommand,
  ThreadSideTurnStartCommand,
  RoomReviewStartCommand,
  ThreadSideTurnInterruptCommand,
  ThreadRealtimeStartCommand,
  ThreadRealtimeStopCommand,
  ThreadBackgroundTaskStopCommand,
  ThreadTurnRetryCommand,
  ThreadContextCompactRequestCommand,
  ThreadApprovalRespondCommand,
  ThreadUserInputRespondCommand,
  ThreadAgentInviteRespondCommand,
  ThreadChildRequestRespondCommand,
  ThreadPeerMessageRespondCommand,
  ThreadParentAttachmentSetCommand,
  ThreadPlaceCommand,
  ThreadMessagePictureRemoveCommand,
  ThreadChildOrderSetCommand,
  ThreadChildrenStopCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadCheckBackCancelCommand,
  ThreadGoalSetCommand,
  ThreadGoalClearCommand,
  ThreadProposedPlanDismissCommand,
  ThreadCommandRequestDismissCommand,
  ThreadErrorDismissCommand,
  ThreadContinueAtResetSetCommand,
  ThreadVerificationRunCommand,
  ThreadVerificationCancelCommand,
  ThreadVerificationPauseSetCommand,
  ThreadVerificationTestsKeepCommand,
]);
export type DispatchableClientOrchestrationCommand =
  typeof DispatchableClientOrchestrationCommand.Type;

export const ClientOrchestrationCommand = Schema.Union([
  ProjectCreateCommand,
  ProjectMetaUpdateCommand,
  ProjectLeadSetCommand,
  ProjectDeleteCommand,
  ThreadCreateCommand,
  ThreadDeleteCommand,
  ThreadArchiveCommand,
  ThreadUnarchiveCommand,
  ThreadActionRespondCommand,
  ThreadPinCommand,
  ThreadUnpinCommand,
  ThreadPullRequestAutomationSetCommand,
  ThreadPullRequestDismissCommand,
  ThreadDoneOverrideSetCommand,
  ThreadRemoteChildDoneOverrideSetCommand,
  ThreadSeenSetCommand,
  ThreadParticipantAddCommand,
  ThreadParticipantUpdateCommand,
  ThreadParticipantRemoveCommand,
  ThreadMetaUpdateCommand,
  ThreadCheckoutSelectCommand,
  ClientThreadForkCommand,
  ThreadRuntimeModeSetCommand,
  ThreadInteractionModeSetCommand,
  ClientThreadTurnStartCommand,
  ClientThreadFollowUpSubmitCommand,
  ThreadFollowUpUnqueueCommand,
  ThreadFollowUpSendNowCommand,
  ClientThreadTurnInterruptCommand,
  ClientThreadSideTurnStartCommand,
  ClientRoomReviewStartCommand,
  ThreadSideTurnInterruptCommand,
  ThreadRealtimeStartCommand,
  ThreadRealtimeStopCommand,
  ThreadBackgroundTaskStopCommand,
  ThreadTurnRetryCommand,
  ThreadContextCompactRequestCommand,
  ThreadApprovalRespondCommand,
  ClientThreadUserInputRespondCommand,
  ThreadAgentInviteRespondCommand,
  ThreadChildRequestRespondCommand,
  ThreadPeerMessageRespondCommand,
  ThreadParentAttachmentSetCommand,
  ThreadPlaceCommand,
  ThreadMessagePictureRemoveCommand,
  ThreadChildOrderSetCommand,
  ThreadChildrenStopCommand,
  ThreadCheckpointRevertCommand,
  ThreadSessionStopCommand,
  ThreadCheckBackCancelCommand,
  ThreadGoalSetCommand,
  ThreadGoalClearCommand,
  ThreadProposedPlanDismissCommand,
  ThreadCommandRequestDismissCommand,
  ThreadErrorDismissCommand,
  ThreadContinueAtResetSetCommand,
  ThreadVerificationRunCommand,
  ThreadVerificationCancelCommand,
  ThreadVerificationPauseSetCommand,
  ThreadVerificationTestsKeepCommand,
]);
export type ClientOrchestrationCommand = typeof ClientOrchestrationCommand.Type;

const ThreadSessionSetCommand = Schema.Struct({
  type: Schema.Literal("thread.session.set"),
  commandId: CommandId,
  threadId: ThreadId,
  session: OrchestrationSession,
  /** The failure in `session.lastError` is a plan usage limit. See lastErrorUsageLimit. */
  usageLimit: Schema.optional(OrchestrationSessionUsageLimit),
  /**
   * The server setting of the same name when the failure was recorded: a new
   * usage limit with a known reset arms "Continue at reset" when it is on.
   */
  continueAfterUsageLimits: Schema.optional(Schema.Boolean),
  /** See TurnStartedBy. */
  turnStartedBy: Schema.optional(TurnStartedBy),
  /** See RefusedMove. */
  refusedMove: Schema.optionalKey(RefusedMove),
  /** Server only. Save a room backup on acceptance if this is still the agent's account. */
  roomSwitchFrom: Schema.optionalKey(ProviderInstanceId),
  /**
   * When true, this update is a runtime observation for a session that must
   * still hold the thread's slot (same participant and provider instance, and
   * not launching a different provider instance). If the slot has already moved
   * on, the decider rejects the stale update instead of clobbering it.
   */
  requireCurrentSession: Schema.optional(Schema.Boolean),
  /**
   * When true, keep the thread's live session untouched and only apply
   * `refusedMove` and `turnStartedBy` binding (used when a turn already ended
   * or the session moved on before `sendTurn` acknowledged it).
   */
  keepCurrentSession: Schema.optional(Schema.Literal(true)),
  /**
   * When true, the thread keeps the background task counts it has when this
   * update is decided, whatever `session` says. For a writer that read the
   * session earlier: a task that ended since must not come back.
   */
  keepBackgroundTasks: Schema.optional(Schema.Literal(true)),
  /** The provider created a turn without writing the peer prompt, or a retry delivered it. */
  peerDelivery: Schema.optional(Schema.Literals(["failed", "retried"])),
  /**
   * Server-internal: proposed plan the turn named by `turnStartedBy` is
   * implementing. Marked implemented on the source plan atomically when the
   * provider accepts the turn.
   */
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  createdAt: IsoDateTime,
});

/**
 * Server-internal: send "Continue where you left off." (or resume a goal the
 * limit paused) for the failure `lastErrorAt` names, if the thread still waits
 * for it. One decision checks the wait and starts the turn, so a message the
 * user sends meanwhile always wins. `resetEarly` continues before the wait's
 * time: the account's usage showed the limit reset already.
 */
const ThreadContinueAtResetFireCommand = Schema.Struct({
  type: Schema.Literal("thread.continue-at-reset.fire"),
  commandId: CommandId,
  threadId: ThreadId,
  lastErrorAt: IsoDateTime,
  messageId: MessageId,
  resetEarly: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

/**
 * Server-internal, at startup: the previous server process stopped while
 * `turnId` ran (null: its turn had not started yet). One decision continues it
 * (a turn with trigger `serverRestart`) where that is safe and wanted, or else
 * notes in the thread that the restart stopped it. `participantId` is the room
 * agent that was working (null: the thread's own), read before startup stops
 * the session. `waitingOnUser`: an approval or a question was open when the
 * server stopped, read before startup expires it. `continueAfterRestart` is the
 * server setting of the same name; `messageId` names the continue message and
 * `activityId` the note.
 */
const ThreadRestartContinueCommand = Schema.Struct({
  type: Schema.Literal("thread.restart.continue"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  /**
   * The message the cut turn was started with, from its turn record: null for
   * a turn the provider started (a check-back), which is never continued.
   * Absent: not known, and the newest message that starts a turn stands in.
   */
  turnMessageId: Schema.optional(Schema.NullOr(MessageId)),
  /**
   * `turnMessageId` is the start still pending when the server stopped, not
   * what the turn's record names. The running turn may be one the provider
   * started by itself meanwhile, so it never stands for a parent's request.
   */
  turnMessageAssumed: Schema.optional(Schema.Literal(true)),
  /** The thread's Stop count when the turn was cut off: a Stop since then wins. */
  chainEpoch: Schema.optional(NonNegativeInt),
  /** Commands and tools the shutdown itself stopped, named to the agent. */
  stoppedWork: Schema.optional(Schema.Array(Schema.String)),
  /** The turn is a run of this scheduled or event task, and so is the one that continues it. */
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /** The task may never have reached its agent: its message goes again. */
  sendTaskAgain: Schema.optional(Schema.Literal(true)),
  participantId: Schema.NullOr(ThreadParticipantId),
  waitingOnUser: Schema.Boolean,
  continueAfterRestart: Schema.Boolean,
  messageId: MessageId,
  activityId: EventId,
  createdAt: IsoDateTime,
});

/**
 * Server-internal: the user wrote first or an account switch failed before
 * dispatch. The continue never reached the agent (OrchestrationMessage.notSent).
 */
const ThreadContinueAtResetSkipCommand = Schema.Struct({
  type: Schema.Literal("thread.continue-at-reset.skip"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  restoreReset: Schema.optionalKey(
    Schema.Struct({
      chainEpoch: NonNegativeInt,
      detail: TrimmedNonEmptyString,
      /** Restart cut off preparation before dispatch: re-arm the pending switch instead of skipping to reset. */
      rearmSwitch: Schema.optionalKey(UsageSwitchMode),
    }),
  ),
  createdAt: IsoDateTime,
});

/**
 * Server-internal: the limit hasn't reset yet. Continue at `at` instead, and
 * record `resetsAt` when the account's usage named a later reset.
 */
const ThreadContinueAtResetPostponeCommand = Schema.Struct({
  type: Schema.Literal("thread.continue-at-reset.postpone"),
  commandId: CommandId,
  threadId: ThreadId,
  lastErrorAt: IsoDateTime,
  resetsAt: Schema.optional(IsoDateTime),
  at: IsoDateTime,
  createdAt: IsoDateTime,
});

const ThreadRealtimeStateSetCommand = Schema.Struct({
  type: Schema.Literal("thread.realtime.state.set"),
  commandId: CommandId,
  threadId: ThreadId,
  active: Schema.Boolean,
  createdAt: IsoDateTime,
});

/**
 * Provider-internal: record the session's observed working directory when it
 * diverges from the thread's configured checkout (null when it returns to
 * it). Emitted by runtime ingestion off `session.cwd.changed` events.
 */
const ThreadEffectiveCwdSetCommand = Schema.Struct({
  type: Schema.Literal("thread.effective-cwd.set"),
  commandId: CommandId,
  threadId: ThreadId,
  effectiveCwd: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantDeltaCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.delta"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  /**
   * The room agent whose runtime produced this message, as ingestion saw it.
   * Absent: the agent holding the session slot when the command is decided.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** Part of a side answer; see OrchestrationMessage.sideTurnId. */
  sideTurnId: Schema.optional(SideTurnId),
  delta: Schema.String,
  turnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

/** Provider-internal: persist user-visible input that starts a provider-native
 * operation without going through the regular `thread.turn.start` command. */
const ThreadMessageUserRecordCommand = Schema.Struct({
  type: Schema.Literal("thread.message.user.record"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: Schema.String,
  turnId: Schema.optional(TurnId),
  /** See MessageSentFrom: the device a spoken message came from (RealtimeVoiceDevices). */
  sentFrom: Schema.optional(MessageSentFrom),
  createdAt: IsoDateTime,
});

const ThreadMessageAssistantCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.message.assistant.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  /**
   * The room agent whose runtime produced this message, as ingestion saw it.
   * Absent: the agent holding the session slot when the command is decided.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** Part of a side answer; see OrchestrationMessage.sideTurnId. */
  sideTurnId: Schema.optional(SideTurnId),
  turnId: Schema.optional(TurnId),
  /** True only when the authoritative provider turn (or imported historical
   * turn) has settled. Completing one live assistant segment is non-terminal. */
  completesTurn: Schema.Boolean,
  /** See OrchestrationMessage.headline. */
  headline: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
});

const ThreadProposedPlanUpsertCommand = Schema.Struct({
  type: Schema.Literal("thread.proposed-plan.upsert"),
  commandId: CommandId,
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
  createdAt: IsoDateTime,
});

const ThreadPagePublishCommand = Schema.Struct({
  type: Schema.Literal("thread.page.publish"),
  commandId: CommandId,
  threadId: ThreadId,
  page: AgentPagePublication,
  createdAt: IsoDateTime,
});

/** Server only: an agent asked the user to run a command (`ask_user_to_run`). */
const ThreadCommandRequestCreateCommand = Schema.Struct({
  type: Schema.Literal("thread.command-request.create"),
  commandId: CommandId,
  threadId: ThreadId,
  request: CommandRequestPublication,
  createdAt: IsoDateTime,
});

/** Server only: the peer-message tool has authenticated the source of this proposal. */
export const PEER_MESSAGE_CHAR_LIMIT = 16_000;
/** A wake message runs as a normal turn, so it takes as much as a message to a thread (THREAD_PROMPT_CHAR_LIMIT). */
export const PEER_WAKE_MESSAGE_CHAR_LIMIT = 50_000;
/** Longest message a peer send may carry: quiet notes share a smaller context budget. */
export const peerMessageCharLimit = (mode: "wake" | "quiet") =>
  mode === "quiet" ? PEER_MESSAGE_CHAR_LIMIT : PEER_WAKE_MESSAGE_CHAR_LIMIT;
/** Why a decision on a peer message was refused: another window or device answered first. */
export const PEER_MESSAGE_ALREADY_DECIDED = "This request was already decided.";
/** Why a connected client cannot approve peer messages. */
export const PEER_MESSAGE_UNTRUSTED_CLIENT_DETAIL =
  "Approve on the host computer’s desktop app or a directly paired phone or tablet in mobile view.";
/** Why a browser on the agent's own computer can't approve what the agent asks to do. */
export const APPROVE_FROM_SAME_COMPUTER_DETAIL =
  "You can't approve this from a browser on the same computer, since an agent could be using it. Use the Threadlines desktop app or a paired phone.";
const ThreadPeerMessageRequestCommand = Schema.Struct({
  type: Schema.Literal("thread.peer-message.request"),
  targetProjectId: Schema.optional(ProjectId),
  runtimeAgentId: TrimmedNonEmptyString,
  expectedSessionKey: TrimmedNonEmptyString,
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  participantId: Schema.NullOr(ThreadParticipantId),
  targetThreadId: ThreadId,
  requestId: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(PEER_WAKE_MESSAGE_CHAR_LIMIT)),
  mode: Schema.Literals(["wake", "quiet"]),
  createdAt: IsoDateTime,
});

/** A turn carrying these quiet messages was accepted by the recipient's provider. */
const ThreadPeerMessageDeliverNotesCommand = Schema.Struct({
  type: Schema.Literal("thread.peer-message.deliver-notes"),
  commandId: CommandId,
  threadId: ThreadId,
  through: NonNegativeInt,
  feedback: Schema.optional(PeerFeedbackAcknowledgement),
  createdAt: IsoDateTime,
});

/** Server only: an agent asked to change settings (`settings_change`); a card shows it. */
const ThreadSettingsChangeRequestCommand = Schema.Struct({
  type: Schema.Literal("thread.settings-change.request"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SettingsChangeRequestId,
  participantId: Schema.NullOr(ThreadParticipantId),
  turnId: TurnId,
  changes: Schema.Array(SettingsChangeItem),
  createdAt: IsoDateTime,
});

/** Server only: an app pressed Change; it alone answers from here on. */
const ThreadSettingsChangeClaimCommand = Schema.Struct({
  type: Schema.Literal("thread.settings-change.claim"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SettingsChangeRequestId,
  claim: SettingsChangeClaim,
  createdAt: IsoDateTime,
});

/**
 * Server only: how a card ended. `declined` from waiting; `changed`,
 * `failed` and `uncertain` from claimed, by the claim that holds it.
 */
const ThreadSettingsChangeSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.settings-change.settle"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SettingsChangeRequestId,
  ending: Schema.Literals(["changed", "declined", "failed", "uncertain"]),
  claimId: Schema.optional(TrimmedNonEmptyString),
  detail: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

/** Server only: the claiming app made its device changes; what each did. */
const ThreadSettingsChangeReportDeviceCommand = Schema.Struct({
  type: Schema.Literal("thread.settings-change.report-device"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SettingsChangeRequestId,
  claimId: TrimmedNonEmptyString,
  device: SettingsChangeDeviceReport,
  createdAt: IsoDateTime,
});

/** Server only: the asking agents have been told how these ended. */
const ThreadSettingsChangeNotesDeliverCommand = Schema.Struct({
  type: Schema.Literal("thread.settings-change.deliver-notes"),
  commandId: CommandId,
  threadId: ThreadId,
  requestIds: Schema.Array(SettingsChangeRequestId),
  createdAt: IsoDateTime,
});

/** Server only: an agent asked the user for a key (`secret_request`); a card shows it. */
const ThreadSecretRequestCommand = Schema.Struct({
  type: Schema.Literal("thread.secret-request.request"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SecretRequestId,
  participantId: Schema.NullOr(ThreadParticipantId),
  turnId: TurnId,
  name: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
  use: SecretRequestUse,
  replaces: Schema.Boolean,
  folder: Schema.optional(TrimmedNonEmptyString),
  parent: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

/** Server only: an app pressed Save; only this claim writes the value. */
const ThreadSecretRequestClaimCommand = Schema.Struct({
  type: Schema.Literal("thread.secret-request.claim"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SecretRequestId,
  claim: SecretRequestClaim,
  createdAt: IsoDateTime,
});

/**
 * Server only: how a card ended. `declined` from waiting, with the claim of
 * the app that said Not now; `saved`, `failed` and `uncertain` from claimed,
 * by the claim that holds it. `message` wakes the asking agent with the
 * outcome in the same decision, and marks the request noted.
 */
const ThreadSecretRequestSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.secret-request.settle"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SecretRequestId,
  ending: Schema.Literals(["saved", "failed", "uncertain", "declined"]),
  claim: SecretRequestClaim,
  detail: Schema.optional(TrimmedNonEmptyString),
  savedAt: Schema.optional(IsoDateTime),
  expiresAt: Schema.optional(IsoDateTime),
  message: Schema.optional(Schema.Struct({ messageId: MessageId, text: TrimmedNonEmptyString })),
  createdAt: IsoDateTime,
});

/** Server only: a saved `commands` key's file was removed. */
const ThreadSecretRequestRemoveCommand = Schema.Struct({
  type: Schema.Literal("thread.secret-request.remove"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: SecretRequestId,
  createdAt: IsoDateTime,
});

/** Server only: the asking agents have been told how these ended. */
const ThreadSecretRequestNotesDeliverCommand = Schema.Struct({
  type: Schema.Literal("thread.secret-request.deliver-notes"),
  commandId: CommandId,
  threadId: ThreadId,
  requestIds: Schema.Array(SecretRequestId),
  createdAt: IsoDateTime,
});

/** Server only: the user started a suggested command. */
const ThreadCommandRunStartCommand = Schema.Struct({
  type: Schema.Literal("thread.command-run.start"),
  commandId: CommandId,
  threadId: ThreadId,
  run: CommandRunStart,
  createdAt: IsoDateTime,
});

/** Server only: a run moved on. `output` is kept server-side, never sent to clients. */
const ThreadCommandRunUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.command-run.update"),
  commandId: CommandId,
  threadId: ThreadId,
  progress: CommandRunProgress,
  output: Schema.optional(Schema.String),
  /** Applies only while the run's output is still the one sent as this message. */
  ifOutputMessageId: Schema.optional(MessageId),
  createdAt: IsoDateTime,
});

/**
 * Server only: send a run's output to its agent as the user's message. Steers
 * into that agent's turn when it is working, else waits in the queue for it,
 * like a message the user typed. `automatic` sends happen once, and only while
 * the run still has autoSend.
 */
const ThreadCommandRunDeliverOutputCommand = Schema.Struct({
  type: Schema.Literal("thread.command-run.deliver-output"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: CommandRunId,
  automatic: Schema.Boolean,
  message: Schema.Struct({
    messageId: MessageId,
    text: TrimmedNonEmptyString,
  }),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  createdAt: IsoDateTime,
});

const ThreadTurnDiffCompleteCommand = Schema.Struct({
  /** An empty fallback or an incomplete summary cannot certify a clean checkpoint. */
  confirmedEmptyDiff: Schema.optional(Schema.Literal(true)),
  type: Schema.Literal("thread.turn.diff.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  completedAt: IsoDateTime,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  /** See OrchestrationCheckpointSummary.threadDiffStat. */
  threadDiffStat: Schema.optional(OrchestrationThreadDiffStat),
  assistantMessageId: Schema.optional(MessageId),
  checkpointTurnCount: NonNegativeInt,
  /**
   * False for provider-emitted mid-turn checkpoint updates. Those events
   * refresh changed-file metadata, but the provider turn is still running.
   *
   * Persisted events make this optional below for backwards-compatible replay,
   * but every newly decided command must state the lifecycle intent.
   */
  completesTurn: Schema.Boolean,
  createdAt: IsoDateTime,
});

/**
 * Server-internal: the provider finished a turn that no checkpoint ends. A
 * turn normally ends with its final capture (`thread.turn.diff.complete` with
 * `completesTurn`); a folder without git has no capture to take, a failed
 * capture never lands, and a stopped turn's capture can't say it was stopped,
 * so this ends the turn instead.
 */
const ThreadTurnCompleteCommand = Schema.Struct({
  /** A fallback end after a missing capture cannot establish quiet completion. */
  checkpointFallback: Schema.optional(Schema.Literal(true)),
  type: Schema.Literal("thread.turn.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  state: OrchestrationTurnEndState,
  completedAt: IsoDateTime,
  createdAt: IsoDateTime,
});

/**
 * Server-internal: an agent outside text reached started fresh (a new
 * runtime, the old one gone) for a turn that isn't from outside, so its
 * tools are no longer limited (OrchestrationOutsideWork).
 */
const ThreadOutsideWorkClearCommand = Schema.Struct({
  type: Schema.Literal("thread.outside-work.clear"),
  commandId: CommandId,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  /** The mark's version the fresh start saw (OrchestrationOutsideWork.version); a newer one stays. */
  version: NonNegativeInt,
  createdAt: IsoDateTime,
});

/** Provider-internal: refresh the file summary of an existing turn checkpoint
 * while the turn is still streaming. Never touches the checkpoint ref, status,
 * or turn count — those belong to `thread.turn.diff.complete`. */
const ThreadTurnDiffSummaryUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.diff.summary.update"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  files: Schema.Array(OrchestrationCheckpointFile),
  createdAt: IsoDateTime,
});

/**
 * Advance the turn count a thread's diff rollup starts after. Dispatched when
 * the checkout the thread works in is observed with no uncommitted changes:
 * everything up to `baselineTurnCount` has left the working tree, so it no
 * longer belongs in "what this thread changed".
 */
const ThreadDiffStatRebaseCommand = Schema.Struct({
  type: Schema.Literal("thread.diffstat.rebase"),
  commandId: CommandId,
  threadId: ThreadId,
  baselineTurnCount: NonNegativeInt,
  createdAt: IsoDateTime,
});

/** Provider-internal: record what changed in one of the thread's workflow runs. */
const ThreadWorkflowRunRecordCommand = Schema.Struct({
  type: Schema.Literal("thread.workflow-run.record"),
  commandId: CommandId,
  threadId: ThreadId,
  patch: OrchestrationWorkflowRunPatch,
  createdAt: IsoDateTime,
});

const ThreadActivityAppendCommand = Schema.Struct({
  type: Schema.Literal("thread.activity.append"),
  commandId: CommandId,
  threadId: ThreadId,
  /** Tool-posted questions must still belong to the running agent when recorded. */
  requireActiveQuestionTurn: Schema.optional(Schema.Literal(true)),
  activity: OrchestrationThreadActivity,
  createdAt: IsoDateTime,
});

const ThreadFollowUpAcceptCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.accept"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  /** In a room, the agent the steering went to. Absent: the slot holder. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  message: Schema.Struct({
    messageId: MessageId,
    role: Schema.Literal("user"),
    text: Schema.String,
    attachments: Schema.Array(ChatAttachment),
    skills: Schema.optional(ChatSkillReferenceList),
  }),
  /** See MessageComposer. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See MessageSentFrom. */
  sentFrom: Schema.optional(MessageSentFrom),
  /** An outside agent's answer steered into the turn (server only). */
  fromOutside: Schema.optional(OutsideAgentRef),
  createdAt: IsoDateTime,
});

const ThreadRevertCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.revert.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  /**
   * The turns the revert keeps: a settings card left waiting from any other
   * turn is cancelled, including one asked for while the revert ran. Absent:
   * no card is cancelled.
   */
  keptTurnIds: Schema.optional(Schema.Array(TurnId)),
  /** What `thread.reverted` says beside its count. */
  fromMessageId: Schema.optional(MessageId),
  earlierTurnIds: Schema.optional(Schema.Array(TurnId)),
  keptMessageIds: Schema.optional(Schema.Array(MessageId)),
  removedMessageIds: Schema.optional(Schema.Array(MessageId)),
  createdAt: IsoDateTime,
});

/**
 * Add a pull request to the thread's `linkedPullRequests`. Dispatched by the
 * server once it finds the agent linking a pull request it opened on another
 * branch; refused for one the thread already has.
 */
const ThreadPullRequestLinkCommand = Schema.Struct({
  type: Schema.Literal("thread.pull-request.link"),
  commandId: CommandId,
  threadId: ThreadId,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

/**
 * Send a queued message as a new turn. Dispatched by the server when the turn
 * it was waiting on finishes; takes the message out of the queue and starts
 * its turn in one step, so it can never be sent twice.
 */
const ThreadFollowUpSendQueuedCommand = Schema.Struct({
  type: Schema.Literal("thread.follow-up.send-queued"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  /**
   * An agent's reply, or another thread's report or request, that the server
   * already steered into this running turn of the agent it was for: it is
   * taken out of the queue and recorded in that turn instead of starting one.
   */
  steeredTurnId: Schema.optional(TurnId),
  /**
   * The user's message that overtook a "Continue where you left off." message
   * (OrchestrationQueuedFollowUp.overtakes) after that one reached the agent:
   * it is steered into this running turn, like a message typed while it ran.
   */
  steerIntoTurnId: Schema.optional(TurnId),
  /**
   * Sent in place of a turn asked for under this chain epoch: refused once
   * Stop has raised it since, so a send prepared before Stop never runs after.
   */
  ifChainEpoch: Schema.optional(NonNegativeInt),
  /**
   * Refused if another turn is already starting or running when this drain
   * reaches the decider (for example, a concurrent `thread.follow-up.send-now`
   * started another queued message first).
   */
  ifIdle: Schema.optional(Schema.Literal(true)),
  /**
   * An outside agent's queued message: its connection's grant as the server
   * read it just now. Without it, or for another connection, the message is
   * taken back instead of sent.
   */
  outsideOrigin: Schema.optional(OutsideTurnOrigin),
  createdAt: IsoDateTime,
});

/** The side answer's runtime has taken the question. */
const ThreadSideTurnMarkRunningCommand = Schema.Struct({
  type: Schema.Literal("thread.side-turn.mark-running"),
  commandId: CommandId,
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  createdAt: IsoDateTime,
});

/**
 * A side answer is over. Its answer message is final before this is sent.
 * A side answer that is no longer the thread's current one is left alone.
 */
const ThreadSideTurnSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.side-turn.settle"),
  commandId: CommandId,
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  outcome: OrchestrationSideTurnOutcome,
  answerMessageId: Schema.optional(MessageId),
  error: Schema.optional(TrimmedNonEmptyString),
  /** Left running by the server's previous process. */
  fromPreviousProcess: Schema.optional(Schema.Boolean),
  /**
   * The Continue after a restart setting, sent with `fromPreviousProcess`. On,
   * the agent that asked is told no answer is coming, unless the restart cut
   * its own turn off too.
   */
  continueAfterRestart: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

/** Record what one agent's conversation was told; see OrchestrationRoomContextCursor. */
const ThreadRoomContextRecordCommand = Schema.Struct({
  type: Schema.Literal("thread.room-context.record"),
  commandId: CommandId,
  threadId: ThreadId,
  agentKey: TrimmedNonEmptyString,
  cursor: OrchestrationRoomContextCursor,
  createdAt: IsoDateTime,
});

/**
 * Record the model a turn that is not asked for with `thread.turn.start` runs
 * on (a native review); see OrchestrationThread.sentModels. A turn request
 * records its own.
 */
const ThreadSentModelRecordCommand = Schema.Struct({
  type: Schema.Literal("thread.sent-model.record"),
  commandId: CommandId,
  threadId: ThreadId,
  agentKey: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  createdAt: IsoDateTime,
});

/**
 * Room tools: an agent's request of another agent, made through the room MCP
 * server. The decider checks the caller holds the slot with this turn in
 * flight, the chain epoch, the Stop hold and the limit in one place.
 */
const ThreadAgentRequestSubmitCommand = Schema.Struct({
  type: Schema.Literal("thread.agent-request.submit"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: RoomAgentRequestId,
  kind: RoomAgentRequestKind,
  from: RoomAgentRef,
  to: RoomAgentRef,
  callerTurnId: TurnId,
  /** The chain epoch the caller's request arrived under. */
  chainEpoch: NonNegativeInt,
  message: Schema.Struct({
    messageId: MessageId,
    text: Schema.String,
  }),
  /** Asks, reviews and invites: the side turn that answers. */
  sideTurnId: Schema.optional(SideTurnId),
  /** Reviews: the batch, when one call asked several agents (counts once). */
  batchId: Schema.optional(RoomAgentBatchId),
  /** Reviews and invites: what the reviewer gets besides the request. */
  reviewInput: Schema.optional(RoomReviewInput),
  /** Deliver this review as a message even if it finishes during submission. */
  replyAsMessage: Schema.optional(Schema.Boolean),
  /** Blocking asks and reviews: when the caller's tool-call wait expires. */
  waitDeadlineAt: Schema.optional(IsoDateTime),
  /**
   * Invites: the agent asked for, recorded as a guest in the same step (its
   * id is `to`), and the invite as the user sees it. With `autoChoice` (the
   * "without asking" setting) it is decided at once instead of waiting.
   */
  invite: Schema.optional(
    Schema.Struct({
      guest: Schema.Struct({
        handle: TrimmedNonEmptyString,
        modelSelection: ModelSelection,
      }),
      reason: TrimmedNonEmptyString,
      suggestion: Schema.Literals(["review", "teammate"]),
      billing: RoomAgentInviteBilling,
      autoChoice: Schema.optional(Schema.Literals(["review", "teammate"])),
    }),
  ),
  createdAt: IsoDateTime,
});

/** A pending hand-off's calling turn completed: queue the target's turn. */
const ThreadAgentRequestQueueCommand = Schema.Struct({
  type: Schema.Literal("thread.agent-request.queue"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: RoomAgentRequestId,
  createdAt: IsoDateTime,
});

/**
 * An ask's or review's call ran out of time while its caller's turn still
 * runs: the answer goes on, and comes back to the caller as a reply message
 * instead of into the call.
 */
const ThreadAgentRequestDetachCommand = Schema.Struct({
  type: Schema.Literal("thread.agent-request.detach"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: RoomAgentRequestId,
  createdAt: IsoDateTime,
});

/**
 * A room request is over. For an answered hand-off, `reply` is queued back
 * to the caller in the same step. Asks and reviews settle with their side
 * turn instead. A request no longer open is left alone.
 */
const ThreadAgentRequestSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.agent-request.settle"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: RoomAgentRequestId,
  outcome: RoomAgentRequestOutcome,
  reply: Schema.optional(
    Schema.Struct({
      messageId: MessageId,
      text: Schema.String,
    }),
  ),
  error: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

/**
 * Child threads: an agent asks to start threads, through its MCP tool. One
 * request per child, sharing `batchId`. `ask` waits for the user; `auto`
 * starts at once. The decider checks the caller's turn, depth and limits.
 */
const ThreadChildStartCommand = Schema.Struct({
  type: Schema.Literal("thread.child.start"),
  commandId: CommandId,
  threadId: ThreadId,
  batchId: ChildRequestBatchId,
  from: RoomAgentRef,
  callerTurnId: TurnId,
  mode: Schema.Literals(["ask", "auto"]),
  children: Schema.Array(
    Schema.Struct({
      requestId: ChildRequestId,
      childThreadId: ThreadId,
      childMessageId: MessageId,
      launch: ChildThreadLaunch,
    }),
  ),
  createdAt: IsoDateTime,
});

/**
 * Child threads: an agent sends one of its attached children a message. It
 * is written into the child and queued there; the child's turn for it
 * answers the request.
 */
const ThreadChildSendCommand = Schema.Struct({
  type: Schema.Literal("thread.child.send"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ChildRequestId,
  from: RoomAgentRef,
  callerTurnId: TurnId,
  childThreadId: ThreadId,
  childMessageId: MessageId,
  text: TrimmedNonEmptyString,
  /**
   * Another thread's checkout the child moves to before it reads the message
   * (ChildThreadCheckout): it keeps its conversation. Only an idle child moves.
   */
  checkout: Schema.optional(ChildThreadCheckout),
  /** Into the child's running turn, if it has one (OrchestrationQueuedFollowUp.steer). */
  steer: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});

/**
 * The project's lead chat passes a message into a thread it did not start.
 * Server only, from `thread_send`.
 * One-way: the message lands in `targetThreadId` as the lead's, and nothing
 * is recorded on the lead but its send count. `requestId` names the pass
 * (`fromThread.requestId` on the message); `ceiling` is the lead's access.
 */
const ThreadLeadPassCommand = Schema.Struct({
  type: Schema.Literal("thread.lead.pass"),
  commandId: CommandId,
  threadId: ThreadId,
  from: RoomAgentRef,
  callerTurnId: TurnId,
  targetThreadId: ThreadId,
  requestId: ChildRequestId,
  messageId: MessageId,
  text: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

/**
 * A message another agent sent never went to this thread's agent after the
 * queue let it go, so it is `notSent` (OrchestrationMessage.notSent) and no
 * history an agent is given carries it. Two kinds of message have no way to
 * be sent again and so are marked: a lead chat's pass (its ceiling was
 * exceeded, or Stop landed, while its turn was prepared; the pass's lead
 * hears) and an outside agent's message
 * (refused at its ceiling, or its turn could not start or was stopped).
 * Anything else is left alone. Server only,
 * from the provider reactor.
 */
const ThreadMessageNotRunCommand = Schema.Struct({
  type: Schema.Literal("thread.message.not-run"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  /**
   * `ceiling`: the thread's access went above what the message may use.
   * `stopped`: Stop landed while its turn was prepared. `failed`: its turn
   * could not start for another reason.
   */
  reason: Schema.Literals(["ceiling", "stopped", "failed"]),
  createdAt: IsoDateTime,
});

/** Child threads: a request moved on (set up, its turn started, background wait). */
const ThreadChildRequestUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.child-request.update"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ChildRequestId,
  status: ChildRequestStatus,
  candidateTurnId: Schema.optional(TurnId),
  /** A child on a linked computer: what that computer last said about it. */
  remote: Schema.optional(RemoteChildRequest),
  createdAt: IsoDateTime,
});

/**
 * Linked computers: the parent's record of a child on another computer, new
 * or changed (its thread started, its status moved). Upserted by
 * environment and thread.
 */
const ThreadRemoteChildUpdateCommand = Schema.Struct({
  type: Schema.Literal("thread.remote-child.update"),
  commandId: CommandId,
  threadId: ThreadId,
  child: RemoteChildThread,
  createdAt: IsoDateTime,
});

/** Linked computers: the computer confirmed these cancels; they leave the outbox. */
const ThreadRemoteCancelsDeliveredCommand = Schema.Struct({
  type: Schema.Literal("thread.remote-cancels.delivered"),
  commandId: CommandId,
  threadId: ThreadId,
  requestIds: Schema.Array(ChildRequestId),
  createdAt: IsoDateTime,
});

/**
 * Linked computers, on the child's computer: a message the parent's agent on
 * another computer sent this thread, written and queued like
 * `thread.child.send` writes into a local child. `fromThread` names the
 * parent and its computer. Only the link handler dispatches it, and only for
 * a thread its link started.
 */
const ThreadRemoteRequestQueueCommand = Schema.Struct({
  type: Schema.Literal("thread.remote-request.queue"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  text: TrimmedNonEmptyString,
  fromThread: ThreadMessageOrigin,
  /**
   * The asking computer's ceiling (PeerSendInput's `ceiling`), or, from an
   * older sender that sends none, the one this computer gives the request.
   * See MessageAccessFields.
   */
  ...MessageAccessFields,
  /** Into the thread's running turn, if it has one (OrchestrationQueuedFollowUp.steer). */
  steer: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});

/**
 * Linked computers, on the child's computer: the asking computer wrote this
 * thread's answer from `turnId` into its parent (`thread.handed-back`, like a
 * local child's delivered answer). Recorded only while that turn is still the
 * thread's newest and has ended, so an older answer never takes back a newer
 * one's.
 */
const ThreadRemoteHandedBackRecordCommand = Schema.Struct({
  type: Schema.Literal("thread.remote-handed-back.record"),
  commandId: CommandId,
  threadId: ThreadId,
  turnId: TurnId,
  /** See ThreadSessionStopCommand.byLink. */
  byLink: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

/**
 * Child threads: a request is over. With `reply`, the child's answer is
 * delivered to the agent that asked and queued for it, in the same step,
 * unless its delivery was cancelled meanwhile. With `note`, the agent hears
 * of it at its next turn instead.
 */
const ThreadChildRequestSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.child-request.settle"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ChildRequestId,
  outcome: ChildRequestOutcome,
  reply: Schema.optional(
    Schema.Struct({
      messageId: MessageId,
      text: Schema.String,
      /** The child turn whose answer this is. */
      turnId: Schema.NullOr(TurnId),
    }),
  ),
  note: Schema.optional(TrimmedNonEmptyString),
  error: Schema.optional(TrimmedNonEmptyString),
  /**
   * A request to a linked computer: the thread its report names there,
   * recorded in the same decision that settles the request.
   */
  remoteChild: Schema.optional(RemoteChildThread),
  createdAt: IsoDateTime,
});

/**
 * Child threads, server only: a child's report whose turn start died before
 * the provider took it (a restart, a failed start) goes back to the front of
 * the queue, or, when it can no longer be delivered, is marked not run
 * (docs/design/agent-autonomy-no-limits.md, "Restart and turn binding",
 * rule A). Never a turn start, and never the user writing.
 */
const ThreadTurnStartTakeBackCommand = Schema.Struct({
  type: Schema.Literal("thread.turn-start.take-back"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  createdAt: IsoDateTime,
});

/**
 * Child threads, server only: a turn a child owes its parent a report for is
 * over (docs/design/agent-autonomy-no-limits.md, "Delivery rules", rules 5
 * to 8). With `text`, the report is written into the parent and queued for
 * the agent that started the child, unless its delivery was cancelled
 * meanwhile; without, or when cancelled, it is dropped. Either way the owed
 * entry goes, so a turn is reported once.
 */
const ThreadChildReportSettleCommand = Schema.Struct({
  type: Schema.Literal("thread.child-report.settle"),
  commandId: CommandId,
  /** The child that owes the report. */
  threadId: ThreadId,
  owed: OwedReportKey,
  /** The child's turn it reports on. Null: a turn that never started. */
  turnId: Schema.NullOr(TurnId),
  /** What goes up. Absent: nothing to say (stopped on purpose, no reply, taken back). */
  text: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

/** Child threads: notes went out with an agent's turn. */
const ThreadChildNotesDeliveredCommand = Schema.Struct({
  type: Schema.Literal("thread.child-notes.delivered"),
  commandId: CommandId,
  threadId: ThreadId,
  requestIds: Schema.Array(ChildRequestId),
  createdAt: IsoDateTime,
});

/**
 * Server only: points the General Chats project at the current data folder
 * when its record was made under another one (a copied or moved Threadlines
 * home), so chats never work in another install's folder. Clients can't send
 * it, and General Chats refuses every other project edit.
 */
const ProjectGeneralChatsRelocateCommand = Schema.Struct({
  type: Schema.Literal("project.general-chats.relocate"),
  commandId: CommandId,
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
});

/**
 * Moving a thread to a linked computer, on the
 * computer it leaves. Only ThreadMoveService dispatches the start, after it
 * checked the link and the target; the rest come from ThreadMoveReactor.
 */
const ThreadMoveStartCommand = Schema.Struct({
  type: Schema.Literal("thread.move.start"),
  commandId: CommandId,
  threadId: ThreadId,
  transferId: ThreadMoveId,
  target: ThreadMoveTarget,
  agent: ModelSelection,
  /**
   * The thread's queued move this starts (the move queue's). It must be the
   * thread's current one; the queued move ends in the same decision.
   */
  queuedRequestId: Schema.optional(ThreadMoveRequestId),
  /** What the other computer just said it takes (ThreadMoveTakes). Absent: nothing beyond v1. */
  targetTakes: Schema.optional(ThreadMoveTakes),
  /** A room: the agent each of its agents moves as, all of them. */
  roomAgents: Schema.optional(Schema.Array(ThreadMoveRoomAgentChoice)),
  createdAt: IsoDateTime,
});

/**
 * A move that waits for the thread to be free,
 * on the computer it leaves. Only the move queue dispatches these, after
 * it checked the link (`moves.queue`, or the agent's `thread_move`).
 */
const ThreadMoveQueueCommand = Schema.Struct({
  type: Schema.Literal("thread.move.queue"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  target: ThreadMoveTarget,
  /** Absent: the target's suggested agent, picked when the move starts. */
  agent: Schema.optional(ModelSelection),
  mode: ThreadPendingMoveMode,
  requestedBy: ThreadMoveRequester,
  /** Queued with other threads (`moves.queueMany`). */
  batchId: Schema.optional(ThreadMoveBatchId),
  /**
   * What the other computer takes (ThreadMoveTakes), as it said when the move
   * was checked; all of it when it couldn't be reached. Absent: nothing beyond v1.
   */
  targetTakes: Schema.optional(ThreadMoveTakes),
  /** A room: the agent each of its agents moves as; one not listed takes the suggestion. */
  roomAgents: Schema.optional(Schema.Array(ThreadMoveRoomAgentChoice)),
  /**
   * The family it moves with (ThreadMoveFamily). A child's is refused unless
   * its parent holds a move of the same family.
   */
  family: Schema.optional(ThreadMoveFamily),
  /**
   * A parent's children that move with it, queued in the same decision as it
   * (each with the target's suggested agent, and the parent's mode and
   * target), so the family's members are all known before any of them packs.
   * One a child's own checks refuse is left out and stays here. Needs `family`.
   */
  children: Schema.optional(
    Schema.Array(Schema.Struct({ threadId: ThreadId, requestId: ThreadMoveRequestId })),
  ),
  createdAt: IsoDateTime,
});

/**
 * "Stop the agents and move now" for a move already waiting: the queued move
 * `requestId` switches to `stop-now` and its thread's sessions end. One that
 * already started, or was replaced, is left alone.
 */
const ThreadMoveSetModeCommand = Schema.Struct({
  type: Schema.Literal("thread.move.set-mode"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  mode: Schema.Literal("stop-now"),
  createdAt: IsoDateTime,
});

/** Cancel: ends the queued move `requestId`, and never a newer one. */
const ThreadMoveUnqueueCommand = Schema.Struct({
  type: Schema.Literal("thread.move.unqueue"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  createdAt: IsoDateTime,
});

/** The thread is free: its sessions end, and none may start until the move starts or ends. */
const ThreadMoveQuiesceCommand = Schema.Struct({
  type: Schema.Literal("thread.move.quiesce"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  createdAt: IsoDateTime,
});

/** What the queued move waits for now, and what holds it once it is ready. */
const ThreadMoveQueueStatusCommand = Schema.Struct({
  type: Schema.Literal("thread.move.queue-status"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  waitsFor: Schema.Array(ThreadMoveWait),
  hold: Schema.NullOr(ThreadMoveHold),
  createdAt: IsoDateTime,
});

/** The queued move can't go (`blocked`, with why), or its thread is archived or deleted (`gone`). */
const ThreadMoveQueueEndCommand = Schema.Struct({
  type: Schema.Literal("thread.move.queue-end"),
  commandId: CommandId,
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  reason: Schema.Literals(["blocked", "gone"]),
  words: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

const ThreadMoveProgressCommand = Schema.Struct({
  type: Schema.Literal("thread.move.progress"),
  commandId: CommandId,
  threadId: ThreadId,
  transferId: ThreadMoveId,
  phase: ThreadMovePhase,
  sentBytes: Schema.optional(NonNegativeInt),
  totalBytes: Schema.optional(NonNegativeInt),
  /**
   * With `awaiting_approval`: the other computer has every byte, and only its
   * user's Allow is left. The thread's last outcome reads `awaiting_approval`.
   */
  staged: Schema.optional(Schema.Boolean),
  /** The other computer is busy with other moves: see OrchestrationThreadMove.waitingForTarget. */
  waitingForTarget: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
});

const ThreadMoveCancelCommand = Schema.Struct({
  type: Schema.Literal("thread.move.cancel"),
  commandId: CommandId,
  threadId: ThreadId,
  transferId: ThreadMoveId,
  createdAt: IsoDateTime,
});

/** The other computer confirmed the move was dropped, or it never got there: unfreeze. */
const ThreadMoveAbortCommand = Schema.Struct({
  type: Schema.Literal("thread.move.abort"),
  commandId: CommandId,
  threadId: ThreadId,
  transferId: ThreadMoveId,
  reason: TrimmedNonEmptyString,
  code: Schema.optional(ThreadMoveAbortCode),
  createdAt: IsoDateTime,
});

/** The other computer committed the move: the thread lives there now. */
const ThreadMoveCompleteCommand = Schema.Struct({
  type: Schema.Literal("thread.move.complete"),
  commandId: CommandId,
  threadId: ThreadId,
  transferId: ThreadMoveId,
  movedThreadId: ThreadId,
  /**
   * A child that moved without its parent landed there as its parent's child
   * across the link (PeerMoveState.keptParent): the parent here keeps it as a
   * child on that computer. Absent: it is a thread of its own there.
   */
  keptParent: Schema.optional(Schema.Literal(true)),
  /**
   * Threads its agent started on that computer that became its children
   * there (PeerMoveState.adopted): the
   * copy here stops keeping them as children on that computer. Absent: none.
   */
  adopted: Schema.optional(Schema.Array(ThreadId)),
  createdAt: IsoDateTime,
});

/**
 * Server only: put back what a move that didn't happen took
 * (OrchestrationThread.moveRestoreOwed): a
 * goal that was working is on again, the agent is told (`message`, queued
 * ahead of the user's), and the queued messages that waited are sent. One
 * decision, which clears what is owed.
 */
const ThreadMoveRestoreCommand = Schema.Struct({
  type: Schema.Literal("thread.move.restore"),
  commandId: CommandId,
  threadId: ThreadId,
  /** The record it pays: one paid since, or replaced, makes this no news. */
  at: IsoDateTime,
  /** What the agent is told; absent when there is nothing to tell it. */
  message: Schema.optional(Schema.Struct({ messageId: MessageId, text: TrimmedNonEmptyString })),
  /**
   * The queued message to send now, in the same decision (an idle thread
   * with nothing to tell its agent): the queue's head. Absent: a message
   * told, or a turn running, sends the queue on its own.
   */
  sendQueued: Schema.optional(MessageId),
  /**
   * The rest of a paid record is done (ThreadMoveRestore.told and goalOwed):
   * the message was sent, the queue through, the provider holds the goal.
   */
  finished: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});

/** One message a move brings, as the computer it left had it. */
export const ThreadImportMessage = Schema.Struct({
  messageId: MessageId,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  turnId: Schema.NullOr(TurnId),
  completesTurn: Schema.optional(Schema.Boolean),
  /** Who wrote it, as stamped where it was written (OrchestrationMessage.agentModels). */
  agentModels: Schema.optional(Schema.Record(Schema.String, MessageAgentModel)),
  /**
   * An outside agent wrote it, on the computer it left (OrchestrationMessage.fromOutside).
   * Kept for who wrote it only: the connection is that computer's, not this one's.
   */
  fromOutside: Schema.optional(OutsideAgentRef),
  /** The parts of `text` its sender brought in (OrchestrationMessage.pastedRanges). */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** The device it was sent from, as stamped where it was written (OrchestrationMessage.sentFrom). */
  sentFrom: Schema.optional(MessageSentFrom),
  /** Why Threadlines wrote it there (OrchestrationMessage.trigger). */
  trigger: Schema.optional(MessageTrigger),
  /**
   * Threadlines wrote it there about an earlier move
   * (OrchestrationMessage.afterMove). A computer on an older version shows
   * the message as the user's.
   */
  afterMove: Schema.optional(Schema.Literal(true)),
  pullRequestWatch: Schema.optional(Schema.Literal(true)),
  /** It never reached the agent there (OrchestrationMessage.notSent). */
  notSent: Schema.optional(Schema.Literal(true)),
  /**
   * A room's, with the receiving
   * computer's agent ids: the agent it was to or from, the agent that sent
   * it to another, and the request it made or answered and how that ended.
   * Only to a computer that takes rooms, except the outcome of another
   * thread's message, which goes to any.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  fromAgent: Schema.optional(RoomAgentRef),
  requestId: Schema.optional(RoomAgentRequestId),
  requestKind: Schema.optional(RoomAgentMessageKind),
  requestOutcome: Schema.optional(RoomAgentRequestOutcome),
  requestError: Schema.optional(TrimmedNonEmptyString),
  /**
   * A family's: a request or report
   * between threads that move together, with the receiving computer's ids.
   * One naming a thread outside the family travels as `threadAuthor`.
   */
  fromThread: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      requestId: ChildRequestId,
      kind: Schema.Literals(["request", "report"]),
      /**
       * Written by the receiving computer only, from a `threadAuthor`: the
       * computer that thread lives on, when it is another one.
       */
      environmentId: Schema.optional(EnvironmentId),
    }),
  ),
  /**
   * The thread whose agent wrote a request or report, when it doesn't move
   * along (its parent or child, or a lead chat that passed it on). Kept so
   * the message is never taken for the user's: it makes no thread a parent
   * or child, and nothing is owed for it. Its id is the one it has where it
   * lives. A computer on an older version shows the message as the user's.
   */
  threadAuthor: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      requestId: ChildRequestId,
      kind: Schema.Literals(["request", "report"]),
      /** The computer that thread lives on. Absent: the one this move leaves. */
      environmentId: Schema.optional(EnvironmentId),
    }),
  ),
  /** The author of a past peer wake. The source's approval and execution ceiling stay there. */
  peerAuthor: Schema.optional(
    Schema.Struct({
      threadId: ThreadId,
      requestId: ChildRequestId,
      /** On a later move, the computer where the peer originally sent it. */
      environmentId: Schema.optional(EnvironmentId),
    }),
  ),
  createdAt: IsoDateTime,
});
export type ThreadImportMessage = typeof ThreadImportMessage.Type;

/**
 * A moved thread arriving, on the computer it moves to: created with its
 * whole history in one decision, so the thread existing is the move's
 * commit. Ids are the receiving side's own (fresh, derived from the
 * transfer); only the link's move handler dispatches it.
 */
const ThreadImportCommand = Schema.Struct({
  type: Schema.Literal("thread.import"),
  commandId: CommandId,
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  movedFrom: ThreadMovedFrom,
  messages: Schema.Array(ThreadImportMessage),
  activities: Schema.Array(OrchestrationThreadActivity),
  /** The move carried its agent's session, and this computer's binding holds it. */
  nativeSession: Schema.optional(Schema.Literal("carried")),
  /**
   * What the thread had going, as it lands here,
   * all with this computer's ids. `goal` is written as it arrives
   * (working, paused or finished); the queue is written behind the arrival
   * message and isn't sent by its events (the move's own kick sends it).
   * `pullRequests` links them; their switches are written off whatever they
   * say here (see ThreadMovedFrom.pullRequestSwitches).
   */
  goal: Schema.optional(OrchestrationThreadGoal),
  pullRequests: Schema.optional(
    Schema.Struct({
      autoFix: Schema.Boolean,
      autoMerge: Schema.NullOr(PullRequestMergeMethod),
      linked: Schema.Array(OrchestrationThreadLinkedPullRequest),
    }),
  ),
  queuedFollowUps: Schema.optional(Schema.Array(OrchestrationQueuedFollowUp)),
  proposedPlans: Schema.optional(Schema.Array(OrchestrationProposedPlan)),
  /**
   * A room: its agents with this
   * computer's ids and agents, those that didn't come and guests already
   * marked as having left, and the user's name for the thread's own agent.
   */
  participants: Schema.optional(Schema.Array(OrchestrationThreadParticipant)),
  agentRole: Schema.optional(RoomAgentRole),
  mainParticipantId: Schema.optional(ThreadParticipantId),
  /**
   * The agents outside work still limits (OrchestrationOutsideWork), with
   * this computer's agent ids: they stay limited here until they start fresh.
   */
  outsideWork: Schema.optional(Schema.Array(OrchestrationOutsideWork)),
  /**
   * A child that moved with its parent:
   * it lands as that parent's child here. The parent must be here already,
   * a thread that moved in the same family (`movedFrom.familyKey`), in the
   * same project, and not a child itself; so a linked computer can never put
   * a thread under one of this computer's own.
   */
  lineage: Schema.optional(
    Schema.Struct({
      parentThreadId: ThreadId,
      parentTurnId: Schema.NullOr(TurnId),
    }),
  ),
  /**
   * It works in another family member's folder here (ThreadWorktreeOrigin
   * `thread`), so it never restores the whole folder; derived here from the
   * family, never from a path the other computer named.
   */
  worktreeOrigin: Schema.optional(ThreadWorktreeOrigin),
  /**
   * A child that moved without its parent:
   * it lands as that parent's child across the link, fenced for good,
   * as a thread that link started here is. Built by the link's move handler
   * from the link the move came over (never from the manifest), only for a
   * link whose computer is pinned, and for the computer it came from.
   */
  remoteOrigin: Schema.optional(ThreadRemoteOrigin),
  /**
   * A thread this computer's agent started on another computer, coming home:
   * it lands as `parentThreadId`'s
   * child here, and that parent stops keeping it as a child on the computer
   * it came from. Only when the parent here already holds exactly this
   * thread there (`movedFrom`) as its child, or (`completesMoveOf`) when the
   * thread it moved over from is the parent's child here whose own move to
   * that computer still waits for that computer's answer, and it is the
   * very copy that move made there: its id is the one that move's transfer
   * gives it there, from this computer's device on that computer
   * (`deviceId`, linkMoveCopyThreadId). It came back before this computer
   * heard its move had landed, so that move completes in the same decision.
   */
  adopt: Schema.optional(
    Schema.Struct({
      parentThreadId: ThreadId,
      completesMoveOf: Schema.optional(
        Schema.Struct({ threadId: ThreadId, deviceId: TrimmedNonEmptyString }),
      ),
    }),
  ),
  /**
   * Threads here that the moving thread's agent started over this link while
   * it was on the computer it came from,
   * each with the user's
   * Wrap up or Reopen given there that this computer may not have yet. Each
   * that still qualifies becomes the arriving thread's child, fenced until
   * the user here sends it a message; one that doesn't stays as it is, and
   * the "Moved here" line says why. `linkDeviceId` is the link the move came
   * over, from the transfer's own record; only a top-level import has it.
   */
  adoptsChildren: Schema.optional(
    Schema.Struct({
      linkDeviceId: TrimmedNonEmptyString,
      children: Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          override: Schema.optional(OrchestrationThreadDoneOverride),
        }),
      ),
    }),
  ),
  /**
   * What the "Moved here" line says came along (`brought`) and didn't
   * (`left`), in plain words, and the message Threadlines writes for the
   * agent when it has to be told something (a goal to carry on with,
   * check-backs to set again): queued ahead of the user's.
   */
  arrival: Schema.optional(
    Schema.Struct({
      message: Schema.optional(
        Schema.Struct({ messageId: MessageId, text: TrimmedNonEmptyString }),
      ),
      brought: Schema.Array(TrimmedNonEmptyString),
      left: Schema.Array(TrimmedNonEmptyString),
    }),
  ),
  createdAt: IsoDateTime,
});

/**
 * A new thread's first work (a send, or a goal), once its worktree is ready:
 * the thread is created (or, one made
 * earlier without a message, given its checkout), the setup script claimed
 * and the first turn started or goal set in one decision, so no thread exists
 * before it can work where it should. `commandId` and `threadId` are the
 * first work's; the receipt is its. Only ThreadBootstrap dispatches it.
 */
const ThreadStartCommand = Schema.Struct({
  type: Schema.Literal("thread.start"),
  commandId: CommandId,
  threadId: ThreadId,
  /** The thread to create; absent when it already exists. */
  create: Schema.optional(ThreadBootstrapCreateThread),
  /** An existing thread's new worktree. */
  checkout: Schema.optional(
    Schema.Struct({
      branch: TrimmedNonEmptyString,
      worktreePath: TrimmedNonEmptyString,
    }),
  ),
  /**
   * The setup script's `setup-script.requested` claim, recorded with the
   * start so the script launches at most once, after it.
   */
  setupScriptClaim: Schema.optional(OrchestrationThreadActivity),
  /** The thread's first work: its first turn, or a goal its agent starts on. */
  first: Schema.Union([ThreadTurnStartCommand, ThreadGoalSetCommand]),
});

/** A moved thread's agent was given the conversation: see OrchestrationThread.historySeedOwed. */
const ThreadHistorySeedDeliveredCommand = Schema.Struct({
  type: Schema.Literal("thread.history-seed.delivered"),
  commandId: CommandId,
  threadId: ThreadId,
  /** The message whose send carried the conversation. */
  messageId: MessageId,
  /**
   * A carried session's turn succeeded (OrchestrationThread.nativeSession):
   * the session itself held the conversation, so nothing more is owed.
   */
  nativeSession: Schema.optional(Schema.Literal("resumed")),
  /** A room agent's carried session (OrchestrationThreadParticipant.nativeSession), only with `resumed`. */
  participantId: Schema.optional(ThreadParticipantId),
  createdAt: IsoDateTime,
});

/**
 * A moved thread's carried agent session can't be used here:
 * it is recorded as `fell_back`, and its
 * conversation stays owed, paid by the next send's summary. Only while it is
 * `carried`, so it happens once. With `resendMessageId`, the reactor drops
 * the carried session and sends that message again on a seeded one.
 */
const ThreadNativeSessionFallBackCommand = Schema.Struct({
  type: Schema.Literal("thread.native-session.fall-back"),
  commandId: CommandId,
  threadId: ThreadId,
  reason: ThreadNativeSessionFellBackReason,
  resendMessageId: Schema.optional(MessageId),
  chainEpoch: Schema.optional(NonNegativeInt),
  /** A room agent's carried session. Absent: the thread's own agent's. */
  participantId: Schema.optional(ThreadParticipantId),
  createdAt: IsoDateTime,
});

/**
 * Server only: sends a message again because its runtime asked (ProviderRuntime
 * `session.exited`'s `resendTurn`). Like `thread.turn.retry`, but the failure
 * was never shown, so no error is on the session for it to find; it names the
 * message, and is refused if Stop has been pressed since `chainEpoch`.
 */
const ThreadTurnResendCommand = Schema.Struct({
  type: Schema.Literal("thread.turn.resend"),
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
  chainEpoch: Schema.optional(NonNegativeInt),
  createdAt: IsoDateTime,
});

/** Server only: VerificationReactor started running a verification check. */
const ThreadVerificationStartCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.start"),
  commandId: CommandId,
  threadId: ThreadId,
  run: OrchestrationVerificationRun,
  createdAt: IsoDateTime,
});

/** Server only: VerificationReactor finished a running verification check. */
const ThreadVerificationFinishCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.finish"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: VerificationRunId,
  status: Schema.Literals(["passed", "failed"]),
  finishedAt: IsoDateTime,
  durationMs: NonNegativeInt,
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  outputTail: Schema.NullOr(Schema.String),
  willRetry: Schema.Boolean,
  retryMessageId: Schema.optional(Schema.NullOr(MessageId)),
  exhaustedReason: Schema.optional(Schema.NullOr(VerificationExhaustedReason)),
  failureCause: Schema.optional(Schema.NullOr(VerificationFailureCause)),
  /** The limit of the checks that failed, where it isn't the one the run started with. */
  maxRetries: Schema.optional(NonNegativeInt),
  checks: Schema.optional(Schema.Array(OrchestrationVerificationCheck)),
  code: Schema.optional(VerificationCode),
  createdAt: IsoDateTime,
});

/** Server only: the test edits of a run couldn't be undone and are still there. */
const ThreadVerificationTestsUndoFailCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.tests.undo.fail"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: VerificationRunId,
  detail: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

/** Server only: VerificationReactor recorded a terminal skip decision for a turn. */
const ThreadVerificationSkipCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.skip"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: VerificationRunId,
  turnId: TurnId,
  scriptId: TrimmedNonEmptyString,
  scriptName: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  skipReason: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});

/** Server only: a verification retry turn failed to start or was withdrawn. */
const ThreadVerificationRetryFailCommand = Schema.Struct({
  type: Schema.Literal("thread.verification.retry.fail"),
  commandId: CommandId,
  threadId: ThreadId,
  retryMessageId: MessageId,
  reason: Schema.Literals(["provider_failed", "cancelled"]),
  detail: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});

const InternalOrchestrationCommand = Schema.Union([
  ThreadActionRequestCommand,
  ThreadTurnResendCommand,
  ProjectGeneralChatsRelocateCommand,
  ThreadMoveStartCommand,
  ThreadMoveQueueCommand,
  ThreadMoveSetModeCommand,
  ThreadMoveUnqueueCommand,
  ThreadMoveQuiesceCommand,
  ThreadMoveQueueStatusCommand,
  ThreadMoveQueueEndCommand,
  ThreadMoveProgressCommand,
  ThreadMoveCancelCommand,
  ThreadMoveAbortCommand,
  ThreadMoveCompleteCommand,
  ThreadMoveRestoreCommand,
  ThreadImportCommand,
  ThreadStartCommand,
  ThreadHistorySeedDeliveredCommand,
  ThreadNativeSessionFallBackCommand,
  ThreadChildStartCommand,
  ThreadChildSendCommand,
  ThreadLeadPassCommand,
  ThreadMessageNotRunCommand,
  ThreadChildRequestUpdateCommand,
  ThreadChildRequestSettleCommand,
  ThreadChildReportSettleCommand,
  ThreadTurnStartTakeBackCommand,
  ThreadChildNotesDeliveredCommand,
  ThreadRemoteChildUpdateCommand,
  ThreadRemoteCancelsDeliveredCommand,
  ThreadRemoteRequestQueueCommand,
  ThreadRemoteHandedBackRecordCommand,
  ThreadSessionSetCommand,
  ThreadContinueAtResetFireCommand,
  ThreadContinueAtResetPostponeCommand,
  ThreadContinueAtResetSkipCommand,
  ThreadRestartContinueCommand,
  ThreadRealtimeStateSetCommand,
  ThreadEffectiveCwdSetCommand,
  ThreadCheckBacksSetCommand,
  ThreadOtherAgentTasksSetCommand,
  ThreadGoalSetCommand,
  ThreadGoalClearCommand,
  ThreadGoalStateSetCommand,
  ThreadGoalWaitSyncCommand,
  ThreadMessageUserRecordCommand,
  ThreadMessageAssistantDeltaCommand,
  ThreadMessageAssistantCompleteCommand,
  ThreadProposedPlanUpsertCommand,
  ThreadPagePublishCommand,
  ThreadCommandRequestCreateCommand,
  ThreadPeerMessageRequestCommand,
  ThreadPeerMessageDeliverNotesCommand,
  ThreadSettingsChangeRequestCommand,
  ThreadSettingsChangeClaimCommand,
  ThreadSettingsChangeSettleCommand,
  ThreadSettingsChangeReportDeviceCommand,
  ThreadSettingsChangeNotesDeliverCommand,
  ThreadSecretRequestCommand,
  ThreadSecretRequestClaimCommand,
  ThreadSecretRequestSettleCommand,
  ThreadSecretRequestRemoveCommand,
  ThreadSecretRequestNotesDeliverCommand,
  ThreadCommandRunStartCommand,
  ThreadCommandRunUpdateCommand,
  ThreadCommandRunDeliverOutputCommand,
  ThreadTurnDiffCompleteCommand,
  ThreadTurnCompleteCommand,
  ThreadOutsideWorkClearCommand,
  ThreadTurnDiffSummaryUpdateCommand,
  ThreadDiffStatRebaseCommand,
  ThreadActivityAppendCommand,
  ThreadWorkflowRunRecordCommand,
  ThreadFollowUpAcceptCommand,
  ThreadFollowUpSendQueuedCommand,
  ThreadSideTurnMarkRunningCommand,
  ThreadSideTurnSettleCommand,
  ThreadRoomContextRecordCommand,
  ThreadSentModelRecordCommand,
  ThreadAgentRequestSubmitCommand,
  ThreadAgentRequestQueueCommand,
  ThreadAgentRequestDetachCommand,
  ThreadAgentRequestSettleCommand,
  ThreadRevertCompleteCommand,
  ThreadPullRequestLinkCommand,
  ThreadVerificationStartCommand,
  ThreadVerificationFinishCommand,
  ThreadVerificationSkipCommand,
  ThreadVerificationRetryFailCommand,
  ThreadVerificationTestsUndoFailCommand,
]);
export type InternalOrchestrationCommand = typeof InternalOrchestrationCommand.Type;

export const OrchestrationCommand = Schema.Union([
  DispatchableClientOrchestrationCommand,
  InternalOrchestrationCommand,
]);
export type OrchestrationCommand = typeof OrchestrationCommand.Type;

export const OrchestrationEventType = Schema.Literals([
  "project.created",
  "project.meta-updated",
  "project.deleted",
  "thread.created",
  "thread.deleted",
  "thread.archived",
  "thread.unarchived",
  "thread.pinned",
  "thread.unpinned",
  "thread.pull-request-automation-changed",
  "thread.pull-request-linked",
  "thread.pull-request-dismissed",
  "thread.done-override-set",
  "thread.seen-set",
  "thread.participant-added",
  "thread.participant-updated",
  "thread.participant-removed",
  "thread.side-turn-started",
  "thread.side-turn-interrupt-requested",
  "thread.side-turn-running",
  "thread.side-turn-settled",
  "thread.room-context-recorded",
  "thread.sent-model-recorded",
  "thread.agent-request-submitted",
  "thread.agent-request-updated",
  "thread.agent-request-settled",
  "thread.agent-requests-held",
  "thread.agent-requests-reset",
  "thread.child-request-submitted",
  "thread.child-request-updated",
  "thread.child-request-settled",
  "thread.child-notes-delivered",
  "thread.child-deliveries-cancelled",
  "thread.child-requests-reset",
  "thread.child-report-dropped",
  "thread.lead-pass-recorded",
  "thread.remote-child-updated",
  "thread.remote-cancel-queued",
  "thread.remote-cancels-delivered",
  "thread.move-started",
  "thread.move-queued",
  "thread.move-mode-set",
  "thread.move-quiescing",
  "thread.move-queue-status-set",
  "thread.move-queue-ended",
  "thread.move-progressed",
  "thread.move-cancel-requested",
  "thread.move-aborted",
  "thread.moved-away",
  "thread.move-restore-set",
  "thread.history-seed-delivered",
  "thread.handed-back",
  "thread.parent-attachment-set",
  "thread.placed",
  "thread.message-picture-removed",
  "thread.child-order-set",
  "thread.meta-updated",
  "thread.runtime-mode-set",
  "thread.interaction-mode-set",
  "thread.message-sent",
  "thread.turn-start-requested",
  "thread.follow-up-submitted",
  "thread.follow-up-accepted",
  "thread.follow-up-queued",
  "thread.follow-up-unqueued",
  "thread.turn-interrupt-requested",
  "thread.realtime-start-requested",
  "thread.realtime-stop-requested",
  "thread.background-task-stop-requested",
  "thread.realtime-state-set",
  "thread.context-compact-requested",
  "thread.approval-response-requested",
  "thread.user-input-response-requested",
  "thread.checkpoint-revert-requested",
  "thread.reverted",
  "thread.session-stop-requested",
  "thread.check-back-cancel-requested",
  "thread.session-set",
  "thread.error-dismissed",
  "thread.continue-at-reset-set",
  "thread.continue-at-reset-skipped",
  "thread.effective-cwd-set",
  "thread.check-backs-set",
  "thread.goal-set-requested",
  "thread.goal-clear-requested",
  "thread.goal-state-set",
  "thread.proposed-plan-upserted",
  "thread.page-published",
  "thread.command-requested",
  "thread.command-request-dismissed",
  "thread.settings-change-requested",
  "thread.settings-change-claimed",
  "thread.settings-change-settled",
  "thread.settings-change-device-reported",
  "thread.settings-change-notes-delivered",
  "thread.peer-message-proposed",
  "thread.peer-message-resolved",
  "thread.peer-message-received",
  "thread.peer-message-notes-delivered",
  "thread.secret-request-created",
  "thread.secret-request-claimed",
  "thread.secret-request-settled",
  "thread.secret-request-removed",
  "thread.secret-request-notes-delivered",
  "thread.command-run-started",
  "thread.command-run-updated",
  "thread.command-run-output-recorded",
  "thread.turn-diff-completed",
  "thread.turn-diff-summary-updated",
  "thread.turn-completed",
  "thread.outside-work-cleared",
  "thread.diffstat-rebased",
  "thread.activity-appended",
  "thread.workflow-run-recorded",
  "thread.verification-requested",
  "thread.verification-started",
  "thread.verification-finished",
  "thread.verification-skipped",
  "thread.verification-cancelled",
  "thread.verification-retry-failed",
  "thread.verification-pause-set",
]);
export type OrchestrationEventType = typeof OrchestrationEventType.Type;

export const OrchestrationAggregateKind = Schema.Literals(["project", "thread"]);
export type OrchestrationAggregateKind = typeof OrchestrationAggregateKind.Type;
export const OrchestrationActorKind = Schema.Literals(["client", "server", "provider"]);

export const ProjectCreatedPayload = Schema.Struct({
  projectId: ProjectId,
  kind: ProjectKind.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROJECT_KIND))),
  title: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.NullOr(ModelSelection),
  scripts: Schema.Array(ProjectScript),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ProjectMetaUpdatedPayload = Schema.Struct({
  projectId: ProjectId,
  title: Schema.optional(TrimmedNonEmptyString),
  workspaceRoot: Schema.optional(TrimmedNonEmptyString),
  repositoryIdentity: Schema.optional(Schema.NullOr(RepositoryIdentity)),
  defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  scripts: Schema.optional(Schema.Array(ProjectScript)),
  phoneAlertsMuted: Schema.optional(Schema.Boolean),
  /** Absent or empty: worktrees get only their first port, `THREADLINES_WORKTREE_PORT`. */
  worktreeVariables: Schema.optional(WorktreeVariables),
  /** Set by `project.lead.set` and by the cascades that end a lead. */
  leadThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  updatedAt: IsoDateTime,
});

export const ProjectDeletedPayload = Schema.Struct({
  projectId: ProjectId,
  deletedAt: IsoDateTime,
});

export const ThreadCreatedPayload = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  /** Child threads: see OrchestrationThreadShell.parentThreadId. */
  parentThreadId: Schema.optional(ThreadId),
  parentTurnId: Schema.optional(TurnId),
  attachedToParent: Schema.optional(Schema.Boolean),
  /** See OrchestrationThreadShell.stopsWithParent. */
  stopsWithParent: Schema.optional(Schema.Literal(true)),
  /** See OrchestrationChildRequestState.reportsTo. */
  reportsTo: Schema.optional(RoomAgentRef),
  /** See OrchestrationThreadShell.remoteOrigin. */
  remoteOrigin: Schema.optional(ThreadRemoteOrigin),
  /** See OrchestrationThreadShell.scheduledRun. */
  scheduledRun: Schema.optional(ThreadScheduledRun),
  /** See OrchestrationThreadShell.worktreeOrigin. */
  worktreeOrigin: Schema.optional(ThreadWorktreeOrigin),
  /** See OrchestrationThreadShell.outsideOrigin. */
  outsideOrigin: Schema.optional(OutsideAgentRef),
  /** Imported by a move: see ThreadMovedFrom and OrchestrationThread.historySeedOwed. */
  movedFrom: Schema.optional(ThreadMovedFrom),
  historySeedOwed: Schema.optional(Schema.Boolean),
  /** Imported with its agent's own session: see OrchestrationThread.nativeSession. */
  nativeSession: Schema.optional(Schema.Literal("carried")),
  /** Imported with agents outside work still limits: see OrchestrationThread.outsideWork. */
  outsideWork: Schema.optional(Schema.Array(OrchestrationOutsideWork)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadDeletedPayload = Schema.Struct({
  threadId: ThreadId,
  deletedAt: IsoDateTime,
});

export const ThreadArchivedPayload = Schema.Struct({
  threadId: ThreadId,
  archivedAt: IsoDateTime,
  /** Archived along with its parent: unarchiving the parent brings it back. */
  withParent: Schema.optional(Schema.Literal(true)),
  updatedAt: IsoDateTime,
});

export const ThreadUnarchivedPayload = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});

export const ThreadPinnedPayload = Schema.Struct({
  threadId: ThreadId,
  pinnedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadUnpinnedPayload = Schema.Struct({
  threadId: ThreadId,
  updatedAt: IsoDateTime,
});

/** A switch left out kept its value; events from before auto-merge carry only `autoFix`. */
export const ThreadPullRequestAutomationChangedPayload = Schema.Struct({
  threadId: ThreadId,
  /** Present when the switches belong to this pull request in `linkedPullRequests`. */
  pullRequestNumber: Schema.optional(PositiveInt),
  autoFix: Schema.optional(Schema.Boolean),
  autoMerge: Schema.optional(Schema.NullOr(PullRequestMergeMethod)),
  /**
   * The user set a switch on a thread that moved here with switches on
   * there: what was on there (ThreadMovedFrom.pullRequestSwitches) is no
   * longer offered.
   */
  clearsMovedSwitches: Schema.optional(Schema.Literal(true)),
  updatedAt: IsoDateTime,
});

export const ThreadPullRequestLinkedPayload = Schema.Struct({
  threadId: ThreadId,
  number: PositiveInt,
  url: TrimmedNonEmptyString,
  linkedAt: IsoDateTime,
});

/** No `updatedAt`: closing a row is not work on the thread. */
export const ThreadPullRequestDismissedPayload = Schema.Struct({
  threadId: ThreadId,
  number: PositiveInt,
  dismissed: Schema.Boolean,
});

/** No `updatedAt`: filing a thread is not work on it. */
export const ThreadDoneOverrideSetPayload = Schema.Struct({
  threadId: ThreadId,
  state: ThreadDoneOverrideState,
  at: IsoDateTime,
});

/** No `updatedAt`: reading a thread is not work on it. */
export const ThreadSeenSetPayload = Schema.Struct({
  threadId: ThreadId,
  at: IsoDateTime,
});

export const ThreadParticipantAddedPayload = Schema.Struct({
  threadId: ThreadId,
  participant: OrchestrationThreadParticipant,
  updatedAt: IsoDateTime,
});

export const ThreadParticipantUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  /** Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  /** Null clears the name. Absent: unchanged. */
  role: Schema.optional(Schema.NullOr(RoomAgentRole)),
  /** An added agent's model with its new options. Absent: unchanged. */
  modelSelection: Schema.optional(ModelSelection),
  /** The backup being prepared. Null clears it after acceptance or return to the saved account. */
  pendingUsageSwitch: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  /** An added agent's new name, with a model change. Absent: unchanged. */
  handle: Schema.optional(TrimmedNonEmptyString),
  /** A guest the user added to the thread: it becomes a member. */
  joined: Schema.optional(Schema.Literal(true)),
  /** A moved-in agent's carried session proved itself or fell back (OrchestrationThreadParticipant.nativeSession). */
  nativeSession: Schema.optional(ThreadNativeSession),
  /** New main agent for the room; null returns main to the thread's own agent. Absent: unchanged. */
  mainParticipantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  updatedAt: IsoDateTime,
});

export const ThreadParticipantRemovedPayload = Schema.Struct({
  threadId: ThreadId,
  participantId: ThreadParticipantId,
  updatedAt: IsoDateTime,
});

/** The question itself is recorded by the `thread.message-sent` beside it. */
export const ThreadSideTurnStartedPayload = Schema.Struct({
  threadId: ThreadId,
  sideTurn: OrchestrationSideTurn,
  /** The model the answering agent runs with, options included. */
  modelSelection: ModelSelection,
});

export const ThreadSideTurnInterruptRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  createdAt: IsoDateTime,
});

export const ThreadSideTurnRunningPayload = Schema.Struct({
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  updatedAt: IsoDateTime,
});

export const ThreadSideTurnSettledPayload = Schema.Struct({
  threadId: ThreadId,
  sideTurnId: SideTurnId,
  participantId: Schema.NullOr(ThreadParticipantId),
  messageId: MessageId,
  outcome: OrchestrationSideTurnOutcome,
  answerMessageId: Schema.optional(MessageId),
  error: Schema.optional(TrimmedNonEmptyString),
  /** The agent that asked, when an agent did. Absent: the user. */
  askedBy: Schema.optional(RoomAgentRef),
  settledAt: IsoDateTime,
});

/** The request message and any side turn are recorded by events beside it. */
export const ThreadAgentRequestSubmittedPayload = Schema.Struct({
  threadId: ThreadId,
  request: OrchestrationAgentRequest,
});

export const ThreadAgentRequestUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: RoomAgentRequestId,
  status: OrchestrationAgentRequestStatus,
  /** An invite the user answered: recorded on its request message. */
  inviteChoice: Schema.optional(
    Schema.Struct({
      requestMessageId: MessageId,
      choice: RoomAgentInviteChoice,
      automatic: Schema.Boolean,
    }),
  ),
  /** The caller stopped waiting: the answer comes back as a reply message. */
  replyAsMessage: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});

/** A `declined` invite also pauses invites until the user writes. */
export const ThreadAgentRequestSettledPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: RoomAgentRequestId,
  requestMessageId: MessageId,
  outcome: RoomAgentRequestOutcome,
  /** The hand-off ended before the receiving agent got a turn. */
  notSent: Schema.optional(Schema.Literal(true)),
  error: Schema.optional(TrimmedNonEmptyString),
  settledAt: IsoDateTime,
});

/**
 * Stop in a room or family: the chain epoch moves to `chainEpoch` and the hold
 * goes on. `keepHold`: the thread was stopped with its family or as cleanup,
 * so the epoch moves without adding a new hold (any existing hold stays).
 */
export const ThreadAgentRequestsHeldPayload = Schema.Struct({
  threadId: ThreadId,
  chainEpoch: NonNegativeInt,
  keepHold: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});

/** The user wrote: the hold comes off, invites resume and the count starts over. */
export const ThreadAgentRequestsResetPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

/** Child threads: a request was made (see OrchestrationChildRequest). */
export const ThreadChildRequestSubmittedPayload = Schema.Struct({
  threadId: ThreadId,
  request: OrchestrationChildRequest,
  createdAt: IsoDateTime,
});

export const ThreadChildRequestUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ChildRequestId,
  status: ChildRequestStatus,
  candidateTurnId: Schema.optional(TurnId),
  /** See OrchestrationChildRequest.remote; replaces it when present. */
  remote: Schema.optional(RemoteChildRequest),
  /**
   * The message whose turn now answers the request: a held request rebound
   * to the continue Threadlines sent after a usage limit.
   * Absent: unchanged.
   */
  childMessageId: Schema.optional(MessageId),
  /** Cleared when changing the child message unless the new answering turn is supplied too. */
  answeringTurnId: Schema.optional(TurnId),
  updatedAt: IsoDateTime,
});

/** With `note`, the agent that asked hears of it at its next turn. */
export const ThreadChildRequestSettledPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ChildRequestId,
  childThreadId: ThreadId,
  outcome: ChildRequestOutcome,
  error: Schema.optional(TrimmedNonEmptyString),
  note: Schema.optional(ChildRequestNote),
  settledAt: IsoDateTime,
});

/** Linked computers: a cancel or stop went into the parent's outbox (see RemoteChildCancel). */
export const ThreadRemoteCancelQueuedPayload = Schema.Struct({
  threadId: ThreadId,
  cancel: RemoteChildCancel,
  createdAt: IsoDateTime,
});

/** Linked computers: see OrchestrationChildRequestState.remoteChildren. */
export const ThreadRemoteChildUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  child: RemoteChildThread,
  /**
   * The child left that computer for this one and is a child here again:
   * its record goes.
   * Absent: the record is written as `child` says.
   */
  removed: Schema.optional(Schema.Literal(true)),
  updatedAt: IsoDateTime,
});

/** Linked computers: these cancels reached their computer. */
export const ThreadMoveStartedPayload = Schema.Struct({
  threadId: ThreadId,
  transferId: ThreadMoveId,
  target: ThreadMoveTarget,
  agent: ModelSelection,
  startedAt: IsoDateTime,
  /** See OrchestrationThreadMove.queuedRequestId. */
  queuedRequestId: Schema.optional(ThreadMoveRequestId),
  /** See OrchestrationThreadMove.batchId. */
  batchId: Schema.optional(ThreadMoveBatchId),
  /** See OrchestrationThreadMove.interrupted. */
  interrupted: Schema.optional(ThreadMoveInterrupted),
  /** See OrchestrationThreadMove.targetTakes. */
  targetTakes: Schema.optional(ThreadMoveTakes),
  /** See OrchestrationThreadMove.roomAgents. */
  roomAgents: Schema.optional(Schema.Array(ThreadMoveRoomAgentChoice)),
  /** See OrchestrationThreadMove.family. */
  family: Schema.optional(ThreadMoveFamily),
});

export const ThreadMoveQueuedPayload = Schema.Struct({
  threadId: ThreadId,
  pendingMove: ThreadPendingMove,
});

export const ThreadMoveModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  mode: ThreadPendingMoveMode,
  /** What the stop it plans takes, with what earlier stops took (ThreadPendingMove.interrupted). */
  interrupted: Schema.optional(ThreadMoveInterrupted),
  updatedAt: IsoDateTime,
});

export const ThreadMoveQuiescingPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  /** What the stop it plans takes, with what earlier stops took (ThreadPendingMove.interrupted). */
  interrupted: Schema.optional(ThreadMoveInterrupted),
  updatedAt: IsoDateTime,
});

export const ThreadMoveQueueStatusSetPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  waitsFor: Schema.Array(ThreadMoveWait),
  hold: Schema.NullOr(ThreadMoveHold),
  updatedAt: IsoDateTime,
});

export const ThreadMoveQueueEndedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ThreadMoveRequestId,
  reason: ThreadPendingMoveEndReason,
  /** Why, for `blocked` and `gone`. */
  words: Schema.optional(TrimmedNonEmptyString),
  endedAt: IsoDateTime,
});

export const ThreadMoveProgressedPayload = Schema.Struct({
  threadId: ThreadId,
  transferId: ThreadMoveId,
  phase: ThreadMovePhase,
  sentBytes: Schema.optional(NonNegativeInt),
  totalBytes: Schema.optional(NonNegativeInt),
  /** See the `thread.move.progress` command's `staged`. */
  staged: Schema.optional(Schema.Boolean),
  /** See OrchestrationThreadMove.waitingForTarget. */
  waitingForTarget: Schema.optional(Schema.Boolean),
  updatedAt: IsoDateTime,
});

export const ThreadMoveCancelRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  transferId: ThreadMoveId,
  updatedAt: IsoDateTime,
});

export const ThreadMoveAbortedPayload = Schema.Struct({
  threadId: ThreadId,
  transferId: ThreadMoveId,
  reason: TrimmedNonEmptyString,
  /** See ThreadMoveAbortCode. Absent: recorded before the codes. */
  code: Schema.optional(ThreadMoveAbortCode),
  updatedAt: IsoDateTime,
});

export const ThreadMovedAwayPayload = Schema.Struct({
  threadId: ThreadId,
  transferId: ThreadMoveId,
  movedThreadId: ThreadId,
  movedAt: IsoDateTime,
});

/** What a move that didn't happen owes the thread (OrchestrationThread.moveRestoreOwed); null: paid. */
export const ThreadMoveRestoreSetPayload = Schema.Struct({
  threadId: ThreadId,
  moveRestoreOwed: Schema.NullOr(ThreadMoveRestore),
  updatedAt: IsoDateTime,
});

export const ThreadHistorySeedDeliveredPayload = Schema.Struct({
  threadId: ThreadId,
  /** The message whose send carried the conversation; absent on events from before it was recorded. */
  messageId: Schema.optional(MessageId),
  /** A carried session's turn succeeded: OrchestrationThread.nativeSession becomes `resumed`. */
  nativeSession: Schema.optional(Schema.Literal("resumed")),
  /**
   * A room agent's carried session proved itself: its own nativeSession
   * becomes `resumed`, and the thread's debt is left as it is.
   */
  participantId: Schema.optional(ThreadParticipantId),
  updatedAt: IsoDateTime,
});

export const ThreadRemoteCancelsDeliveredPayload = Schema.Struct({
  threadId: ThreadId,
  requestIds: Schema.Array(ChildRequestId),
  createdAt: IsoDateTime,
});

export const ThreadChildNotesDeliveredPayload = Schema.Struct({
  threadId: ThreadId,
  requestIds: Schema.Array(ChildRequestId),
  createdAt: IsoDateTime,
});

/**
 * Stop, or the thread was wrapped: its delivery epoch moves to
 * `deliveryEpoch`, so no answer asked for before comes back.
 */
/**
 * On a child, server only: a report it owed its parent was dropped, so the
 * owed entry goes (docs/design/agent-autonomy-no-limits.md, rule 7). Never
 * sent on the thread stream: a client built before it would fail to decode
 * the batch. A delivered report removes its entry with `thread.handed-back`.
 */
export const ThreadChildReportDroppedPayload = Schema.Struct({
  threadId: ThreadId,
  owed: OwedReportKey,
  turnId: Schema.NullOr(TurnId),
  createdAt: IsoDateTime,
});

export const ThreadChildDeliveriesCancelledPayload = Schema.Struct({
  threadId: ThreadId,
  deliveryEpoch: NonNegativeInt,
  createdAt: IsoDateTime,
});

/** The user wrote: a lead chat's pass no longer blocks starting threads. */
export const ThreadChildRequestsResetPayload = Schema.Struct({
  threadId: ThreadId,
  /**
   * Only on events written while agents had per-message counts: a turn
   * Threadlines started for the user (a continue at the reset, after a
   * restart or an account switch) reset the counts but kept a pass's block.
   * Such an event now changes nothing. New events never carry it.
   */
  keepsPassBlock: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
});

/**
 * The lead chat's passes. On the lead:
 * `sent` records that one went (it once counted toward a per-message limit,
 * which is gone); `refused` (the
 * passed message could not run, its ceiling was over) leaves `note` for the
 * lead's next turn. On the thread passed to: `started` (the pass started its
 * turn there) blocks its agents from starting threads until the user writes.
 */
export const ThreadLeadPassRecordedPayload = Schema.Struct({
  threadId: ThreadId,
  /**
   * `sent`, `refused` (with the lead's `note`): on the lead. `started`: the
   * pass started its turn in the target. `not-run`: on the target, the pass
   * was refused right before it went to the agent, so its message is
   * `notSent`. (One taken off the queue is marked by that, see
   * withUnqueuedAgentMessage.)
   */
  kind: Schema.Literals(["sent", "refused", "started", "not-run"]),
  /** The pass's message, in the thread it was passed to. */
  messageId: MessageId,
  targetThreadId: ThreadId,
  note: Schema.optional(ChildRequestNote),
  /** A peer's refused delivery is private to its sending session. */
  peerFeedback: Schema.optional(PeerMessageFeedback),
  /** `started`: the pass's ceiling, which now holds the target (`passCeiling`). */
  ceiling: Schema.optional(LeadPassCeiling),
  createdAt: IsoDateTime,
});

/** On a child: its answer from `turnId` went back to its parent. No `updatedAt`. */
export const ThreadHandedBackPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  handedBackAt: IsoDateTime,
  /** A report the child owed went up: its entry on `childRequests.owedReports` goes. */
  owedReport: Schema.optional(OwedReportKey),
});

/** On a child: separated from or put back into its parent's family. No `updatedAt`. */
export const ThreadParentAttachmentSetPayload = Schema.Struct({
  threadId: ThreadId,
  attached: Schema.Boolean,
  attachmentEpoch: NonNegativeInt,
  at: IsoDateTime,
  /**
   * A thread another computer's agent started here becomes the child of
   * that agent's thread, which moved here (ThreadAdoptedFromLink): its
   * parent is `parentThreadId` (no parent turn), it is no longer that
   * computer's (`remoteOrigin` goes), and it works fenced until the user
   * here sends it a message. Absent: only the attachment changes.
   */
  adoptedBy: Schema.optional(
    Schema.Struct({
      parentThreadId: ThreadId,
      fromLink: ThreadAdoptedFromLink,
    }),
  ),
});

/** The user took one picture out of a message they had sent. No `updatedAt`: not work on the thread. */
export const ThreadMessagePictureRemovedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  attachmentId: ChatAttachmentId,
  at: IsoDateTime,
});

/** The user put this thread under another one, or took it out (null). No `updatedAt`: not work on it. */
export const ThreadPlacedPayload = Schema.Struct({
  threadId: ThreadId,
  underThreadId: Schema.NullOr(ThreadId),
  at: IsoDateTime,
});

/** The user's order for the threads under this one. No `updatedAt`, as above. */
export const ThreadChildOrderSetPayload = Schema.Struct({
  threadId: ThreadId,
  childOrder: Schema.Array(ThreadId),
  at: IsoDateTime,
});

export const ThreadRoomContextRecordedPayload = Schema.Struct({
  threadId: ThreadId,
  agentKey: TrimmedNonEmptyString,
  cursor: OrchestrationRoomContextCursor,
  createdAt: IsoDateTime,
});

export const ThreadSentModelRecordedPayload = Schema.Struct({
  threadId: ThreadId,
  agentKey: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  createdAt: IsoDateTime,
});

export const ThreadMetaUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  modelSelection: Schema.optional(ModelSelection),
  branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  worktreePath: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  /**
   * Whose worktree the thread is in from this event on (ThreadWorktreeOrigin);
   * null: its own again, or none. Absent: unchanged.
   */
  worktreeOrigin: Schema.optional(Schema.NullOr(ThreadWorktreeOrigin)),
  /**
   * A moved thread's carried session couldn't be used here
   * (OrchestrationThread.nativeSession). Absent: unchanged.
   */
  nativeSession: Schema.optional(Schema.Literal("fell_back")),
  updatedAt: IsoDateTime,
});

export const ThreadRuntimeModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  updatedAt: IsoDateTime,
});

export const ThreadInteractionModeSetPayload = Schema.Struct({
  threadId: ThreadId,
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  updatedAt: IsoDateTime,
});

export const ThreadMessageSentPayload = Schema.Struct({
  scheduledAttention: Schema.optional(ScheduledAttention),
  threadId: ThreadId,
  messageId: MessageId,
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  skills: Schema.optional(ChatSkillReferenceList),
  /** See OrchestrationMessage.participantId. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** See OrchestrationMessage.sideTurnId. */
  sideTurnId: Schema.optional(SideTurnId),
  /** See OrchestrationMessage.fromAgent and the fields after it. */
  fromAgent: Schema.optional(RoomAgentRef),
  requestId: Schema.optional(RoomAgentRequestId),
  requestKind: Schema.optional(RoomAgentMessageKind),
  reviewInput: Schema.optional(RoomReviewInput),
  invite: Schema.optional(RoomAgentInvite),
  /** See OrchestrationMessage.fromThread. */
  fromThread: Schema.optional(ThreadMessageOrigin),
  /** See MessageAccessFields. */
  ...MessageAccessFields,
  /** See OrchestrationMessage.fromOutside. */
  fromOutside: Schema.optional(OutsideAgentRef),
  /** See OrchestrationMessage.composer. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See OrchestrationMessage.sentFrom. */
  sentFrom: Schema.optional(MessageSentFrom),
  /** See OrchestrationMessage.trigger. */
  trigger: Schema.optional(MessageTrigger),
  /** See OrchestrationMessage.agentModels. Only the write that creates the message counts. */
  agentModels: Schema.optional(Schema.Record(Schema.String, MessageAgentModel)),
  /** See OrchestrationMessage.headline. */
  headline: Schema.optional(Schema.String),
  turnId: Schema.NullOr(TurnId),
  streaming: Schema.Boolean,
  /** See OrchestrationMessage.imported. */
  imported: Schema.optional(Schema.Literal(true)),
  /** See OrchestrationMessage.notSent: an imported message that never reached the agent there. */
  notSent: Schema.optional(Schema.Literal(true)),
  /**
   * An imported room request's end, as it ended where it was made (see
   * OrchestrationMessage.requestOutcome); written only by a move's import.
   */
  requestOutcome: Schema.optional(RoomAgentRequestOutcome),
  requestError: Schema.optional(TrimmedNonEmptyString),
  /** See OrchestrationMessage.afterMove. */
  afterMove: Schema.optional(Schema.Literal(true)),
  pullRequestWatch: Schema.optional(Schema.Literal(true)),
  /** Missing means legacy behavior for events written before assistant
   * segments carried an explicit turn-settlement decision. */
  completesTurn: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

export const ThreadTurnStartRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  /** An automatic choice between accounts never authorizes sending a recap. */
  requireSharedHistory: Schema.optionalKey(Schema.Literal(true)),
  /** Both logins and their shared history must still match when dispatching the turn. */
  usageBinding: Schema.optionalKey(
    Schema.Struct({
      sourceInstanceId: ProviderInstanceId,
      fingerprint: TrimmedNonEmptyString,
      /** A change to the bound account can also be the user's choice or a return after reset. */
      accountPick: Schema.optionalKey(Schema.Literals(["send", "retry", "return"])),
      /** The account the user picked. Until a turn starts, Fable retries decide from it. */
      pickedInstanceId: Schema.optionalKey(ProviderInstanceId),
      /** Original account for a direct handoff that may need to retry before its first turn. */
      manualHandoffFrom: Schema.optionalKey(ProviderInstanceId),
      /** The target is a listed backup, which starts from a recap instead of the history. */
      handoff: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  providerMessageId: Schema.optional(MessageId),
  /**
   * A Retry of a turn that ended with messages of the user's the agent never
   * answered, sent while it ran: they go again with `messageId`'s.
   */
  followUpMessageIds: Schema.optional(Schema.Array(MessageId)),
  modelSelection: Schema.optional(ModelSelection),
  /** The agent this turn is for, in a room. Null or absent: the thread's own agent. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  titleSeed: Schema.optional(TrimmedNonEmptyString),
  runtimeMode: RuntimeMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE))),
  interactionMode: ProviderInteractionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROVIDER_INTERACTION_MODE)),
  ),
  sourceProposedPlan: Schema.optional(SourceProposedPlanReference),
  providerContext: Schema.optional(Schema.String),
  providerAttachments: Schema.optional(Schema.Array(ChatAttachment)),
  skills: Schema.optional(ChatSkillReferenceList),
  /**
   * Rooms: the thread's chain epoch when this turn was asked for. Stop raises
   * it, so a turn whose epoch no longer matches right before it is sent was
   * stopped while it was being prepared.
   */
  chainEpoch: Schema.optional(NonNegativeInt),
  /**
   * Rooms: the turn of the agent that held the thread before this one, when
   * this turn hands the thread to another agent. It must be recorded (its
   * checkpoint captured, or closed for good) before this turn is sent.
   */
  handoverFromTurnId: Schema.optional(TurnId),
  /**
   * Child threads: the turn answers a parent's request, or reads a child's
   * report. A report whose stamps went stale while it was being prepared is
   * not sent.
   */
  fromThread: Schema.optional(ThreadMessageOrigin),
  /** See MessageAccessFields. */
  ...MessageAccessFields,
  /**
   * An outside agent's turn: who, and its ceiling. The provider starts at the
   * mode this event carries, which the decider checked against the ceiling.
   */
  fromOutside: Schema.optional(OutsideTurnOrigin),
  /**
   * A scheduled or event task's run sent the message, into the thread it
   * started or one it continues. Only usage analytics reads it; a retry of
   * the message does not carry it.
   */
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /**
   * A person's own message, sent from the app (its `sentFrom`), starts this
   * turn in a thread that moved here fenced (ThreadMovedFrom.fenced): the
   * fence lifts.
   */
  liftsMoveFence: Schema.optional(Schema.Literal(true)),
  createdAt: IsoDateTime,
  /**
   * The turn owes the thread's parent a report: recorded on
   * `childRequests.owedReports`, keyed by `messageId`, with these stamps.
   * See OwedChildReport.
   */
  owesReport: Schema.optional(OwedReportStamps),
});

export const ThreadFollowUpSubmittedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  messageId: MessageId,
  role: Schema.Literal("user"),
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  skills: Schema.optional(ChatSkillReferenceList),
  /** In a room, the agent being steered: the one holding the session slot. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** See OrchestrationMessage.agentModels. */
  agentModels: Schema.optional(Schema.Record(Schema.String, MessageAgentModel)),
  /** See OrchestrationMessage.composer. */
  composer: Schema.optional(MessageComposer),
  /** See MessagePastedRanges. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See OrchestrationMessage.sentFrom. */
  sentFrom: Schema.optional(MessageSentFrom),
  /** See OrchestrationQueuedFollowUp: kept in case it misses the turn. */
  mayRaiseAccess: Schema.optional(Schema.Literal(false)),
  /** See OrchestrationMessage.fromOutside: an outside agent's answer steered into the turn. */
  fromOutside: Schema.optional(OutsideAgentRef),
  /**
   * The user's message that overtook a continue (OrchestrationQueuedFollowUp
   * .overtakes), steered into that continue's turn: a steer that fails puts
   * it back in the queue rather than lose it.
   */
  overtakes: Schema.optional(MessageId),
  /**
   * Promoted from `queuedFollowUps` by `thread.follow-up.send-now`: if
   * steering fails or misses its turn, the reactor puts the message back in
   * the queue with its saved settings so attachments, skills, and modes are
   * never lost.
   */
  fromQueue: Schema.optional(Schema.Literal(true)),
  modelSelection: Schema.optional(ModelSelection),
  /** See OrchestrationQueuedFollowUp.automaticSwitchFromModel. */
  automaticSwitchFromModel: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  createdAt: IsoDateTime,
});

export const ThreadFollowUpAcceptedPayload = ThreadFollowUpSubmittedPayload;

export const ThreadFollowUpQueuedPayload = Schema.Struct({
  threadId: ThreadId,
  followUp: OrchestrationQueuedFollowUp,
  /** Only the destination changed. Keep the queue in place, even after Stop. */
  redirected: Schema.optional(Schema.Literal(true)),
  /**
   * Written by a moved thread's import: the
   * queue isn't sent on this event; the import's own kick sends its head.
   */
  imported: Schema.optional(Schema.Literal(true)),
});

/** `sent` when its turn started, `cancelled` when the user took it back. */
export const ThreadFollowUpUnqueuedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  reason: Schema.Literals(["sent", "cancelled"]),
  createdAt: IsoDateTime,
});

export const ThreadTurnInterruptRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: Schema.optional(TurnId),
  /** The turn this Stop is for, kept as the session's `stopRequestedTurnId`. */
  stopsTurnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

export const ThreadRealtimeStartRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  outputModality: Schema.optional(Schema.Literals(["audio", "text"])),
  createdAt: IsoDateTime,
});

export const ThreadRealtimeStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

export const ThreadBackgroundTaskStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  taskId: RuntimeTaskId,
  createdAt: IsoDateTime,
});

export const ThreadRealtimeStateSetPayload = Schema.Struct({
  threadId: ThreadId,
  active: Schema.Boolean,
  updatedAt: IsoDateTime,
});

export const ThreadContextCompactRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  createdAt: IsoDateTime,
});

export const ThreadApprovalResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  decision: ProviderApprovalDecision,
  createdAt: IsoDateTime,
});

export const ThreadUserInputResponseRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: ApprovalRequestId,
  answers: ProviderUserInputAnswers,
  /** See ThreadUserInputRespondCommand.unanswered. */
  unanswered: Schema.optional(UserInputUnanswered),
  /** See ThreadUserInputRespondCommand.reply. */
  reply: Schema.optional(UserInputChatReply),
  /** See ThreadUserInputRespondCommand.sentFrom. */
  sentFrom: Schema.optional(MessageSentFrom),
  /** See ThreadUserInputRespondCommand.fromOutside. */
  fromOutside: Schema.optional(OutsideTurnOrigin),
  /** With `fromOutside`: the agent that asked, which the answer may only reach. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  createdAt: IsoDateTime,
});

export const ThreadCheckpointRevertRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  workspaceRestoreConfirmed: Schema.optionalKey(Schema.Boolean),
  files: Schema.optional(Schema.Array(Schema.String)),
  expectedTurnId: Schema.optional(Schema.NullOr(TurnId)),
  expectedCheckpoint: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: IsoDateTime,
});

/** What a revert says beside its turn count. Absent on ones from before it was kept. */
const RevertCutFields = {
  /** The first message the revert removes: everything before it stays. */
  fromMessageId: Schema.optional(MessageId),
  /** Turns kept although they left no checkpoint, so `turnCount` says nothing of them. */
  earlierTurnIds: Schema.optional(Schema.Array(TurnId)),
  /** Messages behind `fromMessageId` that stay: the kept turn they started ran first. */
  keptMessageIds: Schema.optional(Schema.Array(MessageId)),
  /** Messages before `fromMessageId` that go: they waited, and started a removed turn. */
  removedMessageIds: Schema.optional(Schema.Array(MessageId)),
};

export const ThreadRevertedPayload = Schema.Struct({
  threadId: ThreadId,
  /** The checkpoints kept. Turns that left none (no Git yet) are not in it. */
  turnCount: NonNegativeInt,
  ...RevertCutFields,
});

export const ThreadSessionStopRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  /** The turn this Stop is for, kept as the session's `stopRequestedTurnId`. */
  stopsTurnId: Schema.optional(TurnId),
  createdAt: IsoDateTime,
});

/** See OrchestrationWorkflowRunPatch: only what changed. */
export const ThreadWorkflowRunRecordedPayload = Schema.Struct({
  threadId: ThreadId,
  patch: OrchestrationWorkflowRunPatch,
  createdAt: IsoDateTime,
});

export const ThreadSessionSetPayload = Schema.Struct({
  threadId: ThreadId,
  session: OrchestrationSession,
  /**
   * The report the provider-started turn now running owes the thread's
   * parent: added to `childRequests.owedReports`.
   */
  owedReport: Schema.optional(OwedChildReport),
  /** See TurnStartedBy. */
  turnStartedBy: Schema.optional(TurnStartedBy),
  /** See RefusedMove. */
  refusedMove: Schema.optionalKey(RefusedMove),
  /**
   * The message a turn took owed the parent a report: its entry, keyed by
   * the message until now, is keyed by that turn from here on
   * (docs/design/agent-autonomy-no-limits.md, "Restart and turn binding",
   * rule B).
   */
  owedReportBinds: Schema.optional(Schema.Struct({ messageId: MessageId, turnId: TurnId })),
});

/** The user closed this error's notice; see `OrchestrationSession.lastErrorDismissedAt`. */
export const ThreadErrorDismissedPayload = Schema.Struct({
  threadId: ThreadId,
  lastError: TrimmedNonEmptyString,
  lastErrorAt: Schema.NullOr(IsoDateTime),
  dismissedAt: IsoDateTime,
});

/** "Continue at reset" turned on, moved later, or off (null) for the failure `lastErrorAt` names. */
/**
 * A message that never reached the agent is now `notSent` (see
 * OrchestrationMessage.notSent): a "Continue where you left off." the user's
 * own message overtook, or an outside agent's message whose turn never ran
 * (`thread.message.not-run`). The name is the first case's; the event only
 * marks the message, and every client already reads it.
 */
export const ThreadContinueAtResetSkippedPayload = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  skippedAt: IsoDateTime,
});

export const ThreadContinueAtResetSetPayload = Schema.Struct({
  threadId: ThreadId,
  lastErrorAt: IsoDateTime,
  continueAtReset: Schema.NullOr(OrchestrationContinueAtReset),
  updatedAt: IsoDateTime,
});

export const ThreadEffectiveCwdSetPayload = Schema.Struct({
  threadId: ThreadId,
  effectiveCwd: Schema.NullOr(TrimmedNonEmptyString),
  /** Absent on events recorded before cwd source tracking shipped; those were
   *  all session-sourced. A legacy `subagent` value projects as no move. */
  effectiveCwdSource: Schema.optional(ThreadEffectiveCwdSource),
  updatedAt: IsoDateTime,
});

export const ThreadGoalSetRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  objective: Schema.optional(TrimmedNonEmptyString),
  status: Schema.optional(ThreadGoalStatus),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  /** In a room, which agent this goal targets; null for the thread's own agent. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** Threadlines paused or resumed it for a wait, not the user (`thread.goal.wait.sync`). */
  origin: Schema.optional(Schema.Literal("automatic")),
  createdAt: IsoDateTime,
});

export const ThreadGoalClearRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  /** In a room, which agent's goal to clear; absent targets the goal's owner or slot holder. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  createdAt: IsoDateTime,
});

export const ThreadCheckBacksSetPayload = Schema.Struct({
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  checkBacks: Schema.Array(OrchestrationCheckBack),
  updatedAt: IsoDateTime,
});

export const ThreadCheckBackCancelRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  stopBackgroundWork: Schema.Boolean,
  createdAt: IsoDateTime,
});

export const ThreadGoalStateSetPayload = Schema.Struct({
  threadId: ThreadId,
  goal: Schema.NullOr(OrchestrationThreadGoal),
  updatedAt: IsoDateTime,
});

export const ThreadProposedPlanUpsertedPayload = Schema.Struct({
  threadId: ThreadId,
  proposedPlan: OrchestrationProposedPlan,
});

export const ThreadPagePublishedPayload = Schema.Struct({
  threadId: ThreadId,
  page: AgentPagePublication,
  createdAt: IsoDateTime,
});

export const ThreadCommandRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  request: CommandRequestPublication,
  createdAt: IsoDateTime,
});

export const ThreadCommandRequestDismissedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: CommandRequestId,
  dismissed: Schema.Boolean,
  createdAt: IsoDateTime,
});

/** The new request is waiting; the same agent's waiting one is replaced. */
export const ThreadSettingsChangeRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  request: OrchestrationSettingsChangeRequest,
  /** The waiting requests it replaced, so what stands for them can end too. Absent: none. */
  replaces: Schema.optional(Schema.Array(SettingsChangeRequestId)),
});

export const ThreadSettingsChangeClaimedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: SettingsChangeRequestId,
  claim: SettingsChangeClaim,
  claimedAt: IsoDateTime,
});

export const ThreadSettingsChangeSettledPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: SettingsChangeRequestId,
  ending: SettingsChangeEnding,
  detail: Schema.optional(TrimmedNonEmptyString),
  settledAt: IsoDateTime,
});

export const ThreadSettingsChangeDeviceReportedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: SettingsChangeRequestId,
  device: SettingsChangeDeviceReport,
  reportedAt: IsoDateTime,
});

export const ThreadSettingsChangeNotesDeliveredPayload = Schema.Struct({
  threadId: ThreadId,
  requestIds: Schema.Array(SettingsChangeRequestId),
  deliveredAt: IsoDateTime,
});

export const ThreadPeerMessageProposedPayload = Schema.Struct({
  threadId: ThreadId,
  proposal: PeerMessageProposal,
});

export const ThreadPeerMessageResolvedPayload = Schema.Struct({
  threadId: ThreadId,
  receipt: PeerMessageReceipt,
  /** A card from an earlier turn can be answered while a different turn is running. */
  activeTurnId: Schema.optional(Schema.NullOr(TurnId)),
});

export const ThreadPeerMessageNotesDeliveredPayload = Schema.Struct({
  threadId: ThreadId,
  through: NonNegativeInt,
  feedback: Schema.optional(PeerFeedbackAcknowledgement),
});

export const ThreadPeerMessageReceivedPayload = Schema.Struct({
  threadId: ThreadId,
  incoming: PeerMessageIncoming,
});

/** The new request is waiting; the waiting one with the same name and use is replaced. */
export const ThreadSecretRequestCreatedPayload = Schema.Struct({
  threadId: ThreadId,
  request: OrchestrationSecretRequest,
  /** The waiting requests it replaced. Absent: none. */
  replaces: Schema.optional(Schema.Array(SecretRequestId)),
});

export const ThreadSecretRequestClaimedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: SecretRequestId,
  claim: SecretRequestClaim,
  claimedAt: IsoDateTime,
});

export const ThreadSecretRequestSettledPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: SecretRequestId,
  ending: SecretRequestEnding,
  /** Not now records the app that said it, so its retry gets the same answer. */
  claim: Schema.optional(SecretRequestClaim),
  detail: Schema.optional(TrimmedNonEmptyString),
  savedAt: Schema.optional(IsoDateTime),
  expiresAt: Schema.optional(IsoDateTime),
  /** The asking agent was told in this decision, or nobody is left to tell. */
  noted: Schema.optional(Schema.Boolean),
  settledAt: IsoDateTime,
});

export const ThreadSecretRequestRemovedPayload = Schema.Struct({
  threadId: ThreadId,
  requestId: SecretRequestId,
  removedAt: IsoDateTime,
});

export const ThreadSecretRequestNotesDeliveredPayload = Schema.Struct({
  threadId: ThreadId,
  requestIds: Schema.Array(SecretRequestId),
  deliveredAt: IsoDateTime,
});

export const ThreadCommandRunStartedPayload = Schema.Struct({
  threadId: ThreadId,
  run: CommandRunStart,
  createdAt: IsoDateTime,
});

export const ThreadCommandRunUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  progress: CommandRunProgress,
  createdAt: IsoDateTime,
});

/** The output a run left, kept for sending later. Server only: never streamed to clients. */
export const ThreadCommandRunOutputRecordedPayload = Schema.Struct({
  threadId: ThreadId,
  runId: CommandRunId,
  output: Schema.String,
  createdAt: IsoDateTime,
});

export const ThreadDiffStatRebasedPayload = Schema.Struct({
  threadId: ThreadId,
  baselineTurnCount: NonNegativeInt,
  occurredAt: IsoDateTime,
});

export const ThreadVerificationRequestedPayload = Schema.Struct({
  threadId: ThreadId,
  scriptId: Schema.optional(TrimmedNonEmptyString),
  undoTestsOfRunId: Schema.optional(VerificationRunId),
  requestedAt: IsoDateTime,
});

export const ThreadVerificationStartedPayload = Schema.Struct({
  threadId: ThreadId,
  run: OrchestrationVerificationRun,
});

export const ThreadVerificationFinishedPayload = Schema.Struct({
  threadId: ThreadId,
  runId: VerificationRunId,
  turnId: Schema.NullOr(TurnId),
  status: Schema.Literals(["passed", "failed"]),
  finishedAt: IsoDateTime,
  durationMs: NonNegativeInt,
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  outputTail: Schema.NullOr(Schema.String),
  willRetry: Schema.Boolean,
  retryMessageId: Schema.optional(Schema.NullOr(MessageId)),
  exhaustedReason: Schema.optional(Schema.NullOr(VerificationExhaustedReason)),
  failureCause: Schema.optional(Schema.NullOr(VerificationFailureCause)),
  maxRetries: Schema.optional(NonNegativeInt),
  checks: Schema.optional(Schema.Array(OrchestrationVerificationCheck)),
  code: Schema.optional(VerificationCode),
  /** Set when the same run is recorded again because the user kept its test edits. */
  testsDecision: Schema.optional(VerificationTestsDecision),
  /** Set when the same run is recorded again because undoing its test edits failed. */
  testsUndoFailed: Schema.optional(TrimmedNonEmptyString),
});

export const ThreadVerificationSkippedPayload = Schema.Struct({
  threadId: ThreadId,
  run: OrchestrationVerificationRun,
});

export const ThreadVerificationCancelledPayload = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(VerificationRunId),
  reason: Schema.Literals(["cancelled", "server_restart"]),
  cancelledAt: IsoDateTime,
});

export const ThreadVerificationRetryFailedPayload = Schema.Struct({
  threadId: ThreadId,
  runId: VerificationRunId,
  turnId: Schema.NullOr(TurnId),
  retryMessageId: MessageId,
  reason: Schema.Literals(["provider_failed", "cancelled"]),
  detail: Schema.optional(TrimmedNonEmptyString),
  failedAt: IsoDateTime,
});

export const ThreadVerificationPauseSetPayload = Schema.Struct({
  threadId: ThreadId,
  paused: Schema.Boolean,
  updatedAt: IsoDateTime,
});

export const ThreadTurnDiffCompletedPayload = Schema.Struct({
  quietFollowUp: Schema.optional(Schema.Literal(true)),
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  /** See OrchestrationCheckpointSummary.threadDiffStat. */
  threadDiffStat: Schema.optional(OrchestrationThreadDiffStat),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
  completesTurn: Schema.optional(Schema.Boolean),
});

/** See ThreadOutsideWorkClearCommand. */
export const ThreadOutsideWorkClearedPayload = Schema.Struct({
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  clearedAt: IsoDateTime,
});

/** See ThreadTurnCompleteCommand. Only ever settles the turn it names while it runs. */
export const ThreadTurnCompletedPayload = Schema.Struct({
  quietFollowUp: Schema.optional(Schema.Literal(true)),
  threadId: ThreadId,
  turnId: TurnId,
  state: OrchestrationTurnEndState,
  completedAt: IsoDateTime,
});

export const ThreadTurnDiffSummaryUpdatedPayload = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  files: Schema.Array(OrchestrationCheckpointFile),
  updatedAt: IsoDateTime,
});

export const ThreadActivityAppendedPayload = Schema.Struct({
  threadId: ThreadId,
  activity: OrchestrationThreadActivity,
});

export const OrchestrationEventMetadata = Schema.Struct({
  providerTurnId: Schema.optional(TrimmedNonEmptyString),
  providerItemId: Schema.optional(ProviderItemId),
  adapterKey: Schema.optional(TrimmedNonEmptyString),
  requestId: Schema.optional(ApprovalRequestId),
  ingestedAt: Schema.optional(IsoDateTime),
});
export type OrchestrationEventMetadata = typeof OrchestrationEventMetadata.Type;

const EventBaseFields = {
  sequence: NonNegativeInt,
  eventId: EventId,
  aggregateKind: OrchestrationAggregateKind,
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  metadata: OrchestrationEventMetadata,
} as const;

export const OrchestrationEvent = Schema.Union([
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.created"),
    payload: ProjectCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.meta-updated"),
    payload: ProjectMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("project.deleted"),
    payload: ProjectDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.created"),
    payload: ThreadCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.deleted"),
    payload: ThreadDeletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.archived"),
    payload: ThreadArchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unarchived"),
    payload: ThreadUnarchivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pinned"),
    payload: ThreadPinnedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.unpinned"),
    payload: ThreadUnpinnedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pull-request-automation-changed"),
    payload: ThreadPullRequestAutomationChangedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pull-request-linked"),
    payload: ThreadPullRequestLinkedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.pull-request-dismissed"),
    payload: ThreadPullRequestDismissedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.done-override-set"),
    payload: ThreadDoneOverrideSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.seen-set"),
    payload: ThreadSeenSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.participant-added"),
    payload: ThreadParticipantAddedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.participant-updated"),
    payload: ThreadParticipantUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.participant-removed"),
    payload: ThreadParticipantRemovedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.side-turn-started"),
    payload: ThreadSideTurnStartedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.side-turn-interrupt-requested"),
    payload: ThreadSideTurnInterruptRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.side-turn-running"),
    payload: ThreadSideTurnRunningPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.side-turn-settled"),
    payload: ThreadSideTurnSettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.room-context-recorded"),
    payload: ThreadRoomContextRecordedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.sent-model-recorded"),
    payload: ThreadSentModelRecordedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.agent-request-submitted"),
    payload: ThreadAgentRequestSubmittedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.agent-request-updated"),
    payload: ThreadAgentRequestUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.agent-request-settled"),
    payload: ThreadAgentRequestSettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.agent-requests-held"),
    payload: ThreadAgentRequestsHeldPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.agent-requests-reset"),
    payload: ThreadAgentRequestsResetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-request-submitted"),
    payload: ThreadChildRequestSubmittedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-request-updated"),
    payload: ThreadChildRequestUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-request-settled"),
    payload: ThreadChildRequestSettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-notes-delivered"),
    payload: ThreadChildNotesDeliveredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-deliveries-cancelled"),
    payload: ThreadChildDeliveriesCancelledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-requests-reset"),
    payload: ThreadChildRequestsResetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-report-dropped"),
    payload: ThreadChildReportDroppedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.lead-pass-recorded"),
    payload: ThreadLeadPassRecordedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.remote-child-updated"),
    payload: ThreadRemoteChildUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.remote-cancels-delivered"),
    payload: ThreadRemoteCancelsDeliveredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-started"),
    payload: ThreadMoveStartedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-queued"),
    payload: ThreadMoveQueuedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-mode-set"),
    payload: ThreadMoveModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-quiescing"),
    payload: ThreadMoveQuiescingPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-queue-status-set"),
    payload: ThreadMoveQueueStatusSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-queue-ended"),
    payload: ThreadMoveQueueEndedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-progressed"),
    payload: ThreadMoveProgressedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-cancel-requested"),
    payload: ThreadMoveCancelRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-aborted"),
    payload: ThreadMoveAbortedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.moved-away"),
    payload: ThreadMovedAwayPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.move-restore-set"),
    payload: ThreadMoveRestoreSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.history-seed-delivered"),
    payload: ThreadHistorySeedDeliveredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.remote-cancel-queued"),
    payload: ThreadRemoteCancelQueuedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.handed-back"),
    payload: ThreadHandedBackPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.parent-attachment-set"),
    payload: ThreadParentAttachmentSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.message-picture-removed"),
    payload: ThreadMessagePictureRemovedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.placed"),
    payload: ThreadPlacedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.child-order-set"),
    payload: ThreadChildOrderSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.meta-updated"),
    payload: ThreadMetaUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.runtime-mode-set"),
    payload: ThreadRuntimeModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.interaction-mode-set"),
    payload: ThreadInteractionModeSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.message-sent"),
    payload: ThreadMessageSentPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-start-requested"),
    payload: ThreadTurnStartRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-submitted"),
    payload: ThreadFollowUpSubmittedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-accepted"),
    payload: ThreadFollowUpAcceptedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-queued"),
    payload: ThreadFollowUpQueuedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.follow-up-unqueued"),
    payload: ThreadFollowUpUnqueuedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-interrupt-requested"),
    payload: ThreadTurnInterruptRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.realtime-start-requested"),
    payload: ThreadRealtimeStartRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.realtime-stop-requested"),
    payload: ThreadRealtimeStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.background-task-stop-requested"),
    payload: ThreadBackgroundTaskStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.realtime-state-set"),
    payload: ThreadRealtimeStateSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.context-compact-requested"),
    payload: ThreadContextCompactRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.approval-response-requested"),
    payload: ThreadApprovalResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.user-input-response-requested"),
    payload: ThreadUserInputResponseRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.checkpoint-revert-requested"),
    payload: ThreadCheckpointRevertRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.reverted"),
    payload: ThreadRevertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-stop-requested"),
    payload: ThreadSessionStopRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.session-set"),
    payload: ThreadSessionSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.error-dismissed"),
    payload: ThreadErrorDismissedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.continue-at-reset-set"),
    payload: ThreadContinueAtResetSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.continue-at-reset-skipped"),
    payload: ThreadContinueAtResetSkippedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.effective-cwd-set"),
    payload: ThreadEffectiveCwdSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.check-backs-set"),
    payload: ThreadCheckBacksSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.check-back-cancel-requested"),
    payload: ThreadCheckBackCancelRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.goal-set-requested"),
    payload: ThreadGoalSetRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.goal-clear-requested"),
    payload: ThreadGoalClearRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.goal-state-set"),
    payload: ThreadGoalStateSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.proposed-plan-upserted"),
    payload: ThreadProposedPlanUpsertedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.page-published"),
    payload: ThreadPagePublishedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.command-requested"),
    payload: ThreadCommandRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.command-request-dismissed"),
    payload: ThreadCommandRequestDismissedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.settings-change-requested"),
    payload: ThreadSettingsChangeRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.settings-change-claimed"),
    payload: ThreadSettingsChangeClaimedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.settings-change-settled"),
    payload: ThreadSettingsChangeSettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.settings-change-device-reported"),
    payload: ThreadSettingsChangeDeviceReportedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.settings-change-notes-delivered"),
    payload: ThreadSettingsChangeNotesDeliveredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.peer-message-proposed"),
    payload: ThreadPeerMessageProposedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.peer-message-resolved"),
    payload: ThreadPeerMessageResolvedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.peer-message-notes-delivered"),
    payload: ThreadPeerMessageNotesDeliveredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.peer-message-received"),
    payload: ThreadPeerMessageReceivedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.secret-request-created"),
    payload: ThreadSecretRequestCreatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.secret-request-claimed"),
    payload: ThreadSecretRequestClaimedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.secret-request-settled"),
    payload: ThreadSecretRequestSettledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.secret-request-removed"),
    payload: ThreadSecretRequestRemovedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.secret-request-notes-delivered"),
    payload: ThreadSecretRequestNotesDeliveredPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.command-run-started"),
    payload: ThreadCommandRunStartedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.command-run-updated"),
    payload: ThreadCommandRunUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.command-run-output-recorded"),
    payload: ThreadCommandRunOutputRecordedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-diff-completed"),
    payload: ThreadTurnDiffCompletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-diff-summary-updated"),
    payload: ThreadTurnDiffSummaryUpdatedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.turn-completed"),
    payload: ThreadTurnCompletedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.outside-work-cleared"),
    payload: ThreadOutsideWorkClearedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.diffstat-rebased"),
    payload: ThreadDiffStatRebasedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.verification-requested"),
    payload: ThreadVerificationRequestedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.verification-started"),
    payload: ThreadVerificationStartedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.verification-finished"),
    payload: ThreadVerificationFinishedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.verification-skipped"),
    payload: ThreadVerificationSkippedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.verification-cancelled"),
    payload: ThreadVerificationCancelledPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.verification-retry-failed"),
    payload: ThreadVerificationRetryFailedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.verification-pause-set"),
    payload: ThreadVerificationPauseSetPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.activity-appended"),
    payload: ThreadActivityAppendedPayload,
  }),
  Schema.Struct({
    ...EventBaseFields,
    type: Schema.Literal("thread.workflow-run-recorded"),
    payload: ThreadWorkflowRunRecordedPayload,
  }),
]);
export type OrchestrationEvent = typeof OrchestrationEvent.Type;

export const OrchestrationThreadStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: OrchestrationThreadDetailSnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("event"),
    event: OrchestrationEvent,
  }),
]);
export type OrchestrationThreadStreamItem = typeof OrchestrationThreadStreamItem.Type;

export const OrchestrationCommandReceiptStatus = Schema.Literals(["accepted", "rejected"]);
export type OrchestrationCommandReceiptStatus = typeof OrchestrationCommandReceiptStatus.Type;

export const TurnCountRange = Schema.Struct({
  fromTurnCount: NonNegativeInt,
  toTurnCount: NonNegativeInt,
}).check(
  Schema.makeFilter(
    (input) =>
      input.fromTurnCount <= input.toTurnCount ||
      new SchemaIssue.InvalidValue({
        message: "fromTurnCount must be less than or equal to toTurnCount",
      }),
    { identifier: "OrchestrationTurnDiffRange" },
  ),
);

export const ThreadTurnDiff = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    diff: Schema.String,
  }),
  { unsafePreserveChecks: true },
);

export const ProviderSessionRuntimeStatus = Schema.Literals([
  "starting",
  "running",
  "stopped",
  "error",
]);
export type ProviderSessionRuntimeStatus = typeof ProviderSessionRuntimeStatus.Type;

const ProjectionThreadTurnStatus = Schema.Literals([
  "running",
  "completed",
  "interrupted",
  "error",
]);
export type ProjectionThreadTurnStatus = typeof ProjectionThreadTurnStatus.Type;

const ProjectionCheckpointRow = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type ProjectionCheckpointRow = typeof ProjectionCheckpointRow.Type;

export const ProjectionPendingApprovalStatus = Schema.Literals(["pending", "resolved"]);
export type ProjectionPendingApprovalStatus = typeof ProjectionPendingApprovalStatus.Type;

export const ProjectionPendingApprovalDecision = Schema.NullOr(ProviderApprovalDecision);
export type ProjectionPendingApprovalDecision = typeof ProjectionPendingApprovalDecision.Type;

export const DispatchResult = Schema.Struct({
  sequence: NonNegativeInt,
});
export type DispatchResult = typeof DispatchResult.Type;

export const OrchestrationGetTurnDiffInput = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  }),
  { unsafePreserveChecks: true },
);
export type OrchestrationGetTurnDiffInput = typeof OrchestrationGetTurnDiffInput.Type;

export const OrchestrationGetTurnDiffResult = ThreadTurnDiff;
export type OrchestrationGetTurnDiffResult = typeof OrchestrationGetTurnDiffResult.Type;

export const OrchestrationGetFullThreadDiffInput = Schema.Struct({
  threadId: ThreadId,
  toTurnCount: NonNegativeInt,
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetFullThreadDiffInput = typeof OrchestrationGetFullThreadDiffInput.Type;

export const OrchestrationGetFullThreadDiffResult = ThreadTurnDiff;
export type OrchestrationGetFullThreadDiffResult = typeof OrchestrationGetFullThreadDiffResult.Type;

/**
 * Which snapshots a file read compares, the same two the Diff tab offers: one
 * turn's own change (`turn`), or everything since the thread began (`thread`,
 * "All chat changes"). They can name the same turns and still differ, since a
 * single turn starts from the snapshot taken just before it ran.
 */
export const OrchestrationTurnFileRange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("turn"), turnCount: PositiveInt }),
  Schema.Struct({ kind: Schema.Literal("thread"), toTurnCount: PositiveInt }),
]);
export type OrchestrationTurnFileRange = typeof OrchestrationTurnFileRange.Type;

/** One file of a thread's change, as it was before or after `range`. */
export const OrchestrationGetTurnFileInput = Schema.Struct({
  threadId: ThreadId,
  range: OrchestrationTurnFileRange,
  side: Schema.Literals(["before", "after"]),
  /** Repository-root-relative, as the turn's patch names it. */
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  /**
   * The file's name before a rename, as the patch shows it. Read for `before`
   * only when the thread's own records don't name one (turns recorded before
   * renames were kept).
   */
  previousPath: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(4096))),
});
export type OrchestrationGetTurnFileInput = typeof OrchestrationGetTurnFileInput.Type;

export const OrchestrationGetTurnFileResult = ProjectRevisionFileResult;
export type OrchestrationGetTurnFileResult = typeof OrchestrationGetTurnFileResult.Type;

export const OrchestrationMediaKind = Schema.Literals(["picture", "video", "audio", "document"]);
export type OrchestrationMediaKind = typeof OrchestrationMediaKind.Type;

/**
 * A picture, video, sound or document one thread's turns created or changed,
 * folded over the thread's turns: the latest turn that touched it, and whether
 * the thread created it. Files the thread later deleted, and files outside the
 * thread's folder, are not listed.
 */
export const OrchestrationProjectMediaEntry = Schema.Struct({
  threadId: ThreadId,
  threadTitle: Schema.String,
  /** The thread's folder: its worktree, or the project's. */
  cwd: TrimmedNonEmptyString,
  /** Inside `cwd`, for reading the file as it is now. */
  relativePath: TrimmedNonEmptyString,
  /** As the turn's patch names it (repository-root-relative), for getTurnFile. */
  repositoryPath: TrimmedNonEmptyString,
  mediaKind: OrchestrationMediaKind,
  /** `added` when the thread created the file. Turns recorded before new files
   *  were told apart read as `modified`. */
  change: Schema.Literals(["added", "modified"]),
  turnId: TurnId,
  checkpointTurnCount: PositiveInt,
  changedAt: IsoDateTime,
  /** The reply of the turn that last changed it, to jump to in the chat. */
  assistantMessageId: Schema.NullOr(MessageId),
  /** Bytes on disk when listed. Files no longer on disk are not listed. */
  size: NonNegativeInt,
  /** Changes whenever the file on disk does, size or not; opaque. */
  version: TrimmedNonEmptyString,
});
export type OrchestrationProjectMediaEntry = typeof OrchestrationProjectMediaEntry.Type;

/**
 * How to read a picture or file shared in a chat. `attachment` reads through
 * `attachments.read`; `file` is an absolute path on the server's machine, read
 * through `projects.readFile` from the thread's folder as the chat reads it;
 * `inline` bytes sit in the chat and come from `orchestration.readChatMedia`;
 * `remote` is an `http(s)` picture the client loads as the chat does.
 */
export const OrchestrationChatMediaSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("attachment"), attachment: ChatAttachment }),
  Schema.Struct({ kind: Schema.Literal("file"), path: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("inline"), mimeType: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("remote"), url: TrimmedNonEmptyString }),
]);
export type OrchestrationChatMediaSource = typeof OrchestrationChatMediaSource.Type;

/** Where in the chat it showed: your attachment, a tool step, or an agent's reply. */
export const OrchestrationChatMediaOrigin = Schema.Literals(["attached", "tool", "reply"]);
export type OrchestrationChatMediaOrigin = typeof OrchestrationChatMediaOrigin.Type;

/**
 * A picture the chat showed, or a picture or PDF you attached: the Media
 * tab's "Shared in chat". Listed once, at the newest place it showed.
 */
export const OrchestrationChatMediaEntry = Schema.Struct({
  /** Stable while the chat keeps it; opaque. */
  id: TrimmedNonEmptyString,
  threadId: ThreadId,
  threadTitle: Schema.String,
  /** The thread's folder, which `file` paths are read from. */
  cwd: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  mediaKind: OrchestrationMediaKind,
  origin: OrchestrationChatMediaOrigin,
  source: OrchestrationChatMediaSource,
  sharedAt: IsoDateTime,
  /** The message to jump to in the chat, when there is one. */
  messageId: Schema.NullOr(MessageId),
  /** Bytes when known; 0 for a `remote` picture. */
  size: NonNegativeInt,
  /** Changes whenever the bytes may have; opaque. */
  version: TrimmedNonEmptyString,
});
export type OrchestrationChatMediaEntry = typeof OrchestrationChatMediaEntry.Type;

const decodeChatMediaEntryExit = Schema.decodeUnknownExit(OrchestrationChatMediaEntry);

/** Chat entries a later server may shape differently are left out, never the
 *  whole listing with them. */
export const OrchestrationChatMediaEntryListLenient = Schema.Array(Schema.Unknown).pipe(
  Schema.decodeTo(
    Schema.Array(OrchestrationChatMediaEntry),
    SchemaTransformation.transformEffect({
      decode: (entries) =>
        Effect.succeed(
          entries.filter((entry) =>
            Exit.isSuccess(decodeChatMediaEntryExit(entry)),
          ) as ReadonlyArray<typeof OrchestrationChatMediaEntry.Encoded>,
        ),
      encode: (entries) => Effect.succeed(entries as ReadonlyArray<unknown>),
    }),
  ),
);

export const OrchestrationListProjectMediaInput = Schema.Struct({
  projectId: ProjectId,
  /** Only this thread's media. */
  threadId: Schema.optionalKey(ThreadId),
  /** Also list what was shared in chat. A server that predates it ignores the
   *  flag and answers without `chat`. */
  includeChat: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationListProjectMediaInput = typeof OrchestrationListProjectMediaInput.Type;

/** Newest change first. `truncated` when older entries were left off. */
export const OrchestrationListProjectMediaResult = Schema.Struct({
  entries: Schema.Array(OrchestrationProjectMediaEntry),
  truncated: Schema.Boolean,
  /** With `includeChat`: newest first. Absent from servers that predate it. */
  chat: Schema.optionalKey(OrchestrationChatMediaEntryListLenient),
  /** Older chat entries were left off. */
  chatTruncated: Schema.optionalKey(Schema.Boolean),
  /** Older chats are still being looked through, so more may appear. */
  chatIndexing: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationListProjectMediaResult = typeof OrchestrationListProjectMediaResult.Type;

export const OrchestrationReadChatMediaInput = Schema.Struct({
  threadId: ThreadId,
  /** An `inline` entry's `id`. */
  mediaId: TrimmedNonEmptyString,
});
export type OrchestrationReadChatMediaInput = typeof OrchestrationReadChatMediaInput.Type;

/** The bytes of a picture shown inline in the chat; `missing` once the chat
 *  no longer holds it. */
export const OrchestrationReadChatMediaResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("image"),
    mimeType: TrimmedNonEmptyString,
    base64: Schema.String,
    size: NonNegativeInt,
  }),
  Schema.Struct({ kind: Schema.Literal("missing") }),
]);
export type OrchestrationReadChatMediaResult = typeof OrchestrationReadChatMediaResult.Type;

export const OrchestrationRevertPlanMode = Schema.Literals(["workspace", "selective"]);
export type OrchestrationRevertPlanMode = typeof OrchestrationRevertPlanMode.Type;

export const OrchestrationRevertConflictReason = Schema.Literals([
  "changed-after-thread",
  "interleaved",
  "unsupported",
]);
export type OrchestrationRevertConflictReason = typeof OrchestrationRevertConflictReason.Type;

export const OrchestrationRevertPlanConflict = Schema.Struct({
  path: TrimmedNonEmptyString,
  reason: OrchestrationRevertConflictReason,
});
export type OrchestrationRevertPlanConflict = typeof OrchestrationRevertPlanConflict.Type;

export const OrchestrationGetRevertPlanInput = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
});
export type OrchestrationGetRevertPlanInput = typeof OrchestrationGetRevertPlanInput.Type;

/**
 * Dry-run preview of a checkpoint revert: what would be restored, what would
 * be left untouched, and which restore strategy applies. Computed without
 * modifying the workspace.
 */
export const OrchestrationRevertPlan = Schema.Struct({
  threadId: ThreadId,
  turnCount: NonNegativeInt,
  currentTurnCount: NonNegativeInt,
  mode: OrchestrationRevertPlanMode,
  /**
   * Every file a selective revert can touch, on disk or staged. Names a rename
   * ties together are one choice. Absent from older servers.
   */
  files: Schema.optionalKey(Schema.Array(Schema.Array(Schema.String))),
  /** The latest turn: the revert is refused once there is another. */
  expectedTurnId: Schema.optional(Schema.NullOr(TurnId)),
  /** The thread's latest snapshot, null when it is missing. The same turn can get a later one. */
  expectedCheckpoint: Schema.optional(Schema.NullOr(Schema.String)),
  /** The paths to start with checked: the agent reported editing them. */
  revertPaths: Schema.Array(TrimmedNonEmptyString),
  revertFileCount: NonNegativeInt,
  /** Conflicting paths left untouched (capped for transport). */
  conflicts: Schema.Array(OrchestrationRevertPlanConflict),
  conflictCount: NonNegativeInt,
  /** Changed paths not attributed to this thread; always preserved. */
  unattributedPathCount: NonNegativeInt,
  /** False when no live provider session exists to roll conversation state back. */
  hasProviderSession: Schema.Boolean,
});
export type OrchestrationRevertPlan = typeof OrchestrationRevertPlan.Type;

export const OrchestrationGetRevertPlanResult = OrchestrationRevertPlan;
export type OrchestrationGetRevertPlanResult = typeof OrchestrationGetRevertPlanResult.Type;

export const ORCHESTRATION_THREAD_SEARCH_MAX_QUERY_CHARS = 256;
export const ORCHESTRATION_THREAD_SEARCH_MAX_PROJECTS = 200;
export const ORCHESTRATION_THREAD_SEARCH_MAX_LIMIT = 100;

export const OrchestrationThreadSearchInput = Schema.Struct({
  /** The palette also requests archived results, with a separate limit. */
  includeArchived: Schema.optionalKey(Schema.Boolean),
  query: TrimmedNonEmptyString.check(
    Schema.isMaxLength(ORCHESTRATION_THREAD_SEARCH_MAX_QUERY_CHARS),
  ),
  projectIds: Schema.optionalKey(
    Schema.Array(ProjectId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(ORCHESTRATION_THREAD_SEARCH_MAX_PROJECTS),
    ),
  ),
  limit: PositiveInt.check(Schema.isLessThanOrEqualTo(ORCHESTRATION_THREAD_SEARCH_MAX_LIMIT)),
});
export type OrchestrationThreadSearchInput = typeof OrchestrationThreadSearchInput.Type;

export const OrchestrationThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  role: OrchestrationMessageRole,
  snippet: Schema.String,
  /** Lower scores represent stronger phrase and proximity matches. */
  score: NonNegativeInt,
});
export type OrchestrationThreadSearchMatch = typeof OrchestrationThreadSearchMatch.Type;

export const ArchivedThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  archivedAt: Schema.String,
  message: Schema.optionalKey(OrchestrationThreadSearchMatch),
});
export type ArchivedThreadSearchMatch = typeof ArchivedThreadSearchMatch.Type;

export const OrchestrationReadArchivedThreadInput = Schema.Struct({ threadId: ThreadId });
export type OrchestrationReadArchivedThreadInput = typeof OrchestrationReadArchivedThreadInput.Type;
export const OrchestrationReadArchivedThreadResult = Schema.Struct({
  messages: Schema.Array(OrchestrationMessage),
});
export type OrchestrationReadArchivedThreadResult =
  typeof OrchestrationReadArchivedThreadResult.Type;

export const OrchestrationThreadSearchResult = Schema.Struct({
  archivedThreads: Schema.optionalKey(Schema.Array(ArchivedThreadSearchMatch)),
  matches: Schema.Array(OrchestrationThreadSearchMatch),
  truncated: Schema.Boolean,
});
export type OrchestrationThreadSearchResult = typeof OrchestrationThreadSearchResult.Type;

/**
 * One finished turn's activity, in thread order. The thread detail stream
 * carries only the newest `MAX_THREAD_ACTIVITIES` rows, so a long thread's
 * older turns arrive without their steps; the chat asks for them turn by turn
 * as the reader scrolls back to them.
 */
export const OrchestrationGetTurnActivitiesInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  /** See OrchestrationSubscribeThreadInput.acceptsPayloadRefs. */
  acceptsPayloadRefs: Schema.optionalKey(Schema.Boolean),
  /** See OrchestrationSubscribeThreadInput.acceptsStoredPictures. */
  acceptsStoredPictures: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetTurnActivitiesInput = typeof OrchestrationGetTurnActivitiesInput.Type;

export const OrchestrationGetTurnActivitiesResult = Schema.Struct({
  activities: Schema.Array(OrchestrationThreadActivity),
  /** See OrchestrationThreadDetailSnapshot.sharedPayloadValues. */
  sharedPayloadValues: Schema.optionalKey(Schema.Literal(true)),
});
export type OrchestrationGetTurnActivitiesResult = typeof OrchestrationGetTurnActivitiesResult.Type;

/**
 * The user is typing a message for this agent: start its stopped session in
 * the background, as the message would. A hint
 * only: nothing is recorded, and the server ignores it whenever an early
 * start doesn't apply.
 */
export const OrchestrationWarmUpTurnInput = Schema.Struct({
  threadId: ThreadId,
  /** The room agent the message is for. Null: the thread's own agent. */
  participantId: Schema.NullOr(ThreadParticipantId),
  /** What the message would run on, as the composer would send it. */
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  /** Interaction mode currently selected in the composer (default or plan). */
  interactionMode: Schema.optional(ProviderInteractionMode),
  /** Present when typing in a local draft that does not exist on the server yet. */
  draft: Schema.optional(
    Schema.Struct({
      projectId: ProjectId,
      worktreeBaseBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
    }),
  ),
});
export type OrchestrationWarmUpTurnInput = typeof OrchestrationWarmUpTurnInput.Type;

export const OrchestrationReplayEventsInput = Schema.Struct({
  fromSequenceExclusive: NonNegativeInt,
});
export type OrchestrationReplayEventsInput = typeof OrchestrationReplayEventsInput.Type;

const OrchestrationReplayEventsResult = Schema.Array(OrchestrationEvent);
export type OrchestrationReplayEventsResult = typeof OrchestrationReplayEventsResult.Type;

export const OrchestrationOrphanedWorktreeEstimate = Schema.Struct({
  worktreePath: TrimmedNonEmptyString,
  projectCwd: TrimmedNonEmptyString,
  /** Logical file contents size in bytes, or null when not requested or unreadable. */
  bytes: Schema.NullOr(NonNegativeInt),
  bytesPartial: Schema.Boolean,
  threadIds: Schema.Array(ThreadId),
});
export type OrchestrationOrphanedWorktreeEstimate =
  typeof OrchestrationOrphanedWorktreeEstimate.Type;

export const OrchestrationEstimateThreadStorageInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId),
  includeWorktrees: Schema.optional(Schema.Boolean),
});
export type OrchestrationEstimateThreadStorageInput =
  typeof OrchestrationEstimateThreadStorageInput.Type;

export const OrchestrationEstimateThreadStorageResult = Schema.Struct({
  estimateToken: TrimmedNonEmptyString,
  threadCount: NonNegativeInt,
  fileBytes: NonNegativeInt,
  databaseBytes: NonNegativeInt,
  databaseBytesPartial: Schema.Boolean,
  databaseAutoReclaimsSpace: Schema.Boolean,
  unmeasuredProviderCount: NonNegativeInt,
  orphanedWorktrees: Schema.Array(OrchestrationOrphanedWorktreeEstimate),
});
export type OrchestrationEstimateThreadStorageResult =
  typeof OrchestrationEstimateThreadStorageResult.Type;

export const OrchestrationMeasureDeletedThreadRecoveryInput = Schema.Struct({
  estimateToken: TrimmedNonEmptyString,
  deletedThreadIds: Schema.Array(ThreadId),
  removedWorktreePaths: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type OrchestrationMeasureDeletedThreadRecoveryInput =
  typeof OrchestrationMeasureDeletedThreadRecoveryInput.Type;

export const OrchestrationMeasureDeletedThreadRecoveryResult = Schema.Struct({
  verified: Schema.Boolean,
  freedFileBytes: NonNegativeInt,
  pendingFileBytes: NonNegativeInt,
  remainingFileBytes: NonNegativeInt,
  clearedDatabaseBytes: NonNegativeInt,
  queuedDatabaseBytes: NonNegativeInt,
  databaseBytesPartial: Schema.Boolean,
  databaseAutoReclaimsSpace: Schema.Boolean,
  removedWorktreeCount: NonNegativeInt,
  removedWorktreeBytes: NonNegativeInt,
  removedWorktreeBytesPartial: Schema.Boolean,
  removedWorktreeBytesUnknownCount: NonNegativeInt,
  unmeasuredProviderCount: NonNegativeInt,
});
export type OrchestrationMeasureDeletedThreadRecoveryResult =
  typeof OrchestrationMeasureDeletedThreadRecoveryResult.Type;

export const OrchestrationRpcSchemas = {
  dispatchCommand: {
    input: ClientOrchestrationCommand,
    output: DispatchResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  getTurnFile: {
    input: OrchestrationGetTurnFileInput,
    output: OrchestrationGetTurnFileResult,
  },
  listProjectMedia: {
    input: OrchestrationListProjectMediaInput,
    output: OrchestrationListProjectMediaResult,
  },
  readChatMedia: {
    input: OrchestrationReadChatMediaInput,
    output: OrchestrationReadChatMediaResult,
  },
  getRevertPlan: {
    input: OrchestrationGetRevertPlanInput,
    output: OrchestrationGetRevertPlanResult,
  },
  readArchivedThread: {
    input: OrchestrationReadArchivedThreadInput,
    output: OrchestrationReadArchivedThreadResult,
  },
  searchThreads: {
    input: OrchestrationThreadSearchInput,
    output: OrchestrationThreadSearchResult,
  },
  getTurnActivities: {
    input: OrchestrationGetTurnActivitiesInput,
    output: OrchestrationGetTurnActivitiesResult,
  },
  replayEvents: {
    input: OrchestrationReplayEventsInput,
    output: OrchestrationReplayEventsResult,
  },
  getArchivedShellSnapshot: {
    input: Schema.Struct({}),
    output: OrchestrationShellSnapshot,
  },
  estimateThreadStorage: {
    input: OrchestrationEstimateThreadStorageInput,
    output: OrchestrationEstimateThreadStorageResult,
  },
  measureDeletedThreadRecovery: {
    input: OrchestrationMeasureDeletedThreadRecoveryInput,
    output: OrchestrationMeasureDeletedThreadRecoveryResult,
  },
  subscribeThread: {
    input: OrchestrationSubscribeThreadInput,
    output: OrchestrationThreadStreamItem,
  },
  subscribeShell: {
    input: Schema.Struct({}),
    output: OrchestrationShellStreamItem,
  },
} as const;

export class OrchestrationGetSnapshotError extends Schema.TaggedError<OrchestrationGetSnapshotError>()(
  "OrchestrationGetSnapshotError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Why the decider refused a command, for a caller that acts on the reason
 * rather than showing the words. An outside agent's turn:
 * `thread_busy`, the thread has a turn
 * running or about to start, or waits on the user; `above_ceiling`, its
 * access is above what the agent may use.
 */
export const OrchestrationCommandRefusal = Schema.Literals([
  "thread_busy",
  "above_ceiling",
  "archive_changed",
  "usage_routing",
]);
export type OrchestrationCommandRefusal = typeof OrchestrationCommandRefusal.Type;

export class OrchestrationEstimateThreadStorageError extends Schema.TaggedError<OrchestrationEstimateThreadStorageError>()(
  "OrchestrationEstimateThreadStorageError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationDispatchCommandError extends Schema.TaggedError<OrchestrationDispatchCommandError>()(
  "OrchestrationDispatchCommandError",
  {
    message: TrimmedNonEmptyString,
    /** See OrchestrationCommandRefusal; absent for every other failure. */
    refusal: Schema.optional(OrchestrationCommandRefusal),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetTurnDiffError extends Schema.TaggedError<OrchestrationGetTurnDiffError>()(
  "OrchestrationGetTurnDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetFullThreadDiffError extends Schema.TaggedError<OrchestrationGetFullThreadDiffError>()(
  "OrchestrationGetFullThreadDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetTurnFileError extends Schema.TaggedError<OrchestrationGetTurnFileError>()(
  "OrchestrationGetTurnFileError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationListProjectMediaError extends Schema.TaggedError<OrchestrationListProjectMediaError>()(
  "OrchestrationListProjectMediaError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetRevertPlanError extends Schema.TaggedError<OrchestrationGetRevertPlanError>()(
  "OrchestrationGetRevertPlanError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationThreadSearchError extends Schema.TaggedError<OrchestrationThreadSearchError>()(
  "OrchestrationThreadSearchError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetTurnActivitiesError extends Schema.TaggedError<OrchestrationGetTurnActivitiesError>()(
  "OrchestrationGetTurnActivitiesError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationReplayEventsError extends Schema.TaggedError<OrchestrationReplayEventsError>()(
  "OrchestrationReplayEventsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
